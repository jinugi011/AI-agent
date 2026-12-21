import { useCallback, useEffect, useState } from 'react';
import { post3d } from './Storage3D';

/** 다른 에셋(만들어 둔 모델 · 올린 FBX/GLB)의 뼈대와 동작을 이 모델에 옮긴다 */
export default function CopyRig({ apiBase, busy, rigged, self, onCopy }) {
  const [open, setOpen] = useState(false);
  const [assets, setAssets] = useState([]);
  const [models, setModels] = useState([]);
  const [from, setFrom] = useState('');
  const [mode, setMode] = useState('rig');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);

  const load = useCallback(async () => {
    const get = async (p) => { const r = await fetch(`${apiBase}/api/model3d/${p}`); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); };
    try {
      const [a, m] = await Promise.all([get('assets'), get('models')]);
      setAssets(a.assets); setModels(m.models.filter((x) => x.kind !== 'model'));
    } catch (e) { setError(`원본 목록을 불러오지 못했습니다: ${e.message}`); }
  }, [apiBase]);
  useEffect(() => { if (open) load(); }, [open, load]);

  const upload = async (f) => {
    if (!f) return;
    if (!/\.(fbx|glb)$/i.test(f.name)) { setError('FBX · GLB 파일만 쓸 수 있습니다.'); return; }
    if (f.size > 250 * 1024 * 1024) { setError('파일은 250MB 까지 쓸 수 있습니다.'); return; }
    setReading(true); setError(''); setNote('');
    try {
      const r = await fetch(`${apiBase}/api/model3d/assets?name=${encodeURIComponent(f.name)}`, { method: 'POST', body: f });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
      await load(); setFrom(d.id);
      setNote(`'${d.name}' 에서 뼈 ${d.bones}개, 동작 ${d.clips.length}개를 읽었습니다.`);
    } catch (e) { setError(`읽지 못했습니다: ${e.message}`); } finally { setReading(false); }
  };
  const asset = assets.find((a) => a.id === from);
  const forget = async () => {
    if (!window.confirm(`가져온 원본 '${asset.name}' 을(를) 목록에서 지울까요?\n이미 옮긴 모델은 그대로 남습니다.`)) return;
    try { await post3d(apiBase, `assets/${asset.id}/delete`); setFrom(''); setNote(''); await load(); } catch (e) { setError(e.message); }
  };
  const mine = Object.values(self ?? {});
  const others = models.filter((m) => !mine.some((p) => p.endsWith(`/${m.path}`)));
  return (
    <details className="m3-copy" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>기존 에셋에서 리깅 · 동작 복사</summary>
      <p className="tm-help">사람형 캐릭터의 뼈대와 모든 동작을 이 모델의 체형에 맞춰 옮깁니다. {rigged ? '1분 안에 끝나고, 지금 결과는 그대로 남습니다.' : '리깅을 먼저 하고 이어서 옮깁니다.'}</p>
      {error && <div className="aw-error" role="alert">{error}</div>}
      <label className="field"><span>원본</span>
        <select value={from} onChange={(e) => { setFrom(e.target.value); setNote(''); }}>
          <option value="">고르세요</option>
          {assets.length > 0 && <optgroup label="가져온 에셋">{assets.map((a) => <option key={a.id} value={a.id}>{a.name} — 뼈 {a.bones} · 동작 {a.clips.length}</option>)}</optgroup>}
          {others.length > 0 && <optgroup label="만들어 둔 모델">{others.map((m) => <option key={m.path} value={m.path}>{m.title} ({m.kind === 'animated' ? '동작 있음' : '리깅만'})</option>)}</optgroup>}
        </select></label>
      <div className="m3-bar">
        <label className="m3-open secondary"><input type="file" accept=".fbx,.glb" disabled={reading} onChange={(e) => { upload(e.target.files[0]); e.target.value = ''; }} />{reading ? '뼈대와 동작을 읽는 중…' : 'FBX · GLB 파일 가져오기'}</label>
        {asset && <button type="button" className="secondary aw-small m3-delete" onClick={forget}>목록에서 지우기</button>}
      </div>
      {note && <p className="tm-help" role="status">{note}</p>}
      <label className="field"><span>무엇을</span>
        <select value={mode} onChange={(e) => setMode(e.target.value)}>
          <option value="rig">뼈대까지 — 원본과 같은 뼈 이름 · 구조 (같은 게임 애니메이터에 쓸 때)</option>
          <option value="motion">동작만 — 이 모델의 뼈대는 그대로</option></select></label>
      <button type="button" disabled={busy || reading || !from} onClick={() => onCopy(from, mode)}>복사해서 새 결과 만들기</button>
    </details>
  );
}
