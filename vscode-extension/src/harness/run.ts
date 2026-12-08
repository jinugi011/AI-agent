/** 하네스 입출력 (VS Code): 규칙 불러오기 · 검사 실행 · IDE 진단 · 연결 파일 · 화면 찾기 검색. 결정은 pipeline/locate 가 한다. */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { backend } from '../clients';
import { loginPathEnv, proc, tscBin, which } from '../debugRunner';
import { runShell } from '../proc';
import { CheckPlan, failureTail, parseProblems, Problem } from './checks';
import { candidateFiles, importRefs, testGlobs, usersPattern } from './links';
import { decodeUnicode, i18nEntries, isI18nFile, rankScreens, ScreenCandidate } from './locate';
import { Rule, withBuiltins } from './rules';

const EXCLUDE = '**/{node_modules,.git,.yang,dist,build,target,.venv,venv,__pycache__,.next,Pods,.dart_tool,.gradle,models}/**';
const relOf = (root: vscode.Uri, u: vscode.Uri) => path.relative(root.fsPath, u.fsPath).replace(/\\/g, '/');
const existsAbs = (p: string) => { try { fs.accessSync(p); return true; } catch { return false; } };

// ---- 규칙 ---------------------------------------------------------------------------------------
let lastRules: { project: string; rules: Rule[] } | undefined;

/** 서버 규칙 + 기본 규칙. 서버가 안 되면 마지막으로 받은 규칙을 쓴다 (기본 규칙은 항상) */
export async function loadRules(project: string, fromContext?: Rule[]): Promise<Rule[]> {
  let rules = fromContext;
  if (!rules) {
    try {
      const res: any = await backend.get(`/api/rules?project=${encodeURIComponent(project)}`, 8000);
      rules = (res?.items ?? []) as Rule[];
    } catch {
      rules = lastRules?.project === project ? lastRules.rules : [];
    }
  }
  lastRules = { project, rules };
  return withBuiltins(rules);
}

/** 예전 형식(.yang/rules.json — 자동 저장된 선호·교훈)은 쓰지 않는다: 처음 한 번 rules.old.json 으로 이름만 바꾼다 */
export async function retireOldLocalRules(root: vscode.Uri): Promise<boolean> {
  const old = vscode.Uri.joinPath(root, '.yang', 'rules.json');
  try {
    await vscode.workspace.fs.stat(old);
  } catch {
    return false;
  }
  await vscode.workspace.fs.rename(old, vscode.Uri.joinPath(root, '.yang', 'rules.old.json'), { overwrite: true });
  return true;
}

// ---- 검사 실행 ------------------------------------------------------------------------------------
export interface CheckRun { problems: Problem[]; output: string; skipped?: string }

/** 명세의 특수 명령(@tsc 등)을 실제 실행 파일로 */
async function resolveCommand(root: string, plan: CheckPlan): Promise<[string, string[]] | string> {
  const win = process.platform === 'win32';
  const cwd = path.join(root, plan.dir);
  const files = plan.files.map((f) => (plan.dir === '.' ? f : path.posix.relative(plan.dir, f)));
  const args = plan.command.slice(1).flatMap((a) => (a === '{files}' ? files : [a]));
  const head = plan.command[0];
  switch (head) {
    case '@tsc': { const b = await tscBin(root, plan.dir) ?? await which('tsc'); return b ? [b, args] : 'tsc 가 없음'; }
    case '@gradle': {
      const w = path.join(cwd, win ? 'gradlew.bat' : 'gradlew');
      const b = existsAbs(w) ? w : await which('gradle');
      return b ? [b, args] : 'gradle 이 없음';
    }
    case '@maven': {
      const w = path.join(cwd, win ? 'mvnw.cmd' : 'mvnw');
      const b = existsAbs(w) ? w : await which('mvn');
      return b ? [b, args] : 'maven 이 없음';
    }
    case '@python': { const b = await which('python3') ?? await which('python'); return b ? [b, args] : 'python 이 없음'; }
    case '@dart-analyze': {
      let pub = '';
      try { pub = fs.readFileSync(path.join(cwd, 'pubspec.yaml'), 'utf8'); } catch { /* 없음 */ }
      const flutter = /\bflutter\s*:/.test(pub);
      const b = await which(flutter ? 'flutter' : 'dart');
      if (!b) return `${flutter ? 'flutter' : 'dart'} 가 없음`;
      return [b, flutter ? ['analyze', '--no-pub', '--no-fatal-infos', '--no-fatal-warnings'] : ['analyze', '--fatal-infos=false', '--fatal-warnings=false']];
    }
    default: { const b = await which(head); return b ? [b, args] : `${head} 가 없음`; }
  }
}

export async function runPlannedCheck(rootUri: vscode.Uri, plan: CheckPlan, signal: AbortSignal): Promise<CheckRun> {
  const root = rootUri.fsPath;
  const cmd = await resolveCommand(root, plan);
  if (typeof cmd === 'string') return { problems: [], output: '', skipped: `실행 도구 없음 (${cmd})` };
  const r = await proc(cmd[0], cmd[1], { cwd: path.join(root, plan.dir), env: await loginPathEnv(), timeoutMs: plan.timeoutSec * 1000, signal });
  if (r.timedOut) return { problems: [], output: r.out, skipped: `시간 초과 ${plan.timeoutSec}s` };
  const problems = parseProblems(plan.parser, r.out, plan.dir, root);
  // 실패했는데 위치를 못 찾음 → 위치 없는 실패 하나 (의존성·환경 문제일 수 있음: 출력 꼬리를 함께 보여 준다)
  if (r.code !== 0 && !problems.length) return { problems: [{ file: '', line: 0, message: '실패 (오류 위치를 찾지 못함)' }], output: failureTail(r.out) };
  return { problems, output: '' };
}

/** require_check 규칙: 작업 폴더 루트에서 셸로 실행, 종료 코드 0 이 아니면 실패 */
export async function runRuleCheck(root: vscode.Uri, rule: Rule, signal: AbortSignal): Promise<CheckRun> {
  const r = await runShell(rule.command!, root.fsPath, signal, 600_000);
  if (r.code === 0) return { problems: [], output: '' };
  return { problems: [{ file: '', line: 0, message: '실패' }], output: failureTail(r.output, 15) };
}

/** IDE 언어 서버 진단 (오류만 · 이 작업 폴더 안) — 빠르고 언어를 가리지 않는 기본 검사 */
export function ideProblems(root: vscode.Uri): Problem[] {
  const out: Problem[] = [];
  const base = root.fsPath.replace(/\\/g, '/');
  for (const [uri, diags] of vscode.languages.getDiagnostics()) {
    const f = uri.fsPath.replace(/\\/g, '/');
    if (!f.startsWith(base + '/') || /\/(node_modules|dist|build|out|target|\.git)\//.test(f)) continue;
    const rel = f.slice(base.length + 1);
    for (const d of diags) if (d.severity === vscode.DiagnosticSeverity.Error) out.push({ file: rel, line: d.range.start.line + 1, message: d.message.split('\n')[0].slice(0, 200) });
  }
  return out;
}

/** 바뀐 파일을 열어 언어 서버가 다시 분석할 시간을 준다 (최대 약 2.5초) */
export async function settleDiagnostics(root: vscode.Uri, rels: string[]): Promise<void> {
  await Promise.all(rels.slice(0, 30).map((r) => vscode.workspace.openTextDocument(vscode.Uri.joinPath(root, r)).then(() => undefined, () => undefined)));
  let last = '';
  for (let i = 0, stable = 0; i < 10 && stable < 2; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const now = JSON.stringify(ideProblems(root).length);
    stable = now === last ? stable + 1 : 0;
    last = now;
  }
}

// ---- 연결 파일 (요청 범위) -------------------------------------------------------------------------
const CODE_GLOB = '**/*.{ts,tsx,js,jsx,mjs,vue,svelte,java,kt}';

/** 이 파일이 import 하는 프로젝트 파일 · 이 파일을 쓰는 곳 · 테스트 */
export async function linkedFiles(root: vscode.Uri, relPath: string, text: string, signal: AbortSignal): Promise<string[]> {
  const rel = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const files: string[] = [];
  for (const ref of importRefs(text, rel)) {
    if (signal.aborted || files.length >= 12) break;
    if (ref.kind === 'rel') {
      const hit = candidateFiles(ref).find((c) => existsAbs(path.join(root.fsPath, c)));
      if (hit) files.push(hit);
    } else {
      const found = await vscode.workspace.findFiles(new vscode.RelativePattern(root, `**/${ref.target}.{java,kt}`), EXCLUDE, 1);
      if (found[0]) files.push(relOf(root, found[0]));
    }
  }
  const base = path.posix.basename(rel).replace(/\.[^.]+$/, '');
  const key = base === 'index' ? path.posix.basename(path.posix.dirname(rel)) : base;
  const re = new RegExp(usersPattern(rel), 'm');
  let users = 0;
  for (const u of await vscode.workspace.findFiles(new vscode.RelativePattern(root, CODE_GLOB), EXCLUDE, 60000)) {
    if (signal.aborted || users >= 20) break;
    const r = relOf(root, u);
    if (r === rel) continue;
    let t: string;
    try {
      const bytes = await vscode.workspace.fs.readFile(u);
      if (bytes.length > 800_000) continue;
      t = Buffer.from(bytes).toString('utf8');
    } catch { continue; }
    if (t.includes(key) && re.test(t)) { files.push(r); users++; }
  }
  for (const g of testGlobs(rel)) {
    for (const f of await vscode.workspace.findFiles(new vscode.RelativePattern(root, g), EXCLUDE, 3)) files.push(relOf(root, f));
  }
  return [...new Set(files)];
}

// ---- 화면 찾기 검색 (스크린샷 글자 → 프로젝트 파일) ---------------------------------------------------
const SCREEN_GLOB = '**/*.{ts,tsx,js,jsx,vue,svelte,jsp,html,htm,xml,properties,json,yml,yaml}';

export async function searchScreens(root: vscode.Uri, labels: string[], signal: AbortSignal): Promise<ScreenCandidate[]> {
  const hits = new Map<string, Set<string>>(labels.map((l) => [l, new Set<string>()]));
  const keyLabels = new Map<string, Set<string>>(); // i18n 키 → 그 값에 들어 있는 화면 글자
  const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(root, SCREEN_GLOB), EXCLUDE, 80000);
  const codeFiles: [string, vscode.Uri][] = [];
  for (const u of uris) {
    if (signal.aborted) break;
    const rel = relOf(root, u);
    if (/(^|\/)(package-lock|yarn\.lock|pnpm-lock)|\.min\.|(^|\/)(static\/(lib|libs|vendor|plugins)|bin\/(main|test))\//.test(rel)) continue;
    let text: string;
    try {
      const b = await vscode.workspace.fs.readFile(u);
      if (b.length > 2_000_000) continue;
      text = Buffer.from(b).toString('utf8');
    } catch { continue; }
    if (isI18nFile(rel)) {
      for (const [key, value] of i18nEntries(text)) {
        for (const l of labels) {
          if (value === l || (l.length >= 3 && value.includes(l))) {
            const s = keyLabels.get(key) ?? new Set<string>();
            s.add(l);
            keyLabels.set(key, s);
          }
        }
      }
      continue;
    }
    if (/\.(json|ya?ml|properties)$/i.test(rel)) continue;
    codeFiles.push([rel, u]);
    const t = text.includes('\\u') ? decodeUnicode(text) : text;
    for (const l of labels) if (t.includes(l)) hits.get(l)!.add(rel);
  }
  const keys = [...keyLabels.keys()].filter((k) => k.length >= 4 && /[.\-_]/.test(k)).slice(0, 400);
  if (keys.length) {
    for (const [rel, u] of codeFiles) {
      if (signal.aborted) break;
      let text: string;
      try { text = Buffer.from(await vscode.workspace.fs.readFile(u)).toString('utf8'); } catch { continue; }
      for (const k of keys) {
        if (!text.includes(k)) continue;
        for (const l of keyLabels.get(k) ?? []) hits.get(l)!.add(rel);
      }
    }
  }
  for (const [l, f] of [...hits]) if (!f.size) hits.delete(l);
  return rankScreens(hits);
}

export async function screenFileExists(root: vscode.Uri, id: string): Promise<boolean> {
  return (await vscode.workspace.findFiles(new vscode.RelativePattern(root, `**/*${id}*`), EXCLUDE, 1)).length > 0;
}
