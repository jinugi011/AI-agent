# 하네스 공유 명세 (docs/REFACTOR-PLAN.md 9장)

VS Code(`vscode-extension/src/harness/`)와 IntelliJ(`intellij-plugin/.../harness/`)가 **같은 파일을 읽어 같은 규칙으로** 동작하게 하는 명세다.
빌드할 때 각 플러그인 안으로 복사된다 (VS Code: `harness-spec/`, IntelliJ: 리소스 `/harness-spec/`).

| 파일 | 내용 |
|---|---|
| `profiles.json` | 검증 단계(③)의 프로젝트 검사: 어떤 파일을 바꾸면 어느 폴더에서 어떤 명령을 돌리고, 출력을 어떻게 해석하는지 |
| `messages.ko.json` | 하네스가 모델·사용자에게 보내는 모든 문구 (`{이름}` 자리 채우기) |
| `fixtures/*.json` | 두 플러그인의 테스트가 함께 쓰는 입력 → 기대 결과 |
| `../../eval/harness_cases/*.json` | 실제 사고를 재현한 시나리오 (9-8). 두 플러그인 테스트가 같은 시나리오를 돌린다 |

## glob (규칙 `protect_path`·`require_check`)

경로는 작업 폴더 기준 상대 경로, `/` 구분 (`\` 는 `/` 로 바꿈, 앞의 `./` 는 무시). 대소문자 구분 안 함.

- `**/` = 0개 이상의 폴더, `**` = `/` 를 포함한 아무 글자
- `*` = `/` 를 뺀 아무 글자, `?` = `/` 를 뺀 한 글자
- 그 밖의 글자는 그대로 비교 (`{a,b}` 같은 묶음은 지원하지 않음)

## profiles.json

- 바꾼 파일의 확장자가 `exts` 에 있고 `exclude` 정규식에 걸리지 않으면 그 프로필 후보가 된다.
- 검사 폴더 찾기 (파일의 폴더에서 작업 폴더 루트까지 올라가며):
  1. 같은 `group` 의 프로필 중 `markers`(래퍼: gradlew·mvnw) 가 있는 **가장 바깥** 폴더 → 그 프로필
  2. 없으면 `nearest` 표시 파일이 있는 **가장 가까운** 폴더 → 그 표시 파일의 프로필 (같은 폴더면 profiles 순서가 앞선 것)
  3. 없고 `rootFallback` 이면 루트 (`.`)
  4. 그래도 없으면 검사하지 않는다
- 같은 (프로필, 폴더) 는 한 번만 돌리고, `files` 에 그 폴더로 묶인 바꾼 파일을 모은다.
- `command` 의 특수 값 (플러그인이 운영체제에 맞게 풀이):
  - `@tsc`: `<폴더 또는 위로>/node_modules/.bin/tsc` → 없으면 PATH 의 `tsc`
  - `@dart-analyze`: pubspec.yaml 에 `flutter:` 가 있으면 `flutter analyze --no-pub --no-fatal-infos --no-fatal-warnings`, 아니면 `dart analyze --fatal-infos=false --fatal-warnings=false`
  - `@gradle`: 폴더의 `gradlew`(Windows `gradlew.bat`) → 없으면 PATH 의 `gradle`
  - `@maven`: 폴더의 `mvnw`(Windows `mvnw.cmd`) → 없으면 PATH 의 `mvn`
  - `@python`: `python3` → `python`
  - `{files}`: 그 폴더 기준 바꾼 파일 경로들
- 실행할 도구가 없으면 그 검사는 "건너뜀"으로 기록하고 실패로 세지 않는다.

## parsers

정규식은 줄 단위(`m` 플래그)로 출력 전체에 적용한다. `multiline: true` 인 것은 여러 줄에 걸쳐 일치시킨다.
`file`·`line`·`msg` 는 캡처 그룹 번호. `extra` 가 있으면 일치한 줄 다음 4줄 중 (javac: 코드 · ^ · symbol · location) 그 정규식에 맞는 줄을 ` · ` 로 이어 메시지 끝에 `(…)` 로 붙인다.

파일 경로 정리: `file://` 제거 → `\` 를 `/` 로 → 작업 폴더 절대 경로로 시작하면 그 부분을 떼고 → 상대 경로면 검사 폴더(`dir`, `.` 제외)를 앞에 붙이고 → 앞의 `./` 제거.
같은 (파일, 줄, 메시지 앞 60자) 는 한 번만 센다.

## 새 오류 판정 (검증 단계)

- 검사마다 **첫 수정 직전에 기준선**을 잰다. 수정 뒤 결과에서 기준선에 없던 것만 "새 오류"다.
- 비교 키는 `파일 + 메시지` (줄 번호는 수정으로 밀리므로 쓰지 않음). 같은 키가 기준선보다 많아지면 늘어난 만큼 새 오류다.

## 규칙 강제 (② 수정 단계)

- `forbid_command`: RUN 명령 전체에 정규식을 대소문자 구분 없이 적용 (따옴표 안도 포함 — `bash -c '…'` 우회 방지).
  내장 규칙 `builtin-git-clean`: `\bgit\s+clean\b` (2026-12-05 병행 작업 삭제 사고).
- `protect_path`: EDIT·FILE·DELETE·MOVE 대상이 glob 에 맞으면 사용자 승인. 승인은 그 요청 안에서만 유효.
- `require_check`: 검증 단계에서 바뀐 파일 중 glob 에 맞는 것이 있으면 작업 폴더 루트에서 `command` 를 셸로 실행, 종료 코드 0 이 아니면 실패 (기준선이 실패였다면 출력이 같을 때는 새 실패로 보지 않음).
