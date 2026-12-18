package com.localagent

import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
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

private fun withChat(project: Project, block: (ChatPanel) -> Unit) {
    val window = ToolWindowManager.getInstance(project).getToolWindow("Yang Coding") ?: return
    window.activate { ChatPanel.instances[project]?.let(block) }
}

/** 메뉴: 3D 모델 만들기 (채팅 창 위쪽 · Tools → Yang Coding) */
class Model3DAction : AnAction("3D 모델 만들기", "그림이나 글로 3D 모델 만들기 · 진행 상태 · 저장 · 뷰어 · Qwen4 켜기/끄기",
    com.intellij.icons.AllIcons.Nodes.Artifact), DumbAware {
    override fun getActionUpdateThread() = ActionUpdateThread.BGT
    override fun actionPerformed(e: AnActionEvent) { e.project?.let { p -> withChat(p) { it.menu3d() } } }
}

/** 프로젝트 창에서 그림 파일 우클릭 → 이 그림으로 3D 모델 만들기 */
class Model3DFromImageAction : AnAction(), DumbAware {
    override fun getActionUpdateThread() = ActionUpdateThread.BGT
    override fun update(e: AnActionEvent) {
        e.presentation.isEnabledAndVisible = e.project != null && e.getData(CommonDataKeys.VIRTUAL_FILE)?.let { !it.isDirectory && it.extension?.lowercase() in Model3D.IMAGES } == true
    }
    override fun actionPerformed(e: AnActionEvent) {
        val file = e.getData(CommonDataKeys.VIRTUAL_FILE) ?: return
        e.project?.let { p -> withChat(p) { it.create3dFrom(file) } }
    }
}

/** 종류 · 어디까지 · 이름(또는 설명)을 묻는 창 */
class Make3DDialog(project: Project, private val imageName: String?) : DialogWrapper(project) {
    private val kind = ComboBox(arrayOf("사람형 캐릭터", "물건 · 동물 (리깅 없음)"))
    private val upTo = ComboBox<String>()
    private val detail = ComboBox<String>()
    private val texture = ComboBox(Model3D.TEXTURE.map { it.second }.toTypedArray())
    private val bones = ComboBox(Model3D.BONES.map { it.second }.toTypedArray())
    private val name = JBTextField(imageName?.substringBeforeLast('.') ?: "", 30)
    private val prompt = JBTextArea(4, 40).apply { lineWrap = true; wrapStyleWord = true; emptyText.text = "a stylised knight, silver armour, soft 3D render" }
    private val extra = JBTextArea(3, 40).apply { lineWrap = true; wrapStyleWord = true; emptyText.text = "예: 도포에 금색 자수, 또렷한 이목구비" }
    private val steps = linkedMapOf("리깅까지" to "rigged", "동작까지" to "animated", "정리까지 (게임용 모델 + 텍스처)" to "finished", "모델만 (가장 빠름)" to "model")

    init {
        title = if (imageName != null) "3D 만들기 — $imageName" else "3D 만들기 — 글로"
        setOKButtonText("만들기")
        kind.addActionListener { fill() }
        upTo.addActionListener { bones.isEnabled = rigs(); val fine = steps[upTo.selectedItem] != "model"; detail.isEnabled = fine; texture.isEnabled = fine }
        fill()
        init()
    }

    private fun rigs() = steps[upTo.selectedItem] in setOf("rigged", "animated")

    private fun fill() {
        upTo.removeAllItems()
        steps.keys.drop(if (kind.selectedIndex == 1) 2 else 0).forEach(upTo::addItem)
        detail.removeAllItems()
        Model3D.details(kind.selectedIndex == 0).forEach { detail.addItem(it.second) }
    }

    override fun createCenterPanel(): JComponent = FormBuilder.createFormBuilder()
        .also { if (imageName == null) it.addLabeledComponent("무엇을 만들까요? (영어로 쓰면 더 정확합니다)", JBScrollPane(prompt), true) else it.addLabeledComponent("이름", name).addLabeledComponent("그림에 더할 설명 (선택 · 비우면 그림 그대로)", JBScrollPane(extra), true) }
        .addLabeledComponent("종류", kind)
        .addLabeledComponent("어디까지", upTo)
        .addLabeledComponent("정밀도", detail)
        .addLabeledComponent("텍스처", texture)
        .addLabeledComponent("리깅 정밀도", bones)
        .addTooltip("3D 를 만들면 코딩 모델(Qwen4)은 꺼집니다")
        .panel

    override fun getPreferredFocusedComponent(): JComponent = if (imageName == null) prompt else name
    override fun doValidate(): ValidationInfo? = if (imageName == null && prompt.text.isBlank()) ValidationInfo("설명을 적으세요", prompt) else null

    fun command() = Model3D.Cmd("make", if (kind.selectedIndex == 1) "prop" else "character", steps[upTo.selectedItem] ?: "",
        (if (imageName == null) prompt.text else name.text).trim(), if (rigs()) Model3D.BONES[bones.selectedIndex].first else "",
        if (detail.isEnabled) Model3D.details(kind.selectedIndex == 0)[detail.selectedIndex].first else "", if (texture.isEnabled) Model3D.TEXTURE[texture.selectedIndex].first else 0, if (imageName == null) "" else extra.text.trim())
}
