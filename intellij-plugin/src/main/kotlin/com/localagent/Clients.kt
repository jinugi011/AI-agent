package com.localagent

import com.google.gson.Gson
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.File
import java.io.InputStream
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Duration
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

data class ChatMessage(val role: String, val content: String)
data class GenerateStats(val completionTokens: Int, val tokensPerSecond: Double)

class HttpError(val status: Int, message: String) : RuntimeException(message)

/** 응답 없음 · 생성 시간 초과 (자동 재시도 대상) */
class StreamTimeout(message: String) : RuntimeException(message)

/** 시간 제한. 우선순위: IDE 설정에서 직접 정한 값(-1 이 아님) > 웹 관리 페이지(서버) 값 > 기본값 */
object Timeouts {
    data class T(val streamIdle: Int, val generation: Int, val turnMinutes: Int, val retries: Int, val request: Int, val remoteLease: Int, val source: Map<String, String>)
    private val DEFAULTS = mapOf("streamIdle" to 120, "generation" to 900, "turnMinutes" to 0, "retries" to 2, "request" to 30, "remoteLease" to 90)
    private val SERVER = mapOf("streamIdle" to "stream_idle", "generation" to "generation", "turnMinutes" to "turn_minutes", "retries" to "retries", "request" to "request", "remoteLease" to "remote_lease")
    @Volatile private var server: Map<String, Int> = emptyMap()
    @Volatile private var fetchedAt = 0L

    fun refresh(force: Boolean = false) {
        if (!force && System.currentTimeMillis() - fetchedAt < 300_000) return
        fetchedAt = System.currentTimeMillis()
        runCatching {
            val t = Clients.get("/api/client-config", 5).getAsJsonObject("timeouts")
            server = SERVER.mapNotNull { (k, sk) -> t?.get(sk)?.takeIf { it.isJsonPrimitive }?.asInt?.let { k to it } }.toMap()
        }
    }

    fun current(): T {
        val s = AgentSettings.current
        val own = mapOf("streamIdle" to s.timeoutIdle, "generation" to s.timeoutGeneration, "turnMinutes" to s.timeoutTurnMinutes,
            "retries" to s.timeoutRetries, "request" to s.timeoutRequest, "remoteLease" to -1)
        val src = mutableMapOf<String, String>()
        fun v(k: String): Int = when {
            (own[k] ?: -1) >= 0 -> { src[k] = "PC"; own[k]!! }
            server[k] != null -> { src[k] = "서버"; server[k]!! }
            else -> { src[k] = "기본"; DEFAULTS[k]!! }
        }
        return T(v("streamIdle"), v("generation"), v("turnMinutes"), v("retries"), v("request"), v("remoteLease"), src)
    }

    /** 연결 끊김·엔진 재시작처럼 같은 단계를 다시 시도하면 되는 오류인가 */
    fun retryable(e: Throwable): Boolean = e is StreamTimeout || (e is HttpError && e.status in setOf(0, 408, 429, 502, 503, 504, 524)) ||
        e is java.io.IOException || Regex("엔진 연결 실패|reset|refused|closed|timed out|EOF", RegexOption.IGNORE_CASE).containsMatchIn(e.message ?: "")
}

/** FastAPI 백엔드 / Rust 엔진 HTTP 클라이언트.
 *  로컬 모드: 백엔드·엔진에 직접. 원격 모드: Tailscale/Cloudflare 주소(serverUrl)의 백엔드 하나로, LLM 도 백엔드가 중계. */
object Clients {
    @Volatile var lastBackendError: String = ""

    val remote: Boolean get() = AgentSettings.current.mode == "remote"
    private val backendBase: String get() = (if (remote) DefaultServer.effective() else AgentSettings.current.backendUrl).trimEnd('/')

    /** 외부 AI(Claude Code · Codex · Antigravity)에 등록할 MCP 주소와 토큰 — 지금 이 플러그인이 쓰는 서버와 같다 */
    fun mcpTarget(): McpConfig.Target =
        McpConfig.Target("$backendBase/mcp", if (remote) AgentSecrets.get(AgentSecrets.TOKEN)?.trim().orEmpty() else "")

    /** 원격 모드 인증 헤더 (토큰은 IntelliJ PasswordSafe = macOS 키체인에 보관) */
    private fun authHeaders(): Map<String, String> {
        if (!remote) return emptyMap()
        val h = mutableMapOf<String, String>()
        AgentSecrets.get(AgentSecrets.TOKEN)?.takeIf { it.isNotBlank() }?.let { h["Authorization"] = "Bearer $it" }
        val id = AgentSecrets.get(AgentSecrets.CF_ID)
        val sec = AgentSecrets.get(AgentSecrets.CF_SECRET)
        if (!id.isNullOrBlank() && !sec.isNullOrBlank()) { h["CF-Access-Client-Id"] = id; h["CF-Access-Client-Secret"] = sec }
        return h
    }
    val gson = Gson()
    private val http: HttpClient = HttpClient.newBuilder()
        .connectTimeout(Duration.ofSeconds(3))
        .version(HttpClient.Version.HTTP_1_1)
        .build()

    /** 원격 모드의 큰 본문(대화 기록·색인 업로드)은 gzip 으로 보낸다 → 업로드 1/4~1/6 (서버가 풀어 줌) */
    private fun publisher(json: String, builder: HttpRequest.Builder): HttpRequest.BodyPublisher {
        if (!remote || json.length < 8_000) return HttpRequest.BodyPublishers.ofString(json)
        val buf = java.io.ByteArrayOutputStream()
        java.util.zip.GZIPOutputStream(buf).use { it.write(json.toByteArray(Charsets.UTF_8)) }
        builder.header("Content-Encoding", "gzip")
        return HttpRequest.BodyPublishers.ofByteArray(buf.toByteArray())
    }

    private fun call(url: String, method: String, body: Any?, timeoutSec: Long, auth: Boolean = true): JsonObject {
        if (url.startsWith("/")) throw HttpError(0, "원격 서버 주소가 설정되지 않았습니다 (Settings → Tools → Yang Coding)")
        val builder = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(timeoutSec))
            .header("Content-Type", "application/json")
        if (auth) authHeaders().forEach { (k, v) -> builder.header(k, v) }
        val req = when (method) {
            "POST" -> builder.POST(publisher(gson.toJson(body ?: emptyMap<String, Any>()), builder))
            "PUT" -> builder.PUT(publisher(gson.toJson(body ?: emptyMap<String, Any>()), builder))
            "DELETE" -> builder.DELETE()
            else -> builder.GET()
        }
        val res = http.send(req.build(), HttpResponse.BodyHandlers.ofString())
        val json = try {
            if (res.body().isNullOrBlank()) JsonObject() else JsonParser.parseString(res.body()).asJsonObject
        } catch (e: Exception) {
            throw HttpError(res.statusCode(), if (res.statusCode() == 403 || "cloudflareaccess" in res.body())
                "Cloudflare Access 가 요청을 막았습니다 (서비스 토큰 확인)" else "JSON 이 아닌 응답 (HTTP ${res.statusCode()})")
        }
        if (res.statusCode() >= 400) {
            val detail = json.get("detail")?.let { if (it.isJsonPrimitive) it.asString else it.toString() }
                ?: json.get("error")?.asString ?: "HTTP ${res.statusCode()}"
            throw HttpError(res.statusCode(), detail)
        }
        return json
    }

    // ---- 백엔드 ----
    fun get(path: String, timeoutSec: Long = Timeouts.current().request.toLong()) = call(backendBase + path, "GET", null, timeoutSec)
    fun post(path: String, body: Any, timeoutSec: Long = 30) = call(backendBase + path, "POST", body, timeoutSec)
    fun put(path: String, body: Any, timeoutSec: Long = 30) = call(backendBase + path, "PUT", body, timeoutSec)
    fun del(path: String, timeoutSec: Long = 30) = call(backendBase + path, "DELETE", null, timeoutSec)
    /** 파일 내려받기 (3D 모델) */
    fun bytes(path: String, timeoutSec: Long = 300): ByteArray {
        val b = HttpRequest.newBuilder(URI.create(backendBase + path)).timeout(Duration.ofSeconds(timeoutSec)).GET()
        authHeaders().forEach { (k, v) -> b.header(k, v) }
        val res = http.send(b.build(), HttpResponse.BodyHandlers.ofByteArray())
        if (res.statusCode() >= 400) throw HttpError(res.statusCode(), "내려받기 실패 (HTTP ${res.statusCode()})")
        return res.body()
    }
    /** 파일 그대로 올리기 (3D 에셋). 큰 파일도 메모리에 다 올리지 않는다 */
    fun upload(path: String, file: java.nio.file.Path, timeoutSec: Long = 600): JsonObject {
        if (backendBase.isEmpty()) throw HttpError(0, "원격 서버 주소가 설정되지 않았습니다 (Settings → Tools → Yang Coding)")
        val b = HttpRequest.newBuilder(URI.create(backendBase + path)).timeout(Duration.ofSeconds(timeoutSec))
            .header("Content-Type", "application/octet-stream").POST(HttpRequest.BodyPublishers.ofFile(file))
        authHeaders().forEach { (k, v) -> b.header(k, v) }
        val res = http.send(b.build(), HttpResponse.BodyHandlers.ofString())
        val json = runCatching { JsonParser.parseString(res.body()).asJsonObject }.getOrDefault(JsonObject())
        if (res.statusCode() >= 400) throw HttpError(res.statusCode(), json.get("detail")?.takeIf { it.isJsonPrimitive }?.asString ?: "올리기 실패 (HTTP ${res.statusCode()})")
        return json
    }
    /** 웹 관리 페이지 주소 */
    fun page(menu: String) = "$backendBase/#$menu"
    fun backendAlive(): Boolean = runCatching { get("/api/health", if (remote) 8 else 2) }
        .onSuccess { lastBackendError = "" }
        .onFailure { lastBackendError = if ((it as? HttpError)?.status == 401) "API 토큰이 없거나 틀립니다" else (it.message ?: it.toString()) }
        .isSuccess

    // ---- 엔진 ----
    /** 모델 정보가 있는 응답만 엔진으로 인정 (같은 포트의 다른 서버를 착각하지 않도록). */
    fun engineHealth(): JsonObject? {
        val h = engineHealthRaw()
        h?.getAsJsonObject("model")?.get("n_ctx")?.takeIf { it.isJsonPrimitive }?.asInt?.let { if (it > 0) engineCtx = it }
        return h
    }

    private fun engineHealthRaw(): JsonObject? {
        if (remote) { // 원격: 엔진은 서버 localhost 에만 있으므로 백엔드에 상태를 묻는다
            val st = runCatching { get("/api/engine/status", 8) }.getOrNull() ?: return null
            val model = st.get("model")?.takeIf { it.isJsonObject }?.asJsonObject
            return if (st.get("online")?.asBoolean == true && model?.has("model_name") == true) JsonObject().apply { add("model", model) } else null
        }
        return runCatching { call(AgentSettings.current.engineUrl.trimEnd('/') + "/health", "GET", null, 2, auth = false) }.getOrNull()
            ?.takeIf { it.get("model")?.takeIf { m -> m.isJsonObject }?.asJsonObject?.has("model_name") == true }
            ?.takeIf { it.get("held")?.isJsonNull != false } // held: 사람이 꺼 두었거나 3D 작업 중
    }

    /** 마지막으로 확인한 엔진 컨텍스트 길이 (토큰) — 대화 압축 예산을 여기에 맞춘다 */
    @Volatile var engineCtx = 0

    /** 대화 기록 예산 (글자): 엔진 컨텍스트에서 출력·생각·시스템 몫(2만 토큰)을 빼고 코드 기준 2.5자/토큰.
     *  최소 45k(예전 값) · 최대 220k(≈7.5만 토큰). 예전 상한 110k 는 27B 모델 실측(10만 토큰 16 tok/s) 기준이었다.
     *  Qwen4(llama-server)는 9.5만 토큰에서도 43~58 tok/s 이고, 110k 로는 압축이 2분마다 돌았다 (2026-12-08) — VS Code clients.ts 와 같게 */
    fun contextCharBudget(ctx: Int = engineCtx): Int =
        if (ctx <= 0) 45_000 else ((ctx - 20_000) * 2.5).toInt().coerceIn(45_000, 220_000)

    /** 스트리밍 생성. cancel 핸들의 스트림을 닫으면 연결이 끊겨 엔진도 생성을 멈춘다. */
    fun stream(
        messages: List<ChatMessage>,
        maxTokens: Int,
        temperature: Double,
        cancel: AtomicReference<InputStream?>,
        isCancelled: () -> Boolean,
        think: Boolean? = null,
        thinkBudget: Int? = null,
        presencePenalty: Double? = null,
        onStatus: ((com.google.gson.JsonObject) -> Unit)? = null,
        onToken: (String) -> Unit,
    ): Pair<String, GenerateStats?> {
        // Qwen3.x 권장 샘플링: top_p 0.95 · top_k 20 · min_p 0
        val body = mapOf("messages" to messages, "max_tokens" to maxTokens, "temperature" to temperature, "top_p" to 0.95, "top_k" to 20, "min_p" to 0.0, "stream" to true) +
            (if (presencePenalty != null) mapOf("presence_penalty" to presencePenalty) else emptyMap()) +
            (if (think != null) mapOf("think" to think, "think_budget" to thinkBudget) else emptyMap())
        val url = if (remote) "$backendBase/api/llm/generate" else AgentSettings.current.engineUrl.trimEnd('/') + "/generate"
        val rb = HttpRequest.newBuilder(URI.create(url))
            .header("Content-Type", "application/json")
        rb.POST(publisher(gson.toJson(body), rb))
        authHeaders().forEach { (k, v) -> rb.header(k, v) }
        // 시간 제한: 첫 응답 전에는 '생성 최대'(긴 프롬프트 읽기·생각), 응답이 오기 시작한 뒤에는 '응답 없음 제한'
        val t = Timeouts.current()
        val genMs = if (t.generation > 0) t.generation * 1000L else 0L
        val firstMs = maxOf(t.streamIdle * 1000L, minOf(if (genMs > 0) genMs else 600_000L, 600_000L))
        rb.timeout(Duration.ofMillis(firstMs))
        val req = rb.build()
        val res = try { http.send(req, HttpResponse.BodyHandlers.ofInputStream()) }
            catch (e: java.net.http.HttpTimeoutException) { throw StreamTimeout("${firstMs / 1000}초 동안 서버 응답이 없습니다") }
        if (res.statusCode() >= 400) throw HttpError(res.statusCode(), "엔진 오류: " + res.body().readAllBytes().decodeToString())
        val input = res.body()
        cancel.set(input)
        val text = StringBuilder()
        var stats: GenerateStats? = null
        val t0 = System.currentTimeMillis()
        val lastAt = java.util.concurrent.atomic.AtomicLong(t0)
        val gotData = java.util.concurrent.atomic.AtomicBoolean(false)
        val timedOutRef = AtomicReference<String?>(null)
        val watchdog = Thread({
            try {
                while (true) {
                    Thread.sleep(1000)
                    val now = System.currentTimeMillis()
                    val why = when {
                        genMs > 0 && now - t0 > genMs -> "모델 생성이 ${t.generation}초를 넘었습니다"
                        gotData.get() && now - lastAt.get() > t.streamIdle * 1000L -> "${t.streamIdle}초 동안 모델 응답이 없습니다 (연결 끊김 추정)"
                        !gotData.get() && now - lastAt.get() > firstMs -> "${firstMs / 1000}초 동안 서버 응답이 없습니다"
                        else -> null
                    }
                    if (why != null) { timedOutRef.set(why); runCatching { input.close() }; break }
                }
            } catch (_: InterruptedException) {}
        }, "stream-watchdog").apply { isDaemon = true; start() }
        try {
            input.bufferedReader(Charsets.UTF_8).useLines { lines ->
                for (line in lines) {
                    lastAt.set(System.currentTimeMillis()); gotData.set(true)
                    if (isCancelled()) break
                    if (line.isBlank()) continue
                    val ev = JsonParser.parseString(line).asJsonObject
                    when {
                        ev.has("token") -> { val t = ev.get("token").asString; text.append(t); onToken(t) }
                        ev.has("status") && ev.get("status").isJsonObject -> onStatus?.invoke(ev.getAsJsonObject("status"))
                        ev.has("done") -> {
                            ev.get("error")?.let { throw RuntimeException(it.asString) }
                            stats = GenerateStats(ev.get("completion_tokens")?.asInt ?: 0, ev.get("tokens_per_second")?.asDouble ?: 0.0)
                        }
                    }
                }
            }
        } catch (e: java.io.IOException) {
            if (!isCancelled()) throw timedOutRef.get()?.let { StreamTimeout(it) } ?: e
        } finally {
            watchdog.interrupt()
            cancel.set(null)
        }
        timedOutRef.get()?.let { if (!isCancelled()) throw StreamTimeout(it) }
        return text.toString() to stats
    }
}

/** Rust 서버(yang-server) 자동 실행: 설정 → 프로젝트 폴더 순으로 AI-agent 루트를 찾는다. */
object BackendLauncher {
    @Volatile private var process: Process? = null

    /** install.sh 가 기록한 설치 위치 (~/.config/local-agent/config.json). */
    private fun installedRoot(): String? = runCatching {
        val file = File(System.getProperty("user.home"), ".config/local-agent/config.json")
        JsonParser.parseString(file.readText()).asJsonObject.get("agentRoot")?.asString
    }.getOrNull()

    fun findAgentRoot(projectBase: String?): String? {
        fun isRoot(p: String) = File(p, "Cargo.toml").exists() && File(p, "server/src/main.rs").exists()
        return listOfNotNull(AgentSettings.current.agentRoot.ifBlank { null }, installedRoot(), projectBase).firstOrNull { isRoot(it) }
    }

    /** @return null 이면 성공, 아니면 오류 메시지 */
    fun ensureRunning(projectBase: String?): String? {
        if (Clients.backendAlive()) return null
        if (Clients.remote) return "원격 서버에 연결할 수 없습니다: ${Clients.lastBackendError} (Settings → Tools → Yang Coding)"
        val root = findAgentRoot(projectBase)
            ?: return "서버가 꺼져 있고 AI-agent 폴더를 모릅니다. Settings → Tools → Yang Coding 에서 폴더를 지정하세요."
        val bin = File(root, "target/release/yang-server")
        if (!bin.exists()) return "Yang Coding 서버 바이너리가 없습니다: $bin (cargo build --release -p yang-server)"
        val serviceSh = File(root, "scripts/service.sh")
        val port = URI.create(AgentSettings.current.backendUrl).port.takeIf { it > 0 } ?: 8010
        synchronized(this) {
            if (process?.isAlive != true) {
                val log = File(root, "data/server-intellij.log").apply { parentFile.mkdirs() }
                val pb = if (serviceSh.exists()) {
                    ProcessBuilder("/bin/sh", serviceSh.path, "engine").apply {
                        environment()["API_PORT"] = port.toString()
                    }
                } else {
                    ProcessBuilder(bin.path, "--api-port", port.toString())
                }
                process = pb
                    .directory(File(root))
                    .redirectErrorStream(true)
                    .redirectOutput(log)
                    .start()
            }
        }
        repeat(60) {
            TimeUnit.SECONDS.sleep(1)
            if (Clients.backendAlive()) return null
            if (process?.isAlive == false) return "서버가 시작 중 종료되었습니다. data/server-intellij.log 확인"
        }
        return "서버 시작 시간 초과"
    }

    fun stop() {
        process?.destroy() // 플러그인이 직접 띄운 서버만 종료
    }
}
