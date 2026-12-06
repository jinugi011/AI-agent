import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as dev from '../devkit';
import * as pg from '../progress';

const FAIL_JSON = [
  '{"suite":{"id":0,"platform":"vm","path":"/p/test/dtest_test.dart"},"type":"suite","time":0}',
  '{"test":{"id":1,"name":"loading /p/test/dtest_test.dart","suiteID":0,"groupIDs":[],"metadata":{"skip":false,"skipReason":null},"line":null,"column":null,"url":null},"type":"testStart","time":0}',
  '{"testID":1,"result":"success","skipped":false,"hidden":true,"type":"testDone","time":530}',
  '{"test":{"id":3,"name":"adds","suiteID":0,"groupIDs":[2],"metadata":{"skip":false,"skipReason":null},"line":4,"column":3,"url":"file:///p/test/dtest_test.dart"},"type":"testStart","time":537}',
  '{"testID":3,"result":"success","skipped":false,"hidden":false,"type":"testDone","time":539}',
  '{"test":{"id":4,"name":"fails on purpose","suiteID":0,"groupIDs":[2],"metadata":{"skip":false,"skipReason":null},"line":174,"column":5,"url":"package:flutter_test/src/widget_tester.dart","root_line":7,"root_column":3,"root_url":"file:///p/test/dtest_test.dart"},"type":"testStart","time":540}',
  '{"testID":4,"error":"Expected: <7>\\n  Actual: <6>\\nmath\\n","stackTrace":"package:matcher           expect\\ntest/dtest_test.dart 8:5  main.<fn>\\n","isFailure":true,"type":"error","time":548}',
  '{"testID":4,"result":"failure","skipped":false,"hidden":false,"type":"testDone","time":549}',
  '{"success":false,"type":"done","time":553}',
].join('\n');

test('flutter/dart JSON 결과: 실패 이름·내 테스트 파일 줄·기대값', () => {
  const s = dev.parseDartJson('Resolving…\n' + FAIL_JSON, '/p');
  assert.equal(s.passed, 1);
  assert.equal(s.ok, false);
  assert.equal(s.failed.length, 1);
  assert.deepEqual([s.failed[0].name, s.failed[0].file, s.failed[0].line], ['fails on purpose', 'test/dtest_test.dart', 7]);
  assert.ok(s.failed[0].message.includes('Expected: <7>') && s.failed[0].message.includes('Actual: <6>'));
  const text = dev.formatTestSummary('flutter test', s, '');
  assert.ok(text.includes('실패 1') && text.includes('test/dtest_test.dart:7'));
});

test('flutter/dart JSON: 테스트 파일 컴파일 오류', () => {
  const out = [
    '{"test":{"id":1,"name":"loading /p/test/broken_test.dart","suiteID":0,"groupIDs":[],"metadata":{"skip":false,"skipReason":null},"line":null,"column":null,"url":null},"type":"testStart","time":0}',
    '{"testID":1,"error":"Failed to load \\"test/broken_test.dart\\":\\ntest/broken_test.dart:2:38: Error: A value of type \'String\' can\'t be assigned to a variable of type \'int\'.","stackTrace":"package:test_core/src/runner/vm/platform.dart 335:7   VMPlatform._compileToKernel","isFailure":false,"type":"error","time":140}',
    '{"testID":1,"result":"error","skipped":false,"hidden":false,"type":"testDone","time":143}',
    '{"success":false,"type":"done","time":144}',
  ].join('\n');
  const s = dev.parseDartJson(out, '/p');
  assert.equal(s.failed.length, 1);
  assert.equal(s.failed[0].file, 'test/broken_test.dart');
  assert.ok(s.failed[0].name.includes('컴파일 오류') && s.failed[0].message.includes("can't be assigned"));
});

test('다른 테스트 도구 결과 해석', () => {
  const py = dev.parseTestText('pytest', 'tests/test_a.py:12: AssertionError\nFAILED tests/test_a.py::test_sum - assert 3 == 4\n1 failed, 5 passed in 0.2s', 1);
  assert.deepEqual([py.passed, py.failed[0].name, py.failed[0].line], [5, 'test_sum', 12]);
  const jest = dev.parseTestText('jest', 'FAIL src/a.test.ts\n  ● sum › adds\n\n    expect(received).toBe(expected)\n      at Object.<anonymous> (src/a.test.ts:5:13)\nTests:       1 failed, 3 passed, 4 total', 1);
  assert.deepEqual([jest.passed, jest.failed[0].name, jest.failed[0].file, jest.failed[0].line], [3, 'sum › adds', 'src/a.test.ts', 5]);
  const gr = dev.parseTestText('gradle', 'CalcTest > adds() FAILED\n    org.opentest4j.AssertionFailedError at CalcTest.kt:9\n3 tests completed, 1 failed', 1);
  assert.deepEqual([gr.passed, gr.failed[0].name], [2, 'CalcTest > adds()']);
});

test('TEST 계획: 가장 가까운 프로젝트 파일 · 짝 테스트', () => {
  const files = new Set(['pubspec.yaml', 'test/widget_test.dart', 'lib/data/db/app_database.dart', 'test/data/db/app_database_test.dart',
    'web/package.json', 'web/node_modules/.bin/vitest', 'web/src/a.ts', 'web/src/a.test.ts']);
  const ex = (r: string) => files.has(r) || [...files].some((f) => f.startsWith(r + '/'));
  const rd = (r: string) => (r === 'pubspec.yaml' ? 'name: x\ndependencies:\n  flutter:\n    sdk: flutter\n' : r === 'web/package.json' ? '{"devDependencies":{"vitest":"1"}}' : null);
  const plans = dev.testPlans(['test/widget_test.dart', 'web/src/a.test.ts'], ex, rd);
  assert.deepEqual(plans.map((p) => [p.kind, p.dir, p.args.join(' ')]), [['flutter', '.', 'test --reporter json test/widget_test.dart'], ['vitest', 'web', 'run src/a.test.ts']]);
  assert.deepEqual(dev.testPlans([], ex, rd)[0].args, ['test', '--reporter', 'json']);
  assert.deepEqual(dev.relatedTests(['lib/data/db/app_database.dart', 'web/src/a.ts', 'README.md'], ex), ['test/data/db/app_database_test.dart', 'web/src/a.test.ts']);
  assert.ok(!dev.safeRelPath('../x') && !dev.safeRelPath('/etc') && !dev.safeRelPath('-rf') && !dev.safeRelPath('a;rm') && dev.safeRelPath('test/a_test.dart'));
});

test('의존성 후속 작업: pubspec → pub get · part .g.dart → build_runner', () => {
  const texts: Record<string, string> = {
    'pubspec.yaml': 'dependencies:\n  flutter:\n    sdk: flutter\ndev_dependencies:\n  build_runner: ^2.4.14\n',
    'lib/data/db/app_database.dart': "import 'package:drift/drift.dart';\npart 'app_database.g.dart';\n@DriftDatabase(tables: [Kids])\nclass AppDatabase {}\n",
    'lib/screens/home.dart': 'class Home {}',
  };
  const ex = (r: string) => r in texts;
  const rd = (r: string) => texts[r] ?? null;
  const acts = dev.depsFollowUp(['pubspec.yaml', 'lib/data/db/app_database.dart', 'lib/screens/home.dart', 'lib/data/db/app_database.g.dart'], ex, rd);
  assert.deepEqual(acts.map((a) => `${a.kind}:${a.cmd} ${a.args.join(' ')}`), ['pub-get:flutter pub get', 'codegen:dart run build_runner build --delete-conflicting-outputs']);
  assert.deepEqual(dev.depsFollowUp(['lib/screens/home.dart'], ex, rd), []);
});

test('설치 명령 구분 · 시간 제한 · 기준 갱신 · 실패 원인', () => {
  for (const c of ['flutter pub get', 'flutter pub add drift', 'npm ci', 'npm install', 'cd ios && pod install', 'pip install -r requirements.txt']) assert.ok(dev.projectLocalInstall(c), c);
  for (const c of ['brew install cocoapods', 'npm install -g typescript', 'sudo gem install cocoapods', 'flutter pub get; rm -rf x']) assert.ok(!dev.projectLocalInstall(c), c);
  assert.equal(dev.commandTimeout('flutter build apk'), 900_000);
  assert.equal(dev.commandTimeout('ls -la'), 300_000);
  assert.ok(dev.updatesTestBaseline('flutter test --update-goldens'));
  assert.ok(dev.updatesTestBaseline('npx jest -u'));
  assert.ok(!dev.updatesTestBaseline('flutter test'));
  assert.ok(dev.installFailureHint('Because babecare depends on drift ^3.0.0 which doesn\'t match any versions, version solving failed.').includes('버전 충돌'));
  assert.ok(dev.installFailureHint('zsh: command not found: pod').includes('CocoaPods'));
  assert.ok(dev.installFailureHint('SocketException: Failed host lookup').includes('네트워크'));
  assert.equal(dev.installFailureHint('all good'), '');
});

test('개발 환경 요약 · 기기 고르기', () => {
  const env = dev.formatEnv('darwin', 'arm64', [
    { label: 'flutter', ok: true, out: '{"frameworkVersion":"3.38.1","channel":"stable","dartSdkVersion":"3.10.0"}' },
    { label: 'devices', ok: true, out: '[{"name":"macOS","id":"macos","targetPlatform":"darwin","emulator":false}]' },
    { label: 'emulators', ok: true, out: '2 available emulators:\n\napple_ios_simulator • iOS Simulator • Apple • ios\nPixel_8              • Pixel 8       • Google • android\n' },
    { label: 'CocoaPods', ok: false, out: '' },
  ]);
  assert.ok(env.includes('Flutter 3.38.1') && env.includes('macOS [macos]') && env.includes('apple_ios_simulator') && env.includes('설치 안 됨(또는 PATH 에 없음): CocoaPods'));
  assert.equal(dev.pickEmulator('apple_ios_simulator • iOS Simulator • Apple • ios\nPixel_8 • Pixel 8 • Google • android', 'darwin'), 'apple_ios_simulator');
  assert.equal(dev.pickEmulator('apple_ios_simulator • iOS Simulator • Apple • ios\nPixel_8 • Pixel 8 • Google • android', 'win32'), 'Pixel_8');
  assert.equal(dev.pickFlutterDevice([{ id: 'chrome', targetPlatform: 'web-javascript' }, { id: 'ABC', targetPlatform: 'ios', emulator: true }]), 'ABC');
});

test('진행 상황 한 줄: 프롬프트 · 생각 · 답(쓰는 파일)', () => {
  const t0 = 1_000_000;
  const s = pg.newProgress(3, 30, 81_000, t0);
  assert.ok(pg.progressText(s, t0 + 2000).includes('단계 3/30') && pg.progressText(s, t0 + 2000).includes('3.0만'));
  pg.applyStatus(s, { phase: 'prompt', done: 0, total: 20000, cached: 8000 }, t0 + 1000);
  pg.applyStatus(s, { phase: 'prompt', done: 5000, total: 20000 }, t0 + 11_000);
  const p = pg.progressText(s, t0 + 11_000);
  assert.ok(p.includes('5,000/2.0만 토큰 (25%)') && p.includes('남은 예상 0:30') && p.includes('재사용'), p);
  pg.applyStatus(s, { phase: 'think', tokens: 300, budget: 1500, tail: '먼저 app_database.dart 를 확인해야' }, t0 + 20_000);
  const th = pg.progressText(s, t0 + 40_000);
  assert.ok(th.includes('생각 중 300/1,500 토큰') && th.includes('app_database.dart'), th);
  assert.equal(pg.phaseLog('prompt', s, t0 + 40_000).includes('생각 시작'), true);
  for (const tok of ['설명\n', '<<<FILE lib/a.dart\n', 'class A {}\n', 'void f() {}\n']) pg.applyToken(s, tok, t0 + 50_000);
  const an = pg.progressText(s, t0 + 52_000);
  assert.ok(an.includes('답 쓰는 중 4 토큰') && an.includes('FILE lib/a.dart 작성 중 (2줄)'), an);
  pg.applyToken(s, 'FILE>>>\n', t0 + 53_000);
  assert.ok(!pg.progressText(s, t0 + 53_000).includes('작성 중'));
});

import { RecoveryLedger, errorSignature, failureLine } from '../recovery';
import * as cp from '../compress';

test('막힘 대응: 같은 실패 2번째 → 원인·대안 · 3번째 → WEB · 4번째 → 보고 · 성공하면 해결', () => {
  const L = new RecoveryLedger();
  const fail = (n: number) => `[RUN flutter build ios] exit code 1\nError (Xcode): Undefined symbol: _sqlite3_open at line ${n}\n`;
  assert.equal(L.observe('run', 'flutter build ios', fail(10), 1), '');
  const p2 = L.observe('run', 'flutter build ios', fail(22), 2);
  assert.ok(p2.includes('같은 실패 2번째') && p2.includes('원인 파악') && p2.includes('flutter clean'), p2);
  assert.ok(L.observe('run', 'flutter build ios', fail(30), 3).includes('WEB 으로 검색'));
  assert.ok(L.observe('run', 'flutter build ios', fail(40), 4).includes('멈추고 보고'));
  assert.equal(L.unresolved().length, 1);
  assert.equal(L.observe('run', 'flutter build ios', '[RUN flutter build ios] exit code 0\nBuilt', 5), '');
  assert.equal(L.unresolved().length, 0);
  assert.equal(errorSignature("Error at 'lib/a.dart' line 12"), errorSignature("Error at 'lib/b.dart' line 99"));
  assert.equal(failureLine('run', '[RUN ls] exit code 0\nok'), null);
  assert.ok(failureLine('test', '[TEST flutter test] ✗ 실패 — 통과 1 · 실패 1\n1) adds  (test/a_test.dart:7)\n   Expected: <7>'));
  // 다른 명령의 실패는 따로 센다
  const L2 = new RecoveryLedger();
  L2.observe('run', 'npm run build', '[RUN npm run build] exit code 1\nerror TS2304', 1);
  assert.equal(L2.observe('test', 'src/a.test.ts', '[TEST vitest] ✗ 실패 — 통과 0 · 실패 1\nboom', 2), '');
});

test('대화 압축: 예전 READ 지우기 · 요약으로 재구성', () => {
  const big = 'x\n'.repeat(400);
  const h: cp.Msg[] = [
    { role: 'user', content: '## 사용자 요청\nDB 고쳐줘' },
    { role: 'assistant', content: '<<<READ lib/db.dart>>>' },
    { role: 'user', content: `[도구 결과]\n[READ lib/db.dart] 1-400 / 400줄\n${big}\n\n[LIST lib] 3개\na.dart` },
    { role: 'assistant', content: '<<<EDIT lib/db.dart\n<<<<<<< SEARCH\nx\n=======\ny\n>>>>>>> REPLACE\nEDIT>>>' },
    { role: 'user', content: '[도구 결과]\n[Edit lib/db.dart] 완료 (+1 −1)' },
    { role: 'assistant', content: '<<<RUN flutter test>>>' },
    { role: 'user', content: '[도구 결과]\n[RUN flutter test] exit code 0' },
  ];
  const before = cp.historyChars(h);
  assert.ok(cp.dropStaleReads(h) > 500);
  assert.ok(h[2].content.includes('[READ lib/db.dart] (예전에 읽은 내용') && h[2].content.includes('[LIST lib] 3개'));
  assert.ok(cp.historyChars(h) < before);
  const req = h[0];
  const nh = cp.rebuildWithSummary(h, '## 목표\nDB 고치기\n## 한 일\n- lib/db.dart 수정', req);
  assert.equal(nh[0].role, 'user');
  assert.ok(nh[0].content.startsWith('[이전 작업 요약') && nh[0].content.includes('DB 고쳐줘'));
  assert.deepEqual(nh.slice(1).map((m) => m.role), ['assistant', 'user']);
  const manual = cp.rebuildWithSummary(h, '요약 내용이 충분히 깁니다', undefined, 0);
  assert.deepEqual(manual.map((m) => m.role), ['user', 'assistant']);
});

test('findRepetition: 같은 문장 반복을 끊고 코드 블록은 건드리지 않음', async () => {
  const { findRepetition } = await import('../recovery');
  const unit = '(작업 계획)\nI need to check the actual provider types. Let me read the providers file.\n';
  const t = '파일을 확인합니다.\n' + unit.repeat(4);
  const cut = findRepetition(t);
  assert.equal(t.slice(0, cut), '파일을 확인합니다.\n' + unit.trimEnd());
  assert.equal(t.slice(0, cut).split('I need to check').length - 1, 1);
  assert.equal(findRepetition('짧음.\n짧음.\n짧음.\n'), -1);
  assert.equal(findRepetition('<<<FILE a.txt\n' + 'same long line of code goes here ok\n'.repeat(5)), -1);
  assert.equal(findRepetition('한 번만 말하는 충분히 긴 문장입니다 정말로요.\n다른 문장입니다 이것도 충분히 길어요.\n'), -1);
});
