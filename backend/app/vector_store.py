"""코딩 스타일/방법 벡터 저장소 (Qdrant, 실패 시 메모리 내 numpy 대체).

컬렉션
- code-style        : 연결된 레포의 코드 청크(kind=code) + 추출된 코딩 방법 요약(kind=methods)
- agent-preferences : 사용자가 저장한 스타일/선호/제약 (preferences.py 가 관리)
"""
from __future__ import annotations

import os
import hashlib
import math
import re
import threading
import uuid
from collections import Counter
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

import numpy as np

from .config import settings

try:
    from qdrant_client import QdrantClient
    from qdrant_client.models import (
        Distance,
        FieldCondition,
        Filter,
        FilterSelector,
        MatchText,
        MatchValue,
        PointIdsList,
        PointStruct,
        VectorParams,
    )
except Exception:  # pragma: no cover
    QdrantClient = None

CODE_EXTENSIONS = {
    ".py": "python", ".js": "javascript", ".jsx": "javascript", ".ts": "typescript", ".tsx": "typescript",
    ".java": "java", ".kt": "kotlin", ".kts": "kotlin", ".dart": "dart", ".swift": "swift", ".go": "go",
    ".rs": "rust", ".cpp": "cpp", ".cc": "cpp", ".hpp": "cpp", ".h": "cpp", ".c": "c", ".sql": "sql",
    ".md": "markdown", ".yaml": "yaml", ".yml": "yaml", ".json": "json", ".toml": "toml", ".css": "css",
    # 문서 · MyBatis 매퍼 · Spring/Gradle 설정 (플러그인이 올리는 파일 — 예전에는 여기서 빠져 검색되지 않았다)
    ".xml": "xml", ".properties": "properties", ".gradle": "gradle", ".adoc": "asciidoc", ".rst": "rst", ".txt": "text",
    # 게임(Godot·Unity)·웹 프런트
    ".gd": "gdscript", ".gdshader": "gdshader", ".cs": "csharp", ".lua": "lua", ".vue": "vue", ".svelte": "svelte",
    ".html": "html", ".scss": "scss",
}
# 색인이 관리하는 항목 종류 (재색인 때 사라진 파일의 것만 정리). history 등 다른 종류는 건드리지 않는다.
INDEX_KINDS = ("code", "style-config", "methods")
SKIP_DIRS = {
    "vendor", "third_party", "thirdparty", "external", "llama_cpp", "llama.cpp", "ggml", "deps",  # 외부 라이브러리
    ".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "build", "target", ".next", "Pods",
    ".dart_tool", ".gradle", ".idea", ".vscode", "coverage", ".pytest_cache", "DerivedData", "models",
}
STYLE_CONFIG_FILES = [
    ".editorconfig", ".prettierrc", ".prettierrc.json", ".eslintrc", ".eslintrc.json", "eslint.config.js",
    "ruff.toml", ".flake8", "pyproject.toml", "rustfmt.toml", "analysis_options.yaml", ".swiftlint.yml",
    "detekt.yml", ".golangci.yml", "tsconfig.json",
]
MAX_FILE_BYTES = 200_000
CHUNK_LINES = 80
EMBED_DIM = 384
# 예전 기본 임베딩 모델(영어 전용). 이 모델의 컬렉션은 이름에 접미사가 없다.
LEGACY_EMBED_MODEL = "sentence-transformers/all-MiniLM-L6-v2"
_WORD_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]{2,}|[가-힣]{2,}|\d{3,}")
_CAMEL_RE = re.compile(r"(?<=[a-z0-9])(?=[A-Z])|_")


def _collection_suffix(model_name: str) -> str:
    """임베딩 모델마다 다른 컬렉션을 쓴다 (서로 다른 모델의 벡터를 섞으면 검색이 엉망이 된다)."""
    if model_name == LEGACY_EMBED_MODEL:
        return ""
    tag = re.sub(r"[^a-z0-9]+", "-", model_name.split("/")[-1].lower()).strip("-")
    return f"__{tag}"


_IDENT_RE = re.compile(r"[A-Za-z_$][A-Za-z0-9_$-]{3,}")
_SCREEN_ID_RE = re.compile(r"\b([A-Za-z]{2,5}\d{3,5})\b")
_QUOTED_PHRASE_RE = re.compile(r"['\"`“”‘’]([^'\"`“”‘’\n]{2,36})['\"`“”‘’]")
_KO_PARTICLES_2 = ("에서는", "으로는", "에게서", "에서는", "에서", "으로", "까지", "부터", "에게", "처럼", "하고", "보다", "라도", "이나", "에는", "에도", "와는", "과는")
_DOC_PATH_RE = re.compile(r"(^|/)(docs?|documentation|notes?|changelog|readme)(/|$)|\.(md|rst|adoc|txt)$", re.IGNORECASE)
_TEST_PATH_RE = re.compile(r"(^|/)(tests?|__tests__|spec|e2e)(/|$)|(\.test\.|\.spec\.|_test\.|Tests?\.\w+$)", re.IGNORECASE)
_COMMON_WORDS = {"this", "that", "with", "from", "file", "page", "color", "background", "button", "change", "update", "style", "status", "progress", "error"}


def query_identifiers(query: str) -> List[str]:
    """글자 그대로 찾을 코드 식별자·화면코드·따옴표 문구: 화면 ID 우선 + camelCase/snake_case/6자 이상 영문 + 따옴표 UI 문구."""
    out: List[str] = []
    q = query or ""
    # 1) 화면 코드 (PTW2011, CCS6111, TRA2010 등) 최우선
    for m in _SCREEN_ID_RE.findall(q):
        if m not in out:
            out.append(m)
    # 2) 따옴표로 묶인 UI 문구·식별자 ('작업 기본정보', "barCard" 등)
    for m in _QUOTED_PHRASE_RE.findall(q):
        s = m.strip()
        if len(s) >= 2 and s.lower() not in _COMMON_WORDS and s not in out:
            out.append(s)
    # 3) 영문 코드 식별자
    for w in _IDENT_RE.findall(q):
        w = w.strip("-")
        if w.lower() in _COMMON_WORDS or len(w) < 4:
            continue
        if re.search(r"[a-z][A-Z]|[0-9_$-]", w) or len(w) >= 6:
            if w not in out:
                out.append(w)
    return out[:8]


def definition_re(ident: str) -> "re.Pattern[str]":
    i = re.escape(ident)
    return re.compile(rf"(?m)^\s*(?:export\s+)?(?:default\s+)?(?:const|let|var|function|class|interface|type|enum|def|fun|val)\s+{i}\b|^\s*['\"]?{i}['\"]?\s*[:=(]", re.IGNORECASE)


def _strip_ko_particle(t: str) -> str:
    if not re.fullmatch(r"[가-힣]+", t):
        return t
    for suf in _KO_PARTICLES_2:
        if len(t) > len(suf) + 1 and t.endswith(suf):
            return t[: -len(suf)]
    if len(t) >= 3 and t[-1] in "을를이가은는에의로와과도만":
        return t[:-1]
    return t


def query_terms(query: str) -> List[str]:
    """키워드 재순위용 검색어: 영문 camelCase/snake_case 분리 + 한국어 1~2글자 조사 제거 + 인접 한글 붙여쓰기 변형."""
    raw_words = _WORD_RE.findall(query or "")
    terms: List[str] = []
    ko_seq: List[str] = []
    for w in raw_words:
        low = w.lower()
        terms.append(low)
        parts = [x.lower() for x in _CAMEL_RE.split(w) if len(x) >= 3]
        if len(parts) > 1:
            terms.extend(parts)
        if re.fullmatch(r"[가-힣]{2,}", low):
            ko_seq.append(_strip_ko_particle(low))
        else:
            ko_seq.append("")
    # 인접한 한글 2단어 붙여쓰기 변형 추가 ("작업 기본정보" → "작업기본정보")
    for a, b in zip(ko_seq, ko_seq[1:]):
        if a and b and len(a) + len(b) <= 12:
            terms.append(a + b)
    out: List[str] = []
    for t in terms:
        t = _strip_ko_particle(t)
        if len(t) >= 2 and t not in out:
            out.append(t)
    return out[:28]


def keyword_score(terms: List[str], text: str) -> float:
    if not terms:
        return 0.0
    low = text.lower()
    return sum(1 for t in terms if t in low) / len(terms)


def bm25_scores(terms: List[str], docs: List[str], k1: float = 1.5, b: float = 0.75) -> List[float]:
    """후보 풀 내 희소어(IDF) 가중 BM25 점수 (식별자·고유 도메인어에 높은 가중치, 흔한 단어 감쇠)."""
    n = len(docs)
    if not n or not terms:
        return [0.0] * n
    lows = [d.lower() for d in docs]
    lengths = [max(1, len(d) / 4.0) for d in lows]
    avgdl = sum(lengths) / n
    df = {t: sum(1 for d in lows if t in d) for t in terms}
    scores: List[float] = []
    for d, dl in zip(lows, lengths):
        sc = 0.0
        for t in terms:
            tf = d.count(t)
            if tf <= 0:
                continue
            idf = math.log((n - df[t] + 0.5) / (df[t] + 0.5) + 1.0)
            sc += idf * (tf * (k1 + 1.0)) / (tf + k1 * (1.0 - b + b * dl / avgdl))
        scores.append(sc)
    mx = max(scores, default=0.0)
    return [s / mx for s in scores] if mx > 0 else scores


def iter_source_files(root: Path) -> Iterable[Path]:
    for path in sorted(root.rglob("*")):
        if any(part in SKIP_DIRS or (part.startswith(".") and part not in {".github"}) for part in path.relative_to(root).parts[:-1]):
            continue
        if path.is_file() and path.suffix.lower() in CODE_EXTENSIONS and path.stat().st_size <= MAX_FILE_BYTES:
            yield path


def chunk_text(text: str, lines_per_chunk: int = CHUNK_LINES) -> List[str]:
    lines = text.splitlines()
    return ["\n".join(lines[i : i + lines_per_chunk]) for i in range(0, len(lines), lines_per_chunk)] or [text]


# 함수·클래스 등 정의가 시작되는 줄 (들여쓰기 4칸 이하 = 최상위·클래스 멤버)
_DEF_RE = re.compile(
    r"^[ \t]{0,4}(?:export\s+|public\s+|private\s+|protected\s+|internal\s+|static\s+|async\s+|abstract\s+|final\s+|override\s+|open\s+|data\s+|default\s+|pub(?:\([^)]*\))?\s+)*"
    r"(?:def|class|function|fun|func|fn|interface|struct|enum|impl|trait|object|record|type|const|let|val|var|module|mixin|extension)\s+([A-Za-z_][\w$]*)"
    r"|^[ \t]{0,4}(?:public|private|protected)?\s*(?:static\s+)?[\w<>\[\],\s]+\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:throws [\w., ]+)?\{?\s*$"
    r"|^[ \t]{0,4}([A-Za-z_]\w*)\s*[:=]\s*(?:async\s*)?\([^)]*\)\s*=>"
)
_MD_RE = re.compile(r"^#{1,4}\s+(.+)$")
CHUNK_MIN, CHUNK_TARGET, CHUNK_MAX, CHUNK_OVERLAP = 30, 60, 100, 8


def _symbol(line: str, markdown: bool = False) -> Optional[str]:
    m = (_MD_RE if markdown else _DEF_RE).match(line)
    if not m:
        return None
    name = next((g for g in m.groups() if g), None)
    if not name or name in {"if", "for", "while", "switch", "return", "catch", "new", "else", "int", "str", "await"}:
        return None
    return name.strip()[:60]


def chunk_code(text: str, markdown: bool = False) -> List[Tuple[str, List[str]]]:
    """구조 기반 청킹: 함수·클래스(마크다운은 제목) 경계에서 자르고, 앞 청크 끝 8줄을 겹친다.
    반환: [(청크, 이 청크에 정의된 이름들)] — 이름은 임베딩 텍스트에 붙여 '로그인 함수' 같은 질의가 맞는 청크를 찾게 한다."""
    lines = text.splitlines()
    if not lines:
        return [(text, [])]
    bounds = [i for i, l in enumerate(lines) if _symbol(l, markdown)]
    out: List[Tuple[str, List[str]]] = []
    start = 0
    while start < len(lines):
        end = min(len(lines), start + CHUNK_MAX)
        if end < len(lines):
            # 목표 길이 근처의 정의 시작 줄에서 자른다 (없으면 최대 길이에서)
            cands = [b for b in bounds if start + CHUNK_MIN <= b <= start + CHUNK_MAX]
            if cands:
                end = min(cands, key=lambda b: abs(b - (start + CHUNK_TARGET)))
        part = lines[start:end]
        syms = [x for x in (_symbol(l, markdown) for l in part) if x]
        out.append(("\n".join(part), list(dict.fromkeys(syms))[:12]))
        if end >= len(lines):
            break
        start = max(start + 1, end - CHUNK_OVERLAP)
    return out


_PATH_SKIP = {"frontend", "backend", "src", "main", "java", "kotlin", "modules", "views", "component", "components", "lib", "app", "ehs"}
_CMT_RE = re.compile(r"^\s*(?://+|/?\*+|#+|\"\"\"|'''|<!--)\s?(.*)$")


def path_words(rel: str) -> str:
    """경로를 읽을 수 있는 말로: frontend/src/views/comm/TRA2010/component/QuizPickModal.tsx → 'comm TRA2010 Quiz Pick Modal'"""
    p = Path(rel)
    parts = [x for x in p.parts[:-1] if x.lower() not in _PATH_SKIP][-3:]
    stem = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", " ", p.stem).replace("_", " ").replace("-", " ")
    return " ".join(parts + [stem])


def file_summary(text: str) -> str:
    """파일 맨 위 설명 주석 (예: '확정 퀴즈 선택 모달 (레거시 TRA2012 팝업)') — 모든 청크에 붙여 파일의 목적을 알게 한다"""
    out: List[str] = []
    for line in text.splitlines()[:40]:
        m = _CMT_RE.match(line)
        if m:
            t = m.group(1).strip(" */->")
            if t and not t.startswith(("eslint", "@ts-", "import", "package", "@author", "Copyright", "SPDX", "!")):
                out.append(t)
        elif out and line.strip():
            break
    return " ".join(out)[:240]


def file_symbols(text: str, markdown: bool = False) -> List[str]:
    return list(dict.fromkeys(s for s in (_symbol(l, markdown) for l in text.splitlines()) if s))[:8]


def embed_text(project: str, rel: str, chunk: str, symbols: List[str], full_text: str = "") -> str:
    """임베딩할 문장: 읽을 수 있는 경로 + 파일 설명 주석 + 이 청크·같은 파일의 정의 이름 + 코드.
    e5 는 앞 512토큰만 보므로 머리말을 짧게 두고 코드는 1600자까지. (gehs 평가: 1위 정답 50% → 75%, MRR 0.61 → 0.81)"""
    head = f"{path_words(rel)} ({rel})"
    if full_text:
        summary = file_summary(full_text)
        if summary:
            head += f"\n파일 설명: {summary}"
    if symbols:
        head += f"\n정의: {', '.join(symbols)}"
    if full_text:
        others = [x for x in file_symbols(full_text, rel.lower().endswith((".md", ".rst", ".adoc"))) if x not in symbols][:6]
        if others:
            head += f"\n같은 파일: {', '.join(others)}"
    return f"{head}\n{chunk[:1600]}"


# 색인하면 검색만 흐리는 파일: 빌드 결과물 복사본 · 정적 폴더에 넣은 외부 라이브러리 · 압축(minified) 파일 · 잠금 파일
NOISE_RE = re.compile(
    r"(^|/)bin/(main|test)/"
    r"|(^|/)static/(.+/)?(tinymce\w*|ckeditor\w*|jquery[\w.-]*|bootstrap[\w.-]*|pdfjs[\w.-]*|codemirror|ace-builds|summernote|fullcalendar|highcharts|echarts|plugins|libs?|vendors?)/"
    r"|\.min\.(js|css)$|\.bundle\.js$|\.map$|(^|/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$",
    re.IGNORECASE,
)


def is_noise(rel: str, text: str = "") -> bool:
    if NOISE_RE.search(rel.replace("\\", "/")):
        return True
    if text:
        lines = text.splitlines() or [""]
        if len(text) > 3000 and len(text) / len(lines) > 300:  # 압축된 한 줄짜리 코드
            return True
    return False


def decode_properties(text: str) -> str:
    """Java 메시지 번들(.properties)의 \\uXXXX 를 글자로 → '진행 현황' 같은 화면 문구로 찾을 수 있게"""
    return re.sub(r"\\u([0-9a-fA-F]{4})", lambda m: chr(int(m.group(1), 16)), text)


I18N_RE = re.compile(r"(^|/)(messages?|i18n|locales?|lang|translations?)(/|[-_.])|(^|/)(ko|en|ja|zh)(-\w+)?\.json$", re.IGNORECASE)


def prepare_docs(docs: List["SourceDoc"]) -> List["SourceDoc"]:
    """색인 대상만 남기고(.properties 는 글자 복원), 잡음 파일은 뺀다"""
    out = []
    for rel, text in docs:
        if Path(rel).suffix.lower() not in CODE_EXTENSIONS or is_noise(rel, text):
            continue
        out.append((rel, decode_properties(text) if rel.lower().endswith(".properties") else text))
    return out


SourceDoc = Tuple[str, str]  # (레포 기준 상대경로, 내용)


def read_docs(root: Path, files: List[Path]) -> List[SourceDoc]:
    docs: List[SourceDoc] = []
    for path in files:
        try:
            docs.append((str(path.relative_to(root)), path.read_text(encoding="utf-8")))
        except Exception:
            continue
    return docs


def extract_coding_methods(root: Path, files: List[Path]) -> Dict[str, Any]:
    configs = {f: (root / f).read_text(encoding="utf-8", errors="replace") for f in STYLE_CONFIG_FILES if (root / f).is_file()}
    return extract_coding_methods_docs(read_docs(root, files), set(configs))


def extract_coding_methods_docs(docs: List[SourceDoc], config_names: set) -> Dict[str, Any]:
    """코딩 방법(관례)을 휴리스틱으로 추출한다. LLM 없이 빠르게 동작. 디스크/업로드 파일 모두 지원."""
    lang_counter: Counter = Counter()
    indent_counter: Counter = Counter()
    quote_counter: Counter = Counter()
    naming: Counter = Counter()
    semicolon_lines = js_lines = 0
    typed_defs = py_defs = 0
    async_uses = 0
    for rel, text in docs:
        lang = CODE_EXTENSIONS.get(Path(rel).suffix.lower())
        if lang is None or lang in {"markdown", "json", "yaml", "toml"}:
            continue
        lang_counter[lang] += 1
        for line in text.splitlines()[:400]:
            stripped = line.lstrip()
            if not stripped:
                continue
            lead = line[: len(line) - len(stripped)]
            if lead.startswith("\t"):
                indent_counter["tabs"] += 1
            elif lead:
                n = len(lead)
                indent_counter["4" if n % 4 == 0 else "2" if n % 2 == 0 else "other"] += 1
            if lang in {"javascript", "typescript"}:
                js_lines += 1
                if stripped.rstrip().endswith(";"):
                    semicolon_lines += 1
                quote_counter["single"] += stripped.count("'")
                quote_counter["double"] += stripped.count('"')
            if "async " in stripped or "await " in stripped:
                async_uses += 1
        if lang == "python":
            for m in re.finditer(r"^\s*def (\w+)\((.*?)\)\s*(->)?", text, re.M):
                py_defs += 1
                typed_defs += 1 if (m.group(3) or ":" in m.group(2)) else 0
                naming["snake_case" if "_" in m.group(1) or m.group(1).islower() else "camelCase"] += 1
        else:
            for m in re.finditer(r"(?:function|func|fun|fn)\s+(\w+)|(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?\(", text):
                name = m.group(1) or m.group(2)
                if name:
                    naming["snake_case" if "_" in name else ("PascalCase" if name[0].isupper() else "camelCase")] += 1

    # 2칸 들여쓰기 코드도 4/8칸 줄이 많으므로, 2(mod 4) 줄이 일정 비율 이상이면 2칸으로 본다.
    spaced = indent_counter["2"] + indent_counter["4"]
    if indent_counter["tabs"] > spaced:
        indent = "tabs"
    elif spaced:
        indent = "2" if indent_counter["2"] > 0.15 * spaced else "4"
    else:
        indent = "unknown"
    rels = [rel for rel, _ in docs]
    top_dirs = sorted({Path(r).parts[0] for r in rels if len(Path(r).parts) > 1})[:15]
    test_files = [r for r in rels if re.search(r"(^|/)(tests?|__tests__|spec)(/|$)|(_test|\.test|\.spec|Tests?)\.\w+$", r)]
    methods: Dict[str, Any] = {
        "languages": dict(lang_counter.most_common(6)),
        "indentation": "tabs" if indent == "tabs" else f"{indent} spaces",
        "naming": naming.most_common(1)[0][0] if naming else "unknown",
        "top_level_dirs": top_dirs,
        "style_configs": [f for f in STYLE_CONFIG_FILES if f in config_names],
        "test_files_sample": test_files[:10],
        "has_tests": bool(test_files),
        "uses_async": async_uses > 5,
    }
    if py_defs:
        methods["python_type_hint_ratio"] = round(typed_defs / py_defs, 2)
    if js_lines:
        methods["js_semicolons"] = semicolon_lines / js_lines > 0.3
        methods["js_quotes"] = "single" if quote_counter["single"] >= quote_counter["double"] else "double"
    return methods


def methods_to_text(project: str, methods: Dict[str, Any]) -> str:
    lines = [f"# {project} 코딩 방법 요약"]
    for key, value in methods.items():
        lines.append(f"- {key}: {value}")
    return "\n".join(lines)


class CodeVectorStore:
    # 하위 클래스(테스트용)가 __init__ 을 건너뛰어도 동작하도록 클래스 기본값
    embedding_model = LEGACY_EMBED_MODEL
    suffix = ""
    _e5 = False
    def __init__(self, base_dir: Optional[str] = None):
        self.base_dir = Path(base_dir or settings.vector_store_path)
        self._model = None
        self.qdrant_client = None
        self.collection_name = settings.code_collection
        self.embedding_model = settings.embedding_model
        self.suffix = _collection_suffix(self.embedding_model)
        # e5 계열은 질의/문서 앞에 표식을 붙여야 성능이 나온다
        self._e5 = "e5" in self.embedding_model.lower()
        self._memory: Dict[str, List[Dict[str, Any]]] = {}  # Qdrant 불가 시 대체 저장소
        if settings.vector_backend.lower() == "qdrant" and QdrantClient is not None:
            try:
                client = QdrantClient(url=settings.qdrant_url, timeout=10)
                client.get_collections()
                self.qdrant_client = client
            except Exception:
                self.qdrant_client = None
        self.ensure_collection(self.collection_name)

    @property
    def backend(self) -> str:
        return "qdrant" if self.qdrant_client is not None else "memory"

    _model_lock = threading.RLock()  # 재진입 가능: 잠금 안에서 model 속성을 읽어도 멈추지 않게

    @property
    def model(self):
        # 여러 요청(원격 색인 + 검색)이 동시에 처음 로드하면 torch 가 "meta tensor" 오류를 낸다 → 한 번만 로드
        if self._model is None:
            with self._model_lock:
                if self._model is None:
                    from sentence_transformers import SentenceTransformer

                    dev = os.environ.get("EMBED_DEVICE") or None  # 비우면 자동 (맥: mps)
                    try:
                        self._model = SentenceTransformer(settings.embedding_model, device=dev)
                    except Exception as exc:  # noqa: BLE001
                        # 코딩 모델이 GPU 를 차지한 채 처음 올리면 MPS 로 옮기는 단계에서 메모리 부족 → CPU 로 올린다
                        if dev == "cpu" or ("out of memory" not in str(exc).lower()
                                            and "outofmemory" not in type(exc).__name__.lower()):
                            raise
                        print(f"[vector] GPU 메모리 부족 → 임베딩을 CPU 로 로드: {str(exc)[:120]}", flush=True)
                        self._model = SentenceTransformer(settings.embedding_model, device="cpu")
        return self._model

    def embed(self, texts: List[str], query: bool = False) -> np.ndarray:
        if self._e5:
            texts = [("query: " if query else "passage: ") + t for t in texts]
        try:
            return self.model.encode(texts, convert_to_numpy=True, normalize_embeddings=True, batch_size=32)
        except Exception as exc:  # noqa: BLE001
            # 코딩 모델(Qwen4 ≈ 26GB)이 GPU 메모리를 차지하면 MPS 에서 임베딩이 메모리 부족으로 죽는다
            # → CPU 로 옮겨 다시 (e5-base 는 작아서 CPU 로도 충분 · 이후 계속 CPU)
            if "out of memory" not in str(exc).lower() and "outofmemory" not in type(exc).__name__.lower():
                raise
            model = self.model  # 잠금 밖에서 먼저 올린다
            with self._model_lock:
                if str(getattr(model, "device", "")) != "cpu":
                    print(f"[vector] GPU 메모리 부족 → 임베딩을 CPU 로 전환: {str(exc)[:120]}", flush=True)
                    self._model = model.to("cpu")
            return self.model.encode(texts, convert_to_numpy=True, normalize_embeddings=True, batch_size=32)

    _KNOWN_DIMS = {"all-minilm-l6-v2": 384, "multilingual-e5-small": 384, "multilingual-e5-base": 768,
                   "multilingual-e5-large": 1024, "bge-m3": 1024}

    @property
    def dim(self) -> int:
        """벡터 차원 (알려진 모델은 모델을 올리지 않고 바로)"""
        known = self._KNOWN_DIMS.get(self.embedding_model.split("/")[-1].lower())
        return known or int(self.model.get_sentence_embedding_dimension())

    def _c(self, name: str) -> str:
        """논리 컬렉션 이름 → 현재 임베딩 모델의 실제 컬렉션 이름"""
        return name if name.endswith(self.suffix) else name + self.suffix

    def ensure_collection(self, name: str) -> None:
        name = self._c(name)
        if self.qdrant_client is None:
            self._memory.setdefault(name, [])
            return
        if not self.qdrant_client.collection_exists(collection_name=name):
            self.qdrant_client.create_collection(
                collection_name=name, vectors_config=VectorParams(size=self.dim, distance=Distance.COSINE)
            )

    # ---- 범용 upsert/delete/search ------------------------------------------------
    def upsert(self, collection: str, items: List[Dict[str, Any]]) -> int:
        """items: [{id_key, text, payload}] — id_key 로 결정적 UUID 를 만들어 재색인 시 덮어쓴다."""
        if not items:
            return 0
        self.ensure_collection(collection)
        collection = self._c(collection)
        vectors = self.embed([it["text"] for it in items])
        ids = [str(uuid.uuid5(uuid.NAMESPACE_URL, it["id_key"])) for it in items]
        if self.qdrant_client is None:
            store = {p["id"]: p for p in self._memory[collection]}
            for pid, vec, it in zip(ids, vectors, items):
                store[pid] = {"id": pid, "vector": vec, "payload": it["payload"]}
            self._memory[collection] = list(store.values())
            return len(items)
        for start in range(0, len(items), 128):
            self.qdrant_client.upsert(
                collection_name=collection,
                points=[
                    PointStruct(id=pid, vector=vec.tolist(), payload=it["payload"])
                    for pid, vec, it in list(zip(ids, vectors, items))[start : start + 128]
                ],
            )
        return len(items)

    def delete_ids(self, collection: str, ids: List[str]) -> None:
        if not ids:
            return
        collection = self._c(collection)
        if self.qdrant_client is None:
            drop = set(ids)
            self._memory[collection] = [p for p in self._memory.get(collection, []) if p["id"] not in drop]
            return
        for start in range(0, len(ids), 512):
            self.qdrant_client.delete(collection_name=collection, points_selector=PointIdsList(points=ids[start:start + 512]))

    def existing_hashes(self, collection: str, project: str, sources: Optional[set] = None) -> Dict[str, Tuple[str, str]]:
        """프로젝트의 기존 항목: point id → (내용 해시, 종류). 재색인 때 바뀐 것만 다시 임베딩하려고."""
        out: Dict[str, Tuple[str, str]] = {}
        collection = self._c(collection)
        if self.qdrant_client is None:
            for p in self._memory.get(collection, []):
                if p["payload"].get("project") == project and (sources is None or p["payload"].get("source") in sources):
                    out[p["id"]] = (p["payload"].get("hash", ""), p["payload"].get("kind", ""))
            return out
        if not self.qdrant_client.collection_exists(collection_name=collection):
            return out
        must = [FieldCondition(key="project", match=MatchValue(value=project))]
        if sources is not None:
            if not sources:
                return out
            from qdrant_client.models import MatchAny
            must.append(FieldCondition(key="source", match=MatchAny(any=sorted(sources))))
        flt = Filter(must=must)
        offset = None
        while True:
            points, offset = self.qdrant_client.scroll(collection_name=collection, scroll_filter=flt, limit=1024, offset=offset,
                                                       with_payload=["hash", "kind", "source"], with_vectors=False)
            for pt in points:
                out[str(pt.id)] = ((pt.payload or {}).get("hash", ""), (pt.payload or {}).get("kind", ""))
            if offset is None:
                return out

    def find_usages(self, project: str, names: List[str], exclude: Optional[set] = None, per_name: int = 12,
                    max_scan: int = 300000) -> Dict[str, List[Dict[str, str]]]:
        """색인된 프로젝트 코드 전체에서 이름(함수·필드·API 경로 등)이 그대로 나오는 곳을 찾는다 (영향 범위 분석용).
        벡터 검색이 아니라 문자열 일치 → 비슷한 뜻이 아니라 '실제로 쓰는 곳'만. 결과: 이름 → [{source, line}]"""
        import re as _re
        names = [n for n in dict.fromkeys(n.strip() for n in names) if len(n) >= 3][:20]
        out: Dict[str, List[Dict[str, str]]] = {n: [] for n in names}
        if not names:
            return out
        pats = {n: _re.compile(rf"\b{_re.escape(n)}\b" if _re.fullmatch(r"[\w$]+", n) else _re.escape(n)) for n in names}
        seen = {n: set() for n in names}
        exclude = exclude or set()

        def scan(payload: Dict[str, Any]) -> None:
            src, text = payload.get("source", ""), payload.get("content", "")
            if src in exclude or payload.get("kind") not in (None, "code"):
                return
            for n, rx in pats.items():
                if len(out[n]) >= per_name or src in seen[n] or n not in text:
                    continue
                for line in text.splitlines():
                    if rx.search(line):
                        out[n].append({"source": src, "line": line.strip()[:200]})
                        seen[n].add(src)
                        break

        collection = self._c(self.collection_name)
        if self.qdrant_client is None:
            for p in self._memory.get(collection, []):
                if p["payload"].get("project") == project:
                    scan(p["payload"])
            return out
        if not self.qdrant_client.collection_exists(collection_name=collection):
            return out
        flt = Filter(must=[FieldCondition(key="project", match=MatchValue(value=project))])
        offset, scanned = None, 0
        while scanned < max_scan:
            points, offset = self.qdrant_client.scroll(collection_name=collection, scroll_filter=flt, limit=1024, offset=offset,
                                                       with_payload=["source", "content", "kind"], with_vectors=False)
            for pt in points:
                scan(pt.payload or {})
            scanned += len(points)
            if offset is None or all(len(v) >= per_name for v in out.values()):
                break
        return out

    def list_project_docs(self, project: str, limit: int = 80, max_scan: int = 300000) -> List[str]:
        """색인된 프로젝트에서 문서 파일(.md/.txt/.rst/.adoc 등) 목록을 반환한다."""
        doc_exts = {".md", ".markdown", ".txt", ".rst", ".adoc"}
        found: set[str] = set()
        if not project:
            return []

        def collect(payload: Dict[str, Any]) -> None:
            if payload.get("kind") not in (None, "code"):
                return
            src = str(payload.get("source", "")).strip()
            if not src or src.startswith(".yang/"):
                return
            if Path(src).suffix.lower() in doc_exts or "/docs/" in f"/{src.lower()}/":
                found.add(src)

        collection = self._c(self.collection_name)
        if self.qdrant_client is None:
            for p in self._memory.get(collection, []):
                if p["payload"].get("project") == project:
                    collect(p["payload"])
            return sorted(found)[:limit]
        if not self.qdrant_client.collection_exists(collection_name=collection):
            return []
        flt = Filter(must=[FieldCondition(key="project", match=MatchValue(value=project))])
        offset, scanned = None, 0
        while scanned < max_scan:
            points, offset = self.qdrant_client.scroll(collection_name=collection, scroll_filter=flt, limit=1024, offset=offset,
                                                       with_payload=["source", "kind"], with_vectors=False)
            for pt in points:
                collect(pt.payload or {})
            scanned += len(points)
            if offset is None or len(found) >= limit:
                break
        return sorted(found)[:limit]

    def read_source(self, project: str, rel_path: str, max_chars: int = 24000, max_scan: int = 300000) -> Optional[Tuple[str, str]]:
        """색인된 프로젝트에서 특정 경로(정확 일치 또는 끝 경로 일치)의 전체 청크를 합쳐 반환한다."""
        norm = rel_path.strip().replace("\\", "/").lstrip("./")
        if not project or not norm:
            return None
        chunks_by_source: Dict[str, List[Tuple[int, str]]] = {}

        def collect(payload: Dict[str, Any]) -> None:
            if payload.get("kind") not in (None, "code"):
                return
            src = str(payload.get("source", "")).replace("\\", "/").lstrip("./")
            if src == norm or src.endswith("/" + norm):
                chunks_by_source.setdefault(src, []).append((int(payload.get("chunk", 0)), str(payload.get("content", ""))))

        collection = self._c(self.collection_name)
        if self.qdrant_client is None:
            for p in self._memory.get(collection, []):
                if p["payload"].get("project") == project:
                    collect(p["payload"])
        elif self.qdrant_client.collection_exists(collection_name=collection):
            # 경로가 정확하면 그 파일 청크만 바로 (큰 프로젝트에서 전체를 훑지 않게) · 아니면 끝 경로 일치로 전체 검색
            exact, _ = self.qdrant_client.scroll(collection_name=collection, limit=512, with_payload=["source", "content", "chunk", "kind"], with_vectors=False,
                                                 scroll_filter=Filter(must=[FieldCondition(key="project", match=MatchValue(value=project)),
                                                                            FieldCondition(key="source", match=MatchValue(value=norm))]))
            for pt in exact:
                collect(pt.payload or {})
            flt = Filter(must=[FieldCondition(key="project", match=MatchValue(value=project))])
            offset, scanned = None, (max_scan if chunks_by_source else 0)
            while scanned < max_scan:
                points, offset = self.qdrant_client.scroll(collection_name=collection, scroll_filter=flt, limit=1024, offset=offset,
                                                           with_payload=["source", "content", "chunk", "kind"], with_vectors=False)
                for pt in points:
                    collect(pt.payload or {})
                scanned += len(points)
                if offset is None:
                    break
        if not chunks_by_source:
            return None
        best = norm if norm in chunks_by_source else sorted(chunks_by_source, key=len)[0]
        body = "\n".join(text for _, text in sorted(chunks_by_source[best], key=lambda x: x[0]))
        return best, body[:max_chars]

    def delete_where(self, collection: str, key: str, value: str) -> None:
        collection = self._c(collection)
        if self.qdrant_client is None:
            self._memory[collection] = [p for p in self._memory.get(collection, []) if p["payload"].get(key) != value]
            return
        if self.qdrant_client.collection_exists(collection_name=collection):
            self.qdrant_client.delete(
                collection_name=collection,
                points_selector=FilterSelector(filter=Filter(must=[FieldCondition(key=key, match=MatchValue(value=value))])),
            )

    def query(self, collection: str, text: str, top_k: int = 5, filters: Optional[Dict[str, str]] = None) -> List[Dict[str, Any]]:
        self.ensure_collection(collection)
        collection = self._c(collection)
        vector = self.embed([text], query=True)[0]
        filters = {k: v for k, v in (filters or {}).items() if v}
        if self.qdrant_client is None:
            points = [p for p in self._memory.get(collection, []) if all(p["payload"].get(k) == v for k, v in filters.items())]
            scored = sorted(((float(np.dot(vector, p["vector"])), p) for p in points), key=lambda x: -x[0])[:top_k]
            return [{"score": s, **p["payload"]} for s, p in scored]
        qfilter = Filter(must=[FieldCondition(key=k, match=MatchValue(value=v)) for k, v in filters.items()]) if filters else None
        result = self.qdrant_client.query_points(
            collection_name=collection, query=vector.tolist(), limit=top_k, query_filter=qfilter, with_payload=True
        )
        return [{"score": float(p.score), **(p.payload or {})} for p in result.points]

    # ---- 레포 색인 (요구사항 3, 8) ------------------------------------------------
    def index_repository(self, project: str, root: str) -> Dict[str, Any]:
        """디스크의 레포를 색인 (연결/재연결/작업 시작 시)."""
        root_path = Path(root)
        files = list(iter_source_files(root_path))
        configs = {f: (root_path / f).read_text(encoding="utf-8", errors="replace")[:4000]
                   for f in STYLE_CONFIG_FILES if (root_path / f).is_file()}
        docs = read_docs(root_path, files)
        stats = self.index_docs(project, docs, configs)
        try:
            from . import repo_map
            repo_map.build_and_save(project, dict(docs))
        except Exception:  # noqa: BLE001
            pass
        return stats

    _project_locks: Dict[str, threading.Lock] = {}
    _locks_guard = threading.Lock()

    def _project_lock(self, project: str) -> threading.Lock:
        with self._locks_guard:
            return self._project_locks.setdefault(project, threading.Lock())

    def index_docs(self, project: str, docs: List[SourceDoc], configs: Dict[str, str],
                   partial: bool = False, deleted: Optional[List[str]] = None) -> Dict[str, Any]:
        """파일 내용 목록을 청크 단위로 벡터화하고 코딩 방법 요약을 함께 저장한다.
        - 증분: 내용 해시가 같은 청크는 다시 임베딩하지 않는다 (바뀐 파일만 계산).
        - 안전한 교체: 새 항목을 모두 넣은 뒤에만, 더 이상 없는 파일의 항목을 지운다 (도중에 실패해도 기존 검색 데이터 유지).
        - 같은 프로젝트의 색인은 한 번에 하나 (프로젝트별 잠금).
        원격 PC 의 IDE 플러그인이 업로드한 파일도 이 경로로 색인된다."""
        with self._project_lock(project):
            if partial:
                return self._index_partial(project, docs, deleted or [])
            return self._index_docs(project, docs, configs)

    def _index_partial(self, project: str, docs: List[SourceDoc], deleted: List[str]) -> Dict[str, Any]:
        """바뀐 파일만 갱신 (에이전트가 고친 직후): 그 파일들의 청크만 다시 넣고, 파일별로 줄어든 청크·삭제된 파일 항목을 지운다.
        코딩 방법 요약·설정은 전체 색인 때만 갱신한다."""
        touched = {rel for rel, _ in docs} | set(deleted)
        docs = prepare_docs(docs)
        items: List[Dict[str, Any]] = []
        for rel, text in docs:
            if not text.strip():
                continue
            lang = CODE_EXTENSIONS[Path(rel).suffix.lower()]
            for i, (chunk, syms) in enumerate(chunk_code(text, markdown=rel.lower().endswith((".md", ".rst", ".adoc")))):
                item = {"id_key": f"{project}:{rel}:{i}", "text": embed_text(project, rel, chunk, syms, text),
                        "payload": {"project": project, "source": rel, "language": lang, "kind": "code", "chunk": i, "content": chunk[:4000],
                                    "symbols": syms}}
                item["payload"]["hash"] = hashlib.sha1(item["text"].encode("utf-8")).hexdigest()
                items.append(item)
        ids = [str(uuid.uuid5(uuid.NAMESPACE_URL, it["id_key"])) for it in items]
        existing = self.existing_hashes(self.collection_name, project, sources=touched)
        changed = [it for pid, it in zip(ids, items) if existing.get(pid, ("", ""))[0] != it["payload"]["hash"]]
        self.upsert(self.collection_name, changed)
        keep = set(ids)
        stale = [pid for pid, (_h, kind) in existing.items() if pid not in keep and kind == "code"]
        self.delete_ids(self.collection_name, stale)
        return {"files": len(docs), "chunks": len(items), "embedded": len(changed), "removed": len(stale), "partial": True}

    def _index_docs(self, project: str, docs: List[SourceDoc], configs: Dict[str, str]) -> Dict[str, Any]:
        docs = prepare_docs(docs)
        methods = extract_coding_methods_docs(docs, set(configs))

        items: List[Dict[str, Any]] = []
        for rel, text in docs:
            if not text.strip():
                continue
            lang = CODE_EXTENSIONS[Path(rel).suffix.lower()]
            for i, (chunk, syms) in enumerate(chunk_code(text, markdown=rel.lower().endswith((".md", ".rst", ".adoc")))):
                items.append({
                    "id_key": f"{project}:{rel}:{i}",
                    "text": embed_text(project, rel, chunk, syms, text),
                    "payload": {"project": project, "source": rel, "language": lang, "kind": "code", "chunk": i, "content": chunk[:4000],
                                "symbols": syms},
                })
        for cfg, content in configs.items():
            items.append({
                "id_key": f"{project}:config:{cfg}",
                "text": f"{project} style config {cfg}\n{content[:4000]}",
                "payload": {"project": project, "source": cfg, "language": "config", "kind": "style-config", "content": content[:4000]},
            })
        methods_text = methods_to_text(project, methods)
        items.append({
            "id_key": f"{project}:methods",
            "text": methods_text,
            "payload": {"project": project, "source": "coding-methods", "language": "meta", "kind": "methods", "content": methods_text},
        })

        for it in items:
            it["payload"]["hash"] = hashlib.sha1(it["text"].encode("utf-8")).hexdigest()
        ids = [str(uuid.uuid5(uuid.NAMESPACE_URL, it["id_key"])) for it in items]
        existing = self.existing_hashes(self.collection_name, project)
        changed = [it for pid, it in zip(ids, items) if existing.get(pid, ("", ""))[0] != it["payload"]["hash"]]
        self.upsert(self.collection_name, changed)  # 여기서 실패하면 예외 → 아래 정리는 하지 않아 기존 데이터가 남는다
        keep = set(ids)
        stale = [pid for pid, (_h, kind) in existing.items() if pid not in keep and kind in INDEX_KINDS]
        self.delete_ids(self.collection_name, stale)
        return {"files": len(docs), "chunks": len(items), "embedded": len(changed), "removed": len(stale),
                "methods": methods, "backend": self.backend}

    def project_methods(self, project: str) -> Optional[str]:
        hits = self.query(self.collection_name, f"{project} 코딩 방법 요약", top_k=1, filters={"project": project, "kind": "methods"})
        return hits[0]["content"] if hits else None

    # ---- 하위 호환 API ---------------------------------------------------------------
    def add_project_style(self, project_name: str, project_root: str) -> Dict[str, Any]:
        return self.index_repository(project_name, project_root)

    def search(self, query: str, top_k: int = 4, project: Optional[str] = None, kind: Optional[str] = None) -> List[Dict[str, Any]]:
        """하이브리드 검색: Dense 벡터 + Lexical(content·source 경로 일치) 후보를 모은 뒤 BM25·RRF·정의/화면코드 가산으로 재순위."""
        pool = max(top_k * 6, 24)
        hits = self.query(self.collection_name, query, top_k=pool, filters={"project": project, "kind": kind})
        for rank_i, h in enumerate(hits):
            h["_dense_rank"] = rank_i + 1
        # 식별자·화면코드·따옴표 문구는 content 와 source(파일 경로) 모두에서 글자 그대로 일치하는 청크를 후보에 추가
        idents = query_identifiers(query)
        screen_ids = [s.lower() for s in _SCREEN_ID_RE.findall(query or "")]
        if idents:
            floor = min((h["score"] for h in hits), default=0.8)
            seen = {(h.get("source", ""), h.get("content", "")[:200]) for h in hits}
            for h in self.lexical(self.collection_name, idents, project=project, kind=kind):
                key = (h.get("source", ""), h.get("content", "")[:200])
                if key not in seen:
                    seen.add(key)
                    hits.append({**h, "score": floor, "_dense_rank": pool + 10})
        terms = query_terms(query)
        docs_text = [f"{h.get('source', '')}\n{h.get('content', '')}" for h in hits]
        bm25 = bm25_scores(terms, docs_text)
        wants_docs = bool(re.search(r"문서|가이드|docs?|readme|명세|설계서", query or "", re.IGNORECASE))
        wants_test = bool(re.search(r"테스트|test|spec|단위\s*검증", query or "", re.IGNORECASE))

        # BM25 순위 산출 (RRF 결합용)
        lex_order = sorted(range(len(hits)), key=lambda i: -bm25[i])
        lex_rank = {idx: r + 1 for r, idx in enumerate(lex_order)}

        for idx, h in enumerate(hits):
            h["vector_score"] = h["score"]
            src = h.get("source", "")
            src_low = src.lower()
            body = h.get("content", "")
            kw = keyword_score(terms, docs_text[idx])
            src_kw = keyword_score(terms, src)
            defined = any(definition_re(i).search(body) for i in idents if re.fullmatch(r"[A-Za-z0-9_$-]+", i))
            screen_hit = any(sid in src_low for sid in screen_ids)
            rrf = (1.0 / (60.0 + h.get("_dense_rank", pool + 10))) + (1.0 / (60.0 + lex_rank[idx]))
            # RRF 정규화(최대 ~0.0328 → 0~0.25 범위) + 기존 벡터/키워드/정의 가산점 조합
            doc_penalty = -0.08 if (not wants_docs and _DOC_PATH_RE.search(src)) else (-0.04 if (not wants_test and _TEST_PATH_RE.search(src)) else 0.0)
            h["score"] = (
                h["score"]
                + 4.0 * rrf
                + 0.22 * bm25[idx]
                + 0.12 * kw
                + 0.12 * src_kw
                + (0.30 if defined else 0.0)
                + (0.22 if screen_hit else 0.0)
                + doc_penalty
            )
        hits.sort(key=lambda h: -h["score"])
        # 같은 파일의 여러 청크가 자리를 다 차지하지 않게: 파일마다 가장 좋은 청크 하나 (평가 hit@6 79% → 88%)
        seen_src: set = set()
        hits = [h for h in hits if not (h.get("source", "") in seen_src or seen_src.add(h.get("source", "")))]
        hits = self.ui_text_usages(query, hits, project, top_k)
        hits = self.rerank(query, hits[: max(top_k, settings.rerank_candidates)])
        return [
            {"score": h["score"], "source": h.get("source", ""), "project": h.get("project", ""), "kind": h.get("kind", ""), "content": h.get("content", "")[:1200]}
            for h in hits[:top_k]
        ]

    def ui_text_usages(self, query: str, hits: List[Dict[str, Any]], project: Optional[str], top_k: int) -> List[Dict[str, Any]]:
        """화면 문구 → 코드:
        1) 상위 결과에 메시지 번들(.properties · locales/*.json)이 있으면 키→화면 코드를 바로 뒤에 추가.
        2) 상위에 메시지 번들이 없더라도 질의에 따옴표 문구·한글 UI 키워드가 있으면 i18n 청크를 직접 역조회해 화면 코드를 보강."""
        terms = [t for t in query_terms(query) if len(t) >= 2]
        if not terms or not project:
            return hits
        out: List[Dict[str, Any]] = []
        rest = list(hits)
        added = 0

        def _extract_keys(content: str) -> List[Tuple[str, str]]:
            keys: List[Tuple[str, str]] = []
            for line in content.splitlines():
                m = re.match(r'^\s*"?([\w.$-]{3,})"?\s*[:=]\s*"?(.+?)"?,?\s*$', line)
                if m and sum(t in m.group(2).lower() for t in terms) >= max(1, min(2, len(terms) // 2)):
                    keys.append((m.group(1), m.group(2)[:60]))
            return keys

        while rest:
            h = rest.pop(0)
            out.append(h)
            src = h.get("source", "")
            if added >= 3 or len(out) > top_k or not I18N_RE.search(src):
                continue
            for key, text in _extract_keys(h.get("content", ""))[:2]:
                for u in self.lexical(self.collection_name, [key], project=project, kind="code", per=6):
                    us = u.get("source", "")
                    if us in {o.get("source", "") for o in out} or I18N_RE.search(us):
                        continue
                    rest = [r for r in rest if r.get("source", "") != us]  # 뒤에 있던 같은 파일은 끌어올린다
                    line = next((l.strip() for l in u.get("content", "").splitlines() if key in l), "")[:200]
                    out.append({**u, "score": h["score"] - 0.001, "content": f"[화면 문구 '{text}' (키 {key}) 를 쓰는 코드]\n{line}\n\n{u.get('content', '')}"})
                    added += 1
                    break

        # 능동적 i18n 역조회: 상위에 메시지 파일이 안 잡혔어도 따옴표 문구·한글 도메인어가 있으면 직접 i18n 키를 찾아 화면 연결
        if added == 0:
            quoted = [q.strip() for q in _QUOTED_PHRASE_RE.findall(query or "") if len(q.strip()) >= 2]
            ko_phrases = [t for t in terms if re.fullmatch(r"[가-힣]{3,}", t)][:3]
            probes = (quoted + ko_phrases)[:3]
            if probes:
                top_score = out[0]["score"] if out else 0.85
                i18n_hits = [p for p in self.lexical(self.collection_name, probes, project=project, kind="code", per=8) if I18N_RE.search(p.get("source", ""))]
                for ih in i18n_hits[:2]:
                    for key, text in _extract_keys(ih.get("content", ""))[:2]:
                        if added >= 2:
                            break
                        for u in self.lexical(self.collection_name, [key], project=project, kind="code", per=6):
                            us = u.get("source", "")
                            if us in {o.get("source", "") for o in out} or I18N_RE.search(us):
                                continue
                            line = next((l.strip() for l in u.get("content", "").splitlines() if key in l), "")[:200]
                            out.insert(min(2, len(out)), {
                                **u,
                                "score": top_score - 0.01 * (added + 1),
                                "content": f"[화면 문구 '{text}' (키 {key}) 를 쓰는 코드]\n{line}\n\n{u.get('content', '')}",
                            })
                            added += 1
                            break
        return out

    def lexical(self, collection: str, idents: List[str], project: Optional[str] = None, kind: Optional[str] = None, per: int = 8) -> List[Dict[str, Any]]:
        """식별자·화면코드·문구가 본문(content) 또는 파일 경로(source)에 들어 있는 청크 검색."""
        collection = self._c(collection)
        out: List[Dict[str, Any]] = []
        for ident in idents[:8]:
            if self.qdrant_client is None:
                id_low = ident.lower()
                pts = [p["payload"] for p in self._memory.get(collection, [])
                       if (id_low in p["payload"].get("content", "").lower() or id_low in p["payload"].get("source", "").lower())
                       and (not project or p["payload"].get("project") == project)
                       and (not kind or p["payload"].get("kind") == kind)][:per]
                out.extend(dict(p) for p in pts)
                continue
            must = []
            if project:
                must.append(FieldCondition(key="project", match=MatchValue(value=project)))
            if kind:
                must.append(FieldCondition(key="kind", match=MatchValue(value=kind)))
            should = [
                FieldCondition(key="content", match=MatchText(text=ident)),
                FieldCondition(key="source", match=MatchText(text=ident)),
            ]
            try:
                pts, _ = self.qdrant_client.scroll(
                    collection_name=collection,
                    scroll_filter=Filter(must=must or None, should=should),
                    limit=per,
                    with_payload=True,
                    with_vectors=False,
                )
            except Exception:  # noqa: BLE001 — fallback to content-only MatchText
                try:
                    pts, _ = self.qdrant_client.scroll(
                        collection_name=collection,
                        scroll_filter=Filter(must=must + [FieldCondition(key="content", match=MatchText(text=ident))]),
                        limit=per,
                        with_payload=True,
                        with_vectors=False,
                    )
                except Exception:  # noqa: BLE001
                    continue
            out.extend(dict(p.payload or {}) for p in pts)
        return out

    # ---- 리랭커 (2차 정밀 정렬) ------------------------------------------------------
    _reranker = None
    _reranker_failed = False
    _reranker_lock = threading.Lock()

    def _get_reranker(self):
        if not settings.reranker_model or CodeVectorStore._reranker_failed:
            return None
        if CodeVectorStore._reranker is None:
            with CodeVectorStore._reranker_lock:
                if CodeVectorStore._reranker is None:
                    try:
                        from sentence_transformers import CrossEncoder
                        CodeVectorStore._reranker = CrossEncoder(settings.reranker_model, max_length=512)
                    except Exception as exc:  # noqa: BLE001 — 없으면 하이브리드 점수만 사용
                        print(f"[vector] 리랭커를 쓸 수 없음 ({settings.reranker_model}): {exc}", flush=True)
                        CodeVectorStore._reranker_failed = True
                        return None
        return CodeVectorStore._reranker

    def rerank(self, query: str, hits: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """질문·청크 쌍을 크로스 인코더로 다시 평가해 정렬. 키워드 점수는 작은 가산점으로 남긴다."""
        if len(hits) < 2:
            return hits
        model = self._get_reranker()
        if model is None:
            return hits
        try:
            pairs = [(query, f"{h.get('source', '')}\n{h.get('content', '')[:1500]}") for h in hits]
            scores = model.predict(pairs, batch_size=16, show_progress_bar=False)
        except Exception:  # noqa: BLE001
            return hits
        for h, sc in zip(hits, scores):
            h["rerank_score"] = float(sc)
            h["score"] = float(sc) + 0.1 * (h["score"] - h.get("vector_score", h["score"]))
        return sorted(hits, key=lambda h: -h["score"])

    # ---- 임베딩 모델 교체 시 이전 ----------------------------------------------------
    @staticmethod
    def _rebuild_text(base: str, payload: Dict[str, Any]) -> str:
        """저장된 payload 로 색인 당시의 임베딩 텍스트를 다시 만든다 (해시가 같아 이후 증분 색인이 다시 계산하지 않음)."""
        project, source, content = payload.get("project", ""), payload.get("source", ""), payload.get("content", "")
        kind = payload.get("kind", "")
        if base == settings.prefs_collection:
            return f"[{payload.get('kind')}/{payload.get('scope')}:{payload.get('scope_value', '')}] {payload.get('text', '')}"
        if kind == "attachment":
            return f"{project} 첨부 {source}\n{content[:2000]}"
        if kind == "code":
            return f"{project} {source}\n{content[:2000]}"
        if kind == "style-config":
            return f"{project} style config {source}\n{content[:4000]}"
        return content or payload.get("text", "")

    def migrate_from_legacy(self) -> Dict[str, int]:
        """새 임베딩 모델의 컬렉션이 비어 있으면, 예전(MiniLM) 컬렉션의 내용을 다시 임베딩해 옮긴다.
        원격 PC 가 파일을 다시 올리지 않아도 바로 다국어 검색을 쓸 수 있게."""
        moved: Dict[str, int] = {}
        if self.qdrant_client is None or not self.suffix:
            return moved
        for base in (self.collection_name, settings.prefs_collection, f"{self.collection_name}-attachments"):
            new = self._c(base)
            if not self.qdrant_client.collection_exists(collection_name=base):
                continue
            self.ensure_collection(base)
            if self.qdrant_client.count(collection_name=new, exact=True).count >= self.qdrant_client.count(collection_name=base, exact=True).count:
                continue
            # 중간에 끊겼어도 이어서: 새 컬렉션에 이미 있는 항목은 건너뛴다
            have, off = set(), None
            while True:
                pts, off = self.qdrant_client.scroll(collection_name=new, limit=2048, offset=off, with_payload=False, with_vectors=False)
                have.update(str(p.id) for p in pts)
                if off is None:
                    break
            offset, n = None, 0
            while True:
                points, offset = self.qdrant_client.scroll(collection_name=base, limit=256, offset=offset,
                                                           with_payload=True, with_vectors=False)
                points = [p for p in points if str(p.id) not in have]
                if points:
                    payloads = [p.payload or {} for p in points]
                    vectors = self.embed([self._rebuild_text(base, pl) for pl in payloads])
                    self.qdrant_client.upsert(collection_name=new, points=[
                        PointStruct(id=str(p.id), vector=v.tolist(), payload=pl) for p, v, pl in zip(points, vectors, payloads)])
                    n += len(points)
                if offset is None:
                    break
            moved[base] = n
        return moved
