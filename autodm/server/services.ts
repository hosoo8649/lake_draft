import { cloneDeep, defaultExtras, uid } from "../shared/factory";
import { ICE_BREAKER_PREFIX } from "./engine/engine";
import { CODE_ALPHABET, DAY, LIMITS, MAX_VARIANTS, MINUTE, isCodeFormat, normalizeCode } from "../shared/limits";
import { BUILTIN_TEMPLATES } from "../shared/presets";
import type {
  Automation,
  CommentReplySetting,
  DMButton,
  DMContent,
  Draw,
  DrawWinner,
  Extras,
  LinkItem,
  MessageRule,
  MessageRuleType,
  MessageRuleView,
  ReplySet,
  ReplyTone,
  SendMode,
  Template,
  Trigger,
} from "../shared/types";
import {
  findConflicts,
  glen,
  isValidUrl,
  keywordHit,
  keywordKey,
  normalizeUrl,
  replyKey,
  validateDM,
  validateExtras,
  validateMessage,
  validateReplyList,
  validateTrigger,
} from "../shared/validation";
import type { Engine } from "./engine/engine";
import type { Gateway } from "./instagram/gateway";
import { archivedStats } from "./retention";
import type { Store } from "./store";

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: string[],
  ) {
    super(message);
  }
}

const bad = (details: string[]) => new HttpError(400, details[0] ?? "잘못된 요청이에요", details);

export interface AutomationInput {
  title?: string;
  postId: string | null;
  nextPost: boolean;
  trigger: Trigger;
  dm: DMContent;
  extras: Extras;
  sendMode: SendMode;
  schedule?: { at: number; continueAfter: boolean };
  templateId?: string;
  /** 화면에서 미리 받아 둔 DM 코드 */
  code?: string;
}

export class Services {
  constructor(
    private store: Store,
    private engine: Engine,
    private gateway: () => Gateway,
    private now: () => number = Date.now,
  ) {}

  private get db() {
    return this.store.db;
  }

  /* ───────────── 자동화 ───────────── */

  private usedCodes(): Set<string> {
    return new Set([...this.db.automations.map((a) => normalizeCode(a.code)), ...this.db.retiredCodes.map(normalizeCode)]);
  }

  /** 영문·숫자 4자리 DM 코드 (헷갈리는 글자 제외) */
  newCode(): string {
    const used = this.usedCodes();
    for (let i = 0; i < 5000; i++) {
      let c = "";
      for (let k = 0; k < LIMITS.codeLength; k++) c += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
      // 숫자만으로 된 코드는 피해요 (전화번호 등과 헷갈리지 않게)
      if (/^\d+$/.test(c)) continue;
      if (!used.has(c)) return c;
    }
    throw new HttpError(500, "코드를 만들 수 없어요");
  }

  private acceptCode(code: string | undefined): string {
    if (code && isCodeFormat(code) && !this.usedCodes().has(normalizeCode(code))) return normalizeCode(code);
    return this.newCode();
  }

  /**
   * 예약 시각: 지금 이후, 30분 단위, 7일 이내.
   * 이미 모아 둔 댓글이 있으면 가장 이른 댓글 + 7일 안이어야 해요 (인스타그램은 7일 지난 댓글에 답장할 수 없어요)
   */
  private validateSchedule(s: AutomationInput["schedule"], earliestHeld?: number): string[] {
    if (!s || typeof s.at !== "number" || !Number.isFinite(s.at)) return ["예약 시각을 골라 주세요"];
    const now = this.now();
    if (s.at <= now) return ["예약 시각은 지금 이후로 골라 주세요"];
    const step = LIMITS.scheduleStepMinutes * MINUTE;
    const raw = Math.min(now, earliestHeld ?? now) + LIMITS.scheduleMaxDays * DAY;
    // 모아 둔 댓글이 있으면 7일이 넘기 전 30분 단위로 내려요 (7일이 지난 댓글에는 DM을 보낼 수 없어요)
    const limit = earliestHeld && earliestHeld < now ? Math.floor((raw - 1) / step) * step : raw + step;
    if (s.at > limit)
      return earliestHeld && earliestHeld < now
        ? ["모아 둔 댓글이 7일이 지나면 DM을 보낼 수 없어요. 더 이른 시각으로 골라 주세요"]
        : [`예약은 ${LIMITS.scheduleMaxDays}일 뒤까지 정할 수 있어요`];
    const d = new Date(s.at);
    if (d.getMinutes() % LIMITS.scheduleStepMinutes !== 0 || d.getSeconds() !== 0 || d.getMilliseconds() !== 0)
      return ["예약 시각은 30분 단위로 정할 수 있어요"];
    return [];
  }

  /** 화면에서 온 추가 기능 값을 정해진 값만 남기고 정리해요 (빠진 값은 기본값) */
  private sanitizeExtras(e: unknown): Extras {
    const d = defaultExtras();
    const x = (e && typeof e === "object" ? e : {}) as Partial<Extras>;
    const r = (x.commentReply && typeof x.commentReply === "object" ? x.commentReply : {}) as Partial<CommentReplySetting>;
    const tones: ReplyTone[] = ["polite", "friendly", "custom"];
    const counts: CommentReplySetting["count"][] = [10, 20, 30];
    return {
      commentReply: {
        enabled: r.enabled === true,
        tone: tones.includes(r.tone as ReplyTone) ? (r.tone as ReplyTone) : d.commentReply.tone,
        count: counts.includes(r.count as CommentReplySetting["count"]) ? (r.count as CommentReplySetting["count"]) : d.commentReply.count,
        custom: Array.isArray(r.custom) ? r.custom.map((t) => replyKey(String(t ?? ""))).filter(Boolean).slice(0, LIMITS.customRepliesMax + 1) : [],
      },
      shareReply: x.shareReply === true,
      codeReply: x.codeReply === true,
    };
  }

  private sanitizeTrigger(t: Trigger): Trigger {
    if (t?.type !== "keyword") return { type: "all", keywords: [] };
    return { type: "keyword", keywords: (t.keywords ?? []).map((k) => String(k).trim().replace(/\s+/g, " ")) };
  }

  private sanitizeDM(dm: DMContent): DMContent {
    const c = cloneDeep(dm);
    const fix = (b: { url: string }) => (b.url = b.url.trim() ? normalizeUrl(b.url) : "");
    c.main.buttons.forEach(fix);
    c.main.cards.forEach((card) => card.buttons.forEach(fix));
    c.followGate.nonFollower.buttons.forEach(fix);
    c.followGate.nonFollower.format = "text";
    // 다른 문구: 빈 칸·원래 문구와 같은 것은 빼요
    for (const m of [c.main, c.followGate.nonFollower]) {
      const seen = new Set([m.text.trim()]);
      m.variants = (Array.isArray(m.variants) ? m.variants : [])
        .map((v) => String(v ?? "").trim())
        .filter((v) => v && !seen.has(v) && (seen.add(v), true))
        .slice(0, MAX_VARIANTS + 1);
      if (!m.variants.length) delete m.variants;
    }
    if (!c.followGate.enabled && c.main.format === "carousel") c.main.format = "text";
    return c;
  }

  createAutomation(input: AutomationInput): Automation {
    const errs: string[] = [];
    if (!input.nextPost) {
      if (!input.postId || !this.db.posts.some((p) => p.id === input.postId)) errs.push("게시물을 골라 주세요");
    } else {
      if (input.sendMode === "batch") errs.push("다음 게시물에는 일괄 발송을 쓸 수 없어요");
      if (this.db.automations.some((a) => a.nextPost && !a.postId)) errs.push("이미 다음에 올릴 게시물 자동화가 있어요");
    }
    if (input.sendMode === "batch" && this.db.settings.dmPaused)
      errs.push("DM 발송을 일시 중지해 둔 동안에는 일괄 발송을 시작할 수 없어요. 설정에서 다시 켠 뒤 등록해 주세요");
    const dm = this.sanitizeDM(input.dm);
    input = { ...input, trigger: this.sanitizeTrigger(input.trigger), extras: this.sanitizeExtras(input.extras) };
    errs.push(...validateTrigger(input.trigger), ...validateDM(dm), ...validateExtras(input.extras, input.sendMode));
    if (input.sendMode === "scheduled") errs.push(...this.validateSchedule(input.schedule));
    const candidate = {
      id: "new",
      postId: input.nextPost ? null : input.postId,
      nextPost: input.nextPost,
      trigger: input.trigger,
      sendMode: input.sendMode,
    };
    errs.push(...findConflicts(candidate, this.db.automations));
    if (errs.length) throw bad(errs);

    const now = this.now();
    const a: Automation = {
      id: uid("auto"),
      title: input.title?.trim() || undefined,
      createdAt: now,
      updatedAt: now,
      postId: candidate.postId,
      nextPost: input.nextPost,
      trigger: input.trigger,
      dm,
      extras: cloneDeep(input.extras),
      code: this.acceptCode(input.code),
      sendMode: input.sendMode,
      origin: input.sendMode,
      schedule: input.sendMode === "scheduled" ? { ...input.schedule! } : undefined,
      enabled: true,
      templateId: input.templateId,
    };
    if (a.sendMode !== "immediate") a.extras.commentReply.enabled = false;
    // 일괄 발송은 댓글을 다 불러오기 전에도 "보내는 중"으로 저장해 둬요 (도중에 꺼져도 다시 이어서)
    if (a.sendMode === "batch") a.batch = { startedAt: now, total: 0, fetching: true };
    this.db.automations.unshift(a);
    if (input.templateId) {
      const t = this.db.templates.find((x) => x.id === input.templateId);
      if (t) {
        t.usedCount += 1;
        t.lastUsedAt = now;
      }
    }
    this.store.changed();
    if (a.sendMode === "batch") void this.engine.startBatch(a);
    return a;
  }

  getAutomation(id: string): Automation {
    const a = this.db.automations.find((x) => x.id === id);
    if (!a) throw new HttpError(404, "자동화를 찾을 수 없어요");
    return a;
  }

  updateAutomation(id: string, patch: Partial<AutomationInput> & { enabled?: boolean }): Automation {
    const a = this.getAutomation(id);
    if (a.sendMode === "batch" && a.batch && !a.batch.finishedAt)
      throw new HttpError(409, "일괄 발송은 보내는 동안 수정할 수 없어요");
    if (patch.sendMode && patch.sendMode !== a.sendMode && !(a.origin === "batch" && patch.sendMode === "batch"))
      throw new HttpError(400, "발송 방식은 등록한 뒤 바꿀 수 없어요. 새로 만들어 주세요");

    const next = cloneDeep(a);
    const errs: string[] = [];
    if (patch.extras !== undefined) patch = { ...patch, extras: this.sanitizeExtras(patch.extras) };
    if (patch.title !== undefined) next.title = patch.title.trim() || undefined;

    if (patch.dm) {
      const dm = this.sanitizeDM(patch.dm);
      if (dm.followGate.enabled !== a.dm.followGate.enabled) errs.push("팔로우 확인 여부는 등록한 뒤 바꿀 수 없어요");
      next.dm = dm;
      errs.push(...validateDM(dm));
    }

    if (a.sendMode === "scheduled") {
      if (patch.trigger && JSON.stringify(patch.trigger) !== JSON.stringify(a.trigger))
        errs.push("예약 발송은 키워드 조건을 바꿀 수 없어요");
      if (patch.postId !== undefined && patch.postId !== a.postId) errs.push("예약 발송은 게시물을 바꿀 수 없어요");
      if (patch.schedule) {
        if (a.schedule?.firedAt) errs.push("이미 보낸 예약은 시각을 바꿀 수 없어요");
        else {
          const held = this.db.queue.filter((q) => q.automationId === a.id && q.origin === "scheduled").map((q) => q.createdAt);
          errs.push(...this.validateSchedule(patch.schedule, held.length ? Math.min(...held) : undefined));
          next.schedule = { ...a.schedule!, at: patch.schedule.at, continueAfter: patch.schedule.continueAfter };
        }
      }
      if (patch.extras) next.extras = { ...cloneDeep(patch.extras), commentReply: { ...patch.extras.commentReply, enabled: false } };
    } else {
      if (patch.trigger) {
        next.trigger = this.sanitizeTrigger(patch.trigger);
        errs.push(...validateTrigger(next.trigger));
      }
      if (patch.postId !== undefined && patch.postId !== a.postId) {
        if (!patch.postId || !this.db.posts.some((p) => p.id === patch.postId)) errs.push("게시물을 골라 주세요");
        next.postId = patch.postId;
        next.nextPost = false;
      }
      if (patch.extras) {
        errs.push(...validateExtras(patch.extras, next.sendMode));
        next.extras = cloneDeep(patch.extras);
      }
    }
    if (patch.enabled !== undefined && patch.enabled !== a.enabled) {
      if (this.db.settings.dmPaused) errs.push("DM 발송을 일시 중지해 둔 동안에는 스위치를 바꿀 수 없어요");
      next.enabled = patch.enabled;
    }
    errs.push(...findConflicts(next, this.db.automations));
    if (errs.length) throw bad([...new Set(errs)]);

    // DM 코드: 끄면 그 코드는 다시 쓸 수 없어요 → 다시 켜면 새 코드
    if (a.extras.codeReply && !next.extras.codeReply) {
      this.db.retiredCodes.push(a.code);
      next.codeRetired = true;
    }
    if (!a.extras.codeReply && next.extras.codeReply && (a.codeRetired || next.codeRetired)) {
      next.code = this.newCode();
      next.codeRetired = false;
    }
    next.updatedAt = this.now();
    Object.assign(a, next);
    this.engine.reschedule(a);
    this.store.changed();
    return a;
  }

  /** 일괄 발송 멈추기 — 아직 안 보낸 댓글은 보내지 않고, 자동화는 꺼진 즉시 발송으로 남아요 */
  stopBatch(id: string): Automation {
    const a = this.getAutomation(id);
    if (a.sendMode !== "batch" || !a.batch || a.batch.finishedAt) throw new HttpError(400, "보내는 중인 일괄 발송이 아니에요");
    this.engine.cancelQueued(id);
    const now = this.now();
    a.batch = { ...a.batch, fetching: false, finishedAt: now, stopped: true };
    a.sendMode = "immediate";
    a.enabled = false;
    a.updatedAt = now;
    this.store.changed();
    return a;
  }

  deleteAutomation(id: string): void {
    const a = this.getAutomation(id);
    if (a.sendMode === "batch" && a.batch && !a.batch.finishedAt)
      throw new HttpError(409, "일괄 발송은 보내는 동안 삭제할 수 없어요");
    this.engine.cancelQueued(id);
    if (a.extras.codeReply) this.db.retiredCodes.push(a.code);
    this.db.automations = this.db.automations.filter((x) => x.id !== id);
    this.store.changed();
  }

  /** 게시물에 이미 걸린 키워드 (키워드 입력 칩에서 바로 안내) */
  keywordsOnPost(postId: string | null, excludeId?: string): string[] {
    return this.db.automations
      .filter((a) => a.id !== excludeId && (postId ? a.postId === postId : a.nextPost && !a.postId))
      .flatMap((a) => (a.trigger.type === "keyword" ? a.trigger.keywords : []));
  }

  /* ───────────── 템플릿 ───────────── */

  listTemplates(): { mine: Template[]; builtin: Template[] } {
    return { mine: this.db.templates, builtin: BUILTIN_TEMPLATES };
  }

  private validateTemplate(t: Pick<Template, "name" | "dm" | "extras">): string[] {
    const errs: string[] = [];
    if (!t.name.trim()) errs.push("템플릿 이름을 넣어 주세요");
    if (glen(t.name) > LIMITS.templateName) errs.push(`템플릿 이름은 ${LIMITS.templateName}자까지예요`);
    // 템플릿은 링크 없이 저장할 수도 있게 문구만 확인
    if (t.dm.main.format === "text" && !t.dm.main.text.trim()) errs.push("DM 문구를 넣어 주세요");
    if (glen(t.dm.main.text) > LIMITS.dmText) errs.push(`DM 문구는 ${LIMITS.dmText}자까지 쓸 수 있어요`);
    if (t.dm.main.buttons.length > LIMITS.buttonsPerMessage) errs.push(`버튼은 ${LIMITS.buttonsPerMessage}개까지예요`);
    if (t.dm.main.buttons.some((b) => glen(b.title) > LIMITS.buttonTitle)) errs.push(`버튼 이름은 ${LIMITS.buttonTitle}자까지예요`);
    if (t.dm.main.buttons.some((b) => b.url.trim() && !isValidUrl(normalizeUrl(b.url)))) errs.push("버튼 링크가 올바르지 않아요");
    return errs;
  }

  createTemplate(input: Pick<Template, "name" | "dm" | "extras"> & { keywordIdeas?: string[] }): Template {
    if (this.db.templates.length >= LIMITS.templates) throw new HttpError(400, `템플릿은 ${LIMITS.templates}개까지 저장할 수 있어요`);
    input = { ...input, extras: this.sanitizeExtras(input.extras) };
    const errs = this.validateTemplate(input);
    if (errs.length) throw bad(errs);
    const now = this.now();
    const t: Template = {
      id: uid("tpl"),
      name: input.name.trim(),
      keywordIdeas: input.keywordIdeas ?? [],
      dm: this.sanitizeDM(input.dm),
      extras: cloneDeep(input.extras),
      createdAt: now,
      updatedAt: now,
      usedCount: 0,
    };
    this.db.templates.unshift(t);
    this.store.changed();
    return t;
  }

  updateTemplate(id: string, input: Pick<Template, "name" | "dm" | "extras">): Template {
    const t = this.db.templates.find((x) => x.id === id);
    if (!t) throw new HttpError(404, "템플릿을 찾을 수 없어요");
    input = { ...input, extras: this.sanitizeExtras(input.extras) };
    const errs = this.validateTemplate(input);
    if (errs.length) throw bad(errs);
    // 템플릿을 고쳐도 이미 만든 자동화는 바뀌지 않아요
    t.name = input.name.trim();
    t.dm = this.sanitizeDM(input.dm);
    t.extras = cloneDeep(input.extras);
    t.updatedAt = this.now();
    this.store.changed();
    return t;
  }

  deleteTemplate(id: string): void {
    this.db.templates = this.db.templates.filter((t) => t.id !== id);
    this.store.changed();
  }

  /** 가장 많이 보낸 DM으로 첫 템플릿 제안 */
  templateSuggestion(): { dm: DMContent; extras: Extras; sent: number } | null {
    let best: { a: Automation; sent: number } | null = null;
    for (const a of this.db.automations) {
      const sent = this.db.deliveries.filter((d) => d.automationId === a.id && d.status === "sent").length + archivedStats(this.db, a.id).sent;
      if (!best || sent > best.sent) best = { a, sent };
    }
    return best ? { dm: cloneDeep(best.a.dm), extras: cloneDeep(best.a.extras), sent: best.sent } : null;
  }

  /* ───────────── 답글 모음 ───────────── */

  upsertReplySet(input: { id?: string; name: string; replies: string[] }): ReplySet {
    const replies = (Array.isArray(input.replies) ? input.replies : []).map((r) => replyKey(String(r ?? ""))).filter(Boolean);
    const errs: string[] = [];
    if (!String(input.name ?? "").trim()) errs.push("답글 모음 이름을 넣어 주세요");
    if (glen(String(input.name ?? "")) > LIMITS.replySetName) errs.push(`이름은 ${LIMITS.replySetName}자까지예요`);
    errs.push(...validateReplyList(replies));
    if (errs.length) throw bad(errs);
    if (input.id) {
      const r = this.db.replySets.find((x) => x.id === input.id);
      if (!r) throw new HttpError(404, "답글 모음을 찾을 수 없어요");
      r.name = input.name.trim();
      r.replies = replies;
      this.store.changed();
      return r;
    }
    const r: ReplySet = { id: uid("rs"), name: input.name.trim(), replies, createdAt: this.now() };
    this.db.replySets.unshift(r);
    this.store.changed();
    return r;
  }

  deleteReplySet(id: string): void {
    this.db.replySets = this.db.replySets.filter((r) => r.id !== id);
    this.store.changed();
  }

  /* ───────────── 내 링크 ───────────── */

  upsertLink(input: { id?: string; title: string; url: string }): LinkItem {
    const url = normalizeUrl(input.url);
    const errs: string[] = [];
    if (!input.title.trim()) errs.push("링크 이름을 넣어 주세요");
    if (glen(input.title) > LIMITS.linkTitle) errs.push(`링크 이름은 ${LIMITS.linkTitle}자까지예요`);
    if (!isValidUrl(url)) errs.push("올바른 링크 주소를 넣어 주세요");
    if (errs.length) throw bad(errs);
    if (input.id) {
      const l = this.db.links.find((x) => x.id === input.id);
      if (!l) throw new HttpError(404, "링크를 찾을 수 없어요");
      l.title = input.title.trim();
      l.url = url;
      this.store.changed();
      return l;
    }
    const l: LinkItem = { id: uid("lnk"), title: input.title.trim(), url, createdAt: this.now() };
    this.db.links.unshift(l);
    this.store.changed();
    return l;
  }

  deleteLink(id: string): void {
    this.db.links = this.db.links.filter((l) => l.id !== id);
    this.store.changed();
  }

  /* ───────────── 메시지 자동 응답 ───────────── */

  listRules(): MessageRuleView[] {
    return this.db.messageRules.map((r) => {
      const key = `mr:${r.id}`;
      const old = archivedStats(this.db, key);
      return {
        ...r,
        stats: {
          sent: this.db.deliveries.filter((d) => d.automationId === key && d.status === "sent").length + old.sent,
          clicks: this.db.clicks.filter((c) => c.automationId === key).length + old.clicks,
        },
      };
    });
  }

  upsertRule(input: Partial<MessageRule> & { id?: string }): MessageRule {
    const types: MessageRuleType[] = ["keyword", "storyReply", "storyMention", "iceBreaker"];
    const prev = input.id ? this.db.messageRules.find((r) => r.id === input.id) : undefined;
    if (input.id && !prev) throw new HttpError(404, "자동 응답을 찾을 수 없어요");
    const type = (prev?.type ?? input.type) as MessageRuleType;
    if (!types.includes(type)) throw new HttpError(400, "자동 응답 종류를 골라 주세요");
    const enabled = typeof input.enabled === "boolean" ? input.enabled : (prev?.enabled ?? true);
    const keywords = (Array.isArray(input.keywords) ? input.keywords : (prev?.keywords ?? []))
      .map((k) => String(k ?? "").trim())
      .filter(Boolean);
    const question = String(input.question ?? prev?.question ?? "").trim();
    const text = String(input.text ?? prev?.text ?? "");
    const rawButtons: unknown[] = Array.isArray(input.buttons) ? input.buttons : (prev?.buttons ?? []);
    const buttons: DMButton[] = rawButtons.slice(0, LIMITS.buttonsPerMessage + 1).map((x) => {
      const b = (x ?? {}) as Partial<DMButton>;
      return { id: String(b.id || uid("btn")), title: String(b.title ?? "").trim(), url: normalizeUrl(String(b.url ?? "").trim()) };
    });

    const errs: string[] = [];
    if (type === "keyword" || (type === "storyReply" && keywords.length)) errs.push(...validateTrigger({ type: "keyword", keywords }));
    if (type === "iceBreaker") {
      if (!question) errs.push("질문을 넣어 주세요");
      if (glen(question) > LIMITS.iceBreakerQuestion) errs.push(`질문은 ${LIMITS.iceBreakerQuestion}자까지예요`);
      const others = this.db.messageRules.filter((r) => r.type === "iceBreaker" && r.enabled && r.id !== prev?.id);
      if (enabled && others.length >= LIMITS.iceBreakers) errs.push(`대화 시작 질문은 ${LIMITS.iceBreakers}개까지 켤 수 있어요`);
    }
    if (!text.trim()) errs.push("보낼 DM 문구를 넣어 주세요");
    errs.push(...validateMessage({ format: "text", text, buttons, cards: [] }, { allowCarousel: false, maxButtons: LIMITS.buttonsPerMessage, label: "" }));
    // 같은 키워드가 다른 자동 응답에도 있으면 어느 쪽이 답할지 헷갈려요
    if (enabled && keywords.length && (type === "keyword" || type === "storyReply")) {
      const mine = new Set(keywords.map(keywordKey));
      for (const r of this.db.messageRules)
        if (r.id !== prev?.id && r.enabled && r.type === type)
          for (const k of r.keywords) if (mine.has(keywordKey(k))) errs.push(`이미 다른 자동 응답에 있는 키워드예요: ${k}`);
    }
    if (type === "storyReply" && !keywords.length && enabled) {
      const catchAll = this.db.messageRules.find((r) => r.type === "storyReply" && r.enabled && !r.keywords.length && r.id !== prev?.id);
      if (catchAll) errs.push("키워드 없는(모든 답장) 스토리 답장 자동 응답은 하나만 켤 수 있어요");
    }
    if (errs.length) throw bad([...new Set(errs)]);

    const now = this.now();
    // 스토리 멘션 감사 DM은 하나만 둬요 (새로 만들면 기존 것을 바꿔요)
    const existingMention = type === "storyMention" && !prev ? this.db.messageRules.find((r) => r.type === "storyMention") : undefined;
    const base = prev ?? existingMention;
    const rule: MessageRule = {
      id: base?.id ?? uid("mr"),
      type,
      enabled,
      keywords: type === "keyword" || type === "storyReply" ? keywords : [],
      question: type === "iceBreaker" ? question : undefined,
      text,
      buttons,
      createdAt: base?.createdAt ?? now,
      updatedAt: now,
    };
    if (base) this.db.messageRules = this.db.messageRules.map((r) => (r.id === base.id ? rule : r));
    else this.db.messageRules.push(rule);
    this.store.changed();
    if (type === "iceBreaker" || prev?.type === "iceBreaker") void this.syncIceBreakers();
    return rule;
  }

  deleteRule(id: string): void {
    const r = this.db.messageRules.find((x) => x.id === id);
    if (!r) throw new HttpError(404, "자동 응답을 찾을 수 없어요");
    this.db.messageRules = this.db.messageRules.filter((x) => x.id !== id);
    this.store.changed();
    if (r.type === "iceBreaker") void this.syncIceBreakers();
  }

  /** 켜 둔 대화 시작 질문을 인스타그램에 반영해요 (결과는 설정에 남겨 화면에 보여 줘요) */
  async syncIceBreakers(): Promise<{ ok: boolean; error?: string }> {
    const items = this.db.messageRules
      .filter((r) => r.type === "iceBreaker" && r.enabled && r.question)
      .slice(0, LIMITS.iceBreakers)
      .map((r) => ({ question: r.question!, payload: `${ICE_BREAKER_PREFIX}${r.id}` }));
    const r = await this.gateway().setIceBreakers(items).catch((e: Error) => ({ ok: false as const, error: e.message, retryable: false }));
    this.db.settings.iceBreakerSync = { at: this.now(), ok: r.ok, error: r.ok ? undefined : r.error };
    this.store.changed();
    return r.ok ? { ok: true } : { ok: false, error: r.error };
  }

  /** 악성·스팸 댓글 자동 숨김 설정 */
  setModeration(input: { enabled?: unknown; keywords?: unknown }): void {
    const m = this.db.settings.moderation;
    const keywords = Array.isArray(input.keywords) ? input.keywords.map((k) => String(k ?? "").trim()).filter(Boolean) : m.keywords;
    const errs = keywords.length ? validateTrigger({ type: "keyword", keywords }) : [];
    if (keywords.length > LIMITS.moderationKeywords) errs.push(`숨길 단어는 ${LIMITS.moderationKeywords}개까지 넣을 수 있어요`);
    const enabled = typeof input.enabled === "boolean" ? input.enabled : m.enabled;
    if (enabled && !keywords.length) errs.push("숨길 단어를 하나 이상 넣어 주세요");
    if (errs.length) throw bad(errs);
    this.db.settings.moderation = { enabled, keywords };
    this.store.changed();
  }

  /* ───────────── 댓글 추첨 ───────────── */

  /** 추첨 후보: 조건에 맞는 댓글을 단 사람 (한 사람은 한 번만, 내 댓글·답글 제외) */
  async drawCandidates(postId: string, trigger: Trigger): Promise<DrawWinner[]> {
    let comments = await this.gateway().fetchComments(postId, 0).catch(() => []);
    if (!comments.length) comments = this.db.comments.filter((c) => c.postId === postId);
    const acc = this.db.account;
    const byUser = new Map<string, DrawWinner>();
    for (const c of comments) {
      if (c.parentId) continue;
      if (acc && (c.userId === acc.igUserId || c.username === acc.username)) continue;
      if (!keywordHit(trigger, c.text)) continue;
      if (!byUser.has(c.userId))
        byUser.set(c.userId, { userId: c.userId, username: c.username, commentId: c.id, commentText: c.text });
    }
    return [...byUser.values()];
  }

  async draw(input: { postId: string; trigger: Trigger; winnerCount: number; redrawId?: string }): Promise<Draw> {
    const errs = validateTrigger(input.trigger);
    if (errs.length) throw bad(errs);
    const post = this.db.posts.find((p) => p.id === input.postId);
    if (!post) throw new HttpError(400, "게시물을 골라 주세요");
    const candidates = await this.drawCandidates(input.postId, input.trigger);
    if (!candidates.length) throw new HttpError(400, "조건에 맞는 댓글이 없어요");
    const n = Math.max(1, Math.min(input.winnerCount, candidates.length));
    // Fisher–Yates
    for (let i = candidates.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
    }
    const winners = candidates.slice(0, n);
    if (input.redrawId) {
      const d = this.db.draws.find((x) => x.id === input.redrawId);
      if (!d) throw new HttpError(404, "추첨 기록을 찾을 수 없어요");
      Object.assign(d, {
        trigger: input.trigger,
        winnerCount: n,
        candidateCount: candidates.length,
        winners,
        redrawnAt: this.now(),
      });
      this.store.changed();
      return d;
    }
    const d: Draw = {
      id: uid("draw"),
      postId: input.postId,
      trigger: cloneDeep(input.trigger),
      winnerCount: n,
      candidateCount: candidates.length,
      winners,
      createdAt: this.now(),
    };
    this.db.draws.unshift(d);
    this.store.changed();
    return d;
  }
}
