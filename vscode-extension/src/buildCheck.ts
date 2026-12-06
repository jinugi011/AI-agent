/** 완료 전 빌드 확인: 바꾼 파일이 속한 빌드(Gradle · Maven · tsc)를 실제로 돌려 컴파일 오류를 잡는다.
 *  (IDE 진단은 열린 파일·언어 서버 상태에 따라 놓치는 오류가 많다: 다른 파일의 호출부 · 다른 모듈 · 타입 불일치)
 *  순수 로직 (IntelliJ BuildCheck.kt 와 같은 규칙). */

export type BuildKind = 'gradle' | 'maven' | 'tsc' | 'flutter';
export interface BuildTarget { kind: BuildKind; dir: string; files: string[] }
export interface BuildError { file: string; line: number; message: string }

const posixDir = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const join = (a: string, b: string) => (a ? `${a}/${b}` : b);

/** 바꾼 파일 → 돌릴 빌드 목록. Java/Kotlin: 위로 올라가며 가장 바깥의 gradlew/mvnw(없으면 build 파일) · TS: 가장 가까운 tsconfig.json */
export function buildTargets(changed: string[], exists: (rel: string) => boolean): BuildTarget[] {
  const out = new Map<string, BuildTarget>();
  for (const f of changed) {
    let kind: BuildKind | '' = '';
    let found = '';
    if (/\.(java|kt|kts)$/i.test(f) && !/\.gradle\.kts$/i.test(f)) {
      let wrapper = '';
      let plain = '';
      let plainKind: BuildKind = 'gradle';
      let wrapperKind: BuildKind = 'gradle';
      for (let d = posixDir(f); ; d = posixDir(d)) {
        if (exists(join(d, 'gradlew')) || exists(join(d, 'gradlew.bat'))) { wrapper = d || '.'; wrapperKind = 'gradle'; }
        else if (exists(join(d, 'mvnw')) || exists(join(d, 'mvnw.cmd'))) { wrapper = d || '.'; wrapperKind = 'maven'; }
        if (!plain && (exists(join(d, 'build.gradle')) || exists(join(d, 'build.gradle.kts')))) { plain = d || '.'; plainKind = 'gradle'; }
        if (!plain && exists(join(d, 'pom.xml'))) { plain = d || '.'; plainKind = 'maven'; }
        if (!d) break;
      }
      if (wrapper) { found = wrapper; kind = wrapperKind; } else if (plain) { found = plain; kind = plainKind; }
    } else if (/\.dart$/i.test(f)) {
      for (let d = posixDir(f); ; d = posixDir(d)) {
        if (exists(join(d, 'pubspec.yaml'))) { found = d || '.'; kind = 'flutter'; break; }
        if (!d) break;
      }
    } else if (/\.(tsx?|vue)$/i.test(f) && !/\.d\.ts$/.test(f)) {
      for (let d = posixDir(f); ; d = posixDir(d)) {
        if (exists(join(d, 'tsconfig.json'))) { found = d || '.'; kind = 'tsc'; break; }
        if (!d) break;
      }
    }
    if (!kind) continue;
    const key = `${kind}:${found}`;
    const t = out.get(key) ?? { kind, dir: found, files: [] };
    t.files.push(f);
    out.set(key, t);
  }
  return [...out.values()];
}

/** 빌드 출력 → 오류 (파일 경로는 작업 폴더 기준으로) */
export function parseBuildErrors(kind: BuildKind, output: string, dir: string, rootAbs: string): BuildError[] {
  const out: BuildError[] = [];
  const norm = (p: string) => {
    let f = p.trim().replace(/^file:\/\//, '').replace(/\\/g, '/');
    const r = rootAbs.replace(/\\/g, '/').replace(/\/$/, '');
    if (f.toLowerCase().startsWith(r.toLowerCase() + '/')) f = f.slice(r.length + 1);
    else if (!/^([a-zA-Z]:)?\//.test(f) && dir && dir !== '.') f = `${dir}/${f}`;
    return f.replace(/^\.\//, '');
  };
  const seen = new Set<string>();
  const push = (file: string, line: number, message: string) => {
    const k = `${file}:${line}:${message.slice(0, 60)}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ file: norm(file), line, message: message.trim() });
  };
  if (kind === 'flutter') {
    // flutter analyze: "  error • 메시지 • lib/x.dart:12:5 • code"   dart analyze: "  error - lib/x.dart:12:5 - 메시지 - code"
    for (const m of output.matchAll(/^\s*error\s+•\s+(.+?)\s+•\s+(.+?\.dart):(\d+):\d+\s+•/gm)) push(m[2], +m[3], m[1]);
    for (const m of output.matchAll(/^\s*error\s+-\s+(.+?\.dart):(\d+):\d+\s+-\s+(.+?)\s+-\s+\w+$/gm)) push(m[1], +m[2], m[3]);
    return out;
  }
  if (kind === 'tsc') {
    for (const m of output.matchAll(/^(.+?)\((\d+),\d+\): error (TS\d+: .+)$/gm)) push(m[1], +m[2], m[3]);
    return out;
  }
  // javac (Gradle · Maven 공통 형식) + 다음 줄들의 기호 설명
  const lines = output.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let m = /^(.+?\.java):(\d+): (?:error|오류): (.+)$/.exec(lines[i]);
    if (m) {
      const extra = lines.slice(i + 1, i + 4).filter((l) => /^\s*(symbol|location|기호|위치|required|found)\s*:/i.test(l)).map((l) => l.trim()).join(' · ');
      push(m[1], +m[2], m[3] + (extra ? ` (${extra})` : ''));
      continue;
    }
    m = /^e: (.+?\.kts?):(\d+):\d+ (.+)$/.exec(lines[i]) ?? /^e: (?:file:\/\/)?(.+?\.kts?): \((\d+), \d+\): (.+)$/.exec(lines[i]);
    if (m) { push(m[1], +m[2], m[3]); continue; }
    m = /^\[ERROR\] (.+?\.(?:java|kt)):\[(\d+),\d+\] (.+)$/.exec(lines[i]);
    if (m) push(m[1], +m[2], m[3]);
  }
  return out;
}

/** 빌드가 실패했는데 오류 위치를 못 찾은 경우: 마지막 의미 있는 줄들 (의존성·네트워크 문제 등) */
export function failureTail(output: string, n = 6): string {
  return output.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim() && !/^\s*(at |> Task|BUILD FAILED in|Run with --|Get more help|\* Try|\* Get)/.test(l)).slice(-n).join('\n');
}

/** 이번 수정과 관련된 오류인지: 바꾼 파일 · 또는 바꾼 파일 이름(클래스·모듈)을 쓰는 파일 */
export function relevantError(e: BuildError, changed: string[], fileText: (rel: string) => string | null): boolean {
  if (changed.includes(e.file)) return true;
  const text = fileText(e.file);
  if (!text) return false;
  return changed.some((c) => {
    const base = c.split('/').pop()!.replace(/\.[^.]+$/, '');
    return base.length >= 3 && base !== 'index' && text.includes(base);
  });
}
