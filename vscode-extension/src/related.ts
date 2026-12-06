/** 관련 코드 묶음: 파일을 READ 할 때 '이 파일이 쓰는 프로젝트 코드의 정의'와 '이 파일을 쓰는 곳', 테스트를 함께 보여 주어
 * 모델이 파일 하나만 보고 시그니처를 추측하지 않게 한다. 순수 로직 (IntelliJ Related.kt 와 같은 규칙).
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

export interface RelatedPart {
  file: string;
  /** 이 파일이 import 한 이름의 정의 (없으면 공개 정의 일부) */
  sigs: string[];
}

/** 모델에게 보낼 [관련 코드] 블록 (최대 maxChars) */
export function relatedBrief(relPath: string, uses: RelatedPart[], users: string[], tests: string[], maxChars = 3500): string {
  if (!uses.length && !users.length && !tests.length) return '';
  const lines: string[] = [`[관련 코드] ${relPath} 와 연결된 프로젝트 코드 (자동 수집 · 고치기 전에 확인)`];
  if (uses.length) {
    lines.push('■ 이 파일이 쓰는 정의 (실제 시그니처 — 추측하지 말고 이대로 호출):');
    for (const u of uses) {
      if (!u.sigs.length) continue;
      lines.push(`  ${u.file}`);
      for (const s of u.sigs.slice(0, 8)) lines.push(`    ${s.length > 220 ? s.slice(0, 220) + '…' : s}`);
    }
  }
  if (users.length) {
    lines.push(`■ 이 파일을 쓰는 곳 ${users.length}건 (공개 함수·props·필드를 바꾸면 여기도 맞춰야 함):`);
    for (const u of users.slice(0, 12)) lines.push(`  ${u.length > 200 ? u.slice(0, 200) + '…' : u}`);
  }
  if (tests.length) lines.push(`■ 테스트: ${tests.slice(0, 4).join(', ')} (고친 뒤 RUN 으로 확인)`);
  let out = lines.join('\n');
  if (out.length > maxChars) out = out.slice(0, maxChars) + '\n  …(생략)';
  return out;
}

/** EDIT 결과에 '고친 뒤 실제 내용'을 줄 번호와 함께 보여 준다 (다음 EDIT 의 SEARCH 를 정확히 쓰게) */
/** EDIT 결과로 보여 줄 줄 범위 (0부터, 양끝 포함 · 겹치면 합침 · 최대 maxLines 줄). after 는 \n 줄바꿈. */
function regionRanges(after: string, replaces: string[], context: number, maxLines: number): [number, number][] {
  const lines = after.split('\n');
  const ranges: [number, number][] = [];
  for (const rep of replaces) {
    const r = rep.replace(/\r\n/g, '\n').replace(/\n$/, '');
    if (!r.trim()) continue;
    const idx = after.indexOf(r);
    if (idx < 0) continue;
    const startLine = after.slice(0, idx).split('\n').length - 1;
    const endLine = startLine + r.split('\n').length - 1;
    ranges.push([Math.max(0, startLine - context), Math.min(lines.length - 1, endLine + context)]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r]);
  }
  const out: [number, number][] = [];
  let used = 0;
  for (const [a, b] of merged) {
    if (used >= maxLines) break;
    const e = Math.min(b, a + (maxLines - used) - 1);
    out.push([a, e]);
    used += e - a + 1;
  }
  return out;
}

export function editedRegions(after: string, replaces: string[], context = 2, maxLines = 80): string {
  const text = after.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const ranges = regionRanges(text, replaces, context, maxLines);
  if (!ranges.length) return '';
  const out: string[] = [];
  for (const [a, b] of ranges) {
    if (out.length) out.push('  ⋮');
    for (let i = a; i <= b; i++) out.push(`${String(i + 1).padStart(5)}| ${lines[i]}`);
  }
  const shown = ranges.reduce((n, [a, b]) => n + b - a + 1, 0);
  if (shown >= maxLines) out.push('  …(생략)');
  return `\n[수정 후 실제 내용 — 이어서 고칠 때 이 원문으로 SEARCH]\n${out.join('\n')}`;
}

/** editedRegions 가 보여 준 구간의 글자 위치 (\n 기준) — 수정 직후 그 구간은 READ 한 것으로 쳐서 바로 이어서 EDIT 할 수 있게 한다. */
export function editedSpans(after: string, replaces: string[], context = 2, maxLines = 80): { start: number; end: number }[] {
  const text = after.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const offs = [0];
  for (let i = 0; i < lines.length - 1; i++) offs.push(offs[i] + lines[i].length + 1);
  return regionRanges(text, replaces, context, maxLines).map(([a, b]) => ({ start: offs[a], end: offs[b] + lines[b].length }));
}
