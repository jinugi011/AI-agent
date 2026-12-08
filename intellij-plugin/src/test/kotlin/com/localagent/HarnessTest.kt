package com.localagent

import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.localagent.harness.Checks
import com.localagent.harness.Decision
import com.localagent.harness.Finish
import com.localagent.harness.Glob
import com.localagent.harness.HarnessTurn
import com.localagent.harness.Locate
import com.localagent.harness.Problem
import com.localagent.harness.Review
import com.localagent.harness.Rule
import com.localagent.harness.Rules
import com.localagent.harness.Spec
import com.localagent.harness.Step
import com.localagent.harness.Violation
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.nio.file.Files
import java.nio.file.Path

/** 하네스 공유 명세 테스트: harness/spec/fixtures (VS Code harness.test.ts 와 같은 입력) + eval/harness_cases (9-8 합격 케이스) */
class HarnessTest {
    private val repo: Path = generateSequence(Path.of("").toAbsolutePath()) { it.parent }.first { Files.isDirectory(it.resolve("harness/spec/fixtures")) }
    private fun fixture(name: String): JsonArray = JsonParser.parseString(Files.readString(repo.resolve("harness/spec/fixtures/$name"))).asJsonArray
    private fun strs(e: JsonElement?): List<String> = e?.takeIf { it.isJsonArray }?.asJsonArray?.map { it.asString } ?: emptyList()
    private fun problems(e: JsonElement?): List<Problem> = e?.takeIf { it.isJsonArray }?.asJsonArray?.map {
        val o = it.asJsonObject; Problem(o.get("file").asString, o.get("line").asInt, o.get("message").asString)
    } ?: emptyList()
    private fun rules(e: JsonElement?): List<Rule> = e?.takeIf { it.isJsonArray }?.asJsonArray?.map { Rules.fromJson(it.asJsonObject) } ?: emptyList()
    private fun step(o: JsonObject) = Step(o.get("kind").asString, strs(o.get("paths")), o.get("command")?.takeIf { !it.isJsonNull }?.asString, o.get("key").asString)

    @Test
    fun globFixture() {
        for (c in fixture("glob.json").map { it.asJsonObject })
            assertEquals("${c.get("path").asString} ~ ${c.get("glob").asString}", c.get("match").asBoolean, Glob.matches(c.get("path").asString, c.get("glob").asString))
    }

    @Test
    fun checksPlanFixture() {
        for (c in fixture("checks.json").map { it.asJsonObject }) {
            val files = strs(c.get("files")).toSet()
            val got = Checks.plan(strs(c.get("changed")), { it in files }).map { Triple(it.profile, it.dir, it.files.toList()) }
            val want = c.getAsJsonArray("expect").map { val o = it.asJsonObject; Triple(o.get("profile").asString, o.get("dir").asString, strs(o.get("files"))) }
            assertEquals(c.get("name").asString, want, got)
        }
    }

    @Test
    fun parseFixture() {
        for (c in fixture("parse.json").map { it.asJsonObject })
            assertEquals(c.get("name").asString, problems(c.get("expect")),
                Checks.parse(c.get("parser").asString, c.get("output").asString, c.get("dir").asString, c.get("root").asString))
    }

    @Test
    fun forbidFixture() {
        for (c in fixture("rules.json").map { it.asJsonObject }) {
            val want = c.get("blockedBy")?.takeIf { !it.isJsonNull }?.asString
            assertEquals(c.get("name").asString, want, Rules.forbiddenBy(c.get("command").asString, Rules.withBuiltins(rules(c.get("rules"))))?.id)
        }
    }

    @Test
    fun newProblemsIgnoreLineNumbers() {
        val before = listOf(Problem("a.ts", 10, "x"), Problem("b.ts", 1, "y"))
        assertEquals(emptyList<Problem>(), Checks.newProblems(before, listOf(Problem("a.ts", 12, "x"), Problem("b.ts", 1, "y"))))
        assertEquals(listOf(Problem("a.ts", 30, "x"), Problem("c.ts", 2, "z")),
            Checks.newProblems(before, listOf(Problem("a.ts", 12, "x"), Problem("a.ts", 30, "x"), Problem("c.ts", 2, "z"))))
    }

    @Test
    fun rulesProtectRequireAndPrompt() {
        val rs = listOf(
            Rule("r00000001", "global", "guideline", text = "주석은 한국어로"),
            Rule("r00000002", "project:x", "protect_path", glob = "db/migration/**", why = "배포된 마이그레이션"),
            Rule("r00000003", "project:x", "require_check", glob = "**/*.dart", command = "flutter analyze"),
        )
        assertEquals("r00000002", Rules.protectedBy("db/migration/V1.sql", rs)?.id)
        assertNull(Rules.protectedBy("src/a.ts", rs))
        assertEquals(listOf("r00000003"), Rules.requiredChecks(listOf("lib/a.dart"), rs).map { it.id })
        val a = Rules.promptSection(Rules.withBuiltins(rs))
        assertEquals(a, Rules.promptSection(Rules.withBuiltins(rs)))
        assertTrue(a, a.contains("주석은 한국어로") && a.contains("db/migration/**") && !a.contains("builtin-git-clean"))
        assertEquals("", Rules.promptSection(Rules.withBuiltins(emptyList())))
    }

    @Test
    fun ruleDraftRejectsBadInput() {
        val d = Rules.parseDraft("<think>…</think>{\"type\":\"forbid_command\",\"match\":\"git\\\\s+push\\\\s+--force\",\"why\":\"공유 브랜치\"}")
        assertEquals("forbid_command", d?.type)
        assertEquals("git\\s+push\\s+--force", d?.match)
        assertEquals("공유 브랜치", d?.why)
        assertNull(Rules.parseDraft("{\"type\":\"forbid_command\",\"match\":\"(\"}"))
        assertNull(Rules.parseDraft("{\"type\":\"require_check\",\"glob\":\"**/*.ts\"}"))
        assertNull(Rules.parseDraft("규칙이 아닙니다"))
    }

    @Test
    fun reviewParseAndDiff() {
        assertEquals(emptyList<Violation>(), Review.parse("OK"))
        assertEquals(listOf(Violation("r1", "태블릿 없음")), Review.parse("<think>음</think>[{\"id\":\"r1\",\"reason\":\"태블릿 없음\"}]"))
        assertEquals(emptyList<Violation>(), Review.parse("모르겠음"))
        val d = Review.compactDiff(listOf(Review.FileChange("a.ts", "a\nb\n", "a\nc\n"), Review.FileChange("n.ts", null, "x")))
        assertTrue(d, d.contains("### a.ts\n- b\n+ c") && d.contains("### n.ts (새 파일)\n+ x"))
    }

    @Test
    fun finishGivesThreeRoundsThenReports() {
        val t = HarnessTurn("a.ts 고쳐줘", true, emptyList())
        t.after(Step("edit", listOf("a.ts"), null, "e"), true, listOf(true))
        t.setBaseline("tsc:.", "tsc", emptyList())
        t.setResult("tsc:.", "tsc", listOf(Problem("a.ts", 3, "TS2304: x")))
        for (i in 1..3) {
            val f = t.finish()
            assertTrue(f is Finish.Feedback)
            assertTrue((f as Finish.Feedback).text.startsWith(Spec.msg("feedback.header", mapOf("round" to i, "max" to 3)).substringBefore(']')))
        }
        val last = t.finish()
        assertTrue(last is Finish.Done)
        assertEquals(1, (last as Finish.Done).remaining.size)
        val rep = t.report(last.remaining)
        assertTrue(rep.text, !rep.clean && rep.text.contains("a.ts:3"))
    }

    @Test
    fun baselineErrorsAreNotFailures() {
        val t = HarnessTurn("a.ts 고쳐줘", true, emptyList())
        t.after(Step("edit", listOf("a.ts"), null, "e"), true, listOf(true))
        t.setBaseline("ide", "IDE 진단", listOf(Problem("b.ts", 1, "old")))
        t.setResult("ide", "IDE 진단", listOf(Problem("b.ts", 9, "old")))
        t.setSkipped("gradle:.", "gradle", "실행 도구 없음")
        val f = t.finish()
        assertTrue(f is Finish.Done && f.remaining.isEmpty())
        val rep = t.report(emptyList())
        assertTrue(rep.text, rep.clean && rep.text.contains("IDE 진단") && rep.text.contains("(건너뜀) gradle"))
    }

    @Test
    fun protectedFileNeedsApprovalOnce() {
        val rs = listOf(Rule("r00000002", "global", "protect_path", glob = "db/migration/**"))
        val t = HarnessTurn("db/migration/V1.sql 고쳐줘", true, rs)
        t.after(Step("read", listOf("db/migration/V1.sql"), null, "r"), true)
        val st = Step("edit", listOf("db/migration/V1.sql"), null, "e")
        val d = t.before(st) { true }
        assertTrue(d is Decision.Ask && d.kind == "protect")
        t.approved(d)
        assertTrue(t.before(st) { true } is Decision.Run)
    }

    // ---- 9-8 합격 케이스 (eval/harness_cases/*.json — VS Code 와 같은 파일) ----
    @Test
    fun harnessCases() {
        val dir = repo.resolve("eval/harness_cases")
        val cases = Files.list(dir).use { s -> s.filter { it.toString().endsWith(".json") }.sorted().toList() }
        assertTrue(cases.isNotEmpty())
        for (file in cases) runCase(file.fileName.toString(), JsonParser.parseString(Files.readString(file)).asJsonObject)
    }

    private fun runCase(name: String, c: JsonObject) {
        val files = strs(c.get("files")).toMutableSet()
        val t = HarnessTurn(c.get("request").asString, c.get("changeRequest").asBoolean, Rules.withBuiltins(rules(c.get("rules"))),
            c.get("currentFile")?.takeIf { !it.isJsonNull }?.asString ?: "")
        var last: Decision? = null
        c.getAsJsonArray("ops").forEachIndexed { i, el ->
            val op = el.asJsonObject
            val kind = op.get("op").asString
            val where = "$name #${i + 1} $kind"
            fun s(k: String) = op.get(k)?.takeIf { !it.isJsonNull }?.asString ?: ""
            when (kind) {
                "before" -> {
                    val d = t.before(step(op.getAsJsonObject("step"))) { it in files }
                    last = d
                    val e = op.getAsJsonObject("expect")
                    val action = when (d) { is Decision.Run -> "run"; is Decision.Block -> "block"; is Decision.Ask -> "ask" }
                    assertEquals("$where: $d", e.get("action").asString, action)
                    e.get("ruleId")?.let { assertEquals(where, it.asString, (d as? Decision.Block)?.ruleId ?: (d as? Decision.Ask)?.ruleId) }
                    e.get("kind")?.let { assertEquals(where, it.asString, (d as? Decision.Ask)?.kind) }
                    e.get("contains")?.let { assertTrue("$where: $d", ((d as? Decision.Block)?.message ?: "").contains(it.asString)) }
                }
                "approve" -> last?.let { t.approved(it) }
                "after" -> {
                    val st = step(op.getAsJsonObject("step"))
                    val ok = op.get("ok").asBoolean
                    t.after(st, ok, op.get("existed")?.takeIf { it.isJsonArray }?.asJsonArray?.map { it.asBoolean } ?: emptyList())
                    if (ok && st.kind != "delete") files += st.paths
                }
                "locate" -> {
                    val hits = op.get("hits")?.takeIf { it.isJsonObject }?.asJsonObject?.entrySet()?.associate { (k, v) -> k to strs(v).toSet() }
                    val d = Locate.decide(strs(op.get("said")), strs(op.get("shown")), strs(op.get("labels")), hits?.let { Locate.rank(it) })
                    val got = when (d) { is Locate.Target.Lock -> "lock"; is Locate.Target.Confirm -> "confirm"; is Locate.Target.Ask -> "ask"; Locate.Target.None -> "none" }
                    assertEquals("$where: $d", s("expect"), got)
                    if (op.get("allow")?.asBoolean == true) when (d) {
                        is Locate.Target.Lock -> t.allow(d.files)
                        is Locate.Target.Confirm -> t.allow(d.files)
                        else -> {}
                    }
                }
                "impact" -> t.addImpact(s("file"), op.getAsJsonObject("usages").entrySet().associate { (k, v) -> k to strs(v) })
                "write" -> t.noteWrite(s("file"), s("intended"), op.get("disk")?.takeIf { !it.isJsonNull }?.asString)
                "baseline" -> t.setBaseline(s("id"), s("label"), problems(op.get("problems")))
                "result" -> t.setResult(s("id"), s("label"), problems(op.get("problems")), s("output"))
                "forgetQueries" -> t.forgetQueries()
                "review" -> t.setReview(op.getAsJsonArray("violations").map { val o = it.asJsonObject; Violation(o.get("id").asString, o.get("reason")?.asString ?: "") })
                "finish" -> {
                    val f = t.finish()
                    val e = op.getAsJsonObject("expect")
                    val k = when (f) { is Finish.Feedback -> "feedback"; is Finish.Review -> "review"; is Finish.Done -> "done" }
                    assertEquals("$where: $f", e.get("kind").asString, k)
                    val text = when (f) { is Finish.Feedback -> f.text; is Finish.Done -> f.remaining.joinToString("\n"); else -> "" }
                    for (x in strs(e.get("contains"))) assertTrue("$where: '$x' 없음\n$text", text.contains(x))
                    for (x in strs(e.get("notContains"))) assertTrue("$where: '$x' 있음\n$text", !text.contains(x))
                    e.get("remaining")?.let { if (f is Finish.Done) assertEquals(where, it.asInt, f.remaining.size) }
                }
                else -> fail("$where: 모르는 op")
            }
        }
    }
}
