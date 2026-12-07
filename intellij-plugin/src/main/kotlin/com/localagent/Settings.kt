package com.localagent

import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.PersistentStateComponent
import com.intellij.openapi.components.State
import com.intellij.openapi.components.Storage
import com.intellij.openapi.options.Configurable
import com.intellij.openapi.ui.ComboBox
import com.intellij.util.ui.FormBuilder
import javax.swing.JComponent
import javax.swing.JPanel
import javax.swing.JTextField

/** 플러그인 설정 (Settings → Tools → Yang Coding). VS Code 확장과 같은 항목. */
@State(name = "LocalAgentSettings", storages = [Storage("localAgent.xml")])
class AgentSettings : PersistentStateComponent<AgentSettings.Data> {
    data class Data(
        var mode: String = "local", // local | remote (Tailscale 또는 Cloudflare Tunnel)
        var serverUrl: String = "",
        var backendUrl: String = "http://127.0.0.1:8010",
        var engineUrl: String = "http://127.0.0.1:18091",
        var agentRoot: String = "",
        var autoStartBackend: Boolean = true,
        var approveEdits: String = "auto",
        var approveCommands: String = "ask",
        var approveFileOps: String = "ask",
        var maxSteps: Int = 30,
        var maxTokens: Int = 8192,
        var temperature: Double = 0.35, // 코드 검색·EDIT 정확도와 반복 방지 균형값 (0.3 미만은 반복 루프 위험)
        var thinkBudget: Int = 1500,  // 첫 단계·실패 직후의 생각(계획) 토큰 · 0 = 끔
        var autoCheck: Boolean = true,
        var verifyBeforeFinish: Boolean = false, // 기본 끔 (매 턴 모델 호출 +1 → 느림). /debug 에서는 항상 켬
        // 시간 제한 (-1 = 웹 관리 페이지(서버) 값을 따름)
        var confirmTarget: Boolean = true, // 수정 대상 확인: 요청에 없는 파일을 처음 고치기 전에 묻기
        var buildCheck: Boolean = true, // 끝내기 전 빌드 확인 (Gradle·Maven·tsc·Flutter 로 컴파일 오류 확인)
        var autoTest: Boolean = true, // 끝내기 전 관련 테스트 실행 (바꾼 파일의 짝 테스트)
        var pinSystemPrompt: Boolean = true, // 성능: 같은 대화에서 시스템 프롬프트 유지 + 바뀐 섹션만 이번 메시지에 추가
        var compressMode: String = "summary", // 대화 압축: summary(모델 요약) · trim(잘라내기)
        var learnFromMistakes: Boolean = true, // 실수에서 배우기: 실패·지적 → 재발 방지 교훈 자동 저장
        var thorough: Boolean = true, // 정밀 모드: 사용처 먼저 찾기 · READ 안 한 파일 수정 금지 · 마지막 전체 확인
        var refinePrompt: String = "button", // 요청 다듬기: button · always · off
        var timeoutIdle: Int = -1,
        var timeoutGeneration: Int = -1,
        var timeoutTurnMinutes: Int = -1,
        var timeoutRetries: Int = -1,
        var timeoutRequest: Int = -1,
    )

    private var data = Data()
    override fun getState(): Data = data
    override fun loadState(state: Data) { data = state }

    companion object {
        val current: Data get() = ApplicationManager.getApplication().getService(AgentSettings::class.java).state
    }
}

/** 설치 파일(server.json 리소스, 빌드 때 생성)에 들어 있는 고정 서버 주소 — 사용자는 토큰만 입력하면 된다 */
object DefaultServer {
    val url: String by lazy {
        try {
            DefaultServer::class.java.getResourceAsStream("/server.json")?.use { st ->
                com.google.gson.JsonParser.parseString(st.readBytes().toString(Charsets.UTF_8)).asJsonObject.get("url")?.asString
            }?.trim()?.trimEnd('/') ?: ""
        } catch (e: Exception) { "" }
    }

    /** 실제로 쓰는 원격 서버 주소: 설정값 > 기본 주소 */
    fun effective(): String = AgentSettings.current.serverUrl.trim().trimEnd('/').ifBlank { url }
}

/** 원격 토큰 보관: IntelliJ PasswordSafe (macOS 키체인). 설정 XML 에는 저장하지 않는다. */
object AgentSecrets {
    const val TOKEN = "apiToken"
    const val CF_ID = "cfAccessClientId"
    const val CF_SECRET = "cfAccessClientSecret"
    private val cache = java.util.concurrent.ConcurrentHashMap<String, String>()

    private fun attrs(key: String) = com.intellij.credentialStore.CredentialAttributes(
        com.intellij.credentialStore.generateServiceName("LocalCodingAgent", key))

    fun get(key: String): String? = cache[key] ?: com.intellij.ide.passwordSafe.PasswordSafe.instance.getPassword(attrs(key))?.also { cache[key] = it }

    fun set(key: String, value: String) {
        com.intellij.ide.passwordSafe.PasswordSafe.instance.setPassword(attrs(key), value.ifBlank { null })
        if (value.isBlank()) cache.remove(key) else cache[key] = value
    }
}

/** 콤보 상자 항목: 저장값(value) + 화면 표시(label) */
private class Opt(val value: String, val label: String) { override fun toString() = label }

private fun combo(vararg opts: Opt) = ComboBox(opts)
@Suppress("UNCHECKED_CAST")
private fun ComboBox<Opt>.value(): String = (selectedItem as Opt).value
private fun ComboBox<Opt>.select(v: String) {
    for (i in 0 until itemCount) if (getItemAt(i).value == v) { selectedIndex = i; return }
}

/**
 * 설정 화면 (Settings → Tools → Yang Coding).
 * 접속은 간단하게(토큰 하나), 설정은 자세하게: 묶음별 제목 + 항목마다 설명.
 */
class AgentConfigurable : Configurable {
    // 접속
    private val mode = combo(
        Opt("local", "local — 이 맥에서 직접 실행 (백엔드·엔진이 이 컴퓨터에 있음)"),
        Opt("remote", "remote — 다른 PC에서 내 맥(서버)에 접속"),
    )
    private val serverUrl = com.intellij.ui.components.JBTextField()
    private val apiToken = javax.swing.JPasswordField()
    private val tokenState = javax.swing.JLabel(" ")
    private val cfId = JTextField()
    private val cfSecret = javax.swing.JPasswordField()
    private val testResult = javax.swing.JLabel(" ")
    // 이 맥에서 실행 (local)
    private val agentRoot = JTextField()
    private val autoStartBackend = javax.swing.JCheckBox("백엔드가 꺼져 있으면 자동으로 실행")
    private val backendUrl = JTextField()
    private val engineUrl = JTextField()
    // 에이전트 동작
    private val approveEdits = combo(
        Opt("auto", "auto — 바로 수정 (대화별 되돌리기 가능)"),
        Opt("ask", "ask — 수정할 때마다 차이(diff)를 보여 주고 승인 받기"),
    )
    private val approveCommands = combo(
        Opt("ask", "ask — 터미널 명령마다 승인 받기 (권장)"),
        Opt("auto", "auto — 승인 없이 바로 실행"),
    )
    private val approveFileOps = combo(
        Opt("ask", "ask — 파일·폴더 삭제/이동마다 승인 받기 (권장)"),
        Opt("auto", "auto — 승인 없이 바로 실행 (파일은 /undo 로 복구)"),
    )
    private val maxSteps = com.intellij.ui.JBIntSpinner(30, 1, 100)
    private val autoCheck = javax.swing.JCheckBox("파일을 고칠 때마다 자동 검사 (IDE 오류 + 문법·타입 검사 + 이미지·사운드 경로)")
    private val verifyBeforeFinish = javax.swing.JCheckBox("끝내기 전에 실행(RUN/PLAY)으로 확인하도록 한 번 요청")
    private val confirmTarget = javax.swing.JCheckBox("수정 대상 확인 (요청에 이름이 없는 파일을 처음 고치기 전에 '이 파일이 맞나요?' 묻기)")
    private val pinSystemPrompt = javax.swing.JCheckBox("성능: 같은 대화에서 시스템 프롬프트 유지 (바뀐 폴더 구조·git·코딩 방법만 이번 요청에 추가 · 이어지는 요청이 빨라짐)")
    private val learnFromMistakes = javax.swing.JCheckBox("실수에서 배우기 (실패·지적 → 재발 방지 교훈을 자동 저장해 다음 작업에 반영)")
    private val thorough = javax.swing.JCheckBox("정밀 모드 (느려도 전체 확인 · 다른 코드에 영향 없게)")
    private val refinePrompt = combo(
        Opt("button", "button — ✨ 다듬기 버튼을 누를 때만 요청 정리"),
        Opt("always", "always — 보낼 때마다 정리안을 먼저 보여 주고 한 번 더 Enter 로 전송"),
        Opt("off", "off — 다듬기 버튼 숨김"),
    )
    // 생성
    private val maxTokens = com.intellij.ui.JBIntSpinner(8192, 256, 32768, 256)
    private val temperature = JTextField()
    // 시간 제한 (-1 = 서버 값)
    private val tIdle = com.intellij.ui.JBIntSpinner(-1, -1, 3600)
    private val tGen = com.intellij.ui.JBIntSpinner(-1, -1, 7200)
    private val tTurn = com.intellij.ui.JBIntSpinner(-1, -1, 1440)
    private val tRetries = com.intellij.ui.JBIntSpinner(-1, -1, 5)
    private val tRequest = com.intellij.ui.JBIntSpinner(-1, -1, 600)
    private val tNow = com.intellij.ui.components.JBLabel()
    private var panel: JPanel? = null

    override fun getDisplayName() = "Yang Coding"

    private fun section(title: String) = com.intellij.ui.TitledSeparator(title)

    private fun refreshTokenState() {
        val t = String(apiToken.password).trim()
        tokenState.text = if (t.isEmpty()) "⚠ 토큰 없음 — 원격 접속하려면 입력하세요" else "✓ 저장됨 (${t.take(7)}…, 키체인에 보관)"
    }

    override fun createComponent(): JComponent {
        val testButton = javax.swing.JButton("연결 테스트").apply {
            addActionListener {
                apply()
                testResult.text = "확인 중…"
                ApplicationManager.getApplication().executeOnPooledThread {
                    val ok = Clients.backendAlive()
                    val msg = if (ok) "✓ 연결 성공" + (Clients.engineHealth()?.getAsJsonObject("model")?.get("model_name")?.asString?.let { " · 모델 $it" } ?: " · 엔진 꺼짐")
                              else "✗ 연결 실패: ${Clients.lastBackendError}"
                    javax.swing.SwingUtilities.invokeLater { testResult.text = msg }
                }
            }
        }
        val adminButton = javax.swing.JButton("관리 페이지 열기 (토큰 발급)").apply {
            addActionListener {
                val u = serverUrl.text.trim().trimEnd('/').ifBlank { DefaultServer.url }
                if (u.isNotBlank()) com.intellij.ide.BrowserUtil.browse(u) else testResult.text = "서버 주소가 없습니다"
            }
        }
        val buttons = JPanel(java.awt.FlowLayout(java.awt.FlowLayout.LEFT, 0, 0)).apply {
            add(testButton); add(javax.swing.Box.createHorizontalStrut(8)); add(adminButton)
        }
        serverUrl.emptyText.text = DefaultServer.url.ifBlank { "http://내맥이름.tailXXXX.ts.net:18010" }
        apiToken.document.addDocumentListener(object : javax.swing.event.DocumentListener {
            override fun insertUpdate(e: javax.swing.event.DocumentEvent?) = refreshTokenState()
            override fun removeUpdate(e: javax.swing.event.DocumentEvent?) = refreshTokenState()
            override fun changedUpdate(e: javax.swing.event.DocumentEvent?) = refreshTokenState()
        })
        val defaultInfo = if (DefaultServer.url.isNotBlank()) "비워 두면 설치 파일의 기본 주소 사용: ${DefaultServer.url}"
                          else "예: http://내맥이름.tailXXXX.ts.net:18010 (Tailscale) 또는 https://… (Cloudflare)"

        panel = FormBuilder.createFormBuilder()
            .addComponent(section("접속"))
            .addLabeledComponent("접속 방식", mode)
            .addTooltip("다른 PC에서는 remote. 채팅 창의 '🔑 토큰 입력하고 접속' 버튼을 쓰면 자동으로 remote 로 바뀝니다.")
            .addLabeledComponent("원격 서버 주소", serverUrl)
            .addTooltip(defaultInfo)
            .addLabeledComponent("접속 토큰", apiToken)
            .addComponentToRightColumn(tokenState)
            .addTooltip("서버 주소를 브라우저로 열면 관리 페이지 → 접속 토큰에서 기기별로 발급. 기기를 잃어버리면 거기서 폐기하세요.")
            .addComponentToRightColumn(buttons)
            .addComponentToRightColumn(testResult)
            .addLabeledComponent("Cloudflare Access Client ID", cfId)
            .addLabeledComponent("Cloudflare Access Client Secret", cfSecret)
            .addTooltip("Cloudflare Tunnel + Access 를 쓸 때만 입력. Tailscale 이면 비워 두세요.")

            .addComponent(section("이 맥에서 실행 (local 모드)"))
            .addLabeledComponent("AI-agent 폴더", agentRoot)
            .addTooltip("백엔드를 자동 실행할 때 쓰는 프로젝트 폴더 (예: ~/AI-agent). remote 모드에서는 쓰지 않습니다.")
            .addComponentToRightColumn(autoStartBackend)
            .addLabeledComponent("백엔드 주소", backendUrl)
            .addTooltip("FastAPI 백엔드. 기본 http://127.0.0.1:8010")
            .addLabeledComponent("엔진 주소", engineUrl)
            .addTooltip("Rust 추론 엔진(llama.cpp). 기본 http://127.0.0.1:18091")

            .addComponent(section("에이전트 동작"))
            .addLabeledComponent("파일 수정 승인", approveEdits)
            .addLabeledComponent("명령 실행 승인", approveCommands)
            .addLabeledComponent("삭제·이동 승인", approveFileOps)
            .addLabeledComponent("최대 도구 반복", maxSteps)
            .addTooltip("요청 한 번에 파일 읽기·수정·실행 같은 도구를 최대 몇 번까지 쓸지 (1~100, 기본 16). 크면 큰 작업도 끝까지 하지만 오래 걸립니다.")
            .addComponentToRightColumn(autoCheck)
            .addTooltip("자동 검사 결과를 에이전트에게 바로 돌려줘 오류를 스스로 고치게 합니다. 고정된 분석 명령만 실행하므로 승인을 묻지 않습니다.")
            .addComponentToRightColumn(thorough)
            .addTooltip("코드를 바꾸는 요청에서 바꿀 정의의 사용처를 먼저 모두 찾게 하고, 이번 요청에서 READ 하지 않은 기존 파일은 고치지 못하게 하며, 끝내기 전에 바꾼 파일과 사용처를 다시 검사합니다.")
            .addComponentToRightColumn(confirmTarget)
            .addTooltip("검색으로 찾은 파일을 고치기 전에 확인합니다. 화면 ID(예: PTW2011)나 파일 이름을 요청에 적었거나 지금 열어 둔 파일이면 묻지 않습니다. 거부하면 다른 후보를 찾거나 어떤 화면인지 되묻습니다.")
            .addComponentToRightColumn(learnFromMistakes)
            .addTooltip("작업 중 자동 검사 오류·영향 범위 경고·완료 관문·사용자 지적(\"잘못 고쳤어\")이 있었으면, 끝난 뒤 서버의 코딩 모델이 재발 방지 규칙 한 줄을 실수 교훈으로 저장합니다. 다음 작업부터 관련 있는 교훈만 최대 5개 들어가고, 반복되면 횟수가 올라갑니다. 웹 관리 화면에서 보고 지울 수 있습니다.")
            .addComponentToRightColumn(pinSystemPrompt)
            .addTooltip("켜면 이어지는 요청에서 엔진이 대화 앞부분을 재사용해 빨라집니다. 끄면(기본) 매 요청마다 최신 폴더 구조·git 정보로 다시 만듭니다 (이전 방식).")
            .addLabeledComponent("요청 다듬기", refinePrompt)
            .addTooltip("자연어 요청을 [목표] [대상] [바꿀 내용] [지킬 것] [영향 확인] [완료 조건] [확인 필요] 로 정리해 입력창에 넣어 줍니다. 「」 빈칸은 Tab 으로 이동하며 채웁니다. 채팅에서 /refine 요청 으로도 됩니다.")
            .addComponentToRightColumn(verifyBeforeFinish)
            .addTooltip("코드를 바꿨는데 실행해 보지 않았으면 한 번 더 확인을 요청합니다. 남은 오류·임시 디버그 로그(YANG-DEBUG)는 항상 확인합니다.")

            .addComponent(section("생성 옵션"))
            .addLabeledComponent("응답 최대 토큰", maxTokens)
            .addTooltip("모델이 한 번에 쓰는 최대 길이 (256~32768, 기본 4096). 긴 파일을 한 번에 쓰려면 늘리세요.")
            .addLabeledComponent("온도", temperature)
            .addTooltip("0.0~1.0, 기본 0.2. 낮을수록 일관된 코드, 높을수록 다양한 답.")

            .addComponent(section("시간 제한 · 세션  (-1 = 웹 관리 페이지 값 사용)"))
            .addLabeledComponent("응답 없음 제한 (초)", tIdle)
            .addTooltip("모델 응답이 이 시간 동안 전혀 없으면 끊긴 것으로 보고 그 단계를 다시 시도합니다 (20~3600, 서버 기본 120).")
            .addLabeledComponent("모델 1회 생성 최대 (초)", tGen)
            .addTooltip("한 단계가 이보다 오래 걸리면 끊고 다시 시도합니다. 0 = 제한 없음 (서버 기본 900).")
            .addLabeledComponent("요청 1건 전체 최대 (분)", tTurn)
            .addTooltip("넘으면 멈춥니다(\"계속\"으로 이어감). 0 = 제한 없음.")
            .addLabeledComponent("끊겼을 때 자동 재시도 (회)", tRetries)
            .addLabeledComponent("일반 서버 요청 제한 (초)", tRequest)
            .addComponentToRightColumn(tNow)
            .addTooltip("웹 관리 페이지 → 서버 설정 → '시간 제한 · 세션' 에서 모든 PC 의 기본값을 바꿀 수 있습니다. 채팅에서 /timeout 으로도 바꿉니다.")
            .addComponentFillVertically(JPanel(), 0)
            .panel
        reset()
        return panel!!
    }

    private fun temp(): Double = temperature.text.trim().toDoubleOrNull()?.coerceIn(0.0, 1.0) ?: AgentSettings.current.temperature

    override fun isModified(): Boolean {
        val s = AgentSettings.current
        return mode.value() != s.mode || serverUrl.text.trim().trimEnd('/') != s.serverUrl ||
            String(apiToken.password).trim() != (AgentSecrets.get(AgentSecrets.TOKEN) ?: "") ||
            cfId.text.trim() != (AgentSecrets.get(AgentSecrets.CF_ID) ?: "") ||
            String(cfSecret.password).trim() != (AgentSecrets.get(AgentSecrets.CF_SECRET) ?: "") ||
            backendUrl.text != s.backendUrl || engineUrl.text != s.engineUrl || agentRoot.text != s.agentRoot ||
            autoStartBackend.isSelected != s.autoStartBackend ||
            approveEdits.value() != s.approveEdits || approveCommands.value() != s.approveCommands || approveFileOps.value() != s.approveFileOps ||
            maxSteps.number != s.maxSteps || autoCheck.isSelected != s.autoCheck || verifyBeforeFinish.isSelected != s.verifyBeforeFinish || maxTokens.number != s.maxTokens || temp() != s.temperature ||
            tIdle.number != s.timeoutIdle || tGen.number != s.timeoutGeneration || tTurn.number != s.timeoutTurnMinutes ||
            tRetries.number != s.timeoutRetries || tRequest.number != s.timeoutRequest ||
            thorough.isSelected != s.thorough || learnFromMistakes.isSelected != s.learnFromMistakes || pinSystemPrompt.isSelected != s.pinSystemPrompt || confirmTarget.isSelected != s.confirmTarget || refinePrompt.value() != s.refinePrompt
    }

    override fun apply() {
        val s = AgentSettings.current
        s.mode = mode.value()
        s.serverUrl = serverUrl.text.trim().trimEnd('/')
        AgentSecrets.set(AgentSecrets.TOKEN, String(apiToken.password).trim())
        AgentSecrets.set(AgentSecrets.CF_ID, cfId.text.trim())
        AgentSecrets.set(AgentSecrets.CF_SECRET, String(cfSecret.password).trim())
        s.backendUrl = backendUrl.text.trim().trimEnd('/')
        s.engineUrl = engineUrl.text.trim().trimEnd('/')
        s.agentRoot = agentRoot.text.trim()
        s.autoStartBackend = autoStartBackend.isSelected
        s.approveEdits = approveEdits.value()
        s.approveCommands = approveCommands.value()
        s.approveFileOps = approveFileOps.value()
        s.maxSteps = maxSteps.number
        s.autoCheck = autoCheck.isSelected
        s.verifyBeforeFinish = verifyBeforeFinish.isSelected
        s.maxTokens = maxTokens.number
        s.temperature = temp()
        s.thorough = thorough.isSelected
        s.learnFromMistakes = learnFromMistakes.isSelected
        s.pinSystemPrompt = pinSystemPrompt.isSelected
        s.confirmTarget = confirmTarget.isSelected
        s.refinePrompt = refinePrompt.value()
        s.timeoutIdle = tIdle.number.let { if (it in 0..19) 20 else it }
        s.timeoutGeneration = tGen.number
        s.timeoutTurnMinutes = tTurn.number
        s.timeoutRetries = tRetries.number
        s.timeoutRequest = tRequest.number.let { if (it in 0..4) 5 else it }
    }

    override fun reset() {
        val s = AgentSettings.current
        mode.select(s.mode)
        serverUrl.text = s.serverUrl
        apiToken.text = AgentSecrets.get(AgentSecrets.TOKEN) ?: ""
        cfId.text = AgentSecrets.get(AgentSecrets.CF_ID) ?: ""
        cfSecret.text = AgentSecrets.get(AgentSecrets.CF_SECRET) ?: ""
        backendUrl.text = s.backendUrl
        engineUrl.text = s.engineUrl
        agentRoot.text = s.agentRoot
        autoStartBackend.isSelected = s.autoStartBackend
        approveEdits.select(s.approveEdits)
        approveCommands.select(s.approveCommands)
        approveFileOps.select(s.approveFileOps)
        maxSteps.number = s.maxSteps.coerceIn(1, 100)
        autoCheck.isSelected = s.autoCheck
        verifyBeforeFinish.isSelected = s.verifyBeforeFinish
        maxTokens.number = s.maxTokens.coerceIn(256, 32768)
        temperature.text = s.temperature.toString()
        thorough.isSelected = s.thorough
        learnFromMistakes.isSelected = s.learnFromMistakes
        pinSystemPrompt.isSelected = s.pinSystemPrompt
        confirmTarget.isSelected = s.confirmTarget
        refinePrompt.select(s.refinePrompt)
        tIdle.number = s.timeoutIdle; tGen.number = s.timeoutGeneration; tTurn.number = s.timeoutTurnMinutes
        tRetries.number = s.timeoutRetries; tRequest.number = s.timeoutRequest
        val t = Timeouts.current()
        tNow.text = "지금 적용: 응답 없음 ${t.streamIdle}s · 생성 ${t.generation}s · 요청 ${t.turnMinutes}분 · 재시도 ${t.retries}회 · 일반 ${t.request}s"
        refreshTokenState()
    }
}
