import { useEffect, useState } from 'react';
import AgentWorkbench from './AgentWorkbench';
import TokenManager from './TokenManager';
import Downloads from './Downloads';
import RemoteAccess from './RemoteAccess';
import CodeQA from './CodeQA';
import Model3D from './Model3D';
import Anim2D from './Anim2D';
import ModelSwitch from './ModelSwitch';
import ModelViewer from './ModelViewer';

// 같은 주소(origin)로 API 호출: 백엔드가 이 페이지를 직접 서비스하므로 localhost·Tailscale 주소 어디서 열어도 동작
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '';

// Phase 2 (docs/REFACTOR-PLAN.md 2-3): 원격 연결 기능만 남김
const menus = [
  { id: 'agent', label: 'Yang Coding', description: '원격 프로젝트 · 작업 전달 · 규칙' },
  { id: 'models', label: '모델 전환', description: 'Qwen4 · 3D · 2D 중 하나 켜기 · 끄기' },
  { id: 'model3d', label: '3D 만들기', description: '그림이나 글로 3D 모델 · 텍스처 · 리깅' },
  { id: 'anim2d', label: '2D 애니메이션', description: '게임 컷신 영상 · 캐릭터 스프라이트 시트' },
  { id: 'viewer3d', label: '모델 뷰어', description: '만든 3D 모델 · 뼈대 · 동작 보기' },
  { id: 'ask', label: '코드 질문', description: '프로젝트 코드 · 구조 · 하네스에 대해 묻고 답하기' },
  { id: 'remote', label: '원격 접속', description: '이 맥 접속 상태' },
  { id: 'tokens', label: '접속 토큰', description: '원격 PC 토큰 발급' },
  { id: 'downloads', label: '플러그인', description: 'IDE 플러그인 설치 파일' },
];

function App() {
  const [view, setView] = useState(() => menus.find((m) => `#${m.id}` === window.location.hash)?.id ?? 'agent');
  const [engine, setEngine] = useState(null); // { on, switching } · null = 확인 중 · false = 서버 연결 안 됨
  const [engineError, setEngineError] = useState('');
  const active = menus.find((m) => m.id === view);

  const readMode = async (res) => {
    const d = await res.json();
    if (!res.ok) throw new Error(d.detail || `HTTP ${res.status}`);
    setEngine({ on: d.engine.running && d.mode === 'coding', switching: d.switching });
  };
  useEffect(() => {
    const load = () => fetch(`${API_BASE_URL}/api/mode`).then(readMode).catch(() => setEngine(false));
    load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, []);
  const toggleEngine = async () => {
    setEngineError('');
    const mode = engine.on ? 'off' : 'coding';
    setEngine({ ...engine, switching: engine.on ? '끄는 중…' : '켜는 중…' });
    try {
      await readMode(await fetch(`${API_BASE_URL}/api/mode`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode }) }));
    } catch (e) { setEngineError(e.message); }
  };

  return (
    <div className="app-shell">
      <header className="topbar workspace-topbar">
        <div className="workspace-status">{active?.label} <span aria-hidden="true">/</span> {active?.description}</div>
      </header>
      <aside className="sidebar">
        <div className="brand-box">
          <span className="brand-badge">AI</span>
          <div>
            <h1>Yang Coding</h1>
            <small>Remote Workspace</small>
          </div>
        </div>

        <div className="status-pill">
          <span className={engine?.on ? 'status-dot' : 'status-dot off'} />
          {engine ? engine.switching || `Qwen4 ${engine.on ? '켜짐' : '꺼짐'}` : engine === false ? '서버 연결 안 됨' : '확인 중…'}
        </div>
        {engine && (
          <button type="button" className={`engine-toggle${engine.on ? ' secondary' : ''}`} disabled={!!engine.switching} onClick={toggleEngine}>
            Qwen4 {engine.on ? '끄기' : '켜기'}</button>)}
        {engineError && <div className="aw-error" role="alert">{engineError}</div>}

        <nav className="menu-list" aria-label="메뉴">
          {menus.map((item) => (
            <button key={item.id} type="button" className={view === item.id ? 'nav-item active' : 'nav-item'}
              aria-current={view === item.id ? 'page' : undefined} onClick={() => setView(item.id)}>
              {item.label}
            </button>
          ))}
        </nav>
      </aside>

      <main className="main-panel" id="workspace-content" tabIndex={0}>
        {view === 'agent' && <AgentWorkbench apiBase={API_BASE_URL} />}
        {view === 'models' && <ModelSwitch apiBase={API_BASE_URL} />}
        {view === 'model3d' && <Model3D apiBase={API_BASE_URL} />}
        {view === 'anim2d' && <Anim2D apiBase={API_BASE_URL} />}
        {view === 'viewer3d' && <ModelViewer apiBase={API_BASE_URL} />}
        {view === 'ask' && <CodeQA apiBase={API_BASE_URL} />}
        {view === 'remote' && <RemoteAccess apiBase={API_BASE_URL} />}
        {view === 'tokens' && <TokenManager apiBase={API_BASE_URL} />}
        {view === 'downloads' && <Downloads apiBase={API_BASE_URL} onOpenTokens={() => setView('tokens')} />}
      </main>
    </div>
  );
}

export default App;
