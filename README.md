# Yang Coding

로컬 코딩 모델 **Qwen4-35B-A3B**(GGUF, llama.cpp Metal)로 IDE 안에서 자연어 코딩을 하는 에이전트.
서버는 Rust 단일 바이너리(`yang-server`)이고, VS Code 확장(`vscode-extension/`)과
IntelliJ·Android Studio 플러그인(`intellij-plugin/`)이 채팅창·하네스(검증 파이프라인)를 맡는다.
Claude Code·ChatGPT·Gemini 같은 다른 AI가 **MCP 서브 에이전트**로 쓸 수도 있다.

**사용 매뉴얼: [docs/MANUAL.md](docs/MANUAL.md)** · 리팩토링 기록: [docs/REFACTOR-PLAN.md](docs/REFACTOR-PLAN.md)

```text
VS Code / IntelliJ 플러그인 ─┐                    ┌─ :8010  관리 API · 웹 관리 화면 · MCP(/mcp)
웹 관리 화면 (frontend)     ─┼─► yang-server (Rust) ┤
Claude Code 등 (MCP)        ─┘                    └─ :18091 엔진 API ─► llama-server :18095 (자식 프로세스)
                                    │                                      └─ models/Qwen4-35B-A3B-GGUF/
                                    └─ data/  설정 · 토큰 · n-gram 색인(SQLite FTS5) · 용어집 · 규칙 · 작업 기록
```

## 설치

```bash
curl -fsSL https://raw.githubusercontent.com/jinugi011/AI-agent/main/install.sh | bash
local-agent start
```

`install.sh`는 Homebrew 도구(git·node·rust·llama.cpp), `yang-server` 빌드, 모델(~56GB),
웹 관리 화면 빌드, IDE 플러그인 설치까지 한다. 다시 실행해도 안전하다. 자세한 내용: [MANUAL §2](docs/MANUAL.md).

## 동작

1. **첫 실행 → 색인**: 플러그인이 프로젝트를 열면 `/api/index/status`로 색인을 확인하고, 없으면 진행률을 보여 주며
   n-gram 색인(서버의 `data/index/<project>.db`)을 만든 뒤 코딩을 시작한다. 이후에는 바뀐 파일만 증분 색인한다.
2. **코딩 요청**: 플러그인이 `/api/context`로 관련 코드(BM25 + 용어집 + LLM 검색어 확장)·규칙·아키텍처·작업 기록을 받아
   고정 순서의 프롬프트(프리픽스 KV 캐시 재사용)로 모델을 부르고, 하네스 4단계(찾기 → 수정 → 검증 → 완료, 코드로 강제하는 규칙)로 검증한다.
3. **원격 PC**: 다른 PC의 플러그인이 토큰으로 이 맥의 서버에 접속해 같은 방식으로 일한다(Tailscale 권장).
   웹 관리 화면의 **작업 전달**로 특정 PC의 IDE에 작업을 보낼 수 있다.
4. **MCP**: `code_task`(로컬 모델이 패치를 돌려줌), `ide_task`(열려 있는 IDE 에이전트가 파일을 직접 고치고 검증),
   `search_code`, `list_projects`, `index_status`, `get_task`.

```bash
claude mcp add --transport http yang http://127.0.0.1:8010/mcp     # Claude Code
# stdio 만 되는 클라이언트: target/release/yang-server mcp
```

## 개발

```bash
cargo build --release -p yang-server     # 서버
cargo test -p yang-server                # 서버 테스트 (외부 서비스 불필요)
scripts/dev.sh                           # 서버 + 웹 관리 화면(Vite :5173) 개발 실행
cd vscode-extension && npm test          # VS Code 확장 테스트
cd intellij-plugin && ./gradlew test     # IntelliJ 플러그인 테스트
```

## 평가

서버를 켠 상태에서 실행한다. 모두 표준 라이브러리만 쓰는 스크립트다.

```bash
python3 eval/rag_eval.py gEHS                              # 검색 품질 (hit@k · MRR), golden/*.jsonl
python3 eval/coding_eval.py --python <pytest 있는 python>   # MCP code_task 로 5개 코딩 케이스 채점
python3 eval/engine_bench.py                               # TTFT · tok/s · 프리픽스 캐시 효과
python3 eval/model_eval.py --api engine --url http://127.0.0.1:18091
```

기준치와 측정 기록: [docs/refactor-baseline.md](docs/refactor-baseline.md)
