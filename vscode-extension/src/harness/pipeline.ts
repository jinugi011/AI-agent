/**
 * 하네스 파이프라인 (docs/REFACTOR-PLAN.md 9-4) — 요청 하나의 상태와 결정. 순수 로직 (IntelliJ harness/Pipeline.kt 와 같은 규칙).
 *   ① 찾기   locate.ts 의 결정으로 요청 범위(allow)를 정한다
 *   ② 수정   before(): READ 전 수정 금지 · 금지 명령 · 보호 파일 · 범위 밖 파일 · 같은 조회/수정 반복 → 실행/차단/승인 요청
 *   ③ 검증   checks 결과를 기준선과 비교한 '새 오류' · 사용처 미확인 · 저장 확인 실패
 *   ④ 완료   finish(): 남은 실패를 [검사 결과] 한 블록으로 (이전 블록 교체) 최대 maxRounds 번 → 그래도 남으면 보고하고 끝
 * 파일 읽기·명령 실행·승인 같은 입출력은 호출하는 쪽(agent)이 하고, 결과만 여기에 알려 준다.
 */
import { newProblems, Problem } from './checks';
import { normPath } from './glob';
import { forbiddenBy, forbidMessage, guidelines, protectedBy, Rule } from './rules';
import { msg } from './spec';

export const FEEDBACK_PREFIX = '[검사 결과';

export interface Step {
  kind: string;
  /** 대상 파일 (작업 폴더 기준). MOVE 는 [원래, 새 위치] */
  paths?: string[];
  command?: string;
  /** 같은 호출인지 비교하는 키 (describeCall 등) */
  key: string;
}

export type Decision =
  | { action: 'run' }
  | { action: 'block'; message: string; ruleId?: string }
  | { action: 'ask'; kind: 'protect' | 'scope'; file: string; title: string; detail: string; deniedMessage: string; ruleId?: string };

export type Finish =
  | { kind: 'feedback'; text: string }
  | { kind: 'review' }
  | { kind: 'done'; remaining: string[] };

const QUERY = new Set(['read', 'list', 'grep', 'find', 'outline', 'symbol', 'refs', 'search', 'web', 'fetch', 'mcp']);
const FILE_CHANGE = new Set(['edit', 'write', 'delete', 'move']);

interface CheckState { label: string; baseline?: Problem[]; result?: Problem[]; output?: string; skipped?: string }

/** 요청·현재 파일에 이 파일 이름·경로·화면 ID 가 나오는지 (사용자가 직접 가리킨 파일) */
export function mentionedIn(rel: string, request: string, currentFile = ''): boolean {
  const p = normPath(rel).toLowerCase();
  const req = request.toLowerCase();
  const cur = normPath(currentFile).toLowerCase();
  if (cur && (cur === p || cur.endsWith('/' + p) || p.endsWith('/' + cur))) return true;
  const file = p.split('/').pop()!;
  const base = file.replace(/\.[^.]+$/, '');
  if (base.length >= 3 && req.includes(base)) return true;
  if (req.includes(p)) return true;
  return (request.match(/\b[A-Za-z]{2,5}\d{3,5}\b/g) ?? []).some((id) => file.includes(id.toLowerCase()));
}

export class HarnessTurn {
  readonly rules: Rule[];
  readonly maxRounds: number;
  private round = 0;
  private allowed = new Set<string>();
  private links = new Map<string, string[]>();
  private protectOk = new Set<string>();
  private read = new Set<string>();
  private visited = new Set<string>();
  private created = new Set<string>();
  private edited = new Set<string>();
  private queries = new Set<string>();
  private edits = new Set<string>();
  private impact = new Map<string, Set<string>>();
  private writes = new Map<string, string>();
  private checks = new Map<string, CheckState>();
  private noChangeSent = false;
  private reviewed = false;
  private violations: { id: string; text: string; reason: string }[] = [];
  /** 마지막 검증 이후 파일이 바뀌었는지 (true 면 끝내기 전에 검사를 다시 돌린다) */
  dirty = false;

  constructor(private readonly opts: { request: string; changeRequest: boolean; rules: Rule[]; currentFile?: string; maxRounds?: number }) {
    this.rules = opts.rules;
    this.maxRounds = opts.maxRounds ?? 3;
  }

  // ---- ① 범위 ----------------------------------------------------------------------------------
  allow(files: string[]) { for (const f of files) this.allowed.add(normPath(f)); }
  link(file: string, files: string[]) { this.links.set(normPath(file), files.map(normPath)); }
  addRequest(text: string) { this.opts.request = `${this.opts.request}\n${text}`; }

  inScope(rel: string): boolean {
    const p = normPath(rel);
    if (this.allowed.has(p) || this.edited.has(p) || this.impact.has(p)) return true;
    if (mentionedIn(p, this.opts.request, this.opts.currentFile)) return true;
    const roots = [...this.allowed, ...this.edited, ...[...this.visited].filter((f) => mentionedIn(f, this.opts.request, this.opts.currentFile))];
    return roots.some((r) => this.links.get(r)?.includes(p));
  }

  /** 새 파일: 범위 안 파일과 같은 폴더(또는 그 하위·상위)면 범위 안 */
  private nearScope(rel: string): boolean {
    const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
    const inside = [...this.allowed, ...this.edited, ...this.visited].filter((f) => this.inScope(f));
    return inside.some((f) => {
      const d = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '';
      return d === dir || dir.startsWith(d + '/') || d.startsWith(dir + '/') || (!d && !dir);
    });
  }

  // ---- ② 수정 ----------------------------------------------------------------------------------
  /** 도구를 실행하기 전에. exists: 그 파일이 지금 디스크에 있는지 */
  before(step: Step, exists: (rel: string) => boolean): Decision {
    if (step.kind === 'run' && step.command) {
      const r = forbiddenBy(step.command, this.rules);
      if (r) return { action: 'block', message: forbidMessage(r, step.command), ruleId: r.id };
    }
    if (QUERY.has(step.kind)) {
      if (this.queries.has(step.key)) return { action: 'block', message: msg('block.repeatQuery', { call: step.key }) };
      return { action: 'run' };
    }
    if (!FILE_CHANGE.has(step.kind)) return { action: 'run' };
    if (this.edits.has(step.key)) return { action: 'block', message: msg('block.repeatEdit', { call: step.key }) };
    for (const raw of step.paths ?? []) {
      const p = normPath(raw);
      const there = exists(p);
      if ((step.kind === 'edit' || (step.kind === 'write' && there)) && !this.read.has(p) && !this.created.has(p)) {
        return { action: 'block', message: msg('block.readFirst', { file: p }) };
      }
      const prot = protectedBy(p, this.rules);
      if (prot && !this.protectOk.has(p)) {
        const why = prot.why ? ` (${prot.why})` : '';
        return {
          action: 'ask', kind: 'protect', file: p, ruleId: prot.id,
          title: msg('ask.protect.title', { file: p }),
          detail: msg('ask.protect.detail', { id: prot.id, glob: prot.glob ?? '', why }),
          deniedMessage: msg('denied.protect', { id: prot.id, file: p }),
        };
      }
      if (this.opts.changeRequest && !this.inScope(p) && (there || !this.nearScope(p))) {
        return {
          action: 'ask', kind: 'scope', file: p,
          title: msg('ask.scope.title', { file: p }),
          detail: msg('ask.scope.detail', { file: p, reason: '' }),
          deniedMessage: msg('denied.scope', { file: p }),
        };
      }
    }
    return { action: 'run' };
  }

  /** 사용자가 승인한 ask */
  approved(d: Decision) {
    if (d.action !== 'ask') return;
    if (d.kind === 'protect') this.protectOk.add(d.file);
    else this.allowed.add(d.file);
  }

  /** 도구를 실행한 뒤. ok: 성공했는지 · existed: 실행 전에 파일이 있었는지 (path 순서대로) */
  after(step: Step, ok: boolean, existed: boolean[] = []) {
    if (!ok) return;
    if (QUERY.has(step.kind)) {
      this.queries.add(step.key);
      if (step.kind === 'read') {
        for (const p of (step.paths ?? []).map(normPath)) {
          this.read.add(p);
          this.visited.add(p);
          if (this.impact.has(p)) this.allowed.add(p); // 확인한 사용처는 함께 고쳐도 범위 안
          this.impact.delete(p);
        }
      }
      return;
    }
    if (!FILE_CHANGE.has(step.kind)) return;
    this.edits.add(step.key);
    this.queries.clear(); // 파일이 바뀌면 같은 조회도 결과가 달라질 수 있다
    this.dirty = true;
    (step.paths ?? []).map(normPath).forEach((p, i) => {
      this.edited.add(p);
      this.visited.add(p);
      this.impact.delete(p);
      if (step.kind === 'write') { this.read.add(p); if (!existed[i]) this.created.add(p); }
      if (step.kind === 'edit') this.read.add(p);
    });
  }

  /** 대화를 압축해 예전 조회 결과가 사라졌으면 같은 조회를 다시 허용 */
  forgetQueries() { this.queries.clear(); }

  /** 저장 확인: 보낸 내용과 디스크 내용 (null = 파일 없음) */
  noteWrite(rel: string, intended: string, disk: string | null) {
    const p = normPath(rel);
    const norm = (s: string) => s.replace(/\r\n/g, '\n').replace(/\s+$/, '');
    if (disk === null) this.writes.set(p, msg('write.missing'));
    else if (!disk.trim() && intended.trim()) this.writes.set(p, msg('write.empty'));
    else if (norm(disk) !== norm(intended)) this.writes.set(p, msg('write.mismatch'));
    else this.writes.delete(p);
  }

  // ---- ③ 검증 ----------------------------------------------------------------------------------
  /** 수정으로 바뀐 공개 정의를 쓰는 다른 파일 (확인 전까지 실패) */
  addImpact(changedFile: string, usagesByFile: Map<string, string[]>) {
    const self = normPath(changedFile);
    for (const [f, names] of usagesByFile) {
      const p = normPath(f);
      if (p === self || this.visited.has(p)) continue;
      const set = this.impact.get(p) ?? new Set<string>();
      names.forEach((n) => set.add(n));
      this.impact.set(p, set);
    }
  }

  pendingImpact(): string[] { return [...this.impact.keys()]; }

  hasBaseline(id: string): boolean { return this.checks.get(id)?.baseline !== undefined; }

  setBaseline(id: string, label: string, problems: Problem[]) {
    const s = this.checks.get(id) ?? { label };
    if (s.baseline === undefined) s.baseline = problems;
    this.checks.set(id, s);
  }

  setResult(id: string, label: string, problems: Problem[], output = '') {
    const s = this.checks.get(id) ?? { label };
    s.label = label;
    s.result = problems;
    s.output = output;
    s.skipped = undefined;
    this.checks.set(id, s);
  }

  setSkipped(id: string, label: string, reason: string) {
    const s = this.checks.get(id) ?? { label };
    s.skipped = reason;
    this.checks.set(id, s);
  }

  verified() { this.dirty = false; }

  /** 검사별 새 오류 */
  newProblems(): { id: string; label: string; problems: Problem[]; output: string }[] {
    const out: { id: string; label: string; problems: Problem[]; output: string }[] = [];
    for (const [id, s] of this.checks) {
      if (!s.result || s.skipped) continue;
      const fresh = newProblems(s.baseline ?? [], s.result);
      if (fresh.length) out.push({ id, label: s.label, problems: fresh, output: s.output ?? '' });
    }
    return out;
  }

  // ---- ④ 완료 ----------------------------------------------------------------------------------
  setReview(violations: { id: string; reason: string }[]) {
    this.reviewed = true;
    const byId = new Map(guidelines(this.rules).map((r) => [r.id, r.text ?? '']));
    this.violations = violations.filter((v) => byId.has(v.id)).map((v) => ({ id: v.id, text: byId.get(v.id)!, reason: v.reason }));
  }

  /** 계속 남는 실패 (고칠 때까지 매 라운드 다시 나옴) */
  private persistent(): string[] {
    const items: string[] = [];
    for (const c of this.newProblems()) {
      const located = c.problems.filter((p) => p.file);
      for (const p of located.slice(0, 12)) items.push(msg('feedback.problem', { check: c.label, file: p.file, line: p.line, message: p.message }));
      if (located.length > 12) items.push(msg('feedback.problemMore', { n: located.length - 12 }));
      const unlocated = c.problems.filter((p) => !p.file);
      if (unlocated.length) items.push(msg('feedback.check', { label: c.label, output: (c.output || unlocated.map((p) => p.message).join('\n')).slice(0, 2000) }));
    }
    for (const [f, names] of this.impact) items.push(msg('feedback.impact', { file: f, names: [...names].join(', ') }));
    for (const [f, problem] of this.writes) items.push(msg('feedback.write', { file: f, problem }));
    return items;
  }

  /** 모델이 도구 호출 없이 끝내려 할 때. 검사는 호출하는 쪽이 dirty 이면 먼저 다시 돌려 둔다. */
  finish(): Finish {
    const items = this.persistent();
    if (this.opts.changeRequest && !this.edited.size && !this.noChangeSent) {
      this.noChangeSent = true;
      items.push(msg('feedback.noChange', { request: this.opts.request.split('\n')[0].slice(0, 300) }));
    }
    for (const v of this.violations) items.push(msg('feedback.review', v));
    this.violations = [];
    if (!items.length) {
      if (!this.reviewed && this.edited.size && guidelines(this.rules).length) return { kind: 'review' };
      return { kind: 'done', remaining: [] };
    }
    if (this.round >= this.maxRounds) return { kind: 'done', remaining: this.persistent() };
    this.round++;
    return { kind: 'feedback', text: `${msg('feedback.header', { round: this.round, max: this.maxRounds })}\n${items.join('\n')}` };
  }

  /** 끝날 때 사용자에게 보여 줄 한 줄 요약 */
  report(remaining: string[]): { clean: boolean; text: string } {
    const ran = [...this.checks.values()].filter((s) => s.result && !s.skipped).map((s) => s.label);
    const skipped = [...this.checks.values()].filter((s) => s.skipped).map((s) => `${s.label}: ${s.skipped}`);
    const changed = [...this.edited];
    const lines: string[] = [];
    if (remaining.length) lines.push(msg('final.remaining', { n: remaining.length, list: remaining.join('\n') }));
    else if (ran.length) lines.push(msg('final.clean', { checks: ran.join(', ') }));
    if (skipped.length) lines.push(skipped.map((s) => `(건너뜀) ${s}`).join('\n'));
    if (changed.length) lines.push(msg('final.changed', { n: changed.length, files: changed.slice(0, 20).join(', ') }));
    return { clean: !remaining.length, text: lines.join('\n') };
  }

  get editedFiles(): string[] { return [...this.edited]; }
  get roundsUsed(): number { return this.round; }
}
