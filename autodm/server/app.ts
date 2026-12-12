import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { uid } from "../shared/factory";
import { DAY, HOUR, LIMITS, MESSAGING_WINDOW_MS, RETENTION_OPTIONS } from "../shared/limits";
import type { Broadcast, DMButton, Post, Settings } from "../shared/types";
import { glen, isPublicHttpsUrl, normalizeUrl, validateMessage } from "../shared/validation";
import { AiError, aiAvailable, generateVariants } from "./ai";
import { Notifier, isEmail, mailCreds, mailError, publicSettings, type SendMail } from "./notify";
import { IG_SCOPES, config, liveConfigured, unifiedLogin } from "./config";
import { Engine } from "./engine/engine";
import { DEMO_PROFILE, DemoGateway, randomSampleComment, seedDemo } from "./instagram/demo";
import type { Gateway } from "./instagram/gateway";
import { LiveGateway, authorizeUrl, exchangeCode, refreshToken, subscribeWebhooks } from "./instagram/live";
import { dispatchWebhook, verifySignature, type WebhookPayload } from "./instagram/webhook";
import { createAuth } from "./auth";
import { readMeta } from "./linkMeta";
import { fetchPublic } from "./safeFetch";
import { archivedStats, pruneRecords } from "./retention";
import { HttpError, Services } from "./services";
import { emptyDB, type Store } from "./store";
import { homeSummary, publicAccount, toView } from "./views";

export function createApp(store: Store, opts: { now?: () => number; sendMail?: SendMail } = {}) {
  const now = opts.now ?? Date.now;
  const db = () => store.db;

  const demoGw = new DemoGateway(store, now);
  const liveGw = new LiveGateway(
    () => db().account?.accessToken,
    () => db().account?.igUserId,
  );
  const gateway = (): Gateway => (db().account?.mode === "live" ? liveGw : demoGw);
  // .env의 PUBLIC_BASE_URL이 있으면 그게 우선이에요 (예전에 저장한 터널 주소가 서버 도메인을 덮어쓰지 않게)
  const publicBase = () => (config.publicBaseUrl || db().settings.publicBaseUrl).replace(/\/$/, "");

  /**
   * 계정을 바꾸거나 해지해도 남기는 것: 템플릿·내 링크·답글 모음·메시지 자동 응답·설정,
   * 관리자 비밀번호·로그인(바깥에서 쓰던 사람이 로그아웃되지 않게), 수신 거부(팬의 요청은 계속 지켜요)
   */
  const keepLibrary = () => {
    const s = db().settings;
    // 제한 신호는 계정마다 달라서 지워요 (자동으로 멈춘 답글도 다시 켜요)
    const settings: Settings = { ...s, replyPaused: s.risk.autoPausedReplies ? false : s.replyPaused, risk: { signals: [] }, iceBreakerSync: undefined };
    return {
      templates: db().templates,
      links: db().links,
      replySets: db().replySets,
      messageRules: db().messageRules,
      settings,
      auth: db().auth,
      optOuts: db().optOuts,
    };
  };
  /** 계정을 바꾸거나 해지·데모로 다시 시작 — 메모리에 있던 발송 상태(제한으로 쉬는 중 등)도 비워요 */
  const resetAccount = () => {
    store.reset({ ...emptyDB(), ...keepLibrary() });
    engine.resetTransient();
  };

  // 메일 알림 — 바깥에서 열 수 있는 주소가 있으면 설정 화면 링크를 넣어요
  const notifier = new Notifier(store, {
    send: opts.sendMail,
    now,
    settingsUrl: () => (publicBase() ? `${publicBase()}/settings#safety` : ""),
  });

  const engine = new Engine(store, gateway, {
    now,
    onAlert: (a) => void notifier.alert(a),
    trackingBase: () => {
      if (db().account?.mode !== "live") return { base: "", track: true };
      const base = publicBase();
      return { base, track: !!base };
    },
    assetBase: () => (db().account?.mode === "live" ? publicBase() : ""),
  });
  const services = new Services(store, engine, gateway, now);

  const app = express();
  app.disable("x-powered-by");
  // 기본 보안 헤더: 다른 사이트 안에 넣어 보여 주기 금지, 파일 종류 추측 금지, 주소 전달 최소화
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
    res.setHeader("Referrer-Policy", "same-origin");
    if (req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store");
    next();
  });
  const auth = createAuth(store);

  /* ───────────── 웹훅 (원본 바디로 서명 확인) ───────────── */

  app.get("/webhooks/instagram", (req, res) => {
    const mode = req.query["hub.mode"];
    const token = req.query["hub.verify_token"];
    const challenge = req.query["hub.challenge"];
    if (mode === "subscribe" && token && token === config.webhookVerifyToken) {
      res.status(200).send(String(challenge ?? ""));
      return;
    }
    res.sendStatus(403);
  });

  app.post("/webhooks/instagram", express.raw({ type: "*/*", limit: "2mb" }), async (req, res) => {
    const raw = req.body as Buffer;
    if (!verifySignature(raw, req.header("x-hub-signature-256"), config.igAppSecret)) {
      res.sendStatus(401);
      return;
    }
    res.sendStatus(200); // 인스타그램에는 바로 응답하고 처리는 이어서
    // 실제 계정을 연동한 동안에만, 그 계정의 이벤트만 처리해요 (데모·해지 뒤나 예전 계정의 이벤트는 버려요)
    const acc = db().account;
    if (acc?.mode !== "live" || !acc.igUserId) return;
    try {
      const payload = JSON.parse(raw.toString("utf8")) as WebhookPayload;
      await dispatchWebhook(payload, engine, async (id) => {
        // 댓글은 보관 기간이 지나면 지워서, 남아 있는 다른 기록에서도 찾아요
        const known =
          db().comments.find((c) => c.userId === id)?.username ||
          db().contacts[id]?.username ||
          db().deliveries.find((d) => d.userId === id && d.username)?.username;
        return known ?? "";
      }, acc.igUserId);
      void engine.tick();
    } catch (e) {
      console.error("[webhook]", e);
    }
  });

  /* ───────────── 클릭 추적 리다이렉트 ───────────── */

  app.get("/r/:deliveryId/:buttonId", (req, res) => {
    const url = engine.recordClick(req.params.deliveryId, req.params.buttonId);
    if (!url) {
      res.status(404).send("링크를 찾을 수 없어요");
      return;
    }
    res.redirect(302, url);
  });

  /* ───────────── 올린 이미지 ───────────── */

  const uploadDir = path.join(path.dirname(config.dataFile), "uploads");
  app.use("/uploads", express.static(uploadDir, { maxAge: "7d", fallthrough: false }));

  /* ───────────── Instagram 로그인 (OAuth) ───────────── */

  const redirectUri = () => `${publicBase()}/auth/instagram/callback`;
  /** Instagram 로그인을 시작한 화면 주소로 돌아가요 (localhost에서 시작했다면 localhost로) */
  const webUrl = (path: string) => `${config.webBaseUrl || db().oauthReturn || ""}${path}`;
  const startOrigin = (req: Request): string => {
    const ref = typeof req.headers.referer === "string" ? req.headers.referer : "";
    try {
      const u = new URL(ref);
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
      if (local || (publicBase() && u.origin === new URL(publicBase()).origin)) return u.origin;
    } catch {
      /* 주소를 알 수 없으면 상대 경로로 */
    }
    return "";
  };

  app.get("/auth/instagram/start", auth.guardPage, (req, res) => {
    if (!liveConfigured()) {
      res.redirect(webUrl("/connect?error=not_configured"));
      return;
    }
    if (!publicBase()) {
      res.redirect(webUrl("/connect?error=no_public_url"));
      return;
    }
    const state = crypto.randomBytes(16).toString("hex");
    db().oauthState = state;
    db().oauthReturn = startOrigin(req);
    // "다른 계정으로 연동하기"에서만 계정을 바꿀 수 있어요 (다시 연동하다 다른 계정을 고르면 데이터를 지키려고 막아요)
    db().oauthSwitch = req.query.switch === "1";
    store.changed();
    res.redirect(authorizeUrl(redirectUri(), state, IG_SCOPES, req.query.force === "1"));
  });

  app.get("/auth/instagram/callback", async (req, res) => {
    const { code, state, error_reason } = req.query as Record<string, string | undefined>;
    if (error_reason || !code) {
      res.redirect(webUrl(`/connect?error=${encodeURIComponent(error_reason ?? "denied")}`));
      return;
    }
    if (!state || state !== db().oauthState) {
      res.redirect(webUrl("/connect?error=state"));
      return;
    }
    try {
      const { token, expiresIn } = await exchangeCode(code.replace(/#_$/, ""), redirectUri());
      const prev = db().account;
      const wasLive = prev?.mode === "live" && !!prev.igUserId;
      const tmpGw = new LiveGateway(() => token, () => undefined);
      // 공유한 계정이 여러 개면 지금 연동된 계정을 먼저 골라요
      // "다른 계정으로 연동하기"면 지금 계정이 아닌 쪽을 골라요
      const profile = await tmpGw.fetchProfile(wasLive && !db().oauthSwitch ? prev!.igUserId : undefined, wasLive && db().oauthSwitch ? prev!.igUserId : undefined);
      const otherAccount = wasLive && prev!.igUserId !== profile.igUserId;
      if (otherAccount && !db().oauthSwitch) {
        // 다시 연동하다 다른 계정이 선택됐어요 → 지금 자동화·기록을 지키려고 바꾸지 않아요
        db().oauthState = undefined;
        store.changed();
        res.redirect(webUrl(`/connect?error=other_account&account=${encodeURIComponent(profile.username)}`));
        return;
      }
      // 데모에서 넘어오거나 "다른 계정으로 연동하기"로 바꾸면 이전 자동화·기록은 비워요 (같은 계정 재연동은 유지)
      const returnTo = db().oauthReturn; // 초기화해도 처음 연동을 시작한 화면으로 돌아가게
      if (!wasLive || otherAccount) {
        resetAccount();
        db().oauthReturn = returnTo;
      }
      db().account = {
        connected: true,
        mode: "live",
        accessToken: token,
        tokenExpiresAt: expiresIn > 0 ? now() + expiresIn * 1000 : undefined,
        ...profile,
        connectedAt: now(),
        needsReauth: false,
      };
      await subscribeWebhooks(token, profile.igUserId).catch((e) => console.warn("[webhook subscribe]", e));
      db().posts = await liveGw.fetchPosts().catch(() => [] as Post[]);
      db().oauthState = undefined;
      store.changed();
      // 대화 시작 질문은 계정마다 인스타그램에 따로 반영해야 해요
      if (db().messageRules.some((r) => r.type === "iceBreaker")) void services.syncIceBreakers();
      res.redirect(webUrl("/connect/confirm"));
    } catch (e) {
      console.error("[oauth]", e);
      res.redirect(webUrl(`/connect?error=${encodeURIComponent((e as Error).message)}`));
    }
  });

  /* ───────────── REST API ───────────── */

  const api = express.Router();
  api.use(auth.guardApi);
  api.use(express.json({ limit: "1mb" }));

  /* 로그인 (바깥에서 접속할 때) */
  api.get("/session", auth.session);
  api.post("/login", auth.login);
  api.get("/admin-password", (_req, res) => res.json(auth.passwordInfo()));
  api.post("/admin-password/rotate", (_req, res) => res.json(auth.rotate()));

  api.get("/state", (_req, res) => {
    res.json({
      account: publicAccount(db().account),
      settings: publicSettings(db().settings),
      liveAvailable: liveConfigured(),
      unifiedLogin: unifiedLogin(),
      publicBaseUrl: publicBase(),
      publicBaseFromEnv: !!config.publicBaseUrl,
      sendingHold: engine.sendingHold(),
      optOutCount: Object.keys(db().optOuts).length,
      webhookUrl: publicBase() ? `${publicBase()}/webhooks/instagram` : "",
      redirectUri: publicBase() ? redirectUri() : "",
      aiAvailable: aiAvailable(),
      riskLevel: engine.riskLevel(),
    });
  });

  // 실시간 갱신 (Server-Sent Events)
  api.get("/events", (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no", // nginx 등이 이벤트를 모아 두지 않게
    });
    res.write("retry: 2000\n\n");
    let t: NodeJS.Timeout | null = null;
    const off = store.subscribe(() => {
      if (t) return;
      t = setTimeout(() => {
        t = null;
        res.write(`data: ${now()}\n\n`);
      }, 200);
    });
    const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
    req.on("close", () => {
      off();
      clearInterval(ping);
      if (t) clearTimeout(t);
    });
  });

  /* 계정 */
  api.post("/account/demo", (_req, res) => {
    resetAccount();
    db().account = { connected: true, mode: "demo", ...DEMO_PROFILE, connectedAt: now() };
    seedDemo(store, now());
    res.json(publicAccount(db().account));
  });

  /** 연동 해지 — 자동화와 기록이 모두 삭제돼요 */
  api.delete("/account", (_req, res) => {
    resetAccount();
    res.json({ ok: true });
  });

  /* 게시물 */
  api.get("/posts", async (req, res) => {
    if (req.query.refresh === "1" && db().account?.mode === "live") {
      const fresh = await liveGw.fetchPosts();
      const restricted = new Set(db().posts.filter((p) => p.restricted).map((p) => p.id));
      db().posts = fresh.map((p) => ({ ...p, restricted: restricted.has(p.id) || undefined }));
      store.changed();
    }
    const counts = new Map<string, number>();
    for (const a of db().automations) if (a.postId) counts.set(a.postId, (counts.get(a.postId) ?? 0) + 1);
    res.json(
      [...db().posts]
        .sort((a, b) => b.timestamp - a.timestamp)
        .map((p) => ({ ...p, automationCount: counts.get(p.id) ?? 0, usedKeywords: services.keywordsOnPost(p.id) })),
    );
  });

  api.get("/posts/:id/comments", (req, res) => {
    res.json(
      db()
        .comments.filter((c) => c.postId === req.params.id)
        .sort((a, b) => b.createdAt - a.createdAt),
    );
  });

  /* 홈 */
  api.get("/home", (_req, res) => {
    res.json({
      summary: homeSummary(store, now()),
      automations: db().automations.map((a) => toView(store, a)),
      templateCount: db().templates.length,
    });
  });

  /* 자동화 */
  api.get("/automations/:id", (req, res) => {
    const a = services.getAutomation(req.params.id);
    const recent = db()
      .deliveries.filter((d) => d.automationId === a.id)
      .sort((x, y) => y.createdAt - x.createdAt)
      .slice(0, 50);
    res.json({ automation: toView(store, a), recent });
  });

  api.post("/automations", (req, res) => {
    const a = services.createAutomation(req.body);
    void engine.tick();
    res.status(201).json(toView(store, a));
  });

  api.patch("/automations/:id", (req, res) => {
    res.json(toView(store, services.updateAutomation(req.params.id, req.body)));
  });

  api.post("/automations/:id/stop-batch", (req, res) => {
    services.stopBatch(String(req.params.id));
    res.json(toView(store, services.getAutomation(String(req.params.id))));
  });

  api.delete("/automations/:id", (req, res) => {
    services.deleteAutomation(req.params.id);
    res.json({ ok: true });
  });

  api.get("/keywords-on-post", (req, res) => {
    const postId = typeof req.query.postId === "string" && req.query.postId ? req.query.postId : null;
    res.json(services.keywordsOnPost(postId, typeof req.query.exclude === "string" ? req.query.exclude : undefined));
  });

  /* 템플릿 */
  api.get("/templates", (_req, res) => res.json(services.listTemplates()));
  api.get("/templates/suggestion", (_req, res) => res.json(services.templateSuggestion()));
  api.post("/templates", (req, res) => res.status(201).json(services.createTemplate(req.body)));
  api.put("/templates/:id", (req, res) => res.json(services.updateTemplate(req.params.id, req.body)));
  api.delete("/templates/:id", (req, res) => {
    services.deleteTemplate(req.params.id);
    res.json({ ok: true });
  });

  /* DM 코드 미리 받기 (등록 전에 팬 안내 문구에 보여 줘요) */
  api.get("/codes/new", (_req, res) => res.json({ code: services.newCode() }));

  /* 답글 모음 */
  api.get("/reply-sets", (_req, res) => res.json(db().replySets));
  api.post("/reply-sets", (req, res) => res.status(201).json(services.upsertReplySet(req.body)));
  api.put("/reply-sets/:id", (req, res) => res.json(services.upsertReplySet({ ...req.body, id: req.params.id })));
  api.delete("/reply-sets/:id", (req, res) => {
    services.deleteReplySet(req.params.id);
    res.json({ ok: true });
  });

  /* 캐러셀 이미지 올리기 */
  const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };
  api.post("/uploads", express.raw({ type: Object.keys(EXT), limit: LIMITS.uploadBytes }), (req, res) => {
    const ext = EXT[String(req.headers["content-type"] ?? "").split(";")[0]];
    const body = req.body as Buffer;
    if (!ext || !Buffer.isBuffer(body) || body.length === 0) throw new HttpError(400, "JPG·PNG·WEBP·GIF 이미지만 올릴 수 있어요");
    fs.mkdirSync(uploadDir, { recursive: true });
    const name = `${uid("img")}.${ext}`;
    fs.writeFileSync(path.join(uploadDir, name), body);
    res.status(201).json({ url: `/uploads/${name}` });
  });

  /* 메시지 자동 응답 (DM 키워드·스토리 답장·스토리 멘션·대화 시작 질문) */
  api.get("/message-rules", (_req, res) => {
    res.json({ rules: services.listRules(), iceBreakerSync: db().settings.iceBreakerSync ?? null });
  });
  api.post("/message-rules", (req, res) => res.status(201).json(services.upsertRule({ ...req.body, id: undefined })));
  api.put("/message-rules/:id", (req, res) => res.json(services.upsertRule({ ...req.body, id: String(req.params.id) })));
  api.delete("/message-rules/:id", (req, res) => {
    services.deleteRule(String(req.params.id));
    res.json({ ok: true });
  });
  api.post("/ice-breakers/sync", async (_req, res) => res.json(await services.syncIceBreakers()));

  /* 악성·스팸 댓글 자동 숨김 */
  api.get("/moderation", (_req, res) => res.json({ ...db().settings.moderation, recent: db().hiddenComments }));
  api.put("/moderation", (req, res) => {
    services.setModeration(req.body ?? {});
    res.json({ ...db().settings.moderation, recent: db().hiddenComments });
  });

  /* 내 링크 */
  api.get("/links", (_req, res) => res.json(db().links));
  api.post("/links", (req, res) => res.status(201).json(services.upsertLink(req.body)));
  api.put("/links/:id", (req, res) => res.json(services.upsertLink({ ...req.body, id: req.params.id })));
  api.delete("/links/:id", (req, res) => {
    services.deleteLink(req.params.id);
    res.json({ ok: true });
  });

  /* 링크 → 제목 미리 채우기 (캐러셀 "링크로 카드 채우기") */
  api.get("/link-preview", async (req, res) => {
    const url = String(req.query.url ?? "");
    try {
      const html = (await fetchPublic(url)).slice(0, 64 * 1024);
      res.json(readMeta(html));
    } catch {
      res.json({ title: "", description: "", image: "" });
    }
  });

  /* 추첨 */
  api.get("/draws", (_req, res) => res.json(db().draws));
  /** 추첨 전에 조건에 맞는 참여자 수 (뽑을 인원 상한) */
  api.get("/draws/candidates", async (req, res) => {
    const postId = String(req.query.postId ?? "");
    const keywords = String(req.query.keywords ?? "")
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean);
    const trigger = keywords.length ? { type: "keyword" as const, keywords } : { type: "all" as const, keywords: [] };
    res.json({ count: postId ? (await services.drawCandidates(postId, trigger)).length : 0 });
  });

  api.post("/draws", async (req, res) => res.status(201).json(await services.draw(req.body)));
  api.post("/draws/:id/redraw", async (req, res) => {
    const d = db().draws.find((x) => x.id === req.params.id);
    if (!d) throw new HttpError(404, "추첨 기록을 찾을 수 없어요");
    res.json(await services.draw({ postId: d.postId, trigger: req.body.trigger ?? d.trigger, winnerCount: req.body.winnerCount ?? d.winnerCount, redrawId: d.id }));
  });

  /* 설정 */
  api.patch("/settings", (req, res) => {
    const s = db().settings;
    const body = req.body as Partial<Settings>;
    if (typeof body.dmPaused === "boolean") s.dmPaused = body.dmPaused;
    if (typeof body.replyPaused === "boolean") s.replyPaused = body.replyPaused;
    if (body.rateLimitPerHour !== undefined) {
      const n = Number(body.rateLimitPerHour);
      if (!Number.isInteger(n) || n < 1 || n > 1000) throw new HttpError(400, "시간당 최대 DM 수는 1부터 1000 사이의 정수로 넣어 주세요");
      s.rateLimitPerHour = n;
    }
    if (typeof body.publicBaseUrl === "string") {
      const v = body.publicBaseUrl.trim().replace(/\/$/, "");
      if (v && !isPublicHttpsUrl(v)) throw new HttpError(400, "공개 주소는 https:// 로 시작하는 주소로 넣어 주세요 (예: https://dm.내도메인.com)");
      s.publicBaseUrl = v;
    }
    // 안전 장치: 답글 간격·시간당 답글 수·DM 나눠 보내기
    const int = (v: unknown, min: number, max: number, msg: string) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, msg);
      return n;
    };
    const dMin = body.replyDelayMinSec !== undefined ? int(body.replyDelayMinSec, 0, 3600, "답글 간격은 0초부터 3600초 사이로 넣어 주세요") : s.replyDelayMinSec;
    const dMax = body.replyDelayMaxSec !== undefined ? int(body.replyDelayMaxSec, 0, 3600, "답글 간격은 0초부터 3600초 사이로 넣어 주세요") : s.replyDelayMaxSec;
    if (dMin > dMax) throw new HttpError(400, "답글 간격의 최소값이 최대값보다 클 수 없어요");
    s.replyDelayMinSec = dMin;
    s.replyDelayMaxSec = dMax;
    if (body.replyPerHour !== undefined) s.replyPerHour = int(body.replyPerHour, 1, 200, "시간당 최대 답글 수는 1부터 200 사이의 정수로 넣어 주세요");
    if (typeof body.dmSpread === "boolean") s.dmSpread = body.dmSpread;
    if (body.retentionDays !== undefined) {
      const n = Number(body.retentionDays);
      if (!RETENTION_OPTIONS.some((x) => x === n)) throw new HttpError(400, "기록 보관 기간을 다시 골라 주세요");
      s.retentionDays = n;
      cleanUp();
    }
    // 직접 답글을 다시 켜면 자동 멈춤 표시를 지워요
    if (body.replyPaused === false) s.risk.autoPausedReplies = false;
    if (body.alerts && typeof body.alerts === "object") patchAlerts(s, body.alerts);
    store.changed();
    res.json(publicSettings(s));
  });

  /** 메일 알림 설정 — 앱 비밀번호는 받기만 하고 내보내지 않아요 */
  function patchAlerts(s: Settings, a: Partial<Settings["alerts"]>) {
    const cur = s.alerts;
    let credsChanged = false;
    if (typeof a.gmailUser === "string") {
      const v = a.gmailUser.trim().toLowerCase();
      if (v && !isEmail(v)) throw new HttpError(400, "Gmail 주소를 확인해 주세요 (예: name@gmail.com)");
      if (v !== cur.gmailUser) {
        credsChanged = true;
        // 다른 계정으로 바꾸면 예전 계정의 앱 비밀번호는 쓰지 않아요
        cur.gmailAppPassword = undefined;
      }
      cur.gmailUser = v;
      // 주소를 지우면 앱 비밀번호도 함께 지워요
      if (!v) cur.gmailAppPassword = undefined;
    }
    if (typeof a.gmailAppPassword === "string") {
      const v = a.gmailAppPassword.replace(/\s/g, "");
      if (v && !/^[a-z0-9]{16}$/i.test(v)) throw new HttpError(400, "앱 비밀번호는 16자리예요. Google에서 받은 그대로 붙여 넣어 주세요 (띄어쓰기는 괜찮아요)");
      if (v) {
        cur.gmailAppPassword = v;
        credsChanged = true;
      }
    }
    if (typeof a.to === "string") {
      const v = a.to.trim();
      if (v && !isEmail(v)) throw new HttpError(400, "받는 주소를 확인해 주세요");
      cur.to = v;
    }
    if (credsChanged) {
      cur.lastError = undefined;
      cur.lastErrorAt = undefined;
    }
    if (typeof a.email === "boolean") {
      if (a.email && !mailCreds(s)) throw new HttpError(400, "먼저 Gmail 주소와 앱 비밀번호를 넣어 주세요");
      cur.email = a.email;
    }
    // 계정을 다 지우면 알림도 꺼요
    if (!mailCreds(s)) cur.email = false;
  }

  /* 테스트 메일 */
  api.post("/alerts/test", async (_req, res) => {
    const creds = mailCreds(db().settings);
    if (!creds) throw new HttpError(400, "먼저 Gmail 주소와 앱 비밀번호를 넣어 주세요");
    try {
      await notifier.test();
    } catch (e) {
      throw new HttpError(502, mailError(e));
    }
    res.json({ ok: true, to: creds.to });
  });

  /* 제한 신호 — 문제가 해결됐다고 판단하면 기록을 지워 원래 속도로 돌아가요 */
  api.post("/risk/reset", (_req, res) => {
    const s = db().settings;
    if (s.risk.autoPausedReplies) s.replyPaused = false;
    s.risk = { signals: [] };
    store.changed();
    res.json(publicSettings(s));
  });

  /* AI 문구 변형 (ANTHROPIC_API_KEY가 있을 때만) */
  api.post("/ai/variants", async (req, res) => {
    const text = String(req.body?.text ?? "").trim();
    if (!text) throw new HttpError(400, "먼저 DM 문구를 넣어 주세요");
    if (glen(text) > LIMITS.dmText) throw new HttpError(400, `DM 문구는 ${LIMITS.dmText}자까지 쓸 수 있어요`);
    try {
      res.json({ variants: await generateVariants(text, Number(req.body?.count ?? 3)) });
    } catch (e) {
      if (e instanceof AiError) throw new HttpError(e.status, e.message);
      throw e;
    }
  });

  /* ───────────── 단체 DM (24시간 안에 반응한 팬에게만) ───────────── */

  /** 지금 보낼 수 있는 팬 — 마지막으로 DM을 보내거나 버튼을 누른 지 24시간이 안 된 팬 */
  const audience = () => {
    const t = now();
    return Object.values(db().contacts)
      .filter((c) => engine.inWindow(c.userId, t) && !engine.optedOut(c.userId))
      .sort((a, b) => b.lastInboundAt - a.lastInboundAt)
      .map((c) => ({ ...c, expiresAt: c.lastInboundAt + MESSAGING_WINDOW_MS }));
  };

  api.get("/broadcasts/audience", (_req, res) => {
    const list = audience();
    res.json({ count: list.length, contacts: list.slice(0, 50) });
  });

  api.get("/broadcasts", (_req, res) => {
    const ds = db().deliveries;
    res.json(
      [...db().broadcasts].reverse().map((b) => {
        const mine = ds.filter((d) => d.automationId === `bc:${b.id}`);
        const old = archivedStats(db(), `bc:${b.id}`);
        return {
          ...b,
          sent: mine.filter((d) => d.status === "sent").length + old.sent,
          failed: mine.filter((d) => d.status === "failed").length + old.failed,
          skipped: mine.filter((d) => d.status === "skipped").length + old.skipped,
          pending: mine.filter((d) => d.status === "queued" || d.status === "retrying").length,
          clicks: db().clicks.filter((c) => c.automationId === `bc:${b.id}`).length + old.clicks,
        };
      }),
    );
  });

  api.post("/broadcasts", (req, res) => {
    const text = String(req.body?.text ?? "").trim();
    const rawButtons: unknown[] = Array.isArray(req.body?.buttons) ? req.body.buttons : [];
    const buttons: DMButton[] = rawButtons.slice(0, 5).map((x) => {
      const b = (x ?? {}) as Partial<DMButton>;
      return { id: String(b.id || uid("btn")), title: String(b.title ?? "").trim(), url: normalizeUrl(String(b.url ?? "").trim()) };
    });
    const errs = validateMessage({ format: "text", text, buttons, cards: [] }, { allowCarousel: false, maxButtons: LIMITS.buttonsPerMessage, label: "" });
    if (errs.length) throw new HttpError(400, errs[0], errs);
    const targets = audience();
    if (!targets.length) throw new HttpError(400, "지금 보낼 수 있는 팬이 없어요. 24시간 안에 DM을 보내거나 버튼을 누른 팬에게만 보낼 수 있어요");
    const b: Broadcast = { id: uid("bc"), text, buttons, createdAt: now(), total: targets.length };
    db().broadcasts.push(b);
    engine.enqueueBroadcast(
      b,
      targets.map((c) => c.userId),
    );
    void engine.tick();
    res.status(201).json(b);
  });

  /* ───────────── 데모 시뮬레이터 ───────────── */

  const demoOnly = (_req: Request, _res: Response, next: NextFunction) => {
    if (db().account?.mode !== "demo") throw new HttpError(400, "데모 모드에서만 쓸 수 있어요");
    next();
  };
  const fanOf = (id: string) => {
    const f = db().demo.fans.find((x) => x.id === id);
    if (!f) throw new HttpError(404, "팬을 찾을 수 없어요");
    return f;
  };

  api.get("/demo", demoOnly, (_req, res) => {
    res.json({ ...db().demo, inbox: db().demo.inbox.slice(-300), replies: db().demo.replies.slice(-100) });
  });

  /** 시뮬레이터: 댓글 하나가 실제로 어떻게 됐는지 (보냄·실패·예약 대기·한도 대기) */
  const commentOutcome = (commentId: string) => {
    const d = db()
      .deliveries.filter((x) => x.commentId === commentId && x.kind !== "reply")
      .at(-1);
    if (!d) return {};
    const q = db().queue.find((x) => x.deliveryId === d.id);
    if (d.status === "sent") return { outcome: "sent" as const, kind: d.kind };
    if (d.status === "failed") return { outcome: "failed" as const, error: d.error };
    if (q && q.notBefore > now()) return { outcome: d.status === "retrying" ? ("retrying" as const) : ("held" as const), at: q.notBefore, error: d.error };
    return { outcome: "queued" as const };
  };

  api.post("/demo/comment", demoOnly, async (req, res) => {
    const fan = fanOf(req.body.fanId);
    const commentId = uid("c");
    const r = await engine.handleComment({
      id: commentId,
      postId: req.body.postId,
      userId: req.body.asOwner ? db().account!.igUserId! : fan.id,
      username: req.body.asOwner ? db().account!.username! : fan.username,
      text: String(req.body.text ?? ""),
      createdAt: now(),
    });
    await engine.tick();
    res.json({ ...r, ...(r.automationId && !r.skipped ? commentOutcome(commentId) : {}) });
  });

  api.post("/demo/comments/bulk", demoOnly, async (req, res) => {
    const count = Math.max(1, Math.min(200, Number(req.body.count ?? 20)));
    const fans = db().demo.fans;
    for (let i = 0; i < count; i++) {
      const fan = fans[Math.floor(Math.random() * fans.length)];
      await engine.handleComment({
        id: uid("c"),
        postId: req.body.postId,
        userId: fan.id,
        username: fan.username,
        text: req.body.text || randomSampleComment(),
        createdAt: now(),
      });
    }
    await engine.tick();
    res.json({ ok: true });
  });

  api.post("/demo/postback", demoOnly, async (req, res) => {
    const fan = fanOf(req.body.fanId);
    // 인스타그램처럼 팬이 누른 버튼 이름이 팬의 메시지로 보여요
    db().demo.inbox.push({ id: uid("dm"), fanId: fan.id, from: "fan", createdAt: now(), text: String(req.body.title ?? "") });
    res.json(await engine.handlePostback(fan.id, fan.username, String(req.body.payload ?? "")));
  });

  api.post("/demo/message", demoOnly, async (req, res) => {
    const fan = fanOf(req.body.fanId);
    db().demo.inbox.push({
      id: uid("dm"),
      fanId: fan.id,
      from: "fan",
      createdAt: now(),
      text: req.body.text,
      sharedPostId: req.body.sharedPostId,
    });
    store.changed();
    const r = await engine.handleMessage(fan.id, fan.username, {
      text: req.body.text,
      sharedPostId: req.body.sharedPostId,
      storyReply: !!req.body.storyReply,
      storyMention: !!req.body.storyMention,
    });
    await engine.tick();
    res.json(r);
  });

  api.post("/demo/read", demoOnly, (req, res) => {
    const fan = fanOf(req.body.fanId);
    for (const m of db().demo.inbox) if (m.fanId === fan.id && m.from === "business" && !m.readAt) m.readAt = now();
    engine.handleRead(fan.id, now());
    store.changed();
    res.json({ ok: true });
  });

  api.post("/demo/click", demoOnly, (req, res) => {
    const m = String(req.body.url ?? "").match(/\/r\/([^/]+)\/([^/?#]+)/);
    const url = m ? engine.recordClick(decodeURIComponent(m[1]), decodeURIComponent(m[2])) : null;
    res.json({ url });
  });

  api.patch("/demo/fans/:id", demoOnly, (req, res) => {
    const fan = fanOf(String(req.params.id));
    if (typeof req.body.following === "boolean") fan.following = req.body.following;
    if (typeof req.body.restricted === "boolean") fan.restricted = req.body.restricted;
    store.changed();
    res.json(fan);
  });

  /** 새 게시물 올리기 (다음 게시물 자동화 체험) */
  api.post("/demo/posts", demoOnly, (req, res) => {
    const emojis = ["🌿", "🍰", "📸", "🎧", "👟", "🕯️", "🍋"];
    const p: Post = {
      id: uid("post"),
      caption: String(req.body.caption || "새 게시물이에요 ✨"),
      mediaType: "REELS",
      emoji: emojis[Math.floor(Math.random() * emojis.length)],
      permalink: `https://instagram.com/p/${uid()}`,
      timestamp: now(),
      commentsCount: 0,
      restricted: !!req.body.restricted,
    };
    db().posts.unshift(p);
    store.changed();
    res.status(201).json(p);
  });

  api.patch("/demo/posts/:id", demoOnly, (req, res) => {
    const p = db().posts.find((x) => x.id === String(req.params.id));
    if (!p) throw new HttpError(404, "게시물을 찾을 수 없어요");
    if (typeof req.body.restricted === "boolean") p.restricted = req.body.restricted;
    store.changed();
    res.json(p);
  });

  /** 제한 신호 체험: 인스타그램이 발송을 제한했다고 가정해요 */
  api.post("/demo/risk-signal", demoOnly, (_req, res) => {
    engine.registerRisk("체험: 인스타그램이 잠시 발송을 제한했어요", { dedupe: false });
    res.json({ level: engine.riskLevel(), settings: publicSettings(db().settings) });
  });

  /** 시간 여행: 예약 발송을 바로 확인하고 싶을 때 */
  api.post("/demo/fire-schedules", demoOnly, async (_req, res) => {
    for (const a of db().automations) {
      if (a.sendMode === "scheduled" && a.schedule && !a.schedule.firedAt) {
        a.schedule.at = now();
        engine.reschedule(a);
      }
    }
    await engine.tick();
    res.json({ ok: true });
  });

  app.use("/api", api);

  // 오류 응답
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if ((err as { type?: string })?.type === "entity.too.large") {
      res.status(413).json({ error: "파일이 너무 커요 (최대 8MB)", details: ["파일이 너무 커요 (최대 8MB)"] });
      return;
    }
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message, details: err.details ?? [err.message] });
      return;
    }
    const status = (err as { status?: number; statusCode?: number })?.status ?? (err as { statusCode?: number })?.statusCode;
    if (typeof status === "number" && status >= 400 && status < 500) {
      const msg = status === 404 ? "찾을 수 없어요" : "잘못된 요청이에요";
      res.status(status).json({ error: msg, details: [msg] });
      return;
    }
    console.error(err);
    res.status(500).json({ error: "서버 오류가 발생했어요", details: [String((err as Error)?.message ?? err)] });
  });

  /* ───────────── 주기 작업 ───────────── */

  async function refreshTokenIfNeeded() {
    const acc = db().account;
    if (acc?.mode !== "live" || !acc.accessToken || !acc.tokenExpiresAt) return;
    if (acc.tokenExpiresAt - now() > 7 * DAY) return;
    const r = await refreshToken(acc.accessToken).catch(() => null);
    if (r) {
      acc.accessToken = r.token;
      acc.tokenExpiresAt = now() + r.expiresIn * 1000;
    } else if (acc.tokenExpiresAt < now()) {
      engine.markNeedsReauth();
    }
    store.changed();
  }

  /** 보관 기간이 지난 기록 정리 (데모의 가상 기록은 그대로 둬요) */
  function cleanUp() {
    if (db().account?.mode !== "live") return;
    try {
      const n = pruneRecords(store, now());
      if (n) console.log(`[retention] 보관 기간이 지난 기록 ${n}건을 정리했어요`);
    } catch (e) {
      console.error("[retention]", e); // 정리에 실패해도 발송은 계속해요
    }
  }

  function start() {
    cleanUp();
    void engine.resumeBatches().catch((e) => console.error("[batch resume]", e));
    const t1 = setInterval(() => void engine.tick().catch((e) => console.error("[tick]", e)), 1000);
    const t2 = setInterval(() => void refreshTokenIfNeeded(), 6 * HOUR);
    void refreshTokenIfNeeded();
    const t3 = setInterval(cleanUp, HOUR);
    return () => {
      clearInterval(t1);
      clearInterval(t2);
      clearInterval(t3);
    };
  }

  return { app, engine, services, start, auth };
}
