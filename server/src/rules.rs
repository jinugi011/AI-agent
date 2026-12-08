//! 규칙 저장소 (docs/REFACTOR-PLAN.md 9-3 · backend/app/rules.py 와 같은 형식·API).
//!
//! 사용자가 명시적으로 추가한 것만 저장한다. 종류 4가지 — 앞의 셋은 플러그인이 코드로 강제하고 guideline 만 프롬프트에 들어간다.
//! 저장: <state_dir>/rules/global.json, <state_dir>/rules/<project>.json (만든 순서 고정 → 프롬프트 캐시 적중)
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use axum::extract::{Path as UrlPath, Query, State};
use axum::routing::{delete, get};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::util::{body, slug_or_empty, ApiError, ApiResult};
use crate::AppState;

pub const TYPES: [&str; 4] = ["forbid_command", "protect_path", "require_check", "guideline"];
pub const MAX_GUIDELINES: usize = 15;
pub const MAX_TEXT: usize = 300;

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct Rule {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub scope: String,
    #[serde(rename = "type", default)]
    pub kind: String,
    #[serde(rename = "match", default)]
    pub pattern: String,
    #[serde(default)]
    pub glob: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub why: String,
    #[serde(default)]
    pub created_at: String,
}

fn squash(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

impl Rule {
    fn key(&self) -> (String, String, String, String, String) {
        (
            self.kind.clone(),
            self.pattern.trim().to_string(),
            self.glob.trim().to_string(),
            self.command.trim().to_string(),
            squash(&self.text),
        )
    }
}

pub fn norm_scope(scope: &str) -> Result<String, String> {
    let scope = scope.trim();
    if scope.is_empty() || scope == "global" {
        return Ok("global".into());
    }
    if let Some(p) = scope.strip_prefix("project:") {
        let s = slug_or_empty(p);
        if !s.is_empty() {
            return Ok(format!("project:{s}"));
        }
    }
    Err("scope 는 'global' 또는 'project:<이름>' 이어야 합니다".into())
}

pub fn validate(r: &Rule) -> Result<(), String> {
    if !TYPES.contains(&r.kind.as_str()) {
        return Err(format!("type 은 {} 중 하나여야 합니다", TYPES.join(", ")));
    }
    if r.kind == "forbid_command" {
        if r.pattern.trim().is_empty() {
            return Err("forbid_command 에는 match(정규식)가 필요합니다".into());
        }
        // Python·JS 정규식(앞뒤 보기 포함)을 받아야 하므로 fancy-regex 로 검사
        fancy_regex::Regex::new(&r.pattern).map_err(|e| format!("match 정규식 오류: {e}"))?;
    }
    if (r.kind == "protect_path" || r.kind == "require_check") && r.glob.trim().is_empty() {
        return Err(format!("{} 에는 glob 이 필요합니다", r.kind));
    }
    if r.kind == "require_check" && r.command.trim().is_empty() {
        return Err("require_check 에는 command 가 필요합니다".into());
    }
    if r.kind == "guideline" {
        if r.text.trim().is_empty() {
            return Err("guideline 에는 text 가 필요합니다".into());
        }
        let n = r.text.chars().count();
        if n > MAX_TEXT {
            return Err(format!("guideline 은 {MAX_TEXT}자 이하로 짧게 써 주세요 (지금 {n}자)"));
        }
    }
    for (name, v) in [("text", &r.text), ("why", &r.why), ("command", &r.command), ("glob", &r.glob), ("match", &r.pattern)] {
        if v.contains('\n') {
            return Err(format!("{name} 는 한 줄이어야 합니다"));
        }
    }
    Ok(())
}

pub struct RuleStore {
    dir: PathBuf,
    lock: Mutex<()>,
}

impl RuleStore {
    pub fn new(state_dir: &Path) -> Self {
        let dir = state_dir.join("rules");
        let _ = std::fs::create_dir_all(&dir);
        RuleStore { dir, lock: Mutex::new(()) }
    }

    fn file(&self, scope: &str) -> PathBuf {
        match scope.strip_prefix("project:") {
            Some(p) => self.dir.join(format!("{p}.json")),
            None => self.dir.join("global.json"),
        }
    }

    fn load(&self, scope: &str) -> Vec<Rule> {
        let Ok(text) = std::fs::read_to_string(self.file(scope)) else { return vec![] };
        let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&text) else { return vec![] };
        items.into_iter().filter(|v| v.is_object()).filter_map(|v| serde_json::from_value(v).ok()).collect()
    }

    fn save(&self, scope: &str, rules: &[Rule]) {
        let f = self.file(scope);
        if rules.is_empty() {
            let _ = std::fs::remove_file(f);
            return;
        }
        let _ = crate::util::write_atomic(&f, serde_json::to_string_pretty(rules).unwrap_or_default().as_bytes());
    }

    pub fn scopes(&self) -> Vec<String> {
        let mut out = Vec::new();
        if self.dir.join("global.json").exists() {
            out.push("global".to_string());
        }
        let mut projects: Vec<String> = std::fs::read_dir(&self.dir)
            .map(|rd| {
                rd.flatten()
                    .filter_map(|e| {
                        let name = e.file_name().to_string_lossy().into_owned();
                        let stem = name.strip_suffix(".json")?.to_string();
                        (stem != "global").then(|| format!("project:{stem}"))
                    })
                    .collect()
            })
            .unwrap_or_default();
        projects.sort();
        out.extend(projects);
        out
    }

    /// global 규칙 + (project 가 있으면) 그 프로젝트 규칙. 만든 순서.
    pub fn list(&self, project: &str) -> Vec<Rule> {
        let mut out = self.load("global");
        let s = slug_or_empty(project);
        if !s.is_empty() {
            out.extend(self.load(&format!("project:{s}")));
        }
        out
    }

    pub fn all(&self) -> Vec<Rule> {
        self.scopes().iter().flat_map(|s| self.load(s)).collect()
    }

    /// (규칙, 새로 만들었는지). 같은 범위에 같은 내용이 있으면 그것을 돌려준다.
    pub fn add(&self, req: Rule) -> Result<(Rule, bool), String> {
        let scope = norm_scope(&req.scope)?;
        let mut rule = Rule {
            id: String::new(),
            scope: scope.clone(),
            kind: req.kind,
            pattern: req.pattern.trim().into(),
            glob: req.glob.trim().into(),
            command: req.command.trim().into(),
            text: squash(&req.text),
            why: squash(&req.why),
            created_at: String::new(),
        };
        validate(&rule)?;
        let _g = self.lock.lock().unwrap();
        let mut rules = self.load(&scope);
        if let Some(r) = rules.iter().find(|r| r.key() == rule.key()) {
            return Ok((r.clone(), false));
        }
        if rule.kind == "guideline" && rules.iter().filter(|r| r.kind == "guideline").count() >= MAX_GUIDELINES {
            return Err(format!("글 규칙(guideline)은 범위당 {MAX_GUIDELINES}개까지입니다. 오래된 규칙을 지우고 추가하세요"));
        }
        rule.id = format!("r{}", &uuid_hex()[..8]);
        rule.created_at = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S+00:00").to_string();
        rules.push(rule.clone());
        self.save(&scope, &rules);
        Ok((rule, true))
    }

    pub fn delete(&self, id: &str) -> bool {
        let _g = self.lock.lock().unwrap();
        for scope in self.scopes() {
            let rules = self.load(&scope);
            let kept: Vec<Rule> = rules.iter().filter(|r| r.id != id).cloned().collect();
            if kept.len() != rules.len() {
                self.save(&scope, &kept);
                return true;
            }
        }
        false
    }
}

pub fn uuid_hex() -> String {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).expect("난수");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

#[derive(Deserialize)]
struct ListQuery {
    #[serde(default)]
    project: String,
    #[serde(default)]
    all: Option<String>,
}

pub fn truthy(v: &Option<String>) -> bool {
    v.as_deref().is_some_and(|s| matches!(s.to_lowercase().as_str(), "1" | "true" | "yes" | "on" | "t" | "y"))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/rules",
            get(|State(s): State<AppState>, Query(q): Query<ListQuery>| async move {
                let items = if truthy(&q.all) { s.rules.all() } else { s.rules.list(&q.project) };
                Json(json!({"success": true, "items": items}))
            })
            .post(|State(s): State<AppState>, b: axum::body::Bytes| async move {
                let req: Rule = body(&b)?;
                if req.kind.is_empty() {
                    return Err(ApiError::new(422, "type 이 필요합니다"));
                }
                let req = Rule { scope: if req.scope.is_empty() { "global".into() } else { req.scope }, ..req };
                let (rule, created) = s.rules.add(req).map_err(|e| ApiError::new(400, e))?;
                ApiResult::Ok(Json(json!({"success": true, "created": created, "item": rule})))
            }),
        )
        .route(
            "/api/rules/{id}",
            delete(|State(s): State<AppState>, UrlPath(id): UrlPath<String>| async move {
                if !s.rules.delete(&id) {
                    return Err(ApiError::new(404, "규칙이 없습니다"));
                }
                ApiResult::Ok(Json(json!({"success": true})))
            }),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(kind: &str) -> Rule {
        Rule { kind: kind.into(), scope: "global".into(), ..Default::default() }
    }

    #[test]
    fn add_dedupe_scope_and_delete() {
        let dir = std::env::temp_dir().join(format!("yang-rules-{}", std::process::id()));
        let st = RuleStore::new(&dir);
        let (r, created) = st.add(Rule { text: "  한  줄  규칙 ".into(), ..rule("guideline") }).unwrap();
        assert!(created && r.id.starts_with('r') && r.id.len() == 9 && r.text == "한 줄 규칙");
        let (r2, created2) = st.add(Rule { text: "한 줄 규칙".into(), ..rule("guideline") }).unwrap();
        assert!(!created2 && r2.id == r.id);
        let (p, _) = st
            .add(Rule { scope: "project:My Shop".into(), glob: "src/**".into(), ..rule("protect_path") })
            .unwrap();
        assert_eq!(p.scope, "project:my-shop");
        assert_eq!(st.list("My Shop").len(), 2);
        assert_eq!(st.list("").len(), 1);
        assert_eq!(st.all().len(), 2);
        assert!(st.add(Rule { pattern: "(?!x)rm".into(), ..rule("forbid_command") }).is_ok()); // 앞보기 허용
        assert!(st.add(Rule { pattern: "(".into(), ..rule("forbid_command") }).is_err());
        assert!(st.add(rule("require_check")).is_err());
        assert!(st.add(Rule { scope: "nope".into(), ..rule("guideline") }).is_err());
        assert!(st.add(Rule { glob: "a\nb".into(), command: "x".into(), ..rule("require_check") }).is_err());
        assert!(st.delete(&p.id));
        assert!(!st.delete(&p.id));
        assert!(!dir.join("rules/my-shop.json").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
