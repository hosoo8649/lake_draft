import fs from "node:fs";
import path from "node:path";
import express from "express";
import { createApp } from "./app";
import { config, liveConfigured, unifiedLogin } from "./config";
import { Store } from "./store";

// 같은 데이터 파일로 캐롤DM이 두 개 돌면 같은 팬에게 DM이 두 번 가요 → 잠금 파일로 하나만 켜지게 해요
const lockFile = `${config.dataFile}.lock`;
function takeLock() {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(lockFile, String(process.pid), { flag: "wx" });
    return;
  } catch {
    const pid = Number(fs.readFileSync(lockFile, "utf8"));
    let alive = false;
    try {
      if (pid && pid !== process.pid) {
        process.kill(pid, 0);
        alive = true;
      }
    } catch (e) {
      // EPERM: 다른 계정의 프로세스가 살아 있어요 · ESRCH: 이미 끝났어요
      alive = (e as NodeJS.ErrnoException).code === "EPERM";
    }
    if (alive) {
      console.error(`
  ✖ 캐롤DM이 이미 실행 중이에요 (프로세스 ${pid}). 같은 데이터로 두 번 켜면 DM이 두 번 나가요.
    먼저 켜 둔 캐롤DM을 끄거나, 꺼졌는데 이 메시지가 나오면 ${lockFile} 파일을 지워 주세요.
`);
      process.exit(1);
    }
    fs.writeFileSync(lockFile, String(process.pid));
  }
}
takeLock();
const releaseLock = () => {
  try {
    if (Number(fs.readFileSync(lockFile, "utf8")) === process.pid) fs.unlinkSync(lockFile);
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
const { app, start, auth } = createApp(store);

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
  const shown = fromEnv ? "(.env의 ADMIN_PASSWORD)" : process.stdout.isTTY ? password : "(설정 › 관리자 비밀번호에서 확인하거나 .env에 ADMIN_PASSWORD를 넣어 주세요)";
  console.log(`  ▶ 관리자 비밀번호: ${shown}${config.localBypass ? "  — 이 컴퓨터의 localhost에서는 필요 없어요" : ""}`);
  if (fromEnv && config.adminPassword.length < 12) console.warn("  ⚠ ADMIN_PASSWORD가 짧아요. 서버에 올릴 때는 12자 이상으로 정해 주세요.");
  console.log(`  ▶ 데이터 파일: ${config.dataFile}`);
  console.log(`  ▶ 실제 인스타그램 연동: ${liveConfigured() ? (unifiedLogin() ? "사용 가능 (통합 로그인)" : "사용 가능 (Instagram 로그인)") : "미설정 (.env의 IG_APP_ID / IG_APP_SECRET) — 데모 모드로 체험할 수 있어요"}`);
  if (config.publicBaseUrl) console.log(`  ▶ 웹훅 주소: ${config.publicBaseUrl}/webhooks/instagram`);
  console.log("");
});

function shutdown() {
  stop();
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
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
