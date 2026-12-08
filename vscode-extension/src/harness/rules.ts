/** 규칙 (docs/REFACTOR-PLAN.md 9-3): 서버 /api/rules 가 원본. 앞의 셋은 코드로 강제하고 guideline 만 프롬프트에 넣는다. 순수 로직. */
import { pathMatches } from './glob';
import { msg } from './spec';

export type RuleType = 'forbid_command' | 'protect_path' | 'require_check' | 'guideline';
export interface Rule {
  id: string;
  scope: string;
  type: RuleType;
  match?: string;
  glob?: string;
  command?: string;
  text?: string;
  why?: string;
  created_at?: string;
}

/** 하네스 기본 규칙 (사용자 규칙이 아니라 기본 동작) */
export const BUILTIN_RULES: Rule[] = [
  { id: 'builtin-git-clean', scope: 'builtin', type: 'forbid_command', match: '\\bgit\\s+clean\\b', why: '추적하지 않는 파일(병행 작업 포함)을 되돌릴 수 없게 지움 — 2026-12-05 사고' },
];

export function withBuiltins(rules: Rule[]): Rule[] {
  return [...BUILTIN_RULES, ...rules.filter((r) => !BUILTIN_RULES.some((b) => b.id === r.id))];
}

const whyPart = (r: Rule) => (r.why ? ` (이유: ${r.why})` : '');

/** RUN 명령이 금지 규칙에 걸리면 그 규칙 */
export function forbiddenBy(command: string, rules: Rule[]): Rule | undefined {
  return rules.find((r) => {
    if (r.type !== 'forbid_command' || !r.match) return false;
    try { return new RegExp(r.match, 'i').test(command); } catch { return false; }
  });
}

export function forbidMessage(r: Rule, command: string): string {
  return msg('block.forbid', { id: r.id, command, why: whyPart(r) });
}

/** 파일을 고치기 전에 승인이 필요한 보호 규칙 */
export function protectedBy(rel: string, rules: Rule[]): Rule | undefined {
  return rules.find((r) => r.type === 'protect_path' && !!r.glob && pathMatches(rel, r.glob));
}

/** 바뀐 파일에 해당하는 필수 검사 규칙 */
export function requiredChecks(changed: string[], rules: Rule[]): Rule[] {
  return rules.filter((r) => r.type === 'require_check' && !!r.glob && !!r.command && changed.some((f) => pathMatches(f, r.glob!)));
}

export function guidelines(rules: Rule[]): Rule[] {
  return rules.filter((r) => r.type === 'guideline' && !!r.text);
}

/**
 * 시스템 프롬프트 ② 섹션. 규칙 id 순서(서버가 만든 순서)대로 고정 → 같은 규칙이면 바이트 단위로 같아 프롬프트 캐시가 적중한다.
 * 강제 규칙도 한 줄씩 알려 준다 (모델이 막히기 전에 피하도록).
 */
export function rulesPromptSection(rules: Rule[]): string {
  const g = guidelines(rules);
  const enforced = rules.filter((r) => r.type !== 'guideline' && r.scope !== 'builtin');
  if (!g.length && !enforced.length) return '';
  const parts: string[] = [];
  if (g.length) parts.push(g.map((r) => msg('rules.item', { id: r.id, text: r.text! })).join('\n'));
  if (enforced.length) {
    parts.push(msg('rules.enforced', {
      list: enforced.map((r) => msg(`rules.enforcedItem.${r.type}`, { id: r.id, match: r.match ?? '', glob: r.glob ?? '', command: r.command ?? '', why: r.why ? ` — ${r.why}` : '' })).join('\n'),
    }));
  }
  return msg('rules.section', { list: parts.join('\n') });
}

/** 규칙 한 줄 요약 (승인 카드·목록) */
export function ruleSummary(r: Partial<Rule>): string {
  switch (r.type) {
    case 'forbid_command': return `금지 명령 /${r.match}/`;
    case 'protect_path': return `보호 파일 ${r.glob}`;
    case 'require_check': return `${r.glob} 바꾸면 \`${r.command}\``;
    case 'guideline': return String(r.text ?? '');
    default: return JSON.stringify(r);
  }
}

/** /rule 초안: 모델 출력(JSON) → 규칙 필드. 검증은 서버가 다시 한다. */
export function parseRuleDraft(out: string): Omit<Rule, 'id' | 'scope'> | null {
  const m = /\{[\s\S]*\}/.exec(out.replace(/<think>[\s\S]*?<\/think>/g, ''));
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    const type = String(j.type ?? '') as RuleType;
    if (!['forbid_command', 'protect_path', 'require_check', 'guideline'].includes(type)) return null;
    const one = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim();
    const r = { type, match: one(j.match), glob: one(j.glob), command: one(j.command), text: one(j.text), why: one(j.why) };
    if (type === 'forbid_command' && !r.match) return null;
    if ((type === 'protect_path' || type === 'require_check') && !r.glob) return null;
    if (type === 'require_check' && !r.command) return null;
    if (type === 'guideline' && !r.text) return null;
    if (type === 'forbid_command') { try { new RegExp(r.match); } catch { return null; } }
    return r;
  } catch {
    return null;
  }
}
