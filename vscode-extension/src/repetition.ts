/** 생성 제어: 모델 응답 스트림 안의 퇴화 루프(같은 문장 반복)를 그 자리에서 끊기 위한 감지 (하네스와 별개). */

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
