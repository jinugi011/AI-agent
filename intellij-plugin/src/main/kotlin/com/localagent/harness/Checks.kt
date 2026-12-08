package com.localagent.harness

/** 검증 단계(③)의 프로젝트 검사: 바꾼 파일 → (프로필, 폴더) 계획 · 출력 → 오류 목록. 순수 로직 (harness/spec/README.md · VS Code checks.ts) */
data class CheckPlan(val profile: String, val label: String, val dir: String, val files: MutableList<String>, val command: List<String>, val timeoutSec: Int, val parser: String) {
    val id: String get() = "$profile:$dir"
}

data class Problem(val file: String, val line: Int, val message: String)

object Checks {
    private fun dirOf(p: String) = if (p.contains('/')) p.substringBeforeLast('/') else ""
    private fun join(a: String, b: String) = if (a.isEmpty()) b else "$a/$b"

    /** 파일의 폴더에서 루트까지 (가까운 순) */
    private fun ancestors(file: String): List<String> {
        val out = mutableListOf<String>()
        var d = dirOf(file)
        while (true) {
            out += d
            if (d.isEmpty()) break
            d = dirOf(d)
        }
        return out
    }

    fun plan(changed: List<String>, exists: (String) -> Boolean, profiles: List<Spec.Profile> = Spec.profiles): List<CheckPlan> {
        val out = LinkedHashMap<String, CheckPlan>()
        for (raw in changed) {
            val file = raw.replace('\\', '/').removePrefix("./")
            val ext = file.substringAfterLast('.', "").lowercase()
            val cands = profiles.filter { p -> ext in p.exts && !(p.exclude.isNotEmpty() && Regex(p.exclude, RegexOption.IGNORE_CASE).containsMatchIn(file)) }
            if (cands.isEmpty()) continue
            val dirs = ancestors(file)
            var pick: Pair<Spec.Profile, String>? = null
            // 1) 래퍼(markers): 가장 바깥
            for (d in dirs.reversed()) {
                val p = cands.firstOrNull { c -> c.markers.any { exists(join(d, it)) } }
                if (p != null) { pick = p to d; break }
            }
            // 2) 가장 가까운 표시 파일
            if (pick == null) for (d in dirs) {
                val p = cands.firstOrNull { c -> c.nearest.any { exists(join(d, it)) } }
                if (p != null) { pick = p to d; break }
            }
            // 3) 루트 대체
            if (pick == null) cands.firstOrNull { it.rootFallback }?.let { pick = it to "" }
            val (p, d) = pick ?: continue
            val dir = d.ifEmpty { "." }
            val plan = out.getOrPut("${p.id}:$dir") { CheckPlan(p.id, "${p.label} ($dir)", dir, mutableListOf(), p.command, p.timeoutSec, p.parser) }
            if (file !in plan.files) plan.files += file
        }
        return out.values.toList()
    }

    fun parse(parser: String, output: String, dir: String, rootAbs: String): List<Problem> {
        val rules = Spec.parsers[parser] ?: emptyList()
        val root = rootAbs.replace('\\', '/').trimEnd('/')
        fun norm(p: String): String {
            var f = p.trim().removePrefix("file://").replace('\\', '/')
            if (root.isNotEmpty() && f.lowercase().startsWith(root.lowercase() + "/")) f = f.substring(root.length + 1)
            else if (!Regex("""^([a-zA-Z]:)?/""").containsMatchIn(f) && dir.isNotEmpty() && dir != ".") f = "$dir/${f.removePrefix("./")}"
            return f.removePrefix("./")
        }
        val text = output.replace("\r\n", "\n")
        val lines = text.split("\n")
        val seen = HashSet<String>()
        val out = mutableListOf<Problem>()
        fun push(file: String, line: Int, message: String) {
            val f = norm(file)
            val m = message.trim()
            if (seen.add("$f:$line:${m.take(60)}")) out += Problem(f, line, m)
        }
        for (r in rules) {
            if (r.multiline) {
                Regex(r.re, RegexOption.MULTILINE).findAll(text).forEach { push(it.groupValues[r.file], it.groupValues[r.line].toInt(), it.groupValues[r.msg]) }
                continue
            }
            val re = Regex(r.re)
            val extra = r.extra?.let { Regex(it, RegexOption.IGNORE_CASE) }
            lines.forEachIndexed { i, l ->
                val m = re.find(l) ?: return@forEachIndexed
                val more = if (extra != null) lines.subList(minOf(lines.size, i + 1), minOf(lines.size, i + 5)).filter { extra.containsMatchIn(it) }.joinToString(" · ") { it.trim() } else ""
                push(m.groupValues[r.file], m.groupValues[r.line].toInt(), m.groupValues[r.msg] + if (more.isNotEmpty()) " ($more)" else "")
            }
        }
        return out
    }

    /** 새 오류: 기준선에 없던 것 (키 = 파일 + 메시지, 같은 키가 늘어난 만큼) */
    fun newProblems(before: List<Problem>, after: List<Problem>): List<Problem> {
        val count = HashMap<String, Int>()
        fun key(p: Problem) = "${p.file.lowercase()}\u0000${p.message}"
        for (p in before) count.merge(key(p), 1, Int::plus)
        val out = mutableListOf<Problem>()
        for (p in after) {
            val n = count[key(p)] ?: 0
            if (n > 0) count[key(p)] = n - 1 else out += p
        }
        return out
    }

    /** 실패 출력 꼬리 (오류 위치를 못 찾은 실패: 의존성·환경 문제 등) */
    fun failureTail(output: String, n: Int = 8): String = output.lines().map { it.trimEnd() }
        .filter { it.isNotBlank() && !Regex("""^\s*(at |> Task|BUILD FAILED in|Run with --|Get more help|\* Try|\* Get)""").containsMatchIn(it) }
        .takeLast(n).joinToString("\n")
}
