//! 모델 전환과 3D 작업: 이 맥(36GB)은 Qwen4 와 3D 엔진을 같이 올릴 수 없어 번갈아 쓴다.
//!
//! - 모드 coding(Qwen4) · 3d(AssetFurnace 스튜디오) · off(둘 다 끔). data/workload.json 에 남겨 재부팅 뒤에도 유지한다.
//! - coding 이 아니면 Supervisor 를 잠가(hold) 코딩 요청이 와도 Qwen4 가 저절로 켜지지 않는다.
//! - 3D 작업(그림 → 3D·텍스처 → 정리 → 리깅 → 동작)은 스스로 3d 모드로 바꾼다. 끝나도 Qwen4 는 꺼진 채로 둔다: 켜는 것은 사람이 직접 한다.
//!
//! 스튜디오는 ~/image-to-3dlab (STUDIO_3D_DIR) 의 viewer/serve.py 를 127.0.0.1 로 띄운 것이고, 그 HTTP API 만 쓴다.
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{Path as UrlPath, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

use crate::engine::Engine;
use crate::util::{now_secs, now_str, safe_file, take, ApiError};
use crate::AppState;

const MAX_IMAGE: usize = 25 * 1024 * 1024;
const KEEP_UPLOADS: usize = 50;
const KEEP_JOBS: usize = 100;
const KEEP_MODELS: usize = 3000;
const LOAD_TIMEOUT: Duration = Duration::from_secs(600);
const STEPS: [&str; 4] = ["model", "finished", "rigged", "animated"];
/// 결과 파일 이름. picture 는 글로 만들 때만, copied 는 다른 에셋의 뼈대·동작을 옮겼을 때만 있다
const FILES: [(&str, &str); 6] = [("picture", "png"), ("model", "glb"), ("finished", "glb"), ("rigged", "glb"), ("animated", "glb"), ("copied", "glb")];

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
pub enum Mode {
    #[serde(rename = "coding")]
    Coding,
    #[serde(rename = "3d")]
    Model3d,
    /// 2D 애니메이션 · 컷신 (Wan 2.2 TI2V-5B). Qwen4 와 3D 스튜디오는 꺼 둔다
    #[serde(rename = "2d")]
    Anim2d,
    #[serde(rename = "off")]
    Off,
}

impl Mode {
    /// coding 이 아닐 때 코딩 요청에 돌려줄 안내
    fn hold_reason(self) -> Option<&'static str> {
        match self {
            Mode::Coding => None,
            Mode::Model3d => Some("3D 작업 모드라 Qwen4 가 꺼져 있습니다. 관리 페이지에서 'Qwen4 켜기'를 누르면 다시 쓸 수 있습니다."),
            Mode::Anim2d => Some("2D 애니메이션 모드라 Qwen4 가 꺼져 있습니다. 관리 페이지에서 'Qwen4 켜기'를 누르면 다시 쓸 수 있습니다."),
            Mode::Off => Some("Qwen4 를 직접 꺼 두었습니다. 관리 페이지에서 'Qwen4 켜기'를 누르면 켜집니다."),
        }
    }
}

/// 3D 작업 요청 (MCP · 관리 페이지 공용). 미리 저장한 그림(image_id) 이나 글(prompt) 중 하나로 시작한다
#[derive(Deserialize, Serialize, Default, Clone, Debug)]
pub struct JobReq {
    #[serde(default)]
    pub image_id: String,
    #[serde(default)]
    pub prompt: String,
    /// 끝난 작업을 이어서 (리깅·동작 추가). 그림·글 대신 쓴다
    #[serde(default)]
    pub from_job: String,
    /// 누가 시작했나: web · ide · mcp:<클라이언트>
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub up_to: String,
    #[serde(default, rename = "move")]
    pub motion: String,
    #[serde(default)]
    pub detail: String,
    /// 정리한 모델의 면(삼각형) 수를 직접 정한다. 비우면 detail 을 따른다
    pub faces: Option<u32>,
    /// 정리한 모델의 텍스처 크기 (기본 2048)
    pub texture_size: Option<u32>,
    #[serde(default)]
    pub bone_names: String,
    /// 손가락 뼈: full(마디까지) · knuckles(손가락마다 하나) · body(손가락 없이)
    #[serde(default)]
    pub rig_detail: String,
    pub height_m: Option<f64>,
    /// 뼈대·동작을 가져올 원본: 가져온 에셋 id · 3D 작업 id · output/ 안의 모델 경로 · (이 맥의 MCP 만) 파일의 절대 경로
    #[serde(default)]
    pub copy_from: String,
    /// rig(원본의 뼈대 + 동작, 기본) · motion(지금 뼈대에 동작만)
    #[serde(default)]
    pub copy_mode: String,
    /// 한 파일에 함께 넣을 동작들 (클립 여러 개). 묶음 이름도 된다: basic · combat · npc · all
    #[serde(default, deserialize_with = "one_or_many")]
    pub moves: Vec<String>,
    /// 게임 용도: mobile · pc · hero. 면 수 · 텍스처를 따로 고르지 않았을 때 알맞게 채운다
    #[serde(default)]
    pub target: String,
    /// 동작을 제자리에서 (false 면 앞으로 나아간다). 비우면 동작마다의 기본값
    pub in_place: Option<bool>,
    /// 동작 재생 속도 0.5-2.0
    pub speed: Option<f64>,
    /// 늘어진 팔을 몸에서 벌리는 각도 0-25 (갑옷 · 큰 어깨)
    pub arms_away: Option<f64>,
}

/// "basic" 처럼 글 하나로 줘도, 목록으로 줘도 받는다
pub fn one_or_many<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    Ok(match Value::deserialize(d)? {
        Value::String(s) => s.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect(),
        Value::Array(a) => a.into_iter().filter_map(|v| v.as_str().map(|x| x.trim().to_string())).filter(|x| !x.is_empty()).collect(),
        _ => Vec::new(),
    })
}

/// 게임에 자주 쓰는 동작 묶음 (이름은 스튜디오 동작 id 또는 별칭)
pub const MOVE_SETS: [(&str, &[&str]); 4] = [
    ("basic", &["idle", "walk", "run", "jump"]),
    ("combat", &["fight_stance", "idle", "walk", "run", "punch", "punch_combo", "kick", "hit_react", "death", "roll"]),
    ("npc", &["idle", "idle_restless", "walk", "wave", "sit", "cheer"]),
    ("all", &[]),
];
const MAX_MOVES: usize = 30;

/// 묶음 이름을 펼치고 겹치는 것을 뺀다 (all 은 스튜디오의 모든 동작)
fn expand_moves(list: &[String], every: &[String]) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    for m in list {
        let names: Vec<String> = match MOVE_SETS.iter().find(|(n, _)| n == m) {
            Some(("all", _)) => every.to_vec(),
            Some((_, l)) => l.iter().map(|x| x.to_string()).collect(),
            None => vec![m.clone()],
        };
        for n in names {
            if !out.contains(&n) {
                out.push(n);
            }
        }
    }
    if out.len() > MAX_MOVES {
        return Err(format!("at most {MAX_MOVES} moves in one file"));
    }
    Ok(out)
}

/// 게임 용도별 정리 값: (면 수, 텍스처, 고르지 않았을 때의 detail)
fn target_of(target: &str, character: bool) -> Result<(Option<u32>, Option<u32>, &'static str), String> {
    Ok(match target {
        "" => (None, None, ""),
        // 휴대폰: 가볍게. 캐릭터 1만 · 물건 4천 면, 텍스처 1024
        "mobile" => (Some(if character { 10_000 } else { 4_000 }), Some(1024), ""),
        // PC · 콘솔: 캐릭터 2만5천 · 물건 1만2천 면, 텍스처 2048
        "pc" => (Some(if character { 25_000 } else { 12_000 }), Some(2048), ""),
        // 주인공 · 컷신 클로즈업: 5만 면에 표면 다듬기, 텍스처 4096
        "hero" => (None, Some(4096), "high"),
        // 카툰(툰 셰이딩): 명암이 몇 단계뿐이라 디테일은 윤곽 · 형태와 색 그림에서 나온다.
        // 표면을 다듬어(high) 명암 경계가 지저분하게 갈라지지 않게 하고, 형태가 무너지지 않을 만큼 면을 두고(캐릭터 4만 · 물건 2만), 4096 텍스처로 그림의 선 · 무늬를 살린다
        "toon" => (Some(if character { 40_000 } else { 20_000 }), Some(4096), "high"),
        _ => return Err("target must be mobile, pc, hero or toon".into()),
    })
}

#[derive(Clone)]
struct Job {
    id: String,
    title: String,
    kind: &'static str,
    source: String,
    steps: Vec<&'static str>,
    status: &'static str, // queued | preparing | running | done | error | cancelled
    message: String,
    error: String,
    chain: String,
    run: Value,
    files: Map<String, Value>,
    rig_detail: &'static str,
    /// 손가락 뼈를 줄인 파일 (단계 → 경로). 내보낼 때는 이것이 files 의 원본을 대신하고, 이어 만들 때는 원본을 쓴다
    slim: Map<String, Value>,
    preview: Option<PathBuf>,
    started: f64,
    ended: Option<f64>,
    cancel: bool,
    /// 멈춘 뒤 지운다
    remove: bool,
    /// 끝나지 않은 작업을 다시 만들 재료 (서버를 다시 켜도 줄을 이어 간다)
    plan: Option<Arc<Plan>>,
}

/// 줄에 선 작업을 서버를 다시 켠 뒤 그대로 다시 세우는 데 필요한 것
struct Plan {
    req: JobReq,
    made: Map<String, Value>,
    /// 처음 줄을 선 시각 (3D · 2D 를 합쳐 순서를 되살린다)
    asked: f64,
}

impl Job {
    /// 아직 끝나지 않았다 (줄에 서 있는 것도)
    fn active(&self) -> bool {
        matches!(self.status, "queued" | "preparing" | "running")
    }
    /// 지금 엔진을 쓰고 있다
    fn working(&self) -> bool {
        matches!(self.status, "preparing" | "running")
    }
    fn out(&self, step: &str) -> Option<&str> {
        self.slim.get(step).or_else(|| self.files.get(step))?.as_str()
    }
    fn public(&self) -> Value {
        let files: Map<String, Value> = self.files.keys().filter_map(|k| Some((k.clone(), json!(self.out(k)?)))).collect();
        // 뼈를 바꾸면 주소도 달라져 뷰어가 새로 읽는다
        let tail = |k: &str| if self.slim.contains_key(k) { format!("?bones={}", self.rig_detail) } else { String::new() };
        let urls: Map<String, Value> =
            FILES.iter().filter(|(k, _)| self.files.contains_key(*k)).map(|(k, ext)| (k.to_string(), json!(format!("/api/model3d/jobs/{}/files/{k}.{ext}{}", self.id, tail(k))))).collect();
        json!({
            "id": self.id, "title": self.title, "kind": self.kind, "source": self.source, "steps": self.steps, "status": self.status, "message": self.message,
            "error": self.error, "current": self.run["current"], "done": self.run["done"], "percent": self.run["percent"],
            "note": self.run["note"], "files": files, "missing": !self.active() && !self.files.values().filter_map(Value::as_str).any(|f| Path::new(f).is_file()),
            "downloads": urls, "rig_detail": self.rig_detail,
            "preview": self.preview.as_ref().map(|_| format!("/api/model3d/jobs/{}/preview.png", self.id)),
            "elapsed": (self.ended.unwrap_or_else(now_secs) - self.started).round(),
        })
    }
    /// 끝난 작업을 남겨 두는 모양 (data/model3d/jobs.json)
    fn saved(&self) -> Value {
        json!({
            "id": self.id, "title": self.title, "kind": self.kind, "source": self.source, "steps": self.steps, "status": self.status, "message": self.message, "error": self.error,
            "done": self.run["done"], "note": self.run["note"], "files": self.files, "rig_detail": self.rig_detail, "slim": self.slim, "preview": self.preview, "started": self.started, "ended": self.ended,
        })
    }
    fn restore(v: &Value) -> Option<Job> {
        let text = |k: &str| v[k].as_str().unwrap_or("").to_string();
        Some(Job {
            id: v["id"].as_str().filter(|s| is_hex32(s))?.to_string(),
            title: text("title"),
            kind: kind_of(v["kind"].as_str().unwrap_or("")),
            source: text("source"),
            steps: v["steps"].as_array()?.iter().filter_map(|s| FILES.iter().map(|f| f.0).find(|n| s == n)).collect(),
            status: ["done", "error", "cancelled"].into_iter().find(|s| v["status"] == *s)?,
            message: text("message"),
            error: text("error"),
            chain: String::new(),
            run: json!({"done": v["done"], "note": v["note"]}),
            files: v["files"].as_object().cloned().unwrap_or_default(),
            rig_detail: bones_of(v["rig_detail"].as_str().unwrap_or("")).unwrap_or("full"),
            slim: v["slim"].as_object().cloned().unwrap_or_default(),
            preview: v["preview"].as_str().map(PathBuf::from),
            started: v["started"].as_f64()?,
            ended: v["ended"].as_f64(),
            cancel: false,
            remove: false,
            plan: None,
        })
    }
}

pub struct Studio {
    engine: Arc<Engine>,
    dir: PathBuf,
    port: u16,
    state_dir: PathBuf,
    http: reqwest::Client,
    child: Mutex<Option<Child>>,
    /// 전환은 한 번에 하나
    switching: Mutex<()>,
    mode: StdMutex<Mode>,
    progress: StdMutex<String>,
    jobs: StdMutex<Vec<Job>>,
    /// 2D 애니메이션이 메모리를 쓰는 중 (그동안 3D 작업 · Qwen4 켜기를 막는다)
    pub busy_2d: AtomicBool,
    /// 다른 모드로 바로 바꾸려고 2D 작업을 끊으라는 표시 (Anim 이 본다)
    pub cancel_2d: AtomicBool,
    /// 3D · 2D 작업이 함께 서는 줄 (작업 id, 들어온 순서)
    queue: StdMutex<VecDeque<String>>,
    /// 지금 차례인 작업
    turn: StdMutex<Option<String>>,
}

/// 차례를 잡고 있는 동안 다른 작업은 기다린다. 놓으면 다음 작업이 시작한다
pub struct Turn(Arc<Studio>);

impl Drop for Turn {
    fn drop(&mut self) {
        *self.0.turn.lock().unwrap() = None;
    }
}

/// output/ 안의 파일이 속한 실행 폴더 (그림을 올린 것은 파일 하나). 공용 폴더 자체는 돌려주지 않는다
fn run_folder(rel: &Path) -> Option<PathBuf> {
    let parts: Vec<_> = rel.components().collect();
    let depth = match parts.first()?.as_os_str().to_str()? {
        "images" if parts.get(1).is_some_and(|p| p.as_os_str() == "uploads") => 3,
        "images" | "finish" | "animate" => 2,
        _ => 1,
    };
    (parts.len() > depth || (depth == 3 && parts.len() == 3)).then(|| parts[..depth].iter().collect())
}

/// 모델 하나를 지울 때 옮길 것: 그 실행 폴더에 다른 모델이 없으면 폴더째, 있으면(리깅 + 동작들) 파일만
fn model_unit(root: &Path, rel: &Path) -> PathBuf {
    match run_folder(rel) {
        Some(dir) if !list_models(&root.join(&dir)).iter().any(|m| Some(dir.join(m["path"].as_str().unwrap_or(""))) != Some(rel.to_path_buf())) => dir,
        _ => rel.to_path_buf(),
    }
}

/// 이 작업만 쓰는 것 (output/ 기준 상대 경로). 다른 작업과 나눠 쓰는 폴더에서는 이 작업만의 결과 파일 하나만 고른다
fn own_files(root: &Path, job: &Job, others: &[PathBuf]) -> Vec<PathBuf> {
    let rel = |p: &Path| p.strip_prefix(root).ok().filter(|r| r.components().all(|c| matches!(c, std::path::Component::Normal(_)))).map(Path::to_path_buf);
    let kept: Vec<PathBuf> = others.iter().filter_map(|p| rel(p)).collect();
    let shared = |dir: &Path| kept.iter().any(|k| k.starts_with(dir));
    let mut out: Vec<PathBuf> = Vec::new();
    let mut add = |p: PathBuf| {
        if root.join(&p).exists() && !out.contains(&p) {
            out.push(p);
        }
    };
    for file in job.files.values().filter_map(Value::as_str).filter_map(|f| rel(Path::new(f))) {
        match run_folder(&file) {
            Some(dir) if !shared(&dir) => add(dir),
            Some(_) if !kept.contains(&file) => add(file),
            _ => {}
        }
    }
    // 멈춘 단계가 남긴 폴더: 같은 그림 이름으로 이 작업이 도는 동안 생긴 것 (작업은 한 번에 하나만 돈다)
    let stem = job.files.get("picture").and_then(Value::as_str).and_then(|p| Path::new(p).file_stem()).and_then(|s| s.to_str());
    if let Some(stem) = stem {
        for base in ["", "finish"] {
            for e in std::fs::read_dir(root.join(base)).into_iter().flatten().flatten() {
                let made = e.metadata().and_then(|m| m.created()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0.0, |d| d.as_secs_f64());
                let dir = Path::new(base).join(e.file_name());
                let mine = e.file_name().to_str().is_some_and(|n| n.starts_with(&format!("{stem}__")));
                if mine && made >= job.started - 1.0 && made <= job.ended.unwrap_or_else(now_secs) + 1.0 && !shared(&dir) {
                    add(dir);
                }
            }
        }
    }
    out
}

/// 오래된 휴지통 비우기
fn purge(trash: &Path, keep: Duration) {
    for e in std::fs::read_dir(trash).into_iter().flatten().flatten() {
        if e.metadata().and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().is_ok_and(|a| a > keep)) {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

/// 폴더 안 파일의 전체 크기 (링크는 따라가지 않는다)
fn folder_size(dir: &Path) -> u64 {
    let (mut dirs, mut sum) = (vec![dir.to_path_buf()], 0);
    while let Some(d) = dirs.pop() {
        for e in std::fs::read_dir(&d).into_iter().flatten().flatten() {
            match e.file_type() {
                Ok(t) if t.is_dir() => dirs.push(e.path()),
                Ok(t) if t.is_file() => sum += e.metadata().map_or(0, |m| m.len()),
                _ => {}
            }
        }
    }
    sum
}

/// 휴지통 안의 것을 모두 없앤다. 못 지운 것이 있으면 그 수를 알린다
fn empty_trash(trash: &Path) -> Result<usize, String> {
    let (mut gone, mut left) = (0, 0);
    for e in std::fs::read_dir(trash).into_iter().flatten().flatten() {
        let ok = if e.file_type().is_ok_and(|t| t.is_dir()) { std::fs::remove_dir_all(e.path()) } else { std::fs::remove_file(e.path()) };
        if ok.is_ok() { gone += 1 } else { left += 1 }
    }
    if left > 0 { Err(format!("{left}개를 지우지 못했습니다")) } else { Ok(gone) }
}

const TRASH_KEEP: Duration = Duration::from_secs(7 * 24 * 3600);
const BONES_PY: &str = include_str!("rig_bones.py");
const READ_PY: &str = include_str!("rig_read.py");
const COPY_PY: &str = include_str!("rig_copy.py");
const MERGE_PY: &str = include_str!("anim_merge.py");
const READ_TIMEOUT: Duration = Duration::from_secs(300);

/// 뼈대·동작의 원본
enum RigSource {
    /// 미리 뽑아 둔 것 (npz)
    Ready(PathBuf),
    /// FBX · GLB
    File(PathBuf),
}

fn is_rig_file(p: &Path) -> bool {
    p.extension().and_then(|x| x.to_str()).is_some_and(|x| ["fbx", "glb"].iter().any(|k| x.eq_ignore_ascii_case(k)))
}

fn blender() -> Option<PathBuf> {
    let env = std::env::var_os("BLENDER").map(PathBuf::from);
    env.into_iter().chain(["/Applications/Blender.app/Contents/MacOS/Blender", "/opt/homebrew/bin/blender", "/usr/local/bin/blender"].map(PathBuf::from)).find(|p| p.is_file())
}

/// 스크립트가 알리는 까닭을 사람이 읽을 말로
fn rig_error(log: &str) -> String {
    const WHY: [(&str, &str); 7] = [
        ("NO_RIG", "원본 파일에 뼈대가 없습니다"),
        ("TOO_LONG", "원본의 동작이 너무 깁니다 (모두 합쳐 6만 프레임까지)"),
        ("SOURCE_NOT_HUMANOID", "원본의 뼈대에서 사람 몸(골반 · 팔 · 다리 · 머리)을 찾지 못했습니다. 사람형 캐릭터만 옮길 수 있습니다"),
        ("TARGET_NOT_HUMANOID", "이 모델의 뼈대에서 사람 몸(골반 · 팔 · 다리 · 머리)을 찾지 못했습니다"),
        ("TARGET_RIG", "이 모델의 뼈대가 하나가 아니라서 옮길 수 없습니다"),
        ("ATTACHED", "이 모델의 뼈에 다른 물체가 달려 있어 뼈대를 바꿀 수 없습니다"),
        ("version 7100", "너무 오래된 FBX 입니다. FBX 7.1 이상(2011 이후) 바이너리로 다시 저장해 주세요"),
    ];
    match WHY.iter().find(|(k, _)| log.contains(k)) {
        Some((_, w)) => w.to_string(),
        None => take(log.trim().lines().rev().find(|l| l.contains("Error")).or(log.trim().lines().last()).unwrap_or("알 수 없는 오류"), 200),
    }
}

fn last_json(out: &[u8]) -> Option<Value> {
    String::from_utf8_lossy(out).lines().rev().find_map(|l| serde_json::from_str::<Value>(l).ok().filter(Value::is_object))
}

fn bones_of(s: &str) -> Result<&'static str, String> {
    match s {
        "" | "full" => Ok("full"),
        "knuckles" => Ok("knuckles"),
        "body" => Ok("body"),
        _ => Err("rig_detail must be full, knuckles or body".into()),
    }
}

/// MCP 로 시킨 작업의 기본 정리: 4만 면. 부른 쪽이 고른 값은 그대로 둔다
fn mcp_finish(req: &mut JobReq) {
    if req.source.starts_with("mcp:") && req.detail.is_empty() && req.target.is_empty() && req.faces.is_none() {
        req.detail = "more".into();
    }
}

fn kind_of(s: &str) -> &'static str {
    if s == "prop" { "prop" } else { "character" }
}

/// 이미 만든 것(have)에 이어서 할 단계. up_to 가 비면 동작을 골랐을 때는 동작까지, 아니면 바로 다음 단계.
/// 마지막 단계가 이미 있으면 그 단계만 새로 만든다 (다른 동작으로 바꾸기 등)
fn plan_more(kind: &str, have: &[&str], up_to: &str, motion: &str) -> Result<Vec<&'static str>, String> {
    let all: &[&'static str] = if kind == "prop" { &STEPS[..2] } else { &STEPS };
    let last = match up_to {
        "" if !motion.is_empty() => "animated",
        "" => all.iter().find(|s| !have.contains(*s)).copied().ok_or("every step is already done; pass move (characters) or up_to to make one again")?,
        s => s,
    };
    let steps = plan(kind, last)?;
    // 동작만 넣을 때는 리깅 파일만 있으면 된다 (원본 · 정리 파일을 지운 작업도)
    if !have.contains(&"model") && !(last == "animated" && have.contains(&"rigged")) {
        return Err("that job has no 3D model to continue from".into());
    }
    if have.contains(&last) {
        return Ok(steps[steps.len() - 1..].to_vec());
    }
    // 뒤 단계가 이미 있어도(정리 없이 리깅) 앞 단계를 되돌아가 만들지는 않는다
    let from = steps.iter().rposition(|s| have.contains(s)).map_or(0, |i| i + 1);
    Ok(steps[from..].to_vec())
}

/// 정리(면 수 · 텍스처)를 다시 골랐을 때: 정리부터, 이미 있던 단계(또는 up_to)까지 다시 한다
fn plan_redo(kind: &str, have: &[&str], up_to: &str, motion: &str) -> Result<Vec<&'static str>, String> {
    if !have.contains(&"model") {
        return Err("that job has no 3D model to continue from".into());
    }
    let last = match up_to {
        "" if !motion.is_empty() => "animated",
        "" => ["animated", "rigged"].into_iter().find(|s| have.contains(s)).unwrap_or("finished"),
        "model" => return Err("detail and texture_size belong to the finished step".into()),
        s => s,
    };
    Ok(plan(kind, last)?.into_iter().skip_while(|s| *s != "finished").collect())
}

fn picture_of(root: &Path, model: &str) -> Option<String> {
    let rel = format!("images/uploads/{}.png", model.split('/').next()?.split_once("__pixal3d__")?.0);
    root.join(&rel).is_file().then_some(rel)
}

/// 만들어 둔 GLB 의 키(m)와, 뼈 이름이 Unity 식인지
fn glb_look(path: &Path) -> Option<(Option<f64>, bool)> {
    let v = glb_json(path)?;
    let unity = v["nodes"].as_array().is_some_and(|n| n.iter().any(|n| n["name"] == "LeftUpperArm"));
    let (mut low, mut high) = (f64::MAX, f64::MIN);
    for p in v["meshes"].as_array().into_iter().flatten().flat_map(|m| m["primitives"].as_array().into_iter().flatten()) {
        let a = &v["accessors"][p["attributes"]["POSITION"].as_u64()? as usize];
        if a["componentType"] == 5126 {
            low = low.min(a["min"][1].as_f64()?);
            high = high.max(a["max"][1].as_f64()?);
        }
    }
    let height = ((high - low) * 1000.0).round() / 1000.0;
    Some(((0.01..=100.0).contains(&height).then_some(height), unity))
}

/// 물건/캐릭터에 따라 할 단계. up_to 가 비면 캐릭터는 리깅까지, 물건은 정리까지
pub fn plan(kind: &str, up_to: &str) -> Result<Vec<&'static str>, String> {
    let (all, default) = match kind {
        "character" | "" => (&STEPS[..], "rigged"),
        "prop" => (&STEPS[..2], "finished"),
        _ => return Err("kind must be 'character' or 'prop'".into()),
    };
    let last = if up_to.is_empty() { default } else { up_to };
    if !STEPS.contains(&last) {
        return Err(format!("up_to must be one of {}", STEPS.join(", ")));
    }
    match all.iter().position(|s| *s == last) {
        Some(i) => Ok(all[..=i].to_vec()),
        None => Err("rigging and animation work on humanoid characters only (kind='character')".into()),
    }
}

/// 스튜디오 /api/chains 의 양식 값 (image_to_3dlab/mcp_server.py 의 create 와 같은 값)
fn chain_form(req: &JobReq, title: &str, steps: &[&str], seed: u32, motion: Option<&str>, prompt: Option<&str>) -> Result<Vec<(String, String)>, String> {
    let character = req.kind != "prop";
    let mut finish = Map::new();
    let (t_faces, t_texture, t_detail) = target_of(&req.target, character)?;
    let detail = if req.detail.is_empty() { t_detail } else { req.detail.as_str() };
    let choice = match detail {
        "" | "game" => json!({}),
        "light" => json!({"faces": 10_000}),
        "more" => json!({"faces": 40_000}),
        "high" => json!({"faces": 50_000, "high_detail": true}),
        "hero" if character => json!({"faces": 32_000, "hero": true}),
        "hero" => return Err("detail 'hero' rebuilds a character's face; props cannot use it".into()),
        _ => return Err("detail must be light, game, more, high or hero".into()),
    };
    finish.extend(choice.as_object().cloned().unwrap_or_default());
    if let Some(n) = req.faces.or(t_faces.filter(|_| req.detail.is_empty())) {
        if !(1_000..=200_000).contains(&n) {
            return Err("faces must be between 1000 and 200000".into());
        }
        finish.insert("faces".into(), json!(n));
    }
    match req.texture_size.or(t_texture) {
        None | Some(2048) => {}
        Some(n @ (512 | 1024 | 4096)) => {
            finish.insert("texture_size".into(), json!(n));
            finish.insert("atlas".into(), json!(n.max(1024))); // 굽는 크기 (studio_boot.py)
        }
        Some(_) => return Err("texture_size must be 512, 1024, 2048 or 4096".into()),
    }
    if let Some(h) = req.height_m.or(character.then_some(1.8)) {
        if !(0.01..=100.0).contains(&h) {
            return Err("height_m must be between 0.01 and 100".into());
        }
        finish.insert("height_m".into(), json!(h));
    }
    if !character {
        finish.insert("upright".into(), json!(true)); // 위에서 찍은 물건이 기우는 것을 바로 세운다
    }
    let mut form: Vec<(String, String)> = vec![
        ("title".into(), title.into()),
        ("steps".into(), json!(steps.iter().filter(|s| **s != "copied").collect::<Vec<_>>()).to_string()),
        ("want".into(), if character { "character" } else { "prop" }.into()),
        ("made".into(), "{}".into()),
        ("engine".into(), "pixal3d".into()),
        ("model_seed".into(), seed.to_string()),
    ];
    if steps.contains(&"finished") {
        form.push(("finish_settings".into(), Value::Object(finish).to_string()));
    }
    match req.bone_names.as_str() {
        "" | "numbered" => {}
        "unity" if steps.contains(&"rigged") => form.push(("rig_settings".into(), json!({"bone_names": "unity"}).to_string())),
        "unity" => {}
        _ => return Err("bone_names must be numbered or unity".into()),
    }
    if let Some(p) = prompt {
        form.push(("prompt".into(), p.into()));
    }
    if let Some(m) = motion {
        form.push(("first_move".into(), m.into()));
    }
    let moves = move_settings(req)?;
    if steps.contains(&"animated") && !moves.is_empty() {
        form.push(("move_settings".into(), Value::Object(moves).to_string()));
    }
    Ok(form)
}

/// 동작 만들기의 세부 값 (스튜디오 move_settings)
fn move_settings(req: &JobReq) -> Result<Map<String, Value>, String> {
    let mut m = Map::new();
    if let Some(v) = req.speed {
        if !(0.5..=2.0).contains(&v) {
            return Err("speed must be between 0.5 and 2.0".into());
        }
        m.insert("speed".into(), json!(v));
    }
    if let Some(v) = req.arms_away {
        if !(0.0..=25.0).contains(&v) {
            return Err("arms_away must be between 0 and 25 (degrees)".into());
        }
        m.insert("arm_spread".into(), json!(v));
    }
    if let Some(v) = req.in_place {
        m.insert("in_place".into(), json!(v));
    }
    Ok(m)
}

fn multipart(fields: &[(String, String)], file: Option<(&str, &[u8])>, boundary: &str) -> Vec<u8> {
    let mut b = Vec::with_capacity(file.map_or(0, |f| f.1.len()) + 2048);
    for (k, v) in fields {
        b.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n").as_bytes());
    }
    if let Some((name, data)) = file {
        b.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{}\"\r\nContent-Type: application/octet-stream\r\n\r\n",
                name.replace(['"', '\r', '\n'], "")
            )
            .as_bytes(),
        );
        b.extend_from_slice(data);
        b.extend_from_slice(b"\r\n");
    }
    b.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    b
}

fn urlencode(s: &str) -> String {
    s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

fn random_hex() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::fill(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn is_hex32(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

impl Studio {
    pub fn new(engine: Arc<Engine>, state_dir: &Path) -> Arc<Self> {
        Self::on_port(engine, state_dir, std::env::var("STUDIO_3D_PORT").ok().and_then(|v| v.parse().ok()).unwrap_or(8777))
    }

    pub fn on_port(engine: Arc<Engine>, state_dir: &Path, port: u16) -> Arc<Self> {
        let dir = std::env::var("STUDIO_3D_DIR").ok().filter(|v| !v.trim().is_empty()).map(PathBuf::from).unwrap_or_else(|| {
            PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("image-to-3dlab")
        });
        let mode = std::fs::read_to_string(state_dir.join("workload.json"))
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|v| serde_json::from_value(v["mode"].clone()).ok())
            .unwrap_or(Mode::Off); // 처음에는 모두 꺼 둔다: Qwen4 는 사람이 켤 때만
        engine.sup.set_hold(mode.hold_reason());
        let jobs = std::fs::read_to_string(state_dir.join("model3d/jobs.json"))
            .ok()
            .and_then(|t| serde_json::from_str::<Vec<Value>>(&t).ok())
            .map(|l| l.iter().filter_map(Job::restore).collect())
            .unwrap_or_default();
        Arc::new(Studio {
            engine,
            dir,
            port,
            state_dir: state_dir.to_path_buf(),
            http: reqwest::Client::builder().connect_timeout(Duration::from_secs(5)).build().unwrap(),
            child: Mutex::new(None),
            switching: Mutex::new(()),
            mode: StdMutex::new(mode),
            progress: StdMutex::new(String::new()),
            jobs: StdMutex::new(jobs),
            busy_2d: AtomicBool::new(false),
            cancel_2d: AtomicBool::new(false),
            queue: StdMutex::new(VecDeque::new()),
            turn: StdMutex::new(None),
        })
    }

    pub fn mode(&self) -> Mode {
        *self.mode.lock().unwrap()
    }

    fn set_mode(&self, m: Mode) {
        *self.mode.lock().unwrap() = m;
        if let Err(e) = std::fs::write(self.state_dir.join("workload.json"), json!({"mode": m, "changed": now_str()}).to_string()) {
            tracing::warn!("모드를 저장하지 못함: {e}");
        }
    }

    fn say(&self, text: &str) {
        *self.progress.lock().unwrap() = text.to_string();
        if !text.is_empty() {
            tracing::info!("[모델 전환] {text}");
        }
    }

    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}/{path}", self.port)
    }

    async fn get(&self, path: &str, timeout: u64) -> Result<Value, String> {
        let r = self.http.get(self.url(path)).timeout(Duration::from_secs(timeout)).send().await.map_err(|e| format!("3D 스튜디오 연결 실패: {e}"))?;
        Self::answer(r).await
    }

    async fn answer(r: reqwest::Response) -> Result<Value, String> {
        let code = r.status().as_u16();
        let v: Value = r.json().await.unwrap_or(Value::Null);
        if code >= 400 {
            return Err(v["error"].as_str().map(String::from).unwrap_or_else(|| format!("3D 스튜디오 오류 {code}")));
        }
        Ok(v)
    }

    async fn catalog(&self) -> Option<Value> {
        self.get("api/catalog", 10).await.ok().filter(|v| v["backends"].is_array())
    }

    /// 스튜디오가 지금 하는 일 (없으면 None)
    async fn busy(&self) -> Option<String> {
        let c = self.get("api/chains", 5).await.ok()?;
        if c["running"].is_object() {
            return Some(format!("3D 작업 '{}'", c["running"]["title"].as_str().unwrap_or("")));
        }
        let cat = self.catalog().await?;
        cat["running_setup"].is_object().then(|| "3D 엔진 설치".to_string())
    }

    fn installed(&self) -> bool {
        self.dir.join("viewer/serve.py").is_file() && self.dir.join(".venv/bin/python").is_file()
    }

    fn parts(&self) -> Value {
        let v = self.dir.join("vendor");
        let any = |ps: &[&str]| ps.iter().any(|p| v.join(p).exists());
        json!({
            "picture": any(&["sdcpp"]),
            "model3d": any(&["pixal3d-cpp/build/trellis-cli", "pixal3d-cpp/build/bin/trellis-cli"]),
            "rig": any(&["SkinTokens/.venv/bin/python"]),
            "hero": any(&["realesrgan/RealESRGAN_x4plus.pth"]),
        })
    }

    async fn start_studio(&self) -> Result<(), String> {
        if self.catalog().await.is_some() {
            return Ok(()); // 이미 떠 있다 (./lab 으로 직접 띄운 것일 수도 있음)
        }
        let mut c = self.child.lock().await;
        Self::kill(&mut c).await;
        let open = || std::fs::OpenOptions::new().create(true).append(true).open(self.state_dir.join("studio3d.log"));
        let (out, err) = (open().map_err(|e| e.to_string())?, open().map_err(|e| e.to_string())?);
        let child = Command::new(self.dir.join(".venv/bin/python"))
            .args(["-c", include_str!("studio_boot.py"), &self.port.to_string()])
            .arg(std::path::absolute(&self.state_dir).unwrap_or_else(|_| self.state_dir.clone()).join("studio_hero.py"))
            .current_dir(&self.dir)
            .env("I3D_NO_USAGE", "1")
            .env("DO_NOT_TRACK", "1")
            .stdin(Stdio::null())
            .stdout(out)
            .stderr(err)
            .process_group(0)
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("3D 스튜디오 실행 실패: {e}"))?;
        *c = Some(child);
        let t0 = Instant::now();
        while t0.elapsed() < Duration::from_secs(60) {
            if self.catalog().await.is_some() {
                return Ok(());
            }
            if let Some(Ok(Some(st))) = c.as_mut().map(|c| c.try_wait()) {
                *c = None;
                return Err(format!("3D 스튜디오가 바로 종료됨 ({st}) — 로그: {}", self.state_dir.join("studio3d.log").display()));
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        Self::kill(&mut c).await;
        Err("3D 스튜디오 준비 시간 초과 (60초)".into())
    }

    async fn kill(c: &mut Option<Child>) {
        let Some(mut child) = c.take() else { return };
        if let Some(pid) = child.id() {
            // 스튜디오가 SIGTERM 을 받으면 하던 작업(따로 띄운 프로세스)까지 정리한다
            unsafe { libc::kill(pid as i32, libc::SIGTERM) };
            if tokio::time::timeout(Duration::from_secs(20), child.wait()).await.is_err() {
                unsafe { libc::killpg(pid as i32, libc::SIGKILL) };
                let _ = child.wait().await;
            }
        }
    }

    /// 우리가 띄운 스튜디오만 내린다
    pub async fn stop_studio(&self) {
        Self::kill(&mut *self.child.lock().await).await;
    }

    /// 2D 애니메이션 전에: Qwen4 를 내린다 (3D 와 같은 3d 모드. 켜는 것은 사람이 직접)
    pub async fn free_memory(self: &Arc<Self>) -> Result<(), String> {
        if self.mode() != Mode::Anim2d {
            self.apply(Mode::Anim2d, false).await?;
        }
        Ok(())
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    // ---- 작업 줄 (3D · 2D 공용) --------------------------------------------------------
    /// 줄 끝에 선다. 작업 목록에 넣을 때 함께 불러 순서가 섞이지 않게 한다
    pub fn enqueue(&self, id: &str) {
        self.queue.lock().unwrap().push_back(id.to_string());
    }

    /// 줄에서 몇 번째인가 (1 = 다음 차례)
    pub fn place(&self, id: &str) -> Option<usize> {
        self.queue.lock().unwrap().iter().position(|x| x == id).map(|i| i + 1)
    }

    pub fn waiting(&self) -> usize {
        self.queue.lock().unwrap().len()
    }

    /// 화면 · MCP 에 보일 대기 순서를 붙인다
    pub fn mark_place(&self, v: &mut Value) {
        let n = v["id"].as_str().and_then(|id| self.place(id));
        if let Some(n) = n.filter(|_| v["status"] == "queued") {
            v["message"] = json!(format!("대기 {n}번째 — 앞 작업이 끝나면 시작합니다"));
        }
        v["queue"] = json!(n);
    }

    /// 앞 작업이 모두 끝날 때까지 기다린다. 기다리는 동안 취소되면 줄에서 빠진다
    pub async fn wait_turn(self: &Arc<Self>, id: &str, cancelled: impl Fn() -> bool) -> Result<Turn, String> {
        loop {
            // 작업 목록 잠금을 먼저 풀고 줄을 본다 (submit 은 목록 → 줄 순서로 잠근다)
            let stop = cancelled();
            {
                let mut q = self.queue.lock().unwrap();
                if stop {
                    q.retain(|x| x != id);
                    return Err("cancelled".into());
                }
                let mut t = self.turn.lock().unwrap();
                if t.is_none() && q.front().is_some_and(|x| x == id) {
                    q.pop_front();
                    *t = Some(id.to_string());
                    return Ok(Turn(self.clone()));
                }
                if !q.iter().any(|x| x == id) {
                    return Err("lost its place in the queue".into());
                }
            }
            tokio::time::sleep(Duration::from_millis(400)).await;
        }
    }

    /// 진행 중인 3D 작업의 이름
    pub fn active_title(&self) -> Option<String> {
        self.active_job().map(|j| j.title)
    }

    /// 올려 둔 그림의 파일
    pub fn upload_path(&self, id: &str) -> Option<PathBuf> {
        let p = self.uploads().join(format!("{id}.png"));
        (is_hex32(id) && p.is_file()).then_some(p)
    }

    /// 사람이 고른 전환. force: 하던 일을 기다리지 않고 끊는다
    pub async fn switch(self: &Arc<Self>, to: Mode, force: bool) -> Result<(), String> {
        if to != Mode::Model3d && !force {
            if let Some(j) = self.active_job() {
                return Err(format!("3D 작업 '{}' 이(가) 진행 중입니다. 끝난 뒤 바꾸거나, '모델 전환' 메뉴에서 작업을 중단하고 바꾸세요.", j.title));
            }
        }
        self.apply(to, force).await
    }

    /// 연결이 끊겨도 전환이 중간에 멈추지 않게 따로 돌린다
    async fn apply(self: &Arc<Self>, to: Mode, force: bool) -> Result<(), String> {
        let me = self.clone();
        tokio::spawn(async move {
            let _g = me.switching.lock().await;
            let r = me.apply_locked(to, force).await;
            me.say("");
            r
        })
        .await
        .map_err(|e| e.to_string())?
    }

    async fn apply_locked(&self, to: Mode, force: bool) -> Result<(), String> {
        let from = self.mode();
        // 2D 가 메모리를 쓰는 동안에는 다른 엔진을 올리지 않는다 (force 면 2D 를 끊고 기다린다)
        if to != Mode::Anim2d && self.busy_2d.load(Ordering::SeqCst) {
            if !force {
                return Err("2D 애니메이션을 만드는 중입니다. 끝난 뒤 바꾸거나, 작업을 중단하고 바꾸세요.".into());
            }
            self.say("2D 작업을 멈추는 중…");
            self.cancel_2d.store(true, Ordering::SeqCst);
            let t = Instant::now();
            while self.busy_2d.load(Ordering::SeqCst) && t.elapsed() < Duration::from_secs(30) {
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
            if self.busy_2d.load(Ordering::SeqCst) {
                return Err("2D 작업이 멈추지 않습니다. 잠시 뒤 다시 하세요.".into());
            }
        }
        if to == Mode::Anim2d {
            if force {
                self.cancel_all().await;
            } else if let Some(j) = self.active_job() {
                return Err(format!("3D 작업 '{}' 이(가) 진행 중입니다. 끝난 뒤 바꾸거나, 작업을 중단하고 바꾸세요.", j.title));
            }
            if let Some(what) = self.busy().await {
                if !force {
                    return Err(format!("{what} 이(가) 진행 중입니다. 끝난 뒤 바꾸거나, 작업을 중단하고 바꾸세요."));
                }
            }
            self.say("Qwen4 를 끄는 중…");
            self.engine.hold(to.hold_reason().unwrap_or(""), true).await;
            self.say("3D 스튜디오를 끄는 중…");
            self.stop_studio().await;
            if let Some(what) = self.busy().await {
                self.engine.sup.set_hold(from.hold_reason());
                return Err(format!("{what} 이(가) 이 서버 밖에서 켠 3D 스튜디오에서 돌고 있어 끌 수 없습니다. 그 창에서 먼저 끝내세요."));
            }
            self.set_mode(to);
            return Ok(());
        }
        if to == Mode::Model3d {
            if !self.installed() {
                return Err(format!("3D 스튜디오(AssetFurnace)가 {} 에 없습니다", self.dir.display()));
            }
            // 3D 를 만들 때는 코딩 모델을 기다리지 않고 바로 끈다 (하던 응답은 끊긴다)
            self.say("Qwen4 를 끄는 중…");
            self.engine.hold(to.hold_reason().unwrap_or(""), true).await;
            self.say("3D 스튜디오를 켜는 중…");
            if let Err(e) = self.start_studio().await {
                self.engine.sup.set_hold(from.hold_reason()); // 원래대로 (코딩이었으면 다음 요청 때 다시 뜬다)
                return Err(e);
            }
            self.set_mode(to);
            return Ok(());
        }
        if force {
            self.cancel_all().await;
        }
        if let Some(what) = self.busy().await {
            if !force {
                return Err(format!("{what} 이(가) 진행 중입니다. 끝난 뒤 바꾸거나, '모델 전환' 메뉴에서 작업을 중단하고 바꾸세요."));
            }
        }
        self.say("3D 스튜디오를 끄는 중…");
        self.stop_studio().await;
        if let Some(what) = self.busy().await {
            return Err(format!("{what} 이(가) 이 서버 밖에서 켠 3D 스튜디오에서 돌고 있어 끌 수 없습니다. 그 창에서 먼저 끝내세요."));
        }
        self.set_mode(to);
        if to == Mode::Off {
            self.say("하던 코딩 요청이 끝나면 Qwen4 를 내립니다…");
            self.engine.hold(to.hold_reason().unwrap_or(""), force).await;
            return Ok(());
        }
        self.engine.sup.set_hold(None);
        self.say("Qwen4 를 올리는 중… (1분 안팎)");
        self.engine.sup.ensure(LOAD_TIMEOUT).await
    }

    /// 서버가 뜰 때 저장된 모드대로
    pub async fn resume(self: &Arc<Self>) {
        let r = match self.mode() {
            Mode::Coding => self.engine.sup.ensure(LOAD_TIMEOUT).await,
            Mode::Model3d => self.apply(Mode::Model3d, false).await,
            Mode::Anim2d | Mode::Off => Ok(()),
        };
        if let Err(e) = r {
            tracing::warn!("시작 준비 실패: {e}");
        }
    }

    /// 새 작업부터
    pub fn jobs_public(&self) -> Vec<Value> {
        self.jobs.lock().unwrap().iter().rev().map(Job::public).map(|mut v| { self.mark_place(&mut v); v }).collect()
    }

    pub async fn status(&self) -> Value {
        let running = self.catalog().await.is_some();
        let swap = Command::new("/usr/sbin/sysctl").args(["-n", "vm.swapusage"]).output().await;
        json!({
            "mode": self.mode(), "switching": self.progress.lock().unwrap().clone(),
            "engine": {"running": self.engine.sup.is_running(), "model": self.engine.sup.model_name()},
            "studio": {
                "installed": self.installed(), "running": running, "parts": self.parts(),
                "busy": if running { self.busy().await } else { None },
                "url": format!("http://127.0.0.1:{}/viewer/studio.html", self.port),
            },
            "swap": swap.ok().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()),
            "jobs": self.jobs_public(),
            "queue": self.queue_status(),
        })
    }

    /// 지금 차례인 작업과 줄에 선 작업 (3D · 2D 공용)
    pub fn queue_status(&self) -> Value {
        json!({"running": *self.turn.lock().unwrap(), "waiting": self.queue.lock().unwrap().iter().collect::<Vec<_>>()})
    }

    // ---- 그림 ---------------------------------------------------------------------
    fn uploads(&self) -> PathBuf {
        self.state_dir.join("model3d/uploads")
    }

    /// 그림을 확인해 PNG 로 저장하고 번호를 돌려준다
    pub fn save_image(&self, data: &[u8]) -> Result<String, String> {
        if data.is_empty() || data.len() > MAX_IMAGE {
            return Err("image must be 1 byte to 25 MB".into());
        }
        let kind = image::guess_format(data).map_err(|_| "not an image (use PNG, JPG or WebP)".to_string())?;
        if !matches!(kind, image::ImageFormat::Png | image::ImageFormat::Jpeg | image::ImageFormat::WebP) {
            return Err("not an image (use PNG, JPG or WebP)".into());
        }
        let mut reader = image::ImageReader::with_format(std::io::Cursor::new(data), kind);
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(8192);
        limits.max_image_height = Some(8192);
        reader.limits(limits);
        let img = reader.decode().map_err(|e| format!("cannot read the image: {e}"))?; // 투명 배경은 그대로 둔다
        let dir = self.uploads();
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let id = random_hex();
        img.save_with_format(dir.join(format!("{id}.png")), image::ImageFormat::Png).map_err(|e| e.to_string())?;
        // 오래된 그림 정리
        let mut all: Vec<_> = std::fs::read_dir(&dir)
            .map(|rd| rd.flatten().filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path()))).collect())
            .unwrap_or_default();
        all.sort();
        for (_, p) in all.iter().take(all.len().saturating_sub(KEEP_UPLOADS)) {
            let _ = std::fs::remove_file(p);
        }
        Ok(id)
    }

    pub fn save_base64(&self, text: &str) -> Result<String, String> {
        use base64::Engine as _;
        let raw = text.split_once("base64,").map(|x| x.1).unwrap_or(text);
        let data = base64::engine::general_purpose::STANDARD.decode(raw.trim()).map_err(|e| format!("image_base64: {e}"))?;
        self.save_image(&data)
    }

    // ---- 3D 작업 ------------------------------------------------------------------
    fn active_job(&self) -> Option<Job> {
        self.jobs.lock().unwrap().iter().find(|j| j.working()).cloned()
    }

    pub fn job(&self, id: &str) -> Option<Value> {
        let g = self.jobs.lock().unwrap();
        let mut v = if id.is_empty() { g.last() } else { g.iter().find(|j| j.id == id) }.map(Job::public)?;
        drop(g);
        self.mark_place(&mut v);
        Some(v)
    }

    fn edit(&self, id: &str, f: impl FnOnce(&mut Job)) {
        if let Some(j) = self.jobs.lock().unwrap().iter_mut().find(|j| j.id == id) {
            f(j);
        }
    }

    fn save_jobs(&self) {
        let list: Vec<Value> = self.jobs.lock().unwrap().iter().filter(|j| !j.active()).map(Job::saved).collect();
        let dir = self.state_dir.join("model3d");
        let r = std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(dir.join("jobs.json"), json!(list).to_string()));
        if let Err(e) = r {
            tracing::warn!("3D 작업 목록을 저장하지 못함: {e}");
        }
    }

    fn cancelled(&self, id: &str) -> bool {
        self.jobs.lock().unwrap().iter().any(|j| j.id == id && j.cancel)
    }

    fn slim_dir(&self, id: &str) -> PathBuf {
        self.state_dir.join("model3d/bones").join(id)
    }

    /// 끝난 작업의 리깅 결과를 다른 뼈 수로 바꾼다 (다시 리깅하지 않고 원본에서 줄인다)
    pub async fn set_bones(&self, id: &str, detail: &str) -> Result<Value, String> {
        let detail = bones_of(detail)?;
        let job = self.jobs.lock().unwrap().iter().find(|j| j.id == id).cloned().ok_or("no such 3D job")?;
        if job.active() {
            return Err("the job is still running".into());
        }
        if !job.files.contains_key("rigged") && !job.files.contains_key("animated") {
            return Err("that job has no rigged model".into());
        }
        self.reduce(id, detail).await?;
        self.save_jobs();
        self.job(id).ok_or_else(|| "no such 3D job".into())
    }

    async fn reduce(&self, id: &str, detail: &'static str) -> Result<(), String> {
        let files = self.jobs.lock().unwrap().iter().find(|j| j.id == id).map(|j| j.files.clone()).unwrap_or_default();
        let mut slim = Map::new();
        for step in ["rigged", "animated"] {
            let Some(from) = files.get(step).and_then(Value::as_str).filter(|_| detail != "full") else { continue };
            let to = self.slim_dir(id).join(detail).join(Path::new(from).file_name().unwrap_or_default());
            let run = tokio::process::Command::new(self.dir.join("vendor/SkinTokens/.venv/bin/python"))
                .args(["-c", BONES_PY]).arg(&self.dir).arg(from).arg(&to).arg(detail)
                .stdin(Stdio::null()).kill_on_drop(true).output();
            let o = tokio::time::timeout(Duration::from_secs(60), run).await.map_err(|_| "시간 초과".to_string())?.map_err(|e| e.to_string())?;
            if !o.status.success() {
                let e = String::from_utf8_lossy(&o.stderr);
                return Err(take(e.trim().lines().last().unwrap_or("알 수 없는 오류"), 200));
            }
            slim.insert(step.into(), json!(to));
        }
        self.edit(id, |j| (j.rig_detail, j.slim) = (detail, slim));
        Ok(())
    }

    pub fn submit(self: &Arc<Self>, req: JobReq) -> Result<Value, String> {
        // 그림과 글을 함께 주면 그림을 글대로 다듬은 뒤 만든다
        let edit = !req.prompt.trim().is_empty() && !req.image_id.is_empty();
        let from_text = !req.prompt.trim().is_empty() && !edit;
        let more = !req.from_job.is_empty();
        if [from_text, more, !req.image_id.is_empty()].iter().filter(|x| **x).count() != 1 {
            return Err("give a picture (with an optional description of changes), a description, or a job to continue".into());
        }
        let mut req = req;
        // all = 다시 찍은 것(take B)을 뺀 모든 동작
        let every: Vec<String> = self.move_list()["presets"].as_array().into_iter().flatten().filter(|p| p["alternate_take"] != true).filter_map(|p| p["id"].as_str().map(String::from)).collect();
        req.moves = expand_moves(&req.moves, &every)?;
        if !req.moves.is_empty() {
            // 첫 동작은 스튜디오가 만들고, 나머지는 그 리깅으로 이어 만들어 한 파일에 합친다
            if req.motion.is_empty() {
                req.motion = req.moves[0].clone();
            } else {
                let first = req.motion.clone();
                req.moves.retain(|m| *m != first);
                req.moves.insert(0, first);
            }
            if !more && req.up_to.is_empty() {
                req.up_to = "animated".into();
            }
        }
        let copy = !req.copy_from.is_empty();
        if copy {
            if !["", "rig", "motion"].contains(&req.copy_mode.as_str()) {
                return Err("copy_mode must be rig or motion".into());
            }
            if !req.up_to.is_empty() && req.up_to != "rigged" || !req.motion.is_empty() {
                return Err("copy_from brings its own animations: leave out move, and leave up_to empty or 'rigged'".into());
            }
            if let RigSource::File(_) = self.rig_source(&req.copy_from)? {
                blender().ok_or("Blender is not installed (needed to read the source asset)")?;
            }
            req.up_to = "rigged".into();
        }
        let mut made = Map::new();
        if req.prompt.chars().count() > 2000 {
            return Err("the description is too long (at most 2000 characters)".into());
        }
        let mut steps = if more {
            let old = self.jobs.lock().unwrap().iter().find(|j| j.id == req.from_job).cloned().ok_or("no such 3D job to continue")?;
            if old.active() {
                return Err(format!("3D job '{}' has not finished yet ({}). Continue it after it is done", old.title, old.status));
            }
            req.kind = old.kind.into();
            if req.name.trim().is_empty() {
                req.name = match self.rig_name(&req.copy_from) {
                    Some(n) if copy => format!("{}_{n}", old.title),
                    _ => old.title.clone(),
                };
            }
            if req.rig_detail.is_empty() {
                req.rig_detail = old.rig_detail.into();
            }
            let root = std::fs::canonicalize(self.dir.join("output")).map_err(|e| e.to_string())?;
            for (k, v) in &old.files {
                if let Some(rel) = v.as_str().map(Path::new).filter(|p| p.is_file()).and_then(|p| p.strip_prefix(&root).ok()) {
                    made.insert(k.clone(), json!(rel.to_string_lossy()));
                }
            }
            // 예전 작업 기록에는 그림이 없다. 모델 폴더 이름(<그림>__pixal3d__…)으로 찾는다: 그림 색 입히기와 얼굴 정밀에 필요
            if !made.contains_key("picture") {
                if let Some(rel) = made.get("model").and_then(Value::as_str).and_then(|m| picture_of(&root, m)) {
                    made.insert("picture".into(), json!(rel));
                }
            }
            let have: Vec<&str> = made.keys().map(String::as_str).collect();
            let steps = if copy && have.contains(&"rigged") && req.detail.is_empty() && req.target.is_empty() && req.faces.is_none() && req.texture_size.is_none() {
                if req.kind == "prop" {
                    return Err("rigging and animation work on humanoid characters only (kind='character')".into());
                }
                vec![]
            } else if req.detail.is_empty() && req.target.is_empty() && req.faces.is_none() && req.texture_size.is_none() {
                plan_more(&req.kind, &have, &req.up_to, &req.motion)?
            } else {
                plan_redo(&req.kind, &have, &req.up_to, &req.motion)?
            };
            // 다시 만드는 단계가 예전 결과의 키 · 뼈 이름 · 동작을 잃지 않게 한다
            let path = |k: &str| old.files.get(k).and_then(Value::as_str);
            if let Some((height, unity)) = path("rigged").or(path("finished")).and_then(|p| glb_look(Path::new(p))) {
                req.height_m = req.height_m.or(height);
                if req.bone_names.is_empty() && unity {
                    req.bone_names = "unity".into();
                }
            }
            if steps.contains(&"animated") && req.motion.is_empty() {
                req.motion = path("animated").and_then(|p| Path::new(p).file_stem()?.to_str()?.rsplit_once('_')).map_or(String::new(), |x| x.1.into());
            }
            made.retain(|k, _| k != "animated" && k != "copied" && !steps.contains(&k.as_str()));
            steps
        } else {
            plan(&req.kind, &req.up_to)?
        };
        if steps.contains(&"finished") {
            mcp_finish(&mut req);
        }
        let image = if more {
            None
        } else if from_text {
            steps.insert(0, "picture");
            None
        } else {
            if !is_hex32(&req.image_id) {
                return Err("image_id is invalid".into());
            }
            if edit {
                steps.insert(0, "picture");
            }
            Some(std::fs::read(self.uploads().join(format!("{}.png", req.image_id))).map_err(|_| "unknown image_id (upload the image again)".to_string())?)
        };
        if copy {
            steps.push("copied");
        }
        let rig_detail = bones_of(&req.rig_detail)?;
        chain_form(&req, "", &steps, 0, None, None)?; // 값이 틀렸으면 Qwen4 를 내리기 전에 알린다
        if !self.installed() {
            return Err(format!("AssetFurnace is not installed at {}", self.dir.display()));
        }
        let parts = self.parts();
        if (from_text || edit) && parts["picture"] != true {
            return Err("the picture engine (FLUX.2) is not installed yet".into());
        }
        if parts["model3d"] != true {
            return Err("the 3D engine (Pixal3D) is not installed yet".into());
        }
        if steps.contains(&"rigged") && parts["rig"] != true {
            return Err("the rigging engine (SkinTokens) is not installed yet".into());
        }
        if steps.contains(&"finished") && req.detail == "hero" && parts["hero"] != true {
            return Err("the face upscaler (Real-ESRGAN, 67 MB) is not installed: run scripts/bootstrap_upscaler.py in image-to-3dlab".into());
        }
        let title = match req.name.trim() {
            "" if from_text => take(req.prompt.trim(), 40),
            "" => "model".to_string(),
            n => take(n, 60),
        };
        // 이어 만드는 동안 원본 작업을 지워도 쓰는 파일이 남도록 처음부터 적어 둔다
        let output = std::fs::canonicalize(self.dir.join("output")).unwrap_or_default();
        let shot = (steps == ["copied"]).then(|| self.jobs.lock().unwrap().iter().find(|j| j.id == req.from_job).and_then(|j| j.preview.clone())).flatten();
        let base: Map<String, Value> = made.iter().filter_map(|(k, v)| Some((k.clone(), json!(output.join(v.as_str()?))))).collect();
        let job = Job {
            id: random_hex(), title, kind: kind_of(&req.kind), source: take(&req.source, 60), steps, status: "queued", message: "대기 중".into(), error: String::new(), chain: String::new(),
            run: Value::Null, files: base, rig_detail, slim: Map::new(), preview: None, started: now_secs(), ended: None, cancel: false, remove: false,
            plan: Some(Arc::new(Plan { req: req.clone(), made: made.clone(), asked: now_secs() })),
        };
        let id = job.id.clone();
        {
            let mut g = self.jobs.lock().unwrap();
            if g.len() >= KEEP_JOBS {
                // 끝난 것 중 가장 오래된 것을 뺀다
                let at = g.iter().position(|j| !j.active()).unwrap_or(0);
                let old = g.remove(at);
                let _ = std::fs::remove_dir_all(self.slim_dir(&old.id));
                if let Some(p) = old.preview {
                    let _ = std::fs::remove_file(p);
                }
            }
            g.push(job);
            self.enqueue(&id);
        }
        if let Some(from) = shot {
            let to = self.state_dir.join("model3d/previews").join(format!("{id}.png"));
            if std::fs::copy(from, &to).is_ok() {
                self.edit(&id, |j| j.preview = Some(to));
            }
        }
        let out = self.job(&id).unwrap_or(Value::Null);
        self.save_pending();
        self.start(id, req, image, made);
        Ok(out)
    }

    /// 줄에 선 작업 하나를 돌린다: 차례를 기다렸다가 만들고, 끝나면 기록한다
    fn start(self: &Arc<Self>, id: String, req: JobReq, image: Option<Vec<u8>>, made: Map<String, Value>) {
        let me = self.clone();
        tokio::spawn(async move {
            let turn = me.wait_turn(&id, || me.cancelled(&id)).await;
            let r = match &turn {
                Ok(_) => {
                    me.edit(&id, |j| (j.status, j.message, j.started) = ("preparing", "준비 중".into(), now_secs()));
                    me.run(&id, &req, image.as_deref(), &made).await
                }
                Err(e) => Err(e.clone()),
            };
            me.edit(&id, |j| {
                j.ended = Some(now_secs());
                match &r {
                    Ok(()) => (j.status, j.message) = ("done", "완료".into()),
                    Err(_) if j.cancel => (j.status, j.message) = ("cancelled", "취소했습니다".into()),
                    Err(e) => (j.status, j.error) = ("error", e.clone()),
                }
            });
            if me.jobs.lock().unwrap().iter().any(|j| j.id == id && j.remove) {
                if let Err(e) = me.erase(&id) {
                    tracing::warn!("[3D] 지우기 실패: {e}");
                    me.edit(&id, |j| (j.remove, j.error) = (false, format!("지우지 못했습니다: {e}")));
                }
            }
            me.save_jobs();
            me.save_pending();
            drop(turn);
            tracing::info!("[3D] {id} {}", r.as_ref().err().map(String::as_str).unwrap_or("완료"));
        });
    }

    /// 끝나지 않은 작업(줄에 선 것 · 도는 것)을 적어 둔다: data/model3d/pending.json
    fn save_pending(&self) {
        let list: Vec<Value> = self.jobs.lock().unwrap().iter().filter(|j| j.active() && !j.cancel).filter_map(|j| {
            let p = j.plan.as_ref()?;
            Some(json!({"job": j.saved(), "req": p.req, "made": p.made, "asked": p.asked}))
        }).collect();
        let dir = self.state_dir.join("model3d");
        if let Err(e) = std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(dir.join("pending.json"), json!(list).to_string())) {
            tracing::warn!("3D 대기 목록을 저장하지 못함: {e}");
        }
    }

    /// 서버를 다시 켠 뒤: 적어 둔 작업을 대기 상태로 되살리고 (처음 줄 선 시각, id) 를 돌려준다. 줄에 세우는 것은 resume_queue 가 한다
    pub(crate) fn restore_pending(&self) -> Vec<(f64, String)> {
        let list: Vec<Value> = std::fs::read_to_string(self.state_dir.join("model3d/pending.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        let mut out = Vec::new();
        let mut g = self.jobs.lock().unwrap();
        for e in list {
            let mut v = e["job"].clone();
            v["status"] = json!("done"); // restore 는 끝난 것만 받는다
            let (Some(mut job), Ok(req)) = (Job::restore(&v), serde_json::from_value::<JobReq>(e["req"].clone())) else { continue };
            if g.iter().any(|j| j.id == job.id) {
                continue;
            }
            let asked = e["asked"].as_f64().unwrap_or(job.started);
            (job.status, job.message, job.ended, job.run) = ("queued", "대기 중 (서버를 다시 켜서 줄을 다시 섰습니다)".into(), None, Value::Null);
            job.plan = Some(Arc::new(Plan { req, made: e["made"].as_object().cloned().unwrap_or_default(), asked }));
            out.push((asked, job.id.clone()));
            g.push(job);
        }
        out
    }

    /// 되살린 작업을 다시 돌린다 (줄에 세운 뒤에 부른다)
    fn start_restored(self: &Arc<Self>, ids: &[String]) {
        for id in ids {
            let Some(plan) = self.jobs.lock().unwrap().iter().find(|j| j.id == *id).and_then(|j| j.plan.clone()) else { continue };
            let req = plan.req.clone();
            let image = (req.from_job.is_empty() && !req.image_id.is_empty()).then(|| std::fs::read(self.uploads().join(format!("{}.png", req.image_id))).ok()).flatten();
            if req.from_job.is_empty() && !req.image_id.is_empty() && image.is_none() {
                self.edit(id, |j| (j.status, j.error, j.ended) = ("error", "다시 켠 뒤 그림 파일을 찾지 못했습니다".into(), Some(now_secs())));
                self.queue.lock().unwrap().retain(|x| x != id);
                continue;
            }
            self.start(id.clone(), req, image, plan.made.clone());
        }
        self.save_jobs();
    }

    async fn run(self: &Arc<Self>, id: &str, req: &JobReq, image: Option<&[u8]>, made: &Map<String, Value>) -> Result<(), String> {
        const STOP: &str = "cancelled";
        // 리깅된 모델에 옮기기만 할 때는 3D 엔진이 필요 없다: Qwen4 도 그대로 둔다
        if self.jobs.lock().unwrap().iter().any(|j| j.id == id && j.steps == ["copied"]) {
            return self.copy_rig(id, req).await;
        }
        self.edit(id, |j| j.message = "Qwen4 를 내리고 3D 스튜디오를 켜는 중".into());
        self.apply(Mode::Model3d, false).await?;
        if self.cancelled(id) {
            return Err(STOP.into());
        }
        let job = self.jobs.lock().unwrap().iter().find(|j| j.id == id).cloned().ok_or("job not found")?;
        let motion = if job.steps.contains(&"animated") { Some(self.pick_move(&req.motion).await?) } else { None };
        let mut extra = Vec::new();
        if motion.is_some() {
            for m in req.moves.iter().skip(1) {
                let m = self.pick_move(m).await?;
                if Some(&m) != motion.as_ref() && !extra.contains(&m) {
                    extra.push(m);
                }
            }
        }
        let edited = match image {
            Some(i) if !req.prompt.trim().is_empty() => Some(self.redraw(id, i, &req.prompt).await?),
            _ => None,
        };
        let image = edited.as_deref().or(image);
        // 그림이 이미 있으면 스튜디오에는 그리기를 시키지 않는다
        let steps: Vec<&str> = job.steps.iter().copied().filter(|s| image.is_none() || *s != "picture").collect();
        let prompt = if image.is_none() && !req.prompt.trim().is_empty() { Some(self.compose(req).await?) } else { None };
        let mut seed = [0u8; 4];
        let _ = getrandom::fill(&mut seed);
        let mut form = chain_form(req, &job.title, &steps, u32::from_le_bytes(seed) >> 8, motion.as_deref(), prompt.as_deref())?;
        if let Some(f) = form.iter_mut().find(|f| f.0 == "made") {
            f.1 = json!(made).to_string();
        }
        let boundary = format!("yang{}", random_hex());
        let name = format!("{}.png", safe_file(&job.title));
        let body = multipart(&form, image.map(|i| (name.as_str(), i)), &boundary);
        let r = self
            .http
            .post(self.url("api/chains"))
            .header("content-type", format!("multipart/form-data; boundary={boundary}"))
            .header("x-assetfurnace-client", "agent")
            .timeout(Duration::from_secs(60))
            .body(body)
            .send()
            .await
            .map_err(|e| format!("3D 스튜디오 연결 실패: {e}"))?;
        let chain = Self::answer(r).await?["id"].as_str().ok_or("3D 스튜디오가 작업 번호를 주지 않음")?.to_string();
        self.edit(id, |j| (j.status, j.chain, j.message) = ("running", chain.clone(), "3D 모델을 만드는 중".into()));
        let (mut misses, mut told) = (0, false);
        let run = loop {
            if self.cancelled(id) && !told {
                match self.post(&format!("api/chains/{chain}/cancel")).await {
                    Ok(_) => told = true,
                    Err(e) => tracing::warn!("[3D] 멈추기 요청 실패 (다시 시도): {e}"),
                }
            }
            match self.get(&format!("api/chains/{chain}"), 20).await {
                Ok(v) => {
                    misses = 0;
                    self.edit(id, |j| {
                        j.message = match (j.remove, j.cancel) {
                            (true, _) => "멈추고 지우는 중".into(),
                            (_, true) => "멈추는 중".into(),
                            _ => v["message"].as_str().unwrap_or("").to_string(),
                        };
                        j.run = v.clone();
                    });
                    self.collect(id, &v);
                    if v["status"] != "running" {
                        break v;
                    }
                }
                Err(e) => {
                    misses += 1;
                    if misses >= 5 {
                        return Err(e);
                    }
                }
            }
            tokio::time::sleep(Duration::from_secs(3)).await;
        };
        if run["status"] != "done" {
            return Err(run["error"].as_str().filter(|s| !s.is_empty()).unwrap_or("3D 작업이 중단되었습니다").to_string());
        }
        if let (Some(first), false) = (&motion, extra.is_empty()) {
            self.more_moves(id, &job.title, &run["made"], first, &extra, req).await?;
        }
        if job.rig_detail != "full" {
            self.edit(id, |j| j.message = "손가락 뼈를 줄이는 중".into());
            if let Err(e) = self.reduce(id, job.rig_detail).await {
                tracing::warn!("[3D] 손가락 뼈 줄이기 실패: {e}");
                self.edit(id, |j| {
                    j.rig_detail = "full";
                    if let Some(r) = j.run.as_object_mut() {
                        r.insert("note".into(), json!(format!("손가락 뼈를 줄이지 못해 마디까지 모두 들어 있습니다: {e}")));
                    }
                });
            }
        }
        self.edit(id, |j| j.message = "미리보기를 만드는 중".into());
        match self.preview(id, &run["made"]).await {
            Ok(p) => self.edit(id, |j| j.preview = Some(p)),
            Err(e) => tracing::warn!("[3D] 미리보기 실패: {e}"),
        }
        if req.copy_from.is_empty() { Ok(()) } else { self.copy_rig(id, req).await }
    }

    /// 스튜디오의 동작 목록 (presets.json). 스튜디오가 꺼져 있어도 읽힌다
    pub fn move_list(&self) -> Value {
        let file = self.dir.join("image_to_3dlab/motions/presets.json");
        let v: Value = std::fs::read(file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let presets: Vec<Value> = v["presets"].as_array().into_iter().flatten().map(|p| {
            json!({"id": p["id"], "label": p["label"], "seconds": p["seconds"], "in_place": p["in_place"], "loop": p.get("loop").cloned().unwrap_or(json!(true)), "alternate_take": p["take"].as_u64().unwrap_or(0) > 0})
        }).collect();
        let sets: Map<String, Value> = MOVE_SETS.iter().map(|(n, l)| (n.to_string(), if *n == "all" { json!("every move") } else { json!(l) })).collect();
        json!({"presets": presets, "aliases": v["aliases"], "sets": sets})
    }

    /// 첫 동작을 만든 리깅에 나머지 동작을 하나씩 만들어, 모두 한 GLB(클립 여러 개)로 합친다
    async fn more_moves(&self, id: &str, title: &str, made: &Value, first: &str, extra: &[String], req: &JobReq) -> Result<(), String> {
        let root = std::fs::canonicalize(self.dir.join("output")).map_err(|e| e.to_string())?;
        let file = |step: &str| -> Option<PathBuf> {
            let p = self.jobs.lock().unwrap().iter().find(|j| j.id == id)?.files.get(step)?.as_str().map(PathBuf::from)?;
            p.is_file().then_some(p)
        };
        let rigged = match made["rigged"].as_str() {
            Some(r) => r.to_string(),
            None => file("rigged").and_then(|p| p.strip_prefix(&root).ok().map(|r| r.to_string_lossy().into_owned())).ok_or("동작을 더 넣을 리깅 모델이 없습니다")?,
        };
        let base = file("animated").ok_or("첫 동작 파일이 없습니다")?;
        let mut parts = vec![(first.to_string(), base.clone())];
        let settings = Value::Object(move_settings(req)?).to_string();
        let total = extra.len() + 1;
        for (i, m) in extra.iter().enumerate() {
            self.edit(id, |j| j.message = format!("동작 {}/{total} 만드는 중: {m}", i + 2));
            let form: Vec<(String, String)> = vec![
                ("title".into(), format!("{title} · {m}")),
                ("steps".into(), json!(["animated"]).to_string()),
                ("want".into(), "character".into()),
                ("made".into(), json!({"rigged": rigged}).to_string()),
                ("first_move".into(), m.clone()),
                ("move_settings".into(), settings.clone()),
            ];
            let v = self.chain_now(id, &form).await?;
            let rel = v["made"]["animated"].as_str().ok_or_else(|| format!("동작 '{m}' 파일이 없습니다"))?;
            let path = std::fs::canonicalize(root.join(rel)).ok().filter(|p| p.starts_with(&root) && p.is_file()).ok_or_else(|| format!("동작 '{m}' 파일이 없습니다"))?;
            parts.push((m.clone(), path));
        }
        self.edit(id, |j| j.message = format!("동작 {total}개를 한 파일로 합치는 중"));
        // <모델>_<첫 동작>.glb → <모델>_moves<n>.glb
        let stem = base.file_stem().and_then(|s| s.to_str()).unwrap_or("model");
        let stem = stem.strip_suffix(&format!("_{first}")).unwrap_or(stem).to_string();
        let to = base.with_file_name(format!("{stem}_moves{total}.glb"));
        let mut cmd = Command::new(self.dir.join("vendor/SkinTokens/.venv/bin/python"));
        cmd.args(["-c", MERGE_PY]).arg(&to);
        for (name, p) in &parts {
            cmd.arg(format!("{name}={}", p.display()));
        }
        let o = tokio::time::timeout(Duration::from_secs(120), cmd.stdin(Stdio::null()).kill_on_drop(true).output()).await.map_err(|_| "시간 초과".to_string())?.map_err(|e| e.to_string())?;
        let got = last_json(&o.stdout).filter(|_| o.status.success() && to.is_file()).ok_or_else(|| take(String::from_utf8_lossy(&o.stderr).trim().lines().last().unwrap_or("동작을 합치지 못했습니다"), 200))?;
        let clips: Vec<String> = got["clips"].as_array().into_iter().flatten().filter_map(|c| c.as_str().map(String::from)).collect();
        self.edit(id, |j| {
            j.files.insert("animated".into(), json!(to));
            if let Some(r) = j.run.as_object_mut() {
                r.insert("note".into(), json!(format!("동작 {}개를 한 파일에 넣었습니다: {}", clips.len(), clips.join(", "))));
                r.insert("clips".into(), json!(clips));
            }
        });
        Ok(())
    }

    /// 스튜디오에 짧은 작업(동작 하나 등)을 맡기고 끝날 때까지 기다린다. 작업 목록의 파일은 건드리지 않는다
    async fn chain_now(&self, id: &str, form: &[(String, String)]) -> Result<Value, String> {
        let boundary = format!("yang{}", random_hex());
        let r = self.http.post(self.url("api/chains"))
            .header("content-type", format!("multipart/form-data; boundary={boundary}"))
            .header("x-assetfurnace-client", "agent")
            .timeout(Duration::from_secs(60))
            .body(multipart(form, None, &boundary))
            .send().await.map_err(|e| format!("3D 스튜디오 연결 실패: {e}"))?;
        let chain = Self::answer(r).await?["id"].as_str().ok_or("3D 스튜디오가 작업 번호를 주지 않음")?.to_string();
        let (mut misses, mut told) = (0, false);
        loop {
            if self.cancelled(id) && !told {
                told = self.post(&format!("api/chains/{chain}/cancel")).await.is_ok();
            }
            match self.get(&format!("api/chains/{chain}"), 20).await {
                Ok(v) if v["status"] == "running" => misses = 0,
                Ok(v) if v["status"] == "done" => return Ok(v),
                Ok(v) => return Err(if told { "cancelled".into() } else { v["error"].as_str().filter(|s| !s.is_empty()).unwrap_or("동작 만들기가 중단되었습니다").to_string() }),
                Err(e) => {
                    misses += 1;
                    if misses >= 5 {
                        return Err(e);
                    }
                }
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    }

    fn assets_dir(&self) -> PathBuf {
        self.state_dir.join("model3d/assets")
    }

    fn rig_source(&self, from: &str) -> Result<RigSource, String> {
        if is_hex32(from) {
            let ready = self.assets_dir().join(format!("{from}.npz"));
            if ready.is_file() {
                return Ok(RigSource::Ready(ready));
            }
            let job = self.jobs.lock().unwrap().iter().find(|j| j.id == from).cloned().ok_or("copy_from: no such asset or 3D job")?;
            let file = ["copied", "animated", "rigged"].into_iter().filter_map(|s| job.files.get(s)?.as_str()).map(PathBuf::from).find(|p| p.is_file());
            return file.map(RigSource::File).ok_or_else(|| "copy_from: that job has no rigged model".into());
        }
        let path = if from.starts_with('/') { std::fs::canonicalize(from).ok() } else { model_path(&self.dir.join("output"), from) };
        path.filter(|p| p.is_file() && is_rig_file(p)).map(RigSource::File).ok_or_else(|| "copy_from: not a readable .fbx or .glb file".into())
    }

    /// 원본의 이름 (결과를 알아보기 쉽게 제목에 붙인다)
    fn rig_name(&self, from: &str) -> Option<String> {
        let v: Option<Value> = std::fs::read(self.assets_dir().join(format!("{from}.json"))).ok().filter(|_| is_hex32(from)).and_then(|b| serde_json::from_slice(&b).ok());
        let name = match v {
            Some(v) => v["name"].as_str()?.to_string(),
            None if is_hex32(from) => self.jobs.lock().unwrap().iter().find(|j| j.id == from)?.title.clone(),
            None => Path::new(from).file_stem()?.to_str()?.split("__").next()?.to_string(),
        };
        Some(take(&name, 24))
    }

    /// FBX · GLB 에서 뼈대와 동작만 뽑는다 (Blender, 화면 없이). {bones, clips}
    async fn read_rig(&self, from: &Path, to: &Path) -> Result<Value, String> {
        let dir = to.parent().ok_or("잘못된 경로")?;
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let script = dir.join(format!("{}.py", random_hex()));
        std::fs::write(&script, READ_PY).map_err(|e| e.to_string())?;
        let run = Command::new(blender().ok_or("Blender 가 설치되어 있지 않습니다")?)
            .args(["-b", "--factory-startup", "--python-exit-code", "1", "--python"]).arg(&script).arg("--").arg(from).arg(to)
            .stdin(Stdio::null()).kill_on_drop(true).output();
        let done = tokio::time::timeout(READ_TIMEOUT, run).await;
        let _ = std::fs::remove_file(&script);
        let o = done.map_err(|_| "원본을 읽는 데 너무 오래 걸립니다".to_string())?.map_err(|e| e.to_string())?;
        match last_json(&o.stdout) {
            Some(v) if to.is_file() => Ok(v),
            _ => Err(rig_error(&format!("{}\n{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr)))),
        }
    }

    /// 이 작업의 리깅된 모델에 원본의 뼈대·동작을 옮긴다. 멈추면 바로 끝낸다
    async fn copy_rig(&self, id: &str, req: &JobReq) -> Result<(), String> {
        let stop = async {
            while !self.cancelled(id) {
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
        };
        tokio::select! {
            r = self.copy_rig_now(id, req) => r,
            _ = stop => Err("cancelled".into()),
        }
    }

    async fn copy_rig_now(&self, id: &str, req: &JobReq) -> Result<(), String> {
        self.edit(id, |j| {
            (j.status, j.message) = ("running", "원본의 뼈대와 동작을 읽는 중".into());
            if !j.run.is_object() {
                j.run = json!({});
            }
            (j.run["current"], j.run["percent"]) = (json!("copied"), Value::Null);
        });
        let target = self.jobs.lock().unwrap().iter().find(|j| j.id == id).and_then(|j| j.files.get("rigged")?.as_str().map(PathBuf::from)).ok_or("리깅된 모델이 없습니다")?;
        let temp = self.state_dir.join("model3d/tmp").join(format!("{id}.npz"));
        let source = match self.rig_source(&req.copy_from)? {
            RigSource::Ready(p) => p,
            RigSource::File(p) => {
                self.read_rig(&p, &temp).await?;
                temp.clone()
            }
        };
        self.edit(id, |j| j.message = "뼈대와 동작을 옮기는 중".into());
        let output = std::fs::canonicalize(self.dir.join("output")).map_err(|e| e.to_string())?;
        let stem = target.file_stem().and_then(|s| s.to_str()).unwrap_or("model").trim_end_matches("_rigged").to_string();
        let to = output.join(format!("animate/{stem}__copy__{}/{stem}_copied.glb", &id[..8]));
        let mode = if req.copy_mode == "motion" { "motion" } else { "rig" };
        let run = Command::new(self.dir.join("vendor/SkinTokens/.venv/bin/python"))
            .args(["-c", COPY_PY]).arg(&self.dir).arg(&target).arg(&source).arg(&to).arg(mode)
            .stdin(Stdio::null()).kill_on_drop(true).output();
        let done = tokio::time::timeout(READ_TIMEOUT, run).await;
        let _ = std::fs::remove_file(&temp);
        let o = done.map_err(|_| "시간 초과".to_string())?.map_err(|e| e.to_string())?;
        let got = last_json(&o.stdout).filter(|_| to.is_file() && o.status.success()).ok_or_else(|| rig_error(&String::from_utf8_lossy(&o.stderr)))?;
        self.edit(id, |j| {
            j.files.insert("copied".into(), json!(to));
            let clips = got["clips"].as_array().map_or(0, Vec::len);
            let kind = if mode == "rig" { format!("원본의 뼈대({}개)", got["bones"]) } else { "지금 뼈대".into() };
            let tail = if clips == 0 { "원본에 동작이 없어 뼈대만 옮겼습니다.".to_string() } else { format!("동작 {clips}개를 옮겼습니다.") };
            j.run["note"] = json!(format!("{kind}에 {tail}"));
        });
        Ok(())
    }

    /// 올린 FBX · GLB 에서 뼈대·동작만 남겨 원본 목록에 넣는다. 올린 파일은 남기지 않는다
    pub async fn import_asset(&self, name: &str, data: &[u8]) -> Result<Value, String> {
        let ext = Path::new(name).extension().and_then(|x| x.to_str()).unwrap_or("").to_ascii_lowercase();
        if !is_rig_file(Path::new(name)) || !(data.starts_with(b"glTF") || data.starts_with(b"Kaydara FBX Binary")) {
            return Err("FBX(바이너리) 또는 GLB 파일만 쓸 수 있습니다".into());
        }
        let (id, dir) = (random_hex(), self.assets_dir());
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let (raw, npz) = (dir.join(format!("{id}.{ext}")), dir.join(format!("{id}.npz")));
        let r = match tokio::fs::write(&raw, data).await {
            Ok(()) => self.read_rig(&raw, &npz).await,
            Err(e) => Err(e.to_string()),
        };
        let _ = std::fs::remove_file(&raw);
        let info = r.and_then(|v| {
            let title = Path::new(name).file_stem().map(|s| take(&s.to_string_lossy(), 60)).unwrap_or_default();
            let info = json!({"id": id, "name": title, "bones": v["bones"], "clips": v["clips"], "time": now_secs().round()});
            std::fs::write(dir.join(format!("{id}.json")), info.to_string()).map_err(|e| e.to_string())?;
            Ok(info)
        });
        if info.is_err() {
            let _ = std::fs::remove_file(&npz);
        }
        info
    }

    /// 가져온 원본 목록 (새 것부터)
    pub fn assets(&self) -> Vec<Value> {
        let dir = self.assets_dir();
        let mut list: Vec<Value> = std::fs::read_dir(&dir).into_iter().flatten().flatten().map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|x| x == "json") && p.with_extension("npz").is_file())
            .filter_map(|p| serde_json::from_slice(&std::fs::read(p).ok()?).ok()).collect();
        list.sort_by(|a, b| b["time"].as_f64().unwrap_or(0.0).total_cmp(&a["time"].as_f64().unwrap_or(0.0)));
        list
    }

    pub fn delete_asset(&self, id: &str) -> Result<(), String> {
        let file = self.assets_dir().join(format!("{id}.npz"));
        if !is_hex32(id) || !file.is_file() {
            return Err("없는 에셋".into());
        }
        std::fs::remove_file(&file).map_err(|e| e.to_string())?;
        let _ = std::fs::remove_file(file.with_extension("json"));
        Ok(())
    }

    /// 그림을 글대로 다듬는다 (studio_edit.py). 멈추면 바로 끝낸다
    async fn redraw(&self, id: &str, image: &[u8], words: &str) -> Result<Vec<u8>, String> {
        let dir = std::path::absolute(self.uploads()).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let (from, to) = (dir.join(format!("{id}.in.png")), dir.join(format!("{id}.out.png")));
        std::fs::write(&from, image).map_err(|e| e.to_string())?;
        self.edit(id, |j| {
            j.status = "running";
            j.message = "글에 맞춰 그림을 다듬는 중".into();
            j.run = json!({"current": "picture"});
        });
        let seed = u32::from_str_radix(&random_hex()[..6], 16).unwrap_or(1).to_string();
        let mut run = std::pin::pin!(Command::new(self.dir.join(".venv/bin/python"))
            .args(["-c", include_str!("studio_edit.py")]).arg(&from).arg(&to).args([words, &seed])
            .current_dir(&self.dir).stdin(Stdio::null()).kill_on_drop(true).output());
        let t0 = Instant::now();
        let out = loop {
            match tokio::time::timeout(Duration::from_secs(1), &mut run).await {
                Ok(o) => break o.map_err(|e| e.to_string()),
                Err(_) if self.cancelled(id) => break Err("cancelled".into()),
                Err(_) if t0.elapsed() > Duration::from_secs(900) => break Err("그림을 다듬는 시간이 너무 오래 걸려 멈췄습니다".into()),
                Err(_) => {}
            }
        };
        let picture = out.and_then(|o| {
            std::fs::read(&to).ok().filter(|_| o.status.success()).ok_or_else(|| {
                let text = [o.stderr, o.stdout].concat();
                let text = String::from_utf8_lossy(&text);
                format!("그림을 다듬지 못했습니다: {}", take(text.trim().lines().last().unwrap_or(""), 200))
            })
        });
        for f in [from, to.with_extension("ref.png"), to] {
            let _ = std::fs::remove_file(f);
        }
        picture
    }

    /// 설명 뒤에 3D 로 만들기 좋은 그림이 되는 말(자세·배경)을 붙인다 — 스튜디오 화면과 같은 문구
    async fn compose(&self, req: &JobReq) -> Result<String, String> {
        let r = self.get("api/recipes", 20).await?;
        let goal = if req.kind == "prop" { "prop" } else { "character" };
        let text = req.prompt.split_whitespace().collect::<Vec<_>>().join(" ");
        Ok(match r["goals"][goal]["wording"].as_str() {
            Some(w) if !w.is_empty() => format!("{}, {w}", text.trim_end_matches(['.', ','])),
            _ => text,
        })
    }

    async fn pick_move(&self, want: &str) -> Result<String, String> {
        let m = self.get("api/animate/models", 20).await?;
        let presets = m["presets"].as_array().cloned().unwrap_or_default();
        let want = m["aliases"][want].as_str().unwrap_or(want);
        let hit = presets.iter().find(|p| if want.is_empty() { !p["take"].as_bool().unwrap_or(p["take"].is_string()) } else { p["id"] == want });
        hit.and_then(|p| p["id"].as_str()).map(String::from).ok_or_else(|| {
            let ids: Vec<&str> = presets.iter().filter_map(|p| p["id"].as_str()).collect();
            format!("unknown move '{want}'. Available: {}", ids.join(", "))
        })
    }

    async fn post(&self, path: &str) -> Result<Value, String> {
        let r = self.http.post(self.url(path)).header("x-assetfurnace-client", "agent").timeout(Duration::from_secs(30)).send().await.map_err(|e| e.to_string())?;
        Self::answer(r).await
    }

    /// 만든 파일 (output/ 안의 것만)
    fn collect(&self, id: &str, run: &Value) {
        let Ok(root) = std::fs::canonicalize(self.dir.join("output")) else { return };
        let mut files = Map::new();
        for (step, _) in FILES {
            let Some(rel) = run["made"][step].as_str() else { continue };
            if let Ok(p) = std::fs::canonicalize(root.join(rel)) {
                if p.starts_with(&root) && p.is_file() {
                    files.insert(step.into(), json!(p.to_string_lossy()));
                }
            }
        }
        self.edit(id, |j| j.files = files);
    }

    async fn preview(&self, id: &str, made: &Value) -> Result<PathBuf, String> {
        let assets = self.get("api/assets", 30).await?;
        let asset = assets["assets"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|a| ["rigged", "finished", "model"].iter().any(|k| made[*k].is_string() && a[*k] == made[*k]))
            .and_then(|a| a["id"].as_str())
            .ok_or("asset not found")?
            .to_string();
        let r = self
            .http
            .get(self.url("api/preview"))
            .query(&[("asset", asset.as_str()), ("stage", "latest"), ("look", "paint")])
            .timeout(Duration::from_secs(320))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !r.status().is_success() {
            return Err(format!("HTTP {}", r.status()));
        }
        let data = r.bytes().await.map_err(|e| e.to_string())?;
        let dir = self.state_dir.join("model3d/previews");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let path = dir.join(format!("{id}.png"));
        std::fs::write(&path, &data).map_err(|e| e.to_string())?;
        Ok(path)
    }

    pub fn preview_bytes(&self, id: &str) -> Option<Vec<u8>> {
        let p = self.jobs.lock().unwrap().iter().find(|j| j.id == id)?.preview.clone()?;
        std::fs::read(p).ok()
    }

    pub async fn cancel(&self, id: &str) -> Result<Value, String> {
        let mut found = false;
        self.edit(id, |j| {
            if j.active() {
                (j.cancel, found) = (true, true);
                j.message = "취소하는 중".into();
            }
        });
        if !found {
            return Err("this 3D job is not running".into());
        }
        Ok(self.job(id).unwrap_or(Value::Null))
    }

    /// 작업과 그 파일을 지운다. 진행 중이면 먼저 멈추고, 멈추는 대로 지운다
    pub fn delete(&self, id: &str) -> Result<Value, String> {
        let mut active = None;
        self.edit(id, |j| {
            active = Some(j.active());
            if j.active() {
                (j.cancel, j.remove) = (true, true);
                j.message = "멈추고 지우는 중".into();
            }
        });
        match active {
            None => Err("no such 3D job".into()),
            Some(true) => Ok(json!({"deleted": false, "stopping": true})),
            Some(false) => {
                let (n, _) = self.erase(id)?;
                self.save_jobs();
                Ok(json!({"deleted": true, "moved": n}))
            }
        }
    }

    /// 이 작업만 쓰는 파일을 휴지통(data/model3d/trash, 7일 보관)으로 옮기고 목록에서 뺀다
    fn erase(&self, id: &str) -> Result<(usize, PathBuf), String> {
        let (job, others) = {
            let g = self.jobs.lock().unwrap();
            let job = g.iter().find(|j| j.id == id).cloned().ok_or("no such 3D job")?;
            let others: Vec<PathBuf> = g.iter().filter(|j| j.id != id).flat_map(|j| j.files.values().filter_map(|v| v.as_str().map(PathBuf::from))).collect();
            (job, others)
        };
        let trash = self.state_dir.join("model3d/trash");
        purge(&trash, TRASH_KEEP);
        let mut moved = 0;
        let here = trash.join(format!("{}_{}_{}", now_str().replace(':', ""), safe_file(&job.title), &id[..8.min(id.len())]));
        if let Ok(root) = std::fs::canonicalize(self.dir.join("output")) {
            for rel in own_files(&root, &job, &others) {
                let to = here.join(&rel);
                std::fs::create_dir_all(to.parent().unwrap_or(&here)).and_then(|_| std::fs::rename(root.join(&rel), &to)).map_err(|e| format!("{}: {e}", rel.display()))?;
                moved += 1;
            }
        }
        let _ = std::fs::remove_dir_all(self.slim_dir(id));
        if let Some(p) = &job.preview {
            let _ = std::fs::remove_file(p);
        }
        self.jobs.lock().unwrap().retain(|j| j.id != id);
        Ok((moved, here))
    }

    /// 모델 뷰어에서 고른 모델 하나를 지운다. 작업 기록에서도 그 파일을 빼고, 남은 모델이 없는 작업은 목록에서 뺀다
    pub fn delete_model(&self, rel: &str) -> Result<PathBuf, String> {
        let root = std::fs::canonicalize(self.dir.join("output")).map_err(|e| e.to_string())?;
        let path = model_path(&root, rel).ok_or("없는 파일")?;
        let unit = root.join(model_unit(&root, path.strip_prefix(&root).map_err(|e| e.to_string())?));
        let uses = |j: &Job| j.files.values().filter_map(Value::as_str).any(|f| Path::new(f).starts_with(&unit));
        let mut g = self.jobs.lock().unwrap();
        if let Some(j) = g.iter().find(|j| j.active() && uses(j)) {
            return Err(format!("지금 만드는 중인 '{}' 이(가) 쓰는 모델입니다. 먼저 멈추세요.", j.title));
        }
        let trash = self.state_dir.join("model3d/trash");
        purge(&trash, TRASH_KEEP);
        let name = path.file_stem().and_then(|n| n.to_str()).unwrap_or("model").split("__").next().unwrap_or("model");
        let here = trash.join(format!("{}_{}_{}", now_str().replace(':', ""), safe_file(name), &random_hex()[..8]));
        let to = here.join(unit.strip_prefix(&root).unwrap_or(Path::new("model")));
        std::fs::create_dir_all(to.parent().unwrap_or(&trash)).and_then(|_| std::fs::rename(&unit, &to)).map_err(|e| e.to_string())?;
        let mut gone = Vec::new();
        for j in g.iter_mut().filter(|j| !j.active()) {
            let before = j.files.len();
            j.files.retain(|_, v| !v.as_str().is_some_and(|f| Path::new(f).starts_with(&unit)));
            if j.files.len() == before {
                continue;
            }
            let files = j.files.clone();
            j.slim.retain(|k, _| files.contains_key(k));
            if !files.keys().any(|k| k != "picture") {
                gone.push((j.id.clone(), j.preview.clone()));
            }
        }
        g.retain(|j| !gone.iter().any(|(id, _)| *id == j.id));
        drop(g);
        for (id, preview) in gone {
            let _ = std::fs::remove_dir_all(self.slim_dir(&id));
            if let Some(p) = preview {
                let _ = std::fs::remove_file(p);
            }
        }
        self.save_jobs();
        Ok(here)
    }

    /// 고른 작업과 모델을 한 번에 지운다. forever 면 휴지통에 남기지 않는다. 진행 중인 작업은 건너뛴다
    pub fn delete_many(&self, jobs: &[String], models: &[String], forever: bool) -> Value {
        let (mut deleted, mut failed) = (0, Vec::new());
        let one = |id: &String| {
            let job = self.jobs.lock().unwrap().iter().find(|j| j.id == *id).cloned();
            let Some(job) = job else { return Ok(None) }; // 이미 지워졌다
            if job.active() {
                return Err(format!("{}: 만드는 중이라 건너뛰었습니다", job.title));
            }
            self.erase(id).map(|x| Some(x.1)).map_err(|e| format!("{}: {e}", job.title))
        };
        let results: Vec<_> = jobs.iter().map(one).chain(models.iter().map(|p| self.delete_model(p).map(Some).map_err(|e| format!("{p}: {e}")))).collect();
        for r in results {
            match r {
                Ok(here) => {
                    deleted += 1;
                    if let Some(here) = here.filter(|h| forever && h.exists()) {
                        if let Err(e) = std::fs::remove_dir_all(&here) {
                            failed.push(format!("휴지통에 남음: {e}"));
                        }
                    }
                }
                Err(e) => failed.push(e),
            }
        }
        self.save_jobs();
        json!({"deleted": deleted, "failed": failed})
    }

    /// 화면의 폴더 버튼이 열 곳. path 가 있으면 그 모델 파일을 Finder 에서 골라 보인다
    fn folder(&self, which: &str, path: &str) -> Result<(PathBuf, bool), String> {
        let output = self.dir.join("output");
        if !path.is_empty() {
            return model_path(&output, path).map(|p| (p, true)).ok_or_else(|| "없는 파일입니다".into());
        }
        let dir = match which {
            "output" => output,
            "trash" => self.state_dir.join("model3d/trash"),
            _ => return Err("folder must be output or trash".into()),
        };
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        std::fs::canonicalize(&dir).map(|d| (d, false)).map_err(|e| e.to_string())
    }

    /// 지금 돌고 있는 3D 작업만 멈춘다 (줄에 선 작업은 그대로 둔다)
    async fn cancel_all(&self) {
        for j in self.jobs.lock().unwrap().iter_mut().filter(|j| j.working()) {
            j.cancel = true;
        }
        if let Ok(c) = self.get("api/chains", 5).await {
            if let Some(id) = c["running"]["id"].as_str() {
                let _ = self.post(&format!("api/chains/{id}/cancel")).await;
                for _ in 0..20 {
                    if !self.get("api/chains", 5).await.is_ok_and(|c| c["running"].is_object()) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
            }
        }
    }
}

// ---- HTTP ---------------------------------------------------------------------------
#[derive(Deserialize)]
struct SwitchReq {
    mode: Mode,
    #[serde(default)]
    force: bool,
}

fn bad(code: u16, msg: String) -> Response {
    ApiError::new(code, msg).into_response()
}

fn body<T: serde::de::DeserializeOwned>(b: &Bytes) -> Result<T, Response> {
    serde_json::from_slice(b).map_err(|e| bad(422, format!("잘못된 요청: {e}")))
}

/// 세 엔진(Qwen4 · 3D · 2D)의 상태
/// 서버를 다시 켠 뒤: 끝나지 않았던 3D · 2D 작업을 처음 줄 선 순서대로 다시 세운다 (돌던 작업은 처음부터 다시)
pub fn resume_queue(s: &AppState) {
    let three = s.studio.restore_pending();
    let two = s.anim.restore_pending();
    let mut all: Vec<(f64, String)> = three.iter().chain(two.iter()).cloned().collect();
    all.sort_by(|a, b| a.0.total_cmp(&b.0));
    for (_, id) in &all {
        s.studio.enqueue(id);
    }
    s.studio.start_restored(&three.into_iter().map(|x| x.1).collect::<Vec<_>>());
    s.anim.start_restored(&two.into_iter().map(|x| x.1).collect::<Vec<_>>());
    if !all.is_empty() {
        tracing::info!("[대기열] 끝나지 않았던 작업 {}개를 다시 세웠습니다", all.len());
    }
}

pub async fn mode_status(s: &AppState) -> Value {
    let mut v = s.studio.status().await;
    v["anim2d"] = s.anim.status();
    v
}

async fn set_mode(State(s): State<AppState>, b: Bytes) -> Response {
    let req: SwitchReq = match body(&b) {
        Ok(r) => r,
        Err(r) => return r,
    };
    match s.studio.switch(req.mode, req.force).await {
        Ok(()) => Json(mode_status(&s).await).into_response(),
        Err(e) => bad(409, e),
    }
}

async fn upload(State(s): State<AppState>, b: Bytes) -> Response {
    let st = s.studio.clone();
    match tokio::task::spawn_blocking(move || st.save_image(&b)).await {
        Ok(Ok(id)) => Json(json!({"image_id": id})).into_response(),
        Ok(Err(e)) => bad(422, e),
        Err(e) => bad(500, e.to_string()),
    }
}

async fn create(State(s): State<AppState>, b: Bytes) -> Response {
    /// 플러그인은 그림을 따로 올리지 않고 한 번에 보낸다
    #[derive(Deserialize)]
    struct Inline {
        #[serde(default)]
        image_base64: String,
    }
    let image = match body::<Inline>(&b) {
        Ok(v) => v.image_base64,
        Err(r) => return r,
    };
    match body::<JobReq>(&b) {
        Ok(mut r) => {
            if r.copy_from.starts_with('/') {
                return bad(422, "copy_from: upload the file to /api/model3d/assets first".into());
            }
            if r.source.is_empty() {
                r.source = "web".into();
            }
            if !image.is_empty() {
                let st = s.studio.clone();
                let saved = tokio::task::spawn_blocking(move || st.save_base64(&image)).await.map_err(|e| e.to_string());
                match saved.and_then(|x| x) {
                    Ok(id) => r.image_id = id,
                    Err(e) => return bad(422, e),
                }
            }
            match s.studio.submit(r) {
            Ok(v) => (StatusCode::ACCEPTED, Json(v)).into_response(),
            Err(e) => bad(409, e),
        }}
        Err(r) => r,
    }
}

async fn import_asset(State(s): State<AppState>, Query(q): Query<HashMap<String, String>>, b: Bytes) -> Response {
    match s.studio.import_asset(q.get("name").map_or("", String::as_str), &b).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => bad(422, e),
    }
}

/// GLB 머리의 JSON 만 읽어 (리깅됐나, 동작이 있나). GLB 가 아니면 None
fn glb_json(path: &Path) -> Option<Value> {
    use std::io::Read;
    let mut f = std::fs::File::open(path).ok()?;
    let mut head = [0u8; 20];
    f.read_exact(&mut head).ok()?;
    let len = u32::from_le_bytes(head[12..16].try_into().ok()?) as u64;
    if &head[..4] != b"glTF" || &head[16..20] != b"JSON" || len > 32 * 1024 * 1024 {
        return None;
    }
    let mut buf = Vec::new();
    f.take(len).read_to_end(&mut buf).ok()?;
    serde_json::from_slice(&buf).ok()
}

fn glb_kind(path: &Path) -> Option<&'static str> {
    let v = glb_json(path)?;
    let has = |k: &str| v[k].as_array().is_some_and(|a| !a.is_empty());
    Some(if has("animations") { "animated" } else if has("skins") { "rigged" } else { "model" })
}

/// root 아래의 GLB 목록 (새 것부터). 정리 단계의 중간 파일(input/ · steps/)은 뺀다
fn list_models(root: &Path) -> Vec<Value> {
    let (mut dirs, mut found) = (vec![(root.to_path_buf(), 0)], Vec::new());
    while let Some((d, depth)) = dirs.pop() {
        for e in std::fs::read_dir(&d).into_iter().flatten().flatten() {
            let (p, Ok(t)) = (e.path(), e.file_type()) else { continue };
            if t.is_dir() {
                if depth < 5 && !["steps", "input"].iter().any(|n| e.file_name() == *n) {
                    dirs.push((p, depth + 1));
                }
            } else if t.is_file() && p.extension().is_some_and(|x| x.eq_ignore_ascii_case("glb")) {
                let Ok(m) = e.metadata() else { continue };
                let time = m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs());
                found.push((time, m.len(), p));
            }
        }
    }
    found.sort_by(|a, b| b.cmp(a));
    found
        .into_iter()
        .take(KEEP_MODELS)
        .filter_map(|(time, size, p)| {
            let rel = p.strip_prefix(root).ok()?.to_str()?.to_string();
            let stem = p.file_stem()?.to_str()?;
            let folder = p.parent().and_then(|d| d.file_name()).and_then(|n| n.to_str()).unwrap_or("");
            let name = if stem == "result" { folder } else { stem };
            Some(json!({"path": rel, "title": name.split("__").next().unwrap_or(name), "file": name, "kind": glb_kind(&p)?, "size": size, "time": time}))
        })
        .collect()
}

/// 목록의 상대 경로 → 실제 파일. output/ 밖(.. · 링크)이나 GLB 가 아닌 것은 거절
fn model_path(root: &Path, rel: &str) -> Option<PathBuf> {
    let root = std::fs::canonicalize(root).ok()?;
    let p = std::fs::canonicalize(root.join(rel)).ok()?;
    (p.starts_with(&root) && p.is_file() && p.extension().is_some_and(|x| x.eq_ignore_ascii_case("glb"))).then_some(p)
}

async fn models(State(s): State<AppState>) -> Response {
    let root = s.studio.dir.join("output");
    let list = tokio::task::spawn_blocking(move || list_models(&root)).await.unwrap_or_default();
    Json(json!({"models": list})).into_response()
}

/// 받을 때의 파일 이름: 만들 때 지은 이름 + 단계. 예) Wudang_Cheongwol.glb · Wudang_Cheongwol_rigged.glb · Wudang_Cheongwol_walk.glb
fn download_name(title: &str, step: &str, ext: &str, path: &str) -> String {
    let stem = Path::new(path).file_stem().and_then(|s| s.to_str()).unwrap_or("");
    let tail = match step {
        "model" | "picture" => "",
        "animated" => stem.rsplit_once('_').map_or(step, |(_, m)| m), // 파일 끝이 동작 이름이다
        s => s,
    };
    let title = if title.trim().is_empty() { "model" } else { title.trim() };
    safe_file(&if tail.is_empty() { format!("{title}.{ext}") } else { format!("{title}_{tail}.{ext}") })
}

async fn delete_model(State(s): State<AppState>, b: Bytes) -> Response {
    #[derive(Deserialize)]
    struct Req {
        path: String,
    }
    match body::<Req>(&b) {
        Ok(r) => s.studio.delete_model(&r.path).map(|_| Json(json!({"deleted": true})).into_response()).unwrap_or_else(|e| bad(409, e)),
        Err(e) => e,
    }
}

async fn delete_many(State(s): State<AppState>, b: Bytes) -> Response {
    #[derive(Deserialize)]
    struct Req {
        #[serde(default)]
        jobs: Vec<String>,
        #[serde(default)]
        models: Vec<String>,
        #[serde(default)]
        forever: bool,
    }
    match body::<Req>(&b) {
        Ok(r) => {
            let st = s.studio.clone();
            match tokio::task::spawn_blocking(move || st.delete_many(&r.jobs, &r.models, r.forever)).await {
                Ok(v) => Json(v).into_response(),
                Err(e) => bad(500, e.to_string()),
            }
        }
        Err(e) => e,
    }
}

async fn storage(State(s): State<AppState>) -> Response {
    let (output, trash) = (s.studio.dir.join("output"), s.studio.state_dir.join("model3d/trash"));
    let sizes = {
        let (output, trash) = (output.clone(), trash.clone());
        tokio::task::spawn_blocking(move || (folder_size(&output), folder_size(&trash), std::fs::read_dir(&trash).map_or(0, |d| d.count()))).await
    };
    let Ok((made, bin, count)) = sizes else { return bad(500, "용량을 재지 못했습니다".into()) };
    let df = Command::new("/bin/df").args(["-k"]).arg(&s.studio.state_dir).output().await.ok();
    let free = df.and_then(|o| String::from_utf8_lossy(&o.stdout).lines().nth(1)?.split_whitespace().nth(3)?.parse::<u64>().ok()).map(|k| k * 1024);
    Json(json!({"output": made, "trash": bin, "trash_count": count, "free": free})).into_response()
}

async fn trash_empty(State(s): State<AppState>) -> Response {
    let trash = s.studio.state_dir.join("model3d/trash");
    match tokio::task::spawn_blocking(move || empty_trash(&trash)).await {
        Ok(Ok(n)) => Json(json!({"deleted": n})).into_response(),
        Ok(Err(e)) => bad(500, e),
        Err(e) => bad(500, e.to_string()),
    }
}

/// 서버가 도는 맥의 Finder 에서 폴더를 연다
async fn open_folder(State(s): State<AppState>, b: Bytes) -> Response {
    #[derive(Deserialize)]
    struct Req {
        #[serde(default)]
        folder: String,
        #[serde(default)]
        path: String,
    }
    let r = match body::<Req>(&b) {
        Ok(r) => r,
        Err(e) => return e,
    };
    let (path, reveal) = match s.studio.folder(&r.folder, &r.path) {
        Ok(x) => x,
        Err(e) => return bad(400, e),
    };
    let mut c = Command::new("/usr/bin/open");
    if reveal {
        c.arg("-R");
    }
    match c.arg(&path).output().await {
        Ok(o) if o.status.success() => Json(json!({"path": path})).into_response(),
        Ok(o) => bad(500, String::from_utf8_lossy(&o.stderr).trim().to_string()),
        Err(e) => bad(500, e.to_string()),
    }
}

async fn bones(State(s): State<AppState>, UrlPath(id): UrlPath<String>, b: Bytes) -> Response {
    #[derive(Deserialize)]
    struct Req {
        rig_detail: String,
    }
    match body::<Req>(&b) {
        Ok(r) => match s.studio.set_bones(&id, &r.rig_detail).await {
            Ok(j) => Json(j).into_response(),
            Err(e) => bad(400, e),
        },
        Err(e) => e,
    }
}

async fn model_file(State(s): State<AppState>, UrlPath(rel): UrlPath<String>) -> Response {
    match model_path(&s.studio.dir.join("output"), &rel) {
        Some(p) => {
            let known = s.studio.jobs.lock().unwrap().iter().find_map(|j| {
                FILES.into_iter().find_map(|(step, ext)| {
                    let f = j.files.get(step)?.as_str()?;
                    (std::fs::canonicalize(f).ok()? == p).then(|| download_name(&j.title, step, ext, f))
                })
            });
            // 작업 기록에 없으면 파일 이름에서 id·날짜 꼬리(__…)를 뗀다
            let name = known.unwrap_or_else(|| {
                let stem = p.file_stem().and_then(|n| n.to_str()).unwrap_or("model");
                let stem = if stem == "result" { p.parent().and_then(|d| d.file_name()).and_then(|n| n.to_str()).unwrap_or(stem) } else { stem };
                safe_file(&format!("{}.glb", stem.split("__").next().unwrap_or(stem)))
            });
            send_file(&p, "model/gltf-binary", &name).await
        }
        None => bad(404, "없는 파일".into()),
    }
}

async fn file(State(s): State<AppState>, UrlPath((id, name)): UrlPath<(String, String)>) -> Response {
    let Some((step, ext)) = FILES.into_iter().find(|(n, ext)| name.strip_suffix(ext).and_then(|s| s.strip_suffix('.')) == Some(*n)) else { return bad(404, "없는 파일".into()) };
    let found = s.studio.jobs.lock().unwrap().iter().find(|j| j.id == id).and_then(|j| j.out(step).map(|p| (p.to_string(), download_name(&j.title, step, ext, p))));
    let Some((path, name)) = found else { return bad(404, "없는 파일".into()) };
    send_file(Path::new(&path), if ext == "png" { "image/png" } else { "model/gltf-binary" }, &name).await
}

async fn send_file(path: &Path, mime: &str, name: &str) -> Response {
    match tokio::fs::File::open(path).await {
        Ok(f) => {
            // 긴 파일도 메모리에 다 올리지 않게 조각으로 보낸다
            let stream = futures_util::stream::unfold(f, |mut f| async move {
                use tokio::io::AsyncReadExt;
                let mut buf = vec![0u8; 256 * 1024];
                match f.read(&mut buf).await {
                    Ok(0) => None,
                    Ok(n) => {
                        buf.truncate(n);
                        Some((Ok::<_, std::io::Error>(Bytes::from(buf)), f))
                    }
                    Err(e) => Some((Err(e), f)),
                }
            });
            (
                [(header::CONTENT_TYPE, mime.to_string()), (header::CONTENT_DISPOSITION, format!("attachment; filename*=UTF-8''{}", urlencode(name)))],
                axum::body::Body::from_stream(stream),
            )
                .into_response()
        }
        Err(e) => bad(404, e.to_string()),
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/mode", get(|State(s): State<AppState>| async move { Json(mode_status(&s).await) }).post(set_mode))
        .route("/api/model3d/images", post(upload))
        .route("/api/model3d/assets", get(|State(s): State<AppState>| async move { Json(json!({"assets": s.studio.assets()})) }).post(import_asset))
        .route("/api/model3d/assets/{id}/delete", post(|State(s): State<AppState>, UrlPath(id): UrlPath<String>| async move {
            s.studio.delete_asset(&id).map(|_| Json(json!({"deleted": true})).into_response()).unwrap_or_else(|e| bad(404, e))
        }))
        .route("/api/model3d/models", get(models))
        .route("/api/model3d/models/{*path}", get(model_file))
        .route("/api/model3d/jobs", get(|State(s): State<AppState>| async move { Json(json!({"jobs": s.studio.jobs_public()})) }).post(create))
        .route(
            "/api/model3d/jobs/{id}",
            get(|State(s): State<AppState>, UrlPath(id): UrlPath<String>| async move {
                s.studio.job(&id).map(|v| Json(v).into_response()).unwrap_or_else(|| bad(404, "없는 작업".into()))
            }),
        )
        .route(
            "/api/model3d/jobs/{id}/cancel",
            post(|State(s): State<AppState>, UrlPath(id): UrlPath<String>| async move {
                s.studio.cancel(&id).await.map(|v| Json(v).into_response()).unwrap_or_else(|e| bad(409, e))
            }),
        )
        .route("/api/model3d/jobs/{id}/files/{name}", get(file))
        .route("/api/model3d/delete-model", post(delete_model))
        .route("/api/model3d/delete-many", post(delete_many))
        .route("/api/model3d/storage", get(storage))
        .route("/api/model3d/trash/empty", post(trash_empty))
        .route("/api/model3d/open-folder", post(open_folder))
        .route("/api/model3d/jobs/{id}/bones", post(bones))
        .route("/api/model3d/jobs/{id}/delete", post(|State(s): State<AppState>, UrlPath(id): UrlPath<String>| async move {
            s.studio.delete(&id).map(|v| Json(v).into_response()).unwrap_or_else(|e| bad(409, e))
        }))
        .route(
            "/api/model3d/jobs/{id}/preview.png",
            get(|State(s): State<AppState>, UrlPath(id): UrlPath<String>| async move {
                match s.studio.preview_bytes(&id) {
                    Some(b) => ([(header::CONTENT_TYPE, "image/png")], b).into_response(),
                    None => bad(404, "미리보기 없음".into()),
                }
            }),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plans_by_kind() {
        assert_eq!(plan("", "").unwrap(), ["model", "finished", "rigged"]);
        assert_eq!(plan("character", "animated").unwrap(), STEPS);
        assert_eq!(plan("prop", "").unwrap(), ["model", "finished"]);
        assert_eq!(plan("prop", "model").unwrap(), ["model"]);
        assert!(plan("prop", "rigged").is_err());
        assert!(plan("horse", "").is_err());
        assert!(plan("", "paint").is_err());
    }

    #[test]
    fn downloads_carry_the_given_name() {
        assert_eq!(download_name("Wudang_Cheongwol", "model", "glb", "/o/w__1__pixal3d.glb"), "Wudang_Cheongwol.glb");
        assert_eq!(download_name("청월", "rigged", "glb", "/o/w_20k_rigged.glb"), "청월_rigged.glb");
        assert_eq!(download_name("청월", "animated", "glb", "/o/w_20k_walk.glb"), "청월_walk.glb");
        assert_eq!(download_name(" ", "picture", "png", "/o/x.png"), "model.png");
        assert!(!download_name("../a/b", "model", "glb", "/x.glb").contains('/'));
    }

    #[test]
    fn reduced_bones_replace_the_original_for_readers_only() {
        let v = json!({"id": "b".repeat(32), "title": "t", "steps": ["rigged"], "status": "done", "started": 1.0, "ended": 2.0, "rig_detail": "body",
            "files": {"model": "/m.glb", "rigged": "/r.glb"}, "slim": {"rigged": "/slim/r.glb"}});
        let j = Job::restore(&Job::restore(&v).unwrap().saved()).unwrap();
        let p = j.public();
        assert_eq!((&p["files"]["rigged"], &p["files"]["model"], &p["rig_detail"]), (&json!("/slim/r.glb"), &json!("/m.glb"), &json!("body")));
        assert!(p["downloads"]["rigged"].as_str().unwrap().ends_with("/files/rigged.glb?bones=body"));
        assert_eq!(j.files["rigged"], "/r.glb");
        assert!(bones_of("many").is_err());
    }

    #[test]
    fn deleting_keeps_what_other_jobs_use() {
        let base = std::env::temp_dir().join(format!("yang-erase-{}", std::process::id()));
        let root = base.join("output");
        let files = ["images/uploads/p__1.png", "p__1__pixal3d__2/m.glb", "finish/p__1__pixal3d__2__finish__3/f.glb", "animate/p__rig__4/r_rigged.glb", "animate/p__rig__4/r_walk.glb", "animate/p__rig__4/r_idle.glb", "p__1__pixal3d__9/run.log", "other__pixal3d__1/o.glb"];
        for f in files {
            std::fs::create_dir_all(root.join(f).parent().unwrap()).unwrap();
            std::fs::write(root.join(f), "x").unwrap();
        }
        let root = std::fs::canonicalize(&root).unwrap();
        let job = |id: &str, anim: &str| Job::restore(&json!({"id": id.repeat(32), "title": "t", "steps": [], "status": "done", "started": now_secs() - 60.0, "ended": now_secs() + 60.0,
            "files": {"picture": root.join(files[0]), "model": root.join(files[1]), "finished": root.join(files[2]), "rigged": root.join(files[3]), "animated": root.join(anim)}})).unwrap();
        let (a, b) = (job("a", files[4]), job("b", files[5]));
        let used: Vec<PathBuf> = b.files.values().map(|v| PathBuf::from(v.as_str().unwrap())).collect();
        // 나눠 쓰면 이 작업의 동작 파일과, 멈춘 단계가 남긴 폴더만
        assert_eq!(own_files(&root, &a, &used), [PathBuf::from(files[4]), "p__1__pixal3d__9".into()]);
        // 혼자 쓰면 전부. 남의 폴더는 건드리지 않는다
        let mut all = own_files(&root, &a, &[]);
        all.sort();
        assert_eq!(all, ["animate/p__rig__4", "finish/p__1__pixal3d__2__finish__3", "images/uploads/p__1.png", "p__1__pixal3d__2", "p__1__pixal3d__9"].map(PathBuf::from));
        assert_eq!((run_folder(Path::new("finish")), run_folder(Path::new("images/uploads"))), (None, None));
        let mut out = a.clone();
        out.files = json!({"model": "/etc/hosts", "rigged": root.join("../x/y.glb")}).as_object().unwrap().clone();
        assert!(own_files(&root, &out, &[]).is_empty());
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn one_model_takes_its_folder_only_when_alone() {
        let base = std::env::temp_dir().join(format!("yang-unit-{}", std::process::id()));
        let glb = |rel: &str| {
            let p = base.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            let mut b = b"glTF\x02\0\0\0\0\0\0\0\x04\0\0\0JSON{}  ".to_vec();
            b.truncate(24);
            std::fs::write(p, b).unwrap();
        };
        for f in ["a__pixal3d__1/a.glb", "animate/a__rig__2/a_rigged.glb", "animate/a__rig__2/a_walk.glb", "finish/a__finish__3/a_20k.glb", "finish/a__finish__3/steps/1.glb"] {
            glb(f);
        }
        let unit = |f: &str| model_unit(&base, Path::new(f));
        assert_eq!(unit("a__pixal3d__1/a.glb"), Path::new("a__pixal3d__1"));
        assert_eq!(unit("animate/a__rig__2/a_walk.glb"), Path::new("animate/a__rig__2/a_walk.glb"));
        assert_eq!(unit("finish/a__finish__3/a_20k.glb"), Path::new("finish/a__finish__3"));
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn finer_finish_choices() {
        let made = ["model", "finished", "rigged"];
        assert_eq!(plan_redo("character", &made, "", "").unwrap(), ["finished", "rigged"]);
        assert_eq!(plan_redo("character", &made, "", "walk").unwrap(), ["finished", "rigged", "animated"]);
        assert_eq!(plan_redo("prop", &["model"], "", "").unwrap(), ["finished"]);
        assert!(plan_redo("character", &["picture"], "", "").is_err());
        let set = |detail: &str, kind: &str, t| chain_form(&JobReq { detail: detail.into(), kind: kind.into(), texture_size: t, ..Default::default() }, "", &["finished"], 0, None, None)
            .map(|f| serde_json::from_str::<Value>(&f.into_iter().find(|x| x.0 == "finish_settings").unwrap().1).unwrap());
        assert_eq!(set("high", "", Some(4096)).unwrap(), json!({"faces": 50000, "high_detail": true, "texture_size": 4096, "atlas": 4096, "height_m": 1.8}));
        assert_eq!(set("hero", "character", None).unwrap(), json!({"faces": 32000, "hero": true, "height_m": 1.8}));
        // MCP 기본값은 4만 면, 고른 값이 먼저
        let mcp = |source: &str, detail: &str, faces, texture_size| {
            let mut r = JobReq { source: source.into(), detail: detail.into(), faces, texture_size, ..Default::default() };
            mcp_finish(&mut r);
            chain_form(&r, "", &["finished"], 0, None, None).map(|f| {
                let v: Value = serde_json::from_str(&f.into_iter().find(|x| x.0 == "finish_settings").unwrap().1).unwrap();
                (v["faces"].as_u64(), v["texture_size"].as_u64(), v["atlas"].as_u64())
            })
        };
        assert_eq!(mcp("mcp:codex", "", None, None).unwrap(), (Some(40000), None, None));
        assert_eq!(mcp("mcp:codex", "light", None, Some(1024)).unwrap(), (Some(10000), Some(1024), Some(1024)));
        assert_eq!(mcp("mcp:codex", "", Some(15000), Some(2048)).unwrap(), (Some(15000), None, None));
        assert_eq!(mcp("web", "", None, None).unwrap(), (None, None, None));
        assert!(mcp("mcp:codex", "", Some(500), None).is_err());
        assert!(set("hero", "prop", None).is_err() && set("", "", Some(3000)).is_err());
    }

    #[test]
    fn continues_from_what_exists() {
        assert_eq!(plan_more("character", &["model", "finished", "rigged"], "", "").unwrap(), ["animated"]);
        assert_eq!(plan_more("character", &["model"], "", "walk").unwrap(), ["finished", "rigged", "animated"]);
        assert_eq!(plan_more("character", &["model"], "", "").unwrap(), ["finished"]);
        assert_eq!(plan_more("character", &STEPS, "", "run").unwrap(), ["animated"]);
        assert_eq!(plan_more("character", &["model", "rigged"], "animated", "").unwrap(), ["animated"]);
        assert!(plan_more("character", &STEPS, "", "").is_err());
        assert!(plan_more("prop", &["model", "finished"], "rigged", "").is_err());
        assert!(plan_more("character", &["picture"], "", "").is_err());
        assert_eq!(plan_more("character", &["rigged"], "", "walk").unwrap(), ["animated"]); // 원본을 지우고 리깅만 남은 작업
        assert!(plan_more("character", &["rigged"], "finished", "").is_err());
    }

    #[test]
    fn copy_step_stays_out_of_the_engine() {
        let f: HashMap<_, _> = chain_form(&JobReq::default(), "", &["model", "finished", "rigged", "copied"], 1, None, None).unwrap().into_iter().collect();
        assert_eq!(f["steps"], r#"["model","finished","rigged"]"#);
        assert!(is_rig_file(Path::new("a/B.FBX")) && is_rig_file(Path::new("x.glb")) && !is_rig_file(Path::new("x.blend")));
        assert!(rig_error("..\nSOURCE_NOT_HUMANOID\n").contains("사람 몸"));
        assert_eq!(last_json(b"noise\n{\"bones\": 3}\nBlender quit\n").unwrap()["bones"], 3);
        assert_eq!(download_name("N01", "copied", "glb", "/x/n01_copied.glb"), "N01_copied.glb");
    }

    #[test]
    fn measures_and_empties_the_trash_only() {
        let base = std::env::temp_dir().join(format!("yang-trash-{}", random_hex()));
        let (trash, keep) = (base.join("trash"), base.join("keep"));
        std::fs::create_dir_all(trash.join("a/finish")).unwrap();
        std::fs::create_dir_all(&keep).unwrap();
        std::fs::write(trash.join("a/finish/x.glb"), [0; 700]).unwrap();
        std::fs::write(trash.join("b.png"), [0; 300]).unwrap();
        std::fs::write(keep.join("mine.glb"), [0; 50]).unwrap();
        std::os::unix::fs::symlink(&keep, trash.join("link")).unwrap();
        assert_eq!(folder_size(&trash), 1000);
        assert_eq!(empty_trash(&trash).unwrap(), 3);
        assert_eq!((folder_size(&trash), folder_size(&keep)), (0, 50));
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn lists_models_inside_output_only() {
        let base = std::env::temp_dir().join(format!("yang-models-{}", std::process::id()));
        let root = base.join("output");
        std::fs::create_dir_all(root.join("말__1__pixal3d")).unwrap();
        let glb = |j: &str| {
            let mut b = b"glTF\x02\0\0\0\0\0\0\0".to_vec();
            b.extend((j.len() as u32).to_le_bytes());
            b.extend(b"JSON");
            b.extend(j.as_bytes());
            b
        };
        std::fs::write(root.join("말__1__pixal3d/말__1__pixal3d.glb"), glb("{}")).unwrap();
        std::fs::write(root.join("말__1__pixal3d/a_rigged.glb"), glb(r#"{"skins":[{}]}"#)).unwrap();
        std::fs::create_dir_all(root.join("finish/a/steps")).unwrap();
        std::fs::write(root.join("finish/a/steps/1.glb"), glb("{}")).unwrap();
        std::fs::write(root.join("broken.glb"), "x").unwrap();
        std::fs::write(base.join("out.glb"), glb("{}")).unwrap();
        let mut l: Vec<(String, String)> = list_models(&root).iter().map(|m| (m["title"].as_str().unwrap().into(), m["kind"].as_str().unwrap().into())).collect();
        l.sort();
        assert_eq!(l, [("a_rigged".into(), "rigged".into()), ("말".into(), "model".into())]);
        assert!(model_path(&root, "말__1__pixal3d/a_rigged.glb").is_some());
        assert!(model_path(&root, "../out.glb").is_none());
        assert!(model_path(&root, "/etc/hosts").is_none());
        std::fs::remove_dir_all(&base).unwrap();
        assert_eq!(urlencode("말 a.glb"), "%EB%A7%90%20a.glb");
    }

    #[test]
    fn finished_jobs_survive_a_restart() {
        let v = json!({"id": "a".repeat(32), "title": "t", "steps": ["picture", "model", "zzz"], "status": "done", "message": "", "error": "",
            "done": ["picture"], "note": null, "files": {"picture": "/x.png", "model": "/x.glb"}, "preview": null, "started": 1.0, "ended": 5.0});
        let j = Job::restore(&v).unwrap();
        assert_eq!(j.steps, ["picture", "model"]);
        assert!(j.public()["downloads"]["picture"].as_str().unwrap().ends_with("/files/picture.png"));
        assert_eq!(Job::restore(&j.saved()).unwrap().public(), j.public());
        let mut running = v.clone();
        running["status"] = json!("running");
        assert!(Job::restore(&running).is_none());
        // 글로 시작하면 파일 없이 보낸다
        assert_eq!(multipart(&[], None, "B"), b"--B--\r\n");
    }

    #[test]
    fn form_and_multipart() {
        let req = JobReq { bone_names: "unity".into(), detail: "light".into(), ..Default::default() };
        let f: std::collections::HashMap<_, _> =
            chain_form(&req, "기수", &["model", "finished", "rigged"], 7, None, None).unwrap().into_iter().collect();
        assert_eq!(f["want"], "character");
        assert_eq!(f["steps"], r#"["model","finished","rigged"]"#);
        assert_eq!(serde_json::from_str::<Value>(&f["finish_settings"]).unwrap(), json!({"faces": 10000, "height_m": 1.8}));
        assert_eq!(f["rig_settings"], r#"{"bone_names":"unity"}"#);
        assert!(chain_form(&JobReq { detail: "huge".into(), ..Default::default() }, "", &["model"], 0, None, None).is_err());
        assert!(chain_form(&JobReq { height_m: Some(-1.0), ..Default::default() }, "", &["model"], 0, None, None).is_err());
        let b = multipart(&[("a".into(), "1".into())], Some(("x\"\r\n.png", b"IMG")), "B");
        assert_eq!(
            String::from_utf8(b).unwrap(),
            "--B\r\nContent-Disposition: form-data; name=\"a\"\r\n\r\n1\r\n--B\r\nContent-Disposition: form-data; name=\"file\"; filename=\"x.png\"\r\nContent-Type: application/octet-stream\r\n\r\nIMG\r\n--B--\r\n"
        );
    }

    /// 게임 용도(target) · 동작 묶음(moves) · 동작 세부 값
    #[test]
    fn game_targets_and_move_sets() {
        let fin = |target: &str, kind: &str, faces: Option<u32>| {
            let req = JobReq { target: target.into(), kind: kind.into(), faces, ..Default::default() };
            let f = chain_form(&req, "", &["finished"], 0, None, None).unwrap();
            serde_json::from_str::<Value>(&f.iter().find(|x| x.0 == "finish_settings").unwrap().1).unwrap()
        };
        assert_eq!(fin("mobile", "prop", None), json!({"faces": 4000, "texture_size": 1024, "atlas": 1024, "upright": true}));
        assert_eq!(fin("mobile", "character", None)["faces"], 10000);
        assert_eq!(fin("pc", "prop", None)["faces"], 12000);
        assert_eq!(fin("pc", "prop", Some(6000))["faces"], 6000); // 직접 고른 값이 먼저
        assert_eq!(fin("toon", "character", None), json!({"faces": 40000, "high_detail": true, "texture_size": 4096, "atlas": 4096, "height_m": 1.8}));
        assert_eq!(fin("toon", "prop", None)["faces"], 20000);
        assert_eq!(fin("hero", "character", None), json!({"faces": 50000, "high_detail": true, "texture_size": 4096, "atlas": 4096, "height_m": 1.8}));
        assert!(chain_form(&JobReq { target: "console".into(), ..Default::default() }, "", &["finished"], 0, None, None).is_err());
        let mut mcp = JobReq { source: "mcp:x".into(), target: "mobile".into(), ..Default::default() };
        mcp_finish(&mut mcp);
        assert_eq!(mcp.detail, ""); // target 이 있으면 4만 면 기본값을 덮어쓰지 않는다

        let every: Vec<String> = ["idle", "walk", "kick"].map(String::from).to_vec();
        assert_eq!(expand_moves(&["basic".into(), "walk".into(), "kick".into()], &every).unwrap(), ["idle", "walk", "run", "jump", "kick"]);
        assert_eq!(expand_moves(&["all".into()], &every).unwrap(), every);
        assert!(expand_moves(&vec!["x".to_string(); 1].into_iter().chain((0..40).map(|i| i.to_string())).collect::<Vec<_>>(), &every).is_err());
        assert_eq!(one_or_many(json!("combat, kick")).unwrap(), ["combat", "kick"]);
        assert_eq!(one_or_many(json!(["idle", " walk "])).unwrap(), ["idle", "walk"]);

        let req = JobReq { kind: "character".into(), in_place: Some(true), speed: Some(1.2), arms_away: Some(10.0), ..Default::default() };
        let f = chain_form(&req, "", &["animated"], 0, Some("walk"), None).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&f.iter().find(|x| x.0 == "move_settings").unwrap().1).unwrap(), json!({"speed": 1.2, "arm_spread": 10.0, "in_place": true}));
        assert!(chain_form(&JobReq { speed: Some(3.0), ..Default::default() }, "", &["animated"], 0, Some("walk"), None).is_err());
    }
}
