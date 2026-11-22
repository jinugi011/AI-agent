"""MCP(Model Context Protocol) 클라이언트: 외부 MCP 서버의 도구를 에이전트가 쓸 수 있게 연결한다.

- 전송: stdio (명령 실행: npx·uvx 등) · Streamable HTTP (원격 URL)
- 설정: data/agent_state/mcp_servers.json  (없으면 기본값으로 만든다)
    {"servers": {"이름": {"command": "npx", "args": [...], "env": {...}, "enabled": true, "note": "..."},
                 "이름2": {"url": "https://…/mcp", "headers": {...}, "enabled": true}}}
- 공식 Python SDK 는 이 서버의 FastAPI/pydantic 버전과 맞지 않아, 필요한 부분(initialize · tools/list · tools/call)만 직접 구현했다.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

import httpx

from .config import settings

CONFIG = Path(settings.state_dir) / "mcp_servers.json"
PROTOCOL = "2025-06-18"
CLIENT_INFO = {"name": "yang-coding", "version": "1.0"}

# 키 없이 바로 쓸 수 있고 코딩에 도움이 되는 서버는 켜 두고, 키가 필요한 것은 꺼 둔다.
DEFAULT_SERVERS: Dict[str, Dict[str, Any]] = {
    "context7": {"command": "npx", "args": ["-y", "@upstash/context7-mcp@latest"], "enabled": True,
                 "note": "라이브러리·프레임워크 최신 공식 문서/예제 검색 (키 불필요)"},
    "deepwiki": {"url": "https://mcp.deepwiki.com/mcp", "enabled": True,
                 "note": "공개 GitHub 레포 구조·사용법 질의 (키 불필요)"},
    "github": {"url": "https://api.githubcopilot.com/mcp/", "headers": {"Authorization": "Bearer <GITHUB_TOKEN>"}, "enabled": False,
               "note": "GitHub 이슈·PR·코드 검색 — 토큰을 넣고 enabled true"},
    "playwright": {"command": "npx", "args": ["-y", "@playwright/mcp@latest", "--headless"], "enabled": False,
                   "note": "헤드리스 브라우저로 웹 페이지 조작·캡처 (처음 켤 때 브라우저 설치)"},
}


class MCPError(RuntimeError):
    pass


def load_config() -> Dict[str, Dict[str, Any]]:
    if not CONFIG.exists():
        CONFIG.write_text(json.dumps({"servers": DEFAULT_SERVERS}, ensure_ascii=False, indent=2), encoding="utf-8")
    try:
        return json.loads(CONFIG.read_text(encoding="utf-8")).get("servers", {})
    except (OSError, ValueError):
        return {}


def save_config(servers: Dict[str, Dict[str, Any]]) -> None:
    tmp = CONFIG.with_suffix(".tmp")
    tmp.write_text(json.dumps({"servers": servers}, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(CONFIG)


# ---- 전송 ---------------------------------------------------------------------------------
class _Stdio:
    def __init__(self, name: str, cfg: Dict[str, Any]):
        cmd = shutil.which(cfg["command"]) or cfg["command"]
        env = {**os.environ, **{k: str(v) for k, v in (cfg.get("env") or {}).items()}}
        env["PATH"] = env.get("PATH", "") + ":/opt/homebrew/bin:/usr/local/bin"
        self.proc = subprocess.Popen([cmd, *cfg.get("args", [])], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, env=env, text=True, encoding="utf-8", bufsize=1)
        self.name, self.lock, self.next_id = name, threading.Lock(), 0
        self.pending: Dict[int, Dict[str, Any]] = {}
        self.events: Dict[int, threading.Event] = {}
        self.stderr: List[str] = []
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=self._drain_err, daemon=True).start()

    def _drain_err(self):
        for line in self.proc.stderr:  # 로그가 쌓여 파이프가 막히지 않게 읽어 버린다 (마지막 몇 줄만 보관)
            self.stderr = (self.stderr + [line.rstrip()])[-20:]

    def _read(self):
        for line in self.proc.stdout:
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if "id" in msg and ("result" in msg or "error" in msg):
                ev = self.events.get(msg["id"])
                if ev:
                    self.pending[msg["id"]] = msg
                    ev.set()
            elif "id" in msg and "method" in msg:  # 서버 → 클라이언트 요청(ping 등)은 빈 결과로 답한다
                self._write({"jsonrpc": "2.0", "id": msg["id"], "result": {}})

    def _write(self, obj):
        with self.lock:
            self.proc.stdin.write(json.dumps(obj, ensure_ascii=False) + "\n")
            self.proc.stdin.flush()

    def alive(self) -> bool:
        return self.proc.poll() is None

    def request(self, method: str, params: Dict[str, Any], timeout: float) -> Dict[str, Any]:
        if not self.alive():
            raise MCPError(f"{self.name} 서버가 종료됨: {' / '.join(self.stderr[-3:])}")
        with self.lock:
            self.next_id += 1
            rid = self.next_id
        ev = self.events[rid] = threading.Event()
        self._write({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
        if not ev.wait(timeout):
            self.events.pop(rid, None)
            raise MCPError(f"{self.name}: {method} 응답 시간 초과 ({timeout:.0f}s)")
        self.events.pop(rid, None)
        msg = self.pending.pop(rid)
        if "error" in msg:
            raise MCPError(f"{self.name}: {msg['error'].get('message', msg['error'])}")
        return msg["result"]

    def notify(self, method: str, params: Optional[Dict[str, Any]] = None):
        self._write({"jsonrpc": "2.0", "method": method, **({"params": params} if params else {})})

    def close(self):
        try:
            self.proc.terminate()
            self.proc.wait(5)
        except Exception:  # noqa: BLE001
            self.proc.kill()


class _Http:
    """Streamable HTTP 전송: JSON-RPC 를 POST 하고 JSON 또는 SSE(text/event-stream) 응답을 읽는다."""

    def __init__(self, name: str, cfg: Dict[str, Any]):
        if any("<" in str(v) for v in (cfg.get("headers") or {}).values()):
            raise MCPError(f"{name}: 설정의 headers 에 토큰을 넣어 주세요 ({CONFIG})")
        self.name, self.url = name, cfg["url"]
        self.headers = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json", **(cfg.get("headers") or {})}
        self.session: Optional[str] = None
        self.next_id = 0
        self.lock = threading.Lock()

    def alive(self) -> bool:
        return True

    def _post(self, obj, timeout: float) -> Optional[Dict[str, Any]]:
        h = dict(self.headers)
        if self.session:
            h["Mcp-Session-Id"] = self.session
            h["MCP-Protocol-Version"] = PROTOCOL
        with httpx.Client(timeout=httpx.Timeout(timeout, connect=10)) as c:
            r = c.post(self.url, json=obj, headers=h)
        if r.headers.get("mcp-session-id"):
            self.session = r.headers["mcp-session-id"]
        if r.status_code == 202 or "id" not in obj:
            return None
        if r.status_code >= 400:
            raise MCPError(f"{self.name}: HTTP {r.status_code} {r.text[:200]}")
        if "text/event-stream" in r.headers.get("content-type", ""):
            for block in r.text.split("\n\n"):
                data = "\n".join(l[5:].strip() for l in block.splitlines() if l.startswith("data:"))
                if data:
                    msg = json.loads(data)
                    if msg.get("id") == obj["id"]:
                        return msg
            raise MCPError(f"{self.name}: 응답이 없습니다")
        return r.json()

    def request(self, method: str, params: Dict[str, Any], timeout: float) -> Dict[str, Any]:
        with self.lock:
            self.next_id += 1
            rid = self.next_id
        try:
            msg = self._post({"jsonrpc": "2.0", "id": rid, "method": method, "params": params}, timeout)
        except httpx.HTTPError as exc:
            raise MCPError(f"{self.name}: {exc}") from exc
        if msg is None:
            raise MCPError(f"{self.name}: 빈 응답")
        if "error" in msg:
            raise MCPError(f"{self.name}: {msg['error'].get('message', msg['error'])}")
        return msg["result"]

    def notify(self, method: str, params: Optional[Dict[str, Any]] = None):
        try:
            self._post({"jsonrpc": "2.0", "method": method, **({"params": params} if params else {})}, 10)
        except Exception:  # noqa: BLE001
            pass

    def close(self):
        pass


# ---- 서버 관리 -----------------------------------------------------------------------------
class MCPManager:
    def __init__(self):
        self.conns: Dict[str, Any] = {}
        self.tools: Dict[str, List[Dict[str, Any]]] = {}
        self.errors: Dict[str, str] = {}
        self.lock = threading.Lock()

    def _connect(self, name: str, cfg: Dict[str, Any]):
        conn = _Http(name, cfg) if cfg.get("url") else _Stdio(name, cfg)
        try:
            conn.request("initialize", {"protocolVersion": PROTOCOL, "capabilities": {}, "clientInfo": CLIENT_INFO}, 120)
            conn.notify("notifications/initialized")
            tools, cursor = [], None
            while True:
                res = conn.request("tools/list", {"cursor": cursor} if cursor else {}, 60)
                tools += res.get("tools", [])
                cursor = res.get("nextCursor")
                if not cursor:
                    break
        except Exception:
            conn.close()
            raise
        return conn, tools

    def ensure(self, name: str):
        cfg = load_config().get(name)
        if not cfg or not cfg.get("enabled"):
            raise MCPError(f"MCP 서버 '{name}' 이(가) 없거나 꺼져 있습니다 ({CONFIG})")
        with self.lock:
            conn = self.conns.get(name)
            if conn is not None and conn.alive():
                return conn
            try:
                conn, tools = self._connect(name, cfg)
            except Exception as exc:  # noqa: BLE001
                self.errors[name] = str(exc)[:300]
                raise MCPError(f"MCP 서버 '{name}' 연결 실패: {exc}") from exc
            self.conns[name], self.tools[name] = conn, tools
            self.errors.pop(name, None)
            return conn

    def start_all(self):
        for name, cfg in load_config().items():
            if cfg.get("enabled"):
                try:
                    self.ensure(name)
                except MCPError:
                    pass

    def list(self) -> List[Dict[str, Any]]:
        out = []
        for name, cfg in load_config().items():
            out.append({"name": name, "enabled": bool(cfg.get("enabled")), "note": cfg.get("note", ""),
                        "transport": "http" if cfg.get("url") else "stdio", "connected": name in self.conns and self.conns[name].alive(),
                        "error": self.errors.get(name, ""),
                        "tools": [{"name": t["name"], "description": (t.get("description") or "")[:300],
                                   "params": _params(t.get("inputSchema") or {})} for t in self.tools.get(name, [])]})
        return out

    def summary(self) -> str:
        """시스템 프롬프트용 짧은 도구 목록 (연결된 서버만)"""
        lines = []
        for s in self.list():
            if not s["connected"] or not s["tools"]:
                continue
            lines.append(f"- {s['name']}: {s['note']}")
            for t in s["tools"][:12]:
                desc = t["description"].split("\n")[0][:140]
                lines.append(f"    {s['name']}/{t['name']}({', '.join(t['params'])}) — {desc}")
        return "\n".join(lines)

    def call(self, server: str, tool: str, arguments: Dict[str, Any], timeout: float = 120) -> Dict[str, Any]:
        conn = self.ensure(server)
        known = {t["name"] for t in self.tools.get(server, [])}
        if known and tool not in known:
            raise MCPError(f"'{server}' 에 '{tool}' 도구가 없습니다. 있는 도구: {', '.join(sorted(known))}")
        t0 = time.time()
        res = conn.request("tools/call", {"name": tool, "arguments": arguments or {}}, timeout)
        parts = []
        for c in res.get("content", []):
            if c.get("type") == "text":
                parts.append(c.get("text", ""))
            elif c.get("type") == "image":
                parts.append(f"(이미지 {c.get('mimeType', '')} {len(c.get('data', '')) * 3 // 4:,} bytes)")
            elif c.get("type") == "resource":
                r = c.get("resource") or {}
                parts.append(r.get("text") or f"(리소스 {r.get('uri', '')})")
        if not parts and res.get("structuredContent") is not None:
            parts.append(json.dumps(res["structuredContent"], ensure_ascii=False, indent=2))
        return {"text": "\n".join(parts), "is_error": bool(res.get("isError")), "seconds": round(time.time() - t0, 1)}

    def shutdown(self):
        for c in self.conns.values():
            c.close()
        self.conns.clear()


def _params(schema: Dict[str, Any]) -> List[str]:
    req = set(schema.get("required") or [])
    return [f"{k}{'' if k in req else '?'}" for k in (schema.get("properties") or {})]


manager = MCPManager()
