import { AddressInfo } from "node:net";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../server/app";
import { DEMO_PROFILE, seedDemo } from "../server/instagram/demo";
import { pruneRecords } from "../server/retention";
import type { AutomationInput } from "../server/services";
import { Store } from "../server/store";
import { automationStats, homeSummary } from "../server/views";
import { defaultDM, defaultExtras, emptyButton, textMessage } from "../shared/factory";
import { DAY, DEFAULT_RETENTION_DAYS, HOUR } from "../shared/limits";
import type { DeliveryLog } from "../shared/types";

/* 오래된 기록 자동 정리: 개인정보는 지우고, 통계·중복 방지·버튼 링크는 지켜요 */

const START = new Date("2026-11-24T10:00:00+09:00").getTime();
let clock = START;
const now = () => clock;
beforeEach(() => {
  clock = START;
});

function setup() {
  const store = new Store(null);
  const ctx = createApp(store, { now });
  store.db.account = { connected: true, mode: "demo", ...DEMO_PROFILE, connectedAt: clock };
  seedDemo(store);
  store.db.comments = [];
  return { store, ...ctx };
}

function input(gate = false): AutomationInput {
  const dm = defaultDM();
  dm.followGate.enabled = gate;
  dm.main = textMessage("링크 보내드려요", [emptyButton("보러 가기", "https://example.com/p")]);
  return { postId: "post_1", nextPost: false, trigger: { type: "keyword", keywords: ["링크"] }, dm, extras: defaultExtras(), sendMode: "immediate" };
}

let n = 0;
const comment = (userId: string, postId = "post_1") => ({ id: `r_${++n}`, postId, userId, username: `name_${userId}`, text: "링크 주세요", createdAt: clock });

const log = (over: Partial<DeliveryLog>): DeliveryLog => ({
  id: `dl_${++n}`, automationId: "a1", postId: "post_1", userId: "u1", username: "name_u1", kind: "main", origin: "comment", status: "sent", createdAt: clock, sentAt: clock, ...over,
});

describe("기록 자동 정리", () => {
  it("기간이 지나면 아이디와 댓글은 지우고 통계·중복 방지·버튼 링크는 그대로 동작한다", async () => {
    const { store, services, engine } = setup();
    const a = services.createAutomation(input());
    // 데모 게이트웨이는 실제 시각으로 댓글 나이를 확인해서, 발송 결과를 직접 기록해요
    const btn = a.dm.main.buttons[0];
    const d = log({ automationId: a.id, userId: "fan_2", username: "name_fan_2", links: { [btn.id]: btn.url } });
    store.db.deliveries.push(d, log({ automationId: a.id, userId: "fan_3", username: "name_fan_3", links: { [btn.id]: btn.url } }));
    store.db.comments.push(comment("fan_2"));
    engine.handleRead("fan_2");
    expect(engine.recordClick(d.id, btn.id)).toBe("https://example.com/p");
    const before = { a: automationStats(store, a.id, clock), home: homeSummary(store, clock).totals };
    expect(before.a).toMatchObject({ sent: 2, read: 1, clicks: 1 });

    clock += DEFAULT_RETENTION_DAYS * DAY + HOUR;
    expect(pruneRecords(store, clock)).toBeGreaterThan(0);
    expect(store.db.deliveries).toHaveLength(0);
    expect(store.db.clicks).toHaveLength(0);
    expect(store.db.comments).toHaveLength(0);
    const saved = JSON.stringify({ ...store.db, demo: null });
    expect(saved).not.toContain("name_fan_2");
    expect(saved).not.toContain("링크 주세요");

    // 통계는 그대로
    expect(automationStats(store, a.id, clock)).toEqual(before.a);
    expect(homeSummary(store, clock).totals).toEqual(before.home);
    // 다시 댓글을 달아도 DM은 한 번만
    expect((await engine.handleComment(comment("fan_2"))).skipped).toBe("already-sent");
    expect((await engine.handleComment(comment("fan_9"))).skipped).toBeUndefined();
    // 예전 DM의 버튼도 열리고, 누가 눌렀는지 없이 클릭 수만 늘어요
    expect(engine.recordClick(d.id, btn.id)).toBe("https://example.com/p");
    expect(store.db.clicks[0].userId).toBeUndefined();
    expect(automationStats(store, a.id, clock).clicks).toBe(2);
    // 없는 주소는 여전히 막아요
    expect(engine.recordClick("constructor", "name")).toBeNull();
    expect(engine.recordClick(d.id, "constructor")).toBeNull();
  });

  it("여러 번 정리해도 통계를 두 번 세지 않는다", () => {
    const { store, services } = setup();
    const a = services.createAutomation(input(true));
    const at = (days: number) => ({ automationId: a.id, createdAt: START + days * DAY, sentAt: START + days * DAY, readAt: START + days * DAY });
    // 같은 사람이 확인 DM은 첫날, 본 DM은 5일 뒤에 읽었어요
    store.db.deliveries.push(log({ ...at(0), kind: "gate" }), log({ ...at(5), kind: "main" }));
    for (const day of [0, 91, 91, 96, 200]) {
      pruneRecords(store, START + day * DAY);
      expect(automationStats(store, a.id, START + day * DAY)).toMatchObject({ sent: 2, read: 1 });
      expect(homeSummary(store, START + day * DAY).totals).toMatchObject({ sent: 2, read: 1 });
    }
    expect(store.db.deliveries).toHaveLength(0);
  });

  it("확인 DM만 받은 사람은 나중에 버튼을 눌러 본 DM을 받고, 이미 받은 사람은 다시 받지 않는다", async () => {
    const { store, services, engine } = setup();
    const a = services.createAutomation(input(true));
    store.db.deliveries.push(
      log({ automationId: a.id, userId: "fan_2", kind: "gate" }),
      log({ automationId: a.id, userId: "fan_3", kind: "gate" }),
      log({ automationId: a.id, userId: "fan_3", kind: "main" }),
    );
    clock += 100 * DAY;
    pruneRecords(store, clock);
    expect(await engine.handlePostback("fan_3", "", `FC|${a.id}`)).toEqual({ follower: true, skipped: "already-sent" });
    expect(await engine.handlePostback("fan_2", "", `FC|${a.id}`)).toEqual({ follower: true });
    expect(store.db.deliveries.filter((d) => d.userId === "fan_2" && d.kind === "main" && d.status === "sent")).toHaveLength(1);
  });

  it("아직 보내지 않은 발송과 그 댓글은 오래돼도 지우지 않는다", () => {
    const { store, services } = setup();
    const a = services.createAutomation(input());
    const c = comment("fan_2");
    const d = log({ automationId: a.id, userId: "fan_2", status: "queued", sentAt: undefined, commentId: c.id });
    store.db.comments.push(c);
    store.db.deliveries.push(d, log({ automationId: a.id, status: "retrying", sentAt: undefined }));
    store.db.queue.push({ id: "q1", automationId: a.id, deliveryId: d.id, kind: "main", origin: "comment", postId: "post_1", commentId: c.id, userId: "fan_2", username: "x", notBefore: 0, attempts: 0, createdAt: clock });
    expect(pruneRecords(store, clock + 400 * DAY)).toBe(0);
    expect(store.db.deliveries).toHaveLength(2);
    expect(store.db.comments).toHaveLength(1);
  });

  it("자동화가 없는 게시물의 댓글은 7일만 보관한다", () => {
    const { store, services } = setup();
    services.createAutomation(input());
    store.db.comments.push(comment("fan_2", "post_1"), comment("fan_3", "post_4"));
    pruneRecords(store, clock + 6 * DAY);
    expect(store.db.comments).toHaveLength(2);
    pruneRecords(store, clock + 8 * DAY);
    expect(store.db.comments.map((c) => c.postId)).toEqual(["post_1"]);
  });

  it("지운 자동화는 합계만 남기고 받은 사람 목록도 지운다", () => {
    const { store } = setup();
    store.db.deliveries.push(log({ automationId: "gone", readAt: clock }), log({ automationId: "bc:b1", kind: "broadcast", status: "failed", sentAt: undefined }));
    pruneRecords(store, clock + 91 * DAY);
    expect(store.db.archive.fans).toEqual({});
    expect(homeSummary(store, clock).totals).toMatchObject({ sent: 1, read: 1 });
    expect(store.db.archive.stats["bc:b1"].failed).toBe(1);
  });

  it("'지우지 않기'면 아무것도 지우지 않는다", () => {
    const { store } = setup();
    store.db.settings.retentionDays = 0;
    store.db.deliveries.push(log({}));
    store.db.comments.push(comment("fan_2", "post_4"));
    expect(pruneRecords(store, clock + 1000 * DAY)).toBe(0);
    expect(store.db.deliveries).toHaveLength(1);
  });

  it("설정에서 기간을 바꾸면 바로 정리하고, 정해진 값만 받는다", async () => {
    const { store, app } = setup();
    store.db.account!.mode = "live";
    store.db.deliveries.push(log({ createdAt: clock - 40 * DAY, sentAt: clock - 40 * DAY }));
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const patch = (retentionDays: unknown) =>
      fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/settings`, {
        method: "PATCH",
        headers: { "X-AutoDM": "1", "content-type": "application/json" },
        body: JSON.stringify({ retentionDays }),
      });
    try {
      for (const bad of [1, -1, 45, "abc"]) expect((await patch(bad)).status).toBe(400);
      expect(store.db.deliveries).toHaveLength(1);
      expect((await patch(30)).status).toBe(200);
      expect(store.db.settings.retentionDays).toBe(30);
      expect(store.db.deliveries).toHaveLength(0);
    } finally {
      server.close();
    }
  });
});
