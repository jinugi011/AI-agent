/** 영향 범위 분석: 파일을 고친 뒤 '다른 파일이 쓰는 정의'(함수·메서드 시그니처, 클래스·타입, DTO 필드, API 경로,
 * MyBatis 쿼리 id 등)가 바뀌거나 없어졌는지 찾아, 그 이름을 쓰는 다른 파일을 에이전트에게 알려 주기 위한 순수 로직.
 * (VS Code · IntelliJ 플러그인이 같은 규칙을 쓴다 — Kotlin Impact.kt 와 맞출 것) */

export interface ChangedDef {
  name: string;
  kind: 'changed' | 'removed' | 'props';
  before: string;
  after?: string;
  /** kind 'props': 컴포넌트에서 빠진 prop 이름들 · 이 파일 안에서 아직 쓰는 것 */
  props?: string[];
  stillUsed?: string[];
}

// 너무 흔해서 사용처 검색이 의미 없는 이름
const GENERIC = new Set([
  'constructor', 'render', 'main', 'init', 'build', 'get', 'set', 'run', 'call', 'apply', 'toString', 'equals', 'hashCode',
  'value', 'name', 'id', 'type', 'data', 'props', 'state', 'children', 'key', 'index', 'item', 'items', 'list', 'result',
  'default', 'handle', 'update', 'create', 'delete', 'remove', 'add', 'save', 'load', 'close', 'open', 'start', 'stop',
  'onClick', 'onChange', 'setUp', 'tearDown', 'test', 'it', 'describe', 'if', 'for', 'while', 'switch', 'catch', 'return',
  'new', 'this', 'super', 'self', 'cls', 'args', 'kwargs', 'options', 'config', 'params', 'response', 'request', 'error',
]);

const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'new', 'else', 'do', 'try', 'function', 'await', 'typeof', 'sizeof', 'synchronized']);

/** 한 줄에서 '정의'를 찾는다 → [이름, 정규화한 시그니처] (없으면 undefined) */
function defOf(line: string, ext: string, inType: boolean): [string, string] | undefined {
  const l = line.replace(/\s+/g, ' ').trim();
  if (!l || /^(\/\/|\*|\/\*|#(?!\[)|--|<!--)/.test(l)) return undefined;
  let m: RegExpExecArray | null;
  // 비공개 정의는 다른 파일이 쓸 수 없다
  const isPrivate = /^(private|fileprivate)\b/.test(l) || /^(?:export )?(?:const|let|var|function|def) _/.test(l);
  if (isPrivate) return undefined;

  // ---- 공통: API 경로 · MyBatis ----
  if ((m = /@(?:Get|Post|Put|Delete|Patch|Request)Mapping\s*\(\s*(?:value\s*=\s*|path\s*=\s*)?\{?\s*"([^"]+)"/.exec(l))) return [m[1], l];
  if ((m = /<(select|insert|update|delete|sql|resultMap)\b[^>]*\bid="(\w+)"/.exec(l))) return [m[2], l.replace(/>.*$/, '>')];

  if (/^(ts|tsx|js|jsx|mjs|cjs|vue|svelte)$/.test(ext)) {
    if ((m = /^(?:export )?(?:default )?(?:abstract )?(class|interface|enum|type) (\w+)/.exec(l))) return [m[2], l.replace(/\{.*$/, '').trim()];
    if ((m = /^(?:export )?(?:default )?(?:async )?function\*? ?(\w+)\s*(<[^>]*>)?\s*\(([^)]*)\)?/.exec(l))) return [m[1], l.replace(/\{\s*$/, '').trim()];
    if ((m = /^(?:export )?(?:const|let|var) (\w+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(([^)]*)\)|(\w+))\s*(?::[^=]+)?=>/.exec(l))) return [m[1], l.replace(/=>.*$/, '=>').trim()];
    if ((m = /^(?:export )?(?:const|let|var) (\w+)\s*=\s*(?:React\.)?(?:memo|forwardRef|styled|create\w*)\b/.exec(l))) return [m[1], l.slice(0, 160)];
    if (inType && (m = /^(?:readonly )?(\w+)(\?)?\s*:\s*([^;,]+)[;,]?$/.exec(l))) return [m[1], `${m[1]}${m[2] ?? ''}: ${m[3].trim()}`];
    // 클래스 메서드 (public/protected/static/async)
    if ((m = /^(?:public |protected |static |async |override |readonly )*(\w+)\s*(<[^>]*>)?\s*\(([^)]*)\)\s*(?::\s*[^{]+)?\{?$/.exec(l)) && !KEYWORDS.has(m[1])) return [m[1], l.replace(/\{\s*$/, '').trim()];
    return undefined;
  }
  if (/^(java|kt|kts|dart|cs|scala|groovy)$/.test(ext)) {
    if ((m = /^(?:public |protected |internal |abstract |final |sealed |open |data |static |partial )*(class|interface|enum|record|object) (\w+)/.exec(l))) return [m[2], l.replace(/\{.*$/, '').trim()];
    if (ext === 'kt' || ext === 'kts') {
      if ((m = /^(?:public |protected |internal |override |open |suspend |inline |operator )*fun (?:<[^>]*> )?(?:[\w.]+\.)?(\w+)\s*\(([^)]*)\)?/.exec(l))) return [m[1], l.replace(/[={]\s*$/, '').trim()];
      if (inType && (m = /^(?:public |protected |internal |override |open )*va[lr] (\w+)\s*:\s*([^=]+)/.exec(l))) return [m[1], l.replace(/=.*$/, '').trim()];
      return undefined;
    }
    // Java · C# · Dart 메서드: [수식어] 반환형 이름(인자) [throws ...] {
    if ((m = /^(?:@\w+(?:\([^)]*\))? )*(?:public |protected |static |final |abstract |synchronized |default |override |virtual |async |Future<[^>]*> )*(?:<[^>]+> )?[\w<>\[\],.? ]+? (\w+)\s*\(([^)]*)\)?\s*(?:throws [\w., ]+)?\s*[{;]?$/.exec(l))
      && !KEYWORDS.has(m[1]) && !/^(return|new|else|throw) /.test(l) && !/=/.test(l.split('(')[0])) return [m[1], l.replace(/\{\s*$/, '').trim()];
    // DTO 필드 (클래스 본문의 멤버 변수: 다른 파일의 getter/setter·매퍼·프론트 필드명과 연결됨)
    if (inType && (m = /^(?:@\w+(?:\([^)]*\))? )*(?:public |protected |static |final )*[\w<>\[\],.? ]+ (\w+)\s*(?:=[^;]*)?;$/.exec(l)) && !/^(return|throw|import|package) /.test(l)) return [m[1], l.replace(/=.*$/, '').replace(/;$/, '').trim()];
    return undefined;
  }
  if (ext === 'py') {
    if ((m = /^(?:async )?def (\w+)\s*\(([^)]*)\)?/.exec(l))) return [m[1], l.replace(/:\s*$/, '')];
    if ((m = /^class (\w+)/.exec(l))) return [m[1], l.replace(/:\s*$/, '')];
    return undefined;
  }
  if (ext === 'go') {
    if ((m = /^func (?:\([^)]*\) )?(\w+)\s*\(/.exec(l)) && /^[A-Z]/.test(m[1])) return [m[1], l.replace(/\{\s*$/, '').trim()];
    if ((m = /^type ([A-Z]\w*) /.exec(l))) return [m[1], l.replace(/\{\s*$/, '').trim()];
    return undefined;
  }
  if (ext === 'rs') {
    if ((m = /^pub(?:\([^)]*\))? (?:async )?fn (\w+)/.exec(l))) return [m[1], l.replace(/\{\s*$/, '').trim()];
    if ((m = /^pub(?:\([^)]*\))? (?:struct|enum|trait|type) (\w+)/.exec(l))) return [m[1], l.replace(/\{.*$/, '').trim()];
    return undefined;
  }
  if (ext === 'gd') {
    if ((m = /^(?:static )?func (\w+)\s*\(/.exec(l))) return [m[1], l.replace(/:\s*$/, '')];
    if ((m = /^signal (\w+)/.exec(l))) return [m[1], l];
    if ((m = /^class_name (\w+)/.exec(l))) return [m[1], l];
    return undefined;
  }
  if (ext === 'xml') return undefined;
  return undefined;
}

/** 파일 내용에서 공개 정의 목록 (이름 → 시그니처들) */
export function definitions(text: string, path: string): Map<string, string[]> {
  const ext = (/\.(\w+)$/.exec(path)?.[1] ?? '').toLowerCase();
  const out = new Map<string, string[]>();
  // 타입 본문(interface/type/class) 안인지: 필드 정의를 잡기 위해 중괄호 깊이로 추적
  let depth = 0;
  const typeDepths: number[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const inType = typeDepths.length > 0 && depth === typeDepths[typeDepths.length - 1] + 1;
    const d = defOf(raw, ext, inType);
    if (d && d[0].length >= 3 && !GENERIC.has(d[0])) {
      const list = out.get(d[0]) ?? [];
      list.push(d[1]);
      out.set(d[0], list);
    }
    if (/\b(class|interface|record|object|enum)\b|\btype \w+\s*=\s*\{/.test(line)) typeDepths.push(depth);
    for (const ch of line.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`/g, '')) {
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth = Math.max(0, depth - 1);
        while (typeDepths.length && depth <= typeDepths[typeDepths.length - 1]) typeDepths.pop();
      }
    }
  }
  return out;
}

// ---- React 컴포넌트 props (여러 줄 구조분해 · props.x · XxxProps 타입까지 한 번에) ----

/** text[open] 의 여는 괄호와 짝이 맞는 닫는 괄호 위치 (문자열은 건너뜀) */
function matchClose(text: string, open: number): number {
  const o = text[open];
  const c = o === '(' ? ')' : o === '{' ? '}' : o === '<' ? '>' : ']';
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch;
      for (i++; i < text.length && text[i] !== q; i++) if (text[i] === '\\') i++;
      continue;
    }
    if (ch === o) depth++;
    else if (ch === c && --depth === 0) return i;
  }
  return -1;
}

/** 괄호 깊이 0 의 쉼표로 나눔 */
function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if ('({[<'.includes(ch)) depth++;
    else if (')}]>'.includes(ch)) depth = Math.max(0, depth - 1);
    if ((ch === ',' || ch === ';' || ch === '\n') && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

/** `{ a, b = 1, c: renamed, ...rest }` 또는 타입 본문 `{ a: string; b?: number }` 의 키 이름들 */
function keysOf(body: string): string[] {
  const out: string[] = [];
  for (const part of splitTop(body)) {
    if (part.startsWith('...') || part.startsWith('//') || part.startsWith('/*') || part.startsWith('*')) continue;
    const m = /^(?:readonly\s+)?['"]?([A-Za-z_$][\w$]*)['"]?\s*[?:=]?/.exec(part);
    if (m) out.push(m[1]);
  }
  return out;
}

/** 파일 안 컴포넌트(대문자 이름) → prop 이름 집합 */
export function componentProps(text: string, path: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  if (!/\.(tsx?|jsx?|mjs|cjs)$/i.test(path)) return out;
  const src = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`])\/\/[^\n]*/g, (m, p1) => p1 + ' '.repeat(m.length - p1.length));
  // 타입 이름 → 필드
  const types = new Map<string, string[]>();
  const tre = /\b(?:interface\s+(\w+)(?:<[^>]*>)?(?:\s+extends\s+[^{]+)?\s*\{|type\s+(\w+)(?:<[^>]*>)?\s*=\s*\{)/g;
  for (let m; (m = tre.exec(src));) {
    const open = m.index + m[0].length - 1;
    const close = matchClose(src, open);
    if (close > open) types.set(m[1] ?? m[2], keysOf(src.slice(open + 1, close)));
  }
  const add = (comp: string, names: Iterable<string>) => {
    const set = out.get(comp) ?? new Set<string>();
    for (const n of names) set.add(n);
    out.set(comp, set);
  };
  const fromParam = (comp: string, param: string, annot: string) => {
    const p = param.trim();
    let typeText = annot;
    if (p.startsWith('{')) {
      const close = matchClose(p, 0);
      if (close > 0) { add(comp, keysOf(p.slice(1, close))); typeText += ' ' + p.slice(close + 1); }
    } else {
      const m = /^([A-Za-z_$][\w$]*)/.exec(p);
      if (m) {
        typeText += ' ' + p.slice(m[1].length);
        const names: string[] = [];
        const ure = new RegExp(`\\b${m[1]}\\??\\.([A-Za-z_$][\\w$]*)`, 'g');
        for (let u; (u = ure.exec(src));) names.push(u[1]);
        const dre = new RegExp(`(?:const|let|var)\\s*\\{([^}]*)\\}\\s*=\\s*${m[1]}\\b`, 'g');
        for (let u; (u = dre.exec(src));) names.push(...keysOf(u[1]));
        add(comp, names);
      }
    }
    // 인라인 타입 `: { a: string }` 또는 타입 이름 (CardProps, React.FC<CardProps>)
    const inline = /:\s*\{/.exec(typeText);
    if (inline) { const o = inline.index + inline[0].length - 1; const c = matchClose(typeText, o); if (c > o) add(comp, keysOf(typeText.slice(o + 1, c))); }
    for (const t of typeText.match(/\b[A-Z]\w*/g) ?? []) if (types.has(t)) add(comp, types.get(t)!);
    if (!out.has(comp)) out.set(comp, new Set());
  };
  // function Card(...) / const Card = (...) => / const Card: FC<P> = memo(function (...) / forwardRef((...) =>
  const fre = /\bfunction\s+([A-Z]\w*)\s*(?:<[^>(]*>)?\s*\(/g;
  for (let m; (m = fre.exec(src));) {
    const open = m.index + m[0].length - 1;
    const close = matchClose(src, open);
    if (close > open) fromParam(m[1], src.slice(open + 1, close), src.slice(close + 1, close + 120).split(/[{=]/)[0]);
  }
  const cre = /\b(?:const|let|var)\s+([A-Z]\w*)\s*(:[^=]+)?=\s*(?:(?:React\.)?(?:memo|forwardRef)\s*(?:<[^>]*>)?\s*\(\s*)*(?:function\s*\w*\s*)?(?:async\s*)?(?:<[^>(]*>\s*)?\(/g;
  for (let m; (m = cre.exec(src));) {
    const open = m.index + m[0].length - 1;
    const close = matchClose(src, open);
    if (close <= open) continue;
    const tail = src.slice(close + 1, close + 200);
    if (!/^\s*(?::[^=]*)?=>/.test(tail) && !/function\s*\w*\s*\($/.test(src.slice(m.index, open + 1))) continue;
    fromParam(m[1], src.slice(open + 1, close).split(/,(?![^{}]*\})/)[0], (m[2] ?? '') + ' ' + tail.split('=>')[0]);
  }
  // 클래스 컴포넌트: this.props.x · const { x } = this.props
  const kre = /\bclass\s+([A-Z]\w*)(?:<[^>]*>)?\s+extends\s+(?:React\.)?(?:Pure)?Component\s*(?:<\s*(\w+))?/g;
  for (let m; (m = kre.exec(src));) {
    const names: string[] = [];
    for (let u, r = /\bthis\.props\.([A-Za-z_$][\w$]*)/g; (u = r.exec(src));) names.push(u[1]);
    for (let u, r = /\{([^}]*)\}\s*=\s*this\.props\b/g; (u = r.exec(src));) names.push(...keysOf(u[1]));
    if (m[2] && types.has(m[2])) names.push(...types.get(m[2])!);
    add(m[1], names);
  }
  return out;
}

/** 컴포넌트에서 빠진 prop (다른 파일이 `<Card onClose=…>` 로 넘기고 있을 수 있음) */
export function changedProps(before: string, after: string, path: string): ChangedDef[] {
  const a = componentProps(before, path);
  if (!a.size) return [];
  const b = componentProps(after, path);
  const out: ChangedDef[] = [];
  for (const [comp, props] of a) {
    const now = b.get(comp);
    if (!now) continue; // 컴포넌트 자체 삭제는 changedDefinitions 가 잡는다
    const gone = [...props].filter((p) => !now.has(p));
    if (!gone.length) continue;
    const stillUsed = gone.filter((p) => new RegExp(`(?<![.\\w$'"])${p}\\b(?!\\s*[:=](?!=))`).test(after.replace(/\/\/[^\n]*/g, '')));
    out.push({ name: comp, kind: 'props', before: `${comp}({ ${[...props].join(', ')} })`, after: `${comp}({ ${[...now].join(', ')} })`, props: gone, stillUsed });
  }
  return out;
}

/** 고치기 전/후 내용을 비교해 시그니처가 바뀌었거나 없어진 공개 정의를 돌려준다 */
export function changedDefinitions(before: string, after: string, path: string): ChangedDef[] {
  if (!before || before === after) return [];
  const a = definitions(before, path);
  const b = definitions(after, path);
  const out: ChangedDef[] = [];
  for (const [name, sigs] of a) {
    const now = b.get(name);
    if (!now) { out.push({ name, kind: 'removed', before: sigs[0] }); continue; }
    // 오버로드가 있으면 집합으로 비교: 이전 시그니처 중 하나라도 사라졌으면 변경
    const gone = sigs.filter((s) => !now.includes(s));
    if (gone.length && now.length <= sigs.length) out.push({ name, kind: 'changed', before: gone[0], after: now.find((s) => !sigs.includes(s)) ?? now[0] });
  }
  // React: prop 이 빠지면 컴포넌트 이름으로 사용처(<Card …>)를 찾게 한다 — 같은 내용의 필드/시그니처 항목은 대체
  const props = changedProps(before, after, path);
  if (props.length) {
    const comps = new Set(props.map((p) => p.name));
    const gone = new Set(props.flatMap((p) => p.props ?? []));
    return [...props, ...out.filter((d) => !(comps.has(d.name) && d.kind === 'changed') && !gone.has(d.name))].slice(0, 12);
  }
  return out.slice(0, 12);
}

/** 사용처 검색용 정규식 (단어 경계 · API 경로는 그대로) */
export function usagePattern(name: string): string {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return /^[\w$]+$/.test(name) ? `\\b${esc}\\b` : esc;
}

/** 사용처 검색에서 뺄 파일 (문서·잠금 파일·빌드 결과) */
export function skipUsageFile(rel: string): boolean {
  return /\.(md|txt|lock|log|map|min\.js|snap)$/i.test(rel) || /(^|\/)(node_modules|dist|build|out|target|\.git|\.gradle|coverage)\//.test(rel)
    || /(package-lock|yarn\.lock|pnpm-lock)/.test(rel);
}

/** 에이전트에게 돌려줄 [영향 범위] 안내 */
export function impactNote(path: string, defs: ChangedDef[], usages: Map<string, string[]>): string {
  const lines: string[] = [];
  let files = 0;
  for (const d of defs) {
    const u = usages.get(d.name) ?? [];
    if (d.kind === 'props') {
      if (!u.length && !d.stillUsed?.length) continue;
      files += new Set(u.map((x) => x.split(':')[0])).size;
      const ps = (d.props ?? []).join(', ');
      lines.push(`- 컴포넌트 \`${d.name}\` 에서 prop 제거/이름 변경: ${ps}` + (u.length ? ` → 아래 <${d.name} …> 에서 ${ps} 를 넘기는 부분을 지우거나 새 이름으로 바꾸고, 그 값에만 쓰이던 상태·핸들러도 정리하세요` : ''));
      if (d.stillUsed?.length) lines.push(`    ⚠ ${path} 안에서 아직 ${d.stillUsed.join(', ')} 를 씁니다 → 정의되지 않은 변수 오류가 납니다. 그 사용도 함께 고치세요`);
    } else {
      if (!u.length) continue;
      files += new Set(u.map((x) => x.split(':')[0])).size;
      lines.push(d.kind === 'removed'
        ? `- 삭제/이름 변경됨: \`${d.before}\``
        : `- 바뀜: \`${d.before}\`  →  \`${d.after}\``);
    }
    for (const x of u.slice(0, 8)) lines.push(`    ${x.length > 220 ? x.slice(0, 220) + '…' : x}`);
    if (u.length > 8) lines.push(`    …외 ${u.length - 8}곳`);
  }
  if (!lines.length) return '';
  return `[영향 범위] ${path} 에서 다른 파일이 쓰는 정의가 바뀌었습니다 (사용처 ${files}개 파일):\n${lines.join('\n')}\n` +
    `→ 위 호출부·참조가 새 정의(인자 개수·타입·이름·반환값·경로)와 맞는지 확인하고, 안 맞으면 같은 작업 안에서 함께 고치세요. ` +
    `의도치 않게 바꾼 것이면 원래 시그니처를 유지하세요(새 인자는 선택값으로). 다 맞으면 그 이유를 한 줄로 말하세요.`;
}
