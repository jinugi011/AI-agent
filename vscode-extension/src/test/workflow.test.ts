import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { buildUnifiedDiff, changeTaskPrompt, workflowRequest, workflowTask } from '../workflow';
import { harnessFromRequestPrompt } from '../harnesskit';

test('원격 LangChain 요청: 하네스·수정 모드·자연어 줄바꿈 보존', () => {
  assert.deepEqual(workflowRequest('하네스 주문 취소\n배송 중 취소 불가'), { goal: '주문 취소\n배송 중 취소 불가', mode: 'harness' });
  assert.deepEqual(workflowRequest('수정 결제 API 타임아웃 변경'), { goal: '결제 API 타임아웃 변경', mode: 'change' });
  assert.deepEqual(workflowRequest('로그인 기능'), { goal: '로그인 기능', mode: 'implementation' });
  assert.deepEqual(workflowRequest('harness'), { goal: '', mode: 'harness' });
  const task = workflowTask('주문 취소', '- [ ] R1 재고 복구');
  const prompt = harnessFromRequestPrompt(task, '.yang/harness/work.md', 'npm test');
  assert.match(prompt, /Given\/When\/Then/);
  assert.match(prompt, /재고 복구/);
  assert.match(prompt, /npm test/);
  const cp = changeTaskPrompt('결제 수정', '## 참고 문서\n스펙');
  assert.match(cp, /기존 코드 수정 모드/);
  assert.match(cp, /스펙/);
});

test('buildUnifiedDiff: 생성·수정·삭제 diff 생성', () => {
  const created = buildUnifiedDiff(null, 'line1\nline2\n', 'src/new.ts');
  assert.match(created, /^--- \/dev\/null\n\+\+\+ b\/src\/new\.ts\n@@ -0,0 \+1,2 @@\n\+line1\n\+line2$/);

  const modified = buildUnifiedDiff('a\nb\nc\nd\n', 'a\nb2\nc\nd\n', 'src/app.ts');
  assert.match(modified, /--- a\/src\/app\.ts\n\+\+\+ b\/src\/app\.ts/);
  assert.match(modified, /-b\n\+b2/);

  const deleted = buildUnifiedDiff('old1\nold2\n', null, 'src/old.ts');
  assert.match(deleted, /\+\+\+ \/dev\/null/);
  assert.match(deleted, /-old1\n-old2/);
});

test('noteFailure: 요약 · 중복 제거 · 최대 12개', () => {
  const { noteFailure } = require('../agentWorkflow');
  const list: string[] = [];
  assert.equal(noteFailure(list, 'CHECK 오류', '[자동 검사] 오류 1개\nsrc/Page.jsx:12 onClose is not defined\n\n'), true);
  assert.equal(list[0], 'CHECK 오류: [자동 검사] 오류 1개 / src/Page.jsx:12 onClose is not defined');
  assert.equal(noteFailure(list, 'CHECK 오류', '[자동 검사] 오류 1개\nsrc/Page.jsx:12 onClose is not defined'), false);
  assert.equal(noteFailure(list, 'x', '   '), false);
  for (let i = 0; i < 20; i++) noteFailure(list, 'r', `e${i}`);
  assert.equal(list.length, 12);
});
