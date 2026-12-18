package com.localagent

import com.google.gson.GsonBuilder
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.ide.CopyPasteManager
import com.intellij.openapi.progress.ProgressIndicator
import com.intellij.openapi.progress.ProgressManager
import com.intellij.openapi.progress.Task
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.DialogWrapper
import com.intellij.openapi.ui.Messages
import java.awt.datatransfer.StringSelection
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.PosixFilePermissions
import java.util.concurrent.TimeUnit
import javax.swing.BoxLayout
import javax.swing.JCheckBox
import javax.swing.JComponent
import javax.swing.JLabel
import javax.swing.JPanel

/**
 * 외부 AI 에이전트(Claude Code · Codex · Antigravity)에 Yang MCP 서버를 등록/해제하는 설정 파일 처리.
 *  - Claude Code : `claude mcp add -s user --transport http yang <url> [--header ...]` (CLI 가 없으면 ~/.claude.json)
 *  - Codex       : ~/.codex/config.toml 의 [mcp_servers.yang]
 *  - Antigravity : ~/.gemini/config/mcp_config.json 의 mcpServers.yang (serverUrl · headers)
 * VS Code 확장의 mcpConfig.ts 와 같은 규칙.
 */
object McpConfig {
    const val NAME = "yang"
    /** code_task · ide_task 는 몇 분 걸릴 수 있다 → 클라이언트 도구 시간 제한을 넉넉히 */
    const val TOOL_TIMEOUT_SEC = 1800

    /** stdio: 같은 컴퓨터의 yang-server 실행 파일 (원격이면 빈 값) */
    data class Target(val url: String, val token: String, val stdio: String = "")
    enum class Client(val label: String, val where: String) {
        CLAUDE("Claude Code", "claude mcp add -s user (사용자 전체)"),
        CLAUDE_DESKTOP("Claude 앱 (데스크톱)", "claude_desktop_config.json (서버가 있는 맥에서만)"),
        CODEX("Codex", "~/.codex/config.toml"),
        ANTIGRAVITY("Google Antigravity", "~/.gemini/config/mcp_config.json"),
    }

    var home: Path = Path.of(System.getProperty("user.home"))
    fun claudeJson(): Path = home.resolve(".claude.json")
    fun claudeDesktopJson(): Path {
        val os = System.getProperty("os.name").lowercase()
        val base = when {
            "mac" in os -> home.resolve("Library").resolve("Application Support")
            "win" in os -> System.getenv("APPDATA")?.let { Path.of(it) } ?: home.resolve("AppData").resolve("Roaming")
            else -> home.resolve(".config")
        }
        return base.resolve("Claude").resolve("claude_desktop_config.json")
    }
    fun codexToml(): Path = home.resolve(".codex").resolve("config.toml")
    fun antigravityJson(): Path = home.resolve(".gemini").resolve("config").resolve("mcp_config.json")

    private val gson = GsonBuilder().setPrettyPrinting().disableHtmlEscaping().create()

    // ── Codex (TOML) ──
    private val yangTable = Regex("""^\s*\[\s*mcp_servers\.(?:yang|"yang")(?:\.[^\]]*)?\s*\]\s*(#.*)?$""")
    private val anyTable = Regex("""^\s*\[""")

    fun removeCodexToml(text: String): String {
        val out = mutableListOf<String>()
        var skipping = false
        for (line in text.split("\n")) {
            if (yangTable.matches(line)) { skipping = true; continue }
            if (skipping && anyTable.containsMatchIn(line)) skipping = false
            if (!skipping) out += line
        }
        val body = out.joinToString("\n").replace(Regex("\n{3,}"), "\n\n").trimEnd()
        return if (body.isBlank()) "" else body + "\n"
    }

    /** TOML 기본 문자열 (JSON 이스케이프와 호환) */
    private fun tq(s: String) = gson.toJson(s)

    fun upsertCodexToml(text: String, t: Target): String {
        val block = buildList {
            add("[mcp_servers.$NAME]")
            add("url = ${tq(t.url)}")
            if (t.token.isNotEmpty()) add("http_headers = { \"Authorization\" = ${tq("Bearer ${t.token}")} }")
            add("startup_timeout_sec = 20")
            add("tool_timeout_sec = $TOOL_TIMEOUT_SEC")
        }.joinToString("\n")
        val rest = removeCodexToml(text)
        return (if (rest.isEmpty()) "" else rest + "\n") + block + "\n"
    }

    fun codexConnected(text: String) = text.split("\n").any { yangTable.matches(it) }

    // ── JSON ──
    fun parseJsonConfig(text: String, file: String): JsonObject {
        if (text.isBlank()) return JsonObject()
        val v = runCatching { JsonParser.parseString(text) }.getOrNull()
        if (v != null && v.isJsonObject) return v.asJsonObject
        throw IllegalStateException("$file 이 올바른 JSON 이 아니라 수정하지 않았습니다. 파일을 확인해 주세요.")
    }

    private fun withServer(text: String, file: String, entry: JsonObject): String {
        val cfg = parseJsonConfig(text, file)
        val servers = cfg.getAsJsonObject("mcpServers") ?: JsonObject().also { cfg.add("mcpServers", it) }
        servers.add(NAME, entry)
        return gson.toJson(cfg) + "\n"
    }

    private fun headers(t: Target) = JsonObject().apply { addProperty("Authorization", "Bearer ${t.token}") }

    fun upsertAntigravity(text: String, t: Target, file: String = "mcp_config.json") = withServer(text, file, JsonObject().apply {
        addProperty("serverUrl", t.url)
        if (t.token.isNotEmpty()) add("headers", headers(t))
        addProperty("timeoutSeconds", TOOL_TIMEOUT_SEC)
    })

    fun upsertClaudeJson(text: String, t: Target, file: String = ".claude.json") = withServer(text, file, JsonObject().apply {
        addProperty("type", "http")
        addProperty("url", t.url)
        if (t.token.isNotEmpty()) add("headers", headers(t))
    })

    fun upsertClaudeDesktop(text: String, t: Target, file: String = "claude_desktop_config.json"): String {
        check(t.stdio.isNotEmpty()) { "Claude 앱은 서버가 있는 맥에서만 연결할 수 있습니다. 이 PC 에서는 Claude Code 를 쓰세요." }
        return withServer(text, file, JsonObject().apply {
            addProperty("command", t.stdio)
            add("args", com.google.gson.JsonArray().apply { add("mcp") })
        })
    }

    fun removeJsonServer(text: String, file: String): String {
        val cfg = parseJsonConfig(text, file)
        cfg.getAsJsonObject("mcpServers")?.remove(NAME)
        return gson.toJson(cfg) + "\n"
    }

    fun jsonConnected(text: String) = runCatching { parseJsonConfig(text, "").getAsJsonObject("mcpServers")?.has(NAME) == true }.getOrDefault(false)

    fun claudeAddArgs(t: Target): List<String> =
        listOf("mcp", "add", "-s", "user", "--transport", "http", NAME, t.url) +
            (if (t.token.isNotEmpty()) listOf("--header", "Authorization: Bearer ${t.token}") else emptyList())

    // ── 파일 · 실행 ──
    private fun read(p: Path): String = runCatching { Files.readString(p) }.getOrDefault("")

    /** 원자적으로 바꿔 쓴다 (기존 파일은 .yang-bak 으로 한 번 남긴다 · 권한 600 — 토큰이 들어가므로) */
    fun write(p: Path, text: String) {
        Files.createDirectories(p.parent)
        val bak = p.resolveSibling(p.fileName.toString() + ".yang-bak")
        if (Files.exists(p) && !Files.exists(bak)) Files.copy(p, bak)
        val tmp = p.resolveSibling(p.fileName.toString() + ".${ProcessHandle.current().pid()}.tmp")
        Files.writeString(tmp, text)
        runCatching { Files.setPosixFilePermissions(tmp, PosixFilePermissions.fromString("rw-------")) }
        Files.move(tmp, p, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
    }

    /** IDE 를 Dock 에서 띄우면 PATH 에 ~/.local/bin 등이 없다 → 흔한 설치 위치도 찾는다 */
    fun findClaudeCli(): Path? {
        val dirs = (System.getenv("PATH") ?: "").split(java.io.File.pathSeparator).filter { it.isNotBlank() }.map { Path.of(it) } +
            listOf(home.resolve(".local/bin"), home.resolve(".claude/local"), Path.of("/opt/homebrew/bin"), Path.of("/usr/local/bin"))
        val names = if (System.getProperty("os.name").lowercase().contains("win")) listOf("claude.exe", "claude.cmd") else listOf("claude")
        return dirs.flatMap { d -> names.map { d.resolve(it) } }.firstOrNull { Files.isExecutable(it) }
    }

    private fun run(cmd: List<String>): Boolean = runCatching {
        val p = ProcessBuilder(cmd).redirectErrorStream(true).start()
        p.inputStream.readAllBytes()
        p.waitFor(30, TimeUnit.SECONDS) && p.exitValue() == 0
    }.getOrDefault(false)

    fun isConnected(c: Client) = when (c) {
        Client.CODEX -> codexConnected(read(codexToml()))
        Client.ANTIGRAVITY -> jsonConnected(read(antigravityJson()))
        Client.CLAUDE -> jsonConnected(read(claudeJson()))
        Client.CLAUDE_DESKTOP -> jsonConnected(read(claudeDesktopJson()))
    }

    fun isInstalled(c: Client) = when (c) {
        Client.CODEX -> Files.exists(home.resolve(".codex"))
        Client.ANTIGRAVITY -> Files.exists(home.resolve(".gemini/antigravity")) || Files.exists(antigravityJson().parent)
        Client.CLAUDE -> Files.exists(claudeJson()) || findClaudeCli() != null
        Client.CLAUDE_DESKTOP -> Files.exists(claudeDesktopJson().parent)
    }

    fun connect(c: Client, t: Target): String = when (c) {
        Client.CODEX -> codexToml().also { write(it, upsertCodexToml(read(it), t)) }.toString()
        Client.ANTIGRAVITY -> antigravityJson().also { write(it, upsertAntigravity(read(it), t, it.toString())) }.toString()
        Client.CLAUDE_DESKTOP -> claudeDesktopJson().also { write(it, upsertClaudeDesktop(read(it), t, it.toString())) }.toString() + " (Claude 앱을 완전히 종료했다가 다시 여세요)"
        Client.CLAUDE -> {
            val cli = findClaudeCli()
            if (cli != null) run(listOf(cli.toString(), "mcp", "remove", "-s", "user", NAME))
            if (cli != null && run(listOf(cli.toString()) + claudeAddArgs(t))) "claude mcp add -s user ($cli)"
            else claudeJson().also { write(it, upsertClaudeJson(read(it), t, it.toString())) }.toString()
        }
    }

    fun disconnect(c: Client): String = when (c) {
        Client.CODEX -> codexToml().also { if (codexConnected(read(it))) write(it, removeCodexToml(read(it))) }.toString()
        Client.ANTIGRAVITY -> antigravityJson().also { if (jsonConnected(read(it))) write(it, removeJsonServer(read(it), it.toString())) }.toString()
        Client.CLAUDE_DESKTOP -> claudeDesktopJson().also { if (jsonConnected(read(it))) write(it, removeJsonServer(read(it), it.toString())) }.toString()
        Client.CLAUDE -> {
            val cli = findClaudeCli()
            if (cli != null && run(listOf(cli.toString(), "mcp", "remove", "-s", "user", NAME))) "claude mcp remove -s user"
            else claudeJson().also { if (jsonConnected(read(it))) write(it, removeJsonServer(read(it), it.toString())) }.toString()
        }
    }

    /** 다른 AI 창에 붙여 넣을 사용 예시 */
    fun usagePrompt(project: String) = listOf(
        "Use the \"yang\" MCP server as a sub-agent for the project \"$project\".",
        "- Find code with search_code. For a concrete change, call ide_task (project: \"$project\", task in English with target files, expected result and constraints, wait_seconds: 600);",
        "  the Yang Coding window in my IDE applies and verifies it. Then call get_task, review the changed files, and tell me the result.",
        "- If no IDE is online, use code_task (mode: patch) and apply the patch yourself.",
        "- To make a 3D model from a picture I attach here, call model3d_create with its file path (image_path), then model3d_status until it is done. The local coding model is off meanwhile.",
    ).joinToString("\n")
}

/** 연결할(또는 해제할) AI 를 고르는 창 */
private class PickClientsDialog(project: Project?, title: String, header: String, private val boxes: Map<McpConfig.Client, JCheckBox>) : DialogWrapper(project) {
    init { this.title = title; setOKButtonText("확인"); init() }
    private val head = header
    override fun createCenterPanel(): JComponent = JPanel().apply {
        layout = BoxLayout(this, BoxLayout.Y_AXIS)
        add(JLabel(head))
        boxes.values.forEach { add(it) }
    }
    fun chosen() = boxes.filterValues { it.isSelected }.keys.toList()
}

private fun box(c: McpConfig.Client, checked: Boolean): JCheckBox {
    val on = McpConfig.isConnected(c)
    val state = if (on) " ✓ 연결됨" else if (!McpConfig.isInstalled(c)) " (설치 흔적 없음)" else ""
    return JCheckBox("<html><b>${c.label}</b>$state<br><small>${c.where}</small></html>", checked)
}

/** 메뉴: 외부 AI 연결 (Claude · Codex · Antigravity) */
class ConnectAgentsAction : AnAction("외부 AI 연결 (Claude · Codex · Antigravity)", "Claude Code · Codex · Antigravity 에 Yang Coding 을 MCP 서브 에이전트로 등록",
    com.intellij.icons.AllIcons.Nodes.Plugin), DumbAware {
    override fun getActionUpdateThread() = ActionUpdateThread.BGT

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project
        val t = Clients.mcpTarget()
        if (!t.url.startsWith("http")) {
            Messages.showErrorDialog(project, "서버 주소가 없습니다. 먼저 로컬 모드로 쓰거나 원격 서버 주소·토큰을 설정하세요.", "Yang Coding")
            return
        }
        val boxes = McpConfig.Client.entries.associateWith { box(it, McpConfig.isInstalled(it)) }
        val dlg = PickClientsDialog(project, "Yang Coding을 서브 에이전트로 연결",
            "<html>연결할 AI를 고르세요 (이미 연결된 것은 새 주소·토큰으로 갱신)<br><code>${t.url}</code>${if (t.token.isNotEmpty()) " (토큰 포함)" else ""}<br><br></html>", boxes)
        if (!dlg.showAndGet()) return
        val picked = dlg.chosen().ifEmpty { return }
        ProgressManager.getInstance().run(object : Task.Backgroundable(project, "외부 AI 연결 중", false) {
            override fun run(indicator: ProgressIndicator) {
                val done = mutableListOf<String>(); val failed = mutableListOf<String>()
                val stdio = if (McpConfig.Client.CLAUDE_DESKTOP !in picked || Clients.remote) "" else
                    runCatching { Clients.get("/api/engine/status", 5).get("server_binary")?.takeIf { it.isJsonPrimitive }?.asString }.getOrNull().orEmpty()
                for (c in picked) runCatching { done += "${c.label}: ${McpConfig.connect(c, t.copy(stdio = stdio))}" }.onFailure { failed += "${c.label}: ${it.message}" }
                com.intellij.openapi.application.ApplicationManager.getApplication().invokeLater {
                    if (failed.isNotEmpty()) Messages.showErrorDialog(project, failed.joinToString("\n"), "연결 실패")
                    if (done.isEmpty()) return@invokeLater
                    val r = Messages.showDialog(project,
                        "연결했습니다.\n${done.joinToString("\n")}\n\n각 AI의 새 세션(또는 재시작)부터 yang 도구가 보입니다.\n이 창을 열어 두면 ide_task 작업을 받아 실행합니다.",
                        "Yang Coding", arrayOf("사용 예시 복사", "닫기"), 0, Messages.getInformationIcon())
                    if (r == 0) CopyPasteManager.getInstance().setContents(StringSelection(McpConfig.usagePrompt(project?.basePath?.let { Path.of(it).fileName.toString() } ?: "<project>")))
                }
            }
        })
    }
}

/** 메뉴: 외부 AI 연결 해제 */
class DisconnectAgentsAction : AnAction("외부 AI 연결 해제", "Claude Code · Codex · Antigravity 에서 Yang Coding MCP 등록을 지운다", null), DumbAware {
    override fun getActionUpdateThread() = ActionUpdateThread.BGT

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project
        val on = McpConfig.Client.entries.filter { McpConfig.isConnected(it) }
        if (on.isEmpty()) { Messages.showInfoMessage(project, "연결된 외부 AI가 없습니다.", "Yang Coding"); return }
        val dlg = PickClientsDialog(project, "Yang Coding 연결 해제", "해제할 AI를 고르세요", on.associateWith { box(it, true) })
        if (!dlg.showAndGet()) return
        val out = dlg.chosen().map { c -> runCatching { "${c.label}: ${McpConfig.disconnect(c)}" }.getOrElse { "${c.label}: 실패 — ${it.message}" } }
        if (out.isNotEmpty()) Messages.showInfoMessage(project, out.joinToString("\n"), "연결 해제")
    }
}
