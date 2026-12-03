/** RUN 도구의 순수 규칙 (VS Code · IntelliJ RunKit.kt 와 같게 유지):
 *  - 끝나지 않는 서버/감시 명령 판별 → 백그라운드로 띄우고 '준비 완료' 또는 '실패'가 보이면 바로 결과를 돌려준다
 *  - 끼어들기 메시지 형식 */

/** 계속 떠 있는 명령 (서버 · 개발 서버 · 파일 감시) */
const LONG_RUNNING: RegExp[] = [
  /\bgradlew?(\.bat)?\b[^|;&]*\bbootRun\b/i,
  /\bmvnw?(\.cmd)?\b[^|;&]*\bspring-boot:run\b/i,
  /\b(npm|pnpm|yarn|bun)\s+(run\s+)?(dev|start|restart|serve|preview|watch)\b/i,
  /\b(npx\s+)?(vite|next\s+(dev|start)|nuxt\s+dev|ng\s+serve|webpack(-dev-server|\s+serve)|nodemon|ts-node-dev|tsx\s+watch)\b/i,
  /\b(uvicorn|gunicorn|hypercorn|daphne)\b/i,
  /\bflask\s+run\b/i,
  /\bmanage\.py\s+runserver\b/i,
  /\bpython3?\s+-m\s+http\.server\b/i,
  /\brails\s+(s|server)\b/i,
  /\bphp\s+artisan\s+serve\b/i,
  /\bdocker[- ]compose\b(?![^|;&]*\s-d\b)[^|;&]*\bup\b/i,
  /\bjava\b[^|;&]*\s-jar\s/i,
  /\bdotnet\s+(run|watch)\b/i,
  /\bhugo\s+server\b|\bjekyll\s+serve\b/i,
  /\btail\s+-f\b|\bwatch\s+/i,
];

export function isLongRunning(command: string): boolean {
  const c = command.trim();
  if (/\s&\s*$/.test(c) || /\bnohup\b/.test(c)) return false; // 이미 직접 백그라운드로 띄움
  if (/(^|\s)(build|test|assemble|check|lint|compile|install|ci)(?=\s|$)/i.test(c) && !/\bbootRun\b|spring-boot:run|\bup\b/i.test(c)) {
    // "gradlew build", "npm run build" 같은 끝나는 명령은 제외 (dev/start 와 같이 쓰인 경우만 서버)
    if (!/\b(dev|start|serve|watch|runserver|uvicorn|flask\s+run)\b/i.test(c)) return false;
  }
  return LONG_RUNNING.some((re) => re.test(c));
}

/** 서버가 요청을 받을 준비가 됐다는 출력 */
const READY: RegExp[] = [
  /Started \w+ in [\d.]+ seconds/i,                  // Spring Boot
  /Tomcat started on port|Netty started on port|Jetty started on port/i,
  /Uvicorn running on|Application startup complete/i,
  /Running on https?:\/\//i,                          // Flask
  /Starting development server at/i,                  // Django
  /Local:\s+https?:\/\//i,                            // Vite
  /ready (in|on|started)|compiled successfully|webpack compiled/i,
  /listening (on|at)|server (is )?(running|listening|started)|started server on/i,
  /Now listening on:/i,                               // .NET
  /Serving HTTP on/i,                                 // python http.server
  /Listening at|Booting worker/i,                     // gunicorn
  /Web Server is available at|press ctrl\+c to stop/i,
];

/** 시작에 실패했다는 출력 (프로세스가 안 죽고 멈춰 있는 경우도 있으니 출력으로 판단) */
const FAILED: RegExp[] = [
  /BUILD FAILED|FAILURE: Build failed/i,
  /APPLICATION FAILED TO START/i,
  /Address already in use|EADDRINUSE|port \d+ (is )?(already )?in use/i,
  /Error: Cannot find module|Module not found|SyntaxError:/i,
  /Exception in thread "main"|Caused by: /,
  /Traceback \(most recent call last\)/,
  /\bERR!\b|Failed to compile/i,
];

export type ServerState = 'ready' | 'failed' | 'starting';

export function serverState(output: string): ServerState {
  const tail = output.slice(-20_000);
  if (FAILED.some((re) => re.test(tail))) return 'failed';
  if (READY.some((re) => re.test(tail))) return 'ready';
  return 'starting';
}

/** 출력에서 서버 주소 (있으면) */
export function serverUrl(output: string): string | undefined {
  const m = /(https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\]|[\w.-]+):\d+[^\s'"]*)/i.exec(output);
  if (m) return m[1].replace('0.0.0.0', 'localhost').replace('[::]', 'localhost');
  const p = /(?:Tomcat|Netty|Jetty) started on port[s]?\(?s?\)?:?\s*(\d+)/i.exec(output) ?? /port[: ]+(\d{2,5})\b/i.exec(output);
  return p ? `http://localhost:${p[1]}` : undefined;
}

/** 백그라운드 로그 파일 이름 (.yang/run/<slug>.log) */
export function logSlug(command: string): string {
  return command.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'run';
}

/** 서버 명령 결과 문장 (모델에게) */
export function serverResult(command: string, state: ServerState | 'exited' | 'timeout', code: number | null, output: string, logRel: string, waitedSec: number): string {
  const tail = output.trim().split('\n').slice(-60).join('\n');
  const url = serverUrl(output);
  if (state === 'ready') {
    return `[RUN ${command}] 서버 시작됨 (백그라운드 실행 중${url ? ` · ${url}` : ''} · ${waitedSec}s)\n` +
      `전체 로그: ${logRel} (READ 로 확인) · 같은 명령을 다시 RUN 하면 재시작 · 작업이 끝나도 계속 실행됩니다.\n${tail}`;
  }
  if (state === 'failed') return `[RUN ${command}] 서버 시작 실패 (오류 출력 감지 → 종료함 · ${waitedSec}s)\n${tail}`;
  if (state === 'exited') return `[RUN ${command}] exit code ${code} (서버가 바로 종료됨)\n${tail}`;
  return `[RUN ${command}] ${waitedSec}초 동안 준비 완료 표시가 없어 기다리지 않고 넘어갑니다 (백그라운드에서 계속 실행 중).\n` +
    `로그: ${logRel} — 잠시 뒤 READ 로 확인하세요. 같은 명령을 다시 RUN 하면 재시작합니다.\n${tail}`;
}

/** 사용자가 작업 도중 끼워 넣은 메시지 → 다음 단계 맨 앞에 넣을 지시 */
export function interjectionMessage(texts: string[], cutWhat: string): string {
  const body = texts.map((t) => t.trim()).filter(Boolean).join('\n\n');
  return `[사용자 끼어들기 — 최우선]${cutWhat ? ` (${cutWhat})` : ''}\n${body}\n\n` +
    '→ 지금 하던 일보다 이 지시를 먼저 반영하세요. 원래 요청을 바꾸거나 멈추라는 뜻이면 그대로 따르고, ' +
    '추가 지시라면 반영한 뒤 원래 작업을 이어서 끝내세요. 끊긴 도구는 필요할 때만 다시 실행하세요.';
}
