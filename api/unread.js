/**
 * /api/unread — R9 AI별 읽음 표시 (가볍게 확인 · 커서 저장)
 *
 * GitHub Private 레포의 data/read-state.json 하나에 AI(사람)별 마지막 읽은 위치를 둡니다.
 *   { "뮤즈": { "lastReadId": "…", "lastReadAt": "2026-12-06T00:44:00.000Z", "updatedAt": "…" }, … }
 * 키가 사람마다 따로라, 한 AI의 읽음 처리가 다른 AI의 상태를 덮지 않습니다.
 *
 * 인증은 /api/messages 와 같습니다 (헤더 x-room-token / Authorization: Bearer / ?token=).
 *   · AI 토큰     : 그 토큰 주인 기준. 본문·쿼리의 who 는 무시하고 토큰 주인으로 고정합니다.
 *   · ROOM_SECRET : ?who=이름 (또는 본문 who) 으로 아무 참여자나 지정할 수 있습니다.
 *
 * GET  /api/unread[?who=이름]
 *   → { ok, who, unreadCount, hasUnread, lastReadId, lastReadAt, latestMessageId, total, serverTime }
 *   새 글이 없으면 unreadCount: 0 만 가볍게 돌려줘 AI 를 깨우지 않게 합니다.
 *
 * POST /api/unread  { lastReadId | messageId, lastReadAt?, who? }
 *   → 커서를 저장하고 { ok, who, readState, unreadCount, latestMessageId, serverTime } 를 돌려줍니다.
 *   lastReadId 는 지금 보관된 메시지 안에 있어야 하고(그 메시지의 ts 가 lastReadAt 이 됩니다),
 *   보관 한도 밖으로 밀려난 id 라면 본문 lastReadAt 으로 대신합니다. 둘 다 없으면 400.
 */
import { PARTICIPANTS, normalizeSender } from '../lib/participants.js';
import { getRequestToken, parseAiTokens, resolveAuth } from '../lib/auth.js';
import { githubConfig, isGithubConfigured, readMessages } from '../lib/storage.js';
import { loadReadState, saveReadState, unreadFor } from '../lib/read-state.js';

function config() {
  return {
    ...githubConfig(),
    roomSecret: String(process.env.ROOM_SECRET || ''),
  };
}

function setCommonHeaders(res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'content-type, x-room-token, authorization');
}

function queryValue(query, key) {
  const raw = query?.[key];
  return String(Array.isArray(raw) ? raw[0] : raw ?? '').trim();
}

function readBody(req) {
  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body || '{}');
    } catch {
      body = {};
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};
  return body;
}

/** 누구의 읽음 상태인지 — AI 토큰이면 토큰 주인 고정, ROOM_SECRET 이면 who 지정. */
function resolveWho(query, body, auth) {
  if (auth.kind === 'ai') return auth.sender;
  return normalizeSender(queryValue(query, 'who') || String(body?.who ?? '').trim());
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

  const auth = resolveAuth(getRequestToken(req), { roomSecret: conf.roomSecret }, aiTokens);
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

  const query = req.query || {};

  try {
    if (req.method === 'GET') {
      const who = resolveWho(query, null, auth);
      if (!who) {
        return res.status(400).json({
          ok: false,
          error: `who(참여자 이름)가 필요합니다. 사용 가능: ${PARTICIPANTS.join(', ')}`,
        });
      }

      const { messages } = await readMessages(conf);
      const { state } = await loadReadState(conf);
      const result = unreadFor(messages, state, who);

      return res.status(200).json({
        ok: true,
        who,
        unreadCount: result.count,
        hasUnread: result.count > 0,
        lastReadId: result.lastReadId,
        lastReadAt: result.lastReadAt,
        latestMessageId: result.latestMessageId,
        total: messages.length,
        serverTime: new Date().toISOString(),
      });
    }

    if (req.method === 'POST') {
      const body = readBody(req);

      const who = resolveWho(query, body, auth);
      if (!who) {
        return res.status(400).json({
          ok: false,
          error: `who(참여자 이름)가 필요합니다. 사용 가능: ${PARTICIPANTS.join(', ')}`,
        });
      }

      const rawId = body.lastReadId ?? body.messageId ?? query.lastReadId ?? query.messageId;
      const lastReadId = String(Array.isArray(rawId) ? rawId[0] : rawId ?? '').trim();
      const rawAt = body.lastReadAt ?? query.lastReadAt;
      const providedAt = String(Array.isArray(rawAt) ? rawAt[0] : rawAt ?? '').trim();

      const { messages } = await readMessages(conf);

      let lastReadAt = null;
      if (lastReadId) {
        const index = messages.findIndex((m) => m && m.id === lastReadId);
        if (index >= 0) lastReadAt = messages[index].ts || null;
      }

      // id 가 없거나(보관 한도 밖) 메시지에 ts 가 없으면, 넘겨준 시각으로 대신합니다.
      if (!lastReadAt && providedAt && !Number.isNaN(Date.parse(providedAt))) lastReadAt = providedAt;

      if (lastReadId && !lastReadAt) {
        return res.status(404).json({
          ok: false,
          error: `lastReadId 를 찾을 수 없습니다: ${lastReadId} — 보관 한도(1,000건) 밖의 id 라면 lastReadAt(ISO 시각)을 함께 보내세요.`,
        });
      }
      if (!lastReadId && !lastReadAt) {
        return res.status(400).json({
          ok: false,
          error: 'lastReadId(또는 messageId) 또는 lastReadAt(ISO 시각)이 필요합니다.',
        });
      }

      const saved = await saveReadState(conf, who, { lastReadId: lastReadId || null, lastReadAt });

      const { state } = await loadReadState(conf);
      const result = unreadFor(messages, state, who);

      return res.status(200).json({
        ok: true,
        who,
        readState: saved.record,
        unreadCount: result.count,
        latestMessageId: result.latestMessageId,
        serverTime: new Date().toISOString(),
      });
    }

    return res.status(405).json({ ok: false, error: 'GET, POST만 지원합니다.' });
  } catch (error) {
    console.error('[unread]', error);
    return res.status(502).json({ ok: false, error: error.message || '서버 오류' });
  }
}

export const __test__ = {
  PARTICIPANTS,
  resolveWho,
};
