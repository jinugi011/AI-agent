"""코딩 스타일 · 선호 · 제약 사항 영구 저장소 (요구사항 6).

- 원본은 JSON 파일(agent_state/preferences.json)에 항상 저장 → 재시작/세션 끊김에도 유지
- 동시에 Qdrant 'agent-preferences' 컬렉션에 벡터화 → 작업 내용과 관련된 항목을 의미 검색
- 프롬프트 생성 시 범위가 맞는 constraint 는 검색 결과와 무관하게 '항상' 주입한다
"""
from __future__ import annotations

import json
import re
from difflib import SequenceMatcher
import threading
import uuid
from dataclasses import asdict, dataclass, field, fields
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional

from .config import settings

KINDS = ("style", "preference", "constraint", "mistake")
SCOPES = ("global", "language", "profile", "project")

_NORM_WS = re.compile(r"\s+")
_GLOBAL_RE = re.compile(r"모든\s*프로젝트|전역|항상\s*모든|all\s+projects|globally", re.I)
_MISTAKE_RE = re.compile(
    r"(잘못\s*(고쳤|수정|짰|구현|작성|했|됨|된|됐)|틀렸|틀린|그거\s*아니|그게\s*아니|아니라\s|"
    r"실수|또\s*(그랬|바꿨|지웠|건드렸|틀렸|실수)|왜\s*또|놓쳤|빠뜨렸|원래대로|"
    r"이렇게\s*하면\s*안|그렇게\s*하면\s*안|다시\s*는\s*.*(하지\s*마|말아)|"
    r"wrong|mistake|don't\s+repeat|stop\s+doing\s+that|you\s+broke)",
    re.I,
)
_CONSTRAINT_RE = re.compile(
    r"(제약\s*사항|제약\s*:|규칙\s*:|주의\s*사항|주의\s*:|반드시|절대|금지|"
    r"하지\s*마|하지마|하지\s*말고|말아\s*줘|말아줘|바꾸지\s*마|건드리지\s*마|지우지\s*마|쓰지\s*마|사용하지\s*마|"
    r"앞으로(?:는)?|항상\s|기억해|꼭\s*지켜|유지해\s*줘|대신\s+.{1,40}(?:써|사용)|"
    r"never\s+|must\s+not|do\s+not\s+|always\s+use|remember\s+to|constraint\s*:)",
    re.I,
)
_VAGUE_META_RE = re.compile(r"오류\s*(가\s*)?없이|제대로|잘\s*좀|세션|처음부터|지금까지|똑바로|복구했|기억만\s*해|알겠어|괜찮아|됐어|고마워")
_ACTIONABLE_RE = re.compile(r"하지\s*마|하지마|금지|절대|말고|바꾸지\s*마|건드리지\s*마|지우지\s*마|쓰지\s*마|사용하지\s*마|대신\s+\S|제약\s*사항|제약\s*:|규칙\s*:|유지해|꼭\s*지켜|반드시\s+\S|항상\s+\S{2,}|never\s+|must\s+not|do\s+not\s+|always\s+use", re.I)
_CONCRETE_RE = re.compile(r"[A-Za-z_][\w.-]{2,}|\d|[`\"'「」]|#[0-9a-f]{3,6}", re.I)
_FILLER_LEAD_RE = re.compile(r"^(?:아니|응|네|어|아|그럼|그냥|우선|일단)[,.\s]+")
_STACKTRACE_RE = re.compile(r"traceback \(most recent call last\)|at\s+[\w.$]+\([\w.]+:\d+\)|^\s*File \"", re.I | re.M)
# 붙여 넣은 빌드·실행 로그 (Gradle "* What went wrong:" · Flutter/Dart·Kotlin 컴파일 오류 등): 사용자 지적이 아니다
_BUILD_LOG_RE = re.compile(
    r"\* What went wrong:|FAILURE: Build failed|BUILD FAILED|Launching lib/|Exception in thread|^Caused by:|"
    r"^\S+\.(?:dart|kt|kts|java|ts|tsx|js|jsx|py|swift|gradle|xml):\d+(?::\d+)?:?\s*(?:error|warning)\b|"
    r"^\s*e: |^(?:WARNING|ERROR|FATAL)\b[:\s]|^\s*at\s+\S+\s*\(\S+:\d+",
    re.I | re.M,
)


def _norm_text(text: str) -> str:
    return _NORM_WS.sub(" ", text).strip()


def detect_feedback_rule(text: str, project: str = "") -> Optional[Dict[str, str]]:
    """일반 코딩 대화 중 사용자가 제약사항이나 잘못된 점을 지적했는지 감지해 저장할 규칙을 추출한다."""
    raw = (text or "").strip()
    if len(raw) < 6 or len(raw) > 2000:
        return None
    if raw.startswith("/") or raw.startswith("[새 프로젝트 생성]") or _STACKTRACE_RE.search(raw) or _BUILD_LOG_RE.search(raw):
        return None
    is_mistake = bool(_MISTAKE_RE.search(raw))
    is_constraint = bool(_CONSTRAINT_RE.search(raw))
    if not is_mistake and not is_constraint:
        return None
    # 단순 질문("왜 잘못됐어?" 등)은 지시/제약이 없으면 제외
    if raw.endswith("?") and not is_constraint and not re.search(r"하지\s*마|말고|써|사용|지켜|유지", raw):
        return None
    # 구체적인 대상 없이 '오류 없이 잘 해줘'·'내가 복구했어 앞으로 기억만 해줘' 같은 비규칙 대화는 제외
    if _VAGUE_META_RE.search(raw) and not _CONCRETE_RE.search(raw):
        return None
    if not is_mistake and not _ACTIONABLE_RE.search(raw) and not _CONCRETE_RE.search(raw):
        return None

    # 여러 줄이면 관련 문장/줄 위주로 간결하게 정리 (최대 240자)
    lines = [l.strip() for l in raw.splitlines() if l.strip()]
    relevant = [l for l in lines if _MISTAKE_RE.search(l) or _CONSTRAINT_RE.search(l)]
    summary = " / ".join((relevant or lines)[:2])
    summary = _FILLER_LEAD_RE.sub("", _norm_text(summary)).strip()[:240]
    if len(summary) < 5:
        return None
    kind = "mistake" if is_mistake else "constraint"
    scope = "global" if (_GLOBAL_RE.search(raw) or not project.strip()) else "project"
    return {"text": summary, "kind": kind, "scope": scope, "scope_value": "" if scope == "global" else project.strip()}


@dataclass
class PreferenceItem:
    text: str
    kind: str = "preference"  # style | preference | constraint
    scope: str = "global"  # global | language | profile | project
    scope_value: str = ""  # 예: python, flutter, my-shop
    id: str = field(default_factory=lambda: uuid.uuid4().hex[:12])
    created_at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    hits: int = 1  # 같은(비슷한) 실수가 반복된 횟수
    source: str = "manual"  # manual | user(사용자 지적) | auto(작업 실패 후 자동 반성)
    last_seen: str = ""

    def applies_to(self, project: str = "", language: str = "", profile: str = "") -> bool:
        if self.scope == "global":
            return True
        target = {"language": language, "profile": profile, "project": project}.get(self.scope, "")
        return bool(target) and self.scope_value.lower() == target.lower()


DEFAULT_PREFERENCES = [
    PreferenceItem("비밀번호·토큰·개인정보는 로그와 응답에 절대 평문으로 남기지 않는다", "constraint"),
    PreferenceItem("모든 외부 입력은 검증한다", "constraint"),
    PreferenceItem("비밀값은 코드에 하드코딩하지 않고 환경변수로 관리한다", "constraint"),
    PreferenceItem("새 기능에는 반드시 테스트를 함께 작성한다", "preference"),
    PreferenceItem("함수는 작게, 이름은 의도가 드러나게 짓는다", "style"),
]


class PreferenceStore:
    def __init__(self, vector_store=None, path: Optional[Path] = None):
        self.path = path or Path(settings.state_dir) / "preferences.json"
        self.vector_store = vector_store
        self._lock = threading.Lock()
        if not self.path.exists():
            self._write(DEFAULT_PREFERENCES)
            self._sync_vectors(DEFAULT_PREFERENCES)

    def _read(self) -> List[PreferenceItem]:
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (FileNotFoundError, json.JSONDecodeError):
            return []
        names = {f.name for f in fields(PreferenceItem)}
        return [PreferenceItem(**{k: v for k, v in item.items() if k in names}) for item in raw if isinstance(item, dict) and item.get("text")]

    def _write(self, items: List[PreferenceItem]) -> None:
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps([asdict(i) for i in items], ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(self.path)  # 원자적 교체: 쓰는 도중 끊겨도 파일이 깨지지 않음

    def _sync_vectors(self, items: List[PreferenceItem]) -> None:
        if self.vector_store is None:
            return
        try:
            self.vector_store.upsert(
                settings.prefs_collection,
                [{"id_key": f"pref:{i.id}", "text": f"[{i.kind}/{i.scope}:{i.scope_value}] {i.text}", "payload": asdict(i)} for i in items],
            )
        except Exception:
            pass  # 벡터 동기화 실패는 원본(JSON) 저장에 영향을 주지 않는다

    def list(self) -> List[PreferenceItem]:
        return self._read()

    def add(self, text: str, kind: str = "preference", scope: str = "global", scope_value: str = "", source: str = "manual") -> PreferenceItem:
        if kind not in KINDS:
            raise ValueError(f"kind 는 {KINDS} 중 하나여야 합니다")
        if scope not in SCOPES:
            raise ValueError(f"scope 는 {SCOPES} 중 하나여야 합니다")
        clean = _norm_text(text)
        if not clean:
            raise ValueError("내용이 비어 있습니다")
        sv = scope_value.strip()
        priority = {"constraint": 0, "mistake": 1, "style": 2, "preference": 3}
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            items = self._read()
            for existing in items:
                if existing.scope != scope or existing.scope_value.lower() != sv.lower():
                    continue
                same = _norm_text(existing.text).lower() == clean.lower()
                # 실수 교훈은 표현만 조금 다른 것도 같은 실수로 보고 합친다 (반복 횟수 +1)
                near = (not same and kind == "mistake" and existing.kind == "mistake"
                        and SequenceMatcher(None, _norm_text(existing.text).lower(), clean.lower()).ratio() >= 0.72)
                if same or near:
                    if kind == "mistake" or existing.kind == "mistake":
                        existing.hits = (existing.hits or 1) + 1
                        existing.last_seen = now
                    if priority.get(kind, 9) < priority.get(existing.kind, 9):
                        existing.kind = kind
                    self._write(items)
                    self._sync_vectors([existing])
                    return existing
            item = PreferenceItem(text=clean, kind=kind, scope=scope, scope_value=sv, source=source, last_seen=now)
            items.append(item)
            self._write(items)
        self._sync_vectors([item])
        return item

    def capture_from_message(self, text: str, project: str = "") -> Optional[PreferenceItem]:
        """일반 코딩 메시지에서 제약사항·실수 교훈이 감지되면 자동 영구 저장한다."""
        rule = detect_feedback_rule(text, project=project)
        if not rule:
            return None
        return self.add(**rule, source="user")

    def delete(self, item_id: str) -> bool:
        with self._lock:
            items = self._read()
            kept = [i for i in items if i.id != item_id]
            if len(kept) == len(items):
                return False
            self._write(kept)
        if self.vector_store is not None:
            try:
                self.vector_store.delete_where(settings.prefs_collection, "id", item_id)
            except Exception:
                pass
        return True

    def applicable_for(self, project: str = "", language: str = "", profile: str = "") -> List[PreferenceItem]:
        applicable = [i for i in self._read() if i.applies_to(project, language, profile)]
        order = {"constraint": 0, "mistake": 1, "style": 2, "preference": 3}
        applicable.sort(key=lambda i: order.get(i.kind, 9))
        return applicable

    MAX_CONSTRAINTS = 8
    MAX_LESSONS = 5
    MAX_OTHER = 5

    @staticmethod
    def _rank_items(task: str, items: List[PreferenceItem], limit: int) -> List[PreferenceItem]:
        if len(items) <= limit:
            return items
        words = {w.lower() for w in re.findall(r"[\w가-힣]{2,}", task or "")}

        def score(i: PreferenceItem) -> float:
            text = i.text.lower()
            overlap = sum(1 for w in words if w in text or (len(w) >= 3 and w[:-1] in text))
            return overlap * 3.0 + min(i.hits or 1, 5) + (1.5 if i.scope == "project" else 0.0) + (0.5 if i.last_seen >= (i.created_at or "") else 0.0)

        return sorted(items, key=score, reverse=True)[:limit]

    def relevant_lessons(self, task: str, items: Optional[List[PreferenceItem]] = None, limit: int = 0) -> List[PreferenceItem]:
        """작업 내용과 겹치는 단어가 많고 자주 반복된 실수 교훈부터 limit 개."""
        pool = [i for i in (items if items is not None else self._read()) if i.kind == "mistake"]
        return self._rank_items(task, pool, limit or self.MAX_LESSONS)

    def lessons(self) -> List[PreferenceItem]:
        """실수 교훈 목록 (자주 반복된 순) — 웹 관리 화면 · 하네스 승격 후보 보고용"""
        return sorted((i for i in self._read() if i.kind == "mistake"), key=lambda i: (i.hits or 1, i.last_seen or i.created_at), reverse=True)

    def consolidate(self) -> Dict[str, int]:
        """유사 중복 규칙을 병합하고 비규칙 잡음 항목을 정리한다."""
        with self._lock:
            items = self._read()
            merged: List[PreferenceItem] = []
            removed = 0
            for item in items:
                norm = _norm_text(item.text).lower()
                if item.source == "user" and _VAGUE_META_RE.search(item.text) and not _CONCRETE_RE.search(item.text):
                    removed += 1
                    continue
                dup = next(
                    (
                        m for m in merged
                        if m.scope == item.scope
                        and m.scope_value.lower() == item.scope_value.lower()
                        and m.kind == item.kind
                        and SequenceMatcher(None, _norm_text(m.text).lower(), norm).ratio() >= 0.78
                    ),
                    None,
                )
                if dup is not None:
                    dup.hits = (dup.hits or 1) + (item.hits or 1)
                    if (item.last_seen or "") > (dup.last_seen or ""):
                        dup.last_seen = item.last_seen
                    removed += 1
                else:
                    merged.append(item)
            if removed:
                self._write(merged)
                self._sync_vectors(merged)
            return {"kept": len(merged), "removed": removed}

    def render_for(self, task: str, project: str = "", language: str = "", profile: str = "") -> str:
        """프롬프트에 넣을 선호/제약/반복 금지 교훈 블록.
        규칙이 누적돼도 프롬프트가 흐려지지 않게 제약·교훈·선호를 작업 관련도 순으로 선별 주입한다."""
        applicable = self.applicable_for(project, language, profile)
        constraints = self._rank_items(task, [i for i in applicable if i.kind == "constraint"], self.MAX_CONSTRAINTS)
        lessons = self.relevant_lessons(task, applicable, self.MAX_LESSONS)
        others = self._rank_items(task, [i for i in applicable if i.kind in ("style", "preference")], self.MAX_OTHER)
        selected = constraints + lessons + others
        if not selected:
            return ""
        labels = {
            "constraint": "제약(반드시 준수)",
            "mistake": "반복 금지·실수 교훈",
            "style": "코딩 스타일",
            "preference": "선호",
        }
        return "\n".join(f"- [{labels.get(i.kind, i.kind)}] {i.text}" for i in selected)
