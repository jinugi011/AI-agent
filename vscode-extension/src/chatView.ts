/** 사이드바 채팅 웹뷰 ↔ 에이전트 세션 연결. */
import { ApprovalKind } from './agentWorkflow';
import * as path from 'path';
import * as vscode from 'vscode';
import { AgentEvent, AgentLog, AgentSession, Attachment, EditorContext } from './agent';
import { backend, engine, isRemote, lastBackendError, serverUrl, getDefaultServer, refreshServerTimeouts, timeouts } from './clients';
import { analyzeProject, ensureRemoteIndex, remoteProjectName } from './remoteIndex';
import { describeCall, lineDiffStats, ToolCall } from './protocol';
import { debugPrompt, parsePlay } from './debugkit';
import { RemoteInbox } from './remoteWork';
import { buildUnifiedDiff, changeTaskPrompt, ExecutionReport, FileChangeReport, workflowRequest, WorkflowMode } from './workflow';
import { Checkpoint, executeTool, OriginalContentProvider, readText } from './tools';
import { proposeRule } from './harness/ruleflow';
import { Rule, ruleSummary } from './harness/rules';

const HELP = `**사용법** — 자연어로 요청하면 됩니다. 예:
- "장바구니에 쿠폰 할인 기능 추가하고 테스트 돌려줘"
- "이 함수 왜 느린지 봐줘" (에디터에서 코드 선택 후)
- \`/rule git push --force 는 쓰지 마\` → 규칙 초안을 보여 주고, 승인하면 이 프로젝트 규칙으로 저장 (\`/rule global …\` 모든 프로젝트)
- "엔진 시작해줘" / "모델 상태"

**슬래시 명령**
- \`/new\` 새 대화 · \`/stop\` 중단 · \`/undo\` 마지막 턴의 파일 변경 되돌리기
- \`/model\` 엔진 상태 · \`/model start\` · \`/model stop\` (모델은 Qwen4-35B-A3B 하나)
- \`/rules\` 규칙 목록 · \`/rule 내용\` 규칙 추가 · \`/rule delete r1234abcd\` 삭제 · \`/reindex\` 서버 색인 다시 만들기

**프로젝트 분석 · 같은 스타일로 코딩**
- \`/arch 분석\` 코드·문서 색인 + 코딩 스타일 + 아키텍처 분석 (1~3분) · \`/arch\` 보기 · \`/arch 저장\` (.yang/architecture.md 를 고친 뒤)
- 에이전트도 필요하면 스스로 ANALYZE(프로젝트 분석)를 요청합니다 (승인 창)

**디버깅**
- \`/ask 질문\` → 파일을 고치지 않고 코드·프로젝트에 대해 답변 (근거 파일:줄 포함)
- \`/refine 하고 싶은 일\` → 요청을 목표·대상·지킬 것·영향 확인·완료 조건으로 정리해 입력창에 넣어 줌 (입력창의 ✨ 다듬기 버튼과 같음)
- \`/compact\` → 대화를 요약해 압축 (길어진 대화로 느려졌을 때 · 앞 작업 내용은 요약으로 유지)
- \`/timeout\` → 시간 제한 보기·바꾸기 (예: \`/timeout idle 300\` · \`/timeout retry 3\` · \`/timeout reset\`)
- \`/debug 증상\` → 재현(실행) → 원인 위치 → 가설 → 임시 로그 → 수정 → 재검증 → 정리 순서로 버그 잡기
  예) \`/debug 점프하면 캐릭터가 사라짐\` · \`/debug\` (증상 없이: 실행해서 문제 찾기)
- \`/play [web|python|flutter|godot|unity|cmd] [대상] [초]\` → 게임·앱을 실행해 오류·콘솔·리소스 실패·프레임·화면 분석
- \`/check\` → 프로젝트 전체 정적 검사 (문법·타입·IDE 오류·리소스 경로)
- 끝내기 전에 바꾼 파일의 검사(IDE·tsc·analyze·빌드·관련 테스트·규칙 검사)를 돌려, 요청 전에 없던 오류만 최대 3번 고치게 합니다. 그래도 남으면 숨기지 않고 보고합니다 (설정 localAgent.harness.verify)`;

export class ChatViewProvider implements vscode.WebviewViewProvider {
  static readonly id = 'localAgent.chat';
  private view?: vscode.WebviewView;
  private session: AgentSession;
  private approvals = new Map<string, (a: 'allow' | 'always' | 'deny') => void>();
  private statusTimer?: NodeJS.Timeout;
  private pending: AgentEvent[] = [];
  /** 이번 세션에서 올린 첨부 (id → 분석 결과) */
  private attached = new Map<string, Attachment>();
  private workflowAbort?: AbortController;

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly diffProvider: OriginalContentProvider,
    private readonly log: AgentLog,
  ) {
    this.session = new AgentSession(
      (ev) => this.post(ev),
      (kind, title, detail, signal) => this.askApproval(kind, title, detail, signal),
      diffProvider,
      log,
    );
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (root) ctx.subscriptions.push(new RemoteInbox({
      // 로컬 모드도 받는다: 같은 맥의 Claude Code · Codex · Antigravity 가 MCP ide_task 로 이 창에 작업을 보낸다
      target: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath === root.fsPath ? { project: remoteProjectName(root), workspace: root.fsPath } : undefined,
      busy: () => this.session.running || !!this.workflowAbort,
      approve: async (text, signal, mcp) => {
        await vscode.commands.executeCommand('localAgent.chat.focus');
        if (mcp) { // MCP 로 맡긴 작업은 묻지 않고 바로 시작한다 (내용은 화면에 남긴다)
          this.post({ type: 'notice', level: 'info', text: `MCP 작업을 바로 시작합니다 (되돌릴 수 없는 명령만 확인):\n\n${text}` });
          return !signal.aborted;
        }
        return (await this.askApproval('run', '웹에서 전달한 원격 작업', `${root.fsPath}\n\n${text}`, signal)) !== 'deny';
      },
      run: (text, mode, docRefs, mcp) => this.runWorkflowTask(text, mode, docRefs, mcp),
      cancel: () => {
        if (this.workflowAbort) {
          this.workflowAbort.abort();
          this.session.stop();
          for (const resolve of this.approvals.values()) resolve('deny');
          this.approvals.clear();
        }
      },
      notice: (text) => this.post({ type: 'notice', level: 'warn', text }),
    }));
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    const media = vscode.Uri.joinPath(this.ctx.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage((m) => this.onMessage(m));
    view.onDidChangeVisibility(() => (view.visible ? this.startStatus() : this.stopStatus()));
    view.onDidDispose(() => this.stopStatus());
    this.startStatus();
    for (const ev of this.pending.splice(0)) this.post(ev);
    this.ctx.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('localAgent.refinePrompt')) this.postPrefs();
    }));
  }

  /** 입력창 설정 (요청 다듬기 방식 · 정밀 모드) */
  private postPrefs() {
    const c = vscode.workspace.getConfiguration('localAgent');
    this.post({ type: 'prefs', refine: c.get<string>('refinePrompt', 'button') });
  }

  /** 요청 다듬기: 정리한 요청을 입력창에 돌려준다 (사용자가 고친 뒤 보냄) */
  private refineAbort?: AbortController;
  private async refine(text: string) {
    if (!text.trim()) return this.post({ type: 'refined', error: '먼저 하고 싶은 일을 자연어로 적어 주세요.' });
    this.refineAbort?.abort();
    const ctrl = (this.refineAbort = new AbortController());
    try {
      const refined = await this.session.refine(text, this.editorContext(), ctrl.signal);
      if (!ctrl.signal.aborted) this.post({ type: 'refined', text: refined, original: text });
    } catch (e: any) {
      if (!ctrl.signal.aborted) this.post({ type: 'refined', error: `요청 정리 실패: ${e?.message ?? e}` });
    }
  }

  /** 현재 워크스페이스의 하네스 체크리스트와 코딩 방향성을 모아 모달로 전달한다. */
  private async sendDirection() {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    const base = { ...this.session.directionState };
    const cfg = vscode.workspace.getConfiguration('localAgent');
    if (!base.goal) {
      base.verify = cfg.get<string>('harness.verify', 'auto') !== 'off';
      base.maxSteps = cfg.get<number>('maxSteps', 30);
    }
    if (root) {
      if (!base.repoInfo) base.repoInfo = `${remoteProjectName(root)} · ${root.fsPath}`;
      // 아직 첫 요청 전이라 아키텍처·규칙이 비어 있으면 로컬 .yang/architecture.md 와 백엔드에서 조회
      if (!base.architecture) {
        base.architecture = (await readText(vscode.Uri.joinPath(root, '.yang', 'architecture.md')).catch(() => null)) ?? '';
      }
      if (!base.architecture || !base.rules || !base.methods) {
        try {
          const body = { query: '', project: remoteProjectName(root), attachment_project: remoteProjectName(root), top_k: 1 };
          const ctx: any = await backend.post('/api/context', body, 8000);
          if (!base.architecture && ctx?.architecture) base.architecture = String(ctx.architecture);
          if (!base.rules && Array.isArray(ctx?.rules)) base.rules = (ctx.rules as Rule[]).map((r) => `[${r.id}] ${ruleSummary(r)}`).join('\n');
          if (!base.methods && ctx?.methods) base.methods = String(ctx.methods);
          if (ctx?.repo?.name) base.repoInfo = `${ctx.repo.name} · ${ctx.repo.profile ?? ''} · ${ctx.repo.language ?? ''} · ${root.fsPath}`;
        } catch { /* 백엔드 오프라인이면 로컬 정보만 표시 */ }
      }
    }
    this.post({ type: 'directionData', data: base });
  }

  private post(msg: any) {
    if (this.view) void this.view.webview.postMessage(msg);
    else if (msg.type !== 'status') this.pending.push(msg);
  }

  // ---- 상태 폴링 (엔진/모델/다운로드 진행률) --------------------------------------
  private startStatus() {
    this.stopStatus();
    // 원격에서는 4초마다 3개씩 묻던 상태 요청이 서버·네트워크를 계속 붙잡았다 → 화면이 보일 때만,
    // 작업 중에는 쉬고, 모델 목록은 다운로드 중일 때만 자주 갱신한다.
    let n = 0;
    let models: any = null;
    let busy = false;
    const tick = async () => {
      if (busy) return;
      const visible = this.view?.visible ?? false;
      const downloading = (models?.catalog ?? []).some((m: any) => m.downloading);
      const every = isRemote() ? 4 : 1; // 원격: 4번에 1번(약 16초)
      const k = n++;
      if (!downloading && k > 0 && (!visible || this.session.running || k % every !== 0)) return;
      busy = true;
      try {
      const [backendUp, eng] = await Promise.all([backend.alive(), engine.health()]);
      if (backendUp && (downloading || !models || k % (every * 5) === 0)) models = await backend.get('/api/models', 3000).catch(() => models);
      this.post({
        type: 'status',
        backend: backendUp,
        engine: eng ? { name: eng.model?.model_name, ctx: eng.model?.n_ctx } : null,
        models: models?.catalog ?? [],
        repo: this.session.repoName,
        workspace: vscode.workspace.workspaceFolders?.[0]?.name ?? '',
        remote: isRemote(),
        server: isRemote() ? serverUrl() : '',
        defaultServer: getDefaultServer(),
        error: backendUp ? '' : lastBackendError,
      });
      } finally { busy = false; }
    };
    void tick();
    this.statusTimer = setInterval(tick, 4000);
  }

  private stopStatus() {
    if (this.statusTimer) clearInterval(this.statusTimer);
  }

  // ---- 승인 -------------------------------------------------------------------
  private askApproval(kind: ApprovalKind, title: string, detail: string, signal?: AbortSignal): Promise<'allow' | 'always' | 'deny'> {
    if (signal?.aborted) return Promise.resolve('deny');
    const reqId = `ap${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
    void vscode.commands.executeCommand('localAgent.chat.focus');
    this.post({ type: 'approval', reqId, kind, title, detail });
    return new Promise((resolve) => {
      const finish = (answer: 'allow' | 'always' | 'deny') => {
        signal?.removeEventListener('abort', abort);
        this.approvals.delete(reqId);
        resolve(answer);
      };
      const abort = () => finish('deny');
      this.approvals.set(reqId, finish);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  // ---- 웹뷰 → 확장 메시지 ----------------------------------------------------------
  private async onMessage(m: any) {
    switch (m.type) {
      case 'send':
        return this.handleInput(String(m.text ?? ''), undefined, Array.isArray(m.attachments) ? m.attachments.map(String) : []);
      case 'pickFiles':
        return this.pickFiles();
      case 'attachData':
        return this.uploadAttachment(String(m.key), String(m.name), String(m.data ?? ''));
      case 'attachUris':
        return this.attachUris(Array.isArray(m.uris) ? m.uris.map(String) : []);
      case 'interject':
        return this.interject(String(m.text ?? ''));
      case 'stop':
        this.workflowAbort?.abort();
        return this.session.stop();
      case 'skipIndex':
        return this.session.skipIndexWait();
      case 'hello':
        return this.postPrefs();
      case 'refine':
        return this.refine(String(m.text ?? ''));
      case 'getDirection':
        return this.sendDirection();
      case 'new':
        return this.newChat();
      case 'approval': {
        const resolve = this.approvals.get(m.reqId);
        this.approvals.delete(m.reqId);
        return resolve?.(m.answer);
      }
      case 'undo':
        return this.undo();
      case 'openDiff':
        return this.openDiff(m.id, m.path);
      case 'openFile': {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri;
        if (root) await vscode.window.showTextDocument(vscode.Uri.joinPath(root, m.path));
        return;
      }
      case 'setup':
        return this.runDirect({ kind: 'model', action: m.action, arg: m.model ?? '' });
      case 'startBackend':
        return vscode.commands.executeCommand('localAgent.startBackend');
      case 'configureRemote':
        return vscode.commands.executeCommand('localAgent.configureRemote');
    }
  }

  newChat() {
    this.workflowAbort?.abort();
    this.session.reset();
    for (const resolve of this.approvals.values()) resolve('deny');
    this.approvals.clear();
    this.post({ type: 'cleared' });
  }

  private async undo() {
    const cp = this.session.lastCheckpoint;
    if (!cp || cp.originals.size === 0) {
      this.post({ type: 'notice', level: 'info', text: '되돌릴 변경이 없습니다.' });
      return;
    }
    const files = await cp.revert();
    this.post({ type: 'notice', level: 'info', text: `${files.length}개 파일을 이전 상태로 되돌렸습니다.` });
  }

  private async openDiff(id: string, rel: string) {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!root) return;
    const right = vscode.Uri.joinPath(root, rel);
    const left = vscode.Uri.from({ scheme: OriginalContentProvider.scheme, path: right.path, query: id });
    await vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(rel)} (에이전트 변경 전 ↔ 후)`);
  }

  /** 규칙 프로젝트 이름 (서버 /api/context 와 같은 기준: 색인된 레포 이름 → 폴더 이름) */
  private ruleProject(root: vscode.Uri): string {
    return this.session.repoName || remoteProjectName(root);
  }

  /** /rule [global] 내용 · /rule delete <id> */
  private async ruleCommand(args: string[]) {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (args[0] === 'delete' || args[0] === '삭제') {
      const id = args[1] ?? '';
      if (!/^r[0-9a-f]{8}$/.test(id)) return this.post({ type: 'notice', level: 'warn', text: '사용법: /rule delete r1234abcd (/rules 로 id 확인)' });
      try {
        await backend.del(`/api/rules/${id}`, 8000);
        return this.post({ type: 'notice', level: 'info', text: `규칙 ${id} 를 삭제했습니다.` });
      } catch (e: any) {
        return this.post({ type: 'notice', level: 'error', text: `규칙 삭제 실패: ${e?.message ?? e}` });
      }
    }
    const global = args[0] === 'global' || args[0] === '전역';
    const text = (global ? args.slice(1) : args).join(' ');
    if (!text.trim()) return this.post({ type: 'notice', level: 'info', text: '사용법: `/rule 내용` (이 프로젝트) · `/rule global 내용` (모든 프로젝트) · `/rule delete id` · 목록은 `/rules`' });
    const ctrl = new AbortController();
    this.post({ type: 'busy', busy: true });
    try {
      const r = await proposeRule(text, global ? 'global' : 'project', root ? this.ruleProject(root) : '', {
        approve: async (kind, title, detail) => (await this.askApproval(kind, title, detail, ctrl.signal)) !== 'deny',
        signal: ctrl.signal,
      });
      this.post({ type: 'notice', level: r.saved ? 'info' : 'warn', text: r.message });
    } catch (e: any) {
      this.post({ type: 'notice', level: 'error', text: `규칙 추가 실패: ${e?.message ?? e}` });
    } finally {
      this.post({ type: 'busy', busy: false });
    }
  }

  private async listRules() {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    try {
      const res: any = await backend.get(`/api/rules?project=${encodeURIComponent(root ? this.ruleProject(root) : '')}`, 8000);
      const items = (res?.items ?? []) as Rule[];
      if (!items.length) return this.post({ type: 'notice', level: 'info', text: '등록된 규칙이 없습니다. `/rule 내용` 으로 추가하세요. (기본 규칙: git clean 금지)' });
      const line = (r: Rule) => `- \`${r.id}\` ${r.scope === 'global' ? '(모든 프로젝트) ' : ''}${ruleSummary(r)}${r.why ? ` — ${r.why}` : ''}`;
      return this.post({ type: 'notice', level: 'info', text: `**규칙 ${items.length}개** (삭제: \`/rule delete id\`)\n${items.map(line).join('\n')}` });
    } catch (e: any) {
      return this.post({ type: 'notice', level: 'error', text: `규칙을 불러오지 못했습니다: ${e?.message ?? e}` });
    }
  }

  private async runDirect(call: ToolCall) {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!root) return this.post({ type: 'notice', level: 'warn', text: '폴더를 먼저 열어주세요.' });
    const ctrl = new AbortController();
    this.log.line(`▶ (직접 실행) ${describeCall(call)}`, 'tool');
    const result = await executeTool(call, {
      root, repoName: this.session.repoName, signal: ctrl.signal, checkpoint: new Checkpoint(),
      approve: async (kind, title, detail) => ['install', 'danger', 'protect', 'rule'].includes(kind) ? (await this.askApproval(kind, title, detail)) !== 'deny' : true, emit: (ev) => this.post(ev),
    }, this.diffProvider);
    this.log.line(result.split('\n').map((l) => '    ' + l).join('\n'), result.includes('오류') ? 'error' : 'result');
    this.post({ type: 'notice', level: result.includes('오류') ? 'error' : 'info', text: result.split('\n')[0] });
  }

  async handleInput(text: string, extraEditor?: Partial<EditorContext>, attachmentIds: string[] = []) {
    text = text.trim();
    if (!text) return;
    if ((this.workflowAbort || this.session.running) && !/^\/(stop|new|clear)$/.test(text)) return this.post({ type: 'notice', level: 'warn', text: '현재 작업이 끝나거나 중단된 뒤 요청하세요.' });
    const atts = attachmentIds.map((id) => this.attached.get(id)).filter((a): a is Attachment => !!a);
    this.post({ type: 'user', text, attachments: atts.map((a) => a.name) });

    if (text.startsWith('/')) {
      const [cmd, ...rest] = text.split(/\s+/);
      const arg = text.slice(cmd.length).trim();
      switch (cmd) {
        case '/help': return this.post({ type: 'notice', level: 'info', text: HELP });
        case '/new': case '/clear': return this.newChat();
        case '/stop': this.workflowAbort?.abort(); return this.session.stop();
        case '/undo': return this.undo();
        case '/log': return vscode.commands.executeCommand('localAgent.showLog');
        case '/model': { // 엔진 상태 · 시작 · 중지 (모델은 Qwen4 하나)
          const [action = 'status', ...a] = rest;
          return this.runDirect({ kind: 'model', action: action.toLowerCase(), arg: a.join(' ') });
        }
        case '/rule': case '/규칙': return this.ruleCommand(rest);
        case '/rules': return this.listRules();
        case '/compact': case '/compress': case '/압축': {
          this.post({ type: 'notice', level: 'info', text: '🗜️ 대화를 요약해 압축하는 중…' });
          const msg = await this.session.compactNow().catch((e: any) => `압축 실패: ${e?.message ?? e}`);
          return this.post({ type: 'notice', level: 'info', text: msg });
        }
        case '/timeout': case '/시간': {
          // /timeout · /timeout idle 300 · /timeout reset  (이 PC 의 VS Code 사용자 설정에 저장)
          const KEYS: Record<string, [string, string]> = {
            idle: ['timeout.streamIdle', '응답 없음 제한(초)'], gen: ['timeout.generation', '모델 1회 생성 최대(초, 0=무제한)'],
            turn: ['timeout.turnMinutes', '요청 1건 전체 최대(분, 0=무제한)'], retry: ['timeout.retries', '끊김 자동 재시도(회)'],
            request: ['timeout.request', '일반 서버 요청(초)'],
          };
          const [k, v] = arg.split(/\s+/);
          const conf = vscode.workspace.getConfiguration('localAgent');
          if (k === 'reset') {
            for (const [key] of Object.values(KEYS)) await conf.update(key, undefined, vscode.ConfigurationTarget.Global);
            await refreshServerTimeouts(true);
          } else if (k && KEYS[k]) {
            const n = Number(v);
            if (!Number.isFinite(n) || n < 0) return this.post({ type: 'notice', level: 'warn', text: `숫자를 입력하세요 — 예) /timeout ${k} 300` });
            await conf.update(KEYS[k][0], n, vscode.ConfigurationTarget.Global);
          } else if (k) {
            return this.post({ type: 'notice', level: 'warn', text: `알 수 없는 항목: ${k} (idle · gen · turn · retry · request · reset)` });
          } else {
            await refreshServerTimeouts(true);
          }
          const t = timeouts();
          const map: Record<string, keyof typeof t> = { idle: 'streamIdle', gen: 'generation', turn: 'turnMinutes', retry: 'retries', request: 'request' };
          const lines = Object.entries(KEYS).map(([name, [, label]]) => `- ${name} · ${label}: **${t[map[name]] as number}** (${t.source[map[name] as keyof typeof t.source]})`);
          return this.post({ type: 'notice', level: 'info', text: `시간 제한 (PC = 이 PC 설정 · 서버 = 웹 관리 페이지 · 기본)\n${lines.join('\n')}\n바꾸기: /timeout idle 300 · 서버 값으로 되돌리기: /timeout reset` });
        }
        case '/refine': case '/다듬기': {
          if (!arg) return this.post({ type: 'notice', level: 'info', text: '/refine 하고 싶은 일 — 예) /refine BIZALERT 등록하면 담당자한테 알림 보내줘 → 정리한 요청을 입력창에 넣어 드립니다' });
          this.post({ type: 'refining' });
          return this.refine(arg);
        }
        case '/ask': case '/질문': {
          if (!arg) return this.post({ type: 'notice', level: 'info', text: '/ask 질문 — 예) /ask 로그인 흐름이 어떻게 돼? · /ask WidgetGrid 의 편집 모드는 어디서 저장해?' });
          return this.session.send(arg, this.editorContext(extraEditor), atts, { ask: true });
        }
        case '/debug': return this.session.send(debugPrompt(arg), this.editorContext(extraEditor), atts, { debug: true });
        case '/check': return this.runDirect({ kind: 'check' });
        case '/play': return this.runDirect({ kind: 'play', req: parsePlay(arg) });
        case '/task': case '/harness':
          return this.post({ type: 'notice', level: 'info', text: '하네스(체크리스트·테스트 우선) 모드는 없어졌습니다. 그냥 요청하면 끝내기 전에 검사가 자동으로 돕니다. 계속 지킬 것은 `/rule 내용` 으로 규칙에 추가하세요.' });
        case '/arch': {
          const root = vscode.workspace.workspaceFolders?.[0]?.uri;
          if (!root) return this.post({ type: 'notice', level: 'warn', text: '폴더를 먼저 여세요.' });
          const project = remoteProjectName(root);
          if (arg.trim() === '분석') {
            this.post({ type: 'notice', level: 'info', text: '프로젝트를 올려 분석합니다: 코드·문서 임베딩 → 코딩 스타일 → 아키텍처 (1~3분).' });
            try {
              const r = await analyzeProject(root, this.log, (p) => this.log.line(`[분석] ${p}`, 'info'));
              if (r.architecture) await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(root, '.yang', 'architecture.md'), Buffer.from(r.architecture, 'utf8')).then(undefined, () => undefined);
              return this.post({ type: 'notice', level: 'info', text: `${r.summary}\n\n${r.architecture || '(아키텍처 문서 없음)'}` });
            } catch (e: any) {
              return this.post({ type: 'notice', level: 'error', text: `분석 실패: ${e.message}` });
            }
          }
          if (arg.trim() === '저장') {
            const md = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(root, '.yang', 'architecture.md')).then((b) => Buffer.from(b).toString('utf8'), () => '');
            if (!md.trim()) return this.post({ type: 'notice', level: 'warn', text: '.yang/architecture.md 가 없습니다. 먼저 `/arch` 로 받으세요.' });
            await backend.put(`/api/arch/${encodeURIComponent(project)}`, { markdown: md });
            return this.post({ type: 'notice', level: 'info', text: '아키텍처 규칙을 저장했습니다. 다음 요청부터 적용됩니다.' });
          }
          const r: any = await backend.get(`/api/arch/${encodeURIComponent(project)}`).catch((e: any) => ({ error: e.message }));
          if (r.markdown) {
            await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(root, '.yang')).then(undefined, () => undefined);
            await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(root, '.yang', 'architecture.md'), Buffer.from(r.markdown, 'utf8')).then(undefined, () => undefined);
          }
          const status = r.status === 'analyzing' ? '\n\n(지금 다시 분석 중…)' : r.status === 'error' ? `\n\n(최근 분석 실패: ${r.error})` : '';
          return this.post({ type: 'notice', level: 'info', text: (r.markdown ?? '아직 아키텍처 분석이 없습니다. `/arch 분석` 으로 시작하세요.') + status +
            '\n\n(`/arch 분석` 다시 분석 · `.yang/architecture.md` 를 고친 뒤 `/arch 저장` 하면 내 규칙으로 덮어씀)' });
        }
        case '/reindex':
        { // 로컬·원격 모두 이 PC 의 파일을 서버로 올려 색인한다 (로컬 레포 연결은 삭제됨)
          const root = vscode.workspace.workspaceFolders?.[0]?.uri;
          if (!root) return;
          await ensureRemoteIndex(root, this.log, true);
          return this.post({ type: 'notice', level: 'info', text: '서버에서 재색인을 시작했습니다.' });
        }
        default:
          return this.post({ type: 'notice', level: 'warn', text: `알 수 없는 명령: ${cmd} (/help)` });
      }
    }
    await this.session.send(text, this.editorContext(extraEditor), atts);
    // 작업이 끝날 무렵 들어와 반영되지 못한 끼어들기 → 새 요청으로 이어서 처리
    const left = this.session.drainInterjections();
    if (left.length) await this.handleInput(left.join('\n\n'));
  }

  /** 작업 중 끼어들기 (실행 중이 아니면 일반 요청으로) */
  private interject(text: string) {
    const t = text.trim();
    if (!t) return;
    if (!this.session.running) return this.handleInput(t);
    if (this.workflowAbort) return this.post({ type: 'notice', level: 'warn', text: '워크플로 실행 중에는 끼어들 수 없습니다. 중단한 뒤 보내 주세요.' });
    this.post({ type: 'user', text: `⚡ ${t}`, interject: true });
    this.session.interject(t);
  }

  private async loadLocalDocRefs(root: vscode.Uri, docRefs: string[]): Promise<{
    section: string;
    used: { source: string; status: string; chars?: number; note?: string }[];
  }> {
    const used: { source: string; status: string; chars?: number; note?: string }[] = [];
    const parts: string[] = [];
    let budget = 24_000;
    for (const raw of docRefs) {
      const ref = raw.trim();
      if (!ref) continue;
      if (/^https?:\/\//i.test(ref)) {
        used.push({ source: ref, status: 'server_remote_url', note: '서버에서 가져와 명세에 반영됨 (필요 시 WEB_FETCH 가능)' });
        continue;
      }
      const target = path.isAbsolute(ref) ? vscode.Uri.file(ref) : vscode.Uri.file(path.resolve(root.fsPath, ref));
      try {
        const bytes = await vscode.workspace.fs.readFile(target);
        if (bytes.subarray(0, 4000).includes(0)) {
          used.push({ source: ref, status: 'skipped', note: '바이너리 파일' });
          continue;
        }
        const limit = Math.max(1500, Math.min(12_000, budget));
        const text = Buffer.from(bytes).toString('utf8').slice(0, limit);
        budget = Math.max(0, budget - text.length);
        parts.push(`### 로컬 참고 문서: ${ref}\n${text}`);
        used.push({ source: ref, status: 'loaded_local', chars: text.length });
      } catch {
        used.push({ source: ref, status: 'not_found', note: '이 PC에서 파일을 찾지 못함' });
      }
    }
    return {
      section: parts.length ? `## 이 PC에서 직접 읽은 참고 문서\n${parts.join('\n\n')}` : '',
      used,
    };
  }

  private async collectExecutionReport(root: vscode.Uri, docsUsed: { source: string; status: string; chars?: number; note?: string }[]): Promise<ExecutionReport> {
    const cp = this.session.lastCheckpoint;
    const run = this.session.lastRun;
    const changedFiles: FileChangeReport[] = [];
    let totalContentBudget = 160_000;
    if (cp) {
      for (const [fsPath, before] of cp.originals) {
        if (changedFiles.length >= 60) break;
        const rel = vscode.workspace.asRelativePath(fsPath, false).split('\\').join('/');
        if (cp.binaries.has(fsPath)) {
          changedFiles.push({ path: rel, action: before === null ? 'created' : 'modified', added: 0, removed: 0, diff: '(바이너리 파일)', content: '' });
          continue;
        }
        const after = await readText(vscode.Uri.file(fsPath)).catch(() => null);
        const action: FileChangeReport['action'] = before === null ? 'created' : after === null ? 'deleted' : 'modified';
        const stats = lineDiffStats(before ?? '', after ?? '');
        const diff = buildUnifiedDiff(before, after, rel);
        const contentCap = Math.min(40_000, Math.max(0, totalContentBudget));
        const content = after ? after.slice(0, contentCap) : '';
        totalContentBudget = Math.max(0, totalContentBudget - content.length);
        changedFiles.push({ path: rel, action, added: stats.added, removed: stats.removed, diff, content });
      }
      for (const [from, to] of cp.moves) {
        const relTo = vscode.workspace.asRelativePath(to, false).split('\\').join('/');
        const relFrom = vscode.workspace.asRelativePath(from, false).split('\\').join('/');
        if (!changedFiles.some((f) => f.path === relTo)) {
          changedFiles.push({ path: relTo, action: 'moved', added: 0, removed: 0, diff: `rename ${relFrom} -> ${relTo}`, content: '' });
        }
      }
    }
    return {
      summary: (run?.summary ?? '').slice(0, 12_000),
      steps: run?.steps ?? 0,
      duration_sec: run?.durationSec ?? 0,
      outcome: run?.outcome ?? '완료',
      verification_status: run?.verificationStatus ?? 'not_run',
      changed_files: changedFiles,
      test_results: (run?.testResults ?? []).slice(0, 30),
      tool_logs: (run?.toolLogs ?? []).slice(0, 120),
      docs_used: docsUsed.slice(0, 30),
    };
  }

  private async runWorkflowTask(text: string, mode: WorkflowMode, docRefs: string[] = [], mcp = false): Promise<ExecutionReport> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!root || this.session.running || this.workflowAbort) throw new Error('프로젝트가 없거나 다른 작업이 실행 중입니다');
    const ctrl = this.workflowAbort = new AbortController();
    this.post({ type: 'busy', busy: true });
    try {
      const task = text;
      if (ctrl.signal.aborted) throw new Error('중단됨');
      const { section: docsSection, used: docsUsed } = await this.loadLocalDocRefs(root, docRefs);
      let prompt: string;
      if (mode === 'change') {
        prompt = changeTaskPrompt(task, docsSection);
      } else {
        prompt = docsSection ? `${docsSection}\n\n${task}` : task;
      }
      await this.session.send(prompt, this.editorContext(), [], { mcp });
      if (ctrl.signal.aborted) throw new Error('사용자가 중단했습니다');
      return await this.collectExecutionReport(root, docsUsed);
    } catch (e: any) {
      this.post({ type: 'notice', level: 'error', text: `워크플로 오류: ${e.message}` });
      throw e;
    } finally { this.workflowAbort = undefined; this.post({ type: 'busy', busy: false }); }
  }

  // ---- 첨부 파일 (이미지 · PDF · MD) → 서버에서 분석 ---------------------------------
  private async pickFiles() {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: true,
      openLabel: '첨부',
      title: 'Yang Coding: 파일 첨부 (이미지 · PDF · MD)',
      filters: { '이미지 · PDF · 문서': ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'pdf', 'md', 'markdown', 'txt'], '모든 파일': ['*'] },
    });
    for (const uri of picked ?? []) await this.attachUri(uri);
  }

  private async attachUris(list: string[]) {
    for (const raw of list) {
      const uri = raw.startsWith('/') ? vscode.Uri.file(raw) : vscode.Uri.parse(raw);
      await this.attachUri(uri);
    }
  }

  private async attachUri(uri: vscode.Uri) {
    const name = path.basename(uri.path);
    const key = `h${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.size > 25 * 1024 * 1024) throw new Error('25MB 를 넘는 파일은 첨부할 수 없습니다');
      const bytes = await vscode.workspace.fs.readFile(uri);
      await this.uploadAttachment(key, name, Buffer.from(bytes).toString('base64'));
    } catch (e: any) {
      this.post({ type: 'attachment', key, name, status: 'error', detail: e.message });
    }
  }

  /** 첨부를 서버에 올려 분석 (이미지는 비전 모델 · PDF 는 텍스트 추출 + 스캔 페이지 분석) */
  private async uploadAttachment(key: string, name: string, data: string) {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    this.post({ type: 'attachment', key, name, status: 'uploading' });
    this.log.line(`[첨부] ${name} 업로드 · 분석 시작 (${Math.round((data.length * 3) / 4 / 1024).toLocaleString()}KB)`, 'info');
    const started = Date.now();
    try {
      const r: any = await backend.post('/api/attachments', { name, data, project: root ? path.basename(root.fsPath) : '' }, 900_000);
      const a: Attachment = r.attachment;
      this.attached.set(a.id, a);
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      const pages = a.kind === 'pdf' ? ` · ${a.pages}쪽${a.vision_pages ? ` (이미지 분석 ${a.vision_pages}쪽)` : ''}` : '';
      const detail = `${a.chars.toLocaleString()}자${pages} · ${secs}초${a.notes?.length ? '\n' + a.notes.join('\n') : ''}`;
      this.post({ type: 'attachment', key, name: a.name, status: 'ready', id: a.id, kind: a.kind, detail });
      this.log.line(`[첨부] ${a.name} 분석 완료 · ${detail.replace(/\n/g, ' · ')}`, 'result');
    } catch (e: any) {
      this.post({ type: 'attachment', key, name, status: 'error', detail: e.message });
      this.post({ type: 'notice', level: 'warn', text: `첨부 실패 (${name}): ${e.message}` });
      this.log.line(`[첨부] ${name} 실패: ${e.message}`, 'error');
    }
  }

  editorContext(extra?: Partial<EditorContext>): EditorContext {
    const ed = vscode.window.activeTextEditor;
    const rel = (u: vscode.Uri) => vscode.workspace.asRelativePath(u, false);
    const sel = ed && !ed.selection.isEmpty ? ed.document.getText(ed.selection) : undefined;
    return {
      file: ed ? rel(ed.document.uri) : undefined,
      selection: sel,
      selectionRange: ed && sel ? `${rel(ed.document.uri)}:${ed.selection.start.line + 1}-${ed.selection.end.line + 1}` : undefined,
      openFiles: vscode.window.tabGroups.all.flatMap((g) => g.tabs)
        .map((t) => (t.input instanceof vscode.TabInputText ? rel(t.input.uri) : ''))
        .filter(Boolean),
      ...extra,
    };
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat.css'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat.js'));
    return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src data:; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${css}">
</head>
<body>
  <header id="status"><span class="dot"></span><span id="status-text">연결 확인 중…</span></header>
  <section id="setup" hidden></section>
  <main id="log" aria-live="polite"></main>
  <form id="composer">
    <textarea id="input" rows="3" placeholder="무엇을 만들까요? (Enter 전송 · Shift+Enter 줄바꿈 · /help)"></textarea>
    <div class="row">
      <span class="hint" id="hint"></span>
      <button type="button" id="stop" class="secondary" hidden>중단</button>
      <button type="submit" id="send">보내기</button>
    </div>
  </form>
  <script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }
}
