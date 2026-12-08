/** glob → 정규식 (harness/spec/README.md 'glob' · 서버 rules.py · IntelliJ Glob.kt 와 같은 규칙) */
export function globRegex(pattern: string): RegExp {
  let pat = pattern.trim().replace(/\\/g, '/');
  while (pat.startsWith('./')) pat = pat.slice(2);
  let out = '';
  for (let i = 0; i < pat.length;) {
    if (pat.startsWith('**/', i)) { out += '(?:.*/)?'; i += 3; }
    else if (pat.startsWith('**', i)) { out += '.*'; i += 2; }
    else if (pat[i] === '*') { out += '[^/]*'; i++; }
    else if (pat[i] === '?') { out += '[^/]'; i++; }
    else { out += pat[i].replace(/[.+^${}()|[\]\\]/g, '\\$&'); i++; }
  }
  return new RegExp(`^${out}$`, 'i');
}

export function normPath(p: string): string {
  let s = p.replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  return s;
}

export function pathMatches(path: string, pattern: string): boolean {
  return globRegex(pattern).test(normPath(path));
}
