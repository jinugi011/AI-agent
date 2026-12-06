import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { applySearchReplace, applyVerifiedEdit, describeCall, lineDiffStats, parseGrepArg, parseToolCalls, readSpan, stripToolBlocks, toolDocs } from '../protocol';
import { extractOutline, formatGrep, scoreFileMatch } from '../grepFormat';

test('여러 도구를 등장 순서대로 파싱', () => {
  const text = `먼저 확인합니다.
<<<READ src/app.py:10-20>>>
<<<GREP def total>>>
<<<FILE src/new.py
print("<<<RUN rm -rf />>>")
FILE>>>
<<<EDIT src/app.py
<<<<<<< SEARCH
a = 1
=======
a = 2
>>>>>>> REPLACE
EDIT>>>
<<<RUN npm test>>>
<<<REMEMBER constraint language:python
pydantic v2 만 사용
REMEMBER>>>
<<<MODEL download 30b>>>`;
  const calls = parseToolCalls(text);
  assert.deepEqual(calls.map((c) => c.kind), ['read', 'grep', 'write', 'edit', 'run', 'remember', 'model']);
  assert.deepEqual(calls[0], { kind: 'read', path: 'src/app.py', start: 10, end: 20 });
  // FILE 본문 안의 <<<RUN …>>> 은 실행되면 안 된다
  assert.equal(calls.filter((c) => c.kind === 'run').length, 1);
  assert.deepEqual(calls[3], { kind: 'edit', path: 'src/app.py', blocks: [{ search: 'a = 1', replace: 'a = 2' }] });
  assert.deepEqual(calls[5], { kind: 'remember', memKind: 'constraint', scope: 'language', scopeValue: 'python', text: 'pydantic v2 만 사용' });
  assert.deepEqual(calls[6], { kind: 'model', action: 'download', arg: '30b' });
});

test('도구가 없으면 빈 배열 (턴 종료)', () => {
  assert.deepEqual(parseToolCalls('완료했습니다. `<<<READ x>>>` 형식은 줄 맨 앞에서만 인식'), []);
});

test('스트리밍 중 미완성 블록 숨김', () => {
  assert.equal(stripToolBlocks('수정할게요.\n<<<FILE a.py\nprint(1)'), '수정할게요.');
  assert.equal(stripToolBlocks('확인\n<<<READ a.py>>>\n끝'), '확인\n\n끝'.replace('\n\n', '\n\n'));
  assert.equal(stripToolBlocks('보는 중 <<'), '보는 중');
});

test('SEARCH/REPLACE: 정확 일치, 들여쓰기 차이 허용, 중복/실패 보고', () => {
  const src = 'def f():\n    return 1\n\ndef g():\n    return 1\n';
  assert.equal(applySearchReplace(src, [{ search: 'def f():\n    return 1', replace: 'def f():\n    return 2' }]).content,
    'def f():\n    return 2\n\ndef g():\n    return 1\n');
  const dup = applySearchReplace(src, [{ search: '    return 1', replace: 'x' }]);
  assert.equal(dup.applied, 0);
  assert.match(dup.failed[0], /여러 곳/);
  const loose = applySearchReplace('  a = 1  \n', [{ search: 'a = 1', replace: 'a = 3' }]);
  assert.equal(loose.content, '  a = 3  \n'); // indexOf 로 정확 일치
  const ws = applySearchReplace('if x:\n\ty = 1\n', [{ search: 'if x:\n    y = 1', replace: 'if x:\n\ty = 2' }]);
  assert.equal(ws.content, 'if x:\n\ty = 2\n');
  assert.equal(applySearchReplace(src, [{ search: 'nope', replace: '' }]).failed.length, 1);
});

test('diff 통계', () => {
  assert.deepEqual(lineDiffStats('a\nb\nc', 'a\nB\nc\nd'), { added: 2, removed: 1 });
  assert.deepEqual(lineDiffStats('', 'x\ny'), { added: 2, removed: 0 });
});

test('작업 로그 요약', () => {
  assert.equal(describeCall({ kind: 'read', path: 'a.py', start: 3, end: 9 }), 'READ a.py:3-9');
  assert.equal(describeCall({ kind: 'edit', path: 'b.py', blocks: [{ search: 'x', replace: 'y' }] }), 'EDIT b.py (1블록)');
  assert.equal(describeCall({ kind: 'write', path: 'c.py', content: 'a\nb' }), 'FILE c.py (2줄)');
});

test('Qwen 네이티브 tool_call 형식도 도구 호출로 해석', () => {
  const text = `헤더를 확인하겠습니다.
<tool_call>
<function=read_file>
<parameter=path>
src/Header.tsx
</parameter>
</function>
</tool_call>
<tool_call>
<function=str_replace>
<parameter=path>
src/Header.tsx
</parameter>
<parameter=old_str>
  <ThemeToggle />
</parameter>
<parameter=new_str>
</parameter>
</function>
</tool_call>
<tool_call>
<function=bash>
<parameter=command>
npm test
</parameter>
</function>
</tool_call>`;
  const calls = parseToolCalls(text);
  assert.deepEqual(calls.map((c) => c.kind), ['read', 'edit', 'run']);
  assert.equal((calls[0] as any).path, 'src/Header.tsx');
  assert.deepEqual((calls[1] as any).blocks, [{ search: '  <ThemeToggle />', replace: '' }]);
  assert.equal((calls[2] as any).command, 'npm test');
  assert.equal(stripToolBlocks(text), '헤더를 확인하겠습니다.');
});

test('알 수 없는 네이티브 함수는 그대로 둔다', () => {
  assert.equal(parseToolCalls('<function=unknown_tool><parameter=x>1</parameter></function>').length, 0);
});

test('인터넷·MCP 도구 파싱', () => {
  const text = `<<<WEB flutter riverpod 2 사용법>>>
<<<WEB image: pixel art cat>>>
<<<FETCH https://docs.flutter.dev/x>>>
<<<DOWNLOAD https://upload.wikimedia.org/a.png -> assets/cat.png>>>
<<<MCP context7/query-docs
{"libraryId": "/rrousselgit/riverpod", "query": "provider"}
MCP>>>
<<<MCP deepwiki/read_wiki_structure {"repoName": "fastapi/fastapi"}>>>`;
  const c = parseToolCalls(text) as any[];
  assert.deepEqual(c.map((x) => x.kind), ['web', 'web', 'fetch', 'download', 'mcp', 'mcp']);
  assert.equal(c[0].images, false);
  assert.equal(c[1].images, true);
  assert.equal(c[1].query, 'pixel art cat');
  assert.deepEqual([c[3].url, c[3].path], ['https://upload.wikimedia.org/a.png', 'assets/cat.png']);
  assert.deepEqual([c[4].server, c[4].tool, JSON.parse(c[4].args).query], ['context7', 'query-docs', 'provider']);
  assert.equal(JSON.parse(c[5].args).repoName, 'fastapi/fastapi');
  assert.equal(stripToolBlocks(text), '');
});

test('<tool:read> 태그 형식도 도구 호출로 인식', async () => {
  const { parseToolCalls } = await import('../protocol');
  const calls = parseToolCalls('<tool:read>frontend/src/A.tsx</tool:read>');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, 'read');
});

test('들여쓴 FILE 블록도 인식', () => {
  const c = parseToolCalls('  <<<FILE scripts/a.gd\n  extends Node\n  FILE>>>');
  assert.equal(c.length, 1);
});

test('경로 정리: res:// · 앞의 / · 작업 폴더 절대 경로', async () => {
  const Module = require('module');
  const orig = Module._load;
  Module._load = function (r: string, ...a: any[]) { return r === 'vscode' ? {} : orig.call(this, r, ...a); };
  const { cleanRel } = await import('../tools');
  Module._load = orig;
  assert.equal(cleanRel('d:\\Project2026\\YangGame', 'res://scripts/player.gd'), 'scripts/player.gd');
  assert.equal(cleanRel('d:\\Project2026\\YangGame', '/scripts/player.gd'), 'scripts/player.gd');
  assert.equal(cleanRel('d:\\Project2026\\YangGame', 'D:\\Project2026\\YangGame\\scenes\\main.tscn'), 'scenes/main.tscn');
  assert.equal(cleanRel('/Users/a/proj', '/Users/a/proj/src/x.ts'), 'src/x.ts');
  assert.equal(cleanRel('/Users/a/proj', './src/x.ts'), 'src/x.ts');
});

test('꺾쇠 없이 쓴 조회 도구 줄도 실행 (실제 모델 출력: READ `경로`)', () => {
  const { parseToolCalls } = require('../protocol');
  const calls = parseToolCalls('\n\nREAD `frontend/src/styles/safety/PTW2011.ts`\nREAD `frontend/src/views/safety/PTW2010/component/Ptw2011StatusFlow.tsx`');
  assert.deepEqual(calls.map((c: any) => `${c.kind}:${c.path}`), ['read:frontend/src/styles/safety/PTW2011.ts', 'read:frontend/src/views/safety/PTW2010/component/Ptw2011StatusFlow.tsx']);
  assert.deepEqual(parseToolCalls('READ frontend/src/a.ts').map((c: any) => c.kind), ['read']);
  assert.deepEqual(parseToolCalls('- GREP `barCard`').map((c: any) => `${c.kind}:${c.pattern}`), ['grep:barCard']);
  // 일반 문장·블록이 있는 응답은 건드리지 않음
  assert.deepEqual(parseToolCalls('READ the file first and then change it'), []);
  assert.deepEqual(parseToolCalls('먼저 확인합니다\n<<<READ a.ts>>>\nREAD b.ts').map((c: any) => c.path), ['a.ts']);
});

test('GREP 셸 플래그·따옴표·경로 분리·BRE \\| 정규화 및 신규 탐색 도구 파싱', () => {
  assert.deepEqual(parseGrepArg('-i "barCard" frontend/src/styles/'), { kind: 'grep', pattern: 'barCard', scope: 'frontend/src/styles/', ignoreCase: true });
  assert.deepEqual(parseGrepArg('-i "PTW\\|WorkPermit"'), { kind: 'grep', pattern: 'PTW|WorkPermit', ignoreCase: true });
  assert.deepEqual(parseGrepArg('"viewer:" frontend/src/styles/ehscommon/common-grid.ts'), { kind: 'grep', pattern: 'viewer:', scope: 'frontend/src/styles/ehscommon/common-grid.ts' });
  assert.deepEqual(parseGrepArg('-C 2 -w barCard src/'), { kind: 'grep', pattern: 'barCard', scope: 'src/', word: true, context: 2 });
  assert.deepEqual(parseGrepArg('barCard src/**/*.tsx'), { kind: 'grep', pattern: 'barCard', scope: 'src/**/*.tsx' });
  assert.deepEqual(parseGrepArg('def total'), { kind: 'grep', pattern: 'def total' });
  assert.deepEqual(parseGrepArg('src/components :: button'), { kind: 'grep', pattern: 'button', scope: 'src/components' });

  const calls = parseToolCalls('<<<FIND PTW2011>>>\n<<<OUTLINE src/A.tsx>>>\n<<<SYMBOL barCard>>>\n<<<REFS src/A.tsx:10>>>');
  assert.deepEqual(calls, [
    { kind: 'find', query: 'PTW2011' },
    { kind: 'outline', path: 'src/A.tsx' },
    { kind: 'symbol', name: 'barCard' },
    { kind: 'refs', target: 'src/A.tsx:10' },
  ]);
});

test('EDIT 들여쓰기 보정·줄번호 접두어 제거·CRLF 보존·줄 범위 힌트', () => {
  const src = 'export const wizStep = {\r\n    barCard:\r\n      "bg-[#fff1f5]",\r\n};\r\n';
  const span = readSpan(src).span;
  // 1) 들여쓰기 차이 보정 + CRLF 보존
  const r1 = applyVerifiedEdit(src, [{ search: '  barCard:\n    "bg-[#fff1f5]",', replace: '  barCard:\n    "bg-white",' }], [span]);
  assert.equal(r1.applied, 1);
  assert.ok(r1.content.includes('    barCard:\r\n      "bg-white",\r\n'));

  // 2) READ 줄 번호 접두어(  2| ) 실수 복사 자동 제거
  const r2 = applyVerifiedEdit(src, [{ search: '   2|     barCard:\n   3|       "bg-[#fff1f5]",', replace: '   2|     barCard:\n   3|       "bg-black",' }], [span]);
  assert.equal(r2.applied, 1);
  assert.ok(r2.content.includes('      "bg-black",\r\n'));

  // 3) 중복 코드에서 줄 범위 힌트로 특정 위치만 교체
  const dup = 'const a = 1;\nconst x = 0;\nconst b = 2;\nconst x = 0;\n';
  const r3 = applyVerifiedEdit(dup, [{ search: 'const x = 0;', replace: 'const x = 99;' }], [readSpan(dup).span], { start: 3, end: 4 });
  assert.equal(r3.applied, 1);
  assert.equal(r3.content, 'const a = 1;\nconst x = 0;\nconst b = 2;\nconst x = 99;\n');
});

test('formatGrep 소스 우선 정렬 · scoreFileMatch · extractOutline', () => {
  const lines = [
    'docs/guide.md:10:barCard 설명',
    'frontend/src/styles/common-wizard.ts:108:barCard: "bg-white"',
  ];
  const formatted = formatGrep(lines);
  assert.ok(formatted.indexOf('common-wizard.ts') < formatted.indexOf('docs/guide.md'));

  assert.ok(scoreFileMatch('frontend/src/views/safety/PTW2010/PTW2011.tsx', 'PTW2011') > scoreFileMatch('docs/PTW2011.md', 'PTW2011'));
  const outline = extractOutline('export const wizStep = {\n  barCard: "bg-white",\n};\nexport function render() {}\n', 'common-wizard.ts');
  assert.ok(outline.some((l) => l.includes('barCard')) && outline.some((l) => l.includes('render')));
});

test('toolDocs 조건부 주입: 업무 코딩 시 IMAGE/PLAY/MCP/CONNECT 생략해 프롬프트 다이어트', () => {
  const full = toolDocs();
  const slim = toolDocs({ includeImage: false, includePlay: false, includeMcp: false, isRemote: true });
  assert.ok(full.includes('<<<IMAGE') && full.includes('<<<CONNECT') && full.includes('<<<MCP'));
  assert.ok(!slim.includes('<<<IMAGE') && !slim.includes('<<<CONNECT') && !slim.includes('<<<MCP'));
  assert.ok(slim.includes('<<<FIND') && slim.includes('<<<OUTLINE') && slim.includes('<<<EDIT'));
  assert.ok(slim.length < full.length - 1000);
});

test('범위 밖의 원문은 교체하지 않으며 블록 하나라도 실패하면 적용하지 않는다', () => {
  const file = 'const a = 1;\n  const b = 2;\n';
  const spans = [readSpan(file).span];
  const first = { search: 'const a = 1;', replace: 'const a = 10;' };
  const second = { search: 'const b = 2;', replace: 'const b = 20;' };
  const outside = applyVerifiedEdit(file, [first, second], spans, { start: 1, end: 1 });
  assert.equal(outside.applied, 0);
  assert.equal(outside.content, file);
  const invalid = applyVerifiedEdit(file, [first], spans, { start: 0, end: 1 });
  assert.equal(invalid.applied, 0);
  assert.equal(invalid.content, file);
});
