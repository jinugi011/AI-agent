//! 프로젝트 아키텍처 분석 (backend/app/archinfo.py 를 옮긴 것).
//!
//! 원격 색인 때 업로드된 파일로 레이어별 대표 파일을 고르고, 코딩 모델이 "새 기능을 추가할 때 따라야 할 규칙" 중심으로 요약한다.
//! 결과는 state_dir/arch/<project>.md → /api/context 의 "architecture".
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};

use axum::extract::{Path as UrlPath, State};
use axum::routing;
use axum::{Json, Router};
use regex::Regex;
use serde::Deserialize;
use serde_json::json;

use crate::engine::Engine;
use crate::util::{body, re, safe_file, slugify, take, ApiResult};
use crate::AppState;

const MAX_AGE_DAYS: u64 = 7;
const SAMPLE_CHARS: usize = 2400;
const EVIDENCE_CHARS: usize = 30000;
const MIN_SOURCE_FILES: usize = 3;

const SPRING: &[(&str, &str)] = &[
    ("test", r"(^|/)src/test/|Test\.(kt|java)$"),
    ("controller", r"(Controller|Resource|Api|Endpoint)\.(kt|java)$|/(controller|web|api|rest)/"),
    ("service", r"(Service|ServiceImpl|UseCase|Facade)\.(kt|java)$|/(service|usecase|application)/"),
    ("mapper-xml", r"(mapper|mappers|sqlmap)/.*\.xml$|Mapper\.xml$"),
    ("repository", r"(Repository|Mapper|Dao|DAO)\.(kt|java)$|/(repository|mapper|dao|persistence)/"),
    ("entity", r"(Entity|Vo|VO)\.(kt|java)$|/(entity|domain|model|vo)/"),
    ("dto", r"(Dto|DTO|Request|Response|Command|Query)\.(kt|java)$|/(dto|payload)/"),
    ("config", r"(Config|Configuration|Properties|Security\w*)\.(kt|java)$|/(config|configuration)/"),
    ("exception", r"(Exception|Error|Advice|Handler)\.(kt|java)$|/(exception|error)/"),
    ("util", r"/(util|utils|common|support|helper)/"),
];
const FLUTTER: &[(&str, &str)] = &[
    ("test", r"(^|/)test/|_test\.dart$"),
    ("generated", r"\.(g|freezed|gr|config|mocks)\.dart$"),
    ("entry", r"^lib/main(_\w+)?\.dart$|^lib/app\.dart$"),
    ("routing", r"(router|routes|route)\w*\.dart$|/(router|routes|navigation)/"),
    ("state", r"(bloc|cubit|provider|notifier|controller|viewmodel|view_model|store|state)\w*\.dart$|/(bloc|blocs|providers|controllers|viewmodels|state|cubit)/"),
    ("screen", r"(screen|page|view)\w*\.dart$|/(screens|pages|views|presentation|ui)/"),
    ("widget", r"/(widgets|components|common_widgets)/"),
    ("repository", r"(repository|repo)\w*\.dart$|/(repositories|repository|data)/"),
    ("api", r"(api|client|service|datasource|remote)\w*\.dart$|/(api|services|network|datasources|remote)/"),
    ("model", r"(model|entity|dto)\w*\.dart$|/(models|entities|domain|dto)/"),
    ("di", r"(injection|locator|di|dependencies)\w*\.dart$|/(di|injection)/"),
    ("theme", r"(theme|colors|styles|constants)\w*\.dart$|/(theme|constants|config)/"),
];
const REACT: &[(&str, &str)] = &[
    ("fe-test", r"(^|/)(tests?|__tests__|spec)/|\.(test|spec)\.(ts|tsx|js|jsx)$"),
    ("fe-routes", r"(^|/)routes?(/|\.)|router\w*\.(ts|tsx|js|jsx)$"),
    ("fe-views", r"/(views|pages|screens)/.*\.(tsx|jsx|vue|svelte)$"),
    ("fe-components", r"/(components?|widgets?)/.*\.(tsx|jsx|vue|svelte)$"),
    ("fe-hooks", r"/(hooks?)/|/use[A-Z]\w*\.(ts|tsx|js|jsx)$"),
    ("fe-styles", r"/(styles?|theme)/.*\.(ts|js|css|scss|less)$"),
    ("fe-api", r"/(api|services?)/.*\.(ts|js)$"),
    ("fe-store", r"/(store|stores|state|context|slices?)/.*\.(ts|tsx|js|jsx)$"),
    ("fe-types", r"/(types?|models?|interfaces?)/.*\.(ts|d\.ts)$"),
];
const CONFIG_NAMES: &[&str] = &[
    "build.gradle.kts", "build.gradle", "settings.gradle.kts", "settings.gradle", "pom.xml", "pubspec.yaml",
    "analysis_options.yaml", "package.json", "pyproject.toml", "requirements.txt", "go.mod", "Cargo.toml",
];

fn layers(set: &'static [(&'static str, &'static str)]) -> Vec<(&'static str, Regex)> {
    set.iter().map(|(n, p)| (*n, re(&format!("(?i){p}")))).collect()
}

struct Res {
    spring: Vec<(&'static str, Regex)>,
    flutter: Vec<(&'static str, Regex)>,
    react: Vec<(&'static str, Regex)>,
    code: Regex,
    secret: Regex,
    app_config: Regex,
    doc: Regex,
    arch_word: Regex,
    files_n: Regex,
    fence: Regex,
    think: Regex,
}

fn rx() -> &'static Res {
    static R: OnceLock<Res> = OnceLock::new();
    R.get_or_init(|| Res {
        spring: layers(SPRING),
        flutter: layers(FLUTTER),
        react: layers(REACT),
        code: re(r"(?i)\.(kt|java|dart|py|ts|tsx|js|jsx|go|rs|swift|xml)$"),
        secret: re(r"(?im)^(\s*[\w.-]*(password|passwd|secret|token|api[-_]?key|credential|private[-_]?key)[\w.-]*\s*[:=]\s*).+$"),
        app_config: re(r"(^|/)(application|bootstrap)(-\w+)?\.(ya?ml|properties)$"),
        doc: re(r"(?i)(^|/)(readme|architecture|arch|design|spec|requirement|convention|contributing|guide|adr|api|설계|명세|요구|기획|구조|규칙|가이드)[^/]*\.(md|adoc|rst|txt)$|(^|/)docs?/[^/]+\.(md|adoc|rst)$"),
        arch_word: re(r"(?i)arch|설계|구조|design"),
        files_n: re(r"파일 (\d+)개\)"),
        fence: re(r"^```(?:markdown|md)?\s*|\s*```$"),
        think: re(r"(?s)<think>.*?</think>\s*"),
    })
}

pub fn path(state_dir: &Path, project: &str) -> PathBuf {
    state_dir.join("arch").join(format!("{}.md", safe_file(project)))
}

pub fn glossary_path(state_dir: &Path, project: &str) -> PathBuf {
    state_dir.join("glossary").join(format!("{}.json", safe_file(project)))
}

pub fn get(state_dir: &Path, project: &str) -> Option<String> {
    if project.is_empty() {
        return None;
    }
    std::fs::read_to_string(path(state_dir, project)).ok()
}

fn name_of(p: &str) -> &str {
    p.rsplit('/').next().unwrap_or(p)
}

fn source_count(docs: &HashMap<String, String>) -> usize {
    docs.keys()
        .filter(|k| {
            let low = k.to_lowercase();
            !CONFIG_NAMES.contains(&name_of(k)) && ![".md", ".json", ".txt", ".lock"].iter().any(|e| low.ends_with(e))
        })
        .count()
}

/// 분석이 있고 오래되지 않았는지. 분석 당시보다 파일이 크게 늘었으면(빈 프로젝트 → 코드 생김) 다시 분석.
pub fn is_fresh(state_dir: &Path, project: &str, n_files: Option<usize>) -> bool {
    let p = path(state_dir, project);
    let Ok(meta) = std::fs::metadata(&p) else { return false };
    let age = meta.modified().ok().and_then(|m| SystemTime::now().duration_since(m).ok()).unwrap_or(Duration::MAX);
    if age >= Duration::from_secs(MAX_AGE_DAYS * 86400) {
        return false;
    }
    if let Some(n) = n_files {
        let head = take(&std::fs::read_to_string(&p).unwrap_or_default(), 300);
        let old: usize = rx().files_n.captures(&head).and_then(|c| c[1].parse().ok()).unwrap_or(0);
        if n >= old * 2 + 5 {
            return false;
        }
    }
    true
}

pub fn mask_secrets(text: &str) -> String {
    rx().secret.replace_all(text, "${1}***").into_owned()
}

pub fn classify(path: &str, kind: &str) -> Option<&'static str> {
    let r = rx();
    let set: Vec<&(&'static str, Regex)> = match kind {
        "fullstack" => r.spring.iter().chain(r.react.iter()).collect(),
        "spring" => r.spring.iter().collect(),
        "react" => r.react.iter().collect(),
        "flutter" => r.flutter.iter().collect(),
        _ => vec![],
    };
    set.into_iter().find(|(_, x)| x.is_match(path)).map(|(n, _)| *n)
}

pub fn project_kind(paths: &[&String], docs: &HashMap<String, String>) -> &'static str {
    if docs.contains_key("pubspec.yaml") || paths.iter().any(|p| p.starts_with("lib/") && p.ends_with(".dart")) {
        return "flutter";
    }
    let jvm = re(r"\.(kt|java)$");
    let build = re(r"(^|/)build\.gradle(\.kts)?$|(^|/)pom\.xml$");
    let has_spring = (paths.iter().any(|p| jvm.is_match(p))
        && ["build.gradle.kts", "build.gradle", "pom.xml"].iter().any(|n| docs.contains_key(*n)))
        || paths.iter().any(|p| build.is_match(p));
    let fe = re(r"\.(tsx|jsx|vue|svelte)$");
    let has_react = paths.iter().any(|p| fe.is_match(p)) && paths.iter().any(|p| p.ends_with("package.json"));
    match (has_spring, has_react) {
        (true, true) => "fullstack",
        (true, false) => "spring",
        (false, true) => "react",
        _ => "generic",
    }
}

/// 중간 크기(너무 작거나 큰 것 제외) 파일 우선, 서로 다른 폴더에서
fn pick<'a>(cands: &[&'a String], docs: &HashMap<String, String>, n: usize) -> Vec<&'a String> {
    let score = |p: &String| {
        let size = docs.get(p).map(|d| d.chars().count()).unwrap_or(0) as i64;
        (size - 3500).abs() + if size < 400 { 8000 } else { 0 }
    };
    let mut sorted: Vec<&String> = cands.to_vec();
    sorted.sort_by_key(|p| score(p)); // 안정 정렬 (Python sorted 와 같다)
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for p in sorted {
        let d = p.rsplit_once('/').map(|x| x.0).unwrap_or(p).to_string();
        if seen.contains(&d) && cands.len() > n {
            continue;
        }
        out.push(p);
        seen.insert(d);
        if out.len() >= n {
            break;
        }
    }
    out
}

pub fn collect_evidence(docs: &HashMap<String, String>) -> (&'static str, String) {
    let r = rx();
    let mut paths: Vec<&String> = docs.keys().collect();
    paths.sort();
    let kind = project_kind(&paths, docs);
    let mut parts: Vec<String> = vec![format!("PROJECT KIND (guess): {kind}")];

    let mut dirs: BTreeMap<String, usize> = BTreeMap::new();
    for p in &paths {
        if r.code.is_match(p) {
            let segs: Vec<&str> = p.split('/').collect();
            let segs = &segs[..segs.len() - 1];
            for i in 1..=segs.len().min(6) {
                *dirs.entry(segs[..i].join("/")).or_default() += 1;
            }
        }
    }
    let top: Vec<String> =
        dirs.iter().filter(|(d, n)| **n >= 2 && d.matches('/').count() <= 5).map(|(d, n)| format!("{d}/ ({n})")).take(160).collect();
    parts.push(format!("DIRECTORIES (code file count):\n{}", top.join("\n")));

    for p in &paths {
        let name = name_of(p);
        if (CONFIG_NAMES.contains(&name) && p.matches('/').count() <= 2) || r.app_config.is_match(p) {
            parts.push(format!("--- {p} ---\n{}", take(&mask_secrets(&docs[*p]), 2500)));
        }
    }
    let mut doc_files: Vec<&String> =
        paths.iter().copied().filter(|p| r.doc.is_match(p) && !p.starts_with(".yang/") && !p.contains("node_modules")).collect();
    doc_files.sort_by_key(|p| (p.matches('/').count(), !r.arch_word.is_match(p)));
    for p in doc_files.iter().take(8) {
        parts.push(format!("--- DOC {p} ---\n{}", take(&docs[*p], 2500)));
    }

    let mut by_layer: BTreeMap<&'static str, Vec<&String>> = BTreeMap::new();
    for p in &paths {
        if r.code.is_match(p) {
            if let Some(l) = classify(p, kind) {
                by_layer.entry(l).or_default().push(p);
            }
        }
    }
    if !by_layer.is_empty() {
        parts.push(format!(
            "LAYER FILE COUNTS: {}",
            by_layer.iter().map(|(k, v)| format!("{k}={}", v.len())).collect::<Vec<_>>().join(", ")
        ));
        let mut by_count: Vec<(&&str, &Vec<&String>)> = by_layer.iter().collect();
        by_count.sort_by_key(|(_, v)| std::cmp::Reverse(v.len()));
        for (layer, files) in by_count {
            parts.push(format!("{layer} examples: {}", files.iter().take(8).map(|s| s.as_str()).collect::<Vec<_>>().join(", ")));
        }
    }
    // Python: 사전 삽입 순서(경로 정렬 순으로 처음 나온 레이어) — 여기서는 그 순서를 다시 만든다
    let mut layer_order: Vec<&'static str> = Vec::new();
    for p in &paths {
        if r.code.is_match(p) {
            if let Some(l) = classify(p, kind) {
                if !layer_order.contains(&l) {
                    layer_order.push(l);
                }
            }
        }
    }
    let mut sample_layers: Vec<&str> = layer_order.iter().copied().filter(|l| *l != "generated" && *l != "test").collect();
    if by_layer.contains_key("test") {
        sample_layers.push("test");
    }
    let mut budget: i64 = EVIDENCE_CHARS as i64 - parts.iter().map(|x| x.chars().count() as i64).sum::<i64>();
    for layer in sample_layers {
        let n = if matches!(layer, "test" | "util" | "theme") { 1 } else { 2 };
        for p in pick(&by_layer[layer], docs, n) {
            if budget <= 0 {
                break;
            }
            let b = take(&mask_secrets(&docs[p]), SAMPLE_CHARS);
            budget -= b.chars().count() as i64 + 60;
            parts.push(format!("--- SAMPLE [{layer}] {p} ---\n{b}"));
        }
    }
    if by_layer.is_empty() {
        let code: Vec<&String> = paths.iter().copied().filter(|p| r.code.is_match(p)).collect();
        for p in pick(&code, docs, 8) {
            parts.push(format!("--- SAMPLE {p} ---\n{}", take(&mask_secrets(&docs[p]), SAMPLE_CHARS)));
        }
    }
    (kind, take(&parts.join("\n\n"), EVIDENCE_CHARS + 4000))
}

const SYNTH: &str = "You are a senior software architect. From the evidence (directory tree, build files, and sample source files of ONE project),
write an ARCHITECTURE & CONVENTIONS guide that a coding agent must follow when adding or changing code in this project.
Write in Korean (keep code identifiers, paths and annotations in original form). Markdown, at most ~3500 characters. Sections:

## 개요
기술 스택(언어·프레임워크·주요 라이브러리와 버전), 모듈 구성, 도메인(무엇을 하는 시스템인지 추정).
## 구조와 레이어
레이어/폴더 규칙을 경로 패턴으로 (예: `src/main/kotlin/.../{도메인}/controller/XxxController.kt`). 의존 방향.
## 핵심 패턴
실제 샘플에서 확인한 방식만: DI 방식, 트랜잭션, DB 접근(JPA/MyBatis XML 등), 요청·응답 형식(공통 응답 래퍼), 예외 처리,
인증·권한, 로깅, 상태관리·라우팅·API 호출(Flutter), 코드 생성(freezed/json_serializable 등).
## 네이밍·코드 스타일
클래스·메서드·파일·패키지 이름 규칙, 들여쓰기, 주석·문서화 습관, null 처리, 불변성 등 샘플에서 보이는 습관.
## 새 기능을 추가할 때 (체크리스트)
이 프로젝트에서 새 API/화면을 만드는 순서를 실제 예시 파일 경로와 함께 단계별로 (예: 1) Controller 2) Service 3) Mapper 인터페이스 4) Mapper XML ...).
## 주의
지켜야 할 제약·흔한 실수(예: 생성 파일 직접 수정 금지, build_runner 필요, 공통 응답 형식 유지).

Project documents (DOC ...) describe intended architecture and rules — follow them and point out where code differs.
Only state what the evidence supports; if unsure, say \"추정\". No preamble, output the markdown only.";

pub async fn analyze(engine: &Engine, state_dir: &Path, project: &str, docs: &HashMap<String, String>) -> Result<String, String> {
    let p = path(state_dir, project);
    if source_count(docs) < MIN_SOURCE_FILES {
        let _ = std::fs::remove_file(&p); // 빈 프로젝트: 예전에 지어낸 분석이 있으면 지운다
        return Ok(String::new());
    }
    let (kind, evidence) = collect_evidence(docs);
    let text = engine
        .chat_text(
            vec![json!({"role": "system", "content": SYNTH}), json!({"role": "user", "content": format!("PROJECT: {project}\n\n{evidence}")})],
            1800,
            0.2,
        )
        .await?;
    let md = rx().fence.replace_all(text.trim(), "").into_owned();
    let md = rx().think.replace_all(&md, "").into_owned();
    let header = format!(
        "# {project} 아키텍처 · 코딩 규칙 (자동 분석 {} · {kind} · 파일 {}개)\n\n",
        chrono::Local::now().format("%Y-%m-%d"),
        docs.len()
    );
    crate::util::write_atomic(&p, format!("{header}{md}\n").as_bytes()).map_err(|e| e.to_string())?;
    // Phase 5: 아키텍처 분석과 함께 한국어 화면·도메인 용어 ↔ 파일·클래스 이름 표를 glossary/<project>.json 으로 자동 저장
    if let Err(e) = generate_glossary(engine, state_dir, project, docs).await {
        tracing::warn!("용어집 자동 생성 실패 ({project}): {e}");
    }
    Ok(header + &md)
}

/// 파일 경로와 첫 주석·화면 제목에서 한국어 용어 ↔ 영어 식별자 단서를 모은다
pub fn collect_glossary_hints(docs: &HashMap<String, String>) -> (BTreeMap<String, Vec<String>>, String) {
    let r = rx();
    let ko_re = re(r"[가-힣][가-힣A-Za-z0-9 /_-]{1,18}[가-힣]");
    let stem_re = re(r"[A-Za-z][A-Za-z0-9]{2,}");
    let mut paths: Vec<&String> = docs.keys().filter(|p| r.code.is_match(p)).collect();
    paths.sort();
    let mut auto_map: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut lines: Vec<String> = Vec::new();
    for p in paths {
        let low = p.to_lowercase();
        if low.contains("/test/") || low.contains(".test.") || low.contains("_test.") || low.contains(".g.dart") {
            continue;
        }
        let stem = name_of(p).split('.').next().unwrap_or("");
        let folder = p.rsplit('/').nth(1).unwrap_or("");
        let head: String = docs[p].lines().take(25).collect::<Vec<_>>().join(" ");
        let ko_hits: Vec<String> = ko_re
            .find_iter(&head)
            .map(|m| m.as_str().trim().to_string())
            .filter(|s| s.chars().count() >= 2 && s.chars().count() <= 16)
            .take(3)
            .collect();
        if !ko_hits.is_empty() {
            let mut idents: Vec<String> = Vec::new();
            if stem.len() >= 3 {
                idents.push(stem.to_string());
            }
            for m in stem_re.find_iter(&format!("{folder} {stem}")) {
                let w = m.as_str();
                if w.len() >= 3 && !["src", "lib", "main", "java", "dart", "tsx", "views", "screens", "presentation", "components", "widgets", "providers", "features", "screen", "widget"].contains(&w.to_lowercase().as_str()) {
                    if !idents.iter().any(|x| x.eq_ignore_ascii_case(w)) {
                        idents.push(w.to_string());
                    }
                }
            }
            if !idents.is_empty() {
                for kh in &ko_hits {
                    let e = auto_map.entry(kh.clone()).or_default();
                    for id in idents.iter().take(4) {
                        if !e.iter().any(|x| x.eq_ignore_ascii_case(id)) && e.len() < 6 {
                            e.push(id.clone());
                        }
                    }
                }
            }
            if lines.len() < 180 {
                lines.push(format!("{p} | {}", ko_hits.join(", ")));
            }
        } else if lines.len() < 180 && (low.contains("screen") || low.contains("page") || low.contains("modal") || low.contains("controller") || low.contains("service")) {
            lines.push(p.to_string());
        }
    }
    (auto_map, take(&lines.join("\n"), 14_000))
}

pub fn parse_glossary_json(text: &str) -> BTreeMap<String, Vec<String>> {
    let cleaned = rx().think.replace_all(text.trim(), "").into_owned();
    let cleaned = rx().fence.replace_all(cleaned.trim(), "").into_owned();
    let slice = match (cleaned.find('{'), cleaned.rfind('}')) {
        (Some(a), Some(b)) if b > a => &cleaned[a..=b],
        _ => return BTreeMap::new(),
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(slice) else {
        return BTreeMap::new();
    };
    let Some(obj) = val.as_object() else {
        return BTreeMap::new();
    };
    let mut out = BTreeMap::new();
    for (k, v) in obj {
        let k = k.trim().to_string();
        if k.is_empty() || k.chars().count() > 30 {
            continue;
        }
        let arr: Vec<String> = match v {
            serde_json::Value::Array(a) => a.iter().filter_map(|x| x.as_str()).map(|s| s.trim().to_string()).filter(|s| s.len() >= 2 && s.len() <= 60).take(8).collect(),
            serde_json::Value::String(s) => s.split([',', ' ']).map(|x| x.trim().to_string()).filter(|x| x.len() >= 2 && x.len() <= 60).take(8).collect(),
            _ => vec![],
        };
        if !arr.is_empty() {
            out.insert(k, arr);
        }
    }
    out
}

const GLOSSARY_PROMPT: &str = "You are building a Korean-to-English code search glossary for ONE repository.
From the file paths and Korean comments below, output ONLY a JSON object mapping 25 to 60 Korean domain/screen/feature terms to their matching English code identifiers (module codes, file stems, class names, route words).
Example:
{\"작업허가서\": [\"ptw\", \"WorkPermit\", \"ptw_list_screen\"], \"보호구\": [\"ppe\", \"ppe_list\"], \"위험성평가\": [\"raa\", \"risk\"]}
Rules:
- Keys must be concise Korean terms users naturally type (2-12 chars).
- Values must be 2-6 exact English identifiers or file/folder names that actually appear in the list below.
- Output valid JSON ONLY, no markdown fences, no commentary.";

pub async fn generate_glossary(engine: &Engine, state_dir: &Path, project: &str, docs: &HashMap<String, String>) -> Result<usize, String> {
    let (auto_map, hints) = collect_glossary_hints(docs);
    let mut llm_map = BTreeMap::new();
    if !hints.is_empty() {
        let msgs = vec![
            json!({"role": "system", "content": GLOSSARY_PROMPT}),
            json!({"role": "user", "content": format!("PROJECT: {project}\n\n{hints}")}),
        ];
        if let Ok(text) = engine.chat_quick(msgs, 1600, 0.2).await {
            llm_map = parse_glossary_json(&text);
        }
    }
    // LLM 이 뽑은 깔끔한 도메인·화면 용어를 우선 저장하고, 비었을 때만 정규식 후보(조사 조각 제외)로 보완
    let mut merged = if !llm_map.is_empty() {
        llm_map
    } else {
        auto_map
            .into_iter()
            .filter(|(k, _)| {
                let n = k.chars().count();
                (2..=10).contains(&n)
                    && !k.contains(' ')
                    && !["가", "는", "은", "이", "을", "를", "의", "에", "로", "과", "와", "도"].iter().any(|p| k.starts_with(p))
            })
            .take(120)
            .collect()
    };
    if merged.len() > 200 {
        merged = merged.into_iter().take(200).collect();
    }
    if merged.is_empty() {
        return Ok(0);
    }
    let gp = glossary_path(state_dir, project);
    let json_text = serde_json::to_string_pretty(&merged).map_err(|e| e.to_string())?;
    crate::util::write_atomic(&gp, format!("{json_text}\n").as_bytes()).map_err(|e| e.to_string())?;
    Ok(merged.len())
}

/// 사용자가 직접 고친 문서 (자동 분석이 7일 동안 덮어쓰지 않는다)
pub fn save_manual(state_dir: &Path, project: &str, markdown: &str) -> std::io::Result<()> {
    crate::util::write_atomic(&path(state_dir, project), format!("{}\n", markdown.trim()).as_bytes())
}

#[derive(Deserialize)]
struct SaveReq {
    markdown: String,
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/arch/{project}",
            routing::get(|State(s): State<AppState>, UrlPath(p): UrlPath<String>| async move {
                let p = slugify(&p);
                let rec = s.projects.get(&p).unwrap_or_default();
                Json(json!({"success": true, "markdown": get(&s.cfg.state_dir, &p), "status": rec.get("arch_status"), "error": rec.get("arch_error")}))
            })
            .put(|State(s): State<AppState>, UrlPath(p): UrlPath<String>, b: axum::body::Bytes| async move {
                let r: SaveReq = body(&b)?;
                save_manual(&s.cfg.state_dir, &slugify(&p), &r.markdown).map_err(|e| crate::util::ApiError::new(500, e.to_string()))?;
                ApiResult::Ok(Json(json!({"success": true, "markdown": r.markdown})))
            }),
        )
        .route(
            "/api/arch/{project}/glossary",
            routing::post(|State(s): State<AppState>, UrlPath(p): UrlPath<String>| async move {
                let p = slugify(&p);
                let ix = s.index.clone();
                let name = p.clone();
                let docs = tokio::task::spawn_blocking(move || {
                    ix.get_existing(&name).map(|h| h.lock().unwrap().sample_docs(4000)).unwrap_or_default()
                })
                .await
                .unwrap_or_default();
                let n = generate_glossary(&s.engine, &s.cfg.state_dir, &p, &docs)
                    .await
                    .map_err(|e| crate::util::ApiError::new(500, e))?;
                ApiResult::Ok(Json(json!({"success": true, "project": p, "entries": n})))
            }),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn docs(items: &[(&str, &str)]) -> HashMap<String, String> {
        items.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn kinds_layers_and_evidence() {
        let d = docs(&[
            ("build.gradle.kts", "plugins {}\npassword = hunter2"),
            ("src/main/kotlin/a/UserController.kt", "class UserController"),
            ("src/main/kotlin/a/UserService.kt", "class UserService"),
            ("src/main/resources/mapper/UserMapper.xml", "<mapper/>"),
            ("src/test/kotlin/a/UserTest.kt", "class UserTest"),
            ("README.md", "# readme"),
        ]);
        let paths: Vec<&String> = d.keys().collect();
        assert_eq!(project_kind(&paths, &d), "spring");
        assert_eq!(classify("src/main/kotlin/a/UserController.kt", "spring"), Some("controller"));
        assert_eq!(classify("src/test/kotlin/a/UserTest.kt", "spring"), Some("test"));
        assert_eq!(classify("lib/screens/home_screen.dart", "flutter"), Some("screen"));
        let (kind, ev) = collect_evidence(&d);
        assert_eq!(kind, "spring");
        assert!(ev.contains("password = ***"));
        assert!(ev.contains("--- DOC README.md ---"));
        assert!(ev.contains("SAMPLE [controller] src/main/kotlin/a/UserController.kt"));
        assert!(ev.contains("LAYER FILE COUNTS: controller=1, mapper-xml=1, service=1, test=1"));
        assert_eq!(source_count(&d), 4);
    }

    #[test]
    fn freshness_uses_file_count() {
        let dir = std::env::temp_dir().join(format!("yang-arch-{}", std::process::id()));
        save_manual(&dir, "p", "# p 아키텍처 (자동 분석 2026-12-07 · spring · 파일 10개)\n").unwrap();
        assert!(is_fresh(&dir, "p", Some(20)));
        assert!(!is_fresh(&dir, "p", Some(25)));
        assert!(!is_fresh(&dir, "q", None));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn glossary_hints_and_json_parse() {
        let d = docs(&[
            ("lib/features/ptw/presentation/screens/ptw_list_screen.dart", "// 작업 허가서 목록 화면\nclass PtwListScreen {}"),
            ("lib/features/ppe/presentation/screens/ppe_menu_screen.dart", "// 보호구 관리 메뉴\nclass PpeMenuScreen {}"),
        ]);
        let (auto_map, hints) = collect_glossary_hints(&d);
        assert!(hints.contains("ptw_list_screen.dart"));
        assert!(auto_map.keys().any(|k| k.contains("작업 허가서")));
        let parsed = parse_glossary_json("```json\n{\"작업허가서\": [\"ptw\", \"ptw_list_screen\"], \"보호구\": [\"ppe\"]}\n```");
        assert_eq!(parsed["작업허가서"], vec!["ptw", "ptw_list_screen"]);
        assert_eq!(parsed["보호구"], vec!["ppe"]);
    }
}
