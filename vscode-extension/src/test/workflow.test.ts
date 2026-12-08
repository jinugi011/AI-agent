import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { buildUnifiedDiff, changeTaskPrompt, workflowRequest, workflowTask } from '../workflow';

test('원격 LangChain 요청: 수정 모드·자연어 줄바꿈 보존', () => {
  assert.deepEqual(workflowRequest('주문 취소\n배송 중 취소 불가'), { goal: '주문 취소\n배송 중 취소 불가', mode: 'implementation' });
  assert.deepEqual(workflowRequest('수정 결제 API 타임아웃 변경'), { goal: '결제 API 타임아웃 변경', mode: 'change' });
  assert.deepEqual(workflowRequest('로그인 기능'), { goal: '로그인 기능', mode: 'implementation' });
  assert.match(workflowTask('주문 취소', '- [ ] R1 재고 복구'), /재고 복구/);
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

test('요청 범위: 요청·현재 파일에 나온 파일만 묻지 않는다', () => {
  const { mentionedIn } = require('../harness/pipeline');
  // 실제 사례: PTW2011 요청인데 SCJ1040 을 고치려 함 → 범위 밖 (묻기)
  assert.equal(mentionedIn('frontend/src/styles/safety/SCJ1040.ts', 'PTW2011 의 배경색을 밑에 섹션이랑 같게 해줘'), false);
  // 화면 ID 가 파일 이름에 있음 → 범위 안
  assert.equal(mentionedIn('frontend/src/styles/safety/PTW2011.ts', 'PTW2011 의 배경색 바꿔줘'), true);
  assert.equal(mentionedIn('frontend/src/views/safety/PTW2010/component/Ptw2011StatusFlow.tsx', 'ptw2011 상태바'), true);
  // 공통 스타일 파일 → 범위 밖 (여러 화면에 영향)
  assert.equal(mentionedIn('frontend/src/styles/ehscommon/common-wizard.ts', 'PTW2011 의 Progress Status 배경색'), false);
  // 파일 이름을 말했거나 지금 열린 파일이면 범위 안
  assert.equal(mentionedIn('frontend/src/styles/ehscommon/common-wizard.ts', 'common-wizard.ts 파일의 barCard 배경색'), true);
  assert.equal(mentionedIn('frontend/src/styles/ehscommon/common-wizard.ts', '이거 파랑으로', 'frontend/src/styles/ehscommon/common-wizard.ts'), true);
});
