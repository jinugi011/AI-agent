package com.localagent.harness

import com.google.gson.JsonParser

/** 완료 단계 ④의 규칙 검토: 요청 + 바뀐 부분(diff) + guideline 목록만 보고 위반 여부를 한 번 묻는다. 순수 로직 (VS Code review.ts) */
object Review {
    data class FileChange(val path: String, val before: String?, val after: String)

    /** 파일별 전/후 → 짧은 diff (지운 줄 - · 더한 줄 +). 전체 maxChars 이하 */
    fun compactDiff(files: List<FileChange>, maxChars: Int = 5500): String {
        val out = mutableListOf<String>()
        var total = 0
        for (f in files) {
            if (total >= maxChars) break
            val a = (f.before ?: "").replace("\r\n", "\n").split("\n")
            val b = f.after.replace("\r\n", "\n").split("\n")
            val aSet = a.toSet()
            val bSet = b.toSet()
            val removed = a.filter { it.isNotBlank() && it !in bSet }.take(30).map { "- $it" }
            val added = b.filter { it.isNotBlank() && it !in aSet }.take(40).map { "+ $it" }
            if (removed.isEmpty() && added.isEmpty()) continue
            val chunk = "### ${f.path}${if (f.before == null) " (새 파일)" else ""}\n${(removed + added).joinToString("\n")}".take(1800)
            out += chunk
            total += chunk.length
        }
        return out.joinToString("\n\n")
    }

    fun messages(request: String, rules: List<Rule>, diff: String): Pair<String, String> {
        val list = Rules.guidelines(rules).joinToString("\n") { "- [${it.id}] ${it.text}" }
        return Spec.msg("review.system") to Spec.msg("review.user", mapOf("request" to request.take(1500), "rules" to list, "diff" to diff))
    }

    /** 모델 출력 → 위반 목록 (OK 또는 해석 불가면 빈 목록: 검토 실패로 작업을 막지 않는다) */
    fun parse(out: String): List<Violation> {
        val t = out.replace(Regex("""<think>[\s\S]*?</think>"""), "").trim()
        if (t.isEmpty() || Regex("""^OK\b""", RegexOption.IGNORE_CASE).containsMatchIn(t)) return emptyList()
        val m = Regex("""\[[\s\S]*\]""").find(t) ?: return emptyList()
        return runCatching {
            JsonParser.parseString(m.value).asJsonArray.mapNotNull { e ->
                val o = e.takeIf { it.isJsonObject }?.asJsonObject ?: return@mapNotNull null
                val id = o.get("id")?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }?.asString?.trim() ?: return@mapNotNull null
                Violation(id, (o.get("reason")?.takeIf { !it.isJsonNull }?.asString ?: "").replace(Regex("""\s+"""), " ").trim().take(300))
            }.take(5)
        }.getOrDefault(emptyList())
    }
}
