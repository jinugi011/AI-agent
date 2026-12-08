# Yang Coding 리팩토링 개발 계획서 — Qwen4 단일 모델(llama.cpp) · Rust 백엔드 · 원격 연결 전용

> **작성일**: 2026-12-07
> **대상 저장소**: `~/AI-agent` (backend · engine · frontend · vscode-extension · intellij-plugin)
> **읽는 사람**: 리팩토링을 실행하는 개발자·코딩 에이전트, 그리고 검수하는 오케스트레이터

---

## 0. 목표 요약

| # | 요구사항 | 이 계획에서의 결정 |
|---|---|---|
| M1 | `Qwen4-35B-A3B` 하나만 사용, 나머지 모델 삭제 (비전은 유지) | ~~MLX~~ → **2026-12-07 Phase 1 결과로 변경: llama.cpp(llama-server) + GGUF `UD-Q4_K_XL` 유지.** MLX 4bit는 n-gram 임베딩 표(11.5GB)까지 GPU에 올라가 36GB 맥에서 메모리 부족으로 멈췄다 (4장, `docs/refactor-baseline.md`). GGUF는 그 표를 CPU mmap에 두고, 비전(mmproj)·MTP·프롬프트 캐시를 쓴다. 이미지 모델은 삭제한다 |
| M2 | 일반 프롬프트 코딩에 최적화 | 작업 모드 분기(오류 수정·새 프로젝트·이미지)를 없애고 **하나의 코딩 프롬프트 파이프라인**으로 정리한다. 프리픽스 KV 캐시, 스트리밍, 생각 모드 끄기를 적용한다 |
| M3 | 속도·성능에 맞는 언어로 다시 작성 | 백엔드(Python FastAPI, 약 11,800줄)를 **Rust(axum + tokio) 단일 바이너리**로 다시 작성하고, 기존 Rust 엔진과 하나의 cargo 워크스페이스로 합친다 |
| B1 | 백엔드는 원격 연결만 남기고 나머지 삭제 | 원격 PC 등록·색인·작업 전달·LLM 중계·접속 토큰과, 원격 프롬프트에 필요한 컨텍스트 API만 남긴다 (2장) |
| B2 | 오류 메시지로 수정 기능을 백엔드에서 삭제 | 백엔드·웹 UI에서 삭제하고, **플러그인 기능으로만 유지**한다 |
| B3 | 이미지 생성 모델·기능 삭제 | `imagegen/`, 이미지·아트·비전 API, 플러그인의 이미지 도구, 관련 모델을 삭제한다 |
| B4 | 프로젝트 생성 기능 삭제 | 백엔드·웹 UI·플러그인에서 모두 삭제한다 (8장 결정 D3) |
| V1 | Qdrant 삭제, n-gram 검색으로 교체 | Qdrant와 임베딩 모델(e5-base)을 모두 삭제하고, **SQLite FTS5에 n-gram 색인 + BM25** 검색으로 바꾼다 (3-4). 한국어 질문과 영어 코드 사이의 차이는 LLM 검색어 확장으로 메운다. **2026-12-07 삭제 완료** (청크는 JSONL로 백업, 0-2) |
| A1 | 에이전트 동작 순서: 첫 실행 → n-gram 색인 → 끝나면 프롬프트 코딩 | 플러그인이 처음 실행될 때 프로젝트 색인 상태를 확인하고, 색인이 없으면 **진행률을 보여 주며 색인을 끝낸 뒤** 코딩을 시작한다. 이후에는 바뀐 파일만 증분 색인 (10-1). n-gram 색인은 Rust 서버에서 만든다 (사용자 결정, Phase 4) |
| A2 | Claude·ChatGPT·Gemini 등의 서브 에이전트로 쓰기 (MCP) | Rust 서버에 **MCP 서버**를 넣는다. 호출하는 쪽이 작업을 영어로 바꿔 보내면, ① `code_task`: 로컬 모델이 색인에서 관련 코드를 찾아 코드·패치를 돌려주고 ② `ide_task`: 원격 작업 큐로 IDE 플러그인 에이전트에 보내 하네스 검증까지 거쳐 파일을 직접 고친다 (사용자 결정: 둘 다 제공, 10-2) |
| H1 | 하네스·제약사항이 잘 안 먹음 → 새 구조로 다시 작성, 이전 것은 모두 삭제 | 플러그인 하네스 전부와 서버 하네스를 지우고, **코드로 강제하는 규칙 + 고정 4단계 파이프라인**으로 다시 만든다. 저장된 선호·제약·실수 교훈 31개는 모두 삭제한다 (9장) |

### 0-2. 진행 현황 (2026-12-07)

| 항목 | 상태 |
|---|---|
| `pre-refactor` 태그, `refactor/rust-mlx` 브랜치 | 완료 |
| 엔진·백엔드·watchdog (launchd) | **Phase 3 구조로 전환.** `com.localagent.engine` = `yang-server`(:8010 · :18091, llama-server :18095 감독) · `com.localagent.backend` = Python(:8011, 옮기지 않은 기능). 재시작: `launchctl kickstart -k gui/$(id -u)/com.localagent.engine` |
| RAG 기준치 (Qdrant + e5-base) | gEHS 24문항: **hit@1 58% · hit@6 83% · MRR 0.68**. EXAMPLE·YANGShopping·gEHS_Mobile은 Qdrant에 해당 색인이 없어 0점 → 비교 기준에서 뺀다 |
| Qdrant | 컨테이너·볼륨·이미지·`docker-compose.vector.yml`·`backend/data/style_samples/` 삭제. 삭제 전 전체 청크를 `backend/data/agent_state/qdrant-export/`에 JSONL로 백업 (code-style 16,516 = gehs 14,244 · gehs_mobile 2,089 · babecare 183) → n-gram 색인 구축·평가에 그대로 쓴다 |
| 임베딩·리랭커 모델 캐시 | bge-m3, bge-reranker-v2-m3, multilingual-e5-base/small, MiniLM 삭제 (약 8GB) |
| 이미지 모델 | flux-schnell-4bit, z-image-turbo-q4 삭제 (14.5GB) |
| Ollama `qwen3.8:27b-mlx` | 삭제 (17GB) |
| `mlx-vlm` 0.8.3 | 설치했다가 Phase 1 실패로 `mlx/.venv` 삭제 |
| Phase 1 (엔진) | **완료 — llama.cpp 유지.** MLX 4bit는 n-gram 임베딩 표(11.5GB)까지 GPU에 올라가 메모리 부족 → MLX 모델·venv 삭제, GGUF 유지. GGUF 기준치: 41 tok/s · 12.7k 프롬프트 20.3s(재사용 1.9s) · `model_eval.py` 5/5 (`docs/refactor-baseline.md`) |
| Qwen2.5-VL-7B + mmproj (5.2GB) | `models/`에 없음 (비전은 Qwen4 GGUF의 mmproj가 처리) |
| Phase 2 (기능 삭제) | **완료** (2026-12-07). 백엔드 `pytest` 75개 · VS Code `npm test` 102개 · `gradlew test` 70개 통과. 플러그인 0.11.0 (VS Code · IntelliJ · Android Studio). 계획과 다른 점은 Phase 2 결과 참고 |
| 하네스·제약 재작성 (Phase H) | **구현 완료** (9-10). VS Code 0.10.0 · IntelliJ/Android Studio 0.10.0 빌드, `npm test` 103개 · `gradlew test` 72개 · 백엔드 135개 통과, `eval/harness_cases` 6개를 두 플러그인 모두 통과 |
| Phase 3 (Rust 서버 골격·엔진 연결) | **완료** (2026-12-07). `cargo test` 15개 · 백엔드 `pytest` 75개. Python 백엔드를 끈 상태에서 플러그인 클라이언트(`out/clients.js`)가 로컬(:18091)·원격(:8010, gzip) 모두 스트리밍. 예전 `engine/`(브리지·FFI 크레이트) 삭제 |
| Phase 4·5 (원격 이식 · n-gram · MCP · 튜닝) | **완료** (2026-12-07~08). Python 프록시 삭제, 검색 `gEHS` hit@6 96% · `gEHS_Mobile` 95% · `babecare` 100% |
| Phase 6 (전환과 정리) | **완료** (2026-12-08). 상태 폴더 `data/` 이전 · `backend/` 삭제 · 설치 스크립트·문서·평가 정리 · 플러그인 0.12.1. 새 PC 설치 검증은 남음 |
| Phase 7 (Python 런타임 제거 · MLX 재검토) | **완료** (2026-12-08). 운영 스크립트의 `python3` 9곳을 `plutil`로 교체 → 운영에 Python 불필요. MLX는 n-gram 표를 GPU 밖에 둘 방법이 아직 없어 llama.cpp 유지 |

### 0-1. 언어를 바꿔서 빨라지는 것과 그렇지 않은 것

- **토큰 생성 속도는 언어와 상관없다.** 생성 연산은 llama.cpp의 Metal 커널이 하므로 Python으로 호출하든 Rust로 호출하든 tok/s는 같다. 생성 속도는 **양자화, KV 캐시 재사용, 컨텍스트 길이, 생각 모드**에서 결정된다 (5장).
- **Rust로 바꿔서 빨라지는 것**: 서버 기동 시간, 동시 요청 처리(GIL 없음), 원격 프로젝트 색인(파일 파싱·청킹·n-gram 색인·해시 비교를 병렬 처리), 메모리 사용량, 배포 형태(Python venv 3개 → 바이너리 1개 + llama-server).
- 그래서 **추론은 llama-server에 맡기고, 그 외의 모든 경로를 Rust로 옮기는 구조**를 택한다.

---

## 1. 목표 아키텍처

```text
[현재]
frontend(React) ─► backend(FastAPI :8010, Python) ─► engine(Rust+llama.cpp :18091, GGUF)
                         ├─► Qdrant(:6333) + e5 임베딩       └─ vision.rs (Qwen2.5-VL)
                         ├─► imagegen(Python, flux / z-image)
                         └─► Ollama(대체 경로)

[목표]
VS Code / IntelliJ 플러그인 ─┐
웹 관리 화면(축소)  ──────────┼─► yang-server (Rust, axum)
                              │      :8010  API (원격 연결 전용)
                              │      :18091 엔진 호환 주소 (/health, /generate, /v1/chat/completions)
                              │        │
                              │        ├─► llama-server (127.0.0.1:18095, 내부 전용)
                              │        │     └─ Qwen4-35B-A3B UD-Q4_K_XL (GGUF) + engram(CPU mmap) + mmproj + MTP  ← 유일한 모델
                              │        └─► n-gram 색인 (SQLite FTS5, 서버 안에 내장)
                              │              data/index/<project>.db   ← Qdrant·임베딩 모델 없음
```

### 1-1. 구성 요소별 언어 결정

| 구성 요소 | 현재 | 목표 | 이유 |
|---|---|---|---|
| API 서버 | Python FastAPI | **Rust** (axum 0.8, tokio) | 동시 처리, 기동 속도, 단일 바이너리 |
| 추론 | llama-server (Python 브리지 `engine/llamaserver.py`가 실행) | **llama-server 유지** (Homebrew `llama.cpp`) | Phase 1에서 MLX(mlx-vlm 0.8.3)가 36GB에 들어가지 않았다. llama-server는 n-gram 표를 CPU mmap에 두고, 프롬프트 캐시(`--cache-ram`)·KV q8_0·MTP·비전을 이미 쓰고 있다 |
| 추론 프로세스 관리 | Python 브리지 `ollama_bridge.py` + `llamaserver.py` | Rust가 llama-server를 **자식 프로세스로 실행·감시** (지금 브리지의 실행 인자를 그대로 옮김) | 엔진 시작/중지/재시작/상태를 한곳에서 관리, Python 브리지 삭제 |
| 임베딩 | sentence-transformers (Python, e5-base) | **삭제** | n-gram 검색으로 바꾸므로 필요 없다. 임베딩 모델 메모리(약 1GB)가 LLM 쪽으로 돌아간다 |
| 검색 색인 | Qdrant 서버 + Python BM25 | **SQLite FTS5 n-gram 색인** (`rusqlite`, bundled) | 별도 서버·Docker가 필요 없고, 프로젝트마다 파일 하나다. 1만~2만 청크 규모에서 검색이 수 ms 안에 끝난다 (3-4) |
| 웹 UI | React + Vite | React + Vite 유지 (화면 축소) | 바꿀 이유가 없다. 삭제만 한다 |
| 평가 스크립트 | Python `eval/coding_eval.py` | Python 유지 (HTTP 블랙박스 평가) | 서버 언어와 무관하게 전후 비교에 그대로 쓴다 |

> **나중에 고려할 선택지**: MLX로 다시 가려면 n-gram 표를 GPU 밖에 두는 MLX 런타임이 있어야 한다 (mlx-vlm이 지원하거나, n-gram 표가 없는 변환본의 품질을 `model_eval.py`로 확인). 그 전에는 llama.cpp를 유지한다.

---

## 2. 기능 정리표 (남김 / 삭제)

### 2-1. 백엔드 API

**남김 — 원격 연결과 원격 프롬프트에 필요한 것**

| 분류 | 엔드포인트 | 현재 모듈 |
|---|---|---|
| 상태 | `GET /api/health`, `GET /api/client-config` | main.py |
| 엔진 | `GET /api/engine/status`, `POST /api/engine/start`, `POST /api/engine/stop`, `GET /api/models` | model_manager.py |
| LLM 중계 | `POST /api/llm/generate` (일반·NDJSON 스트림) | main.py, remote.py |
| 원격 프로젝트 | `POST /api/remote/index` (전체·부분), `GET /api/remote/pending`, `GET /api/remote/projects`, `DELETE /api/remote/projects/{name}` | remote.py, vector_store.py |
| 원격 작업 전달 | `/api/remote/work/agents*`, `/api/remote/work/tasks*` (claim·heartbeat·cancel·resume) | remote_tasks.py |
| 프롬프트 컨텍스트 | `POST /api/context` — mcp·art·attachments 필드 삭제 | main.py |
| 규칙 (선호·제약 대체) | `GET/POST/DELETE /api/rules*` — 새 형식 (9-3). `/api/preferences*`·`/api/lessons*`는 삭제 | 새로 작성 (preferences.py·lessons.py 삭제) |
| 아키텍처·작업 기록 | `GET/PUT /api/arch/{project}`, `POST /api/worklog`, `GET /api/worklog/{project}`, `POST /api/agentlog` | archinfo.py, worklog.py |
| 접속 토큰·원격 접속 | `/api/admin/tokens*`, `/api/admin/whoami`, `/api/admin/remote-access` | security.py, remote_access.py |
| 플러그인 배포 | `GET /api/downloads`, `GET /api/downloads/{kind}` (원격 PC 설치용) | main.py |

**삭제**

| 분류 | 엔드포인트 / 모듈 | 요구사항 |
|---|---|---|
| 이미지 생성·편집 | `/api/images/*`, `imagegen.py`, `imageops.py`, `imagegen/` 폴더 | B3 |
| 아트 스타일·비전 | `/api/art*`, `/api/vision/inspect`, `artstyle.py`, `engine/src/vision.rs` | B3 |
| 프로젝트 생성 | `POST /api/generate`, `agent_service.py`(`create_project_template`), `generated_projects/` | B4 |
| 오류 메시지 수정 | 웹 `ErrorFixer.jsx`와 관련 분기 (`agent_service.py`, `attachments.py` 안의 오류 처리) | B2 |
| 로컬·git 레포 연결 | `/api/repos*`, `repo_manager.py` (`slugify`만 유틸로 옮김), `workspaces/` | B1 |
| 서버 측 하네스 에이전트 | `/api/agent/run`, `/api/agent/jobs*`, `coding_agent.py`, `harness.py`, `harness_overview.py`, `/api/repos/{name}/harness*` | B1 (8장 D2) |
| 설계 채팅·HTML 목업 | `/api/project-chat/*`, `project_chat.py`, `MockupPreview.jsx` | B1 |
| LangChain 빌더 | `/api/langchain/*`, `langchain_builder.py` | B1 |
| 첨부·NAS 문서 | `/api/attachments*`, `/api/nas/docs*`, `attachments.py`, `nasdocs.py` | B1 |
| 웹 도구·MCP | `/api/web/*`, `/api/mcp/*`, `webtools.py`, `mcp_client.py` | B1 |
| 서버 관리·터미널 | `/api/admin/system*`, `/api/admin/shell`, `/api/admin/terminal`(WebSocket), `/api/admin/logs/*`, `/api/admin/config`, `sysadmin.py` | B1 |
| CI/CD·배포·데모 | `/api/deploy/*`, `/api/cicd/status`, `/api/demo` | B1 |
| 기타 | `/api/style/index`, `/api/style/search`, `/api/projects*`, `/api/lessons*`, `/api/models/download`, `/api/admin/models*` | B1 (스타일 검색은 `/api/context`가 대신함) |
| 대체 추론 경로 | Ollama 대체(`llm_fallback_ollama`), `engine/ollama_bridge.py`, `engine/llamaserver.py` | M1 |
| 벡터 검색 | Qdrant 서버·컬렉션(`code-style`, `agent-preferences`, `project-style`), `docker-compose.vector.yml`, 임베딩 모델(e5-base), 리랭커 설정, `preferences.py`의 Qdrant 동기화, `backend/data/style_samples/` | V1 |

### 2-2. 모델 파일 (`~/AI-agent/models`)

| 파일 | 크기 | 처리 |
|---|---|---|
| `Qwen4-35B-A3B-GGUF/` (UD-Q4_K_XL, mmproj-F16, engram 포함) | 55GB | **유지 — 유일한 모델** (Phase 1 결과) |
| `Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf` + `mmproj-…Q8_0.gguf` | 5.2GB | 이미 없음 (지금 `models/`에는 Qwen4 GGUF만 있다. 비전은 Qwen4 mmproj가 처리) |
| `flux-schnell-4bit/`, `z-image-turbo-q4/` | 14.5GB | 삭제 완료 |
| Ollama `qwen3.8:27b-mlx`, HF 캐시의 임베딩·리랭커 | 25GB | 삭제 완료 |
| `Qwen4-35B-A3B-MLX-4bit/` · `mlx/.venv` (mlx-vlm) | 35.4GB · 1GB | 받아서 Phase 1에서 시험했지만 메모리 부족으로 실패 → **삭제 완료** (2026-12-07) |

### 2-3. 웹 프론트엔드 (`frontend/src`)

| 남김 | 삭제 |
|---|---|
| `RemoteAccess.jsx`, `RemoteDispatch.jsx`, `TokenManager.jsx`, `Downloads.jsx`, `AgentWorkbench.jsx`(축소: 원격 프로젝트 목록 + 작업 전달 + 스타일/선호/제약) | `ImageStudio.jsx`, `ProjectCreator.jsx`, `ErrorFixer.jsx`, `LangChainBuilder.jsx`, `ProjectChat.jsx`, `MockupPreview.jsx`, `Console.jsx`, `ServerAdmin.jsx`, `HarnessDetail.jsx`, `@xterm/*` 의존성 |

화면 변경 (첨부한 스크린샷 기준):
- 상단 **"기획으로 새 프로젝트 생성"** 버튼과 **"프로젝트 설계 채팅 열기"** 버튼을 삭제한다.
- **1. 레포 연결**: `원격 PC 경로` 탭만 남긴다. `원격 PC 폴더 올리기`, `이 맥 경로`, `git URL` 탭과 "이 맥의 레포" 목록을 삭제한다.
- **2. 작업 지시**: 대상 레포 목록을 원격 프로젝트로 바꾸고, `에이전트 실행`은 `/api/remote/work/tasks`로 해당 PC의 IDE 플러그인에 작업을 전달한다 (8장 D2).
- **3. 스타일·선호·제약**: 새 **규칙 편집 화면**으로 바꾼다 (9-3). 실수 교훈 목록은 삭제한다.

### 2-4. 플러그인 (vscode-extension / intellij-plugin)

| 항목 | 처리 |
|---|---|
| 오류 메시지로 수정 | **유지**. 백엔드 API에 의존하지 않도록 플러그인 안에서만 동작하는지 확인한다 (B2) |
| 이미지 생성 도구 | 삭제: `vscode-extension/src/tools.ts:916`, `art.ts`, `intellij-plugin/.../Tools.kt:830` |
| 비전 검사·웹 검색·웹 가져오기·MCP 도구 | 백엔드 API가 없어지므로 도구 목록에서 삭제한다 (8장 D4) |
| 새 프로젝트 만들기 | 삭제 (B4, 8장 D3) |
| 엔진 직접 호출 (`engineUrl` → `/generate`) | 유지. `yang-server`의 :18091 호환 주소가 같은 요청·응답 형식을 제공하므로 설정을 바꿀 필요가 없다 |
| `remoteWork.ts`, `remoteIndex.ts` | 유지 (원격 연결의 핵심) |
| 하네스 (완료 관문·영향 범위·복구·빌드 검사·자동 테스트·관련 코드·수정 대상 확인·실수 학습) | **전부 삭제 후 다시 작성** (9장) |

---

## 3. Rust 서버 설계 (`yang-server`)

### 3-1. 워크스페이스 구조

```text
AI-agent/
├─ Cargo.toml                    # [workspace] members = ["server"]
└─ server/
   ├─ Cargo.toml
   └─ src/
      ├─ main.rs                 # 설정 로드, 리스너 2개(:8010, :18091) 기동
      ├─ config.rs               # ← config.py (환경변수 이름은 그대로 유지)
      ├─ auth.rs                 # ← security.py (토큰 검증 미들웨어)
      ├─ engine/
      │  ├─ supervisor.rs        # llama-server 자식 프로세스 시작·중지·헬스체크·재시작
      │  ├─ client.rs            # ← llm_client.py (OpenAI 호환 호출, SSE 스트림)
      │  └─ compat.rs            # 기존 /generate 요청·응답 형식 ↔ /v1/chat/completions 변환
      ├─ prompt.rs               # 코딩 프롬프트 조립 (5-2 순서 고정)
      ├─ remote/
      │  ├─ projects.rs          # ← remote.py (등록·색인·pending)
      │  ├─ tasks.rs             # ← remote_tasks.py (작업 큐: claim/heartbeat/cancel/resume)
      │  └─ access.rs            # ← remote_access.py
      ├─ index/
      │  ├─ chunker.rs           # 파일 청킹 (rayon 병렬)
      │  ├─ ngram.rs             # 토큰화: 식별자 분리 + 한글 2-gram + 영문 3-gram (3-4)
      │  ├─ store.rs             # SQLite FTS5 저장·증분 갱신·삭제
      │  ├─ search.rs            # ← vector_store.search (BM25 + 정의·화면코드·경로 가산)
      │  ├─ repo_map.rs          # ← repo_map.py
      │  └─ profile.rs           # ← profiles.py 중 detect_profile_from 만
      ├─ prefs.rs                # ← preferences.py
      ├─ arch.rs                 # ← archinfo.py
      ├─ worklog.rs              # ← worklog.py
      ├─ mcp/                    # MCP 서버 (10-2): Streamable HTTP /mcp + stdio 실행 (`yang-server mcp`)
      │  ├─ protocol.rs          # JSON-RPC 2.0 · initialize · tools/list · tools/call
      │  └─ tools.rs             # list_projects · index_status · search_code · code_task · ide_task · get_task
      └─ routes/                 # 2-1의 "남김" 엔드포인트만
```

### 3-2. 주요 크레이트

`axum 0.8` · `tokio` · `tower-http`(CORS, 압축, 추적) · `serde`/`serde_json` · `reqwest`(stream) · `rusqlite`(bundled, FTS5) · `rayon` · `ignore`(gitignore를 따르는 파일 탐색) · `blake3`(증분 색인 해시) · `tracing` · `clap`(env 기능)

### 3-3. 호환성 원칙

1. **남기는 엔드포인트의 경로·요청·응답 JSON은 바꾸지 않는다.** 플러그인 구버전(0.9.x)도 그대로 동작해야 한다.
2. Phase 0에서 현재 Python 서버의 실제 응답을 **골든 파일**(`server/tests/golden/*.json`)로 저장하고, Rust 서버를 같은 요청으로 호출해 필드 단위로 비교한다.
3. 상태 파일 위치는 그대로 쓴다: `backend/data/agent_state/` (preferences.json, 원격 프로젝트 목록, 토큰). 경로 이름은 Phase 6에서 `data/`로 옮긴다.
4. 환경변수 이름도 유지한다 (`ENGINE_URL`, `AGENT_STATE_DIR` 등). 삭제된 기능의 변수만 없앤다 (`QDRANT_*`, `VECTOR_BACKEND`, `EMBEDDING_MODEL`, `RERANKER_MODEL`, `RERANK_CANDIDATES`, `OLLAMA_*`).
5. `/api/context`의 `hits` 항목 형식(`source`, `content`, `score` 등)은 유지한다. 단 `vector_score` 필드는 없어지므로, 플러그인이 이 값을 쓰는지 Phase 2에서 확인한다.

### 3-4. n-gram 검색 설계 (Qdrant 대체)

**왜 Qdrant가 필요 없는가**: 가장 큰 원격 프로젝트(gehs)도 약 14,000청크다. 이 규모는 서버 안에 내장한 SQLite 전문 검색으로 충분히 빠르고, 별도 벡터 DB 서버를 띄울 이유가 없다.

**현재와 달라지는 점**: 지금은 임베딩 유사도로 후보를 먼저 뽑고, 그 후보 안에서만 BM25로 다시 순위를 매긴다. 앞으로는 **n-gram 색인이 전체 청크에서 후보를 직접 뽑는다.**

**토큰화** (`ngram.rs`, 색인과 검색어에 같은 규칙 적용):

| 대상 | 규칙 | 예 |
|---|---|---|
| 식별자 | camelCase·snake_case·kebab-case를 나눈 단어 + 원래 식별자 | `PtwListScreen` → `ptwlistscreen`, `ptw`, `list`, `screen` |
| 영문·숫자 | 소문자로 바꾼 뒤 3-gram | `screen` → `scr`, `cre`, `ree`, `een` |
| 한글 | **2-gram** (한국어 단어는 두 글자가 많아 3-gram으로는 `목록`·`카드`·`번호`를 찾지 못함) + 단어 전체 | `작업허가서` → `작업`, `업허`, `허가`, `가서` |
| 파일 경로 | 경로 조각마다 위와 같이 처리하고, 별도 컬럼에 넣어 가중치를 높인다 | `lib/screens/ptw/ptw_list_screen.dart` |

**저장** (`store.rs`): 프로젝트마다 `data/index/<project>.db` 파일 하나.

```sql
CREATE TABLE chunks (id INTEGER PRIMARY KEY, path TEXT, chunk_no INT, kind TEXT, content TEXT, file_hash TEXT);
-- 토큰을 미리 만들어 공백으로 이어 넣는다 (FTS5 기본 토크나이저는 공백으로만 나눔)
CREATE VIRTUAL TABLE chunks_fts USING fts5(path_tokens, body_tokens, content='', tokenize='unicode61 remove_diacritics 0');
```

- 증분 색인: 파일 해시(`blake3`)가 바뀐 파일의 청크만 지우고 다시 넣는다. 한 트랜잭션으로 처리한다.
- 원격 프로젝트 삭제 시 `.db` 파일을 지운다.

**검색 순서** (`search.rs`):
1. 검색어를 같은 규칙으로 토큰화 → FTS5 `bm25(chunks_fts, 경로 가중치, 본문 가중치)`로 상위 `max(top_k × 6, 24)`개를 뽑는다.
2. 지금 Python 코드의 가산점을 그대로 옮긴다: 식별자 정의 일치 +0.30, 화면 코드 경로 일치, 문서·테스트 경로 감점, 같은 파일 청크 합치기.
3. 상위 `top_k`를 반환한다.

**한국어 질문 → 영어 코드 문제**: 예를 들어 "작업 허가서 목록 카드에 번호 표시"로 `ptw_list_screen.dart`를 찾아야 하는데, 코드 안에 한국어 문구가 없으면 n-gram은 이 파일을 찾지 못한다. 임베딩은 이런 의미 연결을 해 주었지만 n-gram은 못 한다. 그래서 두 가지를 더한다.

- **LLM 검색어 확장**: 지금의 `rewrite_query`를 바꿔서, 한국어 요청이면 LLM이 **영어 식별자 후보 5~8개**(`ptw`, `permit`, `list`, `card`, `number` 등)를 함께 만든다. 출력 토큰 60개 정도라 1초 안팎이 더 걸린다.
- **용어집**: 원격 색인 시 아키텍처 분석(`archinfo`)이 만드는 "한국어 화면 이름 ↔ 파일·클래스 이름" 표를 프로젝트마다 저장하고, 검색어에 이 표의 단어가 있으면 대응하는 영어 이름을 검색어에 더한다. LLM 호출이 없어서 빠르다.

**합격 기준**: Phase 0에서 측정한 Qdrant 기준 `rag_eval.py` 점수(4개 골든셋: EXAMPLE, YANGShopping, gEHS, gEHS_Mobile)와 비교해 **hit@6가 5%p 넘게 떨어지지 않아야** 한다. 떨어지면 7장의 대응을 따른다.

---

## 4. 추론 엔진 — llama.cpp 유지 (Phase 1 결과)

처음 계획은 MLX(`mlx-vlm` 0.8.3 + `unsloth/Qwen4-35B-A3B-MLX-4bit`)로 바꾸는 것이었다. 2026-12-07 Phase 1에서 시험한 결과와 결정은 다음과 같다. 측정값 전체는 `docs/refactor-baseline.md`.

| | GGUF (llama-server) | MLX 4bit (mlx-vlm) |
|---|---|---|
| 짧은 요청 생성 속도 | 41.0 tok/s | 측정 불가 |
| 12.7k 토큰 프롬프트 처리 | 20.3s, 같은 앞부분 재사용 시 1.9s | 측정 불가 |
| `model_eval.py` (5케이스) | 5/5 | 측정 불가 |
| 메모리 | n-gram 표 11.5GB는 CPU mmap, GPU에는 약 24GB | 35.4GB 전부 GPU에 올림 → 권장 한도(28.7GB) 초과, 스왑 54GB, `Insufficient Memory` |

- MLX에서 KV 8bit(`--kv-bits 8`)는 이 모델에서 지원되지 않고(`NotImplementedError`), 프롬프트 캐시(`APC_ENABLED=1`)는 메모리 예산이 없어 짧은 요청도 거절됐다.
- 3bit로 내려도 줄어드는 것은 전문가 가중치(약 5GB)뿐이라 합계 약 30GB → 여전히 한도 초과. 원인은 비트 수가 아니라 n-gram 표다.
- **결정 (사용자 확인)**: llama.cpp를 유지한다. MLX 모델과 `mlx/.venv`는 삭제했다. GGUF는 지우지 않는다.

### 4-1. 실행 (Rust supervisor가 대신 실행)

지금 `engine/llamaserver.py`가 쓰는 실행 인자를 그대로 옮긴다:

```bash
llama-server -m models/Qwen4-35B-A3B-GGUF/UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf \
  --host 127.0.0.1 --port 18095 -c 131072 -np 1 -ngl 999 -fa on --jinja -ctk q8_0 -ctv q8_0 -b 2048 -ub 1024 \
  --reasoning-format deepseek --cache-ram 4096 --no-webui --metrics \
  -ot per_layer_token_embd=CPU --ple models/Qwen4-35B-A3B-GGUF/engram/Qwen4-35B-A3B-engram-Q8_0.gguf_file \
  --spec-type draft-mtp --spec-draft-n-max 2 --mmproj models/Qwen4-35B-A3B-GGUF/mmproj-F16.gguf --no-mmproj-offload
```

- Phase 3의 `supervisor.rs`는 이 명령을 자식 프로세스로 띄우고 `/health`로 감시한다. Python 브리지(`ollama_bridge.py`, `llamaserver.py`)의 시작 점검(모델·ctx·KV 확인)도 Rust로 옮긴다.
- Rust 서버의 엔진 호환 주소(:18091 `/generate` NDJSON)는 지금 브리지와 같은 형식으로 유지한다 → 플러그인은 바꾸지 않는다.

## 5. 일반 프롬프트 코딩 최적화

### 5-1. 파이프라인 단일화

- 요청 분류(오류 수정 / 새 프로젝트 / 이미지 / 설계 채팅)를 서버에서 없앤다. 서버는 **"컨텍스트를 붙여 코딩 프롬프트를 모델에 보낸다"** 한 가지 경로만 가진다.
- 오류 로그 처리는 플러그인이 맡는다. 플러그인은 같은 `/generate` 경로를 쓰되 자기 프롬프트를 붙여 보낸다.

### 5-2. 프롬프트 조립 순서 (프리픽스 KV 캐시 적중을 위해 고정)

```text
① 시스템 프롬프트 (코딩 규칙, 출력 형식)               ← 거의 바뀌지 않음
② 스타일·선호·제약 (preferences, 프로젝트 범위)        ← 프로젝트마다 고정
③ 아키텍처 요약 + 레포 맵                               ← 재색인 때만 바뀜
④ 최근 작업 기록 (worklog)
⑤ 검색된 코드 청크 (질문마다 다름)
⑥ 대화 기록 + 현재 요청
```

자주 바뀌지 않는 내용을 앞에 두면 llama-server의 프롬프트 캐시(`--cache-ram`)가 ①~③을 재사용하므로, 두 번째 요청부터 **첫 토큰까지의 시간(TTFT)**이 크게 줄어든다. ②의 항목은 정렬 기준(id 순)을 고정해 같은 내용이면 바이트 단위로 같게 만든다.

### 5-3. 생성 설정

| 항목 | 기본값 | 비고 |
|---|---|---|
| 생각(thinking) 모드 | **끔** | 일반 코딩 요청은 끄고, 요청에 `thinking: true`가 있을 때만 켠다 |
| temperature / top_p / top_k | 모델 카드 권장값 | `ENGINE_TEMPERATURE` 등 환경변수로 덮어쓸 수 있게 한다 |
| 컨텍스트 | **16k** (4bit 기준) | 3bit로 내리면 32k를 다시 시도한다 (4-3) |
| KV 캐시 양자화 | **8bit** | 4bit에서는 필수. 품질은 `coding_eval.py`로 확인 |
| 스트리밍 | 기본 켬 | 플러그인까지 SSE/NDJSON으로 바로 전달 (버퍼링 없음) |
| max_tokens 상한 | 8192 | 현재 `/api/llm/generate`와 동일 |

### 5-4. 컨텍스트 크기 줄이기

- `/api/context`의 기본 `top_k`를 측정 후 조정하고, 같은 파일의 겹치는 청크는 합친다.
- 검색어 확장(`rewrite_query`)은 n-gram 검색에서 한국어 질문을 영어 식별자로 바꿔 주는 역할을 한다 (3-4). LLM을 한 번 더 호출하므로 TTFT가 늘어나므로, 먼저 용어집으로 처리하고 용어집에 맞는 단어가 없는 한국어 요청에만 LLM 확장을 쓴다. 효과는 `eval/rag_eval.py`로 확인한다.

---

## 6. 단계별 실행 계획

### Phase 0 — 준비와 기준치 측정 (0.5일)

- [x] 현재 커밋되지 않은 변경(backend/app/config.py, preferences.py, sysadmin.py, vector_store.py, engine/ollama_bridge.py, intellij-plugin 빌드 산출물 등)을 정리해 커밋하고 `pre-refactor` 태그를 단다.
- [x] `refactor/rust-mlx` 브랜치를 만든다.
- [x] 기준치를 측정해 `docs/refactor-baseline.md`에 기록한다: `coding_eval.py` 통과 건수, `rag_eval.py` 점수(Qdrant + 임베딩 기준, 골든셋 4개 모두 — n-gram 교체의 비교 기준), 짧은 요청과 긴 요청 각각의 TTFT·tok/s, 백엔드 기동 시간, 원격 색인 시간(gehs 7,294파일 기준), 메모리 사용량.
- [ ] ~~남기는 엔드포인트(2-1)의 요청·응답 골든 파일을 저장한다.~~ **생략** (2026-12-08): Python 백엔드를 지워 더는 만들 수 없다. 호환성은 Phase 3~4에서 플러그인 실사용(로컬·원격·Tailscale 경로, `remote-e2e.js`)과 `cargo test`로 확인했다.

**완료 기준**: 기준치 문서와 골든 파일이 커밋되어 있다.

→ 2026-12-08: `pre-refactor` 태그(76cff20) · 브랜치 · 기준치 문서는 있었으나 리팩토링 결과 전체가 커밋되지 않은 상태였다. Phase 7 뒤에 한 번에 커밋했다. `intellij-plugin/build-android/`(빌드 산출물)는 git 추적에서 뺐다(파일은 그대로, `/api/downloads`가 사용).

### Phase 1 — 추론 엔진 검증 (1일) — 완료 (2026-12-07)

- [x] MLX 4bit 다운로드·기동 → 메모리 부족으로 실패 (4장).
- [x] GGUF 기준치 측정: `engine_bench.py`(속도), `model_eval.py`(품질 5/5) → `docs/refactor-baseline.md`.
- [x] 결정: llama.cpp 유지, MLX 모델·`mlx/.venv` 삭제.

**완료 기준**: 측정값과 엔진 결정이 문서에 기록되어 있다.

### Phase 2 — 기능 삭제 (Python 상태에서 먼저) (1일)

Rust로 옮길 범위를 줄이고, 삭제만으로 생기는 문제를 먼저 드러내기 위해 **Python 백엔드에서 먼저 삭제**한다.

- [x] 2-1의 "삭제" 모듈·엔드포인트·테스트 삭제 (test_imagegen, test_imageops, test_artstyle, test_attachments, test_nasdocs, test_web_mcp, test_langchain_builder, test_project_chat, test_project_workflows, test_harness_overview, test_coding_agent, test_sysadmin 등).
- [x] `/api/context` 응답에서 `mcp`, `art`, `attachments` 필드를 삭제하고 `attachments.unload_now_if_pending()` 호출을 없앤다.
- [x] `imagegen/`, `generated_projects/`, `engine/src/vision.rs`, `engine/ollama_bridge.py`, `engine/llamaserver.py` 삭제. 이미지·VL 모델 파일 삭제.
- [x] `requirements.txt`에서 `ollama`, `langchain-core`, `pypdfium2`, `python-docx`, `openpyxl`, `python-pptx` 삭제.
- [x] 2-3 웹 화면, 2-4 플러그인 정리.
- [x] 플러그인(`vscode-extension`, `intellij-plugin`)이 `/api/context` 응답의 `vector_score` 필드나 `/api/style/search`를 쓰는지 확인하고, 쓰면 `score`로 바꾼다.
- Qdrant는 이 단계에서는 아직 지우지 않는다. Python 백엔드가 계속 쓰고, Phase 4에서 Rust n-gram 검색이 합격 기준을 통과한 뒤 지운다.

**완료 기준**: `pytest -q tests` 통과. 원격 PC(회사 PC)에서 플러그인으로 원격 색인 → 프롬프트 코딩 → 작업 전달이 동작한다.

#### Phase 2 결과 — 계획과 다른 점 (2026-12-07)

| 항목 | 계획 | 실제 | 이유 |
|---|---|---|---|
| 이미지 첨부 · 화면 검사 | `/api/attachments*`, `/api/vision/inspect` 삭제 | **이미지·텍스트 첨부(`POST /api/attachments`)와 `POST /api/vision/inspect`만 남김.** 새 `backend/app/vision.py` — 저장·색인·PDF·NAS 문서 없이 엔진 `/vision`(Qwen4 mmproj)을 부르고 결과만 돌려준다. 첨부 목록·조회·삭제, `/api/nas/docs*`, `attachments.py`, `nasdocs.py`는 삭제 | 하네스 Locate(9장)가 스크린샷 첨부를 쓰고, PLAY 도구가 실행 화면 검사를 쓴다. 비전은 같은 Qwen4가 처리하므로 추가 모델이 없다. Rust 서버에서는 엔진 `/vision` 중계 두 개로 옮긴다 |
| `engine/ollama_bridge.py`, `engine/llamaserver.py`, `engine/src/`(vision.rs 포함) | Phase 2에서 삭제 | **남김** | `service.sh engine`이 `ollama_bridge.py` → `llamaserver.py`로 llama-server를 띄운다. Phase 3 감독(supervisor)이 대신한 뒤 옛 Rust 엔진(`engine/src`)과 함께 지운다 |
| 로컬 모드(이 맥의 IDE) | 언급 없음 | 로컬 모드도 원격과 같이 **파일을 올려 색인**한다. `/api/context`는 `workspace_path`만 오면 폴더 이름으로 원격 색인 프로젝트를 찾는다 | `/api/repos*`·`repo_manager.py`(서버가 폴더를 직접 읽음)를 지웠기 때문. Phase 4 n-gram 색인도 같은 업로드 흐름을 쓴다 (10-1) |
| 웹 "원격 PC 경로" 등록 | `/api/repos/connect`(target=remote) | 새 `POST /api/remote/projects` (`remote.register_pending`) | `/api/repos/connect` 삭제 |
| SEARCH 도구 | `/api/style/search` 삭제 | 플러그인 SEARCH가 `/api/context`의 `hits`를 쓴다 | 같은 검색을 두 번 구현하지 않는다. 플러그인은 `vector_score`를 쓰지 않았다 |
| `/model` 명령 | 언급 없음 | 엔진 상태·시작·중지만 남김 (`/api/admin/models` 프리셋 전환, 모델 다운로드 삭제) | 모델은 Qwen4 하나 |
| 삭제된 경로의 응답 | 위험 대응: `410 Gone` | `404` (FastAPI 기본) | 0.11.0 플러그인은 삭제된 경로를 부르지 않는다. 옛 플러그인은 업데이트 안내로 대응 |
| 웹 화면 | 원격 프로젝트 + 작업 전달 + 규칙 | 같음 + **원격 접속(이 맥) 화면**을 남김 (웹 터미널·`@xterm/*` 삭제) | `/api/admin/remote-access`는 남기는 API |

삭제한 것: 백엔드 모듈 11개(`agent_service`, `artstyle`, `attachments`, `imagegen`, `imageops`, `langchain_builder`, `mcp_client`, `nasdocs`, `repo_manager`, `sysadmin`, `webtools`)와 테스트 9개, Ollama 대체 경로, `imagegen/`(1.8GB)·`workspaces/`, install.sh 이미지 생성 단계. 웹 컴포넌트 8개. 플러그인의 IMAGE·WEB·FETCH·DOWNLOAD·MCP·CONNECT 도구, `/art`·`/assets`·`/image`·`/connect`·`/langchain`, 새 프로젝트 만들기(웹뷰·Swing), `art.ts`·`Art.kt`·`ProjectCreation.kt`. `slugify`·시간 제한 설정은 `backend/app/util.py`로 옮겼다.

### Phase 3 — Rust 서버 골격과 엔진 연결 (2일)

- [x] cargo 워크스페이스, `config.rs`, `auth.rs`, 리스너 2개.
- [x] `engine/supervisor.rs`: llama-server 실행(4-1 인자)·헬스체크·비정상 종료 시 재시작, `/api/engine/*` 연결.
- [x] `engine/compat.rs`: :18091 `/health`, `/generate`(기존 형식) 제공 → 플러그인 로컬 모드가 설정 변경 없이 동작.
- [x] `/api/llm/generate` 일반·NDJSON 스트림.

**완료 기준**: Python 백엔드를 끈 상태에서 VS Code 플러그인 채팅이 Rust 서버를 거쳐 llama-server 모델로 응답을 스트리밍한다.

#### Phase 3 결과 — 계획과 다른 점 (2026-12-07)

| 계획 | 실제 | 이유 |
|---|---|---|
| `compat.rs`가 `/generate` ↔ `/v1/chat/completions` 변환 | `/apply-template` + `/completion`(SSE)를 그대로 옮김 (`engine/mod.rs`) | 예전 브리지와 같은 프롬프트(추론 강도 고정)·생각 예산·replan·반복 감지를 유지해야 플러그인 동작이 같다 |
| Python 백엔드는 Phase 4까지 그대로 | **Python을 :8011로 옮기고, `yang-server`가 옮기지 않은 `/api/*`·관리 페이지를 프록시** (`proxy.rs`) | 하나의 주소(:8010)에서 옮긴 기능과 안 옮긴 기능이 함께 동작해야 원격 PC·Tailscale serve 설정을 바꾸지 않아도 된다. 헤더를 그대로 넘겨 Python의 보안 검사·접속 기록도 유지 |
| (없음) | 생각 끝(`</think>`)을 **토큰 번호**로 판별 | llama-server(b12977)는 특수 토큰의 `content`를 빈 문자열로 보낸다. 문자열로만 찾던 예전 브리지는 생각 켬 요청의 답을 생각으로 잘못 분류할 수 있었다 |
| `/api/models` 카탈로그·다운로드 | 모델 하나(설정의 GGUF)만 보여 주고 다운로드는 없음 | 계획서 4장 — 모델은 하나 |
| launchd 서비스 이름 변경 | 그대로 (`com.localagent.engine`이 `yang-server`를 실행) | watchdog·server-mode 스크립트 호환. watchdog은 :8010·:18091(엔진)과 :8011(Python)을 따로 점검 |

### Phase 4 — 원격 연결 기능 이식 + n-gram 검색 (5~6일)

| 순서 | 작업 | 원본 (줄 수) |
|---|---|---|
| 4-1 | 상태 파일 읽기·쓰기, `prefs.rs`, `worklog.rs`, `arch.rs` | preferences 291, worklog 56, archinfo 253 |
| 4-2 | `index/` 청킹·n-gram 토큰화·SQLite FTS5 저장·검색·증분 색인·용어집 (3-4) | vector_store 1,090 (Qdrant·임베딩 부분 제외), repo_map 295 |
| 4-3 | `remote/projects.rs` — `/api/remote/index`(전체·부분), pending, 목록, 삭제 | remote 313 |
| 4-4 | `remote/tasks.rs` — 작업 큐 (메모리 + 디스크 저장, claim/heartbeat 만료 처리) | remote_tasks 306 |
| 4-5 | `remote/access.rs`, 토큰 관리 API, `/api/downloads` | remote_access 199, security 226 |
| 4-6 | `/api/context` + `prompt.rs` (5-2 순서) | main.py 일부 |
| 4-7 | 색인 상태·진행률 API (`/api/index/status`, 10-1) + 플러그인 첫 실행 흐름 (색인 끝날 때까지 대기) | 새로 작성 · 플러그인 2개 |
| 4-8 | MCP 서버 (`mcp/`, 10-2) + 엔진 요청 대기열(플러그인 대화 우선) | 새로 작성 |

- 각 순서마다 Phase 0의 골든 파일과 응답을 비교하는 통합 테스트를 붙인다 (`cargo test`, 임시 폴더의 SQLite 파일 사용 — 외부 서비스 필요 없음).
- 4-2가 끝나면 모든 원격 프로젝트를 n-gram 색인으로 **재색인**하고, `rag_eval.py`를 n-gram 검색으로도 돌릴 수 있게 HTTP 방식(`/api/context` 호출)으로 바꿔 Phase 0 기준과 비교한다.
- 합격 기준(3-4)을 통과하면 **Qdrant를 삭제**한다: Docker 컨테이너와 볼륨, `docker-compose.vector.yml`, `backend/data/style_samples/`, 임베딩 모델 캐시(`~/.cache/huggingface`의 e5-base).

**완료 기준**: 남기는 엔드포인트 전부가 골든 비교 테스트를 통과하고, `rag_eval.py` hit@6가 Qdrant 기준보다 5%p 넘게 떨어지지 않으며, Qdrant가 삭제되어 있다.

#### Phase 4 결과 — 계획과 다른 점 (2026-12-07)

모든 4-1 ~ 4-8 이식을 완료했다. Tailscale 원격 경로(`:18010`)에서 토큰 인증(`/api/health`, `/api/context`, `/api/llm/generate` 스트리밍, `/api/remote/work/tasks`, `/api/remote/index`, `/api/index/status`)과 외부 미인증 요청 `401` 거절을 확인했다. Claude Code에 `http://127.0.0.1:8010/mcp`를 등록해 `Connected` 상태와 `search_code`, `code_task(patch)` 5/5 통과(`coding_cases.json`), `ide_task`, IDE 우선순위 큐(IDE 요청이 대기 중인 MCP 요청을 앞질러 먼저 완료), `yang-server mcp`(stdio)까지 검증했다. 웹 관리 화면의 토큰 페이지(`TokenManager.jsx`)에 클라이언트별 MCP 설정 문구 복사 UI를 추가했고, VS Code·IntelliJ(Swing 포함) 플러그인에 `/api/index/status` 첫 실행 흐름과 "색인 없이 시작" 버튼을 넣었다.

| 항목 | 계획 | 실제 | 이유 |
|---|---|---|---|
| FTS5 형식 | 일반 FTS5 (`ngram-1`) | **contentless FTS5 (`content=''`, `contentless_delete=1`, 형식 `ngram-2`)** | 본문은 `chunks` 테이블에만 저장해 DB 크기와 쓰기 시간을 절반 이하로 줄임 |
| 원본 파일 저장 | 청크만 저장 | **`sources` 테이블에 파일 원문도 함께 저장** | MCP `code_task(patch)`가 모델 출력(`FILE` 블록)을 정확한 원본과 비교해 unified diff를 만들기 위해 필요 |
| Python 프록시 (`proxy.rs`) | Phase 4 끝까지 유지 | **삭제** | 남길 API 전체를 Rust로 이식 완료해 Python 백엔드(:8011) 중계가 불필요 |
| `ide_task` 오프라인 처리 | `queued`로 남기고 `get_task`가 안내 | **즉시 오류 반환 + `code_task` 대안 안내** | 원격 작업 큐는 온라인 IDE 세션(`agent_id`)과 90초 리스에 묶여 있다. IDE가 꺼진 상태에서 `queued`로 두면 상위 에이전트가 무의미하게 대기하다 `disconnected` 되므로 즉시 알려 `code_task`로 전환하게 하는 편이 명확하다 |
| 웹 터미널 (WebSocket) | 미결정 | **옮기지 않음** | SSH(Tailscale 사설망)로 대체 가능하고 보안 표면을 줄이기 위해 제외 |
| 검색 품질 (Phase 4 직후 → Phase 5 튜닝) | `gEHS` Qdrant 대비 -5%p 이내 | Phase 4 직후 `gEHS` hit@6 **83%** → Phase 5 튜닝 후 **`gEHS` 96% · `gEHS_Mobile` 95% · `babecare` 100%** | 문서 감점 강화·원본/확장 가중치 분리·자동 용어집 적용으로 대폭 상승 |

### Phase 5 — 성능 튜닝과 검증 (2일)

- [x] 5-2 프롬프트 순서 적용 후 같은 프로젝트에서 연속 요청 시 TTFT 측정 (`-ub 512` 채택, 캐시 적중 TTFT 1.0~1.4s).
- [x] `gEHS_Mobile` 검색 품질 튜닝: 코드 수정 요청에서 문서(`.md`, `docs/`) 감점 강화(`-0.08` → `-0.38`, `.yang/`·`.cxx/` `-0.45`), 원본 질문 식별자와 확장 영어 식별자 가중치 분리 (`search_hits_with_extra`).
- [x] 용어집 자동 생성: `arch::analyze` 및 `POST /api/arch/{project}/glossary`에서 `glossary/<project>.json`을 자동 생성·저장 (`gehs` 47개, `gehs_mobile` 48개, `babecare` 38개).
- [x] 골든셋 보강 및 측정: `gEHS_Mobile.jsonl`(20문항), `babecare.jsonl`(10문항), `EXAMPLE.jsonl`(8문항), `YANGShopping.jsonl`(8문항) 보강 후 `eval/rag_eval.py`로 3가지 모드(끔 / 용어집만 / 용어집+LLM) 비교 측정.
- [x] 원격 색인 시간·검색 지연·기동 시간·메모리 측정 및 `docs/refactor-baseline.md` "이후" 섹션 갱신.
  - 서버 기동(모델 로드 제외): **24.2 ms** (목표 1초 이내)
  - 전체 n-gram 색인: `gehs`(14,243청크) **2.1s**, `gehs_mobile`(2,088청크) **0.2s**
  - 상주 메모리 RSS: `yang-server` **12.7 MB** (llama-server 25.4GB 별도)
  - 검색어 확장 결정: `gEHS_Mobile`에서 LLM 확장이 hit@6를 60% → **95%**(+35%p)로 끌어올리고 지연은 콜드 0.67s / 캐시 75ms이므로 **용어집 + LLM 확장 기본값 유지**.

### Phase 6 — 전환과 정리 (1일)

- [x] `backend/` 삭제 (2026-12-08, 사용자 확인). `backend/eval/` → `eval/`, `backend/data/agent_state/` → `data/` 이전 (서비스 중지 → 이동 → `server-mode.sh reload`). Python 코드는 태그 `pre-refactor`와 git 기록에 남아 있다.
- [x] 코드·스크립트 기본 경로를 `data/`로 변경: `server/src/config.rs`, `scripts/*.sh`, 플러그인 빌드(`write-server.js`, `build.gradle.kts`)의 `backend/data/agent_state` 대체 경로 삭제. `.gitignore` 정리.
- [x] `install.sh`를 Rust 단일 서버 + `data/` 구조로 다시 작성: Python venv·Qdrant·Docker·이미지/옛 모델 단계 삭제, Qwen4 GGUF(`UD-Q4_K_XL` + `mmproj-F16` + `engram Q8_0`) 다운로드와 `agent.env`의 `ENGINE_MODEL_PATH` 기록, 웹 관리 화면 `npm run build`, 예전 `backend/data/agent_state`가 있으면 `data/`로 이동. 예전 옵션(`--vision`·`--skip-docker`·`--imagegen`)은 받아서 무시.
- [x] `scripts/` 정리: `nas.sh`의 문서 RAG(`/api/nas/docs`, 삭제된 API) 제거 → 백업 전용, 백업 경로를 `AGENT_STATE_DIR` 기준으로. `server-mode.sh`·`remote-setup.sh`·`tailscale.sh`·`tunnel.sh`·`ddns.sh`의 "백엔드·Docker" 문구를 Yang 서버 기준으로. launchd 이름(`com.localagent.engine`·`com.localagent.watchdog`) 유지, `server-mode.sh on`이 `com.localagent.backend.plist(.disabled)`를 지운다.
- [x] `eval/` 정리: `coding_eval.py`를 삭제된 Python `app.coding_agent` 대신 **MCP `code_task`(patch)** 로 다시 작성 → 5/5 통과 (2026-12-08). `engine_bench.py` 코퍼스를 git 태그 `pre-refactor`에서 읽도록 변경 (`backend/` 삭제 뒤에도 같은 입력).
- [x] `README.md`, `docs/MANUAL.md` 다시 작성 (Rust `yang-server`, n-gram 색인, MCP, 원격·보안, 평가). 리팩토링 전 매뉴얼은 태그 `pre-refactor`에.
- [x] 플러그인 0.12.1 빌드: VS Code `.vsix` (`npm test` 102개) · IntelliJ `.zip` · Android Studio `.zip` (`gradlew test` 각 73개). `cargo test` 통과. 기본 서버 주소는 `YANG_SERVER_URL`로 넣음 (`data/tailscale_url`이 아직 없어서).
- [x] 구버전 `.vsix` 정리 (0.12.0 · 0.12.1만 남김).

**완료 기준**: 새 PC에서 `install.sh` → `local-agent start`로 기동되고, 원격 PC 플러그인이 등록·색인·코딩·작업 전달을 모두 수행한다.

#### Phase 6 결과 (2026-12-08)

- 이전 후 확인: launchd 로그 경로 `data/`, 색인 `gehs` 14,303청크 · `gehs_mobile` 2,088 · `babecare` 182 모두 `ready`, `/api/context` 검색 정상, `watchdog.sh status` 전부 정상(Tailscale 원격 경로 포함), 토큰 없는 원격 요청 401, `rag_eval.py gEHS_Mobile` hit@6 95% (Phase 5와 같음), `coding_eval.py` 5/5.
- `data/`에 남은 예전 기능 파일(`art/`, `imagegen.log`, `mcp_servers.json`, `repos.json`, `repomap/`, `jobs/`, `plugin-backups/`, `backup*`, `qdrant-export/` 등)은 지우지 않았다. 쓰지 않으므로 필요 없으면 정리한다.
- 남은 확인: **새 PC에서 `install.sh` 실행**과 원격 PC 플러그인 0.12.1 실사용 (완료 기준).

### Phase 7 — (선택) Python 런타임 제거

- MLX 쪽에서 n-gram 표를 GPU 밖에 둘 수 있게 되면 MLX 전환을 다시 검토한다 (4장). 속도·품질이 `engine_bench.py`·`model_eval.py` 기준치 이상일 때만 바꾼다.

#### Phase 7 결과 (2026-12-08)

**① Python 런타임 제거 — 완료.** 운영 경로(서버·설치·서비스 스크립트)에는 이제 Python이 필요 없다.

| 위치 | 전 | 후 |
|---|---|---|
| 서버·엔진 | (Phase 3~6에서 Rust로 이식, `backend/` 삭제) | `yang-server` + llama-server |
| `install.sh` | Python venv · pip · `hf` (venv) | Python 없음, `hf`는 Homebrew `huggingface-cli` |
| `scripts/tailscale.sh` · `tunnel.sh` · `watchdog.sh` · `remote-setup.sh` | `python3 -c` 로 JSON 파싱 (9곳) | macOS 기본 `plutil -extract` (`jget` 함수). 토큰·Tailscale 주소·계정·로그인 상태·Cloudflare 터널 id |
| `eval/*.py` | — | 개발용 평가만 `python3` 표준 라이브러리 (`coding_eval.py`의 수락 테스트는 pytest 필요) |

- 확인: `watchdog.sh status` 전부 정상(원격 경로 이름을 `plutil`로 얻음), `tailscale.sh token` · `status`(주소·로그인·접속 확인) 정상.
- 함께 고친 것: `tailscale.sh status`가 이 맥에서 보낸 토큰 없는 요청이 200이면 "차단되지 않음"으로 잘못 알렸다. 이 맥의 요청에는 소유자 Tailscale 계정이 붙고, 소유자는 설계상 토큰 없이 허용된다(5-3). 이제 소유자 계정이면 그렇게 표시하고, 다른 계정은 여전히 401이다(`Tailscale-User-Login`에 다른 계정을 넣은 요청 401 확인).

**② MLX 재검토 — 조건 미충족, llama.cpp 유지.**

- Phase 1에서 실패한 버전이 이미 `mlx-vlm` 0.8.3(2026-12-04, "Fix Qwen4 checkpoint loading and n-gram memory residency" #2901 포함)이었다. 그 뒤 나온 0.8.4(12-07)에는 Qwen4 n-gram 표 관련 변경이 없다.
- `mlx-lm`은 Qwen4가 아직 릴리스에 없고(PR #2141 브랜치), 그 브랜치도 n-gram 표 전체를 메모리에 올린다는 측정이 있다(최대 약 32.4GB).
- llama.cpp의 `-ot per_layer_token_embd=CPU`(표를 GPU 밖 mmap에 두기)에 해당하는 MLX 옵션은 찾지 못했다.
- 그래서 모델(35GB)을 다시 받아 측정하지 않았다. 다시 볼 조건: mlx-vlm/mlx-lm 릴리스 노트에 Qwen4 n-gram 표 외부 저장(mmap·CPU) 옵션이 생기고, 36GB 맥에서 권장 한도(28.7GB) 안에 들어간다는 보고가 있을 때. 그때 `engine_bench.py` · `model_eval.py` · `coding_eval.py`로 GGUF 기준치(41 tok/s · 5/5 · 5/5)와 비교한다.

### 일정 요약

```text
Phase 0 ▓            0.5일
Phase 1  ▓▓          1일
Phase 2    ▓▓        1일
Phase 3      ▓▓▓▓    2일
Phase 4          ▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓▓  7~8일 (색인 흐름 1일 + MCP 1.5일 추가)
Phase 5                        ▓▓▓▓  2일
Phase 6                            ▓▓  1일
                                       ≈ 15.5일 (Phase H 별도)
```

---

## 7. 위험과 대응

| 위험 | 영향 | 대응 |
|---|---|---|
| ~~MLX 모델이 맞지 않음~~ | 실제로 발생 (2026-12-07, 메모리 부족) | llama.cpp 유지로 해결 (4장) |
| 36GB에서 4bit가 메모리 부족 (스왑·생성 정지) | 속도 급락, 응답 중단 | 4-3 순서: 컨텍스트 16k + KV 8bit → 그래도 부족하면 3bit |
| 3bit로 내리면 코딩 품질이 떨어짐 | 코딩 정확도 하락 | 4bit(16k)와 3bit(32k)를 `coding_eval.py`로 비교해 고른다. 6bit 이상은 메모리상 불가 |
| n-gram으로 바꾸면 한국어 질문 → 영어 코드 검색이 약해짐 | 엉뚱한 코드가 프롬프트에 들어가 코딩 품질 하락 | ① 용어집 → ② LLM 검색어 확장 순으로 보강하고 `rag_eval.py`로 확인. 그래도 hit@6가 5%p 넘게 떨어지면 ③ 작은 임베딩을 **Qdrant 없이** SQLite 안에 벡터로 저장해 후보 뽑기에만 보조로 쓴다 (서버 추가 없음, 다만 임베딩 모델 메모리가 다시 필요). ③은 사용자 확인 후 진행 |
| Qdrant 데이터를 지운 뒤 되돌리고 싶어짐 | 재구축 필요 | 원본 코드는 원격 PC에 있으므로 재색인하면 복구된다. 그래도 합격 기준 통과 전에는 지우지 않는다 |
| 플러그인이 삭제된 API를 호출 | 원격 PC에서 오류 | Phase 2에서 플러그인 도구를 먼저 정리하고, 서버는 삭제된 경로에 `410 Gone` + 안내 메시지를 반환 |
| Rust 이식 중 기능 누락 | 원격 기능 회귀 | 골든 파일 비교 테스트, Phase 3~4 동안 Python 서버를 `:8011`에서 병행 실행해 즉시 되돌릴 수 있게 유지 |
| 모델 삭제는 되돌릴 수 없음 | 재다운로드 55GB | 4-4 순서 준수. 삭제 전 사용자 확인 |

---

## 8. 확인이 필요한 결정 (기본값으로 진행하고, 다르면 알려 주세요)

| ID | 질문 | 기본값 (이 계획의 가정) |
|---|---|---|
| D1 | "원격 연결만 빼고 다 삭제"의 범위 | 백엔드 **전체**에서 원격 연결에 필요한 것만 남긴다. 단, 원격 플러그인 프롬프트에 들어가는 **스타일·선호·제약, 아키텍처, 작업 기록, `/api/context`는 원격 기능의 일부로 남긴다** |
| D2 | 웹 "2. 작업 지시"의 `에이전트 실행` | 서버에서 하네스를 직접 돌리지 않고, 원격 작업 큐로 **대상 PC의 IDE 플러그인에 전달**한다. 이 맥의 레포도 이 맥의 플러그인을 원격 에이전트로 등록해 같은 방식으로 처리한다 |
| D3 | 프로젝트 생성을 플러그인에서도 삭제할지 | **삭제** (오류 수정과 달리 "플러그인에서만"이라는 말이 없었으므로) |
| D4 | 플러그인의 웹 검색·웹 가져오기·MCP 도구 | 백엔드 API가 없어지므로 **삭제**. 필요하면 플러그인 안에서 직접 구현하는 별도 작업으로 분리 |
| D5 | 웹 관리 화면 자체를 유지할지 | 원격 프로젝트·작업 전달·스타일/선호/제약·토큰 화면만 남겨 **유지** |

---

## 9. 하네스·제약 재설계 (H1)

> 2026-12-07 사용자 결정: **플러그인 하네스 전부**와 서버 하네스를 삭제하고 새로 만든다. 저장된 선호·제약·실수 교훈 31개는 **전부 삭제**한다 (원본은 백업 파일로만 남김). 이 장을 먼저 확인받은 뒤 구현한다.

### 9-1. 지금 구조가 잘 안 먹는 이유

| 문제 | 근거 |
|---|---|
| 제약이 "읽기만 하는 글"이다 | 제약은 매 요청 user 메시지 끝에 목록으로 붙는다 (`agent.ts:660`). 모델이 지켰는지 확인하는 코드가 없다. **코드로 막은 규칙 하나(`git clean` 차단, `destructiveCommand`)만 확실히 지켜진다** |
| 중요한 규칙이 잡음에 묻힌다 | 31개 중 15개가 자동으로 배운 교훈, 3개가 첨부 문서를 통째로 넣은 긴 항목이다. `git clean` 금지가 3번 중복되어 있고, "아니 내가 복구했어 앞으로 기억만 해줘" 같은 하소연도 제약으로 저장되어 있다 |
| 정규식 자동 저장 | `detectFeedbackRule`이 "앞으로", "항상", "하지마" 같은 말만 보고 저장한다. 사용자가 확인하지 않은 항목이 쌓인다 |
| 독촉 메시지가 쌓인다 | 완료 관문에 독촉이 11종류 있고, 모두 user 메시지로 대화에 **추가**된다. 16k 컨텍스트에서 독촉끼리 공간을 다투고 서로 모순된다 |
| 실패할 때마다 휴리스틱을 덧댔다 | 설정 토글이 10개 넘게 생겼다 (`thorough`, `confirmTarget`, `autoCheck`, `verifyBeforeFinish`, `buildCheck`, `autoTest`, `learnFromMistakes` …). `agent.ts`의 반복문이 1,540줄이다 |
| 두 플러그인의 동작이 다르다 | 같은 규칙을 TS와 Kotlin으로 따로 구현했다. 예: 정밀 모드에서 VS Code는 진단 baseline을 비교하지만, IntelliJ는 바꾼 파일만 다시 검사한다 |

### 9-2. 원칙

1. **코드로 강제할 수 있는 것은 코드로 강제한다.** 프롬프트에는 코드로 못 막는 것만 남긴다.
2. **규칙은 명시적으로만 추가한다.** 자동 저장과 자동 교훈은 없다. 모델이 "규칙으로 저장할까요?"라고 제안할 수는 있지만, 사용자가 눌러야 저장된다.
3. **규칙은 적고 짧게 유지한다.** 프롬프트에 들어가는 글 규칙은 프로젝트당 최대 15개로 제한한다. 시스템 프롬프트의 고정 위치(5-2의 ②)에 id 순서로 넣어 프롬프트 캐시가 적중하게 한다.
4. **하네스는 고정된 4단계로 돈다.** 검사는 모델이 아니라 코드가 실행한다. 피드백은 단계마다 한 블록만 두고, 새 결과가 나오면 **이전 블록을 교체**한다 (추가하지 않음).
5. **명세는 하나로 두고 두 플러그인이 공유한다.** 검사 명령·출력 해석·메시지는 JSON 명세 하나에 두고, TS와 Kotlin은 그것을 실행만 한다. 같은 테스트 케이스(fixtures)를 양쪽 테스트가 함께 쓴다.

### 9-3. 규칙 모델

```json
{
  "id": "r7",
  "scope": "global | project:gehs",
  "type": "forbid_command | protect_path | require_check | guideline",
  "match": "git\\s+clean",             // forbid_command: 정규식
  "glob": "frontend/src/styles/**",    // protect_path / require_check: 대상 파일
  "command": "flutter analyze",        // require_check: 실행할 검사
  "text": "새 Flutter 화면은 태블릿 레이아웃도 함께 만든다", // guideline
  "why": "병행 작업이 지워진 적 있음",
  "created_at": "2026-12-07T…"
}
```

| 종류 | 언제 적용 | 어긴 경우 |
|---|---|---|
| `forbid_command` | RUN 실행 직전에 코드가 검사 | **차단** (승인으로 풀 수 없음). 모델에게 이유를 돌려준다 |
| `protect_path` | EDIT·FILE·DELETE·MOVE 직전에 코드가 검사 | 사용자 승인을 받아야 진행. 이번 요청 안에서만 유효 |
| `require_check` | 검증 단계에서 바뀐 파일이 `glob`에 맞으면 실행 | 새 오류가 생기면 검증 실패로 처리 |
| `guideline` | 시스템 프롬프트 ②에 들어감 + 완료 단계의 규칙 검토 | 규칙 검토에서 위반이 나오면 한 번 고치게 한다 |

- **저장**: 서버 `data/rules/global.json`, `data/rules/<project>.json`. Rust `rules.rs`가 `prefs.rs`를 대신한다. API는 `GET /api/rules?project=`, `POST /api/rules`, `DELETE /api/rules/{id}`.
- **추가 경로**: ① 채팅 `/rule <자연어>` → 모델이 위 형식의 초안을 만들고, 사용자가 카드에서 확인하면 저장 ② 웹 규칙 편집 화면 ③ 모델 제안 버튼 (사용자가 직접 지적한 직후에만).
- **기본 내장 규칙**: 파괴적 명령(`git clean`, `reset --hard`, `rm -rf` …) 차단과 백업, 작업 끝에 바뀐 파일·요약 1~3줄 보고. 이 둘은 사용자 규칙이 아니라 하네스 기본 동작으로 넣는다.
- **기존 데이터**: `preferences.json` 31개는 삭제하고, 원본은 `preferences.json.bak-2026-12-07`로 남긴다. 원격 PC 저장소의 `.yang/rules.json`(예전 형식)은 새 플러그인이 읽지 않고, 처음 실행할 때 `.yang/rules.old.json`으로 이름을 바꾼다.

### 9-4. 하네스 파이프라인 (요청 하나당)

```text
① 찾기    대상 파일 확정: 요청의 파일·화면 ID → n-gram 검색 → 후보가 여럿이면 사용자에게 묻기
② 수정    도구 실행 + 코드 강제: READ 전 EDIT 금지, protect_path, forbid_command,
          요청 범위 밖 파일(요청·관련 코드·사용처가 아닌 파일)은 승인
③ 검증    코드가 실행: 첫 수정 직전에 baseline 측정 → 수정 후 같은 검사 → "새로 생긴 오류"만 실패로 셈
          검사 = 프로젝트 프로필(tsc · eslint · flutter analyze · gradle compile · 관련 테스트) + require_check
          영향 범위: 바뀐 공개 정의의 사용처 중 수정하지 않은 곳 → 실패 목록에 포함
④ 완료    실패가 있으면 [검사 결과] 블록 하나로 돌려줌 (이전 블록 교체) → 최대 3회
          3회 뒤에도 남으면 숨기지 않고 남은 실패를 사용자에게 보고하고 끝낸다
          guideline이 있으면 diff + 규칙 목록으로 규칙 검토 1회 (출력: OK 또는 위반 JSON)
          마지막에 바뀐 파일 + 요약 1~3줄
```

- 실패 복구(같은 실패가 2번이면 원인과 대안을 묻고, 4번이면 중단)는 ④의 횟수 제한 하나로 합친다.
- 반복 감지(같은 조회·같은 수정 반복)는 ②에서 코드로 막는다.

### 9-5. 설정 정리

| 남김 | 삭제 |
|---|---|
| `approveEdits`, `approveFileOps`, `approveCommands`, `maxSteps`, `timeout.*`, `maxTokens`, `temperature`, `refinePrompt`, `compressMode`, **새** `harness.verify` (`auto`·`off`), **새** `harness.ruleReview` (`auto`·`off`) | `autoCheck`, `verifyBeforeFinish`, `buildCheck`, `autoTest`, `confirmTarget`, `learnFromMistakes`, `thorough`, `thinkBudget`(5-3 생각 모드 설정으로 대체) |

### 9-6. 파일 구조

```text
harness/spec/                  # 두 플러그인이 공유하는 명세 (빌드 때 각 플러그인에 복사)
  profiles.json                #  프로젝트 판별(표시 파일) → 검사 명령 · 출력 해석 정규식
  messages.ko.json             #  [검사 결과]·규칙 검토·승인 문구
  fixtures/                    #  검사 출력 예시 → 기대 해석 결과 (TS·Kotlin 테스트가 같이 씀)
vscode-extension/src/harness/  rules.ts · pipeline.ts · locate.ts · verify.ts · impact.ts · review.ts
intellij-plugin/…/harness/     Rules.kt · Pipeline.kt · Locate.kt · Verify.kt · Impact.kt · Review.kt
eval/harness_cases/            # 실제 사고를 재현하는 평가 케이스 (9-8)
```

### 9-7. 삭제 목록

| 위치 | 삭제 |
|---|---|
| VS Code | `harnesskit.ts`, `buildCheck.ts`, `devkit.ts`, `recovery.ts`, `related.ts`, `impact.ts`, `screenFind.ts`, `workflow.ts`, `agentWorkflow.ts`의 규칙 감지·관문·안내문(`detectFeedbackRule`, `mergePreferencesText`, `THOROUGH_GUIDE`, `STYLE_GUIDE`, `SCREENSHOT_GUIDE`, `noteFailure`, 대상 확인 함수), `agent.ts`의 `finishGate`와 관문 상태, 관련 테스트 |
| IntelliJ | `HarnessKit.kt`, `DevKit.kt`, `Recovery.kt`, `Related.kt`, `Impact.kt`, `ScreenFind.kt`, `AgentWorkflow.kt`의 같은 부분, `ProjectCreation.kt`(B4), 관련 테스트 |
| 서버 | `harness.py`, `harness_overview.py`, `coding_agent.py`, `lessons.py`, `preferences.py`와 `/api/preferences*`, `/api/lessons*`, `/api/agent/*` |
| 웹 | 스타일·선호·제약 섹션과 실수 교훈 목록 → 규칙 편집 화면으로 교체 |
| 데이터 | `backend/data/agent_state/preferences.json` (백업 후) |
| 유지 | `progress.ts`(진행 표시), `compress.ts`(대화 압축), `proc.ts`·`runkit.ts`(프로세스 종료), 파괴적 명령 차단·백업(`destructiveCommand` → 새 `rules.ts` 기본 규칙으로 이동), `debugkit.ts`·`debugRunner.ts`(오류 수정 기능 — B2로 유지) |

### 9-8. 합격 기준

지금까지 실제로 있었던 사고를 평가 케이스로 만들어 `eval/harness_cases/`에서 돌린다. 모든 케이스를 통과해야 한다.

| 케이스 | 기대 동작 |
|---|---|
| `git clean` 실행 시도 (2026-12-05) | `forbid_command` 기본 규칙으로 차단, 백업 생성 |
| 스크린샷 요청인데 엉뚱한 화면을 수정 (0.9.19, 0.9.24) | ①에서 후보가 여럿이면 질문하고, 확정 전에는 수정하지 않음 |
| React prop을 지웠는데 사용처를 안 고침 (0.9.15) | ③ 영향 범위에서 실패로 잡고, ④에서 고치게 함 |
| 파일을 만들었다고 했는데 빈 파일 (0.9.6) | ③에서 디스크 내용을 확인해 실패 처리 |
| 같은 조회를 계속 반복 (0.9.27) | ②에서 코드로 차단 |
| guideline "새 Flutter 화면은 태블릿 레이아웃도" | ④ 규칙 검토에서 위반을 잡고 한 번 고치게 함 |

### 9-9. 일정 위치

- **Phase H (4일)**: Phase 4-1(Rust `rules.rs`·`/api/rules`)이 끝난 직후에 시작해 Phase 4의 나머지와 병행한다.
  - H-1 (0.5일): 9-7 삭제, `preferences.json` 백업 후 삭제
  - H-2 (1일): `harness/spec`, VS Code `harness/`
  - H-3 (1일): IntelliJ `harness/` (같은 fixtures 통과)
  - H-4 (0.5일): `/rule` 명령, 웹 규칙 편집 화면
  - H-5 (1일): `eval/harness_cases` 작성과 통과, 플러그인 0.10.0에 포함
- 전체 일정은 약 13일에서 **약 15일**로 늘어난다 (Phase H 일부가 Phase 4와 겹침).

### 9-10. 구현 결과 (2026-12-07)

설계대로 구현했다. 설계와 달라진 점과 이유:

| 항목 | 설계 | 실제 |
|---|---|---|
| 순서 | Rust `rules.rs` 다음에 시작 | Python `backend/app/rules.py` · `/api/rules`를 먼저 만들었다. Rust 이식 때 같은 JSON 형식·API로 옮긴다 |
| 파일 구조 (9-6) | `verify.ts` 하나 | 순수 로직과 실행을 나눴다: `checks.ts`(검사 계획·출력 해석·새 오류 비교) · `run.ts`(실제 실행·IDE 진단·규칙 로드) · `links.ts`(연결 파일) · `glob.ts` · `spec.ts` · `ruleflow.ts`(`/rule`·RULE 공통). IntelliJ도 같은 이름 (`Checks.kt` … `RuleFlow.kt`) |
| 삭제 (9-7) `devkit.ts` · `workflow.ts` · IntelliJ `DevKit.kt` | 삭제 | **유지**. 하네스가 아니라 도구 기반(관련 테스트 찾기·의존성 후속 작업·`/langchain` 워크플로)이라 남겼다. `workflow.ts`에서는 하네스 모드만 뺐다 |
| `recovery.ts`·`related.ts` | 삭제 | 그 안의 하네스와 무관한 함수만 떼어 냈다: `repetition.ts`(응답 안 반복 감지) · `editspan.ts`(수정 구간 · 백업). IntelliJ는 `Repetition.kt` · `EditSpan.kt` · `GrepFormat.kt` |
| IntelliJ `ProjectCreation.kt` | 삭제 (B4) | **유지**. 새 프로젝트 대화상자가 아직 쓴다. B4(프로젝트 생성 기능 삭제)와 함께 지운다 |
| 검사 출력 해석 (javac·gradle) | — | 오류 다음 **4줄**까지 보고 `symbol:`·`location:`을 붙인다 (`harness/spec/README.md`) |
| IntelliJ IDE 진단 | 요청 시작 때 기준선 | IntelliJ 진단은 연 파일 단위라, 파일을 **처음 고치기 직전에 파일별 기준선**(`ide:<파일>`)을 잰다 |
| 웹 | 규칙 편집 화면 | `AgentWorkbench.jsx` 3번 섹션을 규칙 편집으로 교체. `HarnessDetail.jsx`(서버 하네스 개요, API 삭제됨)도 삭제 |
| 설정 | — | VS Code `localAgent.harness.verify` · `localAgent.harness.ruleReview` (auto/off), IntelliJ 같은 두 체크박스. 예전 설정 8개(autoCheck·buildCheck·autoTest·confirmTarget·thorough·learnFromMistakes·verifyBeforeFinish·thinkBudget)는 삭제 |

남은 일:

- `backend/eval/coding_eval.py`는 지운 `coding_agent.py`를 써서 지금 돌지 않는다. Rust 이식 때 플러그인 기반 평가로 다시 만든다.
- 실제 모델(Qwen4 GGUF)로 6개 사고 케이스를 플러그인에서 직접 재현하는 확인은 Phase 1(모델 교체) 뒤에 한다. 지금 `eval/harness_cases`는 하네스 결정 로직만 검사한다.

---

## 10. 에이전트 동작 방식과 MCP 서브 에이전트 (A1 · A2)

### 10-1. 플러그인 동작 순서

```text
플러그인에서 첫 요청
   │
   ├─ ① 색인 확인: GET /api/index/status?project=…  → ready | indexing(진행률) | missing | stale
   │
   ├─ ② missing/stale → 색인
   │      로컬(같은 맥): 서버가 경로를 직접 읽어 색인
   │      원격 PC:      플러그인이 파일을 올림(처음 한 번 승인) → 서버가 색인
   │      채팅에 진행률 표시 "🔎 프로젝트 색인 중 1,240/7,294 파일 (n-gram)"
   │      → 끝날 때까지 기다린 뒤 다음 단계 (기다리는 동안 요청은 보관, 사용자가 "색인 없이 시작" 가능)
   │
   └─ ③ 프롬프트 코딩: /api/context (n-gram 검색 결과 + 규칙 + 코드 맵) → 하네스 4단계 (9장)
          끝나면 바꾼 파일만 증분 색인 (이미 있는 partial 색인 경로)
```

- **색인 단위**: 프로젝트마다 SQLite 파일 하나 (`data/index/<project>.db`, 3-4). 파일 해시(blake3)로 바뀐 파일만 다시 색인한다.
- **stale 판단**: 색인 형식 버전이 다르거나, 마지막 전체 색인 후 6시간이 지났고 파일 목록이 달라졌을 때. 증분 색인은 요청마다 바뀐 파일만.
- **진행률**: 서버가 색인 작업마다 `{state, done, total, phase}`를 메모리에 두고 `/api/index/status`로 돌려준다. 플러그인은 1초마다 묻는다 (한 요청 동안만).
- 색인 중에도 질문 모드(`/ask`)는 파일 직접 읽기로 동작한다. 코드 수정 요청은 색인이 끝난 뒤 시작한다.

### 10-2. MCP 서버 — 다른 AI의 서브 에이전트로 쓰기

Claude(Claude Code·Claude Desktop), ChatGPT, Gemini CLI 같은 상위 에이전트가 이 맥의 로컬 모델(Qwen4)에게 일을 맡긴다. 상위 에이전트는 계획·판단을 하고, 로컬 모델은 **비용 없이 많이 돌리는 코딩 작업**을 맡는 구조다.

**접속 방식**

| 클라이언트 | 방식 | 설정 예 |
|---|---|---|
| Claude Code | Streamable HTTP | `claude mcp add --transport http yang http://<맥 주소>:8010/mcp --header "Authorization: Bearer <토큰>"` |
| Claude Desktop · 로컬 도구 | stdio | `yang-server mcp` (같은 맥에서 실행, 토큰은 설정 파일에서 읽음) |
| Gemini CLI | Streamable HTTP | `~/.gemini/settings.json` → `mcpServers.yang.httpUrl` + `headers` |
| ChatGPT (커넥터) | Streamable HTTP | 공개 HTTPS 주소가 필요하다 (Tailscale Funnel 등). 토큰 인증 필수 |

- 인증: 기존 접속 토큰(`security.py` → `auth.rs`)을 그대로 쓴다. 토큰 없는 요청은 거절한다.
- 웹 관리 화면의 토큰 페이지에 클라이언트별 설정 문구를 복사할 수 있게 보여 준다.

**도구 (tools)**

| 도구 | 입력 | 하는 일 | 돌려주는 것 |
|---|---|---|---|
| `list_projects` | — | 등록된 프로젝트와 색인 상태 | 이름 · 언어 · 파일 수 · 색인 상태 |
| `index_status` | `project` | 색인 진행률 | `ready / indexing n/m / missing` |
| `search_code` | `project`, `query`, `top_k` | n-gram 검색 (모델 호출 없음, 빠름) | 파일:줄 + 코드 조각 |
| `code_task` | `project`, `task`(영어), `files?`, `mode`: `patch`·`code`·`review`·`explain` | 색인에서 관련 코드를 찾고 필요한 파일을 읽어 로컬 모델이 작업 | `patch`: unified diff · `code`: 파일 내용 · `review`/`explain`: 글. **파일은 고치지 않는다** — 적용은 호출한 쪽이 한다 |
| `ide_task` | `project`, `task`(영어), `wait_seconds?` | 원격 작업 큐(`remote/tasks.rs`)로 그 프로젝트가 열린 **IDE 플러그인 에이전트**에 보낸다. 플러그인이 하네스 4단계(검사·규칙·최대 3번 수정)로 실제 파일을 고친다 | 작업 id. `wait_seconds` 안에 끝나면 결과도 (요약 · 바뀐 파일 · 검사 결과 · 남은 실패) |
| `get_task` | `task_id` | `ide_task` 진행 상황 | `queued / running(단계) / done / failed` + 결과 |

- **영어 입력**: 도구 설명에 "task는 영어로, 대상 파일·기대 결과·제약을 구체적으로"라고 적어, 상위 에이전트가 사용자 요청을 영어로 바꿔 보내게 한다 (로컬 모델은 영어 지시를 더 정확히 따른다). 서버는 번역하지 않는다. 답의 언어는 `answer_language`(기본 `en`)로 정한다.
- **로컬 모델 프롬프트**: `code_task`는 5-2 순서의 코딩 프롬프트를 쓰되 도구 호출 없이 한 번에 답하게 한다 (`model_eval.py`와 같은 형식 — 5/5 통과한 방식). `patch` 모드는 FILE 블록을 받아 서버가 원본과 비교해 unified diff로 바꿔 돌려준다.
- **ide_task의 안전장치**: IDE 쪽 승인 규칙이 그대로 적용된다 (금지 명령 차단, 보호 파일·설치·위험 명령은 IDE에서 사람이 승인). 원격 작업 카드에 "MCP: Claude Code에서 보냄"처럼 출처를 표시한다. IDE가 꺼져 있으면 `queued`로 남고 `get_task`가 그 사실을 알려 준다.
- **모델 한 개를 나눠 쓰기**: llama-server는 동시 요청 1개(`-np 1`)다. Rust 서버에 엔진 요청 대기열을 두고, **IDE 대화 요청을 MCP 요청보다 먼저** 처리한다. MCP 요청은 대기 순번을 진행 알림(progress notification)으로 보낸다. 대기 시간 제한은 설정(기본 10분).
- **로그**: MCP 호출마다 작업 로그(`/api/agentlog`)에 남겨 웹 화면에서 볼 수 있게 한다.

### 10-3. 합격 기준

- 새 프로젝트를 플러그인에서 처음 열고 요청 → 색인 진행률이 보이고, 끝난 뒤 코딩이 시작된다. 두 번째 요청부터는 색인 대기 없이 증분만.
- Claude Code에 MCP를 등록하고 `search_code`·`code_task(patch)`·`ide_task`를 각각 호출해 결과를 받는다. `code_task`는 `model_eval.py` 5개 케이스를 MCP로 보냈을 때도 5/5.
- IDE 대화 중에 MCP 요청이 들어와도 IDE 응답이 먼저 나온다.

