package com.localagent

import com.google.gson.JsonObject

/** /2d 명령: 게임 컷신 영상 · 캐릭터 스프라이트 · 일러스트 (서버의 /api/anim2d). VS Code 는 anim2d.ts */
object Anim2D {
    data class Cmd(val action: String = "make", val kind: String = "cutscene", val move: String = "", val text: String = "", val use: String = "", val style: String = "")

    /** 동작 · 화면 · 카메라: 값 to 표시 (서버 /api/anim2d/moves 와 같다) */
    val MOVES = listOf("idle" to "대기", "walk" to "걷기", "run" to "달리기", "attack" to "공격", "combo" to "연속 공격", "jump" to "점프", "hurt" to "피격", "death" to "쓰러짐", "cast" to "기술", "victory" to "승리 포즈")
    val SHAPES = listOf("wide" to "가로 16:9 (832×480)", "tall" to "세로 9:16 (480×832)", "square" to "정사각 (608×608)", "small" to "가로 작게 (640×352, 약 2배 빠름)")
    val CAMERAS = listOf("static" to "고정", "push_in" to "천천히 다가가기", "pull_out" to "천천히 물러나기", "pan_left" to "왼쪽으로 훑기", "pan_right" to "오른쪽으로 훑기", "orbit" to "주위를 돌기", "handheld" to "손으로 든 듯")
    /** 길이: 장 수 to 표시 (이 맥에서 걸리는 대략의 시간) */
    /** 컷신은 초 (5초가 넘으면 서버가 5초씩 이어 만든다, 최대 30초) */
    val CUT_LENGTH = listOf(5.0 to "5초 (약 22분)", 10.0 to "10초 (5초 × 2 · 약 45분)", 15.0 to "15초 (5초 × 3 · 약 70분)", 20.0 to "20초 (5초 × 4 · 약 1시간 30분)",
        30.0 to "30초 (5초 × 6 · 약 2시간 15분)", 3.4 to "3.4초 (약 12분)", 2.0 to "2초 (약 6분)")
    val SPRITE_LENGTH = listOf(33 to "1.4초 (약 3분)", 17 to "0.7초 (약 2분)", 49 to "2초 (약 4분)", 81 to "3.4초 (약 11분)")
    /** 일러스트 (Qwen-Image-2512): 게임 용도 · 그림체 · 품질 */
    val USES = listOf("character" to "캐릭터 스탠딩 (전신 · 투명 PNG 도)", "portrait" to "대화창 얼굴 (바스트업 · 투명 PNG 도)", "card" to "카드 일러스트",
        "background" to "게임 배경 (사람 없이)", "scene" to "스토리 씬 (CG)", "item" to "아이템 · 아이콘 (투명 PNG 도)", "free" to "자유 (설명대로)")
    val STYLES = listOf("anime" to "애니 일러스트", "anime_film" to "극장판 애니 (섬세한 눈 · 머리결 · 보케)", "manga" to "흑백 만화 (잉크 · 스크린톤)",
        "webtoon" to "웹툰 (컬러)", "painterly" to "판타지 일러스트 (회화풍)", "pixel" to "픽셀아트 느낌", "none" to "그림체 지정 안 함")
    val QUALITIES = listOf("draft" to "빠름 (8단계 · 한 장 약 3분)", "high" to "고품질 (20단계 · 한 장 약 15분)", "best" to "최고 품질 (40단계 · 한 장 약 30분)")
    val COUNTS = listOf(1, 2, 3, 4)
    private val ILLUST_WORDS = setOf("그림", "일러스트", "이미지", "illust", "image", "art")
    private val USE_WORDS = mapOf("캐릭터" to "character", "스탠딩" to "character", "얼굴" to "portrait", "초상" to "portrait", "바스트업" to "portrait", "카드" to "card",
        "배경" to "background", "씬" to "scene", "장면" to "scene", "cg" to "scene", "아이템" to "item", "아이콘" to "item")
    private val STYLE_WORDS = mapOf("애니" to "anime", "극장판" to "anime_film", "만화" to "manga", "웹툰" to "webtoon", "회화" to "painterly", "판타지" to "painterly", "픽셀" to "pixel")
    val PIXEL = listOf(0 to "그림 그대로", 64 to "픽셀아트 64px", 32 to "픽셀아트 32px", 128 to "픽셀아트 128px")

    private val ACTIONS = mapOf("상태" to "status", "status" to "status", "취소" to "cancel", "cancel" to "cancel", "화면" to "page", "웹" to "page", "page" to "page",
        "저장" to "save", "save" to "save", "이어서" to "more", "이어" to "more")
    private val MOVE_WORDS = MOVES.associate { it.second to it.first } + MOVES.associate { it.first to it.first } + mapOf("베기" to "attack")
    private val STATUS = mapOf("queued" to "대기 중", "preparing" to "준비 중", "running" to "만드는 중", "done" to "완료", "error" to "실패", "cancelled" to "취소됨")

    const val HELP = """**2D** (영상 Wan 2.2 5B · 일러스트 Qwen-Image-2512 · Qwen4 와 3D 스튜디오는 꺼집니다)
- `/2d 컷신 장면 설명` → 게임 컷신 영상 (그림을 첨부하면 그 그림이 첫 장면) · 예) `/2d 컷신 The swordsman draws his glowing sword`
- 캐릭터 그림을 첨부하고 `/2d 걷기` · `/2d 공격` · `/2d 대기` … → 스프라이트 시트 (배경 없는 프레임 + sheet.png/json)
- `/2d 그림 [용도] [그림체] 설명` → 고품질 일러스트 · 용도: 캐릭터 · 얼굴 · 카드 · 배경 · 씬 · 아이템, 그림체: 애니 · 극장판 · 만화 · 웹툰 · 회화 · 픽셀 · 예) `/2d 그림 캐릭터 극장판 a silver-haired swordswoman in a red cape` (그림을 첨부하면 그 그림을 다시 그립니다)
- `/2d 이어서 다음 장면 설명` → 최근 컷신의 마지막 장면에서 이어 만들기
- `/2d 상태` · `/2d 취소` · `/2d 저장 [폴더]` 프로젝트에 저장(기본 assets/animations) · `/2d 화면` 웹 화면 열기
- 엔진 전환: `/model 2d` · `/model 3d` · `/model off` (한 번에 하나만 켜집니다)"""

    fun parse(arg: String): Cmd {
        val words = arg.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }.toMutableList()
        val head = words.firstOrNull()?.lowercase() ?: ""
        val act = ACTIONS[head]
        var cmd = Cmd()
        when {
            act != null && (act == "save" || act == "more" || words.size == 1) -> { cmd = cmd.copy(action = act); words.removeAt(0) }
            head == "컷신" || head == "cutscene" -> words.removeAt(0)
            head in ILLUST_WORDS -> {
                cmd = cmd.copy(kind = "illust")
                words.removeAt(0)
                repeat(2) {
                    val w = words.firstOrNull()?.lowercase() ?: ""
                    if (cmd.use.isEmpty() && w in USE_WORDS) { cmd = cmd.copy(use = USE_WORDS.getValue(w)); words.removeAt(0) }
                    else if (cmd.style.isEmpty() && w in STYLE_WORDS) { cmd = cmd.copy(style = STYLE_WORDS.getValue(w)); words.removeAt(0) }
                }
            }
            head == "스프라이트" || head == "sprite" || head in MOVE_WORDS -> {
                cmd = cmd.copy(kind = "sprite")
                if (head == "스프라이트" || head == "sprite") words.removeAt(0)
                MOVE_WORDS[words.firstOrNull()?.lowercase()]?.let { cmd = cmd.copy(move = it); words.removeAt(0) }
            }
        }
        return cmd.copy(text = words.joinToString(" "))
    }

    private fun JsonObject.text(k: String): String = get(k)?.takeIf { it.isJsonPrimitive }?.asString ?: ""
    private fun JsonObject.num(k: String): Double? = get(k)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }?.asDouble
    fun id(j: JsonObject) = j.text("id")
    fun title(j: JsonObject) = j.text("title")
    fun status(j: JsonObject) = j.text("status")
    fun kind(j: JsonObject) = j.text("kind").ifEmpty { "sprite" }
    fun message(j: JsonObject) = j.text("message")
    fun active(j: JsonObject) = status(j) in setOf("queued", "preparing", "running")
    fun cut(j: JsonObject) = kind(j) == "cutscene"
    fun illust(j: JsonObject) = kind(j) == "illust"
    /** 저장할 때 먼저 있는지 볼 이름 (있으면 _2, _3 …) */
    fun firstName(j: JsonObject, base: String) = when { cut(j) -> "$base.mp4"; illust(j) -> "${base}_1.png"; else -> base }
    private fun files(j: JsonObject) = j.getAsJsonObject("files") ?: JsonObject()

    fun starter(j: JsonObject): String {
        val s = j.text("source")
        return when { s.startsWith("mcp:") -> if (s.contains("claude", true)) "Claude" else "외부 AI"; s == "web" -> "웹 화면"; else -> "" }
    }

    /** 진행 알림을 너무 자주 하지 않게: 퍼센트는 20% 단위로 */
    fun mark(j: JsonObject) = status(j) + "/" + message(j).replace(Regex("\\d+%")) { "${it.value.dropLast(1).toInt() / 20 * 20}%" }

    fun describe(j: JsonObject): String {
        val e = j.num("elapsed")?.toInt() ?: 0
        if (illust(j)) {
            val s = j.getAsJsonObject("settings") ?: JsonObject()
            val style = STYLES.firstOrNull { it.first == s.text("style") }?.second?.substringBefore(" (") ?: s.text("style")
            val made = j.get("made")?.takeIf { it.isJsonObject }?.asJsonObject
            val n = made?.getAsJsonArray("images")?.size() ?: 0
            val cuts = made?.getAsJsonArray("cutouts")?.size() ?: 0
            val extra = if (status(j) == "done" && n > 0) "\n시안 ${n}장" + (if (cuts > 0) " · 투명 PNG ${cuts}장" else "") else ""
            val tail = if (status(j) == "done") "\n`/2d 저장` 프로젝트에 넣기(기본 assets/art) · `/2d 화면` 웹으로 보기" else j.text("error").takeIf { it.isNotEmpty() }?.let { "\n$it" } ?: ""
            val now = if (active(j) && message(j).isNotEmpty()) "\n${message(j)}" else ""
            return "🎨 일러스트 **${title(j)}** ${STATUS[status(j)] ?: status(j)} · $style · ${s.num("width")?.toInt()}×${s.num("height")?.toInt()} · ${s.num("count")?.toInt() ?: 1}장 · ${e / 60}분 ${e % 60}초$now$extra$tail"
        }
        val what = if (cut(j)) "컷신" else "스프라이트" + (MOVES.firstOrNull { it.first == j.text("move") }?.let { " · ${it.second}" } ?: "")
        val s = j.getAsJsonObject("settings")
        val size = s?.num("width")?.let { " · ${it.toInt()}×${s.num("height")?.toInt()} · ${s.num("frames")?.toInt()}장" } ?: ""
        val now = if (active(j) && message(j).isNotEmpty()) "\n${message(j)}" else ""
        val made = j.get("made")?.takeIf { it.isJsonObject }?.asJsonObject
        val extra = when {
            status(j) != "done" -> ""
            cut(j) && made?.num("full_seconds") != null -> "\n이어 붙인 영상 ${made.num("full_seconds")}초"
            made?.num("count") != null -> "\n프레임 ${made.num("count")!!.toInt()}장"
            else -> ""
        }
        val tail = if (status(j) == "done") "\n`/2d 저장` 프로젝트에 넣기 · `/2d 화면` 웹으로 보기" + (if (cut(j)) " · `/2d 이어서 …` 다음 장면" else "")
            else j.text("error").takeIf { it.isNotEmpty() }?.let { "\n$it" } ?: ""
        return "🎬 2D **${title(j)}** ${STATUS[status(j)] ?: status(j)} · $what$size · ${e / 60}분 ${e % 60}초$now$extra$tail"
    }

    /** 프로젝트에 저장할 파일: 서버 경로 to 저장할 상대 경로. 스프라이트는 폴더 하나에 원래 이름으로 (sheet.json 이 sheet.png 를 가리킨다) */
    fun saveList(j: JsonObject, base: String): List<Pair<String, String>> {
        val f = files(j)
        fun url(n: String) = f.get(n)?.takeIf { it.isJsonPrimitive }?.asString
        if (illust(j)) {
            val images = j.get("made")?.takeIf { it.isJsonObject }?.asJsonObject?.getAsJsonArray("images") ?: return emptyList()
            return images.flatMapIndexed { i, im ->
                listOfNotNull(url(im.asJsonObject.text("file"))?.let { it to "${base}_${i + 1}.png" }, url("cutout_${i + 1}.png")?.let { it to "${base}_${i + 1}_cutout.png" })
            }
        }
        if (cut(j)) return listOfNotNull((url("full.mp4") ?: url("clip.mp4"))?.let { it to "$base.mp4" }, url("poster.png")?.let { it to "${base}_poster.png" })
        val sheet = listOf("sheet.png", "sheet.json", "preview.gif").mapNotNull { n -> url(n)?.let { it to "$base/$n" } }
        val count = if (url("sheet.png") != null) j.get("made")?.takeIf { it.isJsonObject }?.asJsonObject?.num("count")?.toInt() ?: 0 else 0
        return sheet + (0 until count).map { i -> "frame_%03d.png".format(i).let { n -> "/api/anim2d/jobs/${id(j)}/frames/$n" to "$base/frames/$n" } }
    }
}
