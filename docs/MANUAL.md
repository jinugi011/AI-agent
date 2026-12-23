# Yang Coding — 사용 매뉴얼

> 2026-12 리팩토링(Rust 서버 · Qwen4 단일 모델 · n-gram 색인 · MCP) 이후 기준. 리팩토링 전 매뉴얼은 git 태그 `pre-refactor`의
> `docs/MANUAL.md`에 있다. 변경 내역과 측정값은 [REFACTOR-PLAN.md](REFACTOR-PLAN.md) · [refactor-baseline.md](refactor-baseline.md).

## 1. 구성

| 구성 요소 | 위치 | 역할 |
|---|---|---|
| `yang-server` (Rust, axum) | `server/` → `target/release/yang-server` | `:8010` 관리 API · 웹 관리 화면 · MCP(`/mcp`) / `:18091` 엔진 API (플러그인 로컬 모드용) |
| llama-server (llama.cpp) | Homebrew `llama.cpp` | `yang-server`가 `:18095`로 자식 프로세스로 띄우고 감시·재시작 |
| 모델 | `models/Qwen4-35B-A3B-GGUF/` | `UD-Q4_K_XL` 본체 + `mmproj-F16`(비전) + `engram/*Q8_0`(n-gram 표, CPU mmap) |
| 상태 폴더 | `data/` (`AGENT_STATE_DIR`로 변경 가능) | `agent.env`(서버 설정) · 토큰 · `remote_projects.json` · `index/*.db`(n-gram 색인) · `glossary/` · `arch/` · `rules/` · `worklog/` · 로그 |
| 웹 관리 화면 | `frontend/` → `frontend/dist` | 원격 프로젝트 · 작업 전달 · 규칙 · 원격 접속 · 접속 토큰 · 플러그인 다운로드 |
| VS Code 확장 | `vscode-extension/` | 채팅 · 도구 실행 · 하네스(찾기→수정→검증→완료) · 색인 첫 실행 흐름 |
| IntelliJ / Android Studio 플러그인 | `intellij-plugin/` | VS Code 확장과 같은 기능 (같은 하네스 규격 `harness/spec`) |
| 평가 스크립트 | `eval/` | 검색 품질 · 코딩 · 엔진 속도 · 모델 (표준 라이브러리만 사용) |

```text
VS Code / IntelliJ ──(로컬: :18091 · 원격: 토큰)──┐
웹 관리 화면 ───────────────────────────────────┼─► yang-server ──► llama-server ──► Qwen4-35B-A3B (Metal)
Claude Code · Gemini CLI 등 (MCP) ──────────────┘        └─► data/index/<project>.db (SQLite FTS5 n-gram)
```

## 2. 설치

### 2.1 설치 스크립트 (권장)

```bash
curl -fsSL https://raw.githubusercontent.com/jinugi011/AI-agent/main/install.sh | bash
# 또는 레포 안에서
./install.sh
```

| 단계 | 내용 |
|---|---|
| 도구 | Homebrew로 `git` · `node` · `rust` · `llama.cpp` |
| 서버 | `cargo build --release -p yang-server`. 예전 상태 폴더(`backend/data/agent_state`)가 있으면 `data/`로 옮긴다 |
| 모델 | `unsloth/Qwen4-35B-A3B-GGUF`에서 `UD-Q4_K_XL/*` · `mmproj-F16.gguf` · `engram/*Q8_0*` (~56GB, 이어받기 가능). `data/agent.env`에 `ENGINE_MODEL_PATH` 기록 |
| 웹 관리 화면 | `frontend`에서 `npm ci && npm run build` |
| 플러그인 | VS Code 확장 패키징·설치, IntelliJ(2025.2 이상) 플러그인 빌드·설치 |
| 명령 | `~/.local/bin/local-agent` (`start` · `stop` · `restart` · `status` · `logs` · `update`) |

옵션: `--dir <경로>` · `--branch <이름>` · `--model auto|qwen4|none` · `--skip-vscode` · `--skip-intellij` · `-y`.
메모리는 32GB 이상을 권장한다(실행 중 llama-server 약 25GB). 부족하면 `data/agent.env`의 `ENGINE_CTX`를 줄인다.

### 2.2 수동 설치

```bash
brew install git node rust llama.cpp huggingface-cli
cargo build --release -p yang-server
hf download unsloth/Qwen4-35B-A3B-GGUF --include "UD-Q4_K_XL/*" "mmproj-F16.gguf" "engram/*Q8_0*" \
  --local-dir models/Qwen4-35B-A3B-GGUF
mkdir -p data && echo "ENGINE_MODEL_PATH=\"$PWD/models/Qwen4-35B-A3B-GGUF/UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf\"" >> data/agent.env
(cd frontend && npm ci && npm run build)
scripts/agent.sh start
```

### 2.3 플러그인

| IDE | 설치 파일 | 설치 |
|---|---|---|
| VS Code | `vscode-extension/local-coding-agent-<버전>.vsix` (`npm run package`) | 확장 탭 → `…` → **VSIX에서 설치…** 또는 `code --install-extension <파일> --force` → **Developer: Reload Window** |
| IntelliJ IDEA 2025.2+ | `intellij-plugin/build/distributions/local-coding-agent-intellij-<버전>.zip` (`./gradlew buildPlugin`) | Settings → Plugins → ⚙ → **Install Plugin from Disk…** → 재시작 |
| Android Studio | `intellij-plugin/build-android/distributions/local-coding-agent-android-studio-<버전>.zip` | 위와 같음 |

다른 PC용 설치 파일은 웹 관리 화면 **플러그인** 메뉴에서도 받을 수 있다. 빌드할 때 이 맥의 Tailscale 주소
(`data/tailscale_url` → `http://…:18010`)가 기본 서버 주소로 들어간다. 다른 주소: `YANG_SERVER_URL=http://… npm run package`.

## 3. 실행

| 방법 | 명령 | 언제 |
|---|---|---|
| 한 번 실행 | `local-agent start` / `stop` / `status` / `logs` | 이 맥에서만 쓸 때 |
| 상시 실행 (launchd) | `scripts/server-mode.sh on` (`off` · `reload` · `status`) | 원격 PC에서 쓸 때. 잠자기 방지 + `com.localagent.engine`(KeepAlive) + `com.localagent.watchdog`(1분마다 점검) |
| 개발 | `scripts/dev.sh` | launchd 서비스를 끈 상태에서 서버 + Vite(:5173) |

- 서버 설정은 `data/agent.env`. 바꾼 뒤 재시작해야 적용된다. 상시 실행 중 재시작: `launchctl kickstart -k gui/$(id -u)/com.localagent.engine`
- 로그: `data/engine.log`(서버) · `data/llama-server.log`(모델) · `data/watchdog.log` · `data/remote_access.log`
- 프로젝트를 `~/Desktop`·`~/Documents`에 두지 않는다 (macOS 보호 폴더라 launchd 서비스가 읽지 못해 종료 코드 78).

주요 설정 (`data/agent.env`):

| 변수 | 기본 | 설명 |
|---|---|---|
| `ENGINE_MODEL_PATH` | — | 모델 본체 1번 분할 파일. 같은/상위 폴더의 `mmproj-*`·`engram/`을 자동으로 찾는다 |
| `ENGINE_CTX` | 65536 | 컨텍스트 길이 |
| `ENGINE_KV_TYPE` | f16 | KV 캐시 형식 (`q8_0` 권장) |
| `ENGINE_ENGRAM` | q8_0 | n-gram 표 정밀도 (`engram/*-<형식>.gguf_file`, 없으면 본체에 든 IQ4_NL) |
| `ENGINE_LS_UBATCH` · `ENGINE_LS_CACHE_RAM` | 512 · 4096 | 프롬프트 처리 배치 · 프롬프트 캐시(MB) |
| `ENGINE_LS_MTP` · `ENGINE_LS_DRAFT_MAX` | on · 2 | MTP 추측 디코딩 |
| `ENGINE_REASONING` | high | 생각 강도 (`xhigh`·`high`·`low`) |
| `API_PORT` · `ENGINE_PORT` · `ENGINE_LS_PORT` | 8010 · 18091 · 18095 | 포트 |
| `AGENT_STATE_DIR` | `<레포>/data` | 상태 폴더 |

## 4. 사용

### 4.1 IDE에서 코딩

1. 프로젝트 폴더를 열고 오른쪽 사이드바의 **Yang Coding** 채팅을 연다 (VS Code: `Cmd+Shift+P` → **Yang Coding: 채팅 열기**).
2. **첫 실행**: 플러그인이 `/api/index/status`로 색인을 확인한다. 없거나 오래됐으면 진행률(`🔎 프로젝트 색인 중 n/m 파일`)을
   보여 주며 n-gram 색인을 만든 뒤 요청을 시작한다. 기다리기 싫으면 **색인 없이 시작**. 이후에는 바뀐 파일만 증분 색인한다.
3. 자연어로 요청한다. 에이전트는 관련 코드(검색 + 용어집 + LLM 검색어 확장)·규칙·아키텍처·작업 기록을 받아 일하고,
   하네스가 **찾기 → 수정 → 검증 → 완료**를 코드로 강제한다 (READ 전 EDIT 금지, 보호 파일·금지 명령, 수정 전후 검사 비교,
   새로 생긴 오류만 실패로 계산, 최대 3회 수정 후 남은 실패는 그대로 보고).
4. 오류 로그를 붙여 넣어 고치는 기능은 플러그인에만 있다 (서버·웹에서는 삭제됨).

승인 설정: `approveEdits`(auto/ask) · `approveCommands` · `approveFileOps`. 패키지·SDK 설치 명령은 항상 매번 승인받는다. 단, MCP `ide_task`로 받은 작업은 되돌릴 수 없는 명령(`rm -rf`, `git reset --hard`, `git restore`, `git push --force` 등)만 묻고 나머지는 바로 실행한다.

### 4.2 규칙 (선호 · 제약 · 가이드라인)

채팅의 규칙 메뉴나 웹 관리 화면에서 관리한다 (`/api/rules`, `data/rules/global.json` · `data/rules/<project>.json`).
규칙은 프롬프트 문구가 아니라 하네스가 코드로 검사한다 (`protect_path` · `forbid_command` · `require_check` · `guideline` 등, REFACTOR-PLAN 9-3).

### 4.3 웹 관리 화면

`http://127.0.0.1:8010/` (원격: Tailscale 주소). 메뉴:

| 메뉴 | 내용 |
|---|---|
| Yang Coding | 원격 프로젝트 등록·색인 상태 · 아키텍처·코딩 규칙 보기 · **작업 전달**(특정 PC의 IDE에 작업 보내기) · 규칙 |
| 모델 전환 | Qwen4 · 3D · 2D 중 하나를 켜기 · 끄기 (4.6) |
| 3D 만들기 | 그림이나 글로 3D 모델 · 텍스처 · 리깅 · 동작을 만들고 브라우저에서 돌려 보고 GLB 로 받기 (4.6) |
| 2D 애니메이션 | 게임 컷신 영상(그림이나 글로, 이어 만들기) · 캐릭터 스프라이트 시트 (4.7) |
| 모델 뷰어 | 만든 3D 모델 목록과 보기: 텍스처 · 툰 · 형태만, 뼈대, 폴리곤 선, 동작 재생, 삼각형·뼈 수. 내 GLB 를 끌어다 놓아도 열린다 |
| 코드 질문 | 색인된 프로젝트의 코드·구조와 Yang Coding 자체(하네스 규칙·엔진 컨텍스트 크기 등)를 자연어로 묻고 답하기. 답의 파일 경로를 누르면 원문, 답마다 프롬프트·캐시 토큰 / 컨텍스트 창 표시. 파일은 고치지 않음 (4.5) |
| 원격 접속 | Tailscale 경로 상태 · 최근 원격 접속 기록 |
| 접속 토큰 | 기기별 토큰 발급(한 번만 표시, 서버엔 해시만) · 폐기 · 기본 토큰 재발급 · **MCP 설정 문구 복사** |
| 플러그인 | VS Code · IntelliJ · Android Studio 최신 설치 파일 다운로드 |

### 4.4 MCP — 다른 AI의 서브 에이전트로 쓰기

**쉬운 방법 — 플러그인 메뉴**: 채팅 입력창의 **🔌 MCP** 버튼(0.13.0 부터, Qwen4 가 꺼져 있어도 보인다). 또는 VS Code는 Yang Coding 채팅 창 제목줄의 🔌 버튼(명령 팔레트 `Yang Coding: 외부 AI 연결`), IntelliJ는 도구 창 제목줄의 🔌 버튼 또는 **Tools → Yang Coding → 외부 AI 연결**.
Claude Code · Codex · Google Antigravity 중 고르면 플러그인이 지금 쓰는 서버 주소(로컬 `127.0.0.1:8010/mcp` / 원격은 서버 주소 + 토큰)로 등록한다. 각 AI의 새 세션부터 `yang` 도구가 보인다. 해제는 `외부 AI 연결 해제`.

| 클라이언트 | 메뉴가 쓰는 곳 |
|---|---|
| Claude Code | `claude mcp add -s user --transport http yang <url> [--header "Authorization: Bearer <토큰>"]` (CLI가 없으면 `~/.claude.json`) |
| Claude 앱 (데스크톱) | `claude_desktop_config.json` → `mcpServers.yang` `command: …/yang-server`, `args: ["mcp"]`. 서버가 있는 맥에서만. 앱을 완전히 종료했다가 다시 연다 |
| Codex | `~/.codex/config.toml` → `[mcp_servers.yang]` `url` · `http_headers` · `tool_timeout_sec = 1800` |
| Google Antigravity | `~/.gemini/config/mcp_config.json` → `mcpServers.yang.serverUrl` · `headers` · `timeoutSeconds` |

바꾸기 전 파일은 `<파일>.yang-bak`으로 한 번 남기고, 토큰이 들어가므로 권한 600으로 쓴다.
**두 창으로 쓰기**: IDE에 Claude(또는 Codex · Antigravity) 창과 Yang Coding 창을 같이 띄우고, Claude에게 `ide_task`로 맡기라고 하면 Yang 창이 작업을 받아(승인 없이 바로 시작) 고치고 하네스로 검증한다. 로컬 모드에서도 작업을 받는다.

| 클라이언트 | 직접 설정 |
|---|---|
| Claude Code (같은 맥) | `claude mcp add --transport http yang http://127.0.0.1:8010/mcp` |
| Claude Code (다른 PC) | `claude mcp add --transport http yang http://<맥>.ts.net:18010/mcp --header "Authorization: Bearer <토큰>"` |
| stdio 클라이언트 (Claude Desktop 등) | 명령 `…/target/release/yang-server`, 인자 `mcp` |
| Gemini CLI | `~/.gemini/settings.json` → `mcpServers.yang.httpUrl` + `headers` |

| 도구 | 하는 일 |
|---|---|
| `list_projects` · `index_status` | 등록된 프로젝트와 색인 상태 |
| `search_code` | n-gram 검색 (모델 호출 없음) |
| `code_task` | 로컬 모델이 관련 코드를 읽고 한 번에 답한다. `patch`(unified diff) · `code` · `review` · `explain`. **파일은 고치지 않는다** |
| `ide_task` · `get_task` | 그 프로젝트가 열린 IDE 플러그인에 작업을 보내 하네스 검증까지 거쳐 파일을 고친다. IDE가 꺼져 있으면 바로 오류와 함께 `code_task`를 권한다 |
| `model3d_create` · `model3d_status` · `model3d_cancel` | 채팅에 붙인 그림(또는 글)으로 텍스처·리깅된 3D 모델을 만든다 (4.6) |
| `model3d_list` · `model3d_continue` | 웹·플러그인에서 직접 만든 것까지 최근 3D 작업을 보고, 거기에 리깅·동작을 이어서 넣는다 (4.6) |
| `model3d_moves` | 넣을 수 있는 동작 전부(길이 · 반복 여부)와 동작 묶음 (4.6) |
| `anim2d_create` · `anim2d_status` · `anim2d_list` · `anim2d_cancel` · `anim2d_sheet` | 게임 컷신 영상 · 스프라이트 시트를 만든다 (4.7) |
| `image2d_create` | 글로 게임 일러스트를 그린다 — 캐릭터 · 배경 · 스토리 씬 · 카드 · 아이템, 애니 · 극장판 · 만화 · 웹툰 (4.8). 진행 · 결과는 `anim2d_status` |
| `engine_status` · `engine_switch` | 지금 메모리를 쓰는 엔진(코딩 · 3d · 2d · off)을 보고, 3d · 2d · off 로 바꾼다. Qwen4 켜기는 사람이 직접 |

- `task`는 영어로, 대상 파일·기대 결과·제약을 구체적으로 쓴다. 답 언어는 `answer_language`(기본 `en`).
- 모델은 한 번에 요청 하나다. **IDE 대화 요청이 대기 중인 MCP 요청보다 먼저** 처리되고, MCP는 대기 순번을 진행 알림으로 받는다.
- MCP 호출은 작업 로그(`data/ide_logs/`)에 남는다.

### 4.5 코드 질문 (웹)

웹 관리 화면 **코드 질문**에서 프로젝트를 고르고 묻는다. 예) "프로젝트 구조는?", "하네스는 어떤 기준으로 검증해?", "컨텍스트 크기는?"

- 서버(`POST /api/ask`)가 IDE와 같은 검색(`/api/context`: n-gram + 용어집 + LLM 검색어 확장)으로 관련 코드를 찾고, 프롬프트를
  **시스템 정보**(엔진 설정 · `harness/spec/README.md` · 계획서 9-2~9-4) → **프로젝트**(색인 상태 · 규칙 · 아키텍처 문서 · 폴더 구조 · 상위 파일 원문 2개 · 검색 조각 · 작업 기록) → 대화 이력(최근 8개) → 질문 순서로 만든다.
- 답은 최대 3,000토큰, 스트리밍. 대화는 브라우저에 프로젝트별로 저장된다 (**새 대화**로 비움).
- 색인된 프로젝트만 고를 수 있다. 답이 오래된 코드를 말하면 IDE에서 프로젝트를 다시 색인한다.
- 원격 토큰 요청에는 열려 있지 않다 (로컬 · 본인 Tailscale 계정만).

### 4.6 모델 켜고 끄기 · 3D 모델 만들기

Qwen4 · 3D 엔진 · 2D 영상 모델은 메모리(36GB)에 같이 올라가지 않아 **한 번에 하나만** 쓴다. 웹 관리 화면 **모델 전환**에서 고른다. 고른 상태는 재부팅해도 유지된다. **꺼 둔 Qwen4 는 직접 켤 때만 켜진다**: 왼쪽 메뉴 위의 `Qwen4 켜기/끄기` 버튼, 모델 전환의 코딩, 또는 플러그인의 `/model start`.

| 모드 | Qwen4 | 3D 스튜디오 |
|---|---|---|
| 코딩 | 켜짐 | 꺼짐 |
| 3D 작업 | **바로 꺼짐** (하던 응답은 끊김) | 켜짐 |
| 2D 영상 | 바로 꺼짐 | 꺼짐 (2D 영상 모델이 메모리를 씀) |
| 모두 끄기 | 하던 응답이 끝나면 꺼짐 | 꺼짐 |

3D · 2D 작업을 시작하면 그 모드로 저절로 바뀐다. 작업이 도는 동안에는 다른 모드로 바뀌지 않고, '작업을 중단하고' 버튼(`force`)으로만 끊고 바꾼다.

**작업 대기열** — 3D 와 2D 작업은 하나의 줄에 선다. 앞 작업이 돌고 있을 때 들어온 작업은 거절하지 않고 `queued`(대기 중) 상태로 기다리다가, **들어온 순서대로** 하나씩 저절로 시작한다(3D 다음에 2D 가 오면 그때 2D 모드로 바뀐다). MCP 로 여러 개를 한꺼번에 보내도 된다: 결과에 `queue`(몇 번째인지)와 "대기 n번째" 안내가 붙고, `engine_status` 의 `queue` 에 지금 도는 작업과 기다리는 작업 id 가 나온다. 기다리는 작업은 `취소`(웹의 `대기 취소`, MCP `model3d_cancel` · `anim2d_cancel`)로 줄에서 뺀다. 줄은 서버 메모리에만 있어 **서버를 다시 켜면 기다리던 작업은 사라진다**(끝난 작업 기록은 남는다). 기다리는 3D 작업은 끝난 뒤에만 이어 만들 수 있다.

코딩 모드가 아닐 때 온 코딩 요청은 Qwen4 를 다시 켜지 않고, 꺼져 있다는 안내를 돌려받는다.

**웹에서 만들기** — **3D 만들기**에서 그림을 끌어다 놓거나 붙여넣고(또는 글로 설명하고) **만들기**를 누른다. 작업을 시작하면 Qwen4 가 꺼지고, 끝나도 꺼진 채로 있다. 한 번에 하나씩 만들고, 그동안 누른 것은 대기열에 들어가 차례로 만든다.

- 순서: (글이면 그림 →) 3D·텍스처 → 정리 → 리깅 → 동작. 물건·동물은 정리까지만 된다.
- 그림은 하나의 대상, 전신, 팔이 몸에서 떨어진 자세, 단순한 배경이 좋다. PNG · JPG · WebP, 25MB 까지.
- 최근 작업 20개가 목록에 남는다. 파일 원본은 `~/image-to-3dlab/output` 에 있다.

**채팅(MCP)에서 만들기** — Claude Code 같은 MCP 클라이언트의 채팅에 그림을 넣고 "이 그림으로 리깅까지 된 3D 모델 만들어줘"라고 한다.

- 같은 맥: 그림 파일 경로를 그대로 쓴다. 그림만 보이고 파일 경로를 알 수 없는 채팅 앱에서는 파일 경로를 적어 주거나 웹 화면을 쓴다.
- 다른 PC: 클라이언트가 그림을 먼저 올린다.
  `curl -H "Authorization: Bearer <토큰>" --data-binary @그림.png http://<맥>.ts.net:18010/api/model3d/images` → `image_id`

- 웹이나 플러그인에서 직접 만든 모델도 Claude 가 이어받는다. 예) "방금 만든 모델에 걷기 동작 넣어줘"
- 반대로 Claude 가 시작한 작업은 플러그인 채팅과 웹 화면에 바로 나타나고, 거기서 취소·저장·이어 만들기를 할 수 있다.

**게임 용도 (`target`)** — 면 수 · 텍스처를 따로 고르지 않을 때 게임에 맞춰 채운다. 직접 고른 `faces` · `texture_size` · `detail` 이 먼저다.

| target | 캐릭터 | 물건 | 텍스처 | 쓰는 곳 |
|---|---|---|---|---|
| `mobile` | 1만 면 | 4천 면 | 1024 | 휴대폰 게임 · 많이 깔리는 소품 |
| `pc` | 2만5천 면 | 1만2천 면 | 2048 | PC · 콘솔 |
| `hero` | 5만 면 + 표면 다듬기 | 5만 면 + 표면 다듬기 | 4096 | 주인공 · 컷신 클로즈업 |
| `toon` | 4만 면 + 표면 다듬기 | 2만 면 + 표면 다듬기 | 4096 | 카툰 렌더링(툰 셰이더). 명암 경계가 깔끔하고 그림의 선 · 무늬가 살아 있게 |

정리 단계는 10~20초라 면 수는 만드는 시간에 거의 영향이 없다. 시간은 대부분 3D 모델 단계(Pixal3D, 물건 2~15분)이고, 모양이 복잡할수록(책장 · 쌓인 짐) 길어진다. 3D 작업 중에 Unity · Unreal 처럼 GPU 를 쓰는 프로그램이 돌면 더 느려진다.

**여러 동작을 한 파일에 (`moves`)** — 사람형 캐릭터에 동작을 여러 개 넣으면 GLB 하나에 동작마다 이름 붙은 클립으로 들어간다(Unity · Unreal 에서 클립이 따로 보인다). 첫 동작 뒤로 하나에 5~20초씩 더 걸린다.

- 묶음: `basic`(대기 · 걷기 · 달리기 · 점프), `combat`(전투 자세 · 대기 · 걷기 · 달리기 · 훅 · 연타 · 발차기 · 맞기 · 쓰러짐 · 구르기), `npc`(대기 · 두리번 · 걷기 · 인사 · 앉기 · 환호), `all`(27개 전부). 묶음과 동작을 섞어도 된다: `["combat", "sprint", "death_2"]`.
- 동작은 27가지(다시 찍은 것까지 30개): 대기 2 · 걷기 2 · 달리기 · 전력 질주 · 점프 · 전투 자세 · 훅 · 잽 · 원투 · 연타 · 발차기 · 맞기 · 쓰러짐 2 · 구르기 · 살금살금 2 · 옆걸음 2 · 좀비 걷기 · 인사 · 앉기 · 환호 · 춤 2. `model3d_moves` 가 전부 보여 준다.
- `in_place`: `true` 면 모든 동작을 제자리에서(게임 캐릭터 컨트롤러용), 비우면 반복 동작은 제자리 · 한 번 하는 동작은 나아간다. `speed`(0.5~2.0)는 재생 속도, `arms_away`(0~25도)는 갑옷 · 큰 어깨 캐릭터의 손이 엉덩이에 묻히지 않게 팔을 벌린다.
- 웹 ‘3D 만들기’: `게임 용도`, 어디까지 = 동작일 때 `동작`(묶음 또는 하나)과 `이동`. 끝난 작업의 `동작 넣기`에서도 묶음을 고를 수 있다.
- 예) "이 그림으로 모바일용 캐릭터 만들고 전투 동작 묶음을 제자리로 넣어줘" → `target: mobile, moves: combat, in_place: true`
- 목록에 없는 동작은 Mixamo 같은 곳의 FBX 에서 `copy_from` 으로 가져온다 (아래 '기존 에셋에서 리깅 · 동작 복사').

**멈추기와 지우기** — 웹 ‘3D 만들기’에서 진행 중이면 `멈추기`(끝난 단계는 남는다) 또는 `멈추고 지우기`, 끝난 작업은 `지우기`. 그림과 3D 파일을 `data/model3d/trash` 로 옮기고 7일이 지난 것은 다음에 지울 때 완전히 없앤다. 다른 작업이 같이 쓰는 파일은 남긴다. 이 맥과 허용된 Tailscale 계정에서만 되고, 접속 토큰이나 MCP 로는 지울 수 없다.

**한 번에 지우기와 용량 확보** — ‘3D 만들기’의 작업 목록과 ‘모델 뷰어’의 모델 목록에서 여러 개(또는 `전체 선택`)를 체크해 지운다. `완전히 지우기`(기본)는 바로 용량이 늘고, 끄면 휴지통에 7일 보관한다. 화면 위에 만든 파일 · 휴지통 · 남은 공간이 나오고 `휴지통 비우기`, `폴더 열기`(서버 맥의 Finder)가 있다. 작업 목록은 최근 100개까지 남고, 모델 뷰어에는 남아 있는 모델이 모두 나온다.

‘모델 뷰어’ 목록에서는 모델을 하나씩 지운다(원본 · 정리 · 리깅 · 동작 따로). 이것도 휴지통으로 옮긴다.

**기존 에셋에서 리깅 · 동작 복사** — ‘3D 만들기’에서 사람형 캐릭터 작업을 고르고 `기존 에셋에서 리깅 · 동작 복사`를 연다. 원본은 만들어 둔 모델에서 고르거나 FBX · GLB 파일(250MB 까지)을 가져온다. 가져온 파일은 뼈대와 동작만 남기고 버리며, 원본 목록에 남아 다시 쓸 수 있다.

- `뼈대까지`: 결과가 원본과 같은 뼈 이름 · 구조를 갖는다. 같은 게임 애니메이터에 쓸 때 고른다. 무기 · 치마 · 머리카락 뼈도 들어가지만 새 모델의 옷이나 머리카락에 붙지는 않는다(치마는 다리를 따라 움직인다).
- `동작만`: 새 모델의 뼈대는 그대로 두고 동작만 넣는다.
- 체형과 기본 자세(T자 · A자)가 달라도 된다. 손 근처 옷자락이 손에 잘못 붙어 있으면 함께 고친다. 손가락 뼈를 구별할 수 없는 모델은 손가락이 손과 함께 움직인다.
- 리깅된 모델이면 3D 엔진 없이 1분 안에 끝난다. 아니면 리깅부터 한다. 원본도 대상도 사람형이어야 한다(동물 · 물건은 안 된다).
- 채팅(MCP)에서는 `model3d_create` · `model3d_continue` 의 `copy_from`(이 맥의 .fbx/.glb 경로 또는 작업 id)과 `copy_mode`(`rig` · `motion`). 예: "방금 만든 캐릭터에 Ally.fbx 의 리깅과 동작을 복사해줘"
- 플러그인(0.16.0 부터): 🧊 3D 메뉴 → `기존 에셋에서 리깅 · 동작 복사`, 또는 채팅에 `/3d 복사`. 옮겨 받을 모델 → 원본(가져온 에셋 · 만든 모델 · FBX/GLB 파일) → 뼈대까지/동작만 순서로 고른다. 가져온 원본을 목록에서 지우는 것은 웹에서만 된다.
- 원본을 읽는 데 Blender 를 쓴다(`BLENDER` 로 위치 변경).

**그림 + 글** — 그림과 함께 `더할 설명`을 적으면(예: 도포에 금색 자수, 또렷한 이목구비) FLUX.2 가 그림을 글대로 다듬고, 그 그림으로 3D 를 만든다. 다듬은 그림은 3D 를 만드는 동안 화면에 보이니 마음에 안 들면 멈추면 된다. 다듬는 데 5분쯤 더 걸리고, 적지 않은 작은 부분이 바뀔 수 있으니 꼭 지킬 부분도 함께 적는다. 비우면 그림 그대로 만든다. 플러그인 0.15.0 부터, 채팅에서는 `/3d 이름 | 설명`.

**정밀도와 텍스처** — 만들 때 고르거나, 완성된 모델에서 `다시 정리`로 새 결과를 만든다 (모양은 다시 만들지 않고, 리깅 · 동작이 있으면 그것까지 다시 한다. 키와 뼈 이름은 유지되고 예전 결과도 남는다).

| 정밀도 | 내용 |
|---|---|
| 가볍게 `light` · 게임용 `game`(기본) · 정밀하게 `more` | 1만 · 2만 · 4만 면 |
| 고정밀 `high` | 5만 면 + 표면 다듬기 (옆에서 본 얼굴이 깨끗해진다) |
| 얼굴 정밀 `hero` | 몸 3.2만 면 + 얼굴을 확대한 그림으로 따로 만들어 붙임. 사람형만, 훨씬 오래 걸림 |

텍스처는 1024 · 2048(기본) · 4096. 플러그인은 0.13.1 부터.

**MCP 로 시킬 때의 기본값은 4만 면 · 텍스처 2048** 이다(웹과 플러그인은 2만 면 · 2048). 부르는 AI 가 `detail` · `faces`(1,000 ~ 200,000 면을 직접 지정) · `texture_size` 로 바꿀 수 있으니 "모바일용으로 1만 면, 1024 로"처럼 말하면 된다.

**리깅 정밀도** — 만들 때 고르고, 완성된 뒤에도 바꿀 수 있다 (다시 리깅하지 않고 바로 바뀐다). 0.12.9 부터 플러그인에도 있다.

| 값 | 뼈 | 쓰임 |
|---|---|---|
| 정밀 `full` (기본) | 손가락 마디까지, 약 52개 | 손이 보이는 주인공 |
| 보통 `knuckles` | 손가락마다 1개, 약 32개 | 일반 게임 캐릭터 |
| 간단 `body` | 손가락 없이, 약 22개 | 모바일 · 멀리 있는 캐릭터 |

손가락이 뭉친 캐릭터는 처음부터 뼈가 더 적다. Claude 에게는 "손가락 뼈 없애줘"처럼 말하면 된다 (`model3d_continue` 의 `rig_detail`).

**받는 파일 이름** — 만들 때 지은 이름으로 받는다: `이름.glb` · `이름_finished.glb` · `이름_rigged.glb` · `이름_walk.glb`(동작 이름)

**플러그인에서 만들기** (VS Code · IntelliJ · Android Studio, 0.12.8 부터)

- 채팅 입력창의 **🧊 3D** 버튼, 채팅 창 위쪽 아이콘, 명령 팔레트 `Yang Coding: 3D 모델 만들기`(JetBrains 는 Tools → Yang Coding): 그림·글로 만들기, 만든 모델에 리깅·동작 넣기, 진행 상태, 저장, 뷰어, 취소, Qwen4 켜기/끄기
- 탐색기(프로젝트 창)에서 그림 파일 우클릭 → **이 그림으로 3D 모델 만들기**
- 채팅에 그림을 첨부하고 `/3d 이름` 을 입력해도 된다.

| 명령 | 하는 일 |
|---|---|
| `/3d 그림` | 파일을 골라 만들기 |
| `/3d a small red dragon toy` | 글로 만들기 (영어가 더 정확) |
| `/3d 동작 기수` · `/3d 물건 나무 상자` | 앞에 `물건` · `모델만` · `정리` · `리깅` · `동작` 을 붙여 종류와 끝낼 단계를 정함 |
| `/3d 상태` · `/3d 취소` · `/3d 뷰어` | 진행 확인 · 중단 · 브라우저로 보기 |
| `/3d 저장 [폴더]` | 결과 GLB 를 열린 프로젝트에 저장 (기본 `assets/models`, 있는 파일은 덮어쓰지 않음) |
| `/model start` · `/model stop` | Qwen4 켜기 · 끄기. 원격 토큰으로 접속한 PC 에서는 쓸 수 없다 |

3D 엔진은 `~/image-to-3dlab`(AssetFurnace, 위치는 `STUDIO_3D_DIR` 로 변경)의 FLUX.2 klein 4B(그림) · BiRefNet(배경 제거) · Pixal3D(3D·텍스처) · SkinTokens(리깅)이다. 로그는 `data/studio3d.log`.

### 4.7 2D 애니메이션 — 게임 컷신 · 스프라이트

웹 관리 화면 **2D 애니메이션**, 또는 MCP `anim2d_create`. 모델은 **Wan 2.2 TI2V-5B** 의 MLX 8비트판(`AbstractFramework/wan2.2-ti2v-5b-diffusers-8bit`, 17GB, Apache-2.0)이고 `~/anim2d`(`ANIM_2D_DIR`)의 mlx-gen 으로 돌린다. 14B 모델들은 36GB 에 올라가지 않아 쓰지 않는다.

| 종류 | 입력 | 결과 | 이 맥(M3 Max)에서 걸린 시간 |
|---|---|---|---|
| 컷신 | 장면 설명(필수, 영어 권장) + 첫 장면 그림(선택) · 화면(가로 832×480 · 세로 480×832 · 정사각 608 · 가로 작게 640×352) · 카메라(고정 · 다가가기 · 물러나기 · 좌우로 훑기 · 돌기 · 손으로 든 듯) | `clip.mp4`(24fps) · `poster.png` | 5초 가로 약 22분 · 2초 약 6분 · 15초 약 70분 |
| 스프라이트 | 캐릭터 그림(필수) + 동작(대기 · 걷기 · 달리기 · 공격 · 연속 공격 · 점프 · 피격 · 쓰러짐 · 기술 · 승리) | 배경을 지운 `frames/*.png` · `sheet.png` + `sheet.json`(칸 위치 · fps · 발 기준점) · `preview.gif` · `clip.mp4` | 1.4초 약 3분 (메모리 약 20GB) |

- 컷신 길이는 **최대 30초**. 한 번에 만들 수 있는 것은 5초라, 5초가 넘으면 5초씩 나눠 만들고(다음 구간은 앞 구간의 마지막 장면에서 시작) `full.mp4` 로 이어 붙인다. MCP 는 `seconds`, 구간마다 다른 장면은 `scenes`(구간별 설명 목록). 구간이 이어질수록 그림이 조금씩 달라질 수 있다.
- 컷신 **이어 만들기**: 끝난 컷신의 마지막 장면에서 다음 장면을 만든다. 화면은 앞부분과 같고, 앞부분과 이은 `full.mp4` 도 만든다. 5초씩 이어 긴 컷신을 만든다.
- 스프라이트의 대기 · 걷기 · 달리기는 반복된다: 뒤쪽 절반에서 첫 장과 가장 닮은 장에서 끊는다. 시트는 영상을 다시 만들지 않고 장 수 · 칸 크기 · 픽셀아트(한 팔레트, 반투명 없음) · fps 를 바꿔 다시 만들 수 있다(몇 초).
- 결과는 `data/anim2d/<작업>/` 에 있다. 최근 100개를 남긴다.

### 4.8 2D 일러스트 — 캐릭터 · 배경 · 스토리 씬 · 카드 · 아이템

웹 관리 화면 **2D 애니메이션 → 일러스트**, MCP `image2d_create`(예전 도구 목록이면 `anim2d_create` 에 `kind: "illust"`), 플러그인 `/2d 그림 [용도] [그림체] 설명`. 모델은 **Qwen-Image-2512** 의 MLX 4비트판(`AbstractFramework/qwen-image-2512-4bit`, 16GB, Apache-2.0 — 만든 그림을 상용 게임에 써도 된다). 여러 인물이 겹친 장면 · 강한 원근 · 긴 설명을 잘 따른다. 빠른 시안은 Lightning 8단계 LoRA(`lightx2v/Qwen-Image-2512-Lightning`)를 더한다. 2D 영상과 같은 엔진(2D 모드)이고 같은 대기열에 선다.

| 설정 | 값 |
|---|---|
| 게임 용도 `use` | `character` 캐릭터 스탠딩(전신, 흰 바탕 + 배경 지운 `cutout_N.png`) · `portrait` 대화창 얼굴(바스트업 + 투명 PNG) · `card` 카드 일러스트 · `background` 게임 배경(사람 없이) · `scene` 스토리 씬 CG · `item` 아이템 · 아이콘(+ 투명 PNG) · `free` 설명대로 |
| 그림체 `style` | `anime` 애니 일러스트(기본) · `anime_film` 극장판 애니(섬세한 눈 · 빛나는 머리결 · 보케) · `manga` 흑백 만화(잉크 · 스크린톤) · `webtoon` 컬러 웹툰 · `painterly` 판타지 회화풍 · `pixel` 픽셀아트 느낌 · `none` 지정 안 함 |
| 품질 `quality` | `draft` 8단계(기본, 1104×1472 한 장 약 3분) · `high` 20단계(약 15분) · `best` 40단계(약 30분). 이 맥(M3 Max)에서 잰 값이며 장 수만큼 늘어난다. 20B 모델이라 단계당 시간이 길어, 빠름으로 시안을 고른 뒤 그 씨앗으로 고품질을 다시 그리는 것을 권한다 |
| 화면 `shape` | `square` 1328×1328 · `wide` 1664×928 · `tall` 928×1664 · `landscape` 1472×1104 · `portrait` 1104×1472 (비우면 용도에 맞게), 또는 `width` · `height` (16의 배수, 512-2048) |
| 시안 `count` | 1-4장. 모델을 한 번만 올리고 씨앗만 바꿔 그린다 → `image_1.png` … |
| 그 밖 | `avoid` 넣지 말 것 · `seed` · `steps` · 그림을 주면 그 구도로 다시 그린다(`strength` 0.1-1.0, 클수록 많이 바뀜) |

- 설명은 영어로, 그림 지시서처럼 자세히: 누가 · 옷차림 · 자세 · 표정 · 장소 · 빛 · 카메라 각도. 이미 있는 작품의 캐릭터 대신 직접 만든 캐릭터를 적는다.
- 웹 화면의 빠른 시안마다 **이걸로 고품질** 버튼: 그 시안 그림을 넣어(strength 0.35) 구도를 지키며 20단계로 다시 그린다. 같은 씨앗만 주면 품질 단계가 다를 때 다른 그림이 나온다. MCP 는 `image_path` 에 `image_N.png` 를 주면 된다.
- 결과는 `data/anim2d/<작업>/image_N.png` · `cutout_N.png`. 플러그인 `/2d 저장` 은 `assets/art` 에 넣는다.

## 5. 원격 PC에서 쓰기 (Tailscale 권장)

```text
[외부 PC: VS Code / IntelliJ + Tailscale] ── 사설망(WireGuard) · 토큰 ──► [맥] tailscale serve → 127.0.0.1:8010 (yang-server)
```

### 5.1 맥(서버)

```bash
scripts/tailscale.sh install     # Tailscale 앱 설치 → 메뉴 막대에서 로그인
scripts/tailscale.sh on          # 내 기기에서만 https://<맥>.<tailnet>.ts.net (+ http://…:18010) 접속 허용, 주소·토큰 표시
scripts/tailscale.sh status      # 상태 · 실제 접속(200)/토큰 없는 접속 차단(401) · 최근 원격 접속
scripts/server-mode.sh on        # 덮개 닫아도 안 잠듦 + 서버 자동 실행/재시작 (관리자 비밀번호)
scripts/remote-setup.sh          # (선택) SSH · 정전 후 자동 재시작
```

- 전원 어댑터 연결 필수. FileVault가 켜져 있으면 재부팅 후 로그인 전에는 서비스가 뜨지 않는다 (`sudo fdesetup authrestart`).
- Tailscale 앱 설정에서 **Launch at login**을 켠다.
- 대안: `scripts/tunnel.sh`(Cloudflare Tunnel, 도메인 필요) · `scripts/ddns.sh`(공유기 포트포워딩 + Caddy HTTPS).

### 5.2 외부 PC

1. Tailscale 설치 후 맥과 같은 계정으로 로그인.
2. 웹 관리 화면 **플러그인** 메뉴에서 설치 파일을 받아 설치 (외부 PC에는 모델·서버가 필요 없다).
3. 채팅 창의 **🔑 토큰 입력하고 접속** → 웹 관리 화면 **접속 토큰**에서 발급한 값을 붙여 넣는다. 자동으로 `remote`로 바뀐다.
4. 프로젝트를 열면 파일을 맥으로 올려 색인한 뒤(처음 한 번 승인) 코딩을 시작한다.

### 5.3 보안

| 계층 | 내용 |
|---|---|
| 바인드 | 서버는 `127.0.0.1`에만 연다. 외부 요청은 tailscale serve · cloudflared · Caddy를 거쳐 들어오고, 그 헤더로 원격을 판정한다 |
| 토큰 | 원격 요청은 `Authorization: Bearer <토큰>` 필수 (없으면 401). 기기별 토큰은 해시만 저장 |
| 허용 목록 | 원격은 코딩에 필요한 API(`/api/context` · `/api/llm/generate` · `/api/remote/*` · `/api/rules` · `/mcp` 등)만. 그 밖은 403 (`server/src/auth.rs`) |
| 본인 계정 | `data/tailscale_users.txt`의 Tailscale 계정(100.64.0.0/10에서 온 요청)은 토큰 없이 로컬과 같은 권한. 토큰으로는 토큰 관리 불가 |
| 기록 | 원격 요청마다 사용자·IP·경로·결과를 `data/remote_access.log`에 기록 |

## 6. API 요약 (`:8010`)

| 경로 | 설명 |
|---|---|
| `GET /api/health` · `GET /api/client-config` | 상태 · 플러그인 설정값 |
| `GET /api/engine/status` · `POST /api/engine/start|stop` · `GET /api/models` | 엔진 (모델은 하나) |
| `GET /api/mode` · `POST /api/mode` | 모드 조회 · 전환 `{"mode":"coding|3d|2d|off","force":false}` (로컬·본인만). `anim2d` 에 2D 상태 |
| `POST /api/model3d/images` · `/api/model3d/jobs*` | 3D 용 그림 올리기 · 작업 시작/상태/취소/결과 파일 |
| `GET /api/anim2d/moves` · `/api/anim2d/jobs*` | 2D 동작 · 화면 · 카메라 목록, 작업 시작/상태/취소/지우기, `…/sheet`(시트 다시), `…/files/{name}` · `…/frames/frame_000.png` |
| `POST /api/llm/generate` | 생성 중계 (일반 · NDJSON 스트림) |
| `POST /api/context` | 검색 결과 + 규칙 + 아키텍처 + 작업 기록 (`hits[].source/content/score`) |
| `POST /api/ask` · `GET /api/ask/file` | 웹 코드 질문 (NDJSON 스트림) · 색인된 파일 원문 |
| `GET /api/index/status` | 색인 상태 · 진행률 |
| `POST /api/remote/index` · `GET /api/remote/projects` · `DELETE /api/remote/projects/{name}` · `GET /api/remote/pending` | 원격 프로젝트 등록 · 전체/부분 색인 · 삭제 |
| `/api/remote/work/agents` · `/api/remote/work/tasks/*` | 작업 전달 큐 (claim · heartbeat · cancel · resume) |
| `/api/rules` · `/api/arch/{project}` · `POST /api/arch/{project}/glossary` · `/api/worklog` · `POST /api/agentlog` | 규칙 · 아키텍처 · 용어집 · 작업 기록 · IDE 작업 로그 |
| `POST /api/attachments` · `POST /api/vision/inspect` | 첨부 이미지 설명 · 실행 화면 검사 (서버에 저장하지 않음) |
| `/api/admin/tokens*` · `/api/admin/whoami` · `/api/admin/remote-access` | 토큰 관리 · 본인 확인 · 접속 기록 (로컬·본인만) |
| `GET /api/downloads` · `/api/downloads/{kind}` | 플러그인 설치 파일 |
| `POST /mcp` | MCP (Streamable HTTP) |

`:18091`(로컬 전용): `/health` · `/generate`(NDJSON) · `/vision` · `/sleep` — 예전 엔진 브리지와 같은 형식.

## 7. 평가

```bash
python3 eval/rag_eval.py gEHS [--no-expand | --no-llm] [--top 8]   # 검색 품질 (golden/*.jsonl)
python3 eval/coding_eval.py --python <pytest 있는 python>            # MCP code_task 5개 케이스
python3 eval/engine_bench.py                                        # TTFT · tok/s · 프리픽스 캐시
python3 eval/model_eval.py --api engine --url http://127.0.0.1:18091
```

`eval/harness_cases/`는 두 플러그인의 하네스 합격 케이스다 (플러그인 테스트가 사용).

## 8. 문제 해결

| 증상 | 확인 |
|---|---|
| 서버가 안 뜸 | `local-agent logs` 또는 `data/engine.log`. 바이너리 없으면 `cargo build --release -p yang-server` |
| 모델이 안 뜸 | `data/llama-server.log`. `llama-server` 경로(`ENGINE_LS_BIN`) · `ENGINE_MODEL_PATH` 확인 |
| 메모리 부족·느려짐 | `ENGINE_CTX`를 줄이고 `ENGINE_KV_TYPE=q8_0`. 다른 큰 앱 종료 |
| 검색이 엉뚱함 | IDE에서 프로젝트 다시 색인 · 용어집 다시 만들기 (`curl -X POST http://127.0.0.1:8010/api/arch/<project>/glossary`) |
| 원격 401 / 403 | 401: 토큰 없음·틀림 → 접속 토큰 다시 발급. 403: 원격 허용 목록 밖의 기능 |
| 원격 경로 응답 없음 | `scripts/watchdog.sh status` · `scripts/tailscale.sh status` |
| `ide_task`가 바로 실패 | 그 프로젝트를 연 IDE(플러그인)가 온라인이어야 한다. 아니면 `code_task` 사용 |
| launchd 종료 코드 78 | 레포를 `~/Desktop`·`~/Documents` 밖으로 옮기고 `scripts/server-mode.sh reload` |
