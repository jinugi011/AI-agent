/** 도구 실행기: 모델이 요청한 도구를 VS Code 안에서 실행하고, 결과 텍스트를 모델에게 돌려준다. */
import { ApprovalKind, cleansIgnored, dangerDetail, destructiveCommand, needsInstallApproval, runMayChangeWorkspace, runVerificationKind, TurnVerification, verificationOutcome } from './agentWorkflow';
import { isLongRunning } from './runkit';
import { runServer, runShell } from './proc';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { skipUsageFile } from './harness/impact';
import { extractOutline, formatGrep, scoreFileMatch } from './grepFormat';
import { editedRegions, editedSpans } from './editspan';
import { proposeRule } from './harness/ruleflow';
import * as vscode from 'vscode';
import { backend, isRemote } from './clients';
import { applyVerifiedEdit, lineDiffStats, readSpan, ReadSpan, ToolCall } from './protocol';
import { runCheck, runPlay } from './debugRunner';
import { isDirListing, isReadOnlyGit, keptRatio, pickStyleSibling } from './wsinfo';
import { listDir } from './workspace';
import { commandTimeout, installFailureHint, projectLocalInstall, updatesTestBaseline } from './devkit';
import { analyzeProject, ensureRemoteIndex, remoteProjectName } from './remoteIndex';
import { listFiles } from './debugRunner';

const EXCLUDE = '**/{node_modules,.git,.yang,dist,build,target,.venv,venv,__pycache__,.next,Pods,.dart_tool,.gradle,models}/**';
const MAX_READ = 24_000; // 큰 파일 하나가 대화 예산을 다 쓰지 않게 (나머지는 줄 범위로)
const MAX_OUT = 8_000;

export type UiEvent =
  | { type: 'tool'; id: string; title: string; status: 'running' | 'done' | 'error' | 'denied'; detail?: string; diff?: { path: string; added: number; removed: number }; images?: string[] }
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; text: string }
  | { type: 'index-progress'; id: string; text: string; active: boolean };

export interface ToolHost {
  root: vscode.Uri;
  repoName: string;
  signal: AbortSignal;
  approve(kind: ApprovalKind, title: string, detail: string): Promise<boolean>;
  emit(ev: UiEvent): void;
  checkpoint: Checkpoint;
  verification?: TurnVerification;
}

/** 대화 턴 단위 변경 기록: 원본 스냅샷으로 diff 표시·되돌리기. */
export class Checkpoint {
  readonly originals = new Map<string, string | null>(); // fsPath → 원본(null = 새 파일)
  readonly binaries = new Map<string, Uint8Array>();     // 이미지 등 바이너리 원본
  readonly moves: [string, string][] = [];
  readonly readPaths = new Set<string>();     // 이번 턴에 READ 한 파일 (스타일 기준 확인용)
  readonly reads = new Map<string, { text: string; disk: string; spans: ReadSpan[] }>();
  readonly styleChecked = new Set<string>();  // 스타일 확인을 이미 한 새 파일
  readonly overwriteOk = new Set<string>();   // 전체 재작성 경고를 이미 한 파일 (두 번째는 허용)               // 이동 기록 [원래, 새] (되돌릴 때 역순으로)

  record(uri: vscode.Uri, before: string | null) {
    if (!this.originals.has(uri.fsPath)) this.originals.set(uri.fsPath, before);
  }

  /** 바이너리 파일(이미지) 원본 기록: null = 새 파일 */
  recordBinary(uri: vscode.Uri, before: Uint8Array | null) {
    if (this.originals.has(uri.fsPath)) return;
    this.originals.set(uri.fsPath, before === null ? null : '');
    if (before) this.binaries.set(uri.fsPath, before);
  }

  async revert(): Promise<string[]> {
    const reverted: string[] = [];
    for (const [from, to] of [...this.moves].reverse()) {
      await vscode.workspace.fs.rename(vscode.Uri.file(to), vscode.Uri.file(from), { overwrite: false }).then(undefined, () => undefined);
      reverted.push(from);
    }
    this.moves.length = 0;
    for (const [fsPath, before] of this.originals) {
      const uri = vscode.Uri.file(fsPath);
      if (before === null) {
        await vscode.workspace.fs.delete(uri, { useTrash: true }).then(undefined, () => undefined);
      } else if (this.binaries.has(fsPath)) {
        await vscode.workspace.fs.writeFile(uri, this.binaries.get(fsPath)!);
      } else {
        await writeDocument(uri, before);
      }
      reverted.push(fsPath);
    }
    this.originals.clear();
    this.binaries.clear();
    return reverted;
  }
}

/** 원본 내용 제공자 (diff 왼쪽): localagent-orig:/<fsPath>?<checkpointId> */
export class OriginalContentProvider implements vscode.TextDocumentContentProvider {
  static scheme = 'localagent-orig';
  private store = new Map<string, string>();

  put(key: string, content: string) {
    this.store.set(key, content);
  }
  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.store.get(uri.query) ?? '';
  }
}

/** 모델이 쓴 경로를 작업 폴더 기준 상대 경로로 정리: Godot 의 res:// · 앞의 / · 작업 폴더 절대 경로 · 역슬래시 · 따옴표 */
export function cleanRel(rootPath: string, rel: string): string {
  let r = rel.trim().replace(/^[`'"]+|[`'"]+$/g, '').replace(/^(res|user):\/\//i, '').split('\\').join('/');
  const rootN = rootPath.split('\\').join('/').replace(/\/+$/, '');
  if (r.toLowerCase().startsWith(rootN.toLowerCase() + '/')) r = r.slice(rootN.length + 1);
  else if (!/^[a-zA-Z]:\//.test(r)) r = r.replace(/^(\.\/|\/)+/, '');
  return r || '.';
}

export function resolveInRoot(root: vscode.Uri, rel: string): vscode.Uri {
  rel = cleanRel(root.fsPath, rel);
  const abs = path.resolve(root.fsPath, rel);
  const relToRoot = path.relative(root.fsPath, abs);
  if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
    throw new Error(`워크스페이스 밖 경로는 사용할 수 없습니다: ${rel}`);
  }
  if (relToRoot.split(path.sep).includes('.git')) throw new Error('.git 내부는 수정할 수 없습니다');
  return vscode.Uri.file(abs);
}

export async function readText(uri: vscode.Uri): Promise<string | null> {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === uri.fsPath);
  if (open) return open.getText(); // 저장 안 된 편집 내용까지 포함
  try {
    return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
  } catch {
    return null;
  }
}

function diskVersion(uri: vscode.Uri): string {
  try {
    const stat = fs.statSync(uri.fsPath, { bigint: true });
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  } catch (error: any) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}

/**
 * 파일 쓰기: 에디터에 열린 문서와 어긋나지 않게 WorkspaceEdit 로 적용·저장한 뒤, 디스크 내용을 다시 읽어 확인한다.
 * 예전에는 applyEdit/save 실패를 확인하지 않아 "완료"라고 하고도 파일이 비어 있거나 그대로인 일이 있었다
 * (특히 새 파일: createFile 의 contents 가 무시되면 빈 파일만 생김) → 다르면 디스크에 직접 쓰고, 그래도 다르면 오류.
 */
async function writeDocument(uri: vscode.Uri, content: string, expected?: { text: string | null; disk: string; beforeWrite: () => void }): Promise<void> {
  if (expected) {
    const edit = new vscode.WorkspaceEdit();
    if (expected.text === null) {
      await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(uri.fsPath)));
      if (diskVersion(uri) !== expected.disk || await readText(uri) !== null) throw new Error('파일이 생성되었습니다. READ로 다시 확인하세요.');
      edit.createFile(uri, { overwrite: false, contents: new TextEncoder().encode(content) });
      expected.beforeWrite();
      if (!await vscode.workspace.applyEdit(edit)) throw new Error('새 파일을 만들 수 없습니다.');
    } else {
      const doc = await vscode.workspace.openTextDocument(uri);
      if (doc.getText() !== expected.text || diskVersion(uri) !== expected.disk) throw new Error('파일이 변경되었습니다. READ로 다시 확인하세요.');
      edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(expected.text.length)), content);
      expected.beforeWrite();
      if (!await vscode.workspace.applyEdit(edit) || !await doc.save()) throw new Error('에디터에서 파일을 저장하지 못했습니다.');
    }
    const saved = await vscode.workspace.fs.readFile(uri);
    if (Buffer.from(saved).toString('utf8').replace(/\r\n/g, '\n') !== content.replace(/\r\n/g, '\n')) throw new Error('저장된 내용이 패치와 다릅니다. READ로 다시 확인하세요.');
    return;
  }
  const norm = (t: string | null) => (t ?? '').replace(/\r\n/g, '\n');
  const want = norm(content);
  try {
    const exists = (await readText(uri)) !== null;
    const edit = new vscode.WorkspaceEdit();
    if (!exists) {
      await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(uri.fsPath)));
      edit.createFile(uri, { overwrite: true, contents: new TextEncoder().encode(content) });
      await vscode.workspace.applyEdit(edit);
    } else {
      const doc = await vscode.workspace.openTextDocument(uri);
      edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), content);
      if (await vscode.workspace.applyEdit(edit)) await doc.save();
    }
  } catch { /* 아래에서 확인 후 직접 쓴다 */ }
  // 편집기 버퍼가 아니라 실제 디스크를 확인한다 (열린 문서만 바뀌고 저장이 안 된 경우를 잡기 위해)
  const fs = require('fs') as typeof import('fs');
  const onDisk = () => { try { return fs.readFileSync(uri.fsPath, 'utf8'); } catch { return null; } };
  if (norm(onDisk()) === want) return;
  try {
    await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(uri.fsPath)));
    await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf8'));
  } catch { /* Node fs 로 다시 */ }
  if (norm(onDisk()) === want) { await syncOpenDoc(uri); return; }
  await nodeWrite(uri.fsPath, content);
  if (norm(onDisk()) !== want) throw new Error(`파일 저장 실패: ${uri.fsPath}\n${permissionHelp('')}`);
  await syncOpenDoc(uri);
}

// ---- 운영체제별 쓰기 권한 확인 · 복구 (필요하면 사용자 승인 후 권한 부여) ------------------------------------
let permHost: ToolHost | null = null; // 지금 도구를 실행 중인 세션 (권한 복구 승인을 받기 위해)
const permAsked = new Set<string>();
const osName = () => (process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux');

export function permissionHelp(code: string): string {
  if (process.platform === 'win32') {
    return `Windows 에서 쓰기가 막혔습니다${code ? ` (${code})` : ''}. 확인할 것: ① 파일/폴더 '읽기 전용' 속성 ② Windows 보안 → 랜섬웨어 방지 → '제어된 폴더 액세스'가 켜져 있으면 Code.exe 허용 ` +
      '③ 백신·OneDrive 동기화가 파일을 잠그고 있는지 ④ 폴더가 다른 계정(관리자) 소유인지 → VS Code 를 그 계정으로 실행하거나 폴더 권한 변경';
  }
  return `${osName()} 에서 쓰기가 막혔습니다${code ? ` (${code})` : ''}. 폴더 소유자·권한(ls -l)을 확인하세요${process.platform === 'darwin' ? ' · 시스템 설정 → 개인정보 보호 및 보안 → 전체 디스크 접근 권한에 VS Code 추가' : ''}.`;
}

/** 권한 부여 명령 (현재 사용자에게 쓰기 권한) — 승인 후 실행 */
function permissionFixCommand(target: string, dir: string): string {
  if (process.platform === 'win32') {
    return `if (Test-Path -LiteralPath '${target}') { attrib -R '${target}' }; attrib -R '${dir}'; icacls '${dir}' /grant "$($env:USERNAME):(OI)(CI)M"`;
  }
  return `chmod u+w '${dir}'${target !== dir ? ` && ([ ! -e '${target}' ] || chmod u+w '${target}')` : ''}`;
}

async function fixPermission(file: string, code: string): Promise<boolean> {
  const host = permHost;
  const dir = path.dirname(file);
  if (!host || permAsked.has(dir)) return false;
  permAsked.add(dir);
  const cmd = permissionFixCommand(file, dir);
  const ok = await host.approve('run', `쓰기 권한 복구 (${osName()})`,
    `${osName()} 에서 '${file}' 에 쓸 권한이 없습니다 (${code}).\n현재 사용자에게 쓰기 권한을 주고 다시 저장할까요?\n명령: ${cmd}`);
  if (!ok) return false;
  const r = await runShell(cmd, host.root.fsPath, host.signal, 30_000);
  host.emit({ type: 'tool', id: `perm${Date.now()}`, title: `쓰기 권한 복구 (${osName()})`, status: r.code === 0 ? 'done' : 'error', detail: r.output.slice(-2000) });
  return true;
}

/** Node fs 로 직접 쓴다: 잠김(EBUSY)은 잠시 뒤 재시도, 권한(EPERM/EACCES)은 승인 받아 복구 후 재시도 */
async function nodeWrite(file: string, content: string): Promise<void> {
  const fs = require('fs') as typeof import('fs');
  for (let attempt = 0; ; attempt++) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, 'utf8');
      return;
    } catch (e: any) {
      const code = String(e?.code ?? '');
      if ((code === 'EBUSY' || code === 'EAGAIN') && attempt < 5) { await new Promise((r) => setTimeout(r, 400)); continue; } // Godot·백신이 잠시 잡고 있음
      if ((code === 'EPERM' || code === 'EACCES') && attempt < 3 && (await fixPermission(file, code))) continue;
      throw new Error(`파일 저장 실패 (${code || e?.message}): ${file}\n${permissionHelp(code)}`);
    }
  }
}

/** 요청을 시작할 때 작업 폴더에 실제로 쓸 수 있는지 확인 (운영체제별). 막혀 있으면 승인 받아 권한 복구를 시도. 문제 없으면 '' */
export async function preflightWrite(host: ToolHost): Promise<string> {
  const fs = require('fs') as typeof import('fs');
  const probe = path.join(host.root.fsPath, `.yang-write-test-${process.pid}`);
  const tryWrite = () => {
    try { fs.writeFileSync(probe, 'ok', 'utf8'); const ok = fs.readFileSync(probe, 'utf8') === 'ok'; fs.unlinkSync(probe); return ok ? '' : 'MISMATCH'; }
    catch (e: any) { return String(e?.code ?? e?.message ?? 'ERR'); }
  };
  let code = tryWrite();
  if (!code) return '';
  permHost = host;
  if ((code === 'EPERM' || code === 'EACCES') && (await fixPermission(probe, code))) code = tryWrite();
  return code ? `작업 폴더(${host.root.fsPath})에 파일을 쓸 수 없습니다 · ${osName()} · ${code}\n${permissionHelp(code)}` : '';
}

/** 디스크에 직접 쓴 뒤, 같은 파일이 편집기에 열려 있으면 디스크 내용으로 다시 읽게 한다 (옛 버퍼가 덮어쓰지 않게) */
async function syncOpenDoc(uri: vscode.Uri): Promise<void> {
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === uri.fsPath);
  if (!doc) return;
  if (doc.isDirty) {
    const text = require('fs').readFileSync(uri.fsPath, 'utf8');
    const e = new vscode.WorkspaceEdit();
    e.replace(doc.uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), text);
    if (await vscode.workspace.applyEdit(e)) await doc.save();
  }
}

function truncate(s: string, max = MAX_OUT): string {
  return s.length <= max ? s : `${s.slice(0, max / 2)}\n…(${s.length - max}자 생략)…\n${s.slice(-max / 2)}`;
}

/** 운영체제에 맞는 셸: Windows → PowerShell(UTF-8 출력), macOS/Linux → 로그인 셸 (PATH 를 제대로 잡기 위해) */
export { shellCommand, stopAllServers, runningServers } from './proc';

let seq = 0;

export async function executeTool(call: ToolCall, host: ToolHost, diffProvider: OriginalContentProvider): Promise<string> {
  permHost = host;
  const id = `t${Date.now()}-${seq++}`;
  const emit = (title: string, status: 'running' | 'done' | 'error' | 'denied', extra: Partial<Extract<UiEvent, { type: 'tool' }>> = {}) =>
    host.emit({ type: 'tool', id, title, status, ...extra });

  // 원격 모드: 서버(맥)의 엔진을 켜고 끄는 기능은 쓸 수 없다
  const serverSide = call.kind === 'model' && ['start', 'stop', '3d', '2d', 'off'].includes(call.action);
  if (isRemote() && serverSide) {
    emit(`${call.kind}`, 'denied', { detail: '원격 모드에서는 사용할 수 없음' });
    return `[${call.kind.toUpperCase()}] 원격 모드에서는 사용할 수 없습니다 (서버에서 코드를 실행/설정하는 기능은 보안상 차단). ` +
      '대신 이 PC 에서 READ/EDIT/RUN 으로 직접 구현·테스트하세요.';
  }
  try {
    switch (call.kind) {
      case 'read': {
        const uri = resolveInRoot(host.root, call.path);
        const disk = diskVersion(uri);
        const text = await readText(uri);
        if (text === null) {
          // 폴더를 READ 하면 '파일 없음' 대신 폴더 목록 (모델이 test/ 같은 폴더를 READ 하는 일이 잦다)
          const dirRel = call.path.replace(/\/+$/, '');
          if (fs.existsSync(uri.fsPath) && fs.statSync(uri.fsPath).isDirectory()) {
            const items = await listDir(host.root, dirRel === '.' ? '' : dirRel);
            emit(`List ${dirRel}/`, 'done', { detail: `폴더 · ${items.length}개` });
            return `[READ ${call.path}] 폴더입니다 — 대신 목록을 보여 줍니다 (파일은 READ 경로/파일명).\n[LIST ${dirRel}] ${items.length}개 (폴더는 / 로 끝남)\n${items.join('\n')}`;
          }
          emit(`Read ${call.path}`, 'error', { detail: '파일 없음' });
          return `[READ ${call.path}] 파일이 없습니다. 경로를 모르면 FIND 이름 또는 LIST 폴더 로 찾으세요.`;
        }
        if (diskVersion(uri) !== disk) return `[READ ${call.path}] 실패: 읽는 중 변경되었습니다. 다시 READ 하세요.`;
        const excerpt = readSpan(text, call.start, call.end, MAX_READ);
        const previous = host.checkpoint.reads.get(uri.fsPath);
        const spans = previous?.text === text && previous.disk === disk ? [...previous.spans, excerpt.span] : [excerpt.span];
        host.checkpoint.reads.set(uri.fsPath, { text, disk, spans });
        host.checkpoint.readPaths.add(call.path.replace(/^\.?\//, ''));
        const bodyLines = excerpt.body.split('\n');
        const pad = String(excerpt.endLine).length;
        const numbered = bodyLines.map((l, i) => `${String(excerpt.startLine + i).padStart(Math.max(4, pad))}| ${l}`).join('\n');
        emit(`Read ${call.path}`, 'done', { detail: `${bodyLines.length}줄 / 전체 ${excerpt.totalLines}줄` });
        return `[READ ${call.path} lines ${excerpt.startLine}-${excerpt.endLine} / total ${excerpt.totalLines}]\n${numbered}${excerpt.truncated ? `\n…(잘림: 나머지 줄은 <<<READ ${call.path}:${excerpt.endLine + 1}-${Math.min(excerpt.totalLines, excerpt.endLine + 200)}>>> 또는 OUTLINE 으로 확인하세요)` : ''}`;
      }

      case 'find': {
        emit(`Find "${call.query}"`, 'running');
        const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(host.root, '**/*'), EXCLUDE, 60000);
        const scored: [number, string][] = [];
        for (const u of uris) {
          const rel = path.relative(host.root.fsPath, u.fsPath).replace(/\\/g, '/');
          const sc = scoreFileMatch(rel, call.query);
          if (sc > 0) scored.push([sc, rel]);
        }
        scored.sort((a, b) => b[0] - a[0] || a[1].localeCompare(b[1]));
        const top = scored.slice(0, 30).map(([, r]) => r);
        emit(`Find "${call.query}"`, 'done', { detail: `${top.length}개` });
        if (!top.length) return `[FIND ${call.query}] 일치하는 파일이 없습니다. 키워드를 줄이거나 LIST . 으로 폴더 구조를 확인하세요.`;
        return `[FIND ${call.query}] ${scored.length}개 중 상위 ${top.length}개\n${top.join('\n')}`;
      }

      case 'outline': {
        const uri = resolveInRoot(host.root, call.path);
        const text = await readText(uri);
        if (text === null) {
          emit(`Outline ${call.path}`, 'error', { detail: '파일 없음' });
          return `[OUTLINE ${call.path}] 파일이 없습니다. FIND 로 정확한 경로를 찾으세요.`;
        }
        const totalLines = text.replace(/\r\n/g, '\n').split('\n').length;
        const items: string[] = [];
        try {
          const syms = await vscode.commands.executeCommand<(vscode.DocumentSymbol | vscode.SymbolInformation)[]>(
            'vscode.executeDocumentSymbolProvider', uri,
          );
          const walk = (list: vscode.DocumentSymbol[], depth = 0) => {
            for (const s of list) {
              if (items.length >= 120) return;
              const ln = s.selectionRange.start.line + 1;
              const endLn = s.range.end.line + 1;
              const kind = vscode.SymbolKind[s.kind] ?? '';
              items.push(`${String(ln).padStart(4)}| ${'  '.repeat(depth)}${s.name} (${kind}, L${ln}-${endLn})`);
              if (s.children?.length && depth < 2) walk(s.children, depth + 1);
            }
          };
          if (syms?.length) {
            if ('selectionRange' in syms[0]) walk(syms as vscode.DocumentSymbol[]);
            else {
              for (const s of (syms as vscode.SymbolInformation[]).slice(0, 120)) {
                const ln = s.location.range.start.line + 1;
                items.push(`${String(ln).padStart(4)}| ${s.name} (${vscode.SymbolKind[s.kind] ?? ''})`);
              }
            }
          }
        } catch { /* LSP 미지원 언어는 정규식 폴백 */ }
        const resultLines = items.length ? items : extractOutline(text, call.path);
        emit(`Outline ${call.path}`, 'done', { detail: `${resultLines.length}개 심볼 · ${totalLines}줄` });
        if (!resultLines.length) return `[OUTLINE ${call.path}] (전체 ${totalLines}줄 · 추출된 심볼 없음 — READ ${call.path}:1-120 으로 직접 확인하세요)`;
        return `[OUTLINE ${call.path}] 총 ${totalLines}줄 · 심볼 ${resultLines.length}개\n${resultLines.join('\n')}`;
      }

      case 'symbol': {
        emit(`Symbol ${call.name}`, 'running');
        const out: string[] = [];
        const seenLoc = new Set<string>();
        const rootNorm = host.root.fsPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        try {
          const syms = await vscode.commands.executeCommand<vscode.SymbolInformation[]>(
            'vscode.executeWorkspaceSymbolProvider', call.name,
          );
          for (const s of syms ?? []) {
            const fp = s.location.uri.fsPath.replace(/\\/g, '/');
            if (!fp.toLowerCase().startsWith(rootNorm + '/')) continue;
            const rel = fp.slice(rootNorm.length + 1);
            if (/(^|\/)(node_modules|\.git|\.yang|dist|build|target)\//.test(rel)) continue;
            const ln = s.location.range.start.line + 1;
            const key = `${rel}:${ln}`;
            if (seenLoc.has(key)) continue;
            seenLoc.add(key);
            out.push(`${rel}:${ln}  ${s.name} (${vscode.SymbolKind[s.kind] ?? ''})${s.containerName ? ` in ${s.containerName}` : ''}`);
          }
        } catch { /* 폴백 */ }
        // 스타일 객체 키(barCard:)·상수 등 LSP 워크스페이스 심볼에 안 잡히는 정의를 정규식으로 보강
        if (out.length < 15) {
          const esc = call.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const defPat = `(?:(?:export|public|private|protected|const|let|var|function|class|interface|type|enum|def|fun|val)\\s+${esc}\\b|^\\s*['"]?${esc}['"]?\\s*[:=(])`;
          const hits = await grepFiles(host.root, defPat, host.signal, 40, undefined, { ignoreCase: true });
          for (const h of hits) {
            const loc = h.split(':').slice(0, 2).join(':');
            if (seenLoc.has(loc)) continue;
            seenLoc.add(loc);
            out.push(h);
            if (out.length >= 30) break;
          }
        }
        emit(`Symbol ${call.name}`, 'done', { detail: `${out.length}건` });
        if (!out.length) return `[SYMBOL ${call.name}] 정의를 찾지 못했습니다. GREP -i ${call.name} 또는 FIND 로 찾아 보세요.`;
        return `[SYMBOL ${call.name}] ${out.length}건\n${out.slice(0, 30).join('\n')}`;
      }

      case 'refs': {
        emit(`Refs ${call.target}`, 'running');
        const locMatch = /^(.+?):(\d+)(?::(\d+))?$/.exec(call.target);
        const out: string[] = [];
        if (locMatch) {
          const uri = resolveInRoot(host.root, locMatch[1]);
          const lineNum = Math.max(1, Number(locMatch[2]));
          const text = await readText(uri);
          if (text !== null) {
            const lineText = text.replace(/\r\n/g, '\n').split('\n')[lineNum - 1] ?? '';
            let col = locMatch[3] ? Math.max(0, Number(locMatch[3]) - 1) : 0;
            if (!locMatch[3]) {
              const idM = /(?:export|public|private|protected|const|let|var|function|class|interface|type|enum|def|fun|val)\s+([A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*)\s*[:=(]/.exec(lineText);
              const sym = idM?.[1] ?? idM?.[2];
              if (sym) col = Math.max(0, lineText.indexOf(sym));
            }
            try {
              const locs = await vscode.commands.executeCommand<vscode.Location[]>(
                'vscode.executeReferenceProvider', uri, new vscode.Position(lineNum - 1, col),
              );
              const rootNorm = host.root.fsPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
              for (const loc of (locs ?? []).slice(0, 60)) {
                const fp = loc.uri.fsPath.replace(/\\/g, '/');
                if (!fp.toLowerCase().startsWith(rootNorm + '/')) continue;
                const rel = fp.slice(rootNorm.length + 1);
                const ln = loc.range.start.line + 1;
                const t = await readText(loc.uri);
                const snippet = t ? (t.replace(/\r\n/g, '\n').split('\n')[ln - 1] ?? '').trim().slice(0, 200) : '';
                out.push(`${rel}:${ln}: ${snippet}`);
              }
            } catch { /* 폴백 */ }
            if (!out.length) {
              const idM = /([A-Za-z_$][\w$]{2,})/.exec(lineText.slice(col));
              if (idM) {
                const usages = await findUsages(host.root, [idM[1]], locMatch[1], host.signal, 40);
                out.push(...(usages.get(idM[1]) ?? []));
              }
            }
          }
        } else {
          const usages = await findUsages(host.root, [call.target], '', host.signal, 40);
          out.push(...(usages.get(call.target) ?? []));
        }
        emit(`Refs ${call.target}`, 'done', { detail: `${out.length}건` });
        if (!out.length) return `[REFS ${call.target}] 참조를 찾지 못했습니다.`;
        return `[REFS ${call.target}] ${out.length}건\n${truncate(formatGrep(out))}`;
      }

      case 'list': {
        if (isDirListing(call.pattern)) {
          try {
            resolveInRoot(host.root, call.pattern === '.' ? '' : call.pattern);
            const items = await listDir(host.root, call.pattern === '.' ? '' : call.pattern);
            emit(`List ${call.pattern || '.'}`, 'done', { detail: `${items.length}개` });
            return `[LIST ${call.pattern || '.'}] ${items.length}개 (폴더는 / 로 끝남)\n${items.join('\n')}`;
          } catch (e: any) {
            if (!/ENOENT|EntryNotFound|not found|FileNotFound/i.test(String(e?.code ?? e?.message))) throw e;
            return `[LIST ${call.pattern}] 그런 폴더가 없습니다. LIST . 으로 최상위부터 확인하세요.`;
          }
        }
        const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(host.root, call.pattern), EXCLUDE, 400);
        const files = uris.map((u) => path.relative(host.root.fsPath, u.fsPath).replace(/\\/g, '/')).sort();
        emit(`List ${call.pattern}`, 'done', { detail: `${files.length}개` });
        return `[LIST ${call.pattern}] ${files.length}개\n${files.join('\n')}`;
      }

      case 'grep': {
        emit(`Grep ${call.pattern}`, 'running');
        if (!call.pattern.trim()) return '[GREP] 실패: 검색 패턴이 필요합니다.';
        const grepOpts = { ignoreCase: call.ignoreCase, word: call.word, filesOnly: call.filesOnly, context: call.context };
        let lines = await grepFiles(host.root, call.pattern, host.signal, 300, call.scope, grepOpts);
        let retried = false;
        if (!lines.length && !call.ignoreCase && /[A-Za-z]/.test(call.pattern)) {
          lines = await grepFiles(host.root, call.pattern, host.signal, 300, call.scope, { ...grepOpts, ignoreCase: true });
          retried = lines.length > 0;
        }
        emit(`Grep ${call.pattern}`, 'done', { detail: `${lines.length}건${retried ? ' (대소문자 무시)' : ''}` });
        const body = call.filesOnly ? lines.join('\n') : truncate(formatGrep(lines));
        return `[GREP ${call.scope ? call.scope + ' :: ' : ''}${call.pattern}] ${lines.length}건${retried ? ' (대소문자 무시 재검색)' : ''}${lines.length >= 300 ? ' (300건까지만 — 더 구체적인 패턴이나 경로로 좁히세요)' : ''}\n${body}`;
      }

      case 'delete': case 'move': case 'mkdir':
        return await fileOp(call, host, emit);

      case 'search': {
        if (!host.repoName) return '[SEARCH] 현재 프로젝트의 색인을 찾지 못했습니다. 이 작업 폴더에서 FIND, SYMBOL 또는 경로를 지정한 GREP을 사용하세요.';
        // 스타일 검색(/api/style/search)은 삭제 → 프롬프트 컨텍스트와 같은 /api/context 검색을 쓴다
        const res = await backend.post('/api/context', { query: call.query, top_k: 6, project: host.repoName });
        const hits = (res.hits ?? []) as any[];
        emit(`Search "${call.query}"`, 'done', { detail: hits.map((h) => h.source).join(', ') });
        return `[SEARCH ${call.query}]\n` + (hits.length ? hits.map((h) => `--- ${h.source}${typeof h.score === 'number' ? ` (${h.score.toFixed(2)})` : ''} ---\n${h.content}`).join('\n') : '결과 없음 — FIND·GREP 로 찾으세요.');
      }

      case 'write':
      case 'edit': {
        const uri = resolveInRoot(host.root, call.path);
        const disk = diskVersion(uri);
        const before = await readText(uri);
        const version = host.checkpoint.reads.get(uri.fsPath);
        if (before !== null && (!version || version.text !== before || version.disk !== disk)) {
          return `[${call.kind.toUpperCase()} ${call.path}] 실패: 현재 파일의 수정 구간을 먼저 READ 하세요.`;
        }
        if (before !== null && call.kind === 'write' && !version?.spans.some(({ start, end }) => start === 0 && end === before.replace(/\r\n/g, '\n').length)) {
          return `[FILE ${call.path}] 실패: 부분 READ로 확인한 기존 파일은 EDIT로 수정하세요.`;
        }
        let after: string;
        let styleNote = '';
        if (call.kind === 'write') {
          after = call.content.endsWith('\n') ? call.content : call.content + '\n';
          // 같은 스타일 강제: 새 파일인데 같은 역할의 기존 파일을 아직 안 읽었으면 한 번 멈추고 그 파일을 보여 준다
          const rel = call.path.replace(/^\.?\//, '');
          if (before === null && !host.checkpoint.styleChecked.has(rel)) {
            host.checkpoint.styleChecked.add(rel);
            const files = await listFiles(host.root, 6000);
            const sib = pickStyleSibling(rel, files);
            if (sib && !host.checkpoint.readPaths.has(sib)) {
              const ex = (await readText(resolveInRoot(host.root, sib))) ?? '';
              // 예전에는 여기서 저장을 막고 "다시 보내라"고 돌려보냈는데, 모델이 '작성하겠습니다'라고만 하고 끝내
              // 파일이 하나도 안 생기는 일이 있었다 → 저장은 하고, 스타일 기준 파일을 결과에 붙여 필요하면 EDIT 로 맞추게 한다.
              if (ex.trim()) {
                styleNote = `\n\n(참고: 같은 역할의 기존 파일 ${sib} — 구조·네이밍·주석 습관이 다르면 EDIT 로 맞추세요)\n` +
                  `\`\`\`\n${ex.split('\n').slice(0, 60).join('\n')}\n\`\`\``;
              }
            }
          }
        } else {
          if (before === null) {
            emit(`Edit ${call.path}`, 'error', { detail: '파일 없음' });
            return `[EDIT ${call.path}] 파일이 없습니다. 새 파일은 FILE 블록으로 만드세요.`;
          }
          if (call.blocks.length === 0) return `[EDIT ${call.path}] SEARCH/REPLACE 블록을 찾지 못했습니다. 형식을 확인하세요.`;
          const rangeHint = call.start && call.end ? { start: call.start, end: call.end } : undefined;
          const r = applyVerifiedEdit(before, call.blocks, version!.spans, rangeHint);
          if (r.applied === 0) {
            emit(`Edit ${call.path}`, 'error', { detail: r.failed.join('\n') });
            return `[EDIT ${call.path}] 실패 (파일은 그대로):\n${r.failed.join('\n')}\n위에 보인 실제 원문으로 SEARCH 를 고쳐 EDIT 를 다시 하세요. FILE 로 파일 전체를 다시 쓰지 마세요.`;
          }
          after = r.content;
        }
        if (before === after) return `[${call.kind.toUpperCase()} ${call.path}] 변경 사항 없음`;
        // 처음부터 다시 쓰기 방지: 기존 파일 대부분을 FILE 로 갈아엎으려 하면 한 번 멈추고 EDIT 를 권한다
        if (before !== null) {
          const rel = call.path.replace(/^\.?\//, '');
          const kept = keptRatio(before, after);
          const madeNow = host.checkpoint.originals.has(uri.fsPath) && host.checkpoint.originals.get(uri.fsPath) === null; // 이번 요청에서 만든 파일
          if (!madeNow && before.split('\n').length > 15 && kept < 0.6 && !host.checkpoint.overwriteOk.has(rel)) {
            host.checkpoint.overwriteOk.add(rel);
            const tag = call.kind === 'write' ? 'FILE' : 'EDIT';
            emit(`Overwrite check ${call.path}`, 'done', { detail: `기존 코드 ${Math.round(kept * 100)}% 만 남음` });
            return `[${tag} ${call.path}] 적용하지 않았습니다 — 이 변경으로 기존 파일(${before.split('\n').length}줄)의 코드 ${Math.round((1 - kept) * 100)}% 가 사라집니다.\n` +
              '사용자가 기존 기능을 없애거나 바꾸라고 하지 않았다면, 기존 코드는 그대로 두고 필요한 부분만 추가·수정하세요 (작은 EDIT 여러 개).\n' +
              `사용자가 정말 기존 것을 대체하라고 했다면 같은 ${tag} 를 한 번 더 보내세요.`;
          }
        }

        const stats = lineDiffStats(before ?? '', after);
        const title = `${before === null ? 'Create' : 'Edit'} ${call.path}`;
        if (!(await host.approve('edit', title, `+${stats.added} −${stats.removed}`))) {
          emit(title, 'denied');
          return `[${title}] 사용자가 거부했습니다.`;
        }
        await writeDocument(uri, after, { text: before, disk, beforeWrite: () => host.checkpoint.record(uri, before) });
        host.verification?.changed(cleanRel(host.root.fsPath, call.path));
        host.checkpoint.reads.delete(uri.fsPath);
        if (call.kind === 'edit') {
          // 결과에 줄 번호로 보여 준 구간은 READ 한 것으로 친다 (같은 곳을 이어서 고칠 때 다시 READ 하지 않게)
          const saved = await readText(uri);
          const spans = saved === null ? [] : editedSpans(saved, call.blocks.map((b) => b.replace));
          if (saved !== null && spans.length) host.checkpoint.reads.set(uri.fsPath, { text: saved, disk: diskVersion(uri), spans });
        }
        diffProvider.put(id, before ?? '');
        emit(title, 'done', { diff: { path: call.path, ...stats }, detail: id });
        const shown = call.kind === 'edit' ? editedRegions(after, call.blocks.map((b) => b.replace)) : '';
        return `[${title}] 완료 (+${stats.added} −${stats.removed}) · 저장 위치 ${uri.fsPath}${styleNote}${shown}`;
      }

      case 'run': {
        const title = `Run: ${call.command}`;
        const install = needsInstallApproval(call.command);
        // 되돌릴 수 없는 명령 (git clean · reset --hard · rm -rf …): 매번 경고 승인 + 실행 직전 작업물 자동 백업
        const danger = destructiveCommand(call.command);
        let backupNote = '';
        if (danger) {
          if (!(await host.approve('danger', `⚠️ ${call.command}`, dangerDetail(call.command, danger,
            `허용하면 실행 직전에 커밋하지 않은 수정·새 파일을 ${backupRoot()} 에 자동 백업합니다.`)))) {
            emit(title, 'denied');
            return `[RUN ${call.command}] 사용자가 거부했습니다 (되돌릴 수 없는 명령: ${danger}). ` +
              '이 명령 없이 요청을 진행하세요. 같은 효과를 내는 다른 삭제·초기화 명령으로 우회하지 마세요.';
          }
          const bk = await backupWorktree(host.root, host.repoName, call.command, host.signal);
          backupNote = `\n[자동 백업] ${bk.note}`;
          emit('작업물 자동 백업', 'done', { detail: bk.note });
        } else if (updatesTestBaseline(call.command)) {
          // 골든·스냅샷 기준 덮어쓰기: 실패한 테스트를 '통과'로 바꿔 버릴 수 있어 매번 묻는다
          if (!(await host.approve('danger', `⚠️ ${call.command}`, `테스트 기준 갱신: ${updatesTestBaseline(call.command)}.\n화면·결과를 일부러 바꾼 경우에만 허용하세요. 실패를 감추려는 것이면 거부하세요.\n명령: ${call.command}`))) {
            emit(title, 'denied');
            return `[RUN ${call.command}] 사용자가 테스트 기준 갱신을 거부했습니다. 기준을 덮어쓰지 말고 코드를 고쳐 테스트를 통과시키세요.`;
          }
        } else if ((install || !isReadOnlyGit(call.command)) && !(await host.approve(install ? (projectLocalInstall(call.command) ? 'deps' : 'install') : 'run', title, install ? `${projectLocalInstall(call.command) ? '프로젝트 의존성을 받습니다 (이 프로젝트 폴더 안에만 설치).' : '설치 명령을 실행할까요? 전역 환경(이 PC 전체)이 변경될 수 있습니다.'}\n명령: ${call.command}\n작업 폴더: ${host.root.fsPath}` : call.command))) {
          emit(title, 'denied');
          return `[RUN ${call.command}] 사용자가 실행을 거부했습니다. 다른 방법을 제안하거나 이유를 물어보세요.`;
        }
        emit(title, 'running');
        if (isLongRunning(call.command)) {
          const r = await runServer(call.command, host.root.fsPath, host.signal, (d) => emit(title, 'running', { detail: d }));
          emit(title, r.ok ? 'done' : 'error', { detail: r.text.slice(-3000) });
          return truncate(r.text);
        }
        const kind = !danger && !updatesTestBaseline(call.command) ? runVerificationKind(call.command) : undefined;
        if (!kind && !isReadOnlyGit(call.command) && runMayChangeWorkspace(call.command)) host.verification?.changed();
        const res = await runShell(call.command, host.root.fsPath, host.signal, commandTimeout(call.command));
        const out = truncate(res.output.trim());
        const hint = res.code === 0 ? '' : installFailureHint(res.output);
        if (res.code !== 0 && (install || /command not found|is not recognized/.test(res.output))) (await import('./debugRunner')).invalidateEnv(host.root);
        if (install && res.code === 0) (await import('./debugRunner')).invalidateEnv(host.root);
        emit(title, res.code === 0 ? 'done' : 'error', { detail: `exit ${res.code}\n${out.slice(-3000)}${hint}` });
        if (kind && !host.signal.aborted) {
          const outcome = verificationOutcome(call.command, `[RUN ${call.command}] exit code ${res.code}\n${res.output}`);
          if (outcome !== undefined) host.verification?.record(kind, call.command, outcome, out);
        }
        return `[RUN ${call.command}] exit code ${res.code}${res.code === null ? ` (시간 제한 ${Math.round(commandTimeout(call.command) / 60000)}분 초과로 중단)` : ''}\n${out}${hint}${backupNote}`;
      }

      case 'test': {
        const title = `Test${call.targets.length ? ' ' + call.targets.join(' ') : ' (전체)'}`;
        if (!(await host.approve('run', title, `테스트를 실행합니다 (프로젝트 코드가 실행됩니다).\n대상: ${call.targets.join(', ') || '프로젝트 전체'}`))) {
          emit(title, 'denied');
          return `[TEST] 사용자가 실행을 거부했습니다.`;
        }
        emit(title, 'running');
        const { runTests, invalidateEnv } = await import('./debugRunner');
        const rep = await runTests(host.root, call.targets, host.signal, (d) => emit(title, 'running', { detail: d }));
        if (!host.signal.aborted && rep.ran.length) host.verification?.record('test', title, rep.ok, rep.text);
        if (/찾지 못했습니다/.test(rep.text)) invalidateEnv(host.root);
        emit(`${title} — ${rep.ok ? '통과' : `실패 ${rep.failed}`}`, rep.ok ? 'done' : 'error', { detail: rep.text.slice(0, 4000) });
        return rep.text;
      }

      case 'check': {
        emit('Check (정적 검사)', 'running');
        const rep = await runCheck(host.root, null);
        emit('Check (정적 검사)', rep.errors ? 'error' : 'done', { detail: rep.text.slice(0, 3000) });
        if (!host.signal.aborted) host.verification?.record('static', 'CHECK', rep.errors === 0, rep.text);
        return rep.text.replace('[자동 검사]', '[CHECK]');
      }

      case 'play': {
        const r = call.req;
        const title = `Play: ${r.kind}${r.target ? ' ' + r.target : ''}${r.seconds ? ` (${r.seconds}초)` : ''}`;
        if (!(await host.approve(needsInstallApproval(call.req.target) ? 'install' : 'run', title, `게임·앱을 실행해 오류와 화면을 확인합니다.\n${title}`))) {
          emit(title, 'denied');
          return `[PLAY] 사용자가 실행을 거부했습니다. CHECK 나 코드 확인으로 대신 진행하세요.`;
        }
        emit(title, 'running');
        const res = await runPlay(host.root, r, host.signal, (s) => emit(title, 'running', { detail: s }));
        if (!host.signal.aborted && (res.observed || res.errors)) host.verification?.record('smoke', title, res.observed && res.errors === 0, res.text);
        emit(title, res.errors ? 'error' : 'done', { detail: res.text.slice(0, 4000) });
        return res.text;
      }

      case 'rule': {
        const project = host.repoName || remoteProjectName(host.root);
        const r = await proposeRule(call.text, call.scope, project, { approve: (k, t, d) => host.approve(k, t, d), signal: host.signal });
        emit(`Rule (${call.scope})`, r.saved ? 'done' : 'denied', { detail: r.message });
        return r.message;
      }

      case 'analyze': {
        const target = call.path ? resolveInRoot(host.root, call.path) : host.root;
        const name = call.path ? '' : remoteProjectName(host.root);
        const title = `Analyze: ${call.path || name}`;
        if (!(await host.approve('index', title, `이 PC 의 ${target.fsPath} 코드·문서를 서버(맥)로 올려 임베딩하고 코딩 스타일·아키텍처를 분석합니다 (1~3분).`))) {
          emit(title, 'denied');
          return `[ANALYZE] 사용자가 분석을 거부했습니다. 지금 있는 정보(LIST/READ)로 진행하세요.`;
        }
        emit(title, 'running', { detail: '분석 시작' });
        const r = await analyzeProject(target, { line: () => undefined, raw: () => undefined, show: () => undefined },
          (p) => emit(title, 'running', { detail: p }), host.signal, name);
        emit(title, 'done', { detail: r.summary });
        return `[ANALYZE] 완료\n${r.summary}\n\n## 아키텍처 · 코딩 규칙 (새로 분석)\n${r.architecture.slice(0, 7000) || '(아키텍처 문서 없음)'}`;
      }

      case 'model': {
        const a = call.action;
        if (a === 'list' || a === 'status') {
          const eng = await backend.get('/api/engine/status');
          const engLine = eng.online ? `엔진 실행 중: ${eng.model?.model_name} (ctx ${eng.model?.n_ctx})` : '엔진 꺼짐';
          emit('Model status', 'done', { detail: engLine });
          return `[MODEL ${a}]\n${engLine}`;
        }
        if (a === 'start') {
          emit('Engine start', 'running', { detail: '모델 로딩 중 (최대 3분)' });
          const res = await backend.post('/api/engine/start', { model: call.arg }, 240_000);
          emit('Engine start', 'done', { detail: `${res.status} ${res.model?.model_name ?? ''}` });
          return `[MODEL start] ${res.status} ${res.model?.model_name ?? res.message ?? ''}`;
        }
        if (a === 'stop') {
          const res = await backend.post('/api/engine/stop', {});
          emit('Engine stop', 'done', { detail: res.status });
          return `[MODEL stop] ${res.status}`;
        }
        if (a === '3d' || a === '2d' || a === 'off') { // 엔진 전환: 메모리 때문에 Qwen4 · 3D · 2D 중 하나만
          const label = { '3d': '3D 작업', '2d': '2D 영상', off: '모두 끄기' }[a];
          emit(`엔진 → ${label}`, 'running', { detail: '전환 중' });
          const res = await backend.post('/api/mode', { mode: a }, 240_000);
          emit(`엔진 → ${label}`, 'done', { detail: `지금: ${res.mode}` });
          return `[MODEL ${a}] 지금 모드: ${res.mode} (Qwen4 ${res.engine?.running ? '켜짐' : '꺼짐'} · 3D 스튜디오 ${res.studio?.running ? '켜짐' : '꺼짐'})`;
        }
        return `[MODEL] 알 수 없는 동작: ${a}`;
      }

    }
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    emit(`${call.kind}`, 'error', { detail: msg });
    return `[${call.kind.toUpperCase()} 오류] ${msg}`;
  }
}


// ---- IMAGE: 맥의 이미지 모델로 생성·가공해 프로젝트에 저장 -----------------------------------------
const BACKUP_SKIP = /(^|\/)(node_modules|\.git|dist|build|target|out|bin|obj|\.gradle|\.next|\.nuxt|\.venv|venv|__pycache__|\.dart_tool|Pods|coverage)\//;
const BACKUP_MAX_BYTES = 500 * 1024 * 1024;

export function backupRoot(): string {
  return path.join(os.homedir(), '.yang-coding', 'backups');
}

/** 커밋하지 않은 수정 파일 · 새 파일(· git clean -x 면 무시 파일)을 복사하고 git diff 도 남긴다 */
export async function backupWorktree(root: vscode.Uri, repoName: string, command: string, signal: AbortSignal): Promise<{ dir: string; files: number; note: string }> {
  const ls = await runShell('git ls-files -m -o --exclude-standard', root.fsPath, signal, 60_000);
  if (ls.code !== 0) return { dir: '', files: 0, note: 'git 저장소가 아니라 자동 백업을 하지 못했습니다.' };
  let rels = ls.output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (cleansIgnored(command)) {
    const ig = await runShell('git ls-files -o -i --exclude-standard', root.fsPath, signal, 60_000);
    if (ig.code === 0) rels.push(...ig.output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
  }
  rels = [...new Set(rels)].filter((r) => !BACKUP_SKIP.test(r));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dir = path.join(backupRoot(), (repoName || path.basename(root.fsPath)).replace(/[^\w.-]/g, '_'), stamp);
  let files = 0;
  let bytes = 0;
  let skipped = 0;
  for (const rel of rels) {
    const src = path.join(root.fsPath, rel);
    try {
      const st = await fs.promises.stat(src);
      if (!st.isFile()) continue;
      if (bytes + st.size > BACKUP_MAX_BYTES) { skipped++; continue; }
      const dst = path.join(dir, rel);
      await fs.promises.mkdir(path.dirname(dst), { recursive: true });
      await fs.promises.copyFile(src, dst);
      files++;
      bytes += st.size;
    } catch { /* 지워졌거나 읽을 수 없는 파일 */ }
  }
  await fs.promises.mkdir(dir, { recursive: true });
  const diff = await runShell('git diff HEAD', root.fsPath, signal, 60_000);
  if (diff.code === 0 && diff.output.trim()) await fs.promises.writeFile(path.join(dir, 'changes.patch'), diff.output);
  await fs.promises.writeFile(path.join(dir, 'COMMAND.txt'), `${new Date().toString()}\n작업 폴더: ${root.fsPath}\n명령: ${command}\n`);
  const note = files
    ? `커밋하지 않은 파일 ${files}개(${(bytes / 1024 / 1024).toFixed(1)}MB)를 ${dir} 에 백업했습니다${skipped ? ` (500MB 초과로 ${skipped}개 제외)` : ''}. 복구: 그 폴더의 파일을 작업 폴더로 복사.`
    : `커밋하지 않은 파일이 없어 백업할 것이 없었습니다 (기록: ${dir}).`;
  return { dir, files, note };
}

/** VS Code 에 들어 있는 ripgrep (없으면 '') */
let rgCache: string | undefined;
function rgPath(): string {
  if (rgCache !== undefined) return rgCache;
  const exe = process.platform === 'win32' ? 'rg.exe' : 'rg';
  const base = vscode.env.appRoot;
  const plat = `${process.platform}-${process.arch}`;
  for (const nm of ['node_modules', 'node_modules.asar.unpacked']) {
    for (const dir of ['@vscode/ripgrep/bin', `@vscode/ripgrep-universal/bin/${plat}`, 'vscode-ripgrep/bin']) {
      const p = path.join(base, nm, dir, exe);
      if (fs.existsSync(p)) return (rgCache = p);
    }
  }
  return (rgCache = '');
}

const RG_EXCLUDE = ['node_modules', '.git', '.yang', 'dist', 'build', 'target', '.venv', 'venv', '__pycache__', '.next', 'Pods', '.dart_tool', '.gradle', 'models', 'bin', 'out', 'coverage'];

export interface GrepOptions {
  ignoreCase?: boolean;
  word?: boolean;
  filesOnly?: boolean;
  context?: number;
}

/** 프로젝트 전체 검색 (큰 프로젝트도 끝까지: ripgrep → 없으면 직접 읽기). 결과 'rel:줄:내용' */
export async function grepFiles(
  root: vscode.Uri,
  pattern: string,
  signal: AbortSignal,
  limit = 200,
  scope?: string,
  opts: GrepOptions = {},
): Promise<string[]> {
  let target = root;
  let isFile = false;
  let glob: string | undefined;
  if (scope) {
    try {
      const scoped = resolveInRoot(root, scope);
      if (/[*?{}\[\]]/.test(scope)) {
        glob = path.relative(root.fsPath, scoped.fsPath).replace(/\\/g, '/');
      } else {
        target = scoped;
        const stat = await vscode.workspace.fs.stat(target);
        isFile = (stat.type & vscode.FileType.File) !== 0;
      }
    } catch {
      return [];
    }
  }
  const targetRel = path.relative(root.fsPath, target.fsPath).replace(/\\/g, '/');
  const rg = rgPath();
  if (rg) {
    const args = ['--color', 'never', '--max-columns', '300', '--max-columns-preview', '--max-filesize', '1M',
      ...RG_EXCLUDE.flatMap((d) => ['-g', `!**/${d}/**`]), '-g', '!*.min.*', '-g', '!*.map', '-g', '!*lock*'];
    if (opts.filesOnly) {
      args.push('--files-with-matches');
    } else {
      args.push('--line-number', '--with-filename', '--no-heading', '--max-count', '30');
      if (opts.context && opts.context > 0) args.push('-C', String(opts.context));
    }
    if (glob) args.push('-g', glob);
    if (opts.ignoreCase) args.push('-i');
    if (opts.word) args.push('-w');
    args.push('-e', pattern, '--', targetRel ? './' + targetRel : '.');
    const out = await new Promise<string[] | null>((resolve) => {
      const lines: string[] = [];
      let buf = '';
      const cp = require('child_process').spawn(rg, args, { cwd: root.fsPath });
      const stop = () => { try { cp.kill(); } catch { /* */ } };
      signal.addEventListener('abort', stop, { once: true });
      cp.stdout.on('data', (d: Buffer) => {
        buf += d.toString('utf8');
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) {
          const raw = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (raw === '--') continue;
          const l = raw.replace(/^\.[\\/]/, '').replace(/^(.+?)([:-])(\d+)([:-])/, (_, file: string, s1: string, line: string, s2: string) => file.replace(/\\/g, '/') + s1 + line + s2);
          if (lines.length < limit) lines.push(l); else stop();
        }
      });
      cp.on('error', () => resolve(null));
      cp.on('close', (code: number | null) => resolve(code === 2 && !lines.length ? null : lines)); // 2 = 정규식 오류 등
    });
    if (out) return out;
  }
  const flags = opts.ignoreCase ? 'i' : '';
  const pat = opts.word ? `\\b(?:${pattern})\\b` : pattern;
  let re: RegExp;
  try { re = new RegExp(pat, flags); } catch { re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags); }
  const uris = isFile ? [target] : await vscode.workspace.findFiles(new vscode.RelativePattern(target, glob ?? '**/*'), EXCLUDE, 60000);
  const out: string[] = [];
  const ctx = opts.context ?? 0;
  for (const u of uris) {
    if (signal.aborted || out.length >= limit) break;
    let bytes: Uint8Array;
    try { bytes = await vscode.workspace.fs.readFile(u); } catch { continue; }
    if (bytes.length > 1_000_000 || bytes.subarray(0, 4000).includes(0)) continue; // 큰 파일·바이너리 제외
    const rel = path.relative(root.fsPath, u.fsPath).replace(/\\/g, '/');
    const lines = Buffer.from(bytes).toString('utf8').split(/\r?\n/);
    let matched = 0;
    const emitted = new Set<number>();
    for (let i = 0; i < lines.length && out.length < limit && matched < 30; i++) {
      if (re.test(lines[i])) {
        matched++;
        if (opts.filesOnly) { out.push(rel); break; }
        const lo = Math.max(0, i - ctx);
        const hi = Math.min(lines.length - 1, i + ctx);
        for (let k = lo; k <= hi && out.length < limit; k++) {
          if (emitted.has(k)) continue;
          emitted.add(k);
          const sep = k === i ? ':' : '-';
          const txt = lines[k].length > 300 ? lines[k].slice(0, 300) + '…' : lines[k];
          out.push(`${rel}${sep}${k + 1}${sep}${txt}`);
        }
      }
    }
  }
  return out;
}


// ---- DELETE · MOVE · MKDIR (IDE 파일 API: Windows·macOS·Linux 모두 동작, 승인 필요, /undo 지원) -------------
async function fileOp(call: Extract<ToolCall, { kind: 'delete' | 'move' | 'mkdir' }>, host: ToolHost,
  emit: (title: string, status: 'running' | 'done' | 'error' | 'denied', extra?: Partial<Extract<UiEvent, { type: 'tool' }>>) => void): Promise<string> {
  const tag = call.kind.toUpperCase();
  const label = call.kind === 'move' ? `${call.from} -> ${call.to}` : call.path;
  const title = `${call.kind === 'delete' ? 'Delete' : call.kind === 'move' ? 'Move' : 'Mkdir'}: ${label}`;
  try {
    if (call.kind === 'mkdir') {
      const uri = resolveInRoot(host.root, call.path);
      await vscode.workspace.fs.createDirectory(uri);
      emit(title, 'done');
      return `[MKDIR ${call.path}] 완료`;
    }
    const src = resolveInRoot(host.root, call.kind === 'move' ? call.from : call.path);
    if (src.fsPath === host.root.fsPath) throw new Error('워크스페이스 폴더 자체는 삭제·이동할 수 없습니다');
    const stat = await vscode.workspace.fs.stat(src).then((st) => st, () => null);
    if (!stat) return `[${tag} ${label}] 오류: 파일이 없습니다`;
    const isDir = (stat.type & vscode.FileType.Directory) !== 0;
    if (!(await host.approve('files', title, isDir ? '폴더 전체 (되돌리기 대신 휴지통에서 복구)' : '파일 (/undo 로 복구 가능)'))) {
      emit(title, 'denied');
      return `[${tag} ${label}] 사용자가 거부했습니다`;
    }
    if (call.kind === 'delete') {
      if (!isDir) {
        const bytes = await vscode.workspace.fs.readFile(src);
        const isText = !bytes.subarray(0, 4000).includes(0);
        if (isText) host.checkpoint.record(src, Buffer.from(bytes).toString('utf8'));
        else host.checkpoint.recordBinary(src, bytes);
      }
      try {
        await vscode.workspace.fs.delete(src, { recursive: true, useTrash: true });
      } catch (e: any) {
        // 휴지통을 쓸 수 없는 위치(네트워크 드라이브·일부 Windows/회사 PC 설정) → 바로 삭제
        host.emit({ type: 'notice', level: 'info', text: `휴지통으로 옮길 수 없어 바로 삭제합니다 (${e.message})` });
        await vscode.workspace.fs.delete(src, { recursive: true, useTrash: false });
      }
      if (await vscode.workspace.fs.stat(src).then(() => true, () => false)) throw new Error('삭제 후에도 파일이 남아 있습니다 (다른 프로그램이 사용 중이거나 권한 문제)');
      emit(title, 'done', { detail: isDir ? '폴더 → 휴지통' : '파일 삭제 (/undo 로 복구)' });
      host.verification?.changed(cleanRel(host.root.fsPath, call.path));
      return `[DELETE ${label}] 완료${isDir ? ' (폴더는 휴지통으로)' : ''}`;
    }
    const dst = resolveInRoot(host.root, call.to);
    if (await vscode.workspace.fs.stat(dst).then(() => true, () => false)) return `[MOVE ${label}] 오류: 대상이 이미 있습니다 (${call.to})`;
    await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(dst.fsPath)));
    await vscode.workspace.fs.rename(src, dst, { overwrite: false });
    host.checkpoint.moves.push([src.fsPath, dst.fsPath]);
    host.verification?.changed(cleanRel(host.root.fsPath, call.from), cleanRel(host.root.fsPath, call.to));
    emit(title, 'done');
    return `[MOVE ${label}] 완료 (코드에서 옛 경로를 쓰는 곳이 있으면 GREP 으로 찾아 고치세요)`;
  } catch (e: any) {
    emit(title, 'error', { detail: e.message });
    return `[${tag} ${label}] 오류: ${e.message}`;
  }
}


/** 인터넷 도구: 서버(맥)가 대신 가져온다 (원격 PC 에서도 동일 · 내부망 주소는 서버가 차단) */
export async function findUsages(root: vscode.Uri, names: string[], excludeRel: string, signal: AbortSignal, perName = 20): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>(names.map((n) => [n, []]));
  if (!names.length) return out;
  const words = names.filter((n) => /^[\w$]+$/.test(n));
  const literal = names.filter((n) => !/^[\w$]+$/.test(n));
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp([...(words.length ? [`\\b(${words.map(esc).join('|')})\\b`] : []), ...literal.map(esc)].join('|'), 'g');
  const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(root, '**/*'), EXCLUDE, 60000);
  const ex = excludeRel.replace(/\\/g, '/').replace(/^\.\//, '');
  for (const u of uris) {
    if (signal.aborted) break;
    const rel = path.relative(root.fsPath, u.fsPath).replace(/\\/g, '/');
    if (rel === ex || skipUsageFile(rel)) continue;
    let bytes: Uint8Array;
    try { bytes = await vscode.workspace.fs.readFile(u); } catch { continue; }
    if (bytes.length > 1_000_000 || bytes.subarray(0, 4000).includes(0)) continue;
    const text = Buffer.from(bytes).toString('utf8');
    re.lastIndex = 0;
    if (!re.test(text)) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      const hitNames = new Set<string>();
      while ((m = re.exec(lines[i]))) {
        hitNames.add(m[1] ?? literal.find((l) => m![0] === l) ?? m[0]);
        if (m[0].length === 0) re.lastIndex++;
      }
      for (const n of hitNames) {
        const list = out.get(n);
        if (list && list.length < perName) list.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
      }
    }
  }
  return out;
}
