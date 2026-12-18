//! 엔진 호환 API (:18091) — 예전 브리지와 같은 주소·형식: /health · /generate · /vision · /vision/unload · /sleep.
//! 이 맥의 IDE(로컬 모드)와 Python 백엔드(llm_client)가 그대로 쓴다.
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use tokio::sync::mpsc;

use super::{Engine, Ev, GenReq, Sink};

pub fn router(engine: Arc<Engine>) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/generate", post(generate))
        .route("/vision", post(vision))
        .route("/vision/unload", post(|| async { Json(json!({"ok": true, "unloaded": false})) })) // 같은 모델이라 내리지 않는다
        .route("/sleep", post(sleep))
        .with_state(engine)
}

pub fn health_body(engine: &Engine) -> Result<Value, Value> {
    let sup = &engine.sup;
    let Some(info) = sup.model_info() else {
        return Err(json!({"status": "error", "error": format!("모델 파일을 찾을 수 없습니다: {}", sup.cfg.model_path)}));
    };
    let loaded = sup.is_running();
    Ok(json!({
        "status": "ok", "held": sup.held(), "model": info, "coder_loaded": loaded, "backend": "llamaserver",
        "vision": {"available": info["vision"], "loaded": loaded, "idle_unload_seconds": 0,
                   "model_path": info["model_path"], "mmproj_path": sup.mmproj_path(), "n_ctx": info["n_ctx"]},
    }))
}

async fn health(State(engine): State<Arc<Engine>>) -> Response {
    match health_body(&engine) {
        Ok(v) => Json(v).into_response(),
        Err(v) => (StatusCode::SERVICE_UNAVAILABLE, Json(v)).into_response(),
    }
}

fn parse<T: serde::de::DeserializeOwned>(body: &Bytes) -> Result<T, Response> {
    let text = if body.is_empty() { b"{}".as_slice() } else { body.as_ref() };
    serde_json::from_slice(text)
        .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({"error": format!("잘못된 요청 JSON: {e}")}))).into_response())
}

pub fn log_result(res: &Value) {
    tracing::info!(
        "{} prompt ({:.1}s) · {} tok · {:.1} tok/s · 생각 {} · {}",
        res["prompt_tokens"], res["prompt_seconds"].as_f64().unwrap_or(0.0), res["completion_tokens"],
        res["tokens_per_second"].as_f64().unwrap_or(0.0), res["think_tokens"], res["finish_reason"].as_str().unwrap_or("")
    );
}

/// 생성을 백그라운드로 돌리고 이벤트 채널을 돌려준다. 마지막 줄은 {…결과, done:true} 또는 {done:true, error}.
/// 받는 쪽을 버리면(클라이언트가 끊김) 생성도 멈춘다.
pub fn spawn_generate(engine: Arc<Engine>, req: GenReq) -> mpsc::UnboundedReceiver<Ev> {
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let sink = Sink::new(tx.clone());
        let last = match engine.generate(&req, &sink).await {
            Ok(mut res) => {
                log_result(&res);
                res["done"] = json!(true);
                res
            }
            Err(e) => json!({"done": true, "error": e}),
        };
        let _ = tx.send(Ev::Line(last));
    });
    rx
}

pub fn ndjson(v: &Value) -> Bytes {
    let mut s = serde_json::to_string(v).unwrap_or_default();
    s.push('\n');
    Bytes::from(s)
}

pub fn ndjson_response(rx: mpsc::Receiver<Result<Bytes, Infallible>>) -> Response {
    Response::builder()
        .header(header::CONTENT_TYPE, "application/x-ndjson; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-cache")
        .header("x-accel-buffering", "no")
        .body(Body::from_stream(tokio_stream::wrappers::ReceiverStream::new(rx)))
        .unwrap()
}

async fn generate(State(engine): State<Arc<Engine>>, body: Bytes) -> Response {
    let req: GenReq = match parse(&body) {
        Ok(r) => r,
        Err(r) => return r,
    };
    if !req.stream.unwrap_or(false) {
        return match engine.generate(&req, &Sink::null()).await {
            Ok(res) => {
                log_result(&res);
                Json(res).into_response()
            }
            Err(e) => (StatusCode::UNPROCESSABLE_ENTITY, Json(json!({"error": e}))).into_response(),
        };
    }
    // 스트리밍: NDJSON ({"token":…} · {"status":…} … {"done":true,…}) · 15초 동안 아무것도 없으면 {"ping":1}
    let mut gen = spawn_generate(engine, req);
    let (out, rx) = mpsc::channel::<Result<Bytes, Infallible>>(64);
    tokio::spawn(async move {
        loop {
            let ev = tokio::select! {
                ev = tokio::time::timeout(Duration::from_secs(15), gen.recv()) => ev,
                _ = out.closed() => return,
            };
            let line = match ev {
                Err(_) => json!({"ping": 1}),
                Ok(None) => return,
                Ok(Some(Ev::Token(t))) => json!({"token": t}),
                Ok(Some(Ev::Line(v))) => v,
            };
            if out.send(Ok(ndjson(&line))).await.is_err() {
                return; // 클라이언트가 끊음 → gen 을 버려 생성도 멈춘다
            }
        }
    });
    ndjson_response(rx)
}

async fn vision(State(engine): State<Arc<Engine>>, body: Bytes) -> Response {
    let req: Value = match parse(&body) {
        Ok(r) => r,
        Err(r) => return r,
    };
    match engine.vision(&req).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => (StatusCode::UNPROCESSABLE_ENTITY, Json(json!({"error": e}))).into_response(),
    }
}

async fn sleep(State(engine): State<Arc<Engine>>) -> Json<Value> {
    engine.sleep().await;
    Json(json!({"ok": true, "unloaded": true}))
}
