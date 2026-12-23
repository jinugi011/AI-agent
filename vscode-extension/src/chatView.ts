/** 사이드바 채팅 웹뷰 ↔ 에이전트 세션 연결. */
import { ApprovalKind } from './agentWorkflow';
import * as path from 'path';
import * as vscode from 'vscode';
import { active2d, CAMERAS_2D, Cmd2D, describe2d, files2d, HELP_2D, Job2D, LENGTH_2D, MOVES_2D, parse2d, QUALITY_2D, SHAPES_2D, starter2d, STYLES_2D, USES_2D } from './anim2d';
import { Asset3D, BONES, canCopy3d, copySources, COPY_MODE, DETAIL, TEXTURE, Cmd3D, active3d, describe3d, HELP_3D, Job3D, lastStep, more3d, MOVES, parse3d, safeName, starter3d } from './model3d';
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
- \`/model\` 엔진 상태 · \`/model start\` Qwen4 켜기 · \`/model stop\` 끄기 (다시 켤 때까지 꺼져 있음)
- **🧊 3D** 버튼 또는 \`/3d\` 그림이나 글로 3D 모델 · 텍스처 · 리깅 만들기 (그림을 첨부하고 \`/3d 이름\`)
- **🎬 2D** 버튼 또는 \`/2d\` 게임 컷신 영상 · 캐릭터 스프라이트 시트 (\`/2d\` 만 치면 도움말)
- \`/model 3d\` · \`/model 2d\` · \`/model off\` 엔진 전환 (메모리 때문에 Qwen4 · 3D · 2D 중 하나만 켜집니다)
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
  /** 첨부한 그림 원본 (첨부 id → base64). /3d 가 쓴다 */
  private rawImages = new Map<string, { name: string; data: string }>();
  /** 분석은 못 했지만(Qwen4 꺼짐 등) /3d 에는 쓸 수 있는 마지막 그림 */
  private spareImage?: { name: string; data: string };
  private watch3d?: NodeJS.Timeout;
  private watch2d?: NodeJS.Timeout;
  private seen2d = '';
  private peeked2d = 0;
  /** 이 창에서 알린 마지막 3D 작업 (다른 곳에서 시작한 새 작업을 알아채는 데 쓴다) */
  private seen3d = '';
  private peeked3d = 0;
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
      if (backendUp) { void this.peek3d(); void this.peek2d(); }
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
      case 'connectAgents':
        return void vscode.commands.executeCommand('localAgent.connectAgents');
      case 'menu3d':
        return this.menu3d(Array.isArray(m.attachments) ? m.attachments.map(String) : []);
      case 'menu2d':
        return this.menu2d(Array.isArray(m.attachments) ? m.attachments.map(String) : []);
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
        case '/3d': return this.command3d(arg, attachmentIds).catch((e: any) => this.post({ type: 'notice', level: 'error', text: `3D: ${e?.message ?? e}` }));
        case '/2d': return this.command2d(arg, attachmentIds).catch((e: any) => this.post({ type: 'notice', level: 'error', text: `2D: ${e?.message ?? e}` }));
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
      if (a.kind === 'image') this.keepImage(a.id, name, data);
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      const pages = a.kind === 'pdf' ? ` · ${a.pages}쪽${a.vision_pages ? ` (이미지 분석 ${a.vision_pages}쪽)` : ''}` : '';
      const detail = `${a.chars.toLocaleString()}자${pages} · ${secs}초${a.notes?.length ? '\n' + a.notes.join('\n') : ''}`;
      this.post({ type: 'attachment', key, name: a.name, status: 'ready', id: a.id, kind: a.kind, detail });
      this.log.line(`[첨부] ${a.name} 분석 완료 · ${detail.replace(/\n/g, ' · ')}`, 'result');
    } catch (e: any) {
      this.post({ type: 'attachment', key, name, status: 'error', detail: e.message });
      const image = /\.(png|jpe?g|webp)$/i.test(name);
      if (image) this.spareImage = { name, data };
      this.post({ type: 'notice', level: 'warn', text: `첨부 실패 (${name}): ${e.message}${image ? '\n이 그림으로 3D 모델은 만들 수 있습니다: `/3d 이름`' : ''}` });
      this.log.line(`[첨부] ${name} 실패: ${e.message}`, 'error');
    }
  }

  private keepImage(id: string, name: string, data: string) {
    this.rawImages.set(id, { name, data });
    this.spareImage = undefined;
    if (this.rawImages.size > 5) this.rawImages.delete(this.rawImages.keys().next().value!); // 메모리: 최근 5장만
  }

  // ---- 3D 모델 만들기 (/3d) ------------------------------------------------------
  private async command3d(arg: string, attachmentIds: string[]) {
    const say = (text: string, level = 'info') => this.post({ type: 'notice', level, text } as AgentEvent);
    const c = parse3d(arg);
    const latest = async () => (await backend.get<{ jobs: Job3D[] }>('/api/model3d/jobs')).jobs[0] as Job3D | undefined;
    if (c.action === 'viewer') { await vscode.env.openExternal(vscode.Uri.parse(backend.page('viewer3d'))); return; }
    if (c.action === 'copy') return this.copy3d();
    if (c.action === 'status' || c.action === 'cancel' || c.action === 'save') {
      const j = await latest();
      if (!j) return say('아직 만든 3D 모델이 없습니다.\n\n' + HELP_3D);
      if (c.action === 'save') return this.save3d(j, c.text);
      if (c.action === 'cancel') {
        if (!active3d(j)) return say('진행 중인 3D 작업이 없습니다.');
        await backend.post(`/api/model3d/jobs/${j.id}/cancel`, {});
        return say(`3D 작업 '${j.title}' 을(를) 취소합니다.`);
      }
      say(describe3d(j));
      if (active3d(j)) this.follow3d(j);
      return;
    }
    let image = attachmentIds.map((id) => this.rawImages.get(id)).find(Boolean) ?? this.spareImage;
    if (c.action === 'pick') {
      image = await this.pickImage3d();
      if (!image) return;
    }
    return this.make3d(c, image);
  }

  private async pickImage3d() {
    const [uri] = await vscode.window.showOpenDialog({ title: 'Yang Coding: 3D 로 만들 그림', openLabel: '3D 로 만들기', filters: { 그림: ['png', 'jpg', 'jpeg', 'webp'] } }) ?? [];
    return uri && this.readImage3d(uri);
  }

  private async readImage3d(uri: vscode.Uri) {
    if ((await vscode.workspace.fs.stat(uri)).size > 25 * 1024 * 1024) throw new Error('그림은 25MB 까지 쓸 수 있습니다');
    return { name: path.basename(uri.path), data: Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('base64') };
  }

  /** 메뉴 (채팅의 🧊 3D 버튼 · 창 위쪽 아이콘 · 명령 팔레트) */
  async menu3d(attachmentIds: string[] = []) {
    const run = async () => {
      await vscode.commands.executeCommand('localAgent.chat.focus');
      const attached = attachmentIds.map((id) => this.rawImages.get(id)).find(Boolean) ?? this.spareImage;
      const st: any = await backend.get('/api/engine/status', 8000).catch(() => undefined);
      const item = (id: string, label: string, description = '') => ({ id, label, description });
      const line = { id: '', label: '', kind: vscode.QuickPickItemKind.Separator };
      const picked = await vscode.window.showQuickPick([
        ...(attached ? [item('attached', '$(file-media) 첨부한 그림으로 만들기', attached.name)] : []),
        item('pick', '$(folder-opened) 그림 파일로 만들기', 'PNG · JPG · WebP'),
        item('text', '$(edit) 글로 만들기', '설명을 적으면 그림부터 그립니다'),
        item('more', '$(person) 만든 모델에 리깅 · 동작 넣기 · 정밀도 바꾸기', '웹이나 Claude 가 만든 것도 가능'),
        item('copy', '$(combine) 기존 에셋에서 리깅 · 동작 복사', '만든 모델 · FBX · GLB → 만든 캐릭터'),
        line,
        item('status', '$(pulse) 진행 상태'), item('save', '$(save) 최근 결과를 프로젝트에 저장', 'assets/models'),
        item('viewer', '$(eye) 모델 뷰어 열기', '브라우저'), item('cancel', '$(circle-slash) 진행 중인 작업 취소'),
        line,
        item('mcp', '$(plug) Claude 등 외부 AI 연결 (MCP)', 'Claude 에게 3D 작업을 시킬 수 있습니다'),
        st?.online ? item('stop', '$(debug-stop) Qwen4 끄기') : item('start', '$(play) Qwen4 켜기', st?.mode === '3d' ? '3D 작업 중에는 켤 수 없습니다' : ''),
      ], { title: 'Yang Coding: 3D 모델', placeHolder: '할 일을 고르세요 (3D 를 만들면 Qwen4 는 꺼집니다)' });
      switch (picked?.id) {
        case 'attached': return this.ask3d(attached);
        case 'pick': { const image = await this.pickImage3d(); return image && this.ask3d(image); }
        case 'text': return this.ask3d();
        case 'more': return this.more3d();
        case 'copy': return this.copy3d();
        case 'status': return this.command3d('상태', []);
        case 'save': return this.command3d('저장', []);
        case 'viewer': return this.command3d('뷰어', []);
        case 'cancel': return this.command3d('취소', []);
        case 'mcp': return void vscode.commands.executeCommand('localAgent.connectAgents');
        case 'start': case 'stop': return this.runDirect({ kind: 'model', action: picked.id, arg: '' });
      }
    };
    await run().catch((e: any) => this.post({ type: 'notice', level: 'error', text: `3D: ${e?.message ?? e}` }));
  }

  /** 탐색기에서 그림 파일 우클릭 */
  async create3dFrom(uri: vscode.Uri) {
    await vscode.commands.executeCommand('localAgent.chat.focus');
    await this.readImage3d(uri).then((image) => this.ask3d(image)).catch((e: any) => this.post({ type: 'notice', level: 'error', text: `3D: ${e?.message ?? e}` }));
  }

  /** 종류 → 어디까지 → 이름(또는 설명)을 묻고 만든다 */
  private async ask3d(image?: { name: string; data: string }) {
    const title = image ? `3D 만들기 — ${image.name}` : '3D 만들기 — 글로';
    const kind = await vscode.window.showQuickPick([
      { label: '사람형 캐릭터', description: '리깅 · 동작까지 가능', id: 'character' as const }, { label: '물건 · 동물', description: '모델과 텍스처까지', id: 'prop' as const },
    ], { title, placeHolder: '무엇인가요?' });
    if (!kind) return;
    const steps = [
      { label: '리깅까지', description: '뼈대가 들어간 모델', id: 'rigged' }, { label: '동작까지', description: '기본 동작 포함', id: 'animated' },
      { label: '정리까지', description: '게임용으로 면을 줄인 모델 + 텍스처', id: 'finished' }, { label: '모델만', description: '가장 빠름 · 면이 많은 원본', id: 'model' },
    ];
    const upTo = await vscode.window.showQuickPick(kind.id === 'prop' ? steps.slice(2) : steps, { title, placeHolder: '어디까지 만들까요?' });
    if (!upTo) return;
    const fine = upTo.id === 'model' ? {} : await this.askDetail(title, kind.id === 'character');
    if (!fine) return;
    const bones = upTo.id === 'rigged' || upTo.id === 'animated' ? await this.askBones(title) : '';
    if (bones === undefined) return;
    const text = await vscode.window.showInputBox(image
      ? { title, prompt: '모델 이름', value: image.name.replace(/\.[^.]+$/, '') }
      : { title, prompt: '무엇을 만들까요? (영어로 쓰면 더 정확합니다)', placeHolder: 'a stylised knight, silver armour, soft 3D render', validateInput: (v) => (v.trim() ? undefined : '설명을 적으세요') });
    if (text === undefined) return;
    const extra = image ? await vscode.window.showInputBox({ title, prompt: '그림에 더할 설명 (선택 · 비우면 그림 그대로)', placeHolder: '예: 도포에 금색 자수, 또렷한 이목구비' }) : '';
    if (extra === undefined) return;
    await this.make3d({ action: 'make', kind: kind.id, upTo: upTo.id, text: text.trim(), bones, extra: extra.trim(), ...fine }, image);
  }

  private async askDetail(title: string, character: boolean): Promise<{ detail: string; texture: number } | undefined> {
    const detail = await vscode.window.showQuickPick(DETAIL.filter((d) => character || d[0] !== 'hero').map(([id, label, description]) => ({ label, description, id })), { title, placeHolder: '정밀도' });
    if (!detail) return undefined;
    const texture = await vscode.window.showQuickPick(TEXTURE.map(([id, description]) => ({ label: `텍스처 ${id}`, description, id })), { title, placeHolder: '텍스처 크기' });
    return texture && { detail: detail.id, texture: texture.id };
  }

  private async askBones(title: string) {
    return (await vscode.window.showQuickPick(BONES.map(([id, label, description]) => ({ label, description, id })), { title, placeHolder: '리깅 정밀도 (나중에도 바꿀 수 있습니다)' }))?.id;
  }

  private async make3d(c: Cmd3D, image?: { name: string; data: string }) {
    const say = (text: string) => this.post({ type: 'notice', level: 'info', text });
    if (!image && !c.text) return say(HELP_3D);
    const body = image
      ? { image_base64: image.data, name: c.text || image.name.replace(/\.[^.]+$/, ''), prompt: c.extra ?? '' }
      : { prompt: [c.text, c.extra].filter(Boolean).join(', ') };
    const j = await backend.post<Job3D>('/api/model3d/jobs', { ...body, kind: c.kind, up_to: c.upTo, rig_detail: c.bones ?? '', detail: c.detail ?? '', ...(c.texture ? { texture_size: c.texture } : {}), source: 'ide' }, 120_000);
    this.spareImage = undefined;
    this.post({ type: 'attachments-used' });
    say(`${describe3d(j)}\nQwen4 는 꺼집니다. \`/3d 상태\` · \`/3d 취소\``);
    this.follow3d(j);
  }

  /** 단계가 바뀌거나 끝나면 알린다 */
  private follow3d(job: Job3D) {
    if (this.watch3d) clearTimeout(this.watch3d);
    this.seen3d = job.id;
    let [last, misses] = [`${job.status}/${job.current ?? ''}`, 0];
    const tick = async () => {
      try {
        const j = await backend.get<Job3D>(`/api/model3d/jobs/${job.id}`);
        misses = 0;
        const now = `${j.status}/${j.current ?? ''}`;
        if (now !== last) { last = now; this.post({ type: 'notice', level: j.status === 'error' ? 'error' : 'info', text: describe3d(j) }); }
        if (!active3d(j)) { this.watch3d = undefined; return; }
      } catch (e: any) {
        if (++misses >= 12) { this.post({ type: 'notice', level: 'warn', text: `3D 작업 상태를 확인하지 못했습니다: ${e?.message ?? e} (\`/3d 상태\` 로 다시 확인)` }); this.watch3d = undefined; return; }
      }
      this.watch3d = setTimeout(tick, 5000);
    };
    this.watch3d = setTimeout(tick, 5000);
  }

  /** Claude(MCP)나 웹에서 시작한 3D 작업도 이 채팅에 알리고 따라간다 (상태 확인 때 10초마다) */
  private async peek3d() {
    if (this.watch3d || Date.now() - this.peeked3d < 10_000) return;
    this.peeked3d = Date.now();
    const j = await backend.get<{ jobs: Job3D[] }>('/api/model3d/jobs', 5000).then((r) => r.jobs[0], () => undefined); // 예전 서버면 없음
    if (!j || this.watch3d || j.id === this.seen3d || !active3d(j)) return;
    this.post({ type: 'notice', level: 'info', text: `${starter3d(j) || '다른 창'}에서 시작한 3D 작업입니다.\n${describe3d(j)}` });
    this.follow3d(j);
  }

  /** 만든 모델을 골라 리깅·동작을 이어서 */
  private async more3d() {
    const { jobs } = await backend.get<{ jobs: Job3D[] }>('/api/model3d/jobs');
    const rows = jobs.filter((j) => more3d(j).length).map((j) => ({ label: j.title, description: describe3d(j).split('\n')[1], j }));
    if (!rows.length) { this.post({ type: 'notice', level: 'info', text: '이어서 작업할 모델이 없습니다.' }); return; }
    const row = await vscode.window.showQuickPick(rows, { title: '이어서 작업할 모델' });
    if (!row) return;
    const todo = await vscode.window.showQuickPick(more3d(row.j).map(([label, id]) => ({ label, id })), { title: row.label });
    if (!todo) return;
    if (todo.id === 'copy') return this.copy3d(row.j);
    if (todo.id === 'refine') {
      const fine = await this.askDetail(row.label, row.j.kind !== 'prop');
      if (!fine) return;
      const j = await backend.post<Job3D>('/api/model3d/jobs', { from_job: row.j.id, detail: fine.detail, texture_size: fine.texture, source: 'ide' });
      this.post({ type: 'notice', level: 'info', text: describe3d(j) });
      return this.follow3d(j);
    }
    if (todo.id === 'bones') {
      const rig_detail = await this.askBones(row.label);
      if (!rig_detail) return;
      await backend.post(`/api/model3d/jobs/${row.j.id}/bones`, { rig_detail });
      this.post({ type: 'notice', level: 'info', text: `🧊 **${row.label}** 리깅 정밀도를 '${BONES.find((b) => b[0] === rig_detail)![1]}' 으로 바꿨습니다.` });
      return;
    }
    const move = todo.id === 'animated' ? await vscode.window.showQuickPick(MOVES.map(([id, label]) => ({ label, description: id, id })), { title: `${row.label} — 동작` }) : undefined;
    if (todo.id === 'animated' && !move) return;
    const j = await backend.post<Job3D>('/api/model3d/jobs', { from_job: row.j.id, up_to: todo.id, move: move?.id ?? '', source: 'ide' });
    this.post({ type: 'notice', level: 'info', text: describe3d(j) });
    this.follow3d(j);
  }

  /** 기존 에셋의 리깅·동작을 만든 캐릭터에 옮긴다. to 를 안 주면 받을 모델부터 고른다 */
  private async copy3d(to?: Job3D) {
    const { jobs } = await backend.get<{ jobs: Job3D[] }>('/api/model3d/jobs');
    if (!to) {
      const rows = jobs.filter(canCopy3d).map((j) => ({ label: j.title, description: describe3d(j).split('\n')[1], j }));
      if (!rows.length) { this.post({ type: 'notice', level: 'info', text: '리깅 · 동작을 옮겨 받을 사람형 모델이 없습니다. 먼저 캐릭터를 만드세요.' }); return; }
      to = (await vscode.window.showQuickPick(rows, { title: '리깅 · 동작 복사 (1/3) — 옮겨 받을 모델' }))?.j;
      if (!to) return;
    }
    const { assets } = await backend.get<{ assets: Asset3D[] }>('/api/model3d/assets');
    const from = await vscode.window.showQuickPick([
      { id: '', label: '$(folder-opened) FBX · GLB 파일 가져오기…', description: '뼈대와 동작만 서버에 남깁니다' },
      ...copySources(assets, jobs, to.id),
    ], { title: `${to.title} ← 원본 (2/3)`, placeHolder: '뼈대와 동작을 가져올 사람형 에셋을 고르세요', matchOnDescription: true });
    if (!from) return;
    const source = from.id || (await this.importAsset3d())?.id;
    if (!source) return;
    const mode = await vscode.window.showQuickPick(COPY_MODE.map(([id, label, detail]) => ({ id, label, detail })), { title: `${to.title} — 무엇을 옮길까요 (3/3)`, ignoreFocusOut: true });
    if (!mode) return;
    const j = await backend.post<Job3D>('/api/model3d/jobs', { from_job: to.id, copy_from: source, copy_mode: mode.id, source: 'ide' });
    this.post({ type: 'notice', level: 'info', text: describe3d(j) });
    this.follow3d(j);
  }

  private async importAsset3d(): Promise<Asset3D | undefined> {
    const [uri] = await vscode.window.showOpenDialog({ title: 'Yang Coding: 리깅 · 동작을 가져올 에셋', openLabel: '가져오기', filters: { '3D 에셋': ['fbx', 'glb'] } }) ?? [];
    if (!uri) return undefined;
    if ((await vscode.workspace.fs.stat(uri)).size > 250 * 1024 * 1024) throw new Error('파일은 250MB 까지 쓸 수 있습니다');
    const name = path.basename(uri.path);
    const a = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `${name}: 뼈대와 동작을 읽는 중…` },
      async () => backend.upload<Asset3D>(`/api/model3d/assets?name=${encodeURIComponent(name)}`, await vscode.workspace.fs.readFile(uri)));
    this.post({ type: 'notice', level: 'info', text: `'${a.name}' 에서 뼈 ${a.bones}개, 동작 ${a.clips.length}개를 읽었습니다.` });
    return a;
  }

  // ---- 2D 애니메이션 (/2d) ------------------------------------------------------
  private async command2d(arg: string, attachmentIds: string[]) {
    const say = (text: string) => this.post({ type: 'notice', level: 'info', text });
    const c = parse2d(arg);
    const latest = async () => (await backend.get<{ jobs: Job2D[] }>('/api/anim2d/jobs')).jobs[0] as Job2D | undefined;
    if (c.action === 'page') { await vscode.env.openExternal(vscode.Uri.parse(backend.page('anim2d'))); return; }
    if (c.action === 'make' && !c.text && !c.move) return say(HELP_2D);
    if (c.action !== 'make') {
      const j = c.action === 'more'
        ? (await backend.get<{ jobs: Job2D[] }>('/api/anim2d/jobs')).jobs.find((x) => x.kind === 'cutscene' && x.status === 'done')
        : await latest();
      if (!j) return say((c.action === 'more' ? '이어 만들 컷신이 없습니다.' : '아직 만든 2D 작업이 없습니다.') + '\n\n' + HELP_2D);
      if (c.action === 'save') return this.save2d(j, c.text);
      if (c.action === 'cancel') {
        if (!active2d(j)) return say('진행 중인 2D 작업이 없습니다.');
        await backend.post(`/api/anim2d/jobs/${j.id}/cancel`, {});
        return say(`2D 작업 '${j.title}' 을(를) 취소합니다.`);
      }
      if (c.action === 'more') {
        if (!c.text) return say('다음 장면에서 일어날 일을 적으세요: `/2d 이어서 He sheathes the sword and walks away`');
        return this.make2d({ kind: 'cutscene', from_job: j.id, prompt: c.text });
      }
      say(describe2d(j));
      if (active2d(j)) this.follow2d(j);
      return;
    }
    const image = attachmentIds.map((id) => this.rawImages.get(id)).find(Boolean) ?? this.spareImage;
    if (c.kind === 'illust') {
      if (!c.text) return say('그릴 그림을 적으세요: `/2d 그림 캐릭터 극장판 a silver-haired swordswoman in a red cape`');
      return this.make2d({ kind: 'illust', prompt: c.text, use: c.use ?? 'free', style: c.style ?? 'anime', count: 2 }, image);
    }
    if (c.kind === 'sprite' && !image) return say('캐릭터 그림을 첨부하고 다시 보내세요 (예: 그림 첨부 + `/2d 걷기`).');
    return this.make2d(c.kind === 'cutscene' ? { kind: 'cutscene', prompt: c.text } : { kind: 'sprite', move: c.move || 'idle', prompt: c.text }, image);
  }

  /** 메뉴 (채팅의 🎬 2D 버튼 · 명령 팔레트) */
  async menu2d(attachmentIds: string[] = []) {
    const run = async () => {
      await vscode.commands.executeCommand('localAgent.chat.focus');
      const attached = attachmentIds.map((id) => this.rawImages.get(id)).find(Boolean) ?? this.spareImage;
      const item = (id: string, label: string, description = '') => ({ id, label, description });
      const line = { id: '', label: '', kind: vscode.QuickPickItemKind.Separator };
      const picked = await vscode.window.showQuickPick([
        item('illust', '$(paintcan) 일러스트 그리기', attached ? `다시 그릴 그림: ${attached.name}` : '캐릭터 · 배경 · 스토리 씬 · 카드 · 아이템 (Qwen-Image)'),
        item('cut', '$(device-camera-video) 컷신 만들기', attached ? `첫 장면: ${attached.name}` : '글로만, 또는 다음에서 그림 고르기'),
        item('sprite', '$(person) 캐릭터 동작 (스프라이트 시트)', attached ? attached.name : '캐릭터 그림을 고릅니다'),
        item('more', '$(debug-continue) 컷신 이어 만들기', '끝난 컷신의 마지막 장면에서'),
        line,
        item('status', '$(pulse) 진행 상태'), item('save', '$(save) 최근 결과를 프로젝트에 저장', 'assets/animations'),
        item('page', '$(globe) 웹 화면 열기', '영상 · 시트 보기'), item('cancel', '$(circle-slash) 진행 중인 작업 취소'),
        line,
        item('engine', '$(server-process) 엔진 전환', 'Qwen4 · 3D · 2D 중 하나만 켜집니다'),
      ], { title: 'Yang Coding: 2D 애니메이션', placeHolder: '할 일을 고르세요 (만들면 Qwen4 · 3D 스튜디오는 꺼집니다)' });
      switch (picked?.id) {
        case 'illust': return this.askIllust(attached);
        case 'cut': return this.askCut(attached);
        case 'sprite': return this.askSprite(attached);
        case 'more': return this.askMore2d();
        case 'status': return this.command2d('상태', []);
        case 'save': return this.command2d('저장', []);
        case 'page': return this.command2d('화면', []);
        case 'cancel': return this.command2d('취소', []);
        case 'engine': return this.pickEngine();
      }
    };
    await run().catch((e: any) => this.post({ type: 'notice', level: 'error', text: `2D: ${e?.message ?? e}` }));
  }

  /** 엔진 전환: 3D · 2D · 모두 끄기 · Qwen4 켜기 */
  async pickEngine() {
    const st: any = await backend.get('/api/mode', 8000).catch(() => undefined);
    const now = st?.mode as string | undefined;
    const rows = [
      { label: '$(play) Qwen4 (코딩)', description: now === 'coding' ? '지금 켜짐' : '켜면 3D · 2D 는 꺼집니다', id: 'start' },
      { label: '$(package) 3D 작업', description: now === '3d' ? '지금 켜짐' : 'Qwen4 를 끄고 3D 스튜디오를 켭니다', id: '3d' },
      { label: '$(device-camera-video) 2D 영상', description: now === '2d' ? '지금 켜짐' : 'Qwen4 와 3D 스튜디오를 끕니다', id: '2d' },
      { label: '$(debug-stop) 모두 끄기', description: now === 'off' ? '지금 꺼짐' : '', id: 'off' },
    ];
    const pick = await vscode.window.showQuickPick(rows, { title: 'Yang Coding: 엔진 전환', placeHolder: `지금: ${now ?? '알 수 없음'}${st?.studio?.busy || st?.anim2d?.busy ? ` · ${st.studio.busy ?? st.anim2d.busy} 진행 중` : ''}` });
    if (pick) await this.runDirect({ kind: 'model', action: pick.id, arg: '' });
  }

  private async pickImage2d(title: string) {
    const [uri] = await vscode.window.showOpenDialog({ title, openLabel: '이 그림으로', filters: { 그림: ['png', 'jpg', 'jpeg', 'webp'] } }) ?? [];
    return uri && this.readImage3d(uri);
  }

  private async askCut(attached?: { name: string; data: string }) {
    const title = '2D 컷신';
    let image = attached;
    if (!image) {
      const how = await vscode.window.showQuickPick([{ label: '글로만', description: '장면을 글로 그립니다', id: 'text' }, { label: '첫 장면 그림 고르기', description: '그 그림체 그대로 움직입니다', id: 'pick' }], { title, placeHolder: '어떻게 시작할까요?' });
      if (!how) return;
      if (how.id === 'pick') { image = await this.pickImage2d('컷신 첫 장면'); if (!image) return; }
    }
    const shape = await vscode.window.showQuickPick(SHAPES_2D.map(([id, label, description]) => ({ label, description, id })), { title, placeHolder: '화면' });
    if (!shape) return;
    const camera = await vscode.window.showQuickPick(CAMERAS_2D.map(([id, label]) => ({ label, id })), { title, placeHolder: '카메라' });
    if (!camera) return;
    const len = await vscode.window.showQuickPick(LENGTH_2D.cutscene.map(([n, label, description]) => ({ label, description: shape.id === 'small' ? `${description} · 작은 화면이라 약 절반` : description, n })), { title, placeHolder: '길이 (5초가 넘으면 5초씩 이어 만듭니다)' });
    if (!len) return;
    const prompt = await vscode.window.showInputBox({ title, prompt: '장면에서 일어나는 일 (영어로 쓰면 더 정확합니다 · 장면 바꿈 없이 한 번에)', placeHolder: 'The swordsman draws his glowing blue sword as red lanterns flicker', validateInput: (v) => (v.trim() ? undefined : '장면을 적으세요') });
    if (!prompt) return;
    await this.make2d({ kind: 'cutscene', shape: shape.id, camera: camera.id, seconds: len.n, prompt: prompt.trim() }, image);
  }

  private async askIllust(attached?: { name: string; data: string }) {
    const title = '2D 일러스트';
    const use = await vscode.window.showQuickPick(USES_2D.map(([id, label, description]) => ({ label, description, id })), { title, placeHolder: '게임 용도' });
    if (!use) return;
    const style = await vscode.window.showQuickPick(STYLES_2D.map(([id, label, description]) => ({ label, description, id })), { title, placeHolder: '그림체' });
    if (!style) return;
    const quality = await vscode.window.showQuickPick(QUALITY_2D.map(([id, label, description]) => ({ label, description, id })), { title, placeHolder: '품질' });
    if (!quality) return;
    const count = await vscode.window.showQuickPick([1, 2, 3, 4].map((n) => ({ label: `시안 ${n}장`, n })), { title, placeHolder: '몇 장 (씨앗만 다르게)' });
    if (!count) return;
    const prompt = await vscode.window.showInputBox({ title, prompt: '그림 설명 (영어로 자세히: 누가 · 옷 · 자세 · 표정 · 장소 · 빛 · 카메라 각도)', placeHolder: 'A young swordswoman with long silver hair, red hooded cape, glowing rune sword, windy cliff at sunset', validateInput: (v) => (v.trim() ? undefined : '그림을 적으세요') });
    if (!prompt) return;
    await this.make2d({ kind: 'illust', use: use.id, style: style.id, quality: quality.id, count: count.n, prompt: prompt.trim() }, attached);
  }

  private async askSprite(attached?: { name: string; data: string }) {
    const title = '2D 캐릭터 동작';
    const image = attached ?? await this.pickImage2d('캐릭터 그림 (한 명, 전신)');
    if (!image) return;
    const move = await vscode.window.showQuickPick(MOVES_2D.map(([id, label]) => ({ label, description: ['idle', 'walk', 'run'].includes(id) ? '반복' : '', id })), { title, placeHolder: '동작' });
    if (!move) return;
    const pixel = await vscode.window.showQuickPick([{ label: '그림 그대로', id: 0 }, { label: '픽셀아트 64px', id: 64 }, { label: '픽셀아트 32px', id: 32 }, { label: '픽셀아트 128px', id: 128 }], { title, placeHolder: '시트 모양 (나중에 웹에서 바꿀 수 있습니다)' });
    if (!pixel) return;
    const name = await vscode.window.showInputBox({ title, prompt: '이름', value: `${image.name.replace(/\.[^.]+$/, '')}_${move.id}` });
    if (name === undefined) return;
    await this.make2d({ kind: 'sprite', move: move.id, pixel: pixel.id, name }, image);
  }

  private async askMore2d() {
    const { jobs } = await backend.get<{ jobs: Job2D[] }>('/api/anim2d/jobs');
    const rows = jobs.filter((j) => j.kind === 'cutscene' && j.status === 'done').map((j) => ({ label: j.title, description: describe2d(j).split('\n')[0].replace(/^.*?완료 · /, ''), j }));
    if (!rows.length) { this.post({ type: 'notice', level: 'info', text: '이어 만들 컷신이 없습니다. 먼저 컷신을 만드세요.' }); return; }
    const row = await vscode.window.showQuickPick(rows, { title: '이어 만들 컷신' });
    if (!row) return;
    const camera = await vscode.window.showQuickPick(CAMERAS_2D.map(([id, label]) => ({ label, id })), { title: row.label, placeHolder: '카메라' });
    if (!camera) return;
    const len = await vscode.window.showQuickPick(LENGTH_2D.cutscene.map(([n, label, description]) => ({ label, description, n })), { title: row.label, placeHolder: '길이' });
    if (!len) return;
    const prompt = await vscode.window.showInputBox({ title: row.label, prompt: '다음 장면에서 일어나는 일 (영어 권장)', validateInput: (v) => (v.trim() ? undefined : '장면을 적으세요') });
    if (!prompt) return;
    await this.make2d({ kind: 'cutscene', from_job: row.j.id, camera: camera.id, seconds: len.n, prompt: prompt.trim() });
  }

  private async make2d(body: Record<string, unknown>, image?: { name: string; data: string }) {
    if (image) { body.image_base64 = image.data; body.name ??= image.name.replace(/\.[^.]+$/, ''); }
    const j = await backend.post<Job2D>('/api/anim2d/jobs', { ...body, source: 'ide' }, 120_000);
    if (image) { this.spareImage = undefined; this.post({ type: 'attachments-used' }); }
    this.post({ type: 'notice', level: 'info', text: `${describe2d(j)}\nQwen4 와 3D 스튜디오는 꺼집니다. \`/2d 상태\` · \`/2d 취소\`` });
    this.follow2d(j);
  }

  /** 단계가 바뀌거나 끝나면 알린다 (퍼센트는 20% 마다) */
  private follow2d(job: Job2D) {
    if (this.watch2d) clearTimeout(this.watch2d);
    this.seen2d = job.id;
    const mark = (j: Job2D) => `${j.status}/${j.message.replace(/\d+%/, (p) => `${Math.floor(parseInt(p) / 20) * 20}%`)}`;
    let [last, misses] = [mark(job), 0];
    const tick = async () => {
      try {
        const j = await backend.get<Job2D>(`/api/anim2d/jobs/${job.id}`);
        misses = 0;
        if (mark(j) !== last) { last = mark(j); this.post({ type: 'notice', level: j.status === 'error' ? 'error' : 'info', text: describe2d(j) }); }
        if (!active2d(j)) { this.watch2d = undefined; return; }
      } catch (e: any) {
        if (++misses >= 12) { this.post({ type: 'notice', level: 'warn', text: `2D 작업 상태를 확인하지 못했습니다: ${e?.message ?? e} (\`/2d 상태\` 로 다시 확인)` }); this.watch2d = undefined; return; }
      }
      this.watch2d = setTimeout(tick, 5000);
    };
    this.watch2d = setTimeout(tick, 5000);
  }

  /** Claude(MCP)나 웹에서 시작한 2D 작업도 이 채팅에 알리고 따라간다 */
  private async peek2d() {
    if (this.watch2d || Date.now() - this.peeked2d < 10_000) return;
    this.peeked2d = Date.now();
    const j = await backend.get<{ jobs: Job2D[] }>('/api/anim2d/jobs', 5000).then((r) => r.jobs[0], () => undefined); // 예전 서버면 없음
    if (!j || this.watch2d || j.id === this.seen2d || !active2d(j)) return;
    this.post({ type: 'notice', level: 'info', text: `${starter2d(j) || '다른 창'}에서 시작한 2D 작업입니다.\n${describe2d(j)}` });
    this.follow2d(j);
  }

  private async save2d(j: Job2D, folder: string) {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!root) return this.post({ type: 'notice', level: 'warn', text: '폴더를 먼저 여세요.' });
    if (j.status !== 'done') return this.post({ type: 'notice', level: 'warn', text: '아직 끝나지 않았습니다.' });
    const dir = path.resolve(root.fsPath, folder || (j.kind === 'illust' ? 'assets/art' : 'assets/animations'));
    if (dir !== root.fsPath && !dir.startsWith(root.fsPath + path.sep)) return this.post({ type: 'notice', level: 'warn', text: '프로젝트 안의 폴더만 쓸 수 있습니다.' });
    const exists = (p: string) => vscode.workspace.fs.stat(vscode.Uri.file(p)).then(() => true, () => false);
    let base = safeName(j.title);
    const first = (b: string) => (j.kind === 'cutscene' ? `${b}.mp4` : j.kind === 'illust' ? `${b}_1.png` : b);
    for (let n = 2; await exists(path.join(dir, first(base))); n++) base = `${safeName(j.title)}_${n}`; // 있는 것은 덮어쓰지 않는다
    const list = files2d(j, base);
    if (!list.length) return this.post({ type: 'notice', level: 'warn', text: '저장할 파일이 없습니다.' });
    let bytes = 0;
    for (const [from, to] of list) {
      const data = await backend.bytes(from);
      const target = vscode.Uri.file(path.join(dir, to));
      await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(target.fsPath)));
      await vscode.workspace.fs.writeFile(target, data);
      bytes += data.length;
    }
    const shown = vscode.workspace.asRelativePath(vscode.Uri.file(path.join(dir, first(base))));
    this.post({ type: 'notice', level: 'info', text: `저장했습니다: \`${shown}\` (파일 ${list.length}개 · ${(bytes / 1048576).toFixed(1)}MB)` });
  }

  private async save3d(j: Job3D, folder: string) {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    const step = lastStep(j);
    if (!root) return this.post({ type: 'notice', level: 'warn', text: '폴더를 먼저 여세요.' });
    if (!step) return this.post({ type: 'notice', level: 'warn', text: '아직 저장할 파일이 없습니다.' });
    const dir = path.resolve(root.fsPath, folder || 'assets/models');
    if (dir !== root.fsPath && !dir.startsWith(root.fsPath + path.sep)) return this.post({ type: 'notice', level: 'warn', text: '프로젝트 안의 폴더만 쓸 수 있습니다.' });
    const base = `${safeName(j.title)}_${step}`;
    let target = vscode.Uri.file(path.join(dir, `${base}.glb`));
    for (let n = 2; await vscode.workspace.fs.stat(target).then(() => true, () => false); n++) target = vscode.Uri.file(path.join(dir, `${base}_${n}.glb`)); // 있는 파일은 덮어쓰지 않는다
    const data = await backend.bytes(j.downloads[step]);
    await vscode.workspace.fs.createDirectory(vscode.Uri.file(dir));
    await vscode.workspace.fs.writeFile(target, data);
    this.post({ type: 'notice', level: 'info', text: `저장했습니다: \`${vscode.workspace.asRelativePath(target)}\` (${(data.length / 1048576).toFixed(1)}MB)` });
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
