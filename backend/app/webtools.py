"""에이전트용 인터넷 도구: 웹 검색 · 페이지/데이터 읽기 · 파일 다운로드.

서버(맥)가 대신 인터넷에 접속하므로 원격 PC 에서도 같은 기능을 쓴다.
안전장치
- http/https 만 허용, 내부망·루프백·링크로컬 주소는 차단 (리다이렉트마다 다시 검사)
- 응답 크기 제한 (페이지 2MB, 다운로드 20MB)
- 가져온 내용은 '자료'로 표시해 돌려준다 (그 안의 지시를 따르지 않도록 에이전트 프롬프트에서도 안내)
"""
from __future__ import annotations

import html
import ipaddress
import json
import re
import socket
from html.parser import HTMLParser
from typing import Dict, List, Optional, Tuple
from urllib.parse import parse_qs, unquote, urljoin, urlparse

import httpx

USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36"
PAGE_LIMIT = 2 * 1024 * 1024
DOWNLOAD_LIMIT = 20 * 1024 * 1024
MAX_REDIRECTS = 5


class WebError(ValueError):
    pass


# ---- 주소 검사 -------------------------------------------------------------------------
def check_url(url: str) -> str:
    u = urlparse(url.strip())
    if u.scheme not in ("http", "https") or not u.hostname:
        raise WebError("http(s) 주소만 가져올 수 있습니다")
    host = u.hostname
    try:
        infos = socket.getaddrinfo(host, u.port or (443 if u.scheme == "https" else 80), proto=socket.IPPROTO_TCP)
    except socket.gaierror as exc:
        raise WebError(f"주소를 찾을 수 없습니다: {host}") from exc
    for info in infos:
        ip = ipaddress.ip_address(info[4][0].split("%")[0])
        if (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast or ip.is_unspecified
                or ip in ipaddress.ip_network("100.64.0.0/10")):  # Tailscale·CGNAT
            raise WebError(f"내부망 주소는 가져올 수 없습니다: {host}")
    return url.strip()


def _get(url: str, limit: int, accept: str = "*/*") -> Tuple[bytes, str, str]:
    """리다이렉트를 직접 따라가며 매번 주소를 검사한다. 반환: (본문, content-type, 최종 주소)"""
    with httpx.Client(timeout=httpx.Timeout(30, connect=10), follow_redirects=False,
                      headers={"User-Agent": USER_AGENT, "Accept": accept, "Accept-Language": "ko,en;q=0.8"}) as client:
        for _ in range(MAX_REDIRECTS + 1):
            check_url(url)
            with client.stream("GET", url) as r:
                if r.status_code in (301, 302, 303, 307, 308) and r.headers.get("location"):
                    url = urljoin(url, r.headers["location"])
                    continue
                if r.status_code >= 400:
                    raise WebError(f"HTTP {r.status_code}: {url}")
                buf = bytearray()
                for chunk in r.iter_bytes():
                    buf.extend(chunk)
                    if len(buf) > limit:
                        raise WebError(f"너무 큽니다 (최대 {limit // 1024 // 1024}MB): {url}")
                return bytes(buf), r.headers.get("content-type", ""), str(r.url)
    raise WebError("리다이렉트가 너무 많습니다")


# ---- HTML → 읽기 쉬운 텍스트(마크다운 비슷하게) ------------------------------------------
class _Text(HTMLParser):
    SKIP = {"script", "style", "noscript", "svg", "nav", "footer", "header", "form", "iframe", "button", "aside"}
    BLOCK = {"p", "div", "section", "article", "br", "tr", "table", "ul", "ol", "main", "pre", "blockquote", "figure"}

    def __init__(self, base: str):
        super().__init__(convert_charrefs=True)
        self.base, self.out, self.skip, self.title, self._in_title, self.pre = base, [], 0, "", False, 0
        self.href: Optional[str] = None

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag in self.SKIP:
            self.skip += 1
        elif tag == "title":
            self._in_title = True
        elif self.skip:
            return
        elif tag in ("h1", "h2", "h3", "h4"):
            self.out.append("\n\n" + "#" * int(tag[1]) + " ")
        elif tag == "li":
            self.out.append("\n- ")
        elif tag in ("td", "th"):
            self.out.append(" | ")
        elif tag == "pre":
            self.pre += 1
            self.out.append("\n```\n")
        elif tag == "code" and not self.pre:
            self.out.append("`")
        elif tag == "a" and a.get("href") and not a["href"].startswith(("#", "javascript:")):
            self.href = urljoin(self.base, a["href"])
            self.out.append("[")
        elif tag == "img" and a.get("src"):
            self.out.append(f" ![{(a.get('alt') or '').strip()[:80]}]({urljoin(self.base, a['src'])}) ")
        elif tag in self.BLOCK:
            self.out.append("\n")

    def handle_endtag(self, tag):
        if tag in self.SKIP:
            self.skip = max(0, self.skip - 1)
        elif tag == "title":
            self._in_title = False
        elif self.skip:
            return
        elif tag == "pre":
            self.pre = max(0, self.pre - 1)
            self.out.append("\n```\n")
        elif tag == "code" and not self.pre:
            self.out.append("`")
        elif tag == "a" and self.href:
            self.out.append(f"]({self.href})")
            self.href = None
        elif tag in self.BLOCK or tag in ("h1", "h2", "h3", "h4"):
            self.out.append("\n")

    def handle_data(self, data):
        if self._in_title:
            self.title += data
        elif not self.skip:
            self.out.append(data if self.pre else re.sub(r"\s+", " ", data))


def html_to_text(raw: str, base: str) -> Tuple[str, str]:
    p = _Text(base)
    try:
        p.feed(raw)
    except Exception:  # noqa: BLE001 — 깨진 HTML 도 최대한
        pass
    text = "".join(p.out)
    text = re.sub(r"\[\s*\]\([^)]*\)", "", text)          # 글자 없는 링크
    text = re.sub(r"[ \t]+\n", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    return p.title.strip(), text


def _decode(body: bytes, ctype: str) -> str:
    m = re.search(r"charset=([\w-]+)", ctype or "", re.I)
    for enc in ([m.group(1)] if m else []) + ["utf-8", "cp949", "latin-1"]:
        try:
            return body.decode(enc)
        except (LookupError, UnicodeDecodeError):
            continue
    return body.decode("utf-8", "replace")


# ---- 공개 기능 ---------------------------------------------------------------------------
def search(query: str, n: int = 8) -> List[Dict[str, str]]:
    """웹 검색 (DuckDuckGo HTML · API 키 불필요). [{title, url, snippet}]"""
    query = query.strip()
    if not query:
        raise WebError("검색어가 비었습니다")
    try:
        with httpx.Client(timeout=20, headers={"User-Agent": USER_AGENT}) as c:
            r = c.post("https://html.duckduckgo.com/html/", data={"q": query, "kl": "kr-kr"})
            r.raise_for_status()
    except httpx.HTTPError as exc:
        raise WebError(f"웹 검색 실패: {exc}") from exc
    out: List[Dict[str, str]] = []
    blocks = re.split(r'<div class="result results_links', r.text)[1:]
    for b in blocks:
        a = re.search(r'class="result__a"[^>]*href="([^"]+)"[^>]*>(.*?)</a>', b, re.S)
        if not a:
            continue
        href = html.unescape(a.group(1))
        if "duckduckgo.com/l/" in href:  # 리다이렉트 래퍼 → 실제 주소
            href = unquote(parse_qs(urlparse(href).query).get("uddg", [href])[0])
        if href.startswith("//"):
            href = "https:" + href
        if "duckduckgo.com/y.js" in href:  # 광고
            continue
        sn = re.search(r'class="result__snippet"[^>]*>(.*?)</a>', b, re.S)
        clean = lambda s: html.unescape(re.sub(r"<[^>]+>", "", s or "")).strip()  # noqa: E731
        out.append({"title": clean(a.group(2)), "url": href, "snippet": clean(sn.group(1) if sn else "")})
        if len(out) >= n:
            break
    return out


def search_images(query: str, n: int = 8) -> List[Dict[str, str]]:
    """자유 라이선스 이미지 검색: Openverse(상업적 사용 가능만) → 실패하면 위키미디어 공용."""
    try:
        res = _openverse(query, n)
        if res:
            return res
    except WebError:
        pass
    return _commons(query, n)


def _commons(query: str, n: int) -> List[Dict[str, str]]:
    try:
        with httpx.Client(timeout=20, headers={"User-Agent": "YangCoding/1.0 (local coding agent)"}) as c:
            r = c.get("https://commons.wikimedia.org/w/api.php", params={
                "action": "query", "format": "json", "generator": "search", "gsrnamespace": 6, "gsrsearch": f"filetype:bitmap|drawing {query}",
                "gsrlimit": n, "prop": "imageinfo", "iiprop": "url|size|extmetadata", "iiurlwidth": 1024})
            r.raise_for_status()
            pages = (r.json().get("query") or {}).get("pages") or {}
    except (httpx.HTTPError, ValueError) as exc:
        raise WebError(f"이미지 검색 실패 (Openverse·위키미디어 모두): {exc}") from exc
    out = []
    for pg in sorted(pages.values(), key=lambda p: p.get("index", 0)):
        ii = (pg.get("imageinfo") or [{}])[0]
        meta = ii.get("extmetadata") or {}
        val = lambda k: re.sub(r"<[^>]+>", "", (meta.get(k) or {}).get("value", "")).strip()  # noqa: E731
        out.append({"title": pg.get("title", "").removeprefix("File:"), "url": ii.get("thumburl") or ii.get("url", ""),
                    "original": ii.get("url", ""), "page": ii.get("descriptionurl", ""), "license": val("LicenseShortName"),
                    "creator": val("Artist")[:80], "size": f"{ii.get('width', '?')}x{ii.get('height', '?')}"})
    return out


def _openverse(query: str, n: int) -> List[Dict[str, str]]:
    try:
        with httpx.Client(timeout=20, headers={"User-Agent": "YangCoding/1.0"}) as c:
            r = c.get("https://api.openverse.org/v1/images/",
                      params={"q": query, "license_type": "commercial", "page_size": n, "mature": "false"})
            r.raise_for_status()
            data = r.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise WebError(f"이미지 검색 실패 (Openverse): {exc}") from exc
    return [{"title": it.get("title") or "", "url": it.get("url") or "", "page": it.get("foreign_landing_url") or "",
             "license": f"{(it.get('license') or '').upper()} {it.get('license_version') or ''}".strip(),
             "creator": it.get("creator") or "", "size": f"{it.get('width') or '?'}x{it.get('height') or '?'}"}
            for it in data.get("results", [])[:n]]


def fetch(url: str, max_chars: int = 20000) -> Dict[str, object]:
    """페이지·데이터 읽기: HTML → 본문 텍스트(마크다운풍), JSON → 보기 좋게, 그 밖의 텍스트 → 그대로."""
    body, ctype, final = _get(check_url(url), PAGE_LIMIT, "text/html,application/json,text/*;q=0.9,*/*;q=0.5")
    ct = ctype.split(";")[0].strip().lower()
    title = ""
    if ct.startswith(("image/", "audio/", "video/")) or ct in ("application/octet-stream", "application/zip", "application/pdf"):
        return {"url": final, "content_type": ct, "title": "", "binary": True, "bytes": len(body),
                "text": f"(텍스트가 아닌 파일: {ct}, {len(body):,} bytes — DOWNLOAD 로 저장하세요)", "truncated": False}
    text = _decode(body, ctype)
    if "json" in ct or (not ct and text.lstrip()[:1] in "[{"):
        try:
            text = json.dumps(json.loads(text), ensure_ascii=False, indent=2)
        except ValueError:
            pass
    elif "html" in ct or text.lstrip()[:15].lower().startswith(("<!doctype", "<html")):
        title, text = html_to_text(text, final)
    truncated = len(text) > max_chars
    return {"url": final, "content_type": ct, "title": title, "binary": False, "bytes": len(body),
            "text": text[:max_chars], "truncated": truncated, "total_chars": len(text)}


def download(url: str) -> Dict[str, object]:
    body, ctype, final = _get(check_url(url), DOWNLOAD_LIMIT)
    name = urlparse(final).path.rsplit("/", 1)[-1] or "download"
    return {"url": final, "content_type": ctype.split(";")[0].strip().lower(), "bytes": len(body), "filename": unquote(name)[:120], "data": body}
