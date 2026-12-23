/** /3d 명령: 그림이나 글로 3D 모델 만들기 (서버의 /api/model3d). vscode 를 쓰지 않는 부분만 둔다. IntelliJ 는 Model3D.kt */

export interface Cmd3D { action: 'make' | 'pick' | 'copy' | 'status' | 'cancel' | 'viewer' | 'save'; kind: 'character' | 'prop'; upTo: string; text: string; bones?: string; detail?: string; texture?: number; extra?: string }
export interface Job3D {
  id: string; title: string; steps: string[]; status: 'queued' | 'preparing' | 'running' | 'done' | 'error' | 'cancelled'; queue?: number | null;
  message: string; error: string; current?: string | null; percent?: number | null; downloads: Record<string, string>; elapsed: number; note?: string | null; missing?: boolean; kind?: string; source?: string; rig_detail?: string;
}

const ACTIONS: Record<string, Cmd3D['action']> = {
  상태: 'status', status: 'status', 취소: 'cancel', cancel: 'cancel', 뷰어: 'viewer', viewer: 'viewer', 저장: 'save', save: 'save', 그림: 'pick', 파일: 'pick', pick: 'pick', 복사: 'copy', copy: 'copy',
};
const UP_TO: Record<string, string> = { 모델만: 'model', 정리: 'finished', 리깅: 'rigged', 동작: 'animated' };
const STEP: Record<string, string> = { picture: '그림', model: '3D·텍스처', finished: '정리', rigged: '리깅', animated: '동작', copied: '리깅·동작 복사' };
const ORDER = ['copied', 'animated', 'rigged', 'finished', 'model'];

export const HELP_3D = `**3D 모델 만들기** (Qwen4 가 꺼집니다. 다시 코딩하려면 \`/model start\`)
- 그림을 첨부하고 \`/3d 이름\` · 또는 \`/3d 그림\` 으로 파일 고르기
- \`/3d 이름 | 도포에 금색 자수\` → 그림을 글대로 다듬은 뒤 만들기
- \`/3d a small red dragon toy\` → 글로 만들기 (영어가 더 정확)
- 앞에 붙이는 말: \`물건\`(사람형이 아닌 것) · \`모델만\` \`정리\` \`리깅\` \`동작\`(어디까지) — 예) \`/3d 동작 기수\` · \`/3d 물건 나무 상자\`
- \`/3d 복사\` → 기존 에셋(만든 모델 · FBX · GLB)의 리깅과 동작을 만든 캐릭터에 옮기기
- \`/3d 상태\` · \`/3d 취소\` · \`/3d 저장 [폴더]\` 프로젝트에 GLB 저장 · \`/3d 뷰어\` 브라우저로 보기`;

export function parse3d(arg: string): Cmd3D {
  const words = arg.trim().split(/\s+/).filter(Boolean);
  const out: Cmd3D = { action: 'make', kind: 'character', upTo: '', text: '' };
  // 상태·취소·뷰어는 그 말만 있을 때만 명령으로 본다 (글로 만들기의 설명과 섞이지 않게)
  const head = words[0]?.toLowerCase() ?? '';
  const first = Object.hasOwn(ACTIONS, head) ? ACTIONS[head] : undefined;
  if (first && (first === 'save' || first === 'pick' || words.length === 1)) { out.action = first; words.shift(); }
  if (out.action === 'make' || out.action === 'pick') {
    for (;;) {
      if (words[0] === '물건') out.kind = 'prop';
      else if (Object.hasOwn(UP_TO, words[0] ?? '')) out.upTo = UP_TO[words[0]];
      else break;
      words.shift();
    }
  }
  out.text = words.join(' ');
  const bar = out.text.indexOf('|');
  if (bar >= 0 && out.action !== 'save') { out.extra = out.text.slice(bar + 1).trim(); out.text = out.text.slice(0, bar).trim(); }
  return out;
}

export const MOVES: [string, string][] = [['idle', '대기'], ['walk', '걷기'], ['run', '달리기'], ['jump', '점프'], ['punch', '주먹'], ['kick', '발차기'], ['dance', '춤'], ['wave', '손 흔들기'], ['sit', '앉기'], ['sneak', '살금살금'], ['cheer', '환호'], ['roll', '구르기'], ['death', '쓰러짐']];

/** 리깅 정밀도: [값, 표시, 설명] */
export const BONES: [string, string, string][] = [['full', '정밀', '손가락 마디까지 · 뼈 약 52개'], ['knuckles', '보통', '손가락마다 1개 · 뼈 약 32개'], ['body', '간단', '손가락 없이 · 뼈 약 22개']];

/** 정밀도: [값, 표시, 설명]. hero 는 사람형만 */
export const DETAIL: [string, string, string][] = [['game', '게임용', '2만 면 · 기본'], ['light', '가볍게', '1만 면'], ['more', '정밀하게', '4만 면'], ['high', '고정밀', '5만 면 + 표면 다듬기'], ['hero', '얼굴 정밀', '얼굴을 확대해 따로 만들어 붙임 · 오래 걸림']];
export const TEXTURE: [number, string][] = [[2048, '기본'], [4096, '선명하게 · 파일이 커짐'], [1024, '가볍게']];

/** 가져온 원본 (FBX · GLB 에서 뼈대와 동작만 남긴 것) */
export interface Asset3D { id: string; name: string; bones: number; clips: string[] }

/** 무엇을 옮길까: [값, 표시, 설명] */
export const COPY_MODE: [string, string, string][] = [['rig', '뼈대까지', '원본과 같은 뼈 이름 · 구조 — 같은 게임 애니메이터에 쓸 때'], ['motion', '동작만', '이 모델의 뼈대는 그대로']];

/** 리깅·동작을 옮겨 받을 수 있는 작업 (복사 기능이 있는 서버는 missing 을 알려 준다) */
export const canCopy3d = (j: Job3D) => !active3d(j) && j.kind !== 'prop' && !!j.downloads.model && j.missing === false;

/** 고를 수 있는 원본: 가져온 에셋, 그다음 리깅된 다른 작업 */
export function copySources(assets: Asset3D[], jobs: Job3D[], self: string): { id: string; label: string; description: string }[] {
  return [
    ...assets.map((a) => ({ id: a.id, label: a.name, description: `가져온 에셋 · 뼈 ${a.bones}개 · 동작 ${a.clips.length}개` })),
    ...jobs.filter((j) => j.id !== self && !active3d(j) && !j.missing && (j.downloads.rigged || j.downloads.animated || j.downloads.copied))
      .map((j) => ({ id: j.id, label: j.title, description: `만든 모델 · ${j.downloads.copied || j.downloads.animated ? '동작 있음' : '리깅만'}` })),
  ];
}

/** 이어서 할 수 있는 일: [표시, up_to] */
export function more3d(j: Job3D): [string, string][] {
  const d = j.downloads, out: [string, string][] = [];
  if (active3d(j) || !d.model) return out;
  if (j.kind !== 'prop') out.push([d.animated ? '다른 동작 넣기' : '동작 넣기', 'animated']);
  if (j.kind !== 'prop' && !d.rigged) out.push(['리깅하기', 'rigged']);
  if (canCopy3d(j)) out.push(['기존 에셋에서 리깅 · 동작 복사', 'copy']);
  if (j.rig_detail) out.push(['정밀도를 바꿔 다시 정리 (고정밀 · 얼굴 정밀 · 텍스처)', 'refine']);
  if (d.rigged && j.rig_detail) out.push(['리깅 정밀도 바꾸기 (뼈 개수)', 'bones']);
  if (!d.finished && !d.rigged) out.push(['정리하기 (게임용으로 면 줄이기)', 'finished']);
  return out;
}

/** 누가 시작했나 */
export const starter3d = (j: Job3D) => (j.source?.startsWith('mcp:') ? (/claude/i.test(j.source) ? 'Claude' : '외부 AI') : j.source === 'web' ? '웹 화면' : '');

export const active3d = (j: Job3D) => j.status === 'queued' || j.status === 'preparing' || j.status === 'running';

/** 가장 많이 진행된 결과 파일의 단계 */
export const lastStep = (j: Job3D) => ORDER.find((s) => j.downloads[s]);

export function describe3d(j: Job3D): string {
  const time = `${Math.floor(j.elapsed / 60)}분 ${Math.round(j.elapsed % 60)}초`;
  const road = j.steps.map((s) => (j.status === 'done' || j.downloads[s] ? `✓ ${STEP[s]}` : j.current === s ? `▶ ${STEP[s]}` : STEP[s])).join(' → ');
  const head = { queued: '대기 중', preparing: '준비 중', running: '만드는 중', done: '완료', error: '실패', cancelled: '취소됨' }[j.status];
  const tail = j.status === 'done' ? '\n`/3d 저장` 프로젝트에 넣기 · `/3d 뷰어` 브라우저로 보기' : j.error ? `\n${j.error}` : '';
  return `🧊 3D **${j.title}** ${head} · ${time}${j.status === 'queued' && j.message ? `\n${j.message}` : ''}\n${road}${j.note ? `\n${j.note}` : ''}${tail}`;
}

/** 파일 이름으로 쓸 수 있게 */
export const safeName = (s: string) => s.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').replace(/^\.+/, '').trim().slice(0, 60) || 'model';
