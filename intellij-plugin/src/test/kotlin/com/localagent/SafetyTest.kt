package com.localagent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import com.localagent.harness.Links

class SafetyTest {
    @Test
    fun destructiveCommands() {
        for (c in listOf("git clean -fd", "git clean -fdx", "cd a && git clean -f", "git reset --hard", "git checkout -- src/a.ts", "git checkout .",
            "git stash drop", "git push --force", "git push -f origin main", "git branch -D feat", "git rebase -i HEAD~3", "rm -rf src", "rm -r build",
            "rmdir /s /q src", "Remove-Item -Recurse -Force src", "find . -name x -delete", "git -C sub clean -fd", "git switch --discard-changes main",
            "git restore .", "git restore src/a.ts", "git restore --source=HEAD~1 a.ts", "git restore --staged --worktree a.ts", "git restore -SW a.ts", "git -C sub restore .", "npm test && git restore .", "git restore --staged a.ts && git restore a.ts"))
            assertTrue(c, AgentWorkflow.destructiveCommand(c).isNotEmpty())
        for (c in listOf("git status", "git commit -m \"clean code\"", "git checkout -b feat", "git checkout main", "git restore --staged a.ts", "git push",
            "git stash", "npm run clean", "mvn clean install", "./gradlew clean build", "rm a.txt", "git log --grep=clean",
            "git restore -S a.ts", "git restore --staged .", "git commit -m \"fix restore bug\"", "git checkout -b restore", "npm run restore", "dotnet restore"))
            assertEquals(c, "", AgentWorkflow.destructiveCommand(c))
        assertTrue(AgentWorkflow.cleansIgnored("git clean -fdx"))
        assertFalse(AgentWorkflow.cleansIgnored("git clean -fd"))
        assertTrue(AgentWorkflow.shouldAskApproval("danger", true, true))
        assertFalse(AgentWorkflow.rememberable("danger"))
    }

    @Test
    fun importsAndBrief() {
        val ts = "import React from 'react';\nimport { getUser, type User as U } from '../api/user';\nimport Card from '@/components/Card';\nimport './a.css';"
        val refs = Links.importRefs(ts, "frontend/src/views/ptw/List.tsx")
        assertEquals(listOf("frontend/src/views/api/user", "frontend/src/components/Card"), refs.map { it.target })
        assertEquals(listOf("getUser", "User"), refs[0].names)
        val java = "package com.ehs.ptw.service;\nimport java.util.List;\nimport com.ehs.ptw.dto.PermitDto;\nimport static com.ehs.common.Util.fmt;"
        assertEquals(listOf("com/ehs/ptw/dto/PermitDto", "com/ehs/common/Util"), Links.importRefs(java, "src/main/java/com/ehs/ptw/service/PermitService.java").map { it.target })
        assertTrue(Links.usersPattern("src/main/java/com/ehs/ptw/dto/PermitDto.java").containsMatchIn("import com.ehs.ptw.dto.PermitDto;"))
        assertTrue(Links.usersPattern("frontend/src/api/user.ts").containsMatchIn("import { getUser } from '../../api/user'"))
        assertFalse(Links.usersPattern("frontend/src/api/user.ts").containsMatchIn("import { getUser } from '../../api/userList'"))
        val r = EditSpan.editedRegions(listOf("a", "b", "c", "NEW1", "NEW2", "d", "e", "f").joinToString("\n"), listOf("NEW1\nNEW2"))
        assertTrue(r, r.contains("    4| NEW1") && r.contains("    2| b") && r.contains("    7| e") && !r.contains("    8| f"))
    }

    @Test
    fun collectOnRealFiles() {
        val root = java.nio.file.Files.createTempDirectory("rel")
        fun w(rel: String, t: String) { val p = root.resolve(rel); java.nio.file.Files.createDirectories(p.parent); java.nio.file.Files.writeString(p, t) }
        w("src/api/user.ts", "export interface User { id: string }\nexport function getUser(id: string): Promise<User> { return fetch(id) as any }\nexport function other() {}\n")
        w("src/views/List.tsx", "import { getUser } from '../api/user';\nexport function List() { return getUser('1') }\n")
        w("src/views/Page.tsx", "import { List } from './List';\n")
        w("src/views/List.test.tsx", "test('x', () => {})\n")
        val files = Links.linkedFiles(root, "src/views/List.tsx", java.nio.file.Files.readString(root.resolve("src/views/List.tsx"))) { false }
        assertEquals(setOf("src/api/user.ts", "src/views/Page.tsx", "src/views/List.test.tsx"), files.toSet())
    }

    @Test
    fun editedSpansAllowFollowUpEdit() {
        val after = (1..30).joinToString("\n") { "line$it" }.replace("line10", "NEW10")
        val spans = EditSpan.editedSpans(after, listOf("NEW10"))
        assertEquals("line8\nline9\nNEW10\nline11\nline12", after.substring(spans[0].start, spans[0].end))
        assertEquals(1, Protocol.applyVerifiedEdit(after, listOf(SearchReplace("line11", "X11")), spans, null).applied)
        assertEquals(0, Protocol.applyVerifiedEdit(after, listOf(SearchReplace("line25", "X25")), spans, null).applied)
        val crlf = after.replace("\n", "\r\n")
        assertEquals(1, Protocol.applyVerifiedEdit(crlf, listOf(SearchReplace("line9", "X9")), EditSpan.editedSpans(crlf, listOf("NEW10")), null).applied)
    }
}
