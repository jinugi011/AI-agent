//! MCP 서버 (계획서 10-2): 다른 AI(Claude Code · Claude Desktop · Gemini CLI · ChatGPT)가 이 맥의 로컬 모델에게 코딩을 맡긴다.
//!
//! - Streamable HTTP: POST /mcp (JSON-RPC). tools/call 에 progressToken 이 있고 SSE 를 받을 수 있으면
//!   엔진 대기·생성 진행을 notifications/progress 로 보낸 뒤 결과를 보낸다. 그 밖에는 JSON 한 번.
//! - stdio: `yang-server mcp` — 같은 맥에서 돌고 있는 서버의 /mcp 로 한 줄씩 넘긴다 (엔진을 따로 띄우지 않는다).
//!
//! 인증은 /api/* 와 같다 (원격은 토큰 필수 · auth.rs).
use std::collections::BTreeMap;
use std::convert::Infallible;
use std::time::{Duration, Instant};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::sse::{Event, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::config::Config;
use crate::engine::{Ev, GenReq, Sink};
use crate::util::{lazy_re, take};
use crate::AppState;

const PROTOCOLS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];
const FILE_CHARS: usize = 60_000;
const PROMPT_CHARS: usize = 120_000;

lazy_re!(file_re, r"(?m)^<<<FILE[ \t]+([^\n]+)\n([\s\S]*?)\n?^FILE>>>");

/// 진행 알림을 보낼 곳 (HTTP SSE 또는 없음)
#[derive(Clone)]
pub struct Progress {
    tx: Option<mpsc::UnboundedSender<Value>>,
    token: Value,
    n: std::sync::Arc<std::sync::atomic::AtomicU64>,
}

impl Progress {
    fn none() -> Self {
        Progress { tx: None, token: Value::Null, n: Default::default() }
    }
    fn send(&self, message: &str) {
        if let Some(tx) = &self.tx {
            let n = self.n.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
            let _ = tx.send(json!({"jsonrpc": "2.0", "method": "notifications/progress",
                                   "params": {"progressToken": self.token, "progress": n, "message": message}}));
        }
    }
}

fn tools() -> Value {
    json!([
        {
            "name": "list_projects",
            "description": "List the projects indexed on this Yang Coding server (name, language, file count, index state). Call this first to get the project name for the other tools.",
            "inputSchema": {"type": "object", "properties": {}},
            "annotations": {"readOnlyHint": true}
        },
        {
            "name": "index_status",
            "description": "Index state of one project: ready | indexing (done/total) | missing | stale.",
            "inputSchema": {"type": "object", "properties": {"project": {"type": "string"}}, "required": ["project"]},
            "annotations": {"readOnlyHint": true}
        },
        {
            "name": "search_code",
            "description": "Fast n-gram code search in a project's index (no model call). Returns file paths with matching code snippets. Korean or English queries; identifiers (class/function names, screen codes) work best.",
            "inputSchema": {"type": "object", "properties": {
                "project": {"type": "string"},
                "query": {"type": "string"},
                "top_k": {"type": "integer", "minimum": 1, "maximum": 20, "default": 6}
            }, "required": ["project", "query"]},
            "annotations": {"readOnlyHint": true}
        },
        {
            "name": "code_task",
            "description": "Delegate a coding task to the local model (Qwen, runs on this Mac, no API cost). It finds related code in the index, reads the files and answers in ONE pass. It never writes files: mode 'patch' returns a unified diff, 'code' returns full new file contents, 'review'/'explain' return text. Write `task` in ENGLISH and be specific: target files, expected behavior, constraints. Pass `files` (paths) to choose the editable files, or `file_contents` ({path: content}) to send files the server does not have.",
            "inputSchema": {"type": "object", "properties": {
                "project": {"type": "string", "description": "Project name from list_projects (optional when file_contents is given)"},
                "task": {"type": "string", "description": "The task, in English"},
                "mode": {"type": "string", "enum": ["patch", "code", "review", "explain"], "default": "patch"},
                "files": {"type": "array", "items": {"type": "string"}, "description": "Project-relative paths the model may edit"},
                "file_contents": {"type": "object", "additionalProperties": {"type": "string"}, "description": "Current content of files, keyed by path"},
                "answer_language": {"type": "string", "default": "en"}
            }, "required": ["task"]},
            "annotations": {"readOnlyHint": true}
        },
        {
            "name": "ide_task",
            "description": "Send a task to the Yang Coding agent inside the IDE (VS Code / IntelliJ) that has this project open. That agent edits the real files and verifies them (tests/build, up to 3 fix rounds); risky commands still need human approval in the IDE. Returns a task id; with wait_seconds it waits for the result. Write `task` in ENGLISH. Fails if no IDE with the project is online.",
            "inputSchema": {"type": "object", "properties": {
                "project": {"type": "string"},
                "task": {"type": "string", "description": "The task, in English"},
                "wait_seconds": {"type": "integer", "minimum": 0, "maximum": 1800, "default": 0},
                "mode": {"type": "string", "enum": ["implementation", "harness", "change"], "default": "implementation"}
            }, "required": ["project", "task"]}
        },
        {
            "name": "get_task",
            "description": "Status and result of an ide_task: queued | running | done | failed | cancelled | disconnected, plus the IDE's report (summary, changed files, test results).",
            "inputSchema": {"type": "object", "properties": {"task_id": {"type": "string"}}, "required": ["task_id"]},
            "annotations": {"readOnlyHint": true}
        },
        {
            "name": "model3d_create",
            "description": "Turn ONE image, or a text description, into a textured 3D model (GLB) on this Mac, and for humanoid characters add a skeleton (rig) and optionally an animation. Runs in the background for roughly 15-25+ minutes and returns a job id; poll model3d_status. Several jobs may be submitted at once: they wait in one queue shared with 2D jobs (status queued, queue = place in line) and run one after another in the order they came in, so do not wait for one before submitting the next. The local coding model is switched off while it runs (code_task and ide_task fail) and stays off afterwards until the user turns it on (admin page or /model start in the IDE). Best input: one subject, full body, arms away from the body (A-pose), plain background. When the user pastes or drops a picture into the chat, use that picture: pass the file path shown with the attachment as image_path if you run on the same Mac, otherwise upload that file (POST the raw bytes to /api/model3d/images on this server, same auth as /mcp) and pass image_id. If you can see the picture but have no file for it, ask the user for the file path or point them to the web page ('3D 만들기' on this server); do not redraw or describe it instead. Without a picture, pass description and the picture is drawn first. Pass both only when the user asks for extra details or changes.",
            "inputSchema": {"type": "object", "properties": {
                "image_path": {"type": "string", "description": "Absolute path of a PNG/JPG/WebP on the server Mac"},
                "image_id": {"type": "string", "description": "Id returned by POST /api/model3d/images"},
                "image_base64": {"type": "string"},
                "description": {"type": "string", "description": "In English. Without a picture: what to make (look and materials, not a scene); pose and background wording is added. With a picture: what to add or change in it (e.g. 'gold embroidery on the robe, sharper facial features, longer sword'); the picture is redrawn with these details first (about 5 minutes extra), keeping the subject and pose; small parts not mentioned can change, so also name what must stay as it is. Leave it out to use the picture exactly as it is"},
                "name": {"type": "string", "description": "Short name for the model"},
                "kind": {"type": "string", "enum": ["character", "prop"], "default": "character", "description": "character = humanoid (can be rigged); prop = anything else, including animals"},
                "up_to": {"type": "string", "enum": ["model", "finished", "rigged", "animated"], "description": "Last step: model (raw textured 3D), finished (game-ready mesh and texture), rigged, animated. Default: rigged for character, finished for prop"},
                "move": {"type": "string", "description": "Animation for up_to=animated: idle, idle_restless, walk, walk_woman, run, sprint, jump, wave, punch (hook), punch_b (jab), one_two, punch_combo, kick, fight_stance, hit_react, death, death_2, roll, sneak, crouch_sneak, strafe_left, strafe_right, zombie_walk, dance, robot_dance, sit, cheer (model3d_moves lists all with length and loop). Default idle"},
                "detail": {"type": "string", "enum": ["light", "game", "more", "high", "hero"], "default": "more", "description": "light/game/more = about 10k/20k/40k triangles (default more); high = 50k with calmer surfaces, cleaner faces from the side; hero = 32k body plus a head rebuilt from a close crop of the picture, for characters whose face matters (characters only, takes much longer)"},
                "faces": {"type": "integer", "minimum": 1000, "maximum": 200000, "description": "Exact triangle count of the finished model, instead of the count that detail gives (default 40000). Lower it for mobile or crowds, raise it for close-ups; for hero it is the body alone"},
                "texture_size": {"type": "integer", "enum": [512, 1024, 2048, 4096], "description": "Texture of the finished model (default 2048). 4096 = sharper patterns and ornaments, bigger file"},
                "height_m": {"type": "number", "description": "Real height in metres (default 1.8 for a character)"},
                "bone_names": {"type": "string", "enum": ["numbered", "unity"], "default": "numbered"},
                "rig_detail": {"type": "string", "enum": ["full", "knuckles", "body"], "description": "Finger bones: full = every finger joint (about 52 bones), knuckles = one bone per finger (about 32), body = no fingers (about 22, for mobile or distant characters). Default full. Can be changed later without rigging again"},
                "copy_from": {"type": "string", "description": "Copy the skeleton and all animations of an existing humanoid asset onto this model: absolute path of an .fbx or .glb on the server Mac, or the job_id of another rigged 3D job. Works between different body shapes and bone names. Happens after rigging; do not combine with move"},
                "copy_mode": {"type": "string", "enum": ["rig", "motion"], "default": "rig", "description": "rig = the result gets the source's bone names and hierarchy (fitted to this body) plus its animations, so it fits the same game animator; motion = keep this model's own skeleton and add only the animations"},
                "moves": {"type": ["array", "string"], "items": {"type": "string"}, "description": "Several animations in ONE GLB, one named clip each (Unity/Unreal import them as separate clips): a list of moves, or a set: basic (idle, walk, run, jump), combat (fight_stance, idle, walk, run, punch, punch_combo, kick, hit_react, death, roll), npc (idle, idle_restless, walk, wave, sit, cheer), all (every move). Sets and moves can be mixed. Each extra move adds about 10-20 s. Implies up_to=animated for a character"},
                "target": {"type": "string", "enum": ["mobile", "pc", "hero", "toon"], "description": "Game budget, used when faces/texture_size/detail are not given: mobile = character 10k / prop 4k triangles, 1024 texture; pc = character 25k / prop 12k, 2048; hero = 50k with calmer surfaces, 4096 (close-ups, cutscenes); toon = for cel / cartoon (toon) shading: calmer surfaces so the light bands stay clean, character 40k / prop 20k so the silhouette keeps its shape, 4096 texture so painted lines and patterns stay sharp. Use toon whenever the game renders with a toon shader"},
                "in_place": {"type": "boolean", "description": "Play the moves on the spot (true) or let them travel (false). Default: each move's own (loops in place, one-offs travel). Use true for game character controllers"},
                "speed": {"type": "number", "minimum": 0.5, "maximum": 2.0, "description": "Playback speed of the moves"},
                "arms_away": {"type": "number", "minimum": 0, "maximum": 25, "description": "Degrees to swing hanging arms away from the body so bulky characters (armour, big shoulders) do not push hands into the hips"}
            }}
        },
        {
            "name": "model3d_continue",
            "description": "Continue a finished 3D job, whoever made it (you, the user on the web page or in the IDE): clean it up, rig it, add/replace an animation, or copy the rig and animations of an existing asset (copy_from), reusing the files already made (minutes, not a new model). Example: the user says 'make the one I just made walk' -> model3d_list, then model3d_continue with that job_id and move='walk'. Returns a new job id; poll model3d_status. Rigging and animation work on characters only.",
            "inputSchema": {"type": "object", "properties": {
                "job_id": {"type": "string", "description": "From model3d_list"},
                "up_to": {"type": "string", "enum": ["finished", "rigged", "animated"], "description": "Default: animated when move is given, otherwise the next step"},
                "move": {"type": "string", "description": "idle, idle_restless, walk, walk_woman, run, sprint, jump, wave, punch (hook), punch_b (jab), one_two, punch_combo, kick, fight_stance, hit_react, death, death_2, roll, sneak, crouch_sneak, strafe_left, strafe_right, zombie_walk, dance, robot_dance, sit, cheer (model3d_moves lists all with length and loop)"},
                "bone_names": {"type": "string", "enum": ["numbered", "unity"]},
                "detail": {"type": "string", "enum": ["light", "game", "more", "high", "hero"], "description": "Finish the same 3D model again at this detail, then rig/animate it again if it was (same meaning and defaults as in model3d_create: what you leave out becomes 40k triangles and a 2048 texture). Height and bone names are kept"},
                "faces": {"type": "integer", "minimum": 1000, "maximum": 200000, "description": "Exact triangle count of the finished model, instead of the count that detail gives (default 40000). Lower it for mobile or crowds, raise it for close-ups; for hero it is the body alone"},
                "texture_size": {"type": "integer", "enum": [512, 1024, 2048, 4096], "description": "Texture of the finished model (default 2048). 4096 = sharper patterns and ornaments, bigger file"},
                "rig_detail": {"type": "string", "enum": ["full", "knuckles", "body"], "description": "Finger bones: full = every finger joint (about 52 bones), knuckles = one bone per finger (about 32), body = no fingers (about 22, for mobile or distant characters). Given alone for an already rigged job, it changes that job's files at once, without a new job"},
                "copy_from": {"type": "string", "description": "Copy the skeleton and all animations of an existing humanoid asset onto this model: absolute path of an .fbx or .glb on the server Mac, or the job_id of another rigged 3D job. Works between different body shapes and bone names. For an already rigged job this takes under a minute and needs no 3D engine; otherwise the job is rigged first. Do not combine with move"},
                "copy_mode": {"type": "string", "enum": ["rig", "motion"], "default": "rig", "description": "rig = the result gets the source's bone names and hierarchy (fitted to this body) plus its animations, so it fits the same game animator; motion = keep this model's own skeleton and add only the animations"},
                "moves": {"type": ["array", "string"], "items": {"type": "string"}, "description": "Several animations in ONE GLB, one named clip each (Unity/Unreal import them as separate clips): a list of moves, or a set: basic (idle, walk, run, jump), combat (fight_stance, idle, walk, run, punch, punch_combo, kick, hit_react, death, roll), npc (idle, idle_restless, walk, wave, sit, cheer), all (every move). Sets and moves can be mixed. Each extra move adds about 10-20 s. Implies up_to=animated for a character"},
                "target": {"type": "string", "enum": ["mobile", "pc", "hero", "toon"], "description": "Game budget, used when faces/texture_size/detail are not given: mobile = character 10k / prop 4k triangles, 1024 texture; pc = character 25k / prop 12k, 2048; hero = 50k with calmer surfaces, 4096 (close-ups, cutscenes); toon = for cel / cartoon (toon) shading: calmer surfaces so the light bands stay clean, character 40k / prop 20k so the silhouette keeps its shape, 4096 texture so painted lines and patterns stay sharp. Use toon whenever the game renders with a toon shader"},
                "in_place": {"type": "boolean", "description": "Play the moves on the spot (true) or let them travel (false). Default: each move's own (loops in place, one-offs travel). Use true for game character controllers"},
                "speed": {"type": "number", "minimum": 0.5, "maximum": 2.0, "description": "Playback speed of the moves"},
                "arms_away": {"type": "number", "minimum": 0, "maximum": 25, "description": "Degrees to swing hanging arms away from the body so bulky characters (armour, big shoulders) do not push hands into the hips"}
            }, "required": ["job_id"]}
        },
        {
            "name": "model3d_moves",
            "description": "Every animation the 3D studio can put on a rigged character (id, label, seconds, whether it loops or plays in place), the aliases, and the move sets for moves. Use before choosing move/moves.",
            "inputSchema": {"type": "object", "properties": {}},
            "annotations": {"readOnlyHint": true}
        },
        {
            "name": "model3d_list",
            "description": "The 20 most recent 3D jobs, newest first, including those the user started on the web page or in the IDE: id, name, who started it, steps, status, files on the Mac and download URLs. Use it to find 'the model I just made' and to see whether a job is running or waiting (jobs run one at a time, in the order they came in; status queued with queue = place in line).",
            "inputSchema": {"type": "object", "properties": {}},
            "annotations": {"readOnlyHint": true}
        },
        {
            "name": "model3d_status",
            "description": "Progress or result of a 3D job: current step, file paths on the Mac, download URLs (same server and auth as /mcp) and, when done, a preview picture from four sides. Without job_id: the latest job.",
            "inputSchema": {"type": "object", "properties": {
                "job_id": {"type": "string"},
                "wait_seconds": {"type": "integer", "minimum": 0, "maximum": 1800, "default": 0}
            }},
            "annotations": {"readOnlyHint": true}
        },
        {
            "name": "model3d_cancel",
            "description": "Stop a running 3D job. Files finished so far are kept.",
            "inputSchema": {"type": "object", "properties": {"job_id": {"type": "string"}}, "required": ["job_id"]}
        },
        {
            "name": "anim2d_create",
            "description": "Make a 2D video on this Mac with Wan 2.2 TI2V-5B (MLX, 8-bit). kind=cutscene (game cutscene): a scene video with background and camera motion from a picture (first frame) or from a description alone, mp4 + poster.png; continue a finished cutscene from its last frame with from_job (also writes full.mp4 joining the parts). 5 s wide (121 frames, 832x480) takes about 20-25 minutes, 2 s about 6-8; up to 30 s with seconds (made in 5 s parts and joined). kind=sprite (default): a character animation from ONE picture: background removed from every frame, packed into sheet.png + sheet.json (+ frames/*.png, preview.gif, clip.mp4); about 4-5 minutes. Returns a job id, poll anim2d_status. Switches to 2D mode: the local coding model and the 3D studio are turned off (only one of Qwen4 / 3D / 2D runs at a time, for memory); while a 3D job (or another 2D job) runs, this one waits in the shared queue (status queued) and starts by itself when its turn comes. Use the picture the user gives the same way as model3d_create (image_path on this Mac, otherwise upload to /api/model3d/images and pass image_id).",
            "inputSchema": {"type": "object", "properties": {
                "kind": {"type": "string", "enum": ["sprite", "cutscene", "illust"], "default": "sprite", "description": "illust = a still picture from a description; prefer image2d_create, which lists its options"},
                "shape": {"type": "string", "enum": ["wide", "tall", "square", "small"], "default": "wide", "description": "cutscene: wide 832x480 (16:9), tall 480x832 (phone portrait), square 608x608, small 640x352 (about twice as fast). A continued cutscene keeps the shape of the first part"},
                "camera": {"type": "string", "enum": ["static", "push_in", "pull_out", "pan_left", "pan_right", "orbit", "handheld"], "default": "static", "description": "cutscene camera"},
                "from_job": {"type": "string", "description": "cutscene: id of a finished cutscene to continue from its last frame (leave out the picture)"},
                "seconds": {"type": "number", "minimum": 2, "maximum": 30, "description": "cutscene length in seconds, up to 30. Over 5 s it is made as 5 s parts, each starting from the last frame of the one before, joined into full.mp4 (about 23 minutes per 5 s part on the wide shape, half that on small). Use instead of frames"},
                "scenes": {"type": "array", "items": {"type": "string"}, "maxItems": 6, "description": "cutscene: one English description per part, in order (each part is up to 5 s). Without it every part continues the description"},
                "image_path": {"type": "string", "description": "Absolute path of a PNG/JPG/WebP on the server Mac"},
                "image_id": {"type": "string", "description": "Id returned by POST /api/model3d/images"},
                "image_base64": {"type": "string"},
                "move": {"type": "string", "enum": ["idle", "walk", "run", "attack", "combo", "jump", "hurt", "death", "cast", "victory"], "description": "idle, walk, run (loops); attack, combo, jump, hurt, death, cast, victory (play once)"},
                "description": {"type": "string", "description": "In English. cutscene (required): what happens in the scene, who does what, mood and light (one continuous shot, no cuts). sprite: extra detail for the motion (e.g. 'swings the spear overhead'), or the whole motion when move is left out"},
                "name": {"type": "string"},
                "loop": {"type": "boolean", "description": "sprite: cut the clip where it matches the first frame so it repeats smoothly. Default: true for idle/walk/run"},
                "frames": {"type": "integer", "enum": [17, 33, 49, 65, 81, 97, 121], "description": "Video length at 24 fps: 33 = 1.4 s (sprite default), 121 = 5 s (cutscene default; 97 and 121 for cutscenes only). Time grows faster than length"},
                "size": {"type": "integer", "minimum": 256, "maximum": 704, "default": 480, "description": "sprite: square video size, multiple of 32. Larger needs much more memory and time"},
                "steps": {"type": "integer", "minimum": 4, "maximum": 50, "default": 25},
                "seed": {"type": "integer", "description": "Same seed + settings = same result; change it for another take"},
                "cells": {"type": "integer", "description": "Frames in the sheet, picked evenly (default 12; 0 = every frame)"},
                "cell": {"type": "integer", "minimum": 32, "maximum": 1024, "default": 256, "description": "Cell size in px"},
                "pixel": {"type": "integer", "description": "Pixel-art look: cell width in pixels (e.g. 64), one shared palette, no soft edges. 0 = off (default)"},
                "colors": {"type": "integer", "minimum": 4, "maximum": 256, "default": 24, "description": "Palette size for pixel"},
                "fps": {"type": "number", "default": 12, "description": "Playback speed written to sheet.json and preview.gif"}
            }}
        },
        {
            "name": "image2d_create",
            "description": "Draw high-quality 2D game art on this Mac from an English description with Qwen-Image-2512 (MLX 4-bit, Apache-2.0: the pictures may be used in commercial games). Strong at anime, manga and webtoon styles, crowded scenes with many characters, dramatic perspective and long detailed prompts. use picks the game purpose (character standing art and item icons also get a transparent cutout_N.png), style the art style. Makes 1-4 takes (count) with different seeds in one run: image_N.png. Measured time per picture at about 1.6 megapixels (1104x1472): draft about 3 minutes (already detailed: use it for most work), high about 15, best about 30; count multiplies it, and long jobs hold the shared queue, so prefer draft, then redo only the chosen take at high by giving its image_N.png as image_path with strength 0.3-0.4 (keeps the composition; the same seed alone gives a different picture at another quality). Give a picture (image_path / image_id) to redraw it (strength 0.1-1.0, higher = more change). Waits in the shared 3D/2D queue like anim2d_create (only one of Qwen4 / 3D / 2D runs at a time). Returns a job id; poll anim2d_status, which shows the first picture when done. Write the description like a detailed art brief: who, what they wear, pose, expression, setting, light, camera angle. Do not ask for existing copyrighted characters; describe original ones.",
            "inputSchema": {"type": "object", "properties": {
                "description": {"type": "string", "description": "In English, up to 2000 characters: the picture in detail"},
                "use": {"type": "string", "enum": ["free", "character", "portrait", "card", "background", "scene", "item"], "default": "free", "description": "free = as described; character = full-body standing art on white + transparent cutout; portrait = bust-up for dialogue boxes + cutout; card = card-game key art; background = environment without people; scene = story event CG; item = one item icon + cutout"},
                "style": {"type": "string", "enum": ["anime", "anime_film", "manga", "webtoon", "painterly", "pixel", "none"], "default": "anime", "description": "anime = game key visual cel shading; anime_film = theatrical anime film still (detailed eyes, glowing hair strands, bokeh); manga = black-and-white ink with screentones; webtoon = full-color webtoon; painterly = painted fantasy illustration; pixel = pixel-art look; none = only your description"},
                "quality": {"type": "string", "enum": ["draft", "high", "best"], "default": "draft", "description": "draft = 8 distilled steps, about 3 min a picture; high = 20 steps, about 15 min; best = 40 steps, about 30 min"},
                "shape": {"type": "string", "enum": ["square", "wide", "tall", "landscape", "portrait"], "description": "square 1328x1328, wide 1664x928 (16:9), tall 928x1664 (9:16), landscape 1472x1104 (4:3), portrait 1104x1472 (3:4). Default by use: character/card portrait, background/scene wide, others square"},
                "width": {"type": "integer", "minimum": 512, "maximum": 2048, "description": "Exact size instead of shape (with height; multiples of 16)"},
                "height": {"type": "integer", "minimum": 512, "maximum": 2048},
                "count": {"type": "integer", "minimum": 1, "maximum": 4, "default": 1, "description": "Takes with different seeds"},
                "avoid": {"type": "string", "description": "Things to keep out of the picture (negative prompt), in English"},
                "cutout": {"type": "boolean", "description": "Also write transparent cutout_N.png. Default: true for character, portrait and item"},
                "seed": {"type": "integer", "description": "Same seed + settings = same picture"},
                "steps": {"type": "integer", "minimum": 4, "maximum": 80, "description": "Override the quality's step count"},
                "image_path": {"type": "string", "description": "A picture on the server Mac to redraw (sketch, rough, older art)"},
                "image_id": {"type": "string", "description": "Id returned by POST /api/model3d/images"},
                "image_base64": {"type": "string"},
                "strength": {"type": "number", "minimum": 0.1, "maximum": 1.0, "default": 0.6, "description": "With a picture: how much to change it"},
                "name": {"type": "string"}
            }, "required": ["description"]}
        },
        {
            "name": "engine_status",
            "description": "Which engine holds the Mac's memory now: mode coding (Qwen4, needed by code_task/ide_task), 3d (3D studio), 2d (video model) or off, plus what is running. Only one runs at a time.",
            "inputSchema": {"type": "object", "properties": {}},
            "annotations": {"readOnlyHint": true}
        },
        {
            "name": "engine_switch",
            "description": "Switch the engine: 3d, 2d or off (frees the memory of the others). Jobs switch by themselves, so use this only when the user asks. Turning the coding model (Qwen4) on is left to the user (admin page or /model start in the IDE). Fails while a job runs unless force=true, which stops that job; use force only when the user says so.",
            "inputSchema": {"type": "object", "properties": {
                "mode": {"type": "string", "enum": ["3d", "2d", "off"]},
                "force": {"type": "boolean", "default": false}
            }, "required": ["mode"]}
        },
        {
            "name": "anim2d_sheet",
            "description": "Make the sprite sheet of a finished 2D animation again with other settings (frame count, cell size, pixel art, fps) without generating the video again (seconds).",
            "inputSchema": {"type": "object", "properties": {
                "job_id": {"type": "string"},
                "cells": {"type": "integer"}, "cell": {"type": "integer"}, "pixel": {"type": "integer"}, "colors": {"type": "integer"}, "fps": {"type": "number"}
            }, "required": ["job_id"]}
        },
        {
            "name": "anim2d_list",
            "description": "The 20 most recent 2D animations, newest first (including the user's own from the web page): id, name, move, status, files on the Mac and download URLs.",
            "inputSchema": {"type": "object", "properties": {}},
            "annotations": {"readOnlyHint": true}
        },
        {
            "name": "anim2d_status",
            "description": "Progress or result of a 2D animation, with the sprite sheet picture when done. Without job_id: the latest.",
            "inputSchema": {"type": "object", "properties": {
                "job_id": {"type": "string"},
                "wait_seconds": {"type": "integer", "minimum": 0, "maximum": 1800, "default": 0}
            }},
            "annotations": {"readOnlyHint": true}
        },
        {
            "name": "anim2d_cancel",
            "description": "Stop a running 2D animation.",
            "inputSchema": {"type": "object", "properties": {"job_id": {"type": "string"}}, "required": ["job_id"]}
        }
    ])
}

fn text_result(text: impl Into<String>, is_error: bool) -> Value {
    json!({"content": [{"type": "text", "text": text.into()}], "isError": is_error})
}

fn arg_str(a: &Value, k: &str) -> String {
    a[k].as_str().unwrap_or("").trim().to_string()
}

fn project_of(s: &AppState, a: &Value) -> Result<String, String> {
    let p = arg_str(a, "project");
    if p.is_empty() {
        return Err("project is required (see list_projects)".into());
    }
    let slug = crate::util::slugify(&p);
    if s.projects.get(&slug).is_none() && !s.index.exists(&slug) {
        return Err(format!("unknown project '{p}' (see list_projects)"));
    }
    Ok(slug)
}

fn list_projects(s: &AppState) -> Value {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for (name, r) in s.projects.list() {
        let st = s.index.status(&name);
        out.push(json!({"name": name, "language": r["language"], "stack": r["stack"], "files": r["files"],
                        "index": st["state"], "chunks": st["chunks"]}));
        seen.insert(name);
    }
    if let Ok(rd) = std::fs::read_dir(s.cfg.state_dir.join("index")) {
        for e in rd.flatten() {
            let f = e.file_name().to_string_lossy().into_owned();
            if let Some(name) = f.strip_suffix(".db") {
                if !seen.contains(name) {
                    let st = s.index.status(name);
                    out.push(json!({"name": name, "index": st["state"], "chunks": st["chunks"]}));
                }
            }
        }
    }
    json!({"projects": out})
}

async fn search_code(s: &AppState, a: &Value) -> Result<String, String> {
    let project = project_of(s, a)?;
    let query = arg_str(a, "query");
    if query.is_empty() {
        return Err("query is required".into());
    }
    let k = a["top_k"].as_u64().unwrap_or(6).clamp(1, 20) as usize;
    let ix = s.index.clone();
    let hits = tokio::task::spawn_blocking(move || ix.search(&project, &query, k)).await.map_err(|e| e.to_string())?;
    if hits.is_empty() {
        return Ok("No results (is the project indexed? see index_status).".into());
    }
    Ok(hits
        .iter()
        .map(|h| format!("## {} (score {:.2})\n```\n{}\n```", h["source"].as_str().unwrap_or(""), h["score"].as_f64().unwrap_or(0.0), h["content"].as_str().unwrap_or("")))
        .collect::<Vec<_>>()
        .join("\n\n"))
}

/// FILE 블록 → 원본과 비교한 unified diff
pub fn to_patch(reply: &str, originals: &BTreeMap<String, String>) -> (String, Vec<String>) {
    let mut out = Vec::new();
    let mut files = Vec::new();
    for c in file_re().captures_iter(reply) {
        let path = c[1].trim().trim_matches('`').to_string();
        let new = format!("{}\n", &c[2]);
        let old = originals.get(&path).cloned().unwrap_or_default();
        let (a, b) = if originals.contains_key(&path) { (format!("a/{path}"), format!("b/{path}")) } else { ("/dev/null".into(), format!("b/{path}")) };
        let diff = similar::TextDiff::from_lines(&old, &new).unified_diff().context_radius(3).header(&a, &b).to_string();
        if !diff.trim().is_empty() {
            out.push(diff);
            files.push(path);
        }
    }
    (out.join(""), files)
}

fn plan_line(reply: &str) -> String {
    let head = reply.split("<<<FILE").next().unwrap_or("").trim();
    take(head, 1500)
}

const EDIT_SYSTEM: &str = "You are a careful senior engineer editing a repository.
Reply with a one-line plan, then the COMPLETE new content of every file you change, each in this exact block format:
<<<FILE relative/path
...entire file content...
FILE>>>
Change only what the task needs. Keep the project's existing style and conventions. Do not change tests unless the task asks. No markdown code fences inside blocks.";

async fn code_task(s: &AppState, a: &Value, client: &str, progress: &Progress) -> Result<String, String> {
    let task = arg_str(a, "task");
    if task.is_empty() {
        return Err("task is required".into());
    }
    let mode = match a["mode"].as_str().unwrap_or("patch") {
        m @ ("patch" | "code" | "review" | "explain") => m.to_string(),
        other => return Err(format!("unknown mode '{other}'")),
    };
    let lang = a["answer_language"].as_str().filter(|l| !l.is_empty()).unwrap_or("en").to_string();
    let given: BTreeMap<String, String> = a["file_contents"]
        .as_object()
        .map(|o| o.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect())
        .unwrap_or_default();
    let project = if arg_str(a, "project").is_empty() && !given.is_empty() { String::new() } else { project_of(s, a)? };
    let paths: Vec<String> = a["files"].as_array().map(|v| v.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();

    progress.send("searching the index");
    let (ix, p, t, want) = (s.index.clone(), project.clone(), task.clone(), paths.clone());
    let need_hits = given.is_empty() || !project.is_empty();
    let (hits, mut files, partial) = tokio::task::spawn_blocking(move || {
        let hits = if need_hits && !p.is_empty() { ix.search(&p, &t, 6) } else { vec![] };
        let mut files: BTreeMap<String, String> = BTreeMap::new();
        let mut partial: Vec<String> = Vec::new();
        if let Some(h) = (!p.is_empty()).then(|| ix.get_existing(&p)).flatten() {
            let h = h.lock().unwrap();
            let mut pick = want.clone();
            if pick.is_empty() {
                // 편집할 파일을 정하지 않았으면 상위 검색 결과 3개 파일
                for hit in &hits {
                    let src = hit["source"].as_str().unwrap_or("").to_string();
                    if !src.is_empty() && !pick.contains(&src) && pick.len() < 3 {
                        pick.push(src);
                    }
                }
            }
            for path in pick {
                if let Some((text, full)) = h.file_text(&path) {
                    if !full {
                        partial.push(path.clone());
                    }
                    files.insert(path, text);
                }
            }
        }
        (hits, files, partial)
    })
    .await
    .map_err(|e| e.to_string())?;
    for (k, v) in &given {
        files.insert(k.clone(), v.clone());
    }
    for p in &paths {
        if !files.contains_key(p) {
            return Err(format!("file not found in the index: {p} (send it in file_contents)"));
        }
    }

    // 프롬프트: 관련 코드(읽기 전용) + 편집할 파일 + 작업
    let mut budget = PROMPT_CHARS as i64;
    let mut parts: Vec<String> = Vec::new();
    if !project.is_empty() {
        if let Some(r) = s.projects.get(&project) {
            parts.push(format!("Project: {project} · {} · {}", r.get("language").and_then(|v| v.as_str()).unwrap_or(""), r.get("stack").and_then(|v| v.as_str()).unwrap_or("")));
        }
        if let Some(arch) = crate::arch::get(&s.cfg.state_dir, &project) {
            let a = take(&arch, 4000);
            budget -= a.chars().count() as i64;
            parts.push(format!("Architecture and conventions:\n{a}"));
        }
    }
    let mut file_part = Vec::new();
    for (path, text) in &files {
        let t = take(text, FILE_CHARS);
        budget -= t.chars().count() as i64 + 20;
        file_part.push(format!("### {path}\n{t}"));
    }
    let mut ctx = Vec::new();
    for h in &hits {
        let src = h["source"].as_str().unwrap_or("");
        if files.contains_key(src) {
            continue;
        }
        let c = h["content"].as_str().unwrap_or("");
        let n = c.chars().count() as i64 + 40;
        if budget - n < 0 {
            break;
        }
        budget -= n;
        ctx.push(format!("--- {src} ---\n{c}"));
    }
    if !ctx.is_empty() {
        parts.push(format!("Related code from the index (read-only context):\n\n{}", ctx.join("\n\n")));
    }
    let editable = matches!(mode.as_str(), "patch" | "code");
    if !file_part.is_empty() {
        parts.push(format!("{}:\n\n{}", if editable { "Repository files" } else { "Files" }, file_part.join("\n\n")));
    }
    parts.push(format!("Task: {task}"));
    let system = if editable {
        format!("{EDIT_SYSTEM}\nWrite the plan line in {lang}.")
    } else if mode == "review" {
        format!("You are a senior engineer reviewing code. Point out bugs, risks and concrete fixes with file paths and line references. Answer in {lang}. Do not invent code that is not shown.")
    } else {
        format!("You are a senior engineer explaining code to a colleague. Be concrete, cite file paths and identifiers. Answer in {lang}. Do not invent code that is not shown.")
    };
    let messages = vec![json!({"role": "system", "content": system}), json!({"role": "user", "content": parts.join("\n\n")})];

    // 생성 (낮은 우선순위: IDE 대화가 먼저)
    let (tx, mut rx) = mpsc::unbounded_channel::<Ev>();
    let sink = Sink::new(tx);
    let req = GenReq {
        messages,
        max_tokens: Some(8192),
        temperature: Some(0.2),
        think: Some(false),
        low_priority: true,
        ..Default::default()
    };
    let engine = s.engine.clone();
    let gen = tokio::spawn(async move { engine.generate(&req, &sink).await });
    let t0 = Instant::now();
    let mut tokens = 0usize;
    let mut last = Instant::now();
    while let Some(ev) = rx.recv().await {
        match ev {
            Ev::Token(_) => {
                tokens += 1;
                if last.elapsed() > Duration::from_secs(5) {
                    progress.send(&format!("generating · {tokens} chunks · {}s", t0.elapsed().as_secs()));
                    last = Instant::now();
                }
            }
            Ev::Line(v) => {
                if v["status"]["phase"] == "queue" {
                    progress.send("waiting for the local model (an IDE request is running)");
                } else if v["status"]["phase"] == "prompt" {
                    progress.send("reading the prompt");
                }
            }
        }
    }
    let res = gen.await.map_err(|e| e.to_string())??;
    let reply = res["text"].as_str().unwrap_or("").to_string();
    let secs = t0.elapsed().as_secs_f64();

    let mut out = match mode.as_str() {
        "patch" => {
            let (diff, changed) = to_patch(&reply, &files);
            if diff.is_empty() {
                format!("The model proposed no file changes.\n\n{}", take(&reply, 6000))
            } else {
                format!("{}\n\nChanged: {}\n\n```diff\n{diff}```", plan_line(&reply), changed.join(", "))
            }
        }
        _ => reply.clone(),
    };
    if editable && !partial.is_empty() {
        out += &format!(
            "\n\nNote: the server has only indexed chunks (not the original text) of {} — re-index the project from the IDE, or pass file_contents, before applying.",
            partial.join(", ")
        );
    }
    let log = format!(
        "MCP code_task ({client}) · mode {mode} · {:.0}s · {} tok\nTASK: {}\nFILES: {}\n\n{}",
        secs,
        res["completion_tokens"].as_i64().unwrap_or(0),
        take(&task, 2000),
        files.keys().cloned().collect::<Vec<_>>().join(", "),
        take(&out, 20000)
    );
    let _ = crate::worklog::agentlog(&s.cfg.state_dir, if project.is_empty() { "mcp" } else { &project }, &format!("MCP · {client}"), &log);
    Ok(out)
}

fn task_state(status: &str) -> &str {
    match status {
        "pending" => "queued",
        "offered" | "running" | "cancel_requested" => "running",
        "completed" => "done",
        other => other,
    }
}

fn describe_task(t: &Value) -> String {
    let mut s = format!(
        "task {} · {} ({})\n{}",
        t["id"].as_str().unwrap_or(""),
        task_state(t["status"].as_str().unwrap_or("")),
        t["status"].as_str().unwrap_or(""),
        t["detail"].as_str().unwrap_or("")
    );
    let r = &t["report"];
    if r.is_object() {
        s += &format!("\n\nSummary: {}\nOutcome: {} · verification: {}", r["summary"].as_str().unwrap_or(""), r["outcome"].as_str().unwrap_or(""), r["verification_status"].as_str().unwrap_or("-"));
        if let Some(files) = r["changed_files"].as_array() {
            for f in files {
                s += &format!("\n- {} {} (+{} -{})", f["action"].as_str().unwrap_or(""), f["path"].as_str().unwrap_or(""), f["added"], f["removed"]);
            }
        }
        if let Some(tests) = r["test_results"].as_array() {
            for t in tests {
                s += &format!("\n- {} `{}`: {}", t["kind"].as_str().unwrap_or("check"), t["command"].as_str().unwrap_or(""), if t["passed"] == true { "passed" } else { "FAILED" });
            }
        }
    }
    s
}

async fn ide_task(s: &AppState, a: &Value, client: &str, progress: &Progress) -> Result<String, String> {
    let project = arg_str(a, "project");
    let task = arg_str(a, "task");
    if project.is_empty() || task.is_empty() {
        return Err("project and task are required".into());
    }
    let mode = a["mode"].as_str().filter(|m| ["implementation", "harness", "change"].contains(m)).unwrap_or("implementation");
    let Some((agent, label)) = s.tasks.online_agent_for(&project) else {
        return Err(format!("No IDE with project '{project}' is online. Open the project in VS Code or IntelliJ with the Yang Coding plugin, or use code_task to get a patch without an open IDE."));
    };
    let t = s.tasks.submit_mcp(&agent, &task, mode, client).map_err(|e| e.1)?;
    let id = t["id"].as_str().unwrap_or("").to_string();
    let _ = crate::worklog::agentlog(&s.cfg.state_dir, &crate::util::slugify(&project), &format!("MCP · {client}"), &format!("MCP ide_task → {label} · task {id}\n{}", take(&task, 4000)));
    let wait = a["wait_seconds"].as_u64().unwrap_or(0).min(1800);
    let t0 = Instant::now();
    let mut last_status = String::new();
    let mut cur = t;
    while t0.elapsed().as_secs() < wait {
        tokio::time::sleep(Duration::from_secs(2)).await;
        cur = s.tasks.get(&id).map_err(|e| e.1)?;
        let st = cur["status"].as_str().unwrap_or("").to_string();
        if st != last_status {
            progress.send(&format!("{} · {}", task_state(&st), cur["detail"].as_str().unwrap_or("")));
            last_status = st.clone();
        }
        if ["completed", "failed", "rejected", "cancelled", "disconnected"].contains(&st.as_str()) {
            break;
        }
    }
    Ok(format!("Sent to {label}.\n{}", describe_task(&cur)))
}

/// 그림을 받아 3D 작업을 시작한다. local: 이 맥에서 온 요청 (파일 경로는 이때만 읽는다)
async fn model3d_create(s: &AppState, a: &Value, client: &str, local: bool) -> Result<String, String> {
    let mut req: crate::studio::JobReq = serde_json::from_value(a.clone()).map_err(|e| format!("bad arguments: {e}"))?;
    let (path, b64) = (arg_str(a, "image_path"), arg_str(a, "image_base64"));
    req.prompt = arg_str(a, "description");
    req.source = format!("mcp:{client}");
    req.from_job.clear();
    copy_allowed(&req.copy_from, local)?;
    let images = [!path.is_empty(), !b64.is_empty(), !req.image_id.is_empty()].iter().filter(|x| **x).count();
    if images > 1 || (images == 0 && req.prompt.is_empty()) {
        return Err("give one of image_path, image_id, image_base64 (with an optional description of changes), or a description alone".into());
    }
    if images == 1 && req.image_id.is_empty() {
        if req.name.is_empty() {
            req.name = std::path::Path::new(&path).file_stem().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        }
        req.image_id = save_picture(s, &path, &b64, local).await?;
    }
    started(s.studio.submit(req))
}

/// image_path(이 맥에서만) 나 image_base64 로 받은 그림을 올려 두고 그 id 를 돌려준다
async fn save_picture(s: &AppState, path: &str, b64: &str, local: bool) -> Result<String, String> {
    {
        let data = if !path.is_empty() {
            if !local {
                return Err("image_path only works on the server Mac. From another computer, upload the file first: curl --data-binary @image.png <this server>/api/model3d/images (same Authorization header as /mcp), then pass image_id.".into());
            }
            let meta = tokio::fs::metadata(&path).await.map_err(|e| format!("{path}: {e}"))?;
            if !meta.is_file() || meta.len() > 25 * 1024 * 1024 {
                return Err("image_path must be a file of at most 25 MB".into());
            }
            tokio::fs::read(&path).await.map_err(|e| format!("{path}: {e}"))?
        } else {
            use base64::Engine as _;
            let raw = b64.split_once("base64,").map(|x| x.1).unwrap_or(&b64);
            base64::engine::general_purpose::STANDARD.decode(raw.trim()).map_err(|e| format!("image_base64: {e}"))?
        };
        let st = s.studio.clone();
        tokio::task::spawn_blocking(move || st.save_image(&data)).await.map_err(|e| e.to_string())?
    }
}

/// 엔진 상태를 짧게
fn engine_summary(v: &Value) -> String {
    let st = json!({
        "mode": v["mode"], "switching": v["switching"],
        "qwen4": {"running": v["engine"]["running"], "model": v["engine"]["model"]},
        "studio_3d": {"running": v["studio"]["running"], "busy": v["studio"]["busy"]},
        "video_2d": v["anim2d"],
        "queue": v["queue"],
        "swap": v["swap"],
    });
    serde_json::to_string_pretty(&st).unwrap_or_default()
}

async fn anim2d_create(s: &AppState, a: &Value, client: &str, local: bool) -> Result<String, String> {
    let mut req: crate::anim2d::AnimReq = serde_json::from_value(a.clone()).map_err(|e| format!("bad arguments: {e}"))?;
    let (path, b64) = (arg_str(a, "image_path"), arg_str(a, "image_base64"));
    req.prompt = arg_str(a, "description");
    req.looped = a["loop"].as_bool();
    req.source = format!("mcp:{client}");
    let pics = [!path.is_empty(), !b64.is_empty(), !req.image_id.is_empty()].iter().filter(|x| **x).count();
    if pics > 1 {
        return Err("give at most one of image_path, image_id, image_base64".into());
    }
    if pics == 1 && req.image_id.is_empty() {
        if req.name.is_empty() {
            req.name = std::path::Path::new(&path).file_stem().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        }
        req.image_id = save_picture(s, &path, &b64, local).await?;
    }
    let j = s.anim.submit(req)?;
    let wait = match j["queue"].as_u64() {
        Some(n) if j["status"] == "queued" && n > 1 => format!(" It is number {n} in the queue ({} job(s) before it) and starts by itself when they finish.", n - 1),
        Some(_) if j["status"] == "queued" => " It is first in line and starts as soon as the engine is free.".to_string(),
        _ => String::new(),
    };
    if j["kind"] == "illust" {
        let st = &j["settings"];
        return Ok(format!("Started illustration {} ({} take(s), {}x{}, {} quality).{wait}\nPoll anim2d_status with this job_id. The user also sees it on the web page ('2D 애니메이션' -> 일러스트).", j["id"].as_str().unwrap_or(""), st["count"], st["width"], st["height"], st["quality"].as_str().unwrap_or("")));
    }
    Ok(format!("Started 2D {} {} ({} frames, {}x{}).{wait}\nPoll anim2d_status with this job_id. The user also sees it on the web page ('2D 애니메이션').", j["kind"].as_str().unwrap_or(""), j["id"].as_str().unwrap_or(""), j["settings"]["frames"], j["settings"]["width"], j["settings"]["height"]))
}

async fn anim2d_status(s: &AppState, a: &Value, progress: &Progress) -> Result<Value, String> {
    let get = |id: &str| s.anim.job(id).ok_or_else(|| "no such 2D animation".to_string());
    let mut j = get(&arg_str(a, "job_id"))?;
    let id = j["id"].as_str().unwrap_or("").to_string();
    let wait = a["wait_seconds"].as_u64().unwrap_or(0).min(1800);
    let (t0, mut last) = (Instant::now(), String::new());
    while matches!(j["status"].as_str(), Some("queued" | "preparing" | "running")) && t0.elapsed().as_secs() < wait {
        let line = j["message"].as_str().unwrap_or("").to_string();
        if line != last {
            progress.send(&line);
            last = line;
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
        j = get(&id)?;
    }
    let mut content = vec![json!({"type": "text", "text": serde_json::to_string_pretty(&j).unwrap_or_default()})];
    if let Some(png) = s.anim.sheet_bytes(&id) {
        use base64::Engine as _;
        content.push(json!({"type": "image", "mimeType": "image/png", "data": base64::engine::general_purpose::STANDARD.encode(png)}));
    }
    Ok(json!({"content": content, "isError": j["status"] == "error"}))
}

/// 파일 경로는 이 맥에서 온 요청만 쓴다
fn copy_allowed(from: &str, local: bool) -> Result<(), String> {
    if from.starts_with('/') && !local {
        return Err("a file path in copy_from only works on the server Mac. From another computer, use a job_id, or ask the user to upload the asset on the web page ('3D 만들기' -> 리깅·동작 복사).".into());
    }
    Ok(())
}

fn started(r: Result<Value, String>) -> Result<String, String> {
    let j = r?;
    let wait = match j["queue"].as_u64() {
        Some(n) if j["status"] == "queued" && n > 1 => format!(" It is number {n} in the queue ({} job(s) before it) and starts by itself when they finish.", n - 1),
        Some(_) if j["status"] == "queued" => " It is first in line and starts as soon as the engine is free.".to_string(),
        _ => String::new(),
    };
    Ok(format!("Started 3D job {} (steps: {}).{wait}\nPoll model3d_status with this job_id. The user sees the progress in the IDE chat and on the web page.", j["id"].as_str().unwrap_or(""), j["steps"]))
}

async fn model3d_continue(s: &AppState, a: &Value, client: &str, local: bool) -> Result<String, String> {
    let req = crate::studio::JobReq {
        from_job: arg_str(a, "job_id"),
        detail: arg_str(a, "detail"),
        faces: a["faces"].as_u64().map(|n| n.min(u32::MAX as u64) as u32),
        texture_size: a["texture_size"].as_u64().map(|n| n as u32),
        up_to: arg_str(a, "up_to"),
        motion: arg_str(a, "move"),
        bone_names: arg_str(a, "bone_names"),
        rig_detail: arg_str(a, "rig_detail"),
        copy_from: arg_str(a, "copy_from"),
        copy_mode: arg_str(a, "copy_mode"),
        target: arg_str(a, "target"),
        moves: crate::studio::one_or_many(a["moves"].clone()).unwrap_or_default(),
        in_place: a["in_place"].as_bool(),
        speed: a["speed"].as_f64(),
        arms_away: a["arms_away"].as_f64(),
        source: format!("mcp:{client}"),
        ..Default::default()
    };
    if req.from_job.is_empty() {
        return Err("job_id is required (see model3d_list)".into());
    }
    copy_allowed(&req.copy_from, local)?;
    let rigged = req.copy_from.is_empty() && s.studio.job(&req.from_job).is_some_and(|j| j["files"]["rigged"].is_string());
    if rigged && !req.rig_detail.is_empty() && req.up_to.is_empty() && req.motion.is_empty() && req.moves.is_empty() && req.bone_names.is_empty() && req.detail.is_empty() && req.target.is_empty() && req.faces.is_none() && req.texture_size.is_none() {
        let j = s.studio.set_bones(&req.from_job, &req.rig_detail).await?;
        return Ok(format!("Done, no new job needed. The files of this job now have the chosen bones:\n{}", serde_json::to_string_pretty(&j).unwrap_or_default()));
    }
    started(s.studio.submit(req))
}

async fn model3d_status(s: &AppState, a: &Value, progress: &Progress) -> Result<Value, String> {
    let get = |id: &str| s.studio.job(id).ok_or_else(|| "no such 3D job (only the last 100 are kept; files stay in image-to-3dlab/output)".to_string());
    let mut j = get(&arg_str(a, "job_id"))?;
    let id = j["id"].as_str().unwrap_or("").to_string();
    let wait = a["wait_seconds"].as_u64().unwrap_or(0).min(1800);
    let (t0, mut last) = (Instant::now(), String::new());
    while matches!(j["status"].as_str(), Some("queued" | "preparing" | "running")) && t0.elapsed().as_secs() < wait {
        let line = format!("{} · {}", j["current"].as_str().unwrap_or("preparing"), j["message"].as_str().unwrap_or(""));
        if line != last {
            progress.send(&line);
            last = line;
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
        j = get(&id)?;
    }
    let mut content = vec![json!({"type": "text", "text": serde_json::to_string_pretty(&j).unwrap_or_default()})];
    if let Some(png) = s.studio.preview_bytes(&id) {
        use base64::Engine as _;
        content.push(json!({"type": "image", "mimeType": "image/png", "data": base64::engine::general_purpose::STANDARD.encode(png)}));
    }
    Ok(json!({"content": content, "isError": j["status"] == "error"}))
}

async fn call_tool(s: &AppState, name: &str, a: &Value, client: &str, progress: &Progress, local: bool) -> Value {
    if name == "model3d_status" {
        return model3d_status(s, a, progress).await.unwrap_or_else(|e| text_result(e, true));
    }
    if name == "anim2d_status" {
        return anim2d_status(s, a, progress).await.unwrap_or_else(|e| text_result(e, true));
    }
    let r: Result<String, String> = match name {
        "list_projects" => Ok(serde_json::to_string_pretty(&list_projects(s)).unwrap_or_default()),
        "index_status" => project_of(s, a).map(|p| {
            let st = s.index.status(&p);
            serde_json::to_string_pretty(&st).unwrap_or_default()
        }),
        "search_code" => search_code(s, a).await,
        "code_task" => code_task(s, a, client, progress).await,
        "ide_task" => ide_task(s, a, client, progress).await,
        "get_task" => s.tasks.get(&arg_str(a, "task_id")).map(|t| describe_task(&t)).map_err(|e| e.1),
        "model3d_create" => model3d_create(s, a, client, local).await,
        "model3d_continue" => model3d_continue(s, a, client, local).await,
        "model3d_moves" => Ok(serde_json::to_string_pretty(&s.studio.move_list()).unwrap_or_default()),
        "model3d_list" => Ok(serde_json::to_string_pretty(&s.studio.jobs_public().into_iter().take(20).collect::<Vec<_>>()).unwrap_or_default()),
        "model3d_cancel" => s.studio.cancel(&arg_str(a, "job_id")).await.map(|_| "Cancelling. Files finished so far are kept.".to_string()),
        "anim2d_create" => anim2d_create(s, a, client, local).await,
        "image2d_create" => {
            let mut a = a.clone();
            a["kind"] = json!("illust");
            anim2d_create(s, &a, client, local).await
        }
        "engine_status" => Ok(engine_summary(&crate::studio::mode_status(s).await)),
        "engine_switch" => match arg_str(a, "mode").as_str() {
            m @ ("3d" | "2d" | "off") => {
                let to = serde_json::from_value(json!(m)).map_err(|e| e.to_string());
                match to {
                    Ok(to) => match s.studio.switch(to, a["force"].as_bool().unwrap_or(false)).await {
                        Ok(()) => Ok(engine_summary(&crate::studio::mode_status(s).await)),
                        Err(e) => Err(e),
                    },
                    Err(e) => Err(e),
                }
            }
            "coding" => Err("turning Qwen4 on is left to the user: the admin page ('Qwen4 켜기') or /model start in the IDE".into()),
            _ => Err("mode must be 3d, 2d or off".into()),
        },
        "anim2d_list" => Ok(serde_json::to_string_pretty(&s.anim.list().into_iter().take(20).collect::<Vec<_>>()).unwrap_or_default()),
        "anim2d_cancel" => s.anim.cancel(&arg_str(a, "job_id")).map(|_| "Cancelling.".to_string()),
        "anim2d_sheet" => match serde_json::from_value::<crate::anim2d::SheetReq>(a.clone()) {
            Ok(r) => s.anim.resheet(&arg_str(a, "job_id"), r).await.map(|j| serde_json::to_string_pretty(&j).unwrap_or_default()),
            Err(e) => Err(format!("bad arguments: {e}")),
        },
        other => Err(format!("unknown tool '{other}'")),
    };
    match r {
        Ok(t) => text_result(t, false),
        Err(e) => text_result(e, true),
    }
}

fn ok(id: &Value, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
}

fn rpc_err(id: &Value, code: i64, msg: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": msg}})
}

/// JSON-RPC 한 건. 알림(id 없음)은 None.
pub async fn handle(s: &AppState, msg: &Value, client: &str, progress: &Progress, local: bool) -> Option<Value> {
    let id = msg.get("id").cloned();
    let method = msg["method"].as_str().unwrap_or("");
    let Some(id) = id else { return None };
    let params = &msg["params"];
    Some(match method {
        "initialize" => {
            let asked = params["protocolVersion"].as_str().unwrap_or("");
            let v = if PROTOCOLS.contains(&asked) { asked } else { PROTOCOLS[0] };
            ok(&id, json!({
                "protocolVersion": v,
                "capabilities": {"tools": {"listChanged": true}},
                "serverInfo": {"name": "yang-coding", "title": "Yang Coding (local Qwen coding model)", "version": env!("CARGO_PKG_VERSION")},
                "instructions": "Local coding sub-agent on the user's Mac. Use search_code to find code, code_task to get a patch from the local model (you apply it), ide_task to let the IDE agent edit and verify files. model3d_create turns a picture from the chat (or a description) into a textured, rigged 3D model (the coding model is off while it runs); model3d_list shows every 3D job including the user's own, and model3d_continue adds rigging or an animation to one of them, or copies the rig and animations of an existing FBX/GLB asset onto it (copy_from). anim2d_create makes game cutscene videos and 2D sprite-sheet animations, image2d_create draws high-quality 2D game art (anime, manga, webtoon: characters, backgrounds, story scenes, cards, icons) (only one of Qwen4 / 3D / 2D runs at a time; engine_status shows which). 3D and 2D jobs can be submitted back to back: they wait in one queue and run in order. Write tasks in English."
            }))
        }
        "ping" => ok(&id, json!({})),
        "tools/list" => ok(&id, json!({"tools": tools()})),
        "tools/call" => {
            let name = params["name"].as_str().unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            ok(&id, call_tool(s, name, &args, client, progress, local).await)
        }
        "resources/list" => ok(&id, json!({"resources": []})),
        "prompts/list" => ok(&id, json!({"prompts": []})),
        _ => rpc_err(&id, -32601, &format!("method not found: {method}")),
    })
}

/// 지금 도구 목록의 지문. 연결할 때 세션 id 로 주고, 다른 지문(또는 없는)으로 부르면 목록이 옛것이다
fn tools_version() -> &'static str {
    static V: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    V.get_or_init(|| {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        tools().to_string().hash(&mut h);
        format!("yang-{:016x}", h.finish())
    })
}

/// 옛 도구 목록을 가진 에이전트에게 결과 끝에 붙이는 안내 (다시 연결하기 전에도 새 기능을 쓰게)
const UPDATE_NOTE: &str = "[yang server was updated after you connected, so your tool list is older than the server. Ask the user to reconnect the 'yang' MCP server (/mcp -> reconnect) to see the new tools image2d_create and model3d_moves and the new parameter descriptions. You can already use the following now: (0) 2D game art from a description (Qwen-Image-2512): anim2d_create with kind=illust, description, use = free | character | portrait | card | background | scene | item, style = anime | anime_film | manga | webtoon | painterly | pixel | none, quality = draft | high | best, shape = square | wide | tall | landscape | portrait, count = 1-4. (1) Jobs are no longer refused while another runs: model3d_create, model3d_continue and anim2d_create put them in one shared queue (status queued, queue = place in line) and they run in the order they came in, so submit several back to back instead of waiting. (2) model3d_create and model3d_continue accept these extra arguments: target = mobile | pc | hero | toon (game budget used when faces/texture_size/detail are not given: mobile = character 10k / prop 4k triangles, 1024 texture; pc = 25k / 12k, 2048; hero = 50k calmer surface, 4096; toon = for toon/cel shading: calmer surface for clean light bands, character 40k / prop 20k, 4096 texture to keep painted detail); moves = a list of moves or a set (basic, combat, npc, all), mixed freely, for several animations in ONE GLB as separately named clips; in_place = true to play every move on the spot (game controllers); speed = 0.5-2.0; arms_away = 0-25 degrees. Moves: idle, idle_restless, walk, walk_woman, run, sprint, jump, fight_stance, punch, punch_b, one_two, punch_combo, kick, hit_react, death, death_2, roll, sneak, crouch_sneak, strafe_left, strafe_right, zombie_walk, wave, sit, cheer, dance, robot_dance. (3) model3d_continue with move/moves also works on a job whose raw and finished files were deleted, as long as its rigged file remains.]";

/// 이 부름이 옛 도구 목록에서 왔으면, 3D · 2D · 엔진 도구의 결과에 안내를 붙인다
fn note_if_old(h: &HeaderMap, msg: &Value, r: &mut Value) {
    let name = msg["params"]["name"].as_str().unwrap_or("");
    let old = h.get("mcp-session-id").and_then(|v| v.to_str().ok()) != Some(tools_version());
    if msg["method"] == "tools/call" && old && ["model3d_", "anim2d_", "image2d_", "engine_"].iter().any(|p| name.starts_with(p)) {
        if let Some(c) = r["result"]["content"].as_array_mut() {
            c.push(json!({"type": "text", "text": UPDATE_NOTE}));
        }
    }
}

fn client_name(h: &HeaderMap) -> String {
    let ua = h.get("user-agent").and_then(|v| v.to_str().ok()).unwrap_or("");
    let n = ua.split(['/', ' ']).next().unwrap_or("").trim();
    if n.is_empty() { "mcp client".into() } else { take(n, 40) }
}

async fn http(State(s): State<AppState>, h: HeaderMap, b: axum::body::Bytes) -> Response {
    let Ok(msg) = serde_json::from_slice::<Value>(&b) else {
        return (StatusCode::BAD_REQUEST, Json(rpc_err(&Value::Null, -32700, "parse error"))).into_response();
    };
    let client = client_name(&h);
    let local = !crate::auth::is_remote(&h);
    let wants_sse = h.get("accept").and_then(|v| v.to_str().ok()).is_some_and(|a| a.contains("text/event-stream"));
    // 여러 건 (2025-03-26 배치)
    if let Some(batch) = msg.as_array() {
        let mut out = Vec::new();
        for m in batch {
            if let Some(r) = handle(&s, m, &client, &Progress::none(), local).await {
                out.push(r);
            }
        }
        return if out.is_empty() { StatusCode::ACCEPTED.into_response() } else { Json(Value::Array(out)).into_response() };
    }
    let token = msg["params"]["_meta"]["progressToken"].clone();
    if msg["method"] == "tools/call" && wants_sse && !token.is_null() {
        let (tx, rx) = mpsc::unbounded_channel::<Value>();
        let progress = Progress { tx: Some(tx.clone()), token, n: Default::default() };
        tokio::spawn(async move {
            if let Some(mut r) = handle(&s, &msg, &client, &progress, local).await {
                note_if_old(&h, &msg, &mut r);
                let _ = tx.send(r);
            }
        });
        let stream = tokio_stream::wrappers::UnboundedReceiverStream::new(rx)
            .map(|v| Ok::<_, Infallible>(Event::default().event("message").data(v.to_string())));
        return Sse::new(stream).keep_alive(axum::response::sse::KeepAlive::new().interval(Duration::from_secs(15))).into_response();
    }
    match handle(&s, &msg, &client, &Progress::none(), local).await {
        // 연결할 때 지금 도구 목록의 지문을 세션 id 로 준다 (서버는 세션을 따로 기억하지 않는다)
        Some(r) if msg["method"] == "initialize" => ([("mcp-session-id", tools_version())], Json(r)).into_response(),
        Some(mut r) => {
            note_if_old(&h, &msg, &mut r);
            Json(r).into_response()
        }
        None => StatusCode::ACCEPTED.into_response(),
    }
}

/// 알림 흐름(GET). 옛 목록을 가진 클라이언트(서버가 다시 켜진 뒤 다시 붙은 것)에게는 도구 목록이 바뀌었다고 바로 알린다
async fn events(h: HeaderMap) -> Response {
    let old = h.get("mcp-session-id").and_then(|v| v.to_str().ok()) != Some(tools_version());
    let first: Vec<Result<Event, Infallible>> = if old {
        vec![Ok(Event::default().event("message").data(json!({"jsonrpc": "2.0", "method": "notifications/tools/list_changed"}).to_string()))]
    } else {
        Vec::new()
    };
    let stream = tokio_stream::iter(first).chain(tokio_stream::pending());
    Sse::new(stream).keep_alive(axum::response::sse::KeepAlive::new().interval(Duration::from_secs(15))).into_response()
}

use tokio_stream::StreamExt as _;

pub fn router() -> Router<AppState> {
    Router::new().route(
        "/mcp",
        post(http)
            .get(events)
            .delete(|| async { StatusCode::OK }),
    )
}

/// stdio: 한 줄 JSON-RPC 를 로컬 서버의 /mcp 로 넘기고, 받은 메시지(SSE 포함)를 한 줄씩 쓴다
pub async fn stdio(cfg: Config) {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let url = format!("http://127.0.0.1:{}/mcp", cfg.api_port);
    let client = reqwest::Client::new();
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let out = std::sync::Arc::new(tokio::sync::Mutex::new(tokio::io::stdout()));
    let mut tasks = tokio::task::JoinSet::new();
    while let Ok(Some(line)) = lines.next_line().await {
        if line.trim().is_empty() {
            continue;
        }
        let (client, url, out) = (client.clone(), url.clone(), out.clone());
        // 요청마다 따로 (긴 code_task 중에도 ping 등에 답한다)
        tasks.spawn(async move {
            let id = serde_json::from_str::<Value>(&line).ok().and_then(|v| v.get("id").cloned());
            let write = |v: String| {
                let out = out.clone();
                async move {
                    let mut o = out.lock().await;
                    let _ = o.write_all(format!("{v}\n").as_bytes()).await;
                    let _ = o.flush().await;
                }
            };
            let resp = client
                .post(&url)
                .header("content-type", "application/json")
                .header("accept", "application/json, text/event-stream")
                .header("user-agent", "stdio")
                .body(line)
                .send()
                .await;
            let resp = match resp {
                Ok(r) => r,
                Err(e) => {
                    if let Some(id) = id {
                        write(rpc_err(&id, -32603, &format!("yang-server (:{}) is not running: {e}", cfg.api_port)).to_string()).await;
                    }
                    return;
                }
            };
            let sse = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).is_some_and(|c| c.starts_with("text/event-stream"));
            if !sse {
                let text = resp.text().await.unwrap_or_default();
                if !text.trim().is_empty() {
                    write(text.trim().replace('\n', " ")).await;
                }
                return;
            }
            let mut buf = String::new();
            let mut stream = resp.bytes_stream();
            while let Some(Ok(chunk)) = stream.next().await {
                buf.push_str(&String::from_utf8_lossy(&chunk));
                while let Some(i) = buf.find("\n\n") {
                    let ev: String = buf.drain(..i + 2).collect();
                    let data: Vec<&str> = ev.lines().filter_map(|l| l.strip_prefix("data:")).map(|d| d.trim_start()).collect();
                    if !data.is_empty() {
                        write(data.join("")).await;
                    }
                }
            }
        });
    }
    while tasks.join_next().await.is_some() {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patch_from_file_blocks() {
        let mut orig = BTreeMap::new();
        orig.insert("src/a.py".to_string(), "def f():\n    return 1\n".to_string());
        let reply = "Plan: return 2.\n<<<FILE src/a.py\ndef f():\n    return 2\nFILE>>>\n<<<FILE src/new.py\nX = 1\nFILE>>>";
        let (diff, files) = to_patch(reply, &orig);
        assert_eq!(files, ["src/a.py", "src/new.py"]);
        assert!(diff.contains("--- a/src/a.py\n+++ b/src/a.py"));
        assert!(diff.contains("-    return 1\n+    return 2"));
        assert!(diff.contains("--- /dev/null\n+++ b/src/new.py"));
        assert_eq!(plan_line(reply), "Plan: return 2.");
        assert_eq!(task_state("offered"), "running");
    }
}
