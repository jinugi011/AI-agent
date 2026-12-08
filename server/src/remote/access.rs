//! 원격 접속 관리 (main.py 의 /api/admin/* · /api/client-config · /api/downloads 와 remote_access.status).
//!
//! /api/admin/* 은 원격 허용 목록에 없어 토큰만으로는 403 → 이 맥 또는 허용된 Tailscale 계정만 쓴다 (auth.rs).
use std::path::{Path, PathBuf};

use axum::body::Body;
use axum::extract::{Path as UrlPath, State};
use axum::http::{header, HeaderMap};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::util::{body, client_config, now_str, take, ApiError, ApiResult};
use crate::AppState;

fn random_urlsafe(n: usize) -> String {
    let mut buf = vec![0u8; n];
    getrandom::fill(&mut buf).expect("getrandom");
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buf)
}

fn random_hex(n: usize) -> String {
    let mut buf = vec![0u8; n];
    getrandom::fill(&mut buf).expect("getrandom");
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

fn set_private(p: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o600));
}

pub struct Tokens {
    dir: PathBuf,
}

impl Tokens {
    pub fn new(dir: &Path) -> Self {
        Tokens { dir: dir.to_path_buf() }
    }

    fn token_file(&self) -> PathBuf {
        self.dir.join("remote_token")
    }

    fn tokens_file(&self) -> PathBuf {
        self.dir.join("remote_tokens.json")
    }

    pub fn get(&self, create: bool) -> Option<String> {
        if let Ok(t) = std::env::var("AGENT_API_TOKEN") {
            if !t.is_empty() {
                return Some(t);
            }
        }
        if let Ok(t) = std::fs::read_to_string(self.token_file()) {
            let t = t.trim().to_string();
            return (!t.is_empty()).then_some(t);
        }
        create.then(|| self.rotate())
    }

    pub fn rotate(&self) -> String {
        let token = format!("la_{}", random_urlsafe(32));
        let f = self.token_file();
        let _ = std::fs::create_dir_all(&self.dir);
        let _ = std::fs::write(&f, &token);
        set_private(&f);
        token
    }

    fn load(&self) -> Vec<Value> {
        std::fs::read_to_string(self.tokens_file()).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
    }

    fn save(&self, items: &[Value]) {
        let f = self.tokens_file();
        let tmp = f.with_extension("tmp");
        let _ = std::fs::create_dir_all(&self.dir);
        if std::fs::write(&tmp, serde_json::to_string_pretty(items).unwrap_or_default()).is_ok() {
            set_private(&tmp);
            let _ = std::fs::rename(&tmp, &f);
        }
    }

    fn strip(t: &Value) -> Value {
        let mut t = t.clone();
        if let Some(m) = t.as_object_mut() {
            m.remove("hash");
        }
        t
    }

    pub fn list(&self) -> Vec<Value> {
        self.load().iter().map(Self::strip).collect()
    }

    /// 기기별 토큰: 평문은 지금만 돌려주고 해시만 저장한다
    pub fn issue(&self, name: &str) -> (Value, String) {
        let name = take(name.trim(), 60);
        let name = if name.is_empty() { "이름 없음".to_string() } else { name };
        let token = format!("la_{}", random_urlsafe(32));
        let rec = json!({"id": random_hex(4), "name": name, "hash": format!("{:x}", Sha256::digest(token.as_bytes())),
                         "prefix": take(&token, 7), "created_at": now_str(), "last_used": ""});
        let mut items = self.load();
        items.push(rec.clone());
        self.save(&items);
        (Self::strip(&rec), token)
    }

    pub fn revoke(&self, id: &str) -> bool {
        let items = self.load();
        let kept: Vec<Value> = items.iter().filter(|t| t["id"].as_str() != Some(id)).cloned().collect();
        if kept.len() == items.len() {
            return false;
        }
        self.save(&kept);
        true
    }
}

// ---------- 이 맥 원격 접속 상태 (remote_access.status) ----------

fn run(cmd: &[&str], secs: u64) -> String {
    let mut c = std::process::Command::new(cmd[0]);
    c.args(&cmd[1..]).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    let Ok(child) = c.stdout(std::process::Stdio::piped()).spawn() else { return String::new() };
    let pid = child.id();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });
    match rx.recv_timeout(std::time::Duration::from_secs(secs)) {
        Ok(Ok(o)) => String::from_utf8_lossy(&o.stdout).into_owned(),
        _ => {
            unsafe { libc::kill(pid as i32, libc::SIGKILL) };
            String::new()
        }
    }
}

fn port_open(port: u16) -> bool {
    std::net::TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), std::time::Duration::from_millis(1500)).is_ok()
}

fn hostname() -> String {
    run(&["hostname"], 3).trim().to_string()
}

fn default_iface() -> String {
    run(&["route", "-n", "get", "default"], 5)
        .lines()
        .find_map(|l| l.split_once("interface:").map(|(_, v)| v.trim().to_string()))
        .unwrap_or_default()
}

fn tailscale() -> Value {
    for ts in ["/usr/local/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"] {
        if Path::new(ts).exists() {
            let d: Value = serde_json::from_str(&run(&[ts, "status", "--json"], 8)).unwrap_or(json!({}));
            let name = d["Self"]["DNSName"].as_str().unwrap_or("").trim_end_matches('.').to_string();
            let short = name.split('.').next().unwrap_or("").to_string();
            return json!({"running": d["BackendState"] == "Running", "name": name, "short": short,
                          "ips": d["Self"]["TailscaleIPs"].as_array().cloned().unwrap_or_default()});
        }
    }
    json!({"running": false, "name": "", "short": "", "ips": []})
}

pub fn remote_status() -> Value {
    let ts = tailscale();
    let fv = run(&["fdesetup", "status"], 5);
    let autologin = run(&["defaults", "read", "/Library/Preferences/com.apple.loginwindow", "autoLoginUser"], 5).trim().to_string();
    let iface = default_iface();
    let lan = if iface.is_empty() { String::new() } else { run(&["ipconfig", "getifaddr", &iface], 5).trim().to_string() };
    let mut port_name = String::new();
    let mut port = String::new();
    for line in run(&["networksetup", "-listallhardwareports"], 5).lines() {
        if let Some(v) = line.strip_prefix("Hardware Port:") {
            port = v.trim().to_string();
        } else if let Some(v) = line.strip_prefix("Device:") {
            if v.trim() == iface {
                port_name = port.clone();
            }
        }
    }
    let host = hostname();
    let ts_name = ts["name"].as_str().unwrap_or("").to_string();
    let ts_short = ts["short"].as_str().unwrap_or("").to_string();
    json!({
        "user": std::env::var("USER").unwrap_or_default(),
        "host": if ts_name.is_empty() { host.clone() } else { ts_name },
        "short": if ts_short.is_empty() { host.split('.').next().unwrap_or("").to_string() } else { ts_short },
        "tailscale": ts,
        "lan_ip": lan,
        "network": if port_name.is_empty() { iface.clone() } else { port_name.clone() },
        "wired": !port_name.is_empty() && !port_name.contains("Wi-Fi"),
        "macos": run(&["sw_vers", "-productVersion"], 3).trim(),
        "ssh": port_open(22),
        "screen_sharing": port_open(5900),
        "filevault": if fv.contains("is On") { "on" } else if fv.to_lowercase().contains("progress") { "progress" } else { "off" },
        "autologin": autologin,
        "web_terminal_sessions": 0,
    })
}

// ---------- 플러그인 다운로드 ----------

const PLUGINS: [(&str, &str, &str, &str, &str, &str); 3] = [
    ("vscode", "vscode-extension", "local-coding-agent-", ".vsix", "VS Code 확장", "application/octet-stream"),
    ("intellij", "intellij-plugin/build/distributions", "local-coding-agent-intellij-", ".zip", "IntelliJ 플러그인 (2025.2+)", "application/zip"),
    (
        "android-studio",
        "intellij-plugin/build-android/distributions",
        "local-coding-agent-android-studio-",
        ".zip",
        "Android Studio 플러그인 (2025.1+ · Flutter)",
        "application/zip",
    ),
];

/// glob "prefix*suffix" 중 가장 최근 파일 (intellij 의 prefix 가 vscode 와 겹치지 않게 폴더가 다르다)
fn latest_plugin(root: &Path, kind: &str) -> Option<PathBuf> {
    let (_, folder, prefix, suffix, _, _) = PLUGINS.iter().find(|p| p.0 == kind)?;
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = std::fs::read_dir(root.join(folder))
        .ok()?
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if !(name.starts_with(prefix) && name.ends_with(suffix)) {
                return None;
            }
            Some((e.metadata().ok()?.modified().ok()?, e.path()))
        })
        .collect();
    files.sort_by(|a, b| b.0.cmp(&a.0));
    files.into_iter().next().map(|(_, p)| p)
}

crate::util::lazy_re!(version_re, r"-(\d+\.\d+\.\d+)\.");

fn downloads(root: &Path, state_dir: &Path) -> Value {
    let items: Vec<Value> = PLUGINS
        .iter()
        .map(|(kind, _, _, _, label, _)| {
            let f = latest_plugin(root, kind);
            let meta = f.as_ref().and_then(|p| p.metadata().ok());
            let name = f.as_ref().and_then(|p| p.file_name()).map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let updated = meta
                .as_ref()
                .and_then(|m| m.modified().ok())
                .map(|t| chrono::DateTime::<chrono::Local>::from(t).format("%Y-%m-%dT%H:%M").to_string())
                .unwrap_or_default();
            json!({
                "kind": kind, "label": label, "available": f.is_some(), "filename": name,
                "size": meta.as_ref().map(|m| m.len()).unwrap_or(0),
                "version": version_re().captures(&name).map(|c| c[1].to_string()).unwrap_or_default(),
                "updated_at": updated, "url": format!("/api/downloads/{kind}"),
            })
        })
        .collect();
    let ts = std::fs::read_to_string(state_dir.join("tailscale_url")).map(|s| s.trim().to_string()).unwrap_or_default();
    let http = if ts.is_empty() { String::new() } else { format!("{}:18010", ts.replace("https:", "http:")) };
    json!({"success": true, "items": items, "server": {"https": ts, "http": http}})
}

async fn download(State(s): State<AppState>, UrlPath(kind): UrlPath<String>) -> ApiResult<Response> {
    let Some(p) = PLUGINS.iter().find(|p| p.0 == kind) else { return Err(ApiError::new(404, "알 수 없는 플러그인")) };
    let Some(f) = latest_plugin(&s.cfg.root, &kind) else {
        return Err(ApiError::new(404, "설치 파일이 아직 빌드되지 않았습니다"));
    };
    let data = tokio::fs::read(&f).await.map_err(|e| ApiError::new(500, e.to_string()))?;
    let name = f.file_name().unwrap().to_string_lossy().into_owned();
    let mut h = HeaderMap::new();
    h.insert(header::CONTENT_TYPE, p.5.parse().unwrap());
    if let Ok(v) = format!("attachment; filename=\"{name}\"").parse() {
        h.insert(header::CONTENT_DISPOSITION, v);
    }
    Ok((h, Body::from(data)).into_response())
}

#[derive(Deserialize)]
struct IssueReq {
    name: String,
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/admin/whoami",
            get(|State(s): State<AppState>, h: HeaderMap| async move {
                let user = s.auth.trusted_tailscale_user(&h);
                Json(json!({"success": true, "via": if user.is_some() { "tailscale" } else { "local" },
                            "user": user.unwrap_or_else(|| "이 맥(로컬)".into())}))
            }),
        )
        .route(
            "/api/admin/tokens",
            get(|State(s): State<AppState>| async move {
                let d = s.tokens.get(false).unwrap_or_default();
                Json(json!({"success": true, "default": {"exists": !d.is_empty(), "prefix": take(&d, 7)}, "tokens": s.tokens.list()}))
            })
            .post(|State(s): State<AppState>, b: axum::body::Bytes| async move {
                let req: IssueReq = body(&b)?;
                let (item, token) = s.tokens.issue(&req.name);
                ApiResult::Ok(Json(json!({"success": true, "item": item, "token": token})))
            }),
        )
        .route(
            "/api/admin/tokens/{id}",
            delete(|State(s): State<AppState>, UrlPath(id): UrlPath<String>| async move {
                if !s.tokens.revoke(&id) {
                    return Err(ApiError::new(404, "토큰이 없습니다"));
                }
                Ok(Json(json!({"success": true})))
            }),
        )
        .route(
            "/api/admin/tokens/default",
            get(|State(s): State<AppState>| async move { Json(json!({"success": true, "token": s.tokens.get(true)})) }),
        )
        .route(
            "/api/admin/tokens/default/rotate",
            post(|State(s): State<AppState>| async move { Json(json!({"success": true, "token": s.tokens.rotate()})) }),
        )
        .route(
            "/api/admin/remote-access",
            get(|| async {
                let mut v = tokio::task::spawn_blocking(remote_status).await.unwrap_or(json!({}));
                v["success"] = json!(true);
                Json(v)
            }),
        )
        .route(
            "/api/client-config",
            get(|State(s): State<AppState>| async move {
                let mut v = client_config(&s.cfg.state_dir);
                v["success"] = json!(true);
                Json(v)
            }),
        )
        .route(
            "/api/downloads",
            get(|State(s): State<AppState>| async move { Json(downloads(&s.cfg.root, &s.cfg.state_dir)) }),
        )
        .route("/api/downloads/{kind}", get(download))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn issue_list_revoke() {
        let dir = std::env::temp_dir().join(format!("yang-tok-{}", random_hex(4)));
        let t = Tokens::new(&dir);
        let (item, token) = t.issue("  노트북 ");
        assert!(token.starts_with("la_") && token.len() > 40);
        assert_eq!(item["name"], "노트북");
        assert!(item.get("hash").is_none());
        let auth = crate::auth::Auth::new(&dir);
        assert!(auth.token_ok(Some(&format!("Bearer {token}"))));
        assert_eq!(t.list().len(), 1);
        assert!(t.revoke(item["id"].as_str().unwrap()));
        assert!(!t.revoke("nope"));
        assert!(!auth.token_ok(Some(&format!("Bearer {token}"))));
        let _ = std::fs::remove_dir_all(dir);
    }
}
