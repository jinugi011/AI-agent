/** 모델 단계 진행 상황 한 줄 (대화창 '생각 중…' 대신) — 순수 로직 (IntelliJ Progress.kt 와 같은 규칙).
 *  엔진 {"status": …} + 받은 토큰으로: 대기열 · 프롬프트 읽기(진행률) · 생각 중(토큰·속도·마지막 생각) · 답 쓰는 중(쓰는 파일) */

export type Phase = 'wait' | 'queue' | 'prompt' | 'think' | 'answer' | 'replan';

export interface ProgressState {
  phase: Phase;
  step: number;
  maxSteps: number;
  startedAt: number;     // 이 단계 시작 (ms)
  phaseAt: number;       // 지금 상태 시작 (ms)
  promptChars: number;   // 보낸 대화 글자 수 (토큰 추정용)
  done?: number;         // 프롬프트 읽은 토큰 (Rust 엔진만)
  total?: number;        // 새로 읽을 토큰 (재사용 제외)
  cached?: number;       // 재사용한 토큰
  thinkTokens: number;
  thinkBudget: number;
  tail: string;
  answerTokens: number;
  answerAt: number;
  raw: string;           // 지금까지 받은 답 (쓰는 중인 도구 블록 찾기)
}

export function newProgress(step: number, maxSteps: number, promptChars: number, now = Date.now()): ProgressState {
  return { phase: 'wait', step, maxSteps, startedAt: now, phaseAt: now, promptChars, thinkTokens: 0, thinkBudget: 0, tail: '', answerTokens: 0, answerAt: 0, raw: '' };
}

/** 엔진 상태 이벤트 반영 */
export function applyStatus(s: ProgressState, ev: { phase?: string; done?: number; total?: number; cached?: number; tokens?: number; budget?: number; tail?: string }, now = Date.now()): ProgressState {
  const phase = (['queue', 'prompt', 'think', 'answer', 'replan'].includes(ev.phase ?? '') ? ev.phase : s.phase) as Phase;
  if (phase !== s.phase) s.phaseAt = now;
  s.phase = phase;
  if (ev.total !== undefined) s.total = ev.total;
  if (ev.done !== undefined) s.done = ev.done;
  if (ev.cached !== undefined) s.cached = ev.cached;
  if (ev.tokens !== undefined) s.thinkTokens = ev.tokens;
  if (ev.budget !== undefined) s.thinkBudget = ev.budget;
  if (ev.tail !== undefined) s.tail = ev.tail;
  if (phase === 'answer' && !s.answerAt) s.answerAt = now;
  return s;
}

/** 답 토큰 하나 받음 */
export function applyToken(s: ProgressState, tok: string, now = Date.now()): ProgressState {
  if (s.phase !== 'answer') { s.phase = 'answer'; s.phaseAt = now; }
  if (!s.answerAt) s.answerAt = now;
  s.answerTokens++;
  s.raw += tok;
  return s;
}

export function clock(ms: number): string {
  const t = Math.max(0, Math.round(ms / 1000));
  return t >= 3600 ? `${Math.floor(t / 3600)}:${String(Math.floor(t / 60) % 60).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}` : `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
}

const man = (n: number) => (n >= 10_000 ? `${(n / 10_000).toFixed(1)}만` : n.toLocaleString('en-US'));

/** 지금 쓰는 중인(아직 닫히지 않은) 도구 블록: 'FILE lib/x.dart 작성 중 (120줄)' */
export function openToolBlock(raw: string): string {
  const re = /<<<(FILE|EDIT|RUN|READ|GREP|LIST|FIND|TEST|PLAY|CHECK|IMAGE|WEB|FETCH)\b[ \t]*([^\n>]*)/g;
  let m: RegExpExecArray | null;
  let last: RegExpExecArray | null = null;
  while ((m = re.exec(raw))) last = m;
  if (!last) return '';
  const after = raw.slice(last.index);
  const kind = last[1];
  if ((kind === 'FILE' || kind === 'EDIT') && new RegExp(`\\n${kind}>>>|^${kind}>>>`, 'm').test(after)) return '';
  if (kind !== 'FILE' && kind !== 'EDIT' && /^<<<[^\n]*>>>/.test(after)) return '';
  const target = last[2].trim().slice(0, 60);
  const lines = Math.max(0, (after.match(/\n/g) ?? []).length - 1); // 머리 줄 제외한 내용 줄 수
  if (kind === 'FILE') return `FILE ${target} 작성 중 (${lines}줄)`;
  if (kind === 'EDIT') return `EDIT ${target} 수정 내용 작성 중 (${lines}줄)`;
  return `${kind} ${target} 준비 중`;
}

/** 대화창에 보여 줄 한 줄 */
export function progressText(s: ProgressState, now = Date.now()): string {
  const el = clock(now - s.startedAt);
  const inPhase = now - s.phaseAt;
  const head = `단계 ${s.step}/${s.maxSteps}`;
  const estTok = Math.round(s.promptChars / 2.7);
  switch (s.phase) {
    case 'wait':
      return `⏳ ${head} · 모델에 요청 보내는 중 (대화 ≈${man(estTok)} 토큰) · ${el}`;
    case 'queue':
      return `⏳ ${head} · 엔진이 다른 요청을 처리 중이라 차례를 기다리는 중 · ${el}`;
    case 'prompt': {
      if (s.total !== undefined && s.total > 0 && s.done !== undefined) {
        const pct = Math.min(99, Math.round((s.done / s.total) * 100));
        const rate = s.done > 0 ? s.done / Math.max(1, inPhase) : 0; // 토큰/ms
        const eta = rate > 0 ? ` · 남은 예상 ${clock((s.total - s.done) / rate)}` : '';
        const reuse = s.cached ? ` · 앞부분 ${man(s.cached)} 토큰 재사용` : '';
        return `📖 ${head} · 프롬프트 읽는 중 ${man(s.done)}/${man(s.total)} 토큰 (${pct}%)${eta}${reuse} · ${el}`;
      }
      return `📖 ${head} · 프롬프트 읽는 중 (대화 ≈${man(estTok)} 토큰 · 이전 단계와 같은 앞부분은 재사용) · ${clock(inPhase)} 째 · 전체 ${el}`;
    }
    case 'think': {
      const rate = s.thinkTokens > 1 && inPhase > 1500 ? ` · ${(s.thinkTokens / (inPhase / 1000)).toFixed(1)} tok/s` : '';
      const budget = s.thinkBudget ? `/${s.thinkBudget.toLocaleString('en-US')}` : '';
      const tail = s.tail.replace(/\s+/g, ' ').trim().slice(-90);
      return `💭 ${head} · 생각 중 ${s.thinkTokens.toLocaleString('en-US')}${budget} 토큰${rate} · ${el}${tail ? `\n   …${tail}` : ''}`;
    }
    case 'replan':
      return `💭 ${head} · 생각이 길어 정리하고 바로 실행하도록 다시 요청하는 중 · ${el}`;
    case 'answer': {
      const secs = (now - (s.answerAt || now)) / 1000;
      const rate = s.answerTokens > 2 && secs > 1 ? ` · ${(s.answerTokens / secs).toFixed(1)} tok/s` : '';
      const block = openToolBlock(s.raw);
      return `✍️ ${head} · 답 쓰는 중 ${s.answerTokens.toLocaleString('en-US')} 토큰${rate}${block ? ` · ${block}` : ''} · ${el}`;
    }
  }
}

/** 작업 로그에 남길 상태 변화 (같은 상태 반복은 안 남김) */
export function phaseLog(prev: Phase, s: ProgressState, now = Date.now()): string {
  if (prev === s.phase) return '';
  const t = clock(now - s.startedAt);
  if (s.phase === 'prompt') return `  · 프롬프트 읽기 시작 (${t})${s.total !== undefined ? ` · 새로 읽을 ${man(s.total)} 토큰${s.cached ? ` · 재사용 ${man(s.cached)}` : ''}` : ''}`;
  if (s.phase === 'think') return `  · 생각 시작 (${t})`;
  if (s.phase === 'answer') return `  · 답 쓰기 시작 (${t})${s.thinkTokens ? ` · 생각 ${s.thinkTokens.toLocaleString('en-US')} 토큰` : ''}`;
  if (s.phase === 'replan') return `  · 생각 예산 초과 → 정리 후 실행 (${t})`;
  if (s.phase === 'queue') return `  · 엔진 대기열 (${t})`;
  return '';
}
