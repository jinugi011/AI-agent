"""Run the server coding agent against isolated repositories and independent tests."""
from __future__ import annotations

import argparse
from contextlib import redirect_stdout
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.coding_agent import CodingAgent, Job
from app.config import settings
from app.preferences import PreferenceStore
from app.repo_manager import RepoManager, run_git
from app.vector_store import CodeVectorStore


def prepare_repo(repo: Path, case: dict) -> str:
    repo.mkdir()
    for relative, content in {".gitignore": "__pycache__/\n.pytest_cache/\n", "requirements.txt": "pytest\n", **case["files"]}.items():
        file = repo / relative
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(content, encoding="utf-8")
    run_git(repo, "init", "-b", "main")
    run_git(repo, "config", "user.name", "Coding Evaluation")
    run_git(repo, "config", "user.email", "eval@example.invalid")
    run_git(repo, "add", "-A")
    run_git(repo, "commit", "-m", "Fixture")
    return run_git(repo, "rev-parse", "HEAD")


def run_acceptance(repo: Path, path: Path) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", str(path)],
        cwd=repo,
        env={**os.environ, "PYTHONPATH": str(repo), "PYTHONDONTWRITEBYTECODE": "1"},
        capture_output=True, text=True, timeout=60,
    )


def evaluate(case: dict, work: Path, agent: CodingAgent, iterations: int) -> dict:
    repo = work / case["id"]
    before = prepare_repo(repo, case)
    acceptance_file = work / f"test_{case['id'].replace('-', '_')}.py"
    acceptance_file.write_text(case["acceptance"], encoding="utf-8")
    baseline = run_acceptance(repo, acceptance_file)
    if baseline.returncode != 1 or "FAILED " not in baseline.stdout:
        return {"id": case["id"], "passed": False, "fixture_error": (baseline.stdout + baseline.stderr)[-2000:]}

    started = time.monotonic()
    agent.repos.connect(str(repo), profile="python-fastapi")
    job = Job(repo=repo.name, task=case["task"])
    agent._run_safe(job, iterations)
    acceptance = run_acceptance(repo, acceptance_file)
    changed = set(run_git(repo, "diff", "--name-only", "--no-renames", before).splitlines())
    changed.update(run_git(repo, "ls-files", "--others", "--exclude-standard").splitlines())
    production = {f for f in changed if not f.startswith((".agent/harness/", "tests/agent_harness/"))}
    missing = sorted(set(case["required_files"]) - production)
    unexpected = sorted(production - set(case["allowed_files"]))
    return {
        "id": case["id"],
        "passed": job.status == "passed" and acceptance.returncode == 0 and not missing and not unexpected,
        "agent_status": job.status,
        "acceptance_passed": acceptance.returncode == 0,
        "missing_files": missing,
        "unexpected_files": unexpected,
        "changed_files": sorted(changed),
        "test_fixes": len(job.test_fixes),
        "iterations": job.iterations,
        "duration_sec": round(time.monotonic() - started, 2),
        "last_log": job.logs[-1]["message"] if job.logs else "",
        "acceptance_output": (acceptance.stdout + acceptance.stderr)[-2000:],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--case", action="append", help="Run only these case IDs")
    parser.add_argument("--iterations", type=int, default=settings.max_iterations)
    args = parser.parse_args()
    cases = json.loads(Path(__file__).with_name("coding_cases.json").read_text(encoding="utf-8"))
    if args.case:
        unknown = set(args.case) - {case["id"] for case in cases}
        if unknown:
            parser.error(f"Unknown case IDs: {', '.join(sorted(unknown))}")
        cases = [case for case in cases if case["id"] in args.case]
    if args.iterations < 1:
        parser.error("--iterations must be at least 1")

    with TemporaryDirectory(prefix="yang-coding-eval-") as directory, redirect_stdout(sys.stderr):
        work = Path(directory)
        settings.state_dir = str(work / "state")
        settings.vector_backend = "memory"
        store = CodeVectorStore()
        agent = CodingAgent(store, RepoManager(store), PreferenceStore())
        results = [evaluate(case, work, agent, args.iterations) for case in cases]
    print(json.dumps({"passed": sum(result["passed"] for result in results), "total": len(results), "cases": results},
                     ensure_ascii=False, indent=2))
    return 0 if all(result["passed"] for result in results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
