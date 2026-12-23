import test from 'node:test';
import assert from 'node:assert/strict';
import { canCopy3d, copySources, describe3d, Job3D, lastStep, more3d, parse3d, safeName, starter3d } from '../model3d';

test('/3d 명령 읽기', () => {
  assert.deepEqual(parse3d('동작 기수 빨강'), { action: 'make', kind: 'character', upTo: 'animated', text: '기수 빨강' });
  assert.deepEqual(parse3d('물건 정리 나무 상자'), { action: 'make', kind: 'prop', upTo: 'finished', text: '나무 상자' });
  assert.equal(parse3d('상태').action, 'status');
  assert.equal(parse3d('viewer screen with stand').action, 'make');
  assert.deepEqual(parse3d('저장 assets/models'), { action: 'save', kind: 'character', upTo: '', text: 'assets/models' });
  assert.deepEqual(parse3d('그림 물건 컵'), { action: 'pick', kind: 'prop', upTo: '', text: '컵' });
  assert.deepEqual(parse3d(''), { action: 'make', kind: 'character', upTo: '', text: '' });
  assert.deepEqual(parse3d('동작 기수 | 금색 자수'), { action: 'make', kind: 'character', upTo: 'animated', text: '기수', extra: '금색 자수' });
  assert.equal(parse3d('constructor').text, 'constructor');
  assert.equal(parse3d('복사').action, 'copy');
  assert.equal(parse3d('copy of a sword').action, 'make');
});

test('진행 표시와 파일 이름', () => {
  const j: Job3D = { id: 'x', title: '기수', steps: ['model', 'finished', 'rigged'], status: 'running', message: '', error: '', current: 'finished', downloads: { model: '/m' }, elapsed: 75 };
  assert.match(describe3d(j), /만드는 중 · 1분 15초\n✓ 3D·텍스처 → ▶ 정리 → 리깅/);
  const wait = { ...j, status: 'queued' as const, current: null, downloads: {}, message: '대기 2번째 — 앞 작업이 끝나면 시작합니다', queue: 2 };
  assert.match(describe3d(wait), /대기 중 · 1분 15초\n대기 2번째/);
  assert.deepEqual(more3d(wait), []);
  assert.equal(lastStep({ ...j, downloads: { model: 'a', rigged: 'b' } }), 'rigged');
  assert.deepEqual(more3d(j), []);
  assert.deepEqual(more3d({ ...j, status: 'done', downloads: { model: 'a', rigged: 'b' } }).map((x) => x[1]), ['animated']);
  assert.deepEqual(more3d({ ...j, status: 'done', kind: 'prop', downloads: { model: 'a' } }).map((x) => x[1]), ['finished']);
  assert.deepEqual(more3d({ ...j, status: 'done', rig_detail: 'full', downloads: { model: 'a', rigged: 'b' } }).map((x) => x[1]), ['animated', 'refine', 'bones']);
  assert.equal(starter3d({ ...j, source: 'mcp:claude-code/2' }), 'Claude');
  assert.equal(safeName('../a/b:c'), '_a_b_c');
});

test('리깅·동작 복사', () => {
  const j: Job3D = { id: 'a', title: '기수', steps: ['copied'], status: 'done', message: '', error: '', downloads: { model: 'm', rigged: 'r', copied: 'c' }, elapsed: 3, kind: 'character', missing: false };
  assert.equal(lastStep(j), 'copied');
  assert.match(describe3d(j), /✓ 리깅·동작 복사/);
  assert.ok(more3d(j).some((x) => x[1] === 'copy'));
  assert.equal(canCopy3d({ ...j, kind: 'prop' }), false);
  assert.equal(canCopy3d({ ...j, missing: true }), false);
  assert.equal(canCopy3d({ ...j, missing: undefined }), false); // 복사 기능이 없는 예전 서버
  const from = copySources([{ id: 'f', name: 'Ally', bones: 141, clips: ['Run', 'Idle'] }], [j, { ...j, id: 'b', downloads: { rigged: 'r' } }, { ...j, id: 'c', missing: true }, { ...j, id: 'd', downloads: { model: 'm' } }], 'a');
  assert.deepEqual(from.map((x) => x.id), ['f', 'b']);
  assert.match(from[0].description, /뼈 141개 · 동작 2개/);
});
