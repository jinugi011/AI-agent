/** 검증 단계(③)의 프로젝트 검사: 바꾼 파일 → (프로필, 폴더) 계획 · 출력 → 오류 목록. 순수 로직 (harness/spec/README.md). */
import { Profile, spec } from './spec';

export interface CheckPlan { profile: string; label: string; dir: string; files: string[]; command: string[]; timeoutSec: number; parser: string }
export interface Problem { file: string; line: number; message: string }

const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const join = (a: string, b: string) => (a ? `${a}/${b}` : b);

/** 파일의 폴더에서 루트까지 (가까운 순) */
function ancestors(file: string): string[] {
  const out: string[] = [];
  for (let d = dirOf(file); ; d = dirOf(d)) {
    out.push(d);
    if (!d) break;
  }
  return out;
}

export function planChecks(changed: string[], exists: (rel: string) => boolean, profiles: Profile[] = spec().profiles): CheckPlan[] {
  const out = new Map<string, CheckPlan>();
  for (const raw of changed) {
    const file = raw.replace(/\\/g, '/').replace(/^\.\//, '');
    const ext = (file.split('.').pop() ?? '').toLowerCase();
    const cands = profiles.filter((p) => p.exts.includes(ext) && !(p.exclude && new RegExp(p.exclude, 'i').test(file)));
    if (!cands.length) continue;
    const dirs = ancestors(file);
    let pick: { p: Profile; dir: string } | undefined;
    // 1) 래퍼(markers): 가장 바깥
    for (const d of [...dirs].reverse()) {
      const p = cands.find((c) => c.markers.some((m) => exists(join(d, m))));
      if (p) { pick = { p, dir: d }; break; }
    }
    // 2) 가장 가까운 표시 파일
    if (!pick) {
      for (const d of dirs) {
        const p = cands.find((c) => c.nearest.some((m) => exists(join(d, m))));
        if (p) { pick = { p, dir: d }; break; }
      }
    }
    // 3) 루트 대체
    if (!pick) {
      const p = cands.find((c) => c.rootFallback);
      if (p) pick = { p, dir: '' };
    }
    if (!pick) continue;
    const dir = pick.dir || '.';
    const key = `${pick.p.id}:${dir}`;
    const plan = out.get(key) ?? { profile: pick.p.id, label: `${pick.p.label} (${dir})`, dir, files: [], command: pick.p.command, timeoutSec: pick.p.timeoutSec, parser: pick.p.parser };
    if (!plan.files.includes(file)) plan.files.push(file);
    out.set(key, plan);
  }
  return [...out.values()];
}

export function parseProblems(parser: string, output: string, dir: string, rootAbs: string): Problem[] {
  const rules = spec().parsers[parser] ?? [];
  const root = rootAbs.replace(/\\/g, '/').replace(/\/$/, '');
  const norm = (p: string) => {
    let f = p.trim().replace(/^file:\/\//, '').replace(/\\/g, '/');
    if (root && f.toLowerCase().startsWith(root.toLowerCase() + '/')) f = f.slice(root.length + 1);
    else if (!/^([a-zA-Z]:)?\//.test(f) && dir && dir !== '.') f = `${dir}/${f.replace(/^\.\//, '')}`;
    return f.replace(/^\.\//, '');
  };
  const text = output.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const seen = new Set<string>();
  const out: Problem[] = [];
  const push = (file: string, line: number, message: string) => {
    const f = norm(file);
    const m = message.trim();
    const k = `${f}:${line}:${m.slice(0, 60)}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ file: f, line, message: m });
  };
  for (const r of rules) {
    if (r.multiline) {
      for (const m of text.matchAll(new RegExp(r.re, 'gm'))) push(m[r.file], +m[r.line], m[r.msg]);
      continue;
    }
    const re = new RegExp(r.re);
    const extra = r.extra ? new RegExp(r.extra, 'i') : undefined;
    lines.forEach((l, i) => {
      const m = re.exec(l);
      if (!m) return;
      const more = extra ? lines.slice(i + 1, i + 5).filter((x) => extra.test(x)).map((x) => x.trim()).join(' · ') : '';
      push(m[r.file], +m[r.line], m[r.msg] + (more ? ` (${more})` : ''));
    });
  }
  return out;
}

/** 새 오류: 기준선에 없던 것 (키 = 파일 + 메시지, 같은 키가 늘어난 만큼) */
export function newProblems(before: Problem[], after: Problem[]): Problem[] {
  const count = new Map<string, number>();
  const key = (p: Problem) => `${p.file.toLowerCase()}\u0000${p.message}`;
  for (const p of before) count.set(key(p), (count.get(key(p)) ?? 0) + 1);
  const out: Problem[] = [];
  for (const p of after) {
    const n = count.get(key(p)) ?? 0;
    if (n > 0) count.set(key(p), n - 1);
    else out.push(p);
  }
  return out;
}

/** 실패 출력 꼬리 (오류 위치를 못 찾은 실패: 의존성·환경 문제 등) */
export function failureTail(output: string, n = 8): string {
  return output.split(/\r?\n/).map((l) => l.trimEnd())
    .filter((l) => l.trim() && !/^\s*(at |> Task|BUILD FAILED in|Run with --|Get more help|\* Try|\* Get)/.test(l)).slice(-n).join('\n');
}
