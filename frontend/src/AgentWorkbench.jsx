import { useCallback, useEffect, useState } from 'react';
import RemoteDispatch from './RemoteDispatch';

// 규칙 (docs/REFACTOR-PLAN.md 9-3): 코드가 강제하는 3종 + 프롬프트에 들어가는 지침 1종
const RULE_TYPES = {
  forbid_command: { label: '금지 명령', field: 'match', hint: '명령 정규식 — 예) git\\s+push\\s+--force', help: '일치하는 RUN 명령은 실행 전에 막습니다.' },
  protect_path: { label: '보호 파일', field: 'glob', hint: '파일 패턴 — 예) db/migration/**', help: '일치하는 파일을 고치기 전에 반드시 승인을 받습니다.' },
  require_check: { label: '필수 검사', field: 'glob', hint: '파일 패턴 — 예) **/*.dart', help: '일치하는 파일을 바꾸면 끝내기 전에 명령을 실행하고, 새로 실패하면 고치게 합니다.' },
  guideline: { label: '지침', field: 'text', hint: '예) 주석은 한국어로 쓴다', help: '프롬프트에 들어가고, 끝날 때 한 번 위반 여부를 검토합니다 (범위당 최대 10개).' },
};
const ruleTarget = (r) => r.type === 'forbid_command' ? r.match : r.type === 'guideline' ? r.text : r.type === 'require_check' ? `${r.glob} → ${r.command}` : r.glob;

async function api(base, path, options = {}) {
  const res = await fetch(`${base}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || `요청 실패 (${res.status})`);
  return data;
}

const CONNECT_HELP = '회사 PC 등 원격 PC 의 폴더 경로를 등록합니다. 그 PC 의 IDE(Yang Coding 플러그인)가 켜질 때·10분마다·요청할 때 경로를 찾아 파일을 올리고, 코드 색인 → 코딩 스타일 → 아키텍처 분석을 합니다.';

export default function AgentWorkbench({ apiBase }) {
  const [rules, setRules] = useState([]);
  const [selectedRepo, setSelectedRepo] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [remoteProjects, setRemoteProjects] = useState({});
  const [archView, setArchView] = useState(null);
  const [busy, setBusy] = useState('');

  const [connectForm, setConnectForm] = useState({ location: '', name: '', language: '' });
  const [task, setTask] = useState('');
  const [ruleForm, setRuleForm] = useState({ type: 'guideline', scope: 'global', project: '', match: '', glob: '', command: '', text: '', why: '' });

  const run = useCallback(async (label, fn) => {
    setBusy(label);
    setError('');
    try {
      return await fn();
    } catch (e) {
      setError(e.message);
      return null;
    } finally {
      setBusy('');
    }
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [pr, rp] = await Promise.all([api(apiBase, '/api/rules?all=true'), api(apiBase, '/api/remote/projects')]);
      setRules(pr.items);
      setRemoteProjects(rp.projects || {});
      setSelectedRepo((cur) => cur || Object.keys(rp.projects || {})[0] || '');
    } catch (e) {
      setError(`백엔드 연결 실패: ${e.message}`);
    }
  }, [apiBase]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const connectRepo = (e) => {
    e.preventDefault();
    run('connect', async () => {
      const data = await api(apiBase, '/api/remote/projects', { method: 'POST', body: JSON.stringify(connectForm) });
      setNotice(data.message);
      setConnectForm((f) => ({ ...f, location: '', name: '' }));
      await refresh();
    });
  };

  const openArch = (name) => run('arch', async () => {
    const r = await api(apiBase, `/api/arch/${encodeURIComponent(name)}`);
    setArchView({ name, markdown: r.markdown });
  });

  const removeRemote = (name) => {
    if (!window.confirm(`'${name}' 원격 프로젝트 등록을 지울까요? (PC 의 파일은 그대로)`)) return;
    run('remove', async () => { await api(apiBase, `/api/remote/projects/${encodeURIComponent(name)}`, { method: 'DELETE' }); await refresh(); });
  };

  // 파일은 원격 PC 에 있으므로 서버에서 실행하지 않고 그 PC 의 IDE 로 전달한다 (8장 D2)
  const remoteSel = selectedRepo ? remoteProjects[selectedRepo] || { name: selectedRepo } : null;

  const addRule = (e) => {
    e.preventDefault();
    run('rule', async () => {
      const { type, scope, project, match, glob, command, text, why } = ruleForm;
      const body = { type, scope: scope === 'project' ? `project:${project}` : 'global', why,
        match: type === 'forbid_command' ? match : '', glob: type === 'protect_path' || type === 'require_check' ? glob : '',
        command: type === 'require_check' ? command : '', text: type === 'guideline' ? text : '' };
      const res = await api(apiBase, '/api/rules', { method: 'POST', body: JSON.stringify(body) });
      setNotice(res.created === false ? `이미 있는 규칙입니다 (${res.item.id})` : `규칙 ${res.item.id} 저장됨`);
      setRuleForm((f) => ({ ...f, match: '', glob: '', command: '', text: '', why: '' }));
      await refresh();
    });
  };

  const deleteRule = (id) => run('rule', async () => {
    await api(apiBase, `/api/rules/${id}`, { method: 'DELETE' });
    await refresh();
  });

  return (
    <div className="aw-grid">
      {error && <div className="aw-error" role="alert">{error}</div>}

      <section className="panel aw-card">
        <div className="panel-header">
          <h3>1. 레포 연결</h3>
          <span>원격 PC 의 IDE 가 파일을 올려 색인</span>
        </div>
        <p className="aw-help">{CONNECT_HELP}</p>
        <form className="aw-form" onSubmit={connectRepo}>
          <label className="field">
            <span>원격 PC 의 프로젝트 폴더 경로</span>
            <input required placeholder="/Users/me/work/gehs  ·  C:\\work\\gehs" value={connectForm.location}
              onChange={(e) => setConnectForm({ ...connectForm, location: e.target.value })} />
          </label>
          <div className="aw-row">
            <label className="field">
              <span>이름 (선택)</span>
              <input value={connectForm.name} onChange={(e) => setConnectForm({ ...connectForm, name: e.target.value })} />
            </label>
            <label className="field">
              <span>언어</span>
              <input placeholder="kotlin, dart, python…" value={connectForm.language} onChange={(e) => setConnectForm({ ...connectForm, language: e.target.value })} />
            </label>
          </div>
          <button type="submit" disabled={busy === 'connect'}>{busy === 'connect' ? '등록 중…' : '원격 PC 프로젝트로 등록'}</button>
        </form>
        {notice && <p className="aw-notice">{notice}</p>}

        <h4 className="aw-subhead">원격 PC 프로젝트</h4>
        <ul className="aw-list">
          {Object.values(remoteProjects).map((p) => (
            <li key={p.name} className={selectedRepo === p.name ? 'selected' : ''}>
              <button type="button" className="aw-link" onClick={() => { setSelectedRepo(p.name); openArch(p.name); }}>
                <strong>{p.name}</strong>
                <small>
                  {p.status === 'waiting-pc' ? `PC 대기 · ${p.client_path}` : `${p.profile || '?'} · 파일 ${p.files ?? '?'} · ${p.chunks ?? 0} chunks · ${p.status}`}
                  {p.arch_status ? ` · 아키텍처 ${p.arch_status === 'ready' ? '분석됨' : p.arch_status}` : ''}
                </small>
              </button>
              <button type="button" className="secondary aw-small" onClick={() => removeRemote(p.name)}>삭제</button>
            </li>
          ))}
          {Object.keys(remoteProjects).length === 0 && <li className="aw-empty">원격 PC 프로젝트가 없습니다.</li>}
        </ul>
        {archView && (
          <div className="aw-arch">
            <div className="aw-arch-head"><strong>{archView.name} 아키텍처 · 코딩 규칙</strong><button type="button" className="secondary aw-small" onClick={() => setArchView(null)}>닫기</button></div>
            <pre>{archView.markdown || '아직 분석 전입니다. IDE 에서 /arch 분석 을 실행하세요.'}</pre>
          </div>
        )}

      </section>

      <section className="panel aw-card aw-wide">
        <div className="panel-header">
          <h3>2. 작업 지시</h3>
          <span>그 PC 의 IDE 플러그인 에이전트가 실행</span>
        </div>
        <div className="aw-form">
          <label className="field">
            <span>대상 원격 프로젝트</span>
            <select value={selectedRepo} onChange={(e) => setSelectedRepo(e.target.value)} required>
              {Object.values(remoteProjects).map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name} ({p.profile || '?'} · {p.status === 'waiting-pc' ? 'PC 대기' : `파일 ${p.files ?? '?'}`}{p.client_path ? ` · ${String(p.client_path).split(/[\\/]/).filter(Boolean).slice(-2).join('/')}` : ''})
                </option>
              ))}
            </select>
            {remoteSel && <small className="aw-hint">파일이 원격 PC({remoteSel.client_path || '?'})에 있는 프로젝트입니다. 아래에서 그 프로젝트를 연 IDE 를 골라 전달하면, 그 PC 의 Yang Coding 이 확인 후 코드를 고칩니다.</small>}
          </label>
          <label className="field">
            <span>만들 기능 / 요구사항</span>
            <textarea required rows={6} placeholder="예) 회원가입 API 구현: 이메일 형식 검증, 비밀번호 8자 이상, 중복 이메일 409 반환"
              value={task} onChange={(e) => setTask(e.target.value)} />
          </label>
        </div>
        {remoteSel ? (
          <RemoteDispatch key={selectedRepo} apiBase={apiBase} runId={`workbench-${remoteSel.name}`} task={task} mode="implementation" preferProject={remoteSel.name} />
        ) : <p className="aw-empty">원격 프로젝트를 먼저 등록하세요.</p>}
      </section>

      <section className="panel aw-card">
        <div className="panel-header">
          <h3>3. 규칙</h3>
          <span>직접 추가한 것만 적용 · 플러그인 채팅의 /rule 과 같은 목록</span>
        </div>
        <form className="aw-form" onSubmit={addRule}>
          <div className="aw-row">
            <label className="field">
              <span>종류</span>
              <select value={ruleForm.type} onChange={(e) => setRuleForm({ ...ruleForm, type: e.target.value })}>
                {Object.entries(RULE_TYPES).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
              </select>
            </label>
            <label className="field">
              <span>적용 범위</span>
              <select value={ruleForm.scope} onChange={(e) => setRuleForm({ ...ruleForm, scope: e.target.value })}>
                <option value="global">모든 프로젝트</option>
                <option value="project">프로젝트 하나</option>
              </select>
            </label>
            {ruleForm.scope === 'project' && (
              <label className="field">
                <span>프로젝트</span>
                <select required value={ruleForm.project} onChange={(e) => setRuleForm({ ...ruleForm, project: e.target.value })}>
                  <option value="">선택</option>
                  {Object.keys(remoteProjects).map((n) => <option key={n} value={n}>{n}</option>)}
                </select>
              </label>
            )}
          </div>
          <small className="hint">{RULE_TYPES[ruleForm.type].help}</small>
          <label className="field">
            <span>{RULE_TYPES[ruleForm.type].field === 'match' ? '명령 정규식' : RULE_TYPES[ruleForm.type].field === 'glob' ? '파일 패턴' : '내용'}</span>
            <input required placeholder={RULE_TYPES[ruleForm.type].hint} value={ruleForm[RULE_TYPES[ruleForm.type].field]}
              onChange={(e) => setRuleForm({ ...ruleForm, [RULE_TYPES[ruleForm.type].field]: e.target.value })} />
          </label>
          {ruleForm.type === 'require_check' && (
            <label className="field">
              <span>검사 명령</span>
              <input required placeholder="예) flutter analyze" value={ruleForm.command} onChange={(e) => setRuleForm({ ...ruleForm, command: e.target.value })} />
            </label>
          )}
          <label className="field">
            <span>이유 (선택)</span>
            <input placeholder="예) 배포된 마이그레이션은 새 파일로만" value={ruleForm.why} onChange={(e) => setRuleForm({ ...ruleForm, why: e.target.value })} />
          </label>
          <button type="submit" disabled={busy === 'rule'}>저장</button>
        </form>
        <ul className="aw-prefs">
          <li>
            <span className="aw-kind constraint">기본</span>
            <span className="aw-pref-text">git clean 금지 <small> · 추적하지 않는 파일을 되돌릴 수 없게 지움</small></span>
          </li>
          {rules.map((r) => (
            <li key={r.id}>
              <span className={`aw-kind ${r.type === 'guideline' ? 'style' : 'constraint'}`}>{RULE_TYPES[r.type]?.label ?? r.type}</span>
              <span className="aw-pref-text">
                <code>{ruleTarget(r)}</code>
                <small> · {r.scope === 'global' ? '모든 프로젝트' : r.scope.replace(/^project:/, '프로젝트 ')}{r.why ? ` · ${r.why}` : ''} · {r.id}</small>
              </span>
              <button type="button" className="secondary aw-small" aria-label="삭제" onClick={() => deleteRule(r.id)}>×</button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
