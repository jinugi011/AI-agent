package com.localagent

/**
 * 작업 중 잠자기 방지: 에이전트가 도는 동안에만 이 PC 의 시스템 잠자기를 막는다 (화면은 꺼져도 됨).
 * 에이전트 루프는 이 PC 의 IDE 안에서 돌기 때문에, PC 가 잠들면 서버 모델이 깨어 있어도 작업이 멈춘다.
 * VS Code keepAwake.ts 와 같은 규칙: macOS caffeinate · Linux systemd-inhibit · Windows SetThreadExecutionState.
 * 여러 작업이 겹쳐도 하나만 띄운다 (참조 횟수).
 */
object KeepAwake {
    /** 플랫폼별 실행 명령 (테스트용으로 분리). 지원하지 않는 플랫폼은 null */
    fun command(os: String, pid: Long): List<String>? {
        val o = os.lowercase()
        return when {
            o.contains("mac") -> listOf("/usr/bin/caffeinate", "-i", "-w", pid.toString())
            o.contains("linux") -> listOf("systemd-inhibit", "--what=idle:sleep", "--who=Local Coding Agent", "--why=에이전트 작업 중", "--mode=block", "sleep", "infinity")
            o.contains("windows") -> listOf(
                "powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command",
                listOf(
                    "\$s='[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);'",
                    "Add-Type -MemberDefinition \$s -Name P -Namespace W",
                    "[W.P]::SetThreadExecutionState(0x80000001) | Out-Null", // ES_CONTINUOUS | ES_SYSTEM_REQUIRED
                    "Wait-Process -Id $pid -ErrorAction SilentlyContinue",
                ).joinToString("; "),
            )
            else -> null
        }
    }

    private var proc: Process? = null
    private var holders = 0

    /** 잠자기 방지 시작. 반환된 함수를 부르면 해제 (여러 번 불러도 한 번만 해제됨) */
    @Synchronized
    fun acquire(log: ((String) -> Unit)? = null): () -> Unit {
        holders++
        if (holders == 1 && proc?.isAlive != true) {
            val cmd = command(System.getProperty("os.name") ?: "", ProcessHandle.current().pid())
            if (cmd != null) {
                proc = runCatching { ProcessBuilder(cmd).redirectErrorStream(true).redirectOutput(ProcessBuilder.Redirect.DISCARD).start() }
                    .onFailure { log?.invoke("[잠자기 방지] 시작 실패: ${it.message}") }
                    .getOrNull()
            }
        }
        var released = false
        return {
            synchronized(this) {
                if (!released) {
                    released = true
                    holders = maxOf(0, holders - 1)
                    if (holders == 0) {
                        proc?.let { p -> runCatching { p.descendants().forEach { it.destroy() }; p.destroy() } }
                        proc = null
                    }
                }
            }
        }
    }

    /** 지금 잠자기를 막고 있는지 (테스트·상태 표시용) */
    @Synchronized
    fun active(): Boolean = proc?.isAlive == true
}
