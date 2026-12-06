package com.localagent

import com.google.gson.JsonParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DevKitTest {
    private val failJson = listOf(
        """{"suite":{"id":0,"platform":"vm","path":"/p/test/dtest_test.dart"},"type":"suite","time":0}""",
        """{"test":{"id":1,"name":"loading /p/test/dtest_test.dart","suiteID":0,"groupIDs":[],"metadata":{"skip":false,"skipReason":null},"line":null,"column":null,"url":null},"type":"testStart","time":0}""",
        """{"testID":1,"result":"success","skipped":false,"hidden":true,"type":"testDone","time":530}""",
        """{"test":{"id":3,"name":"adds","suiteID":0,"groupIDs":[2],"metadata":{"skip":false,"skipReason":null},"line":4,"column":3,"url":"file:///p/test/dtest_test.dart"},"type":"testStart","time":537}""",
        """{"testID":3,"result":"success","skipped":false,"hidden":false,"type":"testDone","time":539}""",
        """{"test":{"id":4,"name":"fails on purpose","suiteID":0,"groupIDs":[2],"metadata":{"skip":false,"skipReason":null},"line":174,"column":5,"url":"package:flutter_test/src/widget_tester.dart","root_line":7,"root_column":3,"root_url":"file:///p/test/dtest_test.dart"},"type":"testStart","time":540}""",
        """{"testID":4,"error":"Expected: <7>\n  Actual: <6>\nmath\n","stackTrace":"package:matcher           expect\ntest/dtest_test.dart 8:5  main.<fn>\n","isFailure":true,"type":"error","time":548}""",
        """{"testID":4,"result":"failure","skipped":false,"hidden":false,"type":"testDone","time":549}""",
        """{"success":false,"type":"done","time":553}""",
    ).joinToString("\n")

    @Test
    fun dartJsonFailures() {
        val s = DevKit.parseDartJson("Resolving…\n$failJson", "/p")
        assertEquals(1, s.passed)
        assertFalse(s.ok)
        assertEquals(listOf("fails on purpose", "test/dtest_test.dart", "7"), listOf(s.failed[0].name, s.failed[0].file, s.failed[0].line.toString()))
        assertTrue(s.failed[0].message.contains("Expected: <7>"))
        assertTrue(DevKit.formatTestSummary("flutter test", s, "").contains("test/dtest_test.dart:7"))
    }

    @Test
    fun otherRunners() {
        val py = DevKit.parseTestText("pytest", "tests/test_a.py:12: AssertionError\nFAILED tests/test_a.py::test_sum - assert 3 == 4\n1 failed, 5 passed in 0.2s", 1)
        assertEquals(listOf(5, 12), listOf(py.passed, py.failed[0].line))
        val jest = DevKit.parseTestText("jest", "FAIL src/a.test.ts\n  ● sum › adds\n\n    expect(received).toBe(expected)\n      at Object.<anonymous> (src/a.test.ts:5:13)\nTests:       1 failed, 3 passed, 4 total", 1)
        assertEquals(listOf("3", "sum › adds", "src/a.test.ts", "5"), listOf(jest.passed.toString(), jest.failed[0].name, jest.failed[0].file, jest.failed[0].line.toString()))
    }

    @Test
    fun plansAndRelated() {
        val files = setOf("pubspec.yaml", "test/widget_test.dart", "lib/data/db/app_database.dart", "test/data/db/app_database_test.dart")
        val ex = { r: String -> r in files || files.any { it.startsWith("$r/") } }
        val rd = { r: String -> if (r == "pubspec.yaml") "dependencies:\n  flutter:\n    sdk: flutter\n" else null }
        val plans = DevKit.testPlans(listOf("test/widget_test.dart"), ex, rd)
        assertEquals("flutter", plans[0].kind)
        assertEquals(listOf("test", "--reporter", "json", "test/widget_test.dart"), plans[0].args)
        assertEquals(listOf("test/data/db/app_database_test.dart"), DevKit.relatedTests(listOf("lib/data/db/app_database.dart", "README.md"), ex))
        assertFalse(DevKit.safeRelPath("../x")); assertFalse(DevKit.safeRelPath("a;rm")); assertTrue(DevKit.safeRelPath("test/a_test.dart"))
    }

    @Test
    fun depsAndCommands() {
        val texts = mapOf(
            "pubspec.yaml" to "dependencies:\n  flutter:\n    sdk: flutter\ndev_dependencies:\n  build_runner: ^2.4.14\n",
            "lib/data/db/app_database.dart" to "part 'app_database.g.dart';\n@DriftDatabase(tables: [Kids])\nclass AppDatabase {}\n",
            "lib/screens/home.dart" to "class Home {}",
        )
        val acts = DevKit.depsFollowUp(listOf("pubspec.yaml", "lib/data/db/app_database.dart", "lib/screens/home.dart"), { it in texts }, { texts[it] })
        assertEquals(listOf("pub-get", "codegen"), acts.map { it.kind })
        for (c in listOf("flutter pub get", "npm ci", "cd ios && pod install")) assertTrue(c, DevKit.projectLocalInstall(c))
        for (c in listOf("brew install cocoapods", "npm install -g typescript", "flutter pub get; rm -rf x")) assertFalse(c, DevKit.projectLocalInstall(c))
        assertEquals(900_000L, DevKit.commandTimeoutMs("flutter build apk"))
        assertTrue(DevKit.updatesTestBaseline("flutter test --update-goldens").isNotEmpty())
        assertTrue(DevKit.installFailureHint("zsh: command not found: pod").contains("CocoaPods"))
        assertTrue(DevKit.installFailureHint("version solving failed").contains("버전 충돌"))
    }

    @Test
    fun envAndDevices() {
        val env = DevKit.formatEnv("darwin", "aarch64", listOf(
            DevKit.EnvResult("flutter", true, """{"frameworkVersion":"3.38.1","channel":"stable","dartSdkVersion":"3.10.0"}"""),
            DevKit.EnvResult("emulators", true, "apple_ios_simulator • iOS Simulator • Apple • ios\nPixel_8 • Pixel 8 • Google • android\n"),
            DevKit.EnvResult("CocoaPods", false, "")))
        assertTrue(env, env.contains("Flutter 3.38.1") && env.contains("apple_ios_simulator") && env.contains("CocoaPods"))
        assertEquals("apple_ios_simulator", DevKit.pickEmulator("apple_ios_simulator • iOS Simulator • Apple • ios\nPixel_8 • Pixel 8 • Google • android", "darwin"))
        val list = JsonParser.parseString("""[{"id":"chrome","targetPlatform":"web-javascript"},{"id":"ABC","targetPlatform":"ios","emulator":true}]""").asJsonArray.map { it.asJsonObject }
        assertEquals("ABC", DevKit.pickFlutterDevice(list))
    }

    @Test
    fun progressLine() {
        val t0 = 1_000_000L
        val p = Progress(3, 30, 81_000, t0)
        p.applyStatus(JsonParser.parseString("""{"phase":"prompt","done":0,"total":20000,"cached":8000}""").asJsonObject, t0 + 1000)
        p.applyStatus(JsonParser.parseString("""{"phase":"prompt","done":5000,"total":20000}""").asJsonObject, t0 + 11_000)
        val t = p.text(t0 + 11_000)
        assertTrue(t, t.contains("(25%)") && t.contains("남은 예상 0:30"))
        p.applyStatus(JsonParser.parseString("""{"phase":"think","tokens":300,"budget":1500,"tail":"app_database 확인"}""").asJsonObject, t0 + 20_000)
        assertTrue(p.text(t0 + 40_000).contains("생각 중 300/1,500 토큰"))
        for (tok in listOf("설명\n", "<<<FILE lib/a.dart\n", "class A {}\n", "void f() {}\n")) p.applyToken(tok, t0 + 50_000)
        assertTrue(p.text(t0 + 52_000), p.text(t0 + 52_000).contains("FILE lib/a.dart 작성 중 (2줄)"))
    }

    @Test
    fun recoveryLadder() {
        val l = RecoveryLedger()
        fun fail(n: Int) = "[RUN flutter build ios] exit code 1\nError (Xcode): Undefined symbol: _sqlite3_open at line $n\n"
        assertEquals("", l.observe("run", "flutter build ios", fail(10), 1))
        assertTrue(l.observe("run", "flutter build ios", fail(22), 2).contains("원인 파악"))
        assertTrue(l.observe("run", "flutter build ios", fail(30), 3).contains("WEB 으로 검색"))
        assertTrue(l.observe("run", "flutter build ios", fail(40), 4).contains("멈추고 보고"))
        assertEquals(1, l.unresolved().size)
        l.observe("run", "flutter build ios", "[RUN flutter build ios] exit code 0\nBuilt", 5)
        assertEquals(0, l.unresolved().size)
    }

    @Test
    fun compressStaleReads() {
        val big = "x\n".repeat(400)
        val h = mutableListOf(
            ChatMessage("user", "## 사용자 요청\nDB 고쳐줘"),
            ChatMessage("assistant", "<<<READ lib/db.dart>>>"),
            ChatMessage("user", "[도구 결과]\n[READ lib/db.dart] 1-400 / 400줄\n$big\n\n[LIST lib] 3개\na.dart"),
            ChatMessage("assistant", "<<<EDIT lib/db.dart\n<<<<<<< SEARCH\nx\n=======\ny\n>>>>>>> REPLACE\nEDIT>>>"),
            ChatMessage("user", "[도구 결과]\n[Edit lib/db.dart] 완료 (+1 −1)"),
            ChatMessage("assistant", "<<<RUN flutter test>>>"),
            ChatMessage("user", "[도구 결과]\n[RUN flutter test] exit code 0"),
        )
        assertTrue(Compress.dropStaleReads(h) > 500)
        assertTrue(h[2].content.contains("예전에 읽은 내용") && h[2].content.contains("[LIST lib] 3개"))
        val nh = Compress.rebuildWithSummary(h, "## 목표\nDB 고치기", h[0])
        assertTrue(nh[0].content.startsWith("[이전 작업 요약") && nh[0].content.contains("DB 고쳐줘"))
        assertEquals(listOf("assistant", "user"), nh.drop(1).map { it.role })
    }

    @Test
    fun repetitionCut() {
        val unit = "(작업 계획)\nI need to check the actual provider types. Let me read the providers file.\n"
        val t = "파일을 확인합니다.\n" + unit.repeat(4)
        val cut = RecoveryLedger.findRepetition(t)
        assertEquals("파일을 확인합니다.\n" + unit.trimEnd(), t.substring(0, cut))
        assertEquals(-1, RecoveryLedger.findRepetition("짧음.\n".repeat(4)))
        assertEquals(-1, RecoveryLedger.findRepetition("<<<FILE a.txt\n" + "same long line of code goes here ok\n".repeat(5)))
    }
}
