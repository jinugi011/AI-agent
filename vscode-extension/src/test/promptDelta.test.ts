import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { sections, systemUpdate } from '../promptDelta';

const base = (git: string, methods: string) => `intro line\n\n## 일하는 방식\n- rule\n\n## 이 레포의 코딩 방법 (자동 추출)\n${methods}\n\n## 작업 폴더 (사용자 PC)\n경로: /x\n${git}\ntree`;

test('sections splits on level-2 headings and keeps the preamble', () => {
  const s = sections(base('git: clean', 'm1'));
  assert.deepEqual([...s.keys()], ['', '일하는 방식', '이 레포의 코딩 방법 (자동 추출)', '작업 폴더 (사용자 PC)']);
  assert.match(s.get('작업 폴더 (사용자 PC)')!, /git: clean/);
});

test('systemUpdate is empty when nothing changed', () => {
  assert.equal(systemUpdate(base('g', 'm'), base('g', 'm')), '');
  assert.equal(systemUpdate('', base('g', 'm')), '');
});

test('systemUpdate carries only the changed sections', () => {
  const u = systemUpdate(base('git: clean', 'm1'), base('git: 2 files changed', 'm1'));
  assert.match(u, /최신 프로젝트 정보/);
  assert.match(u, /## 작업 폴더 \(사용자 PC\)[\s\S]*2 files changed/);
  assert.doesNotMatch(u, /일하는 방식/);
  assert.doesNotMatch(u, /코딩 방법/);
});

test('systemUpdate caps very long sections', () => {
  const u = systemUpdate(base('g', 'm'), base('g', 'x'.repeat(30000)));
  assert.ok(u.length < 13000);
  assert.match(u, /생략/);
});
