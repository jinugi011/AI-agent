package com.localagent

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.net.URLDecoder

/** 개발 도구 규칙 (순수 로직 · VS Code devkit.ts 와 같은 규칙):
 *  테스트 실행 계획·결과 해석 · 관련 테스트 · 의존성 후속 작업(pub get · build_runner) · 설치 실패 안내 · 명령별 시간 제한 ·
 *  테스트 기준(골든·스냅샷) 갱신 감지 · 프로젝트 안 의존성 설치 · 개발 환경 요약 · Flutter 기기 고르기 */
object DevKit {
    data class TestPlan(val kind: String, val dir: String, val cmd: String, val args: MutableList<String>, val files: MutableList<String>, var label: String = "")
    data class TestFailure(val name: String, val file: String, var line: Int, val message: String)
    data class TestSummary(var passed: Int = 0, val failed: MutableList<TestFailure> = mutableListOf(), var skipped: Int = 0, var ok: Boolean = false, var parsed: Boolean = false)
    data class DepsAction(val kind: String, val dir: String, val cmd: String, val args: List<String>, val why: String)
    data class EnvProbe(val label: String, val cmd: String, val args: List<String>)
    data class EnvResult(val label: String, val ok: Boolean, val out: String)

    private fun posixDir(p: String) = if (p.contains('/')) p.substring(0, p.lastIndexOf('/')) else ""
    private fun join(a: String, b: String) = if (a.isNotEmpty() && a != ".") "$a/$b" else b
    private fun rel(dir: String, f: String) = if (dir.isNotEmpty() && dir != "." && f.startsWith("$dir/")) f.substring(dir.length + 1) else f

    private val TEST_FILE_RE = Regex("""(_test\.dart|\.(test|spec)\.[cm]?[jt]sx?|(^|/)test_[^/]+\.py|_test\.py|_test\.go|Tests?\.(java|kt))$""")
    fun isTestFile(f: String) = TEST_FILE_RE.containsMatchIn(f)

    fun safeRelPath(p: String): Boolean =
        p.isNotEmpty() && !Regex("""^([a-zA-Z]:)?[\\/]""").containsMatchIn(p) && ".." !in p.split('/', '\\') && !p.startsWith("-") &&
            Regex("""^[\w./@가-힣 -]+$""").matches(p)

    private fun nearest(f: String, names: List<String>, exists: (String) -> Boolean): String? {
        var d = if (exists(f) && !Regex("""\.\w+$""").containsMatchIn(f)) f else posixDir(f)
        while (true) {
            if (names.any { exists(join(d, it)) }) return d.ifEmpty { "." }
            if (d.isEmpty()) return null
            d = posixDir(d)
        }
    }

    fun testPlans(targets: List<String>, exists: (String) -> Boolean, read: (String) -> String?, win: Boolean = false): List<TestPlan> {
        val list = targets.ifEmpty { listOf("") }
        val plans = LinkedHashMap<String, TestPlan>()
        fun add(kind: String, dir: String, cmd: String, args: List<String>, file: String) {
            val p = plans.getOrPut("$kind:$dir") { TestPlan(kind, dir, cmd, args.toMutableList(), mutableListOf()) }
            if (file.isNotEmpty()) p.files.add(rel(dir, file))
        }
        for (t in list) {
            val f = t.replace('\\', '/').removePrefix("./").trimEnd('/')
            val ext = Regex("""\.(\w+)$""").find(f)?.groupValues?.get(1)?.lowercase() ?: ""
            val at = f.ifEmpty { "." }
            val pub = nearest(at, listOf("pubspec.yaml"), exists)
            val pkg = nearest(at, listOf("package.json"), exists)
            val py = nearest(at, listOf("pyproject.toml", "pytest.ini", "setup.cfg", "setup.py", "requirements.txt"), exists)
            val gradle = nearest(at, listOf("gradlew", "build.gradle", "build.gradle.kts"), exists)
            val mvn = nearest(at, listOf("pom.xml"), exists)
            if (pub != null && (ext == "dart" || ext.isEmpty())) {
                val flutter = Regex("""\bflutter\s*:""").containsMatchIn(read(join(pub, "pubspec.yaml")) ?: "")
                add(if (flutter) "flutter" else "dart", pub, if (flutter) "flutter" else "dart", listOf("test", "--reporter", "json"), f)
            } else if (pkg != null && (Regex("""^(m?[jt]sx?|cjs|vue|svelte)$""").matches(ext) || ext.isEmpty())) {
                val pj = read(join(pkg, "package.json")) ?: ""
                fun bin(n: String) = join(pkg, "node_modules/.bin/$n${if (win) ".cmd" else ""}")
                when {
                    "\"vitest\"" in pj && exists(bin("vitest")) -> add("vitest", pkg, bin("vitest"), listOf("run"), f)
                    "\"jest\"" in pj && exists(bin("jest")) -> add("jest", pkg, bin("jest"), listOf("--ci"), f)
                    Regex(""""test"\s*:""").containsMatchIn(pj) -> add("npm", pkg, "npm", listOf("test", "--"), f)
                }
            } else if (py != null && (ext == "py" || ext.isEmpty()) && pub == null && pkg == null) {
                add("pytest", py, if (win) "python" else "python3", listOf("-m", "pytest", "-q", "-rf"), f)
            } else if ((gradle != null || mvn != null) && (ext == "java" || ext == "kt" || ext.isEmpty())) {
                val cls = Regex("""([A-Z]\w+)\.(java|kt)$""").find(f)?.groupValues?.get(1)
                val key: String
                if (gradle != null) {
                    add("gradle", gradle, if (exists(join(gradle, "gradlew"))) "./gradlew${if (win) ".bat" else ""}" else "gradle", listOf("test", "--console=plain"), "")
                    key = "gradle:$gradle"
                } else {
                    add("maven", mvn!!, if (exists(join(mvn, "mvnw"))) "./mvnw${if (win) ".cmd" else ""}" else "mvn", listOf("-B", "test"), "")
                    key = "maven:$mvn"
                }
                if (cls != null) plans[key]!!.args.addAll(if (gradle != null) listOf("--tests", "*$cls") else listOf("-Dtest=$cls"))
            } else if (exists("go.mod") && (ext == "go" || ext.isEmpty())) {
                add("go", ".", "go", listOf("test"), "")
                val p = plans["go:."]!!
                val pkgDir = if (ext == "go") "./${posixDir(f).ifEmpty { "." }}" else "./..."
                if (pkgDir !in p.args) p.args.add(pkgDir)
            } else if (exists("Cargo.toml") && (ext == "rs" || ext.isEmpty())) {
                add("cargo", ".", "cargo", listOf("test"), "")
            }
        }
        for (p in plans.values) {
            if (p.kind in setOf("flutter", "dart", "vitest", "jest", "npm", "pytest")) p.args.addAll(p.files.filter { it.isNotEmpty() && it != "." }.distinct())
            val shown = p.cmd.replace(Regex("""^.*node_modules/\.bin/"""), "")
            p.label = "$shown ${p.args.joinToString(" ")}".trim() + if (p.dir.isNotEmpty() && p.dir != ".") " (${p.dir})" else ""
        }
        return plans.values.toList()
    }

    fun relatedTests(changed: List<String>, exists: (String) -> Boolean): List<String> {
        val out = mutableListOf<String>()
        fun push(f: String) { if (f !in out && exists(f)) out.add(f) }
        for (raw in changed) {
            val f = raw.replace('\\', '/')
            val dir = posixDir(f)
            val base = f.substringAfterLast('/')
            val stem = base.substringBeforeLast('.')
            val ext = Regex("""\.(\w+)$""").find(base)?.groupValues?.get(1) ?: ""
            if (isTestFile(f)) { push(f); continue }
            when {
                ext == "dart" -> {
                    val m = Regex("""^(.*?)(?:^|/)lib/(.+)\.dart$""").find(f)
                    if (m != null) {
                        val root = m.groupValues[1]
                        val tail = m.groupValues[2]
                        push(join(root, "test/${tail}_test.dart"))
                        push(join(root, "test/${stem}_test.dart"))
                        val parts = tail.split('/')
                        if (parts.size > 1) push(join(root, "test/${parts.drop(1).joinToString("/")}_test.dart"))
                    }
                }
                Regex("""^(m?[jt]sx?|cjs|vue)$""").matches(ext) -> for (e in listOf("ts", "tsx", "js", "jsx")) {
                    push(join(dir, "$stem.test.$e")); push(join(dir, "$stem.spec.$e")); push(join(dir, "__tests__/$stem.test.$e"))
                }
                ext == "py" -> {
                    push(join(dir, "test_$stem.py")); push("tests/test_$stem.py")
                    push(join(dir.replace(Regex("""^(src|app)(/|$)"""), "tests$2"), "test_$stem.py"))
                }
                ext == "java" || ext == "kt" -> {
                    val t = f.replace("/src/main/", "/src/test/").replace(Regex("""^src/main/"""), "src/test/")
                    push(t.replace(Regex("""\.(java|kt)$"""), "Test.$ext")); push(t.replace(Regex("""\.(java|kt)$"""), "Tests.$ext"))
                }
                ext == "go" -> push(f.replace(Regex("""\.go$"""), "_test.go"))
            }
        }
        return out.take(8)
    }

    private fun shortErr(s: String, n: Int = 900): String {
        val lines = s.split('\n').filter { l ->
            val t = l.trim()
            t.isNotEmpty() && !Regex("""^#\d+\s+.*\((package:(flutter|test_api|matcher|stack_trace)/|dart:)""").containsMatchIn(t) &&
                !Regex("""^package:(flutter|test_api|matcher|stack_trace)/""").containsMatchIn(t)
        }
        val t = lines.joinToString("\n")
        return if (t.length > n) t.take(n) + " …" else t
    }

    private fun relFromUrl(url: String, rootAbs: String): String {
        var f = runCatching { URLDecoder.decode(url.removePrefix("file://"), "UTF-8") }.getOrDefault(url).replace('\\', '/')
        if (Regex("""^/[a-zA-Z]:/""").containsMatchIn(f)) f = f.substring(1)
        val r = rootAbs.replace('\\', '/').trimEnd('/')
        if (r.isNotEmpty() && f.lowercase().startsWith(r.lowercase() + "/")) f = f.substring(r.length + 1)
        return f
    }

    private fun JsonObject.str(k: String) = get(k)?.takeIf { !it.isJsonNull }?.asString
    private fun JsonObject.int(k: String) = get(k)?.takeIf { !it.isJsonNull }?.asInt

    fun parseDartJson(output: String, rootAbs: String = ""): TestSummary {
        data class T(val name: String, val url: String, val line: Int)
        val tests = HashMap<Int, T>()
        val suites = HashMap<Int, String>()
        val errors = HashMap<Int, MutableList<String>>()
        val sum = TestSummary()
        var doneSeen = false
        for (raw in output.split('\n')) {
            val line = raw.trim()
            if (!line.startsWith("{")) continue
            val e = runCatching { JsonParser.parseString(line).asJsonObject }.getOrNull() ?: continue
            sum.parsed = true
            when (e.str("type")) {
                "suite" -> e.getAsJsonObject("suite")?.let { suites[it.int("id") ?: -1] = it.str("path") ?: "" }
                "testStart" -> {
                    val t = e.getAsJsonObject("test")
                    tests[t.int("id") ?: -1] = T(t.str("name") ?: "", t.str("root_url") ?: t.str("url") ?: suites[t.int("suiteID") ?: -1] ?: "", t.int("root_line") ?: t.int("line") ?: 0)
                }
                "error" -> errors.getOrPut(e.int("testID") ?: -1) { mutableListOf() }.add("${e.str("error") ?: ""}\n${e.str("stackTrace") ?: ""}")
                "testDone" -> {
                    val id = e.int("testID") ?: -1
                    if (e.get("skipped")?.asBoolean == true) { sum.skipped++; continue }
                    if (e.str("result") == "success") { if (e.get("hidden")?.asBoolean != true) sum.passed++; continue }
                    val t = tests[id]
                    val name = t?.name ?: "test $id"
                    val loadFile = Regex("""^loading (.+)$""").find(name)?.groupValues?.get(1)
                    sum.failed.add(TestFailure(if (loadFile != null) "테스트 파일을 불러오지 못함 (컴파일 오류)" else name,
                        relFromUrl(loadFile ?: t?.url ?: "", rootAbs), if (loadFile != null) 0 else t?.line ?: 0, shortErr(errors[id]?.joinToString("\n") ?: "")))
                }
                "done" -> { doneSeen = true; sum.ok = e.get("success")?.asBoolean == true }
            }
        }
        if (!doneSeen) sum.ok = sum.parsed && sum.failed.isEmpty() && sum.passed > 0
        return sum
    }

    fun parseTestText(kind: String, output: String, exitCode: Int?): TestSummary {
        val sum = TestSummary(ok = exitCode == 0)
        fun num(re: Regex) = re.find(output)?.groupValues?.get(1)?.toIntOrNull() ?: 0
        val lines = output.split(Regex("""\r?\n"""))
        when (kind) {
            "pytest" -> {
                sum.passed = num(Regex("""(\d+) passed""")); sum.skipped = num(Regex("""(\d+) skipped"""))
                Regex("""(?m)^FAILED (\S+?)::(\S+)(?: - (.*))?$""").findAll(output).forEach { sum.failed.add(TestFailure(it.groupValues[2], it.groupValues[1], 0, it.groupValues[3].take(400))) }
                Regex("""(?m)^(\S+\.py):(\d+): (\w*Error|\w*Exception|AssertionError)""").findAll(output).forEach { m ->
                    sum.failed.find { it.file == m.groupValues[1] && it.line == 0 }?.line = m.groupValues[2].toInt()
                }
                if (sum.failed.isEmpty() && Regex("""(\d+) error""").containsMatchIn(output) && exitCode != 0)
                    sum.failed.add(TestFailure("수집 오류 (import·문법)", Regex("""(?m)^ERROR (\S+)""").find(output)?.groupValues?.get(1) ?: "", 0, lines.filter { it.startsWith("E ") }.take(6).joinToString("\n")))
            }
            "jest", "vitest", "npm" -> {
                sum.passed = num(Regex("""(?i)Tests?:?\s+(?:\d+ failed[,|]\s*)?(\d+) passed""")); sum.skipped = num(Regex("""(\d+) skipped"""))
                var file = ""
                for (i in lines.indices) {
                    Regex("""^\s*(?:FAIL|❯|×)\s+(\S+\.(?:test|spec)\.[cm]?[jt]sx?)""").find(lines[i])?.let { file = it.groupValues[1] }
                    val m = Regex("""^\s*●\s+(.+?)\s*$""").find(lines[i]) ?: Regex("""^\s*(?:✕|×)\s+(.+?)(?:\s+\d+ms)?$""").find(lines[i])
                    if (m != null && !Regex("""›\s*$""").containsMatchIn(m.groupValues[1])) {
                        val body = lines.drop(i + 1).take(13).filter { it.isNotBlank() }.joinToString("\n")
                        val at = Regex("""\(?([\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?):(\d+):\d+\)?""").find(body)
                        val name = m.groupValues[1].trim()
                        if (sum.failed.none { it.name == name }) sum.failed.add(TestFailure(name, at?.groupValues?.get(1) ?: file, at?.groupValues?.get(2)?.toInt() ?: 0, body.take(500)))
                    }
                }
            }
            "gradle" -> {
                sum.passed = maxOf(0, num(Regex("""(\d+) tests? completed""")) - num(Regex("""(\d+) failed""")))
                for (i in lines.indices) {
                    val m = Regex("""^(\S+) > (.+) FAILED$""").find(lines[i].trim()) ?: continue
                    sum.failed.add(TestFailure("${m.groupValues[1]} > ${m.groupValues[2]}", m.groupValues[1], 0, lines.drop(i + 1).take(3).map { it.trim() }.filter { it.isNotEmpty() }.joinToString("\n").take(400)))
                }
            }
            "maven" -> {
                Regex("""Tests run: (\d+), Failures: (\d+), Errors: (\d+), Skipped: (\d+)""").findAll(output).lastOrNull()?.let {
                    val g = it.groupValues.drop(1).map(String::toInt)
                    sum.passed = g[0] - g[1] - g[2] - g[3]; sum.skipped = g[3]
                }
                Regex("""(?m)^\[ERROR\]\s+(\S+?)[.:](\w+)(?::(\d+))?\s+(.+)$""").findAll(output).forEach { m ->
                    if (!Regex("""Tests run|Failures:|BUILD|Failed to execute""").containsMatchIn(m.value))
                        sum.failed.add(TestFailure("${m.groupValues[1]}.${m.groupValues[2]}", m.groupValues[1], m.groupValues[3].toIntOrNull() ?: 0, m.groupValues[4].take(400)))
                }
            }
            "go" -> {
                sum.passed = Regex("""(?m)^--- PASS""").findAll(output).count()
                Regex("""(?m)^--- FAIL: (\S+)[\s\S]*?\n\s+(\S+_test\.go):(\d+): (.+)""").findAll(output).forEach { sum.failed.add(TestFailure(it.groupValues[1], it.groupValues[2], it.groupValues[3].toInt(), it.groupValues[4])) }
            }
            "cargo" -> {
                sum.passed = num(Regex("""(\d+) passed"""))
                Regex("""(?m)^---- (\S+) stdout ----\n([\s\S]*?)(?=\n----|\nfailures:)""").findAll(output).forEach { m ->
                    val at = Regex("""at (\S+\.rs):(\d+)""").find(m.groupValues[2])
                    sum.failed.add(TestFailure(m.groupValues[1], at?.groupValues?.get(1) ?: "", at?.groupValues?.get(2)?.toInt() ?: 0, m.groupValues[2].trim().take(400)))
                }
            }
        }
        sum.parsed = sum.passed > 0 || sum.failed.isNotEmpty()
        if (exitCode != 0 && sum.failed.isEmpty()) sum.ok = false
        return sum
    }

    fun formatTestSummary(label: String, s: TestSummary, tail: String): String {
        val head = "[TEST $label] ${if (s.ok) "✓ 통과" else "✗ 실패"} — 통과 ${s.passed} · 실패 ${s.failed.size}${if (s.skipped > 0) " · 건너뜀 ${s.skipped}" else ""}"
        if (s.ok && s.failed.isEmpty()) return head
        val out = mutableListOf(head)
        s.failed.take(10).forEachIndexed { i, f ->
            out.add("${i + 1}) ${f.name}${if (f.file.isNotEmpty()) "  (${f.file}${if (f.line > 0) ":${f.line}" else ""})" else ""}\n${f.message.split('\n').joinToString("\n") { "   $it" }}")
        }
        if (s.failed.size > 10) out.add("…실패 ${s.failed.size - 10}개 더")
        if (s.failed.isEmpty()) out.add("(실패 위치를 해석하지 못함 — 마지막 출력)\n$tail")
        out.add("→ 실패 원인이 테스트 대상 코드면 코드를 고치세요. 요구사항이 바뀐 게 아니라면 테스트를 지우거나 기대값을 바꿔서 통과시키지 마세요.")
        return out.joinToString("\n")
    }

    fun depsFollowUp(changed: List<String>, exists: (String) -> Boolean, read: (String) -> String?): List<DepsAction> {
        val out = mutableListOf<DepsAction>()
        for (f in changed) {
            val n = f.replace('\\', '/')
            if (Regex("""(^|/)pubspec\.yaml$""").containsMatchIn(n)) {
                val flutter = Regex("""\bflutter\s*:""").containsMatchIn(read(n) ?: "")
                out.add(DepsAction("pub-get", posixDir(n).ifEmpty { "." }, if (flutter) "flutter" else "dart", listOf("pub", "get"), "pubspec.yaml 이 바뀌어 패키지를 다시 받아야 합니다"))
            }
        }
        val gen = LinkedHashMap<String, MutableList<String>>()
        for (f in changed) {
            val n = f.replace('\\', '/')
            if (!n.endsWith(".dart") || Regex("""\.(g|freezed|gr|config|mocks)\.dart$""").containsMatchIn(n)) continue
            val dir = nearest(n, listOf("pubspec.yaml"), exists) ?: continue
            if (!Regex("""(?m)^\s*build_runner\s*:""").containsMatchIn(read(join(dir, "pubspec.yaml")) ?: "")) continue
            val text = read(n) ?: ""
            if (!Regex("""(?m)^\s*part\s+['"][^'"]+\.(g|freezed|gr|config|mocks)\.dart['"]\s*;""").containsMatchIn(text) &&
                !Regex("""@(DriftDatabase|DriftAccessor|riverpod|Riverpod|JsonSerializable|freezed|GenerateMocks)\b""").containsMatchIn(text)) continue
            gen.getOrPut(dir) { mutableListOf() }.add(n)
        }
        for ((dir, files) in gen) out.add(DepsAction("codegen", dir, "dart", listOf("run", "build_runner", "build", "--delete-conflicting-outputs"),
            "코드 생성 대상 파일이 바뀌었습니다 (${files.take(3).joinToString(", ")}${if (files.size > 3) " …" else ""}) — .g.dart 등을 다시 만들어야 합니다"))
        return out
    }

    fun projectLocalInstall(command: String): Boolean {
        val c = command.trim().lowercase().replace(Regex("""^cd\s+[\w./-]+\s*&&\s*"""), "")
        if (Regex("""[;&|`$]|\bsudo\b|\s-g\b|--global\b|\bglobal\b""").containsMatchIn(c)) return false
        return Regex("""^(?:flutter|dart)(?:\.bat)?\s+pub\s+(?:get|add|upgrade|remove)\b""").containsMatchIn(c) ||
            Regex("""^(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:install|i|ci|add)\b""").containsMatchIn(c) || Regex("""^(?:yarn|pnpm|bun)$""").matches(c) ||
            Regex("""^(?:\./)?gradlew(?:\.bat)?\s""").containsMatchIn(c) || Regex("""^pod\s+install\b""").containsMatchIn(c) ||
            Regex("""^(?:python3?|py)\s+-m\s+pip\s+install\s+-r\s+\S+$""").matches(c) || Regex("""^pip3?\s+install\s+-r\s+\S+$""").matches(c) ||
            Regex("""^(?:uv|poetry|pdm)\s+(?:sync|install)\b""").containsMatchIn(c)
    }

    fun updatesTestBaseline(command: String): String = when {
        Regex("""--update-goldens\b""").containsMatchIn(command) -> "골든 이미지 기준을 지금 화면으로 덮어씁니다"
        Regex("""\b(jest|vitest)\b[^;&|\n]*(\s-u\b|--update(?:Snapshot)?\b)""").containsMatchIn(command) ||
            Regex("""\bnpm\s+(?:run\s+)?test\b[^;&|\n]*--\s+-u\b""").containsMatchIn(command) -> "스냅샷 기준을 지금 결과로 덮어씁니다"
        Regex("""--snapshot-update\b|--force-regen\b""").containsMatchIn(command) -> "스냅샷 기준을 지금 결과로 덮어씁니다"
        else -> ""
    }

    fun commandTimeoutMs(command: String): Long =
        if (Regex("""\b(flutter\s+(build|test|pub|run|create|precache)|dart\s+(run\s+build_runner|test|pub)|build_runner|pod\s+(install|update|repo)|gradlew?|mvnw?|xcodebuild|cargo\s+(build|test)|npm\s+(install|ci|run\s+build)|pnpm\s+install|yarn(\s+install)?$|pip3?\s+install|docker\s+build|go\s+(build|test)|dotnet\s+(build|test|restore))\b""")
                .containsMatchIn(command.lowercase())) 900_000L else 300_000L

    private val HINTS: List<Pair<Regex, String>> = listOf(
        Regex("""(?i)version solving failed|because .+ depends on .+ which""") to "버전 충돌입니다. 위 \"Because …\" 문장에서 충돌하는 패키지를 찾아, pubspec.yaml 에 버전을 직접 적지 말고 `flutter pub add 패키지` (버전 자동 선택)로 다시 추가하거나 제약을 완화하세요.",
        Regex("""(?i)The current Dart SDK version is|requires SDK version|sdk: .+ is not compatible|Flutter SDK version""") to "SDK 버전이 맞지 않습니다. [개발 환경]의 Flutter/Dart 버전에 맞는 패키지 버전을 고르세요 (SDK 업그레이드는 사용자에게 먼저 물어봄).",
        Regex("""(?i)Failed host lookup|SocketException|ENOTFOUND|ETIMEDOUT|ECONNRESET|Could not resolve host|Connection (refused|timed out)|network is unreachable|Read timed out""") to "네트워크 문제입니다. 명령을 바꿔 반복하지 말고 사용자에게 인터넷·프록시 상태를 확인해 달라고 하세요.",
        Regex("""(?i)You have not agreed to the Xcode license|xcodebuild -license""") to "Xcode 라이선스 동의가 필요합니다. 사용자가 터미널에서 직접 `sudo xcodebuild -license accept` 를 실행해야 합니다 (sudo 를 대신 실행하지 마세요).",
        Regex("""(?i)Android license status unknown|android-licenses|Android sdkmanager not found|ANDROID_(SDK_)?HOME|Unable to locate Android SDK""") to "안드로이드 SDK/라이선스 문제입니다. 사용자에게 `flutter doctor --android-licenses` 실행 또는 Android Studio 의 SDK 설치를 안내하세요.",
        Regex("""(?i)CocoaPods not installed|pod: command not found|command not found: pod\b|CocoaPods'? (is )?not installed|Unable to find a pod""") to "CocoaPods 문제입니다. 설치돼 있지 않으면 `brew install cocoapods` (승인 필요), 저장소가 오래됐으면 `cd ios && pod repo update && pod install`.",
        Regex("""(?i)EACCES|Permission denied|Operation not permitted|Access is denied""") to "권한 문제입니다. 전역 설치 대신 프로젝트 안에 설치하는 방법을 쓰고, sudo/관리자 실행이 필요하면 사용자에게 직접 실행해 달라고 안내하세요.",
        Regex("""(?im)command not found|is not recognized as (an internal|the name)|No such file or directory: '?\w+'?$|not found in PATH""") to "프로그램이 설치돼 있지 않거나 PATH 에 없습니다. [개발 환경]에서 설치 여부를 확인하고, 설치가 필요하면 설치 명령을 RUN 으로 요청하세요 (승인 필요).",
        Regex("""(?i)No pubspec\.yaml file found|Could not find a file named "pubspec\.yaml"|ENOENT.*package\.json|could not find .*package\.json""") to "프로젝트 파일이 없는 폴더에서 실행했습니다. `cd 하위폴더 && 명령` 처럼 pubspec.yaml/package.json 이 있는 폴더에서 실행하세요.",
        Regex("""(?i)Could not find package|package .+ doesn't exist|404 Not Found|No matching distribution|ERESOLVE|E404""") to "패키지 이름이나 버전이 잘못됐습니다. 이름을 확인하고 (WEB 검색 가능) 버전 없이 추가해 최신 호환 버전을 받으세요.",
        Regex("""(?i)Conflicting outputs|delete-conflicting-outputs""") to "build_runner 출력 충돌입니다. `dart run build_runner build --delete-conflicting-outputs` 로 다시 실행하세요.",
        Regex("""(?i)Gradle .*(requires|incompatible)|Unsupported class file major version|JAVA_HOME""") to "Java/Gradle 버전 문제입니다. [개발 환경]의 Java 버전을 확인하고 gradle-wrapper·AGP 버전을 맞추세요 (전역 JDK 변경은 사용자에게 물어봄).",
    )

    fun installFailureHint(output: String): String = HINTS.firstOrNull { it.first.containsMatchIn(output) }?.let { "\n[실패 원인 추정] ${it.second}" } ?: ""

    fun envProbes(exists: (String) -> Boolean, read: (String) -> String?, os: String): List<EnvProbe> {
        val out = mutableListOf<EnvProbe>()
        val pub = read("pubspec.yaml")
        if (pub != null) {
            if (Regex("""\bflutter\s*:""").containsMatchIn(pub)) {
                out.add(EnvProbe("flutter", "flutter", listOf("--version", "--machine")))
                out.add(EnvProbe("devices", "flutter", listOf("devices", "--machine")))
                out.add(EnvProbe("emulators", "flutter", listOf("emulators")))
                if (os == "darwin" && exists("ios")) { out.add(EnvProbe("CocoaPods", "pod", listOf("--version"))); out.add(EnvProbe("Xcode", "xcodebuild", listOf("-version"))) }
                if (exists("android")) out.add(EnvProbe("adb", "adb", listOf("version")))
            } else out.add(EnvProbe("dart", "dart", listOf("--version")))
        }
        if (exists("package.json")) { out.add(EnvProbe("node", "node", listOf("-v"))); out.add(EnvProbe("npm", "npm", listOf("-v"))) }
        if (exists("pyproject.toml") || exists("requirements.txt") || exists("setup.py")) out.add(EnvProbe("python", if (os == "win32") "python" else "python3", listOf("--version")))
        if (exists("gradlew") || exists("build.gradle") || exists("build.gradle.kts") || exists("pom.xml") || exists("android")) out.add(EnvProbe("java", "java", listOf("-version")))
        if (exists("go.mod")) out.add(EnvProbe("go", "go", listOf("version")))
        if (exists("Cargo.toml")) out.add(EnvProbe("cargo", "cargo", listOf("--version")))
        return out
    }

    private fun emulatorRows(output: String) = output.split('\n').filter { '•' in it && !Regex("""^Id\s""").containsMatchIn(it.trim()) }.map { l -> l.split('•').map { it.trim() } }

    fun formatEnv(os: String, arch: String, results: List<EnvResult>): String {
        val lines = mutableListOf<String>()
        val missing = mutableListOf<String>()
        fun first(s: String) = s.split('\n').map { it.trim() }.firstOrNull { it.isNotEmpty() } ?: ""
        for (r in results) {
            if (!r.ok) { if (r.label !in setOf("devices", "emulators")) missing.add(r.label); continue }
            when (r.label) {
                "flutter" -> runCatching {
                    val j = JsonParser.parseString(r.out.substring(r.out.indexOf('{'))).asJsonObject
                    lines.add("- Flutter ${j.str("frameworkVersion")} (${j.str("channel") ?: ""}) · Dart ${j.str("dartSdkVersion")}")
                }.onFailure { lines.add("- Flutter ${first(r.out)}") }
                "devices" -> runCatching {
                    val arr = JsonParser.parseString(r.out.substring(r.out.indexOf('['))).asJsonArray.map { it.asJsonObject }
                    lines.add("- 켜진 기기: " + if (arr.isEmpty()) "없음" else arr.joinToString(", ") { d ->
                        "${d.str("name")} [${d.str("id")}] (${d.str("targetPlatform")}${if (d.get("emulator")?.asBoolean == true) " · 에뮬레이터" else ""})" })
                }
                "emulators" -> {
                    val ems = emulatorRows(r.out).map { p -> "${p[0]} (${p.getOrNull(3) ?: p.getOrNull(2) ?: ""})" }
                    lines.add("- 켤 수 있는 에뮬레이터: " + if (ems.isEmpty()) "없음" else ems.joinToString(", "))
                }
                "Xcode" -> lines.add("- ${first(r.out)}")
                "java" -> lines.add("- Java ${Regex("""version "([^"]+)"""").find(r.out)?.groupValues?.get(1) ?: first(r.out)}")
                else -> lines.add("- ${r.label} ${first(r.out).replace(Regex("""(?i)^(v|Python |go version go|cargo |Dart SDK version: |Android Debug Bridge version )"""), "")}")
            }
        }
        if (missing.isNotEmpty()) lines.add("- 설치 안 됨(또는 PATH 에 없음): ${missing.joinToString(", ")}")
        if (lines.isEmpty()) return ""
        val osName = when (os) { "darwin" -> "macOS"; "win32" -> "Windows"; else -> os }
        return "[개발 환경] $osName $arch\n${lines.joinToString("\n")}"
    }

    fun pickFlutterDevice(list: List<JsonObject>): String {
        val ok = list.filter { it.get("isSupported")?.asBoolean != false }
        val tp = { d: JsonObject -> d.str("targetPlatform") ?: "" }
        return (ok.firstOrNull { tp(it).startsWith("android") } ?: ok.firstOrNull { tp(it) == "ios" && it.get("emulator")?.asBoolean == true }
            ?: ok.firstOrNull { it.str("id") == "macos" } ?: ok.firstOrNull { it.str("id") == "chrome" } ?: ok.firstOrNull())?.str("id") ?: ""
    }

    fun pickEmulator(output: String, os: String): String {
        val rows = emulatorRows(output)
        val ios = rows.firstOrNull { r -> r.any { Regex("(?i)ios").containsMatchIn(it) } }
        val android = rows.firstOrNull { r -> r.any { Regex("(?i)android").containsMatchIn(it) } }
        return ((if (os == "darwin") ios ?: android else android) ?: rows.firstOrNull())?.firstOrNull() ?: ""
    }
}
