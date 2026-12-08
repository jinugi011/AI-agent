package com.localagent

/** 검색 결과 묶기 · 파일 퍼지 검색 · 아웃라인 (VS Code grepFormat.ts 와 같은 규칙) */
object GrepFormat {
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

