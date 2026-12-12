import { createContext, useContext, type ReactNode } from "react";
import type { AccountPublic, LinkItem, Settings } from "@shared/types";
import { useApi } from "./api";

export interface AppStateData {
  account: AccountPublic;
  settings: Settings;
  liveAvailable: boolean;
  /** 새 Meta 앱의 통합 로그인(페이스북 로그인 창) 방식인지 */
  unifiedLogin?: boolean;
  publicBaseUrl: string;
  /** 공개 주소가 서버 .env(PUBLIC_BASE_URL)로 정해져 있는지 */
  publicBaseFromEnv?: boolean;
  /** 인스타그램이 막았거나 연결이 끊겨 발송을 쉬는 중 */
  sendingHold?: { until: number; reason: string } | null;
  /** 수신 거부한 팬 수 */
  optOutCount?: number;
  webhookUrl: string;
  redirectUri: string;
  /** AI 문구 변형을 쓸 수 있는지 (ANTHROPIC_API_KEY) */
  aiAvailable: boolean;
  /** 최근 24시간 인스타그램 제한 신호 수 */
  riskLevel: number;
}

interface Ctx {
  state?: AppStateData;
  /** 바깥(터널)에서 열었는데 로그인하지 않은 상태 */
  needsLogin: boolean;
  /** 처음 열 때 서버에 닿지 못했어요 (PC의 캐롤DM이 꺼져 있는 등) */
  loadError: boolean;
  reload: () => Promise<void>;
  links: LinkItem[];
}

const AppCtx = createContext<Ctx>({ reload: async () => {}, links: [], needsLogin: false, loadError: false });

export function AppStateProvider({ children }: { children: ReactNode }) {
  const { data, reload, error } = useApi<AppStateData>("/state");
  const links = useApi<LinkItem[]>("/links");
  const needsLogin = error?.status === 401;
  const loadError = !data && !!error && !needsLogin;
  return <AppCtx.Provider value={{ state: data, reload, links: links.data ?? [], needsLogin, loadError }}>{children}</AppCtx.Provider>;
}

export const useAppState = () => useContext(AppCtx);
