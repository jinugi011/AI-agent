package com.localagent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test

class KeepAwakeTest {
    @Test
    fun `잠자기 방지 - 플랫폼별 명령`() {
        assertEquals(listOf("/usr/bin/caffeinate", "-i", "-w", "123"), KeepAwake.command("Mac OS X", 123))
        assertEquals("systemd-inhibit", KeepAwake.command("Linux", 1)?.first())
        val win = KeepAwake.command("Windows 11", 77)!!.joinToString(" ")
        assertTrue(win.contains("SetThreadExecutionState(0x80000001)"))
        assertTrue(win.contains("Wait-Process -Id 77"))
        assertNull(KeepAwake.command("AIX", 1))
    }

    @Test
    fun `잠자기 방지 - 겹친 작업은 마지막 해제 때만 끝남`() {
        assumeTrue(System.getProperty("os.name").lowercase().contains("mac"))
        val a = KeepAwake.acquire()
        val b = KeepAwake.acquire()
        assertTrue(KeepAwake.active())
        a(); a()
        assertTrue(KeepAwake.active())
        b()
        assertFalse(KeepAwake.active())
    }
}
