//! 원격 PC 프로젝트 (backend/app/remote.py 를 옮긴 것): 등록 목록 · 'PC 대기' · 업로드 색인 · 부분 색인 · 삭제.
//!
//! 색인은 백그라운드 (Cloudflare 100초 응답 제한 회피). 프로젝트별로 한 번에 하나, 기다리는 동안 새 요청이 오면 가장 최근 것만 처리.
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use axum::extract::{Path as UrlPath, Query, State};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::index::text::style_configs;
use crate::profile;
use crate::util::{body, now_str, slugify, ApiError, ApiResult};
use crate::AppState;

const MAX_FILES: usize = 20000;
const MAX_FILE_BYTES: usize = 200_000;
const MAX_TOTAL_BYTES: usize = 200_000_000;

pub struct Projects {
    file: PathBuf,
    lock: Mutex<()>,
    /// 프로젝트 → 처리할 가장 최근 요청
    latest: Mutex<HashMap<String, Job>>,
    running: tokio::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

pub struct Job {
    pub id: String,
    pub docs: BTreeMap<String, String>,
    pub arch: String,
}

pub fn clean_rel(path: &str) -> Option<String> {
    let p = path.replace('\\', "/");
    if p.starts_with('/') {
        return None;
    }
    let parts: Vec<&str> = p.split('/').filter(|s| !s.is_empty() && *s != ".").collect();
    if parts.is_empty() || parts.contains(&"..") || parts[0] == ".git" {
        return None;
    }
    Some(parts.join("/"))
}

impl Projects {
    pub fn new(state_dir: &Path) -> Arc<Self> {
        Arc::new(Projects {
            file: state_dir.join("remote_projects.json"),
            lock: Mutex::new(()),
            latest: Mutex::new(HashMap::new()),
            running: tokio::sync::Mutex::new(HashMap::new()),
        })
    }

    fn load(&self) -> Map<String, Value> {
        std::fs::read_to_string(&self.file)
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
    }

    fn save(&self, data: &Map<String, Value>) {
        let _ = crate::util::write_atomic(&self.file, serde_json::to_string_pretty(data).unwrap_or_default().as_bytes());
    }

    pub fn list(&self) -> Map<String, Value> {
        self.load()
    }

    pub fn get(&self, name: &str) -> Option<Map<String, Value>> {
        self.load().get(&slugify(name)).and_then(|v| v.as_object().cloned())
    }

    /// 기존 기록에 덮어쓴다 (Python _set: {**old, **update})
    pub fn update(&self, name: &str, patch: Value) {
        let _g = self.lock.lock().unwrap();
        let mut data = self.load();
        let entry = data.entry(name.to_string()).or_insert_with(|| json!({}));
        if let (Some(o), Some(p)) = (entry.as_object_mut(), patch.as_object()) {
            for (k, v) in p {
                o.insert(k.clone(), v.clone());
            }
        }
        self.save(&data);
    }

    pub fn remove(&self, name: &str) {
        let _g = self.lock.lock().unwrap();
        let mut data = self.load();
        data.remove(&slugify(name));
        self.save(&data);
    }

    /// 원격 PC 경로로 등록 ('PC 대기') — 그 PC 의 플러그인이 다음 연결 때 파일을 올린다
    pub fn register_pending(&self, location: &str, name: &str, language: &str) -> Result<Value, String> {
        let loc = location.trim();
        let is_url = ["http://", "https://", "git@", "ssh://"].iter().any(|p| loc.starts_with(p));
        if loc.is_empty() || is_url {
            return Err("원격 PC 의 폴더 경로를 입력하세요".into());
        }
        let norm = loc.replace('\\', "/");
        let base = norm.trim_end_matches('/').rsplit('/').next().unwrap_or("");
        let pname = slugify(if name.is_empty() { base } else { name });
        let rec = json!({"name": pname, "client_path": loc, "status": "waiting-pc", "language": language, "profile": "",
                         "requested_at": now_str(), "remote": true});
        self.update(&pname, rec.clone());
        Ok(rec)
    }

    pub fn pending(&self) -> Vec<Value> {
        self.load()
            .iter()
            .filter(|(_, v)| v["status"] == "waiting-pc" && v["client_path"].as_str().is_some_and(|s| !s.is_empty()))
            .map(|(k, v)| json!({"name": k, "client_path": v["client_path"]}))
            .collect()
    }
}

#[derive(Deserialize)]
struct UpFile {
    path: String,
    content: Value,
}

#[derive(Deserialize)]
struct IndexReq {
    project: String,
    files: Vec<UpFile>,
    #[serde(default)]
    language: String,
    #[serde(default)]
    client_path: String,
    #[serde(default)]
    partial: bool,
    #[serde(default)]
    deleted: Vec<String>,
    #[serde(default = "auto")]
    arch: String,
}

fn auto() -> String {
    "auto".into()
}

/// 업로드 검증 → 기록 → 백그라운드 색인
fn start_index(s: &AppState, req: IndexReq) -> Result<Value, String> {
    let name = slugify(&req.project);
    if req.files.len() > MAX_FILES {
        return Err(format!("파일이 너무 많습니다 ({} > {MAX_FILES})", req.files.len()));
    }
    let mut docs: BTreeMap<String, String> = BTreeMap::new();
    let mut total = 0usize;
    for f in req.files {
        let (Some(rel), Some(content)) = (clean_rel(&f.path), f.content.as_str()) else { continue };
        if content.len() > MAX_FILE_BYTES {
            continue;
        }
        total += content.chars().count();
        if total > MAX_TOTAL_BYTES {
            return Err("업로드 용량이 너무 큽니다 (최대 200MB)".into());
        }
        docs.insert(rel, content.to_string());
    }
    let prof = profile::detect_docs(&docs, "");
    let language = if !req.language.is_empty() {
        req.language.clone()
    } else {
        let m = profile::main_languages(&docs);
        if m.is_empty() { prof.map(|p| p.1.to_string()).unwrap_or_default() } else { m }
    };
    let mut record = json!({
        "name": name, "profile": prof.map(|p| p.0).unwrap_or(""), "language": language, "stack": profile::detect_stack(&docs),
        "files": docs.len(), "status": "indexing", "requested_at": now_str(), "remote": true,
    });
    if !req.client_path.is_empty() {
        record["client_path"] = json!(req.client_path);
    }
    s.projects.update(&name, record.clone());
    let job_id = crate::rules::uuid_hex()[..12].to_string();
    {
        let mut latest = s.projects.latest.lock().unwrap();
        let prev_arch = latest.get(&name).map(|j| j.arch.clone());
        let arch = match prev_arch {
            Some(p) if p == "force" => "force".to_string(),
            Some(p) if req.arch == "auto" => p,
            _ => req.arch.clone(),
        };
        latest.insert(name.clone(), Job { id: job_id.clone(), docs, arch });
    }
    s.projects.update(&name, json!({"job_id": job_id}));
    s.index.set_progress(&name, |p| {
        *p = crate::index::Progress { state: "indexing".into(), phase: "queued".into(), started_at: now_str(), ..Default::default() }
    });
    tokio::spawn(run_jobs(s.clone(), name));
    record["job_id"] = json!(job_id);
    Ok(record)
}

/// 프로젝트별로 한 번에 하나. 기다리는 동안 새 요청이 오면 가장 최근 것만.
async fn run_jobs(s: AppState, name: String) {
    let lock = s.projects.running.lock().await.entry(name.clone()).or_default().clone();
    let _g = lock.lock().await;
    let Some(job) = s.projects.latest.lock().unwrap().remove(&name) else { return };
    let n_docs = job.docs.len();
    let (ix, st, nm) = (s.index.clone(), s.cfg.state_dir.clone(), name.clone());
    let docs = job.docs;
    let result = tokio::task::spawn_blocking(move || {
        let configs = style_configs(&docs);
        let list: Vec<(String, String)> = docs.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        let handle = ix.get(&nm)?;
        let mut h = handle.lock().unwrap();
        ix.set_progress(&nm, |p| p.phase = "tokenize".into());
        let prog = |done: usize, total: usize| ix.set_progress(&nm, |p| {
            p.done = done;
            p.total = total;
        });
        let stats = h.index_full(&nm, &list, &configs, &prog).map_err(|e| e.to_string())?;
        let _ = st;
        Ok::<(Value, BTreeMap<String, String>), String>((stats, docs))
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));
    let newer = s.projects.latest.lock().unwrap().contains_key(&name);
    let (ok, docs) = match result {
        Ok((stats, docs)) => {
            s.projects.update(
                &name,
                json!({"chunks": stats["chunks"], "methods": stats["methods"], "embedded": stats["embedded"], "removed": stats["removed"],
                       "indexed_at": now_str(), "error": "", "backend": "ngram",
                       "status": if newer { "indexing" } else { "ready" }, "last_job_id": job.id}),
            );
            s.index.set_progress(&name, |p| {
                p.state = if newer { "indexing".into() } else { "ready".into() };
                p.phase = "done".into();
            });
            (true, Some(docs))
        }
        Err(e) => {
            tracing::warn!("색인 실패 {name}: {e}");
            s.projects.update(&name, json!({"error": e, "status": if newer { "indexing" } else { "error" }, "last_job_id": job.id}));
            s.index.set_progress(&name, |p| {
                p.state = "error".into();
                p.error = e.clone();
            });
            (false, None)
        }
    };
    if newer {
        return; // 새 요청이 띄운 작업이 이어서 처리한다
    }
    // 아키텍처 분석 — 없거나 오래됐을 때만 (코딩 모델로 1분 정도)
    let docs = match docs {
        Some(d) if ok => d,
        _ => return,
    };
    let want = job.arch == "force" || (job.arch == "auto" && !crate::arch::is_fresh(&s.cfg.state_dir, &name, Some(n_docs)));
    if !want {
        return;
    }
    s.projects.update(&name, json!({"arch_status": "analyzing"}));
    let docs: HashMap<String, String> = docs.into_iter().collect();
    match crate::arch::analyze(&s.engine, &s.cfg.state_dir, &name, &docs).await {
        Ok(_) => s.projects.update(&name, json!({"arch_status": "ready", "arch_at": now_str(), "arch_error": ""})),
        Err(e) => s.projects.update(&name, json!({"arch_status": "error", "arch_error": crate::util::take(&e, 300)})),
    }
}

/// 서버를 다시 켰을 때 'indexing' 으로 남은 프로젝트 정리 (업로드 내용은 메모리에만 있었으므로 이어서 할 수 없다)
pub fn resume_interrupted(s: &AppState) {
    for (name, v) in s.projects.list() {
        if v["status"] != "indexing" {
            continue;
        }
        let has = s.index.exists(&name);
        let msg = "서버가 다시 시작되어 색인이 중단되었습니다. IDE 에서 다시 연결하면 다시 색인합니다.";
        s.projects.update(&name, json!({"status": if has { "ready" } else { "error" }, "error": msg}));
    }
}

async fn remote_index(State(s): State<AppState>, b: axum::body::Bytes) -> ApiResult<Json<Value>> {
    let req: IndexReq = body(&b)?;
    if req.partial {
        // 바뀐 파일만 바로 갱신 (작고 빠름). 아직 전체 색인이 없는 프로젝트면 무시.
        let name = slugify(&req.project);
        if s.projects.get(&name).is_none() {
            return Ok(Json(json!({"success": true, "skipped": "전체 색인 전"})));
        }
        let docs: Vec<(String, String)> = req
            .files
            .iter()
            .filter_map(|f| Some((clean_rel(&f.path)?, f.content.as_str()?.to_string())))
            .collect();
        let deleted: Vec<String> = req.deleted.iter().filter_map(|d| clean_rel(d)).collect();
        let ix = s.index.clone();
        let stats = tokio::task::spawn_blocking(move || {
            let h = ix.get(&name)?;
            let mut h = h.lock().unwrap();
            h.index_partial(&docs, &deleted).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| ApiError::new(500, e.to_string()))?
        .map_err(|e| ApiError::new(500, e))?;
        return Ok(Json(json!({"success": true, "partial": stats})));
    }
    let record = start_index(&s, req).map_err(|e| ApiError::new(413, e))?;
    Ok(Json(json!({"success": true, "project": record})))
}

#[derive(Deserialize)]
struct RegisterReq {
    location: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    language: String,
}

#[derive(Deserialize)]
struct StatusQuery {
    #[serde(default)]
    project: String,
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/remote/index", post(remote_index))
        .route(
            "/api/remote/pending",
            get(|State(s): State<AppState>| async move { Json(json!({"success": true, "items": s.projects.pending()})) }),
        )
        .route(
            "/api/remote/projects",
            get(|State(s): State<AppState>| async move { Json(json!({"success": true, "projects": s.projects.list()})) }).post(
                |State(s): State<AppState>, b: axum::body::Bytes| async move {
                    let r: RegisterReq = body(&b)?;
                    let rec = s.projects.register_pending(&r.location, &r.name, &r.language).map_err(|e| ApiError::new(400, e))?;
                    let msg = format!(
                        "원격 PC 프로젝트 '{}' 를 등록했습니다. 그 PC 에서 IDE(Yang Coding)가 서버에 연결되면 자동으로 파일을 올려 코드 색인 · 코딩 스타일 · 아키텍처를 분석합니다.",
                        rec["name"].as_str().unwrap_or("")
                    );
                    ApiResult::Ok(Json(json!({"success": true, "pending": true, "project": rec, "message": msg})))
                },
            ),
        )
        .route(
            "/api/remote/projects/{name}",
            delete(|State(s): State<AppState>, UrlPath(name): UrlPath<String>| async move {
                // 등록 삭제 + 그 프로젝트의 색인 파일도 정리 (PC 의 파일은 그대로)
                s.projects.remove(&name);
                s.index.remove(&slugify(&name));
                Json(json!({"success": true}))
            }),
        )
        .route(
            "/api/index/status",
            get(|State(s): State<AppState>, Query(q): Query<StatusQuery>| async move {
                let name = slugify(&q.project);
                let mut st = s.index.status(&name);
                st["project"] = json!(name);
                st["registered"] = json!(s.projects.get(&name).is_some());
                st["success"] = json!(true);
                Json(st)
            }),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rel_paths_and_pending() {
        assert_eq!(clean_rel("shop/cart.py").as_deref(), Some("shop/cart.py"));
        assert_eq!(clean_rel("./a//b.py").as_deref(), Some("a/b.py"));
        assert_eq!(clean_rel("a\\b.py").as_deref(), Some("a/b.py"));
        assert!(clean_rel("../escape.py").is_none());
        assert!(clean_rel("/etc/passwd.py").is_none());
        assert!(clean_rel(".git/config").is_none());
        let dir = std::env::temp_dir().join(format!("yang-proj-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let p = Projects::new(&dir);
        let rec = p.register_pending("C:\\work\\Gehs App", "", "").unwrap();
        assert_eq!(rec["name"], "gehs-app");
        assert_eq!(rec["status"], "waiting-pc");
        assert_eq!(p.pending()[0]["name"], "gehs-app");
        assert!(p.register_pending("https://github.com/x/y.git", "", "").is_err());
        p.remove("Gehs App");
        assert!(p.pending().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
