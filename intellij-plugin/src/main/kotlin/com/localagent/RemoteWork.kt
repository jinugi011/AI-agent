package com.localagent

import java.net.InetAddress
import java.nio.file.Path
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

object Workflow {
    fun request(text: String): Pair<String, Boolean> {
        val match = Regex("^(?:하네스|harness)(?:\\s+|$)([\\s\\S]*)", RegexOption.IGNORE_CASE).find(text.trim())
        return (match?.groupValues?.get(1) ?: text).trim() to (match != null)
    }

    fun generate(goal: String, project: String, harness: Boolean, cancelled: () -> Boolean, notice: (String) -> Unit): String {
        val run = Clients.post("/api/langchain/runs", mapOf("goal" to goal, "project" to project,
            "mode" to if (harness) "harness" else "implementation", "review" to true, "retrieval" to project.isNotBlank()))
        notice("서버에서 LangChain으로 요구사항을 구성합니다…")
        val deadline = System.currentTimeMillis() + 1800_000
        while (System.currentTimeMillis() < deadline) {
            if (cancelled()) error("중단됨 (서버의 명세 생성은 계속될 수 있습니다)")
            val job = Clients.get("/api/langchain/runs/${run.get("id").asString}")
            when (job.get("status").asString) {
                "error" -> error(job.get("error").asString)
                "done" -> {
                    job.getAsJsonObject("result").getAsJsonArray("warnings")?.forEach { notice(it.asString) }
                    return "사용자 요구사항:\n$goal\n\n아래 명세에 따라 현재 열린 프로젝트에서 구현하고 검증하세요.\n${job.getAsJsonObject("result").get("output").asString}"
                }
            }
            Thread.sleep(1500)
        }
        error("LangChain 응답 대기 시간이 초과되었습니다")
    }
    fun changePrompt(task: String, docsSection: String = ""): String =
        "[기존 코드 수정 모드] 아래 변경 명세와 영향 분석을 바탕으로 기존 코드를 최소 범위로 안전하게 수정하고 검증하세요.\n" +
            "- 수정 대상 파일과 영향 범위 파일은 반드시 READ/GREP 로 실제 코드를 확인한 뒤 EDIT 로 수정하세요.\n" +
            "- 기존 동작·API 형식·다른 화면이 깨지지 않도록 하고, 수정 후 빌드/테스트로 검증하세요.\n" +
            (if (docsSection.isNotBlank()) "\n$docsSection\n" else "") +
            "\n$task"

    fun buildUnifiedDiff(before: String?, after: String?, filePath: String, ctx: Int = 3, maxChars: Int = 55_000): String {
        val a = before?.replace("\r\n", "\n")?.split("\n")?.toMutableList() ?: mutableListOf()
        val b = after?.replace("\r\n", "\n")?.split("\n")?.toMutableList() ?: mutableListOf()
        if (a.isNotEmpty() && a.last().isEmpty()) a.removeAt(a.lastIndex)
        if (b.isNotEmpty() && b.last().isEmpty()) b.removeAt(b.lastIndex)
        val header = "--- ${if (before == null) "/dev/null" else "a/$filePath"}\n+++ ${if (after == null) "/dev/null" else "b/$filePath"}"
        if (before == null) return "$header\n@@ -0,0 +1,${b.size} @@\n${b.joinToString("\n") { "+$it" }}".take(maxChars)
        if (after == null) return "$header\n@@ -1,${a.size} +0,0 @@\n${a.joinToString("\n") { "-$it" }}".take(maxChars)
        var prefix = 0
        while (prefix < a.size && prefix < b.size && a[prefix] == b[prefix]) prefix++
        var suffix = 0
        while (suffix < a.size - prefix && suffix < b.size - prefix && a[a.size - 1 - suffix] == b[b.size - 1 - suffix]) suffix++
        if (prefix + suffix == a.size && a.size == b.size) return ""
        val midA = a.subList(prefix, a.size - suffix)
        val midB = b.subList(prefix, b.size - suffix)
        data class Op(val kind: Char, val line: String, val oa: Int, val ob: Int)
        val ops = mutableListOf<Op>()
        for (i in 0 until prefix) ops += Op(' ', a[i], i + 1, i + 1)
        if (midA.size.toLong() * midB.size.toLong() <= 250_000L) {
            val m = midA.size; val n = midB.size
            val dp = IntArray((m + 1) * (n + 1))
            for (i in m - 1 downTo 0) {
                for (j in n - 1 downTo 0) {
                    dp[i * (n + 1) + j] = if (midA[i] == midB[j]) dp[(i + 1) * (n + 1) + (j + 1)] + 1
                    else maxOf(dp[(i + 1) * (n + 1) + j], dp[i * (n + 1) + (j + 1)])
                }
            }
            var i = 0; var j = 0
            while (i < m && j < n) {
                when {
                    midA[i] == midB[j] -> { ops += Op(' ', midA[i], prefix + i + 1, prefix + j + 1); i++; j++ }
                    dp[(i + 1) * (n + 1) + j] >= dp[i * (n + 1) + (j + 1)] -> { ops += Op('-', midA[i], prefix + i + 1, prefix + j + 1); i++ }
                    else -> { ops += Op('+', midB[j], prefix + i + 1, prefix + j + 1); j++ }
                }
            }
            while (i < m) { ops += Op('-', midA[i], prefix + i + 1, prefix + j + 1); i++ }
            while (j < n) { ops += Op('+', midB[j], prefix + i + 1, prefix + j + 1); j++ }
        } else {
            midA.forEachIndexed { i, l -> ops += Op('-', l, prefix + i + 1, prefix + 1) }
            midB.forEachIndexed { j, l -> ops += Op('+', l, prefix + midA.size + 1, prefix + j + 1) }
        }
        for (i in 0 until suffix) {
            val ai = a.size - suffix + i; val bi = b.size - suffix + i
            ops += Op(' ', a[ai], ai + 1, bi + 1)
        }
        val changed = ops.mapIndexedNotNull { idx, op -> if (op.kind != ' ') idx else null }
        if (changed.isEmpty()) return ""
        val ranges = mutableListOf<IntArray>()
        for (idx in changed) {
            val s = maxOf(0, idx - ctx); val e = minOf(ops.lastIndex, idx + ctx)
            if (ranges.isNotEmpty() && s <= ranges.last()[1] + 1) ranges.last()[1] = maxOf(ranges.last()[1], e)
            else ranges += intArrayOf(s, e)
        }
        val hunks = mutableListOf(header)
        for (r in ranges) {
            val slice = ops.subList(r[0], r[1] + 1)
            val oldStart = slice.firstOrNull { it.kind != '+' }?.oa ?: slice[0].oa
            val newStart = slice.firstOrNull { it.kind != '-' }?.ob ?: slice[0].ob
            val oldCount = slice.count { it.kind != '+' }
            val newCount = slice.count { it.kind != '-' }
            hunks += "@@ -$oldStart,$oldCount +$newStart,$newCount @@"
            slice.forEach { hunks += "${it.kind}${it.line}" }
        }
        val full = hunks.joinToString("\n")
        return if (full.length > maxChars) full.take(maxChars) + "\n…(diff 생략)" else full
    }
}

class RemoteWorkInbox(
    private val root: Path,
    private val busy: () -> Boolean,
    private val approve: (String, () -> Boolean) -> Boolean,
    private val run: (String, String, List<String>) -> Map<String, Any>?,
    private val cancel: () -> Unit,
    private val notice: (String) -> Unit,
) : AutoCloseable {
    private val id = UUID.randomUUID().toString().replace("-", "")
    private val key = UUID.randomUUID().toString().replace("-", "") + UUID.randomUUID().toString().replace("-", "")
    private val receiving = AtomicBoolean(false)
    @Volatile private var claimFails = 0
    private data class Execution(val id: String, val lease: String,
        @Volatile var lastResponse: Long = System.currentTimeMillis(),
        @Volatile var stopping: Boolean = false,
        @Volatile var executing: Boolean = false,
        @Volatile var report: Triple<String, String, Map<String, Any>?>? = null)
    @Volatile private var active: Execution? = null
    @Volatile private var closed = false
    private val timer = Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "remote-work-heartbeat").apply { isDaemon = true } }

    init { timer.scheduleWithFixedDelay({ runCatching { tick() } }, 1, 10, TimeUnit.SECONDS) }

    private fun requestStop() {
        val current = active ?: return
        if (current.report != null || current.stopping) return
        current.stopping = true
        if (current.executing) cancel()
        notice("원격 작업을 중단합니다. 연결 복구 후에도 자동 재실행하지 않습니다.")
    }

    @Synchronized private fun maintainActive() {
        val current = active ?: return
        val path = "/api/remote/work/tasks/${current.id}"
        val credentials = mapOf("key" to key, "lease_token" to current.lease)
        try {
            val state = Clients.post("$path/heartbeat", credentials, 5)
            current.lastResponse = System.currentTimeMillis()
            val stop = state.get("should_stop").asBoolean
            if (stop) requestStop()
            current.report?.let { report ->
                val result = if (stop && state.get("status").asString !in setOf("completed", "failed", "rejected", "cancelled"))
                    Triple("cancelled", "이전 실행 루틴의 종료를 확인했습니다. 현재 파일 상태를 확인한 뒤 명시적으로 재개하세요.", null) else report
                val payload = mutableMapOf<String, Any>("key" to key, "lease_token" to current.lease, "status" to result.first, "detail" to result.second.take(2000))
                result.third?.let { payload["report"] = it }
                Clients.post(path, payload, 15)
                if (active === current) active = null
            }
        } catch (e: Exception) {
            val fenced = (e as? HttpError)?.status in setOf(403, 404, 409)
            if (fenced || System.currentTimeMillis() - current.lastResponse >= maxOf(30, Timeouts.current().remoteLease * 2 / 3) * 1000L) requestStop()
            if (current.report != null && fenced && active === current) {
                active = null
                notice("이전 실행의 결과 보고를 종료했습니다. 서버 작업 상태를 확인하세요.")
            }
        }
    }

    private fun tick() {
        if (closed) return
        if (!Clients.remote) { requestStop(); maintainActive(); return }
        runCatching { Clients.post("/api/remote/work/agents", mapOf("id" to id, "key" to key,
            "project" to RemoteIndex.projectName(root), "workspace" to root.toString(),
            "protocol_version" to 2,
            "capabilities" to listOf("install-approval", "project-create", "auto-error-fix"),
            "label" to "JetBrains · ${runCatching { InetAddress.getLocalHost().hostName }.getOrDefault("PC")}"), 5) }
        maintainActive()
        if (active != null || busy() || !receiving.compareAndSet(false, true)) return
        Thread({
            try {
                val item = Clients.post("/api/remote/work/agents/$id/claim", mapOf("key" to key), 15).get("task").also { claimFails = 0 }
                if (item == null || item.isJsonNull) return@Thread
                val task = item.asJsonObject
                val current = Execution(task.get("id").asString, task.get("lease_token").asString)
                active = current
                fun report(status: String, detail: String, execReport: Map<String, Any>? = null) {
                    current.report = Triple(status, detail.take(2000), execReport)
                }
                try {
                    if (closed || !approve(task.get("task").asString, { closed || current.stopping })) { report(if (current.stopping) "cancelled" else "rejected", "원격 IDE에서 작업 시작을 취소했습니다"); return@Thread }
                    if (closed || current.stopping || busy()) { report("cancelled", "작업을 시작하지 않았습니다"); return@Thread }
                    Clients.post("/api/remote/work/tasks/${current.id}", mapOf("key" to key, "lease_token" to current.lease, "status" to "running", "detail" to "선택한 원격 PC에서 에이전트 실행 중"), 5)
                    if (closed || current.stopping) { report("cancelled", "실행 시작 전 중단했습니다"); return@Thread }
                    val original = task.get("task").asString
                    val text = if (task.get("attempt").asInt > 0) "[명시적 재개] 먼저 현재 파일·git diff·.yang/harness 진행률을 읽고 이미 완료한 변경이나 외부 명령을 무조건 반복하지 마세요. 남은 작업부터 이어서 수행하세요.\n\n$original" else original
                    val mode = task.get("mode")?.takeIf { !it.isJsonNull }?.asString ?: "harness"
                    val docRefs = task.getAsJsonArray("doc_refs")?.mapNotNull { it.takeIf { !it.isJsonNull }?.asString } ?: emptyList()
                    current.executing = true
                    val execReport = run(text, mode, docRefs)
                    @Suppress("UNCHECKED_CAST")
                    val changedFiles = execReport?.get("changed_files") as? List<Map<String, Any>> ?: emptyList()
                    val added = changedFiles.sumOf { (it["added"] as? Number)?.toInt() ?: 0 }
                    val removed = changedFiles.sumOf { (it["removed"] as? Number)?.toInt() ?: 0 }
                    val steps = (execReport?.get("steps") as? Number)?.toInt() ?: 0
                    val dur = (execReport?.get("duration_sec") as? Number)?.toDouble() ?: 0.0
                    val summaryDetail = if (execReport != null) "완료 · 변경 파일 ${changedFiles.size}개 (+$added −$removed) · ${steps}단계 (${dur}s)"
                        else "에이전트 응답 종료. 테스트 통과 여부는 IDE 작업 로그에서 확인하세요."
                    report(if (current.stopping) "cancelled" else "completed", if (current.stopping) "중단 요청 후 에이전트 실행 루틴이 종료되었습니다" else summaryDetail, execReport)
                } catch (e: Exception) { report(if (current.stopping) "cancelled" else "failed", e.message ?: "실행 실패") }
                finally { current.executing = false; maintainActive() }
            } catch (e: Exception) { if (!closed && ++claimFails == 3) notice("웹 원격 작업 대기열에 연결하지 못하고 있습니다 (${e.message}). 채팅 작업에는 영향이 없으며 계속 재시도합니다.") }
            finally { receiving.set(false) }
        }, "remote-work-receive").apply { isDaemon = true }.start()
    }

    override fun close() { closed = true; requestStop(); timer.shutdownNow() }
}
