#!/bin/sh
# Yang Coding 감시 (launchd 가 1분마다 실행): 원격 접속에 필요한 것들이 꺼져 있으면 다시 켠다.
#   Tailscale(원격 사설망) · Docker/Qdrant(벡터 DB) · AI 엔진 · 백엔드(웹 페이지 포함)
# 엔진·백엔드는 launchd(KeepAlive)가 프로세스가 죽으면 바로 다시 띄우므로, 여기서는 '살아 있지만 응답이 없는' 경우만 재시작한다.
#   scripts/watchdog.sh            한 번 점검 (launchd 가 부름)
#   scripts/watchdog.sh status     지금 상태만 출력
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STATE="$ROOT/backend/data/agent_state"
LOG="$STATE/watchdog.log"
CNT="$STATE/watchdog.counts"
UIDN="$(id -u)"
TS=/usr/local/bin/tailscale
[ -x "$TS" ] || TS=/Applications/Tailscale.app/Contents/MacOS/Tailscale
DOCKER=/usr/local/bin/docker
[ -x "$DOCKER" ] || DOCKER=/Applications/Docker.app/Contents/Resources/bin/docker
ENGINE_PORT="${ENGINE_PORT:-18091}"
API_PORT="${API_PORT:-8010}"
REMOTE_PORT="${TS_HTTP_PORT:-18010}"
export PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"

now() { date '+%Y-%m-%d %H:%M:%S'; }
say() { echo "$(now) $*" >> "$LOG"; }
# 시간 제한을 두고 실행 (Tailscale·Docker CLI 가 응답 없이 멈추는 경우 대비)
tmo() { lim="$1"; shift; "$@" & p=$!; ( sleep "$lim"; kill "$p" 2>/dev/null ) & k=$!; wait "$p"; r=$?; kill "$k" 2>/dev/null; wait "$k" 2>/dev/null; return $r; }
# 연속 실패 횟수 (재시작은 여러 번 연속 실패했을 때만)
get() { grep "^$1=" "$CNT" 2>/dev/null | cut -d= -f2; }
put() { touch "$CNT"; grep -v "^$1=" "$CNT" > "$CNT.tmp" 2>/dev/null; echo "$1=$2" >> "$CNT.tmp"; mv "$CNT.tmp" "$CNT"; }
fail() { n=$(( $(get "$1" || echo 0) + 1 )); put "$1" "$n"; echo "$n"; }
okc() { [ "$(get "$1")" = "0" ] || put "$1" 0; }
uptime_min() { sysctl -n kern.boottime | sed -E 's/.*sec = ([0-9]+).*/\1/' | { read b; echo $(( ($(date +%s) - b) / 60 )); }; }

ts_ok() { tmo 8 "$TS" status --json 2>/dev/null | grep -q '"BackendState": *"Running"'; }
http_ok() { curl -s -m "${2:-4}" -o /dev/null -w '%{http_code}' "$1" 2>/dev/null | grep -q '^[23]'; }
# 이 맥의 Tailscale 이름 (serve 는 이름으로 접속해야 응답 · IP 로는 404)
ts_name() { tmo 8 "$TS" status --json 2>/dev/null | python3 -c "import json,sys; print((json.load(sys.stdin).get('Self') or {}).get('DNSName','').rstrip('.'))" 2>/dev/null; }
engine_ok() { curl -s -m 8 "http://127.0.0.1:$ENGINE_PORT/health" 2>/dev/null | grep -q model_name; }

if [ "${1:-}" = "status" ]; then
  ts_ok && echo "Tailscale: 연결됨" || echo "Tailscale: 꺼짐"
  http_ok "http://127.0.0.1:6333/" && echo "Qdrant: 정상" || echo "Qdrant: 응답 없음"
  engine_ok && echo "엔진: 정상" || echo "엔진: 응답 없음"
  http_ok "http://127.0.0.1:$API_PORT/api/health" && echo "백엔드·웹: 정상" || echo "백엔드·웹: 응답 없음"
  N="$(ts_name)"
  [ -n "$N" ] && { http_ok "http://$N:$REMOTE_PORT/api/health" 6 && echo "원격 경로 http://$N:$REMOTE_PORT: 정상" || echo "원격 경로 http://$N:$REMOTE_PORT: 응답 없음"; }
  echo "최근 기록:"; tail -5 "$LOG" 2>/dev/null
  exit 0
fi

UP="$(uptime_min)"

# 1) Tailscale: 꺼져 있으면 앱을 띄우고 연결
if ts_ok; then okc tailscale; else
  n=$(fail tailscale)
  pgrep -xq Tailscale || { open -ga Tailscale; say "Tailscale 앱이 꺼져 있어 실행"; sleep 8; }
  ts_ok || { tmo 20 "$TS" up >/dev/null 2>&1; say "Tailscale 연결 끊김(${n}회) → tailscale up"; }
  ts_ok && say "Tailscale 다시 연결됨"
fi

# 2) Docker · Qdrant
if http_ok "http://127.0.0.1:6333/"; then okc qdrant; else
  n=$(fail qdrant)
  if ! tmo 10 "$DOCKER" info >/dev/null 2>&1; then
    # Docker Desktop 이 막 켜지는 중일 수 있으니 3분에 한 번만 다시 띄운다
    [ $(( n % 3 )) -eq 1 ] && { open -ga Docker; say "Docker 가 꺼져 있어 실행 (Qdrant 대기)"; }
  else
    tmo 20 "$DOCKER" start coding-agent-qdrant >/dev/null 2>&1 && say "Qdrant 컨테이너 시작"
  fi
fi

# 3) 엔진: 모델 로딩(최대 1~2분)을 고려해 5분 연속 응답이 없을 때만 재시작
if engine_ok; then okc engine; else
  n=$(fail engine)
  if [ "$UP" -gt 5 ] && [ "$n" -ge 5 ]; then
    launchctl kickstart -k "gui/$UIDN/com.localagent.engine" 2>/dev/null && say "엔진 ${n}분째 응답 없음 → 재시작"
    put engine 0
  fi
fi

# 4) 백엔드(웹 페이지·API): 3분 연속 응답이 없으면 재시작
if http_ok "http://127.0.0.1:$API_PORT/api/health" 6; then okc backend; else
  n=$(fail backend)
  if [ "$UP" -gt 3 ] && [ "$n" -ge 3 ]; then
    launchctl kickstart -k "gui/$UIDN/com.localagent.backend" 2>/dev/null && say "백엔드 ${n}분째 응답 없음 → 재시작"
    put backend 0
  fi
fi

# 5) 원격 경로 (Tailscale serve → 백엔드) 자체 점검: 백엔드는 살았는데 원격 주소로 안 되면 serve 설정을 다시 건다
if ts_ok && http_ok "http://127.0.0.1:$API_PORT/api/health" 6; then
  N="$(ts_name)"
  if [ -n "$N" ] && ! http_ok "http://$N:$REMOTE_PORT/api/health" 6; then
    n=$(fail remote)
    if [ "$n" -ge 2 ]; then
      tmo 30 "$TS" serve --bg --http="$REMOTE_PORT" "http://127.0.0.1:$API_PORT" >/dev/null 2>&1
      tmo 30 "$TS" serve --bg "http://127.0.0.1:$API_PORT" >/dev/null 2>&1
      say "원격 경로(:$REMOTE_PORT) 응답 없음 → tailscale serve 다시 설정"
      put remote 0
    fi
  else okc remote; fi
fi

# 로그는 1MB 넘으면 뒤쪽만 남김
[ -f "$LOG" ] && [ "$(wc -c < "$LOG")" -gt 1000000 ] && { tail -2000 "$LOG" > "$LOG.tmp"; mv "$LOG.tmp" "$LOG"; }
exit 0
