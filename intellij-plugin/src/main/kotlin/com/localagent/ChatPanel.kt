package com.localagent

import com.google.gson.JsonParser
import com.intellij.ide.ui.LafManagerListener
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.editor.colors.EditorColorsManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.ui.JBColor
import com.intellij.ui.jcef.JBCefApp
import com.intellij.ui.jcef.JBCefBrowser
import com.intellij.ui.jcef.JBCefBrowserBase
import com.intellij.ui.jcef.JBCefJSQuery
import com.intellij.util.ui.JBUI
import com.intellij.util.ui.UIUtil
import java.awt.BorderLayout
import java.awt.Color
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.swing.JComponent
import javax.swing.JLabel
import javax.swing.JPanel
import javax.swing.SwingConstants
import javax.swing.UIManager

private val HELP = """**사용법** — 자연어로 요청하면 됩니다. 예:
- "장바구니에 쿠폰 할인 기능 추가하고 테스트 돌려줘"
- "이 함수 왜 느린지 봐줘" (에디터에서 코드 선택 후)
- "/rule 마이그레이션 폴더는 고치지 마" → 규칙으로 저장 (승인 후)
- "엔진 시작해줘" / "모델 상태"

**슬래시 명령**
- `/new` 새 대화 · `/stop` 중단 · `/undo` 마지막 턴의 파일 변경 되돌리기 · `/log` 작업 로그 콘솔 열기
- `/model` 엔진 상태 · `/model start` Qwen4 켜기 · `/model stop` 끄기 (다시 켤 때까지 꺼져 있음)
- **🧊 3D** 버튼 또는 `/3d` 그림이나 글로 3D 모델 · 텍스처 · 리깅 만들기 (그림을 첨부하고 `/3d 이름`)
- **🎬 2D** 버튼 또는 `/2d` 게임 컷신 영상 · 캐릭터 스프라이트 시트 (`/2d` 만 치면 도움말)
- `/model 3d` · `/model 2d` · `/model off` 엔진 전환 (메모리 때문에 Qwen4 · 3D · 2D 중 하나만 켜집니다)
- `/rule 내용` 이 프로젝트 규칙 추가 (승인 후 저장) · `/rule global 내용` 모든 프로젝트 · `/rules` 목록 · `/rule delete id`
- `/reindex` 서버 색인 다시 만들기
- `/arch 분석` 코드·문서 색인 + 코딩 스타일 + 아키텍처 분석 (1~3분) · `/arch` 보기 · `/arch 저장` (.yang/architecture.md 를 고친 뒤)
- 에이전트도 필요하면 스스로 ANALYZE(프로젝트 분석)를 요청합니다 (승인 창)

**디버깅**
- `/ask 질문` → 파일을 고치지 않고 코드·프로젝트에 대해 답변 (근거 파일:줄 포함) · 입력창 작업 방식에서 **코드·프로젝트 질문** 선택도 가능
- `/refine 하고 싶은 일` → 요청을 목표·대상·지킬 것·영향 확인·완료 조건으로 정리해 입력창에 넣어 줌 (입력창의 ✨ 다듬기 버튼과 같음)
- `/compact` → 대화를 요약해 압축 (길어진 대화로 느려졌을 때 · 앞 작업 내용은 요약으로 유지)
- `/timeout` → 시간 제한 보기·바꾸기 (예: `/timeout idle 300` · `/timeout retry 3` · `/timeout reset`)
- `/debug 증상` → 재현(실행) → 원인 위치 → 가설 → 임시 로그 → 수정 → 재검증 → 정리 순서로 버그 잡기
  예) `/debug 점프하면 캐릭터가 사라짐` · `/debug` (증상 없이: 실행해서 문제 찾기)
- `/play [web|python|flutter|godot|unity|cmd] [대상] [초]` → 게임·앱을 실행해 오류·콘솔·리소스 실패·프레임·화면 분석
- `/check` → 프로젝트 전체 정적 검사 (문법·타입·IDE 오류·리소스 경로)
- 파일을 고치면 IDE 진단을 바로 확인하고, 끝내기 전에 검사·관련 테스트를 돌려 새로 생긴 오류만 최대 3번 고치게 합니다 (남으면 그대로 보고)

**원격 모드**에서는 모델은 서버에서, 파일 수정과 검사·테스트는 현재 PC의 열린 프로젝트에서 수행합니다. 웹에서 보낸 작업도 이 IDE가 받아 실행합니다."""

/** Yang Coding 툴 윈도우: JCEF 로 채팅 UI(VS Code 확장과 동일한 chat.js/css)를 띄우고 세션과 연결한다. */
class ChatPanel(private val project: Project) : Disposable {
    companion object {
        val instances = ConcurrentHashMap<Project, ChatPanel>()
    }

    val component: JComponent
    private val browser: JBCefBrowser?
    private val query: JBCefJSQuery?
    private var swing: SwingChatView? = null
    private val approvals = ConcurrentHashMap<String, CompletableFuture<String>>()
    private val pending = mutableListOf<String>()
    @Volatile private var ready = false
    private val scheduler = Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "local-agent-status").apply { isDaemon = true } }
    private val log = AgentLogService.of(project)
    private val session = AgentSession(project, ::post, ::askApproval, log)
    private val workflowRunning = java.util.concurrent.atomic.AtomicBoolean(false)
    private val workflowCancelled = java.util.concurrent.atomic.AtomicBoolean(false)
    private var remoteInbox: RemoteWorkInbox? = null

    init {
        instances[project] = this
        if (!JBCefApp.isSupported()) {
            // Android Studio 기본 런타임 등 내장 브라우저가 없는 IDE → Swing 채팅 화면 (같은 이벤트·같은 기능)
            browser = null
            query = null
            val view = SwingChatView { raw -> runCatching { onMessage(raw) }.onFailure { post(mapOf("type" to "notice", "level" to "error", "text" to (it.message ?: it.toString()))) } }
            swing = view
            component = view.component
            ready = true
            scheduler.scheduleWithFixedDelay({ runCatching { statusTick() } }, 1, 4, TimeUnit.SECONDS)
            if (AgentSettings.current.autoStartBackend)
                pooled { BackendLauncher.ensureRunning(project.basePath)?.let { post(mapOf("type" to "notice", "level" to "warn", "text" to it)) } }
        } else {
            browser = JBCefBrowser()
            query = JBCefJSQuery.create(browser as JBCefBrowserBase)
            query.addHandler { raw ->
                runCatching { onMessage(raw) }.onFailure { post(mapOf("type" to "notice", "level" to "error", "text" to (it.message ?: it.toString()))) }
                null
            }
            browser.loadHTML(buildHtml())
            component = browser.component
            Disposer.register(this, browser)
            Disposer.register(this, query)
            scheduler.scheduleWithFixedDelay({ runCatching { statusTick() } }, 1, 4, TimeUnit.SECONDS)
            ApplicationManager.getApplication().messageBus.connect(this)
                .subscribe(LafManagerListener.TOPIC, LafManagerListener { applyTheme() })
        }
        // 웹 관리 페이지에서 '이 PC 의 경로'로 등록한 프로젝트를 찾아 올린다 (켜질 때 + 10분마다)
        scheduler.scheduleWithFixedDelay({
            if (Clients.remote) runCatching {
                val done = RemoteIndex.syncPending(log)
                if (done.isNotEmpty()) notice("원격 등록 프로젝트를 올려 분석을 시작했습니다: ${done.joinToString(", ")}")
            }
        }, 5, 600, TimeUnit.SECONDS)
        projectRoot(project)?.let { root ->
            remoteInbox = RemoteWorkInbox(root, { session.running || workflowRunning.get() },
                { text, mcp, cancelled ->
                    if (mcp) { // MCP 로 맡긴 작업은 묻지 않고 바로 시작한다 (내용은 화면에 남긴다)
                        post(mapOf("type" to "notice", "level" to "info", "text" to "MCP 작업을 바로 시작합니다 (되돌릴 수 없는 명령만 확인):\n\n$text"))
                        !cancelled()
                    } else askCancellableApproval("run", "웹에서 전달한 원격 작업", "$root\n\n$text", cancelled) != "deny"
                },
                { text, mode, docRefs, mcp -> runWorkflowTask(text, mode, docRefs, mcp) },
                { if (workflowRunning.get()) { workflowCancelled.set(true); session.stop(); approvals.values.forEach { it.complete("deny") } } }, ::notice)
        }
    }

    override fun dispose() {
        closed = true
        RunKit.stopAllServers() // RUN 으로 백그라운드에 띄운 서버 정리
        workflowCancelled.set(true)
        remoteInbox?.close()
        instances.remove(project, this)
        session.stop()
        scheduler.shutdownNow()
        approvals.values.forEach { it.complete("deny") }
    }

    // ---- Kotlin → 웹뷰 -----------------------------------------------------------
    /** 입력창 설정 (요청 다듬기 방식 · 정밀 모드) */
    private fun postPrefs() = post(mapOf("type" to "prefs", "refine" to AgentSettings.current.refinePrompt))

    /** 요청 다듬기: 정리한 요청을 입력창에 돌려준다 (사용자가 고친 뒤 보냄) */
    private fun refine(text: String) {
        if (text.isBlank()) return post(mapOf("type" to "refined", "error" to "먼저 하고 싶은 일을 자연어로 적어 주세요."))
        val ctx = runCatching { editorContext() }.getOrElse { EditorContext() } // editorContext 는 EDT 에서 읽어 옴 (pooled 스레드에서 호출)
        try {
            post(mapOf("type" to "refined", "text" to session.refine(text, ctx), "original" to text))
        } catch (e: Exception) {
            post(mapOf("type" to "refined", "error" to "요청 정리 실패: ${e.message}"))
        }
    }

    /** 현재 프로젝트의 하네스 체크리스트와 코딩 방향성을 모아 모달로 전달한다. */
    private fun sendDirection() {
        val root = projectRoot(project)
        val st = session.directionState
        val s = AgentSettings.current
        val data = mutableMapOf<String, Any?>(
            "mode" to st.mode,
            "running" to st.running,
            "step" to st.step,
            "maxSteps" to if (st.goal.isBlank()) s.maxSteps else st.maxSteps,
            "verify" to if (st.goal.isBlank()) s.harnessVerify else st.verify,
            "checkRound" to st.checkRound,
            "goal" to st.goal,
            "recentRequests" to st.recentRequests,
            "repoInfo" to st.repoInfo,
            "gitBranch" to st.gitBranch,
            "architecture" to st.architecture,
            "rules" to st.rules,
            "methods" to st.methods,
            "filesRead" to st.filesRead,
            "filesEdited" to st.filesEdited,
            "pendingImpact" to st.pendingImpact,
        )
        if (root != null) {
            if ((data["repoInfo"] as? String).isNullOrBlank()) data["repoInfo"] = "${RemoteIndex.projectName(root)} · $root"

            if ((data["architecture"] as? String).isNullOrBlank()) {
                val localArch = root.resolve(".yang/architecture.md")
                if (Files.isRegularFile(localArch)) data["architecture"] = runCatching { Files.readString(localArch) }.getOrDefault("")
            }
            if ((data["architecture"] as? String).isNullOrBlank() || (data["rules"] as? String).isNullOrBlank() || (data["methods"] as? String).isNullOrBlank()) {
                runCatching {
                    val body = mapOf("query" to "", "project" to RemoteIndex.projectName(root), "attachment_project" to RemoteIndex.projectName(root), "top_k" to 1)
                    val ctx = Clients.post("/api/context", body, 8)
                    fun str(k: String) = ctx.get(k)?.takeIf { !it.isJsonNull }?.asString.orEmpty()
                    if ((data["architecture"] as? String).isNullOrBlank()) data["architecture"] = str("architecture")
                    if ((data["rules"] as? String).isNullOrBlank()) data["rules"] = ctx.getAsJsonArray("rules")?.map { com.localagent.harness.Rules.fromJson(it.asJsonObject) }
                        ?.joinToString("\n") { "[${it.id}] ${com.localagent.harness.Rules.summary(it)}" }.orEmpty()
                    if ((data["methods"] as? String).isNullOrBlank()) data["methods"] = str("methods")
                    ctx.getAsJsonObject("repo")?.let { r ->
                        val n = r.get("name")?.takeIf { !it.isJsonNull }?.asString.orEmpty()
                        if (n.isNotBlank()) data["repoInfo"] = "$n · ${r.get("profile")?.takeIf { !it.isJsonNull }?.asString.orEmpty()} · ${r.get("language")?.takeIf { !it.isJsonNull }?.asString.orEmpty()} · $root"
                    }
                }
            }
        }
        post(mapOf("type" to "directionData", "data" to data))
    }

    private fun post(msg: Map<String, Any?>) {
        swing?.let { it.render(msg); return }
        val json = Clients.gson.toJson(msg)
        synchronized(pending) {
            if (!ready) { pending += json; return }
        }
        exec("window.dispatchEvent(new MessageEvent('message', {data: $json}));")
    }

    private fun exec(js: String) {
        browser?.cefBrowser?.executeJavaScript(js, browser.cefBrowser.url, 0)
    }

    // 원격에서 4초마다 상태 요청 3개씩 보내던 것을 줄인다: 화면이 보일 때만 · 작업 중엔 쉼 · 원격은 약 16초 간격 ·
    // 모델 목록은 다운로드 중일 때만 자주
    private var statusN = 0
    private var cachedModels: com.google.gson.JsonArray? = null
    private fun downloading() = cachedModels?.any { it.isJsonObject && it.asJsonObject.get("downloading")?.asBoolean == true } == true

    private fun statusTick() {
        val k = statusN++
        val every = if (Clients.remote) 4 else 1
        if (!downloading() && k > 0 && (!component.isShowing || session.running || k % every != 0)) return
        pushStatus(refreshModels = downloading() || cachedModels == null || k % (every * 5) == 0)
    }

    private fun pushStatus(refreshModels: Boolean = true) {
        val backendUp = Clients.backendAlive()
        if (backendUp) pooled { runCatching { peek3d() }; runCatching { peek2d() } }
        val eng = Clients.engineHealth()?.getAsJsonObject("model")
        if (backendUp && refreshModels) runCatching { Clients.get("/api/models", 3).getAsJsonArray("catalog") }.getOrNull()?.let { cachedModels = it }
        val models = if (backendUp) cachedModels else null
        val status = mapOf(
            "type" to "status",
            "backend" to backendUp,
            "engine" to eng?.let { mapOf("name" to it.get("model_name").asString, "ctx" to it.get("n_ctx").asInt) },
            "models" to (models?.map { Clients.gson.fromJson(it, Map::class.java) } ?: emptyList<Any>()),
            "repo" to session.repoName,
            "workspace" to project.name,
            "remote" to Clients.remote,
            "server" to if (Clients.remote) DefaultServer.effective() else "",
            "defaultServer" to DefaultServer.url,
            "error" to if (backendUp) "" else Clients.lastBackendError,
        )
        post(status)
    }

    // ---- 테마: IntelliJ 색을 VS Code CSS 변수로 매핑 -----------------------------------
    private fun hex(c: Color?) = c?.let { String.format("#%02x%02x%02x", it.red, it.green, it.blue) } ?: "inherit"

    private fun themeCss(): String {
        val scheme = EditorColorsManager.getInstance().globalScheme
        val dark = !JBColor.isBright()
        val font = UIUtil.getLabelFont()
        val accent = UIManager.getColor("Button.default.startBackground") ?: JBUI.CurrentTheme.Focus.focusColor()
        val vars = mapOf(
            "--vscode-foreground" to hex(UIUtil.getLabelForeground()),
            "--vscode-descriptionForeground" to hex(UIUtil.getContextHelpForeground()),
            "--vscode-sideBar-background" to hex(UIUtil.getPanelBackground()),
            "--vscode-panel-border" to hex(JBColor.border()),
            "--vscode-input-background" to hex(UIUtil.getTextFieldBackground()),
            "--vscode-input-foreground" to hex(UIUtil.getTextFieldForeground()),
            "--vscode-input-border" to hex(JBColor.border()),
            "--vscode-editorWidget-background" to hex(UIManager.getColor("EditorPane.inactiveBackground") ?: UIUtil.getPanelBackground()),
            "--vscode-textCodeBlock-background" to hex(scheme.defaultBackground),
            "--vscode-button-background" to hex(accent),
            "--vscode-button-hoverBackground" to hex(accent),
            "--vscode-button-foreground" to "#ffffff",
            "--vscode-button-secondaryBackground" to hex(UIManager.getColor("Button.startBackground") ?: UIUtil.getPanelBackground()),
            "--vscode-button-secondaryHoverBackground" to hex(UIManager.getColor("Button.startBackground") ?: UIUtil.getPanelBackground()),
            "--vscode-button-secondaryForeground" to hex(UIUtil.getLabelForeground()),
            "--vscode-focusBorder" to hex(JBUI.CurrentTheme.Focus.focusColor()),
            "--vscode-textLink-foreground" to hex(JBUI.CurrentTheme.Link.Foreground.ENABLED),
            "--vscode-progressBar-background" to hex(JBUI.CurrentTheme.Focus.focusColor()),
            "--vscode-errorForeground" to if (dark) "#f75464" else "#c7222d",
            "--vscode-testing-iconPassed" to if (dark) "#5fb865" else "#208a3c",
            "--vscode-editorWarning-foreground" to if (dark) "#d6ae58" else "#a46704",
            "--vscode-font-family" to "'${font.family}', -apple-system, sans-serif",
            "--vscode-font-size" to "${font.size}px",
            "--vscode-editor-font-family" to "'${scheme.editorFontName}', monospace",
        )
        return ":root{color-scheme:${if (dark) "dark" else "light"};" + vars.entries.joinToString("") { "${it.key}:${it.value};" } + "}"
    }

    private fun applyTheme() {
        val css = Clients.gson.toJson(themeCss())
        exec("document.getElementById('theme').textContent = $css;")
    }

    private fun resource(name: String) =
        javaClass.getResourceAsStream("/chat-ui/$name")?.readAllBytes()?.decodeToString() ?: error("리소스 없음: $name")

    private fun buildHtml(): String {
        val send = query!!.inject("s")
        // VS Code 웹뷰 API 를 흉내 내는 shim → chat.js 를 수정 없이 재사용
        val shim = """
            window.__send = function(s){ $send };
            window.acquireVsCodeApi = function(){ return {
              postMessage: function(m){ window.__send(JSON.stringify(m)); },
              setState: function(){}, getState: function(){ return undefined; } }; };
        """.trimIndent()
        return """<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<style id="theme">${themeCss()}</style>
<style>${resource("chat.css")}</style>
</head><body data-host="intellij">
  <header id="status"><span class="dot"></span><span id="status-text">연결 확인 중…</span></header>
  <section id="setup" hidden></section>
  <main id="log" aria-live="polite"></main>
  <form id="composer">
    <textarea id="input" rows="3" placeholder="무엇을 만들까요? (Enter 전송 · Shift+Enter 줄바꿈 · /help)"></textarea>
    <div class="row">
      <span class="hint" id="hint"></span>
      <button type="button" id="stop" class="secondary" hidden>중단</button>
      <button type="submit" id="send">보내기</button>
    </div>
  </form>
  <script>$shim</script>
  <script>${resource("chat.js")}</script>
  <script>window.__send(JSON.stringify({type:'ready'}));</script>
</body></html>"""
    }

    // ---- 승인 (백그라운드 스레드에서 블로킹 대기) --------------------------------------
    private fun askApproval(kind: String, title: String, detail: String): String =
        askCancellableApproval(kind, title, detail) { false }

    private fun askCancellableApproval(kind: String, title: String, detail: String, cancelled: () -> Boolean): String {
        val reqId = "ap${System.nanoTime()}"
        val future = CompletableFuture<String>()
        approvals[reqId] = future
        post(mapOf("type" to "approval", "reqId" to reqId, "kind" to kind, "title" to title, "detail" to detail))
        return try {
            var answer: String? = null
            while (answer == null) {
                if (cancelled()) future.complete("deny")
                try { answer = future.get(1, TimeUnit.SECONDS) }
                catch (_: java.util.concurrent.TimeoutException) { /* Recheck only this approval's cancellation. */ }
            }
            requireNotNull(answer)
        } finally { approvals.remove(reqId) }
    }

    // ---- 웹뷰 → Kotlin -----------------------------------------------------------
    private fun onMessage(raw: String) {
        val m = JsonParser.parseString(raw).asJsonObject
        fun s(k: String) = m.get(k)?.takeIf { !it.isJsonNull }?.asString ?: ""
        when (s("type")) {
            "ready" -> {
                val queued = synchronized(pending) { ready = true; pending.toList().also { pending.clear() } }
                queued.forEach { exec("window.dispatchEvent(new MessageEvent('message', {data: $it}));") }
                if (AgentSettings.current.autoStartBackend)
                    pooled { BackendLauncher.ensureRunning(project.basePath)?.let { post(mapOf("type" to "notice", "level" to "warn", "text" to it)) } }
            }
            "send" -> handleInput(s("text"), m.getAsJsonArray("attachments")?.map { it.asString } ?: emptyList())
            "pickFiles" -> ApplicationManager.getApplication().invokeLater { pickFiles() }
            "connectAgents" -> ApplicationManager.getApplication().invokeLater { connectAgents(project) }
            "menu3d" -> menu3d(m.getAsJsonArray("attachments")?.map { it.asString } ?: emptyList())
            "menu2d" -> menu2d(m.getAsJsonArray("attachments")?.map { it.asString } ?: emptyList())
            "attachData" -> pooled { uploadAttachment(s("key"), s("name"), s("data")) }
            "attachUris" -> m.getAsJsonArray("uris")?.map { it.asString }?.let { uris ->
                pooled {
                    uris.forEach { u ->
                        runCatching { if (u.startsWith("/")) java.nio.file.Path.of(u) else java.nio.file.Path.of(java.net.URI.create(u)) }
                            .getOrNull()?.let { attachPath(it) }
                    }
                }
            }
            "interject" -> interject(s("text"))
            "stop" -> { workflowCancelled.set(true); session.stop() }
            "skipIndex" -> session.skipIndexWait()
            "hello" -> postPrefs()
            "refine" -> { val t = s("text"); pooled { refine(t) } }
            "getDirection" -> pooled { sendDirection() }
            "new" -> newChat()
            "approval" -> approvals[s("reqId")]?.complete(s("answer"))
            "undo" -> pooled { undo() }
            "openDiff" -> session.originals[s("id")]?.let { before -> projectRoot(project)?.let { FileOps.showDiff(project, it, s("path"), before) } }
            "openFile" -> projectRoot(project)?.resolve(s("path"))?.let { p ->
                ApplicationManager.getApplication().invokeLater {
                    LocalFileSystem.getInstance().refreshAndFindFileByNioFile(p)?.let { FileEditorManager.getInstance(project).openFile(it, true) }
                }
            }
            "setup" -> pooled { notice(direct(ToolCall.Model(s("action"), s("model")))) }
            "startBackend" -> pooled { notice(BackendLauncher.ensureRunning(project.basePath) ?: "백엔드가 실행되었습니다.") }
            "configureRemote" -> ApplicationManager.getApplication().invokeLater { askTokenAndConnect() }
        }
    }

    /** 승인 없이 도구 하나를 바로 실행 (슬래시 명령·설정 카드) + 작업 로그 기록 */
    private fun direct(call: ToolCall): String {
        log.line("▶ (직접 실행) " + Protocol.describeCall(call), "tool")
        val result = session.runDirect(call)
        log.line(result.lines().joinToString("\n") { "    $it" }, if ("오류" in result) "error" else "result")
        return result
    }

    /** /rule 내용 · /rule global 내용 · /rule delete id — 모델이 초안을 만들고 승인 카드로 확인한 뒤 서버에 저장 */
    private fun ruleCommand(args: List<String>) {
        if (args.firstOrNull() == "delete" || args.firstOrNull() == "삭제") {
            val id = args.getOrNull(1).orEmpty()
            if (!Regex("^r[0-9a-f]{8}$").matches(id)) return post(mapOf("type" to "notice", "level" to "warn", "text" to "사용법: /rule delete r1234abcd (/rules 로 id 확인)"))
            return runCatching { Clients.del("/api/rules/$id", 8) }.fold(
                { post(mapOf("type" to "notice", "level" to "info", "text" to "규칙 $id 를 삭제했습니다.")) },
                { post(mapOf("type" to "notice", "level" to "error", "text" to "규칙 삭제 실패: ${it.message}")) })
        }
        val global = args.firstOrNull() == "global" || args.firstOrNull() == "전역"
        val text = (if (global) args.drop(1) else args).joinToString(" ")
        if (text.isBlank()) return post(mapOf("type" to "notice", "level" to "info", "text" to "사용법: `/rule 내용` (이 프로젝트) · `/rule global 내용` (모든 프로젝트) · `/rule delete id` · 목록은 `/rules`"))
        val r = direct(ToolCall.Rule(if (global) "global" else "project", text))
        post(mapOf("type" to "notice", "level" to if (r.contains("저장")) "info" else "warn", "text" to r))
    }

    private fun listRules() {
        val root = projectRoot(project)
        val proj = root?.let { session.repoName.ifBlank { RemoteIndex.projectName(it) } }.orEmpty()
        try {
            val res = Clients.get("/api/rules?project=${java.net.URLEncoder.encode(proj, Charsets.UTF_8).replace("+", "%20")}", 8)
            val items = res.getAsJsonArray("items")?.map { com.localagent.harness.Rules.fromJson(it.asJsonObject) }.orEmpty()
            if (items.isEmpty()) return post(mapOf("type" to "notice", "level" to "info", "text" to "등록된 규칙이 없습니다. `/rule 내용` 으로 추가하세요. (기본 규칙: git clean 금지)"))
            val lines = items.joinToString("\n") { r -> "- `${r.id}` ${if (r.scope == "global") "(모든 프로젝트) " else ""}${com.localagent.harness.Rules.summary(r)}${if (r.why.isNotEmpty()) " — ${r.why}" else ""}" }
            post(mapOf("type" to "notice", "level" to "info", "text" to "**규칙 ${items.size}개** (삭제: `/rule delete id`)\n$lines"))
        } catch (e: Exception) {
            post(mapOf("type" to "notice", "level" to "error", "text" to "규칙을 불러오지 못했습니다: ${e.message}"))
        }
    }

    /** 원격 접속: 서버 주소는 설치 파일에 고정 → 토큰만 입력하면 바로 접속 (주소가 없으면 설정 화면) */
    private fun askTokenAndConnect() {
        val url = DefaultServer.effective()
        if (url.isBlank()) {
            com.intellij.openapi.options.ShowSettingsUtil.getInstance().showSettingsDialog(project, AgentConfigurable::class.java)
            return
        }
        val token = com.intellij.openapi.ui.Messages.showPasswordDialog(project,
            "서버: ${url.removePrefix("http://").removePrefix("https://")}\n관리 페이지(서버 주소를 브라우저로 열기) → 접속 토큰에서 발급한 값을 붙여 넣으세요.",
            "Yang Coding 접속 토큰", null)?.trim()
        if (token.isNullOrBlank()) return
        AgentSecrets.set(AgentSecrets.TOKEN, token)
        AgentSettings.current.mode = "remote"
        pooled {
            val ok = Clients.backendAlive()
            notice(if (ok) "원격 서버 연결 성공: $url" else "연결 오류: ${Clients.lastBackendError}")
            pushStatus()
        }
    }

    private fun pooled(block: () -> Unit) = ApplicationManager.getApplication().executeOnPooledThread(block)

    private fun notice(text: String) =
        post(mapOf("type" to "notice", "level" to if ("오류" in text) "error" else "info", "text" to text.lineSequence().first()))

    fun newChat() {
        workflowCancelled.set(true)
        session.reset()
        approvals.values.forEach { it.complete("deny") }
        post(mapOf("type" to "cleared"))
    }

    private fun undo() {
        val cp = session.lastCheckpoint
        if (cp == null || cp.originals.isEmpty()) {
            post(mapOf("type" to "notice", "level" to "info", "text" to "되돌릴 변경이 없습니다.")); return
        }
        val n = cp.revert(project)
        post(mapOf("type" to "notice", "level" to "info", "text" to "${n}개 파일을 이전 상태로 되돌렸습니다."))
    }

    private fun editorContext(): EditorContext {
        var ctx = EditorContext()
        ApplicationManager.getApplication().invokeAndWait {
            val fem = FileEditorManager.getInstance(project)
            val base = project.basePath ?: ""
            fun rel(path: String) = path.removePrefix("$base/")
            val editor = fem.selectedTextEditor
            val file = editor?.virtualFile ?: fem.selectedFiles.firstOrNull()
            val sel = editor?.selectionModel?.takeIf { it.hasSelection() }
            ctx = EditorContext(
                file = file?.path?.let(::rel),
                selection = sel?.selectedText,
                selectionRange = sel?.let {
                    val doc = editor.document
                    "${file?.path?.let(::rel)}:${doc.getLineNumber(it.selectionStart) + 1}-${doc.getLineNumber(it.selectionEnd) + 1}"
                },
                openFiles = fem.openFiles.map { rel(it.path) },
            )
        }
        return ctx
    }

    // ---- 첨부 파일 (이미지 · PDF · MD) → 서버에서 분석 --------------------------------------
    /** 이번 세션에서 올린 첨부 (id → 분석 결과) */
    private val attached = ConcurrentHashMap<String, Attachment>()
    private class RawImage(val name: String, val data: String)
    /** 첨부한 그림 원본 (첨부 id → base64, 최근 5장). /3d 가 쓴다 */
    private val rawImages = java.util.Collections.synchronizedMap(object : LinkedHashMap<String, RawImage>() {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, RawImage>?) = size > 5
    })
    /** 분석은 못 했지만(Qwen4 꺼짐 등) /3d 에는 쓸 수 있는 마지막 그림 */
    @Volatile private var spareImage: RawImage? = null
    private val follow3d = java.util.concurrent.atomic.AtomicInteger()
    /** 이 창에서 알린 마지막 3D 작업 (다른 곳에서 시작한 새 작업을 알아채는 데 쓴다) */
    @Volatile private var seen3d = ""
    @Volatile private var peeked3d = 0L
    private val follow2d = java.util.concurrent.atomic.AtomicInteger()
    @Volatile private var seen2d = ""
    @Volatile private var peeked2d = 0L
    @Volatile private var closed = false

    private fun pickFiles() {
        val descriptor = com.intellij.openapi.fileChooser.FileChooserDescriptor(true, false, false, false, false, true)
            .withTitle("Yang Coding: 파일 첨부 (이미지 · PDF · MD)")
            .withDescription("화면 캡처·디자인 시안·PDF·MD 파일을 고르세요 (여러 개 가능, 파일당 25MB 까지)")
        com.intellij.openapi.fileChooser.FileChooser.chooseFiles(descriptor, project, null) { files ->
            pooled { files.forEach { f -> attachPath(f.toNioPath()) } }
        }
    }

    private fun attachPath(path: java.nio.file.Path) {
        val key = "h${System.nanoTime()}"
        val name = path.fileName.toString()
        try {
            if (Files.size(path) > 25L * 1024 * 1024) error("25MB 를 넘는 파일은 첨부할 수 없습니다")
            uploadAttachment(key, name, java.util.Base64.getEncoder().encodeToString(Files.readAllBytes(path)))
        } catch (e: Exception) {
            post(mapOf("type" to "attachment", "key" to key, "name" to name, "status" to "error", "detail" to (e.message ?: "읽기 실패")))
        }
    }

    /** 첨부를 서버에 올려 분석 (이미지는 비전 모델 · PDF 는 텍스트 추출 + 스캔 페이지 분석) */
    private fun uploadAttachment(key: String, name: String, data: String) {
        post(mapOf("type" to "attachment", "key" to key, "name" to name, "status" to "uploading"))
        log.line("[첨부] $name 업로드 · 분석 시작 (${"%,d".format(data.length * 3 / 4 / 1024)}KB)")
        val started = System.currentTimeMillis()
        try {
            val project = projectRoot(project)?.let { RemoteIndex.projectName(it) } ?: ""
            val res = Clients.post("/api/attachments", mapOf("name" to name, "data" to data, "project" to project), 900)
            val a = Attachment.from(res.getAsJsonObject("attachment"))
            attached[a.id] = a
            if (a.kind == "image") { rawImages[a.id] = RawImage(name, data); spareImage = null }
            val secs = "%.1f".format((System.currentTimeMillis() - started) / 1000.0)
            val pages = if (a.kind == "pdf") " · ${a.pages}쪽" + (if (a.visionPages > 0) " (이미지 분석 ${a.visionPages}쪽)" else "") else ""
            val detail = "${"%,d".format(a.chars)}자$pages · ${secs}초" + (if (a.notes.isNotEmpty()) "\n" + a.notes.joinToString("\n") else "")
            post(mapOf("type" to "attachment", "key" to key, "name" to a.name, "status" to "ready", "id" to a.id, "kind" to a.kind, "detail" to detail))
            log.line("[첨부] ${a.name} 분석 완료 · ${detail.replace("\n", " · ")}", "result")
        } catch (e: Exception) {
            post(mapOf("type" to "attachment", "key" to key, "name" to name, "status" to "error", "detail" to (e.message ?: "실패")))
            val image = Regex("\\.(png|jpe?g|webp)$", RegexOption.IGNORE_CASE).containsMatchIn(name)
            if (image) spareImage = RawImage(name, data)
            post(mapOf("type" to "notice", "level" to "warn", "text" to "첨부 실패 ($name): ${e.message}" + if (image) "\n이 그림으로 3D 모델은 만들 수 있습니다: `/3d 이름`" else ""))
            log.line("[첨부] $name 실패: ${e.message}", "error")
        }
    }

    // ---- 3D 모델 만들기 (/3d) ----------------------------------------------------------
    private fun command3d(arg: String, attachmentIds: List<String>) {
        val c = Model3D.parse(arg)
        when (c.action) {
            "viewer" -> return com.intellij.ide.BrowserUtil.browse(Clients.page("viewer3d"))
            "pick" -> return pickImage3d { make3d(c, it) }
            "copy" -> return copy3d(null)
            "status", "cancel", "save" -> {
                val j = Clients.get("/api/model3d/jobs").getAsJsonArray("jobs").firstOrNull()?.asJsonObject
                    ?: return notice("아직 만든 3D 모델이 없습니다.\n\n" + Model3D.HELP)
                when {
                    c.action == "save" -> save3d(j, c.text)
                    c.action == "status" -> { notice(Model3D.describe(j)); if (Model3D.active(j)) follow3d(j) }
                    !Model3D.active(j) -> notice("진행 중인 3D 작업이 없습니다.")
                    else -> { Clients.post("/api/model3d/jobs/${Model3D.id(j)}/cancel", emptyMap<String, Any>()); notice("3D 작업 '${Model3D.title(j)}' 을(를) 취소합니다.") }
                }
            }
            else -> make3d(c, attachmentIds.firstNotNullOfOrNull { rawImages[it] } ?: spareImage)
        }
    }

    /** 파일을 고르게 하고, 읽은 그림을 백그라운드에서 넘긴다 */
    private fun pickImage3d(use: (RawImage) -> Unit) = ApplicationManager.getApplication().invokeLater {
        val d = com.intellij.openapi.fileChooser.FileChooserDescriptor(true, false, false, false, false, false)
            .withTitle("Yang Coding: 3D 로 만들 그림").withDescription("PNG · JPG · WebP, 25MB 까지")
            .withFileFilter { it.extension?.lowercase() in Model3D.IMAGES }
        com.intellij.openapi.fileChooser.FileChooser.chooseFile(d, project, null) { f -> pooled { safe3d { use(readImage3d(f)) } } }
    }

    private fun readImage3d(f: com.intellij.openapi.vfs.VirtualFile): RawImage {
        val p = f.toNioPath()
        if (Files.size(p) > 25L * 1024 * 1024) error("그림은 25MB 까지 쓸 수 있습니다")
        return RawImage(f.name, java.util.Base64.getEncoder().encodeToString(Files.readAllBytes(p)))
    }

    private fun safe3d(block: () -> Unit) { runCatching(block).onFailure { notice("3D: ${it.message}") } }

    /** 종류·단계·이름을 묻고 만든다 (아무 스레드에서나 호출) */
    private fun ask3d(image: RawImage?) = ApplicationManager.getApplication().invokeLater {
        val dlg = Make3DDialog(project, image?.name)
        if (dlg.showAndGet()) { val c = dlg.command(); pooled { safe3d { make3d(c, image) } } }
    }

    /** 프로젝트 창에서 그림 파일 우클릭 */
    fun create3dFrom(f: com.intellij.openapi.vfs.VirtualFile) { pooled { safe3d { ask3d(readImage3d(f)) } } }

    /** 메뉴 (채팅의 🧊 3D 버튼 · 창 위쪽 아이콘 · Tools 메뉴) */
    fun menu3d(attachmentIds: List<String> = emptyList()) { pooled {
        val attached = attachmentIds.firstNotNullOfOrNull { rawImages[it] } ?: spareImage
        val on = runCatching { Clients.get("/api/engine/status", 8).get("online")?.asBoolean }.getOrNull() == true
        val items = buildList<Pair<String, () -> Unit>> {
            if (attached != null) add("첨부한 그림으로 만들기 — ${attached.name}" to { ask3d(attached) })
            add("그림 파일로 만들기…" to { pickImage3d { ask3d(it) } })
            add("글로 만들기…" to { ask3d(null) })
            add("만든 모델에 리깅 · 동작 넣기 · 정밀도 바꾸기…" to { more3d() })
            add("기존 에셋에서 리깅 · 동작 복사…" to { copy3d(null) })
            for ((label, word) in listOf("진행 상태" to "상태", "최근 결과를 프로젝트에 저장" to "저장", "모델 뷰어 열기 (브라우저)" to "뷰어", "진행 중인 작업 취소" to "취소"))
                add(label to { command3d(word, emptyList()) })
            add("Claude 등 외부 AI 연결 (MCP)…" to { ApplicationManager.getApplication().invokeLater { connectAgents(project) } })
            add((if (on) "Qwen4 끄기" else "Qwen4 켜기") to { notice(direct(ToolCall.Model(if (on) "stop" else "start", ""))) })
        }
        choose("3D 모델 (만들면 Qwen4 는 꺼집니다)", items) { it() }
    } }

    private fun make3d(c: Model3D.Cmd, image: RawImage?) {
        if (image == null && c.text.isEmpty()) return notice(Model3D.HELP)
        val body = if (image != null) mapOf("image_base64" to image.data, "name" to c.text.ifEmpty { image.name.substringBeforeLast('.') }, "prompt" to c.extra) else mapOf("prompt" to listOf(c.text, c.extra).filter { it.isNotEmpty() }.joinToString(", "))
        val j = Clients.post("/api/model3d/jobs", body + mapOf("kind" to c.kind, "up_to" to c.upTo, "rig_detail" to c.bones, "detail" to c.detail, "source" to "ide") + (if (c.texture > 0) mapOf("texture_size" to c.texture) else emptyMap()), 120)
        spareImage = null
        post(mapOf("type" to "attachments-used"))
        notice(Model3D.describe(j) + "\nQwen4 는 꺼집니다. `/3d 상태` · `/3d 취소`")
        follow3d(j)
    }

    /** 단계가 바뀌거나 끝나면 알린다 (마지막으로 시작한 작업 하나만 따라간다) */
    private fun follow3d(job: com.google.gson.JsonObject) {
        val mine = follow3d.incrementAndGet()
        seen3d = Model3D.id(job)
        pooled {
            var last = Model3D.status(job) + "/" + Model3D.step(job)
            var misses = 0
            while (!closed && follow3d.get() == mine) {
                Thread.sleep(5000)
                val j = try {
                    Clients.get("/api/model3d/jobs/${Model3D.id(job)}").also { misses = 0 }
                } catch (e: Exception) {
                    if (++misses >= 12) { notice("3D 작업 상태를 확인하지 못했습니다: ${e.message} (`/3d 상태` 로 다시 확인)"); return@pooled }
                    continue
                }
                val now = Model3D.status(j) + "/" + Model3D.step(j)
                if (now != last && !closed) { last = now; notice(Model3D.describe(j)) }
                if (!Model3D.active(j)) return@pooled
            }
        }
    }

    /** Claude(MCP)나 웹에서 시작한 3D 작업도 이 채팅에 알리고 따라간다 (상태 확인 때 10초마다) */
    private fun peek3d() {
        if (System.currentTimeMillis() - peeked3d < 10_000) return
        peeked3d = System.currentTimeMillis()
        val j = runCatching { Clients.get("/api/model3d/jobs", 5).getAsJsonArray("jobs").firstOrNull()?.asJsonObject }.getOrNull() ?: return // 예전 서버면 없음
        if (Model3D.id(j) == seen3d || !Model3D.active(j)) return
        notice("${Model3D.starter(j).ifEmpty { "다른 창" }}에서 시작한 3D 작업입니다.\n" + Model3D.describe(j))
        follow3d(j)
    }

    /** 고르기 창 (아무 스레드에서나 호출). 고른 뒤의 일은 백그라운드에서 */
    private fun <T> choose(title: String, items: List<Pair<String, T>>, then: (T) -> Unit) = ApplicationManager.getApplication().invokeLater {
        com.intellij.openapi.ui.popup.JBPopupFactory.getInstance().createPopupChooserBuilder(items.indices.toList())
            .setTitle(title)
            .setRenderer(com.intellij.ui.SimpleListCellRenderer.create("") { i: Int -> items[i].first })
            .setItemChosenCallback { i -> pooled { safe3d { then(items[i].second) } } }
            .createPopup().showCenteredInCurrentWindow(project)
    }

    /** 만든 모델을 골라 리깅·동작을 이어서 */
    private fun more3d() {
        val jobs = Clients.get("/api/model3d/jobs").getAsJsonArray("jobs").map { it.asJsonObject }.filter { Model3D.more(it).isNotEmpty() }
        if (jobs.isEmpty()) return notice("이어서 작업할 모델이 없습니다.")
        fun start(job: com.google.gson.JsonObject, upTo: String, move: String) {
            val j = Clients.post("/api/model3d/jobs", mapOf("from_job" to Model3D.id(job), "up_to" to upTo, "move" to move, "source" to "ide"))
            notice(Model3D.describe(j)); follow3d(j)
        }
        choose("이어서 작업할 모델", jobs.map { "${Model3D.title(it)}   ${Model3D.describe(it).lines()[1]}" to it }) { job ->
            choose(Model3D.title(job), Model3D.more(job)) { upTo ->
                if (upTo == "copy") copy3d(job)
                else if (upTo == "refine") choose("${Model3D.title(job)} — 정밀도", Model3D.details(Model3D.character(job)).map { (id, label) -> label to id }) { detail ->
                    choose("${Model3D.title(job)} — 텍스처", Model3D.TEXTURE.map { (size, label) -> label to size }) { size ->
                        val j = Clients.post("/api/model3d/jobs", mapOf("from_job" to Model3D.id(job), "detail" to detail, "texture_size" to size, "source" to "ide"))
                        notice(Model3D.describe(j)); follow3d(j)
                    }
                } else if (upTo == "bones") choose("${Model3D.title(job)} — 리깅 정밀도", Model3D.BONES.map { (id, label) -> label to id }) {
                    Clients.post("/api/model3d/jobs/${Model3D.id(job)}/bones", mapOf("rig_detail" to it))
                    notice("🧊 **${Model3D.title(job)}** 리깅 정밀도를 바꿨습니다: ${Model3D.BONES.first { b -> b.first == it }.second}")
                } else if (upTo == "animated") choose("${Model3D.title(job)} — 동작", Model3D.MOVES.map { (id, label) -> "$label ($id)" to id }) { start(job, upTo, it) }
                else start(job, upTo, "")
            }
        }
    }

    /** 기존 에셋의 리깅·동작을 만든 캐릭터에 옮긴다. to 를 안 주면 받을 모델부터 고른다 */
    private fun copy3d(to: com.google.gson.JsonObject?) {
        val jobs = Clients.get("/api/model3d/jobs").getAsJsonArray("jobs").map { it.asJsonObject }
        if (to == null) {
            val rows = jobs.filter(Model3D::canCopy)
            if (rows.isEmpty()) return notice("리깅 · 동작을 옮겨 받을 사람형 모델이 없습니다. 먼저 캐릭터를 만드세요.")
            return choose("리깅 · 동작을 옮겨 받을 모델", rows.map { "${Model3D.title(it)}   ${Model3D.describe(it).lines()[1]}" to it }) { copy3d(it) }
        }
        fun start(source: String) = choose("${Model3D.title(to)} — 무엇을 옮길까요", Model3D.COPY_MODE.map { (id, label) -> label to id }) { mode ->
            val j = Clients.post("/api/model3d/jobs", mapOf("from_job" to Model3D.id(to), "copy_from" to source, "copy_mode" to mode, "source" to "ide"))
            notice(Model3D.describe(j)); follow3d(j)
        }
        val assets = Clients.get("/api/model3d/assets").getAsJsonArray("assets").map { it.asJsonObject }
        choose("${Model3D.title(to)} ← 원본", listOf("FBX · GLB 파일 가져오기…" to "") + Model3D.copySources(assets, jobs, Model3D.id(to))) { source ->
            if (source.isEmpty()) importAsset3d { start(it) } else start(source)
        }
    }

    /** FBX · GLB 를 고르게 하고 서버에서 뼈대와 동작만 뽑는다. 뽑은 에셋의 id 를 넘긴다 */
    private fun importAsset3d(use: (String) -> Unit) = ApplicationManager.getApplication().invokeLater {
        val d = com.intellij.openapi.fileChooser.FileChooserDescriptor(true, false, false, false, false, false)
            .withTitle("Yang Coding: 리깅 · 동작을 가져올 에셋").withDescription("사람형 캐릭터의 FBX · GLB, 250MB 까지")
            .withFileFilter { it.extension?.lowercase() in Model3D.ASSETS }
        com.intellij.openapi.fileChooser.FileChooser.chooseFile(d, project, null) { f -> pooled { safe3d {
            val p = f.toNioPath()
            if (Files.size(p) > 250L * 1024 * 1024) error("파일은 250MB 까지 쓸 수 있습니다")
            notice("'${f.name}' 에서 뼈대와 동작을 읽는 중입니다…")
            val a = Clients.upload("/api/model3d/assets?name=" + java.net.URLEncoder.encode(f.name, Charsets.UTF_8).replace("+", "%20"), p)
            notice("'${a.get("name").asString}' 에서 뼈 ${a.get("bones").asInt}개, 동작 ${a.getAsJsonArray("clips").size()}개를 읽었습니다.")
            use(Model3D.id(a))
        } } }
    }

    // ---- 2D 애니메이션 (/2d) ------------------------------------------------------------
    private fun safe2d(block: () -> Unit) { runCatching(block).onFailure { notice("2D: ${it.message}") } }

    private fun jobs2d() = Clients.get("/api/anim2d/jobs").getAsJsonArray("jobs").map { it.asJsonObject }

    private fun command2d(arg: String, attachmentIds: List<String>) {
        val c = Anim2D.parse(arg)
        if (c.action == "page") return com.intellij.ide.BrowserUtil.browse(Clients.page("anim2d"))
        if (c.action == "make" && c.text.isEmpty() && c.move.isEmpty()) return notice(Anim2D.HELP)
        if (c.action != "make") {
            val j = (if (c.action == "more") jobs2d().firstOrNull { Anim2D.cut(it) && Anim2D.status(it) == "done" } else jobs2d().firstOrNull())
                ?: return notice((if (c.action == "more") "이어 만들 컷신이 없습니다." else "아직 만든 2D 작업이 없습니다.") + "\n\n" + Anim2D.HELP)
            when (c.action) {
                "save" -> save2d(j, c.text)
                "more" -> if (c.text.isEmpty()) notice("다음 장면에서 일어날 일을 적으세요: `/2d 이어서 He sheathes the sword and walks away`")
                    else make2d(mapOf("kind" to "cutscene", "from_job" to Anim2D.id(j), "prompt" to c.text), null)
                "status" -> { notice(Anim2D.describe(j)); if (Anim2D.active(j)) follow2d(j) }
                else -> if (!Anim2D.active(j)) notice("진행 중인 2D 작업이 없습니다.")
                    else { Clients.post("/api/anim2d/jobs/${Anim2D.id(j)}/cancel", emptyMap<String, Any>()); notice("2D 작업 '${Anim2D.title(j)}' 을(를) 취소합니다.") }
            }
            return
        }
        val image = attachmentIds.firstNotNullOfOrNull { rawImages[it] } ?: spareImage
        if (c.kind == "illust") {
            if (c.text.isEmpty()) return notice("그릴 그림을 적으세요: `/2d 그림 캐릭터 극장판 a silver-haired swordswoman in a red cape`")
            return make2d(mapOf("kind" to "illust", "prompt" to c.text, "use" to c.use.ifEmpty { "free" }, "style" to c.style.ifEmpty { "anime" }, "count" to 2), image)
        }
        if (c.kind == "sprite" && image == null) return notice("캐릭터 그림을 첨부하고 다시 보내세요 (예: 그림 첨부 + `/2d 걷기`).")
        make2d(if (c.kind == "cutscene") mapOf("kind" to "cutscene", "prompt" to c.text) else mapOf("kind" to "sprite", "move" to c.move.ifEmpty { "idle" }, "prompt" to c.text), image)
    }

    /** 메뉴 (채팅의 🎬 2D 버튼 · 창 위쪽 아이콘 · Tools 메뉴) */
    fun menu2d(attachmentIds: List<String> = emptyList()) { pooled {
        val attached = attachmentIds.firstNotNullOfOrNull { rawImages[it] } ?: spareImage
        val items = buildList<Pair<String, () -> Unit>> {
            add("일러스트 그리기 — 캐릭터 · 배경 · 스토리 씬 · 카드 · 아이템…" to { askIllust(null) })
            if (attached != null) add("일러스트 — 첨부한 그림을 다시 그리기 (${attached.name})…" to { askIllust(attached) })
            add("컷신 만들기 — 글로만…" to { ask2d(false, null) })
            add("컷신 만들기 — 첫 장면 그림 고르기…" to { pickImage3d { ask2d(false, it) } })
            if (attached != null) add("컷신 만들기 — 첨부한 그림이 첫 장면 (${attached.name})…" to { ask2d(false, attached) })
            add("캐릭터 동작 (스프라이트 시트) — 그림 고르기…" to { pickImage3d { ask2d(true, it) } })
            if (attached != null) add("캐릭터 동작 (스프라이트 시트) — 첨부한 그림 (${attached.name})…" to { ask2d(true, attached) })
            add("컷신 이어 만들기 (마지막 장면에서)…" to { more2d() })
            for ((label, word) in listOf("진행 상태" to "상태", "최근 결과를 프로젝트에 저장" to "저장", "웹 화면 열기 (브라우저)" to "화면", "진행 중인 작업 취소" to "취소"))
                add(label to { command2d(word, emptyList()) })
            add("엔진 전환 (Qwen4 · 3D · 2D)…" to { pickEngine() })
        }
        choose("2D 애니메이션 (만들면 Qwen4 · 3D 스튜디오는 꺼집니다)", items) { it() }
    } }

    /** 엔진 전환: 메모리 때문에 Qwen4 · 3D · 2D 중 하나만 */
    fun pickEngine() { pooled {
        val now = runCatching { Clients.get("/api/mode", 8).get("mode")?.asString }.getOrNull() ?: "?"
        fun mark(m: String) = if (m == now) " — 지금 켜짐" else ""
        choose("엔진 전환 (지금: $now)", listOf("Qwen4 (코딩)${mark("coding")}" to "start", "3D 작업${mark("3d")}" to "3d", "2D 영상${mark("2d")}" to "2d", "모두 끄기${mark("off")}" to "off")) {
            notice(direct(ToolCall.Model(it, "")))
        }
    } }

    private fun ask2d(sprite: Boolean, image: RawImage?, after: com.google.gson.JsonObject? = null) = ApplicationManager.getApplication().invokeLater {
        val dlg = Make2DDialog(project, sprite, image?.name, after?.let(Anim2D::title))
        if (dlg.showAndGet()) { val body = dlg.body() + (after?.let { mapOf("from_job" to Anim2D.id(it)) } ?: emptyMap()); pooled { safe2d { make2d(body, image) } } }
    }

    private fun askIllust(image: RawImage?) = ApplicationManager.getApplication().invokeLater {
        val dlg = IllustDialog(project, image?.name)
        if (dlg.showAndGet()) { val body = dlg.body(); pooled { safe2d { make2d(body, image) } } }
    }

    private fun more2d() {
        val rows = jobs2d().filter { Anim2D.cut(it) && Anim2D.status(it) == "done" }
        if (rows.isEmpty()) return notice("이어 만들 컷신이 없습니다. 먼저 컷신을 만드세요.")
        choose("이어 만들 컷신", rows.map { Anim2D.title(it) to it }) { ask2d(false, null, it) }
    }

    private fun make2d(body: Map<String, Any>, image: RawImage?) {
        val all = body + (image?.let { mapOf("image_base64" to it.data) + (if ("name" in body) emptyMap() else mapOf("name" to it.name.substringBeforeLast('.'))) } ?: emptyMap()) + mapOf("source" to "ide")
        val j = Clients.post("/api/anim2d/jobs", all, 120)
        if (image != null) { spareImage = null; post(mapOf("type" to "attachments-used")) }
        notice(Anim2D.describe(j) + "\nQwen4 와 3D 스튜디오는 꺼집니다. `/2d 상태` · `/2d 취소`")
        follow2d(j)
    }

    /** 단계가 바뀌거나 끝나면 알린다 (마지막으로 시작한 작업 하나만) */
    private fun follow2d(job: com.google.gson.JsonObject) {
        val mine = follow2d.incrementAndGet()
        seen2d = Anim2D.id(job)
        pooled {
            var last = Anim2D.mark(job)
            var misses = 0
            while (!closed && follow2d.get() == mine) {
                Thread.sleep(5000)
                val j = try {
                    Clients.get("/api/anim2d/jobs/${Anim2D.id(job)}").also { misses = 0 }
                } catch (e: Exception) {
                    if (++misses >= 12) { notice("2D 작업 상태를 확인하지 못했습니다: ${e.message} (`/2d 상태` 로 다시 확인)"); return@pooled }
                    continue
                }
                if (Anim2D.mark(j) != last && !closed) { last = Anim2D.mark(j); notice(Anim2D.describe(j)) }
                if (!Anim2D.active(j)) return@pooled
            }
        }
    }

    /** Claude(MCP)나 웹에서 시작한 2D 작업도 이 채팅에 알리고 따라간다 */
    private fun peek2d() {
        if (System.currentTimeMillis() - peeked2d < 10_000) return
        peeked2d = System.currentTimeMillis()
        val j = runCatching { Clients.get("/api/anim2d/jobs", 5).getAsJsonArray("jobs").firstOrNull()?.asJsonObject }.getOrNull() ?: return // 예전 서버면 없음
        if (Anim2D.id(j) == seen2d || !Anim2D.active(j)) return
        notice("${Anim2D.starter(j).ifEmpty { "다른 창" }}에서 시작한 2D 작업입니다.\n" + Anim2D.describe(j))
        follow2d(j)
    }

    private fun save2d(j: com.google.gson.JsonObject, folder: String) {
        val root = projectRoot(project)?.toAbsolutePath()?.normalize() ?: return notice("프로젝트를 먼저 여세요.")
        if (Anim2D.status(j) != "done") return notice("아직 끝나지 않았습니다.")
        val dir = root.resolve(folder.ifEmpty { if (Anim2D.illust(j)) "assets/art" else "assets/animations" }).normalize()
        if (!dir.startsWith(root)) return notice("프로젝트 안의 폴더만 쓸 수 있습니다.")
        val name = Model3D.safeName(Anim2D.title(j))
        var base = name
        var n = 2
        while (Files.exists(dir.resolve(Anim2D.firstName(j, base)))) base = "${name}_${n++}" // 있는 것은 덮어쓰지 않는다
        val list = Anim2D.saveList(j, base)
        if (list.isEmpty()) return notice("저장할 파일이 없습니다.")
        var bytes = 0L
        for ((from, to) in list) {
            val data = Clients.bytes(from)
            val target = dir.resolve(to)
            Files.createDirectories(target.parent)
            Files.write(target, data)
            bytes += data.size
        }
        val shown = dir.resolve(Anim2D.firstName(j, base))
        com.intellij.openapi.vfs.LocalFileSystem.getInstance().refreshAndFindFileByNioFile(shown)
        notice("저장했습니다: `${root.relativize(shown)}` (파일 ${list.size}개 · ${"%.1f".format(bytes / 1048576.0)}MB)")
    }

    private fun save3d(j: com.google.gson.JsonObject, folder: String) {
        val root = projectRoot(project)?.toAbsolutePath()?.normalize() ?: return notice("프로젝트를 먼저 여세요.")
        val (step, url) = Model3D.result(j) ?: return notice("아직 저장할 파일이 없습니다.")
        val dir = root.resolve(folder.ifEmpty { "assets/models" }).normalize()
        if (!dir.startsWith(root)) return notice("프로젝트 안의 폴더만 쓸 수 있습니다.")
        val base = "${Model3D.safeName(Model3D.title(j))}_$step"
        var target = dir.resolve("$base.glb")
        var n = 2
        while (Files.exists(target)) target = dir.resolve("${base}_${n++}.glb") // 있는 파일은 덮어쓰지 않는다
        val data = Clients.bytes(url)
        Files.createDirectories(dir)
        Files.write(target, data)
        com.intellij.openapi.vfs.LocalFileSystem.getInstance().refreshAndFindFileByNioFile(target)
        notice("저장했습니다: `${root.relativize(target)}` (${"%.1f".format(data.size / 1048576.0)}MB)")
    }

    fun handleInput(input: String, attachmentIds: List<String> = emptyList()) {
        val text = input.trim()
        if (text.isEmpty()) return
        if ((session.running || workflowRunning.get()) && text !in setOf("/stop", "/new", "/clear")) return notice("현재 작업이 끝나거나 중단된 뒤 요청하세요.")
        val atts = attachmentIds.mapNotNull { attached[it] }
        post(mapOf("type" to "user", "text" to text, "attachments" to atts.map { it.name }))
        if (text.startsWith("/")) {
            val parts = text.split(Regex("\\s+"))
            val arg = text.removePrefix(parts[0]).trim()
            when (parts[0]) {
                "/help" -> post(mapOf("type" to "notice", "level" to "info", "text" to HELP))
                "/new", "/clear" -> newChat()
                "/stop" -> { workflowCancelled.set(true); session.stop() }
                "/undo" -> pooled { undo() }
                "/log" -> log.show()
                "/model" -> pooled { // 엔진 상태 · 시작 · 중지 (모델은 Qwen4 하나)
                    notice(direct(ToolCall.Model(parts.getOrElse(1) { "status" }.lowercase(), parts.drop(2).joinToString(" "))))
                }
                "/3d" -> pooled { runCatching { command3d(arg, attachmentIds) }.onFailure { notice("3D: ${it.message}") } }
                "/2d" -> pooled { runCatching { command2d(arg, attachmentIds) }.onFailure { notice("2D: ${it.message}") } }
                "/rule", "/규칙" -> pooled { ruleCommand(parts.drop(1)) }
                "/rules" -> pooled { listRules() }
                "/refine", "/다듬기" -> if (arg.isBlank()) notice("/refine 하고 싶은 일 — 예) /refine BIZALERT 등록하면 담당자한테 알림 보내줘 → 정리한 요청을 입력창에 넣어 드립니다")
                    else { post(mapOf("type" to "refining")); pooled { refine(arg) } }
                "/compact", "/compress", "/압축" -> pooled {
                    notice("🗜️ 대화를 요약해 압축하는 중…")
                    notice(runCatching { session.compactNow() }.getOrElse { "압축 실패: ${it.message}" })
                }
                "/timeout", "/시간" -> pooled {
                    // /timeout · /timeout idle 300 · /timeout reset (IDE 설정에 저장 · -1 = 서버 값)
                    val st = AgentSettings.current
                    val parts = arg.split(Regex("\\s+")).filter { it.isNotBlank() }
                    val k = parts.getOrNull(0); val n = parts.getOrNull(1)?.toIntOrNull()
                    when {
                        k == null -> Timeouts.refresh(force = true)
                        k == "reset" -> { st.timeoutIdle = -1; st.timeoutGeneration = -1; st.timeoutTurnMinutes = -1; st.timeoutRetries = -1; st.timeoutRequest = -1; Timeouts.refresh(force = true) }
                        n == null || n < 0 -> return@pooled notice("숫자를 입력하세요 — 예) /timeout idle 300 (항목: idle · gen · turn · retry · request · reset)")
                        k == "idle" -> st.timeoutIdle = maxOf(20, n)
                        k == "gen" -> st.timeoutGeneration = n
                        k == "turn" -> st.timeoutTurnMinutes = n
                        k == "retry" -> st.timeoutRetries = minOf(5, n)
                        k == "request" -> st.timeoutRequest = maxOf(5, n)
                        else -> return@pooled notice("알 수 없는 항목: $k (idle · gen · turn · retry · request · reset)")
                    }
                    val t = Timeouts.current()
                    notice("시간 제한 (PC = 이 IDE 설정 · 서버 = 웹 관리 페이지 · 기본)\n" +
                        "- idle · 응답 없음 제한(초): ${t.streamIdle} (${t.source["streamIdle"]})\n" +
                        "- gen · 모델 1회 생성 최대(초, 0=무제한): ${t.generation} (${t.source["generation"]})\n" +
                        "- turn · 요청 1건 전체 최대(분, 0=무제한): ${t.turnMinutes} (${t.source["turnMinutes"]})\n" +
                        "- retry · 끊김 자동 재시도(회): ${t.retries} (${t.source["retries"]})\n" +
                        "- request · 일반 서버 요청(초): ${t.request} (${t.source["request"]})\n" +
                        "바꾸기: /timeout idle 300 · 서버 값으로 되돌리기: /timeout reset")
                }
                "/ask", "/질문" -> if (arg.isBlank()) notice("/ask 질문 — 예) /ask 로그인 흐름이 어떻게 돼? · /ask WidgetGrid 의 편집 모드는 어디서 저장해?")
                    else { val ctx = editorContext(); pooled { session.send(arg, ctx, atts, ask = true) } }
                "/debug" -> { val ctx = editorContext(); pooled { session.send(DebugKit.debugPrompt(arg), ctx, atts, debug = true) } }
                "/check" -> pooled { notice(direct(ToolCall.Check)) }
                "/play" -> pooled { notice(direct(ToolCall.Play(DebugKit.parsePlay(arg)))) }
                "/task", "/harness" -> post(mapOf("type" to "notice", "level" to "info", "text" to "하네스(체크리스트·테스트 우선) 모드는 없어졌습니다. 그냥 요청하면 끝내기 전에 검사가 자동으로 돕니다. 계속 지킬 것은 `/rule 내용` 으로 규칙에 추가하세요."))
                "/arch" -> pooled {
                    val root = projectRoot(project) ?: return@pooled notice("프로젝트 폴더를 먼저 여세요.")
                    val name = RemoteIndex.projectName(root)
                    val enc = java.net.URLEncoder.encode(name, Charsets.UTF_8).replace("+", "%20")
                    val local = root.resolve(".yang").resolve("architecture.md")
                    when (arg.trim()) {
                        "분석" -> {
                            notice("프로젝트를 올려 분석합니다: 코드·문서 임베딩 → 코딩 스타일 → 아키텍처 (1~3분).")
                            try {
                                val (summary, md) = RemoteIndex.analyze(root, log) { log.line("[분석] $it") }
                                if (md.isNotBlank()) runCatching { java.nio.file.Files.createDirectories(local.parent); java.nio.file.Files.writeString(local, md) }
                                notice("$summary\n\n${md.ifBlank { "(아키텍처 문서 없음)" }}")
                            } catch (e: Exception) { notice("분석 실패: ${e.message}") }
                        }
                        "저장" -> {
                            val md = runCatching { java.nio.file.Files.readString(local) }.getOrDefault("")
                            if (md.isBlank()) notice(".yang/architecture.md 가 없습니다. 먼저 /arch 로 받으세요.")
                            else { Clients.put("/api/arch/$enc", mapOf("markdown" to md)); notice("아키텍처 규칙을 저장했습니다. 다음 요청부터 적용됩니다.") }
                        }
                        else -> {
                            val r = runCatching { Clients.get("/api/arch/$enc") }.getOrNull()
                            val md = r?.get("markdown")?.takeIf { !it.isJsonNull }?.asString
                            if (md != null) runCatching { java.nio.file.Files.createDirectories(local.parent); java.nio.file.Files.writeString(local, md) }
                            val st = r?.get("status")?.takeIf { !it.isJsonNull }?.asString
                            val extra = when (st) { "analyzing" -> "\n\n(지금 다시 분석 중…)"; "error" -> "\n\n(최근 분석 실패: ${r.get("error")?.takeIf { !it.isJsonNull }?.asString})"; else -> "" }
                            notice((md ?: "아직 아키텍처 분석이 없습니다. /arch 분석 으로 시작하세요.") + extra +
                                "\n\n(/arch 분석 다시 분석 · .yang/architecture.md 를 고친 뒤 /arch 저장 하면 내 규칙으로 덮어씀)")
                        }
                    }
                }
                "/reindex" -> pooled {
                    // 로컬·원격 모두 이 PC 의 파일을 서버로 올려 색인한다 (로컬 레포 연결은 삭제됨)
                    projectRoot(project)?.let { RemoteIndex.ensure(it, log, force = true) }
                    notice("서버에서 재색인을 시작했습니다.")
                }
                else -> post(mapOf("type" to "notice", "level" to "warn", "text" to "알 수 없는 명령: ${parts[0]} (/help)"))
            }
            return
        }
        val ctx = editorContext()
        pooled {
            session.send(text, ctx, atts)
            // 작업이 끝날 무렵 들어와 반영되지 못한 끼어들기 → 새 요청으로 이어서 처리
            val left = session.drainInterjections()
            if (left.isNotEmpty()) ApplicationManager.getApplication().invokeLater { handleInput(left.joinToString("\n\n")) }
        }
    }

    /** 작업 중 끼어들기 (실행 중이 아니면 일반 요청으로) */
    private fun interject(text: String) {
        val t = text.trim()
        if (t.isEmpty()) return
        if (workflowRunning.get()) return notice("워크플로 실행 중에는 끼어들 수 없습니다. 중단한 뒤 보내 주세요.")
        if (!session.running) return handleInput(t)
        post(mapOf("type" to "user", "text" to "⚡ $t", "interject" to true))
        session.interject(t)
    }

    private fun loadLocalDocRefs(root: Path, docRefs: List<String>): Pair<String, List<Map<String, Any>>> {
        val used = mutableListOf<Map<String, Any>>()
        val parts = mutableListOf<String>()
        var budget = 24_000
        for (raw in docRefs) {
            val ref = raw.trim()
            if (ref.isEmpty()) continue
            if (Regex("^https?://", RegexOption.IGNORE_CASE).containsMatchIn(ref)) {
                used += mapOf("source" to ref, "status" to "server_remote_url", "note" to "서버에서 가져와 명세에 반영됨")
                continue
            }
            val target = runCatching {
                val p = Path.of(ref)
                if (p.isAbsolute) p else root.resolve(ref).normalize()
            }.getOrNull()
            if (target == null || !java.nio.file.Files.isRegularFile(target)) {
                used += mapOf("source" to ref, "status" to "not_found", "note" to "이 PC에서 파일을 찾지 못함")
                continue
            }
            try {
                val bytes = java.nio.file.Files.readAllBytes(target)
                if (bytes.take(4000).any { it == 0.toByte() }) {
                    used += mapOf("source" to ref, "status" to "skipped", "note" to "바이너리 파일")
                    continue
                }
                val limit = maxOf(1500, minOf(12_000, budget))
                val text = bytes.toString(Charsets.UTF_8).take(limit)
                budget = maxOf(0, budget - text.length)
                parts += "### 로컬 참고 문서: $ref\n$text"
                used += mapOf("source" to ref, "status" to "loaded_local", "chars" to text.length)
            } catch (_: Exception) {
                used += mapOf("source" to ref, "status" to "not_found", "note" to "읽기 실패")
            }
        }
        val section = if (parts.isNotEmpty()) "## 이 PC에서 직접 읽은 참고 문서\n" + parts.joinToString("\n\n") else ""
        return section to used
    }

    private fun collectExecutionReport(root: Path, docsUsed: List<Map<String, Any>>): Map<String, Any> {
        val cp = session.lastCheckpoint
        val run = session.lastRun
        val changedFiles = mutableListOf<Map<String, Any>>()
        var totalContentBudget = 160_000
        if (cp != null) {
            for ((absPath, before) in cp.originals) {
                if (changedFiles.size >= 60) break
                val p = Path.of(absPath)
                val rel = runCatching { root.relativize(p).toString().replace('\\', '/') }.getOrDefault(absPath)
                if (cp.binaries.containsKey(absPath)) {
                    changedFiles += mapOf("path" to rel, "action" to if (before == null) "created" else "modified",
                        "added" to 0, "removed" to 0, "diff" to "(바이너리 파일)", "content" to "")
                    continue
                }
                val after = runCatching { FileOps.read(p) }.getOrNull()
                val action = when { before == null -> "created"; after == null -> "deleted"; else -> "modified" }
                val (added, removed) = Protocol.lineDiffStats(before ?: "", after ?: "")
                val diff = Workflow.buildUnifiedDiff(before, after, rel)
                val cap = minOf(40_000, maxOf(0, totalContentBudget))
                val content = after?.take(cap) ?: ""
                totalContentBudget = maxOf(0, totalContentBudget - content.length)
                changedFiles += mapOf("path" to rel, "action" to action, "added" to added, "removed" to removed, "diff" to diff, "content" to content)
            }
            for ((from, to) in cp.moves) {
                val relTo = runCatching { root.relativize(Path.of(to)).toString().replace('\\', '/') }.getOrDefault(to)
                val relFrom = runCatching { root.relativize(Path.of(from)).toString().replace('\\', '/') }.getOrDefault(from)
                if (changedFiles.none { it["path"] == relTo }) {
                    changedFiles += mapOf("path" to relTo, "action" to "moved", "added" to 0, "removed" to 0, "diff" to "rename $relFrom -> $relTo", "content" to "")
                }
            }
        }
        return mapOf(
            "summary" to (run?.summary ?: "").take(12_000),
            "steps" to (run?.steps ?: 0),
            "duration_sec" to (run?.durationSec ?: 0.0),
            "outcome" to (run?.outcome ?: "완료"),
            "changed_files" to changedFiles,
            "verification_status" to (run?.verificationStatus ?: "not_run"),
            "test_results" to (run?.testResults ?: emptyList()),
            "tool_logs" to (run?.toolLogs ?: emptyList()),
            "docs_used" to docsUsed.take(30),
        )
    }

    private fun runWorkflowTask(text: String, mode: String, docRefs: List<String> = emptyList(), mcp: Boolean = false): Map<String, Any> {
        if (session.running || !workflowRunning.compareAndSet(false, true)) error("다른 작업이 실행 중입니다")
        workflowCancelled.set(false)
        post(mapOf("type" to "busy", "busy" to true))
        try {
            val root = projectRoot(project) ?: error("프로젝트 폴더를 먼저 여세요")
            val task = text
            if (workflowCancelled.get()) error("중단됨")
            val (docsSection, docsUsed) = loadLocalDocRefs(root, docRefs)
            val prompt = when (mode) {
                "change" -> Workflow.changePrompt(task, docsSection)
                else -> if (docsSection.isNotBlank()) "$docsSection\n\n$task" else task
            }
            session.send(prompt, editorContext(), mcp = mcp)
            if (workflowCancelled.get()) error("사용자가 중단했습니다")
            return collectExecutionReport(root, docsUsed)
        } finally { workflowRunning.set(false); post(mapOf("type" to "busy", "busy" to false)) }
    }
}
