# Yang Coding

로컬 GGUF 코딩 모델(Rust + llama.cpp/Metal)로 git 레포에 직접 코드를 작성하는 에이전트.
요구사항을 먼저 테스트 하네스로 만들고, 테스트가 통과할 때까지 구현을 반복한다.
VS Code 확장(`vscode-extension/`)과 IntelliJ 플러그인(`intellij-plugin/`)의 채팅창으로 자연어 코딩을 지원한다.

**전체 작업 내역과 사용 매뉴얼: [docs/MANUAL.md](docs/MANUAL.md)** · 외부 접속(Tailscale): [§4.8](docs/MANUAL.md)

```
frontend (React)  ──►  backend (FastAPI :8010)  ──►  engine (Rust, llama.cpp Metal :18091)
                            │                              └─ models/Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf
                            └─►  Qdrant (:6333)  code-style / agent-preferences
```

## 새 PC에 설치

```bash
curl -fsSL https://raw.githubusercontent.com/jinugi011/AI-agent/main/install.sh | bash
local-agent start
```
자세한 내용: [docs/MANUAL.md §3.0](docs/MANUAL.md)

## 빠른 시작 (이미 설치된 PC)

```bash
brew install rust            # 최초 1회
scripts/dev.sh download      # 모델 다운로드 (~18.6GB)
scripts/dev.sh               # Qdrant + 엔진 + API + UI 실행 → http://localhost:5173
```

엔진만 확인: `engine/target/release/agent-engine --model models/<file>.gguf --prompt "fizzbuzz in python"`

## 동작

1. **레포 연결** (`POST /api/repos/connect`): 로컬 경로 또는 git URL(→ `workspaces/`에 clone).
   프로젝트 유형은 자동 감지하거나 직접 선택한다. 연결/재연결할 때마다 코드 청크와
   추출한 코딩 방법(들여쓰기, 네이밍, 테스트 위치, 린트 설정 등)을 Qdrant에 다시 벡터화한다.
2. **작업 실행** (`POST /api/agent/run`):
   `agent/<작업>` 브랜치 생성 → 재색인 → 요구사항을 `.agent/harness/requirements.json`과
   테스트 파일로 생성 → 구현 전 테스트 → 구현 → 하네스와 프로젝트 회귀 테스트 → 커밋.
   구현 전 결과에는 테스트 실패, 이미 통과, 실행·수집 오류, 테스트 없음이 구분된다.
   구현 후 두 검사가 통과해야 작업이 성공한다. 실패 로그를 반영해 최대 N회 재시도한다.
   하네스 테스트를 정정한 경우 이유와 정정 전후의 결과가 작업 로그에 남는다.
   커밋되지 않은 변경이 있는 레포에서는 실행하지 않는다.
3. **스타일/선호/제약** (`/api/preferences`): `backend/data/agent_state/preferences.json`에
   영구 저장되고 Qdrant에도 동기화된다. 범위(전체/언어/프로젝트 유형/프로젝트)가 맞는 항목은
   모든 프롬프트에 항상 포함된다.

IDE와 원격 실행 보고서는 마지막 코드 변경 이후의 검증 상태를 표시한다. 테스트나 앱 동작 확인이 통과해야
`검증 통과`가 되며, 같은 변경 상태에서 실패한 검사가 남아 있으면 `검증 실패`로 표시한다.
해당 검사 결과는 재실행으로 갱신된다. 빌드·정적 검사와 이전 코드에서의 실행 결과는 검사 이력에서 볼 수 있다.

## 코딩 회귀 평가

엔진을 실행한 상태에서 백엔드 가상환경으로 아래 명령을 실행한다. 임시 Git 저장소 5개에서
에이전트가 보지 않은 수용 테스트, 필수 수정 파일, 범위를 벗어난 변경을 확인한다.
모델이나 프롬프트를 바꾸기 전후로 JSON 결과의 통과 건수와 케이스별 결과를 비교할 수 있다.

```bash
cd backend
.venv/bin/python eval/coding_eval.py
.venv/bin/python eval/coding_eval.py --case migrate-caller
```

## 프로젝트 설계 채팅

웹사이트 상단의 **구현·기획·검토** 탭은 각 작업의 메뉴와 화면으로 전환된다.
구현에는 코딩·LangChain·명령 창, 기획에는 설계 채팅·HTML 목업·이미지,
검토에는 프로젝트 검토 채팅·CI/CD·보안 메뉴가 있다.
각 탭은 마지막으로 선택한 메뉴를 기억하며 서버 관리·접속 토큰·플러그인은 공통 메뉴로 제공된다.

관리자 웹 화면에서 **기획 → 프로젝트 설계 채팅**을 열거나, **Yang Coding → 프로젝트 설계 채팅 열기**를
누르면 연결된 로컬·원격 프로젝트에 대해 질문하고 설계를 논의할 수 있다.
프로젝트를 선택하면 해당 프로젝트의 색인된 코드·아키텍처·저장된 제약을 참고하고,
답변 아래에 참고 코드 경로를 표시한다. 후속 질문에는 이전 대화를 함께 전달한다.
대화는 프로젝트별로 현재 브라우저에 저장된다. 이 채팅은 파일 수정이나 작업 실행 없이 설계만 논의하며,
답변 생성에는 Rust 엔진이 필요하다. 코드를 바꾼 뒤에는 프로젝트를 다시 색인해야 최신 내용을 참고한다.

UI 설계를 요청하면 단일 HTML 목업을 생성해 채팅 안에서 미리 볼 수 있다.
예: "관리자 메인 화면 UI를 설계해줘. 현황 카드와 최근 작업 목록을 넣어줘."
입력창의 답변 방식에서 **HTML 목업**을 직접 선택할 수도 있다.
데스크톱·모바일(390px) 미리보기, HTML 코드 보기·다운로드를 제공하고,
"카드 간격을 넓혀줘" 같은 후속 요청에는 이전 목업을 참고한다.
미리보기와 다운로드 HTML은 외부 리소스·스크립트 실행을 차단한 정적 화면이며 실제 API나 저장 기능은 연결하지 않는다.

## 에이전트 환경 준비·새 프로젝트·오류 수정 (플러그인 0.9.2)

- **설치 승인:** 패키지 관리자·SDK·프로그램 설치 명령은 일반 명령 자동 허용과 별개로 매번 승인받는다.
  설치창에는 실행 명령과 작업 폴더가 표시되며 허용·거부를 선택한다. 설치에는 '항상 허용'을 제공하지 않는다.
- **빈 프로젝트 생성:** VS Code·IntelliJ 채팅의 **새 프로젝트 만들기**, Android Studio의 **새 프로젝트**에서
  이름·유형·언어·기획과 현재 빈 폴더/새 하위 폴더를 선택한다. 에이전트가 대상 확인 후 실행 구조·기능·README를 생성하고 검증한다.
  웹에서는 **구현 → 프로젝트 생성**에서 기획을 준비한 뒤 빈 폴더를 연 대상 IDE에 전달한다.
  React·Node.js·FastAPI·Spring Boot·Flutter·Go·Rust 유형을 제공하며 유형에 맞는 언어를 선택한다.
- **오류 수정:** IDE 채팅에 오류 로그만 붙여 넣어도 수정 작업으로 인식하고, 원인 파일 확인·최소 수정·재검증을 지시한다.
  작업 방식의 **오류 메시지 수정**을 직접 선택하거나 웹 **구현 → 오류 메시지로 수정**에서 대상 IDE로 전달할 수도 있다.
  '설명만/분석만' 요청은 수정 대상으로 분류하지 않는다. 설치·버전 조회 성공은 수정 검증으로 인정하지 않으며,
  코드 수정 이후에는 실행 검증을 다시 요구한다. 실제 수정과 검증 결과는 모델·프로젝트 환경에 따라 확인해야 한다.

웹에서 새 생성·수정 요청을 받으려면 **플러그인 메뉴의 0.9.2를 설치하고 IDE를 다시 로드**한다.
웹은 필요한 기능 지원 여부를 확인해 이전 플러그인으로 해당 작업이 전달되지 않도록 한다.

## 지원 프로젝트 유형

| 분류 | 프로필 | 하네스 실행 |
|---|---|---|
| 서버 | python-fastapi, node-server, go-server, rust, spring-boot | pytest / vitest / go test / cargo test / gradle |
| 웹 | react-web | vitest |
| 모바일 | flutter, react-native, android-kotlin, ios-swift | flutter test / jest / gradle / swift test |

정의는 [backend/app/profiles.py](backend/app/profiles.py)에 있다.

## 모델 선택 (M3 Max 36GB)

기본값은 `Qwen3-Coder-30B-A3B-Instruct Q4_K_M`(18.6GB)이다. MoE 구조라 토큰마다 3B만 활성화되어
빠르고, 32k 컨텍스트까지 메모리에 들어간다. 메모리가 부족하면 `MODEL_REPO=Qwen/Qwen2.5-Coder-14B-Instruct-GGUF`,
`MODEL_FILE=qwen2.5-coder-14b-instruct-q5_k_m.gguf`(10.5GB)로 바꾸고 `ENGINE_CTX`를 줄인다.

## 테스트

```bash
cd backend && .venv/bin/python -m pytest -q tests     # LLM/임베딩은 가짜로 대체, 오프라인 실행
```
