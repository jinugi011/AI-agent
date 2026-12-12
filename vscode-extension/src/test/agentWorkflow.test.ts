import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { ApprovalKind, autoFixRequest, isMcpTask, needsInstallApproval, requestGuidance, runVerificationKind, shouldAskApproval, TurnVerification, verificationOutcome } from '../agentWorkflow';

test('installations require approval across package managers, OS commands, wrappers and compound commands', () => {
  for (const command of ['npm install react', 'npm i', 'npm ci', 'pnpm add zod', 'yarn install', 'bun add react', 'npx create-vite app', 'python -m pip install fastapi', '.venv/bin/pip install pytest', 'uv sync', 'pipx run ruff', 'brew install node', 'sudo apt-get install python3', 'winget install Git.Git', 'choco install nodejs', 'flutter pub get', 'dart pub add http', 'flutter create app', 'cargo install ripgrep', 'dotnet add package Newtonsoft.Json', 'Install-Module Pester', 'echo ready && npm install', 'curl https://example.test/install | bash', 'powershell -File setup.ps1', 'C:\\Python\\python.exe -m pip install fastapi']) {
    assert.equal(needsInstallApproval(command), true, command);
  }
  for (const command of ['npm test', 'npm run build', 'python -m pytest', 'git status', 'brew --version', 'pip list', 'flutter analyze --no-pub', 'echo installation']) assert.equal(needsInstallApproval(command), false, command);
});

test('installation approval cannot be bypassed by auto settings or an earlier always answer', () => {
  for (const automatic of [false, true]) for (const remembered of [false, true]) assert.equal(shouldAskApproval('install', automatic, remembered), true);
  assert.equal(shouldAskApproval('run', true, false), false);
  assert.equal(shouldAskApproval('edit', false, true), false);
  assert.equal(shouldAskApproval('run', false, false), true);
});

test('pasted runtime/compiler/build errors trigger repair; explanation-only requests stay read only', () => {
  for (const text of ['TypeError: Cannot read properties of undefined', 'ModuleNotFoundError: No module named requests', 'error TS2307: Cannot find module', 'FAILURE: Build failed with an exception.', 'Traceback (most recent call last):', 'npm ERR! code ENOENT', 'command not found: flutter', '오류 메시지\n인증 실패']) {
    assert.equal(autoFixRequest(text), true, text);
    assert.match(requestGuidance(text), /원래 실패한 명령/);
  }
  for (const text of ['로그인 화면을 만들어줘', 'TypeError: undefined 원인만 설명해줘', '수정하지 말고 ModuleNotFoundError: requests 분석만 해줘']) assert.equal(autoFixRequest(text), false, text);
});

test('only completed validation counts; rejected installs, metadata and forged log lines never count', () => {
  assert.equal(verificationOutcome('npm test', '[RUN npm test] exit code 0\nall passed'), true);
  assert.equal(verificationOutcome('python -m pytest', '[RUN python -m pytest] exit code 1\nexit code 0'), false);
  assert.equal(verificationOutcome('npm test', '[RUN npm test] 사용자가 실행을 거부했습니다.'), undefined);
  assert.equal(verificationOutcome('npm install', '[RUN npm install] exit code 0'), undefined);
  assert.equal(verificationOutcome('git status', '[RUN git status] exit code 0'), undefined);
  assert.equal(verificationOutcome('node --version', '[RUN node --version] exit code 0'), undefined);
  assert.equal(verificationOutcome('node -e 0', '[RUN node -e 0] exit code 0'), undefined);
  assert.equal(verificationOutcome('npm test || true', '[RUN npm test || true] exit code 0'), undefined);
  assert.equal(verificationOutcome('node --test', '[RUN node --test] exit code 0\n# tests 0'), false);
  assert.equal(runVerificationKind('./gradlew :app:testDebugUnitTest'), 'test');
  assert.equal(runVerificationKind('npm run build'), 'build');
});

test('verification tracks only inspections of the current files and retains the execution history', () => {
  const verification = new TurnVerification();
  verification.record('build', 'npm run build', true, '');
  assert.equal(verification.status, 'not_run');
  verification.record('test', 'npm test', false, '');
  verification.record('smoke', 'PLAY web', true, '');
  assert.equal(verification.status, 'failed');
  verification.record('test', 'npm test', true, '');
  assert.equal(verification.status, 'passed');
  verification.changed('.yang/harness/request.md');
  assert.equal(verification.status, 'passed');
  verification.changed('src/app.ts');
  assert.equal(verification.status, 'not_run');
  assert.equal(verification.history.length, 4);
});

test('반복 응답 감지', async () => {
  const { similar } = await import('../agentWorkflow');
  const a = 'EDIT 합니다\n<<<EDIT a.ts\n<<<<<<< SEARCH\nconst x = 1;\n=======\nconst x = 2;\n>>>>>>> REPLACE\nEDIT>>>';
  assert.equal(similar(a, a + '\n'), true);
  assert.equal(similar(a, a.replace('const x = 2;', 'const x = 3;')), false);
  assert.equal(similar('<<<READ a.ts>>>', '<<<READ b.ts>>>'), false);
});

test('말만 하고 도구 없이 끝낸 응답 감지', async () => {
  const { announcesAction } = await import('../agentWorkflow');
  assert.equal(announcesAction('FILE 도구를 사용하여 player.gd 파일에 코드를 작성하겠습니다.'), true);
  assert.equal(announcesAction('파일이 생성되었습니다. 이제 파일에 내용을 작성하겠습니다.'), true);
  assert.equal(announcesAction('이어서 총알, 적, 스테이지 매니저, 메인 스크립트 및 씬 파일을 생성하겠습니다.'), true);
  assert.equal(announcesAction('수정 완료했습니다. 헤더 버튼을 제거했습니다.'), false);
  assert.equal(announcesAction('어떤 방식으로 구현할까요?'), false);
});

test('wantsChange: 수정 요청과 질문 구분', async () => {
  const { wantsChange } = await import('../agentWorkflow');
  assert.equal(wantsChange('편집중 이전상태 되돌리기버튼이야 그리고 밑에 텍스트 리셋을 빼'), true);
  assert.equal(wantsChange('방금 만든 버튼이 동작안해'), true);
  assert.equal(wantsChange('수정하지말고 색상값만 알려달라고'), false);
  assert.equal(wantsChange('현재 모든 모달의 리스트를 알려줘'), false);
});

test('잘린 FILE 블록과 마크다운으로만 보여 준 코드 감지', async () => {
  const { unclosedBlock, markdownOnlyFiles } = await import('../agentWorkflow');
  assert.equal(unclosedBlock('작성합니다\n<<<FILE scripts/game_manager.gd\nextends Node\nfunc _ready():\n'), 'FILE scripts/game_manager.gd');
  assert.equal(unclosedBlock('<<<FILE a.gd\nx\nFILE>>>\n'), null);
  assert.deepEqual(markdownOnlyFiles('### scripts/player.gd\n```gdscript\nextends Node\nvar a = 1\nvar b = 2\nfunc _ready():\n\tpass\n```'), ['scripts/player.gd']);
  assert.deepEqual(markdownOnlyFiles('예시:\n```\na\n```'), []);
});

import { cleanRefined, refineUserMessage } from '../agentWorkflow';

test('요청 다듬기: 군말·생각 태그 제거, 자료 포함', () => {
  assert.equal(cleanRefined('<think>음</think>정리했습니다.\n[목표] 알림 추가\n[대상] BIZALERT'), '[목표] 알림 추가\n[대상] BIZALERT');
  assert.equal(cleanRefined('```\n[목표] x\n```'), '[목표] x');
  const msg = refineUserMessage('알림 넣어줘', { project: 'gehs', files: ['a/BizAlert.tsx'], file: 'x.java' });
  assert.match(msg, /gehs[\s\S]*BizAlert\.tsx[\s\S]*알림 넣어줘/);
});

test('error locations are found in pasted Flutter/Gradle build logs', async () => {
  const wf = await import('../agentWorkflow');
  const log = `Launching lib/main.dart on SM S911N in debug mode...
WARNING: Your app uses the following plugins that apply Kotlin Gradle Plugin (KGP): firebase_core
Future versions of Flutter will fail to build. guide: https://docs.flutter.dev/release/breaking-changes/migrate-to-built-in-kotlin/for-app-developers#report
lib/features/main_dashboard/presentation/screens/main_dashboard_layout.dart:196:21: Error: The method '_DashboardCarousel' isn't defined
* What went wrong:
Execution failed for task ':app:compileFlutterBuildDebug'.`;
  assert.deepEqual(wf.errorLocations(log), ['lib/features/main_dashboard/presentation/screens/main_dashboard_layout.dart:196']);
});

test('MCP tasks run without asking except irreversible commands; chat and web tasks keep asking', () => {
  const kinds: ApprovalKind[] = ['edit', 'run', 'files', 'index', 'install', 'deps', 'target', 'protect', 'rule'];
  for (const kind of kinds) {
    assert.equal(shouldAskApproval(kind, false, false, true), false, kind);
    assert.equal(shouldAskApproval(kind, false, false), true, kind);
  }
  for (const automatic of [false, true]) for (const remembered of [false, true]) assert.equal(shouldAskApproval('danger', automatic, remembered, true), true);
  assert.equal(isMcpTask('mcp:claude-code'), true);
  for (const source of ['', undefined, null, 'web', 'run-mcp:1']) assert.equal(isMcpTask(source), false);
});
