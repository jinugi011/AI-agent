import { useCallback, useEffect, useState } from 'react';

const STATUS = { queued: '대기 중', preparing: '준비 중', running: '진행 중', done: '완료', error: '실패', cancelled: '취소됨' };
const LOOK = { done: 'passed', error: 'failed', running: 'running', preparing: 'queued', queued: 'queued' };
// 컷신은 초: 5초가 넘으면 5초씩 이어 만든다 (최대 30초)
const LENGTH = { cutscene: [[2, '2초'], [3.4, '3.4초'], [5, '5초'], [10, '10초 (5초 × 2)'], [15, '15초 (5초 × 3)'], [20, '20초 (5초 × 4)'], [30, '30초 (5초 × 6)']], sprite: [[17, '0.7초'], [33, '1.4초'], [49, '2초'], [81, '3.4초']] };
// 이 맥(M3 Max)에서 잰 대략의 시간 (분): 길이 · 화면에 따라
const GUESS = { cutscene: { 2: 6, 3.4: 12, 5: 22, 10: 45, 15: 68, 20: 90, 30: 135 }, sprite: { 17: 2, 33: 3, 49: 4, 81: 11 } };
// 일러스트 한 장에 드는 대략의 시간 (분, 이 맥에서 1104×1472 를 잰 값)
const PAINT = { draft: 3, high: 15, best: 30 };
const KINDS = { cutscene: '컷신', sprite: '스프라이트', illust: '일러스트' };
const active = (j) => ['queued', 'preparing', 'running'].includes(j.status);
const time = (s) => (s >= 60 ? `${Math.floor(s / 60)}분 ${Math.round(s % 60)}초` : `${Math.round(s)}초`);
const who = (s) => (s?.startsWith('mcp:') ? ` · ${/claude/i.test(s) ? 'Claude' : '외부 AI'} 가 시작` : s === 'ide' ? ' · 플러그인에서 시작' : '');
const post = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/** 2D: 게임 컷신(장면 영상) · 캐릭터 스프라이트 시트 (Wan 2.2 TI2V-5B) · 일러스트 (Qwen-Image-2512) */
export default function Anim2D({ apiBase }) {
  const [list, setList] = useState(null);
  const [opts, setOpts] = useState({ moves: [], shapes: [], cameras: [], uses: [], styles: [], qualities: [], picture_shapes: [] });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [file, setFile] = useState(null);
  const [thumb, setThumb] = useState('');
  const [over, setOver] = useState(false);
  const [form, setForm] = useState({ kind: 'cutscene', prompt: '', name: '', shape: 'wide', camera: 'static', move: 'idle', frames: 33, seconds: 5, cells: 12, cell: 256, pixel: 0, use: 'character', style: 'anime', quality: 'draft', pshape: '', count: 2, avoid: '', strength: 0.6 });
  const [picked, setPicked] = useState('');

  const call = useCallback(async (path, options) => {
    const r = await fetch(`${apiBase}${path}`, options);
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
    return d;
  }, [apiBase]);
  const load = useCallback(() => call('/api/anim2d/jobs').then(setList).catch((e) => setError(`상태를 불러오지 못했습니다: ${e.message}`)), [call]);
  useEffect(() => { load(); const t = setInterval(load, 3000); return () => clearInterval(t); }, [load]);
  useEffect(() => { call('/api/anim2d/moves').then(setOpts).catch(() => {}); }, [call]);

  const choose = useCallback((f) => {
    if (!f) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(f.type)) { setError('PNG · JPG · WebP 그림만 쓸 수 있습니다.'); return; }
    if (f.size > 25 * 1024 * 1024) { setError('그림은 25MB 까지 쓸 수 있습니다.'); return; }
    setError(''); setFile(f);
  }, []);
  useEffect(() => {
    if (!file) { setThumb(''); return undefined; }
    const u = URL.createObjectURL(file);
    setThumb(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);
  useEffect(() => {
    const paste = (e) => { const f = [...(e.clipboardData?.files ?? [])][0]; if (f) { e.preventDefault(); choose(f); } };
    window.addEventListener('paste', paste);
    return () => window.removeEventListener('paste', paste);
  }, [choose]);

  const act = async (fn) => {
    setBusy(true); setError('');
    try { await fn(); } catch (e) { setError(e.message); } finally { setBusy(false); load(); }
  };
  const set = (k, num) => (e) => setForm({ ...form, [k]: num ? +e.target.value : e.target.value });
  const cut = form.kind === 'cutscene';
  const ill = form.kind === 'illust';
  const kind = (k) => setForm({ ...form, kind: k });

  const submit = (e) => {
    e.preventDefault();
    if (ill && !form.prompt.trim()) { setError('그릴 그림을 설명하세요.'); return; }
    if (!cut && !ill && !file) { setError('캐릭터 그림을 고르세요.'); return; }
    if (cut && !form.prompt.trim()) { setError('장면에서 무슨 일이 일어나는지 적으세요.'); return; }
    act(async () => {
      const { pshape, use: u, style, quality, count, avoid, strength, ...rest } = form;
      const body = ill
        ? { kind: 'illust', prompt: form.prompt, name: form.name, use: u, style, quality, count, avoid, ...(pshape ? { shape: pshape } : {}), ...(file ? { strength } : {}) }
        : rest;
      if (ill) { /* 그림 설정만 보낸다 */ } else if (cut) { delete body.move; delete body.cells; delete body.cell; delete body.pixel; delete body.frames; } else { delete body.shape; delete body.camera; delete body.seconds; }
      if (file) {
        body.image_id = (await call('/api/model3d/images', { method: 'POST', body: file })).image_id;
        body.name = form.name || file.name.replace(/\.[^.]+$/, '');
      }
      setPicked((await call('/api/anim2d/jobs', post(body))).id);
    });
  };

  const jobs = list?.jobs ?? [];
  const working = jobs.some(active);
  const job = jobs.find((j) => j.id === picked) ?? jobs[0];
  const len = cut ? form.seconds : form.frames;
  const guess = ill ? PAINT[form.quality] * form.count : GUESS[form.kind][len] && Math.round(GUESS[form.kind][len] * (cut && form.shape === 'small' ? 0.55 : 1));
  const use = opts.uses.find((u) => u.id === form.use);

  return (
    <div className="aw-grid tm-grid">
      {error && <div className="aw-error" role="alert">{error}</div>}
      {list && !list.installed && <div className="aw-error">2D 영상 엔진(mlx-gen)이 설치되어 있지 않습니다 (~/anim2d).</div>}
      <section className="panel aw-card">
        <div className="panel-header"><h3>새로 만들기</h3><span>Qwen4 · 3D 스튜디오는 꺼집니다</span></div>
        <form className="aw-form" onSubmit={submit}>
          <div className="aw-row" role="group" aria-label="종류">
            {[['illust', '일러스트 (그림)'], ['cutscene', '컷신 (장면 영상)'], ['sprite', '캐릭터 동작 (스프라이트)']].map(([id, label]) => (
              <button key={id} type="button" aria-pressed={form.kind === id} className={form.kind === id ? '' : 'secondary'} onClick={() => kind(id)}>{label}</button>))}
          </div>
          <label className={`m3-drop${over ? ' over' : ''}`}
            onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
            onDrop={(e) => { e.preventDefault(); setOver(false); choose(e.dataTransfer.files[0]); }}>
            <input type="file" accept="image/png,image/jpeg,image/webp" onChange={(e) => { choose(e.target.files[0]); e.target.value = ''; }} />
            {thumb ? <img src={thumb} alt="고른 그림" /> : <span>{ill ? '다시 그릴 그림 (선택) — 스케치 · 러프 · 예전 그림' : cut ? '첫 장면 그림 (선택) — 끌어다 놓기 · 고르기 · 붙여넣기' : '캐릭터 그림 — 끌어다 놓기 · 고르기 · 붙여넣기'}</span>}
            <small>{file ? file.name : ill ? '비우면 글만으로 그립니다. 그림을 주면 그 구도를 살려 다시 그립니다' : cut ? '비우면 글만으로 장면을 그립니다. 그림을 주면 그 그림체 그대로 움직입니다' : '한 캐릭터, 전신, 옆이나 비스듬한 앞모습이 가장 잘 됩니다'}</small>
          </label>
          {file && <button type="button" className="secondary aw-small" onClick={() => setFile(null)}>그림 빼기</button>}
          <label className="field"><span>{ill ? '그림 설명 (영어로 자세히 쓸수록 좋습니다)' : cut ? '장면 설명 (영어로 쓰면 더 정확합니다)' : '더할 설명 (선택, 영어 권장)'}</span>
            <textarea rows={ill ? 6 : 4} maxLength={ill ? 2000 : 1000} value={form.prompt} onChange={set('prompt')}
              placeholder={ill ? 'A young swordswoman with long silver hair and violet eyes, red hooded cape over leather armor, holding a glowing rune sword, determined expression, standing on a windy cliff at sunset.' : cut ? 'The swordsman in black draws his glowing blue sword as red lanterns flicker; embers drift in the night wind.' : 'swings the spear overhead'} />
            {ill && <small>누가 · 옷차림 · 자세 · 표정 · 장소 · 빛 · 카메라 각도를 적으면 그대로 따릅니다. 여러 인물과 복잡한 구도도 됩니다.</small>}
            {cut && <small>한 장면 안에서 일어나는 일을 적으세요 (장면 바꿈 없이 한 번에 찍은 영상).</small>}</label>
          <label className="field"><span>이름</span><input value={form.name} maxLength={60} onChange={set('name')} placeholder="비우면 자동으로 정합니다" /></label>
          {ill ? (
            <>
              <div className="aw-row">
                <label className="field"><span>게임 용도</span><select value={form.use} onChange={set('use')}>{opts.uses.map((u) => <option key={u.id} value={u.id}>{u.label}</option>)}</select></label>
                <label className="field"><span>그림체</span><select value={form.style} onChange={set('style')}>{opts.styles.map((u) => <option key={u.id} value={u.id}>{u.label}</option>)}</select></label>
              </div>
              <div className="aw-row">
                <label className="field"><span>화면</span><select value={form.pshape} onChange={set('pshape')}>
                  <option value="">용도에 맞게{use ? ` (${opts.picture_shapes.find((p) => p.id === use.shape)?.label ?? use.shape})` : ''}</option>
                  {opts.picture_shapes.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select></label>
                <label className="field"><span>품질</span><select value={form.quality} onChange={set('quality')}>{opts.qualities.map((q) => <option key={q.id} value={q.id} disabled={q.id === 'draft' && !opts.draft_ready}>{q.label}</option>)}</select></label>
                <label className="field"><span>시안</span><select value={form.count} onChange={set('count', true)}>{[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n}장</option>)}</select></label>
              </div>
              <label className="field"><span>넣지 말 것 (선택, 영어)</span><input value={form.avoid} maxLength={500} onChange={set('avoid')} placeholder="hat, blood, extra people" /></label>
              {file && <label className="field"><span>바꿀 정도 {form.strength}</span><input type="range" min={0.1} max={1} step={0.05} value={form.strength} onChange={set('strength', true)} /></label>}
              {use?.cutout && <small className="tm-help">배경을 지운 투명 PNG 도 함께 만듭니다.</small>}
              {opts.image_ready === false && <div className="aw-error">일러스트 모델(Qwen-Image-2512)을 아직 받지 않았습니다.</div>}
            </>
          ) : cut ? (
            <div className="aw-row">
              <label className="field"><span>화면</span><select value={form.shape} onChange={set('shape')}>{opts.shapes.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select></label>
              <label className="field"><span>카메라</span><select value={form.camera} onChange={set('camera')}>{opts.cameras.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select></label>
            </div>
          ) : (
            <label className="field"><span>동작</span><select value={form.move} onChange={set('move')}>{opts.moves.map((m) => <option key={m.id} value={m.id}>{m.label}{m.loop ? ' · 반복' : ''}</option>)}</select></label>
          )}
          {!ill && <div className="aw-row">
            <label className="field"><span>길이</span><select value={len} onChange={set(cut ? 'seconds' : 'frames', true)}>{LENGTH[form.kind].map(([n, l]) => <option key={n} value={n}>{l}</option>)}</select></label>
            {!cut && <label className="field"><span>시트 장 수</span><select value={form.cells} onChange={set('cells', true)}>{[8, 12, 16, 24, 0].map((n) => <option key={n} value={n}>{n || '전부'}</option>)}</select></label>}
          </div>}
          {!cut && !ill && (
            <div className="aw-row">
              <label className="field"><span>칸 크기</span><select value={form.cell} onChange={set('cell', true)}>{[128, 256, 384, 512].map((n) => <option key={n} value={n}>{n}px</option>)}</select></label>
              <label className="field"><span>픽셀아트</span><select value={form.pixel} onChange={set('pixel', true)}>{[[0, '끔'], [32, '32px'], [48, '48px'], [64, '64px'], [96, '96px'], [128, '128px']].map(([n, l]) => <option key={n} value={n}>{l}</option>)}</select></label>
            </div>)}
          <button type="submit" disabled={busy || !list?.installed}>{busy ? '보내는 중…' : `${working ? '대기열에 넣기' : '만들기'}${guess ? ` (약 ${guess}분)` : ''}`}</button>
        </form>
      </section>

      <section className="panel aw-card">
        {jobs.length > 0 && (
          <ul className="aw-list m3-scroll" tabIndex={0} aria-label="만든 2D 작업">
            {jobs.map((j) => (
              <li key={j.id} className={j.id === job.id ? 'selected' : ''}>
                <button type="button" className="aw-link" onClick={() => setPicked(j.id)}><strong>{j.title}</strong><small>{KINDS[j.kind] ?? j.kind} · {time(j.elapsed)}</small></button>
                <span className={`aw-status ${LOOK[j.status] ?? ''}`}>{STATUS[j.status]}</span>
              </li>))}
          </ul>)}
        {job ? <Result key={job.id} job={job} apiBase={apiBase} busy={busy}
            onCancel={() => act(() => call(`/api/anim2d/jobs/${job.id}/cancel`, { method: 'POST' }))}
            onDelete={() => { if (window.confirm(`'${job.title}' 을(를) 지울까요? 영상과 그림 파일도 함께 지웁니다.`)) act(async () => { await call(`/api/anim2d/jobs/${job.id}/delete`, { method: 'POST' }); setPicked(''); }); }}
            onSheet={(body) => act(() => call(`/api/anim2d/jobs/${job.id}/sheet`, post(body)))}
            onContinue={(body) => act(async () => setPicked((await call('/api/anim2d/jobs', post({ kind: 'cutscene', from_job: job.id, ...body }))).id))}
            onAgain={(body, from) => act(async () => {
              if (from) body.image_id = (await call('/api/model3d/images', { method: 'POST', body: await (await fetch(from)).blob() })).image_id;
              setPicked((await call('/api/anim2d/jobs', post(body))).id);
            })} />
          : <p className="aw-empty">{list ? '아직 만든 2D 작업이 없습니다.' : '불러오는 중…'}</p>}
      </section>
    </div>
  );
}

function Result({ job, apiBase, busy, onCancel, onDelete, onSheet, onContinue, onAgain }) {
  const f = (n) => job.files[n] && `${apiBase}${job.files[n]}`;
  const [next, setNext] = useState({ prompt: '', camera: job.settings?.camera || 'static', seconds: 5 });
  const [sheet, setSheet] = useState({ cells: job.sheet?.cells ?? 12, cell: job.sheet?.cell ?? 256, pixel: job.sheet?.pixel ?? 0, fps: job.sheet?.fps ?? 12 });
  const cut = job.kind === 'cutscene';
  const video = f('full.mp4') || f('clip.mp4');
  if (job.kind === 'illust') return <Illust job={job} f={f} busy={busy} onCancel={onCancel} onDelete={onDelete} onAgain={onAgain} />;
  return (
    <>
      <div className="panel-header"><h3>{job.title}</h3><span className={`aw-status ${LOOK[job.status] ?? ''}`}>{STATUS[job.status]}</span></div>
      <p className="tm-help">{cut ? '컷신' : '스프라이트'} · {job.settings?.width}×{job.settings?.height} · {cut && job.settings?.seconds ? `${job.settings.seconds}초${job.settings.parts?.length > 1 ? ` (${job.settings.parts.length}구간)` : ''}` : `${job.settings?.frames}장`} · {time(job.elapsed)}{who(job.source)}
        {active(job) && job.message && ` · ${job.message}`}</p>
      {active(job) && job.percent > 0 && <progress className="a2-progress" max={100} value={job.percent} />}
      {job.error && <div className="aw-error">{job.error}</div>}
      {cut && video && <video className="a2-video" src={`${video}?v=${job.elapsed}`} controls loop playsInline poster={f('poster.png') || undefined} />}
      {!cut && f('preview.gif') && <img className="a2-gif" src={`${f('preview.gif')}?v=${job.made?.count}-${job.sheet?.cell}-${job.sheet?.pixel}`} alt="움직임 미리보기" />}
      {!cut && f('sheet.png') && <img className="a2-sheet" src={`${f('sheet.png')}?v=${job.made?.count}-${job.sheet?.cell}-${job.sheet?.pixel}`} alt="스프라이트 시트" />}
      {!video && f('picture.png') && <img className="m3-picture" src={f('picture.png')} alt="첫 장면" />}
      <div className="m3-bar">
        {cut ? (
          <>
            {f('full.mp4') && <a className="dl-button" href={f('full.mp4')}>이어 붙인 영상 받기</a>}
            {f('clip.mp4') && <a className={f('full.mp4') ? 'dl-button secondary' : 'dl-button'} href={f('clip.mp4')}>{f('full.mp4') ? '이번 부분만' : '영상 받기 (mp4)'}</a>}
          </>
        ) : (
          <>
            {f('sheet.png') && <a className="dl-button" href={f('sheet.png')}>시트 PNG</a>}
            {f('sheet.json') && <a className="dl-button secondary" href={f('sheet.json')}>시트 JSON</a>}
            {f('clip.mp4') && <a className="dl-button secondary" href={f('clip.mp4')}>원본 영상</a>}
          </>)}
      </div>
      {!cut && job.made?.count > 0 && <p className="tm-help">프레임 PNG {job.made.count}장: {job.folder}/frames</p>}
      {active(job) && <div className="m3-bar"><button type="button" className="secondary aw-small" onClick={onCancel}>{job.status === 'queued' ? '대기 취소' : '멈추기'}</button></div>}
      {!active(job) && cut && job.status === 'done' && (
        <div className="aw-form a2-more">
          <strong>마지막 장면에서 이어 만들기</strong>
          <textarea rows={2} maxLength={1000} value={next.prompt} onChange={(e) => setNext({ ...next, prompt: e.target.value })} placeholder="What happens next, in English" />
          <div className="m3-bar">
            <select aria-label="카메라" value={next.camera} onChange={(e) => setNext({ ...next, camera: e.target.value })}>
              {[['static', '고정'], ['push_in', '다가가기'], ['pull_out', '물러나기'], ['pan_left', '왼쪽으로'], ['pan_right', '오른쪽으로'], ['orbit', '돌기'], ['handheld', '손으로 든 듯']].map(([id, l]) => <option key={id} value={id}>{l}</option>)}</select>
            <select aria-label="길이" value={next.seconds} onChange={(e) => setNext({ ...next, seconds: +e.target.value })}>{LENGTH.cutscene.map(([n, l]) => <option key={n} value={n}>{l}</option>)}</select>
            <button type="button" className="secondary aw-small" disabled={busy || !next.prompt.trim()} onClick={() => onContinue(next)}>이어 만들기</button>
          </div>
        </div>)}
      {!active(job) && !cut && f('clip.mp4') && (
        <div className="m3-bar"><strong>시트 다시</strong>
          <select aria-label="장 수" value={sheet.cells} onChange={(e) => setSheet({ ...sheet, cells: +e.target.value })}>{[8, 12, 16, 24, 0].map((n) => <option key={n} value={n}>{n ? `${n}장` : '전부'}</option>)}</select>
          <select aria-label="칸 크기" value={sheet.cell} onChange={(e) => setSheet({ ...sheet, cell: +e.target.value })}>{[128, 256, 384, 512].map((n) => <option key={n} value={n}>{n}px</option>)}</select>
          <select aria-label="픽셀아트" value={sheet.pixel} onChange={(e) => setSheet({ ...sheet, pixel: +e.target.value })}>{[[0, '픽셀아트 끔'], [32, '32px'], [48, '48px'], [64, '64px'], [96, '96px'], [128, '128px']].map(([n, l]) => <option key={n} value={n}>{l}</option>)}</select>
          <select aria-label="재생 속도" value={sheet.fps} onChange={(e) => setSheet({ ...sheet, fps: +e.target.value })}>{[8, 10, 12, 15, 24].map((n) => <option key={n} value={n}>{n} fps</option>)}</select>
          <button type="button" className="secondary aw-small" disabled={busy} onClick={() => onSheet(sheet)}>다시 만들기 (몇 초)</button>
        </div>)}
      {!active(job) && <div className="m3-bar"><button type="button" className="secondary aw-small m3-delete" onClick={onDelete}>지우기</button></div>}
    </>
  );
}

/** 일러스트 결과: 시안 여러 장, 투명 PNG, 같은 설정으로 다시 */
function Illust({ job, f, busy, onCancel, onDelete, onAgain }) {
  const s = job.settings ?? {};
  const images = job.made?.images ?? [];
  // 고른 시안은 그 그림을 넣어 구도를 지키며 고품질로 다시 그린다 (같은 씨앗만으로는 빠른 모드와 모습이 달라진다)
  const again = (from) => onAgain({
    kind: 'illust', prompt: s.description, name: job.title, use: s.use, style: s.style, quality: s.quality, count: s.count, avoid: s.avoid ?? '',
    width: s.width, height: s.height, ...(from ? { count: 1, quality: 'high', strength: 0.35, name: `${job.title} 고품질` } : {}),
  }, from);
  return (
    <>
      <div className="panel-header"><h3>{job.title}</h3><span className={`aw-status ${LOOK[job.status] ?? ''}`}>{STATUS[job.status]}</span></div>
      <p className="tm-help">일러스트 · {s.width}×{s.height} · {s.style} · {s.quality} · {s.count}장 · {time(job.elapsed)}{who(job.source)}
        {active(job) && job.message && ` · ${job.message}`}</p>
      {active(job) && job.percent > 0 && <progress className="a2-progress" max={100} value={job.percent} />}
      {job.error && <div className="aw-error">{job.error}</div>}
      {job.made?.cutout_error && <div className="aw-error">배경 지우기 실패: {job.made.cutout_error}</div>}
      <div className="a2-gallery">
        {images.map((im, i) => {
          const cut = f(`cutout_${i + 1}.png`);
          return (
            <figure key={im.file}>
              <a href={f(im.file)} target="_blank" rel="noreferrer"><img src={cut || f(im.file)} alt={`시안 ${i + 1}`} className={cut ? 'a2-cut' : ''} /></a>
              <figcaption className="m3-bar">
                <a className="dl-button" href={f(im.file)}>PNG</a>
                {cut && <a className="dl-button secondary" href={cut}>투명 PNG</a>}
                {!active(job) && s.quality === 'draft' && <button type="button" className="secondary aw-small" disabled={busy} onClick={() => again(f(im.file))} title="이 시안의 구도를 지키며 20단계로 다시 그립니다 (약 15분)">이걸로 고품질</button>}
              </figcaption>
            </figure>);
        })}
      </div>
      {!active(job) && f('picture.png') && <p className="tm-help">다시 그린 원본 그림이 있습니다 (바꿀 정도 {s.strength}).</p>}
      {images.length > 0 && <p className="tm-help">파일: {job.folder}</p>}
      {active(job) && <div className="m3-bar"><button type="button" className="secondary aw-small" onClick={onCancel}>{job.status === 'queued' ? '대기 취소' : '멈추기'}</button></div>}
      {!active(job) && (
        <div className="m3-bar">
          {s.description && <button type="button" className="secondary aw-small" disabled={busy} onClick={() => again()}>같은 설정으로 새 시안</button>}
          <button type="button" className="secondary aw-small m3-delete" onClick={onDelete}>지우기</button>
        </div>)}
    </>
  );
}
