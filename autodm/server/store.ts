import fs from "node:fs";
import path from "node:path";
import { config } from "./config";
import { DEFAULT_RATE_LIMIT_PER_HOUR, DEFAULT_RETENTION_DAYS, SAFETY_DEFAULTS } from "../shared/limits";
import type {
  AccountPublic,
  Automation,
  Broadcast,
  ClickLog,
  Comment,
  Contact,
  DeliveryKind,
  DeliveryLog,
  DeliveryOrigin,
  HiddenComment,
  MessageRule,
  DemoState,
  Draw,
  Id,
  LinkItem,
  Post,
  ReplySet,
  Settings,
  Template,
} from "../shared/types";
import { emptyArchive, type Archive } from "./retention";

export interface AccountPrivate extends AccountPublic {
  accessToken?: string;
}

export interface QueueItem {
  id: string;
  automationId: string;
  deliveryId: string;
  kind: DeliveryKind;
  origin: DeliveryOrigin;
  postId: string | null;
  commentId?: string;
  userId: string;
  username: string;
  replyText?: string;
  notBefore: number;
  attempts: number;
  createdAt: number;
}

export interface PendingFollowCheck {
  automationId: string;
  userId: string;
  username: string;
  attempts: number;
  notBefore: number;
}

export interface DB {
  version: 1;
  account: AccountPrivate | null;
  posts: Post[];
  comments: Comment[];
  automations: Automation[];
  templates: Template[];
  links: LinkItem[];
  replySets: ReplySet[];
  draws: Draw[];
  deliveries: DeliveryLog[];
  clicks: ClickLog[];
  queue: QueueItem[];
  pendingChecks: PendingFollowCheck[];
  settings: Settings;
  demo: DemoState;
  retiredCodes: string[];
  /** 게시물별 최근에 단 답글 (같은 답글이 연달아 달리지 않게) */
  recentReplies: Record<string, string[]>;
  /** 직접 반응한 팬 (단체 DM 24시간 판단용) */
  contacts: Record<Id, Contact>;
  broadcasts: Broadcast[];
  /** 보관 기간이 지나 정리한 기록에서 남긴 최소 정보 (통계 합계·중복 방지·버튼 링크) */
  archive: Archive;
  /** 수신 거부한 팬 { 고유 번호: 거부한 시각 } — 보관 기간이 지나도 지우지 않아요 */
  optOuts: Record<Id, number>;
  /** 메시지 자동 응답 (DM 키워드·스토리 답장·스토리 멘션·대화 시작 질문) */
  messageRules: MessageRule[];
  /** 자동으로 숨긴 댓글 (최근 50개) */
  hiddenComments: HiddenComment[];
  /** Instagram 로그인 보안 확인 값 */
  oauthState?: string;
  /** "다른 계정으로 연동하기"로 시작한 로그인인지 */
  oauthSwitch?: boolean;
  /** Instagram 로그인 뒤 돌아갈 화면 주소 */
  oauthReturn?: string;
  /** 바깥(터널)에서 접속할 때 쓰는 관리자 비밀번호·세션 키 */
  auth?: { password: string; secret: string };
}

export function emptyDB(): DB {
  return {
    version: 1,
    account: null,
    posts: [],
    comments: [],
    automations: [],
    templates: [],
    links: [],
    replySets: [],
    draws: [],
    deliveries: [],
    clicks: [],
    queue: [],
    pendingChecks: [],
    settings: {
      dmPaused: false,
      replyPaused: false,
      rateLimitPerHour: DEFAULT_RATE_LIMIT_PER_HOUR,
      publicBaseUrl: config.publicBaseUrl,
      replyDelayMinSec: SAFETY_DEFAULTS.replyDelayMinSec,
      replyDelayMaxSec: SAFETY_DEFAULTS.replyDelayMaxSec,
      replyPerHour: SAFETY_DEFAULTS.replyPerHour,
      dmSpread: SAFETY_DEFAULTS.dmSpread,
      retentionDays: DEFAULT_RETENTION_DAYS,
      risk: { signals: [] },
      alerts: { email: false, gmailUser: "", to: "" },
      moderation: { enabled: false, keywords: [] },
    },
    contacts: {},
    broadcasts: [],
    archive: emptyArchive(),
    optOuts: {},
    messageRules: [],
    hiddenComments: [],
    demo: { fans: [], inbox: [], replies: [] },
    retiredCodes: [],
    recentReplies: {},
  };
}

/** 깨진 파일을 따로 보관해요 — 똑같은 깨진 파일이 이미 있으면 또 만들지 않아요 (계속 다시 켜져도 디스크가 차지 않게) */
function keepCorrupt(file: string): string {
  const dir = path.dirname(file);
  const base = path.basename(file);
  const now = fs.readFileSync(file);
  for (const f of fs.readdirSync(dir)) {
    if (!f.startsWith(`${base}.corrupt-`)) continue;
    const p = path.join(dir, f);
    if (fs.statSync(p).size === now.length && fs.readFileSync(p).equals(now)) return p;
  }
  const broken = `${file}.corrupt-${Date.now()}`;
  fs.copyFileSync(file, broken);
  return broken;
}

function restrict(file: string) {
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* Windows 등에서는 무시 */
  }
}

export class Store {
  db: DB;
  private timer: NodeJS.Timeout | null = null;
  private listeners = new Set<() => void>();
  private lastBackup = 0;
  /** 마지막 저장 실패 (디스크 가득 참·권한 등) — 화면 안내용 */
  saveError: string | null = null;

  constructor(private file: string | null) {
    this.db = file ? this.load(file) : emptyDB();
  }

  private load(file: string): DB {
    const bak = `${file}.bak`;
    if (!fs.existsSync(file)) {
      // 저장하다 꺼진 경우: 직전 백업이 있으면 그걸로 시작해요
      if (!fs.existsSync(bak)) return emptyDB();
      console.warn(`\n  ⚠ 데이터 파일이 없어 직전 백업(${bak})으로 시작해요.\n`);
      this.lastBackup = Date.now();
      return this.parse(fs.readFileSync(bak, "utf8"));
    }
    restrict(file);
    try {
      return this.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      // 파일이 깨졌으면 따로 보관하고 직전 백업으로 시작해요. 백업도 없으면 빈 상태로 시작하지 않고 멈춰요
      // (빈 상태로 시작하면 연동이 조용히 끊긴 채로 덮어써져요)
      const broken = keepCorrupt(file);
      if (fs.existsSync(bak)) {
        console.error(`\n  ⚠ 데이터 파일을 읽지 못했어요 (${(e as Error).message}). 원본은 ${broken}에 보관하고 직전 백업으로 시작해요.\n`);
        const db = this.parse(fs.readFileSync(bak, "utf8"));
        // 첫 저장 때 깨진 파일이 백업을 덮어쓰지 않게 해요
        this.lastBackup = Date.now();
        return db;
      }
      throw new Error(`데이터 파일을 읽지 못했어요 (${(e as Error).message}). 원본을 ${broken}에 보관했어요. 파일을 고치거나 지운 뒤 다시 켜 주세요`);
    }
  }

  private parse(raw: string): DB {
    const parsed = JSON.parse(raw) as Partial<DB>;
    const base = emptyDB();
    const settings = { ...base.settings, ...parsed.settings };
    if (!settings.risk?.signals) settings.risk = { signals: [] };
    settings.alerts = { ...base.settings.alerts, ...settings.alerts };
    settings.moderation = { ...base.settings.moderation, ...settings.moderation };
    return { ...base, ...parsed, settings };
  }

  /** 변경 후 호출 — 디스크에 모아서 저장하고 구독자에게 알림 */
  changed(): void {
    for (const l of this.listeners) l();
    if (!this.file) return;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      try {
        this.flush();
      } catch (e) {
        // 디스크가 가득 찼거나 다른 프로그램이 파일을 잡고 있어도 서버는 계속 돌고, 5초 뒤 다시 저장해요
        this.saveError = (e as Error).message;
        console.error("[store] 데이터 파일을 저장하지 못했어요 — 5초 뒤 다시 시도해요:", this.saveError);
        this.timer = setTimeout(() => {
          this.timer = null;
          this.changed();
        }, 5000);
      }
    }, 250);
  }

  /** 디스크에 저장 — 임시 파일에 다 쓰고 디스크에 확실히 남긴 뒤 바꿔치기해요 (도중에 꺼져도 파일이 깨지지 않게) */
  flush(): void {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    // 토큰·비밀번호가 들어 있어서 이 계정만 읽을 수 있게 만들어요 (Windows에서는 무시돼요)
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(this.db));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // 10분마다 직전 파일을 백업으로 남겨요 (파일이 깨지면 여기서 다시 시작)
    const now = Date.now();
    if (now - this.lastBackup > 10 * 60_000 && fs.existsSync(this.file)) {
      fs.copyFileSync(this.file, `${this.file}.bak`);
      restrict(`${this.file}.bak`);
      this.lastBackup = now;
    }
    fs.renameSync(tmp, this.file);
    this.saveError = null;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  reset(next: DB = emptyDB()): void {
    this.db = next;
    this.changed();
  }
}
