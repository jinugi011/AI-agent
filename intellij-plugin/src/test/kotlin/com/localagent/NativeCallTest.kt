package com.localagent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeCallTest {
    @Test
    fun `Qwen 네이티브 tool_call 형식도 도구 호출로 해석`() {
        val text = "헤더를 확인하겠습니다.\n<tool_call>\n<function=read_file>\n<parameter=path>\nsrc/Header.tsx\n</parameter>\n</function>\n</tool_call>\n" +
            "<tool_call>\n<function=str_replace>\n<parameter=path>\nsrc/Header.tsx\n</parameter>\n<parameter=old_str>\n  <ThemeToggle />\n</parameter>\n<parameter=new_str>\n</parameter>\n</function>\n</tool_call>\n" +
            "<tool_call>\n<function=bash>\n<parameter=command>\nnpm test\n</parameter>\n</function>\n</tool_call>"
        val calls = Protocol.parseToolCalls(text)
        assertEquals(3, calls.size)
        assertEquals("src/Header.tsx", (calls[0] as ToolCall.Read).path)
        assertEquals("src/Header.tsx", (calls[1] as ToolCall.Edit).path)
        assertEquals("npm test", (calls[2] as ToolCall.Run).command)
        assertEquals("헤더를 확인하겠습니다.", Protocol.stripToolBlocks(text))
    }

    @Test
    fun `반복 응답 감지`() {
        val a = "EDIT 합니다\n<<<EDIT a.ts\n<<<<<<< SEARCH\nconst x = 1;\n=======\nconst x = 2;\n>>>>>>> REPLACE\nEDIT>>>"
        assertTrue(AgentWorkflow.similar(a, "$a\n"))
        assertFalse(AgentWorkflow.similar(a, a.replace("const x = 2;", "const x = 3;")))
        assertFalse(AgentWorkflow.similar("<<<READ a.ts>>>", "<<<READ b.ts>>>"))
    }
}

class InternetToolParseTest {
    @Test
    fun `인터넷·MCP 도구 파싱`() {
        val text = "<<<WEB flutter riverpod 사용법>>>\n<<<WEB image: pixel art cat>>>\n<<<FETCH https://docs.flutter.dev/x>>>\n" +
            "<<<DOWNLOAD https://upload.wikimedia.org/a.png -> assets/cat.png>>>\n" +
            "<<<MCP context7/query-docs\n{\"libraryId\": \"/rrousselgit/riverpod\", \"query\": \"provider\"}\nMCP>>>\n" +
            "<<<MCP deepwiki/read_wiki_structure {\"repoName\": \"fastapi/fastapi\"}>>>"
        val c = Protocol.parseToolCalls(text)
        assertEquals(listOf("web", "web", "fetch", "download", "mcp", "mcp"), c.map { it.kind })
        assertEquals(ToolCall.Web("pixel art cat", true), c[1])
        assertEquals(ToolCall.Download("https://upload.wikimedia.org/a.png", "assets/cat.png"), c[3])
        assertEquals("context7", (c[4] as ToolCall.Mcp).server)
        assertTrue((c[4] as ToolCall.Mcp).args.contains("provider"))
        assertTrue((c[5] as ToolCall.Mcp).args.contains("fastapi/fastapi"))
        assertEquals("", Protocol.stripToolBlocks(text))
    }
}

class AnnounceTest {
    @Test
    fun `말만 하고 도구 없이 끝낸 응답 감지`() {
        assertTrue(AgentWorkflow.announcesAction("FILE 도구를 사용하여 player.gd 파일에 코드를 작성하겠습니다."))
        assertTrue(AgentWorkflow.announcesAction("파일이 생성되었습니다. 이제 파일에 내용을 작성하겠습니다."))
        assertFalse(AgentWorkflow.announcesAction("수정 완료했습니다. 헤더 버튼을 제거했습니다."))
        assertFalse(AgentWorkflow.announcesAction("어떤 방식으로 구현할까요?"))
    }
}
