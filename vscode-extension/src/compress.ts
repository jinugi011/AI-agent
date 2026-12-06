/** 대화 압축 (순수 로직 · IntelliJ Compress.kt 와 같은 규칙).
 *  1) 같은 파일의 예전 READ 결과(뒤에 다시 READ 했거나 수정한 것)는 내용을 지운다 — 낡은 코드를 보고 EDIT 하는 실수도 막는다
 *  2) 그래도 길면 모델이 지금까지의 작업을 구조화된 요약으로 만들고, 오래된 대화를 그 요약으로 바꾼다
 *     (요약 요청은 지금 대화 뒤에 덧붙이므로 엔진이 앞부분을 재사용 → 빠름) */

export interface Msg { role: 'system' | 'user' | 'assistant'; content: string }

const RESULT_HEAD = /^\[(READ|LIST|GREP|FIND|OUTLINE|SYMBOL|REFS|SEARCH|EDIT|FILE|Edit|Create|RUN|TEST|CHECK|PLAY|WEB|FETCH|DOWNLOAD|MCP|DELETE|MOVE|MKDIR|IMAGE|자동|관련|빌드|막힘|영향|화면|수정|전체|요청)\b/;

/** '[도구 결과]' 메시지를 결과 단위로 나눈다 (각 결과는 줄 맨 앞 '[도구이름 …' 으로 시작) */
export function splitResults(content: string): string[] {
  const body = content.replace(/^\[도구 결과\]\n?/, '');
  const parts: string[] = [];
  let cur: string[] = [];
  const lines = body.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (cur.length && lines[i - 1] === '' && RESULT_HEAD.test(l)) {
      parts.push(cur.join('\n').replace(/\n+$/, ''));
      cur = [];
    }
    cur.push(l);
  }
  if (cur.length) parts.push(cur.join('\n').replace(/\n+$/, ''));
  return parts;
}

const readPath = (part: string) => /^\[READ ([^\]\n]+?)(?::\d+-\d+)?\]/.exec(part)?.[1]?.trim() ?? '';
const editPath = (part: string) => /^\[(?:EDIT|FILE|Edit|Create) ([^\]\n]+?)\]/.exec(part)?.[1]?.replace(/\s+(완료|실패).*$/, '').trim() ?? '';

/** 예전 READ 결과 지우기: 같은 파일을 뒤에서 다시 READ 했거나 수정했으면 앞의 READ 본문은 낡은 내용 → 한 줄로.
 *  keepLast: 마지막 N개 메시지는 손대지 않음 (방금 본 내용). 반환: 줄인 글자 수 */
export function dropStaleReads(history: Msg[], keepLast = 2): number {
  let saved = 0;
  const laterTouched = new Set<string>(); // 뒤에서 다시 READ/수정한 파일
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role !== 'user' || !m.content.startsWith('[도구 결과]')) {
      if (m.role === 'assistant') for (const x of m.content.matchAll(/^<<<(?:EDIT|FILE) ([^\n>:]+)/gm)) laterTouched.add(x[1].trim());
      continue;
    }
    const parts = splitResults(m.content);
    let changed = false;
    const out = parts.map((p) => {
      const rp = readPath(p);
      if (rp && laterTouched.has(rp) && i < history.length - keepLast && p.length > 300) {
        changed = true;
        return `[READ ${rp}] (예전에 읽은 내용 — 뒤에서 다시 읽었거나 수정해서 생략. 지금 내용은 다시 READ)`;
      }
      return p;
    });
    for (const p of parts) {
      const rp = readPath(p) || editPath(p);
      if (rp) laterTouched.add(rp);
    }
    if (changed) {
      const next = `[도구 결과]\n${out.join('\n\n')}`;
      saved += m.content.length - next.length;
      history[i] = { ...m, content: next };
    }
  }
  return saved;
}

export const SUMMARY_PROMPT = `[대화 압축 요청 — 도구를 쓰지 말고 요약만]
대화가 길어져 오래된 부분을 요약으로 바꿉니다. 지금까지의 작업을 아래 형식으로 정리하세요. 코드 전체를 옮기지 말고, 이어서 작업하는 데 꼭 필요한 사실만.
## 목표
(사용자 요청 한두 줄 — 원래 표현 그대로)
## 한 일
- 수정·생성한 파일과 무엇을 바꿨는지 (경로 포함)
## 알아낸 것
- 구조·원인·중요한 함수/클래스 이름과 위치(경로:줄), 확인한 설정 값
## 실패와 시도한 방법
- 무엇이 왜 실패했고 어떤 방법을 시도했는지 (다시 반복하지 않도록)
## 남은 일
- 다음에 할 일 순서대로
## 주의
- 사용자 선호·제약, 건드리면 안 되는 것`;

/** 모델 요약 → 대화를 [요약 + 이번 요청] + 최근 메시지로 바꾼 새 기록. request: 이번 요청 메시지(없으면 요약만). */
export function rebuildWithSummary(history: Msg[], summary: string, request: Msg | undefined, keepLast = 2): Msg[] {
  const clean = summary.replace(/<<<[\s\S]*?>>>/g, '').trim().slice(0, 6000);
  const head = `[이전 작업 요약 — 대화가 길어 압축함. 자세한 코드는 필요할 때 READ 로 다시 확인]\n${clean}`;
  let tail = keepLast > 0 ? history.slice(-keepLast) : [];
  if (request && tail.includes(request)) tail = tail.slice(tail.indexOf(request) + 1);
  while (tail.length && tail[0].role !== 'assistant') tail = tail.slice(1); // user 다음은 assistant 로 시작
  const first: Msg = request ? { role: 'user', content: `${head}\n\n${request.content}` } : { role: 'user', content: head };
  const out: Msg[] = [first];
  if (!request && !tail.length) out.push({ role: 'assistant', content: '요약을 확인했습니다. 이어서 진행하겠습니다.' });
  return [...out, ...tail];
}

export const historyChars = (h: Msg[]) => h.reduce((n, m) => n + m.content.length, 0);
