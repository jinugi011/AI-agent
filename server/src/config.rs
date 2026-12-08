//! 환경 변수 설정 (이름은 Python 백엔드·브리지와 같다 · scripts/service.sh 가 agent.env 를 읽어 넘긴다).
use std::path::{Path, PathBuf};

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

fn env_or(name: &str, default: &str) -> String {
    env(name).unwrap_or_else(|| default.to_string())
}

fn env_num<T: std::str::FromStr>(name: &str, default: T) -> T {
    env(name).and_then(|v| v.parse().ok()).unwrap_or(default)
}

fn on(name: &str, default: &str) -> bool {
    matches!(env_or(name, default).to_lowercase().as_str(), "on" | "1" | "true")
}

#[derive(Clone, Debug)]
pub struct Config {
    pub root: PathBuf,
    pub state_dir: PathBuf,
    /// 관리 API (:8010)
    pub api_port: u16,
    /// 엔진 호환 API (:18091 · /health · /generate …)
    pub engine_port: u16,
    pub heartbeat_secs: u64,

    pub model_path: String,
    pub ctx: u32,
    pub kv_type: String,
    pub ls_port: u16,
    pub ls_bin: String,
    pub mtp: bool,
    pub draft_max: String,
    pub extra_args: Vec<String>,
    pub reasoning: String,
    pub template_mode: String,
    pub log_path: PathBuf,
    pub mmproj: String,
    pub mmproj_gpu: bool,
    pub ubatch: String,
    pub cache_ram: String,
    pub engram: String,
    /// 서버가 뜰 때 llama-server 를 미리 띄운다 (테스트에서는 끈다)
    pub autostart: bool,
}

fn which(bin: &str) -> Option<String> {
    let path = std::env::var("PATH").ok()?;
    path.split(':').map(|d| Path::new(d).join(bin)).find(|p| p.is_file()).map(|p| p.to_string_lossy().into_owned())
}

impl Config {
    pub fn from_env() -> Self {
        let root = env("PROJECT_ROOT").map(PathBuf::from).unwrap_or_else(|| {
            // target/release/yang-server → 저장소 루트
            let exe = std::env::current_exe().unwrap_or_default();
            exe.ancestors()
                .find(|p| p.join("server").is_dir() && p.join("Cargo.toml").is_file())
                .map(Path::to_path_buf)
                .unwrap_or_else(|| std::env::current_dir().unwrap_or_default())
        });
        let state_dir = env("AGENT_STATE_DIR").map(PathBuf::from).unwrap_or_else(|| root.join("data"));
        let mut reasoning = env_or("ENGINE_REASONING", "high").to_lowercase();
        if !matches!(reasoning.as_str(), "xhigh" | "high" | "low") {
            tracing::warn!("ENGINE_REASONING '{reasoning}' 는 쓸 수 없음 (xhigh|high|low) → high");
            reasoning = "high".into();
        }
        Config {
            api_port: env_num("API_PORT", 8010),
            engine_port: env_num("ENGINE_PORT", 18091),
            heartbeat_secs: env_num("REMOTE_HEARTBEAT", 15u64).max(1),
            model_path: env_or("ENGINE_MODEL_PATH", ""),
            ctx: env_num("ENGINE_CTX", 65536),
            kv_type: env_or("ENGINE_KV_TYPE", "f16"),
            ls_port: env_num("ENGINE_LS_PORT", 18095),
            ls_bin: env("ENGINE_LS_BIN").or_else(|| which("llama-server")).unwrap_or_else(|| "/opt/homebrew/bin/llama-server".into()),
            mtp: on("ENGINE_LS_MTP", "on"),
            draft_max: env_or("ENGINE_LS_DRAFT_MAX", "2"),
            extra_args: shlex::split(&env_or("ENGINE_LS_ARGS", "")).unwrap_or_default(),
            reasoning,
            template_mode: env_or("ENGINE_TEMPLATE", "official").to_lowercase(),
            log_path: env("ENGINE_LS_LOG").map(PathBuf::from).unwrap_or_else(|| state_dir.join("llama-server.log")),
            mmproj: env_or("ENGINE_MMPROJ", ""),
            mmproj_gpu: on("ENGINE_LS_MMPROJ_GPU", "off"),
            ubatch: env_or("ENGINE_LS_UBATCH", "512"),
            cache_ram: env_or("ENGINE_LS_CACHE_RAM", "4096"),
            engram: env_or("ENGINE_ENGRAM", "q8_0").to_lowercase(),
            autostart: !matches!(env_or("YANG_ENGINE_AUTOSTART", "on").to_lowercase().as_str(), "off" | "0" | "false"),
            root,
            state_dir,
        }
    }

    pub fn ls_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.ls_port)
    }

    pub fn engine_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.engine_port)
    }
}
