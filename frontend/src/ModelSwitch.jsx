import { useCallback, useEffect, useState } from 'react';

const MODES = [
  { id: 'coding', label: '코딩', hint: 'Qwen4 를 켭니다. 직접 켤 때만 켜집니다' },
  { id: '3d', label: '3D 작업', hint: 'Qwen4 를 바로 끄고 3D 스튜디오를 켭니다 (하던 응답은 끊김)' },
  { id: '2d', label: '2D 영상 (컷신 · 스프라이트)', hint: 'Qwen4 와 3D 스튜디오를 끄고 2D 영상 모델(Wan 2.2 5B)에 메모리를 줍니다' },
  { id: 'off', label: '모두 끄기', hint: 'Qwen4 를 끕니다. 다시 켤 때까지 꺼져 있습니다' },
];

/** 세 엔진(Qwen4 · 3D · 2D)을 하나씩 번갈아 쓰기 */
export default function ModelSwitch({ apiBase }) {
  const [st, setSt] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');

  const call = useCallback(async (path, options) => {
    const r = await fetch(`${apiBase}${path}`, options);
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
    return d;
  }, [apiBase]);
  const load = useCallback(() => call('/api/mode').then(setSt).catch((e) => setError(`상태를 불러오지 못했습니다: ${e.message}`)), [call]);
  useEffect(() => { load(); const t = setInterval(load, 3000); return () => clearInterval(t); }, [load]);

  const act = async (label, fn) => {
    setBusy(label); setError('');
    try { await fn(); } catch (e) { setError(e.message); } finally { setBusy(''); load(); }
  };
  const json = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const change = (mode, force = false) => {
    if (force && !window.confirm('진행 중인 코딩 요청이나 3D · 2D 작업을 중단하고 전환할까요?')) return;
    act(mode, () => call('/api/mode', json({ mode, force })));
  };

  if (!st) return <section className="panel aw-card aw-wide"><p className="aw-empty">{error || '불러오는 중…'}</p></section>;
  const here = ['localhost', '127.0.0.1'].includes(window.location.hostname);

  return (
    <div className="aw-grid m3-switch">
      {error && <div className="aw-error" role="alert">{error}</div>}
      <section className="panel aw-card aw-wide">
        <div className="panel-header"><h3>모델 전환</h3><span>메모리(36GB) 때문에 한 번에 하나만 켜집니다. 3D · 2D 작업을 시작하면 저절로 바뀝니다</span></div>
        <ul className="aw-list">
          {MODES.map((m) => (
            <li key={m.id} className={st.mode === m.id ? 'selected' : ''}>
              <div className="aw-link tm-row"><strong>{m.label}</strong><small>{m.hint}</small></div>
              {st.mode === m.id && !(m.id === 'coding' && !st.engine.running && !st.switching)
                ? <span className="aw-status passed">사용 중</span>
                : <button type="button" className="aw-small" disabled={!!busy || !!st.switching} onClick={() => change(m.id)}>{m.id === 'off' ? '끄기' : '켜기'}</button>}
            </li>
          ))}
        </ul>
        <p className="tm-help" style={{ marginTop: 14 }}>
          {st.switching || `Qwen4 ${st.engine.running ? '켜짐' : '꺼짐'} · 3D 스튜디오 ${st.studio.running ? '켜짐' : '꺼짐'} · 2D 영상 ${st.mode === '2d' ? '준비됨' : '꺼짐'}${st.studio.busy ? ` · ${st.studio.busy} 진행 중` : ''}${st.anim2d?.busy ? ` · ${st.anim2d.busy} 진행 중` : ''}`}
          {st.anim2d && !st.anim2d.model_ready && <><br />2D 영상 모델 파일이 아직 없습니다 ({st.anim2d.model})</>}
          {st.swap && <><br />스왑: {st.swap.replace(/\s*\(encrypted\)/, '')}</>}
        </p>
        {(st.switching || st.studio.busy || st.anim2d?.busy) && st.mode !== 'off' && (
          <button type="button" className="secondary aw-small" onClick={() => change(st.mode === 'coding' ? 'off' : 'coding', true)}>
            {st.mode === 'coding' ? '기다리지 않고 바로 끄기' : `${st.mode === '3d' ? '3D' : '2D'} 작업을 중단하고 코딩으로`}</button>
        )}
        {st.studio.running && (here
          ? <p><a className="dl-button" href={st.studio.url} target="_blank" rel="noreferrer">3D 스튜디오 열기</a></p>
          : <p className="tm-help">3D 스튜디오 화면은 이 맥에서만 열립니다: {st.studio.url}</p>)}
      </section>
    </div>
  );
}
