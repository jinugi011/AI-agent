package com.localagent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ProtocolEditTest {
    @Test
    fun blankLineTolerantAndClosestSnippet() {
        val file = "class A {\n  int a = 1;\n\n  void f() {\n    print(a);\n  }\n}\n"
        val ok = Protocol.applySearchReplace(file, listOf(SearchReplace("  int a = 1;\n  void f() {", "  int a = 2;\n\n  void f() {")))
        assertEquals(1, ok.applied)
        assertTrue(ok.content.contains("int a = 2;"))
        val bad = Protocol.applySearchReplace(file, listOf(SearchReplace("  void f() {\n    print(b);\n  }", "x")))
        assertEquals(0, bad.applied)
        assertTrue(bad.failed[0], bad.failed[0].contains("가장 비슷한 부분") && bad.failed[0].contains("print(a);"))
    }
    @Test
    fun verifiedEditKeepsAllBlocksUnappliedWhenOneIsOutsideRange() {
        val file = "const a = 1;\n  const b = 2;\n"
        val spans = listOf(Protocol.readExcerpt(file).span)
        val blocks = listOf(
            SearchReplace("const a = 1;", "const a = 10;"),
            SearchReplace("const b = 2;", "const b = 20;"),
        )
        val outside = Protocol.applyVerifiedEdit(file, blocks, spans, 1..1)
        assertEquals(0, outside.applied)
        assertEquals(file, outside.content)
        val invalid = Protocol.applyVerifiedEdit(file, blocks.take(1), spans, 0..1)
        assertEquals(0, invalid.applied)
        assertEquals(file, invalid.content)
    }

}

class ProtocolMalformedEditTest {
    @Test
    fun realMalformedModelOutput() {
        val out = "<tool_code>\n<<<EDIT lib/main.dart\n<<<<<<< SEARCH\n  void a() {}\n=======\n  void a() {}\n  void b() {}\n=======\n" +
            "<<<<<<< SEARCH\n    title: Text(x),\n=======\n    title: Text(x),\n    actions: [],\n>>>>>>> REPLACE\nEDIT>>>\n</tool_code>"
        val call = Protocol.parseToolCalls(out).single() as ToolCall.Edit
        assertEquals(2, call.blocks.size)
        assertEquals("  void a() {}\n  void b() {}", call.blocks[0].replace)
        val r = Protocol.applySearchReplace("class X {\n  void a() {}\n  Widget w() => AppBar(\n    title: Text(x),\n  );\n}", call.blocks)
        assertEquals(2, r.applied)
        assertTrue(!Regex("=======|SEARCH|REPLACE").containsMatchIn(r.content))
        val bad = Protocol.parseToolCalls("<<<EDIT a.dart\n<<<<<<< SEARCH\nfoo\nEDIT>>>").single() as ToolCall.Edit
        assertEquals(0, Protocol.applySearchReplace("foo", bad.blocks).applied)
    }
}

class ProtocolUnclosedEditTest {
    @Test
    fun unclosedEditIsApplied() {
        val calls = Protocol.parseToolCalls("<<<EDIT a.dart\n<<<<<<< SEARCH\nx\n=======\ny\n>>>>>>> REPLACE\n<<<RUN flutter test>>>")
        assertEquals(listOf("edit", "run"), calls.map { it.kind })
        assertEquals("y", (calls[0] as ToolCall.Edit).blocks.single().replace)
    }

    @Test
    fun grepShellFlagsAndNewSearchTools() {
        val g1 = Protocol.parseGrepArg("""-i "barCard" frontend/src/styles/""")
        assertEquals("barCard", g1.pattern)
        assertEquals("frontend/src/styles/", g1.scope)
        assertTrue(g1.ignoreCase)

        val g2 = Protocol.parseGrepArg("""-i "PTW\|WorkPermit"""")
        assertEquals("PTW|WorkPermit", g2.pattern)
        assertTrue(g2.ignoreCase)

        val glob = Protocol.parseGrepArg("barCard src/**/*.tsx")
        assertEquals("barCard", glob.pattern)
        assertEquals("src/**/*.tsx", glob.scope)

        val g3 = Protocol.parseGrepArg("def total")
        assertEquals("def total", g3.pattern)
        assertEquals(null, g3.scope)

        val calls = Protocol.parseToolCalls("<<<FIND PTW2011>>>\n<<<OUTLINE src/A.tsx>>>\n<<<SYMBOL barCard>>>\n<<<REFS src/A.tsx:10>>>")
        assertEquals(listOf("find", "outline", "symbol", "refs"), calls.map { it.kind })
    }

    @Test
    fun reindentAndLinePrefixStripOnEdit() {
        val file = "export const wizStep = {\n    barCard:\n      'bg-[#fff1f5]',\n};\n"
        val r1 = Protocol.applySearchReplace(file, listOf(SearchReplace("  barCard:\n    'bg-[#fff1f5]',", "  barCard:\n    'bg-white',")))
        assertEquals(1, r1.applied)
        assertTrue(r1.content, r1.content.contains("    barCard:\n      'bg-white',"))

        val r2 = Protocol.applySearchReplace(file, listOf(SearchReplace("   2|     barCard:\n   3|       'bg-[#fff1f5]',", "   2|     barCard:\n   3|       'bg-black',")))
        assertEquals(1, r2.applied)
        assertTrue(r2.content, r2.content.contains("      'bg-black',"))
    }
}
