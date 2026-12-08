package com.localagent.harness

import com.localagent.WorkspaceInfo
import java.nio.file.Files
import java.nio.file.Path

/** ① 찾기: 스크린샷 → 대상 화면(소스) 결정 (VS Code locate.ts 와 같은 규칙) */
object Locate {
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

    /** 화면 글자 → 프로젝트 파일 검색 (I/O) */
    fun search(root: Path, labels: List<String>, cancelled: () -> Boolean): List<Candidate> {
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

    /** ① 찾기 결정 (요청·스크린샷만 보고, 파일 검색은 호출하는 쪽이 한다)
     *  - 요청에 화면 ID → 그 화면으로 고정
     *  - 스크린샷에 보이는 화면 ID 중 프로젝트에 있는 것이 하나 → 고정
     *  - 화면 글자 검색 결과: 1위가 확실하면 고정 · 애매하면 사용자에게 확인 · 없으면 모델이 사용자에게 묻고 멈추게 함 */
    sealed class Target {
        data class Lock(val screen: String, val files: List<String>, val note: String) : Target()
        data class Confirm(val screen: String, val files: List<String>, val title: String, val detail: String, val deniedNote: String, val lockedNote: String) : Target()
        data class Ask(val note: String) : Target()
        object None : Target()
    }

    fun decide(said: List<String>, shown: List<String>, labels: List<String>, candidates: List<Candidate>?): Target {
        if (said.isNotEmpty()) {
            val screen = said.joinToString(", ")
            return Target.Lock(screen, emptyList(), Spec.msg("locate.said", mapOf("screen" to screen)))
        }
        if (shown.size == 1) return Target.Lock(shown[0], emptyList(), Spec.msg("locate.shown", mapOf("screen" to shown[0])))
        if (candidates == null || labels.size < 2) return Target.None
        if (candidates.isEmpty()) return Target.Ask(Spec.msg("locate.none", mapOf("labels" to labels.take(8).joinToString(", "))))
        val text = candidatesText(candidates)
        val top = candidates[0]
        val lockedNote = Spec.msg("locate.locked", mapOf("screen" to top.screen, "candidates" to text))
        if (confident(candidates)) return Target.Lock(top.screen, top.files, lockedNote)
        return Target.Confirm(top.screen, top.files,
            Spec.msg("locate.confirm.title", mapOf("screen" to top.screen)),
            Spec.msg("locate.confirm.detail", mapOf("screen" to top.screen, "candidates" to text)),
            Spec.msg("locate.denied", mapOf("candidates" to text)), lockedNote)
    }
}
