/**
 * R1 — AI별 토큰
 *
 * ROOM_SECRET 은 '채팅방 전체의 열쇠'(Jackie 웹 로그인·전환 기간 호환)이고,
 * AI 하나하나는 자기 토큰으로 들어와 자기 이름으로만 말할 수 있게 합니다.
 *
 * 설정 방법 (둘 다 지원합니다. 같은 토큰 값이 두 번 나오면 먼저 나온 쪽이 이깁니다.)
 *   1) AI_TOKENS = '{"뮤즈":"tok_...","클로드":"tok_...","제미니":"tok_...","비서실장":"tok_...","피클":"tok_..."}'
 *   2) 개별 환경변수 TOKEN_MUSE / TOKEN_CLAUDE / TOKEN_GEMINI / TOKEN_CHIEF / TOKEN_PICKLE
 *
 * 토큰 값은 로그·응답·/api/health 어디에도 내보내지 않습니다(이름만 노출).
 * 비교는 SHA-256 해시 + crypto.timingSafeEqual 로 합니다.
 */
import crypto from 'node:crypto';
import { normalizeSender } from './participants.js';

export const AI_TOKEN_ENV_KEYS = {
  TOKEN_MUSE: '뮤즈',
  TOKEN_CLAUDE: '클로드',
  TOKEN_GEMINI: '제미니',
  TOKEN_CHIEF: '비서실장',
  TOKEN_PICKLE: '피클',
};

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest();

/**
 * 환경변수에서 AI 토큰 목록을 만듭니다.
 * @returns {Array<{name: string, hash: Buffer}>} 이름과 해시만 담습니다(원문 토큰은 보관하지 않음).
 */
export function parseAiTokens(env = process.env) {
  const entries = [];
  const used = new Set();

  const add = (rawName, rawToken) => {
    const name = normalizeSender(rawName);
    const token = String(rawToken ?? '').trim();
    // Jackie 는 사람입니다 — AI 토큰 대상이 아니고, ROOM_SECRET(웹 로그인)으로만 들어옵니다.
    if (!name || name === 'Jackie' || !token || used.has(token)) return;
    used.add(token);
    entries.push({ name, hash: hashToken(token) });
  };

  const raw = String(env.AI_TOKENS || '').trim();
  if (raw) {
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }

    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [name, token] of Object.entries(parsed)) add(name, token);
    } else {
      // JSON 이 아니면 '뮤즈=tok_...,클로드=tok_...' 같은 형태도 받아 줍니다.
      for (const pair of raw.split(/[,;\n]/)) {
        const at = pair.indexOf('=');
        if (at > 0) add(pair.slice(0, at), pair.slice(at + 1));
      }
    }
  }

  for (const [key, name] of Object.entries(AI_TOKEN_ENV_KEYS)) add(name, env[key]);

  return entries;
}

/**
 * 요청 토큰이 AI 토큰과 맞으면 그 토큰의 주인 이름을 돌려줍니다.
 * 어느 항목이 맞았는지에 따라 응답 시간이 달라지지 않도록 끝까지 비교합니다.
 */
export function findAiSender(entries, token) {
  const provided = String(token || '');
  if (!provided || !Array.isArray(entries) || entries.length === 0) return null;

  const probe = hashToken(provided);
  let matched = null;
  for (const entry of entries) {
    if (crypto.timingSafeEqual(probe, entry.hash) && !matched) matched = entry.name;
  }
  return matched;
}

/** 설정된 AI 봇 이름 목록 (토큰 값은 절대 포함하지 않음). 한 봇에 토큰이 여러 개여도 한 번만. */
export function aiTokenNames(entries) {
  return [...new Set((entries || []).map((entry) => entry.name))];
}

/**
 * STRICT_AI_TOKEN_AUTH=true 이면 ROOM_SECRET 으로는 Jackie 명의만 보낼 수 있습니다.
 * (AI 별 토큰을 다 배포한 뒤 켜는 전환 스위치)
 */
export function isStrictAiTokenAuth(env = process.env) {
  return String(env.STRICT_AI_TOKEN_AUTH || '').trim().toLowerCase() === 'true';
}

/** 두 토큰이 같은지 해시 + 상수 시간 비교로 확인합니다. */
export function safeEqualToken(a, b) {
  const left = crypto.createHash('sha256').update(String(a)).digest();
  const right = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(left, right);
}

/** 요청에서 토큰을 꺼냅니다. 헤더 x-room-token → Authorization: Bearer → ?token= 순서. */
export function getRequestToken(req) {
  const headers = (req && req.headers) || {};
  const headerToken = headers['x-room-token'];
  if (headerToken) return String(headerToken).trim();

  const authorization = headers.authorization || headers.Authorization;
  if (authorization && /^Bearer\s+/i.test(String(authorization))) {
    return String(authorization).replace(/^Bearer\s+/i, '').trim();
  }

  const query = (req && req.query) || {};
  if (query.token) return String(Array.isArray(query.token) ? query.token[0] : query.token).trim();
  return '';
}

/**
 * 요청 토큰이 누구의 것인지 정합니다.
 *  - ROOM_SECRET  → { kind: 'room', sender: 'Jackie' } : 방 열쇠(Jackie 웹 로그인·전환 기간 호환·삭제 권한)
 *  - AI 토큰       → { kind: 'ai', sender }          : 그 AI 이름으로만 말할 수 있음
 * ROOM_SECRET 을 먼저 보므로, 기존 ROOM_SECRET 사용법은 값 하나도 바뀌지 않습니다.
 */
export function resolveAuth(token, { roomSecret = '' } = {}, aiTokens = []) {
  if (!token) return null;
  if (roomSecret && safeEqualToken(token, roomSecret)) return { kind: 'room', sender: 'Jackie' };

  const aiSender = findAiSender(aiTokens, token);
  if (aiSender) return { kind: 'ai', sender: aiSender };

  return null;
}

/**
 * R1 보완 — 브라우저 로그인도 'AI별 토큰'으로 들어올 수 있게, 현재 인증 주체를 내려줍니다.
 *  - AI 토큰        : { role: 'ai', sender: '<봇이름>', locked: true }  (작성자 고정)
 *  - ROOM_SECRET    : { role: 'owner', sender: 'Jackie', locked: <STRICT_AI_TOKEN_AUTH> }
 *    전환 기간(기본 false)에는 기존처럼 보내는 사람을 고를 수 있고, 잠그면 Jackie 로 고정됩니다.
 */
export function viewerOf(auth, env = process.env) {
  if (auth && auth.kind === 'ai') return { role: 'ai', sender: auth.sender, locked: true };
  return { role: 'owner', sender: 'Jackie', locked: isStrictAiTokenAuth(env) };
}
