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

    @Test fun `리깅 동작 복사`() {
        fun job(id: String, downloads: String, missing: String = "false") =
            JsonParser.parseString("""{"id":"$id","title":"기수","kind":"character","steps":["copied"],"status":"done","error":"","downloads":$downloads,"missing":$missing,"elapsed":3}""").asJsonObject
        val j = job("a", """{"model":"/m","rigged":"/r","copied":"/c"}""")
        assertEquals("copy", Model3D.parse("복사").action)
        assertEquals("make", Model3D.parse("copy of a sword").action)
        assertEquals("copied" to "/c", Model3D.result(j))
        assertTrue(Model3D.describe(j).contains("✓ 리깅·동작 복사"))
        assertTrue(Model3D.more(j).any { it.second == "copy" })
        assertEquals(false, Model3D.canCopy(job("a", """{"model":"/m"}""", "true")))
        val asset = JsonParser.parseString("""{"id":"f","name":"Ally","bones":141,"clips":["Run","Idle"]}""").asJsonObject
        val from = Model3D.copySources(listOf(asset), listOf(j, job("b", """{"rigged":"/r"}"""), job("c", """{"rigged":"/r"}""", "true"), job("d", """{"model":"/m"}""")), "a")
        assertEquals(listOf("f", "b"), from.map { it.second })
        assertTrue(from[0].first.contains("뼈 141개 · 동작 2개"))
    }
}
