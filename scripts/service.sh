#!/bin/sh
# launchd 서비스 실행기: 관리 페이지 '서버 관리'에서 저장한 설정(agent.env)을 읽고 실제 프로그램을 exec 한다.
#   service.sh engine | backend
# (launchd 는 /bin/sh 로 이 파일을 실행 → ~/Desktop 같은 보호 폴더 문제(종료 코드 78)도 피한다)
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STATE="${AGENT_STATE_DIR:-$ROOT/backend/data/agent_state}"
if [ -f "$STATE/agent.env" ]; then
  set -a
  . "$STATE/agent.env"
  set +a
fi

case "$1" in
  engine)
    # Ollama 브리지 (agent.env: ENGINE_BACKEND=ollama · ENGINE_OLLAMA_MODEL=qwen3.8:27b-mlx):
    # 엔진과 같은 주소·API 로 Ollama 모델(MLX)을 제공 → 플러그인·백엔드는 그대로
    # llama-server 방식 (agent.env: ENGINE_BACKEND=llamaserver · Qwen4 등 최신 llama.cpp 가 필요한 모델):
    # 브리지가 llama-server 를 자식 프로세스로 띄워 같은 API 로 중계 (engine/llamaserver.py)
    if [ "${ENGINE_BACKEND:-llama}" = "llamaserver" ]; then
      if [ -n "${ENGINE_OLLAMA_MODEL:-}" ]; then  # Ollama 에 올려 둔 모델을 내린다 (둘 다 올리면 메모리 부족)
        curl -s -m 20 http://127.0.0.1:11434/api/generate -d "{\"model\":\"$ENGINE_OLLAMA_MODEL\",\"keep_alive\":0}" >/dev/null 2>&1 || true
      fi
      pkill -f "llama-server .*--port ${ENGINE_LS_PORT:-18095}" 2>/dev/null || true  # 지난번 브리지가 남긴 프로세스
      exec "$ROOT/backend/.venv/bin/python" "$ROOT/engine/ollama_bridge.py"
    fi
    if [ "${ENGINE_BACKEND:-llama}" = "ollama" ]; then
      exec "$ROOT/backend/.venv/bin/python" "$ROOT/engine/ollama_bridge.py"
    fi
    # llama.cpp 엔진으로 돌아올 때: Ollama 에 올려 둔 모델을 내린다 (둘 다 올리면 메모리 부족)
    if [ -n "${ENGINE_OLLAMA_MODEL:-}" ]; then
      curl -s -m 20 http://127.0.0.1:11434/api/generate -d "{\"model\":\"$ENGINE_OLLAMA_MODEL\",\"keep_alive\":0}" >/dev/null 2>&1 || true
    fi
    # 받는 중인 파일인지 (curl 이 쓰는 중이면 아직 덜 받은 것)
    downloading() { pgrep -fl curl 2>/dev/null | grep -q "$(basename "$1")"; }
    MODEL="${ENGINE_MODEL_PATH:-}"
    if [ -z "$MODEL" ] || [ ! -f "$MODEL" ] || downloading "$MODEL"; then
      [ -n "$MODEL" ] && echo "[service] 선택한 모델을 쓸 수 없음 (없거나 다운로드 중): $MODEL → 다른 모델로 시작" >&2
      MODEL=""
      for f in Qwen3.6-35B-A3B-UD-Q4_K_XL.gguf Qwen3.6-35B-A3B-UD-Q4_K_M.gguf \
               Qwen2.5-Coder-14B-Instruct-Q5_K_M.gguf Qwen2.5-Coder-7B-Instruct-Q5_K_M.gguf; do
        if [ -f "$ROOT/models/$f" ] && ! downloading "$ROOT/models/$f"; then MODEL="$ROOT/models/$f"; break; fi
      done
    fi
    export ENGINE_MODEL_PATH="$MODEL"
    # 코딩 모델 자체가 그림을 볼 수 있으면(Qwen3.6 등 + 전용 mmproj) 별도 비전 모델(5GB+) 대신 같은 모델을 쓴다.
    # 같은 파일을 mmap 하므로 가중치 메모리를 공유 → 비전 사용 시 추가 메모리가 1~2GB 로 줄어든다.
    BASE="$(basename "$MODEL" .gguf | sed -E 's/-(UD-)?(I?Q[0-9]+_[A-Z0-9_]+|F16|BF16)$//')"
    MM="$(ls "$ROOT/models"/mmproj-"$BASE"*.gguf 2>/dev/null | head -1)"
    if [ -z "${ENGINE_VISION_MODEL:-}" ] && [ -n "$MM" ]; then
      export ENGINE_VISION_MODEL="$MODEL" ENGINE_VISION_MMPROJ="$MM"
    fi
    exec "$ROOT/engine/target/release/agent-engine" --model "$MODEL" --port "${ENGINE_PORT:-18091}"
    ;;
  backend)
    exec "$ROOT/backend/.venv/bin/uvicorn" app.main:app --app-dir "$ROOT/backend" --host 127.0.0.1 --port "${API_PORT:-8010}"
    ;;
  *)
    echo "사용법: $0 engine|backend" >&2
    exit 2
    ;;
esac
