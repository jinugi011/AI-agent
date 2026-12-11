import { useEffect, useState } from 'react';
import AgentWorkbench from './AgentWorkbench';
import TokenManager from './TokenManager';
import Downloads from './Downloads';
import RemoteAccess from './RemoteAccess';
import CodeQA from './CodeQA';

// 같은 주소(origin)로 API 호출: 백엔드가 이 페이지를 직접 서비스하므로 localhost·Tailscale 주소 어디서 열어도 동작
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '';

// Phase 2 (docs/REFACTOR-PLAN.md 2-3): 원격 연결 기능만 남김
const menus = [
  { id: 'agent', label: 'Yang Coding', description: '원격 프로젝트 · 작업 전달 · 규칙' },
  { id: 'ask', label: '코드 질문', description: '프로젝트 코드 · 구조 · 하네스에 대해 묻고 답하기' },
  { id: 'remote', label: '원격 접속', description: '이 맥 접속 상태' },
  { id: 'tokens', label: '접속 토큰', description: '원격 PC 토큰 발급' },
  { id: 'downloads', label: '플러그인', description: 'IDE 플러그인 설치 파일' },
];

function App() {
  const [view, setView] = useState('agent');
  const [engineLabel, setEngineLabel] = useState('엔진 확인 중…');
  const active = menus.find((m) => m.id === view);

  useEffect(() => {
    fetch(`${API_BASE_URL}/api/health`)
      .then((res) => res.json())
      .then((data) => setEngineLabel(data.engine?.online ? `${data.model} · llama-server` : '엔진 오프라인'))
      .catch(() => setEngineLabel('백엔드 오프라인'));
  }, []);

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
          <span className="status-dot" />
          {engineLabel}
        </div>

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
        {view === 'ask' && <CodeQA apiBase={API_BASE_URL} />}
        {view === 'remote' && <RemoteAccess apiBase={API_BASE_URL} />}
        {view === 'tokens' && <TokenManager apiBase={API_BASE_URL} />}
        {view === 'downloads' && <Downloads apiBase={API_BASE_URL} onOpenTokens={() => setView('tokens')} />}
      </main>
    </div>
  );
}

export default App;
