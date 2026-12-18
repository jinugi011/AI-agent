//! llama-server 를 자식 프로세스로 띄우고 지킨다 (engine/llamaserver.py 를 옮긴 것).
//!
//! - Qwen4-35B-A3B 는 본체 + n-gram 표(engram)라 표를 CPU mmap 에 둔다 (`-ot per_layer_token_embd=CPU --ple …`).
//! - GPU 메모리 부족(Metal OOM)이 로그에 보이면 KV f16→q8_0, 그다음 컨텍스트를 절반으로 낮춰 다시 띄운다.
//! - 띄운 뒤 /props 로 모델·컨텍스트·템플릿·추론 강도를 점검한다 (/health 의 model.verify).
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use regex::Regex;
use serde_json::{json, Value};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

use crate::config::Config;

pub const MIN_CTX: u32 = 16384;
/// 이 흔적이 이번 로그에 있으면 llama-server 는 떠 있어도 모든 요청이 실패한다 → 다시 띄워야 한다
pub const OOM_MARKS: [&str; 5] = [
    "kIOGPUCommandBufferCallbackErrorOutOfMemory",
    "Insufficient Memory",
    "backend is in error state",
    "failed to allocate",
    "failed to compute graph",
];

struct Proc {
    child: Option<Child>,
    ctx: u32,
    kv: String,
    log_pos: u64,
}

pub struct Supervisor {
    pub cfg: Config,
    proc: Mutex<Proc>,
    /// /health 가 잠금을 기다리지 않게 따로 둔다
    running: AtomicBool,
    live: StdMutex<Live>,
    /// 사람이 껐거나 3D 작업 중: 요청이 와도 띄우지 않고 이 안내를 돌려준다 (studio.rs)
    held: StdMutex<Option<&'static str>>,
    http: reqwest::Client,
}

#[derive(Default, Clone)]
struct Live {
    ctx: u32,
    verify: Option<Value>,
    reasoning: String,
    /// '</think>' 토큰 번호: llama-server 는 특수 토큰의 content 를 빈 문자열로 보내므로 번호로 알아본다
    think_end: Option<u64>,
}

fn split_re() -> Regex {
    Regex::new(r"-0000\d-of-0000\d").unwrap()
}

fn glob_dir(dir: &Path, ok: impl Fn(&str) -> bool) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|rd| rd.flatten().map(|e| e.path()).filter(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(&ok)).collect())
        .unwrap_or_default();
    v.sort();
    v
}

impl Supervisor {
    pub fn new(cfg: Config) -> Arc<Self> {
        let live = Live { ctx: cfg.ctx, verify: None, reasoning: cfg.reasoning.clone(), think_end: None };
        Arc::new(Supervisor {
            proc: Mutex::new(Proc { child: None, ctx: cfg.ctx, kv: cfg.kv_type.clone(), log_pos: 0 }),
            running: AtomicBool::new(false),
            live: StdMutex::new(live),
            held: StdMutex::new(None),
            http: reqwest::Client::builder().connect_timeout(Duration::from_secs(10)).build().unwrap(),
            cfg,
        })
    }

    pub fn http(&self) -> &reqwest::Client {
        &self.http
    }

    pub fn reasoning(&self) -> String {
        self.live.lock().unwrap().reasoning.clone()
    }

    pub fn set_hold(&self, why: Option<&'static str>) {
        *self.held.lock().unwrap() = why;
    }

    pub fn held(&self) -> Option<&'static str> {
        *self.held.lock().unwrap()
    }

    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
    }

    fn model_dirs(&self) -> Vec<PathBuf> {
        let d = Path::new(&self.cfg.model_path).parent().map(Path::to_path_buf).unwrap_or_default();
        let up = d.parent().map(Path::to_path_buf).unwrap_or_default();
        vec![d, up] // UD-Q4_K_XL/… 이면 한 단계 위에 mmproj·engram 이 있다
    }

    pub fn mmproj_path(&self) -> String {
        if !self.cfg.mmproj.is_empty() && Path::new(&self.cfg.mmproj).is_file() {
            return self.cfg.mmproj.clone();
        }
        for d in self.model_dirs() {
            let mut found = glob_dir(&d, |n| n.starts_with("mmproj-") && n.contains("F16") && n.ends_with(".gguf"));
            if found.is_empty() {
                found = glob_dir(&d, |n| n.starts_with("mmproj-") && n.ends_with(".gguf"));
            }
            if let Some(p) = found.first() {
                return p.to_string_lossy().into_owned();
            }
        }
        String::new()
    }

    /// --ple 로 넘길 n-gram 표 (없거나 bundled 면 '' → 분할 파일 2번의 표)
    pub fn engram_path(&self) -> String {
        let want = self.cfg.engram.as_str();
        if matches!(want, "bundled" | "off" | "") {
            return String::new();
        }
        let suffix = format!("engram-{}.gguf_file", want.to_uppercase());
        for d in self.model_dirs() {
            if let Some(p) = glob_dir(&d.join("engram"), |n| n.ends_with(&suffix)).first() {
                return p.to_string_lossy().into_owned();
            }
        }
        String::new()
    }

    pub fn model_name(&self) -> String {
        let base = Path::new(&self.cfg.model_path).file_name().and_then(|n| n.to_str()).unwrap_or("");
        let base = split_re().replace(base, "");
        base.strip_suffix(".gguf").unwrap_or(&base).to_string()
    }

    pub fn args(&self, ctx: u32, kv: &str) -> Vec<String> {
        let c = &self.cfg;
        let mut a: Vec<String> = [
            "-m", &c.model_path, "--host", "127.0.0.1", "--port", &c.ls_port.to_string(),
            "-c", &ctx.to_string(), "-np", "1", // 한 번에 한 요청 → KV·캐시를 한 슬롯에 몰아준다
            "-ngl", "999", "-fa", "on", "--jinja",
            "-ctk", kv, "-ctv", kv,
            "-b", "2048", "-ub", &c.ubatch, // 캐시 적중 때 다시 읽는 단위 (docs/refactor-baseline.md: 512 채택)
            "--reasoning-format", "deepseek",
            "--cache-ram", &c.cache_ram, // 이전 대화 접두부를 RAM 에 보관 (MiB)
            "--no-webui", "--metrics",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        if split_re().is_match(&c.model_path) || c.model_path.contains("Qwen4") {
            a.extend(["-ot".into(), "per_layer_token_embd=CPU".into()]); // n-gram 표는 mmap
            let ple = self.engram_path();
            if !ple.is_empty() {
                a.extend(["--ple".into(), ple]);
            }
        }
        if c.mtp {
            a.extend(["--spec-type".into(), "draft-mtp".into(), "--spec-draft-n-max".into(), c.draft_max.clone()]);
        }
        let mm = self.mmproj_path();
        if !mm.is_empty() {
            a.extend(["--mmproj".into(), mm]);
            if !c.mmproj_gpu {
                a.push("--no-mmproj-offload".into()); // 이미지 인코더는 CPU → GPU 메모리 ~1GB 확보
            }
        }
        a.extend(c.extra_args.iter().cloned());
        a
    }

    async fn healthy(&self) -> bool {
        matches!(
            self.http.get(format!("{}/health", self.cfg.ls_url())).timeout(Duration::from_secs(2)).send().await,
            Ok(r) if r.status().as_u16() == 200
        )
    }

    fn log_since(&self, pos: u64) -> String {
        use std::io::{Read, Seek, SeekFrom};
        let Ok(mut f) = std::fs::File::open(&self.cfg.log_path) else { return String::new() };
        let mut buf = Vec::new();
        if f.seek(SeekFrom::Start(pos)).is_ok() {
            let _ = f.read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).into_owned()
    }

    fn gpu_oom(&self, p: &Proc) -> bool {
        let log = self.log_since(p.log_pos);
        OOM_MARKS.iter().any(|m| log.contains(m))
    }

    fn alive(&self, p: &mut Proc) -> bool {
        let alive = matches!(p.child.as_mut().map(|c| c.try_wait()), Some(Ok(None)));
        self.running.store(alive, Ordering::SeqCst);
        alive
    }

    /// 메모리를 덜 쓰는 설정으로 한 단계: KV f16/bf16/f32 → q8_0 → 컨텍스트 절반. 더 못 낮추면 false
    pub fn step_down(ctx: &mut u32, kv: &mut String) -> bool {
        if matches!(kv.as_str(), "f16" | "bf16" | "f32") {
            *kv = "q8_0".into();
        } else if *ctx > MIN_CTX {
            *ctx = (*ctx / 2).max(MIN_CTX);
        } else {
            return false;
        }
        true
    }

    fn step_down_locked(&self, p: &mut Proc) -> bool {
        if !Self::step_down(&mut p.ctx, &mut p.kv) {
            return false;
        }
        self.live.lock().unwrap().ctx = p.ctx;
        tracing::warn!(
            "⚠ GPU 메모리 부족 → ctx {} · KV {} 로 낮춰 다시 띄움 (설정값 ctx {} · KV {}; 다른 앱을 닫고 엔진을 재시작하면 원래대로)",
            p.ctx, p.kv, self.cfg.ctx, self.cfg.kv_type
        );
        true
    }

    async fn kill_locked(&self, p: &mut Proc) {
        if let Some(mut child) = p.child.take() {
            if let Some(pid) = child.id() {
                unsafe { libc::killpg(pid as i32, libc::SIGTERM) };
                if tokio::time::timeout(Duration::from_secs(20), child.wait()).await.is_err() {
                    unsafe { libc::killpg(pid as i32, libc::SIGKILL) };
                    let _ = child.wait().await;
                }
            }
        }
        self.running.store(false, Ordering::SeqCst);
    }

    async fn launch_locked(&self, p: &mut Proc, timeout: Duration) -> Result<(), LaunchError> {
        if !Path::new(&self.cfg.model_path).is_file() {
            return Err(LaunchError::Other(format!("모델 파일이 없습니다: {}", self.cfg.model_path)));
        }
        if let Some(dir) = self.cfg.log_path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        p.log_pos = std::fs::metadata(&self.cfg.log_path).map(|m| m.len()).unwrap_or(0);
        let log = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.cfg.log_path)
            .map_err(|e| LaunchError::Other(format!("로그 파일을 열 수 없음: {e}")))?;
        let args = self.args(p.ctx, &p.kv);
        tracing::info!("llama-server 시작: {} {}", self.cfg.ls_bin, args.join(" "));
        let child = Command::new(&self.cfg.ls_bin)
            .args(&args)
            .stdin(Stdio::null())
            .stdout(log.try_clone().map_err(|e| LaunchError::Other(e.to_string()))?)
            .stderr(log)
            .process_group(0) // 새 프로세스 그룹 → 그룹째 내린다
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| LaunchError::Other(format!("llama-server 실행 실패 ({}): {e}", self.cfg.ls_bin)))?;
        p.child = Some(child);
        self.running.store(true, Ordering::SeqCst);
        self.live.lock().unwrap().ctx = p.ctx;
        let t0 = Instant::now();
        while t0.elapsed() < timeout {
            if !self.alive(p) {
                let code = p.child.as_mut().and_then(|c| c.try_wait().ok().flatten()).and_then(|s| s.code());
                return Err(LaunchError::Other(format!(
                    "llama-server 가 종료됨 (코드 {}) — 로그: {}",
                    code.map(|c| c.to_string()).unwrap_or("?".into()),
                    self.cfg.log_path.display()
                )));
            }
            if self.healthy().await {
                tokio::time::sleep(Duration::from_millis(500)).await; // 첫 GPU 명령의 실패 기록이 로그에 남을 틈
                if self.gpu_oom(p) {
                    return Err(LaunchError::Oom);
                }
                tracing::info!(
                    "[engine] 로드 완료: {} (llama-server, ctx {}, KV {}, {}s)",
                    self.model_name(), p.ctx, p.kv, t0.elapsed().as_secs()
                );
                self.verify(p).await;
                return Ok(());
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        Err(LaunchError::Other("llama-server 준비 시간 초과".into()))
    }

    /// llama-server 가 떠 있고 모델이 올라와 있게 한다. GPU 메모리 부족으로 망가져 있으면 낮춰 다시 띄운다.
    pub async fn ensure(&self, timeout: Duration) -> Result<(), String> {
        const LOW: &str = "GPU 메모리 부족 — 최소 설정으로도 안 됩니다. 다른 앱(시뮬레이터·Docker 등)을 닫아 주세요";
        let mut p = self.proc.lock().await;
        if let Some(why) = self.held() {
            return Err(why.into());
        }
        if self.alive(&mut p) && !self.gpu_oom(&p) && self.healthy().await {
            return Ok(());
        }
        if self.alive(&mut p) && self.gpu_oom(&p) {
            self.kill_locked(&mut p).await;
            if !self.step_down_locked(&mut p) {
                return Err(LOW.into());
            }
        }
        if self.alive(&mut p) {
            // 떠 있지만 아직 준비 중
            let t0 = Instant::now();
            while t0.elapsed() < timeout && self.alive(&mut p) && !self.healthy().await {
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            if self.alive(&mut p) && self.healthy().await && !self.gpu_oom(&p) {
                return Ok(());
            }
            self.kill_locked(&mut p).await;
        }
        loop {
            match self.launch_locked(&mut p, timeout).await {
                Ok(()) => return Ok(()),
                Err(LaunchError::Oom) => {
                    self.kill_locked(&mut p).await;
                    if !self.step_down_locked(&mut p) {
                        return Err(LOW.into());
                    }
                }
                Err(LaunchError::Other(e)) => {
                    self.kill_locked(&mut p).await;
                    return Err(e);
                }
            }
        }
    }

    /// 요청이 실패했을 때: GPU 메모리 부족 때문이면 내리고 설정을 낮춰 둔다 (다음 ensure 때 다시 뜸)
    pub async fn recover_if_oom(&self) -> bool {
        let mut p = self.proc.lock().await;
        if !(self.alive(&mut p) && self.gpu_oom(&p)) {
            return false;
        }
        self.kill_locked(&mut p).await;
        self.step_down_locked(&mut p);
        true
    }

    pub async fn stop(&self) -> bool {
        let mut p = self.proc.lock().await;
        let was = self.alive(&mut p);
        self.kill_locked(&mut p).await;
        was
    }

    /// 5초마다 자식이 죽었는지 본다 (/health 의 coder_loaded 를 정확하게)
    pub fn spawn_monitor(self: &Arc<Self>) {
        let me = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(5)).await;
                if let Ok(mut p) = me.proc.try_lock() {
                    if p.child.is_some() && !me.alive(&mut p) {
                        tracing::warn!("llama-server 가 스스로 종료됨 — 다음 요청 때 다시 띄움");
                        p.child = None;
                    }
                }
            }
        });
    }

    /// 띄운 뒤 점검: ① 요청한 모델·컨텍스트로 떴나 ② 채팅 템플릿이 있나 ③ 추론 강도를 템플릿이 받고 프롬프트에 들어가나
    async fn verify(&self, p: &Proc) -> Value {
        let mut issues: Vec<String> = Vec::new();
        let props: Value = match self.http.get(format!("{}/props", self.cfg.ls_url())).timeout(Duration::from_secs(10)).send().await {
            Ok(r) => r.json().await.unwrap_or(Value::Null),
            Err(e) => {
                issues.push(format!("/props 조회 실패: {e}"));
                Value::Null
            }
        };
        let served = props["model_path"].as_str().unwrap_or("").to_string();
        let real_ctx = props["default_generation_settings"]["n_ctx"].as_u64().unwrap_or(0) as u32;
        let levels: Vec<String> = props["chat_template_caps"]["reasoning_effort_levels"]
            .as_array()
            .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
            .unwrap_or_default();
        let has_template = props["chat_template"].as_str().is_some_and(|s| !s.is_empty());
        let canon = |s: &str| std::fs::canonicalize(s).unwrap_or_else(|_| PathBuf::from(s));
        if !served.is_empty() && canon(&served) != canon(&self.cfg.model_path) {
            issues.push(format!("실제 모델이 다름: {served}"));
        }
        if real_ctx != 0 && real_ctx != p.ctx {
            issues.push(format!("실제 컨텍스트 {real_ctx} ≠ 요청 {}", p.ctx));
        }
        if p.ctx != self.cfg.ctx || p.kv != self.cfg.kv_type {
            issues.push(format!(
                "GPU 메모리 부족으로 낮춰 띄움 (설정 ctx {}·KV {} → ctx {}·KV {})",
                self.cfg.ctx, self.cfg.kv_type, p.ctx, p.kv
            ));
        }
        if !has_template {
            issues.push("공식 채팅 템플릿 없음".into());
        }
        let mut reasoning = self.reasoning();
        if !levels.is_empty() && !levels.contains(&reasoning) {
            issues.push(format!("추론 강도 '{reasoning}' 는 이 템플릿이 받지 않음 ({}) → high 로 대체", levels.join("/")));
            reasoning = if levels.iter().any(|l| l == "high") { "high".into() } else { levels.last().unwrap().clone() };
            self.live.lock().unwrap().reasoning = reasoning.clone();
        }
        match self.template(&[json!({"role": "user", "content": "ping"})], true).await {
            Ok(probe) => {
                if probe.contains("Reasoning effort") && !probe.contains(&format!("Reasoning effort is set to {reasoning}")) {
                    issues.push("추론 강도가 프롬프트에 들어가지 않음".into());
                }
            }
            Err(e) => issues.push(format!("템플릿 렌더링 실패: {e}")),
        }
        let out = json!({
            "requested_model": self.cfg.model_path, "requested_ctx": self.cfg.ctx, "ctx": p.ctx, "kv": p.kv,
            "served_model": served, "served_ctx": real_ctx, "build": props["build_info"].as_str().unwrap_or(""),
            "chat_template": has_template, "effort_levels": levels,
            "reasoning_effort": reasoning, "ok": issues.is_empty(), "issues": issues,
        });
        let mark = if issues.is_empty() { "✓".to_string() } else { format!("⚠ {}", issues.join(" · ")) };
        tracing::info!("점검 {mark} (ctx {} · KV {} · 추론 강도 {} · {})", real_ctx, p.kv, out["reasoning_effort"], out["build"]);
        self.live.lock().unwrap().verify = Some(out.clone());
        out
    }

    /// '</think>' 의 토큰 번호 (한 토큰일 때만 · 띄운 뒤 한 번 조회해 둔다)
    pub async fn think_end_token(&self) -> Option<u64> {
        if let Some(id) = self.live.lock().unwrap().think_end {
            return Some(id);
        }
        let r = self
            .http
            .post(format!("{}/tokenize", self.cfg.ls_url()))
            .timeout(Duration::from_secs(10))
            .json(&json!({"content": "</think>", "parse_special": true}))
            .send()
            .await
            .ok()?;
        let v: Value = r.json().await.ok()?;
        let toks = v["tokens"].as_array()?;
        let id = (toks.len() == 1).then(|| toks[0].as_u64()).flatten()?;
        self.live.lock().unwrap().think_end = Some(id);
        Some(id)
    }

    /// 채팅 템플릿으로 프롬프트를 만든다 (llama-server /apply-template).
    /// official: 공식 템플릿 그대로 · cached: 앞부분을 늘 생각 켬으로 고정 (생각을 오가도 캐시가 안 깨짐)
    pub async fn template(&self, messages: &[Value], think: bool) -> Result<String, String> {
        let reasoning = self.reasoning();
        let kw = if self.cfg.template_mode == "official" {
            json!({"enable_thinking": think, "reasoning_effort": if think { reasoning.as_str() } else { "off" }})
        } else {
            json!({"enable_thinking": true, "reasoning_effort": reasoning})
        };
        let r = self
            .http
            .post(format!("{}/apply-template", self.cfg.ls_url()))
            .timeout(Duration::from_secs(60))
            .json(&json!({"messages": messages, "chat_template_kwargs": kw}))
            .send()
            .await
            .map_err(|e| format!("llama-server 연결 실패: {e}"))?;
        let status = r.status().as_u16();
        if status >= 400 {
            let t = r.text().await.unwrap_or_default();
            return Err(format!("llama-server 템플릿 오류 {status}: {}", truncate(&t, 300)));
        }
        let v: Value = r.json().await.map_err(|e| e.to_string())?;
        v["prompt"].as_str().map(String::from).ok_or_else(|| "템플릿 응답에 prompt 가 없음".into())
    }

    /// /health 의 model 정보 (모델 파일이 없으면 None → 503)
    pub fn model_info(&self) -> Option<Value> {
        let path = &self.cfg.model_path;
        if !Path::new(path).is_file() {
            return None;
        }
        // 분할 파일이면 같은 폴더의 -0000N-of-0000M 모두를 합친다
        let name = Path::new(path).file_name()?.to_string_lossy().into_owned();
        let size: u64 = match Regex::new(r"-0000\d-of-(0000\d)").unwrap().captures(&name) {
            Some(cap) => {
                let whole = cap.get(0).unwrap();
                let (pre, post) = (&name[..whole.start()], &name[whole.end()..]);
                let total = format!("-of-{}", &cap[1]);
                let dir = Path::new(path).parent()?;
                glob_dir(dir, |n| n.starts_with(pre) && n.ends_with(post) && n.contains(&total))
                    .iter()
                    .filter_map(|p| std::fs::metadata(p).ok())
                    .map(|m| m.len())
                    .sum()
            }
            None => std::fs::metadata(path).map(|m| m.len()).unwrap_or(0),
        };
        let q = Regex::new(r"((?:UD-)?I?Q\d\w*?|BF16|F16)(?:-0000\d-of-0000\d)?\.gguf$")
            .unwrap()
            .captures(path)
            .map(|c| c[1].to_string())
            .unwrap_or_default();
        let engram = self.engram_path();
        let live = self.live.lock().unwrap().clone();
        let mut info = json!({
            "model_path": path, "model_name": self.model_name(), "n_ctx": live.ctx, "n_params": 0, "size_bytes": size,
            "backend": "llamaserver", "family": if path.contains("Qwen4") { "qwen4" } else { "" },
            "quantization": q, "vision": !self.mmproj_path().is_empty(),
            "engram": Path::new(&engram).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "bundled (IQ4_NL)".into()),
        });
        if let Some(v) = live.verify {
            info["verify"] = v;
        }
        Some(info)
    }

    pub fn log_tail(&self, n: usize) -> String {
        let text = std::fs::read(&self.cfg.log_path).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
        let start = text.len().saturating_sub(n);
        let start = (start..text.len()).find(|i| text.is_char_boundary(*i)).unwrap_or(text.len());
        text[start..].to_string()
    }
}

enum LaunchError {
    Oom,
    Other(String),
}

pub fn truncate(s: &str, n: usize) -> &str {
    match s.char_indices().nth(n) {
        Some((i, _)) => &s[..i],
        None => s,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(model: &str) -> Config {
        let mut c = Config::from_env();
        c.model_path = model.into();
        c.ctx = 131072;
        c.kv_type = "q8_0".into();
        c.mmproj = String::new();
        c.extra_args = vec![];
        c.ubatch = "512".into();
        c.mtp = true;
        c.draft_max = "2".into();
        c
    }

    #[tokio::test]
    async fn held_engine_is_not_started_by_requests() {
        let s = Supervisor::new(cfg("/nope/missing.gguf"));
        s.set_hold(Some("꺼 둠"));
        assert_eq!(s.ensure(Duration::from_secs(1)).await.unwrap_err(), "꺼 둠");
        s.set_hold(None);
        assert!(s.ensure(Duration::from_secs(1)).await.unwrap_err().contains("모델 파일이 없습니다"));
    }

    #[test]
    fn step_down_order() {
        let (mut ctx, mut kv) = (131072u32, "f16".to_string());
        assert!(Supervisor::step_down(&mut ctx, &mut kv));
        assert_eq!((ctx, kv.as_str()), (131072, "q8_0"));
        assert!(Supervisor::step_down(&mut ctx, &mut kv));
        assert_eq!(ctx, 65536);
        let (mut ctx, mut kv) = (20000u32, "q8_0".to_string());
        assert!(Supervisor::step_down(&mut ctx, &mut kv));
        assert_eq!(ctx, MIN_CTX);
        assert!(!Supervisor::step_down(&mut ctx, &mut kv));
    }

    #[test]
    fn qwen4_split_model_layout() {
        // 실제 레이아웃: <dir>/UD-Q4_K_XL/*-00001-of-00002.gguf · <dir>/mmproj-F16.gguf · <dir>/engram/*engram-Q8_0.gguf_file
        let root = std::env::temp_dir().join(format!("yang-sup-{}", std::process::id()));
        let q = root.join("UD-Q4_K_XL");
        std::fs::create_dir_all(q.join("..").join("engram")).unwrap();
        std::fs::create_dir_all(&q).unwrap();
        let m1 = q.join("Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf");
        std::fs::write(&m1, vec![0u8; 10]).unwrap();
        std::fs::write(q.join("Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf"), vec![0u8; 5]).unwrap();
        std::fs::write(root.join("mmproj-F16.gguf"), b"x").unwrap();
        std::fs::write(root.join("engram/Qwen4-35B-A3B-engram-Q8_0.gguf_file"), b"x").unwrap();
        let s = Supervisor::new(cfg(m1.to_str().unwrap()));

        assert_eq!(s.model_name(), "Qwen4-35B-A3B-UD-Q4_K_XL");
        let a = s.args(131072, "q8_0").join(" ");
        assert!(a.contains("-c 131072 -np 1"));
        assert!(a.contains("-ctk q8_0 -ctv q8_0"));
        assert!(a.contains("-ub 512"));
        assert!(a.contains("-ot per_layer_token_embd=CPU --ple "));
        assert!(a.contains("engram-Q8_0.gguf_file"));
        assert!(a.contains("--spec-type draft-mtp --spec-draft-n-max 2"));
        assert!(a.contains("mmproj-F16.gguf --no-mmproj-offload"));

        let info = s.model_info().unwrap();
        assert_eq!(info["size_bytes"], 15);
        assert_eq!(info["quantization"], "UD-Q4_K_XL");
        assert_eq!(info["family"], "qwen4");
        assert_eq!(info["vision"], true);
        assert_eq!(info["engram"], "Qwen4-35B-A3B-engram-Q8_0.gguf_file");
        assert_eq!(info["n_ctx"], 131072);

        let missing = Supervisor::new(cfg(root.join("nope.gguf").to_str().unwrap()));
        assert!(missing.model_info().is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn truncate_is_char_safe() {
        assert_eq!(truncate("가나다라", 2), "가나");
        assert_eq!(truncate("ab", 5), "ab");
    }
}
