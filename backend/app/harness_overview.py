"""하네스 시각화 및 방향성 요약 API.

웹의 '하네스 상세' 페이지에서 하네스 동작 파이프라인, 프로젝트별 체크리스트 진행률,
서버/원격 하네스 실행 기록, 그리고 현재 코딩 방향성(아키텍처·제약·코딩 방법·작업 이력)을
한눈에 확인할 수 있도록 데이터를 수집·정리한다.
"""
from __future__ import annotations

import json
import re
from dataclasses import asdict, is_dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from fastapi import APIRouter

from . import archinfo, remote, worklog

HARNESS_PIPELINE: List[Dict[str, Any]] = [
    {
        "step": 1,
        "key": "intake",
        "title": "요구사항 · 문서 수집",
        "subtitle": "원격 URL · 로컬 경로 · 자연어 목표",
        "summary": "사용자의 자연어 수정사항/추가기능과 원격 URL·로컬 경로·첨부 문서를 수집하고 프로젝트 코드와 아키텍처 문서를 결합합니다.",
        "artifacts": ["LangChain doc_paths / doc_files", "webtools.fetch", "vector_store.read_source"],
        "module": "backend/app/langchain_builder.py",
    },
    {
        "step": 2,
        "key": "spec",
        "title": "요구사항 분해 · 체크리스트",
        "subtitle": "R1, R2… + Given/When/Then",
        "summary": "목표와 참고 문서를 검증 가능한 요구사항(R1, R2…)과 수용 기준(Given/When/Then), 경계·실패 조건으로 나누어 하네스 체크리스트를 생성합니다.",
        "artifacts": [".yang/harness/*.md", ".agent/harness/requirements.json"],
        "module": "vscode-extension/src/harnesskit.ts · backend/app/harness.py",
    },
    {
        "step": 3,
        "key": "red",
        "title": "테스트 우선 작성 (Red)",
        "subtitle": "기존 테스트 스타일 준수 · 실패 먼저 확인",
        "summary": "구현 전에 프로젝트의 기존 테스트 패턴에 맞춰 결정적 단위/통합 테스트를 먼저 작성하고, 기대값 불일치 실패(Red)를 확인합니다.",
        "artifacts": ["tests/agent_harness/*", "RUN 테스트 명령"],
        "module": "backend/app/harness.py · vscode-extension/src/harnesskit.ts",
    },
    {
        "step": 4,
        "key": "implement",
        "title": "최소 구현 · 영향 범위 추적",
        "subtitle": "READ 후 EDIT · 사용처 자동 탐지",
        "summary": "기존 파일을 READ로 확인한 뒤 EDIT로 필요한 부분만 수정하며, 공개 함수·DTO·API 시그니처가 바뀌면 사용처 파일을 자동으로 추적해 함께 맞춥니다.",
        "artifacts": ["EDIT SEARCH/REPLACE", "Impact 사용처 분석"],
        "module": "vscode-extension/src/agent.ts · impact.ts",
    },
    {
        "step": 5,
        "key": "verify",
        "title": "자동 검사 · 테스트 통과 (Green)",
        "subtitle": "IDE 진단 + 정적 검사 + 완료 관문",
        "summary": "파일 수정 직후 IDE 진단·문법·타입·리소스 경로 검사를 자동 실행하고, 완료 관문(finishGate)이 남은 오류·임시 로그·미검증을 차단한 뒤 전체 테스트 통과를 확인합니다.",
        "artifacts": ["CHECK 자동 검사", "RUN/PLAY 검증", "finishGate 완료 관문"],
        "module": "vscode-extension/src/debugRunner.ts · agent.ts",
    },
    {
        "step": 6,
        "key": "report",
        "title": "체크리스트 갱신 · Diff 상세 보고",
        "subtitle": "[x] 완료 기록 + 파일별 변경점/코드 보고",
        "summary": "통과한 요구사항을 [x]로 갱신하고, 변경된 파일별 Unified Diff·코딩된 전체 내용·테스트 결과를 웹과 작업 이력(worklog)에 상세 보고합니다.",
        "artifacts": ["ExecutionReport (Diff + 코드)", "worklog/*.jsonl"],
        "module": "backend/app/remote_tasks.py · frontend/src/RemoteDispatch.jsx",
    },
]

CHECK_RE = re.compile(r"^\s*[-*]\s+\[([ xX])\]\s+(.+)$")
TEST_CMD_RE = re.compile(r"(?:테스트\s*명령|test\s*command)\s*[:：]\s*`?([^`\n]+)`?", re.I)
SOURCE_RE = re.compile(r"(?:원본\s*문서|참고\s*문서|source)\s*[:：]\s*`?([^`\n]+)`?", re.I)
REQ_ID_RE = re.compile(r"\b(R\d+|REQ-\d+)\b", re.I)


def parse_harness_markdown(path: str, content: str, origin: str = "workspace") -> Dict[str, Any]:
    """하네스 체크리스트 마크다운(.yang/harness/*.md 등)을 구조화해 반환한다."""
    lines = content.splitlines()
    title = Path(path).stem
    for line in lines[:12]:
        s = line.strip()
        if s.startswith("#"):
            title = s.lstrip("#").strip() or title
            break

    test_cmd = ""
    source_doc = ""
    for line in lines[:25]:
        if not test_cmd:
            m = TEST_CMD_RE.search(line)
            if m:
                test_cmd = m.group(1).strip()
        if not source_doc:
            m = SOURCE_RE.search(line)
            if m:
                source_doc = m.group(1).strip()

    items: List[Dict[str, Any]] = []
    for line in lines:
        m = CHECK_RE.match(line)
        if m:
            done = m.group(1).lower() == "x"
            text = m.group(2).strip()
            rid = REQ_ID_RE.search(text)
            items.append({
                "id": rid.group(1).upper() if rid else f"R{len(items) + 1}",
                "text": text,
                "done": done,
                "details": [],
            })
        elif items and (line.startswith("  ") or line.startswith("\t")) and line.strip():
            if len(items[-1]["details"]) < 8:
                items[-1]["details"].append(line.strip())

    done_count = sum(1 for it in items if it["done"])
    total = len(items)
    percent = round((done_count / total) * 100) if total else 0
    return {
        "id": f"md:{path}",
        "kind": "checklist",
        "origin": origin,
        "path": path,
        "title": title,
        "source": source_doc,
        "test_command": test_cmd,
        "done": done_count,
        "total": total,
        "percent": percent,
        "status": "completed" if total > 0 and done_count == total else ("in_progress" if done_count > 0 else "pending"),
        "items": items[:80],
        "raw": content[:24000],
    }


def _collect_local_harnesses(repo_root: Path) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    yang_harness = repo_root / ".yang" / "harness"
    if yang_harness.is_dir():
        for f in sorted(yang_harness.glob("*.md"), key=lambda p: p.stat().st_mtime, reverse=True)[:20]:
            try:
                text = f.read_text(encoding="utf-8", errors="replace")
                rel = f.relative_to(repo_root).as_posix()
                out.append(parse_harness_markdown(rel, text, origin="local_workspace"))
            except OSError:
                continue

    plan = repo_root / ".yang" / "project-plan.md"
    if plan.is_file():
        try:
            text = plan.read_text(encoding="utf-8", errors="replace")
            item = parse_harness_markdown(".yang/project-plan.md", text, origin="project_plan")
            item["kind"] = "plan"
            out.append(item)
        except OSError:
            pass

    req_json = repo_root / ".agent" / "harness" / "requirements.json"
    if req_json.is_file():
        try:
            reqs = json.loads(req_json.read_text(encoding="utf-8"))
            if isinstance(reqs, list) and reqs:
                items = [
                    {
                        "id": str(r.get("id", f"REQ-{i+1}")),
                        "text": str(r.get("title", "")),
                        "done": False,
                        "details": [str(a) for a in (r.get("acceptance") or [])[:6]],
                    }
                    for i, r in enumerate(reqs) if isinstance(r, dict)
                ]
                out.append({
                    "id": "agent:requirements",
                    "kind": "agent_requirements",
                    "origin": "server_harness",
                    "path": ".agent/harness/requirements.json",
                    "title": f"서버 하네스 요구사항 ({len(items)}개)",
                    "source": ".agent/harness/tasks.md",
                    "test_command": "",
                    "done": 0,
                    "total": len(items),
                    "percent": 0,
                    "status": "active",
                    "items": items,
                    "raw": json.dumps(reqs, ensure_ascii=False, indent=2)[:24000],
                })
        except (OSError, ValueError):
            pass
    return out


def _collect_indexed_harnesses(store, project: str, existing_paths: set[str]) -> List[Dict[str, Any]]:
    if not project or not hasattr(store, "list_project_docs") or not hasattr(store, "read_source"):
        return []
    out: List[Dict[str, Any]] = []
    # list_project_docs 는 .yang/ 를 제외하므로 read_source 로 대표 경로를 확인하거나 별도 스캔
    candidates: List[str] = []
    for doc in store.list_project_docs(project, limit=80):
        if "harness" in doc.lower() or "requirement" in doc.lower() or "spec" in doc.lower():
            candidates.append(doc)
    for rel in candidates[:10]:
        if rel in existing_paths:
            continue
        hit = store.read_source(project, rel, max_chars=20000)
        if not hit:
            continue
        matched, text = hit
        parsed = parse_harness_markdown(matched, text, origin="indexed_doc")
        if parsed["total"] >= 2:
            out.append(parsed)
    return out


def _job_to_harness_card(job) -> Dict[str, Any]:
    reqs = (job.harness or {}).get("requirements") or []
    passed = job.status == "passed"
    items = [
        {
            "id": str(r.get("id", f"REQ-{i+1}")),
            "text": str(r.get("title", "")),
            "done": passed,
            "details": [str(a) for a in (r.get("acceptance") or [])[:5]],
        }
        for i, r in enumerate(reqs) if isinstance(r, dict)
    ]
    done = len(items) if passed else 0
    total = len(items)
    return {
        "id": f"job:{job.id}",
        "kind": "server_job",
        "origin": "server_coding_agent",
        "path": job.branch or f"job/{job.id}",
        "title": (job.task.strip().splitlines()[0][:80] if job.task else job.id),
        "source": f"서버 하네스 작업 ({job.created_at})",
        "test_command": (job.last_test or {}).get("command", ""),
        "done": done,
        "total": total,
        "percent": 100 if passed and total else (0 if total else (100 if passed else 0)),
        "status": job.status,
        "branch": job.branch,
        "commit": job.commit,
        "iterations": job.iterations,
        "changed_files": job.changed_files,
        "test_output": (job.last_test or {}).get("output", "")[-3000:],
        "test_passed": bool((job.last_test or {}).get("passed")),
        "items": items,
        "raw": job.task,
    }


def _remote_task_to_harness_card(task: Dict[str, Any]) -> Dict[str, Any]:
    raw_task = str(task.get("task", ""))
    parsed = parse_harness_markdown(f"remote-task/{task.get('id', '')[:8]}", raw_task, origin="remote_ide")
    report = task.get("report") or {}
    changed = report.get("changed_files") or []
    tests = report.get("test_results") or []
    if task.get("status") == "completed" and parsed["total"] > 0 and parsed["done"] == 0:
        # 원격 IDE 실행이 완료됐으나 체크리스트 원문은 실행 전 텍스트인 경우 상태 표시
        parsed["status"] = "completed"
    else:
        parsed["status"] = task.get("status", parsed["status"])
    first_line = next((l.strip() for l in raw_task.splitlines() if l.strip() and not l.strip().startswith("요구사항:")), "원격 작업")
    parsed.update({
        "id": f"remote:{task.get('id')}",
        "kind": "remote_task",
        "mode": task.get("mode", "harness"),
        "title": first_line[:80],
        "source": ", ".join(task.get("doc_refs") or []) or "원격 LangChain 전달",
        "detail": task.get("detail", ""),
        "doc_refs": task.get("doc_refs") or [],
        "report": report if report else None,
        "changed_count": len(changed),
        "tests_passed": sum(1 for t in tests if t.get("passed")),
        "tests_total": len(tests),
    })
    return parsed


def create_router(
    store,
    repos,
    preferences,
    coding_agent,
    snapshot_remote_tasks: Optional[Callable[[str, int], List[Dict[str, Any]]]] = None,
):
    router = APIRouter(prefix="/api/harness", tags=["harness"])

    @router.get("/overview")
    def overview(project: str = ""):
        local_repos = {r.name: r for r in repos.list()}
        remote_projects = remote.list_projects()
        all_names = sorted(set(local_repos) | set(remote_projects))
        selected = project.strip() if project.strip() in all_names else (all_names[0] if all_names else "")

        meta: Dict[str, Any] = {}
        repo_path: Optional[Path] = None
        if selected in local_repos:
            r = local_repos[selected]
            meta = asdict(r) if is_dataclass(r) else dict(vars(r))
            meta["remote"] = False
            repo_path = Path(r.path)
        elif selected in remote_projects:
            meta = dict(remote_projects[selected])
            meta["remote"] = True

        harnesses: List[Dict[str, Any]] = []
        if repo_path and repo_path.is_dir():
            harnesses.extend(_collect_local_harnesses(repo_path))

        seen_paths = {h["path"] for h in harnesses}
        if selected:
            harnesses.extend(_collect_indexed_harnesses(store, selected, seen_paths))

        for job in coding_agent.jobs.list(limit=20):
            if not selected or job.repo == selected:
                harnesses.append(_job_to_harness_card(job))

        if snapshot_remote_tasks is not None:
            for t in snapshot_remote_tasks(selected, 20):
                harnesses.append(_remote_task_to_harness_card(t))

        lang = str(meta.get("language", ""))
        prof = str(meta.get("profile", ""))
        pref_items = [
            {"id": p.id, "kind": p.kind, "scope": p.scope, "scope_value": p.scope_value, "text": p.text}
            for p in preferences.list()
            if p.applies_to(selected, lang, prof)
        ]

        total_items = sum(h.get("total", 0) for h in harnesses)
        done_items = sum(h.get("done", 0) for h in harnesses)
        completed_runs = sum(1 for h in harnesses if h.get("status") in {"passed", "completed"})
        active_runs = sum(1 for h in harnesses if h.get("status") in {"running", "queued", "in_progress", "pending", "offered"})

        return {
            "projects": all_names,
            "selected_project": selected,
            "project_meta": meta,
            "pipeline": HARNESS_PIPELINE,
            "summary": {
                "total_harnesses": len(harnesses),
                "total_items": total_items,
                "done_items": done_items,
                "completion_rate": round((done_items / total_items) * 100) if total_items else 0,
                "completed_runs": completed_runs,
                "active_runs": active_runs,
                "has_architecture": bool(selected and archinfo.get(selected)),
                "preference_count": len(pref_items),
            },
            "harnesses": harnesses,
            "direction": {
                "architecture": (archinfo.get(selected) or "") if selected else "",
                "methods": (store.project_methods(selected) or "") if selected else "",
                "preferences": pref_items,
                "worklog": worklog.recent(selected, 8) if selected else [],
            },
        }

    return router
