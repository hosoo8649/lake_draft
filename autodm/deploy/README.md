# 캐롤DM 무료 서버에 올리기 (Oracle Cloud)

PC를 꺼도 24시간 DM이 나가고, 휴대폰으로 어디서든 열 수 있게 Oracle Cloud의 **평생 무료 서버**에 올려요.
처음 한 번 30~40분쯤 걸려요. 다른 우분투 서버(예: 구글 클라우드 무료 서버)에서도 5단계부터 똑같이 하면 돼요.

**준비물**
- PC에서 쓰던 Meta 앱 값 3개: PC의 `autodm/.env` 안에 있는 `IG_APP_ID`, `IG_APP_SECRET`, `IG_LOGIN_CONFIG_ID`
- 신용·체크카드: Oracle 가입 때 본인 확인용이에요. 무료 한도 안에서는 요금이 나오지 않아요.

---

## 1. Oracle Cloud 가입

1. [oracle.com/cloud/free](https://www.oracle.com/cloud/free/) → **Start for free**
2. **홈 리전**은 한국(서울 또는 춘천)으로 골라요. 나중에 바꿀 수 없어요.
3. 카드를 넣으면 확인용 소액 결제가 잡혔다가 취소될 수 있어요.

> **꼭 읽어 주세요** — Oracle은 평생 무료 계정에서 한동안 거의 쓰지 않는 서버를 회수할 수 있다고 안내해요. 캐롤DM은 평소 아주 조금만 일해서 '한가한 서버'로 보일 수 있어요.
> 계정을 **종량제(Pay As You Go)** 로 업그레이드하면 이 회수 규정이 적용되지 않고, 무료 한도 안의 서버는 계속 무료예요. 업그레이드 전 Oracle 화면의 안내를 한 번 확인해 주세요.

## 2. 서버 만들기

콘솔 왼쪽 위 메뉴 ☰ → **Compute → Instances → Create instance**

| 항목 | 고를 것 |
| --- | --- |
| Name | `caroldm` |
| Image | **Change image → Canonical Ubuntu → 24.04** (22.04도 돼요) |
| Shape | **Change shape → Ampere → VM.Standard.A1.Flex**, OCPU 1, 메모리 6GB |
| Networking | 기본값 그대로 (새 VCN·공개 서브넷), **Assign a public IPv4 address** 가 켜져 있는지 확인 |
| SSH keys | **Generate a key pair for me → Save private key** (내려받은 파일은 잘 보관해요) |

- "Out of capacity"(자리가 없어요)가 나오면 Shape를 **AMD → VM.Standard.E2.1.Micro** 로 바꿔요. 둘 다 *Always Free-eligible* 표시가 붙어 있어요. 메모리가 작아도 설치 스크립트가 알아서 맞춰요.
- **Create** → 몇 분 뒤 상태가 *Running* 이 되면 **Public IP address** 를 메모해요 (예: `158.180.12.34`).

## 3. 80·443 포트 열기 (Oracle 콘솔)

인터넷에서 서버로 들어오는 문을 열어요. 서버 안쪽 방화벽은 설치 스크립트가 열어 줘요.

1. 만든 인스턴스 화면 → **Primary VNIC** 의 **Subnet** 링크
2. **Security Lists**(또는 *Security* 탭) → **Default Security List for …**
3. **Add Ingress Rules**
   - Source CIDR: `0.0.0.0/0`
   - IP Protocol: `TCP`
   - Destination Port Range: `80,443`
4. **Add Ingress Rules** 로 저장

## 4. 주소 만들기 — DuckDNS (무료, 추천)

휴대폰에 입력하기 쉬운 주소를 만들어요.

1. [duckdns.org](https://www.duckdns.org) → Google 등으로 로그인
2. **sub domain** 칸에 원하는 이름 (예: `caroldm-carol`) → **add domain**
3. 그 줄의 **current ip** 칸에 2단계의 공인 IP → **update ip**
4. 이제 주소는 `caroldm-carol.duckdns.org` 예요.

> 건너뛰어도 돼요. 그러면 설치할 때 서버 IP로 만든 주소(예: `158-180-12-34.sslip.io`)를 자동으로 써요.

## 5. 서버에 접속하기

**Windows** — 시작 메뉴에서 *PowerShell* 을 열고 (키 파일 이름은 내려받은 이름으로):

```powershell
ssh -i "$HOME\Downloads\ssh-key-2026-12-11.key" ubuntu@158.180.12.34
```

`UNPROTECTED PRIVATE KEY FILE` 이 나오면 아래를 한 번 실행하고 다시 접속해요.

```powershell
icacls "$HOME\Downloads\ssh-key-2026-12-11.key" /inheritance:r /grant:r "$($env:USERNAME):(R)"
```

**Mac** — *터미널* 에서:

```bash
chmod 600 ~/Downloads/ssh-key-2026-12-11.key
ssh -i ~/Downloads/ssh-key-2026-12-11.key ubuntu@158.180.12.34
```

처음 접속하면 `Are you sure you want to continue connecting` 이 나와요 → `yes` 입력.

## 6. 설치 (명령 한 줄)

접속한 창에 붙여 넣어요. 주소와 Meta 값은 내 것으로 바꿔 주세요.

```bash
curl -fsSL https://raw.githubusercontent.com/hosoo8649/lake_draft/main/autodm/deploy/install.sh | sudo bash -s -- \
  --domain caroldm-carol.duckdns.org \
  --ig-app-id 앱ID \
  --ig-app-secret 앱시크릿코드 \
  --ig-config-id 구성ID
```

5~10분 뒤 이렇게 끝나요. **관리자 비밀번호와 확인 토큰을 메모**해 두세요.

```
  캐롤DM 설치를 마쳤어요

  주소            https://caroldm-carol.duckdns.org
  관리자 비밀번호  ••••••••••••••••

  Meta 앱에 넣을 값
    리디렉션 URL   https://caroldm-carol.duckdns.org/auth/instagram/callback
    웹훅 콜백 URL  https://caroldm-carol.duckdns.org/webhooks/instagram
    확인 토큰      ••••••••••••••••••••••••
```

설치 스크립트가 하는 일: Node.js·Caddy 설치 → 캐롤DM 내려받기·빌드 → 24시간 실행(꺼지면 저절로 다시 켜짐) → HTTPS 인증서 자동 발급·갱신 → 서버 방화벽 80·443 열기 → 매일 데이터 백업.
같은 명령을 다시 실행해도 데이터와 비밀번호는 그대로예요.

## 7. Meta 앱 주소 바꾸기

PC에서 넣었던 터널 주소(`…trycloudflare.com`)를 새 주소로 바꿔요.

- **통합 로그인 → 1. 앱 구성** 의 리디렉션 URL → `https://내주소/auth/instagram/callback`
- **Webhooks** 콜백 URL → `https://내주소/webhooks/instagram`, 확인 토큰 → 설치 끝에 나온 값 → **확인 및 저장**

그다음 **PC에서 켜 둔 캐롤DM과 터널은 꺼 주세요.** 인스타그램 알림은 한 곳으로만 가요.

## 8. 인스타그램 연동

1. 휴대폰이나 PC 브라우저에서 `https://내주소` → **관리자 비밀번호** 로 로그인
2. **연동·계정 → 인스타그램 연동하기** → 권한 화면에서 **모두 허용**
3. 테스터로 등록한 두 번째 계정으로 댓글을 달아 DM이 오는지 확인

PC에서 만든 자동화·템플릿을 그대로 옮기고 싶으면 [부록 A](#부록-a-pc-데이터-옮기기-선택) 를 먼저 하세요.

## 9. 휴대폰에 앱처럼 추가

- **iPhone (Safari)**: 주소 열기 → 아래 **공유** 버튼 → **홈 화면에 추가**
- **Android (Chrome)**: 주소 열기 → 오른쪽 위 **⋮** → **홈 화면에 추가** 또는 **앱 설치**

홈 화면의 캐롤DM 아이콘으로 열면 주소창 없이 앱처럼 보여요. 로그인은 30일 동안 유지돼요.

---

## 관리

서버에 접속(5단계)한 뒤:

| 하고 싶은 것 | 명령 |
| --- | --- |
| 최신 버전으로 바꾸기 | `sudo caroldm-update` |
| 잘 돌아가는지 보기 | `sudo systemctl status caroldm` |
| 기록(로그) 보기 | `sudo journalctl -u caroldm -f` (나갈 때 Ctrl+C) |
| 설정 바꾸기 | `sudo nano /etc/caroldm/caroldm.env` → 저장(Ctrl+O, Enter, Ctrl+X) → `sudo systemctl restart caroldm` |
| 관리자 비밀번호 다시 보기 | `sudo grep ADMIN_PASSWORD /etc/caroldm/caroldm.env` |

**백업** — 서버 안 `/var/lib/caroldm/backups` 에 매일 저장되고 14일 동안 남아요. 서버가 통째로 사라질 때를 대비해 가끔 PC로 받아 두세요 (PC의 PowerShell·터미널에서):

```bash
ssh -i 키파일 ubuntu@공인IP "sudo cat /var/lib/caroldm/db.json" > caroldm-backup.json
```

## 부록 A. PC 데이터 옮기기 (선택)

> **먼저 PC의 캐롤DM과 cloudflared를 꺼 주세요.** 같은 데이터로 PC와 서버가 함께 돌면 같은 팬에게 DM이 두 번 가요. 캐롤DM은 한 컴퓨터 안에서는 두 번 켜지지 않게 막지만, 다른 컴퓨터끼리는 막을 수 없어요.
> 옮긴 뒤에는 서버의 `PUBLIC_BASE_URL`이 PC 때 설정 화면에 넣은 터널 주소보다 우선이라, DM 버튼 링크도 새 주소로 나가요.

PC의 `autodm` 폴더에서 (PowerShell·터미널):

```bash
scp -i 키파일 data/db.json ubuntu@공인IP:/tmp/db.json
scp -i 키파일 -r data/uploads ubuntu@공인IP:/tmp/uploads
```

서버에서:

```bash
sudo systemctl stop caroldm
sudo install -o caroldm -g caroldm -m 600 /tmp/db.json /var/lib/caroldm/db.json
sudo cp -r /tmp/uploads/. /var/lib/caroldm/uploads/ && sudo chown -R caroldm:caroldm /var/lib/caroldm/uploads
sudo systemctl start caroldm
```

## 안 될 때

| 증상 | 확인할 것 |
| --- | --- |
| 설치 끝에 "아직 https://… 이 열리지 않아요" | 3단계(80·443 열기), 4단계(DuckDNS의 IP가 서버 공인 IP와 같은지). 고치면 1~2분 뒤 저절로 열려요. 그래도 안 되면 `sudo journalctl -u caddy -n 50` |
| "로그인이 필요해요" | 정상이에요. 바깥에서는 관리자 비밀번호로 로그인해요 |
| 연동 버튼을 누르면 Meta 오류 | 7단계 리디렉션 URL이 새 주소인지, `/etc/caroldm/caroldm.env` 의 Meta 값 3개가 PC와 같은지 |
| 댓글을 달아도 DM이 안 와요 | 7단계 웹훅 주소·확인 토큰, PC 쪽 캐롤DM을 껐는지, 댓글 단 계정이 Meta 앱의 테스터인지 (앱 검수 전에는 테스터 댓글에만 반응해요) |
| 서버 만들 때 "Out of capacity" | 2단계 Shape를 VM.Standard.E2.1.Micro 로, 또는 잠시 뒤 다시 |
