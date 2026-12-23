/** /2d 명령: 게임 컷신 영상 · 캐릭터 스프라이트 (서버의 /api/anim2d). vscode 를 쓰지 않는 부분만 둔다. IntelliJ 는 Anim2D.kt */

export interface Job2D {
  id: string; kind: 'sprite' | 'cutscene'; title: string; move?: string; status: 'queued' | 'preparing' | 'running' | 'done' | 'error' | 'cancelled'; queue?: number | null;
  message: string; error: string; percent?: number | null; elapsed: number; source?: string; folder?: string;
  files: Record<string, string>; settings?: { width?: number; height?: number; frames?: number; camera?: string };
  made?: { count?: number; seconds?: number; full_seconds?: number } | null;
}
export interface Cmd2D { action: 'make' | 'status' | 'cancel' | 'page' | 'save' | 'more'; kind: 'cutscene' | 'sprite'; move: string; text: string }

/** 동작 · 화면 · 카메라: [값, 표시] (서버 /api/anim2d/moves 와 같다) */
export const MOVES_2D: [string, string][] = [['idle', '대기'], ['walk', '걷기'], ['run', '달리기'], ['attack', '공격'], ['combo', '연속 공격'], ['jump', '점프'], ['hurt', '피격'], ['death', '쓰러짐'], ['cast', '기술'], ['victory', '승리 포즈']];
export const SHAPES_2D: [string, string, string][] = [['wide', '가로 16:9', '832×480'], ['tall', '세로 9:16', '480×832 · 폰 세로'], ['square', '정사각', '608×608'], ['small', '가로 작게', '640×352 · 약 2배 빠름']];
export const CAMERAS_2D: [string, string][] = [['static', '고정'], ['push_in', '천천히 다가가기'], ['pull_out', '천천히 물러나기'], ['pan_left', '왼쪽으로 훑기'], ['pan_right', '오른쪽으로 훑기'], ['orbit', '주위를 돌기'], ['handheld', '손으로 든 듯']];
/** 길이: [장 수, 표시, 이 맥에서 걸리는 대략의 시간] */
export const LENGTH_2D: Record<'cutscene' | 'sprite', [number, string, string][]> = {
  // 컷신은 초 (5초가 넘으면 서버가 5초씩 이어 만든다, 최대 30초)
  cutscene: [[5, '5초', '약 22분'], [10, '10초', '5초 × 2 · 약 45분'], [15, '15초', '5초 × 3 · 약 70분'], [20, '20초', '5초 × 4 · 약 1시간 30분'], [30, '30초', '5초 × 6 · 약 2시간 15분'], [3.4, '3.4초', '약 12분'], [2, '2초', '약 6분']],
  sprite: [[33, '1.4초', '약 3분'], [17, '0.7초', '약 2분'], [49, '2초', '약 4분'], [81, '3.4초', '약 11분']],
};

const ACTIONS: Record<string, Cmd2D['action']> = { 상태: 'status', status: 'status', 취소: 'cancel', cancel: 'cancel', 화면: 'page', 웹: 'page', page: 'page', 저장: 'save', save: 'save', 이어서: 'more', 이어: 'more' };
const MOVE_WORDS: Record<string, string> = Object.fromEntries([...MOVES_2D.map(([id, l]) => [l, id]), ...MOVES_2D.map(([id]) => [id, id]), ['공격', 'attack'], ['베기', 'attack']]);

export const HELP_2D = `**2D 애니메이션** (Wan 2.2 5B · Qwen4 와 3D 스튜디오는 꺼집니다)
- \`/2d 컷신 장면 설명\` → 게임 컷신 영상 (그림을 첨부하면 그 그림이 첫 장면) · 예) \`/2d 컷신 The swordsman draws his glowing sword\`
- 캐릭터 그림을 첨부하고 \`/2d 걷기\` · \`/2d 공격\` · \`/2d 대기\` … → 스프라이트 시트 (배경 없는 프레임 + sheet.png/json)
- \`/2d 이어서 다음 장면 설명\` → 최근 컷신의 마지막 장면에서 이어 만들기
- \`/2d 상태\` · \`/2d 취소\` · \`/2d 저장 [폴더]\` 프로젝트에 저장(기본 assets/animations) · \`/2d 화면\` 웹 화면 열기
- 엔진 전환: \`/model 2d\` · \`/model 3d\` · \`/model off\` (한 번에 하나만 켜집니다)`;

export function parse2d(arg: string): Cmd2D {
  const words = arg.trim().split(/\s+/).filter(Boolean);
  const out: Cmd2D = { action: 'make', kind: 'cutscene', move: '', text: '' };
  const head = words[0]?.toLowerCase() ?? '';
  const act = Object.hasOwn(ACTIONS, head) ? ACTIONS[head] : undefined;
  if (act && (act === 'save' || act === 'more' || words.length === 1)) { out.action = act; words.shift(); }
  else if (head === '컷신' || head === 'cutscene') { words.shift(); }
  else if (head === '스프라이트' || head === 'sprite' || Object.hasOwn(MOVE_WORDS, head)) {
    out.kind = 'sprite';
    if (head === '스프라이트' || head === 'sprite') words.shift();
    const m = words[0]?.toLowerCase() ?? '';
    if (Object.hasOwn(MOVE_WORDS, m)) { out.move = MOVE_WORDS[m]; words.shift(); }
  }
  out.text = words.join(' ');
  return out;
}

export const active2d = (j: Job2D) => j.status === 'queued' || j.status === 'preparing' || j.status === 'running';
export const starter2d = (j: Job2D) => (j.source?.startsWith('mcp:') ? (/claude/i.test(j.source) ? 'Claude' : '외부 AI') : j.source === 'web' ? '웹 화면' : '');

export function describe2d(j: Job2D): string {
  const time = `${Math.floor(j.elapsed / 60)}분 ${Math.round(j.elapsed % 60)}초`;
  const head = { queued: '대기 중', preparing: '준비 중', running: '만드는 중', done: '완료', error: '실패', cancelled: '취소됨' }[j.status];
  const what = j.kind === 'cutscene' ? '컷신' : `스프라이트${j.move ? ` · ${MOVES_2D.find((m) => m[0] === j.move)?.[1] ?? j.move}` : ''}`;
  const s = j.settings ?? {};
  const size = s.width ? ` · ${s.width}×${s.height} · ${s.frames}장` : '';
  const now = active2d(j) && j.message ? `\n${j.message}` : '';
  const made = j.status === 'done' && j.kind === 'cutscene' && j.made?.full_seconds ? `\n이어 붙인 영상 ${j.made.full_seconds}초` : j.status === 'done' && j.made?.count ? `\n프레임 ${j.made.count}장` : '';
  const tail = j.status === 'done' ? `\n\`/2d 저장\` 프로젝트에 넣기 · \`/2d 화면\` 웹으로 보기${j.kind === 'cutscene' ? ' · `/2d 이어서 …` 다음 장면' : ''}` : j.error ? `\n${j.error}` : '';
  return `🎬 2D **${j.title}** ${head} · ${what}${size} · ${time}${now}${made}${tail}`;
}

/** 프로젝트에 저장할 파일: [서버 경로, 저장할 상대 경로]. 스프라이트는 폴더 하나에 시트 · 프레임을 원래 이름으로 (sheet.json 이 sheet.png 를 가리킨다) */
export function files2d(j: Job2D, base: string): [string, string][] {
  if (j.kind === 'cutscene') {
    const video = j.files['full.mp4'] ?? j.files['clip.mp4'];
    return [...(video ? [[video, `${base}.mp4`] as [string, string]] : []), ...(j.files['poster.png'] ? [[j.files['poster.png'], `${base}_poster.png`] as [string, string]] : [])];
  }
  const sheet = ['sheet.png', 'sheet.json', 'preview.gif'].filter((n) => j.files[n]).map((n): [string, string] => [j.files[n], `${base}/${n}`]);
  const frames = Array.from({ length: j.files['sheet.png'] ? j.made?.count ?? 0 : 0 }, (_, i): [string, string] => {
    const n = `frame_${String(i).padStart(3, '0')}.png`;
    return [`/api/anim2d/jobs/${j.id}/frames/${n}`, `${base}/frames/${n}`];
  });
  return [...sheet, ...frames];
}
