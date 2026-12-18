//! 관리 API (:8010) 중 Rust 로 옮긴 것: /api/health · /api/models · /api/engine/* · /api/llm/generate.
//! 나머지 /api/* 와 관리 페이지는 proxy.rs 가 아직 Python 백엔드로 넘긴다 (Phase 4 에서 옮김).
use std::convert::Infallible;
use std::path::Path;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::engine::compat::{health_body, log_result, ndjson, ndjson_response, spawn_generate};
use crate::engine::{Ev, GenReq, Sink};
use crate::studio::Mode;
use crate::AppState;

/// 토큰을 이만큼 모아 한 줄로 보낸다: 원격(Tailscale) 패킷 수가 1/5~1/10 로 준다
const COALESCE: Duration = Duration::from_millis(40);

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/models", get(models))
        .route("/api/engine/status", get(engine_status))
        .route("/api/engine/start", post(engine_start))
        .route("/api/engine/stop", post(engine_stop))
        .route("/api/llm/generate", post(llm_generate))
}

fn detail(code: StatusCode, msg: impl Into<String>) -> Response {
    (code, Json(json!({"detail": msg.into()}))).into_response()
}

async fn health(State(s): State<AppState>) -> Json<Value> {
    let h = health_body(&s.engine).ok();
    let info = h.as_ref().map(|h| h["model"].clone());
    // 모델 파일이 있어도 llama-server 가 내려가 있으면 오프라인 (첫 요청 때 다시 뜬다)
    let online = h.is_some() && s.engine.sup.is_running();
    Json(json!({
        "status": "ok", "service": "yang-coding", "server": "rust",
        "engine": {"url": s.cfg.engine_url(), "online": online, "info": info},
        "model": info.as_ref().and_then(|i| i["model_name"].as_str().map(String::from)).filter(|_| online)
            .unwrap_or_else(|| "(engine offline)".into()),
    }))
}

async fn models(State(s): State<AppState>) -> Json<Value> {
    let sup = &s.engine.sup;
    let path = Path::new(&sup.cfg.model_path);
    let info = sup.model_info();
    let size = info.as_ref().and_then(|i| i["size_bytes"].as_u64()).unwrap_or(0);
    let dir = path.parent().and_then(Path::parent).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    // 모델은 하나 (Qwen4 GGUF · 계획서 4장) — 다운로드 카탈로그는 없앴다
    Json(json!({
        "success": true,
        "catalog": [{
            "key": sup.model_name().to_lowercase(), "label": sup.model_name(), "repo": "", "file": path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
            "size_gb": (size as f64 / 1e8).round() / 10.0, "ctx": sup.cfg.ctx, "note": "llama-server · 하나뿐인 모델",
            "path": sup.cfg.model_path, "downloaded": info.is_some(), "downloading": false,
            "progress": if info.is_some() { 1.0 } else { 0.0 }, "error": "",
        }],
        "local_files": if info.is_some() { vec![sup.cfg.model_path.clone()] } else { vec![] },
        "models_dir": dir,
    }))
}

async fn engine_status(State(s): State<AppState>) -> Json<Value> {
    let sup = &s.engine.sup;
    let h = health_body(&s.engine).ok();
    let online = h.is_some() && sup.is_running();
    Json(json!({
        "success": true, "online": online, "managed": true, "mode": s.studio.mode(), "held": sup.held(),
        "server_binary": std::env::current_exe().ok(), // Claude 데스크톱 앱 등록(stdio)용
        "model": h.as_ref().map(|h| h["model"].clone()),
        "vision": h.as_ref().map(|h| h["vision"].clone()).unwrap_or(json!({"available": false, "loaded": false})),
        "url": s.cfg.engine_url(), "binary": sup.cfg.ls_bin, "binary_exists": Path::new(&sup.cfg.ls_bin).is_file(),
        "log_tail": sup.log_tail(1500),
    }))
}

async fn engine_start(State(s): State<AppState>) -> Response {
    let sup = &s.engine.sup;
    let was = sup.is_running();
    match s.studio.switch(Mode::Coding, false).await {
        Ok(()) => Json(json!({"success": true, "status": if was { "already-running" } else { "started" }, "model": sup.model_info()}))
            .into_response(),
        Err(e) => detail(StatusCode::BAD_REQUEST, e),
    }
}

/// 끈 채로 둔다: 다시 켤 때까지 코딩 요청이 와도 저절로 켜지지 않는다
async fn engine_stop(State(s): State<AppState>) -> Response {
    let was = s.engine.sup.is_running();
    if s.studio.mode() == Mode::Coding {
        if let Err(e) = s.studio.switch(Mode::Off, false).await {
            return detail(StatusCode::CONFLICT, e);
        }
    }
    Json(json!({"success": true, "status": if was { "stopped" } else { "not-running" }})).into_response()
}

/// Python LLMRequest 와 같은 기본값 (원격 PC 의 IDE 플러그인용 LLM 중계)
fn llm_request(body: &Bytes) -> Result<GenReq, Response> {
    let v: Value = serde_json::from_slice(body).map_err(|e| detail(StatusCode::UNPROCESSABLE_ENTITY, format!("잘못된 요청 JSON: {e}")))?;
    if !v["messages"].is_array() {
        return Err(detail(StatusCode::UNPROCESSABLE_ENTITY, "messages 가 필요합니다"));
    }
    let mut req: GenReq = serde_json::from_value(v).map_err(|e| detail(StatusCode::UNPROCESSABLE_ENTITY, e.to_string()))?;
    req.max_tokens = Some(req.max_tokens.unwrap_or(4096).min(8192));
    req.temperature = Some(req.temperature.unwrap_or(0.6)); // Qwen 권장 (낮은 온도는 같은 답을 되풀이하는 루프를 만든다)
    req.top_p = Some(req.top_p.unwrap_or(0.95));
    req.stream = Some(req.stream.unwrap_or(true));
    Ok(req)
}

async fn llm_generate(State(s): State<AppState>, body: Bytes) -> Response {
    let req = match llm_request(&body) {
        Ok(r) => r,
        Err(r) => return r,
    };
    if !req.stream.unwrap_or(true) {
        let plain = GenReq { messages: req.messages, max_tokens: req.max_tokens, temperature: req.temperature, stop: req.stop, ..Default::default() };
        return match s.engine.generate(&plain, &Sink::null()).await {
            Ok(res) => {
                log_result(&res);
                Json(json!({"text": res["text"], "completion_tokens": res["completion_tokens"], "tokens_per_second": res["tokens_per_second"]}))
                    .into_response()
            }
            Err(e) => detail(StatusCode::SERVICE_UNAVAILABLE, e),
        };
    }
    let gen = spawn_generate(s.engine.clone(), req);
    let (out, rx) = mpsc::channel::<Result<Bytes, Infallible>>(64);
    tokio::spawn(relay(gen, out, Duration::from_secs(s.cfg.heartbeat_secs)));
    ndjson_response(rx)
}

/// 즉시 {"ping":1} · 토큰은 40ms 씩 모아 보냄 · heartbeat 동안 아무것도 없으면 ping (Cloudflare 100초 제한 대비).
/// 클라이언트가 끊기면 gen 을 버려 생성도 멈춘다.
pub async fn relay(mut gen: mpsc::UnboundedReceiver<Ev>, out: mpsc::Sender<Result<Bytes, Infallible>>, heartbeat: Duration) {
    if out.send(Ok(ndjson(&json!({"ping": 1})))).await.is_err() {
        return;
    }
    let mut carry: Option<Ev> = None;
    loop {
        let ev = match carry.take() {
            Some(ev) => Some(ev),
            None => tokio::select! {
                r = tokio::time::timeout(heartbeat, gen.recv()) => match r {
                    Err(_) => {
                        if out.send(Ok(ndjson(&json!({"ping": 1})))).await.is_err() { return; }
                        continue;
                    }
                    Ok(ev) => ev,
                },
                _ = out.closed() => return,
            },
        };
        let Some(ev) = ev else { return };
        let line = match ev {
            Ev::Line(v) => v,
            Ev::Token(first) => {
                let mut text = first;
                let deadline = tokio::time::Instant::now() + COALESCE;
                let mut ended = false;
                loop {
                    match tokio::time::timeout_at(deadline, gen.recv()).await {
                        Err(_) => break,
                        Ok(None) => {
                            ended = true;
                            break;
                        }
                        Ok(Some(Ev::Token(t))) => text.push_str(&t),
                        Ok(Some(other)) => {
                            carry = Some(other);
                            break;
                        }
                    }
                }
                if out.send(Ok(ndjson(&json!({"token": text})))).await.is_err() || ended {
                    return;
                }
                continue;
            }
        };
        if out.send(Ok(ndjson(&line))).await.is_err() {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn collect(mut rx: mpsc::Receiver<Result<Bytes, Infallible>>) -> Vec<Value> {
        let mut v = Vec::new();
        while let Some(Ok(b)) = rx.recv().await {
            for l in String::from_utf8_lossy(&b).lines() {
                v.push(serde_json::from_str(l).unwrap());
            }
        }
        v
    }

    #[tokio::test]
    async fn relay_pings_coalesces_and_keeps_order() {
        let (tx, gen) = mpsc::unbounded_channel();
        let (out, rx) = mpsc::channel(64);
        tokio::spawn(relay(gen, out, Duration::from_millis(200)));
        tx.send(Ev::Line(json!({"status": {"phase": "prompt"}}))).unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await; // heartbeat ping
        for t in ["a", "b", "c"] {
            tx.send(Ev::Token(t.into())).unwrap();
        }
        tx.send(Ev::Line(json!({"done": true, "text": "abc"}))).unwrap();
        drop(tx);
        let lines = collect(rx).await;
        assert_eq!(lines[0], json!({"ping": 1}));
        assert_eq!(lines[1]["status"]["phase"], "prompt");
        assert_eq!(lines[2], json!({"ping": 1}));
        assert_eq!(lines[3], json!({"token": "abc"}));
        assert_eq!(lines[4]["done"], true);
        assert_eq!(lines.len(), 5);
    }

    #[test]
    fn llm_request_defaults_and_cap() {
        let r = llm_request(&Bytes::from(r#"{"messages":[{"role":"user","content":"hi"}],"max_tokens":99999}"#)).unwrap();
        assert_eq!(r.max_tokens, Some(8192));
        assert_eq!(r.temperature, Some(0.6));
        assert_eq!(r.top_p, Some(0.95));
        assert_eq!(r.stream, Some(true));
        assert!(llm_request(&Bytes::from("{}")).is_err());
    }
}
