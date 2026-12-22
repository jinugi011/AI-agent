package com.localagent

import com.google.gson.JsonParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class Anim2DTest {
    @Test fun `명령 읽기`() {
        assertEquals(Anim2D.Cmd("make", "cutscene", "", "The hero draws his sword"), Anim2D.parse("컷신 The hero draws his sword"))
        assertEquals(Anim2D.Cmd("make", "sprite", "walk", ""), Anim2D.parse("걷기"))
        assertEquals(Anim2D.Cmd("make", "sprite", "attack", "swings the spear"), Anim2D.parse("스프라이트 공격 swings the spear"))
        assertEquals("status", Anim2D.parse("상태").action)
        assertEquals(Anim2D.Cmd("more", text = "he walks away"), Anim2D.parse("이어서 he walks away"))
        assertEquals(Anim2D.Cmd("save", text = "assets/cut"), Anim2D.parse("저장 assets/cut"))
        assertEquals("make", Anim2D.parse("상태 of the city at night").action)
    }

    @Test fun `설명과 저장할 파일`() {
        val s = JsonParser.parseString("""{"id":"${"a".repeat(32)}","kind":"sprite","title":"걷기","move":"walk","status":"done","message":"완료","error":"","elapsed":154.0,
            "settings":{"width":480,"height":480,"frames":33},"made":{"count":2},"files":{"sheet.png":"/s.png","sheet.json":"/s.json","clip.mp4":"/c.mp4"}}""").asJsonObject
        assertTrue(Anim2D.describe(s), Anim2D.describe(s).contains("스프라이트 · 걷기 · 480×480 · 33장 · 2분 34초"))
        assertEquals(listOf("w/sheet.png", "w/sheet.json", "w/frames/frame_000.png", "w/frames/frame_001.png"), Anim2D.saveList(s, "w").map { it.second })
        val c = JsonParser.parseString("""{"id":"b","kind":"cutscene","title":"컷","status":"done","message":"","error":"","elapsed":5.0,"made":{"full_seconds":9.9},
            "files":{"clip.mp4":"/c.mp4","full.mp4":"/f.mp4","poster.png":"/p.png"}}""").asJsonObject
        assertEquals(listOf("/f.mp4" to "c.mp4", "/p.png" to "c_poster.png"), Anim2D.saveList(c, "c"))
        assertTrue(Anim2D.describe(c).contains("이어 붙인 영상 9.9초") && Anim2D.describe(c).contains("/2d 이어서"))
        val r = JsonParser.parseString("""{"status":"running","message":"영상을 만드는 중 47%"}""").asJsonObject
        assertEquals("running/영상을 만드는 중 40%", Anim2D.mark(r))
    }
}
