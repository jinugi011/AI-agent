import { useEffect, useRef, useState } from 'react';
import MockupPreview from './MockupPreview';

const KEY = 'yang.project-chat.v1';
const STARTERS = ['이 프로젝트의 현재 구조와 주요 기능을 설명해줘.', '메인 화면을 개선하고 싶어. 먼저 어떤 화면인지 같이 확인해줘.', '관리자 대시보드를 HTML 목업으로 설계해줘. 현황 카드와 최근 작업 목록을 넣어줘.'];
const VIEWS = {
  plan: { title: '프로젝트 설계 채팅', description: '현재 코드에 대해 질문하고, 대화를 이어가며 원하는 기능과 설계를 구체화하세요.', output: 'auto', starters: STARTERS, placeholder: '예: 관리자 메인 화면 UI를 설계해줘. 현황 카드와 최근 작업 목록을 넣어줘.' },
  mockup: { title: 'HTML 목업 설계', description: '원하는 화면을 설명하고 HTML 목업으로 확인하세요. 대화를 이어가며 화면을 수정할 수 있습니다.', output: 'html', starters: ['관리자 메인 화면을 HTML 목업으로 설계해줘. 현황 카드와 최근 작업 목록을 넣어줘.', '이 프로젝트의 로그인 화면을 모바일에서도 보기 좋은 HTML 목업으로 만들어줘.', '상품 목록 화면을 HTML 목업으로 만들어줘. 검색, 필터와 페이지 이동 영역을 넣어줘.'], placeholder: '예: 관리자 메인 화면을 HTML 목업으로 만들어줘. 왼쪽 메뉴와 현황 카드 4개, 최근 작업 표가 필요해.' },
  review: { title: '프로젝트 검토 채팅', description: '검토할 화면이나 코드 경로, 기대 동작을 알려주세요. 관련 코드를 참고해 문제와 검증 항목을 논의합니다.', output: 'chat', starters: ['이 프로젝트의 메인 화면 관련 코드를 찾아 검토해줘. 확인한 사실과 확인이 더 필요한 부분을 구분해줘.', '인증과 권한 검사 코드를 검토해줘. 문제가 보이면 근거 파일과 재현 조건을 알려줘.', '변경하려는 기능의 영향 범위와 테스트 항목을 함께 정리해줘. 먼저 어떤 기능인지 물어봐줘.'], placeholder: '예: src/pages/Main.jsx의 조회 동작을 검토해줘. 권한 검사와 오류 처리에서 문제가 있는지 확인하고 근거 파일을 알려줘.' },
};

function restore(key) {
  try {
    const data = JSON.parse(localStorage.getItem(key));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch { return {}; }
}

export default function ProjectChat({ apiBase, initialProject = '', variant = 'plan' }) {
  const view = VIEWS[variant] || VIEWS.plan;
  const storageKey = variant === 'plan' ? KEY : `${KEY}.${variant}`;
  const [projects, setProjects] = useState([]);
  const [project, setProject] = useState(initialProject);
  const [threads, setThreads] = useState(() => restore(storageKey));
  const [draft, setDraft] = useState('');
  const [output, setOutput] = useState(view.output);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [storageError, setStorageError] = useState(false);
  const controller = useRef(null);
  const bottom = useRef(null);
  const inFlight = useRef(false);
  const messages = Array.isArray(threads[project]) ? threads[project] : [];

  async function refresh(signal) {
    setLoading(true);
    try {
      const res = await fetch(`${apiBase}/api/project-chat/projects`, { signal });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || '프로젝트 목록을 불러오지 못했습니다.');
      setProjects(data.projects);
      setProject((p) => data.projects.includes(p) ? p : '');
      setError('');
    } catch (e) { if (e.name !== 'AbortError') setError(e.message); }
    finally { if (!signal?.aborted) setLoading(false); }
  }

  useEffect(() => {
    const ac = new AbortController();
    refresh(ac.signal);
    return () => { ac.abort(); controller.current?.abort(); };
  }, [apiBase]);
  useEffect(() => {
    if (busy) return;
    try { localStorage.setItem(storageKey, JSON.stringify(threads)); setStorageError(false); }
    catch { setStorageError(true); }
  }, [threads, busy, storageKey]);
  useEffect(() => { bottom.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }, [messages, busy]);

  async function send(e) {
    e.preventDefault();
    const question = draft.trim();
    if (!project || !question || inFlight.current) return;
    inFlight.current = true;
    const selected = project;
    const history = [...messages.filter((m, i) => !m.failed && !messages[i + 1]?.failed && m.content?.trim()).map(({ role, content }) => ({ role, content: content.slice(0, 48000) })), { role: 'user', content: question }];
    const next = [...messages, { role: 'user', content: question }, { role: 'assistant', content: '', sources: [] }].slice(-100);
    const index = next.length - 1;
    const update = (patch) => setThreads((all) => ({ ...all, [selected]: all[selected].map((m, i) => i === index ? { ...m, ...patch(m) } : m) }));
    setThreads((all) => ({ ...all, [selected]: next }));
    setDraft(''); setBusy(true); setError('');
    const ac = new AbortController();
    controller.current = ac;
    let completed = false;
    let answer = '';
    try {
      const res = await fetch(`${apiBase}/api/project-chat/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ac.signal,
        body: JSON.stringify({ project: selected, messages: history.slice(-99), output }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(typeof data.detail === 'string' ? data.detail : `질문을 보내지 못했습니다 (${res.status}).`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      function consume(line) {
        if (!line.trim()) return;
        const event = JSON.parse(line);
        if (event.error) throw new Error(event.error);
        if (event.sources) update(() => ({ sources: event.sources, warnings: event.warnings }));
        if (event.token) { answer += event.token; update(() => ({ content: answer })); }
        if (event.done) {
          completed = true;
          answer = event.text || answer;
          // The engine's final event includes the full generated text.
          update((m) => ({ content: event.text || m.content, truncated: event.finish_reason === 'length', mockup: event.mockup, mockupError: event.mockup_error }));
        }
      }
      try {
        for (;;) {
          const { value, done } = await reader.read();
          buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop();
          lines.forEach(consume);
          if (done) { if (buffer.trim()) consume(buffer); break; }
        }
      } finally { await reader.cancel().catch(() => {}); }
      if (!completed) throw new Error('응답 연결이 끊겼습니다. 질문을 다시 보내주세요.');
      if (!answer.trim()) throw new Error('모델이 빈 답변을 반환했습니다. 질문을 다시 보내주세요.');
    } catch (e) {
      const text = e.name === 'AbortError' ? '답변 생성을 중지했습니다.' : e.message;
      setError(text);
      update(() => ({ failed: true, error: text }));
      setDraft(question);
    } finally {
      inFlight.current = false; setBusy(false); controller.current = null;
    }
  }

  return <div className="pc-page">
    <header className="page-header"><div><p className="eyebrow">PROJECT CONVERSATION</p><h2>{view.title}</h2><p className="lc-muted">{view.description}</p></div><span className="lc-badge">{variant === 'review' ? '코드 검토 대화' : '설계 대화'} · 코드 수정 없음</span></header>
    <section className="panel pc-toolbar">
      <label className="field"><span>대화할 프로젝트</span><select disabled={busy || loading} value={project} onChange={(e) => { setProject(e.target.value); setDraft(''); setError(''); }}><option value="">프로젝트를 선택하세요</option>{projects.map((p) => <option key={p} value={p}>{p}</option>)}</select></label>
      <button type="button" className="secondary" disabled={busy || loading} onClick={() => refresh()}>목록 새로고침</button>
      <button type="button" className="secondary" disabled={busy || !messages.length} onClick={() => { setThreads((all) => ({ ...all, [project]: [] })); setDraft(''); setError(''); }}>대화 비우기</button>
    </section>
    {error && <div className="lc-alert error" role="alert">{error}</div>}
    {storageError && <p role="status">브라우저 저장 공간이 부족해 대화가 저장되지 않았습니다.</p>}
    {!loading && !projects.length && <div className="lc-alert">Yang Coding의 레포 연결에서 프로젝트를 등록·색인한 뒤 목록을 새로고침하세요.</div>}
    <section className="panel pc-conversation" aria-label={project ? `${project} ${view.title}` : view.title}>
      <div className="pc-messages" role="log" aria-live="polite" aria-busy={busy}>
        {!messages.length && <div className="pc-empty"><h3>{project ? `${project} · ${view.title}` : '먼저 대화할 프로젝트를 선택하세요'}</h3><p>프로젝트 코드와 아키텍처를 참고합니다. 대화는 프로젝트별로 이 브라우저에 보관됩니다.</p><div className="pc-starters">{view.starters.map((q) => <button className="secondary" type="button" key={q} disabled={!project || busy} onClick={() => setDraft(q)}>{q}</button>)}</div></div>}
        {messages.map((m, i) => <article key={i} className={`pc-message ${m.role}`}><strong>{m.role === 'user' ? '나' : variant === 'review' ? '검토 도우미' : '설계 도우미'}</strong><div className="pc-content">{(m.mockup?.html ? m.content.replace(/```html\s*\n[\s\S]*?```/gi, '').replace(m.mockup.html, '').trim() || '요청한 화면의 HTML 목업을 작성했습니다.' : m.content) || (busy && i === messages.length - 1 ? '프로젝트를 참고해 답변을 준비하고 있습니다…' : m.error || '응답이 없습니다.')}</div>
          {m.mockup?.html && <MockupPreview html={m.mockup.html} project={project} number={i + 1} />}
          {m.mockupError && <p className="lc-muted">{m.mockupError}</p>}
          {m.failed && m.content && <small>{m.error}</small>}
          {m.truncated && <p className="lc-muted">답변 길이 제한에 도달했습니다. 이어서 설명해 달라고 질문하세요.</p>}
          {m.warnings?.map((w) => <p className="lc-muted" key={w}>{w}</p>)}
          {!!m.sources?.length && <details className="lc-sources"><summary>참고 코드 {m.sources.length}개</summary>{m.sources.map((s, n) => <div key={n}><strong>{s.source}</strong><pre>{s.content}</pre></div>)}</details>}
        </article>)}
        <div ref={bottom} />
      </div>
      <form onSubmit={send} className="pc-composer"><label className="field pc-output-select"><span>답변 방식</span><select disabled={busy} value={output} onChange={(e) => setOutput(e.target.value)}><option value="auto">자동 · UI 설계 요청 시 HTML 목업</option><option value="chat">설계 대화</option><option value="html">HTML 목업</option></select></label><label className="field"><span>{project ? `${project}에 질문하기` : '질문'}</span><textarea rows={3} maxLength={12000} disabled={!project || busy} value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={view.placeholder} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(e); } }} /></label><div className="pc-actions"><small>Enter로 전송 · Shift+Enter로 줄바꿈</small>{busy ? <button type="button" className="secondary" onClick={() => controller.current?.abort()}>생성 중지</button> : <button disabled={!project || !draft.trim() || loading}>질문 보내기</button>}</div></form>
    </section>
  </div>;
}
