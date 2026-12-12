import crypto from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../server/app";
import { config } from "../server/config";
import { Engine } from "../server/engine/engine";
import type { Gateway, OutgoingMessage, SendContext, SendResult } from "../server/instagram/gateway";
import { DEMO_PROFILE, seedDemo } from "../server/instagram/demo";
import { dispatchWebhook } from "../server/instagram/webhook";
import { readMeta } from "../server/linkMeta";
import { Services, type AutomationInput } from "../server/services";
import { Store } from "../server/store";
import { defaultDM, defaultExtras, emptyButton, textMessage } from "../shared/factory";
import { isOptOut, MINUTE } from "../shared/limits";
import { validateMessage } from "../shared/validation";

/* 운영 안전장치: 차단·연결 끊김·멈춤·다른 계정·클릭 연타·수신 거부·연동 보호·로그인·저장 */

const START = new Date("2026-12-12T10:00:00+09:00").getTime();
let clock = START;
const now = () => clock;
const saved = { ...config };
beforeEach(() => {
  clock = START;
});
afterEach(() => {
  Object.assign(config, saved);
  vi.unstubAllGlobals();
});

/** 인스타그램 대신 결과를 정해 줄 수 있는 게이트웨이 */
class MockGateway implements Gateway {
  mode = "live" as const;
  calls: string[] = [];
  next: (ctx: SendContext) => SendResult | Promise<SendResult> = () => ({ ok: true, messageId: "m" });
  async sendPrivateReply(_c: string, _m: OutgoingMessage, ctx: SendContext) {
    this.calls.push(ctx.userId);
    return this.next(ctx);
  }
  async sendDirect(_u: string, _m: OutgoingMessage, ctx: SendContext) {
    this.calls.push(ctx.userId);
    return this.next(ctx);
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
  hidden: string[] = [];
  async hideComment(id: string): Promise<SendResult> {
    this.hidden.push(id);
    return { ok: true };
  }
  iceBreakers: { question: string; payload: string }[] | null = null;
  async setIceBreakers(items: { question: string; payload: string }[]): Promise<SendResult> {
    this.iceBreakers = items;
    return { ok: true };
  }
}

function setupEngine() {
  const store = new Store(null);
  store.db.account = { connected: true, mode: "live", igUserId: "me", username: "me", connectedAt: clock };
  seedDemo(store, clock);
  const gw = new MockGateway();
  const engine = new Engine(store, () => gw, { now, trackingBase: () => ({ base: "", track: false }) });
  const services = new Services(store, engine, () => gw, now);
  const dm = defaultDM();
  dm.main = textMessage("링크 보내드려요", [emptyButton("보러 가기", "https://example.com/p")]);
  const input: AutomationInput = { postId: "post_1", nextPost: false, trigger: { type: "keyword", keywords: ["링크"] }, dm, extras: defaultExtras(), sendMode: "immediate" };
  const a = services.createAutomation(input);
  return { store, gw, engine, services, a };
}

let n = 0;
const comment = (userId: string) => ({ id: `h_${++n}`, postId: "post_1", userId, username: userId, text: "링크 주세요", createdAt: clock });

async function queueFans(engine: Engine, count: number) {
  for (let i = 0; i < count; i++) await engine.handleComment(comment(`fan${i}`));
}

describe("인스타그램이 막거나 연결이 끊겼을 때", () => {
  it("연결이 끊기면 대기 중인 DM을 실패로 버리지 않고, 다시 연동하면 이어서 보낸다", async () => {
    const { store, gw, engine } = setupEngine();
    gw.next = () => ({ ok: false, error: "만료", retryable: false, authError: true });
    await queueFans(engine, 3);
    await engine.tick();
    expect(gw.calls).toHaveLength(1);
    expect(store.db.account!.needsReauth).toBe(true);
    expect(store.db.queue).toHaveLength(3);
    expect(store.db.deliveries.every((d) => d.status === "queued")).toBe(true);
    await engine.tick();
    expect(gw.calls).toHaveLength(1); // 끊긴 동안에는 다시 두드리지 않아요

    store.db.account!.needsReauth = false; // 다시 연동
    gw.next = () => ({ ok: true });
    await engine.tick();
    expect(store.db.deliveries.filter((d) => d.status === "sent")).toHaveLength(3);
  });

  it("발송 제한을 받으면 DM을 모두 쉬었다가(15분→30분) 이어서 보내고, 그동안 실패로 버리지 않는다", async () => {
    const { store, gw, engine } = setupEngine();
    gw.next = () => ({ ok: false, error: "제한", retryable: true, risk: true });
    await queueFans(engine, 5);
    await engine.tick();
    expect(gw.calls).toHaveLength(1);
    expect(engine.sendingHold()?.until).toBe(START + 15 * MINUTE);
    clock += 10 * MINUTE;
    await engine.tick();
    expect(gw.calls).toHaveLength(1);
    clock += 6 * MINUTE;
    await engine.tick();
    expect(gw.calls).toHaveLength(2);
    expect(engine.sendingHold()?.until).toBe(clock + 30 * MINUTE); // 또 막히면 두 배
    expect(store.db.deliveries.some((d) => d.status === "failed")).toBe(false);
    expect(store.db.queue).toHaveLength(5);

    clock += 31 * MINUTE;
    gw.next = () => ({ ok: true });
    await engine.tick();
    expect(store.db.deliveries.filter((d) => d.status === "sent")).toHaveLength(5);
  });

  it("실패한 시도도 시간당 한도에 넣어 인스타그램을 계속 두드리지 않는다", async () => {
    const { store, gw, engine } = setupEngine();
    store.db.settings.rateLimitPerHour = 3;
    gw.next = () => ({ ok: false, error: "받을 수 없음", retryable: false, recipient: true });
    await queueFans(engine, 10);
    for (let i = 0; i < 5; i++) await engine.tick();
    expect(gw.calls).toHaveLength(3);
  });
});

describe("보내는 도중에 멈추면", () => {
  it("남은 발송은 보내지 않고, 이미 나간 건 '보냄'으로 남긴다", async () => {
    const { store, gw, engine, a } = setupEngine();
    await queueFans(engine, 5);
    gw.next = () => {
      engine.cancelQueued(a.id); // 첫 발송 중에 멈춤
      return { ok: true };
    };
    await engine.tick();
    expect(gw.calls).toHaveLength(1);
    const st = store.db.deliveries.map((d) => d.status).sort();
    expect(st).toEqual(["sent", "skipped", "skipped", "skipped", "skipped"]);
  });

  it("멈춘 순간 실패한 발송이 '재시도 중'으로 남아 그 팬이 영영 못 받는 일이 없다", async () => {
    const { store, gw, engine, a } = setupEngine();
    await queueFans(engine, 1);
    gw.next = () => {
      engine.cancelQueued(a.id);
      return { ok: false, error: "일시 오류", retryable: true };
    };
    await engine.tick();
    expect(store.db.deliveries[0].status).toBe("skipped");
    expect(engine.alreadyReached(a.id, "fan0")).toBe(false);
  });
});

describe("웹훅", () => {
  it("연동한 계정이 아닌 인스타그램 계정의 이벤트는 처리하지 않는다", async () => {
    const { store, engine } = setupEngine();
    const payload = (id: string) => ({
      object: "instagram",
      entry: [{ id, time: clock / 1000, changes: [{ field: "comments", value: { id: `c_${id}`, text: "링크", from: { id: "fan9", username: "fan9" }, media: { id: "post_1" } } }] }],
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const before = store.db.comments.length;
    await dispatchWebhook(payload("other"), engine, async () => "", "me");
    expect(store.db.comments).toHaveLength(before);
    await dispatchWebhook(payload("me"), engine, async () => "", "me");
    expect(store.db.comments).toHaveLength(before + 1);
  });

  it("데모 모드에서는 실제 웹훅을 처리하지 않는다", async () => {
    config.igAppSecret = "secret";
    const store = new Store(null);
    const { app } = createApp(store, { now });
    store.db.account = { connected: true, mode: "demo", ...DEMO_PROFILE, connectedAt: clock };
    seedDemo(store, clock);
    const body = JSON.stringify({ object: "instagram", entry: [{ id: "x", changes: [{ field: "comments", value: { id: "c1", text: "링크", from: { id: "f" }, media: { id: "post_1" } } }] }] });
    const sig = "sha256=" + crypto.createHmac("sha256", "secret").update(body).digest("hex");
    const before = store.db.comments.length;
    await withServer(app, async (base) => {
      const r = await fetch(`${base}/webhooks/instagram`, { method: "POST", headers: { "x-hub-signature-256": sig, "content-type": "application/json" }, body });
      expect(r.status).toBe(200);
    });
    expect(store.db.comments).toHaveLength(before);
  });
});

describe("버튼 링크 연타", () => {
  it("같은 버튼을 1시간 안에 여러 번 눌러도 링크는 열리고 클릭은 한 번만 센다", async () => {
    const { store, engine, a } = setupEngine();
    await queueFans(engine, 1);
    await engine.tick();
    const d = store.db.deliveries[0];
    const btn = a.dm.main.buttons[0].id;
    for (let i = 0; i < 100; i++) expect(engine.recordClick(d.id, btn)).toBe("https://example.com/p");
    expect(store.db.clicks).toHaveLength(1);
    clock += 61 * MINUTE;
    engine.recordClick(d.id, btn);
    expect(store.db.clicks).toHaveLength(2);
  });
});

describe("수신 거부", () => {
  it("'그만'·'수신거부'·STOP만 단독으로 보내면 수신 거부로 받아들인다", () => {
    for (const t of ["그만", "그만해요!", "수신거부", "수신 거부", "STOP", "stop.", "unsubscribe"]) expect(isOptOut(t)).toBe(true);
    for (const t of ["링크 그만 보내도 돼요?", "그만큼 좋아요", "링크", "", "stop by"]) expect(isOptOut(t)).toBe(false);
  });

  it("수신 거부한 팬은 단체 DM 대상에서 빠지고, 보낼 예정이던 단체 DM도 취소된다", async () => {
    const { store, engine } = setupEngine();
    await engine.handleMessage("fan1", "fan1", { text: "안녕하세요" });
    await engine.handleMessage("fan2", "fan2", { text: "안녕하세요" });
    store.db.broadcasts.push({ id: "b1", text: "공지", buttons: [], createdAt: clock, total: 2 });
    engine.enqueueBroadcast(store.db.broadcasts[0], ["fan1", "fan2"]);
    expect(await engine.handleMessage("fan1", "fan1", { text: "그만" })).toEqual({ skipped: "opt-out" });
    expect(engine.optedOut("fan1")).toBe(true);
    expect(store.db.queue.map((q) => q.userId)).toEqual(["fan2"]);
    expect(store.db.deliveries.find((d) => d.userId === "fan1")?.status).toBe("skipped");
    // 다음 단체 DM에도 넣지 않아요
    engine.enqueueBroadcast({ id: "b2", text: "또", buttons: [], createdAt: clock, total: 2 }, ["fan1", "fan2"]);
    expect(store.db.queue.filter((q) => q.userId === "fan1")).toHaveLength(0);
  });
});

describe("다시 연동할 때 다른 계정이 선택되면", () => {
  /** Meta 쪽 응답을 흉내 내요 (assigned: 로그인 창에서 공유한 계정들) */
  function stubMeta(assigned: { id: string; username: string }[]) {
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input instanceof Request ? input.url : input));
      if (u.hostname === "127.0.0.1") return real(input, init);
      const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
      if (u.pathname.endsWith("/oauth/access_token")) return json({ access_token: "new-token" });
      if (u.pathname.endsWith("/me/assigned_instagram_accounts")) return json({ data: assigned });
      if (u.pathname.endsWith("/subscribed_apps")) return json({ success: true });
      if (u.pathname.endsWith("/media")) return json({ data: [] });
      const id = u.pathname.split("/").pop()!;
      const acc = assigned.find((x) => x.id === id);
      return acc ? json({ id: acc.id, username: acc.username }) : new Response(JSON.stringify({ error: { message: "nope" } }), { status: 400 });
    });
  }

  async function reconnect(assigned: { id: string; username: string }[], q = "") {
    Object.assign(config, { igAppId: "app", igAppSecret: "sec", igLoginConfigId: "cfg", publicBaseUrl: "https://dm.example.com" });
    const store = new Store(null);
    const { app, services } = createApp(store, { now });
    store.db.account = { connected: true, mode: "live", igUserId: "mine", username: "mine", accessToken: "old", connectedAt: clock };
    seedDemo(store, clock);
    const dm = defaultDM();
    dm.main = textMessage("링크 보내드려요", [emptyButton("보러 가기", "https://example.com/p")]);
    services.createAutomation({ postId: "post_1", nextPost: false, trigger: { type: "all", keywords: [] }, dm, extras: defaultExtras(), sendMode: "immediate" });
    stubMeta(assigned);
    let location = "";
    await withServer(app, async (base) => {
      const start = await fetch(`${base}/auth/instagram/start${q}`, { redirect: "manual" });
      const state = new URL(start.headers.get("location")!).searchParams.get("state");
      const cb = await fetch(`${base}/auth/instagram/callback?code=c&state=${state}`, { redirect: "manual" });
      location = cb.headers.get("location") ?? "";
    });
    return { store, location };
  }

  it("지금 자동화와 기록을 지우지 않고 막는다", async () => {
    const { store, location } = await reconnect([{ id: "other", username: "other_acc" }]);
    expect(location).toContain("error=other_account");
    expect(location).toContain("other_acc");
    expect(store.db.account?.igUserId).toBe("mine");
    expect(store.db.account?.accessToken).toBe("old");
    expect(store.db.automations).toHaveLength(1);
  });

  it("공유한 계정이 여러 개면 지금 계정을 골라 그대로 이어 간다", async () => {
    const { store, location } = await reconnect([
      { id: "other", username: "other_acc" },
      { id: "mine", username: "mine" },
    ]);
    expect(location).toContain("/connect/confirm");
    expect(store.db.account?.accessToken).toBe("new-token");
    expect(store.db.automations).toHaveLength(1);
  });

  it("'다른 계정으로 연동하기'에서 두 계정을 모두 공유하면 지금 계정이 아닌 쪽으로 바꾼다", async () => {
    const { store } = await reconnect([
      { id: "mine", username: "mine" },
      { id: "other", username: "other_acc" },
    ], "?switch=1");
    expect(store.db.account?.igUserId).toBe("other");
  });

  it("'다른 계정으로 연동하기'로 시작했으면 계정을 바꾼다", async () => {
    const { store, location } = await reconnect([{ id: "other", username: "other_acc" }], "?switch=1");
    expect(location).toContain("/connect/confirm");
    expect(store.db.account?.igUserId).toBe("other");
    expect(store.db.automations).toHaveLength(0);
  });
});

describe("관리자 로그인", () => {
  async function login(base: string, password: string, xff: string) {
    return (await fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json", "x-autodm": "1", "x-forwarded-for": xff }, body: JSON.stringify({ password }) })).status;
  }

  it("주소를 꾸며 보내도 같은 곳의 반복 실패는 막고, 다른 사람의 로그인은 막지 않는다", async () => {
    config.adminPassword = "correct-horse-battery";
    const store = new Store(null);
    const { app } = createApp(store, { now });
    await withServer(app, async (base) => {
      // 프록시가 맨 끝에 실제 주소(9.9.9.9)를 붙여요. 앞쪽은 접속한 사람이 마음대로 넣은 값
      for (let i = 0; i < 5; i++) expect(await login(base, "wrong", `10.0.0.${i}, 9.9.9.9`)).toBe(401);
      expect(await login(base, "correct-horse-battery", "1.2.3.4, 9.9.9.9")).toBe(429);
      expect(await login(base, "correct-horse-battery", "8.8.8.8")).toBe(200);
    });
  });

  it("ADMIN_LOCAL_BYPASS=false면 이 컴퓨터에서 열어도 로그인을 물어본다", async () => {
    const store = new Store(null);
    const { app } = createApp(store, { now });
    await withServer(app, async (base) => {
      config.localBypass = true;
      expect((await fetch(`${base}/api/admin-password`, { headers: { host: "localhost" } })).status).toBe(200);
      config.localBypass = false;
      expect((await fetch(`${base}/api/admin-password`, { headers: { host: "localhost" } })).status).toBe(401);
    });
  });

  it("보안 헤더를 붙인다", async () => {
    const { app } = createApp(new Store(null), { now });
    await withServer(app, async (base) => {
      const r = await fetch(`${base}/api/session`);
      expect(r.headers.get("x-frame-options")).toBe("DENY");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("cache-control")).toBe("no-store");
    });
  });
});

describe("데이터 파일", () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "caroldm-test-"));

  it("파일이 깨지면 직전 백업으로 시작하고, 백업도 없으면 빈 상태로 덮어쓰지 않고 멈춘다", () => {
    const dir = tmp();
    const file = path.join(dir, "db.json");
    vi.spyOn(console, "error").mockImplementation(() => {});
    fs.writeFileSync(file, "{깨진");
    expect(() => new Store(file)).toThrow(/데이터 파일을 읽지 못했어요/);
    expect(fs.readFileSync(file, "utf8")).toBe("{깨진"); // 원본은 그대로
    fs.writeFileSync(`${file}.bak`, JSON.stringify({ version: 1, templates: [{ id: "t1" }] }));
    expect(new Store(file).db.templates).toEqual([{ id: "t1" }]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("저장에 실패해도 서버가 죽지 않고 다시 시도한다", async () => {
    const dir = tmp();
    const file = path.join(dir, "db.json");
    fs.mkdirSync(`${file}.tmp`); // 임시 파일 자리에 폴더가 있어 저장이 실패해요
    vi.spyOn(console, "error").mockImplementation(() => {});
    const store = new Store(file);
    store.changed();
    await new Promise((r) => setTimeout(r, 400));
    expect(store.saveError).toBeTruthy();
    fs.rmdirSync(`${file}.tmp`);
    await new Promise((r) => setTimeout(r, 5400));
    expect(store.saveError).toBeNull();
    expect(fs.existsSync(file)).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 10_000);
});

describe("기타", () => {
  it("링크 미리보기는 어떤 페이지에도 오래 걸리지 않고 두 가지 속성 순서를 모두 읽는다", () => {
    const evil = '<meta property="og:title" '.repeat(12_000);
    const t = performance.now();
    readMeta(evil.slice(0, 64 * 1024));
    expect(performance.now() - t).toBeLessThan(500);
    expect(readMeta('<meta content="제목" property="og:title"><meta name="description" content="설명">')).toEqual({ title: "제목", description: "설명", image: "" });
  });

  it("{이름}은 긴 아이디(30자)로 셈해 640자를 넘지 않게 막는다", () => {
    const m = textMessage(`${"가".repeat(620)}{이름}님`, []);
    expect(validateMessage(m, { allowCarousel: false, maxButtons: 3, label: "" }).join()).toContain("{이름}");
    expect(validateMessage(textMessage(`${"가".repeat(600)}{이름}님`, []), { allowCarousel: false, maxButtons: 3, label: "" })).toEqual([]);
    // 영어 문구는 글자 그대로 세요 ({이름}이 아닌 글자를 늘려 세지 않아요)
    expect(validateMessage(textMessage("hello summer sale ".repeat(35), []), { allowCarousel: false, maxButtons: 3, label: "" })).toEqual([]);
  });
});

async function withServer(app: ReturnType<typeof createApp>["app"], fn: (base: string) => Promise<void>) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

describe("재검수에서 나온 문제", () => {
  it("계정을 바꾸거나 데모로 다시 시작하면 예전 계정의 '발송 쉬는 중' 상태가 넘어오지 않는다", async () => {
    const { engine, gw } = setupEngine();
    gw.next = () => ({ ok: false, error: "제한", retryable: true, risk: true });
    await queueFans(engine, 1);
    await engine.tick();
    expect(engine.sendingHold()).not.toBeNull();
    engine.resetTransient();
    expect(engine.sendingHold()).toBeNull();
  });

  it("데모로 다시 시작해도 바깥에서 로그인한 사람은 로그아웃되지 않고, 수신 거부도 지켜진다", async () => {
    config.adminPassword = "correct-horse-battery";
    const store = new Store(null);
    const { app } = createApp(store, { now });
    store.db.optOuts = { fan_9: clock };
    await withServer(app, async (base) => {
      const h = { "content-type": "application/json", "x-autodm": "1", "x-forwarded-for": "8.8.8.8" };
      const login = await fetch(`${base}/api/login`, { method: "POST", headers: h, body: JSON.stringify({ password: "correct-horse-battery" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0];
      expect((await fetch(`${base}/api/account/demo`, { method: "POST", headers: { ...h, cookie }, body: "{}" })).status).toBe(200);
      expect((await fetch(`${base}/api/state`, { headers: { ...h, cookie } })).status).toBe(200);
    });
    expect(store.db.optOuts).toEqual({ fan_9: clock });
  });

  it("연결이 끊긴 동안 누른 팔로우 확인 버튼은 버리지 않고, 다시 연동하면 본 DM을 보낸다", async () => {
    const { store, gw, engine, services } = setupEngine();
    const dm = defaultDM();
    dm.followGate.enabled = true;
    dm.main = textMessage("본 DM", [emptyButton("보러 가기", "https://example.com/p")]);
    const a = services.createAutomation({ postId: "post_2", nextPost: false, trigger: { type: "all", keywords: [] }, dm, extras: defaultExtras(), sendMode: "immediate" });
    let checks = 0;
    gw.isFollower = async () => {
      checks++;
      return true;
    };
    store.db.account!.needsReauth = true;
    expect(await engine.handlePostback("fan1", "fan1", `FC|${a.id}`)).toEqual({ skipped: "checking" });
    for (let i = 0; i < 10; i++) {
      clock += 5 * MINUTE;
      await engine.tick();
    }
    expect(checks).toBe(0);
    expect(store.db.pendingChecks).toHaveLength(1);
    store.db.account!.needsReauth = false; // 다시 연동
    await engine.tick();
    await engine.tick();
    expect(store.db.deliveries.filter((d) => d.kind === "main" && d.status === "sent").map((d) => d.userId)).toEqual(["fan1"]);
  });

  it("DM이 막혀 쉬는 동안에도 댓글 답글은 따로 보낸다", async () => {
    const { store, gw, engine, a } = setupEngine();
    a.extras.commentReply.enabled = true;
    let replies = 0;
    gw.replyToComment = async () => {
      replies++;
      return { ok: true };
    };
    await queueFans(engine, 1);
    await engine.tick(); // DM 성공 → 답글이 대기열에
    gw.next = () => ({ ok: false, error: "제한", retryable: true, risk: true });
    await engine.handleComment(comment("fanB")); // 다른 팬의 DM은 막혀요
    for (let i = 0; i < 6; i++) {
      clock += 30_000;
      await engine.tick();
    }
    expect(engine.sendingHold()).not.toBeNull();
    expect(replies).toBe(1);
    expect(store.db.deliveries.filter((d) => d.kind === "reply" && d.status === "sent")).toHaveLength(1);
  });

  it("끄기 전에 보내던 DM이 끝날 때까지 기다릴 수 있다", async () => {
    const { store, gw, engine } = setupEngine();
    let release!: () => void;
    gw.next = () => new Promise<SendResult>((r) => (release = () => r({ ok: true })));
    await queueFans(engine, 1);
    void engine.tick();
    await new Promise((r) => setTimeout(r, 0));
    let done = false;
    const waiting = engine.idle().then(() => (done = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(done).toBe(false);
    release();
    await waiting;
    expect(store.db.deliveries[0].status).toBe("sent");
  });

  it("같은 곳에서 계속 틀리면 기다리는 시간이 늘어난다 (1분 → 2분)", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: START });
    try {
      config.adminPassword = "correct-horse-battery";
      const { app } = createApp(new Store(null), { now });
      await withServer(app, async (base) => {
        const tryLogin = async () =>
          (await fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json", "x-autodm": "1", "x-forwarded-for": "9.9.9.9" }, body: JSON.stringify({ password: "wrong" }) })).status;
        for (let i = 0; i < 5; i++) await tryLogin();
        expect(await tryLogin()).toBe(429);
        vi.setSystemTime(START + 61_000);
        expect(await tryLogin()).toBe(401); // 1분 지나면 다시 시도할 수 있지만
        vi.setSystemTime(START + 61_000 + 61_000);
        expect(await tryLogin()).toBe(429); // 이번에는 2분을 기다려야 해요
        vi.setSystemTime(START + 61_000 + 121_000);
        expect(await tryLogin()).toBe(401);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("데이터 파일이 깨져 백업으로 시작하면, 첫 저장 때 깨진 파일로 백업을 덮어쓰지 않는다", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "caroldm-test-"));
    const file = path.join(dir, "db.json");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const good = JSON.stringify({ version: 1, templates: [{ id: "t1" }] });
    fs.writeFileSync(`${file}.bak`, good);
    fs.writeFileSync(file, "{깨진");
    const store = new Store(file);
    store.flush();
    expect(fs.readFileSync(`${file}.bak`, "utf8")).toBe(good);
    // 같은 깨진 파일로 여러 번 켜져도 보관본은 하나만
    fs.writeFileSync(file, "{깨진");
    new Store(file);
    new Store(file);
    expect(fs.readdirSync(dir).filter((f) => f.includes(".corrupt-"))).toHaveLength(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
