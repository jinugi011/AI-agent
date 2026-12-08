package com.localagent.harness

import com.localagent.ChatMessage
import com.localagent.Clients
import java.io.InputStream
import java.util.concurrent.atomic.AtomicReference

/** 규칙 추가 흐름 (/rule 명령 · RULE 도구 공통): 자연어 → 모델이 규칙 초안(JSON) → 사용자 승인 카드 → 서버 /api/rules 저장 (VS Code ruleflow.ts) */
object RuleFlow {
    data class Result(val saved: Rule?, val message: String)

    fun propose(text: String, scope: String, project: String, approve: (kind: String, title: String, detail: String) -> Boolean, cancelled: () -> Boolean): Result {
        val clean = text.replace(Regex("""\s+"""), " ").trim()
        if (clean.isEmpty()) return Result(null, "규칙 내용이 비어 있습니다. 예: /rule git push --force 는 쓰지 마")
        if (scope == "project" && project.isEmpty()) return Result(null, "프로젝트를 알 수 없어 이 프로젝트 규칙으로 저장할 수 없습니다. /rule global … 로 모든 프로젝트 규칙으로 저장하세요.")
        val (out, _) = Clients.stream(listOf(ChatMessage("system", Spec.msg("ruleDraft.system")), ChatMessage("user", clean)),
            300, 0.1, AtomicReference<InputStream?>(null), cancelled, think = false) { }
        val draft = Rules.parseDraft(out) ?: Rule("", "", "guideline", text = clean.take(300))
        val body = listOf("match" to draft.match, "glob" to draft.glob, "command" to draft.command, "text" to draft.text, "why" to draft.why)
            .filter { it.second.isNotEmpty() }.joinToString("\n") { "${it.first}: ${it.second}" }
        val scopeText = if (scope == "global") "모든 프로젝트" else "프로젝트 $project"
        val ok = approve("rule", Spec.msg("ruleDraft.title", mapOf("scope" to scopeText, "summary" to Rules.summary(draft))),
            Spec.msg("ruleDraft.detail", mapOf("type" to draft.type, "body" to body, "scopeText" to scopeText)))
        if (!ok) return Result(null, "[RULE] 사용자가 규칙 저장을 거부했습니다: $clean")
        val res = Clients.post("/api/rules", mapOf("scope" to if (scope == "global") "global" else "project:$project", "type" to draft.type,
            "match" to draft.match, "glob" to draft.glob, "command" to draft.command, "text" to draft.text, "why" to draft.why), 10)
        val saved = Rules.fromJson(res.getAsJsonObject("item"))
        val dup = res.get("created")?.takeIf { it.isJsonPrimitive }?.asBoolean == false
        return Result(saved, Spec.msg("rule.saved", mapOf("id" to saved.id, "summary" to Rules.summary(saved))) + if (dup) " (이미 있는 규칙)" else "")
    }
}
