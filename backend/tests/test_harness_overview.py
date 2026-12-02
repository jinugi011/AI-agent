import json
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import harness_overview as ho
from app import security


def test_parse_harness_markdown_extracts_items_progress_and_meta():
    md = """# 주문 취소 하네스
원본 문서: docs/order-spec.md
테스트 명령: `pytest -q tests/test_cancel.py`

- [x] R1 본인 주문 취소
  - Given 본인 주문 When 취소 Then 상태 변경
  - 테스트: test_cancel_own_order 통과
- [ ] R2 배송 중 주문 취소 차단
  - Given 배송 중 주문 When 취소 Then 409 오류
"""
    parsed = ho.parse_harness_markdown(".yang/harness/order-cancel.md", md)
    assert parsed["title"] == "주문 취소 하네스"
    assert parsed["source"] == "docs/order-spec.md"
    assert parsed["test_command"] == "pytest -q tests/test_cancel.py"
    assert parsed["done"] == 1
    assert parsed["total"] == 2
    assert parsed["percent"] == 50
    assert parsed["status"] == "in_progress"
    assert parsed["items"][0]["id"] == "R1"
    assert parsed["items"][0]["done"] is True
    assert len(parsed["items"][0]["details"]) == 2
    assert parsed["items"][1]["id"] == "R2"
    assert parsed["items"][1]["done"] is False


def test_harness_overview_api_combines_local_jobs_remote_and_direction(monkeypatch, tmp_path):
    hdir = tmp_path / ".yang" / "harness"
    hdir.mkdir(parents=True)
    (hdir / "feature-a.md").write_text("# 기능 A\n- [x] R1 로그인\n- [ ] R2 로그아웃\n", encoding="utf-8")

    adir = tmp_path / ".agent" / "harness"
    adir.mkdir(parents=True)
    (adir / "requirements.json").write_text(
        json.dumps([{"id": "REQ-001", "title": "JWT 검증", "acceptance": ["만료 토큰 401"]}], ensure_ascii=False),
        encoding="utf-8",
    )

    repo_rec = SimpleNamespace(name="shop", path=str(tmp_path), profile="python-fastapi", language="python")
    repos = SimpleNamespace(list=lambda: [repo_rec])
    store = SimpleNamespace(project_methods=lambda p: "- indentation: 4 spaces", list_project_docs=lambda p, limit=80: [])
    pref = SimpleNamespace(id="p1", kind="constraint", scope="global", scope_value="", text="비밀값 평문 로깅 금지", applies_to=lambda *a: True)
    preferences = SimpleNamespace(list=lambda: [pref])
    fake_job = SimpleNamespace(
        id="job-1", repo="shop", task="결제 취소 구현", status="passed", branch="agent/cancel",
        commit="abc1234", iterations=2, changed_files=["app/cancel.py"], created_at="2026-12-02T10:00:00",
        harness={"requirements": [{"id": "REQ-1", "title": "취소 API", "acceptance": ["200 OK"]}]},
        last_test={"passed": True, "command": "pytest -q", "output": "1 passed"},
    )
    coding_agent = SimpleNamespace(jobs=SimpleNamespace(list=lambda limit=20: [fake_job]))

    monkeypatch.setattr(ho.remote, "list_projects", lambda: {})
    monkeypatch.setattr(ho.archinfo, "get", lambda p: "# shop 아키텍처\nController -> Service -> Repo")
    monkeypatch.setattr(ho.worklog, "recent", lambda p, n=8: [{"t": "2026-12-02T11:00:00", "request": "취소 추가", "summary": "완료", "files": ["app/cancel.py"]}])

    remote_tasks = [{
        "id": "r" * 32,
        "project": "shop",
        "mode": "harness",
        "status": "completed",
        "detail": "완료 · 변경 파일 1개",
        "task": "요구사항:\n- [ ] R1 쿠폰 적용\n- [ ] R2 할인 계산",
        "doc_refs": ["docs/coupon.md"],
        "report": {
            "summary": "쿠폰 적용 완료",
            "changed_files": [{"path": "app/coupon.py", "action": "created", "added": 20, "removed": 0, "diff": "+def apply(): pass", "content": "def apply(): pass"}],
            "test_results": [{"command": "pytest", "passed": True, "output": "2 passed"}],
        },
    }]

    app = FastAPI()
    app.include_router(ho.create_router(store, repos, preferences, coding_agent, lambda p, limit=20: remote_tasks))
    client = TestClient(app)

    res = client.get("/api/harness/overview", params={"project": "shop"})
    assert res.status_code == 200
    data = res.json()
    assert data["selected_project"] == "shop"
    assert len(data["pipeline"]) == 6
    assert data["summary"]["total_harnesses"] == 4
    assert data["summary"]["has_architecture"] is True
    assert data["summary"]["preference_count"] == 1
    assert "Controller -> Service" in data["direction"]["architecture"]
    assert len(data["direction"]["worklog"]) == 1
    assert security.remote_allowed("GET", "/api/harness/overview")
