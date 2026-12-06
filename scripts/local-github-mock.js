/**
 * 로컬 미리보기용 GitHub API 목. (실제 GitHub에 아무것도 쓰지 않습니다)
 *
 * 실제 서버와 같은 경로 규칙(/repos/{owner}/{repo}/contents/data/<파일>.json)을 흉내 내고,
 * 파일마다 로컬 `.local-data/<파일>.json` 에 저장합니다.
 *   data/messages.json   → .local-data/messages.json
 *   data/read-state.json → .local-data/read-state.json   (R9 읽음 커서)
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';

function jsonResponse(status, payload) {
  const text = JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return JSON.parse(text); },
    async text() { return text; },
  };
}

export function installLocalGithubMock({ owner, repo, dir }) {
  const originalFetch = globalThis.fetch;
  const shaOf = (text) => crypto.createHash('sha1').update(text).digest('hex');
  const contentsPrefix = `/repos/${owner}/${repo}/contents/`;

  // contents 경로 → 로컬 파일 (data/ 아래 .json 만 허용)
  const localFileOf = (filePath) => {
    if (!/^data\/[A-Za-z0-9._-]+\.json$/.test(filePath)) return null;
    return path.join(dir, filePath.slice('data/'.length));
  };

  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = String(init.method || 'GET').toUpperCase();

    if (url.startsWith('https://api.github.com/')) {
      const parsed = new URL(url);

      if (parsed.pathname.startsWith(contentsPrefix)) {
        const filePath = decodeURIComponent(parsed.pathname.slice(contentsPrefix.length));
        const file = localFileOf(filePath);
        if (!file) return jsonResponse(404, { message: `mock: unsupported path ${filePath}` });

        if (method === 'GET') {
          try {
            const text = await readFile(file, 'utf8');
            return jsonResponse(200, {
              content: Buffer.from(text, 'utf8').toString('base64'),
              sha: shaOf(text),
              encoding: 'base64',
            });
          } catch {
            return jsonResponse(404, { message: 'Not Found' });
          }
        }

        if (method === 'PUT') {
          const payload = JSON.parse(init.body || '{}');
          let current = null;
          try { current = await readFile(file, 'utf8'); } catch { current = null; }
          const currentSha = current ? shaOf(current) : null;
          if (payload.sha && payload.sha !== currentSha) {
            return jsonResponse(409, { message: 'sha does not match' });
          }
          const text = Buffer.from(payload.content, 'base64').toString('utf8');
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, text, 'utf8');
          return jsonResponse(201, { content: { sha: shaOf(text) }, commit: { sha: shaOf(text + Date.now()) } });
        }
      }

      if (parsed.pathname.startsWith(`/repos/${owner}/${repo}/git/blobs/`)) {
        return jsonResponse(404, { message: 'mock: blob not supported (1MB 미만 파일만 사용)' });
      }

      return jsonResponse(404, { message: `mock: unknown GitHub route ${method} ${parsed.pathname}` });
    }

    return originalFetch(input, init);
  };

  return { file: path.join(dir, 'messages.json'), dir };
}
