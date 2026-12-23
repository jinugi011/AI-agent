package com.localagent

import com.google.gson.JsonObject

/** /3d 명령: 그림이나 글로 3D 모델 만들기 (서버의 /api/model3d). VS Code 는 model3d.ts */
object Model3D {
    data class Cmd(val action: String = "make", val kind: String = "character", val upTo: String = "", val text: String = "", val bones: String = "", val detail: String = "", val texture: Int = 0, val extra: String = "")

    val IMAGES = setOf("png", "jpg", "jpeg", "webp")
    val ASSETS = setOf("fbx", "glb")
    private val ACTIONS = mapOf("상태" to "status", "status" to "status", "취소" to "cancel", "cancel" to "cancel", "뷰어" to "viewer", "viewer" to "viewer",
        "저장" to "save", "save" to "save", "그림" to "pick", "파일" to "pick", "pick" to "pick", "복사" to "copy", "copy" to "copy")
    private val UP_TO = mapOf("모델만" to "model", "정리" to "finished", "리깅" to "rigged", "동작" to "animated")
    private val STEP = mapOf("picture" to "그림", "model" to "3D·텍스처", "finished" to "정리", "rigged" to "리깅", "animated" to "동작", "copied" to "리깅·동작 복사")
    private val STATUS = mapOf("queued" to "대기 중", "preparing" to "준비 중", "running" to "만드는 중", "done" to "완료", "error" to "실패", "cancelled" to "취소됨")

    const val HELP = """**3D 모델 만들기** (Qwen4 가 꺼집니다. 다시 코딩하려면 `/model start`)
- 그림을 첨부하고 `/3d 이름` · 또는 `/3d 그림` 으로 파일 고르기
- `/3d 이름 | 도포에 금색 자수` → 그림을 글대로 다듬은 뒤 만들기
- `/3d a small red dragon toy` → 글로 만들기 (영어가 더 정확)
- 앞에 붙이는 말: `물건`(사람형이 아닌 것) · `모델만` `정리` `리깅` `동작`(어디까지) — 예) `/3d 동작 기수` · `/3d 물건 나무 상자`
- `/3d 복사` → 기존 에셋(만든 모델 · FBX · GLB)의 리깅과 동작을 만든 캐릭터에 옮기기
- `/3d 상태` · `/3d 취소` · `/3d 저장 [폴더]` 프로젝트에 GLB 저장 · `/3d 뷰어` 브라우저로 보기"""

    fun parse(arg: String): Cmd {
        val words = arg.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }.toMutableList()
        var cmd = Cmd()
        // 상태·취소·뷰어는 그 말만 있을 때만 명령으로 본다 (글로 만들기의 설명과 섞이지 않게)
        val first = ACTIONS[words.firstOrNull()?.lowercase()]
        if (first != null && (first == "save" || first == "pick" || words.size == 1)) { cmd = cmd.copy(action = first); words.removeAt(0) }
        if (cmd.action == "make" || cmd.action == "pick") {
            while (words.isNotEmpty()) {
                val w = words[0]
                cmd = if (w == "물건") cmd.copy(kind = "prop") else cmd.copy(upTo = UP_TO[w] ?: break)
                words.removeAt(0)
            }
        }
        val text = words.joinToString(" ")
        if (cmd.action == "save" || '|' !in text) return cmd.copy(text = text)
        return cmd.copy(text = text.substringBefore('|').trim(), extra = text.substringAfter('|').trim())
    }

    private fun JsonObject.text(k: String): String = get(k)?.takeIf { it.isJsonPrimitive }?.asString ?: ""
    fun id(j: JsonObject) = j.text("id")
    fun title(j: JsonObject) = j.text("title")
    fun status(j: JsonObject) = j.text("status")
    fun step(j: JsonObject) = j.text("current")
    fun active(j: JsonObject) = status(j) in setOf("queued", "preparing", "running")

    val MOVES = listOf("idle" to "대기", "walk" to "걷기", "run" to "달리기", "jump" to "점프", "punch" to "주먹", "kick" to "발차기", "dance" to "춤",
        "wave" to "손 흔들기", "sit" to "앉기", "sneak" to "살금살금", "cheer" to "환호", "roll" to "구르기", "death" to "쓰러짐")

    /** 리깅 정밀도: 값 → 표시 */
    val BONES = listOf("full" to "정밀 — 손가락 마디까지 (뼈 약 52개)", "knuckles" to "보통 — 손가락마다 1개 (약 32개)", "body" to "간단 — 손가락 없이 (약 22개)")

    /** 정밀도: 값 → 표시. hero 는 사람형만 */
    private val DETAIL = listOf("game" to "게임용 (2만 면)", "light" to "가볍게 (1만 면)", "more" to "정밀하게 (4만 면)", "high" to "고정밀 (5만 면 + 표면 다듬기)", "hero" to "얼굴 정밀 (얼굴을 따로 · 오래 걸림)")
    fun details(character: Boolean) = DETAIL.filter { character || it.first != "hero" }
    val TEXTURE = listOf(2048 to "2048 (기본)", 4096 to "4096 (선명하게)", 1024 to "1024 (가볍게)")
    fun character(j: JsonObject) = j.text("kind") != "prop"

    /** 무엇을 옮길까: 값 → 표시 */
    val COPY_MODE = listOf("rig" to "뼈대까지 — 원본과 같은 뼈 이름 · 구조 (같은 게임 애니메이터에 쓸 때)", "motion" to "동작만 — 이 모델의 뼈대는 그대로")

    private fun missing(j: JsonObject) = j.get("missing")?.takeIf { it.isJsonPrimitive }?.asBoolean

    /** 리깅·동작을 옮겨 받을 수 있는 작업 (복사 기능이 있는 서버는 missing 을 알려 준다) */
    fun canCopy(j: JsonObject) = !active(j) && character(j) && j.getAsJsonObject("downloads")?.has("model") == true && missing(j) == false

    /** 고를 수 있는 원본: 가져온 에셋, 그다음 리깅된 다른 작업. 표시 → id */
    fun copySources(assets: List<JsonObject>, jobs: List<JsonObject>, self: String): List<Pair<String, String>> =
        assets.map { "${it.text("name")}   가져온 에셋 · 뼈 ${it.text("bones")}개 · 동작 ${it.getAsJsonArray("clips")?.size() ?: 0}개" to id(it) } +
            jobs.filter { j -> id(j) != self && !active(j) && missing(j) != true && j.getAsJsonObject("downloads")?.let { d -> d.has("rigged") || d.has("animated") || d.has("copied") } == true }
                .map { j -> "${title(j)}   만든 모델 · ${if (j.getAsJsonObject("downloads").let { d -> d.has("animated") || d.has("copied") }) "동작 있음" else "리깅만"}" to id(j) }

    /** 이어서 할 수 있는 일: 표시 → up_to */
    fun more(j: JsonObject): List<Pair<String, String>> {
        val d = j.getAsJsonObject("downloads")
        if (active(j) || d == null || !d.has("model")) return emptyList()
        val person = j.text("kind") != "prop"
        return buildList {
            if (person) add((if (d.has("animated")) "다른 동작 넣기" else "동작 넣기") to "animated")
            if (person && !d.has("rigged")) add("리깅하기" to "rigged")
            if (canCopy(j)) add("기존 에셋에서 리깅 · 동작 복사" to "copy")
            if (j.has("rig_detail")) add("정밀도를 바꿔 다시 정리 (고정밀 · 얼굴 정밀 · 텍스처)" to "refine")
            if (d.has("rigged") && j.has("rig_detail")) add("리깅 정밀도 바꾸기 (뼈 개수)" to "bones")
            if (!d.has("finished") && !d.has("rigged")) add("정리하기 (게임용으로 면 줄이기)" to "finished")
        }
    }

    /** 누가 시작했나 */
    fun starter(j: JsonObject): String {
        val s = j.text("source")
        return if (s.startsWith("mcp:")) (if (s.contains("claude", ignoreCase = true)) "Claude" else "외부 AI") else if (s == "web") "웹 화면" else ""
    }

    /** 가장 많이 진행된 결과 파일: 단계와 주소 */
    fun result(j: JsonObject): Pair<String, String>? {
        val d = j.getAsJsonObject("downloads") ?: return null
        return listOf("copied", "animated", "rigged", "finished", "model").firstOrNull { d.has(it) }?.let { it to d.get(it).asString }
    }

    fun describe(j: JsonObject): String {
        val sec = j.get("elapsed")?.asDouble?.toInt() ?: 0
        val done = j.getAsJsonObject("downloads")
        val road = j.getAsJsonArray("steps").joinToString(" → ") {
            val s = it.asString; val name = STEP[s] ?: s
            if (status(j) == "done" || done?.has(s) == true) "✓ $name" else if (step(j) == s) "▶ $name" else name
        }
        val tail = if (status(j) == "done") "\n`/3d 저장` 프로젝트에 넣기 · `/3d 뷰어` 브라우저로 보기" else j.text("error").let { if (it.isEmpty()) "" else "\n$it" }
        val note = j.text("note").let { if (it.isEmpty()) "" else "\n$it" }
        val wait = if (status(j) == "queued") j.text("message").let { if (it.isEmpty()) "" else "\n$it" } else ""
        return "🧊 3D **${title(j)}** ${STATUS[status(j)] ?: status(j)} · ${sec / 60}분 ${sec % 60}초$wait\n$road$note$tail"
    }

    /** 파일 이름으로 쓸 수 있게 */
    fun safeName(s: String) = s.replace(Regex("[\\\\/:*?\"<>|\\x00-\\x1f]+"), "_").trimStart('.').trim().take(60).ifEmpty { "model" }
}
