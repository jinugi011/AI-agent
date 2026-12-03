package com.localagent

import java.nio.file.Path
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/** RUN 도구 규칙 + 프로세스 처리 (VS Code runkit.ts · proc.ts 와 같게 유지):
 *  - 끝나지 않는 서버/감시 명령은 백그라운드로 띄우고 '준비 완료' 또는 '실패'가 보이면 바로 돌아온다
 *  - 끝낼 때는 셸 아래 자식(gradle·java·node)까지 모두 종료 → 출력 통로를 붙잡고 멈추는 일 방지
 *  - 끼어들기 메시지 형식 */
object RunKit {
    private val LONG_RUNNING = listOf(
        """\bgradlew?(\.bat)?\b[^|;&]*\bbootRun\b""",
        """\bmvnw?(\.cmd)?\b[^|;&]*\bspring-boot:run\b""",
        """\b(npm|pnpm|yarn|bun)\s+(run\s+)?(dev|start|restart|serve|preview|watch)\b""",
        """\b(npx\s+)?(vite|next\s+(dev|start)|nuxt\s+dev|ng\s+serve|webpack(-dev-server|\s+serve)|nodemon|ts-node-dev|tsx\s+watch)\b""",
        """\b(uvicorn|gunicorn|hypercorn|daphne)\b""",
        """\bflask\s+run\b""",
        """\bmanage\.py\s+runserver\b""",
        """\bpython3?\s+-m\s+http\.server\b""",
        """\brails\s+(s|server)\b""",
        """\bphp\s+artisan\s+serve\b""",
        """\bdocker[- ]compose\b(?![^|;&]*\s-d\b)[^|;&]*\bup\b""",
        """\bjava\b[^|;&]*\s-jar\s""",
        """\bdotnet\s+(run|watch)\b""",
        """\bhugo\s+server\b|\bjekyll\s+serve\b""",
        """\btail\s+-f\b|\bwatch\s+""",
    ).map { Regex(it, RegexOption.IGNORE_CASE) }

    fun isLongRunning(command: String): Boolean {
        val c = command.trim()
        if (Regex("""\s&\s*$""").containsMatchIn(c) || Regex("""\bnohup\b""").containsMatchIn(c)) return false
        if (Regex("""(^|\s)(build|test|assemble|check|lint|compile|install|ci)(?=\s|$)""", RegexOption.IGNORE_CASE).containsMatchIn(c) &&
            !Regex("""\bbootRun\b|spring-boot:run|\bup\b""", RegexOption.IGNORE_CASE).containsMatchIn(c) &&
            !Regex("""\b(dev|start|serve|watch|runserver|uvicorn|flask\s+run)\b""", RegexOption.IGNORE_CASE).containsMatchIn(c)) return false
        return LONG_RUNNING.any { it.containsMatchIn(c) }
    }

    private val READY = listOf(
        """Started \w+ in [\d.]+ seconds""", """Tomcat started on port|Netty started on port|Jetty started on port""",
        """Uvicorn running on|Application startup complete""", """Running on https?://""", """Starting development server at""",
        """Local:\s+https?://""", """ready (in|on|started)|compiled successfully|webpack compiled""",
        """listening (on|at)|server (is )?(running|listening|started)|started server on""", """Now listening on:""",
        """Serving HTTP on""", """Listening at|Booting worker""", """Web Server is available at|press ctrl\+c to stop""",
    ).map { Regex(it, RegexOption.IGNORE_CASE) }

    private val FAILED = listOf(
        Regex("""BUILD FAILED|FAILURE: Build failed""", RegexOption.IGNORE_CASE),
        Regex("""APPLICATION FAILED TO START""", RegexOption.IGNORE_CASE),
        Regex("""Address already in use|EADDRINUSE|port \d+ (is )?(already )?in use""", RegexOption.IGNORE_CASE),
        Regex("""Error: Cannot find module|Module not found|SyntaxError:""", RegexOption.IGNORE_CASE),
        Regex("""Exception in thread "main"|Caused by: """),
        Regex("""Traceback \(most recent call last\)"""),
        Regex("""\bERR!\b|Failed to compile""", RegexOption.IGNORE_CASE),
    )

    /** ready | failed | starting */
    fun serverState(output: String): String {
        val tail = output.takeLast(20_000)
        return when {
            FAILED.any { it.containsMatchIn(tail) } -> "failed"
            READY.any { it.containsMatchIn(tail) } -> "ready"
            else -> "starting"
        }
    }

    fun serverUrl(output: String): String? {
        Regex("""(https?://(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\]|[\w.-]+):\d+[^\s'"]*)""", RegexOption.IGNORE_CASE).find(output)?.let {
            return it.groupValues[1].replace("0.0.0.0", "localhost").replace("[::]", "localhost")
        }
        val p = Regex("""(?:Tomcat|Netty|Jetty) started on port[s]?\(?s?\)?:?\s*(\d+)""", RegexOption.IGNORE_CASE).find(output)
            ?: Regex("""port[: ]+(\d{2,5})\b""", RegexOption.IGNORE_CASE).find(output)
        return p?.let { "http://localhost:${it.groupValues[1]}" }
    }

    fun logSlug(command: String) = command.replace(Regex("""[^\w.-]+"""), "-").trim('-').take(60).ifEmpty { "run" }

    fun serverResult(command: String, state: String, code: Int?, output: String, logRel: String, waitedSec: Long): String {
        val tail = output.trim().lines().takeLast(60).joinToString("\n")
        val url = serverUrl(output)
        return when (state) {
            "ready" -> "[RUN $command] 서버 시작됨 (백그라운드 실행 중${url?.let { " · $it" } ?: ""} · ${waitedSec}s)\n" +
                "전체 로그: $logRel (READ 로 확인) · 같은 명령을 다시 RUN 하면 재시작 · 작업이 끝나도 계속 실행됩니다.\n$tail"
            "failed" -> "[RUN $command] 서버 시작 실패 (오류 출력 감지 → 종료함 · ${waitedSec}s)\n$tail"
            "exited" -> "[RUN $command] exit code $code (서버가 바로 종료됨)\n$tail"
            else -> "[RUN $command] ${waitedSec}초 동안 준비 완료 표시가 없어 기다리지 않고 넘어갑니다 (백그라운드에서 계속 실행 중).\n" +
                "로그: $logRel — 잠시 뒤 READ 로 확인하세요. 같은 명령을 다시 RUN 하면 재시작합니다.\n$tail"
        }
    }

    fun interjectionMessage(texts: List<String>, cutWhat: String): String {
        val body = texts.map { it.trim() }.filter { it.isNotEmpty() }.joinToString("\n\n")
        return "[사용자 끼어들기 — 최우선]${if (cutWhat.isNotEmpty()) " ($cutWhat)" else ""}\n$body\n\n" +
            "→ 지금 하던 일보다 이 지시를 먼저 반영하세요. 원래 요청을 바꾸거나 멈추라는 뜻이면 그대로 따르고, " +
            "추가 지시라면 반영한 뒤 원래 작업을 이어서 끝내세요. 끊긴 도구는 필요할 때만 다시 실행하세요."
    }

    // ---- 프로세스 ----

    /** 프로세스와 자식들까지 종료 (셸만 죽이면 gradle·java 가 남아 멈춘다) */
    fun killTree(p: Process) {
        runCatching { p.toHandle().descendants().forEach { it.destroy() } }
        p.destroy()
        if (!p.waitFor(3, TimeUnit.SECONDS)) {
            runCatching { p.toHandle().descendants().forEach { it.destroyForcibly() } }
            p.destroyForcibly()
        }
    }

    private val servers = ConcurrentHashMap<String, Process>()

    fun stopAllServers() { servers.values.forEach { runCatching { killTree(it) } }; servers.clear() }

    fun runningServers(): List<String> = servers.filter { it.value.isAlive }.keys.map { it.substringAfter('\u0000') }

    /** 서버·개발 서버·감시 명령: 백그라운드로 띄우고 준비 완료/실패가 보이면 바로 돌아온다 (최대 waitSec).
     *  interrupted() 가 참이 되면 기다림만 멈추고 서버는 계속 실행. 반환: (성공 여부, 모델에게 줄 결과) */
    fun runServer(command: String, cmd: List<String>, cwd: Path, interrupted: () -> Boolean, progress: (String) -> Unit, waitSec: Long = 180): Pair<Boolean, String> {
        val key = "$cwd\u0000$command"
        servers.remove(key)?.let { killTree(it); Thread.sleep(1500) }
        val logRel = ".yang/run/${logSlug(command)}.log"
        val logFile = cwd.resolve(logRel).toFile().apply { parentFile.mkdirs() }
        val pb = ProcessBuilder(cmd).directory(cwd.toFile()).redirectErrorStream(true)
        pb.environment()["CI"] = "1"; pb.environment()["FORCE_COLOR"] = "0"
        val p = pb.start()
        servers[key] = p
        val out = StringBuilder()
        // 돌아온 뒤에도 계속 읽어 로그 파일에 쓴다 (안 읽으면 출력 버퍼가 차서 서버가 멈춤)
        Thread {
            runCatching {
                logFile.bufferedWriter().use { w ->
                    p.inputStream.bufferedReader().forEachLine { line ->
                        w.write(line); w.newLine(); w.flush()
                        synchronized(out) { out.appendLine(line); if (out.length > 200_000) out.delete(0, 100_000) }
                    }
                }
            }
            servers.remove(key, p)
        }.apply { isDaemon = true; name = "yang-run-server"; start() }
        val t0 = System.currentTimeMillis()
        var lastBeat = 0L
        while (true) {
            Thread.sleep(500)
            val waited = (System.currentTimeMillis() - t0) / 1000
            val text = synchronized(out) { out.toString() }
            if (!p.isAlive) { Thread.sleep(300); return (p.exitValue() == 0) to serverResult(command, "exited", p.exitValue(), synchronized(out) { out.toString() }, logRel, waited) }
            when (serverState(text)) {
                "failed" -> { killTree(p); servers.remove(key); return false to serverResult(command, "failed", null, text, logRel, waited) }
                "ready" -> return true to serverResult(command, "ready", null, text, logRel, waited)
            }
            if (interrupted()) return true to (serverResult(command, "timeout", null, text, logRel, waited) + "\n(사용자 요청으로 기다림을 멈춤 · 서버는 계속 실행 중)")
            if (waited >= waitSec) return true to serverResult(command, "timeout", null, text, logRel, waited)
            if (waited - lastBeat >= 5) { lastBeat = waited; progress("시작 대기 ${waited}s · ${text.trim().lines().lastOrNull()?.take(160) ?: ""}") }
        }
    }

}
