/**
 * 단톡방 참여자 이름과 예전 별칭 (api·lib 이 같은 규칙을 쓰도록 한 곳에 둡니다)
 *
 * 보내는 사람(나)은 2026-12 에 'Jarvis' → 'Jackie' 로 바뀌었습니다.
 * 'Grok' 은 2026-12 에 표시 이름이 '비서실장' 으로 바뀌었습니다(자동 응답 모델은 xAI Grok 그대로).
 * 'Muse'·'Claude'·'Gemini' 는 2026-12 에 '뮤즈'·'클로드'·'제미니' 로 바뀌었습니다(자동 응답 모델은 Google Gemini 그대로).
 */

export const PARTICIPANTS = ['Jackie', '뮤즈', '클로드', '제미니', '비서실장', '피클'];

// 예전 이름으로 보내도 새 이름으로 저장되게 합니다 (기존 스크립트·자동화 호환).
export const SENDER_ALIASES = { jarvis: 'Jackie', grok: '비서실장', muse: '뮤즈', claude: '클로드', gemini: '제미니' };

/** 이름 하나를 정식 참여자 이름으로 바꿉니다. 참여자가 아니면 null. */
export function normalizeSender(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;

  const lower = raw.toLowerCase();
  const alias = Object.prototype.hasOwnProperty.call(SENDER_ALIASES, lower) ? SENDER_ALIASES[lower] : null;
  if (alias && PARTICIPANTS.includes(alias)) return alias;

  return PARTICIPANTS.find((p) => p.toLowerCase() === lower) || null;
}
