package com.localagent

/** 한 응답 안에서 같은 문장을 되풀이하는 퇴화 루프 감지 (VS Code repetition.ts 와 같은 규칙) */
object Repetition {
    /**
     * 한 응답 안의 반복 감지 (같은 문장·같은 몇 줄을 계속 되풀이하는 퇴화 루프). VS Code findRepetition 과 같은 규칙.
     * 끝부분에서 문장 1~6개 묶음이 연달아 times 번 이상 반복되면 첫 묶음이 끝나는 위치, 아니면 -1. 열린 FILE/EDIT 안은 검사하지 않는다.
     */
    fun find(text: String, minChars: Int = 30, times: Int = 3): Int {
        val o = maxOf(text.lastIndexOf("<<<FILE"), text.lastIndexOf("<<<EDIT"))
        if (o >= 0 && !Regex("""(?m)^(FILE|EDIT)>>>""").containsMatchIn(text.substring(o))) return -1
        val units = mutableListOf<Pair<String, Int>>()
        var start = 0
        for (i in text.indices) {
            val ch = text[i]
            val boundary = ch == '\n' || (ch in ".!?。" && i + 1 < text.length && text[i + 1].isWhitespace())
            if (!boundary) continue
            val u = text.substring(start, i + 1).replace(Regex("""\s+"""), " ").trim()
            if (u.isNotEmpty()) units.add(u to i + 1)
            start = i + 1
        }
        for (k in 1..6) {
            if (units.size < k * times) break
            val block = units.takeLast(k).map { it.first }
            if (block.joinToString(" ").length < minChars) continue
            var r = 1
            while ((r + 1) * k <= units.size && units.subList(units.size - (r + 1) * k, units.size - r * k).map { it.first } == block) r++
            if (r >= times) return units[units.size - r * k + k - 1].second
        }
        return -1
    }
}
