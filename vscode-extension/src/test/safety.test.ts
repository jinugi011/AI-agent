import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { applyVerifiedEdit } from '../protocol';
import { cleansIgnored, destructiveCommand, rememberable, shouldAskApproval } from '../agentWorkflow';
import { importRefs, testGlobs, usersPattern, candidateFiles } from '../harness/links';
import { editedRegions, editedSpans } from '../editspan';

test('되돌릴 수 없는 명령은 위험으로 판별', () => {
  for (const c of ['git clean -fd', 'git clean -fdx', 'cd a && git clean -f', 'git reset --hard', 'git reset --hard HEAD~1',
    'git checkout -- src/a.ts', 'git checkout .', 'git checkout -f main', 'git stash drop', 'git stash clear', 'git push --force',
    'git push -f origin main', 'git push origin --delete feat', 'git branch -D feat', 'git rebase -i HEAD~3', 'rm -rf src',
    'rm -r build', 'sudo rm -f a', 'rmdir /s /q src', 'del /s /q *.java', 'Remove-Item -Recurse -Force src', 'find . -name "*.ts" -delete',
    'git -C sub clean -fd', 'mysql -e "DROP TABLE users"', 'git switch --discard-changes main',
    'git restore .', 'git restore src/a.ts', 'git restore --source=HEAD~1 a.ts', 'git restore --staged --worktree a.ts', 'git restore -SW a.ts', 'git -C sub restore .', 'npm test && git restore .', 'git restore --staged a.ts && git restore a.ts'])
    assert.ok(destructiveCommand(c), c);
  for (const c of ['git status', 'git diff', 'git commit -m "clean code"', 'git checkout -b feat', 'git checkout main', 'git restore --staged a.ts',
    'git push', 'git stash', 'git stash list', 'npm run clean', 'mvn clean install', './gradlew clean build', 'rm a.txt', 'echo "rm -rf"x',
    'git log --grep=clean', 'git branch -a',
    'git restore -S a.ts', 'git restore --staged .', 'git commit -m "fix restore bug"', 'git checkout -b restore', 'npm run restore', 'dotnet restore'])
    assert.equal(destructiveCommand(c), '', c);
  assert.ok(cleansIgnored('git clean -fdx') && cleansIgnored('git clean -fX') && !cleansIgnored('git clean -fd'));
});

test('위험 명령은 자동 허용·항상 허용과 무관하게 매번 묻는다', () => {
  assert.equal(shouldAskApproval('danger', true, true), true);
  assert.equal(shouldAskApproval('run', true, false), false);
  assert.equal(rememberable('danger'), false);
  assert.equal(rememberable('target'), true);
});

test('import 해석: TS 상대경로·별칭·Java 회사 패키지', () => {
  const ts = `import React from 'react';\nimport { getUser, type User as U } from '../api/user';\nimport Card from '@/components/Card';\nimport './a.css';\nconst x = require('./util');`;
  const refs = importRefs(ts, 'frontend/src/views/ptw/List.tsx');
  assert.deepEqual(refs.map((r) => r.target), ['frontend/src/views/api/user', 'frontend/src/components/Card', 'frontend/src/views/ptw/util']);
  assert.deepEqual(refs[0].names, ['getUser', 'User']);
  assert.ok(candidateFiles(refs[0]).includes('frontend/src/views/api/user.ts'));
  const java = 'package com.ehs.ptw.service;\nimport java.util.List;\nimport com.ehs.ptw.dto.PermitDto;\nimport static com.ehs.common.Util.fmt;\nimport org.springframework.stereotype.Service;';
  const jr = importRefs(java, 'src/main/java/com/ehs/ptw/service/PermitService.java');
  assert.deepEqual(jr.map((r) => r.target), ['com/ehs/ptw/dto/PermitDto', 'com/ehs/common/Util']);
  assert.ok(new RegExp(usersPattern('src/main/java/com/ehs/ptw/dto/PermitDto.java')).test('import com.ehs.ptw.dto.PermitDto;'));
  assert.ok(new RegExp(usersPattern('frontend/src/api/user.ts')).test(`import { getUser } from '../../api/user'`));
  assert.ok(!new RegExp(usersPattern('frontend/src/api/user.ts')).test(`import { getUser } from '../../api/userList'`));
  assert.deepEqual(testGlobs('a/PermitService.java'), ['**/PermitServiceTest.{java,kt}', '**/PermitServiceTests.{java,kt}']);
});

test('수정 후 내용 표시', () => {
  const after = ['a', 'b', 'c', 'NEW1', 'NEW2', 'd', 'e', 'f', 'g'].join('\n');
  const r = editedRegions(after, ['NEW1\nNEW2']);
  assert.ok(r.includes('    4| NEW1') && r.includes('    2| b') && r.includes('    7| e') && !r.includes('    8| f'));
});

test('EDIT 직후 보여 준 구간은 다시 READ 없이 이어서 고칠 수 있다', () => {
  const after = Array.from({ length: 30 }, (_, i) => `line${i + 1}`).join('\n').replace('line10', 'NEW10');
  const spans = editedSpans(after, ['NEW10']);
  assert.equal(after.slice(spans[0].start, spans[0].end), 'line8\nline9\nNEW10\nline11\nline12');
  assert.equal(applyVerifiedEdit(after, [{ search: 'line11', replace: 'X11' }], spans).applied, 1);
  assert.equal(applyVerifiedEdit(after, [{ search: 'line25', replace: 'X25' }], spans).applied, 0);
  const crlf = after.replace(/\n/g, '\r\n');
  assert.equal(applyVerifiedEdit(crlf, [{ search: 'line9', replace: 'X9' }], editedSpans(crlf, ['NEW10'])).applied, 1);
});
