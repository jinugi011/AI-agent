import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

// 코드 질문: 색인된 프로젝트의 코드·구조와 Yang Coding 자체(하네스·엔진 설정)에 대해 자유롭게 묻고 답한다.
// 서버: POST /api/ask (NDJSON 스트림) · GET /api/ask/file (출처 원문). 파일은 고치지 않는다.

const STARTERS = [
  '이 프로젝트의 전체 구조와 주요 폴더 역할을 설명해줘',
  '화면(또는 API) 요청이 들어와서 데이터가 저장될 때까지 흐름을 따라가 줘',
  '하네스는 어떤 기준으로 수정 결과를 검증해? 이 프로젝트에 적용되는 규칙도 알려줘',
  '모델 컨텍스트 크기는 얼마고, 질문할 때 프롬프트는 얼마나 쓰고 있어?',
];

const storeKey = (project) => `yang.codeqa.${project}`;
const loadChat = (project) => {
  try { return JSON.parse(localStorage.getItem(storeKey(project)) || '[]'); } catch { return []; }
};
const looksLikePath = (s) => /^[\w@.\-]+(\/[\w@.\-]+)+\.\w{1,8}$/.test(s) || /^[\w\-]+\.\w{1,8}$/.test(s);
const fmt = (n) => (typeof n === 'number' ? n.toLocaleString('ko-KR') : n);

// 아주 작은 마크다운 표시: 코드 블록 · 제목 · 목록 · 인라인 코드(파일 경로면 클릭) · 굵게. HTML 은 그대로 글자로 보인다.
function Inline({ text, onPath }) {
  const parts = text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g);
  return parts.map((p, i) => {
    if (p.startsWith('`') && p.endsWith('`') && p.length > 2) {
      const code = p.slice(1, -1);
      return looksLikePath(code)
        ? <button key={i} type="button" className="qa-path" onClick={() => onPath(code)} title="파일 원문 보기">{code}</button>
        : <code key={i}>{code}</code>;
    }
    if (p.startsWith('**') && p.endsWith('**') && p.length > 4) return <strong key={i}>{p.slice(2, -2)}</strong>;
    return <span key={i}>{p}</span>;
  });
}

function Markdown({ text, onPath }) {
  const blocks = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^```(\S*)/);
    if (fence) {
      const body = [];
      i++;
      while (i < lines.length && !lines[i].startsWith('```')) body.push(lines[i++]);
      blocks.push(<pre key={blocks.length} className="qa-code"><code>{body.join('\n')}</code></pre>);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++]);
      i--;
      const cells = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const body = rows.filter((r) => !/^\s*\|[\s:|-]+\|\s*$/.test(r)).map(cells);
      const [headRow, ...rest] = body;
      blocks.push(
        <div key={blocks.length} className="qa-table-wrap"><table className="qa-table">
          {headRow && <thead><tr>{headRow.map((c, k) => <th key={k}><Inline text={c} onPath={onPath} /></th>)}</tr></thead>}
          <tbody>{rest.map((r, n) => <tr key={n}>{r.map((c, k) => <td key={k}><Inline text={c} onPath={onPath} /></td>)}</tr>)}</tbody>
        </table></div>,
      );
      continue;
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) { blocks.push(<hr key={blocks.length} className="qa-hr" />); continue; }
    const h = line.match(/^(#{1,4})\s+(.*)/);
    if (h) { blocks.push(<div key={blocks.length} className={`qa-h qa-h${h[1].length}`}><Inline text={h[2]} onPath={onPath} /></div>); continue; }
    const li = line.match(/^(\s*)([-*]|\d+\.)\s+(.*)/);
    if (li) {
      blocks.push(<div key={blocks.length} className="qa-li" style={{ paddingLeft: 14 + Math.min(li[1].length, 8) * 6 }}>
        <span className="qa-bullet">{/\d/.test(li[2]) ? li[2] : '•'}</span><Inline text={li[3]} onPath={onPath} /></div>);
      continue;
    }
    if (!line.trim()) { blocks.push(<div key={blocks.length} className="qa-gap" />); continue; }
    blocks.push(<p key={blocks.length}><Inline text={line} onPath={onPath} /></p>);
  }
  return <div className="qa-md">{blocks}</div>;
}

export default function CodeQA({ apiBase }) {
  const [projects, setProjects] = useState({});
  const [project, setProject] = useState(() => localStorage.getItem('yang.codeqa.project') || '');
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState('');
  const [error, setError] = useState('');
  const [viewer, setViewer] = useState(null);
  const abortRef = useRef(null);
  const endRef = useRef(null);

  const ready = useMemo(
    () => Object.entries(projects).filter(([, p]) => p.status === 'ready' || p.chunks > 0).map(([name, p]) => ({ name, ...p })),
    [projects],
  );
  const current = projects[project];

  useEffect(() => {
    fetch(`${apiBase}/api/remote/projects`)
      .then((r) => r.json())
      .then((d) => setProjects(d.projects || {}))
      .catch((e) => setError(`프로젝트 목록을 불러오지 못했습니다: ${e.message}`));
  }, [apiBase]);

  useEffect(() => {
    if (!project && ready.length) setProject(ready[0].name);
  }, [ready, project]);

  useEffect(() => {
    if (!project) return;
    localStorage.setItem('yang.codeqa.project', project);
    setMessages(loadChat(project));
  }, [project]);

  useEffect(() => {
    if (project && !busy) localStorage.setItem(storeKey(project), JSON.stringify(messages.slice(-40)));
  }, [messages, project, busy]);

  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }); }, [messages, phase]);

  const openFile = useCallback(async (path) => {
    setViewer({ path, loading: true });
    try {
      const r = await fetch(`${apiBase}/api/ask/file?project=${encodeURIComponent(project)}&path=${encodeURIComponent(path)}`);
      const d = await r.json();
      if (!r.ok) throw new Error(d.detail || r.status);
      setViewer({ path, content: d.content, full: d.full });
    } catch (e) {
      setViewer({ path, error: e.message });
    }
  }, [apiBase, project]);

  const patchLast = (fn) => setMessages((ms) => {
    const copy = ms.slice();
    copy[copy.length - 1] = fn(copy[copy.length - 1]);
    return copy;
  });

  const send = async (text) => {
    const question = (text ?? input).trim();
    if (!question || busy || !project) return;
    setError('');
    setInput('');
    const history = messages.filter((m) => m.content && !m.error).map(({ role, content }) => ({ role, content }));
    setMessages((ms) => [...ms, { role: 'user', content: question }, { role: 'assistant', content: '', sources: [], meta: {} }]);
    setBusy(true);
    setPhase('관련 코드 찾는 중…');
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const started = performance.now();
    try {
      const res = await fetch(`${apiBase}/api/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project, question, history }),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.detail || `요청 실패 (${res.status})`);
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let ev;
          try { ev = JSON.parse(line); } catch { continue; }
          if (ev.token) {
            setPhase('');
            patchLast((m) => ({ ...m, content: m.content + ev.token }));
          } else if (ev.sources) {
            patchLast((m) => ({ ...m, sources: ev.sources, meta: { ...m.meta, terms: ev.expanded_terms || [], query: ev.search_query } }));
            setPhase('답변 준비 중…');
          } else if (ev.phase === 'answer') {
            patchLast((m) => ({ ...m, meta: { ...m.meta, n_ctx: ev.n_ctx } }));
          } else if (ev.status?.phase === 'queue') {
            setPhase('엔진 대기 중 (다른 요청 처리 중)…');
          } else if (ev.status?.phase === 'prompt') {
            setPhase('프롬프트 읽는 중…');
          } else if (ev.status?.phase === 'think') {
            setPhase('생각 중…');
          } else if (ev.done) {
            if (ev.error) throw new Error(ev.error);
            patchLast((m) => ({ ...m, meta: { ...m.meta, prompt: ev.prompt_tokens, cached: ev.cached_tokens, out: ev.completion_tokens,
              secs: ((performance.now() - started) / 1000).toFixed(1) } }));
          }
        }
      }
    } catch (e) {
      if (e.name === 'AbortError') {
        patchLast((m) => ({ ...m, content: `${m.content}\n\n(중지됨)` }));
      } else {
        patchLast((m) => ({ ...m, error: true, content: m.content || `오류: ${e.message}` }));
        setError(e.message);
      }
    } finally {
      setBusy(false);
      setPhase('');
      abortRef.current = null;
    }
  };

  const onKey = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  return (
    <section className="pc-page qa-page">
      <div className="page-header">
        <div>
          <h2>코드 질문</h2>
          <p>색인된 프로젝트의 코드·구조와 Yang Coding 설정(하네스 규칙·컨텍스트 크기 등)에 대해 자유롭게 물어보세요. 파일은 고치지 않습니다.</p>
        </div>
      </div>

      <div className="pc-toolbar">
        <label className="field">
          <span>프로젝트</span>
          <select value={project} onChange={(e) => setProject(e.target.value)} disabled={busy}>
            {!ready.length && <option value="">색인된 프로젝트 없음</option>}
            {ready.map((p) => <option key={p.name} value={p.name}>{p.name} · {p.language || p.profile || ''}</option>)}
          </select>
        </label>
        {current && <small className="qa-info">파일 {fmt(current.files)} · 청크 {fmt(current.chunks)} · 색인 {String(current.indexed_at || current.requested_at || '').replace('T', ' ').slice(0, 16)}</small>}
        <button type="button" className="secondary" disabled={busy || !messages.length} onClick={() => setMessages([])}>새 대화</button>
      </div>

      {error && <div className="aw-error">{error}</div>}

      <div className="panel pc-conversation">
        <div className="pc-messages">
          {!messages.length && (
            <div className="pc-empty">
              <h3>무엇이든 물어보세요</h3>
              <p>관련 코드를 n-gram 색인에서 찾고, 아키텍처 분석·폴더 구조·하네스 명세를 함께 참고해 답합니다.</p>
              <div className="pc-starters">
                {STARTERS.map((s) => <button key={s} type="button" className="secondary" disabled={!project} onClick={() => send(s)}>{s}</button>)}
              </div>
            </div>
          )}
          {messages.map((m, i) => (
            <div key={i} className={`pc-message ${m.role}${m.error ? ' qa-failed' : ''}`}>
              <strong>{m.role === 'user' ? '나' : 'Yang Coding'}</strong>
              {m.role === 'user'
                ? <div className="pc-content">{m.content}</div>
                : <>
                    {m.content ? <Markdown text={m.content} onPath={openFile} /> : <div className="qa-phase">{busy && i === messages.length - 1 ? phase : ''}</div>}
                    {!!m.sources?.length && (
                      <details className="qa-sources">
                        <summary>참고한 코드 {m.sources.length}개{m.meta?.terms?.length ? ` · 검색어 확장: ${m.meta.terms.join(', ')}` : ''}</summary>
                        <div className="qa-chips">
                          {m.sources.map((s, k) => <button key={k} type="button" className="qa-path" onClick={() => openFile(s.source)} title={`점수 ${Number(s.score).toFixed(2)}`}>{s.source}</button>)}
                        </div>
                      </details>
                    )}
                    {m.meta?.prompt != null && (
                      <small className="qa-meta">
                        프롬프트 {fmt(m.meta.prompt)}토큰{m.meta.cached ? ` (캐시 ${fmt(m.meta.cached)})` : ''} / 창 {fmt(m.meta.n_ctx)} · 답 {fmt(m.meta.out)}토큰 · {m.meta.secs}초
                      </small>
                    )}
                  </>}
            </div>
          ))}
          <div ref={endRef} />
        </div>
        <div className="pc-composer">
          <textarea value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={onKey} disabled={!project}
            placeholder={project ? `${project} 에 대해 질문 (Enter 보내기 · Shift+Enter 줄바꿈)` : '먼저 IDE 에서 프로젝트를 색인하세요'} />
          <div className="pc-actions">
            <small>{busy ? phase || '답변 중…' : '대화는 이 브라우저에 프로젝트별로 저장됩니다'}</small>
            {busy
              ? <button type="button" className="secondary" onClick={() => abortRef.current?.abort()}>중지</button>
              : <button type="button" disabled={!input.trim() || !project} onClick={() => send()}>질문하기</button>}
          </div>
        </div>
      </div>

      {viewer && (
        <div className="qa-viewer-backdrop" onClick={() => setViewer(null)} role="presentation">
          <div className="qa-viewer" onClick={(e) => e.stopPropagation()} role="dialog" aria-label={viewer.path}>
            <div className="qa-viewer-head">
              <code>{viewer.path}</code>
              {viewer.full === false && <small>원문 없음 — 색인 조각을 이어 붙인 내용</small>}
              <button type="button" className="secondary aw-small" onClick={() => setViewer(null)}>닫기</button>
            </div>
            {viewer.loading && <p className="aw-empty">불러오는 중…</p>}
            {viewer.error && <div className="aw-error">{viewer.error}</div>}
            {viewer.content != null && (
              <pre className="qa-code qa-file">{viewer.content.split('\n').map((l, n) => <div key={n}><span className="qa-ln">{n + 1}</span>{l || ' '}</div>)}</pre>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
