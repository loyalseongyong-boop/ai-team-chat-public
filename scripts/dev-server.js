/**
 * 로컬 미리보기 서버 (외부 패키지 없음)
 *
 *   npm run dev   →  http://localhost:3000
 *
 * GITHUB_TOKEN 등이 없어도 GitHub API 목으로 동작하므로,
 * 배포 전에 채팅 UI와 API를 그대로 눈으로 확인할 수 있습니다.
 * (메시지는 .local-data/messages.json 에 저장됩니다)
 */
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { installLocalGithubMock } from './local-github-mock.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(root, 'public');
const port = Number(process.env.PORT || 3000);

// 로컬 미리보기용 값은 실행할 때마다 새로 만듭니다. 고정된 비밀값은 코드에 두지 않습니다.
// 고정된 값을 쓰려면 ROOM_SECRET·GITHUB_TOKEN·AI_TOKENS 환경변수를 직접 넣으세요.
function devToken() { return randomBytes(16).toString('hex'); }

process.env.ROOM_SECRET = process.env.ROOM_SECRET || devToken();
process.env.GITHUB_OWNER = process.env.GITHUB_OWNER || 'local';
process.env.GITHUB_REPO = process.env.GITHUB_REPO || 'ai-team-chat';
process.env.GITHUB_BRANCH = process.env.GITHUB_BRANCH || 'main';
process.env.GITHUB_TOKEN = process.env.GITHUB_TOKEN || devToken();
// R1 로컬 확인용 AI 토큰 (실제 배포에는 AI_TOKENS/TOKEN_* 를 따로 넣습니다)
const DEV_AI_TOKENS = {
  '뮤즈': devToken(),
  '클로드': devToken(),
  '제미니': devToken(),
  '비서실장': devToken(),
  '피클': devToken(),
};
process.env.AI_TOKENS = process.env.AI_TOKENS || JSON.stringify(DEV_AI_TOKENS);

const { file } = installLocalGithubMock({
  owner: process.env.GITHUB_OWNER,
  repo: process.env.GITHUB_REPO,
  dir: path.join(root, '.local-data'),
});

const { default: messagesHandler } = await import('../api/messages.js');
const { default: unreadHandler } = await import('../api/unread.js');
const { default: healthHandler } = await import('../api/health.js');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function vercelResponse(res) {
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload) => {
    if (!res.headersSent) res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(payload));
    return res;
  };
  res.send = (payload) => {
    res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    return res;
  };
  return res;
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (url.pathname.startsWith('/api/')) {
    const raw = await readBody(req);
    let body = raw;
    if (raw && String(req.headers['content-type'] || '').includes('application/json')) {
      try { body = JSON.parse(raw); } catch { body = raw; }
    }
    req.query = Object.fromEntries(url.searchParams.entries());
    req.body = body;
    vercelResponse(res);

    const handler = url.pathname === '/api/messages'
      ? messagesHandler
      : url.pathname === '/api/unread'
        ? unreadHandler
        : url.pathname === '/api/health'
          ? healthHandler
          : null;

    if (!handler) {
      res.status(404).json({ ok: false, error: 'Not Found' });
      return;
    }

    try {
      await handler(req, res);
    } catch (error) {
      console.error('[dev]', error);
      if (!res.writableEnded) res.status(500).json({ ok: false, error: error.message });
    }
    return;
  }

  const requested = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
  const filePath = path.join(publicDir, requested);

  if (!filePath.startsWith(publicDir)) {
    res.statusCode = 403;
    res.end('Forbidden');
    return;
  }

  try {
    const content = await readFile(filePath);
    res.setHeader('Content-Type', MIME[path.extname(filePath)] || 'application/octet-stream');
    res.end(content);
  } catch {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Not Found');
  }
});

server.listen(port, () => {
  console.log('');
  console.log('  AI 팀 단톡방 — 로컬 미리보기');
  console.log(`  주소   : http://localhost:${port}`);
  console.log(`  입장 토큰: ${process.env.ROOM_SECRET}`);
  console.log(`  AI 토큰 : ${Object.keys(DEV_AI_TOKENS).map((name) => `${name}=${DEV_AI_TOKENS[name]}`).join(', ')}`);
  console.log(`  저장 파일: ${file}  ·  읽음 커서: ${path.join(root, '.local-data', 'read-state.json')}`);
  console.log('  (GitHub 목 모드입니다. 실제 레포에는 아무것도 쓰지 않습니다.)');
  console.log('');
});
