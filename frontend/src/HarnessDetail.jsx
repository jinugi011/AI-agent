import { useEffect, useState } from 'react';

const KIND_LABELS = {
  checklist: '하네스 체크리스트',
  plan: '프로젝트 계획',
  agent_requirements: '서버 요구사항',
  server_job: '서버 하네스 실행',
  remote_task: '원격 IDE 실행',
};

const STATUS_LABELS = {
  completed: '완료',
  passed: '통과',
  in_progress: '진행 중',
  running: '실행 중',
  pending: '대기',
  queued: '대기',
  offered: '확인 대기',
  active: '활성',
  failed: '실패',
  error: '오류',
  cancelled: '취소',
  rejected: '거절',
};

const PREF_LABELS = {
  constraint: '제약 (필수)',
  style: '코딩 스타일',
  preference: '선호',
};

async function api(base, path, signal) {
  const res = await fetch(`${base}${path}`, { signal, headers: { 'Content-Type': 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || `요청 실패 (${res.status})`);
  return data;
}

function MiniDiff({ diff }) {
  if (!diff) return null;
  return (
    <pre className="lc-diff-code">
      {diff.split('\n').map((line, i) => {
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

export default function HarnessDetail({ apiBase, onOpenLangChain }) {
  const [project, setProject] = useState('');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [activeStage, setActiveStage] = useState(0);
  const [filter, setFilter] = useState('all');
  const [selectedId, setSelectedId] = useState('');
  const [dirTab, setDirTab] = useState('arch');

  async function load(targetProject = project, signal) {
    setLoading(true);
    setError('');
    try {
      const qs = targetProject ? `?project=${encodeURIComponent(targetProject)}` : '';
      const res = await api(apiBase, `/api/harness/overview${qs}`, signal);
      if (signal?.aborted) return;
      setData(res);
      if (!targetProject && res.selected_project) setProject(res.selected_project);
      if (res.harnesses?.length) {
        setSelectedId((cur) => (res.harnesses.some((h) => h.id === cur) ? cur : res.harnesses[0].id));
      } else {
        setSelectedId('');
      }
    } catch (e) {
      if (e.name !== 'AbortError') setError(e.message);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }

  useEffect(() => {
    const ctrl = new AbortController();
    load(project, ctrl.signal);
    return () => ctrl.abort();
  }, [apiBase, project]);

  const pipeline = data?.pipeline || [];
  const stage = pipeline[activeStage] || pipeline[0];
  const summary = data?.summary || {};
  const direction = data?.direction || {};
  const harnesses = (data?.harnesses || []).filter((h) => {
    if (filter === 'all') return true;
    if (filter === 'checklist') return h.kind === 'checklist' || h.kind === 'plan' || h.kind === 'agent_requirements';
    if (filter === 'remote') return h.kind === 'remote_task';
    if (filter === 'server') return h.kind === 'server_job';
    return true;
  });
  const selected = harnesses.find((h) => h.id === selectedId) || harnesses[0] || null;

  return (
    <div className="lc-page hd-page">
      <header className="page-header">
        <div>
          <p className="eyebrow">HARNESS VISUAL OVERVIEW</p>
          <h2>하네스 구현 구조 · 진행 현황 · 코딩 방향성</h2>
          <p className="lc-muted">하네스가 어떤 단계와 규칙으로 코딩·검증하는지 시각적으로 확인하고, 프로젝트별 요구사항 체크리스트와 현재 코딩 방향성을 한눈에 점검하세요.</p>
        </div>
        <div className="hd-header-actions">
          <select aria-label="프로젝트 선택" value={project} onChange={(e) => setProject(e.target.value)}>
            {(!data?.projects?.length) && <option value="">등록된 프로젝트 없음</option>}
            {(data?.projects || []).map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
          <button type="button" className="secondary" disabled={loading} onClick={() => load(project)}>
            {loading ? '불러오는 중…' : '새로고침'}
          </button>
          {onOpenLangChain && (
            <button type="button" onClick={onOpenLangChain}>새 하네스 실행 →</button>
          )}
        </div>
      </header>

      {error && <div className="lc-alert error" role="alert">{error}</div>}

      {/* 1. 요약 KPI 카드 */}
      <section className="hd-kpi-grid" aria-label="하네스 요약 지표">
        <article className="hd-kpi-card">
          <span>등록된 하네스 · 실행</span>
          <strong>{summary.total_harnesses ?? 0}<small>건</small></strong>
          <p>완료 {summary.completed_runs ?? 0} · 진행 {summary.active_runs ?? 0}</p>
        </article>
        <article className="hd-kpi-card">
          <span>요구사항 체크리스트 완료율</span>
          <strong>{summary.completion_rate ?? 0}<small>%</small></strong>
          <div className="hd-progress"><span style={{ width: `${summary.completion_rate ?? 0}%` }} /></div>
          <p>{summary.done_items ?? 0} / {summary.total_items ?? 0} 항목 완료</p>
        </article>
        <article className="hd-kpi-card">
          <span>프로젝트 아키텍처 기준</span>
          <strong>{summary.has_architecture ? '적용 중' : '분석 전'}</strong>
          <p>{data?.project_meta?.profile ? `${data.project_meta.profile} · ${data.project_meta.language || ''}` : '프로젝트를 연결·분석하세요'}</p>
        </article>
        <article className="hd-kpi-card">
          <span>적용 중인 제약 · 스타일</span>
          <strong>{summary.preference_count ?? 0}<small>개</small></strong>
          <p>일반 프롬프트 · 하네스 코딩에 공통 적용</p>
        </article>
      </section>

      {/* 2. 하네스 구현 아키텍처 파이프라인 (시각적 단계도) */}
      <section className="panel hd-pipeline-panel">
        <div className="panel-header">
          <h3>하네스 동작 아키텍처 (구현 요약)</h3>
          <span>각 단계를 클릭해 상세 동작과 구현 모듈을 확인하세요</span>
        </div>
        <ol className="hd-pipeline">
          {pipeline.map((p, idx) => (
            <li key={p.key}>
              <button
                type="button"
                className={`hd-stage-btn ${idx === activeStage ? 'active' : ''}`}
                onClick={() => setActiveStage(idx)}
              >
                <span className="lc-step-number">STEP {String(p.step).padStart(2, '0')}</span>
                <strong>{p.title}</strong>
                <small>{p.subtitle}</small>
              </button>
            </li>
          ))}
        </ol>
        {stage && (
          <div className="hd-stage-detail">
            <div>
              <h4>{String(stage.step).padStart(2, '0')}. {stage.title}</h4>
              <p>{stage.summary}</p>
            </div>
            <div className="hd-stage-meta">
              <div>
                <span>주요 산출물 · 도구</span>
                <div className="lc-chip-row">
                  {(stage.artifacts || []).map((a) => <span key={a} className="lc-pill">{a}</span>)}
                </div>
              </div>
              <div>
                <span>구현 위치</span>
                <code>{stage.module}</code>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* 3. 프로젝트 하네스 체크리스트 & 실행 상세 */}
      <section className="panel hd-harness-panel">
        <div className="panel-header">
          <h3>프로젝트 하네스 · 요구사항 진행 현황</h3>
          <div className="lc-tab-group">
            {[['all', '전체'], ['checklist', '체크리스트'], ['remote', '원격 IDE'], ['server', '서버 작업']].map(([k, label]) => (
              <button key={k} type="button" className={filter === k ? 'lc-tab active' : 'lc-tab'} onClick={() => setFilter(k)}>{label}</button>
            ))}
          </div>
        </div>

        {harnesses.length === 0 ? (
          <div className="hd-empty">
            <p>이 프로젝트에 기록된 하네스 체크리스트나 실행 이력이 아직 없습니다.</p>
            <small>IDE 채팅에서 <code>/harness docs/스펙.md</code> 를 실행하거나, LangChain 빌더에서 문서 기반 하네스를 실행하면 여기에 시각적으로 표시됩니다.</small>
          </div>
        ) : (
          <div className="hd-master-detail">
            <div className="hd-list" role="listbox" aria-label="하네스 목록">
              {harnesses.map((h) => (
                <button
                  key={h.id}
                  type="button"
                  role="option"
                  aria-selected={selected?.id === h.id}
                  className={`hd-list-item ${selected?.id === h.id ? 'active' : ''}`}
                  onClick={() => setSelectedId(h.id)}
                >
                  <div className="hd-item-top">
                    <span className="lc-pill">{KIND_LABELS[h.kind] || h.kind}</span>
                    <span className={`lc-pill ${['completed', 'passed'].includes(h.status) ? 'ok' : ['failed', 'error'].includes(h.status) ? 'err' : 'warn'}`}>
                      {STATUS_LABELS[h.status] || h.status}
                    </span>
                  </div>
                  <strong>{h.title}</strong>
                  <small className="hd-item-path">{h.path}</small>
                  {h.total > 0 && (
                    <div className="hd-item-bar">
                      <div className="hd-progress"><span style={{ width: `${h.percent}%` }} /></div>
                      <small>{h.done}/{h.total} ({h.percent}%)</small>
                    </div>
                  )}
                </button>
              ))}
            </div>

            {selected && (
              <div className="hd-detail">
                <div className="hd-detail-head">
                  <div>
                    <div className="hd-item-top">
                      <span className="lc-pill">{KIND_LABELS[selected.kind] || selected.kind}</span>
                      <span className={`lc-pill ${['completed', 'passed'].includes(selected.status) ? 'ok' : ['failed', 'error'].includes(selected.status) ? 'err' : 'warn'}`}>
                        {STATUS_LABELS[selected.status] || selected.status}
                      </span>
                      {selected.mode && <span className="lc-pill">모드: {selected.mode}</span>}
                    </div>
                    <h4>{selected.title}</h4>
                    <p className="lc-muted">{selected.path}{selected.source ? ` · 출처: ${selected.source}` : ''}</p>
                  </div>
                  {selected.total > 0 && (
                    <div className="hd-percent-badge">
                      <strong>{selected.percent}%</strong>
                      <small>{selected.done}/{selected.total}</small>
                    </div>
                  )}
                </div>

                {selected.total > 0 && (
                  <div className="hd-progress lg"><span style={{ width: `${selected.percent}%` }} /></div>
                )}

                <div className="hd-meta-pills">
                  {selected.test_command && <span className="lc-kpi">테스트 명령 <code>{selected.test_command}</code></span>}
                  {selected.branch && <span className="lc-kpi">브랜치 <code>{selected.branch}</code></span>}
                  {selected.commit && <span className="lc-kpi">커밋 <code>{selected.commit}</code></span>}
                  {typeof selected.iterations === 'number' && selected.iterations > 0 && <span className="lc-kpi">반복 <strong>{selected.iterations}회</strong></span>}
                  {selected.changed_count > 0 && <span className="lc-kpi">변경 파일 <strong>{selected.changed_count}개</strong></span>}
                </div>

                {selected.items?.length > 0 && (
                  <div className="hd-checklist">
                    <h5>요구사항 · 수용 기준 체크리스트 ({selected.done}/{selected.total})</h5>
                    <ul>
                      {selected.items.map((it, idx) => (
                        <li key={`${it.id}-${idx}`} className={it.done ? 'done' : 'pending'}>
                          <span className="hd-check-icon">{it.done ? '✓' : '○'}</span>
                          <div>
                            <div className="hd-check-title">
                              <span className="lc-pill">{it.id}</span>
                              <span>{it.text}</span>
                            </div>
                            {it.details?.length > 0 && (
                              <ul className="hd-subdetails">
                                {it.details.map((d, j) => <li key={j}>{d}</li>)}
                              </ul>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {selected.report?.changed_files?.length > 0 && (
                  <div className="hd-subblock">
                    <h5>원격 실행 변경 파일 ({selected.report.changed_files.length}개)</h5>
                    {selected.report.summary && <p className="lc-muted">{selected.report.summary}</p>}
                    {selected.report.changed_files.map((f, i) => (
                      <details key={i} className="lc-planned-card">
                        <summary>
                          <span>
                            <span className={`lc-action-tag action-${f.action}`}>{f.action}</span>{' '}
                            <code>{f.path}</code>
                          </span>
                          <span className="lc-file-stat">
                            <em className="lc-add">+{f.added}</em> <em className="lc-del">−{f.removed}</em>
                          </span>
                        </summary>
                        <MiniDiff diff={f.diff} />
                      </details>
                    ))}
                  </div>
                )}

                {selected.changed_files?.length > 0 && (
                  <div className="hd-subblock">
                    <h5>변경된 파일</h5>
                    <div className="lc-chip-row">
                      {selected.changed_files.map((f) => <span key={f} className="lc-chip">{f}</span>)}
                    </div>
                  </div>
                )}

                {selected.test_output && (
                  <details className="lc-report-block">
                    <summary>마지막 테스트 출력 ({selected.test_passed ? '통과' : '실패'})</summary>
                    <pre className="lc-compare-pre">{selected.test_output}</pre>
                  </details>
                )}

                {selected.raw && (
                  <details className="lc-report-block">
                    <summary>하네스 원문 보기</summary>
                    <pre className="lc-compare-pre">{selected.raw}</pre>
                  </details>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {/* 4. 현재 프로젝트 코딩 방향성 */}
      <section className="panel hd-direction-panel">
        <div className="panel-header">
          <h3>현재 코딩 방향성 · 적용 규칙 ({data?.selected_project || '미선택'})</h3>
          <div className="lc-tab-group">
            <button type="button" className={dirTab === 'arch' ? 'lc-tab active' : 'lc-tab'} onClick={() => setDirTab('arch')}>아키텍처 · 코딩 규칙</button>
            <button type="button" className={dirTab === 'rules' ? 'lc-tab active' : 'lc-tab'} onClick={() => setDirTab('rules')}>제약 · 스타일 · 코딩 방법</button>
            <button type="button" className={dirTab === 'worklog' ? 'lc-tab active' : 'lc-tab'} onClick={() => setDirTab('worklog')}>최근 작업 방향 ({(direction.worklog || []).length})</button>
          </div>
        </div>

        {dirTab === 'arch' && (
          direction.architecture
            ? <pre className="hd-arch-pre">{direction.architecture}</pre>
            : <p className="lc-muted">아직 분석된 아키텍처 문서가 없습니다. IDE에서 <code>/arch 분석</code>을 실행하거나 원격 색인을 완료하면 표시됩니다.</p>
        )}

        {dirTab === 'rules' && (
          <div className="hd-rules-grid">
            <div>
              <h4>적용 중인 제약 · 스타일 · 선호 ({(direction.preferences || []).length}개)</h4>
              {(direction.preferences || []).length === 0 ? (
                <p className="lc-muted">등록된 규칙이 없습니다.</p>
              ) : (
                <ul className="hd-pref-list">
                  {direction.preferences.map((p) => (
                    <li key={p.id}>
                      <span className={`lc-pill ${p.kind === 'constraint' ? 'err' : p.kind === 'style' ? 'ok' : ''}`}>
                        {PREF_LABELS[p.kind] || p.kind}
                      </span>
                      <span className="lc-pill">{p.scope}{p.scope_value ? `:${p.scope_value}` : ''}</span>
                      <span>{p.text}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div>
              <h4>자동 추출 코딩 방법</h4>
              {direction.methods
                ? <pre className="hd-arch-pre">{direction.methods}</pre>
                : <p className="lc-muted">프로젝트 색인 후 자동 추출됩니다.</p>}
            </div>
          </div>
        )}

        {dirTab === 'worklog' && (
          (direction.worklog || []).length === 0 ? (
            <p className="lc-muted">최근 기록된 작업 이력이 없습니다.</p>
          ) : (
            <ol className="hd-worklog-list">
              {[...direction.worklog].reverse().map((w, i) => (
                <li key={i}>
                  <div className="hd-worklog-head">
                    <strong>{w.request}</strong>
                    <small>{w.t}</small>
                  </div>
                  <p>{w.summary}</p>
                  {w.files?.length > 0 && (
                    <div className="lc-chip-row">
                      {w.files.map((f) => <span key={f} className="lc-chip">{f}</span>)}
                    </div>
                  )}
                </li>
              ))}
            </ol>
          )
        )}
      </section>
    </div>
  );
}
