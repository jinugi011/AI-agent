package com.localagent

import java.nio.file.Files
import java.nio.file.Path

/** 스크린샷 → 화면(소스) 찾기 · 빌드 확인 · 검색 결과 묶기 (VS Code screenFind.ts · buildCheck.ts · grepFormat.ts 와 같은 규칙) */
object ScreenFind {
    data class Candidate(val screen: String, val score: Double, val labels: List<String>, val files: List<String>)

    private val SCREEN_ID = Regex("""\b([A-Za-z]{2,5}\d{3,5})\b""")
    private val COMMON = setOf("조회", "검색", "저장", "삭제", "수정", "등록", "추가", "닫기", "확인", "취소", "초기화", "엑셀", "다운로드", "업로드", "출력", "인쇄",
        "이전", "다음", "목록", "선택", "전체", "번호", "비고", "상세", "신규", "적용", "예", "아니오", "no", "ok", "yes", "cancel", "save", "search", "close")

    fun labels(desc: String, max: Int = 40): List<String> {
        val parts = Regex("""^##\s*(글자|화면 식별|텍스트|Text)[^\n]*\n([\s\S]*?)(?=^##\s|\z)""", setOf(RegexOption.MULTILINE, RegexOption.IGNORE_CASE))
            .findAll(desc).map { it.groupValues[2] }.toList()
        val src = if (parts.isNotEmpty()) parts.joinToString("\n") else desc
        val out = mutableListOf<String>()
        for (raw in src.split(Regex("""\n|\s[|·•]\s|,\s|\s/\s|\t"""))) {
            var t = raw.replace(Regex("""^[\s\-*•>#\d.)]+"""), "").replace(Regex("""[`"'“”‘’\[\]]"""), "").replace("(추정)", "").trim()
            t = t.replace(Regex("""^(제목|버튼|라벨|탭|메뉴|헤더|열|컬럼|입력창|placeholder)\s*[:：]\s*""", RegexOption.IGNORE_CASE), "").trim().removeSuffix(":").removeSuffix("：").trim()
            if (t.length < 2 || t.length > 30) continue
            if (Regex("""^[\d\s.,:/\-]+$""").matches(t)) continue
            if (!Regex("[가-힣]").containsMatchIn(t) && !Regex("[A-Za-z]{3,}").containsMatchIn(t)) continue
            if (Regex("(입니다|습니다|있음|없음|보임|표시됨|배치|정렬|색상|위치|크기)$").containsMatchIn(t)) continue
            if (t.lowercase() in COMMON) continue
            if (t !in out) out += t
            if (out.size >= max) break
        }
        return out
    }

    fun screenIds(text: String): List<String> = SCREEN_ID.findAll(text).map { it.groupValues[1].uppercase() }.distinct().toList()

    fun screenOf(rel: String): String {
        val ids = screenIds(rel.replace(Regex("""\.[^./]+$"""), ""))
        if (ids.isNotEmpty()) return ids.last()
        val dir = rel.split('/').dropLast(1)
        return dir.takeLast(2).joinToString("/").ifEmpty { rel }
    }

    private val I18N_PATH = Regex("""(^|/)(i18n|locales?|lang|langs|messages?)(/|[_.-])|message[^/]*\.properties$|messages?_[a-z]{2}.*\.properties$|\.(properties)$""", RegexOption.IGNORE_CASE)
    fun isI18n(rel: String) = I18N_PATH.containsMatchIn(rel) && Regex("""\.(properties|json|ya?ml|js|ts)$""", RegexOption.IGNORE_CASE).containsMatchIn(rel)
    fun decodeUnicode(s: String) = Regex("""\\u([0-9a-fA-F]{4})""").replace(s) { it.groupValues[1].toInt(16).toChar().toString() }

    fun i18nEntries(text: String): List<Pair<String, String>> = decodeUnicode(text).lines().mapNotNull { line ->
        val m = Regex("""^\s*([\w.\-]+)\s*[=:]\s*(.+?)\s*$""").find(line) ?: Regex("""^\s*["']([\w.\-]+)["']\s*:\s*["'](.+?)["']\s*,?\s*$""").find(line)
        m?.let { it.groupValues[1] to it.groupValues[2].trim('"', '\'') }?.takeIf { it.second.isNotEmpty() }
    }

    fun rank(hits: Map<String, Set<String>>, top: Int = 5): List<Candidate> {
        val perLabel = hits.mapValues { (_, f) -> f.map(::screenOf).toSet().size }
        val labels = HashMap<String, HashMap<String, Double>>()
        val files = HashMap<String, HashMap<String, Int>>()
        for ((label, fs) in hits) {
            val w = 1.0 / maxOf(1, perLabel[label] ?: 1)
            for (f in fs) {
                val s = screenOf(f)
                labels.getOrPut(s) { HashMap() }.merge(label, w) { a, b -> maxOf(a, b) }
                files.getOrPut(s) { HashMap() }.merge(f, 1, Int::plus)
            }
        }
        return labels.map { (s, ls) ->
            Candidate(s, Math.round(ls.values.sum() * 100) / 100.0, ls.keys.toList(), files[s]!!.entries.sortedByDescending { it.value }.map { it.key }.take(6))
        }.sortedWith(compareByDescending<Candidate> { it.score }.thenByDescending { it.labels.size }).take(top)
    }

    fun confident(c: List<Candidate>) = c.isNotEmpty() && c[0].labels.size >= 2 && (c.size == 1 || c[0].score >= c[1].score * 1.5)

    fun candidatesText(c: List<Candidate>) = c.withIndex().joinToString("\n") { (i, x) ->
        "${i + 1}) ${x.screen} — 일치 문구 ${x.labels.size}개 (점수 ${x.score}): ${x.labels.take(6).joinToString(", ") { "'$it'" }}\n   파일: ${x.files.take(4).joinToString(", ")}"
    }

    private val SCREEN_EXT = Regex("""\.(ts|tsx|js|jsx|vue|svelte|jsp|html|htm|xml|properties|json|ya?ml)$""", RegexOption.IGNORE_CASE)
    private val SKIP = Regex("""(^|/)(package-lock|yarn\.lock|pnpm-lock)|\.min\.|(^|/)(static/(lib|libs|vendor|plugins)|bin/(main|test))/""")

    fun locate(root: Path, labels: List<String>, cancelled: () -> Boolean): List<Candidate> {
        val hits = labels.associateWith { HashSet<String>() }
        val keyLabels = HashMap<String, HashSet<String>>()
        val code = mutableListOf<Pair<String, Path>>()
        for (p in WorkspaceInfo.walkFiles(root, 80_000) { SCREEN_EXT.containsMatchIn(it.fileName.toString()) }) {
            if (cancelled()) break
            val rel = root.relativize(p).toString().replace('\\', '/')
            if (SKIP.containsMatchIn(rel)) continue
            val text = runCatching { if (Files.size(p) > 2_000_000) null else Files.readString(p) }.getOrNull() ?: continue
            if (isI18n(rel)) {
                for ((key, value) in i18nEntries(text)) for (l in labels)
                    if (value == l || (l.length >= 3 && value.contains(l))) keyLabels.getOrPut(key) { HashSet() } += l
                continue
            }
            if (Regex("""\.(json|ya?ml|properties)$""", RegexOption.IGNORE_CASE).containsMatchIn(rel)) continue
            code += rel to p
            val t = if (text.contains("\\u")) decodeUnicode(text) else text
            for (l in labels) if (t.contains(l)) hits[l]!! += rel
        }
        val keys = keyLabels.keys.filter { it.length >= 4 && Regex("[.\\-_]").containsMatchIn(it) }.take(400)
        if (keys.isNotEmpty()) for ((rel, p) in code) {
            if (cancelled()) break
            val text = runCatching { Files.readString(p) }.getOrNull() ?: continue
            for (k in keys) if (text.contains(k)) keyLabels[k]!!.forEach { hits[it]!! += rel }
        }
        return rank(hits.filterValues { it.isNotEmpty() })
    }

    fun screenFileExists(root: Path, id: String): Boolean =
        WorkspaceInfo.walkFiles(root, 1) { it.fileName.toString().contains(id, ignoreCase = true) }.isNotEmpty()

    // ---- 검색 결과 묶기 · 파일 퍼지 검색 · 아웃라인 (VS Code grepFormat.ts 와 동일 규칙) ----
    private val DOC_RE = Regex("""(^|/)(docs?|documentation|notes?|changelog|readme)(/|$)|\.(md|rst|adoc|txt)$""", RegexOption.IGNORE_CASE)
    private val TEST_RE = Regex("""(^|/)(tests?|__tests__|spec|e2e)(/|$)|(\.test\.|\.spec\.|_test\.|Tests?\.\w+$)""", RegexOption.IGNORE_CASE)

    fun filePriority(rel: String): Int = when {
        DOC_RE.containsMatchIn(rel) -> 2
        TEST_RE.containsMatchIn(rel) || Regex("""\.(json|ya?ml|properties|lock)$""", RegexOption.IGNORE_CASE).containsMatchIn(rel) -> 1
        else -> 0
    }

    fun formatGrep(lines: List<String>, perFile: Int = 3): String {
        val byFile = LinkedHashMap<String, MutableList<String>>()
        for (l in lines) byFile.getOrPut(l.substringBefore(':')) { mutableListOf() } += l
        val files = byFile.entries.sortedWith(compareBy<Map.Entry<String, MutableList<String>>> { filePriority(it.key) }.thenByDescending { it.value.size })
        if (lines.size <= 40 || byFile.size <= 2) return files.flatMap { it.value }.joinToString("\n")
        val head = "파일 ${files.size}개 (건수순): " + files.take(40).joinToString(", ") { "${it.key}(${it.value.size})" } + (if (files.size > 40) " …외 ${files.size - 40}개" else "")
        val body = files.take(25).joinToString("\n") { (_, a) -> a.take(perFile).joinToString("\n") + (if (a.size > perFile) "\n  …이 파일 ${a.size - perFile}건 더" else "") }
        return "$head\n$body"
    }

    fun scoreFileMatch(rel: String, query: String): Int {
        val q = query.trim().lowercase()
        if (q.isEmpty()) return 0
        val norm = rel.replace('\\', '/').lowercase()
        val base = norm.substringAfterLast('/')
        val stem = base.substringBeforeLast('.')
        val tierPenalty = filePriority(rel) * 15
        if (stem == q || base == q) return 1000 - tierPenalty
        if (stem.startsWith(q)) return 800 - tierPenalty - (stem.length - q.length)
        if (base.contains(q)) return 650 - tierPenalty - (base.length - q.length)
        if (norm.contains(q)) return 500 - tierPenalty - minOf(100, norm.length)
        val parts = q.split(Regex("""[\s/._-]+""")).filter { it.length >= 2 }
        if (parts.size > 1 && parts.all { norm.contains(it) }) {
            val baseHits = parts.count { base.contains(it) }
            return 400 + baseHits * 60 - tierPenalty - minOf(80, norm.length)
        }
        var qi = 0
        for (ch in base) if (qi < q.length && ch == q[qi]) qi++
        if (qi == q.length && q.length >= 3) return 220 - tierPenalty - (base.length - q.length)
        return 0
    }

    fun extractOutline(text: String, rel: String, maxItems: Int = 120): List<String> {
        val lines = text.replace("\r\n", "\n").split("\n")
        val out = mutableListOf<String>()
        val isMd = Regex("""\.(md|rst|adoc)$""", RegexOption.IGNORE_CASE).containsMatchIn(rel)
        val isCss = Regex("""\.(css|scss|less)$""", RegexOption.IGNORE_CASE).containsMatchIn(rel)
        val defRe = Regex("""^[ \t]{0,6}(?:export\s+(?:default\s+)?)?(?:public\s+|private\s+|protected\s+|internal\s+|static\s+|async\s+|abstract\s+|final\s+|override\s+|open\s+|data\s+|sealed\s+|pub(?:\([^)]*\))?\s+)*(?:class|interface|type|enum|struct|trait|impl|record|object|function|def|fun|func|fn|const|let|val|var)\s+([A-Za-z_${'$'}][\w${'$'}]*)""")
        val javaRe = Regex("""^[ \t]{2,6}(?:public|private|protected)\s+(?:static\s+)?(?:final\s+)?[\w<>?\[\],\s]+\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:throws\s+[\w.,\s]+)?\{?\s*$""")
        val objRe = Regex("""^[ \t]{2,4}['"]?([A-Za-z_${'$'}][\w${'$'}-]{1,40})['"]?\s*:\s*(?:'|"|`|\[|\{|\(|async\s*\()""")
        val mdRe = Regex("""^(#{1,4})\s+(.+)$""")
        val cssRe = Regex("""^([.#@][\w\-.: >+~()\[\]="']+?)\s*\{""")
        val skip = setOf("if", "for", "while", "switch", "return", "catch", "else", "new", "import", "from", "default", "case")

        for (i in lines.indices) {
            if (out.size >= maxItems) break
            val l = lines[i]
            if (l.isBlank()) continue
            if (isMd) {
                mdRe.find(l)?.let { out += "${(i + 1).toString().padStart(4)}| ${it.groupValues[1]} ${it.groupValues[2].trim().take(80)}" }
                continue
            }
            if (isCss) {
                cssRe.find(l)?.let { out += "${(i + 1).toString().padStart(4)}| ${it.groupValues[1].trim().take(80)}" }
                continue
            }
            val m = defRe.find(l) ?: javaRe.find(l) ?: objRe.find(l)
            if (m != null && m.groupValues[1] !in skip) {
                out += "${(i + 1).toString().padStart(4)}| ${l.trim().take(100)}"
            }
        }
        return out
    }
}

object BuildCheck {
    data class Target(val kind: String, val dir: String, val files: MutableList<String>)
    data class BuildError(val file: String, val line: Int, val message: String)

    private fun parent(p: String) = if (p.contains('/')) p.substringBeforeLast('/') else ""
    private fun join(a: String, b: String) = if (a.isEmpty()) b else "$a/$b"

    fun targets(changed: List<String>, exists: (String) -> Boolean): List<Target> {
        val out = LinkedHashMap<String, Target>()
        for (f in changed) {
            var kind = ""
            var found = ""
            if (Regex("""\.(java|kt|kts)$""", RegexOption.IGNORE_CASE).containsMatchIn(f) && !f.endsWith(".gradle.kts")) {
                var wrapper = ""; var wrapperKind = "gradle"; var plain = ""; var plainKind = "gradle"
                var d = parent(f)
                while (true) {
                    if (exists(join(d, "gradlew")) || exists(join(d, "gradlew.bat"))) { wrapper = d.ifEmpty { "." }; wrapperKind = "gradle" }
                    else if (exists(join(d, "mvnw")) || exists(join(d, "mvnw.cmd"))) { wrapper = d.ifEmpty { "." }; wrapperKind = "maven" }
                    if (plain.isEmpty() && (exists(join(d, "build.gradle")) || exists(join(d, "build.gradle.kts")))) { plain = d.ifEmpty { "." }; plainKind = "gradle" }
                    if (plain.isEmpty() && exists(join(d, "pom.xml"))) { plain = d.ifEmpty { "." }; plainKind = "maven" }
                    if (d.isEmpty()) break
                    d = parent(d)
                }
                if (wrapper.isNotEmpty()) { found = wrapper; kind = wrapperKind } else if (plain.isNotEmpty()) { found = plain; kind = plainKind }
            } else if (f.endsWith(".dart", ignoreCase = true)) {
                var d = parent(f)
                while (true) {
                    if (exists(join(d, "pubspec.yaml"))) { found = d.ifEmpty { "." }; kind = "flutter"; break }
                    if (d.isEmpty()) break
                    d = parent(d)
                }
            } else if (Regex("""\.(tsx?|vue)$""", RegexOption.IGNORE_CASE).containsMatchIn(f) && !f.endsWith(".d.ts")) {
                var d = parent(f)
                while (true) {
                    if (exists(join(d, "tsconfig.json"))) { found = d.ifEmpty { "." }; kind = "tsc"; break }
                    if (d.isEmpty()) break
                    d = parent(d)
                }
            }
            if (kind.isEmpty()) continue
            out.getOrPut("$kind:$found") { Target(kind, found, mutableListOf()) }.files += f
        }
        return out.values.toList()
    }

    fun parse(kind: String, output: String, dir: String, rootAbs: String): List<BuildError> {
        val r = rootAbs.replace('\\', '/').trimEnd('/')
        fun norm(p: String): String {
            var f = p.trim().removePrefix("file://").replace('\\', '/')
            if (f.lowercase().startsWith(r.lowercase() + "/")) f = f.substring(r.length + 1)
            else if (!Regex("""^([a-zA-Z]:)?/""").containsMatchIn(f) && dir.isNotEmpty() && dir != ".") f = "$dir/$f"
            return f.removePrefix("./")
        }
        val out = mutableListOf<BuildError>()
        val seen = HashSet<String>()
        fun push(file: String, line: Int, msg: String) { if (seen.add("$file:$line:${msg.take(60)}")) out += BuildError(norm(file), line, msg.trim()) }
        if (kind == "flutter") {
            Regex("""^\s*error\s+•\s+(.+?)\s+•\s+(.+?\.dart):(\d+):\d+\s+•""", RegexOption.MULTILINE).findAll(output).forEach { push(it.groupValues[2], it.groupValues[3].toInt(), it.groupValues[1]) }
            Regex("""^\s*error\s+-\s+(.+?\.dart):(\d+):\d+\s+-\s+(.+?)\s+-\s+\w+$""", RegexOption.MULTILINE).findAll(output).forEach { push(it.groupValues[1], it.groupValues[2].toInt(), it.groupValues[3]) }
            return out
        }
        if (kind == "tsc") {
            Regex("""^(.+?)\((\d+),\d+\): error (TS\d+: .+)$""", RegexOption.MULTILINE).findAll(output).forEach { push(it.groupValues[1], it.groupValues[2].toInt(), it.groupValues[3]) }
            return out
        }
        val lines = output.lines()
        for ((i, l) in lines.withIndex()) {
            Regex("""^(.+?\.java):(\d+): (?:error|오류): (.+)$""").find(l)?.let { m ->
                val extra = lines.drop(i + 1).take(3).filter { Regex("""^\s*(symbol|location|기호|위치|required|found)\s*:""", RegexOption.IGNORE_CASE).containsMatchIn(it) }.joinToString(" · ") { it.trim() }
                push(m.groupValues[1], m.groupValues[2].toInt(), m.groupValues[3] + if (extra.isNotEmpty()) " ($extra)" else "")
                return@let
            } ?: (Regex("""^e: (.+?\.kts?):(\d+):\d+ (.+)$""").find(l) ?: Regex("""^e: (?:file://)?(.+?\.kts?): \((\d+), \d+\): (.+)$""").find(l)
                ?: Regex("""^\[ERROR\] (.+?\.(?:java|kt)):\[(\d+),\d+\] (.+)$""").find(l))?.let { push(it.groupValues[1], it.groupValues[2].toInt(), it.groupValues[3]) }
        }
        return out
    }

    fun failureTail(output: String, n: Int = 6) = output.lines().map { it.trimEnd() }
        .filter { it.isNotBlank() && !Regex("""^\s*(at |> Task|BUILD FAILED in|Run with --|Get more help|\* Try|\* Get)""").containsMatchIn(it) }.takeLast(n).joinToString("\n")

    fun relevant(e: BuildError, changed: List<String>, text: (String) -> String?): Boolean {
        if (e.file in changed) return true
        val t = text(e.file) ?: return false
        return changed.any { c -> val base = c.substringAfterLast('/').substringBeforeLast('.'); base.length >= 3 && base != "index" && t.contains(base) }
    }

    data class Report(val ran: List<String>, val errors: List<BuildError>, val other: Int, val note: String, val text: String)

    fun run(root: Path, changed: List<String>, cancelled: () -> Boolean, progress: (String) -> Unit): Report {
        val ran = mutableListOf<String>(); val errors = mutableListOf<BuildError>(); var other = 0; val notes = mutableListOf<String>()
        val win = Shell.isWindows
        for (t in targets(changed) { Files.exists(root.resolve(it)) }) {
            if (cancelled()) break
            val cwd = root.resolve(t.dir)
            val cmd: List<String> = when (t.kind) {
                "gradle" -> { val w = cwd.resolve(if (win) "gradlew.bat" else "gradlew"); (if (Files.exists(w)) w.toString() else DebugRunner.which("gradle"))?.let { listOf(it, "classes", "-q", "--console=plain") } ?: emptyList() }
                "maven" -> { val w = cwd.resolve(if (win) "mvnw.cmd" else "mvnw"); (if (Files.exists(w)) w.toString() else DebugRunner.which("mvn"))?.let { listOf(it, "-q", "-DskipTests", "-B", "compile") } ?: emptyList() }
                "flutter" -> {
                    val isFlutter = Regex("""\bflutter\s*:""").containsMatchIn(runCatching { Files.readString(cwd.resolve("pubspec.yaml")) }.getOrDefault(""))
                    DebugRunner.which(if (isFlutter) "flutter" else "dart")?.let {
                        if (isFlutter) listOf(it, "analyze", "--no-pub", "--no-fatal-infos", "--no-fatal-warnings") else listOf(it, "analyze", "--fatal-infos=false", "--fatal-warnings=false")
                    } ?: emptyList()
                }
                else -> {
                    var d: Path? = cwd; var tsc: String? = null
                    while (d != null && d.startsWith(root)) { val p = d.resolve("node_modules/.bin/" + if (win) "tsc.cmd" else "tsc"); if (Files.exists(p)) { tsc = p.toString(); break }; d = d.parent }
                    tsc?.let { listOf(it, "--noEmit", "-p", cwd.toString(), "--pretty", "false") } ?: emptyList()
                }
            }
            val label = "${when (t.kind) { "tsc" -> "tsc --noEmit"; "gradle" -> "gradle classes"; "flutter" -> "flutter analyze"; else -> "mvn compile" }} (${t.dir})"
            if (cmd.isEmpty()) { notes += "$label: 실행 도구가 없어 건너뜀"; continue }
            progress("🔨 빌드 확인 중: $label …")
            val r = DebugRunner.proc(if (win && Regex("""\.(bat|cmd)$""").containsMatchIn(cmd[0])) listOf("cmd", "/c") + cmd else cmd, cwd,
                timeoutMs = if (t.kind == "tsc" || t.kind == "flutter") 240_000 else 600_000, cancelled = cancelled)
            ran += label
            if (r.timedOut) { notes += "$label: 시간 초과 (확인 못 함)"; continue }
            val errs = parse(t.kind, r.out, t.dir, root.toString())
            if (r.code != 0 && errs.isEmpty()) { notes += "$label: 실패했지만 코드 오류 위치를 찾지 못함 (의존성·환경 문제일 수 있음)\n${failureTail(r.out)}"; continue }
            for (e in errs) if (relevant(e, changed) { runCatching { Files.readString(root.resolve(it)) }.getOrNull() }) errors += e else other++
        }
        val lines = mutableListOf<String>()
        if (errors.isNotEmpty()) {
            lines += "[빌드 확인] ${ran.joinToString(", ")} → 이번 수정과 관련된 컴파일 오류 ${errors.size}개:"
            errors.take(12).forEachIndexed { i, e ->
                lines += "- ${e.file}:${e.line} ${e.message}"
                if (i < 5) runCatching { Files.readString(root.resolve(e.file)) }.getOrNull()?.let { src -> lines += DebugKit.excerpt(src, e.line, 2).lines().joinToString("\n") { "    $it" } }
            }
            if (errors.size > 12) lines += "- …${errors.size - 12}개 더"
        } else if (ran.isNotEmpty()) lines += "[빌드 확인] ${ran.joinToString(", ")} → 이번 수정 관련 컴파일 오류 없음 ✓"
        if (other > 0) lines += "(이번 수정과 무관해 보이는 기존 오류 ${other}개는 제외)"
        if (notes.isNotEmpty()) lines += notes
        return Report(ran, errors, other, notes.joinToString("\n"), lines.joinToString("\n"))
    }
}
