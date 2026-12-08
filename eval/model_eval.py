"""모델 단독 코딩 평가: coding_cases.json 의 5개 케이스를 엔진에 직접 보내고, 받은 FILE 블록을 적용해 테스트로 채점한다.

coding_eval.py 는 서버 코딩 에이전트(삭제됨)를 거쳤다. 이 스크립트는 에이전트 없이 **모델 품질만** 비교한다
(GGUF 엔진 ↔ MLX). 한 번의 응답으로 고쳐야 하므로 에이전트보다 어렵지만, 두 엔진에 같은 조건이다.

    python3 eval/model_eval.py --api engine --url http://127.0.0.1:18091
    python3 eval/model_eval.py --api openai --url http://127.0.0.1:18092 --model models/Qwen4-35B-A3B-MLX-4bit

채점: 기존 테스트 + 숨긴 합격 테스트(acceptance) 통과, 그리고 allowed_files 밖의 파일을 바꾸지 않았을 것.
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent

SYSTEM = """You are a careful senior engineer editing a small repository.
Reply with a one-line plan, then the COMPLETE new content of every file you change, each in this exact block format:
<<<FILE relative/path.py
...entire file content...
FILE>>>
Change only what the task needs. Do not change tests unless the task asks. No markdown code fences inside blocks."""

FILE_RE = re.compile(r"^<<<FILE[ \t]+([^\n]+)\n([\s\S]*?)\n?^FILE>>>", re.MULTILINE)


def stream_engine(url: str, messages: list, max_tokens: int, think: bool) -> tuple[str, dict]:
    body = {"messages": messages, "max_tokens": max_tokens, "temperature": 0.0, "stream": True, "think": think}
    req = urllib.request.Request(f"{url}/generate", data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    out, final = [], {}
    with urllib.request.urlopen(req, timeout=1800) as resp:
        for raw in resp:
            line = raw.decode("utf-8").strip()
            if not line:
                continue
            obj = json.loads(line)
            if "token" in obj:
                out.append(obj["token"])
            if obj.get("done"):
                final = obj
    return "".join(out), {"completion_tokens": final.get("completion_tokens", 0), "tok_per_s": round(final.get("tokens_per_second", 0.0), 1)}


def stream_openai(url: str, model: str, messages: list, max_tokens: int, think: bool) -> tuple[str, dict]:
    body = {"model": model, "messages": messages, "max_tokens": max_tokens, "temperature": 0.0, "stream": True,
            "stream_options": {"include_usage": True}, "enable_thinking": think,
            "chat_template_kwargs": {"enable_thinking": think}}
    req = urllib.request.Request(f"{url}/v1/chat/completions", data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    out, usage, chunks = [], {}, 0
    t0 = time.time()
    first = None
    with urllib.request.urlopen(req, timeout=1800) as resp:
        for raw in resp:
            line = raw.decode("utf-8").strip()
            if not line.startswith("data:"):
                continue
            data = line[5:].strip()
            if data == "[DONE]":
                break
            obj = json.loads(data)
            if obj.get("usage"):
                usage = obj["usage"]
            for ch in obj.get("choices") or []:
                piece = (ch.get("delta") or {}).get("content") or ""
                if piece:
                    if first is None:
                        first = time.time()
                    chunks += 1
                    out.append(piece)
    n = usage.get("completion_tokens") or chunks
    gen_s = max(1e-6, time.time() - (first or t0))
    return "".join(out), {"completion_tokens": n, "tok_per_s": round(n / gen_s, 1)}


def git(repo: Path, *args: str) -> str:
    return subprocess.run(["git", *args], cwd=repo, capture_output=True, text=True, check=True).stdout


def pytest(repo: Path, path: str) -> tuple[bool, str]:
    r = subprocess.run([sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", path], cwd=repo, capture_output=True, text=True, timeout=120)
    return r.returncode == 0, (r.stdout + r.stderr)[-800:]


def run_case(case: dict, ask) -> dict:
    with TemporaryDirectory() as tmp:
        repo = Path(tmp) / "repo"
        repo.mkdir()
        for rel, content in case["files"].items():
            f = repo / rel
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_text(content, encoding="utf-8")
        git(repo, "init", "-q", "-b", "main")
        git(repo, "add", "-A")
        git(repo, "-c", "user.name=e", "-c", "user.email=e@x", "commit", "-qm", "fixture")
        listing = "\n\n".join(f"### {rel}\n{content}" for rel, content in case["files"].items())
        messages = [{"role": "system", "content": SYSTEM},
                    {"role": "user", "content": f"Repository files:\n\n{listing}\n\nTask: {case['task']}"}]
        t0 = time.time()
        text, stats = ask(messages)
        secs = round(time.time() - t0, 1)
        written = []
        for m in FILE_RE.finditer(text):
            rel = m.group(1).strip().strip("`")
            target = (repo / rel).resolve()
            if not str(target).startswith(str(repo.resolve())):
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(m.group(2) + "\n", encoding="utf-8")
            written.append(rel)
        changed = [l[3:] for l in git(repo, "status", "--porcelain").splitlines()]
        outside = [c for c in changed if c not in case.get("allowed_files", [])]
        missing = [f for f in case.get("required_files", []) if f not in changed]
        (repo / "tests").mkdir(exist_ok=True)
        (repo / "tests" / "test_acceptance_hidden.py").write_text(case["acceptance"], encoding="utf-8")
        ok_tests, log = pytest(repo, "tests")
        passed = ok_tests and not outside and not missing
        return {"id": case["id"], "passed": passed, "tests": ok_tests, "changed": changed, "outside": outside, "missing": missing,
                "seconds": secs, **stats, "log": "" if passed else log, "reply_head": "" if passed else text[:600]}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", choices=["engine", "openai"], default="engine")
    ap.add_argument("--url", default="http://127.0.0.1:18091")
    ap.add_argument("--model", default="")
    ap.add_argument("--think", action="store_true")
    ap.add_argument("--max-tokens", type=int, default=4096)
    ap.add_argument("--json")
    a = ap.parse_args()
    if a.api == "engine":
        ask = lambda m: stream_engine(a.url, m, a.max_tokens, a.think)
    else:
        ask = lambda m: stream_openai(a.url, a.model, m, a.max_tokens, a.think)
    cases = json.loads((HERE / "coding_cases.json").read_text(encoding="utf-8"))
    results = []
    for case in cases:
        r = run_case(case, ask)
        results.append(r)
        print(f"{'PASS' if r['passed'] else 'FAIL'} {r['id']:<32} {r['seconds']:>6}s · {r['completion_tokens']} tok @ {r['tok_per_s']} tok/s"
              + ("" if r["passed"] else f" · tests={r['tests']} outside={r['outside']} missing={r['missing']}"))
    print(f"통과 {sum(r['passed'] for r in results)}/{len(results)}")
    if a.json:
        Path(a.json).write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
