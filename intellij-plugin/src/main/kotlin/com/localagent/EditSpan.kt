package com.localagent

import java.io.File
import java.nio.file.Path
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter

/** EDIT 직후 보여 줄 수정 후 내용 (VS Code editspan.ts 와 같은 규칙) */
object EditSpan {
    /** EDIT 결과로 보여 줄 줄 범위 (0부터, 양끝 포함 · 겹치면 합침 · 최대 maxLines 줄). after 는 \n 줄바꿈. */
    private fun regionRanges(after: String, replaces: List<String>, context: Int, maxLines: Int): List<IntArray> {
        val lines = after.split("\n")
        val ranges = mutableListOf<IntArray>()
        for (rep in replaces) {
            val r = rep.replace("\r\n", "\n").removeSuffix("\n")
            if (r.isBlank()) continue
            val idx = after.indexOf(r)
            if (idx < 0) continue
            val start = after.substring(0, idx).count { it == '\n' }
            val end = start + r.count { it == '\n' }
            ranges.add(intArrayOf(maxOf(0, start - context), minOf(lines.size - 1, end + context)))
        }
        ranges.sortBy { it[0] }
        val merged = mutableListOf<IntArray>()
        for (r in ranges) {
            val last = merged.lastOrNull()
            if (last != null && r[0] <= last[1] + 1) last[1] = maxOf(last[1], r[1]) else merged.add(r.copyOf())
        }
        val out = mutableListOf<IntArray>()
        var used = 0
        for (r in merged) {
            if (used >= maxLines) break
            val e = minOf(r[1], r[0] + (maxLines - used) - 1)
            out.add(intArrayOf(r[0], e))
            used += e - r[0] + 1
        }
        return out
    }

    fun editedRegions(after: String, replaces: List<String>, context: Int = 2, maxLines: Int = 80): String {
        val text = after.replace("\r\n", "\n")
        val lines = text.split("\n")
        val ranges = regionRanges(text, replaces, context, maxLines)
        if (ranges.isEmpty()) return ""
        val out = mutableListOf<String>()
        for (r in ranges) {
            if (out.isNotEmpty()) out.add("  ⋮")
            for (i in r[0]..r[1]) out.add("${(i + 1).toString().padStart(5)}| ${lines[i]}")
        }
        if (ranges.sumOf { it[1] - it[0] + 1 } >= maxLines) out.add("  …(생략)")
        return "\n[수정 후 실제 내용 — 이어서 고칠 때 이 원문으로 SEARCH]\n${out.joinToString("\n")}"
    }

    /** editedRegions 가 보여 준 구간의 글자 위치 (\n 기준) — 수정 직후 그 구간은 READ 한 것으로 쳐서 바로 이어서 EDIT 할 수 있게 한다. */
    fun editedSpans(after: String, replaces: List<String>, context: Int = 2, maxLines: Int = 80): List<Protocol.ReadSpan> {
        val text = after.replace("\r\n", "\n")
        val lines = text.split("\n")
        val offs = IntArray(lines.size)
        for (i in 1 until lines.size) offs[i] = offs[i - 1] + lines[i - 1].length + 1
        return regionRanges(text, replaces, context, maxLines).map { Protocol.ReadSpan(offs[it[0]], offs[it[1]] + lines[it[1]].length) }
    }
}

/** 되돌릴 수 없는 명령 전 자동 백업 (VS Code tools.ts backupWorktree) */
object Backup {
    private val BACKUP_SKIP = Regex("""(^|/)(node_modules|\.git|dist|build|target|out|bin|obj|\.gradle|\.next|\.nuxt|\.venv|venv|__pycache__|\.dart_tool|Pods|coverage)/""")
    private const val BACKUP_MAX_BYTES = 500L * 1024 * 1024

    fun backupRoot(): String = File(System.getProperty("user.home"), ".yang-coding/backups").path

    /** git 명령을 실행해 출력 (실패 시 null) */
    private fun git(root: Path, vararg args: String): String? = runCatching {
        val p = ProcessBuilder(listOf("git") + args).directory(root.toFile()).redirectError(ProcessBuilder.Redirect.DISCARD).start()
        val out = p.inputStream.bufferedReader().readText()
        if (p.waitFor() == 0) out else null
    }.getOrNull()

    fun backupWorktree(root: Path, repoName: String, command: String): String {
        val list = git(root, "ls-files", "-m", "-o", "--exclude-standard") ?: return "git 저장소가 아니라 자동 백업을 하지 못했습니다."
        val rels = list.lines().map { it.trim() }.filter { it.isNotEmpty() }.toMutableList()
        if (AgentWorkflow.cleansIgnored(command)) git(root, "ls-files", "-o", "-i", "--exclude-standard")?.lines()?.map { it.trim() }?.filter { it.isNotEmpty() }?.let { rels.addAll(it) }
        val stamp = LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH-mm-ss"))
        val dir = File(backupRoot(), "${repoName.ifBlank { root.fileName.toString() }.replace(Regex("[^\\w.-]"), "_")}/$stamp")
        var files = 0
        var bytes = 0L
        var skipped = 0
        for (rel in rels.distinct().filterNot { BACKUP_SKIP.containsMatchIn(it) }) {
            val src = root.resolve(rel).toFile()
            if (!src.isFile) continue
            if (bytes + src.length() > BACKUP_MAX_BYTES) { skipped++; continue }
            runCatching {
                val dst = File(dir, rel)
                dst.parentFile.mkdirs()
                src.copyTo(dst, overwrite = true)
                files++
                bytes += src.length()
            }
        }
        dir.mkdirs()
        git(root, "diff", "HEAD")?.takeIf { it.isNotBlank() }?.let { File(dir, "changes.patch").writeText(it) }
        File(dir, "COMMAND.txt").writeText("${LocalDateTime.now()}\n작업 폴더: $root\n명령: $command\n")
        return if (files > 0) "커밋하지 않은 파일 ${files}개(${"%.1f".format(bytes / 1024.0 / 1024.0)}MB)를 ${dir.path} 에 백업했습니다${if (skipped > 0) " (500MB 초과로 ${skipped}개 제외)" else ""}. 복구: 그 폴더의 파일을 작업 폴더로 복사."
        else "커밋하지 않은 파일이 없어 백업할 것이 없었습니다 (기록: ${dir.path})."
    }
}
