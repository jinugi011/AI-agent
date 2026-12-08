package com.localagent.harness

/** glob → 정규식 (harness/spec/README.md 'glob' · 서버 rules.py · VS Code glob.ts 와 같은 규칙) */
object Glob {
    fun regex(pattern: String): Regex {
        var pat = pattern.trim().replace('\\', '/')
        while (pat.startsWith("./")) pat = pat.substring(2)
        val out = StringBuilder()
        var i = 0
        while (i < pat.length) {
            when {
                pat.startsWith("**/", i) -> { out.append("(?:.*/)?"); i += 3 }
                pat.startsWith("**", i) -> { out.append(".*"); i += 2 }
                pat[i] == '*' -> { out.append("[^/]*"); i++ }
                pat[i] == '?' -> { out.append("[^/]"); i++ }
                else -> { out.append(Regex.escape(pat[i].toString())); i++ }
            }
        }
        return Regex("^$out$", RegexOption.IGNORE_CASE)
    }

    fun norm(p: String): String {
        var s = p.replace('\\', '/')
        while (s.startsWith("./")) s = s.substring(2)
        return s
    }

    fun matches(path: String, pattern: String): Boolean = regex(pattern).matches(norm(path))
}
