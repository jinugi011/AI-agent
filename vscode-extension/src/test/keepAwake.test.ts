import test from 'node:test';
import assert from 'node:assert/strict';
import { acquireKeepAwake, keepAwakeActive, keepAwakeCommand } from '../keepAwake';

test('잠자기 방지: 플랫폼별 명령', () => {
  assert.deepEqual(keepAwakeCommand('darwin', 123), { cmd: '/usr/bin/caffeinate', args: ['-i', '-w', '123'] });
  assert.equal(keepAwakeCommand('linux', 1)?.cmd, 'systemd-inhibit');
  const win = keepAwakeCommand('win32', 77);
  assert.equal(win?.cmd, 'powershell.exe');
  assert.match(win!.args.join(' '), /SetThreadExecutionState\(0x80000001\)/);
  assert.match(win!.args.join(' '), /Wait-Process -Id 77/);
  assert.equal(keepAwakeCommand('aix', 1), null);
});

test('잠자기 방지: 겹친 작업은 마지막 해제 때만 끝남', { skip: process.platform !== 'darwin' }, async () => {
  const a = acquireKeepAwake();
  const b = acquireKeepAwake();
  assert.equal(keepAwakeActive(), true);
  a();
  a(); // 두 번 불러도 한 번만
  assert.equal(keepAwakeActive(), true);
  b();
  assert.equal(keepAwakeActive(), false);
});
