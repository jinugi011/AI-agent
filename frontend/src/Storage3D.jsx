import { useCallback, useEffect, useState } from 'react';

export const size = (n) => (n >= 1073741824 ? `${(n / 1073741824).toFixed(1)}GB` : `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)}MB`);

export async function post3d(apiBase, path, body = {}) {
  const r = await fetch(`${apiBase}/api/model3d/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.detail || `HTTP ${r.status}`);
  return d;
}

/** 3D 파일이 쓰는 용량 + 폴더 열기 + 휴지통 비우기. stamp 가 바뀌면 다시 잰다 */
export function StorageBar({ apiBase, stamp, onError }) {
  const [use, setUse] = useState(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const r = await fetch(`${apiBase}/api/model3d/storage`);
    if (r.ok) setUse(await r.json());
  }, [apiBase]);
  useEffect(() => { load().catch(() => {}); }, [load, stamp]);
  const run = async (fn) => {
    setBusy(true); setNote('');
    try { setNote(await fn()); } catch (e) { onError(e.message); } finally { setBusy(false); load().catch(() => {}); }
  };
  const open = (folder) => run(async () => `서버 맥의 Finder 에서 열었습니다: ${(await post3d(apiBase, 'open-folder', { folder })).path}`);
  const empty = () => {
    if (!window.confirm(`휴지통의 ${use.trash_count}개 (${size(use.trash)}) 를 완전히 지울까요?\n되돌릴 수 없습니다.`)) return;
    run(async () => { await post3d(apiBase, 'trash/empty'); return `휴지통을 비워 ${size(use.trash)} 를 확보했습니다.`; });
  };
  return (
    <section className="panel aw-card m3-storage">
      <div className="m3-bar">
        <span>만든 파일 <strong>{use ? size(use.output) : '…'}</strong></span>
        <span>휴지통 <strong>{use ? size(use.trash) : '…'}</strong></span>
        {use?.free != null && <span>디스크 남은 공간 <strong>{size(use.free)}</strong></span>}
        <span className="m3-gap" />
        <button type="button" className="secondary aw-small" disabled={busy} onClick={() => open('output')}>📁 폴더 열기</button>
        <button type="button" className="secondary aw-small" disabled={busy} onClick={() => open('trash')}>🗑 휴지통 열기</button>
        <button type="button" className="secondary aw-small m3-delete" disabled={busy || !use?.trash_count} onClick={empty}>휴지통 비우기</button>
      </div>
      {note && <p className="tm-help" role="status">{note}</p>}
    </section>
  );
}

/** 목록 위의 고르기 · 한 번에 지우기. ids 는 지울 수 있는 것 전부, field 는 jobs 또는 models */
export function BulkBar({ apiBase, ids, checked, setChecked, field, what, onDone, onError }) {
  const [forever, setForever] = useState(true);
  const [busy, setBusy] = useState(false);
  const chosen = ids.filter((id) => checked.has(id));
  const all = ids.length > 0 && chosen.length === ids.length;
  const remove = async () => {
    const tail = forever ? '휴지통에 남기지 않고 완전히 지웁니다. 되돌릴 수 없습니다.' : '휴지통으로 옮기고 7일 동안 보관합니다. 용량은 휴지통을 비워야 늘어납니다.';
    if (!window.confirm(`${all ? `${what} ${chosen.length}개 전부` : `고른 ${what} ${chosen.length}개`}를 지울까요?\n${tail}`)) return;
    setBusy(true);
    try {
      const r = await post3d(apiBase, 'delete-many', { [field]: chosen, forever });
      setChecked(new Set());
      if (r.failed.length) onError(`${r.deleted}개를 지웠고 ${r.failed.length}개는 지우지 못했습니다: ${r.failed.join(' / ')}`);
    } catch (e) { onError(`지우지 못했습니다: ${e.message}`); } finally { setBusy(false); onDone(); }
  };
  return (
    <div className="m3-bar m3-bulk">
      <label><input type="checkbox" checked={all} disabled={!ids.length} ref={(el) => { if (el) el.indeterminate = chosen.length > 0 && !all; }} onChange={() => setChecked(new Set(all ? [] : ids))} />전체 선택 ({ids.length})</label>
      <label title="끄면 휴지통에 7일 동안 보관합니다"><input type="checkbox" checked={forever} onChange={(e) => setForever(e.target.checked)} />완전히 지우기</label>
      <button type="button" className="secondary aw-small m3-delete" disabled={busy || !chosen.length} onClick={remove}>{busy ? '지우는 중…' : `고른 것 지우기 (${chosen.length})`}</button>
    </div>
  );
}

export const toggle = (set, id) => { const n = new Set(set); if (!n.delete(id)) n.add(id); return n; };
