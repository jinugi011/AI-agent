package com.localagent

import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.ComboBox
import com.intellij.openapi.ui.DialogWrapper
import com.intellij.openapi.ui.ValidationInfo
import com.intellij.openapi.wm.ToolWindowManager
import com.intellij.ui.components.JBScrollPane
import com.intellij.ui.components.JBTextArea
import com.intellij.ui.components.JBTextField
import com.intellij.util.ui.FormBuilder
import javax.swing.JComponent

private fun withChat2d(project: Project, block: (ChatPanel) -> Unit) {
    val window = ToolWindowManager.getInstance(project).getToolWindow("Yang Coding") ?: return
    window.activate { ChatPanel.instances[project]?.let(block) }
}

/** 메뉴: 2D 애니메이션 (채팅 창 위쪽 · Tools → Yang Coding) */
class Anim2DAction : AnAction("2D (일러스트 · 컷신 · 스프라이트)", "게임 일러스트 · 컷신 영상 · 캐릭터 스프라이트 시트 만들기 · 진행 상태 · 저장",
    com.intellij.icons.AllIcons.Actions.Execute), DumbAware {
    override fun getActionUpdateThread() = ActionUpdateThread.BGT
    override fun actionPerformed(e: AnActionEvent) { e.project?.let { p -> withChat2d(p) { it.menu2d() } } }
}

/** 메뉴: 엔진 전환 (Qwen4 · 3D · 2D 중 하나만) */
class EngineAction : AnAction("엔진 전환 (Qwen4 · 3D · 2D)", "메모리 때문에 한 번에 하나만 켜집니다", null), DumbAware {
    override fun getActionUpdateThread() = ActionUpdateThread.BGT
    override fun actionPerformed(e: AnActionEvent) { e.project?.let { p -> withChat2d(p) { it.pickEngine() } } }
}

/** 컷신 · 스프라이트를 묻는 창. imageName: 고른 그림 (컷신은 없어도 된다) */
class Make2DDialog(project: Project, private val sprite: Boolean, private val imageName: String?, private val after: String? = null) : DialogWrapper(project) {
    private val shape = ComboBox(Anim2D.SHAPES.map { it.second }.toTypedArray())
    private val camera = ComboBox(Anim2D.CAMERAS.map { it.second }.toTypedArray())
    private val length = ComboBox((if (sprite) Anim2D.SPRITE_LENGTH else Anim2D.CUT_LENGTH).map { it.second }.toTypedArray())
    private val move = ComboBox(Anim2D.MOVES.map { (id, l) -> if (id in setOf("idle", "walk", "run")) "$l (반복)" else l }.toTypedArray())
    private val pixel = ComboBox(Anim2D.PIXEL.map { it.second }.toTypedArray())
    private val name = JBTextField(imageName?.substringBeforeLast('.') ?: "", 30)
    private val prompt = JBTextArea(4, 44).apply { lineWrap = true; wrapStyleWord = true
        emptyText.text = if (sprite) "swings the spear overhead (선택)" else "The swordsman draws his glowing blue sword as red lanterns flicker" }

    init {
        title = when { after != null -> "컷신 이어 만들기 — $after"; sprite -> "2D 캐릭터 동작 — $imageName"; else -> "2D 컷신" + (imageName?.let { " — 첫 장면 $it" } ?: " — 글로") }
        setOKButtonText("만들기")
        init()
    }

    override fun createCenterPanel(): JComponent = FormBuilder.createFormBuilder().also { f ->
        if (sprite) f.addLabeledComponent("동작", move).addLabeledComponent("시트 모양", pixel).addLabeledComponent("이름", name)
        else if (after == null) f.addLabeledComponent("화면", shape)
        if (!sprite) f.addLabeledComponent("카메라", camera)
        f.addLabeledComponent("길이", length)
        f.addLabeledComponent(if (sprite) "더할 설명 (선택, 영어 권장)" else if (after != null) "다음 장면에서 일어나는 일 (영어 권장)" else "장면에서 일어나는 일 (영어 권장 · 장면 바꿈 없이 한 번에)", JBScrollPane(prompt), true)
        f.addTooltip("만들면 Qwen4 와 3D 스튜디오는 꺼집니다")
    }.panel

    override fun getPreferredFocusedComponent(): JComponent = prompt
    override fun doValidate(): ValidationInfo? = if (!sprite && prompt.text.isBlank()) ValidationInfo("장면을 적으세요", prompt) else null

    /** 서버에 보낼 값 */
    fun body(): Map<String, Any> = buildMap {
        put("kind", if (sprite) "sprite" else "cutscene")
        if (sprite) put("frames", Anim2D.SPRITE_LENGTH[length.selectedIndex].first) else put("seconds", Anim2D.CUT_LENGTH[length.selectedIndex].first)
        put("prompt", prompt.text.trim())
        if (sprite) { put("move", Anim2D.MOVES[move.selectedIndex].first); put("pixel", Anim2D.PIXEL[pixel.selectedIndex].first); if (name.text.isNotBlank()) put("name", name.text.trim()) }
        else { put("camera", Anim2D.CAMERAS[camera.selectedIndex].first); if (after == null) put("shape", Anim2D.SHAPES[shape.selectedIndex].first) }
    }
}

/** 일러스트를 묻는 창. imageName: 다시 그릴 그림 (없어도 된다) */
class IllustDialog(project: Project, private val imageName: String?) : DialogWrapper(project) {
    private val use = ComboBox(Anim2D.USES.map { it.second }.toTypedArray())
    private val style = ComboBox(Anim2D.STYLES.map { it.second }.toTypedArray())
    private val quality = ComboBox(Anim2D.QUALITIES.map { it.second }.toTypedArray())
    private val count = ComboBox(Anim2D.COUNTS.map { "시안 ${it}장" }.toTypedArray()).apply { selectedIndex = 1 }
    private val avoid = JBTextField("", 30).apply { emptyText.text = "hat, blood, extra people (선택)" }
    private val name = JBTextField(imageName?.substringBeforeLast('.') ?: "", 30)
    private val prompt = JBTextArea(6, 50).apply { lineWrap = true; wrapStyleWord = true
        emptyText.text = "A young swordswoman with long silver hair, red hooded cape, glowing rune sword, windy cliff at sunset" }

    init {
        title = "2D 일러스트" + (imageName?.let { " — $it 다시 그리기" } ?: "")
        setOKButtonText("그리기")
        init()
    }

    override fun createCenterPanel(): JComponent = FormBuilder.createFormBuilder()
        .addLabeledComponent("게임 용도", use).addLabeledComponent("그림체", style).addLabeledComponent("품질", quality).addLabeledComponent("시안", count)
        .addLabeledComponent("그림 설명 (영어로 자세히: 누가 · 옷 · 자세 · 표정 · 장소 · 빛 · 카메라 각도)", JBScrollPane(prompt), true)
        .addLabeledComponent("넣지 말 것 (영어)", avoid).addLabeledComponent("이름", name)
        .addTooltip("그리는 동안 Qwen4 와 3D 스튜디오는 꺼집니다")
        .panel

    override fun getPreferredFocusedComponent(): JComponent = prompt
    override fun doValidate(): ValidationInfo? = if (prompt.text.isBlank()) ValidationInfo("그림을 적으세요", prompt) else null

    fun body(): Map<String, Any> = buildMap {
        put("kind", "illust")
        put("prompt", prompt.text.trim())
        put("use", Anim2D.USES[use.selectedIndex].first)
        put("style", Anim2D.STYLES[style.selectedIndex].first)
        put("quality", Anim2D.QUALITIES[quality.selectedIndex].first)
        put("count", Anim2D.COUNTS[count.selectedIndex])
        if (avoid.text.isNotBlank()) put("avoid", avoid.text.trim())
        if (name.text.isNotBlank()) put("name", name.text.trim())
    }
}
