import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { BulkBar, StorageBar, post3d, toggle } from './Storage3D';

const Viewer3D = lazy(() => import('./Viewer3D'));
const KIND = { animated: '동작', rigged: '리깅', model: '3D 모델' };
const mb = (n) => `${(n / 1048576).toFixed(1)}MB`;
const when = (t) => new Date(t * 1000).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** 만들어 둔 3D 모델 모두 보기 + 내 GLB 열어 보기 */
export default function ModelViewer({ apiBase }) {
  const [list, setList] = useState(null);
  const [error, setError] = useState('');
  const [picked, setPicked] = useState(null); // { path } 또는 { file }
  const [checked, setChecked] = useState(() => new Set());
  const [wiped, setWiped] = useState(0);

  const load = useCallback(async () => {
    try {
      const r = await fetch(`${apiBase}/api/model3d/models`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const { models } = await r.json();
      setList(models); setError('');
      setPicked((p) => (p?.file || models.some((m) => m.path === p?.path) ? p : models[0] ? { path: models[0].path } : null));
    } catch (e) { setError(`목록을 불러오지 못했습니다: ${e.message}`); }
  }, [apiBase]);
  useEffect(() => { load(); }, [load]);

  const open = (f) => {
    if (!f) return;
    if (!/\.glb$/i.test(f.name)) { setError('GLB 파일만 열 수 있습니다.'); return; }
    setError(''); setPicked({ file: f });
  };
  const remove = async (m) => {
    if (!window.confirm(`'${m.title}' ${KIND[m.kind]} (${mb(m.size)}) 을(를) 지울까요?${m.kind === 'model' ? '\n이 모델로 다시 정리하거나 이어 만들 수 없게 됩니다.' : ''}`)) return;
    try {
      await post3d(apiBase, 'delete-model', { path: m.path });
      setWiped((n) => n + 1);
      await load();
    } catch (e) { setError(`지우지 못했습니다: ${e.message}`); }
  };
  const reveal = () => post3d(apiBase, 'open-folder', { path: current.path }).catch((e) => setError(e.message));
  const current = list?.find((m) => m.path === picked?.path);
  const url = current && `${apiBase}/api/model3d/models/${current.path.split('/').map(encodeURIComponent).join('/')}?v=${current.time}`;
  return (
    <div className="aw-grid m3-page" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); open(e.dataTransfer.files[0]); }}>
      {error && <div className="aw-error" role="alert">{error}</div>}
      <StorageBar apiBase={apiBase} stamp={`${wiped}/${list?.length}`} onError={setError} />
      <section className="panel aw-card">
        <div className="panel-header"><h3>모델</h3><button type="button" className="secondary aw-small" onClick={load}>새로고침</button></div>
        <label className="m3-open secondary"><input type="file" accept=".glb" onChange={(e) => { open(e.target.files[0]); e.target.value = ''; }} />내 GLB 파일 열기 (끌어다 놓아도 됩니다)</label>
        {list?.length > 0 && <BulkBar apiBase={apiBase} field="models" what="모델" ids={list.map((m) => m.path)} checked={checked} setChecked={setChecked}
          onError={setError} onDone={() => { setWiped((n) => n + 1); load(); }} />}
        <div className="m3-scroll tall" tabIndex={0} aria-label="만든 모델">
        {Object.entries(KIND).map(([kind, label]) => {
          const items = (list ?? []).filter((m) => m.kind === kind);
          return items.length > 0 && (
            <div key={kind}><h4>{label}</h4>
              <ul className="aw-list">
                {items.map((m) => (
                  <li key={m.path} className={m.path === picked?.path ? 'selected' : ''}>
                    <input type="checkbox" aria-label={`${m.title} ${label} 고르기`} checked={checked.has(m.path)} onChange={() => setChecked(toggle(checked, m.path))} />
                    <button type="button" className="aw-link" title={m.path} onClick={() => setPicked({ path: m.path })}><strong>{m.title}</strong><small>{when(m.time)} · {mb(m.size)}</small></button>
                    <button type="button" className="secondary aw-small m3-delete" aria-label={`${m.title} 지우기`} onClick={() => remove(m)}>지우기</button>
                  </li>))}
              </ul></div>);
        })}
        </div>
        {list?.length === 0 && <p className="aw-empty">아직 만든 모델이 없습니다. ‘3D 만들기’에서 만들거나 GLB 파일을 여세요.</p>}
      </section>
      <section className="panel aw-card">
        {picked?.file || url ? (
          <>
            <Suspense fallback={<p className="aw-empty">불러오는 중…</p>}>
              <Viewer3D tall url={url} file={picked.file} name={picked.file?.name ?? current.title} /></Suspense>
            {url && <div className="m3-bar"><button type="button" className="secondary aw-small" onClick={reveal}>📁 이 파일을 폴더에서 보기</button><a className="dl-button" href={url}>GLB 받기</a></div>}
          </>
        ) : <p className="aw-empty">{list || error ? '볼 모델을 고르세요.' : '불러오는 중…'}</p>}
      </section>
    </div>
  );
}
