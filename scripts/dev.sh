#!/usr/bin/env bash
# 개발용 전체 기동 (launchd 서비스를 끈 상태에서): Rust 서버(:8010 · :18091 · llama-server) → Vite(:5173)
# 사용법: scripts/dev.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STATE="${AGENT_STATE_DIR:-$ROOT/data}"
[[ -f "$STATE/agent.env" ]] && { set -a; . "$STATE/agent.env"; set +a; }

pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT INT TERM

echo "▶ Rust 서버 빌드/실행 (:${API_PORT:-8010} · :${ENGINE_PORT:-18091})"
(cd "$ROOT" && cargo build --release --quiet -p yang-server)
"$ROOT/target/release/yang-server" &
pids+=($!)

echo "▶ Frontend (:5173)"
(cd "$ROOT/frontend" && npm run dev) &
pids+=($!)

wait
