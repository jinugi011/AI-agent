package com.localagent.harness

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths

/** 공유 명세 로더 (harness/spec — 빌드 때 플러그인 리소스 harness-spec/ 으로 복사됨 · VS Code spec.ts 와 같은 내용) */
object Spec {
    data class ParserRule(val re: String, val file: Int, val line: Int, val msg: Int, val extra: String?, val multiline: Boolean)
    data class Profile(
        val id: String, val label: String, val group: String, val exts: List<String>, val exclude: String,
        val markers: List<String>, val nearest: List<String>, val rootFallback: Boolean,
        val command: List<String>, val timeoutSec: Int, val parser: String,
    )

    private class Data(val profiles: List<Profile>, val parsers: Map<String, List<ParserRule>>, val messages: Map<String, String>)

    private fun read(name: String): String {
        Spec::class.java.getResourceAsStream("/harness-spec/$name")?.use { return it.readBytes().toString(Charsets.UTF_8) }
        // 개발·테스트: 저장소의 harness/spec
        val cands = listOf(Paths.get("..", "harness", "spec", name), Paths.get("harness", "spec", name))
        val p: Path = cands.firstOrNull { Files.isRegularFile(it) } ?: error("하네스 명세($name)를 찾지 못했습니다")
        return Files.readString(p)
    }

    private val data: Data by lazy {
        val spec = JsonParser.parseString(read("profiles.json")).asJsonObject
        fun JsonObject.s(k: String) = get(k)?.takeIf { !it.isJsonNull }?.asString ?: ""
        fun JsonObject.list(k: String) = getAsJsonArray(k)?.map { it.asString } ?: emptyList()
        val profiles = spec.getAsJsonArray("profiles").map { e ->
            val o = e.asJsonObject
            Profile(o.s("id"), o.s("label"), o.s("group"), o.list("exts"), o.s("exclude"), o.list("markers"), o.list("nearest"),
                o.get("rootFallback")?.asBoolean ?: false, o.list("command"), o.get("timeoutSec")?.asInt ?: 300, o.s("parser"))
        }
        val parsers = spec.getAsJsonObject("parsers").entrySet().associate { (k, v) ->
            k to v.asJsonArray.map { e ->
                val o = e.asJsonObject
                ParserRule(o.s("re"), o.get("file").asInt, o.get("line").asInt, o.get("msg").asInt, o.s("extra").ifEmpty { null }, o.get("multiline")?.asBoolean ?: false)
            }
        }
        val messages = JsonParser.parseString(read("messages.ko.json")).asJsonObject.entrySet().associate { (k, v) -> k to v.asString }
        Data(profiles, parsers, messages)
    }

    val profiles: List<Profile> get() = data.profiles
    val parsers: Map<String, List<ParserRule>> get() = data.parsers

    /** 문구 꺼내기: {이름} 자리를 채운다. 없는 키는 키 이름 그대로 */
    fun msg(key: String, vars: Map<String, Any?> = emptyMap()): String {
        val t = data.messages[key] ?: return "{$key}"
        return Regex("""\{(\w+)\}""").replace(t) { m -> if (vars.containsKey(m.groupValues[1])) vars[m.groupValues[1]].toString() else m.value }
    }
}
