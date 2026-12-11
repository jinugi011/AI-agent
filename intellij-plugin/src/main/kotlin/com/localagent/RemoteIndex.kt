package com.localagent

import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.ConcurrentHashMap
import kotlin.io.path.extension
import kotlin.io.path.fileSize
import kotlin.io.path.isRegularFile
import kotlin.io.path.name
import kotlin.io.path.relativeTo

/** 원격 모드: 이 PC 의 프로젝트 파일을 서버(맥)로 올려 n-gram 색인 (VS Code remoteIndex.ts 와 동일 규칙). */
object RemoteIndex {
    private val EXCLUDED = setOf(
        "vendor", "third_party", "thirdparty", "external", "llama_cpp", "llama.cpp", "ggml", "deps", // 외부 라이브러리 (업로드 한도를 앱 코드에 쓰도록)
        "node_modules", ".git", "dist", "build", "target", ".venv", "venv", "__pycache__", ".next", "Pods",
        ".dart_tool", ".gradle", "models", "out", ".idea", "coverage",
    )
    private val CODE_EXT = setOf(
        "py", "js", "jsx", "ts", "tsx", "java", "kt", "kts", "dart", "swift", "go", "rs", "cpp", "cc", "hpp", "h", "c",
        "sql", "md", "yaml", "yml", "json", "toml", "css",
        "gd", "gdshader", "cs", "lua", "vue", "svelte", "html", "scss",
    )
    private val CONFIG_FILES = setOf(
        ".editorconfig", ".prettierrc", ".prettierrc.json", ".eslintrc", ".eslintrc.json", "eslint.config.js", "ruff.toml", ".flake8",
        "pyproject.toml", "rustfmt.toml", "analysis_options.yaml", ".swiftlint.yml", "detekt.yml", ".golangci.yml", "tsconfig.json",
        "requirements.txt", "setup.py", "package.json", "pubspec.yaml", "Cargo.toml", "go.mod", "pom.xml", "build.gradle",
        "build.gradle.kts", "Package.swift", "project.godot", "app/build.gradle", "app/build.gradle.kts", "vite.config.js", "vite.config.ts",
    )
    // MyBatis 매퍼 XML · Spring 설정 · Gradle 설정 (EHS 같은 Spring 백엔드의 구조 분석에 필요)
    private val EXTRA_RE = Regex("""(^|/)docs?/.*\.(txt|adoc|rst)$|\.(adoc|rst)$|(^|/)(mapper|mappers|sqlmap|mybatis)/.*\.xml$|Mapper\.xml$|(^|/)pom\.xml$|(^|/)(application|bootstrap)(-\w+)?\.(ya?ml|properties)$|(^|/)(settings|build)\.gradle(\.kts)?$|(^|/)gradle\.properties$""")
    // 색인하면 검색만 흐리는 파일 (서버 vector_store.NOISE_RE 와 같게): 빌드 결과 복사본 · 정적 폴더의 외부 라이브러리 · 압축 파일 · 잠금 파일
    val NOISE_RE = Regex("""(^|/)bin/(main|test)/|(^|/)static/(.+/)?(tinymce\w*|ckeditor\w*|jquery[\w.-]*|bootstrap[\w.-]*|pdfjs[\w.-]*|codemirror|ace-builds|summernote|fullcalendar|highcharts|echarts|plugins|libs?|vendors?)/|\.min\.(js|css)$|\.bundle\.js$|\.map$|(^|/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$""", RegexOption.IGNORE_CASE)
    // 화면 문구 번역 파일 (Java 메시지 번들 · locales JSON): 스크린샷 문구 → 키 → 화면 코드를 찾는 데 필요해 소스 다음으로 먼저 올린다
    val I18N_RE = Regex("""(^|/)(messages?|i18n|locales?|lang|translations?)(/|[-_.])[^/]*\.(properties|json)$|(^|/)(ko|en|ja|zh)(-\w+)?\.json$""", RegexOption.IGNORE_CASE)
    private const val MAX_FILES = 20000
    private const val MAX_FILE = 200_000L
    private const val MAX_TOTAL = 150_000_000L

    /** 올릴 순서: 실제 소스 → 설정·SQL·매퍼 → 테스트 → 문서·JSON (한도에 걸려도 핵심 코드가 먼저 들어가게) */
    fun indexPriority(rel: String): Int {
        val low = rel.lowercase()
        if (I18N_RE.containsMatchIn(rel)) return 1
        if (Regex("""(^|/)(tests?|__tests__|spec|e2e|test-results|fixtures?|mocks?)/""").containsMatchIn(low) || Regex("""\.(test|spec)\.\w+$""").containsMatchIn(low) || Regex("""test\.(java|kt|dart|go|py)$""").containsMatchIn(low)) return 2
        if (Regex("""\.(md|json|txt|adoc|rst)$""").containsMatchIn(low) || Regex("""(^|/)docs?/""").containsMatchIn(low)) return 3
        if (Regex("""\.(sql|xml|ya?ml|toml|properties|gradle|kts|css)$""").containsMatchIn(low)) return 1
        return 0
    }

    /** 우선순위별로, 같은 순위 안에서는 상위 폴더(최대 2단계)를 번갈아 골라 한 폴더가 한도를 다 차지하지 않게 한다 */
    fun orderForIndex(rels: List<String>): List<String> {
        val out = mutableListOf<String>()
        for (pr in 0..3) {
            val lists = rels.filter { indexPriority(it) == pr }.groupBy { it.split("/").take(2).joinToString("/") }.values.map { it.sorted() }
            var i = 0
            while (lists.any { i < it.size }) { for (l in lists) if (i < l.size) out += l[i]; i++ }
        }
        return out
    }
    private const val REINDEX_AFTER_MS = 6 * 3600_000L

    /** 이번 세션에서 색인이 'ready' 였던 프로젝트 — 이후 백그라운드 갱신(indexing) 중에는 기다리지 않고 기존 색인으로 바로 시작 */
    private val readyOnce = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
    fun markReady(project: String) { readyOnce += project }
    fun wasReady(project: String): Boolean = project in readyOnce
    private val indexedAt = ConcurrentHashMap<String, Long>()

    fun projectName(root: Path): String = root.fileName.toString()

    data class IndexStatus(
        val state: String,
        val phase: String = "",
        val done: Int = 0,
        val total: Int = 0,
        val files: Int = 0,
        val chunks: Int = 0,
        val registered: Boolean = false,
        val error: String = "",
    )

    fun status(project: String): IndexStatus? = runCatching {
        val enc = java.net.URLEncoder.encode(project, Charsets.UTF_8).replace("+", "%20")
        val o = Clients.get("/api/index/status?project=$enc", 5)
        fun s(k: String) = o.get(k)?.takeIf { !it.isJsonNull }?.asString ?: ""
        fun n(k: String) = o.get(k)?.takeIf { !it.isJsonNull }?.asInt ?: 0
        IndexStatus(
            state = s("state").ifBlank { "missing" },
            phase = s("phase"),
            done = n("done"),
            total = n("total"),
            files = n("files"),
            chunks = n("chunks"),
            registered = o.get("registered")?.takeIf { !it.isJsonNull }?.asBoolean ?: false,
            error = s("error"),
        )
    }.getOrNull()

    fun formatProgress(st: IndexStatus?, elapsedSec: Long = 0): String {
        if (st == null || st.state == "missing" || st.state == "stale") {
            return "🔎 프로젝트 색인 준비 중… (${elapsedSec}초)"
        }
        if (st.state == "indexing") {
            if (st.total > 0) return "🔎 프로젝트 색인 중 ${"%,d".format(st.done)}/${"%,d".format(st.total)} 파일 (n-gram)"
            val phase = when (st.phase) { "queued" -> "대기 중"; "tokenize" -> "토큰화"; else -> "업로드/준비" }
            return "🔎 프로젝트 색인 중 ($phase · ${elapsedSec}초)"
        }
        if (st.state == "ready") {
            return if (st.files > 0) "✅ 프로젝트 색인 완료 (${"%,d".format(st.files)}개 파일)" else "✅ 프로젝트 색인 완료"
        }
        return "⚠️ 색인 오류: ${st.error.ifBlank { "알 수 없음" }} (색인 없이 진행)"
    }

    /** 색인이 끝날 때까지 1초마다 /api/index/status 로 진행률을 묻는다. 사용자가 '색인 없이 시작'을 누르면 즉시 반환. */
    fun waitUntilReady(
        project: String,
        onProgress: (text: String, active: Boolean) -> Unit,
        isSkipped: () -> Boolean,
        isCancelled: () -> Boolean,
        log: AgentLog? = null,
        pollMs: Long = 1000L,
        maxWaitMs: Long = 300_000L,
        fetchStatus: (String) -> IndexStatus? = ::status,
    ): String {
        val t0 = System.currentTimeMillis()
        while (System.currentTimeMillis() - t0 < maxWaitMs) {
            if (isCancelled()) {
                onProgress("색인 대기를 중단했습니다.", false)
                return "cancelled"
            }
            if (isSkipped()) {
                onProgress("⏭️ 색인 없이 시작함 (백그라운드에서 색인 계속 진행)", false)
                log?.line("[원격 색인] $project: 사용자가 '색인 없이 시작' 선택")
                return "skipped"
            }
            val st = fetchStatus(project)
            val sec = ((System.currentTimeMillis() - t0) / 1000L).coerceAtLeast(0L)
            if (st?.state == "ready") {
                markReady(project)
                onProgress(formatProgress(st, sec), false)
                log?.line("[원격 색인] $project: 완료 (${st.files}개 파일 · ${sec}s)")
                return "ready"
            }
            if (st?.state == "error" || !st?.error.isNullOrBlank()) {
                onProgress(formatProgress(st?.copy(state = "error"), sec), false)
                return "error"
            }
            onProgress(formatProgress(st, sec), true)
            val stepEnd = System.currentTimeMillis() + pollMs
            while (System.currentTimeMillis() < stepEnd) {
                if (isSkipped() || isCancelled()) break
                Thread.sleep(minOf(100L, (stepEnd - System.currentTimeMillis()).coerceAtLeast(1L)))
            }
        }
        onProgress("⏱️ 색인 대기 시간 초과 — 백그라운드에서 계속 진행하며 먼저 시작합니다.", false)
        return "skipped"
    }

    fun ensure(root: Path, log: AgentLog, force: Boolean = false, arch: String = "auto", name: String = "") {
        val project = name.ifBlank { projectName(root) }
        if (!force && System.currentTimeMillis() - (indexedAt[project] ?: 0) < REINDEX_AFTER_MS) return
        val t0 = System.currentTimeMillis()
        val files = mutableListOf<Map<String, String>>()
        var total = 0L
        val rels = WorkspaceInfo.walkFiles(root, 80_000).mapNotNull { p ->
            val relPath = p.relativeTo(root)
            if (relPath.any { it.name in EXCLUDED }) return@mapNotNull null
            val rel = relPath.joinToString("/")
            if (NOISE_RE.containsMatchIn(rel)) null
            else if (p.extension.lowercase() !in CODE_EXT && rel !in CONFIG_FILES && !EXTRA_RE.containsMatchIn(rel) && !I18N_RE.containsMatchIn(rel)) null else rel
        }.toList()
        run {
            for (rel in orderForIndex(rels)) {
                if (files.size >= MAX_FILES) break
                val p = root.resolve(rel)
                val size = runCatching { p.fileSize() }.getOrDefault(Long.MAX_VALUE)
                if (size > MAX_FILE || total + size > MAX_TOTAL) continue
                val content = runCatching { Files.readString(p) }.getOrNull() ?: continue
                files += mapOf("path" to rel, "content" to content)
                total += size
            }
        }
        log.line("[원격 색인] $project: 파일 ${files.size}개 / 후보 ${rels.size}개 (${"%.1f".format(total / 1e6)}MB) 업로드 중…")
        val res = Clients.post("/api/remote/index", mapOf("project" to project, "files" to files, "arch" to arch, "client_path" to root.toString()), 600)
        indexedAt[project] = System.currentTimeMillis()
        val profile = res.getAsJsonObject("project")?.get("profile")?.asString?.ifBlank { null } ?: "감지 안 됨"
        log.line("[원격 색인] 서버에서 n-gram 색인 시작 · 프로필 $profile · ${"%.1f".format((System.currentTimeMillis() - t0) / 1000.0)}s")
    }

    /** 웹 관리 페이지에서 '원격 PC 경로'로 등록한 프로젝트(PC 대기)를 이 PC 에서 찾아 올린다. */
    @Volatile private var syncing = false
    fun syncPending(log: AgentLog): List<String> {
        if (syncing) return emptyList()
        syncing = true
        val done = mutableListOf<String>()
        try {
            val items = Clients.get("/api/remote/pending", 5).getAsJsonArray("items") ?: return done
            for (it in items) {
                val o = it.asJsonObject
                val path = runCatching { Path.of(o.get("client_path").asString) }.getOrNull() ?: continue
                if (!Files.isDirectory(path)) continue // 다른 PC 의 경로
                val name = o.get("name").asString
                log.line("[원격 등록] '$name' ($path) → 이 PC 에서 파일을 올려 분석합니다")
                ensure(path, log, force = true, name = name)
                done += name
            }
        } catch (e: Exception) { /* 서버 연결 전 등 — 다음에 다시 */ } finally { syncing = false }
        return done
    }

    /** 프로젝트 전체 분석 (ANALYZE · /arch 분석): 올려서 임베딩 → 코딩 스타일 → 아키텍처 문서까지 기다린다. */
    fun analyze(root: Path, log: AgentLog, name: String = "", cancelled: () -> Boolean = { false }, onProgress: (String) -> Unit = {}): Pair<String, String> {
        val project = name.ifBlank { projectName(root) }
        val key = project.lowercase().replace(Regex("[^a-z0-9_-]+"), "-").trim('-')
        onProgress("파일을 모아 서버로 올리는 중…")
        ensure(root, log, force = true, arch = "force", name = project)
        val t0 = System.currentTimeMillis()
        var rec: com.google.gson.JsonObject? = null
        fun s(k: String) = rec?.get(k)?.takeIf { !it.isJsonNull }?.asString ?: ""
        while (System.currentTimeMillis() - t0 < 420_000) {
            if (cancelled()) error("중단됨")
            Thread.sleep(3000)
            rec = runCatching { Clients.get("/api/remote/projects", 10).getAsJsonObject("projects").getAsJsonObject(key) }.getOrNull() ?: continue
            val sec = (System.currentTimeMillis() - t0) / 1000
            when {
                s("status") == "error" -> error("임베딩 실패: ${s("error")}")
                s("status") == "indexing" -> onProgress("코드·문서 임베딩 중… (${sec}초)")
                s("arch_status") == "analyzing" -> onProgress("아키텍처 분석 중… (${sec}초)")
                s("status") == "ready" -> break
            }
        }
        val md = runCatching { Clients.get("/api/arch/" + java.net.URLEncoder.encode(project, Charsets.UTF_8).replace("+", "%20")).get("markdown") }
            .getOrNull()?.takeIf { !it.isJsonNull }?.asString ?: ""
        val m = rec?.getAsJsonObject("methods")
        val langs = m?.getAsJsonObject("languages")?.entrySet()?.joinToString(", ") { "${it.key} ${it.value}" } ?: "-"
        val summary = "프로젝트 ${s("name").ifBlank { project }} · 프로필 ${s("profile").ifBlank { "감지 안 됨" }} · 파일 ${rec?.get("files") ?: "?"}개 · 청크 ${rec?.get("chunks") ?: "?"}개\n" +
            "언어: $langs · 들여쓰기 ${m?.get("indentation")?.asString ?: "-"} · 네이밍 ${m?.get("naming")?.asString ?: "-"}" +
            (if (s("arch_status") == "error") "\n아키텍처 분석 실패: ${s("arch_error")}" else "")
        return summary to md
    }
}
