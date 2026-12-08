#!/usr/bin/env bash
# =============================================================================
#  Yang Coding 설치 스크립트 (macOS, Apple Silicon 권장)
#
#  새 PC 에서:
#    curl -fsSL https://raw.githubusercontent.com/jinugi011/AI-agent/main/install.sh | bash
#  또는 레포를 받은 뒤:
#    ./install.sh
#
#  옵션:
#    --dir <경로>        설치 위치 (기본: ~/AI-agent, 레포 안에서 실행하면 그 레포)
#    --repo <URL>        git 레포 주소 (기본: https://github.com/jinugi011/AI-agent.git)
#    --branch <이름>     브랜치 (기본: main)
#    --model <키>        auto | qwen4 | none   (기본: auto = qwen4, 메모리 32GB 미만이면 경고)
#                        Qwen4-35B-A3B GGUF UD-Q4_K_XL + 비전(mmproj) + n-gram 표(engram Q8_0), 약 56GB
#    --skip-vscode       VS Code 확장 설치 생략
#    --skip-intellij     IntelliJ 플러그인 설치 생략
#    -y, --yes           모든 질문에 '예'
#
#  여러 번 실행해도 안전합니다 (이미 설치된 단계는 건너뜀).
# =============================================================================
set -euo pipefail

REPO_URL="https://github.com/jinugi011/AI-agent.git"
BRANCH="main"
INSTALL_DIR=""
MODEL="auto"
SKIP_VSCODE=0
SKIP_INTELLIJ=0
ASSUME_YES=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    --repo) REPO_URL="$2"; shift 2 ;;
    --branch) BRANCH="$2"; shift 2 ;;
    --model) MODEL="$2"; shift 2 ;;
    --vision|--imagegen) shift 2 ;;      # 예전 옵션 (비전은 모델에 포함, 이미지 생성은 삭제됨)
    --skip-vscode) SKIP_VSCODE=1; shift ;;
    --skip-intellij) SKIP_INTELLIJ=1; shift ;;
    --skip-docker) shift ;;              # 예전 옵션 (Qdrant 삭제됨)
    -y|--yes) ASSUME_YES=1; shift ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    *) echo "알 수 없는 옵션: $1 (--help 참고)"; exit 1 ;;
  esac
done

CONFIG_DIR="$HOME/.config/local-agent"
mkdir -p "$CONFIG_DIR"
LOG="$CONFIG_DIR/install.log"
exec > >(tee -a "$LOG") 2>&1
echo "===== $(date '+%Y-%m-%d %H:%M:%S') 설치 시작 ====="

# ---- 출력 도우미 ---------------------------------------------------------------
step() { printf '\n\033[1;34m▶ %s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; WARNINGS+=("$*"); }
die()  { printf '\n\033[31m✗ %s\033[0m\n' "$*"; echo "로그: $LOG"; exit 1; }
WARNINGS=()

ask() { # ask "질문" → 0(예)/1(아니오)
  [[ $ASSUME_YES == 1 ]] && return 0
  local ans
  if [[ -r /dev/tty ]]; then read -r -p "  ? $1 [Y/n] " ans </dev/tty; else return 0; fi
  [[ -z "$ans" || "$ans" =~ ^[Yy] ]]
}

# ---- 0. 환경 확인 ---------------------------------------------------------------
step "환경 확인"
[[ "$(uname -s)" == "Darwin" ]] || die "현재는 macOS 만 지원합니다 (엔진이 Apple Metal GPU 를 사용)."
ARCH="$(uname -m)"
MEM_GB=$(( $(sysctl -n hw.memsize) / 1024 / 1024 / 1024 ))
ok "macOS $(sw_vers -productVersion) · $ARCH · 메모리 ${MEM_GB}GB"
[[ "$ARCH" == "arm64" ]] || warn "Intel Mac 은 GPU 가속이 없어 매우 느립니다 (Apple Silicon 권장)."
FREE_GB=$(df -g "$HOME" | awk 'NR==2{print $4}')
ok "디스크 여유 ${FREE_GB}GB"

if ! xcode-select -p >/dev/null 2>&1; then
  step "Xcode Command Line Tools 설치"
  xcode-select --install || true
  die "Command Line Tools 설치 창이 떴습니다. 설치를 마친 뒤 이 스크립트를 다시 실행하세요."
fi
ok "Xcode Command Line Tools"

# ---- 1. Homebrew + 기본 도구 -------------------------------------------------------
step "Homebrew 와 기본 도구"
if ! command -v brew >/dev/null 2>&1; then
  for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do [[ -x $b ]] && eval "$($b shellenv)"; done
fi
if ! command -v brew >/dev/null 2>&1; then
  ask "Homebrew 가 없습니다. 설치할까요? (관리자 비밀번호가 필요할 수 있음)" || die "Homebrew 가 필요합니다: https://brew.sh"
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" </dev/tty
  for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do [[ -x $b ]] && eval "$($b shellenv)"; done
fi
ok "Homebrew $(brew --version | head -1 | awk '{print $2}')"

NEED=()
command -v git >/dev/null || NEED+=(git)
command -v node >/dev/null || NEED+=(node)
command -v cargo >/dev/null || NEED+=(rust)
command -v llama-server >/dev/null || NEED+=(llama.cpp)  # yang-server 가 자식 프로세스로 띄운다
if (( ${#NEED[@]} )); then
  echo "  설치: ${NEED[*]}"
  brew install "${NEED[@]}"
fi
ok "git · node $(node --version) · $(cargo --version | awk '{print $1, $2}') · llama-server"

# ---- 2. 레포 받기 ----------------------------------------------------------------
step "에이전트 소스"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || echo "")"
if [[ -z "$INSTALL_DIR" && -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/server/Cargo.toml" ]]; then
  INSTALL_DIR="$SCRIPT_DIR"   # 레포 안에서 실행한 경우
fi
INSTALL_DIR="${INSTALL_DIR:-$HOME/AI-agent}"
if [[ -d "$INSTALL_DIR/.git" ]]; then
  ok "기존 레포 사용: $INSTALL_DIR"
  if [[ -z "$(git -C "$INSTALL_DIR" status --porcelain)" ]]; then
    git -C "$INSTALL_DIR" pull --ff-only origin "$BRANCH" || warn "git pull 실패 — 현재 버전으로 계속합니다."
  else
    warn "레포에 수정 중인 파일이 있어 git pull 을 건너뜁니다."
  fi
else
  [[ -e "$INSTALL_DIR" && -n "$(ls -A "$INSTALL_DIR" 2>/dev/null)" ]] && die "$INSTALL_DIR 가 비어 있지 않습니다. --dir 로 다른 위치를 지정하세요."
  git clone --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR" || die "git clone 실패. 비공개 레포라면 'gh auth login' 등으로 GitHub 로그인 후 다시 실행하세요."
  ok "받음: $INSTALL_DIR"
fi
cd "$INSTALL_DIR"

# ---- 3. Rust 서버 (yang-server) ---------------------------------------------------
step "Rust 서버 빌드 (API · n-gram 색인 · MCP · llama-server 감독)"
cargo build --release --quiet -p yang-server || die "서버 빌드 실패"
ok "target/release/yang-server"
STATE="${AGENT_STATE_DIR:-$INSTALL_DIR/data}"
mkdir -p "$STATE"
# 예전 위치(backend/data/agent_state)에 상태가 있으면 옮긴다 (원격 프로젝트·토큰·색인·규칙)
if [[ -d backend/data/agent_state && ! -e "$STATE/agent.env" && -z "$(ls -A "$STATE" 2>/dev/null)" ]]; then
  rmdir "$STATE" && mv backend/data/agent_state "$STATE" && ok "상태 폴더 이전: backend/data/agent_state → ${STATE#$INSTALL_DIR/}"
fi

# ---- 4. 코딩 모델 (Qwen4-35B-A3B GGUF · 비전 포함) ------------------------------------------
step "코딩 모델"
[[ "$MODEL" == "auto" ]] && MODEL=qwen4
M_REPO="unsloth/Qwen4-35B-A3B-GGUF"
M_DIR="models/Qwen4-35B-A3B-GGUF"
M_PATH="$INSTALL_DIR/$M_DIR/UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf"
case "$MODEL" in
  qwen4)
    (( MEM_GB >= 32 )) || warn "메모리 ${MEM_GB}GB — Qwen4-35B-A3B 는 32GB 이상을 권장합니다 (부족하면 agent.env 에서 ENGINE_CTX 를 줄이세요)."
    if [[ -f "$M_PATH" && -f "$M_DIR/mmproj-F16.gguf" ]] && ls "$M_DIR"/engram/*engram-Q8_0.gguf_file >/dev/null 2>&1; then
      ok "이미 있음: $M_DIR"
    else
      (( FREE_GB > 62 )) || die "디스크 공간 부족: 모델(~56GB)에 여유 62GB 이상 필요 (현재 ${FREE_GB}GB)"
      if ! command -v hf >/dev/null 2>&1; then
        brew install huggingface-cli >/dev/null 2>&1 || true
      fi
      command -v hf >/dev/null 2>&1 || die "hf 명령(Hugging Face CLI)을 설치하지 못했습니다: brew install huggingface-cli"
      echo "  다운로드: $M_REPO (UD-Q4_K_XL · mmproj-F16 · engram Q8_0, ~56GB, 중단돼도 다시 실행하면 이어받음)"
      hf download "$M_REPO" --include "UD-Q4_K_XL/*" "mmproj-F16.gguf" "engram/*Q8_0*" "engram/README.md" --local-dir "$M_DIR" \
        || die "모델 다운로드 실패 — 다시 실행하면 이어받습니다."
      ok "$M_DIR"
    fi
    # 서버 설정에 모델 경로가 없으면 기록
    if ! grep -q '^ENGINE_MODEL_PATH=' "$STATE/agent.env" 2>/dev/null; then
      {
        [[ -f "$STATE/agent.env" ]] || echo "# Yang Coding 서버 설정 (scripts/service.sh · local-agent 가 읽음, 바꾼 뒤 재시작)"
        echo "ENGINE_MODEL_PATH=\"$M_PATH\""
      } >> "$STATE/agent.env"
      ok "${STATE#$INSTALL_DIR/}/agent.env 에 모델 경로 기록"
    fi ;;
  none) warn "모델을 받지 않았습니다. 나중에: ./install.sh --model qwen4" ;;
  *) die "--model 은 auto|qwen4|none 중 하나여야 합니다" ;;
esac

# ---- 5. 웹 관리 화면 (yang-server 가 frontend/dist 를 :8010 에서 제공) ----------------------------
step "웹 관리 화면"
(cd frontend && npm ci --silent --no-audit --no-fund >/dev/null 2>&1 && npm run build --silent >/dev/null 2>&1) \
  && ok "frontend/dist" || warn "웹 관리 화면 빌드 실패 (웹 화면만 영향): cd frontend && npm ci && npm run build"

# ---- 6. VS Code 확장 ----------------------------------------------------------------
step "VS Code 확장"
CODE_BIN="$(command -v code || true)"
[[ -z "$CODE_BIN" && -x "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" ]] && CODE_BIN="/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
if [[ $SKIP_VSCODE == 1 ]]; then
  echo "  생략 (--skip-vscode)"
elif [[ -z "$CODE_BIN" ]]; then
  warn "VS Code 가 없어 확장 설치를 건너뜁니다. VS Code 설치 후 ./install.sh 를 다시 실행하세요."
else
  (
    cd vscode-extension
    npm ci --silent --no-audit --no-fund >/dev/null 2>&1
    rm -f ./*.vsix
    npx --no-install vsce package --no-dependencies --allow-missing-repository >/dev/null 2>&1
    "$CODE_BIN" --install-extension ./*.vsix --force >/dev/null 2>&1
  ) && ok "VS Code 확장 설치 (VS Code 에서 Developer: Reload Window)" || warn "VS Code 확장 설치 실패 — 로그 확인"
fi

# ---- 7. IntelliJ 플러그인 -------------------------------------------------------------
step "IntelliJ 플러그인"
IDE_APP=""
for app in "/Applications/IntelliJ IDEA.app" "/Applications/IntelliJ IDEA Ultimate.app" "/Applications/IntelliJ IDEA CE.app" \
           "$HOME/Applications/IntelliJ IDEA.app" "$HOME/Applications/IntelliJ IDEA Ultimate.app" "$HOME/Applications/IntelliJ IDEA Community Edition.app" \
           "/Applications/IntelliJ IDEA Community Edition.app"; do
  [[ -f "$app/Contents/Resources/build.txt" ]] && { IDE_APP="$app"; break; }
done
if [[ $SKIP_INTELLIJ == 1 ]]; then
  echo "  생략 (--skip-intellij)"
elif [[ -z "$IDE_APP" ]]; then
  echo "  IntelliJ 가 없어 건너뜁니다."
else
  BUILD="$(cat "$IDE_APP/Contents/Resources/build.txt")"        # 예: IC-252.26830.84
  MAJOR="${BUILD#*-}"; MAJOR="${MAJOR%%.*}"
  VER="$(defaults read "$IDE_APP/Contents/Info.plist" CFBundleShortVersionString)"  # 예: 2025.2.3
  if (( MAJOR < 252 )); then
    warn "IntelliJ $VER 은 지원하지 않습니다 (2025.2 이상 필요)."
  else
    JBR="$IDE_APP/Contents/jbr/Contents/Home"
    (
      cd intellij-plugin
      JAVA_HOME="$JBR" ./gradlew buildPlugin --quiet --console=plain \
        -PlocalIdePath="$IDE_APP" -Porg.gradle.java.installations.paths="$JBR" >/dev/null
    ) || die "IntelliJ 플러그인 빌드 실패"
    case "${BUILD%%-*}" in IC) PRODUCT="IdeaIC" ;; IU) PRODUCT="IntelliJIdea" ;; *) PRODUCT="" ;; esac
    if [[ -n "$PRODUCT" ]]; then
      PLUGINS_DIR="$HOME/Library/Application Support/JetBrains/${PRODUCT}${VER%.*}/plugins"
      mkdir -p "$PLUGINS_DIR"
      rm -rf "$PLUGINS_DIR/local-coding-agent-intellij"
      unzip -q -o intellij-plugin/build/distributions/local-coding-agent-intellij-*.zip -d "$PLUGINS_DIR"
      ok "IntelliJ $VER 플러그인 설치 (IntelliJ 재시작 필요)"
    else
      warn "알 수 없는 IntelliJ 제품($BUILD). Settings → Plugins → Install Plugin from Disk 로 직접 설치: intellij-plugin/build/distributions/"
    fi
  fi
fi

# ---- 8. 설치 위치 기록 (IDE 플러그인이 자동으로 찾음) ------------------------------------
step "설정 기록"
cat > "$CONFIG_DIR/config.json" <<EOF
{
  "agentRoot": "$INSTALL_DIR",
  "model": "$( [[ "$MODEL" == qwen4 ]] && echo "$M_PATH" )",
  "installedAt": "$(date '+%Y-%m-%dT%H:%M:%S')"
}
EOF
chmod +x scripts/*.sh 2>/dev/null || true
mkdir -p "$HOME/.local/bin"
ln -sf "$INSTALL_DIR/scripts/agent.sh" "$HOME/.local/bin/local-agent"
ok "$CONFIG_DIR/config.json"
ok "명령어: ~/.local/bin/local-agent (start | stop | status | update)"
if [[ ":$PATH:" != *":$HOME/.local/bin:"* ]] && ! grep -q '.local/bin' "$HOME/.zshrc" 2>/dev/null; then
  if ask "local-agent 명령을 쓰려면 ~/.local/bin 을 PATH 에 추가해야 합니다. ~/.zshrc 에 추가할까요?"; then
    printf '\n# Yang Coding\nexport PATH="$HOME/.local/bin:$PATH"\n' >> "$HOME/.zshrc"
    ok "~/.zshrc 에 PATH 추가 (새 터미널부터 적용)"
  else
    warn "~/.local/bin 이 PATH 에 없습니다. 전체 경로로 실행: ~/.local/bin/local-agent"
  fi
fi

# ---- 9. 확인 ------------------------------------------------------------------------
step "설치 확인"
[[ -x target/release/yang-server ]] && ok "서버 바이너리" || warn "서버 바이너리 없음"
command -v llama-server >/dev/null && ok "llama-server $(llama-server --version 2>&1 | grep -m1 -oE 'version: [0-9]+' || true)" || warn "llama-server 없음: brew install llama.cpp"

echo
echo "================================================================"
echo " 설치 완료: $INSTALL_DIR"
echo "================================================================"
echo " 시작하기"
echo "  1) local-agent start        # yang-server + llama-server 실행 (상시 실행: scripts/server-mode.sh on)"
echo "  2) VS Code: Cmd+Shift+P → 'Yang Coding: 채팅 열기' (오른쪽 사이드바)"
echo "     IntelliJ: 재시작 후 오른쪽 사이드바 'Yang Coding'"
echo "  3) 프로젝트 폴더를 열면 n-gram 색인을 만든 뒤 자연어로 요청"
echo "  4) (선택) Claude Code 등의 서브 에이전트: claude mcp add --transport http yang http://127.0.0.1:8010/mcp"
echo
echo " 매뉴얼: $INSTALL_DIR/docs/MANUAL.md   설치 로그: $LOG"
if (( ${#WARNINGS[@]} )); then
  echo
  echo " 확인할 사항:"
  for w in "${WARNINGS[@]}"; do echo "  - $w"; done
fi
