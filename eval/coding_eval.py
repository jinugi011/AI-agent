"""코딩 품질 평가: coding_cases.json 의 케이스를 yang-server MCP `code_task`(patch) 로 풀고, 독립 수락 테스트로 채점한다.

    python3 eval/coding_eval.py                          # 기본 http://127.0.0.1:8010/mcp
    python3 eval/coding_eval.py --case repair-zero-division
    python3 eval/coding_eval.py --url http://127.0.0.1:8010 --python .venv/bin/python

케이스마다 임시 git 저장소를 만들고 → 수락 테스트가 처음엔 실패하는지 확인 → code_task 에 파일 원문(file_contents)과
작업을 보내 받은 unified diff 를 `git apply` → 수락 테스트·필수/허용 파일을 확인한다.
수락 테스트는 pytest 로 돌리므로 `--python` 의 인터프리터에 pytest 가 있어야 한다.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from tempfile import TemporaryDirectory


def git(repo: Path, *args: str, stdin: str | None = None) -> str:
    r = subprocess.run(["git", *args], cwd=repo, input=stdin, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)}: {r.stderr.strip()}")
    return r.stdout.strip()


def prepare_repo(repo: Path, case: dict) -> str:
    repo.mkdir()
    for relative, content in {".gitignore": "__pycache__/\n.pytest_cache/\n", **case["files"]}.items():
        file = repo / relative
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(content, encoding="utf-8")
    git(repo, "init", "-q", "-b", "main")
    git(repo, "-c", "user.name=eval", "-c", "user.email=eval@example.invalid", "add", "-A")
    git(repo, "-c", "user.name=eval", "-c", "user.email=eval@example.invalid", "commit", "-q", "-m", "fixture")
    return git(repo, "rev-parse", "HEAD")


def run_acceptance(python: str, repo: Path, path: Path) -> subprocess.CompletedProcess:
    return subprocess.run(
        [python, "-m", "pytest", "-q", "-p", "no:cacheprovider", str(path)],
        cwd=repo, env={**os.environ, "PYTHONPATH": str(repo), "PYTHONDONTWRITEBYTECODE": "1"},
        capture_output=True, text=True, timeout=60,
    )


def code_task(url: str, token: str, case: dict, timeout: int) -> str:
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "code_task", "arguments": {
        "task": case["task"], "mode": "patch",
        "files": case["allowed_files"],
        "file_contents": {p: c for p, c in case["files"].items()},
    }}}
    headers = {"content-type": "application/json", "accept": "application/json", "user-agent": "coding_eval"}
    if token:
        headers["authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        msg = json.loads(r.read())
    if "error" in msg:
        raise RuntimeError(msg["error"].get("message", str(msg["error"])))
    res = msg["result"]
    text = "\n".join(c.get("text", "") for c in res.get("content", []) if c.get("type") == "text")
    if res.get("isError"):
        raise RuntimeError(text[:500])
    return text


def extract_diff(text: str) -> str:
    m = re.search(r"```diff\n(.*?)```", text, re.S)
    return m.group(1) if m else ""


def evaluate(case: dict, work: Path, args) -> dict:
    repo = work / case["id"]
    before = prepare_repo(repo, case)
    acceptance_file = work / f"test_{case['id'].replace('-', '_')}.py"
    acceptance_file.write_text(case["acceptance"], encoding="utf-8")
    baseline = run_acceptance(args.python, repo, acceptance_file)
    if baseline.returncode != 1 or "FAILED " not in baseline.stdout:
        return {"id": case["id"], "passed": False, "fixture_error": (baseline.stdout + baseline.stderr)[-2000:]}

    started = time.monotonic()
    result = {"id": case["id"], "passed": False}
    try:
        reply = code_task(args.url, args.token, case, args.timeout)
    except Exception as e:  # noqa: BLE001 — 케이스 하나의 실패로 기록
        return {**result, "error": str(e), "duration_sec": round(time.monotonic() - started, 2)}
    result["duration_sec"] = round(time.monotonic() - started, 2)
    diff = extract_diff(reply)
    if not diff:
        return {**result, "error": "no diff", "reply": reply[-2000:]}
    try:
        git(repo, "apply", "--whitespace=nowarn", "-", stdin=diff)
    except RuntimeError as e:
        return {**result, "error": f"patch did not apply: {e}", "diff": diff[-2000:]}

    acceptance = run_acceptance(args.python, repo, acceptance_file)
    changed = set(git(repo, "diff", "--name-only", "--no-renames", before).splitlines())
    changed.update(git(repo, "ls-files", "--others", "--exclude-standard").splitlines())
    missing = sorted(set(case["required_files"]) - changed)
    unexpected = sorted(changed - set(case["allowed_files"]))
    return {
        **result,
        "passed": acceptance.returncode == 0 and not missing and not unexpected,
        "acceptance_passed": acceptance.returncode == 0,
        "missing_files": missing,
        "unexpected_files": unexpected,
        "changed_files": sorted(changed),
        "acceptance_output": (acceptance.stdout + acceptance.stderr)[-2000:],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--case", action="append", help="이 케이스 ID 만 실행 (여러 번 지정 가능)")
    parser.add_argument("--url", default="http://127.0.0.1:8010", help="yang-server 주소 (/mcp 는 자동으로 붙임)")
    parser.add_argument("--token", default=os.environ.get("YANG_TOKEN", ""), help="원격 서버일 때 접속 토큰")
    parser.add_argument("--python", default=sys.executable, help="수락 테스트(pytest)를 돌릴 파이썬")
    parser.add_argument("--timeout", type=int, default=600, help="케이스당 code_task 제한 시간(초)")
    args = parser.parse_args()
    if os.sep in args.python:
        args.python = str(Path(args.python).absolute())  # 케이스마다 임시 폴더에서 실행
    args.url = args.url.rstrip("/") + ("" if args.url.rstrip("/").endswith("/mcp") else "/mcp")
    cases = json.loads(Path(__file__).with_name("coding_cases.json").read_text(encoding="utf-8"))
    if args.case:
        unknown = set(args.case) - {c["id"] for c in cases}
        if unknown:
            parser.error(f"모르는 케이스: {', '.join(sorted(unknown))}")
        cases = [c for c in cases if c["id"] in args.case]
    if subprocess.run([args.python, "-c", "import pytest"], capture_output=True).returncode != 0:
        parser.error(f"{args.python} 에 pytest 가 없습니다 (pip install pytest 또는 --python 지정)")

    with TemporaryDirectory(prefix="yang-coding-eval-") as directory:
        work = Path(directory)
        results = []
        for case in cases:
            r = evaluate(case, work, args)
            print(f"{'PASS' if r['passed'] else 'FAIL'} {case['id']} ({r.get('duration_sec', 0)}s) {r.get('error', '')}", file=sys.stderr)
            results.append(r)
    print(json.dumps({"passed": sum(r["passed"] for r in results), "total": len(results), "cases": results},
                     ensure_ascii=False, indent=2))
    return 0 if all(r["passed"] for r in results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
