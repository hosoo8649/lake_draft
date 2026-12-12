import { uid } from "../../shared/factory";
import { DAY, HOUR, LIMITS, MESSAGING_WINDOW_MS, MINUTE, SAFETY_DEFAULTS, isCodeFormat, isOptOut, normalizeCode } from "../../shared/limits";
import { replyPool } from "../../shared/presets";
import type { Automation, Broadcast, Comment, Contact, DeliveryKind, DeliveryLog, DeliveryOrigin, MessageRule } from "../../shared/types";
import { findConflicts, keywordHit } from "../../shared/validation";
import type { Gateway, OutgoingMessage, SendResult } from "../instagram/gateway";
import { archivedFans, archivedLink, archivedMain, archivedReached } from "../retention";
import type { QueueItem, Store } from "../store";
import {
  FOLLOW_CHECK_PREFIX,
  buildFirstMessage,
  buildFollowerMessage,
  buildMessage,
  buildNonFollowerMessage,
  findButton,
  makeLinkBuilder,
} from "./messages";

const MAX_ATTEMPTS = 5;
/** 같은 사건으로 신호가 여러 번 세지지 않게 — 이 간격 안의 신호는 하나로 쳐요 */
const RISK_DEDUPE_MS = 10 * 60_000;
/** 이보다 오래 밀린 답글은 달지 않아요 (며칠 지난 댓글에 갑자기 답글이 달리지 않도록) */
const REPLY_MAX_AGE = 6 * HOUR;
/** 비팔로워가 확인 버튼을 연달아 눌러도 이 간격 안에는 한 번만 답해요 */
const RECHECK_COOLDOWN = 30_000;
/** 팔로우 여부를 확인하지 못했을 때 다시 시도하는 횟수·간격 */
const FOLLOW_CHECK_RETRIES = 5;
const FOLLOW_CHECK_DELAY = 60_000;
/** 인스타그램이 발송을 막으면 DM을 모두 쉬는 시간 — 15분부터 막힐 때마다 두 배, 최대 1시간 */
const HOLD_MIN = 15 * MINUTE;
const HOLD_MAX = HOUR;
/** 같은 버튼을 다시 눌러도 이 간격 안에는 클릭을 한 번만 세요 (링크 연타로 기록이 불어나지 않게) */
const CLICK_DEDUPE_MS = HOUR;
/** 메시지 자동 응답: 같은 팬에게 같은 답장은 이 간격에 한 번 (대화가 핑퐁처럼 반복되지 않게) — 대화 시작 질문은 다시 누르면 다시 답해요 */
const RULE_COOLDOWN_MS = 24 * HOUR;
const ICE_BREAKER_COOLDOWN_MS = MINUTE;
/** 대화 시작 질문 버튼의 payload 앞부분 */
export const ICE_BREAKER_PREFIX = "IB|";

export interface EngineOptions {
  now?: () => number;
  /** 클릭 추적 링크 기본 주소 (데모는 빈 문자열 = 상대 경로) */
  trackingBase: () => { base: string; track: boolean };
  /** 올린 이미지(/uploads/...)를 바깥에서 볼 수 있는 주소로 바꿀 때 쓰는 기본 주소 */
  assetBase?: () => string;
  /** 제한 신호·연결 끊김을 바깥(메일)으로 알릴 때 */
  onAlert?: (a: EngineAlert) => void;
}

/** 운영자에게 알려야 하는 일 */
export type EngineAlert =
  | { type: "risk"; level: number; reason: string; autoPaused: boolean }
  | { type: "reauth" };

/** 보낸 메시지의 버튼 id → 링크 */
function collectLinks(a: Automation, kind: DeliveryKind): Record<string, string> {
  const m = kind === "nonFollower" ? a.dm.followGate.nonFollower : a.dm.main;
  if (kind === "gate" || kind === "reply") return {};
  const out: Record<string, string> = {};
  for (const b of [...m.buttons, ...m.cards.flatMap((c) => c.buttons)]) if (b.url) out[b.id] = b.url;
  return out;
}

/**
 * 자동 DM 엔진
 * - 댓글/공유/코드/버튼(postback)/읽음 이벤트를 받아 발송 대기열에 넣고
 * - 시간당 한도에 맞춰 순차적으로 보내요
 */
export class Engine {
  private ticking = false;
  private now: () => number;

  constructor(
    private store: Store,
    private gateway: () => Gateway,
    private opts: EngineOptions,
  ) {
    this.now = opts.now ?? Date.now;
  }

  private get db() {
    return this.store.db;
  }

  /* ───────────── 조회 도우미 ───────────── */

  private isOwn(userId: string, username: string): boolean {
    const acc = this.db.account;
    if (!acc) return false;
    return (!!acc.igUserId && userId === acc.igUserId) || (!!acc.username && username === acc.username);
  }

  /** 지금 새 댓글에 반응하는 자동화인지 */
  private acceptsNewComments(a: Automation): boolean {
    if (!a.enabled) return false;
    if (a.sendMode === "immediate") return true;
    if (a.sendMode === "scheduled") {
      if (!a.schedule) return false;
      if (!a.schedule.firedAt) return true; // 예약 시각까지 모아 둬요
      return a.schedule.continueAfter;
    }
    return false; // 일괄 발송 중에는 새 댓글을 받지 않고, 끝나면 즉시 발송으로 바뀌어요
  }

  /** 공유·코드에 반응할 수 있는지 (예약은 발송 이후에만) */
  private acceptsDirectTriggers(a: Automation): boolean {
    if (!a.enabled) return false;
    if (a.sendMode === "scheduled") return !!a.schedule?.firedAt && a.schedule.continueAfter;
    if (a.sendMode === "batch") return false;
    return true;
  }

  /** 한 댓글에는 자동화 하나만: 키워드 자동화 우선, 없으면 모든 댓글 자동화 */
  pickAutomation(postId: string, text: string): Automation | null {
    const candidates = this.db.automations.filter((a) => a.postId === postId && this.acceptsNewComments(a));
    const keyword = candidates.find((a) => a.trigger.type === "keyword" && keywordHit(a.trigger, text));
    if (keyword) return keyword;
    return candidates.find((a) => a.trigger.type === "all") ?? null;
  }

  /** 이 자동화로 이미 DM을 받았거나 받을 예정인 사람인지 */
  alreadyReached(automationId: string, userId: string): boolean {
    if (archivedReached(this.db, automationId, userId)) return true;
    return this.db.deliveries.some(
      (d) =>
        d.automationId === automationId &&
        d.userId === userId &&
        d.kind !== "reply" &&
        (d.status === "sent" || d.status === "queued" || d.status === "retrying"),
    );
  }

  /* ───────────── 다음 게시물 자동화 연결 ───────────── */

  private async bindNextPost(postId: string): Promise<void> {
    const pending = this.db.automations.filter((a) => a.nextPost && !a.postId);
    if (!pending.length) return;
    let post = this.db.posts.find((p) => p.id === postId);
    if (!post) {
      const fetched = (await this.gateway().fetchPost(postId)) ?? undefined;
      // 불러오는 동안 같은 게시물의 다른 댓글이 먼저 넣었을 수 있어요
      post = this.db.posts.find((p) => p.id === postId) ?? fetched;
      if (fetched && post === fetched) this.db.posts.unshift(fetched);
    }
    if (!post) return;
    // 불러오는 동안 다른 게시물에 먼저 연결된 자동화는 건너뛰어요
    for (const a of pending.filter((x) => x.nextPost && !x.postId)) {
      // 자동화를 만든 뒤에 올라온 게시물에 첫 댓글이 달리면 연결
      if (post.timestamp < a.createdAt - 60_000) continue;
      // 그 게시물에 이미 자동화가 있으면 게시물 규칙(모든 댓글 1개·키워드 중복·발송 방식 1개)을 지켜야 연결해요
      const conflicts = findConflicts({ ...a, postId, nextPost: false }, this.db.automations);
      if (conflicts.length) continue;
      a.postId = postId;
      a.boundAt = this.now();
      a.updatedAt = this.now();
    }
  }

  /* ───────────── 이벤트 처리 ───────────── */

  /** 새 댓글 (웹훅 또는 시뮬레이터) */
  async handleComment(c: Comment): Promise<{ automationId?: string; skipped?: string }> {
    if (this.db.comments.some((x) => x.id === c.id)) return { skipped: "duplicate" };
    this.db.comments.push(c);
    const post = this.db.posts.find((p) => p.id === c.postId);
    if (post) post.commentsCount += 1;
    this.store.changed();

    // 악성·스팸 단어가 들어간 댓글은 숨기고 DM도 보내지 않아요 (답글 포함, 내 댓글은 빼고)
    if (!this.isOwn(c.userId, c.username)) {
      const bad = this.moderationHit(c.text);
      if (bad) {
        await this.hideComment(c, bad);
        return { skipped: "hidden" };
      }
    }
    if (c.parentId) return { skipped: "reply-comment" };
    if (this.isOwn(c.userId, c.username)) return { skipped: "own-comment" };
    if (post?.restricted) return { skipped: "restricted-post" };

    await this.bindNextPost(c.postId);
    const a = this.pickAutomation(c.postId, c.text);
    if (!a) {
      // 조건은 맞는데 꺼 둔 자동화만 있으면 "꺼져 있어요"라고 알려 줘요
      const off = this.db.automations.find(
        (x) => x.postId === c.postId && !x.enabled && (x.trigger.type === "all" || keywordHit(x.trigger, c.text)),
      );
      return off ? { automationId: off.id, skipped: "off" } : { skipped: "no-match" };
    }
    if (this.db.settings.dmPaused) return { automationId: a.id, skipped: "paused" };
    // 같은 사람에게는 한 번만 (이미 DM을 받았거나 보낼 예정이면 건너뛰어요)
    if (this.alreadyReached(a.id, c.userId)) return { automationId: a.id, skipped: "already-sent" };

    const scheduledHold = a.sendMode === "scheduled" && a.schedule && !a.schedule.firedAt;
    const notBefore = scheduledHold ? a.schedule!.at : this.now();
    this.enqueue(a, {
      kind: a.dm.followGate.enabled ? "gate" : "main",
      origin: scheduledHold ? "scheduled" : "comment",
      commentId: c.id,
      userId: c.userId,
      username: c.username,
      notBefore,
    });
    // 댓글 답글은 DM이 실제로 나간 뒤에 달아요 (sendItem → queueReply)
    this.store.changed();
    return { automationId: a.id };
  }

  private moderationHit(text: string): string | null {
    const m = this.db.settings.moderation;
    if (!m?.enabled || !m.keywords.length) return null;
    return keywordHit({ type: "keyword", keywords: m.keywords }, text);
  }

  private async hideComment(c: Comment, keyword: string): Promise<void> {
    const r = await this.gateway().hideComment(c.id);
    if (!r.ok && r.authError) this.markNeedsReauth();
    this.db.hiddenComments = [
      { id: c.id, postId: c.postId, username: c.username, text: c.text, keyword, at: this.now(), error: r.ok ? undefined : r.error },
      ...this.db.hiddenComments,
    ].slice(0, 50);
    this.store.changed();
  }

  /** 팔로우 확인 버튼 (postback) */
  /** 웹훅이 같은 이벤트를 다시 보내도 한 번만 처리해요 (메시지 id 기준) */
  private seenEvents = new Map<string, number>();
  private firstTime(eventId?: string): boolean {
    if (!eventId) return true;
    const now = this.now();
    if (this.seenEvents.has(eventId)) return false;
    this.seenEvents.set(eventId, now);
    if (this.seenEvents.size > 5000) {
      for (const [k, t] of this.seenEvents) if (now - t > DAY) this.seenEvents.delete(k);
    }
    return true;
  }

  private hasDelivery(automationId: string, userId: string, kind: DeliveryKind, statuses: DeliveryLog["status"][], since = 0) {
    return this.db.deliveries.some(
      (d) => d.automationId === automationId && d.userId === userId && d.kind === kind && statuses.includes(d.status) && d.createdAt >= since,
    );
  }

  /** 본 DM을 이미 받았거나 보낼 예정인지 (정리된 기록까지) */
  private gotMain(automationId: string, userId: string): boolean {
    return archivedMain(this.db, automationId, userId) || this.hasDelivery(automationId, userId, "main", ["sent", "queued", "retrying"]);
  }

  /** 지금 팔로우 여부를 확인하고 있는 (자동화|사람) */
  private checking = new Set<string>();

  /** 팔로우 확인 버튼 (postback) */
  async handlePostback(
    userId: string,
    username: string,
    payload: string,
    eventId?: string,
  ): Promise<{ follower?: boolean; skipped?: string }> {
    if (!this.firstTime(eventId)) return { skipped: "duplicate" };
    // 팬이 버튼을 눌렀어요 → 24시간 동안 메시지를 보낼 수 있어요
    this.touchContact(userId, username, "postback");
    if (payload.startsWith(ICE_BREAKER_PREFIX)) {
      const rule = this.db.messageRules.find((r) => r.id === payload.slice(ICE_BREAKER_PREFIX.length) && r.type === "iceBreaker" && r.enabled);
      if (!rule) return { skipped: "rule-off" };
      const r = this.respondRule(rule, userId, username, "iceBreaker");
      if (!r.skipped) await this.tick();
      return { skipped: r.skipped };
    }
    if (!payload.startsWith(FOLLOW_CHECK_PREFIX)) return { skipped: "unknown-payload" };
    const a = this.db.automations.find((x) => x.id === payload.slice(FOLLOW_CHECK_PREFIX.length));
    if (!a) return { skipped: "automation-deleted" };
    if (this.db.settings.dmPaused) return { skipped: "paused" };
    // 이미 본 DM을 받았거나 보낼 예정이면 다시 보내지 않아요
    if (this.gotMain(a.id, userId)) return { follower: true, skipped: "already-sent" };
    if (this.db.pendingChecks.some((p) => p.automationId === a.id && p.userId === userId)) return { skipped: "checking" };
    // 버튼을 빠르게 두 번 눌러도 확인은 한 번만 (확인하는 동안 들어온 요청은 건너뛰어요)
    const key = `${a.id}|${userId}`;
    if (this.checking.has(key)) return { skipped: "checking" };
    // 연결이 끊긴 동안에는 확인하지 않고 기다렸다가, 다시 연동하면 확인해요 (시도 횟수도 세지 않아요)
    if (this.reauthPending()) {
      this.db.pendingChecks.push({ automationId: a.id, userId, username, attempts: 0, notBefore: this.now() });
      this.store.changed();
      return { skipped: "checking" };
    }
    this.checking.add(key);
    let follower: boolean | null;
    try {
      follower = await this.gateway().isFollower(userId);
    } finally {
      this.checking.delete(key);
    }
    if (this.gotMain(a.id, userId)) return { follower: true, skipped: "already-sent" };
    if (follower === null) {
      // 인스타그램 오류로 확인하지 못했어요 → 잠시 뒤 다시 확인 (비팔로워로 넘겨짚지 않아요)
      this.db.pendingChecks.push({ automationId: a.id, userId, username, attempts: 1, notBefore: this.now() + FOLLOW_CHECK_DELAY });
      this.store.changed();
      return { skipped: "checking" };
    }
    if (!follower && this.hasDelivery(a.id, userId, "nonFollower", ["sent", "queued", "retrying"], this.now() - RECHECK_COOLDOWN))
      return { follower: false, skipped: "cooldown" };
    this.enqueueFollowResult(a, userId, username, follower);
    await this.tick();
    return { follower };
  }

  private enqueueFollowResult(a: Automation, userId: string, username: string, follower: boolean): void {
    this.enqueue(a, {
      kind: follower ? "main" : "nonFollower",
      origin: "postback",
      userId,
      username,
      notBefore: this.now(),
      priority: true,
    });
    this.store.changed();
  }

  /** 팔로우 여부를 다시 확인 (tick마다) */
  private reauthPending(): boolean {
    const acc = this.db.account;
    return acc?.mode === "live" && !!acc.needsReauth;
  }

  private async retryFollowChecks(): Promise<void> {
    if (this.reauthPending()) return; // 다시 연동할 때까지 기다려요
    const due = this.db.pendingChecks.filter((p) => p.notBefore <= this.now());
    for (const p of due) {
      const a = this.db.automations.find((x) => x.id === p.automationId);
      const key = `${p.automationId}|${p.userId}`;
      if (a && this.checking.has(key)) continue;
      this.db.pendingChecks = this.db.pendingChecks.filter((x) => x !== p);
      if (!a) continue;
      this.checking.add(key);
      let follower: boolean | null;
      try {
        follower = await this.gateway().isFollower(p.userId);
      } finally {
        this.checking.delete(key);
      }
      if (this.gotMain(a.id, p.userId)) continue;
      if (follower !== null) {
        this.enqueueFollowResult(a, p.userId, p.username, follower);
        continue;
      }
      if (p.attempts + 1 >= FOLLOW_CHECK_RETRIES) {
        this.db.deliveries.push({
          id: uid("dl"),
          automationId: a.id,
          postId: a.postId,
          userId: p.userId,
          username: p.username,
          kind: "main",
          origin: "postback",
          status: "failed",
          error: "팔로우 여부를 확인하지 못했어요 (인스타그램 오류). 팬이 버튼을 다시 누르면 다시 확인해요",
          createdAt: this.now(),
        });
      } else {
        this.db.pendingChecks.push({ ...p, attempts: p.attempts + 1, notBefore: this.now() + FOLLOW_CHECK_DELAY * (p.attempts + 1) });
      }
      this.store.changed();
    }
  }

  /** 팬이 보낸 DM — 게시물 공유 또는 4자리 코드 */
  async handleMessage(
    userId: string,
    username: string,
    msg: { text?: string; sharedPostId?: string; sharedUrl?: string; storyMention?: boolean; storyReply?: boolean },
    eventId?: string,
  ): Promise<{ automationId?: string; ruleId?: string; skipped?: string }> {
    if (this.isOwn(userId, username)) return { skipped: "own" };
    if (!this.firstTime(eventId)) return { skipped: "duplicate" };
    // "그만"·"수신거부" 같은 요청은 바로 받아들여요 (단체 DM 대상에서 빼고 보낼 예정이던 단체 DM도 취소)
    if (isOptOut(msg.text ?? "")) {
      this.optOut(userId);
      return { skipped: "opt-out" };
    }
    // 팬이 먼저 DM을 보냈어요 → 24시간 동안 이 팬에게 메시지를 보낼 수 있어요 (단체 DM 대상)
    this.touchContact(
      userId,
      username,
      msg.storyMention
        ? "storyMention"
        : msg.storyReply
          ? "storyReply"
          : msg.sharedPostId || msg.sharedUrl
            ? "share"
            : isCodeFormat(msg.text?.trim() ?? "")
              ? "code"
              : "message",
    );
    // 팬이 자기 스토리에서 나를 멘션했어요 → 감사 DM
    if (msg.storyMention) {
      const rule = this.db.messageRules.find((r) => r.type === "storyMention" && r.enabled);
      return rule ? this.respondRule(rule, userId, username, "storyMention") : { skipped: "no-match" };
    }
    let a: Automation | undefined;
    let origin: DeliveryOrigin = "code";
    if (msg.sharedPostId || msg.sharedUrl) {
      const norm = (u: string) => u.split(/[?#]/)[0].replace(/\/+$/, "").replace(/^https?:\/\/(www\.)?/, "");
      const postId =
        msg.sharedPostId ?? this.db.posts.find((p) => p.permalink && msg.sharedUrl && norm(msg.sharedUrl) === norm(p.permalink))?.id;
      if (postId) {
        a = this.db.automations.find(
          (x) => x.postId === postId && x.extras.shareReply && this.acceptsDirectTriggers(x),
        );
        origin = "share";
      }
    }
    const text = msg.text?.trim() ?? "";
    if (!a && isCodeFormat(text)) {
      const code = normalizeCode(text);
      a = this.db.automations.find(
        (x) => x.extras.codeReply && !x.codeRetired && normalizeCode(x.code) === code && this.acceptsDirectTriggers(x),
      );
      origin = "code";
    }
    if (!a) {
      // 자동화(공유·코드)에 걸리지 않은 메시지는 메시지 자동 응답으로 — 스토리 답장 규칙이 먼저, 없으면 DM 키워드
      const rule = this.matchRule(text, !!msg.storyReply);
      return rule ? this.respondRule(rule, userId, username, msg.storyReply ? "storyReply" : "message") : { skipped: "no-match" };
    }
    if (this.db.settings.dmPaused) return { automationId: a.id, skipped: "paused" };
    this.enqueue(a, {
      kind: a.dm.followGate.enabled ? "gate" : "main",
      origin,
      userId,
      username,
      notBefore: this.now(),
      priority: true,
    });
    this.store.changed();
    return { automationId: a.id };
  }

  /** 메시지에 맞는 자동 응답 — 키워드가 맞는 규칙이 '모든 답장' 규칙보다 먼저 */
  matchRule(text: string, storyReply: boolean): MessageRule | null {
    const on = this.db.messageRules.filter((r) => r.enabled);
    const hit = (r: MessageRule) => r.keywords.length > 0 && !!keywordHit({ type: "keyword", keywords: r.keywords }, text);
    if (storyReply) {
      const story = on.filter((r) => r.type === "storyReply");
      const m = story.find(hit) ?? story.find((r) => r.keywords.length === 0);
      if (m) return m;
    }
    return on.find((r) => r.type === "keyword" && hit(r)) ?? null;
  }

  /** 자동 응답을 대기열에 넣어요 (같은 팬에게 같은 답장은 24시간에 한 번) */
  private respondRule(rule: MessageRule, userId: string, username: string, origin: DeliveryOrigin): { ruleId: string; skipped?: string } {
    if (this.db.settings.dmPaused) return { ruleId: rule.id, skipped: "paused" };
    const key = `mr:${rule.id}`;
    const since = this.now() - (rule.type === "iceBreaker" ? ICE_BREAKER_COOLDOWN_MS : RULE_COOLDOWN_MS);
    if (this.hasDelivery(key, userId, "rule", ["sent", "queued", "retrying"], since)) return { ruleId: rule.id, skipped: "already-sent" };
    const log: DeliveryLog = {
      id: uid("dl"),
      automationId: key,
      postId: null,
      userId,
      username,
      kind: "rule",
      origin,
      status: "queued",
      createdAt: this.now(),
    };
    this.db.deliveries.push(log);
    this.pushPriority({
      id: uid("q"),
      automationId: key,
      deliveryId: log.id,
      kind: "rule",
      origin,
      postId: null,
      userId,
      username,
      notBefore: 0,
      attempts: 0,
      createdAt: this.now(),
    });
    this.store.changed();
    return { ruleId: rule.id };
  }

  /** 읽음 처리 (messaging_seen) — 그 사용자에게 보낸 DM을 읽음으로 */
  handleRead(userId: string, at = this.now()): void {
    let n = 0;
    for (const d of this.db.deliveries) {
      if (d.userId === userId && d.kind !== "reply" && d.status === "sent" && !d.readAt && (d.sentAt ?? 0) <= at) {
        d.readAt = at;
        n++;
      }
    }
    if (n) this.store.changed();
  }

  /** 버튼 클릭 기록 후 원래 링크 반환 */
  private clickSeen = new Map<string, number>();
  /** 같은 DM의 같은 버튼을 1시간 안에 다시 누르면 링크는 열되 클릭은 다시 세지 않아요 */
  private freshClick(deliveryId: string, buttonId: string): boolean {
    const now = this.now();
    const key = `${deliveryId}|${buttonId}`;
    const last = this.clickSeen.get(key);
    if (last !== undefined && now - last < CLICK_DEDUPE_MS) return false;
    if (this.clickSeen.size >= 50_000) for (const [k, t] of this.clickSeen) if (now - t >= CLICK_DEDUPE_MS) this.clickSeen.delete(k);
    if (this.clickSeen.size >= 50_000) this.clickSeen.clear();
    this.clickSeen.set(key, now);
    return true;
  }

  recordClick(deliveryId: string, buttonId: string): string | null {
    const d = this.db.deliveries.find((x) => x.id === deliveryId);
    if (!d) {
      // 보관 기간이 지나 정리한 DM — 누가 눌렀는지는 모르고 클릭 수만 세요
      const old = archivedLink(this.db, deliveryId, buttonId);
      if (!old?.url) return null;
      if (!this.freshClick(deliveryId, buttonId)) return old.url;
      this.db.clicks.push({ id: uid("clk"), automationId: old.automationId, buttonId, url: old.url, createdAt: this.now() });
      this.store.changed();
      return old.url;
    }
    // 보낼 때 기록해 둔 링크가 우선 (자동화를 지우거나 고쳐도 동작)
    const a = this.db.automations.find((x) => x.id === d.automationId);
    const url = d.links?.[buttonId] ?? (a ? findButton(a, buttonId)?.url : undefined);
    if (!url) return null;
    if (!this.freshClick(deliveryId, buttonId)) return url;
    this.db.clicks.push({
      id: uid("clk"),
      automationId: d.automationId,
      deliveryId,
      buttonId,
      url,
      userId: d.userId,
      createdAt: this.now(),
    });
    if (!d.readAt) d.readAt = this.now();
    this.store.changed();
    return url;
  }

  /* ───────────── 일괄 발송 ───────────── */

  /** 최근 7일 댓글 중 아직 DM을 받지 않은 댓글에 한 번에 보내요 */
  async startBatch(a: Automation): Promise<number> {
    if (!a.postId) return 0;
    const since = this.now() - LIMITS.batchLookbackDays * DAY;
    let comments: Comment[];
    try {
      comments = await this.gateway().fetchComments(a.postId, since);
    } catch {
      comments = this.db.comments.filter((c) => c.postId === a.postId && c.createdAt >= since);
    }
    // 댓글을 불러오는 동안 멈췄으면 보내지 않아요
    if (a.batch?.stopped) return 0;
    // 웹훅으로 이미 받은 댓글과 합쳐요
    for (const c of comments) if (!this.db.comments.some((x) => x.id === c.id)) this.db.comments.push(c);
    const reached = this.db.deliveries.filter(
      (d) =>
        d.postId === a.postId &&
        d.kind !== "reply" &&
        (d.status === "sent" || d.status === "queued" || d.status === "retrying"),
    );
    // 이미 DM을 받은(또는 받을) 댓글과 사람은 빼요 — 취소·실패한 발송은 받은 걸로 치지 않아요
    const already = new Set(reached.filter((d) => d.commentId).map((d) => d.commentId!));
    const seenUsers = new Set<string>(reached.map((d) => d.userId));
    for (const x of this.db.automations) if (x.postId === a.postId) for (const u of archivedFans(this.db, x.id)) seenUsers.add(u);
    const targets = [...comments]
      .sort((x, y) => x.createdAt - y.createdAt)
      .filter((c) => {
        if (c.parentId || this.isOwn(c.userId, c.username) || already.has(c.id)) return false;
        if (!keywordHit(a.trigger, c.text)) return false;
        // 같은 게시물의 다른 키워드 자동화가 맡을 댓글은 제외
        if (this.pickBatchOwner(a, c.text) !== a.id) return false;
        // 같은 사람에게는 한 번만
        if (seenUsers.has(c.userId) || this.alreadyReached(a.id, c.userId)) return false;
        seenUsers.add(c.userId);
        return true;
      });
    for (const c of targets) {
      this.enqueue(a, {
        kind: a.dm.followGate.enabled ? "gate" : "main",
        origin: "batch",
        commentId: c.id,
        userId: c.userId,
        username: c.username,
        notBefore: this.now(),
      });
    }
    // 다시 이어서 불러온 경우까지 포함해 이 자동화의 일괄 발송 전체 수
    const total = this.db.deliveries.filter((d) => d.automationId === a.id && d.origin === "batch").length;
    a.batch = { startedAt: a.batch?.startedAt ?? this.now(), total };
    this.store.changed();
    return targets.length;
  }

  private pickBatchOwner(a: Automation, text: string): string | null {
    if (a.trigger.type === "keyword") return a.id;
    const others = this.db.automations.filter(
      (x) => x.id !== a.id && x.postId === a.postId && x.trigger.type === "keyword" && keywordHit(x.trigger, text),
    );
    return others.length ? others[0].id : a.id;
  }

  /* ───────────── 대기열 ───────────── */

  /** 답글 고르기 — 같은 게시물에서 최근에 단 답글과 겹치지 않게 (자동화가 여러 개여도 게시물 기준) */
  private nextReply(a: Automation): string {
    const r = a.extras.commentReply;
    const pool = [...new Set(replyPool(r.tone, r.count, r.custom, { gated: a.dm.followGate.enabled }))];
    if (!pool.length) return "DM 보냈어요!";
    const key = a.postId ?? a.id;
    const recent = this.db.recentReplies[key] ?? [];
    const avoid = new Set(recent.slice(-Math.max(0, Math.min(3, pool.length - 1))));
    const candidates = pool.filter((t) => !avoid.has(t));
    const from = candidates.length ? candidates : pool;
    const text = from[Math.floor(Math.random() * from.length)];
    this.db.recentReplies[key] = [...recent, text].slice(-5);
    return text;
  }

  /** 댓글로 시작한 첫 DM(확인 DM 또는 본 DM)이 나간 뒤에 그 댓글에 답글을 달아요 */
  private queueReply(a: Automation, item: QueueItem): void {
    if (!item.commentId || item.origin !== "comment" || (item.kind !== "gate" && item.kind !== "main")) return;
    if (!a.extras.commentReply.enabled || a.sendMode !== "immediate" || this.db.settings.replyPaused) return;
    if (this.db.deliveries.some((d) => d.kind === "reply" && d.commentId === item.commentId)) return;
    this.enqueue(a, {
      kind: "reply",
      origin: "comment",
      commentId: item.commentId,
      userId: item.userId,
      username: item.username,
      notBefore: this.now(),
    });
  }

  /** 대기열에서 빼고 기록은 "건너뜀"으로 남겨요 */
  private skipItem(item: QueueItem, reason: string): void {
    this.db.queue = this.db.queue.filter((q) => q.id !== item.id);
    const log = this.db.deliveries.find((d) => d.id === item.deliveryId);
    if (log) {
      log.status = "skipped";
      log.error = reason;
    }
    this.store.changed();
  }

  /* ───────────── 팬 반응 기록 (24시간 규칙) ───────────── */

  private touchContact(userId: string, username: string, kind: Contact["lastInboundKind"]): void {
    const now = this.now();
    const c = this.db.contacts[userId];
    this.db.contacts[userId] = {
      userId,
      username: username || c?.username || "",
      lastInboundAt: now,
      lastInboundKind: kind,
      firstSeenAt: c?.firstSeenAt ?? now,
    };
    this.store.changed();
  }

  /** 수신 거부한 팬인지 */
  optedOut(userId: string): boolean {
    return Object.hasOwn(this.db.optOuts, userId);
  }

  private optOut(userId: string): void {
    this.db.optOuts[userId] = this.now();
    const ids = new Set(this.db.queue.filter((q) => q.kind === "broadcast" && q.userId === userId).map((q) => q.deliveryId));
    this.db.queue = this.db.queue.filter((q) => !ids.has(q.deliveryId));
    for (const d of this.db.deliveries)
      if (ids.has(d.id)) {
        d.status = "skipped";
        d.error = "팬이 수신 거부해서 보내지 않았어요";
      }
    this.store.changed();
  }

  /** 지금 메시지를 보낼 수 있는 팬 (마지막 반응 뒤 24시간 안) */
  inWindow(userId: string, at = this.now()): boolean {
    const c = this.db.contacts[userId];
    return !!c && at - c.lastInboundAt < MESSAGING_WINDOW_MS;
  }

  /* ───────────── 제한 신호 감지 (사전 경고) ───────────── */

  /** 최근 24시간 제한 신호 수 */
  riskLevel(): number {
    const since = this.now() - SAFETY_DEFAULTS.riskWindowMs;
    return this.db.settings.risk.signals.filter((x) => x.at >= since).length;
  }

  /**
   * 인스타그램 제한 신호를 받았어요.
   * 1~2번째: 답글 간격을 10분으로 늘려요 · 3번째: 답글을 자동으로 멈춰요 (DM은 계속 보내요)
   */
  registerRisk(reason: string, opts: { dedupe?: boolean } = {}): void {
    const risk = this.db.settings.risk;
    const now = this.now();
    const last = risk.signals.at(-1);
    // 한 번 막히면 같은 신호가 연달아 오므로 10분 안의 신호는 하나로 셉니다
    if (opts.dedupe !== false && last && now - last.at < RISK_DEDUPE_MS) return;
    risk.signals = [...risk.signals.filter((x) => x.at >= now - SAFETY_DEFAULTS.riskWindowMs), { at: now, reason }].slice(-10);
    const level = this.riskLevel();
    let autoPaused = false;
    if (level >= 3 && !this.db.settings.replyPaused) {
      this.db.settings.replyPaused = true;
      risk.autoPausedReplies = true;
      autoPaused = true;
    }
    this.store.changed();
    this.opts.onAlert?.({ type: "risk", level, reason, autoPaused });
  }

  /** 인스타그램 연결이 끊겼어요 — 처음 알았을 때 한 번만 알려요 */
  markNeedsReauth(): void {
    const acc = this.db.account;
    if (!acc || acc.needsReauth) return;
    acc.needsReauth = true;
    this.store.changed();
    this.opts.onAlert?.({ type: "reauth" });
  }

  /** 다음 답글까지 기다릴 시간 — 설정한 범위에서 무작위, 제한 신호가 있으면 10분 */
  private replyGapMs = 0;
  private pickReplyGap(): number {
    const s = this.db.settings;
    if (this.riskLevel() > 0) return SAFETY_DEFAULTS.riskReplyDelaySec * 1000;
    const min = Math.max(0, s.replyDelayMinSec ?? SAFETY_DEFAULTS.replyDelayMinSec);
    const max = Math.max(min, s.replyDelayMaxSec ?? SAFETY_DEFAULTS.replyDelayMaxSec);
    return Math.round((min + Math.random() * (max - min)) * 1000);
  }

  private lastSentAt(kind: "reply" | "dm"): number {
    let t = 0;
    for (const d of this.db.deliveries)
      if (d.status === "sent" && (kind === "reply" ? d.kind === "reply" : d.kind !== "reply") && (d.sentAt ?? 0) > t) t = d.sentAt!;
    return t;
  }

  private lastReplyAt(): number {
    let t = 0;
    for (const d of this.db.deliveries) if (d.kind === "reply" && d.status === "sent" && (d.sentAt ?? 0) > t) t = d.sentAt!;
    return t;
  }

  private enqueue(
    a: Automation,
    p: {
      kind: DeliveryKind;
      origin: DeliveryOrigin;
      commentId?: string;
      userId: string;
      username: string;
      notBefore: number;
      replyText?: string;
      priority?: boolean;
    },
  ): DeliveryLog {
    const log: DeliveryLog = {
      id: uid("dl"),
      automationId: a.id,
      postId: a.postId,
      commentId: p.commentId,
      userId: p.userId,
      username: p.username,
      kind: p.kind,
      origin: p.origin,
      status: "queued",
      createdAt: this.now(),
    };
    this.db.deliveries.push(log);
    const item: QueueItem = {
      id: uid("q"),
      automationId: a.id,
      deliveryId: log.id,
      kind: p.kind,
      origin: p.origin,
      postId: a.postId,
      commentId: p.commentId,
      userId: p.userId,
      username: p.username,
      replyText: p.replyText,
      notBefore: p.priority ? 0 : p.notBefore,
      attempts: 0,
      createdAt: this.now(),
    };
    if (p.priority) this.pushPriority(item);
    else this.db.queue.push(item);
    return log;
  }

  /** 팬이 방금 반응한 발송은 앞쪽에 넣되, 그중에서는 먼저 온 팬이 먼저 받아요 */
  private pushPriority(item: QueueItem): void {
    const i = this.db.queue.findIndex((q) => q.notBefore !== 0);
    if (i < 0) this.db.queue.push(item);
    else this.db.queue.splice(i, 0, item);
  }

  /** 예약 시각을 바꾸면 모아 둔 발송도 함께 옮겨요 */
  reschedule(a: Automation): void {
    if (a.sendMode !== "scheduled" || !a.schedule || a.schedule.firedAt) return;
    for (const q of this.db.queue) if (q.automationId === a.id && q.origin === "scheduled") q.notBefore = a.schedule.at;
    this.store.changed();
  }

  /** 자동화 삭제 시 대기 중인 발송 취소 (이미 보낸 기록은 남겨요) */
  cancelQueued(automationId: string): void {
    const ids = new Set(this.db.queue.filter((q) => q.automationId === automationId).map((q) => q.deliveryId));
    this.db.queue = this.db.queue.filter((q) => q.automationId !== automationId);
    for (const d of this.db.deliveries) if (ids.has(d.id)) d.status = "skipped";
  }

  queuedCount(automationId?: string): number {
    return this.db.queue.filter((q) => !automationId || q.automationId === automationId).length;
  }

  private sentInLastHour(kind: "dm" | "reply"): number {
    const since = this.now() - HOUR;
    const sent = this.db.deliveries.filter(
      (d) => d.status === "sent" && (d.sentAt ?? 0) >= since && (kind === "reply" ? d.kind === "reply" : d.kind !== "reply"),
    ).length;
    // 실패한 시도도 인스타그램을 호출한 거라 한도에 넣어요
    this.failedAttempts = this.failedAttempts.filter((f) => f.at >= since);
    return sent + this.failedAttempts.filter((f) => f.reply === (kind === "reply")).length;
  }

  /** 최근 1시간 동안 실패한 발송 시도 (재시작하면 비어요) */
  private failedAttempts: { at: number; reply: boolean }[] = [];
  /** 인스타그램이 막아서 DM을 쉬는 중이면 다시 보낼 시각 */
  private holdUntil = 0;
  private holdMs = 0;
  private holdReason = "";

  /** 계정을 바꾸거나 데모로 다시 시작하면 메모리에 있던 발송 상태를 비워요 (예전 계정의 제한이 넘어오지 않게) */
  resetTransient(): void {
    this.holdUntil = 0;
    this.holdMs = 0;
    this.holdReason = "";
    this.failedAttempts = [];
    this.seenEvents.clear();
    this.clickSeen.clear();
    this.checking.clear();
  }

  /** 발송을 잠시 쉬는 중인지 (화면 안내용) */
  sendingHold(): { until: number; reason: string } | null {
    const acc = this.db.account;
    if (acc?.mode === "live" && acc.needsReauth) return { until: 0, reason: "인스타그램 연결이 끊겨 다시 연동할 때까지 보내지 않고 기다려요" };
    return this.holdUntil > this.now() ? { until: this.holdUntil, reason: this.holdReason } : null;
  }

  /** 1초마다: 예약 발송 처리 → 대기열 발송 → 일괄 발송 완료 확인 */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    this.running = (async () => {
      try {
        this.fireSchedules();
        await this.retryFollowChecks();
        await this.drainQueue();
        this.finishBatches();
      } finally {
        this.ticking = false;
        this.running = null;
      }
    })();
    return this.running;
  }

  private running: Promise<void> | null = null;
  /** 지금 보내고 있는 발송이 끝날 때까지 기다려요 (서버를 끄기 전에 — 끝난 결과를 저장해야 다시 켤 때 두 번 보내지 않아요) */
  idle(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  private fireSchedules(): void {
    for (const a of this.db.automations) {
      if (a.sendMode === "scheduled" && a.schedule && !a.schedule.firedAt && a.schedule.at <= this.now()) {
        a.schedule.firedAt = this.now();
        a.updatedAt = this.now();
        this.store.changed();
      }
    }
  }

  /** 서버가 꺼졌다 켜져도 끝나지 않은 일괄 발송을 이어서 해요 */
  async resumeBatches(): Promise<void> {
    for (const a of this.db.automations) {
      if (a.sendMode === "batch" && (!a.batch || a.batch.fetching)) {
        if (!a.batch) a.batch = { startedAt: this.now(), total: 0, fetching: true };
        await this.startBatch(a).catch(() => {});
      }
    }
  }

  private finishBatches(): void {
    for (const a of this.db.automations) {
      if (a.sendMode === "batch" && a.batch && !a.batch.fetching && !a.batch.finishedAt && this.queuedCount(a.id) === 0) {
        a.batch.finishedAt = this.now();
        a.sendMode = "immediate"; // 다 보내면 즉시 발송 자동화로 바뀌어요
        a.updatedAt = this.now();
        this.store.changed();
      }
    }
  }

  private async drainQueue(): Promise<void> {
    // 연결이 끊긴 동안에는 아무것도 보내지 않고, 인스타그램이 DM을 막은 동안에는 DM만 쉬어요 (대기열은 그대로)
    if (this.reauthPending()) return;
    const dmHeld = this.holdUntil > this.now();
    const s = this.db.settings;
    const limit = s.rateLimitPerHour;
    let dmBudget = Math.max(0, limit - this.sentInLastHour("dm"));
    let replyBudget = Math.max(0, (s.replyPerHour ?? SAFETY_DEFAULTS.replyPerHour) - this.sentInLastHour("reply"));
    const now = this.now();
    // 답글은 정한 간격(무작위)을 두고 한 틱에 하나씩만
    if (!this.replyGapMs) this.replyGapMs = this.pickReplyGap();
    if (this.riskLevel() > 0) this.replyGapMs = Math.max(this.replyGapMs, SAFETY_DEFAULTS.riskReplyDelaySec * 1000);
    let replyAllowed = now - this.lastReplyAt() >= this.replyGapMs;
    // DM 고르게 나눠 보내기: 시간당 한도에 맞춰 DM 사이에 간격을 둬요
    const dmGapMs = s.dmSpread ? Math.floor(HOUR / Math.max(1, limit)) : 0;
    let dmAllowed = !dmGapMs || now - this.lastSentAt("dm") >= dmGapMs;
    // 한 번에 너무 몰리지 않게 틱마다 최대 20건
    let perTick = 20;
    for (const item of [...this.db.queue]) {
      if (perTick <= 0) break;
      if (item.notBefore > now) continue;
      // 보내는 동안 멈추거나 취소했으면 남은 건 보내지 않아요
      if (!this.db.queue.includes(item)) continue;
      const paused = this.db.settings.dmPaused;
      const isReply = item.kind === "reply";
      if (dmHeld && !isReply) continue;
      const owner = this.db.automations.find((x) => x.id === item.automationId);
      if (isReply) {
        // 답글을 끈 뒤에는 밀려 있던 답글도 달지 않아요
        if (this.db.settings.replyPaused) {
          this.skipItem(item, "설정에서 댓글 자동 답글을 멈춰서 달지 않았어요");
          continue;
        }
        if (!owner || !owner.extras.commentReply.enabled) {
          this.skipItem(item, "자동화에서 댓글 답글을 꺼서 달지 않았어요");
          continue;
        }
        if (now - item.createdAt > REPLY_MAX_AGE) {
          this.skipItem(item, "오래 밀린 답글이라 달지 않았어요");
          continue;
        }
      }
      // 일시 중지 중에는 이미 시작한 일괄 발송만 계속 보내요
      if (paused && item.origin !== "batch") continue;
      // 꺼 둔 자동화는 다시 켤 때까지 보내지 않아요 (팔로우 확인 응답·일괄 발송은 이어서 보내요)
      if (owner && !owner.enabled && item.origin !== "postback" && item.origin !== "batch") continue;
      if (isReply ? replyBudget <= 0 || !replyAllowed : dmBudget <= 0 || !dmAllowed) continue;
      perTick--;
      if (isReply) {
        replyBudget--;
        replyAllowed = false;
        this.replyGapMs = this.pickReplyGap();
      } else {
        dmBudget--;
        if (dmGapMs) dmAllowed = false;
      }
      if (await this.sendItem(item)) break;
    }
  }

  /**
   * 발송 결과 반영. stop이면 이번 틱의 발송을 멈춰요.
   * - 연결이 끊김: 다시 연동할 때까지 대기열에 그대로 두고, 시도 횟수도 세지 않아요
   * - 인스타그램이 DM을 막음: DM을 잠시 모두 쉬고(15분→최대 1시간), 이 발송은 나중에 다시 보내요
   * - 보내는 동안 취소됨: 실제로 나갔으면 "보냄", 아니면 "건너뜀"
   */
  private settle(item: QueueItem, log: DeliveryLog, result: SendResult, canRetry = true): { stop: boolean; sent: boolean } {
    const db = this.db;
    const queued = db.queue.includes(item);
    const removeItem = () => {
      db.queue = db.queue.filter((q) => q.id !== item.id);
    };
    if (result.ok) {
      log.status = "sent";
      log.sentAt = this.now();
      log.messageId = result.messageId;
      log.error = undefined;
      removeItem();
      this.holdMs = 0;
      return { stop: false, sent: queued };
    }
    log.error = result.error;
    if (result.recipient) log.recipientIssue = true;
    if (!queued) {
      log.status = "skipped";
      return { stop: false, sent: false };
    }
    const reply = item.kind === "reply";
    this.failedAttempts.push({ at: this.now(), reply });
    if (result.authError) {
      this.markNeedsReauth();
      return { stop: true, sent: false };
    }
    if (result.risk) this.registerRisk(result.error);
    if (result.risk && !reply) {
      this.holdMs = Math.min(this.holdMs ? this.holdMs * 2 : HOLD_MIN, HOLD_MAX);
      this.holdUntil = this.now() + this.holdMs;
      this.holdReason = `${result.error} — ${Math.round(this.holdMs / MINUTE)}분 동안 DM을 쉬었다가 이어서 보내요`;
      return { stop: true, sent: false };
    }
    item.attempts += 1;
    if (result.retryable && item.attempts < MAX_ATTEMPTS && canRetry) {
      log.status = "retrying";
      item.notBefore = this.now() + Math.min(60_000 * 2 ** item.attempts, 30 * 60_000);
    } else {
      log.status = "failed";
      removeItem();
    }
    return { stop: false, sent: false };
  }

  /** true면 이번 틱의 발송을 멈춰요 */
  private async sendItem(item: QueueItem): Promise<boolean> {
    const db = this.db;
    const log = db.deliveries.find((d) => d.id === item.deliveryId);
    if (item.kind === "broadcast") return this.sendBroadcastItem(item, log);
    if (item.kind === "rule") return this.sendRuleItem(item, log);
    const a = db.automations.find((x) => x.id === item.automationId);
    const removeItem = () => {
      db.queue = db.queue.filter((q) => q.id !== item.id);
    };
    if (!log || !a) {
      removeItem();
      if (log) log.status = "skipped";
      this.store.changed();
      return false;
    }
    const gw = this.gateway();
    const { base, track } = this.opts.trackingBase();
    const link = makeLinkBuilder(base, track, this.opts.assetBase?.() ?? base);
    let msg: OutgoingMessage | null = null;
    // 팬마다 문구 변형 중 하나를 고르고 {이름} 자리에 아이디를 넣어요
    const who = { username: item.username, seed: `${a.id}:${item.userId}` };
    if (item.kind === "gate" || (item.kind === "main" && !a.dm.followGate.enabled)) msg = buildFirstMessage(a, log.id, link, who);
    else if (item.kind === "main") msg = buildFollowerMessage(a, log.id, link, who);
    else if (item.kind === "nonFollower") msg = buildNonFollowerMessage(a, log.id, link, who);

    if (msg) log.links = collectLinks(a, item.kind);
    const ctx = { deliveryId: log.id, userId: item.userId, username: item.username };
    let result;
    try {
      if (item.kind === "reply") {
        if (!item.replyText) item.replyText = this.nextReply(a);
        result = await gw.replyToComment(item.commentId!, item.replyText);
      }
      else if (item.commentId && (item.kind === "gate" || item.kind === "main") && item.origin !== "postback")
        result = await gw.sendPrivateReply(item.commentId, msg!, ctx);
      else result = await gw.sendDirect(item.userId, msg!, ctx);
    } catch (e) {
      result = { ok: false as const, error: `발송 오류: ${(e as Error).message}`, retryable: true };
    }

    const r = this.settle(item, log, result);
    if (r.sent) this.queueReply(a, item);
    this.store.changed();
    return r.stop;
  }

  /* ───────────── 메시지 자동 응답 ───────────── */

  private async sendRuleItem(item: QueueItem, log: DeliveryLog | undefined): Promise<boolean> {
    const db = this.db;
    const removeItem = () => {
      db.queue = db.queue.filter((q) => q.id !== item.id);
    };
    const rule = db.messageRules.find((r) => `mr:${r.id}` === item.automationId);
    // 규칙을 끄거나 지웠거나, 팬이 반응한 지 24시간이 지났으면 보내지 않아요
    const why = !log || !rule || !rule.enabled ? "자동 응답을 끄거나 지워서 보내지 않았어요" : !this.inWindow(item.userId) ? "마지막 반응 뒤 24시간이 지나 보내지 않았어요 (인스타그램 규칙)" : null;
    if (why || !log || !rule) {
      removeItem();
      if (log) {
        log.status = "skipped";
        log.error = why ?? undefined;
      }
      this.store.changed();
      return false;
    }
    const { base, track } = this.opts.trackingBase();
    const link = makeLinkBuilder(base, track, this.opts.assetBase?.() ?? base);
    const msg = buildMessage({ format: "text", text: rule.text, buttons: rule.buttons, cards: [] }, log.id, link, [], {
      username: item.username,
      seed: `${rule.id}:${item.userId}`,
    });
    log.links = Object.fromEntries(rule.buttons.filter((x) => x.url).map((x) => [x.id, x.url]));
    let result;
    try {
      result = await this.gateway().sendDirect(item.userId, msg, { deliveryId: log.id, userId: item.userId, username: item.username });
    } catch (e) {
      result = { ok: false as const, error: `발송 오류: ${(e as Error).message}`, retryable: true };
    }
    const r = this.settle(item, log, result, this.inWindow(item.userId));
    this.store.changed();
    return r.stop;
  }

  /* ───────────── 단체 DM (24시간 안에 반응한 팬에게만) ───────────── */

  /** 단체 DM을 대기열에 넣어요 — 대상은 지금 24시간 안에 있는 팬만 */
  enqueueBroadcast(b: Broadcast, userIds: string[]): void {
    for (const userId of userIds.filter((u) => !this.optedOut(u))) {
      const c = this.db.contacts[userId];
      const log: DeliveryLog = {
        id: uid("dl"),
        automationId: `bc:${b.id}`,
        postId: null,
        userId,
        username: c?.username ?? "",
        kind: "broadcast",
        origin: "broadcast",
        status: "queued",
        createdAt: this.now(),
      };
      this.db.deliveries.push(log);
      this.db.queue.push({
        id: uid("q"),
        automationId: log.automationId,
        deliveryId: log.id,
        kind: "broadcast",
        origin: "broadcast",
        postId: null,
        userId,
        username: log.username,
        notBefore: this.now(),
        attempts: 0,
        createdAt: this.now(),
      });
    }
    this.store.changed();
  }

  private async sendBroadcastItem(item: QueueItem, log: DeliveryLog | undefined): Promise<boolean> {
    const db = this.db;
    const removeItem = () => {
      db.queue = db.queue.filter((q) => q.id !== item.id);
    };
    const b = db.broadcasts.find((x) => `bc:${x.id}` === item.automationId);
    if (!log || !b) {
      removeItem();
      if (log) log.status = "skipped";
      this.store.changed();
      return false;
    }
    // 보내기 직전에 한 번 더 — 수신 거부했거나 24시간이 지났으면 보내지 않아요
    const why = this.optedOut(item.userId)
      ? "팬이 수신 거부해서 보내지 않았어요"
      : !this.inWindow(item.userId)
        ? "마지막 반응 뒤 24시간이 지나 보내지 않았어요 (인스타그램 규칙)"
        : null;
    if (why) {
      removeItem();
      log.status = "skipped";
      log.error = why;
      this.store.changed();
      return false;
    }
    const { base, track } = this.opts.trackingBase();
    const link = makeLinkBuilder(base, track, this.opts.assetBase?.() ?? base);
    const msg = buildMessage({ format: "text", text: b.text, buttons: b.buttons, cards: [] }, log.id, link, [], {
      username: item.username,
      seed: `${b.id}:${item.userId}`,
    });
    log.links = Object.fromEntries(b.buttons.filter((x) => x.url).map((x) => [x.id, x.url]));
    let result;
    try {
      result = await this.gateway().sendDirect(item.userId, msg, { deliveryId: log.id, userId: item.userId, username: item.username });
    } catch (e) {
      result = { ok: false as const, error: `발송 오류: ${(e as Error).message}`, retryable: true };
    }
    const r = this.settle(item, log, result, this.inWindow(item.userId));
    this.store.changed();
    return r.stop;
  }
}
