//! 채팅 에이전트용 컨텍스트 (main.py 의 /api/context): 규칙 + 코딩 방법 + 유사 코드 + 작업 기록 + 아키텍처.
//!
//! n-gram 은 한국어 요청으로 영어 코드를 찾지 못하므로 (계획서 3-4) 검색어를 두 가지로 보강한다.
//! - 용어집: `glossary/<project>.json` {"작업허가서": ["ptw", "permit"]} — LLM 호출 없음
//! - LLM 확장: 한국어 요청이면 영어 식별자 후보 5~8개를 만든다 (결과는 메모리에 캐시)
use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;

use axum::extract::State;
use axum::routing::post;
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::index::search::has_hangul;
use crate::util::{body, lazy_re, safe_file, take, ApiResult};
use crate::AppState;

lazy_re!(
    vague_re,
    r"그거|이거|저거|그것|이것|아까|방금|위에|거기|그\s*(버튼|화면|파일|함수|부분|기능|코드)|계속|이어서|다시|마저|똑같이|같은\s*방식"
);
lazy_re!(ident_re, r"^[A-Za-z][A-Za-z0-9_]{1,40}$");

fn default_top_k() -> usize {
    6
}

#[derive(Deserialize)]
pub struct ContextRequest {
    pub query: String,
    #[serde(default)]
    pub workspace_path: String,
    #[serde(default)]
    pub project: String,
    #[serde(default = "default_top_k")]
    pub top_k: usize,
    #[serde(default)]
    pub attachment_project: String,
    #[serde(default)]
    pub recent: Vec<String>,
    /// 검색어 확장 끄기 (평가 비교용)
    #[serde(default)]
    pub no_expand: bool,
    /// 용어집만 쓰고 LLM 확장은 건너뛰기 (평가 비교용)
    #[serde(default)]
    pub no_llm_expand: bool,
}

/// LLM 확장 결과 캐시 (같은 질문을 되풀이하면 모델을 다시 부르지 않는다)
static EXPAND_CACHE: Mutex<Option<HashMap<String, Vec<String>>>> = Mutex::new(None);

pub fn glossary(state_dir: &Path, project: &str, query: &str) -> Vec<String> {
    let f = state_dir.join("glossary").join(format!("{}.json", safe_file(project)));
    let Ok(text) = std::fs::read_to_string(f) else { return vec![] };
    let Ok(map) = serde_json::from_str::<HashMap<String, Vec<String>>>(&text) else { return vec![] };
    let q_low = query.to_lowercase();
    let q_compact: String = q_low.chars().filter(|c| !c.is_whitespace()).collect();
    let mut out: Vec<String> = Vec::new();
    for (ko, en) in map {
        let k_low = ko.trim().to_lowercase();
        if k_low.is_empty() {
            continue;
        }
        let k_compact: String = k_low.chars().filter(|c| !c.is_whitespace()).collect();
        if q_low.contains(&k_low) || (!k_compact.is_empty() && q_compact.contains(&k_compact)) {
            for e in en {
                if !out.iter().any(|o| o.eq_ignore_ascii_case(&e)) {
                    out.push(e);
                }
            }
        }
    }
    out
}

/// LLM 출력에서 식별자 후보만 고른다
pub fn parse_terms(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for w in text.split(|c: char| c == ',' || c == '\n' || c.is_whitespace() || c == '`' || c == '"') {
        let w = w.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '_');
        if ident_re().is_match(w) && !out.iter().any(|o| o.eq_ignore_ascii_case(w)) {
            out.push(w.to_string());
        }
        if out.len() >= 8 {
            break;
        }
    }
    out
}

async fn llm_terms(s: &AppState, query: &str) -> Vec<String> {
    let key = take(query.trim(), 300);
    if let Some(v) = EXPAND_CACHE.lock().unwrap().get_or_insert_with(HashMap::new).get(&key) {
        return v.clone();
    }
    let prompt = format!(
        "List 5-8 English identifiers (class, function, file or variable name words) that source code implementing this Korean request \
         would likely contain. Output only the words separated by spaces, no explanation.\n\nRequest: {key}\nWords:"
    );
    let msgs = vec![json!({"role": "user", "content": prompt})];
    let terms = match tokio::time::timeout(std::time::Duration::from_secs(30), s.engine.chat_quick(msgs, 60, 0.2)).await {
        Ok(Ok(text)) => parse_terms(&text),
        _ => vec![],
    };
    let mut c = EXPAND_CACHE.lock().unwrap();
    let m = c.get_or_insert_with(HashMap::new);
    if m.len() > 500 {
        m.clear();
    }
    m.insert(key, terms.clone());
    terms
}

/// 질문 재작성: '그거 고쳐줘'처럼 이전 대화에 기대는 짧은 요청만 LLM 으로 검색어를 다듬는다
async fn rewrite_query(s: &AppState, query: &str, recent: &[String]) -> String {
    let recent: Vec<String> = recent.iter().map(|r| take(r.trim(), 300)).filter(|r| !r.is_empty()).collect();
    let recent: Vec<String> = recent[recent.len().saturating_sub(3)..].to_vec();
    let q = query.trim();
    if recent.is_empty() || !(vague_re().is_match(q) || q.chars().count() < 15) {
        return query.to_string();
    }
    let list: Vec<String> = recent.iter().map(|r| format!("- {r}")).collect();
    let prompt = format!(
        "코드 검색용 검색어를 만든다. 이전 요청을 참고해 현재 요청이 가리키는 대상(화면·기능·파일·함수 이름)을 구체적으로 풀어 쓴 \
         검색어 한 줄만 출력한다. 설명 금지.\n\n이전 요청:\n{}\n\n현재 요청: {q}\n검색어:",
        list.join("\n")
    );
    let msgs = vec![json!({"role": "user", "content": prompt})];
    if let Ok(Ok(text)) = tokio::time::timeout(std::time::Duration::from_secs(30), s.engine.chat_quick(msgs, 60, 0.3)).await {
        let line = text.trim().lines().next().unwrap_or("").trim().trim_matches('"').to_string();
        let n = line.chars().count();
        if (3..=200).contains(&n) {
            return format!("{line} {q}");
        }
    }
    format!("{} {q}", recent.last().unwrap())
}

fn workspace_name(p: &str) -> String {
    let p = p.replace('\\', "/");
    p.trim_end_matches('/').rsplit('/').next().unwrap_or("").to_string()
}

pub async fn context(s: &AppState, req: ContextRequest) -> Value {
    let name = if !req.project.is_empty() { req.project.clone() } else { workspace_name(&req.workspace_path) };
    let rp = if name.is_empty() { None } else { s.projects.get(&name) };
    let repo = rp.as_ref().map(|r| {
        json!({"name": r.get("name").cloned().unwrap_or(json!(name)), "profile": r.get("profile").cloned().unwrap_or(json!("")),
               "language": r.get("language").cloned().unwrap_or(json!("")), "stack": r.get("stack").cloned().unwrap_or(json!("")),
               "remote": true, "status": r.get("status").cloned().unwrap_or(Value::Null)})
    });
    let project = repo
        .as_ref()
        .and_then(|r| r["name"].as_str())
        .map(String::from)
        .or_else(|| {
            let slug = crate::util::slugify(&name);
            (!name.is_empty() && s.index.exists(&slug)).then_some(slug)
        })
        .unwrap_or_default();
    let rule_project = [&project, &req.project, &req.attachment_project].into_iter().find(|p| !p.is_empty()).cloned().unwrap_or_default();
    let search_query = rewrite_query(s, &req.query, &req.recent).await;

    let mut extra: Vec<String> = Vec::new();
    if !project.is_empty() && !req.query.is_empty() && !req.no_expand && has_hangul(&search_query) {
        extra = glossary(&s.cfg.state_dir, &project, &search_query);
        if !req.no_llm_expand && s.index.exists(&project) {
            for t in llm_terms(s, &search_query).await {
                if !extra.iter().any(|e| e.eq_ignore_ascii_case(&t)) {
                    extra.push(t);
                }
            }
        }
    }
    let (methods, hits) = if project.is_empty() {
        (Value::Null, vec![])
    } else {
        let (ix, p, q, ex, k, wants) = (s.index.clone(), project.clone(), search_query.clone(), extra.clone(), req.top_k.clamp(1, 30), !req.query.is_empty());
        tokio::task::spawn_blocking(move || {
            let m = ix.methods(&p).map(Value::String).unwrap_or(Value::Null);
            let h = if wants { ix.search_with_extra(&p, &q, &ex, k) } else { vec![] };
            (m, h)
        })
        .await
        .unwrap_or((Value::Null, vec![]))
    };
    let log_project = if req.attachment_project.is_empty() { &project } else { &req.attachment_project };
    json!({
        "search_query": search_query,
        "expanded_terms": extra,
        "success": true,
        "repo": repo,
        "rules": s.rules.list(&rule_project),
        "methods": methods,
        "hits": hits,
        "worklog": crate::worklog::render(&s.cfg.state_dir, log_project, 6),
        "architecture": if project.is_empty() { None } else { crate::arch::get(&s.cfg.state_dir, &project) },
    })
}

pub fn router() -> Router<AppState> {
    Router::new().route(
        "/api/context",
        post(|State(s): State<AppState>, b: axum::body::Bytes| async move {
            let req: ContextRequest = body(&b)?;
            ApiResult::Ok(Json(context(&s, req).await))
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terms_and_names() {
        assert_eq!(parse_terms("ptw, permit list `PtwListScreen`\n번호 card number extra1 extra2 extra3"), [
            "ptw", "permit", "list", "PtwListScreen", "card", "number", "extra1", "extra2"
        ]);
        assert_eq!(workspace_name("C:\\work\\shop\\"), "shop");
        assert!(vague_re().is_match("그 버튼 고쳐줘"));
    }
}
