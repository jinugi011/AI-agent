/** 막힘 대응 (순수 로직 · IntelliJ Recovery.kt 와 같은 규칙).
 *  도구 실패를 '작업(라벨) + 오류 서명'으로 기록해서
 *   - 같은 실패 2번째: 원인 파악 → 대안 2~3개 → 안 해 본 방법 하나 → 수정 → 같은 확인 다시
 *   - 3번째: 오류 문구를 WEB 검색 / 공식 문서 확인 후 다른 방법
 *   - 4번째 이상: 같은 방법 반복 금지 — 시도한 것·남은 원인·사용자가 할 일을 보고하고 멈춤
 *  끝내기 전에는 '해결 안 된 실패'(마지막 시도가 실패인 작업)를 알려 준다. */

export interface Attempt { label: string; sig: string; error: string; step: number; ok: boolean }

/** 도구 결과가 실패인지 → 대표 오류 줄 (성공이면 null) */
export function failureLine(kind: string, result: string): string | null {
  const head = result.split('\n').slice(0, 3).join('\n');
  const failed =
    (kind === 'run' && /exit code (?!0\b)-?\d+|시간 제한 .*초과|— 종료됨\]/.test(head)) ||
    (kind === 'test' && /✗ 실패|찾지 못했습니다|15분 안에/.test(head)) ||
    (kind === 'edit' && /실패 \(파일은 그대로\)|실패:/.test(head)) ||
    (kind === 'write' && /실패:/.test(head)) ||
    (kind === 'check' && /오류 [1-9]\d*개/.test(head)) ||
    (kind === 'play' && /오류 [1-9]|앱이 시작되지 않았습니다|실행할 기기가 없습니다/.test(result)) ||
    (kind === 'build' && /컴파일 오류 [1-9]/.test(head)) ||
    (kind === 'deps' && /exit code (?!0\b)-?\d+/.test(head));
  if (!failed) return null;
  const lines = result.split('\n').map((l) => l.trim()).filter(Boolean);
  const pick = lines.find((l) => /error|오류|failed|failure|exception|not found|cannot|can't|unable|denied|실패|없습니다|일치하지|Expected|Because|FAILED/i.test(l) && !/^\[(RUN|TEST|EDIT|FILE|CHECK|PLAY)\b/.test(l))
    ?? lines[1] ?? lines[0] ?? '';
  return pick.slice(0, 240);
}

/** 오류 서명: 숫자·경로·따옴표 안 값·시간을 지워서 '같은 실패'를 알아본다 */
export function errorSignature(error: string): string {
  return error.toLowerCase()
    .replace(/(['"`])[^'"`]{1,80}\1/g, 'Q')
    .replace(/[\w.-]*[\\/][\w./\\-]+/g, 'P')
    .replace(/0x[0-9a-f]+|\d+(\.\d+)?/g, 'N')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

/** 작업 라벨: 같은 일을 다시 시도한 것인지 판단 (명령은 앞 80자 · 테스트·수정은 대상) */
export function attemptLabel(kind: string, target: string): string {
  const t = target.replace(/\s+/g, ' ').trim().slice(0, 80);
  return `${kind.toUpperCase()} ${t}`.trim();
}

/** 실패 종류별로 시도해 볼 만한 다른 방법 */
export function strategyHints(label: string, error: string): string[] {
  const e = `${label}\n${error}`.toLowerCase();
  const out: string[] = [];
  if (/version solving|depends on|incompatible|requires sdk|eresolve|could not resolve dependencies/.test(e))
    out.push('버전 제약을 풀기: 버전 없이 `flutter pub add 이름`/`npm install 이름` · 충돌 패키지의 호환 버전을 WEB 으로 확인 · `flutter pub outdated`');
  if (/build|compile|gradle|xcode|analyze|빌드|컴파일/.test(e))
    out.push('오류가 난 첫 파일:줄을 READ 해 실제 원인 확인 (마지막 줄이 아니라 첫 오류가 원인인 경우가 많다)');
  if (/build|gradle|xcode|pod|빌드/.test(e))
    out.push('캐시·생성물 정리 후 다시: `flutter clean && flutter pub get` · `cd ios && pod install --repo-update` · `./gradlew clean`');
  if (/\.g\.dart|part of|build_runner|generated|undefined name '_\$/.test(e))
    out.push('생성 코드 다시 만들기: `dart run build_runner build --delete-conflicting-outputs`');
  if (/test|expected|actual|테스트/.test(e))
    out.push('실패한 테스트 하나만 실행해 범위를 좁히기 (TEST 파일경로) · 기대값과 실제값의 차이가 어디서 생기는지 코드 흐름을 READ');
  if (/일치하지|원문|search|edit/.test(e))
    out.push('그 구간을 READ 파일:시작-끝 으로 다시 읽고, 보이는 원문 그대로 짧은 SEARCH 로 EDIT');
  if (/not found|not recognized|no such file|찾지 못/.test(e))
    out.push('[개발 환경]에서 도구 설치 여부·이름 확인 (python↔python3, gradle↔./gradlew 등) · 경로는 FIND 로 확인');
  if (/timeout|시간 제한|timed out|종료됨/.test(e))
    out.push('범위를 줄여 실행 (파일 하나·테스트 하나) · 서버처럼 끝나지 않는 명령인지 확인');
  if (/permission|eacces|denied|권한/.test(e))
    out.push('프로젝트 안에서 하는 방법으로 바꾸기 · 관리자 권한이 꼭 필요하면 사용자에게 직접 실행을 부탁');
  if (/network|host lookup|enotfound|etimedout|socket/.test(e))
    out.push('네트워크 문제는 코드로 우회하지 말고 사용자에게 연결 상태 확인을 요청');
  out.push('오류 문구 핵심 부분을 WEB 으로 검색해 같은 문제의 해결법 확인');
  return [...new Set(out)].slice(0, 4);
}

export class RecoveryLedger {
  readonly attempts: Attempt[] = [];

  /** 결과 기록 → 같은 실패가 반복되면 대응 지시문 (없으면 '') */
  observe(kind: string, target: string, result: string, step: number): string {
    const label = attemptLabel(kind, target);
    const err = failureLine(kind, result);
    if (err === null) {
      if (this.attempts.some((a) => a.label === label)) this.attempts.push({ label, sig: '', error: '', step, ok: true });
      return '';
    }
    const sig = errorSignature(err);
    this.attempts.push({ label, sig, error: err, step, ok: false });
    const sameSig = this.attempts.filter((a) => !a.ok && a.sig === sig).length;
    const sameLabelFails = this.trailingFails(label);
    const n = Math.max(sameSig, sameLabelFails);
    if (n < 2) return '';
    return this.prompt(label, err, n);
  }

  /** 이 작업의 마지막 성공 이후 연속 실패 수 */
  private trailingFails(label: string): number {
    let n = 0;
    for (const a of [...this.attempts].reverse()) {
      if (a.label !== label) continue;
      if (a.ok) break;
      n++;
    }
    return n;
  }

  private tried(label: string, sig: string): string[] {
    return this.attempts.filter((a) => !a.ok && (a.label === label || a.sig === sig))
      .map((a) => `- 단계 ${a.step}: ${a.label} → ${a.error.slice(0, 140)}`).slice(-6);
  }

  prompt(label: string, error: string, n: number): string {
    const tried = this.tried(label, errorSignature(error));
    const hints = strategyHints(label, error).map((h) => `  · ${h}`).join('\n');
    if (n >= 4) {
      return `[막힘 — 같은 실패 ${n}번째: 멈추고 보고] ${label}\n지금까지 시도:\n${tried.join('\n')}\n` +
        '같은 방법을 다시 시도하지 마세요. 사용자에게 1) 무엇을 시도했는지 2) 남은 원인(추정 근거 포함) 3) 사용자가 해야 할 일(설치·권한·결정)을 짧게 정리해 보고하고 끝내세요.';
    }
    const step3 = n >= 3
      ? '3. 이번에는 반드시 오류 문구의 핵심을 WEB 으로 검색하거나(FETCH 로 공식 문서), 관련 설정 파일(pubspec.yaml·build.gradle·Podfile 등)을 READ 해서 근거를 찾은 뒤 진행\n'
      : '3. 아래 후보 중 위 목록에 없는 방법 하나를 골라 실행\n';
    return `[막힘 대응 — 같은 실패 ${n}번째] ${label}\n오류: ${error}\n지금까지 시도:\n${tried.join('\n')}\n` +
      '같은 명령·같은 수정을 그대로 반복하지 마세요. 다음 순서로:\n' +
      '1. 원인 파악: 오류 출력 전체에서 첫 번째 오류를 찾아 근본 원인을 한 줄로 쓰기 (추측이면 READ/GREP 로 확인)\n' +
      '2. 해결 방법 후보 2~3개를 한 줄씩 쓰기\n' + step3 +
      '4. 수정한 뒤 처음 실패한 확인(빌드·테스트·명령)을 다시 실행해 해결됐는지 확인\n' +
      `시도해 볼 만한 방법:\n${hints}`;
  }

  /** 마지막 시도가 실패로 끝난 작업들 (끝내기 전 확인용) */
  unresolved(): Attempt[] {
    const last = new Map<string, Attempt>();
    for (const a of this.attempts) last.set(a.label, a);
    return [...last.values()].filter((a) => !a.ok);
  }
}

/**
 * 한 응답 안의 반복 감지 (모델이 같은 문장·같은 몇 줄을 계속 되풀이하는 퇴화 루프).
 * 끝부분에서 문장 1~6개 묶음이 연달아 times 번 이상 반복되면 첫 번째 묶음이 끝나는 위치를, 아니면 -1.
 * 열린 FILE/EDIT 블록 안(코드)은 검사하지 않는다.
 */
export function findRepetition(text: string, minChars = 30, times = 3): number {
  const o = Math.max(text.lastIndexOf('<<<FILE'), text.lastIndexOf('<<<EDIT'));
  if (o >= 0 && !/^(FILE|EDIT)>>>/m.test(text.slice(o))) return -1;
  const units: { s: string; end: number }[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const boundary = ch === '\n' || ('.!?。'.includes(ch) && (i + 1 < text.length && /\s/.test(text[i + 1])));
    if (!boundary) continue;
    const s = text.slice(start, i + 1).replace(/\s+/g, ' ').trim();
    if (s) units.push({ s, end: i + 1 });
    start = i + 1;
  }
  for (let k = 1; k <= 6; k++) {
    if (units.length < k * times) break;
    const block = units.slice(-k).map((u) => u.s);
    if (block.join(' ').length < minChars) continue;
    const same = (r: number) => units.slice(units.length - (r + 1) * k, units.length - r * k).every((u, j) => u.s === block[j]);
    let r = 1;
    while ((r + 1) * k <= units.length && same(r)) r++;
    if (r >= times) return units[units.length - r * k + k - 1].end;
  }
  return -1;
}
