from app.preferences import PreferenceStore, detect_feedback_rule
from app import security


def test_detect_feedback_rule_captures_mistakes_and_constraints_but_skips_questions():
    r1 = detect_feedback_rule("방금 잘못 고쳤어. 여기서는 Lombok 말고 record 써야 해", project="gehs")
    assert r1 is not None
    assert r1["kind"] == "mistake"
    assert r1["scope"] == "project"
    assert r1["scope_value"] == "gehs"

    r2 = detect_feedback_rule("제약사항: 기존 API 응답 형식은 절대 바꾸지 마", project="shop")
    assert r2 is not None
    assert r2["kind"] == "constraint"
    assert r2["scope"] == "project"

    r3 = detect_feedback_rule("모든 프로젝트에서 항상 변수명은 명확하게 지어줘", project="shop")
    assert r3 is not None
    assert r3["scope"] == "global"
    assert r3["scope_value"] == ""

    assert detect_feedback_rule("주문 목록 API가 어디 있어?", project="shop") is None
    assert detect_feedback_rule("/ask 이게 왜 잘못됐어?", project="shop") is None
    assert detect_feedback_rule("Traceback (most recent call last):\n  File \"a.py\", line 1", project="shop") is None


def test_preference_store_deduplicates_and_persists_mistake_lessons(tmp_path):
    path = tmp_path / "prefs.json"
    store = PreferenceStore(vector_store=None, path=path)

    saved = store.capture_from_message("방금 잘못 수정했어, 기존 결제 경로는 건드리지 마", project="shop")
    assert saved is not None
    assert saved.kind == "mistake"

    # 중복 저장 시 새 항목을 늘리지 않고 기존 항목 유지
    again = store.add(saved.text, kind="mistake", scope="project", scope_value="shop")
    assert again.id == saved.id

    # 새 인스턴스로 다시 읽어도(세션/서버 재시작 시뮬레이션) 그대로 주입됨
    reloaded = PreferenceStore(vector_store=None, path=path)
    rendered = reloaded.render_for("결제 기능 추가", project="shop")
    assert "반복 금지·실수 교훈" in rendered
    assert "기존 결제 경로는 건드리지 마" in rendered
    assert security.remote_allowed("POST", "/api/preferences/capture")


def test_vague_complaints_are_not_saved_as_rules():
    assert detect_feedback_rule("이세션의 처음부터 지금까지 내가하고 싶은게 이거였어 기억하고 앞으로 오류 가 없이 진행해줘", project="gehs") is None
    # 구체적인 대상이 있으면 저장
    assert detect_feedback_rule("앞으로 barCard 색상은 common-wizard.ts 에서만 바꿔", project="gehs") is not None
    # 단순 확인·복구 언급은 규칙으로 저장하지 않음
    assert detect_feedback_rule("아니 내가 복구했어 앞으로 기억만 해줘", project="gehs") is None
    assert detect_feedback_rule("알겠어 앞으로 잘 기억해줘", project="gehs") is None


def test_preference_store_consolidate_and_top_k_render(tmp_path):
    path = tmp_path / "prefs.json"
    store = PreferenceStore(vector_store=None, path=path)
    for i in range(12):
        store.add(f"규칙 {i}: 모듈{i}의 공개 API 시그니처를 변경하지 않는다", kind="constraint", scope="project", scope_value="gehs")
    # render_for 는 MAX_CONSTRAINTS 이하로 선별 주입하며 관련 항목을 우선 포함한다
    rendered = store.render_for("모듈11 공개 API 수정", project="gehs")
    constraint_lines = [l for l in rendered.splitlines() if "제약(반드시 준수)" in l]
    assert len(constraint_lines) <= store.MAX_CONSTRAINTS
    assert any("모듈11" in l for l in constraint_lines)

    # 유사 중복 병합
    store.add("git clean -fd 명령은 절대 실행하지 않는다", kind="constraint", scope="global", source="user")
    store.add("git clean -fd 명령을 절대 실행하지 않는다", kind="constraint", scope="global", source="user")
    res = store.consolidate()
    assert res["removed"] >= 1
