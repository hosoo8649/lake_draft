// 인스타그램 메시지 제약과 앱 규칙에서 나온 한도

export const LIMITS = {
  dmText: 640,
  buttonTitle: 20,
  buttonsPerMessage: 3,
  cards: 10,
  cardTitle: 60,
  cardSubtitle: 60,
  keywordsTotalChars: 200,
  templateName: 20,
  templates: 50,
  customRepliesMin: 3,
  customRepliesMax: 30,
  replyText: 300,
  scheduleMaxDays: 7,
  scheduleStepMinutes: 30,
  batchLookbackDays: 7,
  codeLength: 4,
  replySetName: 20,
  uploadBytes: 8 * 1024 * 1024,
  linkTitle: 40,
  /** 대화 시작 질문 개수·글자 수 (인스타그램 최대 4개) */
  iceBreakers: 4,
  iceBreakerQuestion: 80,
  /** 자동 숨김 단어 개수 */
  moderationKeywords: 100,
} as const;

export const DAY = 24 * 60 * 60 * 1000;
export const HOUR = 60 * 60 * 1000;
export const MINUTE = 60 * 1000;

export const DEFAULT_RATE_LIMIT_PER_HOUR = 180;

/** 안전 장치 기본값 (KittyChat 등과 비슷한 보수적인 값) */
export const SAFETY_DEFAULTS = {
  replyDelayMinSec: 20,
  replyDelayMaxSec: 60,
  replyPerHour: 60,
  dmSpread: false,
  /** 제한 신호를 받으면 답글 간격 (초) */
  riskReplyDelaySec: 600,
  /** 이 시간 안의 신호만 셉니다 */
  riskWindowMs: 24 * 60 * 60 * 1000,
} as const;

/** 기록 보관 기간으로 고를 수 있는 값 (일) — 0은 지우지 않기 */
export const RETENTION_OPTIONS = [30, 90, 180, 365, 0] as const;
export const DEFAULT_RETENTION_DAYS = 90;
/** 자동화가 없는 게시물의 댓글은 이만큼만 보관해요 (일괄 발송이 되돌아보는 기간과 같아요) */
export const OTHER_COMMENT_DAYS = 7;

/** DM 문구 변형은 최대 몇 개까지 */
export const MAX_VARIANTS = 5;

/** 인스타그램 메시지 규칙: 팬이 마지막으로 반응한 뒤 24시간 안에만 보낼 수 있어요 */
export const MESSAGING_WINDOW_MS = 24 * 60 * 60 * 1000;

/** DM 코드에 쓰는 글자 (헷갈리는 0·O·1·I 제외) */
export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function normalizeCode(text: string): string {
  return text.trim().toUpperCase();
}

/**
 * 수신 거부 메시지 — 이 말만 단독으로 보냈을 때 수신 거부로 받아들여요 (문장 속 "그만"은 아니에요).
 * Meta 정책: 메시지 수신 거부 요청은 바로 받아들여야 해요.
 */
const OPT_OUT = /^(그만|그만해|그만해요|그만해주세요|그만 보내|그만 보내주세요|그만 보내 주세요|수신\s?거부|수신\s?거절|메시지\s?거부|알림\s?끄기|광고\s?거부|구독\s?취소|stop|unsubscribe|opt\s?out)[\s.!~?]*$/i;

export function isOptOut(text: string): boolean {
  return OPT_OUT.test(text.trim());
}

export function isCodeFormat(text: string): boolean {
  return /^[A-Z0-9]{4}$/.test(normalizeCode(text));
}
