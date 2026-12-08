/** 규칙 추가 흐름 (/rule 명령 · RULE 도구 공통): 자연어 → 모델이 규칙 초안(JSON) → 사용자 승인 카드 → 서버 /api/rules 저장. */
import { backend, engine } from '../clients';
import { parseRuleDraft, Rule, ruleSummary } from './rules';
import { msg } from './spec';

export interface RuleFlowHost {
  approve(kind: 'rule', title: string, detail: string): Promise<boolean>;
  signal: AbortSignal;
}

export async function proposeRule(text: string, scope: 'global' | 'project', project: string, host: RuleFlowHost): Promise<{ saved?: Rule; message: string }> {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return { message: '규칙 내용이 비어 있습니다. 예: /rule git push --force 는 쓰지 마' };
  if (scope === 'project' && !project) return { message: '프로젝트를 알 수 없어 이 프로젝트 규칙으로 저장할 수 없습니다. /rule global … 로 모든 프로젝트 규칙으로 저장하세요.' };
  const { text: out } = await engine.stream(
    [{ role: 'system', content: msg('ruleDraft.system') }, { role: 'user', content: clean }],
    { maxTokens: 300, temperature: 0.1, signal: host.signal, think: false }, () => undefined);
  const draft = parseRuleDraft(out) ?? { type: 'guideline' as const, text: clean.slice(0, 300), match: '', glob: '', command: '', why: '' };
  const body = Object.entries({ match: draft.match, glob: draft.glob, command: draft.command, text: draft.text, why: draft.why })
    .filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('\n');
  const scopeText = scope === 'global' ? '모든 프로젝트' : `프로젝트 ${project}`;
  const ok = await host.approve('rule',
    msg('ruleDraft.title', { scope: scopeText, summary: ruleSummary(draft) }),
    msg('ruleDraft.detail', { type: draft.type, body, scopeText }));
  if (!ok) return { message: `[RULE] 사용자가 규칙 저장을 거부했습니다: ${clean}` };
  const res: any = await backend.post('/api/rules', { ...draft, scope: scope === 'global' ? 'global' : `project:${project}` }, 10_000);
  const saved: Rule = res.item;
  return { saved, message: msg('rule.saved', { id: saved.id, summary: ruleSummary(saved) }) + (res.created === false ? ' (이미 있는 규칙)' : '') };
}
