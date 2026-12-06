import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { confident, i18nEntries, rankScreens, screenLabels, screenOf } from '../screenFind';
import { buildTargets, parseBuildErrors, relevantError } from '../buildCheck';
import { formatGrep } from '../grepFormat';

test('스크린샷 분석 글에서 화면 글자 뽑기', () => {
  const desc = '## 화면 식별\n없음\n## 글자\n- 작업허가 진행현황\n- 허가번호\n- 조회\n- "화기작업 승인대기"\n- 2026-12-01\n- 버튼: 신청서 작성\n## 구조\n상단에 제목이 있습니다.';
  assert.deepEqual(screenLabels(desc), ['작업허가 진행현황', '허가번호', '화기작업 승인대기', '신청서 작성']);
});

test('화면 단위와 점수: 흔한 글자는 가중치 낮게, 1위가 확실한지', () => {
  assert.equal(screenOf('frontend/src/views/safety/PTW1010/PTW1011.tsx'), 'PTW1011');
  assert.equal(screenOf('frontend/src/views/safety/ptw/List.tsx'), 'safety/ptw');
  const hits = new Map<string, Set<string>>([
    ['작업허가 진행현황', new Set(['src/views/PTW1010.tsx'])],
    ['허가번호', new Set(['src/views/PTW1010.tsx', 'src/views/SJS1010.tsx'])],
    ['신청서 작성', new Set(['src/views/PTW1010.tsx'])],
    ['검색조건', new Set(['src/views/SJS1010.tsx', 'src/views/PTW1010.tsx', 'src/views/ABC1000.tsx'])],
  ]);
  const r = rankScreens(hits);
  assert.equal(r[0].screen, 'PTW1010');
  assert.ok(confident(r));
  assert.ok(!confident(rankScreens(new Map([['허가번호', new Set(['a/PTW1010.tsx', 'a/SJS1010.tsx'])], ['신청', new Set(['a/PTW1010.tsx', 'a/SJS1010.tsx'])]]))));
  assert.deepEqual(i18nEntries('ptw.title=\\uc791\\uc5c5\\ud5c8\\uac00\n  "ptw.no": "허가번호",'), [['ptw.title', '작업허가'], ['ptw.no', '허가번호']]);
});

test('빌드 대상과 오류 해석', () => {
  const files = new Set(['gradlew', 'build.gradle', 'modules/ptw/build.gradle', 'frontend/tsconfig.json']);
  const t = buildTargets(['modules/ptw/src/main/java/com/x/A.java', 'frontend/src/a.tsx', 'README.md'], (r) => files.has(r));
  assert.deepEqual(t.map((x) => `${x.kind}:${x.dir}`), ['gradle:.', 'tsc:frontend']);
  const javac = '/w/modules/ptw/src/main/java/com/x/A.java:12: error: cannot find symbol\n    foo(1);\n  symbol:   method foo(int)\n  location: class A\n';
  assert.deepEqual(parseBuildErrors('gradle', javac, '.', '/w'), [{ file: 'modules/ptw/src/main/java/com/x/A.java', line: 12, message: 'cannot find symbol (symbol:   method foo(int) · location: class A)' }]);
  assert.deepEqual(parseBuildErrors('tsc', 'src/a.tsx(3,5): error TS2322: Type x', 'frontend', '/w'), [{ file: 'frontend/src/a.tsx', line: 3, message: 'TS2322: Type x' }]);
  assert.equal(parseBuildErrors('maven', '[ERROR] /w/src/main/java/B.java:[7,9] incompatible types', '.', '/w')[0].file, 'src/main/java/B.java');
  assert.ok(relevantError({ file: 'b.tsx', line: 1, message: '' }, ['src/UserCard.tsx'], () => "import UserCard from './UserCard'"));
  assert.ok(!relevantError({ file: 'c.tsx', line: 1, message: '' }, ['src/UserCard.tsx'], () => 'nothing'));
});

test('검색 결과가 많으면 파일별로 묶기', () => {
  const lines = [...Array(50)].map((_, i) => `a.ts:${i + 1}:x`).concat(['b.ts:1:x', 'c.ts:2:x']);
  const t = formatGrep(lines);
  assert.ok(t.startsWith('파일 3개 (건수순): a.ts(50), b.ts(1), c.ts(1)') && t.includes('이 파일 47건 더') && t.includes('c.ts:2:x'));
});
