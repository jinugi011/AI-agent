import test from 'node:test';
import assert from 'node:assert/strict';
import { claudeAddArgs, codexConnected, jsonConnected, removeCodexToml, removeJsonServer, upsertAntigravity, upsertClaudeDesktop, upsertClaudeJson, upsertCodexToml } from '../mcpConfig';

const remote = { url: 'http://mac.ts.net:18010/mcp', token: 'tok"1' };
const local = { url: 'http://127.0.0.1:8010/mcp', token: '' };

test('Codex: 기존 설정은 두고 [mcp_servers.yang] 만 추가·갱신·삭제', () => {
  const orig = 'model = "gpt-5"\n\n[projects."/a"]\ntrust_level = "trusted"\n\n[mcp_servers.yang]\nurl = "old"\n\n[mcp_servers.yang.env]\nX = "1"\n\n[mcp_servers.other]\nurl = "keep"\n';
  const up = upsertCodexToml(orig, remote);
  assert.match(up, /model = "gpt-5"/);
  assert.match(up, /\[mcp_servers\.other\]\nurl = "keep"/);
  assert.doesNotMatch(up, /url = "old"|X = "1"/);
  assert.equal(up.match(/\[mcp_servers\.yang\]/g)?.length, 1);
  assert.match(up, /url = "http:\/\/mac\.ts\.net:18010\/mcp"/);
  assert.match(up, /http_headers = \{ "Authorization" = "Bearer tok\\"1" \}/);
  assert.match(up, /tool_timeout_sec = 1800/);
  assert.equal(upsertCodexToml(up, remote), up, '두 번 해도 같다');
  assert.ok(codexConnected(up));
  const rm = removeCodexToml(up);
  assert.ok(!codexConnected(rm));
  assert.match(rm, /\[mcp_servers\.other\]/);
  assert.doesNotMatch(upsertCodexToml('', local), /http_headers/);
});

test('Antigravity: serverUrl · headers, 빈 파일 허용, 깨진 JSON 은 거부', () => {
  const up = JSON.parse(upsertAntigravity('{"mcpServers":{"x":{"command":"a"}},"other":1}', remote));
  assert.deepEqual(up.mcpServers.yang, { serverUrl: remote.url, headers: { Authorization: 'Bearer tok"1' }, timeoutSeconds: 1800 });
  assert.equal(up.mcpServers.x.command, 'a');
  assert.equal(up.other, 1);
  assert.deepEqual(JSON.parse(upsertAntigravity('', local)).mcpServers.yang, { serverUrl: local.url, timeoutSeconds: 1800 });
  assert.throws(() => upsertAntigravity('{ // comment', local));
  const rm = removeJsonServer(JSON.stringify(up), 'f');
  assert.ok(!jsonConnected(rm));
  assert.ok(JSON.parse(rm).mcpServers.x);
});

test('Claude Code: CLI 인자와 ~/.claude.json 대체 경로', () => {
  assert.deepEqual(claudeAddArgs(local), ['mcp', 'add', '-s', 'user', '--transport', 'http', 'yang', local.url]);
  assert.deepEqual(claudeAddArgs(remote).slice(-2), ['--header', 'Authorization: Bearer tok"1']);
  const up = JSON.parse(upsertClaudeJson('{"numStartups":3}', remote));
  assert.deepEqual(up.mcpServers.yang, { type: 'http', url: remote.url, headers: { Authorization: 'Bearer tok"1' } });
  assert.equal(up.numStartups, 3);
});

test('Claude 앱: stdio 로 등록하고, 원격이면 거부', () => {
  const up = upsertClaudeDesktop('{"mcpServers":{"x":{"command":"a"}},"preferences":{"p":1}}', { ...local, stdio: '/r/yang-server' });
  assert.deepEqual(JSON.parse(up), { mcpServers: { x: { command: 'a' }, yang: { command: '/r/yang-server', args: ['mcp'] } }, preferences: { p: 1 } });
  assert.throws(() => upsertClaudeDesktop('{}', remote), /서버가 있는 맥/);
});
