package com.localagent.harness

import com.google.gson.JsonObject
import com.google.gson.JsonParser

/** 규칙 (docs/REFACTOR-PLAN.md 9-3): 서버 /api/rules 가 원본. 앞의 셋은 코드로 강제하고 guideline 만 프롬프트에 넣는다. 순수 로직 (VS Code rules.ts) */
data class Rule(
    val id: String, val scope: String, val type: String,
    val match: String = "", val glob: String = "", val command: String = "", val text: String = "", val why: String = "",
)

object Rules {
    val TYPES = listOf("forbid_command", "protect_path", "require_check", "guideline")

    /** 하네스 기본 규칙 (사용자 규칙이 아니라 기본 동작) */
    val BUILTIN = listOf(Rule("builtin-git-clean", "builtin", "forbid_command", match = """\bgit\s+clean\b""", why = "추적하지 않는 파일(병행 작업 포함)을 되돌릴 수 없게 지움 — 2026-12-05 사고"))

    fun withBuiltins(rules: List<Rule>): List<Rule> = BUILTIN + rules.filter { r -> BUILTIN.none { it.id == r.id } }

    fun fromJson(o: JsonObject): Rule {
        fun s(k: String) = o.get(k)?.takeIf { !it.isJsonNull }?.asString ?: ""
        return Rule(s("id"), s("scope"), s("type"), s("match"), s("glob"), s("command"), s("text"), s("why"))
    }

    private fun whyPart(r: Rule) = if (r.why.isNotEmpty()) " (이유: ${r.why})" else ""

    /** RUN 명령이 금지 규칙에 걸리면 그 규칙 */
    fun forbiddenBy(command: String, rules: List<Rule>): Rule? = rules.firstOrNull { r ->
        r.type == "forbid_command" && r.match.isNotEmpty() && runCatching { Regex(r.match, RegexOption.IGNORE_CASE).containsMatchIn(command) }.getOrDefault(false)
    }

    fun forbidMessage(r: Rule, command: String) = Spec.msg("block.forbid", mapOf("id" to r.id, "command" to command, "why" to whyPart(r)))

    fun protectedBy(rel: String, rules: List<Rule>): Rule? = rules.firstOrNull { it.type == "protect_path" && it.glob.isNotEmpty() && Glob.matches(rel, it.glob) }

    fun requiredChecks(changed: List<String>, rules: List<Rule>): List<Rule> =
        rules.filter { r -> r.type == "require_check" && r.glob.isNotEmpty() && r.command.isNotEmpty() && changed.any { Glob.matches(it, r.glob) } }

    fun guidelines(rules: List<Rule>): List<Rule> = rules.filter { it.type == "guideline" && it.text.isNotEmpty() }

    /** 시스템 프롬프트 섹션. 규칙 순서대로 고정 → 같은 규칙이면 바이트 단위로 같아 프롬프트 캐시가 적중한다. */
    fun promptSection(rules: List<Rule>): String {
        val g = guidelines(rules)
        val enforced = rules.filter { it.type != "guideline" && it.scope != "builtin" }
        if (g.isEmpty() && enforced.isEmpty()) return ""
        val parts = mutableListOf<String>()
        if (g.isNotEmpty()) parts += g.joinToString("\n") { Spec.msg("rules.item", mapOf("id" to it.id, "text" to it.text)) }
        if (enforced.isNotEmpty()) parts += Spec.msg("rules.enforced", mapOf("list" to enforced.joinToString("\n") { r ->
            Spec.msg("rules.enforcedItem.${r.type}", mapOf("id" to r.id, "match" to r.match, "glob" to r.glob, "command" to r.command, "why" to if (r.why.isNotEmpty()) " — ${r.why}" else ""))
        }))
        return Spec.msg("rules.section", mapOf("list" to parts.joinToString("\n")))
    }

    /** 규칙 한 줄 요약 (승인 카드·목록) */
    fun summary(r: Rule): String = when (r.type) {
        "forbid_command" -> "금지 명령 /${r.match}/"
        "protect_path" -> "보호 파일 ${r.glob}"
        "require_check" -> "${r.glob} 바꾸면 `${r.command}`"
        "guideline" -> r.text
        else -> r.toString()
    }

    /** /rule 초안: 모델 출력(JSON) → 규칙 필드 (id·scope 는 비움). 검증은 서버가 다시 한다. */
    fun parseDraft(out: String): Rule? {
        val m = Regex("""\{[\s\S]*\}""").find(out.replace(Regex("""<think>[\s\S]*?</think>"""), "")) ?: return null
        return runCatching {
            val j = JsonParser.parseString(m.value).asJsonObject
            fun one(k: String) = (j.get(k)?.takeIf { !it.isJsonNull }?.asString ?: "").replace(Regex("""\s+"""), " ").trim()
            val r = Rule("", "", one("type"), one("match"), one("glob"), one("command"), one("text"), one("why"))
            when {
                r.type !in TYPES -> null
                r.type == "forbid_command" && (r.match.isEmpty() || runCatching { Regex(r.match) }.isFailure) -> null
                (r.type == "protect_path" || r.type == "require_check") && r.glob.isEmpty() -> null
                r.type == "require_check" && r.command.isEmpty() -> null
                r.type == "guideline" && r.text.isEmpty() -> null
                else -> r
            }
        }.getOrNull()
    }
}
