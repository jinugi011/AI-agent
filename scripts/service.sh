#!/bin/sh
# launchd 서비스 실행기: data/agent.env(서버 설정)를 읽고 yang-server 를 exec 한다.
#   service.sh engine
# (launchd 는 /bin/sh 로 이 파일을 실행 → ~/Desktop 같은 보호 폴더 문제(종료 코드 78)도 피한다)
#
# yang-server 하나가 모두 처리한다:
#   :8010  관리 API · 웹 관리 페이지 · MCP(/mcp)
#   :18091 엔진 호환 API (llama-server :18095 를 자식 프로세스로 띄우고 지킨다)
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STATE="${AGENT_STATE_DIR:-$ROOT/data}"
if [ -f "$STATE/agent.env" ]; then
  set -a
  . "$STATE/agent.env"
  set +a
fi
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"  # llama-server

case "${1:-engine}" in
  engine)
    pkill -f "llama-server .*--port ${ENGINE_LS_PORT:-18095}" 2>/dev/null || true  # 지난번에 남은 프로세스
    exec "$ROOT/target/release/yang-server"
    ;;
  *)
    echo "사용법: $0 engine" >&2
    exit 2
    ;;
esac
