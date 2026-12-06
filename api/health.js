/**
 * /api/health — 배포 상태 점검 (비밀값은 절대 내보내지 않고 설정 여부만 알려줍니다)
 *
 * R1(2026-12): AI별 토큰이 설정됐는지, 어느 봇 토큰이 있는지를 볼 수 있습니다.
 * 토큰 값은 어떤 형태로도 내보내지 않습니다 — 이름만 노출합니다.
 */
import { aiTokenNames, isStrictAiTokenAuth, parseAiTokens } from '../lib/auth.js';

export default function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'content-type, x-room-token, authorization');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  const has = (value) => Boolean(value && String(value).trim());
  const aiTokens = parseAiTokens(process.env);

  res.status(200).json({
    ok: true,
    githubConfigured: has(process.env.GITHUB_OWNER) && has(process.env.GITHUB_REPO) && has(process.env.GITHUB_TOKEN),
    geminiAutoReply: has(process.env.GEMINI_API_KEY),
    grokAutoReply: has(process.env.XAI_API_KEY),
    roomSecretConfigured: has(process.env.ROOM_SECRET),
    // R1 — AI별 토큰 (이름만, 값은 노출하지 않음)
    aiTokensConfigured: aiTokens.length > 0,
    aiTokenNames: aiTokenNames(aiTokens),
    strictAiTokenAuth: isStrictAiTokenAuth(process.env),
    branch: String(process.env.GITHUB_BRANCH || 'main').trim() || 'main',
    time: new Date().toISOString(),
  });
}
