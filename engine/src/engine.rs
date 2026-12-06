//! llama.cpp(Metal) 추론 코어. 모델과 컨텍스트는 이 모듈을 소유한 단일 스레드에서만 사용한다.

use std::num::NonZeroU32;
use std::path::Path;
use std::time::Instant;

use anyhow::{anyhow, bail, Context, Result};
use llama_cpp_2::context::params::LlamaContextParams;
use llama_cpp_2::context::session::{LlamaStateSeqFlags, SeqState};
use llama_cpp_2::context::LlamaContext;
use llama_cpp_2::llama_backend::LlamaBackend;
use llama_cpp_2::llama_batch::LlamaBatch;
use llama_cpp_2::model::params::LlamaModelParams;
use llama_cpp_2::model::{LlamaChatMessage, LlamaModel};
use llama_cpp_2::token::LlamaToken;
use llama_cpp_2::sampling::LlamaSampler;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GenerateRequest {
    pub messages: Vec<ChatMessage>,
    #[serde(default = "default_max_tokens")]
    pub max_tokens: usize,
    #[serde(default = "default_temperature")]
    pub temperature: f32,
    #[serde(default = "default_top_p")]
    pub top_p: f32,
    /// GBNF 문법. 지정하면 출력이 문법을 따르도록 강제된다 (예: JSON).
    #[serde(default)]
    pub grammar: Option<String>,
    #[serde(default)]
    pub stop: Vec<String>,
    #[serde(default)]
    pub seed: Option<u32>,
    /// true 면 토큰 단위 NDJSON 스트리밍 응답
    #[serde(default)]
    pub stream: bool,
    /// 생각(추론) 모드를 이 요청만 켜고/끈다 (없으면 엔진 설정). 에이전트는 요청의 첫 단계에서만 짧게 켠다.
    #[serde(default)]
    pub think: Option<bool>,
    /// 생각에 쓸 최대 토큰 (기본 6000)
    #[serde(default)]
    pub think_budget: Option<usize>,
    /// 후보 토큰 수 제한 (기본 20 = Qwen3.x 권장)
    #[serde(default)]
    pub top_k: Option<i32>,
    /// 최소 확률 컷 (기본 0 = Qwen3.x 권장)
    #[serde(default)]
    pub min_p: Option<f32>,
    /// 이미 나온 토큰에 주는 벌점 (0 = 끔, 코딩은 0 권장 · 반복이 생기면 0.5~1.5)
    #[serde(default)]
    pub presence_penalty: Option<f32>,
    /// 반복 벌점 (1.0 = 끔)
    #[serde(default)]
    pub repeat_penalty: Option<f32>,
}

fn default_max_tokens() -> usize {
    2048
}
fn default_temperature() -> f32 {
    0.2
}
fn default_top_p() -> f32 {
    0.9
}

#[derive(Debug, Clone, Serialize)]
pub struct GenerateResponse {
    pub text: String,
    pub prompt_tokens: usize,
    pub completion_tokens: usize,
    pub finish_reason: String,
    pub tokens_per_second: f64,
    /// 이전 요청과 같은 앞부분이라 다시 계산하지 않은(KV 캐시 재사용) 토큰 수
    pub cached_tokens: usize,
    /// 프롬프트 처리(프리필) 시간 (초)
    pub prompt_seconds: f64,
    /// 생각(추론)에 쓴 토큰 수 (응답에는 안 나감)
    pub think_tokens: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct ModelInfo {
    pub model_path: String,
    pub model_name: String,
    pub n_ctx: u32,
    pub n_params: u64,
    pub size_bytes: u64,
}

pub struct EngineConfig {
    pub model_path: String,
    pub n_ctx: u32,
    pub n_batch: u32,
    pub n_ubatch: u32,
    pub n_gpu_layers: u32,
    pub n_threads: i32,
    /// KV 캐시 형식: f16 | q8_0 | q4_0 (양자화하면 메모리 절반·1/4, Flash Attention 필요)
    pub kv_type: String,
    /// Flash Attention: auto | on | off
    pub flash: String,
    /// 생각(추론) 모드: auto (QwQ·R1 같은 추론 모델만 켬) | on | off
    pub thinking: String,
}

pub fn kv_cache_type(name: &str) -> Result<llama_cpp_2::context::params::KvCacheType> {
    use llama_cpp_2::context::params::KvCacheType as K;
    Ok(match name.to_ascii_lowercase().as_str() {
        "f16" => K::F16,
        "q8_0" | "q8" => K::Q8_0,
        "q4_0" | "q4" => K::Q4_0,
        other => bail!("알 수 없는 KV 캐시 형식: {other} (f16|q8_0|q4_0)"),
    })
}

pub fn flash_policy(name: &str) -> Result<llama_cpp_sys_2::llama_flash_attn_type> {
    Ok(match name.to_ascii_lowercase().as_str() {
        "auto" => llama_cpp_sys_2::LLAMA_FLASH_ATTN_TYPE_AUTO,
        "on" | "1" | "true" => llama_cpp_sys_2::LLAMA_FLASH_ATTN_TYPE_ENABLED,
        "off" | "0" | "false" => llama_cpp_sys_2::LLAMA_FLASH_ATTN_TYPE_DISABLED,
        other => bail!("알 수 없는 flash 값: {other} (auto|on|off)"),
    })
}

pub struct Engine<'m> {
    model: &'m LlamaModel,
    ctx: LlamaContext<'m>,
    n_batch: usize,
    /// 현재 KV 캐시에 들어 있는 토큰 열. 다음 요청과 공통된 앞부분은 다시 계산하지 않는다.
    cached: Vec<LlamaToken>,
    /// 하이브리드(선형 어텐션+어텐션, 예: Qwen3.5/3.6) 모델은 KV 를 중간부터 지울 수 없다.
    /// 프롬프트 끝마다 순환 상태를 저장해 두고(체크포인트), 다음 요청에서 그 지점부터 이어 계산한다 (llama-server 방식).
    hybrid: bool,
    /// 생각 블록(<think>)을 쓰는 모델인지 · 이번 실행에서 생각을 켤지
    think_capable: bool,
    think_on: bool,
    checkpoints: Vec<(usize, SeqState)>,
    pub info: ModelInfo,
}

/// llama 백엔드를 한 번만 만들고 프로그램이 끝날 때까지 쓴다 (모델을 내렸다 다시 올려도 같은 백엔드).
pub fn init_backend() -> Result<&'static LlamaBackend> {
    let mut backend = LlamaBackend::init().context("llama backend init 실패")?;
    if std::env::var("ENGINE_VERBOSE").is_err() {
        backend.void_logs();
    }
    Ok(Box::leak(Box::new(backend)))
}

/// 코딩 모델 + 컨텍스트 묶음. 이미지 생성처럼 메모리가 많이 필요한 작업 동안 통째로 내렸다가 다시 올린다.
/// 해제 순서: 컨텍스트(Engine) → 모델 (Drop 에서 보장).
pub struct Coder {
    engine: Option<Engine<'static>>,
    model: Option<Box<LlamaModel>>,
}

impl Coder {
    pub fn load(backend: &'static LlamaBackend, cfg: &EngineConfig) -> Result<Self> {
        let path = Path::new(&cfg.model_path);
        if !path.exists() {
            bail!("모델 파일을 찾을 수 없습니다: {}", cfg.model_path);
        }
        let params = LlamaModelParams::default().with_n_gpu_layers(cfg.n_gpu_layers);
        let model = Box::new(LlamaModel::load_from_file(backend, path, &params).map_err(|e| anyhow!("모델 로드 실패: {e}"))?);
        // SAFETY: model 은 Box 안에 있어 주소가 고정되고, Drop 에서 engine 을 먼저 해제한 뒤 model 을 해제한다.
        let model_ref: &'static LlamaModel = unsafe { &*(model.as_ref() as *const LlamaModel) };
        let engine = Engine::new(backend, model_ref, cfg)?;
        Ok(Self { engine: Some(engine), model: Some(model) })
    }

    pub fn engine(&mut self) -> &mut Engine<'static> {
        self.engine.as_mut().unwrap()
    }
}

impl Drop for Coder {
    fn drop(&mut self) {
        self.engine.take();
        self.model.take();
    }
}

impl<'m> Engine<'m> {
    pub fn new(backend: &'m LlamaBackend, model: &'m LlamaModel, cfg: &EngineConfig) -> Result<Self> {
        let n_ctx = cfg.n_ctx.min(model.n_ctx_train()).max(512);
        let ctx_params = LlamaContextParams::default()
            .with_n_ctx(NonZeroU32::new(n_ctx))
            .with_n_batch(cfg.n_batch)
            .with_n_ubatch(cfg.n_ubatch.min(cfg.n_batch))
            .with_n_threads(cfg.n_threads)
            .with_n_threads_batch(cfg.n_threads)
            .with_flash_attention_policy(flash_policy(&cfg.flash)?)
            .with_type_k(kv_cache_type(&cfg.kv_type)?)
            .with_type_v(kv_cache_type(&cfg.kv_type)?);
        let ctx = model
            .new_context(backend, ctx_params)
            .map_err(|e| anyhow!("컨텍스트 생성 실패: {e}"))?;

        let model_name = model
            .meta_val_str("general.name")
            .unwrap_or_else(|_| Path::new(&cfg.model_path).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default());
        let info = ModelInfo {
            model_path: cfg.model_path.clone(),
            model_name,
            n_ctx: ctx.n_ctx(),
            n_params: model.n_params(),
            size_bytes: model.size(),
        };
        let hybrid = model.is_hybrid() || model.is_recurrent();
        let name = Path::new(&cfg.model_path).file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
        let reasoner = name.contains("qwq") || name.contains("-r1") || name.contains("deepseek-r1");
        let think_capable = reasoner
            || model.chat_template(None).ok().and_then(|t| t.to_string().ok()).map_or(false, |t| t.contains("<think>"));
        let think_on = think_capable && match cfg.thinking.as_str() { "on" => true, "off" => false, _ => reasoner };
        if think_capable {
            eprintln!("[engine] 생각(추론) 모드: {}", if think_on { "켬 (답 전에 추론 · 추론 내용은 응답에서 뺌)" } else { "끔 (바로 답)" });
        }
        Ok(Self { model, ctx, n_batch: cfg.n_batch as usize, cached: Vec::new(), hybrid, think_capable, think_on, checkpoints: Vec::new(), info })
    }

    fn render_prompt(&self, messages: &[ChatMessage], think: bool) -> Result<String> {
        let chat = messages
            .iter()
            .map(|m| LlamaChatMessage::new(m.role.clone(), m.content.clone()))
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|e| anyhow!("메시지에 NUL 문자가 포함되어 있습니다: {e}"))?;
        // GGUF 내장 템플릿을 우선 사용하고, 없으면 ChatML(Qwen 계열 표준)로 대체한다.
        if let Ok(tmpl) = self.model.chat_template(None) {
            if let Ok(mut prompt) = self.model.apply_chat_template(&tmpl, &chat, true) {
                // 생각(thinking) 모델(Qwen3.5/3.6 등): 코딩 에이전트는 빠른 응답이 중요 → 생각 없이 바로 답 (enable_thinking=false 와 같음)
                if self.think_capable && prompt.ends_with("<|im_start|>assistant\n") {
                    prompt.push_str(if think { "<think>\n" } else { "<think>\n\n</think>\n\n" });
                }
                return Ok(prompt);
            }
        }
        let mut prompt = String::new();
        for m in messages {
            prompt.push_str(&format!("<|im_start|>{}\n{}<|im_end|>\n", m.role, m.content));
        }
        prompt.push_str("<|im_start|>assistant\n");
        Ok(prompt)
    }

    fn build_sampler(&self, req: &GenerateRequest) -> Result<LlamaSampler> {
        let mut chain = Vec::new();
        if let Some(g) = req.grammar.as_deref().filter(|g| !g.trim().is_empty()) {
            chain.push(LlamaSampler::grammar(self.model, g, "root").map_err(|e| anyhow!("문법(GBNF) 오류: {e}"))?);
        }
        if req.temperature <= 0.0 {
            chain.push(LlamaSampler::greedy());
        } else {
            // Qwen3.x 권장: top_k 20 · min_p 0 (낮은 온도·greedy 는 같은 답을 되풀이하는 루프를 만든다)
            let presence = req.presence_penalty.unwrap_or(0.0);
            let repeat = req.repeat_penalty.unwrap_or(1.0);
            if presence != 0.0 || repeat != 1.0 {
                chain.push(LlamaSampler::penalties(self.model.n_vocab(), 256, repeat.max(0.01), 0.0, presence));
            }
            chain.push(LlamaSampler::top_k(req.top_k.unwrap_or(20).max(1)));
            chain.push(LlamaSampler::top_p(req.top_p, 1));
            let min_p = req.min_p.unwrap_or(0.0);
            if min_p > 0.0 {
                chain.push(LlamaSampler::min_p(min_p, 1));
            }
            chain.push(LlamaSampler::temp(req.temperature));
            chain.push(LlamaSampler::dist(req.seed.unwrap_or(0xFFFF_FFFF)));
        }
        Ok(LlamaSampler::chain_simple(chain))
    }

    pub fn generate(&mut self, req: &GenerateRequest) -> Result<GenerateResponse> {
        self.generate_with(req, &mut |_| true)
    }

    /// on_text: 완결된 UTF-8 조각마다 호출. false 를 반환하면(클라이언트 끊김 등) 생성을 중단한다.
    pub fn generate_with(&mut self, req: &GenerateRequest, on_text: &mut dyn FnMut(&str) -> bool) -> Result<GenerateResponse> {
        if req.messages.is_empty() {
            bail!("messages 가 비어 있습니다");
        }
        let think = self.think_capable && req.think.unwrap_or(self.think_on);
        let prompt = self.render_prompt(&req.messages, think)?;
        let vocab = self.model.vocab();
        let tokens = vocab.tokenize(prompt.as_bytes(), vocab.should_add_bos(), true);
        let n_ctx = self.ctx.n_ctx() as usize;
        if tokens.len() + 16 >= n_ctx {
            bail!("프롬프트가 너무 깁니다: {} 토큰 (컨텍스트 {n_ctx})", tokens.len());
        }
        // 생각 모드: 추론 토큰은 답 길이(max_tokens)와 따로 최대 THINK_MAX 까지
        let think_max: usize = req.think_budget.unwrap_or(6000).clamp(64, 16000);
        let thinking_now = think && prompt.ends_with("<think>\n");
        let mut max_new = (req.max_tokens + if thinking_now { think_max } else { 0 }).min(n_ctx - tokens.len() - 1);
        let mut in_think = thinking_now;
        let mut think_tokens = 0usize;

        // ---- KV 프리픽스 캐시: 이전 요청과 같은 앞부분(시스템 프롬프트·이전 대화)은 재사용 ----
        // 마지막 토큰의 logits 가 필요하므로 최소 1토큰은 다시 계산한다.
        let mut common = self.cached.iter().zip(tokens.iter()).take_while(|(a, b)| a == b).count();
        common = common.min(tokens.len() - 1);
        let mut ok = self.ctx.clear_kv_cache_seq(Some(0), Some(common as u32), None).unwrap_or(false);
        if !ok && self.hybrid {
            // 공통 부분 안쪽의 가장 최근 체크포인트로 순환 상태를 되돌리고 그 뒤만 지운다
            if let Some(i) = self.checkpoints.iter().rposition(|(p, _)| *p > 0 && *p <= common) {
                let pos = self.checkpoints[i].0;
                let restored = self.ctx.state_seq_set(&self.checkpoints[i].1, 0);
                if restored.is_ok()
                    && self.ctx.clear_kv_cache_seq(Some(0), Some(pos as u32), None).unwrap_or(false)
                {
                    common = pos;
                    ok = true;
                }
                self.checkpoints.truncate(i + 1);
            }
        }
        if !ok {
            self.ctx.clear_kv_cache(); // 부분 삭제가 안 되면 전부 다시 계산
            self.checkpoints.clear();
            common = 0;
        }
        self.checkpoints.retain(|(p, _)| *p <= common);
        // 실패 시 캐시 상태를 믿을 수 없으므로, 성공적으로 끝날 때만 갱신한다.
        self.cached.clear();

        let mut sampler = self.build_sampler(req)?;
        let mut batch = LlamaBatch::new(self.n_batch.max(1), 1);

        // 프롬프트 프리필: 재사용하지 못한 부분만 n_batch 단위로 디코딩, 마지막 토큰에서만 logits 계산
        let prefill_started = Instant::now();
        let last = tokens.len() - 1;
        // 하이브리드 모델: 체크포인트는 마지막 "<|im_start|>"(답변 머리) 바로 앞에서 저장한다.
        // 다음 요청은 이 대화 + 답변 + 도구 결과라 거기까지는 같지만, 답변 머리 뒤(<think> 표식 등)는 다르게 렌더링된다.
        // 추가로 시스템 메시지 끝(두 번째 "<|im_start|>" 앞)에도 저장한다: 같은 프로젝트의 새 대화는
        // 시스템 프롬프트(약 1만 토큰)가 같으므로 처음부터 다시 계산하지 않고 여기서 이어 간다.
        let (cp_at, sys_at): (Option<usize>, Option<usize>) = if self.hybrid {
            let im = vocab.tokenize(b"<|im_start|>", false, true);
            if im.len() == 1 {
                let mut starts = tokens.iter().enumerate().filter(|(_, t)| **t == im[0]).map(|(i, _)| i);
                let sys = starts.nth(1).filter(|&i| i > common);
                let last = tokens.iter().rposition(|t| *t == im[0]).filter(|&i| i > common);
                (last.or(Some(tokens.len())), sys.filter(|&s| Some(s) != last))
            } else {
                (Some(tokens.len()), None)
            }
        } else {
            (None, None)
        };
        let mut bounds: Vec<usize> = vec![common];
        if let Some(s) = sys_at { bounds.push(s); }
        if let Some(c) = cp_at.filter(|&c| c < tokens.len()) { bounds.push(c); }
        bounds.push(tokens.len());
        let step = self.n_batch.max(1);
        // 진행 상황(플러그인 상태 표시): '\u{0}' 로 시작하는 조각은 토큰이 아니라 상태 JSON (main.rs 가 {"status":…} 로 보냄)
        let total_new = tokens.len() - common;
        let mut last_report = Instant::now();
        on_text(&format!("\u{0}{}", serde_json::json!({"phase": "prompt", "done": 0, "total": total_new, "cached": common})));
        for w in bounds.windows(2) {
            let (a, b) = (w[0], w[1]);
            let mut start = a;
            while start < b {
                let end = (start + step).min(b);
                batch.clear();
                for pos in start..end {
                    batch.add(tokens[pos], pos as i32, &[0], pos == last)?;
                }
                self.ctx.decode(&mut batch).map_err(|e| anyhow!("프롬프트 디코딩 실패: {e}"))?;
                start = end;
                if last_report.elapsed().as_millis() >= 1000 {
                    last_report = Instant::now();
                    let msg = format!("\u{0}{}", serde_json::json!({"phase": "prompt", "done": end - common, "total": total_new, "cached": common}));
                    if !on_text(&msg) {
                        bail!("요청이 취소되었습니다 (프롬프트 읽는 중)");
                    }
                }
            }
            if cp_at == Some(b) || sys_at == Some(b) {
                // 순환 상태만 저장 (수십 MB) → 다음 요청이 여기서부터 이어 계산
                if let Ok(state) = self.ctx.state_seq_get(0, LlamaStateSeqFlags::PARTIAL_ONLY) {
                    self.checkpoints.retain(|(p, _)| *p < b);
                    self.checkpoints.push((b, state));
                    if self.checkpoints.len() > 5 {
                        // 가장 앞(시스템 프롬프트 끝) 체크포인트는 남기고 그다음 오래된 것을 버린다
                        self.checkpoints.remove(1);
                    }
                }
            }
        }
        let prompt_seconds = prefill_started.elapsed().as_secs_f64();
        let mut decoded: Vec<LlamaToken> = Vec::new(); // KV 에 들어간 생성 토큰

        let started = Instant::now();
        let mut out_bytes: Vec<u8> = Vec::new();
        let mut n_past = tokens.len();
        let mut produced = 0usize;
        let mut finish_reason = "length".to_string();
        let mut emitted = 0usize; // on_text 로 이미 내보낸 바이트 수

        while produced < max_new {
            let token = sampler.sample(&self.ctx, batch.n_tokens() - 1);
            if vocab.is_eog(token) {
                finish_reason = "stop".into();
                break;
            }
            out_bytes.extend(vocab.token_to_piece(token, false, None));
            produced += 1;

            if in_think {
                // 추론 내용은 내보내지 않는다. </think> 이후의 답만 응답으로
                think_tokens += 1;
                let text = String::from_utf8_lossy(&out_bytes).into_owned();
                let mut force_end = false;
                if let Some(i) = text.find("</think>") {
                    out_bytes = text[i + 8..].trim_start().as_bytes().to_vec();
                    in_think = false;
                } else if think_tokens >= think_max {
                    force_end = true; // 추론이 너무 길면 끊고 답하게 한다
                }
                if in_think && !force_end && (think_tokens == 1 || last_report.elapsed().as_millis() >= 1000) {
                    last_report = Instant::now();
                    let tail: String = text.chars().rev().take(120).collect::<Vec<_>>().into_iter().rev().collect();
                    let msg = format!("\u{0}{}", serde_json::json!({"phase": "think", "tokens": think_tokens, "budget": think_max, "tail": tail}));
                    if !on_text(&msg) {
                        finish_reason = "cancelled".into();
                        break;
                    }
                }
                batch.clear();
                batch.add(token, n_past as i32, &[0], !force_end)?;
                n_past += 1;
                decoded.push(token);
                if force_end {
                    // 갑자기 끊지 않고 '이제 실행한다'로 마무리해 답이 계획을 이어 가게 한다
                    let close = vocab.tokenize("\n\nOkay, I have enough to act now. I'll do it step by step with the tools.\n</think>\n\n".as_bytes(), false, true);
                    for (k, t) in close.iter().enumerate() {
                        batch.add(*t, n_past as i32, &[0], k == close.len() - 1)?;
                        n_past += 1;
                        decoded.push(*t);
                    }
                    out_bytes.clear();
                    in_think = false;
                }
                self.ctx.decode(&mut batch).map_err(|e| anyhow!("토큰 디코딩 실패: {e}"))?;
                if !in_think {
                    on_text(&format!("\u{0}{}", serde_json::json!({"phase": "answer", "think_tokens": think_tokens})));
                    // 답은 이제부터 max_tokens 만큼 (남은 컨텍스트 안에서)
                    produced = 0;
                    max_new = req.max_tokens.min(n_ctx.saturating_sub(n_past + 1));
                    emitted = 0;
                }
                continue;
            }

            // 한글 등 멀티바이트 문자가 토큰 경계에서 잘릴 수 있으므로 완결된 부분만 내보낸다
            let pending = &out_bytes[emitted..];
            let valid = match std::str::from_utf8(pending) {
                Ok(s) => s.len(),
                Err(e) => e.valid_up_to(),
            };
            if valid > 0 {
                let chunk = std::str::from_utf8(&pending[..valid]).unwrap_or_default();
                emitted += valid;
                if !on_text(chunk) {
                    finish_reason = "cancelled".into();
                    break;
                }
            }

            if !req.stop.is_empty() {
                let text = String::from_utf8_lossy(&out_bytes);
                if let Some(cut) = req.stop.iter().filter_map(|s| text.find(s.as_str())).min() {
                    out_bytes.truncate(cut);
                    finish_reason = "stop".into();
                    break;
                }
            }

            batch.clear();
            batch.add(token, n_past as i32, &[0], true)?;
            n_past += 1;
            self.ctx.decode(&mut batch).map_err(|e| anyhow!("토큰 디코딩 실패: {e}"))?;
            decoded.push(token);
        }

        self.cached = tokens.clone();
        self.cached.extend(decoded);

        let secs = started.elapsed().as_secs_f64().max(1e-6);
        Ok(GenerateResponse {
            // 멀티바이트(한글) 경계가 잘린 경우에도 안전하게 문자열화
            text: String::from_utf8_lossy(&out_bytes).into_owned(),
            prompt_tokens: tokens.len(),
            completion_tokens: produced,
            finish_reason,
            tokens_per_second: (produced + think_tokens) as f64 / secs,
            think_tokens,
            cached_tokens: common,
            prompt_seconds,
        })
    }
}
