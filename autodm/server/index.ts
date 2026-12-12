import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { createApp } from "./app";
import { config, liveConfigured, unifiedLogin } from "./config";
import { Store } from "./store";

// 같은 데이터 파일로 캐롤DM이 두 개 돌면 같은 팬에게 DM이 두 번 가요 → 잠금 파일로 하나만 켜지게 해요
const lockFile = `${config.dataFile}.lock`;
/** 컴퓨터가 켜진 시각(초) — 재부팅 뒤에 남은 잠금은 예전 것이라 무시해요 (그 사이 같은 프로세스 번호를 다른 프로그램이 쓸 수 있어요) */
const bootAt = () => Math.round(Date.now() / 1000 - os.uptime());

function lockHolderAlive(lock: { pid?: number; boot?: number }): boolean {
  const pid = Number(lock.pid);
  if (!pid || pid === process.pid) return false;
  if (typeof lock.boot === "number" && Math.abs(lock.boot - bootAt()) > 120) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    // EPERM: 다른 계정의 프로세스가 그 번호를 쓰고 있어요 · ESRCH: 이미 끝났어요
    if ((e as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  // 리눅스에서는 그 프로세스가 정말 캐롤DM인지도 확인해요
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    return cmd.includes("server/index.ts");
  } catch {
    return true; // 확인할 수 없으면(Windows 등) 살아 있는 걸로 봐요
  }
}

function takeLock() {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const mine = JSON.stringify({ pid: process.pid, boot: bootAt() });
  try {
    fs.writeFileSync(lockFile, mine, { flag: "wx" });
    return;
  } catch {
    const raw = fs.readFileSync(lockFile, "utf8").trim();
    let lock: { pid?: number; boot?: number } = {};
    try {
      lock = raw.startsWith("{") ? JSON.parse(raw) : { pid: Number(raw) };
    } catch {
      /* 깨진 잠금 파일은 예전 것으로 봐요 */
    }
    if (lockHolderAlive(lock)) {
      console.error(`
  ✖ 캐롤DM이 이미 실행 중이에요 (프로세스 ${lock.pid}). 같은 데이터로 두 번 켜면 DM이 두 번 나가요.
    먼저 켜 둔 캐롤DM을 끄거나, 꺼졌는데 이 메시지가 나오면 ${lockFile} 파일을 지워 주세요.
`);
      process.exit(1);
    }
    fs.writeFileSync(lockFile, mine);
  }
}
takeLock();
const releaseLock = () => {
  try {
    if (JSON.parse(fs.readFileSync(lockFile, "utf8")).pid === process.pid) fs.unlinkSync(lockFile);
  } catch {
    /* 이미 없어요 */
  }
};
process.on("exit", releaseLock);

let store: Store;
try {
  store = new Store(config.dataFile);
} catch (e) {
  console.error(`
  ✖ ${(e as Error).message}
`);
  process.exit(1);
}
const { app, start, auth, engine } = createApp(store);

// 빌드된 웹 화면 제공 (npm run build 후 npm start)
const dist = path.resolve("dist");
if (fs.existsSync(path.join(dist, "index.html"))) {
  app.use(express.static(dist));
  // root 옵션: 설치 경로에 점(.)으로 시작하는 폴더(예: .claude)가 있어도 숨김 파일로 막히지 않게
  app.get(/^\/(?!api|r\/|webhooks|auth|uploads).*/, (_req, res) => res.sendFile("index.html", { root: dist }));
}

let stop = () => {};
// 포트를 실제로 열고 난 뒤에야 발송을 시작해요 (포트가 이미 쓰이면 바로 끝내요)
const server = app.listen(config.port, config.host, (err?: Error) => {
  if (err) {
    console.error(`\n  ✖ ${config.host}:${config.port}를 열지 못했어요: ${err.message}\n    다른 프로그램(또는 이미 켜 둔 캐롤DM)이 이 포트를 쓰고 있는지 확인해 주세요.\n`);
    process.exit(1);
  }
  stop = start();
  const { password, fromEnv } = auth.ensureSecrets();
  console.log(`\n  ▶ 캐롤DM 서버: http://localhost:${config.port}  (${config.host === "127.0.0.1" ? "이 컴퓨터에서만 접속" : `${config.host}에서 접속 허용`})`);
  // 비밀번호는 직접 보는 터미널에만 보여 줘요 (서버 로그에 남지 않게)
  // 서버(NODE_ENV=production)에서는 로그(journald)에 남지 않게 터미널에서만 보여 줘요
  const visible = process.stdout.isTTY || process.env.NODE_ENV !== "production";
  const shown = fromEnv ? "(.env의 ADMIN_PASSWORD)" : visible ? password : "(.env에 ADMIN_PASSWORD를 넣어 주세요)";
  console.log(`  ▶ 관리자 비밀번호: ${shown}${config.localBypass ? "  — 이 컴퓨터의 localhost에서는 필요 없어요" : ""}`);
  if (fromEnv && config.adminPassword.length < 12) console.warn("  ⚠ ADMIN_PASSWORD가 짧아요. 서버에 올릴 때는 12자 이상으로 정해 주세요.");
  console.log(`  ▶ 데이터 파일: ${config.dataFile}`);
  console.log(`  ▶ 실제 인스타그램 연동: ${liveConfigured() ? (unifiedLogin() ? "사용 가능 (통합 로그인)" : "사용 가능 (Instagram 로그인)") : "미설정 (.env의 IG_APP_ID / IG_APP_SECRET) — 데모 모드로 체험할 수 있어요"}`);
  if (config.publicBaseUrl) console.log(`  ▶ 웹훅 주소: ${config.publicBaseUrl}/webhooks/instagram`);
  console.log("");
});

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  stop();
  // 지금 보내고 있는 DM이 끝날 때까지 잠깐 기다렸다가 저장해요 (안 그러면 다시 켤 때 같은 DM을 또 보내요)
  await Promise.race([engine.idle(), new Promise((r) => setTimeout(r, 16_000))]);
  try {
    store.flush();
  } catch (e) {
    console.error("[store] 끄기 전에 저장하지 못했어요:", (e as Error).message);
  }
  // 실시간 갱신(SSE)처럼 열려 있는 연결이 있어도 바로 끝나도록
  server.closeAllConnections();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
