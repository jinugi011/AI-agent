"""Authenticated handoff to an explicitly selected IDE; never executes server commands."""
from copy import deepcopy
import hashlib
import hmac
import threading
import time
from typing import Any, Literal, Optional
import uuid

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field, field_validator

LEASE_SECONDS = 90


def _lease() -> int:
    from .sysadmin import env_int
    return env_int("REMOTE_TASK_LEASE") or LEASE_SECONDS
TERMINAL = {"completed", "rejected", "failed", "cancelled"}
Capability = Literal["install-approval", "project-create", "auto-error-fix"]


class Registration(BaseModel):
    id: str = Field(pattern=r"^[0-9a-f]{32}$")
    key: str = Field(min_length=32, max_length=128)
    project: str = Field(min_length=1, max_length=200)
    workspace: str = Field(min_length=1, max_length=2000)
    label: str = Field(min_length=1, max_length=200)
    protocol_version: int = Field(default=1, ge=1, le=2)
    capabilities: list[Capability] = Field(default_factory=list, max_length=3)


class ClientKey(BaseModel):
    key: str = Field(min_length=32, max_length=128)


class TaskRequest(BaseModel):
    agent_id: str = Field(pattern=r"^[0-9a-f]{32}$")
    task: str = Field(min_length=1, max_length=50000)
    mode: Literal["implementation", "harness", "change"] = "harness"
    doc_refs: list[str] = Field(default_factory=list, max_length=20)
    source_run_id: str = Field(default="", max_length=64)
    required_capabilities: list[Capability] = Field(default_factory=list, max_length=3)

    @field_validator("task")
    @classmethod
    def nonblank(cls, value):
        if not value.strip():
            raise ValueError("요구사항을 입력하세요")
        return value.strip()

    @field_validator("doc_refs")
    @classmethod
    def clean_doc_refs(cls, value):
        out = []
        for item in value or []:
            text = str(item).strip()
            if text and len(text) <= 1000 and text not in out:
                out.append(text)
        return out[:20]


class FileChangeReport(BaseModel):
    path: str = Field(min_length=1, max_length=500)
    action: Literal["created", "modified", "deleted", "moved"] = "modified"
    added: int = Field(default=0, ge=0)
    removed: int = Field(default=0, ge=0)
    diff: str = Field(default="", max_length=60000)
    content: str = Field(default="", max_length=60000)


class TestResultReport(BaseModel):
    kind: Optional[Literal["test", "build", "smoke", "static"]] = None
    command: str = Field(default="", max_length=500)
    passed: bool = False
    output: str = Field(default="", max_length=8000)


class ExecutionReport(BaseModel):
    summary: str = Field(default="", max_length=12000)
    steps: int = Field(default=0, ge=0)
    duration_sec: float = Field(default=0.0, ge=0)
    outcome: str = Field(default="", max_length=64)
    verification_status: Optional[Literal["passed", "failed", "not_run"]] = None
    changed_files: list[FileChangeReport] = Field(default_factory=list, max_length=100)
    test_results: list[TestResultReport] = Field(default_factory=list, max_length=30)
    tool_logs: list[str] = Field(default_factory=list, max_length=120)
    docs_used: list[dict[str, Any]] = Field(default_factory=list, max_length=30)


class ExecutionKey(ClientKey):
    lease_token: str = Field(pattern=r"^[0-9a-f]{32}$")


class TaskUpdate(ExecutionKey):
    status: Literal["running", "completed", "rejected", "failed", "cancelled"]
    detail: str = Field(default="", max_length=2000)
    report: Optional[ExecutionReport] = None


class TaskControl(BaseModel):
    attempt: int = Field(ge=0)
    previous_execution_stopped: bool = False


class ResumeRequest(TaskControl):
    agent_id: str = Field(pattern=r"^[0-9a-f]{32}$")


def create_router():
    router = APIRouter(prefix="/api/remote/work", tags=["remote-work"])
    agents, tasks, lock = {}, {}, threading.Lock()

    def digest(key):
        return hashlib.sha256(key.encode()).hexdigest()

    def authorize(agent_id, key):
        agent = agents.get(agent_id)
        if not agent or not hmac.compare_digest(agent["key_hash"], digest(key)):
            raise HTTPException(403, "다른 IDE 세션의 작업을 가져올 수 없습니다")
        return agent

    def public(task):
        return deepcopy({k: v for k, v in task.items() if k != "lease_token"})

    def get(task_id):
        if task_id not in tasks:
            raise HTTPException(404, "작업 기록이 없습니다. 서버 재시작 시 초기화됩니다.")
        return tasks[task_id]

    def expire():
        now = time.time()
        for task in tasks.values():
            state = task["status"]
            if state in {"offered", "running", "cancel_requested"}:
                stale = now - task["last_response_at"] >= _lease()
            elif state == "pending":
                stale = now - agents.get(task["agent_id"], {}).get("last_seen", 0) >= _lease()
            else:
                continue
            if stale:
                task.update(status="disconnected", previous_status=state, disconnected_at=now, updated_at=now,
                            detail=f"{_lease()}초 이상 작업 응답이 없습니다. 자동 재실행하지 않습니다. 이전 실행을 중단·확인한 뒤 재개하거나 취소하세요.")

    def execution(task_id, data):
        task = get(task_id)
        authorize(task["agent_id"], data.key)
        if not hmac.compare_digest(task.get("lease_token", ""), data.lease_token):
            raise HTTPException(409, "이전 실행 회차입니다. 현재 작업을 갱신하거나 다시 실행할 수 없습니다.")
        return task

    def online_agent(agent_id):
        agent = agents.get(agent_id)
        if not agent or time.time() - agent["last_seen"] >= 60:
            raise HTTPException(409, "대상 IDE가 오프라인입니다. 원격 PC에서 프로젝트와 Yang Coding을 여세요.")
        if agent["protocol_version"] < 2:
            raise HTTPException(409, "연결 복구를 지원하는 최신 IDE 플러그인이 필요합니다.")
        return agent

    def require_capabilities(agent, required):
        if not set(required).issubset(agent.get("capabilities", [])):
            raise HTTPException(409, "이 작업에는 설치 승인·프로젝트 생성·오류 수정을 지원하는 최신 IDE 플러그인이 필요합니다. 플러그인을 업데이트하세요.")

    @router.post("/agents")
    def register(data: Registration):
        with lock:
            expire()
            if data.id in agents:
                old = authorize(data.id, data.key)
                if (old["project"], old["workspace"]) != (data.project, data.workspace):
                    raise HTTPException(409, "IDE 세션의 대상 프로젝트가 변경되었습니다")
            # Expire disconnected clients; pending work is not reassigned to another PC.
            for key in list(agents):
                if time.time() - agents[key]["last_seen"] > 86400:
                    del agents[key]
            if len(agents) >= 100 and data.id not in agents:
                raise HTTPException(429, "등록된 IDE가 너무 많습니다")
            agents[data.id] = {**data.model_dump(exclude={"key"}), "key_hash": digest(data.key), "last_seen": time.time()}
        return {"id": data.id}

    @router.get("/agents")
    def list_agents():
        with lock:
            expire()
            return {"agents": [{**{k: v for k, v in a.items() if k != "key_hash"}, "online": time.time() - a["last_seen"] < 60}
                               for a in agents.values()]}

    @router.post("/tasks", status_code=202)
    def submit(data: TaskRequest):
        with lock:
            expire()
            agent = online_agent(data.agent_id)
            require_capabilities(agent, data.required_capabilities)
            for key in list(tasks):
                if len(tasks) < 100:
                    break
                if tasks[key]["status"] in TERMINAL and tasks[key]["stopped_confirmed"]:
                    del tasks[key]
            if len(tasks) >= 100:
                raise HTTPException(429, "작업 대기열이 가득 찼습니다")
            job = {"id": uuid.uuid4().hex, **data.model_dump(), "status": "pending", "detail": "원격 IDE 수신 대기",
                   "project": agent["project"], "workspace": agent["workspace"], "attempt": 0,
                   "created_at": time.time(), "updated_at": time.time(), "last_response_at": None,
                   "stopped_confirmed": True, "lease_token": "", "report": None}
            tasks[job["id"]] = job
            return public(job)

    @router.get("/tasks")
    def list_tasks(project: str = "", limit: int = 20):
        return {"tasks": snapshot_tasks(project, limit)}

    def snapshot_tasks(project: str = "", limit: int = 20):
        with lock:
            expire()
            items = sorted(tasks.values(), key=lambda t: t.get("updated_at", 0), reverse=True)
            if project.strip():
                want = project.strip().lower()
                items = [t for t in items if str(t.get("project", "")).lower() == want]
            return [public(t) for t in items[: max(1, min(limit, 50))]]

    router.snapshot_tasks = snapshot_tasks  # type: ignore[attr-defined]

    @router.post("/agents/{agent_id}/claim")
    def claim(agent_id: str, data: ClientKey):
        with lock:
            expire()
            authorize(agent_id, data.key)
            online_agent(agent_id)
            if any(t["agent_id"] == agent_id and t["status"] in {"offered", "running", "cancel_requested"} for t in tasks.values()):
                return {"task": None}
            for task in tasks.values():
                if task["agent_id"] == agent_id and task["status"] == "pending":
                    require_capabilities(agents[agent_id], task.get("required_capabilities", []))
                    task.update(status="offered", detail="원격 IDE에서 작업 내용 확인 중", lease_token=uuid.uuid4().hex,
                                last_response_at=time.time(), updated_at=time.time(), stopped_confirmed=False)
                    return {"task": deepcopy(task)}
            return {"task": None}

    @router.get("/tasks/{task_id}")
    def get_task(task_id: str):
        with lock:
            expire()
            return public(get(task_id))

    @router.post("/tasks/{task_id}/heartbeat")
    def heartbeat(task_id: str, data: ExecutionKey):
        with lock:
            expire()
            task = execution(task_id, data)
            task["last_response_at"] = time.time()
            return {"status": task["status"], "should_stop": task["status"] not in {"offered", "running"}}

    @router.post("/tasks/{task_id}/cancel")
    def cancel(task_id: str, data: TaskControl):
        with lock:
            expire()
            task = get(task_id)
            if task["attempt"] != data.attempt:
                raise HTTPException(409, "실행 회차가 변경되었습니다. 최신 상태를 확인하세요.")
            if task["status"] not in TERMINAL:
                confirmed = task["status"] == "pending" or data.previous_execution_stopped
                task.update(status="cancelled" if confirmed else "cancel_requested", updated_at=time.time(),
                            detail="실행 전 취소 또는 사용자의 중단 확인으로 취소를 확정했습니다." if confirmed else "IDE에 중단을 요청했습니다. 중단 확인 전에는 실행이 계속될 수 있습니다.")
                if confirmed:
                    task.update(stopped_confirmed=True, lease_token="")
            return public(task)

    @router.post("/tasks/{task_id}/resume")
    def resume(task_id: str, data: ResumeRequest):
        with lock:
            expire()
            task = get(task_id)
            if task["attempt"] != data.attempt or task["status"] not in {"disconnected", "cancelled", "failed"}:
                raise HTTPException(409, "재개할 수 없는 상태이거나 이미 재개한 작업입니다.")
            if not data.previous_execution_stopped:
                raise HTTPException(409, "이전 IDE 실행과 하위 명령이 중단되었는지 먼저 확인하세요.")
            agent = online_agent(data.agent_id)
            require_capabilities(agent, task.get("required_capabilities", []))
            if (agent["project"], agent["workspace"]) != (task["project"], task["workspace"]):
                raise HTTPException(409, "재개는 동일한 프로젝트·폴더의 IDE에서만 가능합니다.")
            task.update(agent_id=data.agent_id, status="pending", attempt=task["attempt"] + 1, lease_token="",
                        last_response_at=None, updated_at=time.time(), stopped_confirmed=True,
                        detail="사용자가 명시적으로 재개했습니다. 기존 변경과 하네스 진행률을 확인한 뒤 이어서 수행합니다.")
            return public(task)

    @router.post("/tasks/{task_id}")
    def update(task_id: str, data: TaskUpdate):
        with lock:
            expire()
            task = execution(task_id, data)
            allowed = {"offered": {"running", "rejected", "failed", "cancelled"}, "running": {"running", "completed", "failed", "cancelled"},
                       "cancel_requested": {"cancelled"}, "disconnected": {"cancelled"}}
            if task["status"] == data.status and task["status"] in TERMINAL:
                if data.report is not None:
                    task["report"] = data.report.model_dump()
                return public(task)
            if data.status not in allowed.get(task["status"], set()):
                raise HTTPException(409, "이미 처리되었거나 올바르지 않은 상태 변경입니다")
            patch = {"status": data.status, "detail": data.detail, "last_response_at": time.time(), "updated_at": time.time(),
                     "stopped_confirmed": data.status in TERMINAL}
            if data.report is not None:
                patch["report"] = data.report.model_dump()
            task.update(patch)
            return public(task)

    return router
