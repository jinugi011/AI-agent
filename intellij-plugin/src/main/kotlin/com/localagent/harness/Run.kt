package com.localagent.harness

import com.google.gson.JsonArray
import com.intellij.openapi.project.Project
import com.localagent.Clients
import com.localagent.DebugRunner
import com.localagent.Shell
import java.net.URLEncoder
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption

/** 하네스 입출력 (IntelliJ): 규칙 불러오기 · 검사 실행 · IDE 진단. 결정은 Pipeline/Locate 가 한다 (VS Code run.ts) */
object HarnessRun {
    @Volatile private var last: Pair<String, List<Rule>>? = null

    /** 서버 규칙 + 기본 규칙. 서버가 안 되면 마지막으로 받은 규칙을 쓴다 (기본 규칙은 항상) */
    fun loadRules(project: String, fromContext: JsonArray? = null): List<Rule> {
        val rules = fromContext?.map { Rules.fromJson(it.asJsonObject) } ?: runCatching {
            Clients.get("/api/rules?project=${URLEncoder.encode(project, Charsets.UTF_8)}", 8).getAsJsonArray("items")?.map { Rules.fromJson(it.asJsonObject) } ?: emptyList()
        }.getOrElse { last?.takeIf { it.first == project }?.second ?: emptyList() }
        last = project to rules
        return Rules.withBuiltins(rules)
    }

    /** 예전 형식(.yang/rules.json — 자동 저장된 선호·교훈)은 쓰지 않는다: 처음 한 번 rules.old.json 으로 이름만 바꾼다 */
    fun retireOldLocalRules(root: Path): Boolean {
        val old = root.resolve(".yang/rules.json")
        if (!Files.isRegularFile(old)) return false
        return runCatching { Files.move(old, root.resolve(".yang/rules.old.json"), StandardCopyOption.REPLACE_EXISTING) }.isSuccess
    }

    data class CheckRun(val problems: List<Problem>, val output: String = "", val skipped: String? = null)

    private fun exe(p: Path) = Files.isRegularFile(p)

    /** 명세의 특수 명령(@tsc 등)을 실제 실행 명령으로. 못 찾으면 이유 문자열 */
    private fun resolve(root: Path, plan: CheckPlan): Any {
        val win = Shell.isWindows
        val cwd = root.resolve(plan.dir).normalize()
        val files = plan.files.map { if (plan.dir == ".") it else it.removePrefix("${plan.dir}/") }
        val args = plan.command.drop(1).flatMap { if (it == "{files}") files else listOf(it) }
        fun wrap(bin: String, a: List<String>) = if (win && Regex("""\.(bat|cmd)$""", RegexOption.IGNORE_CASE).containsMatchIn(bin)) listOf("cmd", "/c", bin) + a else listOf(bin) + a
        return when (val head = plan.command[0]) {
            "@tsc" -> {
                var d: Path? = cwd
                var bin: String? = null
                while (d != null && d.startsWith(root)) {
                    val p = d.resolve("node_modules/.bin/" + if (win) "tsc.cmd" else "tsc")
                    if (exe(p)) { bin = p.toString(); break }
                    d = d.parent
                }
                (bin ?: DebugRunner.which("tsc"))?.let { wrap(it, args) } ?: "tsc 가 없음"
            }
            "@gradle" -> { val w = cwd.resolve(if (win) "gradlew.bat" else "gradlew"); (if (exe(w)) w.toString() else DebugRunner.which("gradle"))?.let { wrap(it, args) } ?: "gradle 이 없음" }
            "@maven" -> { val w = cwd.resolve(if (win) "mvnw.cmd" else "mvnw"); (if (exe(w)) w.toString() else DebugRunner.which("mvn"))?.let { wrap(it, args) } ?: "maven 이 없음" }
            "@python" -> (DebugRunner.which("python3") ?: DebugRunner.which("python"))?.let { wrap(it, args) } ?: "python 이 없음"
            "@dart-analyze" -> {
                val flutter = Regex("""\bflutter\s*:""").containsMatchIn(runCatching { Files.readString(cwd.resolve("pubspec.yaml")) }.getOrDefault(""))
                DebugRunner.which(if (flutter) "flutter" else "dart")?.let {
                    wrap(it, if (flutter) listOf("analyze", "--no-pub", "--no-fatal-infos", "--no-fatal-warnings") else listOf("analyze", "--fatal-infos=false", "--fatal-warnings=false"))
                } ?: "${if (flutter) "flutter" else "dart"} 가 없음"
            }
            else -> DebugRunner.which(head)?.let { wrap(it, args) } ?: "$head 가 없음"
        }
    }

    fun runPlanned(root: Path, plan: CheckPlan, cancelled: () -> Boolean): CheckRun {
        val cmd = resolve(root, plan)
        @Suppress("UNCHECKED_CAST")
        if (cmd is String) return CheckRun(emptyList(), skipped = "실행 도구 없음 ($cmd)")
        val r = DebugRunner.proc(cmd as List<String>, root.resolve(plan.dir), timeoutMs = plan.timeoutSec * 1000L, cancelled = cancelled)
        if (r.timedOut) return CheckRun(emptyList(), r.out, "시간 초과 ${plan.timeoutSec}s")
        val problems = Checks.parse(plan.parser, r.out, plan.dir, root.toString())
        // 실패했는데 위치를 못 찾음 → 위치 없는 실패 하나 (의존성·환경 문제일 수 있음: 출력 꼬리를 함께 보여 준다)
        if (r.code != 0 && problems.isEmpty()) return CheckRun(listOf(Problem("", 0, "실패 (오류 위치를 찾지 못함)")), Checks.failureTail(r.out))
        return CheckRun(problems)
    }

    /** require_check 규칙: 작업 폴더 루트에서 셸로 실행, 종료 코드 0 이 아니면 실패 */
    fun runRule(root: Path, rule: Rule, cancelled: () -> Boolean): CheckRun {
        val r = DebugRunner.proc(Shell.command(rule.command), root, timeoutMs = 600_000, cancelled = cancelled)
        if (r.code == 0) return CheckRun(emptyList())
        return CheckRun(listOf(Problem("", 0, "실패")), Checks.failureTail(r.out, 15))
    }

    /** IDE 진단 (오류만) — IntelliJ 는 연 파일 기준이라 파일별로 잰다 */
    fun ideProblems(project: Project, root: Path, rels: List<String>): List<Problem> {
        val existing = rels.filter { Files.isRegularFile(root.resolve(it)) }.take(30)
        if (existing.isEmpty()) return emptyList()
        return runCatching { DebugRunner.ideProblems(project, root, existing) }.getOrDefault(emptyList())
            .filter { it.severity == "error" }.map { Problem(it.file, it.line, it.message.take(200)) }
    }
}
