#!/usr/bin/env bash
# Yang Coding 관리 명령 (install.sh 가 ~/.local/bin/local-agent 로 연결)
#   local-agent start           Rust 서버(yang-server · llama-server) 실행 (백그라운드)
#   local-agent stop            서버 종료 (이 명령으로 띄운 것만)
#   local-agent status          상태 확인
#   local-agent logs            서버 로그 보기
#   local-agent update          최신 소스 받고 재설치 (모델은 유지)
set -euo pipefail

SELF="$(readlink "$0" 2>/dev/null || echo "$0")"
ROOT="$(cd "$(dirname "$SELF")/.." && pwd)"
STATE="${AGENT_STATE_DIR:-$ROOT/data}"
mkdir -p "$STATE"
ENGINE_PORT="${ENGINE_PORT:-18091}"
API_PORT="${API_PORT:-8010}"

ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
bad()  { printf '  \033[31m✗\033[0m %s\n' "$*"; }

alive() { [[ -f "$STATE/$1.pid" ]] && kill -0 "$(cat "$STATE/$1.pid")" 2>/dev/null; }
up()    { curl -s -m 2 "$1" >/dev/null 2>&1; }
engine_up() { curl -s -m 2 "http://127.0.0.1:$ENGINE_PORT/health" 2>/dev/null | grep -q '"model_name"'; }

start() {
  echo "▶ 시작 ($ROOT)"
  if [[ -f "$STATE/agent.env" ]]; then set -a; . "$STATE/agent.env"; set +a; fi

  # Rust 서버: :$API_PORT 관리 API·웹·MCP + :$ENGINE_PORT 엔진 API + llama-server
  if engine_up && up "http://127.0.0.1:$API_PORT/api/health"; then
    ok "서버 이미 실행 중 :$API_PORT · :$ENGINE_PORT"
  else
    [[ -x "$ROOT/target/release/yang-server" ]] || (cd "$ROOT" && cargo build --release --quiet -p yang-server)
    nohup "$ROOT/target/release/yang-server" < /dev/null > "$STATE/engine.log" 2>&1 &
    echo $! > "$STATE/engine.pid"
    for _ in $(seq 1 30); do up "http://127.0.0.1:$API_PORT/api/health" && break; alive engine || break; sleep 1; done
    up "http://127.0.0.1:$API_PORT/api/health" && ok "서버 :$API_PORT · :$ENGINE_PORT (모델은 백그라운드로 로딩)" \
      || { bad "서버 시작 실패 — local-agent logs"; exit 1; }
  fi
  echo "  → VS Code / IntelliJ 의 Yang Coding 채팅창에서 사용하세요."
}

launchd_on() { launchctl print "gui/$(id -u)/com.localagent.$1" >/dev/null 2>&1; }

stop() {
  if launchd_on engine; then
    echo "  서버 모드(launchd)로 관리 중입니다 → scripts/server-mode.sh off 로 해제하세요."
  fi
  if alive engine; then kill "$(cat "$STATE/engine.pid")" && ok "서버 종료"; fi
  rm -f "$STATE/engine.pid"
}

status() {
  if engine_up; then
    ok "엔진 :$ENGINE_PORT — $(curl -s "http://127.0.0.1:$ENGINE_PORT/health" | sed -E 's/.*"model_name":"([^"]+)".*/\1/')"
  else bad "엔진 꺼짐"; fi
  up "http://127.0.0.1:$API_PORT/api/health" && ok "서버 :$API_PORT" || bad "서버 꺼짐"
}

case "${1:-status}" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  status) status ;;
  logs) tail -n 60 "$STATE/engine.log" 2>/dev/null ;;
  update) exec "$ROOT/install.sh" --dir "$ROOT" --model none ;;
  *) sed -n '2,8p' "$SELF"; exit 1 ;;
esac
