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

test('스타일 변경 요청에는 정의를 따라가 찾는 안내', () => {
  const { requestGuidance } = require('../agentWorkflow');
  assert.match(requestGuidance('Ptw2011StatusFlow 의 배경색상을 FFFFD2 로 변경해줘'), /화면 스타일 변경/);
  assert.match(requestGuidance('연한 노랑색 말고 연한 파랑색으로 변경해줘'), /화면 스타일 변경/);
  assert.equal(requestGuidance('이 색상은 어디서 정의돼?'), '');
});

test('수정 대상 확인: 요청에 없는 파일만 묻는다', () => {
  const { needsTargetConfirm, screenIds } = require('../agentWorkflow');
  assert.deepEqual(screenIds('PTW2011 의 Progress Status 배경색'), ['ptw2011']);
  // 오늘 실제 사례: PTW2011 요청인데 SCJ1040 을 고치려 함 → 묻기
  assert.equal(needsTargetConfirm('frontend/src/styles/safety/SCJ1040.ts', 'PTW2011 의 배경색을 밑에 섹션이랑 같게 해줘'), true);
  // 화면 ID 가 파일 이름에 있음 → 묻지 않음
  assert.equal(needsTargetConfirm('frontend/src/styles/safety/PTW2011.ts', 'PTW2011 의 배경색 바꿔줘'), false);
  assert.equal(needsTargetConfirm('frontend/src/views/safety/PTW2010/component/Ptw2011StatusFlow.tsx', 'ptw2011 상태바'), false);
  // 공통 스타일 파일 → 묻기 (여러 화면에 영향)
  assert.equal(needsTargetConfirm('frontend/src/styles/ehscommon/common-wizard.ts', 'PTW2011 의 Progress Status 배경색'), true);
  // 파일 이름을 말했거나 지금 열린 파일이면 묻지 않음
  assert.equal(needsTargetConfirm('frontend/src/styles/ehscommon/common-wizard.ts', 'common-wizard.ts 파일의 barCard 배경색'), false);
  assert.equal(needsTargetConfirm('frontend/src/styles/ehscommon/common-wizard.ts', '이거 파랑으로', 'frontend/src/styles/ehscommon/common-wizard.ts'), false);
});
