"""작업 실패 → 재발 방지 교훈 (자동 반성).

플러그인이 한 번의 작업(턴)에서 생긴 실패 신호(자동 검사 오류, 영향 범위 경고, 완료 관문, 사용자 지적)를 모아 보내면
코딩 모델에게 '다음에 같은 실수를 막는 구체적 규칙 한 줄'을 쓰게 하고, 실수 교훈(kind=mistake)으로 저장한다.
비슷한 교훈은 PreferenceStore.add 가 합치며 반복 횟수(hits)를 올린다 → 자주 반복되는 실수는 하네스 규칙으로 승격할 후보.
"""
from __future__ import annotations

import re
from typing import Callable, List, Optional, Sequence, Union

PROMPT = """너는 코딩 에이전트의 작업 기록을 보고 '재발 방지 규칙'을 만든다.
아래는 방금 작업에서 생긴 실패/지적이다. 같은 실수를 다음 작업에서 막는 규칙을 한국어 한 줄(120자 이내)로 써라.

조건:
- 구체적으로: 무엇을 할 때 → 무엇을 확인/하라. (예: "React 컴포넌트 prop 을 지우거나 이름을 바꿀 땐 <컴포넌트 사용처를 모두 검색해 함께 고친다")
- 특정 파일·변수 이름보다 다시 쓸 수 있는 일반 규칙으로 (프로젝트 고유 규칙이면 그 이름을 써도 된다)
- "꼼꼼히 확인한다", "테스트를 잘 한다" 같은 막연한 말 금지
- 오타·일시적 환경 문제(네트워크, 설치 누락)처럼 교훈이 없으면 정확히 "없음" 만 출력
- 아래 '이미 저장된 교훈' 중 같은 실수를 다루는 것이 있으면 새로 쓰지 말고 정확히 "같음 번호" 만 출력 (예: 같음 2)
- 설명 없이 규칙 한 줄만 출력

이미 저장된 교훈:
{existing}

작업 요청: {request}
바꾼 파일: {files}
최종 결과: {resolved}

실패/지적:
{failures}

규칙:"""

_VAGUE = re.compile(r"^(코드를?\s*)?(꼼꼼히|잘|신중하게|주의해서)\s*(확인|검토|테스트)|^항상\s*테스트", re.I)


def clean_rule(text: str) -> Optional[str]:
    """모델 출력 → 저장할 규칙 한 줄 (교훈 없음·막연함·형식 불량이면 None)"""
    t = re.sub(r"<think>[\s\S]*?</think>", "", text or "")
    lines = [l.strip().strip('"“”`').strip() for l in t.strip().splitlines() if l.strip()]
    if not lines:
        return None
    line = re.sub(r"^(규칙|교훈|rule)\s*[:：]\s*", "", re.sub(r"^[-*•\d.)\s]+", "", lines[0]), flags=re.I).strip()
    line = line.strip('"“”`\'').strip()
    if not line or re.fullmatch(r"(없음|none|n/?a)[.。]?", line, re.I):
        return None
    if len(line) < 12 or len(line) > 200 or _VAGUE.search(line):
        return None
    return line


def build_prompt(request: str, failures: List[str], files: List[str], resolved: bool, existing: Sequence[str] = ()) -> str:
    fl = "\n".join(f"- {f.strip()[:400]}" for f in failures if f and f.strip())[:3000]
    ex = "\n".join(f"{n}. {t}" for n, t in enumerate(existing, 1)) or "(없음)"
    return PROMPT.format(request=(request or "").strip()[:500] or "(없음)", files=", ".join(files[:10]) or "(없음)",
                         resolved="오류를 고치고 끝냄" if resolved else "오류가 남은 채 끝냄", failures=fl, existing=ex)


_SAME = re.compile(r"^\s*(?:같음|same)\s*#?\s*(\d+)", re.I)


def reflect(chat: Callable[[str], str], request: str, failures: List[str], files: List[str], resolved: bool,
            existing: Sequence[str] = ()) -> Union[None, str, int]:
    """새 규칙(str) · 기존 교훈과 같은 실수(그 0-based 번호 int) · 교훈 없음(None)"""
    failures = [f for f in failures if f and f.strip()]
    if not failures:
        return None
    out = chat(build_prompt(request, failures, files, resolved, existing))
    body = re.sub(r"<think>[\s\S]*?</think>", "", out or "").strip()
    m = _SAME.match(body)
    if m and 1 <= int(m.group(1)) <= len(existing):
        return int(m.group(1)) - 1
    return clean_rule(body)
