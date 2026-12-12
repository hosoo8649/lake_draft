import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { config } from "./config";
import type { Store } from "./store";

/*
 * 관리 화면·API 보호
 * - 이 PC의 브라우저(localhost)에서 열면 그대로 쓸 수 있어요.
 * - 터널·다른 기기처럼 바깥에서 들어오면 관리자 비밀번호로 로그인해야 해요.
 * - 상태를 바꾸는 요청은 X-AutoDM 헤더가 있어야 해요 (다른 웹사이트가 몰래 보내는 요청 차단).
 */

const COOKIE = "autodm_session";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const FORWARD_HEADERS = ["x-forwarded-for", "x-forwarded-host", "forwarded", "cf-connecting-ip", "x-real-ip", "true-client-ip"];

function hostnameOf(v: string | undefined): string | null {
  if (!v) return null;
  try {
    return new URL(v.includes("://") ? v : `http://${v}`).hostname;
  } catch {
    return null;
  }
}

/** 이 PC에서 직접 연 요청인지 */
export function isLocalRequest(req: Request): boolean {
  if (!config.localBypass) return false;
  const ra = req.socket.remoteAddress ?? "";
  const loopback = ra === "127.0.0.1" || ra === "::1" || ra === "::ffff:127.0.0.1";
  if (!loopback) return false;
  if (FORWARD_HEADERS.some((h) => req.headers[h])) return false;
  const host = hostnameOf(req.headers.host);
  if (!host || !LOCAL_HOSTS.has(host)) return false;
  // 브라우저가 보낸 출처가 바깥 주소면 터널을 거친 요청이에요
  for (const h of [req.headers.origin, req.headers.referer]) {
    const o = hostnameOf(typeof h === "string" ? h : undefined);
    if (o && !LOCAL_HOSTS.has(o)) return false;
  }
  return true;
}

/**
 * 비밀번호 시도 횟수를 세는 기준 주소.
 * 프록시(Caddy·cloudflared)는 X-Forwarded-For 끝에 실제 접속 주소를 붙여요 → 맨 끝 값을 써요.
 * 앞쪽 값이나 CF-Connecting-IP는 접속하는 사람이 마음대로 넣을 수 있어서 믿지 않아요.
 */
function clientIp(req: Request): string {
  const xff = String(req.headers["x-forwarded-for"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return xff.at(-1) ?? req.socket.remoteAddress ?? "";
}

function ensureSecrets(store: Store): { password: string; secret: string; fromEnv: boolean } {
  const db = store.db;
  if (!db.auth) {
    db.auth = {
      password: crypto.randomBytes(9).toString("base64url"),
      secret: crypto.randomBytes(32).toString("hex"),
    };
    store.changed();
  }
  return { password: config.adminPassword || db.auth.password, secret: db.auth.secret, fromEnv: !!config.adminPassword };
}

/** 세션 값에 비밀번호도 넣어요 → .env에서 비밀번호를 바꾸면 기존 로그인이 풀려요 */
function sessionValue(secret: string, password: string): string {
  return crypto.createHmac("sha256", secret).update(`autodm-admin-v2|${password}`).digest("hex");
}

function readCookie(req: Request, name: string): string | undefined {
  const raw = req.headers.cookie ?? "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return undefined;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function createAuth(store: Store) {
  const attempts = new Map<string, { n: number; until: number }>();

  const isAuthed = (req: Request): boolean => {
    if (isLocalRequest(req)) return true;
    const { secret, password } = ensureSecrets(store);
    const c = readCookie(req, COOKIE);
    return !!c && safeEqual(c, sessionValue(secret, password));
  };

  /** /api 보호: 로그인 확인 + 상태를 바꾸는 요청은 전용 헤더 필요 */
  const guardApi = (req: Request, res: Response, next: NextFunction) => {
    const open = req.path === "/login" || req.path === "/session";
    if (req.method !== "GET" && req.method !== "HEAD" && req.headers["x-autodm"] !== "1") {
      res.status(403).json({ error: "허용되지 않은 요청이에요", details: ["허용되지 않은 요청이에요"] });
      return;
    }
    if (open || isAuthed(req)) return next();
    res.status(401).json({ error: "로그인이 필요해요", details: ["로그인이 필요해요"] });
  };

  const guardPage = (req: Request, res: Response, next: NextFunction) => {
    if (isAuthed(req)) return next();
    res.status(401).send("로그인이 필요해요. 캐롤DM 화면에서 관리자 비밀번호로 로그인한 뒤 다시 시도해 주세요.");
  };

  // 전체 실패 횟수 — 많으면 모든 시도를 천천히 받아요 (막아 버리면 남이 관리자를 못 들어오게 만들 수 있어요)
  let globalFails: number[] = [];
  const login = async (req: Request, res: Response) => {
    const ip = clientIp(req);
    const now = Date.now();
    for (const [k, v] of attempts) if (v.until + 86_400_000 <= now) attempts.delete(k);
    globalFails = globalFails.filter((t) => t > now - 60_000);
    const a = attempts.get(ip);
    if (a && a.n >= 5 && a.until > now) {
      res.status(429).json({ error: "잠시 뒤 다시 시도해 주세요", details: ["비밀번호를 여러 번 틀렸어요. 잠시 뒤 다시 시도해 주세요"] });
      return;
    }
    if (globalFails.length >= 20) await new Promise((r) => setTimeout(r, 2000));
    const { password, secret } = ensureSecrets(store);
    const given = String((req.body as { password?: string })?.password ?? "");
    if (!safeEqual(given, password)) {
      // 같은 곳에서 계속 틀리면 기다리는 시간이 1분 → 2분 → … 최대 1시간으로 늘어요
      const n = (a?.n ?? 0) + 1;
      const wait = n >= 5 ? Math.min(60_000 * 2 ** (n - 5), 3_600_000) : 60_000;
      if (attempts.size < 10_000) attempts.set(ip, { n, until: now + wait });
      globalFails.push(now);
      res.status(401).json({ error: "비밀번호가 맞지 않아요", details: ["비밀번호가 맞지 않아요"] });
      return;
    }
    attempts.delete(ip);
    const secure = req.secure || req.headers["x-forwarded-proto"] === "https";
    res.setHeader(
      "Set-Cookie",
      `${COOKIE}=${sessionValue(secret, password)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 3600}${secure ? "; Secure" : ""}`,
    );
    res.json({ ok: true });
  };

  const session = (req: Request, res: Response) => {
    res.json({ authenticated: isAuthed(req), local: isLocalRequest(req) });
  };

  /** 비밀번호 보기·바꾸기 (로그인한 사람만) */
  const passwordInfo = () => {
    const { password, fromEnv } = ensureSecrets(store);
    return { password: fromEnv ? null : password, fromEnv };
  };
  const rotate = () => {
    // 비밀번호와 로그인 세션을 모두 새로 만들어요
    store.db.auth = { password: crypto.randomBytes(9).toString("base64url"), secret: crypto.randomBytes(32).toString("hex") };
    store.changed();
    return passwordInfo();
  };

  return { guardApi, guardPage, login, session, passwordInfo, rotate, ensureSecrets: () => ensureSecrets(store) };
}
