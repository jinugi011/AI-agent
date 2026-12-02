import { useEffect, useRef, useState } from 'react';
import RemoteDispatch from './RemoteDispatch';

const DRAFT_KEY = 'yang.langchain.draft.v2';
const RUN_KEY = 'yang.langchain.run.v1';
const DEFAULTS = {
  goal: '',
  project: '',
  retrieval: true,
  review: true,
  top_k: 5,
  max_tokens: 3072,
  temperature: 0.2,
  system_prompt: '',
  mode: 'change',
  acceptance_criteria: '',
  doc_paths_text: '',
};

const MODE_INFO = {
  change: {
    label: '기존 코드 수정 (수정사항)',
    desc: '원격 프로젝트의 기존 코드를 검색해 수정 대상과 영향 범위를 분석하고, 최소 변경 계획으로 원격 IDE에서 수정·검증합니다.',
    goalLabel: '수정할 내용 (수정사항)',
    goalPlaceholder: '예: 주문 취소 API에서 배송 중 상태이면 취소를 막고 409 오류를 반환하도록 수정해줘. 관련 프론트 버튼 안내 문구도 함께 반영해줘.',
  },
  implementation: {
    label: '추가 기능 구현',
    desc: '기존 아키텍처와 코딩 규칙을 참고해 새 기능 명세를 만들고, 원격 IDE에서 파일 생성·수정·테스트를 수행합니다.',
    goalLabel: '추가할 기능 요구사항',
    goalPlaceholder: '예: 관리자가 쿠폰을 발급·비활성화하고, 결제 화면에서 쿠폰을 적용해 할인 금액을 계산하는 기능을 추가해줘.',
  },
  harness: {
    label: '하네스 · 문서 기반 테스트 우선 구현',
    desc: '원격 URL이나 로컬 경로의 요구사항 문서를 참고해 체크리스트와 수용 기준(Given/When/Then)을 만들고, 테스트 우선으로 코딩합니다.',
    goalLabel: '하네스 목표 (참고 문서 기반)',
    goalPlaceholder: '예: 첨부한 요구사항 문서의 2장~3장 기능을 테스트 우선으로 구현하고 기존 테스트가 모두 통과하도록 검증해줘.',
  },
};

const TEMPLATES = [
  {
    title: '기존 코드 수정 (수정사항)',
    tag: 'MODIFY',
    mode: 'change',
    retrieval: true,
    goal: '기존 주문 취소 로직을 수정해 배송 중이거나 완료된 주문은 취소할 수 없도록 막고, 취소 시 재고 복구가 중복 실행되지 않게 고쳐 주세요.',
    acceptance: '1. 배송 중/완료 주문 취소 시 오류 반환\n2. 동일 주문 중복 취소 시 재고 1회만 복구\n3. 기존 주문 테스트 모두 통과',
  },
  {
    title: '추가 기능 구현',
    tag: 'FEATURE',
    mode: 'implementation',
    retrieval: true,
    goal: '관리자가 상품을 등록·수정·삭제하고 사용자는 키워드·카테고리로 상품을 검색할 수 있는 기능을 기존 프로젝트 구조에 맞춰 추가해 주세요.',
    acceptance: '1. 입력값 검증 및 권한 검사 포함\n2. 기존 API 응답 형식 유지\n3. 핵심 서비스/API 단위 테스트 포함',
  },
  {
    title: '문서 기반 하네스 구현',
    tag: 'HARNESS',
    mode: 'harness',
    retrieval: true,
    goal: '참고 문서(원격 URL 또는 로컬 경로)의 요구사항을 R1, R2… 체크리스트로 나누고, 각 항목의 테스트를 먼저 작성한 뒤 구현해 주세요.',
    acceptance: '1. 참고 문서의 모든 필수 항목 누락 없이 반영\n2. 항목별 실패 테스트 확인 후 구현하여 통과\n3. 경계/예외 케이스 테스트 포함',
  },
];

const DOC_KIND_LABEL = {
  remote_url: '원격 URL',
  project_local: '프로젝트 로컬',
  project_index: '프로젝트 색인',
  host_local: '서버 로컬',
  remote_ide_path: '원격 IDE 로컬',
  uploaded: '첨부 파일',
};

const DOC_STATUS_LABEL = {
  loaded: '불러옴',
  deferred_to_ide: '원격 IDE에서 읽음',
  error: '오류',
};

function parseDocPaths(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line, idx, arr) => line && arr.indexOf(line) === idx)
    .slice(0, 20);
}

function loadDraft() {
  try {
    const saved = JSON.parse(localStorage.getItem(DRAFT_KEY) || '{}');
    return { ...DEFAULTS, ...Object.fromEntries(Object.keys(DEFAULTS).filter((k) => typeof saved?.[k] === typeof DEFAULTS[k]).map((k) => [k, saved[k]])) };
  } catch { return DEFAULTS; }
}

async function api(base, path, options = {}) {
  const res = await fetch(`${base}${path}`, { ...options, headers: { 'Content-Type': 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : `요청을 처리하지 못했습니다 (${res.status}). 입력값을 확인하세요.`);
  return data;
}

function download(name, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function PlannedFileCard({ item }) {
  const [copiedIdx, setCopiedIdx] = useState(-1);
  const copy = async (code, idx) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedIdx(idx);
      setTimeout(() => setCopiedIdx(-1), 1500);
    } catch { /* ignore */ }
  };
  return (
    <details className="lc-planned-card" open>
      <summary>
        <code>{item.path}</code>
        {item.code_blocks?.length > 0 && <small>코드 예시 {item.code_blocks.length}개</small>}
      </summary>
      {item.summary && <pre className="lc-planned-summary">{item.summary}</pre>}
      {(item.code_blocks || []).map((cb, idx) => (
        <div key={idx} className="lc-code-wrap">
          <div className="lc-code-toolbar">
            <span>{cb.lang || 'code'}</span>
            <button type="button" className="secondary lc-mini-btn" onClick={() => copy(cb.code, idx)}>
              {copiedIdx === idx ? '복사됨 ✓' : '복사'}
            </button>
          </div>
          <pre className="lc-planned-code">{cb.code}</pre>
        </div>
      ))}
    </details>
  );
}

export default function LangChainBuilder({ apiBase, onImplement }) {
  const [form, setForm] = useState(loadDraft);
  const [docFiles, setDocFiles] = useState([]);
  const [projectDocs, setProjectDocs] = useState([]);
  const [service, setService] = useState(null);
  const [runId, setRunId] = useState(() => { try { return localStorage.getItem(RUN_KEY) || ''; } catch { return ''; } });
  const [job, setJob] = useState(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [output, setOutput] = useState('');
  const [checking, setChecking] = useState(false);
  const [resultTab, setResultTab] = useState('spec');
  const [directMode, setDirectMode] = useState(false);
  const sequence = useRef(0);
  const busy = starting || !!runId && (!job || ['queued', 'running'].includes(job.status));

  const change = (key, value) => setForm((f) => {
    const next = { ...f, [key]: value };
    if (key === 'mode' && value === 'change') next.retrieval = true;
    return next;
  });

  async function refresh(signal) {
    setChecking(true);
    try {
      const data = await api(apiBase, '/api/langchain/status', { signal });
      setService(data);
      setForm((f) => ({ ...f, system_prompt: f.system_prompt || data.default_system_prompt }));
      setError('');
    } catch (e) { if (e.name !== 'AbortError') setError(e.message); }
    finally { if (!signal?.aborted) setChecking(false); }
  }

  useEffect(() => {
    const controller = new AbortController();
    refresh(controller.signal);
    return () => controller.abort();
  }, [apiBase]);

  useEffect(() => {
    if (!form.project) { setProjectDocs([]); return undefined; }
    const controller = new AbortController();
    api(apiBase, `/api/langchain/docs?project=${encodeURIComponent(form.project)}`, { signal: controller.signal })
      .then((d) => setProjectDocs(d.docs || []))
      .catch(() => setProjectDocs([]));
    return () => controller.abort();
  }, [apiBase, form.project]);

  useEffect(() => { try { localStorage.setItem(DRAFT_KEY, JSON.stringify(form)); } catch { /* storage unavailable */ } }, [form]);

  useEffect(() => {
    if (!runId) return undefined;
    let stopped = false;
    let timer;
    const controller = new AbortController();
    async function poll() {
      try {
        const next = await api(apiBase, `/api/langchain/runs/${encodeURIComponent(runId)}`, { signal: controller.signal });
        if (stopped) return;
        setJob(next);
        if (next.status === 'done') { setOutput(next.result.output); return; }
        if (next.status === 'error') { setError(next.error); return; }
      } catch (e) {
        if (stopped) return;
        setError(e.message);
        if (e.message.includes('실행 기록이 없습니다')) { setRunId(''); try { localStorage.removeItem(RUN_KEY); } catch { /* ignore */ } return; }
      }
      if (!stopped) timer = setTimeout(poll, 1500);
    }
    poll();
    return () => { stopped = true; clearTimeout(timer); controller.abort(); };
  }, [apiBase, runId]);

  function addDocPath(docPath) {
    const existing = parseDocPaths(form.doc_paths_text);
    if (existing.includes(docPath)) return;
    change('doc_paths_text', [...existing, docPath].join('\n'));
  }

  async function onPickDocFiles(e) {
    const picked = Array.from(e.target.files || []);
    if (!picked.length) return;
    const added = [];
    for (const file of picked.slice(0, 10 - docFiles.length)) {
      if (file.size > 512 * 1024) {
        setError(`문서 파일이 너무 큽니다 (${file.name}, 최대 512KB). 로컬 경로 입력을 사용하세요.`);
        continue;
      }
      const content = await file.text();
      added.push({ name: file.name, content: content.slice(0, 40000) });
    }
    if (added.length) {
      setDocFiles((prev) => {
        const map = new Map(prev.map((x) => [x.name, x]));
        for (const item of added) map.set(item.name, item);
        return Array.from(map.values()).slice(0, 10);
      });
      setNotice(`참고 문서 ${added.length}개를 첨부했습니다.`);
    }
    e.target.value = '';
  }

  async function start(e) {
    e.preventDefault();
    if (busy) return;
    const request = ++sequence.current;
    setStarting(true); setError(''); setNotice('');
    const doc_paths = parseDocPaths(form.doc_paths_text);
    const payload = {
      goal: form.goal,
      system_prompt: form.system_prompt,
      project: form.project,
      retrieval: form.mode === 'change' ? true : form.retrieval,
      review: form.review,
      top_k: form.top_k,
      max_tokens: form.max_tokens,
      temperature: form.temperature,
      mode: form.mode,
      acceptance_criteria: form.acceptance_criteria,
      doc_paths,
      doc_files: docFiles,
    };
    try {
      const data = await api(apiBase, '/api/langchain/runs', { method: 'POST', body: JSON.stringify(payload) });
      if (request !== sequence.current) return;
      setJob({ status: 'queued', events: [], config: { ...payload, doc_files: docFiles.map((d) => ({ name: d.name, chars: d.content.length })) } });
      setOutput(''); setRunId(data.id); setResultTab('spec');
      try { localStorage.setItem(RUN_KEY, data.id); } catch { /* ignore */ }
    } catch (err) { setError(err.message); }
    finally { setStarting(false); }
  }

  const parsedDocPaths = parseDocPaths(form.doc_paths_text);
  const hasDocs = parsedDocPaths.length > 0 || docFiles.length > 0;
  const modeMeta = MODE_INFO[form.mode] || MODE_INFO.change;

  const stages = [
    { key: 'input', label: '요구사항', detail: modeMeta.label },
    ...(hasDocs ? [{ key: 'docs', label: '참고 문서', detail: `원격·로컬 문서 ${parsedDocPaths.length + docFiles.length}개` }] : []),
    { key: 'context', label: (form.retrieval || form.mode === 'change') ? '코드 검색' : '입력 준비', detail: (form.retrieval || form.mode === 'change') ? `프로젝트 코드 참고` : '요구사항 바로 전달' },
    ...(form.mode === 'change' ? [{ key: 'impact', label: '대상·영향 분석', detail: '수정 위치·사용처 추적' }] : []),
    { key: 'generate', label: '로컬 모델', detail: form.mode === 'change' ? '변경 계획 작성' : '구현 명세 생성' },
    ...(form.review ? [{ key: 'review', label: '결과 검토', detail: '누락·영향·테스트 보완' }] : []),
    { key: 'output', label: '원격 실행 · Diff', detail: '바뀐점·코드 상세 확인' },
  ];

  const events = job?.events || [];
  const statusText = busy ? (job?.status === 'queued' || starting ? '실행 대기 중' : events.at(-1)?.label || '실행 중') : job?.status === 'done' ? '명세 완료' : job?.status === 'error' ? '실행 실패' : '실행 준비';
  const result = job?.result;
  const impactEntries = Object.entries(result?.impact || {});
  const targets = result?.targets || [];
  const plannedFiles = result?.planned_files || [];
  const loadedDocs = result?.docs || [];
  const resultDocRefs = result?.doc_refs || [];

  const directTaskText = [
    `[${modeMeta.label}]`,
    `요구사항:\n${form.goal}`,
    form.acceptance_criteria.trim() ? `완료 조건:\n${form.acceptance_criteria.trim()}` : '',
    ...docFiles.map((d) => `--- 첨부 참고 문서: ${d.name} ---\n${d.content.slice(0, 10000)}`),
  ].filter(Boolean).join('\n\n');

  const dispatchTaskText = job?.result
    ? [
      `요구사항:\n${job.config.goal}`,
      job.config.acceptance_criteria ? `완료 조건:\n${job.config.acceptance_criteria}` : '',
      output,
    ].filter(Boolean).join('\n\n')
    : '';

  const needsProject = form.retrieval || form.mode === 'change';

  return (
    <div className="lc-page">
      <header className="page-header">
        <div>
          <p className="eyebrow">REMOTE LANGCHAIN WORKSPACE</p>
          <h2>원격 요구사항 · 문서 하네스 · 상세 코딩 결과</h2>
          <p className="lc-muted">원격에서 수정사항·추가기능·문서 기반 하네스를 실행하고, 원격 PC에서 실제로 바뀐 Diff와 코딩 내용을 상세히 확인하세요.</p>
        </div>
        <span className={`lc-badge ${service?.available ? 'ready' : ''}`}>{service ? service.available ? 'LangChain 연결됨' : 'LangChain 설치 필요' : '연결 확인 중'}</span>
      </header>

      {error && <div className="lc-alert error" role="alert">{error}</div>}
      {notice && <div className="lc-alert" role="status">{notice}</div>}
      {service && !service.available && <div className="lc-alert">백엔드 환경에서 <code>pip install -r requirements.txt</code>로 의존성을 설치한 후 <button type="button" className="secondary" disabled={checking} onClick={() => refresh()}>연결 다시 확인</button></div>}

      <div className="lc-templates" aria-label="시작 템플릿">
        {TEMPLATES.map((t) => (
          <button
            key={t.tag}
            type="button"
            className="lc-template secondary"
            disabled={busy}
            onClick={() => {
              setForm((f) => ({ ...f, mode: t.mode, goal: t.goal, acceptance_criteria: t.acceptance, retrieval: t.retrieval }));
              setNotice(`${t.title} 템플릿을 불러왔습니다. 요구사항과 참고 문서를 확인해 실행하세요.`);
            }}
          >
            <span>{t.tag}</span>
            <strong>{t.title}</strong>
            <small>이 구성으로 시작 ↗</small>
          </button>
        ))}
      </div>

      <section className="panel lc-flow-panel" aria-label="실행 흐름">
        <div className="panel-header">
          <h3>실행 흐름</h3>
          <span>원격 요청 → 서버 LangChain → 원격 IDE 코딩 · 결과 보고</span>
        </div>
        <ol className="lc-flow">
          {stages.map((s, i) => (
            <li key={s.key}>
              <span className="lc-step-number">{String(i + 1).padStart(2, '0')}</span>
              <strong>{s.label}</strong>
              <small>{s.detail}</small>
            </li>
          ))}
        </ol>
      </section>

      <div className="lc-columns">
        <form className="panel lc-config" onSubmit={start}>
          <div className="panel-header"><h3>워크플로 구성</h3><span>자동 저장됨</span></div>
          <fieldset disabled={busy}>
            <label className="field">
              <span>작업 방식</span>
              <select value={form.mode} onChange={(e) => change('mode', e.target.value)}>
                <option value="change">기존 코드 수정 (수정사항 · 영향 분석 포함)</option>
                <option value="implementation">추가 기능 구현</option>
                <option value="harness">하네스 · 원격/로컬 문서 기반 테스트 우선 구현</option>
              </select>
              <small className="lc-muted">{modeMeta.desc}</small>
            </label>

            <label className="field">
              <span>대상 프로젝트 {needsProject && <b className="lc-required">*</b>}</span>
              <select required={needsProject} value={form.project} onChange={(e) => change('project', e.target.value)}>
                <option value="">프로젝트 선택</option>
                {form.project && !service?.projects?.includes(form.project) && <option value={form.project}>{form.project} (등록 상태 확인 필요)</option>}
                {service?.projects?.map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
              <small className="lc-muted">Yang Coding에서 연결·색인한 원격/로컬 프로젝트를 선택합니다.</small>
            </label>

            <label className="field">
              <span>{modeMeta.goalLabel} <b className="lc-required">*</b></span>
              <textarea required maxLength={12000} rows={5} value={form.goal} onChange={(e) => change('goal', e.target.value)} placeholder={modeMeta.goalPlaceholder} />
            </label>

            <label className="field">
              <span>완료 조건 · 지킬 것 (선택)</span>
              <textarea rows={3} maxLength={6000} value={form.acceptance_criteria} onChange={(e) => change('acceptance_criteria', e.target.value)} placeholder="예: 본인 주문만 취소 가능, 배송 중이면 차단, 기존 결제 테스트 모두 통과" />
            </label>

            <div className={`lc-docs-box ${form.mode === 'harness' ? 'highlight' : ''}`}>
              <div className="lc-docs-head">
                <strong>참고 문서 (원격 URL · 로컬/프로젝트 경로)</strong>
                <small>{form.mode === 'harness' ? '하네스 코딩의 기준 문서' : '필요 시 참고'}</small>
              </div>
              <textarea
                rows={3}
                value={form.doc_paths_text}
                onChange={(e) => change('doc_paths_text', e.target.value)}
                placeholder={'한 줄에 하나씩 입력:\nhttps://raw.githubusercontent.com/org/repo/main/docs/spec.md\ndocs/requirements.md\n/Users/me/docs/api-spec.md  또는  C:\\specs\\feature.md'}
              />
              {projectDocs.length > 0 && (
                <div className="lc-doc-picker">
                  <small className="lc-muted">선택한 프로젝트 문서 바로 추가:</small>
                  <div className="lc-chip-row">
                    {projectDocs.slice(0, 12).map((d) => (
                      <button
                        key={d}
                        type="button"
                        className={`lc-chip ${parsedDocPaths.includes(d) ? 'active' : ''}`}
                        onClick={() => addDocPath(d)}
                      >
                        + {d}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <div className="lc-upload-row">
                <label className="lc-file-btn">
                  <input type="file" multiple accept=".md,.markdown,.txt,.rst,.adoc,.json,.yaml,.yml,.sql,.xml,.html,.csv" onChange={onPickDocFiles} />
                  브라우저에서 문서 파일 첨부
                </label>
                <small className="lc-muted">원격 PC의 .md/.txt 등을 바로 올려 참고시킬 수 있습니다.</small>
              </div>
              {docFiles.length > 0 && (
                <ul className="lc-attached-docs">
                  {docFiles.map((d) => (
                    <li key={d.name}>
                      <span>{d.name} <small>({d.content.length.toLocaleString()}자)</small></span>
                      <button type="button" className="secondary lc-mini-btn" onClick={() => setDocFiles((prev) => prev.filter((x) => x.name !== d.name))}>제거</button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {form.mode !== 'change' && (
              <label className="lc-toggle">
                <input type="checkbox" checked={form.retrieval} onChange={(e) => change('retrieval', e.target.checked)} />
                <span><strong>프로젝트 코드 검색</strong><small>선택한 프로젝트에서 관련 코드를 찾아 참고합니다.</small></span>
              </label>
            )}
            <label className="lc-toggle">
              <input type="checkbox" checked={form.review} onChange={(e) => change('review', e.target.checked)} />
              <span><strong>생성 결과 한 번 더 검토</strong><small>누락·영향 범위·테스트 방법을 보완하고 초안과 비교할 수 있습니다.</small></span>
            </label>

            <details className="lc-advanced">
              <summary>프롬프트 및 모델 설정</summary>
              <label className="field"><span>시스템 프롬프트</span><textarea required maxLength={6000} rows={5} value={form.system_prompt} onChange={(e) => change('system_prompt', e.target.value)} /></label>
              <div className="lc-settings">
                <label className="field"><span>검색 결과 수</span><input type="number" min="1" max="8" required value={form.top_k} onChange={(e) => change('top_k', Number(e.target.value))} /></label>
                <label className="field"><span>최대 출력 토큰</span><input type="number" min="256" max="8192" required value={form.max_tokens} onChange={(e) => change('max_tokens', Number(e.target.value))} /></label>
                <label className="field"><span>온도</span><input type="number" min="0" max="1" step="0.1" required value={form.temperature} onChange={(e) => change('temperature', Number(e.target.value))} /></label>
              </div>
            </details>
          </fieldset>

          <div className="lc-actions">
            <button type="submit" disabled={busy || !service?.available || !form.goal.trim() || !form.system_prompt.trim() || (needsProject && !form.project)}>
              {busy ? '워크플로 실행 중…' : form.mode === 'change' ? '수정 계획·영향 분석 실행 →' : form.mode === 'harness' ? '문서 기반 하네스 명세 생성 →' : '구현 명세 생성 →'}
            </button>
            <button type="button" className="secondary" onClick={() => setDirectMode((v) => !v)}>
              {directMode ? '바로 전달 닫기' : '명세 없이 바로 원격 전달'}
            </button>
            <button type="button" className="secondary" onClick={() => download('langchain-workflow.json', JSON.stringify(form, null, 2), 'application/json')}>설정 내보내기</button>
          </div>

          {directMode && (
            <RemoteDispatch
              key={`direct-${form.mode}-${form.project}`}
              runId={`direct-${form.mode}-${form.project || 'any'}`}
              apiBase={apiBase}
              mode={form.mode}
              preferProject={form.project}
              docRefs={parsedDocPaths}
              task={directTaskText}
            />
          )}
        </form>

        <section className="panel lc-result" aria-busy={busy}>
          <div className="panel-header"><h3>실행 결과 · 변경 상세</h3><span className="lc-badge" role="status">{statusText}</span></div>
          {!job && !busy && (
            <div className="lc-empty">
              <span>↗</span>
              <h3>원격 코딩 작업을 시작해 보세요</h3>
              <p>수정사항·추가기능·문서 기반 하네스를 실행하면<br />변경 계획, 영향 범위, 그리고 원격 PC의 실제 Diff와 코딩 내용이 이곳에 상세히 표시됩니다.</p>
            </div>
          )}

          {(events.length > 0 || busy) && (
            <ol className="lc-events">
              {events.map((ev, i) => <li key={`${ev.stage}-${i}`}><span>{ev.label}</span><small>{ev.elapsed}s</small></li>)}
              {busy && <li className="lc-muted">{job?.status === 'queued' ? '사용 가능한 실행 슬롯을 기다립니다…' : '로컬 모델 응답을 기다립니다…'}</li>}
            </ol>
          )}
          {job?.status === 'error' && <p className="lc-muted">구성을 조정하거나 엔진 상태를 확인한 뒤 다시 실행할 수 있습니다.</p>}

          {result && (
            <>
              {(result.warnings || []).map((w, i) => <div key={i} className="lc-alert">{w}</div>)}

              <div className="lc-tab-group lc-result-tabs" role="tablist">
                <button type="button" role="tab" aria-selected={resultTab === 'spec'} className={resultTab === 'spec' ? 'lc-tab active' : 'lc-tab'} onClick={() => setResultTab('spec')}>
                  변경 계획 · 명세 {plannedFiles.length > 0 ? `(${plannedFiles.length}파일)` : ''}
                </button>
                <button type="button" role="tab" aria-selected={resultTab === 'refs'} className={resultTab === 'refs' ? 'lc-tab active' : 'lc-tab'} onClick={() => setResultTab('refs')}>
                  참고 문서·코드 ({loadedDocs.length + (result.sources?.length || 0)})
                </button>
                {result.draft && (
                  <button type="button" role="tab" aria-selected={resultTab === 'compare'} className={resultTab === 'compare' ? 'lc-tab active' : 'lc-tab'} onClick={() => setResultTab('compare')}>
                    초안 vs 검토
                  </button>
                )}
              </div>

              {resultTab === 'spec' && (
                <div className="lc-tab-panel">
                  {targets.length > 0 && (
                    <div className="lc-subblock">
                      <h4>수정 대상 후보 ({targets.length}개)</h4>
                      <ul className="lc-target-list">
                        {targets.map((t, i) => (
                          <li key={i}>
                            <code>{t.file || '?'}</code>
                            {t.symbol && <span className="lc-pill">{t.symbol}</span>}
                            <span>{t.why || ''}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {impactEntries.length > 0 && (
                    <details className="lc-subblock" open>
                      <summary><strong>영향 범위 분석 (사용처 {impactEntries.length}개 심볼)</strong></summary>
                      <div className="lc-impact-table">
                        {impactEntries.map(([name, uses]) => (
                          <div key={name} className="lc-impact-row">
                            <code>{name}</code>
                            <div className="lc-impact-files">
                              {uses.map((u, idx) => (
                                <span key={idx} className="lc-chip" title={u.line || ''}>{u.source}</span>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    </details>
                  )}

                  {plannedFiles.length > 0 && (
                    <div className="lc-subblock">
                      <h4>파일별 변경 예정 및 코드 미리보기 ({plannedFiles.length}개)</h4>
                      <div className="lc-planned-list">
                        {plannedFiles.map((item, i) => <PlannedFileCard key={`${item.path}-${i}`} item={item} />)}
                      </div>
                    </div>
                  )}

                  <label className="field lc-output">
                    <span>최종 구현 명세 · 원격 전달 전에 직접 수정할 수 있습니다</span>
                    <textarea rows={14} value={output} onChange={(e) => setOutput(e.target.value)} />
                  </label>
                  <div className="lc-actions">
                    <button className="secondary" type="button" onClick={() => download('implementation-plan.md', output, 'text/markdown;charset=utf-8')}>명세 다운로드</button>
                  </div>
                </div>
              )}

              {resultTab === 'refs' && (
                <div className="lc-tab-panel">
                  {loadedDocs.length > 0 && (
                    <div className="lc-subblock">
                      <h4>참고한 문서 ({loadedDocs.length}개)</h4>
                      <div className="lc-doc-cards">
                        {loadedDocs.map((d, i) => (
                          <div key={i} className="lc-doc-card">
                            <div className="lc-doc-card-head">
                              <span className="lc-pill">{DOC_KIND_LABEL[d.kind] || d.kind}</span>
                              <span className={`lc-pill ${d.status === 'loaded' ? 'ok' : d.status === 'error' ? 'err' : 'warn'}`}>
                                {DOC_STATUS_LABEL[d.status] || d.status}
                              </span>
                              <code>{d.source}</code>
                              {d.chars > 0 && <small>{d.chars.toLocaleString()}자</small>}
                            </div>
                            {d.note && <p className="lc-muted">{d.note}</p>}
                            {d.error && <p className="lc-alert error">{d.error}</p>}
                            {d.preview && <pre>{d.preview}{d.chars > 400 ? '…' : ''}</pre>}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {(result.sources || []).length > 0 ? (
                    <div className="lc-sources">
                      <h4>검색된 프로젝트 코드 ({result.sources.length}개)</h4>
                      {result.sources.map((s, i) => (
                        <div key={`${s.source}-${i}`}>
                          <strong>{s.source}</strong>
                          <pre>{s.content}</pre>
                        </div>
                      ))}
                    </div>
                  ) : (
                    loadedDocs.length === 0 && <p className="lc-muted">참고한 문서나 코드가 없습니다.</p>
                  )}
                </div>
              )}

              {resultTab === 'compare' && result.draft && (
                <div className="lc-compare-grid">
                  <div>
                    <h4>초안 (생성)</h4>
                    <pre className="lc-compare-pre">{result.draft}</pre>
                  </div>
                  <div>
                    <h4>최종본 (검토 보완)</h4>
                    <pre className="lc-compare-pre">{output}</pre>
                  </div>
                </div>
              )}

              <RemoteDispatch
                key={job.id || runId}
                runId={job.id || runId}
                sourceRunId={job.id || runId}
                apiBase={apiBase}
                mode={job.config.mode || 'implementation'}
                preferProject={job.config.project || ''}
                docRefs={resultDocRefs}
                task={dispatchTaskText}
              />

              <details className="lc-advanced">
                <summary>서버(맥)에 있는 레포에서 직접 작업할 때</summary>
                <p className="lc-muted">원격 PC의 파일은 위의 원격 IDE 전달 기능을 사용하세요.</p>
                <button type="button" className="secondary" disabled={!output.trim()} onClick={() => onImplement(dispatchTaskText)}>서버 Yang Coding으로 전달</button>
              </details>

              <div className="lc-stats">
                {(result.stats || []).map((s, i) => (
                  <span key={i}>
                    {{ locate: '대상 탐색', review: '검토', generate: '생성' }[s.stage] || s.stage} · {s.completion_tokens} tok · {Number(s.tokens_per_second || 0).toFixed(1)} tok/s
                  </span>
                ))}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
