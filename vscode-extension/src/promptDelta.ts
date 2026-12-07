// 시스템 프롬프트 고정 + 바뀐 부분만 전달.
// 엔진은 대화 앞부분이 같으면 이전 계산(KV 캐시)을 재사용한다. 시스템 프롬프트 뒤쪽의 코딩 방법·git·폴더 구조가
// 요청마다 바뀌면 맨 앞부터 달라져 대화 전체를 다시 읽는다 (5만 토큰 ≈ 90초).
// 그래서 같은 대화에서는 처음 시스템 프롬프트를 그대로 두고, 새로 만든 것과 비교해 바뀐 '## 섹션'만
// 이번 사용자 메시지의 참고 자료 맨 앞에 "최신 정보"로 붙인다 → 모델은 최신 정보를 보고, 캐시도 유지된다.

const SECTION_CAP = 12000; // 섹션 하나가 너무 길면 (큰 폴더 구조) 앞부분만

/** '## 제목' 기준으로 나눈 섹션 (제목 → 본문 포함 전체). 첫 '##' 앞부분은 '' 키. */
export function sections(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const parts = text.split(/^(?=## )/m);
  for (const p of parts) {
    const title = p.startsWith('## ') ? p.slice(3, p.indexOf('\n') < 0 ? p.length : p.indexOf('\n')).trim() : '';
    out.set(title, p.trimEnd());
  }
  return out;
}

/** prev(지난번에 만든 시스템 프롬프트)와 next(이번에 새로 만든 것)의 차이 → 사용자 메시지에 넣을 블록 ('' = 같음). */
export function systemUpdate(prev: string, next: string): string {
  if (!prev || prev === next) return '';
  const a = sections(prev);
  const b = sections(next);
  const changed: string[] = [];
  for (const [title, body] of b) {
    if (a.get(title) === body) continue;
    const shown = body.length > SECTION_CAP ? body.slice(0, SECTION_CAP) + '\n…(생략)' : body;
    changed.push(title ? shown : `## (기본 안내 갱신)\n${shown}`);
  }
  if (!changed.length) return '';
  return '(최신 프로젝트 정보 — 시스템 프롬프트의 같은 제목 섹션보다 이 내용이 최신이다. 이것을 기준으로 판단할 것)\n' +
    changed.join('\n\n');
}
