package com.localagent.harness

/**
 * 하네스 파이프라인 (docs/REFACTOR-PLAN.md 9-4) — 요청 하나의 상태와 결정. 순수 로직 (VS Code pipeline.ts 와 같은 규칙).
 *   ① 찾기   Locate 의 결정으로 요청 범위(allow)를 정한다
 *   ② 수정   before(): READ 전 수정 금지 · 금지 명령 · 보호 파일 · 범위 밖 파일 · 같은 조회/수정 반복 → 실행/차단/승인 요청
 *   ③ 검증   검사 결과를 기준선과 비교한 '새 오류' · 사용처 미확인 · 저장 확인 실패
 *   ④ 완료   finish(): 남은 실패를 [검사 결과] 한 블록으로 (이전 블록 교체) 최대 maxRounds 번 → 그래도 남으면 보고하고 끝
 */
const val FEEDBACK_PREFIX = "[검사 결과"

/** paths: 대상 파일 (작업 폴더 기준, MOVE 는 [원래, 새 위치]) · key: 같은 호출인지 비교하는 키 */
data class Step(val kind: String, val paths: List<String> = emptyList(), val command: String? = null, val key: String)

sealed class Decision {
    object Run : Decision()
    data class Block(val message: String, val ruleId: String? = null) : Decision()
    data class Ask(val kind: String, val file: String, val title: String, val detail: String, val deniedMessage: String, val ruleId: String? = null) : Decision()
}

sealed class Finish {
    data class Feedback(val text: String) : Finish()
    object Review : Finish()
    data class Done(val remaining: List<String>) : Finish()
}

data class Violation(val id: String, val reason: String)

object Pipeline {
    /** 요청·현재 파일에 이 파일 이름·경로·화면 ID 가 나오는지 (사용자가 직접 가리킨 파일) */
    fun mentionedIn(rel: String, request: String, currentFile: String = ""): Boolean {
        val p = Glob.norm(rel).lowercase()
        val req = request.lowercase()
        val cur = Glob.norm(currentFile).lowercase()
        if (cur.isNotEmpty() && (cur == p || cur.endsWith("/$p") || p.endsWith("/$cur"))) return true
        val file = p.substringAfterLast('/')
        val base = file.replace(Regex("""\.[^.]+$"""), "")
        if (base.length >= 3 && req.contains(base)) return true
        if (req.contains(p)) return true
        return Regex("""\b[A-Za-z]{2,5}\d{3,5}\b""").findAll(request).any { file.contains(it.value.lowercase()) }
    }
}

class HarnessTurn(request: String, private val changeRequest: Boolean, val rules: List<Rule>, private val currentFile: String = "", val maxRounds: Int = 3) {
    private var request = request
    private var round = 0
    private val allowed = LinkedHashSet<String>()
    private val links = HashMap<String, List<String>>()
    private val protectOk = HashSet<String>()
    private val read = HashSet<String>()
    private val visited = LinkedHashSet<String>()
    private val created = HashSet<String>()
    private val edited = LinkedHashSet<String>()
    private val queries = HashSet<String>()
    private val edits = HashSet<String>()
    private val impact = LinkedHashMap<String, LinkedHashSet<String>>()
    private val writes = LinkedHashMap<String, String>()
    private class CheckState(var label: String, var baseline: List<Problem>? = null, var result: List<Problem>? = null, var output: String = "", var skipped: String? = null)
    private val checks = LinkedHashMap<String, CheckState>()
    private var noChangeSent = false
    private var reviewed = false
    private var violations = listOf<Triple<String, String, String>>()

    /** 마지막 검증 이후 파일이 바뀌었는지 (true 면 끝내기 전에 검사를 다시 돌린다) */
    var dirty = false
        private set

    companion object {
        private val QUERY = setOf("read", "list", "grep", "find", "outline", "symbol", "refs", "search", "web", "fetch", "mcp")
        private val FILE_CHANGE = setOf("edit", "write", "delete", "move")
    }

    // ---- ① 범위 ----
    fun allow(files: List<String>) { files.forEach { allowed += Glob.norm(it) } }
    fun link(file: String, files: List<String>) { links[Glob.norm(file)] = files.map(Glob::norm) }
    fun addRequest(text: String) { request = "$request\n$text" }

    fun inScope(rel: String): Boolean {
        val p = Glob.norm(rel)
        if (p in allowed || p in edited || impact.containsKey(p)) return true
        if (Pipeline.mentionedIn(p, request, currentFile)) return true
        val roots = allowed + edited + visited.filter { Pipeline.mentionedIn(it, request, currentFile) }
        return roots.any { links[it]?.contains(p) == true }
    }

    /** 새 파일: 범위 안 파일과 같은 폴더(또는 그 하위·상위)면 범위 안 */
    private fun nearScope(rel: String): Boolean {
        val dir = if (rel.contains('/')) rel.substringBeforeLast('/') else ""
        val inside = (allowed + edited + visited).filter { inScope(it) }
        return inside.any { f ->
            val d = if (f.contains('/')) f.substringBeforeLast('/') else ""
            d == dir || dir.startsWith("$d/") || d.startsWith("$dir/") || (d.isEmpty() && dir.isEmpty())
        }
    }

    // ---- ② 수정 ----
    /** 도구를 실행하기 전에. exists: 그 파일이 지금 디스크에 있는지 */
    fun before(step: Step, exists: (String) -> Boolean): Decision {
        if (step.kind == "run" && step.command != null) {
            Rules.forbiddenBy(step.command, rules)?.let { return Decision.Block(Rules.forbidMessage(it, step.command), it.id) }
        }
        if (step.kind in QUERY) {
            return if (step.key in queries) Decision.Block(Spec.msg("block.repeatQuery", mapOf("call" to step.key))) else Decision.Run
        }
        if (step.kind !in FILE_CHANGE) return Decision.Run
        if (step.key in edits) return Decision.Block(Spec.msg("block.repeatEdit", mapOf("call" to step.key)))
        for (raw in step.paths) {
            val p = Glob.norm(raw)
            val there = exists(p)
            if ((step.kind == "edit" || (step.kind == "write" && there)) && p !in read && p !in created) {
                return Decision.Block(Spec.msg("block.readFirst", mapOf("file" to p)))
            }
            val prot = Rules.protectedBy(p, rules)
            if (prot != null && p !in protectOk) {
                val why = if (prot.why.isNotEmpty()) " (${prot.why})" else ""
                return Decision.Ask("protect", p, Spec.msg("ask.protect.title", mapOf("file" to p)),
                    Spec.msg("ask.protect.detail", mapOf("id" to prot.id, "glob" to prot.glob, "why" to why)),
                    Spec.msg("denied.protect", mapOf("id" to prot.id, "file" to p)), prot.id)
            }
            if (changeRequest && !inScope(p) && (there || !nearScope(p))) {
                return Decision.Ask("scope", p, Spec.msg("ask.scope.title", mapOf("file" to p)),
                    Spec.msg("ask.scope.detail", mapOf("file" to p, "reason" to "")), Spec.msg("denied.scope", mapOf("file" to p)))
            }
        }
        return Decision.Run
    }

    /** 사용자가 승인한 ask */
    fun approved(d: Decision) {
        if (d !is Decision.Ask) return
        if (d.kind == "protect") protectOk += d.file else allowed += d.file
    }

    /** 도구를 실행한 뒤. ok: 성공했는지 · existed: 실행 전에 파일이 있었는지 (paths 순서대로) */
    fun after(step: Step, ok: Boolean, existed: List<Boolean> = emptyList()) {
        if (!ok) return
        if (step.kind in QUERY) {
            queries += step.key
            if (step.kind == "read") for (p in step.paths.map(Glob::norm)) {
                read += p
                visited += p
                if (impact.containsKey(p)) allowed += p // 확인한 사용처는 함께 고쳐도 범위 안
                impact.remove(p)
            }
            return
        }
        if (step.kind !in FILE_CHANGE) return
        edits += step.key
        queries.clear() // 파일이 바뀌면 같은 조회도 결과가 달라질 수 있다
        dirty = true
        step.paths.map(Glob::norm).forEachIndexed { i, p ->
            edited += p
            visited += p
            impact.remove(p)
            if (step.kind == "write") { read += p; if (existed.getOrNull(i) != true) created += p }
            if (step.kind == "edit") read += p
        }
    }

    /** 대화를 압축해 예전 조회 결과가 사라졌으면 같은 조회를 다시 허용 */
    fun forgetQueries() = queries.clear()

    /** 저장 확인: 보낸 내용과 디스크 내용 (null = 파일 없음) */
    fun noteWrite(rel: String, intended: String, disk: String?) {
        val p = Glob.norm(rel)
        fun norm(s: String) = s.replace("\r\n", "\n").trimEnd()
        when {
            disk == null -> writes[p] = Spec.msg("write.missing")
            disk.isBlank() && intended.isNotBlank() -> writes[p] = Spec.msg("write.empty")
            norm(disk) != norm(intended) -> writes[p] = Spec.msg("write.mismatch")
            else -> writes.remove(p)
        }
    }

    // ---- ③ 검증 ----
    /** 수정으로 바뀐 공개 정의를 쓰는 다른 파일 (확인 전까지 실패) */
    fun addImpact(changedFile: String, usagesByFile: Map<String, List<String>>) {
        val self = Glob.norm(changedFile)
        for ((f, names) in usagesByFile) {
            val p = Glob.norm(f)
            if (p == self || p in visited) continue
            impact.getOrPut(p) { LinkedHashSet() } += names
        }
    }

    fun pendingImpact(): List<String> = impact.keys.toList()
    fun hasBaseline(id: String) = checks[id]?.baseline != null

    fun setBaseline(id: String, label: String, problems: List<Problem>) {
        val s = checks.getOrPut(id) { CheckState(label) }
        if (s.baseline == null) s.baseline = problems
    }

    fun setResult(id: String, label: String, problems: List<Problem>, output: String = "") {
        val s = checks.getOrPut(id) { CheckState(label) }
        s.label = label; s.result = problems; s.output = output; s.skipped = null
    }

    fun setSkipped(id: String, label: String, reason: String) {
        checks.getOrPut(id) { CheckState(label) }.skipped = reason
    }

    fun verified() { dirty = false }

    data class Fresh(val id: String, val label: String, val problems: List<Problem>, val output: String)

    /** 검사별 새 오류 */
    fun newProblems(): List<Fresh> = checks.mapNotNull { (id, s) ->
        val r = s.result ?: return@mapNotNull null
        if (s.skipped != null) return@mapNotNull null
        val fresh = Checks.newProblems(s.baseline ?: emptyList(), r)
        if (fresh.isEmpty()) null else Fresh(id, s.label, fresh, s.output)
    }

    // ---- ④ 완료 ----
    fun setReview(v: List<Violation>) {
        reviewed = true
        val byId = Rules.guidelines(rules).associate { it.id to it.text }
        violations = v.filter { byId.containsKey(it.id) }.map { Triple(it.id, byId[it.id]!!, it.reason) }
    }

    /** 계속 남는 실패 (고칠 때까지 매 라운드 다시 나옴) */
    private fun persistent(): List<String> {
        val items = mutableListOf<String>()
        for (c in newProblems()) {
            val located = c.problems.filter { it.file.isNotEmpty() }
            for (p in located.take(12)) items += Spec.msg("feedback.problem", mapOf("check" to c.label, "file" to p.file, "line" to p.line, "message" to p.message))
            if (located.size > 12) items += Spec.msg("feedback.problemMore", mapOf("n" to located.size - 12))
            val unlocated = c.problems.filter { it.file.isEmpty() }
            if (unlocated.isNotEmpty()) items += Spec.msg("feedback.check", mapOf("label" to c.label, "output" to c.output.ifEmpty { unlocated.joinToString("\n") { it.message } }.take(2000)))
        }
        for ((f, names) in impact) items += Spec.msg("feedback.impact", mapOf("file" to f, "names" to names.joinToString(", ")))
        for ((f, problem) in writes) items += Spec.msg("feedback.write", mapOf("file" to f, "problem" to problem))
        return items
    }

    /** 모델이 도구 호출 없이 끝내려 할 때. 검사는 호출하는 쪽이 dirty 이면 먼저 다시 돌려 둔다. */
    fun finish(): Finish {
        val items = persistent().toMutableList()
        if (changeRequest && edited.isEmpty() && !noChangeSent) {
            noChangeSent = true
            items += Spec.msg("feedback.noChange", mapOf("request" to request.lines().first().take(300)))
        }
        for ((id, text, reason) in violations) items += Spec.msg("feedback.review", mapOf("id" to id, "text" to text, "reason" to reason))
        violations = emptyList()
        if (items.isEmpty()) {
            if (!reviewed && edited.isNotEmpty() && Rules.guidelines(rules).isNotEmpty()) return Finish.Review
            return Finish.Done(emptyList())
        }
        if (round >= maxRounds) return Finish.Done(persistent())
        round++
        return Finish.Feedback("${Spec.msg("feedback.header", mapOf("round" to round, "max" to maxRounds))}\n${items.joinToString("\n")}")
    }

    data class Report(val clean: Boolean, val text: String)

    /** 끝날 때 사용자에게 보여 줄 요약 */
    fun report(remaining: List<String>): Report {
        val ran = checks.values.filter { it.result != null && it.skipped == null }.map { it.label }
        val skipped = checks.values.filter { it.skipped != null }.map { "${it.label}: ${it.skipped}" }
        val lines = mutableListOf<String>()
        if (remaining.isNotEmpty()) lines += Spec.msg("final.remaining", mapOf("n" to remaining.size, "list" to remaining.joinToString("\n")))
        else if (ran.isNotEmpty()) lines += Spec.msg("final.clean", mapOf("checks" to ran.joinToString(", ")))
        if (skipped.isNotEmpty()) lines += skipped.joinToString("\n") { "(건너뜀) $it" }
        if (edited.isNotEmpty()) lines += Spec.msg("final.changed", mapOf("n" to edited.size, "files" to edited.take(20).joinToString(", ")))
        return Report(remaining.isEmpty(), lines.joinToString("\n"))
    }

    val editedFiles: List<String> get() = edited.toList()
    val roundsUsed: Int get() = round
}
