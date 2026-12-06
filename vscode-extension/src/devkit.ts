/** 개발 도구 규칙 (순수 로직 · IntelliJ DevKit.kt 와 같은 규칙):
 *  - 테스트 실행 계획(TEST 도구) · 결과 해석(flutter --reporter json · pytest · jest/vitest · gradle · maven)
 *  - 바꾼 파일 → 관련 테스트 파일
 *  - 의존성 후속 작업: pubspec.yaml 수정 → flutter pub get · build_runner 코드 생성
 *  - 설치 실패 원인 안내 · 명령별 시간 제한 · 테스트 기준(골든·스냅샷) 갱신 감지 · 프로젝트 안 의존성 복원 명령 */

export type TestKind = 'flutter' | 'dart' | 'vitest' | 'jest' | 'npm' | 'pytest' | 'gradle' | 'maven' | 'go' | 'cargo';
export interface TestPlan { kind: TestKind; dir: string; cmd: string; args: string[]; files: string[]; label: string }
export interface TestFailure { name: string; file: string; line: number; message: string }
export interface TestSummary { passed: number; failed: TestFailure[]; skipped: number; ok: boolean; parsed: boolean }

const posixDir = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const join = (a: string, b: string) => (a && a !== '.' ? `${a}/${b}` : b);
const rel = (dir: string, f: string) => (dir && dir !== '.' && f.startsWith(dir + '/') ? f.slice(dir.length + 1) : f);

/** 테스트 대상 경로가 작업 폴더 안의 평범한 상대 경로인지 (모델이 준 인자를 그대로 명령 인자로 넘기므로) */
export function safeRelPath(p: string): boolean {
  return !!p && !/^([a-zA-Z]:)?[\\/]/.test(p) && !p.split(/[\\/]/).includes('..') && !/^-/.test(p) && /^[\w./@가-힣 -]+$/.test(p);
}

function nearest(f: string, names: string[], exists: (rel: string) => boolean): string | null {
  for (let d = exists(f) && !/\.[\w]+$/.test(f) ? f : posixDir(f); ; d = posixDir(d)) {
    if (names.some((n) => exists(join(d, n)))) return d || '.';
    if (!d) return null;
  }
}

/** TEST 도구: 대상(없으면 프로젝트 전체) → 실행할 테스트 명령들 (가장 가까운 프로젝트 파일 기준) */
export function testPlans(targets: string[], exists: (rel: string) => boolean, read: (rel: string) => string | null, win = false): TestPlan[] {
  const list = targets.length ? targets : [''];
  const plans = new Map<string, TestPlan>();
  const add = (kind: TestKind, dir: string, cmd: string, args: string[], file: string) => {
    const key = `${kind}:${dir}`;
    const p = plans.get(key) ?? { kind, dir, cmd, args, files: [], label: '' };
    if (file) p.files.push(rel(dir, file));
    plans.set(key, p);
  };
  for (const t of list) {
    const f = t.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
    const ext = /\.(\w+)$/.exec(f)?.[1]?.toLowerCase() ?? '';
    const pub = nearest(f || '.', ['pubspec.yaml'], exists);
    const pkg = nearest(f || '.', ['package.json'], exists);
    const py = nearest(f || '.', ['pyproject.toml', 'pytest.ini', 'setup.cfg', 'setup.py', 'requirements.txt'], exists);
    const gradle = nearest(f || '.', ['gradlew', 'build.gradle', 'build.gradle.kts'], exists);
    const mvn = nearest(f || '.', ['pom.xml'], exists);
    if (pub && (ext === 'dart' || !ext)) {
      const flutter = /\bflutter\s*:/.test(read(join(pub, 'pubspec.yaml')) ?? '');
      add(flutter ? 'flutter' : 'dart', pub, flutter ? 'flutter' : 'dart', ['test', '--reporter', 'json'], f);
    } else if (pkg && (/^(m?[jt]sx?|cjs|vue|svelte)$/.test(ext) || !ext)) {
      const pj = read(join(pkg, 'package.json')) ?? '';
      const bin = (n: string) => join(pkg, `node_modules/.bin/${n}${win ? '.cmd' : ''}`);
      if (/"vitest"/.test(pj) && exists(bin('vitest'))) add('vitest', pkg, bin('vitest'), ['run'], f);
      else if (/"jest"/.test(pj) && exists(bin('jest'))) add('jest', pkg, bin('jest'), ['--ci'], f);
      else if (/"test"\s*:/.test(pj)) add('npm', pkg, 'npm', ['test', '--'], f);
    } else if (py && (ext === 'py' || !ext) && !pub && !pkg) {
      add('pytest', py, win ? 'python' : 'python3', ['-m', 'pytest', '-q', '-rf'], f);
    } else if ((gradle || mvn) && (/^(java|kt)$/.test(ext) || !ext)) {
      const cls = /([A-Z]\w+)\.(java|kt)$/.exec(f)?.[1];
      if (gradle) add('gradle', gradle, exists(join(gradle, 'gradlew')) ? `./gradlew${win ? '.bat' : ''}` : 'gradle', ['test', '--console=plain'], '');
      else add('maven', mvn!, exists(join(mvn!, 'mvnw')) ? `./mvnw${win ? '.cmd' : ''}` : 'mvn', ['-B', 'test'], '');
      const p = plans.get(gradle ? `gradle:${gradle}` : `maven:${mvn}`)!;
      if (cls) p.args.push(...(gradle ? ['--tests', `*${cls}`] : [`-Dtest=${cls}`]));
    } else if (exists('go.mod') && (ext === 'go' || !ext)) {
      add('go', '.', 'go', ['test'], '');
      const p = plans.get('go:.')!;
      const pkgDir = ext === 'go' ? `./${posixDir(f) || '.'}` : './...';
      if (!p.args.includes(pkgDir)) p.args.push(pkgDir);
    } else if (exists('Cargo.toml') && (ext === 'rs' || !ext)) {
      add('cargo', '.', 'cargo', ['test'], '');
    }
  }
  for (const p of plans.values()) {
    if (['flutter', 'dart', 'vitest', 'jest', 'npm', 'pytest'].includes(p.kind)) p.args.push(...new Set(p.files.filter((x) => x && x !== '.')));
    const shown = p.cmd.replace(/^.*node_modules\/\.bin\//, '');
    p.label = `${shown} ${p.args.join(' ')}`.trim() + (p.dir && p.dir !== '.' ? ` (${p.dir})` : '');
  }
  return [...plans.values()];
}

/** 바꾼 파일 → 관련 테스트 파일 (있는 것만, 최대 8개). 테스트 파일 자체를 고쳤으면 그 파일. */
export function relatedTests(changed: string[], exists: (rel: string) => boolean): string[] {
  const out: string[] = [];
  const push = (f: string) => { if (!out.includes(f) && exists(f)) out.push(f); };
  for (const raw of changed) {
    const f = raw.replace(/\\/g, '/');
    const dir = posixDir(f);
    const base = f.split('/').pop()!;
    const stem = base.replace(/\.[^.]+$/, '');
    const ext = /\.(\w+)$/.exec(base)?.[1] ?? '';
    if (/(_test\.dart|\.(test|spec)\.[cm]?[jt]sx?|(^|\/)test_[^/]+\.py|_test\.py|_test\.go|Tests?\.(java|kt))$/.test(f)) { push(f); continue; }
    if (ext === 'dart') {
      const m = /^(.*?)(?:^|\/)lib\/(.+)\.dart$/.exec(f);
      if (m) {
        const pkgRoot = m[1];
        push(join(pkgRoot, `test/${m[2]}_test.dart`));
        push(join(pkgRoot, `test/${stem}_test.dart`));
        const tail = m[2].split('/');
        if (tail.length > 1) push(join(pkgRoot, `test/${tail.slice(1).join('/')}_test.dart`));
      }
    } else if (/^(m?[jt]sx?|cjs|vue)$/.test(ext)) {
      for (const e of ['ts', 'tsx', 'js', 'jsx']) {
        push(join(dir, `${stem}.test.${e}`));
        push(join(dir, `${stem}.spec.${e}`));
        push(join(dir, `__tests__/${stem}.test.${e}`));
      }
    } else if (ext === 'py') {
      push(join(dir, `test_${stem}.py`));
      push(`tests/test_${stem}.py`);
      push(join(dir.replace(/^(src|app)(\/|$)/, 'tests$2'), `test_${stem}.py`));
    } else if (ext === 'java' || ext === 'kt') {
      const t = f.replace('/src/main/', '/src/test/').replace(/^src\/main\//, 'src/test/');
      push(t.replace(/\.(java|kt)$/, `Test.${ext}`));
      push(t.replace(/\.(java|kt)$/, `Tests.${ext}`));
    } else if (ext === 'go') {
      push(f.replace(/\.go$/, '_test.go'));
    }
  }
  return out.slice(0, 8);
}

const shortErr = (s: string, n = 900) => {
  const lines = s.split('\n').filter((l) => l.trim() && !/^#\d+\s+.*\((package:(flutter|test_api|matcher|stack_trace)\/|dart:)/.test(l.trim()) && !/^package:(flutter|test_api|matcher|stack_trace)\//.test(l.trim()));
  const t = lines.join('\n');
  return t.length > n ? t.slice(0, n) + ' …' : t;
};

function relFromUrl(url: string, rootAbs: string): string {
  let f = decodeURIComponent(String(url || '').replace(/^file:\/\//, '')).replace(/\\/g, '/');
  if (/^\/[a-zA-Z]:\//.test(f)) f = f.slice(1);
  const r = rootAbs.replace(/\\/g, '/').replace(/\/$/, '');
  if (r && f.toLowerCase().startsWith(r.toLowerCase() + '/')) f = f.slice(r.length + 1);
  return f;
}

/** flutter/dart test --reporter json 출력 해석 */
export function parseDartJson(output: string, rootAbs = ''): TestSummary {
  const tests = new Map<number, { name: string; url: string; line: number; hidden: boolean }>();
  const suites = new Map<number, string>();
  const errors = new Map<number, string[]>();
  const sum: TestSummary = { passed: 0, failed: [], skipped: 0, ok: false, parsed: false };
  let doneSeen = false;
  for (const raw of output.split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    sum.parsed = true;
    if (e.type === 'suite') suites.set(e.suite.id, e.suite.path ?? '');
    else if (e.type === 'testStart') {
      const t = e.test;
      tests.set(t.id, { name: t.name, url: t.root_url ?? t.url ?? suites.get(t.suiteID) ?? '', line: t.root_line ?? t.line ?? 0, hidden: !!t.metadata?.skip || false });
    } else if (e.type === 'error') {
      const arr = errors.get(e.testID) ?? [];
      arr.push(`${e.error ?? ''}\n${e.stackTrace ?? ''}`);
      errors.set(e.testID, arr);
    } else if (e.type === 'testDone') {
      const t = tests.get(e.testID);
      if (e.skipped) { sum.skipped++; continue; }
      if (e.result === 'success') { if (!e.hidden) sum.passed++; continue; }
      const msg = shortErr((errors.get(e.testID) ?? []).join('\n'));
      const name = t?.name ?? `test ${e.testID}`;
      // 'loading x_test.dart' 실패 = 테스트 파일 컴파일 오류
      const loadFile = /^loading (.+)$/.exec(name)?.[1];
      sum.failed.push({ name: loadFile ? `테스트 파일을 불러오지 못함 (컴파일 오류)` : name, file: relFromUrl(loadFile ?? t?.url ?? '', rootAbs), line: loadFile ? 0 : t?.line ?? 0, message: msg });
    } else if (e.type === 'done') {
      doneSeen = true;
      sum.ok = !!e.success;
    }
  }
  if (!doneSeen) sum.ok = sum.parsed && sum.failed.length === 0 && sum.passed > 0;
  return sum;
}

/** 다른 테스트 도구의 텍스트 출력 해석 (실패 이름·위치·메시지 · 통과 수) */
export function parseTestText(kind: TestKind, output: string, exitCode: number | null): TestSummary {
  const sum: TestSummary = { passed: 0, failed: [], skipped: 0, ok: exitCode === 0, parsed: false };
  const num = (re: RegExp) => { const m = re.exec(output); return m ? Number(m[1]) : 0; };
  const lines = output.split(/\r?\n/);
  if (kind === 'pytest') {
    sum.passed = num(/(\d+) passed/);
    sum.skipped = num(/(\d+) skipped/);
    for (const m of output.matchAll(/^FAILED (\S+?)::(\S+)(?: - (.*))?$/gm)) sum.failed.push({ name: m[2], file: m[1], line: 0, message: (m[3] ?? '').slice(0, 400) });
    for (const m of output.matchAll(/^(\S+\.py):(\d+): (\w*Error|\w*Exception|AssertionError)/gm)) {
      const f = sum.failed.find((x) => x.file === m[1] && !x.line);
      if (f) f.line = +m[2];
    }
    if (!sum.failed.length && /(\d+) error/.test(output) && exitCode) sum.failed.push({ name: '수집 오류 (import·문법)', file: /^ERROR (\S+)/m.exec(output)?.[1] ?? '', line: 0, message: lines.filter((l) => /^E\s/.test(l)).slice(0, 6).join('\n') });
  } else if (kind === 'jest' || kind === 'vitest' || kind === 'npm') {
    sum.passed = num(/Tests?:?\s+(?:\d+ failed[,|]\s*)?(\d+) passed/i);
    sum.skipped = num(/(\d+) skipped/);
    let file = '';
    for (let i = 0; i < lines.length; i++) {
      const fm = /^\s*(?:FAIL|❯|×)\s+(\S+\.(?:test|spec)\.[cm]?[jt]sx?)/.exec(lines[i]);
      if (fm) file = fm[1];
      const m = /^\s*●\s+(.+?)\s*$/.exec(lines[i]) ?? /^\s*(?:✕|×)\s+(.+?)(?:\s+\d+ms)?$/.exec(lines[i]);
      if (m && !/›\s*$/.test(m[1])) {
        const body = lines.slice(i + 1, i + 14).filter((l) => l.trim()).join('\n');
        const at = /\(?([\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?):(\d+):\d+\)?/.exec(body);
        if (!sum.failed.some((x) => x.name === m[1].trim())) sum.failed.push({ name: m[1].trim(), file: at?.[1] ?? file, line: at ? +at[2] : 0, message: body.slice(0, 500) });
      }
    }
  } else if (kind === 'gradle') {
    sum.passed = Math.max(0, num(/(\d+) tests? completed/) - num(/(\d+) failed/));
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\S+) > (.+) FAILED$/.exec(lines[i].trim());
      if (m) sum.failed.push({ name: `${m[1]} > ${m[2]}`, file: m[1], line: 0, message: lines.slice(i + 1, i + 4).map((l) => l.trim()).filter(Boolean).join('\n').slice(0, 400) });
    }
  } else if (kind === 'maven') {
    const runs = [...output.matchAll(/Tests run: (\d+), Failures: (\d+), Errors: (\d+), Skipped: (\d+)/g)].pop();
    if (runs) { sum.passed = +runs[1] - +runs[2] - +runs[3] - +runs[4]; sum.skipped = +runs[4]; }
    for (const m of output.matchAll(/^\[ERROR\]\s+(\S+?)[.:](\w+)(?::(\d+))?\s+(.+)$/gm)) {
      if (/Tests run|Failures:|BUILD|Failed to execute/.test(m[0])) continue;
      sum.failed.push({ name: `${m[1]}.${m[2]}`, file: m[1], line: m[3] ? +m[3] : 0, message: m[4].slice(0, 400) });
    }
  } else if (kind === 'go') {
    sum.passed = (output.match(/^--- PASS/gm) ?? []).length;
    for (const m of output.matchAll(/^--- FAIL: (\S+)[\s\S]*?\n\s+(\S+_test\.go):(\d+): (.+)/gm)) sum.failed.push({ name: m[1], file: m[2], line: +m[3], message: m[4] });
  } else if (kind === 'cargo') {
    sum.passed = num(/(\d+) passed/);
    for (const m of output.matchAll(/^---- (\S+) stdout ----\n([\s\S]*?)(?=\n----|\nfailures:)/gm)) sum.failed.push({ name: m[1], file: /at (\S+\.rs):(\d+)/.exec(m[2])?.[1] ?? '', line: Number(/at \S+\.rs:(\d+)/.exec(m[2])?.[1] ?? 0), message: m[2].trim().slice(0, 400) });
  }
  sum.parsed = sum.passed > 0 || sum.failed.length > 0;
  if (exitCode !== 0 && !sum.failed.length) sum.ok = false;
  return sum;
}

/** 테스트 결과 → 모델에게 줄 요약 */
export function formatTestSummary(label: string, s: TestSummary, tail: string): string {
  const head = `[TEST ${label}] ${s.ok ? '✓ 통과' : '✗ 실패'} — 통과 ${s.passed} · 실패 ${s.failed.length}${s.skipped ? ` · 건너뜀 ${s.skipped}` : ''}`;
  if (s.ok && s.failed.length === 0) return head;
  const body = s.failed.slice(0, 10).map((f, i) =>
    `${i + 1}) ${f.name}${f.file ? `  (${f.file}${f.line ? ':' + f.line : ''})` : ''}\n${f.message.split('\n').map((l) => '   ' + l).join('\n')}`);
  if (s.failed.length > 10) body.push(`…실패 ${s.failed.length - 10}개 더`);
  const out = [head, ...body];
  if (!s.failed.length) out.push(`(실패 위치를 해석하지 못함 — 마지막 출력)\n${tail}`);
  out.push('→ 실패 원인이 테스트 대상 코드면 코드를 고치세요. 요구사항이 바뀐 게 아니라면 테스트를 지우거나 기대값을 바꿔서 통과시키지 마세요.');
  return out.join('\n');
}

// ---- 의존성 후속 작업 ------------------------------------------------------------------------

export interface DepsAction { kind: 'pub-get' | 'codegen'; dir: string; cmd: string; args: string[]; why: string }

/** 이번 단계에서 바뀐 파일 → 이어서 해야 할 의존성 작업 (pubspec.yaml → pub get · 코드 생성 대상 → build_runner) */
export function depsFollowUp(changed: string[], exists: (rel: string) => boolean, read: (rel: string) => string | null): DepsAction[] {
  const out: DepsAction[] = [];
  const pubDirs = new Set<string>();
  for (const f of changed) {
    const n = f.replace(/\\/g, '/');
    if (/(^|\/)pubspec\.yaml$/.test(n)) {
      const dir = posixDir(n) || '.';
      const flutter = /\bflutter\s*:/.test(read(n) ?? '');
      pubDirs.add(dir);
      out.push({ kind: 'pub-get', dir, cmd: flutter ? 'flutter' : 'dart', args: ['pub', 'get'], why: 'pubspec.yaml 이 바뀌어 패키지를 다시 받아야 합니다' });
    }
  }
  const gen = new Map<string, string[]>();
  for (const f of changed) {
    const n = f.replace(/\\/g, '/');
    if (!n.endsWith('.dart') || /\.(g|freezed|gr|config|mocks)\.dart$/.test(n)) continue;
    const dir = nearest(n, ['pubspec.yaml'], exists);
    if (!dir) continue;
    const spec = read(join(dir, 'pubspec.yaml')) ?? '';
    if (!/^\s*build_runner\s*:/m.test(spec)) continue;
    const text = read(n) ?? '';
    if (!/^\s*part\s+['"][^'"]+\.(g|freezed|gr|config|mocks)\.dart['"]\s*;/m.test(text) && !/@(DriftDatabase|DriftAccessor|riverpod|Riverpod|JsonSerializable|freezed|GenerateMocks)\b/.test(text)) continue;
    gen.set(dir, [...(gen.get(dir) ?? []), n]);
  }
  for (const [dir, files] of gen) {
    out.push({ kind: 'codegen', dir, cmd: 'dart', args: ['run', 'build_runner', 'build', '--delete-conflicting-outputs'],
      why: `코드 생성 대상 파일이 바뀌었습니다 (${files.slice(0, 3).join(', ')}${files.length > 3 ? ' …' : ''}) — .g.dart 등을 다시 만들어야 합니다` });
  }
  return out;
}

/** 프로젝트 폴더 안에서만 끝나는 의존성 복원·설치 (전역 설치와 달리 '이번 요청에선 묻지 않기' 허용) */
export function projectLocalInstall(command: string): boolean {
  const c = command.trim().toLowerCase().replace(/^cd\s+[\w./-]+\s*&&\s*/, ''); // 'cd ios && pod install' 처럼 하위 폴더로 들어가는 것만 허용
  if (/[;&|`$]|\bsudo\b|\s-g\b|--global\b|\bglobal\b/.test(c)) return false;
  return /^(?:flutter|dart)(?:\.bat)?\s+pub\s+(?:get|add|upgrade|remove)\b/.test(c)
    || /^(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:install|i|ci|add)\b/.test(c) || /^(?:yarn|pnpm|bun)$/.test(c)
    || /^(?:\.\/)?gradlew(?:\.bat)?\s/.test(c)
    || /^pod\s+install\b/.test(c)
    || /^(?:python3?|py)\s+-m\s+pip\s+install\s+-r\s+\S+$/.test(c) || /^pip3?\s+install\s+-r\s+\S+$/.test(c)
    || /^(?:uv|poetry|pdm)\s+(?:sync|install)\b/.test(c);
}

/** 테스트 기준(골든 이미지·스냅샷)을 덮어써서 실패를 통과로 바꾸는 명령 */
export function updatesTestBaseline(command: string): string {
  if (/--update-goldens\b/.test(command)) return '골든 이미지 기준을 지금 화면으로 덮어씁니다';
  if (/\b(jest|vitest)\b[^;&|\n]*(\s-u\b|--update(?:Snapshot)?\b)/.test(command) || /\bnpm\s+(?:run\s+)?test\b[^;&|\n]*--\s+-u\b/.test(command)) return '스냅샷 기준을 지금 결과로 덮어씁니다';
  if (/--snapshot-update\b|--force-regen\b/.test(command)) return '스냅샷 기준을 지금 결과로 덮어씁니다';
  return '';
}

/** 명령별 시간 제한 (첫 빌드·패키지 받기·코드 생성은 5분을 넘기 쉽다) */
export function commandTimeout(command: string): number {
  const c = command.toLowerCase();
  if (/\b(flutter\s+(build|test|pub|run|create|precache)|dart\s+(run\s+build_runner|test|pub)|build_runner|pod\s+(install|update|repo)|gradlew?|mvnw?|xcodebuild|cargo\s+(build|test)|npm\s+(install|ci|run\s+build)|pnpm\s+install|yarn(\s+install)?$|pip3?\s+install|docker\s+build|go\s+(build|test)|dotnet\s+(build|test|restore))\b/.test(c)) return 900_000;
  return 300_000;
}

/** 설치·빌드 실패 출력 → 원인과 다음 행동 (모델이 같은 명령을 반복하지 않게) */
export function installFailureHint(output: string): string {
  const o = output;
  const rules: [RegExp, string][] = [
    [/version solving failed|because .+ depends on .+ which/i, '버전 충돌입니다. 위 "Because …" 문장에서 충돌하는 패키지를 찾아, pubspec.yaml 에 버전을 직접 적지 말고 `flutter pub add 패키지` (버전 자동 선택)로 다시 추가하거나 제약을 완화하세요.'],
    [/The current Dart SDK version is|requires SDK version|sdk: .+ is not compatible|Flutter SDK version/i, 'SDK 버전이 맞지 않습니다. [개발 환경]의 Flutter/Dart 버전에 맞는 패키지 버전을 고르세요 (SDK 업그레이드는 사용자에게 먼저 물어봄).'],
    [/Failed host lookup|SocketException|ENOTFOUND|ETIMEDOUT|ECONNRESET|Could not resolve host|Connection (refused|timed out)|network is unreachable|Read timed out/i, '네트워크 문제입니다. 명령을 바꿔 반복하지 말고 사용자에게 인터넷·프록시 상태를 확인해 달라고 하세요.'],
    [/You have not agreed to the Xcode license|xcodebuild -license/i, 'Xcode 라이선스 동의가 필요합니다. 사용자가 터미널에서 직접 `sudo xcodebuild -license accept` 를 실행해야 합니다 (sudo 를 대신 실행하지 마세요).'],
    [/Android license status unknown|android-licenses|Android sdkmanager not found|ANDROID_(SDK_)?HOME|Unable to locate Android SDK/i, '안드로이드 SDK/라이선스 문제입니다. 사용자에게 `flutter doctor --android-licenses` 실행 또는 Android Studio 의 SDK 설치를 안내하세요.'],
    [/CocoaPods not installed|pod: command not found|command not found: pod\b|CocoaPods'? (is )?not installed|Unable to find a pod/i, 'CocoaPods 문제입니다. 설치돼 있지 않으면 `brew install cocoapods` (승인 필요), 저장소가 오래됐으면 `cd ios && pod repo update && pod install`.'],
    [/EACCES|Permission denied|Operation not permitted|Access is denied/i, '권한 문제입니다. 전역 설치 대신 프로젝트 안에 설치하는 방법을 쓰고, sudo/관리자 실행이 필요하면 사용자에게 직접 실행해 달라고 안내하세요.'],
    [/command not found|is not recognized as (an internal|the name)|No such file or directory: '?\w+'?$|not found in PATH/im, '프로그램이 설치돼 있지 않거나 PATH 에 없습니다. [개발 환경]에서 설치 여부를 확인하고, 설치가 필요하면 설치 명령을 RUN 으로 요청하세요 (승인 필요).'],
    [/No pubspec\.yaml file found|Could not find a file named "pubspec\.yaml"|ENOENT.*package\.json|could not find .*package\.json/i, '프로젝트 파일이 없는 폴더에서 실행했습니다. `cd 하위폴더 && 명령` 처럼 pubspec.yaml/package.json 이 있는 폴더에서 실행하세요.'],
    [/Could not find package|package .+ doesn't exist|404 Not Found|No matching distribution|ERESOLVE|E404/i, '패키지 이름이나 버전이 잘못됐습니다. 이름을 확인하고 (WEB 검색 가능) 버전 없이 추가해 최신 호환 버전을 받으세요.'],
    [/Conflicting outputs|delete-conflicting-outputs/i, 'build_runner 출력 충돌입니다. `dart run build_runner build --delete-conflicting-outputs` 로 다시 실행하세요.'],
    [/Gradle .*(requires|incompatible)|Unsupported class file major version|JAVA_HOME/i, 'Java/Gradle 버전 문제입니다. [개발 환경]의 Java 버전을 확인하고 gradle-wrapper·AGP 버전을 맞추세요 (전역 JDK 변경은 사용자에게 물어봄).'],
  ];
  const hit = rules.find(([re]) => re.test(o));
  return hit ? `\n[실패 원인 추정] ${hit[1]}` : '';
}

// ---- 개발 환경 요약 --------------------------------------------------------------------------

export interface EnvProbe { label: string; cmd: string; args: string[] }

/** 프로젝트 종류 → 확인할 도구 (빠른 명령만 · flutter doctor 는 느려서 제외) */
export function envProbes(exists: (rel: string) => boolean, read: (rel: string) => string | null, platform: string): EnvProbe[] {
  const out: EnvProbe[] = [];
  const pub = read('pubspec.yaml');
  if (pub !== null) {
    if (/\bflutter\s*:/.test(pub)) {
      out.push({ label: 'flutter', cmd: 'flutter', args: ['--version', '--machine'] });
      out.push({ label: 'devices', cmd: 'flutter', args: ['devices', '--machine'] });
      out.push({ label: 'emulators', cmd: 'flutter', args: ['emulators'] });
      if (platform === 'darwin' && exists('ios')) {
        out.push({ label: 'CocoaPods', cmd: 'pod', args: ['--version'] });
        out.push({ label: 'Xcode', cmd: 'xcodebuild', args: ['-version'] });
      }
      if (exists('android')) out.push({ label: 'adb', cmd: 'adb', args: ['version'] });
    } else out.push({ label: 'dart', cmd: 'dart', args: ['--version'] });
  }
  if (exists('package.json')) { out.push({ label: 'node', cmd: 'node', args: ['-v'] }); out.push({ label: 'npm', cmd: 'npm', args: ['-v'] }); }
  if (exists('pyproject.toml') || exists('requirements.txt') || exists('setup.py')) out.push({ label: 'python', cmd: platform === 'win32' ? 'python' : 'python3', args: ['--version'] });
  if (exists('gradlew') || exists('build.gradle') || exists('build.gradle.kts') || exists('pom.xml') || exists('android')) out.push({ label: 'java', cmd: 'java', args: ['-version'] });
  if (exists('go.mod')) out.push({ label: 'go', cmd: 'go', args: ['version'] });
  if (exists('Cargo.toml')) out.push({ label: 'cargo', cmd: 'cargo', args: ['--version'] });
  return out;
}

/** 확인 결과 → [개발 환경] 블록 (없는 도구는 '없음') */
export function formatEnv(platform: string, arch: string, results: { label: string; ok: boolean; out: string }[]): string {
  const lines: string[] = [];
  const missing: string[] = [];
  const first = (s: string) => s.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  for (const r of results) {
    if (!r.ok) { if (!['devices', 'emulators'].includes(r.label)) missing.push(r.label); continue; }
    if (r.label === 'flutter') {
      try {
        const j = JSON.parse(r.out.slice(r.out.indexOf('{')));
        lines.push(`- Flutter ${j.frameworkVersion} (${j.channel ?? ''}) · Dart ${j.dartSdkVersion}`);
      } catch { lines.push(`- Flutter ${first(r.out)}`); }
    } else if (r.label === 'devices') {
      try {
        const list: any[] = JSON.parse(r.out.slice(r.out.indexOf('[')));
        lines.push(`- 켜진 기기: ${list.length ? list.map((d) => `${d.name} [${d.id}] (${d.targetPlatform}${d.emulator ? ' · 에뮬레이터' : ''})`).join(', ') : '없음'}`);
      } catch { /* 무시 */ }
    } else if (r.label === 'emulators') {
      const ems = r.out.split('\n').filter((l) => l.includes('•') && !/^Id\s/.test(l.trim())).map((l) => l.split('•').map((x) => x.trim()))
        .map((p) => `${p[0]} (${p[3] ?? p[2] ?? ''})`);
      lines.push(`- 켤 수 있는 에뮬레이터: ${ems.length ? ems.join(', ') : '없음'}`);
    } else if (r.label === 'Xcode') lines.push(`- ${first(r.out)}`);
    else if (r.label === 'java') lines.push(`- Java ${/version "([^"]+)"/.exec(r.out)?.[1] ?? first(r.out)}`);
    else lines.push(`- ${r.label} ${first(r.out).replace(/^(v|Python |go version go|cargo |Dart SDK version: |Android Debug Bridge version )/i, '')}`);
  }
  if (missing.length) lines.push(`- 설치 안 됨(또는 PATH 에 없음): ${missing.join(', ')}`);
  if (!lines.length) return '';
  return `[개발 환경] ${platform === 'darwin' ? 'macOS' : platform === 'win32' ? 'Windows' : platform} ${arch}\n${lines.join('\n')}`;
}

/** flutter devices --machine 목록 → 실행 기기 (안드로이드 > iOS 시뮬레이터 > macOS > Chrome) */
export function pickFlutterDevice(list: any[]): string {
  const ok = list.filter((x) => x.isSupported !== false);
  return (ok.find((x) => String(x.targetPlatform).startsWith('android'))
    ?? ok.find((x) => String(x.targetPlatform) === 'ios' && x.emulator)
    ?? ok.find((x) => x.id === 'macos')
    ?? ok.find((x) => x.id === 'chrome') ?? ok[0])?.id ?? '';
}

/** `flutter emulators` 출력 → 켤 에뮬레이터 id (macOS 면 iOS 시뮬레이터 먼저) */
export function pickEmulator(output: string, platform: string): string {
  const rows = output.split('\n').filter((l) => l.includes('•') && !/^Id\s/.test(l.trim())).map((l) => l.split('•').map((x) => x.trim()));
  const ios = rows.find((r) => /ios/i.test(r.join(' ')));
  const android = rows.find((r) => /android/i.test(r.join(' ')));
  return ((platform === 'darwin' ? ios ?? android : android) ?? rows[0])?.[0] ?? '';
}
