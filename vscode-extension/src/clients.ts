/** FastAPI 백엔드 / Rust 엔진 HTTP 클라이언트.
 *
 * 로컬 모드: 백엔드(127.0.0.1:8010)·엔진(127.0.0.1:18091)에 직접 연결.
 * 원격 모드: 서버 주소(serverUrl, 비어 있으면 설치 파일에 들어 있는 기본 주소) 하나로 백엔드에 연결하고, LLM 생성도 백엔드가 중계한다.
 *           API 토큰(+선택: Cloudflare Access 서비스 토큰)은 VS Code SecretStorage 에 보관.
 */
import * as vscode from 'vscode';
import { gzipSync } from 'zlib';

/** 엔진 진행 상황 ({"status": …}): 프롬프트 읽기(done/total 은 Rust 엔진만) · 생각 중 · 답 시작 · 대기열 */
export interface EngineStatus { phase: 'queue' | 'prompt' | 'think' | 'answer' | 'replan'; done?: number; total?: number; cached?: number; tokens?: number; budget?: number; tail?: string; think_tokens?: number }

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface GenerateStats {
  prompt_tokens: number;
  completion_tokens: number;
  tokens_per_second: number;
  finish_reason: string;
}

/** 시간 제한 (초 · 분). 우선순위: 이 PC 의 VS Code 설정에서 직접 바꾼 값 > 웹 관리 페이지(서버) 값 > 기본값 */
export interface Timeouts { streamIdle: number; generation: number; turnMinutes: number; retries: number; request: number; remoteLease: number }
export const DEFAULT_TIMEOUTS: Timeouts = { streamIdle: 120, generation: 900, turnMinutes: 0, retries: 2, request: 30, remoteLease: 90 };
const TIMEOUT_KEYS: Record<keyof Timeouts, string> = {
  streamIdle: 'timeout.streamIdle', generation: 'timeout.generation', turnMinutes: 'timeout.turnMinutes',
  retries: 'timeout.retries', request: 'timeout.request', remoteLease: '',
};
const SERVER_KEYS: Record<keyof Timeouts, string> = {
  streamIdle: 'stream_idle', generation: 'generation', turnMinutes: 'turn_minutes', retries: 'retries', request: 'request', remoteLease: 'remote_lease',
};
let serverTimeouts: Partial<Timeouts> = {};
let serverTimeoutsAt = 0;

/** 웹 관리 페이지의 시간 제한을 받아 둔다 (5분 캐시 · 실패해도 기존 값 유지) */
export async function refreshServerTimeouts(force = false): Promise<void> {
  if (!force && Date.now() - serverTimeoutsAt < 300_000) return;
  serverTimeoutsAt = Date.now();
  try {
    const r: any = await request(cfg().backend, '/api/client-config', { timeoutMs: 5000 });
    const t = r?.timeouts ?? {};
    const out: Partial<Timeouts> = {};
    for (const k of Object.keys(SERVER_KEYS) as (keyof Timeouts)[]) if (typeof t[SERVER_KEYS[k]] === 'number') out[k] = t[SERVER_KEYS[k]];
    serverTimeouts = out;
  } catch { /* 예전 서버 · 연결 전 */ }
}

/** 지금 적용되는 시간 제한과 각 값의 출처 */
export function timeouts(): Timeouts & { source: Record<keyof Timeouts, 'PC' | '서버' | '기본'> } {
  const c = vscode.workspace.getConfiguration('localAgent');
  const out: any = { source: {} };
  for (const k of Object.keys(DEFAULT_TIMEOUTS) as (keyof Timeouts)[]) {
    const key = TIMEOUT_KEYS[k];
    const ins = key ? c.inspect<number>(key) : undefined;
    const own = ins?.workspaceFolderValue ?? ins?.workspaceValue ?? ins?.globalValue;
    if (typeof own === 'number') { out[k] = own; out.source[k] = 'PC'; }
    else if (typeof serverTimeouts[k] === 'number') { out[k] = serverTimeouts[k]; out.source[k] = '서버'; }
    else { out[k] = DEFAULT_TIMEOUTS[k]; out.source[k] = '기본'; }
  }
  return out;
}

/** 응답 없음 · 생성 시간 초과 (자동 재시도 대상) */
export class StreamTimeout extends Error {
  constructor(public kind: 'idle' | 'generation', message: string) { super(message); }
}

/** 연결 끊김·엔진 재시작처럼 같은 단계를 다시 시도하면 되는 오류인가 */
export function retryableError(e: any): boolean {
  if (e instanceof StreamTimeout) return true;
  if (e instanceof HttpError) return [0, 408, 429, 502, 503, 504, 524].includes(e.status);
  const msg = String(e?.message ?? e) + ' ' + String(e?.cause?.code ?? e?.cause?.message ?? '');
  return /fetch failed|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|socket|terminated|other side closed|network|엔진 연결 실패|UND_ERR/i.test(msg);
}

export const SECRET_TOKEN = 'localAgent.apiToken';
export const SECRET_CF_ID = 'localAgent.cfAccessClientId';
export const SECRET_CF_SECRET = 'localAgent.cfAccessClientSecret';

let secrets: vscode.SecretStorage | undefined;
const secretCache = new Map<string, string>();

/** activate 에서 호출: 비밀값을 메모리에 캐시하고 변경을 따라간다. */
export async function initClients(store: vscode.SecretStorage) {
  secrets = store;
  for (const k of [SECRET_TOKEN, SECRET_CF_ID, SECRET_CF_SECRET]) secretCache.set(k, (await store.get(k)) ?? '');
  store.onDidChange(async (e) => secretCache.set(e.key, (await store.get(e.key)) ?? ''));
}

export async function setSecret(key: string, value: string) {
  if (!secrets) return;
  if (value) await secrets.store(key, value);
  else await secrets.delete(key);
  secretCache.set(key, value);
}

/** 설치 파일(server.json)에 들어 있는 고정 서버 주소 — 사용자는 토큰만 입력하면 된다 */
let defaultServer = '';
export function setDefaultServer(url: string) { defaultServer = (url || '').trim().replace(/\/$/, ''); }
export function getDefaultServer(): string { return defaultServer; }
/** 실제로 쓰는 원격 서버 주소: 설정값 > 기본 주소 */
export function serverUrl(): string {
  return (vscode.workspace.getConfiguration('localAgent').get<string>('serverUrl', '') || defaultServer).replace(/\/$/, '');
}

export function isRemote(): boolean {
  return vscode.workspace.getConfiguration('localAgent').get<string>('mode', 'local') === 'remote';
}

function cfg() {
  const c = vscode.workspace.getConfiguration('localAgent');
  const remote = isRemote();
  return {
    remote,
    backend: (remote ? serverUrl() : c.get<string>('backendUrl', 'http://127.0.0.1:8010')).replace(/\/$/, ''),
    engine: c.get<string>('engineUrl', 'http://127.0.0.1:18091').replace(/\/$/, ''),
  };
}

/** 외부 AI(Claude Code · Codex · Antigravity)에 등록할 MCP 주소와 토큰 — 지금 이 플러그인이 쓰는 서버와 같다 */
export function mcpTarget(): { url: string; token: string } {
  const c = cfg();
  return { url: `${c.backend}/mcp`, token: c.remote ? (secretCache.get(SECRET_TOKEN) ?? '') : '' };
}

/** 원격 모드 인증 헤더 */
function authHeaders(): Record<string, string> {
  if (!isRemote()) return {};
  const h: Record<string, string> = {};
  const token = secretCache.get(SECRET_TOKEN);
  if (token) h.Authorization = `Bearer ${token}`;
  const id = secretCache.get(SECRET_CF_ID);
  const sec = secretCache.get(SECRET_CF_SECRET);
  if (id && sec) {
    h['CF-Access-Client-Id'] = id;
    h['CF-Access-Client-Secret'] = sec;
  }
  return h;
}

/**
 * 원격 모드에서 큰 요청 본문(대화 기록 수만 자 · 색인 업로드 수 MB)은 gzip 으로 보낸다 → 업로드 1/4~1/6.
 * 서버(백엔드 GzipRequestMiddleware)가 풀어 준다. 작은 본문은 그대로.
 */
function encodeBody(body: string | undefined): { body?: BodyInit; headers: Record<string, string> } {
  if (body === undefined || !isRemote() || body.length < 8_000) return { body, headers: {} };
  return { body: gzipSync(Buffer.from(body, 'utf8'), { level: 5 }), headers: { 'Content-Encoding': 'gzip' } };
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** 마지막 백엔드 연결 실패 이유 (상태 표시용) */
export let lastBackendError = '';

async function request<T>(base: string, path: string, init?: RequestInit & { timeoutMs?: number }): Promise<T> {
  if (!base) throw new HttpError(0, '원격 서버 주소가 설정되지 않았습니다 (Yang Coding: 원격 접속 설정)');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), init?.timeoutMs ?? timeouts().request * 1000);
  try {
    const enc = encodeBody(typeof init?.body === 'string' ? init.body : undefined);
    const res = await fetch(`${base}${path}`, {
      ...init,
      ...(enc.body !== undefined ? { body: enc.body } : {}),
      headers: { 'Content-Type': 'application/json', ...authHeaders(), ...enc.headers, ...(init?.headers ?? {}) },
      signal: init?.signal ?? ctrl.signal,
    });
    const text = await res.text();
    let data: any = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      // Cloudflare Access 로그인 페이지(HTML) 등
      throw new HttpError(res.status, res.status === 403 || text.includes('cloudflareaccess')
        ? 'Cloudflare Access 가 요청을 막았습니다 (서비스 토큰 확인)'
        : `JSON 이 아닌 응답 (HTTP ${res.status})`);
    }
    if (!res.ok) throw new HttpError(res.status, data.detail || data.error || `HTTP ${res.status}`);
    return data as T;
  } finally {
    clearTimeout(timer);
  }
}

export const backend = {
  get: <T = any>(path: string, timeoutMs?: number) => request<T>(cfg().backend, path, { timeoutMs }),
  post: <T = any>(path: string, body: unknown, timeoutMs?: number) =>
    request<T>(cfg().backend, path, { method: 'POST', body: JSON.stringify(body), timeoutMs }),
  put: <T = any>(path: string, body: unknown, timeoutMs?: number) =>
    request<T>(cfg().backend, path, { method: 'PUT', body: JSON.stringify(body), timeoutMs }),
  del: <T = any>(path: string, timeoutMs?: number) =>
    request<T>(cfg().backend, path, { method: 'DELETE', timeoutMs }),
  /** 파일 그대로 올리기 (3D 에셋) */
  async upload<T = any>(path: string, data: Uint8Array, timeoutMs = 600_000): Promise<T> {
    const res = await fetch(`${cfg().backend}${path}`, { method: 'POST', body: data, headers: { ...authHeaders(), 'Content-Type': 'application/octet-stream' }, signal: AbortSignal.timeout(timeoutMs) });
    const got: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new HttpError(res.status, got.detail || `올리기 실패 (HTTP ${res.status})`);
    return got as T;
  },
  /** 파일 내려받기 (3D 모델) */
  async bytes(path: string, timeoutMs = 300_000): Promise<Uint8Array> {
    const res = await fetch(`${cfg().backend}${path}`, { headers: authHeaders(), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new HttpError(res.status, `내려받기 실패 (HTTP ${res.status})`);
    return new Uint8Array(await res.arrayBuffer());
  },
  /** 웹 관리 페이지 주소 */
  page: (menu: string) => `${cfg().backend}/#${menu}`,
  async alive(): Promise<boolean> {
    try {
      await request(cfg().backend, '/api/health', { timeoutMs: isRemote() ? 8000 : 2000 });
      lastBackendError = '';
      return true;
    } catch (e: any) {
      lastBackendError = e?.status === 401 ? 'API 토큰이 없거나 틀립니다' : (e?.message ?? String(e));
      return false;
    }
  },
};

/** 마지막으로 확인한 엔진 컨텍스트 길이 (토큰) — 대화 압축 예산을 여기에 맞춘다 */
let engineCtx = 0;
export function engineContextTokens(): number { return engineCtx; }

/** 대화 기록 예산 (글자): 엔진 컨텍스트에서 출력·생각·시스템 몫(2만 토큰)을 빼고 코드 기준 2.5자/토큰.
 *  최소 45k(예전 값) · 최대 220k(≈7.5만 토큰). 예전 상한 110k 는 27B 모델 실측(10만 토큰 16 tok/s) 기준이었다.
 *  Qwen4(llama-server)는 9.5만 토큰에서도 43~58 tok/s 이고, 110k 로는 128K 컨텍스트의 30% 만 쓰고 압축이 2분마다 돌았다 (2026-12-08). */
export function contextCharBudget(ctx = engineCtx): number {
  if (!ctx) return 45_000;
  return Math.max(45_000, Math.min(220_000, Math.round((ctx - 20_000) * 2.5)));
}

export const engine = {
  async health(): Promise<any | null> {
    try {
      if (isRemote()) {
        // 원격: 엔진은 서버 localhost 에만 있으므로 백엔드에 상태를 묻는다
        const st: any = await backend.get('/api/engine/status', 8000);
        if (st.online && st.model?.n_ctx) engineCtx = Number(st.model.n_ctx) || engineCtx;
        return st.online && st.model?.model_name ? { model: st.model } : null;
      }
      const data: any = await request(cfg().engine, '/health', { timeoutMs: 2000 });
      if (data?.model?.n_ctx) engineCtx = Number(data.model.n_ctx) || engineCtx;
      // 같은 포트의 다른 서버를 엔진으로 착각하지 않도록 모델 정보 확인
      return data?.model?.model_name && !data.held ? data : null; // held: 사람이 꺼 두었거나 3D 작업 중
    } catch {
      return null;
    }
  },

  /** 토큰 스트리밍 생성. signal 로 중단하면 엔진도 생성을 멈춘다(연결 종료 감지). */
  async stream(
    messages: ChatMessage[],
    opts: { maxTokens: number; temperature: number; signal: AbortSignal; think?: boolean; thinkBudget?: number; presencePenalty?: number },
    onToken: (t: string) => void,
    onStatus?: (s: EngineStatus) => void,
  ): Promise<{ text: string; stats?: GenerateStats }> {
    const c = cfg();
    const url = c.remote ? `${c.backend}/api/llm/generate` : `${c.engine}/generate`;
    // Qwen3.x 권장 샘플링: top_p 0.95 · top_k 20 · min_p 0 (생각 모드 코딩 기준)
    const enc = encodeBody(JSON.stringify({ messages, max_tokens: opts.maxTokens, temperature: opts.temperature, top_p: 0.95, top_k: 20, min_p: 0,
      stream: true,
      ...(opts.presencePenalty ? { presence_penalty: opts.presencePenalty } : {}),
      ...(opts.think !== undefined ? { think: opts.think, think_budget: opts.thinkBudget } : {}) }));
    // 시간 제한: 첫 응답 전에는 '생성 최대'(긴 프롬프트 읽기·생각), 응답이 오기 시작한 뒤에는 '응답 없음 제한'
    // (원격 중계는 15초마다 ping 을 보내므로 연결이 살아 있으면 끊기지 않는다)
    const t = timeouts();
    const ctrl = new AbortController();
    let timedOut: StreamTimeout | undefined;
    const fail = (err: StreamTimeout) => { if (!timedOut) { timedOut = err; ctrl.abort(); } };
    const onAbort = () => ctrl.abort();
    opts.signal.addEventListener('abort', onAbort, { once: true });
    const genMs = t.generation > 0 ? t.generation * 1000 : 0;
    const genTimer = genMs ? setTimeout(() => fail(new StreamTimeout('generation', `모델 생성이 ${t.generation}초를 넘었습니다`)), genMs) : undefined;
    const firstMs = Math.max(t.streamIdle, Math.min(genMs || 600_000, 600_000) / 1000) * 1000;
    let idleTimer: NodeJS.Timeout | undefined;
    const arm = (ms: number, what: string) => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => fail(new StreamTimeout('idle', `${Math.round(ms / 1000)}초 동안 ${what}`)), ms);
    };
    arm(firstMs, '서버 응답이 없습니다');
    const cleanup = () => { if (idleTimer) clearTimeout(idleTimer); if (genTimer) clearTimeout(genTimer); opts.signal.removeEventListener('abort', onAbort); };
    try {
      return await this.streamInner(url, enc, ctrl.signal, onToken, () => arm(t.streamIdle * 1000, '모델 응답이 없습니다 (연결 끊김 추정)'), onStatus);
    } catch (e) {
      if (timedOut && !opts.signal.aborted) throw timedOut;
      throw e;
    } finally {
      cleanup();
    }
  },

  async streamInner(url: string, enc: ReturnType<typeof encodeBody>, signal: AbortSignal, onToken: (t: string) => void, alive: () => void,
    onStatus?: (s: EngineStatus) => void,
  ): Promise<{ text: string; stats?: GenerateStats }> {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders(), ...enc.headers },
      body: enc.body,
      signal,
    });
    if (!res.ok || !res.body) {
      const detail = await res.text().catch(() => '');
      throw new HttpError(res.status, `엔진 오류 (HTTP ${res.status}): ${detail.slice(0, 300)}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let text = '';
    let stats: GenerateStats | undefined;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      alive();
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const ev = JSON.parse(line);
        if (typeof ev.token === 'string') {
          text += ev.token;
          onToken(ev.token);
        } else if (ev.status && typeof ev.status === 'object') {
          onStatus?.(ev.status as EngineStatus);
        } else if (ev.done) {
          if (ev.error) throw new Error(ev.error);
          stats = ev;
        } // {"ping":1}: 원격 중계의 연결 유지 신호 → 무시
      }
    }
    return { text, stats };
  },
};
