//! 프로젝트 작업 기록(worklog)과 IDE 작업 로그(agentlog) — backend/app/worklog.py · main.py 와 같은 형식.
//!
//! worklog: state_dir/worklog/<project>.jsonl 에 한 줄씩 (최근 200개). /api/context 가 최근 기록을 돌려준다.
//! agentlog: state_dir/ide_logs/<project>.log (원격 PC 의 IDE 작업 로그 · 프로젝트별 최근 2MB).
use std::path::{Path, PathBuf};

use axum::extract::{Path as UrlPath, Query, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::util::{body, now_str, safe_file, tail, take, ApiError, ApiResult};
use crate::AppState;

const MAX_KEEP: usize = 200;

fn path(state_dir: &Path, project: &str) -> PathBuf {
    let mut s = safe_file(project.trim());
    if s.is_empty() {
        s = "_".into();
    }
    state_dir.join("worklog").join(format!("{s}.jsonl"))
}

pub fn add(state_dir: &Path, project: &str, request: &str, summary: &str, files: &[String]) -> Result<Value, String> {
    if project.trim().is_empty() {
        return Err("project 가 필요합니다".into());
    }
    let item = json!({"t": now_str(), "request": take(request.trim(), 500), "summary": take(summary.trim(), 800),
                      "files": files.iter().take(30).collect::<Vec<_>>()});
    let p = path(state_dir, project);
    let _ = std::fs::create_dir_all(p.parent().unwrap());
    let old = std::fs::read_to_string(&p).unwrap_or_default();
    let mut lines: Vec<String> = old.lines().map(String::from).collect();
    lines.push(item.to_string());
    let start = lines.len().saturating_sub(MAX_KEEP);
    std::fs::write(&p, lines[start..].join("\n") + "\n").map_err(|e| e.to_string())?;
    Ok(item)
}

pub fn recent(state_dir: &Path, project: &str, n: usize) -> Vec<Value> {
    if project.is_empty() {
        return vec![];
    }
    let Ok(text) = std::fs::read_to_string(path(state_dir, project)) else { return vec![] };
    let lines: Vec<&str> = text.lines().collect();
    lines[lines.len().saturating_sub(n)..].iter().filter_map(|l| serde_json::from_str(l).ok()).collect()
}

pub fn render(state_dir: &Path, project: &str, n: usize) -> String {
    recent(state_dir, project, n)
        .iter()
        .map(|i| {
            let t = i["t"].as_str().unwrap_or("");
            let mut s = format!(
                "- [{}] 요청: {}\n  한 일: {}",
                take(t, 16).replace('T', " "),
                take(i["request"].as_str().unwrap_or(""), 200),
                take(i["summary"].as_str().unwrap_or(""), 400)
            );
            let files: Vec<&str> = i["files"].as_array().map(|a| a.iter().filter_map(|f| f.as_str()).take(12).collect()).unwrap_or_default();
            if !files.is_empty() {
                s.push_str(&format!("\n  파일: {}", files.join(", ")));
            }
            s
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[derive(Deserialize)]
struct WorklogReq {
    project: String,
    request: String,
    summary: String,
    #[serde(default)]
    files: Vec<String>,
}

#[derive(Deserialize)]
struct AgentLogReq {
    project: String,
    #[serde(default)]
    client: String,
    text: String,
}

#[derive(Deserialize)]
struct NQuery {
    n: Option<usize>,
}

fn add_agentlog(state_dir: &Path, r: &AgentLogReq) -> std::io::Result<()> {
    agentlog(state_dir, &r.project, &r.client, &r.text)
}

/// IDE·MCP 작업 로그 한 건 (웹 관리 화면에서 본다)
pub fn agentlog(state_dir: &Path, project: &str, client: &str, text: &str) -> std::io::Result<()> {
    let mut name = safe_file(project);
    if name.is_empty() {
        name = "unknown".into();
    }
    let dir = state_dir.join("ide_logs");
    std::fs::create_dir_all(&dir)?;
    let p = dir.join(format!("{name}.log"));
    let entry = format!("\n######## {} · {}\n{}\n", now_str(), take(client, 300), tail(text, 300_000));
    let old = std::fs::read_to_string(&p).unwrap_or_default();
    std::fs::write(&p, tail(&(old + &entry), 2_000_000))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/worklog",
            post(|State(s): State<AppState>, b: axum::body::Bytes| async move {
                let r: WorklogReq = body(&b)?;
                let item = add(&s.cfg.state_dir, &r.project, &r.request, &r.summary, &r.files).map_err(|e| ApiError::new(400, e))?;
                ApiResult::Ok(Json(json!({"success": true, "item": item})))
            }),
        )
        .route(
            "/api/worklog/{project}",
            get(|State(s): State<AppState>, UrlPath(p): UrlPath<String>, Query(q): Query<NQuery>| async move {
                Json(json!({"success": true, "items": recent(&s.cfg.state_dir, &p, q.n.unwrap_or(20))}))
            }),
        )
        .route(
            "/api/agentlog",
            post(|State(s): State<AppState>, b: axum::body::Bytes| async move {
                let r: AgentLogReq = body(&b)?;
                add_agentlog(&s.cfg.state_dir, &r).map_err(|e| ApiError::new(500, e.to_string()))?;
                ApiResult::Ok(Json(json!({"success": true})))
            }),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn add_recent_render_and_cap() {
        let dir = std::env::temp_dir().join(format!("yang-wl-{}", std::process::id()));
        assert!(add(&dir, " ", "r", "s", &[]).is_err());
        for i in 0..205 {
            add(&dir, "my shop", &format!("요청 {i}"), "했음", &["a.py".into()]).unwrap();
        }
        let all = recent(&dir, "my shop", 1000);
        assert_eq!(all.len(), 200);
        assert_eq!(all.last().unwrap()["request"], "요청 204");
        let r = render(&dir, "my shop", 2);
        assert!(r.contains("요청: 요청 203") && r.contains("파일: a.py"));
        assert!(dir.join("worklog/my_shop.jsonl").exists());
        add_agentlog(&dir, &AgentLogReq { project: "p".into(), client: "vscode".into(), text: "로그".into() }).unwrap();
        assert!(std::fs::read_to_string(dir.join("ide_logs/p.log")).unwrap().contains("· vscode\n로그"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
