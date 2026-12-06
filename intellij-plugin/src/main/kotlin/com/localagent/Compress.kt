package com.localagent

/** 대화 압축 (순수 로직 · VS Code compress.ts 와 같은 규칙): 예전 READ 결과 지우기 · 모델 요약으로 오래된 대화 바꾸기. */
object Compress {
    private val RESULT_HEAD = Regex("""^\[(READ|LIST|GREP|FIND|OUTLINE|SYMBOL|REFS|SEARCH|EDIT|FILE|Edit|Create|RUN|TEST|CHECK|PLAY|WEB|FETCH|DOWNLOAD|MCP|DELETE|MOVE|MKDIR|IMAGE|자동|관련|빌드|막힘|영향|화면|수정|전체|요청)\b""")

    fun splitResults(content: String): List<String> {
        val lines = content.removePrefix("[도구 결과]").removePrefix("\n").split('\n')
        val parts = mutableListOf<String>()
        var cur = mutableListOf<String>()
        for (i in lines.indices) {
            val l = lines[i]
            if (cur.isNotEmpty() && i > 0 && lines[i - 1].isEmpty() && RESULT_HEAD.containsMatchIn(l)) {
                parts.add(cur.joinToString("\n").trimEnd('\n')); cur = mutableListOf()
            }
            cur.add(l)
        }
        if (cur.isNotEmpty()) parts.add(cur.joinToString("\n").trimEnd('\n'))
        return parts
    }

    private fun readPath(p: String) = Regex("""^\[READ ([^\]\n]+?)(?::\d+-\d+)?\]""").find(p)?.groupValues?.get(1)?.trim() ?: ""
    private fun editPath(p: String) = Regex("""^\[(?:EDIT|FILE|Edit|Create) ([^\]\n]+?)\]""").find(p)?.groupValues?.get(1)?.replace(Regex("""\s+(완료|실패).*$"""), "")?.trim() ?: ""

    /** 예전 READ 결과 지우기 (뒤에서 다시 READ 했거나 수정한 파일). 반환: 줄인 글자 수 */
    fun dropStaleReads(history: MutableList<ChatMessage>, keepLast: Int = 2): Int {
        var saved = 0
        val later = HashSet<String>()
        for (i in history.indices.reversed()) {
            val m = history[i]
            if (m.role != "user" || !m.content.startsWith("[도구 결과]")) {
                if (m.role == "assistant") Regex("""(?m)^<<<(?:EDIT|FILE) ([^\n>:]+)""").findAll(m.content).forEach { later.add(it.groupValues[1].trim()) }
                continue
            }
            val parts = splitResults(m.content)
            var changed = false
            val out = parts.map { p ->
                val rp = readPath(p)
                if (rp.isNotEmpty() && rp in later && i < history.size - keepLast && p.length > 300) {
                    changed = true
                    "[READ $rp] (예전에 읽은 내용 — 뒤에서 다시 읽었거나 수정해서 생략. 지금 내용은 다시 READ)"
                } else p
            }
            for (p in parts) { val rp = readPath(p).ifEmpty { editPath(p) }; if (rp.isNotEmpty()) later.add(rp) }
            if (changed) {
                val next = "[도구 결과]\n" + out.joinToString("\n\n")
                saved += m.content.length - next.length
                history[i] = m.copy(content = next)
            }
        }
        return saved
    }

    const val SUMMARY_PROMPT = """[대화 압축 요청 — 도구를 쓰지 말고 요약만]
대화가 길어져 오래된 부분을 요약으로 바꿉니다. 지금까지의 작업을 아래 형식으로 정리하세요. 코드 전체를 옮기지 말고, 이어서 작업하는 데 꼭 필요한 사실만.
## 목표
(사용자 요청 한두 줄 — 원래 표현 그대로)
## 한 일
- 수정·생성한 파일과 무엇을 바꿨는지 (경로 포함)
## 알아낸 것
- 구조·원인·중요한 함수/클래스 이름과 위치(경로:줄), 확인한 설정 값
## 실패와 시도한 방법
- 무엇이 왜 실패했고 어떤 방법을 시도했는지 (다시 반복하지 않도록)
## 남은 일
- 다음에 할 일 순서대로
## 주의
- 사용자 선호·제약, 건드리면 안 되는 것"""

    fun rebuildWithSummary(history: List<ChatMessage>, summary: String, request: ChatMessage?, keepLast: Int = 2): MutableList<ChatMessage> {
        val clean = summary.replace(Regex("""<<<[\s\S]*?>>>"""), "").trim().take(6000)
        val head = "[이전 작업 요약 — 대화가 길어 압축함. 자세한 코드는 필요할 때 READ 로 다시 확인]\n$clean"
        var tail = if (keepLast > 0) history.takeLast(keepLast) else emptyList()
        if (request != null) { val k = tail.indexOfFirst { it === request }; if (k >= 0) tail = tail.drop(k + 1) }
        while (tail.isNotEmpty() && tail[0].role != "assistant") tail = tail.drop(1)
        val out = mutableListOf(if (request != null) ChatMessage("user", "$head\n\n${request.content}") else ChatMessage("user", head))
        if (request == null && tail.isEmpty()) out.add(ChatMessage("assistant", "요약을 확인했습니다. 이어서 진행하겠습니다."))
        out.addAll(tail)
        return out
    }

    fun chars(h: List<ChatMessage>) = h.sumOf { it.content.length }
}
