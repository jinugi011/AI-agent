/**
 * 외부 AI 에이전트(Claude Code · Codex · Antigravity)에 Yang MCP 서버를 등록/해제하는 설정 파일 처리.
 * vscode 의존 없이 순수 함수로 두어 테스트한다.
 *
 *  - Claude Code : `claude mcp add -s user --transport http yang <url> [--header ...]`
 *                  (CLI 를 못 찾으면 ~/.claude.json 의 mcpServers.yang 을 직접 쓴다)
 *  - Claude 앱   : claude_desktop_config.json 의 mcpServers.yang (stdio: `yang-server mcp` — 서버가 있는 맥에서만)
 *  - Codex       : ~/.codex/config.toml 의 [mcp_servers.yang]
 *  - Antigravity : ~/.gemini/config/mcp_config.json 의 mcpServers.yang (serverUrl · headers)
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const MCP_NAME = 'yang';
/** code_task · ide_task 는 몇 분 걸릴 수 있다 → 클라이언트 도구 시간 제한을 넉넉히 */
export const TOOL_TIMEOUT_SEC = 1800;

export type AgentClient = 'claude' | 'claude-desktop' | 'codex' | 'antigravity';
/** stdio: 같은 컴퓨터의 yang-server 실행 파일 (원격이면 없음) */
export interface McpTarget { url: string; token: string; stdio?: string }

export function home(): string { return os.homedir(); }
export const paths = {
  claudeJson: () => path.join(home(), '.claude.json'),
  claudeDesktopJson: () => path.join(process.platform === 'darwin' ? path.join(home(), 'Library', 'Application Support')
    : process.platform === 'win32' ? (process.env.APPDATA ?? path.join(home(), 'AppData', 'Roaming')) : path.join(home(), '.config'), 'Claude', 'claude_desktop_config.json'),
  codexToml: () => path.join(home(), '.codex', 'config.toml'),
  antigravityJson: () => path.join(home(), '.gemini', 'config', 'mcp_config.json'),
};

function bearer(t: McpTarget): Record<string, string> {
  return t.token ? { Authorization: `Bearer ${t.token}` } : {};
}

// ── Codex (TOML) ─────────────────────────────────────────────

const YANG_TABLE = /^\s*\[\s*mcp_servers\.(?:yang|"yang")(?:\.[^\]]*)?\s*\]\s*(#.*)?$/;
const ANY_TABLE = /^\s*\[/;

/** [mcp_servers.yang] 와 그 하위 표를 지운다 (다른 설정은 그대로) */
export function removeCodexToml(text: string): string {
  const out: string[] = [];
  let skipping = false;
  for (const line of text.split('\n')) {
    if (YANG_TABLE.test(line)) { skipping = true; continue; }
    if (skipping && ANY_TABLE.test(line)) skipping = false;
    if (!skipping) out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '') + (out.some((l) => l.trim()) ? '\n' : '');
}

/** TOML 기본 문자열 (JSON 이스케이프와 호환) */
const tq = (s: string) => JSON.stringify(s);

export function upsertCodexToml(text: string, t: McpTarget): string {
  const block = [
    `[mcp_servers.${MCP_NAME}]`,
    `url = ${tq(t.url)}`,
    ...(t.token ? [`http_headers = { "Authorization" = ${tq(`Bearer ${t.token}`)} }`] : []),
    `startup_timeout_sec = 20`,
    `tool_timeout_sec = ${TOOL_TIMEOUT_SEC}`,
  ].join('\n');
  const rest = removeCodexToml(text);
  return (rest ? rest + '\n' : '') + block + '\n';
}

export function codexConnected(text: string): boolean {
  return text.split('\n').some((l) => YANG_TABLE.test(l));
}

// ── JSON (Antigravity · ~/.claude.json) ─────────────────────

/** 빈 파일은 {} 로, 깨진 JSON 은 덮어쓰지 않도록 오류를 낸다 */
export function parseJsonConfig(text: string, file: string): any {
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch { /* 아래에서 오류 */ }
  throw new Error(`${file} 이 올바른 JSON 이 아니라 수정하지 않았습니다. 파일을 확인해 주세요.`);
}

export function upsertAntigravity(text: string, t: McpTarget, file = 'mcp_config.json'): string {
  const cfg = parseJsonConfig(text, file);
  cfg.mcpServers = { ...(cfg.mcpServers ?? {}) };
  cfg.mcpServers[MCP_NAME] = { serverUrl: t.url, ...(t.token ? { headers: bearer(t) } : {}), timeoutSeconds: TOOL_TIMEOUT_SEC };
  return JSON.stringify(cfg, null, 2) + '\n';
}

export function upsertClaudeJson(text: string, t: McpTarget, file = '.claude.json'): string {
  const cfg = parseJsonConfig(text, file);
  cfg.mcpServers = { ...(cfg.mcpServers ?? {}) };
  cfg.mcpServers[MCP_NAME] = { type: 'http', url: t.url, ...(t.token ? { headers: bearer(t) } : {}) };
  return JSON.stringify(cfg, null, 2) + '\n';
}

export function upsertClaudeDesktop(text: string, t: McpTarget, file = 'claude_desktop_config.json'): string {
  if (!t.stdio) throw new Error('Claude 앱은 서버가 있는 맥에서만 연결할 수 있습니다. 이 PC 에서는 Claude Code 를 쓰세요.');
  const cfg = parseJsonConfig(text, file);
  cfg.mcpServers = { ...(cfg.mcpServers ?? {}) };
  cfg.mcpServers[MCP_NAME] = { command: t.stdio, args: ['mcp'] };
  return JSON.stringify(cfg, null, 2) + '\n';
}

export function removeJsonServer(text: string, file: string): string {
  const cfg = parseJsonConfig(text, file);
  if (cfg.mcpServers) delete cfg.mcpServers[MCP_NAME];
  return JSON.stringify(cfg, null, 2) + '\n';
}

export function jsonConnected(text: string): boolean {
  try { return !!parseJsonConfig(text, '').mcpServers?.[MCP_NAME]; } catch { return false; }
}

// ── 파일 · 실행 도우미 ────────────────────────────────────────

function readText(file: string): string {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

/** 원자적으로 바꿔 쓴다 (기존 파일은 .yang-bak 으로 한 번 남긴다 · 권한 600 — 토큰이 들어가므로) */
export function writeText(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file) && !fs.existsSync(file + '.yang-bak')) fs.copyFileSync(file, file + '.yang-bak');
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** IDE 를 Dock 에서 띄우면 PATH 에 ~/.local/bin 등이 없다 → 흔한 설치 위치도 찾는다 */
export function findClaudeCli(): string | undefined {
  const dirs = [...(process.env.PATH ?? '').split(path.delimiter),
    path.join(home(), '.local', 'bin'), path.join(home(), '.claude', 'local'), '/opt/homebrew/bin', '/usr/local/bin'];
  const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude'];
  for (const d of dirs) for (const n of names) {
    const p = path.join(d, n);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* next */ }
  }
  return undefined;
}

function run(cmd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => execFile(cmd, args, { timeout: 30_000 }, (err, stdout, stderr) =>
    resolve({ ok: !err, out: `${stdout}${stderr}`.trim() })));
}

export function claudeAddArgs(t: McpTarget): string[] {
  return ['mcp', 'add', '-s', 'user', '--transport', 'http', MCP_NAME, t.url, ...(t.token ? ['--header', `Authorization: Bearer ${t.token}`] : [])];
}

// ── 공개 API ─────────────────────────────────────────────────

export function isConnected(c: AgentClient): boolean {
  if (c === 'codex') return codexConnected(readText(paths.codexToml()));
  if (c === 'antigravity') return jsonConnected(readText(paths.antigravityJson()));
  if (c === 'claude-desktop') return jsonConnected(readText(paths.claudeDesktopJson()));
  return jsonConnected(readText(paths.claudeJson()));
}

/** 설치 흔적 (설정 폴더·CLI) — 목록에서 기본 선택에 쓴다 */
export function isInstalled(c: AgentClient): boolean {
  if (c === 'codex') return fs.existsSync(path.join(home(), '.codex'));
  if (c === 'antigravity') return fs.existsSync(path.join(home(), '.gemini', 'antigravity')) || fs.existsSync(path.dirname(paths.antigravityJson()));
  if (c === 'claude-desktop') return fs.existsSync(path.dirname(paths.claudeDesktopJson()));
  return fs.existsSync(paths.claudeJson()) || !!findClaudeCli();
}

/** 등록 (이미 있으면 갱신). 결과 설명을 돌려준다 */
export async function connect(c: AgentClient, t: McpTarget): Promise<string> {
  if (c === 'codex') {
    const f = paths.codexToml();
    writeText(f, upsertCodexToml(readText(f), t));
    return f;
  }
  if (c === 'antigravity') {
    const f = paths.antigravityJson();
    writeText(f, upsertAntigravity(readText(f), t, f));
    return f;
  }
  if (c === 'claude-desktop') {
    const f = paths.claudeDesktopJson();
    writeText(f, upsertClaudeDesktop(readText(f), t, f));
    return `${f} (Claude 앱을 완전히 종료했다가 다시 여세요)`;
  }
  const cli = findClaudeCli();
  if (cli) {
    await run(cli, ['mcp', 'remove', '-s', 'user', MCP_NAME]);
    const r = await run(cli, claudeAddArgs(t));
    if (r.ok) return `claude mcp add -s user (${cli})`;
  }
  const f = paths.claudeJson();
  writeText(f, upsertClaudeJson(readText(f), t, f));
  return f;
}

export async function disconnect(c: AgentClient): Promise<string> {
  if (c === 'codex') {
    const f = paths.codexToml();
    if (codexConnected(readText(f))) writeText(f, removeCodexToml(readText(f)));
    return f;
  }
  if (c === 'antigravity' || c === 'claude-desktop') {
    const f = c === 'antigravity' ? paths.antigravityJson() : paths.claudeDesktopJson();
    if (jsonConnected(readText(f))) writeText(f, removeJsonServer(readText(f), f));
    return f;
  }
  const cli = findClaudeCli();
  if (cli && (await run(cli, ['mcp', 'remove', '-s', 'user', MCP_NAME])).ok) return 'claude mcp remove -s user';
  const f = paths.claudeJson();
  if (jsonConnected(readText(f))) writeText(f, removeJsonServer(readText(f), f));
  return f;
}

/** 다른 AI 창에 붙여 넣을 사용 예시 */
export function usagePrompt(project: string): string {
  return [
    `Use the "yang" MCP server as a sub-agent for the project "${project}".`,
    `- Find code with search_code. For a concrete change, call ide_task (project: "${project}", task in English with target files, expected result and constraints, wait_seconds: 600);`,
    `  the Yang Coding window in my IDE applies and verifies it. Then call get_task, review the changed files, and tell me the result.`,
    `- If no IDE is online, use code_task (mode: patch) and apply the patch yourself.`,
    `- To make a 3D model from a picture I attach here, call model3d_create with its file path (image_path), then model3d_status until it is done. The local coding model is off meanwhile.`,
  ].join('\n');
}
