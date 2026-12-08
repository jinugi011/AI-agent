#!/usr/bin/env bash
# 공유기 포트포워딩 + DDNS(예: ipTIME ipdisk) 주소로 Yang 서버(yang-server 127.0.0.1:8010)를 HTTPS 로 공개
#   Caddy 가 인증서(Let's Encrypt/ZeroSSL)를 자동으로 받고 갱신한다.
#   원격 요청은 API 토큰이 반드시 필요 (server/src/auth.rs) — 토큰은 scripts/tailscale.sh token 으로 확인.
#
#   ddns.sh on <도메인> [맥 포트]  켜기 (맥 포트 기본 8443 — 443 은 Tailscale serve 가 씀) · 로그인 시 자동 실행
#   ddns.sh off                  끄기
#   ddns.sh status               상태 + 외부 주소로 실제 접속 확인
#
# 공유기 설정 (직접): 외부 TCP 443 → 이 맥 IP:8443 포트포워딩, 맥 IP 는 DHCP 고정 할당
#   (인증서는 외부 443 으로 오는 TLS-ALPN 확인으로 받는다)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STATE="${AGENT_STATE_DIR:-$ROOT/data}"
CADDYFILE="$STATE/Caddyfile"
CADDY_DATA="$STATE/caddy"
LABEL="com.localagent.caddy"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
CADDY="$(command -v caddy || echo /opt/homebrew/bin/caddy)"

cmd="${1:-status}"
case "$cmd" in
  on)
    DOMAIN="${2:?도메인을 주세요 (예: ddns.sh on myname.ipdisk.co.kr)}"
    PORT="${3:-8443}"
    mkdir -p "$CADDY_DATA"
    cat > "$CADDYFILE" <<EOF
{
	admin off
	https_port $PORT
	http_port 18080
	auto_https disable_redirects
	storage file_system $CADDY_DATA
}

$DOMAIN {
	reverse_proxy 127.0.0.1:8010 {
		# 스트리밍(NDJSON) 응답을 모으지 않고 바로 전달
		flush_interval -1
		# 클라이언트가 보낸 신원·프록시 헤더는 버린다 (Tailscale 신원 위조 방지)
		header_up -Tailscale-User-Login
		header_up -Tailscale-User-Name
		header_up -Tailscale-User-Profile-Pic
		header_up -Cf-Connecting-Ip
		header_up -Cf-Ray
	}
	request_body {
		max_size 300MB
	}
	log {
		output file $STATE/caddy_access.log {
			roll_size 10MiB
			roll_keep 3
		}
	}
}
EOF
    "$CADDY" validate --config "$CADDYFILE" --adapter caddyfile >/dev/null
    cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array>
    <string>$CADDY</string><string>run</string><string>--config</string><string>$CADDYFILE</string><string>--adapter</string><string>caddyfile</string>
  </array>
  <key>EnvironmentVariables</key><dict><key>HOME</key><string>$CADDY_DATA</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$STATE/caddy.log</string>
  <key>StandardErrorPath</key><string>$STATE/caddy.log</string>
</dict></plist>
EOF
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$PLIST"
    echo "켜짐: https://$DOMAIN  (맥 포트 $PORT · 공유기에서 외부 443 → 이 맥:$PORT 포트포워딩 후 인증서 자동 발급)"
    ;;
  off)
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    echo "꺼짐"
    ;;
  status)
    if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then echo "Caddy: 실행 중"; else echo "Caddy: 꺼짐"; exit 0; fi
    DOMAIN="$(grep -m1 -E '^[a-z0-9.-]+ \{' "$CADDYFILE" | cut -d' ' -f1)"
    URL="https://$DOMAIN"
    echo "주소: $URL"
    echo "DNS: $(dig +short "$DOMAIN" | tail -1) · 공인 IP: $(curl -s -m 5 https://api.ipify.org || echo '?')"
    code="$(curl -s -o /dev/null -w '%{http_code}' -m 10 "$URL/api/health" || true)"
    echo "외부 주소 /api/health: ${code:-연결 실패} (401 = 정상: 토큰 없이 막힘)"
    grep -iE "certificate obtained|error" "$STATE/caddy.log" 2>/dev/null | tail -3 | cut -c1-200 || true
    ;;
  *) sed -n 2,10p "$0"; exit 1 ;;
esac
