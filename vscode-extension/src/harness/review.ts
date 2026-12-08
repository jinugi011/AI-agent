/** 완료 단계 ④의 규칙 검토: 요청 + 바뀐 부분(diff) + guideline 목록만 보고 위반 여부를 한 번 묻는다. 순수 로직 (IntelliJ harness/Review.kt). */
import { guidelines, Rule } from './rules';
import { msg } from './spec';

/** 파일별 전/후 → 짧은 diff (지운 줄 - · 더한 줄 +). 전체 maxChars 이하 */
export function compactDiff(files: { path: string; before: string | null; after: string }[], maxChars = 5500): string {
  const out: string[] = [];
  let total = 0;
  for (const f of files) {
    if (total >= maxChars) break;
    const a = (f.before ?? '').replace(/\r\n/g, '\n').split('\n');
    const b = f.after.replace(/\r\n/g, '\n').split('\n');
    const aSet = new Set(a);
    const bSet = new Set(b);
    const removed = a.filter((l) => l.trim() && !bSet.has(l)).slice(0, 30).map((l) => `- ${l}`);
    const added = b.filter((l) => l.trim() && !aSet.has(l)).slice(0, 40).map((l) => `+ ${l}`);
    if (!removed.length && !added.length) continue;
    const chunk = `### ${f.path}${f.before === null ? ' (새 파일)' : ''}\n${[...removed, ...added].join('\n')}`.slice(0, 1800);
    out.push(chunk);
    total += chunk.length;
  }
  return out.join('\n\n');
}

export function reviewMessages(request: string, rules: Rule[], diff: string): { system: string; user: string } {
  const list = guidelines(rules).map((r) => `- [${r.id}] ${r.text}`).join('\n');
  return { system: msg('review.system'), user: msg('review.user', { request: request.slice(0, 1500), rules: list, diff }) };
}

/** 모델 출력 → 위반 목록 (OK 또는 해석 불가면 빈 목록: 검토 실패로 작업을 막지 않는다) */
export function parseReview(out: string): { id: string; reason: string }[] {
  const t = out.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  if (!t || /^OK\b/i.test(t)) return [];
  const m = /\[[\s\S]*\]/.exec(t);
  if (!m) return [];
  try {
    const arr = JSON.parse(m[0]);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((v) => v && typeof v.id === 'string')
      .map((v) => ({ id: String(v.id).trim(), reason: String(v.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) }))
      .slice(0, 5);
  } catch {
    return [];
  }
}
