//! 작은 공용 함수: 프로젝트 이름 정규화 · agent.env 읽기 · 시간 제한(플러그인 /api/client-config) · API 오류 형식.
use std::collections::HashMap;
use std::path::Path;
use std::sync::OnceLock;

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use regex::Regex;
use serde_json::json;

pub fn re(pat: &str) -> Regex {
    Regex::new(pat).unwrap_or_else(|e| panic!("정규식 오류 {pat}: {e}"))
}

macro_rules! lazy_re {
    ($name:ident, $pat:expr) => {
        fn $name() -> &'static regex::Regex {
            static R: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
            R.get_or_init(|| crate::util::re($pat))
        }
    };
}
pub(crate) use lazy_re;

lazy_re!(slug_re, r"[^a-zA-Z0-9_-]+");
lazy_re!(file_re, r"[^\w.-]");

/// 원격 프로젝트 이름 (플러그인 remoteProjectName 과 같은 규칙)
pub fn slugify(text: &str) -> String {
    let s = slug_re().replace_all(text.trim(), "-");
    let s: String = s.trim_matches('-').to_lowercase().chars().take(48).collect();
    if s.is_empty() {
        "project".into()
    } else {
        s
    }
}

/// 비면 빈 문자열 (규칙 범위용 · rules.py slug)
pub fn slug_or_empty(text: &str) -> String {
    let s = slug_re().replace_all(text.trim(), "-");
    s.trim_matches('-').to_lowercase().chars().take(48).collect()
}

/// 파일 이름으로 쓸 수 있게 (worklog·arch·ide_logs: re.sub(r"[^\w.-]", "_", name)[:80])
pub fn safe_file(name: &str) -> String {
    file_re().replace_all(name, "_").chars().take(80).collect()
}

pub fn now_str() -> String {
    chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string()
}

pub fn now_secs() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

pub fn read_env(state_dir: &Path) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let Ok(text) = std::fs::read_to_string(state_dir.join("agent.env")) else { return out };
    static R: OnceLock<Regex> = OnceLock::new();
    let r = R.get_or_init(|| re(r#"^\s*([A-Z_][A-Z0-9_]*)="?(.*?)"?\s*$"#));
    for line in text.lines() {
        if line.trim_start().starts_with('#') {
            continue;
        }
        if let Some(c) = r.captures(line) {
            out.insert(c[1].to_string(), c[2].to_string());
        }
    }
    out
}

const TIMEOUT_DEFAULTS: [(&str, i64); 8] = [
    ("CLIENT_STREAM_IDLE", 120),
    ("CLIENT_GEN_TIMEOUT", 900),
    ("CLIENT_TURN_TIMEOUT", 0),
    ("CLIENT_RETRIES", 2),
    ("CLIENT_REQUEST_TIMEOUT", 30),
    ("REMOTE_TASK_LEASE", 90),
    ("REMOTE_HEARTBEAT", 15),
    ("ENGINE_TIMEOUT", 900),
];

/// 시간 제한 값: 환경 변수 > agent.env > 기본값
pub fn env_int(state_dir: &Path, key: &str) -> i64 {
    let default = TIMEOUT_DEFAULTS.iter().find(|(k, _)| *k == key).map(|(_, v)| *v).unwrap_or(0);
    std::env::var(key)
        .ok()
        .filter(|v| !v.is_empty())
        .or_else(|| read_env(state_dir).get(key).cloned())
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(default)
}

pub fn client_config(state_dir: &Path) -> serde_json::Value {
    let g = |k| env_int(state_dir, k);
    json!({"timeouts": {
        "stream_idle": g("CLIENT_STREAM_IDLE"), "generation": g("CLIENT_GEN_TIMEOUT"), "turn_minutes": g("CLIENT_TURN_TIMEOUT"),
        "retries": g("CLIENT_RETRIES"), "request": g("CLIENT_REQUEST_TIMEOUT"), "remote_lease": g("REMOTE_TASK_LEASE"),
    }})
}

/// FastAPI HTTPException 과 같은 오류 응답: {"detail": "…"}
#[derive(Debug)]
pub struct ApiError(pub StatusCode, pub String);

impl ApiError {
    pub fn new(code: u16, msg: impl Into<String>) -> Self {
        ApiError(StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_REQUEST), msg.into())
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"detail": self.1}))).into_response()
    }
}

pub type ApiResult<T> = Result<T, ApiError>;

/// 요청 본문 JSON (잘못되면 422 — FastAPI 검증 오류와 같은 코드)
pub fn body<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> ApiResult<T> {
    let b = if bytes.is_empty() { b"{}".as_slice() } else { bytes };
    serde_json::from_slice(b).map_err(|e| ApiError::new(422, format!("잘못된 요청: {e}")))
}

/// 원자적으로 쓴다 (임시 파일 → 이름 바꾸기)
pub fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, path)
}

/// 글자 수로 자른다 (Python s[:n])
pub fn take(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// 뒤에서 글자 수만큼 (Python s[-n:])
pub fn tail(s: &str, n: usize) -> String {
    let c = s.chars().count();
    s.chars().skip(c.saturating_sub(n)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slug_rules() {
        assert_eq!(slugify("My Shop"), "my-shop");
        assert_eq!(slugify("C:\\work\\Gehs App".rsplit('\\').next().unwrap()), "gehs-app");
        assert_eq!(slugify("gEHS_Mobile"), "gehs_mobile");
        assert_eq!(slugify("!!!"), "project");
        assert_eq!(slug_or_empty("!!!"), "");
        assert_eq!(safe_file("a/b c"), "a_b_c");
        assert_eq!(safe_file("한글"), "한글");
    }
}
