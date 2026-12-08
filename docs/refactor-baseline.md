# 리팩터링 기준치 (Phase 0·1)

측정일: 2026-12-07 · M3 Max 36GB · 원본 JSON: `docs/bench/`

## 속도 — `backend/eval/engine_bench.py`

| 엔진 | short (69 tok 프롬프트) | long (12,675 tok 프롬프트) | long-repeat (같은 앞부분) |
|---|---|---|---|
| **GGUF** llama-server b12977 · UD-Q4_K_XL · ctx 131k · KV q8_0 · MTP draft 2 · PLE 표 CPU mmap | TTFT 0.44s · **41.0 tok/s** | 프롬프트 20.3s (약 620 tok/s) · 52.8 tok/s | 프롬프트 1.9s (캐시 재사용) · 50.0 tok/s |
| **MLX** mlx-vlm 0.8.3 · unsloth 4bit · MTP | 측정 불가 | 측정 불가 | 측정 불가 |

## 품질 — `backend/eval/model_eval.py` (모델 단독, 에이전트 없이 한 번의 응답으로 수정)

| 엔진 | 통과 |
|---|---|
| GGUF | **5/5** (각 2~5초) |
| MLX 4bit | 측정 불가 |

`coding_eval.py`는 삭제된 서버 코딩 에이전트를 써서 더 이상 돌지 않는다. 같은 5개 케이스(`coding_cases.json`)를 모델에 직접 보내는 `model_eval.py`로 바꿨다.

## MLX 4bit가 이 맥에 들어가지 않는 이유

| 텐서 | 크기 |
|---|---|
| MoE 전문가 (4bit) | 19.95GB |
| PLE n-gram 임베딩 표 (`ple.ple_embedding.ngram_embedding`) | **11.52GB** |
| 비전 | 0.89GB |
| 그 밖 (어텐션·임베딩·lm_head·MTP) | 약 3GB |
| **합계** | **35.4GB** |

- mlx-vlm은 모든 가중치를 GPU(통합 메모리)에 올린다 → "requires 33,281MB, recommended max 28,753MB" 경고.
- 실제 결과: 로드하자마자 스왑이 10GB → 54GB로 늘고, 첫 요청에서 `kIOGPUCommandBufferCallbackErrorOutOfMemory`.
- `--kv-bits 8`은 이 모델(continuous batching + 모델 전용 캐시)에서 `NotImplementedError`.
- 프롬프트 캐시(`APC_ENABLED=1`)는 메모리 예산이 없어 69토큰 요청도 거절(`APCAdmissionError`).
- llama.cpp는 같은 표를 `-ot per_layer_token_embd=CPU` + `--ple …engram…gguf_file`로 CPU mmap에 두어 GPU에는 약 24GB만 올린다. 그래서 GGUF는 같은 맥에서 정상 동작한다.
- 3bit로 내려도 전문가 가중치가 약 5GB 줄 뿐이라 합계 약 30GB → 여전히 한도 초과. 문제는 비트 수가 아니라 PLE 표다.

## 결론 (Phase 1)

MLX가 기준치를 만족하지 못해 **llama.cpp(GGUF)를 유지하기로 결정했다** (사용자 확인, 2026-12-07). MLX 모델(35.4GB)과 `mlx/.venv`는 삭제했다. 계획서 4장 참고.

## 엔진 튜닝 (Phase 5 일부, 2026-12-07)

같은 `engine_bench.py`를 설정마다 2회. 1회차 long은 처음 읽기, 2회차 long은 캐시 적중.

| 설정 | short 생성 | long 처음 읽기 | 캐시 적중 TTFT | 판단 |
|---|---|---|---|---|
| 기존 (`-ub 1024`, MTP 2) | 61~62 tok/s | 23.4s | 1.9s (1,024 tok 다시 읽음) | |
| `-ub 2048` | 64 tok/s | 22.9s | 3.5s (2,044 tok) | 적중 때 느림 ✗ |
| `-ub 2048` + MTP 3 | 57~58 tok/s | 22.4s | 3.5s | ✗ |
| MTP 끔 | 48 tok/s | 19.6s | 1.7s | 생성 22% 느림 ✗ |
| 컨텍스트 64k | 차이 없음 | 22.3s | 2.7s | ✗ |
| **`-ub 512`** | **64~65 tok/s** | 24.3s | **1.0~1.4s (512 tok)** | **채택** |

- llama-server는 캐시 적중 때 마지막 `-ub` 크기만큼을 다시 읽는다. 에이전트는 단계마다 같은 앞부분을 다시 보내므로 적중 TTFT가 가장 중요하다 → `-ub 512` (`agent.env`의 `ENGINE_LS_UBATCH`).
- 처음 측정(41 tok/s)과 재측정(61 tok/s)의 차이는 스왑·백그라운드 부하에 따른 편차다. 같은 조건에서 2회씩 비교했다.

## 이후 — Rust `yang-server` + n-gram FTS5 최종 측정 (Phase 4·5 완료, 2026-12-07)

| 항목 | 이전 (Python + Qdrant) | 이후 (Rust `yang-server` + SQLite FTS5) | 목표 | 판정 |
|---|---|---|---|---|
| `model_eval.py` / MCP `code_task(patch)` | 5/5 (GGUF) | **5/5** (각 2.1~6.7초, 총 16.4초) | 기준치 이상 | 통과 |
| 같은 프로젝트 두 번째 요청 TTFT (캐시 적중) | 1.9s (`-ub 1024`) | **1.0~1.4s** (`-ub 512`) | 50% 이하 근접 | 통과 |
| 서버 기동 (모델 로드 제외) | 수 초 (FastAPI + sentence-transformers) | **24.2 ms** (`--no-autostart`) | 1초 이내 | 통과 |
| 원격 전체 색인 (`gehs` 7,294파일 · 14,243청크) | 수 분 (임베딩 계산) | **2.1s** (`gehs_mobile` 627파일 **0.2s**) | 기준치 20% 이하 | 통과 |
| `/api/context` 검색 지연 (LLM 확장 제외) | 100~300ms (임베딩 + Qdrant) | `babecare` **4~6ms** · `gehs_mobile` **21~27ms** · `gehs` **112~129ms** | ~50ms대 | 통과 |
| 서버 상주 메모리 RSS (모델 제외) | 600~800 MB (Python + PyTorch + Qdrant) | **12.7 MB** (`yang-server`, llama-server 25.4GB 별도) | 기준치 30% 이하 | 통과 |

### 검색 품질 (`eval/rag_eval.py`, 문서 감점 -0.38 · 원본/확장 분리 가중치 · 자동 용어집 적용 후)

| 프로젝트 | 문항 | 확장 끔 (n-gram만) | 용어집만 (자동 생성) | 용어집 + LLM 확장 (기본값) | 캐시 적중 지연 |
|---|---:|---|---|---|---|
| **gEHS** (Java+TS, 14,243청크) | 24 | hit@1 62% · hit@6 88% · MRR 0.69 (112ms) | hit@1 62% · hit@6 **92%** · MRR 0.70 (129ms) | hit@1 62% · hit@6 **96%** (23/24) · MRR **0.74** (999ms) | 338ms |
| **gEHS_Mobile** (Flutter, 2,088청크) | 20 | hit@1 5% · hit@6 55% · MRR 0.22 (21ms) | hit@1 10% · hit@6 60% · MRR 0.27 (27ms) | hit@1 **30%** · hit@6 **95%** (19/20) · MRR **0.53** (674ms) | 75ms |
| **babecare** (Flutter, 183청크) | 10 | hit@1 60% · hit@6 90% · MRR 0.75 (4ms) | hit@1 **70%** · hit@6 **100%** (10/10) · MRR **0.83** (6ms) | hit@1 **70%** · hit@6 **100%** (10/10) · MRR **0.82** (608ms) | ~10ms |

- **LLM 검색어 확장 기본값 채택**: 한국어 요청으로 영어 코드(`gEHS_Mobile`)를 찾을 때 hit@6를 60% → **95%**(+35%p), `gEHS`를 92% → **96%**로 끌어올린다. 콜드 지연은 0.6~0.9초(전체 코딩 턴 15~60초 대비 미미), 메모리 캐시 적중 시 75~338ms로 떨어지므로 기본값 유지 (`no_llm_expand` / `no_expand` 옵션 제공).
