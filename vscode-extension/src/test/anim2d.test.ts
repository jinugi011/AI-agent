import test from 'node:test';
import assert from 'node:assert/strict';
import { describe2d, files2d, Job2D, parse2d } from '../anim2d';

test('/2d 명령 읽기', () => {
  assert.deepStrictEqual(parse2d('컷신 The hero draws his sword'), { action: 'make', kind: 'cutscene', move: '', text: 'The hero draws his sword' });
  assert.deepStrictEqual(parse2d('걷기'), { action: 'make', kind: 'sprite', move: 'walk', text: '' });
  assert.deepStrictEqual(parse2d('스프라이트 공격 swings the spear'), { action: 'make', kind: 'sprite', move: 'attack', text: 'swings the spear' });
  assert.strictEqual(parse2d('상태').action, 'status');
  assert.deepStrictEqual(parse2d('이어서 he walks away'), { action: 'more', kind: 'cutscene', move: '', text: 'he walks away' });
  assert.deepStrictEqual(parse2d('저장 assets/cut'), { action: 'save', kind: 'cutscene', move: '', text: 'assets/cut' });
  assert.strictEqual(parse2d('상태 of the city at night').action, 'make'); // 설명 속의 말은 명령이 아니다
});
test('2D 설명 · 저장할 파일', () => {
  const base = { id: 'a'.repeat(32), title: '걷기', status: 'done', message: '완료', error: '', elapsed: 154, files: {} } as const;
  const sprite: Job2D = { ...base, kind: 'sprite', move: 'walk', made: { count: 2 }, settings: { width: 480, height: 480, frames: 33 },
    files: { 'sheet.png': '/s.png', 'sheet.json': '/s.json', 'clip.mp4': '/c.mp4' } };
  assert.ok(describe2d(sprite).includes('스프라이트 · 걷기 · 480×480 · 33장 · 2분 34초'));
  assert.deepStrictEqual(files2d(sprite, 'w').map((f) => f[1]), ['w/sheet.png', 'w/sheet.json', 'w/frames/frame_000.png', 'w/frames/frame_001.png']);
  const cut: Job2D = { ...base, kind: 'cutscene', files: { 'clip.mp4': '/c.mp4', 'full.mp4': '/f.mp4', 'poster.png': '/p.png' }, made: { full_seconds: 9.9 } };
  assert.deepStrictEqual(files2d(cut, 'c'), [['/f.mp4', 'c.mp4'], ['/p.png', 'c_poster.png']]);
  assert.ok(describe2d(cut).includes('이어 붙인 영상 9.9초') && describe2d(cut).includes('/2d 이어서'));
});
