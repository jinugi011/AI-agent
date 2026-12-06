package com.localagent

/** 막힘 대응 (순수 로직 · VS Code recovery.ts 와 같은 규칙): 같은 실패 2번째 → 원인·대안 · 3번째 → WEB · 4번째 → 보고하고 멈춤. */
class RecoveryLedger {
    data class Attempt(val label: String, val sig: String, val error: String, val step: Int, val ok: Boolean)

    val attempts = mutableListOf<Attempt>()

    fun observe(kind: String, target: String, result: String, step: Int): String {
        val label = attemptLabel(kind, target)
        val err = failureLine(kind, result)
        if (err == null) {
            if (attempts.any { it.label == label }) attempts.add(Attempt(label, "", "", step, true))
            return ""
        }
        val sig = errorSignature(err)
        attempts.add(Attempt(label, sig, err, step, false))
        val n = maxOf(attempts.count { !it.ok && it.sig == sig }, trailingFails(label))
        return if (n < 2) "" else prompt(label, err, n)
    }

    private fun trailingFails(label: String): Int {
        var n = 0
        for (a in attempts.asReversed()) {
            if (a.label != label) continue
            if (a.ok) break
            n++
        }
        return n
    }

    fun prompt(label: String, error: String, n: Int): String {
        val sig = errorSignature(error)
        val tried = attempts.filter { !it.ok && (it.label == label || it.sig == sig) }.map { "- 단계 ${it.step}: ${it.label} → ${it.error.take(140)}" }.takeLast(6)
        val hints = strategyHints(label, error).joinToString("\n") { "  · $it" }
        if (n >= 4) return "[막힘 — 같은 실패 ${n}번째: 멈추고 보고] $label\n지금까지 시도:\n${tried.joinToString("\n")}\n" +
            "같은 방법을 다시 시도하지 마세요. 사용자에게 1) 무엇을 시도했는지 2) 남은 원인(추정 근거 포함) 3) 사용자가 해야 할 일(설치·권한·결정)을 짧게 정리해 보고하고 끝내세요."
        val step3 = if (n >= 3) "3. 이번에는 반드시 오류 문구의 핵심을 WEB 으로 검색하거나(FETCH 로 공식 문서), 관련 설정 파일(pubspec.yaml·build.gradle·Podfile 등)을 READ 해서 근거를 찾은 뒤 진행\n"
            else "3. 아래 후보 중 위 목록에 없는 방법 하나를 골라 실행\n"
        return "[막힘 대응 — 같은 실패 ${n}번째] $label\n오류: $error\n지금까지 시도:\n${tried.joinToString("\n")}\n" +
            "같은 명령·같은 수정을 그대로 반복하지 마세요. 다음 순서로:\n" +
            "1. 원인 파악: 오류 출력 전체에서 첫 번째 오류를 찾아 근본 원인을 한 줄로 쓰기 (추측이면 READ/GREP 로 확인)\n" +
            "2. 해결 방법 후보 2~3개를 한 줄씩 쓰기\n" + step3 +
            "4. 수정한 뒤 처음 실패한 확인(빌드·테스트·명령)을 다시 실행해 해결됐는지 확인\n" +
            "시도해 볼 만한 방법:\n$hints"
    }

    fun unresolved(): List<Attempt> {
        val last = LinkedHashMap<String, Attempt>()
        for (a in attempts) last[a.label] = a
        return last.values.filter { !it.ok }
    }

    companion object {
        /**
         * 한 응답 안의 반복 감지 (같은 문장·같은 몇 줄을 계속 되풀이하는 퇴화 루프). VS Code findRepetition 과 같은 규칙.
         * 끝부분에서 문장 1~6개 묶음이 연달아 times 번 이상 반복되면 첫 묶음이 끝나는 위치, 아니면 -1. 열린 FILE/EDIT 안은 검사하지 않는다.
         */
        fun findRepetition(text: String, minChars: Int = 30, times: Int = 3): Int {
            val o = maxOf(text.lastIndexOf("<<<FILE"), text.lastIndexOf("<<<EDIT"))
            if (o >= 0 && !Regex("""(?m)^(FILE|EDIT)>>>""").containsMatchIn(text.substring(o))) return -1
            val units = mutableListOf<Pair<String, Int>>()
            var start = 0
            for (i in text.indices) {
                val ch = text[i]
                val boundary = ch == '\n' || (ch in ".!?。" && i + 1 < text.length && text[i + 1].isWhitespace())
                if (!boundary) continue
                val u = text.substring(start, i + 1).replace(Regex("""\s+"""), " ").trim()
                if (u.isNotEmpty()) units.add(u to i + 1)
                start = i + 1
            }
            for (k in 1..6) {
                if (units.size < k * times) break
                val block = units.takeLast(k).map { it.first }
                if (block.joinToString(" ").length < minChars) continue
                var r = 1
                while ((r + 1) * k <= units.size && units.subList(units.size - (r + 1) * k, units.size - r * k).map { it.first } == block) r++
                if (r >= times) return units[units.size - r * k + k - 1].second
            }
            return -1
        }

        fun failureLine(kind: String, result: String): String? {
            val head = result.split('\n').take(3).joinToString("\n")
            val failed = when (kind) {
                "run" -> Regex("""exit code (?!0\b)-?\d+|시간 제한 .*초과|— 종료됨\]""").containsMatchIn(head)
                "test" -> Regex("""✗ 실패|찾지 못했습니다|15분 안에""").containsMatchIn(head)
                "edit" -> Regex("""실패 \(파일은 그대로\)|실패:""").containsMatchIn(head)
                "write" -> "실패:" in head
                "check" -> Regex("""오류 [1-9]\d*개""").containsMatchIn(head)
                "play" -> Regex("""오류 [1-9]|앱이 시작되지 않았습니다|실행할 기기가 없습니다""").containsMatchIn(result)
                "build" -> Regex("""컴파일 오류 [1-9]""").containsMatchIn(head)
                "deps" -> Regex("""exit code (?!0\b)-?\d+""").containsMatchIn(head)
                else -> false
            }
            if (!failed) return null
            val lines = result.split('\n').map { it.trim() }.filter { it.isNotEmpty() }
            val pick = lines.firstOrNull {
                Regex("""(?i)error|오류|failed|failure|exception|not found|cannot|can't|unable|denied|실패|없습니다|일치하지|Expected|Because|FAILED""").containsMatchIn(it) &&
                    !Regex("""^\[(RUN|TEST|EDIT|FILE|CHECK|PLAY)\b""").containsMatchIn(it)
            } ?: lines.getOrNull(1) ?: lines.firstOrNull() ?: ""
            return pick.take(240)
        }

        fun errorSignature(error: String): String = error.lowercase()
            .replace(Regex("""(['"`])[^'"`]{1,80}\1"""), "Q")
            .replace(Regex("""[\w.-]*[\\/][\w./\\-]+"""), "P")
            .replace(Regex("""0x[0-9a-f]+|\d+(\.\d+)?"""), "N")
            .replace(Regex("""\s+"""), " ").trim().take(120)

        fun attemptLabel(kind: String, target: String) = "${kind.uppercase()} ${target.replace(Regex("""\s+"""), " ").trim().take(80)}".trim()

        fun strategyHints(label: String, error: String): List<String> {
            val e = "$label\n$error".lowercase()
            val out = mutableListOf<String>()
            if (Regex("""version solving|depends on|incompatible|requires sdk|eresolve|could not resolve dependencies""").containsMatchIn(e))
                out.add("버전 제약을 풀기: 버전 없이 `flutter pub add 이름`/`npm install 이름` · 충돌 패키지의 호환 버전을 WEB 으로 확인 · `flutter pub outdated`")
            if (Regex("""build|compile|gradle|xcode|analyze|빌드|컴파일""").containsMatchIn(e)) out.add("오류가 난 첫 파일:줄을 READ 해 실제 원인 확인 (마지막 줄이 아니라 첫 오류가 원인인 경우가 많다)")
            if (Regex("""build|gradle|xcode|pod|빌드""").containsMatchIn(e)) out.add("캐시·생성물 정리 후 다시: `flutter clean && flutter pub get` · `cd ios && pod install --repo-update` · `./gradlew clean`")
            if (Regex("""\.g\.dart|part of|build_runner|generated|undefined name '_\$""").containsMatchIn(e)) out.add("생성 코드 다시 만들기: `dart run build_runner build --delete-conflicting-outputs`")
            if (Regex("""test|expected|actual|테스트""").containsMatchIn(e)) out.add("실패한 테스트 하나만 실행해 범위를 좁히기 (TEST 파일경로) · 기대값과 실제값의 차이가 어디서 생기는지 코드 흐름을 READ")
            if (Regex("""일치하지|원문|search|edit""").containsMatchIn(e)) out.add("그 구간을 READ 파일:시작-끝 으로 다시 읽고, 보이는 원문 그대로 짧은 SEARCH 로 EDIT")
            if (Regex("""not found|not recognized|no such file|찾지 못""").containsMatchIn(e)) out.add("[개발 환경]에서 도구 설치 여부·이름 확인 (python↔python3, gradle↔./gradlew 등) · 경로는 FIND 로 확인")
            if (Regex("""timeout|시간 제한|timed out|종료됨""").containsMatchIn(e)) out.add("범위를 줄여 실행 (파일 하나·테스트 하나) · 서버처럼 끝나지 않는 명령인지 확인")
            if (Regex("""permission|eacces|denied|권한""").containsMatchIn(e)) out.add("프로젝트 안에서 하는 방법으로 바꾸기 · 관리자 권한이 꼭 필요하면 사용자에게 직접 실행을 부탁")
            if (Regex("""network|host lookup|enotfound|etimedout|socket""").containsMatchIn(e)) out.add("네트워크 문제는 코드로 우회하지 말고 사용자에게 연결 상태 확인을 요청")
            out.add("오류 문구 핵심 부분을 WEB 으로 검색해 같은 문제의 해결법 확인")
            return out.distinct().take(4)
        }
    }
}
