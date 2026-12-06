"""멀티모듈 코드 연결 맵(Repo Map): 색인 시 화면코드 ↔ 라우트·컴포넌트·훅·스타일 ↔ 프론트 API ↔ Spring Controller·Service·Mapper XML
관계를 정적 분석으로 추출해 저장하고, 요청 시 관련 있는 1~2 hop 연결 경로만 짧게 컨텍스트에 주입한다.
"""
from __future__ import annotations

import json
import re
from collections import defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

from .config import settings

DIR = Path(settings.state_dir) / "repomap"

_SCREEN_ID_RE = re.compile(r"\b([A-Za-z]{2,5}\d{3,5})\b")
_TS_EXT_RE = re.compile(r"\.(tsx?|jsx?|vue|svelte)$", re.I)
_JVM_EXT_RE = re.compile(r"\.(java|kt)$", re.I)
_STYLE_PATH_RE = re.compile(r"(^|/)(styles?|theme|css)/|\.(css|scss|less)$", re.I)
_HOOK_PATH_RE = re.compile(r"(^|/)hooks?/|/use[A-Z]\w*\.(ts|tsx|js|jsx)$")
_API_PATH_RE = re.compile(r"(^|/)api/|Api\.(ts|js)$", re.I)
_ROUTE_PATH_RE = re.compile(r"(^|/)routes?(/|\.)|router\w*\.(ts|tsx|js|jsx)$", re.I)
_IMPORT_RE = re.compile(r"""(?:from|import)\s+['"]([^'"]+)['"]""")
_CLASS_MAPPING_RE = re.compile(r"""@RequestMapping\s*\(\s*(?:value\s*=\s*|path\s*=\s*)?["']([^"']+)["']""")
_METHOD_MAPPING_RE = re.compile(
    r"""@(?:Get|Post|Put|Delete|Patch|Request)Mapping\s*\(\s*(?:value\s*=\s*|path\s*=\s*)?["']([^"']+)["']"""
)
_URL_LITERAL_RE = re.compile(r"""['"`](/api/[\w/\-{}$]+)['"`]""")
_JAVA_CLASS_REF_RE = re.compile(r"\b([A-Z][A-Za-z0-9_]*(?:Service|ServiceImpl|Mapper|Repository|Dao))\b")
_MYBATIS_NS_RE = re.compile(r"""<mapper\s+[^>]*namespace\s*=\s*["']([^"']+)["']""")
_SKIP_RE = re.compile(r"(^|/)(node_modules|\.git|\.yang|dist|build|target|bin/main|bin/test|static/(lib|libs|vendor|plugins))/|\.min\.", re.I)


def _slug(project: str) -> str:
    return re.sub(r"[^\w.-]", "_", project)[:80]


def _path(project: str) -> Path:
    return DIR / f"{_slug(project)}.json"


def _norm_url(url: str) -> str:
    u = re.sub(r"\$\{[^}]+\}|\{[^}]+\}", "{id}", url.strip())
    u = re.sub(r"/+", "/", u).rstrip("/")
    return u or "/"


def _resolve_ts_import(rel: str, spec: str, known_files: Set[str]) -> Optional[str]:
    if spec.startswith("@/") or spec.startswith("~/"):
        idx = rel.find("src/")
        base = (rel[: idx + 4] if idx >= 0 else "src/") + spec[2:]
    elif spec.startswith("."):
        base = str(Path(rel).parent.joinpath(spec).as_posix())
        # resolve .. segments manually without filesystem access
        parts: List[str] = []
        for seg in base.split("/"):
            if seg in ("", "."):
                continue
            if seg == ".." and parts:
                parts.pop()
            elif seg != "..":
                parts.append(seg)
        base = "/".join(parts)
    else:
        return None
    if base in known_files:
        return base
    for ext in (".ts", ".tsx", ".js", ".jsx", ".vue", "/index.ts", "/index.tsx", "/index.js"):
        cand = base + ext
        if cand in known_files:
            return cand
    return None


def build(docs: Dict[str, str]) -> Dict[str, Any]:
    """문서 맵({rel_path: text})에서 화면·스타일·API·Spring·MyBatis 연결 그래프를 추출한다."""
    clean_docs = {k.replace("\\", "/"): v for k, v in docs.items() if v and not _SKIP_RE.search(k.replace("\\", "/"))}
    known = set(clean_docs.keys())

    screens: Dict[str, Dict[str, List[str]]] = defaultdict(
        lambda: {"views": [], "hooks": [], "styles": [], "apis": [], "routes": []}
    )
    style_imports: Dict[str, List[str]] = {}
    endpoints: Dict[str, Dict[str, List[str]]] = defaultdict(
        lambda: {"controllers": [], "services": [], "mappers": [], "frontend": []}
    )
    class_to_files: Dict[str, List[str]] = defaultdict(list)
    mapper_xml_by_simple: Dict[str, str] = {}

    # 1차 패스: Java/Kotlin 클래스 및 MyBatis XML 매핑 인덱싱
    for rel, text in clean_docs.items():
        if _JVM_EXT_RE.search(rel):
            stem = Path(rel).stem
            class_to_files[stem].append(rel)
        elif rel.lower().endswith(".xml") and "<mapper" in text[:800]:
            m = _MYBATIS_NS_RE.search(text[:1200])
            if m:
                simple = m.group(1).rsplit(".", 1)[-1]
                mapper_xml_by_simple[simple] = rel

    # 2차 패스: 화면코드·스타일 import·API 엔드포인트 연결 추출
    for rel, text in clean_docs.items():
        if _TS_EXT_RE.search(rel):
            # 화면코드별 분류 (파일 경로에 화면코드가 있는 경우)
            ids_in_path = {m.upper() for m in _SCREEN_ID_RE.findall(rel)}
            # 라우트 파일은 본문에서 import 경로에 매핑된 화면코드 추출
            if _ROUTE_PATH_RE.search(rel):
                for line in text.splitlines():
                    for sid in _SCREEN_ID_RE.findall(line):
                        s = sid.upper()
                        if rel not in screens[s]["routes"] and len(screens[s]["routes"]) < 3:
                            screens[s]["routes"].append(rel)
            for sid in ids_in_path:
                bucket = (
                    "styles" if _STYLE_PATH_RE.search(rel)
                    else "hooks" if _HOOK_PATH_RE.search(rel)
                    else "apis" if _API_PATH_RE.search(rel)
                    else "views"
                )
                if rel not in screens[sid][bucket] and len(screens[sid][bucket]) < 8:
                    screens[sid][bucket].append(rel)

            # 스타일/공통 스타일 import 추적 (예: Ptw2011StatusFlow.tsx → common-wizard.ts, PTW2011.ts)
            imported_styles: List[str] = []
            for spec in _IMPORT_RE.findall(text[:4000]):
                resolved = _resolve_ts_import(rel, spec, known)
                if resolved and _STYLE_PATH_RE.search(resolved):
                    if resolved not in imported_styles:
                        imported_styles.append(resolved)
                    for sid in ids_in_path:
                        if resolved not in screens[sid]["styles"] and len(screens[sid]["styles"]) < 10:
                            screens[sid]["styles"].append(resolved)
            if imported_styles:
                style_imports[rel] = imported_styles[:6]

            # 프론트엔드 API 호출 URL 추출
            for raw_url in _URL_LITERAL_RE.findall(text):
                url = _norm_url(raw_url)
                if rel not in endpoints[url]["frontend"] and len(endpoints[url]["frontend"]) < 6:
                    endpoints[url]["frontend"].append(rel)

        elif _JVM_EXT_RE.search(rel) and ("Mapping(" in text or "@RestController" in text or "@Controller" in text):
            base_m = _CLASS_MAPPING_RE.search(text[:2500])
            base_url = base_m.group(1) if base_m else ""
            sub_urls = _METHOD_MAPPING_RE.findall(text)
            full_urls = [_norm_url(f"{base_url}/{sub}") for sub in sub_urls] if sub_urls else ([_norm_url(base_url)] if base_url else [])
            if not full_urls:
                continue
            # Controller 가 참조하는 Service / Impl / Mapper / XML 연결
            refs = set(_JAVA_CLASS_REF_RE.findall(text))
            services: List[str] = []
            mappers: List[str] = []
            for r in sorted(refs):
                for candidate_name in (r, f"{r}Impl"):
                    for f in class_to_files.get(candidate_name, []):
                        if f == rel:
                            continue
                        if "Mapper" in candidate_name or "Repository" in candidate_name or "Dao" in candidate_name:
                            if f not in mappers:
                                mappers.append(f)
                        elif f not in services:
                            services.append(f)
                if r in mapper_xml_by_simple and mapper_xml_by_simple[r] not in mappers:
                    mappers.append(mapper_xml_by_simple[r])
            # ServiceImpl 안의 Mapper 도 1-hop 더 따라감
            for sf in list(services)[:4]:
                stext = clean_docs.get(sf, "")
                for mr in _JAVA_CLASS_REF_RE.findall(stext):
                    if any(k in mr for k in ("Mapper", "Repository", "Dao")):
                        for f in class_to_files.get(mr, []):
                            if f not in mappers:
                                mappers.append(f)
                        if mr in mapper_xml_by_simple and mapper_xml_by_simple[mr] not in mappers:
                            mappers.append(mapper_xml_by_simple[mr])
            for url in full_urls:
                ep = endpoints[url]
                if rel not in ep["controllers"] and len(ep["controllers"]) < 4:
                    ep["controllers"].append(rel)
                for sf in services[:4]:
                    if sf not in ep["services"] and len(ep["services"]) < 6:
                        ep["services"].append(sf)
                for mf in mappers[:4]:
                    if mf not in ep["mappers"] and len(ep["mappers"]) < 6:
                        ep["mappers"].append(mf)

    # 빈 항목 정리
    pruned_screens = {k: {bk: bv for bk, bv in v.items() if bv} for k, v in screens.items() if any(v.values())}
    pruned_endpoints = {
        k: {bk: bv for bk, bv in v.items() if bv}
        for k, v in endpoints.items()
        if v["controllers"] or (v["frontend"] and (v["services"] or v["mappers"]))
    }
    return {
        "screens": pruned_screens,
        "endpoints": pruned_endpoints,
        "style_imports": style_imports,
        "stats": {
            "files": len(clean_docs),
            "screens": len(pruned_screens),
            "endpoints": len(pruned_endpoints),
        },
    }


def build_and_save(project: str, docs: Dict[str, str]) -> Dict[str, Any]:
    if not project:
        return {}
    data = build(docs)
    DIR.mkdir(parents=True, exist_ok=True)
    tmp = _path(project).with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    tmp.replace(_path(project))
    return data["stats"]


def load(project: str) -> Optional[Dict[str, Any]]:
    if not project:
        return None
    p = _path(project)
    if not p.exists():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return None


def render_for(project: str, query: str, hit_sources: Optional[List[str]] = None, max_chars: int = 1600) -> str:
    """질의와 상위 검색 파일에 연결된 화면·스타일·API·Controller·Mapper 경로만 1~2 hop 요약한다."""
    data = load(project)
    if not data:
        return ""
    hit_sources = [h.replace("\\", "/") for h in (hit_sources or [])]
    screens = data.get("screens") or {}
    endpoints = data.get("endpoints") or {}
    style_imports = data.get("style_imports") or {}

    lines: List[str] = []

    # 1) 질의 또는 상위 검색 파일에서 발견된 화면코드 → View/Hook/Style/API 연결
    cand_screens: List[str] = []
    for src_text in [query or "", *hit_sources[:4]]:
        for sid in _SCREEN_ID_RE.findall(src_text):
            u = sid.upper()
            if u in screens and u not in cand_screens:
                cand_screens.append(u)
    for sid in cand_screens[:3]:
        s = screens[sid]
        parts = []
        for label, key in (("화면", "views"), ("훅", "hooks"), ("스타일", "styles"), ("API", "apis"), ("라우트", "routes")):
            vals = s.get(key) or []
            if vals:
                parts.append(f"{label}: {', '.join(vals[:4])}")
        if parts:
            lines.append(f"- 화면 {sid} → " + " | ".join(parts))

    # 2) 상위 검색 컴포넌트가 import 하는 스타일 정의 파일 (오버라이드/공통 스타일 추적)
    style_lines: List[str] = []
    for src in hit_sources[:5]:
        imps = style_imports.get(src)
        if imps:
            style_lines.append(f"- {src} 스타일 참조 → {', '.join(imps[:4])}")
    lines.extend(style_lines[:3])

    # 3) 질의나 상위 검색 파일과 연결된 API 엔드포인트 ↔ Controller ↔ Service ↔ Mapper XML
    q_low = (query or "").lower()
    url_hits = [_norm_url(u) for u in _URL_LITERAL_RE.findall(query or "")]
    ep_matches: List[tuple[int, str, Dict[str, List[str]]]] = []
    hit_set = set(hit_sources[:6])
    for url, ep in endpoints.items():
        score = 0
        if url in url_hits or any(url.startswith(u) or u.startswith(url) for u in url_hits):
            score += 10
        all_files = set(ep.get("controllers", []) + ep.get("services", []) + ep.get("mappers", []) + ep.get("frontend", []))
        if all_files & hit_set:
            score += 5
        segs = [seg for seg in url.lower().split("/") if len(seg) >= 3 and seg != "api"]
        if any(seg in q_low for seg in segs):
            score += 3
        if score > 0:
            ep_matches.append((score, url, ep))
    ep_matches.sort(key=lambda x: (-x[0], x[1]))
    for _, url, ep in ep_matches[:3]:
        parts = []
        for label, key in (("FE", "frontend"), ("Controller", "controllers"), ("Service", "services"), ("Mapper", "mappers")):
            vals = ep.get(key) or []
            if vals:
                parts.append(f"{label}: {', '.join(vals[:2])}")
        if parts:
            lines.append(f"- API {url} → " + " | ".join(parts))

    if not lines:
        return ""
    out = "\n".join(lines)
    return out[:max_chars] + ("\n…(생략)" if len(out) > max_chars else "")
