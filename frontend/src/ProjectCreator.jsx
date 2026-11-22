import { useState } from 'react';
import RemoteDispatch from './RemoteDispatch';

const TYPES = [
  { label: 'React 웹', languages: ['TypeScript', 'JavaScript'] },
  { label: 'Node.js 서버', languages: ['TypeScript', 'JavaScript'] },
  { label: 'FastAPI 서버', languages: ['Python'] },
  { label: 'Spring Boot 서버', languages: ['Java', 'Kotlin'] },
  { label: 'Flutter 앱', languages: ['Dart'] },
  { label: 'Go 서버', languages: ['Go'] },
  { label: 'Rust 앱', languages: ['Rust'] },
];
const KEY = 'yang.project-creator.v1';
const DEFAULT = { name: '', type: 'React 웹', language: 'TypeScript', plan: '', destination: 'root' };

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY));
    const type = TYPES.find((t) => t.label === saved?.type);
    return type && type.languages.includes(saved.language) ? { ...DEFAULT, ...saved } : DEFAULT;
  } catch { return DEFAULT; }
}

function loadRequest() {
  try {
    const value = JSON.parse(localStorage.getItem(`${KEY}.request`));
    return typeof value?.id === 'string' && typeof value?.task === 'string' ? value : null;
  } catch { return null; }
}

export default function ProjectCreator({ apiBase }) {
  const [form, setForm] = useState(load);
  const [request, setRequest] = useState(loadRequest);
  const [deliveryStatus, setDeliveryStatus] = useState('draft');
  const [notice, setNotice] = useState('');
  const type = TYPES.find((t) => t.label === form.type) || TYPES[0];
  function change(patch) {
    setForm((previous) => {
      const next = { ...previous, ...patch };
      try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* form remains usable */ }
      return next;
    });
  }
  function prepare(event) {
    event.preventDefault();
    if (!form.plan.trim()) { setNotice('기획과 필요한 기능을 입력하세요.'); return; }
    const task = `[새 프로젝트 생성]\n프로젝트 이름: ${form.name}\n프로젝트 유형: ${form.type}\n사용 언어: ${form.language}\n대상: ${form.destination === 'child' ? `선택한 IDE 작업 폴더 아래 ${form.name}/` : '선택한 IDE에서 현재 열린 작업 폴더 자체'}\n\n기획:\n${form.plan.trim()}\n\nLIST로 대상 폴더가 비었는지 먼저 확인하고 기존 코드는 덮어쓰지 마세요. 선택한 유형과 언어로 실행 가능한 프로젝트·요구 기능·README를 실제 생성하세요. 필요한 설치는 이유와 명령을 설명하고 승인받으세요. 구현 후 테스트/빌드로 검증하고 실행 방법과 남은 항목을 알려주세요.`;
    const next = { id: globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`, task };
    setRequest(next);
    try { localStorage.setItem(`${KEY}.request`, JSON.stringify(next)); } catch { /* request stays in memory */ }
    setNotice('아래에서 대상 IDE와 작업 폴더를 확인한 후 생성 요청을 전달하세요.');
  }
  return <div className="lc-page">
    <header className="page-header"><div><p className="eyebrow">NEW PROJECT</p><h2>기획으로 새 프로젝트 생성</h2><p className="lc-muted">빈 폴더를 IDE에서 열고 프로젝트 유형·언어·기획을 전달하면, 에이전트가 실행 가능한 파일을 생성합니다.</p></div></header>
    <form className="panel" onSubmit={prepare}>
      <fieldset disabled={!!request} className="project-create-fields">
        <div className="lc-settings"><label className="field"><span>프로젝트 이름</span><input required pattern="[a-zA-Z][a-zA-Z0-9_-]{0,63}" maxLength={64} placeholder="my-project" value={form.name} onChange={(e) => change({ name: e.target.value })} /></label>
          <label className="field"><span>프로젝트 유형</span><select value={form.type} onChange={(e) => { const next = TYPES.find((t) => t.label === e.target.value); change({ type: next.label, language: next.languages[0] }); }}>{TYPES.map((t) => <option key={t.label}>{t.label}</option>)}</select></label>
          <label className="field"><span>사용 언어</span><select value={form.language} onChange={(e) => change({ language: e.target.value })}>{type.languages.map((language) => <option key={language}>{language}</option>)}</select></label></div>
        <label className="field"><span>생성 위치</span><select value={form.destination} onChange={(e) => change({ destination: e.target.value })}><option value="root">선택한 IDE의 현재 빈 폴더</option><option value="child">프로젝트 이름으로 새 하위 폴더</option></select></label>
        <label className="field"><span>기획·필요한 기능</span><textarea required maxLength={12000} rows={7} placeholder="사용자, 필요한 화면과 기능, 데이터 저장 방식, 완료 조건을 적어주세요." value={form.plan} onChange={(e) => change({ plan: e.target.value })} /></label>
      </fieldset>
      <p className="lc-muted">기존 파일은 덮어쓰기 전에 확인합니다. 필요한 패키지·프로그램 설치는 대상 PC의 IDE에서 개별 승인합니다. 최신 플러그인을 설치해 주세요.</p>
      {!request && <button type="submit">생성 요청 준비</button>}
    </form>
    {notice && <p className="lc-alert" role="status">{notice}</p>}
    {request && <>
      <details className="panel pc-mockup-code"><summary>전달할 기획·선택 사항 확인</summary><pre>{request.task}</pre></details>
      <RemoteDispatch key={request.id} apiBase={apiBase} runId={`project-${request.id}`} task={request.task} mode="implementation" onStatusChange={setDeliveryStatus} requiredCapabilities={['install-approval', 'project-create']} />
      <button type="button" className="secondary" disabled={!['draft', 'completed', 'rejected', 'failed', 'cancelled'].includes(deliveryStatus)} onClick={() => { setRequest(null); try { localStorage.removeItem(`${KEY}.request`); } catch { /* ignore */ } setNotice('새 프로젝트 요청을 준비할 수 있습니다.'); }}>다른 프로젝트 요청 준비</button>
    </>}
  </div>;
}
