package com.localagent

import com.google.gson.JsonParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class Model3DTest {
    @Test fun `명령 읽기`() {
        assertEquals(Model3D.Cmd("make", "character", "animated", "기수 빨강"), Model3D.parse("동작 기수 빨강"))
        assertEquals(Model3D.Cmd("make", "prop", "finished", "나무 상자"), Model3D.parse("물건 정리 나무 상자"))
        assertEquals("status", Model3D.parse("상태").action)
        assertEquals("make", Model3D.parse("viewer screen with stand").action)
        assertEquals(Model3D.Cmd("save", text = "assets/models"), Model3D.parse("저장 assets/models"))
        assertEquals(Model3D.Cmd("pick", "prop", "", "컵"), Model3D.parse("그림 물건 컵"))
        assertEquals(Model3D.Cmd(), Model3D.parse(""))
    }

    @Test fun `진행 표시와 파일 이름`() {
        val j = JsonParser.parseString("""{"id":"x","title":"기수","steps":["model","finished","rigged"],"status":"running","error":"","current":"finished","note":null,"downloads":{"model":"/m"},"elapsed":75.0}""").asJsonObject
        assertTrue(Model3D.describe(j).contains("만드는 중 · 1분 15초\n✓ 3D·텍스처 → ▶ 정리 → 리깅"))
        assertEquals("model" to "/m", Model3D.result(j))
        assertEquals(emptyList<Any>(), Model3D.more(j))
        j.addProperty("status", "done"); j.addProperty("source", "mcp:claude-code/2")
        assertEquals(listOf("animated", "rigged", "finished"), Model3D.more(j).map { it.second })
        assertEquals("Claude", Model3D.starter(j))
        assertEquals("_a_b_c", Model3D.safeName("../a/b:c"))
    }
}
