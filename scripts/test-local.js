/**
 * 로컬 단위 테스트 (외부 패키지 없음)
 *
 *   npm test
 *
 * 실제 GitHub / Gemini / 비서실장(Grok) 대신 목(fetch 가로채기)으로 api/messages.js,
 * api/health.js 의 동작을 검증하고, public/index.html 의 문법을 확인합니다.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

process.env.ROOM_SECRET = 'test-secret';
process.env.GITHUB_OWNER = 'test-owner';
process.env.GITHUB_REPO = 'test-repo';
process.env.GITHUB_BRANCH = 'main';
process.env.GITHUB_TOKEN = 'test-github-token';
delete process.env.GEMINI_API_KEY;
delete process.env.XAI_API_KEY;

// ---------------------------------------------------------------- 목 GitHub
const gh = {
  text: null,
  readState: null,
  conflictOnce: 0,
  readStateConflictOnce: 0,
  writes: 0,
  readStateWrites: 0,
  aiCalls: [],
  webhooks: [],
  lastCommitMessage: null,
};

const shaOf = (text) => crypto.createHash('sha1').update(text).digest('hex');

function response(status, payload) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return JSON.parse(text); },
    async text() { return text; },
  };
}

const CONTENTS_PREFIX = '/repos/test-owner/test-repo/contents/';

// data/messages.json → gh.text, data/read-state.json → gh.readState (파일마다 따로 저장)
const FILE_SLOTS = {
  'data/messages.json': { slot: 'text', writes: 'writes', conflict: 'conflictOnce' },
  'data/read-state.json': { slot: 'readState', writes: 'readStateWrites', conflict: 'readStateConflictOnce' },
};

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input.url;
  const method = String(init.method || 'GET').toUpperCase();

  if (url.startsWith('https://api.github.com/')) {
    const parsed = new URL(url);

    if (parsed.pathname.startsWith(CONTENTS_PREFIX)) {
      const filePath = decodeURIComponent(parsed.pathname.slice(CONTENTS_PREFIX.length));
      const target = FILE_SLOTS[filePath];
      if (!target) return response(404, { message: `unmocked file ${filePath}` });

      if (method === 'GET') {
        if (gh[target.slot] === null) return response(404, { message: 'Not Found' });
        return response(200, {
          content: Buffer.from(gh[target.slot]).toString('base64'),
          sha: shaOf(gh[target.slot]),
          encoding: 'base64',
        });
      }

      if (method === 'PUT') {
        gh[target.writes] += 1;
        const payload = JSON.parse(init.body);
        if (target.slot === 'text') gh.lastCommitMessage = payload.message;
        if (gh[target.conflict] > 0) {
          gh[target.conflict] -= 1;
          return response(409, { message: 'sha mismatch' });
        }
        const currentSha = gh[target.slot] === null ? null : shaOf(gh[target.slot]);
        if (payload.sha && payload.sha !== currentSha) return response(409, { message: 'sha mismatch' });
        gh[target.slot] = Buffer.from(payload.content, 'base64').toString('utf8');
        return response(201, {
          content: { sha: shaOf(gh[target.slot]) },
          commit: { sha: `commit-${target.slot}-${gh[target.writes]}` },
        });
      }
    }

    if (parsed.pathname.startsWith('/repos/test-owner/test-repo/git/blobs/')) {
      if (gh.text === null) return response(404, { message: 'Not Found' });
      return response(200, { content: Buffer.from(gh.text).toString('base64'), encoding: 'base64' });
    }

    return response(404, { message: `unmocked ${method} ${parsed.pathname}` });
  }

  if (url.includes('generativelanguage.googleapis.com')) {
    gh.aiCalls.push({ kind: 'gemini', url, body: JSON.parse(init.body) });
    return response(200, {
      candidates: [{ content: { parts: [{ text: '제미니 자동 응답입니다. 블로그 3편 요약을 정리했습니다.' }] } }],
    });
  }

  if (url.includes('api.x.ai')) {
    gh.aiCalls.push({ kind: 'grok', url, body: JSON.parse(init.body) });
    return response(200, { choices: [{ message: { content: '비서실장 자동 응답입니다. 바로 실행하겠습니다.' } }] });
  }

  if (url.startsWith('https://hooks.test/')) {
    gh.webhooks.push({ url, body: JSON.parse(init.body) });
    return response(200, 'ok');
  }

  throw new Error(`unexpected fetch: ${url}`);
};

const { default: messagesHandler, __test__: messagesTest } = await import('../api/messages.js');
const { default: unreadHandler } = await import('../api/unread.js');
const { default: healthHandler } = await import('../api/health.js');
const { parseAiTokens, aiTokenNames } = await import('../lib/auth.js');

// ---------------------------------------------------------------- 도우미
function invoke(handler, { method = 'GET', headers = {}, query = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = { method, headers, query, body };
    const res = {
      statusCode: 200,
      headers: {},
      status(code) { this.statusCode = code; return this; },
      setHeader(key, value) { this.headers[String(key).toLowerCase()] = value; },
      json(payload) { resolve({ status: this.statusCode, body: payload, headers: this.headers }); return this; },
      end() { resolve({ status: this.statusCode, body: null, headers: this.headers }); return this; },
      send(payload) { resolve({ status: this.statusCode, body: payload, headers: this.headers }); return this; },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

const auth = { 'x-room-token': 'test-secret' };

function resetStore() {
  gh.text = null;
  gh.readState = null;
  gh.conflictOnce = 0;
  gh.readStateConflictOnce = 0;
  gh.writes = 0;
  gh.readStateWrites = 0;
  gh.aiCalls = [];
  gh.webhooks = [];
  gh.lastCommitMessage = null;
}

function seed(messages) {
  gh.text = JSON.stringify({ updatedAt: new Date().toISOString(), messages });
}

function seedReadState(state) {
  gh.readState = JSON.stringify(state);
}

function storedReadState() {
  return gh.readState ? JSON.parse(gh.readState) : null;
}

function storedMessages() {
  return gh.text ? JSON.parse(gh.text).messages : [];
}

// ---------------------------------------------------------------- R1 도우미
const AI_TOKENS_FIXTURE = {
  '뮤즈': 'tok-muse-0123456789',
  '클로드': 'tok-claude-0123456789',
  '제미니': 'tok-gemini-0123456789',
  '비서실장': 'tok-chief-0123456789',
  '피클': 'tok-pickle-0123456789',
};
const AI_TOKEN_ENV_KEYS = ['TOKEN_MUSE', 'TOKEN_CLAUDE', 'TOKEN_GEMINI', 'TOKEN_CHIEF', 'TOKEN_PICKLE'];

function enableAiTokens() {
  process.env.AI_TOKENS = JSON.stringify(AI_TOKENS_FIXTURE);
  for (const key of AI_TOKEN_ENV_KEYS) delete process.env[key];
  delete process.env.STRICT_AI_TOKEN_AUTH;
}

function disableAiTokens() {
  delete process.env.AI_TOKENS;
  for (const key of AI_TOKEN_ENV_KEYS) delete process.env[key];
  delete process.env.STRICT_AI_TOKEN_AUTH;
}

const aiAuth = (token) => ({ 'x-room-token': token });

// public/index.html 의 자동 분할 블록을 그대로 꺼내 실행합니다. (UI 코드와 테스트가 같은 구현을 쓰도록)
async function loadSplitHelpers() {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');
  const marker = '// ---- 자동 분할 (테스트에서 그대로 추출해 검증합니다) ----';
  const start = html.indexOf(marker);
  const end = html.indexOf('// ---- 자동 분할 끝 ----');
  assert.ok(start > 0 && end > start, '자동 분할 블록을 찾지 못했습니다');
  const source = html.slice(start + marker.length, end);
  const factory = new Function('MAX_TEXT_LENGTH', `${source}\nreturn { splitMessage, splitNotice };`);
  return factory(4000);
}

// public/index.html 의 R7 인계 카드 도우미도 그대로 꺼내 실행합니다. (화면과 테스트가 같은 구현)
async function loadHandoffHelpers() {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');
  const marker = '// ---- 인계 카드 (테스트에서 그대로 추출해 검증합니다) ----';
  const end = html.indexOf('// ---- 인계 카드 끝 ----');
  const start = html.indexOf(marker);
  assert.ok(start > 0 && end > start, '인계 카드 블록을 찾지 못했습니다');
  const source = html.slice(start + marker.length, end);
  const factory = new Function(
    `${source}\nreturn { HANDOFF_FIELDS, HANDOFF_PROJECTS, HANDOFF_PROJECT_FALLBACK, handoffProjectForChannel, handoffOf, safeHttpUrl, normalizeHandoffLink, splitHandoffLinks, handoffFieldList, handoffAutoText, handoffMemo };`
  );
  return factory();
}

// 인계 카드 DOM 렌더러를 꺼내 가짜 document 로 실행합니다. (만들어진 노드 구조·글자·링크를 검사)
async function loadHandoffCard(dom) {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');
  const marker = '// ---- 인계 카드 (테스트에서 그대로 추출해 검증합니다) ----';
  const pureEnd = html.indexOf('// ---- 인계 카드 끝 ----');
  const pureStart = html.indexOf(marker);
  const cardStart = html.indexOf('function handoffCard(');
  const cardEnd = html.indexOf('function messageNode(');
  assert.ok(pureStart > 0 && pureEnd > pureStart, '인계 카드 도우미를 찾지 못했습니다');
  assert.ok(cardStart > pureEnd && cardEnd > cardStart, 'handoffCard 를 찾지 못했습니다');
  const source = `${html.slice(pureStart + marker.length, pureEnd)}\n${html.slice(cardStart, cardEnd)}\nreturn handoffCard;`;
  return new Function('document', 'appendRichText', source)(dom.document, dom.appendRichText);
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log(`  ✗ ${name}`);
    console.log(`    → ${error.message}`);
  }
}

// ---------------------------------------------------------------- API 테스트
console.log('\n[api/messages.js]');

await test('인증 없음 → 401', async () => {
  resetStore();
  const res = await invoke(messagesHandler, { method: 'GET' });
  assert.equal(res.status, 401);
  assert.equal(res.body.ok, false);
});

await test('잘못된 토큰 → 401', async () => {
  resetStore();
  const res = await invoke(messagesHandler, { method: 'GET', headers: { 'x-room-token': 'nope' } });
  assert.equal(res.status, 401);
});

await test('Authorization: Bearer / 쿼리 token 인증도 통과', async () => {
  resetStore();
  const bearer = await invoke(messagesHandler, { method: 'GET', headers: { authorization: 'Bearer test-secret' } });
  assert.equal(bearer.status, 200);
  const query = await invoke(messagesHandler, { method: 'GET', query: { token: 'test-secret' } });
  assert.equal(query.status, 200);
});

await test('저장 파일이 없으면 빈 목록(자동 생성 전 상태)', async () => {
  resetStore();
  const res = await invoke(messagesHandler, { method: 'GET', headers: auth });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.messages, []);
  assert.equal(res.body.total, 0);
});

await test('첫 POST가 data/messages.json 을 자동 생성', async () => {
  resetStore();
  const res = await invoke(messagesHandler, {
    method: 'POST',
    headers: auth,
    body: { sender: 'Jackie', channel: '5. 당근 카페', text: '첫 메시지입니다.' },
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.message.sender, 'Jackie');
  assert.equal(res.body.message.channel, '5. 당근 카페');
  assert.ok(res.body.message.id);
  assert.ok(gh.text, '저장 파일이 만들어져야 합니다');
  assert.equal(storedMessages().length, 1);
  assert.match(gh.lastCommitMessage, /Jackie/);
});

await test('GET이 저장된 메시지를 시간순으로 돌려줌', async () => {
  resetStore();
  await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Muse', text: '하나' } });
  await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Claude', text: '둘' } });
  const res = await invoke(messagesHandler, { method: 'GET', headers: auth });
  assert.equal(res.body.messages.length, 2);
  assert.equal(res.body.messages[0].text, '하나');
  assert.equal(res.body.messages[1].text, '둘');
});

await test('sender 검증: 목록에 없는 이름/빈 text → 400', async () => {
  resetStore();
  const badSender = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'ChatGPT', text: 'hi' } });
  assert.equal(badSender.status, 400);
  const badText = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Muse', text: '   ' } });
  assert.equal(badText.status, 400);
});

await test('sender 대소문자 허용 (gemini → 제미니)', async () => {
  resetStore();
  const res = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'gemini', text: '소문자 발신자' } });
  assert.equal(res.status, 201);
  assert.equal(res.body.message.sender, '제미니');
});

await test('sender 예전 이름(Muse/Claude/Gemini)은 뮤즈/클로드/제미니로 저장', async () => {
  resetStore();
  const cases = [
    ['Muse', '뮤즈'], ['muse', '뮤즈'], ['Claude', '클로드'], ['CLAUDE', '클로드'], ['Gemini', '제미니'],
    ['뮤즈', '뮤즈'], ['클로드', '클로드'], ['제미니', '제미니'],
  ];
  for (const [input, expected] of cases) {
    const res = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: input, text: `발신자 ${input}` } });
    assert.equal(res.status, 201, `${input} 은 허용돼야 합니다`);
    assert.equal(res.body.message.sender, expected, `${input} → ${expected}`);
  }
  const stored = storedMessages().map((m) => m.sender);
  assert.deepEqual(stored, cases.map(([, expected]) => expected));
  const bad = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: '제미나이', text: '철자 다름' } });
  assert.equal(bad.status, 400, '제미나이 는 참여자가 아닙니다');
});

await test('GET 결과에서 Muse/Claude 로 보낸 메시지는 새 이름으로 저장됨', async () => {
  resetStore();
  await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Muse', text: '하나' } });
  await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Claude', text: '둘' } });
  const res = await invoke(messagesHandler, { method: 'GET', headers: auth });
  assert.equal(res.body.messages[0].sender, '뮤즈');
  assert.equal(res.body.messages[1].sender, '클로드');
});

await test('sender 예전 이름(Jarvis)은 Jackie로 저장', async () => {
  resetStore();
  const res = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Jarvis', text: '이름 변경 전 자동화에서 보낸 메시지' } });
  assert.equal(res.status, 201);
  assert.equal(res.body.message.sender, 'Jackie');

  const weird = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: '__proto__', text: '이상한 발신자' } });
  assert.equal(weird.status, 400, '프로토타입 키 같은 값은 발신자가 될 수 없습니다');
});

await test('채널 정규화(#·띄어쓰기·예전 이름) 및 채널 필터', async () => {
  resetStore();
  await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Muse', text: '번호 없는 채널명', channel: '#5.당근카페' } });
  await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Muse', text: '예전 채널명', channel: '당근카페' } });
  await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Muse', text: '없는 채널', channel: '없는채널' } });

  const stored = storedMessages();
  assert.equal(stored[0].channel, '5. 당근 카페');
  assert.equal(stored[1].channel, '5. 당근 카페');
  assert.equal(stored[2].channel, '전체');

  const filtered = await invoke(messagesHandler, { method: 'GET', headers: auth, query: { channel: '5. 당근 카페' } });
  assert.equal(filtered.body.messages.length, 2);
  assert.equal(filtered.body.total, 3);

  const whole = await invoke(messagesHandler, { method: 'GET', headers: auth, query: { channel: '전체' } });
  assert.equal(whole.body.messages.length, 3, '전체는 모든 채널을 돌려줍니다');
});

await test('#공지 — 정식 채널로 저장되고 탭/channel 필터에서 조회됨', async () => {
  resetStore();
  assert.ok(messagesTest.CHANNELS.includes('공지'), 'CHANNELS 에 공지가 있어야 합니다');
  assert.equal(messagesTest.CHANNELS[1], '공지', '전체 다음이 공지여야 합니다');
  assert.equal(messagesTest.normalizeChannel('#공지'), '공지');
  assert.equal(messagesTest.normalizeChannel('공지사항'), '공지');

  const posted = await invoke(messagesHandler, {
    method: 'POST',
    headers: auth,
    body: { sender: 'Jackie', text: '팀 공지입니다', channel: '#공지' },
  });
  assert.equal(posted.status, 201);
  assert.equal(posted.body.message.channel, '공지', '#공지 는 전체로 바뀌지 않고 공지로 저장돼야 합니다');

  await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: '뮤즈', text: '5번 채널 글', channel: '5. 당근 카페' } });

  const notice = await invoke(messagesHandler, { method: 'GET', headers: auth, query: { channel: '공지' } });
  assert.equal(notice.status, 200);
  assert.equal(notice.body.messages.length, 1);
  assert.equal(notice.body.messages[0].text, '팀 공지입니다');
  assert.equal(notice.body.total, 2);

  const whole = await invoke(messagesHandler, { method: 'GET', headers: auth, query: { channel: '전체' } });
  assert.equal(whole.body.messages.length, 2, '전체는 공지까지 모두 보여줍니다');
});

await test("DB에 이미 저장된 '공지' 채널 메시지도 #공지 필터에 나옴", async () => {
  resetStore();
  seed([
    { id: 'notice-1', sender: '피클', text: '지난 주 공지', channel: '공지', ts: new Date().toISOString() },
    { id: 'other-1', sender: '피클', text: '다른 글', channel: '전체', ts: new Date().toISOString() },
  ]);
  const res = await invoke(messagesHandler, { method: 'GET', headers: auth, query: { channel: '공지' } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.messages.map((m) => m.id), ['notice-1']);
  assert.equal(res.body.total, 2);
});

await test("DB에 남은 예전 채널('공지')·예전 이름 메시지가 있어도 전체 조회가 정상", async () => {
  resetStore();
  seed([
    { id: 'old-1', sender: '피클', text: '예전 공지 메시지', channel: '공지', ts: new Date().toISOString() },
    { id: 'old-2', sender: 'Jarvis', text: '예전 이름 메시지', channel: '전체', ts: new Date().toISOString() },
  ]);

  const all = await invoke(messagesHandler, { method: 'GET', headers: auth });
  assert.equal(all.status, 200);
  assert.equal(all.body.messages.length, 2);
  assert.equal(all.body.messages[0].channel, '공지');

  const addOne = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Jackie', text: '이름 변경 후 첫 메시지' } });
  assert.equal(addOne.status, 201);
  assert.equal(storedMessages().length, 3);
  assert.equal(storedMessages()[1].sender, 'Jarvis', '저장된 예전 메시지는 그대로 보존');
  assert.equal(storedMessages()[2].sender, 'Jackie');
});

await test('limit 파라미터가 최근 N건만 반환', async () => {
  resetStore();
  for (const text of ['1', '2', '3', '4']) {
    await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Muse', text } });
  }
  const res = await invoke(messagesHandler, { method: 'GET', headers: auth, query: { limit: '2' } });
  assert.deepEqual(res.body.messages.map((m) => m.text), ['3', '4']);
  assert.equal(res.body.count, 2);
  assert.equal(res.body.total, 4);

  const capped = await invoke(messagesHandler, { method: 'GET', headers: auth, query: { limit: '9999' } });
  assert.equal(capped.body.messages.length, 4);
});

await test('같은 clientId 재전송은 중복 저장하지 않음', async () => {
  resetStore();
  const payload = { sender: 'Claude', text: '한 번만 저장', clientId: 'job-001' };
  const first = await invoke(messagesHandler, { method: 'POST', headers: auth, body: payload });
  const second = await invoke(messagesHandler, { method: 'POST', headers: auth, body: payload });
  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.duplicate, true);
  assert.equal(storedMessages().length, 1);
});

await test('SHA 충돌(409) 시 재시도해서 정상 저장', async () => {
  resetStore();
  seed([{ id: 'old', sender: 'Jackie', text: '기존', channel: '전체', ts: new Date().toISOString() }]);
  gh.conflictOnce = 2;
  const res = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: '비서실장', text: '충돌 후 저장' } });
  assert.equal(res.status, 201);
  assert.equal(storedMessages().length, 2);
  assert.equal(storedMessages()[1].text, '충돌 후 저장');
});

await test('보관 한도 — MAX_STORED 1,000건, 넘으면 오래된 것부터 버림', async () => {
  assert.equal(messagesTest.MAX_STORED, 1000, '보관 개수는 1,000건');
  assert.equal(messagesTest.MAX_LIMIT, 1000, 'limit 상한은 1,000건');
  assert.equal(messagesTest.MAX_TEXT, 4000, '메시지 본문 상한은 4,000자');
  assert.equal(messagesTest.DEFAULT_LIMIT, 100, 'limit 기본값은 100건');

  resetStore();
  const many = Array.from({ length: 1000 }, (_, i) => ({
    id: `m${i}`, sender: 'Muse', text: `old-${i}`, channel: '전체', ts: new Date().toISOString(),
  }));
  seed(many);
  const res = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Jackie', text: 'newest' } });
  assert.equal(res.status, 201);
  const messages = storedMessages();
  assert.equal(messages.length, 1000);
  assert.equal(messages[999].text, 'newest');
  assert.equal(messages[0].text, 'old-1');
});

await test('GET ?limit=1000 — 1,000건까지 반환, 상한을 넘는 값은 1,000건으로 제한', async () => {
  resetStore();
  const many = Array.from({ length: 1200 }, (_, i) => ({
    id: `long${i}`, sender: '뮤즈', text: `old-${i}`, channel: '전체', ts: new Date().toISOString(),
  }));
  seed(many);

  const full = await invoke(messagesHandler, { method: 'GET', headers: auth, query: { limit: '1000' } });
  assert.equal(full.status, 200);
  assert.equal(full.body.count, 1000);
  assert.equal(full.body.total, 1200);
  assert.equal(full.body.messages.length, 1000);
  assert.equal(full.body.messages[0].text, 'old-200', '최근 1,000건이면 200번부터 보여야 합니다');
  assert.equal(full.body.messages[999].text, 'old-1199');

  const over = await invoke(messagesHandler, { method: 'GET', headers: auth, query: { limit: '9999' } });
  assert.equal(over.body.count, 1000, 'limit 상한은 1,000건');

  const byDefault = await invoke(messagesHandler, { method: 'GET', headers: auth });
  assert.equal(byDefault.body.count, 100, 'limit 생략 시 기본 100건');

  const channelLimited = await invoke(messagesHandler, { method: 'GET', headers: auth, query: { limit: '1000', channel: '전체' } });
  assert.equal(channelLimited.body.count, 1000);
});

await test('@gemini — 키가 없으면 조용히 일반 메시지만 저장', async () => {
  resetStore();
  delete process.env.GEMINI_API_KEY;
  const res = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Jackie', text: '@gemini 이거 요약해줘' } });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body.autoReplies, []);
  assert.equal(storedMessages().length, 1);
  assert.equal(gh.aiCalls.length, 0);
});

await test('@gemini — 키가 있으면 제미니 자동 답글 저장', async () => {
  resetStore();
  process.env.GEMINI_API_KEY = 'fake-gemini-key';
  const res = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Jackie', text: '@gemini 블로그 글 요약해줘', channel: '1. 경제 블로그(연말정산·배당)' } });
  assert.equal(res.status, 201);
  assert.equal(res.body.autoReplies.length, 1);
  assert.equal(res.body.autoReplies[0].ok, true);

  const messages = storedMessages();
  assert.equal(messages.length, 2);
  assert.equal(messages[1].sender, '제미니');
  assert.equal(res.body.autoReplies[0].sender, '제미니');
  assert.equal(messages[1].channel, '1. 경제 블로그(연말정산·배당)');
  assert.equal(messages[1].auto, true);
  assert.equal(messages[1].replyTo, messages[0].id);
  assert.match(messages[1].text, /자동 응답/);

  const call = gh.aiCalls[0];
  assert.equal(call.kind, 'gemini');
  assert.match(call.url, /models\/gemini-3\.5-flash-lite/, '기본 모델(gemini-3.5-flash-lite)로 호출해야 합니다');
  assert.ok(call.body.contents[0].parts[0].text.includes('최근 대화'));
  assert.ok(call.body.contents[0].parts[0].text.includes('참여한 제미니다'), '프롬프트에 새 이름 제미니가 들어가야 합니다');
  assert.ok(call.body.contents[0].parts[0].text.includes('뮤즈, 클로드, 제미니, 비서실장, 피클'));
  delete process.env.GEMINI_API_KEY;
});

await test('@제미니 — 새 이름 멘션도 제미니 자동 답글 저장', async () => {
  resetStore();
  process.env.GEMINI_API_KEY = 'fake-gemini-key';
  const res = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Jackie', text: '@제미니 오늘 할 일 요약해줘', channel: '5. 당근 카페' } });
  assert.equal(res.status, 201);
  assert.equal(res.body.autoReplies.length, 1);
  assert.equal(res.body.autoReplies[0].ok, true);
  assert.equal(res.body.autoReplies[0].sender, '제미니');

  const messages = storedMessages();
  assert.equal(messages.length, 2);
  assert.equal(messages[1].sender, '제미니');
  assert.equal(messages[1].channel, '5. 당근 카페');
  assert.equal(messages[1].auto, true);
  assert.equal(gh.aiCalls[0].kind, 'gemini');
  delete process.env.GEMINI_API_KEY;
});

await test('@제미니 — 키가 없으면 자동 답글 없음', async () => {
  resetStore();
  delete process.env.GEMINI_API_KEY;
  const res = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Jackie', text: '@제미니 이거 요약해줘' } });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body.autoReplies, []);
  assert.equal(gh.aiCalls.length, 0);
});

await test('recipients — 배열 저장·중복 제거·별칭 정규화·잘못된 값 필터', async () => {
  resetStore();
  const res = await invoke(messagesHandler, {
    method: 'POST',
    headers: auth,
    body: { sender: 'Jackie', text: '받는 사람 여럿', recipients: ['Muse', '클로드', '뮤즈', 'gemini', 'Grok', 'ChatGPT', '__proto__', 5, null, '  '] },
  });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body.message.recipients, ['뮤즈', '클로드', '제미니', '비서실장'], '참여자만 남기고 별칭·중복을 정리해야 합니다');
  assert.deepEqual(storedMessages()[0].recipients, ['뮤즈', '클로드', '제미니', '비서실장'], '저장에도 반영돼야 합니다');

  const whole = await invoke(messagesHandler, { method: 'GET', headers: auth });
  assert.deepEqual(whole.body.messages[0].recipients, ['뮤즈', '클로드', '제미니', '비서실장']);

  assert.deepEqual(messagesTest.normalizeRecipients('@클로드, Jackie'), ['클로드', 'Jackie']);
  assert.deepEqual(messagesTest.normalizeRecipients('모르는사람'), []);
});

await test('recipients — 쉼표 구분 문자열도 배열로 저장', async () => {
  resetStore();
  const res = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: '뮤즈', text: '문자열 받는 사람', recipients: ' 제미니 , 피클,클로드 ' } });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body.message.recipients, ['제미니', '피클', '클로드']);

  const single = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: '뮤즈', text: '한 명', recipients: 'Jackie' } });
  assert.deepEqual(single.body.message.recipients, ['Jackie']);
});

await test('recipients — 없거나 잘못된 타입이면 받는 사람 없음(전체)', async () => {
  resetStore();
  for (const [i, recipients] of [undefined, null, '', [], {}, 42, true].entries()) {
    const res = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Jackie', text: `받는 사람 없음 ${i}`, recipients } });
    assert.equal(res.status, 201, `recipients=${JSON.stringify(recipients)} 도 저장은 돼야 합니다`);
    const stored = res.body.message.recipients;
    assert.ok(stored === undefined || (Array.isArray(stored) && stored.length === 0), '비어 있으면 recipients 를 비우거나 생략');
  }
  assert.ok(storedMessages().every((m) => !m.recipients || m.recipients.length === 0));
});

await test('recipients 제미니 — @멘션 없이도 제미니 자동 응답', async () => {
  resetStore();
  process.env.GEMINI_API_KEY = 'fake-gemini-key';
  const res = await invoke(messagesHandler, {
    method: 'POST',
    headers: auth,
    body: { sender: 'Jackie', text: '이번 주 블로그 글 3개 요약해줘', channel: '1. 경제 블로그(연말정산·배당)', recipients: ['제미니'] },
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.autoReplies.length, 1);
  assert.equal(res.body.autoReplies[0].sender, '제미니');
  assert.equal(gh.aiCalls[0].kind, 'gemini');

  const messages = storedMessages();
  assert.equal(messages.length, 2);
  assert.equal(messages[1].sender, '제미니');
  assert.equal(messages[1].auto, true);
  assert.equal(messages[1].replyTo, messages[0].id);
  assert.equal(messages[1].channel, '1. 경제 블로그(연말정산·배당)');
  delete process.env.GEMINI_API_KEY;
});

await test('recipients 비서실장 — @멘션 없이도 비서실장 자동 응답', async () => {
  resetStore();
  process.env.XAI_API_KEY = 'fake-xai-key';
  const res = await invoke(messagesHandler, {
    method: 'POST',
    headers: auth,
    body: { sender: '뮤즈', text: '오늘 일정 정리해줘', recipients: ['클로드', '비서실장'] },
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.autoReplies.length, 1);
  assert.equal(res.body.autoReplies[0].sender, '비서실장');
  assert.equal(gh.aiCalls[0].kind, 'grok');
  assert.equal(storedMessages().length, 2);
  delete process.env.XAI_API_KEY;
});

await test('recipients + @멘션 — 같은 사람을 두 번 부르지 않음', async () => {
  resetStore();
  process.env.GEMINI_API_KEY = 'fake-gemini-key';
  process.env.XAI_API_KEY = 'fake-xai-key';
  const res = await invoke(messagesHandler, {
    method: 'POST',
    headers: auth,
    body: { sender: 'Jackie', text: '@제미니 @비서실장 각자 한 줄씩', recipients: ['제미니', '비서실장'] },
  });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body.autoReplies.map((r) => r.sender), ['제미니', '비서실장']);
  assert.equal(gh.aiCalls.length, 2);
  delete process.env.GEMINI_API_KEY;
  delete process.env.XAI_API_KEY;
});

await test('recipients — 키 없음/본인 발신이면 자동 응답 없음', async () => {
  resetStore();
  delete process.env.GEMINI_API_KEY;
  delete process.env.XAI_API_KEY;
  const noKey = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Jackie', text: '받는 사람만 지정', recipients: ['제미니', '비서실장'] } });
  assert.equal(noKey.status, 201);
  assert.deepEqual(noKey.body.autoReplies, []);
  assert.equal(gh.aiCalls.length, 0);

  process.env.GEMINI_API_KEY = 'fake-gemini-key';
  const self = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Gemini', text: '제가 받는 사람입니다', recipients: ['제미니'] } });
  assert.equal(self.status, 201);
  assert.deepEqual(self.body.autoReplies, [], '제미니 본인이 제미니에게 보낸 메시지는 자기 호출이 아닙니다');
  assert.equal(gh.aiCalls.length, 0);

  const toJackie = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: '뮤즈', text: 'Jackie 에게만', recipients: ['Jackie'] } });
  assert.deepEqual(toJackie.body.autoReplies, []);
  delete process.env.GEMINI_API_KEY;
});

await test('mentionsGemini / mentionsSecretary — 새 이름과 예전 이름 모두 인식', async () => {
  const { mentionsGemini, mentionsSecretary } = messagesTest;
  assert.equal(mentionsGemini('@제미니 부탁'), true);
  assert.equal(mentionsGemini('@Gemini 부탁'), true);
  assert.equal(mentionsGemini('@geminis 부탁'), false);
  assert.equal(mentionsGemini('@제미나이 부탁'), false);
  assert.equal(mentionsSecretary('@비서실장 부탁'), true);
  assert.equal(mentionsSecretary('@GROK 부탁'), true);
  assert.equal(mentionsSecretary('@제미니 부탁'), false);
});

await test('sender 비서실장 — 정상 저장, 예전 이름 Grok 은 비서실장으로 저장', async () => {
  resetStore();
  const renamed = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: '비서실장', text: '이름 변경 후 메시지' } });
  assert.equal(renamed.status, 201);
  assert.equal(renamed.body.message.sender, '비서실장');

  const legacy = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Grok', text: '이름 변경 전 자동화에서 보낸 메시지' } });
  assert.equal(legacy.status, 201);
  assert.equal(legacy.body.message.sender, '비서실장');
  assert.equal(storedMessages().length, 2);
  assert.equal(storedMessages()[1].sender, '비서실장');
});

await test('DB에 예전 이름(Grok) 메시지가 있어도 그대로 보존되고 조회됨', async () => {
  resetStore();
  seed([{ id: 'old-grok', sender: 'Grok', text: '이름 변경 전 메시지', channel: '전체', ts: new Date().toISOString() }]);
  const res = await invoke(messagesHandler, { method: 'GET', headers: auth });
  assert.equal(res.status, 200);
  assert.equal(res.body.messages[0].sender, 'Grok', '저장된 예전 메시지는 가공하지 않고 그대로 내려줌(UI에서 별칭 처리)');
});

await test('@grok — 키가 있으면 비서실장 자동 답글 저장', async () => {
  resetStore();
  process.env.XAI_API_KEY = 'fake-xai-key';
  const res = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Muse', text: '@grok 이번 주 할 일 정리해줘' } });
  assert.equal(res.status, 201);
  assert.equal(res.body.autoReplies[0].ok, true);

  const messages = storedMessages();
  assert.equal(messages.length, 2);
  assert.equal(messages[1].sender, '비서실장');
  assert.match(messages[1].text, /자동 응답/);

  const call = gh.aiCalls[0];
  assert.equal(call.kind, 'grok');
  assert.equal(call.body.model, 'grok-3-mini');
  delete process.env.XAI_API_KEY;
});

await test('@비서실장 — 새 이름 멘션도 자동 답글 저장', async () => {
  resetStore();
  process.env.XAI_API_KEY = 'fake-xai-key';
  const res = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Jackie', text: '@비서실장 오늘 일정 정리해줘', channel: '5. 당근 카페' } });
  assert.equal(res.status, 201);
  assert.equal(res.body.autoReplies.length, 1);
  assert.equal(res.body.autoReplies[0].ok, true);
  assert.equal(res.body.autoReplies[0].sender, '비서실장');

  const messages = storedMessages();
  assert.equal(messages[1].sender, '비서실장');
  assert.equal(messages[1].channel, '5. 당근 카페');
  assert.equal(messages[1].auto, true);

  const call = gh.aiCalls[0];
  assert.equal(call.kind, 'grok');
  assert.ok(call.body.messages[0].content.includes('비서실장'), '시스템 프롬프트에 새 이름이 들어가야 합니다');
  delete process.env.XAI_API_KEY;
});

await test('비서실장 본인의 @비서실장·@grok 멘션은 자기 호출을 만들지 않음', async () => {
  resetStore();
  process.env.XAI_API_KEY = 'fake-xai-key';
  const self = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: '비서실장', text: '@비서실장 확인했습니다' } });
  assert.equal(self.status, 201);
  assert.deepEqual(self.body.autoReplies, []);

  const legacySelf = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Grok', text: '@grok 확인했습니다' } });
  assert.equal(legacySelf.status, 201);
  assert.deepEqual(legacySelf.body.autoReplies, [], '예전 이름으로 보내도 자기 호출은 만들지 않습니다');
  assert.equal(storedMessages().length, 2);
  delete process.env.XAI_API_KEY;
});

await test('제미니 본인의 @제미니·@gemini 멘션은 자기 호출을 만들지 않음', async () => {
  resetStore();
  process.env.GEMINI_API_KEY = 'fake-gemini-key';
  const cases = [
    ['Gemini', '@gemini 확인했습니다'],
    ['Gemini', '@제미니 확인했습니다'],
    ['제미니', '@제미니 확인했습니다'],
    ['제미니', '@gemini 확인했습니다'],
  ];
  for (const [sender, text] of cases) {
    const res = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender, text } });
    assert.equal(res.status, 201);
    assert.equal(res.body.message.sender, '제미니');
    assert.deepEqual(res.body.autoReplies, [], `${sender}: ${text} 는 자기 호출이면 안 됩니다`);
  }
  assert.equal(storedMessages().length, cases.length);
  assert.equal(gh.aiCalls.length, 0);
  delete process.env.GEMINI_API_KEY;
});

await test('JSON 문자열 본문도 처리, 깨진 JSON은 400', async () => {
  resetStore();
  const ok = await invoke(messagesHandler, { method: 'POST', headers: auth, body: JSON.stringify({ sender: '피클', text: '문자열 본문' }) });
  assert.equal(ok.status, 201);
  const bad = await invoke(messagesHandler, { method: 'POST', headers: auth, body: '{oops' });
  assert.equal(bad.status, 400);
});

await test("지원하지 않는 메서드 → 405, OPTIONS → 204", async () => {
  resetStore();
  const put = await invoke(messagesHandler, { method: 'PUT', headers: auth });
  assert.equal(put.status, 405);
  const options = await invoke(messagesHandler, { method: 'OPTIONS' });
  assert.equal(options.status, 204);
  assert.match(String(options.headers['access-control-allow-methods']), /DELETE/);
});

await test('DELETE — 인증 없으면 401, 저장소는 그대로', async () => {
  resetStore();
  seed([{ id: 'd1', sender: '피클', text: '지우지 말 것', channel: '전체', ts: new Date().toISOString() }]);
  const res = await invoke(messagesHandler, { method: 'DELETE', query: { id: 'd1' } });
  assert.equal(res.status, 401);
  assert.equal(storedMessages().length, 1);
  assert.equal(gh.writes, 0);
});

await test('DELETE ?id= — 해당 메시지만 지우고 나머지는 그대로', async () => {
  resetStore();
  seed([
    { id: 'd1', sender: '뮤즈', text: '하나', channel: '전체', ts: '2026-12-01T01:00:00.000Z' },
    { id: 'd2', sender: '클로드', text: '둘', channel: '5. 당근 카페', ts: '2026-12-01T02:00:00.000Z' },
  ]);

  const res = await invoke(messagesHandler, { method: 'DELETE', headers: auth, query: { id: 'd1' } });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.deleted.id, 'd1');
  assert.equal(res.body.deleted.text, '하나');
  assert.equal(res.body.total, 1);
  assert.ok(res.body.commitSha, '커밋 SHA 를 돌려줘야 합니다');
  assert.deepEqual(storedMessages().map((m) => m.id), ['d2']);
  assert.match(gh.lastCommitMessage, /delete/);
  assert.match(gh.lastCommitMessage, /뮤즈/);

  const again = await invoke(messagesHandler, { method: 'DELETE', headers: auth, query: { id: 'd1' } });
  assert.equal(again.status, 404, '이미 지운 메시지는 404');
  assert.equal(storedMessages().length, 1);
});

await test('DELETE — 본문 { id } 로도 지울 수 있음', async () => {
  resetStore();
  seed([{ id: 'body-1', sender: '제미니', text: '본문으로 삭제', channel: '공지', ts: new Date().toISOString() }]);
  const res = await invoke(messagesHandler, { method: 'DELETE', headers: auth, body: { id: 'body-1' } });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(storedMessages().length, 0);
});

await test('DELETE — 없는 id 는 404, id 가 없으면 400', async () => {
  resetStore();
  seed([{ id: 'only', sender: '피클', text: '남는 글', channel: '전체', ts: new Date().toISOString() }]);
  const missing = await invoke(messagesHandler, { method: 'DELETE', headers: auth, query: { id: 'nope' } });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.ok, false);
  assert.equal(storedMessages().length, 1);

  const noId = await invoke(messagesHandler, { method: 'DELETE', headers: auth });
  assert.equal(noId.status, 400);
  assert.equal(storedMessages().length, 1);
});

await test('DELETE — SHA 충돌(409) 시 재시도해서 정상 삭제', async () => {
  resetStore();
  seed([
    { id: 'c1', sender: '뮤즈', text: '지울 글', channel: '전체', ts: new Date().toISOString() },
    { id: 'c2', sender: '뮤즈', text: '남을 글', channel: '전체', ts: new Date().toISOString() },
  ]);
  gh.conflictOnce = 2;
  const res = await invoke(messagesHandler, { method: 'DELETE', headers: auth, query: { id: 'c1' } });
  assert.equal(res.status, 200);
  assert.deepEqual(storedMessages().map((m) => m.id), ['c2']);
});

await test('설정 누락 시 500 (ROOM_SECRET 없음 / GitHub 없음)', async () => {
  resetStore();
  const secret = process.env.ROOM_SECRET;
  delete process.env.ROOM_SECRET;
  const noSecret = await invoke(messagesHandler, { method: 'GET', headers: auth });
  assert.equal(noSecret.status, 500);
  process.env.ROOM_SECRET = secret;

  const ghToken = process.env.GITHUB_TOKEN;
  delete process.env.GITHUB_TOKEN;
  const noGithub = await invoke(messagesHandler, { method: 'GET', headers: auth });
  assert.equal(noGithub.status, 500);
  process.env.GITHUB_TOKEN = ghToken;
});

console.log('\n[R1. AI별 토큰]');

await test('AI 토큰으로 읽기·쓰기 — sender 를 생략하거나 자기 이름으로 보내면 토큰 주인으로 저장', async () => {
  enableAiTokens();
  resetStore();

  const read = await invoke(messagesHandler, { method: 'GET', headers: aiAuth(AI_TOKENS_FIXTURE['뮤즈']) });
  assert.equal(read.status, 200, 'AI 토큰으로도 읽을 수 있어야 합니다');

  const omitted = await invoke(messagesHandler, { method: 'POST', headers: aiAuth(AI_TOKENS_FIXTURE['뮤즈']), body: { text: 'sender 생략' } });
  assert.equal(omitted.status, 201);
  assert.equal(omitted.body.message.sender, '뮤즈', '토큰 주인 이름으로 고정되어야 합니다');

  const own = await invoke(messagesHandler, { method: 'POST', headers: aiAuth(AI_TOKENS_FIXTURE['뮤즈']), body: { sender: '뮤즈', text: '자기 이름' } });
  assert.equal(own.status, 201);
  assert.equal(own.body.message.sender, '뮤즈');

  const legacyOwn = await invoke(messagesHandler, { method: 'POST', headers: aiAuth(AI_TOKENS_FIXTURE['뮤즈']), body: { sender: 'Muse', text: '예전 이름' } });
  assert.equal(legacyOwn.status, 201);
  assert.equal(legacyOwn.body.message.sender, '뮤즈');

  const bearer = await invoke(messagesHandler, { method: 'POST', headers: { authorization: `Bearer ${AI_TOKENS_FIXTURE['제미니']}` }, body: { text: 'Bearer 로 온 제미니' } });
  assert.equal(bearer.status, 201);
  assert.equal(bearer.body.message.sender, '제미니');

  const unknown = await invoke(messagesHandler, { method: 'POST', headers: aiAuth(AI_TOKENS_FIXTURE['피클']), body: { sender: 'ChatGPT', text: '알 수 없는 이름' } });
  assert.equal(unknown.status, 201, '알 수 없는 이름은 토큰 주인으로 저장');
  assert.equal(unknown.body.message.sender, '피클');
  disableAiTokens();
});

await test('AI 토큰으로 Jackie 명의 전송 → 403 (Jackie·별칭 모두)', async () => {
  enableAiTokens();
  resetStore();
  for (const sender of ['Jackie', 'jackie', 'Jarvis']) {
    const res = await invoke(messagesHandler, { method: 'POST', headers: aiAuth(AI_TOKENS_FIXTURE['뮤즈']), body: { sender, text: 'Jackie 인 척' } });
    assert.equal(res.status, 403, `${sender} 는 403 이어야 합니다`);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.error, 'AI 토큰으로는 Jackie 명의로 전송할 수 없습니다.');
  }
  assert.equal(storedMessages().length, 0, '거부된 요청은 저장되지 않아야 합니다');
  assert.equal(gh.writes, 0);
  disableAiTokens();
});

await test('AI 토큰으로 다른 봇 사칭 → 403', async () => {
  enableAiTokens();
  resetStore();
  const cases = [
    [AI_TOKENS_FIXTURE['뮤즈'], '클로드'],
    [AI_TOKENS_FIXTURE['뮤즈'], 'claude'],
    [AI_TOKENS_FIXTURE['뮤즈'], '제미니'],
    [AI_TOKENS_FIXTURE['클로드'], '비서실장'],
    [AI_TOKENS_FIXTURE['피클'], '뮤즈'],
  ];
  for (const [token, sender] of cases) {
    const res = await invoke(messagesHandler, { method: 'POST', headers: aiAuth(token), body: { sender, text: '다른 봇인 척' } });
    assert.equal(res.status, 403, `${sender} 사칭은 403 이어야 합니다`);
    assert.equal(res.body.ok, false);
  }
  assert.equal(storedMessages().length, 0);
  disableAiTokens();
});

await test('AI 토큰으로는 삭제 불가 — 403, 저장소는 그대로', async () => {
  enableAiTokens();
  resetStore();
  seed([{ id: 'keep-1', sender: '피클', text: '남을 글', channel: '전체', ts: new Date().toISOString() }]);
  const res = await invoke(messagesHandler, { method: 'DELETE', headers: aiAuth(AI_TOKENS_FIXTURE['피클']), query: { id: 'keep-1' } });
  assert.equal(res.status, 403);
  assert.equal(storedMessages().length, 1, 'AI 토큰으로는 지울 수 없습니다');
  assert.equal(gh.writes, 0);
  disableAiTokens();
});

await test('AI 토큰이 설정져 있어도 모르는 토큰은 401', async () => {
  enableAiTokens();
  resetStore();
  const res = await invoke(messagesHandler, { method: 'GET', headers: aiAuth('tok-muse-0123456789x') });
  assert.equal(res.status, 401);
  const empty = await invoke(messagesHandler, { method: 'GET' });
  assert.equal(empty.status, 401);
  disableAiTokens();
});

await test('ROOM_SECRET 전환 호환 — AI 토큰이 있어도 어떤 참여자 명의로도 쓰고 지울 수 있음', async () => {
  enableAiTokens();
  resetStore();
  const post = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: '뮤즈', text: 'ROOM_SECRET 으로 보내는 뮤즈' } });
  assert.equal(post.status, 201);
  assert.equal(post.body.message.sender, '뮤즈');
  const jackie = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Jackie', text: 'Jackie 글' } });
  assert.equal(jackie.status, 201);

  const del = await invoke(messagesHandler, { method: 'DELETE', headers: auth, query: { id: post.body.message.id } });
  assert.equal(del.status, 200, 'ROOM_SECRET 은 기존처럼 삭제 가능');
  assert.equal(storedMessages().length, 1);
  disableAiTokens();
});

await test('STRICT_AI_TOKEN_AUTH=true — ROOM_SECRET 은 Jackie 전용으로 잠김', async () => {
  enableAiTokens();
  resetStore();
  process.env.STRICT_AI_TOKEN_AUTH = 'true';

  const aiName = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: '뮤즈', text: 'ROOM_SECRET 으로 AI 명의' } });
  assert.equal(aiName.status, 403);
  assert.match(aiName.body.error, /Jackie 명의로만/);

  const alias = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'muse', text: '예전 이름' } });
  assert.equal(alias.status, 403);

  const jackie = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Jackie', text: 'Jackie 는 통과' } });
  assert.equal(jackie.status, 201);

  const noSender = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { text: 'sender 없음' } });
  assert.equal(noSender.status, 400, '잠긴 상태에서도 sender 는 필요');

  // AI 토큰은 그대로 자기 명의로 쓸 수 있어야 합니다.
  const aiStill = await invoke(messagesHandler, { method: 'POST', headers: aiAuth(AI_TOKENS_FIXTURE['클로드']), body: { sender: '클로드', text: 'AI 토큰은 통과' } });
  assert.equal(aiStill.status, 201);

  const del = await invoke(messagesHandler, { method: 'DELETE', headers: auth, query: { id: jackie.body.message.id } });
  assert.equal(del.status, 200, 'ROOM_SECRET 은 잠긴 상태에서도 삭제 가능');

  // 대소문자 무관
  process.env.STRICT_AI_TOKEN_AUTH = 'TRUE';
  const again = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: '제미니', text: '대문자 TRUE' } });
  assert.equal(again.status, 403);
  disableAiTokens();
});

await test('개별 환경변수 TOKEN_* 도 인식', async () => {
  disableAiTokens();
  resetStore();
  process.env.TOKEN_MUSE = 'env-token-muse';
  process.env.TOKEN_CHIEF = 'env-token-chief';
  try {
    const read = await invoke(messagesHandler, { method: 'GET', headers: aiAuth('env-token-muse') });
    assert.equal(read.status, 200);
    const post = await invoke(messagesHandler, { method: 'POST', headers: aiAuth('env-token-muse'), body: { text: '개별 환경변수' } });
    assert.equal(post.body.message.sender, '뮤즈');
    const impersonate = await invoke(messagesHandler, { method: 'POST', headers: aiAuth('env-token-muse'), body: { sender: '제미니', text: '사칭' } });
    assert.equal(impersonate.status, 403);

    const health = await invoke(healthHandler, { method: 'GET' });
    assert.equal(health.body.aiTokensConfigured, true);
    assert.deepEqual(health.body.aiTokenNames.sort(), ['뮤즈', '비서실장'].sort());
  } finally {
    delete process.env.TOKEN_MUSE;
    delete process.env.TOKEN_CHIEF;
  }
});

await test('parseAiTokens — JSON·name=token·Jackie 무시·빈 값·중복', async () => {
  const json = parseAiTokens({ AI_TOKENS: JSON.stringify({ 뮤즈: 'a', muse: 'a', Jackie: 'jack', 클로드: '', 제미니: 'c' }) });
  assert.deepEqual(json.map((t) => t.name), ['뮤즈', '제미니'], '중복 토큰과 빈 값, Jackie 는 뺍니다');

  const loose = parseAiTokens({ AI_TOKENS: '뮤즈=b, 클로드=d;피클=f' });
  assert.deepEqual(loose.map((t) => t.name), ['뮤즈', '클로드', '피클']);

  const broken = parseAiTokens({ AI_TOKENS: '{not json' });
  assert.deepEqual(broken, [], '깨진 JSON 은 빈 목록');

  const mixed = parseAiTokens({ AI_TOKENS: JSON.stringify({ 뮤즈: 'a' }), TOKEN_MUSE: 'b', TOKEN_PICKLE: 'p' });
  assert.deepEqual(mixed.map((t) => t.name), ['뮤즈', '뮤즈', '피클'], '한 봇에 토큰이 여러 개면 돌려쓰기(교체 기간) 허용');
  assert.deepEqual(aiTokenNames(mixed), ['뮤즈', '피클'], '이름 목록은 한 번만');
  assert.ok(mixed.every((t) => Buffer.isBuffer(t.hash) && t.hash.length === 32), '토큰은 원문이 아니라 해시로 보관');
});

await test('AI 토큰만 있고 ROOM_SECRET 이 없어도 동작 / 둘 다 없으면 500', async () => {
  enableAiTokens();
  resetStore();
  const secret = process.env.ROOM_SECRET;
  delete process.env.ROOM_SECRET;
  try {
    const read = await invoke(messagesHandler, { method: 'GET', headers: aiAuth(AI_TOKENS_FIXTURE['뮤즈']) });
    assert.equal(read.status, 200, 'AI 토큰만으로도 읽을 수 있어야 합니다');

    disableAiTokens();
    const none = await invoke(messagesHandler, { method: 'GET', headers: auth });
    assert.equal(none.status, 500, 'ROOM_SECRET 도 AI 토큰도 없으면 500');
  } finally {
    process.env.ROOM_SECRET = secret;
    disableAiTokens();
  }
});

await test('health — aiTokensConfigured·aiTokenNames 노출, 토큰 값은 노출 금지', async () => {
  enableAiTokens();
  const health = await invoke(healthHandler, { method: 'GET' });
  assert.equal(health.status, 200);
  assert.equal(health.body.aiTokensConfigured, true);
  assert.equal(health.body.strictAiTokenAuth, false);
  assert.equal(health.body.aiTokenNames.length, 5);
  for (const name of Object.keys(AI_TOKENS_FIXTURE)) assert.ok(health.body.aiTokenNames.includes(name), `${name} 이름 필요`);

  const serialized = JSON.stringify(health.body);
  for (const token of Object.values(AI_TOKENS_FIXTURE)) {
    assert.ok(!serialized.includes(token), '토큰 값은 health 에 나오면 안 됩니다');
  }
  assert.ok(!serialized.includes('tok-'), '토큰 흔적이 남으면 안 됩니다');

  disableAiTokens();
  const off = await invoke(healthHandler, { method: 'GET' });
  assert.equal(off.body.aiTokensConfigured, false);
  assert.deepEqual(off.body.aiTokenNames, []);
});

console.log('\n[R2. 지정된 봇만 응답]');

await test('recipients=[비서실장] + 본문 @제미니 → 제미니는 부르지 않음', async () => {
  resetStore();
  process.env.GEMINI_API_KEY = 'fake-gemini-key';
  process.env.XAI_API_KEY = 'fake-xai-key';
  const res = await invoke(messagesHandler, {
    method: 'POST',
    headers: auth,
    body: { sender: 'Jackie', text: '@제미니 이거 봐줘', recipients: ['비서실장'] },
  });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body.autoReplies.map((r) => r.sender), ['비서실장'], 'recipients 에 있는 비서실장만 답해야 합니다');
  assert.equal(res.body.autoReplyTargets.gemini, false);
  assert.deepEqual(gh.aiCalls.map((c) => c.kind), ['grok'], '제미니 API 는 호출되면 안 됩니다');
  const stored = storedMessages();
  assert.equal(stored.length, 2);
  assert.equal(stored[1].sender, '비서실장');
  delete process.env.GEMINI_API_KEY;
  delete process.env.XAI_API_KEY;
});

await test('recipients=[피클] + 본문 @제미니 @비서실장 → 아무 봇도 부르지 않음', async () => {
  resetStore();
  process.env.GEMINI_API_KEY = 'fake-gemini-key';
  process.env.XAI_API_KEY = 'fake-xai-key';
  const res = await invoke(messagesHandler, {
    method: 'POST',
    headers: auth,
    body: { sender: 'Jackie', text: '@제미니 @비서실장 정리 좀', recipients: ['피클'] },
  });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body.autoReplies, []);
  assert.equal(gh.aiCalls.length, 0);
  assert.equal(storedMessages().length, 1);
  delete process.env.GEMINI_API_KEY;
  delete process.env.XAI_API_KEY;
});

await test('recipients=[] (전체) + 본문 멘션 → 기존처럼 멘션된 봇 모두 호출', async () => {
  resetStore();
  process.env.GEMINI_API_KEY = 'fake-gemini-key';
  process.env.XAI_API_KEY = 'fake-xai-key';
  const res = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Jackie', text: '@제미니 @비서실장 각자 한 줄씩', recipients: [] } });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body.autoReplies.map((r) => r.sender), ['제미니', '비서실장']);
  assert.equal(res.body.autoReplyTargets.byRecipients, false);
  assert.equal(gh.aiCalls.length, 2);

  const noField = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Jackie', text: '@제미니 하나만' } });
  assert.deepEqual(noField.body.autoReplies.map((r) => r.sender), ['제미니']);
  delete process.env.GEMINI_API_KEY;
  delete process.env.XAI_API_KEY;
});

await test('비서실장 웹훅도 recipients 를 따른다', async () => {
  resetStore();
  process.env.CHIEF_WEBHOOK_URL = 'https://hooks.test/chief';
  process.env.CHIEF_WEBHOOK_SECRET = 'hook-secret';
  try {
    await invoke(messagesHandler, {
      method: 'POST',
      headers: auth,
      body: { sender: '뮤즈', text: '@비서실장 이거 처리해줘', recipients: ['제미니'] },
    });
    assert.equal(gh.webhooks.length, 0, 'recipients 가 제미니뿐이면 비서실장 웹훅은 부르지 않습니다');

    await invoke(messagesHandler, {
      method: 'POST',
      headers: auth,
      body: { sender: '뮤즈', text: '@제미니 참고만', recipients: ['비서실장'] },
    });
    assert.equal(gh.webhooks.length, 1, 'recipients 에 비서실장이 있으면 본문 멘션과 상관없이 웹훅 호출');
    assert.equal(gh.webhooks[0].body.sender, '뮤즈');
  } finally {
    delete process.env.CHIEF_WEBHOOK_URL;
    delete process.env.CHIEF_WEBHOOK_SECRET;
  }
});

await test('autoReplyTargets — 받는 사람 우선, 비어 있으면 본문 멘션', async () => {
  const { autoReplyTargets } = messagesTest;
  assert.deepEqual(
    autoReplyTargets({ text: '@제미니 @비서실장', recipients: ['비서실장'] }),
    { gemini: false, secretary: true, byRecipients: true }
  );
  assert.deepEqual(
    autoReplyTargets({ text: '아무 멘션 없음', recipients: ['제미니', '비서실장'] }),
    { gemini: true, secretary: true, byRecipients: true }
  );
  assert.deepEqual(autoReplyTargets({ text: '@제미니 @비서실장' }), { gemini: true, secretary: true, byRecipients: false });
  assert.deepEqual(autoReplyTargets({ text: '@제미니', recipients: [] }), { gemini: true, secretary: false, byRecipients: false });
});

console.log('\n[R1 보완 · R6 새 글만 · R9 읽음 표시]');

const ts = (clock) => `2026-12-06T${clock}.000Z`;
const makeMsg = (id, sender, text, extra = {}) => ({
  id,
  sender,
  text,
  channel: '전체',
  ts: ts('00:00:00'),
  ...extra,
});
const ids = (res) => res.body.messages.map((m) => m.id);

await test('R1 보완 — GET viewer: ROOM_SECRET 은 owner·Jackie, 전환 기간엔 locked=false', async () => {
  resetStore();
  disableAiTokens();
  const res = await invoke(messagesHandler, { headers: auth });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.viewer, { role: 'owner', sender: 'Jackie', locked: false });
});

await test('R1 보완 — viewer: STRICT_AI_TOKEN_AUTH=true 면 ROOM_SECRET 도 Jackie 로 잠김', async () => {
  resetStore();
  disableAiTokens();
  process.env.STRICT_AI_TOKEN_AUTH = 'true';
  try {
    const res = await invoke(messagesHandler, { headers: auth });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.viewer, { role: 'owner', sender: 'Jackie', locked: true });
  } finally {
    delete process.env.STRICT_AI_TOKEN_AUTH;
  }
});

await test('R1 보완 — viewer: AI 토큰은 role:ai·발신자 고정·locked:true (GET·POST 응답 모두)', async () => {
  resetStore();
  enableAiTokens();
  try {
    const get = await invoke(messagesHandler, { headers: aiAuth(AI_TOKENS_FIXTURE['클로드']) });
    assert.deepEqual(get.body.viewer, { role: 'ai', sender: '클로드', locked: true });

    const post = await invoke(messagesHandler, {
      method: 'POST',
      headers: aiAuth(AI_TOKENS_FIXTURE['클로드']),
      body: { text: 'viewer 확인' },
    });
    assert.equal(post.status, 201);
    assert.deepEqual(post.body.viewer, { role: 'ai', sender: '클로드', locked: true });
  } finally {
    disableAiTokens();
  }
});

await test('R6 since=<메시지 id> — 그 다음 메시지만, 채널이 달라도 순서 기준', async () => {
  resetStore();
  seed([
    makeMsg('a1', 'Jackie', '첫째'),
    makeMsg('a2', '뮤즈', '둘째', { ts: ts('00:01:00'), channel: '5. 당근 카페' }),
    makeMsg('a3', '클로드', '셋째', { ts: ts('00:02:00') }),
  ]);
  const res = await invoke(messagesHandler, { headers: auth, query: { since: 'a1' } });
  assert.equal(res.status, 200);
  assert.deepEqual(ids(res), ['a2', 'a3']);
  assert.deepEqual(res.body.filter.since, { value: 'a1', mode: 'id', found: true });

  // 아이디가 없으면 '가지는 것 전부 이후'로 안전하게 처리하고, 5xx 없이 200 이어야 합니다.
  const missing = await invoke(messagesHandler, { headers: auth, query: { since: 'trimmed-out-id' } });
  assert.equal(missing.status, 200);
  assert.deepEqual(ids(missing), ['a1', 'a2', 'a3']);
  assert.equal(missing.body.filter.since.found, false);
});

await test('R6 since=<ISO 시각·Unix ms> — strictly 이후만 (같은 시각 제외)', async () => {
  resetStore();
  seed([
    makeMsg('b1', 'Jackie', '이전', { ts: ts('01:00:00') }),
    makeMsg('b2', 'Jackie', '경계', { ts: ts('02:00:00') }),
    makeMsg('b3', 'Jackie', '이후', { ts: ts('03:00:00') }),
  ]);

  const iso = await invoke(messagesHandler, { headers: auth, query: { since: ts('02:00:00') } });
  assert.deepEqual(ids(iso), ['b3']);
  assert.equal(iso.body.filter.since.mode, 'time');

  const unix = await invoke(messagesHandler, {
    headers: auth,
    query: { since: String(Date.parse(ts('02:00:00'))) },
  });
  assert.deepEqual(ids(unix), ['b3']);
});

await test('R6 since + channel + limit — 먼저 since·채널로 거른 뒤 최근 limit 만', async () => {
  resetStore();
  seed([
    makeMsg('c1', 'Jackie', '1번', { ts: ts('00:00:00') }),
    makeMsg('c2', 'Jackie', '2번', { ts: ts('00:01:00') }),
    makeMsg('c3', 'Jackie', '3번', { ts: ts('00:02:00'), channel: '공지' }),
    makeMsg('c4', 'Jackie', '4번', { ts: ts('00:03:00') }),
  ]);
  const res = await invoke(messagesHandler, { headers: auth, query: { since: 'c1', limit: '2' } });
  assert.deepEqual(ids(res), ['c3', 'c4']);

  const notice = await invoke(messagesHandler, { headers: auth, query: { since: 'c1', channel: '공지' } });
  assert.deepEqual(ids(notice), ['c3']);
});

await test('R6 to=<이름·별칭·me> — recipients 또는 본문 @멘션만', async () => {
  resetStore();
  enableAiTokens();
  try {
    seed([
      makeMsg('d1', 'Jackie', '뮤즈에게', { recipients: ['뮤즈'] }),
      makeMsg('d2', 'Jackie', '@muse 확인 부탁'),
      makeMsg('d3', 'Jackie', '클로드에게', { recipients: ['클로드'] }),
      makeMsg('d4', 'Jackie', '아무도 없음'),
    ]);

    const byName = await invoke(messagesHandler, { headers: auth, query: { to: '뮤즈' } });
    assert.deepEqual(ids(byName), ['d1', 'd2']);

    const byAlias = await invoke(messagesHandler, { headers: auth, query: { to: 'Muse' } });
    assert.deepEqual(ids(byAlias), ['d1', 'd2']);

    // to=me — AI 토큰이면 토큰 주인
    const me = await invoke(messagesHandler, { headers: aiAuth(AI_TOKENS_FIXTURE['클로드']), query: { to: 'me' } });
    assert.deepEqual(ids(me), ['d3']);

    // 모르는 이름은 빈 목록 (5xx 아님)
    const unknown = await invoke(messagesHandler, { headers: auth, query: { to: '없는사람' } });
    assert.equal(unknown.status, 200);
    assert.deepEqual(ids(unknown), []);
  } finally {
    disableAiTokens();
  }
});

await test('R9 GET /api/unread — AI 토큰 기준 내 몫만, 새 글이 없으면 0', async () => {
  resetStore();
  seed([]);
  enableAiTokens();
  try {
    const empty = await invoke(unreadHandler, { headers: aiAuth(AI_TOKENS_FIXTURE['뮤즈']) });
    assert.equal(empty.status, 200);
    assert.equal(empty.body.who, '뮤즈');
    assert.equal(empty.body.unreadCount, 0);
    assert.equal(empty.body.hasUnread, false);
    assert.equal(empty.body.latestMessageId, null);

    seed([
      makeMsg('u1', 'Jackie', '뮤즈에게', { recipients: ['뮤즈'], ts: ts('00:01:00') }),
      makeMsg('u2', '클로드', '@muse 이거 봐요', { ts: ts('00:02:00') }),
      makeMsg('u3', 'Jackie', '클로드에게', { recipients: ['클로드'], ts: ts('00:03:00') }),
      makeMsg('u4', '뮤즈', '내가 쓴 글', { recipients: ['뮤즈'], ts: ts('00:04:00') }),
    ]);

    const res = await invoke(unreadHandler, { headers: aiAuth(AI_TOKENS_FIXTURE['뮤즈']) });
    assert.equal(res.body.unreadCount, 2, 'u1·u2 만 내 몫 (u3 은 클로드, u4 는 내가 씀)');
    assert.equal(res.body.latestMessageId, 'u4');
    assert.equal(res.body.lastReadId, null);
  } finally {
    disableAiTokens();
  }
});

await test('R9 GET /api/unread — ROOM_SECRET 은 ?who= 로, 없으면 400', async () => {
  resetStore();
  disableAiTokens();
  seed([makeMsg('w1', 'Jackie', '뮤즈에게', { recipients: ['뮤즈'] })]);

  const missing = await invoke(unreadHandler, { headers: auth });
  assert.equal(missing.status, 400);

  const res = await invoke(unreadHandler, { headers: auth, query: { who: '뮤즈' } });
  assert.equal(res.status, 200);
  assert.equal(res.body.who, '뮤즈');
  assert.equal(res.body.unreadCount, 1);
});

await test('R9 POST /api/unread — lastReadId 저장 후 0, 같은 커서로 다시 받아도 중복 없음', async () => {
  resetStore();
  enableAiTokens();
  try {
    seed([
      makeMsg('r1', 'Jackie', '뮤즈에게', { recipients: ['뮤즈'], ts: ts('00:01:00') }),
      makeMsg('r2', 'Jackie', '@뮤즈 확인', { ts: ts('00:02:00') }),
      makeMsg('r3', 'Jackie', '클로드에게', { recipients: ['클로드'], ts: ts('00:03:00') }),
    ]);

    const before = await invoke(messagesHandler, {
      headers: aiAuth(AI_TOKENS_FIXTURE['뮤즈']),
      query: { unreadOnly: '1' },
    });
    assert.deepEqual(ids(before), ['r1', 'r2']);

    const saved = await invoke(unreadHandler, {
      method: 'POST',
      headers: aiAuth(AI_TOKENS_FIXTURE['뮤즈']),
      body: { lastReadId: 'r2' },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.who, '뮤즈');
    assert.equal(saved.body.readState.lastReadId, 'r2');
    assert.equal(saved.body.readState.lastReadAt, ts('00:02:00'));
    assert.equal(saved.body.unreadCount, 0);

    // 저장된 모양: { 뮤즈: { lastReadId, lastReadAt, updatedAt } }
    assert.equal(storedReadState()['뮤즈'].lastReadId, 'r2');
    assert.ok(storedReadState()['뮤즈'].updatedAt);

    // 다시 조회해도 같은 메시지를 또 주지 않습니다.
    const after = await invoke(messagesHandler, {
      headers: aiAuth(AI_TOKENS_FIXTURE['뮤즈']),
      query: { unreadOnly: '1' },
    });
    assert.deepEqual(ids(after), []);

    const again = await invoke(unreadHandler, { headers: aiAuth(AI_TOKENS_FIXTURE['뮤즈']) });
    assert.equal(again.body.unreadCount, 0);
    assert.equal(again.body.lastReadId, 'r2');

    // 이번에는 messages.json 을 전혀 건드리지 않았어야 합니다.
    assert.equal(gh.writes, 0);
    assert.ok(gh.readStateWrites >= 1);
  } finally {
    disableAiTokens();
  }
});

await test('R9 AI별 독립성 — 뮤즈의 읽음 표시가 클로드의 읽음 상태를 바꾸지 않음', async () => {
  resetStore();
  enableAiTokens();
  try {
    seed([
      makeMsg('i1', 'Jackie', '뮤즈에게', { recipients: ['뮤즈'], ts: ts('00:01:00') }),
      makeMsg('i2', 'Jackie', '클로드에게', { recipients: ['클로드'], ts: ts('00:02:00') }),
      makeMsg('i3', 'Jackie', '@클로드 확인', { ts: ts('00:03:00') }),
    ]);

    await invoke(unreadHandler, {
      method: 'POST',
      headers: aiAuth(AI_TOKENS_FIXTURE['뮤즈']),
      body: { lastReadId: 'i3' },
    });

    const muse = await invoke(unreadHandler, { headers: aiAuth(AI_TOKENS_FIXTURE['뮤즈']) });
    assert.equal(muse.body.unreadCount, 0);

    const claude = await invoke(unreadHandler, { headers: aiAuth(AI_TOKENS_FIXTURE['클로드']) });
    assert.equal(claude.body.unreadCount, 2, '클로드는 아직 i2·i3 을 안 읽었습니다');
    assert.equal(claude.body.lastReadId, null);

    await invoke(unreadHandler, {
      method: 'POST',
      headers: aiAuth(AI_TOKENS_FIXTURE['클로드']),
      body: { messageId: 'i2' },
    });

    const state = storedReadState();
    assert.equal(state['뮤즈'].lastReadId, 'i3', '뮤즈 커서는 그대로');
    assert.equal(state['클로드'].lastReadId, 'i2');

    const museAgain = await invoke(unreadHandler, { headers: aiAuth(AI_TOKENS_FIXTURE['뮤즈']) });
    assert.equal(museAgain.body.lastReadId, 'i3');
    assert.equal(museAgain.body.unreadCount, 0);
  } finally {
    disableAiTokens();
  }
});

await test('R9 unreadOnly — 중간 커서 이후 내 몫만, who 없는 ROOM_SECRET 은 400', async () => {
  resetStore();
  disableAiTokens();
  seed([
    makeMsg('k1', 'Jackie', '뮤즈에게', { recipients: ['뮤즈'], ts: ts('00:01:00') }),
    makeMsg('k2', 'Jackie', '@뮤즈 확인', { ts: ts('00:02:00') }),
    makeMsg('k3', 'Jackie', '클로드에게', { recipients: ['클로드'], ts: ts('00:03:00') }),
    makeMsg('k4', 'Jackie', '뮤즈에게', { recipients: ['뮤즈'], ts: ts('00:04:00') }),
  ]);
  seedReadState({ '뮤즈': { lastReadId: 'k2', lastReadAt: ts('00:02:00'), updatedAt: ts('00:02:30') } });

  const res = await invoke(messagesHandler, { headers: auth, query: { unreadOnly: '1', who: '뮤즈' } });
  assert.equal(res.status, 200);
  assert.deepEqual(ids(res), ['k4']);
  assert.equal(res.body.unread.unreadCount, 1);

  const noWho = await invoke(messagesHandler, { headers: auth, query: { unreadOnly: '1' } });
  assert.equal(noWho.status, 400);
});

await test('R9 POST /api/unread — 없는 id 는 404, id·시각 둘 다 없으면 400, who 는 토큰 주인 고정', async () => {
  resetStore();
  enableAiTokens();
  try {
    seed([makeMsg('p1', 'Jackie', '클로드에게', { recipients: ['클로드'] })]);

    const notFound = await invoke(unreadHandler, {
      method: 'POST',
      headers: aiAuth(AI_TOKENS_FIXTURE['클로드']),
      body: { lastReadId: 'nope' },
    });
    assert.equal(notFound.status, 404);

    const noArgs = await invoke(unreadHandler, {
      method: 'POST',
      headers: aiAuth(AI_TOKENS_FIXTURE['클로드']),
      body: {},
    });
    assert.equal(noArgs.status, 400);

    // AI 토큰은 body.who 를 무시하고 토큰 주인으로 저장합니다.
    const forced = await invoke(unreadHandler, {
      method: 'POST',
      headers: aiAuth(AI_TOKENS_FIXTURE['클로드']),
      body: { lastReadId: 'p1', who: '뮤즈' },
    });
    assert.equal(forced.status, 200);
    assert.equal(forced.body.who, '클로드');
    const state = storedReadState();
    assert.equal(state['클로드'].lastReadId, 'p1');
    assert.equal(state['뮤즈'], undefined);

    // 보관 한도 밖 id 라도 lastReadAt 을 주면 저장됩니다.
    const byTime = await invoke(unreadHandler, {
      method: 'POST',
      headers: aiAuth(AI_TOKENS_FIXTURE['클로드']),
      body: { lastReadId: 'trimmed-out', lastReadAt: ts('05:00:00') },
    });
    assert.equal(byTime.status, 200);
    assert.equal(byTime.body.readState.lastReadAt, ts('05:00:00'));
  } finally {
    disableAiTokens();
  }
});

await test('R9 POST /api/unread — SHA 충돌(409) 시 다시 읽어 저장, 다른 AI 키 보존', async () => {
  resetStore();
  enableAiTokens();
  try {
    seed([makeMsg('s1', 'Jackie', '전체 공지', { ts: ts('00:05:00') })]);
    seedReadState({ '제미니': { lastReadId: null, lastReadAt: ts('00:01:00'), updatedAt: ts('00:01:00') } });
    gh.readStateConflictOnce = 1;

    const res = await invoke(unreadHandler, {
      method: 'POST',
      headers: aiAuth(AI_TOKENS_FIXTURE['뮤즈']),
      body: { lastReadId: 's1' },
    });
    assert.equal(res.status, 200);
    assert.ok(gh.readStateWrites >= 2, '409 후 재시도로 2번 이상 시도');

    const state = storedReadState();
    assert.equal(state['뮤즈'].lastReadId, 's1');
    assert.equal(state['제미니'].lastReadAt, ts('00:01:00'), '다른 AI 상태는 그대로');
  } finally {
    disableAiTokens();
  }
});

await test('R9 — 인증 없음·GET 아닌 메서드·OPTIONS 처리', async () => {
  resetStore();
  const noAuth = await invoke(unreadHandler, {});
  assert.equal(noAuth.status, 401);

  const options = await invoke(unreadHandler, { method: 'OPTIONS' });
  assert.equal(options.status, 204);

  const del = await invoke(unreadHandler, { method: 'DELETE', headers: auth });
  assert.equal(del.status, 405);
});

console.log('\n[R7. 인계 카드]');

const handoffBody = (extra = {}) => ({
  sender: '클로드',
  channel: '5. 당근 카페',
  recipients: ['뮤즈'],
  type: 'handoff',
  handoff: {
    project: '  당근 카페 Lv.5  ',
    task: '  주간 미션 3개 발행  ',
    doneCriteria: '초안 3개 작성 · 미션 링크 보고',
    notionLogId: 'page-1234',
    links: ['https://www.notion.so/x?y=1', 'www.example.com/a', 'javascript:alert(1)', 'data:text/html,abc', 'https://drive.google.com/f'],
    jackieMessageId: 'm-abc123',
  },
  ...extra,
});

await test('R7 인계 카드 — 정상 생성: 필드 정규화·text 자동 생성·type 저장', async () => {
  resetStore();
  disableAiTokens();
  const res = await invoke(messagesHandler, { method: 'POST', headers: auth, body: handoffBody() });
  assert.equal(res.status, 201);

  const message = res.body.message;
  assert.equal(message.type, 'handoff');
  assert.equal(message.text, '[인계] 당근 카페 Lv.5 - 주간 미션 3개 발행', 'text 가 비면 [인계] 프로젝트 - 할 일 로 채워져야 합니다');
  assert.equal(message.handoff.project, '당근 카페 Lv.5', '앞뒤 공백은 트림');
  assert.equal(message.handoff.task, '주간 미션 3개 발행');
  assert.equal(message.handoff.doneCriteria, '초안 3개 작성 · 미션 링크 보고');
  assert.equal(message.handoff.notionLogId, 'page-1234');
  assert.equal(message.handoff.jackieMessageId, 'm-abc123');
  assert.deepEqual(
    message.handoff.links,
    ['https://www.notion.so/x?y=1', 'https://www.example.com/a', 'https://drive.google.com/f'],
    'http(s) 만 남기고 스킴 없는 주소는 https 로 보정, javascript:/data: 는 버림'
  );
  assert.deepEqual(message.recipients, ['뮤즈'], '받는 사람은 일반 메시지와 똑같이 저장');

  const stored = storedMessages()[0];
  assert.equal(stored.type, 'handoff');
  assert.equal(stored.text, message.text);
  assert.deepEqual(stored.handoff, message.handoff);
});

await test('R7 인계 카드 — task 와 text 가 둘 다 비면 400(저장 안 됨)', async () => {
  resetStore();
  const res = await invoke(messagesHandler, {
    method: 'POST',
    headers: auth,
    body: { sender: 'Jackie', type: 'handoff', handoff: { project: '프로젝트만' } },
  });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /task/);
  assert.equal(storedMessages().length, 0, '400 이면 아무것도 저장하지 않습니다');

  // 메모(text)만 있어도 카드는 보낼 수 있습니다.
  const memoOnly = await invoke(messagesHandler, {
    method: 'POST',
    headers: auth,
    body: { sender: 'Jackie', type: 'handoff', text: '메모만 있는 카드' },
  });
  assert.equal(memoOnly.status, 201);
  assert.equal(memoOnly.body.message.text, '메모만 있는 카드');
  assert.equal(memoOnly.body.message.type, 'handoff');
});

await test('R7 인계 카드 — type 은 text·handoff 만(대소문자 허용), 그 외 400', async () => {
  resetStore();
  const unknown = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Jackie', text: 'x', type: 'card' } });
  assert.equal(unknown.status, 400);
  assert.equal(storedMessages().length, 0);

  const upper = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Jackie', text: '대문자', type: 'TEXT' } });
  assert.equal(upper.status, 201);
  assert.ok(!('type' in upper.body.message), "'TEXT' 는 기본 text 로 보고 예전 모양(필드 없음)으로 저장");

  assert.equal(messagesTest.normalizeMessageType(undefined), 'text');
  assert.equal(messagesTest.normalizeMessageType(''), 'text');
  assert.equal(messagesTest.normalizeMessageType('HANDOFF'), 'handoff');
  assert.equal(messagesTest.normalizeMessageType('card'), null);
});

await test('R7 하위 호환 — type 없는 일반 메시지는 예전과 똑같은 모양', async () => {
  resetStore();
  const res = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Jackie', text: '그냥 메시지' } });
  assert.equal(res.status, 201);
  assert.deepEqual(
    Object.keys(res.body.message).sort(),
    ['channel', 'id', 'sender', 'text', 'ts'],
    'type·handoff 필드가 붙지 않아야 합니다'
  );
  assert.ok(!('type' in res.body.message));
  assert.ok(!('handoff' in res.body.message));
  assert.equal(res.body.message.text, '그냥 메시지');

  // type: 'text' 를 명시해도 같은 모양입니다.
  const explicit = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Jackie', text: '명시적 텍스트', type: 'text' } });
  assert.equal(explicit.status, 201);
  assert.deepEqual(Object.keys(explicit.body.message).sort(), ['channel', 'id', 'sender', 'text', 'ts']);
});

await test('R7 인계 카드 — 최상위 동명 필드·JSON 문자열도 인식, 깨진 handoff 는 400', async () => {
  resetStore();
  const flat = await invoke(messagesHandler, {
    method: 'POST',
    headers: auth,
    body: { sender: '뮤즈', type: 'handoff', project: '플랫', task: '최상위 필드', doneCriteria: '기준', jackieId: 'm-1' },
  });
  assert.equal(flat.status, 201);
  assert.equal(flat.body.message.handoff.project, '플랫');
  assert.equal(flat.body.message.handoff.task, '최상위 필드');
  assert.equal(flat.body.message.handoff.jackieMessageId, 'm-1', 'jackieId 별칭도 허용');
  assert.equal(flat.body.message.text, '[인계] 플랫 - 최상위 필드');

  const json = await invoke(messagesHandler, {
    method: 'POST',
    headers: auth,
    body: { sender: '뮤즈', type: 'handoff', handoff: JSON.stringify({ project: 'JSON', task: '문자열 카드' }) },
  });
  assert.equal(json.status, 201);
  assert.equal(json.body.message.handoff.project, 'JSON');

  const broken = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: '뮤즈', type: 'handoff', handoff: '{not json' } });
  assert.equal(broken.status, 400);

  const array = await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: '뮤즈', type: 'handoff', handoff: ['a'] } });
  assert.equal(array.status, 400);
});

await test('R7 검색(q) — 카드 내부 필드까지 찾고, 일반 검색·필터도 그대로', async () => {
  resetStore();
  await invoke(messagesHandler, { method: 'POST', headers: auth, body: handoffBody() });
  await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: 'Jackie', text: '평범한 메시지', channel: '공지' } });

  const byProject = await invoke(messagesHandler, { headers: auth, query: { q: '당근 카페 Lv.5' } });
  assert.equal(byProject.body.messages.length, 1);
  assert.equal(byProject.body.filter.q, '당근 카페 Lv.5');

  const byNotion = await invoke(messagesHandler, { headers: auth, query: { q: 'page-1234' } });
  assert.equal(byNotion.body.messages.length, 1, 'notionLogId 로도 찾힙니다');

  const byLink = await invoke(messagesHandler, { headers: auth, query: { q: 'drive.google.com' } });
  assert.equal(byLink.body.messages.length, 1, 'links 로도 찾힙니다');

  const byJackieId = await invoke(messagesHandler, { headers: auth, query: { q: 'm-abc123' } });
  assert.equal(byJackieId.body.messages.length, 1, 'jackieMessageId 로도 찾힙니다');

  const none = await invoke(messagesHandler, { headers: auth, query: { q: '없는말' } });
  assert.equal(none.body.messages.length, 0);

  const normal = await invoke(messagesHandler, { headers: auth, query: { q: '평범' } });
  assert.deepEqual(normal.body.messages.map((m) => m.text), ['평범한 메시지']);

  const combined = await invoke(messagesHandler, { headers: auth, query: { q: '당근', channel: '5. 당근 카페', to: '뮤즈' } });
  assert.equal(combined.body.messages.length, 1, 'q·channel·to 를 같이 쓸 수 있습니다');

  const { messageMatchesQuery } = messagesTest;
  assert.equal(messageMatchesQuery({ text: 'x' }, ''), true);
  assert.equal(messageMatchesQuery({ text: '', handoff: { doneCriteria: '초안 3개' } }, '초안'), true);
  assert.equal(messageMatchesQuery({ text: '' }, '초안'), false);
});

await test('R7 인계 카드 — 비서실장 알림(웹훅)에 type·handoff 가 함께 실림', async () => {
  resetStore();
  process.env.CHIEF_WEBHOOK_URL = 'https://hooks.test/chief';
  process.env.CHIEF_WEBHOOK_SECRET = 'hook-secret';
  try {
    const res = await invoke(messagesHandler, {
      method: 'POST',
      headers: auth,
      body: { sender: '클로드', recipients: ['비서실장'], type: 'handoff', handoff: { project: '알림', task: '웹훅 확인' } },
    });
    assert.equal(res.status, 201);
    assert.equal(gh.webhooks.length, 1);
    assert.equal(gh.webhooks[0].body.type, 'handoff');
    assert.equal(gh.webhooks[0].body.handoff.task, '웹훅 확인');
    assert.equal(gh.webhooks[0].body.text, '[인계] 알림 - 웹훅 확인');

    resetStore();
    await invoke(messagesHandler, { method: 'POST', headers: auth, body: { sender: '클로드', recipients: ['비서실장'], text: '일반 알림' } });
    assert.equal(gh.webhooks.length, 1);
    assert.ok(!('type' in gh.webhooks[0].body), '일반 메시지 웹훅 모양은 그대로');
  } finally {
    delete process.env.CHIEF_WEBHOOK_URL;
    delete process.env.CHIEF_WEBHOOK_SECRET;
  }
});

await test('R7 정규화 도우미 — 링크 보정·상한·문자열 분리', async () => {
  const { normalizeHandoffLink, normalizeHandoffLinks, MAX_HANDOFF_LINKS } = messagesTest;
  assert.equal(normalizeHandoffLink('https://a.com/x'), 'https://a.com/x');
  assert.equal(normalizeHandoffLink('www.naver.com'), 'https://www.naver.com/');
  assert.equal(normalizeHandoffLink('naver.com/blog/1'), 'https://naver.com/blog/1');
  assert.equal(normalizeHandoffLink('javascript:alert(1)'), '');
  assert.equal(normalizeHandoffLink('data:text/html,abc'), '');
  assert.equal(normalizeHandoffLink('/relative/path'), '');
  assert.equal(normalizeHandoffLink('그냥 문장입니다'), '');
  assert.equal(normalizeHandoffLink('x'.repeat(3000)), '');

  assert.deepEqual(
    normalizeHandoffLinks('https://a.com, https://a.com\nwww.b.com'),
    ['https://a.com/', 'https://www.b.com/'],
    '쉼표·줄바꿈 구분과 중복 제거'
  );
  const many = normalizeHandoffLinks(Array.from({ length: 30 }, (_, i) => `https://example.com/${i}`));
  assert.equal(many.length, MAX_HANDOFF_LINKS);
  assert.deepEqual(normalizeHandoffLinks(undefined), []);
});

console.log('\n[api/health.js]');

await test('health: 키 값은 숨기고 설정 여부만 반환', async () => {
  const res = await invoke(healthHandler, { method: 'GET' });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.githubConfigured, true);
  assert.equal(res.body.geminiAutoReply, false);
  assert.equal(res.body.grokAutoReply, false);
  assert.equal(res.body.roomSecretConfigured, true);
  const serialized = JSON.stringify(res.body);
  assert.ok(!serialized.includes('test-secret'));
  assert.ok(!serialized.includes('test-github-token'));

  process.env.GEMINI_API_KEY = 'x';
  const on = await invoke(healthHandler, { method: 'GET' });
  assert.equal(on.body.geminiAutoReply, true);
  delete process.env.GEMINI_API_KEY;
});

console.log('\n[public/index.html]');

await test('필수 UI 요소와 참여자/채널이 모두 존재', async () => {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');
  for (const id of ['gate', 'tokenInput', 'app', 'tabs', 'messages', 'senderSelect', 'channelSelect', 'text', 'send', 'apiBtn', 'apiModal', 'logoutBtn', 'searchInput', 'searchClear', 'searchCount', 'searchRecipient', 'searchLimit', 'splitHint']) {
    assert.ok(html.includes(`id="${id}"`), `#${id} 없음`);
  }
  for (const name of ['Jackie', '뮤즈', '클로드', '제미니', '비서실장', '피클']) {
    assert.ok(html.includes(`name: '${name}'`), `PEOPLE 에 ${name} 없음`);
  }
  for (const old of ['Muse', 'Claude', 'Gemini']) {
    assert.ok(!html.includes(`name: '${old}'`), `PEOPLE 에 예전 이름 ${old} 가 남아 있으면 안 됩니다`);
  }
  assert.ok(!html.includes('제미나이'), '제미니 철자를 써야 합니다');
  for (const alias of ["muse: '뮤즈'", "claude: '클로드'", "gemini: '제미니'", "jarvis: 'Jackie'"]) {
    assert.ok(html.includes(alias), `별칭 ${alias} 필요`);
  }
  assert.ok(html.includes('@제미니 · @비서실장 으로 호출'), 'placeholder 는 @제미니 안내로 바뀌어야 합니다');
  assert.ok(html.includes('<b>@제미니</b>'), 'API 안내에 @제미니 필요');
  assert.ok(html.includes("grok: '비서실장'"), '예전 이름 Grok → 비서실장 별칭 필요');
  assert.ok(!html.includes("'Grok', color:"), '참여자 목록에 Grok 이 남아 있으면 안 됩니다');
  assert.ok(!html.includes('@grok 으로 호출'), 'placeholder 는 @비서실장 안내로 바뀌어야 합니다');
  assert.ok(html.includes('Jackie (나)'), '보내는 사람 기본값 Jackie (나) 필요');
  assert.ok(!html.includes('Jarvis (나)'), 'Jarvis (나) 는 남아 있으면 안 됩니다');
  for (const channel of [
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
  ]) {
    assert.ok(html.includes(channel), `채널 '${channel}' 없음`);
  }
  assert.ok(html.includes('localStorage'), 'localStorage 저장 필요');
  assert.ok(html.includes('setInterval'), '자동 폴링 필요');
  assert.ok(html.includes('Shift+Enter'), 'Shift+Enter 안내 필요');
});

await test('인라인 스크립트 문법 검사 (vm.Script)', async () => {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'script 블록 없음');
  new vm.Script(match[1], { filename: 'public/index.html#inline' });
  assert.equal((html.match(/<script/g) || []).length, 1);
  assert.equal((html.match(/<div/g) || []).length, (html.match(/<\/div>/g) || []).length);
  assert.ok(html.includes('@media'), '반응형 CSS 필요');
});

await test('레이아웃·검색·삭제 UI 가 들어 있는지 검사', async () => {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');

  // 1) 상단 탭 잘림 방지 — 헤더·탭·검색바는 flex 로 줄어들지 않아야 합니다.
  const css = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));
  assert.match(css, /\.topbar\s*{[^}]*flex:\s*0 0 auto/, '.topbar 에 flex: 0 0 auto 필요');
  assert.match(css, /\.tabs\s*{[^}]*flex:\s*0 0 auto/, '.tabs 에 flex: 0 0 auto 필요');
  assert.match(css, /\.tabs\s*{[^}]*min-height:/, '.tabs 에 min-height 필요');
  assert.match(css, /\.searchbar\s*{[^}]*flex:\s*0 0 auto/, '.searchbar 에 flex: 0 0 auto 필요');
  assert.match(css, /\.composer\s*{[^}]*flex:\s*0 0 auto/, '.composer 에 flex: 0 0 auto 필요');
  assert.match(css, /\.messages\s*{[^}]*min-height:\s*0/, '.messages 에 min-height: 0 필요');

  // 2) 공지 탭 — 채널 목록 순서: 전체 → 공지 → 1번…
  const channelsBlock = html.slice(html.indexOf('const CHANNELS = ['), html.indexOf('];', html.indexOf('const CHANNELS = [')));
  const order = [...channelsBlock.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.equal(order[0], '전체');
  assert.equal(order[1], '공지', '전체 다음이 공지여야 합니다');
  assert.ok(order.includes('10. 시니어 정보 쇼츠'));
  assert.ok(html.includes('id="channelSelect"'), '보내는 채널 드롭다운 필요');

  // 3) 검색 UI
  assert.ok(html.includes('placeholder="메시지·보낸 사람·받는 사람 검색..."'), '검색 입력창 placeholder 필요');
  assert.ok(html.includes("state.query"), '검색어 상태 필요');
  assert.ok(html.includes('matchesQuery'), '본문·보낸 사람 매칭 함수 필요');
  assert.ok(html.includes('toLowerCase'), '대소문자 무시 매칭 필요');
  assert.ok(html.includes('건 검색됨'), '검색 결과 건수 표시 필요');

  // 4) 삭제 UI
  assert.ok(html.includes('del-btn'), '삭제 버튼 스타일 필요');
  assert.ok(html.includes("confirm('이 메시지를 삭제할까요?')"), '삭제 확인창 필요');
  assert.ok(html.includes("method: 'DELETE'"), 'DELETE 요청 필요');
  assert.ok(html.includes('/api/messages?id='), 'id 쿼리로 삭제 필요');
});

console.log('\n[받는 사람·입력창 확장]');

await test('받는 사람 다중 선택 UI — 칩 목록·전체 해제·전송 본문 반영', async () => {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');
  const css = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));

  // 1) 입력 영역 받는 사람 칩
  assert.ok(html.includes('id="recipients"'), '받는 사람 영역(#recipients) 필요');
  assert.ok(html.includes('id="recipientChips"'), '받는 사람 칩 목록(#recipientChips) 필요');
  assert.match(html, /입력창|받는 사람/, '받는 사람 라벨 필요');
  assert.ok(html.includes('recipient-chip'), '칩 스타일 필요');
  assert.match(css, /\.recipients\s*{[^}]*display:\s*flex/, '.recipients 는 flex 행 필요');
  assert.match(css, /\.recipient-chips\s*{[^}]*overflow-x:\s*auto/, '좁은 화면 가로 스크롤 필요');
  assert.match(css, /\.recipient-chip\.active/, '선택 상태 스타일 필요');

  // 2) 상태·토글·전송
  assert.ok(html.includes('recipients: []'), 'state.recipients 초기값 필요');
  assert.ok(html.includes('function toggleRecipient'), '중복 선택/해제 함수 필요');
  assert.ok(html.includes('function renderRecipientChips'), '칩 렌더 함수 필요');
  assert.ok(html.includes("textContent = '전체'"), '아무도 안 골랐을 때 전체 상태 필요');
  assert.match(html, /recipients\.length \? \{ recipients \} : \{\}/, 'POST 본문에 recipients 전달 필요');
  assert.ok(html.includes("badge.className = 'to-badge'"), '말풍선 받는 사람 배지 필요');
  assert.ok(html.includes('`→ ${to.join(\', \')}`'), '→ 이름1, 이름2 형태 배지 필요');

  // 3) API 연동법 안내
  assert.ok(html.includes('recipients: ["뮤즈", "클로드"]'), 'API 모달에 recipients 예시 필요');
  assert.ok(html.includes('recipients(선택)'), 'API 모달 curl 예시에 recipients 안내 필요');
});

await test('API 모달 — R1(AI별 토큰)·R2(받는 사람만 응답) 안내', async () => {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');

  // 1) R1 — AI 토큰 안내·탭
  for (const needle of ['AI 토큰', 'AI_TOKENS', 'TOKEN_MUSE', 'TOKEN_CLAUDE', 'TOKEN_GEMINI', 'TOKEN_CHIEF', 'TOKEN_PICKLE', 'STRICT_AI_TOKEN_AUTH']) {
    assert.ok(html.includes(needle), `API 모달에 ${needle} 안내 필요`);
  }
  assert.ok(html.includes('data-code="ai"'), 'AI 토큰 탭 필요');
  assert.ok(html.includes('토큰 주인으로 고정'), '발신자 강제 고정 안내 필요');
  assert.ok(html.includes('Jackie 명의 전송은 403'), 'Jackie 명의 거부 안내 필요');
  assert.ok(html.includes('ROOM_SECRET</code> 전용(AI 토큰은 403)'), '삭제 권한 안내 필요');
  assert.ok(html.includes('state.samples?.[state.codeTab]'), 'AI 토큰 탭도 같은 샘플 렌더러를 씁니다');

  // 2) R2 — 받는 사람을 지정하면 그 안의 봇만
  assert.ok(html.includes('받는 사람을 지정하면 본문 @멘션과 상관없이 그 안의 봇만'), 'R2 안내 필요');

  // 3) 토큰 값은 자리표시자만 (실제 토큰처럼 보이는 값 금지)
  const samples = html.slice(html.indexOf('ai: ['), html.indexOf('].join', html.indexOf('ai: [')));
  assert.ok(!/tok_[A-Za-z0-9]{16,}/.test(samples), '샘플에 긴 실제 토큰처럼 보이는 값이 있으면 안 됩니다');
  assert.ok(samples.includes('$TOKEN_CLAUDE'), '샘플은 환경변수 이름을 씁니다');

  // 4) 기존 Jackie 로그인 화면은 그대로
  assert.ok(html.includes('id="gate"'));
  assert.ok(html.includes('headers: { \'x-room-token\': token }'), '로그인 확인 요청은 그대로 ROOM_SECRET 을 씁니다');
});

await test('R1 보완 UI — 로그인 안내·작성자 고정 배지·viewer 반영', async () => {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');

  assert.ok(html.includes('방 비밀번호 또는 AI별 토큰'), '로그인 안내문구 필요');
  assert.ok(html.includes('id="senderLock"'), '작성자 고정 배지 필요');
  assert.ok(html.includes('state.viewer = data.viewer'), '로그인 응답의 viewer 를 반영해야 합니다');

  // applyViewer 본문을 그대로 꺼내 가짜 els/state 로 실행합니다.
  const start = html.indexOf('function applyViewer()');
  const end = html.indexOf('async function enter(', start);
  assert.ok(start > 0 && end > start, 'applyViewer 를 찾지 못했습니다');
  const applyViewer = new Function(
    'els',
    'state',
    `${html.slice(start, end)}\nreturn applyViewer;`
  );

  const els = {
    senderSelect: { value: '', disabled: false, title: '' },
    senderLock: { hidden: true, textContent: '' },
  };
  const state = { viewer: null, sender: 'Jackie' };
  const run = applyViewer(els, state); // 안쪽 applyViewer 를 꺼내 가짜 els/state 에 묶습니다.
  run();

  // AI 토큰 — 그 이름으로 고정·비활성·배지
  state.viewer = { role: 'ai', sender: '클로드', locked: true };
  run();
  assert.equal(state.sender, '클로드');
  assert.equal(els.senderSelect.value, '클로드');
  assert.equal(els.senderSelect.disabled, true);
  assert.equal(els.senderLock.hidden, false);
  assert.match(els.senderLock.textContent, /작성자 고정: 클로드/);

  // ROOM_SECRET 전환 기간 — 기존처럼 고를 수 있음
  state.viewer = { role: 'owner', sender: 'Jackie', locked: false };
  state.sender = '뮤즈';
  run();
  assert.equal(state.sender, 'Jackie');
  assert.equal(els.senderSelect.disabled, false);
  assert.equal(els.senderLock.hidden, true);

  // ROOM_SECRET + STRICT_AI_TOKEN_AUTH — Jackie 로 잠깁니다.
  state.viewer = { role: 'owner', sender: 'Jackie', locked: true };
  run();
  assert.equal(els.senderSelect.disabled, true);
  assert.match(els.senderLock.textContent, /작성자 고정: Jackie/);
});

await test('API 모달 — R6(since·to)·R9(unread) 사용법 안내', async () => {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');
  for (const needle of ['since=', 'to=me', 'unreadOnly=1', '/api/unread', 'data/read-state.json', '새 글·읽음 (R6·R9)']) {
    assert.ok(html.includes(needle), `R6·R9 안내에 ${needle} 필요`);
  }
  assert.ok(html.includes('lastReadId'), '커서 저장 본문 안내 필요');
  assert.ok(html.includes('AI마다 커서가 따로'), 'AI별 독립성 안내 필요');
});

await test('검색 바 받는 사람 필터 — 전체+참여자 선택·조건 결합·초기화', async () => {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');
  const css = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));

  assert.ok(html.includes('id="searchRecipient"'), '검색 바 받는 사람 필터(#searchRecipient) 필요');
  assert.match(css, /\.search-recipient\s*{/, '받는 사람 필터 스타일 필요');
  assert.ok(html.includes("state.searchRecipient"), '검색 필터 상태 필요');
  assert.ok(html.includes('function matchesRecipient'), '받는 사람 필터 매칭 함수 필요');
  assert.ok(html.includes("all.textContent = '받는 사람: 전체'"), '필터 기본값 전체 필요');
  assert.ok(html.includes("els.searchRecipient.addEventListener('change'"), '필터 변경 이벤트 필요');

  // 검색어만 있을 때는 본문·보낸 사람·받는 사람 이름을 모두 검색
  const queryBlock = html.slice(html.indexOf('function matchesQuery'), html.indexOf('// 검색 바의 받는 사람 필터'));
  assert.match(queryBlock, /recipientsOf\(m\)/, '검색어 매칭에 받는 사람 이름이 포함돼야 합니다');

  // 조건 결합: 채널 → 받는 사람 → 검색어 순으로 좁혀야 합니다.
  const renderBlock = html.slice(html.indexOf('function renderMessages'), html.indexOf('function deleteMessage'));
  assert.match(renderBlock, /matchesRecipient\(m, to\)/, '채널 결과에 받는 사람 필터를 적용해야 합니다');
  assert.match(renderBlock, /matchesQuery\(m, q\)/, '받는 사람 필터 뒤에 검색어를 적용해야 합니다');
  assert.match(renderBlock, /const searching = Boolean\(q\) \|\| Boolean\(to\)/, '검색어 없이 필터만 골라도 검색 상태여야 합니다');

  // 초기화
  const clearBlock = html.slice(html.indexOf('function clearSearch'), html.indexOf("els.text.addEventListener('input'"));
  assert.match(clearBlock, /state\.searchRecipient = ''/, '검색 초기화 시 받는 사람 필터도 해제');
  assert.match(clearBlock, /els\.searchRecipient\.value = ''/, '필터 select 도 전체로 되돌려야 합니다');
});

// 받는 사람 매칭 블록을 실제 UI 코드에서 그대로 꺼내 실행합니다. (canonicalName·recipientsOf 는 같은 규칙으로 대신합니다)
async function loadRecipientHelpers() {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');
  const marker = '// ---- 받는 사람 매칭 (테스트에서 그대로 추출해 검증합니다) ----';
  const start = html.indexOf(marker);
  const end = html.indexOf('// ---- 받는 사람 매칭 끝 ----');
  assert.ok(start > 0 && end > start, '받는 사람 매칭 블록을 찾지 못했습니다');
  const source = html.slice(start + marker.length, end);

  const aliases = { jarvis: 'Jackie', muse: '뮤즈', claude: '클로드', gemini: '제미니', grok: '비서실장' };
  const canonicalName = (name) => aliases[String(name || '').trim().toLowerCase()] || String(name || '').trim();
  const recipientsOf = (m) => (Array.isArray(m?.recipients) ? m.recipients.map(canonicalName).filter(Boolean) : []);

  const factory = new Function('canonicalName', 'recipientsOf', `${source}\nreturn { hasMention, matchesRecipient };`);
  return factory(canonicalName, recipientsOf);
}

await test('받는 사람 필터 — recipients 없는 옛 메시지도 본문 @멘션으로 매칭', async () => {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');
  const { hasMention, matchesRecipient } = await loadRecipientHelpers();

  // 1) 본문 @멘션 (새 이름·예전 이름 모두, 대소문자 무시)
  const cases = [
    ['@비서실장 들어왔니?', '비서실장'],
    ['@grok 들어와있니?', '비서실장'],
    ['@뮤즈 확인 부탁해', '뮤즈'],
    ['@muse 들어와 있니?', '뮤즈'],
    ['@클로드 검수 끝났어', '클로드'],
    ['@claude 네이버 블로그 업무 완료했어', '클로드'],
    ['@제미니 안녕!', '제미니'],
    ['@Gemini 들어와있어?', '제미니'],
    ['@gemini 안녕!', '제미니'],
    ['@피클 확인해 줘', '피클'],
    ['@pickle 확인 부탁', '피클'],
    ['@Jackie 이거 봐', 'Jackie'],
    ['@jarvis 이거 봐', 'Jackie'],
    ['(@비서실장)', '비서실장'],
    ['@비서실장님 확인 부탁드려요', '비서실장'],
    ['앞 문장.\n@비서실장 이어서 부탁해', '비서실장'],
  ];
  for (const [text, name] of cases) {
    assert.equal(matchesRecipient({ text }, name), true, `'${text}' → ${name} 로 매칭되어야 합니다`);
  }

  // 2) 매칭되면 안 되는 경우 — @ 없음, 다른 낱말의 일부
  const noCases = [
    ['비서실장님께 물어봤어요', '비서실장'],
    ['@제미니봇 테스트', '제미니'],
    ['@grokking 이게 뭐야', '비서실장'],
    ['@비서실장 들어왔니?', '뮤즈'],
    ['@claude 확인', '제미니'],
    ['메일 보냈어', '피클'],
  ];
  for (const [text, name] of noCases) {
    assert.equal(matchesRecipient({ text }, name), false, `'${text}' 는 ${name} 로 매칭되면 안 됩니다`);
  }

  // 3) recipients 가 있으면 본문에 멘션이 없어도 매칭 (기존 동작 유지)
  const withRecipients = { text: '확인 부탁해요', recipients: ['뮤즈', 'Claude'] };
  assert.equal(matchesRecipient(withRecipients, '뮤즈'), true);
  assert.equal(matchesRecipient(withRecipients, '클로드'), true, '예전 이름 recipients 도 새 이름으로 정규화');
  assert.equal(matchesRecipient(withRecipients, '제미니'), false);
  assert.equal(matchesRecipient({ text: '아무 말' }, ''), true, '필터가 전체면 모두 통과');
  assert.equal(matchesRecipient({ text: '아무 말' }, '피클'), false);

  // 4) 대소문자·공백·문장부호 경계
  assert.equal(hasMention('@GROK 확인', '비서실장'), true);
  assert.equal(hasMention('메일 @grok, 확인', '비서실장'), true);
  assert.equal(hasMention(null, '비서실장'), false);
  assert.equal(hasMention('@없는사람', '비서실장'), false);

  // 5) 필터는 본문 멘션으로 찾되, 말풍선 배지는 recipients 가 있을 때만 붙입니다.
  const badgeBlock = html.slice(html.indexOf('const to = recipientsOf(m);'), html.indexOf("const time = document.createElement('span')"));
  assert.match(badgeBlock, /if \(to\.length\)/, '받는 사람 배지는 실제 recipients 가 있을 때만 표시');
  assert.ok(!/hasMention/.test(badgeBlock), '본문 멘션으로 억지 배지를 붙이지 않습니다');
});

await test('입력창 확장 — 포커스 120px·최대 220px·전송 후 컴팩트 복구', async () => {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');
  const css = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));

  const textBlock = css.slice(css.indexOf('#text {'), css.indexOf('#text:focus'));
  assert.match(textBlock, /height:\s*46px/, '평소 높이 46px 필요');
  assert.match(textBlock, /max-height:\s*220px/, '최대 높이 220px 필요');
  assert.match(textBlock, /transition:[^;]*height/, '높이 전환 애니메이션 필요');
  assert.match(css, /#text\.is-expanded\s*{[^}]*min-height:\s*120px/, '포커스 시 120px 확장 필요');

  assert.ok(html.includes('const TEXT_COMPACT = 46'), '컴팩트 높이 상수 필요');
  assert.ok(html.includes('const TEXT_EXPANDED = 120'), '확장 높이 상수 필요');
  assert.ok(html.includes('const TEXT_MAX = 220'), '최대 높이 상수 필요');
  assert.ok(html.includes('function syncTextHeight'), '입력량에 따른 높이 계산 함수 필요');
  assert.ok(html.includes('function collapseText'), '높이 복구 함수 필요');
  assert.match(html, /addEventListener\('focus', \(\) => syncTextHeight\(true\)\)/, '포커스 시 확장 필요');
  assert.match(html, /addEventListener\('blur'/, '블러 시 접기 처리 필요');
  assert.match(html, /value = '';\s*\n\s*collapseText\(\)/, '전송 후 입력창을 비우고 컴팩트로 복귀해야 합니다');
  assert.ok(!html.includes('autoGrow'), '예전 autoGrow 는 남아 있으면 안 됩니다');
});

await test('입력창 placeholder — 좁은 화면에서 한 줄로 들어가 잘리지 않음', async () => {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');
  const css = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));

  // 1) PC 문구는 그대로 유지하고, 640px 이하에서만 짧은 문구로 교체
  assert.ok(html.includes('메시지를 입력하세요.  @제미니 · @비서실장 으로 호출할 수 있어요.'), 'PC placeholder 유지');
  assert.ok(html.includes('const TEXT_PLACEHOLDER_NARROW'), '좁은 화면용 placeholder 상수 필요');
  assert.ok(html.includes('function syncTextPlaceholder'), '화면 폭에 따른 placeholder 교체 함수 필요');
  assert.ok(html.includes("window.matchMedia('(max-width: 640px)')"), '모바일 판별은 640px 미디어쿼리로');
  assert.match(html, /els\.text\.placeholder = COMPOSER_NARROW\.matches/, '모바일에선 짧은 placeholder 적용');

  const narrow = html.match(/const TEXT_PLACEHOLDER_NARROW = '([^']*)'/);
  assert.ok(narrow, '좁은 화면용 placeholder 문자열 필요');
  assert.ok(narrow[1].length <= 22, `좁은 화면 문구는 짧아야 합니다 (현재 ${narrow[1].length}자)`);
  assert.ok(!/\n/.test(narrow[1]), 'placeholder 는 한 줄이어야 합니다');

  // 2) 컴팩트 높이 안에 한 줄(14.5px×1.5=21.75px)이 들어가는지 계산
  const textBlock = css.slice(css.indexOf('#text {'), css.indexOf('#text:focus'));
  const height = Number(textBlock.match(/height:\s*(\d+)px/)[1]);
  const padding = textBlock.match(/padding:\s*(\d+)px/);
  const border = textBlock.match(/border:\s*(\d+)px/);
  const fontSize = Number(textBlock.match(/font-size:\s*([\d.]+)px/)[1]);
  const lineHeight = Number(textBlock.match(/line-height:\s*([\d.]+)/)[1]);
  const content = height - Number(padding[1]) * 2 - Number(border[1]) * 2;
  assert.ok(content >= fontSize * lineHeight, `입력창 안쪽 높이 ${content}px 가 한 줄 ${fontSize * lineHeight}px 보다 커야 합니다`);
});

console.log('\n[최근 대화 개수 · 4,000자 자동 분할]');

await test('#searchLimit — 5·10·15·100(기본)·1,000 옵션과 서버 재조회', async () => {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');
  const css = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));

  const openTag = html.indexOf('<select id="searchLimit"');
  assert.ok(openTag > 0, '#searchLimit 선택 필요');
  const selectBlock = html.slice(openTag, html.indexOf('</select>', openTag));
  const options = [['5', '최근 5개'], ['10', '최근 10개'], ['15', '최근 15개'], ['100', '최근 100개 (기본)'], ['1000', '전체 (최대 1,000개)']];
  for (const [value, label] of options) {
    assert.ok(selectBlock.includes(`value="${value}"`), `#searchLimit 옵션 ${value} 없음`);
    assert.ok(selectBlock.includes(label), `#searchLimit 라벨 ${label} 없음`);
  }
  assert.match(selectBlock, /value="100" selected/, '기본 선택은 최근 100개');
  assert.equal((selectBlock.match(/<option/g) || []).length, options.length, '옵션은 5개만 두었습니다');

  assert.ok(html.includes('const SEARCH_LIMITS = [5, 10, 15, 100, 1000]'), '개수 목록 상수 필요');
  assert.ok(html.includes('const SEARCH_LIMIT_DEFAULT = 100'), '기본값 100 상수 필요');
  assert.ok(html.includes('limit: SEARCH_LIMIT_DEFAULT'), 'state.limit 초기값 필요');
  assert.ok(html.includes('els.searchLimit.value = String(SEARCH_LIMIT_DEFAULT)'), '새로고침·재로그인도 기본 100개');

  // 선택한 개수로 서버에서 다시 불러오기 + 폴링에도 유지
  const loadBlock = html.slice(html.indexOf('async function loadMessages'), html.indexOf('function updateMeta'));
  assert.ok(loadBlock.includes('/api/messages?limit=${state.limit}'), 'loadMessages 는 state.limit 을 보내야 합니다');
  assert.ok(html.includes('async function changeLimit'), '개수 변경 시 재조회 함수 필요');
  assert.ok(html.includes("els.searchLimit.addEventListener('change'"), '개수 변경 이벤트 필요');
  assert.match(html, /changeLimit\(els\.searchLimit\.value\)/, '변경 시 changeLimit 호출 필요');
  const pollBlock = html.slice(html.indexOf('function startPolling'), html.indexOf('function stopPolling'));
  assert.match(pollBlock, /loadMessages\(\)/, '5초 자동 갱신도 선택한 개수(loadMessages)를 유지');

  // 레이아웃 — 좌우 줄바꿈으로 잘리지 않게
  assert.equal((css.match(/\.searchbar\s*{[^}]*flex-wrap:\s*wrap/g) || []).length, 1, '검색바는 flex-wrap 허용');
  assert.match(css, /\.search-limit\s*{[^}]*max-width:/, '.search-limit 스타일 필요');
  assert.match(css, /\.search-wrap\s*{[^}]*flex:\s*1 1 220px/, 'PC 검색창은 남는 폭을 씀');
  const mobile = css.slice(css.indexOf('@media (max-width: 640px)'));
  assert.match(mobile, /\.search-wrap\s*{[^}]*flex:\s*1 1 100%/, '모바일 검색창은 한 줄 전체');
  assert.match(mobile, /\.search-recipient\s*{[^}]*flex:\s*1 1 auto/, '모바일 받는 사람 필터는 남는 폭');
  assert.match(mobile, /\.search-limit\s*{[^}]*flex:\s*0 0 auto/, '모바일 개수 선택은 고정 폭');
});

await test('4,000자 이하 글은 나누지 않음', async () => {
  const { splitMessage } = await loadSplitHelpers();
  assert.deepEqual(splitMessage('안녕하세요'), ['안녕하세요']);
  assert.equal(splitMessage('a'.repeat(4000)).length, 1);
  assert.deepEqual(splitMessage(''), []);
  assert.deepEqual(splitMessage(undefined), []);
});

await test('4,000자 초과 — 공백 없는 긴 글은 정확히 4,000자에서 분할', async () => {
  const { splitMessage } = await loadSplitHelpers();
  const text = '가'.repeat(4001);
  const chunks = splitMessage(text);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].length, 4000);
  assert.equal(chunks[1].length, 1);
  assert.equal(chunks.join(''), text, '글자는 잃지 않아야 합니다');

  const long = '나'.repeat(9500);
  const parts = splitMessage(long);
  assert.equal(parts.length, 3);
  assert.ok(parts.every((p) => p.length <= 4000), '모든 조각은 4,000자 이하');
  assert.equal(parts.join(''), long);
});

await test('4,000자 초과 — 문단 → 줄 → 공백 순서로 자연스럽게 끊기', async () => {
  const { splitMessage } = await loadSplitHelpers();

  const paragraph = 'A'.repeat(3990) + '\n\n' + 'B'.repeat(50);
  const paraChunks = splitMessage(paragraph);
  assert.equal(paraChunks.length, 2);
  assert.equal(paraChunks[0], 'A'.repeat(3990), '\n\n 문단 경계에서 끊어야 합니다');
  assert.equal(paraChunks[1], 'B'.repeat(50));

  const lines = 'C'.repeat(3990) + '\n' + 'D'.repeat(30);
  const lineChunks = splitMessage(lines);
  assert.equal(lineChunks.length, 2);
  assert.equal(lineChunks[0], 'C'.repeat(3990), '\n 줄 경계에서 끊어야 합니다');
  assert.equal(lineChunks[1], 'D'.repeat(30));

  const words = 'word '.repeat(1200).trim();
  const wordChunks = splitMessage(words);
  assert.ok(wordChunks.length >= 2);
  assert.ok(wordChunks.every((p) => p.length <= 4000), '모든 조각은 4,000자 이하');
  assert.ok(wordChunks.every((p) => !/\s$/.test(p)), '조각 끝에 공백이 남지 않아야 합니다');
  assert.equal(
    wordChunks.join(' ').replace(/\s+/g, ' '),
    words.replace(/\s+/g, ' '),
    '공백에서 끊어도 단어는 보존'
  );
});

await test('입력창 안내문 — "4,250자 · 2개로 자동 분할 전송"', async () => {
  const { splitNotice } = await loadSplitHelpers();
  assert.equal(splitNotice('x'.repeat(4250)), '4,250자 · 2개로 자동 분할 전송');
  assert.equal(splitNotice('x'.repeat(4000)), '', '4,000자 이하면 안내문 없음');
  assert.equal(splitNotice(''), '');
});

await test('전송 — 4,000자 초과 시 4,000자 이하 조각을 같은 조건으로 순차 POST', async () => {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');

  // 입력창 maxlength 제한 없음 — 4,000자 이상 입력·붙여넣기 허용
  const textTag = html.slice(html.indexOf('<textarea id="text"'), html.indexOf('>', html.indexOf('<textarea id="text"')) + 1);
  assert.ok(!/maxlength/i.test(textTag), '입력창에 maxlength 제한이 없어야 합니다');

  const chunkBlock = html.slice(html.indexOf('async function postMessageChunk'), html.indexOf('async function sendMessage'));
  assert.match(chunkBlock, /sender: state\.sender/, '모든 조각에 같은 보낸 사람');
  assert.match(chunkBlock, /channel: state\.channel/, '모든 조각에 같은 채널');
  assert.match(chunkBlock, /recipients\.length \? \{ recipients \} : \{\}/, '모든 조각에 같은 받는 사람');
  assert.match(chunkBlock, /method: 'POST'/, 'POST 로 전송');

  const sendBlock = html.slice(html.indexOf('async function sendMessage'), html.indexOf('const TEXT_COMPACT'));
  assert.match(sendBlock, /const chunks = splitMessage\(text\)/, '전송 시 자동 분할 필요');
  assert.match(sendBlock, /for \(let index = 0; index < chunks\.length; index \+= 1\)/, '조각을 순서대로 하나씩 전송');
  assert.match(sendBlock, /await postMessageChunk\(chunks\[index\], recipients\)/, '조각별 POST 호출 필요');
  assert.match(sendBlock, /chunks\.slice\(index\)\.join\('\\n\\n'\)/, '실패 시 남은 조각을 입력창에 남겨야 합니다');
  assert.match(sendBlock, /번째 조각부터 전송하지 못했어요/, '중간 조각 실패 안내 필요');

  assert.ok(html.includes('개로 자동 분할 전송'), '자동 분할 안내 문구 필요');
  assert.ok(html.includes('function updateSplitHint'), '안내문 갱신 함수 필요');
  assert.match(html, /els\.text\.addEventListener\('input', \(\) => \{\s*\n\s*syncTextHeight\(\);\s*\n\s*updateSplitHint\(\);/, '입력할 때마다 안내문 갱신');
});

console.log('\n[R7 인계 카드 UI]');

await test('인계 카드 렌더링 — type=handoff 만 카드, 값은 textContent 로 넣어 XSS 방지', async () => {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');

  assert.ok(html.includes('function handoffCard('), '카드 렌더 함수 필요');
  assert.ok(html.includes('if (handoffOf(m)) {'), 'type=handoff 일 때만 카드');
  assert.ok(html.includes('bubble.appendChild(handoffCard(m));'), '말풍선 안에 카드');
  assert.ok(
    html.includes(
      '    if (handoffOf(m)) {\n      // R7 — 인계 카드는 말풍선 안의 구조화된 카드로 보여 줍니다.\n      bubble.appendChild(handoffCard(m));\n    } else {\n      appendRichText(bubble, m.text);\n    }'
    ),
    '일반 텍스트는 예전처럼 appendRichText 로 그립니다'
  );
  assert.ok(html.includes("badge.textContent = '📋 업무 인계'"), '📋 업무 인계 배지');
  for (const cls of ['handoff-card', 'handoff-badge', 'handoff-title', 'handoff-rows', 'handoff-row', 'handoff-links', 'handoff-memo']) {
    assert.ok(html.includes(`.${cls}`), `${cls} 스타일 필요`);
  }
  assert.ok(html.includes("link.rel = 'noopener noreferrer'"), '새 창 링크 보안 속성');
  assert.ok(html.includes('appendRichText(note, memo)'), '추가 메모는 링크·멘션 렌더 재사용');

  // 카드 빌더는 사용자 입력을 innerHTML 로 넣지 않습니다.
  const start = html.indexOf('function handoffCard(');
  const end = html.indexOf('function messageNode(');
  assert.ok(start > 0 && end > start, 'handoffCard 위치를 찾지 못했습니다');
  const cardFn = html.slice(start, end);
  assert.ok(!cardFn.includes('innerHTML'), '카드 값은 textContent 로만 넣습니다');
  assert.ok(!cardFn.includes('insertAdjacentHTML'), 'HTML 문자열 삽입 금지');

  // 화면 검색도 카드 내부 필드를 봅니다. (서버 q 와 같은 범위)
  const queryStart = html.indexOf('function matchesQuery(');
  const queryFn = html.slice(queryStart, html.indexOf('// ---- 받는 사람 매칭', queryStart));
  assert.ok(queryFn.includes('handoffFieldList(handoff)'), '검색에 인계 카드 필드 포함');
});

await test('인계 카드 작성 폼 — [일반]/[📋 인계 카드] 전환과 6개 칸', async () => {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');

  assert.ok(html.includes('id="modeText"'), '일반 모드 버튼');
  assert.ok(html.includes('id="modeHandoff"'), '인계 카드 모드 버튼');
  assert.ok(html.includes('📋 인계 카드</button>'), '토글 라벨');
  assert.ok(html.includes('<div id="handoffForm" class="handoff-form" hidden>'), '카드 폼은 기본으로 숨김');
  for (const id of ['handoffProject', 'handoffTask', 'handoffDone', 'handoffNotion', 'handoffLinks', 'handoffJackie']) {
    assert.ok(html.includes(`id="${id}"`), `#${id} 입력칸 필요`);
  }

  assert.ok(html.includes('function setComposerMode('), '모드 전환 함수 필요');
  assert.ok(
    html.includes("button.addEventListener('click', () => setComposerMode(button.dataset.mode));"),
    '토글 클릭 연결'
  );
  assert.ok(html.includes('els.handoffForm.hidden = !isHandoff'), '카드 모드에서만 폼 표시');

  assert.ok(html.includes('function sendHandoff('), '인계 카드 전송 함수 필요');
  assert.ok(html.includes('function postHandoff('), '인계 카드 POST 함수 필요');
  assert.ok(html.includes("if (state.mode === 'handoff') {"), 'sendMessage 가 인계 카드로 분기');
  assert.ok(html.includes("type: 'handoff',"), '전송 본문에 type: handoff');
  assert.ok(html.includes('links: splitHandoffLinks(els.handoffLinks.value)'), '자료 링크 칸 → links');
  assert.ok(html.includes('할 일을 입력해 주세요'), '할 일 필수 안내(클라이언트)');
  assert.ok(html.includes('clearHandoffForm()'), '전송 후 카드 칸 비우기');
  assert.ok(html.includes('추가 메모 (선택)'), '입력창은 추가 메모로 전환');
});

await test('인계 카드 프로젝트 — 드롭다운 10개 값(노션 프로젝트)과 기본 \'공통\'', async () => {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');
  const css = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));
  const h = await loadHandoffHelpers();

  // 텍스트 입력이 아니라 <select> 여야 합니다.
  assert.ok(!html.includes('<input id="handoffProject"'), '#handoffProject 는 텍스트 입력이 아니어야 합니다');
  const openTag = html.indexOf('<select id="handoffProject"');
  assert.ok(openTag > 0, '#handoffProject 드롭다운 필요');
  const selectBlock = html.slice(openTag, html.indexOf('</select>', openTag));

  // 화면 옵션과 스크립트 상수가 같은 목록·같은 순서인지 대조합니다.
  const markup = [...selectBlock.matchAll(/<option value="([^"]+)"([^>]*)>([^<]+)<\/option>/g)].map((m) => ({
    value: m[1],
    selected: /\bselected\b/.test(m[2]),
    label: m[3].trim()
  }));
  assert.deepEqual(markup.map((o) => o.value), [
    '공통', '경제블로그', '사연아리랑', '돈되는60초', '티스토리',
    '당근', '숙소체크인', '부모님돌봄(네이버)', '부모님돌봄(티스토리)', '시니어쇼츠'
  ], '노션 프로젝트 값 10개');
  assert.deepEqual(h.HANDOFF_PROJECTS.map((p) => p.value), markup.map((o) => o.value), '스크립트 상수와 화면 옵션 일치');
  assert.deepEqual(h.HANDOFF_PROJECTS.map((p) => p.label), markup.map((o) => o.label), '옵션 라벨 일치');
  assert.equal(markup.filter((o) => o.selected).length, 1, 'selected 는 한 개만');
  assert.equal(markup.find((o) => o.selected).value, '공통', '기본값은 공통');
  assert.equal(h.HANDOFF_PROJECT_FALLBACK, '공통');

  // 채널 이름과 라벨도 맞춰 둡니다. (#5·6 은 당근 하나)
  for (const needle of ['#1. 경제 블로그', '#2. 사연 아리랑', '#3. 경제 유튜브', '#4. 애드센스', '#5·6 당근', '#7. 세시간전 수익화', '#8. 부모님 돌봄 네이버', '#9. 부모님 돌봄 티스토리', '#10. 시니어 정보 쇼츠']) {
    assert.ok(selectBlock.includes(needle), `${needle} 안내 필요`);
  }

  // 좁은 칸에서도 글자가 잘리지 않게 select 도 입력칸과 같은 모양을 씁니다.
  assert.match(css, /\.handoff-field select\s*{[^}]*cursor:\s*pointer/, '프로젝트 select 스타일 필요');
});

await test('인계 카드 프로젝트 — 채널 #1~#10 → 프로젝트 자동 매칭', async () => {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');
  const h = await loadHandoffHelpers();

  const expected = {
    '전체': '공통',
    '공지': '공통',
    '1. 경제 블로그(연말정산·배당)': '경제블로그',
    '2. 사연 아리랑': '사연아리랑',
    '3. 경제 유튜브': '돈되는60초',
    '4. 애드센스': '티스토리',
    '5. 당근 카페': '당근',
    '6. 당근 인플루언서': '당근',
    '7. 세시간전 수익화': '숙소체크인',
    '8. 부모님 돌봄 블로그(네이버)': '부모님돌봄(네이버)',
    '9. 부모님 돌봄 계산기(티스토리)': '부모님돌봄(티스토리)',
    '10. 시니어 정보 쇼츠': '시니어쇼츠'
  };
  for (const [channel, project] of Object.entries(expected)) {
    assert.equal(h.handoffProjectForChannel(channel), project, `${channel} → ${project}`);
  }
  assert.equal(h.handoffProjectForChannel(''), '공통');
  assert.equal(h.handoffProjectForChannel(null), '공통');
  assert.equal(h.handoffProjectForChannel('#5. 당근 카페'), '당근', '"#"이 붙은 이름도 같은 채널');
  assert.equal(h.handoffProjectForChannel('12. 새 채널'), '공통', '모르는 채널은 공통');

  // 화면의 채널 목록(CHANNELS) 전부가 유효한 프로젝트로 이어지는지 확인합니다.
  const channelsStart = html.indexOf('const CHANNELS = [');
  const channelsBlock = html.slice(channelsStart, html.indexOf('];', channelsStart));
  const channels = [...channelsBlock.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.equal(channels.length, 12, '채널은 전체·공지 + 1~10');
  const values = h.HANDOFF_PROJECTS.map((p) => p.value);
  for (const channel of channels) {
    const project = h.handoffProjectForChannel(channel);
    assert.ok(values.includes(project), `${channel} 의 프로젝트 ${project} 가 옵션에 있어야 합니다`);
  }
});

await test('인계 카드 프로젝트 — 폼 전환·채널 변경 자동 선택, 직접 고른 뒤에는 보존, 전송 값', async () => {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');

  // 채널이 바뀌면 자동 매칭
  const composer = html.slice(html.indexOf('function setComposerMode('), html.indexOf('// ---------------------------------------------------------------- API 모달'));
  assert.match(composer, /if \(isHandoff\) syncHandoffProject\(\);/, '카드 모드로 열면 채널 기준으로 선택');
  const channelHandler = html.slice(html.indexOf("els.channelSelect.addEventListener('change'"), html.indexOf('// 검색: 현재 채널'));
  assert.match(channelHandler, /syncHandoffProject\(\);/, '채널 변경 시 프로젝트 매칭');
  const activeChannel = html.slice(html.indexOf('function setActiveChannel('), html.indexOf('// ---------------------------------------------------------------- 받는 사람'));
  assert.match(activeChannel, /syncHandoffProject\(\);/, '탭으로 채널을 바꿔도 매칭');

  // 직접 고르면 그 뒤로는 덮어쓰지 않음
  assert.ok(
    html.includes("els.handoffProject.addEventListener('change', () => { state.handoffProjectAuto = false; })"),
    '직접 고른 선택은 유지'
  );
  assert.ok(html.includes('handoffProjectAuto: true'), '자동 매칭 상태 초기값');

  // 전송 — 선택된 프로젝트가 handoff.project 로 들어갑니다.
  assert.match(html, /project: els\.handoffProject\.value\.trim\(\)/, '폼의 프로젝트 값을 그대로 읽습니다');
  assert.match(html, /type: 'handoff',\s*\n\s*handoff,/, '전송 본문에 handoff 객체');

  // 전송 뒤 폼 비우기는 프로젝트를 지우지 않고 채널 기준으로 되돌립니다.
  const clearBlock = html.slice(html.indexOf('function clearHandoffForm('), html.indexOf('function syncHandoffProject('));
  assert.ok(!clearBlock.includes('els.handoffProject, els.handoffTask'), '프로젝트는 비우지 않음');
  assert.match(clearBlock, /syncHandoffProject\(\{ force: true \}\)/, '전송 뒤 현재 채널 값으로 복귀');

  // syncHandoffProject 동작을 직접 실행해서 확인합니다.
  const start = html.indexOf('function syncHandoffProject(');
  const end = html.indexOf('function updateHandoffHint(', start);
  assert.ok(start > 0 && end > start, 'syncHandoffProject 위치를 찾지 못했습니다');
  const h = await loadHandoffHelpers();
  const makeSync = () => new Function('els', 'state', 'handoffProjectForChannel', `${html.slice(start, end)}\nreturn syncHandoffProject;`);

  const els = { handoffProject: { value: '공통' } };
  const state = { channel: '5. 당근 카페', handoffProjectAuto: true };
  const sync = makeSync()(els, state, h.handoffProjectForChannel);
  sync();
  assert.equal(els.handoffProject.value, '당근', '당근 카페 → 당근');
  assert.equal(state.handoffProjectAuto, true);

  state.handoffProjectAuto = false;
  state.channel = '7. 세시간전 수익화';
  sync();
  assert.equal(els.handoffProject.value, '당근', '직접 고른 값은 채널이 바뀌어도 유지');

  sync({ force: true });
  assert.equal(els.handoffProject.value, '숙소체크인', '강제 동기화는 현재 채널 기준');
  assert.equal(state.handoffProjectAuto, true);

  const noEls = makeSync()({ handoffProject: null }, { channel: '전체', handoffProjectAuto: true }, h.handoffProjectForChannel);
  assert.doesNotThrow(() => noEls(), '폼이 없어도 조용히 넘어갑니다');
});

await test('인계 카드 도우미 — XSS 스킴 차단·필드 목록·자동 text 중복 숨김', async () => {
  const h = await loadHandoffHelpers();

  // 1) http(s) 만 통과
  assert.equal(h.safeHttpUrl('https://ok.example/x?y=1'), 'https://ok.example/x?y=1');
  assert.equal(h.safeHttpUrl('javascript:alert(1)'), '');
  assert.equal(h.safeHttpUrl('JaVaScRiPt:alert(1)'), '');
  assert.equal(h.safeHttpUrl('data:text/html;base64,PHNjcmlwdD4='), '');
  assert.equal(h.safeHttpUrl('vbscript:msgbox(1)'), '');
  assert.equal(h.safeHttpUrl('/relative/path'), '');
  assert.equal(h.safeHttpUrl('  '), '');
  assert.equal(h.safeHttpUrl('https://' + 'x'.repeat(2100)), '');

  // 2) 스킴 없는 주소 보정
  assert.equal(h.normalizeHandoffLink('www.example.com/a'), 'https://www.example.com/a');
  assert.equal(h.normalizeHandoffLink('http://a.com'), 'http://a.com/');
  assert.equal(h.normalizeHandoffLink('javascript:alert(1)'), '');
  assert.equal(h.normalizeHandoffLink('그냥 문장'), '');

  // 3) type=handoff + handoff 객체일 때만 카드
  assert.equal(h.handoffOf({ type: 'text', text: '[인계] x' }), null);
  assert.equal(h.handoffOf({ type: 'handoff' }), null);
  assert.equal(h.handoffOf({ type: 'handoff', handoff: 'str' }), null);
  assert.equal(h.handoffOf(null), null);
  assert.deepEqual(h.handoffOf({ type: 'handoff', handoff: { task: 't' } }), { task: 't' });

  // 4) 빈 칸은 빼고, 링크는 안전한 것만
  const listed = h.handoffFieldList({ project: ' P ', task: ' T ', doneCriteria: '   ', notionLogId: 'n-1' });
  assert.deepEqual(listed.fields.map((f) => f.key), ['project', 'task', 'notionLogId']);
  assert.deepEqual(listed.links, []);
  const withLinks = h.handoffFieldList({ links: ['https://a.com', 'javascript:x', 'www.b.com', 5] });
  assert.deepEqual(withLinks.links, ['https://a.com/', 'https://www.b.com/']);

  // 5) 자동 text 와 같은 메모는 숨김
  assert.equal(h.handoffAutoText({ project: 'P', task: 'T' }), '[인계] P - T');
  assert.equal(h.handoffAutoText({ task: 'T' }), '[인계] T');
  assert.equal(h.handoffAutoText({}), '');
  assert.equal(h.handoffMemo({ type: 'handoff', text: '[인계] P - T', handoff: { project: 'P', task: 'T' } }), '');
  assert.equal(h.handoffMemo({ type: 'handoff', text: '추가 메모', handoff: { project: 'P', task: 'T' } }), '추가 메모');
  assert.equal(h.handoffMemo({ type: 'handoff', handoff: { project: 'P', task: 'T' } }), '');

  // 6) 링크 입력 분리
  assert.deepEqual(h.splitHandoffLinks('https://a.com, https://b.com\nwww.c.com'), ['https://a.com', 'https://b.com', 'www.c.com']);
  assert.deepEqual(h.splitHandoffLinks(''), []);
});

await test('인계 카드 DOM 렌더 — 배지·6개 칸·안전한 링크·메모', async () => {
  const makeEl = (tag) => {
    const el = { tag, className: '', textContent: '', children: [], href: '', target: '', rel: '' };
    el.appendChild = (child) => { el.children.push(child); return child; };
    return el;
  };
  const dom = {
    document: { createElement: makeEl },
    appendRichText: (container, text) => { container.appendChild({ tag: '#text', textContent: String(text), children: [] }); }
  };
  const handoffCard = await loadHandoffCard(dom);
  const textAll = (node) => [node.textContent || '', ...(node.children || []).map(textAll)].join(' ');

  const message = {
    type: 'handoff',
    text: '[인계] 노션 정리 - 11월 글 검수',
    handoff: {
      project: '노션 정리',
      task: '11월 글 검수',
      doneCriteria: '오타·링크 확인',
      notionLogId: 'page-1',
      jackieMessageId: 'm-9',
      links: ['https://www.notion.so/x', 'javascript:alert(1)']
    }
  };
  const card = handoffCard(message);
  assert.equal(card.className, 'handoff-card');

  const text = textAll(card);
  for (const needle of ['📋 업무 인계', '노션 정리', '할 일', '11월 글 검수', '완료 기준', '오타·링크 확인', '노션 로그 ID', 'page-1', 'Jackie 원문 메시지 ID', 'm-9', '자료 링크']) {
    assert.ok(text.includes(needle), `${needle} 가 카드에 보여야 합니다`);
  }
  assert.equal(text.includes('[인계] 노션 정리'), false, '자동 생성된 text 는 카드에 중복 표시하지 않습니다');

  const links = [];
  const walk = (node) => {
    if (node.tag === 'a') links.push(node);
    (node.children || []).forEach(walk);
  };
  walk(card);
  assert.equal(links.length, 1, 'http(s) 링크만 남습니다');
  assert.equal(links[0].href, 'https://www.notion.so/x');
  assert.equal(links[0].target, '_blank');
  assert.equal(links[0].rel, 'noopener noreferrer');
  assert.equal(text.includes('javascript'), false, 'javascript: 주소는 카드에 들어가지 않습니다');

  const withMemo = handoffCard({ ...message, text: '급해요. 오늘 안에' });
  assert.ok(textAll(withMemo).includes('급해요. 오늘 안에'), '직접 쓴 메모는 카드에 보입니다');

  const noProject = handoffCard({ type: 'handoff', handoff: { task: '할 일만' } });
  assert.ok(textAll(noProject).includes('인계 카드'), '프로젝트가 없으면 기본 제목');
});

await test('API 모달·README — R7 인계 카드 페이로드 설명', async () => {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');
  assert.ok(html.includes('<dt>인계 카드 (R7)</dt>'), '모달 필드 설명');
  assert.ok(html.includes('data-code="handoff"'), '모달 탭');
  assert.ok(html.includes('handoff: ['), '모달 코드 예시');
  for (const key of ['project', 'task', 'doneCriteria', 'notionLogId', 'links', 'jackieMessageId']) {
    assert.ok(html.includes(key), `모달 예시에 ${key} 필요`);
  }

  const readme = await readFile(path.join(root, 'README.md'), 'utf8');
  for (const key of ['인계 카드 메시지 (R7', 'doneCriteria', 'notionLogId', 'jackieMessageId', '"type": "handoff"', 'q=검색어']) {
    assert.ok(readme.includes(key), `README 에 ${key} 필요`);
  }
  assert.ok(readme.includes('400'), '필수값 누락 400 설명 필요');
});

console.log('\n[새 메시지 알림]');

// '알림 대상 판별' 블록을 실제 UI 코드에서 그대로 꺼내 실행합니다.
async function loadNotifyHelpers() {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');
  const marker = '// ---- 받는 사람 매칭 (테스트에서 그대로 추출해 검증합니다) ----';
  const end = html.indexOf('// ---- 알림 대상 판별 끝 ----');
  const start = html.indexOf(marker);
  assert.ok(start > 0 && end > start, '알림 대상 판별 블록을 찾지 못했습니다');
  const source = html.slice(start + marker.length, end);

  const aliases = {
    jarvis: 'Jackie', jackie: 'Jackie', muse: '뮤즈', claude: '클로드', gemini: '제미니', grok: '비서실장', pickle: '피클',
  };
  const canonicalName = (name) => aliases[String(name || '').trim().toLowerCase()] || String(name || '').trim();
  const recipientsOf = (m) => (Array.isArray(m?.recipients) ? m.recipients.map(canonicalName).filter(Boolean) : []);

  const factory = new Function(
    'canonicalName',
    'recipientsOf',
    'NOTIFY_BODY_MAX',
    `${source}\nreturn { hasMention, matchesRecipient, isAddressedToMe, messageTs, freshSince, cursorOf, notifyBody };`
  );
  return factory(canonicalName, recipientsOf, 100);
}

await test('isAddressedToMe — 받는 사람·@멘션은 나에게 온 메시지, 내 글·남의 글은 제외', async () => {
  const { isAddressedToMe } = await loadNotifyHelpers();

  // 1) 받는 사람(recipients) — 대소문자 무시, 예전 이름도 같은 사람
  assert.equal(isAddressedToMe({ sender: '뮤즈', recipients: ['Jackie'], text: '확인 부탁' }, 'Jackie'), true);
  assert.equal(isAddressedToMe({ sender: '뮤즈', recipients: ['jackie'], text: '' }, 'Jackie'), true, '대소문자 무시');
  assert.equal(isAddressedToMe({ sender: '뮤즈', recipients: ['뮤즈'], text: '' }, 'Jackie'), false, '남에게 온 글');
  assert.equal(isAddressedToMe({ sender: '뮤즈', recipients: [], text: '전체 글' }, 'Jackie'), false);

  // 2) 본문 @멘션 — @Jackie · @jackie · @Jarvis(예전 이름)
  assert.equal(isAddressedToMe({ sender: '클로드', text: '@Jackie 원고 봐줘' }, 'Jackie'), true);
  assert.equal(isAddressedToMe({ sender: '클로드', text: '앞 문장.\n@jackie 확인 부탁' }, 'Jackie'), true);
  assert.equal(isAddressedToMe({ sender: '클로드', text: '@Jarvis 이거 봐' }, 'Jackie'), true, '예전 이름 멘션도 나를 부름');
  assert.equal(isAddressedToMe({ sender: '클로드', text: '@jackie님 확인' }, 'Jackie'), true, '호칭이 붙어도 같은 사람');
  assert.equal(isAddressedToMe({ sender: '클로드', text: '@Jackiebot 테스트' }, 'Jackie'), false, '다른 낱말(@Jackiebot)은 제외');
  assert.equal(isAddressedToMe({ sender: '클로드', text: 'jackie 확인' }, 'Jackie'), false, '@ 없는 이름은 멘션이 아님');
  assert.equal(isAddressedToMe({ sender: '클로드', text: '@뮤즈 확인' }, 'Jackie'), false, '다른 사람 멘션');

  // 3) 내가 보낸 글은 알림 대상이 아님
  assert.equal(isAddressedToMe({ sender: 'Jackie', recipients: ['Jackie'], text: '@Jackie 메모' }, 'Jackie'), false);
  assert.equal(isAddressedToMe({ sender: 'Jarvis', text: '예전 이름으로 보낸 내 글' }, 'Jackie'), false);

  // 4) 빈 값·일반 글
  assert.equal(isAddressedToMe(null, 'Jackie'), false);
  assert.equal(isAddressedToMe({ sender: '뮤즈', text: '' }, ''), false);
  assert.equal(isAddressedToMe({ sender: '뮤즈', text: '일반 보고', recipients: [] }, 'Jackie'), false);
});

await test('isAddressedToMe — 다른 AI 토큰으로 로그인해도 그 이름 기준으로 동작', async () => {
  const { isAddressedToMe } = await loadNotifyHelpers();
  assert.equal(isAddressedToMe({ sender: 'Jackie', recipients: ['클로드'] }, '클로드'), true);
  assert.equal(isAddressedToMe({ sender: '뮤즈', text: '@claude 검수 부탁' }, '클로드'), true);
  assert.equal(isAddressedToMe({ sender: '클로드', recipients: ['뮤즈'] }, '클로드'), false, '내가 보낸 글');
  assert.equal(isAddressedToMe({ sender: 'Jackie', recipients: ['피클'] }, '피클'), true);
  assert.equal(isAddressedToMe({ sender: 'Jackie', text: '@도우미 확인' }, '도우미'), true, '참여자 목록에 없는 이름도 그대로 찾습니다');
});

await test('freshSince·cursorOf — 마지막 확인 위치 이후만, 같은 메시지 중복 알림 없음', async () => {
  const { freshSince, cursorOf } = await loadNotifyHelpers();
  const list = [
    { id: 'a1', sender: '뮤즈', text: '1', ts: '2026-12-06T01:00:00.000Z' },
    { id: 'a2', sender: '클로드', text: '2', ts: '2026-12-06T02:00:00.000Z' },
    { id: 'a3', sender: '피클', text: '3', ts: '2026-12-06T03:00:00.000Z' },
    { id: 'a4', sender: '뮤즈', text: '4', ts: '2026-12-06T04:00:00.000Z' },
  ];

  // 첫 방문 — 커서가 없으면 알림 없이 기준만 잡습니다.
  assert.deepEqual(freshSince(list, null), []);

  const cursor = cursorOf(list.slice(0, 2));
  assert.equal(cursor.lastId, 'a2');
  assert.equal(cursor.lastAt, Date.parse('2026-12-06T02:00:00.000Z'));
  assert.deepEqual(freshSince(list, cursor).map((m) => m.id), ['a3', 'a4']);

  // 커서를 갱신한 뒤 같은 목록을 다시 봐도 중복 알림이 없습니다.
  const next = cursorOf(list);
  assert.equal(next.lastId, 'a4');
  assert.deepEqual(freshSince(list, next), []);

  // 마지막 id 가 불러온 범위 밖이면 시각으로 비교합니다.
  const trimmed = { lastId: 'trimmed-out', lastAt: Date.parse('2026-12-06T03:00:00.000Z') };
  assert.deepEqual(freshSince(list, trimmed).map((m) => m.id), ['a4']);

  // 보관 목록이 비어도 안전합니다.
  assert.deepEqual(freshSince([], cursor), []);
  assert.deepEqual(freshSince(undefined, cursor), []);
});

await test('notifyBody — 시스템 알림 본문은 100자까지, 줄바꿈은 한 줄로', async () => {
  const { notifyBody } = await loadNotifyHelpers();
  assert.equal(notifyBody({ text: ' 짧은 메시지 ' }), '짧은 메시지');
  assert.equal(notifyBody({ text: '첫 줄\n둘째 줄' }), '첫 줄 둘째 줄');
  const long = notifyBody({ text: '가'.repeat(150) });
  assert.equal(long.length, 101, '100자 + 말줄임표');
  assert.ok(long.endsWith('…'));
  assert.equal(notifyBody({}), '');
});

await test('알림 UI — 헤더 토글·인앱 토스트·멘션 배지·제목 배지·로그아웃 정리', async () => {
  const html = await readFile(path.join(root, 'public/index.html'), 'utf8');
  const css = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));

  // 1) 헤더 토글 버튼과 3가지 상태
  assert.ok(html.includes('id="notifyBtn"'), '헤더 알림 토글 버튼 필요');
  assert.ok(html.includes('<span class="notify-label">알림 켜기</span>'), '버튼 기본 문구는 알림 켜기');
  for (const label of ['알림 켜기', '알림 켜짐', '차단됨', '알림 미지원']) {
    assert.ok(html.includes(label), `알림 버튼 상태 문구 ${label} 필요`);
  }
  assert.ok(html.includes('function toggleNotify('), '토글 처리 함수 필요');
  assert.ok(html.includes('Notification.requestPermission()'), '클릭 시 권한 요청 필요');
  assert.ok(html.includes("els.notifyBtn.addEventListener('click', toggleNotify)"), '버튼 클릭 연결 필요');
  assert.ok(html.includes("localStorage.setItem(NOTIFY_PREF_KEY"), '알림 설정 유지 필요');

  // 2) 시스템 알림 — 제목·본문 100자·아이콘·tag, 클릭 시 이동
  assert.ok(html.includes('new Notification(title, options)'), 'PC 시스템 알림 필요');
  assert.ok(html.includes('registration.showNotification(title, options)'), '모바일 서비스 워커 알림 필요');
  assert.ok(html.includes("serviceWorker.register('/sw.js')"), '서비스 워커 등록 필요');
  assert.ok(html.includes("const NOTIFY_ICON = '/avatars/app-avengers.png'"), '알림 아이콘 필요');
  assert.ok(html.includes('icon: NOTIFY_ICON'), '알림 아이콘 전달 필요');
  assert.ok(html.includes('tag: message.id || undefined'), '메시지 id 를 tag 로 사용');
  assert.ok(html.includes('body: notifyBody(message)'), '본문은 앞부분 100자');
  assert.ok(
    html.includes('`[${message.channel || \'전체\'}] ${personOf(message.sender).name} → ${myName()}`'),
    '제목은 [채널] 보낸사람 → 나'
  );
  assert.ok(html.includes('note.onclick'), '페이지 알림 클릭 처리 필요');

  // 3) 인앱 토스트 + 상단 안 읽은 멘션 배지
  assert.ok(html.includes('id="notifyToast"'), '인앱 알림 토스트 필요');
  assert.ok(html.includes('id="mentionBadge"'), '상단 안 읽은 멘션 배지 필요');
  assert.ok(html.includes('id="mentionBadgeCount"'), '배지 개수 표시 필요');
  assert.ok(html.includes('님이 ${myName()}에게 메시지를 보냈어요'), '토스트 문구 필요');
  assert.ok(html.includes('function openAddressedMessage('), '토스트·배지 클릭 시 이동 함수 필요');
  assert.ok(html.includes('scrollIntoView'), '해당 메시지로 스크롤 필요');
  assert.ok(html.includes("node.classList.add('flash')"), '이동 후 잠깐 하이라이트 필요');
  assert.ok(html.includes('function showNotifyToast('), '토스트 표시 함수 필요');
  assert.ok(html.includes('function dismissNotifyToast('), '토스트 닫기 함수 필요');

  // 4) 나에게 온 메시지 말풍선 구분
  assert.ok(html.includes("badge.textContent = '💬 나에게 온 메시지'"), '나에게 온 메시지 배지 필요');
  assert.match(css, /\.msg\.addressed \.bubble\s*{[^}]*border-color/, '나에게 온 메시지 테두리 스타일 필요');
  assert.ok(html.includes('row.dataset.id'), '메시지 id 로 이동할 수 있어야 합니다');

  // 5) 탭 제목 배지 — 백그라운드일 때 (N) AI 팀 단톡방, 돌아오면 복구
  assert.ok(html.includes('function setTitleBadge('), '제목 배지 함수 필요');
  assert.ok(html.includes('(${next}) ${APP_TITLE}'), '(N) AI 팀 단톡방 형식 필요');
  assert.ok(html.includes('if (!document.hidden) return;'), '백그라운드일 때만 제목 배지');
  const visibleBlock = html.slice(html.indexOf("document.addEventListener('visibilitychange'"), html.indexOf("if (typeof COMPOSER_NARROW.addEventListener"));
  assert.match(visibleBlock, /setTitleBadge\(0\)/, '탭으로 돌아오면 제목 복구');

  // 6) 5초 폴링은 백그라운드에서도 새 메시지를 감지
  assert.ok(html.includes('const POLL_MS = 5000'), '5초 폴링 유지');
  const pollBlock = html.slice(html.indexOf('function startPolling'), html.indexOf('function stopPolling'));
  assert.ok(!/document\.hidden/.test(pollBlock), '숨김 탭에서도 폴링해야 알림·제목 배지가 동작합니다');

  // 7) 중복 방지 — 커서를 알림 전에 저장
  const handlerBlock = html.slice(html.indexOf('function handleIncomingMessages'), html.indexOf('function openAddressedMessage'));
  assert.ok(handlerBlock.indexOf('writeNotifyCursor(cursorOf(list))') < handlerBlock.indexOf('announceAddressed(addressed)'), '알림 전에 커서를 갱신해 중복 알림을 막습니다');
  assert.ok(handlerBlock.includes('if (!cursor)'), '첫 방문은 기준만 잡고 알림 없음');

  // 8) 로그아웃 정리
  const logoutBlock = html.slice(html.indexOf('function logout('), html.indexOf('// ---------------------------------------------------------------- 불러오기'));
  assert.match(logoutBlock, /dismissNotifyToast\(\)/, '로그아웃 시 토스트 정리');
  assert.match(logoutBlock, /setTitleBadge\(0\)/, '로그아웃 시 제목 복구');
  assert.match(logoutBlock, /writeNotifyCursor\(null/, '로그아웃 시 알림 커서 정리');
  assert.match(logoutBlock, /state\.notified\.unread = \[\]/, '로그아웃 시 멘션 배지 정리');
});

await test('public/sw.js — 알림 클릭으로 탭 포커스·메시지 이동', async () => {
  const sw = await readFile(path.join(root, 'public/sw.js'), 'utf8');
  new vm.Script(sw, { filename: 'public/sw.js' });
  assert.ok(sw.includes("addEventListener('notificationclick'"), '알림 클릭 처리 필요');
  assert.ok(sw.includes('clients.matchAll'), '열린 탭 찾기 필요');
  assert.ok(sw.includes("type: 'notification-click'"), '페이지로 클릭 사실 전달');
  assert.ok(sw.includes('openWindow'), '탭이 없으면 새 창으로 열기');
  assert.ok(!sw.includes('eval('), 'eval 금지');
});

console.log('\n[프로젝트 설정]');

await test('package.json: 의존성 없음 / Node 20 핀 없음(Vercel 호환) / 스크립트', async () => {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  // 2026-12 Vercel 이 node 20.x 엔진 핀을 폐기해서 engines 를 비워 두었습니다.
  assert.ok(!pkg.engines || !pkg.engines.node, 'engines.node 핀은 두지 않습니다');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  assert.equal(pkg.type, 'module');
  assert.ok(pkg.scripts.test);
});

await test('vercel.json: public 정적 출력 + 함수 설정', async () => {
  const conf = JSON.parse(await readFile(path.join(root, 'vercel.json'), 'utf8'));
  assert.equal(conf.outputDirectory, 'public');
  assert.ok(conf.functions['api/messages.js'].maxDuration >= 30);
});

await test('README에 배포·연동에 필요한 환경변수가 모두 설명됨', async () => {
  const readme = await readFile(path.join(root, 'README.md'), 'utf8');
  for (const key of ['ROOM_SECRET', 'GITHUB_TOKEN', 'GITHUB_OWNER', 'GITHUB_REPO', 'GITHUB_BRANCH', 'GEMINI_API_KEY', 'XAI_API_KEY']) {
    assert.ok(readme.includes(key), `${key} 설명 없음`);
  }
  assert.ok(readme.includes('Fine-grained'), 'PAT 발급 안내 필요');
  assert.ok(readme.includes('Vercel'), 'Vercel 안내 필요');
});

// ---------------------------------------------------------------- 결과
const failed = results.filter((r) => !r.ok);
console.log(`\n결과: ${results.length - failed.length}/${results.length} 통과`);
if (failed.length) {
  console.log(`실패: ${failed.map((f) => f.name).join(' / ')}`);
  process.exitCode = 1;
}
