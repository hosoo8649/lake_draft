import "dotenv/config";
import path from "node:path";

// 날짜별 통계(최근 7일 추이 등)를 한국 시간 기준으로 나눠요. 서버(VPS)는 보통 UTC라서 따로 정하지 않으면 9시간씩 밀려요
if (!process.env.TZ) process.env.TZ = "Asia/Seoul";

const num = (v: string | undefined, d: number) => (v && !Number.isNaN(Number(v)) ? Number(v) : d);

export const config = {
  port: num(process.env.PORT, 8787),
  /** 기본은 이 PC에서만 접속 (다른 기기에서 열려면 HOST=0.0.0.0) */
  host: process.env.HOST ?? "127.0.0.1",
  /** 바깥(터널·다른 기기)에서 접속할 때 쓰는 관리자 비밀번호. 비우면 자동으로 만들어 콘솔에 보여 줘요 */
  adminPassword: process.env.ADMIN_PASSWORD ?? "",
  /**
   * 이 컴퓨터의 브라우저(localhost)에서는 로그인 없이 열기. 서버(VPS)에서는 false로 두세요 —
   * 프록시가 주소 정보를 바꾸면 바깥 요청도 localhost처럼 보일 수 있어요.
   */
  localBypass: (process.env.ADMIN_LOCAL_BYPASS ?? "true").toLowerCase() !== "false",
  /** 데이터 파일 경로 */
  dataFile: path.resolve(process.env.DATA_FILE ?? "data/db.json"),
  /** Meta(Instagram) 앱 설정 — 비어 있으면 데모 모드로만 동작 */
  igAppId: process.env.IG_APP_ID ?? "",
  igAppSecret: process.env.IG_APP_SECRET ?? "",
  /**
   * 통합 로그인(Unified login) 구성 ID. 2026년 10월 이후 새로 만든 Meta 앱은 별도의 Instagram 앱 ID가 없고
   * "API setup with Unified login"만 제공해요. 이 값을 넣으면 IG_APP_ID/IG_APP_SECRET에 Meta 앱 ID·시크릿을 쓰고
   * 페이스북 로그인 창(config_id) + graph.facebook.com 으로 연동해요. 비우면 기존 Instagram 로그인 방식.
   */
  igLoginConfigId: process.env.IG_LOGIN_CONFIG_ID ?? "",
  webhookVerifyToken: process.env.WEBHOOK_VERIFY_TOKEN ?? "",
  /** 외부에서 접근 가능한 주소 (웹훅·OAuth 리다이렉트·클릭 추적) */
  publicBaseUrl: (process.env.PUBLIC_BASE_URL ?? "").replace(/\/$/, ""),
  graphVersion: process.env.IG_GRAPH_VERSION ?? "v23.0",
  /** 웹 화면 주소 (OAuth 완료 후 돌아갈 곳). 개발 중에는 Vite 주소 */
  webBaseUrl: (process.env.WEB_BASE_URL ?? "").replace(/\/$/, ""),
  isProd: process.env.NODE_ENV === "production",
};

export const liveConfigured = () => Boolean(config.igAppId && config.igAppSecret);

/** 통합 로그인(config_id) 방식인지 */
export const unifiedLogin = () => Boolean(config.igLoginConfigId);

export const IG_SCOPES = [
  "instagram_business_basic",
  "instagram_business_manage_messages",
  "instagram_business_manage_comments",
  "instagram_business_content_publish",
  "instagram_business_manage_insights",
];
