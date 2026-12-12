import { DAY, OTHER_COMMENT_DAYS } from "../shared/limits";
import type { DeliveryLog } from "../shared/types";
import type { DB, Store } from "./store";

/*
 * 오래된 기록 자동 정리
 * - 보관 기간이 지난 댓글·발송·클릭·팬 반응 기록을 지우고, 꼭 필요한 것만 archive에 남겨요.
 *   · 통계: 자동화별 합계 (누구인지는 남기지 않아요)
 *   · 같은 사람에게 한 번만: 자동화별로 DM을 받은 사람의 고유 번호만 (아이디·댓글 없이)
 *   · 이미 보낸 DM의 버튼: 발송 번호 → 링크 (누구에게 보냈는지 없이)
 * - 아직 보내지 않은 발송(대기·재시도)은 오래돼도 건드리지 않아요.
 */

export interface ArchivedStats {
  sent: number;
  failed: number;
  skipped: number;
  /** 읽은 사람 수 */
  read: number;
  clicks: number;
}

export interface Archive {
  /** 자동화(단체 DM은 bc:<id>)별 합계 */
  stats: Record<string, ArchivedStats>;
  /** 자동화별 { 사람 고유 번호: 표시(REACHED·MAIN·READ) } */
  fans: Record<string, Record<string, number>>;
  /** 같은 링크 묶음은 한 번만 저장해요 */
  linkSets: { automationId: string; links: Record<string, string> }[];
  /** 발송 번호 → linkSets 순서 */
  linkRefs: Record<string, number>;
}

const REACHED = 1;
const MAIN = 2;
const READ = 4;

const own = <T>(o: Record<string, T> | undefined, k: string): T | undefined => (o && Object.hasOwn(o, k) ? o[k] : undefined);

export function emptyArchive(): Archive {
  return { stats: {}, fans: {}, linkSets: [], linkRefs: {} };
}

export function archivedStats(db: DB, automationId: string): ArchivedStats {
  return own(db.archive.stats, automationId) ?? { sent: 0, failed: 0, skipped: 0, read: 0, clicks: 0 };
}

export function archivedTotals(db: DB): ArchivedStats {
  const t: ArchivedStats = { sent: 0, failed: 0, skipped: 0, read: 0, clicks: 0 };
  for (const s of Object.values(db.archive.stats)) for (const k of Object.keys(t) as (keyof ArchivedStats)[]) t[k] += s[k];
  return t;
}

const flags = (db: DB, automationId: string, userId: string): number => own(own(db.archive.fans, automationId), userId) ?? 0;

/** 정리된 기록에서 이 자동화의 DM을 이미 받은 사람인지 */
export const archivedReached = (db: DB, automationId: string, userId: string) => (flags(db, automationId, userId) & REACHED) !== 0;
/** 정리된 기록에서 본 DM까지 받은 사람인지 */
export const archivedMain = (db: DB, automationId: string, userId: string) => (flags(db, automationId, userId) & MAIN) !== 0;
/** 읽은 사람으로 이미 세었는지 (남아 있는 기록과 두 번 세지 않게) */
export const archivedRead = (db: DB, automationId: string, userId: string) => (flags(db, automationId, userId) & READ) !== 0;

/** 정리된 기록에서 이 자동화의 DM을 받은 사람들 */
export function archivedFans(db: DB, automationId: string): string[] {
  return Object.keys(own(db.archive.fans, automationId) ?? {}).filter((u) => archivedReached(db, automationId, u));
}

/** 정리된 DM의 버튼 링크 */
export function archivedLink(db: DB, deliveryId: string, buttonId: string): { automationId: string; url?: string } | null {
  const i = own(db.archive.linkRefs, deliveryId);
  const set = i === undefined ? undefined : db.archive.linkSets[i];
  return set ? { automationId: set.automationId, url: own(set.links, buttonId) } : null;
}

const pending = (d: DeliveryLog) => d.status === "queued" || d.status === "retrying";

/** 보관 기간이 지난 기록을 정리해요. 지운 기록 수를 돌려줘요 */
export function pruneRecords(store: Store, now: number): number {
  const db = store.db;
  const days = db.settings.retentionDays;
  if (!days) return 0; // 지우지 않기
  const cutoff = now - days * DAY;
  const ar = db.archive;
  let removed = 0;

  const statsOf = (id: string) => (ar.stats[id] ??= { sent: 0, failed: 0, skipped: 0, read: 0, clicks: 0 });
  const setIndex = new Map(ar.linkSets.map((s, i) => [JSON.stringify([s.automationId, s.links]), i]));

  /* 발송 기록 */
  const keep: DeliveryLog[] = [];
  for (const d of db.deliveries) {
    if (pending(d) || (d.sentAt ?? d.createdAt) >= cutoff) {
      keep.push(d);
      continue;
    }
    removed++;
    if (d.kind === "reply") continue; // 댓글 답글은 통계·중복 확인에 쓰지 않아요
    const s = statsOf(d.automationId);
    if (d.status === "failed") s.failed++;
    else if (d.status === "skipped") s.skipped++;
    else {
      s.sent++;
      const fans = (ar.fans[d.automationId] ??= {});
      const before = fans[d.userId] ?? 0;
      if (d.readAt && !(before & READ)) s.read++;
      fans[d.userId] = before | REACHED | (d.kind === "main" ? MAIN : 0) | (d.readAt ? READ : 0);
      // 버튼이 있던 DM만 링크를 남겨요 (팔로우 확인 DM에는 링크가 없어요)
      if (d.kind !== "gate" && d.links && Object.keys(d.links).length) {
        const key = JSON.stringify([d.automationId, d.links]);
        let i = setIndex.get(key);
        if (i === undefined) {
          i = ar.linkSets.push({ automationId: d.automationId, links: d.links }) - 1;
          setIndex.set(key, i);
        }
        ar.linkRefs[d.id] = i;
      }
    }
  }
  if (keep.length !== db.deliveries.length) db.deliveries = keep;

  /* 클릭 기록 */
  const clicks = db.clicks.filter((c) => {
    if (c.createdAt >= cutoff) return true;
    statsOf(c.automationId).clicks++;
    return false;
  });
  if (clicks.length !== db.clicks.length) {
    removed += db.clicks.length - clicks.length;
    db.clicks = clicks;
  }

  /* 댓글 — 자동화가 없는 게시물의 댓글은 더 빨리 지워요 (아직 보낼 DM이 있는 댓글은 남겨요) */
  const automated = new Set(db.automations.map((a) => a.postId));
  const waiting = new Set(db.queue.map((q) => q.commentId));
  const otherCutoff = now - Math.min(days, OTHER_COMMENT_DAYS) * DAY;
  const comments = db.comments.filter((c) => c.createdAt >= (automated.has(c.postId) ? cutoff : otherCutoff) || waiting.has(c.id));
  if (comments.length !== db.comments.length) {
    removed += db.comments.length - comments.length;
    db.comments = comments;
  }

  /* 자동으로 숨긴 댓글 */
  const hidden = db.hiddenComments.filter((h) => h.at >= cutoff);
  if (hidden.length !== db.hiddenComments.length) {
    removed += db.hiddenComments.length - hidden.length;
    db.hiddenComments = hidden;
  }

  /* 팬 반응 기록 (단체 DM은 24시간 안의 반응만 써요) */
  for (const [id, c] of Object.entries(db.contacts)) {
    if (c.lastInboundAt >= cutoff) continue;
    delete db.contacts[id];
    removed++;
  }

  /* 지운 자동화·단체 DM은 중복 확인이 필요 없어서, 남은 기록이 없으면 받은 사람 목록도 지워요 */
  const alive = new Set([...db.automations.map((a) => a.id), ...db.deliveries.map((d) => d.automationId)]);
  for (const id of Object.keys(ar.fans)) {
    if (alive.has(id)) continue;
    removed += Object.keys(ar.fans[id]).length;
    delete ar.fans[id];
  }

  if (removed) store.changed();
  return removed;
}
