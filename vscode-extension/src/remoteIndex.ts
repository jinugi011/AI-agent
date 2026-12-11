/** 원격 모드: 이 PC 의 워크스페이스 파일을 서버(맥)로 올려 n-gram 색인 (요구사항 8: 프로젝트 연결 시 코딩 방법 색인). */
import * as path from 'path';
import * as vscode from 'vscode';
import { AgentLog } from './agent';
import { backend } from './clients';

const EXCLUDE = '**/{vendor,third_party,thirdparty,external,llama_cpp,llama.cpp,ggml,deps,node_modules,.git,dist,build,target,.venv,venv,__pycache__,.next,Pods,.dart_tool,.gradle,models,out,.idea,coverage}/**';
const CODE_EXT = new Set([
  '.py', '.js', '.jsx', '.ts', '.tsx', '.java', '.kt', '.kts', '.dart', '.swift', '.go', '.rs', '.cpp', '.cc', '.hpp', '.h', '.c',
  '.sql', '.md', '.yaml', '.yml', '.json', '.toml', '.css',
  '.gd', '.gdshader', '.cs', '.lua', '.vue', '.svelte', '.html', '.scss',
]);
const CONFIG_FILES = new Set([
  '.editorconfig', '.prettierrc', '.prettierrc.json', '.eslintrc', '.eslintrc.json', 'eslint.config.js', 'ruff.toml', '.flake8',
  'pyproject.toml', 'rustfmt.toml', 'analysis_options.yaml', '.swiftlint.yml', 'detekt.yml', '.golangci.yml', 'tsconfig.json',
  // 프로필 감지용 마커
  'requirements.txt', 'setup.py', 'package.json', 'pubspec.yaml', 'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'build.gradle.kts',
  'Package.swift', 'project.godot', 'app/build.gradle', 'app/build.gradle.kts', 'vite.config.js', 'vite.config.ts',
]);
// MyBatis 매퍼 XML · Spring 설정 · Gradle 설정 (EHS 같은 Spring 백엔드의 구조 분석에 필요)
const EXTRA_RE = /(^|\/)docs?\/.*\.(txt|adoc|rst)$|\.(adoc|rst)$|(^|\/)(mapper|mappers|sqlmap|mybatis)\/.*\.xml$|Mapper\.xml$|(^|\/)pom\.xml$|(^|\/)(application|bootstrap)(-\w+)?\.(ya?ml|properties)$|(^|\/)(settings|build)\.gradle(\.kts)?$|(^|\/)gradle\.properties$/;
// 색인하면 검색만 흐리는 파일 (서버 vector_store.NOISE_RE 와 같게): 빌드 결과 복사본 · 정적 폴더의 외부 라이브러리 · 압축 파일 · 잠금 파일
export const NOISE_RE = /(^|\/)bin\/(main|test)\/|(^|\/)static\/(.+\/)?(tinymce\w*|ckeditor\w*|jquery[\w.-]*|bootstrap[\w.-]*|pdfjs[\w.-]*|codemirror|ace-builds|summernote|fullcalendar|highcharts|echarts|plugins|libs?|vendors?)\/|\.min\.(js|css)$|\.bundle\.js$|\.map$|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/i;
// 화면 문구 번역 파일 (Java 메시지 번들 · locales JSON): 스크린샷 문구 → 키 → 화면 코드를 찾는 데 필요해 소스 다음으로 먼저 올린다
export const I18N_RE = /(^|\/)(messages?|i18n|locales?|lang|translations?)(\/|[-_.])[^/]*\.(properties|json)$|(^|\/)(ko|en|ja|zh)(-\w+)?\.json$/i;
const MAX_FILES = 20000;
const MAX_FILE = 200_000;
const MAX_TOTAL = 150_000_000;

/** 올릴 순서: 실제 소스 → 설정·SQL·매퍼 → 테스트 → 문서·JSON (한도에 걸려도 핵심 코드가 먼저 들어가게) */
export function indexPriority(rel: string): number {
  const low = rel.toLowerCase();
  if (I18N_RE.test(rel)) return 1;
  if (/(^|\/)(tests?|__tests__|spec|e2e|test-results|fixtures?|mocks?)\//.test(low) || /\.(test|spec)\.\w+$/.test(low) || /test\.(java|kt|dart|go|py)$/.test(low)) return 2;
  if (/\.(md|json|txt|adoc|rst)$/.test(low) || /(^|\/)docs?\//.test(low)) return 3;
  if (/\.(sql|xml|ya?ml|toml|properties|gradle|kts|css)$/.test(low)) return 1;
  return 0;
}

/** 우선순위별로, 같은 순위 안에서는 상위 폴더(최대 2단계)를 번갈아 골라 한 폴더가 한도를 다 차지하지 않게 한다 */
export function orderForIndex(rels: string[]): string[] {
  const out: string[] = [];
  for (let pr = 0; pr <= 3; pr++) {
    const groups = new Map<string, string[]>();
    for (const r of rels) {
      if (indexPriority(r) !== pr) continue;
      const k = r.split('/').slice(0, 2).join('/');
      (groups.get(k) ?? groups.set(k, []).get(k)!).push(r);
    }
    const lists = [...groups.values()].map((l) => l.sort());
    for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]);
  }
  return out;
}
const REINDEX_AFTER_MS = 6 * 3600_000;

/** 이번 세션에서 색인이 'ready' 였던 프로젝트 — 이후 백그라운드 갱신(indexing) 중에는 기다리지 않고 기존 색인으로 바로 시작한다 */
const readyOnce = new Set<string>();
export function markIndexReady(project: string): void { readyOnce.add(project); }
export function wasIndexReady(project: string): boolean { return readyOnce.has(project); }

const indexedAt = new Map<string, number>();

export function remoteProjectName(root: vscode.Uri): string {
  return path.basename(root.fsPath);
}

export interface IndexStatus {
  state: 'ready' | 'indexing' | 'missing' | 'stale' | 'error' | string;
  phase?: string;
  done?: number;
  total?: number;
  files?: number;
  chunks?: number;
  registered?: boolean;
  error?: string | null;
}

export async function fetchIndexStatus(project: string): Promise<IndexStatus | null> {
  try {
    return await backend.get(`/api/index/status?project=${encodeURIComponent(project)}`, 5000);
  } catch {
    return null;
  }
}

export function formatIndexProgress(st: IndexStatus | null, elapsedSec = 0): string {
  if (!st || st.state === 'missing' || st.state === 'stale') {
    return `🔎 프로젝트 색인 준비 중… (${elapsedSec}초)`;
  }
  if (st.state === 'indexing') {
    const done = Number(st.done ?? 0);
    const total = Number(st.total ?? 0);
    if (total > 0) return `🔎 프로젝트 색인 중 ${done.toLocaleString()}/${total.toLocaleString()} 파일 (n-gram)`;
    const phase = st.phase === 'queued' ? '대기 중' : st.phase === 'tokenize' ? '토큰화' : '업로드/준비';
    return `🔎 프로젝트 색인 중 (${phase} · ${elapsedSec}초)`;
  }
  if (st.state === 'ready') {
    const n = Number(st.files ?? 0);
    return n > 0 ? `✅ 프로젝트 색인 완료 (${n.toLocaleString()}개 파일)` : '✅ 프로젝트 색인 완료';
  }
  return `⚠️ 색인 오류: ${st.error || '알 수 없음'} (색인 없이 진행)`;
}

/** 색인이 끝날 때까지 1초마다 /api/index/status 로 진행률을 묻는다. 사용자가 '색인 없이 시작'을 누르면 즉시 반환. */
export async function waitForIndexReady(
  project: string,
  opts: {
    onProgress: (text: string, active: boolean) => void;
    isSkipped: () => boolean;
    signal?: AbortSignal;
    log?: AgentLog;
    pollMs?: number;
    maxWaitMs?: number;
    fetchStatus?: (p: string) => Promise<IndexStatus | null>;
  },
): Promise<'ready' | 'skipped' | 'error' | 'cancelled'> {
  const pollMs = opts.pollMs ?? 1000;
  const maxWaitMs = opts.maxWaitMs ?? 300_000;
  const fetchStatus = opts.fetchStatus ?? fetchIndexStatus;
  const t0 = Date.now();
  while (Date.now() - t0 < maxWaitMs) {
    if (opts.signal?.aborted) {
      opts.onProgress('색인 대기를 중단했습니다.', false);
      return 'cancelled';
    }
    if (opts.isSkipped()) {
      opts.onProgress('⏭️ 색인 없이 시작함 (백그라운드에서 색인 계속 진행)', false);
      opts.log?.line(`[원격 색인] ${project}: 사용자가 '색인 없이 시작' 선택`, 'info');
      return 'skipped';
    }
    const st = await fetchStatus(project);
    const sec = Math.max(0, Math.round((Date.now() - t0) / 1000));
    if (st?.state === 'ready') {
      markIndexReady(project);
      opts.onProgress(formatIndexProgress(st, sec), false);
      opts.log?.line(`[원격 색인] ${project}: 완료 (${st.files ?? 0}개 파일 · ${sec}s)`, 'info');
      return 'ready';
    }
    if (st?.state === 'error' || st?.error) {
      opts.onProgress(formatIndexProgress({ ...st, state: 'error' }, sec), false);
      return 'error';
    }
    opts.onProgress(formatIndexProgress(st, sec), true);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, pollMs);
      const check = setInterval(() => {
        if (opts.isSkipped() || opts.signal?.aborted) {
          clearTimeout(timer);
          clearInterval(check);
          resolve();
        }
      }, 100);
      setTimeout(() => clearInterval(check), pollMs + 20);
    });
  }
  opts.onProgress('⏱️ 색인 대기 시간 초과 — 백그라운드에서 계속 진행하며 먼저 시작합니다.', false);
  return 'skipped';
}

export async function ensureRemoteIndex(root: vscode.Uri, log: AgentLog, force = false, arch: 'auto' | 'force' | 'off' = 'auto', name = ''): Promise<void> {
  const project = name || remoteProjectName(root);
  const last = indexedAt.get(project) ?? 0;
  if (!force && Date.now() - last < REINDEX_AFTER_MS) return;

  const t0 = Date.now();
  const found = await vscode.workspace.findFiles(new vscode.RelativePattern(root, '**/*'), EXCLUDE, 80000);
  const rels = found.map((uri) => path.relative(root.fsPath, uri.fsPath).split(path.sep).join('/'))
    .filter((rel) => !NOISE_RE.test(rel) && (CODE_EXT.has(path.extname(rel).toLowerCase()) || CONFIG_FILES.has(rel) || EXTRA_RE.test(rel) || I18N_RE.test(rel)));
  const files: { path: string; content: string }[] = [];
  let total = 0;
  for (const rel of orderForIndex(rels)) {
    const uri = vscode.Uri.joinPath(root, ...rel.split('/'));
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.size > MAX_FILE || total + stat.size > MAX_TOTAL) continue;
      const content = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
      files.push({ path: rel, content });
      total += stat.size;
    } catch {
      continue;
    }
    if (files.length >= MAX_FILES) break;
  }
  log.line(`[원격 색인] ${project}: 파일 ${files.length}개 / 후보 ${rels.length}개 (${(total / 1e6).toFixed(1)}MB) 업로드 중…`, 'info');
  const res = await backend.post('/api/remote/index', { project, files, arch, client_path: root.fsPath }, 600_000);
  indexedAt.set(project, Date.now());
  log.line(`[원격 색인] 서버에서 n-gram 색인 시작 · 프로필 ${res.project?.profile || '감지 안 됨'} · ${((Date.now() - t0) / 1000).toFixed(1)}s`, 'info');
}


/**
 * 웹 관리 페이지에서 '원격 PC 경로'로 등록한 프로젝트(PC 대기)를 이 PC 에서 찾아 올린다.
 * 확장이 켜질 때와 요청마다 확인 (가벼운 GET 하나).
 */
let syncing = false;
export async function syncPendingProjects(log: AgentLog): Promise<string[]> {
  if (syncing) return [];
  syncing = true;
  const done: string[] = [];
  try {
    const r: any = await backend.get('/api/remote/pending', 5000);
    for (const p of r.items ?? []) {
      const uri = vscode.Uri.file(p.client_path);
      const st = await vscode.workspace.fs.stat(uri).then((x) => x, () => null);
      if (!st || !(st.type & vscode.FileType.Directory)) continue; // 다른 PC 의 경로
      log.line(`[원격 등록] '${p.name}' (${p.client_path}) → 이 PC 에서 파일을 올려 분석합니다`, 'info');
      await ensureRemoteIndex(uri, log, true, 'auto', p.name);
      done.push(p.name);
    }
  } catch { /* 서버 연결 전 등 — 다음에 다시 */ } finally {
    syncing = false;
  }
  return done;
}

/**
 * 프로젝트 전체 분석 (ANALYZE 도구 · /arch 분석): 올려서 임베딩 → 코딩 스타일 → 아키텍처 문서가 나올 때까지 기다린다.
 * onProgress 로 진행 상황을 알린다. 결과: 요약 텍스트 + 아키텍처 문서.
 */
export async function analyzeProject(root: vscode.Uri, log: AgentLog, onProgress: (s: string) => void = () => undefined,
  signal?: AbortSignal, name = ''): Promise<{ summary: string; architecture: string }> {
  const project = name || remoteProjectName(root);
  onProgress('파일을 모아 서버로 올리는 중…');
  await ensureRemoteIndex(root, log, true, 'force', project);
  const t0 = Date.now();
  let rec: any = null;
  while (Date.now() - t0 < 420_000) {
    if (signal?.aborted) throw new Error('중단됨');
    await new Promise((r) => setTimeout(r, 3000));
    const r: any = await backend.get('/api/remote/projects', 10_000).catch(() => null);
    rec = r?.projects?.[project.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')] ?? r?.projects?.[project] ?? null;
    if (!rec) continue;
    if (rec.status === 'error') throw new Error(`임베딩 실패: ${rec.error ?? ''}`);
    if (rec.status === 'indexing') { onProgress(`코드·문서 임베딩 중… (${Math.round((Date.now() - t0) / 1000)}초)`); continue; }
    if (rec.arch_status === 'analyzing') { onProgress(`아키텍처 분석 중… (${Math.round((Date.now() - t0) / 1000)}초)`); continue; }
    if (rec.status === 'ready' && rec.arch_status !== 'analyzing') break;
  }
  const a: any = await backend.get(`/api/arch/${encodeURIComponent(project)}`).catch(() => ({}));
  const m = rec?.methods ?? {};
  const langs = Object.entries(m.languages ?? {}).map(([k, v]) => `${k} ${v}`).join(', ');
  const summary = `프로젝트 ${rec?.name ?? project} · 프로필 ${rec?.profile || '감지 안 됨'} · 파일 ${rec?.files ?? '?'}개 · 청크 ${rec?.chunks ?? '?'}개\n` +
    `언어: ${langs || '-'} · 들여쓰기 ${m.indentation ?? '-'} · 네이밍 ${m.naming ?? '-'} · 테스트 ${m.has_tests ? '있음' : '없음'}` +
    (rec?.arch_status === 'error' ? `\n아키텍처 분석 실패: ${rec.arch_error}` : '');
  return { summary, architecture: a.markdown ?? '' };
}
