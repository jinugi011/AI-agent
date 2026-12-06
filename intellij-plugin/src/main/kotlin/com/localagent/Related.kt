package com.localagent

import java.io.File
import java.nio.file.Files
import java.nio.file.Path
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter

/** 관련 코드 묶음 · 수정 후 내용 표시 · 위험 명령 전 자동 백업 (VS Code related.ts · tools.ts 와 같은 규칙) */
object Related {
    data class ImportRef(val kind: String, val target: String, val names: List<String>)
    data class Part(val file: String, val sigs: List<String>)

    private val TS_EXT = Regex("""\.(tsx?|jsx?|mjs|cjs|vue|svelte)$""", RegexOption.IGNORE_CASE)
    private val JVM_EXT = Regex("""\.(java|kt|kts)$""", RegexOption.IGNORE_CASE)
    private val TS_IMPORT = Regex("""\bimport\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]|\bimport\s+['"]([^'"]+)['"]|\brequire\(\s*['"]([^'"]+)['"]\s*\)|\bimport\(\s*['"]([^'"]+)['"]\s*\)""")
    private val CODE_EXT = Regex("""\.(ts|tsx|js|jsx|mjs|vue|svelte|java|kt)$""")

    private fun normalize(p: String): String {
        val out = ArrayDeque<String>()
        for (seg in p.split('/')) when (seg) {
            "", "." -> {}
            ".." -> if (out.isNotEmpty()) out.removeLast()
            else -> out.addLast(seg)
        }
        return out.joinToString("/")
    }

    private fun dirname(p: String) = p.substringBeforeLast('/', "")
    private fun basename(p: String) = p.substringAfterLast('/')

    private fun tsNames(clause: String): List<String> {
        val c = clause.replace(Regex("\\s+"), " ").trim()
        val out = mutableListOf<String>()
        Regex("""^([\w$]+)\s*(?:,|$)""").find(c)?.let { out.add(it.groupValues[1]) }
        Regex("""\*\s+as\s+([\w$]+)""").find(c)?.let { out.add(it.groupValues[1]) }
        Regex("""\{([^}]*)\}""").find(c)?.let { m ->
            m.groupValues[1].split(',').forEach { part ->
                val n = part.trim().removePrefix("type ").split(Regex("\\s+as\\s+"))[0].trim()
                if (n.isNotEmpty()) out.add(n)
            }
        }
        return out
    }

    fun importRefs(text: String, relPath: String): List<ImportRef> {
        val rel = relPath.replace('\\', '/')
        val out = mutableListOf<ImportRef>()
        if (TS_EXT.containsMatchIn(rel)) {
            for (m in TS_IMPORT.findAll(text)) {
                val g = m.groupValues
                val spec = listOf(g[2], g[3], g[4], g[5]).firstOrNull { it.isNotEmpty() } ?: continue
                val target = when {
                    spec.startsWith(".") -> normalize(if (dirname(rel).isEmpty()) spec else "${dirname(rel)}/$spec")
                    spec.startsWith("@/") || spec.startsWith("~/") -> {
                        val i = rel.indexOf("src/")
                        (if (i >= 0) rel.substring(0, i + 4) else "src/") + spec.substring(2)
                    }
                    else -> continue
                }
                if (Regex("""\.(css|scss|less|sass|svg|png|jpe?g|gif|webp|json)$""", RegexOption.IGNORE_CASE).containsMatchIn(target)) continue
                out.add(ImportRef("rel", target, if (g[1].isNotEmpty()) tsNames(g[1]) else emptyList()))
            }
        } else if (JVM_EXT.containsMatchIn(rel)) {
            val pkg = Regex("""^\s*package\s+([\w.]+)""", RegexOption.MULTILINE).find(text)?.groupValues?.get(1) ?: ""
            val company = pkg.split('.').take(2).joinToString(".")
            if (company.isEmpty() || !company.contains('.')) return out
            for (m in Regex("""^\s*import\s+(?:static\s+)?([\w.]+?)(?:\.\*)?\s*;?\s*$""", RegexOption.MULTILINE).findAll(text)) {
                val full = m.groupValues[1]
                if (!full.startsWith("$company.")) continue
                val parts = full.split('.')
                val clsIdx = parts.indexOfFirst { it.firstOrNull()?.isUpperCase() == true }
                val cls = if (clsIdx >= 0) parts.take(clsIdx + 1) else parts
                out.add(ImportRef("pkg", cls.joinToString("/"), listOf(cls.last())))
            }
        }
        return out.distinctBy { it.target }.take(25)
    }

    fun candidateFiles(ref: ImportRef): List<String> {
        if (ref.kind == "pkg") return emptyList()
        val t = ref.target
        if (TS_EXT.containsMatchIn(t)) return listOf(t)
        return listOf(".ts", ".tsx", ".js", ".jsx", ".vue", "/index.ts", "/index.tsx", "/index.js", ".mjs").map { t + it }
    }

    fun usersPattern(relPath: String): Regex {
        val rel = relPath.replace('\\', '/')
        var base = basename(rel).substringBeforeLast('.')
        if (base == "index") base = basename(dirname(rel))
        val esc = Regex.escape(base)
        return if (JVM_EXT.containsMatchIn(rel)) Regex("""^\s*import\s+[\w.]*\b$esc\b""")
        else Regex("""(from|import|require\()\s*\(?\s*['"][^'"]*/$esc(\.[a-z]+)?['"]""")
    }

    fun testNames(relPath: String): List<String> {
        val base = basename(relPath.replace('\\', '/')).substringBeforeLast('.')
        if (base.length < 3) return emptyList()
        return if (JVM_EXT.containsMatchIn(relPath)) listOf("${base}Test.java", "${base}Test.kt", "${base}Tests.java", "${base}Tests.kt")
        else listOf("ts", "tsx", "js", "jsx").flatMap { listOf("$base.test.$it", "$base.spec.$it") }
    }

    fun brief(relPath: String, uses: List<Part>, users: List<String>, tests: List<String>, maxChars: Int = 3500): String {
        if (uses.isEmpty() && users.isEmpty() && tests.isEmpty()) return ""
        val lines = mutableListOf("[관련 코드] $relPath 와 연결된 프로젝트 코드 (자동 수집 · 고치기 전에 확인)")
        if (uses.isNotEmpty()) {
            lines.add("■ 이 파일이 쓰는 정의 (실제 시그니처 — 추측하지 말고 이대로 호출):")
            for (u in uses) {
                if (u.sigs.isEmpty()) continue
                lines.add("  ${u.file}")
                u.sigs.take(8).forEach { s -> lines.add("    ${if (s.length > 220) s.take(220) + "…" else s}") }
            }
        }
        if (users.isNotEmpty()) {
            lines.add("■ 이 파일을 쓰는 곳 ${users.size}건 (공개 함수·props·필드를 바꾸면 여기도 맞춰야 함):")
            users.take(12).forEach { u -> lines.add("  ${if (u.length > 200) u.take(200) + "…" else u}") }
        }
        if (tests.isNotEmpty()) lines.add("■ 테스트: ${tests.take(4).joinToString(", ")} (고친 뒤 RUN 으로 확인)")
        val out = lines.joinToString("\n")
        return if (out.length > maxChars) out.take(maxChars) + "\n  …(생략)" else out
    }

    /** EDIT 결과로 보여 줄 줄 범위 (0부터, 양끝 포함 · 겹치면 합침 · 최대 maxLines 줄). after 는 \n 줄바꿈. */
    private fun regionRanges(after: String, replaces: List<String>, context: Int, maxLines: Int): List<IntArray> {
        val lines = after.split("\n")
        val ranges = mutableListOf<IntArray>()
        for (rep in replaces) {
            val r = rep.replace("\r\n", "\n").removeSuffix("\n")
            if (r.isBlank()) continue
            val idx = after.indexOf(r)
            if (idx < 0) continue
            val start = after.substring(0, idx).count { it == '\n' }
            val end = start + r.count { it == '\n' }
            ranges.add(intArrayOf(maxOf(0, start - context), minOf(lines.size - 1, end + context)))
        }
        ranges.sortBy { it[0] }
        val merged = mutableListOf<IntArray>()
        for (r in ranges) {
            val last = merged.lastOrNull()
            if (last != null && r[0] <= last[1] + 1) last[1] = maxOf(last[1], r[1]) else merged.add(r.copyOf())
        }
        val out = mutableListOf<IntArray>()
        var used = 0
        for (r in merged) {
            if (used >= maxLines) break
            val e = minOf(r[1], r[0] + (maxLines - used) - 1)
            out.add(intArrayOf(r[0], e))
            used += e - r[0] + 1
        }
        return out
    }

    fun editedRegions(after: String, replaces: List<String>, context: Int = 2, maxLines: Int = 80): String {
        val text = after.replace("\r\n", "\n")
        val lines = text.split("\n")
        val ranges = regionRanges(text, replaces, context, maxLines)
        if (ranges.isEmpty()) return ""
        val out = mutableListOf<String>()
        for (r in ranges) {
            if (out.isNotEmpty()) out.add("  ⋮")
            for (i in r[0]..r[1]) out.add("${(i + 1).toString().padStart(5)}| ${lines[i]}")
        }
        if (ranges.sumOf { it[1] - it[0] + 1 } >= maxLines) out.add("  …(생략)")
        return "\n[수정 후 실제 내용 — 이어서 고칠 때 이 원문으로 SEARCH]\n${out.joinToString("\n")}"
    }

    /** editedRegions 가 보여 준 구간의 글자 위치 (\n 기준) — 수정 직후 그 구간은 READ 한 것으로 쳐서 바로 이어서 EDIT 할 수 있게 한다. */
    fun editedSpans(after: String, replaces: List<String>, context: Int = 2, maxLines: Int = 80): List<Protocol.ReadSpan> {
        val text = after.replace("\r\n", "\n")
        val lines = text.split("\n")
        val offs = IntArray(lines.size)
        for (i in 1 until lines.size) offs[i] = offs[i - 1] + lines[i - 1].length + 1
        return regionRanges(text, replaces, context, maxLines).map { Protocol.ReadSpan(offs[it[0]], offs[it[1]] + lines[it[1]].length) }
    }

    /** READ 한 파일과 연결된 코드 → (모델에 붙일 묶음, 연결 파일 목록) */
    fun collect(root: Path, relPath: String, text: String, cancelled: () -> Boolean): Pair<String, List<String>> {
        val rel = relPath.replace('\\', '/').removePrefix("./")
        val files = mutableListOf<String>()
        val uses = mutableListOf<Part>()
        val code = WorkspaceInfo.walkFiles(root, 20000) { CODE_EXT.containsMatchIn(it.fileName.toString()) }
        val relOf = { p: Path -> root.relativize(p).toString().replace('\\', '/') }
        for (ref in importRefs(text, rel)) {
            if (cancelled() || uses.size >= 8) break
            val file = if (ref.kind == "rel") candidateFiles(ref).firstOrNull { Files.isRegularFile(root.resolve(it)) } ?: continue
            else code.map(relOf).firstOrNull { it.endsWith("${ref.target}.java") || it.endsWith("${ref.target}.kt") } ?: continue
            val body = runCatching { Files.readString(root.resolve(file)) }.getOrNull() ?: continue
            val defs = Impact.definitions(body, file)
            var sigs = if (ref.kind == "rel") ref.names.flatMap { defs[it] ?: emptyList() } else emptyList()
            if (sigs.isEmpty()) sigs = defs.values.flatten().take(8)
            files.add(file)
            if (sigs.isNotEmpty()) uses.add(Part(file, sigs.distinct()))
        }
        var base = basename(rel).substringBeforeLast('.')
        if (base == "index") base = basename(dirname(rel))
        val re = usersPattern(rel)
        val users = mutableListOf<String>()
        for (p in code) {
            if (cancelled() || users.size >= 20) break
            val r = relOf(p)
            if (r == rel) continue
            val t = runCatching { if (Files.size(p) > 800_000) null else Files.readString(p) }.getOrNull() ?: continue
            if (!t.contains(base)) continue
            t.lines().withIndex().firstOrNull { re.containsMatchIn(it.value) }?.let { users.add("$r:${it.index + 1}: ${it.value.trim()}"); files.add(r) }
        }
        val names = testNames(rel).toSet()
        val tests = code.filter { it.fileName.toString() in names }.map(relOf).take(3)
        files.addAll(tests)
        return brief(rel, uses, users, tests) to files.distinct()
    }

    // ---- 되돌릴 수 없는 명령 전 자동 백업 ----
    private val BACKUP_SKIP = Regex("""(^|/)(node_modules|\.git|dist|build|target|out|bin|obj|\.gradle|\.next|\.nuxt|\.venv|venv|__pycache__|\.dart_tool|Pods|coverage)/""")
    private const val BACKUP_MAX_BYTES = 500L * 1024 * 1024

    fun backupRoot(): String = File(System.getProperty("user.home"), ".yang-coding/backups").path

    /** git 명령을 실행해 출력 (실패 시 null) */
    private fun git(root: Path, vararg args: String): String? = runCatching {
        val p = ProcessBuilder(listOf("git") + args).directory(root.toFile()).redirectError(ProcessBuilder.Redirect.DISCARD).start()
        val out = p.inputStream.bufferedReader().readText()
        if (p.waitFor() == 0) out else null
    }.getOrNull()

    fun backupWorktree(root: Path, repoName: String, command: String): String {
        val list = git(root, "ls-files", "-m", "-o", "--exclude-standard") ?: return "git 저장소가 아니라 자동 백업을 하지 못했습니다."
        val rels = list.lines().map { it.trim() }.filter { it.isNotEmpty() }.toMutableList()
        if (AgentWorkflow.cleansIgnored(command)) git(root, "ls-files", "-o", "-i", "--exclude-standard")?.lines()?.map { it.trim() }?.filter { it.isNotEmpty() }?.let { rels.addAll(it) }
        val stamp = LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH-mm-ss"))
        val dir = File(backupRoot(), "${repoName.ifBlank { root.fileName.toString() }.replace(Regex("[^\\w.-]"), "_")}/$stamp")
        var files = 0
        var bytes = 0L
        var skipped = 0
        for (rel in rels.distinct().filterNot { BACKUP_SKIP.containsMatchIn(it) }) {
            val src = root.resolve(rel).toFile()
            if (!src.isFile) continue
            if (bytes + src.length() > BACKUP_MAX_BYTES) { skipped++; continue }
            runCatching {
                val dst = File(dir, rel)
                dst.parentFile.mkdirs()
                src.copyTo(dst, overwrite = true)
                files++
                bytes += src.length()
            }
        }
        dir.mkdirs()
        git(root, "diff", "HEAD")?.takeIf { it.isNotBlank() }?.let { File(dir, "changes.patch").writeText(it) }
        File(dir, "COMMAND.txt").writeText("${LocalDateTime.now()}\n작업 폴더: $root\n명령: $command\n")
        return if (files > 0) "커밋하지 않은 파일 ${files}개(${"%.1f".format(bytes / 1024.0 / 1024.0)}MB)를 ${dir.path} 에 백업했습니다${if (skipped > 0) " (500MB 초과로 ${skipped}개 제외)" else ""}. 복구: 그 폴더의 파일을 작업 폴더로 복사."
        else "커밋하지 않은 파일이 없어 백업할 것이 없었습니다 (기록: ${dir.path})."
    }
}
