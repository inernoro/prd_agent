"""One-use MAP authorizations. Only non-secret execution receipts survive a worker recycle."""
import asyncio
import hashlib
import hmac
import importlib.metadata
import json
import re
import socket
import time
import uuid
from contextlib import aclosing
from dataclasses import dataclass
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from pydantic import ConfigDict, Field, SecretStr, model_validator

from . import project_drafts as drafts
from .schemas import SidecarEvent, SidecarRunRequest


def provider_failure(status: int, detail: str = "") -> SidecarEvent:
    """Classify only SDK-reported failures. Never relay provider text, keys or endpoint URLs."""
    if status in (409, 429) and "[gateway_runtime_grant_exhausted]" in detail.lower():
        return SidecarEvent(type="error", error_code="gateway_runtime_grant_exhausted",
                            message="本轮授权次数已用完，请核对草稿后在原对话发送新要求。")
    if status == 403 and "[project_upstream_key_limit_exceeded]" in detail:
        code, message = "key_limit_exceeded", "上游密钥已达到额度上限，请管理员检查该线路的额度后重试。"
    elif status == 402 and "[project_upstream_output_budget_exceeded]" in detail:
        code, message = "output_budget_exceeded", "单次输出的预估费用超出上游可用额度，请管理员检查输出上限和余额。"
    elif status == 402:
        code, message = "payment_required", "上游拒绝了本次计费请求，请管理员核对余额和可用额度后重试。"
    elif status in (401, 403):
        code, message = "unauthorized", "模型服务授权未通过，请管理员检查项目连接和访问权限后重试。"
    elif status == 429:
        code, message = "rate_limited", "模型服务暂时限流，请稍后再试。"
    elif status in (400, 422):
        code, message = "request_rejected", "模型服务未接受本次请求，请检查所选模型是否支持本次操作。"
    else:
        code, message = "unavailable", "模型服务暂时不可用，请稍后再试或更换模型。"
    return SidecarEvent(type="error", error_code="project_upstream_" + code, message=message)


class Prepared(drafts.Binding):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    executor: Literal["codex", "claude"]
    messageHash: str = Field(pattern=r"^[a-f0-9]{64}$")
    model: str = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$")
    baseUrl: str = Field(max_length=500)
    apiKey: SecretStr = Field(exclude=True, repr=False)
    appCaller: str | None = Field(None, pattern=r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$")

    @model_validator(mode="after")
    def check_upstream(self):
        url = urlsplit(self.baseUrl)
        secret = self.apiKey.get_secret_value()
        if ((url.scheme != "https" and not (url.scheme == "http" and url.hostname in {"127.0.0.1", "::1"}))
                or not url.hostname or url.username is not None
                or url.query or url.fragment or "\\" in self.baseUrl or not secret.strip()
                or any(ord(c) < 33 for c in self.baseUrl + secret)):
            raise ValueError("网关授权配置无效。")
        return self


@dataclass
class Ticket:
    request: Prepared
    execution_id: str
    expires: float


# One dedicated worker per persistent volume, with the standard single uvicorn event loop.
_pending: dict[str, Ticket] = {}
_active: set[str] = set()
TTL_SECONDS = 180


def _receipt_path(scope):
    return drafts.volume() / ".cds-projects" / (scope + ".execution")


def _container():
    # Docker's own hostname/hosts bind mounts change on recreation, not process restart.
    name = socket.gethostname()
    if re.fullmatch(r"[a-f0-9]{12}|[a-f0-9]{64}", name):
        return name[:12]
    parts = [name]
    for file in ("/etc/hostname", "/etc/hosts"):
        try:
            stat = Path(file).stat()
            parts.append(f"{stat.st_dev}-{stat.st_ino}")
        except OSError:
            pass
    return hashlib.sha256("|".join(parts).encode()).hexdigest()[:16]


def _write(ticket, status):
    b = ticket.request
    evidence = {"executor": b.executor, "model": b.model, "messageHash": b.messageHash,
                "executionId": ticket.execution_id, "executionStatus": status}
    try:
        package = "openai-codex-cli-bin" if b.executor == "codex" else "claude-agent-sdk"
        evidence["sdkVersion"] = importlib.metadata.version(package)
    except importlib.metadata.PackageNotFoundError:
        pass
    drafts.save(_receipt_path(b.scope), json.dumps(evidence).encode())


def busy(scope):
    return scope in _active or scope in _pending


def receipt(scope):
    path = _receipt_path(scope)  # volume() rejects absent/fake mounts
    data = json.loads(path.read_bytes()) if path.exists() else {}
    if data.get("executionStatus") == "running" and not busy(scope):
        data["executionStatus"] = "failed"
    return {**data, "container": _container(), "volumeMounted": True,
            "poolBusy": bool(_active or _pending)}


def _expire(scope, execution_id):
    if scope in _pending and _pending[scope].execution_id == execution_id:
        del _pending[scope]


def prepare(binding: Prepared):
    scope = binding.scope
    if busy(scope):
        raise ValueError("已有修改在等待或执行。")
    drafts.register(binding)
    ticket = Ticket(binding, uuid.uuid4().hex, time.monotonic() + TTL_SECONDS)
    _write(ticket, "running")
    _pending[scope] = ticket
    # Do not retain a key in a callback closure once its ticket has been consumed.
    asyncio.get_running_loop().call_later(TTL_SECONDS, _expire, scope, ticket.execution_id)
    return {"executor": binding.executor, "model": binding.model,
            "executionId": ticket.execution_id, "messageHash": binding.messageHash}


def _take(req):
    scope = req.project_workspace_key
    if scope in _active:
        raise ValueError("已有修改在执行。")
    ticket = _pending.get(scope)
    if ticket is None:
        if _receipt_path(scope).exists():
            raise ValueError("本轮授权已用完或已过期。")
        return None  # Existing bind-only sessions from before native execution.
    b = ticket.request
    if (b.session != req.map_session_id or b.repository != req.git_repository or b.branch != req.git_ref
            or not req.messages or req.messages[-1].role != "user" or not req.messages[-1].content.strip()
            or ticket.expires <= time.monotonic()
            or not hmac.compare_digest(hashlib.sha256(req.messages[-1].content.encode()).hexdigest(), b.messageHash)):
        raise ValueError("本轮授权与消息不符。")
    return _pending.pop(scope)


async def run(req: SidecarRunRequest, cancel_event: asyncio.Event):
    from .official_agent_sdk import run_official_agent
    from .codex_app_server import run_codex

    try:
        if not drafts.attach(req):
            raise ValueError("未配置项目专用池。")
        ticket = _take(req)
    except (OSError, ValueError):
        yield SidecarEvent(type="error", error_code="project_turn_not_authorized",
                           message="本次修改未获授权，或项目连接已变更。请回到原对话重新发送。")
        return

    scope = req.project_workspace_key
    _active.add(scope)
    terminal = False
    try:
        if ticket:
            b = ticket.request
            req = req.model_copy(update={"profile": None, "model": b.model,
                                         "app_caller_code": b.appCaller or "open-api.proxy::chat",
                                         "base_url": b.baseUrl.rstrip("/"), "api_key": b.apiKey.get_secret_value(),
                                         "protocol": "responses" if b.executor == "codex" else "anthropic"})
        else:
            req = req.model_copy(update={"app_caller_code": None})
        execute = run_codex if ticket and ticket.request.executor == "codex" else run_official_agent
        async with aclosing(execute(req, cancel_event=cancel_event)) as stream:
            async for event in stream:
                if event.type in ("done", "error"):
                    if cancel_event.is_set():
                        event = SidecarEvent(type="error", error_code="cancelled", message="已停止本次修改。")
                    if ticket:
                        _write(ticket, "completed" if event.type == "done" else "failed")
                    terminal = True
                    yield event
                    return
                yield event
        raise RuntimeError("执行器未返回结果。")
    except Exception:
        # SDK errors may include provider response data. Never log or relay exception text.
        if ticket and not terminal:
            _write(ticket, "failed")
            terminal = True
        yield SidecarEvent(type="error", error_code="project_execution_failed",
                           message="本次执行未完成，请刷新查看已保留的草稿后重试。")
    finally:
        _active.discard(scope)
        if ticket and not terminal:
            _write(ticket, "failed")
