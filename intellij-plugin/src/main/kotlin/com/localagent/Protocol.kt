package com.localagent

/**
 * 모델 ↔ 에이전트 도구 호출 프로토콜 (VS Code 확장 protocol.ts 와 동일한 규칙).
 * IntelliJ 의존성이 없어 단위 테스트 가능.
 */
sealed class ToolCall {
    data class Read(val path: String, val start: Int? = null, val end: Int? = null) : ToolCall()
    data class ListFiles(val pattern: String) : ToolCall()
    data class Grep(
        val pattern: String,
        val scope: String? = null,
        val ignoreCase: Boolean = false,
        val word: Boolean = false,
        val filesOnly: Boolean = false,
        val context: Int? = null,
    ) : ToolCall()
    data class Find(val query: String) : ToolCall()
    data class Outline(val path: String) : ToolCall()
    data class Symbol(val name: String) : ToolCall()
    data class Refs(val target: String) : ToolCall()
    data class Search(val query: String) : ToolCall()
    data class Write(val path: String, val content: String) : ToolCall()
    data class Edit(val path: String, val blocks: List<SearchReplace>, val start: Int? = null, val end: Int? = null) : ToolCall()
    data class Run(val command: String) : ToolCall()
    data class Rule(val scope: String, val text: String) : ToolCall()
    data class Model(val action: String, val arg: String) : ToolCall()
    data class Analyze(val path: String) : ToolCall()
    object Check : ToolCall()
    data class Test(val targets: List<String>) : ToolCall()
    data class Play(val req: PlayRequest) : ToolCall()
    data class Delete(val path: String) : ToolCall()
    data class Move(val from: String, val to: String) : ToolCall()
    data class Mkdir(val path: String) : ToolCall()

    val kind: String
        get() = when (this) {
            is Read -> "read"; is ListFiles -> "list"; is Grep -> "grep"; is Search -> "search"
            is Find -> "find"; is Outline -> "outline"; is Symbol -> "symbol"; is Refs -> "refs"
            is Write -> "write"; is Edit -> "edit"; is Run -> "run"; is Rule -> "rule"
            is Model -> "model"; is Analyze -> "analyze"
            is Check -> "check"; is Test -> "test"; is Play -> "play"
            is Delete -> "delete"; is Move -> "move"; is Mkdir -> "mkdir"
        }

    val readOnly: Boolean get() = this is Read || this is ListFiles || this is Grep || this is Find || this is Outline ||
        this is Symbol || this is Refs || this is Search || this is Check
}

data class SearchReplace(val search: String, val replace: String)

data class EditResult(val content: String, val applied: Int, val failed: List<String>)

object Protocol {
    fun toolDocs(includePlay: Boolean = true): String {
        val parts = mutableListOf(
            """## 도구 (필요할 때만, 한 응답에 여러 개 가능)
도구 블록은 줄 맨 앞에서 시작한다. 결과는 다음 메시지로 돌려준다. 도구 없이 답하면 대화 턴이 끝난다.

<<<READ path/to/file>>>            파일 읽기 · 줄 번호 포함 (부분: <<<READ path:120-200>>>)
<<<OUTLINE path/to/file>>>         파일의 클래스·함수·스타일 키 목차와 줄 번호만 빠르게 보기 (큰 파일 탐색용)
<<<FIND 키워드>>>                   파일명·경로 퍼지 검색 (정확한 경로를 모를 때 · 예: <<<FIND PTW2011>>>)
<<<SYMBOL 심볼이름>>>               IDE 인덱스로 함수·클래스·변수·스타일 키 정의 위치 찾기
<<<REFS 파일:줄 또는 심볼이름>>>     IDE 인덱스로 해당 심볼의 모든 사용처(참조) 찾기
<<<LIST src/**/*.kt>>>             파일 찾기 (glob)
<<<LIST src/main>>>                 폴더 한 단계 보기 (폴더는 / 로 끝남 · LIST . = 최상위)
<<<GREP 정규식>>>                    워크스페이스 텍스트 검색 (-i 대소문자 무시 · -w 단어 · -l 파일명만 · -C 2 문맥줄)
<<<GREP src/components :: 정규식>>>  특정 파일 또는 폴더에서 검색 (<<<GREP -i "패턴" 폴더/>>> 형식도 지원)
<<<SEARCH 자연어 질의>>>             서버 색인에서 관련 코드 검색 (FIND·GREP 로 못 찾을 때)
<<<FILE path/to/file
전체 파일 내용
FILE>>>                            파일 생성/전체 교체 (새 파일 또는 작은 파일)
<<<EDIT path/to/file               (줄 범위 힌트 가능: <<<EDIT path:100-140)
<<<<<<< SEARCH
기존 코드 (READ 의 '줄번호| ' 접두어 없이 원문 그대로, 고유해야 함)
=======
바꿀 코드
>>>>>>> REPLACE
EDIT>>>                            부분 수정 (큰 파일은 반드시 EDIT 사용, SEARCH/REPLACE 쌍 여러 개 가능)
<<<TEST>>>                          프로젝트 테스트 실행 → 통과 수 · 실패한 테스트 이름·파일:줄·오류만 정리해 돌려줌 (승인 필요)
<<<TEST test/a_test.dart lib/b.dart>>>  지정한 테스트 파일만 (소스 파일을 주면 짝 테스트) · flutter/dart · jest/vitest · pytest · gradle · maven · go · cargo
                                   (테스트는 RUN 대신 TEST 로 · 실패하면 테스트가 아니라 코드를 고친다)
<<<RUN 셸 명령>>>                    터미널 명령 실행 (빌드, 패키지 설치, git 등. 사용자 승인 필요. Windows 는 PowerShell)
<<<DELETE path>>>                   파일·폴더 삭제 (승인 필요 · 파일은 /undo 로 복구, 폴더는 휴지통)
<<<MOVE 원래경로 -> 새경로>>>         파일·폴더 이동/이름 바꾸기 (승인 필요 · /undo 가능)
<<<MKDIR path>>>                    폴더 만들기
(파일 삭제·이동·폴더 생성은 RUN 의 rm/mv/mkdir 대신 위 도구를 쓴다: Windows·macOS 모두 동작)
<<<RULE global|project
규칙 한 문장
RULE>>>                            사용자가 직접 "앞으로 ~하지 마/항상 ~해"처럼 규칙을 말했을 때만 규칙 추가를 제안 (사용자가 승인해야 저장).
                                   스스로 판단해 규칙을 만들지 않는다. 범위: global(모든 프로젝트) | project(이 프로젝트)
<<<MODEL status|start|stop>>>        로컬 엔진 상태·시작·중지
<<<ANALYZE>>>                       프로젝트 전체 분석: 코드·문서를 서버에 색인하고 코딩 스타일·아키텍처 문서를 새로 만든다 (승인 필요, 1~3분).""",
        )
        if (includePlay) parts += DebugKit.PLAY_DOC
        return parts.joinToString("\n")
    }

    val TOOL_DOCS = toolDocs()

    private val SIMPLE_RE = Regex("""^<<<(READ|LIST|GREP|FIND|OUTLINE|SYMBOL|REFS|SEARCH|RUN|MODEL|ANALYZE|CHECK|TEST|PLAY|DELETE|MOVE|MKDIR)(?:[ \t]+([^\n]*?))?>>>[ \t]*$""", RegexOption.MULTILINE)
    private val FILE_RE = Regex("""^[ \t]*<<<FILE[ \t]+([^\n>]+?)[ \t]*\n([\s\S]*?)\n?^[ \t]*FILE>>>""", RegexOption.MULTILINE)
    private val EDIT_RE = Regex("""^[ \t]*<<<EDIT[ \t]+([^\n>]+?)[ \t]*\n([\s\S]*?)\n?^[ \t]*EDIT>>>""", RegexOption.MULTILINE)
    private val RULE_RE = Regex("""^<<<RULE[ \t]*([^\n]*)\n([\s\S]*?)\n?^RULE>>>""", RegexOption.MULTILINE)


    private val SR_RE = Regex("""<<<<<<< SEARCH\n([\s\S]*?)\n?=======\n([\s\S]*?)\n?>>>>>>> REPLACE""")
    private val RANGE_RE = Regex("""^(.*?):(\d+)-(\d+)$""")

    private fun cleanPath(p: String) = p.trim().trim('"', '\'', '`').removePrefix("./")

    private val PATH_LIKE_RE = Regex("""(?:^[\w.-]+/|/[\w.-]*$|\.(?:tsx?|jsx?|mjs|cjs|java|kts?|py|xml|properties|json|ya?ml|vue|svelte|css|scss|less|html?|jsp|md|rs|go|dart|sql|sh|gradle|toml)$)""", RegexOption.IGNORE_CASE)

    /** GREP 인자 파싱 (VS Code parseGrepArg 와 동일 규칙): scope :: pattern, -i/-w/-l/-C, 따옴표, 뒤 경로, BRE \| 정규화 */
    fun parseGrepArg(raw: String): ToolCall.Grep {
        var scope: String? = null
        var rest = raw.trim()
        val sep = rest.indexOf(" :: ")
        if (sep >= 0) {
            scope = cleanPath(rest.substring(0, sep))
            rest = rest.substring(sep + 4).trim()
        }
        var ignoreCase = false
        var word = false
        var filesOnly = false
        var context: Int? = null

        while (rest.startsWith("-")) {
            val mC = Regex("""^-(?:C|-context)(?:=|\s*)(\d+)(?:\s+|$)""").find(rest)
            if (mC != null) {
                context = mC.groupValues[1].toInt().coerceIn(0, 5)
                rest = rest.substring(mC.value.length).trim()
                continue
            }
            val mLong = Regex("""^--(ignore-case|word-regexp|files-with-matches|line-number|extended-regexp|fixed-strings|recursive|no-heading|color=\S+)(?:\s+|$)""").find(rest)
            if (mLong != null) {
                when (mLong.groupValues[1]) {
                    "ignore-case" -> ignoreCase = true
                    "word-regexp" -> word = true
                    "files-with-matches" -> filesOnly = true
                }
                rest = rest.substring(mLong.value.length).trim()
                continue
            }
            val mShort = Regex("""^-([iwlnrREHF]+)(?:\s+|$)""").find(rest)
            if (mShort != null) {
                val f = mShort.groupValues[1]
                if ('i' in f) ignoreCase = true
                if ('w' in f) word = true
                if ('l' in f) filesOnly = true
                rest = rest.substring(mShort.value.length).trim()
                continue
            }
            val mDash = Regex("""^--\s+""").find(rest)
            if (mDash != null) {
                rest = rest.substring(mDash.value.length).trim()
                break
            }
            break
        }

        var pattern = rest
        if ((rest.startsWith('"') || rest.startsWith('\'')) && rest.length >= 2) {
            val q = rest[0]
            var i = 1
            val unesc = StringBuilder()
            var closed = false
            while (i < rest.length) {
                if (rest[i] == '\\' && i + 1 < rest.length && (rest[i + 1] == q || rest[i + 1] == '\\')) {
                    unesc.append(rest[i + 1])
                    i += 2
                    continue
                }
                if (rest[i] == q) {
                    closed = true
                    i++
                    break
                }
                unesc.append(rest[i++])
            }
            if (closed) {
                pattern = unesc.toString()
                val tail = rest.substring(i).trim()
                if (tail.isNotEmpty() && scope == null) scope = cleanPath(tail.split(Regex("\\s+")).first())
            }
        } else {
            if (pattern.startsWith('`') && pattern.endsWith('`') && pattern.length >= 2) {
                pattern = pattern.substring(1, pattern.length - 1)
            }
            if (scope == null) {
                val mTail = Regex("""^(.+?)\s+([^\s]+)$""").find(pattern)
                if (mTail != null && PATH_LIKE_RE.containsMatchIn(mTail.groupValues[2]) && !Regex("""[+^$()|]""").containsMatchIn(mTail.groupValues[2])) {
                    pattern = mTail.groupValues[1].trim().trim('"', '\'', '`')
                    scope = cleanPath(mTail.groupValues[2])
                }
            }
        }

        if (pattern.contains("\\|") && !Regex("""(?<!\\)\|""").containsMatchIn(pattern)) {
            pattern = pattern.replace("\\|", "|")
        }
        return ToolCall.Grep(pattern, scope, ignoreCase, word, filesOnly, context)
    }

    /** 응답 텍스트에서 도구 호출을 등장 순서대로 추출한다. 본문 블록 안의 태그는 무시. */
    /** 모델이 도구 블록을 엉뚱한 태그로 감싸는 경우 정리 (<tool_code> … </tool_code> 등) */
    fun normalizeToolText(text: String) = closeOpenEdits(convertNativeCalls(text).replace(Regex("</?tool_(code|call)>"), "\n"))

    private val NATIVE_RE = Regex("""<function=([\w.-]+)>([\s\S]*?)</function>""")
    private val PARAM_RE = Regex("""<parameter=([\w.-]+)>\n?([\s\S]*?)\n?</parameter>""")

    /**
     * Qwen3.x 가 학습된 원래 도구 호출 형식(<tool_call><function=이름><parameter=키>값</parameter></function>)을
     * 이 에이전트의 블록 형식으로 바꾼다 (VS Code protocol.ts 의 convertNativeCalls 와 같은 규칙).
     */
    // <tool:read>경로</tool:read> 처럼 지어낸 태그 형식 (모델이 가끔 씀)
    private val TAGCALL_RE = Regex("""<tool:(read|grep|list|find|outline|symbol|refs|search|run|delete|mkdir)>([\s\S]*?)</tool:\1>""", RegexOption.IGNORE_CASE)

    // 꺾쇠 없이 줄 하나에 쓴 조회 도구 (모델이 가끔 씀): "READ `a/b.ts`", "- READ a/b.ts", "LIST src/"
    // 예전에는 도구 호출이 없는 답으로 보고 작업이 끝났다. 블록(<<< >>>)이 하나도 없을 때만, 조회 도구만 해석 (VS Code 와 같은 규칙)
    private val BARE_RE = Regex("""^[ \t]*(?:[-*•]\s*|\d+[.)]\s*)?(READ|LIST|GREP|FIND|OUTLINE|SYMBOL|REFS)\s*:?\s+`?([^`\n]+?)`?[ \t]*$""", RegexOption.MULTILINE)

    fun convertBareCalls(text: String): String {
        if (text.contains("<<<") || text.contains("<function=")) return text
        return BARE_RE.replace(text) { m ->
            val tag = m.groupValues[1]
            val a = m.groupValues[2].trim()
            when {
                tag == "READ" && !Regex("""[\\/.]""").containsMatchIn(a) -> m.value
                tag == "READ" && Regex("""\s""").containsMatchIn(a.replace(Regex(""":\d+-\d+$"""), "")) && !Regex("""[\\/]""").containsMatchIn(a) -> m.value
                tag == "LIST" && Regex("""\s""").containsMatchIn(a) -> m.value
                else -> "<<<$tag $a>>>"
            }
        }
    }

    fun convertNativeCalls(input: String): String {
        val text = TAGCALL_RE.replace(convertBareCalls(input)) { m ->
            val a = m.groupValues[2].trim().lineSequence().first()
            if (a.isEmpty()) m.value else "\n<<<${m.groupValues[1].uppercase()} $a>>>\n"
        }
        if (!text.contains("<function=")) return text
        return NATIVE_RE.replace(text) { m ->
            val whole = m.value
            val p = PARAM_RE.findAll(m.groupValues[2]).associate { it.groupValues[1].lowercase() to it.groupValues[2] }
            fun pick(vararg keys: String) = keys.firstNotNullOfOrNull { p[it] }?.trim() ?: ""
            val name = m.groupValues[1].lowercase().replace(Regex("[-.]"), "_")
            val path = pick("path", "file_path", "file", "filename", "target_file")
            fun one(tag: String, arg: String) = if (arg.isNotEmpty()) "\n<<<$tag ${arg.lineSequence().first()}>>>\n" else whole
            fun nl(s: String) = s.removeSuffix("\n")
            when {
                Regex("^(read|read_file|view|view_file|open_file|cat)$").matches(name) -> {
                    val s0 = pick("start_line", "start", "offset"); val e0 = pick("end_line", "end")
                    one("READ", if (path.isNotEmpty() && s0.isNotEmpty() && e0.isNotEmpty()) "$path:$s0-$e0" else path)
                }
                Regex("^(list|list_files|list_dir|ls|glob|find_files)$").matches(name) -> one("LIST", pick("pattern", "glob", "path", "dir", "directory").ifEmpty { "." })
                Regex("^(find|find_by_name|fuzzy_find|locate_file)$").matches(name) -> one("FIND", pick("query", "name", "pattern", "file"))
                Regex("^(outline|file_outline|document_symbols|list_symbols)$").matches(name) -> one("OUTLINE", path)
                Regex("^(symbol|find_symbol|workspace_symbol|goto_definition|definition)$").matches(name) -> one("SYMBOL", pick("name", "symbol", "query"))
                Regex("^(refs|references|find_references|find_usages|usages)$").matches(name) -> one("REFS", pick("target", "symbol", "name", "path"))
                Regex("^(grep|search_files|grep_search|ripgrep|search_code)$").matches(name) -> {
                    val pattern = pick("pattern", "regex", "query")
                    val scope = pick("scope", "path", "dir", "directory")
                    one("GREP", if (scope.isNotEmpty() && pattern.isNotEmpty()) "$scope :: $pattern" else pattern)
                }
                Regex("^(search|semantic_search|codebase_search|vector_search)$").matches(name) -> one("SEARCH", pick("query", "q", "text"))
                Regex("^(test|run_tests?|tests)$").matches(name) -> { val t = pick("targets", "path", "paths", "file", "files").replace(Regex("[\\[\\]\"]"), " ").trim(); "\n<<<TEST${if (t.isNotEmpty()) " $t" else ""}>>>\n" }
                Regex("^(run|bash|shell|execute|execute_command|run_command|terminal|powershell)$").matches(name) -> one("RUN", pick("command", "cmd", "script"))
                Regex("^(delete|delete_file|remove|rm)$").matches(name) -> one("DELETE", path)
                Regex("^(mkdir|create_directory|make_dir)$").matches(name) -> one("MKDIR", path)
                Regex("^(move|rename|move_file|mv)$").matches(name) -> {
                    val from = pick("from", "source", "src", "old_path", "path"); val to = pick("to", "destination", "dest", "new_path")
                    if (from.isNotEmpty() && to.isNotEmpty()) "\n<<<MOVE $from -> $to>>>\n" else whole
                }
                Regex("^(write|write_file|create_file|create|save_file)$").matches(name) -> {
                    val content = p["content"] ?: p["file_text"] ?: p["text"] ?: p["code"]
                    if (path.isNotEmpty() && content != null) "\n<<<FILE $path\n${nl(content)}\nFILE>>>\n" else whole
                }
                Regex("^(edit|edit_file|str_replace|replace|replace_in_file|apply_edit|str_replace_editor)$").matches(name) -> {
                    val oldS = p["old_str"] ?: p["old_string"] ?: p["search"] ?: p["old_text"] ?: p["find"]
                    val newS = p["new_str"] ?: p["new_string"] ?: p["replace"] ?: p["new_text"] ?: p["replacement"] ?: ""
                    val content = p["content"] ?: p["file_text"]
                    when {
                        path.isNotEmpty() && oldS != null -> "\n<<<EDIT $path\n<<<<<<< SEARCH\n${nl(oldS)}\n=======\n${nl(newS)}\n>>>>>>> REPLACE\nEDIT>>>\n"
                        path.isNotEmpty() && content != null -> "\n<<<FILE $path\n${nl(content)}\nFILE>>>\n"
                        else -> whole
                    }
                }
                else -> whole
            }
        }
    }

    /** 닫는 줄 EDIT>>> 를 빠뜨린 EDIT 블록을 닫아 준다 (FILE 은 잘린 파일일 수 있어 닫지 않음) */
    fun closeOpenEdits(text: String): String {
        val out = mutableListOf<String>()
        var open = false
        for (line in text.split("\n")) {
            if (open && Regex("^<<<[A-Z]").containsMatchIn(line)) { out += "EDIT>>>"; open = false }
            if (Regex("^<<<EDIT[ \t]+\\S").containsMatchIn(line)) open = true
            else if (Regex("^EDIT>>>\\s*$").matches(line)) open = false
            out += line
        }
        if (open) out += "EDIT>>>"
        return out.joinToString("\n")
    }

    private const val FORMAT_MARK = "\u0000FORMAT\u0000"

    /** EDIT 본문의 SEARCH/REPLACE 블록을 줄 단위로 읽는다 (VS Code parseSearchReplace 와 같은 규칙, 흔한 형식 실수 허용) */
    fun parseSearchReplace(body: String): List<SearchReplace> {
        val out = mutableListOf<SearchReplace>()
        var state = 0 // 0 idle · 1 search · 2 replace
        val sea = mutableListOf<String>()
        val rep = mutableListOf<String>()
        fun close() { out += SearchReplace(sea.joinToString("\n"), rep.joinToString("\n")); sea.clear(); rep.clear(); state = 0 }
        for (line in body.split("\n")) {
            val t = line.trim()
            when {
                Regex("^<{5,9}\\s*SEARCH$").matches(t) -> {
                    if (state == 2) close() else if (state == 1) { out += SearchReplace(FORMAT_MARK + sea.joinToString("\n"), ""); sea.clear() }
                    state = 1
                }
                Regex("^={5,9}$").matches(t) && state == 1 -> state = 2
                Regex("^={5,9}$").matches(t) && state == 2 -> close() // REPLACE 대신 ======= 로 닫은 실수
                Regex("^>{5,9}\\s*REPLACE$").matches(t) -> if (state == 2) close()
                state == 1 -> sea += line
                state == 2 -> rep += line
            }
        }
        if (state == 2) close() else if (state == 1) out += SearchReplace(FORMAT_MARK + sea.joinToString("\n"), "")
        return out
    }

    fun parseToolCalls(rawText: String): List<ToolCall> {
        val text = normalizeToolText(rawText)
        val found = mutableListOf<Pair<Int, ToolCall>>()
        val bodies = listOf(FILE_RE, EDIT_RE, RULE_RE)
            .flatMap { re -> re.findAll(text).map { it.range.first to it.range.last } }
        fun insideOther(i: Int) = bodies.any { (s, e) -> i > s && i <= e }

        for (m in SIMPLE_RE.findAll(text)) {
            val tag = m.groupValues[1]
            val arg = m.groupValues[2].trim()
            if (arg.isEmpty() && tag !in setOf("CHECK", "TEST", "PLAY", "MODEL", "LIST", "ANALYZE")) continue
            val call: ToolCall = when (tag) {
                "CHECK" -> ToolCall.Check
                "TEST" -> ToolCall.Test(arg.split(Regex("[\\s,]+")).map { it.trim('"', '\'', '`') }.filter { it.isNotEmpty() }.take(12))
                "DELETE" -> ToolCall.Delete(cleanPath(arg))
                "MKDIR" -> ToolCall.Mkdir(cleanPath(arg))
                "MOVE" -> {
                    val mv = Regex("""^(.+?)\s*(?:->|→|=>)\s*(.+)$""").find(arg) ?: Regex("""^(\S+)\s+(\S+)$""").find(arg) ?: continue
                    ToolCall.Move(cleanPath(mv.groupValues[1]), cleanPath(mv.groupValues[2]))
                }
                "PLAY" -> ToolCall.Play(DebugKit.parsePlay(arg))
                "READ" -> RANGE_RE.find(arg)?.let {
                    ToolCall.Read(cleanPath(it.groupValues[1]), it.groupValues[2].toInt(), it.groupValues[3].toInt())
                } ?: ToolCall.Read(cleanPath(arg))
                "LIST" -> ToolCall.ListFiles(arg.ifEmpty { "." })
                "GREP" -> parseGrepArg(arg)
                "FIND" -> ToolCall.Find(arg.trim('"', '\'', '`').trim())
                "OUTLINE" -> ToolCall.Outline(cleanPath(arg))
                "SYMBOL" -> ToolCall.Symbol(arg.trim('"', '\'', '`').trim())
                "REFS" -> ToolCall.Refs(arg.trim('"', '\'', '`').trim())
                "SEARCH" -> ToolCall.Search(arg)
                "RUN" -> ToolCall.Run(arg)
                "ANALYZE" -> ToolCall.Analyze(if (arg.isEmpty()) "" else cleanPath(arg))
                else -> {
                    val parts = arg.split(Regex("\\s+")).filter { it.isNotEmpty() }
                    ToolCall.Model((parts.firstOrNull() ?: "status").lowercase(), parts.drop(1).joinToString(" "))
                }
            }
            found += m.range.first to call
        }
        for (m in FILE_RE.findAll(text)) found += m.range.first to ToolCall.Write(cleanPath(m.groupValues[1]), m.groupValues[2])
        for (m in EDIT_RE.findAll(text)) {
            val blocks = parseSearchReplace(m.groupValues[2])
            val head = m.groupValues[1].trim()
            val range = RANGE_RE.find(head)
            found += m.range.first to if (range != null) {
                ToolCall.Edit(cleanPath(range.groupValues[1]), blocks, range.groupValues[2].toInt(), range.groupValues[3].toInt())
            } else {
                ToolCall.Edit(cleanPath(head), blocks)
            }
        }
        for (m in RULE_RE.findAll(text)) {
            val scope = if (Regex("""^\s*global\b""", RegexOption.IGNORE_CASE).containsMatchIn(m.groupValues[1])) "global" else "project"
            if (m.groupValues[2].isNotBlank()) found += m.range.first to ToolCall.Rule(scope, m.groupValues[2].trim())
        }
        return found.filter { !insideOther(it.first) }.sortedBy { it.first }.map { it.second }
    }

    /** 채팅 표시용: 도구 블록 제거 + 스트리밍 중 미완성 블록 숨김. */
    fun stripToolBlocks(text: String): String {
        var out = normalizeToolText(text)
        for (re in listOf(FILE_RE, EDIT_RE, RULE_RE, SIMPLE_RE)) out = re.replace(out, "")
        Regex("^<<<[A-Z]*", RegexOption.MULTILINE).find(out)?.let { out = out.substring(0, it.range.first) }
        out = out.replace(Regex("<{1,3}$"), "")
        return out.replace(Regex("\n{3,}"), "\n\n").trim()
    }

    /** SEARCH/REPLACE 적용. 정확히 일치 → 줄 단위 trim 일치(들여쓰기 보정) → 빈 줄 허용 순으로 시도. */
    data class ReadSpan(val start: Int, val end: Int)
    data class ReadExcerpt(val body: String, val truncated: Boolean, val span: ReadSpan, val startLine: Int = 1, val endLine: Int = 1, val totalLines: Int = 1)

    private val LINE_PREFIX_RE = Regex("""^[ \t]*\d+\|[ ]?""")

    fun stripLinePrefix(text: String): Pair<String, Boolean> {
        val lines = text.split("\n")
        val nonEmpty = lines.filter { it.isNotBlank() }
        if (nonEmpty.isEmpty() || !nonEmpty.all { LINE_PREFIX_RE.containsMatchIn(it) }) return text to false
        return lines.joinToString("\n") { it.replaceFirst(LINE_PREFIX_RE, "") } to true
    }

    fun reindentReplace(fileLines: List<String>, matchStart: Int, searchLines: List<String>, replaceLines: List<String>): List<String> {
        val firstIdx = searchLines.indexOfFirst { it.isNotBlank() }
        if (firstIdx < 0 || matchStart + firstIdx >= fileLines.size) return replaceLines
        val fileIndent = Regex("""^([ \t]*)""").find(fileLines[matchStart + firstIdx])?.groupValues?.get(1).orEmpty()
        val searchIndent = Regex("""^([ \t]*)""").find(searchLines[firstIdx])?.groupValues?.get(1).orEmpty()
        if (fileIndent == searchIndent) return replaceLines
        return replaceLines.map { line ->
            if (line.isBlank()) line
            else if (searchIndent.isNotEmpty() && line.startsWith(searchIndent)) fileIndent + line.substring(searchIndent.length)
            else if (searchIndent.isEmpty()) fileIndent + line
            else {
                val curIndent = Regex("""^([ \t]*)""").find(line)?.groupValues?.get(1).orEmpty()
                if (curIndent.length >= searchIndent.length) fileIndent + curIndent.substring(searchIndent.length) + line.substring(curIndent.length)
                else fileIndent + line.trimStart()
            }
        }
    }

    private fun lineOffsets(source: String): IntArray {
        val list = mutableListOf(0)
        for (i in source.indices) if (source[i] == '\n') list += i + 1
        return list.toIntArray()
    }

    fun readExcerpt(original: String, start: Int = 1, end: Int? = null, limit: Int = 24_000): ReadExcerpt {
        val lines = original.replace("\r\n", "\n").split('\n')
        val first = (start - 1).coerceIn(0, lines.size)
        val offset = lines.take(first).sumOf { it.length + 1 }
        val selected = lines.subList(first, (end ?: lines.size).coerceIn(first, lines.size)).joinToString("\n")
        val body = selected.take(limit)
        val bodyLines = if (body.isEmpty()) 0 else body.count { it == '\n' } + 1
        return ReadExcerpt(body, body.length < selected.length, ReadSpan(offset, offset + body.length), first + 1, first + maxOf(1, bodyLines), lines.size)
    }

    fun applyVerifiedEdit(
        original: String,
        blocks: List<SearchReplace>,
        spans: List<ReadSpan>,
        rangeHint: IntRange? = null,
    ): EditResult {
        data class Patch(val start: Int, val end: Int, val replace: String)
        val isCrlf = original.contains("\r\n") && !original.replace("\r\n", "").contains("\n")
        val source = original.replace("\r\n", "\n")
        val srcLines = source.split("\n")
        val offs = lineOffsets(source)
        if (rangeHint != null && (rangeHint.first < 1 || rangeHint.isEmpty() || rangeHint.last > srcLines.size)) {
            return EditResult(original, 0, listOf("EDIT 줄 범위가 파일 범위를 벗어납니다."))
        }
        val lineFrom = rangeHint?.let { it.first - 1 } ?: 0
        val lineTo = rangeHint?.last ?: srcLines.size
        val hintStart = offs[lineFrom]
        val hintEnd = if (lineTo < srcLines.size) offs[lineTo] - 1 else source.length
        fun inSpans(s: Int, e: Int) = spans.any { it.start <= s && e <= it.end }

        val patches = mutableListOf<Patch>()
        val failed = mutableListOf<String>()
        for ((index, block) in blocks.withIndex()) {
            val rawSearch = block.search.replace("\r\n", "\n")
            val rawReplace = block.replace.replace("\r\n", "\n")
            if (rawSearch.startsWith(FORMAT_MARK)) {
                failed += "블록 ${index + 1}: EDIT 형식 오류 — <<<<<<< SEARCH 다음에 ======= 와 >>>>>>> REPLACE 가 있어야 합니다"
                continue
            }
            val (search, stripped) = stripLinePrefix(rawSearch)
            val replace = if (stripped) stripLinePrefix(rawReplace).first else rawReplace
            if (search.isEmpty()) {
                val start = source.length
                if (start > hintEnd || !inSpans(start, start)) {
                    failed += "블록 ${index + 1}: READ로 확인한 범위를 벗어납니다"
                    continue
                }
                val prefix = if (source.isNotEmpty() && !source.endsWith("\n")) "\n" else ""
                patches += Patch(start, start, "$prefix$replace\n")
                continue
            }

            var matchedStart = -1
            var matchedEnd = -1
            var matchedReplace = replace

            fun findExactIn(lo: Int, hi: Int): Pair<Int, Boolean> {
                val first = source.indexOf(search, lo)
                if (first < 0 || first + search.length > hi) return -1 to false
                val second = source.indexOf(search, first + 1)
                if (second >= 0 && second + search.length <= hi) return -2 to true
                return first to false
            }

            val (exact, multiple) = findExactIn(hintStart, hintEnd)
            if (exact >= 0) {
                matchedStart = exact
                matchedEnd = exact + search.length
            }
            var ambiguous = multiple

            if (matchedStart < 0 && !ambiguous) {
                val sLines = search.split("\n")
                val needle = sLines.map { it.trim() }
                fun findTrim(loLine: Int, hiLine: Int): Int {
                    var hit = -1
                    for (i in loLine..(hiLine - needle.size)) {
                        if (needle.indices.all { j -> srcLines[i + j].trim() == needle[j] }) {
                            val st = offs[i]
                            val en = offs[i + needle.size - 1] + srcLines[i + needle.size - 1].length
                            if (!inSpans(st, en)) continue
                            if (hit != -1) return -2
                            hit = i
                        }
                    }
                    return hit
                }
                val hit = findTrim(lineFrom, lineTo)
                if (hit == -2) ambiguous = true
                else if (hit >= 0) {
                    matchedStart = offs[hit]
                    matchedEnd = offs[hit + needle.size - 1] + srcLines[hit + needle.size - 1].length
                    matchedReplace = reindentReplace(srcLines, hit, sLines, replace.split("\n")).joinToString("\n")
                }
            }

            if (ambiguous) {
                failed += "블록 ${index + 1}: 여러 곳과 일치합니다. 고유한 앞뒤 줄을 포함하거나 <<<EDIT 파일:시작-끝 으로 범위를 지정하세요"
                continue
            }
            if (matchedStart < 0) {
                val snippet = closestSnippet(srcLines, search.split("\n").map { it.trim() })
                failed += "블록 ${index + 1}: 원문이 일치하지 않습니다\n$snippet"
                continue
            }
            if (!inSpans(matchedStart, matchedEnd)) {
                failed += "블록 ${index + 1}: READ로 확인한 범위를 벗어납니다"
                continue
            }
            patches += Patch(matchedStart, matchedEnd, matchedReplace)
        }
        patches.sortBy { it.start }
        if (patches.zipWithNext().any { (a, b) -> b.start < a.end || a.start == b.start }) {
            failed += "수정 범위가 겹칩니다. 하나의 블록으로 합치세요"
        }
        if (failed.isNotEmpty()) return EditResult(original, 0, failed)
        val content = StringBuilder(source)
        for (patch in patches.asReversed()) content.replace(patch.start, patch.end, patch.replace)
        val out = content.toString()
        return EditResult(if (isCrlf) out.replace("\n", "\r\n") else out, patches.size, emptyList())
    }

    fun applySearchReplace(original: String, blocks: List<SearchReplace>, rangeHint: IntRange? = null): EditResult {
        val isCrlf = original.contains("\r\n") && !original.replace("\r\n", "").contains("\n")
        var content = original.replace("\r\n", "\n")
        var applied = 0
        val failed = mutableListOf<String>()
        for ((rawS, rawR) in blocks) {
            val rawSearch = rawS.replace("\r\n", "\n")
            val rawReplace = rawR.replace("\r\n", "\n")
            if (rawSearch.startsWith(FORMAT_MARK)) {
                failed += "EDIT 형식 오류: <<<<<<< SEARCH 다음에 ======= 와 >>>>>>> REPLACE 가 있어야 합니다 (블록마다)."
                continue
            }
            val (search, stripped) = stripLinePrefix(rawSearch)
            val replace = if (stripped) stripLinePrefix(rawReplace).first else rawReplace
            if (search.isEmpty()) {
                content += (if (content.isEmpty() || content.endsWith("\n")) "" else "\n") + replace + "\n"
                applied++
                continue
            }
            // 범위 힌트가 있으면 그 안에서 먼저 유일 일치를 찾는다
            var matchedIdx = -1
            if (rangeHint != null) {
                val curLines = content.split("\n")
                val offs = lineOffsets(content)
                val lo = offs[(rangeHint.first - 1).coerceIn(0, curLines.lastIndex)]
                val hi = if (rangeHint.last < curLines.size) offs[rangeHint.last.coerceAtLeast(0)] else content.length
                val i1 = content.indexOf(search, lo)
                if (i1 >= 0 && i1 + search.length <= hi) {
                    val i2 = content.indexOf(search, i1 + 1)
                    if (i2 < 0 || i2 + search.length > hi) matchedIdx = i1
                }
            }
            if (matchedIdx >= 0) {
                content = content.substring(0, matchedIdx) + replace + content.substring(matchedIdx + search.length)
                applied++
                continue
            }
            val idx = content.indexOf(search)
            if (idx != -1) {
                if (content.indexOf(search, idx + 1) != -1) {
                    failed += "SEARCH 블록이 여러 곳과 일치합니다(고유하지 않음):\n${search.take(200)}"
                    continue
                }
                content = content.substring(0, idx) + replace + content.substring(idx + search.length)
                applied++
                continue
            }
            val lines = content.split("\n").toMutableList()
            val searchLines = search.split("\n")
            val needle = searchLines.map { it.trim() }
            val lineLo = rangeHint?.let { (it.first - 1).coerceAtLeast(0) } ?: 0
            val lineHi = rangeHint?.let { it.last.coerceAtMost(lines.size) } ?: lines.size
            fun findTrim(lo: Int, hi: Int): Int {
                var h = -1
                for (i in lo..(hi - needle.size)) {
                    if (needle.indices.all { j -> lines[i + j].trim() == needle[j] }) {
                        if (h != -1) return -2
                        h = i
                    }
                }
                return h
            }
            var hit = findTrim(lineLo, lineHi)
            if (hit == -1 && rangeHint != null) hit = findTrim(0, lines.size)
            if (hit >= 0) {
                val replLines = reindentReplace(lines, hit, searchLines, replace.split("\n"))
                repeat(needle.size) { lines.removeAt(hit) }
                lines.addAll(hit, replLines)
                content = lines.joinToString("\n")
                applied++
                continue
            }
            // 빈 줄 차이 허용: 빈 줄을 뺀 줄들로 비교해 유일하게 맞으면 그 범위를 바꾼다
            val nonEmpty = lines.mapIndexedNotNull { i, l -> if (l.isBlank()) null else l.trim() to i }
            val need2 = needle.filter { it.isNotEmpty() }
            var hit2 = -1
            if (need2.size >= 2) {
                for (i in 0..(nonEmpty.size - need2.size)) {
                    if (need2.indices.all { j -> nonEmpty[i + j].first == need2[j] }) {
                        if (hit2 != -1) { hit2 = -2; break }
                        hit2 = i
                    }
                }
            }
            if (hit2 >= 0) {
                val from = nonEmpty[hit2].second
                val to = nonEmpty[hit2 + need2.size - 1].second
                val replLines = reindentReplace(lines, from, searchLines.filter { it.isNotBlank() }, replace.split("\n"))
                repeat(to - from + 1) { lines.removeAt(from) }
                lines.addAll(from, replLines)
                content = lines.joinToString("\n")
                applied++
                continue
            }
            failed += "SEARCH 블록을 파일에서 찾지 못했습니다${if (hit == -2 || hit2 == -2) " (여러 곳과 비슷함 — 앞뒤 줄을 더 넣어 고유하게)" else ""}:\n" +
                "${search.take(200)}\n${closestSnippet(lines, needle)}"
        }
        return EditResult(if (isCrlf) content.replace("\n", "\r\n") else content, applied, failed)
    }

    /** SEARCH 가 안 맞을 때: 파일에서 가장 비슷한 부분을 줄 번호와 함께 (그 원문으로 EDIT 를 다시 하도록) */
    fun closestSnippet(lines: List<String>, needle: List<String>): String {
        val need = needle.filter { it.isNotEmpty() }
        if (need.isEmpty() || lines.isEmpty()) return ""
        val set = need.toHashSet()
        val win = maxOf(need.size, 1)
        var best = -1
        var bestScore = 0
        for (i in lines.indices) {
            var score = 0
            for (j in i until minOf(lines.size, i + win + 2)) if (lines[j].trim() in set) score++
            if (score > bestScore) { bestScore = score; best = i }
        }
        if (best < 0 || bestScore == 0) {
            val tokens = Regex("""[A-Za-z0-9_가-힣]{2,}""").findAll(need.joinToString(" ")).map { it.value.lowercase() }.distinct().toList()
            if (tokens.isNotEmpty()) {
                for (i in lines.indices) {
                    val chunk = lines.subList(i, minOf(lines.size, i + win + 2)).joinToString(" ").lowercase()
                    var score = 0
                    for (t in tokens) if (chunk.contains(t)) score += if (t.length >= 4) 2 else 1
                    if (score > bestScore) { bestScore = score; best = i }
                }
            }
        }
        if (best < 0 || bestScore == 0) return "(비슷한 부분 없음: 파일을 다시 READ 해서 실제 내용을 확인하세요)"
        val from = maxOf(0, best - 2)
        val to = minOf(lines.size, best + win + 4)
        return "파일에서 가장 비슷한 부분 (${from + 1}~${to}줄) — 이 원문을 그대로 SEARCH 에 넣어 EDIT 를 다시 하세요 (줄 번호 접두어 제외, FILE 로 전체를 다시 쓰지 말 것):\n" +
            (from until to).joinToString("\n") { "${(it + 1).toString().padStart(4)}| ${lines[it]}" }
    }

    fun lineDiffStats(before: String, after: String): Pair<Int, Int> {
        val a = if (before.isEmpty()) emptyList() else before.split("\n")
        val b = if (after.isEmpty()) emptyList() else after.split("\n")
        val count = HashMap<String, Int>()
        a.forEach { count[it] = (count[it] ?: 0) + 1 }
        var common = 0
        for (l in b) {
            val c = count[l] ?: 0
            if (c > 0) { common++; count[l] = c - 1 }
        }
        return (b.size - common) to (a.size - common)
    }

    /** 작업 로그용 한 줄 요약 (VS Code describeCall 과 동일). */
    fun describeCall(c: ToolCall): String {
        fun one(t: String, n: Int = 80): String { val l = t.lineSequence().first(); return if (l.length > n) l.take(n) + "…" else l }
        return when (c) {
            is ToolCall.Read -> "READ ${c.path}" + if (c.start != null) ":${c.start}-${c.end}" else ""
            is ToolCall.ListFiles -> "LIST ${c.pattern}"
            is ToolCall.Grep -> {
                val flags = listOfNotNull(
                    if (c.ignoreCase) "-i" else null,
                    if (c.word) "-w" else null,
                    if (c.filesOnly) "-l" else null,
                    c.context?.let { "-C $it" },
                ).joinToString(" ")
                "GREP " + (c.scope?.let { "$it :: " } ?: "") + (if (flags.isNotEmpty()) "$flags " else "") + c.pattern
            }
            is ToolCall.Find -> "FIND ${c.query}"
            is ToolCall.Outline -> "OUTLINE ${c.path}"
            is ToolCall.Symbol -> "SYMBOL ${c.name}"
            is ToolCall.Refs -> "REFS ${c.target}"
            is ToolCall.Search -> "SEARCH ${one(c.query)}"
            is ToolCall.Write -> "FILE ${c.path} (${c.content.split("\n").size}줄)"
            is ToolCall.Edit -> "EDIT ${c.path}${if (c.start != null) ":${c.start}-${c.end}" else ""} (${c.blocks.size}블록)"
            is ToolCall.Run -> "RUN ${one(c.command, 120)}"
            is ToolCall.Rule -> "RULE ${c.scope} — ${one(c.text)}"
            is ToolCall.Model -> "MODEL ${c.action}${if (c.arg.isNotEmpty()) " " + c.arg else ""}"
            is ToolCall.Analyze -> "ANALYZE ${c.path}".trim()
            is ToolCall.Check -> "CHECK"
            is ToolCall.Test -> "TEST ${c.targets.joinToString(" ")}".trim()
            is ToolCall.Delete -> "DELETE ${c.path}"
            is ToolCall.Move -> "MOVE ${c.from} -> ${c.to}"
            is ToolCall.Mkdir -> "MKDIR ${c.path}"
            is ToolCall.Play -> "PLAY ${c.req.kind}${if (c.req.target.isNotEmpty()) " " + c.req.target else ""}${if (c.req.seconds > 0) " ${c.req.seconds}초" else ""}"
        }
    }
}
