"""서버 관리 (관리 페이지 '서버 관리'): 원격에서 상태 확인 · 재시작 · 설정 · 로그.

- 이 맥 또는 허용된 Tailscale 계정(본인)만 쓸 수 있다 (토큰 원격 접속은 security.REMOTE_ALLOW 에 없어 403).
- 설정은 state_dir/agent.env (KEY="값") 에 저장 → launchd 실행기(scripts/service.sh)가 서비스 시작 때 읽는다.
  값은 정해진 선택지·숫자 범위만 받아 셸 주입이 불가능하다.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import time
import urllib.request
from pathlib import Path
from typing import Dict, List, Optional

from .config import settings

ROOT = Path(settings.project_root)
STATE = Path(settings.state_dir)
ENV_FILE = STATE / "agent.env"
MODELS = ROOT / "models"
UID = os.getuid()
SERVICES = {"engine": "com.localagent.engine", "backend": "com.localagent.backend"}
LOGS = {
    "engine": STATE / "engine.log",
    "backend": STATE / "backend.log",
    "imagegen": STATE / "imagegen.log",
    "access": STATE / "remote_access.log",
}
IMAGEGEN_URL = "http://127.0.0.1:18093"
STARTED = time.time()


def coder_models() -> List[str]:
    if not MODELS.exists():
        return []
    # 다운로드 중인(아직 덜 받은) 파일은 고를 수 없게 — 고르면 엔진이 로드에 실패해 계속 재시작한다
    busy = _run("pgrep", "-fl", "curl")
    # 분할 모델(Qwen4 등)은 하위 폴더의 첫 조각(-00001-of-…)만 고를 수 있게 한다
    files = list(MODELS.glob("*.gguf")) + list(MODELS.glob("*/*/*-00001-of-*.gguf")) + list(MODELS.glob("*/*-00001-of-*.gguf"))
    return sorted(str(p) for p in files
                  if not re.search(r"mmproj|-VL-", p.name, re.I) and p.name not in busy)


def fields() -> List[Dict]:
    """관리 페이지에서 바꿀 수 있는 설정. service: 바꾼 뒤 재시작이 필요한 서비스 ('' = 바로 적용)."""
    models = coder_models()
    return [
        {"key": "ENGINE_MODEL_PATH", "label": "코딩 모델", "type": "select", "service": "engine",
         "options": models, "labels": [Path(m).name for m in models], "default": models[0] if models else "",
         "help": "바꾸면 엔진을 다시 시작합니다 (모델 로딩 20~60초)."},
        {"key": "ENGINE_CTX", "label": "컨텍스트 길이 (토큰)", "type": "select", "service": "engine",
         "options": ["16384", "32768", "49152", "65536", "98304", "131072"], "default": "131072",
         "help": "길수록 큰 파일·긴 대화를 보지만 메모리를 더 쓰고 느려집니다. 36GB 맥 + Qwen4/Qwen3.6 은 65536 권장 "
                 "(실측: 대화 6만 토큰에서 27 tok/s · 10만 토큰은 16 tok/s 로 느려지고 메모리 여유 10%). "
                 "Qwen3.8 MLX(Ollama)는 실제로 32K 로 올라갑니다. Qwen4(llama-server)는 131072 + KV q8_0 권장 (실측 12/07: 9.5만 토큰에서 읽기 550 tok/s · 생성 43~58 tok/s · GPU 메모리 여유 ~3GB). "
                 "KV f16 으로 131072 는 GPU 메모리가 모자라 엔진이 자동으로 KV q8_0 → 컨텍스트 절반 순서로 낮춰 다시 띄웁니다 "
                 "(실측: 5.5만 토큰에서도 생성 40 tok/s 유지). 플러그인은 이 값에 맞춰 대화 길이를 정합니다."},
        {"key": "ENGINE_CTX_CLAMP", "label": "성능: 실제 컨텍스트로 줄여 보고", "type": "select", "service": "engine",
         "options": ["off", "on"], "labels": ["끔 (이전 방식 · 코딩 품질 우선)", "켬 (Ollama 실제 값 · 빠름)"], "default": "off",
         "help": "켜면 Ollama 가 실제로 올린 컨텍스트(예: 32K)에 맞춰 플러그인이 대화를 일찍 압축합니다. 빠르지만 읽은 코드를 더 자주 잊을 수 있습니다."},
        {"key": "ENGINE_BACKEND", "label": "엔진 방식", "type": "select", "service": "engine",
         "options": ["llamaserver", "llama", "ollama"],
         "labels": ["llama-server (최신 llama.cpp · Qwen4)", "llama.cpp (GGUF · Rust 엔진)", "Ollama (MLX)"], "default": "llamaserver",
         "help": "Qwen4 는 llama-server 로만 돌아갑니다 (n-gram 표를 SSD 에서 읽어 36GB 맥에 들어감). "
                 "Ollama 는 Qwen3.8-27B MLX 처럼 Ollama 로 받은 모델을 씁니다 (같은 포트로 중계)."},
        {"key": "ENGINE_LS_MMPROJ_GPU", "label": "이미지 인코더 GPU 사용 (Qwen4)", "type": "select", "service": "engine",
         "options": ["off", "on"], "labels": ["끔 (CPU · GPU 메모리 ~1GB 확보)", "켬 (GPU · 이미지 분석 빠름)"], "default": "off",
         "help": "Qwen4 본체+KV 가 GPU 메모리(약 28.7GB)를 거의 다 써서 기본은 이미지 인코더를 CPU 에 둡니다. 이미지 분석이 몇 초 느려집니다."},
        {"key": "ENGINE_ENGRAM", "label": "n-gram 표 정밀도 (Qwen4)", "type": "select", "service": "engine",
         "options": ["q8_0", "bundled", "q5_1", "bf16"],
         "labels": ["Q8_0 (기본 · 오차 0.5% · 21.8GB)", "IQ4_NL (분할 파일에 포함 · 오차 7.6% · 11.5GB)", "Q5_1 (오차 3.8% · 15.4GB)", "BF16 (무손실 · 41GB)"],
         "default": "q8_0",
         "help": "Qwen4 의 n-gram 임베딩 표. SSD 에서 쓰는 줄만 읽으므로 정밀도를 올려도 메모리는 거의 늘지 않고 디스크만 더 씁니다. "
                 "models/Qwen4-35B-A3B-GGUF/engram/ 에 받은 파일만 쓸 수 있고, 없으면 분할 파일에 든 IQ4_NL 표를 씁니다."},
        {"key": "ENGINE_REASONING", "label": "생각 강도 (Qwen4)", "type": "select", "service": "engine",
         "options": ["high", "xhigh", "low"], "labels": ["high (기본)", "xhigh (복잡한 작업 · 느림)", "low (빠름)"], "default": "high",
         "help": "에이전트가 생각을 켤 때(첫 단계·실패 후) 쓰는 Qwen4 reasoning_effort. 끄는 것은 플러그인이 정합니다."},
        {"key": "ENGINE_OLLAMA_MODEL", "label": "Ollama 모델", "type": "select", "service": "engine",
         "options": ["qwen3.8:27b-mlx"], "default": "qwen3.8:27b-mlx", "help": "엔진 방식이 Ollama 일 때만 씁니다."},
        {"key": "ENGINE_KV_TYPE", "label": "KV 캐시 형식", "type": "select", "service": "engine",
         "options": ["f16", "q8_0", "q4_0"], "default": "f16",
         "help": "f16 이 가장 빠름 (측정 결과). q8_0 은 메모리 절반, 조금 느림."},
        {"key": "ENGINE_TEMPLATE", "label": "채팅 형식 (Qwen4 · 생각 끔)", "type": "select", "service": "engine",
         "options": ["official", "cached"], "labels": ["공식 템플릿 그대로", "캐시 우선 (앞부분 고정)"], "default": "official",
         "help": "official: 생각을 끌 때 공식 형식(Reasoning effort off)으로 보냅니다. cached: 생각 켬/끔과 상관없이 첫 줄을 고정하고 "
                 "끝에 </think> 만 붙여 캐시가 안 깨집니다 (공식 형식과 다름). 켬/끔을 자주 오가면 cached 가 빠릅니다."},
        {"key": "ENGINE_FLASH", "label": "Flash Attention", "type": "select", "service": "engine",
         "options": ["auto", "on", "off"], "default": "auto", "help": "off 는 약 40% 느립니다."},
        {"key": "ENGINE_THINKING", "label": "생각(추론) 모드", "type": "select", "service": "engine",
         "options": ["auto", "on", "off"], "labels": ["자동 (추론 모델만 켬)", "항상 켬", "끔"], "default": "auto",
         "help": "코딩 모델은 꺼야 빠릅니다 (에이전트는 요청의 첫 단계에서만 짧게 생각합니다)."},
        {"key": "ENGINE_VISION_IDLE", "label": "비전 모델 자동 내림 (초)", "type": "int", "service": "engine",
         "min": 0, "max": 3600, "default": "300", "help": "코딩 요청이 오면 어차피 바로 내립니다. 0 = 계속 유지."},
        {"key": "IMAGEGEN_FAMILY", "label": "이미지 생성 모델", "type": "select", "service": "",
         "options": ["", "zimage", "flux"], "labels": ["자동 (Z-Image 우선)", "Z-Image-Turbo", "FLUX.1-schnell"],
         "default": "", "help": "바로 적용 (다음 생성부터)."},
        {"key": "IMAGEGEN_IDLE", "label": "이미지 모델 자동 종료 (초)", "type": "int", "service": "",
         "min": 30, "max": 3600, "default": "180", "help": "이 시간 동안 그림 요청이 없으면 메모리를 돌려줍니다."},
        *TIMEOUT_FIELDS,
    ]


# 시간 제한 (모두 바로 적용 · 플러그인은 /api/client-config 로 받아 씀. 플러그인 설정에서 직접 바꾼 항목은 그 PC 값이 우선)
_TG = "시간 제한 · 세션"
_TH = "플러그인이 쓰는 기본값입니다. VS Code·IntelliJ 설정에서 직접 바꾼 항목은 그 PC 값이 우선합니다."
TIMEOUT_FIELDS = [
    {"key": "CLIENT_STREAM_IDLE", "label": "응답 없음 제한 (초)", "type": "int", "service": "", "min": 20, "max": 3600, "default": "120",
     "group": _TG, "group_help": _TH,
     "help": "모델 응답이 이 시간 동안 전혀 오지 않으면 연결이 끊긴 것으로 보고 그 단계를 다시 시도합니다. 원격은 15초마다 연결 신호가 오므로 60 이상 권장."},
    {"key": "CLIENT_GEN_TIMEOUT", "label": "모델 1회 생성 최대 (초)", "type": "int", "service": "", "min": 0, "max": 7200, "default": "900",
     "group": _TG, "help": "한 단계(모델 호출 한 번)가 이보다 오래 걸리면 끊고 다시 시도합니다. 0 = 제한 없음."},
    {"key": "CLIENT_TURN_TIMEOUT", "label": "요청 1건 전체 최대 (분)", "type": "int", "service": "", "min": 0, "max": 1440, "default": "0",
     "group": _TG, "help": "요청 하나(여러 단계)가 이 시간을 넘으면 그때까지 한 작업을 정리하고 멈춥니다. 0 = 제한 없음."},
    {"key": "CLIENT_RETRIES", "label": "끊겼을 때 자동 재시도 (회)", "type": "int", "service": "", "min": 0, "max": 5, "default": "2",
     "group": _TG, "help": "연결 끊김·응답 없음·엔진 재시작 때 같은 단계를 몇 번 더 시도할지. 0 = 바로 멈춤."},
    {"key": "CLIENT_REQUEST_TIMEOUT", "label": "일반 서버 요청 제한 (초)", "type": "int", "service": "", "min": 5, "max": 600, "default": "30",
     "group": _TG, "help": "컨텍스트 검색·작업 로그 등 모델 생성이 아닌 요청의 대기 시간."},
    {"key": "REMOTE_TASK_LEASE", "label": "웹 원격 작업 연결 유지 (초)", "type": "int", "service": "", "min": 30, "max": 3600, "default": "90",
     "group": _TG, "help": "웹에서 보낸 원격 작업이 IDE 응답 없이 이 시간이 지나면 '연결 끊김'으로 표시합니다."},
    {"key": "REMOTE_HEARTBEAT", "label": "원격 연결 유지 신호 간격 (초)", "type": "int", "service": "", "min": 5, "max": 60, "default": "15",
     "group": _TG, "help": "긴 프롬프트를 읽는 동안 원격 PC 로 보내는 신호 간격. '응답 없음 제한'보다 충분히 짧아야 합니다."},
    {"key": "ENGINE_TIMEOUT", "label": "서버 → 엔진 요청 최대 (초)", "type": "int", "service": "", "min": 60, "max": 7200, "default": "900",
     "group": _TG, "help": "웹 채팅·분석 등 서버가 직접 엔진을 부를 때의 대기 시간."},
]


def env_int(key: str) -> int:
    """시간 제한 값 (관리 페이지에서 바꾸면 os.environ 에 바로 반영됨)"""
    f = next((f for f in TIMEOUT_FIELDS if f["key"] == key), None)
    try:
        return int(os.environ.get(key) or read_env().get(key) or (f["default"] if f else "0"))
    except ValueError:
        return int(f["default"]) if f else 0


def client_config() -> Dict:
    return {"timeouts": {"stream_idle": env_int("CLIENT_STREAM_IDLE"), "generation": env_int("CLIENT_GEN_TIMEOUT"),
                         "turn_minutes": env_int("CLIENT_TURN_TIMEOUT"), "retries": env_int("CLIENT_RETRIES"),
                         "request": env_int("CLIENT_REQUEST_TIMEOUT"), "remote_lease": env_int("REMOTE_TASK_LEASE")}}


# ---- 모델 프리셋 (플러그인 /model · 관리 페이지 '모델 선택') -----------------------------------------
QWEN4 = "Qwen4-35B-A3B-GGUF/UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf"
PRESETS = [
    {"id": "qwen4", "label": "코딩 (Qwen4-35B-A3B)", "files": [QWEN4],
     "env": {"ENGINE_BACKEND": "llamaserver", "ENGINE_CTX": "131072", "ENGINE_KV_TYPE": "q8_0", "ENGINE_THINKING": "off"},
     "help": "기본 코딩 모델. MoE 활성 3B + MTP 예측 생성 · n-gram 표는 SSD 에서 읽음 (llama-server)."},
    {"id": "coder-quality", "label": "고품질 코딩 (Qwen3.8-27B MLX)", "ollama": "qwen3.8:27b-mlx",
     "env": {"ENGINE_BACKEND": "ollama", "ENGINE_OLLAMA_MODEL": "qwen3.8:27b-mlx", "ENGINE_CTX": "65536", "ENGINE_THINKING": "off"},
     "help": "복잡한 추론·설계에 강함. Ollama MLX (약 23~34 tok/s · 컨텍스트 64K)."},
]


def _ollama_models() -> List[str]:
    tags = _get("http://127.0.0.1:11434/api/tags") or {}
    return [m.get("name", "") for m in tags.get("models", [])]


def _preset_ready(p: Dict) -> tuple:
    """(사용 가능, 파일/모델 이름)"""
    if p.get("ollama"):
        return p["ollama"] in _ollama_models(), p["ollama"]
    path = next((MODELS / f for f in p["files"] if (MODELS / f).exists()), None)
    return (path is not None and not _downloading(path.name)), (p["files"][p["files"].index(str(path.relative_to(MODELS)))] if path else p["files"][0])


def presets() -> List[Dict]:
    env = read_env()
    backend = env.get("ENGINE_BACKEND", "llama")
    current = os.path.basename(env.get("ENGINE_MODEL_PATH", "") or (_get(f"{settings.engine_url}/health") or {}).get("model", {}).get("model_path", ""))
    out = []
    for p in PRESETS:
        ok, name = _preset_ready(p)
        if p.get("ollama"):
            active = backend == "ollama" and env.get("ENGINE_OLLAMA_MODEL", p["ollama"]) == p["ollama"]
        else:
            active = backend == p["env"]["ENGINE_BACKEND"] and os.path.basename(name) == current
        out.append({"id": p["id"], "label": p["label"], "help": p["help"], "available": ok, "file": os.path.basename(name), "active": active})
    return out


def switch_model(preset_id: str) -> Dict:
    p = next((x for x in PRESETS if x["id"] == preset_id), None)
    if p is None:
        raise ValueError(f"알 수 없는 모델: {preset_id} (qwen4 | coder-quality)")
    ok, name = _preset_ready(p)
    if not ok:
        raise ValueError(f"{p['label']} 모델이 아직 없습니다 (다운로드 중이거나 설치 전)")
    values = dict(p["env"])
    if not p.get("ollama"):
        values["ENGINE_MODEL_PATH"] = str(MODELS / name)
    r = save_config(values)
    action("restart-engine")
    return {"message": f"{p['label']} 로 바꿉니다. 모델 로딩까지 20~60초 걸립니다.", "changed": r["changed"]}


def _downloading(fname: str) -> bool:
    return fname in _run("pgrep", "-fl", "curl")


# ---- agent.env ---------------------------------------------------------------------------------
def read_env() -> Dict[str, str]:
    out: Dict[str, str] = {}
    if not ENV_FILE.exists():
        return out
    for line in ENV_FILE.read_text(encoding="utf-8").splitlines():
        m = re.match(r'^\s*([A-Z_][A-Z0-9_]*)="?(.*?)"?\s*$', line)
        if m and not line.lstrip().startswith("#"):
            out[m.group(1)] = m.group(2)
    return out


def _validate(field: Dict, value: str) -> str:
    value = str(value).strip()
    if field["type"] == "select":
        if value not in field["options"]:
            raise ValueError(f"{field['label']}: 허용되지 않는 값입니다 ({value})")
        return value
    if not re.fullmatch(r"\d{1,6}", value):
        raise ValueError(f"{field['label']}: 숫자를 입력하세요")
    n = int(value)
    if not field["min"] <= n <= field["max"]:
        raise ValueError(f"{field['label']}: {field['min']}~{field['max']} 사이로 입력하세요")
    return str(n)


def get_config() -> Dict:
    env = read_env()
    items = []
    for f in fields():
        items.append({**f, "value": env.get(f["key"], os.environ.get(f["key"], f["default"]))})
    return {"fields": items, "file": str(ENV_FILE), "launchd": _launchd_uses_env()}


def save_config(values: Dict[str, str]) -> Dict:
    by_key = {f["key"]: f for f in fields()}
    env = read_env()
    changed: List[str] = []
    for key, raw in values.items():
        if key not in by_key:
            raise ValueError(f"알 수 없는 설정: {key}")
        val = _validate(by_key[key], raw)
        current = env.get(key, os.environ.get(key, by_key[key]["default"]))
        if val != current:
            changed.append(key)
        env[key] = val
    STATE.mkdir(parents=True, exist_ok=True)
    lines = ["# Yang Coding 서버 설정 (관리 페이지 '서버 관리'에서 수정 · scripts/service.sh 가 읽음)"]
    lines += [f'{k}="{v}"' for k, v in sorted(env.items())]
    tmp = ENV_FILE.with_suffix(".tmp")
    tmp.write_text("\n".join(lines) + "\n", encoding="utf-8")
    tmp.replace(ENV_FILE)
    # 바로 적용되는 설정은 이 백엔드 프로세스에도 반영
    for key in changed:
        if not by_key[key]["service"]:
            os.environ[key] = env[key]
    restart = sorted({by_key[k]["service"] for k in changed if by_key[k]["service"]})
    return {"changed": changed, "restart_needed": restart}


# ---- 상태 ---------------------------------------------------------------------------------------
def _get(url: str, timeout: float = 2.0) -> Optional[dict]:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return json.loads(r.read())
    except Exception:  # noqa: BLE001
        return None


def _post(url: str, timeout: float = 10.0) -> Optional[dict]:
    try:
        req = urllib.request.Request(url, data=b"{}", headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read() or b"{}")
    except Exception:  # noqa: BLE001
        return None


def _run(*cmd: str, timeout: float = 5) -> str:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout).stdout
    except Exception:  # noqa: BLE001
        return ""


def _launchd(label: str) -> Dict:
    out = _run("launchctl", "print", f"gui/{UID}/{label}")
    if not out:
        return {"registered": False}
    pid = re.search(r"^\s*pid = (\d+)", out, re.M)
    state = re.search(r"^\s*state = (\S+)", out, re.M)
    last = re.search(r"last exit code = (.+)", out)
    return {"registered": True, "state": state.group(1) if state else "?", "pid": int(pid.group(1)) if pid else None,
            "last_exit": last.group(1).strip() if last else ""}


def _launchd_uses_env() -> bool:
    plist = Path.home() / "Library" / "LaunchAgents" / f"{SERVICES['engine']}.plist"
    return plist.exists() and "service.sh" in plist.read_text(encoding="utf-8", errors="replace")


def _rss_mb(pid: Optional[int]) -> Optional[int]:
    if not pid:
        return None
    out = _run("ps", "-o", "rss=", "-p", str(pid)).strip()
    return int(out) // 1024 if out.isdigit() else None


def _etime(pid: Optional[int]) -> str:
    return _run("ps", "-o", "etime=", "-p", str(pid)).strip() if pid else ""


def memory() -> Dict:
    total = int((_run("sysctl", "-n", "hw.memsize").strip() or "0"))
    vm = _run("vm_stat")
    page = int((re.search(r"page size of (\d+)", vm) or [0, 16384])[1])

    def pages(name: str) -> int:
        m = re.search(rf"{name}:\s+(\d+)", vm)
        return int(m.group(1)) if m else 0

    free = (pages("Pages free") + pages("Pages inactive") + pages("Pages speculative") + pages("Pages purgeable")) * page
    gb = 1024 ** 3
    return {"total_gb": round(total / gb, 1), "available_gb": round(free / gb, 1),
            "used_gb": round((total - free) / gb, 1) if total else None}


def status() -> Dict:
    engine = _get(f"{settings.engine_url}/health")
    image = _get(f"{IMAGEGEN_URL}/health")
    svc = {k: _launchd(v) for k, v in SERVICES.items()}
    for k, v in svc.items():
        v["rss_mb"] = _rss_mb(v.get("pid"))
        v["uptime"] = _etime(v.get("pid"))
    if not svc["backend"].get("pid"):
        svc["backend"]["pid"] = os.getpid()
        svc["backend"]["uptime"] = _etime(os.getpid())
        svc["backend"]["rss_mb"] = _rss_mb(os.getpid())
    disk = os.statvfs(str(ROOT))
    return {
        "engine": {"online": engine is not None, "model": (engine or {}).get("model", {}),
                   "coder_loaded": (engine or {}).get("coder_loaded"), "vision": (engine or {}).get("vision"),
                   **svc["engine"]},
        "backend": {"online": True, **svc["backend"]},
        "imagegen": {"online": image is not None, "loaded": (image or {}).get("loaded"),
                     "family": (image or {}).get("family"), "pid": (image or {}).get("pid"),
                     "rss_mb": _rss_mb((image or {}).get("pid"))},
        "memory": memory(),
        "disk_free_gb": round(disk.f_bavail * disk.f_frsize / 1024 ** 3, 1),
        "settings_via_launchd": _launchd_uses_env(),
    }


# ---- 동작 ---------------------------------------------------------------------------------------
def _kickstart(label: str, delay: float = 0) -> bool:
    if not _launchd(label).get("registered"):
        return False
    cmd = f"sleep {delay}; launchctl kickstart -k gui/{UID}/{label}" if delay else f"launchctl kickstart -k gui/{UID}/{label}"
    # 자기 자신(백엔드)을 재시작할 때도 응답을 먼저 보내도록, 분리된 세션에서 실행
    subprocess.Popen(["/bin/sh", "-c", cmd], start_new_session=True,
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return True


def action(name: str) -> Dict:
    if name == "restart-engine":
        if not _kickstart(SERVICES["engine"]):
            raise RuntimeError("엔진이 launchd 서비스로 등록되어 있지 않습니다 (./scripts/server-mode.sh on)")
        return {"message": "엔진을 다시 시작합니다. 모델 로딩까지 20~60초 걸립니다."}
    if name == "restart-backend":
        if not _kickstart(SERVICES["backend"], delay=1):
            raise RuntimeError("백엔드가 launchd 서비스로 등록되어 있지 않습니다 (./scripts/server-mode.sh on)")
        return {"message": "백엔드를 다시 시작합니다. 5~10초 뒤 페이지가 다시 연결됩니다."}
    if name == "restart-all":
        _post(f"{IMAGEGEN_URL}/shutdown", timeout=3)
        ok = _kickstart(SERVICES["engine"]) and _kickstart(SERVICES["backend"], delay=2)
        if not ok:
            raise RuntimeError("서비스가 launchd 로 등록되어 있지 않습니다 (./scripts/server-mode.sh on)")
        return {"message": "엔진·백엔드·이미지 모델을 모두 다시 시작합니다. 1분 정도 뒤 다시 확인하세요."}
    if name == "stop-imagegen":
        return {"message": "이미지 모델을 껐습니다 (메모리 반환)." if _post(f"{IMAGEGEN_URL}/shutdown", 3)
                else "이미지 모델이 이미 꺼져 있습니다."}
    if name == "engine-sleep":
        _post(f"{settings.engine_url}/sleep", timeout=60)
        return {"message": "코딩·비전 모델을 메모리에서 내렸습니다. 다음 코딩 요청 때 자동으로 다시 올립니다."}
    if name == "vision-unload":
        _post(f"{settings.engine_url}/vision/unload", timeout=30)
        return {"message": "비전 모델을 내렸습니다."}
    raise ValueError(f"알 수 없는 동작: {name}")


def logs(name: str, lines: int = 200, grep: str = "") -> Dict:
    path = LOGS.get(name)
    if path is None:
        raise ValueError(f"알 수 없는 로그: {name}")
    if not path.exists():
        return {"name": name, "lines": []}
    lines = max(10, min(2000, lines))
    with path.open("rb") as fh:  # 큰 로그도 끝부분만 읽기
        fh.seek(0, 2)
        size = fh.tell()
        fh.seek(max(0, size - 2_000_000))
        text = fh.read().decode("utf-8", errors="replace")
    rows = text.splitlines()
    if grep:
        g = grep.lower()
        rows = [r for r in rows if g in r.lower()]
    return {"name": name, "lines": rows[-lines:], "size_kb": size // 1024}


# ---- 명령 창 (관리 페이지) -------------------------------------------------------------------------
# 이 맥의 셸에서 명령을 실행해 출력을 실시간으로 보낸다. 소유자(이 맥 · 허용된 Tailscale 계정)만 — 토큰 원격 접속은 403.
SHELL_TIMEOUT = 600
CWD_MARK = "__YANG_CWD__"


def shell_stream(command: str, cwd: str = ""):
    """NDJSON 줄: {"out": 텍스트} … 마지막 {"exit": 코드, "cwd": 실행 후 폴더}"""
    import select
    import signal

    start = Path(cwd).expanduser() if cwd else ROOT
    if not start.is_dir():
        start = ROOT
    # cd 가 다음 명령에도 이어지도록, 끝난 뒤의 폴더를 표식과 함께 출력
    script = f'{command}\n__rc=$?\nprintf "\\n{CWD_MARK}%s\\n" "$PWD"\nexit $__rc'
    env = {**os.environ, "TERM": "dumb", "NO_COLOR": "1", "CLICOLOR": "0", "PAGER": "cat", "GIT_PAGER": "cat"}
    proc = subprocess.Popen(["/bin/zsh", "-lc", script], cwd=str(start), stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            stdin=subprocess.DEVNULL, env=env, start_new_session=True)
    deadline = time.time() + SHELL_TIMEOUT
    new_cwd = str(start)
    buf = b""
    try:
        while True:
            ready, _, _ = select.select([proc.stdout], [], [], 0.5)
            if ready:
                chunk = os.read(proc.stdout.fileno(), 65536)
                if not chunk:
                    break
                buf += chunk
                text, sep, rest = buf.rpartition(b"\n")
                if sep:
                    buf = rest
                    out = text.decode("utf-8", errors="replace") + "\n"
                    if CWD_MARK in out:
                        out, _, tail = out.partition(CWD_MARK)
                        new_cwd = tail.strip().splitlines()[0] if tail.strip() else new_cwd
                        out = out.rstrip("\n") + ("\n" if out.strip() else "")
                    if out:
                        yield json.dumps({"out": out}, ensure_ascii=False) + "\n"
            elif proc.poll() is not None:
                break
            if time.time() > deadline:
                os.killpg(proc.pid, signal.SIGTERM)
                yield json.dumps({"out": f"\n[시간 초과 {SHELL_TIMEOUT}s — 종료됨]\n"}, ensure_ascii=False) + "\n"
                break
        if buf:
            out = buf.decode("utf-8", errors="replace")
            if CWD_MARK in out:
                out, _, tail = out.partition(CWD_MARK)
                new_cwd = tail.strip() or new_cwd
            if out.strip():
                yield json.dumps({"out": out}, ensure_ascii=False) + "\n"
        code = proc.wait(timeout=5)
        yield json.dumps({"exit": code, "cwd": new_cwd}, ensure_ascii=False) + "\n"
    finally:  # 브라우저가 끊거나 '중지'를 누르면 프로세스 그룹 전체 종료
        if proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
                proc.wait(timeout=3)
            except Exception:  # noqa: BLE001
                os.killpg(proc.pid, signal.SIGKILL)
