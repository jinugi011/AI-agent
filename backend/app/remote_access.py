"""이 맥 원격 접속: 상태(SSH·화면 공유·FileVault·Tailscale) + 웹 터미널(브라우저 안의 진짜 터미널).

웹 터미널은 이 맥에서 셸을 그대로 여는 기능이라 '소유자'만 쓸 수 있다:
  - 이 맥 자신(원격 헤더 없음), 또는
  - Tailscale serve 를 거친 요청 중 허용 목록 계정(tailscale_users.txt) — API 토큰만으로는 열 수 없다.
HTTP 미들웨어는 웹소켓에 적용되지 않으므로 여기서 직접 검사한다.
"""
from __future__ import annotations

import asyncio
import fcntl
import getpass
import json
import os
import platform
import pty
import signal
import socket
import struct
import subprocess
import termios
import time
from pathlib import Path
from typing import Dict, Optional

from fastapi import WebSocket, WebSocketDisconnect

from . import security

MAX_SESSIONS = 4
_sessions: Dict[int, float] = {}


def _run(cmd, timeout: float = 5) -> str:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout).stdout
    except Exception:  # noqa: BLE001
        return ""


def _port_open(port: int, host: str = "127.0.0.1") -> bool:
    try:
        with socket.create_connection((host, port), timeout=1.5):
            return True
    except OSError:
        return False


def _tailscale() -> Dict:
    for ts in ("/usr/local/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"):
        if Path(ts).exists():
            try:
                d = json.loads(_run([ts, "status", "--json"], 8) or "{}")
            except ValueError:
                d = {}
            me = d.get("Self") or {}
            return {"running": d.get("BackendState") == "Running", "name": (me.get("DNSName") or "").rstrip("."),
                    "short": (me.get("DNSName") or "").split(".")[0], "ips": me.get("TailscaleIPs") or []}
    return {"running": False, "name": "", "short": "", "ips": []}


def _lan_ip() -> str:
    iface = ""
    for line in _run(["route", "-n", "get", "default"]).splitlines():
        if "interface:" in line:
            iface = line.split(":", 1)[1].strip()
    return _run(["ipconfig", "getifaddr", iface]).strip() if iface else ""


def status() -> Dict:
    ts = _tailscale()
    fv = _run(["fdesetup", "status"]).strip()
    autologin = _run(["defaults", "read", "/Library/Preferences/com.apple.loginwindow", "autoLoginUser"]).strip()
    iface = _default_iface()
    ports, port = {}, ""
    for line in _run(["networksetup", "-listallhardwareports"]).splitlines():
        if line.startswith("Hardware Port:"):
            port = line.split(":", 1)[1].strip()
        elif line.startswith("Device:"):
            ports[line.split(":", 1)[1].strip()] = port
    port_name = ports.get(iface, "")
    return {
        "user": getpass.getuser(),
        "host": ts["name"] or socket.gethostname(),
        "short": ts["short"] or socket.gethostname().split(".")[0],
        "tailscale": ts,
        "lan_ip": _lan_ip(),
        "network": port_name or iface,
        "wired": bool(port_name) and "Wi-Fi" not in port_name,
        "macos": platform.mac_ver()[0],
        "ssh": _port_open(22),
        "screen_sharing": _port_open(5900),
        "filevault": "on" if "is On" in fv else ("progress" if "progress" in fv.lower() else "off"),
        "autologin": autologin,
        "web_terminal_sessions": len(_sessions),
    }


def _default_iface() -> str:
    for line in _run(["route", "-n", "get", "default"]).splitlines():
        if "interface:" in line:
            return line.split(":", 1)[1].strip()
    return ""


def owner_allowed(headers) -> Optional[str]:
    """웹 터미널을 열 수 있는 사람인지: 이 맥 자신 또는 허용된 Tailscale 계정"""
    if not security.is_remote(headers):
        return "local"
    return security.trusted_tailscale_user(headers)


def _set_size(fd: int, rows: int, cols: int) -> None:
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", max(5, rows), max(20, cols), 0, 0))


async def terminal(ws: WebSocket) -> None:
    who = owner_allowed(ws.headers)
    if not who:
        await ws.close(code=4403, reason="owner only")
        security.audit(ws.headers, "WS", "/api/admin/terminal", 403)
        return
    if len(_sessions) >= MAX_SESSIONS:
        await ws.close(code=4429, reason="too many sessions")
        return
    await ws.accept()
    security.audit(ws.headers, "WS", "/api/admin/terminal", 101)
    pid, fd = pty.fork()
    if pid == 0:  # 자식: 로그인 셸
        os.chdir(str(Path.home()))
        env = {k: v for k, v in os.environ.items() if not k.startswith(("AGENT_", "ENGINE_", "CLIENT_"))}
        env.update({"TERM": "xterm-256color", "LANG": env.get("LANG", "ko_KR.UTF-8"), "YANG_WEB_TERMINAL": "1"})
        os.execve("/bin/zsh", ["-zsh", "-l"], env)
    _sessions[pid] = time.time()
    loop = asyncio.get_running_loop()
    queue: "asyncio.Queue[bytes]" = asyncio.Queue()

    def readable() -> None:
        try:
            data = os.read(fd, 65536)
        except OSError:
            data = b""
        queue.put_nowait(data)
        if not data:
            loop.remove_reader(fd)

    os.set_blocking(fd, False)
    loop.add_reader(fd, readable)

    async def pump_out() -> None:
        while True:
            data = await queue.get()
            if not data:
                await ws.close(code=1000, reason="shell exited")
                return
            await ws.send_bytes(data)

    out_task = asyncio.create_task(pump_out())
    try:
        while True:
            msg = await ws.receive()
            if msg.get("type") == "websocket.disconnect":
                break
            if msg.get("bytes") is not None:
                os.write(fd, msg["bytes"])
                continue
            text = msg.get("text") or ""
            try:
                ev = json.loads(text)
            except ValueError:
                os.write(fd, text.encode())
                continue
            if ev.get("type") == "input":
                os.write(fd, str(ev.get("data", "")).encode())
            elif ev.get("type") == "resize":
                _set_size(fd, int(ev.get("rows", 24)), int(ev.get("cols", 80)))
    except (WebSocketDisconnect, RuntimeError, OSError):
        pass
    finally:
        out_task.cancel()
        try:
            loop.remove_reader(fd)
        except Exception:  # noqa: BLE001
            pass
        for sig in (signal.SIGHUP, signal.SIGKILL):
            try:
                os.killpg(os.getpgid(pid), sig)
            except (ProcessLookupError, PermissionError, OSError):
                try:
                    os.kill(pid, sig)
                except OSError:
                    pass
            await asyncio.sleep(0.2)
        try:
            os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            pass
        os.close(fd)
        _sessions.pop(pid, None)
