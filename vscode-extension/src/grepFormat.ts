const DOC_RE = /(^|\/)(docs?|documentation|notes?|changelog|readme)(\/|$)|\.(md|rst|adoc|txt)$/i;
const TEST_RE = /(^|\/)(tests?|__tests__|spec|e2e)(\/|$)|(\.test\.|\.spec\.|_test\.|Tests?\.\w+$)/i;

/** 파일 우선순위: 실제 소스(0) > 테스트·설정(1) > 문서·마크다운(2) */
export function filePriority(rel: string): number {
  if (DOC_RE.test(rel)) return 2;
  if (TEST_RE.test(rel) || /\.(json|ya?ml|properties|lock)$/i.test(rel)) return 1;
  return 0;
}

/** 검색 결과가 많으면 파일별 건수 요약 + 파일마다 앞 몇 줄 (소스 코드가 docs/테스트보다 먼저 나오도록 정렬) */
export function formatGrep(lines: string[], perFile = 3): string {
  const byFile = new Map<string, string[]>();
  for (const l of lines) {
    const f = l.split(':')[0];
    const a = byFile.get(f) ?? [];
    a.push(l);
    byFile.set(f, a);
  }
  const files = [...byFile.entries()].sort((a, b) => filePriority(a[0]) - filePriority(b[0]) || b[1].length - a[1].length);
  if (lines.length <= 40 || byFile.size <= 2) return files.flatMap(([, a]) => a).join('\n');
  const head = `파일 ${files.length}개 (건수순): ` + files.slice(0, 40).map(([f, a]) => `${f}(${a.length})`).join(', ') + (files.length > 40 ? ` …외 ${files.length - 40}개` : '');
  const body = files.slice(0, 25).map(([, a]) => a.slice(0, perFile).join('\n') + (a.length > perFile ? `\n  …이 파일 ${a.length - perFile}건 더` : '')).join('\n');
  return `${head}\n${body}`;
}

/** 파일명·경로 퍼지 매칭 점수 (높을수록 우선, 0이면 불일치) */
export function scoreFileMatch(rel: string, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const norm = rel.replace(/\\/g, '/').toLowerCase();
  const base = norm.split('/').pop() ?? norm;
  const stem = base.replace(/\.[^.]+$/, '');
  const tierPenalty = filePriority(rel) * 15;
  if (stem === q || base === q) return 1000 - tierPenalty;
  if (stem.startsWith(q)) return 800 - tierPenalty - (stem.length - q.length);
  if (base.includes(q)) return 650 - tierPenalty - (base.length - q.length);
  if (norm.includes(q)) return 500 - tierPenalty - Math.min(100, norm.length);
  // 공백·구분자로 나눈 토큰이 모두 경로에 포함되는지
  const parts = q.split(/[\s/._-]+/).filter((p) => p.length >= 2);
  if (parts.length > 1 && parts.every((p) => norm.includes(p))) {
    const baseHits = parts.filter((p) => base.includes(p)).length;
    return 400 + baseHits * 60 - tierPenalty - Math.min(80, norm.length);
  }
  // 순서대로 글자가 나오는 subsequence 매칭 (예: ptwsf -> Ptw2011StatusFlow.tsx)
  let qi = 0;
  for (let i = 0; i < base.length && qi < q.length; i++) if (base[i] === q[qi]) qi++;
  if (qi === q.length && q.length >= 3) return 220 - tierPenalty - (base.length - q.length);
  return 0;
}

/** 정규식 기반 파일 아웃라인 추출 (LSP 미지원 언어/폴백용): 클래스·함수·훅·export·스타일 객체 키 + 줄 번호 */
export function extractOutline(text: string, rel: string, maxItems = 120): string[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  const isMd = /\.(md|rst|adoc)$/i.test(rel);
  const isCss = /\.(css|scss|less)$/i.test(rel);
  const DEF = /^[ \t]{0,6}(?:export\s+(?:default\s+)?)?(?:public\s+|private\s+|protected\s+|internal\s+|static\s+|async\s+|abstract\s+|final\s+|override\s+|open\s+|data\s+|sealed\s+|pub(?:\([^)]*\))?\s+)*(?:class|interface|type|enum|struct|trait|impl|record|object|function|def|fun|func|fn|const|let|val|var)\s+([A-Za-z_$][\w$]*)/;
  const JAVA_METHOD = /^[ \t]{2,6}(?:public|private|protected)\s+(?:static\s+)?(?:final\s+)?[\w<>?\[\],\s]+\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:throws\s+[\w.,\s]+)?\{?\s*$/;
  const OBJ_KEY = /^[ \t]{2,4}['"]?([A-Za-z_$][\w$-]{1,40})['"]?\s*:\s*(?:'|"|`|\[|\{|\(|async\s*\()/;
  const MD = /^(#{1,4})\s+(.+)$/;
  const CSS = /^([.#@][\w\-.: >+~()[\]="']+?)\s*\{/;
  const SKIP = new Set(['if', 'for', 'while', 'switch', 'return', 'catch', 'else', 'new', 'import', 'from', 'default', 'case']);

  for (let i = 0; i < lines.length && out.length < maxItems; i++) {
    const l = lines[i];
    if (!l.trim()) continue;
    let m: RegExpExecArray | null = null;
    if (isMd) {
      if ((m = MD.exec(l))) out.push(`${String(i + 1).padStart(4)}| ${m[1]} ${m[2].trim().slice(0, 80)}`);
      continue;
    }
    if (isCss) {
      if ((m = CSS.exec(l))) out.push(`${String(i + 1).padStart(4)}| ${m[1].trim().slice(0, 80)}`);
      continue;
    }
    if ((m = DEF.exec(l)) && !SKIP.has(m[1])) {
      out.push(`${String(i + 1).padStart(4)}| ${l.trim().slice(0, 100)}`);
    } else if ((m = JAVA_METHOD.exec(l)) && !SKIP.has(m[1])) {
      out.push(`${String(i + 1).padStart(4)}| ${l.trim().slice(0, 100)}`);
    } else if ((m = OBJ_KEY.exec(l)) && !SKIP.has(m[1])) {
      out.push(`${String(i + 1).padStart(4)}| ${l.trim().slice(0, 100)}`);
    }
  }
  return out;
}
