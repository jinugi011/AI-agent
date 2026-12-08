//! n-gram 색인 (계획서 3-4 · Qdrant 대체): 프로젝트마다 SQLite FTS5 파일 하나.
pub mod ngram;
pub mod search;
pub mod store;
pub mod text;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use store::ProjectIndex;

/// 색인 진행률 (계획서 10-1: /api/index/status)
#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct Progress {
    pub state: String, // indexing | ready | error
    pub phase: String, // upload | tokenize | write | arch
    pub done: usize,
    pub total: usize,
    pub error: String,
    pub started_at: String,
}

pub struct Indexes {
    dir: PathBuf,
    open: Mutex<HashMap<String, Arc<Mutex<ProjectIndex>>>>,
    pub progress: Mutex<HashMap<String, Progress>>,
}

impl Indexes {
    pub fn new(state_dir: &std::path::Path) -> Arc<Self> {
        Arc::new(Indexes { dir: state_dir.join("index"), open: Mutex::new(HashMap::new()), progress: Mutex::new(HashMap::new()) })
    }

    pub fn path(&self, project: &str) -> PathBuf {
        self.dir.join(format!("{}.db", crate::util::safe_file(project)))
    }

    pub fn exists(&self, project: &str) -> bool {
        self.path(project).exists()
    }

    pub fn get(&self, project: &str) -> Result<Arc<Mutex<ProjectIndex>>, String> {
        let mut open = self.open.lock().unwrap();
        if let Some(ix) = open.get(project) {
            return Ok(ix.clone());
        }
        let ix = Arc::new(Mutex::new(ProjectIndex::open(&self.path(project)).map_err(|e| format!("색인 파일을 열 수 없음: {e}"))?));
        open.insert(project.to_string(), ix.clone());
        Ok(ix)
    }

    /// 있는 색인만 (없으면 만들지 않는다)
    pub fn get_existing(&self, project: &str) -> Option<Arc<Mutex<ProjectIndex>>> {
        if !self.exists(project) && !self.open.lock().unwrap().contains_key(project) {
            return None;
        }
        self.get(project).ok()
    }

    pub fn remove(&self, project: &str) {
        self.open.lock().unwrap().remove(project);
        self.progress.lock().unwrap().remove(project);
        let p = self.path(project);
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", p.display()));
        }
    }

    pub fn set_progress(&self, project: &str, f: impl FnOnce(&mut Progress)) {
        let mut m = self.progress.lock().unwrap();
        f(m.entry(project.to_string()).or_default());
    }

    pub fn progress_of(&self, project: &str) -> Option<Progress> {
        self.progress.lock().unwrap().get(project).cloned()
    }

    /// 검색 (블로킹 — spawn_blocking 안에서 부른다)
    pub fn search(&self, project: &str, query: &str, top_k: usize) -> Vec<Value> {
        self.search_with_extra(project, query, &[], top_k)
    }

    /// 원본 질문 + 확장 식별자를 분리 가중치로 검색
    pub fn search_with_extra(&self, project: &str, query: &str, extra: &[String], top_k: usize) -> Vec<Value> {
        let Some(ix) = self.get_existing(project) else { return vec![] };
        let ix = ix.lock().unwrap();
        search::search_with_extra(&ix, project, query, extra, top_k)
    }

    pub fn methods(&self, project: &str) -> Option<String> {
        self.get_existing(project)?.lock().unwrap().methods()
    }

    /// 색인 상태: ready | indexing | missing | stale (계획서 10-1)
    pub fn status(&self, project: &str) -> Value {
        if let Some(p) = self.progress_of(project).filter(|p| p.state == "indexing") {
            return json!({"state": "indexing", "phase": p.phase, "done": p.done, "total": p.total});
        }
        let Some(ix) = self.get_existing(project) else { return json!({"state": "missing"}) };
        let ix = ix.lock().unwrap();
        let (files, chunks) = ix.counts();
        let format = ix.meta("format").unwrap_or_default();
        let state = if chunks == 0 {
            "missing"
        } else if format != store::FORMAT {
            "stale"
        } else {
            "ready"
        };
        let err = self.progress_of(project).filter(|p| p.state == "error").map(|p| p.error);
        json!({"state": state, "files": files, "chunks": chunks, "format": format, "indexed_at": ix.meta("indexed_at"), "error": err})
    }
}
