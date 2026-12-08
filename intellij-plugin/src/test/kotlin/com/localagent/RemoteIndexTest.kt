package com.localagent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class RemoteIndexTest {
    @Test
    fun formatsIndexProgressStates() {
        assertTrue(RemoteIndex.formatProgress(RemoteIndex.IndexStatus("indexing", "tokenize", 120, 500)).contains("120/500"))
        assertTrue(RemoteIndex.formatProgress(RemoteIndex.IndexStatus("ready", files = 42)).contains("42개 파일"))
        assertTrue(RemoteIndex.formatProgress(RemoteIndex.IndexStatus("error", error = "boom")).contains("boom"))
    }

    @Test
    fun waitUntilReadyPollsUntilReady() {
        val step = AtomicInteger(0)
        val seen = mutableListOf<Pair<String, Boolean>>()
        val res = RemoteIndex.waitUntilReady(
            "demo",
            onProgress = { t, a -> seen += t to a },
            isSkipped = { false },
            isCancelled = { false },
            pollMs = 10L,
            fetchStatus = {
                when (step.getAndIncrement()) {
                    0 -> RemoteIndex.IndexStatus("indexing", "tokenize", 10, 20)
                    else -> RemoteIndex.IndexStatus("ready", files = 20)
                }
            },
        )
        assertEquals("ready", res)
        assertTrue(seen.first().second)
        assertFalse(seen.last().second)
        assertTrue(seen.last().first.contains("20개 파일"))
    }

    @Test
    fun waitUntilReadyRespectsSkipButton() {
        val skipped = AtomicBoolean(false)
        val seen = mutableListOf<Pair<String, Boolean>>()
        val res = RemoteIndex.waitUntilReady(
            "demo",
            onProgress = { t, a ->
                seen += t to a
                if (a) skipped.set(true)
            },
            isSkipped = { skipped.get() },
            isCancelled = { false },
            pollMs = 50L,
            fetchStatus = { RemoteIndex.IndexStatus("indexing", "tokenize", 1, 100) },
        )
        assertEquals("skipped", res)
        assertFalse(seen.last().second)
        assertTrue(seen.last().first.contains("색인 없이 시작"))
    }
}
