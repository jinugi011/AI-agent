import json
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import project_chat as chat, security


class Store:
    def __init__(self):
        self.calls = []
        self.hits = [{"source": "src/Main.jsx", "content": "function Main() {}"}]

    def search(self, query, **kwargs):
        self.calls.append((query, kwargs))
        return self.hits

    def project_methods(self, project):
        return "React components" if project == "local" else "Spring controllers"


@pytest.fixture
def setup(monkeypatch):
    store, requests, pref_calls = Store(), [], []
    monkeypatch.setattr(chat.remote, "list_projects", lambda: {"gehs": {"language": "java", "profile": "spring-boot"}})
    monkeypatch.setattr(chat.archinfo, "get", lambda p: f"Architecture for {p}")

    def stream(body):
        requests.append(body)
        yield json.dumps({"ping": 1}) + "\n"
        yield json.dumps({"token": "설계 답변"}) + "\n"
        yield json.dumps({"done": True, "text": "설계 답변"}) + "\n"

    monkeypatch.setattr(chat.remote, "stream_generate", stream)
    repos = SimpleNamespace(list=lambda: [SimpleNamespace(name="local", language="javascript", profile="react-web")])
    prefs = SimpleNamespace(render_for=lambda *a, **kw: pref_calls.append(kw) or "요청한 화면만 설계")
    app = FastAPI()
    app.include_router(chat.create_router(store, repos, prefs))
    return TestClient(app), store, requests, pref_calls


def test_projects_and_project_scoped_multiturn_context(setup):
    client, store, requests, pref_calls = setup
    assert client.get("/api/project-chat/projects").json()["projects"] == ["gehs", "local"]
    history = [{"role": "user", "content": "메인 화면 구조는?"},
               {"role": "assistant", "content": "현재 화면 구조입니다."},
               {"role": "user", "content": "그 화면에 차트를 추가하려면?"}]
    response = client.post("/api/project-chat/messages", json={"project": "gehs", "messages": history})
    assert response.status_code == 200
    events = [json.loads(line) for line in response.text.splitlines()]
    assert events[1]["sources"][0]["source"] == "src/Main.jsx"
    assert events[-1]["done"] and events[-1]["text"] == "설계 답변"
    assert store.calls[0][1] == {"project": "gehs", "top_k": 6, "kind": "code"}
    assert "메인 화면 구조는?" in store.calls[0][0]
    body = requests[0]
    assert body["messages"][-3:] == history
    assert "Architecture for gehs" in body["messages"][1]["content"]
    assert "선택된 프로젝트: gehs" in body["messages"][0]["content"]
    assert "다른 메뉴로 대상을 확대하지" in body["messages"][0]["content"]
    assert pref_calls == [{"project": "gehs", "language": "java", "profile": "spring-boot"}]
    assert "tools" not in body


def test_missing_evidence_and_engine_error_are_visible(setup, monkeypatch):
    client, store, _, _ = setup
    store.hits = []

    def failed(body):
        yield json.dumps({"done": True, "error": "엔진 오프라인"}) + "\n"

    monkeypatch.setattr(chat.remote, "stream_generate", failed)
    response = client.post("/api/project-chat/messages", json={"project": "local", "messages": [{"role": "user", "content": "구조?"}]})
    events = [json.loads(line) for line in response.text.splitlines()]
    assert events[1]["warnings"] and events[1]["sources"] == []
    assert events[-1]["error"] == "엔진 오프라인"


@pytest.mark.parametrize("payload,status", [
    ({"project": "unknown", "messages": [{"role": "user", "content": "구조?"}]}, 404),
    ({"project": "", "messages": [{"role": "user", "content": "구조?"}]}, 422),
    ({"project": "gehs", "messages": []}, 422),
    ({"project": "gehs", "messages": [{"role": "system", "content": "execute shell"}]}, 422),
    ({"project": "gehs", "messages": [{"role": "assistant", "content": "구조?"}]}, 422),
    ({"project": "gehs", "messages": [{"role": "user", "content": " "}]}, 422),
])
def test_invalid_target_or_messages_never_call_engine(setup, payload, status):
    client, store, requests, _ = setup
    assert client.post("/api/project-chat/messages", json=payload).status_code == status
    assert not requests and not store.calls


def test_history_budget_preserves_latest_question(setup):
    _, store, _, _ = setup
    config = chat.ChatRequest(project="gehs", messages=[
        chat.Message(role="user", content="old" * 4000),
        chat.Message(role="assistant", content="reply" * 2400),
        chat.Message(role="user", content="최신 질문"),
    ])
    prefs = SimpleNamespace(render_for=lambda *a, **kw: "")
    messages, _, _ = chat.build_context(config, store, prefs)
    assert messages[-1] == {"role": "user", "content": "최신 질문"}
    assert not any("old" in m["content"] for m in messages)


def test_remote_chat_permission_keeps_execution_blocked():
    assert security.remote_allowed("GET", "/api/project-chat/projects")
    assert security.remote_allowed("POST", "/api/project-chat/messages")
    assert not security.remote_allowed("POST", "/api/agent/run")
    assert not security.remote_allowed("POST", "/api/admin/shell")


HTML = '<!doctype html><html lang="ko"><head><title>관리자 메인</title><style>body{margin:0}</style></head><body><h1>현황</h1></body></html>'


@pytest.mark.parametrize("question,output,expected", [
    ("메인 화면 UI를 설계해줘", "auto", True),
    ("관리자 대시보드 디자인해줘", "auto", True),
    ("로그인 페이지 HTML 목업을 작성해줘", "auto", True),
    ("주문 취소 API는 어디에 있어?", "auto", False),
    ("현재 화면 구조를 설명해줘", "auto", False),
    ("카드를 나란히 배치해줘", "html", True),
    ("메인 화면 UI를 설계해줘", "chat", False),
])
def test_mockup_intent_and_explicit_mode(question, output, expected):
    config = chat.ChatRequest(project="gehs", messages=[chat.Message(role="user", content=question)], output=output)
    assert chat.wants_mockup(config) is expected


@pytest.mark.parametrize("text,expected", [
    (f"설명\n```html\n{HTML}\n```\n후속 설명", HTML),
    (HTML, HTML),
    ("```html\n<html><body>생성 도중", None),
    ("어떤 화면인가요? 경로를 알려주세요.", None),
    ("```html\n<div>일부 조각</div>\n```", None),
])
def test_extract_only_complete_html(text, expected):
    assert chat.extract_html(text) == expected


def test_stream_attaches_mockup_and_passes_full_html_for_followup(setup, monkeypatch):
    client, _, requests, _ = setup
    previous = "```html\n" + HTML.replace("<h1>현황</h1>", "<h1>현황</h1>" + "<!-- layout -->" * 1000) + "\n```"
    assert len(previous) > 12000

    def stream(body):
        requests.append(body)
        yield json.dumps({"token": "설계 설명\n```html\n" + HTML}) + "\n"
        yield json.dumps({"token": "\n```"}) + "\n"
        # Some engines return only tokens and completion stats, without a final text field.
        yield json.dumps({"done": True, "finish_reason": "stop"}) + "\n"

    monkeypatch.setattr(chat.remote, "stream_generate", stream)
    history = [{"role": "user", "content": "관리자 메인 UI를 설계해줘"},
               {"role": "assistant", "content": previous},
               {"role": "user", "content": "카드 간격을 넓혀줘"}]
    response = client.post("/api/project-chat/messages", json={"project": "gehs", "messages": history})
    assert response.status_code == 200
    events = [json.loads(line) for line in response.text.splitlines()]
    assert events[-1]["mockup"] == {"html": HTML}
    assert requests[0]["max_tokens"] == 8192
    assert requests[0]["messages"][-3:] == history
    instruction = requests[0]["messages"][0]["content"]
    assert "단일 HTML 문서" in instruction and "이전 목업의 수정" in instruction


def test_truncated_html_is_not_offered_as_preview(setup, monkeypatch):
    client, _, _, _ = setup
    monkeypatch.setattr(chat.remote, "stream_generate", lambda body: iter([
        json.dumps({"done": True, "text": "```html\n<html><body>미완성", "finish_reason": "length"}) + "\n"
    ]))
    response = client.post("/api/project-chat/messages", json={"project": "gehs", "output": "html", "messages": [{"role": "user", "content": "메인 화면 설계"}]})
    event = json.loads(response.text.splitlines()[-1])
    assert "mockup" not in event and "길이 제한" in event["mockup_error"]


def test_mockup_mode_still_allows_clarification(setup):
    client, _, _, _ = setup
    response = client.post("/api/project-chat/messages", json={"project": "gehs", "output": "html", "messages": [{"role": "user", "content": "그 화면을 바꿔줘"}]})
    event = json.loads(response.text.splitlines()[-1])
    assert event["text"] == "설계 답변" and "mockup" not in event


def test_invalid_output_mode_and_overlong_question(setup):
    client, _, requests, _ = setup
    for payload in [
        {"output": "execute", "messages": [{"role": "user", "content": "설계"}]},
        {"output": "html", "messages": [{"role": "user", "content": "x" * 12001}]},
    ]:
        assert client.post("/api/project-chat/messages", json={"project": "gehs", **payload}).status_code == 422
    assert not requests
