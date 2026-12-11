//! 프로젝트 질문 (웹 관리 화면 '코드 질문'): 색인된 프로젝트의 코드·구조를 자연어로 묻고 답한다. 파일은 고치지 않는다.
//!
//! - POST /api/ask       {project, question, history:[{role,content}]} → NDJSON 스트림
//!   {"ping"} → {"phase":"search"} → {"sources":[…], "search_query", "expanded_terms"} → {"status":…}/{"token":…} … → {"done":true, …}
//! - GET  /api/ask/file  ?project=&path= → 색인에 저장된 파일 원문 (출처 보기)
//!
//! 프롬프트 (잘 안 바뀌는 것부터 → 프리픽스 KV 캐시 재사용):
//!   지시 → YANG CODING 시스템 정보(엔진 설정 · 하네스 명세 · 설계 원칙) → 프로젝트(색인 상태 · 규칙 · 아키텍처 · 폴더 ·
//!   상위 파일 원문 2개 · 검색 조각 · 작업 기록) → 대화 이력 → 질문.
//! 그래서 "프로젝트 구조는?"뿐 아니라 "하네스는 어떤 기준으로 동작하나?", "컨텍스트 크기는?" 같은 질문에도 답한다.
//! 검색은 IDE 와 같은 /api/context 경로(용어집 + LLM 검색어 확장)를 쓴다.
use std::collections::BTreeMap;
use std::convert::Infallible;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::context::{context, ContextRequest};
use crate::engine::compat::{ndjson, ndjson_response, spawn_generate};
use crate::engine::GenReq;
use crate::util::{body, take, ApiError, ApiResult};
use crate::AppState;

const ARCH_CHARS: usize = 9_000;
const FULL_FILE_CHARS: usize = 14_000;
const FULL_FILES: usize = 2;
const HISTORY_TURNS: usize = 8;
const HISTORY_CHARS: usize = 3_000;

#[derive(Deserialize)]
struct AskRequest {
    project: String,
    question: String,
    #[serde(default)]
    history: Vec<Turn>,
    #[serde(default)]
    top_k: Option<usize>,
}

#[derive(Deserialize, Clone)]
struct Turn {
    role: String,
    content: String,
}

fn resolve(s: &AppState, project: &str) -> Option<String> {
    let slug = crate::util::slugify(project);
    (!project.trim().is_empty() && (s.projects.get(&slug).is_some() || s.index.exists(&slug))).then_some(slug)
}

/// 경로 목록 → 폴더별 파일 수 (깊이 3까지, 많은 순 40개)
pub fn dir_summary(paths: &[String]) -> String {
    let mut dirs: BTreeMap<String, usize> = BTreeMap::new();
    for p in paths {
        let segs: Vec<&str> = p.split('/').collect();
        for depth in 1..segs.len().min(4) {
            *dirs.entry(segs[..depth].join("/")).or_default() += 1;
        }
    }
    let mut v: Vec<(String, usize)> = dirs.into_iter().collect();
    v.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    v.truncate(40);
    v.sort_by(|a, b| a.0.cmp(&b.0));
    v.iter().map(|(d, n)| format!("{d}/ ({n})")).collect::<Vec<_>>().join("\n")
}

fn system_prompt() -> String {
    "You are a senior engineer answering questions about ONE codebase and about the Yang Coding agent that works on it, for the project's developers.\n\
     - Answer in Korean. Keep identifiers, file paths and code in their original form.\n\
     - Base the answer ONLY on the context below. Cite the files you rely on as `path/to/file` in backticks.\n\
     - Questions about the agent itself (harness/verification rules, constraints, context window, model, index) are answered from YANG CODING SYSTEM; questions about the code from PROJECT.\n\
     - If the context does not contain enough to answer, say what is missing and which files or keywords to look at next; never invent files, functions or behavior.\n\
     - For structure questions, explain layers, folders and how a request or data flows through them. Use short headings, lists and small code excerpts.\n\
     - This is read-only Q&A: you cannot edit files. If asked to change code, explain where and how, briefly."
        .to_string()
}

/// 저장소 안 문서에서 '### 제목' 절 몇 개를 그대로 가져온다 (없으면 빈 문자열)
fn doc_sections(text: &str, from: &str, until: &str) -> String {
    let Some(i) = text.find(from) else { return String::new() };
    let rest = &text[i..];
    let end = rest[from.len()..].find(until).map(|j| j + from.len()).unwrap_or(rest.len());
    rest[..end].trim().to_string()
}

/// Yang Coding 자체에 대한 정보: 엔진 설정(컨텍스트 창 등) · 하네스 명세 · 하네스 설계 원칙
fn system_info(s: &AppState) -> String {
    let c = &s.engine.sup.cfg;
    let online = s.engine.sup.is_running();
    let mut out = vec![format!(
        "## ENGINE (llama-server, one request at a time)\n- model: {} ({})\n- context window (n_ctx): {} tokens · KV cache type: {} · micro-batch: {} · prompt cache RAM: {} MB\n\
         - n-gram table (engram): {} · MTP speculative decoding: {} (draft max {}) · reasoning effort: {}\n\
         - web Q&A answer limit: 3000 tokens · IDE requests are served before MCP requests",
        s.engine.sup.model_name(), if online { "online" } else { "offline" }, c.ctx, c.kv_type, c.ubatch, c.cache_ram,
        c.engram, if c.mtp { "on" } else { "off" }, c.draft_max, c.reasoning
    )];
    let root = &c.root;
    if let Ok(t) = std::fs::read_to_string(root.join("harness/spec/README.md")) {
        out.push(format!("## HARNESS SPEC (harness/spec/README.md)\n{}", take(&t, 6000)));
    }
    if let Ok(t) = std::fs::read_to_string(root.join("docs/REFACTOR-PLAN.md")) {
        let d = doc_sections(&t, "### 9-2.", "### 9-5.");
        if !d.is_empty() {
            out.push(format!("## HARNESS DESIGN (docs/REFACTOR-PLAN.md 9-2~9-4)\n{}", take(&d, 6000)));
        }
    }
    out.join("\n\n")
}

async fn build_prompt(s: &AppState, project: &str, req: &AskRequest, ctx: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    let repo = &ctx["repo"];
    let mut head = format!("PROJECT: {project}");
    for k in ["language", "stack", "profile"] {
        if let Some(v) = repo[k].as_str().filter(|v| !v.is_empty()) {
            head.push_str(&format!(" · {k}: {v}"));
        }
    }
    parts.push(head);
    let st = s.index.status(project);
    parts.push(format!(
        "## INDEX (n-gram, SQLite FTS5)\n- state: {} · files: {} · chunks: {} · indexed at: {}",
        st["state"].as_str().unwrap_or("?"), st["files"], st["chunks"], st["indexed_at"].as_str().unwrap_or("?")
    ));
    if let Some(rules) = ctx["rules"].as_array().filter(|r| !r.is_empty()) {
        let lines: Vec<String> = rules
            .iter()
            .map(|r| {
                let f: Vec<String> = ["match", "glob", "command", "text", "why"]
                    .iter()
                    .filter_map(|k| r[*k].as_str().filter(|v| !v.trim().is_empty()).map(|v| format!("{k}: {v}")))
                    .collect();
                format!("- [{}] {} ({})", r["type"].as_str().unwrap_or(""), f.join(" · "), r["scope"].as_str().unwrap_or(""))
            })
            .collect();
        parts.push(format!("## RULES enforced by the harness for this project\n{}", take(&lines.join("\n"), 4000)));
    }
    if let Some(a) = ctx["architecture"].as_str().filter(|a| !a.trim().is_empty()) {
        parts.push(format!("## ARCHITECTURE NOTES (auto-generated)\n{}", take(a, ARCH_CHARS)));
    }

    // 폴더 구조와 상위 파일 원문 (색인 DB 읽기는 blocking)
    let hits: Vec<Value> = ctx["hits"].as_array().cloned().unwrap_or_default();
    let (ix, p) = (s.index.clone(), project.to_string());
    let want: Vec<String> = {
        let mut v: Vec<String> = Vec::new();
        for h in &hits {
            let src = h["source"].as_str().unwrap_or("").to_string();
            if !src.is_empty() && !v.contains(&src) && v.len() < FULL_FILES {
                v.push(src);
            }
        }
        v
    };
    let (tree, files) = tokio::task::spawn_blocking(move || {
        let Some(h) = ix.get_existing(&p) else { return (String::new(), vec![]) };
        let h = h.lock().unwrap();
        let tree = dir_summary(&h.paths(20_000));
        let files: Vec<(String, String)> = want
            .into_iter()
            .filter_map(|path| h.file_text(&path).filter(|(t, _)| t.chars().count() <= FULL_FILE_CHARS).map(|(t, _)| (path, t)))
            .collect();
        (tree, files)
    })
    .await
    .unwrap_or_default();
    if !tree.is_empty() {
        parts.push(format!("## FOLDERS (indexed file count)\n{tree}"));
    }
    for (path, text) in &files {
        parts.push(format!("## FILE `{path}` (full)\n```\n{text}\n```"));
    }
    let snippets: Vec<String> = hits
        .iter()
        .filter(|h| !files.iter().any(|(p, _)| h["source"].as_str() == Some(p.as_str())))
        .map(|h| format!("### `{}`\n```\n{}\n```", h["source"].as_str().unwrap_or(""), h["content"].as_str().unwrap_or("")))
        .collect();
    if !snippets.is_empty() {
        parts.push(format!("## RELATED CODE (search results, most relevant first)\n{}", snippets.join("\n\n")));
    }
    if let Some(w) = ctx["worklog"].as_str().filter(|w| !w.trim().is_empty()) {
        parts.push(format!("## RECENT WORK LOG\n{}", take(w, 2500)));
    }
    let _ = req;
    format!("# YANG CODING SYSTEM\n\n{}\n\n# PROJECT\n\n{}", system_info(s), parts.join("\n\n"))
}

fn history_messages(history: &[Turn]) -> Vec<Value> {
    let start = history.len().saturating_sub(HISTORY_TURNS);
    history[start..]
        .iter()
        .filter(|t| (t.role == "user" || t.role == "assistant") && !t.content.trim().is_empty())
        .map(|t| json!({"role": t.role, "content": take(&t.content, HISTORY_CHARS)}))
        .collect()
}

async fn ask(State(s): State<AppState>, b: Bytes) -> Response {
    let req: AskRequest = match body(&b) {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    let question = req.question.trim().to_string();
    if question.is_empty() {
        return ApiError::new(422, "question 이 필요합니다").into_response();
    }
    let Some(project) = resolve(&s, &req.project) else {
        return ApiError::new(404, format!("등록되지 않은 프로젝트: {}", req.project)).into_response();
    };
    if !s.index.exists(&project) {
        return ApiError::new(409, "이 프로젝트는 아직 색인되지 않았습니다. IDE 에서 프로젝트를 열어 색인하세요.").into_response();
    }

    let (out, rx) = mpsc::channel::<Result<Bytes, Infallible>>(64);
    let heartbeat = Duration::from_secs(s.cfg.heartbeat_secs);
    tokio::spawn(async move {
        let send = |v: Value| {
            let out = out.clone();
            async move { out.send(Ok(ndjson(&v))).await.is_ok() }
        };
        if !send(json!({"phase": "search"})).await {
            return;
        }
        let recent: Vec<String> = req.history.iter().filter(|t| t.role == "user").map(|t| t.content.clone()).collect();
        let creq = ContextRequest {
            query: question.clone(),
            workspace_path: String::new(),
            project: project.clone(),
            top_k: req.top_k.unwrap_or(8).clamp(1, 16),
            attachment_project: String::new(),
            recent,
            no_expand: false,
            no_llm_expand: false,
        };
        let ctx = context(&s, creq).await;
        let sources: Vec<Value> = ctx["hits"]
            .as_array()
            .map(|a| a.iter().map(|h| json!({"source": h["source"], "score": h["score"], "kind": h["kind"]})).collect())
            .unwrap_or_default();
        if !send(json!({"sources": sources, "search_query": ctx["search_query"], "expanded_terms": ctx["expanded_terms"],
                         "architecture": ctx["architecture"].is_string()}))
        .await
        {
            return;
        }
        let context_text = build_prompt(&s, &project, &req, &ctx).await;
        let mut messages = vec![json!({"role": "system", "content": format!("{}\n\n{context_text}", system_prompt())})];
        messages.extend(history_messages(&req.history));
        messages.push(json!({"role": "user", "content": question}));
        let greq = GenReq { messages, max_tokens: Some(3000), temperature: Some(0.6), top_p: Some(0.95), stream: Some(true), ..Default::default() };
        let _ = send(json!({"phase": "answer", "n_ctx": s.engine.sup.cfg.ctx})).await;
        let gen = spawn_generate(s.engine.clone(), greq);
        crate::api::relay(gen, out, heartbeat).await;
    });
    ndjson_response(rx)
}

#[derive(Deserialize)]
struct FileQuery {
    project: String,
    path: String,
}

async fn file(State(s): State<AppState>, Query(q): Query<FileQuery>) -> ApiResult<Json<Value>> {
    let project = resolve(&s, &q.project).ok_or_else(|| ApiError::new(404, "등록되지 않은 프로젝트"))?;
    let ix = s.index.get_existing(&project).ok_or_else(|| ApiError::new(404, "색인 없음"))?;
    let path = q.path.clone();
    let found = tokio::task::spawn_blocking(move || ix.lock().unwrap().file_text(&path)).await.ok().flatten();
    let (content, full) = found.ok_or_else(|| ApiError::new(404, format!("색인에 없는 파일: {}", q.path)))?;
    Ok(Json(json!({"project": project, "path": q.path, "content": content, "full": full})))
}

pub fn router() -> Router<AppState> {
    Router::new().route("/api/ask", post(ask)).route("/api/ask/file", get(file))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn doc_sections_cut_between_headings() {
        let t = "intro\n### 9-2. 원칙\nA\n### 9-3. 규칙\nB\n### 9-5. 설정\nC";
        assert_eq!(doc_sections(t, "### 9-2.", "### 9-5."), "### 9-2. 원칙\nA\n### 9-3. 규칙\nB");
        assert_eq!(doc_sections(t, "### 1-1.", "### 9-5."), "");
    }

    #[test]
    fn folders_are_counted_and_sorted() {
        let paths: Vec<String> = ["lib/a/x.dart", "lib/a/y.dart", "lib/b/z.dart", "README.md"].iter().map(|s| s.to_string()).collect();
        let t = dir_summary(&paths);
        assert_eq!(t, "lib/ (3)\nlib/a/ (2)\nlib/b/ (1)");
    }

    #[test]
    fn history_keeps_recent_user_and_assistant_turns() {
        let mut h: Vec<Turn> = (0..12).map(|i| Turn { role: if i % 2 == 0 { "user" } else { "assistant" }.into(), content: format!("m{i}") }).collect();
        h.push(Turn { role: "system".into(), content: "x".into() });
        let m = history_messages(&h);
        assert_eq!(m.len(), 7); // 마지막 8개 중 system 제외
        assert_eq!(m[0]["content"], "m5");
    }
}
