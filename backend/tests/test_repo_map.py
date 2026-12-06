"""Repo Map (화면·스타일·API·Controller·Service·Mapper 연결 그래프) 및 Fullstack 아키텍처 분류 테스트."""
from app import archinfo, repo_map


def test_repo_map_extracts_screen_styles_and_spring_api_chain(tmp_path, monkeypatch):
    monkeypatch.setattr(repo_map, "DIR", tmp_path)
    docs = {
        "frontend/src/routes/index.tsx": "const PTW2011 = lazy(() => import('@/views/safety/PTW2010/PTW2011.tsx'));\n",
        "frontend/src/views/safety/PTW2010/PTW2011.tsx": (
            "import { wizStep } from '@/styles/ehscommon/common-wizard';\n"
            "import { ptw2011 } from '@/styles/safety/PTW2011';\n"
            "export function PTW2011() { return null; }\n"
        ),
        "frontend/src/views/safety/PTW2010/hook/usePtw2011.ts": "export function usePtw2011() { return fetch('/api/safety/ptw/detail'); }\n",
        "frontend/src/views/safety/PTW2010/api/ptw2011.ts": "export const getDetail = (id: string) => api.get(`/api/safety/ptw/${id}`);\n",
        "frontend/src/styles/ehscommon/common-wizard.ts": "export const wizStep = { barCard: 'bg-white' };\n",
        "frontend/src/styles/safety/PTW2011.ts": "export const ptw2011 = { statusCard: 'bg-white' };\n",
        "modules/safety/src/main/java/ehs/controller/safety/PtwController.java": (
            "@RestController\n@RequestMapping(\"/api/safety/ptw\")\n"
            "public class PtwController {\n"
            "  private final PtwService ptwService;\n"
            "  @GetMapping(\"/{id}\") public Object detail() { return ptwService.get(); }\n"
            "}\n"
        ),
        "modules/safety/src/main/java/ehs/impl/safety/PtwServiceImpl.java": (
            "public class PtwServiceImpl implements PtwService {\n"
            "  private final PtwMapper ptwMapper;\n"
            "}\n"
        ),
        "modules/safety/src/main/java/ehs/mapper/safety/PtwMapper.java": "public interface PtwMapper {}\n",
        "modules/safety/src/main/resources/mappers/safety/PtwMapper.xml": (
            "<?xml version=\"1.0\"?>\n<mapper namespace=\"ehs.mapper.safety.PtwMapper\">\n"
            "  <select id=\"selectDetail\">SELECT 1</select>\n</mapper>\n"
        ),
    }
    stats = repo_map.build_and_save("gehs", docs)
    assert stats["screens"] >= 1
    assert stats["endpoints"] >= 1

    rendered = repo_map.render_for("gehs", "PTW2011 barCard 배경색상 변경", ["frontend/src/views/safety/PTW2010/PTW2011.tsx"])
    assert "PTW2011" in rendered
    assert "common-wizard.ts" in rendered
    assert "PTW2011.ts" in rendered

    api_rendered = repo_map.render_for("gehs", "/api/safety/ptw 상세 조회 오류", ["frontend/src/views/safety/PTW2010/api/ptw2011.ts"])
    assert "PtwController.java" in api_rendered
    assert "PtwServiceImpl.java" in api_rendered
    assert "PtwMapper.xml" in api_rendered


def test_archinfo_detects_fullstack_and_react_layers():
    docs = {
        "build.gradle": "plugins { id 'org.springframework.boot' }",
        "frontend/package.json": "{\"dependencies\": {\"react\": \"19.0.0\"}}",
        "modules/safety/src/main/java/ehs/controller/PtwController.java": "class PtwController {}",
        "frontend/src/views/safety/PTW2011.tsx": "export function PTW2011() {}",
        "frontend/src/styles/ehscommon/common-wizard.ts": "export const wizStep = {};",
        "frontend/src/views/safety/hook/usePtw2011.ts": "export function usePtw2011() {}",
    }
    kind, evidence = archinfo.collect_evidence(docs)
    assert kind == "fullstack"
    assert "fe-views=" in evidence
    assert "fe-styles=" in evidence
    assert "controller=" in evidence
