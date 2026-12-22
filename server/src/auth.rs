//! 원격 접근 보안 (backend/app/security.py 와 같은 규칙).
//!
//! - 서버는 127.0.0.1 에만 바인드한다. 외부 요청은 tailscale serve 또는 cloudflared 를 거쳐 들어오고, 그때 붙는 헤더로 '원격'을 판정한다.
//! - 원격 요청은 API 토큰(Authorization: Bearer …)이 필요하고 허용 목록의 기능만 쓸 수 있다.
//! - 허용된 Tailscale 계정(본인)은 토큰 없이 로컬과 같은 권한.
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use axum::http::HeaderMap;
use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

const REMOTE_HEADERS: [&str; 4] = ["cf-connecting-ip", "cf-ray", "tailscale-user-login", "x-forwarded-for"];
const CF_HEADERS: [&str; 2] = ["cf-connecting-ip", "cf-ray"];

/// 원격에서 허용하는 (메서드, 경로 정규식) — security.py 의 REMOTE_ALLOW 와 같다
const REMOTE_ALLOW: &[(&str, &str)] = &[
    ("GET", r"/api/remote/work/agents"),
    ("POST", r"/api/remote/work/agents"),
    ("POST", r"/api/remote/work/agents/[0-9a-f]{32}/claim"),
    ("GET", r"/api/remote/work/tasks"),
    ("POST", r"/api/remote/work/tasks"),
    ("GET", r"/api/remote/work/tasks/[0-9a-f]{32}"),
    ("POST", r"/api/remote/work/tasks/[0-9a-f]{32}"),
    ("POST", r"/api/remote/work/tasks/[0-9a-f]{32}/(heartbeat|cancel|resume)"),
    ("GET", r"/api/health"),
    ("GET", r"/api/models"),
    ("GET", r"/api/engine/status"),
    ("POST", r"/api/context"),
    ("GET", r"/api/rules"),
    ("POST", r"/api/rules"),
    ("DELETE", r"/api/rules/r[0-9a-f]{8}"),
    ("POST", r"/api/llm/generate"),
    ("POST", r"/api/remote/index"),
    ("POST", r"/api/worklog"),
    ("POST", r"/api/agentlog"),
    ("GET", r"/api/client-config"),
    ("GET", r"/api/arch/[^/]+"),
    ("PUT", r"/api/arch/[^/]+"),
    ("GET", r"/api/worklog/[^/]+"),
    ("GET", r"/api/remote/projects"),
    ("GET", r"/api/remote/pending"),
    ("POST", r"/api/attachments"),
    ("POST", r"/api/vision/inspect"),
    ("GET", r"/api/index/status"),
    ("POST", r"/api/model3d/images"),
    ("GET", r"/api/model3d/assets"),
    ("POST", r"/api/model3d/assets"),
    ("GET", r"/api/model3d/jobs(/[0-9a-f]{32})?"),
    ("POST", r"/api/model3d/jobs(/[0-9a-f]{32}/(cancel|bones))?"),
    ("GET", r"/api/model3d/jobs/[0-9a-f]{32}/(preview\.png|files/(picture\.png|(model|finished|rigged|animated|copied)\.glb))"),
    ("GET", r"/api/anim2d/(moves|jobs(/[0-9a-f]{32})?)"),
    ("POST", r"/api/anim2d/jobs(/[0-9a-f]{32}/(cancel|sheet))?"),
    ("GET", r"/api/anim2d/jobs/[0-9a-f]{32}/(files/(picture\.png|clip\.mp4|sheet\.png|sheet\.json|preview\.gif)|frames/frame_[0-9]{3}\.png)"),
    ("POST", r"/mcp"),
    ("DELETE", r"/mcp"),
];

fn allow_re() -> &'static Vec<(&'static str, Regex)> {
    static RE: OnceLock<Vec<(&'static str, Regex)>> = OnceLock::new();
    RE.get_or_init(|| REMOTE_ALLOW.iter().map(|(m, p)| (*m, Regex::new(&format!("^{p}$")).unwrap())).collect())
}

fn header<'a>(h: &'a HeaderMap, name: &str) -> &'a str {
    h.get(name).and_then(|v| v.to_str().ok()).unwrap_or("")
}

pub fn is_remote(h: &HeaderMap) -> bool {
    REMOTE_HEADERS.iter().any(|n| h.contains_key(*n))
}

pub fn remote_allowed(method: &str, path: &str) -> bool {
    allow_re().iter().any(|(m, r)| *m == method && r.is_match(path))
}

fn in_tailnet(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            o[0] == 100 && (o[1] & 0xC0) == 64 // 100.64.0.0/10
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0 // fd7a:115c:a1e0::/48
        }
    }
}

#[derive(Clone)]
pub struct Auth {
    pub state_dir: PathBuf,
}

impl Auth {
    pub fn new(state_dir: &Path) -> Self {
        Auth { state_dir: state_dir.to_path_buf() }
    }

    fn trusted_logins(&self) -> Vec<String> {
        let mut users: Vec<String> = std::env::var("AGENT_TS_USERS")
            .unwrap_or_default()
            .split(',')
            .map(|u| u.trim().to_lowercase())
            .filter(|u| !u.is_empty())
            .collect();
        if let Ok(text) = std::fs::read_to_string(self.state_dir.join("tailscale_users.txt")) {
            users.extend(
                text.lines().filter(|l| !l.trim().is_empty() && !l.starts_with('#')).map(|l| l.trim().to_lowercase()),
            );
        }
        users
    }

    /// Tailscale serve 가 붙인 신원이 허용 목록 계정이면 그 계정.
    /// Cloudflare 경유(Cf-* 헤더)는 위조할 수 있어 믿지 않고, 접속 IP 가 Tailscale 대역이어야 한다.
    pub fn trusted_tailscale_user(&self, h: &HeaderMap) -> Option<String> {
        if CF_HEADERS.iter().any(|n| h.contains_key(*n)) {
            return None;
        }
        let login = header(h, "tailscale-user-login").trim().to_lowercase();
        if login.is_empty() {
            return None;
        }
        let ip: IpAddr = header(h, "x-forwarded-for").split(',').next()?.trim().parse().ok()?;
        if !in_tailnet(ip) {
            return None;
        }
        self.trusted_logins().contains(&login).then_some(login)
    }

    fn default_token(&self) -> Option<String> {
        if let Ok(t) = std::env::var("AGENT_API_TOKEN") {
            if !t.is_empty() {
                return Some(t);
            }
        }
        std::fs::read_to_string(self.state_dir.join("remote_token")).ok().map(|t| t.trim().to_string()).filter(|t| !t.is_empty())
    }

    pub fn token_ok(&self, authorization: Option<&str>) -> bool {
        let Some(given) = authorization.and_then(|a| a.strip_prefix("Bearer ")).map(str::trim) else {
            return false;
        };
        if let Some(expected) = self.default_token() {
            if bool::from(given.as_bytes().ct_eq(expected.as_bytes())) {
                return true;
            }
        }
        let hash = format!("{:x}", Sha256::digest(given.as_bytes()));
        let file = self.state_dir.join("remote_tokens.json");
        let Ok(text) = std::fs::read_to_string(&file) else { return false };
        let Ok(Value::Array(mut items)) = serde_json::from_str::<Value>(&text) else { return false };
        let Some(t) = items.iter_mut().find(|t| {
            bool::from(t["hash"].as_str().unwrap_or("").as_bytes().ct_eq(hash.as_bytes()))
        }) else {
            return false;
        };
        let now = now_str();
        let last = t["last_used"].as_str().unwrap_or("");
        if last.get(..16) != now.get(..16) {
            // 1분에 한 번만 기록 (원자적으로 바꿔 쓴다 · 권한 600)
            t["last_used"] = json!(now);
            let tmp = file.with_extension("tmp");
            if std::fs::write(&tmp, serde_json::to_string_pretty(&items).unwrap_or_default()).is_ok() {
                set_private(&tmp);
                let _ = std::fs::rename(&tmp, &file);
            }
        }
        true
    }

    pub fn audit(&self, h: &HeaderMap, method: &str, path: &str, status: u16) {
        let ip = match header(h, "cf-connecting-ip") {
            "" => header(h, "x-forwarded-for").split(',').next().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("?").to_string(),
            v => v.to_string(),
        };
        let via = if h.contains_key("cf-ray") {
            "cloudflare"
        } else if h.contains_key("tailscale-user-login") {
            "tailscale"
        } else {
            "proxy"
        };
        let line = json!({
            "t": now_str(), "ip": ip, "country": header(h, "cf-ipcountry"), "user": header(h, "tailscale-user-login"),
            "via": via, "auth": if self.trusted_tailscale_user(h).is_some() { "tailscale-identity" } else { "token" },
            "method": method, "path": path, "status": status,
        });
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(self.state_dir.join("remote_access.log")) {
            let _ = writeln!(f, "{line}");
        }
    }
}

pub enum Decision {
    /// 로컬 요청 (같은 맥)
    Local,
    /// 원격이지만 통과 (토큰 또는 허용된 Tailscale 계정)
    Remote,
    Reject(u16, &'static str),
}

impl Auth {
    pub fn decide(&self, h: &HeaderMap, method: &str, path: &str) -> Decision {
        if !is_remote(h) {
            return Decision::Local;
        }
        if self.trusted_tailscale_user(h).is_some() {
            return Decision::Remote;
        }
        if !self.token_ok(h.get("authorization").and_then(|v| v.to_str().ok())) {
            return Decision::Reject(401, "API 토큰이 필요합니다 (Authorization: Bearer …)");
        }
        if !remote_allowed(method, path) {
            return Decision::Reject(403, "원격 접속에서는 사용할 수 없는 기능입니다 (서버에서 코드를 실행하는 기능은 차단)");
        }
        Decision::Remote
    }
}

pub fn now_str() -> String {
    chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string()
}

fn set_private(p: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o600));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hm(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(*k, v.parse().unwrap());
        }
        h
    }

    #[test]
    fn allowlist_matches_whole_path() {
        assert!(remote_allowed("GET", "/api/model3d/assets") && remote_allowed("POST", "/api/model3d/assets"));
        assert!(!remote_allowed("POST", "/api/model3d/assets/0123456789abcdef0123456789abcdef/delete"));
        assert!(!remote_allowed("POST", "/api/model3d/delete-many"));
        let j = "/api/anim2d/jobs/0123456789abcdef0123456789abcdef";
        assert!(remote_allowed("POST", "/api/anim2d/jobs") && remote_allowed("GET", &format!("{j}/files/sheet.png")) && remote_allowed("GET", &format!("{j}/frames/frame_007.png")));
        assert!(!remote_allowed("POST", &format!("{j}/delete")) && !remote_allowed("GET", &format!("{j}/files/../x")));
        assert!(remote_allowed("POST", "/api/llm/generate"));
        assert!(remote_allowed("DELETE", "/api/rules/r0123abcd"));
        assert!(!remote_allowed("POST", "/api/engine/start"));
        assert!(!remote_allowed("GET", "/api/health/x"));
        assert!(!remote_allowed("GET", "/docs"));
    }

    #[test]
    fn tailnet_ranges() {
        assert!(in_tailnet("100.64.0.1".parse().unwrap()));
        assert!(in_tailnet("100.127.255.255".parse().unwrap()));
        assert!(!in_tailnet("100.128.0.1".parse().unwrap()));
        assert!(in_tailnet("fd7a:115c:a1e0::1".parse().unwrap()));
        assert!(!in_tailnet("203.0.113.5".parse().unwrap()));
    }

    #[test]
    fn token_and_device_tokens() {
        let dir = std::env::temp_dir().join(format!("yang-auth-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("remote_token"), "la_default\n").unwrap();
        let hash = format!("{:x}", Sha256::digest(b"la_device"));
        std::fs::write(dir.join("remote_tokens.json"), json!([{"id": "a", "hash": hash, "last_used": ""}]).to_string()).unwrap();
        let a = Auth::new(&dir);
        if std::env::var("AGENT_API_TOKEN").is_err() {
            assert!(a.token_ok(Some("Bearer la_default")));
        }
        assert!(a.token_ok(Some("Bearer la_device")));
        assert!(!a.token_ok(Some("Bearer wrong")));
        assert!(!a.token_ok(Some("la_device")));
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("remote_tokens.json")).unwrap()).unwrap();
        assert!(!saved[0]["last_used"].as_str().unwrap().is_empty());

        // 원격 판정과 차단
        let cf = [("cf-connecting-ip", "203.0.113.7"), ("cf-ray", "abc")];
        assert!(matches!(a.decide(&HeaderMap::new(), "POST", "/api/engine/start"), Decision::Local));
        assert!(matches!(a.decide(&hm(&cf), "GET", "/api/health"), Decision::Reject(401, _)));
        let mut with = cf.to_vec();
        with.push(("authorization", "Bearer la_device"));
        assert!(matches!(a.decide(&hm(&with), "GET", "/api/health"), Decision::Remote));
        assert!(matches!(a.decide(&hm(&with), "POST", "/api/engine/start"), Decision::Reject(403, _)));

        // Tailscale 신원: 목록에 있고 tailnet IP 이고 Cloudflare 헤더가 없어야 한다
        std::fs::write(dir.join("tailscale_users.txt"), "# owner\nOwner@example.com\n").unwrap();
        let ts = [("tailscale-user-login", "owner@example.com"), ("x-forwarded-for", "100.93.131.23")];
        assert_eq!(a.trusted_tailscale_user(&hm(&ts)).as_deref(), Some("owner@example.com"));
        assert!(matches!(a.decide(&hm(&ts), "POST", "/api/engine/start"), Decision::Remote));
        let spoof = [ts[0], ts[1], cf[1]];
        assert!(a.trusted_tailscale_user(&hm(&spoof)).is_none());
        let outside = [ts[0], ("x-forwarded-for", "203.0.113.5")];
        assert!(a.trusted_tailscale_user(&hm(&outside)).is_none());
        let other = [("tailscale-user-login", "x@example.com"), ts[1]];
        assert!(a.trusted_tailscale_user(&hm(&other)).is_none());

        a.audit(&hm(&with), "GET", "/api/health", 200);
        let log = std::fs::read_to_string(dir.join("remote_access.log")).unwrap();
        let e: Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
        assert_eq!(e["ip"], "203.0.113.7");
        assert_eq!(e["via"], "cloudflare");
        assert_eq!(e["status"], 200);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
