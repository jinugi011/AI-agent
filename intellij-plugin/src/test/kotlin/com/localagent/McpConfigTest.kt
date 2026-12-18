package com.localagent

import com.google.gson.JsonParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class McpConfigTest {
    private val remote = McpConfig.Target("http://mac.ts.net:18010/mcp", "tok\"1")
    private val local = McpConfig.Target("http://127.0.0.1:8010/mcp", "")

    @Test
    fun `Codex - 기존 설정은 두고 yang 만 추가 갱신 삭제`() {
        val orig = "model = \"gpt-5\"\n\n[projects.\"/a\"]\ntrust_level = \"trusted\"\n\n[mcp_servers.yang]\nurl = \"old\"\n\n[mcp_servers.yang.env]\nX = \"1\"\n\n[mcp_servers.other]\nurl = \"keep\"\n"
        val up = McpConfig.upsertCodexToml(orig, remote)
        assertTrue(up.contains("model = \"gpt-5\""))
        assertTrue(up.contains("[mcp_servers.other]\nurl = \"keep\""))
        assertFalse(up.contains("url = \"old\"") || up.contains("X = \"1\""))
        assertEquals(1, Regex("""\[mcp_servers\.yang]""").findAll(up).count())
        assertTrue(up.contains("url = \"http://mac.ts.net:18010/mcp\""))
        assertTrue(up.contains("http_headers = { \"Authorization\" = \"Bearer tok\\\"1\" }"))
        assertTrue(up.contains("tool_timeout_sec = 1800"))
        assertEquals(up, McpConfig.upsertCodexToml(up, remote))
        assertTrue(McpConfig.codexConnected(up))
        val rm = McpConfig.removeCodexToml(up)
        assertFalse(McpConfig.codexConnected(rm))
        assertTrue(rm.contains("[mcp_servers.other]"))
        assertFalse(McpConfig.upsertCodexToml("", local).contains("http_headers"))
    }

    @Test
    fun `Antigravity - serverUrl headers, 빈 파일 허용, 깨진 JSON 거부`() {
        val up = JsonParser.parseString(McpConfig.upsertAntigravity("{\"mcpServers\":{\"x\":{\"command\":\"a\"}},\"other\":1}", remote)).asJsonObject
        val y = up.getAsJsonObject("mcpServers").getAsJsonObject("yang")
        assertEquals(remote.url, y.get("serverUrl").asString)
        assertEquals("Bearer tok\"1", y.getAsJsonObject("headers").get("Authorization").asString)
        assertEquals(1800, y.get("timeoutSeconds").asInt)
        assertEquals("a", up.getAsJsonObject("mcpServers").getAsJsonObject("x").get("command").asString)
        assertFalse(JsonParser.parseString(McpConfig.upsertAntigravity("", local)).asJsonObject.getAsJsonObject("mcpServers").getAsJsonObject("yang").has("headers"))
        assertTrue(runCatching { McpConfig.upsertAntigravity("{ // comment", local) }.isFailure)
        val rm = McpConfig.removeJsonServer(up.toString(), "f")
        assertFalse(McpConfig.jsonConnected(rm))
        assertTrue(McpConfig.jsonConnected(up.toString()))
    }

    @Test
    fun `Claude Code - CLI 인자와 claude json 대체 경로`() {
        assertEquals(listOf("mcp", "add", "-s", "user", "--transport", "http", "yang", local.url), McpConfig.claudeAddArgs(local))
        assertEquals(listOf("--header", "Authorization: Bearer tok\"1"), McpConfig.claudeAddArgs(remote).takeLast(2))
        val up = JsonParser.parseString(McpConfig.upsertClaudeJson("{\"numStartups\":3}", remote)).asJsonObject
        assertEquals("http", up.getAsJsonObject("mcpServers").getAsJsonObject("yang").get("type").asString)
        assertEquals(3, up.get("numStartups").asInt)
    }

    @Test
    fun `Claude 앱은 stdio 로 등록하고 원격이면 거부`() {
        val up = McpConfig.parseJsonConfig(McpConfig.upsertClaudeDesktop("""{"preferences":{"p":1}}""", McpConfig.Target("http://127.0.0.1:8010/mcp", "", "/r/yang-server")), "f")
        assertEquals("""{"command":"/r/yang-server","args":["mcp"]}""", up.getAsJsonObject("mcpServers").getAsJsonObject("yang").toString())
        assertTrue(up.has("preferences"))
        assertTrue(runCatching { McpConfig.upsertClaudeDesktop("{}", McpConfig.Target("http://mac/mcp", "t")) }.isFailure)
    }
}
