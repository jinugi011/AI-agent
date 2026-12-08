package com.localagent.harness

import com.localagent.WorkspaceInfo
import java.nio.file.Files
import java.nio.file.Path
import kotlin.io.path.fileSize
import kotlin.io.path.relativeTo

/** 영향 범위 분석 (VS Code impact.ts 와 같은 규칙): 파일을 고친 뒤 다른 파일이 쓰는 공개 정의
 *  (함수·메서드 시그니처, 클래스·타입, DTO 필드, API 경로, MyBatis 쿼리 id)가 바뀌거나 없어졌는지 찾는다. */
object Impact {
    /** kind: changed | removed | props (props: 컴포넌트에서 빠진 prop · stillUsed: 이 파일 안에서 아직 쓰는 것) */
    data class ChangedDef(val name: String, val kind: String, val before: String, val after: String? = null,
                          val props: List<String> = emptyList(), val stillUsed: List<String> = emptyList())

    private val GENERIC = setOf(
        "constructor", "render", "main", "init", "build", "get", "set", "run", "call", "apply", "toString", "equals", "hashCode",
        "value", "name", "id", "type", "data", "props", "state", "children", "key", "index", "item", "items", "list", "result",
        "default", "handle", "update", "create", "delete", "remove", "add", "save", "load", "close", "open", "start", "stop",
        "onClick", "onChange", "setUp", "tearDown", "test", "it", "describe", "if", "for", "while", "switch", "catch", "return",
        "new", "this", "super", "self", "cls", "args", "kwargs", "options", "config", "params", "response", "request", "error",
    )
    private val KEYWORDS = setOf("if", "for", "while", "switch", "catch", "return", "new", "else", "do", "try", "function", "await", "typeof", "sizeof", "synchronized")

    private val R_MAPPING = Regex("""@(?:Get|Post|Put|Delete|Patch|Request)Mapping\s*\(\s*(?:value\s*=\s*|path\s*=\s*)?\{?\s*"([^"]+)"""")
    private val R_MYBATIS = Regex("""<(select|insert|update|delete|sql|resultMap)\b[^>]*\bid="(\w+)"""")
    private val R_TS_TYPE = Regex("""^(?:export )?(?:default )?(?:abstract )?(class|interface|enum|type) (\w+)""")
    private val R_TS_FUN = Regex("""^(?:export )?(?:default )?(?:async )?function\*? ?(\w+)\s*(<[^>]*>)?\s*\(([^)]*)\)?""")
    private val R_TS_ARROW = Regex("""^(?:export )?(?:const|let|var) (\w+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(([^)]*)\)|(\w+))\s*(?::[^=]+)?=>""")
    private val R_TS_HOC = Regex("""^(?:export )?(?:const|let|var) (\w+)\s*=\s*(?:React\.)?(?:memo|forwardRef|styled|create\w*)\b""")
    private val R_TS_FIELD = Regex("""^(?:readonly )?(\w+)(\?)?\s*:\s*([^;,]+)[;,]?$""")
    private val R_TS_METHOD = Regex("""^(?:public |protected |static |async |override |readonly )*(\w+)\s*(<[^>]*>)?\s*\(([^)]*)\)\s*(?::\s*[^{]+)?\{?$""")
    private val R_J_TYPE = Regex("""^(?:public |protected |internal |abstract |final |sealed |open |data |static |partial )*(class|interface|enum|record|object) (\w+)""")
    private val R_KT_FUN = Regex("""^(?:public |protected |internal |override |open |suspend |inline |operator )*fun (?:<[^>]*> )?(?:[\w.]+\.)?(\w+)\s*\(([^)]*)\)?""")
    private val R_KT_PROP = Regex("""^(?:public |protected |internal |override |open )*va[lr] (\w+)\s*:\s*([^=]+)""")
    private val R_J_METHOD = Regex("""^(?:@\w+(?:\([^)]*\))? )*(?:public |protected |static |final |abstract |synchronized |default |override |virtual |async |Future<[^>]*> )*(?:<[^>]+> )?[\w<>\[\],.? ]+? (\w+)\s*\(([^)]*)\)?\s*(?:throws [\w., ]+)?\s*[{;]?$""")
    private val R_J_FIELD = Regex("""^(?:@\w+(?:\([^)]*\))? )*(?:public |protected |static |final )*[\w<>\[\],.? ]+ (\w+)\s*(?:=[^;]*)?;$""")

    private fun defOf(line: String, ext: String, inType: Boolean): Pair<String, String>? {
        val l = line.replace(Regex("\\s+"), " ").trim()
        if (l.isEmpty() || Regex("""^(//|\*|/\*|#(?!\[)|--|<!--)""").containsMatchIn(l)) return null
        if (Regex("""^(private|fileprivate)\b""").containsMatchIn(l) || Regex("""^(?:export )?(?:const|let|var|function|def) _""").containsMatchIn(l)) return null
        R_MAPPING.find(l)?.let { return it.groupValues[1] to l }
        R_MYBATIS.find(l)?.let { return it.groupValues[2] to l.replace(Regex(">.*$"), ">") }
        fun cut(s: String, re: String) = s.replace(Regex(re), "").trim()
        when {
            ext.matches(Regex("ts|tsx|js|jsx|mjs|cjs|vue|svelte")) -> {
                R_TS_TYPE.find(l)?.let { return it.groupValues[2] to cut(l, "\\{.*$") }
                R_TS_FUN.find(l)?.let { return it.groupValues[1] to cut(l, "\\{\\s*$") }
                R_TS_ARROW.find(l)?.let { return it.groupValues[1] to (l.replace(Regex("=>.*$"), "=>").trim()) }
                R_TS_HOC.find(l)?.let { return it.groupValues[1] to l.take(160) }
                if (inType) R_TS_FIELD.find(l)?.let { return it.groupValues[1] to "${it.groupValues[1]}${it.groupValues[2]}: ${it.groupValues[3].trim()}" }
                R_TS_METHOD.find(l)?.let { if (it.groupValues[1] !in KEYWORDS) return it.groupValues[1] to cut(l, "\\{\\s*$") }
                return null
            }
            ext.matches(Regex("java|kt|kts|dart|cs|scala|groovy")) -> {
                R_J_TYPE.find(l)?.let { return it.groupValues[2] to cut(l, "\\{.*$") }
                if (ext == "kt" || ext == "kts") {
                    R_KT_FUN.find(l)?.let { return it.groupValues[1] to cut(l, "[={]\\s*$") }
                    if (inType) R_KT_PROP.find(l)?.let { return it.groupValues[1] to cut(l, "=.*$") }
                    return null
                }
                R_J_METHOD.find(l)?.let {
                    if (it.groupValues[1] !in KEYWORDS && !Regex("^(return|new|else|throw) ").containsMatchIn(l) && !l.substringBefore("(").contains("="))
                        return it.groupValues[1] to cut(l, "\\{\\s*$")
                }
                if (inType) R_J_FIELD.find(l)?.let {
                    if (!Regex("^(return|throw|import|package) ").containsMatchIn(l)) return it.groupValues[1] to l.replace(Regex("=.*$"), "").removeSuffix(";").trim()
                }
                return null
            }
            ext == "py" -> {
                Regex("""^(?:async )?def (\w+)\s*\(([^)]*)\)?""").find(l)?.let { return it.groupValues[1] to cut(l, ":\\s*$") }
                Regex("""^class (\w+)""").find(l)?.let { return it.groupValues[1] to cut(l, ":\\s*$") }
            }
            ext == "go" -> {
                Regex("""^func (?:\([^)]*\) )?(\w+)\s*\(""").find(l)?.let { if (it.groupValues[1][0].isUpperCase()) return it.groupValues[1] to cut(l, "\\{\\s*$") }
                Regex("""^type ([A-Z]\w*) """).find(l)?.let { return it.groupValues[1] to cut(l, "\\{\\s*$") }
            }
            ext == "rs" -> {
                Regex("""^pub(?:\([^)]*\))? (?:async )?fn (\w+)""").find(l)?.let { return it.groupValues[1] to cut(l, "\\{\\s*$") }
                Regex("""^pub(?:\([^)]*\))? (?:struct|enum|trait|type) (\w+)""").find(l)?.let { return it.groupValues[1] to cut(l, "\\{.*$") }
            }
            ext == "gd" -> {
                Regex("""^(?:static )?func (\w+)\s*\(""").find(l)?.let { return it.groupValues[1] to cut(l, ":\\s*$") }
                Regex("""^signal (\w+)""").find(l)?.let { return it.groupValues[1] to l }
                Regex("""^class_name (\w+)""").find(l)?.let { return it.groupValues[1] to l }
            }
        }
        return null
    }

    fun definitions(text: String, path: String): Map<String, List<String>> {
        val ext = path.substringAfterLast('.', "").lowercase()
        val out = linkedMapOf<String, MutableList<String>>()
        var depth = 0
        val typeDepths = ArrayDeque<Int>()
        val strip = Regex(""""(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`""")
        for (raw in text.split(Regex("\r?\n"))) {
            val line = raw.trim()
            val inType = typeDepths.isNotEmpty() && depth == typeDepths.last() + 1
            defOf(raw, ext, inType)?.let { (n, sig) -> if (n.length >= 3 && n !in GENERIC) out.getOrPut(n) { mutableListOf() } += sig }
            if (Regex("""\b(class|interface|record|object|enum)\b|\btype \w+\s*=\s*\{""").containsMatchIn(line)) typeDepths.addLast(depth)
            for (ch in line.replace(strip, "")) {
                if (ch == '{') depth++
                else if (ch == '}') {
                    depth = maxOf(0, depth - 1)
                    while (typeDepths.isNotEmpty() && depth <= typeDepths.last()) typeDepths.removeLast()
                }
            }
        }
        return out
    }

    // ---- React 컴포넌트 props (impact.ts componentProps 와 같은 규칙) ----

    private fun matchClose(text: String, open: Int): Int {
        val o = text[open]
        val c = when (o) { '(' -> ')'; '{' -> '}'; '<' -> '>'; else -> ']' }
        var depth = 0
        var i = open
        while (i < text.length) {
            val ch = text[i]
            if (ch == '"' || ch == '\'' || ch == '`') {
                i++
                while (i < text.length && text[i] != ch) { if (text[i] == '\\') i++; i++ }
                i++; continue
            }
            if (ch == o) depth++ else if (ch == c && --depth == 0) return i
            i++
        }
        return -1
    }

    private fun splitTop(s: String): List<String> {
        val out = mutableListOf<String>()
        var depth = 0
        val cur = StringBuilder()
        for (ch in s) {
            if (ch in "({[<") depth++ else if (ch in ")}]>") depth = maxOf(0, depth - 1)
            if ((ch == ',' || ch == ';' || ch == '\n') && depth == 0) { out += cur.toString(); cur.clear() } else cur.append(ch)
        }
        out += cur.toString()
        return out.map { it.trim() }.filter { it.isNotEmpty() }
    }

    private val R_KEY = Regex("""^(?:readonly\s+)?['"]?([A-Za-z_$][\w$]*)['"]?\s*[?:=]?""")
    private fun keysOf(body: String): List<String> = splitTop(body)
        .filterNot { it.startsWith("...") || it.startsWith("//") || it.startsWith("/*") || it.startsWith("*") }
        .mapNotNull { R_KEY.find(it)?.groupValues?.get(1) }

    private val R_TYPE = Regex("""\b(?:interface\s+(\w+)(?:<[^>]*>)?(?:\s+extends\s+[^{]+)?\s*\{|type\s+(\w+)(?:<[^>]*>)?\s*=\s*\{)""")
    private val R_FN_COMP = Regex("""\bfunction\s+([A-Z]\w*)\s*(?:<[^>(]*>)?\s*\(""")
    private val R_CONST_COMP = Regex("""\b(?:const|let|var)\s+([A-Z]\w*)\s*(:[^=]+)?=\s*(?:(?:React\.)?(?:memo|forwardRef)\s*(?:<[^>]*>)?\s*\(\s*)*(?:function\s*\w*\s*)?(?:async\s*)?(?:<[^>(]*>\s*)?\(""")
    private val R_CLASS_COMP = Regex("""\bclass\s+([A-Z]\w*)(?:<[^>]*>)?\s+extends\s+(?:React\.)?(?:Pure)?Component\s*(?:<\s*(\w+))?""")

    /** 파일 안 컴포넌트(대문자 이름) → prop 이름 집합 */
    fun componentProps(text: String, path: String): Map<String, Set<String>> {
        val out = linkedMapOf<String, MutableSet<String>>()
        if (!Regex("""\.(tsx?|jsx?|mjs|cjs)$""", RegexOption.IGNORE_CASE).containsMatchIn(path)) return out
        val src = text.replace(Regex("""/\*[\s\S]*?\*/""")) { m -> m.value.replace(Regex("[^\n]"), " ") }
            .replace(Regex("""(^|[^:'"`])//[^\n]*""")) { m -> m.groupValues[1] + " ".repeat(m.value.length - m.groupValues[1].length) }
        val types = hashMapOf<String, List<String>>()
        for (m in R_TYPE.findAll(src)) {
            val open = m.range.last
            val close = matchClose(src, open)
            if (close > open) types[m.groups[1]?.value ?: m.groupValues[2]] = keysOf(src.substring(open + 1, close))
        }
        fun add(comp: String, names: Iterable<String>) { out.getOrPut(comp) { linkedSetOf() } += names }
        fun fromParam(comp: String, param: String, annot: String) {
            val p = param.trim()
            var typeText = annot
            if (p.startsWith("{")) {
                val close = matchClose(p, 0)
                if (close > 0) { add(comp, keysOf(p.substring(1, close))); typeText += " " + p.substring(close + 1) }
            } else Regex("""^([A-Za-z_$][\w$]*)""").find(p)?.let { m ->
                val id = Regex.escape(m.groupValues[1])
                typeText += " " + p.substring(m.value.length)
                add(comp, Regex("""\b$id\??\.([A-Za-z_$][\w$]*)""").findAll(src).map { it.groupValues[1] }.toList())
                Regex("""(?:const|let|var)\s*\{([^}]*)\}\s*=\s*$id\b""").findAll(src).forEach { add(comp, keysOf(it.groupValues[1])) }
            }
            Regex(""":\s*\{""").find(typeText)?.let { m ->
                val o = m.range.last
                val c = matchClose(typeText, o)
                if (c > o) add(comp, keysOf(typeText.substring(o + 1, c)))
            }
            Regex("""\b[A-Z]\w*""").findAll(typeText).forEach { t -> types[t.value]?.let { add(comp, it) } }
            out.getOrPut(comp) { linkedSetOf() }
        }
        for (m in R_FN_COMP.findAll(src)) {
            val open = m.range.last
            val close = matchClose(src, open)
            if (close > open) fromParam(m.groupValues[1], src.substring(open + 1, close), src.substring(close + 1, minOf(src.length, close + 120)).split(Regex("[{=]"))[0])
        }
        for (m in R_CONST_COMP.findAll(src)) {
            val open = m.range.last
            val close = matchClose(src, open)
            if (close <= open) continue
            val tail = src.substring(close + 1, minOf(src.length, close + 200))
            if (!Regex("""^\s*(?::[^=]*)?=>""").containsMatchIn(tail) && !Regex("""function\s*\w*\s*\($""").containsMatchIn(src.substring(m.range.first, open + 1))) continue
            fromParam(m.groupValues[1], src.substring(open + 1, close).split(Regex(""",(?![^{}]*\})"""))[0], m.groupValues[2] + " " + tail.substringBefore("=>"))
        }
        for (m in R_CLASS_COMP.findAll(src)) {
            val names = Regex("""\bthis\.props\.([A-Za-z_$][\w$]*)""").findAll(src).map { it.groupValues[1] }.toMutableList()
            Regex("""\{([^}]*)\}\s*=\s*this\.props\b""").findAll(src).forEach { names += keysOf(it.groupValues[1]) }
            m.groups[2]?.value?.let { t -> types[t]?.let { names += it } }
            add(m.groupValues[1], names)
        }
        return out
    }

    /** 컴포넌트에서 빠진 prop (다른 파일이 <Card onClose=…> 로 넘기고 있을 수 있음) */
    fun changedProps(before: String, after: String, path: String): List<ChangedDef> {
        val a = componentProps(before, path)
        if (a.isEmpty()) return emptyList()
        val b = componentProps(after, path)
        val afterNoComments = after.replace(Regex("//[^\n]*"), "")
        return a.mapNotNull { (comp, props) ->
            val now = b[comp] ?: return@mapNotNull null
            val gone = props.filter { it !in now }
            if (gone.isEmpty()) return@mapNotNull null
            val still = gone.filter { Regex("""(?<![.\w$'"])${Regex.escape(it)}\b(?!\s*[:=](?!=))""").containsMatchIn(afterNoComments) }
            ChangedDef(comp, "props", "$comp({ ${props.joinToString(", ")} })", "$comp({ ${now.joinToString(", ")} })", gone, still)
        }
    }

    fun changedDefinitions(before: String, after: String, path: String): List<ChangedDef> {
        if (before.isEmpty() || before == after) return emptyList()
        val a = definitions(before, path)
        val b = definitions(after, path)
        val out = mutableListOf<ChangedDef>()
        for ((name, sigs) in a) {
            val now = b[name]
            if (now == null) { out += ChangedDef(name, "removed", sigs[0]); continue }
            val gone = sigs.filter { it !in now }
            if (gone.isNotEmpty() && now.size <= sigs.size) out += ChangedDef(name, "changed", gone[0], now.firstOrNull { it !in sigs } ?: now[0])
        }
        // React: prop 이 빠지면 컴포넌트 이름으로 사용처(<Card …>)를 찾게 한다 — 같은 내용의 필드/시그니처 항목은 대체
        val props = changedProps(before, after, path)
        if (props.isNotEmpty()) {
            val comps = props.map { it.name }.toSet()
            val gone = props.flatMap { it.props }.toSet()
            return (props + out.filter { !(it.name in comps && it.kind == "changed") && it.name !in gone }).take(12)
        }
        return out.take(12)
    }

    fun skipUsageFile(rel: String): Boolean =
        Regex("""\.(md|txt|lock|log|map|min\.js|snap)$""", RegexOption.IGNORE_CASE).containsMatchIn(rel) ||
            Regex("""(^|/)(node_modules|dist|build|out|target|\.git|\.gradle|coverage)/""").containsMatchIn(rel) ||
            Regex("""(package-lock|yarn\.lock|pnpm-lock)""").containsMatchIn(rel)

    /** 바뀐 정의 이름들의 사용처를 한 번에 찾는다 (파일을 한 번만 읽음) */
    fun findUsages(root: Path, names: List<String>, excludeRel: String, cancelled: () -> Boolean, perName: Int = 20): Map<String, List<String>> {
        val out = linkedMapOf<String, MutableList<String>>().apply { names.forEach { put(it, mutableListOf()) } }
        if (names.isEmpty()) return out
        val words = names.filter { it.matches(Regex("[\\w$]+")) }
        val literal = names.filter { !it.matches(Regex("[\\w$]+")) }
        val re = Regex((if (words.isNotEmpty()) listOf("\\b(" + words.joinToString("|") { Regex.escape(it) } + ")\\b") else emptyList<String>())
            .plus(literal.map { Regex.escape(it) }).joinToString("|"))
        val ex = excludeRel.replace('\\', '/').removePrefix("./")
        for (p in WorkspaceInfo.walkFiles(root, 12_000)) {
            if (cancelled()) break
            val rel = p.relativeTo(root).joinToString("/")
            if (rel == ex || skipUsageFile(rel)) continue
            if (runCatching { p.fileSize() }.getOrDefault(Long.MAX_VALUE) > 1_000_000) continue
            val bytes = runCatching { Files.readAllBytes(p) }.getOrNull() ?: continue
            if (bytes.take(4000).any { it == 0.toByte() }) continue
            val text = bytes.decodeToString()
            if (!re.containsMatchIn(text)) continue
            text.split(Regex("\r?\n")).forEachIndexed { i, line ->
                re.findAll(line).map { m -> m.groups[1]?.value ?: literal.firstOrNull { it == m.value } ?: m.value }.toSet().forEach { n ->
                    out[n]?.let { if (it.size < perName) it += "$rel:${i + 1}: ${line.trim().take(200)}" }
                }
            }
        }
        return out
    }

    fun note(path: String, defs: List<ChangedDef>, usages: Map<String, List<String>>): String {
        val lines = mutableListOf<String>()
        var files = 0
        for (d in defs) {
            val u = usages[d.name].orEmpty()
            if (d.kind == "props") {
                if (u.isEmpty() && d.stillUsed.isEmpty()) continue
                files += u.map { it.substringBefore(':') }.toSet().size
                val ps = d.props.joinToString(", ")
                lines += "- 컴포넌트 `${d.name}` 에서 prop 제거/이름 변경: $ps" +
                    (if (u.isNotEmpty()) " → 아래 <${d.name} …> 에서 $ps 를 넘기는 부분을 지우거나 새 이름으로 바꾸고, 그 값에만 쓰이던 상태·핸들러도 정리하세요" else "")
                if (d.stillUsed.isNotEmpty()) lines += "    ⚠ $path 안에서 아직 ${d.stillUsed.joinToString(", ")} 를 씁니다 → 정의되지 않은 변수 오류가 납니다. 그 사용도 함께 고치세요"
            } else {
                if (u.isEmpty()) continue
                files += u.map { it.substringBefore(':') }.toSet().size
                lines += if (d.kind == "removed") "- 삭제/이름 변경됨: `${d.before}`" else "- 바뀜: `${d.before}`  →  `${d.after}`"
            }
            u.take(8).forEach { lines += "    " + (if (it.length > 220) it.take(220) + "…" else it) }
            if (u.size > 8) lines += "    …외 ${u.size - 8}곳"
        }
        if (lines.isEmpty()) return ""
        return "[영향 범위] $path 에서 다른 파일이 쓰는 정의가 바뀌었습니다 (사용처 ${files}개 파일):\n${lines.joinToString("\n")}\n" +
            "→ 위 호출부·참조가 새 정의(인자 개수·타입·이름·반환값·경로)와 맞는지 확인하고, 안 맞으면 같은 작업 안에서 함께 고치세요. " +
            "의도치 않게 바꾼 것이면 원래 시그니처를 유지하세요(새 인자는 선택값으로). 다 맞으면 그 이유를 한 줄로 말하세요."
    }
}
