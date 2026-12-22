package com.localagent

import com.intellij.diff.DiffContentFactory
import com.intellij.diff.DiffManager
import com.intellij.diff.requests.SimpleDiffRequest
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.command.WriteCommandAction
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileTypes.FileTypeManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VfsUtil
import com.intellij.psi.PsiDocumentManager
import com.intellij.psi.PsiElement
import com.intellij.psi.PsiManager
import com.intellij.psi.PsiNameIdentifierOwner
import com.intellij.psi.search.GlobalSearchScope
import com.intellij.psi.search.searches.ReferencesSearch
import com.intellij.psi.util.PsiTreeUtil
import com.google.gson.JsonObject
import java.io.File
import java.nio.file.FileSystems
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.NoSuchFileException
import java.nio.file.attribute.BasicFileAttributes
import java.nio.file.attribute.FileTime
import java.util.concurrent.TimeUnit
import kotlin.io.path.isDirectory
import kotlin.io.path.name
import kotlin.io.path.relativeTo

private val EXCLUDED_DIRS = setOf(
    "node_modules", ".git", ".yang", "dist", "build", "target", ".venv", "venv", "__pycache__", ".next",
    "Pods", ".dart_tool", ".gradle", "models", "out", ".idea",
)
private const val MAX_READ = 24_000 // 큰 파일 하나가 대화 예산을 다 쓰지 않게
private const val MAX_OUT = 8_000

/** 도구 실행 환경 (세션이 제공). */
interface ToolHost {
    val project: Project
    val root: Path
    val repoName: String
    val checkpoint: Checkpoint
    val verification: AgentWorkflow.TurnVerification? get() = null
    val originals: MutableMap<String, String> // diff id → 변경 전 내용
    fun isCancelled(): Boolean
    fun approve(kind: String, title: String, detail: String): Boolean
    fun emit(event: Map<String, Any?>)
    fun registerProcess(p: Process?)
}

data class DiskVersion(val modified: FileTime, val created: FileTime, val size: Long, val key: Any?)
data class ReadSnapshot(val text: String, val disk: DiskVersion?, val spans: List<Protocol.ReadSpan>)

/** 대화 턴 단위 변경 기록: 원본 스냅샷으로 되돌리기. */
class Checkpoint {
    val originals = LinkedHashMap<String, String?>() // 절대경로 → 원본(null = 새 파일)
    val binaries = HashMap<String, ByteArray>()       // 이미지 등 바이너리 원본
    val moves = mutableListOf<Pair<String, String>>() // 이동 기록 (원래 → 새), 되돌릴 때 역순
    val readPaths = HashSet<String>()     // 이번 턴에 READ 한 파일 (스타일 기준 확인용)
    val reads = HashMap<Path, ReadSnapshot>()
    val styleChecked = HashSet<String>()  // 스타일 확인을 이미 한 새 파일
    val overwriteOk = HashSet<String>()   // 전체 재작성 경고를 이미 한 파일 (두 번째는 허용)

    fun record(path: Path, before: String?) {
        if (!originals.containsKey(path.toString())) originals[path.toString()] = before
    }

    /** 바이너리 파일(이미지) 원본 기록: null = 새 파일 */
    fun recordBinary(path: Path, before: ByteArray?) {
        if (originals.containsKey(path.toString())) return
        originals[path.toString()] = if (before == null) null else ""
        if (before != null) binaries[path.toString()] = before
    }

    fun revert(project: Project): Int {
        val n = originals.size + moves.size
        for ((from, to) in moves.reversed()) try { FileOps.move(project, Path.of(to), Path.of(from)) } catch (e: Exception) { }
        moves.clear()
        for ((p, before) in originals) {
            when {
                before == null -> FileOps.delete(project, Path.of(p))
                binaries.containsKey(p) -> FileOps.writeBytes(project, Path.of(p), binaries.getValue(p))
                else -> FileOps.write(project, Path.of(p), before)
            }
        }
        originals.clear()
        binaries.clear()
        return n
    }
}

object FileOps {
    /** 모델이 쓴 경로를 작업 폴더 기준 상대 경로로 정리: Godot 의 res:// · 앞의 / · 작업 폴더 절대 경로 · 역슬래시 · 따옴표 */
    fun cleanRel(rootPath: String, rel: String): String {
        var r = rel.trim().trim('`', '\'', '"').replace(Regex("^(res|user)://", RegexOption.IGNORE_CASE), "").replace('\\', '/')
        val rootN = rootPath.replace('\\', '/').trimEnd('/')
        r = if (r.lowercase().startsWith(rootN.lowercase() + "/")) r.substring(rootN.length + 1)
            else if (!Regex("^[a-zA-Z]:/").containsMatchIn(r)) r.replace(Regex("^(\\./|/)+"), "") else r
        return r.ifEmpty { "." }
    }

    fun resolveInRoot(root: Path, rel0: String): Path {
        val rel = cleanRel(root.toString(), rel0)
        val abs = root.resolve(rel).normalize()
        require(abs.startsWith(root.normalize())) { "프로젝트 밖 경로는 사용할 수 없습니다: $rel" }
        require(".git" !in abs.relativeTo(root).map { it.name }) { ".git 내부는 수정할 수 없습니다" }
        return abs
    }

    fun diskVersion(path: Path): DiskVersion? = try {
        val attrs = Files.readAttributes(path, BasicFileAttributes::class.java)
        DiskVersion(attrs.lastModifiedTime(), attrs.creationTime(), attrs.size(), attrs.fileKey())
    } catch (_: NoSuchFileException) {
        null
    }

    /** 에디터에 열린(저장 안 된) 내용까지 반영해 읽는다. */
    fun read(path: Path): String? {
        val vf = LocalFileSystem.getInstance().findFileByNioFile(path)
        if (vf != null) {
            val doc = ApplicationManager.getApplication().runReadAction<com.intellij.openapi.editor.Document?> {
                FileDocumentManager.getInstance().getCachedDocument(vf)
            }
            if (doc != null) return ApplicationManager.getApplication().runReadAction<String> { doc.text }
        }
        return if (Files.isRegularFile(path)) Files.readString(path) else null
    }

    /** IntelliJ 문서 편집으로 기록 → 에디터에서 Cmd+Z 로 되돌릴 수 있다. */
    /** IDE 파일 시스템으로 이동/이름 바꾸기 (에디터·인덱스가 따라감) */
    fun move(project: Project, from: Path, to: Path) {
        var failure: Throwable? = null
        ApplicationManager.getApplication().invokeAndWait {
            try {
                WriteCommandAction.runWriteCommandAction(project, "Yang Coding 이동", "local-agent", {
                    val vf = LocalFileSystem.getInstance().refreshAndFindFileByNioFile(from) ?: throw IllegalStateException("파일이 없습니다: $from")
                    val parent = VfsUtil.createDirectoryIfMissing(to.parent.toString()) ?: throw IllegalStateException("폴더를 만들 수 없습니다: ${to.parent}")
                    if (vf.parent != parent) vf.move(this, parent)
                    if (vf.name != to.fileName.toString()) vf.rename(this, to.fileName.toString())
                })
            } catch (e: Throwable) { failure = e }
        }
        if (!Files.exists(to) && Files.exists(from)) {
            // IDE 파일 시스템으로 옮기지 못했으면 디스크에서 직접 (이름만 바꾸는 경우·잠금 등)
            runCatching {
                Files.createDirectories(to.parent)
                Files.move(from, to)
            }.onFailure { e -> throw IllegalStateException("이동 실패: ${e.message ?: failure?.message ?: e}", e) }
            LocalFileSystem.getInstance().refreshAndFindFileByNioFile(to.parent)?.refresh(false, true)
            LocalFileSystem.getInstance().refreshAndFindFileByNioFile(from.parent)?.refresh(false, true)
        }
    }

    fun mkdirs(project: Project, path: Path) {
        var failure: Throwable? = null
        ApplicationManager.getApplication().invokeAndWait {
            try {
                WriteCommandAction.runWriteCommandAction(project, "Yang Coding 폴더", "local-agent", {
                    VfsUtil.createDirectoryIfMissing(path.toString()) ?: throw IllegalStateException("폴더를 만들 수 없습니다: $path")
                })
            } catch (e: Throwable) { failure = e }
        }
        if (!Files.isDirectory(path)) {
            runCatching { Files.createDirectories(path) }
                .onFailure { e -> throw IllegalStateException("폴더 만들기 실패: ${e.message ?: failure?.message ?: e}", e) }
            LocalFileSystem.getInstance().refreshAndFindFileByNioFile(path)
        }
    }

    fun writeBytes(project: Project, path: Path, bytes: ByteArray) {
        ApplicationManager.getApplication().invokeAndWait {
            WriteCommandAction.runWriteCommandAction(project, "Yang Coding 이미지", "local-agent", {
                val parent = VfsUtil.createDirectoryIfMissing(path.parent.toString())
                    ?: throw IllegalStateException("폴더를 만들 수 없습니다: ${path.parent}")
                val vf = parent.findChild(path.fileName.toString()) ?: parent.createChildData(this, path.fileName.toString())
                vf.setBinaryContent(bytes)
            })
        }
    }

    private val permAsked = mutableSetOf<String>()
    private val osName get() = System.getProperty("os.name").let { if (it.startsWith("Windows")) "Windows" else if (it.startsWith("Mac")) "macOS" else "Linux" }

    fun permissionHelp(code: String): String = if (osName == "Windows")
        "Windows 에서 쓰기가 막혔습니다 ($code). 확인할 것: ① 파일/폴더 '읽기 전용' 속성 ② Windows 보안 → 랜섬웨어 방지 → '제어된 폴더 액세스'에서 IDE 허용 ③ 백신·OneDrive 가 파일을 잠그는지 ④ 폴더가 다른 계정(관리자) 소유인지"
        else "$osName 에서 쓰기가 막혔습니다 ($code). 폴더 소유자·권한(ls -l)을 확인하세요" + if (osName == "macOS") " · 시스템 설정 → 개인정보 보호 및 보안 → 전체 디스크 접근 권한에 IDE 추가" else ""

    /** 운영체제별 권한 부여 명령을 사용자 승인 후 실행 (폴더마다 한 번) */
    fun fixPermission(path: Path, code: String, approve: ((String, String) -> Boolean)?): Boolean {
        val dir = path.parent.toString()
        if (approve == null || !permAsked.add(dir)) return false
        val cmd = if (osName == "Windows")
            listOf("powershell.exe", "-NoProfile", "-Command", "if (Test-Path -LiteralPath '$path') { attrib -R '$path' }; attrib -R '$dir'; icacls '$dir' /grant \"$(${'$'}env:USERNAME):(OI)(CI)M\"")
            else listOf("/bin/sh", "-c", "chmod u+w '$dir'; [ ! -e '$path' ] || chmod u+w '$path'")
        if (!approve("쓰기 권한 복구 ($osName)", "$osName 에서 '$path' 에 쓸 권한이 없습니다 ($code).\n현재 사용자에게 쓰기 권한을 주고 다시 저장할까요?\n명령: ${cmd.last()}")) return false
        return runCatching { ProcessBuilder(cmd).redirectErrorStream(true).start().waitFor(30, java.util.concurrent.TimeUnit.SECONDS) }.getOrDefault(false)
    }

    /** 요청을 시작할 때 작업 폴더에 실제로 쓸 수 있는지 확인. 막혀 있으면 승인 받아 권한 복구. 문제 없으면 "" */
    fun preflightWrite(root: Path, approve: ((String, String) -> Boolean)?): String {
        val probe = root.resolve(".yang-write-test-${ProcessHandle.current().pid()}")
        fun tryWrite(): String = try { Files.writeString(probe, "ok"); val ok = Files.readString(probe) == "ok"; Files.deleteIfExists(probe); if (ok) "" else "MISMATCH" }
            catch (e: java.nio.file.AccessDeniedException) { "ACCESS_DENIED" } catch (e: Exception) { e.javaClass.simpleName }
        var code = tryWrite()
        if (code == "ACCESS_DENIED" && fixPermission(probe, code, approve)) code = tryWrite()
        return if (code.isEmpty()) "" else "작업 폴더($root)에 파일을 쓸 수 없습니다 · $osName · $code\n${permissionHelp(code)}"
    }

    fun write(
        project: Project,
        path: Path,
        content: String,
        beforeWrite: (() -> Unit)? = null,
        approve: ((String, String) -> Boolean)? = null,
    ) {
        val text = content.replace("\r\n", "\n")
        val writeResult = runCatching { ApplicationManager.getApplication().invokeAndWait {
            WriteCommandAction.runWriteCommandAction(project, "Yang Coding 편집", "local-agent", {
                beforeWrite?.invoke()
                val parent = VfsUtil.createDirectoryIfMissing(path.parent.toString())
                    ?: throw IllegalStateException("폴더를 만들 수 없습니다: ${path.parent}")
                val vf = parent.findChild(path.fileName.toString()) ?: parent.createChildData(this, path.fileName.toString())
                val doc = FileDocumentManager.getInstance().getDocument(vf)
                if (doc != null) {
                    doc.setText(text)
                    FileDocumentManager.getInstance().saveDocument(doc)
                } else {
                    VfsUtil.saveText(vf, text)
                }
            })
        } }
        if (beforeWrite != null) writeResult.getOrThrow()
        // 디스크에 실제로 써졌는지 확인: IDE 파일 시스템이 어긋나 있으면(밖에서 만든 파일 등) 직접 쓰고 IDE 에 알린다
        if (runCatching { Files.readString(path).replace("\r\n", "\n") }.getOrNull() != text) {
            check(beforeWrite == null) { "파일 저장 실패: 에디터의 현재 내용을 다시 확인하세요: $path" }
            var attempt = 0
            while (true) {
                try {
                    Files.createDirectories(path.parent)
                    Files.writeString(path, text)
                    break
                } catch (e: java.nio.file.AccessDeniedException) {
                    if (attempt++ < 2 && fixPermission(path, "ACCESS_DENIED", approve)) continue
                    throw IllegalStateException("파일 저장 실패: $path\n${permissionHelp("ACCESS_DENIED")}")
                } catch (e: java.nio.file.FileSystemException) {
                    if (attempt++ < 5) { Thread.sleep(400); continue } // 다른 프로그램이 잠시 잠금
                    throw IllegalStateException("파일 저장 실패: $path (${e.reason ?: e.message})\n${permissionHelp("LOCKED")}")
                }
            }
            LocalFileSystem.getInstance().refreshAndFindFileByNioFile(path)?.refresh(false, false)
            if (runCatching { Files.readString(path).replace("\r\n", "\n") }.getOrNull() != text)
                throw IllegalStateException("파일 저장 실패: $path\n${permissionHelp("MISMATCH")}")
        }
    }

    fun delete(project: Project, path: Path) {
        var failure: Throwable? = null
        ApplicationManager.getApplication().invokeAndWait {
            try {
                WriteCommandAction.runWriteCommandAction(project, "Yang Coding 삭제", "local-agent", {
                    LocalFileSystem.getInstance().refreshAndFindFileByNioFile(path)?.delete(this)
                })
            } catch (e: Throwable) { failure = e }
        }
        if (Files.exists(path)) {
            // IDE 파일 시스템으로 지우지 못했으면(잠금·권한·VFS 불일치) 디스크에서 직접 지운다
            runCatching {
                if (Files.isDirectory(path)) Files.walk(path).use { s -> s.sorted(Comparator.reverseOrder()).forEach { Files.deleteIfExists(it) } }
                else Files.deleteIfExists(path)
            }.onFailure { e -> throw IllegalStateException("삭제 실패: ${e.message ?: failure?.message ?: e}", e) }
            LocalFileSystem.getInstance().refreshAndFindFileByNioFile(path.parent)?.refresh(false, true)
        }
    }

    fun showDiff(project: Project, root: Path, rel: String, before: String) {
        val path = root.resolve(rel)
        val vf = LocalFileSystem.getInstance().refreshAndFindFileByNioFile(path) ?: return
        val factory = DiffContentFactory.getInstance()
        val type = FileTypeManager.getInstance().getFileTypeByFileName(path.fileName.toString())
        val request = SimpleDiffRequest(
            "${path.fileName} (에이전트 변경 전 ↔ 후)",
            factory.create(project, before, type),
            factory.create(project, vf),
            "변경 전", "변경 후",
        )
        ApplicationManager.getApplication().invokeLater { DiffManager.getInstance().showDiff(project, request) }
    }
}

private fun truncate(s: String, max: Int = MAX_OUT) =
    if (s.length <= max) s else s.take(max / 2) + "\n…(${s.length - max}자 생략)…\n" + s.takeLast(max / 2)

/** 운영체제에 맞는 셸: Windows → PowerShell(UTF-8 출력), macOS/Linux → 로그인 셸 */
object Shell {
    val isWindows = System.getProperty("os.name").lowercase().contains("win")
    fun command(cmd: String): List<String> = if (isWindows)
        listOf("powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
            "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; \$OutputEncoding=[System.Text.Encoding]::UTF8; $cmd")
    else listOf(if (File("/bin/zsh").exists()) "/bin/zsh" else System.getenv("SHELL") ?: "/bin/bash", "-lc", cmd)
}

/** 셸 명령 실행 (취소 시 프로세스 종료). */
fun runProcess(cmd: List<String>, cwd: Path, host: ToolHost, timeoutSec: Long = 300): Pair<Int, String> {
    val pb = ProcessBuilder(cmd).directory(cwd.toFile()).redirectErrorStream(true)
    pb.environment()["CI"] = "1"
    pb.environment()["FORCE_COLOR"] = "0"
    val p = pb.start()
    host.registerProcess(p)
    val out = StringBuilder()
    val reader = Thread {
        p.inputStream.bufferedReader().forEachLine {
            synchronized(out) { out.appendLine(it); if (out.length > 200_000) out.delete(0, 100_000) }
        }
    }.apply { isDaemon = true; start() }
    val deadline = System.currentTimeMillis() + timeoutSec * 1000
    while (!p.waitFor(200, TimeUnit.MILLISECONDS)) {
        if (host.isCancelled() || System.currentTimeMillis() > deadline) {
            RunKit.killTree(p) // 셸 아래 gradle·java 같은 자식까지 종료 (안 그러면 출력 통로를 붙잡고 멈춤)
            synchronized(out) { out.appendLine(if (host.isCancelled()) "[중단됨]" else "[시간 초과 ${timeoutSec}s — 종료됨]") }
            break
        }
    }
    reader.join(2000)
    host.registerProcess(null)
    return (if (p.isAlive) -1 else p.exitValue()) to synchronized(out) { out.toString() }
}

private var seq = 0

private fun JsonObject.str(key: String) = get(key)?.takeIf { !it.isJsonNull }?.asString ?: ""

fun executeTool(call: ToolCall, host: ToolHost): String {
    val id = "t${System.currentTimeMillis()}-${seq++}"
    fun emit(title: String, status: String, detail: String? = null, diff: Map<String, Any>? = null) =
        host.emit(mapOf("type" to "tool", "id" to id, "title" to title, "status" to status, "detail" to detail, "diff" to diff))

    // 원격 모드: 서버(맥)의 엔진을 켜고 끄는 기능은 쓸 수 없다
    val serverSide = call is ToolCall.Model && call.action in setOf("start", "stop", "3d", "2d", "off")
    if (Clients.remote && serverSide) {
        emit(call.kind, "denied", "원격 모드에서는 사용할 수 없음")
        return "[${call.kind.uppercase()}] 원격 모드에서는 사용할 수 없습니다 (서버에서 코드를 실행/설정하는 기능은 보안상 차단). " +
            "대신 이 PC 에서 READ/EDIT/RUN 으로 직접 구현·테스트하세요."
    }
    return try {
        when (call) {
            is ToolCall.Read -> {
                val path = FileOps.resolveInRoot(host.root, call.path)
                val disk = FileOps.diskVersion(path)
                val text = FileOps.read(path)
                if (text == null && Files.isDirectory(path)) {
                    // 폴더를 READ 하면 '파일 없음' 대신 폴더 목록 (모델이 test/ 같은 폴더를 READ 하는 일이 잦다)
                    val items = WorkspaceInfo.listDir(host.root, path)
                    val dirRel = call.path.trimEnd('/')
                    emit("List $dirRel/", "done", "폴더 · ${items.size}개")
                    "[READ ${call.path}] 폴더입니다 — 대신 목록을 보여 줍니다 (파일은 READ 경로/파일명).\n[LIST $dirRel] ${items.size}개 (폴더는 / 로 끝남)\n${items.joinToString("\n")}"
                } else if (text == null) {
                    emit("Read ${call.path}", "error", "파일 없음"); "[READ ${call.path}] 파일이 없습니다. 경로를 모르면 FIND 이름 또는 LIST 폴더 로 찾으세요."
                } else {
                    if (FileOps.diskVersion(path) != disk) return "[READ ${call.path}] 실패: 읽는 중 변경되었습니다. 다시 READ 하세요."
                    val excerpt = Protocol.readExcerpt(text, call.start ?: 1, call.end, MAX_READ)
                    val previous = host.checkpoint.reads[path]
                    val spans = if (previous?.text == text && previous.disk == disk) previous.spans + excerpt.span else listOf(excerpt.span)
                    host.checkpoint.reads[path] = ReadSnapshot(text, disk, spans)
                    host.checkpoint.readPaths += call.path.removePrefix("./")
                    val bodyLines = excerpt.body.split("\n")
                    val pad = maxOf(4, excerpt.endLine.toString().length)
                    val numbered = bodyLines.mapIndexed { i, l -> "${(excerpt.startLine + i).toString().padStart(pad)}| $l" }.joinToString("\n")
                    emit("Read ${call.path}", "done", "${bodyLines.size}줄 / 전체 ${excerpt.totalLines}줄")
                    "[READ ${call.path} lines ${excerpt.startLine}-${excerpt.endLine} / total ${excerpt.totalLines}]\n$numbered" +
                        if (excerpt.truncated) "\n…(잘림: 나머지 줄은 <<<READ ${call.path}:${excerpt.endLine + 1}-${minOf(excerpt.totalLines, excerpt.endLine + 200)}>>> 또는 OUTLINE 으로 확인하세요)" else ""
                }
            }

            is ToolCall.Find -> {
                emit("Find \"${call.query}\"", "running")
                val scored = mutableListOf<Pair<Int, String>>()
                for (p in WorkspaceInfo.walkFiles(host.root, 60_000) { f -> f.relativeTo(host.root).none { it.name in EXCLUDED_DIRS } }) {
                    if (host.isCancelled()) break
                    val rel = host.root.relativize(p).toString().replace('\\', '/')
                    val sc = GrepFormat.scoreFileMatch(rel, call.query)
                    if (sc > 0) scored += sc to rel
                }
                scored.sortWith(compareByDescending<Pair<Int, String>> { it.first }.thenBy { it.second })
                val top = scored.take(30).map { it.second }
                emit("Find \"${call.query}\"", "done", "${top.size}개")
                if (top.isEmpty()) "[FIND ${call.query}] 일치하는 파일이 없습니다. 키워드를 줄이거나 LIST . 으로 폴더 구조를 확인하세요."
                else "[FIND ${call.query}] ${scored.size}개 중 상위 ${top.size}개\n${top.joinToString("\n")}"
            }

            is ToolCall.Outline -> {
                val path = FileOps.resolveInRoot(host.root, call.path)
                val text = FileOps.read(path)
                if (text == null) {
                    emit("Outline ${call.path}", "error", "파일 없음")
                    "[OUTLINE ${call.path}] 파일이 없습니다. FIND 로 정확한 경로를 찾으세요."
                } else {
                    val totalLines = text.replace("\r\n", "\n").count { it == '\n' } + 1
                    val psiItems = psiOutline(host.project, path)
                    val items = if (psiItems.isNotEmpty()) psiItems else GrepFormat.extractOutline(text, call.path)
                    emit("Outline ${call.path}", "done", "${items.size}개 심볼 · ${totalLines}줄")
                    if (items.isEmpty()) "[OUTLINE ${call.path}] (전체 ${totalLines}줄 · 추출된 심볼 없음 — READ ${call.path}:1-120 으로 직접 확인하세요)"
                    else "[OUTLINE ${call.path}] 총 ${totalLines}줄 · 심볼 ${items.size}개\n${items.joinToString("\n")}"
                }
            }

            is ToolCall.Symbol -> {
                emit("Symbol ${call.name}", "running")
                val esc = Regex.escape(call.name)
                val defPat = """(?:(?:export|public|private|protected|const|let|var|function|class|interface|type|enum|def|fun|val)\s+$esc\b|^\s*['"]?$esc['"]?\s*[:=(])"""
                val hits = grepFiles(host.root, defPat, null, ignoreCase = true, word = false, filesOnly = false, context = 0) { host.isCancelled() }
                emit("Symbol ${call.name}", "done", "${hits.size}건")
                if (hits.isEmpty()) "[SYMBOL ${call.name}] 정의를 찾지 못했습니다. GREP -i ${call.name} 또는 FIND 로 찾아 보세요."
                else "[SYMBOL ${call.name}] ${hits.size}건\n${GrepFormat.formatGrep(hits.take(40))}"
            }

            is ToolCall.Refs -> {
                emit("Refs ${call.target}", "running")
                val locM = Regex("""^(.+?):(\d+)(?::(\d+))?$""").find(call.target)
                val psiRefs = if (locM != null) {
                    val p = FileOps.resolveInRoot(host.root, locM.groupValues[1])
                    val lineNum = locM.groupValues[2].toInt().coerceAtLeast(1)
                    val colNum = locM.groupValues[3].toIntOrNull()
                    psiReferences(host.project, host.root, p, lineNum, colNum)
                } else emptyList()
                val out = if (psiRefs.isNotEmpty()) psiRefs else {
                    val symbolName = if (locM != null) {
                        val p = FileOps.resolveInRoot(host.root, locM.groupValues[1])
                        val lineIdx = (locM.groupValues[2].toInt() - 1).coerceAtLeast(0)
                        val lineText = FileOps.read(p)?.replace("\r\n", "\n")?.split("\n")?.getOrNull(lineIdx).orEmpty()
                        val mId = Regex("""(?:export|public|private|protected|const|let|var|function|class|interface|type|enum|def|fun|val)\s+([A-Za-z_${'$'}][\w${'$'}]*)|([A-Za-z_${'$'}][\w${'$'}]*)\s*[:=(]""").find(lineText)
                        mId?.groupValues?.get(1)?.ifEmpty { mId.groupValues[2] } ?: Regex("""[A-Za-z_${'$'}][\w${'$'}]{2,}""").find(lineText)?.value.orEmpty()
                    } else call.target
                    if (symbolName.isNotEmpty()) {
                        grepFiles(host.root, symbolName, null, ignoreCase = false, word = true, filesOnly = false, context = 0) { host.isCancelled() }
                    } else emptyList()
                }
                emit("Refs ${call.target}", "done", "${out.size}건")
                if (out.isEmpty()) "[REFS ${call.target}] 참조를 찾지 못했습니다."
                else "[REFS ${call.target}] ${out.size}건\n${truncate(GrepFormat.formatGrep(out))}"
            }

            is ToolCall.ListFiles -> {
                if (WorkspaceInfo.isDirListing(call.pattern)) {
                    val dir = FileOps.resolveInRoot(host.root, if (call.pattern == ".") "" else call.pattern)
                    if (!Files.isDirectory(dir)) return "[LIST ${call.pattern}] 그런 폴더가 없습니다. LIST . 으로 최상위부터 확인하세요."
                    val items = WorkspaceInfo.listDir(host.root, dir)
                    emit("List ${call.pattern}", "done", "${items.size}개")
                    return "[LIST ${call.pattern}] ${items.size}개 (폴더는 / 로 끝남)\n${items.joinToString("\n")}"
                }
                val patterns = listOf(call.pattern, call.pattern.removePrefix("**/")).distinct()
                    .map { FileSystems.getDefault().getPathMatcher("glob:$it") }
                val files = WorkspaceInfo.walkFiles(host.root, 400) { p ->
                    val rel = p.relativeTo(host.root)
                    rel.none { it.name in EXCLUDED_DIRS } && patterns.any { it.matches(rel) }
                }.map { it.relativeTo(host.root).toString().replace('\\', '/') }.sorted()
                emit("List ${call.pattern}", "done", "${files.size}개")
                "[LIST ${call.pattern}] ${files.size}개\n${files.joinToString("\n")}"
            }

            is ToolCall.Grep -> {
                emit("Grep ${call.pattern}", "running")
                if (call.pattern.isBlank()) return "[GREP] 실패: 검색 패턴이 필요합니다."
                var lines = grepFiles(host.root, call.pattern, call.scope, call.ignoreCase, call.word, call.filesOnly, call.context ?: 0) { host.isCancelled() }
                var retried = false
                if (lines.isEmpty() && !call.ignoreCase && Regex("[A-Za-z]").containsMatchIn(call.pattern)) {
                    lines = grepFiles(host.root, call.pattern, call.scope, true, call.word, call.filesOnly, call.context ?: 0) { host.isCancelled() }
                    retried = lines.isNotEmpty()
                }
                emit("Grep ${call.pattern}", "done", "${lines.size}건${if (retried) " (대소문자 무시)" else ""}")
                val body = if (call.filesOnly) lines.joinToString("\n") else truncate(GrepFormat.formatGrep(lines))
                "[GREP ${call.scope?.let { "$it :: " } ?: ""}${call.pattern}] ${lines.size}건${if (retried) " (대소문자 무시 재검색)" else ""}${if (lines.size >= 300) " (300건까지만 — 더 구체적인 패턴이나 경로로 좁히세요)" else ""}\n$body"
            }

            is ToolCall.Delete, is ToolCall.Move, is ToolCall.Mkdir -> fileOp(call, host) { t, st, d -> emit(t, st, d) }

            is ToolCall.Search -> {
                if (host.repoName.isBlank()) return "[SEARCH] 현재 프로젝트의 색인을 찾지 못했습니다. 이 작업 폴더에서 FIND, SYMBOL 또는 경로를 지정한 GREP을 사용하세요."
                // 스타일 검색(/api/style/search)은 삭제 → 프롬프트 컨텍스트와 같은 /api/context 검색을 쓴다
                val res = Clients.post("/api/context", mapOf("query" to call.query, "top_k" to 6, "project" to host.repoName))
                val hits = res.getAsJsonArray("hits")?.map { it.asJsonObject } ?: emptyList()
                emit("Search \"${call.query}\"", "done", hits.joinToString(", ") { it.str("source") })
                "[SEARCH ${call.query}]\n" + if (hits.isEmpty()) "결과 없음 — FIND·GREP 로 찾으세요." else hits.joinToString("\n") {
                    val score = it.get("score")?.takeIf { s -> s.isJsonPrimitive }?.asDouble
                    "--- ${it.str("source")}${score?.let { v -> " (${"%.2f".format(v)})" } ?: ""} ---\n${it.str("content")}"
                }
            }

            is ToolCall.Write, is ToolCall.Edit -> {
                val rel = if (call is ToolCall.Write) call.path else (call as ToolCall.Edit).path
                val path = FileOps.resolveInRoot(host.root, rel)
                val disk = FileOps.diskVersion(path)
                val before = FileOps.read(path)
                val snapshot = host.checkpoint.reads[path]
                if (before != null && (snapshot?.text != before || snapshot.disk != disk)) {
                    return "[${call.kind.uppercase()} $rel] 실패: 현재 파일의 수정 구간을 먼저 READ 하세요."
                }
                if (before != null && call is ToolCall.Write &&
                    snapshot?.spans?.any { it.start == 0 && it.end == before.replace("\r\n", "\n").length } != true) {
                    return "[FILE $rel] 실패: 부분 READ로 확인한 기존 파일은 EDIT로 수정하세요."
                }
                var styleNote = ""
                if (call is ToolCall.Write && before == null && host.checkpoint.styleChecked.add(rel.removePrefix("./"))) {
                    // 같은 스타일 강제: 새 파일인데 같은 역할의 기존 파일을 아직 안 읽었으면 한 번 멈추고 그 파일을 보여 준다
                    val files = WorkspaceInfo.walkFiles(host.root, 6000).map { host.root.relativize(it).toString().replace('\\', '/') }
                    val sib = WorkspaceInfo.pickStyleSibling(rel.removePrefix("./"), files)
                    if (sib != null && sib !in host.checkpoint.readPaths) {
                        val ex = FileOps.read(host.root.resolve(sib)).orEmpty().lines().take(80).joinToString("\n")
                        // 저장을 막고 돌려보내면 모델이 '작성하겠습니다'만 하고 끝나 파일이 안 생기는 일이 있었다 → 저장하고 참고만 붙인다
                        if (ex.isNotBlank()) styleNote = "\n\n(참고: 같은 역할의 기존 파일 $sib — 구조·네이밍·주석 습관이 다르면 EDIT 로 맞추세요)\n```\n${ex.lines().take(60).joinToString("\n")}\n```"
                    }
                }
                val after: String = if (call is ToolCall.Write) {
                    if (call.content.endsWith("\n")) call.content else call.content + "\n"
                } else {
                    call as ToolCall.Edit
                    if (before == null) {
                        emit("Edit $rel", "error", "파일 없음")
                        return "[EDIT $rel] 파일이 없습니다. 새 파일은 FILE 블록으로 만드세요."
                    }
                    if (call.blocks.isEmpty()) return "[EDIT $rel] SEARCH/REPLACE 블록을 찾지 못했습니다. 형식을 확인하세요."
                    val rangeHint = if (call.start != null && call.end != null) call.start..call.end else null
                    val r = Protocol.applyVerifiedEdit(before, call.blocks, checkNotNull(snapshot).spans, rangeHint)
                    if (r.applied == 0) {
                        emit("Edit $rel", "error", r.failed.joinToString("\n"))
                        return "[EDIT $rel] 실패 (파일은 그대로):\n${r.failed.joinToString("\n")}\n위에 보인 실제 원문으로 SEARCH 를 고쳐 EDIT 를 다시 하세요. FILE 로 파일 전체를 다시 쓰지 마세요."
                    }
                    r.content
                }
                if (before == after) return "[${call.kind.uppercase()} $rel] 변경 사항 없음"
                // 처음부터 다시 쓰기 방지: 기존 파일 대부분을 FILE 로 갈아엎으려 하면 한 번 멈추고 EDIT 를 권한다
                if (before != null) {
                    val kept = WorkspaceInfo.keptRatio(before, after)
                    val lines = before.lines().size
                    val madeNow = host.checkpoint.originals.containsKey(path.toString()) && host.checkpoint.originals[path.toString()] == null // 이번 요청에서 만든 파일
                    if (!madeNow && lines > 15 && kept < 0.6 && host.checkpoint.overwriteOk.add(rel.removePrefix("./"))) {
                        val tag = if (call is ToolCall.Write) "FILE" else "EDIT"
                        emit("Overwrite check $rel", "done", "기존 코드 ${(kept * 100).toInt()}% 만 남음")
                        return "[$tag $rel] 적용하지 않았습니다 — 이 변경으로 기존 파일(${lines}줄)의 코드 ${((1 - kept) * 100).toInt()}% 가 사라집니다.\n" +
                            "사용자가 기존 기능을 없애거나 바꾸라고 하지 않았다면, 기존 코드는 그대로 두고 필요한 부분만 추가·수정하세요 (작은 EDIT 여러 개).\n" +
                            "사용자가 정말 기존 것을 대체하라고 했다면 같은 $tag 를 한 번 더 보내세요."
                    }
                }
                val (added, removed) = Protocol.lineDiffStats(before ?: "", after)
                val title = "${if (before == null) "Create" else "Edit"} $rel"
                if (!host.approve("edit", title, "+$added −$removed")) {
                    emit(title, "denied"); return "[$title] 사용자가 거부했습니다."
                }
                FileOps.write(host.project, path, after, beforeWrite = {
                    check(FileOps.diskVersion(path) == disk && FileOps.read(path) == before) {
                        "파일이 변경되었습니다. READ로 다시 확인하세요: $rel"
                    }
                    host.checkpoint.record(path, before)
                })
                host.verification?.changed(rel)
                host.checkpoint.reads.remove(path)
                if (call is ToolCall.Edit) {
                    // 결과에 줄 번호로 보여 준 구간은 READ 한 것으로 친다 (같은 곳을 이어서 고칠 때 다시 READ 하지 않게)
                    val saved = FileOps.read(path)
                    val spans = if (saved == null) emptyList() else EditSpan.editedSpans(saved, call.blocks.map { it.replace })
                    if (saved != null && spans.isNotEmpty()) host.checkpoint.reads[path] = ReadSnapshot(saved, FileOps.diskVersion(path), spans)
                }
                host.originals[id] = before ?: ""
                emit(title, "done", id, mapOf("path" to rel, "added" to added, "removed" to removed))
                val shown = if (call is ToolCall.Edit) EditSpan.editedRegions(after, call.blocks.map { it.replace }) else ""
                "[$title] 완료 (+$added −$removed) · 저장 위치 $path$styleNote$shown"
            }

            is ToolCall.Run -> {
                val title = "Run: ${call.command}"
                val install = AgentWorkflow.needsInstallApproval(call.command)
                // 되돌릴 수 없는 명령 (git clean · reset --hard · rm -rf …): 매번 경고 승인 + 실행 직전 작업물 자동 백업
                val danger = AgentWorkflow.destructiveCommand(call.command)
                var backupNote = ""
                if (danger.isNotEmpty()) {
                    if (!host.approve("danger", "⚠️ ${call.command}", AgentWorkflow.dangerDetail(call.command, danger,
                            "허용하면 실행 직전에 커밋하지 않은 수정·새 파일을 ${Backup.backupRoot()} 에 자동 백업합니다."))) {
                        emit(title, "denied")
                        return "[RUN ${call.command}] 사용자가 거부했습니다 (되돌릴 수 없는 명령: $danger). 이 명령 없이 요청을 진행하세요. 같은 효과를 내는 다른 삭제·초기화 명령으로 우회하지 마세요."
                    }
                    val note = Backup.backupWorktree(host.root, host.repoName, call.command)
                    backupNote = "\n[자동 백업] $note"
                    emit("작업물 자동 백업", "done", note)
                } else if (DevKit.updatesTestBaseline(call.command).isNotEmpty()) {
                    // 골든·스냅샷 기준 덮어쓰기: 실패한 테스트를 '통과'로 바꿔 버릴 수 있어 매번 묻는다
                    if (!host.approve("danger", "⚠️ ${call.command}", "테스트 기준 갱신: ${DevKit.updatesTestBaseline(call.command)}.\n화면·결과를 일부러 바꾼 경우에만 허용하세요. 실패를 감추려는 것이면 거부하세요.\n명령: ${call.command}")) {
                        emit(title, "denied")
                        return "[RUN ${call.command}] 사용자가 테스트 기준 갱신을 거부했습니다. 기준을 덮어쓰지 말고 코드를 고쳐 테스트를 통과시키세요."
                    }
                } else if ((install || !WorkspaceInfo.isReadOnlyGit(call.command)) && !host.approve(if (install) (if (DevKit.projectLocalInstall(call.command)) "deps" else "install") else "run", title,
                        if (install) "${if (DevKit.projectLocalInstall(call.command)) "프로젝트 의존성을 받습니다 (이 프로젝트 폴더 안에만 설치)." else "설치 명령을 실행할까요? 전역 환경(이 PC 전체)이 변경될 수 있습니다."}\n명령: ${call.command}\n작업 폴더: ${host.root}" else call.command)) {
                    emit(title, "denied")
                    return "[RUN ${call.command}] 사용자가 실행을 거부했습니다. 다른 방법을 제안하거나 이유를 물어보세요."
                }
                emit(title, "running")
                if (RunKit.isLongRunning(call.command)) {
                    // 서버·개발 서버(bootRun, npm run dev …): 끝나기를 기다리지 않고 준비 완료/실패가 보이면 바로 돌아온다
                    val (ok, text) = RunKit.runServer(call.command, Shell.command(call.command), host.root, { host.isCancelled() }, { d -> emit(title, "running", d) })
                    emit(title, if (ok) "done" else "error", text.takeLast(3000))
                    return truncate(text)
                }
                val kind = if (danger.isEmpty() && DevKit.updatesTestBaseline(call.command).isEmpty()) AgentWorkflow.runVerificationKind(call.command) else null
                if (kind == null && !WorkspaceInfo.isReadOnlyGit(call.command) && AgentWorkflow.runMayChangeWorkspace(call.command)) host.verification?.changed()
                val (code, out) = runProcess(Shell.command(call.command), host.root, host, DevKit.commandTimeoutMs(call.command) / 1000)
                val t = truncate(out.trim())
                val hint = if (code == 0) "" else DevKit.installFailureHint(out)
                if (install || (code != 0 && Regex("command not found|is not recognized").containsMatchIn(out))) DevRunner.invalidateEnv(host.root)
                emit(title, if (code == 0) "done" else "error", "exit $code\n${t.takeLast(3000)}$hint")
                val header = "[RUN ${call.command}] exit code $code"
                if (kind != null && !host.isCancelled()) {
                    AgentWorkflow.verificationOutcome(call.command, "$header\n$out")?.let { host.verification?.record(kind, call.command, it, t) }
                }
                "$header\n$t$hint$backupNote"
            }

            is ToolCall.Test -> {
                val title = "Test" + if (call.targets.isNotEmpty()) " " + call.targets.joinToString(" ") else " (전체)"
                if (!host.approve("run", title, "테스트를 실행합니다 (프로젝트 코드가 실행됩니다).\n대상: ${call.targets.joinToString(", ").ifEmpty { "프로젝트 전체" }}")) {
                    emit(title, "denied"); return "[TEST] 사용자가 실행을 거부했습니다."
                }
                emit(title, "running")
                val rep = DevRunner.runTests(host.root, call.targets, { host.isCancelled() }) { d -> emit(title, "running", d) }
                if (!host.isCancelled() && rep.ran.isNotEmpty()) host.verification?.record("test", title, rep.ok, rep.text)
                if ("찾지 못했습니다" in rep.text) DevRunner.invalidateEnv(host.root)
                emit("$title — ${if (rep.ok) "통과" else "실패 ${rep.failed}"}", if (rep.ok) "done" else "error", rep.text.take(4000))
                rep.text
            }

            is ToolCall.Check -> {
                emit("Check (정적 검사)", "running")
                val rep = DebugRunner.runCheck(host.project, host.root, null)
                emit("Check (정적 검사)", if (rep.errors > 0) "error" else "done", rep.text.take(3000))
                if (!host.isCancelled()) host.verification?.record("static", "CHECK", rep.errors == 0, rep.text)
                rep.text.replace("[자동 검사]", "[CHECK]")
            }

            is ToolCall.Play -> {
                val r = call.req
                val title = "Play: ${r.kind}${if (r.target.isNotBlank()) " " + r.target else ""}${if (r.seconds > 0) " (${r.seconds}초)" else ""}"
                if (!host.approve(if (AgentWorkflow.needsInstallApproval(call.req.target)) "install" else "run", title, "게임·앱을 실행해 오류와 화면을 확인합니다.\n$title")) {
                    emit(title, "denied")
                    return "[PLAY] 사용자가 실행을 거부했습니다. CHECK 나 코드 확인으로 대신 진행하세요."
                }
                emit(title, "running")
                val res = DebugRunner.runPlay(host.root, r, { host.isCancelled() }) { emit(title, "running", it) }
                if (!host.isCancelled() && (res.observed || res.errors > 0)) host.verification?.record("smoke", title, res.observed && res.errors == 0, res.text)
                emit(title, if (res.errors > 0) "error" else "done", res.text.take(4000))
                res.text
            }

            is ToolCall.Rule -> {
                val r = com.localagent.harness.RuleFlow.propose(call.text, call.scope, host.repoName.ifBlank { RemoteIndex.projectName(host.root) },
                    { k, t, d -> host.approve(k, t, d) }, { host.isCancelled() })
                emit("Rule (${call.scope})", if (r.saved != null) "done" else "denied", r.message)
                r.message
            }

            is ToolCall.Analyze -> {
                val target = if (call.path.isBlank()) host.root else FileOps.resolveInRoot(host.root, call.path)
                val name = if (call.path.isBlank()) RemoteIndex.projectName(host.root) else ""
                val title = "Analyze: ${call.path.ifBlank { name }}"
                if (!host.approve("index", title, "이 PC 의 $target 코드·문서를 서버(맥)로 올려 임베딩하고 코딩 스타일·아키텍처를 분석합니다 (1~3분).")) {
                    emit(title, "denied"); return "[ANALYZE] 사용자가 분석을 거부했습니다. 지금 있는 정보(LIST/READ)로 진행하세요."
                }
                emit(title, "running", "분석 시작")
                val quiet = object : AgentLog { override fun line(text: String, level: String) {}; override fun raw(text: String) {}; override fun show() {} }
                val (summary, md) = RemoteIndex.analyze(target, quiet, name, { host.isCancelled() }) { emit(title, "running", it) }
                emit(title, "done", summary)
                "[ANALYZE] 완료\n$summary\n\n## 아키텍처 · 코딩 규칙 (새로 분석)\n${md.take(7000).ifBlank { "(아키텍처 문서 없음)" }}"
            }

            is ToolCall.Model -> when (call.action) {
                "list", "status" -> {
                    val eng = Clients.get("/api/engine/status")
                    val engLine = if (eng.get("online").asBoolean)
                        "엔진 실행 중: ${eng.getAsJsonObject("model")?.str("model_name")} (ctx ${eng.getAsJsonObject("model")?.get("n_ctx")})"
                    else "엔진 꺼짐"
                    emit("Model status", "done", engLine)
                    "[MODEL ${call.action}]\n$engLine"
                }
                "start" -> {
                    emit("Engine start", "running", "모델 로딩 중 (최대 3분)")
                    val res = Clients.post("/api/engine/start", mapOf("model" to call.arg), 240)
                    val name = res.getAsJsonObject("model")?.str("model_name") ?: res.str("message")
                    emit("Engine start", "done", "${res.str("status")} $name")
                    "[MODEL start] ${res.str("status")} $name"
                }
                "stop" -> {
                    val res = Clients.post("/api/engine/stop", emptyMap<String, Any>())
                    emit("Engine stop", "done", res.str("status"))
                    "[MODEL stop] ${res.str("status")}"
                }
                "3d", "2d", "off" -> { // 엔진 전환: 메모리 때문에 Qwen4 · 3D · 2D 중 하나만
                    val label = mapOf("3d" to "3D 작업", "2d" to "2D 영상", "off" to "모두 끄기")[call.action]
                    emit("엔진 → $label", "running", "전환 중")
                    val res = Clients.post("/api/mode", mapOf("mode" to call.action), 240)
                    emit("엔진 → $label", "done", "지금: ${res.str("mode")}")
                    val on = { o: String -> res.getAsJsonObject(o)?.get("running")?.asBoolean == true }
                    "[MODEL ${call.action}] 지금 모드: ${res.str("mode")} (Qwen4 ${if (on("engine")) "켜짐" else "꺼짐"} · 3D 스튜디오 ${if (on("studio")) "켜짐" else "꺼짐"})"
                }
                else -> "[MODEL] 알 수 없는 동작: ${call.action}"
            }

        }
    } catch (e: Exception) {
        val msg = e.message ?: e.toString()
        emit(call.kind, "error", msg)
        "[${call.kind.uppercase()} 오류] $msg"
    }
}

fun projectRoot(project: Project): Path? = project.basePath?.let { File(it).toPath() }


// ---- IntelliJ PSI 네이티브 탐색 (OUTLINE · REFS — Java/Kotlin/TS/JS/Python 등 IDE 인덱스 직접 활용) ------------
private fun psiOutline(project: Project, path: Path, maxItems: Int = 120): List<String> = runCatching {
    ApplicationManager.getApplication().runReadAction<List<String>> {
        val vf = LocalFileSystem.getInstance().findFileByNioFile(path) ?: return@runReadAction emptyList()
        val psiFile = PsiManager.getInstance(project).findFile(vf) ?: return@runReadAction emptyList()
        val doc = PsiDocumentManager.getInstance(project).getDocument(psiFile) ?: return@runReadAction emptyList()
        val out = mutableListOf<String>()
        val seen = HashSet<Pair<Int, String>>()
        for (el in PsiTreeUtil.findChildrenOfType(psiFile, PsiNameIdentifierOwner::class.java)) {
            if (out.size >= maxItems) break
            val name = el.name?.takeIf { it.isNotBlank() } ?: continue
            val idEl = el.nameIdentifier ?: el
            val offset = idEl.textOffset.coerceIn(0, doc.textLength)
            val line = doc.getLineNumber(offset) + 1
            if (!seen.add(line to name)) continue
            val lineStart = doc.getLineStartOffset(line - 1)
            val lineEnd = doc.getLineEndOffset(line - 1)
            val lineText = doc.charsSequence.subSequence(lineStart, lineEnd).toString().trim().take(100)
            out += "${line.toString().padStart(4)}| $lineText"
        }
        out.sortedBy { it.substringBefore('|').trim().toIntOrNull() ?: Int.MAX_VALUE }
    }
}.getOrDefault(emptyList())

private fun psiReferences(project: Project, root: Path, path: Path, lineNum: Int, colNum: Int?, limit: Int = 60): List<String> = runCatching {
    ApplicationManager.getApplication().runReadAction<List<String>> {
        val vf = LocalFileSystem.getInstance().findFileByNioFile(path) ?: return@runReadAction emptyList()
        val psiFile = PsiManager.getInstance(project).findFile(vf) ?: return@runReadAction emptyList()
        val doc = PsiDocumentManager.getInstance(project).getDocument(psiFile) ?: return@runReadAction emptyList()
        if (lineNum < 1 || lineNum > doc.lineCount) return@runReadAction emptyList()
        val lineStart = doc.getLineStartOffset(lineNum - 1)
        val lineEnd = doc.getLineEndOffset(lineNum - 1)
        val lineText = doc.charsSequence.subSequence(lineStart, lineEnd).toString()
        val offset = if (colNum != null) {
            (lineStart + (colNum - 1).coerceAtLeast(0)).coerceAtMost(lineEnd)
        } else {
            val mId = Regex("""(?:export|public|private|protected|const|let|var|function|class|interface|type|enum|def|fun|val)\s+([A-Za-z_${'$'}][\w${'$'}]*)|([A-Za-z_${'$'}][\w${'$'}]*)\s*[:=(]""").find(lineText)
            val sym = mId?.groupValues?.get(1)?.ifEmpty { mId.groupValues[2] }
            val idx = if (sym != null) lineText.indexOf(sym).coerceAtLeast(0) else lineText.indexOfFirst { !it.isWhitespace() }.coerceAtLeast(0)
            (lineStart + idx).coerceAtMost(lineEnd)
        }
        val leaf = psiFile.findElementAt(offset) ?: return@runReadAction emptyList()
        val target: PsiElement = PsiTreeUtil.getParentOfType(leaf, PsiNameIdentifierOwner::class.java, false)
            ?: leaf.parent?.reference?.resolve()
            ?: return@runReadAction emptyList()
        val scope = GlobalSearchScope.projectScope(project)
        val out = mutableListOf<String>()
        val rootNorm = root.normalize().toString().replace('\\', '/').trimEnd('/').lowercase()
        for (ref in ReferencesSearch.search(target, scope).findAll()) {
            if (out.size >= limit) break
            val refFile = ref.element.containingFile ?: continue
            val rvf = refFile.virtualFile ?: continue
            val fp = rvf.path.replace('\\', '/')
            if (!fp.lowercase().startsWith("$rootNorm/")) continue
            val rel = fp.substring(rootNorm.length + 1)
            val rdoc = PsiDocumentManager.getInstance(project).getDocument(refFile) ?: continue
            val ln = rdoc.getLineNumber(ref.element.textOffset.coerceIn(0, rdoc.textLength)) + 1
            val txt = rdoc.charsSequence.subSequence(rdoc.getLineStartOffset(ln - 1), rdoc.getLineEndOffset(ln - 1)).toString().trim().take(200)
            out += "$rel:$ln: $txt"
        }
        out.distinct()
    }
}.getOrDefault(emptyList())

// ---- GREP (ripgrep 우선 → 없으면 JVM 순회 · scope/플래그/문맥줄 지원) --------------------------------
private val rgBin: String? by lazy {
    val exe = if (Shell.isWindows) "rg.exe" else "rg"
    val candidates = listOf("/opt/homebrew/bin/$exe", "/usr/local/bin/$exe", "/usr/bin/$exe", exe)
    candidates.firstOrNull { c ->
        if (c == exe) runCatching { ProcessBuilder(exe, "--version").start().waitFor(2, TimeUnit.SECONDS) }.getOrDefault(false)
        else File(c).canExecute()
    }
}

private fun grepFiles(
    root: Path,
    pattern: String,
    scope: String? = null,
    ignoreCase: Boolean = false,
    word: Boolean = false,
    filesOnly: Boolean = false,
    context: Int = 0,
    cancelled: () -> Boolean,
): List<String> {
    val scoped = if (!scope.isNullOrBlank()) {
        runCatching { FileOps.resolveInRoot(root, scope) }.getOrNull() ?: return emptyList()
    } else root
    val glob = scope?.takeIf { it.any { c -> c in "*?{}[]" } }?.let { root.relativize(scoped).toString().replace('\\', '/') }
    val target = if (glob != null) root else scoped
    if (!Files.exists(target)) return emptyList()
    val targetRel = root.relativize(target).toString().replace('\\', '/')
    val rg = rgBin
    if (rg != null) {
        val args = mutableListOf(rg, "--color", "never", "--max-columns", "300", "--max-columns-preview", "--max-filesize", "1M")
        for (d in EXCLUDED_DIRS) { args += "-g"; args += "!**/$d/**" }
        args += listOf("-g", "!*.min.*", "-g", "!*.map", "-g", "!*lock*")
        if (filesOnly) args += "--files-with-matches"
        else {
            args += listOf("--line-number", "--with-filename", "--no-heading", "--max-count", "30")
            if (context > 0) { args += "-C"; args += context.toString() }
        }
        if (glob != null) args += listOf("-g", glob)
        if (ignoreCase) args += "-i"
        if (word) args += "-w"
        args += listOf("-e", pattern, "--", if (targetRel.isNotEmpty()) "./$targetRel" else ".")
        val rgOut = runCatching {
            val p = ProcessBuilder(args).directory(root.toFile()).start()
            val lines = mutableListOf<String>()
            val reader = p.inputStream.bufferedReader()
            while (lines.size < 300 && !cancelled()) {
                val raw = reader.readLine() ?: break
                if (raw == "--") continue
                val clean = raw.removePrefix("./").removePrefix(".\\")
                    .replace(Regex("""^(.+?)([:-])(\d+)([:-])""")) { m ->
                        m.groupValues[1].replace('\\', '/') + m.groupValues[2] + m.groupValues[3] + m.groupValues[4]
                    }
                lines += clean
            }
            if (lines.size >= 300 || cancelled()) p.destroyForcibly() else p.waitFor(10, TimeUnit.SECONDS)
            val code = runCatching { p.exitValue() }.getOrDefault(0)
            if (code == 2 && lines.isEmpty()) null else lines
        }.getOrNull()
        if (rgOut != null) return rgOut
    }

    val opts = if (ignoreCase) setOf(RegexOption.IGNORE_CASE) else emptySet()
    val pat = if (word) """\b(?:$pattern)\b""" else pattern
    val re = try { Regex(pat, opts) } catch (e: Exception) { Regex(Regex.escape(pattern), opts) }
    val out = mutableListOf<String>()
    val matchers = if (glob == null) emptyList() else runCatching {
        listOf(glob, glob.removePrefix("**/")).distinct().map { FileSystems.getDefault().getPathMatcher("glob:$it") }
    }.getOrElse { return emptyList() }
    val files = if (Files.isRegularFile(target)) listOf(target) else WorkspaceInfo.walkFiles(target, 150_000) { p ->
        val rel = p.relativeTo(root)
        rel.none { seg -> seg.name in EXCLUDED_DIRS } &&
            (matchers.isEmpty() || matchers.any { it.matches(rel) }) &&
            !Regex("""\.min\.|\.map$|lock""").containsMatchIn(p.fileName.toString())
    }
    for (p in files) {
        if (out.size >= 300 || cancelled()) break
        val bytes = try { if (Files.size(p) > 1_000_000) continue else Files.readAllBytes(p) } catch (e: Exception) { continue }
        if (bytes.take(4000).any { b -> b == 0.toByte() }) continue
        val rel = root.relativize(p).toString().replace('\\', '/')
        val fileLines = bytes.toString(Charsets.UTF_8).split(Regex("\r?\n"))
        var matched = 0
        val emitted = HashSet<Int>()
        for (i in fileLines.indices) {
            if (out.size >= 300 || matched >= 30) break
            if (re.containsMatchIn(fileLines[i])) {
                matched++
                if (filesOnly) { out += rel; break }
                val lo = (i - context).coerceAtLeast(0)
                val hi = (i + context).coerceAtMost(fileLines.lastIndex)
                for (k in lo..hi) {
                    if (out.size >= 300 || !emitted.add(k)) continue
                    val sep = if (k == i) ":" else "-"
                    val txt = if (fileLines[k].length > 300) fileLines[k].take(300) + "…" else fileLines[k]
                    out += "$rel$sep${k + 1}$sep$txt"
                }
            }
        }
    }
    return out
}

// ---- DELETE · MOVE · MKDIR (IDE 파일 API: Windows·macOS·Linux, 승인 필요, /undo 지원) -----------------------
private fun fileOp(call: ToolCall, host: ToolHost, emit: (String, String, String?) -> Unit): String {
    val (tag, label, title) = when (call) {
        is ToolCall.Delete -> Triple("DELETE", call.path, "Delete: ${call.path}")
        is ToolCall.Move -> Triple("MOVE", "${call.from} -> ${call.to}", "Move: ${call.from} -> ${call.to}")
        is ToolCall.Mkdir -> Triple("MKDIR", call.path, "Mkdir: ${call.path}")
        else -> return "지원하지 않는 작업"
    }
    return try {
        if (call is ToolCall.Mkdir) {
            FileOps.mkdirs(host.project, FileOps.resolveInRoot(host.root, call.path))
            emit(title, "done", null)
            return "[MKDIR ${call.path}] 완료"
        }
        val src = FileOps.resolveInRoot(host.root, if (call is ToolCall.Move) call.from else (call as ToolCall.Delete).path)
        if (src.normalize() == host.root.normalize()) error("프로젝트 폴더 자체는 삭제·이동할 수 없습니다")
        if (!Files.exists(src)) return "[$tag $label] 오류: 파일이 없습니다"
        val isDir = Files.isDirectory(src)
        if (!host.approve("files", title, if (isDir) "폴더 전체 (되돌리기 대신 휴지통/로컬 기록에서 복구)" else "파일 (/undo 로 복구 가능)")) {
            emit(title, "denied", null)
            return "[$tag $label] 사용자가 거부했습니다"
        }
        if (call is ToolCall.Delete) {
            if (!isDir) {
                val bytes = Files.readAllBytes(src)
                if (bytes.take(4000).any { it == 0.toByte() }) host.checkpoint.recordBinary(src, bytes)
                else host.checkpoint.record(src, bytes.toString(Charsets.UTF_8))
            }
            FileOps.delete(host.project, src)
            if (Files.exists(src)) error("삭제 후에도 파일이 남아 있습니다 (다른 프로그램이 사용 중이거나 권한 문제)")
            emit(title, "done", if (isDir) "폴더 삭제" else "파일 삭제 (/undo 로 복구)")
            host.verification?.changed(FileOps.cleanRel(host.root.toString(), call.path))
            "[DELETE $label] 완료"
        } else {
            val dst = FileOps.resolveInRoot(host.root, (call as ToolCall.Move).to)
            if (Files.exists(dst)) return "[MOVE $label] 오류: 대상이 이미 있습니다 (${call.to})"
            FileOps.move(host.project, src, dst)
            host.checkpoint.moves += src.toString() to dst.toString()
            host.verification?.changed(FileOps.cleanRel(host.root.toString(), call.from), FileOps.cleanRel(host.root.toString(), call.to))
            emit(title, "done", null)
            "[MOVE $label] 완료 (코드에서 옛 경로를 쓰는 곳이 있으면 GREP 으로 찾아 고치세요)"
        }
    } catch (e: Exception) {
        emit(title, "error", e.message)
        "[$tag $label] 오류: ${e.message}"
    }
}


