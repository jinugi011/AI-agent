import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { interjectionMessage, isLongRunning, serverState, serverUrl } from '../runkit';
import { runServer, runShell, runningServers, stopAllServers } from '../proc';

test('서버·감시 명령 판별: bootRun·dev 서버는 백그라운드, build·test 는 그대로', () => {
  for (const c of ['cd backend && ./gradlew bootRun', 'mvn spring-boot:run', 'npm run dev', 'pnpm dev', 'npx vite', 'uvicorn app.main:app --reload',
    'python manage.py runserver', 'flask run', 'docker compose up', 'java -jar build/libs/app.jar', 'gradlew.bat bootRun'])
    assert.ok(isLongRunning(c), c);
  for (const c of ['./gradlew build', './gradlew test', 'npm run build', 'npm test', 'npm install', 'docker compose up -d', 'python -m pytest', 'npm run dev &'])
    assert.ok(!isLongRunning(c), c);
});

test('준비 완료 · 실패 · 주소', () => {
  assert.equal(serverState('...\nStarted ShopApplication in 4.512 seconds (process running for 5.1)\n'), 'ready');
  assert.equal(serverState('  VITE v5.0.0  ready in 300 ms\n  ➜  Local:   http://localhost:5173/'), 'ready');
  assert.equal(serverState('***************************\nAPPLICATION FAILED TO START\n'), 'failed');
  assert.equal(serverState('> Task :compileJava\n'), 'starting');
  assert.equal(serverUrl('Tomcat started on port 8080 (http) with context path'), 'http://localhost:8080');
  assert.equal(serverUrl('Uvicorn running on http://0.0.0.0:8000 (Press CTRL+C)'), 'http://localhost:8000');
});

test('끼어들기 메시지', () => {
  const m = interjectionMessage(['포트를 8081 로 바꿔', ' '], '도구 실행 중');
  assert.match(m, /^\[사용자 끼어들기 — 최우선\] \(도구 실행 중\)\n포트를 8081 로 바꿔/);
});

const unix = process.platform !== 'win32';

test('RUN: 자식이 출력 통로를 붙잡아도 중단하면 바로 돌아오고 자식까지 종료', { skip: !unix }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runkit-'));
  const pidFile = path.join(dir, 'pid');
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 800);
  const t0 = Date.now();
  // 예전에는 셸만 죽어서 sleep 이 통로를 붙잡고 영원히 멈췄다
  const r = await runShell(`sleep 120 & echo $! > ${pidFile}; echo started; wait`, dir, ctl.signal);
  assert.ok(Date.now() - t0 < 7000, `took ${Date.now() - t0}ms`);
  assert.match(r.output, /started[\s\S]*중단/);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  await new Promise((res) => setTimeout(res, 300));
  assert.throws(() => process.kill(pid, 0), 'sleep 자식도 종료돼야 함');
});

test('RUN 서버: 준비 완료 문구가 나오면 바로 돌아오고 백그라운드로 계속 실행 · 실패 문구는 종료', { skip: !unix }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runkit-'));
  const srv = `node -e "setTimeout(()=>console.log('Tomcat started on port 18999 (http)'),500); setInterval(()=>{},1000)"`;
  const t0 = Date.now();
  const r = await runServer(srv, dir, new AbortController().signal, () => undefined, 20);
  assert.ok(r.ok && Date.now() - t0 < 5000);
  assert.match(r.text, /서버 시작됨[\s\S]*http:\/\/localhost:18999/);
  assert.equal(runningServers().length, 1);
  assert.match(fs.readFileSync(path.join(dir, '.yang', 'run', fs.readdirSync(path.join(dir, '.yang', 'run'))[0]), 'utf8'), /Tomcat started/);
  stopAllServers();
  const bad = await runServer(`node -e "console.log('APPLICATION FAILED TO START'); setInterval(()=>{},1000)"`, dir, new AbortController().signal, () => undefined, 20);
  assert.ok(!bad.ok);
  assert.match(bad.text, /서버 시작 실패/);
  // 끼어들기(신호) → 기다림만 멈추고 서버는 유지
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 600);
  const waiting = await runServer(`node -e "setInterval(()=>console.log('compiling...'),200)"`, dir, ctl.signal, () => undefined, 20);
  assert.match(waiting.text, /기다림을 멈춤/);
  assert.equal(runningServers().length, 1);
  stopAllServers();
});

test('npm restart 도 서버 명령', () => {
  assert.ok(isLongRunning('cd frontend && npm restart'));
});
