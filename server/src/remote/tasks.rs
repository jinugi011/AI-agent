//! 원격 작업 전달 (backend/app/remote_tasks.py): 사용자가 고른 IDE 하나에만 작업을 넘긴다. 서버는 명령을 실행하지 않는다.
//!
//! 상태는 메모리에만 있다 (서버를 다시 켜면 비워진다 — Python 과 같음).
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use axum::extract::{Path as UrlPath, Query, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::util::{body, env_int, now_secs, ApiError, ApiResult};
use crate::AppState;

const TERMINAL: [&str; 4] = ["completed", "rejected", "failed", "cancelled"];
const CAPABILITIES: [&str; 3] = ["install-approval", "project-create", "auto-error-fix"];
const ONLINE_SECS: f64 = 60.0;

fn e409(msg: &str) -> ApiError {
    ApiError::new(409, msg)
}
fn e422(msg: impl Into<String>) -> ApiError {
    ApiError::new(422, msg)
}

fn is_hex32(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn check_len(name: &str, s: &str, min: usize, max: usize) -> ApiResult<()> {
    let n = s.chars().count();
    if n < min || n > max {
        return Err(e422(format!("{name}: 길이 {min}~{max}")));
    }
    Ok(())
}

fn check_caps(caps: &[String]) -> ApiResult<()> {
    if caps.len() > 3 || caps.iter().any(|c| !CAPABILITIES.contains(&c.as_str())) {
        return Err(e422("capabilities: 알 수 없는 값"));
    }
    Ok(())
}

fn digest(key: &str) -> String {
    let h = Sha256::digest(key.as_bytes());
    h.iter().map(|b| format!("{b:02x}")).collect()
}

fn ct_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && bool::from(a.as_bytes().ct_eq(b.as_bytes()))
}

fn uuid_hex() -> String {
    crate::rules::uuid_hex()
}

// ---------- 요청 ----------

fn default_protocol() -> i64 {
    1
}

#[derive(Deserialize)]
struct Registration {
    id: String,
    key: String,
    project: String,
    workspace: String,
    label: String,
    #[serde(default = "default_protocol")]
    protocol_version: i64,
    #[serde(default)]
    capabilities: Vec<String>,
}

impl Registration {
    fn validate(&self) -> ApiResult<()> {
        if !is_hex32(&self.id) {
            return Err(e422("id: 32자리 16진수"));
        }
        check_len("key", &self.key, 32, 128)?;
        check_len("project", &self.project, 1, 200)?;
        check_len("workspace", &self.workspace, 1, 2000)?;
        check_len("label", &self.label, 1, 200)?;
        if !(1..=2).contains(&self.protocol_version) {
            return Err(e422("protocol_version: 1~2"));
        }
        check_caps(&self.capabilities)
    }
}

#[derive(Deserialize)]
struct ClientKey {
    key: String,
}

fn default_mode() -> String {
    "harness".into()
}

#[derive(Deserialize)]
struct TaskRequest {
    agent_id: String,
    task: String,
    #[serde(default = "default_mode")]
    mode: String,
    #[serde(default)]
    doc_refs: Vec<Value>,
    #[serde(default)]
    source_run_id: String,
    #[serde(default)]
    required_capabilities: Vec<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct FileChangeReport {
    pub path: String,
    #[serde(default = "modified")]
    pub action: String,
    #[serde(default)]
    pub added: u64,
    #[serde(default)]
    pub removed: u64,
    #[serde(default)]
    pub diff: String,
    #[serde(default)]
    pub content: String,
}

fn modified() -> String {
    "modified".into()
}

#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct TestResultReport {
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub passed: bool,
    #[serde(default)]
    pub output: String,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default)]
pub struct ExecutionReport {
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub steps: u64,
    #[serde(default)]
    pub duration_sec: f64,
    #[serde(default)]
    pub outcome: String,
    #[serde(default)]
    pub verification_status: Option<String>,
    #[serde(default)]
    pub changed_files: Vec<FileChangeReport>,
    #[serde(default)]
    pub test_results: Vec<TestResultReport>,
    #[serde(default)]
    pub tool_logs: Vec<String>,
    #[serde(default)]
    pub docs_used: Vec<serde_json::Map<String, Value>>,
}

impl ExecutionReport {
    fn validate(&self) -> ApiResult<()> {
        check_len("summary", &self.summary, 0, 12000)?;
        check_len("outcome", &self.outcome, 0, 64)?;
        if self.duration_sec < 0.0 {
            return Err(e422("duration_sec >= 0"));
        }
        if let Some(v) = &self.verification_status {
            if !["passed", "failed", "not_run"].contains(&v.as_str()) {
                return Err(e422("verification_status"));
            }
        }
        if self.changed_files.len() > 100 || self.test_results.len() > 30 || self.tool_logs.len() > 120 || self.docs_used.len() > 30 {
            return Err(e422("보고서 항목이 너무 많습니다"));
        }
        for f in &self.changed_files {
            check_len("path", &f.path, 1, 500)?;
            if !["created", "modified", "deleted", "moved"].contains(&f.action.as_str()) {
                return Err(e422("action"));
            }
            check_len("diff", &f.diff, 0, 60000)?;
            check_len("content", &f.content, 0, 60000)?;
        }
        for t in &self.test_results {
            if let Some(k) = &t.kind {
                if !["test", "build", "smoke", "static"].contains(&k.as_str()) {
                    return Err(e422("kind"));
                }
            }
            check_len("command", &t.command, 0, 500)?;
            check_len("output", &t.output, 0, 8000)?;
        }
        Ok(())
    }
}

#[derive(Deserialize)]
struct ExecutionKey {
    key: String,
    lease_token: String,
}

#[derive(Deserialize)]
struct TaskUpdate {
    key: String,
    lease_token: String,
    status: String,
    #[serde(default)]
    detail: String,
    #[serde(default)]
    report: Option<ExecutionReport>,
}

#[derive(Deserialize)]
struct TaskControl {
    attempt: i64,
    #[serde(default)]
    previous_execution_stopped: bool,
}

#[derive(Deserialize)]
struct ResumeRequest {
    attempt: i64,
    #[serde(default)]
    previous_execution_stopped: bool,
    agent_id: String,
}

fn check_key(key: &str) -> ApiResult<()> {
    check_len("key", key, 32, 128)
}

fn check_exec(key: &str, lease: &str) -> ApiResult<()> {
    check_key(key)?;
    if !is_hex32(lease) {
        return Err(e422("lease_token: 32자리 16진수"));
    }
    Ok(())
}

// ---------- 상태 ----------

#[derive(Serialize, Clone)]
struct Agent {
    id: String,
    project: String,
    workspace: String,
    label: String,
    protocol_version: i64,
    capabilities: Vec<String>,
    key_hash: String,
    last_seen: f64,
}

#[derive(Serialize, Clone)]
struct Task {
    id: String,
    agent_id: String,
    task: String,
    mode: String,
    doc_refs: Vec<String>,
    source_run_id: String,
    required_capabilities: Vec<String>,
    status: String,
    detail: String,
    project: String,
    workspace: String,
    attempt: i64,
    created_at: f64,
    updated_at: f64,
    last_response_at: Option<f64>,
    stopped_confirmed: bool,
    lease_token: String,
    report: Option<ExecutionReport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    previous_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    disconnected_at: Option<f64>,
}

impl Task {
    fn full(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }
    fn public(&self) -> Value {
        let mut v = self.full();
        if let Some(m) = v.as_object_mut() {
            m.remove("lease_token");
        }
        v
    }
    fn terminal(&self) -> bool {
        TERMINAL.contains(&self.status.as_str())
    }
}

#[derive(Default)]
struct Inner {
    agents: HashMap<String, Agent>,
    /// 넣은 순서 (Python dict 순서)
    tasks: Vec<Task>,
}

pub struct TaskQueue {
    inner: Mutex<Inner>,
    state_dir: PathBuf,
    /// 테스트용 시계 이동
    skew: Mutex<f64>,
}

impl TaskQueue {
    pub fn new(state_dir: &std::path::Path) -> Arc<Self> {
        Arc::new(TaskQueue { inner: Mutex::new(Inner::default()), state_dir: state_dir.to_path_buf(), skew: Mutex::new(0.0) })
    }

    fn now(&self) -> f64 {
        now_secs() + *self.skew.lock().unwrap()
    }

    fn lease(&self) -> f64 {
        let v = env_int(&self.state_dir, "REMOTE_TASK_LEASE");
        if v > 0 {
            v as f64
        } else {
            90.0
        }
    }

    fn expire(&self, g: &mut Inner) {
        let now = self.now();
        let lease = self.lease();
        let Inner { agents, tasks } = g;
        for t in tasks.iter_mut() {
            let state = t.status.clone();
            let stale = match state.as_str() {
                "offered" | "running" | "cancel_requested" => now - t.last_response_at.unwrap_or(0.0) >= lease,
                "pending" => now - agents.get(&t.agent_id).map(|a| a.last_seen).unwrap_or(0.0) >= lease,
                _ => continue,
            };
            if stale {
                t.status = "disconnected".into();
                t.previous_status = Some(state);
                t.disconnected_at = Some(now);
                t.updated_at = now;
                t.detail = format!(
                    "{}초 이상 작업 응답이 없습니다. 자동 재실행하지 않습니다. 이전 실행을 중단·확인한 뒤 재개하거나 취소하세요.",
                    lease as i64
                );
            }
        }
    }

    fn authorize<'a>(agents: &'a HashMap<String, Agent>, id: &str, key: &str) -> ApiResult<&'a Agent> {
        match agents.get(id) {
            Some(a) if ct_eq(&a.key_hash, &digest(key)) => Ok(a),
            _ => Err(ApiError::new(403, "다른 IDE 세션의 작업을 가져올 수 없습니다")),
        }
    }

    fn online<'a>(&self, agents: &'a HashMap<String, Agent>, id: &str) -> ApiResult<&'a Agent> {
        let a = agents.get(id).filter(|a| self.now() - a.last_seen < ONLINE_SECS);
        let Some(a) = a else { return Err(e409("대상 IDE가 오프라인입니다. 원격 PC에서 프로젝트와 Yang Coding을 여세요.")) };
        if a.protocol_version < 2 {
            return Err(e409("연결 복구를 지원하는 최신 IDE 플러그인이 필요합니다."));
        }
        Ok(a)
    }

    fn require(agent: &Agent, required: &[String]) -> ApiResult<()> {
        if !required.iter().all(|c| agent.capabilities.contains(c)) {
            return Err(e409(
                "이 작업에는 설치 승인·프로젝트 생성·오류 수정을 지원하는 최신 IDE 플러그인이 필요합니다. 플러그인을 업데이트하세요.",
            ));
        }
        Ok(())
    }

    fn find(tasks: &mut [Task], id: &str) -> ApiResult<usize> {
        tasks.iter().position(|t| t.id == id).ok_or_else(|| ApiError::new(404, "작업 기록이 없습니다. 서버 재시작 시 초기화됩니다."))
    }

    fn execution(g: &mut Inner, id: &str, key: &str, lease: &str) -> ApiResult<usize> {
        let i = Self::find(&mut g.tasks, id)?;
        Self::authorize(&g.agents, &g.tasks[i].agent_id.clone(), key)?;
        if !ct_eq(&g.tasks[i].lease_token, lease) {
            return Err(e409("이전 실행 회차입니다. 현재 작업을 갱신하거나 다시 실행할 수 없습니다."));
        }
        Ok(i)
    }

    fn register(&self, d: Registration) -> ApiResult<Value> {
        d.validate()?;
        let mut g = self.inner.lock().unwrap();
        self.expire(&mut g);
        if g.agents.contains_key(&d.id) {
            let old = Self::authorize(&g.agents, &d.id, &d.key)?;
            if (old.project.as_str(), old.workspace.as_str()) != (d.project.as_str(), d.workspace.as_str()) {
                return Err(e409("IDE 세션의 대상 프로젝트가 변경되었습니다"));
            }
        }
        let now = self.now();
        g.agents.retain(|_, a| now - a.last_seen <= 86400.0);
        if g.agents.len() >= 100 && !g.agents.contains_key(&d.id) {
            return Err(ApiError::new(429, "등록된 IDE가 너무 많습니다"));
        }
        g.agents.insert(
            d.id.clone(),
            Agent {
                id: d.id.clone(),
                project: d.project,
                workspace: d.workspace,
                label: d.label,
                protocol_version: d.protocol_version,
                capabilities: d.capabilities,
                key_hash: digest(&d.key),
                last_seen: now,
            },
        );
        Ok(json!({"id": d.id}))
    }

    fn list_agents(&self) -> Value {
        let mut g = self.inner.lock().unwrap();
        self.expire(&mut g);
        let now = self.now();
        let mut list: Vec<&Agent> = g.agents.values().collect();
        list.sort_by(|a, b| a.last_seen.partial_cmp(&b.last_seen).unwrap_or(std::cmp::Ordering::Equal));
        let items: Vec<Value> = list
            .into_iter()
            .map(|a| {
                let mut v = serde_json::to_value(a).unwrap();
                let m = v.as_object_mut().unwrap();
                m.remove("key_hash");
                m.insert("online".into(), json!(now - a.last_seen < ONLINE_SECS));
                v
            })
            .collect();
        json!({"agents": items})
    }

    fn submit(&self, d: TaskRequest) -> ApiResult<Value> {
        if !is_hex32(&d.agent_id) {
            return Err(e422("agent_id: 32자리 16진수"));
        }
        check_len("task", &d.task, 1, 50000)?;
        let task = d.task.trim().to_string();
        if task.is_empty() {
            return Err(e422("요구사항을 입력하세요"));
        }
        if !["implementation", "harness", "change"].contains(&d.mode.as_str()) {
            return Err(e422("mode"));
        }
        if d.doc_refs.len() > 20 {
            return Err(e422("doc_refs: 20개까지"));
        }
        check_len("source_run_id", &d.source_run_id, 0, 64)?;
        check_caps(&d.required_capabilities)?;
        let mut refs: Vec<String> = Vec::new();
        for item in &d.doc_refs {
            let text = match item {
                Value::String(s) => s.trim().to_string(),
                Value::Null => continue,
                other => other.to_string(),
            };
            if !text.is_empty() && text.chars().count() <= 1000 && !refs.contains(&text) {
                refs.push(text);
            }
        }
        let mut g = self.inner.lock().unwrap();
        self.expire(&mut g);
        let agent = self.online(&g.agents, &d.agent_id)?.clone();
        Self::require(&agent, &d.required_capabilities)?;
        while g.tasks.len() >= 100 {
            let Some(i) = g.tasks.iter().position(|t| t.terminal() && t.stopped_confirmed) else { break };
            g.tasks.remove(i);
        }
        if g.tasks.len() >= 100 {
            return Err(ApiError::new(429, "작업 대기열이 가득 찼습니다"));
        }
        let now = self.now();
        let job = Task {
            id: uuid_hex(),
            agent_id: d.agent_id,
            task,
            mode: d.mode,
            doc_refs: refs,
            source_run_id: d.source_run_id,
            required_capabilities: d.required_capabilities,
            status: "pending".into(),
            detail: "원격 IDE 수신 대기".into(),
            project: agent.project,
            workspace: agent.workspace,
            attempt: 0,
            created_at: now,
            updated_at: now,
            last_response_at: None,
            stopped_confirmed: true,
            lease_token: String::new(),
            report: None,
            previous_status: None,
            disconnected_at: None,
        };
        let out = job.public();
        g.tasks.push(job);
        Ok(out)
    }

    /// 이 프로젝트를 연 온라인 IDE (가장 최근에 연결된 것) — MCP ide_task
    pub fn online_agent_for(&self, project: &str) -> Option<(String, String)> {
        let mut g = self.inner.lock().unwrap();
        self.expire(&mut g);
        let now = self.now();
        let want = crate::util::slugify(project);
        g.agents
            .values()
            .filter(|a| now - a.last_seen < ONLINE_SECS && a.protocol_version >= 2)
            .filter(|a| crate::util::slugify(&a.project) == want || a.project.eq_ignore_ascii_case(project))
            .max_by(|a, b| a.last_seen.partial_cmp(&b.last_seen).unwrap_or(std::cmp::Ordering::Equal))
            .map(|a| (a.id.clone(), a.label.clone()))
    }

    /// MCP 에서 보내는 작업 (출처는 source_run_id 'mcp:<클라이언트>')
    pub fn submit_mcp(&self, agent_id: &str, task: &str, mode: &str, client: &str) -> ApiResult<Value> {
        self.submit(TaskRequest {
            agent_id: agent_id.into(),
            task: task.into(),
            mode: mode.into(),
            doc_refs: vec![],
            source_run_id: crate::util::take(&format!("mcp:{client}"), 64),
            required_capabilities: vec![],
        })
    }

    /// 최근 작업 (/api/remote/work/tasks · MCP get_task 목록)
    pub fn snapshot(&self, project: &str, limit: i64) -> Vec<Value> {
        let mut g = self.inner.lock().unwrap();
        self.expire(&mut g);
        let mut items: Vec<&Task> = g.tasks.iter().collect();
        items.sort_by(|a, b| b.updated_at.partial_cmp(&a.updated_at).unwrap_or(std::cmp::Ordering::Equal));
        let want = project.trim().to_lowercase();
        items
            .into_iter()
            .filter(|t| want.is_empty() || t.project.to_lowercase() == want)
            .take(limit.clamp(1, 50) as usize)
            .map(Task::public)
            .collect()
    }

    fn claim(&self, agent_id: &str, d: ClientKey) -> ApiResult<Value> {
        check_key(&d.key)?;
        let mut g = self.inner.lock().unwrap();
        self.expire(&mut g);
        Self::authorize(&g.agents, agent_id, &d.key)?;
        let agent = self.online(&g.agents, agent_id)?.clone();
        if g.tasks.iter().any(|t| t.agent_id == agent_id && ["offered", "running", "cancel_requested"].contains(&t.status.as_str())) {
            return Ok(json!({"task": null}));
        }
        let now = self.now();
        if let Some(t) = g.tasks.iter_mut().find(|t| t.agent_id == agent_id && t.status == "pending") {
            Self::require(&agent, &t.required_capabilities)?;
            t.status = "offered".into();
            t.detail = "원격 IDE에서 작업 내용 확인 중".into();
            t.lease_token = uuid_hex();
            t.last_response_at = Some(now);
            t.updated_at = now;
            t.stopped_confirmed = false;
            return Ok(json!({"task": t.full()}));
        }
        Ok(json!({"task": null}))
    }

    pub fn get(&self, id: &str) -> ApiResult<Value> {
        let mut g = self.inner.lock().unwrap();
        self.expire(&mut g);
        let i = Self::find(&mut g.tasks, id)?;
        Ok(g.tasks[i].public())
    }

    fn heartbeat(&self, id: &str, d: ExecutionKey) -> ApiResult<Value> {
        check_exec(&d.key, &d.lease_token)?;
        let mut g = self.inner.lock().unwrap();
        self.expire(&mut g);
        let i = Self::execution(&mut g, id, &d.key, &d.lease_token)?;
        let now = self.now();
        let t = &mut g.tasks[i];
        t.last_response_at = Some(now);
        Ok(json!({"status": t.status, "should_stop": !["offered", "running"].contains(&t.status.as_str())}))
    }

    fn cancel(&self, id: &str, d: TaskControl) -> ApiResult<Value> {
        if d.attempt < 0 {
            return Err(e422("attempt >= 0"));
        }
        let mut g = self.inner.lock().unwrap();
        self.expire(&mut g);
        let i = Self::find(&mut g.tasks, id)?;
        let now = self.now();
        let t = &mut g.tasks[i];
        if t.attempt != d.attempt {
            return Err(e409("실행 회차가 변경되었습니다. 최신 상태를 확인하세요."));
        }
        if !t.terminal() {
            let confirmed = t.status == "pending" || d.previous_execution_stopped;
            t.status = if confirmed { "cancelled" } else { "cancel_requested" }.into();
            t.updated_at = now;
            t.detail = if confirmed {
                "실행 전 취소 또는 사용자의 중단 확인으로 취소를 확정했습니다."
            } else {
                "IDE에 중단을 요청했습니다. 중단 확인 전에는 실행이 계속될 수 있습니다."
            }
            .into();
            if confirmed {
                t.stopped_confirmed = true;
                t.lease_token.clear();
            }
        }
        Ok(t.public())
    }

    fn resume(&self, id: &str, d: ResumeRequest) -> ApiResult<Value> {
        if d.attempt < 0 || !is_hex32(&d.agent_id) {
            return Err(e422("attempt · agent_id"));
        }
        let mut g = self.inner.lock().unwrap();
        self.expire(&mut g);
        let i = Self::find(&mut g.tasks, id)?;
        {
            let t = &g.tasks[i];
            if t.attempt != d.attempt || !["disconnected", "cancelled", "failed"].contains(&t.status.as_str()) {
                return Err(e409("재개할 수 없는 상태이거나 이미 재개한 작업입니다."));
            }
        }
        if !d.previous_execution_stopped {
            return Err(e409("이전 IDE 실행과 하위 명령이 중단되었는지 먼저 확인하세요."));
        }
        let agent = self.online(&g.agents, &d.agent_id)?.clone();
        let now = self.now();
        let t = &mut g.tasks[i];
        Self::require(&agent, &t.required_capabilities)?;
        if (agent.project.as_str(), agent.workspace.as_str()) != (t.project.as_str(), t.workspace.as_str()) {
            return Err(e409("재개는 동일한 프로젝트·폴더의 IDE에서만 가능합니다."));
        }
        t.agent_id = d.agent_id;
        t.status = "pending".into();
        t.attempt += 1;
        t.lease_token.clear();
        t.last_response_at = None;
        t.updated_at = now;
        t.stopped_confirmed = true;
        t.detail = "사용자가 명시적으로 재개했습니다. 기존 변경과 하네스 진행률을 확인한 뒤 이어서 수행합니다.".into();
        Ok(t.public())
    }

    fn update(&self, id: &str, d: TaskUpdate) -> ApiResult<Value> {
        check_exec(&d.key, &d.lease_token)?;
        if !["running", "completed", "rejected", "failed", "cancelled"].contains(&d.status.as_str()) {
            return Err(e422("status"));
        }
        check_len("detail", &d.detail, 0, 2000)?;
        if let Some(r) = &d.report {
            r.validate()?;
        }
        let mut g = self.inner.lock().unwrap();
        self.expire(&mut g);
        let i = Self::execution(&mut g, id, &d.key, &d.lease_token)?;
        let now = self.now();
        let t = &mut g.tasks[i];
        if t.status == d.status && t.terminal() {
            if d.report.is_some() {
                t.report = d.report;
            }
            return Ok(t.public());
        }
        let allowed: &[&str] = match t.status.as_str() {
            "offered" => &["running", "rejected", "failed", "cancelled"],
            "running" => &["running", "completed", "failed", "cancelled"],
            "cancel_requested" | "disconnected" => &["cancelled"],
            _ => &[],
        };
        if !allowed.contains(&d.status.as_str()) {
            return Err(e409("이미 처리되었거나 올바르지 않은 상태 변경입니다"));
        }
        t.stopped_confirmed = TERMINAL.contains(&d.status.as_str());
        t.status = d.status;
        t.detail = d.detail;
        t.last_response_at = Some(now);
        t.updated_at = now;
        if d.report.is_some() {
            t.report = d.report;
        }
        Ok(t.public())
    }
}

#[derive(Deserialize)]
struct ListQuery {
    #[serde(default)]
    project: String,
    #[serde(default = "twenty")]
    limit: i64,
}

fn twenty() -> i64 {
    20
}

type B = axum::body::Bytes;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/remote/work/agents",
            get(|State(s): State<AppState>| async move { Json(s.tasks.list_agents()) })
                .post(|State(s): State<AppState>, b: B| async move { s.tasks.register(body(&b)?).map(Json) }),
        )
        .route(
            "/api/remote/work/agents/{agent_id}/claim",
            post(|State(s): State<AppState>, UrlPath(id): UrlPath<String>, b: B| async move { s.tasks.claim(&id, body(&b)?).map(Json) }),
        )
        .route(
            "/api/remote/work/tasks",
            get(|State(s): State<AppState>, Query(q): Query<ListQuery>| async move {
                Json(json!({"tasks": s.tasks.snapshot(&q.project, q.limit)}))
            })
            .post(|State(s): State<AppState>, b: B| async move {
                s.tasks.submit(body(&b)?).map(|v| (axum::http::StatusCode::ACCEPTED, Json(v)))
            }),
        )
        .route(
            "/api/remote/work/tasks/{task_id}",
            get(|State(s): State<AppState>, UrlPath(id): UrlPath<String>| async move { s.tasks.get(&id).map(Json) })
                .post(|State(s): State<AppState>, UrlPath(id): UrlPath<String>, b: B| async move { s.tasks.update(&id, body(&b)?).map(Json) }),
        )
        .route(
            "/api/remote/work/tasks/{task_id}/heartbeat",
            post(|State(s): State<AppState>, UrlPath(id): UrlPath<String>, b: B| async move { s.tasks.heartbeat(&id, body(&b)?).map(Json) }),
        )
        .route(
            "/api/remote/work/tasks/{task_id}/cancel",
            post(|State(s): State<AppState>, UrlPath(id): UrlPath<String>, b: B| async move { s.tasks.cancel(&id, body(&b)?).map(Json) }),
        )
        .route(
            "/api/remote/work/tasks/{task_id}/resume",
            post(|State(s): State<AppState>, UrlPath(id): UrlPath<String>, b: B| async move { s.tasks.resume(&id, body(&b)?).map(Json) }),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn q() -> Arc<TaskQueue> {
        TaskQueue::new(&std::env::temp_dir().join("yang-tasks-test-none"))
    }

    fn reg(q: &TaskQueue, id: &str, key: &str, ws: &str, caps: &[&str]) -> ApiResult<Value> {
        q.register(Registration {
            id: id.into(),
            key: key.into(),
            project: "shop".into(),
            workspace: ws.into(),
            label: "VS Code".into(),
            protocol_version: 2,
            capabilities: caps.iter().map(|s| s.to_string()).collect(),
        })
    }

    fn sub(q: &TaskQueue, agent: &str, task: &str, caps: &[&str]) -> ApiResult<Value> {
        q.submit(TaskRequest {
            agent_id: agent.into(),
            task: task.into(),
            mode: "harness".into(),
            doc_refs: vec![],
            source_run_id: String::new(),
            required_capabilities: caps.iter().map(|s| s.to_string()).collect(),
        })
    }

    fn code<T>(r: ApiResult<T>) -> u16 {
        match r {
            Ok(_) => 200,
            Err(e) => e.0.as_u16(),
        }
    }

    fn upd(q: &TaskQueue, id: &str, key: &str, lease: &str, status: &str) -> ApiResult<Value> {
        q.update(id, TaskUpdate { key: key.into(), lease_token: lease.into(), status: status.into(), detail: String::new(), report: None })
    }

    #[test]
    fn delivery_bound_to_ide_and_claimed_once() {
        let (a, b, k, z) = ("a".repeat(32), "b".repeat(32), "k".repeat(64), "z".repeat(64));
        let q = q();
        reg(&q, &a, &k, "C:/work/shop", &[]).unwrap();
        reg(&q, &b, &z, "C:/other/shop", &[]).unwrap();
        let agents = q.list_agents();
        assert!(agents["agents"][0]["online"].as_bool().unwrap() && agents["agents"][0].get("key_hash").is_none());
        let id = sub(&q, &a, "주문 취소", &[]).unwrap()["id"].as_str().unwrap().to_string();
        assert_eq!(code(q.claim(&a, ClientKey { key: "wrong".repeat(10) })), 403);
        assert!(q.claim(&b, ClientKey { key: z.clone() }).unwrap()["task"].is_null());
        let claimed = q.claim(&a, ClientKey { key: k.clone() }).unwrap()["task"].clone();
        assert_eq!(claimed["id"], id.as_str());
        let lease = claimed["lease_token"].as_str().unwrap().to_string();
        assert!(q.claim(&a, ClientKey { key: k.clone() }).unwrap()["task"].is_null());
        assert_eq!(code(upd(&q, &id, &z, &lease, "running")), 403);
        assert_eq!(code(upd(&q, &id, &k, &lease, "running")), 200);
        assert_eq!(code(upd(&q, &id, &k, &lease, "completed")), 200);
        let got = q.get(&id).unwrap();
        assert_eq!(got["status"], "completed");
        assert!(got.get("lease_token").is_none());
        assert_eq!(code(upd(&q, &id, &k, &lease, "running")), 409);
    }

    #[test]
    fn capabilities_required_at_submit_claim_resume() {
        let (a, k) = ("a".repeat(32), "k".repeat(64));
        let caps = ["install-approval", "project-create"];
        let q = q();
        reg(&q, &a, &k, "C:/work/shop", &[]).unwrap();
        assert_eq!(code(sub(&q, &a, "[새 프로젝트 생성]", &caps)), 409);
        reg(&q, &a, &k, "C:/work/shop", &caps).unwrap();
        let id = sub(&q, &a, "[새 프로젝트 생성]", &caps).unwrap()["id"].as_str().unwrap().to_string();
        reg(&q, &a, &k, "C:/work/shop", &[]).unwrap();
        assert_eq!(code(q.claim(&a, ClientKey { key: k.clone() })), 409);
        assert_eq!(code(q.cancel(&id, TaskControl { attempt: 0, previous_execution_stopped: false })), 200);
        let resume = || ResumeRequest { attempt: 0, previous_execution_stopped: true, agent_id: a.clone() };
        assert_eq!(code(q.resume(&id, resume())), 409);
        reg(&q, &a, &k, "C:/work/shop", &caps).unwrap();
        assert_eq!(code(q.resume(&id, resume())), 200);
    }

    #[test]
    fn unknown_blank_spoofed_moved_offline() {
        let (a, k) = ("a".repeat(32), "k".repeat(64));
        let q = q();
        assert_eq!(code(sub(&q, &a, "기능", &[])), 409);
        reg(&q, &a, &k, "C:/work/shop", &[]).unwrap();
        assert_eq!(code(sub(&q, &a, " ", &[])), 422);
        assert_eq!(code(reg(&q, &a, &"x".repeat(64), "elsewhere", &[])), 403);
        assert_eq!(code(reg(&q, &a, &k, "elsewhere", &[])), 409);
        let id = sub(&q, &a, "테스트 먼저", &[]).unwrap()["id"].as_str().unwrap().to_string();
        assert_eq!(code(upd(&q, &id, &k, &"0".repeat(32), "running")), 409);
        *q.skew.lock().unwrap() = 61.0;
        assert!(!q.list_agents()["agents"][0]["online"].as_bool().unwrap());
        assert_eq!(code(sub(&q, &a, "기능", &[])), 409);
        *q.skew.lock().unwrap() = 91.0;
        assert_eq!(q.get(&id).unwrap()["status"], "disconnected");
    }

    #[test]
    fn report_round_trip() {
        let r: ExecutionReport = serde_json::from_value(json!({
            "summary": "s", "steps": 4, "duration_sec": 12.5, "verification_status": "passed",
            "changed_files": [{"path": "src/order.py", "added": 3, "removed": 1}],
            "test_results": [{"kind": "test", "command": "pytest -q", "passed": true}]
        }))
        .unwrap();
        r.validate().unwrap();
        let v = serde_json::to_value(&r).unwrap();
        assert_eq!(v["changed_files"][0]["action"], "modified");
        assert_eq!(v["test_results"][0]["passed"], true);
    }
}
