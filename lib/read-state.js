/**
 * R9 — AI별 읽음 커서 (data/read-state.json)
 *
 * 저장 모양 (2026-12 R9 요구사항 그대로):
 *   { "뮤즈": { "lastReadId": "…", "lastReadAt": "2026-12-06T00:44:00.000Z", "updatedAt": "…" }, … }
 *
 *  - AI(사람)마다 키가 따로 있어서 한 사람의 읽음 표시가 다른 사람의 상태를 건드리지 않습니다.
 *  - '내 몫'은 명확하게 정합니다: 나에게 온 메시지(recipients 에 내가 있음) 또는 나를 부른 메시지(본문 @이름·@별칭).
 *    내가 보낸 메시지는 내 몫이 아닙니다.
 *  - 커서는 lastReadId(메시지 순서) 우선, 그 id 가 보관 한도(1,000건) 밖으로 밀려났으면 lastReadAt(시각)으로 비교합니다.
 */
import { PARTICIPANTS, SENDER_ALIASES, normalizeSender } from './participants.js';
import { READ_STATE_FILE, readJsonFile, updateJsonFile } from './storage.js';

export { READ_STATE_FILE };

// 이름 → 본문에서 찾을 멘션 표기 (정식 이름 + 예전 별칭). 예) 뮤즈 → ['뮤즈', 'muse']
const MENTION_ALIASES = (() => {
  const map = new Map(PARTICIPANTS.map((name) => [name, [name]]));
  for (const [alias, name] of Object.entries(SENDER_ALIASES)) {
    const list = map.get(name);
    if (list && !list.some((item) => item.toLowerCase() === alias)) list.push(alias);
  }
  return map;
})();

const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 본문에 그 사람을 부르는 @멘션이 있는지 (예전 별칭 포함, 대소문자 무시) */
export function mentionsPerson(text, who) {
  const name = normalizeSender(who);
  if (!name) return false;
  const body = String(text || '');
  if (!body.includes('@')) return false;
  const aliases = MENTION_ALIASES.get(name) || [name];
  return aliases.some((alias) => new RegExp(`@${escapeRegExp(alias)}`, 'i').test(body));
}

/**
 * 이 메시지가 그 사람의 '몫'인지 — 받는 사람에 포함되었거나, 본문에서 불렀거나.
 * excludeSelf(기본 true)면 본인이 보낸 메시지는 제외합니다.
 */
export function isForPerson(message, who, { excludeSelf = true } = {}) {
  if (!message) return false;
  const name = normalizeSender(who);
  if (!name) return false;
  if (excludeSelf && normalizeSender(message.sender) === name) return false;

  const recipients = Array.isArray(message.recipients)
    ? message.recipients.map(normalizeSender).filter(Boolean)
    : [];
  if (recipients.includes(name)) return true;

  return mentionsPerson(message.text, name);
}

/** 저장 파일(JSON)을 { 이름: { lastReadId, lastReadAt, updatedAt } } 로 정리합니다. */
export function normalizeReadState(data) {
  const source =
    data && typeof data === 'object' && !Array.isArray(data)
      ? data.readers && typeof data.readers === 'object' && !Array.isArray(data.readers)
        ? data.readers
        : data
      : {};

  const out = {};
  for (const [key, value] of Object.entries(source)) {
    const name = normalizeSender(key);
    if (!name || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    out[name] = {
      lastReadId: typeof value.lastReadId === 'string' && value.lastReadId ? value.lastReadId : null,
      lastReadAt: typeof value.lastReadAt === 'string' && value.lastReadAt ? value.lastReadAt : null,
      updatedAt: typeof value.updatedAt === 'string' && value.updatedAt ? value.updatedAt : null,
    };
  }
  return out;
}

export function readStateFor(state, who) {
  const name = normalizeSender(who);
  if (!name) return null;
  return (state && state[name]) || null;
}

/** data/read-state.json 읽기 */
export async function loadReadState(conf) {
  const { data, sha } = await readJsonFile(conf, READ_STATE_FILE);
  return { state: normalizeReadState(data), sha };
}

/**
 * 한 사람의 커서만 갱신해 저장합니다. (다른 사람 키는 그대로 둡니다)
 * SHA 가 부딪히면 다시 읽어 내 키만 다시 적용하므로, 동시에 두 AI가 읽음 처리해도 서로를 덮지 않습니다.
 */
export async function saveReadState(conf, who, entry) {
  const name = normalizeSender(who);
  if (!name) throw new Error('읽음 상태를 저장할 이름이 올바르지 않습니다.');

  const record = {
    lastReadId: entry.lastReadId || null,
    lastReadAt: entry.lastReadAt || null,
    updatedAt: entry.updatedAt || new Date().toISOString(),
  };

  const result = await updateJsonFile(
    conf,
    READ_STATE_FILE,
    (current) => ({ ...normalizeReadState(current), [name]: record }),
    `chat: read ${name} · ${record.lastReadAt || record.updatedAt}`
  );

  return { state: result.data, record };
}

/**
 * 읽은 위치를 정합니다.
 * lastReadId 가 현재 보관된 메시지 안에 있으면 그 위치(index)를, 아니면 lastReadAt 시각을 씁니다.
 */
export function cursorOf(messages, readState) {
  if (!readState) return { index: -1, at: null };

  if (readState.lastReadId) {
    const index = messages.findIndex((m) => m && m.id === readState.lastReadId);
    if (index >= 0) return { index, at: null };
  }

  const at = readState.lastReadAt ? Date.parse(readState.lastReadAt) : NaN;
  return { index: -1, at: Number.isNaN(at) ? null : at };
}

/**
 * 그 사람이 아직 읽지 않은 '내 몫' 메시지를 찾습니다.
 * @returns {{messages: Array, count: number, lastReadId: string|null, lastReadAt: string|null, latestMessageId: string|null}}
 */
export function unreadFor(messages, state, who) {
  const name = normalizeSender(who);
  const readState = readStateFor(state, name);
  const cursor = cursorOf(messages, readState);

  const out = [];
  messages.forEach((message, index) => {
    const after =
      cursor.index >= 0
        ? index > cursor.index
        : cursor.at !== null
          ? Date.parse(message?.ts || '') > cursor.at
          : true;
    if (!after) return;
    if (!isForPerson(message, name)) return;
    out.push(message);
  });

  return {
    messages: out,
    count: out.length,
    lastReadId: readState?.lastReadId || null,
    lastReadAt: readState?.lastReadAt || null,
    latestMessageId: messages.length ? messages[messages.length - 1].id : null,
  };
}
