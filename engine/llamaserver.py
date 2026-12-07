"""llama-server(llama.cpp) 백엔드: ollama_bridge.py 가 ENGINE_BACKEND=llamaserver 일 때 쓴다.

  왜: Qwen4-35B-A3B 는 본체(약 25GB) + n-gram 표(engram, 11.5GB)라 Ollama 처럼 통째로 GPU 메모리에 올리면
      36GB 맥에 안 들어간다. llama-server 는 표를 CPU 쪽 mmap(-ot per_layer_token_embd=CPU)으로 두어
      쓰는 줄만 SSD 에서 읽으므로 본체만 메모리에 상주한다. 모델 안에 MTP 층이 있어 예측 생성(draft-mtp)도 된다.

  브리지가 llama-server 를 자식 프로세스로 띄운다(127.0.0.1:ENGINE_LS_PORT) → launchd 가 엔진을 재시작하면 둘 다 새로 뜬다.
  /sleep 이면 프로세스를 내리고(메모리 반납) 다음 요청 때 다시 띄운다.

  환경 변수: ENGINE_MODEL_PATH(첫 분할 파일 *-00001-of-0000N.gguf 또는 단일 gguf) · ENGINE_MMPROJ(비우면 같은 폴더 mmproj-*.gguf)
            ENGINE_CTX · ENGINE_LS_PORT(18095) · ENGINE_LS_BIN · ENGINE_LS_MTP(on) · ENGINE_LS_ARGS(추가 인자)
            ENGINE_LS_MMPROJ_GPU(off 기본: 이미지 인코더를 CPU 에 둬 GPU 메모리 ~1GB 확보 · on)
            ENGINE_REASONING(생각할 때의 reasoning_effort: high 기본 · xhigh|high|low)
            ENGINE_ENGRAM(n-gram 표 정밀도: q8_0 기본 · bf16 · q5_1 · bundled[분할 파일에 든 IQ4_NL]) — 모델 폴더의 engram/ 에서 찾는다.
              표는 mmap 이라 정밀도를 올려도 상주 메모리는 거의 그대로(쓰는 줄만 읽음), 디스크만 더 쓴다.
"""
from __future__ import annotations

import atexit
import glob
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time
from typing import Any, Dict, Iterator, List, Optional, Tuple

import httpx

MODEL_PATH = os.environ.get("ENGINE_MODEL_PATH", "")
CTX = int(os.environ.get("ENGINE_CTX") or 65536)
LS_PORT = int(os.environ.get("ENGINE_LS_PORT") or 18095)
LS_URL = f"http://127.0.0.1:{LS_PORT}"
LS_BIN = os.environ.get("ENGINE_LS_BIN") or shutil.which("llama-server") or "/opt/homebrew/bin/llama-server"
MTP = (os.environ.get("ENGINE_LS_MTP") or "on").lower() in ("on", "1", "true")
EXTRA = shlex.split(os.environ.get("ENGINE_LS_ARGS") or "")
# 생각 켬일 때의 강도. Qwen4 템플릿은 xhigh·high·low 만 받는다 ('medium' 등은 500 오류,
# 'off' 를 enable_thinking=true 와 같이 보내면 '충돌' 오류) → 그 밖의 값은 high 로 바꾼다
REASONING = (os.environ.get("ENGINE_REASONING") or "high").strip().lower()
if REASONING not in ("xhigh", "high", "low"):
    print(f"[bridge] ENGINE_REASONING '{REASONING}' 는 쓸 수 없음 (xhigh|high|low) → high", flush=True)
    REASONING = "high"
KV_TYPE = os.environ.get("ENGINE_KV_TYPE") or "f16"
# 생각 끔 요청의 프롬프트 모양: official = 공식 템플릿 그대로(effort off) · cached = 앞부분을 high 로 고정하고 끝에 </think>
# (cached 는 생각 켬/끔을 오가도 캐시가 안 깨지지만 공식 형식과 첫 system 줄이 다르다)
TEMPLATE_MODE = (os.environ.get("ENGINE_TEMPLATE") or "official").lower()
LOG_PATH = os.environ.get("ENGINE_LS_LOG") or os.path.join(
    os.environ.get("AGENT_STATE_DIR") or os.path.join(os.path.dirname(__file__), "..", "backend", "data", "agent_state"),
    "llama-server.log")

MMPROJ_GPU = (os.environ.get("ENGINE_LS_MMPROJ_GPU") or "off").lower() in ("on", "1", "true")
MIN_CTX = 16384
# GPU 메모리 부족(Metal OOM) 흔적: 이 상태의 llama-server 는 떠 있어도 모든 요청이 실패한다 → 다시 띄워야 한다
OOM_MARKS = ("kIOGPUCommandBufferCallbackErrorOutOfMemory", "Insufficient Memory", "backend is in error state",
             "failed to allocate", "failed to compute graph")

_proc: Optional[subprocess.Popen] = None
_ctx = CTX           # 실제로 띄운 값 (메모리 부족이면 낮춰서 다시 띄운다)
_kv = KV_TYPE
_log_pos = 0         # 이번 프로세스 로그가 시작되는 위치
_plock = threading.Lock()
_info: Dict[str, Any] = {}


def mmproj_path() -> str:
    p = os.environ.get("ENGINE_MMPROJ") or ""
    if p and os.path.isfile(p):
        return p
    d = os.path.dirname(MODEL_PATH)
    for cand in (d, os.path.dirname(d)):  # UD-Q4_K_XL/… 이면 한 단계 위에 mmproj 가 있다
        found = sorted(glob.glob(os.path.join(cand, "mmproj-*F16*.gguf"))) or sorted(glob.glob(os.path.join(cand, "mmproj-*.gguf")))
        if found:
            return found[0]
    return ""


def engram_path() -> str:
    """--ple 로 넘길 n-gram 표 (없거나 bundled 면 '' → 분할 파일 2번의 표를 쓴다)"""
    want = (os.environ.get("ENGINE_ENGRAM") or "q8_0").lower()
    if want in ("bundled", "off", ""):
        return ""
    d = os.path.dirname(MODEL_PATH)
    for cand in (d, os.path.dirname(d)):
        found = glob.glob(os.path.join(cand, "engram", f"*engram-{want.upper()}.gguf_file"))
        if found:
            return found[0]
    return ""


def model_name() -> str:
    base = os.path.basename(MODEL_PATH)
    base = re.sub(r"-0000\d-of-0000\d", "", base).removesuffix(".gguf")
    return base


def _args() -> List[str]:
    a = [LS_BIN, "-m", MODEL_PATH, "--host", "127.0.0.1", "--port", str(LS_PORT),
         "-c", str(_ctx), "-np", "1",            # 한 번에 한 요청 (브리지도 잠금으로 하나씩) → KV·캐시를 한 슬롯에 몰아준다
         "-ngl", "999", "-fa", "on", "--jinja",
         "-ctk", _kv, "-ctv", _kv,
         "-b", "2048", "-ub", os.environ.get("ENGINE_LS_UBATCH") or "1024",  # 프롬프트 읽기 묶음 크기
         "--reasoning-format", "deepseek",      # 생각은 reasoning_content 로 따로 받는다
         "--cache-ram", os.environ.get("ENGINE_LS_CACHE_RAM") or "4096",  # 이전 대화 접두부를 RAM 에 보관 (MiB)
         "--no-webui", "--metrics"]
    if re.search(r"-0000\d-of-0000\d", MODEL_PATH) or "Qwen4" in MODEL_PATH:
        a += ["-ot", "per_layer_token_embd=CPU"]  # n-gram 표는 mmap(필요한 줄만 SSD 에서) → GPU 메모리에 안 올림
        ple = engram_path()
        if ple:
            a += ["--ple", ple]  # 더 정밀한 표 (분할 파일 2번의 IQ4_NL 표 대신)
    if MTP:
        a += ["--spec-type", "draft-mtp", "--spec-draft-n-max", os.environ.get("ENGINE_LS_DRAFT_MAX") or "2"]
    mm = mmproj_path()
    if mm:
        a += ["--mmproj", mm]
        if not MMPROJ_GPU:
            a += ["--no-mmproj-offload"]  # 이미지 인코더(F16 ~1GB)는 CPU 에서 → 본체·KV 몫의 GPU 메모리 확보
    return a + EXTRA


def running() -> bool:
    return _proc is not None and _proc.poll() is None


def _healthy() -> bool:
    try:
        return httpx.get(f"{LS_URL}/health", timeout=2).status_code == 200
    except Exception:  # noqa: BLE001
        return False


def _log_since_start() -> str:
    try:
        with open(LOG_PATH, "rb") as f:
            f.seek(_log_pos)
            return f.read().decode("utf-8", "replace")
    except OSError:
        return ""


def gpu_oom() -> bool:
    """이번 llama-server 가 GPU 메모리 부족으로 망가졌나 (로그로 판단)"""
    return any(m in _log_since_start() for m in OOM_MARKS)


def _step_down() -> bool:
    """메모리를 덜 쓰는 설정으로 한 단계 낮춘다: KV f16/bf16 → q8_0 → 컨텍스트 절반. 더 못 낮추면 False"""
    global _ctx, _kv
    if _kv in ("f16", "bf16", "f32"):
        _kv = "q8_0"
    elif _ctx > MIN_CTX:
        _ctx = max(MIN_CTX, _ctx // 2)
    else:
        return False
    _info.pop("n_ctx", None)
    print(f"[bridge] ⚠ GPU 메모리 부족 → ctx {_ctx} · KV {_kv} 로 낮춰 다시 띄움 "
          f"(설정값 ctx {CTX} · KV {KV_TYPE}; 다른 앱을 닫고 엔진을 재시작하면 원래대로)", flush=True)
    return True


def _kill_locked() -> None:
    global _proc
    if _proc is not None and _proc.poll() is None:
        try:
            os.killpg(_proc.pid, signal.SIGTERM)
            _proc.wait(timeout=20)
        except Exception:  # noqa: BLE001
            try:
                os.killpg(_proc.pid, signal.SIGKILL)
            except Exception:  # noqa: BLE001
                pass
    _proc = None


def _launch_locked(timeout: float) -> None:
    global _proc, _log_pos
    if not os.path.isfile(MODEL_PATH):
        raise RuntimeError(f"모델 파일이 없습니다: {MODEL_PATH}")
    os.makedirs(os.path.dirname(LOG_PATH), exist_ok=True)
    _log_pos = os.path.getsize(LOG_PATH) if os.path.isfile(LOG_PATH) else 0
    log = open(LOG_PATH, "ab")
    args = _args()
    print("[bridge] llama-server 시작: " + " ".join(shlex.quote(x) for x in args), flush=True)
    _proc = subprocess.Popen(args, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
    t0 = time.time()
    while time.time() - t0 < timeout:
        if not running():
            raise RuntimeError(f"llama-server 가 종료됨 (코드 {_proc.returncode}) — 로그: {LOG_PATH}")
        if _healthy():
            time.sleep(0.5)  # 첫 GPU 명령의 실패 기록이 로그에 남을 틈
            if gpu_oom():
                raise MemoryError("GPU 메모리 부족")
            print(f"[engine] 로드 완료: {model_name()} (llama-server, ctx {_ctx}, KV {_kv}, {time.time() - t0:.0f}s)", flush=True)
            verify()
            return
        time.sleep(1)
    raise RuntimeError("llama-server 준비 시간 초과")


def ensure(timeout: float = 600) -> None:
    """llama-server 가 떠 있고 모델이 올라와 있게 한다 (없으면 띄우고 준비될 때까지 기다림).
    GPU 메모리 부족으로 망가져 있으면 메모리를 덜 쓰는 설정으로 낮춰 다시 띄운다."""
    with _plock:
        if running() and _healthy() and not gpu_oom():
            return
        if running() and gpu_oom():
            _kill_locked()
            if not _step_down():
                raise RuntimeError("GPU 메모리 부족 — 최소 설정으로도 안 됩니다. 다른 앱(시뮬레이터·Docker 등)을 닫아 주세요")
        if running():  # 떠 있지만 아직 준비 중
            t0 = time.time()
            while time.time() - t0 < timeout and running() and not _healthy():
                time.sleep(1)
            if running() and _healthy() and not gpu_oom():
                return
            _kill_locked()
        while True:
            try:
                return _launch_locked(timeout)
            except MemoryError:
                _kill_locked()
                if not _step_down():
                    raise RuntimeError("GPU 메모리 부족 — 최소 설정으로도 안 됩니다. 다른 앱(시뮬레이터·Docker 등)을 닫아 주세요")


def verify() -> Dict[str, Any]:
    """띄운 뒤 점검(체크리스트 P0): ① 요청한 모델·컨텍스트로 실제로 떴나 ② 공식 채팅 템플릿이 있나
    ③ 추론 강도(REASONING)가 템플릿이 받는 값이고 프롬프트에 실제로 들어가나. 결과는 /health 의 model.verify 로 보인다."""
    global REASONING
    issues: List[str] = []
    out: Dict[str, Any] = {"requested_model": MODEL_PATH, "requested_ctx": CTX, "ctx": _ctx, "kv": _kv}
    try:
        props = httpx.get(f"{LS_URL}/props", timeout=10).json()
    except Exception as e:  # noqa: BLE001
        props = {}
        issues.append(f"/props 조회 실패: {e}")
    served = props.get("model_path") or ""
    real_ctx = int((props.get("default_generation_settings") or {}).get("n_ctx") or 0)
    caps = props.get("chat_template_caps") or {}
    levels = caps.get("reasoning_effort_levels") or []
    out.update({"served_model": served, "served_ctx": real_ctx, "build": props.get("build_info", ""),
                "chat_template": bool(props.get("chat_template")), "effort_levels": levels})
    if served and os.path.realpath(served) != os.path.realpath(MODEL_PATH):
        issues.append(f"실제 모델이 다름: {served}")
    if real_ctx and real_ctx != _ctx:
        issues.append(f"실제 컨텍스트 {real_ctx} ≠ 요청 {_ctx}")
    if _ctx != CTX or _kv != KV_TYPE:
        issues.append(f"GPU 메모리 부족으로 낮춰 띄움 (설정 ctx {CTX}·KV {KV_TYPE} → ctx {_ctx}·KV {_kv})")
    if not props.get("chat_template"):
        issues.append("공식 채팅 템플릿 없음")
    if levels and REASONING not in levels:
        issues.append(f"추론 강도 '{REASONING}' 는 이 템플릿이 받지 않음 ({'/'.join(levels)}) → high 로 대체")
        REASONING = "high" if "high" in levels else levels[-1]
    try:
        probe = _template([{"role": "user", "content": "ping"}])
        if f"Reasoning effort is set to {REASONING}" not in probe and "Reasoning effort" in probe:
            issues.append("추론 강도가 프롬프트에 들어가지 않음")
    except Exception as e:  # noqa: BLE001
        issues.append(f"템플릿 렌더링 실패: {e}")
    out.update({"reasoning_effort": REASONING, "issues": issues, "ok": not issues})
    _info["verify"] = out
    mark = "✓" if not issues else "⚠ " + " · ".join(issues)
    print(f"[bridge] 점검 {mark} (모델 {os.path.basename(served) or '?'} · ctx {real_ctx or '?'} · KV {_kv} · 추론 강도 {REASONING} · {out['build']})", flush=True)
    return out


def recover_if_oom() -> bool:
    """요청이 실패했을 때 부른다: GPU 메모리 부족 때문이면 프로세스를 내리고 설정을 낮춰 둔다 (다음 ensure 때 다시 뜸)"""
    with _plock:
        if not (running() and gpu_oom()):
            return False
        _kill_locked()
        _step_down()
        return True


def stop() -> None:
    with _plock:
        _kill_locked()


atexit.register(stop)
for _sig in (signal.SIGTERM, signal.SIGINT):
    signal.signal(_sig, lambda *_: (stop(), sys.exit(0)))


def model_info() -> Dict[str, Any]:
    if _info.get("n_ctx"):
        return _info
    v = _info.get("verify")
    if not os.path.isfile(MODEL_PATH):
        return {}
    parts = sorted(glob.glob(re.sub(r"-0000\d-of-(0000\d)", r"-*-of-\1", MODEL_PATH))) or [MODEL_PATH]
    size = sum(os.path.getsize(p) for p in parts)
    q = re.search(r"((?:UD-)?I?Q\d[\w]*?|BF16|F16)(?:-0000\d-of-0000\d)?\.gguf$", MODEL_PATH)
    _info.update({"model_path": MODEL_PATH, "model_name": model_name(), "n_ctx": _ctx, "n_params": 0, "size_bytes": size,
                  "backend": "llamaserver", "family": "qwen4" if "Qwen4" in MODEL_PATH else "",
                  "quantization": q.group(1) if q else "", "vision": bool(mmproj_path()),
                  "engram": os.path.basename(engram_path()) or "bundled (IQ4_NL)"})
    if v:
        _info["verify"] = v
    return _info


def _sampling(opts: Dict[str, Any]) -> Dict[str, Any]:
    b: Dict[str, Any] = {"max_tokens": opts.get("num_predict", 2048), "temperature": opts.get("temperature", 0.7),
                         "top_p": opts.get("top_p", 0.95), "top_k": opts.get("top_k", 20), "min_p": opts.get("min_p", 0.0),
                         "cache_prompt": True}
    if opts.get("presence_penalty") is not None:
        b["presence_penalty"] = opts["presence_penalty"]
    if opts.get("repeat_penalty") is not None:
        b["repeat_penalty"] = opts["repeat_penalty"]
    if opts.get("seed") is not None:
        b["seed"] = opts["seed"]
    if opts.get("stop"):
        b["stop"] = opts["stop"][:4]
    return b


def _template(messages: List[Dict[str, Any]], think: bool = True) -> str:
    """채팅 템플릿으로 프롬프트 문자열을 만든다. 생각 강도는 늘 REASONING 으로 고정한다.

    Qwen4 템플릿은 생각 켬/끔에 따라 맨 앞 system 줄("Reasoning effort is set to off|high")을 바꾼다 →
    단계마다 생각을 켰다 끄면 첫 토큰부터 달라져 캐시가 통째로 깨지고 대화 전체를 다시 읽는다
    (실측 1.3만 토큰 23초 · 6만 토큰이면 2분). 그래서 앞부분은 고정하고, 생각을 끌 때는 끝의 <think> 뒤에
    </think> 를 붙인다 (공식 '끔' 렌더링의 마지막 모양 <think></think> 과 같다)."""
    if TEMPLATE_MODE == "official":
        kw = {"enable_thinking": think, "reasoning_effort": REASONING if think else "off"}
    else:
        kw = {"enable_thinking": True, "reasoning_effort": REASONING}
    r = httpx.post(f"{LS_URL}/apply-template", timeout=60, json={"messages": messages, "chat_template_kwargs": kw})
    if r.status_code >= 400:
        raise RuntimeError(f"llama-server 템플릿 오류 {r.status_code}: {r.text[:300]}")
    return r.json()["prompt"]


def chat_stream(messages: List[Dict[str, Any]], opts: Dict[str, Any], think: bool,
                cancelled) -> Iterator[Tuple[str, str, Dict[str, Any]]]:
    """GPU 메모리 부족으로 실패하면 낮춘 설정으로 다시 띄워 한 번 더 시도한다 (아직 아무것도 내보내지 않았을 때만)"""
    sent = False
    try:
        for ev in _chat_stream_once(messages, opts, think, cancelled):
            sent = True
            yield ev
        return
    except Exception:  # noqa: BLE001
        if not recover_if_oom():
            raise
        if sent:
            raise RuntimeError("GPU 메모리 부족으로 엔진을 낮춘 설정으로 다시 띄웠습니다 — 다시 시도해 주세요")
    yield from _chat_stream_once(messages, opts, think, cancelled)


def _chat_stream_once(messages: List[Dict[str, Any]], opts: Dict[str, Any], think: bool,
                      cancelled) -> Iterator[Tuple[str, str, Dict[str, Any]]]:
    """/completion 스트림(직접 만든 프롬프트) → (종류 'think'|'text'|'done', 조각, 통계[Ollama 형식으로 맞춤])"""
    ensure()
    prompt = _template(messages, think)
    opened = prompt.rstrip().endswith("<think>")
    if opened and not think:
        prompt += "</think>"
    in_think = opened and think
    body = {"prompt": prompt, "stream": True, **_sampling(opts)}
    body["n_predict"] = body.pop("max_tokens")
    stats: Dict[str, Any] = {}
    finish = "stop"
    pend = ""  # 생각 중: '</think>' 가 조각 경계에 걸릴 수 있어 끝 몇 글자를 붙잡아 둔다
    with httpx.Client(timeout=httpx.Timeout(None, connect=10)) as c:
        with c.stream("POST", f"{LS_URL}/completion", json=body) as resp:
            if resp.status_code >= 400:
                raise RuntimeError(f"llama-server 오류 {resp.status_code}: {resp.read().decode('utf-8', 'replace')[:300]}")
            for line in resp.iter_lines():
                if cancelled():
                    return
                if not line.startswith("data:"):
                    continue
                ev = json.loads(line[5:].strip())
                if ev.get("error"):
                    raise RuntimeError(str(ev["error"]))
                piece = ev.get("content") or ""
                if piece:
                    if in_think:
                        pend += piece
                        k = pend.find("</think>")
                        if k >= 0:
                            if pend[:k]:
                                yield "think", pend[:k], {}
                            rest = pend[k + len("</think>"):].lstrip("\n")
                            in_think, pend = False, ""
                            if rest:
                                yield "text", rest, {}
                        elif len(pend) > 8:
                            yield "think", pend[:-8], {}
                            pend = pend[-8:]
                    else:
                        yield "text", piece, {}
                if ev.get("stop"):
                    if ev.get("model") and os.path.realpath(ev["model"]) != os.path.realpath(MODEL_PATH):
                        print(f"[bridge] ⚠ 요청한 모델과 다른 모델이 답함: {ev['model']}", flush=True)
                    t = ev.get("timings") or {}
                    stats = {"prompt_eval_count": t.get("prompt_n", 0), "prompt_eval_duration": t.get("prompt_ms", 0) * 1e6,
                             "eval_count": t.get("predicted_n", 0), "eval_duration": t.get("predicted_ms", 0) * 1e6,
                             "cached_tokens": t.get("cache_n", ev.get("tokens_cached", 0)),
                             "draft_n": t.get("draft_n", 0), "draft_accepted": t.get("draft_n_accepted", 0)}
                    finish = "length" if ev.get("stop_type") == "limit" else "stop"
                    break
    if in_think and pend:
        yield "think", pend, {}
    stats["done_reason"] = finish
    yield "done", "", stats


def vision(prompt: str, image_b64: str, max_tokens: int, temperature: float) -> Dict[str, Any]:
    try:
        return _vision_once(prompt, image_b64, max_tokens, temperature)
    except Exception:  # noqa: BLE001
        if not recover_if_oom():
            raise
    return _vision_once(prompt, image_b64, max_tokens, temperature)


def _vision_once(prompt: str, image_b64: str, max_tokens: int, temperature: float) -> Dict[str, Any]:
    ensure()
    mime = "image/png"
    if image_b64.startswith("/9j/"):
        mime = "image/jpeg"
    elif image_b64.startswith("UklGR"):
        mime = "image/webp"
    body = {"stream": False, "max_tokens": max_tokens, "temperature": temperature, "cache_prompt": True,
            "chat_template_kwargs": {"enable_thinking": False, "reasoning_effort": "off"},
            "messages": [{"role": "user", "content": [
                {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{image_b64}"}},
                {"type": "text", "text": prompt}]}]}
    r = httpx.post(f"{LS_URL}/v1/chat/completions", json=body, timeout=600)
    if r.status_code >= 400:
        raise RuntimeError(f"llama-server 이미지 분석 오류 {r.status_code}: {r.text[:300]}")
    d = r.json()
    t = d.get("timings") or {}
    ch = (d.get("choices") or [{}])[0]
    return {"text": (ch.get("message") or {}).get("content", ""), "finish_reason": ch.get("finish_reason", "stop"),
            "prompt_tokens": t.get("prompt_n", 0), "completion_tokens": t.get("predicted_n", 0),
            "prompt_seconds": t.get("prompt_ms", 0) / 1000, "tokens_per_second": t.get("predicted_per_second", 0.0)}
