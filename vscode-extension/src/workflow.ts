import type { VerificationKind, VerificationStatus } from './agentWorkflow';

export type WorkflowMode = 'implementation' | 'harness' | 'change';

export interface FileChangeReport {
  path: string;
  action: 'created' | 'modified' | 'deleted' | 'moved';
  added: number;
  removed: number;
  diff: string;
  content: string;
}

export interface TestResultReport {
  kind?: VerificationKind;
  command: string;
  passed: boolean;
  output: string;
}

export interface ExecutionReport {
  summary: string;
  steps: number;
  duration_sec: number;
  outcome: string;
  verification_status?: VerificationStatus;
  changed_files: FileChangeReport[];
  test_results: TestResultReport[];
  tool_logs: string[];
  docs_used: { source: string; status: string; chars?: number; note?: string }[];
}

export function workflowRequest(text: string): { goal: string; mode: WorkflowMode } {
  const trimmed = text.trim();
  const harness = trimmed.match(/^(?:하네스|harness)(?:\s+|$)([\s\S]*)/i);
  if (harness) return { goal: harness[1].trim(), mode: 'harness' };
  const change = trimmed.match(/^(?:수정|변경|change)(?:\s+|$)([\s\S]*)/i);
  if (change) return { goal: change[1].trim(), mode: 'change' };
  return { goal: trimmed, mode: 'implementation' };
}

export function workflowTask(goal: string, output: string): string {
  return `사용자 요구사항:\n${goal}\n\n아래 명세에 따라 현재 열린 프로젝트에서 구현하고 검증하세요.\n${output}`;
}

export function changeTaskPrompt(task: string, docsSection = ''): string {
  return `[기존 코드 수정 모드] 아래 변경 명세와 영향 분석을 바탕으로 기존 코드를 최소 범위로 안전하게 수정하고 검증하세요.\n` +
    `- 수정 대상 파일과 영향 범위 파일은 반드시 READ/GREP 로 실제 코드를 확인한 뒤 EDIT 로 수정하세요.\n` +
    `- 기존 동작·API 형식·다른 화면이 깨지지 않도록 하고, 수정 후 빌드/테스트로 검증하세요.\n` +
    (docsSection ? `\n${docsSection}\n` : '') +
    `\n${task}`;
}

/** 변경 전/후 텍스트에서 unified diff 생성 (웹 실행 결과 상세 보기용). */
export function buildUnifiedDiff(before: string | null, after: string | null, filePath: string, ctx = 3, maxChars = 55_000): string {
  const a = before === null ? [] : before.replace(/\r\n/g, '\n').split('\n');
  const b = after === null ? [] : after.replace(/\r\n/g, '\n').split('\n');
  if (a.length && a[a.length - 1] === '') a.pop();
  if (b.length && b[b.length - 1] === '') b.pop();
  const header = `--- ${before === null ? '/dev/null' : `a/${filePath}`}\n+++ ${after === null ? '/dev/null' : `b/${filePath}`}`;
  if (before === null) {
    const body = b.map((l) => `+${l}`).join('\n');
    return `${header}\n@@ -0,0 +1,${b.length} @@\n${body}`.slice(0, maxChars);
  }
  if (after === null) {
    const body = a.map((l) => `-${l}`).join('\n');
    return `${header}\n@@ -1,${a.length} +0,0 @@\n${body}`.slice(0, maxChars);
  }
  // 공통 앞/뒤 줄을 먼저 잘라내어 LCS 테이블 크기를 최소화
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  if (prefix + suffix === a.length && a.length === b.length) return '';

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  type Op = { kind: ' ' | '-' | '+'; line: string; oa: number; ob: number };
  const ops: Op[] = [];
  for (let i = 0; i < prefix; i++) ops.push({ kind: ' ', line: a[i], oa: i + 1, ob: i + 1 });

  if (midA.length * midB.length <= 250_000) {
    const m = midA.length, n = midB.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i * (n + 1) + j] = midA[i] === midB[j]
          ? dp[(i + 1) * (n + 1) + (j + 1)] + 1
          : Math.max(dp[(i + 1) * (n + 1) + j], dp[i * (n + 1) + (j + 1)]);
      }
    }
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) { ops.push({ kind: ' ', line: midA[i], oa: prefix + i + 1, ob: prefix + j + 1 }); i++; j++; }
      else if (dp[(i + 1) * (n + 1) + j] >= dp[i * (n + 1) + (j + 1)]) { ops.push({ kind: '-', line: midA[i], oa: prefix + i + 1, ob: prefix + j + 1 }); i++; }
      else { ops.push({ kind: '+', line: midB[j], oa: prefix + i + 1, ob: prefix + j + 1 }); j++; }
    }
    while (i < m) { ops.push({ kind: '-', line: midA[i], oa: prefix + i + 1, ob: prefix + j + 1 }); i++; }
    while (j < n) { ops.push({ kind: '+', line: midB[j], oa: prefix + i + 1, ob: prefix + j + 1 }); j++; }
  } else {
    for (let i = 0; i < midA.length; i++) ops.push({ kind: '-', line: midA[i], oa: prefix + i + 1, ob: prefix + 1 });
    for (let j = 0; j < midB.length; j++) ops.push({ kind: '+', line: midB[j], oa: prefix + midA.length + 1, ob: prefix + j + 1 });
  }
  for (let i = 0; i < suffix; i++) {
    const ai = a.length - suffix + i;
    const bi = b.length - suffix + i;
    ops.push({ kind: ' ', line: a[ai], oa: ai + 1, ob: bi + 1 });
  }

  // 변경된 op 기준으로 컨텍스트 hunk 묶기
  const changedIdx: number[] = [];
  ops.forEach((op, idx) => { if (op.kind !== ' ') changedIdx.push(idx); });
  if (!changedIdx.length) return '';
  const ranges: [number, number][] = [];
  for (const idx of changedIdx) {
    const s = Math.max(0, idx - ctx);
    const e = Math.min(ops.length - 1, idx + ctx);
    if (ranges.length && s <= ranges[ranges.length - 1][1] + 1) ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], e);
    else ranges.push([s, e]);
  }
  const hunks: string[] = [header];
  for (const [s, e] of ranges) {
    const slice = ops.slice(s, e + 1);
    const oldStart = slice.find((o) => o.kind !== '+')?.oa ?? slice[0].oa;
    const newStart = slice.find((o) => o.kind !== '-')?.ob ?? slice[0].ob;
    const oldCount = slice.filter((o) => o.kind !== '+').length;
    const newCount = slice.filter((o) => o.kind !== '-').length;
    hunks.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const o of slice) hunks.push(`${o.kind}${o.line}`);
  }
  const full = hunks.join('\n');
  return full.length > maxChars ? full.slice(0, maxChars) + '\n…(diff 생략)' : full;
}
