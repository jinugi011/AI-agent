package com.localagent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PromptDeltaTest {
    private fun base(git: String, methods: String) =
        "intro line\n\n## 일하는 방식\n- rule\n\n## 이 레포의 코딩 방법 (자동 추출)\n$methods\n\n## 작업 폴더 (사용자 PC)\n경로: /x\n$git\ntree"

    @Test
    fun sectionsSplitOnHeadings() {
        assertEquals(listOf("", "일하는 방식", "이 레포의 코딩 방법 (자동 추출)", "작업 폴더 (사용자 PC)"), PromptDelta.sections(base("g", "m")).keys.toList())
    }

    @Test
    fun emptyWhenUnchanged() {
        assertEquals("", PromptDelta.systemUpdate(base("g", "m"), base("g", "m")))
        assertEquals("", PromptDelta.systemUpdate("", base("g", "m")))
    }

    @Test
    fun onlyChangedSections() {
        val u = PromptDelta.systemUpdate(base("git: clean", "m1"), base("git: 2 files changed", "m1"))
        assertTrue(u.contains("최신 프로젝트 정보"))
        assertTrue(u.contains("## 작업 폴더 (사용자 PC)") && u.contains("2 files changed"))
        assertFalse(u.contains("일하는 방식"))
        assertFalse(u.contains("코딩 방법"))
    }

    @Test
    fun capsLongSections() {
        val u = PromptDelta.systemUpdate(base("g", "m"), base("g", "x".repeat(30000)))
        assertTrue(u.length < 13000 && u.contains("생략"))
    }
}
