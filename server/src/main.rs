#![recursion_limit = "256"]
//! yang-server: Yang Coding 서버 (docs/REFACTOR-PLAN.md 3-1).
//!
//!   :8010  관리 API — 원격 보안 검사 + /api/* + 관리 페이지(frontend/dist) + MCP(/mcp)
//!   :18091 엔진 호환 API — /health · /generate · /vision · /sleep (예전 브리지와 같은 형식)
//!
//! llama-server 는 자식 프로세스로 띄우고 지킨다 (engine/supervisor.rs).
mod api;
mod arch;
mod anim2d;
mod ask;
mod auth;
mod config;
mod context;
mod engine;
mod index;
mod mcp;
mod profile;
mod remote;
mod rules;
mod studio;
mod util;
mod vision;
mod worklog;

use std::sync::Arc;
use std::time::Duration;

use axum::extract::{DefaultBodyLimit, Request, State};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use clap::Parser;
use serde_json::json;
use tower_http::cors::CorsLayer;
use tower_http::decompression::RequestDecompressionLayer;
use tower_http::limit::RequestBodyLimitLayer;

use auth::{Auth, Decision};
use config::Config;
use engine::supervisor::Supervisor;
use engine::Engine;

/// 원격 PC 가 보내는 대화 기록·색인 업로드 (gzip 을 푼 뒤 크기)
const BODY_LIMIT: usize = 256 * 1024 * 1024;

#[derive(Clone)]
pub struct AppState {
    pub cfg: Arc<Config>,
    pub engine: Arc<Engine>,
    pub auth: Arc<Auth>,
    pub rules: Arc<rules::RuleStore>,
    pub index: Arc<index::Indexes>,
    pub projects: Arc<remote::projects::Projects>,
    pub tasks: Arc<remote::tasks::TaskQueue>,
    pub tokens: Arc<remote::access::Tokens>,
    pub studio: Arc<studio::Studio>,
    pub anim: Arc<anim2d::Anim>,
}

impl AppState {
    pub fn new(cfg: Config, engine: Arc<Engine>) -> Self {
        let d = cfg.state_dir.clone();
        let studio = studio::Studio::new(engine.clone(), &d);
        AppState {
            anim: anim2d::Anim::new(studio.clone(), &d),
            studio,
            engine,
            auth: Arc::new(Auth::new(&d)),
            rules: Arc::new(rules::RuleStore::new(&d)),
            index: index::Indexes::new(&d),
            projects: remote::projects::Projects::new(&d),
            tasks: remote::tasks::TaskQueue::new(&d),
            tokens: Arc::new(remote::access::Tokens::new(&d)),
            cfg: Arc::new(cfg),
        }
    }
}

#[derive(Parser)]
#[command(name = "yang-server", about = "Yang Coding server")]
struct Args {
    /// 관리 API 포트 (기본 API_PORT 또는 8010)
    #[arg(long)]
    api_port: Option<u16>,
    /// 엔진 호환 API 포트 (기본 ENGINE_PORT 또는 18091)
    #[arg(long)]
    engine_port: Option<u16>,
    /// llama-server 를 미리 띄우지 않는다 (첫 요청 때 띄움)
    #[arg(long)]
    no_autostart: bool,
    #[command(subcommand)]
    cmd: Option<Cmd>,
}

#[derive(clap::Subcommand)]
enum Cmd {
    /// Qdrant 백업(JSONL)의 청크로 n-gram 색인을 만든다 (서버 없이)
    ImportExport {
        jsonl: std::path::PathBuf,
        /// 이 프로젝트만
        #[arg(long)]
        project: Option<String>,
    },
    /// 색인 검색 (모델 호출 없음 · 디버그용)
    Search {
        project: String,
        query: String,
        #[arg(long, default_value_t = 6)]
        top: usize,
    },
    /// MCP 서버 (stdio) — Claude Desktop 등 같은 맥의 도구용
    Mcp,
}

fn import_export(cfg: &Config, file: &std::path::Path, only: Option<&str>) -> Result<(), String> {
    use std::collections::BTreeMap;
    use std::io::BufRead;
    let f = std::fs::File::open(file).map_err(|e| format!("{}: {e}", file.display()))?;
    let mut by: BTreeMap<String, Vec<(String, i64, String, String)>> = BTreeMap::new();
    let mut methods: BTreeMap<String, String> = BTreeMap::new();
    for line in std::io::BufReader::new(f).lines() {
        let line = line.map_err(|e| e.to_string())?;
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
        let project = v["project"].as_str().unwrap_or("").to_string();
        if project.is_empty() || only.is_some_and(|o| o != project) {
            continue;
        }
        let kind = v["kind"].as_str().unwrap_or("").to_string();
        let content = v["content"].as_str().unwrap_or("").to_string();
        if kind == "methods" {
            methods.insert(project, content);
            continue;
        }
        let src = v["source"].as_str().unwrap_or("").to_string();
        by.entry(project).or_default().push((src, v["chunk"].as_i64().unwrap_or(0), kind, content));
    }
    let indexes = index::Indexes::new(&cfg.state_dir);
    for (project, mut chunks) in by {
        chunks.sort_by(|a, b| (&a.0, a.1).cmp(&(&b.0, b.1)));
        let t0 = std::time::Instant::now();
        indexes.remove(&project);
        let ix = indexes.get(&project)?;
        let mut ix = ix.lock().unwrap();
        let n = ix.import_chunks(&project, &chunks).map_err(|e| e.to_string())?;
        if let Some(m) = methods.get(&project) {
            ix.set_methods(m);
        }
        println!("{project}: {n} 청크 · {:.1}s", t0.elapsed().as_secs_f64());
    }
    Ok(())
}

/// 원격 요청: 토큰 또는 허용된 Tailscale 계정 + 허용 목록 (security.py 와 같은 규칙)
async fn guard(State(s): State<AppState>, req: Request, next: Next) -> Response {
    let (method, path) = (req.method().as_str().to_string(), req.uri().path().to_string());
    let headers = req.headers().clone();
    match s.auth.decide(&headers, &method, &path) {
        Decision::Local => next.run(req).await,
        Decision::Reject(code, msg) => {
            s.auth.audit(&headers, &method, &path, code);
            (axum::http::StatusCode::from_u16(code).unwrap(), Json(json!({"detail": msg}))).into_response()
        }
        Decision::Remote => {
            let resp = next.run(req).await;
            s.auth.audit(&headers, &method, &path, resp.status().as_u16());
            resp
        }
    }
}

/// /api/* 에 없는 경로는 404 JSON, 나머지는 관리 페이지 (빌드된 frontend/dist)
async fn fallback(State(s): State<AppState>, req: Request) -> Response {
    let path = req.uri().path().to_string();
    if path.starts_with("/api/") || path == "/api" {
        return (axum::http::StatusCode::NOT_FOUND, Json(json!({"detail": "Not Found"}))).into_response();
    }
    let dist = s.cfg.root.join("frontend/dist");
    let svc = tower_http::services::ServeDir::new(&dist).append_index_html_on_directories(true);
    match tower::ServiceExt::oneshot(svc, req).await {
        Ok(r) => r.map(axum::body::Body::new),
        Err(e) => (axum::http::StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

pub fn app(state: AppState) -> Router {
    api::router()
        .merge(rules::router())
        .merge(worklog::router())
        .merge(arch::router())
        .merge(context::router())
        .merge(ask::router())
        .merge(vision::router())
        .merge(remote::router())
        .merge(mcp::router())
        .merge(studio::router())
        .merge(anim2d::router())
        .fallback(fallback)
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .layer(RequestBodyLimitLayer::new(BODY_LIMIT))
        .layer(RequestDecompressionLayer::new())
        .layer(middleware::from_fn_with_state(state.clone(), guard))
        .layer(CorsLayer::very_permissive())
        .with_state(state)
}

async fn shutdown_signal() {
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = signal(SignalKind::terminate()).expect("SIGTERM");
    tokio::select! {
        _ = term.recv() => {},
        _ = tokio::signal::ctrl_c() => {},
    }
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .with_target(false)
        .with_ansi(std::io::IsTerminal::is_terminal(&std::io::stdout())) // launchd 로그 파일에는 색 코드를 넣지 않는다
        .init();
    let args = Args::parse();
    let mut cfg = Config::from_env();
    if let Some(p) = args.api_port {
        cfg.api_port = p;
    }
    if let Some(p) = args.engine_port {
        cfg.engine_port = p;
    }
    if args.no_autostart {
        cfg.autostart = false;
    }
    let _ = std::fs::create_dir_all(&cfg.state_dir);
    match args.cmd {
        Some(Cmd::ImportExport { jsonl, project }) => {
            if let Err(e) = import_export(&cfg, &jsonl, project.as_deref()) {
                eprintln!("가져오기 실패: {e}");
                std::process::exit(1);
            }
            return;
        }
        Some(Cmd::Search { project, query, top }) => {
            let ix = index::Indexes::new(&cfg.state_dir);
            for h in ix.search(&project, &query, top) {
                println!("{:.3}  {}", h["score"].as_f64().unwrap_or(0.0), h["source"].as_str().unwrap_or(""));
            }
            return;
        }
        Some(Cmd::Mcp) => {
            mcp::stdio(cfg).await;
            return;
        }
        None => {}
    }
    tracing::info!("yang-server · 모델 {} · ctx {} · 상태 {}", cfg.model_path, cfg.ctx, cfg.state_dir.display());

    let sup = Supervisor::new(cfg.clone());
    sup.spawn_monitor();
    let engine = Engine::new(sup.clone());
    let state = AppState::new(cfg.clone(), engine.clone());
    if cfg.autostart {
        let studio = state.studio.clone();
        tokio::spawn(async move { studio.resume().await }); // 마지막에 쓰던 모드로
    }
    remote::projects::resume_interrupted(&state);
    studio::resume_queue(&state); // 끝나지 않았던 3D · 2D 작업을 순서대로 다시 세운다
    let studio = state.studio.clone();
    let api = app(state);
    let compat = engine::compat::router(engine.clone()).layer(DefaultBodyLimit::max(BODY_LIMIT));

    let api_l = tokio::net::TcpListener::bind(("127.0.0.1", cfg.api_port)).await.unwrap_or_else(|e| {
        tracing::error!("127.0.0.1:{} 에 바인드할 수 없음: {e}", cfg.api_port);
        std::process::exit(1)
    });
    let eng_l = tokio::net::TcpListener::bind(("127.0.0.1", cfg.engine_port)).await.unwrap_or_else(|e| {
        tracing::error!("127.0.0.1:{} 에 바인드할 수 없음: {e}", cfg.engine_port);
        std::process::exit(1)
    });
    tracing::info!("[engine] listening on http://127.0.0.1:{}", cfg.engine_port);
    tracing::info!("[api] listening on http://127.0.0.1:{}", cfg.api_port);

    let (tx, _) = tokio::sync::broadcast::channel::<()>(1);
    let (mut r1, mut r2) = (tx.subscribe(), tx.subscribe());
    let a = tokio::spawn(async move {
        axum::serve(api_l, api).with_graceful_shutdown(async move { let _ = r1.recv().await; }).await
    });
    let b = tokio::spawn(async move {
        axum::serve(eng_l, compat).with_graceful_shutdown(async move { let _ = r2.recv().await; }).await
    });
    shutdown_signal().await;
    tracing::info!("종료: llama-server 를 내린다");
    let _ = tx.send(());
    sup.stop().await;
    studio.stop_studio().await;
    // 스트리밍 중인 연결은 기다리지 않는다
    let _ = tokio::time::timeout(Duration::from_secs(3), async { let _ = tokio::join!(a, b); }).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request as HttpRequest, StatusCode};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    fn state(dir: &std::path::Path) -> AppState {
        let mut cfg = Config::from_env();
        cfg.state_dir = dir.to_path_buf();
        cfg.model_path = dir.join("missing.gguf").to_string_lossy().into_owned();
        cfg.ls_port = 9;
        cfg.autostart = false;
        let sup = Supervisor::new(cfg.clone());
        AppState::new(cfg, Engine::new(sup))
    }

    async fn call(app: &Router, method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> (StatusCode, String) {
        let mut b = HttpRequest::builder().method(method).uri(path);
        for (k, v) in headers {
            b = b.header(*k, *v);
        }
        let r = app.clone().oneshot(b.body(Body::from(body.to_string())).unwrap()).await.unwrap();
        let st = r.status();
        let bytes = r.into_body().collect().await.unwrap().to_bytes();
        (st, String::from_utf8_lossy(&bytes).into_owned())
    }

    /// 서버를 다시 켜도 끝나지 않았던 작업이 대기 상태로 돌아온다 (3D · 2D 를 처음 줄 선 순서대로)
    #[tokio::test]
    async fn unfinished_jobs_come_back_queued() {
        let dir = std::env::temp_dir().join(format!("yang-pending-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("model3d")).unwrap();
        std::fs::create_dir_all(dir.join("anim2d")).unwrap();
        let three = |id: &str, asked: f64| serde_json::json!({
            "job": {"id": id, "title": "t", "kind": "prop", "steps": ["model", "finished"], "status": "running", "started": 5.0, "files": {}},
            "req": {"prompt": "a crate", "kind": "prop", "moves": ["walk"], "target": "mobile"}, "made": {}, "asked": asked});
        std::fs::write(dir.join("model3d/pending.json"), serde_json::json!([three(&"a".repeat(32), 1.0), three(&"c".repeat(32), 3.0)]).to_string()).unwrap();
        let two = serde_json::json!([{"job": {"id": "b".repeat(32), "kind": "cutscene", "title": "c", "status": "queued", "settings": {"frames": 49}, "started": 2.0}, "picture": null, "asked": 2.0}]);
        std::fs::write(dir.join("anim2d/pending.json"), two.to_string()).unwrap();
        let st = state(&dir);
        let mut all = st.studio.restore_pending();
        all.extend(st.anim.restore_pending());
        all.sort_by(|a, b| a.0.total_cmp(&b.0));
        assert_eq!(all.iter().map(|x| &x.1[..1]).collect::<String>(), "abc");
        let j = st.studio.job(&"a".repeat(32)).unwrap();
        assert_eq!((j["status"].as_str(), j["kind"].as_str()), (Some("queued"), Some("prop")));
        assert_eq!(st.anim.job(&"b".repeat(32)).unwrap()["status"], "queued");
        assert!(st.studio.restore_pending().is_empty()); // 두 번 되살리지 않는다
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 3D · 2D 작업 줄: 들어온 순서대로 하나씩, 기다리다 취소하면 빠진다
    #[tokio::test]
    async fn jobs_wait_in_one_queue() {
        let dir = std::env::temp_dir().join(format!("yang-queue-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let st = crate::studio::Studio::on_port(state(&dir).engine.clone(), &dir, 1);
        for id in ["a", "b", "c"] {
            st.enqueue(id);
        }
        assert_eq!((st.place("a"), st.place("c"), st.waiting()), (Some(1), Some(3), 3));
        let first = st.wait_turn("a", || false).await.unwrap();
        // b 는 a 가 끝날 때까지, c 는 b 가 끝날 때까지 기다린다
        let (s2, s3) = (st.clone(), st.clone());
        let b = tokio::spawn(async move { s2.wait_turn("b", || false).await.map(|_t| ()) });
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = stop.clone();
        let c = tokio::spawn(async move { s3.wait_turn("c", move || flag.load(std::sync::atomic::Ordering::SeqCst)).await.map(|_t| ()) });
        tokio::time::sleep(std::time::Duration::from_millis(900)).await;
        assert!(!b.is_finished() && !c.is_finished());
        assert_eq!(st.queue_status()["running"], "a");
        stop.store(true, std::sync::atomic::Ordering::SeqCst); // c 를 줄에서 뺀다
        assert_eq!(c.await.unwrap().unwrap_err(), "cancelled");
        assert_eq!(st.place("c"), None);
        drop(first);
        b.await.unwrap().unwrap();
        assert_eq!((st.waiting(), st.queue_status()["running"].clone()), (0, serde_json::Value::Null));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn guard_proxy_and_llm_stream() {
        let dir = std::env::temp_dir().join(format!("yang-main-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("remote_token"), "la_tok").unwrap();
        let mut st = state(&dir);
        st.studio = crate::studio::Studio::on_port(st.engine.clone(), &dir, 1); // 실제로 떠 있는 3D 스튜디오(8777)를 건드리지 않게
        st.anim = crate::anim2d::Anim::new(st.studio.clone(), &dir);
        let app = app(st);
        let cf = [("cf-connecting-ip", "203.0.113.7"), ("cf-ray", "x")];
        let tok = [cf[0], cf[1], ("authorization", "Bearer la_tok")];

        if std::env::var("AGENT_API_TOKEN").is_err() {
            assert_eq!(call(&app, "GET", "/api/health", &cf, "").await.0, StatusCode::UNAUTHORIZED);
            let (st, body) = call(&app, "GET", "/api/health", &tok, "").await;
            assert_eq!(st, StatusCode::OK);
            assert!(body.contains("\"online\":false"));
            assert_eq!(call(&app, "POST", "/api/engine/start", &tok, "{}").await.0, StatusCode::FORBIDDEN);
            let log = std::fs::read_to_string(dir.join("remote_access.log")).unwrap();
            let codes: Vec<u64> = log.lines().map(|l| serde_json::from_str::<serde_json::Value>(l).unwrap()["status"].as_u64().unwrap()).collect();
            assert_eq!(codes, vec![401, 200, 403]);
        }

        // 로컬: 없는 API 는 404 JSON, 규칙 목록은 Rust 가 처리
        let (st, body) = call(&app, "GET", "/api/nope", &[], "").await;
        assert_eq!(st, StatusCode::NOT_FOUND);
        assert!(body.contains("Not Found"));
        let (st, body) = call(&app, "GET", "/api/rules", &[], "").await;
        assert_eq!(st, StatusCode::OK);
        assert!(body.contains("\"items\":[]"));

        // 처음에는 모두 꺼져 있다: 요청이 와도 Qwen4 를 켜지 않고, 안내가 마지막 줄(done)로 온다
        let (st, body) = call(&app, "POST", "/api/llm/generate", &[], r#"{"messages":[{"role":"user","content":"hi"}]}"#).await;
        assert_eq!(st, StatusCode::OK);
        let lines: Vec<serde_json::Value> = body.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert_eq!(lines[0], json!({"ping": 1}));
        let last = lines.last().unwrap();
        assert_eq!(last["done"], true);
        assert!(last["error"].as_str().unwrap().contains("직접 꺼 두었습니다"), "{last}");

        // 직접 끄면 요청이 와도 켜지지 않고, 그 상태가 파일에 남는다. 원격 토큰으로는 전환할 수 없다
        let (st, body) = call(&app, "POST", "/api/mode", &[], r#"{"mode":"off"}"#).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert!(body.contains("\"mode\":\"off\""));
        let (_, body) = call(&app, "POST", "/api/llm/generate", &[], r#"{"messages":[{"role":"user","content":"hi"}]}"#).await;
        assert!(body.contains("직접 꺼 두었습니다"), "{body}");
        assert!(std::fs::read_to_string(dir.join("workload.json")).unwrap().contains("\"off\""));
        if std::env::var("AGENT_API_TOKEN").is_err() {
            assert_eq!(call(&app, "POST", "/api/mode", &tok, r#"{"mode":"off"}"#).await.0, StatusCode::FORBIDDEN);
        }
        assert_eq!(call(&app, "POST", "/api/model3d/images", &[], "not an image").await.0, StatusCode::UNPROCESSABLE_ENTITY);
        // MCP: 원격에서는 이 맥의 파일 경로를 읽지 않는다
        let req = r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"model3d_create","arguments":{"image_path":"/etc/hosts"}}}"#;
        let (_, body) = call(&app, "POST", "/mcp", &[("x-forwarded-for", "100.64.0.9"), ("authorization", "Bearer la_tok")], req).await;
        if std::env::var("AGENT_API_TOKEN").is_err() {
            assert!(body.contains("only works on the server Mac"), "{body}");
        }
        assert_ne!(call(&app, "POST", "/api/mode", &[], r#"{"mode":"coding"}"#).await.0, StatusCode::OK); // 모델 파일이 없음

        // gzip 본문도 푼다
        use std::io::Write;
        let mut gz = flate2_like_gzip(br#"{"messages":[{"role":"user","content":"hi"}],"stream":false}"#);
        let req = HttpRequest::builder()
            .method("POST")
            .uri("/api/llm/generate")
            .header("content-encoding", "gzip")
            .body(Body::from(std::mem::take(&mut gz)))
            .unwrap();
        let r = app.clone().oneshot(req).await.unwrap();
        assert_eq!(r.status(), StatusCode::SERVICE_UNAVAILABLE); // 본문은 읽었고 엔진(모델 없음)에서 실패
        let _ = std::io::sink().write(b"");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 압축하지 않은 deflate 블록으로 만든 gzip (테스트용 · 외부 크레이트 없이)
    fn flate2_like_gzip(data: &[u8]) -> Vec<u8> {
        let mut out = vec![0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff];
        out.push(1); // BFINAL=1, BTYPE=00 (stored)
        let len = data.len() as u16;
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(&(!len).to_le_bytes());
        out.extend_from_slice(data);
        out.extend_from_slice(&crc32(data).to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out
    }

    fn crc32(data: &[u8]) -> u32 {
        let mut c = 0xffff_ffffu32;
        for b in data {
            c ^= *b as u32;
            for _ in 0..8 {
                c = if c & 1 != 0 { (c >> 1) ^ 0xedb8_8320 } else { c >> 1 };
            }
        }
        !c
    }
}
