package com.localagent

/**
 * 시스템 프롬프트 고정 + 바뀐 부분만 전달 (VS Code promptDelta.ts 와 같은 규칙).
 * 엔진은 대화 앞부분이 같으면 이전 계산(KV 캐시)을 재사용한다. 시스템 프롬프트 뒤쪽의 코딩 방법·git·폴더 구조가
 * 요청마다 바뀌면 맨 앞부터 달라져 대화 전체를 다시 읽는다 (5만 토큰 ≈ 90초).
 * 같은 대화에서는 처음 시스템 프롬프트를 두고, 바뀐 '## 섹션'만 이번 사용자 메시지에 "최신 정보"로 붙인다.
 */
object PromptDelta {
    private const val SECTION_CAP = 12000

    fun sections(text: String): LinkedHashMap<String, String> {
        val out = LinkedHashMap<String, String>()
        for (p in text.split(Regex("(?m)^(?=## )"))) {
            if (p.isEmpty()) continue
            val title = if (p.startsWith("## ")) p.substring(3, p.indexOf('\n').let { if (it < 0) p.length else it }).trim() else ""
            out[title] = p.trimEnd()
        }
        return out
    }

    fun systemUpdate(prev: String, next: String): String {
        if (prev.isEmpty() || prev == next) return ""
        val a = sections(prev)
        val changed = mutableListOf<String>()
        for ((title, body) in sections(next)) {
            if (a[title] == body) continue
            val shown = if (body.length > SECTION_CAP) body.take(SECTION_CAP) + "\n…(생략)" else body
            changed += if (title.isNotEmpty()) shown else "## (기본 안내 갱신)\n$shown"
        }
        if (changed.isEmpty()) return ""
        return "(최신 프로젝트 정보 — 시스템 프롬프트의 같은 제목 섹션보다 이 내용이 최신이다. 이것을 기준으로 판단할 것)\n" +
            changed.joinToString("\n\n")
    }
}
