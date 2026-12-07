# Yang Coding 리팩토링 개발 계획서 — MLX 단일 모델 · Rust 백엔드 · 원격 연결 전용

> **작성일**: 2026-12-07
> **대상 저장소**: `~/AI-agent` (backend · engine · frontend · vscode-extension · intellij-plugin)
> **읽는 사람**: 리팩토링을 실행하는 개발자·코딩 에이전트, 그리고 검수하는 오케스트레이터

---

## 0. 목표 요약

| # | 요구사항 | 이 계획에서의 결정 |
|---|---|---|
| M1 | `Qwen4-35B-A3B` **MLX** 버전만 사용, 나머지 모델 삭제 | `mlx-lm` 서버로 `unsloth/Qwen4-35B-A3B-MLX-4bit` 하나만 상주시키고, GGUF·비전·이미지 모델 약 75GB를 삭제한다. 36GB에서 4bit는 메모리가 빠듯하므로 **컨텍스트 16k + KV 8bit**로 시작하고, 부족하면 3bit로 내린다 (4-3) |
| M2 | 일반 프롬프트 코딩에 최적화 | 작업 모드 분기(오류 수정·새 프로젝트·이미지)를 없애고 **하나의 코딩 프롬프트 파이프라인**으로 정리한다. 프리픽스 KV 캐시, 스트리밍, 생각 모드 끄기를 적용한다 |
| M3 | 속도·성능에 맞는 언어로 다시 작성 | 백엔드(Python FastAPI, 약 11,800줄)를 **Rust(axum + tokio) 단일 바이너리**로 다시 작성하고, 기존 Rust 엔진과 하나의 cargo 워크스페이스로 합친다 |
| B1 | 백엔드는 원격 연결만 남기고 나머지 삭제 | 원격 PC 등록·색인·작업 전달·LLM 중계·접속 토큰과, 원격 프롬프트에 필요한 컨텍스트 API만 남긴다 (2장) |
| B2 | 오류 메시지로 수정 기능을 백엔드에서 삭제 | 백엔드·웹 UI에서 삭제하고, **플러그인 기능으로만 유지**한다 |
| B3 | 이미지 생성 모델·기능 삭제 | `imagegen/`, 이미지·아트·비전 API, 플러그인의 이미지 도구, 관련 모델을 삭제한다 |
| B4 | 프로젝트 생성 기능 삭제 | 백엔드·웹 UI·플러그인에서 모두 삭제한다 (8장 결정 D3) |
| V1 | Qdrant 삭제, n-gram 검색으로 교체 | Qdrant와 임베딩 모델(e5-base)을 모두 삭제하고, **SQLite FTS5에 n-gram 색인 + BM25** 검색으로 바꾼다 (3-4). 한국어 질문과 영어 코드 사이의 차이는 LLM 검색어 확장으로 메운다 |

### 0-1. 언어를 바꿔서 빨라지는 것과 그렇지 않은 것

- **토큰 생성 속도는 언어와 상관없다.** 생성 연산은 MLX의 Metal 커널이 하므로 Python으로 호출하든 Rust로 호출하든 tok/s는 같다. 생성 속도는 **양자화, KV 캐시 재사용, 컨텍스트 길이, 생각 모드**에서 결정된다 (5장).
- **Rust로 바꿔서 빨라지는 것**: 서버 기동 시간, 동시 요청 처리(GIL 없음), 원격 프로젝트 색인(파일 파싱·청킹·n-gram 색인·해시 비교를 병렬 처리), 메모리 사용량, 배포 형태(Python venv 3개 → 바이너리 1개 + mlx 런타임).
- 그래서 **추론은 MLX에 맡기고, 그 외의 모든 경로를 Rust로 옮기는 구조**를 택한다.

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
                              │        ├─► mlx-lm 서버 (127.0.0.1:18092, 내부 전용)
                              │        │     └─ unsloth/Qwen4-35B-A3B-MLX-4bit  ← 유일한 모델 (부족하면 3bit)
                              │        └─► n-gram 색인 (SQLite FTS5, 서버 안에 내장)
                              │              data/index/<project>.db   ← Qdrant·임베딩 모델 없음
```

### 1-1. 구성 요소별 언어 결정

| 구성 요소 | 현재 | 목표 | 이유 |
|---|---|---|---|
| API 서버 | Python FastAPI | **Rust** (axum 0.8, tokio) | 동시 처리, 기동 속도, 단일 바이너리 |
| 추론 | Rust + llama.cpp (GGUF) | **mlx-lm 0.32.x** (Python, `mlx/.venv`에 이미 설치됨) | 새 모델 구조(Qwen4 MoE)를 가장 먼저 지원하고, 프리픽스 캐시·KV 양자화를 기본 제공한다. Rust의 `mlx-rs`는 MoE 모델 구현이 부족해서 직접 구현해야 하므로 위험이 크다 |
| 추론 프로세스 관리 | Python `model_manager.py` | Rust가 mlx-lm을 **자식 프로세스로 실행·감시** | 엔진 시작/중지/재시작/상태를 한곳에서 관리 |
| 임베딩 | sentence-transformers (Python, e5-base) | **삭제** | n-gram 검색으로 바꾸므로 필요 없다. 임베딩 모델 메모리(약 1GB)가 LLM 쪽으로 돌아간다 |
| 검색 색인 | Qdrant 서버 + Python BM25 | **SQLite FTS5 n-gram 색인** (`rusqlite`, bundled) | 별도 서버·Docker가 필요 없고, 프로젝트마다 파일 하나다. 1만~2만 청크 규모에서 검색이 수 ms 안에 끝난다 (3-4) |
| 웹 UI | React + Vite | React + Vite 유지 (화면 축소) | 바꿀 이유가 없다. 삭제만 한다 |
| 평가 스크립트 | Python `eval/coding_eval.py` | Python 유지 (HTTP 블랙박스 평가) | 서버 언어와 무관하게 전후 비교에 그대로 쓴다 |

> **나중에 고려할 선택지**: Python 런타임까지 없애야 한다면 mlx-lm 대신 `mlx-swift-lm`(Swift)을 쓸 수 있다. 그 라이브러리가 Qwen4 MoE를 지원하는 것을 확인한 뒤 Phase 7(선택)에서 검토한다.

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
| 스타일·선호·제약 | `GET/POST/DELETE /api/preferences*`, `POST /api/preferences/capture` | preferences.py |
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
| `Qwen4-35B-A3B-GGUF/` (UD-Q4_K_XL, mmproj-F16, engram 포함) | 55GB | **삭제** (Phase 1에서 MLX 모델 검증을 마친 뒤) |
| `Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf` + `mmproj-…Q8_0.gguf` | 5.2GB | **삭제** |
| `flux-schnell-4bit/` | 9.0GB | **삭제** |
| `z-image-turbo-q4/` | 5.5GB | **삭제** |
| `.cache/` (HF 다운로드 캐시) | 확인 필요 | 삭제 대상 모델의 캐시만 정리 |
| **`Qwen4-35B-A3B-MLX-4bit/`** (`unsloth/Qwen4-35B-A3B-MLX-4bit`) | 약 19~20GB (예상) | **새로 다운로드** |
| `Qwen4-35B-A3B-MLX-3bit/` | 약 15GB (예상) | 4-3의 단계 3에 해당할 때만 받거나 변환 |

회수 용량은 약 75GB이고, 새 모델이 약 20GB를 쓴다.

### 2-3. 웹 프론트엔드 (`frontend/src`)

| 남김 | 삭제 |
|---|---|
| `RemoteAccess.jsx`, `RemoteDispatch.jsx`, `TokenManager.jsx`, `Downloads.jsx`, `AgentWorkbench.jsx`(축소: 원격 프로젝트 목록 + 작업 전달 + 스타일/선호/제약) | `ImageStudio.jsx`, `ProjectCreator.jsx`, `ErrorFixer.jsx`, `LangChainBuilder.jsx`, `ProjectChat.jsx`, `MockupPreview.jsx`, `Console.jsx`, `ServerAdmin.jsx`, `HarnessDetail.jsx`, `@xterm/*` 의존성 |

화면 변경 (첨부한 스크린샷 기준):
- 상단 **"기획으로 새 프로젝트 생성"** 버튼과 **"프로젝트 설계 채팅 열기"** 버튼을 삭제한다.
- **1. 레포 연결**: `원격 PC 경로` 탭만 남긴다. `원격 PC 폴더 올리기`, `이 맥 경로`, `git URL` 탭과 "이 맥의 레포" 목록을 삭제한다.
- **2. 작업 지시**: 대상 레포 목록을 원격 프로젝트로 바꾸고, `에이전트 실행`은 `/api/remote/work/tasks`로 해당 PC의 IDE 플러그인에 작업을 전달한다 (8장 D2).
- **3. 스타일·선호·제약**: 그대로 유지한다.

### 2-4. 플러그인 (vscode-extension / intellij-plugin)

| 항목 | 처리 |
|---|---|
| 오류 메시지로 수정 | **유지**. 백엔드 API에 의존하지 않도록 플러그인 안에서만 동작하는지 확인한다 (B2) |
| 이미지 생성 도구 | 삭제: `vscode-extension/src/tools.ts:916`, `art.ts`, `intellij-plugin/.../Tools.kt:830` |
| 비전 검사·웹 검색·웹 가져오기·MCP 도구 | 백엔드 API가 없어지므로 도구 목록에서 삭제한다 (8장 D4) |
| 새 프로젝트 만들기 | 삭제 (B4, 8장 D3) |
| 엔진 직접 호출 (`engineUrl` → `/generate`) | 유지. `yang-server`의 :18091 호환 주소가 같은 요청·응답 형식을 제공하므로 설정을 바꿀 필요가 없다 |
| `remoteWork.ts`, `remoteIndex.ts` | 유지 (원격 연결의 핵심) |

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
      │  ├─ supervisor.rs        # mlx-lm 자식 프로세스 시작·중지·헬스체크·재시작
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

## 4. MLX 모델 교체

### 4-1. 다운로드

```bash
mlx/.venv/bin/hf download unsloth/Qwen4-35B-A3B-MLX-4bit \
  --local-dir models/Qwen4-35B-A3B-MLX-4bit
```

- 비전(mmproj)은 받지 않는다.

### 4-2. 실행 (Rust supervisor가 대신 실행)

```bash
mlx/.venv/bin/python -m mlx_lm server \
  --model models/Qwen4-35B-A3B-MLX-4bit \
  --host 127.0.0.1 --port 18092 \
  --max-tokens 8192
```

- 메모리 설정: `sudo sysctl iogpu.wired_limit_mb=30000` (36GB 기준). `scripts/dev.sh`에는 안내만 넣고 자동으로 실행하지 않는다.
- mlx-lm 서버 옵션 이름(프롬프트 캐시 크기, KV 비트 수, 최대 KV 크기)은 Phase 1에서 0.32.x의 `--help`로 다시 확인한다.

### 4-3. 메모리 예산 — 4bit는 빠듯하다

M3 Max 36GB에서 GPU가 쓸 수 있는 메모리는 wired limit을 올려도 약 30GB다.

| 항목 | 4bit | 3bit |
|---|---|---|
| 모델 가중치 | 약 19~20GB | 약 15GB |
| KV 캐시 + 프롬프트 캐시 | 남는 약 10GB 안에서 컨텍스트 길이로 조절 | 여유 약 15GB |
| Rust 서버 + SQLite n-gram 색인 | 약 0.3GB 이하 (임베딩 모델과 Qdrant를 없애 약 1.5GB를 LLM 쪽으로 돌림) | 동일 |
| macOS + IDE + 브라우저 | 약 6GB 이상 | 동일 |

4bit에서 32k 컨텍스트와 프롬프트 캐시를 함께 쓰면 스왑이 생기거나 생성이 멈출 수 있다. 그래서 아래 순서로 정한다.

1. **4bit + 컨텍스트 16k + KV 8bit + 프롬프트 캐시 1개**로 시작한다. 코딩 품질은 3bit보다 4bit가 낫기 때문에 먼저 4bit에서 맞춰 본다.
2. Phase 1에서 긴 요청(컨텍스트 16k 가득)을 보내면서 `memory_pressure`와 스왑 사용량, tok/s를 측정한다. 스왑이 늘거나 tok/s가 짧은 요청 대비 절반 이하로 떨어지면 실패로 본다.
3. 2에서 실패하면 **3bit**로 내린다. unsloth 3bit 변환본이 있으면 받고, 없으면 원본 가중치를 `mlx_lm.convert --q-bits 3`로 변환한다. 3bit에서는 컨텍스트 32k를 다시 시도한다.
4. 4bit와 3bit를 모두 측정했다면 `coding_eval.py` 통과 건수로 최종 결정한다. 통과 건수가 같으면 컨텍스트를 더 길게 쓸 수 있는 쪽을 고른다.

컨텍스트를 16k로 줄이면 5-4의 컨텍스트 줄이기(검색 청크 수, 중복 청크 합치기)가 더 중요해진다.

### 4-4. 삭제 순서 (되돌릴 수 없으므로 순서를 지킨다)

1. MLX 모델을 받아 4-2로 기동한다 → `coding_eval.py` 5개 케이스와 속도를 측정한다.
2. Phase 0 기준치(GGUF)보다 **통과 건수가 같거나 많고 tok/s가 크게 떨어지지 않음**을 확인한다.
3. 그다음에 2-2 표의 모델 파일을 삭제한다. 이미지 모델(flux, z-image)과 VL 모델은 1단계와 상관없으므로 Phase 2에서 바로 삭제해도 된다.

---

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

자주 바뀌지 않는 내용을 앞에 두면 mlx-lm의 프롬프트 캐시가 ①~③을 재사용하므로, 두 번째 요청부터 **첫 토큰까지의 시간(TTFT)**이 크게 줄어든다. ②의 항목은 정렬 기준(id 순)을 고정해 같은 내용이면 바이트 단위로 같게 만든다.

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

- [ ] 현재 커밋되지 않은 변경(backend/app/config.py, preferences.py, sysadmin.py, vector_store.py, engine/ollama_bridge.py, intellij-plugin 빌드 산출물 등)을 정리해 커밋하고 `pre-refactor` 태그를 단다.
- [ ] `refactor/rust-mlx` 브랜치를 만든다.
- [ ] 기준치를 측정해 `docs/refactor-baseline.md`에 기록한다: `coding_eval.py` 통과 건수, `rag_eval.py` 점수(Qdrant + 임베딩 기준, 골든셋 4개 모두 — n-gram 교체의 비교 기준), 짧은 요청과 긴 요청 각각의 TTFT·tok/s, 백엔드 기동 시간, 원격 색인 시간(gehs 7,294파일 기준), 메모리 사용량.
- [ ] 남기는 엔드포인트(2-1)의 요청·응답 골든 파일을 저장한다.

**완료 기준**: 기준치 문서와 골든 파일이 커밋되어 있다.

### Phase 1 — MLX 모델 교체 (1일)

- [ ] 4-1 다운로드, 4-2 기동.
- [ ] 임시로 Python `llm_client.py`를 mlx-lm의 `/v1/chat/completions`로 연결해 기존 시스템에서 평가한다 (Rust 작업과 분리해 모델 효과만 측정).
- [ ] 4-3 순서대로 4bit(16k) 메모리·속도를 측정하고, 실패하면 3bit로 내려 다시 측정한다. 최종 양자화 비트와 컨텍스트 길이를 기준치 문서에 기록한다.
- [ ] 기준치와 비교 → 4-4 조건을 만족하면 GGUF 모델 삭제.

**완료 기준**: MLX 모델로 `coding_eval.py`가 기준치 이상 통과하고, 측정값이 문서에 기록되어 있다.

### Phase 2 — 기능 삭제 (Python 상태에서 먼저) (1일)

Rust로 옮길 범위를 줄이고, 삭제만으로 생기는 문제를 먼저 드러내기 위해 **Python 백엔드에서 먼저 삭제**한다.

- [ ] 2-1의 "삭제" 모듈·엔드포인트·테스트 삭제 (test_imagegen, test_imageops, test_artstyle, test_attachments, test_nasdocs, test_web_mcp, test_langchain_builder, test_project_chat, test_project_workflows, test_harness_overview, test_coding_agent, test_sysadmin 등).
- [ ] `/api/context` 응답에서 `mcp`, `art`, `attachments` 필드를 삭제하고 `attachments.unload_now_if_pending()` 호출을 없앤다.
- [ ] `imagegen/`, `generated_projects/`, `engine/src/vision.rs`, `engine/ollama_bridge.py`, `engine/llamaserver.py` 삭제. 이미지·VL 모델 파일 삭제.
- [ ] `requirements.txt`에서 `ollama`, `langchain-core`, `pypdfium2`, `python-docx`, `openpyxl`, `python-pptx` 삭제.
- [ ] 2-3 웹 화면, 2-4 플러그인 정리.
- [ ] 플러그인(`vscode-extension`, `intellij-plugin`)이 `/api/context` 응답의 `vector_score` 필드나 `/api/style/search`를 쓰는지 확인하고, 쓰면 `score`로 바꾼다.
- Qdrant는 이 단계에서는 아직 지우지 않는다. Python 백엔드가 계속 쓰고, Phase 4에서 Rust n-gram 검색이 합격 기준을 통과한 뒤 지운다.

**완료 기준**: `pytest -q tests` 통과. 원격 PC(회사 PC)에서 플러그인으로 원격 색인 → 프롬프트 코딩 → 작업 전달이 동작한다.

### Phase 3 — Rust 서버 골격과 엔진 연결 (2일)

- [ ] cargo 워크스페이스, `config.rs`, `auth.rs`, 리스너 2개.
- [ ] `engine/supervisor.rs`: mlx-lm 실행·헬스체크·비정상 종료 시 재시작, `/api/engine/*` 연결.
- [ ] `engine/compat.rs`: :18091 `/health`, `/generate`(기존 형식) 제공 → 플러그인 로컬 모드가 설정 변경 없이 동작.
- [ ] `/api/llm/generate` 일반·NDJSON 스트림.

**완료 기준**: Python 백엔드를 끈 상태에서 VS Code 플러그인 채팅이 Rust 서버를 거쳐 MLX 모델로 응답을 스트리밍한다.

### Phase 4 — 원격 연결 기능 이식 + n-gram 검색 (5~6일)

| 순서 | 작업 | 원본 (줄 수) |
|---|---|---|
| 4-1 | 상태 파일 읽기·쓰기, `prefs.rs`, `worklog.rs`, `arch.rs` | preferences 291, worklog 56, archinfo 253 |
| 4-2 | `index/` 청킹·n-gram 토큰화·SQLite FTS5 저장·검색·증분 색인·용어집 (3-4) | vector_store 1,090 (Qdrant·임베딩 부분 제외), repo_map 295 |
| 4-3 | `remote/projects.rs` — `/api/remote/index`(전체·부분), pending, 목록, 삭제 | remote 313 |
| 4-4 | `remote/tasks.rs` — 작업 큐 (메모리 + 디스크 저장, claim/heartbeat 만료 처리) | remote_tasks 306 |
| 4-5 | `remote/access.rs`, 토큰 관리 API, `/api/downloads` | remote_access 199, security 226 |
| 4-6 | `/api/context` + `prompt.rs` (5-2 순서) | main.py 일부 |

- 각 순서마다 Phase 0의 골든 파일과 응답을 비교하는 통합 테스트를 붙인다 (`cargo test`, 임시 폴더의 SQLite 파일 사용 — 외부 서비스 필요 없음).
- 4-2가 끝나면 모든 원격 프로젝트를 n-gram 색인으로 **재색인**하고, `rag_eval.py`를 n-gram 검색으로도 돌릴 수 있게 HTTP 방식(`/api/context` 호출)으로 바꿔 Phase 0 기준과 비교한다.
- 합격 기준(3-4)을 통과하면 **Qdrant를 삭제**한다: Docker 컨테이너와 볼륨, `docker-compose.vector.yml`, `backend/data/style_samples/`, 임베딩 모델 캐시(`~/.cache/huggingface`의 e5-base).

**완료 기준**: 남기는 엔드포인트 전부가 골든 비교 테스트를 통과하고, `rag_eval.py` hit@6가 Qdrant 기준보다 5%p 넘게 떨어지지 않으며, Qdrant가 삭제되어 있다.

### Phase 5 — 성능 튜닝과 검증 (2일)

- [ ] 5-2 프롬프트 순서 적용 후 같은 프로젝트에서 연속 요청 시 TTFT 측정 (캐시 적중 확인).
- [ ] Phase 1에서 정한 비트·컨텍스트를 기준으로 top_k, 검색 청크 수, 프롬프트 캐시 개수를 조정한다. 컨텍스트 16k 안에 ①~⑥이 들어가는지 확인한다.
- [ ] 원격 색인 시간 측정 (gehs 7,294파일, gehs_mobile 627파일). 임베딩 계산이 없어지므로 크게 줄어야 한다.
- [ ] 검색 지연 측정: 용어집만 쓴 경우와 LLM 검색어 확장을 쓴 경우의 `/api/context` 응답 시간과 `rag_eval.py` 점수를 비교해 기본값을 정한다.
- [ ] 결과를 `docs/refactor-baseline.md`에 "이후" 열로 추가한다.

**목표치** (Phase 0 측정 후 확정):

| 항목 | 목표 |
|---|---|
| `coding_eval.py` 통과 건수 | 기준치 이상 |
| 같은 프로젝트 두 번째 요청 TTFT | 기준치의 50% 이하 |
| 서버 기동 (모델 로드 제외) | 1초 이내 |
| 원격 전체 색인 (7,294파일) | 기준치의 20% 이하 (임베딩 계산 없음) |
| `/api/context` 검색 (LLM 확장 제외) | 50ms 이내 |
| 서버 상주 메모리 (모델 제외) | 기준치의 30% 이하 |

### Phase 6 — 전환과 정리 (1일)

- [ ] `backend/` 삭제 (단, `backend/eval/`은 `eval/`로 옮겨 유지).
- [ ] `install.sh`, `scripts/dev.sh`, `scripts/service.sh`, `scripts/watchdog.sh`, `scripts/remote-setup.sh`를 새 구조(바이너리 1개 + mlx-lm)에 맞게 수정. `engine/` llama.cpp 빌드 단계와 Qdrant(Docker) 설치·기동 단계 삭제.
- [ ] 쓰지 않는 스크립트 검토: `nas.sh`(NAS 문서 기능 삭제), `ddns.sh`, `tunnel.sh`, `tailscale.sh`는 원격 접속에 쓰이므로 확인 후 결정.
- [ ] `README.md`, `docs/MANUAL.md` 갱신.
- [ ] 플러그인 버전을 올려 배포 (VS Code 0.10.0, IntelliJ 동일). `vscode-extension/`의 오래된 `.vsix` 45개는 최신 2개만 남기고 정리.

**완료 기준**: 새 PC에서 `install.sh` → `local-agent start`로 기동되고, 원격 PC 플러그인이 등록·색인·코딩·작업 전달을 모두 수행한다.

### Phase 7 — (선택) Python 런타임 제거

- `mlx-swift-lm`이 Qwen4 MoE를 지원하면 Swift 추론 서버로 교체를 검토한다. 속도 이득이 아니라 **배포 단순화**가 목적이므로 Phase 6까지 안정화된 뒤에만 진행한다.

### 일정 요약

```text
Phase 0 ▓            0.5일
Phase 1  ▓▓          1일
Phase 2    ▓▓        1일
Phase 3      ▓▓▓▓    2일
Phase 4          ▓▓▓▓▓▓▓▓▓▓▓▓  5~6일
Phase 5                    ▓▓▓▓  2일
Phase 6                        ▓▓  1일
                                   ≈ 13일
```

---

## 7. 위험과 대응

| 위험 | 영향 | 대응 |
|---|---|---|
| `Qwen4-35B-A3B` MLX 변환본이 없거나 mlx-lm 0.32.2가 구조를 지원하지 않음 | Phase 1 중단 | mlx-lm 업그레이드 → 그래도 안 되면 `mlx_lm.convert`로 원본 가중치를 직접 4bit 변환. GGUF는 Phase 1 검증 전까지 삭제하지 않는다 |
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
