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
  assert.deepStrictEqual(parse2d('그림 캐릭터 극장판 a girl with silver hair'), { action: 'make', kind: 'illust', move: '', text: 'a girl with silver hair', use: 'character', style: 'anime_film' });
  assert.deepStrictEqual(parse2d('일러스트 만화 crowd of heroes'), { action: 'make', kind: 'illust', move: '', text: 'crowd of heroes', style: 'manga' });
  assert.strictEqual(parse2d('그림 배경 씬 x').use, 'background'); // 용도는 하나만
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

test('일러스트 결과', () => {
  const j = { id: 'i', kind: 'illust', title: '검사', status: 'done', message: '완료', error: '', elapsed: 300, settings: { width: 1104, height: 1472, style: 'anime_film', count: 2 },
    files: { 'image_1.png': '/1.png', 'image_2.png': '/2.png', 'cutout_1.png': '/c1.png' }, made: { images: [{ file: 'image_1.png', seed: 5 }, { file: 'image_2.png', seed: 6 }], cutouts: ['cutout_1.png'] } } as Job2D;
  assert.ok(describe2d(j).includes('극장판 애니 · 1104×1472 · 2장') && describe2d(j).includes('시안 2장 · 투명 PNG 1장'));
  assert.deepStrictEqual(files2d(j, 'a'), [['/1.png', 'a_1.png'], ['/c1.png', 'a_1_cutout.png'], ['/2.png', 'a_2.png']]);
});
