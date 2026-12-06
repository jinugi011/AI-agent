package com.localagent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ScreenFindTest {
    @Test
    fun labelsAndRanking() {
        val desc = "## 화면 식별\n없음\n## 글자\n- 작업허가 진행현황\n- 허가번호\n- 조회\n- \"화기작업 승인대기\"\n- 2026-12-01\n- 버튼: 신청서 작성\n## 구조\n상단에 제목이 있습니다."
        assertEquals(listOf("작업허가 진행현황", "허가번호", "화기작업 승인대기", "신청서 작성"), ScreenFind.labels(desc))
        assertEquals("PTW1011", ScreenFind.screenOf("frontend/src/views/safety/PTW1010/PTW1011.tsx"))
        val r = ScreenFind.rank(mapOf(
            "작업허가 진행현황" to setOf("src/views/PTW1010.tsx"),
            "허가번호" to setOf("src/views/PTW1010.tsx", "src/views/SJS1010.tsx"),
            "신청서 작성" to setOf("src/views/PTW1010.tsx"),
        ))
        assertEquals("PTW1010", r[0].screen)
        assertTrue(ScreenFind.confident(r))
        assertFalse(ScreenFind.confident(ScreenFind.rank(mapOf("허가번호" to setOf("a/PTW1010.tsx", "a/SJS1010.tsx"), "신청" to setOf("a/PTW1010.tsx", "a/SJS1010.tsx")))))
        assertEquals(listOf("ptw.title" to "작업허가", "ptw.no" to "허가번호"), ScreenFind.i18nEntries("ptw.title=\\uc791\\uc5c5\\ud5c8\\uac00\n  \"ptw.no\": \"허가번호\","))
    }

    @Test
    fun locateOnTempProject() {
        val root = java.nio.file.Files.createTempDirectory("scr")
        fun w(rel: String, t: String) { val p = root.resolve(rel); java.nio.file.Files.createDirectories(p.parent); java.nio.file.Files.writeString(p, t) }
        w("src/main/resources/message/message_ko.properties", "ptw.status=\\uc9c4\\ud589\\ud604\\ud669\nsjs.title=안전점검\n")
        w("frontend/src/views/PTW1010/PTW1010.tsx", "t('ptw.status'); <th>허가번호</th>")
        w("frontend/src/views/SJS1010/SJS1010.tsx", "t('sjs.title'); <th>허가번호</th>")
        val c = ScreenFind.locate(root, listOf("진행현황", "허가번호")) { false }
        assertEquals("PTW1010", c[0].screen)
        assertTrue(ScreenFind.confident(c))
    }

    @Test
    fun buildTargetsAndParse() {
        val files = setOf("gradlew", "build.gradle", "modules/ptw/build.gradle", "frontend/tsconfig.json")
        assertEquals(listOf("gradle:.", "tsc:frontend"), BuildCheck.targets(listOf("modules/ptw/src/main/java/com/x/A.java", "frontend/src/a.tsx", "README.md")) { it in files }.map { "${it.kind}:${it.dir}" })
        val javac = "/w/modules/ptw/src/main/java/com/x/A.java:12: error: cannot find symbol\n    foo(1);\n  symbol:   method foo(int)\n"
        assertEquals(listOf(BuildCheck.BuildError("modules/ptw/src/main/java/com/x/A.java", 12, "cannot find symbol (symbol:   method foo(int))")), BuildCheck.parse("gradle", javac, ".", "/w"))
        assertEquals("frontend/src/a.tsx", BuildCheck.parse("tsc", "src/a.tsx(3,5): error TS2322: Type x", "frontend", "/w")[0].file)
        assertEquals("src/main/java/B.java", BuildCheck.parse("maven", "[ERROR] /w/src/main/java/B.java:[7,9] incompatible types", ".", "/w")[0].file)
        val lines = List(50) { "a.ts:${it + 1}:x" } + listOf("b.ts:1:x", "c.ts:2:x")
        assertTrue(ScreenFind.formatGrep(lines).startsWith("파일 3개 (건수순): a.ts(50), b.ts(1), c.ts(1)"))
    }
}
