//! 이미지 첨부 · 실행 화면 검사 (backend/app/vision.py · 엔진 /vision).
//! - /api/attachments: 채팅에 붙인 이미지를 글로 풀어 준다 (텍스트 파일은 그대로). 서버에 저장하지 않는다.
//! - /api/vision/inspect: PLAY 도구가 찍은 실행 화면에서 빈 화면·깨짐을 찾는다.
use std::collections::HashMap;
use std::io::Cursor;

use axum::extract::State;
use axum::routing::post;
use axum::{Json, Router};
use base64::Engine as _;
use image::{DynamicImage, ImageFormat, RgbImage};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::engine::Engine;
use crate::util::{body, ApiError, ApiResult};
use crate::AppState;

const MAX_BYTES: usize = 25 * 1024 * 1024;
const MAX_IMAGE_SIDE: u32 = 1600;
const IMAGE_EXT: [&str; 6] = ["png", "jpg", "jpeg", "webp", "gif", "bmp"];

fn err(msg: impl Into<String>) -> ApiError {
    ApiError::new(422, msg)
}

fn ext(name: &str) -> String {
    std::path::Path::new(name).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

pub fn detect_kind(name: &str, data: &[u8]) -> Result<&'static str, String> {
    let head = &data[..data.len().min(16)];
    if head.starts_with(b"%PDF") || ext(name) == "pdf" {
        return Err("PDF 첨부는 지원하지 않습니다 (이미지 · 텍스트 파일만 가능)".into());
    }
    let webp = head.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP".as_slice());
    if head.starts_with(b"\x89PNG") || head.starts_with(b"\xff\xd8\xff") || head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a") || webp || head.starts_with(b"BM") {
        return Ok("image");
    }
    if IMAGE_EXT.contains(&ext(name).as_str()) {
        return Ok("image");
    }
    // 앞 4096 바이트가 UTF-8 인지 (잘린 마지막 글자는 허용하지 않는 Python 과 달리 경계는 너그럽게)
    let probe = &data[..data.len().min(4096)];
    match std::str::from_utf8(probe) {
        Ok(_) => Ok("text"),
        Err(e) if e.error_len().is_none() => Ok("text"),
        Err(_) => Err(format!("지원하지 않는 파일 형식입니다: {name} (이미지 · 텍스트만 가능)")),
    }
}

/// 비전 모델 입력용: RGB (투명은 흰 배경) + 긴 변 1600 이하
pub fn load_rgb(data: &[u8]) -> Result<RgbImage, String> {
    let img = image::load_from_memory(data).map_err(|e| format!("이미지를 열 수 없습니다: {e}"))?;
    let rgb = if img.color().has_alpha() {
        let rgba = img.to_rgba8();
        let mut out = RgbImage::new(rgba.width(), rgba.height());
        for (x, y, p) in rgba.enumerate_pixels() {
            let a = p[3] as u32;
            let mix = |c: u8| ((c as u32 * a + 255 * (255 - a) + 127) / 255) as u8;
            out.put_pixel(x, y, image::Rgb([mix(p[0]), mix(p[1]), mix(p[2])]));
        }
        out
    } else {
        img.to_rgb8()
    };
    let (w, h) = rgb.dimensions();
    let scale = MAX_IMAGE_SIDE as f64 / w.max(h) as f64;
    if scale < 1.0 {
        let (nw, nh) = (((w as f64 * scale) as u32).max(1), ((h as f64 * scale) as u32).max(1));
        return Ok(image::imageops::resize(&rgb, nw, nh, image::imageops::FilterType::Lanczos3));
    }
    Ok(rgb)
}

pub fn to_png(img: &RgbImage) -> Vec<u8> {
    let mut out = Cursor::new(Vec::new());
    let _ = DynamicImage::ImageRgb8(img.clone()).write_to(&mut out, ImageFormat::Png);
    out.into_inner()
}

fn thumb(img: &RgbImage, side: u32) -> RgbImage {
    let (w, h) = img.dimensions();
    if w <= side && h <= side {
        return img.clone();
    }
    let s = side as f64 / w.max(h) as f64;
    image::imageops::thumbnail(img, ((w as f64 * s) as u32).max(1), ((h as f64 * s) as u32).max(1))
}

/// 중앙값 분할로 16색 → 비슷한 색 합치기 → 면적 상위 n개 {hex, percent}
pub fn palette(img: &RgbImage, n: usize) -> Vec<Value> {
    let t = thumb(img, 400);
    let px: Vec<[u8; 3]> = t.pixels().map(|p| p.0).collect();
    if px.is_empty() {
        return vec![];
    }
    let mut boxes: Vec<Vec<[u8; 3]>> = vec![px.clone()];
    while boxes.len() < 16 {
        // 가장 넓은 채널 범위를 가진 상자를 나눈다
        let mut best: Option<(usize, usize, u8)> = None;
        for (i, b) in boxes.iter().enumerate() {
            if b.len() < 2 {
                continue;
            }
            for c in 0..3 {
                let (lo, hi) = b.iter().fold((255u8, 0u8), |(lo, hi), p| (lo.min(p[c]), hi.max(p[c])));
                let r = hi - lo;
                if r > 0 && best.map_or(true, |(_, _, br)| r > br) {
                    best = Some((i, c, r));
                }
            }
        }
        let Some((i, c, _)) = best else { break };
        let mut b = boxes.swap_remove(i);
        b.sort_unstable_by_key(|p| p[c]);
        let right = b.split_off(b.len() / 2);
        boxes.push(b);
        boxes.push(right);
    }
    let total = px.len() as f64;
    let mut counts: Vec<([i32; 3], usize)> = boxes
        .iter()
        .filter(|b| !b.is_empty())
        .map(|b| {
            let s = b.iter().fold([0u64; 3], |a, p| [a[0] + p[0] as u64, a[1] + p[1] as u64, a[2] + p[2] as u64]);
            let n = b.len() as u64;
            ([(s[0] / n) as i32, (s[1] / n) as i32, (s[2] / n) as i32], b.len())
        })
        .collect();
    counts.sort_by(|a, b| b.1.cmp(&a.1));
    let mut merged: Vec<([i32; 3], usize)> = Vec::new();
    for (c, k) in counts {
        if let Some(m) = merged.iter_mut().find(|m| (m.0[0] - c[0]).abs() + (m.0[1] - c[1]).abs() + (m.0[2] - c[2]).abs() <= 18) {
            m.1 += k;
        } else {
            merged.push((c, k));
        }
    }
    merged.sort_by(|a, b| b.1.cmp(&a.1));
    merged
        .into_iter()
        .take(n)
        .filter_map(|(c, k)| {
            let pct = (k as f64 * 1000.0 / total).round() / 10.0;
            (pct >= 0.5).then(|| json!({"hex": format!("#{:02x}{:02x}{:02x}", c[0], c[1], c[2]), "percent": pct}))
        })
        .collect()
}

/// 가장 많은 한 가지 색(±6)이 차지하는 비율(%)
pub fn blank_ratio(img: &RgbImage) -> f64 {
    let t = thumb(img, 256);
    let mut cnt: HashMap<[u8; 3], usize> = HashMap::new();
    for p in t.pixels() {
        *cnt.entry(p.0).or_default() += 1;
    }
    let Some((top, _)) = cnt.iter().max_by_key(|(_, v)| **v) else { return 0.0 };
    let close = |a: u8, b: u8| (a as i32 - b as i32).abs() <= 6;
    let same = t.pixels().filter(|p| close(p[0], top[0]) && close(p[1], top[1]) && close(p[2], top[2])).count();
    same as f64 * 100.0 / (t.pixels().len().max(1)) as f64
}

const CLASSIFY_PROMPT: &str = "이 이미지의 종류를 다음 중 하나의 단어로만 답하세요: UI, 다이어그램, 오류, 문서";
const COMMON: &str = "한국어로 답하세요. 이미지에 없는 내용은 절대 만들어 내지 마세요. 추측한 값은 '(추정)'이라고 표시하세요.";

fn kind_prompt(kind: &str) -> String {
    let body = match kind {
        "diagram" => "이 다이어그램을 개발자가 코드·설정으로 옮길 수 있도록 분석해 주세요.\n\
                      ## 종류\n아키텍처 / ERD / 흐름도 / 시퀀스 / 기타\n## 글자\n모든 글자를 빠짐없이 그대로.\n\
                      ## 요소\n모든 노드(상자·표·액터)와 그 속성(ERD 면 컬럼·타입·키).\n\
                      ## 연결\n모든 연결을 '출발 → 도착 (라벨)' 형식으로, 화살표 방향과 관계(1:N 등)까지. ",
        "error" => "이 오류·터미널·코드 화면을 분석해 주세요.\n\
                    ## 글자\n화면의 모든 글자(명령, 출력, 오류 메시지, 스택 트레이스, 코드)를 코드 블록 안에 한 글자도 빠짐없이 그대로.\n\
                    ## 오류\n핵심 오류 메시지와 발생 위치(파일·줄), 원인으로 보이는 부분. ",
        "doc" => "이 문서·표 이미지를 분석해 주세요.\n\
                  ## 글자\n모든 글자를 원래 순서와 제목 구조대로 빠짐없이 그대로. 표는 마크다운 표로.\n\
                  ## 요점\n문서에 실제로 적힌 요구사항·수치·규칙만 정리 (적혀 있지 않으면 이 항목은 생략). ",
        _ => "이 UI 화면(또는 디자인 시안)을 개발자가 그대로 코드로 구현할 수 있도록 분석해 주세요.\n\
              ## 화면 식별\n화면 ID(영문+숫자, 예: PTW1010)·메뉴 경로(브레드크럼)·탭·팝업 제목이 화면에 보이면 글자 그대로. 보이지 않으면 '없음' (지어내지 말 것).\n\
              ## 글자\n화면의 모든 글자(제목·라벨·버튼·표 머리글·탭·안내 문구)를 위에서 아래, 왼쪽에서 오른쪽 순서로 빠짐없이 그대로. 한 줄에 하나씩.\n\
              ## 구조\n위에서 아래로 영역(헤더·사이드바·본문·카드·푸터)을 나누고, 영역마다 구성요소(버튼·입력창·링크·표·아이콘·이미지)를 \
              글자, 위치(왼쪽/가운데/오른쪽), 대략 크기, 정렬, 간격과 함께 나열.\n\
              ## 모양\n모서리 둥글기, 그림자, 테두리, 글자 크기·굵기, 각 영역과 버튼의 색. ",
    };
    format!("{body}{COMMON}")
}

pub fn classify(label: &str) -> &'static str {
    let t = label.trim().to_lowercase();
    if ["다이어그램", "diagram", "erd", "흐름"].iter().any(|k| t.contains(k)) {
        "diagram"
    } else if ["오류", "error", "터미널", "코드"].iter().any(|k| t.contains(k)) {
        "error"
    } else if ["문서", "doc", "표"].iter().any(|k| t.contains(k)) {
        "doc"
    } else {
        "ui"
    }
}

fn kind_label(kind: &str) -> &'static str {
    match kind {
        "ui" => "UI 화면",
        "diagram" => "다이어그램",
        "error" => "오류·코드 화면",
        "doc" => "문서",
        "custom" => "사용자 지시",
        _ => "",
    }
}

async fn vision(engine: &Engine, png: &[u8], prompt: &str, max_tokens: i64) -> Result<Value, ApiError> {
    let req = json!({"image": base64::engine::general_purpose::STANDARD.encode(png), "prompt": prompt,
                     "max_tokens": max_tokens, "temperature": 0.1});
    engine.vision(&req).await.map_err(|e| err(format!("이미지 분석 실패: {e}")))
}

fn text_of(v: &Value) -> String {
    v["text"].as_str().unwrap_or("").trim().to_string()
}

async fn describe(engine: &Engine, img: &RgbImage, prompt: &str) -> Result<(Value, String, &'static str), ApiError> {
    let png = to_png(img);
    if !prompt.trim().is_empty() {
        let r = vision(engine, &png, prompt, 2048).await?;
        let t = text_of(&r);
        return Ok((r, t, "custom"));
    }
    let kind = classify(&text_of(&vision(engine, &png, CLASSIFY_PROMPT, 8).await?));
    let r = vision(engine, &png, &kind_prompt(kind), 2048).await?;
    let mut text = text_of(&r);
    if kind == "ui" {
        let colors = palette(img, 8);
        if !colors.is_empty() {
            let rows: Vec<String> = colors.iter().map(|c| format!("| `{}` | {}% |", c["hex"].as_str().unwrap(), c["percent"])).collect();
            text += &format!(
                "\n\n## 실제 색상 (픽셀에서 추출 · 정확)\n면적이 큰 순서. 위 설명의 색 추정과 다르면 이 값을 쓰세요.\n\n| 색 | 면적 |\n|---|---|\n{}",
                rows.join("\n")
            );
        }
    }
    Ok((r, text, kind))
}

pub async fn analyze(engine: &Engine, name: &str, data: &[u8], prompt: &str) -> Result<Value, ApiError> {
    if data.len() > MAX_BYTES {
        return Err(err("25MB 를 넘는 파일은 첨부할 수 없습니다"));
    }
    let kind = detect_kind(name, data).map_err(err)?;
    let mut notes: Vec<String> = Vec::new();
    let (content, vision_pages) = if kind == "text" {
        (String::from_utf8_lossy(data).into_owned(), 0)
    } else {
        let d = data.to_vec();
        let img = tokio::task::spawn_blocking(move || load_rgb(&d)).await.map_err(|e| err(e.to_string()))?.map_err(err)?;
        let (r, text, k) = describe(engine, &img, prompt).await?;
        let label = kind_label(k);
        notes.push(format!("비전 모델 {} · 분석 방식: {label}", r["model_name"].as_str().unwrap_or("")));
        (format!("# 이미지 분석: {name} ({label})\n\n{}\n", text.trim()), 1)
    };
    let id = &crate::rules::uuid_hex()[..12];
    Ok(json!({"id": id, "name": name, "kind": kind, "content": content, "chars": content.chars().count(),
              "pages": 0, "vision_pages": vision_pages, "notes": notes}))
}

pub async fn inspect_screen(engine: &Engine, data: &[u8], expect: &str) -> Result<Value, ApiError> {
    let d = data.to_vec();
    let (img, colors, blank) = tokio::task::spawn_blocking(move || {
        let img = load_rgb(&d)?;
        let colors = palette(&img, 4);
        let blank = blank_ratio(&img) >= 99.8;
        Ok::<_, String>((img, colors, blank))
    })
    .await
    .map_err(|e| err(e.to_string()))?
    .map_err(err)?;
    let mut lines: Vec<String> = Vec::new();
    if blank {
        let (hex, pct) = colors.first().map(|c| (c["hex"].as_str().unwrap_or("").to_string(), c["percent"].clone())).unwrap_or_default();
        lines.push(format!(
            "⚠ 화면이 거의 한 가지 색({hex}, {pct}%)입니다 — 아무것도 그려지지 않았을 가능성이 큽니다 \
             (캔버스 크기 0·그리기 코드 미실행·리소스 로드 실패·카메라 위치 오류 등)."
        ));
    }
    let want = if expect.is_empty() { String::new() } else { format!("\n사용자가 기대한 화면: {expect}") };
    let prompt = format!(
        "이것은 개발 중인 게임·앱을 실행해서 캡처한 화면입니다.{want}\n\
         1. 화면에 실제로 보이는 것을 짧게 나열하세요 (캐릭터·적·배경·UI·글자).\n\
         2. 다음 문제가 보이면 각각 근거와 함께 적으세요: 빈 화면/검정·흰색만, 오브젝트가 안 보이거나 화면 밖으로 잘림, \
         겹침, 글자 깨짐·잘림, 오류 메시지·스택 트레이스 표시, 이미지 깨짐(빈 상자·물음표 아이콘).{}\n\
         3. 문제가 없으면 '눈에 띄는 문제 없음'이라고 쓰세요. 이미지에 없는 것은 만들어 내지 마세요. 한국어로 짧게.",
        if expect.is_empty() { "" } else { " 기대한 화면과 다른 점도 적으세요." }
    );
    let r = vision(engine, &to_png(&img), &prompt, 700).await?;
    lines.push(text_of(&r));
    if !colors.is_empty() {
        let cs: Vec<String> = colors.iter().map(|c| format!("{} {}%", c["hex"].as_str().unwrap_or(""), c["percent"])).collect();
        lines.push(format!("주요 색: {}", cs.join(", ")));
    }
    let text = lines.into_iter().filter(|l| !l.is_empty()).collect::<Vec<_>>().join("\n");
    Ok(json!({"text": text, "blank": blank, "colors": colors}))
}

#[derive(Deserialize)]
struct AttachmentUpload {
    name: String,
    data: String,
    #[serde(default)]
    prompt: String,
}

#[derive(Deserialize)]
struct VisionInspect {
    image: String,
    #[serde(default)]
    expect: String,
}

fn b64(s: &str) -> Option<Vec<u8>> {
    let s: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    base64::engine::general_purpose::STANDARD.decode(s.as_bytes()).ok()
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/attachments",
            post(|State(s): State<AppState>, b: axum::body::Bytes| async move {
                let req: AttachmentUpload = body(&b)?;
                let data = b64(&req.data).ok_or_else(|| ApiError::new(400, "data 는 base64 여야 합니다"))?;
                let a = analyze(&s.engine, &req.name, &data, &req.prompt).await?;
                ApiResult::Ok(Json(json!({"success": true, "attachment": a})))
            }),
        )
        .route(
            "/api/vision/inspect",
            post(|State(s): State<AppState>, b: axum::body::Bytes| async move {
                let req: VisionInspect = body(&b)?;
                let data = b64(&req.image).ok_or_else(|| ApiError::new(400, "image 는 base64 이미지여야 합니다"))?;
                let mut v = inspect_screen(&s.engine, &data, &req.expect).await?;
                v["success"] = json!(true);
                ApiResult::Ok(Json(v))
            }),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kinds_palette_blank() {
        assert_eq!(detect_kind("a.txt", "안녕".as_bytes()).unwrap(), "text");
        assert!(detect_kind("a.pdf", b"%PDF-1.4").is_err());
        assert!(detect_kind("a.bin", &[0xff, 0xfe, 0x00, 0x81]).is_err());
        let mut img = RgbImage::from_pixel(100, 100, image::Rgb([255, 255, 255]));
        assert!(blank_ratio(&img) >= 99.8);
        for x in 0..50 {
            for y in 0..100 {
                img.put_pixel(x, y, image::Rgb([0x1e, 0x40, 0xaf]));
            }
        }
        assert!(blank_ratio(&img) < 60.0);
        let p = palette(&img, 4);
        assert_eq!(p.len(), 2);
        assert_eq!(p[0]["percent"], 50.0);
        let hexes: Vec<&str> = p.iter().map(|c| c["hex"].as_str().unwrap()).collect();
        assert!(hexes.contains(&"#1e40af") && hexes.contains(&"#ffffff"));
        let png = to_png(&img);
        assert_eq!(detect_kind("x", &png).unwrap(), "image");
        assert_eq!(load_rgb(&png).unwrap().dimensions(), (100, 100));
        assert_eq!(classify("다이어그램"), "diagram");
        assert_eq!(classify("UI"), "ui");
    }
}
