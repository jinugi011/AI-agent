/** 공유 명세 로더 (harness/spec — 빌드 때 확장 안의 harness-spec/ 으로 복사됨) */
import * as fs from 'fs';
import * as path from 'path';

export interface ParserRule { re: string; file: number; line: number; msg: number; extra?: string; multiline?: boolean }
export interface Profile {
  id: string; label: string; group: string; exts: string[]; exclude: string;
  markers: string[]; nearest: string[]; rootFallback?: boolean;
  command: string[]; timeoutSec: number; parser: string;
}
export interface Spec { version: number; profiles: Profile[]; parsers: Record<string, ParserRule[]> }

let cached: { spec: Spec; messages: Record<string, string> } | undefined;

/** 명세 폴더: 배포본은 <확장>/harness-spec, 개발·테스트 중에는 저장소의 harness/spec */
export function specDir(): string {
  const cands = [path.join(__dirname, '..', '..', 'harness-spec'), path.join(__dirname, '..', '..', '..', 'harness', 'spec')];
  const found = cands.find((d) => fs.existsSync(path.join(d, 'profiles.json')));
  if (!found) throw new Error(`하네스 명세(profiles.json)를 찾지 못했습니다: ${cands.join(', ')}`);
  return found;
}

function load() {
  if (!cached) {
    const dir = specDir();
    cached = {
      spec: JSON.parse(fs.readFileSync(path.join(dir, 'profiles.json'), 'utf8')),
      messages: JSON.parse(fs.readFileSync(path.join(dir, 'messages.ko.json'), 'utf8')),
    };
  }
  return cached;
}

export function spec(): Spec { return load().spec; }

/** 문구 꺼내기: {이름} 자리를 채운다. 없는 키는 키 이름 그대로 (테스트에서 바로 드러나게) */
export function msg(key: string, vars: Record<string, string | number> = {}): string {
  const t = load().messages[key];
  if (t === undefined) return `{${key}}`;
  return t.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}
