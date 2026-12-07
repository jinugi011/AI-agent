"""Ollama 브리지: Rust 엔진(agent-engine)과 같은 주소·같은 API(/health · /generate · /vision · /sleep · /vision/unload)로
Ollama 모델을 제공한다. 플러그인·백엔드는 그대로 두고 엔진만 바꿔 끼우기 위한 것.

  왜: Qwen3.8-27B 를 llama.cpp(GGUF)로 돌리면 M3 Max 36GB 에서 약 10 tok/s 인데,
      Ollama 의 MLX 버전(qwen3.8:27b-mlx, MTP 예측 생성)은 같은 기기에서 약 33 tok/s.

  실행: scripts/service.sh engine (agent.env 의 ENGINE_BACKEND=ollama) — 표준 라이브러리 + httpx 만 사용.
  환경 변수: OLLAMA_URL(기본 http://127.0.0.1:11434) · ENGINE_OLLAMA_MODEL(기본 qwen3.8:27b-mlx) · ENGINE_CTX · ENGINE_PORT
"""
from __future__ import annotations

import base64
import json
import os
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, Iterator, List, Optional, Tuple

import httpx

OLLAMA = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434").rstrip("/")
MODEL = os.environ.get("ENGINE_OLLAMA_MODEL", "qwen3.8:27b-mlx")
CTX = int(os.environ.get("ENGINE_CTX") or 65536)
# 성능 옵션: on 이면 Ollama 가 실제로 올린 컨텍스트(/api/ps)로 줄여 보고한다 → 플러그인이 일찍 압축 (빠르지만 읽은 코드를 더 자주 잊음)
CTX_CLAMP = (os.environ.get("ENGINE_CTX_CLAMP") or "off").lower() in ("on", "1", "true")
PORT = int(os.environ.get("ENGINE_PORT") or 18091)
IMAGEGEN_PORT = int(os.environ.get("IMAGEGEN_PORT") or 18093)
KEEP_ALIVE: Any = int(os.environ.get("ENGINE_OLLAMA_KEEP_ALIVE") or -1)  # -1 = 계속 올려 둔다 (첫 요청 로딩 대기 방지 · 문자열 "-1" 은 무시됨)  # 계속 올려 둔다 (첫 요청 로딩 대기 방지)
# ENGINE_BACKEND=llamaserver: Ollama 대신 llama-server(llama.cpp)를 자식 프로세스로 띄워 쓴다 (Qwen4 등 · engine/llamaserver.py)
LS = (os.environ.get("ENGINE_BACKEND") or "").lower() == "llamaserver"
if LS:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import llamaserver  # noqa: E402
THINK_CLOSE = "\n\nOkay, I have enough to act now. I'll do it step by step with the tools."

_lock = threading.Lock()  # 엔진처럼 한 번에 하나씩 (메모리 · KV 캐시 재사용)
_info: Dict[str, Any] = {}


def model_info() -> Dict[str, Any]:
    """Ollama /api/show 로 모델 정보 (엔진 /health 의 model 형식)"""
    if LS:
        return llamaserver.model_info()
    if _info:
        _info["n_ctx"] = effective_ctx()
        return _info
    try:
        r = httpx.post(f"{OLLAMA}/api/show", json={"model": MODEL}, timeout=10).json()
        details = r.get("details") or {}
        mi = r.get("model_info") or {}
        params = next((v for k, v in mi.items() if k.endswith("parameter_count")), 0)
        size = 0
        for m in httpx.get(f"{OLLAMA}/api/tags", timeout=10).json().get("models", []):
            if m.get("name") == MODEL or m.get("model") == MODEL:
                size = m.get("size", 0)
        base, _, tag = MODEL.partition(":")  # qwen3.8:27b-mlx → Qwen3.8-27B-MLX
        name = re.sub(r"^qwen", "Qwen", base) + ("-" + tag.upper() if tag else "")
        _info.update({"model_path": f"ollama:{MODEL}", "model_name": name, "n_ctx": effective_ctx(), "n_params": int(params or 0),
                      "size_bytes": int(size), "backend": "ollama", "family": details.get("family", ""),
                      "quantization": details.get("quantization_level", ""),
                      "vision": "vision" in (r.get("capabilities") or [])})
    except Exception as exc:  # noqa: BLE001
        print(f"[bridge] Ollama 모델 정보를 읽지 못함: {exc}", file=sys.stderr, flush=True)
        return {}
    return _info


_ps_cache: Tuple[float, Optional[Dict[str, Any]]] = (0.0, None)
_PS_TTL = 5.0  # /health 를 여러 곳(플러그인·watchdog·웹)이 자주 부른다 → Ollama /api/ps 를 초당 몇 번씩 부르지 않게


def _ps_entry() -> Optional[Dict[str, Any]]:
    """Ollama /api/ps 의 이 모델 항목 (5초 캐시 · 없으면 None)"""
    global _ps_cache
    now = time.monotonic()
    if now - _ps_cache[0] < _PS_TTL:
        return _ps_cache[1]
    entry = None
    try:
        for m in httpx.get(f"{OLLAMA}/api/ps", timeout=3).json().get("models", []):
            if m.get("name") == MODEL or m.get("model") == MODEL:
                entry = m
                break
    except Exception:  # noqa: BLE001
        entry = None
    _ps_cache = (now, entry)
    return entry


def effective_ctx() -> int:
    """실제로 쓰이는 컨텍스트 길이: ENGINE_CTX 를 요청해도 Ollama(MLX 러너)는 더 작게 올릴 수 있다 (예: 32768).
    더 크게 보고하면 플러그인이 대화를 그만큼 쌓고, 넘친 앞부분은 Ollama 가 잘라 캐시가 깨지고 요청이 사라진다."""
    if LS:
        return llamaserver.model_info().get("n_ctx") or CTX  # GPU 메모리 부족으로 낮춰 띄웠으면 그 값
    if not CTX_CLAMP:
        return CTX  # 이전 동작 (기본)
    e = _ps_entry()
    real = int((e or {}).get("context_length") or 0)
    return min(CTX, real) if real > 0 else CTX


def loaded() -> bool:
    if LS:
        return llamaserver.running()
    return _ps_entry() is not None


def stop_imagegen() -> None:
    """이미지 생성 프로세스가 떠 있으면 내린다 (큰 모델은 한 번에 하나 · 엔진과 같은 규칙)"""
    try:
        httpx.post(f"http://127.0.0.1:{IMAGEGEN_PORT}/shutdown", json={}, timeout=3)
        time.sleep(1.5)
    except Exception:  # noqa: BLE001
        pass


def options(req: Dict[str, Any]) -> Dict[str, Any]:
    o: Dict[str, Any] = {"num_ctx": CTX, "num_predict": int(req.get("max_tokens") or 2048),
                         "temperature": float(req.get("temperature", 0.2)), "top_p": float(req.get("top_p", 0.9))}
    for k, ok in (("top_k", "top_k"), ("min_p", "min_p"), ("presence_penalty", "presence_penalty"),
                  ("repeat_penalty", "repeat_penalty"), ("seed", "seed")):
        if req.get(k) is not None:
            o[ok] = req[k]
    # 모델이 학습된 자체 도구 호출 태그를 쓰기 시작하면 거기서 멈춘다 (Ollama 파서 "EOF" 오류 예방 · 우리 도구는 <<<…>>> 형식)
    o["stop"] = list(req.get("stop") or []) + ["<tool_call>"]
    return o


def chat_stream(messages: List[Dict[str, Any]], opts: Dict[str, Any], think: bool,
                cancelled) -> Iterator[Tuple[str, str, Dict[str, Any]]]:
    """Ollama /api/chat 스트림 → (종류 'think'|'text'|'done', 조각, 마지막 통계)"""
    if LS:
        yield from llamaserver.chat_stream(messages, opts, think, cancelled)
        return
    body = {"model": MODEL, "messages": messages, "stream": True, "think": think, "options": opts, "keep_alive": KEEP_ALIVE}
    with httpx.Client(timeout=httpx.Timeout(None, connect=10)) as c:
        with c.stream("POST", f"{OLLAMA}/api/chat", json=body) as resp:
            if resp.status_code >= 400:
                raise RuntimeError(f"Ollama 오류 {resp.status_code}: {resp.read().decode('utf-8', 'replace')[:300]}")
            for line in resp.iter_lines():
                if cancelled():
                    return
                if not line:
                    continue
                ev = json.loads(line)
                if ev.get("error"):
                    err = str(ev["error"])
                    # Ollama 내장 도구 호출 파서(qwen3coder/qwen3.5)가 모델이 쓴 <tool_call> 조각을 못 읽으면 "EOF" 를 보낸다.
                    # 우리는 그 파서를 쓰지 않는다(<<<READ …>>> 형식) → 오류로 멈추지 말고 지금까지 받은 답으로 끝낸다.
                    if err.strip().upper() == "EOF" or "tool call" in err.lower():
                        print(f"[bridge] Ollama 도구 호출 파서 오류 무시: {err}", flush=True)
                        yield "done", "", {"done_reason": "stop"}
                        return
                    raise RuntimeError(err)
                msg = ev.get("message") or {}
                if msg.get("thinking"):
                    yield "think", msg["thinking"], {}
                if msg.get("content"):
                    yield "text", msg["content"], {}
                if ev.get("done"):
                    yield "done", "", ev
                    return


def find_repetition(text: str, min_chars: int = 30, times: int = 3) -> int:
    """끝부분에서 문장 1~6개 묶음이 연달아 times 번 이상 반복되면 첫 묶음이 끝나는 위치, 아니면 -1 (플러그인 findRepetition 과 같은 규칙)"""
    o = max(text.rfind("<<<FILE"), text.rfind("<<<EDIT"))
    if o >= 0 and not re.search(r"(?m)^(FILE|EDIT)>>>", text[o:]):
        return -1
    units: List[Tuple[str, int]] = []
    start = 0
    n = len(text)
    for i, ch in enumerate(text):
        if ch == "\n" or (ch in ".!?。" and i + 1 < n and text[i + 1].isspace()):
            u = " ".join(text[start:i + 1].split())
            if u:
                units.append((u, i + 1))
            start = i + 1
    for k in range(1, 7):
        if len(units) < k * times:
            break
        block = [u for u, _ in units[-k:]]
        if len(" ".join(block)) < min_chars:
            continue
        r = 1
        while (r + 1) * k <= len(units) and [u for u, _ in units[len(units) - (r + 1) * k:len(units) - r * k]] == block:
            r += 1
        if r >= times:
            return units[len(units) - r * k + k - 1][1]
    return -1


def generate(req: Dict[str, Any], emit, cancelled, status=lambda d: True) -> Dict[str, Any]:
    """엔진 /generate 와 같은 동작: 생각(think)은 내보내지 않고 답만 emit · 생각 예산을 넘으면 끊고 답하게 한다."""
    messages = [{"role": m.get("role", "user"), "content": m.get("content", "")} for m in req.get("messages", [])]
    think = bool(req.get("think"))
    budget = max(64, min(16000, int(req.get("think_budget") or 6000)))
    opts = options(req)
    t0 = time.time()
    text, thought, think_chunks, stats, finish = [], [], 0, {}, "stop"
    stop_imagegen()
    if not _lock.acquire(blocking=False):
        status({"phase": "queue"})  # 다른 요청이 엔진을 쓰는 중 → 차례를 기다림
        _lock.acquire()
    shown: List[str] = []

    def repeated(chunk: str) -> bool:
        """답이 같은 문장을 되풀이하기 시작하면 True (그 조각부터 버린다)"""
        nonlocal finish
        shown.append(chunk)
        if "\n" not in chunk and not chunk.rstrip().endswith((".", "?", "!")):
            return False
        if find_repetition("".join(shown)) > 0:
            finish = "repeat"
            return True
        return False

    try:
        over = False
        status({"phase": "prompt"})  # Ollama 는 프롬프트 읽기 진행률을 주지 않는다 (플러그인이 길이로 추정)
        last = 0.0
        answering = False
        for kind, chunk, st in chat_stream(messages, opts, think, cancelled):
            if kind == "think":
                thought.append(chunk)
                think_chunks += 1
                if think_chunks == 1 or time.time() - last >= 1.0:
                    last = time.time()
                    status({"phase": "think", "tokens": think_chunks, "budget": budget, "tail": "".join(thought)[-120:]})
                if think_chunks >= budget:  # Ollama 는 조각 하나가 대략 토큰 하나
                    over = True
                    break
                if "\n" in chunk or chunk.rstrip().endswith((".", "?", "!")):
                    cut = find_repetition("".join(thought))
                    if cut > 0:  # 생각이 같은 문장을 되풀이 → 기다려도 소용없다: 반복 앞까지만 쓰고 바로 실행하게
                        thought = ["".join(thought)[:cut]]
                        over = True
                        break
            elif kind == "text":
                if not answering:
                    answering = True
                    status({"phase": "answer", "think_tokens": think_chunks})
                if repeated(chunk):
                    break
                text.append(chunk)
                if not emit(chunk):
                    finish = "cancelled"
                    break
            else:
                stats = st
        if over and not cancelled():
            # 생각이 너무 길다: 지금까지의 생각을 이어 붙이고 생각 없이 답만 받는다 (엔진의 강제 </think> 와 같은 효과)
            # 생각을 assistant 말로 넣으면 모델이 그 형식을 흉내 내며 되풀이한다 → 반복을 지운 메모로 user 쪽에 준다
            seen, lines = set(), []
            for ln in "".join(thought)[-6000:].splitlines():
                key = " ".join(ln.split())
                if key and key not in seen:
                    seen.add(key)
                    lines.append(ln.strip())
            plan = "\n".join(lines)[-3000:]
            status({"phase": "replan", "think_tokens": think_chunks})
            messages2 = messages + [{"role": "user", "content":
                                     "[생각 메모 — 참고용, 다시 쓰지 말 것]\n" + plan +
                                     "\n\n생각이 길어져 끊었습니다. 위 메모를 되풀이하지 말고, 지금 필요한 도구 호출 하나로 바로 시작하세요 "
                                     "(예: <<<READ 경로>>>). 설명은 한 줄 이하."}]
            opts2 = dict(opts)
            opts2["repeat_penalty"] = max(float(opts.get("repeat_penalty") or 1.0), 1.1)
            for kind, chunk, st in chat_stream(messages2, opts2, False, cancelled):
                if kind == "text":
                    if repeated(chunk):
                        break
                    text.append(chunk)
                    if not emit(chunk):
                        finish = "cancelled"
                        break
                elif kind == "done":
                    stats = st
    finally:
        _lock.release()
    if cancelled():
        finish = "cancelled"
    elif stats.get("done_reason") == "length":
        finish = "length"
    ev_n, ev_d = stats.get("eval_count", 0), stats.get("eval_duration", 0) / 1e9
    return {"text": "".join(text), "prompt_tokens": stats.get("prompt_eval_count", 0), "completion_tokens": ev_n,
            "finish_reason": finish, "tokens_per_second": (ev_n / ev_d) if ev_d else 0.0,
            "cached_tokens": stats.get("cached_tokens", 0), "prompt_seconds": stats.get("prompt_eval_duration", 0) / 1e9,
            "think_tokens": think_chunks, "seconds": time.time() - t0}


def vision(req: Dict[str, Any]) -> Dict[str, Any]:
    prompt = req.get("prompt") or "이 이미지를 개발자 관점에서 자세히 분석하세요: 화면 구성, 보이는 글자, 오류 메시지, 요소 위치."
    stop_imagegen()
    t0 = time.time()
    if LS:
        with _lock:
            d = llamaserver.vision(prompt, req.get("image", ""), int(req.get("max_tokens") or 2048), float(req.get("temperature", 0.1)))
        return {**d, "model_name": model_info().get("model_name", ""), "image_width": 0, "image_height": 0,
                "loaded_now": False, "image_cached": False, "seconds": time.time() - t0}
    with _lock:
        r = httpx.post(f"{OLLAMA}/api/chat", timeout=600, json={
            "model": MODEL, "stream": False, "think": False, "keep_alive": KEEP_ALIVE,
            "messages": [{"role": "user", "content": prompt, "images": [req.get("image", "")]}],
            "options": {"num_ctx": CTX, "num_predict": int(req.get("max_tokens") or 2048), "temperature": float(req.get("temperature", 0.1))}})
    if r.status_code >= 400:
        raise RuntimeError(f"Ollama 이미지 분석 오류 {r.status_code}: {r.text[:300]}")
    d = r.json()
    w = h = 0
    try:  # PNG/JPEG 크기 (응답 형식 맞춤용)
        b = base64.b64decode(req.get("image", ""))[:64 * 1024]
        if b[:8] == b"\x89PNG\r\n\x1a\n":
            w, h = int.from_bytes(b[16:20], "big"), int.from_bytes(b[20:24], "big")
    except Exception:  # noqa: BLE001
        pass
    ev_n, ev_d = d.get("eval_count", 0), d.get("eval_duration", 0) / 1e9
    return {"text": (d.get("message") or {}).get("content", ""), "model_name": model_info().get("model_name", MODEL),
            "image_width": w, "image_height": h, "prompt_tokens": d.get("prompt_eval_count", 0), "completion_tokens": ev_n,
            "finish_reason": d.get("done_reason", "stop"), "prompt_seconds": d.get("prompt_eval_duration", 0) / 1e9,
            "tokens_per_second": (ev_n / ev_d) if ev_d else 0.0, "loaded_now": d.get("load_duration", 0) > 2e9,
            "image_cached": False, "seconds": time.time() - t0}


def unload() -> None:
    if LS:
        with _lock:
            llamaserver.stop()
        return
    try:
        httpx.post(f"{OLLAMA}/api/generate", json={"model": MODEL, "keep_alive": 0}, timeout=30)
    except Exception:  # noqa: BLE001
        pass


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # noqa: N802 — 요청마다 찍지 않는다
        pass

    def _json(self, code: int, obj: Any) -> None:
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _body(self) -> Dict[str, Any]:
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n).decode("utf-8") or "{}") if n else {}

    def do_GET(self):  # noqa: N802
        if self.path == "/health":
            info = model_info()
            if not info:
                return self._json(503, {"status": "error", "error": f"Ollama({OLLAMA}) 또는 모델 {MODEL} 을 찾을 수 없습니다"})
            return self._json(200, {"status": "ok", "model": info, "coder_loaded": loaded(), "backend": "llamaserver" if LS else "ollama",
                                    "vision": {"available": bool(info.get("vision")), "loaded": loaded(), "idle_unload_seconds": 0,
                                               "model_path": info["model_path"], "mmproj_path": "", "n_ctx": effective_ctx()}})
        self._json(404, {"error": "not found"})

    def do_POST(self):  # noqa: N802
        try:
            req = self._body()
        except Exception as exc:  # noqa: BLE001
            return self._json(400, {"error": f"잘못된 요청 JSON: {exc}"})
        if self.path == "/sleep":
            unload()
            return self._json(200, {"ok": True, "unloaded": True})
        if self.path == "/vision/unload":
            return self._json(200, {"ok": True, "unloaded": False})  # 같은 모델이라 내리지 않는다
        if self.path == "/vision":
            try:
                return self._json(200, vision(req))
            except Exception as exc:  # noqa: BLE001
                return self._json(422, {"error": str(exc)})
        if self.path != "/generate":
            return self._json(404, {"error": "not found"})
        if not req.get("stream"):
            try:
                res = generate(req, lambda _t: True, lambda: False)
                print(f"[bridge] {res['prompt_tokens']} prompt · {res['completion_tokens']} tok · {res['tokens_per_second']:.1f} tok/s", flush=True)
                return self._json(200, res)
            except Exception as exc:  # noqa: BLE001
                return self._json(422, {"error": str(exc)})
        # 스트리밍: 엔진과 같은 NDJSON ({"token": …} … {"done": true, …통계})
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        gone = {"v": False, "last": time.time()}
        wlock = threading.Lock()

        def write(obj: Dict[str, Any]) -> bool:
            with wlock:
                if gone["v"]:
                    return False
                try:
                    line = (json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8")
                    self.wfile.write(f"{len(line):x}\r\n".encode() + line + b"\r\n")
                    self.wfile.flush()
                    gone["last"] = time.time()
                    return True
                except (BrokenPipeError, ConnectionResetError, OSError):
                    gone["v"] = True  # 클라이언트가 끊음 → Ollama 생성도 멈춘다 (스트림을 닫음)
                    return False

        # 긴 프롬프트 읽기·생각 중에는 토큰이 안 나온다 → 15초마다 {"ping":1} (플러그인 '응답 없음' 제한에 안 걸리게)
        finished = threading.Event()

        def heartbeat():
            while not finished.wait(5):
                if time.time() - gone["last"] >= 15:
                    write({"ping": 1})

        threading.Thread(target=heartbeat, daemon=True).start()
        try:
            res = generate(req, lambda t: write({"token": t}), lambda: gone["v"], lambda d: write({"status": d}))
            write({**res, "done": True})
            print(f"[bridge] {res['prompt_tokens']} prompt ({res['prompt_seconds']:.1f}s) · {res['completion_tokens']} tok · "
                  f"{res['tokens_per_second']:.1f} tok/s · 생각 {res['think_tokens']} · {res['finish_reason']}", flush=True)
        except Exception as exc:  # noqa: BLE001
            write({"done": True, "error": str(exc)})
        finished.set()
        try:
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except OSError:
            pass
        self.close_connection = True


def main() -> None:
    if LS:
        print(f"[bridge] llama-server · 모델 {llamaserver.MODEL_PATH} · ctx {CTX}", flush=True)
        try:
            llamaserver.ensure()
        except Exception as exc:  # noqa: BLE001
            print(f"[bridge] 미리 올리기 실패 (첫 요청 때 다시 시도): {exc}", flush=True)
        srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
        print(f"[engine] listening on http://127.0.0.1:{PORT}", flush=True)
        srv.serve_forever()
        return
    print(f"[bridge] Ollama {OLLAMA} · 모델 {MODEL} · ctx {CTX}", flush=True)
    for i in range(60):  # Ollama 가 늦게 뜰 수 있다
        if model_info():
            break
        time.sleep(2)
    # 미리 올려 둔다 (첫 요청 로딩 대기 방지)
    try:
        httpx.post(f"{OLLAMA}/api/generate", json={"model": MODEL, "prompt": "", "keep_alive": KEEP_ALIVE, "options": {"num_ctx": CTX}}, timeout=300)
        print(f"[engine] 로드 완료: {model_info().get('model_name', MODEL)} (Ollama, ctx {CTX})", flush=True)
    except Exception as exc:  # noqa: BLE001
        print(f"[bridge] 미리 올리기 실패 (첫 요청 때 올림): {exc}", flush=True)
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"[engine] listening on http://127.0.0.1:{PORT}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
