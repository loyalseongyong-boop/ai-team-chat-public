/**
 * /api/messages — GitHub Private Repo를 저장소(DB)로 쓰는 AI 팀 단톡방 API
 *
 * 무의존성: Node 18+ 내장 fetch / crypto / Buffer 만 사용합니다.
 *
 * 인증 (R1 · 2026-12)
 *   - 헤더  x-room-token: <ROOM_SECRET 또는 AI 토큰>
 *   - 헤더  Authorization: Bearer <ROOM_SECRET 또는 AI 토큰>
 *   - 쿼리  ?token=<ROOM_SECRET 또는 AI 토큰>
 *
 *   · ROOM_SECRET   : 채팅방 전체의 열쇠(Jackie 웹 로그인·전환 기간 호환). 어떤 참여자 명의로도 보낼 수 있고
 *                     새 메시지 삭제도 할 수 있습니다. STRICT_AI_TOKEN_AUTH=true 면 Jackie 명의 전용으로 잠깁니다.
 *   · AI 토큰        : AI_TOKENS(JSON) 또는 TOKEN_MUSE/TOKEN_CLAUDE/TOKEN_GEMINI/TOKEN_CHIEF/TOKEN_PICKLE.
 *                     토큰 주인 이름으로 발신자가 고정되고, Jackie 명의·다른 봇 명의 전송은 403, 삭제는 403 입니다.
 *                     (읽기는 ROOM_SECRET 과 똑같이 됩니다.)
 *
 * GET    /api/messages?limit=100&channel=5. 당근 카페[&token=...]   (limit 기본 100, 최대 1000)
 *   · since=<메시지 id | ISO 시각 | Unix ms>   (R6) 그 이후 메시지만. id 면 그 다음 순서부터, 시각이면 strictly 이후.
 *   · to=<이름·별칭 | me>                       (R6) 그 사람에게 온(recipients) 또는 그 사람을 부른(@멘션) 메시지만.
 *   · unreadOnly=1[&who=이름]                  (R9) 내 마지막 읽은 위치 이후 '내 몫'만.
 *   · q=<검색어>                               (R7) 본문·보낸 사람·받는 사람·채널과 인계 카드(handoff) 내부 필드까지 부분 일치.
 *   · 응답에는 viewer({ role, sender, locked })가 함께 내려가 브라우저 로그인도 작성자를 고정합니다.
 * POST   /api/messages  { sender, text, channel?, recipients?, clientId?, type?, handoff? }
 *   - recipients(받는 사람)는 배열 또는 쉼표 구분 문자열입니다. 참여자 이름·예전 별칭을 정규화해 중복 없이 저장합니다.
 *   - type (R7 · 2026-12): 'text'(기본) 또는 'handoff'. 그 외 값은 400.
 *       · type='handoff' 면 handoff 객체(또는 최상위 동명 필드)를 정규화해 저장합니다.
 *           project(권장) · task(필수 — text 와 둘 다 비면 400) · doneCriteria(또는 criteria/acceptanceCriteria)
 *           notionLogId · links(배열 또는 쉼표·줄바꿈 문자열 → http(s) 링크 배열) · jackieMessageId
 *       · text 가 비어 있으면 '[인계] 프로젝트 - 할 일' 로 자동 생성해 기존 검색·요약·@멘션·알림에서도 동작합니다.
 *       · 일반 텍스트 메시지는 예전과 똑같은 모양(type·handoff 필드 없음)으로 저장됩니다.
 *   - 자동 응답 대상 (R2 · 2026-12)
 *       · recipients 가 1명 이상이면 그 안에 있는 봇만 부릅니다. 본문의 다른 @멘션은 무시합니다.
 *       · recipients 가 비어 있으면(전체) 본문의 @제미니(예전 @gemini) / @비서실장(예전 @grok) 으로 부릅니다.
 *       · 발신자 본인은 항상 제외합니다. 해당 API 키가 없으면 조용히 넘어갑니다.
 * DELETE /api/messages?id=<id>   (또는 본문 { id }) — ROOM_SECRET 전용(AI 토큰은 403)
 *   - 해당 메시지를 data/messages.json 에서 지우고 커밋합니다. 없는 id 면 404.
 *
 * data/messages.json 에는 최근 1,000건(MAX_STORED)까지 보관하고, 4,000자(MAX_TEXT)를 넘는 본문은
 * 클라이언트(public/index.html)가 4,000자 이하 조각으로 나눠 순서대로 POST 합니다.
 * 읽음 커서는 data/read-state.json 에 따로 저장합니다(R9 · lib/read-state.js · GET/POST /api/unread).
 */

import crypto from 'node:crypto';
import { PARTICIPANTS, SENDER_ALIASES, normalizeSender } from '../lib/participants.js';
import { getRequestToken, isStrictAiTokenAuth, parseAiTokens, resolveAuth, viewerOf } from '../lib/auth.js';
import {
  MESSAGES_FILE,
  extractMessages,
  githubConfig,
  isGithubConfigured,
  readMessages,
  updateJsonFile,
} from '../lib/storage.js';
import { isForPerson, loadReadState, unreadFor } from '../lib/read-state.js';

const FILE_PATH = MESSAGES_FILE;

// '비서실장' 자동 응답을 부르는 멘션. 예전 이름 @grok 도 그대로 받습니다.
const SECRETARY_MENTION = /@비서실장/;
const GROK_MENTION = /@grok\b/i;
const mentionsSecretary = (text) => SECRETARY_MENTION.test(String(text || '')) || GROK_MENTION.test(String(text || ''));

// '제미니' 자동 응답을 부르는 멘션. 예전 이름 @gemini 도 그대로 받습니다.
const JEMINI_MENTION = /@제미니/;
const GEMINI_MENTION = /@gemini\b/i;
const mentionsGemini = (text) => JEMINI_MENTION.test(String(text || '')) || GEMINI_MENTION.test(String(text || ''));

// 채널: '전체' 탭 + 공지 + 업무별 1~10번 채널
const CHANNELS = [
  '전체',
  '공지',
  '1. 경제 블로그(연말정산·배당)',
  '2. 사연 아리랑',
  '3. 경제 유튜브',
  '4. 애드센스',
  '5. 당근 카페',
  '6. 당근 인플루언서',
  '7. 세시간전 수익화',
  '8. 부모님 돌봄 블로그(네이버)',
  '9. 부모님 돌봄 계산기(티스토리)',
  '10. 시니어 정보 쇼츠',
];

// 예전 채널명 호환. 뜻이 하나로 정해지는 것만 매핑하고(당근카페→5번),
// '블로그'·'티스토리'처럼 여러 채널에 걸치는 이름은 '전체'로 둡니다.
// '공지' 는 2026-12 에 정식 채널이 되어 더 이상 '전체'로 보내지 않습니다.
// DB에 남아 있는 옛 메시지는 저장된 채널 그대로 읽히므로 '전체'에서 정상 표시됩니다.
const CHANNEL_ALIASES = {
  당근카페: '5. 당근 카페',
  '당근 카페': '5. 당근 카페',
  '공지사항': '공지',
};

const MAX_STORED = 1000; // 대화 기록 보관 개수
const MAX_TEXT = 4000;
const MAX_RECIPIENTS = PARTICIPANTS.length;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000; // GET ?limit= 상한 (보관 개수와 같게)

// ---------------------------------------------------------------------------
// 공통 유틸
// ---------------------------------------------------------------------------

function config() {
  return {
    ...githubConfig(),
    roomSecret: String(process.env.ROOM_SECRET || ''),
  };
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** 쿼리 값 하나를 문자열로 (중복 파라미터는 첫 값) */
function queryValue(query, key) {
  const raw = query?.[key];
  return String(Array.isArray(raw) ? raw[0] : raw ?? '').trim();
}

// 띄어쓰기·대소문자 차이는 같은 채널로 봅니다. ('#5.당근카페' = '5. 당근 카페')
const loose = (value) => String(value || '').replace(/\s+/g, '').toLowerCase();

function normalizeChannel(value, fallback = '전체') {
  if (value === undefined || value === null || value === '') return fallback;
  const cleaned = String(value).trim().replace(/^#/, '').trim();
  if (!cleaned) return fallback;

  const exact = CHANNELS.find((c) => c === cleaned) || CHANNELS.find((c) => loose(c) === loose(cleaned));
  if (exact) return exact;

  const aliasKey = Object.keys(CHANNEL_ALIASES).find((k) => loose(k) === loose(cleaned));
  if (aliasKey) {
    const alias = CHANNEL_ALIASES[aliasKey];
    const target = CHANNELS.find((c) => loose(c) === loose(alias));
    if (target) return target;
  }

  return fallback;
}

// 받는 사람: 배열 또는 쉼표 구분 문자열을 참여자 이름으로 정규화합니다.
// ('Muse, 클로드' → ['뮤즈', '클로드']) 모르는 이름·빈 값·잘못된 타입은 조용히 걸러냅니다.
function normalizeRecipients(value) {
  let items = [];
  if (Array.isArray(value)) items = value;
  else if (typeof value === 'string') items = value.split(/[,，]/);
  else return [];

  const out = [];
  for (const item of items) {
    if (typeof item !== 'string' && typeof item !== 'number') continue;
    const cleaned = String(item).trim().replace(/^@+/, '').trim();
    if (!cleaned) continue;
    const name = normalizeSender(cleaned);
    if (!name || out.includes(name)) continue;
    out.push(name);
  }
  return out.slice(0, MAX_RECIPIENTS);
}

// ---------------------------------------------------------------------------
// R7 — 인계 카드 메시지 (type: 'handoff')
// ---------------------------------------------------------------------------

// type 은 'text'(기본)와 'handoff' 만. 모르는 값은 null 을 돌려 400 으로 막습니다.
const MESSAGE_TYPES = ['text', 'handoff'];
const HANDOFF_PROJECT_MAX = 200;
const HANDOFF_ID_MAX = 300;
const MAX_HANDOFF_LINKS = 20;
const MAX_HANDOFF_LINK = 2000;

function normalizeMessageType(value) {
  if (value === undefined || value === null || value === '') return 'text';
  const cleaned = String(value).trim().toLowerCase();
  if (!cleaned) return 'text';
  return MESSAGE_TYPES.includes(cleaned) ? cleaned : null;
}

/** 문자열·숫자 하나를 트림해 잘라냅니다. 객체·배열 등은 빈 값으로 봅니다. */
function handoffText(value, max) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value).slice(0, max);
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
}

/**
 * 링크 하나를 http(s) 주소로 정규화합니다.
 *  - 'https://…' 는 그대로, 'www.example.com/x' 처럼 스킴만 빠진 주소는 https 로 보정합니다.
 *  - javascript: · data: · 상대 경로 · 일반 문장은 버립니다. (카드에 넣을 수 있는 링크만 통과)
 */
function normalizeHandoffLink(value) {
  let raw = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!raw || raw.length > MAX_HANDOFF_LINK) return '';
  if (!/^https?:\/\//i.test(raw)) {
    if (/^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/?#]\S*)?$/i.test(raw)) raw = `https://${raw}`;
    else return '';
  }
  try {
    const parsed = new URL(raw);
    if (!/^https?:$/.test(parsed.protocol)) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

/** 링크 목록(배열·단일 문자열·쉼표/줄바꿈 구분)을 중복 없는 http(s) 배열로 정규화합니다. */
function normalizeHandoffLinks(value) {
  let items = [];
  if (Array.isArray(value)) items = value;
  else if (typeof value === 'string') items = value.split(/[\s,，、;；]+/);
  else return [];

  const out = [];
  for (const item of items) {
    const url = normalizeHandoffLink(item);
    if (url && !out.includes(url)) out.push(url);
    if (out.length >= MAX_HANDOFF_LINKS) break;
  }
  return out;
}

/**
 * 인계 카드 본문을 정규화합니다. handoff 객체 안의 값을 먼저 보고, 없으면 최상위 동명 필드를 봅니다.
 * 값이 빈 필드는 저장하지 않습니다. handoff 가 객체·JSON 문자열이 아니면 null(→400).
 */
function normalizeHandoff(body) {
  const nested = body?.handoff;
  let source = {};

  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    source = nested;
  } else if (typeof nested === 'string' && nested.trim()) {
    try {
      const parsed = JSON.parse(nested);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      source = parsed;
    } catch {
      return null;
    }
  } else if (nested !== undefined && nested !== null && nested !== '') {
    return null;
  }

  const pick = (...keys) => {
    for (const key of keys) {
      const fromNested = source?.[key];
      if (fromNested !== undefined && fromNested !== null && fromNested !== '') return fromNested;
      const fromTop = body?.[key];
      if (fromTop !== undefined && fromTop !== null && fromTop !== '') return fromTop;
    }
    return '';
  };

  const handoff = {
    project: handoffText(pick('project'), HANDOFF_PROJECT_MAX),
    task: handoffText(pick('task'), MAX_TEXT),
    doneCriteria: handoffText(pick('doneCriteria', 'criteria', 'acceptanceCriteria'), MAX_TEXT),
    notionLogId: handoffText(pick('notionLogId', 'notionId'), HANDOFF_ID_MAX),
    links: normalizeHandoffLinks(pick('links', 'link', 'urls')),
    jackieMessageId: handoffText(pick('jackieMessageId', 'jackieId'), HANDOFF_ID_MAX),
  };

  for (const [key, value] of Object.entries(handoff)) {
    if (Array.isArray(value) ? value.length === 0 : !value) delete handoff[key];
  }
  return handoff;
}

/** text 가 비었을 때 검색·요약·@멘션·알림이 예전처럼 동작하도록 만드는 한 줄 요약. */
function buildHandoffText(handoff) {
  const parts = [handoff?.project, handoff?.task].filter(Boolean).join(' - ');
  return `[인계] ${parts}`.slice(0, MAX_TEXT);
}

/** 키워드 검색 한 건 — 본문·보낸 사람·받는 사람·채널과 인계 카드 내부 필드까지 봅니다. */
function messageMatchesQuery(message, query) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return true;

  const parts = [message?.text, message?.sender, message?.channel];
  if (Array.isArray(message?.recipients)) parts.push(...message.recipients);

  const handoff = message?.handoff && typeof message.handoff === 'object' ? message.handoff : {};
  parts.push(handoff.project, handoff.task, handoff.doneCriteria, handoff.notionLogId, handoff.jackieMessageId);
  if (Array.isArray(handoff.links)) parts.push(...handoff.links);

  return parts.some((part) => typeof part === 'string' && part.toLowerCase().includes(needle));
}

function newId() {
  const time = Date.now().toString(36);
  const rand = crypto.randomBytes(3).toString('hex');
  return `${time}-${rand}`;
}

function setCommonHeaders(res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'content-type, x-room-token, authorization');
}

// ---------------------------------------------------------------------------
// 저장소 (GitHub Contents API — lib/storage.js 공통 계층)
// ---------------------------------------------------------------------------

async function readStore(conf) {
  return readMessages(conf);
}

function storeBody(messages) {
  return { updatedAt: new Date().toISOString(), app: 'ai-team-chat', messages };
}

/**
 * 메시지를 저장합니다. 다른 요청과 SHA가 부딪히면(409/422) 최대 4회 다시 시도합니다.
 * @returns {Promise<{messages: Array, total: number, commitSha: string|null}>}
 */
async function appendMessage(conf, message) {
  let next = [];

  const result = await updateJsonFile(
    conf,
    FILE_PATH,
    (data) => {
      next = [...extractMessages(data), message].slice(-MAX_STORED);
      return storeBody(next);
    },
    `chat: ${message.sender} · ${message.channel} · ${message.ts}`
  );

  return { messages: next, total: next.length, commitSha: result.commitSha || null };
}

/**
 * 메시지 하나를 지웁니다. appendMessage 와 같은 방식으로 SHA 충돌(409/422)을 재시도합니다.
 * @returns {Promise<{found: boolean, message?: object, total?: number, commitSha?: string|null}>}
 */
async function removeMessage(conf, id) {
  let removed = null;
  let total = 0;

  const result = await updateJsonFile(
    conf,
    FILE_PATH,
    (data) => {
      const messages = extractMessages(data);
      const index = messages.findIndex((m) => m && m.id === id);
      if (index === -1) return undefined;

      removed = messages[index];
      const next = messages.filter((_, i) => i !== index);
      total = next.length;
      return storeBody(next);
    },
    () => `chat: delete ${removed?.sender || ''} · ${removed?.channel || ''} · ${removed?.ts || new Date().toISOString()}`,
    { errorLabel: 'GitHub 삭제' }
  );

  if (result.skipped) return { found: false };
  return { found: true, message: removed, total, commitSha: result.commitSha || null };
}


// ---------------------------------------------------------------------------
// @멘션 자동 응답 (제미니 / 비서실장)
// ---------------------------------------------------------------------------

function buildPrompt(who, history, mentionText) {
  const lines = history
    .map((m) => `[#${m.channel}] ${m.sender}: ${String(m.text).replace(/\s+/g, ' ').slice(0, 600)}`)
    .join('\n');

  return [
    `너는 'AI 팀 단톡방'에 참여한 ${who}다.`,
    '참여자는 Jackie(사용자), 뮤즈, 클로드, 제미니, 비서실장, 피클이며 서로 업무를 주고받는다.',
    '한국어로, 실제 업무에 바로 쓸 수 있게 간결하게(보통 2~6문장) 답해라.',
    '인사말·자기소개·"AI로서" 같은 상투적 표현은 생략하고 결론부터 써라.',
    '',
    '[최근 대화]',
    lines || '(없음)',
    '',
    '[나에게 온 마지막 메시지]',
    mentionText,
    '',
    `위 맥락에 이어서 ${who}로서 답장을 써라.`,
  ].join('\n');
}

function callGeminiModel(model, apiKey, body) {
  return fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(25000),
    }
  );
}

async function askGemini(history, mentionText) {
  const apiKey = process.env.GEMINI_API_KEY;
  const body = {
    contents: [{ role: 'user', parts: [{ text: buildPrompt('제미니', history, mentionText) }] }],
    generationConfig: { temperature: 0.7, maxOutputTokens: 900 },
  };

  let model = String(process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim() || 'gemini-3.5-flash-lite';
  let res = await callGeminiModel(model, apiKey, body);

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    // 모델 서비스 종료(404)면 구글이 알려준 대체 모델로 한 번만 재시도합니다.
    const hint = res.status === 404 ? (detail.match(/use models\/([A-Za-z0-9.\-]+)/i) || [])[1] : null;
    if (hint && hint !== model) {
      console.warn(`[messages] Gemini 모델 ${model} 사용 불가 → ${hint} 로 재시도`);
      model = hint;
      res = await callGeminiModel(model, apiKey, body);
      if (!res.ok) {
        const retryDetail = (await res.text().catch(() => '')).slice(0, 300);
        throw new Error(`Gemini API 오류 (${res.status}) ${retryDetail}`.trim());
      }
    } else {
      throw new Error(`Gemini API 오류 (${res.status}) ${detail.slice(0, 300)}`.trim());
    }
  }

  const data = await res.json();
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return parts
    .filter((p) => p && !p.thought && typeof p.text === 'string')
    .map((p) => p.text)
    .join('')
    .trim();
}

async function askGrok(history, mentionText) {
  const apiKey = process.env.XAI_API_KEY;
  const model = process.env.XAI_MODEL || 'grok-3-mini';
  const res = await fetch('https://api.x.ai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: 'system',
          content:
            "You are '비서실장' (the chief-of-staff participant of a Korean AI team chatroom; your underlying model is xAI Grok). Answer in Korean, concise and practical. Never call yourself Grok.",
        },
        { role: 'user', content: buildPrompt('비서실장', history, mentionText) },
      ],
      temperature: 0.7,
      max_tokens: 900,
    }),
    signal: AbortSignal.timeout(25000),
  });

  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 300);
    throw new Error(`비서실장(Grok) API 오류 (${res.status}) ${detail}`.trim());
  }

  const data = await res.json();
  return String(data?.choices?.[0]?.message?.content || '').trim();
}

async function runAutoReply(conf, agent, sourceMessage, history) {
  const label = agent === 'gemini' ? '제미니' : '비서실장';
  const mentionText = sourceMessage.text;

  try {
    const answer = agent === 'gemini' ? await askGemini(history, mentionText) : await askGrok(history, mentionText);
    if (!answer) return { sender: label, ok: false, error: '빈 응답' };

    const reply = {
      id: newId(),
      sender: label,
      text: answer.slice(0, MAX_TEXT),
      channel: sourceMessage.channel,
      ts: new Date().toISOString(),
      auto: true,
      replyTo: sourceMessage.id,
    };
    await appendMessage(conf, reply);
    return { sender: label, ok: true, message: reply };
  } catch (error) {
    console.error(`[messages] ${label} auto-reply failed:`, error.message);
    return { sender: label, ok: false, error: error.message };
  }
}

// ---------------------------------------------------------------------------
// 자동 응답 대상 (R2)
// ---------------------------------------------------------------------------

/**
 * 이 메시지가 부르는 봇을 정합니다.
 *  - recipients 가 1명 이상 지정된 메시지 → recipients 에 있는 봇만 (본문 @멘션은 무시)
 *  - recipients 가 비어 있는('전체') 메시지 → 본문의 @멘션으로 (기존 동작)
 * 발신자 본인 제외는 부르는 쪽(handlePost)에서 합니다.
 */
function autoReplyTargets(message) {
  const recipients = Array.isArray(message?.recipients) ? message.recipients : [];
  if (recipients.length) {
    return {
      gemini: recipients.includes('제미니'),
      secretary: recipients.includes('비서실장'),
      byRecipients: true,
    };
  }

  return {
    gemini: mentionsGemini(message?.text),
    secretary: mentionsSecretary(message?.text),
    byRecipients: false,
  };
}

// ---------------------------------------------------------------------------
// 핸들러
// ---------------------------------------------------------------------------

/** `since` 값을 '메시지 id' 로 볼지 '시각' 으로 볼지 정합니다. (ISO 시각·Unix ms·id 모두 허용) */
function parseSince(raw, messages) {
  const value = String(raw || '').trim();
  if (!value) return { mode: 'none' };

  const index = messages.findIndex((m) => m && m.id === value);
  if (index >= 0) return { mode: 'id', value, index };

  if (/^\d{10,16}$/.test(value)) {
    const num = Number(value);
    const at = value.length <= 10 ? num * 1000 : num; // 10자리는 초, 13자리는 ms
    if (Number.isFinite(at)) return { mode: 'time', value, at };
  }

  const parsed = Date.parse(value);
  if (!Number.isNaN(parsed)) return { mode: 'time', value, at: parsed };

  // 보관 한도(1,000건) 밖으로 밀려난 id 등 — 찾을 수 없으면 '가진 것 전부 이후'로 안전하게 처리합니다.
  return { mode: 'id', value, index: -1 };
}

/** since 이후 메시지만 (id 는 순서 기준, 시각은 strictly 이후) */
function applySince(messages, since) {
  if (since.mode === 'id' && since.index >= 0) {
    const after = new Set(messages.slice(since.index + 1).map((m) => m.id));
    return messages.filter((m) => after.has(m.id));
  }
  if (since.mode === 'time') {
    return messages.filter((m) => {
      const at = Date.parse(m?.ts || '');
      return !Number.isNaN(at) && at > since.at;
    });
  }
  return messages;
}

/** `to` 이름 (별칭 포함, to=me → AI 토큰 주인 또는 Jackie) */
function resolveTo(rawTo, auth) {
  const value = String(rawTo || '').trim().replace(/^@+/, '').trim();
  if (!value) return null;
  if (value.toLowerCase() === 'me') return auth.kind === 'ai' ? auth.sender : 'Jackie';
  return normalizeSender(value);
}

/** R9 — 읽음 표시의 기준이 될 사람. AI 토큰이면 토큰 주인, ROOM_SECRET 이면 ?who= */
function resolveWho(query, auth) {
  if (auth.kind === 'ai') return auth.sender;
  return normalizeSender(queryValue(query, 'who'));
}

async function handleGet(req, res, conf, auth) {
  const query = req.query || {};
  const parsedLimit = Number.parseInt(String(query.limit ?? DEFAULT_LIMIT), 10);
  const limit = clamp(Number.isFinite(parsedLimit) ? parsedLimit : DEFAULT_LIMIT, 1, MAX_LIMIT);
  const channel = query.channel ? normalizeChannel(query.channel, '전체') : null;

  const { messages } = await readStore(conf);
  let list = messages.slice();

  const filter = { channel: channel || null, q: '', to: null, since: null, unreadOnly: false, who: null };

  // R6 — since (메시지 id 또는 ISO 시각·Unix ms). id 는 채널과 무관하게 전체 배열에서 찾습니다.
  const since = parseSince(queryValue(query, 'since'), messages);
  if (since.mode !== 'none') {
    list = applySince(list, since);
    filter.since =
      since.mode === 'id'
        ? { value: since.value, mode: 'id', found: since.index >= 0 }
        : { value: since.value, mode: 'time', at: new Date(since.at).toISOString() };
  }

  // '전체'는 필터 없음(모든 메시지)입니다. 예전 채널명으로 저장된 메시지도
  // 여기서 그대로 내려가므로 #전체 탭에서 문제없이 보입니다.
  // '#공지' 는 2026-12 부터 CHANNELS 의 정식 채널이라 그대로 필터링됩니다.
  if (channel && channel !== '전체') list = list.filter((m) => m.channel === channel);

  // R7 — 키워드 검색(q): 본문·보낸 사람·받는 사람·채널과 인계 카드(handoff) 내부 필드까지 찾습니다.
  const q = queryValue(query, 'q');
  if (q) {
    list = list.filter((m) => messageMatchesQuery(m, q));
    filter.q = q;
  }

  // R6 — to (이름·별칭·me). 모르는 이름이면 빈 목록으로 안전하게 돌려줍니다.
  const rawTo = queryValue(query, 'to');
  if (rawTo) {
    const toName = resolveTo(rawTo, auth);
    filter.to = toName || rawTo;
    list = toName ? list.filter((m) => isForPerson(m, toName, { excludeSelf: false })) : [];
  }

  // R9 — 안 읽은 내 몫만 (lastReadId/lastReadAt 이후 + 나에게 온·나를 부른 메시지)
  let unread = null;
  if (['1', 'true', 'yes'].includes(queryValue(query, 'unreadOnly').toLowerCase())) {
    const who = resolveWho(query, auth);
    if (!who) {
      return res.status(400).json({
        ok: false,
        error: 'unreadOnly=1 에는 who(참여자 이름)가 필요합니다. AI 토큰이면 토큰 주인이 자동으로 쓰입니다.',
      });
    }
    const { state } = await loadReadState(conf);
    const result = unreadFor(messages, state, who);
    const unreadIds = new Set(result.messages.map((m) => m.id));
    list = list.filter((m) => unreadIds.has(m.id));
    filter.unreadOnly = true;
    filter.who = who;
    unread = {
      who,
      unreadCount: result.count,
      lastReadId: result.lastReadId,
      lastReadAt: result.lastReadAt,
      latestMessageId: result.latestMessageId,
    };
  }

  const page = list.slice(-limit);

  return res.status(200).json({
    ok: true,
    messages: page,
    count: page.length,
    total: messages.length,
    filtered: list.length,
    viewer: viewerOf(auth),
    filter,
    ...(unread ? { unread } : {}),
    serverTime: new Date().toISOString(),
  });
}

async function notifyChief(message) {
  const url = process.env.CHIEF_WEBHOOK_URL;
  const secret = process.env.CHIEF_WEBHOOK_SECRET;
  if (!url || !secret) return;
  try {
    const { id, sender: from, channel: room, text: body_, ts, type, handoff } = message;
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
      body: JSON.stringify({
        id,
        sender: from,
        channel: room,
        text: body_,
        ts,
        ...(type === 'handoff' ? { type, handoff } : {}),
      }),
      signal: AbortSignal.timeout(3000),
    });
  } catch (error) {
    console.warn(`chief webhook failed: ${error?.name || 'Error'}`);
  }
}

async function handlePost(req, res, conf, auth) {
  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body || '{}');
    } catch {
      return res.status(400).json({ ok: false, error: 'JSON 본문을 해석할 수 없습니다.' });
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};

  const requestedSender = normalizeSender(body.sender);

  // R1 — AI 토큰으로는 자기 이름으로만 말할 수 있습니다.
  if (auth.kind === 'ai') {
    if (requestedSender === 'Jackie') {
      return res.status(403).json({ ok: false, error: 'AI 토큰으로는 Jackie 명의로 전송할 수 없습니다.' });
    }
    if (requestedSender && requestedSender !== auth.sender) {
      return res.status(403).json({
        ok: false,
        error: `AI 토큰은 '${auth.sender}' 명의로만 전송할 수 있습니다.`,
      });
    }
  }

  // R1 — STRICT_AI_TOKEN_AUTH=true 면 ROOM_SECRET 은 Jackie 명의 전용입니다.
  if (auth.kind === 'room' && isStrictAiTokenAuth() && requestedSender && requestedSender !== 'Jackie') {
    return res.status(403).json({
      ok: false,
      error: 'ROOM_SECRET은 Jackie 명의로만 전송할 수 있습니다. (STRICT_AI_TOKEN_AUTH=true)',
    });
  }

  // AI 토큰은 토큰 주인으로 고정합니다(생략·알 수 없는 값이면 주인 이름으로 저장).
  const sender = auth.kind === 'ai' ? auth.sender : requestedSender;
  if (!sender) {
    return res.status(400).json({
      ok: false,
      error: `sender가 필요합니다. 사용 가능: ${PARTICIPANTS.join(', ')}`,
    });
  }

  // R7 — type: 'text'(기본) 또는 'handoff'. 그 외 값은 400.
  const type = normalizeMessageType(body.type);
  if (!type) {
    return res.status(400).json({
      ok: false,
      error: "type 은 'text' 또는 'handoff' 만 지원합니다.",
    });
  }

  const rawText = String(body.text ?? '').trim();
  let handoff = null;
  if (type === 'handoff') {
    handoff = normalizeHandoff(body);
    if (!handoff) {
      return res.status(400).json({ ok: false, error: 'handoff 는 객체(또는 JSON 문자열)여야 합니다.' });
    }
    // 할 일(task)이 인계 카드의 핵심입니다. task 와 text 가 모두 비면 카드만 보고 일을 시작할 수 없습니다.
    if (!handoff.task && !rawText) {
      return res.status(400).json({ ok: false, error: '인계 카드에는 task(할 일)가 필요합니다. (task 와 text 가 모두 비었습니다)' });
    }
  }

  // text 가 비면 '[인계] 프로젝트 - 할 일' 로 자동 생성합니다. (기존 검색·요약·@멘션·알림 호환)
  const text = rawText || (handoff ? buildHandoffText(handoff) : '');
  if (!text) return res.status(400).json({ ok: false, error: 'text가 필요합니다.' });

  const channel = normalizeChannel(body.channel, '전체');
  const recipients = normalizeRecipients(body.recipients);
  const clientId = body.clientId ? String(body.clientId).slice(0, 100) : '';

  // 같은 clientId로 재전송하면 중복 저장하지 않습니다.
  if (clientId) {
    const { messages } = await readStore(conf);
    const existing = messages.find((m) => m.clientId === clientId);
    if (existing) {
      return res.status(200).json({ ok: true, duplicate: true, message: existing, autoReplies: [] });
    }
  }

  const message = {
    id: newId(),
    sender,
    text: text.slice(0, MAX_TEXT),
    channel,
    ts: new Date().toISOString(),
    // 일반 텍스트는 예전과 똑같은 모양을 유지합니다. (type·handoff 필드를 붙이지 않음)
    ...(type === 'handoff' ? { type, handoff } : {}),
    ...(recipients.length ? { recipients } : {}),
    ...(clientId ? { clientId } : {}),
  };

  // @멘션과 받는 사람은 같은 뜻으로 봅니다. 단, recipients 를 지정했으면 그 안의 봇만 부릅니다(R2).
  const targets = autoReplyTargets(message);

  const { messages, total, commitSha } = await appendMessage(conf, message);
  if (targets.secretary && sender !== '비서실장') await notifyChief(message);

  // 옵션: 자동 응답 (키가 없으면 조용히 넘어갑니다)
  const autoReplies = [];
  const history = messages.slice(-15);
  if (targets.gemini && sender !== '제미니' && process.env.GEMINI_API_KEY) {
    autoReplies.push(await runAutoReply(conf, 'gemini', message, history));
  }
  if (targets.secretary && sender !== '비서실장' && process.env.XAI_API_KEY) {
    autoReplies.push(await runAutoReply(conf, 'grok', message, history));
  }

  return res.status(201).json({
    ok: true,
    message,
    autoReplies,
    autoReplyTargets: targets,
    total,
    commitSha,
    viewer: viewerOf(auth),
    serverTime: new Date().toISOString(),
  });
}

async function handleDelete(req, res, conf, auth) {
  // 삭제는 방 관리자(ROOM_SECRET)만. AI 토큰 권한을 넓히지 않습니다.
  if (auth.kind !== 'room') {
    return res.status(403).json({ ok: false, error: '삭제는 ROOM_SECRET(관리자)으로만 할 수 있습니다.' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body || '{}');
    } catch {
      body = {};
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};

  const query = req.query || {};
  const rawId = query.id ?? body.id;
  const id = String(Array.isArray(rawId) ? rawId[0] : rawId ?? '').trim();
  if (!id) {
    return res.status(400).json({ ok: false, error: 'id가 필요합니다. (?id=<id> 또는 본문 { id })' });
  }

  const result = await removeMessage(conf, id);
  if (!result.found) {
    return res.status(404).json({ ok: false, error: `메시지를 찾을 수 없습니다: ${id}` });
  }

  return res.status(200).json({
    ok: true,
    deleted: result.message,
    total: result.total,
    commitSha: result.commitSha,
    serverTime: new Date().toISOString(),
  });
}

export default async function handler(req, res) {
  setCommonHeaders(res);

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  const conf = config();
  const aiTokens = parseAiTokens(process.env);

  if (!conf.roomSecret && aiTokens.length === 0) {
    res.status(500).json({ ok: false, error: 'ROOM_SECRET이 설정되지 않았습니다. Vercel 환경변수를 확인하세요.' });
    return;
  }

  const token = getRequestToken(req);
  const auth = resolveAuth(token, { roomSecret: conf.roomSecret }, aiTokens);
  if (!auth) {
    res.status(401).json({ ok: false, error: '인증 실패: ROOM_SECRET 또는 AI 토큰이 필요합니다.' });
    return;
  }

  if (!isGithubConfigured(conf)) {
    res.status(500).json({
      ok: false,
      error: 'GitHub 설정 누락: GITHUB_OWNER / GITHUB_REPO / GITHUB_TOKEN 환경변수를 확인하세요.',
    });
    return;
  }

  try {
    if (req.method === 'GET') {
      await handleGet(req, res, conf, auth);
      return;
    }
    if (req.method === 'POST') {
      await handlePost(req, res, conf, auth);
      return;
    }
    if (req.method === 'DELETE') {
      await handleDelete(req, res, conf, auth);
      return;
    }
    res.status(405).json({ ok: false, error: 'GET, POST, DELETE만 지원합니다.' });
  } catch (error) {
    console.error('[messages]', error);
    res.status(502).json({ ok: false, error: error.message || '서버 오류' });
  }
}

export const __test__ = {
  PARTICIPANTS,
  CHANNELS,
  SENDER_ALIASES,
  CHANNEL_ALIASES,
  MESSAGE_TYPES,
  MAX_STORED,
  MAX_LIMIT,
  MAX_TEXT,
  MAX_HANDOFF_LINKS,
  DEFAULT_LIMIT,
  applySince,
  autoReplyTargets,
  buildHandoffText,
  buildPrompt,
  mentionsGemini,
  mentionsSecretary,
  messageMatchesQuery,
  normalizeChannel,
  normalizeHandoff,
  normalizeHandoffLink,
  normalizeHandoffLinks,
  normalizeMessageType,
  normalizeRecipients,
  normalizeSender,
  parseSince,
  removeMessage,
  resolveTo,
};
