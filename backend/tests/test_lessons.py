import json

from app import lessons
from app.preferences import PreferenceStore


def test_clean_rule_rejects_none_vague_and_keeps_concrete():
    assert lessons.clean_rule("없음") is None
    assert lessons.clean_rule("<think>음</think>\n없음.") is None
    assert lessons.clean_rule("코드를 꼼꼼히 확인한다") is None
    r = lessons.clean_rule('규칙: "React 컴포넌트 prop 을 지울 땐 <컴포넌트 사용처를 모두 검색해 함께 고친다"\n설명...')
    assert r == "React 컴포넌트 prop 을 지울 땐 <컴포넌트 사용처를 모두 검색해 함께 고친다"


def test_reflect_builds_prompt_from_failures_and_skips_when_none():
    seen = {}

    def chat(prompt):
        seen["p"] = prompt
        return "- 공개 함수 시그니처를 바꾸면 호출부를 GREP 으로 찾아 같은 작업 안에서 고친다"

    assert lessons.reflect(chat, "x", [], [], True) is None
    rule = lessons.reflect(chat, "getUser 인자 추가", ["[자동 검사] 오류 2개: b.ts:3 Expected 2 arguments"], ["a.ts"], True)
    assert rule.startswith("공개 함수 시그니처")
    assert "Expected 2 arguments" in seen["p"] and "a.ts" in seen["p"]


def test_similar_lessons_merge_and_count_hits(tmp_path):
    store = PreferenceStore(vector_store=None, path=tmp_path / "p.json")
    a = store.add("React prop 을 지울 땐 <컴포넌트 사용처를 모두 검색해 함께 고친다", kind="mistake", scope="project", scope_value="shop", source="auto")
    b = store.add("React prop 을 지울 때는 <컴포넌트 사용처를 전부 검색해서 함께 고친다", kind="mistake", scope="project", scope_value="shop", source="auto")
    assert a.id == b.id and b.hits == 2
    c = store.add("DB 컬럼을 지우면 MyBatis 매퍼 XML 의 resultMap 도 고친다", kind="mistake", scope="project", scope_value="shop", source="auto")
    assert c.id != a.id
    assert [i.id for i in store.lessons()][0] == a.id  # 자주 반복된 것이 먼저


def test_render_injects_only_relevant_lessons_but_all_constraints(tmp_path):
    store = PreferenceStore(vector_store=None, path=tmp_path / "p.json")
    for t in ["크론 표현식을 바꾸면 스케줄 테스트를 갱신한다", "MyBatis resultMap 컬럼명을 DTO 필드와 맞춘다",
              "Flutter 위젯에서 BuildContext 를 async 뒤에 쓰지 않는다", "Gradle 의존성 버전은 libs.versions.toml 에서만 바꾼다",
              "Spring 트랜잭션 메서드는 같은 클래스 안에서 직접 호출하지 않는다", "Godot 시그널 이름을 바꾸면 tscn 연결도 고친다",
              "Python 가변 기본 인자를 쓰지 않는다", "SQL 마이그레이션 파일은 이미 적용된 것을 수정하지 않는다"]:
        store.add(t, kind="mistake")
    store.add("React 컴포넌트 prop 을 지울 땐 사용처를 모두 고친다", kind="mistake")
    text = store.render_for("Card 컴포넌트에서 onClose prop 빼줘")
    assert "React 컴포넌트 prop" in text
    assert text.count("반복 금지") == PreferenceStore.MAX_LESSONS
    assert "외부 입력은 검증" in text  # 기본 제약은 항상


def test_old_json_without_new_fields_still_loads(tmp_path):
    path = tmp_path / "p.json"
    path.write_text(json.dumps([{"text": "옛 항목", "kind": "constraint", "scope": "global", "scope_value": "", "id": "x1", "created_at": "2026-01-01", "unknown": 1}]), encoding="utf-8")
    items = PreferenceStore(vector_store=None, path=path).list()
    assert items[0].text == "옛 항목" and items[0].hits == 1


def test_reflect_returns_index_when_model_says_same_as_existing():
    prompts = []

    def chat(p):
        prompts.append(p)
        return "같음 2"

    existing = ["DB 컬럼을 지우면 매퍼도 고친다", "컴포넌트 prop 을 지우면 JSX 사용처도 고친다"]
    assert lessons.reflect(chat, "Button variant 삭제", ["CHECK 오류: variant does not exist"], [], True, existing) == 1
    assert "2. 컴포넌트 prop" in prompts[0]
    assert lessons.reflect(lambda p: "같음 9", "x", ["e"], [], True, existing) is None  # 범위 밖 번호 → 규칙 아님


def test_query_identifiers_and_definition_regex():
    from app.vector_store import definition_re, query_identifiers
    assert query_identifiers("barCard 배경색") == ["barCard"]
    assert query_identifiers("PTW2011 상단 Progress Status 바") == ["PTW2011"]
    assert query_identifiers("배경색 바꿔줘") == []
    assert definition_re("barCard").search("export const x = {\n  barCard:\n    'flex ...',\n}")
    assert definition_re("Card").search("export function Card({ title }) {")
    assert not definition_re("barCard").search("<div className={wizStep.barCard}>")
