#!/usr/bin/env bash
# Yang Coding — 이 맥을 원격 서버로: SSH 접속 + 정전 후 자동 재시작 + 서비스 자동 실행 (관리자 비밀번호 1회 필요)
#
#   remote-setup.sh            전체 설정 (아래 1~4)
#   remote-setup.sh addkey "ssh-ed25519 AAAA... 이름"   다른 PC 의 공개키 등록 (비밀번호 없이 SSH)
#   remote-setup.sh unlock-help  재부팅 뒤 원격으로 잠금 해제·로그인하는 방법 (FileVault 유지 · 회사에서 집 내부망 접속 설정)
#   remote-setup.sh autologin  (선택) FileVault 를 끄고 자동 로그인 — 원격 잠금 해제 대신 쓰는 방식
#   remote-setup.sh ssh-off    SSH 끄기
#   remote-setup.sh status     상태
#
# 1) SSH(원격 로그인) 켜기 — 관리자(root) 로그인 금지 · 이 계정만 허용
#    비밀번호 로그인은 Tailscale 사설망(100.x)과 이 맥에서만, 그 밖(공유기 내부망 등)은 SSH 키로만
# 2) 정전·강제 종료 후 전원이 돌아오면 자동으로 켜지기 (pmset autorestart)
# 3) 잠자기 방지 + Yang 서버·감시 서비스·로그인 항목(Tailscale) 등록 (server-mode.sh on)
# 4) 상태 확인
set -euo pipefail
SELF="$(readlink "$0" 2>/dev/null || echo "$0")"
ROOT="$(cd "$(dirname "$SELF")/.." && pwd)"
ME="$(id -un)"
CONF=/etc/ssh/sshd_config.d/000-yang-remote.conf
ok()  { printf '  \033[32m✓\033[0m %s\n' "$*"; }
bad() { printf '  \033[31m✗\033[0m %s\n' "$*"; }
# JSON 값 하나 꺼내기 (macOS 기본 plutil, 키 경로는 점으로)
jget() { plutil -extract "$1" raw -o - - 2>/dev/null; }
ts_name() { local n; n="$(/usr/local/bin/tailscale status --json 2>/dev/null | jget Self.DNSName)" || true; echo "${n%.}"; }

ssh_on() {
  echo "▶ SSH (원격 로그인)"
  local tmp; tmp="$(mktemp)"
  cat > "$tmp" <<EOF
# Yang Coding 원격 접속 (scripts/remote-setup.sh 가 만듦 · 지우려면: remote-setup.sh ssh-off)
# - 관리자(root) 로그인 금지, 이 계정($ME)만 허용
# - 비밀번호 로그인: Tailscale 사설망(100.64.0.0/10)과 이 맥 자신에서만
# - 그 밖(같은 공유기 내부망 등)에서는 SSH 키로만 로그인 (remote-setup.sh addkey 로 등록)
PermitRootLogin no
AllowUsers $ME
PasswordAuthentication no
KbdInteractiveAuthentication no
Match Address 100.64.0.0/10,fd7a:115c:a1e0::/48,127.0.0.1,::1
	PasswordAuthentication yes
	KbdInteractiveAuthentication yes
EOF
  sudo install -m 644 -o root -g wheel "$tmp" "$CONF"; rm -f "$tmp"
  if ! sudo /usr/sbin/sshd -t; then
    sudo rm -f "$CONF"; bad "SSH 설정 검사 실패 → 추가 설정을 되돌렸습니다"; return 1
  fi
  ok "SSH 보안 설정 ($CONF)"
  # 원격 로그인 켜기: systemsetup 은 터미널에 '전체 디스크 접근' 권한이 없으면 실패 → launchctl 로 대신
  if ! sudo systemsetup -setremotelogin on >/dev/null 2>&1; then
    sudo launchctl enable system/com.openssh.sshd 2>/dev/null || true
    sudo launchctl bootstrap system /System/Library/LaunchDaemons/ssh.plist 2>/dev/null || true
  fi
  sudo launchctl kickstart -k system/com.openssh.sshd 2>/dev/null || true
  sleep 1
  if nc -z -G 3 127.0.0.1 22 2>/dev/null; then ok "SSH 켜짐 (포트 22)"; else
    bad "SSH 가 아직 꺼져 있습니다 → 시스템 설정 → 일반 → 공유 → '원격 로그인' 을 켜 주세요"; fi
}

case "${1:-all}" in
  all)
    echo "관리자 비밀번호를 한 번 묻습니다 (이 맥 로그인 비밀번호)."
    sudo -v
    ssh_on
    echo "▶ 정전·강제 종료 후 자동 재시작"
    sudo pmset -a autorestart 1 && ok "전원이 돌아오면 자동으로 켜짐 (autorestart 1)"
    echo "▶ 서버 모드 (잠자기 방지 · 서비스 자동 실행 · 감시)"
    "$ROOT/scripts/server-mode.sh" on
    # 이 맥은 집 내부망에 직접 붙어 있으므로, 나중에 Windows PC 가 내부망 경로를 광고해도 그 경로를 받지 않게 한다
    /usr/local/bin/tailscale set --accept-routes=false >/dev/null 2>&1 || true
    "$0" status
    echo; echo "  재부팅 뒤 원격 잠금 해제·로그인 준비: $0 unlock-help"
    ;;

  addkey)
    key="${2:-}"
    [[ "$key" =~ ^(ssh-ed25519|ssh-rsa|ecdsa-sha2-[a-z0-9-]+|sk-ssh-ed25519@openssh.com)\ [A-Za-z0-9+/=]+ ]] || { bad "공개키 형식이 아닙니다 (ssh-ed25519 AAAA... 로 시작)"; exit 1; }
    mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys
    grep -qF "$(echo "$key" | awk '{print $2}')" ~/.ssh/authorized_keys && { ok "이미 등록된 키"; exit 0; }
    echo "$key" >> ~/.ssh/authorized_keys
    ok "공개키 등록 → 이제 그 PC 에서 비밀번호 없이 SSH 접속됩니다"
    ;;

  unlock-help)
    dev="$(route -n get default 2>/dev/null | awk '/interface:/{print $2}')"
    lan="$(ipconfig getifaddr "$dev" 2>/dev/null || true)"
    port="$(networksetup -listallhardwareports | awk -v d="$dev" '/Hardware Port/{p=substr($0,16)} /Device:/{if($2==d)print p}')"
    net="${lan%.*}.0/24"
    cat <<TXT
▶ 재부팅·정전 뒤 원격으로 잠금 해제하고 로그인하기 (FileVault 켠 채로)

  재부팅 직후에는 디스크가 잠겨 있어 Tailscale 이 안 켜집니다 → 이 맥은 '집 내부망'($lan)으로만 보입니다.
  회사에서 집 내부망에 들어가려면, 집에서 항상 켜져 있는 기기 하나를 Tailscale '서브넷 라우터'로 둡니다 (집 Windows PC).

  [한 번만 설정]
  1) 집 Windows PC — 관리자 PowerShell:
       tailscale set --advertise-routes=$net
  2) Tailscale 관리 콘솔 https://login.tailscale.com/admin/machines
       → Windows PC(jinugi) 의 ⋯ → Edit route settings → $net 체크 (승인)
  3) 회사 맥: 메뉴 막대 Tailscale → Settings → 'Use Tailscale subnets' 켜기  (또는 터미널: tailscale set --accept-routes)
     회사 Windows: tailscale set --accept-routes
  4) 공유기 설정에서 이 맥($lan)에 'DHCP 고정 할당(주소 예약)' — 주소가 바뀌면 잠금 해제 주소도 바뀝니다
  5) 이 맥: 시스템 설정 → 일반 → 공유 → '원격 로그인'(SSH)과 '화면 공유' 켜기 (remote-setup.sh 가 SSH 는 켜 줌)

  [재부팅 뒤 회사에서]
  1) 잠금 해제:  ssh $ME@$lan   → 맥 로그인 비밀번호 → 연결이 끊기고 1~2분 부팅
     ('호스트 키가 다르다' 경고가 나오면: ssh-keygen -R $lan 후 다시)
  2) 로그인:     화면 공유로 vnc://$lan 접속 → 로그인 화면에서 비밀번호
                 (Windows 는 VNC 뷰어에 $lan 입력)
  3) 2~3분 뒤 Tailscale·Yang 서버가 켜지면 평소 주소로 접속 · 웹 관리 페이지 '서버 관리 → 원격 접속'에서 상태 확인

  주의
  - 이 맥은 지금 macOS $(sw_vers -productVersion) · $port 연결입니다.
    부팅 전 SSH 는 macOS 26.5 미만에서는 유선 랜에서만 됩니다. USB 랜 어댑터가 부팅 전 단계에서 안 잡힐 수 있으니
    한 번 직접 재부팅해서 시험해 보세요. macOS 최신 업데이트(26.5 이상)는 Wi-Fi 에서도 됩니다.
  - 집 Windows PC 가 꺼져 있으면 회사에서는 잠금 해제를 할 수 없습니다.
TXT
    ;;

  autologin)
    # 재부팅·정전 뒤 사람 없이 로그인 → Yang 서버·Tailscale·감시 서비스가 모두 자동으로 뜨게 한다.
    # FileVault 가 켜져 있으면 macOS 가 자동 로그인을 막으므로 먼저 끈다 (해제는 백그라운드로 진행 · 맥은 계속 사용 가능).
    st="$(fdesetup status 2>/dev/null)"
    if echo "$st" | grep -q "FileVault is On"; then
      echo "▶ FileVault 끄기 (관리자 비밀번호 → 이어서 이 계정 비밀번호를 물을 수 있습니다)"
      sudo fdesetup disable
      echo
      fdesetup status
      echo "  · 해제(복호화)는 디스크 크기에 따라 수십 분~몇 시간 걸립니다. 그동안 맥은 그대로 써도 됩니다."
      echo "  · 끝나면(fdesetup status 가 'FileVault is Off.') 이 명령을 한 번 더 실행하세요: $0 autologin"
      exit 0
    fi
    if echo "$st" | grep -qi "progress"; then
      echo "  · FileVault 해제 진행 중입니다. 끝난 뒤 다시 실행하세요."; fdesetup status; exit 0
    fi
    echo "▶ 자동 로그인 켜기 ($ME) — 이 계정 비밀번호를 묻습니다"
    sudo sysadminctl -autologin set -userName "$ME" -password - interactive
    echo "▶ 화면 잠금 유지 (자동 로그인돼도 화면이 꺼지면 바로 잠김 · 서비스는 잠긴 상태에서도 계속 동작)"
    sysadminctl -screenLock immediate -password - || echo "  · 시스템 설정 → 잠금 화면 → '화면 보호기 시작 또는 디스플레이 끄기 후 암호 요구: 즉시' 로 맞춰 주세요"
    sudo pmset -a autorestart 1 >/dev/null 2>&1 && ok "정전 후 자동 재시작"
    "$0" status
    ;;

  ssh-off)
    sudo rm -f "$CONF"
    sudo systemsetup -setremotelogin off >/dev/null 2>&1 || sudo launchctl bootout system/com.openssh.sshd 2>/dev/null || true
    ok "SSH 꺼짐"
    ;;

  status)
    echo "▶ 원격 접속 상태"
    nc -z -G 2 127.0.0.1 22 2>/dev/null && ok "SSH 켜짐" || bad "SSH 꺼짐 (remote-setup.sh)"
    [[ -f "$CONF" ]] && ok "SSH 보안 설정: 비밀번호는 Tailscale 에서만 · root 금지" || echo "  · SSH 보안 설정 없음"
    pmset -g | grep -qE "autorestart\s+1" && ok "정전 후 자동 재시작" || bad "정전 후 자동 재시작 꺼짐"
    fv="$(fdesetup status 2>/dev/null)"
    if echo "$fv" | grep -qi "progress"; then echo "  · FileVault 해제 진행 중 — 끝나면: $0 autologin"
    elif echo "$fv" | grep -q "On"; then echo "  · FileVault 켜짐 → 재부팅 뒤 원격 잠금 해제·로그인 방법: $0 unlock-help"
    else ok "FileVault 꺼짐"; fi
    al="$(defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser 2>/dev/null || true)"
    [[ -n "$al" ]] && ok "자동 로그인: $al → 재부팅·정전 뒤에도 사람 없이 서비스가 모두 켜짐" || true
    nc -z -G 2 127.0.0.1 5900 2>/dev/null && ok "화면 공유 켜짐 (재부팅 뒤 원격 로그인용)" || echo "  · 화면 공유 꺼짐 → 시스템 설정 → 일반 → 공유 → 화면 공유"
    "$ROOT/scripts/watchdog.sh" status | sed 's/^/  · /'
    N="$(ts_name)"
    if [[ -n "$N" ]]; then
      echo
      echo "  다른 PC 에서 접속 (Tailscale 켜고 같은 계정 로그인):"
      echo "    웹 관리 페이지  https://$N   (또는 http://$N:18010)"
      echo "    SSH            ssh $ME@${N%%.*}     (Windows PowerShell · 맥 터미널 모두 기본 내장)"
    fi
    ;;

  *) sed -n '2,14p' "$SELF"; exit 1 ;;
esac
