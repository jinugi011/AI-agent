/** 하네스 공유 명세 테스트: harness/spec/fixtures (Python·Kotlin 과 같은 입력) + eval/harness_cases (9-8 합격 케이스) */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { pathMatches } from '../harness/glob';
import { newProblems, parseProblems, planChecks, Problem } from '../harness/checks';
import { forbiddenBy, parseRuleDraft, protectedBy, requiredChecks, Rule, rulesPromptSection, withBuiltins } from '../harness/rules';
import { Decision, HarnessTurn, Step } from '../harness/pipeline';
import { decideTarget, rankScreens } from '../harness/locate';
import { compactDiff, parseReview } from '../harness/review';
import { msg } from '../harness/spec';

const REPO = path.join(__dirname, '..', '..', '..');
const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(REPO, 'harness', 'spec', 'fixtures', name), 'utf8'));

test('명세 fixture: glob', () => {
  for (const c of fixture('glob.json')) assert.equal(pathMatches(c.path, c.glob), c.match, `${c.path} ~ ${c.glob}`);
});

test('명세 fixture: 검사 계획', () => {
  for (const c of fixture('checks.json')) {
    const files = new Set<string>(c.files);
    const plans = planChecks(c.changed, (r) => files.has(r));
    assert.deepEqual(plans.map((p) => ({ profile: p.profile, dir: p.dir, files: p.files })), c.expect, c.name);
  }
});

test('명세 fixture: 검사 출력 해석', () => {
  for (const c of fixture('parse.json')) assert.deepEqual(parseProblems(c.parser, c.output, c.dir, c.root), c.expect, c.name);
});

test('명세 fixture: 금지 명령', () => {
  for (const c of fixture('rules.json')) assert.equal(forbiddenBy(c.command, withBuiltins(c.rules))?.id ?? null, c.blockedBy, c.name);
});

test('새 오류: 파일+메시지로 비교 (줄 번호 무시) · 늘어난 만큼만', () => {
  const p = (file: string, line: number, message: string): Problem => ({ file, line, message });
  const before = [p('a.ts', 10, 'x'), p('b.ts', 1, 'y')];
  assert.deepEqual(newProblems(before, [p('a.ts', 12, 'x'), p('b.ts', 1, 'y')]), []);
  assert.deepEqual(newProblems(before, [p('a.ts', 12, 'x'), p('a.ts', 30, 'x'), p('c.ts', 2, 'z')]), [p('a.ts', 30, 'x'), p('c.ts', 2, 'z')]);
});

test('규칙: 보호 파일 · 필수 검사 · 프롬프트 섹션은 규칙 순서대로 고정', () => {
  const rules: Rule[] = [
    { id: 'r00000001', scope: 'global', type: 'guideline', text: '주석은 한국어로' },
    { id: 'r00000002', scope: 'project:x', type: 'protect_path', glob: 'db/migration/**', why: '배포된 마이그레이션' },
    { id: 'r00000003', scope: 'project:x', type: 'require_check', glob: '**/*.dart', command: 'flutter analyze' },
  ];
  assert.equal(protectedBy('db/migration/V1.sql', rules)?.id, 'r00000002');
  assert.equal(protectedBy('src/a.ts', rules), undefined);
  assert.deepEqual(requiredChecks(['lib/a.dart'], rules).map((r) => r.id), ['r00000003']);
  const a = rulesPromptSection(withBuiltins(rules));
  assert.equal(a, rulesPromptSection(withBuiltins(rules)));
  assert.ok(a.includes('주석은 한국어로') && a.includes('db/migration/**') && !a.includes('builtin-git-clean'), a);
  assert.equal(rulesPromptSection(withBuiltins([])), '');
});

test('규칙 초안 해석: 잘못된 정규식·빠진 필드는 거절', () => {
  assert.deepEqual(parseRuleDraft('<think>…</think>{"type":"forbid_command","match":"git\\\\s+push\\\\s+--force","why":"공유 브랜치"}'),
    { type: 'forbid_command', match: 'git\\s+push\\s+--force', glob: '', command: '', text: '', why: '공유 브랜치' });
  assert.equal(parseRuleDraft('{"type":"forbid_command","match":"("}'), null);
  assert.equal(parseRuleDraft('{"type":"require_check","glob":"**/*.ts"}'), null);
  assert.equal(parseRuleDraft('규칙이 아닙니다'), null);
});

test('규칙 검토 출력 해석 · diff 요약', () => {
  assert.deepEqual(parseReview('OK'), []);
  assert.deepEqual(parseReview('<think>음</think>[{"id":"r1","reason":"태블릿 없음"}]'), [{ id: 'r1', reason: '태블릿 없음' }]);
  assert.deepEqual(parseReview('모르겠음'), []);
  const d = compactDiff([{ path: 'a.ts', before: 'a\nb\n', after: 'a\nc\n' }, { path: 'n.ts', before: null, after: 'x' }]);
  assert.ok(d.includes('### a.ts\n- b\n+ c') && d.includes('### n.ts (새 파일)\n+ x'), d);
});

test('완료: 검사 실패는 최대 3번 돌려주고, 그래도 남으면 보고', () => {
  const t = new HarnessTurn({ request: 'a.ts 고쳐줘', changeRequest: true, rules: [] });
  t.after({ kind: 'edit', paths: ['a.ts'], key: 'e' }, true, [true]);
  t.setBaseline('tsc:.', 'tsc', []);
  t.setResult('tsc:.', 'tsc', [{ file: 'a.ts', line: 3, message: 'TS2304: x' }]);
  for (let i = 1; i <= 3; i++) {
    const f = t.finish();
    assert.equal(f.kind, 'feedback');
    if (f.kind === 'feedback') assert.ok(f.text.startsWith(msg('feedback.header', { round: i, max: 3 }).split(']')[0]), f.text);
  }
  const last = t.finish();
  assert.equal(last.kind, 'done');
  if (last.kind === 'done') {
    assert.equal(last.remaining.length, 1);
    const rep = t.report(last.remaining);
    assert.ok(!rep.clean && rep.text.includes('a.ts:3'), rep.text);
  }
});

test('완료: 기준선부터 있던 오류는 실패가 아니다 · 건너뛴 검사는 보고만', () => {
  const t = new HarnessTurn({ request: 'a.ts 고쳐줘', changeRequest: true, rules: [] });
  t.after({ kind: 'edit', paths: ['a.ts'], key: 'e' }, true, [true]);
  t.setBaseline('ide', 'IDE 진단', [{ file: 'b.ts', line: 1, message: 'old' }]);
  t.setResult('ide', 'IDE 진단', [{ file: 'b.ts', line: 9, message: 'old' }]);
  t.setSkipped('gradle:.', 'gradle', '실행 도구 없음');
  const f = t.finish();
  assert.deepEqual(f, { kind: 'done', remaining: [] });
  const rep = t.report([]);
  assert.ok(rep.clean && rep.text.includes('IDE 진단') && rep.text.includes('(건너뜀) gradle'), rep.text);
});

test('수정: 보호 파일은 승인을 받아야 하고, 승인하면 이번 요청 동안 허용', () => {
  const rules: Rule[] = [{ id: 'r00000002', scope: 'global', type: 'protect_path', glob: 'db/migration/**' }];
  const t = new HarnessTurn({ request: 'db/migration/V1.sql 고쳐줘', changeRequest: true, rules });
  t.after({ kind: 'read', paths: ['db/migration/V1.sql'], key: 'r' }, true);
  const step: Step = { kind: 'edit', paths: ['db/migration/V1.sql'], key: 'e' };
  const d = t.before(step, () => true);
  assert.equal(d.action, 'ask');
  assert.equal(d.action === 'ask' && d.kind, 'protect');
  t.approved(d);
  assert.deepEqual(t.before(step, () => true), { action: 'run' });
});

// ---- 9-8 합격 케이스 ----------------------------------------------------------------------------
const CASES = path.join(REPO, 'eval', 'harness_cases');
for (const name of fs.readdirSync(CASES).filter((f) => f.endsWith('.json')).sort()) {
  const c = JSON.parse(fs.readFileSync(path.join(CASES, name), 'utf8'));
  test(`합격 케이스 ${name}: ${c.name}`, () => {
    const files = new Set<string>(c.files ?? []);
    const t = new HarnessTurn({ request: c.request, changeRequest: c.changeRequest, rules: withBuiltins(c.rules ?? []), currentFile: c.currentFile ?? '' });
    let last: Decision | undefined;
    c.ops.forEach((op: any, i: number) => {
      const where = `${name} #${i + 1} ${op.op}`;
      switch (op.op) {
        case 'before': {
          last = t.before(op.step, (r) => files.has(r));
          const e = op.expect;
          assert.equal(last.action, e.action, `${where}: ${JSON.stringify(last)}`);
          if (e.ruleId) assert.equal((last as any).ruleId, e.ruleId, where);
          if (e.kind) assert.equal((last as any).kind, e.kind, where);
          if (e.contains) assert.ok(((last as any).message ?? '').includes(e.contains), `${where}: ${JSON.stringify(last)}`);
          break;
        }
        case 'approve': if (last) t.approved(last); break;
        case 'after':
          t.after(op.step, op.ok, op.existed ?? []);
          for (const p of op.step.paths ?? []) if (op.ok && op.step.kind !== 'delete') files.add(p);
          break;
        case 'locate': {
          const hits = new Map<string, Set<string>>(Object.entries(op.hits ?? {}).map(([k, v]) => [k, new Set(v as string[])]));
          const d = decideTarget({ said: op.said ?? [], shown: op.shown ?? [], labels: op.labels ?? [], candidates: op.hits ? rankScreens(hits) : null });
          assert.equal(d.kind, op.expect, `${where}: ${JSON.stringify(d)}`);
          if (op.allow && (d.kind === 'lock' || d.kind === 'confirm')) t.allow(d.files);
          break;
        }
        case 'impact': t.addImpact(op.file, new Map(Object.entries(op.usages))); break;
        case 'write': t.noteWrite(op.file, op.intended, op.disk); break;
        case 'baseline': t.setBaseline(op.id, op.label, op.problems); break;
        case 'result': t.setResult(op.id, op.label, op.problems, op.output ?? ''); break;
        case 'forgetQueries': t.forgetQueries(); break;
        case 'review': t.setReview(op.violations); break;
        case 'finish': {
          const f = t.finish();
          const e = op.expect;
          assert.equal(f.kind, e.kind, `${where}: ${JSON.stringify(f)}`);
          const text = f.kind === 'feedback' ? f.text : f.kind === 'done' ? f.remaining.join('\n') : '';
          for (const s of e.contains ?? []) assert.ok(text.includes(s), `${where}: '${s}' 없음\n${text}`);
          for (const s of e.notContains ?? []) assert.ok(!text.includes(s), `${where}: '${s}' 있음\n${text}`);
          if (e.remaining !== undefined && f.kind === 'done') assert.equal(f.remaining.length, e.remaining, where);
          break;
        }
        default: assert.fail(`${where}: 모르는 op`);
      }
    });
  });
}
