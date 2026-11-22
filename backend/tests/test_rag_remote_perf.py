"""하이브리드 검색 재순위 · 원격 스트림 토큰 묶음 · gzip 요청 본문."""
import gzip
import json
import queue

import numpy as np
from fastapi.testclient import TestClient

from app import remote
from app.vector_store import CodeVectorStore, _collection_suffix, keyword_score, query_terms


def test_query_terms_splits_identifiers_and_strips_korean_particles():
    terms = query_terms("CartButton 옆의 장바구니를 없애줘 user_name")
    assert "cartbutton" in terms and "cart" in terms and "button" in terms
    assert "장바구니" in terms  # 조사 '를' 제거
    assert "user_name" in terms and "user" in terms and "name" in terms


def test_collection_suffix_per_model():
    assert _collection_suffix("sentence-transformers/all-MiniLM-L6-v2") == ""
    assert _collection_suffix("intfloat/multilingual-e5-base") == "__multilingual-e5-base"


class FlatStore(CodeVectorStore):
    """모든 문서의 벡터 점수가 같다 → 순위는 키워드로만 갈린다"""

    def __init__(self):
        self.qdrant_client = None
        self.collection_name = "code"
        self._memory = {}

    def embed(self, texts, query=False):
        return np.ones((len(texts), 4)) / 2


def test_search_reranks_by_keywords():
    s = FlatStore()
    s.upsert("code", [
        {"id_key": "a", "text": "a", "payload": {"project": "p", "kind": "code", "source": "lib/home.dart", "content": "class Home {}"}},
        {"id_key": "b", "text": "b", "payload": {"project": "p", "kind": "code", "source": "lib/header.tsx", "content": "<Link>장바구니</Link><ThemeToggle/>"}},
        {"id_key": "c", "text": "c", "payload": {"project": "p", "kind": "code", "source": "lib/misc.py", "content": "x = 1"}},
    ])
    hits = s.search("장바구니 옆 ThemeToggle 버튼 지워줘", top_k=2, project="p")
    assert hits[0]["source"] == "lib/header.tsx"
    assert keyword_score(["a", "b"], "A only") == 0.5


def test_coalesce_merges_tokens_until_non_token():
    q: "queue.Queue" = queue.Queue()
    for t in ["b", "c"]:
        q.put(json.dumps({"token": t}))
    q.put(json.dumps({"done": True, "completion_tokens": 3}))
    lines, ended = remote._coalesce(json.dumps({"token": "a"}), q)
    assert json.loads(lines[0]) == {"token": "abc"}
    assert json.loads(lines[1])["done"] is True and not ended


def test_coalesce_passes_ping_and_end():
    q: "queue.Queue" = queue.Queue()
    lines, ended = remote._coalesce(json.dumps({"ping": 1}), q)
    assert lines == [json.dumps({"ping": 1})] and not ended
    q.put(None)
    lines, ended = remote._coalesce(json.dumps({"token": "x"}), q)
    assert json.loads(lines[0]) == {"token": "x"} and ended


def test_gzip_request_body_is_decoded():
    from fastapi import FastAPI, Request

    from app.main import GzipRequestMiddleware

    mini = FastAPI()
    mini.add_middleware(GzipRequestMiddleware)

    @mini.post("/echo")
    async def echo(request: Request):
        return await request.json()

    client = TestClient(mini)
    payload = {"messages": [{"role": "user", "content": "장바구니 버튼 " * 200}]}
    body = gzip.compress(json.dumps(payload).encode())
    r = client.post("/echo", content=body, headers={"Content-Type": "application/json", "Content-Encoding": "gzip"})
    assert r.status_code == 200 and r.json() == payload
    plain = client.post("/echo", json={"a": 1})
    assert plain.json() == {"a": 1}
    bad = client.post("/echo", content=b"not-gzip", headers={"Content-Type": "application/json", "Content-Encoding": "gzip"})
    assert bad.status_code == 400


def test_chunk_code_splits_at_definitions_with_overlap_and_symbols():
    from app.vector_store import CHUNK_OVERLAP, chunk_code

    src = "\n".join(f"def f{i}():\n" + "    x = 1\n" * 20 for i in range(10))
    chunks = chunk_code(src)
    assert len(chunks) > 1
    first, syms = chunks[0]
    assert "f0" in syms and first.startswith("def f0")
    lines = src.splitlines()
    n0 = len(first.split("\n"))
    assert chunks[1][0].split("\n")[:CHUNK_OVERLAP] == lines[n0 - CHUNK_OVERLAP:n0]  # 앞 청크 끝 8줄과 겹침
    assert chunk_code("# 제목\n본문", markdown=True)[0][1] == ["제목"]


def test_rewrite_query_only_for_vague(monkeypatch):
    from app import main

    calls = []
    monkeypatch.setattr(main.llm_client, "chat", lambda *a, **k: calls.append(1) or type("R", (), {"text": "Header 테마 토글 버튼"})())
    assert main.rewrite_query("로그인 화면에 비밀번호 입력칸 추가해줘", ["장바구니 버튼"]) == "로그인 화면에 비밀번호 입력칸 추가해줘"
    assert main.rewrite_query("그거 없애줘", []) == "그거 없애줘"
    assert main.rewrite_query("그거 없애줘", ["헤더의 낮/밤 버튼"]).startswith("Header 테마 토글 버튼")
    assert len(calls) == 1
