/** 메뉴: 외부 AI 에이전트(Claude Code · Codex · Antigravity)를 Yang MCP 서버에 연결/해제 */
import * as path from 'path';
import * as vscode from 'vscode';
import { backend, isRemote, mcpTarget } from './clients';
import { AgentClient, McpTarget, connect, disconnect, isConnected, isInstalled, usagePrompt } from './mcpConfig';

const CLIENTS: { id: AgentClient; label: string; where: string }[] = [
  { id: 'claude', label: 'Claude Code', where: 'claude mcp add -s user (사용자 전체)' },
  { id: 'claude-desktop', label: 'Claude 앱 (데스크톱)', where: 'claude_desktop_config.json (서버가 있는 맥에서만)' },
  { id: 'codex', label: 'Codex', where: '~/.codex/config.toml' },
  { id: 'antigravity', label: 'Google Antigravity', where: '~/.gemini/config/mcp_config.json' },
];

type Item = vscode.QuickPickItem & { id: AgentClient };

function items(mode: 'connect' | 'disconnect'): Item[] {
  return CLIENTS
    .map((c) => {
      const on = isConnected(c.id);
      return {
        id: c.id,
        label: c.label,
        description: on ? '$(check) 연결됨' : isInstalled(c.id) ? '' : '설치 흔적 없음',
        detail: c.where,
        picked: mode === 'connect' ? isInstalled(c.id) : on,
      };
    })
    .filter((i) => mode === 'connect' || isConnected(i.id));
}

function projectName(): string {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  return root ? path.basename(root) : '<project>';
}

export async function connectAgents() {
  const t: McpTarget = mcpTarget();
  if (!/^https?:\/\//.test(t.url)) {
    vscode.window.showErrorMessage('서버 주소가 없습니다. 먼저 로컬 모드로 쓰거나 원격 서버 주소·토큰을 설정하세요.');
    return;
  }
  const picked = await vscode.window.showQuickPick(items('connect'), {
    canPickMany: true,
    title: `Yang Coding을 서브 에이전트로 연결 → ${t.url}${t.token ? ' (토큰 포함)' : ''}`,
    placeHolder: '연결할 AI를 고르세요 (이미 연결된 것은 새 주소·토큰으로 갱신)',
  });
  if (!picked?.length) return;
  if (picked.some((p) => p.id === 'claude-desktop') && !isRemote()) {
    t.stdio = await backend.get('/api/engine/status', 5000).then((s: any) => s.server_binary || undefined, () => undefined);
  }
  const done: string[] = [];
  const failed: string[] = [];
  for (const p of picked) {
    try { done.push(`${p.label}: ${await connect(p.id, t)}`); }
    catch (e: any) { failed.push(`${p.label}: ${e.message}`); }
  }
  if (failed.length) vscode.window.showErrorMessage(`연결 실패 — ${failed.join(' / ')}`);
  if (!done.length) return;
  const copy = '사용 예시 복사';
  const choice = await vscode.window.showInformationMessage(
    `연결했습니다: ${picked.filter((p) => !failed.some((f) => f.startsWith(p.label))).map((p) => p.label).join(', ')}. ` +
    '각 AI의 새 세션(또는 재시작)부터 yang 도구가 보입니다. 이 창은 열어 두면 ide_task 작업을 받아 실행합니다.',
    { modal: true, detail: done.join('\n') }, copy);
  if (choice === copy) {
    await vscode.env.clipboard.writeText(usagePrompt(projectName()));
    vscode.window.showInformationMessage('Claude · Codex · Antigravity 창에 붙여 넣어 쓰세요.');
  }
}

export async function disconnectAgents() {
  const list = items('disconnect');
  if (!list.length) { vscode.window.showInformationMessage('연결된 외부 AI가 없습니다.'); return; }
  const picked = await vscode.window.showQuickPick(list, { canPickMany: true, title: 'Yang Coding 연결 해제', placeHolder: '해제할 AI를 고르세요' });
  if (!picked?.length) return;
  const out: string[] = [];
  for (const p of picked) {
    try { out.push(`${p.label}: ${await disconnect(p.id)}`); }
    catch (e: any) { out.push(`${p.label}: 실패 — ${e.message}`); }
  }
  vscode.window.showInformationMessage(`연결 해제: ${picked.map((p) => p.label).join(', ')}`, { modal: true, detail: out.join('\n') });
}
