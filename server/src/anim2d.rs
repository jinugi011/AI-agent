//! 2D 애니메이션: 캐릭터 그림 한 장 + 동작 → 짧은 영상(Wan 2.2 TI2V-5B, MLX) → 배경 없는 프레임 · 스프라이트 시트.
//!
//! - 영상 모델은 ~/anim2d (ANIM_2D_DIR) 의 mlx-gen 으로 돌린다. 메모리(36GB)를 Qwen4 · 3D 와 나눠 쓸 수 없어
//!   3D 처럼 Qwen4 를 끄고(3d 모드), 3D 작업과 동시에 돌지 않는다.
//! - 그림 준비와 후처리(배경 지우기 · 반복 · 시트)는 3D 스튜디오의 파이썬과 BiRefNet 을 쓴다 (anim_post.py).
//! - 결과는 data/anim2d/<작업>/ 에: picture.png(준비한 그림) clip.mp4 sheet.png sheet.json preview.gif frames/
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path as UrlPath, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

use crate::studio::Studio;
use crate::util::{now_secs, take, ApiError};
use crate::AppState;

const POST_PY: &str = include_str!("anim_post.py");
const MODEL: &str = "AbstractFramework/wan2.2-ti2v-5b-diffusers-8bit";
const KEEP_JOBS: usize = 100;
const MAKE_TIMEOUT: Duration = Duration::from_secs(3 * 3600);
/// 받을 수 있는 결과 파일: 이름 → 종류
const FILES: [(&str, &str); 15] = [
    ("picture.png", "image/png"), ("clip.mp4", "video/mp4"), ("full.mp4", "video/mp4"), ("poster.png", "image/png"),
    ("sheet.png", "image/png"), ("sheet.json", "application/json"), ("preview.gif", "image/gif"),
    ("image_1.png", "image/png"), ("image_2.png", "image/png"), ("image_3.png", "image/png"), ("image_4.png", "image/png"),
    ("cutout_1.png", "image/png"), ("cutout_2.png", "image/png"), ("cutout_3.png", "image/png"), ("cutout_4.png", "image/png"),
];

/// 컷신 화면: [값, 표시, 가로, 세로]
pub const SHAPES: [(&str, &str, u32, u32); 4] = [
    ("wide", "가로 16:9 (832×480)", 832, 480),
    ("tall", "세로 9:16 (480×832)", 480, 832),
    ("square", "정사각 (608×608)", 608, 608),
    ("small", "가로 작게 (640×352, 빠름)", 640, 352),
];

/// 컷신 카메라: [값, 표시, 영상 모델에 줄 말]
pub const CAMERAS: [(&str, &str, &str); 7] = [
    ("static", "고정", "Static camera, no camera movement."),
    ("push_in", "천천히 다가가기", "Slow cinematic camera push in."),
    ("pull_out", "천천히 물러나기", "Slow cinematic camera pull out, revealing more of the scene."),
    ("pan_left", "왼쪽으로 훑기", "Slow camera pan to the left."),
    ("pan_right", "오른쪽으로 훑기", "Slow camera pan to the right."),
    ("orbit", "주위를 돌기", "Smooth camera orbit around the subject."),
    ("handheld", "손으로 든 듯", "Subtle handheld camera shake, dramatic."),
];

const CUT_NEGATIVE: &str = "scene change, cut, text, subtitles, watermark, logo, blurry, low quality, distorted face, extra limbs, flicker, morphing";

/// 동작: [값, 표시, 영상 모델에 줄 말, 반복하나]
pub const MOVES: [(&str, &str, &str, bool); 10] = [
    ("idle", "대기 (숨쉬기)", "stands in an idle stance, breathing gently, slight body sway, weapon held steady", true),
    ("walk", "걷기", "walks in place with a steady walk cycle, legs stepping and arms swinging, body stays in the same spot", true),
    ("run", "달리기", "runs in place with a fast run cycle, legs and arms pumping, body stays in the same spot", true),
    ("attack", "공격 (베기)", "performs one strong sword slash attack, then returns to the ready stance", false),
    ("combo", "연속 공격", "performs a quick combo of three sword strikes, then returns to the ready stance", false),
    ("jump", "점프", "crouches, jumps straight up and lands back in the same spot", false),
    ("hurt", "피격", "gets hit, flinches backwards in pain, then recovers", false),
    ("death", "쓰러짐", "gets struck and collapses to the ground, lying still", false),
    ("cast", "기술 (기 모으기)", "gathers energy with both hands, glowing aura around the body, then releases it forward", false),
    ("victory", "승리 포즈", "strikes a confident victory pose, raising the weapon", false),
];

const NEGATIVE: &str = "camera movement, zoom, pan, camera shake, scene change, cut, background change, extra characters, duplicate body, text, watermark, blurry, distorted face, extra limbs";

// ---- 일러스트 (kind=illust): 글 → 게임용 2D 그림 (Qwen-Image-2512, MLX 4bit) -----------------------
/// 그림 모델. 여러 인물 · 복잡한 구도 · 긴 설명을 잘 따르고 Apache-2.0 (게임에 써도 된다)
pub const IMAGE_MODEL: &str = "AbstractFramework/qwen-image-2512-4bit";
/// 빠른 시안용 8단계 LoRA (quality=draft)
const LIGHTNING: (&str, &str) = ("lightx2v/Qwen-Image-2512-Lightning", "Qwen-Image-2512-Lightning-8steps-V1.0-bf16.safetensors");
pub const MAX_IMAGES: u32 = 4;

/// 그림 화면: [값, 표시, 가로, 세로] (Qwen-Image 가 배운 크기)
pub const PICTURE_SHAPES: [(&str, &str, u32, u32); 5] = [
    ("square", "정사각 1:1 (1328×1328)", 1328, 1328),
    ("wide", "가로 16:9 (1664×928)", 1664, 928),
    ("tall", "세로 9:16 (928×1664)", 928, 1664),
    ("landscape", "가로 4:3 (1472×1104)", 1472, 1104),
    ("portrait", "세로 3:4 (1104×1472)", 1104, 1472),
];

/// 품질: [값, 표시, 단계, guidance, LoRA 쓰나]
pub const QUALITIES: [(&str, &str, u32, f64, bool); 3] = [
    ("draft", "빠름 (8단계 · 한 장 약 3분)", 8, 1.0, true),
    ("high", "고품질 (20단계 · 한 장 약 15분)", 20, 4.0, false),
    ("best", "최고 품질 (40단계 · 한 장 약 30분)", 40, 4.0, false),
];

/// 게임 용도: [값, 표시, 모델에 더할 말, 배경 지우기, 기본 화면]
pub const USES: [(&str, &str, &str, bool, &str); 7] = [
    ("free", "자유 (설명대로)", "", false, "square"),
    ("character", "캐릭터 스탠딩 (배경 투명)", "full body shot of one character, standing art for a game, the entire figure from the top of the head to the shoes fully visible and centered, wide framing with empty margin above the head and below the feet, clear readable silhouette, plain pure white background, no background objects", true, "portrait"),
    ("portrait", "대화창 얼굴 (바스트업)", "bust-up character portrait for game dialogue, head and shoulders, expressive face, looking at the viewer, plain pure white background", true, "square"),
    ("card", "카드 일러스트", "trading card game key art of the character, dynamic pose, dramatic lighting, rich detailed background with depth, character as the clear focal point", false, "portrait"),
    ("background", "게임 배경", "game background art, detailed environment, wide establishing shot, no people, no characters, depth and atmospheric perspective", false, "wide"),
    ("scene", "스토리 씬 (CG)", "story event CG for a game, cinematic composition, characters acting in a detailed setting, emotional moment, storytelling", false, "wide"),
    ("item", "아이템 · 아이콘", "single game item icon, one object centered, clean silhouette, plain pure white background, no text", true, "square"),
];

/// 그림체: [값, 표시, 모델에 더할 말, 피할 것]
pub const STYLES: [(&str, &str, &str, &str); 7] = [
    ("anime", "애니 일러스트", "Japanese anime style 2D illustration, official anime game character art, clean crisp lineart, polished anime cel shading with soft gradients, vibrant harmonious colors, beautiful detailed anime eyes, consistent anatomy, sharp focus", "realistic, photo, 3d render, semi-realistic, western comic style, thick painterly rendering"),
    ("anime_film", "극장판 애니", "Japanese theatrical anime film still, studio-quality animation keyframe, extremely detailed eyes with light reflections and layered irises, fine individual hair strands with glowing highlights, soft cinematic lighting, gentle bloom, shallow depth of field with bokeh, delicate color grading, emotional atmosphere", "realistic, photo, 3d render, semi-realistic, western comic style, flat colors"),
    ("manga", "흑백 만화", "black and white manga artwork, professional manga page quality, highly detailed ink lineart, screentone shading, dramatic perspective, dynamic composition, bold blacks and high contrast, speed lines, every character drawn with a distinct design", "color, colored, grey wash, blurry lines, 3d render"),
    ("webtoon", "웹툰 (컬러)", "full color webtoon illustration, clean digital lineart, bright soft cel shading, polished korean webtoon art style, expressive characters", "realistic, photo, 3d render"),
    ("painterly", "판타지 일러스트 (회화풍)", "painterly fantasy game illustration, rich brushwork, detailed lighting and materials, epic atmosphere, concept art quality", "photo, flat colors"),
    ("pixel", "픽셀아트 느낌", "detailed 2D pixel art style, crisp pixels, limited palette, retro game art", "blurry, smooth gradients, 3d render, photo"),
    ("none", "그림체 지정 안 함", "", ""),
];

const PICTURE_NEGATIVE: &str = "low quality, worst quality, blurry, jpeg artifacts, bad anatomy, deformed hands, extra fingers, missing fingers, extra limbs, fused bodies, distorted face, asymmetric eyes, watermark, signature, logo, cropped";

fn new_id() -> String {
    let mut hex = [0u8; 16];
    let _ = getrandom::fill(&mut hex);
    hex.iter().map(|b| format!("{b:02x}")).collect()
}

/// 일러스트에 줄 말: 설명 + 용도 + 그림체. 피할 것도 함께
pub fn compose_picture(text: &str, usage: &str, style: &str, avoid: &str) -> Result<(String, String), String> {
    let u = USES.iter().find(|x| x.0 == if usage.is_empty() { "free" } else { usage }).ok_or_else(|| format!("use must be one of {}", USES.map(|x| x.0).join(", ")))?;
    let st = STYLES.iter().find(|x| x.0 == if style.is_empty() { "anime" } else { style }).ok_or_else(|| format!("style must be one of {}", STYLES.map(|x| x.0).join(", ")))?;
    let text = text.trim().trim_end_matches('.');
    if text.is_empty() {
        return Err("describe the picture".into());
    }
    let prompt = [text, u.2, st.2].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(". ") + ".";
    let mut neg = PICTURE_NEGATIVE.to_string();
    // 배경이 없어야 하는 용도는 글자도 넣지 않는다. 만화 · 씬은 말풍선 글자를 바랄 수 있어 막지 않는다
    if u.3 || u.0 == "background" {
        neg.push_str(", text, busy background");
    }
    for extra in [st.3, avoid.trim()] {
        if !extra.is_empty() {
            neg.push_str(", ");
            neg.push_str(extra);
        }
    }
    Ok((prompt, neg))
}

/// 일러스트 화면 크기: 이름(shape)이나 가로 · 세로(16의 배수, 512-2048)
fn picture_size(shape: &str, usage: &str, w: Option<u32>, h: Option<u32>) -> Result<(u32, u32), String> {
    if let (Some(w), Some(h)) = (w, h) {
        let ok = |n: u32| (512..=2048).contains(&n) && n % 16 == 0;
        if !ok(w) || !ok(h) || w as u64 * h as u64 > 2048 * 1536 {
            return Err("width and height must be multiples of 16 between 512 and 2048 (at most 2048x1536 pixels in all)".into());
        }
        return Ok((w, h));
    }
    let def = USES.iter().find(|x| x.0 == usage).map_or("square", |x| x.4);
    let s = PICTURE_SHAPES.iter().find(|x| x.0 == if shape.is_empty() { def } else { shape }).ok_or_else(|| format!("shape must be one of {}", PICTURE_SHAPES.map(|x| x.0).join(", ")))?;
    Ok((s.2, s.3))
}

fn hub_dir() -> PathBuf {
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
    std::env::var_os("HF_HOME").map(|h| PathBuf::from(h).join("hub")).unwrap_or_else(|| home.join(".cache/huggingface/hub"))
}

/// Hugging Face 캐시에 받아 둔 저장소의 스냅샷 폴더들
fn snapshots(repo: &str) -> Vec<PathBuf> {
    std::fs::read_dir(hub_dir().join(format!("models--{}", repo.replace('/', "--"))).join("snapshots")).ok().into_iter().flatten().flatten().map(|e| e.path()).collect()
}

fn lightning_path() -> Option<PathBuf> {
    snapshots(LIGHTNING.0).into_iter().map(|p| p.join(LIGHTNING.1)).find(|p| p.is_file())
}

pub fn image_model_ready() -> bool {
    snapshots(IMAGE_MODEL).iter().any(|p| p.join("transformer").is_dir())
}

#[derive(Deserialize, Default, Clone, Debug)]
pub struct AnimReq {
    /// sprite = 캐릭터 동작 → 스프라이트 시트 (기본), cutscene = 장면 영상 (배경 그대로, 카메라 움직임)
    #[serde(default)]
    pub kind: String,
    /// 그림. 컷신은 없어도 된다 (글로만)
    #[serde(default)]
    pub image_id: String,
    /// 컷신: 이 작업의 마지막 장면에서 이어 만든다 (앞부분과 이어 붙인 full.mp4 도 만든다)
    #[serde(default)]
    pub from_job: String,
    /// 컷신 화면 (SHAPES)
    #[serde(default)]
    pub shape: String,
    /// 컷신 카메라 (CAMERAS)
    #[serde(default)]
    pub camera: String,
    /// 컷신 길이(초, 2-30). 5초가 넘으면 5초씩 이어 만든다. frames 대신
    pub seconds: Option<f64>,
    /// 컷신 구간별 장면 설명 (순서대로). 비우면 모든 구간이 prompt 를 이어 간다
    #[serde(default)]
    pub scenes: Vec<String>,
    #[serde(default)]
    pub name: String,
    /// MOVES 의 값. 비우면 prompt 만 쓴다
    #[serde(default, rename = "move")]
    pub motion: String,
    /// 더할 설명 (영어가 정확하다). move 가 없으면 이것이 동작이다
    #[serde(default)]
    pub prompt: String,
    /// 반복 동작으로 (첫 장면과 닮은 곳에서 끊는다). 비우면 동작에 따라
    #[serde(rename = "loop")]
    pub looped: Option<bool>,
    /// 영상 길이(장, 24fps). 17 · 33 · 49 · 65 · 81 (컷신은 97 · 121 도)
    pub frames: Option<u32>,
    /// 영상 크기 (정사각, 32의 배수)
    pub size: Option<u32>,
    pub steps: Option<u32>,
    pub seed: Option<u64>,
    #[serde(flatten)]
    pub sheet: SheetReq,
    #[serde(default)]
    pub source: String,
    /// 일러스트: 게임 용도 (USES)
    #[serde(default, rename = "use")]
    pub usage: String,
    /// 일러스트: 그림체 (STYLES)
    #[serde(default)]
    pub style: String,
    /// 일러스트: draft | high | best
    #[serde(default)]
    pub quality: String,
    /// 일러스트: 시안 몇 장 (1-4, 씨앗만 다르게)
    pub count: Option<u32>,
    /// 일러스트: 배경을 지운 PNG 도 (비우면 용도에 따라)
    pub cutout: Option<bool>,
    /// 일러스트: 그리지 말 것
    #[serde(default)]
    pub avoid: String,
    /// 일러스트: 화면 크기를 직접 (shape 대신)
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// 일러스트: 그림을 주었을 때 얼마나 바꿀지 (0.1-1.0, 클수록 많이)
    pub strength: Option<f64>,
}

/// 시트 설정. 영상을 다시 만들지 않고 바꿀 수 있다
#[derive(Deserialize, Default, Clone, Debug)]
pub struct SheetReq {
    /// 시트에 넣을 장 수 (0 = 영상 전부)
    pub cells: Option<u32>,
    /// 칸 크기 px
    pub cell: Option<u32>,
    /// 픽셀아트 가로 크기 (0 = 끔)
    pub pixel: Option<u32>,
    pub colors: Option<u32>,
    pub fps: Option<f64>,
}

impl SheetReq {
    fn check(&self) -> Result<Value, String> {
        let cells = self.cells.unwrap_or(12);
        if cells != 0 && !(2..=81).contains(&cells) {
            return Err("cells must be 0 (every frame) or 2-81".into());
        }
        let cell = self.cell.unwrap_or(256);
        if !(32..=1024).contains(&cell) {
            return Err("cell must be 32-1024 px".into());
        }
        let pixel = self.pixel.unwrap_or(0);
        if pixel != 0 && !(16..=256).contains(&pixel) {
            return Err("pixel must be 0 (off) or 16-256".into());
        }
        let colors = self.colors.unwrap_or(24);
        if !(4..=256).contains(&colors) {
            return Err("colors must be 4-256".into());
        }
        let fps = self.fps.unwrap_or(12.0);
        if !(1.0..=60.0).contains(&fps) {
            return Err("fps must be 1-60".into());
        }
        Ok(json!({"cells": cells, "cell": cell, "pixel": pixel, "colors": colors, "fps": fps}))
    }
}

#[derive(Clone)]
struct Job {
    id: String,
    kind: &'static str, // sprite | cutscene | illust
    title: String,
    source: String,
    motion: String,
    looped: bool,
    status: &'static str, // preparing | running | done | error | cancelled
    message: String,
    error: String,
    percent: Option<f64>,
    settings: Value,
    sheet: Value,
    made: Value,
    started: f64,
    ended: Option<f64>,
    cancel: bool,
    /// 첫 장면 그림 · 처음 줄 선 시각 (서버를 다시 켜도 줄을 이어 간다)
    picture: Option<PathBuf>,
    asked: f64,
}

impl Job {
    /// 아직 끝나지 않았다 (줄에 서 있는 것도)
    fn active(&self) -> bool {
        matches!(self.status, "queued" | "preparing" | "running")
    }
    fn working(&self) -> bool {
        matches!(self.status, "preparing" | "running")
    }
    fn public(&self, dir: &Path) -> Value {
        let files: serde_json::Map<String, Value> = FILES
            .iter()
            .filter(|(n, _)| dir.join(n).is_file())
            .map(|(n, _)| (n.to_string(), json!(format!("/api/anim2d/jobs/{}/files/{n}", self.id))))
            .collect();
        json!({
            "id": self.id, "kind": self.kind, "title": self.title, "source": self.source, "move": self.motion, "loop": self.looped, "status": self.status,
            "message": self.message, "error": self.error, "percent": self.percent, "settings": self.settings, "sheet": self.sheet, "made": self.made,
            "files": files, "folder": dir, "elapsed": (self.ended.unwrap_or_else(now_secs) - self.started).round(),
        })
    }
    fn saved(&self) -> Value {
        json!({"id": self.id, "kind": self.kind, "title": self.title, "source": self.source, "move": self.motion, "loop": self.looped, "status": self.status, "message": self.message,
               "error": self.error, "settings": self.settings, "sheet": self.sheet, "made": self.made, "started": self.started, "ended": self.ended})
    }
    fn restore(v: &Value) -> Option<Job> {
        let text = |k: &str| v[k].as_str().unwrap_or("").to_string();
        Some(Job {
            id: v["id"].as_str().filter(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))?.to_string(),
            kind: ["cutscene", "illust"].into_iter().find(|k| v["kind"] == *k).unwrap_or("sprite"),
            title: text("title"),
            source: text("source"),
            motion: text("move"),
            looped: v["loop"].as_bool().unwrap_or(false),
            status: ["done", "error", "cancelled"].into_iter().find(|s| v["status"] == *s)?,
            message: text("message"),
            error: text("error"),
            percent: None,
            settings: v["settings"].clone(),
            sheet: v["sheet"].clone(),
            made: v["made"].clone(),
            started: v["started"].as_f64()?,
            ended: v["ended"].as_f64(),
            cancel: false,
            picture: None,
            asked: 0.0,
        })
    }
}

/// 어느 파이썬으로: Studio = 배경 지우기(BiRefNet), Video = 영상 붙이기(PyAV · H.264)
#[derive(Clone, Copy)]
enum Py {
    Studio,
    Video,
}

pub struct Anim {
    studio: Arc<Studio>,
    dir: PathBuf,
    state: PathBuf,
    jobs: Mutex<Vec<Job>>,
}

/// 영상 모델에 줄 말: 동작 + 더할 설명 + 게임 스프라이트답게 (카메라 고정 · 같은 자리)
pub fn compose(motion: &str, extra: &str) -> Result<String, String> {
    let act = match motion {
        "" => None,
        m => Some(MOVES.iter().find(|x| x.0 == m).ok_or_else(|| format!("move must be one of {}", MOVES.map(|x| x.0).join(", ")))?.2),
    };
    let extra = extra.trim();
    if act.is_none() && extra.is_empty() {
        return Err("give a move or a description of the motion".into());
    }
    let what = [act.map(|a| format!("The character {a}")), (!extra.is_empty()).then(|| extra.to_string())].into_iter().flatten().collect::<Vec<_>>().join(". ");
    Ok(format!(
        "{what}. 2D game character animation, full body always visible, the character stays in the center of the frame, same art style and colors as the first frame, static camera, no camera movement, plain flat grey background."
    ))
}

/// 컷신에 줄 말: 장면 설명 + 카메라 + 같은 그림체로
pub fn compose_cut(text: &str, camera: &str, from_picture: bool) -> Result<String, String> {
    let camera = if camera.is_empty() { "static" } else { camera };
    let cam = CAMERAS.iter().find(|c| c.0 == camera).ok_or_else(|| format!("camera must be one of {}", CAMERAS.map(|c| c.0).join(", ")))?;
    let text = text.trim().trim_end_matches('.');
    if text.is_empty() {
        return Err("describe what happens in the cutscene".into());
    }
    let look = if from_picture { " Same art style, characters and colors as the first frame." } else { "" };
    Ok(format!("Cinematic game cutscene. {text}. {}{look} Smooth natural motion, consistent characters.", cam.2))
}

/// 긴 컷신: 한 번에 만들 수 있는 것은 5초(121장)라, 구간을 이어 붙인다
pub const MAX_SECONDS: f64 = 30.0;
const PART_FRAMES: [u64; 3] = [49, 81, 121];

/// 구간 나누기: 길이(초)와 구간별 설명 → 구간마다 장 수. 구간 사이 한 장은 겹친다 (다음 구간의 첫 장 = 앞 구간의 끝 장)
pub fn split_parts(seconds: f64, scenes: usize) -> Result<Vec<u64>, String> {
    if !(2.0..=MAX_SECONDS).contains(&seconds) {
        return Err(format!("seconds must be 2-{MAX_SECONDS}"));
    }
    let n = if scenes > 0 { scenes } else { (seconds / 5.0).ceil() as usize };
    if n as f64 * 5.0 + 0.01 < seconds {
        return Err(format!("{n} scenes are at most {} s (5 s each); give more scenes or a shorter length", n * 5));
    }
    if n > 6 {
        return Err("at most 6 scenes".into());
    }
    // 구간 하나의 길이: 남은 초를 구간 수로 나눈 것 이상인 가장 짧은 장 수
    let each = seconds / n as f64;
    let f = *PART_FRAMES.iter().find(|&&f| (f - 1) as f64 / 24.0 + 0.05 >= each).unwrap_or(&121);
    Ok(vec![f; n])
}

/// 저장된 설정에서 구간 목록: (말, 장 수). 예전 작업(구간 없음)은 한 구간
fn plan_of(s: &Value) -> Vec<(String, u64)> {
    match s["parts"].as_array() {
        Some(p) if !p.is_empty() => p.iter().map(|x| (x["prompt"].as_str().unwrap_or("").to_string(), x["frames"].as_u64().unwrap_or(121))).collect(),
        _ => vec![(s["prompt"].as_str().unwrap_or("").to_string(), s["frames"].as_u64().unwrap_or(121))],
    }
}

fn frames_of(n: Option<u32>, cut: bool) -> Result<u32, String> {
    match n.unwrap_or(if cut { 121 } else { 33 }) {
        n @ (17 | 33 | 49 | 65 | 81) => Ok(n),
        n @ (97 | 121) if cut => Ok(n),
        _ if cut => Err("frames must be 17, 33, 49, 65, 81, 97 or 121 (24 per second, 121 = 5 s)".into()),
        _ => Err("frames must be 17, 33, 49, 65 or 81 (24 per second)".into()),
    }
}

fn size_of(n: Option<u32>) -> Result<u32, String> {
    match n.unwrap_or(480) {
        n if (256..=704).contains(&n) && n % 32 == 0 => Ok(n),
        _ => Err("size must be a multiple of 32 between 256 and 704".into()),
    }
}

/// 메모리에 여유가 있는 작은 작업은 빠르게, 큰 작업은 메모리를 아껴서.
/// 이 맥(36GB)에서 잰 값: 480×480×33장 = 빠르게 153초 · 19.7GB / 아껴서 218초 · 16GB, 832×480×121장 = 아껴서 1395초 · 24.2GB
fn speed(s: &Value) -> &'static str {
    let n = |k: &str| s[k].as_u64().unwrap_or(0);
    let tokens = ((n("frames").max(1) - 1) / 4 + 1) * (n("width") / 16) * (n("height") / 16);
    if tokens <= 12_000 { "--compile-transformer" } else { "--low-ram" }
}

/// mlx-gen 의 --json-events 한 줄의 단계 (start · denoise · decode · save · complete …)
fn phase(line: &str) -> Option<String> {
    serde_json::from_str::<Value>(line).ok()?["phase"].as_str().map(String::from)
}

/// mlx-gen 의 --json-events 한 줄에서 진행률(0-100)
fn progress(line: &str) -> Option<f64> {
    let v: Value = serde_json::from_str(line).ok()?;
    let step = v["step"].as_f64().or(v["current"].as_f64()).or(v["data"]["step"].as_f64())?;
    let total = v["total"].as_f64().or(v["total_steps"].as_f64()).or(v["steps"].as_f64()).or(v["data"]["total"].as_f64())?;
    (total > 0.0).then(|| (step / total * 100.0).clamp(0.0, 100.0))
}

impl Anim {
    pub fn new(studio: Arc<Studio>, state_dir: &Path) -> Arc<Self> {
        let dir = std::env::var_os("ANIM_2D_DIR").map(PathBuf::from).unwrap_or_else(|| std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default().join("anim2d"));
        let state = state_dir.join("anim2d");
        let jobs = std::fs::read(state.join("jobs.json")).ok().and_then(|b| serde_json::from_slice::<Vec<Value>>(&b).ok()).unwrap_or_default().iter().filter_map(Job::restore).collect();
        Arc::new(Anim { studio, dir, state, jobs: Mutex::new(jobs) })
    }

    fn mlxgen(&self) -> PathBuf {
        self.dir.join(".venv/bin/mlxgen")
    }

    pub fn installed(&self) -> bool {
        self.mlxgen().is_file()
    }

    fn folder(&self, id: &str) -> PathBuf {
        self.state.join(id)
    }

    pub fn busy(&self) -> Option<String> {
        self.jobs.lock().unwrap().iter().find(|j| j.working()).map(|j| format!("2D 애니메이션 '{}'", j.title))
    }

    pub fn list(&self) -> Vec<Value> {
        let list: Vec<Value> = self.jobs.lock().unwrap().iter().rev().map(|j| j.public(&self.folder(&j.id))).collect();
        list.into_iter().map(|mut v| { self.studio.mark_place(&mut v); v }).collect()
    }

    pub fn job(&self, id: &str) -> Option<Value> {
        let g = self.jobs.lock().unwrap();
        let j = if id.is_empty() { g.last() } else { g.iter().find(|j| j.id == id) }?;
        let mut v = j.public(&self.folder(&j.id));
        drop(g);
        self.studio.mark_place(&mut v);
        Some(v)
    }

    fn edit(&self, id: &str, f: impl FnOnce(&mut Job)) {
        if let Some(j) = self.jobs.lock().unwrap().iter_mut().find(|j| j.id == id) {
            f(j);
        }
    }

    fn save(&self) {
        let list: Vec<Value> = self.jobs.lock().unwrap().iter().filter(|j| !j.active()).map(Job::saved).collect();
        let r = std::fs::create_dir_all(&self.state).and_then(|_| std::fs::write(self.state.join("jobs.json"), json!(list).to_string()));
        if let Err(e) = r {
            tracing::warn!("2D 작업 목록을 저장하지 못함: {e}");
        }
    }

    fn cancelled(&self, id: &str) -> bool {
        self.studio.cancel_2d.load(Ordering::SeqCst) || self.jobs.lock().unwrap().iter().any(|j| j.id == id && j.cancel)
    }

    /// 모드 전환 화면에 보일 상태
    pub fn status(&self) -> Value {
        json!({"installed": self.installed(), "model": MODEL, "busy": self.busy(), "model_ready": self.model_ready(),
               "image_model": IMAGE_MODEL, "image_ready": image_model_ready(), "draft_ready": lightning_path().is_some()})
    }

    /// 모델 파일을 받아 두었나 (Hugging Face 캐시)
    fn model_ready(&self) -> bool {
        let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
        let hub = std::env::var_os("HF_HOME").map(|h| PathBuf::from(h).join("hub")).unwrap_or_else(|| home.join(".cache/huggingface/hub"));
        let snaps = hub.join(format!("models--{}", MODEL.replace('/', "--"))).join("snapshots");
        std::fs::read_dir(snaps).ok().into_iter().flatten().flatten().any(|e| e.path().join("transformer").is_dir())
    }

    pub fn submit(self: &Arc<Self>, req: AnimReq) -> Result<Value, String> {
        if !self.installed() {
            return Err(format!("the 2D animation engine (mlx-gen) is not installed at {}", self.dir.display()));
        }
        let cut = match req.kind.as_str() {
            "" | "sprite" => false,
            "cutscene" => true,
            "illust" => return self.submit_illust(req),
            _ => return Err("kind must be sprite, cutscene or illust".into()),
        };
        let picture = match req.image_id.as_str() {
            "" => None,
            i => Some(self.studio.upload_path(i).ok_or("unknown image_id (upload the picture again)")?),
        };
        if req.prompt.chars().count() > 1000 {
            return Err("the description is too long (at most 1000 characters)".into());
        }
        let after = match req.from_job.as_str() {
            "" => None,
            f => {
                let g = self.jobs.lock().unwrap();
                let j = g.iter().find(|j| j.id == f).ok_or("no such cutscene to continue")?;
                if !cut || j.kind != "cutscene" || j.status != "done" {
                    return Err("only a finished cutscene can be continued (kind=cutscene)".into());
                }
                Some(j.settings.clone())
            }
        };
        if after.is_some() && picture.is_some() {
            return Err("give a picture or a cutscene to continue, not both".into());
        }
        if !cut && picture.is_none() {
            return Err("a sprite animation needs a picture of the character".into());
        }
        let (prompt, width, height) = if cut {
            // 이어 만들 때는 화면을 앞부분과 같게
            let shape = match &after {
                Some(a) => SHAPES.iter().find(|x| x.2 as u64 == a["width"].as_u64().unwrap_or(0) && x.3 as u64 == a["height"].as_u64().unwrap_or(0)).unwrap_or(&SHAPES[0]),
                None => SHAPES.iter().find(|x| x.0 == if req.shape.is_empty() { "wide" } else { req.shape.as_str() }).ok_or_else(|| format!("shape must be one of {}", SHAPES.map(|x| x.0).join(", ")))?,
            };
            (String::new(), shape.2, shape.3)
        } else {
            let size = size_of(req.size)?;
            (compose(&req.motion, &req.prompt)?, size, size)
        };
        let looped = !cut && req.looped.unwrap_or_else(|| MOVES.iter().any(|m| m.0 == req.motion && m.3));
        // 컷신 구간: 길이(seconds)나 구간별 설명(scenes)이 있으면 5초씩 나눠 이어 만든다
        let scenes: Vec<String> = req.scenes.iter().map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect();
        if scenes.iter().any(|x| x.chars().count() > 1000) {
            return Err("each scene is at most 1000 characters".into());
        }
        let parts: Vec<(String, u64)> = if cut {
            let lens = if req.seconds.is_some() || !scenes.is_empty() {
                split_parts(req.seconds.unwrap_or(5.0 * scenes.len() as f64), scenes.len())?
            } else {
                vec![frames_of(req.frames, cut)? as u64]
            };
            let base = if req.prompt.trim().is_empty() { scenes.first().cloned().unwrap_or_default() } else { req.prompt.clone() };
            let first_pic = picture.is_some() || after.is_some();
            lens.iter().enumerate().map(|(i, f)| {
                let text = match scenes.get(i) {
                    Some(x) => x.clone(),
                    None if i > 0 => format!("The same shot continues: {}", base.trim()),
                    None => base.clone(),
                };
                compose_cut(&text, &req.camera, first_pic || i > 0).map(|p| (p, *f))
            }).collect::<Result<_, _>>()?
        } else {
            vec![(compose(&req.motion, &req.prompt)?, frames_of(req.frames, cut)? as u64)]
        };
        let prompt = if cut { parts[0].0.clone() } else { prompt };
        let frames = parts.iter().map(|p| p.1).sum::<u64>() - (parts.len() as u64 - 1);
        let steps = req.steps.unwrap_or(25);
        if !(4..=50).contains(&steps) {
            return Err("steps must be 4-50".into());
        }
        let sheet = req.sheet.check()?;
        let mut seed = [0u8; 4];
        let _ = getrandom::fill(&mut seed);
        let seed = req.seed.unwrap_or(u32::from_le_bytes(seed) as u64 >> 1);
        let title = match req.name.trim() {
            "" if !req.from_job.is_empty() => self.jobs.lock().unwrap().iter().find(|j| j.id == req.from_job).map(|j| format!("{} (이어서)", j.title)).unwrap_or_default(),
            "" if cut => take(if req.prompt.trim().is_empty() { scenes.first().map(String::as_str).unwrap_or("") } else { req.prompt.trim() }, 30),
            "" => MOVES.iter().find(|m| m.0 == req.motion).map_or("animation".to_string(), |m| m.1.split(' ').next().unwrap_or("").to_string()),
            n => take(n, 60),
        };
        let id = new_id();
        let job = Job {
            id: id.clone(), kind: if cut { "cutscene" } else { "sprite" }, title, source: take(&req.source, 60), motion: if cut { String::new() } else { req.motion.clone() }, looped,
            status: "queued", message: "대기 중".into(), error: String::new(), percent: None,
            settings: json!({"prompt": prompt, "frames": frames, "width": width, "height": height, "steps": steps, "seed": seed, "camera": if cut { req.camera.as_str() } else { "" },
                             "description": take(req.prompt.trim(), 1000), "from_job": req.from_job, "from_picture": picture.is_some(),
                             "seconds": ((frames as f64 - 1.0) / 24.0 * 10.0).round() / 10.0,
                             "parts": if cut { json!(parts.iter().map(|(p, f)| json!({"prompt": p, "frames": f})).collect::<Vec<_>>()) } else { Value::Null }}),
            sheet: if cut { Value::Null } else { sheet }, made: Value::Null, started: now_secs(), ended: None, cancel: false,
            picture: picture.clone(), asked: now_secs(),
        };
        Ok(self.push(job))
    }

    /// 일러스트: 글(과 그림) → 시안 1-4장
    fn submit_illust(self: &Arc<Self>, req: AnimReq) -> Result<Value, String> {
        if !image_model_ready() {
            return Err(format!("the illustration model ({IMAGE_MODEL}) is not downloaded yet"));
        }
        if req.prompt.chars().count() > 2000 || req.avoid.chars().count() > 500 {
            return Err("the description is too long (prompt at most 2000 characters, avoid at most 500)".into());
        }
        let picture = match req.image_id.as_str() {
            "" => None,
            i => Some(self.studio.upload_path(i).ok_or("unknown image_id (upload the picture again)")?),
        };
        let usage = if req.usage.is_empty() { "free" } else { req.usage.as_str() };
        let (prompt, negative) = compose_picture(&req.prompt, usage, &req.style, &req.avoid)?;
        let (width, height) = picture_size(&req.shape, usage, req.width, req.height)?;
        let q = QUALITIES.iter().find(|x| x.0 == if req.quality.is_empty() { "draft" } else { req.quality.as_str() }).ok_or_else(|| format!("quality must be one of {}", QUALITIES.map(|x| x.0).join(", ")))?;
        if q.4 && lightning_path().is_none() {
            return Err("the fast draft add-on (Lightning LoRA) is not downloaded; use quality=high".into());
        }
        let steps = req.steps.unwrap_or(q.2);
        if !(4..=80).contains(&steps) {
            return Err("steps must be 4-80".into());
        }
        let count = req.count.unwrap_or(1);
        if !(1..=MAX_IMAGES).contains(&count) {
            return Err(format!("count must be 1-{MAX_IMAGES}"));
        }
        let strength = req.strength.unwrap_or(0.6);
        if picture.is_some() && !(0.1..=1.0).contains(&strength) {
            return Err("strength must be 0.1-1.0".into());
        }
        let cutout = req.cutout.unwrap_or_else(|| USES.iter().any(|u| u.0 == usage && u.3));
        let mut seed = [0u8; 4];
        let _ = getrandom::fill(&mut seed);
        let seed = req.seed.unwrap_or((u32::from_le_bytes(seed) >> 8) as u64);
        let title = match req.name.trim() {
            "" => take(req.prompt.trim(), 30),
            n => take(n, 60),
        };
        let id = new_id();
        let job = Job {
            id: id.clone(), kind: "illust", title, source: take(&req.source, 60), motion: String::new(), looped: false,
            status: "queued", message: "대기 중".into(), error: String::new(), percent: None,
            settings: json!({"prompt": prompt, "negative": negative, "description": take(req.prompt.trim(), 2000), "avoid": take(req.avoid.trim(), 500), "use": usage,
                             "style": if req.style.is_empty() { "anime" } else { req.style.as_str() }, "quality": q.0,
                             "width": width, "height": height, "steps": steps, "guidance": q.3, "lightning": q.4, "seed": seed, "count": count,
                             "cutout": cutout, "from_picture": picture.is_some(), "strength": if picture.is_some() { json!(strength) } else { Value::Null }}),
            sheet: Value::Null, made: Value::Null, started: now_secs(), ended: None, cancel: false,
            picture: picture.clone(), asked: now_secs(),
        };
        Ok(self.push(job))
    }

    /// 새 작업을 목록과 줄에 넣고 돌린다
    fn push(self: &Arc<Self>, job: Job) -> Value {
        let id = job.id.clone();
        let picture = job.picture.clone();
        {
            let mut g = self.jobs.lock().unwrap();
            if g.len() >= KEEP_JOBS {
                // 끝난 것 중 가장 오래된 것을 뺀다
                let at = g.iter().position(|j| !j.active()).unwrap_or(0);
                let old = g.remove(at);
                let _ = std::fs::remove_dir_all(self.folder(&old.id));
            }
            g.push(job);
            self.studio.enqueue(&id);
        }
        let out = self.job(&id).unwrap_or(Value::Null);
        self.save_pending();
        self.start(id, picture);
        out
    }

    /// 줄에 선 2D 작업 하나를 돌린다
    fn start(self: &Arc<Self>, id: String, picture: Option<PathBuf>) {
        let me = self.clone();
        tokio::spawn(async move {
            let own = || me.jobs.lock().unwrap().iter().any(|j| j.id == id && j.cancel);
            let turn = me.studio.wait_turn(&id, own).await;
            let r = match &turn {
                Ok(_) => {
                    // 차례가 왔다: 이제부터 2D 가 메모리를 쓴다
                    me.studio.busy_2d.store(true, Ordering::SeqCst);
                    me.studio.cancel_2d.store(false, Ordering::SeqCst);
                    me.edit(&id, |j| (j.status, j.message, j.started) = ("preparing", "준비 중".into(), now_secs()));
                    me.run(&id, picture.as_deref()).await
                }
                Err(e) => Err(e.clone()),
            };
            me.edit(&id, |j| {
                j.ended = Some(now_secs());
                j.percent = None;
                match &r {
                    Ok(()) => (j.status, j.message) = ("done", "완료".into()),
                    Err(_) if j.cancel || me.studio.cancel_2d.load(Ordering::SeqCst) => (j.status, j.message) = ("cancelled", "취소했습니다".into()),
                    Err(e) => (j.status, j.error) = ("error", e.clone()),
                }
            });
            if turn.is_ok() {
                me.studio.busy_2d.store(false, Ordering::SeqCst);
            }
            me.save();
            me.save_pending();
            drop(turn);
            tracing::info!("[2D] {id} {}", r.as_ref().err().map(String::as_str).unwrap_or("완료"));
        });
    }

    /// 끝나지 않은 2D 작업을 적어 둔다: data/anim2d/pending.json
    fn save_pending(&self) {
        let list: Vec<Value> = self.jobs.lock().unwrap().iter().filter(|j| j.active() && !j.cancel)
            .map(|j| json!({"job": j.saved(), "picture": j.picture, "asked": j.asked})).collect();
        let r = std::fs::create_dir_all(&self.state).and_then(|_| std::fs::write(self.state.join("pending.json"), json!(list).to_string()));
        if let Err(e) = r {
            tracing::warn!("2D 대기 목록을 저장하지 못함: {e}");
        }
    }

    /// 서버를 다시 켠 뒤 적어 둔 2D 작업을 대기 상태로 되살린다 (studio::resume_queue 가 줄에 세운다)
    pub fn restore_pending(&self) -> Vec<(f64, String)> {
        let list: Vec<Value> = std::fs::read_to_string(self.state.join("pending.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        let mut out = Vec::new();
        let mut g = self.jobs.lock().unwrap();
        for e in list {
            let mut v = e["job"].clone();
            v["status"] = json!("done");
            let Some(mut job) = Job::restore(&v) else { continue };
            if g.iter().any(|j| j.id == job.id) {
                continue;
            }
            job.picture = e["picture"].as_str().map(PathBuf::from);
            job.asked = e["asked"].as_f64().unwrap_or(job.started);
            (job.status, job.message, job.ended, job.made) = ("queued", "대기 중 (서버를 다시 켜서 줄을 다시 섰습니다)".into(), None, Value::Null);
            out.push((job.asked, job.id.clone()));
            g.push(job);
        }
        out
    }

    pub fn start_restored(self: &Arc<Self>, ids: &[String]) {
        for id in ids {
            let picture = self.jobs.lock().unwrap().iter().find(|j| j.id == *id).and_then(|j| j.picture.clone());
            self.start(id.clone(), picture);
        }
    }

    async fn run(self: &Arc<Self>, id: &str, picture: Option<&Path>) -> Result<(), String> {
        let dir = self.folder(id);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let job = self.jobs.lock().unwrap().iter().find(|j| j.id == id).cloned().ok_or("job not found")?;
        let s = &job.settings;
        let cut = job.kind == "cutscene";
        let prep = dir.join("picture.png");
        if job.kind == "illust" {
            if let Some(p) = picture {
                std::fs::copy(p, &prep).map_err(|e| e.to_string())?;
            }
            self.edit(id, |j| j.message = "Qwen4 를 내리는 중".into());
            self.studio.free_memory().await?;
            if self.cancelled(id) {
                return Err("cancelled".into());
            }
            self.edit(id, |j| j.status = "running");
            return self.paint(id, &job, picture.map(|_| prep.as_path())).await;
        }
        let video_of = |d: &Path| if d.join("full.mp4").is_file() { d.join("full.mp4") } else { d.join("clip.mp4") };
        let before = s["from_job"].as_str().filter(|f| !f.is_empty()).map(|f| video_of(&self.folder(f)));
        if let Some(prev) = &before {
            self.edit(id, |j| j.message = "앞 장면의 마지막 프레임을 꺼내는 중".into());
            self.python(id, Py::Video, &["last", &prev.to_string_lossy(), &prep.to_string_lossy(), "{}"]).await?;
        } else if let Some(p) = picture {
            if cut {
                std::fs::copy(p, &prep).map_err(|e| e.to_string())?;
            } else {
                self.edit(id, |j| j.message = "캐릭터 그림을 준비하는 중 (배경 지우기)".into());
                self.python(id, Py::Studio, &["prep", &p.to_string_lossy(), &prep.to_string_lossy(), &json!({"size": s["width"]}).to_string()]).await?;
            }
        }
        self.edit(id, |j| j.message = "Qwen4 를 내리는 중".into());
        self.studio.free_memory().await?;
        if self.cancelled(id) {
            return Err("cancelled".into());
        }
        self.edit(id, |j| j.status = "running");
        let clip = dir.join("clip.mp4");
        if !cut {
            let frames = s["frames"].as_u64().unwrap_or(33);
            self.generate(id, &job, Some(&prep), s["prompt"].as_str().unwrap_or(""), frames, &clip, (0, 1)).await?;
            self.edit(id, |j| (j.percent, j.message) = (None, "배경을 지우고 스프라이트 시트를 만드는 중".into()));
            return self.sheet_now(id).await;
        }
        // 컷신: 구간마다 만들고, 다음 구간은 앞 구간의 마지막 장면에서 시작해 full.mp4 로 잇는다
        let parts = plan_of(s);
        let n = parts.len();
        let mut start = prep.is_file().then(|| prep.clone());
        let full = dir.join("full.mp4");
        for (i, (prompt, frames)) in parts.iter().enumerate() {
            let out = if i == 0 { clip.clone() } else { dir.join(format!("part_{:02}.mp4", i + 1)) };
            self.generate(id, &job, start.as_deref(), prompt, *frames, &out, (i, n)).await?;
            let prev = if i == 0 { before.clone() } else { Some(if full.is_file() { full.clone() } else { clip.clone() }) };
            self.edit(id, |j| j.message = if n > 1 { format!("{}/{n} 구간을 잇는 중", i + 1) } else { "표지 그림을 만드는 중".into() });
            let opt = json!({"prev": prev.map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(), "poster": i == 0});
            let mut made = self.python(id, Py::Video, &["cut", &out.to_string_lossy(), &dir.to_string_lossy(), &opt.to_string()]).await?;
            if i + 1 < n {
                let last = dir.join(format!("last_{:02}.png", i + 1));
                self.python(id, Py::Video, &["last", &out.to_string_lossy(), &last.to_string_lossy(), "{}"]).await?;
                start = Some(last);
            }
            if n > 1 {
                made["parts_done"] = json!(i + 1);
            }
            let m = made.clone();
            self.edit(id, |j| j.made = m);
        }
        Ok(())
    }

    /// 영상 한 구간을 만든다. part = (몇 번째, 모두 몇 개): 진행률을 전체에 맞춘다
    #[allow(clippy::too_many_arguments)]
    async fn generate(&self, id: &str, job: &Job, start: Option<&Path>, prompt: &str, frames: u64, out: &Path, part: (usize, usize)) -> Result<(), String> {
        let s = &job.settings;
        let cut = job.kind == "cutscene";
        let (i, n) = part;
        let head = if n > 1 { format!("{}/{n} 구간 ", i + 1) } else { String::new() };
        self.edit(id, |j| j.message = format!("{head}영상을 만드는 중 (모델 읽기)"));
        let num = |k: &str| s[k].as_u64().unwrap_or(0).to_string();
        let mut one = s.clone();
        one["frames"] = json!(frames);
        let mut cmd = Command::new(self.mlxgen());
        cmd.args(["generate", "--model", MODEL]);
        if let Some(p) = start {
            // 5B 는 끝 장면 지정(--last-image)이 없어 반복은 후처리에서 맞춘다. 컷신 그림은 화면에 맞게 가운데를 자른다
            cmd.args(["--task", "image-to-video", "--canvas-policy", "exact-resize", "--resize-mode", "crop", "--image-path"]).arg(p);
        } else {
            cmd.args(["--task", "text-to-video"]);
        }
        cmd.args(["--prompt", prompt, "--negative-prompt", if cut { CUT_NEGATIVE } else { NEGATIVE }])
            .args(["--width", &num("width"), "--height", &num("height"), "--frames", &frames.to_string(), "--fps", "24", "--steps", &num("steps"), "--seed", &num("seed")])
            .args(["--guidance", "5", "--flow-shift", if cut { "5" } else { "3" }, speed(&one), "--json-events", "--no-progress", "--replace", "--output"])
            .arg(out);
        let whole = |p: f64| ((i as f64 + p / 100.0) / n as f64 * 100.0).clamp(0.0, 100.0);
        let on = |l: &str| match phase(l).as_deref() {
            Some("denoise") => if let Some(p) = progress(l) {
                self.edit(id, |j| (j.percent, j.message) = (Some(whole(p)), format!("{head}영상을 만드는 중 {}%", p.round())));
            },
            Some("decode" | "convert" | "generated" | "save") => self.edit(id, |j| (j.percent, j.message) = (Some(whole(100.0)), format!("{head}영상을 마무리하는 중"))),
            _ => {}
        };
        self.mlx_run(id, cmd, on, &format!("{head}영상")).await?;
        if !out.is_file() {
            return Err(format!("{head}영상을 만들지 못했습니다 (파일이 없음)"));
        }
        Ok(())
    }

    /// mlx-gen 을 돌리며 --json-events 한 줄마다 on 을 부른다. 취소 · 시간 초과면 끈다
    async fn mlx_run(&self, id: &str, mut cmd: Command, mut on: impl FnMut(&str), what: &str) -> Result<(), String> {
        cmd.current_dir(&self.dir).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        let mut child = cmd.spawn().map_err(|e| format!("{what} 모델을 시작하지 못함: {e}"))?;
        let mut lines = BufReader::new(child.stdout.take().ok_or("no output")?).lines();
        let err = child.stderr.take().map(|e| tokio::spawn(async move {
            let mut tail = Vec::new();
            let mut l = BufReader::new(e).lines();
            while let Ok(Some(line)) = l.next_line().await {
                tail.push(line);
                if tail.len() > 40 {
                    tail.remove(0);
                }
            }
            tail.join("\n")
        }));
        let started = std::time::Instant::now();
        let finished = loop {
            tokio::select! {
                line = lines.next_line() => match line {
                    Ok(Some(l)) => on(&l),
                    _ => break true,
                },
                _ = tokio::time::sleep(Duration::from_millis(500)) => {
                    if self.cancelled(id) || started.elapsed() > MAKE_TIMEOUT { break false; }
                }
            }
        };
        if !finished {
            let _ = child.kill().await;
            return Err(if self.cancelled(id) { "cancelled".into() } else { format!("{what}을 만드는 데 너무 오래 걸립니다") });
        }
        let status = child.wait().await.map_err(|e| e.to_string())?;
        let tail = match err {
            Some(h) => h.await.unwrap_or_default(),
            None => String::new(),
        };
        if !status.success() {
            let why = tail.lines().rev().find(|l| l.contains("Error") || l.contains("error")).or(tail.lines().last()).unwrap_or("알 수 없는 오류");
            return Err(format!("{what}을 만들지 못했습니다: {}", take(why, 300)));
        }
        Ok(())
    }

    /// 일러스트: 모델을 한 번 올려 씨앗만 바꿔 count 장을 그리고, 바라면 배경을 지운다
    async fn paint(&self, id: &str, job: &Job, source: Option<&Path>) -> Result<(), String> {
        let s = &job.settings;
        let dir = self.folder(id);
        let count = s["count"].as_u64().unwrap_or(1).clamp(1, MAX_IMAGES as u64);
        let seed = s["seed"].as_u64().unwrap_or(0);
        let seeds: Vec<String> = (0..count).map(|k| (seed + k).to_string()).collect();
        let num = |k: &str| s[k].as_u64().unwrap_or(0).to_string();
        let mut cmd = Command::new(self.mlxgen());
        cmd.args(["generate", "--model", IMAGE_MODEL]);
        match source {
            Some(p) => {
                cmd.args(["--task", "image-to-image", "--i2i-mode", "latent", "--canvas-policy", "exact-resize", "--resize-mode", "crop", "--image-path"]).arg(p);
                cmd.args(["--image-strength", &s["strength"].as_f64().unwrap_or(0.6).to_string()]);
            }
            None => {
                cmd.args(["--task", "text-to-image"]);
            }
        }
        cmd.args(["--prompt", s["prompt"].as_str().unwrap_or(""), "--negative-prompt", s["negative"].as_str().unwrap_or("")])
            .args(["--width", &num("width"), "--height", &num("height"), "--steps", &num("steps"), "--guidance", &s["guidance"].as_f64().unwrap_or(4.0).to_string()])
            .arg("--seed").args(&seeds)
            .args(["--json-events", "--no-progress", "--replace", "--output"])
            .arg(dir.join("raw_{seed}.png"));
        if s["lightning"] == true {
            let lora = lightning_path().ok_or("the Lightning LoRA is missing")?;
            cmd.arg("--lora-paths").arg(lora).args(["--lora-scales", "1.0"]);
        }
        let mut k = 0usize;
        let mut last = 0.0f64;
        let n = count as f64;
        self.edit(id, |j| j.message = "그림 모델을 읽는 중".into());
        let on = |l: &str| match phase(l).as_deref() {
            Some("denoise") => if let Some(p) = progress(l) {
                // 다음 장으로 넘어가면 진행률이 다시 0 부터
                if p + 1.0 < last {
                    k += 1;
                }
                last = p;
                let at = (k as f64).min(n - 1.0);
                self.edit(id, |j| (j.percent, j.message) = (Some(((at + p / 100.0) / n * 100.0).clamp(0.0, 100.0)), format!("그리는 중 {}/{count}장 {}%", at as u64 + 1, p.round())));
            },
            Some("decode" | "save") => self.edit(id, |j| j.message = format!("{}/{count}장 마무리하는 중", (k as u64 + 1).min(count))),
            _ => {}
        };
        self.mlx_run(id, cmd, on, "그림").await?;
        // raw_<씨앗>.png → image_1.png …
        let mut images = Vec::new();
        for (i, sd) in seeds.iter().enumerate() {
            let raw = dir.join(format!("raw_{sd}.png"));
            let name = format!("image_{}.png", i + 1);
            if raw.is_file() {
                std::fs::rename(&raw, dir.join(&name)).map_err(|e| e.to_string())?;
                images.push(json!({"file": name, "seed": sd.parse::<u64>().unwrap_or(0)}));
            }
        }
        if images.is_empty() {
            return Err("그림을 만들지 못했습니다 (파일이 없음)".into());
        }
        let mut made = json!({"images": images, "count": images.len(), "size": [s["width"], s["height"]]});
        if s["cutout"] == true {
            self.edit(id, |j| (j.percent, j.message) = (None, "배경을 지우는 중".into()));
            let ins: Vec<String> = (1..=images.len()).map(|i| dir.join(format!("image_{i}.png")).to_string_lossy().into_owned()).collect();
            let outs: Vec<String> = (1..=images.len()).map(|i| dir.join(format!("cutout_{i}.png")).to_string_lossy().into_owned()).collect();
            match self.python(id, Py::Studio, &["cutout", &ins.join("|"), &outs.join("|"), "{}"]).await {
                Ok(v) => made["cutouts"] = v["cutouts"].clone(),
                Err(e) if e == "cancelled" => return Err(e),
                Err(e) => made["cutout_error"] = json!(e),
            }
        }
        self.edit(id, |j| j.made = made);
        Ok(())
    }

    /// anim_post.py 를 돌린다. 마지막 줄의 JSON 을 돌려준다
    async fn python(&self, id: &str, py: Py, args: &[&str]) -> Result<Value, String> {
        let bin = match py {
            Py::Studio => self.studio.dir().join(".venv/bin/python"),
            Py::Video => self.dir.join(".venv/bin/python"),
        };
        let run = Command::new(bin)
            .args(["-c", POST_PY]).arg(self.studio.dir()).args(args)
            .env("OMP_NUM_THREADS", "4")
            .stdin(Stdio::null()).kill_on_drop(true).output();
        let o = tokio::time::timeout(Duration::from_secs(900), run).await.map_err(|_| "시간 초과".to_string())?.map_err(|e| e.to_string())?;
        if self.cancelled(id) {
            return Err("cancelled".into());
        }
        let out = String::from_utf8_lossy(&o.stdout);
        match out.lines().rev().find_map(|l| serde_json::from_str::<Value>(l).ok().filter(Value::is_object)) {
            Some(v) if o.status.success() => Ok(v),
            _ => {
                let e = String::from_utf8_lossy(&o.stderr);
                Err(match () {
                    _ if e.contains("EMPTY") => "그림에서 캐릭터를 찾지 못했습니다 (배경을 지웠더니 아무것도 남지 않음)".into(),
                    _ if e.contains("NO_FRAMES") => "영상에 프레임이 없습니다".into(),
                    _ => take(e.trim().lines().last().unwrap_or("알 수 없는 오류"), 300),
                })
            }
        }
    }

    async fn sheet_now(&self, id: &str) -> Result<(), String> {
        let job = self.jobs.lock().unwrap().iter().find(|j| j.id == id).cloned().ok_or("job not found")?;
        let dir = self.folder(id);
        let mut opt = job.sheet.clone();
        opt["loop"] = json!(job.looped);
        let _ = std::fs::remove_dir_all(dir.join("frames"));
        let made = self.python(id, Py::Studio, &["post", &dir.join("clip.mp4").to_string_lossy(), &dir.to_string_lossy(), &opt.to_string()]).await?;
        self.edit(id, |j| j.made = made);
        Ok(())
    }

    /// 영상은 그대로 두고 시트만 다시 (장 수 · 칸 크기 · 픽셀아트)
    pub async fn resheet(&self, id: &str, req: SheetReq) -> Result<Value, String> {
        let sheet = req.check()?;
        let old = {
            let mut g = self.jobs.lock().unwrap();
            let j = g.iter_mut().find(|j| j.id == id).ok_or("no such 2D animation")?;
            if j.active() {
                return Err("the animation is still being made".into());
            }
            if j.kind == "cutscene" {
                return Err("a cutscene has no sprite sheet".into());
            }
            if !self.folder(id).join("clip.mp4").is_file() {
                return Err("that animation has no video".into());
            }
            (std::mem::replace(&mut j.sheet, sheet), std::mem::replace(&mut j.status, "running"), std::mem::take(&mut j.message))
        };
        self.edit(id, |j| j.message = "스프라이트 시트를 다시 만드는 중".into());
        let r = self.sheet_now(id).await;
        self.edit(id, |j| {
            j.status = if r.is_ok() || old.1 == "done" { "done" } else { old.1 };
            j.message = if r.is_ok() { "완료".into() } else { old.2.clone() };
            if r.is_err() {
                j.sheet = old.0.clone();
            }
        });
        self.save();
        r.map(|_| self.job(id).unwrap_or(Value::Null))
    }

    pub fn cancel(&self, id: &str) -> Result<Value, String> {
        let mut found = false;
        self.edit(id, |j| {
            if j.active() {
                (j.cancel, found) = (true, true);
                j.message = "취소하는 중".into();
            }
        });
        if !found {
            return Err("this 2D animation is not running".into());
        }
        Ok(self.job(id).unwrap_or(Value::Null))
    }

    pub fn delete(&self, id: &str) -> Result<(), String> {
        {
            let mut g = self.jobs.lock().unwrap();
            let j = g.iter().find(|j| j.id == id).ok_or("no such 2D animation")?;
            if j.active() {
                return Err("stop it first".into());
            }
            g.retain(|j| j.id != id);
        }
        let _ = std::fs::remove_dir_all(self.folder(id));
        self.save();
        Ok(())
    }

    fn file(&self, id: &str, name: &str) -> Option<(PathBuf, &'static str, String)> {
        let (n, mime) = FILES.iter().find(|(n, _)| *n == name)?;
        let title = self.jobs.lock().unwrap().iter().find(|j| j.id == id)?.title.clone();
        let p = self.folder(id).join(n);
        let stem = crate::util::safe_file(&title);
        let out = match *n {
            "picture.png" => format!("{stem}_picture.png"),
            other => format!("{stem}_{other}"),
        };
        p.is_file().then_some((p, mime, out))
    }

    /// 끝난 작업의 시트 그림 (MCP 로 보여 줄 만큼 작을 때만)
    pub fn sheet_bytes(&self, id: &str) -> Option<Vec<u8>> {
        let id = if id.is_empty() { self.jobs.lock().unwrap().last()?.id.clone() } else { id.to_string() };
        let dir = self.folder(&id);
        let p = ["sheet.png", "cutout_1.png", "image_1.png"].iter().map(|n| dir.join(n)).find(|p| p.is_file())?;
        std::fs::metadata(&p).ok().filter(|m| m.len() < 4 * 1024 * 1024)?;
        std::fs::read(p).ok()
    }

    /// 여러 장의 프레임 (PNG 이름 순서대로)
    fn frame(&self, id: &str, n: &str) -> Option<PathBuf> {
        let ok = n.len() == 13 && n.starts_with("frame_") && n.ends_with(".png") && n[6..9].bytes().all(|b| b.is_ascii_digit());
        let p = self.folder(id).join("frames").join(n);
        (ok && self.jobs.lock().unwrap().iter().any(|j| j.id == id) && p.is_file()).then_some(p)
    }
}

// ---- HTTP ---------------------------------------------------------------------------
fn bad(code: u16, msg: String) -> Response {
    ApiError::new(code, msg).into_response()
}

async fn create(State(s): State<AppState>, b: Bytes) -> Response {
    #[derive(Deserialize)]
    struct Inline {
        #[serde(default)]
        image_base64: String,
    }
    let mut req: AnimReq = match serde_json::from_slice(&b) {
        Ok(r) => r,
        Err(e) => return bad(422, format!("잘못된 요청: {e}")),
    };
    let image = serde_json::from_slice::<Inline>(&b).map(|i| i.image_base64).unwrap_or_default();
    if !image.is_empty() {
        let st = s.studio.clone();
        match tokio::task::spawn_blocking(move || st.save_base64(&image)).await.map_err(|e| e.to_string()).and_then(|x| x) {
            Ok(id) => req.image_id = id,
            Err(e) => return bad(422, e),
        }
    }
    if req.source.is_empty() {
        req.source = "web".into();
    }
    match s.anim.submit(req) {
        Ok(v) => (StatusCode::ACCEPTED, Json(v)).into_response(),
        Err(e) => bad(409, e),
    }
}

async fn send(path: &Path, mime: &str, name: &str) -> Response {
    match tokio::fs::read(path).await {
        Ok(b) => {
            let name: String = name.bytes().map(|c| if c.is_ascii_alphanumeric() || b"._-".contains(&c) { (c as char).to_string() } else { format!("%{c:02X}") }).collect();
            ([(header::CONTENT_TYPE, mime.to_string()), (header::CONTENT_DISPOSITION, format!("inline; filename*=UTF-8''{name}"))], b).into_response()
        }
        Err(e) => bad(404, e.to_string()),
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/anim2d/moves", get(|| async { Json(json!({
            "moves": MOVES.map(|m| json!({"id": m.0, "label": m.1, "loop": m.3})),
            "shapes": SHAPES.map(|m| json!({"id": m.0, "label": m.1, "width": m.2, "height": m.3})),
            "cameras": CAMERAS.map(|m| json!({"id": m.0, "label": m.1})),
            "picture_shapes": PICTURE_SHAPES.map(|m| json!({"id": m.0, "label": m.1, "width": m.2, "height": m.3})),
            "uses": USES.map(|m| json!({"id": m.0, "label": m.1, "cutout": m.3, "shape": m.4})),
            "styles": STYLES.map(|m| json!({"id": m.0, "label": m.1})),
            "qualities": QUALITIES.map(|m| json!({"id": m.0, "label": m.1, "steps": m.2})),
            "image_ready": image_model_ready(), "draft_ready": lightning_path().is_some(),
        })) }))
        .route(
            "/api/anim2d/jobs",
            get(|State(s): State<AppState>| async move { Json(json!({"jobs": s.anim.list(), "installed": s.anim.installed()})) }).post(create),
        )
        .route(
            "/api/anim2d/jobs/{id}",
            get(|State(s): State<AppState>, UrlPath(id): UrlPath<String>| async move { s.anim.job(&id).map(|v| Json(v).into_response()).unwrap_or_else(|| bad(404, "없는 작업".into())) }),
        )
        .route(
            "/api/anim2d/jobs/{id}/cancel",
            post(|State(s): State<AppState>, UrlPath(id): UrlPath<String>| async move { s.anim.cancel(&id).map(|v| Json(v).into_response()).unwrap_or_else(|e| bad(409, e)) }),
        )
        .route(
            "/api/anim2d/jobs/{id}/delete",
            post(|State(s): State<AppState>, UrlPath(id): UrlPath<String>| async move {
                s.anim.delete(&id).map(|_| Json(json!({"deleted": true})).into_response()).unwrap_or_else(|e| bad(409, e))
            }),
        )
        .route(
            "/api/anim2d/jobs/{id}/sheet",
            post(|State(s): State<AppState>, UrlPath(id): UrlPath<String>, b: Bytes| async move {
                match serde_json::from_slice::<SheetReq>(&b) {
                    Ok(r) => s.anim.resheet(&id, r).await.map(|v| Json(v).into_response()).unwrap_or_else(|e| bad(409, e)),
                    Err(e) => bad(422, format!("잘못된 요청: {e}")),
                }
            }),
        )
        .route(
            "/api/anim2d/jobs/{id}/files/{name}",
            get(|State(s): State<AppState>, UrlPath((id, name)): UrlPath<(String, String)>| async move {
                match s.anim.file(&id, &name) {
                    Some((p, mime, out)) => send(&p, mime, &out).await,
                    None => bad(404, "없는 파일".into()),
                }
            }),
        )
        .route(
            "/api/anim2d/jobs/{id}/frames/{name}",
            get(|State(s): State<AppState>, UrlPath((id, name)): UrlPath<(String, String)>| async move {
                match s.anim.frame(&id, &name) {
                    Some(p) => send(&p, "image/png", &name).await,
                    None => bad(404, "없는 파일".into()),
                }
            }),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompt_and_limits() {
        let p = compose("walk", "").unwrap();
        assert!(p.starts_with("The character walks in place") && p.contains("static camera"));
        assert!(compose("walk", "holding a red umbrella").unwrap().contains(". holding a red umbrella. 2D game"));
        assert!(compose("", "  ").is_err() && compose("fly", "").is_err());
        assert!(compose("", "spins around").unwrap().starts_with("spins around."));
        assert_eq!(frames_of(None, false).unwrap(), 33);
        assert_eq!(frames_of(None, true).unwrap(), 121);
        assert!(frames_of(Some(30), false).is_err() && frames_of(Some(121), false).is_err());
        let c = compose_cut("the hero draws his sword.", "push_in", true).unwrap();
        assert!(c.starts_with("Cinematic game cutscene. the hero draws his sword. Slow cinematic camera push in. Same art style"));
        assert!(compose_cut("x", "", false).unwrap().contains("Static camera") && compose_cut("x", "zoom", false).is_err() && compose_cut(" ", "", false).is_err());
        assert_eq!(size_of(None).unwrap(), 480);
        assert!(size_of(Some(500)).is_err() && size_of(Some(1024)).is_err());
        assert!(SheetReq { pixel: Some(8), ..Default::default() }.check().is_err());
        assert_eq!(SheetReq::default().check().unwrap()["cells"], 12);
        assert_eq!(progress(r#"{"event":"step","step":5,"total":20}"#), Some(25.0));
        assert_eq!(progress("noise"), None);
        assert_eq!(speed(&json!({"frames": 33, "width": 480, "height": 480})), "--compile-transformer");
        assert_eq!(speed(&json!({"frames": 49, "width": 480, "height": 480})), "--compile-transformer");
        assert_eq!(speed(&json!({"frames": 121, "width": 832, "height": 480})), "--low-ram");
        assert_eq!(speed(&json!({"frames": 81, "width": 480, "height": 480})), "--low-ram");
        let real = r#"{"type": "runtime", "phase": "denoise", "step": 10, "total_steps": 25, "progress": 0.4}"#;
        assert_eq!((phase(real).as_deref(), progress(real)), (Some("denoise"), Some(40.0)));
    }

    #[test]
    fn illust_prompt_and_sizes() {
        let (p, n) = compose_picture("a swordswoman on a cliff.", "character", "anime_film", "hat").unwrap();
        assert!(p.starts_with("a swordswoman on a cliff. full body shot of one character") && p.contains("theatrical anime film") && p.ends_with('.'));
        assert!(n.contains("bad anatomy") && n.contains("text, busy background") && n.contains("3d render") && n.ends_with(", hat"));
        let (p, n) = compose_picture("crowd of heroes", "scene", "manga", "").unwrap();
        assert!(p.contains("story event CG") && p.contains("screentone") && !n.contains("text,") && n.contains("color"));
        assert_eq!(compose_picture("x", "", "none", "").unwrap().0, "x.");
        assert!(compose_picture(" ", "", "", "").is_err() && compose_picture("x", "logo", "", "").is_err() && compose_picture("x", "", "oil", "").is_err());
        assert_eq!(picture_size("", "background", None, None).unwrap(), (1664, 928));
        assert_eq!(picture_size("", "character", None, None).unwrap(), (1104, 1472));
        assert_eq!(picture_size("tall", "free", None, None).unwrap(), (928, 1664));
        assert_eq!(picture_size("", "", Some(1024), Some(768)).unwrap(), (1024, 768));
        assert!(picture_size("", "", Some(1000), Some(768)).is_err() && picture_size("", "", Some(2048), Some(2048)).is_err() && picture_size("huge", "", None, None).is_err());
        assert!(PICTURE_SHAPES.iter().all(|s| s.2 % 16 == 0 && s.3 % 16 == 0));
        let r: AnimReq = serde_json::from_value(json!({"kind": "illust", "use": "card", "style": "manga", "quality": "draft", "count": 3, "avoid": "blood"})).unwrap();
        assert_eq!((r.usage.as_str(), r.style.as_str(), r.quality.as_str(), r.count, r.avoid.as_str()), ("card", "manga", "draft", Some(3), "blood"));
    }

    #[test]
    fn modes_and_kinds() {
        use crate::studio::Mode;
        assert_eq!(serde_json::from_value::<Mode>(json!("2d")).unwrap(), Mode::Anim2d);
        assert_eq!(json!(Mode::Anim2d), json!("2d"));
        let r: AnimReq = serde_json::from_value(json!({"kind": "cutscene", "loop": false, "move": "walk", "shape": "tall", "cells": 8})).unwrap();
        assert_eq!((r.kind.as_str(), r.looped, r.motion.as_str(), r.shape.as_str(), r.sheet.cells), ("cutscene", Some(false), "walk", "tall", Some(8)));
        assert!(SHAPES.iter().all(|s| s.2 % 32 == 0 && s.3 % 32 == 0));
    }

    #[test]
    fn saved_jobs_come_back_finished_only() {
        let j = Job {
            id: "0123456789abcdef0123456789abcdef".into(), kind: "cutscene", title: "걷기".into(), source: "web".into(), motion: "walk".into(), looped: true, status: "done", message: "완료".into(),
            error: String::new(), percent: None, settings: json!({"frames": 33}), sheet: json!({"cells": 12}), made: json!({"count": 12}), started: 1.0, ended: Some(9.0), cancel: false, picture: None, asked: 0.0,
        };
        let back = Job::restore(&j.saved()).unwrap();
        assert_eq!(back.public(Path::new("/nope")), j.public(Path::new("/nope")));
        let mut running = j.saved();
        running["status"] = json!("running");
        assert!(Job::restore(&running).is_none());
    }
}
