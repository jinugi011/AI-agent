import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import CopyRig from './CopyRig';
import { BulkBar, StorageBar, toggle } from './Storage3D';

const Viewer3D = lazy(() => import('./Viewer3D'));
const STEP = { picture: '그림', model: '3D · 텍스처', finished: '정리', rigged: '리깅', animated: '동작', copied: '리깅·동작 복사' };
const STATUS = { queued: '대기 중', preparing: '준비 중', running: '진행 중', done: '완료', error: '실패', cancelled: '취소됨' };
const LOOK = { done: 'passed', error: 'failed', running: 'running', preparing: 'queued', queued: 'queued' };
const BONES = [['full', '정밀 — 손가락 마디까지 (약 52개)'], ['knuckles', '보통 — 손가락마다 1개 (약 32개)'], ['body', '간단 — 손가락 없이 (약 22개)']];
const DETAIL = [['light', '가볍게 (1만 면)'], ['game', '게임용 (2만 면)'], ['more', '정밀하게 (4만 면)'], ['high', '고정밀 (5만 면 + 표면 다듬기)'], ['hero', '얼굴 정밀 (얼굴을 따로 · 오래 걸림)']];
const TEXTURE = [[1024, '1024 (가볍게)'], [2048, '2048 (기본)'], [4096, '4096 (선명하게)']];
const options = (list) => list.map(([id, label]) => <option key={id} value={id}>{label}</option>);
export const MOVES = [['idle', '대기'], ['idle_restless', '대기 (두리번)'], ['walk', '걷기'], ['walk_woman', '걷기 (여성)'], ['run', '달리기'], ['sprint', '전력 질주'], ['jump', '점프'],
  ['fight_stance', '전투 자세'], ['punch', '주먹 (훅)'], ['punch_b', '주먹 (잽)'], ['one_two', '원투'], ['punch_combo', '연타'], ['kick', '발차기'], ['hit_react', '맞기'], ['death', '쓰러짐'], ['death_2', '쓰러짐 2 (무릎 꿇고)'], ['roll', '구르기'],
  ['sneak', '살금살금'], ['crouch_sneak', '웅크려 걷기'], ['strafe_left', '왼쪽 옆걸음'], ['strafe_right', '오른쪽 옆걸음'], ['zombie_walk', '좀비 걷기'],
  ['wave', '손 흔들기'], ['sit', '앉기'], ['cheer', '환호'], ['dance', '춤'], ['robot_dance', '로봇 춤']];
/** 한 파일에 여러 동작 (클립마다 따로) */
const MOVE_SETS = [['basic', '묶음: 기본 4개 (대기·걷기·달리기·점프)'], ['combat', '묶음: 전투 10개 (자세·이동·공격·맞기·쓰러짐·구르기)'], ['npc', '묶음: NPC 6개 (대기·걷기·인사·앉기·환호)'], ['all', '묶음: 모든 동작 (27개)']];
const TARGET = [['', '직접 고르기'], ['mobile', '모바일 (캐릭터 1만 · 물건 4천 면, 1024)'], ['pc', 'PC · 콘솔 (캐릭터 2만5천 · 물건 1만2천 면, 2048)'], ['hero', '주인공 · 컷신 (5만 면, 4096)'], ['toon', '카툰 렌더링 (표면 다듬기 · 캐릭터 4만 · 물건 2만 면, 4096)']];
const moveOptions = <><optgroup label="동작 묶음">{options(MOVE_SETS)}</optgroup><optgroup label="동작 하나">{options(MOVES)}</optgroup></>;
const who = (s) => (s?.startsWith('mcp:') ? ` · ${/claude/i.test(s) ? 'Claude' : '외부 AI'} 가 시작` : s === 'ide' ? ' · 플러그인에서 시작' : '');
const active = (j) => ['queued', 'preparing', 'running'].includes(j.status);
const time = (s) => (s >= 60 ? `${Math.floor(s / 60)}분 ${Math.round(s % 60)}초` : `${Math.round(s)}초`);

/** 그림이나 글로 3D 모델 만들기: 텍스처 → 정리 → 리깅 → 동작 */
export default function Model3D({ apiBase }) {
  const [st, setSt] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [from, setFrom] = useState('image');
  const [file, setFile] = useState(null);
  const [thumb, setThumb] = useState('');
  const [over, setOver] = useState(false);
  const [form, setForm] = useState({ prompt: '', name: '', kind: 'character', up_to: 'rigged', detail: 'game', texture_size: 2048, bone_names: 'numbered', rig_detail: 'full', target: '', moves: 'idle', in_place: true });
  const [picked, setPicked] = useState('');
  const [checked, setChecked] = useState(() => new Set());
  const [wiped, setWiped] = useState(0);

  const call = useCallback(async (path, options) => {
    const r = await fetch(`${apiBase}${path}`, options);
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
    return d;
  }, [apiBase]);
  const load = useCallback(() => call('/api/mode').then(setSt).catch((e) => setError(`상태를 불러오지 못했습니다: ${e.message}`)), [call]);
  useEffect(() => { load(); const t = setInterval(load, 3000); return () => clearInterval(t); }, [load]);

  const choose = useCallback((f) => {
    if (!f) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(f.type)) { setError('PNG · JPG · WebP 그림만 쓸 수 있습니다.'); return; }
    if (f.size > 25 * 1024 * 1024) { setError('그림은 25MB 까지 쓸 수 있습니다.'); return; }
    setError(''); setFrom('image'); setFile(f);
  }, []);
  useEffect(() => {
    if (!file) { setThumb(''); return undefined; }
    const u = URL.createObjectURL(file);
    setThumb(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);
  useEffect(() => { // 화면 어디서나 ⌘V 로 그림 붙여넣기
    const paste = (e) => { const f = [...(e.clipboardData?.files ?? [])][0]; if (f) { e.preventDefault(); choose(f); } };
    window.addEventListener('paste', paste);
    return () => window.removeEventListener('paste', paste);
  }, [choose]);

  const act = async (fn) => {
    setBusy(true); setError('');
    try { await fn(); } catch (e) { setError(e.message); } finally { setBusy(false); load(); }
  };
  const submit = (e) => {
    e.preventDefault();
    if (from === 'image' && !file) { setError('그림을 고르세요.'); return; }
    if (from === 'text' && !form.prompt.trim()) { setError('무엇을 만들지 적으세요.'); return; }
    act(async () => {
      const { target, moves, in_place, ...rest } = form;
      const body = target ? { ...rest, target, detail: undefined, texture_size: undefined } : { ...rest };
      if (form.kind === 'character' && form.up_to === 'animated') Object.assign(body, { moves, in_place });
      if (from === 'image') {
        body.image_id = (await call('/api/model3d/images', { method: 'POST', body: file })).image_id;
        body.name = form.name || file.name.replace(/\.[^.]+$/, '');
      }
      const j = await call('/api/model3d/jobs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      setPicked(j.id);
    });
  };
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });

  const jobs = st?.jobs ?? [];
  const working = jobs.some(active);
  const job = jobs.find((j) => j.id === picked) ?? jobs[0];
  const steps = form.kind === 'prop' ? ['model', 'finished'] : ['model', 'finished', 'rigged', 'animated'];

  return (
    <div className="aw-grid tm-grid">
      {error && <div className="aw-error" role="alert">{error}</div>}
      <StorageBar apiBase={apiBase} stamp={`${wiped}/${jobs.length}/${working}`} onError={setError} />
      <section className="panel aw-card">
        <div className="panel-header"><h3>새로 만들기</h3><span>코딩 모델(Qwen4)은 꺼집니다</span></div>
        <form className="aw-form" onSubmit={submit}>
          <div className="aw-row" role="group" aria-label="시작 방법">
            {[['image', '그림으로'], ['text', '글로']].map(([id, label]) => (
              <button key={id} type="button" aria-pressed={from === id} className={from === id ? '' : 'secondary'} onClick={() => setFrom(id)}>{label}</button>))}
          </div>
          {from === 'image' ? (
            <label className={`m3-drop${over ? ' over' : ''}`}
              onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
              onDrop={(e) => { e.preventDefault(); setOver(false); choose(e.dataTransfer.files[0]); }}>
              <input type="file" accept="image/png,image/jpeg,image/webp" onChange={(e) => { choose(e.target.files[0]); e.target.value = ''; }} />
              {thumb ? <img src={thumb} alt="고른 그림" /> : <span>그림을 끌어다 놓거나, 눌러서 고르거나, 붙여넣으세요</span>}
              <small>{file ? file.name : '전신이 보이고 팔이 몸에서 떨어진 그림이 가장 잘 됩니다'}</small>
            </label>
          ) : null}
          {from === 'image' ? (
            <label className="field"><span>더할 설명 (선택)</span>
              <textarea rows={3} maxLength={500} value={form.prompt} onChange={set('prompt')} placeholder="예: 도포에 금색 자수, 또렷한 이목구비, 검집에 용 문양" />
              <small>적으면 그림을 글대로 다듬은 뒤 3D 로 만듭니다 (5분쯤 더 걸림). 꼭 지킬 부분은 '허리 트임은 그대로'처럼 함께 적어 주세요. 비우면 그림 그대로 만듭니다.</small></label>
          ) : (
            <label className="field"><span>무엇을 만들까요 (영어로 쓰면 더 정확합니다)</span>
              <textarea rows={4} maxLength={2000} value={form.prompt} onChange={set('prompt')}
                placeholder="a stylised horse racing jockey, red and white silks, black boots, soft 3D render" /></label>
          )}
          <label className="field"><span>이름</span><input value={form.name} maxLength={60} onChange={set('name')} placeholder="비우면 자동으로 정합니다" /></label>
          <div className="aw-row">
            <label className="field"><span>종류</span>
              <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value, up_to: e.target.value === 'prop' ? 'finished' : 'rigged', detail: e.target.value === 'prop' && form.detail === 'hero' ? 'high' : form.detail })}>
                <option value="character">사람형 캐릭터</option><option value="prop">물건 · 동물 (리깅 없음)</option></select></label>
            <label className="field"><span>어디까지</span>
              <select value={form.up_to} onChange={set('up_to')}>{steps.map((s) => <option key={s} value={s}>{STEP[s]}</option>)}</select></label>
          </div>
          <label className="field"><span>게임 용도</span>
            <select value={form.target} onChange={set('target')} disabled={form.up_to === 'model'}>{options(TARGET)}</select></label>
          <div className="aw-row">
            <label className="field"><span>정밀도</span>
              <select value={form.detail} onChange={set('detail')} disabled={form.up_to === 'model' || !!form.target}>
                {options(DETAIL.filter(([id]) => id !== 'hero' || form.kind === 'character'))}</select></label>
            <label className="field"><span>텍스처</span>
              <select value={form.texture_size} onChange={(e) => setForm({ ...form, texture_size: +e.target.value })} disabled={form.up_to === 'model' || !!form.target}>{options(TEXTURE)}</select></label>
          </div>
          <div className="aw-row">
            {form.kind === 'character' && ['rigged', 'animated'].includes(form.up_to) && (
              <label className="field"><span>뼈 이름</span>
                <select value={form.bone_names} onChange={set('bone_names')}><option value="numbered">번호</option><option value="unity">Unity 휴머노이드</option></select></label>)}
          </div>
          {form.kind === 'character' && form.up_to === 'animated' && (
            <div className="aw-row">
              <label className="field"><span>동작 (묶음은 한 파일에 클립 여러 개)</span>
                <select value={form.moves} onChange={set('moves')}>{moveOptions}</select></label>
              <label className="field"><span>이동</span>
                <select value={form.in_place ? 'yes' : 'no'} onChange={(e) => setForm({ ...form, in_place: e.target.value === 'yes' })}>
                  <option value="yes">제자리에서 (게임 캐릭터용)</option><option value="no">동작대로 나아가기</option></select></label>
            </div>)}
          {form.kind === 'character' && ['rigged', 'animated'].includes(form.up_to) && (
            <label className="field"><span>리깅 정밀도 (뼈 개수)</span>
              <select value={form.rig_detail} onChange={set('rig_detail')}>{BONES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>)}
          <button type="submit" disabled={busy || !st}>{busy ? '보내는 중…' : working ? '대기열에 넣기 (앞 작업이 끝나면 시작)' : '만들기'}</button>
        </form>
      </section>

      <section className="panel aw-card">
        {jobs.length > 0 && (
          <>
            <BulkBar apiBase={apiBase} field="jobs" what="작업" ids={jobs.filter((j) => !active(j)).map((j) => j.id)} checked={checked} setChecked={setChecked}
              onError={setError} onDone={() => { setPicked(''); setWiped((n) => n + 1); load(); }} />
            <ul className="aw-list m3-scroll" tabIndex={0} aria-label="만든 3D 작업">
            {jobs.map((j) => (
              <li key={j.id} className={j.id === job.id ? 'selected' : ''}>
                <input type="checkbox" aria-label={`${j.title} 고르기`} disabled={active(j)} checked={checked.has(j.id)} onChange={() => setChecked(toggle(checked, j.id))} />
                <button type="button" className="aw-link" onClick={() => setPicked(j.id)}><strong>{j.title}</strong><small>{time(j.elapsed)}{j.missing && ' · 파일 없음'}</small></button>
                <span className={`aw-status ${LOOK[j.status] ?? ''}`}>{STATUS[j.status]}</span>
              </li>))}
            </ul>
          </>)}
        {job ? <Result key={job.id} job={job} apiBase={apiBase} busy={busy}
            onBones={(rig_detail) => act(() => call(`/api/model3d/jobs/${job.id}/bones`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rig_detail }) }))}
            onMore={(more) => act(async () => {
              const j = await call('/api/model3d/jobs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from_job: job.id, ...more }) });
              setPicked(j.id);
            })} onDelete={() => {
              if (!window.confirm(active(job) ? `'${job.title}' 만들기를 멈추고 지울까요?` : `'${job.title}' 을(를) 지울까요?\n그림과 3D 파일도 함께 지웁니다. 다른 작업이 같이 쓰는 파일은 남깁니다.`)) return;
              act(async () => { await call(`/api/model3d/jobs/${job.id}/delete`, { method: 'POST' }); if (!active(job)) setPicked(''); });
            }} onCancel={() => act(() => call(`/api/model3d/jobs/${job.id}/cancel`, { method: 'POST' }))} />
          : <p className="aw-empty">{st ? '아직 만든 3D 모델이 없습니다.' : '불러오는 중…'}</p>}
      </section>
    </div>
  );
}

function Result({ job, apiBase, busy, onCancel, onDelete, onMore, onBones }) {
  const [step, setStep] = useState('');
  const [move, setMove] = useState('walk');
  const [detail, setDetail] = useState('high');
  const [texture, setTexture] = useState(4096);
  const models = ['model', 'finished', 'rigged', 'animated', 'copied'].filter((s) => job.downloads[s]);
  const shown = models.includes(step) ? step : models[models.length - 1];
  return (
    <>
      <div className="panel-header"><h3>{job.title}</h3>
        <span className={`aw-status ${LOOK[job.status] ?? ''}`}>{STATUS[job.status]}</span></div>
      <ol className="m3-steps">
        {job.steps.map((s) => {
          const done = job.status === 'done' || !!job.downloads[s];
          const now = active(job) && job.current === s && !done;
          return <li key={s} className={done ? 'done' : now ? 'now' : ''}>{STEP[s]}{now && job.percent > 0 ? ` ${Math.round(job.percent)}%` : ''}</li>;
        })}
      </ol>
      <p className="tm-help">{time(job.elapsed)}{who(job.source)}{active(job) && job.message && ` · ${job.message}`}</p>
      {job.error && <div className="aw-error">{job.error}</div>}
      {job.note && <p className="tm-help">{job.note}</p>}
      {shown ? (
        <>
          <Suspense fallback={<p className="aw-empty">불러오는 중…</p>}>
            <Viewer3D url={`${apiBase}${job.downloads[shown]}`} />
          </Suspense>
          <div className="m3-bar">
            {models.length > 1 && models.map((s) => (
              <button key={s} type="button" aria-pressed={s === shown} className={`aw-small${s === shown ? '' : ' secondary'}`} onClick={() => setStep(s)}>{STEP[s]}</button>))}
            <a className="dl-button" href={`${apiBase}${job.downloads[shown]}`}>{STEP[shown]} GLB 받기</a>
          </div>
        </>
      ) : job.downloads.picture && <img className="m3-picture" src={`${apiBase}${job.downloads.picture}`} alt="글로 만든 그림" />}
      {active(job) && (
        <div className="m3-bar">
          <button type="button" className="secondary aw-small" onClick={onCancel}>{job.status === 'queued' ? '대기 취소' : '멈추기'}</button>
          <button type="button" className="secondary aw-small m3-delete" onClick={onDelete}>{job.status === 'queued' ? '대기 취소하고 지우기' : '멈추고 지우기'}</button>
        </div>)}
      {!active(job) && job.downloads.rigged && job.rig_detail && (
        <div className="m3-bar"><label>리깅 정밀도 <select value={job.rig_detail} disabled={busy} onChange={(e) => onBones(e.target.value)}>{BONES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label></div>)}
      {!active(job) && job.downloads.model && (
        <div className="m3-bar"><strong>이어서</strong>
          {!job.downloads.finished && !job.downloads.rigged && <button type="button" className="secondary aw-small" disabled={busy} onClick={() => onMore({ up_to: 'finished' })}>정리하기</button>}
          {job.kind === 'character' && (
            <>
              {!job.downloads.rigged && <button type="button" className="secondary aw-small" disabled={busy} onClick={() => onMore({ up_to: 'rigged' })}>리깅하기</button>}
              <label>동작 <select value={move} onChange={(e) => setMove(e.target.value)}>{moveOptions}</select></label>
              <button type="button" className="secondary aw-small" disabled={busy} onClick={() => onMore({ up_to: 'animated', moves: move, in_place: true })}>동작 넣기</button>
            </>)}
        </div>)}
      {!active(job) && job.downloads.model && job.kind === 'character' && (
        <CopyRig apiBase={apiBase} busy={busy} rigged={!!job.downloads.rigged} self={job.files} onCopy={(copy_from, copy_mode) => onMore({ copy_from, copy_mode })} />)}
      {!active(job) && job.downloads.model && (
        <div className="m3-bar"><strong>다시 정리</strong>
          <select aria-label="정밀도" value={detail} onChange={(e) => setDetail(e.target.value)}>{options(DETAIL.filter(([id]) => id !== 'hero' || job.kind === 'character'))}</select>
          <select aria-label="텍스처" value={texture} onChange={(e) => setTexture(+e.target.value)}>{options(TEXTURE)}</select>
          <button type="button" className="secondary aw-small" disabled={busy} title="같은 모델을 이 정밀도로 다시 정리하고, 리깅 · 동작이 있으면 그것도 다시 합니다. 지금 결과는 그대로 남습니다." onClick={() => onMore({ detail, texture_size: texture })}>새 결과 만들기</button>
        </div>)}
      {!active(job) && <div className="m3-bar"><button type="button" className="secondary aw-small m3-delete" onClick={onDelete}>지우기</button></div>}
    </>
  );
}
