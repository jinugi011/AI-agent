"""NAS 문서 폴더 → RAG 자동 색인.

NAS 의 에이전트 전용 폴더(예: /Volumes/<공유>/ai-agent/docs)에 문서를 넣으면 주기적으로 새로 들어오거나 바뀐 파일만
첨부 문서 컬렉션에 색인한다 (지운 파일은 색인에서도 지움).

    docs/gehs/산업안전보건법.pdf     → 프로젝트 'gehs' 문서
    docs/gehs_mobile/화면설계.docx   → 프로젝트 'gehs_mobile' 문서
    docs/공통/코딩규칙.md            → 모든 프로젝트 검색에 함께 나옴 (project '_common')

지원: PDF · MD/텍스트/코드 · 이미지(비전 모델) · DOCX · XLSX · PPTX
"""
from __future__ import annotations

import io
import json
import os
import threading
import time
from pathlib import Path
from typing import Dict, List, Optional

from . import attachments
from .config import settings

STATE_FILE = Path(settings.state_dir) / "nas_docs.json"
COMMON = {"공통", "common", "_common", "all"}
OFFICE_EXT = {".docx", ".xlsx", ".pptx"}
SKIP_PREFIX = (".", "~$", "@", "#")
MAX_FILES = 2000
_lock = threading.Lock()
_status: Dict = {"running": False, "last_run": "", "last_result": {}, "error": ""}


def docs_dir() -> Optional[Path]:
    d = os.environ.get("NAS_DOCS_DIR", "").strip()
    return Path(d) if d else None


def _project_of(rel: Path) -> str:
    if len(rel.parts) < 2:
        return attachments.COMMON_PROJECT
    top = rel.parts[0]
    return attachments.COMMON_PROJECT if top.lower() in COMMON else top.lower()


def office_to_text(name: str, data: bytes) -> str:
    ext = Path(name).suffix.lower()
    out: List[str] = [f"# 문서: {name}\n"]
    if ext == ".docx":
        import docx

        d = docx.Document(io.BytesIO(data))
        for p in d.paragraphs:
            t = p.text.strip()
            if not t:
                continue
            style = (p.style.name or "").lower() if p.style is not None else ""
            if style.startswith("heading"):
                level = "".join(ch for ch in style if ch.isdigit()) or "2"
                out.append(f"\n{'#' * min(6, int(level) + 1)} {t}\n")
            else:
                out.append(t)
        for ti, table in enumerate(d.tables, 1):
            out.append(f"\n## 표 {ti}\n")
            for row in table.rows:
                out.append("| " + " | ".join(c.text.strip().replace("\n", " ") for c in row.cells) + " |")
    elif ext == ".xlsx":
        import openpyxl

        wb = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        for ws in wb.worksheets:
            out.append(f"\n## 시트: {ws.title}\n")
            for n, row in enumerate(ws.iter_rows(values_only=True)):
                if n >= 2000:
                    out.append("(2000행 이후 생략)")
                    break
                cells = ["" if v is None else str(v).replace("\n", " ") for v in row]
                if any(cells):
                    out.append("| " + " | ".join(cells) + " |")
        wb.close()
    elif ext == ".pptx":
        from pptx import Presentation

        prs = Presentation(io.BytesIO(data))
        for i, slide in enumerate(prs.slides, 1):
            out.append(f"\n## 슬라이드 {i}\n")
            for shape in slide.shapes:
                if getattr(shape, "has_text_frame", False) and shape.text_frame.text.strip():
                    out.append(shape.text_frame.text.strip())
    return "\n".join(out) + "\n"


def _load_state() -> Dict:
    try:
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}


def _save_state(state: Dict) -> None:
    tmp = STATE_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=1), encoding="utf-8")
    tmp.replace(STATE_FILE)


def _supported(p: Path) -> bool:
    ext = p.suffix.lower()
    return ext in OFFICE_EXT or ext == ".pdf" or ext in attachments.IMAGE_EXT or ext in attachments.TEXT_EXT


def scan(root: Path) -> Dict[str, Path]:
    found: Dict[str, Path] = {}
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if not d.startswith(SKIP_PREFIX)]
        for fn in filenames:
            if fn.startswith(SKIP_PREFIX):
                continue
            p = Path(dirpath) / fn
            if _supported(p):
                found[p.relative_to(root).as_posix()] = p
                if len(found) >= MAX_FILES:
                    return found
    return found


def sync(store, root: Optional[Path] = None) -> Dict:
    """새로 생기거나 바뀐 파일만 색인, 사라진 파일은 색인에서 지움 → {added, updated, removed, failed[]}"""
    root = root or docs_dir()
    if root is None or not root.is_dir():
        raise FileNotFoundError(f"NAS 문서 폴더가 없습니다 (연결 안 됨?): {root}")
    if not _lock.acquire(blocking=False):
        return {"skipped": "이미 동기화 중"}
    _status.update(running=True, error="")
    try:
        state = _load_state()
        files = scan(root)
        res: Dict = {"added": 0, "updated": 0, "removed": 0, "unchanged": 0, "failed": []}
        for rel in [r for r in state if r not in files]:
            try:
                attachments.delete(store, state[rel]["id"])
            except Exception:  # noqa: BLE001
                pass
            state.pop(rel)
            res["removed"] += 1
        for rel, path in sorted(files.items()):
            st = path.stat()
            sig = f"{st.st_size}:{int(st.st_mtime)}"
            old = state.get(rel)
            if old and old.get("sig") == sig:
                res["unchanged"] += 1
                continue
            if st.st_size > attachments.MAX_BYTES:
                res["failed"].append(f"{rel}: 25MB 초과")
                continue
            try:
                data = path.read_bytes()
                name = path.name
                if path.suffix.lower() in OFFICE_EXT:
                    data = office_to_text(name, data).encode("utf-8")
                    name = name + ".md"
                meta = attachments.save(store, _project_of(Path(rel)), name, data)
                _mark_origin(meta["id"], rel)
            except Exception as exc:  # noqa: BLE001
                res["failed"].append(f"{rel}: {exc}")
                continue
            if old:
                try:
                    attachments.delete(store, old["id"])
                except Exception:  # noqa: BLE001
                    pass
                res["updated"] += 1
            else:
                res["added"] += 1
            state[rel] = {"id": meta["id"], "sig": sig, "project": _project_of(Path(rel))}
            _save_state(state)  # 중간에 끊겨도 처리한 파일은 다시 하지 않게
        _save_state(state)
        _status.update(last_run=time.strftime("%Y-%m-%dT%H:%M:%S"), last_result=res)
        return res
    except Exception as exc:
        _status["error"] = str(exc)
        raise
    finally:
        _status["running"] = False
        _lock.release()


def _mark_origin(att_id: str, rel: str) -> None:
    p = attachments._meta_path(att_id)
    meta = json.loads(p.read_text(encoding="utf-8"))
    meta.update(origin="nas", nas_path=rel)
    p.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")


def status() -> Dict:
    root = docs_dir()
    state = _load_state()
    return {**_status, "dir": str(root or ""), "connected": bool(root and root.is_dir()), "indexed_files": len(state)}


def start_scheduler(store, every_seconds: int = 1800) -> None:
    """백엔드가 켜져 있는 동안 30분마다 동기화 (NAS 가 연결돼 있을 때만)"""
    def loop():
        time.sleep(60)
        while True:
            root = docs_dir()
            if root and root.is_dir():
                try:
                    r = sync(store, root)
                    if r.get("added") or r.get("updated") or r.get("removed") or r.get("failed"):
                        print(f"[nas-docs] {r}", flush=True)
                except Exception as exc:  # noqa: BLE001
                    print(f"[nas-docs] 동기화 실패: {exc}", flush=True)
            time.sleep(every_seconds)

    threading.Thread(target=loop, daemon=True, name="nas-docs").start()
