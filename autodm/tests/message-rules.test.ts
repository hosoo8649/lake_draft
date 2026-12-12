import type { AddressInfo } from "node:net";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../server/app";
import { Engine } from "../server/engine/engine";
import type { Gateway, OutgoingMessage, SendContext, SendResult } from "../server/instagram/gateway";
import { DEMO_PROFILE, seedDemo } from "../server/instagram/demo";
import { dispatchWebhook } from "../server/instagram/webhook";
import { pruneRecords } from "../server/retention";
import { Services } from "../server/services";
import { Store } from "../server/store";
import { DAY, HOUR } from "../shared/limits";

/* 인플루언서용 메시지 자동 응답: DM 키워드 · 스토리 답장 · 스토리 멘션 · 대화 시작 질문 · 댓글 자동 숨김 */

const START = new Date("2026-12-12T10:00:00+09:00").getTime();
let clock = START;
const now = () => clock;
beforeEach(() => {
  clock = START;
});

class Gw implements Gateway {
  mode = "live" as const;
  sent: { to: string; msg: OutgoingMessage }[] = [];
  hidden: string[] = [];
  iceBreakers: { question: string; payload: string }[] | null = null;
  async sendPrivateReply(_c: string, msg: OutgoingMessage, ctx: SendContext): Promise<SendResult> {
    this.sent.push({ to: ctx.userId, msg });
    return { ok: true };
  }
  async sendDirect(userId: string, msg: OutgoingMessage): Promise<SendResult> {
    this.sent.push({ to: userId, msg });
    return { ok: true, messageId: "m" };
  }
  async replyToComment(): Promise<SendResult> {
    return { ok: true };
  }
  async isFollower() {
    return true;
  }
  async fetchProfile() {
    return { igUserId: "me", username: "me" };
  }
  async fetchPosts() {
    return [];
  }
  async fetchPost() {
    return null;
  }
  async fetchComments() {
    return [];
  }
  async hideComment(id: string): Promise<SendResult> {
    this.hidden.push(id);
    return { ok: true };
  }
  async setIceBreakers(items: { question: string; payload: string }[]): Promise<SendResult> {
    this.iceBreakers = items;
    return { ok: true };
  }
}

function setup() {
  const store = new Store(null);
  store.db.account = { connected: true, mode: "live", igUserId: "me", username: "me", connectedAt: clock };
  seedDemo(store, clock);
  const gw = new Gw();
  const engine = new Engine(store, () => gw, { now, trackingBase: () => ({ base: "", track: false }) });
  const services = new Services(store, engine, () => gw, now);
  return { store, gw, engine, services };
}

const text = (m: OutgoingMessage) => (m.kind === "carousel" ? "" : m.text);
const link = { id: "b1", title: "보러 가기", url: "https://example.com/p" };

describe("DM 키워드 자동 답장", () => {
  it("키워드가 들어간 DM에 답장하고, 같은 팬에게는 24시간에 한 번만 보낸다", async () => {
    const { store, gw, engine, services } = setup();
    services.upsertRule({ type: "keyword", keywords: ["링크"], text: "{이름}님 링크예요", buttons: [link] });
    expect((await engine.handleMessage("fan1", "minji", { text: "저도 링크 주세요" })).ruleId).toBeTruthy();
    await engine.tick();
    expect(gw.sent.map((s) => [s.to, text(s.msg)])).toEqual([["fan1", "minji님 링크예요"]]);
    const d = store.db.deliveries.at(-1)!;
    expect([d.kind, d.origin, d.status]).toEqual(["rule", "message", "sent"]);
    // 버튼 클릭은 보낼 때 기록한 링크로 열려요
    expect(engine.recordClick(d.id, "b1")).toBe("https://example.com/p");

    expect((await engine.handleMessage("fan1", "minji", { text: "링크 다시요" })).skipped).toBe("already-sent");
    clock += 25 * HOUR;
    expect((await engine.handleMessage("fan1", "minji", { text: "링크!" })).skipped).toBeUndefined();
    expect((await engine.handleMessage("fan2", "x", { text: "안녕하세요" })).skipped).toBe("no-match");
  });

  it("'그만'은 키워드 자동 답장보다 수신 거부가 먼저다", async () => {
    const { gw, engine, services } = setup();
    services.upsertRule({ type: "keyword", keywords: ["그만"], text: "네", buttons: [] });
    expect(await engine.handleMessage("fan1", "a", { text: "그만" })).toEqual({ skipped: "opt-out" });
    await engine.tick();
    expect(gw.sent).toHaveLength(0);
  });

  it("같은 키워드를 두 자동 응답에 넣을 수 없다", () => {
    const { services } = setup();
    services.upsertRule({ type: "keyword", keywords: ["링크"], text: "a", buttons: [] });
    expect(() => services.upsertRule({ type: "keyword", keywords: ["링 크"], text: "b", buttons: [] })).toThrow(/이미 다른 자동 응답/);
    expect(() => services.upsertRule({ type: "keyword", keywords: [], text: "b", buttons: [] })).toThrow(/키워드/);
    expect(() => services.upsertRule({ type: "keyword", keywords: ["가격"], text: "", buttons: [] })).toThrow(/문구/);
  });
});

describe("스토리 답장 · 스토리 멘션", () => {
  it("스토리 답장은 키워드가 맞는 규칙이 먼저, 없으면 '모든 답장' 규칙, 그것도 없으면 DM 키워드로 답한다", async () => {
    const { gw, engine, services } = setup();
    services.upsertRule({ type: "storyReply", keywords: ["할인"], text: "할인 코드예요", buttons: [] });
    services.upsertRule({ type: "storyReply", keywords: [], text: "답장 고마워요", buttons: [] });
    services.upsertRule({ type: "keyword", keywords: ["링크"], text: "DM 링크예요", buttons: [] });
    await engine.handleMessage("f1", "a", { text: "할인 있나요", storyReply: true });
    await engine.handleMessage("f2", "b", { text: "😍", storyReply: true });
    await engine.handleMessage("f3", "c", { text: "링크요" }); // 스토리 답장이 아닌 DM
    await engine.tick();
    expect(gw.sent.map((s) => [s.to, text(s.msg)])).toEqual([
      ["f1", "할인 코드예요"],
      ["f2", "답장 고마워요"],
      ["f3", "DM 링크예요"],
    ]);
    expect(() => services.upsertRule({ type: "storyReply", keywords: [], text: "또", buttons: [] })).toThrow(/하나만/);
  });

  it("스토리에서 나를 멘션하면 감사 DM을 보내고, 감사 DM은 하나만 둔다", async () => {
    const { store, gw, engine, services } = setup();
    const r1 = services.upsertRule({ type: "storyMention", text: "멘션 고마워요!", buttons: [] });
    const r2 = services.upsertRule({ type: "storyMention", text: "고마워요 💛", buttons: [] });
    expect(r2.id).toBe(r1.id);
    expect(store.db.messageRules).toHaveLength(1);
    await engine.handleMessage("f1", "a", { storyMention: true });
    await engine.tick();
    expect(gw.sent.map((s) => text(s.msg))).toEqual(["고마워요 💛"]);
    expect(store.db.deliveries.at(-1)?.origin).toBe("storyMention");
  });

  it("웹훅의 스토리 답장(reply_to.story)과 스토리 멘션(story_mention 첨부)을 알아본다", async () => {
    const { gw, engine, services } = setup();
    services.upsertRule({ type: "storyReply", keywords: [], text: "답장 고마워요", buttons: [] });
    services.upsertRule({ type: "storyMention", text: "멘션 고마워요", buttons: [] });
    const ev = (sender: string, message: object) => ({ object: "instagram", entry: [{ id: "me", messaging: [{ sender: { id: sender }, message: { mid: `m_${sender}`, ...message } }] }] });
    await dispatchWebhook(ev("f1", { text: "와", reply_to: { story: { id: "s1", url: "https://cdn/x" } } }), engine, async () => "a", "me");
    await dispatchWebhook(ev("f2", { attachments: [{ type: "story_mention", payload: { url: "https://cdn/y" } }] }), engine, async () => "b", "me");
    await engine.tick();
    expect(gw.sent.map((s) => [s.to, text(s.msg)])).toEqual([
      ["f1", "답장 고마워요"],
      ["f2", "멘션 고마워요"],
    ]);
  });
});

describe("대화 시작 질문", () => {
  it("켜 둔 질문을 인스타그램에 반영하고, 질문을 누르면 정해 둔 답장을 보낸다", async () => {
    const { store, gw, engine, services } = setup();
    const r = services.upsertRule({ type: "iceBreaker", question: "공구 언제 해요?", text: "다음 주 월요일이에요", buttons: [] });
    await new Promise((res) => setTimeout(res, 0));
    expect(gw.iceBreakers).toEqual([{ question: "공구 언제 해요?", payload: `IB|${r.id}` }]);
    expect(store.db.settings.iceBreakerSync?.ok).toBe(true);
    await engine.handlePostback("f1", "a", `IB|${r.id}`, "pb1");
    expect(gw.sent.map((s) => text(s.msg))).toEqual(["다음 주 월요일이에요"]);
    // 끄면 인스타그램에서도 지워요
    services.upsertRule({ id: r.id, enabled: false });
    await new Promise((res) => setTimeout(res, 0));
    expect(gw.iceBreakers).toEqual([]);
    expect(await engine.handlePostback("f2", "b", `IB|${r.id}`, "pb2")).toEqual({ skipped: "rule-off" });
  });

  it("질문은 4개까지, 80자까지", () => {
    const { services } = setup();
    for (let i = 0; i < 4; i++) services.upsertRule({ type: "iceBreaker", question: `질문 ${i}`, text: "답", buttons: [] });
    expect(() => services.upsertRule({ type: "iceBreaker", question: "다섯 번째", text: "답", buttons: [] })).toThrow(/4개/);
    expect(() => services.upsertRule({ type: "iceBreaker", question: "가".repeat(81), text: "답", buttons: [], enabled: false })).toThrow(/80자/);
  });
});

describe("악성·스팸 댓글 자동 숨김", () => {
  it("숨길 단어가 들어간 댓글은 숨기고 DM도 보내지 않는다 (내 댓글은 빼고)", async () => {
    const { store, gw, engine, services } = setup();
    services.createAutomation({
      postId: "post_1",
      nextPost: false,
      trigger: { type: "all", keywords: [] },
      dm: { ...store.db.templates[0]?.dm, ...(await import("../shared/factory")).defaultDM(), main: { format: "text", text: "DM", buttons: [link], cards: [] } },
      extras: (await import("../shared/factory")).defaultExtras(),
      sendMode: "immediate",
    });
    services.setModeration({ enabled: true, keywords: ["부업", "텔레그램"] });
    const c = (id: string, userId: string, t: string, parentId?: string) => ({ id, postId: "post_1", userId, username: userId, text: t, createdAt: clock, parentId });
    expect((await engine.handleComment(c("c1", "spam", "하루 10만원 부업 문의는 텔레그램"))).skipped).toBe("hidden");
    expect((await engine.handleComment(c("c2", "spam2", "부 업 하실 분", "c0"))).skipped).toBe("hidden");
    expect((await engine.handleComment(c("c3", "me", "부업 안 해요"))).skipped).toBe("own-comment");
    expect((await engine.handleComment(c("c4", "fan", "예뻐요"))).skipped).toBeUndefined();
    await engine.tick();
    expect(gw.hidden).toEqual(["c1", "c2"]);
    expect(gw.sent.map((s) => s.to)).toEqual(["fan"]);
    expect(store.db.hiddenComments.map((h) => [h.id, h.keyword])).toEqual([
      ["c2", "부업"],
      ["c1", "부업"],
    ]);
    // 보관 기간이 지나면 숨긴 댓글 기록도 지워요
    pruneRecords(store, clock + 91 * DAY);
    expect(store.db.hiddenComments).toHaveLength(0);
  });

  it("켜려면 단어가 하나 이상 있어야 한다", () => {
    const { services } = setup();
    expect(() => services.setModeration({ enabled: true, keywords: [] })).toThrow(/하나 이상/);
  });
});

describe("API", () => {
  it("자동 응답을 만들고 고치고 지운다", async () => {
    const store = new Store(null);
    const { app } = createApp(store, { now });
    store.db.account = { connected: true, mode: "demo", ...DEMO_PROFILE, connectedAt: clock };
    seedDemo(store, clock);
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const call = async (path: string, method = "GET", body?: unknown) => {
      const r = await fetch(base + path, { method, headers: { "x-autodm": "1", "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, json: (await r.json()) as any };
    };
    try {
      const created = await call("/message-rules", "POST", { type: "keyword", keywords: ["가격"], text: "가격표예요", buttons: [] });
      expect(created.status).toBe(201);
      expect((await call("/message-rules", "POST", { type: "keyword", keywords: [], text: "x", buttons: [] })).status).toBe(400);
      const id = created.json.id;
      expect((await call(`/message-rules/${id}`, "PUT", { enabled: false })).json.enabled).toBe(false);
      expect((await call("/message-rules")).json.rules[0].stats).toEqual({ sent: 0, clicks: 0 });
      expect((await call(`/message-rules/${id}`, "DELETE")).status).toBe(200);
      expect((await call("/moderation", "PUT", { enabled: true, keywords: ["광고"] })).json.enabled).toBe(true);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
