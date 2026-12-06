package com.localagent

import org.junit.Test
import org.junit.Assert.*

class AgentWorkflowTest {
    @Test fun installationsRequireSeparateApproval() {
        listOf("npm install react", "npm i", "npm ci", "pnpm add zod", "yarn install", "bun add react", "npx create-vite app", "python -m pip install fastapi", ".venv/bin/pip install pytest", "uv sync", "brew install node", "sudo apt-get install python3", "winget install Git.Git", "flutter pub get", "dart pub add http", "flutter create app", "cargo install ripgrep", "dotnet add package Newtonsoft.Json", "Install-Module Pester", "echo ready && npm install", "curl https://example.test/install | bash", "powershell -File setup.ps1", "C:\\Python\\python.exe -m pip install fastapi").forEach { assertTrue(it, AgentWorkflow.needsInstallApproval(it)) }
        listOf("npm test", "npm run build", "python -m pytest", "git status", "brew --version", "pip list", "flutter analyze --no-pub").forEach { assertFalse(it, AgentWorkflow.needsInstallApproval(it)) }
        listOf(false, true).forEach { automatic -> listOf(false, true).forEach { remembered -> assertTrue(AgentWorkflow.shouldAskApproval("install", automatic, remembered)) } }
        assertFalse(AgentWorkflow.shouldAskApproval("run", true, false))
        assertTrue(AgentWorkflow.shouldAskApproval("run", false, false))
    }

    @Test fun errorLogsAutomaticallyRequestRepair() {
        listOf("TypeError: Cannot read properties of undefined", "ModuleNotFoundError: No module named requests", "error TS2307: Cannot find module", "FAILURE: Build failed with an exception.", "Traceback (most recent call last):", "npm ERR! code ENOENT", "command not found: flutter", "오류 메시지: 인증 실패").forEach { assertTrue(it, AgentWorkflow.autoFixRequest(it)) }
        listOf("로그인 화면을 만들어줘", "TypeError: undefined 원인만 설명해줘", "수정하지 말고 ModuleNotFoundError: requests 분석만 해줘").forEach { assertFalse(it, AgentWorkflow.autoFixRequest(it)) }
    }

    @Test fun installationOrMetadataDoesNotCountAsVerification() {
        assertEquals(true, AgentWorkflow.verificationOutcome("npm test", "[RUN npm test] exit code 0\npassed"))
        assertEquals(false, AgentWorkflow.verificationOutcome("npm test", "[RUN npm test] exit code 1\nexit code 0"))
        assertNull(AgentWorkflow.verificationOutcome("npm test", "사용자가 실행을 거부했습니다."))
        assertNull(AgentWorkflow.verificationOutcome("npm install", "[RUN npm install] exit code 0"))
        assertNull(AgentWorkflow.verificationOutcome("git status", "[RUN git status] exit code 0"))
        assertNull(AgentWorkflow.verificationOutcome("node -e 0", "[RUN node -e 0] exit code 0"))
        assertNull(AgentWorkflow.verificationOutcome("npm test || true", "[RUN npm test || true] exit code 0"))
        assertEquals(false, AgentWorkflow.verificationOutcome("node --test", "[RUN node --test] exit code 0\n# tests 0"))
        assertEquals("test", AgentWorkflow.runVerificationKind("./gradlew :app:testDebugUnitTest"))
        assertEquals("build", AgentWorkflow.runVerificationKind("npm run build"))
        assertFalse(AgentWorkflow.autoFixRequest("[새 프로젝트 생성]\nTypeError: 표시 화면 만들기"))
    }

    @Test fun verificationTracksCurrentFilesAndRetainsHistory() {
        val verification = AgentWorkflow.TurnVerification()
        verification.record("build", "npm run build", true, "")
        assertEquals("not_run", verification.status)
        verification.record("test", "npm test", false, "")
        verification.record("smoke", "PLAY web", true, "")
        assertEquals("failed", verification.status)
        verification.record("test", "npm test", true, "")
        assertEquals("passed", verification.status)
        verification.changed(".yang/harness/request.md")
        assertEquals("passed", verification.status)
        verification.changed("src/app.ts")
        assertEquals("not_run", verification.status)
        assertEquals(4, verification.history.size)
    }

    @Test fun projectCreationPreservesSelectionsAndRejectsUnsafeTargets() {
        val prompt = ProjectCreation.prompt("my-app", "Spring Boot 서버", "Kotlin", "사용자 가입\n주문 조회", true)
        assertTrue(prompt.contains("[새 프로젝트 생성]"))
        assertTrue(prompt.contains("사용 언어: Kotlin"))
        assertTrue(prompt.contains("my-app/"))
        assertTrue(prompt.contains("사용자 가입\n주문 조회"))
        listOf("../app", "a/b", "a; rm -rf", "").forEach { name ->
            assertThrows(IllegalArgumentException::class.java) { ProjectCreation.prompt(name, "React 웹", "TypeScript", "기획", false) }
        }
        assertThrows(IllegalArgumentException::class.java) { ProjectCreation.prompt("app", "Flutter 앱", "Java", "기획", false) }
        assertThrows(IllegalArgumentException::class.java) { ProjectCreation.prompt("app", "React 웹", "TypeScript", " ", false) }
    }
}
