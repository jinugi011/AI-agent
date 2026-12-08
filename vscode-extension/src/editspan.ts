/** EDIT 결과 표시: 고친 뒤 실제 내용을 줄 번호와 함께 보여 주고, 그 구간은 READ 한 것으로 친다 (도구 쪽 기능). */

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
