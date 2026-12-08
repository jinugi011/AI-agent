/** 연결 파일 (수정 단계 ②의 요청 범위): 요청 대상 파일과 코드로 연결된 파일(이 파일이 import 하는 파일 · 이 파일을 쓰는 곳 · 테스트)은
 * 묻지 않고 고칠 수 있다. 순수 로직 (IntelliJ harness/Links.kt 와 같은 규칙).
 *   TS/JS: 상대 경로 import · '@/' 별칭 · require   Java/Kotlin: 같은 회사 패키지의 import */
import * as path from 'path';

export interface ImportRef {
  /** 'rel' = 상대·별칭 경로 (확장자 후보를 붙여 찾음) · 'pkg' = Java/Kotlin 패키지 경로 (어디든 이 경로로 끝나는 파일) */
  kind: 'rel' | 'pkg';
  /** rel: 작업 폴더 기준 경로(확장자 없음) · pkg: com/x/y/Foo */
  target: string;
  names: string[];
}

const TS_EXT = /\.(tsx?|jsx?|mjs|cjs|vue|svelte)$/i;
const JVM_EXT = /\.(java|kt|kts)$/i;
const TS_IMPORT = /\bimport\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]|\bimport\s+['"]([^'"]+)['"]|\brequire\(\s*['"]([^'"]+)['"]\s*\)|\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;

function tsNames(clause: string): string[] {
  const out: string[] = [];
  const c = clause.replace(/\s+/g, ' ').trim();
  const def = /^([\w$]+)\s*(?:,|$)/.exec(c);
  if (def) out.push(def[1]);
  const ns = /\*\s+as\s+([\w$]+)/.exec(c);
  if (ns) out.push(ns[1]);
  const braces = /\{([^}]*)\}/.exec(c);
  if (braces) {
    for (const part of braces[1].split(',')) {
      const name = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim();
      if (name) out.push(name);
    }
  }
  return out;
}

/** 파일 안의 프로젝트 내부 import 목록 */
export function importRefs(text: string, relPath: string): ImportRef[] {
  const rel = relPath.replace(/\\/g, '/');
  const out: ImportRef[] = [];
  if (TS_EXT.test(rel)) {
    TS_IMPORT.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = TS_IMPORT.exec(text))) {
      const spec = m[2] ?? m[3] ?? m[4] ?? m[5] ?? '';
      let target = '';
      if (spec.startsWith('.')) target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
      else if (spec.startsWith('@/') || spec.startsWith('~/')) {
        // 별칭: 이 파일 경로의 src/ 까지를 기준으로 (frontend/src/…/a.tsx → frontend/src/ + 나머지)
        const i = rel.indexOf('src/');
        target = (i >= 0 ? rel.slice(0, i + 4) : 'src/') + spec.slice(2);
      } else continue; // 외부 라이브러리
      if (/\.(css|scss|less|sass|svg|png|jpe?g|gif|webp|json)$/i.test(target)) continue;
      out.push({ kind: 'rel', target, names: m[1] ? tsNames(m[1]) : [] });
    }
  } else if (JVM_EXT.test(rel)) {
    const pkg = /^\s*package\s+([\w.]+)/m.exec(text)?.[1] ?? '';
    const company = pkg.split('.').slice(0, 2).join('.');
    if (!company) return out;
    const re = /^\s*import\s+(?:static\s+)?([\w.]+?)(?:\.\*)?\s*;?\s*$/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const full = m[1];
      if (!full.startsWith(company + '.')) continue;
      const parts = full.split('.');
      // static import: com.x.Util.method → com/x/Util
      const clsIdx = parts.findIndex((p) => /^[A-Z]/.test(p));
      const cls = clsIdx >= 0 ? parts.slice(0, clsIdx + 1) : parts;
      out.push({ kind: 'pkg', target: cls.join('/'), names: [cls[cls.length - 1]] });
    }
  }
  const seen = new Set<string>();
  return out.filter((r) => (seen.has(r.target) ? false : (seen.add(r.target), true))).slice(0, 25);
}

/** rel import 의 실제 파일 후보 (존재하는 첫 파일을 쓴다) */
export function candidateFiles(ref: ImportRef): string[] {
  if (ref.kind === 'pkg') return [];
  const t = ref.target;
  if (/\.\w+$/.test(t) && TS_EXT.test(t)) return [t];
  return ['.ts', '.tsx', '.js', '.jsx', '.vue', '/index.ts', '/index.tsx', '/index.js', '.mjs'].map((e) => t + e);
}

/** 이 파일을 import 하는 줄을 찾는 정규식 (GREP 용) */
export function usersPattern(relPath: string): string {
  const rel = relPath.replace(/\\/g, '/');
  let base = path.posix.basename(rel).replace(/\.[^.]+$/, '');
  if (base === 'index') base = path.posix.basename(path.posix.dirname(rel));
  const esc = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (JVM_EXT.test(rel)) return `^\\s*import\\s+[\\w.]*\\b${esc}\\b`;
  return `(from|import|require\\()\\s*\\(?\\s*['"][^'"]*/${esc}(\\.[a-z]+)?['"]`;
}

/** 테스트 파일 이름 후보 (glob) */
export function testGlobs(relPath: string): string[] {
  const base = path.posix.basename(relPath.replace(/\\/g, '/')).replace(/\.[^.]+$/, '');
  if (base.length < 3) return [];
  if (JVM_EXT.test(relPath)) return [`**/${base}Test.{java,kt}`, `**/${base}Tests.{java,kt}`];
  return [`**/${base}.{test,spec}.{ts,tsx,js,jsx}`];
}
