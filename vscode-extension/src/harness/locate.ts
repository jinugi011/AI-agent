/** 찾기 단계 ①: 스크린샷 → 화면(소스) 찾기: 화면에 보이는 글자를 프로젝트에서 직접 찾아 화면별로 점수를 매긴다 (모델 추측에 맡기지 않음).
 *  - 글자가 코드에 그대로 있으면 직접 일치, 다국어(i18n) 메시지 값이면 키를 찾아 그 키를 쓰는 코드로 연결
 *  - 여러 화면에 흔한 글자(조회·저장·닫기)는 가중치를 낮춘다 (화면 수에 반비례)
 *  - 화면 단위: 경로의 화면 ID(PTW1010 등) · 없으면 폴더
 *  순수 로직 (IntelliJ harness/Locate.kt 와 같은 규칙). */
import { msg } from './spec';

export interface ScreenCandidate {
  screen: string;
  score: number;
  labels: string[];
  files: string[];
}

const SCREEN_ID_RE = /\b([A-Za-z]{2,5}\d{3,5})\b/g;
const COMMON = new Set(['조회', '검색', '저장', '삭제', '수정', '등록', '추가', '닫기', '확인', '취소', '초기화', '엑셀', '다운로드', '업로드', '출력', '인쇄',
  '이전', '다음', '목록', '선택', '전체', '번호', '비고', '상세', '신규', '적용', '예', '아니오', 'no', 'ok', 'yes', 'cancel', 'save', 'search', 'close']);

/** 화면 분석 글(비전 모델 출력)에서 화면에 보이는 글자 목록을 뽑는다 (## 글자 · ## 화면 식별 부분) */
export function screenLabels(desc: string, max = 40): string[] {
  const parts: string[] = [];
  const sec = /^##\s*(글자|화면 식별|텍스트|Text)[^\n]*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/gim;
  let m: RegExpExecArray | null;
  while ((m = sec.exec(desc))) parts.push(m[2]);
  const src = parts.length ? parts.join('\n') : desc;
  const out: string[] = [];
  for (const raw of src.split(/\n|\s[|·•]\s|,\s|\s\/\s|\t/)) {
    let t = raw.replace(/^[\s\-*•>#\d.)]+/, '').replace(/[`"'“”‘’\[\]]/g, '').replace(/\(추정\)/g, '').trim();
    t = t.replace(/^(제목|버튼|라벨|탭|메뉴|헤더|열|컬럼|입력창|placeholder)\s*[:：]\s*/i, '').trim();
    t = t.replace(/[:：]$/, '').trim();
    if (t.length < 2 || t.length > 30) continue;
    if (/^[\d\s.,:/\-]+$/.test(t)) continue;                 // 숫자·날짜
    if (/[가-힣]/.test(t) === false && !/[A-Za-z]{3,}/.test(t)) continue;
    if (/(입니다|습니다|있음|없음|보임|표시됨|배치|정렬|색상|위치|크기)$/.test(t)) continue; // 설명 문장
    if (COMMON.has(t.toLowerCase())) continue;
    if (!out.includes(t)) out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

export function screenIdsIn(text: string): string[] {
  return [...new Set([...text.matchAll(SCREEN_ID_RE)].map((x) => x[1].toUpperCase()))];
}

/** 파일 경로 → 화면 단위 (화면 ID 가 있으면 그것, 없으면 상위 폴더) */
export function screenOf(rel: string): string {
  const ids = screenIdsIn(rel.replace(/\.[^./]+$/, ''));
  if (ids.length) return ids[ids.length - 1];
  const dir = rel.split('/').slice(0, -1);
  return dir.slice(-2).join('/') || rel;
}

const I18N_PATH = /(^|\/)(i18n|locales?|lang|langs|messages?)(\/|[_.-])|message[^/]*\.properties$|messages?_[a-z]{2}.*\.properties$|\.(properties)$/i;
export function isI18nFile(rel: string): boolean {
  return I18N_PATH.test(rel) && /\.(properties|json|ya?ml|js|ts)$/i.test(rel);
}

export function decodeUnicode(s: string): string {
  return s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

/** 다국어 파일 한 줄에서 (키, 값) */
export function i18nEntries(text: string): [string, string][] {
  const out: [string, string][] = [];
  for (const line of decodeUnicode(text).split(/\r?\n/)) {
    let m = /^\s*([\w.\-]+)\s*[=:]\s*(.+?)\s*$/.exec(line);              // properties / yaml
    if (!m) m = /^\s*["']([\w.\-]+)["']\s*:\s*["'](.+?)["']\s*,?\s*$/.exec(line); // json / js 객체
    if (m && m[2]) out.push([m[1], m[2].replace(/^["']|["']$/g, '')]);
  }
  return out;
}

/** 글자별 일치 파일 → 화면 후보 점수 */
export function rankScreens(hits: Map<string, Set<string>>, top = 5): ScreenCandidate[] {
  const byScreen = new Map<string, { labels: Map<string, number>; files: Map<string, number> }>();
  const screensPerLabel = new Map<string, number>();
  for (const [label, files] of hits) {
    const screens = new Set([...files].map(screenOf));
    screensPerLabel.set(label, screens.size);
  }
  for (const [label, files] of hits) {
    const w = 1 / Math.max(1, screensPerLabel.get(label) ?? 1); // 흔한 글자일수록 낮게
    for (const f of files) {
      const s = screenOf(f);
      const e = byScreen.get(s) ?? { labels: new Map(), files: new Map() };
      e.labels.set(label, Math.max(e.labels.get(label) ?? 0, w));
      e.files.set(f, (e.files.get(f) ?? 0) + 1);
      byScreen.set(s, e);
    }
  }
  return [...byScreen.entries()]
    .map(([screen, e]) => ({
      screen,
      score: Math.round([...e.labels.values()].reduce((a, b) => a + b, 0) * 100) / 100,
      labels: [...e.labels.keys()],
      files: [...e.files.entries()].sort((a, b) => b[1] - a[1]).map(([f]) => f).slice(0, 6),
    }))
    .sort((a, b) => b.score - a.score || b.labels.length - a.labels.length)
    .slice(0, top);
}

/** 1위가 확실한지: 글자 2개 이상 + 2위보다 1.5배 이상 */
export function confident(c: ScreenCandidate[]): boolean {
  if (!c.length || c[0].labels.length < 2) return false;
  return c.length === 1 || c[0].score >= c[1].score * 1.5;
}

export function candidatesText(c: ScreenCandidate[]): string {
  return c.map((x, i) => `${i + 1}) ${x.screen} — 일치 문구 ${x.labels.length}개 (점수 ${x.score}): ${x.labels.slice(0, 6).map((l) => `'${l}'`).join(', ')}\n   파일: ${x.files.slice(0, 4).join(', ')}`).join('\n');
}

/** ① 찾기 결정 (요청·스크린샷만 보고, 파일 검색은 호출하는 쪽이 한다)
 *  - 요청에 화면 ID → 그 화면으로 고정
 *  - 스크린샷에 보이는 화면 ID 중 프로젝트에 있는 것이 하나 → 고정
 *  - 화면 글자 검색 결과: 1위가 확실하면 고정 · 애매하면 사용자에게 확인 · 없으면 모델이 사용자에게 묻고 멈추게 함 */
export type TargetDecision =
  | { kind: 'lock'; screen: string; files: string[]; note: string }
  | { kind: 'confirm'; screen: string; files: string[]; title: string; detail: string; deniedNote: string; lockedNote: string }
  | { kind: 'ask'; note: string }
  | { kind: 'none' };

export function decideTarget(input: { said: string[]; shown: string[]; labels: string[]; candidates: ScreenCandidate[] | null }): TargetDecision {
  if (input.said.length) {
    const screen = input.said.join(', ');
    return { kind: 'lock', screen, files: [], note: msg('locate.said', { screen }) };
  }
  if (input.shown.length === 1) {
    return { kind: 'lock', screen: input.shown[0], files: [], note: msg('locate.shown', { screen: input.shown[0] }) };
  }
  if (input.candidates === null || input.labels.length < 2) return { kind: 'none' };
  const c = input.candidates;
  if (!c.length) return { kind: 'ask', note: msg('locate.none', { labels: input.labels.slice(0, 8).join(', ') }) };
  const candidates = candidatesText(c);
  const lockedNote = msg('locate.locked', { screen: c[0].screen, candidates });
  if (confident(c)) return { kind: 'lock', screen: c[0].screen, files: c[0].files, note: lockedNote };
  return {
    kind: 'confirm', screen: c[0].screen, files: c[0].files,
    title: msg('locate.confirm.title', { screen: c[0].screen }),
    detail: msg('locate.confirm.detail', { screen: c[0].screen, candidates }),
    deniedNote: msg('locate.denied', { candidates }),
    lockedNote,
  };
}
