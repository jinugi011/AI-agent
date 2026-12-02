/** RUN 프로세스 실행 (vscode 의존 없음 → 단위 테스트 가능): 프로세스 그룹 종료 · 서버 명령 백그라운드 실행 */
import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { logSlug, serverResult, serverState } from './runkit';

export function shellCommand(command: string): [string, string[]] {
  if (process.platform === 'win32') {
    return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; ${command}`]];
  }
  const sh = require('fs').existsSync('/bin/zsh') ? '/bin/zsh' : process.env.SHELL || '/bin/bash';
  return [sh, ['-lc', command]];
}

const WIN = process.platform === 'win32';

/** 프로세스와 그 아래 자식들까지 종료 (셸만 죽이면 gradle·java·node 자식이 남아 출력 통로를 붙잡고 멈춘다) */
export function killTree(child: ChildProcess, force = false): void {
  if (!child.pid || child.exitCode !== null) return;
  try {
    if (WIN) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    else {
      process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM');
      if (!force) setTimeout(() => { try { if (child.exitCode === null) process.kill(-child.pid!, 'SIGKILL'); } catch { /* 이미 종료 */ } }, 3000).unref?.();
    }
  } catch {
    try { child.kill(force ? 'SIGKILL' : 'SIGTERM'); } catch { /* 무시 */ }
  }
}

function spawnShell(command: string, cwd: string): ChildProcess {
  const [sh, args] = shellCommand(command);
  // detached: 새 프로세스 그룹 → killTree 로 자식까지 한 번에 종료 (Windows 는 taskkill /T)
  return spawn(sh, args, { cwd, env: { ...process.env, CI: '1', FORCE_COLOR: '0' }, windowsHide: true, detached: !WIN });
}

export function runShell(command: string, cwd: string, signal: AbortSignal, timeoutMs = 300_000): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawnShell(command, cwd);
    let output = '';
    let done = false;
    const onData = (d: Buffer) => {
      output += d.toString();
      if (output.length > 200_000) output = output.slice(-100_000);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve({ code, output });
    };
    const stop = (why: string) => {
      output += `\n[${why} — 종료됨]`;
      killTree(child);
      // 자식이 출력 통로를 붙잡고 안 끝나도 5초 뒤에는 반드시 돌아온다
      setTimeout(() => finish(child.exitCode ?? -1), 5000);
    };
    const onAbort = () => stop('중단');
    const timer = setTimeout(() => stop(`시간 초과 ${timeoutMs / 1000}s`), timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    // 'close' 는 모든 자식이 통로를 닫아야 오므로, 'exit' 뒤 남은 출력만 잠깐 기다린다
    child.on('exit', (code) => setTimeout(() => finish(code), 300));
    child.on('close', (code) => finish(code));
    child.on('error', (err) => { output += String(err); finish(-1); });
  });
}

/** 백그라운드로 띄운 서버 (같은 폴더·같은 명령을 다시 RUN 하면 재시작) */
const servers = new Map<string, ChildProcess>();

export function stopAllServers(): void {
  for (const c of servers.values()) killTree(c);
  servers.clear();
}

export function runningServers(): string[] {
  return [...servers.entries()].filter(([, c]) => c.exitCode === null).map(([k]) => k.split('\u0000')[1]);
}

/** 서버·개발 서버·감시 명령: 백그라운드로 띄우고 준비 완료/실패가 보이면 바로 돌아온다 (최대 waitSec) */
export async function runServer(command: string, cwd: string, signal: AbortSignal, progress: (s: string) => void, waitSec = 180): Promise<{ text: string; ok: boolean }> {
  const key = `${cwd}\u0000${command}`;
  const prev = servers.get(key);
  if (prev) { killTree(prev); servers.delete(key); await new Promise((r) => setTimeout(r, 1500)); }
  const logDir = path.join(cwd, '.yang', 'run');
  fs.mkdirSync(logDir, { recursive: true });
  const logRel = `.yang/run/${logSlug(command)}.log`;
  const log = fs.createWriteStream(path.join(cwd, ...logRel.split('/')), { flags: 'w' });
  const child = spawnShell(command, cwd);
  servers.set(key, child);
  let output = '';
  // 돌아온 뒤에도 계속 읽어 로그 파일에 쓴다 (안 읽으면 출력 버퍼가 차서 서버가 멈춤)
  const onData = (d: Buffer) => {
    const t = d.toString();
    log.write(t);
    output += t;
    if (output.length > 200_000) output = output.slice(-100_000);
  };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
  let exited: number | null | undefined;
  child.on('exit', (code) => { exited = code; servers.delete(key); setTimeout(() => log.end(), 500); });
  child.on('error', (err) => { output += String(err); exited = -1; });
  const t0 = Date.now();
  let lastBeat = 0;
  for (;;) {
    await new Promise((r) => setTimeout(r, 500));
    const waited = Math.round((Date.now() - t0) / 1000);
    if (exited !== undefined) return { text: serverResult(command, 'exited', exited, output, logRel, waited), ok: exited === 0 };
    const st = serverState(output);
    if (st === 'failed') { killTree(child); servers.delete(key); return { text: serverResult(command, 'failed', null, output, logRel, waited), ok: false }; }
    if (st === 'ready') return { text: serverResult(command, 'ready', null, output, logRel, waited), ok: true };
    if (signal.aborted) return { text: serverResult(command, 'timeout', null, output, logRel, waited) + '\n(사용자 요청으로 기다림을 멈춤 · 서버는 계속 실행 중)', ok: true };
    if (waited >= waitSec) return { text: serverResult(command, 'timeout', null, output, logRel, waited), ok: true };
    if (waited - lastBeat >= 5) { lastBeat = waited; progress(`시작 대기 ${waited}s · ${output.trim().split('\n').pop()?.slice(0, 160) ?? ''}`); }
  }
}

