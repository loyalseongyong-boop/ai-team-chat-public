/**
 * GitHub Private 레포를 DB로 쓰는 공통 저장소 계층
 *
 * 무의존성: Node 18+ 내장 fetch / Buffer 만 사용합니다.
 * messages(대화) · read-state(읽음 커서) 처럼 'JSON 파일 하나'를 다루는 코드를 한 곳에 모아,
 * SHA 충돌 재시도·1MB 초과 blob 읽기·데이터 브랜치 자동 생성 규칙이 파일마다 달라지지 않게 합니다.
 *
 *  - readJsonFile(conf, path)          : 파일 읽기 → { data, sha, text } (없으면 data=null, sha=null)
 *  - writeJsonFile(conf, path, ...)    : 파일 쓰기(Contents API PUT)
 *  - updateJsonFile(conf, path, ...)   : 읽고 → 고치고 → 쓰기. SHA 충돌(409/422)이면 다시 읽어 재시도
 *
 * 로컬 개발/테스트에서는 scripts/local-github-mock.js · scripts/test-local.js 가 fetch 를 가로채
 * 같은 경로 규칙(/repos/{owner}/{repo}/contents/{path})으로 파일을 저장합니다.
 */

export const GITHUB_API = 'https://api.github.com';

export const MESSAGES_FILE = 'data/messages.json';
export const READ_STATE_FILE = 'data/read-state.json';

function str(value) {
  return String(value ?? '').trim();
}

/** 환경변수에서 GitHub 저장소 설정만 뽑습니다. (인증 값은 여기서 다루지 않음) */
export function githubConfig(env = process.env) {
  return {
    owner: str(env.GITHUB_OWNER),
    repo: str(env.GITHUB_REPO),
    branch: str(env.GITHUB_BRANCH || 'main') || 'main',
    token: str(env.GITHUB_TOKEN),
  };
}

export function isGithubConfigured(conf) {
  return Boolean(conf && conf.owner && conf.repo && conf.token);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function ghHeaders(conf) {
  return {
    Authorization: `Bearer ${conf.token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'ai-team-chat',
  };
}

export function contentsUrl(conf, filePath) {
  return `${GITHUB_API}/repos/${conf.owner}/${conf.repo}/contents/${filePath}`;
}

// 설정된 브랜치가 아직 없으면 기본 브랜치에서 한 번 만들어 줍니다.
const ensuredBranches = new Set();

export async function ensureBranch(conf) {
  const key = `${conf.owner}/${conf.repo}/${conf.branch}`;
  if (ensuredBranches.has(key)) return;

  const repoRes = await fetch(`${GITHUB_API}/repos/${conf.owner}/${conf.repo}`, { headers: ghHeaders(conf) });
  if (!repoRes.ok) throw new Error(`GitHub 저장소 접근 실패 (${repoRes.status})`);
  const repo = await repoRes.json();
  const defaultBranch = repo.default_branch || 'main';
  if (conf.branch === defaultBranch) {
    ensuredBranches.add(key);
    return;
  }

  const refRes = await fetch(
    `${GITHUB_API}/repos/${conf.owner}/${conf.repo}/git/ref/heads/${encodeURIComponent(defaultBranch)}`,
    { headers: ghHeaders(conf) }
  );
  if (!refRes.ok) throw new Error(`GitHub 기본 브랜치 조회 실패 (${refRes.status})`);
  const ref = await refRes.json();

  const createRes = await fetch(`${GITHUB_API}/repos/${conf.owner}/${conf.repo}/git/refs`, {
    method: 'POST',
    headers: { ...ghHeaders(conf), 'Content-Type': 'application/json' },
    body: JSON.stringify({ ref: `refs/heads/${conf.branch}`, sha: ref.object.sha }),
  });
  // 이미 있으면 422 — 정상으로 봅니다.
  if (!createRes.ok && createRes.status !== 422) {
    throw new Error(`데이터 브랜치(${conf.branch}) 생성 실패 (${createRes.status})`);
  }
  ensuredBranches.add(key);
}

/**
 * JSON 파일 하나를 읽습니다.
 * @returns {Promise<{data: any, sha?: string|null, text: string}>} 파일이 없으면 { data: null, sha: null, text: '' }
 */
export async function readJsonFile(conf, filePath) {
  const res = await fetch(`${contentsUrl(conf, filePath)}?ref=${encodeURIComponent(conf.branch)}`, {
    headers: ghHeaders(conf),
    cache: 'no-store',
  });

  if (res.status === 404) return { data: null, sha: null, text: '' };
  if (res.status === 401 || res.status === 403) {
    throw new Error(`GitHub 인증/권한 오류 (${res.status}) — GITHUB_TOKEN의 Contents 권한을 확인하세요.`);
  }
  if (!res.ok) throw new Error(`GitHub 읽기 실패 (${res.status})`);

  const json = await res.json();
  let text = '';

  if (json.encoding === 'base64' && json.content) {
    text = Buffer.from(json.content, 'base64').toString('utf8');
  } else if (json.sha) {
    // 1MB를 넘는 파일은 contents API가 content를 비워서 주므로 blob API로 다시 읽습니다.
    const blobRes = await fetch(`${GITHUB_API}/repos/${conf.owner}/${conf.repo}/git/blobs/${json.sha}`, {
      headers: ghHeaders(conf),
    });
    if (!blobRes.ok) throw new Error(`GitHub blob 읽기 실패 (${blobRes.status})`);
    const blob = await blobRes.json();
    text = blob.encoding === 'base64' ? Buffer.from(blob.content, 'base64').toString('utf8') : String(blob.content || '');
  }

  let data = null;
  if (text.trim()) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null; // 깨진 JSON 은 '빈 파일'로 봅니다. (기존 동작과 같음)
    }
  }

  return { data, sha: json.sha || null, text };
}

/** JSON 파일을 저장합니다(Contents API PUT). 응답(Response)을 그대로 돌려줍니다. */
export async function writeJsonFile(conf, filePath, data, sha, commitMessage) {
  const body = {
    message: commitMessage,
    content: Buffer.from(`${JSON.stringify(data, null, 2)}\n`, 'utf8').toString('base64'),
    branch: conf.branch,
  };
  if (sha) body.sha = sha;

  return fetch(contentsUrl(conf, filePath), {
    method: 'PUT',
    headers: { ...ghHeaders(conf), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * 파일을 읽고 → updater 로 고친 뒤 → 저장합니다. SHA 충돌(409/422)이면 다시 읽어 재적용합니다.
 * updater(data) 가 undefined 를 돌려주면 저장하지 않고 중단합니다(예: 지울 메시지가 없음).
 *
 * @returns {Promise<{skipped: boolean, data: any, sha?: string|null, commitSha?: string|null}>}
 */
export async function updateJsonFile(conf, filePath, updater, commitMessage, { attempts = 4, errorLabel = 'GitHub 저장' } = {}) {
  let lastError = null;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const { data, sha } = await readJsonFile(conf, filePath);
    const next = updater(data);
    if (next === undefined) return { skipped: true, data, sha };

    const message = typeof commitMessage === 'function' ? commitMessage(next) : commitMessage;
    const res = await writeJsonFile(conf, filePath, next, sha, message);

    if (res.ok) {
      const json = await res.json().catch(() => ({}));
      return {
        skipped: false,
        data: next,
        sha: json?.content?.sha || null,
        commitSha: json?.commit?.sha || null,
      };
    }

    if (res.status === 409 || res.status === 422) {
      lastError = new Error('다른 요청이 동시에 저장되어 다시 시도했습니다.');
      await sleep(140 * (attempt + 1) + Math.floor(Math.random() * 160));
      continue;
    }

    if (res.status === 404 && attempt === 0) {
      await ensureBranch(conf);
      continue;
    }

    const detail = (await res.text().catch(() => '')).slice(0, 300);
    throw new Error(`${errorLabel} 실패 (${res.status}) ${detail}`.trim());
  }

  throw lastError || new Error('GitHub 저장 충돌이 계속 발생했습니다.');
}

/** 메시지 파일({ messages:[...] } 또는 배열)에서 유효한 메시지만 뽑습니다. */
export function extractMessages(data) {
  let messages = [];
  if (Array.isArray(data)) messages = data;
  else if (data && Array.isArray(data.messages)) messages = data.messages;
  return messages.filter((m) => m && typeof m.text === 'string' && m.text.length > 0);
}

/** data/messages.json 을 읽어 메시지 배열로 돌려줍니다. */
export async function readMessages(conf) {
  const { data, sha } = await readJsonFile(conf, MESSAGES_FILE);
  return { messages: extractMessages(data), sha };
}
