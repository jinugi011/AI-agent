/** /2d 명령: 게임 컷신 영상 · 캐릭터 스프라이트 · 일러스트 (서버의 /api/anim2d). vscode 를 쓰지 않는 부분만 둔다. IntelliJ 는 Anim2D.kt */

export interface Job2D {
  id: string; kind: 'sprite' | 'cutscene' | 'illust'; title: string; move?: string; status: 'queued' | 'preparing' | 'running' | 'done' | 'error' | 'cancelled'; queue?: number | null;
  message: string; error: string; percent?: number | null; elapsed: number; source?: string; folder?: string;
  files: Record<string, string>; settings?: { width?: number; height?: number; frames?: number; camera?: string; style?: string; quality?: string; count?: number };
  made?: { count?: number; seconds?: number; full_seconds?: number; images?: { file: string; seed: number }[]; cutouts?: string[] } | null;
}
export interface Cmd2D { action: 'make' | 'status' | 'cancel' | 'page' | 'save' | 'more'; kind: 'cutscene' | 'sprite' | 'illust'; move: string; text: string; use?: string; style?: string }

/** 동작 · 화면 · 카메라: [값, 표시] (서버 /api/anim2d/moves 와 같다) */
export const MOVES_2D: [string, string][] = [['idle', '대기'], ['walk', '걷기'], ['run', '달리기'], ['attack', '공격'], ['combo', '연속 공격'], ['jump', '점프'], ['hurt', '피격'], ['death', '쓰러짐'], ['cast', '기술'], ['victory', '승리 포즈']];
export const SHAPES_2D: [string, string, string][] = [['wide', '가로 16:9', '832×480'], ['tall', '세로 9:16', '480×832 · 폰 세로'], ['square', '정사각', '608×608'], ['small', '가로 작게', '640×352 · 약 2배 빠름']];
export const CAMERAS_2D: [string, string][] = [['static', '고정'], ['push_in', '천천히 다가가기'], ['pull_out', '천천히 물러나기'], ['pan_left', '왼쪽으로 훑기'], ['pan_right', '오른쪽으로 훑기'], ['orbit', '주위를 돌기'], ['handheld', '손으로 든 듯']];
/** 일러스트 (Qwen-Image-2512): 게임 용도 · 그림체 · 품질 [값, 표시, 설명] */
export const USES_2D: [string, string, string][] = [['character', '캐릭터 스탠딩', '전신 · 배경 투명 PNG 도'], ['portrait', '대화창 얼굴', '바스트업 · 투명 PNG 도'], ['card', '카드 일러스트', '세로 3:4'], ['background', '게임 배경', '사람 없이 · 가로 16:9'], ['scene', '스토리 씬 (CG)', '인물 + 배경 · 가로 16:9'], ['item', '아이템 · 아이콘', '투명 PNG 도'], ['free', '자유', '설명대로']];
export const STYLES_2D: [string, string, string][] = [['anime', '애니 일러스트', '게임 키 비주얼 셀화'], ['anime_film', '극장판 애니', '섬세한 눈 · 빛나는 머리결 · 보케'], ['manga', '흑백 만화', '잉크 · 스크린톤 · 복잡한 구도'], ['webtoon', '웹툰 (컬러)', ''], ['painterly', '판타지 일러스트', '회화풍'], ['pixel', '픽셀아트 느낌', ''], ['none', '그림체 지정 안 함', '설명대로만']];
export const QUALITY_2D: [string, string, string][] = [['draft', '빠름 (8단계)', '한 장 약 3분 · 대부분 이것으로 충분'], ['high', '고품질 (20단계)', '한 장 약 15분'], ['best', '최고 품질 (40단계)', '한 장 약 30분']];
const ILLUST_WORDS = ['그림', '일러스트', '이미지', 'illust', 'image', 'art'];
const USE_WORDS: Record<string, string> = { 캐릭터: 'character', 스탠딩: 'character', 얼굴: 'portrait', 초상: 'portrait', 바스트업: 'portrait', 카드: 'card', 배경: 'background', 씬: 'scene', 장면: 'scene', cg: 'scene', 아이템: 'item', 아이콘: 'item' };
const STYLE_WORDS: Record<string, string> = { 애니: 'anime', 극장판: 'anime_film', 만화: 'manga', 웹툰: 'webtoon', 회화: 'painterly', 판타지: 'painterly', 픽셀: 'pixel' };

/** 길이: [장 수, 표시, 이 맥에서 걸리는 대략의 시간] */
export const LENGTH_2D: Record<'cutscene' | 'sprite', [number, string, string][]> = {
  // 컷신은 초 (5초가 넘으면 서버가 5초씩 이어 만든다, 최대 30초)
  cutscene: [[5, '5초', '약 22분'], [10, '10초', '5초 × 2 · 약 45분'], [15, '15초', '5초 × 3 · 약 70분'], [20, '20초', '5초 × 4 · 약 1시간 30분'], [30, '30초', '5초 × 6 · 약 2시간 15분'], [3.4, '3.4초', '약 12분'], [2, '2초', '약 6분']],
  sprite: [[33, '1.4초', '약 3분'], [17, '0.7초', '약 2분'], [49, '2초', '약 4분'], [81, '3.4초', '약 11분']],
};

const ACTIONS: Record<string, Cmd2D['action']> = { 상태: 'status', status: 'status', 취소: 'cancel', cancel: 'cancel', 화면: 'page', 웹: 'page', page: 'page', 저장: 'save', save: 'save', 이어서: 'more', 이어: 'more' };
const MOVE_WORDS: Record<string, string> = Object.fromEntries([...MOVES_2D.map(([id, l]) => [l, id]), ...MOVES_2D.map(([id]) => [id, id]), ['공격', 'attack'], ['베기', 'attack']]);

export const HELP_2D = `**2D** (영상 Wan 2.2 5B · 일러스트 Qwen-Image-2512 · Qwen4 와 3D 스튜디오는 꺼집니다)
- \`/2d 컷신 장면 설명\` → 게임 컷신 영상 (그림을 첨부하면 그 그림이 첫 장면) · 예) \`/2d 컷신 The swordsman draws his glowing sword\`
- 캐릭터 그림을 첨부하고 \`/2d 걷기\` · \`/2d 공격\` · \`/2d 대기\` … → 스프라이트 시트 (배경 없는 프레임 + sheet.png/json)
- \`/2d 그림 [용도] [그림체] 설명\` → 고품질 일러스트 (Qwen-Image-2512) · 용도: 캐릭터 · 얼굴 · 카드 · 배경 · 씬 · 아이템, 그림체: 애니 · 극장판 · 만화 · 웹툰 · 회화 · 픽셀 · 예) \`/2d 그림 캐릭터 극장판 a silver-haired swordswoman in a red cape\` (그림을 첨부하면 그 그림을 다시 그립니다)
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
  else if (ILLUST_WORDS.includes(head)) {
    out.kind = 'illust';
    words.shift();
    for (let k = 0; k < 2; k++) {
      const w = words[0]?.toLowerCase() ?? '';
      if (!out.use && Object.hasOwn(USE_WORDS, w)) { out.use = USE_WORDS[w]; words.shift(); }
      else if (!out.style && Object.hasOwn(STYLE_WORDS, w)) { out.style = STYLE_WORDS[w]; words.shift(); }
    }
  }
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
  const s = j.settings ?? {};
  if (j.kind === 'illust') {
    const style = STYLES_2D.find((x) => x[0] === s.style)?.[1] ?? s.style ?? '';
    const n = j.made?.images?.length ?? 0;
    const made = j.status === 'done' && n ? `\n시안 ${n}장${j.made?.cutouts?.length ? ` · 투명 PNG ${j.made.cutouts.length}장` : ''}` : '';
    const tail = j.status === 'done' ? '\n`/2d 저장` 프로젝트에 넣기(기본 assets/art) · `/2d 화면` 웹으로 보기' : j.error ? `\n${j.error}` : '';
    return `🎨 일러스트 **${j.title}** ${head} · ${style} · ${s.width}×${s.height} · ${s.count ?? 1}장 · ${time}${active2d(j) && j.message ? `\n${j.message}` : ''}${made}${tail}`;
  }
  const what = j.kind === 'cutscene' ? '컷신' : `스프라이트${j.move ? ` · ${MOVES_2D.find((m) => m[0] === j.move)?.[1] ?? j.move}` : ''}`;
  const size = s.width ? ` · ${s.width}×${s.height} · ${s.frames}장` : '';
  const now = active2d(j) && j.message ? `\n${j.message}` : '';
  const made = j.status === 'done' && j.kind === 'cutscene' && j.made?.full_seconds ? `\n이어 붙인 영상 ${j.made.full_seconds}초` : j.status === 'done' && j.made?.count ? `\n프레임 ${j.made.count}장` : '';
  const tail = j.status === 'done' ? `\n\`/2d 저장\` 프로젝트에 넣기 · \`/2d 화면\` 웹으로 보기${j.kind === 'cutscene' ? ' · `/2d 이어서 …` 다음 장면' : ''}` : j.error ? `\n${j.error}` : '';
  return `🎬 2D **${j.title}** ${head} · ${what}${size} · ${time}${now}${made}${tail}`;
}

/** 프로젝트에 저장할 파일: [서버 경로, 저장할 상대 경로]. 스프라이트는 폴더 하나에 시트 · 프레임을 원래 이름으로 (sheet.json 이 sheet.png 를 가리킨다) */
export function files2d(j: Job2D, base: string): [string, string][] {
  if (j.kind === 'illust') {
    return (j.made?.images ?? []).flatMap((im, i): [string, string][] => {
      const cut = j.files[`cutout_${i + 1}.png`];
      return [...(j.files[im.file] ? [[j.files[im.file], `${base}_${i + 1}.png`] as [string, string]] : []), ...(cut ? [[cut, `${base}_${i + 1}_cutout.png`] as [string, string]] : [])];
    });
  }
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
