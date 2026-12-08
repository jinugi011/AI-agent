"""엔진 속도 측정 (블랙박스): /generate NDJSON 스트림으로 TTFT·tok/s·프롬프트 처리 시간을 잰다.

엔진 구현(llama-server 브리지, MLX, Rust 호환 주소)과 상관없이 같은 요청으로 전후를 비교한다.

    python3 eval/engine_bench.py                 # 기본 http://127.0.0.1:18091
    python3 eval/engine_bench.py --url http://127.0.0.1:18091 --json out.json

케이스
  short        짧은 코딩 요청 (생성 속도)
  long         약 12k 토큰 코드 컨텍스트 + 질문 (프롬프트 처리 속도)
  long-repeat  같은 컨텍스트 + 다른 질문 (프리픽스 KV 캐시 재사용 효과)
"""
from __future__ import annotations

import argparse
import json
import subprocess
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
# 고정 코퍼스: 리팩토링 전 파이썬 파일 (git 태그 pre-refactor 의 내용으로 고정 → 전후 비교가 같은 입력)
CORPUS_REF = "pre-refactor"
CORPUS_FILES = ["backend/app/vector_store.py", "backend/app/remote.py", "backend/app/preferences.py"]
LONG_CHARS = 42_000  # 약 12k 토큰

SYSTEM = "You are a senior software engineer. Answer concisely with code when useful."


def corpus() -> str:
    parts = []
    for rel in CORPUS_FILES:
        r = subprocess.run(["git", "show", f"{CORPUS_REF}:{rel}"], cwd=ROOT, capture_output=True, text=True)
        if r.returncode == 0:
            parts.append(f"### {rel}\n```python\n{r.stdout}\n```")
    return "\n\n".join(parts)[:LONG_CHARS]


def run_openai(url: str, model: str, messages: list, max_tokens: int) -> dict:
    """OpenAI 호환 서버 (mlx_vlm.server 등): TTFT 를 프롬프트 처리 시간으로 본다"""
    body = {"model": model, "messages": messages, "max_tokens": max_tokens, "temperature": 0.0, "stream": True,
            "stream_options": {"include_usage": True}, "enable_thinking": False, "chat_template_kwargs": {"enable_thinking": False}}
    req = urllib.request.Request(f"{url}/v1/chat/completions", data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    t0 = time.time()
    ttft = None
    usage: dict = {}
    chunks = 0
    with urllib.request.urlopen(req, timeout=900) as resp:
        for raw in resp:
            line = raw.decode("utf-8").strip()
            if not line.startswith("data:") or line[5:].strip() == "[DONE]":
                continue
            obj = json.loads(line[5:])
            if obj.get("usage"):
                usage = obj["usage"]
            for ch in obj.get("choices") or []:
                if (ch.get("delta") or {}).get("content"):
                    chunks += 1
                    if ttft is None:
                        ttft = time.time() - t0
    total = time.time() - t0
    n = usage.get("completion_tokens") or chunks
    return {
        "ttft_s": round(ttft or total, 2),
        "total_s": round(total, 2),
        "prompt_tokens": usage.get("prompt_tokens", 0),
        "prompt_s": round(ttft or total, 2),
        "completion_tokens": n,
        "tok_per_s": round(n / max(1e-6, total - (ttft or 0)), 1),
        "error": None,
    }


def run(url: str, messages: list, max_tokens: int) -> dict:
    body = {"messages": messages, "max_tokens": max_tokens, "temperature": 0.0, "stream": True, "think": False}
    req = urllib.request.Request(f"{url}/generate", data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    t0 = time.time()
    ttft = None
    final: dict = {}
    with urllib.request.urlopen(req, timeout=900) as resp:
        for raw in resp:
            line = raw.decode("utf-8").strip()
            if not line:
                continue
            obj = json.loads(line)
            if "token" in obj and ttft is None:
                ttft = time.time() - t0
            if obj.get("done"):
                final = obj
    total = time.time() - t0
    return {
        "ttft_s": round(ttft or total, 2),
        "total_s": round(total, 2),
        "prompt_tokens": final.get("prompt_tokens", 0),
        "prompt_s": round(final.get("prompt_seconds", 0.0), 2),
        "completion_tokens": final.get("completion_tokens", 0),
        "tok_per_s": round(final.get("tokens_per_second", 0.0), 1),
        "error": final.get("error"),
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://127.0.0.1:18091")
    ap.add_argument("--json", help="결과를 저장할 파일")
    ap.add_argument("--api", choices=["engine", "openai"], default="engine")
    ap.add_argument("--model", default="")
    a = ap.parse_args()
    ctx = corpus()
    cases = {
        "short": ([{"role": "system", "content": SYSTEM},
                   {"role": "user", "content": "Write a Python function is_palindrome(s) that ignores case and non-alphanumerics, with 3 pytest tests."}], 400),
        "long": ([{"role": "system", "content": SYSTEM},
                  {"role": "user", "content": ctx + "\n\nQuestion: In vector_store.py, explain how search() combines dense and BM25 scores. Max 8 lines."}], 300),
        "long-repeat": ([{"role": "system", "content": SYSTEM},
                         {"role": "user", "content": ctx + "\n\nQuestion: In remote.py, list the steps of a full remote index. Max 8 lines."}], 300),
    }
    results = {}
    for name, (msgs, mt) in cases.items():
        r = run(a.url, msgs, mt) if a.api == "engine" else run_openai(a.url, a.model, msgs, mt)
        results[name] = r
        print(f"{name:<12} TTFT {r['ttft_s']:>6}s · prompt {r['prompt_tokens']:>6} tok ({r['prompt_s']}s) · "
              f"gen {r['completion_tokens']:>4} tok @ {r['tok_per_s']} tok/s · total {r['total_s']}s" + (f" · ERROR {r['error']}" if r["error"] else ""))
    if a.json:
        Path(a.json).write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
