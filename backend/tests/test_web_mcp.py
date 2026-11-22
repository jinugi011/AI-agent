"""인터넷 도구(주소 차단·HTML 변환) · MCP 클라이언트 (가짜 stdio 서버)"""
import json
import sys
import textwrap

import pytest

from app import mcp_client, webtools

FAKE_SERVER = textwrap.dedent('''
    import json, sys
    for line in sys.stdin:
        m = json.loads(line)
        if "id" not in m:
            continue
        if m["method"] == "initialize":
            r = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "fake", "version": "1"}}
        elif m["method"] == "tools/list":
            r = {"tools": [{"name": "echo", "description": "Echo text back", "inputSchema": {"type": "object", "properties": {"text": {}}, "required": ["text"]}}]}
        elif m["method"] == "tools/call":
            r = {"content": [{"type": "text", "text": "echo:" + m["params"]["arguments"]["text"]}]}
        else:
            r = {}
        print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": r}), flush=True)
''')


@pytest.mark.parametrize("url", ["http://127.0.0.1:8010/x", "http://localhost/", "http://10.0.0.1/", "ftp://example.com/a", "http://100.75.6.94/"])
def test_internal_and_non_http_urls_blocked(url):
    with pytest.raises(webtools.WebError):
        webtools.check_url(url)


def test_html_to_text_keeps_structure_drops_scripts():
    raw = "<html><head><title>T</title><script>evil()</script></head><body><nav>menu</nav><h2>Install</h2>" \
          "<p>Run <code>pip install x</code></p><ul><li>one</li></ul><a href='/doc'>docs</a><pre>a = 1\n  b = 2</pre></body></html>"
    title, text = webtools.html_to_text(raw, "https://ex.com/p")
    assert title == "T" and "evil" not in text and "menu" not in text
    assert "## Install" in text and "`pip install x`" in text and "- one" in text
    assert "[docs](https://ex.com/doc)" in text and "a = 1\n  b = 2" in text


def test_mcp_stdio_client(tmp_path, monkeypatch):
    server = tmp_path / "fake_mcp.py"
    server.write_text(FAKE_SERVER)
    cfg = tmp_path / "mcp.json"
    monkeypatch.setattr(mcp_client, "CONFIG", cfg)
    mcp_client.save_config({"fake": {"command": sys.executable, "args": [str(server)], "enabled": True, "note": "테스트"},
                            "off": {"command": "nope", "enabled": False}})
    m = mcp_client.MCPManager()
    try:
        m.start_all()
        listed = {s["name"]: s for s in m.list()}
        assert listed["fake"]["connected"] and listed["fake"]["tools"][0]["params"] == ["text"]
        assert not listed["off"]["connected"]
        assert "fake/echo(text)" in m.summary()
        assert m.call("fake", "echo", {"text": "안녕"})["text"] == "echo:안녕"
        with pytest.raises(mcp_client.MCPError, match="echo"):
            m.call("fake", "nope", {})
        with pytest.raises(mcp_client.MCPError):
            m.call("off", "x", {})
    finally:
        m.shutdown()
