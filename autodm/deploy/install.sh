#!/usr/bin/env bash
#
# 캐롤DM 서버 설치 (Ubuntu 22.04 / 24.04)
# Oracle Cloud 평생 무료 서버를 기준으로 만들었고, 다른 우분투 서버(구글 클라우드 무료 서버 등)에서도 동작해요.
#
#   curl -fsSL https://raw.githubusercontent.com/hosoo8649/lake_draft/main/autodm/deploy/install.sh \
#     | sudo bash -s -- --domain 이름.duckdns.org --ig-app-id … --ig-app-secret … --ig-config-id …
#
# 하는 일: Node.js·Caddy 설치 → 캐롤DM 내려받기·빌드 → 24시간 실행(systemd, 꺼지면 다시 켜짐)
#          → HTTPS 주소(Caddy가 인증서를 자동으로 받아요) → 방화벽 80·443 열기 → 매일 데이터 백업
# 다시 실행해도 괜찮아요: 데이터와 이미 정한 비밀번호는 그대로 두고, 넘긴 값만 바꿔요.
#
set -euo pipefail

# ───────────── 설정 ─────────────

REPO_URL="${REPO_URL:-https://github.com/hosoo8649/lake_draft.git}"
BRANCH="${BRANCH:-main}"
DOMAIN="${DOMAIN:-}"
EMAIL="${EMAIL:-}"
IG_APP_ID="${IG_APP_ID:-}"
IG_APP_SECRET="${IG_APP_SECRET:-}"
IG_CONFIG_ID="${IG_CONFIG_ID:-}"

# 점검용: 시스템 경로 앞에 붙일 폴더 (비워 두면 실제 시스템에 설치)
ROOT="${CAROLDM_ROOT:-}"

APP_USER=caroldm
APP_HOME="$ROOT/opt/caroldm"
APP_DIR="$APP_HOME/app"
WORK_DIR="$APP_DIR/autodm"
DATA_DIR="$ROOT/var/lib/caroldm"
ENV_DIR="$ROOT/etc/caroldm"
ENV_FILE="$ENV_DIR/caroldm.env"
UNIT_FILE="$ROOT/etc/systemd/system/caroldm.service"
CADDY_FILE="$ROOT/etc/caddy/Caddyfile"
BACKUP_CRON="$ROOT/etc/cron.daily/caroldm-backup"
UPDATE_BIN="$ROOT/usr/local/bin/caroldm-update"
PORT=8787

usage() {
  cat <<'EOF'
캐롤DM 서버 설치

  sudo bash install.sh [옵션]

옵션
  --domain 주소         HTTPS로 열 주소 (예: carol.duckdns.org). 비우면 서버 IP로 만든 주소(1-2-3-4.sslip.io)를 써요
  --email 메일          인증서 만료 알림을 받을 메일 (선택)
  --ig-app-id 값        Meta 앱 ID (PC의 .env에 넣었던 IG_APP_ID)
  --ig-app-secret 값    Meta 앱 시크릿 코드 (IG_APP_SECRET)
  --ig-config-id 값     통합 로그인 구성 ID (IG_LOGIN_CONFIG_ID)
  --branch 이름         설치할 브랜치 (기본 main)
  -h, --help            이 도움말
EOF
}

say() { printf '\n\033[1;38;5;208m▶ %s\033[0m\n' "$*"; }
info() { printf '  %s\n' "$*"; }
warn() { printf '\033[1;33m  ! %s\033[0m\n' "$*"; }
die() { printf '\033[1;31m  ✗ %s\033[0m\n' "$*" >&2; exit 1; }
as_app() { runuser -u "$APP_USER" -- "$@"; }

# 무작위 문자열 (영문·숫자)
random() { LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c "$1"; }

# env 파일의 KEY=VALUE 를 바꾸거나 새로 넣어요 (값에 어떤 글자가 있어도 안전하게)
set_env() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp)"
  awk -v k="$key" -v v="$value" '
    BEGIN { done = 0 }
    index($0, k "=") == 1 { print k "=" v; done = 1; next }
    { print }
    END { if (!done) print k "=" v }
  ' "$ENV_FILE" >"$tmp"
  cat "$tmp" >"$ENV_FILE"
  rm -f "$tmp"
}

get_env() {
  [ -f "$ENV_FILE" ] || return 0
  awk -v k="$1" 'index($0, k "=") == 1 { v = substr($0, length(k) + 2) } END { print v }' "$ENV_FILE"
}

public_ip() {
  local u ip
  for u in https://api.ipify.org https://checkip.amazonaws.com https://ifconfig.me; do
    ip="$(curl -fsS --max-time 6 "$u" 2>/dev/null | tr -d '[:space:]')" || true
    if [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      echo "$ip"
      return 0
    fi
  done
  return 1
}

main() {
  # 파이프(curl … | bash)로 실행해도 안쪽 명령이 스크립트를 읽어 가지 않게
  exec </dev/null

while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    --email) EMAIL="${2:-}"; shift 2 ;;
    --ig-app-id) IG_APP_ID="${2:-}"; shift 2 ;;
    --ig-app-secret) IG_APP_SECRET="${2:-}"; shift 2 ;;
    --ig-config-id) IG_CONFIG_ID="${2:-}"; shift 2 ;;
    --branch) BRANCH="${2:-}"; shift 2 ;;
    -h | --help) usage; exit 0 ;;
    *) echo "알 수 없는 옵션: $1" >&2; usage >&2; exit 2 ;;
  esac
done

# ───────────── 1. 확인 ─────────────

say "1/9 설치 환경 확인"
if [ -z "$ROOT" ] && [ "$(id -u)" -ne 0 ]; then die "관리자 권한이 필요해요. 명령 앞에 sudo 를 붙여 주세요"; fi
if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  [ "${ID:-}" = "ubuntu" ] || warn "우분투가 아니에요 (${PRETTY_NAME:-알 수 없음}). 우분투 22.04·24.04를 권장해요"
fi
if [ -n "$DOMAIN" ]; then
  DOMAIN="${DOMAIN#https://}"
  DOMAIN="${DOMAIN#http://}"
  DOMAIN="${DOMAIN%%/*}"
  [[ "$DOMAIN" =~ ^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]] || die "주소 형식이 올바르지 않아요: $DOMAIN (예: carol.duckdns.org)"
fi
info "브랜치: $BRANCH"

# ───────────── 2. 메모리 (작은 서버에서 빌드가 멈추지 않게) ─────────────

say "2/9 메모리 확인"
mem_kb="$(awk '/MemTotal/ { print $2 }' /proc/meminfo 2>/dev/null || echo 0)"
swap_kb="$(awk '/SwapTotal/ { print $2 }' /proc/meminfo 2>/dev/null || echo 0)"
if [ -z "$ROOT" ] && [ "${mem_kb:-0}" -lt 2000000 ] && [ "${swap_kb:-0}" -eq 0 ]; then
  info "메모리가 작아서 2GB 스왑을 만들어요"
  fallocate -l 2G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=2048
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >>/etc/fstab
else
  info "충분해요"
fi

# ───────────── 3. 필요한 프로그램 ─────────────

say "3/9 필요한 프로그램 설치 (Node.js, Caddy)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git curl ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https >/dev/null

node_ok=0
if command -v node >/dev/null 2>&1; then
  node_major="$(node -p 'process.versions.node.split(".")[0]')"
  [ "$node_major" -ge 22 ] && node_ok=1
fi
if [ "$node_ok" -eq 0 ]; then
  info "Node.js 22를 설치해요"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
info "Node.js $(node -v)"

if ! command -v caddy >/dev/null 2>&1; then
  info "Caddy(HTTPS 담당)를 설치해요"
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' >/etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq
  apt-get install -y -qq caddy >/dev/null
fi
info "Caddy $(caddy version | awk '{ print $1 }')"

# ───────────── 4. 캐롤DM 내려받기·빌드 ─────────────

say "4/9 캐롤DM 내려받기·빌드 (몇 분 걸려요)"
if ! id "$APP_USER" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir "$APP_HOME" --shell /usr/sbin/nologin "$APP_USER"
fi
mkdir -p "$APP_HOME"
chown "$APP_USER:$APP_USER" "$APP_HOME"
if [ -d "$APP_DIR/.git" ]; then
  as_app git -C "$APP_DIR" remote set-url origin "$REPO_URL"
  as_app git -C "$APP_DIR" fetch -q --depth 1 origin "$BRANCH"
  as_app git -C "$APP_DIR" reset -q --hard FETCH_HEAD
else
  as_app git clone -q --depth 1 --branch "$BRANCH" "$REPO_URL" "$APP_DIR"
fi
info "코드: $(as_app git -C "$APP_DIR" log -1 --format='%h %s')"
as_app bash -c "cd '$WORK_DIR' && npm ci --no-audit --no-fund --loglevel=error && npx vite build --logLevel error"
info "빌드 완료"

# ───────────── 5. 설정 파일 ─────────────

say "5/9 설정 파일"
mkdir -p "$DATA_DIR/uploads" "$DATA_DIR/backups" "$ENV_DIR"
chown -R "$APP_USER:$APP_USER" "$DATA_DIR"
chmod 750 "$DATA_DIR"

if [ -z "$DOMAIN" ]; then
  DOMAIN="$(get_env CAROLDM_DOMAIN)"
fi
if [ -z "$DOMAIN" ]; then
  ip="$(public_ip)" || die "서버의 공인 IP를 알아내지 못했어요. --domain 으로 주소를 넣어 주세요"
  DOMAIN="${ip//./-}.sslip.io"
  info "주소를 따로 넣지 않아서 $DOMAIN 을 써요"
fi

if [ ! -f "$ENV_FILE" ]; then
  umask 077
  cat >"$ENV_FILE" <<EOF
# 캐롤DM 설정 — 바꾼 뒤에는: sudo systemctl restart caroldm
HOST=127.0.0.1
PORT=$PORT
DATA_FILE=/var/lib/caroldm/db.json
# 휴대폰·다른 PC에서 로그인할 때 쓰는 비밀번호
ADMIN_PASSWORD=$(random 16)
# 서버에서는 모든 접속에 비밀번호를 물어요 (localhost 무로그인 끄기)
ADMIN_LOCAL_BYPASS=false
# 날짜별 통계를 한국 시간으로
TZ=Asia/Seoul
# Meta 앱 웹훅 설정의 '확인 토큰'에 같은 값을 넣어요
WEBHOOK_VERIFY_TOKEN=$(random 24)

# Meta 앱 (PC의 .env와 같은 값)
IG_APP_ID=
IG_APP_SECRET=
IG_LOGIN_CONFIG_ID=

# 메일 알림 (선택) — 설정 화면에서 넣어도 돼요
GMAIL_USER=
GMAIL_APP_PASSWORD=
ALERT_EMAIL_TO=

# AI 문구 만들기 (선택)
ANTHROPIC_API_KEY=
EOF
  umask 022
  info "새로 만들었어요: /etc/caroldm/caroldm.env"
else
  info "기존 설정을 그대로 써요: /etc/caroldm/caroldm.env"
fi
# 예전에 만든 설정 파일에도 서버용 안전 설정을 넣어요 (직접 바꾼 값은 그대로)
[ -z "$(get_env ADMIN_LOCAL_BYPASS)" ] && set_env ADMIN_LOCAL_BYPASS false
[ -z "$(get_env TZ)" ] && set_env TZ Asia/Seoul
set_env CAROLDM_DOMAIN "$DOMAIN"
set_env CAROLDM_BRANCH "$BRANCH"
set_env PUBLIC_BASE_URL "https://$DOMAIN"
[ -n "$IG_APP_ID" ] && set_env IG_APP_ID "$IG_APP_ID"
[ -n "$IG_APP_SECRET" ] && set_env IG_APP_SECRET "$IG_APP_SECRET"
[ -n "$IG_CONFIG_ID" ] && set_env IG_LOGIN_CONFIG_ID "$IG_CONFIG_ID"
chown "root:$APP_USER" "$ENV_FILE"
chmod 640 "$ENV_FILE"

# ───────────── 6. 24시간 실행 (systemd) ─────────────

say "6/9 24시간 실행 등록"
mkdir -p "$(dirname "$UNIT_FILE")"
cat >"$UNIT_FILE" <<EOF
[Unit]
Description=캐롤DM (인스타그램 댓글 자동 DM)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$APP_USER
Group=$APP_USER
WorkingDirectory=/opt/caroldm/app/autodm
EnvironmentFile=/etc/caroldm/caroldm.env
Environment=NODE_ENV=production
ExecStart=/opt/caroldm/app/autodm/node_modules/.bin/tsx server/index.ts
Restart=always
RestartSec=5
NoNewPrivileges=true
# 데이터 파일(토큰·비밀번호 포함)을 이 계정만 읽을 수 있게
UMask=0077
PrivateTmp=true
ProtectSystem=full
ProtectHome=true
ReadWritePaths=/var/lib/caroldm

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable caroldm >/dev/null 2>&1
systemctl restart caroldm
info "켜는 중…"
ok=0
for _ in $(seq 1 40); do
  if curl -fsS -o /dev/null "http://127.0.0.1:$PORT/api/session" 2>/dev/null; then ok=1; break; fi
  sleep 1
done
[ "$ok" -eq 1 ] || die "캐롤DM이 켜지지 않았어요. 'sudo journalctl -u caroldm -n 50' 으로 이유를 확인해 주세요"
info "켜졌어요"

# ───────────── 7. HTTPS 주소 (Caddy) ─────────────

say "7/9 HTTPS 주소 ($DOMAIN)"
mkdir -p "$(dirname "$CADDY_FILE")"
if [ -f "$CADDY_FILE" ] && ! grep -q '# caroldm' "$CADDY_FILE"; then
  cp "$CADDY_FILE" "$CADDY_FILE.before-caroldm"
  info "원래 Caddyfile은 Caddyfile.before-caroldm 으로 보관했어요"
fi
{
  echo "# caroldm — install.sh가 만든 파일이에요"
  if [ -n "$EMAIL" ]; then
    printf '{\n\temail %s\n}\n\n' "$EMAIL"
  fi
  cat <<EOF
$DOMAIN {
	# 실시간 알림(/api/events)은 압축하지 않아야 바로바로 전달돼요
	@compress not path /api/events
	encode @compress zstd gzip
	header Strict-Transport-Security "max-age=31536000"
	reverse_proxy 127.0.0.1:$PORT
}
EOF
} >"$CADDY_FILE"
caddy validate --config "$CADDY_FILE" --adapter caddyfile >/dev/null 2>&1 || die "Caddy 설정이 올바르지 않아요: $CADDY_FILE"
systemctl enable caddy >/dev/null 2>&1
systemctl restart caddy

# ───────────── 8. 방화벽 (Oracle 우분투는 기본으로 80·443이 막혀 있어요) ─────────────

say "8/9 방화벽 80·443 열기"
if command -v iptables >/dev/null 2>&1; then
  for p in 80 443; do
    iptables -C INPUT -p tcp --dport "$p" -m state --state NEW -j ACCEPT 2>/dev/null ||
      iptables -I INPUT 1 -p tcp --dport "$p" -m state --state NEW -j ACCEPT
  done
  if command -v netfilter-persistent >/dev/null 2>&1; then
    netfilter-persistent save >/dev/null 2>&1 || warn "방화벽 규칙을 저장하지 못했어요 (다시 켜면 풀릴 수 있어요)"
  fi
fi
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q 'Status: active'; then
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
fi
info "서버 안쪽 방화벽은 열었어요 (Oracle 콘솔의 '보안 목록'도 열어야 해요 — 안내서 3단계)"

# ───────────── 9. 백업·업데이트 명령 ─────────────

say "9/9 매일 백업 · 업데이트 명령"
mkdir -p "$(dirname "$BACKUP_CRON")" "$(dirname "$UPDATE_BIN")"
cat >"$BACKUP_CRON" <<'EOF'
#!/bin/sh
# 캐롤DM 데이터를 매일 복사해 두고 14일 지난 것은 지워요
set -e
D=/var/lib/caroldm
[ -f "$D/db.json" ] || exit 0
mkdir -p "$D/backups"
cp "$D/db.json" "$D/backups/db-$(date +%F).json"
chmod 600 "$D/backups/db-$(date +%F).json"
find "$D/backups" -name 'db-*.json' -mtime +14 -delete
EOF
chmod 755 "$BACKUP_CRON"

cat >"$UPDATE_BIN" <<'EOF'
#!/usr/bin/env bash
# 캐롤DM을 최신 코드로 바꿔요:  sudo caroldm-update
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "sudo caroldm-update 로 실행해 주세요"; exit 1; }
BRANCH="$(awk 'index($0, "CAROLDM_BRANCH=") == 1 { print substr($0, 16) }' /etc/caroldm/caroldm.env | tail -n 1)"
BRANCH="${1:-${BRANCH:-main}}"
cd /opt/caroldm/app
echo "▶ $BRANCH 브랜치의 최신 코드를 받아요"
runuser -u caroldm -- git fetch -q --depth 1 origin "$BRANCH"
runuser -u caroldm -- git reset -q --hard FETCH_HEAD
runuser -u caroldm -- git log -1 --format='  %h %s'
echo "▶ 빌드 (몇 분 걸려요)"
runuser -u caroldm -- bash -c "cd /opt/caroldm/app/autodm && npm ci --no-audit --no-fund --loglevel=error && npx vite build --logLevel error"
[ -f /var/lib/caroldm/db.json ] && cp /var/lib/caroldm/db.json "/var/lib/caroldm/backups/db-before-update-$(date +%F-%H%M).json"
systemctl restart caroldm
echo "▶ 다시 켰어요"
EOF
chmod 755 "$UPDATE_BIN"
info "백업: /var/lib/caroldm/backups (매일, 14일 보관)"
info "업데이트: sudo caroldm-update"

# ───────────── 끝 ─────────────

https_ok=0
if [ -z "$ROOT" ]; then
  info "HTTPS 인증서를 받는 중… (최대 1분)"
  for _ in $(seq 1 30); do
    if curl -fsS -o /dev/null --max-time 5 --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/api/session" 2>/dev/null; then https_ok=1; break; fi
    sleep 2
  done
fi

ADMIN_PASSWORD_SHOWN="$(get_env ADMIN_PASSWORD)"
VERIFY_TOKEN_SHOWN="$(get_env WEBHOOK_VERIFY_TOKEN)"
IG_SET="$(get_env IG_APP_ID)"

printf '\n\033[1;32m━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\033[0m\n'
printf '\033[1;32m  캐롤DM 설치를 마쳤어요\033[0m\n\n'
printf '  주소            https://%s\n' "$DOMAIN"
printf '  관리자 비밀번호  %s\n\n' "$ADMIN_PASSWORD_SHOWN"
printf '  Meta 앱에 넣을 값\n'
printf '    리디렉션 URL   https://%s/auth/instagram/callback\n' "$DOMAIN"
printf '    웹훅 콜백 URL  https://%s/webhooks/instagram\n' "$DOMAIN"
printf '    확인 토큰      %s\n\n' "$VERIFY_TOKEN_SHOWN"
if [ -z "$IG_SET" ]; then
  warn "Meta 앱 값(IG_APP_ID 등)이 아직 비어 있어요. 'sudo nano /etc/caroldm/caroldm.env' 로 넣고 'sudo systemctl restart caroldm'"
fi
if [ -z "$ROOT" ] && [ "$https_ok" -eq 0 ]; then
  warn "아직 https://$DOMAIN 이 열리지 않아요. 대부분 Oracle 콘솔의 '보안 목록'에서 80·443을 안 열었거나,"
  warn "DuckDNS 주소의 IP가 이 서버와 달라서예요. 고친 뒤 1~2분 기다리면 저절로 열려요 (안내서 3·4단계)"
fi
printf '\033[1;32m━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\033[0m\n'
}

# 스크립트를 끝까지 읽은 뒤에 실행해요
main "$@"
