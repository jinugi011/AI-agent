"""NAS 문서 폴더 → 첨부 컬렉션 동기화 (추가 · 변경 · 삭제 · 공통 문서 · 오피스 변환)"""
import io
import os
import time

import numpy as np

from app import attachments, nasdocs
from app.vector_store import CodeVectorStore


class FakeStore(CodeVectorStore):
    def __init__(self):
        self.base_dir = None
        self._model = None
        self.qdrant_client = None
        self.collection_name = "code"
        self._memory = {}

    def embed(self, texts, query=False):
        return np.ones((len(texts), 4)) / 2


def _docx(text):
    import docx
    d = docx.Document()
    d.add_heading("작업허가 절차", 1)
    d.add_paragraph(text)
    buf = io.BytesIO()
    d.save(buf)
    return buf.getvalue()


def test_office_to_text():
    t = nasdocs.office_to_text("a.docx", _docx("화기작업은 PTW 승인 후 진행"))
    assert "## 작업허가 절차" in t and "화기작업은 PTW 승인 후 진행" in t
    import openpyxl
    wb = openpyxl.Workbook()
    wb.active.append(["코드", "이름"])
    wb.active.append(["PTW01", "화기작업"])
    buf = io.BytesIO()
    wb.save(buf)
    assert "| PTW01 | 화기작업 |" in nasdocs.office_to_text("b.xlsx", buf.getvalue())


def test_sync_add_update_remove_and_common(tmp_path, monkeypatch):
    monkeypatch.setattr(attachments, "ATT_DIR", tmp_path / "att")
    (tmp_path / "att").mkdir()
    monkeypatch.setattr(nasdocs, "STATE_FILE", tmp_path / "state.json")
    docs = tmp_path / "docs"
    (docs / "gehs").mkdir(parents=True)
    (docs / "공통").mkdir()
    (docs / "gehs" / "작업허가.docx").write_bytes(_docx("화기작업 승인"))
    (docs / "공통" / "규칙.md").write_text("# 코딩 규칙\n변수명은 camelCase\n", encoding="utf-8")
    (docs / "~$임시.docx").write_bytes(b"x")
    (docs / ".DS_Store").write_bytes(b"x")
    s = FakeStore()

    r = nasdocs.sync(s, docs)
    assert r["added"] == 2 and not r["failed"]
    metas = {m["nas_path"]: m for m in attachments.list_all()}
    assert metas["gehs/작업허가.docx"]["project"] == "gehs" and metas["gehs/작업허가.docx"]["name"].endswith(".docx.md")
    assert metas["공통/규칙.md"]["project"] == attachments.COMMON_PROJECT
    # gehs 검색에 공통 문서도 함께 나온다
    srcs = {h["source"] for h in attachments.search(s, "규칙", project="gehs", top_k=6)}
    assert "규칙.md" in srcs and "작업허가.docx.md" in srcs

    assert nasdocs.sync(s, docs)["unchanged"] == 2  # 그대로면 다시 안 함
    f = docs / "공통" / "규칙.md"
    f.write_text("# 코딩 규칙\n변수명은 snake_case\n", encoding="utf-8")
    os.utime(f, (time.time() + 10, time.time() + 10))
    (docs / "gehs" / "작업허가.docx").unlink()
    r = nasdocs.sync(s, docs)
    assert r["updated"] == 1 and r["removed"] == 1
    assert [m["nas_path"] for m in attachments.list_all()] == ["공통/규칙.md"]
    assert "snake_case" in attachments.get(attachments.list_all()[0]["id"])["content"]
