package com.localagent

import com.google.gson.JsonObject

/** 모델 단계 진행 상황 한 줄 (대화창 '생각 중…' 대신) — 순수 로직 (VS Code progress.ts 와 같은 규칙). */
class Progress(val step: Int, val maxSteps: Int, val promptChars: Int, now: Long = System.currentTimeMillis()) {
    var phase = "wait"
    val startedAt = now
    var phaseAt = now
    var done: Int? = null
    var total: Int? = null
    var cached: Int? = null
    var thinkTokens = 0
    var thinkBudget = 0
    var tail = ""
    var answerTokens = 0
    var answerAt = 0L
    val raw = StringBuilder()

    fun applyStatus(ev: JsonObject, now: Long = System.currentTimeMillis()) {
        val p = ev.get("phase")?.asString
        val next = if (p in setOf("queue", "prompt", "think", "answer", "replan")) p!! else phase
        if (next != phase) phaseAt = now
        phase = next
        ev.get("total")?.let { total = it.asInt }
        ev.get("done")?.let { done = it.asInt }
        ev.get("cached")?.let { cached = it.asInt }
        ev.get("tokens")?.let { thinkTokens = it.asInt }
        ev.get("budget")?.let { thinkBudget = it.asInt }
        ev.get("tail")?.let { tail = it.asString }
        if (phase == "answer" && answerAt == 0L) answerAt = now
    }

    fun applyToken(tok: String, now: Long = System.currentTimeMillis()) {
        if (phase != "answer") { phase = "answer"; phaseAt = now }
        if (answerAt == 0L) answerAt = now
        answerTokens++
        raw.append(tok)
    }

    fun text(now: Long = System.currentTimeMillis()): String {
        val el = clock(now - startedAt)
        val inPhase = now - phaseAt
        val head = "단계 $step/$maxSteps"
        val estTok = (promptChars / 2.7).toInt()
        return when (phase) {
            "queue" -> "⏳ $head · 엔진이 다른 요청을 처리 중이라 차례를 기다리는 중 · $el"
            "prompt" -> {
                val t = total; val d = done
                if (t != null && t > 0 && d != null) {
                    val pct = minOf(99, Math.round(d * 100.0 / t).toInt())
                    val rate = if (d > 0) d.toDouble() / maxOf(1L, inPhase) else 0.0
                    val eta = if (rate > 0) " · 남은 예상 ${clock(((t - d) / rate).toLong())}" else ""
                    val reuse = cached?.takeIf { it > 0 }?.let { " · 앞부분 ${man(it)} 토큰 재사용" } ?: ""
                    "📖 $head · 프롬프트 읽는 중 ${man(d)}/${man(t)} 토큰 ($pct%)$eta$reuse · $el"
                } else "📖 $head · 프롬프트 읽는 중 (대화 ≈${man(estTok)} 토큰 · 이전 단계와 같은 앞부분은 재사용) · ${clock(inPhase)} 째 · 전체 $el"
            }
            "think" -> {
                val rate = if (thinkTokens > 1 && inPhase > 1500) " · ${"%.1f".format(thinkTokens / (inPhase / 1000.0))} tok/s" else ""
                val budget = if (thinkBudget > 0) "/${"%,d".format(thinkBudget)}" else ""
                val t = tail.replace(Regex("""\s+"""), " ").trim().takeLast(90)
                "💭 $head · 생각 중 ${"%,d".format(thinkTokens)}$budget 토큰$rate · $el" + if (t.isNotEmpty()) "\n   …$t" else ""
            }
            "replan" -> "💭 $head · 생각이 길어 정리하고 바로 실행하도록 다시 요청하는 중 · $el"
            "answer" -> {
                val secs = (now - (if (answerAt > 0) answerAt else now)) / 1000.0
                val rate = if (answerTokens > 2 && secs > 1) " · ${"%.1f".format(answerTokens / secs)} tok/s" else ""
                val block = openToolBlock(raw.toString())
                "✍️ $head · 답 쓰는 중 ${"%,d".format(answerTokens)} 토큰$rate${if (block.isNotEmpty()) " · $block" else ""} · $el"
            }
            else -> "⏳ $head · 모델에 요청 보내는 중 (대화 ≈${man(estTok)} 토큰) · $el"
        }
    }

    /** 작업 로그에 남길 상태 변화 */
    fun phaseLog(prev: String, now: Long = System.currentTimeMillis()): String {
        if (prev == phase) return ""
        val t = clock(now - startedAt)
        return when (phase) {
            "prompt" -> "  · 프롬프트 읽기 시작 ($t)" + (total?.let { " · 새로 읽을 ${man(it)} 토큰" + (cached?.takeIf { c -> c > 0 }?.let { c -> " · 재사용 ${man(c)}" } ?: "") } ?: "")
            "think" -> "  · 생각 시작 ($t)"
            "answer" -> "  · 답 쓰기 시작 ($t)" + if (thinkTokens > 0) " · 생각 ${"%,d".format(thinkTokens)} 토큰" else ""
            "replan" -> "  · 생각 예산 초과 → 정리 후 실행 ($t)"
            "queue" -> "  · 엔진 대기열 ($t)"
            else -> ""
        }
    }

    companion object {
        fun clock(ms: Long): String {
            val t = maxOf(0L, Math.round(ms / 1000.0))
            return if (t >= 3600) "${t / 3600}:${"%02d".format((t / 60) % 60)}:${"%02d".format(t % 60)}" else "${t / 60}:${"%02d".format(t % 60)}"
        }

        private fun man(n: Int) = if (n >= 10_000) "${"%.1f".format(n / 10_000.0)}만" else "%,d".format(n)

        fun openToolBlock(raw: String): String {
            val last = Regex("""<<<(FILE|EDIT|RUN|READ|GREP|LIST|FIND|TEST|PLAY|CHECK|IMAGE|WEB|FETCH)\b[ \t]*([^\n>]*)""").findAll(raw).lastOrNull() ?: return ""
            val after = raw.substring(last.range.first)
            val kind = last.groupValues[1]
            if ((kind == "FILE" || kind == "EDIT") && Regex("""(?m)^$kind>>>""").containsMatchIn(after)) return ""
            if (kind != "FILE" && kind != "EDIT" && Regex("""^<<<[^\n]*>>>""").containsMatchIn(after)) return ""
            val target = last.groupValues[2].trim().take(60)
            val lines = maxOf(0, after.count { it == '\n' } - 1)
            return when (kind) {
                "FILE" -> "FILE $target 작성 중 (${lines}줄)"
                "EDIT" -> "EDIT $target 수정 내용 작성 중 (${lines}줄)"
                else -> "$kind $target 준비 중"
            }
        }
    }
}
