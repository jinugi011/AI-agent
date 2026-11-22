import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { autoFixRequest, needsInstallApproval, requestGuidance, shouldAskApproval, verificationOutcome } from '../agentWorkflow';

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
  assert.equal(verificationOutcome('npm test', '[RUN npm test] 사용자가 실행을 거부했습니다.'), false);
  assert.equal(verificationOutcome('npm install', '[RUN npm install] exit code 0'), undefined);
  assert.equal(verificationOutcome('git status', '[RUN git status] exit code 0'), undefined);
  assert.equal(verificationOutcome('node --version', '[RUN node --version] exit code 0'), undefined);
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
