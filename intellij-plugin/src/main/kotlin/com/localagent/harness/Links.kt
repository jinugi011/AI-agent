package com.localagent.harness

import com.localagent.WorkspaceInfo
import java.nio.file.Files
import java.nio.file.Path

/** ① 범위: 이 파일이 쓰는 파일 · 이 파일을 쓰는 곳 · 테스트 — 요청 대상과 코드로 연결된 파일은 묻지 않고 고칠 수 있다 (VS Code links.ts 와 같은 규칙) */
object Links {
    data class ImportRef(val kind: String, val target: String, val names: List<String>)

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

    /** READ 한 파일과 코드로 연결된 프로젝트 파일 (I/O) */
    fun linkedFiles(root: Path, relPath: String, text: String, cancelled: () -> Boolean): List<String> {
        val rel = relPath.replace('\\', '/').removePrefix("./")
        val files = mutableListOf<String>()
        val code = WorkspaceInfo.walkFiles(root, 20000) { CODE_EXT.containsMatchIn(it.fileName.toString()) }
        val relOf = { p: Path -> root.relativize(p).toString().replace('\\', '/') }
        for (ref in importRefs(text, rel)) {
            if (cancelled() || files.size >= 12) break
            val file = if (ref.kind == "rel") candidateFiles(ref).firstOrNull { Files.isRegularFile(root.resolve(it)) }
            else code.map(relOf).firstOrNull { it.endsWith("${ref.target}.java") || it.endsWith("${ref.target}.kt") }
            if (file != null) files += file
        }
        var base = basename(rel).substringBeforeLast('.')
        if (base == "index") base = basename(dirname(rel))
        val re = usersPattern(rel)
        var users = 0
        for (p in code) {
            if (cancelled() || users >= 20) break
            val r = relOf(p)
            if (r == rel) continue
            val t = runCatching { if (Files.size(p) > 800_000) null else Files.readString(p) }.getOrNull() ?: continue
            if (t.contains(base) && t.lines().any { re.containsMatchIn(it) }) { files += r; users++ }
        }
        val names = testNames(rel).toSet()
        files += code.filter { it.fileName.toString() in names }.map(relOf).take(3)
        return files.distinct()
    }
}
