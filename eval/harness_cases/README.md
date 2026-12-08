# 하네스 합격 케이스 (docs/REFACTOR-PLAN.md 9-8)

실제로 있었던 사고를 하네스 파이프라인(① 찾기 ② 수정 ③ 검증 ④ 완료)의 순수 로직에 그대로 넣어 보는 시나리오다.
VS Code(`vscode-extension/src/test/harness.test.ts`)와 IntelliJ 플러그인이 같은 파일을 읽어 돌리고, 모두 통과해야 한다.

| 필드 | 뜻 |
|---|---|
| `request` · `changeRequest` · `currentFile` · `rules` | `HarnessTurn` 생성 인자 |
| `files` | 디스크에 이미 있는 파일 (작업 폴더 기준) |
| `ops` | 차례대로 실행할 동작 |

동작(`op`):

- `before` — 도구 실행 전 결정. `expect.action` = `run`·`block`·`ask`, 선택: `ruleId`, `kind`(ask), `contains`(메시지 일부)
- `after` — 도구 실행 결과. `ok`, `existed`(경로별로 실행 전에 있었는지)
- `locate` — ① 대상 화면 결정. `hits`(화면 글자 → 파일)로 후보를 만들고 `expect` = `lock`·`confirm`·`ask`·`none`. `allow: true` 면 확정된 파일을 범위에 넣는다
- `impact` — 바뀐 정의의 사용처 (`usages`: 파일 → 이름들)
- `write` — 저장 확인 (`disk: null` = 파일 없음)
- `baseline` · `result` — 검사 기준선 · 결과 (`id`, `label`, `problems`)
- `forgetQueries` — 대화 압축으로 예전 조회 결과가 사라짐
- `finish` — ④ 완료 결정. `expect.kind` = `feedback`·`review`·`done`, 선택: `contains`·`notContains`·`remaining`(남은 개수)
- `review` — 규칙 검토 결과 (`violations`)
