//! 엔진: llama-server 위에서 생성(/generate)·이미지 분석(/vision)을 한다 (engine/ollama_bridge.py 를 옮긴 것).
//!
//! - 한 번에 한 요청 (메모리 · KV 캐시 재사용). 기다리는 요청에는 status {phase:"queue"}.
//! - 생각(think)은 내보내지 않고 답만 token 으로 보낸다. 생각이 예산을 넘거나 같은 문장을 되풀이하면
//!   생각 메모를 user 메시지로 주고 생각 없이 다시 답하게 한다 (replan).
pub mod compat;
pub mod repetition;
pub mod supervisor;

use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use tokio::sync::{mpsc, Mutex};

use repetition::{find_repetition, sentence_end};
use supervisor::{truncate, Supervisor};

/// 플러그인·백엔드가 보내는 /generate 요청
#[derive(Deserialize, Default, Clone, Debug)]
pub struct GenReq {
    #[serde(default)]
    pub messages: Vec<Value>,
    pub max_tokens: Option<i64>,
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
    pub top_k: Option<Value>,
    pub min_p: Option<Value>,
    pub presence_penalty: Option<Value>,
    pub repeat_penalty: Option<f64>,
    pub seed: Option<Value>,
    #[serde(default)]
    pub stop: Option<Vec<String>>,
    pub stream: Option<bool>,
    pub think: Option<bool>,
    pub think_budget: Option<i64>,
    /// MCP 요청: IDE 대화 요청이 기다리는 동안에는 엔진을 잡지 않는다 (계획서 10-2)
    #[serde(skip)]
    pub low_priority: bool,
}

/// 생성 중 내보내는 것: 답 토큰 · 진행 상태 · 마지막 결과 줄
#[derive(Debug, Clone)]
pub enum Ev {
    Token(String),
    Line(Value),
}

/// 내보낼 곳. 받는 쪽(클라이언트 연결)이 사라지면 생성도 멈춘다.
#[derive(Clone)]
pub struct Sink {
    tx: Option<mpsc::UnboundedSender<Ev>>,
}

impl Sink {
    pub fn new(tx: mpsc::UnboundedSender<Ev>) -> Self {
        Sink { tx: Some(tx) }
    }
    /// 토큰을 버리는 곳 (stream:false)
    pub fn null() -> Self {
        Sink { tx: None }
    }
    pub fn token(&self, t: &str) -> bool {
        self.tx.as_ref().is_none_or(|tx| tx.send(Ev::Token(t.to_string())).is_ok())
    }
    pub fn status(&self, v: Value) {
        if let Some(tx) = &self.tx {
            let _ = tx.send(Ev::Line(json!({ "status": v })));
        }
    }
    pub fn cancelled(&self) -> bool {
        self.tx.as_ref().is_some_and(|tx| tx.is_closed())
    }
    async fn closed(&self) {
        match &self.tx {
            Some(tx) => tx.closed().await,
            None => std::future::pending().await,
        }
    }
}

#[derive(Default, Debug, Clone)]
pub struct Stats {
    pub prompt_n: u64,
    pub prompt_ms: f64,
    pub predicted_n: u64,
    pub predicted_ms: f64,
    pub cache_n: u64,
    pub done_reason: String,
}

#[derive(PartialEq)]
enum Kind {
    Think,
    Text,
}

pub struct Engine {
    pub sup: Arc<Supervisor>,
    lock: Mutex<()>,
    /// 엔진을 기다리는 IDE(일반) 요청 수
    ide_waiting: std::sync::atomic::AtomicUsize,
}

/// 낮은 우선순위 요청의 최대 대기 (기본 10분 · MCP_QUEUE_TIMEOUT 초)
fn low_wait_limit() -> Duration {
    Duration::from_secs(std::env::var("MCP_QUEUE_TIMEOUT").ok().and_then(|v| v.parse().ok()).unwrap_or(600))
}

struct Waiting<'a>(&'a std::sync::atomic::AtomicUsize);
impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

const LAUNCH_TIMEOUT: Duration = Duration::from_secs(600);

impl Engine {
    pub fn new(sup: Arc<Supervisor>) -> Arc<Self> {
        Arc::new(Engine { sup, lock: Mutex::new(()), ide_waiting: Default::default() })
    }

    /// llama-server /completion 요청 본문 (샘플링 기본값은 브리지와 같다)
    fn sampling(req: &GenReq) -> Map<String, Value> {
        let mut b = Map::new();
        b.insert("n_predict".into(), json!(req.max_tokens.filter(|n| *n > 0).unwrap_or(2048)));
        b.insert("temperature".into(), json!(req.temperature.unwrap_or(0.2)));
        b.insert("top_p".into(), json!(req.top_p.unwrap_or(0.9)));
        b.insert("top_k".into(), req.top_k.clone().filter(|v| !v.is_null()).unwrap_or(json!(20)));
        b.insert("min_p".into(), req.min_p.clone().filter(|v| !v.is_null()).unwrap_or(json!(0.0)));
        b.insert("cache_prompt".into(), json!(true));
        if let Some(v) = req.presence_penalty.clone().filter(|v| !v.is_null()) {
            b.insert("presence_penalty".into(), v);
        }
        if let Some(v) = req.repeat_penalty {
            b.insert("repeat_penalty".into(), json!(v));
        }
        if let Some(v) = req.seed.clone().filter(|v| !v.is_null()) {
            b.insert("seed".into(), v);
        }
        // 모델이 학습된 자체 도구 호출 태그를 쓰기 시작하면 멈춘다 (우리 도구는 <<<…>>> 형식) · llama-server 는 앞의 4개만
        let mut stop = req.stop.clone().unwrap_or_default();
        stop.push("<tool_call>".into());
        stop.truncate(4);
        b.insert("stop".into(), json!(stop));
        b
    }

    /// 한 번 생성: 조각마다 on(kind, 조각)을 부르고, on 이 false 면 멈춘다 (연결을 닫아 llama-server 도 멈춤).
    /// 반환: 끝까지 받았으면 Some(통계), 중간에 멈췄으면 None
    async fn chat_once(
        &self,
        messages: &[Value],
        req: &GenReq,
        think: bool,
        sink: &Sink,
        on: &mut (dyn FnMut(Kind, &str) -> bool + Send),
        sent: &mut bool,
    ) -> Result<Option<Stats>, String> {
        self.sup.ensure(LAUNCH_TIMEOUT).await?;
        let mut prompt = self.sup.template(messages, think).await?;
        let opened = prompt.trim_end().ends_with("<think>");
        if opened && !think {
            prompt.push_str("</think>");
        }
        let mut in_think = opened && think;
        let think_end = if in_think { self.sup.think_end_token().await } else { None };
        let mut body = Self::sampling(req);
        body.insert("prompt".into(), json!(prompt));
        body.insert("stream".into(), json!(true));
        let resp = self
            .sup
            .http()
            .post(format!("{}/completion", self.sup.cfg.ls_url()))
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("llama-server 연결 실패: {e}"))?;
        let status = resp.status().as_u16();
        if status >= 400 {
            let t = resp.text().await.unwrap_or_default();
            return Err(format!("llama-server 오류 {status}: {}", truncate(&t, 300)));
        }
        let mut stream = resp.bytes_stream();
        let mut buf: Vec<u8> = Vec::new();
        let mut pend = String::new(); // 생각 중: '</think>' 가 조각 경계에 걸릴 수 있어 끝 8글자를 붙잡아 둔다
        loop {
            let chunk = tokio::select! {
                c = stream.next() => c,
                _ = sink.closed() => return Ok(None),
            };
            let Some(chunk) = chunk else { break };
            buf.extend_from_slice(&chunk.map_err(|e| format!("llama-server 스트림 오류: {e}"))?);
            while let Some(nl) = buf.iter().position(|b| *b == b'\n') {
                let line: Vec<u8> = buf.drain(..=nl).collect();
                let line = String::from_utf8_lossy(&line);
                let Some(data) = line.trim().strip_prefix("data:") else { continue };
                let Ok(ev) = serde_json::from_str::<Value>(data.trim()) else { continue };
                if let Some(err) = ev.get("error").filter(|e| !e.is_null()) {
                    return Err(err.as_str().map(String::from).unwrap_or_else(|| err.to_string()));
                }
                let piece = ev["content"].as_str().unwrap_or("");
                // 생각 끝: 특수 토큰이라 content 가 비어 있다 → 토큰 번호로 알아보고 '</think>' 문자열처럼 다룬다
                let end_tok = in_think
                    && think_end.is_some_and(|id| ev["tokens"].as_array().is_some_and(|t| t.iter().any(|x| x.as_u64() == Some(id))));
                let piece = if end_tok { format!("{piece}</think>") } else { piece.to_string() };
                let piece = piece.as_str();
                if !piece.is_empty() {
                    *sent = true;
                    if in_think {
                        pend.push_str(piece);
                        if let Some(k) = pend.find("</think>") {
                            let head = pend[..k].to_string();
                            let rest = pend[k + "</think>".len()..].trim_start_matches('\n').to_string();
                            in_think = false;
                            pend.clear();
                            if !head.is_empty() && !on(Kind::Think, &head) {
                                return Ok(None);
                            }
                            if !rest.is_empty() && !on(Kind::Text, &rest) {
                                return Ok(None);
                            }
                        } else if pend.chars().count() > 8 {
                            let cut = pend.char_indices().rev().nth(7).map(|(i, _)| i).unwrap_or(0);
                            let head = pend[..cut].to_string();
                            pend.drain(..cut);
                            if !on(Kind::Think, &head) {
                                return Ok(None);
                            }
                        }
                    } else if !on(Kind::Text, piece) {
                        return Ok(None);
                    }
                }
                if ev["stop"].as_bool() == Some(true) {
                    if in_think && !pend.is_empty() && !on(Kind::Think, &pend) {
                        return Ok(None);
                    }
                    let t = &ev["timings"];
                    return Ok(Some(Stats {
                        prompt_n: t["prompt_n"].as_u64().unwrap_or(0),
                        prompt_ms: t["prompt_ms"].as_f64().unwrap_or(0.0),
                        predicted_n: t["predicted_n"].as_u64().unwrap_or(0),
                        predicted_ms: t["predicted_ms"].as_f64().unwrap_or(0.0),
                        cache_n: t["cache_n"].as_u64().or_else(|| ev["tokens_cached"].as_u64()).unwrap_or(0),
                        done_reason: if ev["stop_type"] == "limit" { "length".into() } else { "stop".into() },
                    }));
                }
            }
        }
        if in_think && !pend.is_empty() {
            on(Kind::Think, &pend);
        }
        Ok(Some(Stats { done_reason: "stop".into(), ..Default::default() }))
    }

    /// GPU 메모리 부족으로 실패하면 낮춘 설정으로 다시 띄워 한 번 더 (아직 아무것도 내보내지 않았을 때만)
    async fn chat(
        &self,
        messages: &[Value],
        req: &GenReq,
        think: bool,
        sink: &Sink,
        on: &mut (dyn FnMut(Kind, &str) -> bool + Send),
    ) -> Result<Option<Stats>, String> {
        let mut sent = false;
        match self.chat_once(messages, req, think, sink, on, &mut sent).await {
            Ok(s) => Ok(s),
            Err(e) => {
                if !self.sup.recover_if_oom().await {
                    return Err(e);
                }
                if sent {
                    return Err("GPU 메모리 부족으로 엔진을 낮춘 설정으로 다시 띄웠습니다 — 다시 시도해 주세요".into());
                }
                let mut sent = false;
                self.chat_once(messages, req, think, sink, on, &mut sent).await
            }
        }
    }

    /// 엔진 차례 (IDE 요청): 다른 요청이 쓰는 중이면 status {phase:"queue"} 후 기다린다
    async fn acquire(&self, sink: &Sink) -> Result<tokio::sync::MutexGuard<'_, ()>, String> {
        if let Ok(g) = self.lock.try_lock() {
            return Ok(g);
        }
        self.ide_waiting.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let _w = Waiting(&self.ide_waiting);
        sink.status(json!({"phase": "queue"}));
        tokio::select! {
            g = self.lock.lock() => Ok(g),
            _ = sink.closed() => Err("cancelled".into()),
        }
    }

    /// 엔진 차례 (MCP 요청): 기다리는 IDE 요청이 없을 때만 잡는다. 기다리는 동안 대기 상태를 알린다.
    async fn acquire_low(&self, sink: &Sink) -> Result<tokio::sync::MutexGuard<'_, ()>, String> {
        let t0 = Instant::now();
        let mut told: Option<Instant> = None;
        loop {
            if self.ide_waiting.load(std::sync::atomic::Ordering::SeqCst) == 0 {
                if let Ok(g) = self.lock.try_lock() {
                    return Ok(g);
                }
            }
            if t0.elapsed() > low_wait_limit() {
                return Err(format!("엔진 대기 시간 초과 ({}초) — IDE 대화가 엔진을 쓰는 중입니다", low_wait_limit().as_secs()));
            }
            if told.is_none_or(|t: Instant| t.elapsed() >= Duration::from_secs(15)) {
                sink.status(json!({"phase": "queue", "priority": "low", "waited": t0.elapsed().as_secs(),
                                   "ide_waiting": self.ide_waiting.load(std::sync::atomic::Ordering::SeqCst)}));
                told = Some(Instant::now());
            }
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(250)) => {},
                _ = sink.closed() => return Err("cancelled".into()),
            }
        }
    }

    /// 생성 (엔진 /generate 와 같은 결과 형식)
    pub async fn generate(&self, req: &GenReq, sink: &Sink) -> Result<Value, String> {
        let messages: Vec<Value> = req
            .messages
            .iter()
            .map(|m| json!({"role": m.get("role").cloned().unwrap_or(json!("user")), "content": m.get("content").cloned().unwrap_or(json!(""))}))
            .collect();
        let think = req.think.unwrap_or(false);
        let budget = req.think_budget.filter(|b| *b != 0).unwrap_or(6000).clamp(64, 16000) as usize;
        let t0 = Instant::now();

        let _guard = if req.low_priority { self.acquire_low(sink).await? } else { self.acquire(sink).await? };

        let mut text = String::new();
        let mut shown = String::new();
        let mut thought = String::new();
        let mut think_chunks = 0usize;
        let mut finish = "stop".to_string();
        let mut over = false;
        let mut answering = false;
        let mut last_status: Option<Instant> = None;
        let mut stats: Option<Stats>;

        sink.status(json!({"phase": "prompt"}));
        {
            let mut on = |kind: Kind, chunk: &str| -> bool {
                match kind {
                    Kind::Think => {
                        thought.push_str(chunk);
                        think_chunks += 1; // llama-server 는 조각 하나가 대략 토큰 하나
                        if think_chunks == 1 || last_status.is_none_or(|t| t.elapsed() >= Duration::from_secs(1)) {
                            last_status = Some(Instant::now());
                            let tail: String = {
                                let n = thought.chars().count();
                                thought.chars().skip(n.saturating_sub(120)).collect()
                            };
                            sink.status(json!({"phase": "think", "tokens": think_chunks, "budget": budget, "tail": tail}));
                        }
                        if think_chunks >= budget {
                            over = true;
                            return false;
                        }
                        if sentence_end(chunk) {
                            if let Some(cut) = find_repetition(&thought, 30, 3).filter(|c| *c > 0) {
                                // 생각이 같은 문장을 되풀이 → 반복 앞까지만 쓰고 바로 실행하게
                                thought = thought.chars().take(cut).collect();
                                over = true;
                                return false;
                            }
                        }
                        true
                    }
                    Kind::Text => {
                        if !answering {
                            answering = true;
                            sink.status(json!({"phase": "answer", "think_tokens": think_chunks}));
                        }
                        if repeated(&mut shown, chunk, &mut finish) {
                            return false;
                        }
                        text.push_str(chunk);
                        if !sink.token(chunk) {
                            finish = "cancelled".into();
                            return false;
                        }
                        true
                    }
                }
            };
            stats = self.chat(&messages, req, think, sink, &mut on).await?;
        }

        if over && !sink.cancelled() {
            // 생각이 너무 길다: 반복을 지운 생각 메모를 user 쪽에 주고 생각 없이 답만 받는다
            let tail: String = {
                let n = thought.chars().count();
                thought.chars().skip(n.saturating_sub(6000)).collect()
            };
            let mut seen = std::collections::HashSet::new();
            let mut lines = Vec::new();
            for ln in tail.lines() {
                let key = ln.split_whitespace().collect::<Vec<_>>().join(" ");
                if !key.is_empty() && seen.insert(key) {
                    lines.push(ln.trim());
                }
            }
            let plan_all = lines.join("\n");
            let n = plan_all.chars().count();
            let plan: String = plan_all.chars().skip(n.saturating_sub(3000)).collect();
            sink.status(json!({"phase": "replan", "think_tokens": think_chunks}));
            let mut messages2 = messages.clone();
            messages2.push(json!({"role": "user", "content": format!(
                "[생각 메모 — 참고용, 다시 쓰지 말 것]\n{plan}\n\n생각이 길어져 끊었습니다. 위 메모를 되풀이하지 말고, 지금 필요한 도구 호출 하나로 바로 시작하세요 (예: <<<READ 경로>>>). 설명은 한 줄 이하."
            )}));
            let mut req2 = req.clone();
            req2.repeat_penalty = Some(req.repeat_penalty.unwrap_or(1.0).max(1.1));
            let mut on2 = |kind: Kind, chunk: &str| -> bool {
                if kind != Kind::Text {
                    return true;
                }
                if repeated(&mut shown, chunk, &mut finish) {
                    return false;
                }
                text.push_str(chunk);
                if !sink.token(chunk) {
                    finish = "cancelled".into();
                    return false;
                }
                true
            };
            let s2 = self.chat(&messages2, &req2, false, sink, &mut on2).await?;
            if s2.is_some() {
                stats = s2;
            }
        }
        drop(_guard);

        let st = stats.unwrap_or_default();
        if sink.cancelled() {
            finish = "cancelled".into();
        } else if st.done_reason == "length" {
            finish = "length".into();
        }
        let secs = st.predicted_ms / 1000.0;
        Ok(json!({
            "text": text, "prompt_tokens": st.prompt_n, "completion_tokens": st.predicted_n, "finish_reason": finish,
            "tokens_per_second": if secs > 0.0 { st.predicted_n as f64 / secs } else { 0.0 },
            "cached_tokens": st.cache_n, "prompt_seconds": st.prompt_ms / 1000.0,
            "think_tokens": think_chunks, "seconds": t0.elapsed().as_secs_f64(),
        }))
    }

    /// 이미지 분석: 같은 모델 + mmproj (생각 끔)
    pub async fn vision(&self, req: &Value) -> Result<Value, String> {
        let prompt = req["prompt"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("이 이미지를 개발자 관점에서 자세히 분석하세요: 화면 구성, 보이는 글자, 오류 메시지, 요소 위치.")
            .to_string();
        let image = req["image"].as_str().unwrap_or("").to_string();
        let max_tokens = req["max_tokens"].as_i64().filter(|n| *n > 0).unwrap_or(2048);
        let temperature = req["temperature"].as_f64().unwrap_or(0.1);
        let t0 = Instant::now();
        let _g = self.acquire(&Sink::null()).await?;
        let d = match self.vision_once(&prompt, &image, max_tokens, temperature).await {
            Ok(d) => d,
            Err(e) => {
                if !self.sup.recover_if_oom().await {
                    return Err(e);
                }
                self.vision_once(&prompt, &image, max_tokens, temperature).await?
            }
        };
        let mut d = d;
        let name = self.sup.model_name();
        let o = d.as_object_mut().unwrap();
        o.insert("model_name".into(), json!(name));
        o.insert("image_width".into(), json!(0));
        o.insert("image_height".into(), json!(0));
        o.insert("loaded_now".into(), json!(false));
        o.insert("image_cached".into(), json!(false));
        o.insert("seconds".into(), json!(t0.elapsed().as_secs_f64()));
        Ok(d)
    }

    async fn vision_once(&self, prompt: &str, image: &str, max_tokens: i64, temperature: f64) -> Result<Value, String> {
        self.sup.ensure(LAUNCH_TIMEOUT).await?;
        let mime = if image.starts_with("/9j/") {
            "image/jpeg"
        } else if image.starts_with("UklGR") {
            "image/webp"
        } else {
            "image/png"
        };
        let body = json!({
            "stream": false, "max_tokens": max_tokens, "temperature": temperature, "cache_prompt": true,
            "chat_template_kwargs": {"enable_thinking": false, "reasoning_effort": "off"},
            "messages": [{"role": "user", "content": [
                {"type": "image_url", "image_url": {"url": format!("data:{mime};base64,{image}")}},
                {"type": "text", "text": prompt}]}],
        });
        let r = self
            .sup
            .http()
            .post(format!("{}/v1/chat/completions", self.sup.cfg.ls_url()))
            .timeout(Duration::from_secs(600))
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("llama-server 연결 실패: {e}"))?;
        let status = r.status().as_u16();
        if status >= 400 {
            let t = r.text().await.unwrap_or_default();
            return Err(format!("llama-server 이미지 분석 오류 {status}: {}", truncate(&t, 300)));
        }
        let d: Value = r.json().await.map_err(|e| e.to_string())?;
        let t = &d["timings"];
        let ch = &d["choices"][0];
        Ok(json!({
            "text": ch["message"]["content"].as_str().unwrap_or(""),
            "finish_reason": ch["finish_reason"].as_str().unwrap_or("stop"),
            "prompt_tokens": t["prompt_n"].as_u64().unwrap_or(0), "completion_tokens": t["predicted_n"].as_u64().unwrap_or(0),
            "prompt_seconds": t["prompt_ms"].as_f64().unwrap_or(0.0) / 1000.0,
            "tokens_per_second": t["predicted_per_second"].as_f64().unwrap_or(0.0),
        }))
    }

    /// 서버 안에서 쓰는 한 번짜리 호출 (아키텍처 분석·검색어 재작성·MCP): 생각 끔 · 답 글자만
    pub async fn chat_text(&self, messages: Vec<Value>, max_tokens: i64, temperature: f64) -> Result<String, String> {
        let req = GenReq { messages, max_tokens: Some(max_tokens), temperature: Some(temperature), ..Default::default() };
        let res = self.generate(&req, &Sink::null()).await?;
        Ok(res["text"].as_str().unwrap_or("").to_string())
    }

    /// 생각 없이 짧게 (검색어 확장 · 재작성)
    pub async fn chat_quick(&self, messages: Vec<Value>, max_tokens: i64, temperature: f64) -> Result<String, String> {
        let req = GenReq { messages, max_tokens: Some(max_tokens), temperature: Some(temperature), think: Some(false), ..Default::default() };
        let res = self.generate(&req, &Sink::null()).await?;
        Ok(res["text"].as_str().unwrap_or("").to_string())
    }

    /// 끄고 켜지지 않게 잠근다. force 가 아니면 진행 중인 요청이 끝나기를 기다린다
    pub async fn hold(&self, why: &'static str, force: bool) {
        let _g = if force { None } else { Some(self.lock.lock().await) };
        self.sup.set_hold(Some(why));
        self.sup.stop().await;
    }

    /// 메모리 반납 (/sleep): 진행 중인 요청이 끝나기를 기다렸다가 내린다
    pub async fn sleep(&self) {
        let _g = self.lock.lock().await;
        self.sup.stop().await;
    }
}

/// 답이 같은 문장을 되풀이하기 시작하면 true (그 조각부터 버린다)
fn repeated(shown: &mut String, chunk: &str, finish: &mut String) -> bool {
    shown.push_str(chunk);
    if !chunk.contains('\n') && !chunk.trim_end().ends_with(['.', '?', '!']) {
        return false;
    }
    if find_repetition(shown, 30, 3).is_some_and(|c| c > 0) {
        *finish = "repeat".into();
        return true;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sampling_defaults_and_stop_limit() {
        let b = Engine::sampling(&GenReq::default());
        assert_eq!(b["n_predict"], 2048);
        assert_eq!(b["temperature"], 0.2);
        assert_eq!(b["top_k"], 20);
        assert_eq!(b["stop"], json!(["<tool_call>"]));
        assert!(b.get("repeat_penalty").is_none());
        let req = GenReq {
            stop: Some(vec!["a".into(), "b".into(), "c".into(), "d".into()]),
            repeat_penalty: Some(1.05),
            max_tokens: Some(100),
            ..Default::default()
        };
        let b = Engine::sampling(&req);
        assert_eq!(b["stop"], json!(["a", "b", "c", "d"]));
        assert_eq!(b["repeat_penalty"], 1.05);
        assert_eq!(b["n_predict"], 100);
    }

    #[test]
    fn repeated_answer_sets_finish() {
        let mut shown = String::new();
        let mut finish = "stop".to_string();
        let line = "I will now read the file to check it.\n";
        assert!(!repeated(&mut shown, line, &mut finish));
        assert!(!repeated(&mut shown, line, &mut finish));
        assert!(repeated(&mut shown, line, &mut finish));
        assert_eq!(finish, "repeat");
    }
}
