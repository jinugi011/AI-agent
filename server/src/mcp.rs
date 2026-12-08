//! MCP 서버 (계획서 10-2): 다른 AI(Claude Code · Claude Desktop · Gemini CLI · ChatGPT)가 이 맥의 로컬 모델에게 코딩을 맡긴다.
//!
//! - Streamable HTTP: POST /mcp (JSON-RPC). tools/call 에 progressToken 이 있고 SSE 를 받을 수 있으면
//!   엔진 대기·생성 진행을 notifications/progress 로 보낸 뒤 결과를 보낸다. 그 밖에는 JSON 한 번.
//! - stdio: `yang-server mcp` — 같은 맥에서 돌고 있는 서버의 /mcp 로 한 줄씩 넘긴다 (엔진을 따로 띄우지 않는다).
//!
//! 인증은 /api/* 와 같다 (원격은 토큰 필수 · auth.rs).
use std::collections::BTreeMap;
use std::convert::Infallible;
use std::time::{Duration, Instant};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::sse::{Event, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::config::Config;
use crate::engine::{Ev, GenReq, Sink};
use crate::util::{lazy_re, take};
use crate::AppState;

const PROTOCOLS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];
const FILE_CHARS: usize = 60_000;
const PROMPT_CHARS: usize = 120_000;

lazy_re!(file_re, r"(?m)^<<<FILE[ \t]+([^\n]+)\n([\s\S]*?)\n?^FILE>>>");

/// 진행 알림을 보낼 곳 (HTTP SSE 또는 없음)
#[derive(Clone)]
pub struct Progress {
    tx: Option<mpsc::UnboundedSender<Value>>,
    token: Value,
    n: std::sync::Arc<std::sync::atomic::AtomicU64>,
}

impl Progress {
    fn none() -> Self {
        Progress { tx: None, token: Value::Null, n: Default::default() }
    }
    fn send(&self, message: &str) {
        if let Some(tx) = &self.tx {
            let n = self.n.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
            let _ = tx.send(json!({"jsonrpc": "2.0", "method": "notifications/progress",
                                   "params": {"progressToken": self.token, "progress": n, "message": message}}));
        }
    }
}

fn tools() -> Value {
    json!([
        {
            "name": "list_projects",
            "description": "List the projects indexed on this Yang Coding server (name, language, file count, index state). Call this first to get the project name for the other tools.",
            "inputSchema": {"type": "object", "properties": {}},
            "annotations": {"readOnlyHint": true}
        },
        {
            "name": "index_status",
            "description": "Index state of one project: ready | indexing (done/total) | missing | stale.",
            "inputSchema": {"type": "object", "properties": {"project": {"type": "string"}}, "required": ["project"]},
            "annotations": {"readOnlyHint": true}
        },
        {
            "name": "search_code",
            "description": "Fast n-gram code search in a project's index (no model call). Returns file paths with matching code snippets. Korean or English queries; identifiers (class/function names, screen codes) work best.",
            "inputSchema": {"type": "object", "properties": {
                "project": {"type": "string"},
                "query": {"type": "string"},
                "top_k": {"type": "integer", "minimum": 1, "maximum": 20, "default": 6}
            }, "required": ["project", "query"]},
            "annotations": {"readOnlyHint": true}
        },
        {
            "name": "code_task",
            "description": "Delegate a coding task to the local model (Qwen, runs on this Mac, no API cost). It finds related code in the index, reads the files and answers in ONE pass. It never writes files: mode 'patch' returns a unified diff, 'code' returns full new file contents, 'review'/'explain' return text. Write `task` in ENGLISH and be specific: target files, expected behavior, constraints. Pass `files` (paths) to choose the editable files, or `file_contents` ({path: content}) to send files the server does not have.",
            "inputSchema": {"type": "object", "properties": {
                "project": {"type": "string", "description": "Project name from list_projects (optional when file_contents is given)"},
                "task": {"type": "string", "description": "The task, in English"},
                "mode": {"type": "string", "enum": ["patch", "code", "review", "explain"], "default": "patch"},
                "files": {"type": "array", "items": {"type": "string"}, "description": "Project-relative paths the model may edit"},
                "file_contents": {"type": "object", "additionalProperties": {"type": "string"}, "description": "Current content of files, keyed by path"},
                "answer_language": {"type": "string", "default": "en"}
            }, "required": ["task"]},
            "annotations": {"readOnlyHint": true}
        },
        {
            "name": "ide_task",
            "description": "Send a task to the Yang Coding agent inside the IDE (VS Code / IntelliJ) that has this project open. That agent edits the real files and verifies them (tests/build, up to 3 fix rounds); risky commands still need human approval in the IDE. Returns a task id; with wait_seconds it waits for the result. Write `task` in ENGLISH. Fails if no IDE with the project is online.",
            "inputSchema": {"type": "object", "properties": {
                "project": {"type": "string"},
                "task": {"type": "string", "description": "The task, in English"},
                "wait_seconds": {"type": "integer", "minimum": 0, "maximum": 1800, "default": 0},
                "mode": {"type": "string", "enum": ["implementation", "harness", "change"], "default": "implementation"}
            }, "required": ["project", "task"]}
        },
        {
            "name": "get_task",
            "description": "Status and result of an ide_task: queued | running | done | failed | cancelled | disconnected, plus the IDE's report (summary, changed files, test results).",
            "inputSchema": {"type": "object", "properties": {"task_id": {"type": "string"}}, "required": ["task_id"]},
            "annotations": {"readOnlyHint": true}
        }
    ])
}

fn text_result(text: impl Into<String>, is_error: bool) -> Value {
    json!({"content": [{"type": "text", "text": text.into()}], "isError": is_error})
}

fn arg_str(a: &Value, k: &str) -> String {
    a[k].as_str().unwrap_or("").trim().to_string()
}

fn project_of(s: &AppState, a: &Value) -> Result<String, String> {
    let p = arg_str(a, "project");
    if p.is_empty() {
        return Err("project is required (see list_projects)".into());
    }
    let slug = crate::util::slugify(&p);
    if s.projects.get(&slug).is_none() && !s.index.exists(&slug) {
        return Err(format!("unknown project '{p}' (see list_projects)"));
    }
    Ok(slug)
}

fn list_projects(s: &AppState) -> Value {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for (name, r) in s.projects.list() {
        let st = s.index.status(&name);
        out.push(json!({"name": name, "language": r["language"], "stack": r["stack"], "files": r["files"],
                        "index": st["state"], "chunks": st["chunks"]}));
        seen.insert(name);
    }
    if let Ok(rd) = std::fs::read_dir(s.cfg.state_dir.join("index")) {
        for e in rd.flatten() {
            let f = e.file_name().to_string_lossy().into_owned();
            if let Some(name) = f.strip_suffix(".db") {
                if !seen.contains(name) {
                    let st = s.index.status(name);
                    out.push(json!({"name": name, "index": st["state"], "chunks": st["chunks"]}));
                }
            }
        }
    }
    json!({"projects": out})
}

async fn search_code(s: &AppState, a: &Value) -> Result<String, String> {
    let project = project_of(s, a)?;
    let query = arg_str(a, "query");
    if query.is_empty() {
        return Err("query is required".into());
    }
    let k = a["top_k"].as_u64().unwrap_or(6).clamp(1, 20) as usize;
    let ix = s.index.clone();
    let hits = tokio::task::spawn_blocking(move || ix.search(&project, &query, k)).await.map_err(|e| e.to_string())?;
    if hits.is_empty() {
        return Ok("No results (is the project indexed? see index_status).".into());
    }
    Ok(hits
        .iter()
        .map(|h| format!("## {} (score {:.2})\n```\n{}\n```", h["source"].as_str().unwrap_or(""), h["score"].as_f64().unwrap_or(0.0), h["content"].as_str().unwrap_or("")))
        .collect::<Vec<_>>()
        .join("\n\n"))
}

/// FILE 블록 → 원본과 비교한 unified diff
pub fn to_patch(reply: &str, originals: &BTreeMap<String, String>) -> (String, Vec<String>) {
    let mut out = Vec::new();
    let mut files = Vec::new();
    for c in file_re().captures_iter(reply) {
        let path = c[1].trim().trim_matches('`').to_string();
        let new = format!("{}\n", &c[2]);
        let old = originals.get(&path).cloned().unwrap_or_default();
        let (a, b) = if originals.contains_key(&path) { (format!("a/{path}"), format!("b/{path}")) } else { ("/dev/null".into(), format!("b/{path}")) };
        let diff = similar::TextDiff::from_lines(&old, &new).unified_diff().context_radius(3).header(&a, &b).to_string();
        if !diff.trim().is_empty() {
            out.push(diff);
            files.push(path);
        }
    }
    (out.join(""), files)
}

fn plan_line(reply: &str) -> String {
    let head = reply.split("<<<FILE").next().unwrap_or("").trim();
    take(head, 1500)
}

const EDIT_SYSTEM: &str = "You are a careful senior engineer editing a repository.
Reply with a one-line plan, then the COMPLETE new content of every file you change, each in this exact block format:
<<<FILE relative/path
...entire file content...
FILE>>>
Change only what the task needs. Keep the project's existing style and conventions. Do not change tests unless the task asks. No markdown code fences inside blocks.";

async fn code_task(s: &AppState, a: &Value, client: &str, progress: &Progress) -> Result<String, String> {
    let task = arg_str(a, "task");
    if task.is_empty() {
        return Err("task is required".into());
    }
    let mode = match a["mode"].as_str().unwrap_or("patch") {
        m @ ("patch" | "code" | "review" | "explain") => m.to_string(),
        other => return Err(format!("unknown mode '{other}'")),
    };
    let lang = a["answer_language"].as_str().filter(|l| !l.is_empty()).unwrap_or("en").to_string();
    let given: BTreeMap<String, String> = a["file_contents"]
        .as_object()
        .map(|o| o.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect())
        .unwrap_or_default();
    let project = if arg_str(a, "project").is_empty() && !given.is_empty() { String::new() } else { project_of(s, a)? };
    let paths: Vec<String> = a["files"].as_array().map(|v| v.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();

    progress.send("searching the index");
    let (ix, p, t, want) = (s.index.clone(), project.clone(), task.clone(), paths.clone());
    let need_hits = given.is_empty() || !project.is_empty();
    let (hits, mut files, partial) = tokio::task::spawn_blocking(move || {
        let hits = if need_hits && !p.is_empty() { ix.search(&p, &t, 6) } else { vec![] };
        let mut files: BTreeMap<String, String> = BTreeMap::new();
        let mut partial: Vec<String> = Vec::new();
        if let Some(h) = (!p.is_empty()).then(|| ix.get_existing(&p)).flatten() {
            let h = h.lock().unwrap();
            let mut pick = want.clone();
            if pick.is_empty() {
                // 편집할 파일을 정하지 않았으면 상위 검색 결과 3개 파일
                for hit in &hits {
                    let src = hit["source"].as_str().unwrap_or("").to_string();
                    if !src.is_empty() && !pick.contains(&src) && pick.len() < 3 {
                        pick.push(src);
                    }
                }
            }
            for path in pick {
                if let Some((text, full)) = h.file_text(&path) {
                    if !full {
                        partial.push(path.clone());
                    }
                    files.insert(path, text);
                }
            }
        }
        (hits, files, partial)
    })
    .await
    .map_err(|e| e.to_string())?;
    for (k, v) in &given {
        files.insert(k.clone(), v.clone());
    }
    for p in &paths {
        if !files.contains_key(p) {
            return Err(format!("file not found in the index: {p} (send it in file_contents)"));
        }
    }

    // 프롬프트: 관련 코드(읽기 전용) + 편집할 파일 + 작업
    let mut budget = PROMPT_CHARS as i64;
    let mut parts: Vec<String> = Vec::new();
    if !project.is_empty() {
        if let Some(r) = s.projects.get(&project) {
            parts.push(format!("Project: {project} · {} · {}", r.get("language").and_then(|v| v.as_str()).unwrap_or(""), r.get("stack").and_then(|v| v.as_str()).unwrap_or("")));
        }
        if let Some(arch) = crate::arch::get(&s.cfg.state_dir, &project) {
            let a = take(&arch, 4000);
            budget -= a.chars().count() as i64;
            parts.push(format!("Architecture and conventions:\n{a}"));
        }
    }
    let mut file_part = Vec::new();
    for (path, text) in &files {
        let t = take(text, FILE_CHARS);
        budget -= t.chars().count() as i64 + 20;
        file_part.push(format!("### {path}\n{t}"));
    }
    let mut ctx = Vec::new();
    for h in &hits {
        let src = h["source"].as_str().unwrap_or("");
        if files.contains_key(src) {
            continue;
        }
        let c = h["content"].as_str().unwrap_or("");
        let n = c.chars().count() as i64 + 40;
        if budget - n < 0 {
            break;
        }
        budget -= n;
        ctx.push(format!("--- {src} ---\n{c}"));
    }
    if !ctx.is_empty() {
        parts.push(format!("Related code from the index (read-only context):\n\n{}", ctx.join("\n\n")));
    }
    let editable = matches!(mode.as_str(), "patch" | "code");
    if !file_part.is_empty() {
        parts.push(format!("{}:\n\n{}", if editable { "Repository files" } else { "Files" }, file_part.join("\n\n")));
    }
    parts.push(format!("Task: {task}"));
    let system = if editable {
        format!("{EDIT_SYSTEM}\nWrite the plan line in {lang}.")
    } else if mode == "review" {
        format!("You are a senior engineer reviewing code. Point out bugs, risks and concrete fixes with file paths and line references. Answer in {lang}. Do not invent code that is not shown.")
    } else {
        format!("You are a senior engineer explaining code to a colleague. Be concrete, cite file paths and identifiers. Answer in {lang}. Do not invent code that is not shown.")
    };
    let messages = vec![json!({"role": "system", "content": system}), json!({"role": "user", "content": parts.join("\n\n")})];

    // 생성 (낮은 우선순위: IDE 대화가 먼저)
    let (tx, mut rx) = mpsc::unbounded_channel::<Ev>();
    let sink = Sink::new(tx);
    let req = GenReq {
        messages,
        max_tokens: Some(8192),
        temperature: Some(0.2),
        think: Some(false),
        low_priority: true,
        ..Default::default()
    };
    let engine = s.engine.clone();
    let gen = tokio::spawn(async move { engine.generate(&req, &sink).await });
    let t0 = Instant::now();
    let mut tokens = 0usize;
    let mut last = Instant::now();
    while let Some(ev) = rx.recv().await {
        match ev {
            Ev::Token(_) => {
                tokens += 1;
                if last.elapsed() > Duration::from_secs(5) {
                    progress.send(&format!("generating · {tokens} chunks · {}s", t0.elapsed().as_secs()));
                    last = Instant::now();
                }
            }
            Ev::Line(v) => {
                if v["status"]["phase"] == "queue" {
                    progress.send("waiting for the local model (an IDE request is running)");
                } else if v["status"]["phase"] == "prompt" {
                    progress.send("reading the prompt");
                }
            }
        }
    }
    let res = gen.await.map_err(|e| e.to_string())??;
    let reply = res["text"].as_str().unwrap_or("").to_string();
    let secs = t0.elapsed().as_secs_f64();

    let mut out = match mode.as_str() {
        "patch" => {
            let (diff, changed) = to_patch(&reply, &files);
            if diff.is_empty() {
                format!("The model proposed no file changes.\n\n{}", take(&reply, 6000))
            } else {
                format!("{}\n\nChanged: {}\n\n```diff\n{diff}```", plan_line(&reply), changed.join(", "))
            }
        }
        _ => reply.clone(),
    };
    if editable && !partial.is_empty() {
        out += &format!(
            "\n\nNote: the server has only indexed chunks (not the original text) of {} — re-index the project from the IDE, or pass file_contents, before applying.",
            partial.join(", ")
        );
    }
    let log = format!(
        "MCP code_task ({client}) · mode {mode} · {:.0}s · {} tok\nTASK: {}\nFILES: {}\n\n{}",
        secs,
        res["completion_tokens"].as_i64().unwrap_or(0),
        take(&task, 2000),
        files.keys().cloned().collect::<Vec<_>>().join(", "),
        take(&out, 20000)
    );
    let _ = crate::worklog::agentlog(&s.cfg.state_dir, if project.is_empty() { "mcp" } else { &project }, &format!("MCP · {client}"), &log);
    Ok(out)
}

fn task_state(status: &str) -> &str {
    match status {
        "pending" => "queued",
        "offered" | "running" | "cancel_requested" => "running",
        "completed" => "done",
        other => other,
    }
}

fn describe_task(t: &Value) -> String {
    let mut s = format!(
        "task {} · {} ({})\n{}",
        t["id"].as_str().unwrap_or(""),
        task_state(t["status"].as_str().unwrap_or("")),
        t["status"].as_str().unwrap_or(""),
        t["detail"].as_str().unwrap_or("")
    );
    let r = &t["report"];
    if r.is_object() {
        s += &format!("\n\nSummary: {}\nOutcome: {} · verification: {}", r["summary"].as_str().unwrap_or(""), r["outcome"].as_str().unwrap_or(""), r["verification_status"].as_str().unwrap_or("-"));
        if let Some(files) = r["changed_files"].as_array() {
            for f in files {
                s += &format!("\n- {} {} (+{} -{})", f["action"].as_str().unwrap_or(""), f["path"].as_str().unwrap_or(""), f["added"], f["removed"]);
            }
        }
        if let Some(tests) = r["test_results"].as_array() {
            for t in tests {
                s += &format!("\n- {} `{}`: {}", t["kind"].as_str().unwrap_or("check"), t["command"].as_str().unwrap_or(""), if t["passed"] == true { "passed" } else { "FAILED" });
            }
        }
    }
    s
}

async fn ide_task(s: &AppState, a: &Value, client: &str, progress: &Progress) -> Result<String, String> {
    let project = arg_str(a, "project");
    let task = arg_str(a, "task");
    if project.is_empty() || task.is_empty() {
        return Err("project and task are required".into());
    }
    let mode = a["mode"].as_str().filter(|m| ["implementation", "harness", "change"].contains(m)).unwrap_or("implementation");
    let Some((agent, label)) = s.tasks.online_agent_for(&project) else {
        return Err(format!("No IDE with project '{project}' is online. Open the project in VS Code or IntelliJ with the Yang Coding plugin, or use code_task to get a patch without an open IDE."));
    };
    let t = s.tasks.submit_mcp(&agent, &task, mode, client).map_err(|e| e.1)?;
    let id = t["id"].as_str().unwrap_or("").to_string();
    let _ = crate::worklog::agentlog(&s.cfg.state_dir, &crate::util::slugify(&project), &format!("MCP · {client}"), &format!("MCP ide_task → {label} · task {id}\n{}", take(&task, 4000)));
    let wait = a["wait_seconds"].as_u64().unwrap_or(0).min(1800);
    let t0 = Instant::now();
    let mut last_status = String::new();
    let mut cur = t;
    while t0.elapsed().as_secs() < wait {
        tokio::time::sleep(Duration::from_secs(2)).await;
        cur = s.tasks.get(&id).map_err(|e| e.1)?;
        let st = cur["status"].as_str().unwrap_or("").to_string();
        if st != last_status {
            progress.send(&format!("{} · {}", task_state(&st), cur["detail"].as_str().unwrap_or("")));
            last_status = st.clone();
        }
        if ["completed", "failed", "rejected", "cancelled", "disconnected"].contains(&st.as_str()) {
            break;
        }
    }
    Ok(format!("Sent to {label}.\n{}", describe_task(&cur)))
}

async fn call_tool(s: &AppState, name: &str, a: &Value, client: &str, progress: &Progress) -> Value {
    let r: Result<String, String> = match name {
        "list_projects" => Ok(serde_json::to_string_pretty(&list_projects(s)).unwrap_or_default()),
        "index_status" => project_of(s, a).map(|p| {
            let st = s.index.status(&p);
            serde_json::to_string_pretty(&st).unwrap_or_default()
        }),
        "search_code" => search_code(s, a).await,
        "code_task" => code_task(s, a, client, progress).await,
        "ide_task" => ide_task(s, a, client, progress).await,
        "get_task" => s.tasks.get(&arg_str(a, "task_id")).map(|t| describe_task(&t)).map_err(|e| e.1),
        other => Err(format!("unknown tool '{other}'")),
    };
    match r {
        Ok(t) => text_result(t, false),
        Err(e) => text_result(e, true),
    }
}

fn ok(id: &Value, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
}

fn rpc_err(id: &Value, code: i64, msg: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": msg}})
}

/// JSON-RPC 한 건. 알림(id 없음)은 None.
pub async fn handle(s: &AppState, msg: &Value, client: &str, progress: &Progress) -> Option<Value> {
    let id = msg.get("id").cloned();
    let method = msg["method"].as_str().unwrap_or("");
    let Some(id) = id else { return None };
    let params = &msg["params"];
    Some(match method {
        "initialize" => {
            let asked = params["protocolVersion"].as_str().unwrap_or("");
            let v = if PROTOCOLS.contains(&asked) { asked } else { PROTOCOLS[0] };
            ok(&id, json!({
                "protocolVersion": v,
                "capabilities": {"tools": {"listChanged": false}},
                "serverInfo": {"name": "yang-coding", "title": "Yang Coding (local Qwen coding model)", "version": env!("CARGO_PKG_VERSION")},
                "instructions": "Local coding sub-agent on the user's Mac. Use search_code to find code, code_task to get a patch from the local model (you apply it), ide_task to let the IDE agent edit and verify files. Write tasks in English."
            }))
        }
        "ping" => ok(&id, json!({})),
        "tools/list" => ok(&id, json!({"tools": tools()})),
        "tools/call" => {
            let name = params["name"].as_str().unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            ok(&id, call_tool(s, name, &args, client, progress).await)
        }
        "resources/list" => ok(&id, json!({"resources": []})),
        "prompts/list" => ok(&id, json!({"prompts": []})),
        _ => rpc_err(&id, -32601, &format!("method not found: {method}")),
    })
}

fn client_name(h: &HeaderMap) -> String {
    let ua = h.get("user-agent").and_then(|v| v.to_str().ok()).unwrap_or("");
    let n = ua.split(['/', ' ']).next().unwrap_or("").trim();
    if n.is_empty() { "mcp client".into() } else { take(n, 40) }
}

async fn http(State(s): State<AppState>, h: HeaderMap, b: axum::body::Bytes) -> Response {
    let Ok(msg) = serde_json::from_slice::<Value>(&b) else {
        return (StatusCode::BAD_REQUEST, Json(rpc_err(&Value::Null, -32700, "parse error"))).into_response();
    };
    let client = client_name(&h);
    let wants_sse = h.get("accept").and_then(|v| v.to_str().ok()).is_some_and(|a| a.contains("text/event-stream"));
    // 여러 건 (2025-03-26 배치)
    if let Some(batch) = msg.as_array() {
        let mut out = Vec::new();
        for m in batch {
            if let Some(r) = handle(&s, m, &client, &Progress::none()).await {
                out.push(r);
            }
        }
        return if out.is_empty() { StatusCode::ACCEPTED.into_response() } else { Json(Value::Array(out)).into_response() };
    }
    let token = msg["params"]["_meta"]["progressToken"].clone();
    if msg["method"] == "tools/call" && wants_sse && !token.is_null() {
        let (tx, rx) = mpsc::unbounded_channel::<Value>();
        let progress = Progress { tx: Some(tx.clone()), token, n: Default::default() };
        tokio::spawn(async move {
            if let Some(r) = handle(&s, &msg, &client, &progress).await {
                let _ = tx.send(r);
            }
        });
        let stream = tokio_stream::wrappers::UnboundedReceiverStream::new(rx)
            .map(|v| Ok::<_, Infallible>(Event::default().event("message").data(v.to_string())));
        return Sse::new(stream).keep_alive(axum::response::sse::KeepAlive::new().interval(Duration::from_secs(15))).into_response();
    }
    match handle(&s, &msg, &client, &Progress::none()).await {
        Some(r) => Json(r).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    }
}

use tokio_stream::StreamExt as _;

pub fn router() -> Router<AppState> {
    Router::new().route(
        "/mcp",
        post(http)
            .get(|| async { (StatusCode::METHOD_NOT_ALLOWED, "SSE stream not offered; POST JSON-RPC to /mcp") })
            .delete(|| async { StatusCode::OK }),
    )
}

/// stdio: 한 줄 JSON-RPC 를 로컬 서버의 /mcp 로 넘기고, 받은 메시지(SSE 포함)를 한 줄씩 쓴다
pub async fn stdio(cfg: Config) {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let url = format!("http://127.0.0.1:{}/mcp", cfg.api_port);
    let client = reqwest::Client::new();
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let out = std::sync::Arc::new(tokio::sync::Mutex::new(tokio::io::stdout()));
    let mut tasks = tokio::task::JoinSet::new();
    while let Ok(Some(line)) = lines.next_line().await {
        if line.trim().is_empty() {
            continue;
        }
        let (client, url, out) = (client.clone(), url.clone(), out.clone());
        // 요청마다 따로 (긴 code_task 중에도 ping 등에 답한다)
        tasks.spawn(async move {
            let id = serde_json::from_str::<Value>(&line).ok().and_then(|v| v.get("id").cloned());
            let write = |v: String| {
                let out = out.clone();
                async move {
                    let mut o = out.lock().await;
                    let _ = o.write_all(format!("{v}\n").as_bytes()).await;
                    let _ = o.flush().await;
                }
            };
            let resp = client
                .post(&url)
                .header("content-type", "application/json")
                .header("accept", "application/json, text/event-stream")
                .header("user-agent", "stdio")
                .body(line)
                .send()
                .await;
            let resp = match resp {
                Ok(r) => r,
                Err(e) => {
                    if let Some(id) = id {
                        write(rpc_err(&id, -32603, &format!("yang-server (:{}) is not running: {e}", cfg.api_port)).to_string()).await;
                    }
                    return;
                }
            };
            let sse = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).is_some_and(|c| c.starts_with("text/event-stream"));
            if !sse {
                let text = resp.text().await.unwrap_or_default();
                if !text.trim().is_empty() {
                    write(text.trim().replace('\n', " ")).await;
                }
                return;
            }
            let mut buf = String::new();
            let mut stream = resp.bytes_stream();
            while let Some(Ok(chunk)) = stream.next().await {
                buf.push_str(&String::from_utf8_lossy(&chunk));
                while let Some(i) = buf.find("\n\n") {
                    let ev: String = buf.drain(..i + 2).collect();
                    let data: Vec<&str> = ev.lines().filter_map(|l| l.strip_prefix("data:")).map(|d| d.trim_start()).collect();
                    if !data.is_empty() {
                        write(data.join("")).await;
                    }
                }
            }
        });
    }
    while tasks.join_next().await.is_some() {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patch_from_file_blocks() {
        let mut orig = BTreeMap::new();
        orig.insert("src/a.py".to_string(), "def f():\n    return 1\n".to_string());
        let reply = "Plan: return 2.\n<<<FILE src/a.py\ndef f():\n    return 2\nFILE>>>\n<<<FILE src/new.py\nX = 1\nFILE>>>";
        let (diff, files) = to_patch(reply, &orig);
        assert_eq!(files, ["src/a.py", "src/new.py"]);
        assert!(diff.contains("--- a/src/a.py\n+++ b/src/a.py"));
        assert!(diff.contains("-    return 1\n+    return 2"));
        assert!(diff.contains("--- /dev/null\n+++ b/src/new.py"));
        assert_eq!(plan_line(reply), "Plan: return 2.");
        assert_eq!(task_state("offered"), "running");
    }
}
