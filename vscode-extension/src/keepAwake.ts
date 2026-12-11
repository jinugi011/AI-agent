/**
 * 작업 중 잠자기 방지: 에이전트가 도는 동안에만 이 PC 의 시스템 잠자기를 막는다 (화면은 꺼져도 됨).
 * 에이전트 루프는 이 PC 의 확장 안에서 돌기 때문에, PC 가 잠들면 서버 모델이 깨어 있어도 작업이 멈춘다.
 *  - macOS: caffeinate -i -w <확장 프로세스>  (확장이 죽으면 같이 끝남)
 *  - Linux: systemd-inhibit --what=idle:sleep … sleep infinity
 *  - Windows: PowerShell 로 SetThreadExecutionState(ES_CONTINUOUS|ES_SYSTEM_REQUIRED) 후 확장 프로세스가 끝날 때까지 대기
 * 여러 작업이 겹쳐도 하나만 띄운다 (참조 횟수).
 */
import { ChildProcess, spawn } from 'child_process';

export interface KeepAwakeSpec { cmd: string; args: string[] }

/** 플랫폼별 실행 명령 (테스트용으로 분리). 지원하지 않는 플랫폼은 null */
export function keepAwakeCommand(platform: NodeJS.Platform, pid: number): KeepAwakeSpec | null {
  if (platform === 'darwin') return { cmd: '/usr/bin/caffeinate', args: ['-i', '-w', String(pid)] };
  if (platform === 'linux') {
    return { cmd: 'systemd-inhibit', args: ['--what=idle:sleep', '--who=Local Coding Agent', '--why=에이전트 작업 중', '--mode=block', 'sleep', 'infinity'] };
  }
  if (platform === 'win32') {
    const ps = [
      "$s='[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);'",
      'Add-Type -MemberDefinition $s -Name P -Namespace W',
      '[W.P]::SetThreadExecutionState(0x80000001) | Out-Null', // ES_CONTINUOUS | ES_SYSTEM_REQUIRED
      `Wait-Process -Id ${pid} -ErrorAction SilentlyContinue`,
    ].join('; ');
    return { cmd: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps] };
  }
  return null;
}

let child: ChildProcess | undefined;
let holders = 0;

/** 잠자기 방지 시작. 반환된 함수를 부르면 해제 (여러 번 불러도 한 번만 해제됨) */
export function acquireKeepAwake(log?: (msg: string) => void): () => void {
  holders++;
  if (holders === 1 && !child) {
    const spec = keepAwakeCommand(process.platform, process.pid);
    if (spec) {
      try {
        const p = spawn(spec.cmd, spec.args, { stdio: 'ignore', windowsHide: true });
        p.on('error', (e) => { log?.(`[잠자기 방지] 시작 실패: ${e.message}`); if (child === p) child = undefined; });
        p.on('exit', () => { if (child === p) child = undefined; });
        child = p;
      } catch (e: any) {
        log?.(`[잠자기 방지] 시작 실패: ${e?.message ?? e}`);
      }
    }
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders = Math.max(0, holders - 1);
    if (holders === 0 && child) {
      try { child.kill(); } catch { /* 이미 끝남 */ }
      child = undefined;
    }
  };
}

/** 지금 잠자기를 막고 있는지 (테스트·상태 표시용) */
export function keepAwakeActive(): boolean { return !!child && child.exitCode === null; }
