package com.localagent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import com.localagent.harness.Impact

class NativeCallTest {
    @Test
    fun `Qwen 네이티브 tool_call 형식도 도구 호출로 해석`() {
        val text = "헤더를 확인하겠습니다.\n<tool_call>\n<function=read_file>\n<parameter=path>\nsrc/Header.tsx\n</parameter>\n</function>\n</tool_call>\n" +
            "<tool_call>\n<function=str_replace>\n<parameter=path>\nsrc/Header.tsx\n</parameter>\n<parameter=old_str>\n  <ThemeToggle />\n</parameter>\n<parameter=new_str>\n</parameter>\n</function>\n</tool_call>\n" +
            "<tool_call>\n<function=bash>\n<parameter=command>\nnpm test\n</parameter>\n</function>\n</tool_call>"
        val calls = Protocol.parseToolCalls(text)
        assertEquals(3, calls.size)
        assertEquals("src/Header.tsx", (calls[0] as ToolCall.Read).path)
        assertEquals("src/Header.tsx", (calls[1] as ToolCall.Edit).path)
        assertEquals("npm test", (calls[2] as ToolCall.Run).command)
        assertEquals("헤더를 확인하겠습니다.", Protocol.stripToolBlocks(text))
    }

    @Test
    fun `반복 응답 감지`() {
        val a = "EDIT 합니다\n<<<EDIT a.ts\n<<<<<<< SEARCH\nconst x = 1;\n=======\nconst x = 2;\n>>>>>>> REPLACE\nEDIT>>>"
        assertTrue(AgentWorkflow.similar(a, "$a\n"))
        assertFalse(AgentWorkflow.similar(a, a.replace("const x = 2;", "const x = 3;")))
        assertFalse(AgentWorkflow.similar("<<<READ a.ts>>>", "<<<READ b.ts>>>"))
    }
}

class RemovedToolParseTest {
    @Test
    fun `삭제된 도구(WEB·FETCH·DOWNLOAD·MCP·IMAGE·CONNECT)는 도구 호출로 해석하지 않는다`() {
        val text = "<<<WEB flutter riverpod 사용법>>>\n<<<FETCH https://docs.flutter.dev/x>>>\n" +
            "<<<DOWNLOAD https://upload.wikimedia.org/a.png -> assets/cat.png>>>\n" +
            "<<<MCP context7/query-docs\n{\"query\": \"provider\"}\nMCP>>>\n<<<CONNECT ../other>>>\n" +
            "<<<IMAGE assets/slime.png\nprompt: slime\nIMAGE>>>\n<<<READ lib/main.dart>>>"
        assertEquals(listOf("read"), Protocol.parseToolCalls(text).map { it.kind })
        val docs = Protocol.toolDocs()
        listOf("<<<IMAGE", "<<<CONNECT", "<<<MCP", "<<<WEB", "<<<FETCH", "<<<DOWNLOAD").forEach { assertFalse(it, docs.contains(it)) }
        assertTrue(docs.contains("<<<PLAY") && !Protocol.toolDocs(includePlay = false).contains("<<<PLAY"))
    }
}

class AnnounceTest {
    @Test
    fun `말만 하고 도구 없이 끝낸 응답 감지`() {
        assertTrue(AgentWorkflow.announcesAction("FILE 도구를 사용하여 player.gd 파일에 코드를 작성하겠습니다."))
        assertTrue(AgentWorkflow.announcesAction("파일이 생성되었습니다. 이제 파일에 내용을 작성하겠습니다."))
        assertFalse(AgentWorkflow.announcesAction("수정 완료했습니다. 헤더 버튼을 제거했습니다."))
        assertFalse(AgentWorkflow.announcesAction("어떤 방식으로 구현할까요?"))
    }
}

class LoopGuardTest {
    @Test
    fun tagCallsAndIntent() {
        val calls = Protocol.parseToolCalls("<tool:read>frontend/src/A.tsx</tool:read>")
        assertTrue(calls.size == 1 && calls[0] is ToolCall.Read)
        assertTrue(AgentWorkflow.wantsChange("방금 만든 버튼이 동작안해"))
        assertFalse(AgentWorkflow.wantsChange("수정하지말고 색상값만 알려달라고"))
        assertFalse(AgentWorkflow.wantsChange("현재 모든 모달의 리스트를 알려줘"))
    }
}

class TruncationTest {
    @Test
    fun unclosedAndMarkdown() {
        assertEquals("FILE scripts/g.gd", AgentWorkflow.unclosedBlock("<<<FILE scripts/g.gd\nextends Node\n"))
        assertEquals(null, AgentWorkflow.unclosedBlock("<<<FILE a.gd\nx\nFILE>>>\n"))
        assertEquals(listOf("scripts/player.gd"), AgentWorkflow.markdownOnlyFiles("### scripts/player.gd\n```gdscript\nextends Node\nvar a = 1\nvar b = 2\nfunc _ready():\n\tpass\n```"))
        assertEquals(1, Protocol.parseToolCalls("  <<<FILE scripts/a.gd\n  extends Node\n  FILE>>>").size)
    }
}

class CleanRelTest {
    @Test
    fun paths() {
        assertEquals("scripts/player.gd", FileOps.cleanRel("d:\\Project2026\\YangGame", "res://scripts/player.gd"))
        assertEquals("scripts/player.gd", FileOps.cleanRel("d:\\Project2026\\YangGame", "/scripts/player.gd"))
        assertEquals("scenes/main.tscn", FileOps.cleanRel("d:\\Project2026\\YangGame", "D:\\Project2026\\YangGame\\scenes\\main.tscn"))
    }
}

class ImpactTest {
    @org.junit.Test
    fun detectsChangedSignaturesAndFields() {
        val before = "export function getUser(id: string): User {\n  return db.get(id);\n}\nexport const fmt = (d: Date) => d.toISOString();\n"
        val after = "export function getUser(id: string, opts: Opts): User {\n  return db.get(id, opts);\n}\n"
        org.junit.Assert.assertEquals(listOf("getUser:changed", "fmt:removed"), Impact.changedDefinitions(before, after, "a.ts").map { "${it.name}:${it.kind}" })
        org.junit.Assert.assertTrue(Impact.changedDefinitions(before, before.replace("db.get(id)", "db.get(String(id))"), "a.ts").isEmpty())
        val java = "public class BizAlertService {\n  private String deptCode;\n  public List<Alert> findAlerts(String userId) {\n    return null;\n  }\n  @PostMapping(\"/api/bizalert/save\")\n  public void save(Alert a) {}\n}\n"
        val names = Impact.changedDefinitions(java, java.replace("findAlerts(String userId)", "findAlerts(String userId, String dept)").replace("\"/api/bizalert/save\"", "\"/api/bizalert/register\""), "S.java").map { it.name }
        org.junit.Assert.assertTrue(names.toString(), "findAlerts" in names && "/api/bizalert/save" in names)
        org.junit.Assert.assertEquals(listOf("selectAlertList"), Impact.changedDefinitions("<select id=\"selectAlertList\" resultType=\"map\">", "", "M.xml").map { it.name })
        val dto = "public class AlertDto {\n    public String alertId;\n    public String userName;\n}\n"
        org.junit.Assert.assertEquals(listOf("userName"), Impact.changedDefinitions(dto, dto.replace("    public String userName;\n", ""), "AlertDto.java").map { it.name })
    }

    @org.junit.Test
    fun detectsRemovedReactProps() {
        fun names(a: String, b: String, p: String = "Card.tsx") = Impact.changedDefinitions(a, b, p).map { "${it.name}:${it.kind}:${it.props.joinToString("|")}" }
        org.junit.Assert.assertEquals(listOf("Card:props:onClose"), names("export default function Card({\n  title,\n  onClose,\n}) {\n  return null;\n}\n", "export default function Card({\n  title,\n}) {\n  return null;\n}\n"))
        org.junit.Assert.assertEquals(listOf("Card:props:onClose"), names("export const Card = ({\n  title,\n  onClose,\n}: CardProps) => {\n  return null;\n};\n", "export const Card = ({\n  title,\n}: CardProps) => {\n  return null;\n};\n"))
        org.junit.Assert.assertEquals(listOf("Card:props:onChange"), names("interface CardProps {\n  title: string;\n  onChange: () => void;\n}\nexport function Card(p: CardProps) { return null }\n", "interface CardProps {\n  title: string;\n}\nexport function Card(p: CardProps) { return null }\n"))
        org.junit.Assert.assertEquals(listOf("Card:props:onClose"), names("function Card(props) {\n  return <div onClick={props.onClose}>{props.title}</div>;\n}\n", "function Card(props) {\n  return <div>{props.title}</div>;\n}\n", "Card.jsx"))
        org.junit.Assert.assertEquals(listOf("Btn:props:onPress"), names("export const Btn = React.memo(({\n  label,\n  onPress,\n}: Props) => <b/>);\n", "export const Btn = React.memo(({\n  label,\n}: Props) => <b/>);\n"))
        org.junit.Assert.assertEquals(listOf("Card:props:onClose"), names("class Card extends React.Component {\n render(){ return <i onClick={this.props.onClose}>{this.props.title}</i> }\n}\n", "class Card extends React.Component {\n render(){ return <i>{this.props.title}</i> }\n}\n", "Card.jsx"))
        org.junit.Assert.assertEquals(emptyList<String>(), names("export function Card({ title, onClose }) {\n  return <div>{title}</div>;\n}\n", "export function Card({ title, onClose }) {\n  return <section>{title}</section>;\n}\n", "Card.jsx"))
        val d = Impact.changedDefinitions("export function Card({\n  title,\n  onClose,\n}) {\n  return <div onClick={onClose}>{title}</div>;\n}\n", "export function Card({\n  title,\n}) {\n  return <div onClick={onClose}>{title}</div>;\n}\n", "Card.jsx")
        org.junit.Assert.assertEquals(listOf("onClose"), d[0].stillUsed)
        val note = Impact.note("Card.jsx", d, mapOf("Card" to listOf("Page.jsx:12: <Card title=\"a\" onClose={close} />")))
        org.junit.Assert.assertTrue(note, note.contains("컴포넌트 `Card` 에서 prop 제거/이름 변경: onClose") && note.contains("Page.jsx:12") && note.contains("아직 onClose 를 씁니다"))
        org.junit.Assert.assertTrue(Impact.note("Card.jsx", d, emptyMap()).contains("아직 onClose"))
    }
}

class RefineTest {
    @org.junit.Test
    fun cleansModelOutput() {
        org.junit.Assert.assertEquals("[목표] 알림 추가\n[대상] BIZALERT", AgentWorkflow.cleanRefined("<think>음</think>정리했습니다.\n[목표] 알림 추가\n[대상] BIZALERT"))
        org.junit.Assert.assertEquals("[목표] x", AgentWorkflow.cleanRefined("```\n[목표] x\n```"))
        org.junit.Assert.assertTrue(AgentWorkflow.refineUserMessage("알림 넣어줘", "gehs", null, "x.java", listOf("a/BizAlert.tsx"), "", emptyList()).contains("BizAlert.tsx"))
    }
}

class RunKitTest {
    @org.junit.Test
    fun longRunning() {
        org.junit.Assert.assertTrue(RunKit.isLongRunning("cd frontend && npm restart"))
    }
}

class RemoteIndexFilterTest {
    @Test
    fun noiseAndI18n() {
        assert(RemoteIndex.NOISE_RE.containsMatchIn("modules/system/bin/main/static/js/app.js"))
        assert(RemoteIndex.NOISE_RE.containsMatchIn("modules/system/src/main/resources/static/js/tinymceEditor/plugins/help/x.js"))
        assert(!RemoteIndex.NOISE_RE.containsMatchIn("modules/system/src/main/resources/static/js/law/legal-version/parsers/generic-parser.js"))
        assert(RemoteIndex.I18N_RE.containsMatchIn("modules/system/src/main/resources/message/message-common_ko.properties"))
        assert(RemoteIndex.indexPriority("src/main/resources/message/message-common_en.properties") == 1)
        assert(RemoteIndex.indexPriority("frontend/src/locales/ko.json") == 1)
        assert(!RemoteIndex.I18N_RE.containsMatchIn("frontend/src/views/PTW2011.tsx"))
    }
}

class ContextBudgetTest {
    @Test
    fun followsEngineCtx() {
        assertEquals(45_000, Clients.contextCharBudget(0))
        assertEquals(45_000, Clients.contextCharBudget(32768))
        assertEquals(110_000, Clients.contextCharBudget(65536))
        assertEquals(110_000, Clients.contextCharBudget(131072))
        assertEquals(72_880, Clients.contextCharBudget(49152))
    }
}
