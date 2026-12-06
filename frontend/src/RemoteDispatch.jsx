import { useEffect, useState } from 'react';

async function api(base, path, options = {}) {
  const response = await fetch(`${base}/api/remote/work${path}`, { ...options, headers: { 'Content-Type': 'application/json' } });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(typeof data.detail === 'string' ? data.detail : `요청 실패 (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return data;
}

// 프로젝트 이름 비교용 (서버의 원격 프로젝트 키와 같은 규칙: 소문자 · 영숫자/_/- 외는 -)
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');

const ACTION_LABEL = {
  created: '생성',
  modified: '수정',
  deleted: '삭제',
  moved: '이동',
};

const DOC_STATUS_LABEL = {
  loaded_local: '로컬에서 읽음',
  server_remote_url: '원격 URL 반영',
  not_found: '경로 없음',
  skipped: '건너뜀',
};

function DiffView({ diff }) {
  if (!diff) return <p className="lc-muted">표시할 변경 내역이 없습니다.</p>;
  const lines = diff.split('\n');
  return (
    <pre className="lc-diff-code">
      {lines.map((line, i) => {
        const cls = line.startsWith('+++') || line.startsWith('---')
          ? 'lc-diff-meta'
          : line.startsWith('@@')
            ? 'lc-diff-hunk'
            : line.startsWith('+')
              ? 'lc-diff-add'
              : line.startsWith('-')
                ? 'lc-diff-del'
                : 'lc-diff-ctx';
        return <span key={i} className={`lc-diff-line ${cls}`}>{line || ' '}</span>;
      })}
    </pre>
  );
}

function CodeContentView({ content }) {
  const [copied, setCopied] = useState(false);
  if (!content) return <p className="lc-muted">표시할 파일 내용이 없습니다.</p>;
  const lines = content.split('\n');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* ignore */ }
  };
  return (
    <div className="lc-code-wrap">
      <div className="lc-code-toolbar">
        <span>{lines.length}줄 · {content.length.toLocaleString()}자</span>
        <button type="button" className="secondary lc-mini-btn" onClick={copy}>{copied ? '복사됨 ✓' : '코드 복사'}</button>
      </div>
      <pre className="lc-code-body">
        {lines.map((line, i) => (
          <span key={i} className="lc-code-line">
            <span className="lc-line-no">{i + 1}</span>
            <span className="lc-line-text">{line || ' '}</span>
          </span>
        ))}
      </pre>
    </div>
  );
}

function ExecutionReportView({ report }) {
  const files = report?.changed_files || [];
  const tests = report?.test_results || [];
  const logs = report?.tool_logs || [];
  const docs = report?.docs_used || [];
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [viewMode, setViewMode] = useState('diff');

  const safeIdx = files.length ? Math.min(selectedIdx, files.length - 1) : 0;
  const activeFile = files[safeIdx];
  const totalAdded = files.reduce((n, f) => n + (f.added || 0), 0);
  const totalRemoved = files.reduce((n, f) => n + (f.removed || 0), 0);
  const status = report.verification_status;
  const verification = { passed: '검증 통과', failed: '검증 실패', not_run: '검증 미실행' }[status] || '검증 상태 미기록';

  return (
    <div className="lc-exec-report">
      <div className="lc-report-header">
        <h5>원격 실행 상세 결과</h5>
        <div className="lc-report-kpis">
          <span className="lc-kpi">결과 <strong>{report.outcome || '완료'}</strong></span>
          <span className="lc-kpi">단계 <strong>{report.steps ?? 0}</strong></span>
          <span className="lc-kpi">소요 <strong>{Number(report.duration_sec || 0).toFixed(1)}s</strong></span>
          <span className="lc-kpi">변경 파일 <strong>{files.length}개</strong></span>
          <span className="lc-kpi lc-kpi-diff"><em className="lc-add">+{totalAdded}</em> / <em className="lc-del">−{totalRemoved}</em></span>
          <span className={`lc-kpi ${status === 'passed' ? 'ok' : status === 'failed' ? 'fail' : ''}`}>
            <strong>{verification}</strong>
          </span>
        </div>
      </div>

      {report.summary && (
        <div className="lc-report-summary">
          <h6>작업 요약</h6>
          <pre>{report.summary}</pre>
        </div>
      )}

      {files.length > 0 ? (
        <div className="lc-changed-files">
          <div className="lc-section-bar">
            <h6>변경된 파일 · 코딩 내용 ({files.length}개)</h6>
            <div className="lc-tab-group" role="tablist">
              <button type="button" role="tab" aria-selected={viewMode === 'diff'} className={viewMode === 'diff' ? 'lc-tab active' : 'lc-tab'} onClick={() => setViewMode('diff')}>변경점 (Diff)</button>
              <button type="button" role="tab" aria-selected={viewMode === 'code'} className={viewMode === 'code' ? 'lc-tab active' : 'lc-tab'} onClick={() => setViewMode('code')}>코딩된 전체 내용</button>
            </div>
          </div>

          <div className="lc-file-tabs">
            {files.map((f, idx) => (
              <button
                key={`${f.path}-${idx}`}
                type="button"
                className={`lc-file-pill ${idx === safeIdx ? 'active' : ''}`}
                onClick={() => setSelectedIdx(idx)}
              >
                <span className={`lc-action-tag action-${f.action}`}>{ACTION_LABEL[f.action] || f.action}</span>
                <span className="lc-file-path">{f.path}</span>
                <span className="lc-file-stat">
                  <em className="lc-add">+{f.added || 0}</em> <em className="lc-del">−{f.removed || 0}</em>
                </span>
              </button>
            ))}
          </div>

          {activeFile && (
            <div className="lc-file-viewer">
              <div className="lc-file-viewer-head">
                <div>
                  <span className={`lc-action-tag action-${activeFile.action}`}>{ACTION_LABEL[activeFile.action] || activeFile.action}</span>
                  <code>{activeFile.path}</code>
                </div>
                <span className="lc-file-stat">
                  <em className="lc-add">+{activeFile.added || 0}줄</em> · <em className="lc-del">−{activeFile.removed || 0}줄</em>
                </span>
              </div>
              {viewMode === 'diff'
                ? <DiffView diff={activeFile.diff} />
                : <CodeContentView content={activeFile.content} />}
            </div>
          )}
        </div>
      ) : (
        <p className="lc-muted">이번 실행에서 변경된 파일이 기록되지 않았습니다.</p>
      )}

      {tests.length > 0 && (
        <details className="lc-report-block" open>
          <summary>검사 실행 이력 ({tests.length}건)</summary>
          <div className="lc-test-list">
            {tests.map((t, i) => (
              <details key={i} className={`lc-test-item ${t.passed ? 'passed' : 'failed'}`}>
                <summary>
                  <span className={`lc-pill ${t.passed ? 'ok' : 'err'}`}>{t.passed ? '통과' : '실패'}</span>
                  {t.kind && <span>{{ test: '테스트', build: '빌드', smoke: '동작 확인', static: '정적 검사' }[t.kind]}</span>}
                  <code>{t.command}</code>
                </summary>
                {t.output && <pre>{t.output}</pre>}
              </details>
            ))}
          </div>
        </details>
      )}

      {docs.length > 0 && (
        <details className="lc-report-block">
          <summary>원격 PC에서 참고한 문서 ({docs.length}개)</summary>
          <ul className="lc-doc-used-list">
            {docs.map((d, i) => (
              <li key={i}>
                <span className={`lc-pill ${d.status === 'loaded_local' || d.status === 'server_remote_url' ? 'ok' : 'warn'}`}>
                  {DOC_STATUS_LABEL[d.status] || d.status}
                </span>
                <code>{d.source}</code>
                {d.chars ? <small>{d.chars.toLocaleString()}자</small> : d.note ? <small>{d.note}</small> : null}
              </li>
            ))}
          </ul>
        </details>
      )}

      {logs.length > 0 && (
        <details className="lc-report-block">
          <summary>도구 실행 이력 ({logs.length}단계)</summary>
          <ol className="lc-tool-log-list">
            {logs.map((line, i) => <li key={i}><code>{line}</code></li>)}
          </ol>
        </details>
      )}
    </div>
  );
}

export default function RemoteDispatch({
  apiBase,
  task,
  mode,
  runId,
  onStatusChange,
  requiredCapabilities = [],
  preferProject = '',
  docRefs = [],
  sourceRunId = '',
}) {
  const storageKey = `yang.remote.delivery.${runId}`;
  const [agents, setAgents] = useState([]);
  const [target, setTarget] = useState('');
  const [delivery, setDelivery] = useState(() => {
    try { const id = localStorage.getItem(storageKey); return id ? { id, status: 'pending', detail: '이전 원격 작업 상태 확인 중' } : null; } catch { return null; }
  });
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [previousStopped, setPreviousStopped] = useState(false);
  const active = sending || delivery && ['pending', 'offered', 'running', 'cancel_requested'].includes(delivery.status);
  const recoverable = delivery && ['disconnected', 'cancelled', 'failed'].includes(delivery.status);
  const supports = selectedAgent => !!selectedAgent && requiredCapabilities.every((capability) => selectedAgent.capabilities?.includes(capability));
  const compatible = selectedAgent => supports(selectedAgent) && (!recoverable || selectedAgent.project === delivery.project && selectedAgent.workspace === delivery.workspace);
  const selected = agents.find((a) => a.id === target);

  useEffect(() => { onStatusChange?.(delivery?.status || 'draft'); }, [delivery?.status, onStatusChange]);

  useEffect(() => { setPreviousStopped(false); }, [delivery?.id, delivery?.attempt, delivery?.status]);

  useEffect(() => {
    let stopped = false;
    let timer;
    const controller = new AbortController();
    async function refresh() {
      try {
        const data = await api(apiBase, '/agents', { signal: controller.signal });
        if (!stopped) {
          // 대상 프로젝트를 연 IDE 를 위로 · 연결된 것이 하나면 자동 선택
          const want = slug(preferProject);
          const list = want ? [...data.agents].sort((a, b) => (slug(b.project) === want) - (slug(a.project) === want) || b.online - a.online) : data.agents;
          setAgents(list);
          if (want) {
            const match = list.filter((a) => slug(a.project) === want && a.online && a.protocol_version === 2);
            if (match.length) setTarget((cur) => cur || match[0].id);
          }
        }
      } catch (e) { if (!stopped) setError(e.message); }
      if (!stopped) timer = setTimeout(refresh, 10000);
    }
    refresh();
    return () => { stopped = true; clearTimeout(timer); controller.abort(); };
  }, [apiBase, preferProject]);

  useEffect(() => {
    if (!delivery || !['pending', 'offered', 'running', 'cancel_requested', 'disconnected'].includes(delivery.status)) return undefined;
    let stopped = false;
    let timer;
    const controller = new AbortController();
    async function poll() {
      try {
        const data = await api(apiBase, `/tasks/${delivery.id}`, { signal: controller.signal });
        if (stopped) return;
        setDelivery(data);
        setTarget((cur) => cur || data.agent_id);
        if (!['pending', 'offered', 'running', 'cancel_requested', 'disconnected'].includes(data.status)) return;
      } catch (e) {
        if (stopped) return;
        setError(e.message);
        if (e.status === 404) { setDelivery({ ...delivery, status: 'missing', detail: e.message }); return; }
      }
      if (!stopped) timer = setTimeout(poll, 2000);
    }
    poll();
    return () => { stopped = true; clearTimeout(timer); controller.abort(); };
  }, [apiBase, delivery?.id, delivery?.status]);

  async function submit() {
    setSending(true); setError('');
    try {
      const data = await api(apiBase, '/tasks', {
        method: 'POST',
        body: JSON.stringify({
          agent_id: target,
          task,
          mode,
          doc_refs: docRefs,
          source_run_id: sourceRunId,
          required_capabilities: requiredCapabilities,
        }),
      });
      setDelivery(data);
      try { localStorage.setItem(storageKey, data.id); } catch { /* ignore */ }
    } catch (e) { setError(e.message); }
    finally { setSending(false); }
  }

  async function control(action) {
    if (!delivery || sending || typeof delivery.attempt !== 'number') return;
    setSending(true); setError('');
    try {
      const payload = { attempt: delivery.attempt, previous_execution_stopped: previousStopped, ...(action === 'resume' ? { agent_id: target } : {}) };
      setDelivery(await api(apiBase, `/tasks/${delivery.id}/${action}`, { method: 'POST', body: JSON.stringify(payload) }));
    } catch (e) { setError(e.message); }
    finally { setSending(false); }
  }

  const submitLabel = active
    ? '원격 작업 진행 중…'
    : mode === 'change'
      ? '원격 IDE에 수정사항 전달 →'
      : mode === 'harness'
        ? '원격 IDE에 하네스 전달 →'
        : '원격 IDE에 기능 구현 전달 →';

  return <section className="lc-remote">
    <h4>원격 PC에서 이어서 실행</h4>
    <p className="lc-muted">원격 IDE의 Yang Coding이 작업을 수신합니다. 그 PC에서 내용을 확인하면 코드 수정과 테스트를 수행하고, 바뀐 Diff와 코딩 내용을 이곳에 상세히 보고합니다.</p>
    <label className="field"><span>작업할 PC · 열린 프로젝트</span><select disabled={!!active} value={target} onChange={(e) => setTarget(e.target.value)}><option value="">원격 IDE 선택</option>{agents.map((a) => <option key={a.id} value={a.id} disabled={!a.online || a.protocol_version !== 2 || !compatible(a)}>{a.label} · {a.project}{!a.online ? ' (연결 끊김)' : a.protocol_version !== 2 || !supports(a) ? ' (플러그인 업데이트 필요)' : !compatible(a) ? ' (다른 프로젝트·폴더)' : ''}</option>)}</select></label>
    {selected && <p className="lc-muted lc-workspace">대상 폴더: {selected.workspace}</p>}
    {docRefs.length > 0 && <p className="lc-muted lc-workspace">함께 전달할 참고 문서 ({docRefs.length}개): {docRefs.join(', ')}</p>}
    {preferProject && !agents.some((a) => slug(a.project) === slug(preferProject) && a.online) && <p className="lc-alert">'{preferProject}' 프로젝트를 연 IDE 가 지금 연결돼 있지 않습니다. 그 PC 에서 VS Code·IntelliJ·Android Studio 로 프로젝트 폴더를 열고 Yang Coding 채팅을 열면 10초 안에 목록에 나타납니다.</p>}
    {selected && preferProject && slug(selected.project) !== slug(preferProject) && <p className="lc-alert">선택한 IDE 는 '{selected.project}' 를 열고 있습니다 (대상: {preferProject}). 맞는지 확인하세요.</p>}
    {!agents.some((a) => a.online) && <p className="lc-muted">원격 PC에서 최신 VS Code·IntelliJ·Android Studio 플러그인을 설치하고, 원격 모드로 프로젝트와 Yang Coding을 열어주세요. 목록은 10초마다 갱신됩니다.</p>}
    {!recoverable && <button type="button" disabled={!!active || !selected?.online || selected?.protocol_version !== 2 || !compatible(selected) || !task.trim() || delivery?.status === 'missing' && !previousStopped} onClick={submit}>{submitLabel}</button>}
    {error && <p role="alert" className="lc-alert error">{error}</p>}
    {delivery && <div className="lc-alert" role="status">
      <strong>{{ pending: '수신 대기', offered: 'IDE에서 확인 대기', running: '원격 에이전트 실행 중', completed: '원격 실행 완료', failed: '실행 실패', rejected: '작업 거절됨', disconnected: '작업 연결 끊김', cancel_requested: 'IDE 중단 확인 대기', cancelled: '작업 취소됨', missing: '작업 기록 없음' }[delivery.status]}</strong>
      <p>{delivery.detail}</p>
      <small>마지막 작업 응답: {delivery.last_response_at ? new Date(delivery.last_response_at * 1000).toLocaleString('ko-KR') : '아직 없음'}</small>
    </div>}
    {delivery?.report && <ExecutionReportView report={delivery.report} />}
    {delivery && ['pending', 'offered', 'running', 'disconnected'].includes(delivery.status) && <button type="button" className="secondary" disabled={sending || typeof delivery.attempt !== 'number'} onClick={() => control('cancel')}>{previousStopped ? '중단 확인 후 취소 확정' : '작업 취소 요청'}</button>}
    {(recoverable || delivery?.status === 'missing') && <div>
      <p className="lc-muted">자동으로 다시 실행하지 않습니다. 이전 IDE 작업과 하위 명령이 중단됐는지 확인하세요. 같은 프로젝트·폴더의 IDE를 선택해 기존 변경과 체크리스트를 확인하며 이어서 진행합니다.</p>
      <label className="lc-toggle"><input type="checkbox" checked={previousStopped} onChange={(e) => setPreviousStopped(e.target.checked)} /><span>이전 실행과 하위 명령이 중단된 것을 확인했습니다.</span></label>
      {recoverable && <button type="button" disabled={sending || !previousStopped || !selected?.online || selected?.protocol_version !== 2 || !compatible(selected)} onClick={() => control('resume')}>확인한 IDE에서 명시적으로 재개</button>}
    </div>}
  </section>;
}
