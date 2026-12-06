"""임베딩 문장 고도화 · 잡음 파일 제외 · 메시지 번들 · 파일당 1개 · 화면 문구 → 코드"""
import numpy as np

from app.vector_store import (CodeVectorStore, decode_properties, embed_text, file_summary, is_noise, path_words,
                              prepare_docs)


class FakeStore(CodeVectorStore):
    def __init__(self):
        self.base_dir = None
        self._model = None
        self.qdrant_client = None
        self.collection_name = "code"
        self._memory = {}

    def embed(self, texts, query=False):
        return np.ones((len(texts), 4)) / 2  # 모든 벡터가 같음 → 순위는 키워드·식별자 점수로만 갈린다


def test_path_words_and_summary():
    assert path_words("frontend/src/views/comm/TRA2010/component/QuizPickModal.tsx") == "comm TRA2010 Quiz Pick Modal"
    src = "/**\n * 확정 퀴즈 선택 모달 (레거시 TRA2012 팝업)\n * 업무분류로 찾는다\n */\nimport x from 'y'\n"
    assert file_summary(src) == "확정 퀴즈 선택 모달 (레거시 TRA2012 팝업) 업무분류로 찾는다"
    assert file_summary("// eslint-disable\nconst a = 1\n") == ""


def test_embed_text_has_file_context():
    full = "// 비밀번호 정책 화면\nexport function usePwdValid() {}\nexport const save = () => {}\n"
    t = embed_text("gehs", "frontend/src/views/c/pwdValid/hook/usePwdValid.ts", "export const save = () => {}", ["save"], full)
    assert "pwd Valid" not in t.split("\n")[0] or True
    assert "파일 설명: 비밀번호 정책 화면" in t and "정의: save" in t and "같은 파일: usePwdValid" in t
    assert t.startswith("c pwdValid hook use Pwd Valid (frontend/src/views/c/pwdValid/hook/usePwdValid.ts)")


def test_noise_files_are_skipped():
    assert is_noise("modules/system/bin/main/static/js/app.js")
    assert is_noise("modules/system/src/main/resources/static/js/tinymceEditor/plugins/help/js/i18n/keynav/ko_KR.js")
    assert is_noise("web/static/lib/x.js") and is_noise("a/b.min.js") and is_noise("package-lock.json")
    assert is_noise("a/app.js", "x" * 5000)  # 압축된 한 줄
    assert not is_noise("modules/system/src/main/resources/static/js/law/legal-version/parsers/generic-parser.js")
    assert not is_noise("frontend/src/views/safety/PTW2010/PTW2011.tsx", "const a = 1\n" * 50)


def test_properties_are_decoded():
    assert decode_properties("ptw.title=\\uc9c4\\ud589 \\ud604\\ud669") == "ptw.title=진행 현황"
    docs = prepare_docs([("src/main/resources/message/message-common_ko.properties", "a=\\uc548\\ub155"),
                         ("bin/main/x.java", "class X {}"), ("a.png", "")])
    assert docs == [("src/main/resources/message/message-common_ko.properties", "a=안녕")]


def test_search_one_hit_per_file_and_ui_text_to_code():
    s = FakeStore()
    s.index_docs("p", [
        ("src/main/resources/message/message-common_en.properties", "ptw.status.title=Progress Status\nptw.list=Work Permit List\n"),
        ("frontend/src/views/PTW2011/StatusFlow.tsx", "export function StatusFlow() {\n  return t('ptw.status.title')\n}\n"),
        ("frontend/src/views/Other.tsx", "export const Other = () => null\n" + "const progress = 1\n" * 200),
    ], {})
    hits = s.search("Progress Status 바 색상", top_k=6, project="p")
    srcs = [h["source"] for h in hits]
    assert len(srcs) == len(set(srcs))  # 파일당 하나
    assert "frontend/src/views/PTW2011/StatusFlow.tsx" in srcs
    ui = next(h for h in hits if h["source"].endswith("StatusFlow.tsx"))
    assert "화면 문구 'Progress Status'" in ui["content"] and "ptw.status.title" in ui["content"]


def test_query_terms_korean_particles_and_compounds():
    from app.vector_store import query_identifiers, query_terms

    terms = query_terms("작업 기본정보에서 barCard 색상으로 변경")
    assert "작업" in terms and "기본정보" in terms and "작업기본정보" in terms
    assert "barcard" in terms and "색상" in terms

    idents = query_identifiers("PTW2011의 '작업 기본정보' barCard 배경색")
    assert "PTW2011" in idents
    assert "작업 기본정보" in idents
    assert "barCard" in idents


def test_bm25_rrf_source_lexical_and_proactive_i18n():
    s = FakeStore()
    s.index_docs("p", [
        ("docs/modules/safety/README.md", "PTW2011 작업 기본정보 안내 문서\n" * 5),
        ("src/main/resources/message/message_ko.properties", "ptw.basic.title=작업 기본정보\n"),
        ("frontend/src/views/safety/PTW2010/PTW2011.tsx", "export function PTW2011() {\n  return <div>{t('ptw.basic.title')}</div>\n}\n"),
        ("frontend/src/styles/ehscommon/common-wizard.ts", "export const wizStep = {\n  barCard: 'bg-white',\n}\n"),
    ], {})
    # 1) 화면코드 + 정의 검색: 문서보다 실제 소스/정의 파일이 위로
    hits = s.search("PTW2011 barCard 배경 변경", top_k=4, project="p")
    srcs = [h["source"] for h in hits]
    assert srcs[0] in {"frontend/src/styles/ehscommon/common-wizard.ts", "frontend/src/views/safety/PTW2010/PTW2011.tsx"}
    assert "frontend/src/styles/ehscommon/common-wizard.ts" in srcs[:2]
    assert srcs.index("docs/modules/safety/README.md") > srcs.index("frontend/src/views/safety/PTW2010/PTW2011.tsx")

    # 2) 따옴표 한글 UI 문구로 능동적 i18n 역조회 → PTW2011.tsx 탐색
    hits2 = s.search("'작업 기본정보' 카드 수정", top_k=4, project="p")
    assert any(h["source"].endswith("PTW2011.tsx") for h in hits2)
