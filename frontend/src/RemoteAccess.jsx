import { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';

/** 관리 페이지 '원격 접속 · 이 맥': 화면 원격 · SSH · 웹 터미널 버튼 + 재부팅 후 잠금 해제 안내 */
export default function RemoteAccess({ apiBase }) {
  const [st, setSt] = useState(null);
  const [err, setErr] = useState('');
  const [term, setTerm] = useState(false);
  const [copied, setCopied] = useState('');

  const load = useCallback(async () => {
    try {
      const r = await fetch(`${apiBase}/api/admin/remote-access`);
      const d = await r.json();
      if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
      setSt(d); setErr('');
    } catch (e) { setErr(`상태를 불러오지 못했습니다: ${e.message}`); }
  }, [apiBase]);
  useEffect(() => { load(); const t = setInterval(load, 30000); return () => clearInterval(t); }, [load]);

  const copy = (text) => {
    navigator.clipboard?.writeText(text).then(() => { setCopied(text); setTimeout(() => setCopied(''), 1500); }).catch(() => undefined);
  };
  const Cmd = ({ text }) => (
    <span className="ra-cmd"><code>{text}</code>
      <button type="button" className="secondary aw-small" onClick={() => copy(text)}>{copied === text ? '복사됨' : '복사'}</button></span>
  );
  const Chip = ({ ok, children, warn }) => <span className={`ra-chip ${ok ? 'ok' : warn ? 'warn' : 'off'}`}>{children}</span>;

  if (!st) return (
    <section className="panel aw-card aw-wide ra-panel"><div className="panel-header"><div><p className="eyebrow">원격 접속</p><h3>이 맥</h3></div></div>
      <p className="aw-empty">{err || '불러오는 중…'}</p></section>
  );
  const host = st.tailscale?.name || st.host;
  const short = st.short || host;
  const ssh = `ssh ${st.user}@${short}`;
  const lanSsh = st.lan_ip ? `ssh ${st.user}@${st.lan_ip}` : '';

  return (
    <section className="panel aw-card aw-wide ra-panel">
      <div className="panel-header"><div><p className="eyebrow">원격 접속</p><h3>이 맥 ({host})</h3></div>
        <button type="button" className="secondary aw-small" onClick={load}>새로고침</button></div>

      <div className="ra-chips">
        <Chip ok={st.tailscale?.running}>Tailscale {st.tailscale?.running ? '연결됨' : '꺼짐'}</Chip>
        <Chip ok={st.ssh}>SSH {st.ssh ? '켜짐' : '꺼짐'}</Chip>
        <Chip ok={st.screen_sharing}>화면 공유 {st.screen_sharing ? '켜짐' : '꺼짐'}</Chip>
        <Chip ok={st.filevault === 'on'} warn={st.filevault !== 'on'}>FileVault {st.filevault === 'on' ? '켜짐' : st.filevault === 'progress' ? '변경 중' : '꺼짐'}</Chip>
        <Chip ok={st.wired} warn={!st.wired}>내부망 {st.lan_ip || '-'} · {st.network || '?'}</Chip>
        <Chip ok>macOS {st.macos}</Chip>
      </div>

      <div className="ra-actions">
        <a className={`button ra-btn ${st.screen_sharing ? '' : 'disabled'}`} href={`vnc://${host}`}
          title="맥: 화면 공유 앱이 열립니다 · Windows: VNC 뷰어(예: RealVNC Viewer)에 주소를 넣으세요">🖥 화면 원격</a>
        <a className={`button ra-btn ${st.ssh ? '' : 'disabled'}`} href={`ssh://${st.user}@${host}`}
          title="맥: 터미널 앱이 열립니다 · Windows: 아래 명령을 PowerShell 에 붙여 넣으세요">⌨ SSH 터미널</a>
        <button type="button" className="ra-btn" onClick={() => setTerm(!term)}>{term ? '웹 터미널 닫기' : '▶ 웹 터미널 (브라우저에서 바로)'}</button>
      </div>
      <div className="ra-help">
        <div>SSH (Windows PowerShell · 맥 터미널): <Cmd text={ssh} /></div>
        <div>화면 원격 주소: <Cmd text={`vnc://${host}`} /> <small>(Windows 는 VNC 뷰어에 <code>{host}</code> 입력)</small></div>
        {!st.ssh && <p className="ra-warn">SSH 가 꺼져 있습니다 → 맥 터미널에서 <code>~/AI-agent/scripts/remote-setup.sh</code> (관리자 비밀번호 1회). 웹 터미널은 SSH 없이도 됩니다.</p>}
        {!st.screen_sharing && <p className="ra-warn">화면 공유가 꺼져 있습니다 → 시스템 설정 → 일반 → 공유 → <b>화면 공유</b> 켜기 (재부팅 후 로그인 화면에서 로그인할 때 필요)</p>}
      </div>

      {term && <WebTerminal apiBase={apiBase} onClose={() => setTerm(false)} />}

      {st.filevault === 'on' && (
        <details className="ra-unlock" open={!st.ssh}>
          <summary>재부팅·정전 뒤 원격으로 잠금 해제하고 로그인하기 (FileVault)</summary>
          <ol>
            <li>재부팅 직후 맥은 디스크가 잠겨 있어 Tailscale·엔진이 아직 안 켜집니다. 이때는 <b>집 내부망</b>으로만 들어올 수 있습니다
              (회사에서는 집 Windows PC 를 Tailscale '서브넷 라우터'로 켜 두면 내부망 주소로 바로 접속됩니다 → <code>remote-setup.sh unlock-help</code>).</li>
            <li>잠금 해제: {lanSsh ? <Cmd text={lanSsh} /> : '내부망 IP 없음'} → <b>맥 로그인 비밀번호</b> 입력 → 디스크가 풀리고 연결이 끊긴 뒤 1~2분 동안 부팅이 이어집니다.
              <small> (처음엔 '호스트 키가 다르다'는 경고가 나올 수 있습니다: 부팅 전 SSH 는 별도 키를 씁니다)</small></li>
            <li>로그인: 화면 공유로 <Cmd text={st.lan_ip ? `vnc://${st.lan_ip}` : `vnc://${host}`} /> 에 접속해 로그인 화면에서 비밀번호 입력 → 로그인되면
              Tailscale·Docker·엔진·백엔드·감시 서비스가 자동으로 켜집니다 (2~3분).</li>
            <li>그 뒤로는 평소처럼 <code>{host}</code> 로 접속합니다.</li>
          </ol>
          {!st.wired && <p className="ra-warn">지금 Wi-Fi 로 연결되어 있습니다. macOS 26.5 미만에서는 부팅 전 SSH 가 유선 랜에서만 됩니다.</p>}
          <p className="ra-note">macOS {st.macos} · 부팅 전 SSH 잠금 해제는 Apple 실리콘 + macOS 26 이상 + '원격 로그인(SSH)' 켜짐이 필요합니다.</p>
        </details>
      )}
    </section>
  );
}

function WebTerminal({ apiBase, onClose }) {
  const box = useRef(null);
  const [state, setState] = useState('연결 중…');
  useEffect(() => {
    const term = new Terminal({ cursorBlink: true, fontSize: 13, fontFamily: 'Menlo, Consolas, "D2Coding", monospace', theme: { background: '#0b1220' }, scrollback: 5000 });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(box.current);
    fit.fit();
    const origin = apiBase || window.location.origin;
    const ws = new WebSocket(`${origin.replace(/^http/, 'ws')}/api/admin/terminal`);
    ws.binaryType = 'arraybuffer';
    const send = (o) => ws.readyState === 1 && ws.send(JSON.stringify(o));
    ws.onopen = () => { setState('연결됨 · 이 맥의 셸 (exit 로 종료)'); send({ type: 'resize', cols: term.cols, rows: term.rows }); term.focus(); };
    ws.onmessage = (e) => term.write(typeof e.data === 'string' ? e.data : new Uint8Array(e.data));
    ws.onclose = (e) => setState(e.code === 4403 ? '권한 없음: 이 맥 또는 허용된 Tailscale 계정에서만 열 수 있습니다'
      : e.code === 4429 ? '웹 터미널이 너무 많이 열려 있습니다 (최대 4개)' : '연결 종료');
    const d = term.onData((data) => send({ type: 'input', data }));
    const onResize = () => { try { fit.fit(); send({ type: 'resize', cols: term.cols, rows: term.rows }); } catch { /* 닫힘 */ } };
    window.addEventListener('resize', onResize);
    const ro = new ResizeObserver(onResize); ro.observe(box.current);
    return () => { d.dispose(); window.removeEventListener('resize', onResize); ro.disconnect(); ws.close(); term.dispose(); };
  }, [apiBase]);
  return (
    <div className="ra-term">
      <div className="ra-term-bar"><span>{state}</span><button type="button" className="secondary aw-small" onClick={onClose}>닫기</button></div>
      <div ref={box} className="ra-term-box" />
    </div>
  );
}
