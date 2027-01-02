#!/usr/bin/env python3
"""
cdscli — CDS 管理 CLI (MVP)

为 AI agent 封装 CDS REST API，避免在 bash 里手写 curl 的典型坑：
  - 嵌套 JSON 转义（container-exec body 里带 curl 命令）
  - Bash 工具调用之间 shell 变量丢失（token 失效 → 401）
  - SSE 流解析（self-update、deploy 输出要逐行拆）
  - 多端点组合场景（诊断 = 状态+日志+env+history 四次 GET）

用法:
  cdscli <command> [subcommand] [args] [flags]
  cdscli --help

凭据来源（按优先级）:
  1. 当前进程显式传入的 CDS_HOST / CDS_PROJECT_KEY / AI_ACCESS_KEY
  2. 当前 Git 仓库已核实的用户目录设备连接或旧版 .cds/credentials.json
  3. 旧版 shell 环境变量（仅兼容，不再由 CLI 默认写入）
  MAP_AI_USER       (可选) 后端 API 认证的 X-AI-Impersonate

输出模式:
  默认 JSON (stdout: {ok, data|error})，方便 AI agent jq / python -c 解析
  --human 输出人读表格
  --trace <id> 跟踪 ID 透传到每条 log 行（默认随机 8 hex）

退出码:
  0 成功; 1 用户错误 (参数 / 网络); 2 CDS 返回 4xx; 3 CDS 返回 5xx
"""
from __future__ import annotations
import argparse
import base64
import concurrent.futures
import contextlib
import hashlib
import getpass
import http.cookiejar
import html
import io
import http.client  # noqa: F401  -- 用于 IncompleteRead 类型捕获
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import math
import os
import pathlib
import re
import secrets
import shlex
import shutil
import socket
import subprocess
import sys
import time
import tempfile
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
import zipfile
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any, NoReturn, Optional

VERSION = "0.27.58"  # ← bundled cli 变更时 bump；服务端自动读这一行

CDS_SKILLS = ("cds", "cds-design", "cds-build", "cds-project-scan", "cds-deploy-pipeline", "cds-release", "preview-url")

# 页面批准换来的一次性建项目授权。写进凭据文件的 bootstrapSource，用来把它和
# `init --yes` 迁移进来的静态 / 全权 key 区分开——两者存在同一个字段里，值也可能
# 一模一样，但建项目拿不到新钥匙时的正确反应相反（前者是死局，后者完全正常）。
BOOTSTRAP_SOURCE_PAGE_APPROVAL = "page-approval"
_TRACE_ID: str = ""
_HUMAN: bool = False
_LOAD_NOTICES: list[dict[str, Any]] = []
_DRIFT_WARNED: bool = False  # 全进程只提示一次，避免每个请求都刷
_AGENT_SESSION_ID: str = os.environ.get("CDS_AGENT_SESSION_ID", "").strip() or f"cdscli_{secrets.token_hex(8)}"
_GENERIC_WORKSPACE_SLUGS = {
    "workspace",
    "cursor-workspace",
    "codex-workspace",
    "project",
    "repo",
    "repository",
    "source",
    "src",
    "app",
}
_DNS_LABEL_MAX_LENGTH = 63
_PREVIEW_SLUG_HASH_LENGTH = 8
_LOCAL_CREDENTIALS_RELATIVE_PATH = os.path.join(".cds", "credentials.json")
_AUTH_ENV_KEYS = ("CDS_HOST", "CDS_PROJECT_ID", "CDS_PROJECT_KEY", "AI_ACCESS_KEY")
_EXPLICIT_CREDENTIAL_ENV = {key: os.environ.get(key, "").strip() for key in _AUTH_ENV_KEYS}


def _is_git_workspace(directory: str | Path) -> bool:
    # Sandboxes may mount an empty, read-only .git at the current or a parent directory.
    marker = Path(directory) / ".git"
    return marker.is_file() or (marker / "HEAD").is_file()


def _workspace_root(start: str | None = None) -> str:
    """返回当前项目根目录；不在 git 仓库时退回当前目录。"""
    cwd = os.path.abspath(start or os.getcwd())
    candidate = cwd
    while True:
        if _is_git_workspace(candidate):
            return candidate
        parent = os.path.dirname(candidate)
        if parent == candidate:
            return cwd
        candidate = parent


def _credentials_path(start: str | None = None) -> str:
    return os.path.join(_workspace_root(start), _LOCAL_CREDENTIALS_RELATIVE_PATH)


def _exclude_local_path(root: str, marker: str) -> None:
    """在本地 git exclude 中隐藏运行文件，不修改受版本控制的 .gitignore。"""
    try:
        exclude_path = subprocess.check_output(
            ["git", "-C", root, "rev-parse", "--git-path", "info/exclude"],
            text=True,
            stderr=subprocess.DEVNULL,
        ).strip()
    except (subprocess.CalledProcessError, FileNotFoundError):
        return
    if not os.path.isabs(exclude_path):
        exclude_path = os.path.join(root, exclude_path)
    os.makedirs(os.path.dirname(exclude_path), exist_ok=True)
    existing = ""
    try:
        with open(exclude_path, "r", encoding="utf-8") as f:
            existing = f.read()
    except FileNotFoundError:
        pass
    if marker not in {line.strip() for line in existing.splitlines()}:
        with open(exclude_path, "a", encoding="utf-8") as f:
            if existing and not existing.endswith("\n"):
                f.write("\n")
            f.write(marker + "\n")


def _exclude_local_credentials(root: str) -> None:
    _exclude_local_path(root, "/.cds/credentials.json")


def _repository_identity(raw: str) -> str:
    """仅保存仓库位置，不保留用户名、口令、查询或片段。"""
    raw = raw.strip()
    scp = re.fullmatch(r"git@([a-zA-Z0-9.-]+):([^\s?#]+)", raw)
    try:
        url = urllib.parse.urlparse(raw if "://" in raw else "https://" + raw)
        host, path = (scp.group(1), scp.group(2)) if scp else (url.hostname or "", url.path)
        if not scp and url.port and (url.scheme, url.port) not in (("http", 80), ("https", 443), ("ssh", 22)):
            host += ":" + str(url.port)
        path = path.strip("/")
        if path.lower().endswith(".git"):
            path = path[:-4]
        if host.lower() == "github.com":
            path = path.lower()
        return host.lower() + "/" + path if host and path else ""
    except ValueError:
        return ""


def _repository_target(raw: str) -> str:
    """Strict counterpart of bootstrapRepository. Never use slugs or local directory names."""
    if not isinstance(raw, str) or not raw.strip():
        return ""
    try:
        if not re.fullmatch(r"git@[a-zA-Z0-9.-]+:[^\s?#]+", raw):
            url = urllib.parse.urlsplit(raw)
            if url.scheme not in ("https", "http", "ssh") or not url.hostname:
                return ""
        identity = _repository_identity(raw)
        host, _, path = identity.partition("/")
        if (not host or not path or re.search(r"[%\\\s]", path)
                or any(part in ("", ".", "..") for part in path.split("/"))
                or (host == "github.com" and not re.fullmatch(r"[a-z0-9_.-]+/[a-z0-9_.-]+", path))):
            return ""
        return identity
    except ValueError:
        return ""


def _project_repository(project: dict[str, Any]) -> str:
    url = project.get("gitRepoUrl")
    full = project.get("githubRepoFullName")
    declared = _repository_target("https://github.com/" + full) if isinstance(full, str) else ""
    if not url:
        return declared
    # Stored CDS clone URLs can omit the scheme. Do not extend this to
    # a local Git origin: "folder/repo" could just be a relative path.
    if isinstance(url, str) and re.fullmatch(r"[A-Za-z0-9.-]+(?::[0-9]+)?/[^\s?#]+", url.strip()):
        url = "https://" + url.strip()
    actual = _repository_target(url)
    return "" if full and declared != actual else actual


def _safe_repository_url(raw: str) -> str:
    if re.fullmatch(r"git@([a-zA-Z0-9.-]+):([^\s?#]+)", raw):
        return raw
    try:
        url = urllib.parse.urlsplit(raw)
        if url.scheme not in ("http", "https", "ssh") or not url.hostname:
            return raw
        netloc = url.hostname + (":" + str(url.port) if url.port else "")
        if url.scheme == "ssh":
            netloc = "git@" + netloc
        return urllib.parse.urlunsplit((url.scheme, netloc, url.path, "", ""))
    except ValueError:
        return raw


def _origin_repository() -> str:
    result = subprocess.run(["git", "remote", "get-url", "origin"], cwd=_workspace_root(),
                            capture_output=True, text=True)
    return result.stdout.strip() if result.returncode == 0 else ""


_CONNECTION_FIELDS = ("version", "host", "projectId", "repository", "projectName", "projectSlug", "creationName", "creationSlug")


def _connection_context() -> dict[str, Any]:
    try:
        value = json.loads(Path(_workspace_root(), ".cds", "connection.json").read_text())
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_private_json(target: str, payload: dict[str, Any]) -> None:
    """创建即0600；写入中断不留含秘密的临时碎片。"""
    os.makedirs(os.path.dirname(target), exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=os.path.basename(target) + ".", suffix=".tmp", dir=os.path.dirname(target))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(temporary, target)
    finally:
        try: os.unlink(temporary)
        except FileNotFoundError: pass


def _save_local_credentials(*, host: str, project_id: str | None = None,
                            project_key: str | None = None,
                            bootstrap_key: str | None = None,
                            bootstrap_source: str | None = None,
                            repository: str | None = None,
                            project_name: str | None = None, project_slug: str | None = None) -> str:
    """原子写入当前项目凭据；不打印密钥，不修改 shell profile。

    `bootstrap_source` 记这把 bootstrapKey 的来源。`init --yes` 也会把一把静态或
    全权 AI_ACCESS_KEY 存进同一个字段，光靠「字段名 + 值相等」分不出它和页面批准
    换来的一次性钥匙——而两者在建项目时的正确反应相反。所以来源要跟着值一起存。
    """
    root = _workspace_root()
    target = _credentials_path(root)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    payload: dict[str, Any] = {
        "version": 1,
        "host": host.rstrip("/"),
    }
    if project_id:
        payload["projectId"] = project_id
    if project_key:
        payload["projectKey"] = project_key
    if bootstrap_key:
        payload["bootstrapKey"] = bootstrap_key
        if bootstrap_source:
            payload["bootstrapSource"] = bootstrap_source
    # 替换旧凭据指针前，分别保留两个实例的独立授权。
    _archive_instance_credentials(_read_local_credentials_file())
    _archive_instance_credentials(payload)
    _exclude_local_credentials(root)
    _exclude_local_path(root, "/.cds/*.tmp")
    _write_private_json(target, payload)
    if project_id:
        # 无密钥的定位信息独立保存；丢失密钥时仍回到原项目，不再创建副本。
        previous_context = _connection_context()
        if previous_context.get("projectId") != project_id:
            previous_context = {}
        context = {"version": 1, "host": host.rstrip("/"), "projectId": project_id,
                   "repository": _repository_identity(repository or _origin_repository()),
                   "projectName": project_name or previous_context.get("projectName"),
                   "projectSlug": project_slug or previous_context.get("projectSlug"),
                   "creationName": previous_context.get("creationName") or previous_context.get("projectName") or project_name,
                   "creationSlug": previous_context.get("creationSlug") or previous_context.get("projectSlug") or project_slug}
        context_path = os.path.join(root, ".cds", "connection.json")
        with open(context_path + ".tmp", "w", encoding="utf-8") as f:
            json.dump(context, f, ensure_ascii=False, indent=2)
        os.chmod(context_path + ".tmp", 0o600)
        os.replace(context_path + ".tmp", context_path)
        # Creation and key delivery can both succeed before a later check fails.
        # Preserve matching creation metadata alongside this host's credentials.
        _archive_instance_credentials({**payload, **context})
        _exclude_local_path(root, "/.cds/connection.json")
    return target


def _load_local_credentials() -> dict[str, Any]:
    """读取当前项目凭据并注入当前 cdscli 进程，不影响父进程或系统环境。"""
    payload = _read_local_credentials_file()
    host = str(payload.get("host") or "").strip()
    project_id = str(payload.get("projectId") or "").strip()
    project_key = str(payload.get("projectKey") or "").strip()
    bootstrap_key = str(payload.get("bootstrapKey") or "").strip()
    if host:
        os.environ.setdefault("CDS_HOST", host)
    if project_id:
        os.environ.setdefault("CDS_PROJECT_ID", project_id)
    if project_key:
        os.environ.setdefault("CDS_PROJECT_KEY", project_key)
    elif bootstrap_key:
        os.environ.setdefault("AI_ACCESS_KEY", bootstrap_key)
    return payload


# ── HTTP helpers ───────────────────────────────────────────────────

def _with_cds_scheme(host: str) -> str:
    if "://" not in host:
        # 本机/localhost/IP 默认 http(无 TLS),公网域名默认 https
        # 用户可以显式 export CDS_HOST=http://xxx 或 https://xxx 覆盖。
        is_local = (
            host.startswith("localhost")
            or host.startswith("127.")
            or host.startswith("0.0.0.0")
            or host.startswith("[::1]")
            or host.startswith("192.168.")
            or host.startswith("10.")
            or host.startswith("172.")
        )
        host = ("http://" if is_local else "https://") + host
    return host


def _cds_base() -> str:
    host = os.environ.get("CDS_HOST", "").strip()
    if not host:
        # 新机器上照着签发页跑完 `identity save --host ...` 之后，CDS_HOST 通常
        # 仍然没设。save 时已经把主机记进了用户级凭证档，这里回退用它 ——
        # 否则那条一次性命令跑成功了，下一条命令还是「CDS_HOST 未设置」。
        host = _default_user_credential_host()
    if not host:
        die("CDS_HOST 未设置。请 export CDS_HOST=cds.miduo.org，"
            "或先跑一次 `cdscli identity save --host <CDS 主机>`", code=1)
    host = _with_cds_scheme(host)
    try:
        parsed = urllib.parse.urlsplit(host)
        if (parsed.scheme not in ("http", "https") or not parsed.hostname
                or parsed.username is not None or parsed.password is not None):
            raise ValueError("invalid CDS host")
        parsed.port  # Reject malformed or out-of-range ports before opening a URL.
    except ValueError:
        die("CDS_HOST 必须使用有效的 HTTP/HTTPS 主机地址，且不能包含用户名或密码。", code=1)
    return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, parsed.path, parsed.query, parsed.fragment)).rstrip("/")


def _safe_identity_env(*names: str, max_length: int) -> str:
    for name in names:
        value = os.environ.get(name, "").strip()
        if not value:
            continue
        if len(value) > max_length or any(ord(char) < 32 or ord(char) == 127 for char in value):
            return ""
        return value
    return ""


def _agent_identity_headers() -> dict[str, str]:
    headers = {"X-CDS-Agent-Session-Id": _AGENT_SESSION_ID}
    candidates = (
        ("X-Codex-Thread-Id", ("CODEX_THREAD_ID", "CODEX_SESSION_ID"), 128),
        ("X-Codex-Turn-Id", ("CODEX_TURN_ID",), 128),
        ("X-CDS-Skill-Name", ("CDS_SKILL_NAME", "CODEX_SKILL_NAME"), 80),
        ("X-CDS-Skill-Version", ("CDS_SKILL_VERSION", "CODEX_SKILL_VERSION"), 40),
        ("X-CDS-Operation-Reason", ("CDS_OPERATION_REASON", "CODEX_OPERATION_REASON"), 300),
    )
    for header, env_names, max_length in candidates:
        value = _safe_identity_env(*env_names, max_length=max_length)
        if value:
            headers[header] = value
    return headers


_CLI_USER_AGENT = "curl/8.5.0"


def _auth_headers() -> dict[str, str]:
    # Cloudflare bans the default `Python-urllib/3.x` UA with error 1010
    # (browser_signature_banned). Present a curl-like UA so CF lets us
    # through — this is exactly the kind of platform-edge-case the CLI
    # centralizes so every caller benefits from the fix.
    h: dict[str, str] = {"User-Agent": _CLI_USER_AGENT, **_agent_identity_headers()}
    pk = os.environ.get("CDS_PROJECT_KEY", "").strip()
    if pk:
        h["X-AI-Access-Key"] = pk
        return h
    ak = os.environ.get("AI_ACCESS_KEY", "").strip()
    if ak:
        h["X-AI-Access-Key"] = ak
        return h
    # No auth available — caller will hit 401 on protected endpoints.
    return h


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _request(method: str, path: str, body: Any = None, timeout: float = 15,
             extra_headers: dict[str, str] | None = None,
             fatal_network_errors: bool = True,
             follow_redirects: bool = True, *, public_setup: bool = False) -> tuple[int, Any, dict[str, str]]:
    """Low-level HTTP: returns (status, parsed_json_or_text, headers).

    每个请求都带 X-CdsCli-Version 头，服务端如响应 X-Cds-Cli-Latest 就
    做一次 stderr 提示（整进程最多一次，避免刷屏）。用户可 export
    CDSCLI_NO_DRIFT_CHECK=1 关闭提示。
    """
    url = _cds_base() + path
    headers = {
        "Accept": "application/json",
        "X-CdsCli-Version": VERSION,
        **({"User-Agent": _CLI_USER_AGENT} if public_setup else _auth_headers()),
    }
    if extra_headers:
        headers.update(extra_headers)
    data: bytes | None = None
    if isinstance(body, bytes):
        data = body
    elif body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, method=method, data=data, headers=headers)
    try:
        open_request = urllib.request.urlopen if follow_redirects else urllib.request.build_opener(_NoRedirectHandler()).open
        with open_request(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            parsed: Any = raw
            try:
                parsed = json.loads(raw)
            except (json.JSONDecodeError, ValueError):
                pass
            _maybe_warn_version_drift(dict(resp.headers))
            return resp.status, parsed, dict(resp.headers)
    except urllib.error.HTTPError as e:
        try:
            raw = e.read().decode("utf-8", errors="replace")
        except (http.client.HTTPException, OSError):
            if fatal_network_errors:
                raise
            # 401/403 的正文即使截断也要保留鉴权结果，避免被误判成断线。
            return e.code, None, dict(e.headers or {})
        # 仅工单链路。须在 JSON 解析前区分零字节响应和合法 JSON 空字符串。
        # 代理返回空白 400 无法证明 CDS 收到、拒绝或执行了申请。
        if (not fatal_network_errors and not follow_redirects and e.code == 400 and not raw
                and (path == _OPERATOR_BASE + "/request" or path.startswith(_OPERATOR_BASE + "/requests/"))):
            headers = {k.lower(): v for k, v in (e.headers or {}).items()}
            if (headers.get("server", "").strip().lower() == "envoy"
                    and "json" not in headers.get("content-type", "").lower()
                    and not any(k.startswith("x-cds") for k in headers)):
                return 0, {"error": "gateway_empty_400"}, dict(e.headers or {})
        parsed = raw
        try:
            parsed = json.loads(raw)
        except (json.JSONDecodeError, ValueError):
            pass
        _maybe_warn_version_drift(dict(e.headers or {}))
        return e.code, parsed, dict(e.headers or {})
    except urllib.error.URLError as e:
        if not fatal_network_errors:
            transient = (isinstance(e.reason, (ConnectionError, TimeoutError))
                         or isinstance(e.reason, socket.gaierror) and e.reason.errno == socket.EAI_AGAIN)
            return 0, {"error": "network_error", "message": str(e.reason), "transient": transient}, {}
        die(f"网络错误: {e.reason} (host={url})", code=1)
    except (TimeoutError, socket.timeout):
        if not fatal_network_errors:
            return 0, {"error": "timeout", "message": f"timeout={timeout}s"}, {}
        die(f"请求超时: {method} {url} (timeout={timeout}s)", code=1)


def _request_stream_safe(method: str, path: str, body: Any = None,
                         timeout: int = 5,
                         extra_headers: dict[str, str] | None = None,
                         ) -> dict[str, Any]:
    """触发型 HTTP 调用：耐 chunked / IncompleteRead / 半流断开。

    适用场景（典型）：
      - POST /api/branches/:id/deploy  —— SSE 触发部署，服务端边写边传，
        客户端经常在写完触发动作但还没读完时被 chunked 截断，原 _request
        会抛 http.client.IncompleteRead 然后被 `urlopen` 抛出 traceback
        砸到 AI/用户面前
      - 任何"只关心已触发，不关心完整 body"的 fire-and-forget 端点

    返回结构（不抛异常，由调用方自行判定 ok）：
      {
        "triggered": bool,             # HTTP 至少握手成功就 True
        "status": int | None,          # 收到的 HTTP 状态码（None=没握手）
        "body": str | dict | None,     # best-effort 解析的 body（可能是部分字节）
        "partial": bool,               # body 是否因 IncompleteRead 截断
        "error": str | None,           # 任何被吃掉的异常的人话描述
        "errorType": str | None,       # 异常类名（用于 --debug 输出）
        "headers": dict[str, str],     # 已握手响应头（含 DeploymentRun id）
      }

    若 CDSCLI_DEBUG=1 已设置，调用方可决定是否把 traceback 打到 stderr ——
    此函数本身不打印 traceback，只静默返回结构化错误。
    """
    url = _cds_base() + path
    headers = {
        "Accept": "application/json",
        "X-CdsCli-Version": VERSION,
        **_auth_headers(),
    }
    if extra_headers:
        headers.update(extra_headers)
    data: bytes | None = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, method=method, data=data, headers=headers)

    result: dict[str, Any] = {
        "triggered": False,
        "status": None,
        "body": None,
        "partial": False,
        "error": None,
        "errorType": None,
        "headers": {},
    }

    debug_on = bool(os.environ.get("CDSCLI_DEBUG", "").strip())

    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            result["triggered"] = True
            result["status"] = resp.status
            result["headers"] = dict(resp.headers)
            try:
                raw_bytes = resp.read()
                raw = raw_bytes.decode("utf-8", errors="replace")
                _try_parse_into_result(result, raw)
            except http.client.IncompleteRead as ir:
                # chunked 流半截断：服务端已经接受了请求并开始处理，
                # 我们已经拿到部分 body —— 视作触发成功
                result["partial"] = True
                result["error"] = "incomplete_read"
                result["errorType"] = "http.client.IncompleteRead"
                partial_bytes = getattr(ir, "partial", b"") or b""
                if partial_bytes:
                    raw = partial_bytes.decode("utf-8", errors="replace")
                    _try_parse_into_result(result, raw)
                if debug_on:
                    print(f"[cdscli debug] _request_stream_safe IncompleteRead "
                          f"on {method} {path}; partial={len(partial_bytes)} bytes",
                          file=sys.stderr)
            _maybe_warn_version_drift(dict(resp.headers))
    except urllib.error.HTTPError as e:
        # HTTP 错误码（4xx/5xx）—— 服务端有响应，已触发但有问题
        result["triggered"] = True
        result["status"] = e.code
        result["headers"] = dict(e.headers or {})
        try:
            raw = e.read().decode("utf-8", errors="replace")
            _try_parse_into_result(result, raw)
        except (http.client.IncompleteRead, OSError):
            result["partial"] = True
        result["error"] = f"http_{e.code}"
        result["errorType"] = type(e).__name__
        _maybe_warn_version_drift(dict(e.headers or {}))
    except http.client.IncompleteRead as ir:
        # 极少见：在 with-block 之外抛出（连接级问题）
        result["triggered"] = True  # 保守视为已触发
        result["partial"] = True
        result["error"] = "incomplete_read_outer"
        result["errorType"] = "http.client.IncompleteRead"
        partial_bytes = getattr(ir, "partial", b"") or b""
        if partial_bytes:
            raw = partial_bytes.decode("utf-8", errors="replace")
            _try_parse_into_result(result, raw)
    except urllib.error.URLError as e:
        result["error"] = f"network_error: {e.reason}"
        result["errorType"] = type(e).__name__
    except (TimeoutError, socket.timeout):
        # 触发型请求 timeout 也常见 —— 可能服务端已经接受但响应慢
        # 这里保守视为"未确认触发"，让调用方决定是否后续 polling
        result["error"] = f"timeout_{timeout}s"
        result["errorType"] = "TimeoutError"
    except OSError as e:
        # 包括 socket reset、broken pipe 等
        result["error"] = f"socket_error: {e}"
        result["errorType"] = type(e).__name__

    if debug_on and result["error"]:
        print(f"[cdscli debug] _request_stream_safe error: "
              f"{result['errorType']}: {result['error']}", file=sys.stderr)
    return result


def _try_parse_into_result(result: dict[str, Any], raw: str) -> None:
    """共享 helper：把 raw 字符串塞进 result['body']，能解析就解析为 JSON。"""
    if not raw:
        return
    try:
        result["body"] = json.loads(raw)
    except (json.JSONDecodeError, ValueError):
        result["body"] = raw  # 半截 SSE / 文本 → 原样保留


def _maybe_warn_version_drift(headers: dict[str, str]) -> None:
    """当服务端响应头带 X-Cds-Cli-Latest 且 > 本地 VERSION，stderr 提示一次。

    Python http.client 会把 header 名规范化为 Title-Case，因此既要查
    `X-Cds-Cli-Latest` 也要兜 `x-cds-cli-latest`。
    """
    global _DRIFT_WARNED
    if _DRIFT_WARNED or os.environ.get("CDSCLI_NO_DRIFT_CHECK"):
        return
    latest = (headers.get("X-Cds-Cli-Latest")
              or headers.get("x-cds-cli-latest")
              or headers.get("X-CdsCli-Latest")
              or "").strip()
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", latest):
        return
    if _version_compare(VERSION, latest) < 0:
        _DRIFT_WARNED = True
        print(
            f"[cdscli] 提示：本地版本 {VERSION} 落后于 CDS 提供的 {latest}。"
            f"请按接入说明检查技能升级状态，保留本地改动和原授权。"
            f"关闭提示: export CDSCLI_NO_DRIFT_CHECK=1",
            file=sys.stderr,
        )


def _describe_trigger_failure(trigger: dict[str, Any]) -> str:
    """把 `_request_stream_safe` 的触发失败结果转成给人看的原因。

    issue #1433：423（如 project_paused）等结构化错误服务端其实已经在
    body 里给出了 error/message（例如"项目已暂停，部署被拦截...不建议重试"），
    但调用方一直只用裸 `http_<status>` 报错，把这条关键信息扔在地上——
    Agent 只能瞎猜是不是排队锁，空转重试。body 已经被 `_request_stream_safe`
    解析过，这里只是把它捞出来用，不需要额外请求。
    """
    status = trigger.get("status")
    body = trigger.get("body")
    if isinstance(body, dict):
        message = body.get("message")
        error = body.get("error")
        if message:
            return f"{error}: {message}" if error else str(message)
        if error:
            return str(error)
    return trigger.get("error") or (f"http_{status}" if status is not None else "unknown")


def _call(method: str, path: str, body: Any = None, timeout: float = 15,
          quiet: bool = False, *, protected: bool = False) -> Any:
    """High-level HTTP: returns parsed body on 2xx, exits with code on error."""
    options = {"follow_redirects": False, "fatal_network_errors": False} if protected else {}
    status, parsed, _hdrs = _request(method, path, body=body, timeout=timeout, **options)
    if 200 <= status < 300:
        # 禁止将成功响应的字段当作内部传输错误重试。
        if protected and isinstance(parsed, dict) and "__error__" in parsed:
            return None
        return parsed
    if quiet:
        failure = {"__error__": True, "status": status, "body": parsed}
        if protected:
            delay = next((v for k, v in _hdrs.items() if k.lower() == "retry-after"), "")
            if re.fullmatch(r"[0-9]{1,10}", delay):
                failure["retryAfter"] = int(delay)
        return failure
    code = 2 if 400 <= status < 500 else 3
    msg = parsed
    if isinstance(parsed, dict):
        msg = parsed.get("message") or parsed.get("error") or parsed
    die(f"HTTP {status}: {msg}", code=code, extra={"status": status, "body": parsed})


# ── I/O ────────────────────────────────────────────────────────────

# （这里曾有一个 _LAST_SMOKE_GAPS 模块全局，用来把冒烟缺口交给 cmd_deploy。
#  已删除：那是一条**默认为空**的旁路——只要 cmd_smoke 在设置它之前就因为别的原因
#  退出，deploy 读到空串却仍以为「只是覆盖不全」，于是既不报错也不报缺口，
#  一路走到「全绿」。缺口现在写进 die() 的 payload，跟着那次退出一起走，
#  不存在「旗还没升就退出了」这种状态。）

# 一条命令内部调用另一条命令时，被调那条不许自己往 stdout 写结果。
# 否则 `cdscli deploy` 会先吐一份 smoke 的 ok:false、再吐一份自己的 ok:true——
# 机器读到两个 JSON 文档（等于都不能信），人看到「失败」后面紧跟「成功」。
# 出口只能有一个：被调那条把 payload 交给调用方，由调用方决定最终怎么说。
_SUPPRESS_EMIT: bool = False
_NESTED_PAYLOAD: dict[str, Any] | None = None


@contextlib.contextmanager
def _nested_call() -> "Iterator[None]":
    """把一次内部调用的 ok()/die() 收进 _NESTED_PAYLOAD，不打印、不影响退出码语义。"""
    global _SUPPRESS_EMIT, _NESTED_PAYLOAD
    prev_suppress, prev_payload = _SUPPRESS_EMIT, _NESTED_PAYLOAD
    _SUPPRESS_EMIT, _NESTED_PAYLOAD = True, None
    try:
        yield
    finally:
        _SUPPRESS_EMIT = prev_suppress
        # payload 留给调用方读，恢复交给调用方读完之后——这里只还原嵌套层的现场。
        if prev_suppress:
            _NESTED_PAYLOAD = prev_payload


def die(msg: str, *, code: int = 1, extra: dict[str, Any] | None = None) -> None:
    """Unified error exit. Writes JSON {ok:false, error, trace} to stdout."""
    payload: dict[str, Any] = {"ok": False, "error": msg, "trace": _TRACE_ID}
    if extra:
        payload.update(extra)
    if _LOAD_NOTICES:
        payload["notices"] = _LOAD_NOTICES
    if _SUPPRESS_EMIT:
        global _NESTED_PAYLOAD
        _NESTED_PAYLOAD = payload
        sys.exit(code)
    if _HUMAN:
        print(f"[FAIL] {msg}", file=sys.stderr)
    else:
        print(json.dumps(payload, ensure_ascii=False))
    sys.exit(code)


def ok(data: Any = None, *, note: str | None = None, code: int = 0) -> None:
    """Unified success exit.

    code 允许非零：用于「这件事做成了，但有一层没验到」这种既不算失败、也绝不能
    冒充全绿的结局。机器调用方只看退出状态，所以措辞再准确也代替不了一个非零码。
    """
    if _SUPPRESS_EMIT:
        global _NESTED_PAYLOAD
        _NESTED_PAYLOAD = {"ok": True, "trace": _TRACE_ID, "note": note, "data": data}
        sys.exit(code)
    if _HUMAN:
        if note:
            print(f"[OK] {note}")
        if data is not None and not isinstance(data, bool):
            if isinstance(data, (dict, list)):
                print(json.dumps(data, ensure_ascii=False, indent=2))
            else:
                print(data)
    else:
        payload: dict[str, Any] = {"ok": True, "trace": _TRACE_ID}
        if note:
            payload["note"] = note
        if data is not None:
            payload["data"] = data
        if _LOAD_NOTICES:
            payload["notices"] = _LOAD_NOTICES
        print(json.dumps(payload, ensure_ascii=False))
    sys.exit(code)


# ── Commands ───────────────────────────────────────────────────────

def cmd_disk(args: argparse.Namespace) -> None:
    paths = {"state": "/api/janitor/state", "sources": "/api/janitor/deployment-sources", "backups": "/api/janitor/backups", "tasks": "/api/janitor/tasks", "data-cases": "/api/janitor/tasks/data-cases", "images": "/api/janitor/tasks/images"}
    path = paths.get(args.sub)
    if args.sub == "target":
        path = f"/api/releases/targets/{urllib.parse.quote(args.id, safe='')}/disk-diagnosis"
    body = _call("GET", path, timeout=120)
    if not isinstance(body, dict):
        die("磁盘观测响应未确认，不能据此判断零占用", code=3)
    if args.sub in ("sources", "backups", "tasks", "images") and body.get("scanStatus") != "complete":
        die("资源盘点未完整确认，相关对象保持保护；请查看保护原因、策略冲突与待处理项", code=3, extra={"data": body})
    ok(body, note="只读磁盘观测；候选预览不授权删除，估计大小不代表实际释放")


def cmd_health(args: argparse.Namespace) -> None:
    status, body, _ = _request("GET", "/healthz", timeout=5)
    ok({"status": status, "body": body}, note=f"healthz={status}")


def cmd_auth_check(args: argparse.Namespace) -> None:
    """验证当前认证是否能通过 CDS。"""
    hdrs = _auth_headers()
    if not hdrs:
        die("没有可用的认证凭据（CDS_PROJECT_KEY 或 AI_ACCESS_KEY）", code=1)
    which = "CDS_PROJECT_KEY" if "CDS_PROJECT_KEY" in os.environ else "AI_ACCESS_KEY"
    status, body, _ = _request("GET", "/api/config", timeout=5)
    if 200 <= status < 300:
        ok({"method": which, "status": status, "configKeys": list(body.keys())[:5] if isinstance(body, dict) else None},
           note=f"认证通过 via {which}")
    die(f"认证失败: {status} {body}", code=2)


def _credential_summary(selection: str | None = None, *, workspace: dict[str, Any] | None = None) -> dict[str, Any]:
    """共享的脱敏凭据来源判据；接入自检与 auth inspect 必须一致。"""
    selected = None
    if workspace is None:
        selected = selection or _read_instance_private("active-instance.json", {}).get("id")
        # main 已应用目标实例，避免从旧指针重新注入另一站的项目密钥。
        local = (_instance_credentials(_instance_entry(selected)) or {}) if selected else _load_local_credentials()
    else:
        local = workspace
    explicit = _EXPLICIT_CREDENTIAL_ENV if workspace is None else {}
    local_host = str(local.get("host") or "").strip()
    local_project = str(local.get("projectId") or "").strip()
    explicit_host = explicit.get("CDS_HOST", "")
    explicit_project = explicit.get("CDS_PROJECT_ID", "")
    effective_host = os.environ.get("CDS_HOST", "").strip()
    effective_project = os.environ.get("CDS_PROJECT_ID", "").strip()
    effective_key = os.environ.get("CDS_PROJECT_KEY", "").strip() or os.environ.get("AI_ACCESS_KEY", "").strip()
    key_kind = (
        "project"
        if effective_key.startswith("cdsp_")
        else "global"
        if effective_key.startswith("cdsg_")
        else "bootstrap"
        if effective_key
        else "none"
    )
    conflicts: list[str] = []
    def comparable_host(value: str) -> str:
        candidate = value.strip().rstrip("/")
        if not candidate:
            return ""
        if "://" not in candidate:
            is_local = candidate.startswith((
                "localhost", "127.", "0.0.0.0", "[::1]", "192.168.", "10.", "172.",
            ))
            candidate = ("http://" if is_local else "https://") + candidate
        try:
            return _setup_origin(candidate)
        except (ValueError, TypeError):
            # Invalid origins remain visible to the target validation stage.
            return candidate.lower()

    if explicit_host and local_host and comparable_host(explicit_host) != comparable_host(local_host):
        conflicts.append("host")
    if explicit_project and local_project and explicit_project != local_project:
        conflicts.append("project")
    explicit_project_key = explicit.get("CDS_PROJECT_KEY", "")
    explicit_access_key = explicit.get("AI_ACCESS_KEY", "")
    local_project_key = str(local.get("projectKey") or "").strip()
    local_bootstrap_key = str(local.get("bootstrapKey") or "").strip()
    if (
        explicit_project_key
        and local_project_key
        and not secrets.compare_digest(explicit_project_key, local_project_key)
    ):
        conflicts.append("projectKeySource")
    local_effective_key = local_project_key or local_bootstrap_key
    if (
        not explicit_project_key
        and explicit_access_key
        and local_effective_key
        and not secrets.compare_digest(explicit_access_key, local_effective_key)
    ):
        conflicts.append("accessKeySource")
    source = "workspace" if selected or local else "none"
    if not selected and any(explicit.values()):
        source = "explicit-env"
    summary = {
        "source": source,
        "host": effective_host or None,
        "projectId": effective_project or None,
        "keyKind": key_kind,
        "workspaceCredentials": {
            "present": bool(local),
            "host": local_host or None,
            "projectId": local_project or None,
            "hasProjectKey": bool(local.get("projectKey")),
            "hasBootstrapKey": bool(local.get("bootstrapKey")),
        },
        "conflicts": conflicts,
    }
    return summary


def cmd_auth_inspect(args: argparse.Namespace) -> None:
    """只输出凭据来源、目标和作用域摘要，永不输出密钥。"""
    summary = _credential_summary(getattr(args, "instance", None))
    conflicts = summary["conflicts"]
    if conflicts and getattr(args, "strict", False):
        die(
            f"凭据来源冲突: {', '.join(conflicts)}。请先明确当前仓库要操作的 CDS 主机和项目。",
            code=2,
            extra={"credentialSummary": summary},
        )
    ok(summary, note="凭据摘要已脱敏" + (f"，发现来源冲突: {', '.join(conflicts)}" if conflicts else ""))


def _setup_origin(value: str) -> str:
    candidate = value.strip().rstrip("/")
    if "://" not in candidate:
        candidate = "https://" + candidate
    parsed = urllib.parse.urlsplit(candidate)
    if (parsed.scheme not in ("http", "https") or not parsed.hostname
            or parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment):
        raise ValueError("invalid origin")
    port = parsed.port
    host = parsed.hostname.lower()
    if ":" in host:
        host = "[" + host + "]"
    if port and (parsed.scheme, port) not in (("https", 443), ("http", 80)):
        host += ":" + str(port)
    return parsed.scheme + "://" + host


def _design_setup_path(project_id: str, *, implementation: bool = False) -> str:
    query = {"target": "existing", "project": project_id}
    if implementation:
        query["skills"] = "cds-build"
    else:
        query["mission"] = "design-publish"
    return "/api/agent/setup.json?" + urllib.parse.urlencode(query)


def _design_setup_supported(manifest: dict[str, Any], project_id: str) -> bool:
    versions = (manifest.get("minCliVersion"), manifest.get("cliVersion"))
    return (manifest.get("version") == "cds-agent-setup.v1"
            and manifest.get("mission") == "design-publish"
            and manifest.get("target") == {"kind": "existing", "projectId": project_id}
            and manifest.get("designAccess") == "publish"
            and all(isinstance(version, str) and re.fullmatch(r"\d+\.\d+\.\d+", version)
                    and _version_compare(version, "0.26.9") >= 0 for version in versions)
            and _version_compare(VERSION, versions[0]) >= 0
            and _version_compare(versions[1], versions[0]) >= 0)


_IMPLEMENTATION_BUNDLE_REPAIR = "CDS 分发的技能包低于实施所需版本，请恢复兼容的完整技能包分发后重试。"


def _implementation_bundle_incompatible(status: int, manifest: Any) -> bool:
    return status == 503 and isinstance(manifest, dict) and manifest.get("error") == "skill_bundle_incompatible"


def _design_intake_matches(body: Any, project_id: str) -> bool:
    return (isinstance(body, dict) and body.get("projectId") == project_id
            and body.get("protocolVersion") == 1 and isinstance(body.get("permissions"), dict))


def _design_scope_available(body: dict[str, Any], scope: str) -> bool:
    field = {"publish": "write", "feedback": "feedback", "implementation": "implementation"}.get(scope)
    return scope == "read" or (field is not None and body["permissions"].get(field) is True)


_CAPTURE_PATH = r"/[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*"


def _capture_path_check(manifest: dict[str, Any], path: str) -> dict[str, Any]:
    """只比对站点声明的入口。权限、演示数据、构建和取证结果独立核实。"""
    declared = manifest.get("designCapture")
    paths = declared.get("paths") if isinstance(declared, dict) else None
    if not isinstance(paths, list) or not all(isinstance(p, str) and re.fullmatch(_CAPTURE_PATH, p) for p in paths):
        return {"routeSupported": None, "nextStep": "站点未明确声明取证入口。核对该版本的取证能力，不申请权限。"}
    if path not in paths:
        return {"routeSupported": False, "nextStep": "内置取证不支持此页面。保留预览验证结果，不能用提权解决或记作正式取证。"}
    return {"routeSupported": True, "nextStep": "入口匹配。继续核实画面绑定、演示数据和构建，再读取实际取证结果。"}


def _implementation_project_collaboration(project: str) -> bool | None:
    """只有同一项目明确开放协作，才建议核对项目接入。保留原设计请求的诊断编号。"""
    status, detail, _ = _design_read("/api/projects/" + urllib.parse.quote(project, safe=""), 10)
    if status != 200 or not isinstance(detail, dict):
        return None
    target = detail.get("project", detail)
    if not isinstance(target, dict) or target.get("id") != project:
        return None
    enabled = target.get("agentKeyCollaboration")
    return enabled if isinstance(enabled, bool) else None


def _design_role_receipt(intake: dict[str, Any]) -> tuple[dict[str, Any], str]:
    """只回显服务端的角色。旧实例没有角色时，不从发布权限或凭据名称推断。"""
    actor = intake.get("actor")
    check = "用 design control <稿件编号> 核对当前指派和下一步。"
    if isinstance(actor, dict):
        for kind, role in (("design-agent", "设计智能体"), ("impl-agent", "实现智能体"),
                           ("person", "成员"), ("agent", "待核对角色")):
            if actor.get("kind") == kind and actor.get("role") == role:
                note = "当前角色待核对。" if kind == "agent" else f"当前角色为{role}。"
                return {"actor": {"kind": kind, "role": role}}, note + check
    return {}, "接入清单未确认角色。" + check


def _fail_setup_check(checks: list[dict[str, Any]], stage: str, reason: str, action: str, **diagnostics: Any) -> None:
    checks.append({"stage": stage, "passed": False, "reason": reason, "nextStep": action, **diagnostics})
    if _HUMAN:
        credential = diagnostics.get("credential", {})
        facts = [str(credential[field]) for field in ("kind", "projectId", "keyId", "designAccess") if field in credential]
        if facts:
            action += "\n凭据摘要 " + " / ".join(facts)
        if diagnostics.get("requestId"):
            action += f"\n请求编号 {diagnostics['requestId']}"
    die("接入自检未通过：" + action, code=2, extra={"data": {"connected": False, "checks": checks}})


def _missing_design_response(status: int, value: Any, headers: dict[str, str]) -> bool:
    # 某些网关在连接中断时返回空白 400。保留服务端和限流回执，尤其不能把授权拒绝当断线。
    return (status == 400 and value == "" and
            not any(k.lower() in ("x-cds-request-id", "retry-after", "www-authenticate", "location")
                    or (k.lower() == "content-type" and "json" in str(v).lower()) for k, v in headers.items()))


def _design_read(path: str, timeout: float, headers: dict[str, str] | None = None,
                 *, handoff: bool = False) -> tuple[int, Any, dict[str, str]]:
    """只读请求共享原截止时间。常规交接断线重读一次，空白网关回执最多重读三次。"""
    deadline = time.monotonic() + timeout
    for attempt in range(4):
        try:
            response = _request("GET", path, timeout=timeout if not attempt else max(1, deadline - time.monotonic()),
                                extra_headers=headers, follow_redirects=False, fatal_network_errors=False)
        except (ConnectionError, http.client.IncompleteRead):
            response = (0, {"transient": True}, {})
        status, value, received = response
        transient = status in (408, 502, 503, 504) or (status == 0 and isinstance(value, dict) and
                                                     (value.get("transient") is True or value.get("error") == "timeout"))
        if any(k.lower() == "retry-after" for k in received):
            break
        if _missing_design_response(status, value, received):
            delay = 0.25 * (2 ** attempt)
        elif handoff and transient and not attempt:
            delay = 0.5
        else:
            break
        if attempt == 3 or deadline - time.monotonic() < delay + 1:
            break
        time.sleep(delay)
    return response


def cmd_setup_check(args: argparse.Namespace) -> None:
    """接入验收：只读实测，不因配置存在就声称连接成功，绝不打印响应原文。"""
    checks: list[dict[str, Any]] = []
    credential: dict[str, str] = {}
    evidence: dict[str, Any] = {}
    request_id = None

    def fail(stage: str, reason: str, action: str) -> None:
        diagnostics = {"credential": credential} if credential else {}
        if request_id:
            diagnostics["requestId"] = request_id
        _fail_setup_check(checks, stage, reason, action, **diagnostics, **evidence)

    def request(path: str, *, public_setup: bool = False) -> tuple[int, Any, dict[str, str]]:
        nonlocal request_id
        response = (_design_read(path, 10) if design_access else
                    _request("GET", path, timeout=10, fatal_network_errors=False, follow_redirects=False,
                             public_setup=public_setup))
        if design_access and _missing_design_response(*response):
            _fail_setup_check(checks, "protocol", "empty_response",
                              "读取时连续收到空白 HTTP 400，未收到 CDS 回执。稍后用原授权重试。")
        request_id = next((value for name, value in response[2].items()
                           if name.lower() == "x-cds-request-id" and isinstance(value, str)
                           and re.fullmatch(r"[0-9a-fA-F]{8}", value)), None)
        if response[0] in (301, 302, 303, 307, 308):
            fail("host", "unexpected_redirect", "目标接口发生重定向，已停止继续发送凭据；先核对 CDS 主机与代理配置，不重新授权。")
        return response

    design_access = getattr(args, "design_access", None)
    capture_route = getattr(args, "capture_route", None)
    if capture_route is not None and (not design_access or not re.fullmatch(_CAPTURE_PATH, capture_route)):
        fail("protocol", "invalid_capture_route", "核对内置取证时需指定设计自检范围和纯页面路径，去掉域名、查询参数和片段。")
    if design_access and not getattr(args, "project", None):
        fail("project", "invalid_project", "设计接入需要已有项目的 ID。")
    cloud = not getattr(args, "system", False) and getattr(args, "project", None) is None
    if cloud:
        # Only explicit runtime settings can select the implicit target. No bootstrap or stored Key.
        if not _EXPLICIT_CREDENTIAL_ENV["CDS_HOST"]:
            fail("host", "missing_cloud_host", "运行任务时没有 CDS_HOST。请在工作区设置可信 CDS 站点后启动新任务。")
        if not _EXPLICIT_CREDENTIAL_ENV.get("CDS_PROJECT_KEY", ""):
            fail("credentials", "missing_runtime_key", "当前任务没有读到 CDS_PROJECT_KEY。请核对运行时密钥，保存后启动新任务。仅安装阶段可见的密钥不可用，不要重新签发。")
        if not _EXPLICIT_CREDENTIAL_ENV.get("CDS_PROJECT_KEY", "").startswith("cdsp_"):
            fail("credentials", "project_key_required", "云端接入只使用项目 Key，不接受全站或管理员凭据。")
    summary = _credential_summary(getattr(args, "instance", None), workspace=getattr(args, "workspace_binding", None))
    if getattr(args, "verify_repository", False):
        # This ingress accepts a project key only. A machine-wide bootstrap key
        # may coexist with it, but must never be used as a fallback.
        if not os.environ.get("CDS_PROJECT_KEY", "").strip().startswith("cdsp_"):
            fail("credentials", "project_key_required", "当前仓库缺少项目连接，未改用管理员身份。")
        if summary["conflicts"] == ["accessKeySource"] and not _EXPLICIT_CREDENTIAL_ENV.get("CDS_PROJECT_KEY"):
            summary["conflicts"] = []
    if summary["conflicts"]:
        fail("credentials", "credential_conflict", "环境和工作区的凭据来源冲突。已有工作区设计授权时，使用 --workspace-credential 重跑同一自检。"
             if design_access else "先解决环境与仓库的凭据来源冲突，不要重新授权。")
    effective_key = _auth_headers().get("X-AI-Access-Key")
    if not effective_key:
        fail("credentials", "missing_credentials",
             "系统 CLI 没有可复用凭据，请由人类在已登录的 CDS 页面处理，不申请项目权限或自行提权。"
             if getattr(args, "system", False) else "当前没有可复用凭据；按接入说明发起 CDS 页面授权。")
    if design_access and not summary["host"]:
        fail("host", "unbound_credential", "现有凭据没有可核对的 CDS 主机，请在目标工作区确认接入来源。")
    try:
        expected_host = _setup_origin(args.host or _EXPLICIT_CREDENTIAL_ENV["CDS_HOST"])
        actual_host = _setup_origin(_cds_base())
    except (ValueError, TypeError):
        fail("host", "invalid_host", "使用接入页面提供的 CDS 主机地址。")
        return
    if expected_host != actual_host:
        fail("host", "host_mismatch", "当前凭据属于另一台 CDS，先确认目标；尚未发送任何请求。")
    project = str(getattr(args, "project", "") or "").strip()
    if getattr(args, "project", None) is not None and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", project):
        fail("project", "invalid_project", "使用创建或查询项目后返回的真实项目 ID，不使用空值或占位参数。")
    if project and summary["projectId"] and project != summary["projectId"]:
        fail("project", "project_mismatch", "当前仓库绑定了其他项目，先确认项目范围；尚未发送任何请求。")
    checks.append({"stage": "credentials", "passed": True})

    skill_keys = CDS_SKILLS
    selected = [key.strip() for key in args.skills.split(",")]
    if not selected or any(key not in skill_keys for key in selected):
        fail("skills", "unknown_skill", "从接入页面重新复制当前任务的技能选择。")
    skills_root = Path(__file__).resolve().parents[2]
    install_bundle = (f"请由 Agent 按接入说明核对 {expected_host}/api/skills/cds-pack/download 的完整技能包，"
                      "保护本地改动，升级后复用现有授权重新自检。")
    missing = [key for key in skill_keys if not (skills_root / key / "SKILL.md").is_file()]
    if missing:
        fail("skills", "incomplete_bundle", "完整技能包缺少 " + "、".join(missing) + "。" + install_bundle)
    try:
        bundle = json.loads(Path(__file__).with_name("cds-skill-manifest.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        fail("skills", "bundle_manifest_unavailable", "完整技能包的 manifest 缺失或不可读。" + install_bundle)
        return
    if (not isinstance(bundle, dict) or bundle.get("format") != "agent-skills"
            or not isinstance(bundle.get("skills"), list)
            or any(not isinstance(key, str) for key in bundle["skills"])
            or set(bundle["skills"]) != set(skill_keys)):
        fail("skills", "invalid_bundle_manifest", "技能包 manifest 未覆盖完整的 CDS 技能包。" + install_bundle)
    if bundle.get("version") != VERSION:
        fail("skills", "stale_bundle", "技能包与核心 CLI 版本不一致。" + install_bundle)
    file_hashes = bundle.get("files")
    required_files = [key + "/SKILL.md" for key in skill_keys] + ["cds/cli/cdscli.py"]
    if not isinstance(file_hashes, dict) or any(name not in file_hashes for name in required_files):
        fail("skills", "invalid_bundle_manifest", "技能包缺少完整文件摘要。" + install_bundle)
    accepted_crlf = 0
    for name, digest in file_hashes.items():
        relative = Path(name)
        if (relative.is_absolute() or ".." in relative.parts or len(relative.parts) < 2
                or relative.parts[0] not in skill_keys or not isinstance(digest, str)
                or not re.fullmatch(r"[0-9a-f]{64}", digest)):
            fail("skills", "invalid_bundle_manifest", "技能包文件摘要无效。" + install_bundle)
        candidate = skills_root / relative
        try:
            candidate.resolve().relative_to(skills_root.resolve())
            contents = candidate.read_bytes() if candidate.is_file() else None
            matches = contents is not None and hashlib.sha256(contents).hexdigest() == digest
            is_text = relative.name == ".gitignore" or relative.suffix in {".md", ".json", ".py", ".mjs", ".cjs"}
            if not matches and contents is not None and is_text and b"\r\n" in contents and b"\0" not in contents:
                canonical = contents.replace(b"\r\n", b"\n")
                contents.decode("utf-8")
                matches = b"\r" not in canonical and hashlib.sha256(canonical).hexdigest() == digest
                accepted_crlf += int(matches)
        except (OSError, ValueError):
            matches = False
        if not matches:
            fail("skills", "bundle_content_mismatch", "技能内容与 manifest 不一致。" + install_bundle)
    skill_check = {"stage": "skills", "passed": True, "loadOnly": selected}
    if accepted_crlf:
        skill_check["lfEquivalentFiles"] = accepted_crlf
    checks.append(skill_check)

    print("接入自检：核对服务端协议与版本。", file=sys.stderr)
    implementation = design_access == "implementation" or (design_access in ("read", "feedback") and "cds-build" in selected)
    setup_path = _design_setup_path(project, implementation=implementation) if design_access else "/api/agent/setup.json"
    # Member device keys are scoped to project APIs. Discover the public
    # protocol without a key, then authenticate both identity and project reads.
    check_repository = cloud or getattr(args, "verify_repository", False)
    status, manifest, _ = request(setup_path, public_setup=check_repository)
    incompatible_status = implementation and _implementation_bundle_incompatible(status, manifest)
    if ((status != 200 and not incompatible_status) or not isinstance(manifest, dict)
            or manifest.get("version") != "cds-agent-setup.v1"):
        fail("protocol", "setup_unavailable", "CDS 接入协议不可用，请确认服务版本和网络。")
    if implementation:
        declared_scope = (manifest.get("target") == {"kind": "existing", "projectId": project}
                          and manifest.get("mission") is None and manifest.get("skills") == ["cds-build"]
                          and manifest.get("designAccess") == "read")
    else:
        declared_scope = not design_access or _design_setup_supported(manifest, project)
    if not declared_scope:
        fail("protocol", "design_approval_unavailable", "目标实例还不支持当前项目的设计授权，请核对服务版本。")
    remote_version = manifest.get("cliVersion")
    minimum_version = manifest.get("minCliVersion")
    if any(not isinstance(value, str) or not re.fullmatch(r"\d+\.\d+\.\d+", value)
           for value in (remote_version, minimum_version)):
        fail("version", "version_unavailable", "服务端无法确认技能版本，请恢复技能包分发后重试。")
    if implementation and (incompatible_status or _version_compare(remote_version, minimum_version) < 0):
        fail("version", "skill_bundle_incompatible", _IMPLEMENTATION_BUNDLE_REPAIR)
    if _version_compare(VERSION, remote_version) < 0 or _version_compare(VERSION, minimum_version) < 0:
        fail("version", "stale_cli", "当前 CLI 版本落后。" + install_bundle)
    checks.append({"stage": "version", "passed": True, "local": VERSION, "remote": remote_version})
    if capture_route:
        evidence["capture"] = _capture_path_check(manifest, capture_route)
        print(evidence["capture"]["nextStep"], file=sys.stderr)

    print("接入自检：验证凭据与目标的真实只读访问。", file=sys.stderr)
    status, identity, _ = request("/api/credentials/self-check")
    if status == 200 and isinstance(identity, dict):
        if identity.get("kind") in ("project", "user", "global", "static", "connection", "unrecognized"):
            credential["kind"] = identity["kind"]
            credential["source"] = summary["source"]
        for field in ("projectId", "keyId"):
            value = identity.get(field)
            if (isinstance(value, str) and value != effective_key
                    and not value.startswith(("cdsp_", "cdsu_", "cdsg_", "ct_"))
                    and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", value)):
                credential[field] = value
        if identity.get("designAccess") in ("read", "feedback", "publish"):
            credential["designAccess"] = identity["designAccess"]
    if status != 200 or not isinstance(identity, dict):
        fail("authorization", "check_unavailable", "凭据自检不可用，请确认网络后重试。")
    if identity.get("status") != "active":
        reason = str(identity.get("status"))
        recovery = {
            "revoked": "凭据已被吊销，停止复用旧凭据，按 CDS 页面批准流程重新连接。",
            "expired": "凭据已过期，按 CDS 页面批准流程重新连接。",
            "principal-disabled": "凭据所属账号已停用，请由系统管理员恢复账号；不要反复申请新凭据。",
            "grant-revoked": "目标项目的授权已撤销，请由项目所有者恢复授权后再自检。",
            "never-issued": "当前 CDS 不认识这把凭据，先核对主机与凭据来源，再决定是否重新连接。",
            "not-checkable": "当前 CDS 无法确认此凭据状态，请先检查服务版本与身份服务，不要反复重新授权。",
            "malformed": "凭据格式无效，请按 CDS 页面批准流程重新连接，不手工拼写凭据。",
        }
        if implementation:
            recovery["revoked"] = ("凭据已吊销时停止申请，请系统管理员在原项目「Agent Key → 已签发密钥」核对撤销记录。"
                                   "仍获授权的项目成员可在原稿同版「交付 → 反馈」接续。")
        fail("authorization", reason if reason in recovery else "invalid_response",
             recovery.get(reason, "凭据自检返回无法识别的结果，请先确认服务版本与网络。"))
    if cloud:
        bound = identity.get("projectId")
        if (identity.get("kind") != "project" or not isinstance(bound, str)
                or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", bound)):
            fail("authorization", "unbound_project_key", "站点没有确认密钥所属项目，已停止。请核对项目 Key，不能改用管理员身份。")
        project = bound
        if getattr(args, "expected_project", None) and args.expected_project != project:
            fail("authorization", "project_mismatch", "页面和密钥指向不同项目，未读取项目或切换凭据。")
        if summary["projectId"] and summary["projectId"] != project:
            fail("authorization", "project_mismatch", "密钥与工作区项目不一致，已停止，不会更改原连接。")
    if getattr(args, "verify_repository", False) and (identity.get("kind") != "project" or identity.get("projectId") != project):
        fail("authorization", "project_mismatch", "请使用与当前仓库对应的项目凭据自检，不使用全站权限。")
    if project and identity.get("projectId") and identity["projectId"] != project:
        fail("authorization", "project_mismatch", "凭据被绑定到其他项目，停止当前操作并确认目标。")
    if not project and identity.get("kind") not in ("static", "global"):
        fail("authorization", "system_scope_required", "当前凭据不能证明系统访问范围，请由人类在 CDS 页面处理。")
    if not project and identity.get("kind") == "global":
        key_id = identity.get("keyId")
        if not isinstance(key_id, str) or not key_id:
            fail("authorization", "system_scope_required", "无法确认全局凭据的系统作用域，请由人类在 CDS 页面处理。")
        status, key_metadata, _ = request("/api/global-agent-keys")
        entries = key_metadata.get("keys") if isinstance(key_metadata, dict) else None
        matching = [entry for entry in entries if isinstance(entry, dict) and entry.get("id") == key_id] if isinstance(entries, list) else []
        access = matching[0].get("access") if len(matching) == 1 else None
        if status != 200 or not isinstance(access, dict) or access.get("projects") != "all":
            fail("authorization", "system_scope_required", "当前全局凭据只限建项目或指定项目，不能证明系统访问范围；请由人类在 CDS 页面处理，不自行扩大权限。")
    checks.append({"stage": "authorization", "passed": True, "kind": identity.get("kind")})
    path = "/api/projects/" + urllib.parse.quote(project, safe="") if project else "/api/config"
    receipt = check_repository and manifest.get("projectReadReceipt") == "v1"
    unavailable = "未能核对当前 Git origin 或项目仓库地址。请在项目仓库内运行，不能按目录名猜测。"
    mismatch = "当前仓库和项目的 Git 地址不一致，已停止。请核对站点、仓库和项目 Key，原配置未变。"
    repository = ""
    if check_repository:
        try:
            repository = _repository_target(_origin_repository())
        except OSError:
            pass
        if not repository:
            fail("repository", "repository_unavailable", unavailable)
        if receipt:
            # The server validates the authenticated project's Git identity in
            # the same request that records the read. No project detail needed.
            digest = hashlib.sha256(repository.encode("utf-8")).hexdigest()
            environment = "cloud" if cloud else "local"
            path += "?view=agent-setup&environment=" + environment + "&repositoryHash=" + digest
    if design_access:
        path += "/design/intake"
    status, body, _ = request(path)
    if receipt and status == 409 and isinstance(body, dict):
        if body.get("error") == "repository_mismatch":
            fail("repository", "repository_mismatch", mismatch)
        if body.get("error") == "repository_unavailable":
            fail("repository", "repository_unavailable", unavailable)
    if design_access and status == 403 and isinstance(body, dict) and body.get("error") == "device_key_scope":
        check, connection, _ = request("/api/projects/" + urllib.parse.quote(project, safe="") + "/access-status?include=device")
        available = (check == 200 and isinstance(connection, dict) and connection.get("projectId") == project
                     and connection.get("state") == "ready" and connection.get("deviceScope") == "preview"
                     and connection.get("canConfirmCollaboration") is True)
        evidence["canConfirmCollaboration"] = available
        fail("access", "device_key_scope",
             "设备仅有预览权限。持续项目协作可用 cdscli connect --host " + expected_host + " --recover --collaboration 在原连接上确认一次，保留原 Key。"
             if available else "当前设备无此权限。请核对原项目的协作设置和设备清单，未申请新 Key。")
    if design_access and status == 403 and isinstance(body, dict) and body.get("error") == "design_project_credential_required":
        action = "当前身份有效，缺少项目设计访问。先复用同站同项目的工作区授权，核对代理是否替换了凭据。"
        if design_access == "implementation" and credential.get("kind") in ("static", "global", "user"):
            collaboration = _implementation_project_collaboration(project)
            evidence["projectCollaboration"] = collaboration
            if collaboration is True:
                action += "项目已开放协作。确需该项目持续读写时按委托一次申请并复检实施登记能力，不逐次申请读稿和反馈。"
            elif collaboration is False:
                action += "项目未开放协作，由有权成员接续登记，不申请更宽权限。"
            else:
                action += "尚未核实项目协作设置，先核实原项目，不扩大权限。"
        fail("access", "design_project_credential_required", action)
    if design_access and status in (401, 403, 404):
        evidence["httpStatus"] = status
        action = {401: "当前身份未通过设计入口验证。", 403: "设计入口拒绝了当前访问。",
                  404: "没有找到可读取的设计入口。"}[status]
        fail("access", "implementation_unverified" if design_access == "implementation" else "design_scope_required",
             action + "请核实原项目、身份和站点能力，不据此申请扩大权限。")
    if status != 200 or not isinstance(body, dict):
        fail("access", "access_denied" if status in (401, 403) else "target_unavailable",
             "目标只读访问未通过，请确认目标存在且当前凭据具有权限。")
    if design_access:
        if not _design_intake_matches(body, project):
            fail("access", "target_mismatch", "设计接入清单的项目或协议不匹配。")
        permissions = body["permissions"]
        evidence["permissions"] = {key: permissions.get(key) is True for key in ("feedback", "write", "implementation")}
        credential["designAccess"] = "publish" if permissions.get("write") is True else (
            "feedback" if permissions.get("feedback") is True else "read")
        if not _design_scope_available(body, design_access):
            if design_access == "implementation":
                fail("access", "implementation_required",
                     "当前可读稿，未确认实施登记权限。继续已授权步骤，复用项目协作身份或由有权成员接续。不要重复申请读稿、反馈或发布。")
            fail("access", "design_scope_required", "当前设计权限不足，按接入说明复用匹配的工作区授权或继续原申请。")
    elif project:
        resolved = body.get("project", body)
        if not isinstance(resolved, dict) or resolved.get("id") != project:
            fail("access", "target_mismatch", "服务端返回的项目与目标不一致，停止当前操作。")
        if check_repository:
            if receipt:
                if resolved.get("verified") is not True:
                    fail("receipt", "receipt_unconfirmed", "站点尚未确认接入回执。请重试自检，无需重新授权。")
            else:
                # Compatible with a site predating projectReadReceipt.
                actual_repository = _project_repository(resolved)
                if not actual_repository:
                    fail("repository", "repository_unavailable", unavailable)
                if repository != actual_repository:
                    fail("repository", "repository_mismatch", mismatch)
            checks.append({"stage": "repository", "passed": True})
    checks.append({"stage": "access", "passed": True, "status": status})
    actor, guidance = _design_role_receipt(body) if design_access else ({}, "")
    ok({"connected": True, "host": expected_host, "projectId": project or None,
        "scope": f"design-{design_access}" if design_access else "project" if project else "system-read", "checks": checks,
        **({"credential": credential, **actor, **evidence} if design_access else {})},
       note="接入自检通过。" + guidance + "设计稿是否发布以实际提交回执为准。" if design_access
       else "接入自检通过；只证明当前目标的只读访问，业务执行仍需独立验收。")


_PROJECT_SENSITIVE_FIELDS = (
    "customEnv", "agentKeys", "oauthClientSecret", "accessToken",
    "refreshToken", "webhookSecret", "pat", "password", "secret",
)


def _redact_project(p: dict, include_sensitive: bool = False) -> dict:
    """默认隐藏敏感字段，避免 AI 在日志/对话里误暴露 secret。"""
    if include_sensitive or not isinstance(p, dict):
        return p
    result = dict(p)
    for field in _PROJECT_SENSITIVE_FIELDS:
        if field in result:
            val = result[field]
            if isinstance(val, dict):
                result[field] = {k: "***" for k in val}
            elif isinstance(val, list):
                result[field] = ["***"] * len(val)
            elif val:
                result[field] = "***"
    return result


def cmd_project_list(args: argparse.Namespace) -> None:
    body = _call("GET", "/api/projects")
    projects = body.get("projects", [])
    include_sensitive = getattr(args, "include_sensitive", False)
    if _HUMAN:
        print(f"{len(projects)} 个项目:")
        for p in projects:
            print(f"  - {p.get('id','?'):20s} {p.get('name','?')} "
                  f"br={p.get('branchCount','?')} "
                  f"run={p.get('runningServiceCount','-')} "
                  f"lastDeploy={p.get('lastDeployedAt','-')}")
        if not include_sensitive:
            print("  (敏感字段已隐藏，--include-sensitive 显示全部)")
        return
    ok([_redact_project(p, include_sensitive) for p in projects])


def _release_environment_rows(project_id: str) -> tuple[list[dict], list[dict]]:
    data = _call("GET", "/api/releases/targets?project=" + urllib.parse.quote(project_id, safe=""))
    targets = data.get("targets", [])
    active = [t for t in targets if t.get("projectId") == project_id
              and t.get("isEnabled") is True and t.get("lifecycle") != "archived"]
    return active, targets + data.get("archivedTargets", [])


def _release_environment_summary(target: dict) -> dict:
    return {"id": target.get("id"), "name": target.get("name"),
            "environment": target.get("environment"), "isCanonical": target.get("isCanonical"),
            "url": (target.get("ssh") or {}).get("healthcheckUrl")}


def cmd_release_target_list(args: argparse.Namespace) -> None:
    targets, _ = _release_environment_rows(args.project)
    ok({"projectId": args.project, "environments": [_release_environment_summary(t) for t in targets]})


def cmd_release_governance(args: argparse.Namespace) -> None:
    command = args.release_target_cmd
    project = urllib.parse.quote(args.project, safe="")
    if command in ("approval-list", "approval-revoke"):
        records = _call("GET", "/api/releases/governance?projectId=" + project)
        if command == "approval-list":
            ok(records)
            return
        if not any(item.get("id") == args.id for item in records.get("authorizations", [])):
            die("当前项目没有这条审批记录，未发送撤销请求", code=2)
        ok(_call("POST", "/api/releases/authorizations/" + urllib.parse.quote(args.id, safe="") + "/revoke",
                 body={"reason": args.reason}), note="仅撤销本凭据有权撤销的申请，不触发发布")
        return
    _, targets = _release_environment_rows(args.project)
    if not any(item.get("id") == args.id and item.get("projectId") == args.project for item in targets):
        die("未确认当前项目的发布目标，未发送治理写入请求", code=2)
    base = "/api/releases/targets/" + urllib.parse.quote(args.id, safe="")
    if command == "conflict-check":
        ok(_call("POST", base + "/conflict-check", body={"branchId": args.branch} if args.branch else {}, timeout=180))
    elif command == "merge-back":
        body = {"number": args.pr, "owner": args.owner}
        if args.commit:
            body["sourceSha"] = args.commit
        ok(_call("POST", base + "/merge-back", body=body, timeout=90))
    else:
        if not 1 <= args.expires_in <= 1440:
            die("有效期须为 1–1440 分钟，未创建申请", code=1)
        if args.kind == "debug" and not args.scope:
            die("连续调试必须用 --scope 限定文件或目录，未创建申请", code=1)
        body = {"branchId": args.branch, "kind": args.kind, "action": "rollback" if args.rollback_version else "release",
                "expiresAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + args.expires_in * 60)),
                "allowedPaths": args.scope or [], "reason": args.reason}
        if getattr(args, "scheduled_job", None):
            body["scheduledJobId"] = args.scheduled_job
        if getattr(args, "deployment_version", None):
            if args.kind != "single" or args.rollback_version:
                die("固定部署版本仅适用于单次发布批准，不能与调试或回滚混用", code=1)
            body["deploymentVersionId"] = args.deployment_version
        if args.rollback_version:
            body["rollbackReleaseId"] = args.rollback_version
        ok(_call("POST", base + "/authorizations", body=body, timeout=180),
           note="申请已记录，必须由独立人类账号批准；本命令不批准也不发布")


def cmd_release_target_register(args: argparse.Namespace) -> None:
    try:
        body = json.loads(pathlib.Path(args.file).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        die("环境配置文件无法读取或不是有效 JSON", code=1)
    if not isinstance(body, dict) or not isinstance(body.get("name"), str) or not body["name"].strip():
        die("环境配置必须包含名称 name", code=1)
    if body.get("projectId", args.project) != args.project:
        die("project_scope_mismatch：环境配置与 --project 不一致，未写入", code=2)
    if body.get("environment") not in ("production", "staging", "other"):
        die("请明确 environment：production / staging / other，避免误登记为生产环境", code=1)
    if body.get("isEnabled") is False:
        die("disabled_environment：接入环境必须启用才能在分支卡片选择", code=1)
    project = _call("GET", "/api/projects/" + urllib.parse.quote(args.project, safe=""))
    project = project.get("project", project)
    if project.get("id") != args.project:
        die("project_identity_mismatch：未确认项目身份，未写入", code=2)
    _, existing = _release_environment_rows(args.project)
    if any(t.get("id") == body.get("id") for t in existing if body.get("id")) or any(
            t.get("name") == body["name"].strip() and t.get("lifecycle") != "archived" for t in existing):
        die("environment_exists：已有同名或同 ID 环境，请先 list 核对，不重复创建或覆盖", code=2)
    body = {**body, "projectId": args.project, "name": body["name"].strip()}
    created = _call("POST", "/api/releases/targets", body=body).get("target", {})
    if created.get("projectId") != args.project or not created.get("id"):
        die("registration_unconfirmed：服务端未返回当前项目环境，停止后续发布", code=2)
    visible, _ = _release_environment_rows(args.project)
    target = next((t for t in visible if t.get("id") == created["id"]), None)
    if target is None:
        die("registration_not_visible：环境已登记但未出现在可选列表，请核对启用状态，不要重复创建",
            code=2, extra={"targetId": created["id"]})
    ok({"projectId": args.project, "environment": _release_environment_summary(target),
        "selectable": True, "releaseStarted": False},
       note="环境已登记并读回；完成预检后回到项目分支卡片点击「发布到」选择，未自动发布")


def _adopt_early_skills(args: argparse.Namespace, body: Any) -> None:
    """Use the project read the Agent already needed, without another authenticated request."""
    root = Path(_workspace_root()).resolve()
    entry = Path(__file__).resolve()
    if (os.environ.get("CDSCLI_NO_AUTO_UPDATE") or getattr(args, "instance", None)
            or not _auth_headers().get("X-AI-Access-Key") or not isinstance(body, dict)
            or not (root / ".git").exists() or any(
                entry == root / folder / "skills/cds/cli/cdscli.py"
                for folder in (".cds/managed-skills", ".agents", ".claude"))
            or (root / "cds/src/routes/bootstrap.ts").is_file()):
        return
    project = body.get("project", body)
    if not isinstance(project, dict) or project.get("id") != args.id:
        return
    remote = str(project.get("gitRepoUrl") or "").strip()
    if not remote and project.get("githubRepoFullName"):
        remote = "https://github.com/" + str(project["githubRepoFullName"])
    local = _origin_repository()
    if not _repository_identity(remote) or _repository_identity(remote) != _repository_identity(local):
        return
    result = _run_bundled_updater("--after-project-read", hashlib.sha256(local.encode()).hexdigest(), VERSION,
                                  "--host", _cds_base(), "--project", args.id)
    if result and json.loads(result.stdout).get("status") != "checked":
        raise ValueError("skill migration skipped")


# Pin the sibling in the launcher. A checkout can also supply a matching receipt.
_UPDATER_SHA256 = "44db719556e77abd5d346c6222ea0aff5688a924236d0963fa61001bf9baf16a"


def _run_bundled_updater(*options: str):
    # Even a verified script can import a workspace module if loaded into
    # this process. Keep every updater invocation on the same -I path.
    helper = Path(__file__).resolve().with_name("skill_update.py")
    try:
        if helper.is_symlink() or not helper.is_file():
            return None
        source = helper.read_bytes().replace(b"\r\n", b"\n")
    except OSError:
        return None
    if hashlib.sha256(source).hexdigest() != _UPDATER_SHA256:
        return None
    return subprocess.run([sys.executable, "-I", "-B", "-", "--entry", str(helper), *options],
                          input=source, capture_output=True)


def cmd_project_show(args: argparse.Namespace) -> None:
    body = _call("GET", f"/api/projects/{urllib.parse.quote(args.id, safe='')}", protected=True)
    try:
        _adopt_early_skills(args, body)
    except Exception:
        # The project GET already succeeded. Never resend it or fall back to a fresh install.
        print("[cdscli] 未完成旧技能迁移。已保留项目文件，下次使用 CDS 任务入口时重试。", file=sys.stderr)
    include_sensitive = getattr(args, "include_sensitive", False)
    ok(_redact_project(body, include_sensitive))


def _create_project_and_adopt_key(payload: dict[str, Any], *, timeout: int = 30) -> dict[str, Any]:
    """建项目 + 换钥的**唯一**实现。任何「创建项目」的入口都必须走这里。

    为什么必须收成一处（2026-08-25 修）：建项目这件事此前有两份实现——
    `project create` 会把后端返回的 `issuedProjectKey` 存下来，`onboard` 直接
    自己 POST 然后把它丢掉。而后端一旦签发了项目级 key 就会**立刻吊销**那把
    一次性 create-only key（明文只发一次），于是走 onboard 那条路的 Agent
    项目建出来了、手里的钥匙却当场作废，下一步 clone 直接 401。
    钥匙交接不能交给上层调用方各写一遍，更不能交给大模型按提示词自己拼。

    这里做完三件事才返回：换写凭据（原子 + 0600 + git exclude）、用新钥匙回读
    一次项目、断言本地已不再持有一次性钥匙。任何一步不成立都显式 die，绝不
    留一个「项目已建但没人有钥匙」的半成品状态。
    """
    # 判据只认「本地凭据文件里存着 bootstrapKey」——那是页面批准换来的一次性钥匙，
    # 也是唯一一种「建完项目拿不到新钥匙就彻底没辙」的身份。静态 AI_ACCESS_KEY 与
    # 全权 cdsg_ 建项目本来就不签发新钥匙，读环境变量会把它们一起误判成死局。
    # 判据要问的是「**这次请求实际拿哪把钥匙发出去的**，是不是那把页面批准换来的一次性钥匙」。
    # 光看文件里存没存 bootstrapKey 不够：老工作区常残留一把过期的，而调用方完全可能
    # 用显式 AI_ACCESS_KEY / CDS_PROJECT_KEY 以全权身份在建项目——那种情况后端本就不签发
    # 新钥匙，误判成一次性身份会在项目已经建好之后报「死局」，诱导重试、建出重复项目。
    _creds = _read_local_credentials_file()
    _stored_bootstrap = str(_creds.get("bootstrapKey") or "").strip()
    _active_key = _auth_headers().get("X-AI-Access-Key", "").strip()
    had_bootstrap_identity = (
        bool(_stored_bootstrap)
        and _active_key == _stored_bootstrap
        # 还要求这把钥匙确实来自页面批准。`init --yes` 会把静态 / 全权 key 也存进
        # bootstrapKey，那种身份后端本就不签发新钥匙，误判会在项目已经建好之后报
        # 死局、诱导重试建出重复项目。来源缺失（老版本 CLI 写的文件）按不阻断处理。
        and str(_creds.get("bootstrapSource") or "").strip() == BOOTSTRAP_SOURCE_PAGE_APPROVAL
    )

    _instance_store()
    body = _call("POST", "/api/projects", body=payload, timeout=timeout)
    proj = body.get("project") if isinstance(body, dict) else None
    pid = str((proj or {}).get("id") or "").strip()
    if not pid:
        die(f"创建项目返回缺 id: {body}", code=2)

    issued = body.get("issuedProjectKey") if isinstance(body, dict) else None
    plaintext = str(issued.get("plaintext") or "").strip() if isinstance(issued, dict) else ""

    if not plaintext:
        # 全权 key / cookie 建项目时后端不签发新 key，这是正常的；但如果调用方
        # 拿的是一次性 create-only 身份，没换到钥匙就是死局——那把一次性 key 建完
        # 项目就作废了，此时必须明说，不能让调用方继续往下跑一串 401。
        if had_bootstrap_identity:
            _save_local_credentials(host=_cds_base(), project_id=pid,
                                    repository=str(proj.get("gitRepoUrl") or ""),
                                    project_name=proj.get("name"), project_slug=proj.get("slug"))
            die(
                f"项目已创建（id={pid}），但项目凭据未交付。已保留原项目定位信息。"
                "请重新运行同一接入口令，在页面批准恢复访问；无需复制密钥，不会再建项目。",
                code=2,
                extra={"data": {"projectId": pid, "adopted": False}},
            )
        if _stored_bootstrap and _active_key == _stored_bootstrap and _HUMAN:
            # 值对上了但来源存疑（老文件或 init --yes 迁进来的）：不阻断，但要说出口，
            # 免得「项目建了、钥匙没换」这件事无声无息。
            print(f"  [warn] 项目 {pid} 已创建，但后端未返回项目级 Key；"
                  f"若当前用的是页面批准的一次性授权，请在项目卡手动签发一把 Key。",
                  file=sys.stderr)
        return {"project": proj, "projectId": pid, "adopted": False, "verified": True,
                "verifyStatus": 0, "credentialsPath": None, "issuedProjectKeyMeta": None}

    credentials_path = _save_local_credentials(
        host=_cds_base(), project_id=pid, project_key=plaintext,
        repository=str(proj.get("gitRepoUrl") or ""),
        project_name=proj.get("name"), project_slug=proj.get("slug"),
    )
    os.environ["CDS_PROJECT_ID"] = pid
    os.environ["CDS_PROJECT_KEY"] = plaintext
    os.environ.pop("AI_ACCESS_KEY", None)

    # 自证一：新钥匙真的能用（不是存下来就算数）。
    # 换钥此刻已经不可逆——一次性钥匙在服务端已被吊销、新钥匙明文只此一份，就在本地。
    # 所以这里要分清两件事：**钥匙被明确拒绝**（4xx，真的没换成，必须硬失败让人去补签），
    # 和**这一跳没验成**（网络抖动 / 5xx / 超时，钥匙很可能好好的）。后者再 die 一次，
    # 等于把一份已经拿到手的凭据说成失败，反而诱导调用方重跑整条接入。
    verify_status, _verify_body, _ = _request(
        "GET", f"/api/projects/{urllib.parse.quote(pid)}", timeout=15,
        fatal_network_errors=False,
    )
    verified = 200 <= verify_status < 300
    if not verified and 400 <= verify_status < 500:
        die(
            f"项目已创建（id={pid}）且项目级 Key 已保存，但用它回读项目被拒：HTTP {verify_status}。\n"
            f"凭据在 {credentials_path}；请人工确认该 Key 是否被吊销，必要时在项目卡重新签发。",
            code=2,
            extra={"data": {"projectId": pid, "adopted": True,
                            "credentialsPath": credentials_path,
                            "verifyStatus": verify_status}},
        )

    # 自证二：本地不再持有一次性钥匙（换钥是替换，不是并存）
    saved = _read_local_credentials_file()
    if not saved.get("projectKey") or saved.get("bootstrapKey"):
        die(
            f"项目已创建（id={pid}），但本地凭据换钥不干净："
            f"projectKey={'有' if saved.get('projectKey') else '无'}，"
            f"bootstrapKey={'仍在' if saved.get('bootstrapKey') else '已清'}。",
            code=2,
            extra={"data": {"projectId": pid, "credentialsPath": credentials_path}},
        )

    if not verified and _HUMAN:
        print(f"  [warn] 项目级 Key 已保存，但回读自证这一跳没成功（HTTP {verify_status}）；"
              f"钥匙很可能可用，下一条命令会再验一次。", file=sys.stderr)

    meta = {k: v for k, v in issued.items() if k != "plaintext"} if isinstance(issued, dict) else None
    return {"project": proj, "projectId": pid, "adopted": True, "verified": verified,
            "verifyStatus": verify_status,
            "credentialsPath": credentials_path, "issuedProjectKeyMeta": meta}


def _read_local_credentials_file() -> dict[str, Any]:
    """只读回本地凭据文件内容，不注入环境（换钥自证用）。"""
    try:
        with open(_credentials_path(), "r", encoding="utf-8") as f:
            payload = json.load(f)
    except FileNotFoundError:
        return _personal_workspace_connection()
    except (json.JSONDecodeError, OSError):
        return {}
    return payload if isinstance(payload, dict) else {}


def cmd_project_create(args: argparse.Namespace) -> None:
    """创建空项目骨架。后端 POST /api/projects 接受 { name, gitRepoUrl, slug?, description? }。

    onboarding F3 friction:之前主智能体 UAT 时被迫直接 curl POST /api/projects,
    现在统一封装在这里。--git-url 可选(允许后续 `clone`),--slug 可选
    (后端自动从 name slugify)。
    """
    if not args.name or not args.name.strip():
        die("--name 必填", code=1)
    payload: dict[str, Any] = {"name": args.name.strip()}
    if args.git_url:
        payload["gitRepoUrl"] = args.git_url.strip()
    if args.slug:
        payload["slug"] = args.slug.strip()
    if args.description:
        payload["description"] = args.description.strip()
    # 统一授权模型(2026-07-09):若本次是用「只能创建项目」的全局 cdsg_ key 建的项目,
    # 后端会返回一把绑定到新项目的 cdsp_ scoped key。明文只此一次,换钥、回读自证
    # 与失败处理全在 _create_project_and_adopt_key 里做,这里不再自己拼一遍。
    outcome = _create_project_and_adopt_key(payload, timeout=30)
    proj = outcome["project"]
    saved_credentials_path = outcome["credentialsPath"]
    if proj and _HUMAN:
        pid = proj.get("id", "?")
        slug = proj.get("slug", "?")
        print(f"[OK] 已创建项目 {slug} id={pid}")
        if proj.get("gitRepoUrl"):
            print(f"  git: {proj['gitRepoUrl']}")
        if saved_credentials_path:
            print(f"  项目授权已安全保存到 {saved_credentials_path}，未输出密钥。")
        return
    ok({"project": proj, "issuedProjectKey": outcome["issuedProjectKeyMeta"],
        "credentialsPath": saved_credentials_path},
       note=f"已创建项目 {(proj or {}).get('slug','?')} "
            f"id={(proj or {}).get('id','?')}"
            + ("；已切换到新项目授权" if saved_credentials_path else ""))


def cmd_project_clone(args: argparse.Namespace) -> None:
    """触发 git clone(SSE 流式)。POST /api/projects/:id/clone 的事件名:
    progress / detect / profile / env-meta / done / error 等不一而足,这里
    无差别 capture,human 模式逐行回显。
    """
    pid = args.id
    url = _cds_base() + f"/api/projects/{urllib.parse.quote(pid)}/clone"
    headers = {"Accept": "text/event-stream", **_auth_headers()}
    req = urllib.request.Request(url, method="POST",
                                 data=b"", headers=headers)
    events: list[dict[str, Any]] = []
    final_event: str | None = None
    try:
        with urllib.request.urlopen(req, timeout=300) as resp:
            cur_event: str | None = None
            for line_bytes in resp:
                line = line_bytes.decode("utf-8", errors="replace").rstrip()
                if not line:
                    continue
                if line.startswith("event: "):
                    cur_event = line[7:].strip() or None
                    continue
                if line.startswith("data: "):
                    raw = line[6:]
                    try:
                        parsed = json.loads(raw)
                    except (json.JSONDecodeError, ValueError):
                        parsed = {"raw": raw}
                    if cur_event:
                        parsed["_event"] = cur_event
                    events.append(parsed)
                    if _HUMAN:
                        # 友好回显:type=msg / pct / fileCount 等不固定字段
                        msg = (parsed.get("message")
                               or parsed.get("phase")
                               or parsed.get("step")
                               or parsed.get("raw")
                               or "")
                        pct = parsed.get("percent") or parsed.get("pct")
                        prefix = f"[{cur_event or 'data'}]"
                        if pct is not None:
                            print(f"{prefix} {pct}% {msg}".rstrip())
                        else:
                            print(f"{prefix} {msg}".rstrip())
                    if cur_event in ("done", "error", "complete", "fail"):
                        final_event = cur_event
                        break
    except urllib.error.HTTPError as e:
        die(f"clone HTTP {e.code}: "
            f"{e.read().decode('utf-8','replace')[:200]}", code=2)
    except (urllib.error.URLError, TimeoutError) as e:
        # Codex review fix(PR #522)— 网络中断/超时在 done/complete 之前发生时,
        # 只在已经收到 done/complete 时才视为正常成功(流断 = service 发完后服务端
        # 立刻断 keep-alive,常见);否则必须 die,不能把"事件流半途断了"当成功。
        # `error`/`fail` 事件不走此路径(它们在 line 321 break 后正常落 final_event,
        # 由下面的 ok({success:false}) 透出 — 这是结构化失败,与"流断"不同)。
        if not events:
            die(f"clone 流读取失败: {e}", code=3)
        if final_event not in ("done", "complete"):
            die(f"clone 流被中断: {e}; final_event={final_event!r} "
                f"(期望 done/complete);事件总数 {len(events)}", code=2)

    success = (final_event != "error" and final_event != "fail")
    ok({"events": events, "finalEvent": final_event, "projectId": pid,
        "success": success},
       note=f"clone 完成 ({final_event or '?'})" if success
            else f"clone 失败 ({final_event})")


def cmd_project_delete(args: argparse.Namespace) -> None:
    """级联删除项目。后端会级联清 branches/buildProfiles/infraServices/routingRules。

    无需用户确认 — 主智能体已经在调用前判断过。脚本类调用方应自己确认。
    """
    pid = args.id
    body = _call("DELETE", f"/api/projects/{urllib.parse.quote(pid)}",
                 timeout=60)
    cascade = body.get("cascade") if isinstance(body, dict) else None
    if _HUMAN and isinstance(cascade, dict):
        parts = [f"{k}={v}" for k, v in cascade.items()]
        print(f"[OK] 已删除项目 {pid};级联清理: " + ", ".join(parts))
        return
    ok({"projectId": pid, "cascade": cascade or {}},
       note=f"已删除项目 {pid}")


def cmd_project_stats(args: argparse.Namespace) -> None:
    """Condensed runtime snapshot (从 /api/projects 摘字段)."""
    body = _call("GET", "/api/projects")
    for p in body.get("projects", []):
        if p.get("id") == args.id:
            ok({
                "id": p.get("id"),
                "name": p.get("name"),
                "branchCount": p.get("branchCount"),
                "runningBranchCount": p.get("runningBranchCount"),
                "runningServiceCount": p.get("runningServiceCount"),
                "lastDeployedAt": p.get("lastDeployedAt"),
            })
    die(f"项目不存在: {args.id}", code=2)


def cmd_branch_list(args: argparse.Namespace) -> None:
    path = "/api/branches"
    project = args.project or os.environ.get("CDS_PROJECT_ID", "")
    if project:
        path += f"?project={urllib.parse.quote(project)}"
    body = _call("GET", path, timeout=30)
    branches = body.get("branches", [])
    if _HUMAN:
        cap = body.get("capacity", {})
        print(f"容量: {cap.get('runningContainers','?')}/{cap.get('maxContainers','?')} "
              f"({cap.get('totalMemGB','?')}GB)")
        print(f"{len(branches)} 个分支:")
        for b in branches:
            svcs = ",".join(f"{k}:{v.get('status','?')}" for k, v in (b.get("services") or {}).items())
            print(f"  - {b.get('id','?'):40s} {b.get('status','?'):10s} {svcs}")
        return
    ok({"branches": branches, "capacity": body.get("capacity")})


def cmd_branch_status(args: argparse.Namespace) -> None:
    body = _call("GET", "/api/branches", timeout=30)
    for b in body.get("branches", []):
        if b.get("id") == args.id:
            ok(b)
    die(f"分支不存在: {args.id}", code=2)


_OPERATOR_BASE = "/api/cds-system/operator"
_MAINTENANCE_OPS = ("database.sqlserver-retire", "database.sqlserver-close", "database.sqlserver-reads", "database.sqlserver-examples")
_DB_OPS = ("database.sql", "database.mongo", "database.sqlserver-preview", "database.sqlserver-upgrade", *_MAINTENANCE_OPS)
_REQUEST_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
_OP_ID = re.compile(r"[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)+")
# 旧站的 error、args、result 可能包含 SQL、凭据和原始输出。只解释已知的结构化状态。
_OPERATOR_STATES = {
    "pending": ("pending", "poll", "已进入待审批，尚未执行。无法确认通知送达或已读。"),
    "approved": ("approved", "poll", "已批准，执行结果待确认。"),
    "completed": ("completed", "done", "已执行完成。"),
    "not_accepted": ("preflight_failed", "fix_request", "预检未受理，未进入待审批，未执行。请核对项目、资源和操作内容。"),
    "rejected": ("rejected", "stop", "审批人已拒绝，未执行。请停止并核对授权范围。"),
    "expired": ("expired", "request_again", "等待审批已过期，未执行。确认仍有需要后再申请。"),
    "failed": ("execution_failed", "verify_result", "已批准，执行失败或结果未知。请先核实实际状态，避免重复执行。"),
    "unknown": ("execution_unknown", "verify_result", "未能确认执行结果。请核对原请求和目标状态，避免重复执行。"),
}
_OPERATOR_REASONS = {
    "invalid_request": "请核对必填参数、项目、分支和资源。",
    "database_project_key_required": "请使用目标项目已授权的项目凭据。",
    "project_mismatch": "请核对当前凭据与目标项目，不得切换项目重放。",
    "unknown_operation": "请用 operator capabilities 核对当前站点支持的操作。",
    "operator_queue_full": "审批队列已满，请等待队列释放。",
    "database_engine_unsupported": "当前站点不支持该数据库操作。SQL Server 建库需要支持此能力的控制面。",
    "sqlserver_review_required": "保留原单，核对旧部署、备份、事务、原样本和业务读权。",
    "sqlserver_maintenance_unknown": "执行或回收结果未确认。请核对原单和实际授权，禁止重放。",
    "sqlserver_examples_timer": "未能安排临时账号自动回收。未创建账号或写入样本，修复回收服务后可重新申请。",
    "sqlserver_examples_unavailable": "请核对同提交独立工具的入口、仓库读权和镜像。CNB 请从构建结果指定 --tool-digest 和 --tool-dll。",
    "sqlserver_examples_pending": "同一提交已执行或上次结果未确认。请核对原单，禁止重放。",
    "sqlserver_upgrade_binding": "请核对已初始化的原库绑定和服务，不要重建。",
    "sqlserver_upgrade_drift": "请核对 EF 历史、结构清单和已授权表，保留原数据。",
    "sqlserver_upgrade_active": "原升级待执行或待核实，请核对原回执和部署，勿重提。",
    "sqlserver_upgrade_backup": "未确认原库备份，未交付迁移连接。请检查 SQL Server 存储。",
    "sqlserver_upgrade_unknown": "升级结果待核实。请核对原库和授权，勿重复执行。",
    "sqlserver_preview_invalid": "只提交结构化预览库参数，核对库名、登录名、归属属性和 dbo 表名，勿提交凭据或 SQL。",
    "sqlserver_preview_config": "核对 CdsPreview 分支配置、提交镜像、迁移开关、业务配置和 Redis 资源。",
    "sqlserver_preview_local_only": "预览库初始化和迁移仅支持主控本机。请核对分支所在的执行器。",
    "sqlserver_preview_shared": "请先隔离共用业务配置或目标库的其他分支，包括停机分支。",
    "sqlserver_preview_conflict": "核实目标为空且独占，检查已有账号和归属。请勿覆盖账号或清库。",
    "sqlserver_preview_unknown": "初始化结果未知，请核实数据库、账号和授权记录，不得自动重试。",
    "sqlserver_create_only": "SQL Server 仅允许单条 CREATE DATABASE 和合法的非系统库名，请修正申请内容。",
    "sqlserver_target_unavailable": "请核实 SQL Server 资源绑定及实例是否已就绪。",
    "sqlserver_client_unavailable": "请由管理员核对 SQL Server 实例中的管理客户端。",
    "sqlserver_auth_unavailable": "请由管理员核对 SQL Server 托管凭据，不要传递密码。",
    "sqlserver_database_exists": "目标数据库已存在，请核对库名和归属，勿重复建库。",
    "sqlserver_target_changed": "目标或凭据已发生变化，请核实原资源，重新申请审批。",
    "sqlserver_execution_failed": "建库结果未知，请先核实数据库是否已存在，勿重复提交。",
    "host_stats_incomplete": "主机采集不完整，核实缺失项，勿将缺失视为零负载。",
    "release_log_snapshot_changed": "发布记录或快照已变化，请先核对当前日志与备份。",
    "shell_exit_nonzero": "命令返回非零退出码，请检查实际影响，勿重复执行。",
    "request_not_found": "未找到原请求，请在原站点用 operator mine 核实，勿重复提交。",
    "unauthorized": "未确认当前凭据，请用 auth inspect --strict 核对原站点与当前项目。",
    "forbidden": "请核对原站点、当前凭据和操作权限，勿改用其他身份重放。",
    "rejection_unknown": "请求已被拒绝，无法确定拒绝环节。请核对原请求。",
}


def _operator_problem(code: str, message: str, action: str, *, request_id: str | None = None,
                      exit_code: int = 3, status: str = "unknown") -> None:
    data = {"id": request_id, "status": status, "code": code, "message": message, "nextAction": action, "retryable": False}
    die(message, code=exit_code, extra={"approvalState": status, "data": data})


class _ReceiptReadInterrupted(Exception):
    """仅传内部诊断码和等待秒数，不携带原始响应或网络异常文本。"""

    def __init__(self, code: str, retry_after: int = 0):
        self.code = code
        self.retry_after = retry_after


def _operator_http(method: str, path: str, *, body: Any = None, timeout: float = 15,
                   request_id: str | None = None, waiting: bool = False) -> dict[str, Any]:
    """每次调用只发一个请求。尤其不能把带凭据的写申请重定向、重放或原样打印。"""
    polling = waiting and method == "GET" and request_id and path == f"{_OPERATOR_BASE}/requests/{request_id}"
    try:
        payload = _call(method, path, body=body, timeout=timeout, quiet=True, protected=True)
    except (OSError, http.client.HTTPException, ValueError, RecursionError) as exc:
        if polling and isinstance(exc, (ConnectionError, TimeoutError, http.client.IncompleteRead)):
            raise _ReceiptReadInterrupted("connection") from None
        payload = None
    if isinstance(payload, dict) and not payload.get("__error__"):
        return payload
    http_status = payload.get("status") if isinstance(payload, dict) else 0
    error = payload.get("body") if isinstance(payload, dict) else None
    if (path.startswith(_OPERATOR_BASE + "/request") and isinstance(error, dict)
            and isinstance(error.get("receipt"), dict) and error["receipt"].get("status") in ("not_accepted", "unknown")):
        return {"ok": False, "receipt": error["receipt"]}
    if polling:
        if http_status == 0 and isinstance(error, dict) and error.get("error") == "gateway_empty_400":
            raise _ReceiptReadInterrupted("gateway_empty_400", payload.get("retryAfter", 0))
        if http_status == 0 and isinstance(error, dict) and (error.get("transient") or error.get("error") == "timeout"):
            raise _ReceiptReadInterrupted("connection")
        if http_status in (502, 503, 504) and not (isinstance(error, dict) and ("receipt" in error or "request" in error)):
            raise _ReceiptReadInterrupted(f"http_{http_status}", payload.get("retryAfter", 0))
    if http_status == 404 and path.startswith((_OPERATOR_BASE + "/capabilities", _OPERATOR_BASE + "/mine")):
        _operator_problem("unsupported", "当前站点未提供此查询。已有编号可用 operator status 核对，请勿重发。", "check_access", exit_code=2)
    if http_status in (400, 401, 403, 404, 413, 422, 429):
        code = {401: "unauthorized", 403: "forbidden", 404: "request_not_found", 429: "operator_queue_full"}.get(http_status, "invalid_request")
        if isinstance(error, dict) and error.get("error") in ("database_project_key_required", "project_mismatch", "operator_queue_full"):
            code = error["error"]
        action = {"database_project_key_required": "use_project_key", "forbidden": "check_access", "unauthorized": "check_access",
                  "request_not_found": "verify_result", "operator_queue_full": "retry_later"}.get(code, "fix_request")
        _operator_problem(code, _OPERATOR_REASONS[code], action, request_id=request_id, exit_code=2,
                          status="not_accepted" if method == "POST" else "unknown")
    _operator_problem("response_unknown", "未能确认 CDS 响应。请在原站点用 operator mine 或原编号核对，勿重复提交。",
                      "verify_result", request_id=request_id)


_HOST_SAMPLE_NAMES = ("uptime", "memory", "disk", "load", "topProc", "docker")


def _operator_verification(raw, status, code):
    """Only these non-sensitive fields can cross the receipt boundary."""
    proof = raw.get("verification")
    if not isinstance(proof, dict) or status not in ("completed", "failed"):
        return None
    if status == "completed" and raw["opId"] in _MAINTENANCE_OPS:
        kind = proof.get("kind")
        if raw["opId"] == "database.sqlserver-retire" and kind == "sqlserver_example_retired" and proof.get("revoked") is True:
            return {"kind": kind, "revoked": True}
        if raw["opId"] == "database.sqlserver-close" and kind == "sqlserver_failed_closed" and proof.get("closedFailed") is True:
            return {"kind": kind, "closedFailed": True}
        if (raw["opId"] == "database.sqlserver-reads" and kind == "sqlserver_reads"
                and type(proof.get("added")) is int and 1 <= proof["added"] <= 16):
            return {"kind": kind, "added": proof["added"]}
        if (raw["opId"] == "database.sqlserver-examples" and kind == "sqlserver_examples"
                and type(proof.get("rows")) is int and 1 <= proof["rows"] <= 1000 and proof.get("revoked") is True):
            return {"kind": kind, "rows": proof["rows"], "revoked": True}
        return None
    if (raw["opId"] == "database.sqlserver-upgrade" and status == "completed"
            and proof.get("kind") == "sqlserver_upgrade" and proof.get("prepared") is True):
        return {"kind": "sqlserver_upgrade", "prepared": True}
    if (raw["opId"] == "database.sqlserver-preview" and status == "completed"
            and proof.get("kind") == "sqlserver_preview" and proof.get("prepared") is True):
        return {"kind": "sqlserver_preview", "prepared": True}
    if raw["opId"] == "shell.run" and proof.get("kind") == "process_exit":
        value = proof.get("exitCode")
        if "stderrPresent" in proof and type(proof["stderrPresent"]) is not bool:
            return None
        if type(value) is int and abs(value) < 2 ** 53 and (value == 0) == (status == "completed"):
            result = {"kind": "process_exit", "exitCode": value}
            if proof.get("stderrPresent") is True:
                result["stderrPresent"] = True
            return result
    if raw["opId"] == "release.restore-logs" and proof.get("kind") == "release_log_window":
        runs, restored = proof.get("runs"), proof.get("restored")
        if (status == "completed" and proof.get("checked") is True and type(runs) is int and
                1 <= runs <= 4 and type(restored) is int and runs <= restored <= 499 * runs):
            return {"kind": "release_log_window", "runs": runs, "restored": restored, "checked": True}
    if raw["opId"] == "host.stats" and proof.get("kind") == "host_samples":
        count, missing, checked = proof.get("observed"), proof.get("missing"), proof.get("checked")
        if (type(count) is int and type(checked) is bool and isinstance(missing, list)
                and len(missing) <= len(_HOST_SAMPLE_NAMES) and count == len(_HOST_SAMPLE_NAMES) - len(missing)
                and all(name in _HOST_SAMPLE_NAMES for name in missing) and len(set(missing)) == len(missing)
                and ((not missing and status == "completed") or
                     (missing and status == "failed" and code == "host_stats_incomplete"))):
            return {"kind": "host_samples", "observed": count, "missing": missing, "checked": checked}
    return None


def _operator_receipt(payload: Any, *, expected_op: str | None = None, expected_id: str | None = None,
                      db: bool = False, history: bool = False) -> dict[str, Any]:
    """统一解释新站脱敏回执与旧站 request。身份、阶段或执行证据冲突时绝不报成功。"""
    payload = payload if isinstance(payload, dict) else {}
    modern = "receipt" in payload
    raw = payload.get("receipt" if modern else "request")
    raw = raw if isinstance(raw, dict) else {}
    request_id, op, status = raw.get("id"), raw.get("opId"), raw.get("status")
    legacy = payload.get("request") if isinstance(payload.get("request"), dict) else {}
    if (not isinstance(status, str) or status not in _OPERATOR_STATES
            or not (isinstance(request_id, str) and _REQUEST_ID.fullmatch(request_id)
                    or (not history and modern and request_id is None and status in ("not_accepted", "unknown")))
            or not (isinstance(op, str) and _OP_ID.fullmatch(op)
                    or (modern and op is None and (history or status in ("not_accepted", "unknown"))))
            or (expected_id and request_id not in (None, expected_id))
            or (expected_op and op not in (None, expected_op))
            or (db and op is not None and op not in _DB_OPS)
            or (modern and (legacy.get("id", request_id) != request_id or (op and legacy.get("opId", op) != op)))
            or (status in ("pending", "approved", "completed") and (
                payload.get("ok", True) is not True or legacy.get("status", status) != status
                or (modern and raw.get("code", status) != status)))):
        _operator_problem("invalid_receipt", "未能确认请求回执。请在原站点用 operator mine 或原编号核对，避免重复提交。",
                          "verify_result", request_id=expected_id)
    code = raw.get("code") if modern else None
    if not modern and status == "rejected" and not raw.get("approvedBy"):
        if raw.get("preflightReason") or (not raw.get("rejectedAt") and raw.get("error")):
            status, code = "not_accepted", raw.get("preflightReason")
        else:
            code = "rejection_unknown"
    shell_warning = False
    legacy_exit = None
    if op == "shell.run" and status == "completed" and (not modern or "result" in legacy):
        result = legacy.get("result")
        details = result.get("details") if isinstance(result, dict) else None
        exit_code = details.get("exitCode") if isinstance(details, dict) else None
        if type(exit_code) is not int:
            status, code = "unknown", "execution_unknown"
        elif exit_code != 0:
            status, code = "failed", "shell_exit_nonzero"
        else:
            legacy_exit = exit_code
            stderr = details.get("stderr")
            shell_warning = isinstance(stderr, str) and bool(stderr.strip())
    default_code, action, message = _OPERATOR_STATES[status]
    if status == "expired" and code == "release_log_source_expired" and op == "release.restore-logs":
        message = "主控重启，待核对的日志原文已清除，未执行。请用原始备份重新申请。"
    elif status in ("not_accepted", "unknown", "failed", "rejected") and isinstance(code, str) and code in _OPERATOR_REASONS:
        message = ("预检未受理，未进入待审批。" if status == "not_accepted" else "") + _OPERATOR_REASONS[code]
        action = {"database_project_key_required": "use_project_key", "unknown_operation": "discover",
                  "operator_queue_full": "retry_later", "forbidden": "check_access"}.get(code, action)
    else:
        code = default_code
    if modern and status in ("not_accepted", "failed", "unknown") and raw.get("nextAction") in (
            "fix_request", "use_project_key", "check_access", "discover", "retry_later", "stop", "verify_result"):
        action = raw["nextAction"]
    data = {"id": request_id or expected_id, "opId": op or expected_op, "status": status, "code": code,
            "nextAction": action, "message": message,
            "retryable": modern and raw.get("retryable") is True and status in ("expired", "not_accepted")}
    if ((modern and "verification" in raw and op in ("shell.run", "host.stats") and status in ("completed", "failed"))
            or (op in ("shell.run", "release.restore-logs", "database.sqlserver-preview", "database.sqlserver-upgrade", *_MAINTENANCE_OPS) and status == "completed")):
        proof = _operator_verification(raw, status, code)
        if op == "shell.run" and legacy_exit == 0 and (not modern or "verification" not in raw):
            proof = {"kind": "process_exit", "exitCode": 0}
        if proof is not None and op == "shell.run" and "result" in legacy:
            result = legacy["result"]
            details = result.get("details") if isinstance(result, dict) else None
            value = details.get("exitCode") if isinstance(details, dict) else None
            if type(value) is not int or value != proof["exitCode"]:
                proof = None
        if proof is not None:
            data["verification"] = proof
            if proof["kind"] == "process_exit" and status == "completed":
                if shell_warning or proof.get("stderrPresent"):
                    proof["stderrPresent"] = True
                    data.update(nextAction="verify_result", retryable=False,
                                message="进程退出码为零，但有标准错误输出。请核实目标是否生效，勿直接重放。")
                elif modern and raw.get("nextAction") == "verify_result":
                    data.update(nextAction="verify_result", message="命令已结束。请核实实际结果，勿直接重放。")
            if proof["kind"] == "sqlserver_upgrade":
                data["message"] = "已授权原库升级，尚未迁移。按获批提交开启迁移并部署，种子保持关闭，随后核验原库。"
            if proof["kind"] == "sqlserver_preview":
                data["message"] = "预览库与账号已准备。请在授权窗口内按批准的提交部署，核实迁移、授权和业务结果。"
        elif status == "completed":
            data.update(status="unknown", code="execution_unknown", nextAction="verify_result",
                        message="回执与执行证据不一致，请核实结果，禁止重放。", retryable=False)
    for key in ("requestedAt", "updatedAt", "approvedAt", "rejectedAt", "finishedAt"):
        stamp = raw.get(key)
        if isinstance(stamp, str) and re.fullmatch(r"\d{4}-\d\d-\d\d(?:T[0-9:.+-]{5,24}Z?)?", stamp):
            data[key] = stamp
    return data


def _operator_finish(data: dict[str, Any], *, db: bool = False, timed_out: bool = False) -> None:
    status, rid = data["status"], data["id"]
    message = (f"请求 {rid} " if rid else "") + data["message"]
    if status == "completed":
        ok(data, note=message)
    if status in ("pending", "approved"):
        if timed_out:
            data["timedOut"] = True
            message += "本次等待已结束，原请求未取消。"
        message += f"请用 {'db' if db else 'operator'} status {rid} 核对，勿重复提交。"
        if _HUMAN:
            print("[WAIT] " + message)
            sys.exit(3)
    extra = {"approvalState": status, "data": data}
    if db and status in ("rejected", "failed", "expired", "not_accepted"):
        extra["request"] = data  # 兼容旧 db status 读取失败回执的字段。
    die(message, code=3 if status in ("pending", "approved", "unknown") else 1, extra=extra)


def _db_receipt(payload: Any, *, expected_op: str | None = None, expected_id: str | None = None) -> None:
    _operator_finish(_operator_receipt(payload, expected_op=expected_op, expected_id=expected_id, db=True), db=True)


def _operator_timeout(args: argparse.Namespace) -> int | None:
    timeout = getattr(args, "timeout", None)
    if timeout is not None and not 1 <= timeout <= 3600:
        _operator_problem("invalid_request", "等待时间须为 1 至 3600 秒。", "fix_request", exit_code=2)
    return timeout


def _operator_status(rid: str, timeout: int | None, *, op: str | None = None, db: bool = False,
                     last_status: str | None = None) -> None:
    if not _REQUEST_ID.fullmatch(rid):
        _operator_problem("invalid_request", "请使用原请求编号。", "fix_request", exit_code=2)
    deadline = time.monotonic() + timeout if timeout else None
    interrupted = consecutive = 0
    last_error = None
    data = None
    while True:
        remaining = deadline - time.monotonic() if deadline is not None else 15
        if remaining <= 0:
            break
        try:
            payload = _operator_http("GET", f"{_OPERATOR_BASE}/requests/{rid}", request_id=rid,
                                     waiting=deadline is not None, timeout=min(15, remaining))
        except _ReceiptReadInterrupted as exc:
            interrupted += 1
            consecutive += 1
            last_error = exc.code
            if consecutive == 1:
                print(f"[WAIT] 请求 {rid} 暂时无法读取回执（{last_error}），仅继续查询原编号。", file=sys.stderr, flush=True)
            # 主控重启后错开并发重连，网关要求等待更久时仍受原等待期限约束。
            delay = max(exc.retry_after, (1, 2, 4, 5)[min(3, consecutive - 1)] + secrets.randbelow(251) / 1000)
        else:
            data = _operator_receipt(payload, expected_id=rid, expected_op=op, db=db)
            consecutive = 0
            if deadline is None or data["status"] not in ("pending", "approved"):
                break
            if last_status != data["status"]:
                print(f"[WAIT] 请求 {rid} {data['message']}正在等待，最多 {timeout} 秒。", file=sys.stderr, flush=True)
            op, last_status = data["opId"], data["status"]
            delay = 2
        remaining = deadline - time.monotonic()
        if remaining > 0:
            time.sleep(min(delay, remaining))
    if consecutive or data is None:
        # 已知的 pending/approved 只证明此前已受理，不能推断当前结果。
        resume = f"cdscli {'db' if db else 'operator'} wait {rid}"
        data = {"id": rid, "opId": op, "status": "unknown", "code": "response_unknown", "timedOut": True,
                "nextAction": "verify_result", "retryable": False,
                "message": f"本次等待结束，未能确认最新结果。请在原站点用原凭据运行 {resume}，勿重复提交。"}
        if last_status:
            data["lastKnownStatus"] = last_status
    if interrupted:
        data.update(interruptedReads=interrupted, lastReadError=last_error)
    _operator_finish(data, db=db, timed_out=deadline is not None and time.monotonic() >= deadline)


def _operator_capabilities(payload: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    if payload is None:
        payload = _operator_http("GET", _OPERATOR_BASE + "/capabilities")
    ops = payload.get("ops")
    if payload.get("ok") is not True or not isinstance(ops, list):
        _operator_problem("invalid_capabilities", "无法确认当前站点的操作目录，未提交。请核对站点版本和权限。", "check_access")
    public = {}
    for item in ops:
        item = item if isinstance(item, dict) else {}
        op, required, optional = item.get("id"), item.get("requiredArgs"), item.get("optionalArgs", [])
        if (not isinstance(op, str) or not _OP_ID.fullmatch(op) or op in public
                or not isinstance(required, list) or not isinstance(optional, list)
                or not all(isinstance(k, str) and re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_]{0,63}", k) for k in required + optional)
                or item.get("danger") not in ("safe", "sensitive", "destructive")
                or type(item.get("requiresProjectKey")) is not bool or type(item.get("requestable")) is not bool):
            _operator_problem("invalid_capabilities", "操作目录不完整，未提交。请核对当前站点版本。", "discover")
        name = item.get("name")
        name = name.split("(")[0].strip() if isinstance(name, str) else ""
        public[op] = {"id": op, "name": name if re.fullmatch(r"[\w .-]{1,100}", name) else op, "danger": item["danger"],
                      "requiredArgs": required, "optionalArgs": optional,
                      "requiresProjectKey": item["requiresProjectKey"], "requestable": item["requestable"]}
    return list(public.values())


def _operator_args(filename: str) -> dict[str, Any]:
    def unique(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise ValueError()
        return obj
    try:
        data = json.loads(Path(filename).read_text(encoding="utf-8"), object_pairs_hook=unique)
        if not isinstance(data, dict):
            raise ValueError()
        json.dumps(data, allow_nan=False, ensure_ascii=False).encode("utf-8")
        return data
    except (OSError, ValueError, RecursionError):
        _operator_problem("invalid_request", "未提交。请提供无重复字段的 UTF-8 JSON 参数对象。", "fix_request",
                          exit_code=2, status="not_accepted")


def _approval_purpose(args: argparse.Namespace) -> dict:
    # Distinct from execution args and never a source of permissions.
    value = getattr(args, "purpose", None)
    if value is None and getattr(args, "op_id", None) != "shell.run":
        return {}
    if (not value or not value.strip() or len(value) > 300 or
            re.search(r"[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]|://\S+@|-----BEGIN .*PRIVATE KEY|"
                      r"\b(?:password|passwd|token|secret|api[_-]?key)\s*[:=]", value, re.I)):
        _operator_problem("invalid_request", "请由智能体用 --purpose 简述用途和预期结果（单行 1–300 字，不含凭据）。",
                          "fix_request", exit_code=2, status="not_accepted")
    return {"purpose": value.strip()}


def cmd_operator(args: argparse.Namespace) -> None:
    action = args.operator_action
    timeout = _operator_timeout(args)  # 参数不合法时，必须在提交之前停止。
    if action in ("status", "wait"):
        _operator_status(args.request_id, timeout)
    if action == "mine":
        if not 1 <= args.limit <= 100:
            _operator_problem("invalid_request", "请查看最近 1 至 100 笔请求。", "fix_request", exit_code=2)
        payload = _operator_http("GET", f"{_OPERATOR_BASE}/mine?limit={args.limit}")
        receipts = payload.get("receipts")
        if payload.get("ok") is not True or not isinstance(receipts, list):
            _operator_problem("invalid_receipt", "无法读取本人记录，请核对原站点和凭据，勿重发。", "check_access")
        ok({"receipts": [_operator_receipt({"receipt": r}, history=True) for r in receipts]},
           note="仅查询当前凭据的近期回执。按编号核实结果，不能据此认定通知送达或自动重提。")
    if action == "capabilities":
        ok({"ops": _operator_capabilities()}, note="可申请的操作仍需 CDS 核对权限和审批。")
    purpose = _approval_purpose(args)
    params = _operator_args(args.args_file)
    project = os.environ.get("CDS_PROJECT_ID", "").strip()
    if project and params.get("projectId", project) != project:
        _operator_problem("project_mismatch", _OPERATOR_REASONS["project_mismatch"], "check_access",
                          exit_code=2, status="not_accepted")
    capability = next((op for op in _operator_capabilities() if op["id"] == args.op_id), None)
    if capability and not capability["requestable"] and capability["requiresProjectKey"]:
        _operator_problem("database_project_key_required", _OPERATOR_REASONS["database_project_key_required"],
                          "use_project_key", exit_code=2, status="not_accepted")
    if not capability or not capability["requestable"]:
        _operator_problem("unavailable_operation", "当前身份无法申请该操作，未提交。请用 operator capabilities 核对。", "discover",
                          exit_code=2, status="not_accepted")
    required = set(capability["requiredArgs"])
    if not required <= params.keys() <= required.union(capability["optionalArgs"]):
        _operator_problem("invalid_request", "参数与操作目录不一致，未提交。请核对必填和可选参数。", "fix_request",
                          exit_code=2, status="not_accepted")
    payload = _operator_http("POST", _OPERATOR_BASE + "/request", body={"opId": args.op_id, "args": params, **purpose})
    data = _operator_receipt(payload, expected_op=args.op_id)
    if timeout and data["status"] in ("pending", "approved"):
        print(f"[WAIT] 原请求编号 {data['id']}，正在查询执行结果。", file=sys.stderr, flush=True)
        _operator_status(data["id"], timeout, op=args.op_id, last_status=data["status"])
    _operator_finish(data)


def _preview_block(message: str, code: str = "sqlserver_preview_config") -> NoReturn:
    die(message, code=2, extra={"data": {"status": "blocked", "code": code, "message": message}})


def _preview_read(path: str) -> dict[str, Any]:
    # A failed inspection cannot have created an approval. Don't suggest receipt recovery or a replay.
    try:
        result = _call("GET", path, quiet=True, protected=True)
    except (OSError, http.client.HTTPException, ValueError, RecursionError):
        result = None
    if isinstance(result, dict) and not result.get("__error__"):
        return result
    if isinstance(result, dict) and result.get("status") in (401, 403):
        _preview_block("当前身份无法读取项目配置，请先核对原工作区的项目授权。未提交申请。", "check_access")
    if isinstance(result, dict) and result.get("status") == 409 and isinstance(result.get("body"), dict):
        code = result["body"].get("code")
        if isinstance(code, str) and code.startswith("sqlserver_") and code in _OPERATOR_REASONS:
            _preview_block(_OPERATOR_REASONS[code], code)
    _preview_block("暂时无法完成只读检查，未提交申请。请核对站点后重查。", "check_unavailable")


def _preview_profiles(project: str, branch: str):
    """Only read the masked effective config. Never return a raw response to the caller."""
    cfg = _preview_read(f"/api/branches/{branch}/effective-config")
    if cfg.get("projectId") != project or cfg.get("branchId") != branch:
        _preview_block("无法确认分支所属项目，已停止检查。", "project_mismatch")
    if not isinstance(cfg.get("profiles"), list):
        _preview_block(f"未读到分支 {branch} 的服务配置，无法判断是否共享。")
    for profile in cfg["profiles"]:
        if not isinstance(profile, dict) or profile.get("envError") or not isinstance(profile.get("envProvenance"), list):
            _preview_block(f"分支 {branch} 的生效配置不完整，无法判断是否共享。")
        env = {}
        for item in profile["envProvenance"]:
            if (not isinstance(item, dict) or not isinstance(item.get("key"), str)
                    or not isinstance(item.get("value"), str) or item["key"] in env):
                _preview_block(f"分支 {branch} 的环境变量无法核对。")
            env[item["key"]] = item["value"]
        yield profile, env


def _preview_host(value: str) -> str | None:
    try:
        return urllib.parse.urlsplit(value).hostname
    except ValueError:
        return None


def _preview_target(args: argparse.Namespace) -> tuple[str, str, list[str]]:
    auth = _credential_summary(getattr(args, "instance", None), workspace=getattr(args, "workspace_binding", None))
    project = args.project or auth["projectId"]
    if auth["conflicts"] or (auth["projectId"] and project != auth["projectId"]):
        _preview_block("当前绑定与目标项目不一致，已停止检查。", "project_mismatch")
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}", project or ""):
        _preview_block("未能定位项目，请先核对已有项目绑定。", "project_mismatch")
    name = None
    if not args.branch:
        try:
            name = subprocess.check_output(["git", "branch", "--show-current"], text=True,
                                           stderr=subprocess.DEVNULL).strip()
        except (subprocess.CalledProcessError, OSError):
            pass
        if not name:
            _preview_block("未找到当前 Git 分支，请从项目分支列表确定预览分支。")
    branches = _preview_read(f"/api/branches?project={project}").get("branches")
    if (not isinstance(branches, list) or any(
            not isinstance(b, dict) or b.get("projectId") != project or not isinstance(b.get("id"), str)
            or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}", b["id"]) for b in branches)):
        _preview_block("项目分支列表不完整，无法判断是否共享。", "project_mismatch")
    field, value = ("id", args.branch) if args.branch else ("branch", name)
    targets = [b for b in branches if b.get(field) == value]
    if len(targets) != 1:
        _preview_block("没有唯一匹配的预览分支，请核对项目分支列表。")
    branch = targets[0]["id"]
    if sum(b["id"] == branch for b in branches) != 1:
        _preview_block("项目分支记录重复，无法确认目标。")
    return project, branch, [b["id"] for b in branches if b["id"] != branch]


def _preview_check_peers(project: str, peers: list[str], aliases: set[str], sql: str, database: str) -> None:
    # Include idle branches. This is an early warning; the server rechecks unmasked bindings at approval.
    conflicts = []
    for other in peers:
        for _, peer in _preview_profiles(project, other):
            if any(_preview_host(v) in aliases for v in peer.values()):
                conflicts.append(other + "（共用配置服务）")
                break
            if (peer.get("CDS_SQL_RESOURCE") == sql
                    and peer.get("DatabaseMigration__TargetDatabase", "").lower() == database.lower()):
                conflicts.append(other + "（共用目标库）")
                break
    if conflicts:
        _preview_block("初始化可能影响分支 " + "、".join(conflicts) + "。请先隔离，未提交申请。",
                       "sqlserver_preview_shared")


def _upgrade_schema(history, tables):
    def identifiers(items, pattern):
        return (isinstance(items, list) and 0 < len(items) <= 1024
                and all(isinstance(v, str) and re.fullmatch(pattern, v) for v in items)
                and len(set(items)) == len(items))

    if (not identifiers(history, r"[A-Za-z0-9_]{1,150}") or len(history) > 256 or sorted(history) != history
            or not isinstance(tables, dict) or not 0 < len(tables) <= 256
            or any(not re.fullmatch(r"dbo\.[A-Za-z_][A-Za-z0-9_]{0,127}", name)
                   or name.lower() == "dbo.__efmigrationshistory"
                   or not identifiers(cols, r"[A-Za-z_][A-Za-z0-9_]{0,127}") for name, cols in tables.items())):
        _preview_block("请核对 EF 迁移顺序及 dbo 业务表和列的完整清单。", "sqlserver_upgrade_drift")


def _upgrade_baseline(args, commit):
    # Read the committed application schema, never execute repository code.
    try:
        root = Path(subprocess.check_output(["git", "rev-parse", "--show-toplevel"],
                                            text=True, stderr=subprocess.DEVNULL).strip()).resolve()
        def path_in_repo(filename):
            return Path(filename).resolve().relative_to(root).as_posix()

        def git(*params):
            return subprocess.check_output(["git", "-C", str(root), *params],
                                           text=True, stderr=subprocess.DEVNULL, timeout=15)
        prefix = path_in_repo(args.migrations)
        files = git("ls-tree", "--name-only", commit + ":" + prefix).splitlines()
        history = sorted(n[:-3] for n in files if re.fullmatch(r"\d{14}_[A-Za-z0-9_]+\.cs", n))
        tables = {}
        for filename in args.baseline:
            content = json.loads(git("show", commit + ":" + path_in_repo(filename)).lstrip("\ufeff"))
            if content["Schema"] != "dbo":
                raise ValueError()
            for table in content["Tables"]:
                name = "dbo." + table["Name"]
                if name in tables:
                    raise ValueError()
                tables[name] = [c["Name"] for c in table["Columns"]]
    except (subprocess.SubprocessError, OSError, KeyError, ValueError, TypeError):
        _preview_block("请核对本地是否包含部署提交、该上下文的迁移目录和全部结构基线。未提交申请。")
    _upgrade_schema(history, tables)
    return history, tables


def _inspect_sql_columns(raw, requested):
    def valid(value):
        return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_]{1,128}", value)

    def invalid():
        _preview_block("当前站点未返回完整的列检查结果。不要凭列名推断中文兼容性。", "check_unavailable")

    if not isinstance(raw, dict) or not valid(raw.get("databaseCollation")):
        invalid()
    rows = raw.get("columns")
    if not isinstance(rows, list) or len(rows) != len(requested):
        invalid()
    safe = []
    for name, row in zip(requested, rows):
        if (not isinstance(row, dict) or row.get("name") != name or not valid(row.get("type"))
                or not (row.get("collation") is None or valid(row.get("collation")))
                or row.get("encoding") not in ("unicode", "utf8", "gbk", "western", "unknown")
                or type(row.get("maxBytes")) is not int or row.get("maxBytes") < -1
                or not (row.get("codePage") is None or type(row.get("codePage")) is int)
                or row.get("defaultKind") not in ("none", "undisclosed", "text", "question-mark")):
            invalid()
        fact = {k: row.get(k) for k in ("name", "type", "maxBytes", "collation", "codePage", "encoding", "defaultKind")}
        if row["defaultKind"] in ("text", "question-mark"):
            text = row.get("defaultText")
            if not isinstance(text, str) or not re.fullmatch(r"[一-鿿，。！？、? …]{0,128}", text):
                invalid()
            fact["defaultText"] = text
        safe.append(fact)
    return {"databaseCollation": raw["databaseCollation"], "columns": safe}


def _preview_data(args, result, target, env, timeout):
    """Recovery, additive API reads and one-shot imports have separate approvals."""
    action = args.data_action
    build = None
    if args.tool_digest is not None or args.tool_dll is not None:
        if (action != "examples" or not re.fullmatch(r"sha256:[a-f0-9]{64}", args.tool_digest or "")
                or not re.fullmatch(r"[A-Za-z][A-Za-z0-9_.]{0,100}\.PreviewData\.dll", args.tool_dll or "")):
            _preview_block("仅 examples 可同时指定独立工具的构建摘要和入口 DLL 文件名。")
        build = {"digest": args.tool_digest, "dll": args.tool_dll}
    if action == "inspect":
        if args.submit or args.table or args.failed_run or args.expected_rows is not None:
            _preview_block("inspect 只核验结构和列信息，不提交操作。")
        ok(result, note="已核对原库绑定与结构。列编码不保证应用参数、长度和业务行回读正确。")
    if args.column or (action != "examples" and args.expected_rows is not None) or (action != "close" and args.failed_run):
        _preview_block("请分开核验列、收尾失败部署、追加读权和写入样本。")
    if any(env.get("DatabaseMigration__" + k) != "false" for k in ("Enabled", "SeedEnabled")):
        _preview_block("先核对迁移和种子开关均已关闭。")
    if set(result["readTables"]) != set(result["authorizedTables"]):
        _preview_block("业务读权与签名记录不一致，请核实原授权。", "sqlserver_upgrade_drift")
    op = "database.sqlserver-" + action
    params = dict(target, commitSha=result["commitSha"])
    sample = result.get("example", {})
    if action != "retire" and sample.get("status") == "verify":
        _preview_block("样本结果待核实。先查原回执和业务行，确认后用 retire 回收原账号。", "sqlserver_examples_pending")
    if action == "retire":
        if args.table or sample.get("status") != "verify" or sample.get("startedAt", 0) > time.time() * 1000 - 300_000:
            _preview_block("只有样本结果未确认且已满 5 分钟才能复核并回收原账号。")
        params.update(startedAt=sample["startedAt"])
    elif action == "close":
        old = result.get("upgrade", {})
        if (result["status"] != "verify" or not old.get("backupId") or old.get("expires", 0) > time.time() * 1000
                or args.table or not re.fullmatch(r"dr_[0-9a-f]{24}", args.failed_run or "")):
            _preview_block("仅可核实已过期且有备份的失败单。请指定原失败部署 --failed-run。", "sqlserver_review_required")
        params.update(failedRunId=args.failed_run, backupId=old["backupId"])
    else:
        if result["status"] in ("approved", "verify"):
            _preview_block("原升级尚未收尾，请先核对原单。", "sqlserver_upgrade_active")
        if not 1 <= len(args.table) <= 16 or any(t not in result["tables"] for t in args.table) or len(set(t.lower() for t in args.table)) != len(args.table):
            _preview_block("请逐项指定原库中 1 至 16 张不同的 dbo 业务表。")
        if action == "reads":
            new = [t for t in args.table if t not in result["authorizedTables"]]
            if not new:
                ok(result, note="这些表已有业务查询权限，未提交申请。")
            if len(new) + len(result["authorizedTables"]) > 16:
                _preview_block("含现有读权最多允许 16 张表。")
            params.update(readTables=new)
        else:
            if not args.expected_rows or not 1 <= args.expected_rows <= 1000:
                _preview_block("请通过 --expected-rows 指明预计追加的总行数，范围为 1 至 1000。")
            if result.get("example", {}).get("commitSha") == result["commitSha"]:
                _preview_block("同一提交已有样本任务，请核对原申请。", "sqlserver_examples_pending")
            params.update(insertTables=args.table, expectedRows=args.expected_rows, toolBuild=build)
    capability = next((item for item in _operator_capabilities() if item["id"] == op), None)
    if not capability or not capability["requiresProjectKey"] or set(capability["requiredArgs"]) != set(params):
        _preview_block("当前站点未提供此操作，不得改用初始化、空迁移或任意 SQL。", "unsupported")
    if not args.submit:
        ok(dict(result, operation=op, proposed=params, requestable=capability["requestable"]),
           note="仅核对绑定和目标。提交时平台还会校验备份或工具镜像，未发起申请。")
    if not capability["requestable"]:
        _preview_block("请复用目标项目身份提交。", "database_project_key_required")
    if not args.purpose:
        _preview_block("请由智能体说明目的、核对依据和预期影响。")
    payload = _operator_http("POST", _OPERATOR_BASE + "/request", timeout=90,
                             body={"opId": op, "args": params, **_approval_purpose(args)})
    receipt = _operator_receipt(payload, expected_op=op, db=True)
    if timeout and receipt["status"] in ("pending", "approved"):
        print(f"[WAIT] 原请求编号 {receipt['id']}，正在查询执行结果。", file=sys.stderr, flush=True)
        _operator_status(receipt["id"], timeout, op=op, db=True, last_status=receipt["status"])
    _operator_finish(receipt, db=True)


def cmd_db_upgrade_plan(args: argparse.Namespace) -> None:
    timeout = _operator_timeout(args)
    project, branch, _ = _preview_target(args)
    selected = [(p, e) for p, e in _preview_profiles(project, branch) if e.get("CDS_SQL_RESOURCE")
                and e.get("DatabaseMigration__TargetDatabase") and (not args.profile or args.profile == p.get("profileId"))]
    if len(selected) != 1:
        _preview_block("请选择一个已绑定预览库的服务。")
    profile, env = selected[0]
    database = env["DatabaseMigration__TargetDatabase"]
    resource = env["CDS_SQL_RESOURCE"]
    if (env.get("CDS_PROJECT_ID") != project or env.get("CDS_BRANCH") != branch
            or not re.fullmatch(r"infra:[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", resource)
            or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,127}", database)
            or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,199}", profile.get("profileId", ""))):
        _preview_block("项目、服务与预览库绑定不一致。")
    target = dict(projectId=project, branchId=branch, profileId=profile["profileId"], resourceId=resource, database=database)
    query = urllib.parse.urlencode({"profile": target["profileId"], "database": database})
    requested = getattr(args, "column", [])
    if requested:
        if (len(requested) > 16 or len(set(requested)) != len(requested)
                or not all(re.fullmatch(r"dbo\.[A-Za-z_][A-Za-z0-9_]{0,127}\.[A-Za-z_][A-Za-z0-9_]{0,127}", v) for v in requested)):
            _preview_block("请逐项指定最多 16 个不同的 dbo.表名.列名。")
        query += "&" + urllib.parse.urlencode({"columns": ",".join(requested)})
    route = f"/api/branches/{branch}/resources/{urllib.parse.quote(resource, safe='')}/data/sqlserver-schema?{query}"
    actual = _preview_read(route)
    if any(actual.get(k) != v for k, v in target.items()):
        _preview_block("返回的库与当前项目或分支不符。", "project_mismatch")
    history, tables = actual.get("history"), actual.get("tables")
    _upgrade_schema(history, tables)
    commit = actual.get("commitSha")
    phase = actual.get("status")
    reads = actual.get("readTables")
    authorized = actual.get("authorizedTables")
    if (not isinstance(commit, str) or not re.fullmatch("[a-f0-9]{40}", commit)
            or phase not in ("initialized", "upgraded", "approved", "verify", "expired")
            or not all(isinstance(values, list) and all(isinstance(t, str) and t in tables for t in values)
                       for values in (reads, authorized))):
        _preview_block("原库迁移或授权信息不完整，请核对原始绑定。")
    result = dict(**target, commitSha=commit, status=phase, history=history, tables=tables,
                  tableCount=len(tables), columnCount=sum(map(len, tables.values())),
                  readTables=reads, authorizedTables=authorized)
    if type(actual.get("readExpires")) is int:
        result["readExpires"] = actual["readExpires"]
    for key, timestamp in (("upgrade", "expires"), ("lastUpgrade", "completedAt")):
        proof = actual.get(key)
        if isinstance(proof, dict) and type(proof.get(timestamp)) is int and isinstance(proof.get("commitSha"), str) \
                and re.fullmatch("[a-f0-9]{40}", proof["commitSha"]):
            result[key] = {name: proof[name] for name in ("commitSha", timestamp)}
            if isinstance(proof.get("backupId"), str) and re.fullmatch("[a-f0-9]{32}", proof["backupId"]):
                result[key]["backupId"] = proof["backupId"]
    for key, timestamp in (("failedUpgrade", "closedAt"), ("example", "startedAt")):
        info = actual.get(key)
        if (isinstance(info, dict) and type(info.get(timestamp)) is int and isinstance(info.get("commitSha"), str)
                and re.fullmatch("[a-f0-9]{40}", info["commitSha"])):
            if key == "failedUpgrade" and re.fullmatch(r"dr_[a-f0-9]{24}", str(info.get("failedRunId", ""))):
                result[key] = {k: info[k] for k in ("commitSha", "closedAt", "failedRunId")}
            if key == "example" and info.get("status") in ("verify", "completed", "retired"):
                result[key] = {k: info[k] for k in ("commitSha", "startedAt", "status")}
                if type(info.get("rows")) is int:
                    result[key]["rows"] = info["rows"]
    if requested:
        result["inspection"] = _inspect_sql_columns(actual.get("inspection"), requested)
    if hasattr(args, "data_action"):
        _preview_data(args, result, target, env, timeout)
        return
    if not args.migrations and not args.baseline and not args.submit and not args.read_table:
        ok(result, note=f"已核对 {database} 的 {len(history)} 条迁移记录和 {len(tables)} 张业务表。未提交申请。")
    if not args.migrations or not args.baseline:
        _preview_block("升级需要指定单个 EF 迁移目录和该上下文完整的结构基线。未提交申请。")
    expected, columns = _upgrade_baseline(args, commit)
    if (history != expected[:len(history)] or set(reads) != set(authorized)
            or any(not set(cols).issubset(columns.get(name, [])) for name, cols in tables.items())):
        _preview_block("原库历史、已授权表或现有列不匹配，停止升级。", "sqlserver_upgrade_drift")
    additions = list(dict.fromkeys(authorized + args.read_table))
    if len(additions) > 16 or any(t not in columns for t in additions):
        _preview_block("请核对拟授权的表，含已有授权最多 16 张业务表。")
    if phase in ("approved", "verify"):
        _preview_block("已有升级获批或待核实。请检查原申请和部署，勿重复提交。", "sqlserver_upgrade_active")
    if not expected[len(history):]:
        if ({k: sorted(v) for k, v in tables.items()} != {k: sorted(v) for k, v in columns.items()}
                or additions != authorized):
            _preview_block("没有新增迁移，但结构或读权仍有差异，请单独核实。", "sqlserver_upgrade_drift")
        ok(dict(result, pending=[]), note="结构与历史匹配，新增迁移 0 条，未提交申请。")
    if any(env.get("DatabaseMigration__" + k) != "false" for k in ("Enabled", "SeedEnabled")):
        _preview_block("申请升级前请核对迁移和种子开关均为关闭。")
    op = "database.sqlserver-upgrade"
    params = dict(**target, commitSha=commit, history=expected, tables=columns, readTables=additions)
    capability = next((item for item in _operator_capabilities() if item["id"] == op), None)
    if not capability or not capability["requiresProjectKey"] or set(capability["requiredArgs"]) != set(params):
        _preview_block("当前站点尚未支持此增量升级合同，勿改用首次初始化。", "unsupported")
    if not args.submit:
        ok(dict(result, pending=expected[len(history):], proposedReadTables=additions,
                targetTables=len(columns), targetColumns=sum(map(len, columns.values())),
                requestable=capability["requestable"]), note="仅核验原库和目标提交，未提交申请。")
    if not capability["requestable"]:
        _preview_block("请复用项目授权向原站提交升级。", "database_project_key_required")
    payload = _operator_http("POST", _OPERATOR_BASE + "/request", body={"opId": op, "args": params, **_approval_purpose(args)})
    receipt = _operator_receipt(payload, expected_op=op, db=True)
    if timeout and receipt["status"] in ("pending", "approved"):
        print(f"[WAIT] 原请求编号 {receipt['id']}，正在查询执行结果。", file=sys.stderr, flush=True)
        _operator_status(receipt["id"], timeout, op=op, db=True, last_status=receipt["status"])
    _operator_finish(receipt, db=True)


def cmd_db_preview_plan(args: argparse.Namespace) -> None:
    """Collect unambiguous inputs for the existing approval flow. No provisioning or request."""
    project, branch, peers = _preview_target(args)
    profiles = [(profile, env) for profile, env in _preview_profiles(project, branch)
                if env.get("CDS_SQL_RESOURCE") and env.get("DatabaseMigration__TargetDatabase")
                and (not args.profile or profile.get("profileId") == args.profile)]
    if len(profiles) != 1:
        _preview_block("未找到绑定预览库的服务。" if not profiles else "多个服务绑定了预览库，请确定要初始化的服务。")
    profile, env = profiles[0]
    profile_id = profile.get("profileId")
    sql, database = env["CDS_SQL_RESOURCE"], env["DatabaseMigration__TargetDatabase"]
    if (not isinstance(profile_id, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}", profile_id)
            or not re.fullmatch(r"infra:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", sql)
            or not re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_]{0,127}", database)
            or env.get("CDS_PROJECT_ID") != project or env.get("CDS_BRANCH") != branch
            or env.get("DatabaseMigration__Server") != sql[6:] + ",1433"):
        _preview_block("服务配置和目标项目、分支或数据库不一致。")
    services = _preview_read(f"/api/infra?project={project}").get("services")
    if not isinstance(services, list) or not all(isinstance(s, dict) for s in services):
        _preview_block("未读到项目资源，无法识别配置服务。")
    resources = [s for s in services if s.get("projectId") == project and s.get("scope") != "system"
                 and isinstance(s.get("id"), str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", s["id"])]
    meta = {_preview_host(v) for k, v in env.items() if k.lower() in ("apollo__metaserver", "apollo:metaserver")}
    configs = [(s, {s["id"].lower(), str(s.get("containerName") or "").lower()}) for s in resources]
    matched = [(s, aliases) for s, aliases in configs if meta & aliases]
    if len(matched) != 1 or not meta <= matched[0][1] or matched[0][0]["id"] == sql[6:]:
        _preview_block("无法把所有 Apollo 地址对应到同一个项目配置服务。")
    config, aliases = matched[0]
    _preview_check_peers(project, peers, aliases, sql, database)
    if profile.get("prebuilt") is not True or profile.get("isExtra") or any(
            env.get(k) != v for k, v in {"ASPNETCORE_ENVIRONMENT": "CdsPreview", "DOTNET_ENVIRONMENT": "CdsPreview",
                                         "current_env": "cds", "DatabaseMigration__Enabled": "false",
                                         "DatabaseMigration__SeedEnabled": "false"}.items()):
        _preview_block("请核对预构建服务的预览环境，迁移和样本开关需要保持关闭。")
    if config.get("status") != "running" or not any(
            s["id"] == sql[6:] and s.get("status") == "running" and s.get("containerPort") == 1433 for s in resources):
        _preview_block("未找到运行中的目标 SQL Server 或配置服务。")
    draft = {"projectId": project, "branchId": branch, "profileId": profile_id, "database": database,
             "resourceId": sql, "configResourceId": "infra:" + config["id"]}
    redis = [s for s in resources if s["id"] not in (config["id"], sql[6:]) and s.get("containerPort") == 6379
             and "redis" in str(s.get("dockerImage")).lower()]
    if len(redis) == 1 and redis[0].get("status") == "running":
        draft["redisResourceId"] = "infra:" + redis[0]["id"]
    op = "database.sqlserver-preview"
    capabilities = _operator_capabilities(_preview_read(_OPERATOR_BASE + "/capabilities"))
    capability = next((o for o in capabilities if o["id"] == op), None)
    if not capability:
        _preview_block("当前 CDS 尚未提供预览库初始化，请核对站点版本。", "unsupported")
    expected = set(draft) | {"redisResourceId", "mode", "login", "ownerProperty", "readTables"}
    if set(capability["requiredArgs"]) != expected or not capability["requiresProjectKey"]:
        _preview_block("当前站点与预览库申请格式不一致，未提交申请。", "unsupported")
    missing = [k for k in capability["requiredArgs"] if k not in draft]
    if _HUMAN:
        ok(note=f"已定位分支 {branch} 的目标库 {database}，未提交申请。仍需核实库内状态和外部使用方。")
    ok({"status": "draft", "opId": op, "args": draft, "unresolved": missing, "requestable": capability["requestable"]},
       note="只读草稿，未申请或修改数据库。请从项目配置和迁移代码补齐缺项，另核对空库与外部使用方。")


def _mongo_pages(args: argparse.Namespace, base: str, content: str) -> dict:
    if not 1 <= args.pages <= 10 or not 0 <= args.offset <= 100_000:
        die("只读翻页支持 1 至 10 页，起点为 0 至 100000 的整数。", code=2)
    offset = args.offset
    documents = []
    for index in range(args.pages):
        page = _call("POST", base + "/mongo/command", body={
            "database": args.database, "command": content, "offset": offset,
        }, timeout=45, protected=True)
        if not isinstance(page, dict) or not isinstance(page.get("documents"), list):
            die("MongoDB 没有返回有效结果，请核对站点版本。", code=3)
        if "offset" not in page:
            if not offset and args.pages == 1:
                return page
            die("站点未返回分页信息。请确认支持分页，并使用未指定 skip 的 find 查询。", code=2)
        rows = page["documents"]
        next_offset = page.get("nextOffset")
        if (page["offset"] != offset or page.get("branchId") != args.branch
                or page.get("resourceId") != args.resource or page.get("database") != args.database
                or len(rows) > 100 or (next_offset is not None and
                (type(next_offset) is not int or not rows or next_offset != offset + len(rows) or next_offset > 100_000))):
            die("MongoDB 返回的目标或分页起点不一致，已停止续读。", code=3)
        documents.extend(rows)
        if next_offset is None:
            break
        offset = next_offset
    return dict(page, documents=documents, offset=args.offset, pagesRead=index + 1)


def cmd_db(args: argparse.Namespace) -> None:
    """复用数据库工作台与具体 SQL 审批，不获取数据库密码或自行提升权限。"""
    if args.db_action in ("status", "wait"):
        _operator_status(args.request_id, _operator_timeout(args), db=True)
    project = args.project
    bound_project = os.environ.get("CDS_PROJECT_ID", "").strip()
    if bound_project and bound_project != project:
        _operator_problem("project_mismatch", _OPERATOR_REASONS["project_mismatch"], "check_access",
                          exit_code=2, status="not_accepted")
    branch_id = urllib.parse.quote(args.branch, safe="")
    branch = _operator_http("GET", f"/api/branches/{branch_id}").get("branch", {})
    if not isinstance(branch, dict) or branch.get("projectId") != project:
        _operator_problem("project_mismatch", "分支不属于指定项目，未执行数据库操作。请核对项目和分支。", "check_access",
                          exit_code=2, status="not_accepted")
    base = f"/api/branches/{branch_id}/resources"
    if args.db_action == "resources":
        ok(_call("GET", base))
    base += f"/{urllib.parse.quote(args.resource, safe='')}/data"
    if args.db_action == "tables":
        ok(_call("GET", base + "/tables", timeout=30))
    if args.db_action == "mongo-memory":
        sample = _call("GET", base + "/mongo/memory", timeout=20, protected=True, quiet=True)
        if not isinstance(sample, dict) or sample.get("scope") != "instance" or not isinstance(sample.get("wiredTiger"), dict):
            if isinstance(sample, dict) and sample.get("status") == 403:
                die("请核对项目访问权和 MongoDB 的 serverStatus 监控权限。", code=2)
            die("未取得实例内存。请核对 CDS 版本、资源和实例运行状态，不需要提交主机命令。", code=3)
        if sample.get("branchId") != args.branch or sample.get("resourceId") != args.resource:
            die("内存指标来源与请求目标不一致。", code=3)
        ok(sample, note="实例级采样。RSS 是进程常驻内存近似值，包含缓存，不能与 WiredTiger 用量相加。缺项不代表零。")
    if args.db_action == "mongo-collections":
        ok(_call("GET", base + "/mongo/collections?" + urllib.parse.urlencode({"database": args.database}), timeout=30))
    if args.db_action in ("mongo-query", "mongo-write"):
        try:
            content = pathlib.Path(args.input_file).read_text(encoding="utf-8")
            if not content.strip() or len(content) > 100_000:
                die("MongoDB 输入不能为空，且不能超过 100KB", code=2)
            if args.db_action == "mongo-query":
                ok(_mongo_pages(args, base, content))
            write = json.loads(content)
            if not isinstance(write, dict):
                die("MongoDB 写入文件必须为 JSON object", code=2)
            if write.get("database") not in (None, args.database):
                die("JSON 中的 database 与 --database 不一致，未提交", code=2)
            write["database"] = args.database
            if write.get("action") not in ("insertOne", "updateMany", "deleteMany", "createCollection", "dropCollection"):
                die("仅支持 insertOne/updateMany/deleteMany/createCollection/dropCollection；不执行任意 mongosh 脚本", code=2)
        except (OSError, ValueError, RecursionError):
            die("无法读取 MongoDB 文件。请核对 UTF-8 编码和文件格式。", code=2)
        payload = _operator_http("POST", _OPERATOR_BASE + "/request", body={"opId": "database.mongo", **_approval_purpose(args), "args": {
            "projectId": project, "branchId": args.branch, "resourceId": args.resource, "write": write,
        }})
        _db_receipt(payload, expected_op="database.mongo")
    try:
        sql = pathlib.Path(args.sql_file).read_text(encoding="utf-8") if args.sql_file else args.sql
    except (OSError, ValueError):
        die("无法读取 SQL 文件。请核对 UTF-8 编码和文件位置。", code=2)
    if not sql or not sql.strip() or len(sql) > 100_000:
        die("SQL 不能为空，且不能超过 100KB", code=2)
    if args.db_action == "query":
        ok(_call("POST", base + "/query", body={"sql": sql}, timeout=45))
    payload = _operator_http("POST", _OPERATOR_BASE + "/request", body={
        "opId": "database.sql", **_approval_purpose(args), "args": {
            "projectId": project, "branchId": args.branch, "resourceId": args.resource, "sql": sql,
        },
    })
    _db_receipt(payload, expected_op="database.sql")


def cmd_branch_deploy(args: argparse.Namespace) -> None:
    """触发 /api/branches/:id/deploy，SSE 截断后轮询状态直到稳定。

    输出契约（issue #554 修复——禁止把 IncompleteRead traceback 透给用户）：
      成功:  {ok: true, data: {stage: "deployed", branchStatus: "running",
                                services: [...], elapsed: N, ...}}
      失败:  {ok: false, error: "<reason>", data: {stage, branchStatus, ...}}

    stage 枚举:
      deploy_blocked_pending_import — 项目有 pending 待批准 import,先批准
      deploy_trigger_failed         — 触发请求都没握手成功（网络/凭据）
      deployed                       — branchStatus=running 即视为成功
      deploy_failed                 — branchStatus=error
      building_timeout              — 超时但 status 仍在中间态（building / pulling）
    """
    branch_id = args.id

    # Step 0: 项目级守门 —— 有未批准 pending-import 时禁止 deploy（issue #553 关联）
    # 只在能查到 branch 对应 project 时做，无 project / 无端点时跳过（best effort）
    pending_block = _check_blocking_pending_import(branch_id)
    if pending_block:
        die(pending_block["error"], code=2,
            extra={"data": {**pending_block,
                            "stage": "deploy_blocked_pending_import"}})

    # Step 1: 安全触发 deploy —— IncompleteRead 不再抛 traceback
    deploy_path = f"/api/branches/{urllib.parse.quote(branch_id)}/deploy"
    trigger_body: dict[str, Any] | None = None
    if getattr(args, "commit", None):
        trigger_body = {"commitSha": args.commit}
    trigger = _request_stream_safe("POST", deploy_path, body=trigger_body, timeout=args.timeout)

    # 触发失败,或者 HTTP 4xx/5xx (auth/not found/服务器错误)——立刻 fail,不进轮询。
    # 例外(#755):仅仅是触发 SSE 流被 socket 读超时截断(error 以 timeout_ 开头)时,
    # 服务端多半已经接受请求并进入 building —— 不 die,继续 fall through 到状态轮询,
    # 与 cmd_deploy 的守卫保持一致,避免误报 FAIL timeout_5s。
    trigger_status = trigger.get("status")
    trigger_http_error = isinstance(trigger_status, int) and trigger_status >= 400
    trigger_timed_out = (not trigger["triggered"]) and str(trigger.get("error") or "").startswith("timeout_")
    if trigger_http_error or (not trigger["triggered"] and not trigger_timed_out):
        die(f"deploy 触发失败: {_describe_trigger_failure(trigger)}",
            code=2 if trigger_status and trigger_status < 500 else 3,
            extra={
                "data": {
                    "stage": "deploy_trigger_failed",
                    "branchId": branch_id,
                    "triggerStatus": trigger_status,
                    "triggerBody": trigger.get("body"),
                    "triggerError": trigger.get("error"),
                    "errorType": trigger.get("errorType"),
                    "partial": trigger.get("partial", False),
                },
            })

    if trigger_timed_out:
        # #755:触发 SSE 被截断但服务端多半已接受,转入状态轮询而非误判失败
        print(f"[branch deploy] 触发流被截断({trigger.get('error')}),服务端可能已进入 building,转入状态轮询",
              file=sys.stderr)

    # 新版 CDS 在任何部署副作用前创建 DeploymentRun，并通过响应头返回 runId。
    # 一旦拿到 runId，CLI 只跟踪该账本，不再用 BranchEntry.status 猜测“本次”部署。
    trigger_headers = trigger.get("headers") or {}
    run_id = (trigger_headers.get("X-Cds-Deployment-Run-Id")
              or trigger_headers.get("X-CDS-Deployment-Run-Id")
              or trigger_headers.get("x-cds-deployment-run-id"))
    if run_id:
        started_at = time.time()
        deadline = started_at + args.timeout
        last_run: dict[str, Any] | None = None
        while time.time() < deadline:
            snapshot = _call(
                "GET",
                f"/api/deployment-runs/{urllib.parse.quote(str(run_id))}",
                timeout=30,
                quiet=True,
            )
            if isinstance(snapshot, dict) and snapshot.get("__error__"):
                time.sleep(2)
                continue
            run = snapshot.get("run") if isinstance(snapshot, dict) else None
            if not isinstance(run, dict):
                time.sleep(2)
                continue
            last_run = run
            status = run.get("status")
            if status in ("running", "failed", "cancelled"):
                payload = {
                    "stage": "deployed" if status == "running" else "deploy_failed",
                    "deploymentRunId": run_id,
                    "deploymentRunStatus": status,
                    "branchId": branch_id,
                    "phase": run.get("phase"),
                    "commitSha": run.get("commitSha"),
                    "failure": run.get("failure"),
                    "eventCount": len(run.get("events") or []),
                    "elapsed": int(time.time() - started_at),
                    "triggerPartial": trigger.get("partial", False),
                }
                if status == "running":
                    ok(payload, note=f"部署完成 (runId={run_id})")
                failure = run.get("failure") or {}
                reason = failure.get("summary") if isinstance(failure, dict) else None
                die(f"部署{('已取消' if status == 'cancelled' else '失败')}: {reason or run.get('phase') or 'unknown'}",
                    code=2, extra={"data": payload})
            time.sleep(2)

        die(f"部署超时（{args.timeout}s），runId={run_id}，最近状态: {(last_run or {}).get('status')}",
            code=2,
            extra={
                "data": {
                    "stage": "building_timeout",
                    "deploymentRunId": run_id,
                    "deploymentRunStatus": (last_run or {}).get("status"),
                    "branchId": branch_id,
                    "elapsed": int(time.time() - started_at),
                    "lastRun": last_run,
                },
            })

    # Step 2: 兼容旧版 CDS：响应头没有 runId 时才退回分支汇总状态轮询。
    started_at = time.time()
    time.sleep(3)  # 状态更新延迟，按 skill 实战经验
    deadline = started_at + args.timeout
    last_status: str | None = None
    last_branch: dict[str, Any] | None = None
    while time.time() < deadline:
        body = _call("GET", "/api/branches", timeout=30, quiet=True)
        if isinstance(body, dict) and body.get("__error__"):
            time.sleep(5)
            continue
        for b in body.get("branches", []):
            if b.get("id") != branch_id:
                continue
            last_status = b.get("status")
            last_branch = b
            if last_status in ("running", "error"):
                stage = "deployed" if last_status == "running" else "deploy_failed"
                payload = {
                    "stage": stage,
                    "branchStatus": last_status,
                    "branchId": branch_id,
                    "services": b.get("services"),
                    "errorMessage": b.get("errorMessage"),
                    "elapsed": int(time.time() - started_at),
                    "triggerPartial": trigger.get("partial", False),
                }
                if last_status == "running":
                    ok(payload, note=f"部署 {last_status} (stage={stage})")
                else:
                    die(f"部署失败: {b.get('errorMessage') or 'unknown'}",
                        code=2, extra={"data": payload})
        time.sleep(5)

    # Step 3: 超时
    die(f"部署超时（{args.timeout}s），最近状态: {last_status}", code=2,
        extra={
            "data": {
                "stage": "building_timeout",
                "branchStatus": last_status,
                "branchId": branch_id,
                "elapsed": int(time.time() - started_at),
                "lastBranch": last_branch,
            },
        })


def cmd_branch_claim_prebuilt(args: argparse.Namespace) -> None:
    payload: dict[str, Any] = {"commitSha": args.commit}
    if args.workflow_url:
        payload["workflowRunUrl"] = args.workflow_url
    if args.dry_run:
        payload["dryRun"] = True
    body = _call(
        "POST",
        f"/api/branches/{urllib.parse.quote(args.id)}/prebuilt-image/claim",
        body=payload,
        timeout=30,
    )
    if args.deploy and not args.dry_run:
        deploy_args = argparse.Namespace(id=args.id, timeout=args.timeout, commit=args.commit)
        cmd_branch_deploy(deploy_args)
        return
    if _HUMAN:
        status = "未变更" if body.get("noChange") else "已认领"
        print(f"[OK] prebuilt 镜像{status}: {args.id}@{args.commit[:12]}")
        print(json.dumps(body, ensure_ascii=False, indent=2))
        return
    ok(body)


def _fallback_branch_id(branch: str) -> str:
    return branch.lower().replace("/", "-")


def _resolve_deploy_branch_id(branch: str) -> str:
    """Resolve a local git branch name to the CDS branch id.

    CDS branch ids may include the project id prefix (for example
    prd-agent-codex-cds-agent-workbench-ui), so deploy must not rely on a
    slash-to-dash guess from the git branch name.
    """
    guessed = _fallback_branch_id(branch)
    body = _call("GET", "/api/branches", timeout=30)
    branches = body.get("branches", []) if isinstance(body, dict) else []

    matches = [
        b for b in branches
        if isinstance(b, dict)
        and b.get("branch") == branch
        and b.get("id")
    ]
    project_id = os.environ.get("CDS_PROJECT_ID", "").strip()
    if project_id:
        project_matches = [
            b for b in matches
            if b.get("projectId") == project_id or b.get("project") == project_id
        ]
        if len(project_matches) == 1:
            return str(project_matches[0]["id"])
        if len(project_matches) > 1:
            die(
                f"CDS_PROJECT_ID={project_id} 下分支名不唯一: {branch}",
                code=2,
                extra={
                    "data": {
                        "branch": branch,
                        "projectId": project_id,
                        "guessedBranchId": guessed,
                        "matches": [
                            {
                                "id": b.get("id"),
                                "projectId": b.get("projectId") or b.get("project"),
                            }
                            for b in project_matches
                        ],
                    }
                })
        for candidate in branches:
            if (
                isinstance(candidate, dict)
                and candidate.get("id") == guessed
                and candidate.get("branch") == branch
                and (candidate.get("projectId") == project_id or candidate.get("project") == project_id)
            ):
                return guessed
        if len(project_matches) == 0:
            die(
                f"CDS_PROJECT_ID={project_id} 下不存在分支: {branch}",
                code=2,
                extra={
                    "data": {
                        "branch": branch,
                        "projectId": project_id,
                        "guessedBranchId": guessed,
                        "matchedOtherProjects": [
                            {
                                "id": b.get("id"),
                                "projectId": b.get("projectId") or b.get("project"),
                            }
                            for b in matches
                        ],
                    }
                })

    for candidate in branches:
        if isinstance(candidate, dict) and candidate.get("id") == guessed and candidate.get("branch") == branch:
            return guessed

    if len(matches) == 1:
        return str(matches[0]["id"])

    if len(matches) > 1:
        die(
            f"CDS 分支名不唯一: {branch}，请设置 CDS_PROJECT_ID 后重试",
            code=2,
            extra={
                "data": {
                    "branch": branch,
                    "guessedBranchId": guessed,
                    "matches": [
                        {
                            "id": b.get("id"),
                            "projectId": b.get("projectId") or b.get("project"),
                        }
                        for b in matches
                    ],
                }
            })

    die(
        f"CDS 分支不存在: git branch={branch} guessedBranchId={guessed}",
        code=2,
        extra={
            "data": {
                "branch": branch,
                "guessedBranchId": guessed,
                "nextCommand": f"cdscli branch create --project <projectId> --branch {branch}",
            }
        })


def _check_blocking_pending_import(branch_id: str) -> dict[str, Any] | None:
    """查 branch → project，看 project 有没有 pending 待批准 import。

    返回阻塞信息 dict 即应当拒绝 deploy；返回 None 则放行。
    任何查询失败（端点缺失 / 网络不通 / 数据缺字段）都视为放行（best-effort 守门，
    不能反向 block 用户）。

    实现注意：这里**不能**走 _request()——它在 URLError / Timeout 时会调
    die() 退出（会先把 JSON 写到 stdout 再 SystemExit，污染主输出流）。直接
    用 urllib 自管异常。
    """
    base = _cds_base()
    headers = {"Accept": "application/json", **_auth_headers()}

    def _safe_get(path: str, timeout: int = 10) -> Any:
        try:
            req = urllib.request.Request(base + path, headers=headers)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                if not (200 <= resp.status < 300):
                    return None
                raw = resp.read().decode("utf-8", errors="replace")
                return json.loads(raw) if raw else None
        except (urllib.error.URLError, urllib.error.HTTPError,
                TimeoutError, socket.timeout, OSError,
                ValueError, json.JSONDecodeError):
            return None

    body = _safe_get("/api/branches")
    if not isinstance(body, dict):
        return None
    project_id: str | None = None
    for b in body.get("branches", []):
        if isinstance(b, dict) and b.get("id") == branch_id:
            project_id = b.get("projectId") or b.get("project")
            break
    if not project_id:
        return None

    body2 = _safe_get("/api/pending-imports")
    if not isinstance(body2, dict):
        return None
    imports = body2.get("imports") or []
    if not isinstance(imports, list):
        return None
    for imp in imports:
        if not isinstance(imp, dict):
            continue
        if imp.get("projectId") != project_id:
            continue
        if imp.get("status") == "pending":
            approve_url = imp.get("approveUrl") or (
                f"{_cds_base()}/project-list?pendingImport={imp.get('id', '')}"
            )
            return {
                "ok": False,
                "error": "pending_import_not_applied",
                "message": (
                    "项目存在未批准的 pending-import，必须先批准/拒绝才能 deploy。"
                    "CDS Dashboard 任意已登录页面右下角会自动弹出'Agent 导入 N'徽章,"
                    "点击批准即可(2026-05-28 起);也可直接打开 approveUrl。"
                ),
                "importId": imp.get("id"),
                "projectId": project_id,
                "approveUrl": approve_url,
                "submittedBy": imp.get("agentName"),
                "submittedAt": imp.get("submittedAt"),
            }
    return None


def cmd_branch_logs(args: argparse.Namespace) -> None:
    if getattr(args, 'task', False):
        if not 0 <= args.tail <= 500:
            die("任务日志最多 500 行。", code=2)
        target = {"kind": "preview-logs", "branchId": args.id, "profileId": args.profile}
        task = _initial_task(args, branch=args.id)
        task.start(target, "排查预览服务的运行状态，核对近期报错。", "允许查看日志")
        result = _read_approved(task, "/container-logs", {"profileId": args.profile})
        logs = result.get("logs")
        if result.get("profileId") != args.profile or not isinstance(logs, str):
            die("日志回执与目标服务不符，已停止。", code=2)
        lines = logs.splitlines()[-(args.tail or 500):]
        if _HUMAN:
            print("任务", task.record["requestId"], "有效至", task.expires, file=sys.stderr)
            print("\n".join(lines))
            return
        ok({**task.summary(), "projectId": task.project, "logs": "\n".join(lines), "lines": len(lines)})
        return
    body = _call("POST", f"/api/branches/{urllib.parse.quote(args.id)}/container-logs",
                 body={"profileId": args.profile}, timeout=30)
    logs = body.get("logs", "") if isinstance(body, dict) else str(body)
    if _HUMAN:
        print(logs[-args.tail * 200:] if args.tail else logs)
        return
    ok({"logs": logs, "lines": logs.count("\n")})


def cmd_branch_exec(args: argparse.Namespace) -> None:
    """容器内执行命令——把 curl 之类复杂字符串塞进 JSON 而不用 bash 转义。"""
    body = _call("POST", f"/api/branches/{urllib.parse.quote(args.id)}/container-exec",
                 body={"profileId": args.profile, "command": args.command},
                 timeout=args.timeout)
    ok(body)


def cmd_branch_history(args: argparse.Namespace) -> None:
    body = _call("GET", f"/api/branches/{urllib.parse.quote(args.id)}/logs", timeout=10)
    # Only emit last operation by default to avoid swamping context
    recent = body[-args.limit:] if isinstance(body, list) and args.limit > 0 else body
    ok(recent)


def cmd_deployment_run_list(args: argparse.Namespace) -> None:
    query: dict[str, str] = {}
    project = args.project or os.environ.get("CDS_PROJECT_ID", "")
    if project:
        query["project"] = project
    if args.branch:
        query["branch"] = args.branch
    if args.status:
        query["status"] = args.status
    query["limit"] = str(args.limit)
    path = "/api/deployment-runs?" + urllib.parse.urlencode(query)
    body = _call("GET", path, timeout=30)
    runs = body.get("runs", []) if isinstance(body, dict) else []
    if _HUMAN:
        for run in runs:
            latest = run.get("failure", {}).get("summary") or run.get("latestEvent", {}).get("message") or ""
            print(f"{run.get('id', '?'):28s} {run.get('status', '?'):10s} "
                  f"{run.get('phase', '?'):16s} {run.get('branchId', '?')} {latest}")
        return
    ok({"runs": runs, "total": body.get("total", len(runs)) if isinstance(body, dict) else len(runs)})


def cmd_deployment_run_show(args: argparse.Namespace) -> None:
    body = _call("GET", f"/api/deployment-runs/{urllib.parse.quote(args.id)}", timeout=30)
    ok(body)


def cmd_deployment_run_wait(args: argparse.Namespace) -> None:
    deadline = time.time() + args.timeout
    last_run: dict[str, Any] | None = None
    while time.time() < deadline:
        body = _call(
            "GET",
            f"/api/deployment-runs/{urllib.parse.quote(args.id)}",
            timeout=30,
            quiet=True,
        )
        if isinstance(body, dict) and not body.get("__error__") and isinstance(body.get("run"), dict):
            last_run = body["run"]
            if last_run.get("status") in ("running", "failed", "cancelled"):
                if last_run.get("status") == "running":
                    ok({"run": last_run}, note=f"部署完成 (runId={args.id})")
                failure = last_run.get("failure") or {}
                reason = failure.get("summary") if isinstance(failure, dict) else None
                die(f"部署{('已取消' if last_run.get('status') == 'cancelled' else '失败')}: "
                    f"{reason or last_run.get('phase') or 'unknown'}",
                    code=2, extra={"data": {"run": last_run}})
        time.sleep(2)
    die(f"等待 DeploymentRun 超时（{args.timeout}s）: {args.id}", code=2,
        extra={"data": {"run": last_run}})


def cmd_deployment_run_diagnose(args: argparse.Namespace) -> None:
    run_id = urllib.parse.quote(args.id)
    if not args.ai:
        body = _call("GET", f"/api/deployment-runs/{run_id}/diagnosis", timeout=30)
        ok(body)
    status, body, _headers = _request(
        "GET",
        f"/api/deployment-runs/{run_id}/diagnosis/stream?ai=1",
        timeout=args.timeout,
    )
    if status < 200 or status >= 300:
        die(f"部署诊断失败: HTTP {status}", code=2 if status < 500 else 3,
            extra={"status": status, "body": body})
    raw = body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)
    completed = None
    for block in re.split(r"\r?\n\r?\n", raw):
        event_match = re.search(r"^event:\s*(.+)$", block, re.MULTILINE)
        if not event_match or event_match.group(1).strip() != "complete":
            continue
        data_lines = [line[5:].strip() for line in block.splitlines() if line.startswith("data:")]
        if data_lines:
            try:
                completed = json.loads("\n".join(data_lines))
            except json.JSONDecodeError:
                completed = None
    if completed is None:
        die("部署诊断流未返回 complete 事件", code=3, extra={"body": raw[-2000:]})
    ok({"diagnosis": completed})


def cmd_deployment_version_list(args: argparse.Namespace) -> None:
    query: dict[str, str] = {}
    project = args.project or os.environ.get("CDS_PROJECT_ID", "")
    if project:
        query["project"] = project
    if args.branch:
        query["branch"] = args.branch
    if args.commit:
        query["commit"] = args.commit
    path = "/api/deployment-versions"
    if query:
        path += "?" + urllib.parse.urlencode(query)
    body = _call("GET", path, timeout=30)
    versions = body.get("versions", []) if isinstance(body, dict) else []
    if _HUMAN:
        for version in versions:
            profiles = version.get("profiles") or []
            reusable = bool(profiles) and all(profile.get("reusable") for profile in profiles)
            print(f"{version.get('id', '?'):28s} {version.get('commitSha', '?')[:10]:10s} "
                  f"{('reusable' if reusable else 'record-only'):11s} {version.get('branchId', '?')}")
        return
    ok({"versions": versions, "total": body.get("total", len(versions)) if isinstance(body, dict) else len(versions)})


def cmd_deployment_version_show(args: argparse.Namespace) -> None:
    body = _call("GET", f"/api/deployment-versions/{urllib.parse.quote(args.id)}", timeout=30)
    ok(body)


def cmd_deployment_version_deploy(args: argparse.Namespace) -> None:
    body = _call(
        "POST",
        f"/api/deployment-versions/{urllib.parse.quote(args.id)}/deploy",
        body={"branchId": args.branch} if args.branch else {},
        timeout=30,
    )
    run_id = body.get("runId") if isinstance(body, dict) else None
    if args.wait and run_id:
        cmd_deployment_run_wait(argparse.Namespace(id=run_id, timeout=args.timeout))
    ok(body, note=f"版本部署已受理{f' (runId={run_id})' if run_id else ''}")


def cmd_branch_rollback(args: argparse.Namespace) -> None:
    payload = {"versionId": args.version} if args.version else {}
    body = _call(
        "POST",
        f"/api/branches/{urllib.parse.quote(args.id)}/rollback",
        body=payload,
        timeout=30,
    )
    run_id = body.get("runId") if isinstance(body, dict) else None
    if args.wait and run_id:
        cmd_deployment_run_wait(argparse.Namespace(id=run_id, timeout=args.timeout))
    ok(body, note=f"版本回滚已受理{f' (runId={run_id})' if run_id else ''}")


def cmd_branch_preview_url(args: argparse.Namespace) -> None:
    """打印分支的真实预览地址（来自 `/api/branches` 的
    previewUrl / previewUrls 字段）。

    `BRANCH_ID` 是 CDS 内部 canonical id（如 `prd-agent-claude-foo-bar`），
    不是裸 git 分支名。可先调 `branch list` 看。

    不允许根据 previewSlug、CDS_HOST 或分支名自行拼接 URL。CDS 可能
    同时发布多个真实入口，因此 human 模式会逐行输出全部地址。
    """
    branch_id = args.id
    body = _call("GET", "/api/branches", timeout=30)
    # 2xx 非 JSON 响应（如代理 / WAF 返回 HTML 错误页 200）时 _call 透传 str；
    # 直接 body.get(...) AttributeError。与 cmd_branch_id 对齐守护。
    if not isinstance(body, dict):
        die(f"/api/branches 返回非 JSON 响应（type={type(body).__name__}），"
            f"无法解析 — 检查 CDS proxy 是否健康，或 CDS_HOST 是否正确",
            code=3, extra={"body": body if isinstance(body, str) else repr(body)})
        return
    # `body.get("branches", [])` 在 "branches": null 时返回 None（默认值只在 key
    # 缺失时生效），下面 for 迭代会 TypeError。统一 `or []` 兜底；同时过滤非 dict
    # 元素，防 `[null]` / 混合类型 payload 让 .get() AttributeError 给 traceback。
    for b in [x for x in (body.get("branches") or []) if isinstance(x, dict)]:
        if b.get("id") == branch_id:
            urls = _preview_urls_from_branch(b)
            if not urls:
                die(f"/api/branches 响应缺 previewUrl / previewUrls 字段"
                    f"（分支={branch_id}）。拒绝根据 previewSlug 自行推算；"
                    f"请升级 CDS 或检查该分支的真实发布入口。",
                    code=3, extra={"branch": b})
                return
            if _HUMAN:
                print("\n".join(urls))
            else:
                ok({"branchId": branch_id, "previewSlug": b.get("previewSlug"),
                    "url": urls[0], "urls": urls})
            return
    die(f"分支不存在: {branch_id}", code=2)


# ──────────────────────────────────────────────────────────────────────────
# 预览 URL 顶层入口（零参数，AI / handoff / smoke 全部走这里）
#
# 设计哲学：所有 skill / 文档 / commit message **不得自己 slugify / 拼 URL**，
# 统一调 `cdscli preview-url`。这是预览 URL 唯一的可执行 SSOT。
#
# 决策顺序：
#   1. 从项目级 CDS 连接上下文读取 host + project credential。
#   2. 调 /api/branches 匹配当前 git 分支。
#   3. 直接输出后端返回的 previewUrl / previewUrls。
#   4. 任一步缺失即失败，禁止本地推算域名。
# ──────────────────────────────────────────────────────────────────────────
def _slugify_for_preview(s: str) -> str:
    """与 cds/src/services/preview-slug.ts:slugifyForPreview 完全一致。"""
    s = s.lower()
    s = re.sub(r'[^a-z0-9-]+', '-', s)
    s = re.sub(r'-+', '-', s)
    return s.strip('-')


def _repo_name_from_git_ref(raw: str | None) -> str:
    """与 cds/src/services/preview-slug.ts:repoNameFromGitRef 保持语义一致。

    用于从 git remote URL / scp 形式引用中提取仓库名 slug。
    """
    value = (raw or "").strip()
    if not value:
        return ""
    without_query = re.sub(r'[?#].*$', '', value).rstrip('/')
    path_part = without_query
    if re.match(r'^[^@\s]+@[^:\s]+:.+', without_query):
        path_part = without_query.split(':', 1)[1]
    else:
        parsed = urllib.parse.urlparse(without_query)
        if parsed.scheme and parsed.path:
            path_part = parsed.path
    last = [p for p in path_part.replace('\\', '/').split('/') if p]
    if not last:
        return ""
    return _slugify_for_preview(re.sub(r'\.git$', '', last[-1], flags=re.I))


def _git_origin_slug() -> str:
    try:
        remote = subprocess.check_output(
            ["git", "config", "--get", "remote.origin.url"],
            text=True, stderr=subprocess.DEVNULL).strip()
    except subprocess.CalledProcessError:
        return ""
    return _repo_name_from_git_ref(remote)


def _project_slug_hint(repo_root: str) -> str:
    hints = _project_slug_hints(repo_root)
    return hints[0] if hints else ""


def _project_slug_hints(repo_root: str) -> list[str]:
    def unique(values: tuple[str, ...]) -> list[str]:
        seen = set()
        out = []
        for value in values:
            if value and value not in seen:
                seen.add(value)
                out.append(value)
        return out

    explicit = os.environ.get("CDS_PROJECT_SLUG", "").strip()
    if explicit:
        return [_slugify_for_preview(explicit)]
    directory_slug = _slugify_for_preview(os.path.basename(repo_root))
    origin_slug = _git_origin_slug()
    if directory_slug in _GENERIC_WORKSPACE_SLUGS:
        # 泛型目录（workspace 等）的安全身份就是目录 slug：服务端未持久化
        # collision-checked alias 时，禁止隐式采用 repo 别名（见 phase16 测试）
        return unique((directory_slug,))
    return unique((directory_slug or origin_slug,))


def _git_changed_paths_since_default_branch(repo_root: str) -> list[str]:
    """读取当前分支相对默认分支的改动路径，不调用 shell、不猜远端地址。"""
    for default_ref in ("origin/main", "main", "origin/master", "master"):
        try:
            merge_base = subprocess.check_output(
                ["git", "merge-base", "HEAD", default_ref],
                cwd=repo_root, text=True, stderr=subprocess.DEVNULL,
            ).strip()
            if not merge_base:
                continue
            raw = subprocess.check_output(
                ["git", "diff", "--name-only", f"{merge_base}..HEAD"],
                cwd=repo_root, text=True, stderr=subprocess.DEVNULL,
            )
            return [
                path.strip().replace("\\", "/").lstrip("/")
                for path in raw.splitlines()
                if path.strip()
            ]
        except (subprocess.CalledProcessError, OSError):
            continue
    return []


def _cds_self_project_slug_hint(repo_root: str) -> str:
    """CDS 自托管仓库的分支按改动范围选择独立的 ``cds-self`` 项目。

    同一个 GitHub 仓库可以同时登记业务项目和 CDS Self 项目。仅靠仓库目录名
    会稳定命中业务项目（例如 ``prd-agent``），导致 Agent 给出一条能打开、
    但内容属于另一个项目的预览地址。这里以 self-host compose 为显式标记，
    并且只在有效代码改动全部位于 ``cds/**`` 时启用；混合改动继续走常规项目，
    避免把业务发布误路由到 CDS Self。
    """
    marker = os.path.join(repo_root, "cds", "cds-compose.selfhost.yml")
    if not os.path.isfile(marker):
        return ""

    changed_paths = _git_changed_paths_since_default_branch(repo_root)
    auxiliary_prefixes = (
        "changelogs/",
        "doc/",
        ".agents/",
        ".claude/",
        ".codex/",
        ".Codex/",
    )
    effective_paths = [
        path for path in changed_paths
        if path not in {"AGENTS.md"}
        and not path.startswith(auxiliary_prefixes)
    ]
    if not effective_paths or not all(
        path == "cds" or path.startswith("cds/")
        for path in effective_paths
    ):
        return ""

    try:
        with open(marker, "r", encoding="utf-8") as file:
            marker_text = file.read()
    except OSError:
        return ""
    project_block = re.search(
        r"(?ms)^x-cds-project:\s*\n(?P<body>(?:^[ \t]+.*\n?)*)",
        marker_text,
    )
    if not project_block:
        return ""
    name_match = re.search(
        r"(?m)^[ \t]+name:\s*[\"']?([^\"'\s#]+)",
        project_block.group("body"),
    )
    return _slugify_for_preview(name_match.group(1)) if name_match else ""


def _branch_lookup_project_slug_hints(repo_root: str) -> list[str]:
    """分支查询身份：显式配置优先，其次 CDS Self 范围路由，最后常规项目。"""
    explicit = os.environ.get("CDS_PROJECT_SLUG", "").strip()
    if explicit:
        return [_slugify_for_preview(explicit)]
    self_host_slug = _cds_self_project_slug_hint(repo_root)
    if self_host_slug:
        return [self_host_slug]
    return _project_slug_hints(repo_root)


def _compute_preview_slug(branch: str, project_slug: str) -> str:
    """与 cds/src/services/preview-slug.ts:computePreviewSlug 完全一致（v3）。

    本仓库其它任何 Python 脚本都不应再自己实现这套逻辑——import 这里。
    """
    def cap(slug: str) -> str:
        if len(slug) <= _DNS_LABEL_MAX_LENGTH:
            return slug
        digest = hashlib.sha1(slug.encode("utf-8")).hexdigest()[:_PREVIEW_SLUG_HASH_LENGTH]
        prefix_len = _DNS_LABEL_MAX_LENGTH - _PREVIEW_SLUG_HASH_LENGTH - 1
        prefix = slug[:prefix_len].rstrip("-") or slug[:prefix_len]
        return f"{prefix}-{digest}"

    project = _slugify_for_preview(project_slug)
    if not branch:
        return cap(project)
    cut_at = branch.find('/')
    if cut_at < 0:
        tail = _slugify_for_preview(branch)
        return cap(f"{tail}-{project}" if tail else project)
    prefix = _slugify_for_preview(branch[:cut_at])
    tail = _slugify_for_preview(branch[cut_at + 1:])
    if not prefix:
        return cap(f"{tail}-{project}" if tail else project)
    if not tail:
        return cap(f"{prefix}-{project}")
    return cap(f"{tail}-{prefix}-{project}")


def _preview_root_from_host() -> str:
    """从 CDS_HOST 推预览域根（共享给所有 preview-url 相关函数，无 CDS_HOST 时
    回退 `miduo.org`，避免 fallback 写死单一 root）。"""
    host = os.environ.get("CDS_HOST", "").strip().rstrip("/")
    if host.startswith("http://") or host.startswith("https://"):
        host = host.split("://", 1)[1]
    # 拆出 port-less 部分用于后缀匹配（IPv6 bracket-aware；普通 host split `:`）。
    # 注意：port-less 仅用于"是否走 miduo.org 预览根"的判断，**不能**直接当返回值——
    # 非 miduo 部署（如 `localhost:9900`）必须保留 port，否则下游拼出 `slug.localhost/`
    # 而非 `slug.localhost:9900/`，整个 preview URL 走错端口（Codex P2 抓出）。
    if host.startswith("["):
        end = host.find("]")
        host_no_port = host[: end + 1] if end >= 0 else host
    else:
        host_no_port = host.split(":", 1)[0]
    if not host_no_port:
        return "miduo.org"
    # `cds.miduo.org` / 普通 miduo 子域 → 预览根仍走 miduo.org（无 port，由 cds
    # proxy 接管 80/443）；非 miduo 部署返回原始 host 保留 port 信息。
    if host_no_port == "miduo.org" or host_no_port.endswith(".miduo.org"):
        return "miduo.org"
    return host


def _has_cds_auth() -> bool:
    """与 _auth_headers() 的逻辑保持一致：项目级 cdsp_* 或全局 AI_ACCESS_KEY 任一。"""
    return bool(os.environ.get("CDS_PROJECT_KEY", "").strip()
                or os.environ.get("AI_ACCESS_KEY", "").strip())


# ── 身份层：用户级凭证与自愈回落（2026-09-01）────────────────────────────
#
# 项目级凭据存在**仓库根**的 .cds/credentials.json 里。挪个目录、换台机器、
# 重新 clone，它就不在了 —— 而报出来是一句「未授权」，于是人开始猜，管理员去
# 项目卡上一看「key 明明还在」。密钥其实没失效，是文件没跟着走。
#
# 本机私有目录中保存本人已确认的设备连接，按站点、账号、项目、仓库逐一核对。
# 同一系统用户重新克隆时优先绑定已验证的原 Key。独立设备需要本人登录确认。

_USER_CREDENTIALS_PATH = os.path.join(
    os.path.expanduser("~"), ".cds", "user-credentials.json")


def _load_user_credential(host: str) -> str:
    """按 CDS 主机取本机的用户级凭证。一个人可能连多个 CDS 实例，所以按 host 索引。

    没给 host（新机器上 CDS_HOST 常常没设）时按两级回退：先用 save 时记下的默认
    主机，再在只存了一把的情况下直接用那一把。缺了这层，「签发页给一条命令、
    照着跑一次就好」那条路会在下一条命令上断掉 —— save 成功了，whoami / heal
    却说找不到凭证。存了多把又没给 host 时不猜，返回空由调用方报错。
    """
    try:
        with open(_USER_CREDENTIALS_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return ""
    hosts = data.get("hosts") or {}
    key = _normalize_host_key(host)
    if not key:
        key = _normalize_host_key(str(data.get("defaultHost") or ""))
    if not key and len(hosts) == 1:
        key = next(iter(hosts))
    entry = hosts.get(key) or {}
    if entry.get("origin") and host and entry["origin"] != _setup_origin(host):
        return ""
    return str(entry.get("credential") or "").strip()


def _default_user_credential_host() -> str:
    """save 时记下的默认 CDS 主机；只存了一把时就是那一把的主机。"""
    try:
        with open(_USER_CREDENTIALS_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return ""
    hosts = data.get("hosts") or {}
    default = str(data.get("defaultHost") or "").strip()
    key = default or (next(iter(hosts)) if len(hosts) == 1 else "")
    return str((hosts.get(key) or {}).get("origin") or key)


def _normalize_host_key(host: str) -> str:
    return (host or "").strip().rstrip("/").replace("https://", "").replace("http://", "").lower()


def _device_label(args: argparse.Namespace) -> str:
    """Local display hint only. No machine name, username, working directory or address."""
    label = str(getattr(args, "device_name", None) or "").strip()
    if label and (not re.fullmatch(r"[\w .()·-]{1,32}", label)
                  or re.search(r"cds[ugp]_|[a-z0-9_-]{28,}", label, re.I)):
        die("设备名称请用 1 到 32 个字，勿填写密钥或路径。", code=1)
    if not label:
        label = "远程工作区" if _headless_terminal() else {"darwin": "Mac", "win32": "Windows"}.get(sys.platform, "Linux")
    # A new connection gets a short, non-secret marker. Reuse it in the UI and on stdout.
    if not getattr(args, "_device_marker", ""):
        args._device_marker = secrets.token_hex(3)
    return label + " · " + args._device_marker


def _headless_terminal() -> bool:
    return bool(os.environ.get("SSH_CONNECTION")
                or (sys.platform.startswith("linux") and not os.environ.get("DISPLAY")
                    and not os.environ.get("WAYLAND_DISPLAY") and not os.environ.get("BROWSER")))


def _device_headers(args: argparse.Namespace) -> dict[str, str]:
    return {"X-CDS-Device-Label": urllib.parse.quote(_device_label(args), safe="")}


@contextlib.contextmanager
def _device_lock(name: str) -> Iterator[None]:
    """Serialize same-user connections without keeping a stale lock after a CLI crash."""
    root = Path(_USER_CREDENTIALS_PATH).parent
    path = root / ("connection-" + hashlib.sha256(name.encode()).hexdigest()[:24] + ".lock")
    try:
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        stream = os.fdopen(os.open(path, os.O_RDWR | os.O_CREAT, 0o600), "r+b")
    except OSError:
        die("本机个人目录不可写，无法保存设备连接。请在可持久保存个人文件的工作区继续，未重复申请。", code=2,
            extra={"reason": "device_store_unwritable"})
    with stream:
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(stream.fileno(), msvcrt.LK_LOCK, 1)
            else:
                import fcntl
                fcntl.flock(stream, fcntl.LOCK_EX)
        except OSError:
            die("另一位智能体正在保存这台设备的连接。请等它完成后复用，未发起新申请。", code=2)
        yield


def _device_store() -> dict[str, Any]:
    try:
        data = json.loads(Path(_USER_CREDENTIALS_PATH).read_text(encoding="utf-8"))
        if (isinstance(data, dict) and isinstance(data.get("hosts", {}), dict)
                and isinstance(data.get("devices", []), list)
                and all(isinstance(h, dict) for h in data.get("hosts", {}).values())
                and all(isinstance(r, dict) and all(isinstance(r.get(field), str) and r[field]
                        for field in ("origin", "repository", "projectId", "principalId", "credential", "projectKey"))
                        for r in data.get("devices", []))):
            return data
    except FileNotFoundError:
        return {"version": 1, "hosts": {}}
    except (ValueError, OSError):
        pass
    die("无法读取本机的设备连接记录。已保留原文件，未覆盖或重复申请。", code=2)


def _saved_device(host: str, repository: str, project_id: str = "", expected_id: str = "",
                  *, bound_principal: str = "") -> dict[str, Any]:
    """Look up an existing connection, never infer ownership from an Agent or device name."""
    origin = _setup_origin(host)
    repo = _repository_identity(repository)
    if not repo:
        return {}
    data = _device_store()
    rows = [r for r in data.get("devices", []) if r.get("origin") == origin and r.get("repository") == repo
            and (not project_id or project_id in (r.get("projectId"), r.get("projectSlug")))]
    if expected_id:
        rows = [r for r in rows if r.get("principalId") == "human:" + expected_id]
    if bound_principal:
        # The private checkout pointer binds an exact ID and principal. It can
        # narrow candidates, never override the current account or --user-id.
        rows = [r for r in rows if r["principalId"] == bound_principal and r["projectId"] == project_id]
        if not rows:
            die("本机账号或项目和工作区记录不一致，已保留原连接。", code=2,
                extra={"reason": "workspace_binding_changed"})
    if len(rows) > 1:
        die("同一仓库有多个接入记录。请从已有项目链接核对项目和本人账号，未新签或覆盖凭据。", code=2,
            extra={"reason": "ambiguous_device", "projects": sorted({r["projectId"] for r in rows})})
    if not rows:
        return {}
    current = data.get("hosts", {}).get(_normalize_host_key(host), {})
    if (bound_principal or not expected_id) and current.get("principalId") != rows[0].get("principalId"):
        die("本机默认账号已变化，请核实本人身份后再继续。未切换项目或重新申请。", code=2,
            extra={"reason": "device_account_changed"})
    return rows[0]


def _workspace_pointer() -> Path:
    # Private, per-checkout reference. No credentials in the record or checkout.
    name = hashlib.sha256(os.fsencode(os.path.realpath(_workspace_root()))).hexdigest()
    return Path(_USER_CREDENTIALS_PATH).parent / "workspaces" / (name + ".json")


def _personal_workspace_connection() -> dict[str, Any]:
    try:
        pointer = _workspace_pointer()
        try:
            ref = json.loads(pointer.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        repository = _origin_repository()
        origin = _repository_target(repository)
        if origin and ref["repository"] == origin:
            configured = _EXPLICIT_CREDENTIAL_ENV
            runtime_key = configured.get("CDS_PROJECT_KEY")
            if runtime_key and configured.get("CDS_HOST"):
                # A cloud task can rotate its key or run without this person's
                # device store. Preserve the non-secret constraints only; the
                # live self-check must still prove the same project and origin.
                if (_setup_origin(configured["CDS_HOST"]) != ref["host"]
                        or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", ref["projectId"])
                        or (configured.get("CDS_PROJECT_ID") and configured["CDS_PROJECT_ID"] != ref["projectId"])):
                    die("运行时配置与本机项目连接不一致，未发送凭据。", code=2, extra={"reason": "credential_conflict"})
                return {"host": ref["host"], "repository": origin, "projectId": ref["projectId"]}
            row = _saved_device(ref["host"], repository, ref["projectId"], bound_principal=ref["principalId"])
            if (row and row["projectId"] == ref["projectId"] and row["principalId"] == ref["principalId"]
                    and row["origin"] == ref["host"]):
                if ((configured.get("CDS_HOST") and _setup_origin(configured["CDS_HOST"]) != ref["host"])
                        or (configured.get("CDS_PROJECT_ID") and configured["CDS_PROJECT_ID"] != ref["projectId"])
                        or (configured.get("CDS_PROJECT_KEY") and configured["CDS_PROJECT_KEY"] != row["projectKey"])):
                    die("运行时配置与本机项目连接不一致，未发送凭据。", code=2, extra={"reason": "credential_conflict"})
                return {**ref, "projectKey": row["projectKey"]}
    except OSError:
        die("无法访问本人设备存储目录，请核对目录权限。未发起接入或覆盖原凭据。", code=2,
            extra={"reason": "device_store_unwritable"})
    except (ValueError, KeyError, TypeError):
        pass
    die("用户目录中的项目连接和当前仓库或账号不符。请核对原设备和仓库，未改用其他凭据。", code=2,
        extra={"reason": "workspace_binding_changed"})


def _remember_device(host: str, project_id: str, principal: str, repository: str) -> None:
    origin = _repository_target(repository)
    if not principal or not origin or origin != _repository_target(_origin_repository()):
        die("账号或仓库已变化，原连接保持不变。", code=2)
    _write_private_json(str(_workspace_pointer()), {"host": host, "projectId": project_id,
                        "repository": origin, "principalId": principal})


def _project_user_credential(host: str, project_id: str, repository: str,
                             expected_id: str = "") -> str:
    saved = _saved_device(host, repository, project_id, expected_id)
    if saved:
        return str(saved["credential"])
    default = _device_store().get("hosts", {}).get(_normalize_host_key(host), {})
    if default.get("projectId") and project_id not in (default["projectId"], default.get("projectSlug")):
        return ""
    return _load_user_credential(host)


def cmd_auth_devices(args: argparse.Namespace) -> None:
    """Only emit the current site's safe display fields. This is not an authorization check."""
    host = getattr(args, "host", None) or _cds_base()
    try:
        origin = _setup_origin(host)
    except ValueError:
        die("请指定有效的 CDS 站点。", code=1)
    repo = _repository_identity(_origin_repository())
    result = [{"projectId": row["projectId"], "device": row.get("deviceLabel"),
               "currentRepository": row.get("repository") == repo, "savedAt": row.get("savedAt")}
              for row in _device_store().get("devices", []) if row.get("origin") == origin]
    ok({"devices": result, "verified": False},
       note="仅列出本机保存的连接。使用 connect --recover 核验并继续原项目，无需转发 Key。")


def _device_can_bind(before: dict[str, Any], host: str, project_id: str, project_key: str) -> bool:
    if not before:
        return not os.path.lexists(_credentials_path())
    if (before.get("host") != host or before.get("projectId") not in (None, "", project_id)
            or before.get("bootstrapSource") == BOOTSTRAP_SOURCE_PAGE_APPROVAL):
        return False
    return before.get("projectKey") == project_key or bool(not before.get("projectKey") and before.get("bootstrapKey"))


def _reuse_device(args: argparse.Namespace, host: str, repository: str, row: dict[str, Any]) -> None:
    """Compare both ends of the device link on the live site before binding this checkout."""
    project = str(row["projectId"])
    principal = row.get("principalId")
    target = "/api/projects/" + urllib.parse.quote(project, safe="")
    before = _read_local_credentials_file()
    context = _connection_context()
    if (not _device_can_bind(before, host, project, row["projectKey"])
            or context.get("host", host) != host or context.get("projectId", project) != project
            or (context.get("repository") and context["repository"] != row["repository"])):
        die("工作区已有其他绑定。保留原连接，未签发新 Key。", code=2, extra={"reason": "device_target_changed"})
    def disconnected() -> None:
        if (getattr(args, "reconnect", False) and re.fullmatch(r"human:[A-Za-z0-9_-]{1,128}", principal or "")
                and _read_local_credentials_file() == before and _connection_context() == context
                and _repository_identity(_origin_repository()) == row["repository"]):
            args.user_id = principal[len("human:"):]
            _connect_original_identity(args, host, repository, project)
            return
        die("这条连接已失效。未自动补签。本人要重新连接这台设备时，可由智能体用 --recover --reconnect 发起本人确认。",
            code=2, extra={"reason": "device_disconnected"})
    old_host = os.environ.get("CDS_HOST")
    try:
        os.environ["CDS_HOST"] = host
        def read(path: str, credential: str) -> dict[str, Any]:
            status, reply, _ = _request("GET", path, timeout=12, extra_headers={"X-AI-Access-Key": credential},
                                       follow_redirects=False, fatal_network_errors=False)
            if status == 401:
                disconnected()
            if status != 200 or not isinstance(reply, dict):
                die(f"未能核实这台设备的项目连接（HTTP {status}）。保留原绑定，不补签、不重复申请。",
                    code=2, extra={"reason": "device_check_failed"})
            return reply
        identity = read("/api/identity/whoami", row["credential"])
        user = identity.get("principal") or {}
        if (not principal or user.get("id") != principal or user.get("status") != "active"
                or not any(g.get("projectId") == project for g in identity.get("grants", []))):
            die("原账号或项目授权已变化，未恢复工作区或重新申请。", code=2,
                extra={"reason": "device_grant_changed"})
        ownership = read(target + "/access-status?include=device", row["projectKey"])
        if ownership.get("projectId") == project and ownership.get("state") == "credential-unusable":
            disconnected()
        if (ownership.get("projectId") != project or ownership.get("principalId") != principal
                or not identity.get("credentialId") or ownership.get("sourceCredentialId") != identity["credentialId"]
                or ownership.get("state") != "ready"):
            die("原项目 Key 已失效或设备归属已变化，请核对连接，未自动补签。", code=2,
                extra={"reason": "device_key_changed"})
        actual = read(target, row["projectKey"])
        actual = actual.get("project", actual)
        if (not isinstance(actual, dict) or actual.get("id") != project
                or _project_repository(actual) != row["repository"]
                or _repository_identity(_origin_repository()) != row["repository"]
                or (getattr(args, "user_id", None) and principal != "human:" + args.user_id)
                or _read_local_credentials_file() != before or _connection_context() != context
                or not _device_can_bind(before, host, project, row["projectKey"])):
            die("仓库、项目或本地绑定已变化。已停止恢复并保留原连接。", code=2,
                extra={"reason": "device_target_changed"})
        if getattr(args, "from_repository", False):
            _remember_device(host, project, principal, repository)
        elif not before.get("projectKey"):
            _save_local_credentials(host=host, project_id=project, project_key=row["projectKey"],
                                    repository=repository, project_name=actual.get("name"), project_slug=actual.get("slug"))
    finally:
        if old_host is None:
            os.environ.pop("CDS_HOST", None)
        else:
            os.environ["CDS_HOST"] = old_host
    scope = ownership.get("deviceScope")
    can_confirm = ownership.get("canConfirmCollaboration") is True
    if getattr(args, "_verify_extended", False) and scope != "collaboration":
        die("原连接已保留，但项目协作尚未生效。未新签 Key 或重复提交。", code=2)
    if getattr(args, "collaboration", False) and scope != "collaboration":
        if scope != "preview" or not can_confirm:
            die("站点暂未开放此连接的协作确认。保留原连接，请核对项目设置和有效 Key 的数量。", code=2)
        args._extend_device = row
        _connect_original_identity(args, host, repository, project)
        return
    result = {"projectId": project, "verified": True, "reused": True, "device": row.get("deviceLabel")}
    if scope in ("preview", "collaboration"):
        result.update(deviceScope=scope, canConfirmCollaboration=can_confirm)
    note = "已复用本机原连接，未签发新 Key。"
    if can_confirm:
        note += "当前仅限项目预览。受托做设计或规划时，可在原连接上补充确认项目协作。"
    ok(result, note=note)


def save_user_credential(host: str, credential: str, *, device: dict[str, Any] | None = None,
                         update_default: bool = True) -> str:
    """Keep one current identity for legacy commands, plus independent per-project device links."""
    with _device_lock("index"):
        data = _device_store()
        saved_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        entry = {"credential": credential, "origin": _setup_origin(host), "savedAt": saved_at}
        if device:
            entry.update({field: device.get(field) for field in ("projectId", "projectSlug", "principalId")})
            fields = ("origin", "projectId", "principalId", "repository")
            row = {**entry, **device}
            data["devices"] = [r for r in data.get("devices", []) if not all(
                r.get(field) == row.get(field) for field in fields)] + [row]
        if update_default:
            data.setdefault("hosts", {})[_normalize_host_key(host)] = entry
            data["defaultHost"] = _normalize_host_key(host)
        elif device:
            current = data["hosts"].get(_normalize_host_key(host), {})
            if current.get("credential") == credential:
                current["principalId"] = device["principalId"]
        _write_private_json(_USER_CREDENTIALS_PATH, data)
    return _USER_CREDENTIALS_PATH


def try_self_heal_project_credential(host: str, project_id: str) -> dict[str, Any] | None:
    """仓库里的项目级凭据读不到时，用用户级凭证当场补一张。

    返回 None = 没有用户级凭证、或该主体对这个项目没有授权（那就该走页面批准）。
    绝不静默失败成「未授权」——调用方拿到 None 要把原因说清楚。
    """
    user_cred = _project_user_credential(host, project_id, _origin_repository())
    if not user_cred:
        return None
    status, resp, _ = _request(
        "POST", "/api/identity/project-credentials",
        body={"projectId": project_id}, timeout=20,
        extra_headers={"x-ai-access-key": user_cred},
        fatal_network_errors=False, follow_redirects=False,
    )
    if status == 201 and isinstance(resp, dict) and str(resp.get("plaintext", "")).startswith("cdsp_"):
        repository = _repository_identity(_origin_repository())
        if resp.get("projectId") and resp["projectId"] != project_id:
            die("服务端返回了不同的项目，原连接已保留。", code=2)
        if (repository and resp.get("repository") == repository and resp.get("principalId")
                and resp.get("projectId") == project_id):
            save_user_credential(host, user_cred, device={"projectId": project_id, "projectSlug": resp.get("projectSlug"),
                "repository": repository, "principalId": resp["principalId"],
                "projectKey": resp["plaintext"], "deviceLabel": resp.get("deviceLabel")}, update_default=False)
        _save_local_credentials(host=host, project_id=project_id,
                                project_key=str(resp["plaintext"]))
        return {"projectId": project_id, "healed": True,
                "grantOrigin": resp.get("grantOrigin")}
    if isinstance(resp, dict) and resp.get("error") == "no_grant":
        return {"projectId": project_id, "healed": False,
                "reason": "no-grant", "nextStep": resp.get("nextStep")}
    return None


def _call_safe(method: str, path: str, timeout: int = 10,
               auth_key_override: str = "") -> Any:
    """像 _call(quiet=True) 但**网络错误也走 __error__ 包**而不是 _request.die()。

    背景：_request 在 URLError / TimeoutError 时调 die() —— die() 先 print
    一份错误 JSON 到 stdout，再 sys.exit。如果调用方用 `except SystemExit:`
    拦下走 fallback 再 print 成功 JSON，**JSON 模式下会输出两份 payload**，
    机器解析当场崩。

    为了让 preview-url / smoke 这类"网络故障静默退化"的命令真正干净，
    必须从一开始就不让 die() 写 stdout。本函数直接调 urllib，把所有失败
    收口为 `{"__error__": True, "status": N, "body": ...}` 包返回。
    """
    url = _cds_base() + path
    auth_headers = _auth_headers()
    if auth_key_override:
        auth_headers["X-AI-Access-Key"] = auth_key_override
    headers = {
        "Accept": "application/json",
        "X-CdsCli-Version": VERSION,
        **auth_headers,
    }
    req = urllib.request.Request(url, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            try:
                return json.loads(raw)
            except (json.JSONDecodeError, ValueError):
                return raw
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw)
        except (json.JSONDecodeError, ValueError):
            parsed = raw
        return {"__error__": True, "status": e.code, "body": parsed}
    except urllib.error.URLError as e:
        return {"__error__": True, "status": 0, "body": f"网络错误: {e.reason}"}
    except TimeoutError:
        return {"__error__": True, "status": 0,
                "body": f"请求超时 (timeout={timeout}s)"}


def _branches_path() -> str:
    """`/api/branches` 路径，自动追加 `?project=<id>`（取 CDS_PROJECT_ID）。

    必要性：多项目 CDS 下同一 git 分支名可能在多个项目里都存在，不带项目过滤
    取首条会拿到错误项目的 canonical id / previewSlug。所有按 git 分支查询的
    入口都要走这条路径。
    """
    project = os.environ.get("CDS_PROJECT_ID", "").strip()
    if project:
        return f"/api/branches?project={urllib.parse.quote(project)}"
    return "/api/branches"


def _match_branches_for_project(branches: list, git_branch: str,
                                project_slug_hints: Any,
                                already_scoped: bool) -> list:
    """从 `/api/branches` 结果里筛选属于当前项目的、且 git branch 字段匹配的条目。

    多项目 CDS 同一 git 分支名可能在不同项目都存在；如果没 CDS_PROJECT_ID
    走 server-side `?project=` 过滤，就要在客户端用本地仓库名 slugify 出来
    的 hint 做二次过滤——canonical id 形式是 `${projectSlug}-${slugify(branch)}`，
    且新版后端会返回 `projectSlug` / `projectId` 字段。

    - already_scoped=True 时（CDS_PROJECT_ID 已传给后端）跳过二次过滤
    - 否则永远按 project hint 校验——**即使只有一条匹配也要过滤**，否则别项目
      的同名分支会被误当成本项目的（用户无该分支但 CDS 上有他人同名）
    """
    # `body.get("branches", [])` 在 `"branches": null` 时返回 None（默认值只在
    # key 缺失时生效），传到这里迭代会 TypeError。在入口统一兜底为空 list。
    # 同时过滤非 dict 元素（API 可能返回 `[null]` / 混合类型 / 字符串等异常 payload），
    # 避免下面 `.get()` AttributeError 把畸形数据问题伪装成 traceback。
    branches = [b for b in (branches or []) if isinstance(b, dict)]
    matches = [b for b in branches if b.get("branch") == git_branch]
    if already_scoped:
        return matches
    # 不论几条都按 project hint 筛——单条来自别项目的同样要过滤掉
    legacy_bare_slug = _slugify_for_preview(git_branch)
    # 探测 CDS 实例是否已多项目化：只要 branches 列表里有**任何** entry
    # 带 projectId / projectSlug 字段，就说明后端是新版多项目格式，此时
    # legacy 兜底（裸 slug id）会跨项目误匹配（Bugbot High：另一项目的
    # legacy entry 会污染本项目结果）—— 必须禁用 legacy 启发式。
    multi_project_cds = any(b.get("projectId") or b.get("projectSlug")
                            for b in branches)
    if isinstance(project_slug_hints, str):
        hints = [project_slug_hints] if project_slug_hints else []
    else:
        hints = [h for h in (project_slug_hints or []) if isinstance(h, str) and h]
    expected_previews = {_compute_preview_slug(git_branch, h) for h in hints}

    def _belongs(b: dict) -> bool:
        if b.get("previewSlug") and b["previewSlug"] in expected_previews:
            return True
        if b.get("projectSlug") and b["projectSlug"] in hints:
            return True
        if b.get("projectId") and b["projectId"] in hints:
            return True
        # canonical id 前缀启发式（兼容老版 API 没 projectSlug 字段）
        bid = b.get("id", "")
        if any(bid.startswith(f"{h}-") for h in hints):
            return True
        # legacy 项目 canonical id 是裸 branch slug（无项目前缀）。仅在
        # **整个 CDS 实例都还是 legacy 单项目格式**时放行——避免多项目
        # CDS 下别人的 legacy entry 被误判成本项目。
        # 后端显式 `b.legacy=true` 也算（新版后端可能加这个字段）。
        if bid == legacy_bare_slug and (b.get("legacy") or not multi_project_cds):
            return True
        return False
    scoped = [b for b in matches if _belongs(b)]
    if matches and not scoped:
        # 仅当后端确实返回了 N 条同名分支但都不属于本项目时才提示。
        # branches 列表本就为空（API 失败被空集替代）时不打这条噪音 warn。
        hint_text = ", ".join(hints) or "<empty>"
        print(f"[warn] /api/branches 有 {len(matches)} 条同名分支但无一匹配项目"
              f" hint '{hint_text}'，可能是目录名 ≠ CDS 项目 slug；"
              f"设 CDS_PROJECT_ID 走 server-side 过滤更稳",
              file=sys.stderr)
    return scoped


def _die_if_ambiguous_project_matches(scoped: list, git_branch: str,
                                      project_slug_hints: list[str]) -> None:
    if len(scoped) <= 1:
        return
    die(f"/api/branches 有 {len(scoped)} 条同名分支 '{git_branch}' "
        f"同时匹配本地项目 hints '{', '.join(project_slug_hints)}'。"
        f"无法安全判断当前 checkout 对应哪个 CDS 项目；请设置 "
        f"CDS_PROJECT_ID=<真实 projectId> 后重试。",
        code=2, extra={
            "matches": scoped,
            "projectHints": project_slug_hints,
        })


def _branch_identity_summaries(branches: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """错误诊断只带项目身份，不把错误项目的预览地址误展示给调用方。"""
    return [{
        "id": branch.get("id"),
        "projectId": branch.get("projectId"),
        "projectSlug": branch.get("projectSlug"),
        "branch": branch.get("branch"),
    } for branch in branches]


def _warn_quiet_call_error(body: Any, label: str) -> bool:
    """如果 `_call(..., quiet=True)` 返回了 __error__ 包，打 stderr 警告并返回 True。
    调用方决定是否继续 / 退化。"""
    if isinstance(body, dict) and body.get("__error__"):
        status = body.get("status")
        msg = body.get("body")
        if isinstance(msg, dict):
            msg = msg.get("message") or msg.get("error") or msg
        print(f"[warn] {label}: HTTP {status} — {msg}", file=sys.stderr)
        return True
    return False


def _preview_urls_from_branch(branch: dict[str, Any]) -> list[str]:
    """只接受 CDS API 已发布的用户 Web 入口，不根据 slug / host 推算。

    新版 API 用 previewEntries 携带用户定义的名称与页面地址；旧版
    previewUrls / previewUrl 仅作兼容。探活地址不是页面入口，即使旧
    API 混入也会被过滤，而不是继续交付给用户。
    """
    raw_entries = branch.get("previewEntries")
    candidates: list[Any] = []
    if isinstance(raw_entries, list) and raw_entries:
        candidates = [entry.get("url") for entry in raw_entries if isinstance(entry, dict)]
    else:
        raw_urls = branch.get("previewUrls")
        candidates = list(raw_urls) if isinstance(raw_urls, list) else []
        primary = branch.get("previewUrl")
        if isinstance(primary, str) and primary.strip():
            candidates.insert(0, primary)

    urls: list[str] = []
    seen: set[str] = set()
    for candidate in candidates:
        if not isinstance(candidate, str):
            continue
        value = candidate.strip()
        parsed = urllib.parse.urlparse(value)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            continue
        if re.search(
            r"(?:^|/)(?:health|healthz|health-check|ready|readyz|readiness|live|livez|liveness)(?:/|$)",
            parsed.path,
            re.IGNORECASE,
        ):
            continue
        normalized = value.rstrip("/") + "/" if parsed.path in {"", "/"} else value
        if normalized in seen:
            continue
        seen.add(normalized)
        urls.append(normalized)
    return urls


def _git_repo_full_name(repo_root: str) -> str:
    """从 origin remote 解析 `owner/repo`。拿不到就返回空串，绝不猜。"""
    try:
        url = subprocess.check_output(
            ["git", "-C", repo_root, "remote", "get-url", "origin"],
            text=True, stderr=subprocess.DEVNULL).strip()
    except (subprocess.CalledProcessError, FileNotFoundError):
        return ""
    if not url:
        return ""
    # 支持 https://host/owner/repo(.git) 与 git@host:owner/repo(.git)
    tail = url.split(":")[-1] if url.startswith("git@") else url.split("//", 1)[-1]
    parts = [p for p in tail.replace(".git", "").split("/") if p]
    if len(parts) < 2:
        return ""
    return f"{parts[-2]}/{parts[-1]}"


def _changed_paths_since(repo_root: str, base_ref: str) -> list[str]:
    """本分支相对 base_ref 的改动文件清单。取不到就返回空 —— 服务端对空清单
    fail-open（算全部命中），宁可多列一条地址也不能漏掉一个真的被波及的项目。"""
    if not base_ref:
        return []
    try:
        out = subprocess.check_output(
            ["git", "-C", repo_root, "diff", "--name-only", f"{base_ref}...HEAD"],
            text=True, stderr=subprocess.DEVNULL)
    except (subprocess.CalledProcessError, FileNotFoundError):
        return []
    return [line.strip() for line in out.splitlines() if line.strip()]


def _try_preview_dispatch(repo_root: str, branch: str, base_ref: str) -> dict[str, Any] | None:
    """走服务端的「这次提交该给哪些预览地址」判定。

    这条路径的意义是**取消客户端的项目归属推算权**：一个仓库可以同时喂多个 CDS
    项目，同名分支天然可以属于好几个，本地怎么猜都是错的（下面那条旧路径里已经
    长出「自托管项目专用」的特判分支，就是判据开始分裂的症状）。客户端只交仓库、
    分支和可选的改动清单，项目归属与作用域判定全在服务端，与 push 分发同一份判据。

    返回 None 表示服务端不支持（老版本 CDS），调用方回退旧路径。
    """
    repo = _git_repo_full_name(repo_root)
    if not repo:
        return None
    body: dict[str, Any] = {"repo": repo, "branch": branch}
    changed = _changed_paths_since(repo_root, base_ref)
    if changed:
        body["changedPaths"] = changed
    # fatal_network_errors=False：新链路一旦网络抖动就 die() 会把它变成新的单点，
    # 而它本来只是「更好的那条路」——任何异常都该安静退回旧路径。
    status, resp, _ = _request("POST", "/api/preview-dispatch", body=body,
                               timeout=15, fatal_network_errors=False)
    if status == 404 or status == 405:
        return None          # 老版本 CDS 没有这条端点
    if status != 200 or not isinstance(resp, dict) or not resp.get("ok"):
        return None          # 任何异常都退回旧路径，不让新链路成为新的单点
    return resp


def cmd_preview_url(args: argparse.Namespace) -> None:
    """打印当前分支在 CDS 已发布的真实预览 URL。

    所有 skill / 文档 / handoff message 必须走这条命令。命令只信任
    `/api/branches` 的 previewUrl / previewUrls；禁止自己 slugify 或从
    CDS_HOST 猜测预览域。
    """
    # Step 0: 取 git 分支 + 仓库根
    try:
        branch = subprocess.check_output(
            ["git", "branch", "--show-current"],
            text=True, stderr=subprocess.DEVNULL).strip()
        repo_root = subprocess.check_output(
            ["git", "rev-parse", "--show-toplevel"],
            text=True, stderr=subprocess.DEVNULL).strip()
    except subprocess.CalledProcessError:
        die("当前目录不在 git 仓库内", code=1)
        return
    if not branch:
        die("当前没有分支（detached HEAD？）— 先 git checkout 一个功能分支", code=1)
        return

    project_slug_hints = _branch_lookup_project_slug_hints(repo_root)
    self_host_project_hint = _cds_self_project_slug_hint(repo_root)
    self_host_global_key = (
        _EXPLICIT_CREDENTIAL_ENV["AI_ACCESS_KEY"]
        if self_host_project_hint and not os.environ.get("CDS_PROJECT_KEY", "").strip() and _EXPLICIT_CREDENTIAL_ENV.get("AI_ACCESS_KEY")
        else ""
    )

    # Step 1: 必须有 CDS 实际连接上下文。`main()` 已会自动读取
    # .cds/credentials.json，因此一键接入后不需要污染 shell 环境变量。
    cds_host_set = bool(os.environ.get("CDS_HOST", "").strip())
    if not cds_host_set or not _has_cds_auth():
        die("当前项目未建立可用的 CDS 连接（缺 CDS_HOST 或项目凭据）。"
            "拒绝本地推算预览地址；请先从 CDS 右上角快速接入，"
            "或运行 cdscli connect 完成项目授权。",
            code=1)
        return

    # Step 1.5（2026-09-01）：优先走服务端派定。一个仓库可以同时喂多个 CDS 项目，
    # 「我这条分支属于哪个项目」在本地没有唯一答案；下面 Step 3 那套本地推算是历史
    # 路径，服务端支持时不再使用它。服务端不支持（老版本 CDS）才回退。
    dispatch = _try_preview_dispatch(repo_root, branch, str(getattr(args, "changed_since", "") or ""))
    if dispatch is not None:
        lines = [str(x) for x in (dispatch.get("lines") or [])]
        if lines:
            if _HUMAN:
                print("\n".join(lines))
            else:
                ok({"branch": branch, "repo": dispatch.get("repo"),
                    "lines": lines, "projects": dispatch.get("projects") or []},
                   note=f"{len(lines)} 个已发布入口")
            return
        # 没有地址不等于出错：要把三种情形分开说，别压成一句「取不到地址」。
        projects = dispatch.get("projects") or []
        if not projects:
            die(dispatch.get("message") or "该仓库下没有当前凭据可见的项目",
                code=2, extra={"repo": dispatch.get("repo"), "branch": branch})
            return
        detail = "；".join(
            f"{p.get('projectName') or p.get('projectId')}：{p.get('summary')}"
            for p in projects if isinstance(p, dict)
        )
        die(f"分支 '{branch}' 当前没有可用的预览入口。{detail}",
            code=4, extra={"branch": branch, "projects": projects})
        return

    # Step 2: 只读 CDS API。网络、鉴权、代理或 JSON 异常都是硬失败，
    # 不得转成一个“看起来合理”但未发布的 URL。
    if self_host_global_key:
        body = _call_safe(
            "GET",
            "/api/branches",
            timeout=10,
            auth_key_override=self_host_global_key,
        )
    else:
        body = _call_safe("GET", _branches_path(), timeout=10)
    if _warn_quiet_call_error(body, "调 /api/branches"):
        die("CDS API 无法返回真实预览地址，拒绝本地推算。"
            "请检查 CDS 连接、鉴权和服务状态后重试。",
            code=3, extra={"response": body})
        return
    if not isinstance(body, dict):
        die(f"/api/branches 返回非 JSON 响应"
            f"（type={type(body).__name__}），无法读取真实预览地址；"
            f"拒绝本地推算。",
            code=3, extra={"response": body})
        return

    # Step 3: 项目身份过滤。项目凭据带 CDS_PROJECT_ID 时优先由服务端
    # `?project=` 做确定性过滤；全局维护凭据才需本地 hint 辅助匹配。
    project_scoped = bool(os.environ.get("CDS_PROJECT_ID", "").strip()) and not self_host_global_key
    validate_scoped_project = bool(self_host_project_hint)
    branches_list = body.get("branches") or []
    scoped = _match_branches_for_project(
        branches_list,
        branch,
        project_slug_hints,
        project_scoped and not validate_scoped_project,
    )
    if not project_scoped:
        _die_if_ambiguous_project_matches(scoped, branch, project_slug_hints)
    if not scoped and (not project_scoped or validate_scoped_project):
        raw_same_branch = [b for b in branches_list
                           if isinstance(b, dict) and b.get("branch") == branch]
        if raw_same_branch:
            routing_hint = (
                f"当前分支应路由到 CDS Self 项目 '{self_host_project_hint}'，"
                f"但项目级凭据指向了其他项目。请从 CDS Self 项目重新快速接入。"
                if validate_scoped_project
                else "请用项目级快速接入重建 CDS_PROJECT_ID 绑定。"
            )
            die(f"/api/branches 有 {len(raw_same_branch)} 条同名分支 "
                f"'{branch}' 但都不属于本地项目 hint "
                f"'{', '.join(project_slug_hints)}'。{routing_hint}",
                code=2, extra={
                    "rawMatches": _branch_identity_summaries(raw_same_branch),
                    "projectHints": project_slug_hints,
                })
            return

    for matched in scoped:
        urls = _preview_urls_from_branch(matched)
        if not urls:
            die(f"/api/branches 匹配到分支 '{branch}'（id={matched.get('id')}）"
                f"但没有可用的 previewUrl / previewUrls。"
                f"拒绝根据 previewSlug 或 CDS_HOST 自行推算；"
                f"请先确认 CDS 已为该分支发布真实入口。",
                code=4, extra={"branch": matched})
            return
        if _HUMAN:
            print("\n".join(urls))
        else:
            ok({"source": "cds-api", "branch": branch,
                "branchId": matched.get("id"),
                "previewSlug": matched.get("previewSlug"),
                "url": urls[0], "urls": urls})
        return

    die(f"/api/branches 没找到当前 git 分支 '{branch}' 的 CDS 分支记录，"
        f"无法确认预览已发布；拒绝本地推算。"
        f"请先创建或部署 CDS 分支。",
        code=4, extra={
            "branch": branch,
            "projectHints": project_slug_hints,
        })


def cmd_branch_id(args: argparse.Namespace) -> None:
    """打印当前 git 分支对应的 CDS canonical branch id（零参数）。

    多项目 CDS 下，canonical id = `${projectSlug}-${slugify(branch)}`，
    不是裸 `tr '/' '-'`。所有需要往 `/api/branches/:id` 发请求的 skill
    （bridge / agent-guide / 任何 cdscli 子命令）都应通过这条命令拿 id，
    禁止手算。

    依赖：CDS_HOST + (AI_ACCESS_KEY 或 CDS_PROJECT_KEY)，否则 exit 1。
    """
    try:
        branch = subprocess.check_output(
            ["git", "branch", "--show-current"],
            text=True, stderr=subprocess.DEVNULL).strip()
        repo_root = subprocess.check_output(
            ["git", "rev-parse", "--show-toplevel"],
            text=True, stderr=subprocess.DEVNULL).strip()
    except subprocess.CalledProcessError:
        die("当前目录不在 git 仓库内", code=1)
        return
    if not branch:
        die("当前没有分支（detached HEAD？）", code=1)
        return
    project_slug_hints = _branch_lookup_project_slug_hints(repo_root)
    self_host_project_hint = _cds_self_project_slug_hint(repo_root)
    self_host_global_key = (
        _EXPLICIT_CREDENTIAL_ENV["AI_ACCESS_KEY"]
        if self_host_project_hint and not os.environ.get("CDS_PROJECT_KEY", "").strip() and _EXPLICIT_CREDENTIAL_ENV.get("AI_ACCESS_KEY")
        else ""
    )

    # 用 _call_safe 而不是 _call(quiet=True)：后者在 URLError / TimeoutError 时
    # _request.die() exit 1（违反 CLI 契约 4xx→2/5xx→3）。_call_safe 把 HTTP +
    # 网络错误统一收口为 __error__ 包（网络错误 status=0），下面按 status 路由 exit。
    if self_host_global_key:
        body = _call_safe(
            "GET",
            "/api/branches",
            timeout=10,
            auth_key_override=self_host_global_key,
        )
    else:
        body = _call_safe("GET", _branches_path(), timeout=10)
    # API 失败（401 / 5xx / 网络）必须明确暴露，不能被后面 "找不到分支" 兜底 die 遮蔽。
    # exit code 契约：4xx → 2（用户/认证错误），5xx + 网络错误 → 3（retriable）。
    if isinstance(body, dict) and body.get("__error__"):
        status = body.get("status")
        msg = body.get("body")
        if isinstance(msg, dict):
            msg = msg.get("message") or msg.get("error") or msg
        try:
            status_int = int(status) if status is not None else 0
        except (TypeError, ValueError):
            status_int = 0
        # 4xx → 2；其它（5xx / 0 网络错误 / 超时）→ 3（retriable）
        exit_code = 2 if 400 <= status_int < 500 else 3
        die(f"调 /api/branches 失败 HTTP {status}: {msg}（检查 CDS_HOST / 认证密钥）",
            code=exit_code, extra={"status": status, "body": body.get("body")})
        return
    # _call(quiet=True) 在 2xx 但响应非 JSON 时透传原始 str（如代理返回 HTML
    # 错误页 200）。直接 body.get(...) 会 AttributeError，给用户 traceback
    # 而不是结构化错误。
    if not isinstance(body, dict):
        die(f"/api/branches 返回非 JSON 响应（type={type(body).__name__}），"
            f"无法解析 — 检查 CDS proxy 是否健康，或 CDS_HOST 是否正确",
            code=3, extra={"body": body if isinstance(body, str) else repr(body)})
        return
    project_scoped = bool(os.environ.get("CDS_PROJECT_ID", "").strip()) and not self_host_global_key
    validate_scoped_project = bool(self_host_project_hint)
    branches_list = body.get("branches") or []
    matches = _match_branches_for_project(
        branches_list,
        branch,
        project_slug_hints,
        project_scoped and not validate_scoped_project,
    )
    if not project_scoped:
        _die_if_ambiguous_project_matches(matches, branch, project_slug_hints)
    for b in matches:
        bid = b.get("id")
        if bid:
            if _HUMAN:
                print(bid)
            else:
                ok({"branch": branch, "branchId": bid})
            return
    # 与 cmd_preview_url 行为对齐：raw 里**有**同名分支但本地 hint 排除掉，
    # 不能误导用户去 "先 /cds-deploy"——99% 是 repo 目录名 ≠ CDS 项目 slug，
    # 应该明确报错 + 提示设 CDS_PROJECT_ID（Bugbot Medium 抓出 cmd_branch_id
    # 漏了这个分支，会卡 bridge / tagging 流程）
    if not project_scoped or validate_scoped_project:
        raw_same_branch = [b for b in branches_list if b.get("branch") == branch]
        if raw_same_branch:
            routing_hint = (
                f"当前分支应路由到 CDS Self 项目 '{self_host_project_hint}'，"
                f"请从该项目重新快速接入。"
                if validate_scoped_project
                else "可能是仓库目录名 ≠ CDS 项目 slug — 设 CDS_PROJECT_ID=<真实 projectId> 重试，"
                     "或检查 /api/projects 列表。"
            )
            die(f"/api/branches 有 {len(raw_same_branch)} 条同名分支 '{branch}' "
                f"但都不属于本地项目 hint '{', '.join(project_slug_hints)}'。{routing_hint}",
                code=2, extra={
                    "rawMatches": _branch_identity_summaries(raw_same_branch),
                    "projectHints": project_slug_hints,
                })
            return
    die(f"CDS 里找不到 git 分支 '{branch}'，先跑 /cds-deploy 部署", code=2)


def cmd_branch_create(args: argparse.Namespace) -> None:
    """显式创建分支。POST /api/branches 用 `projectId` 字段(后端约定);
    CLI 暴露 --project flag 抹平这个 friction(F7)。

    body 还有 `branch` 字段。后端会读 project.repoPath + 这个 branch 名做
    git worktree,并基于 cds-compose 自动创建 build profiles + service 占位。
    """
    project = (args.project
               or os.environ.get("CDS_PROJECT_ID", "")).strip()
    if not project:
        die("--project 或 CDS_PROJECT_ID 必填", code=1)
    branch = (args.branch or "").strip()
    if not branch:
        die("--branch 必填", code=1)
    payload: dict[str, Any] = {"projectId": project, "branch": branch}
    # 波3 配置树:--from <sourceBranchId> = 从来源分支快照拷贝分支级配置
    # (profileOverrides + extraProfiles,拷贝后各自独立,并写派生溯源指针)
    source = (getattr(args, "from_branch", None) or "").strip()
    if source:
        payload["sourceBranchId"] = source
    body = _call("POST", "/api/branches", body=payload, timeout=60)
    if _HUMAN:
        bid = body.get("id") if isinstance(body, dict) else "?"
        status = body.get("status") if isinstance(body, dict) else "?"
        print(f"[OK] 已创建分支 {branch} id={bid} status={status}")
        return
    ok(body, note=f"已创建分支 {branch} (project={project})")


def cmd_preflight(args: argparse.Namespace) -> None:
    """检查 CDS 服务端和本地凭据的全套前置条件，避免 onboard 产生半成品项目。

    检查项：
      - CDS_HOST 有效（能连通 /healthz）
      - AI_ACCESS_KEY / CDS_PROJECT_KEY 认证可用（/api/config 通过）
      - reposBase 已配置（独立仓库 clone 依赖）
      - pending-import API 可访问（compose 提交依赖）
    """
    checks: list[dict[str, Any]] = []

    def _check(name: str, ok_val: bool, detail: str, fix: str = "") -> None:
        checks.append({
            "name": name,
            "pass": ok_val,
            "detail": detail,
            **({"fix": fix} if fix else {}),
        })

    # 1. CDS_HOST 连通性
    host_set = bool(os.environ.get("CDS_HOST", "").strip())
    _check("CDS_HOST 已设置", host_set,
           f"CDS_HOST={os.environ.get('CDS_HOST', '(未设置)')}",
           fix="export CDS_HOST=<your-cds-host>")
    if host_set:
        status, _, _ = _request("GET", "/healthz", timeout=8)
        _check("CDS /healthz 可达", 200 <= status < 400,
               f"HTTP {status}",
               fix="检查 CDS 服务是否运行，以及 CDS_HOST 是否正确")

    # 2. 认证凭据
    has_key = bool(os.environ.get("AI_ACCESS_KEY", "").strip()
                   or os.environ.get("CDS_PROJECT_KEY", "").strip())
    _check("认证凭据已设置", has_key,
           "AI_ACCESS_KEY 或 CDS_PROJECT_KEY 至少一个非空",
           fix="export AI_ACCESS_KEY=<key>")

    # 3. /api/config — reposBase
    repos_base_ok = False
    repos_base_val = None
    if host_set and has_key:
        status, cfg, _ = _request("GET", "/api/config", timeout=10)
        if 200 <= status < 300 and isinstance(cfg, dict):
            repos_base_val = cfg.get("reposBase")
            repos_base_ok = bool(repos_base_val)
            _check("/api/config 可访问", True, f"reposBase={repos_base_val!r}")
            _check("reposBase 已配置", repos_base_ok,
                   f"当前 reposBase={repos_base_val!r}",
                   fix="在 CDS 服务端设置环境变量 CDS_REPOS_BASE=<path>，如 /root/cds/.cds-repos，然后重启 CDS")
        else:
            _check("/api/config 可访问", False, f"HTTP {status}",
                   fix="检查认证凭据和 CDS 服务状态")

    passed = sum(1 for c in checks if c["pass"])
    total = len(checks)
    failed = [c for c in checks if not c["pass"]]
    result = {
        "passed": f"{passed}/{total}",
        "checks": checks,
        "ready": passed == total,
    }
    if failed:
        result["blockers"] = [
            {"name": c["name"], "fix": c.get("fix", "")} for c in failed
        ]
        die(f"preflight 未通过 ({passed}/{total})，{len(failed)} 项阻塞",
            code=2, extra={"data": result})
    ok(result, note=f"preflight 全部通过 ({passed}/{total})，可以执行 onboard")


def cmd_import(args: argparse.Namespace) -> None:
    """将本地已有的 compose 文件（不重新扫描）提交到 CDS pending-import。

    适用场景：scan 生成的 compose 已手工修改，需要直接提交而不触发重新扫描。
    """
    compose_file = os.path.abspath(args.compose)
    if not os.path.exists(compose_file):
        die(f"compose 文件不存在: {compose_file}", code=1)
    pid = args.project
    try:
        with open(compose_file, "r", encoding="utf-8") as f:
            yaml_content = f.read()
    except Exception as e:
        die(f"读取 {compose_file} 失败: {e}", code=1)
    if _HUMAN:
        print(f"[import] 提交 {os.path.basename(compose_file)} ({len(yaml_content)} bytes) → project {pid}")
    status, body, _ = _request(
        "POST", f"/api/projects/{urllib.parse.quote(pid)}/pending-import",
        body={"agentName": "cdscli", "purpose": "cdscli import",
              "composeYaml": yaml_content}, timeout=30,
    )
    if status >= 400:
        die(f"提交失败 HTTP {status}: {body}", code=2 if status < 500 else 3)
    import_id = body.get("importId") if isinstance(body, dict) else None
    approve_url = f"{_cds_base()}/project-list?pendingImport={import_id}"
    next_cmds = [
        f"cdscli project clone {pid}",
        f"cdscli branch create --project {pid} --branch main",
        f"cdscli branch deploy <branchId> --timeout 300",
        f"cdscli smoke <branchId>",
    ]
    # CDS-CLI-008/009: 结构化 nextActions —— Agent 可机读，按顺序执行
    next_actions = [
        {"step": "approve", "url": approve_url,
         "description": "用户在 dashboard 批准本次 import"},
        {"step": "wait", "command": f"cdscli import-wait {import_id}",
         "description": "等待 import 进入 approved/applied 状态"},
        {"step": "clone", "command": f"cdscli project clone {pid}",
         "description": "拉取项目 git 仓库到 CDS（如尚未 clone）"},
        {"step": "create-branch",
         "command": f"cdscli branch create --project {pid} --branch <name>",
         "description": "为目标分支创建 worktree + build profile"},
        {"step": "deploy", "command": "cdscli branch deploy <branchId>",
         "description": "触发部署"},
    ]
    ok({
        "importId": import_id,
        "approveUrl": approve_url,
        "composeFile": os.path.basename(compose_file),
        "yamlLen": len(yaml_content),
        "stage": "submitted",
        "nextSteps": "用户批准后依次执行：" + " && ".join(next_cmds),
        "nextActions": next_actions,
    }, note=f"已提交待批 (importId={import_id})，去 {approve_url} 批准；批准后执行 project clone")


# ── pending-import 状态查询（issue #553）─────────────────────────────

def _fetch_pending_import(import_id: str) -> dict[str, Any] | None:
    """查 GET /api/pending-imports/:id；用 _request 走标准错误路径。

    返回 None = 未找到 / 端点不存在；返回 dict = 完整 record。
    """
    s, body, _ = _request("GET",
                          f"/api/pending-imports/{urllib.parse.quote(import_id)}",
                          timeout=10)
    if s == 404:
        return None
    if not (200 <= s < 300):
        die(f"查询 import 失败 HTTP {s}: {body}",
            code=2 if s < 500 else 3)
    if isinstance(body, dict):
        # 端点返回 {import: {...}}，向下兼容直接返回 record
        return body.get("import") if "import" in body else body
    return None


def cmd_import_status(args: argparse.Namespace) -> None:
    """查询单个 pending-import 当前状态。

    输出: {ok, data: {importId, status, projectId, submittedAt, decidedAt?, ...}}
    status 枚举: pending / approved / rejected / applied / failed
    """
    import_id = (getattr(args, "id", None) or "").strip()
    if not import_id:
        die("import id 必填: cdscli import-status <importId>", code=1)
    rec = _fetch_pending_import(import_id)
    if rec is None:
        die(f"未找到 importId={import_id}（可能已过期或被清理）",
            code=2, extra={"data": {"importId": import_id, "status": "not_found"}})
    # 控制返回大小：raw YAML 通常很大，默认裁掉
    rec_compact = {k: v for k, v in rec.items()
                   if k not in ("composeYaml", "compose_yaml")}
    rec_compact["yamlLen"] = len(rec.get("composeYaml") or rec.get("compose_yaml") or "")
    ok(rec_compact, note=f"importId={import_id} status={rec.get('status', '?')}")


def cmd_import_wait(args: argparse.Namespace) -> None:
    """阻塞等待 import 进入终态（approved / rejected / applied / failed）。

    --timeout 默认 600s。每 3s 轮询一次。
    """
    import_id = (getattr(args, "id", None) or "").strip()
    if not import_id:
        die("import id 必填: cdscli import-wait <importId>", code=1)
    timeout = int(getattr(args, "timeout", 600) or 600)
    interval = int(getattr(args, "interval", 3) or 3)
    deadline = time.time() + timeout
    started_at = time.time()
    last_status: str | None = None
    poll_count = 0
    success_terminal = {"approved", "applied"}
    failure_terminal = {"rejected", "failed"}
    while time.time() < deadline:
        poll_count += 1
        rec = _fetch_pending_import(import_id)
        if rec is None:
            die(f"未找到 importId={import_id}", code=2,
                extra={"data": {"importId": import_id, "status": "not_found",
                                "polls": poll_count}})
        last_status = rec.get("status")
        if last_status in success_terminal:
            ok({
                "importId": import_id,
                "status": last_status,
                "projectId": rec.get("projectId"),
                "decidedAt": rec.get("decidedAt"),
                "decisionReason": rec.get("decisionReason"),
                "elapsed": int(time.time() - started_at),
                "polls": poll_count,
            }, note=f"import 已收敛: status={last_status}")
            return  # ok() 内部会 sys.exit(0),此处兜底防 SystemExit 被外层捕获后继续轮询
        if last_status in failure_terminal:
            die(f"import 已被拒绝/失败: status={last_status}", code=2,
                extra={"data": {
                    "importId": import_id,
                    "status": last_status,
                    "projectId": rec.get("projectId"),
                    "decidedAt": rec.get("decidedAt"),
                    "decisionReason": rec.get("decisionReason"),
                    "elapsed": int(time.time() - started_at),
                    "polls": poll_count,
                }})
            return  # die() 内部 sys.exit,同上兜底
        time.sleep(interval)
    die(f"等待 import 超时（{timeout}s），最近状态: {last_status}",
        code=2, extra={"data": {
            "importId": import_id,
            "status": last_status,
            "elapsed": int(time.time() - started_at),
            "polls": poll_count,
            "timeout": timeout,
        }})


def cmd_project_imports(args: argparse.Namespace) -> None:
    """列出某个项目下所有/最近的 pending-import 记录。

    服务端 GET /api/pending-imports 返回**全部** imports；这里按 projectId 过滤。
    --status 可选: pending(默认) / all / approved / rejected / applied / failed
    """
    pid = (getattr(args, "project", None) or "").strip()
    if not pid:
        die("--project 必填", code=1)
    status_filter = (getattr(args, "status", None) or "pending").strip()
    s, body, _ = _request("GET", "/api/pending-imports", timeout=10)
    if not (200 <= s < 300) or not isinstance(body, dict):
        die(f"查询 pending-imports 失败 HTTP {s}: {body}",
            code=2 if s < 500 else 3)
    imports = body.get("imports") or []
    filtered = []
    for imp in imports:
        if not isinstance(imp, dict):
            continue
        if imp.get("projectId") != pid:
            continue
        if status_filter != "all" and imp.get("status") != status_filter:
            continue
        filtered.append({
            "importId": imp.get("id"),
            "status": imp.get("status"),
            "agentName": imp.get("agentName"),
            "purpose": imp.get("purpose"),
            "submittedAt": imp.get("submittedAt"),
            "decidedAt": imp.get("decidedAt"),
        })
    ok({
        "projectId": pid,
        "filter": status_filter,
        "total": len(filtered),
        "imports": filtered,
    }, note=f"project={pid} {status_filter}={len(filtered)}")


def cmd_onboard(args: argparse.Namespace) -> None:
    """一键 onboarding:create + clone + 等 envMeta 出来 + 提示 required keys。

    主要用于把 friction F3+F7 收敛到一条命令。失败任意一步都立刻 die。
    URL 必填;name / slug / description 走 sensible defaults(slug 从 URL
    推断,name = slug 大写化的伪人话)。
    """
    git_url = (args.git_url or "").strip()
    if not git_url:
        die("git-url 必填", code=1)
    # slugify URL → 取最后一段去 .git
    seg = git_url.rstrip("/").split("/")[-1]
    if seg.endswith(".git"):
        seg = seg[:-4]
    auto_slug = "".join(c if (c.isalnum() or c == "-") else "-"
                        for c in seg.lower())
    auto_slug = auto_slug.strip("-") or "project"
    slug = (args.slug or auto_slug).strip()
    name = (args.name or seg or slug).strip()

    # Step 0: preflight — 检查 reposBase，避免创建半成品项目
    if _HUMAN:
        print(f"[0/3] 检查 CDS 服务端配置（preflight）")
    cfg = _call("GET", "/api/config", timeout=10, quiet=True)
    if isinstance(cfg, dict) and not cfg.get("__error__"):
        repos_base = cfg.get("reposBase")
        if not repos_base:  # 同时捕获 None 和空字符串，与 cmd_preflight 保持一致
            die(
                "preflight 失败：CDS 服务端未配置 CDS_REPOS_BASE，独立仓库项目无法 clone/deploy。\n"
                "用户需要做：在 CDS 服务端环境变量中设置 CDS_REPOS_BASE（如 /root/cds/.cds-repos）并重启 CDS。\n"
                "Agent 可在用户修复后重跑本命令。未创建任何项目，无需清理。",
                code=2,
            )
    elif _HUMAN:
        print(f"  [warn] 无法获取 /api/config，跳过 preflight（将继续尝试创建）")

    # Step 1: create
    if _HUMAN:
        print(f"[1/3] 创建项目 {slug} (name={name})")
    payload: dict[str, Any] = {"name": name, "slug": slug,
                               "gitRepoUrl": git_url}
    if args.description:
        payload["description"] = args.description.strip()
    # 走统一的建项目+换钥实现:onboard 此前自己 POST 然后丢掉后端返回的项目级 Key,
    # 用一次性 create-only 身份跑到这里会「项目建好、钥匙作废」,下一步 clone 必 401。
    create_outcome = _create_project_and_adopt_key(payload, timeout=30)
    pid = create_outcome["projectId"]
    if _HUMAN and create_outcome["adopted"]:
        print(f"  已切换到新项目授权（凭据: {create_outcome['credentialsPath']}）")

    # Step 2: clone (复用 cmd_project_clone 的流式解析)
    if _HUMAN:
        print(f"[2/3] git clone 项目 (id={pid})")
    clone_args = argparse.Namespace(id=pid)
    # 不能直接调 cmd_project_clone,它会 ok()/sys.exit。inline 重做轻量版:
    url = _cds_base() + f"/api/projects/{urllib.parse.quote(pid)}/clone"
    headers = {"Accept": "text/event-stream", **_auth_headers()}
    req = urllib.request.Request(url, method="POST",
                                 data=b"", headers=headers)
    clone_events: list[dict[str, Any]] = []
    env_meta_seen: dict[str, Any] | None = None
    final_event: str | None = None
    try:
        with urllib.request.urlopen(req, timeout=300) as resp:
            cur_event: str | None = None
            for line_bytes in resp:
                line = line_bytes.decode("utf-8", errors="replace").rstrip()
                if not line:
                    continue
                if line.startswith("event: "):
                    cur_event = line[7:].strip() or None
                    continue
                if line.startswith("data: "):
                    raw = line[6:]
                    try:
                        parsed = json.loads(raw)
                    except (json.JSONDecodeError, ValueError):
                        parsed = {"raw": raw}
                    if cur_event:
                        parsed["_event"] = cur_event
                    clone_events.append(parsed)
                    if cur_event == "env-meta" or "envMeta" in parsed:
                        env_meta_seen = parsed
                    if _HUMAN:
                        msg = (parsed.get("message")
                               or parsed.get("phase")
                               or parsed.get("step") or "")
                        print(f"  [{cur_event or 'data'}] {msg}".rstrip())
                    if cur_event in ("done", "error", "complete", "fail"):
                        final_event = cur_event
                        break
    except urllib.error.HTTPError as e:
        die(f"clone HTTP {e.code}: "
            f"{e.read().decode('utf-8','replace')[:200]}", code=2)
    except (urllib.error.URLError, TimeoutError):
        # 流闭/超时:已经 done 的话视作成功;否则保留 "stream-closed" 等下面 die
        # Codex review fix(PR #522)— 之前 final_event = final_event or "stream-closed",
        # 然后只在 ("error","fail") 时 die,导致 网络中断/timeout 在 done 之前发生时
        # cdscli onboard 会把"部分克隆 / 失败"当成成功 exit 0。修法:把 stream-closed
        # 也加入 die 列表,只有真正收到 done/complete 才算 success。
        final_event = final_event or "stream-closed"

    if final_event not in ("done", "complete"):
        die(f"clone 未正常完成: final_event={final_event!r} "
            f"(期望 done/complete);事件总数 {len(clone_events)}",
            code=2)

    # Step 3: 拉 required keys 提示用户填(走 GET /api/projects/:id 看 envMeta)
    if _HUMAN:
        print(f"[3/3] 检查 required env keys")
    detail = _call("GET", f"/api/projects/{urllib.parse.quote(pid)}",
                   timeout=15, quiet=True)
    required: list[str] = []
    if isinstance(detail, dict) and not detail.get("__error__"):
        em = (detail.get("envMeta") or detail.get("env_meta") or {})
        if isinstance(em, dict):
            for k, v in em.items():
                if isinstance(v, dict) and v.get("kind") == "required":
                    required.append(k)
    # fallback:从 clone events 里挑出 required(env_meta_seen)
    if not required and isinstance(env_meta_seen, dict):
        em2 = env_meta_seen.get("envMeta") or env_meta_seen.get("data") or {}
        if isinstance(em2, dict):
            for k, v in em2.items():
                if isinstance(v, dict) and v.get("kind") == "required":
                    required.append(k)

    if _HUMAN:
        if required:
            print(f"  需要用户填的 required env: {', '.join(required)}")
            print(f"  下一步: cdscli env set <KEY>=<VALUE> --scope {pid}")
        else:
            print("  没有 required env (或后端尚未生成 envMeta)")

    ok({"projectId": pid, "slug": slug, "name": name,
        "adoptedProjectKey": create_outcome["adopted"],
        "credentialsPath": create_outcome["credentialsPath"],
        "cloneEvents": len(clone_events),
        "finalEvent": final_event,
        "requiredEnvKeys": required},
       note=f"onboarding 完成 (project={pid}, required={len(required)})")


def cmd_env_get(args: argparse.Namespace) -> None:
    scope = args.scope or "_global"
    path = f"/api/env?scope={urllib.parse.quote(scope)}"
    body = _call("GET", path)
    if getattr(args, "metadata_only", False) and isinstance(body, dict):
        env = body.get("env")
        metadata: dict[str, Any] = {
            "scope": body.get("scope", scope),
            "missingRequiredEnvKeys": body.get("missingRequiredEnvKeys", []),
            "envMeta": body.get("envMeta", {}),
        }
        if isinstance(env, dict) and scope == "_all":
            metadata["envKeysByScope"] = {
                str(bucket): sorted(str(key) for key in values.keys())
                for bucket, values in env.items()
                if isinstance(values, dict)
            }
        elif isinstance(env, dict):
            metadata["envKeys"] = sorted(str(key) for key in env.keys())
        global_env = body.get("globalEnv")
        if isinstance(global_env, dict):
            metadata["globalEnvKeys"] = sorted(str(key) for key in global_env.keys())
        ok(metadata, note="仅返回环境变量键名和元数据")
    ok(body)


def cmd_env_set(args: argparse.Namespace) -> None:
    """支持两种调用形式(向后兼容):
      cdscli env set KEY=VALUE [--scope ...]      # 经典 form
      cdscli env set --key KEY --value VALUE [--scope ...]
    第二种适合 value 含 `=` 时(JSON / URL / base64)避免歧义。
    """
    k: str | None = None
    v: str | None = None
    if getattr(args, "key", None):
        k = args.key
        if getattr(args, "value_stdin", False):
            v = sys.stdin.read()
            if v.endswith("\n"):
                v = v[:-1]
        else:
            v = args.value if args.value is not None else ""
    elif getattr(args, "kv", None):
        if "=" not in args.kv:
            die("格式应为 KEY=VALUE,或改用 --key/--value", code=1)
        k, v = args.kv.split("=", 1)
    else:
        die("必须提供 KEY=VALUE 位置参数 或 --key/--value 组合", code=1)
    scope = args.scope or "_global"
    body = _call("PUT",
                 f"/api/env/{urllib.parse.quote(k)}?scope={urllib.parse.quote(scope)}",
                 body={"value": v})
    ok(body, note=f"set {k} in scope={scope}")


# ── 构建配置(就绪超时 / 部署模式)──────────────────────────────────
#
# 背景(2026-06-24):就绪探测超时(探活)和部署模式(web=dev/release)以前被误以为
# 是 dashboard 专属、API key 设不了。其实后端早有端点,且和 `branch deploy` 同一套
# 鉴权(AI access key 直接可调):
#   GET  /api/build-profiles[?project=ID]               列出构建配置
#   PUT  /api/build-profiles/:id/deploy-mode {mode}     切换 profile 的激活部署模式
#   PUT  /api/build-profiles/:id {readinessProbe:{...}} 改就绪探测(GET-合并-PUT 保字段)
#   PUT  /api/branches/:id/profile-overrides/:pid {activeDeployMode} 单分支部署模式覆盖
# 这一组命令把它们补进 cdscli,AI 用 key 即可设置,不再依赖 dashboard。

def _find_build_profile(profile_id: str, project: str | None) -> dict[str, Any]:
    """GET 构建配置列表并按 id 命中。readiness 改动要 GET-合并-PUT,避免整体替换
    readinessProbe 丢掉 path/interval/noHttp。"""
    path = "/api/build-profiles"
    if project:
        path += f"?project={urllib.parse.quote(project)}"
    body = _call("GET", path)
    profiles = (body or {}).get("profiles") if isinstance(body, dict) else None
    for p in profiles or []:
        if isinstance(p, dict) and p.get("id") == profile_id:
            return p
    die(f"构建配置 '{profile_id}' 未找到"
        + (f"(project={project})" if project else "(可加 --project 缩小范围)"), code=2)
    raise SystemExit(2)  # unreachable, satisfies type checker


def _prebuilt_mode_ids(p: dict[str, Any]) -> list[str]:
    """deployModes 里 prebuilt 为 true 的模式 id（极速版 / CI 预构建）。

    模式名不是判据：本仓库叫 express，别的项目可以叫任何名字；接入口令要求 Agent
    只认这个列表，而不是按名字猜。prebuilt 只认布尔 True——服务端门禁 isPrebuiltMode
    用的是 `=== true`，compose 导入时字符串 'true' 已被规整成布尔，但直接 POST 建的
    配置不会规整；这里若把字符串也当 True，会让 Agent 按提示切过去后反复吃 409
    （Codex PR #1513 第七轮 P2）。
    """
    # 与服务端 isPrebuiltMode 同口径：带 managedBuild 的 profile 是宿主上的源码构建，
    # 任何模式都不算极速版（Codex PR #1513 第六轮 P2）。
    if p.get("managedBuild"):
        return []
    modes = p.get("deployModes") or {}
    inherited = p.get("prebuiltImage") is True
    out: list[str] = []
    for mode_id, mode in modes.items():
        if not isinstance(mode, dict):
            continue
        prebuilt = mode.get("prebuilt")
        # 与服务端 isPrebuiltMode 同口径：mode.prebuilt ?? profile.prebuiltImage——镜像站点上
        # 未声明 prebuilt 的模式继承 prebuiltImage，也是可切的极速版（Codex PR #1513 第五轮 P2）。
        if prebuilt is None:
            is_prebuilt = inherited
        else:
            is_prebuilt = prebuilt is True
        if is_prebuilt:
            out.append(str(mode_id))
    return out


def _profile_summary(p: dict[str, Any]) -> dict[str, Any]:
    rp = p.get("readinessProbe") or {}
    return {
        "id": p.get("id"),
        "name": p.get("name"),
        "projectId": p.get("projectId"),
        "activeDeployMode": p.get("activeDeployMode") or None,
        "deployModes": list((p.get("deployModes") or {}).keys()),
        # 极速版（CI 预构建）判据：Agent 分支必须从这里选模式，空列表 = 项目还没接 CI 预构建
        "prebuiltModes": _prebuilt_mode_ids(p),
        # 整个 profile 就是预构建镜像站点（cds.prebuilt-image），无需切模式；带 managedBuild 的不算
        "prebuiltImage": p.get("prebuiltImage") is True and not p.get("managedBuild"),
        "readiness": {
            "timeoutSeconds": rp.get("timeoutSeconds"),
            "intervalSeconds": rp.get("intervalSeconds"),
            "path": rp.get("path"),
            "noHttp": rp.get("noHttp"),
        },
    }


def cmd_profile_list(args: argparse.Namespace) -> None:
    project = getattr(args, "project", None) or os.environ.get("CDS_PROJECT_ID")
    path = "/api/build-profiles"
    if project:
        path += f"?project={urllib.parse.quote(project)}"
    body = _call("GET", path)
    profiles = (body or {}).get("profiles") if isinstance(body, dict) else []
    ok([_profile_summary(p) for p in (profiles or []) if isinstance(p, dict)],
       note=f"{len(profiles or [])} 个构建配置" + (f"(project={project})" if project else ""))


def cmd_profile_deploy_mode(args: argparse.Namespace) -> None:
    mode = "" if getattr(args, "reset", False) else args.mode
    if not args.reset and not mode:
        die("必须提供部署模式名,或用 --reset 恢复默认", code=1)
    body = _call("PUT", f"/api/build-profiles/{urllib.parse.quote(args.id)}/deploy-mode",
                 body={"mode": mode})
    ok(body, note=f"profile {args.id} 部署模式 -> {mode or 'default'}")


def cmd_profile_readiness(args: argparse.Namespace) -> None:
    if (args.timeout is None and args.interval is None and args.path is None
            and args.no_http is None):
        die("至少提供一项:--timeout / --interval / --path / --no-http|--http", code=1)
    project = getattr(args, "project", None) or os.environ.get("CDS_PROJECT_ID")
    existing = _find_build_profile(args.id, project)
    probe = dict(existing.get("readinessProbe") or {})  # 合并,不整体替换
    if args.timeout is not None:
        probe["timeoutSeconds"] = args.timeout
    if args.interval is not None:
        probe["intervalSeconds"] = args.interval
    if args.path is not None:
        probe["path"] = args.path
    if args.no_http is not None:
        probe["noHttp"] = args.no_http
    _call("PUT", f"/api/build-profiles/{urllib.parse.quote(args.id)}",
          body={"readinessProbe": probe})
    ok({"profileId": args.id, "readinessProbe": probe},
       note=f"profile {args.id} 就绪探测已更新(改完需重新部署生效)")


def cmd_branch_set_mode(args: argparse.Namespace) -> None:
    # Codex P2「Preserve existing branch overrides when setting mode」：
    # PUT /profile-overrides/:pid 是**整体替换**，只发 activeDeployMode 会把该分支已有的
    # env / containerPort / dockerImage / pathPrefixes 等覆盖字段清掉，下次部署用错端口/镜像。
    # 先取现有覆盖、只合并这一个字段再 PUT。
    existing: dict = {}
    try:
        listing = _call("GET", "/api/branches", timeout=30)
        for b in (listing.get("branches", []) if isinstance(listing, dict) else []):
            if b.get("id") == args.id:
                ov = (b.get("profileOverrides") or {}).get(args.profile)
                if isinstance(ov, dict):
                    # GET 回来的覆盖对象把未设字段以 null 占位（dbScope: null 等），而 PUT 端
                    # 对 dbScope / dbInit 做枚举校验时 null 不等于「未提供」，原样回传即 400
                    # 「dbScope 非法」。只回传真正设过的字段；updatedAt 是服务端戳，不回传。
                    existing = {k: v for k, v in ov.items() if v is not None and k != "updatedAt"}
                break
    except Exception:
        existing = {}  # 取不到就退化为只设模式（与旧行为一致，至少不更糟）
    existing["activeDeployMode"] = args.mode
    body = _call("PUT",
                 f"/api/branches/{urllib.parse.quote(args.id)}"
                 f"/profile-overrides/{urllib.parse.quote(args.profile)}",
                 body=existing)
    ok(body, note=f"分支 {args.id} / profile {args.profile} 部署模式覆盖 -> {args.mode}"
                  "(已保留其它覆盖字段；需重新部署生效)")


# ── 分支级临时额外服务（branch-local extra services）────────────────────
# 场景:某分支临时要接 Nacos/Kafka 等实验容器,只作用于本分支、不进项目配置、
# 删分支即消失。后端契约(design.cds.branch-local-extra-services):
#   GET  /api/branches/:id/extra-services            → {extraProfiles:[...(env 已脱敏 ***)]}
#   PUT  /api/branches/:id/extra-services[?redeploy=1] → 整体替换(数组),空数组=清空
# 两条服务端铁律(cds/src/routes/branches.ts PUT handler),CLI 依赖它们:
#   1. env merge 不 replace:同 id 旧 env 为基底叠加入参,省略 env 不丢旧密钥;
#   2. 掩码哨兵剥离:入参值为 *** 等哨兵时保留旧值 → GET 的脱敏结果直接回传 PUT 是安全的。
# 因此 set/remove 走「GET → 本地改 → PUT 全量」读改写,无需 reveal 明文。

def _parse_env_pairs(pairs: list[str] | None) -> dict[str, str]:
    env: dict[str, str] = {}
    for raw in pairs or []:
        if "=" not in raw:
            die(f"--env 需要 KEY=VALUE 形式,收到: {raw}", code=1)
        k, _, v = raw.partition("=")
        if not k.strip():
            die(f"--env 的 KEY 不能为空: {raw}", code=1)
        env[k.strip()] = v
    return env


def _get_extra_profiles(branch_id: str) -> list[dict]:
    body = _call("GET", f"/api/branches/{urllib.parse.quote(branch_id)}/extra-services",
                 timeout=30)
    lst = (body or {}).get("extraProfiles") if isinstance(body, dict) else None
    return [p for p in (lst or []) if isinstance(p, dict)]


def _put_extra_profiles(branch_id: str, profiles: list[dict],
                        redeploy: bool) -> dict:
    path = f"/api/branches/{urllib.parse.quote(branch_id)}/extra-services"
    if redeploy:
        path += "?redeploy=1"
    # PUT 触发 redeploy 时服务端会等 deploy 请求被「接受」才回包,给足超时
    return _call("PUT", path, body={"extraProfiles": profiles},
                 timeout=120 if redeploy else 30)


def _extra_summary(p: dict) -> str:
    bits = [f"{p.get('id','?')}", f"image={p.get('dockerImage','?')}",
            f"port={p.get('containerPort','?')}"]
    if p.get("subdomain"):
        bits.append(f"subdomain={p['subdomain']}")
    if p.get("dbScope"):
        bits.append(f"dbScope={p['dbScope']}")
    if p.get("env"):
        bits.append(f"env×{len(p['env'])}")
    return "  ".join(bits)


def cmd_branch_extra_list(args: argparse.Namespace) -> None:
    profiles = _get_extra_profiles(args.id)
    if _HUMAN:
        print(f"分支 {args.id} 的临时额外服务: {len(profiles)} 个")
        for p in profiles:
            print(f"  - {_extra_summary(p)}")
        return
    ok({"branchId": args.id, "extraProfiles": profiles})


def cmd_branch_extra_set(args: argparse.Namespace) -> None:
    """upsert 单个额外服务(--id + 字段旗标),或 --file 整体替换。

    读改写:先 GET 现有列表(env 已脱敏,回传安全),再按 --id 合并字段,最后 PUT 全量。
    --redeploy 让声明的服务真正起容器(否则纯配置落库,下次部署才生效)。
    """
    if args.file:
        with open(args.file, "r", encoding="utf-8") as f:
            data = json.load(f)
        profiles = data.get("extraProfiles") if isinstance(data, dict) else data
        if not isinstance(profiles, list):
            die("--file 内容必须是数组,或 {\"extraProfiles\": [...]} 对象", code=1)
        body = _put_extra_profiles(args.id, profiles, args.redeploy)
        ok(body, note=f"分支 {args.id} 额外服务已整体替换({len(profiles)} 个)"
                      + (";已触发重部署" if body.get("redeployTriggered") else
                         ";纯配置变更,--redeploy 或下次部署时生效"))
        return
    if not args.service_id:
        die("必须提供 --id(upsert 单个服务)或 --file(整体替换)", code=1)
    profiles = _get_extra_profiles(args.id)
    existing = next((p for p in profiles if p.get("id") == args.service_id), None)
    svc: dict[str, Any] = dict(existing or {"id": args.service_id})
    if existing is None and not args.image:
        die(f"新建额外服务 \"{args.service_id}\" 必须提供 --image", code=1)
    if args.image:
        svc["dockerImage"] = args.image
    if args.port is not None:
        svc["containerPort"] = args.port
    if existing is None and args.port is None:
        die(f"新建额外服务 \"{args.service_id}\" 必须提供 --port(容器端口)", code=1)
    if args.command is not None:
        svc["command"] = args.command
    if args.work_dir is not None:
        svc["workDir"] = args.work_dir
    if args.container_work_dir is not None:
        svc["containerWorkDir"] = args.container_work_dir
    if args.entrypoint is not None:
        svc["entrypoint"] = args.entrypoint
    if args.db_scope is not None:
        svc["dbScope"] = args.db_scope
    if args.subdomain is not None:
        # 显式空串 = 有意清空命名 URL;省略 = 服务端继承旧值
        svc["subdomain"] = args.subdomain
    env_pairs = _parse_env_pairs(args.env)
    if env_pairs:
        # 服务端 merge 不 replace:只需带上改动的 key(旧 env 由服务端基底保留)
        svc["env"] = {**(svc.get("env") or {}), **env_pairs}
    if args.depends_on:
        svc["dependsOn"] = args.depends_on
    if args.path_prefix:
        svc["pathPrefixes"] = args.path_prefix
    merged = [p for p in profiles if p.get("id") != args.service_id] + [svc]
    body = _put_extra_profiles(args.id, merged, args.redeploy)
    verb = "已更新" if existing else "已声明"
    ok(body, note=f"分支 {args.id} 额外服务 \"{args.service_id}\" {verb}"
                  + (";已触发重部署,几十秒后容器就位" if body.get("redeployTriggered") else
                     ";纯配置变更,--redeploy 或下次部署时生效"))


def cmd_branch_extra_remove(args: argparse.Namespace) -> None:
    profiles = _get_extra_profiles(args.id)
    remaining = [p for p in profiles if p.get("id") != args.service_id]
    if len(remaining) == len(profiles):
        die(f"分支 {args.id} 没有 id 为 \"{args.service_id}\" 的额外服务", code=2)
    body = _put_extra_profiles(args.id, remaining, args.redeploy)
    note = f"分支 {args.id} 额外服务 \"{args.service_id}\" 已移除"
    if body.get("removalRolledBack"):
        note = (f"移除被回滚:重部署被拒且该服务仍在运行,为避免幽灵服务已恢复配置"
                f"(详见 redeployRejected)")
    elif body.get("redeployTriggered"):
        note += ";已触发重部署,在跑容器将被下掉"
    else:
        note += ";纯配置变更,若容器在跑需 --redeploy 才真正下掉"
    ok(body, note=note)


# ── 验收报告 / 报告文件夹（CDS 自托管，POST /api/reports + /api/report-folders）──
# 结构化验收复用同一认证与请求实现；领取票据只存 git 忽略的私有文件，不进入 stdout。
def _acceptance_id(value: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,119}", value) or value in ("constructor", "prototype"):
        die("任务或用例编号格式不正确", code=1)
    return urllib.parse.quote(value, safe="")


def _acceptance_case_id(value: str) -> str:
    if len(value) > 300:
        die("检查项编号超出长度限制", code=1)
    return "%2F".join(_acceptance_id(segment) for segment in value.split("/"))


def _acceptance_json_file(filename: str) -> dict[str, Any]:
    try:
        with open(filename, encoding="utf-8") as f:
            value = json.load(f)
    except (OSError, ValueError):
        die("无法读取验收数据文件，请检查文件是否存在且为有效 JSON", code=1)
    if not isinstance(value, dict):
        die("验收数据必须是 JSON 对象", code=1)
    if "leaseToken" in value:
        die("验收数据文件不得包含领取票据；票据由 CLI 安全装载", code=1)
    return value


def _acceptance_lease_path(task_id: str) -> str:
    _acceptance_id(task_id)
    root = _workspace_root()
    return os.path.join(root, ".cds", "acceptance-leases", task_id + ".json")


def _acceptance_lease(task_id: str) -> str:
    filename = _acceptance_lease_path(task_id)
    try:
        info = os.lstat(filename)
        if os.path.islink(filename) or (os.name != "nt" and (info.st_mode & 0o077)):
            die("领取票据文件权限不安全，请重新领取任务", code=1)
        with open(filename, encoding="utf-8") as f:
            value = json.load(f)
        if value.get("taskId") != task_id or value.get("host") != _cds_base():
            die("领取票据不属于当前任务或 CDS 入口，请重新领取", code=1)
        token = value.get("leaseToken")
        if not isinstance(token, str) or not token:
            raise ValueError("empty lease")
        return token
    except (OSError, ValueError, AttributeError):
        die("没有可用的领取票据，请先领取任务", code=1)


def _planning_proposal_payload(args: argparse.Namespace, project: str) -> dict[str, Any]:
    trigger = {"ci": "test", "adr-file": "adr"}.get(args.trigger, args.trigger)
    source = {"type": trigger, "ref": args.ref}
    if args.url is not None:
        source["url"] = args.url
    if args.excerpt is not None:
        source["excerpt"] = args.excerpt

    draft = {"title": args.title}
    if args.summary is not None:
        draft["summary"] = args.summary
    decision_change = None
    if args.change is not None:
        if args.kind != "decision" or not args.decision or not args.expected_version or args.expected_version < 1:
            die("修订或采纳提案需要指定原决策编号及当前版本")
        decision_change = {"decisionId": args.decision, "expectedVersion": args.expected_version, "change": args.change}
    elif args.expected_version is not None or (args.kind == "decision" and args.decision is not None):
        die("请选择修订或采纳，并指定原决策编号及当前版本")
    elif args.decision is not None:
        draft["decisionId"] = args.decision
    for key, value in (("whyDebt", args.why_debt), ("priority", args.priority), ("criteria", args.criterion),
                       ("tags", args.tag), ("module", args.module)):
        if value is None:
            continue
        if args.kind != "debt":
            die("模块、优先级、欠债理由、偿还标准和标签用于债务提案")
        draft[key] = value
    if args.kind == "decision" and trigger == "adr" and args.url:
        draft["links"] = [{"type": "adr", "url": args.url, "title": args.ref[:120]}]
    if args.alias or args.applies_to or args.evidence_level:
        if args.kind != "decision":
            die("日常说法、适用对象和证据等级用于决策提案")
        if args.alias:
            draft["aliases"] = args.alias
        if args.applies_to:
            draft["appliesTo"] = [{"kind": kind, "ref": name} for kind, name in args.applies_to]
        if args.evidence_level:
            if not args.url:
                die("请用 --url 提供决策原始依据")
            if args.evidence_level == "inferred" and not args.evidence_basis:
                die("推断的决策需要说明推断依据")
            draft["provenance"] = {key: value for key, value in {
                "level": args.evidence_level, "url": args.url, "occurredOn": args.occurred_on,
                "decidedBy": args.decided_by, "basis": args.evidence_basis,
            }.items() if value is not None}
    elif args.occurred_on or args.decided_by or args.evidence_basis:
        die("请提供 --evidence-level 以填写原始依据")
    if args.target_label and not args.target:
        die("请指定预览目的地的路径")
    if args.target and not args.pr_url:
        die("请提供对应的拉取请求链接")
    if args.pr_url:
        if args.kind != "decision":
            die("请在债务或计划提案的触发来源中附上拉取请求链接")
        draft["pullRequest"] = {"url": args.pr_url}
        if args.target:
            draft["pullRequest"]["target"] = {"label": args.target_label or args.target, "path": args.target}

    body = {"type": "proposal.submit", "kind": args.kind, "draft": draft, "source": source}
    if decision_change is not None:
        body["decisionChange"] = decision_change
    skill = args.skill if args.skill is not None else _safe_identity_env("CDS_SKILL_NAME", "CODEX_SKILL_NAME", max_length=80)
    if skill:
        body["skill"] = skill
    if args.confidence is not None:
        if not 0 <= args.confidence <= 1:
            die("请填写 0 到 1 之间的把握度")
        body["confidence"] = args.confidence
    return _planning_proposal_request(body, project, args.request_id)


def _planning_proposal_request(body: dict[str, Any], project: str, request_id: str | None) -> dict[str, Any]:
    material = json.dumps([project, body], sort_keys=True, ensure_ascii=False).encode()
    return {**body, "requestId": request_id or "proposal:" + hashlib.sha256(material).hexdigest()}


def _decision_record(args: argparse.Namespace, board: dict[str, Any]) -> dict[str, Any]:
    def key(text: str) -> str:
        return " ".join(unicodedata.normalize("NFKC", text).lower().split())

    title, why, ref = args.title.strip(), args.why.strip(), args.ref.strip()
    if not title or not why or not ref:
        die("请写明定了什么、为什么和稳定来源")
    draft = {"title": title, "rationale": why}
    source = {"type": "manual", "ref": ref}
    if args.url:
        source["url"] = args.url
    if args.occurred_on:
        if not args.url:
            die("注明决定日期时请用 --url 附上原始依据")
        draft["provenance"] = {"level": "original", "url": args.url, "occurredOn": args.occurred_on}

    # A previous receipt may still say pending after someone handled the proposal.
    # Prefer the live project state, and never turn an edit into a new decision.
    for field in ("decisions", "proposals"):
        if not isinstance(board.get(field), list):
            die("决策或提案列表不完整，请核对项目后重试")
        for row in board[field]:
            if field == "proposals" and row.get("kind") != "decision":
                continue
            item = row["draft"] if field == "proposals" else row
            names = [item["title"], *item.get("aliases", [])]
            if row.get("source", {}).get("ref") != ref and all(key(name) != key(title) for name in names):
                continue
            if field == "proposals" and row.get("source") == source and item == draft and not row.get("decisionChange"):
                ok({"projectId": board["projectId"], "result": row, "reused": True})
            die("已有相同来源或标题的记录，请核对编号，修订沿用原记录",
                code=2, extra={"errorCode": "decision_exists", "id": row["id"], "status": row.get("status")})

    return _planning_proposal_request({"type": "proposal.submit", "kind": "decision", "source": source, "draft": draft},
                                      board["projectId"], args.request_id)


def _planning_duplicate_candidates(items: Any) -> list[dict[str, Any]]:
    if not isinstance(items, list) or len(items) > 6:
        die("CDS 返回的疑似重复债务列表无效，请重新查询")
    candidates = []
    for item in items:
        if not isinstance(item, dict):
            die("CDS 返回的疑似重复债务格式无效，请重新查询")
        candidate_id = item.get("id")
        score = item.get("similarity")
        if (not isinstance(candidate_id, str) or not re.fullmatch(r"[a-zA-Z0-9_.:@/+\-]{1,160}", candidate_id)
                or not isinstance(item.get("title"), str) or item.get("status") not in ("open", "deferred", "in_progress", "repaid", "dropped")
                or type(score) not in (int, float) or not 0 <= score <= 1):
            die("CDS 返回的疑似重复债务格式无效，请重新查询")
        candidate = {key: item[key] for key in ("id", "title", "status", "similarity")}
        for key in ("owner", "summary"):
            if isinstance(item.get(key), str):
                candidate[key] = item[key]
        if type(item.get("version")) is int:
            candidate["version"] = item["version"]
        candidates.append(candidate)
    return candidates


def _read_planning_file(filename: str) -> Any:
    try:
        with open(filename, "rb") as stream:
            content = stream.read(3 * 1024 * 1024 + 1)
        if len(content) > 3 * 1024 * 1024:
            die("提交文件过大，请分批提交")
        return json.loads(content)
    except (OSError, ValueError):
        die("无法读取命令文件，请提供有效 JSON")


def _repayment_screenshot(stage: str, source: str, rectangle: str) -> dict:
    filename, separator, label = source.partition("=")
    suffix = Path(filename).suffix.lower()
    mime = {".png": "image/png", ".jpeg": "image/jpeg", ".jpg": "image/jpeg", ".webp": "image/webp"}.get(suffix)
    if not separator or not label.strip() or not mime:
        die("请用 图片文件=证据说明 提供 PNG、JPEG 或 WebP 截图")
    try:
        position = [float(value) for value in rectangle.split(",")]
        if len(position) != 4 or not all(0 <= value <= 1 for value in position):
            raise ValueError("invalid rectangle")
    except ValueError:
        die("--mark 请填写 0 到 1 之间的 x,y,width,height")
    try:
        with open(filename, "rb") as stream:
            pixels = stream.read(600 * 1024 + 1)
    except OSError:
        die("无法读取截图文件")
    if not pixels or len(pixels) > 600 * 1024:
        die("截图须为 600 KiB 以内的有效图片")
    return {"stage": stage, "label": label.strip(), "dataUrl": f"data:{mime};base64," + base64.b64encode(pixels).decode("ascii"),
            "mark": dict(zip(("x", "y", "width", "height"), position))}


def _decision_confirmation(args: argparse.Namespace, project: str, request: Callable[..., dict[str, Any]]) -> None:
    """Issue at most once. Resuming or waiting never repeats the write or needs the ticket."""
    route = "/decision-confirmations"
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,160}", args.id) or args.if_version < 1 or not 1 <= args.timeout <= 900:
        die("请核对提案编号、版本和等待秒数（1 至 900）")
    target = {"proposalId": args.id, "expectedVersion": args.if_version}
    request_id = getattr(args, "request_id", None)

    def checked(data: dict[str, Any]) -> dict[str, Any]:
        rid = data.get("requestId")
        if (data.get("projectId") != project or data.get("proposalId") != args.id
                or type(data.get("expectedVersion")) is not int or data["expectedVersion"] != args.if_version
                or not isinstance(rid, str) or not re.fullmatch(r"[a-f0-9-]{36}", rid)
                or (request_id is not None and rid != request_id)
                or not isinstance(data.get("expiresAt"), str) or not data["expiresAt"]):
            die("确认回执与项目、提案、版本或请求编号不符，请核对原请求")
        return {"projectId": project, **target, "requestId": rid, "expiresAt": data["expiresAt"], "status": data.get("status")}

    if args.planning_action == "request-confirmation":
        host = urllib.parse.urlsplit(_cds_base())
        if host.scheme != "https" and host.hostname not in ("localhost", "127.0.0.1", "::1"):
            die("请使用 HTTPS 的 CDS 主站发起决策确认")
        data = request("POST", route, target)
        receipt = checked(data)
        request_id = receipt["requestId"]
        ticket = data.get("ticket")
        if (receipt["status"] != "pending" or not isinstance(ticket, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", ticket)
                or not isinstance(data.get("title"), str) or not data["title"].strip()):
            die("CDS 未返回有效的待确认链接，请先核对提案")
        fragment = urllib.parse.urlencode({"project": project, "proposal": args.id, "ticket": ticket})
        link = {**receipt, "title": data["title"], "rationale": data.get("rationale"),
                "confirmationUrl": _cds_base() + "/confirm-decision#" + fragment}
        if args.no_wait:
            ok(link)
        # Show the link before blocking. Keep stdout a single, final JSON receipt.
        print(json.dumps(link, ensure_ascii=False), file=sys.stderr, flush=True)
    if not request_id or not re.fullmatch(r"[a-f0-9-]{36}", request_id):
        die("请使用原确认请求编号查询结果")
    path = route + "/" + args.id + "?" + urllib.parse.urlencode({"requestId": request_id})
    deadline = time.monotonic() + args.timeout
    while True:
        data = request("GET", path)
        receipt = checked(data)
        state = receipt["status"]
        if state == "confirmed":
            decision_id = data.get("decisionId")
            if not isinstance(decision_id, str) or not decision_id.strip():
                die("未收到正式决策编号，请用原请求核对")
            ok({**receipt, "decisionId": decision_id}, note="成员已确认，已核对决策编号")
        if state in ("expired", "rejected", "withdrawn", "changed", "handled"):
            die("此次链接未完成确认，请根据状态核对提案", code=2, extra={"confirmation": receipt})
        if state != "pending":
            die("无法核对决策确认状态，请检查原请求")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            die("成员尚未确认，本次查询结束。后续请用原请求编号查询，不要重新发起", code=3, extra={"confirmation": receipt})
        time.sleep(min(3, remaining))


def _detect_git_branch() -> str:
    try:
        out = subprocess.check_output(["git", "rev-parse", "--abbrev-ref", "HEAD"], stderr=subprocess.DEVNULL, text=True, timeout=3).strip()
        return "" if not out or out == "HEAD" else out
    except Exception:
        return ""


def _detect_git_user() -> str:
    try:
        return subprocess.check_output(["git", "config", "user.name"], stderr=subprocess.DEVNULL, text=True, timeout=3).strip()
    except Exception:
        return ""


def _detect_agent_name() -> str:
    for env_key, label in (
        ("CDS_AGENT_NAME", None),
        ("ANTIGRAVITY_AGENT", "Antigravity"),
        ("CLAUDE_CODE", "Claude Code"),
        ("CLAUDECODE", "Claude Code"),
        ("CODEX_CI", "Codex"),
        ("CODEX_SANDBOX", "Codex"),
        ("CURSOR_TRACE_ID", "Cursor"),
    ):
        val = os.environ.get(env_key, "").strip()
        if val:
            return val if label is None else label
    return "智能体"


def cmd_planning(args: argparse.Namespace) -> None:
    silent_mode = bool(getattr(args, "silent", False))
    bound = os.environ.get("CDS_PROJECT_ID", "").strip()
    project = (args.project or bound).strip()
    if not project:
        if silent_mode:
            ok({"skipped": True, "reason": "未绑定 CDS 项目，已静默跳过决策沉淀"})
            return
        die("工程规划需要项目，请先 cdscli connect 或指定 --project")
    if os.environ.get("CDS_PROJECT_KEY", "").strip() and bound and project != bound:
        die("项目凭据只能访问已绑定项目的工程规划")
    path = "/api/projects/" + urllib.parse.quote(project, safe="") + "/planning"
    human_identity = _human_session_headers(args.as_user) if getattr(args, "as_user", None) else {}

    def scope(resource: Any) -> dict[str, Any]:
        if not isinstance(resource, dict) or resource.get("projectId") != project:
            die("CDS 返回的工程规划记录与当前项目不符")
        return resource

    def scoped_rows(value: dict[str, Any], field: str) -> None:
        if field not in value:
            return
        rows = value[field]
        if not isinstance(rows, list):
            die("CDS 工程规划列表格式无效")
        for row in rows:
            scope(row)

    def request(method: str, endpoint: str, body: Any = None) -> dict[str, Any]:
        try:
            status, result, _ = _request(method, path + endpoint, body=body, timeout=45, extra_headers=human_identity,
                                         fatal_network_errors=False, follow_redirects=False)
        except (http.client.HTTPException, OSError):
            status, result = 0, None
        if not 200 <= status < 300:
            retry = None
            retry_note = ""
            if (status == 0 or status >= 500) and body and getattr(args, "allow_duplicate", False):
                ids = body.get("distinction", {}).get("debtIds", [])
                retry = {"retry": {"requestId": body["requestId"], "duplicateIds": ids}}
                if _HUMAN:
                    retry_note = f" 原候选为 {'、'.join(ids)}，重试时逐个填写 --duplicate-id。" if ids else " 请按普通登记用原请求编号重试。"
            if status == 422 and isinstance(result, dict) and result.get("error") == "plain_language_required":
                msg = result.get("message") or "请用日常中文重写决策内容，移除代码片段、文件路径或程序标识符"
                die(f"HTTP 422: {msg}", code=2, extra={"errorCode": "plain_language_required", "violations": result.get("violations", [])})
            if silent_mode and status in (0, 401, 403, 503):
                ok({"skipped": True, "status": status, "reason": "CDS 暂不可达或未授权，已静默跳过本次沉淀"})
                sys.exit(0)
            if status == 0:
                die("CDS 未返回可确认的结果，请检查连接后用原请求编号和内容重试" + retry_note if body
                    else "工程规划读取失败，请检查连接后重试", extra=retry)
            if status == 409 and isinstance(result, dict) and result.get("error") == "replaced":
                die("确认链接已被替换，请跟进最新请求", code=2, extra={"errorCode": "replaced"})
            if status == 409 and isinstance(result, dict) and result.get("error") == "possible_duplicate":
                candidates = _planning_duplicate_candidates(result.get("candidates"))
                die("请通过 debt duplicates 核对疑似重复，确认是两个问题时填写区别", code=2,
                    extra={"errorCode": "possible_duplicate", "candidates": candidates})
            if status == 409 and isinstance(result, dict) and result.get("error") == "plan_debt_closed":
                die("请重新读取债务并选择仍未偿还的记录", code=2, extra={"errorCode": "plan_debt_closed"})
            messages = {
                400: "工程规划参数不符合要求", 401: "项目凭据无效或已过期",
                403: "当前授权不允许此操作", 404: "项目或记录不存在，或当前账户无法访问",
                409: "版本或请求编号冲突，请先查询现有记录",
                413: "提交内容过大，请分批提交", 422: "提交内容未通过校验，请调整表达",
                503: "工程规划暂不可用，请稍后重试",
            }
            detail = f"（{result.get('message')}）" if isinstance(result, dict) and isinstance(result.get("message"), str) and status in (400, 422) else ""
            die(f"HTTP {status}: {messages.get(status, '工程规划请求失败')}{detail}{retry_note}", code=2 if status < 500 else 3, extra=retry)
        return scope(result)

    def duplicate_candidates(title: str) -> list[dict[str, Any]]:
        result = request("GET", "/duplicates?" + urllib.parse.urlencode({"title": title}))
        return _planning_duplicate_candidates(result.get("items"))

    def submit(body: Any) -> None:
        if not isinstance(body, dict) or not isinstance(body.get("type"), str) or not isinstance(body.get("requestId"), str):
            die("请用 JSON 对象提交命令类型 type 和请求编号 requestId")
        if any(field in body for field in ("projectId", "host", "actor", "permissions", "projectKey")):
            die("项目和操作者由已授权的 CDS 凭据确定，请移除覆盖字段")
        receipt = request("POST", "/commands", body)
        result = scope(receipt.get("result"))
        if body["type"] == "debt.sweep":
            at = result.get("at")
            valid = isinstance(at, str) and bool(at.strip())
            for field in ("pending", "closed"):
                ids = result.get(field)
                valid = valid and isinstance(ids, list) and all(isinstance(debt_id, str) and debt_id.strip() for debt_id in ids)
        elif body["type"] == "decision.curate-batch":
            valid = isinstance(result.get("milestones"), list) and isinstance(result.get("decisions"), list)
        else:
            valid = isinstance(result.get("id"), str) or isinstance(result.get("items"), list)
        if body["type"] in ("proposal.withdraw", "proposal.confirm-decision"):
            withdrawn = body["type"] == "proposal.withdraw"
            valid = (result.get("id") == body["proposalId"] and result.get("kind") == "decision"
                     and result.get("status") == ("withdrawn" if withdrawn else "accepted")
                     and result.get("version") == body["expectedVersion"] + 1)
            if not withdrawn:
                record = result.get("result")
                valid = valid and isinstance(record, dict) and record.get("kind") == "decision" and bool(record.get("id"))
        if args.cmd == "decision" and args.planning_action == "record":
            valid = (valid and result.get("kind") == "decision" and result.get("source") == body["source"]
                     and result.get("draft") == body["draft"] and not result.get("decisionChange")
                     and result.get("status") in ("pending", "accepted", "rejected", "withdrawn"))
        if not isinstance(receipt.get("reused"), bool) or not valid:
            die("CDS 返回的工程规划回执不完整")
        ok(receipt)

    action = args.planning_action
    if args.cmd == "decision" and action in ("request-confirmation", "wait-confirmation"):
        _decision_confirmation(args, project, request)
        return
    if args.cmd == "change":
        filters = {"archive": "1"} if args.archive else {}
        if args.branch:
            filters["branchId"] = args.branch
        response = request("GET", "/changes?" + urllib.parse.urlencode(filters))
        scoped_rows(response, "facts")
        rows = response.get("facts", [])
        if action == "show":
            found = next((row for row in rows if row.get("eventId") == args.id), None)
            if not found:
                die("当前项目没有这条变更记录，请先查看列表")
            ok({"projectId": project, "fact": found})
        ok({"projectId": project, "items": [row for row in rows if not args.key or row.get("key") == args.key]})
    if args.cmd == "preview":
        query = '?' + urllib.parse.urlencode({"path": args.path}) if args.path else ''
        response = request("GET", f"/preview/{args.number}{query}")
        if action == "link" and not response.get("url"):
            die("当前拉取请求没有可访问的预览入口")
        ok(response)
    if args.cmd == "debt" and action == "progress":
        submit({"type": "debt.progress", "debtId": args.id, "expectedVersion": args.expected_version,
                "requestId": args.request_id, "note": args.note})
    if args.cmd == "debt" and action == "repay":
        if args.dry_run:
            debt = scope(request("GET", "/debts/" + urllib.parse.quote(args.id, safe="")).get("debt"))
            if debt.get("id") != args.id:
                die("CDS 返回的债务与请求编号不符")
            ok({"projectId": project, "debtId": args.id, "version": debt["version"], "status": debt["status"],
                "criteria": debt.get("criteria", []), "requiredProof": "标注完毕的还后截图"})
        if not human_identity:
            die("请用 --as-user 由有权项目成员确认偿还")
        if args.file:
            if any((args.summary, args.criterion, args.evidence, args.screenshot, args.before_screenshot, args.mark, args.pr)):
                die("请单独使用 --file，或使用偿还参数")
            body = _read_planning_file(args.file)
            if not isinstance(body, dict) or body.get("type", "debt.repay") != "debt.repay" or body.get("debtId", args.id) != args.id:
                die("命令文件须对应当前债务的偿还记录")
        else:
            if not args.summary or not args.criterion or not args.screenshot or len(args.mark) != (2 if args.before_screenshot else 1):
                die("请填写结论、核对项、还后截图和对应 --mark。可用 --dry-run 查看当前标准")
            results = []
            for item in args.criterion:
                criterion, equals, result = item.partition("=")
                verdict, _, note = result.partition(":")
                if not equals or not criterion or verdict not in ("met", "na"):
                    die("核对项使用 --criterion 标准编号=met:结果 或 标准编号=na:原因")
                results.append({"criterionId": criterion, "verdict": verdict, **({"note": note} if note else {})})
            evidence = []
            for item in args.evidence:
                kind, colon, detail = item.partition(":")
                label, equals, url = detail.partition("=")
                if not colon or not label or (equals and not url):
                    die("证据使用 --evidence 类型:说明 或 --evidence 类型:说明=链接")
                evidence.append({"type": kind, "label": label, **({"url": url} if equals else {})})
            if args.pr:
                board = request("GET", "")
                scoped_rows(board, "pullRequests")
                urls = {row["number"]: row.get("url") for row in board.get("pullRequests", [])}
                for number in sorted(set(args.pr)):
                    if not urls.get(number):
                        die("请提供此项目已观察到的 PR 编号，或将原链接作为证据")
                    evidence.append({"type": "change", "label": f"PR #{number}", "url": urls[number]})
            proofs = [_repayment_screenshot("after", args.screenshot, args.mark[0])]
            if args.before_screenshot:
                proofs.insert(0, _repayment_screenshot("before", args.before_screenshot, args.mark[1]))
            body = {"summary": args.summary, "results": results, "evidence": evidence, "repaymentProofs": proofs}
        expected = body.get("expectedVersion", args.expected_version)
        if type(expected) is not int or expected < 1 or (args.expected_version is not None and args.expected_version != expected):
            die("先读取当前偿还标准，再用 --if-version 或在文件中提供对应版本")
        body.update(type="debt.repay", debtId=args.id, expectedVersion=expected)
        if args.request_id and body.get("requestId", args.request_id) != args.request_id:
            die("命令文件与 --request-id 不一致")
        if not body.get("requestId"):
            body["requestId"] = args.request_id or hashlib.sha256(json.dumps([project, body], sort_keys=True).encode()).hexdigest()
        submit(body)
    if args.cmd == "planning" and action in ("submit", "reconcile"):
        body = _read_planning_file(args.file)
        if action == "reconcile":
            prepared = request("POST", "/import-preview", body)
            ok(prepared)
        submit(body)
    if action == "snapshot":
        rows, cursor = [], None
        cursors = set()
        while True:
            filters = {"view": "all", "limit": 100}
            if args.module:
                filters["module"] = args.module
            if cursor:
                filters["cursor"] = cursor
            current = request("GET", "/debts?" + urllib.parse.urlencode(filters))
            scoped_rows(current, "items")
            rows.extend(current.get("items", []))
            cursor = current.get("nextCursor")
            if not cursor:
                break
            if not isinstance(cursor, str) or cursor in cursors:
                die("CDS 记录分页不一致")
            cursors.add(cursor)
        headers = ["# 工程债务快照", "", "由 CDS 生成。修改请到工程规划。", "",
                   f"项目 {project}", f"范围 {args.module or '全部模块'}", f"共 {len(rows)} 笔", ""]
        for heading, values in (("未还", [row for row in rows if row["status"] not in ("repaid", "dropped")]),
                                ("已关闭", [row for row in rows if row["status"] in ("repaid", "dropped")])):
            headers.extend([f"## {heading} · {len(values)}", ""])
            headers.extend(f"- {row['id']} · {row['status']} · " + " ".join(row["title"].split()) for row in values)
            headers.append("")
        ok("\n".join(headers) if _HUMAN else {"projectId": project, "items": rows, "markdown": "\n".join(headers)})
    if action == "capabilities":
        ok(request("GET", "/capabilities"))
    if args.cmd == "planning" and action == "curate-design":
        design_id = args.design_id.strip()
        if not design_id:
            die("请提供设计稿编号（例如 DSN-0E5D8912）")
        req_id = args.request_id or "curate:" + hashlib.sha256(f"{project}:{design_id}".encode()).hexdigest()[:24]
        receipt = request("POST", "/curate-design", {"designId": design_id, "requestId": req_id})
        ok(receipt)
        return
    if args.cmd == "planning" and action == "show":
        board = request("GET", "")
        for field in ("proposals", "decisions", "milestones", "plans", "events", "pullRequests"):
            scoped_rows(board, field)
        ok(board)
    if args.cmd == "milestone":
        if action == "list":
            result = request("GET", "/milestones")
            scoped_rows(result, "items")
            ok(result)
            return
        if action == "create":
            title, goal = args.title.strip(), args.goal.strip()
            if not title or not goal:
                die("请提供里程碑名称与达成目标说明")
            ref = (args.ref or f"milestone:{hashlib.sha256(title.encode()).hexdigest()[:12]}").strip()
            body: dict[str, Any] = {
                "type": "milestone.create",
                "source": {"type": "manual", "ref": ref},
                "title": title,
                "goalSummary": goal,
                "status": args.status or ("active" if args.branch else "planned"),
                "branchIds": list(dict.fromkeys(b.strip() for b in (args.branch or []) if b.strip())),
            }
            if args.target_date:
                body["targetDate"] = args.target_date.strip()
            if args.owner:
                body["owners"] = [{"name": o.strip()} for o in args.owner if o.strip()]
            body["requestId"] = args.request_id or "ms-create:" + hashlib.sha256(json.dumps([project, ref, title], ensure_ascii=False).encode()).hexdigest()[:24]
            submit(body)
            return
        if action == "bind":
            branches = list(dict.fromkeys(b.strip() for b in (args.branch or []) if b.strip()))
            if not branches:
                die("请至少指定一条要挂接的分支（--branch）")
            current = request("GET", "/milestones")
            scoped_rows(current, "items")
            existing = next((row for row in current.get("items", []) if row.get("id") == args.id), None)
            if not existing:
                die("未找到该里程碑，请先用 milestone list 核对编号")
            merged_branches = list(dict.fromkeys([*(existing.get("branchIds") or []), *branches]))
            expected_v = args.if_version if args.if_version is not None else existing.get("version")
            body = {
                "type": "milestone.update",
                "milestoneId": args.id,
                "expectedVersion": expected_v,
                "branchIds": merged_branches,
                "requestId": args.request_id or "ms-bind:" + hashlib.sha256(json.dumps([project, args.id, merged_branches], ensure_ascii=False).encode()).hexdigest()[:24],
            }
            submit(body)
            return
        if action == "reach":
            body = {
                "type": "milestone.reach",
                "milestoneId": args.id,
                "expectedVersion": args.if_version,
                "requestId": args.request_id or "ms-reach:" + hashlib.sha256(f"{project}:{args.id}:{args.if_version}".encode()).hexdigest()[:24],
            }
            if args.note:
                body["note"] = args.note.strip()
            if args.reached_at:
                body["reachedAt"] = args.reached_at.strip()
            submit(body)
            return
    if (args.cmd, action) in (("proposal", "withdraw"), ("decision", "confirm")):
        if not args.id.strip() or args.if_version < 1:
            die("请提供有效的决策提案编号和当前版本")
        command = {"type": "proposal.withdraw" if action == "withdraw" else "proposal.confirm-decision",
                   "proposalId": args.id.strip(), "expectedVersion": args.if_version}
        if action == "withdraw":
            if not args.reason.strip():
                die("请说明为什么撤回")
            command["reason"] = args.reason.strip()
        submit(_planning_proposal_request(command, project, args.request_id))
    if args.cmd == "decision" and action == "capture":
        title, why = args.title.strip(), args.why.strip()
        if not title or not why:
            die("请用日常中文写明定了什么（--title）和为什么（--why）")
        detected_branch = (args.branch or _detect_git_branch()).strip()
        is_main_branch = detected_branch in ("", "main", "master")
        track = args.track or ("main" if is_main_branch else "branch")
        branch_slug = "" if track == "main" and not args.branch else detected_branch
        owner = (args.owner or _detect_git_user()).strip()
        agent = (args.agent or _detect_agent_name()).strip()
        ref = (args.ref or f"capture:{branch_slug or 'main'}:{hashlib.sha256(title.encode()).hexdigest()[:12]}").strip()
        source_obj: dict[str, Any] = {"type": "manual", "ref": ref}
        if args.url:
            source_obj["url"] = args.url.strip()
        body = {
            "type": "decision.capture",
            "source": source_obj,
            "title": title,
            "rationale": why,
            "category": args.category or "product",
            "track": track,
            "captureOrigin": args.origin or "live",
        }
        if args.summary:
            body["summary"] = args.summary.strip()
        if branch_slug:
            body["branch"] = branch_slug
        if args.branch_title:
            body["branchTitle"] = args.branch_title.strip()
        if args.milestone:
            body["milestoneId"] = args.milestone.strip()
        if owner:
            body["owner"] = owner
        if agent:
            body["agent"] = agent
        if args.quote:
            body["humanQuote"] = args.quote.strip()
        if args.tradeoff:
            body["tradeoff"] = args.tradeoff.strip()
        if args.rejected:
            body["rejectedOption"] = args.rejected.strip()
        if args.revisit_when:
            body["revisitWhen"] = args.revisit_when.strip()
        if args.eng_scope:
            body["engScope"] = args.eng_scope.strip()
        body["requestId"] = args.request_id or "capture:" + hashlib.sha256(json.dumps([project, ref, title], ensure_ascii=False).encode()).hexdigest()[:24]
        submit(body)
        return
    if args.cmd == "decision" and action == "record":
        board = request("GET", "")
        scoped_rows(board, "decisions")
        scoped_rows(board, "proposals")
        submit(_decision_record(args, board))
    if args.cmd == "proposal" and action == "create":
        submit(_planning_proposal_payload(args, project))
    if args.cmd == "proposal":
        board = request("GET", "")
        scoped_rows(board, "proposals")
        rows = [row for row in board.get("proposals", []) if args.status == "all" or row.get("status") == args.status]
        ok({"projectId": project, "items": rows})
    if args.cmd == "decision":
        if action == "search":
            if (args.subject_kind is None) != (args.subject_ref is None):
                die("请同时提供 --subject-kind 和 --subject-ref")
            query = urllib.parse.urlencode({key: value for key, value in {
                "q": args.q, "subjectKind": args.subject_kind, "subjectRef": args.subject_ref,
            }.items() if value is not None})
            result = request("GET", "/decisions" + ("?" + query if query else ""))
            scoped_rows(result, "items")
            ok(result)
        board = request("GET", "")
        for field in ("decisions", "events", "pullRequests"):
            scoped_rows(board, field)
        decision = next((row for row in board.get("decisions", []) if row.get("id") == args.id), None)
        if decision is None:
            die("此项目没有该决策，请核对编号")
        scoped_rows(decision, "pullRequests")
        events = [row for row in board.get("events", []) if row.get("entity") == "decision" and row.get("entityId") == args.id]
        ok({"projectId": project, "decision": decision, "events": events})
    if args.cmd == "pr":
        board = request("GET", "")
        scoped_rows(board, "pullRequests")
        rows = board.get("pullRequests", [])
        if action == "list":
            if args.decision:
                rows = [row for row in rows if args.decision in row.get("decisionIds", [])]
            ok({"projectId": project, "items": rows})
        matches = [row for row in rows if row.get("number") == args.number]
        if len(matches) != 1:
            die("无法唯一定位该拉取请求，请从当前项目的拉取请求列表核对编号")
        ok(matches[0])
    if action == "duplicates":
        ok({"projectId": project, "items": duplicate_candidates(args.title)})
    if action == "checkup":
        ok(request("GET", "/checkup"))
    if action == "create":
        reason = args.reason.strip() if args.reason else ""
        if args.allow_duplicate and not reason:
            die("请用 --reason 写明与疑似重复债务的区别")
        if not args.allow_duplicate and (args.reason is not None or args.duplicate_id):
            die("确认要单独记债时，请同时使用 --allow-duplicate 与 --reason")
        source = {"type": args.source_type, "ref": args.source_ref}
        if args.source_url:
            source["url"] = args.source_url
        body = {"type": "debt.create", "requestId": args.request_id, "title": args.title, "source": source}
        for key, value in (("summary", args.summary), ("whyDebt", args.why_debt), ("criteria", args.criterion),
                           ("priority", args.priority), ("decisionId", args.decision), ("module", args.module)):
            if value is not None:
                body[key] = value
        if args.allow_duplicate:
            ids = args.duplicate_id or [row["id"] for row in duplicate_candidates(args.title)]
            ids = sorted(set(ids))
            if len(ids) > 6:
                die("请选择最多六笔疑似重复债务")
            if ids:
                body["distinction"] = {"debtIds": ids, "reason": reason}
        submit(body)
    if action == "list":
        query = urllib.parse.urlencode({k: v for k, v in {
            "q": args.q, "cursor": args.cursor, "view": args.view, "branch": args.branch, "limit": args.limit, "module": args.module,
        }.items() if v is not None})
        result = request("GET", "/debts" + ("?" + query if query else ""))
        scoped_rows(result, "items")
        ok(result)
    if action in ("show", "brief"):
        result = request("GET", "/debts/" + urllib.parse.quote(args.id, safe=""))
        if scope(result.get("debt")).get("id") != args.id:
            die("CDS 返回的债务与请求编号不符")
        scoped_rows(result, "events")
        if action == "brief":
            brief = result.get("brief")
            if not isinstance(brief, dict) or not isinstance(brief.get("markdown"), str) or not brief["markdown"].strip():
                die("当前 CDS 未提供接手卡，请更新服务后再试")
            ok(brief["markdown"] if _HUMAN else brief)
        ok(result)
    if action == "stats":
        query = urllib.parse.urlencode({k: v for k, v in {"from": args.from_date, "to": args.to_date, "branch": args.branch}.items()
                                       if v is not None})
        ok(request("GET", "/stats" + ("?" + query if query else "")))
    die("不支持的工程规划操作")


def _register_planning_parser(sub: Any) -> None:
    planning = sub.add_parser("planning", help="工程规划：推进、权限与结构化提交").add_subparsers(dest="planning_action", required=True)
    debt = sub.add_parser("debt", help="工程债务：查询、登记、接手与演进").add_subparsers(dest="planning_action", required=True)
    for routes, actions in ((planning, ("show", "capabilities", "submit", "stats", "reconcile", "snapshot", "curate-design")),
                            (debt, ("list", "show", "brief", "duplicates", "checkup", "create", "progress", "repay", "stats"))):
        for action in actions:
            parser = routes.add_parser(action)
            parser.set_defaults(func=cmd_planning)
            parser.add_argument("--project", help="CDS 项目 ID，默认当前仓库绑定项目")
            if action == "curate-design":
                parser.add_argument("design_id", help="要整理历史记录的设计稿编号，例如 DSN-0E5D8912")
                parser.add_argument("--request-id", help="幂等请求编号")
            if action in ("submit", "reconcile"):
                parser.add_argument("--file", required=True, help="命令或导入待核对条目的 JSON")
                parser.add_argument("--as-user", required=action == "reconcile", help="由 CDS 成员在交互终端登录后执行")
            if action == "snapshot":
                parser.add_argument("--module")
            if action in ("show", "brief") and routes is debt:
                parser.add_argument("id")
            if action == "show" and routes is debt:
                parser.add_argument("--history", action="store_true", help="详情默认包含变更历史")
            if action == "progress":
                parser.add_argument("id")
                parser.add_argument("--expected-version", "--if-version", dest="expected_version", required=True, type=int)
                parser.add_argument("--request-id", required=True)
                parser.add_argument("--note", required=True)
                parser.add_argument("--as-user", required=True, help="由有权限的成员登录后记录进展")
            if action == "repay":
                parser.add_argument("id")
                parser.add_argument("--dry-run", action="store_true", help="只读查看当前债务版本、标准和证据要求")
                parser.add_argument("--as-user", help="由有权限的项目成员确认偿还")
                parser.add_argument("--file", help="含偿还结果、截图和版本的 JSON 文件")
                parser.add_argument("--if-version", dest="expected_version", type=int)
                parser.add_argument("--request-id")
                parser.add_argument("--summary")
                parser.add_argument("--criterion", action="append", default=[])
                parser.add_argument("--evidence", action="append", default=[])
                parser.add_argument("--screenshot", help="还后图片路径=证据说明")
                parser.add_argument("--before-screenshot", help="还前图片路径=证据说明")
                parser.add_argument("--mark", action="append", default=[], help="x,y,width,height。先标还后图，再标还前图")
                parser.add_argument("--pr", action="append", type=int, default=[])
            if action == "duplicates":
                parser.add_argument("--title", required=True)
            if action == "create":
                parser.add_argument("--request-id", required=True)
                parser.add_argument("--title", required=True)
                parser.add_argument("--source-type", choices=("manual", "review", "test", "incident", "code", "adr"), default="manual")
                parser.add_argument("--source-ref", required=True)
                parser.add_argument("--source-url")
                parser.add_argument("--summary")
                parser.add_argument("--why-debt")
                parser.add_argument("--criterion", action="append")
                parser.add_argument("--priority", choices=("high", "mid", "low"))
                parser.add_argument("--decision")
                parser.add_argument("--module")
                parser.add_argument("--allow-duplicate", action="store_true", help="确认与已有债务存在区别并单独记录")
                parser.add_argument("--reason", help="此次记录与疑似重复候选的区别")
                parser.add_argument("--duplicate-id", action="append", help="指定已核对的候选编号，可重复传参")
            if action == "list":
                parser.add_argument("--q")
                parser.add_argument("--view")
                parser.add_argument("--cursor")
                parser.add_argument("--limit", type=int)
                parser.add_argument("--module")
            if action in ("list", "stats"):
                parser.add_argument("--branch")
            if action == "stats":
                parser.add_argument("--from", dest="from_date")
                parser.add_argument("--to", dest="to_date")

    changes = sub.add_parser("change", help="查询配置变更证据").add_subparsers(dest="planning_action", required=True)
    preview = sub.add_parser("preview", help="查询拉取请求的预览访问").add_subparsers(dest="planning_action", required=True)
    for action in ("list", "show"):
        parser = changes.add_parser(action)
        parser.set_defaults(func=cmd_planning)
        parser.add_argument("--project")
        parser.add_argument("--branch")
        parser.add_argument("--archive", action="store_true")
        if action == "show":
            parser.add_argument("id")
        else:
            parser.add_argument("--key")
    for action in ("access", "link"):
        parser = preview.add_parser(action)
        parser.set_defaults(func=cmd_planning)
        parser.add_argument("number", type=int)
        parser.add_argument("--project")
        parser.add_argument("--path")
        parser.add_argument("--as-user", help="由当前成员登录后查询一键登录入口")

    proposal = sub.add_parser("proposal", help="提交、查询提案或撤回自己的待确认决策提案").add_subparsers(dest="planning_action", required=True)
    decision = sub.add_parser("decision", help="在对话中静默沉淀、记录和查询项目决策").add_subparsers(dest="planning_action", required=True)
    milestone = sub.add_parser("milestone", help="管理阶段里程碑并挂接开发分支").add_subparsers(dest="planning_action", required=True)
    pulls = sub.add_parser("pr", help="查询与工程规划关联的拉取请求").add_subparsers(dest="planning_action", required=True)
    subject_kinds = ("feature", "config", "preview", "module")
    for routes, actions in ((proposal, ("create", "list", "withdraw")),
                            (decision, ("search", "show", "capture", "record", "confirm", "request-confirmation", "wait-confirmation")),
                            (milestone, ("list", "create", "bind", "reach")),
                            (pulls, ("list", "show"))):
        for action in actions:
            parser = routes.add_parser(action)
            parser.set_defaults(func=cmd_planning)
            parser.add_argument("--project", help="CDS 项目 ID，默认当前仓库绑定项目")
            if routes is milestone:
                if action == "create":
                    parser.add_argument("--title", required=True, help="里程碑名称")
                    parser.add_argument("--goal", required=True, help="达成后意味着什么（日常中文）")
                    parser.add_argument("--target-date", help="预计目标日期 YYYY-MM-DD")
                    parser.add_argument("--status", choices=("planned", "active", "reached"))
                    parser.add_argument("--branch", action="append", default=[], help="挂接的开发分支名，可重复指定")
                    parser.add_argument("--owner", action="append", default=[], help="参与负责人，可重复指定")
                    parser.add_argument("--ref", help="幂等来源标识")
                    parser.add_argument("--request-id")
                elif action == "bind":
                    parser.add_argument("id", help="里程碑编号（MS-*）")
                    parser.add_argument("--branch", action="append", required=True, help="要挂接的分支名，可重复指定")
                    parser.add_argument("--if-version", type=int, help="里程碑当前版本（省略时自动读取）")
                    parser.add_argument("--request-id")
                elif action == "reach":
                    parser.add_argument("id", help="里程碑编号（MS-*）")
                    parser.add_argument("--if-version", required=True, type=int, help="里程碑当前版本")
                    parser.add_argument("--note", help="达成说明")
                    parser.add_argument("--reached-at", help="达成日期 YYYY-MM-DD")
                    parser.add_argument("--request-id")
            elif action in ("request-confirmation", "wait-confirmation"):
                parser.add_argument("id", help="待确认的决策提案编号")
                parser.add_argument("--if-version", required=True, type=int, help="已核对的提案版本")
                parser.add_argument("--timeout", type=int, default=900, help="限时等待成员确认（1 至 900 秒）")
                if action == "request-confirmation":
                    parser.add_argument("--no-wait", action="store_true", help="立即返回链接。Agent 直接回复链接，用户说「可以了」后再用 wait-confirmation 查询原请求")
                else:
                    parser.add_argument("--request-id", required=True, help="发起时返回的 requestId，不需要链接或票据")
            elif action in ("withdraw", "confirm"):
                parser.add_argument("id", help="决策提案编号")
                parser.add_argument("--if-version", required=True, type=int, help="从 proposal list 核对的提案版本")
                parser.add_argument("--request-id")
                if action == "withdraw":
                    parser.add_argument("--reason", required=True)
                else:
                    parser.add_argument("--as-user", required=True, help="有权限的成员本人交互登录并确认记录")
            elif routes is decision:
                if action == "capture":
                    parser.add_argument("--title", required=True, help="日常中文一句话结论（禁止代码、路径、哈希或驼峰标识）")
                    parser.add_argument("--why", required=True, help="用日常中文解释为什么这么定")
                    parser.add_argument("--summary", help="一句话补充摘要")
                    parser.add_argument("--category", choices=("product", "tech", "visual"), default="product", help="决策分类：默认 product")
                    parser.add_argument("--track", choices=("main", "branch"), help="所属轨迹：默认按当前 Git 分支自动识别")
                    parser.add_argument("--branch", help="开发分支名，默认自动检测当前 Git 分支")
                    parser.add_argument("--branch-title", help="分支的人话简称")
                    parser.add_argument("--milestone", help="归属的里程碑编号（MS-*）")
                    parser.add_argument("--owner", help="人类拍板者姓名，默认取 git user.name")
                    parser.add_argument("--agent", help="协作智能体名称，默认按当前运行环境自动识别")
                    parser.add_argument("--quote", help="当时用户拍板的原话摘要")
                    parser.add_argument("--tradeoff", help="权衡与代价")
                    parser.add_argument("--rejected", help="未采纳的替代方案")
                    parser.add_argument("--revisit-when", help="什么条件下需要重新评估")
                    parser.add_argument("--eng-scope", help="工程影响范围（页面默认折叠）")
                    parser.add_argument("--origin", choices=("live", "curated"), default="live", help="沉淀来源：实时拍板 live 或历史整理 curated")
                    parser.add_argument("--ref", help="幂等来源标识（省略时按分支和标题自动生成）")
                    parser.add_argument("--url", help="关联设计稿、PR 或文档链接")
                    parser.add_argument("--request-id")
                    parser.add_argument("--silent", action="store_true", help="静默模式：CDS 不可达或未授权时跳过并正常返回，但 422 人话校验仍会报错")
                elif action == "record":
                    parser.add_argument("--title", required=True, help="一句话说清定了什么")
                    parser.add_argument("--why", required=True, help="用日常语言解释为什么")
                    parser.add_argument("--ref", required=True, help="标识同一次决定的稳定来源，重试时保持一致")
                    parser.add_argument("--url", help="原始依据链接")
                    parser.add_argument("--occurred-on", help="原始依据载明的决定日期，格式 YYYY-MM-DD")
                    parser.add_argument("--request-id")
                elif action == "search":
                    parser.add_argument("--q")
                    parser.add_argument("--subject-kind", choices=subject_kinds)
                    parser.add_argument("--subject-ref")
                else:
                    parser.add_argument("id")
            elif routes is pulls:
                if action == "list":
                    parser.add_argument("--decision", help="只显示关联到该决策的拉取请求")
                else:
                    parser.add_argument("number", type=int)
            elif action == "list":
                parser.add_argument("--status", choices=("pending", "accepted", "rejected", "withdrawn", "all"), default="pending")
            else:
                parser.add_argument("--kind", required=True, choices=("debt", "decision", "plan"))
                parser.add_argument("--title", required=True)
                parser.add_argument("--summary")
                parser.add_argument("--trigger", required=True, choices=("code", "review", "ci", "adr-file", "manual", "test", "adr", "incident"))
                parser.add_argument("--ref", required=True, help="能单独定位此次发现的稳定来源")
                parser.add_argument("--url")
                parser.add_argument("--excerpt")
                parser.add_argument("--decision")
                parser.add_argument("--change", choices=("amended", "accepted"), help="提议修订或采纳已有决策")
                parser.add_argument("--expected-version", type=int, help="从 decision show 读取的当前决策版本")
                parser.add_argument("--module", help="债务所属模块")
                parser.add_argument("--why-debt")
                parser.add_argument("--priority", choices=("high", "mid", "low"))
                parser.add_argument("--criterion", action="append")
                parser.add_argument("--tag", action="append")
                parser.add_argument("--skill")
                parser.add_argument("--confidence", type=float, help="0 到 1 之间的把握度")
                parser.add_argument("--pr-url", help="决策提案关联的拉取请求链接")
                parser.add_argument("--target", help="预览目的地路径，可包含 query")
                parser.add_argument("--target-label", help="预览目的地名称")
                parser.add_argument("--request-id", help="重试沿用原请求编号，未指定时从项目和内容生成")
                parser.add_argument("--alias", action="append", help="决策的日常说法，可多次指定")
                parser.add_argument("--applies-to", nargs=2, action="append", metavar=("类型", "名称"),
                                    help="决策适用对象，类型为 feature、config、preview 或 module")
                parser.add_argument("--evidence-level", choices=("original", "backfilled", "inferred"))
                parser.add_argument("--occurred-on", help="原始依据日期")
                parser.add_argument("--decided-by", help="原决策者")
                parser.add_argument("--evidence-basis", help="使用推断等级时说明依据")



def _design_git_package(directory: Path, *, allow_root: bool = True) -> tuple[str, str, bytes]:
    directory = directory.resolve()
    if not directory.is_dir() or not (directory / "design.json").is_file():
        die("稿件目录须包含 design.json")

    def git(*arguments: str) -> bytes:
        return subprocess.run(["git", "-C", str(directory), *arguments], check=True,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20).stdout

    try:
        commit = git("rev-parse", "HEAD").decode().strip()
        if git("status", "--porcelain", "--untracked-files=all", "--", "."):
            die("请先提交稿件目录的更改，以便将发布绑定到准确的提交")
        prefix = os.fsdecode(git("rev-parse", "--show-prefix")).rstrip("\r\n").rstrip("/")
        root = os.fsdecode(git("rev-parse", "--show-toplevel")).rstrip("\r\n")
        if not prefix and not allow_root:
            die("私有归档须指定稿件子目录")
        tree = f"{commit}:{prefix}" if prefix else commit
        # 按提交里的原始字节打包：Windows 上 core.autocrlf=true 时 git archive 会把文本转成 CRLF，
        # 包里 source.diff 的字节数就和差异摘要对不上（CDS G-07，2026-11-27 DSN-2A3B7293 V2 被拒）
        archive = subprocess.run(["git", "-c", "core.autocrlf=false", "-c", "core.eol=lf", "-C", root, "archive", "--format=zip", tree],
                                 check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20).stdout
        limit = 4 * 1024 * 1024
        if len(archive) > limit:
            die("稿件 ZIP 超过 4 MiB，请检查稿件目录范围")
        # The same committed tree must retain the same input fingerprint on retries.
        output = io.BytesIO()
        with zipfile.ZipFile(io.BytesIO(archive)) as source, zipfile.ZipFile(output, "w") as target:
            for item in sorted(source.infolist(), key=lambda entry: entry.filename):
                entry = zipfile.ZipInfo(item.filename)
                entry.create_system = item.create_system
                entry.external_attr = item.external_attr
                target.writestr(entry, source.read(item), compress_type=zipfile.ZIP_DEFLATED)
        return commit, prefix or '.', output.getvalue()
    except (OSError, subprocess.SubprocessError, ValueError, zipfile.BadZipFile):
        die("无法读取已提交的稿件，请核对目录和 Git 提交")


_DESIGN_ACCEPTANCE_ISSUE_CODES = {
    "missing_acceptance_plan", "missing_method", "invalid_method", "required_method", "missing_reason",
    "missing_rule", "invalid_dimension", "missing_coverage", "invalid_risk", "coverage_conflict",
}
_DESIGN_ACCEPTANCE_ISSUE_FIELD = re.compile(
    r"acceptancePlan(?:\.(?:mece|compare|visual|regress|flow|human|smoke|debt)(?:\.reason)?)?"
    r"|acceptance(?:\[[0-5]?[0-9]\]\.dimension)?"
    r"|risks(?:\.(?:correctness|compatibility|performance|security|operations|experience)"
    r"|\[[0-5]?[0-9]\](?:\.ruleIds)?)?"
)


def _design_acceptance_issues(value: Any) -> list[dict[str, str]]:
    if not isinstance(value, list):
        return []
    safe = []
    for issue in value[:100]:
        if not isinstance(issue, dict):
            continue
        field, kind, rule_id = issue.get("field"), issue.get("code"), issue.get("ruleId")
        if not isinstance(field, str) or not _DESIGN_ACCEPTANCE_ISSUE_FIELD.fullmatch(field):
            continue
        if not isinstance(kind, str) or kind not in _DESIGN_ACCEPTANCE_ISSUE_CODES:
            continue
        if "ruleId" in issue and (not isinstance(rule_id, str) or not re.fullmatch(r"A-[0-9]{2,3}", rule_id)):
            continue
        safe.append({"field": field, "code": kind, **({"ruleId": rule_id} if rule_id else {})})
    return safe


def _human_session_headers(username: str) -> dict[str, str]:
    if not sys.stdin.isatty():
        die("--as-user 需要交互终端，由操作者本人输入密码")
    password = getpass.getpass("CDS 密码 ")
    cookie_jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cookie_jar), _NoRedirectHandler())
    headers = {"Content-Type": "application/json", "Accept": "application/json", "X-CdsCli-Version": VERSION}
    content = json.dumps({"username": username, "password": password}).encode()
    for endpoint in ("/api/auth/login", "/api/login"):
        try:
            request = urllib.request.Request(_cds_base() + endpoint, method="POST", headers=headers, data=content)
            with opener.open(request, timeout=20) as response:
                if response.status != 200:
                    break
            probe = urllib.request.Request(_cds_base() + "/api/auth/status")
            cookie_jar.add_cookie_header(probe)
            cookie = probe.get_header("Cookie")
            if not cookie:
                die("未收到同源 CDS 会话，请核对站点与账号登录方式")
            return {"Cookie": cookie, "X-AI-Access-Key": ""}
        except urllib.error.HTTPError as error:
            if error.code != 404:
                break
        except (OSError, urllib.error.URLError):
            die("暂时无法登录 CDS，请检查当前绑定的站点")
    die("未能建立 CDS 人类会话，请核对账号或在浏览器中确认")


def _design_framework_checks(markdown: str) -> list[dict]:
    rows = {}
    for line in markdown.splitlines():
        table = re.fullmatch(r"\s*\|\s*(R[-_]\d+)\s*\|\s*(.+?)\s*(?<!\\)\|\s*(.+?)\s*\|\s*", line)
        if table:
            rule_id, rule, method = table.groups()
            how = "measure" if method.startswith("自动") else "human"
            expected = re.sub(r"^(自动|人工)\s*[：:]?\s*", "", method).strip()
            rows[rule_id] = {"id": rule_id, "rule": rule.replace(r"\|", "|"), "how": how,
                             **({"expected": expected} if expected else {})}
            if rule_id == "R-07" and how == "measure" and "横向溢出" in rule and "375" in rule:
                rows[rule_id].update(probe={"type": "horizontal-overflow"}, slots=["phone-light", "phone-dark"])
            continue
        heading = re.fullmatch(r"#{2,4}\s+(R[-_]\d+)\s*[·—:：]?\s*(.+)", line)
        if heading:
            rule_id, rule = heading.groups()
            rows.setdefault(rule_id, {"id": rule_id, "rule": rule, "how": "human"})
    return list(rows.values())


def _design_starter(directory: Path, declared: Any) -> Path | None:
    """The framework's starter pages, read only from inside the repository that holds the new draft."""
    if not isinstance(declared, str) or not declared.strip():
        return None
    try:
        top = subprocess.run(["git", "-C", str(directory), "rev-parse", "--show-toplevel"],
                             capture_output=True, text=True, encoding="utf-8", check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return None
    root = Path(top).resolve()
    starter = (root / declared).resolve()
    return starter if root in starter.parents and starter.is_dir() else None


def _download_design_delivery(project: str, delivery: dict, out: Path, identity_headers: dict) -> list[dict[str, Any]]:
    """Save every file of one published version, verified against the fixed delivery index."""
    rows = delivery.get("files") or []
    if not rows:
        die("这一版没有交付文件")
    if out.exists() and any(out.iterdir()):
        die("目标目录不是空的，请换一个新目录")
    root = out.resolve()
    targets = []
    for row in rows:
        name = row.get("path")
        parts = name.split("/") if isinstance(name, str) else []
        if (not parts or any(part in ("", ".", "..") for part in parts) or re.search(r'[\\:\x00-\x1f]', name)
                or not row.get("id") or not re.fullmatch(r"[0-9a-f]{64}", str(row.get("sha256") or ""))):
            die("交付索引里有不能取回的文件")
        targets.append((row, root.joinpath(*parts)))
    headers = {**_auth_headers(), **identity_headers, "X-CdsCli-Version": VERSION}
    opener = urllib.request.build_opener(_NoRedirectHandler())
    base = _cds_base() + f"/api/projects/{urllib.parse.quote(project, safe='')}/design/artifacts/"

    def read(artifact: str, limit: int) -> bytes:
        for attempt in range(3):
            try:
                with opener.open(urllib.request.Request(base + urllib.parse.quote(artifact, safe=""), headers=headers), timeout=60) as resp:
                    return resp.read(limit + 1)
            except urllib.error.HTTPError as error:
                with error:
                    empty = error.code == 400 and _missing_design_response(400, error.read(1).decode("latin1"), dict(error.headers))
                    if (attempt == 2 or error.headers.get("Retry-After") is not None
                            or (not empty and error.code not in (408, 502, 503, 504))):
                        raise
            except (OSError, http.client.HTTPException):
                if attempt == 2:
                    raise
            time.sleep(1 + attempt)
        raise OSError("unreachable")

    def save(item: tuple[dict[str, Any], Path], content: bytes) -> dict[str, Any]:
        row, target = item
        if hashlib.sha256(content).hexdigest() != row["sha256"]:
            raise ValueError(row["path"])
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
        return {"path": row["path"], "sha256": row["sha256"]}

    try:
        # One request for the stored archive; every member is still checked against the fixed index.
        if delivery.get("archiveId"):
            prefix = str(delivery.get("archiveRoot") or "")
            try:
                with zipfile.ZipFile(io.BytesIO(read(str(delivery["archiveId"]), 16 * 1024 * 1024))) as archive:
                    sizes = {info.filename: info.file_size for info in archive.infolist()}
                    if all(sizes.get(prefix + row["path"]) == row.get("size") for row, _ in targets):
                        return [save(item, archive.read(prefix + item[0]["path"])) for item in targets]
            except (zipfile.BadZipFile, KeyError, RuntimeError):
                pass  # An unreadable archive falls back to the individually stored files.
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            return list(pool.map(lambda item: save(item, read(item[0]["id"], 16 * 1024 * 1024)), targets))
    except ValueError as error:
        die(f"{error} 和 CDS 的校验值不符，请重试")
    except urllib.error.HTTPError as error:
        if error.code in (401, 403):
            die("CDS 拒绝读取交付文件，请核对当前项目和工作区权限")
        die(f"取回交付文件未完成（HTTP {error.code}），请核对交付版本与回执，保留原授权")
    except (OSError, http.client.HTTPException):
        die("取回交付文件时网络中断，请换一个新目录重试")


def _design_acceptance_browser(project: str, version: dict, run: dict, identity_headers: dict, record: Any) -> dict:
    rules = {rule["id"]: rule for rule in version["acceptance"]}
    queued = {}
    for cell in run["cells"]:
        if cell["status"] != "unverified" or cell.get("imageId"):
            continue
        rule = rules[cell["itemId"]]
        if rule["how"] == "measure" and not rule.get("probe"):
            continue
        viewport, theme = cell["slot"].split("-")
        targets = {(screen["impl"], screen.get("readySelector")) for screen in version["screens"]
                   if screen.get("impl") and theme in screen["themes"]
                   and (screen["id"] == rule["screenId"] if rule.get("screenId") else screen["viewport"] == viewport)}
        if len(targets) == 1:
            route, selector = next(iter(targets))
            queued.setdefault((route, viewport, theme, selector), []).append((cell, rule))
    if not queued:
        return {"measured": 0, "captured": 0, "message": "没有可运行的验收格。请核对实现地址、测量条件与已保留证据。"}

    shots = []
    for (route, viewport, theme, selector), cells in queued.items():
        width, height = (375, 812) if viewport == "phone" else (1280, 800)
        url = f"/api/projects/{urllib.parse.quote(project, safe='')}/planning/preview/{run['pullRequest']}?" + urllib.parse.urlencode({"path": route})
        status, target, _ = _request("GET", url, extra_headers=identity_headers, follow_redirects=False, fatal_network_errors=False)
        if status != 200 or not isinstance(target, dict) or target.get("projectId") != project or target.get("commit") != run["commit"] or not target.get("url"):
            return {"measured": 0, "captured": 0, "message": "预览入口与冻结提交未能核对，请读取本次运行后重试。"}
        shots.append({"entry": target["url"], "target": urllib.parse.urljoin(run["previewUrl"], route),
                      "viewport": {"width": width, "height": height}, "theme": theme, "readySelector": selector,
                      "measure": any(rule["how"] == "measure" for _, rule in cells)})

    helper = Path(__file__).resolve().parent / "acceptance" / "design-browser.mjs"
    measured = captured = 0
    with tempfile.TemporaryDirectory(prefix="cds-design-") as directory:
        payload = {"directory": directory, "portal": _cds_base(), "cookie": identity_headers.get("Cookie"), "shots": shots}
        try:
            process = subprocess.run(["node", str(helper)], input=json.dumps(payload), text=True, check=True,
                                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=180)
            output = json.loads(process.stdout)
        except (OSError, subprocess.SubprocessError, ValueError):
            return {"measured": 0, "captured": 0, "message": "浏览器自动取证未完成，已保留待核对的验收运行。"}
        if not isinstance(output.get("rows"), list) or len(output["rows"]) != len(shots):
            return {"measured": 0, "captured": 0, "message": output.get("error", "浏览器未返回完整证据")}
        for index, ((route, _, theme, _), cells) in enumerate(queued.items()):
            result = output["rows"][index]
            image = None
            if result.get("captured"):
                try:
                    with (Path(directory) / f"screen-{index}.png").open("rb") as screenshot:
                        content = screenshot.read(1536 * 1024 + 1)
                except OSError:
                    content = b""
                if content and len(content) <= 1536 * 1024:
                    image = "data:image/png;base64," + base64.b64encode(content).decode("ascii")
                else:
                    result = {"reason": "浏览器截图缺失或超过当前验收格的大小限制"}
            for cell, rule in cells:
                row = {"itemId": cell["itemId"], "slot": cell["slot"], "status": "missing", "actual": result.get("reason", "浏览器没有生成截图")}
                if image:
                    geometry = result["geometry"]
                    row.update(image=image, measured={"width": geometry["width"], "height": geometry["height"], "theme": theme, "path": route})
                    probe = rule.get("probe", {})
                    if probe.get("type") == "horizontal-overflow":
                        overflow = max(0, geometry["contentWidth"] - geometry["width"])
                        tolerance = probe.get("tolerance", 0)
                        row.update(status="passed" if overflow <= tolerance else "failed",
                                   actual=f"页面宽 {geometry['contentWidth']}px，视口宽 {geometry['width']}px，溢出 {overflow}px，允许 {tolerance}px。")
                        if (row["status"] == "passed" and rule["id"] == "R-07"
                                and "只有表格、图表、代码块" in rule["rule"] and "横向滚动" in rule["rule"]):
                            row["status"] = "unverified"
                            row["actual"] += "已保留实拍，需核对横向滚动容器是否属于表格、图表或代码块。"
                        measured += 1
                    else:
                        row.update(status="unverified", actual="已取得目标提交的真实截图，等待人工核对。")
                        captured += 1
                record(row)
    return {"measured": measured, "captured": captured}


def _design_control_file() -> str:
    return os.path.join(_workspace_root(), ".cds", "design-control.json")


def _design_control_state() -> dict:
    """本工作区收到的控制权：会话标识和每份稿件的编号。同一把 Key 的另一个工作区拿不到它。"""
    try:
        with open(_design_control_file(), encoding="utf-8") as stream:
            value = json.load(stream)
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _design_default_binding(intake: dict, system_id: str, framework_id: str) -> dict:
    """只读核对目标系统。项目采用过旧版也不代表该系统已有默认框架。"""
    def target(key: str, identifier: str, label: str) -> dict:
        rows = intake.get(key)
        matches = [row for row in (rows if isinstance(rows, list) else [])
                   if isinstance(row, dict) and row.get("id") == identifier]
        if len(matches) != 1:
            die(f"无法在当前项目唯一确定{label}，请核对 design intake 中的{label}编号")
        return matches[0]

    system = target("systems", system_id, "系统")
    frame = target("frameworks", framework_id, "框架")
    current, modules = system.get("framework"), system.get("modules")
    latest, adopted = frame.get("latestVersion"), frame.get("adoptedVersion")
    if (not isinstance(modules, list) or not system.get("name")
            or any(not isinstance(row, dict) or not row.get("id") for row in modules)
            or (current is not None and (not isinstance(current, str) or not current.strip()))
            or type(latest) is not int or latest < 1
            or (adopted is not None and (type(adopted) is not int or not 1 <= adopted <= latest))):
        die("设计接入清单中的系统或版本信息不完整，请重新读取后再核对默认框架")
    overrides = [{"id": row["id"], "framework": row["framework"]} for row in modules if row.get("framework")]
    result = {"systemId": system_id, "frameworkId": framework_id, "currentFramework": current,
              "latestVersion": latest, "adoptedVersion": adopted, "moduleOverrides": overrides}
    if current is None and adopted != latest:
        result["prompt"] = (
            f"确认采用 v{latest} 后，要一起把 {framework_id} 设为「{system['name']}」的默认框架吗？"
            "未单独选框架的新稿会跟随项目今后确认采用的版本，已有稿件和模块设置不变。")
    return result


def cmd_design_workspace(args: argparse.Namespace) -> None:
    bound = os.environ.get("CDS_PROJECT_ID", "").strip()
    project = (args.project or bound).strip()
    initial_feedback = args.design_action in ("feedback-create", "feedback-reply") and _uses_initial_key(args)
    if not project and initial_feedback:
        project = _task_project_from_repository(draft=False)
    if not project or (not args.as_user and os.environ.get("CDS_PROJECT_KEY", "").strip() and bound and project != bound):
        die("请使用当前绑定的 CDS 项目或有权限的成员账号")
    base = "/api/projects/" + urllib.parse.quote(project, safe="") + "/design"
    identity_headers = _human_session_headers(args.as_user) if args.as_user else {}
    control_state = _design_control_state()
    # 单独存放：identity_headers 非空代表「成员已登录」，会话标识不能混进去。
    control_headers = {"X-CDS-Design-Session": control_state["session"]} if not args.as_user and isinstance(control_state.get("session"), str) else {}
    human_action = args.design_action == "sign" or (
        args.design_action == "extract" and args.apply)
    if human_action and not identity_headers:
        die("请在 CDS 确认，或使用 --as-user 由有权成员在终端登录")

    def request(method: str, endpoint: str = "", body: Any = None, headers: dict[str, str] | None = None,
                retry_id: str | None = None, *, artifact_receipt: bool = False) -> dict:
        request_headers = {**control_headers, **identity_headers, **(headers or {})}
        # 不自动重发写请求，包括发起交接检查和领取控制权。
        if method == "GET" and body is None:
            handoff = args.design_action in ("archive", "control", "feedback", "feedback-assignees", "inbox")
            status, result, response_headers = _design_read(base + endpoint, 60, request_headers, handoff=handoff)
            if _missing_design_response(status, result, response_headers):
                die("读取时连续收到空白 HTTP 400，未收到 CDS 回执。请稍后用原授权重试。", code=3,
                    extra={"readFailure": "empty_response"})
        else:
            status, result, response_headers = _request(method, base + endpoint, body, timeout=60,
                    extra_headers=request_headers, follow_redirects=False, fatal_network_errors=False)
        if (initial_feedback and method == "POST" and endpoint == "/feedback" and status == 403
                and isinstance(result, dict) and result.get("error") == "design_project_credential_required"):
            if (not args.version or args.version < 1 or not isinstance(body, dict)
                    or set(body) & {"revision", "message", "supplement", "handlerId", "confirmerId"}):
                die("临时反馈请指定原稿版本 --version，仅可新增或普通回复，不包含指派或发布。", code=2)
            task = _initial_task(args, project=project)
            target = {"kind": "design-feedback", "designId": args.id, "version": args.version}
            task.start(target, "向项目成员反馈这版设计的实施问题并跟进回复。", "允许提交反馈")
            status, result, _ = _request("POST", base + endpoint, body, timeout=60, extra_headers=task.headers(),
                                         follow_redirects=False, fatal_network_errors=False)
            saved = result.get("result") if isinstance(result, dict) else None
            if not (200 <= status < 300 and isinstance(saved, dict) and saved.get("version") == args.version):
                die("尚未确认这版反馈已保存。请核对原任务并沿用同一请求编号。", code=3,
                    extra={**task.summary(), "httpStatus": status, "requestId": retry_id})
            result = {"projectId": result.get("projectId"), "result": saved, "reused": result.get("reused"), **task.summary()}
        if not 200 <= status < 300:
            message = result.get("message") if isinstance(result, dict) else None
            retry = {"retry": {"requestId": retry_id}} if retry_id and (status == 0 or status >= 500) else None
            error = result.get("error") if isinstance(result, dict) else None
            if status == 400 and error == "G-11":
                issues = _design_acceptance_issues(result.get("issues"))
                fields = "、".join(row["field"] for row in issues[:6])
                suffix = f"。请检查 {fields}" if fields else ""
                die("稿件门禁 G-11 未通过，请补齐验收计划与覆盖维度" + suffix + "。", code=2,
                    extra={"gate": "G-11", "issues": issues})
            if status in (400, 413) and isinstance(error, str) and re.fullmatch(r"G-(?:0[1-9]|10)", error):
                die(f"稿件门禁 {error} 未通过。请按设计接入规则修正后重试。", code=2, extra={"gate": error})
            message = message or "CDS 暂未确认本次操作，请检查连接并保留原请求编号"
            if retry and _HUMAN:
                message = f"{message}\n本次请求编号 {retry_id}"
            if method == "GET":
                reason = "access_denied" if status in (401, 403) else "missing" if status == 404 else "unavailable"
                retry = {"readFailure": reason, "httpStatus": status}
                if status == 403 and error == "design_project_credential_required":
                    retry["reason"] = error
                    message = ("已连接 CDS，当前身份缺少项目设计访问。先复用同项目授权。"
                               "需要登记实施时用 setup-check --design-access implementation 核实，不要求用户转发密钥。")
            die(message, code=2 if 400 <= status < 500 else 3, extra=retry)
        if not isinstance(result, dict) or (not artifact_receipt and result.get("projectId") != project):
            die("CDS 返回的设计记录不属于当前项目")
        return result

    def send(command: dict, *, use_flag: bool = True, endpoint: str = "/commands") -> dict:
        if use_flag:
            request_id = getattr(args, "request_id", None) or secrets.token_hex(18)
        else:
            # A capture is derived from the acceptance run, and retries can reuse its original receipt.
            material = json.dumps([project, command], sort_keys=True, ensure_ascii=False).encode()
            request_id = hashlib.sha256(material).hexdigest()
        return request("POST", endpoint, {**command, "requestId": request_id}, retry_id=request_id)

    def read_input(filename: str) -> Any:
        try:
            with open(filename, "rb") as stream:
                content = stream.read(8 * 1024 * 1024 + 1)
            if len(content) > 8 * 1024 * 1024:
                die("JSON 超过 8 MiB，请分批提交")
            return json.loads(content)
        except (OSError, ValueError):
            die("无法读取文件，请提供有效的 JSON")

    def read_design_png(filename: str) -> str:
        file_path = Path(filename)
        try:
            with file_path.open("rb") as stream:
                content = stream.read(1536 * 1024 + 1)
        except OSError:
            die("无法读取对照图")
        if file_path.suffix.lower() != ".png" or len(content) > 1536 * 1024 or not content.startswith(b"\x89PNG\r\n\x1a\n"):
            die("请提供 1.5 MiB 以内的 PNG 对照图")
        return "data:image/png;base64," + base64.b64encode(content).decode("ascii")

    action = args.design_action
    if action == "intake":
        intake = request("GET", "/intake")
        if intake.get("protocolVersion") != 1:
            die("CDS 设计接入协议版本不符，请检查当前安装的技能与 CDS 版本")
        if args.check_default:
            intake = {**intake, "defaultBinding": _design_default_binding(intake, *args.check_default)}
        ok(intake)

    if action == "set-parent":
        if (args.expected_revision < 0 or args.expected_version < 1
                or (not args.clear and (not args.parent.strip() or args.id == args.parent))):
            die("请核对专项稿、主稿和关联修订号")
        receipt = send({"type": "design.parent", "designId": args.id, "parentId": args.parent,
                        "expectedRevision": args.expected_revision, "expectedVersion": args.expected_version})
        result = receipt.get("result")
        link = result.get("parentLink") if isinstance(result, dict) else None
        if (not isinstance(link, dict) or result.get("type") != "design.parent"
                or result.get("designId") != args.id or result.get("version") != args.expected_version
                or "parentId" not in link or link["parentId"] != args.parent or type(link.get("revision")) is not int
                or link["revision"] not in (args.expected_revision, args.expected_revision + 1)):
            die("CDS 返回的主稿关联与提交不符，请用 design control 核对原稿")
        ok(receipt)

    if action in ("handoff", "delivery"):
        if args.version < 1:
            die("请指定已发布的正整数版本")
        query = urllib.parse.urlencode({"designId": args.id, "version": args.version})
        workspace = request("GET", "?" + query)
        design = next((row for row in workspace.get("designs", []) if row.get("id") == args.id and row.get("projectId") == project), None)
        selected = next((row for row in (design or {}).get("versions", []) if row.get("version") == args.version), None)
        if not selected:
            die("未找到指定稿件版本，请核对当前项目和版本号")
        if action == "delivery":
            metadata = {"projectId": project, "designId": args.id, "version": args.version, "sourceCommit": selected.get("sourceCommit")}
            delivery = selected.get("delivery") or {}
            if args.out is not None:
                if args.file is not None:
                    die("--out 取回整版，不能和 --file 一起用")
                files = _download_design_delivery(project, delivery, Path(args.out), identity_headers)
                ok({**metadata, "out": str(Path(args.out)), "files": files, "createdAt": selected.get("createdAt"),
                    "publisher": selected.get("publisher"), "note": selected.get("note")})
            if args.file is None:
                ok({**metadata, "delivery": delivery, "screens": selected.get("screens", []),
                    "acceptance": selected.get("acceptance", []), "handoff": selected.get("handoff")})
            file = next((row for row in delivery.get("files", []) if row.get("path") == args.file), None)
            if not file or not file.get("id") or not file.get("sha256"):
                die("所选版本没有此文件，请先回读固定版交付索引")
            if not file.get("text") and not re.search(r"\.(?:diff|patch)$", args.file, re.I):
                die("此附件为二进制文件，请从固定版交付页下载")
            artifact_path = "/artifacts/" + urllib.parse.quote(file["id"], safe="")
            offset = 0
            text_parts = []
            length = 0
            while True:
                params = urllib.parse.urlencode({"view": "text", "offset": offset})
                receipt = request("GET", artifact_path + "?" + params, artifact_receipt=True)
                text = receipt.get("text")
                if (receipt.get("artifactId") != file["id"] or receipt.get("path") != args.file
                        or receipt.get("sha256") != file["sha256"] or receipt.get("offset") != offset
                        or not isinstance(text, str) or "nextOffset" not in receipt):
                    die("交付资料回执与固定版本的文件不一致")
                try:
                    length += len(text.encode("utf-8"))
                    next_position = offset + len(text.encode("utf-16-le")) // 2
                except UnicodeError:
                    die("交付资料含无效的文本编码")
                if length > 8 * 1024 * 1024:
                    die("单份交付文本超过 8 MiB，请使用固定版附件下载")
                text_parts.append(text)
                next_offset = receipt["nextOffset"]
                if next_offset is None:
                    break
                if type(next_offset) is not int or next_offset <= offset or next_offset != next_position:
                    die("交付资料分页回执无效")
                offset = next_offset
            ok({**metadata, "path": args.file, "sha256": file["sha256"], "text": "".join(text_parts)})
        if not isinstance(selected.get("handoff"), dict):
            die("请核对稿件版本及 CDS 交接能力")
        if args.run:
            receipt = send({"type": "handoff.check", "designId": args.id, "version": args.version}, endpoint="/handoff/check")
            result = receipt.get("result") or {}
            if (result.get("type") != "handoff.check" or result.get("designId") != args.id or result.get("version") != args.version):
                die("CDS 返回了不同稿件或版本的检查回执")
            ok(receipt)
        ok({"projectId": project, "designId": args.id, "version": args.version, "handoff": selected["handoff"]})

    if action in ("brief-reply", "brief-claim", "brief-release"):
        command = {"type": action.replace("-", ".", 1), "designKey": args.id, "expectedVersion": args.expected_version}
        if action == "brief-reply":
            command["body"] = args.body
            request_id = args.request_id or hashlib.sha256(json.dumps([project, command], sort_keys=True, ensure_ascii=False).encode()).hexdigest()
        else:
            request_id = args.request_id or secrets.token_hex(18)
        receipt = request("POST", "/feedback", {**command, "requestId": request_id}, retry_id=request_id)
        result = receipt.get("result") or {}
        if result.get("type") != command["type"] or result.get("designKey") != args.id or result.get("version") != args.expected_version:
            die("CDS 返回的回执与当前设计需求不符")
        ok(receipt)

    if action == "feedback":
        # 保留本稿所有版本的反馈、回复和附件，避免值守时下载项目内其他稿件、画板与全部运行。
        query = urllib.parse.urlencode({"view": "content", "designId": args.id})
        designs = request("GET", "?" + query).get("designs", [])
        item = next((row for row in designs if row.get("id") == args.id), None)
        if not item:
            die("请先读 design intake 并核对原稿编号")
        feedback = item.get("feedback") or []
        if args.version is not None:
            if all(row.get("version") != args.version for row in item.get("versions", [])):
                die("原稿没有这一版本")
            feedback = [row for row in feedback if (row.get("status") != "closed" and row.get("version", 0) < args.version) or row.get("version") == args.version
                        or any(reply.get("revision") == args.version for reply in row.get("replies", []))
                        or any(attachment.get("version") == args.version for attachment in row.get("attachments", []))]
        ok({"projectId": project, "designId": args.id, "items": feedback})

    if action == "archive":
        query = {"view": "archive", "designId": args.id, "version": args.version}
        if args.screen_id:
            query["screenId"] = args.screen_id
        result = request("GET", "?" + urllib.parse.urlencode(query))
        if (result.get("projectId") != project or result.get("designId") != args.id
                or result.get("version") != args.version or result.get("readOnly") is not True
                or not isinstance(result.get("screens"), list)
                or (args.screen_id and (result.get("screen") or {}).get("id") != args.screen_id)):
            die("设计延续档案与指定项目、稿件、版本或画面不一致，请重新回读")
        ok(result)

    if action == "control":
        result = request("GET", "?" + urllib.parse.urlencode({"view": "control", **({"designId": args.id} if args.id else {})}))
        if not isinstance(result.get("items"), list):
            die("CDS 返回的控制权记录无效")
        ok(result)

    if action.startswith("control-"):
        kind = action.split("-", 1)[1]
        mine = control_state.get("controls") if isinstance(control_state.get("controls"), dict) else {}
        own_key = project + "/" + args.id
        command = {"type": "control." + kind, "designId": args.id}
        control_id = args.control_id or (mine.get(own_key) if kind in ("beat", "extend", "give", "finish") else None)
        if not control_id and kind in ("accept", "give", "reclaim"):
            current = request("GET", "?" + urllib.parse.urlencode({"view": "control", "designId": args.id}))["items"][0].get("control")
            control_id = (current or {}).get("id")
        if not control_id and kind in ("beat", "extend", "finish"):
            die("这个工作区没有收到过这份稿件的控制权，请先运行 design control 查看")
        if control_id:
            command["controlId"] = control_id
        if kind == "accept":
            if args.doing:
                command["doing"] = args.doing
            match = re.fullmatch(r"(?:(\d+(?:\.\d+)?)h)?(?:(\d+)m)?", args.expect or "")
            if args.expect and (not match or not any(match.groups())):
                die("--expect 请写成 90m、2h 或 2h30m")
            if args.expect:
                command["expectMinutes"] = round(float(match[1] or 0) * 60) + int(match[2] or 0)
            if args.feedback_id:
                command["feedbackId"] = args.feedback_id
            if not args.as_user and not control_headers:
                control_state["session"] = control_headers["X-CDS-Design-Session"] = secrets.token_urlsafe(24)
                _exclude_local_path(_workspace_root(), "/.cds/design-control.json")
                _write_private_json(_design_control_file(), control_state)
        elif kind in ("give", "finish", "reclaim"):
            if args.note:
                command["note"] = args.note
        if kind in ("give", "reclaim") and args.to:
            command["toId"] = args.to
        if kind == "give" and args.feedback_id:
            command["feedbackId"] = args.feedback_id
        receipt = send(command, endpoint="/feedback")
        result = receipt.get("result") or {}
        if result.get("type") != command["type"] or result.get("designId") != args.id or not result.get("id"):
            die("CDS 返回的控制权回执与本次操作不符")
        if kind in ("accept", "give", "finish") and not args.as_user:
            mine = {key: value for key, value in mine.items() if key != own_key}
            if kind == "accept":
                mine[own_key] = result["id"]
            _write_private_json(_design_control_file(), {**control_state, "controls": mine})
        ok(receipt)

    if action in ("inbox", "feedback-assignees"):
        view = "inbox" if action == "inbox" else "assignees"
        result = request("GET", "?" + urllib.parse.urlencode({"view": view}))
        if not isinstance(result.get("items"), list):
            die("CDS 返回的交接记录无效")
        ok(result)

    if action == "records":
        query = {"view": "records", "designId": args.id}
        if args.topic:
            query["topic"] = args.topic
        result = request("GET", "?" + urllib.parse.urlencode(query))
        if result.get("designId") != args.id or not isinstance(result.get("topics"), list):
            die("请核对稿件编号与 CDS 记录接口版本")
        ok(result)

    if action == "record-append":
        fact = read_input(args.file)
        if not isinstance(fact, dict) or not isinstance(fact.get("request"), str) or not fact["request"].strip():
            die("请在记录文件中填写固定的请求编号 request")
        if any(key in fact for key in ("trace", "owner", "result", "status")):
            die("请只提交事实和验收项，责任与判定由 CDS 提供")
        if "itemIds" in fact:
            items = fact["itemIds"]
            if (fact.get("kind") not in ("提议", "回复") or not isinstance(items, list) or not items
                    or not all(isinstance(item, str) and item.strip() == item and item for item in items)
                    or len(set(items)) != len(items)):
                die("请在提议或回复中使用不重复的验收项编号列表")
        command = {"type": "record.append", "designId": args.id, "requestId": fact["request"], "fact": fact}
        receipt = request("POST", "/feedback", command, retry_id=fact["request"])
        result = receipt.get("result") or {}
        if (result.get("type") != "record.append" or result.get("designId") != args.id
                or result.get("version") != fact.get("version") or not result.get("id")):
            die("CDS 返回的记录回执与稿件或版本不符")
        ok(receipt)

    if action in ("feedback-create", "feedback-reply", "feedback-resolve", "feedback-stage"):
        action_type = action.replace("-", ".", 1)
        command = {"type": action_type, "designId": args.id, "body": args.body}
        if action == "feedback-create":
            command.update(version=args.version, category=args.category, title=args.title)
            for key, value in (("screenId", args.screen), ("filePath", args.file_path), ("evidence", args.evidence),
                               ("handlerId", args.handler_id), ("confirmerId", args.confirmer_id)):
                if value:
                    command[key] = value
        else:
            command["feedbackId"] = args.feedback_id
            if action == "feedback-reply":
                if args.revision is not None:
                    command["revision"] = args.revision
                if args.supplement:
                    command["supplement"] = True
                if args.message_file:
                    message = read_input(args.message_file)
                    if not isinstance(message, dict):
                        die("回复类型文件必须是 JSON 对象")
                    command["message"] = message
            if action == "feedback-resolve":
                command["decision"] = args.decision
            if action == "feedback-stage":
                command.update(action=args.action, expectedStage=args.expected_stage)
                proof = (args.run, args.screen, args.slot)
                if any(proof) and not all(proof):
                    die("请同时提供运行编号、画面和视口主题")
                if all(proof):
                    command["proof"] = dict(runId=args.run, screenId=args.screen, slot=args.slot)
        request_id = args.request_id or hashlib.sha256(json.dumps([project, command], sort_keys=True, ensure_ascii=False).encode()).hexdigest()
        receipt = request("POST", "/feedback", {**command, "requestId": request_id}, retry_id=request_id)
        result = receipt.get("result") or {}
        if result.get("type") != action_type or result.get("designId") != args.id or not result.get("id"):
            die("CDS 返回的反馈回执与当前稿件不符")
        if action != "feedback-create" and result["id"] != args.feedback_id:
            die("CDS 返回的反馈回执与当前线程不符")
        ok(receipt)

    if action == "attach-evidence":
        command = {"type": "feedback.attach", "designId": args.id, "feedbackId": args.feedback_id, "title": args.title,
                   "image": read_design_png(args.file)}
        for field, value in (("version", args.version), ("screenId", args.screen), ("slot", args.slot)):
            if value is not None:
                command[field] = value
        request_id = args.request_id or hashlib.sha256(json.dumps([project, command], sort_keys=True, ensure_ascii=False).encode()).hexdigest()
        receipt = request("POST", "/feedback/attachments", {**command, "requestId": request_id}, retry_id=request_id)
        result = receipt.get("result") or {}
        if (result.get("type") != command["type"] or result.get("designId") != args.id or result.get("id") != args.feedback_id
                or not result.get("artifactId") or (args.version is not None and result.get("version") != args.version)):
            die("CDS 返回的对照图回执与当前反馈不符")
        ok(receipt)

    if args.cmd == "framework" and action in ("publish", "import"):
        document = read_input(args.file)
        if not isinstance(document, dict) or not set(document) <= {"tokens", "rules", "components", "skeleton", "charter"}:
            die("框架材料需包含令牌、规则、组件或骨架")
        member_import = action == "import" and bool(identity_headers)
        kind = "framework.import" if member_import else "framework.publish"
        command = {"type": kind, "frameworkId": args.id, "title": args.title, "expectedVersion": args.expected_version,
                   "sourceCommit": args.source_commit, **({"sourcePath": args.source_path} if args.source_path else {})}
        if "charter" in document:
            command["charter"] = document.pop("charter")
        command["material"] = document
        if args.note:
            command["note"] = args.note
        if member_import:
            ok(send(command))
        material = json.dumps([project, command], sort_keys=True, ensure_ascii=False).encode()
        request_id = args.request_id or hashlib.sha256(material).hexdigest()
        receipt = request("POST", "/frameworks/publish", {**command, "requestId": request_id}, retry_id=request_id)
        result = receipt.get("result") or {}
        if (result.get("type") != kind or result.get("frameworkId") != args.id or type(result.get("version")) is not int
                or result["version"] != args.expected_version + 1 or type(receipt.get("reused")) is not bool):
            die("CDS 框架发布回执与所选框架或版本不符", code=2)
        # 固定到本次发布的版本。重复请求也不能指向后来发布的另一版。
        query = urllib.parse.urlencode({"project": project, "framework": args.id, "version": result["version"], "tab": "adoption"})
        receipt["adoptionUrl"] = _cds_base().rstrip("/") + "/design?" + query
        ok(receipt)

    if action == "publish":
        if args.zip:
            try:
                with open(args.zip, "rb") as stream:
                    content = stream.read(4 * 1024 * 1024 + 1)
            except OSError:
                die("无法读取所选稿件 ZIP")
            commit = args.source_commit
            source_path = args.source_path
            if not commit:
                die("从 ZIP 发布时请提供稿件的完整 --source-commit")
        else:
            commit, source_path, content = _design_git_package(Path(args.dir), allow_root=not args.private)
            if args.source_commit and args.source_commit != commit:
                die("目录中的 Git 提交与 --source-commit 不符")
            if args.source_path and args.source_path != source_path:
                die("仓库中的稿件目录与 --source-path 不符")
        if args.private and (not args.intent or not source_path or source_path == "."):
            die("私有归档须声明 --intent，并指定稿件子目录")
        if len(content) > 4 * 1024 * 1024:
            die("稿件 ZIP 超过 4 MiB")
        resolves = {}
        for pair in args.resolves:
            comment, separator, note = pair.partition("=")
            if not separator or not comment or not note or comment in resolves:
                die("处理声明格式为 --resolves 评论编号=说明，编号不可重复")
            resolves[comment] = note
        query = {key: value for key, value in {
            "designId": args.id, "sourceCommit": commit, "sourcePath": source_path, "note": args.note,
            "intent": args.intent, "designKey": args.design_key, "expectedVersion": args.expected_version,
            "sourceMode": "private" if args.private else None,
            "resolves": json.dumps(resolves, sort_keys=True, ensure_ascii=False) if resolves else None,
            "review": "true" if args.review else None,
            "reviewerIds": json.dumps(sorted(set(args.reviewer))) if args.reviewer else None,
        }.items() if value is not None}
        signature = json.dumps([project, query, hashlib.sha256(content).hexdigest()], sort_keys=True).encode()
        query["requestId"] = args.request_id or hashlib.sha256(signature).hexdigest()
        ok(request("POST", "/packages?" + urllib.parse.urlencode(query), content, {"Content-Type": "application/zip"}, query["requestId"]))

    if action == "reviewers":
        ok(request("GET", "/reviewers"))

    if action in ("enable-method", "disable-method"):
        command = {"type": "acceptance.enable" if action == "enable-method" else "acceptance.disable",
                   "designId": args.id, "version": args.version, "method": args.method}
        if action == "disable-method":
            command["reason"] = args.reason
        receipt = send(command)
        result = receipt.get("result") or {}
        if (any(result.get(field) != command[field] for field in ("type", "designId", "version"))
                or result.get("id") != args.method or type(receipt.get("reused")) is not bool):
            die("CDS 返回的验收回执与当前手段或稿件版本不符")
        ok(receipt)

    if action == "diff":
        named = args.from_version is not None or args.to_version is not None
        if named:
            if args.left is not None or args.right is not None or min(args.from_version or 0, args.to_version or 0) < 1:
                die("请用 --from 和 --to 指定两个已有的正整数版本")
            query = urllib.parse.urlencode({"designId": args.id, "from": args.from_version, "to": args.to_version})
            diff = request("GET", "/diff?" + query)
            if (diff.get("designId") != args.id or diff.get("fromVersion") != args.from_version or diff.get("toVersion") != args.to_version
                    or any(not isinstance(diff.get(group), dict) or
                           any(not isinstance(diff[group].get(kind), list) for kind in ("added", "removed", "changed"))
                           for group in ("screens", "acceptance", "files"))):
                die("CDS 返回的净变化与当前稿件或指定版本不符")
            ok(diff)
        if args.left is None or args.right is None:
            die("请提供稿件存在的两个版本")

    if action in ("freeze", "unfreeze", "start-upgrade", "switch-upgrade", "cancel-upgrade", "bind"):
        workflow_types = {"freeze": "design.freeze", "unfreeze": "design.unfreeze", "start-upgrade": "implementation.start",
                          "switch-upgrade": "implementation.switch", "cancel-upgrade": "implementation.cancel",
                          "bind": "implementation.bind"}
        command = {"type": workflow_types[action], "designId": args.id}
        if action == "cancel-upgrade":
            command.update(upgradeId=args.upgrade, reason=args.reason)
        elif action == "switch-upgrade":
            if args.version < 1:
                die("请选择要实施的正整数版本")
            intake = request("GET", "/intake")
            draft = next((row for row in intake.get("designs", []) if row.get("designId") == args.id), None)
            if not draft:
                die("当前项目没有该稿件")
            upgrade = draft.get("upgrade")
            if not isinstance(upgrade, dict) or upgrade.get("status") != "active" or not upgrade.get("id"):
                die("当前没有进行中的实施，请从所选版本开始实施")
            # If a response was lost, reconstruct the original request from the new round.
            previous = upgrade.get("replaces") if upgrade.get("targetVersion") == args.version else None
            expected = previous.get("id") if isinstance(previous, dict) else upgrade["id"]
            if not isinstance(expected, str) or not expected:
                die("CDS 返回的实施轮次编号无效，请重新读取接入清单")
            command.update(version=args.version, expectedUpgradeId=expected)
            if args.reason is not None:
                command["reason"] = args.reason
        elif action == "bind":
            command.update(version=args.version, screens=read_input(args.file))
        else:
            if args.version is not None:
                command["version"] = args.version
            if action == "freeze" and args.reason is not None:
                command["reason"] = args.reason
            if action in ("freeze", "start-upgrade") and args.expected_baseline is not None:
                command["expectedBaseline"] = args.expected_baseline or None
        receipt = send(command)
        result = receipt.get("result")
        if (not isinstance(result, dict) or result.get("type") != command["type"] or result.get("designId") != args.id
                or type(result.get("version")) is not int or result["version"] < 1
                or ("version" in command and result["version"] != command["version"])
                or (action in ("start-upgrade", "switch-upgrade") and (not isinstance(result.get("upgradeId"), str) or not result["upgradeId"]))
                or (action == "cancel-upgrade" and result.get("upgradeId") != args.upgrade)):
            die("CDS 返回的实施回执与稿件或指定版本不符")
        ok(receipt)

    workspace = request("GET")
    designs = workspace["designs"]
    frameworks = workspace["frameworks"]
    if any(item.get("projectId") != project for item in designs + frameworks):
        die("CDS 返回了项目外的设计记录")

    if args.cmd == "framework":
        if action == "list":
            ok({"projectId": project, "items": frameworks})
        entry = next((item for item in frameworks if item["id"] == args.id), None)
        if not entry:
            die("当前项目没有该框架")
        ok(entry)

    if action == "list":
        ok({"projectId": project, "items": designs})
    if action == "scaffold":
        framework = next((item for item in frameworks if item["id"] == args.framework), None)
        if not framework or not framework["versions"]:
            die("当前项目没有该框架版本")
        revision = framework["versions"][-1] if args.framework_version is None else next(
            (item for item in framework["versions"] if item["version"] == args.framework_version), None)
        if args.framework_version is None and revision and "adoption" in revision and revision["adoption"] is None:
            revision = next((item for item in reversed(framework["versions"])
                             if item.get("adoption", True) is not None
                             and (not item.get("charter") or item["charter"].get("status") == "adopted")), None)
            if revision is None:
                die("这个框架尚无已采用版本。试用时请指定 --framework-version")
        if revision is None:
            die("当前项目没有指定的框架版本")
        material = revision["material"]
        directory = Path(args.dir).resolve()
        if directory.exists():
            die("请为脚手架指定一个新目录")
        rules = _design_framework_checks(material.get("rules") or "")
        if len(rules) > 60:
            die("框架规则超过单份稿件的 60 条上限")
        if not args.legacy_template and (not args.title.strip() or len(args.title) > 120 or re.search(r"[\r\n]", args.title)):
            die("首稿标题须为一行且不超过 120 个字符")
        policy = None
        if not args.legacy_template:
            try:
                policy = json.loads(Path(__file__).with_name("design-acceptance-policy.json").read_text(encoding="utf-8"))
            except (OSError, ValueError):
                die("找不到设计验收契约，请更新完整 CDS 技能包。")
        directory.mkdir(parents=True)
        spec = directory / "spec"
        spec.mkdir()
        (directory / "dist").mkdir()
        (directory / "checks").mkdir()
        scaffold_manifest = {"project": project, "title": args.title, "framework": args.framework,
                             "frameworkVersion": revision["version"]}
        screen = {"id": "home", "name": args.title, "route": "#home", "viewport": "desktop",
                  "themes": ["light", "dark"], "impl": None}
        rationale = "## 目标\n\n## 关键取舍\n\n## 依据的规则\n\n## 待定问题\n"
        documents = {}
        prototype_entry = "dist/index.html"

        if args.legacy_template:
            acceptance = rules
            entries = [{**rule, "status": "unverified"} for rule in rules]
            template = material.get("skeleton") or (
                '<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
                '<style>:root{color-scheme:light dark}body{margin:32px;font:15px system-ui}h1{font-size:20px}</style>'
                '<main id="home"><h1>{{title}}</h1></main></html>'
            )
            (directory / prototype_entry).write_text(template.replace("{{title}}", html.escape(args.title)), encoding="utf-8", newline="\n")
        else:
            # 框架用 tokens.build 说明自己的正式前端：目录、外壳、就绪标志和起步模板。没写时按 CDS 前端处理。
            build = (material.get("tokens") or {}).get("build")
            build = build if isinstance(build, dict) else {}
            screen.update(route="#/", entryReadySelector=build.get("readySelector") or ".cds-main")
            # 框架规则成为验收项，用 ruleId 保留每条规则的来源。
            acceptance = []
            for index, rule in enumerate(rules, start=1):
                expected = rule.get("expected") or rule.get("rule") or rule["id"]
                if rule.get("how") == "measure" and not expected.startswith("检查："):
                    expected = f"检查：{expected}"
                acceptance.append({**rule, "id": f"A-{index:02d}", "ruleId": rule["id"], "screenId": "home",
                                   "slots": ["desktop-light", "desktop-dark"], "expected": expected})
            entries = [{"id": row["id"], "ruleId": row["ruleId"],
                        "name": f'{row["id"]} {row["ruleId"]} {row.get("rule", "")}'.strip(),
                        "status": "unverified", "pass": False} for row in acceptance]
            if not entries:
                entries = [{"name": "首画面打开并出现就绪标志", "status": "unverified", "pass": False}]

            required_methods = {"mece", "compare", "visual"}
            if any(rule["how"] == "human" for rule in acceptance):
                required_methods.add("human")
            if any(rule.get("interaction") for rule in acceptance):
                required_methods.add("flow")
            acceptance_plan = {method["id"]: {"applicable": True if method["id"] in required_methods else None}
                               for method in policy["methods"]}
            scaffold_manifest.update(acceptanceMode="objective", acceptancePlan=acceptance_plan,
                                     demo=[{"screen": "home", "title": args.title, "tip": "核对首画面主要内容与交互状态"}],
                                     highlights={"why": f"{args.title}首版出稿", "newScreens": ["home"],
                                                 "changes": [{"kind": "add", "text": f"首版画面：{args.title}", "screens": ["home"]}],
                                                 "sources": []},
                                     prototypeVersion=1, date=time.strftime("%Y-%m-%d"),
                                     prototype=prototype_entry, rationale="思路.md", checks="checks/result.json",
                                     docs=["交付说明.md"], notes="首稿脚手架，尚无自检结果")
            rationale = f"# {args.title} · 设计思路（V1）\n\n{rationale}"
            guide = (f"# {args.title} · 交付说明（V1）\n\n"
                     "在正式前端壳内挂载页面，使用 prototype-build.mjs 生成原型后打开 `dist/index.html` 核对首画面。\n\n"
                     "把本稿承诺的每一类独立视图、关键弹窗与状态展开进 `screens` 与 `demo`，严禁藏在二次点击后。\n"
                     "撰写设计思路，按画面补充验收项的预期与覆盖维度，完成验收计划（适用的七种验收方式与逐项检查默认开启，无需额外申明 `ways`，仅不适用或暂停时写明原因），"
                     "再将实际自检结果写入 `checks/result.json`。\n")
            (directory / "changes").mkdir()
            (directory / "交付说明.md").write_text(guide, encoding="utf-8", newline="\n")
            (directory / "src" / "overrides").mkdir(parents=True)
            # 有源码目录就要声明：CDS 按 source 算源码差异，不写时本地和服务端的差异摘要对不上（G-07 拒绝）
            scaffold_manifest["source"] = "src"
            # 由模型写的内容要拿真实模型跑过。出稿时列出来，没有就写 {"none": "为什么没有"}，G-14 核对
            scaffold_manifest["modelOutputs"] = None
            try:
                baseline = subprocess.run(["git", "-C", str(directory), "rev-parse", "HEAD"],
                                          capture_output=True, text=True, check=True).stdout.strip()
            except (OSError, subprocess.CalledProcessError):
                baseline = ""
            frontend = {key: build[key] for key in ("web", "shared", "shellFile", "lazyPlaceholders", "omitAssets") if key in build
                        } if build.get("web") else {"web": "cds/web", "shared": "cds/src/shared"}
            documents = {"versions.json": {"versions": []}, "changes/index.json": {"to": 1, "from": []},
                         "prototype.json": {**frontend, "baseline": baseline, "entry": "src/main.tsx",
                                            "overrides": {}, "added": {}, "skipPreloads": [], "title": args.title}}
            starter = _design_starter(directory, build.get("starter"))
            if starter:
                shutil.copytree(starter, directory / "src", dirs_exist_ok=True)
            else:
                (directory / "src" / "main.tsx").write_text(
                    "/* 在正式 AppShell 中挂载要演示的页面，用演示数据提供请求响应。\n"
                    " * 改动的正式文件复制到 src/overrides，在 prototype.json 注册副本和新增文件。\n"
                    " * node <技能根>/cds/scripts/design/prototype-build.mjs --dir <本目录> --checkout <正式仓库检出>\n"
                    " * 门禁 G-10 核对构建指纹、正式壳体和每条框架规则的自检。 */\n",
                    encoding="utf-8", newline="\n")

        scaffold_manifest.update(screens=[screen], acceptance=acceptance)
        checks = {"total": len(entries), "passed": 0, "items": entries}
        for name, data in {"design.json": scaffold_manifest, "checks/result.json": checks, **documents}.items():
            (directory / name).write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n",
                                          encoding="utf-8", newline="\n")
        (directory / "思路.md").write_text(rationale, encoding="utf-8", newline="\n")
        for field, name in (("rules", "rules.md"), ("components", "components.md"), ("skeleton", "skeleton.html")):
            if material.get(field):
                (spec / name).write_bytes(material[field].encode("utf-8"))
        if material.get("tokens"):
            (spec / "tokens.json").write_text(json.dumps(material["tokens"], ensure_ascii=False, indent=2) + "\n",
                                              encoding="utf-8", newline="\n")
        ok({"projectId": project, "directory": str(directory), "framework": args.framework, "version": revision["version"]},
           note=None if args.legacy_template else "已创建 V1 脚手架。构建原型并补齐验收和实际自检结果后发布。")

    design = next((item for item in designs if item["id"] == args.id), None)
    if not design:
        die("当前项目没有该稿件")
    versions = {item["version"]: item for item in design["versions"]}
    if action == "comments":
        ok({"projectId": project, "items": [item for item in design["comments"] if not args.open or not item["closed"]]})
    if action == "diff":
        before, after = versions.get(args.left), versions.get(args.right)
        if not before or not after:
            die("请提供稿件存在的两个版本")
        lrows = {item["id"]: item for item in before["screens"]}
        rrows = {item["id"]: item for item in after["screens"]}
        changes = []
        for key in sorted(lrows.keys() | rrows.keys()):
            old_screen, new_screen = lrows.get(key), rrows.get(key)
            status = "added" if old_screen is None else "removed" if new_screen is None else "same" if old_screen == new_screen else "changed"
            old_renders = before.get("renders", {}).get(key, {})
            new_renders = after.get("renders", {}).get(key, {})
            themes = set((old_screen or {}).get("themes", [])) | set((new_screen or {}).get("themes", []))
            visual = {}
            for theme in sorted(themes):
                old_sha = old_renders.get(theme, {}).get("sha256")
                new_sha = new_renders.get(theme, {}).get("sha256")
                visual[theme] = "unverified" if not old_sha or not new_sha else "same" if old_sha == new_sha else "changed"
            changes.append({"id": key, "status": status, "visual": visual})
        ok({"projectId": project, "screens": changes,
            "left": {"version": before["version"], "sourceCommit": before["sourceCommit"], "sha256": before["sha256"]},
            "right": {"version": after["version"], "sourceCommit": after["sourceCommit"], "sha256": after["sha256"]},
            "packageChanged": before["sha256"] != after["sha256"],
            "prototypeChanged": (before["prototypeSha256"] != after["prototypeSha256"]
                                 if before.get("prototypeSha256") and after.get("prototypeSha256") else None),
            "structure": [field for field in ("spec", "rationale", "acceptance", "checks", "framework", "frameworkVersion") if before.get(field) != after.get(field)],
            "resolves": after["resolves"]})

    if action == "result":
        run = next((run for run in design["runs"] if run["id"] == args.run), None) if args.run else (
            design["runs"][-1] if design["runs"] else None)
        if not run:
            die("此稿件没有对应验收运行")
        ok({"projectId": project, "run": run})

    if action in ("turn-start", "turn-finish", "turn-assign"):
        command = {"type": action.replace("-", ".", 1), "designId": args.id, "feedbackId": args.feedback_id}
        if args.body:
            command["body"] = args.body
        if action == "turn-assign":
            command["handlerId"] = args.handler_id
        else:
            command["turn"] = args.turn
        if action == "turn-finish":
            command["action"] = args.action
            if args.rule:
                command["ruleId"] = args.rule
            if args.handler_id:
                command["handlerId"] = args.handler_id
            if args.run or args.screen or args.slot:
                if not (args.run and args.screen and args.slot):
                    die("证据须同时提供运行、画面和视口主题")
                command["proof"] = {"runId": args.run, "screenId": args.screen, "slot": args.slot}
        receipt = send(command, endpoint="/feedback")
        result = receipt.get("result") or {}
        if result.get("id") != args.feedback_id or any(result.get(key) != command[key] for key in ("type", "designId")):
            die("CDS 返回的反馈处理回执与本次操作不符")
        ok(receipt)

    if action in ("answer", "judge", "return-question", "reask", "versus", "question"):
        command = {"type": "acceptance." + ("return" if action == "return-question" else action), "designId": args.id}
        if action == "question":
            value = read_input(args.file)
            required = {"title", "path", "action", "expected"}
            allowed = required | {"scenarioId", "screenId", "ruleId", "steps"}
            if not isinstance(value, dict) or not required <= set(value) <= allowed:
                die("检查项文件须包含 title、path、action 和 expected，以及适用的原型试查步骤")
            command.update(version=args.version, method=args.method, **value)
        else:
            command["runId"] = args.run
            if action != "answer":
                command["itemId"] = args.item
            if action == "answer" and args.item:
                command["items"] = args.item
            elif action == "judge":
                command.update(state=args.state, actual=args.reason)
            elif action == "return-question":
                command["reason"] = args.reason
            elif action == "reask":
                command["note"] = args.reason
            elif action == "versus":
                command["versus"] = args.versus
        receipt = send(command)
        result = receipt.get("result") or {}
        if any(result.get(key) != command[key] for key in ("type", "designId", "runId", "version") if key in command):
            die("CDS 返回的检查项回执与本次操作不符")
        ok(receipt)

    if action in ("coverage", "regress", "known-create"):
        if workspace.get("permissions", {}).get("visual") is not True:
            die("缺少本项目验收回填权限。先复用已获准的项目协作身份，无法回填时保留证据，由有权成员接续。")
        required, optional = {
            "coverage": ({"dimension", "ruleIds"}, {"risk", "reason"}),
            "regress": ({"issueId", "status", "evidence"}, set()),
            "known-create": ({"problem", "how", "check", "sources", "screenIds"}, set()),
        }[action]
        record = read_input(args.file)
        if not isinstance(record, dict) or not required <= set(record) <= required | optional:
            die("验收 JSON 必须使用当前命令的字段，运行、提交和请求编号从命令参数填写")
        command = {"type": "known.create" if action == "known-create" else f"acceptance.{action}",
                   "designId": args.id, **record}
        if action != "known-create":
            command.update(runId=args.run, commit=args.commit)
        receipt = send(command, use_flag=bool(args.request_id))
        result = receipt.get("result")
        if (not isinstance(result, dict) or not isinstance(result.get("id"), str) or not result["id"]
                or any(result.get(field) != command.get(field) for field in ("type", "designId", "runId"))
                or (action == "coverage" and result["id"] != record["dimension"])
                or (action == "regress" and result["id"] != record["issueId"])):
            die("CDS 返回的验收回执与当前运行或记录不符")
        ok(receipt)

    if action in ("flow", "smoke"):
        if workspace.get("permissions", {}).get("visual") is not True:
            die("缺少本项目验收回填权限。先复用已获准的项目协作身份，无法回填时保留证据，由有权成员接续。")
        record = read_input(args.file)
        if not isinstance(record, dict) or not isinstance(record.get("id"), str) or not record["id"].strip():
            die("请提供带验收编号 id 的 JSON 记录")
        command = {"type": f"acceptance.{action}", "designId": args.id, "runId": args.run,
                   "commit": args.commit, action: record}
        receipt = send(command, use_flag=bool(args.request_id))
        result = receipt.get("result") or {}
        if result.get("id") != record["id"] or any(result.get(field) != command[field] for field in ("type", "designId", "runId")):
            die("CDS 返回的验收回执与当前运行或结果不符")
        ok(receipt)

    if action in ("capture", "recheck"):
        permission = workspace.get("permissions", {})
        if not (permission.get("visual") or (action == "recheck" and permission.get("programRecheck"))):
            die("当前凭据没有所需验收权限，请使用实施授权或设计复验授权")
        command = {"type": f"acceptance.{action}", "designId": args.id, "runId": args.run,
                   "screenId": args.screen, "slot": args.slot}
        request_id = args.request_id or hashlib.sha256(json.dumps([project, command], sort_keys=True).encode()).hexdigest()
        endpoint = "/commands" if action == "capture" else "/acceptance/recheck"
        receipt = request("POST", endpoint, {**command, "requestId": request_id}, retry_id=request_id)
        result = receipt.get("result") or {}
        if any(result.get(field) != value for field, value in command.items()):
            die("CDS 返回的程序取证回执与当前运行或画面不符")
        ok(receipt)

    if action == "visual":
        if workspace.get("permissions", {}).get("visual") is not True:
            die("当前凭据没有验收回填权限，请使用项目实现授权或以有权项目成员登录")
        if bool(args.implementation) != bool(args.path):
            die("实拍 --implementation 和预览内实现地址 --path 须一起提交")
        checks = read_input(args.file)
        if not isinstance(checks, dict):
            die("请提供以 V-01 至 V-10 为键的检查结果 JSON 对象")
        command = {"type": "acceptance.visual", "designId": args.id, "runId": args.run, "commit": args.commit,
                   "screenId": args.screen, "slot": args.slot, "checks": checks}
        if args.implementation:
            viewport, theme = args.slot.split("-", 1)
            width, height = (1280, 800) if viewport == "desktop" else (375, 812)
            command.update(image=read_design_png(args.implementation), measured={"width": width, "height": height,
                           "theme": theme, "path": args.path})
        if args.reference:
            command["referenceImage"] = read_design_png(args.reference)
        receipt = send(command, use_flag=bool(args.request_id))
        result = receipt.get("result") or {}
        if any(result.get(field) != command[field] for field in ("type", "designId", "runId", "screenId", "slot")):
            die("CDS 返回的逐画面对照回执与当前运行或画面不符")
        ok(receipt)

    command = {"designId": args.id}
    if action == "request-review":
        command.update(type="design.review", reviewerIds=sorted(set(args.reviewer)))
    elif action == "sign":
        command.update(type="acceptance.sign", runId=args.run)
    elif action == "accept":
        command.update(type="acceptance.start", version=args.version or design.get("frozen"))
        if args.scope:
            command["scope"] = args.scope
        if args.installed:
            command["target"] = "installed"
        else:
            command["pullRequest"] = args.pr or design.get("pullRequest")
        if args.commit:
            command["commit"] = args.commit
        started = send(command)
        if args.installed:
            result = started.get("result")
            if not isinstance(result, dict) or result.get("type") != command["type"] or result.get("designId") != args.id or not result.get("runId"):
                die("CDS 返回的主用验收回执与当前稿件不符")
            ok(started)
        if args.start_only:
            ok(started)
        current = next(item for item in request("GET")["designs"] if item["id"] == args.id)
        run = next(item for item in current["runs"] if item["id"] == started["result"]["runId"])
        if run.get("signed") or run.get("taskId"):
            ok(started)
        automation = _design_acceptance_browser(project, versions[run["version"]], run, identity_headers,
            lambda row: send({"type": "acceptance.record", "designId": args.id, "runId": run["id"], "commit": run["commit"], "cells": [row]}, use_flag=False))
        ok({**started, "automation": automation})
    elif action == "record":
        cells = read_input(args.file)
        command.update(type="acceptance.record", runId=args.run, commit=args.commit, cells=cells)
    elif action == "extract":
        framework = next((item for item in frameworks if item["id"] == args.into), None)
        current = framework["versions"][-1] if framework and framework["versions"] else None
        former = current["material"] if current else {}
        source_version = design.get("frozen") if args.version is None else args.version
        version = versions.get(source_version)
        if not version or version["version"] != design.get("frozen"):
            die("请选择要提取的定稿版本")

        def comparable(value: Any) -> Any:
            return value.replace("\r\n", "\n").strip() if isinstance(value, str) else value

        proposed = [key for key, value in version["spec"].items()
                    if value is not None and comparable(former.get(key)) != comparable(value)]
        conflicts = [key for key in proposed if former.get(key) is not None]
        expected_version = current["version"] if current else 0
        if not args.apply:
            ok({"projectId": project, "candidates": proposed, "conflicts": conflicts,
                "sourceVersion": version["version"], "expectedVersion": expected_version,
                "existing": [key for key in version["spec"] if key not in proposed]})
        resolutions = {}
        for value in args.resolve:
            key, _, choice = value.partition("=")
            if key not in conflicts or choice not in ("keep", "adopt") or key in resolutions:
                die("请按每个冲突项指定 --resolve <类别>=keep 或 --resolve <类别>=adopt")
            resolutions[key] = choice
        if (resolutions or args.expected_version is not None) and (args.version is None or args.expected_version is None):
            die("请按候选预览填写 --version 和 --expected-version")
        command.update(type="framework.extract", frameworkId=args.into, version=version["version"], keys=args.apply,
                       expectedVersion=expected_version if args.expected_version is None else args.expected_version)
        if resolutions:
            command["resolutions"] = resolutions
        if args.source_commit:
            command["sourceCommit"] = args.source_commit
        if args.source_path:
            command["sourcePath"] = args.source_path
        if args.title:
            command["title"] = args.title
    else:
        die("不支持的设计操作")
    ok(send(command))


def _infer_board_frame_dimensions(
    fname: str, content: str, explicit_w: int | None, explicit_h: int | None
) -> tuple[int, int]:
    stripped_no_media = re.sub(r"@media[^{]*\{(?:[^{}]|\{[^{}]*\})*\}", "", content, flags=re.I | re.S)
    is_mobile = bool(
        re.search(r"(?:^|[-_. ])(mobile|phone|ios|android|miniapp|h5|375x812|390x844)(?:$|[-_. ])", fname, flags=re.I)
        or re.search(r'data-viewport\s*=\s*["\']mobile["\']|<meta[^>]+name=["\']cds-viewport["\'][^>]+content=["\']mobile["\']', content, flags=re.I)
        or re.search(r"<body[^>]*style=[\"'][^\"']*\b(?:max-)?width\s*:\s*(?:375|390|414|430)px\b", content, flags=re.I)
        or re.search(
            r"(?:^|[}\s])(?:html|body|\.mobile[-_a-z0-9]*|\.phone[-_a-z0-9]*)\s*\{[^}]*\b(?:max-)?width\s*:\s*(?:375|390|414|430)px\b",
            stripped_no_media,
            flags=re.I,
        )
    )
    default_w, default_h = (390, 844) if is_mobile else (1280, 800)
    return (explicit_w or default_w, explicit_h or default_h)


def _active_draft_file() -> Path:
    return Path(_workspace_root()) / ".cds" / "active-draft.json"


def _read_active_draft_id(project_id: str) -> str | None:
    for candidate in (_active_draft_file(), Path(".cds") / "active-draft.json"):
        if not candidate.is_file():
            continue
        try:
            data = json.loads(candidate.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        by_proj = data.get("projects")
        if isinstance(by_proj, dict) and isinstance(by_proj.get(project_id), dict):
            bid = str(by_proj[project_id].get("boardId") or "").strip().upper()
            if bid.startswith("BRD-"):
                return bid
    return None


def _save_active_draft_id(project_id: str, board_id: str, topic_key: str | None = None) -> None:
    if not project_id or not board_id:
        return
    path = _active_draft_file()
    try:
        existing = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}
    except (OSError, ValueError):
        existing = {}
    if not isinstance(existing, dict):
        existing = {}
    projects_map = existing.get("projects") if isinstance(existing.get("projects"), dict) else {}
    projects_map[project_id] = {
        "boardId": board_id.strip().upper(),
        **({"topicKey": topic_key} if topic_key else {}),
    }
    existing["projects"] = projects_map
    try:
        root_dir = _workspace_root()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(existing, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        _exclude_local_path(root_dir, ".cds/")
    except OSError:
        pass


def _approval_directory() -> Path:
    """Use per-worktree Git metadata, outside tracked files, even on machines with a read-only HOME."""
    root = Path(_workspace_root())
    if _is_git_workspace(root):
        try:
            location = subprocess.check_output(
                ["git", "-C", str(root), "rev-parse", "--absolute-git-dir"],
                text=True, stderr=subprocess.DEVNULL).strip()
        except (OSError, subprocess.CalledProcessError):
            die("无法核实当前工作区的本机存储位置，未提交申请。", code=2)
        return Path(location) / "cds-approvals"
    return Path(_USER_CREDENTIALS_PATH).parent


def _task_project_from_repository(*, draft: bool = True) -> str:
    """Resolve only a unique repository match. Never guess based on the folder name."""
    repo = _repository_identity(_origin_repository())
    reason = "draft_project_required" if draft else "task_project_required"
    if not repo:
        die("无法从当前仓库确定项目，请确认本次任务所属的项目。", extra={"reason": reason})
    status, result, _ = _request("GET", "/api/projects", follow_redirects=False, fatal_network_errors=False)
    if status != 200 or not isinstance(result, dict) or not isinstance(result.get("projects"), list):
        die("无法核对当前仓库对应的项目，未申请权限。", code=2)
    matches = []
    for item in result["projects"]:
        if not isinstance(item, dict) or not item.get("id") or item.get("mirror"):
            continue
        source = item.get("gitRepoUrl") or ("https://github.com/" + str(item.get("githubRepoFullName") or ""))
        if _repository_identity(str(source)) == repo:
            matches.append(item)
    if len(matches) > 1:
        hint = _cds_self_project_slug_hint(_workspace_root())
        scoped = [p for p in matches if hint and p.get("slug") == hint]
        if len(scoped) == 1:
            matches = scoped
    if len(matches) != 1:
        die("请确认本次任务属于哪个项目，尚未申请权限。", code=2, extra={
            "reason": reason,
            "projects": [{"name": p.get("aliasName") or p.get("name"), "id": p["id"]} for p in matches],
        })
    return str(matches[0]["id"])


class _TaskReceipt:
    """A local, resumable receipt. Never replace the workspace's project credentials."""

    def __init__(self, project: str, args: argparse.Namespace, *, draft: bool = False):
        self.project = project
        self.args = args
        self.draft = draft
        self.kind = "draft" if draft else "task"
        self.host = _cds_base()
        self.key = os.environ.get("AI_ACCESS_KEY", "").strip()
        scope = json.dumps([self.host, project if draft else None, os.path.realpath(_workspace_root())]).encode()
        self.folder = _approval_directory() / ("draft-tasks" if draft else "tasks") / hashlib.sha256(scope).hexdigest()
        self.record: dict[str, Any] = {}

    @property
    def base(self) -> str:
        return f"/api/projects/{urllib.parse.quote(self.project, safe='')}/{self.kind}-access-requests"

    def _read(self, file: Path, *, skip_other_source: bool = False) -> dict[str, Any]:
        try:
            if file.is_symlink():
                raise ValueError()
            data = json.loads(file.read_text(encoding="utf-8"))
            if (not isinstance(data, dict) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", str(data.get("token") or ""))
                    or ("requestId" in data and (not isinstance(data["requestId"], str)
                                                or not re.fullmatch("[a-f0-9]{12}", data["requestId"])))
                    or (self.draft and (not isinstance(data.get("title"), str) or not data["title"]))):
                raise ValueError()
            if data.get("source") != hashlib.sha256(self.key.encode()).hexdigest():
                if skip_other_source:
                    return {}
                raise ValueError()
            return data
        except (ValueError, OSError):
            die("无法核对原工作区和申请身份，已停止操作，未重复申请。", code=2)

    def _save(self, file: Path) -> None:
        try:
            _write_private_json(str(file), self.record)
        except OSError:
            die("未能保存本机的任务进度，已停止操作。请在原工作区继续。", code=3)

    def existing(self, board_id: str) -> bool:
        if not re.fullmatch("BRD-[A-Z0-9]{4,16}", board_id):
            return False
        file = self.folder / (board_id + ".json")
        if not file.exists():
            return False
        self.record = self._read(file)
        if (self.record.get("boardId") != board_id or self.record.get("projectId") != self.project
                or not self.record.get("requestId")):
            die("本机保存的授权与草稿不符，已停止。", code=2)
        return True

    def headers(self) -> dict[str, str]:
        if not self.record:
            return {}
        header = "X-CDS-Draft-Request" if self.draft else "X-CDS-Task-Request"
        return {"X-Poll-Token": self.record["token"], header: self.record["requestId"]}

    def _status(self, finish: bool = False) -> dict[str, Any]:
        req_id = self.record["requestId"]
        status, data, _ = _request(
            "POST" if finish else "GET", self.base + "/" + req_id + ("/finish" if finish else ""),
            extra_headers={"X-Poll-Token": self.record["token"]}, follow_redirects=False, fatal_network_errors=False)
        if (status != 200 or not isinstance(data, dict) or data.get("requestId") != req_id
                or data.get("projectId") != self.project):
            die("暂时无法核对任务授权，请在原工作区继续，系统不会重复申请。", code=3,
                extra={"requestId": req_id, "reason": self.kind + "_status_unconfirmed"})
        if self.draft and data.get("status") in ("cancelled", "expired", "rejected"):
            # A new application may already have replaced the topic file. Never overwrite it.
            try:
                _write_private_json(str(self.folder / (req_id + ".closed")), {"status": data["status"]})
            except OSError:
                print("已确认草稿授权结束，本机状态未保存。下次请按申请编号核对。", file=sys.stderr)
        return data

    def _draft_receipts(self, *, open_only: bool = False) -> list[dict[str, Any]]:
        # The original topic receipt already exists before approval, including on older clients.
        # Board aliases alone miss pending requests. Never search outside this workspace/project.
        records = []
        for path in sorted(self.folder.glob("*.json")):
            if not re.fullmatch("[0-9a-f]{64}", path.stem):
                continue
            item = self._read(path, skip_other_source=True)
            if not item or item.get("projectId") != self.project:
                continue
            req_id = item.get("requestId")
            if open_only and req_id and (self.folder / (req_id + ".closed")).is_file():
                continue
            records.append(item)
        return records

    def check_active(self, board_id: str | None, *, finish: bool) -> None:
        candidates = self._draft_receipts(open_only=True)
        if not candidates and not finish:
            return
        if (len(candidates) == 1 and board_id and self.existing(board_id)
                and candidates[0].get("requestId") == self.record["requestId"]):
            return
        hint = "使用 design draft finish <申请编号>。未结束任何授权。" if finish else "使用明确的 BRD- 草稿编号。未修改任何草稿。"
        die("无法用 active 唯一确定目标。请先按稿名核对，再" + hint, code=2, extra={
            "reason": "draft_target_ambiguous", "projectId": self.project,
            "drafts": [{"taskId": r["requestId"], "title": r["title"], "boardId": r.get("boardId")}
                       for r in candidates if r.get("requestId")],
        })

    def finish(self, target: str) -> None:
        target = target.strip()
        if re.fullmatch("[0-9a-f]{12}", target.lower()):
            found = [r for r in self._draft_receipts() if r.get("requestId") == target.lower()]
            if len(found) != 1:
                die("当前工作区无法唯一核对这笔草稿申请，未结束任何授权。", code=2)
            self.record = found[0]
        elif target.lower() == "active":
            self.check_active(_read_active_draft_id(self.project), finish=True)
        elif not self.existing(target.upper()):
            die("当前工作区没有这份草稿的任务授权。待审草稿请使用申请编号。", code=2)
        status = self._status(finish=True).get("status")
        if status not in ("cancelled", "expired", "rejected"):
            die("尚未确认授权结束，请继续核对原申请。", code=3)
        ok({"projectId": self.project, "taskId": self.record["requestId"], "title": self.record["title"],
            "boardId": self.record.get("boardId"), "status": status})

    def ensure(self, body: dict[str, Any], *, start: bool) -> bool:
        topic = re.sub(r"[\s·|/:：—–-]+", "-", (body.get("topicKey") or body["title"]).strip().lower()).strip("-")[:96]
        file = self.folder / (hashlib.sha256(topic.encode()).hexdigest() + ".json")
        if not file.exists() and not start:
            return False
        if not topic or (set(body) - {"title", "topicKey", "requestId", "sheetTitle", "frames", "arrangeLayout",
                                      "defaultLayout", "dcHtml", "fileName", "zipBase64", "empty", "reuseExisting", "scope"}):
            die("单份草稿申请仅支持按主题新建或续改，不包含改归属、指定编号或强制另建。", code=2)
        body["topicKey"] = topic
        body["title"] = body["title"].strip()
        self._obtain(file, {"title": body["title"], "topicKey": topic}, None, "允许做这份草稿")
        return True

    def start(self, target: dict[str, Any], purpose: str, action: str) -> None:
        digest = hashlib.sha256(json.dumps([self.project, target], sort_keys=True).encode()).hexdigest()
        self._obtain(self.folder / (digest + ".json"), {"target": target}, purpose, action)

    def _obtain(self, file: Path, payload: dict[str, Any], purpose: str | None, action: str) -> None:
        if file.exists() and getattr(self.args, "new_task", False):
            self.record = self._read(file)
            if self.record.get("requestId") and self._status().get("status") in ("cancelled", "rejected", "expired"):
                try:
                    # Retain the last closed receipt, including on Windows where rename cannot overwrite it.
                    file.replace(file.with_suffix(".closed"))
                except OSError:
                    die("无法归档已结束的任务，未发起新申请。请检查工作区的写入权限后重试。", code=3,
                        extra={"reason": "task_archive_failed"})
        if not file.exists():
            # Persist a private nonce before the first POST. Even if its reply is lost,
            # the service can identify a retry independently of the response.
            try:
                file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                with os.fdopen(os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as out:
                    json.dump({"token": secrets.token_urlsafe(32), "source": hashlib.sha256(self.key.encode()).hexdigest(),
                               **payload, "projectId": self.project, "purpose": getattr(self.args, "purpose", None) or purpose}, out)
            except FileExistsError:
                pass
            except OSError:
                die("无法在本机安全保存申请进度，未提交申请。", code=3)
        self.record = self._read(file)
        if not self.draft and (self.record.get("target") != payload["target"]
                               or self.record.get("projectId") != self.project):
            die("本机任务与操作目标不符，已停止。", code=2)
        if self.draft and (self.record.get("projectId") != self.project or self.record.get("topicKey") != payload["topicKey"]):
            die("本机申请与目标项目或草稿主题不符，已停止。", code=2)
        if self.draft and self.record.get("title") != payload["title"]:
            die("该主题已有其他名称的申请，请沿用原草稿名称，新方案用纸张名称区分。", code=2)
        if self.draft and getattr(self.args, "purpose", None) and self.args.purpose != self.record.get("purpose"):
            die("同一主题已使用不同用途申请。请先核对原申请，未更换用途或重复提交。",
                code=2, extra={"reason": "draft_purpose_changed", "taskId": self.record.get("requestId")})
        if not self.record.get("requestId"):
            status, result, _ = _request(
                "POST", self.base, {**payload, "purpose": self.record.get("purpose")},
                extra_headers={"X-Poll-Token": self.record["token"], **_device_headers(self.args)},
                follow_redirects=False, fatal_network_errors=False)
            if (status not in (200, 201) or not isinstance(result, dict) or result.get("projectId") != self.project
                    or not re.fullmatch("[a-f0-9]{12}", str(result.get("requestId") or ""))):
                message = {404: "此站点暂未支持单份草稿申请，未改为申请项目读写权限。",
                           409: "当前主题无法唯一对应一份团队草稿，请核对原草稿。",
                           429: "待审申请已满，请等待管理员处理已有申请。"}.get(status)
                if not self.draft:
                    message = {400: "任务目标或用途有误，未申请其他权限。",
                               403: "当前目标不符合预览或稿件的授权条件，未扩大权限。",
                               404: "站点不支持此任务或未找到目标，请核对站点版本及目标。",
                               409: "服务、版本或原授权已变化，请核对原任务。",
                               429: "待审申请已满，请等待管理员处理已有申请。"}.get(status)
                    if isinstance(result, dict) and result.get("error") == "preview_table_unavailable":
                        message = "这张表没有可复用的预览库授权。未连接数据库，也未申请写权限。"
                die(message or "暂未确认申请是否送达，请在原工作区继续原任务。", code=3,
                    extra={"reason": self.kind + "_request_unconfirmed", "status": status})
            self.record["requestId"] = result["requestId"]
            self._save(file)
        req_id = self.record["requestId"]
        if not self.draft:
            self._save(self.folder / (req_id + ".json"))
        wait = max(0, min(600, getattr(self.args, "approval_wait", 120)))
        deadline = time.monotonic() + wait
        notified = False
        while True:
            result = self._status()
            state = result.get("status")
            if state == "approved":
                if not self.draft:
                    if result.get("target") != payload["target"] or not result.get("expiresAt"):
                        die("审批回执与任务目标不符，已停止。", code=2)
                    self.expires = result["expiresAt"]
                    return
                board_id = str(result.get("boardId") or "")
                if not re.fullmatch("BRD-[A-Z0-9]{4,16}", board_id):
                    die("审批结果缺少草稿目标，已停止写入。", code=2)
                if self.record.get("boardId") and self.record["boardId"] != board_id:
                    die("本次回执与原申请的草稿编号不符，已停止写入。", code=2)
                self.record["boardId"] = board_id
                self._save(file)
                self._save(self.folder / (board_id + ".json"))
                return
            if state != "pending":
                message = {"cancelled": "任务授权已结束或被收回。", "rejected": "管理员已拒绝申请。",
                           "expired": "任务申请或授权已到期。"}.get(state, "无法确认授权状态。")
                die(message + "已停止操作，不会自动重发。", code=2, extra={"reason": state, "requestId": req_id})
            if not notified:
                tip = f"最多等待 {wait} 秒，期间获批自动继续。" if wait else "获批后请在原工作区继续原命令。"
                print(f"申请 {req_id} 等待系统管理员在 CDS 信息中心点击「{action}」。{tip}", file=sys.stderr)
                notified = True
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                die("任务申请仍在等待审批。获批后在原工作区继续同一命令，无需重新申请。", code=3,
                    extra={"reason": self.kind + "_approval_pending", "requestId": req_id,
                           "projectId": self.project, "taskId": req_id,
                           **({"title": self.record["title"]} if self.draft else {"target": payload["target"]})})
            time.sleep(min(2, remaining))

    def summary(self) -> dict[str, Any]:
        return {"taskId": self.record["requestId"], "expiresAt": self.expires}

    def inspect(self, task_id: str, *, finish: bool) -> None:
        if not re.fullmatch(r"[0-9a-f]{12}", task_id):
            die("请使用本次任务的申请编号。", code=2)
        self.record = self._read(self.folder / (task_id + ".json"))
        saved = self.record.get("projectId")
        if (self.record.get("requestId") != task_id or not isinstance(saved, str) or not saved
                or (self.project and self.project != saved) or not isinstance(self.record.get("target"), dict)):
            die("本机任务与项目或申请编号不符，已停止。", code=2)
        self.project = saved
        data = self._status(finish)
        if finish and data.get("status") not in ("cancelled", "expired", "rejected"):
            die("尚未确认授权结束，请继续核对原任务。", code=3)
        ok({"taskId": task_id, "projectId": self.project, "status": data.get("status"),
            "expiresAt": data.get("expiresAt"), "target": self.record["target"]})

    def bind_write(self, method: str, suffix: str, body: Any) -> Path | None:
        if not self.record or not isinstance(body, dict) or getattr(self.args, "request_id", None):
            return None
        content = [self.record["requestId"], method, suffix, {k: v for k, v in body.items() if k != "requestId"}]
        fingerprint = hashlib.sha256(json.dumps(content, sort_keys=True).encode()).hexdigest()
        if not suffix:
            # Creating the task's single board is a stable operation even after a successful delivery.
            body["requestId"] = fingerprint
            return None
        # Only an unconfirmed edit is a retry. After A -> B, restoring A must go
        # through the normal revision check instead of replaying the first receipt.
        file = self.folder / (fingerprint + ".pending")
        try:
            try:
                with os.fdopen(os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as out:
                    out.write(secrets.token_hex(24))
                    out.flush()
                    os.fsync(out.fileno())
            except FileExistsError:
                pass
            if file.is_symlink():
                raise ValueError()
            request_id = file.read_text(encoding="utf-8")
            if not re.fullmatch(r"[a-f0-9]{48}", request_id):
                raise ValueError()
        except (ValueError, OSError):
            die("无法核对本机待确认的草稿写入编号，未提交编辑。", code=3)
        body["requestId"] = request_id
        return file

    @staticmethod
    def confirm_write(file: Path | None, request_id: str) -> None:
        if not file:
            return
        try:
            if not file.is_symlink() and file.read_text(encoding="utf-8") == request_id:
                file.unlink()
        except FileNotFoundError:
            pass
        except OSError:
            die("草稿已保存，但本机写入回执未清理。请先回读原稿。", code=3)


def _uses_initial_key(args: argparse.Namespace) -> bool:
    return (not getattr(args, "as_user", None) and not os.environ.get("CDS_PROJECT_KEY", "").strip()
            and bool(os.environ.get("AI_ACCESS_KEY", "").strip()))


def _initial_task(args: argparse.Namespace, *, branch: str | None = None, project: str = "") -> _TaskReceipt:
    if not _uses_initial_key(args):
        die("此任务使用原工作区的初始接入身份。未切换账号，也未修改现有项目授权。", code=2)
    status, info, _ = _request("GET", "/api/credentials/self-check", follow_redirects=False, fatal_network_errors=False)
    if status != 200 or not isinstance(info, dict) or info.get("kind") != "static" or info.get("status") != "active":
        die("未能确认原接入身份有效，未发起申请。", code=2)
    if getattr(args, "task_action", None) in ("finish", "status"):
        return _TaskReceipt((args.project or "").strip(), args)
    project = (project or args.project or os.environ.get("CDS_PROJECT_ID", "")).strip()
    if not project and branch:
        path = "/api/branches/" + urllib.parse.quote(branch, safe="")
        status, data, _ = _request("GET", path, follow_redirects=False, fatal_network_errors=False)
        found = data.get("branch") if status == 200 and isinstance(data, dict) else None
        if not isinstance(found, dict) or found.get("id") != branch or not found.get("projectId"):
            die("无法核对这条预览分支的所属项目，未提交申请。", code=2)
        project = found["projectId"]
    return _TaskReceipt(project or _task_project_from_repository(draft=False), args)


def _read_approved(task: _TaskReceipt, suffix: str, body: dict[str, Any]) -> dict[str, Any]:
    branch = task.record["target"]["branchId"]
    path = "/api/branches/" + urllib.parse.quote(branch, safe="") + suffix
    status, data, _ = _request("POST", path, body, timeout=60, extra_headers=task.headers(),
                              follow_redirects=False, fatal_network_errors=False)
    if (status != 200 or not isinstance(data, dict) or data.get("projectId") != task.project
            or data.get("branchId") != branch or data.get("masked") is not True):
        die("未能确认目标、授权或脱敏结果。请核对原任务，未自动重发。", code=3,
            extra={**task.summary(), "httpStatus": status})
    return data


def cmd_table_read(args: argparse.Namespace) -> None:
    task = _initial_task(args, branch=args.branch)
    target = {"kind": "table-read", "branchId": args.branch, "resourceId": args.resource,
              "database": args.database, "table": args.table, "minutes": args.minutes}
    task.start(target, "抽查预览表中的样本，核对应用读取的数据。", "允许只读查表")
    path = "/resources/" + urllib.parse.quote(args.resource, safe="") + "/data/sqlserver-sample"
    result = _read_approved(task, path, {"database": args.database, "table": args.table, "limit": args.limit})
    rows, columns = result.get("rows"), result.get("columns")
    if (any(result.get(k) != target[k] for k in ("resourceId", "database", "table"))
            or not isinstance(columns, list) or not isinstance(rows, list) or len(rows) > args.limit
            or any(not isinstance(row, list) or len(row) != len(columns) for row in rows)):
        die("查表回执与批准的表或行数不符，已停止。", code=2)
    ok({**task.summary(), "projectId": task.project, "target": target, "columns": columns, "rows": rows, "masked": True})


def cmd_task(args: argparse.Namespace) -> None:
    _initial_task(args).inspect(args.task_id, finish=args.task_action == "finish")


def _add_task_options(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--purpose", help="向审批人说明具体目标及用途，勿填写凭据或原始数据")
    parser.add_argument("--approval-wait", type=int, default=120, help="等待管理员审批的秒数，默认 120，最多 600")
    parser.add_argument("--new-task", action="store_true", help="原任务结束后明确发起新任务，待审和生效中仍复用")


def cmd_design_board(args: argparse.Namespace) -> None:
    bound = os.environ.get("CDS_PROJECT_ID", "").strip()
    project = (getattr(args, "project", None) or bound).strip()
    initial_key = _uses_initial_key(args)
    if not project and initial_key:
        project = _task_project_from_repository()
    if not project:
        die("请先确认本次设计草稿所属的项目。")
    task = _TaskReceipt(project, args, draft=True) if initial_key else None
    base = "/api/projects/" + urllib.parse.quote(project, safe="") + "/design/boards"
    identity_headers = _human_session_headers(args.as_user) if getattr(args, "as_user", None) else {}

    def resolve_board_id(raw_id: str) -> str:
        cleaned = (raw_id or "").strip()
        if cleaned.lower() == "active":
            remembered = _read_active_draft_id(project)
            if task and sub_action not in ("show", "sheets", "sheet-list", "versions", "pull", "export"):
                task.check_active(remembered, finish=False)
            if not remembered:
                die("当前工作区尚未记录活动草稿，请先运行 design draft create 或传入明确 BRD-XXXX 编号")
            return urllib.parse.quote(remembered, safe="")
        return urllib.parse.quote(cleaned.upper(), safe="")

    def board_request(method: str, suffix: str = "", body: Any = None) -> dict:
        creating = method == "POST" and suffix == "" and sub_action == "create"
        pending_write = None
        if task:
            if creating:
                task.ensure(body, start=False)
            elif suffix.startswith("/"):
                task.existing(suffix.split("/")[1].split("?")[0])
            pending_write = task.bind_write(method, suffix, body)

        def send():
            return _request(method, base + suffix, body, timeout=60,
                            extra_headers=task.headers() if task else identity_headers,
                            follow_redirects=False, fatal_network_errors=False)

        status, result, _ = send()
        if (task and creating and not task.record and status == 403 and isinstance(result, dict)
                and result.get("error") == "design_project_credential_required"):
            task.ensure(body, start=True)
            pending_write = task.bind_write(method, suffix, body)
            status, result, _ = send()
        if task and task.record and method != "GET" and (status == 0 or status >= 500):
            die("本次草稿保存结果尚未确认。请在原工作区沿用相同内容继续，系统将按原写入编号核对。",
                code=3, extra={"reason": "draft_write_unconfirmed", "requestId": body.get("requestId")})
        if not 200 <= status < 300:
            message = result.get("message") if isinstance(result, dict) else None
            if status == 409 and isinstance(result, dict) and result.get("error") in (
                "board_revision_required", "board_revision_conflict", "board_frame_conflict"
            ):
                hint = "请用 design board show 读取画板，合并后用 --expected-revision 提交。" if sub_action == "put-frame" else ""
                die(f"[{result['error']}] {message or '画板冲突'} {hint}".strip(), code=2)
            die(message or "CDS 暂未确认本次自由画板操作，请检查连接与权限", code=2 if 400 <= status < 500 else 3)
        if not isinstance(result, dict) or result.get("projectId") != project:
            die("CDS 返回的自由画板记录不属于当前项目")
        if task and task.record and method != "GET":
            saved = result.get("board") or {}
            board_id = task.record["boardId"]
            if saved.get("id") != board_id:
                die("保存结果与批准的草稿不符，已停止。", code=3)
            verified = board_request("GET", "/" + board_id).get("board") or {}
            if verified.get("id") != board_id or verified.get("revision") != saved.get("revision"):
                die("草稿已写入，最新版本尚未核实。请先回读原稿。", code=3)
            task.confirm_write(pending_write, body.get("requestId", ""))
            result["draftUrl"] = task.host + "/design?" + urllib.parse.urlencode({"project": project, "board": board_id})
            result["taskId"] = task.record["requestId"]
            result["verified"] = True
        return result

    def read_text_file(path_str: str, limit: int = 2 * 1024 * 1024) -> tuple[str, str]:
        target = Path(path_str)
        try:
            raw = target.read_bytes()
        except OSError:
            die(f"无法读取文件 {path_str}")
        if len(raw) > limit:
            die(f"文件 {target.name} 超过 2 MiB 限制")
        try:
            return target.name, raw.decode("utf-8")
        except UnicodeDecodeError:
            die(f"文件 {target.name} 须为 UTF-8 编码 HTML")

    def board_mcp_call(tool_name: str, arguments: dict[str, Any] | None = None) -> dict[str, Any]:
        mcp_path = "/api/projects/" + urllib.parse.quote(project, safe="") + "/design/boards-mcp"
        rpc_req = {
            "jsonrpc": "2.0",
            "id": secrets.token_hex(6),
            "method": "tools/call",
            "params": {"name": tool_name, "arguments": arguments or {}},
        }
        status, rpc_res, _ = _request(
            "POST",
            mcp_path,
            rpc_req,
            timeout=60,
            extra_headers=identity_headers,
            follow_redirects=False,
            fatal_network_errors=False,
        )
        if not 200 <= status < 300 or not isinstance(rpc_res, dict):
            msg = rpc_res.get("message") if isinstance(rpc_res, dict) else None
            die(msg or f"CDS 画板框架接口返回 HTTP {status}", code=2 if 400 <= status < 500 else 3)
        if isinstance(rpc_res.get("error"), dict):
            die(str(rpc_res["error"].get("message") or "CDS 画板框架调用失败"), code=2)
        res_obj = rpc_res.get("result") if isinstance(rpc_res.get("result"), dict) else {}
        content_list = res_obj.get("content") if isinstance(res_obj.get("content"), list) else []
        first_text = content_list[0].get("text") if content_list and isinstance(content_list[0], dict) else ""
        if res_obj.get("isError"):
            die(str(first_text or "CDS 画板框架工具执行失败"), code=2)
        try:
            parsed = json.loads(first_text) if isinstance(first_text, str) and first_text.strip() else {}
        except ValueError:
            die("CDS 画板框架工具返回了非 JSON 结果", code=3)
        return parsed if isinstance(parsed, dict) else {"result": parsed}

    sub_action = args.board_action
    if sub_action == "finish":
        if not task:
            die("当前操作未使用单份草稿任务授权。", code=2)
        task.finish(args.id)
    if sub_action == "sheet":
        sub_action = f"sheet-{args.sheet_action}"

    def unique_frame_code(stem: str, idx: int, used_codes: set[str]) -> str:
        cleaned_stem = re.sub(r"[^A-Za-z0-9_-]", "-", stem).strip("-")
        base_code = (
            cleaned_stem[:32]
            if cleaned_stem and re.match(r"^[A-Za-z0-9]", cleaned_stem)
            else f"{idx + 1:02d}"
        )
        candidate = base_code
        suffix = 2
        while candidate.lower() in used_codes:
            tail = f"-{suffix}"
            candidate = f"{base_code[: max(1, 32 - len(tail))].rstrip('-')}{tail}"
            suffix += 1
        used_codes.add(candidate.lower())
        return candidate

    def compact_board_payload(res_obj: dict[str, Any], *, keep_active_html: bool = False) -> dict[str, Any]:
        if getattr(args, "full", False) or getattr(args, "all_sheets", False):
            return res_obj
        board_obj = res_obj.get("board")
        if not isinstance(board_obj, dict):
            return res_obj
        slim_board = dict(board_obj)
        slim_board.pop("sheets", None)
        if not keep_active_html and isinstance(slim_board.get("frames"), list):
            slim_frames = []
            for f in slim_board["frames"]:
                if isinstance(f, dict) and "html" in f:
                    fc = dict(f)
                    raw_html = fc.pop("html", "")
                    fc["htmlLength"] = len(raw_html) if isinstance(raw_html, str) else 0
                    slim_frames.append(fc)
                else:
                    slim_frames.append(f)
            slim_board["frames"] = slim_frames
        out = dict(res_obj)
        out["board"] = slim_board
        return out
    if sub_action == "frameworks":
        res = board_mcp_call("cds_framework_list")
        if _HUMAN:
            for fw in res.get("frameworks") or []:
                print(f"{fw.get('id')}\tV{fw.get('adoptedVersion') or fw.get('latestVersion') or 1}\t{fw.get('activeTier')}\t{fw.get('displayTitle')}")
            return
        ok(res)

    if sub_action == "template":
        t_args: dict[str, Any] = {"target": getattr(args, "target", "all") or "all"}
        if getattr(args, "framework", None):
            t_args["frameworkId"] = args.framework.strip().upper()
        if getattr(args, "title", None):
            t_args["featureTitle"] = args.title.strip()
        if getattr(args, "subtitle", None):
            t_args["featureSubtitle"] = args.subtitle.strip()
        if getattr(args, "slug", None):
            t_args["featureSlug"] = args.slug.strip()
        if getattr(args, "route", None):
            t_args["featureRoute"] = args.route.strip()
        if getattr(args, "nav_key", None):
            t_args["navActiveKey"] = args.nav_key.strip()
        res = board_mcp_call("cds_framework_get_template", t_args)
        out_path = getattr(args, "out", None)
        if out_path:
            dest = Path(out_path)
            dest.parent.mkdir(parents=True, exist_ok=True)
            cf = res.get("codeFramework") if isinstance(res.get("codeFramework"), dict) else {}
            lower_out = dest.name.lower()
            if lower_out.endswith(".tsx") or t_args["target"] == "react-tsx":
                text_out = str(cf.get("reactPageTemplateTsx") or "")
            elif lower_out.endswith(".css"):
                text_out = str(cf.get("tokensCss") or "")
            elif lower_out.endswith(".json"):
                text_out = json.dumps(res, ensure_ascii=False, indent=2)
            else:
                text_out = str(cf.get("htmlPrototypeTemplate") or "")
            raw_out = text_out.encode("utf-8")
            dest.write_bytes(raw_out)
            ok({
                "projectId": project,
                "frameworkId": res.get("frameworkId"),
                "activeTier": res.get("activeTier"),
                "savedTo": str(dest),
                "bytes": len(raw_out),
            })
        ok(res)

    if sub_action == "validate":
        fname, source_text = read_text_file(args.file)
        v_args: dict[str, Any] = {
            "strict": bool(getattr(args, "strict", False)),
        }
        if getattr(args, "framework", None):
            v_args["frameworkId"] = args.framework.strip().upper()
        if getattr(args, "tier", None):
            v_args["tier"] = args.tier.strip()
        lower_name = fname.lower()
        if lower_name.endswith((".tsx", ".jsx", ".ts")):
            v_args["tsx"] = source_text
        elif lower_name.endswith(".css"):
            v_args["css"] = source_text
        else:
            v_args["html"] = source_text
        res = board_mcp_call("cds_framework_validate", v_args)
        if not res.get("passed"):
            die(
                str(res.get("summary") or "框架合规门禁未通过"),
                code=2,
                extra={"validation": res},
            )
        ok(res)

    if sub_action == "list":
        res = board_request("GET", "?view=summary" if getattr(args, "summary", False) else "")
        if _HUMAN:
            rows = res.get("boards") or []
            if not rows:
                print(f"项目 {project} 当前没有设计草稿。")
            for item in rows:
                sc = item.get("sheetCount") or 1
                tf = item.get("totalFrameCount") or len(item.get("frames") or [])
                print(f"{item.get('id')}\t{sc} 张纸 · {tf} 屏\t{item.get('updatedAt', '')[:19]}\t{item.get('title')}")
            return
        ok(res)

    if sub_action == "show":
        board_id = resolve_board_id(args.id)
        q_params: dict[str, str] = {}
        if getattr(args, "version", None):
            q_params["version"] = str(int(args.version))
        if getattr(args, "sheet", None):
            q_params["sheet"] = args.sheet.strip()
        qs = ("?" + urllib.parse.urlencode(q_params)) if q_params else ""
        res = board_request("GET", f"/{board_id}{qs}")
        ok(compact_board_payload(res, keep_active_html=True))

    if sub_action in ("sheets", "sheet-list"):
        board_id = resolve_board_id(args.id)
        res = board_request("GET", f"/{board_id}/sheets")
        if _HUMAN:
            active_sid = res.get("activeSheetId")
            for s in res.get("sheets") or []:
                mark = "*" if s.get("id") == active_sid else " "
                print(f"{mark} {s.get('order')}. {s.get('id')}\t{s.get('frameCount')} 屏\t{s.get('title')}")
            return
        ok(res)

    if sub_action == "sheet-create":
        board_id = resolve_board_id(args.id)
        req_id = getattr(args, "request_id", None) or secrets.token_hex(16)
        payload: dict[str, Any] = {
            "requestId": req_id,
            "activate": not getattr(args, "no_activate", False),
            **({"title": args.title.strip()} if getattr(args, "title", None) else {}),
            **({"fromSheetId": args.from_sheet.strip()} if getattr(args, "from_sheet", None) else {}),
            **({"defaultLayout": args.layout} if getattr(args, "layout", None) else {}),
            **({"expectedRevision": args.expected_revision} if getattr(args, "expected_revision", None) is not None else {}),
        }
        if getattr(args, "html", None):
            frames = []
            used_codes: set[str] = set()
            for idx, item_path in enumerate(args.html):
                fname, content = read_text_file(item_path)
                stem = re.sub(r"\.(?:dc\.)?html?$", "", fname, flags=re.I)
                code = unique_frame_code(stem, idx, used_codes)
                fw, fh = _infer_board_frame_dimensions(fname, content, args.width, args.height)
                frames.append({
                    "code": code,
                    "order": idx + 1,
                    "title": stem or code,
                    "file": fname,
                    "width": fw,
                    "height": fh,
                    "html": content,
                })
            payload["frames"] = frames
        ok(compact_board_payload(board_request("POST", f"/{board_id}/sheets", payload)))

    if sub_action == "sheet-update":
        board_id = resolve_board_id(args.id)
        sheet_sel = urllib.parse.quote(args.sheet.strip(), safe="")
        req_id = getattr(args, "request_id", None) or secrets.token_hex(16)
        payload = {
            "requestId": req_id,
            **({"title": args.title.strip()} if getattr(args, "title", None) else {}),
            **({"order": args.order} if getattr(args, "order", None) is not None else {}),
            **({"activate": True} if getattr(args, "activate", False) else {}),
            **({"defaultLayout": args.layout} if getattr(args, "layout", None) else {}),
            **({"arrangeLayout": True} if getattr(args, "arrange", False) else {}),
            **({"expectedRevision": args.expected_revision} if getattr(args, "expected_revision", None) is not None else {}),
        }
        ok(compact_board_payload(board_request("PUT", f"/{board_id}/sheets/{sheet_sel}", payload)))

    if sub_action == "sheet-delete":
        board_id = resolve_board_id(args.id)
        sheet_sel = urllib.parse.quote(args.sheet.strip(), safe="")
        req_id = getattr(args, "request_id", None) or secrets.token_hex(16)
        payload = {
            "requestId": req_id,
            **({"expectedRevision": args.expected_revision} if getattr(args, "expected_revision", None) is not None else {}),
        }
        ok(compact_board_payload(board_request("DELETE", f"/{board_id}/sheets/{sheet_sel}", payload)))

    if sub_action == "update":
        board_id = resolve_board_id(args.id)
        req_id = getattr(args, "request_id", None) or secrets.token_hex(16)
        payload = {
            "requestId": req_id,
            **({"title": args.title.strip()} if getattr(args, "title", None) else {}),
            **({"topicKey": args.topic.strip()} if getattr(args, "topic", None) else {}),
            **({"group": None} if getattr(args, "clear_group", False) else ({"group": args.group.strip()} if getattr(args, "group", None) else {})),
            **({"tags": [t.strip() for t in args.tags.split(",") if t.strip()]} if getattr(args, "tags", None) is not None else {}),
            **({"activeSheetId": args.active_sheet.strip()} if getattr(args, "active_sheet", None) else {}),
            **({"defaultLayout": args.layout} if getattr(args, "layout", None) else {}),
            **({"expectedRevision": args.expected_revision} if getattr(args, "expected_revision", None) is not None else {}),
        }
        ok(compact_board_payload(board_request("PUT", f"/{board_id}", payload)))

    if sub_action == "merge":
        board_id = resolve_board_id(args.id)
        source_id = urllib.parse.unquote(resolve_board_id(args.source)).upper()
        req_id = getattr(args, "request_id", None) or secrets.token_hex(16)
        payload = {
            "requestId": req_id,
            "sourceBoardId": source_id,
            "deleteSource": bool(getattr(args, "delete_source", False)),
            "activate": not getattr(args, "no_activate", False),
        }
        ok(compact_board_payload(board_request("POST", f"/{board_id}/merge", payload)))

    if sub_action == "versions":
        board_id = resolve_board_id(args.id)
        plain_id = urllib.parse.unquote(board_id).upper()
        res = board_request("GET", f"/{board_id}/versions")
        if _HUMAN:
            rows = res.get("versions") or []
            if not rows:
                print(f"草稿 {plain_id} 尚未标记任何版本。")
            for v in rows:
                print(f"V{v.get('version')}\tR{v.get('boardRevision')}\t{v.get('frameCount')}屏\t{v.get('createdAt', '')[:19]}\t{v.get('label')}\t{v.get('note') or ''}")
            return
        ok(res)

    if sub_action == "tag-version":
        board_id = resolve_board_id(args.id)
        req_id = getattr(args, "request_id", None) or secrets.token_hex(16)
        payload = {
            "requestId": req_id,
            **({"label": args.label.strip()} if getattr(args, "label", None) else {}),
            **({"note": args.note.strip()} if getattr(args, "note", None) else {}),
            **({"expectedRevision": args.expected_revision} if getattr(args, "expected_revision", None) else {}),
        }
        ok(board_request("POST", f"/{board_id}/versions", payload))

    if sub_action == "rollback":
        board_id = resolve_board_id(args.id)
        if not getattr(args, "version", None) or args.version < 1:
            die("请通过 --version <正整数> 指定要回滚的目标版本号")
        req_id = getattr(args, "request_id", None) or secrets.token_hex(16)
        payload = {
            "requestId": req_id,
            **({"tagVersion": args.tag_version} if getattr(args, "tag_version", None) else {}),
            **({"note": args.note.strip()} if getattr(args, "note", None) else {}),
        }
        ok(board_request("POST", f"/{board_id}/versions/{int(args.version)}/rollback", payload))

    if sub_action == "create":
        req_id = getattr(args, "request_id", None) or secrets.token_hex(16)
        payload: dict[str, Any] = {
            "requestId": req_id,
            "title": args.title,
            "defaultLayout": args.layout,
        }
        if args.id:
            payload["id"] = args.id.strip().upper()
        if args.system or args.module:
            if not (args.system and args.module):
                die("指定归属范围时须同时提供 --system 与 --module")
            payload["scope"] = {"systemId": args.system.strip(), "moduleId": args.module.strip()}
        if args.group:
            payload["group"] = args.group.strip()
        if getattr(args, "visibility", None):
            payload["visibility"] = args.visibility.strip()
        if getattr(args, "owner_id", None):
            payload["ownerId"] = args.owner_id.strip()
        if getattr(args, "owner_label", None):
            payload["ownerLabel"] = args.owner_label.strip()
        if getattr(args, "team_id", None):
            payload["teamId"] = args.team_id.strip()
        if getattr(args, "team_label", None):
            payload["teamLabel"] = args.team_label.strip()
        if getattr(args, "topic", None):
            payload["topicKey"] = args.topic.strip()
        if getattr(args, "sheet_title", None):
            payload["sheetTitle"] = args.sheet_title.strip()
        if getattr(args, "reuse", False):
            payload["reuseExisting"] = True
        if getattr(args, "force_new", False):
            payload["forceNew"] = True
        if getattr(args, "empty", False):
            payload["empty"] = True
        if getattr(args, "tag_version", None):
            payload["tagVersion"] = args.tag_version
        if getattr(args, "version_note", None):
            payload["versionNote"] = args.version_note
        if args.dc_html:
            fname, content = read_text_file(args.dc_html)
            payload["dcHtml"] = content
            payload["fileName"] = fname
        elif args.zip_file:
            raw_zip = Path(args.zip_file).read_bytes()
            if len(raw_zip) > 4 * 1024 * 1024:
                die("导入的 ZIP 包超过 4 MiB 限制")
            payload["zipBase64"] = base64.b64encode(raw_zip).decode("ascii")
        elif args.html:
            frames = []
            used_codes = set()
            for idx, item_path in enumerate(args.html):
                fname, content = read_text_file(item_path)
                stem = re.sub(r"\.(?:dc\.)?html?$", "", fname, flags=re.I)
                code = unique_frame_code(stem, idx, used_codes)
                fw, fh = _infer_board_frame_dimensions(fname, content, args.width, args.height)
                frames.append({
                    "code": code,
                    "order": idx + 1,
                    "title": stem or code,
                    "file": fname,
                    "width": fw,
                    "height": fh,
                    "html": content,
                })
            payload["frames"] = frames
            payload["arrangeLayout"] = True
        created_res = board_request("POST", "", payload)
        created_board = created_res.get("board") if isinstance(created_res.get("board"), dict) else {}
        if created_board.get("id"):
            _save_active_draft_id(project, str(created_board["id"]), getattr(args, "topic", None))
        ok(compact_board_payload(created_res))

    if sub_action == "put-frame":
        board_id = resolve_board_id(args.id)
        req_id = getattr(args, "request_id", None) or secrets.token_hex(16)
        if args.file.lower().endswith(".zip"):
            raw_zip = Path(args.file).read_bytes()
            if len(raw_zip) > 4 * 1024 * 1024:
                die("导入的 ZIP 包超过 4 MiB 限制")
            payload = {"requestId": req_id, "zipBase64": base64.b64encode(raw_zip).decode("ascii")}
        else:
            fname, content = read_text_file(args.file)
            is_dc = fname.lower().endswith(".dc.html") or 'data-artboard-id="' in content
            if is_dc and not args.code:
                payload = {"requestId": req_id, "dcHtml": content, "file": fname}
            else:
                stem = re.sub(r"\.(?:dc\.)?html?$", "", fname, flags=re.I)
                note_obj = {}
                if getattr(args, "definition", None):
                    note_obj["definition"] = args.definition.strip()
                if getattr(args, "approach", None):
                    note_obj["approach"] = args.approach.strip()
                if getattr(args, "tradeoff", None):
                    note_obj["tradeoff"] = args.tradeoff.strip()
                payload = {
                    "requestId": req_id,
                    "file": fname,
                    "html": content,
                    **({"code": args.code.strip()} if args.code else {}),
                    **({"order": args.order} if getattr(args, "order", None) is not None else {}),
                    **({"title": args.title.strip()} if args.title else {"title": stem}),
                    **({"width": args.width} if args.width else {}),
                    **({"height": args.height} if args.height else {}),
                    **({"x": args.x} if args.x is not None else {}),
                    **({"y": args.y} if args.y is not None else {}),
                    **({"compareGroup": args.compare_group.strip()} if getattr(args, "compare_group", None) else {}),
                    **({"compareRole": args.compare_role.strip()} if getattr(args, "compare_role", None) else {}),
                    **({"compareLabel": args.compare_label.strip()} if getattr(args, "compare_label", None) else {}),
                    **({"connectFrom": args.connect_from.strip()} if getattr(args, "connect_from", None) else {}),
                    **({"note": note_obj} if note_obj else {}),
                }
        if getattr(args, "sheet", None):
            payload["sheetId"] = args.sheet.strip()
        if args.expected_revision is not None:
            if args.expected_revision < 1:
                die("--expected-revision 必须是正整数")
            payload["expectedRevision"] = args.expected_revision
        if getattr(args, "base_version", None) is not None:
            if args.base_version < 1:
                die("--base-version 必须是正整数")
            payload["baseVersion"] = args.base_version
        if getattr(args, "tag_version", None):
            payload["tagVersion"] = args.tag_version
        if getattr(args, "version_note", None):
            payload["versionNote"] = args.version_note
        ok(compact_board_payload(board_request("POST", f"/{board_id}/frames", payload)))

    if sub_action == "replace-frames":
        board_id = resolve_board_id(args.id)
        req_id = getattr(args, "request_id", None) or secrets.token_hex(16)
        if not getattr(args, "html", None):
            die("请通过一个或多个 --html <文件路径> 指定完整画框列表")
        frames = []
        used_codes = set()
        for idx, item_path in enumerate(args.html):
            fname, content = read_text_file(item_path)
            stem = re.sub(r"\.(?:dc\.)?html?$", "", fname, flags=re.I)
            code = unique_frame_code(stem, idx, used_codes)
            fw, fh = _infer_board_frame_dimensions(fname, content, args.width, args.height)
            frames.append({
                "code": code,
                "order": idx + 1,
                "title": stem or code,
                "file": fname,
                "width": fw,
                "height": fh,
                "html": content,
            })
        payload = {
            "requestId": req_id,
            "frames": frames,
            **({"sheetId": args.sheet.strip()} if getattr(args, "sheet", None) else {}),
            **({"asNewSheet": True} if getattr(args, "as_new_sheet", False) else {}),
            **({"sheetTitle": args.sheet_title.strip()} if getattr(args, "sheet_title", None) else {}),
            **({"defaultLayout": args.layout} if getattr(args, "layout", None) else {}),
            **({"expectedRevision": args.expected_revision} if getattr(args, "expected_revision", None) is not None else {}),
            **({"tagVersion": args.tag_version} if getattr(args, "tag_version", None) else {}),
            **({"versionNote": args.version_note} if getattr(args, "version_note", None) else {}),
        }
        ok(compact_board_payload(board_request("PUT", f"/{board_id}/frames", payload)))

    if sub_action == "delete-frame":
        board_id = resolve_board_id(args.id)
        frame_sel = urllib.parse.quote(args.frame.strip(), safe="")
        req_id = getattr(args, "request_id", None) or secrets.token_hex(16)
        payload = {
            "requestId": req_id,
            "arrangeLayout": not getattr(args, "keep_positions", False),
            **({"sheetId": args.sheet.strip()} if getattr(args, "sheet", None) else {}),
            **({"expectedRevision": args.expected_revision} if getattr(args, "expected_revision", None) is not None else {}),
            **({"tagVersion": args.tag_version} if getattr(args, "tag_version", None) else {}),
        }
        ok(compact_board_payload(board_request("DELETE", f"/{board_id}/frames/{frame_sel}", payload)))

    if sub_action == "put-note":
        board_id = resolve_board_id(args.id)
        req_id = getattr(args, "request_id", None) or secrets.token_hex(16)
        payload = {
            "requestId": req_id,
            **({"sheetId": args.sheet.strip()} if getattr(args, "sheet", None) else {}),
            **({"expectedRevision": args.expected_revision} if getattr(args, "expected_revision", None) is not None else {}),
        }
        if any(getattr(args, k, None) for k in ("title", "definition", "approach", "tradeoff", "text", "note_id", "frame")):
            payload["note"] = {
                **({"id": args.note_id.strip()} if getattr(args, "note_id", None) else {}),
                "title": (args.title.strip() if getattr(args, "title", None) else "方案说明便签"),
                **({"definition": args.definition.strip()} if getattr(args, "definition", None) else {}),
                **({"approach": args.approach.strip()} if getattr(args, "approach", None) else {}),
                **({"tradeoff": args.tradeoff.strip()} if getattr(args, "tradeoff", None) else {}),
                **({"text": args.text.strip()} if getattr(args, "text", None) else {}),
                **({"linkedFrameId": args.frame.strip()} if getattr(args, "frame", None) else {}),
                **({"color": args.color} if getattr(args, "color", None) else {}),
            }
        if getattr(args, "from_frame", None) and getattr(args, "to_frame", None):
            payload["edge"] = {
                "fromFrameCode": args.from_frame.strip(),
                "toFrameCode": args.to_frame.strip(),
                **({"label": args.edge_label.strip()} if getattr(args, "edge_label", None) else {}),
            }
        ok(compact_board_payload(board_request("POST", f"/{board_id}/notes", payload)))

    if sub_action == "delete-note":
        board_id = resolve_board_id(args.id)
        has_edge = bool(getattr(args, "edge", None))
        has_note = bool(getattr(args, "note", None))
        if not has_edge and not has_note:
            die("请通过 --note <便签 ID 或画框代号> 或 --edge <连线 ID> 指定要删除的对象")
        req_id = getattr(args, "request_id", None) or secrets.token_hex(16)
        last_res: dict[str, Any] = {}
        next_expected_rev = getattr(args, "expected_revision", None)
        if has_edge:
            edge_sel = urllib.parse.quote(args.edge.strip(), safe="")
            edge_req_id = f"{req_id}:edge" if has_note else req_id
            edge_payload = {
                "requestId": edge_req_id,
                **({"sheetId": args.sheet.strip()} if getattr(args, "sheet", None) else {}),
                **({"expectedRevision": next_expected_rev} if next_expected_rev is not None else {}),
            }
            last_res = board_request("DELETE", f"/{board_id}/edges/{edge_sel}", edge_payload)
            if next_expected_rev is not None:
                returned_board = last_res.get("board") if isinstance(last_res.get("board"), dict) else {}
                next_expected_rev = returned_board.get("revision") or (next_expected_rev + 1)
        if has_note:
            note_sel = urllib.parse.quote(args.note.strip(), safe="")
            note_payload = {
                "requestId": req_id,
                **({"sheetId": args.sheet.strip()} if getattr(args, "sheet", None) else {}),
                **({"expectedRevision": next_expected_rev} if next_expected_rev is not None else {}),
            }
            last_res = board_request("DELETE", f"/{board_id}/notes/{note_sel}", note_payload)
        ok(compact_board_payload(last_res))
        return

    if sub_action == "decide":
        board_id = resolve_board_id(args.id)
        frame_sel = urllib.parse.quote(args.frame.strip(), safe="")
        req_id = getattr(args, "request_id", None) or secrets.token_hex(16)
        payload = {
            "requestId": req_id,
            "action": args.action,
            **({"sheetId": args.sheet.strip()} if getattr(args, "sheet", None) else {}),
            **({"comment": args.comment.strip()} if getattr(args, "comment", None) else {}),
            **({"designKey": args.design_key.strip()} if getattr(args, "design_key", None) else {}),
            **({"title": args.title.strip()} if getattr(args, "title", None) else {}),
        }
        ok(board_request("POST", f"/{board_id}/frames/{frame_sel}/decide", payload))

    if sub_action == "share":
        board_id = resolve_board_id(args.id)
        req_id = getattr(args, "request_id", None) or secrets.token_hex(16)
        if getattr(args, "revoke", None):
            share_id = urllib.parse.quote(args.revoke.strip().upper(), safe="")
            ok(compact_board_payload(board_request("DELETE", f"/{board_id}/shares/{share_id}?requestId=" + urllib.parse.quote(req_id, safe=""))))
            return
        payload = {
            "requestId": req_id,
            "expiresInHours": args.expires_hours,
            **({"label": args.label.strip()} if getattr(args, "label", None) else {}),
        }
        ok(compact_board_payload(board_request("POST", f"/{board_id}/shares", payload)))
        return

    if sub_action == "mcp-stdio":
        mcp_path = "/api/projects/" + urllib.parse.quote(project, safe="") + "/design/boards-mcp"
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            try:
                rpc_req = json.loads(line)
            except ValueError:
                sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Invalid JSON"}}, ensure_ascii=False) + "\n")
                sys.stdout.flush()
                continue
            status, rpc_res, _ = _request(
                "POST",
                mcp_path,
                rpc_req,
                timeout=60,
                extra_headers=identity_headers,
                follow_redirects=False,
                fatal_network_errors=False,
            )
            if status == 202:
                continue
            if isinstance(rpc_res, (dict, list)):
                sys.stdout.write(json.dumps(rpc_res, ensure_ascii=False) + "\n")
            else:
                sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": rpc_req.get("id") if isinstance(rpc_req, dict) else None, "error": {"code": -32603, "message": f"CDS MCP upstream HTTP {status}"}}, ensure_ascii=False) + "\n")
            sys.stdout.flush()
        return

    if sub_action in ("pull", "export"):
        board_id = resolve_board_id(args.id)
        fmt = getattr(args, "format", "dc-html") if sub_action == "export" else "dc-html"
        query = {"format": fmt}
        handoff = getattr(args, "handoff", None)
        if handoff is not None:
            if handoff < 1 or getattr(args, "frame", None):
                die("请单独指定正整数 --handoff，快照自带选中的画框")
            query = {"handoff": str(handoff)}
        if getattr(args, "frame", None):
            query["frame"] = args.frame.strip()
        if getattr(args, "sheet", None):
            query["sheet"] = args.sheet.strip()
        if getattr(args, "bg", None):
            query["bg"] = args.bg.strip()
        res = board_request("GET", f"/{board_id}/export?" + urllib.parse.urlencode(query))
        resolved_plain_id = urllib.parse.unquote(board_id).upper()
        if handoff is not None:
            try:
                snapshot = json.loads(res.get("content", ""))
            except (ValueError, TypeError):
                snapshot = None
            if (res.get("format") != "handoff" or not isinstance(snapshot, dict)
                    or snapshot.get("revision") != handoff or snapshot.get("boardId") != resolved_plain_id
                    or not isinstance(snapshot.get("frame"), dict)):
                die("未读到指定的画框快照。请核对版本和 CDS 服务端，不能用当前画框代替。")
            res["filename"] = f"{resolved_plain_id}-R{handoff}.json"
        out_path = getattr(args, "out", None)
        if out_path:
            dest = Path(out_path)
            if dest.exists() and dest.is_dir():
                dest = dest / str(res.get("filename") or f"{resolved_plain_id}.{fmt}")
            else:
                dest.parent.mkdir(parents=True, exist_ok=True)
            if res.get("base64"):
                raw_bytes = base64.b64decode(str(res["base64"]))
                dest.write_bytes(raw_bytes)
                byte_len = len(raw_bytes)
            else:
                raw_text = str(res.get("content") or "").encode("utf-8")
                dest.write_bytes(raw_text)
                byte_len = len(raw_text)
            ok({
                "projectId": project,
                "boardId": res.get("boardId"),
                "format": res.get("format"),
                "filename": res.get("filename"),
                "savedTo": str(dest),
                "bytes": byte_len,
            })
        ok(res)

    if sub_action == "visibility":
        board_id = resolve_board_id(args.id)
        current_res = board_request("GET", f"/{board_id}")
        current_board = current_res.get("board") if isinstance(current_res.get("board"), dict) else {}
        req_id = getattr(args, "request_id", None) or secrets.token_hex(16)
        put_payload: dict[str, Any] = {
            "requestId": req_id,
            "expectedRevision": current_board.get("revision") or 1,
            "visibility": args.set,
        }
        if getattr(args, "owner_id", None):
            put_payload["ownerId"] = args.owner_id.strip()
        if getattr(args, "owner_label", None):
            put_payload["ownerLabel"] = args.owner_label.strip()
        if getattr(args, "team_id", None):
            put_payload["teamId"] = args.team_id.strip()
        if getattr(args, "team_label", None):
            put_payload["teamLabel"] = args.team_label.strip()
        ok(board_request("PUT", f"/{board_id}", put_payload))
        return

    if sub_action == "delete":
        board_id = resolve_board_id(args.id)
        req_id = getattr(args, "request_id", None) or secrets.token_hex(16)
        del_res = board_request("DELETE", f"/{board_id}?requestId=" + urllib.parse.quote(req_id, safe=""))
        plain_deleted = urllib.parse.unquote(board_id).upper()
        if _read_active_draft_id(project) == plain_deleted:
            try:
                af = _active_draft_file()
                if af.is_file():
                    data = json.loads(af.read_text(encoding="utf-8"))
                    if isinstance(data, dict) and isinstance(data.get("projects"), dict):
                        data["projects"].pop(project, None)
                        af.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            except (OSError, ValueError):
                pass
        ok(del_res)
        return

    die("不支持的自由画板操作")


def cmd_design_preview(args: argparse.Namespace) -> None:
    from design_preview import serve
    if not 0 <= args.port <= 65535:
        die("端口须为 0–65535")
    try:
        serve(args.dir, args.screen, args.theme, args.port)
    except (OSError, ValueError, TypeError, KeyError) as error:
        die(str(error) if type(error) is ValueError else "无法读取或启动本机预览，请检查稿件目录及监听端口")


def _register_design_parser(sub: Any) -> None:
    design = sub.add_parser("design", help="设计稿件、版本、评论与做法验收").add_subparsers(dest="design_action", required=True)
    preview = design.add_parser("preview", help="在本机按 CDS 真实宿主预览原型")
    preview.set_defaults(func=cmd_design_preview)
    preview.add_argument("--dir", required=True, help="含 design.json 的稿件目录")
    preview.add_argument("--screen", help="画面编号，默认第一张")
    preview.add_argument("--theme", choices=("light", "dark"), default="light")
    preview.add_argument("--port", type=int, default=0, help="环回端口，默认自动选择")

    board = design.add_parser("draft", aliases=["board"], help="设计草稿（一份草稿含多张纸张、多 HTML 2D 画布、框架模板、合规校验、.dc.html / .zip / PNG / PDF / JSON Canvas 1.0 / MCP）")
    board_sub = board.add_subparsers(dest="board_action", required=True)
    draft_action_helps = {
        "list": "列出项目内的设计草稿目录",
        "finish": "按申请编号撤回待审申请或结束临时授权，保留草稿",
        "show": "查看草稿指定纸张的画面、便签与纸张目录摘要",
        "create": "创建设计草稿（传入相同 --topic 自动复用原草稿并新建纸张）",
        "update": "更新草稿标题、主题代号、文件夹、标签或激活纸张",
        "merge": "将另一份重复草稿的全部画面无损并入当前草稿为新纸张",
        "sheets": "列出草稿内的全部纸张目录（同 sheet-list）",
        "sheet-list": "列出草稿内的全部纸张目录",
        "sheet-create": "在同一份草稿内新增一张纸张承载新一轮演进",
        "sheet-update": "重命名、排序、重排或切换激活指定纸张",
        "sheet-delete": "删除指定纸张（草稿至少保留 1 张纸）",
        "put-frame": "向目标纸张新增或按 code 原地覆盖单张 HTML 画框",
        "replace-frames": "整张替换目标纸张画面，或 --as-new-sheet 新建纸张",
        "delete-frame": "从目标纸张删除指定画框及关联便签连线",
        "put-note": "新增或更新方案说明便签与流程箭头连线",
        "delete-note": "删除指定便签或流程连线",
        "decide": "对画框投票、评论、拍板胜出方案或转正式设计需求",
        "share": "签发或吊销免登录只读分享链接",
        "visibility": "兼容保留：设置草稿可见性元数据",
        "pull": "拉取拍板胜出或指定画框 HTML 源码与设计令牌",
        "export": "导出便携 .dc.html / JSON Canvas / W3C DTCG / ZIP / PNG / PDF",
        "delete": "彻底删除整份设计草稿",
        "frameworks": "查询项目设计框架与约束档位",
        "template": "生成符合项目设计框架的 HTML 或 TSX 起步脚手架",
        "validate": "离线校验 HTML/TSX/CSS 是否符合项目设计框架规范",
        "mcp-stdio": "启动草稿本地 stdio MCP 桥接进程",
        "versions": "兼容旧版快照列表（新草稿请统一使用纸张 sheet-*）",
        "tag-version": "兼容旧版标记快照（新草稿请统一使用 sheet-create）",
        "rollback": "兼容旧版回滚快照（新草稿请统一使用纸张切换）",
    }
    sheet_nested = board_sub.add_parser("sheet", help="管理草稿内的纸张（list / create / update / delete）")
    sheet_nested_sub = sheet_nested.add_subparsers(dest="sheet_action", required=True)
    for s_action, s_help in (
        ("list", "列出草稿内的全部纸张目录"),
        ("create", "在同一份草稿内新增一张纸张"),
        ("update", "重命名、排序或切换激活指定纸张"),
        ("delete", "删除指定纸张"),
    ):
        s_parser = sheet_nested_sub.add_parser(s_action, help=s_help)
        s_parser.set_defaults(func=cmd_design_board)
        s_parser.add_argument("--project", help="默认使用当前仓库绑定的项目")
        s_parser.add_argument("--host", help="使用 --workspace-credential 时核对已绑定的 CDS 主机")
        s_parser.add_argument("--as-user", help="由 CDS 成员在交互终端登录后执行")
        s_parser.add_argument("id", help="草稿编号（如 BRD-9F2A，或传 active 自动引用当前工作区最近创建的草稿）")
        if s_action in ("create", "update", "delete"):
            s_parser.add_argument("--request-id")
            s_parser.add_argument("--full", action="store_true", help="回包保留所有画框完整内联 HTML")
        if s_action == "create":
            s_parser.add_argument("--title", help="新页面名称（如 '双栏分屏方案'；留空默认 '纸张 N'，勿加 '纸张 N · ' 前缀）")
            s_parser.add_argument("--from-sheet", help="可选：从已有纸张复制副本")
            s_parser.add_argument("--html", action="append", help="可选：直接推入新纸张的 .html 文件（可重复指定）")
            s_parser.add_argument("--layout", choices=("grid", "compare-2", "grid-4", "autofit", "row", "freeform"), help="排布预设")
            s_parser.add_argument("--width", type=int)
            s_parser.add_argument("--height", type=int)
            s_parser.add_argument("--no-activate", action="store_true", help="创建后不自动切换到新纸张")
            s_parser.add_argument("--expected-revision", type=int)
        if s_action == "update":
            s_parser.add_argument("--sheet", required=True, help="目标纸张 ID、序号或名称")
            s_parser.add_argument("--title", help="新纸张名称")
            s_parser.add_argument("--order", type=int, help="调整纸张顺序（1, 2, 3...）")
            s_parser.add_argument("--activate", action="store_true", help="将该纸张切换为当前激活纸张")
            s_parser.add_argument("--layout", choices=("grid", "compare-2", "grid-4", "autofit", "row", "freeform"))
            s_parser.add_argument("--arrange", action="store_true", help="按排布预设重新对齐该纸张画面")
            s_parser.add_argument("--expected-revision", type=int)
        if s_action == "delete":
            s_parser.add_argument("--sheet", required=True, help="要删除的纸张 ID、序号或名称")
            s_parser.add_argument("--expected-revision", type=int)

    for b_action in ("list", "show", "finish", "create", "update", "merge", "sheets", "sheet-list", "sheet-create", "sheet-update", "sheet-delete", "put-frame", "replace-frames", "delete-frame", "put-note", "delete-note", "versions", "tag-version", "rollback", "decide", "share", "visibility", "pull", "export", "delete", "frameworks", "template", "validate", "mcp-stdio"):
        b_parser = board_sub.add_parser(b_action, help=draft_action_helps.get(b_action))
        b_parser.set_defaults(func=cmd_design_board)
        b_parser.add_argument("--project", help="默认使用当前仓库绑定的项目")
        b_parser.add_argument("--host", help="使用 --workspace-credential 时核对已绑定的 CDS 主机")
        b_parser.add_argument("--as-user", help="由 CDS 成员在交互终端登录后执行")
        if b_action not in ("list", "create", "frameworks", "template", "validate", "mcp-stdio"):
            b_parser.add_argument("id", help="申请编号或草稿编号。仅有一份对应的草稿授权时也可传 active" if b_action == "finish"
                                  else "草稿编号（如 BRD-9F2A，或传 active 自动引用当前工作区最近创建的草稿）")
        if b_action == "show":
            b_parser.add_argument("--sheet", help="可选：指定读取的纸张 ID、序号或标题")
            b_parser.add_argument("--all-sheets", action="store_true", help="同时内联全部纸张的完整 HTML")
            b_parser.add_argument("--version", type=int, help="可选：读取历史兼容版本号快照")
        if b_action == "list":
            b_parser.add_argument("--summary", action="store_true", help="仅读取摘要元数据，省去画框内联 HTML")
        if b_action in ("create", "update", "merge", "sheet-create", "sheet-update", "sheet-delete", "put-frame", "replace-frames", "delete-frame", "put-note", "delete-note", "tag-version", "rollback", "decide", "share", "visibility", "delete"):
            b_parser.add_argument("--request-id")
            b_parser.add_argument("--full", action="store_true", help="回包保留所有画框完整内联 HTML")
        if b_action == "update":
            b_parser.add_argument("--title", help="新草稿标题")
            b_parser.add_argument("--topic", help="设置功能主题归并标识 topicKey")
            b_parser.add_argument("--group", help="移入已有文件夹名")
            b_parser.add_argument("--clear-group", action="store_true", help="移出文件夹回根目录")
            b_parser.add_argument("--tags", help="逗号分隔的草稿标签列表")
            b_parser.add_argument("--active-sheet", help="切换当前激活纸张 ID")
            b_parser.add_argument("--layout", choices=("grid", "compare-2", "grid-4", "autofit", "row", "freeform"))
            b_parser.add_argument("--expected-revision", type=int)
        if b_action == "merge":
            b_parser.add_argument("--from", dest="source", required=True, help="要并入本草稿的来源草稿编号（如 BRD-1EAC59）")
            b_parser.add_argument("--delete-source", action="store_true", help="并入成功后自动删除来源重复草稿")
            b_parser.add_argument("--no-activate", action="store_true", help="并入后保持当前激活纸张不变")
        if b_action == "sheet-create":
            b_parser.add_argument("--title", help="新页面名称（如 '双栏分屏方案'；留空默认 '纸张 N'，勿加 '纸张 N · ' 前缀）")
            b_parser.add_argument("--from-sheet", help="可选：从已有纸张复制副本")
            b_parser.add_argument("--html", action="append", help="可选：直接推入新纸张的 .html 文件（可重复指定）")
            b_parser.add_argument("--layout", choices=("grid", "compare-2", "grid-4", "autofit", "row", "freeform"), help="排布预设")
            b_parser.add_argument("--width", type=int)
            b_parser.add_argument("--height", type=int)
            b_parser.add_argument("--no-activate", action="store_true", help="创建后不自动切换到新纸张")
            b_parser.add_argument("--expected-revision", type=int)
        if b_action == "sheet-update":
            b_parser.add_argument("--sheet", required=True, help="目标纸张 ID、序号或名称")
            b_parser.add_argument("--title", help="新纸张名称")
            b_parser.add_argument("--order", type=int, help="调整纸张顺序（1, 2, 3...）")
            b_parser.add_argument("--activate", action="store_true", help="将该纸张切换为当前激活纸张")
            b_parser.add_argument("--layout", choices=("grid", "compare-2", "grid-4", "autofit", "row", "freeform"))
            b_parser.add_argument("--arrange", action="store_true", help="按排布预设重新对齐该纸张画面")
            b_parser.add_argument("--expected-revision", type=int)
        if b_action == "sheet-delete":
            b_parser.add_argument("--sheet", required=True, help="要删除的纸张 ID、序号或名称")
            b_parser.add_argument("--expected-revision", type=int)
        if b_action == "put-note":
            b_parser.add_argument("--sheet", help="目标纸张 ID（默认当前激活纸张）")
            b_parser.add_argument("--note-id", help="可选：便签 ID（更新已有便签时指定）")
            b_parser.add_argument("--title", help="便签标题")
            b_parser.add_argument("--definition", help="方案定义")
            b_parser.add_argument("--approach", help="实现做法")
            b_parser.add_argument("--tradeoff", help="已知代价与取舍")
            b_parser.add_argument("--text", help="自由文本")
            b_parser.add_argument("--frame", help="绑定的画框代号或 ID")
            b_parser.add_argument("--color", choices=("neutral", "violet", "amber", "emerald"))
            b_parser.add_argument("--from-frame", help="可选流程连线起点画框代号")
            b_parser.add_argument("--to-frame", help="可选流程连线终点画框代号")
            b_parser.add_argument("--edge-label", help="流程连线文字标签")
            b_parser.add_argument("--expected-revision", type=int)
        if b_action == "delete-note":
            b_parser.add_argument("--sheet", help="目标纸张 ID（默认当前激活纸张）")
            b_parser.add_argument("--note", help="要删除的便签 ID 或关联画框代号")
            b_parser.add_argument("--edge", help="要删除的连线 ID")
            b_parser.add_argument("--expected-revision", type=int)
        if b_action == "template":
            b_parser.add_argument("--framework", default="FW-CDS-UI", help="框架编号（FW-CDS-UI / FW-MAP-ADMIN / FW-LLMGW / FW-FIELD-MOBILE）")
            b_parser.add_argument("--title", help="功能标题")
            b_parser.add_argument("--subtitle", help="一句话副标题")
            b_parser.add_argument("--slug", help="英文短横线代号")
            b_parser.add_argument("--route", help="前端路由路径")
            b_parser.add_argument("--nav-key", help="左侧导航激活项 key")
            b_parser.add_argument("--target", choices=("all", "html-prototype", "react-tsx", "prototype-bundle"), default="all")
            b_parser.add_argument("--out", help="可选：直接将模板写入目标 .html / .tsx / .css / .json 文件")
        if b_action == "validate":
            b_parser.add_argument("--framework", default="FW-CDS-UI", help="目标设计框架编号")
            b_parser.add_argument("--file", required=True, help="待校验的 .html / .tsx / .css 源码文件路径")
            b_parser.add_argument("--tier", choices=("strict", "standard", "loose"), help="可选覆盖约束档位")
            b_parser.add_argument("--strict", action="store_true", help="开启零告警严格阻断模式")
        if b_action == "create":
            b_parser.add_argument("--purpose", help="简述为什么要做这份草稿，供管理员判断，不含凭据")
            b_parser.add_argument("--new-task", action="store_true", help="原授权已结束且用户明确委托新任务时，发起一笔新申请")
            b_parser.add_argument("--approval-wait", type=int, default=120, help="等待单份草稿审批的秒数，默认 120，最多 600")
            b_parser.add_argument("--id", help="可选指定草稿编号（如 BRD-9F2A）")
            b_parser.add_argument("--title", required=True, help="设计草稿标题")
            b_parser.add_argument("--topic", help="推荐必填：对话或功能主题代号（相同 topic 自动复用同一份草稿并新增纸张，杜绝重复草稿）")
            b_parser.add_argument("--sheet-title", help="首张纸张（或复用草稿时新增纸张）的名称")
            b_parser.add_argument("--reuse", action="store_true", help="若同作者近期已有同名草稿则自动复用并新增纸张")
            b_parser.add_argument("--force-new", action="store_true", help="显式强制新建独立草稿")
            b_parser.add_argument("--system", help="归属系统编号")
            b_parser.add_argument("--module", help="归属模块编号")
            b_parser.add_argument("--group", help="归属文件夹名（仅限填入项目已有文件夹；禁止智能体擅自制造新文件夹）")
            b_parser.add_argument("--visibility", choices=("personal", "team"), help="兼容保留字段（草稿默认随项目权限共享）")
            b_parser.add_argument("--owner-id", help="可选归属成员编号")
            b_parser.add_argument("--owner-label", help="可选归属成员展示名")
            b_parser.add_argument("--team-id", help="可选团队空间编号")
            b_parser.add_argument("--team-label", help="可选团队空间展示名")
            b_parser.add_argument("--empty", action="store_true", help="创建 0 占位画框的纯净空草稿，随后用 put-frame 推入")
            b_parser.add_argument("--layout", choices=("grid", "compare-2", "grid-4", "autofit", "row", "freeform"), default="grid", help="默认 grid 双排矩阵适配屏幕")
            b_parser.add_argument("--tag-version", nargs="?", const="true", help="历史兼容参数")
            b_parser.add_argument("--version-note", help="历史兼容参数")
            b_parser.add_argument("--dc-html", help="从便携多画框 .dc.html 创建整份草稿")
            b_parser.add_argument("--zip", dest="zip_file", help="从标准多文件草稿 .zip 包创建整份草稿")
            b_parser.add_argument("--html", action="append", help="挂载一个或多个独立 .html 文件（可重复指定）")
            b_parser.add_argument("--width", type=int, help="初始画框宽度")
            b_parser.add_argument("--height", type=int, help="初始画框高度")
        if b_action == "visibility":
            b_parser.add_argument("--set", required=True, choices=("personal", "team"), help="切换画板可见性（personal 个人空间 / team 共享到团队）")
            b_parser.add_argument("--owner-id", help="可选归属成员编号")
            b_parser.add_argument("--owner-label", help="可选归属成员展示名")
            b_parser.add_argument("--team-id", help="可选团队空间编号")
            b_parser.add_argument("--team-label", help="可选团队空间展示名")
        if b_action == "put-frame":
            b_parser.add_argument("--sheet", help="可选：目标纸张 ID（默认写入当前激活纸张）")
            b_parser.add_argument("--file", required=True, help="要推入草稿的 .html / .dc.html / .zip 文件路径")
            b_parser.add_argument("--code", help="屏幕稳定代号（如 01-overview、02-detail 或 plan-a），同屏小改请复用同一 code 原地覆盖")
            b_parser.add_argument("--order", type=int, help="显式规定阅读与适屏排布顺序（正整数 1, 2, 3...）")
            b_parser.add_argument("--expected-revision", type=int, help="编辑前 design draft show 读到的 board.revision，冲突时先合并最新改动")
            b_parser.add_argument("--base-version", type=int, help="历史兼容参数")
            b_parser.add_argument("--tag-version", nargs="?", const="true", help="历史兼容参数")
            b_parser.add_argument("--version-note", help="历史兼容参数")
            b_parser.add_argument("--title", help="画框标题")
            b_parser.add_argument("--width", type=int)
            b_parser.add_argument("--height", type=int)
            b_parser.add_argument("--x", type=int)
            b_parser.add_argument("--y", type=int)
            b_parser.add_argument("--definition", help="画框上方方案便签：定义")
            b_parser.add_argument("--approach", help="画框上方方案便签：做法")
            b_parser.add_argument("--tradeoff", help="画框上方方案便签：代价")
            b_parser.add_argument("--compare-group", help="可选：新旧对照分组标识（同组 before/after 自动启用草稿顶栏一键卷帘滑动针对比，如 home、cards；建议同组保持相同 width×height 与同等取景尺度，避免一边局部放大、一边整页全屏造成卷帘错愕）")
            b_parser.add_argument("--compare-role", choices=("before", "after"), help="可选：对照关系角色（before 旧版现状 / after 新版改造）")
            b_parser.add_argument("--compare-label", help="可选：对照场景中文标题（显示于卷帘对比顶栏与底部组切换条）")
            b_parser.add_argument("--connect-from", help="从哪张画框代号拉出一条流程箭头连线")
        if b_action == "replace-frames":
            b_parser.add_argument("--sheet", help="可选：目标纸张 ID（默认当前激活纸张）")
            b_parser.add_argument("--as-new-sheet", action="store_true", help="保留原纸张不变，直接新增一张新纸张承载这组画面")
            b_parser.add_argument("--sheet-title", help="纸张名称")
            b_parser.add_argument("--html", action="append", required=True, help="按顺序传入全部 .html 文件（可重复指定）")
            b_parser.add_argument("--layout", choices=("grid", "compare-2", "grid-4", "autofit", "row", "freeform"), help="可选：排布预设（grid 双排矩阵 / row 一行并排 / freeform 适屏顺序铺满）")
            b_parser.add_argument("--width", type=int, help="画框宽度（桌面默认 1280，移动 9:16 推荐 390）")
            b_parser.add_argument("--height", type=int, help="画框高度（桌面默认 800，移动 9:16 推荐 844）")
            b_parser.add_argument("--expected-revision", type=int, help="可选乐观锁修订号")
            b_parser.add_argument("--tag-version", nargs="?", const="true", help="历史兼容参数")
            b_parser.add_argument("--version-note", help="历史兼容参数")
        if b_action == "delete-frame":
            b_parser.add_argument("--sheet", help="可选：目标纸张 ID")
            b_parser.add_argument("--frame", required=True, help="要移除的画框代号或 ID")
            b_parser.add_argument("--keep-positions", action="store_true", help="移除后保持其余画框原坐标不重排")
            b_parser.add_argument("--expected-revision", type=int, help="可选乐观锁修订号")
            b_parser.add_argument("--tag-version", nargs="?", const="true", help="历史兼容参数")
        if b_action == "tag-version":
            b_parser.add_argument("--label", help="版本标签（如 'V1 初稿'，省略则自动生成 V1/V2）")
            b_parser.add_argument("--note", help="版本备注说明")
            b_parser.add_argument("--expected-revision", type=int, help="可选乐观锁修订号")
        if b_action == "rollback":
            b_parser.add_argument("--version", type=int, required=True, help="要回滚到的目标版本号（如 1 表示回滚到 V1）")
            b_parser.add_argument("--tag-version", nargs="?", const="true", help="可选：回滚后同步打一个新版本标签")
            b_parser.add_argument("--note", help="可选：回滚说明")
        if b_action == "decide":
            b_parser.add_argument("--sheet", help="可选：目标纸张 ID")
            b_parser.add_argument("--frame", required=True, help="目标画框代号或 ID（如 01-overview）")
            b_parser.add_argument("--action", choices=("vote", "comment", "select-winner", "promote-requirement"), default="vote")
            b_parser.add_argument("--comment", help="评审一句话简评")
            b_parser.add_argument("--design-key", help="转正式设计稿需求时的 designKey（格式 module/draft）")
            b_parser.add_argument("--title", help="转正式设计稿需求时的需求标题")
        if b_action == "share":
            b_parser.add_argument("--expires-hours", type=int, default=168, help="免登录只读分享有效小时数（默认 168=7天）")
            b_parser.add_argument("--label", help="分享用途备注")
            b_parser.add_argument("--revoke", help="要吊销的分享编号 BSH-XXXX")
        if b_action == "pull":
            b_parser.add_argument("--handoff", type=int, help="按正式需求中的快照序号拉取当时的源码、便签和完整微调 JSON")
        if b_action in ("pull", "export"):
            b_parser.add_argument("--sheet", help="可选：指定导出哪张纸张")
            b_parser.add_argument("--frame", help="可选指定拉取单张画框的代号或 ID（如 01-overview）")
            b_parser.add_argument("--out", help="输出文件路径或目录")
        if b_action == "export":
            b_parser.add_argument("--format", choices=("dc-html", "canvas", "tokens", "zip", "png", "pdf"), default="dc-html")
            b_parser.add_argument("--bg", choices=("dots", "solid"), default="dots", help="PNG 导出背景")

    framework = sub.add_parser("framework", help="项目设计框架").add_subparsers(dest="design_action", required=True)
    for routes, actions in ((design, ("archive", "set-parent", "records", "record-append", "intake", "delivery", "handoff", "brief-reply", "brief-claim", "brief-release", "feedback", "inbox", "feedback-assignees", "feedback-create", "feedback-reply", "feedback-stage", "feedback-resolve", "attach-evidence", "publish", "list", "reviewers", "request-review", "comments", "diff", "accept", "record", "visual", "capture", "recheck", "flow", "smoke", "coverage", "regress", "known-create", "result", "freeze", "unfreeze", "start-upgrade", "switch-upgrade", "cancel-upgrade", "bind", "sign", "scaffold", "extract", "enable-method", "disable-method", "answer", "judge", "return-question", "reask", "versus", "question", "turn-start", "turn-finish", "turn-assign", "control", "control-accept", "control-beat", "control-extend", "control-give", "control-finish", "control-reclaim")),
                            (framework, ("show", "list", "publish", "import"))):
        for action in actions:
            parser = routes.add_parser(action, help="发布项目框架版本" if action == "publish" and routes is framework else None)
            parser.set_defaults(func=cmd_design_workspace)
            parser.add_argument("--project", help="默认使用当前仓库绑定的项目")
            parser.add_argument("--host", help="使用 --workspace-credential 时核对已绑定的 CDS 主机")
            parser.add_argument("--as-user", help="由 CDS 成员在交互终端登录后执行")
            if action not in ("intake", "list", "publish", "reviewers", "scaffold", "inbox", "feedback-assignees", "control") or (routes is framework and action == "publish"):
                parser.add_argument("id")
            if action == "set-parent":
                choice = parser.add_mutually_exclusive_group(required=True)
                choice.add_argument("--parent", help="同项目主稿编号，传入原有稿件")
                choice.add_argument("--clear", action="store_true", help="只解除当前关联")
                parser.add_argument("--expected-revision", required=True, type=int, help="接入清单 parentLink.revision，首次为 0")
                parser.add_argument("--expected-version", required=True, type=int, help="专项稿的 latestVersion")
                parser.add_argument("--request-id")
            if action == "intake":
                parser.add_argument("--check-default", nargs=2, metavar=("SYSTEM_ID", "FRAMEWORK_ID"),
                                    help="只读核对系统默认框架，首次采用且系统未绑定时给出确认提示")
            if action == "control":
                parser.add_argument("id", nargs="?", help="稿件编号；不填列出全部交接和各智能体最近动静")
            if action.startswith("control-"):
                parser.add_argument("--request-id")
                parser.add_argument("--control-id", help="控制权编号，默认用本工作区收到的那个或当前编号")
                if action == "control-accept":
                    parser.add_argument("--doing", help="一句话写清在做什么，默认用对方交代的；没人交给你、自己开始时必填")
                    parser.add_argument("--expect", help="预计用时，如 90m、2h、2h30m；智能体默认 2 小时，人默认 2 天")
                if action in ("control-accept", "control-give"):
                    parser.add_argument("--feedback-id", help="这一手对应的反馈；收到时同时开始处理它")
                if action in ("control-give", "control-reclaim"):
                    parser.add_argument("--to", required=action == "control-give", help="接手人编号，从 design feedback-assignees 回读；收回时不填就先回到自己手上")
                if action in ("control-give", "control-finish", "control-reclaim"):
                    parser.add_argument("--note", required=action != "control-finish", help="要对方做什么、做完了什么，或收回原因")
            if action in ("publish", "request-review", "accept", "record", "visual", "capture", "recheck", "flow", "smoke", "coverage", "regress", "known-create", "freeze", "unfreeze", "start-upgrade", "switch-upgrade", "cancel-upgrade", "bind", "sign", "extract", "import"):
                parser.add_argument("--request-id")
            if action == "records":
                parser.add_argument("--topic", help="只读指定事件及其直接关联")
            if action == "record-append":
                parser.add_argument("--file", required=True, help="事实与直接引用的 JSON 文件。提议和回复可用 itemIds 关联本目标的验收项，责任与结果由 CDS 回读")
            if action == "archive":
                parser.add_argument("--screen-id", help="查看单个画面的保留项、同页取舍、问题和证据")
            if action in ("handoff", "delivery", "archive"):
                parser.add_argument("--version", required=True, type=int, help="已发布的稿件版本")
            if action == "delivery":
                parser.add_argument("--file", help="按固定交付索引回读当版的包内文本路径")
                parser.add_argument("--out", help="把整版交付取回到这个新目录，逐个文件核对校验值")
            if action == "handoff":
                parser.add_argument("--run", action="store_true", help="启动检查或重试未通过场景，默认只回读")
                parser.add_argument("--request-id")
            if action in ("enable-method", "disable-method"):
                parser.add_argument("--request-id")
                parser.add_argument("--version", type=int, required=True, help="当前实施基线")
                parser.add_argument("--method", required=True, help="验收手段编号")
                if action == "disable-method":
                    parser.add_argument("--reason", required=True, help="停用理由")
            if action in ("brief-reply", "brief-claim", "brief-release"):
                parser.add_argument("--request-id")
                parser.add_argument("--expected-version", type=int, required=True, help="接入清单中的 planVersion")
                if action == "brief-reply":
                    parser.add_argument("--body", required=True, help="对该已交接需求的回复")
            if action == "feedback":
                parser.add_argument("--version", type=int, help="按版本查看，仍包括前版未关闭的反馈")
            if action in ("feedback-create", "feedback-reply", "feedback-resolve", "feedback-stage"):
                parser.add_argument("--request-id")
                parser.add_argument("--body", required=True)
                if action == "feedback-create":
                    parser.add_argument("--version", type=int, required=True)
                    parser.add_argument("--category", choices=("reuse", "implementation", "gap", "constraint", "acceptance"), required=True)
                    parser.add_argument("--title", required=True)
                    parser.add_argument("--screen")
                    parser.add_argument("--file-path")
                    parser.add_argument("--evidence", action="append")
                    parser.add_argument("--handler-id", help="从 design feedback-assignees 回读的交接方")
                    parser.add_argument("--confirmer-id", help="智能体发起交接时指定的同项目真人确认人")
                else:
                    parser.add_argument("--feedback-id", required=True)
                if action in ("feedback-create", "feedback-reply"):
                    _add_task_options(parser)
                if action == "feedback-reply":
                    parser.add_argument("--version", type=int, help="任务授权所需的原反馈稿件版本")
                    parser.add_argument("--revision", type=int, help="由此回复发布的稿件版本")
                    parser.add_argument("--supplement", action="store_true", help="为旧反馈补写诉求和完成标准")
                    parser.add_argument("--message-file", help="本次回复的结构化类型字段 JSON")
                if action == "feedback-resolve":
                    parser.add_argument("--decision", choices=("close", "reopen"), required=True)
                if action == "feedback-stage":
                    parser.add_argument("--action", choices=("take", "deliver", "confirm", "return"), required=True)
                    parser.add_argument("--expected-stage", choices=("raised", "working", "review", "returned", "done"), required=True)
                    parser.add_argument("--run")
                    parser.add_argument("--screen")
                    parser.add_argument("--slot", choices=("desktop-light", "desktop-dark", "phone-light", "phone-dark"))
            if action == "attach-evidence":
                parser.add_argument("--request-id")
                parser.add_argument("--feedback-id", required=True)
                parser.add_argument("--title", required=True)
                parser.add_argument("--file", required=True, help="可附到设计反馈的私有 PNG")
                parser.add_argument("--version", type=int, help="证据所对应的稿件版本")
                parser.add_argument("--screen", help="证据所对应的画面编号")
                parser.add_argument("--slot", choices=("desktop-light", "desktop-dark", "phone-light", "phone-dark"))
            if action == "publish" and routes is design:
                parser.add_argument("id", nargs="?")
                source = parser.add_mutually_exclusive_group(required=True)
                source.add_argument("--dir")
                source.add_argument("--zip")
                parser.add_argument("--source-commit")
                parser.add_argument("--source-path", help="稿件的 Git 仓库相对目录")
                parser.add_argument("--private", action="store_true", help="将本地提交中的稿件归档到当前 CDS 项目")
                parser.add_argument("--note")
                parser.add_argument("--intent", choices=("create", "revise"), help="新稿或同稿续版")
                parser.add_argument("--design-key", help="稳定的 module/draft 接入标识")
                parser.add_argument("--expected-version", type=int, help="通过设计接入读取的最新版本")
                parser.add_argument("--resolves", action="append", default=[])
                parser.add_argument("--review", action="store_true")
            if action in ("publish", "request-review"):
                parser.add_argument("--reviewer", action="append", required=action == "request-review",
                                    help="成员 ID，先用 design reviewers 查询，可重复指定")
            if action == "comments":
                parser.add_argument("--open", action="store_true")
            if action == "diff":
                parser.add_argument("left", type=int, nargs="?", help="旧版对比起点")
                parser.add_argument("right", type=int, nargs="?", help="旧版对比终点")
                parser.add_argument("--from", dest="from_version", type=int, help="净变化起点")
                parser.add_argument("--to", dest="to_version", type=int, help="净变化终点")
            if action in ("accept", "extract", "start-upgrade", "switch-upgrade"):
                parser.add_argument("--version", type=int, required=action == "switch-upgrade")
            if action == "accept":
                target = parser.add_mutually_exclusive_group()
                target.add_argument("--pr", type=int)
                target.add_argument("--installed", action="store_true", help="锁定当前主用 CDS 构建，只创建验收运行")
                parser.add_argument("--commit")
                parser.add_argument("--start-only", action="store_true", help="只创建验收运行，后续由人工补充证据")
                parser.add_argument("--scope", choices=("all", "changed"), help="当前轮全部重新查，或复拍后沿用未变化的已通过检查项")
            if action in ("answer", "judge", "return-question", "reask", "versus", "question"):
                parser.add_argument("--request-id")
                if action == "question":
                    parser.add_argument("--version", required=True, type=int)
                    parser.add_argument("--method", required=True)
                    parser.add_argument("--file", required=True)
                else:
                    parser.add_argument("--run", required=True)
                    parser.add_argument("--item", action="append" if action == "answer" else "store",
                                        required=action != "answer")
                if action in ("judge", "return-question", "reask"):
                    parser.add_argument("--reason", required=True)
                if action == "judge":
                    parser.add_argument("--state", choices=("passed", "failed"), required=True)
                if action == "versus":
                    parser.add_argument("--versus", choices=("design", "last", "production"), required=True)
            if action in ("turn-start", "turn-finish", "turn-assign"):
                parser.add_argument("--request-id")
                parser.add_argument("--feedback-id", required=True)
                parser.add_argument("--body", required=action == "turn-finish")
                if action != "turn-assign":
                    parser.add_argument("--turn", required=True, type=int)
                if action != "turn-start":
                    parser.add_argument("--handler-id", required=action == "turn-assign")
                if action == "turn-finish":
                    parser.add_argument("--action", choices=("deliver", "confirm", "return", "verify", "reassign"), required=True)
                    parser.add_argument("--rule")
                    parser.add_argument("--run")
                    parser.add_argument("--screen")
                    parser.add_argument("--slot", choices=("desktop-light", "desktop-dark", "phone-light", "phone-dark"))
            if action in ("record", "visual", "capture", "recheck", "flow", "smoke", "coverage", "regress", "result", "sign"):
                parser.add_argument("--run", required=action != "result")
            if action in ("record", "visual", "flow", "smoke", "coverage", "regress"):
                parser.add_argument("--commit", required=True)
            if action in ("record", "visual", "flow", "smoke", "coverage", "regress", "known-create"):
                parser.add_argument("--file", required=True)
            if action in ("visual", "capture", "recheck"):
                parser.add_argument("--screen", required=True, help="稿件画面编号")
                parser.add_argument("--slot", required=True, choices=("desktop-light", "desktop-dark", "phone-light", "phone-dark"))
            if action == "visual":
                parser.add_argument("--implementation", help="当前验收提交的实拍 PNG")
                parser.add_argument("--path", help="实拍所在预览内的相对地址")
                parser.add_argument("--reference", help="随稿缺图时补交同版本的对照 PNG")
            if action in ("freeze", "unfreeze"):
                parser.add_argument("version", type=int)
            if action == "bind":
                parser.add_argument("--version", type=int, required=True, help="实际实施目标版本")
                parser.add_argument("--file", required=True, help="包含 screenId、path、readySelector 的 JSON 数组")
            if action in ("freeze", "start-upgrade"):
                parser.add_argument("--expected-baseline", type=int, help="已读到的实施基线，0 表示没有基线")
            if action in ("freeze", "switch-upgrade", "cancel-upgrade"):
                parser.add_argument("--reason", required=action == "cancel-upgrade", help="选择历史版本或取消实施的原因")
            if action == "cancel-upgrade":
                parser.add_argument("--upgrade", required=True, help="正在进行的升级编号")
            if action == "scaffold":
                parser.add_argument("--framework", required=True)
                parser.add_argument("--framework-version", type=int, help="固定要复用的框架版本")
                parser.add_argument("--dir", required=True)
                parser.add_argument("--title", required=True)
                parser.add_argument("--legacy-template", action="store_true", help="生成供旧工具读取的历史脚手架格式")
            if action == "extract":
                parser.add_argument("--into", required=True)
                parser.add_argument("--apply", choices=("tokens", "rules", "components", "skeleton"), action="append")
                parser.add_argument("--expected-version", type=int, help="候选预览返回的目标框架版本")
                parser.add_argument("--resolve", action="append", default=[], help="逐项选择，例如 rules=keep 或 tokens=adopt")
                parser.add_argument("--source-commit")
                parser.add_argument("--source-path")
                parser.add_argument("--title")
            if routes is framework and action in ("publish", "import"):
                parser.add_argument("--file", required=True)
                parser.add_argument("--title", required=True)
                parser.add_argument("--source-commit", required=True)
                parser.add_argument("--source-path")
                parser.add_argument("--expected-version", type=int, default=0)
                parser.add_argument("--note")


def cmd_dts(args: argparse.Namespace) -> None:
    project = (getattr(args, "project", None) or os.environ.get("CDS_PROJECT_ID", "")).strip()
    bound = os.environ.get("CDS_PROJECT_ID", "").strip()
    if not project:
        die("数据同步需要项目：请先 cdscli connect，或传 --project <projectId>")
    if os.environ.get("CDS_PROJECT_KEY", "").strip() and bound and project != bound:
        die("项目级凭据不能用于其他项目的数据同步")
    query = "?" + urllib.parse.urlencode({"projectId": project})

    def request(method: str, path: str, payload: Any = None) -> dict:
        status, result, _ = _request(method, "/api/dts" + path + query,
                                    body=({**payload, "projectId": project} if payload is not None else None),
                                    timeout=60, follow_redirects=False)
        if not 200 <= status < 300:
            messages = {400: "同步参数不符合要求", 401: "凭据无效或已过期", 403: "当前项目无权执行此操作",
                        404: "连接或任务不存在", 409: "版本、数据或任务状态已变化，请重新查询原任务后比较",
                        502: "传输服务未接受操作，请查询原任务", 503: "同步服务暂不可用，请稍后查询原任务"}
            die(f"HTTP {status}: {messages.get(status, '数据同步请求失败，请查看 CDS 任务详情')}", code=2 if status < 500 else 3)
        if not isinstance(result, dict):
            die("CDS 数据同步响应格式错误")
        return result

    def scope(resource: Any) -> None:
        if not isinstance(resource, dict) or resource.get("projectId") != project:
            die("CDS 数据同步返回资源与当前项目不匹配")

    capabilities = request("GET", "/capabilities")
    scope(capabilities)
    tools = {"cds_dts_connections", "cds_dts_plan", "cds_dts_start", "cds_dts_runs", "cds_dts_control", "cds_dts_policies"}
    if (type(capabilities.get("protocolVersion")) is not int or capabilities["protocolVersion"] != 1
            or not isinstance(capabilities.get("tools"), list)
            or any(not isinstance(t, str) or t not in tools for t in capabilities["tools"])
            or len(set(capabilities["tools"])) != len(capabilities["tools"])):
        die("数据同步协议与当前 cdscli 不兼容，请更新服务或 CLI")
    action = args.action
    required = {"connections": "cds_dts_connections", "plan": "cds_dts_plan", "start": "cds_dts_start", "runs": "cds_dts_runs", "get": "cds_dts_runs",
                "pause": "cds_dts_control", "resume": "cds_dts_control", "cancel": "cds_dts_control", "policies": "cds_dts_policies", "policy": "cds_dts_policies"}
    if action == "capabilities":
        ok(capabilities)
        return
    if action in required and required[action] not in capabilities["tools"]:
        die("当前 CDS 未开放此数据同步操作")
    if action in ("connections", "runs", "policies"):
        result = request("GET", "/" + action)
        if not isinstance(result.get(action), list):
            die("CDS 数据同步列表格式错误")
        for resource in result[action]:
            scope(resource)
        if action == "connections":
            if not isinstance(result.get("services", []), list):
                die("CDS 数据服务目录格式错误")
            for resource in result.get("services", []):
                scope(resource)
    elif action in ("engine", "connection"):
        payload = _acceptance_json_file(args.file)
        if any(key in payload for key in ("projectId", "host", "password", "uri", "projectKey")):
            die("连接文件只能引用已有项目配置，不能携带凭据或覆盖项目")
        result = request("PUT" if action == "engine" else "POST", "/engine" if action == "engine" else "/connections", payload)
        if action == "connection":
            scope(result.get("connection"))
    elif action == "plan":
        result = request("POST", "/plans", {"sourceId": args.source, "targetId": args.target, "mode": args.mode})
        scope(result.get("plan"))
    elif action == "start":
        result = request("POST", "/runs", {"planId": args.plan, "idempotencyKey": args.idempotency_key})
        scope(result.get("run"))
        if result["run"].get("plan", {}).get("id") != args.plan:
            die("返回任务与比较计划不符")
    elif action == "policy":
        if args.disable or args.enable:
            result = request("PATCH", "/policies/" + urllib.parse.quote(args.disable or args.enable, safe=""), {"enabled": bool(args.enable)})
        else:
            if not args.source or not args.target:
                die("创建账号同步规则需要 --source 与 --target")
            result = request("POST", "/policies", {"sourceId": args.source, "targetId": args.target})
        scope(result.get("policy"))
    else:
        path = "/runs/" + urllib.parse.quote(args.id, safe="")
        result = request("GET", path)
        scope(result.get("run"))
        if result["run"].get("id") != args.id:
            die("返回任务与请求编号不符")
        if action != "get":
            result = request("POST", path + "/" + action, {})
            scope(result.get("run"))
    ok(result)


def _register_dts_parser(sub: Any) -> None:
    commands = sub.add_parser("dts", help="SeaTunnel 数据同步：连接、比较、只追加、账号规则与恢复").add_subparsers(dest="action", required=True)
    for name in ("capabilities", "connections", "runs", "policies", "engine", "connection", "plan", "start", "get", "pause", "resume", "cancel", "policy"):
        p = commands.add_parser(name)
        p.add_argument("--project")
        if name in ("engine", "connection"):
            p.add_argument("--file", required=True, help="结构化 JSON；连接密钥只能引用已有项目配置")
        if name in ("plan", "policy"):
            p.add_argument("--source", required=name == "plan")
            p.add_argument("--target", required=name == "plan")
        if name == "plan":
            p.add_argument("--mode", choices=["append-only", "account-authority"], default="append-only")
        if name == "start":
            p.add_argument("--plan", required=True)
            p.add_argument("--idempotency-key", required=True)
        if name in ("get", "pause", "resume", "cancel"):
            p.add_argument("id")
        if name == "policy":
            toggle = p.add_mutually_exclusive_group()
            toggle.add_argument("--enable")
            toggle.add_argument("--disable")
        p.set_defaults(func=cmd_dts)


def cmd_acceptance(args: argparse.Namespace) -> None:
    action = args.action
    project = getattr(args, "project", None) or os.environ.get("CDS_PROJECT_ID", "")
    base = "/api/acceptance"
    if action in ("templates", "tasks", "matrix"):
        filters = {k: v for k, v in {
            "projectId": project, "templateId": getattr(args, "template", None),
            "environment": getattr(args, "environment", None),
        }.items() if v}
        body = _call("GET", base + "/" + action + ("?" + urllib.parse.urlencode(filters) if filters else ""))
    elif action == "publish":
        payload = _acceptance_json_file(args.file)
        if project:
            payload["projectId"] = project
        body = _call("POST", base + "/templates", body=payload)
    elif action == "create":
        payload = {"templateId": args.template, "environment": args.environment}
        if project:
            payload["projectId"] = project
        if args.title:
            payload["title"] = args.title
        if args.case:
            payload["caseIds"] = args.case
        body = _call("POST", base + "/tasks", body=payload)
    else:
        task_id = args.id
        path = base + "/tasks/" + _acceptance_id(task_id)
        if action == "get":
            body = _call("GET", path)
        elif action == "claim":
            # 预先确认本地安全存储可写，不能先领取再把票据丢掉。
            filename = _acceptance_lease_path(task_id)
            directory = os.path.dirname(filename)
            if os.path.islink(directory) or os.path.islink(os.path.dirname(directory)):
                die("领取票据目录不能是符号链接", code=1)
            try:
                os.makedirs(directory, mode=0o700, exist_ok=True)
                os.chmod(directory, 0o700)
                _exclude_local_path(_workspace_root(), "/.cds/acceptance-leases/")
                fd = os.open(filename + ".pending", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            except OSError:
                die("无法安全保存领取票据，请检查目录权限或未完成的本地领取操作；本次尚未领取任务", code=1)
            try:
                body = _call("POST", path + "/claim", body={"agentName": args.agent})
                token = body.get("leaseToken")
                if not isinstance(token, str) or not token:
                    die("服务没有返回有效领取票据，任务未能开始", code=1)
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    fd = -1
                    json.dump({"taskId": task_id, "host": _cds_base(), "leaseToken": token}, f)
                    f.flush()
                    os.fsync(f.fileno())
                os.replace(filename + ".pending", filename)
                body = {"task": body.get("task"), "leaseStored": True}
            finally:
                if fd != -1:
                    os.close(fd)
                if os.path.exists(filename + ".pending"):
                    os.unlink(filename + ".pending")
        elif action in ("heartbeat", "release", "complete", "result"):
            payload = _acceptance_json_file(args.file) if action == "result" else {}
            payload["leaseToken"] = _acceptance_lease(task_id)
            suffix = "/results/" + _acceptance_case_id(args.case) if action == "result" else "/" + action
            body = _call("POST", path + suffix, body=payload)
            if action in ("release", "complete"):
                os.unlink(_acceptance_lease_path(task_id))
        elif action == "report-source":
            body = _call("POST", path + "/report", body={})
        elif action == "bind-report":
            body = _call("POST", path + "/bind-report", body={"reportId": args.report})
        elif action == "archive-report":
            draft = _call("POST", path + "/report", body={})
            task = draft.get("task", {})
            if task.get("report"):
                body = {"task": task, "report": task["report"]}
            else:
                source = draft.get("report", {})
                payload = {k: source[k] for k in ("title", "format", "content", "sourceId", "verdict", "defectCounts") if k in source}
                payload.update({"projectId": task.get("projectId"), "folderPath": "核心功能巡检"})
                created = _call("POST", "/api/reports", body=payload, timeout=60).get("report", {})
                report_id = created.get("id")
                if not report_id:
                    die("归档未返回报告编号，任务报告未完成", code=1)
                body = _call("POST", path + "/bind-report", body={"reportId": report_id})
            # 这里不执行浏览器 verify-open，更不发送通知或发布。
            body["delivery"] = "pending-verify-open"
        else:
            die("不支持的结构化验收动作", code=1)
    ok(body)


def _register_acceptance_parser(sub: Any) -> None:
    commands = sub.add_parser("acceptance", help="结构化验收：清单、领取、回填、报告和历史矩阵").add_subparsers(dest="action", required=True)
    for name in ("templates", "tasks", "matrix"):
        p = commands.add_parser(name, help="读取结构化验收数据")
        p.add_argument("--project")
        p.add_argument("--template")
        p.add_argument("--environment", choices=["production", "cds"])
        p.set_defaults(func=cmd_acceptance)
    p = commands.add_parser("publish", help="发布结构化清单的新版本")
    p.add_argument("--file", required=True)
    p.add_argument("--project")
    p.set_defaults(func=cmd_acceptance)
    p = commands.add_parser("create", help="从清单生成一轮待领取任务；不触发发布")
    p.add_argument("--template", required=True)
    p.add_argument("--project")
    p.add_argument("--environment", choices=["production", "cds"], default="production")
    p.add_argument("--title")
    p.add_argument("--case", action="append")
    p.set_defaults(func=cmd_acceptance)
    for name in ("get", "claim", "heartbeat", "release", "complete", "result", "report-source", "bind-report", "archive-report"):
        p = commands.add_parser(name, help="逐项执行验收；领取票据不会打印")
        p.add_argument("id", help="任务编号")
        if name == "claim":
            p.add_argument("--agent", default="cdscli-agent")
        if name == "result":
            p.add_argument("--case", required=True)
            p.add_argument("--file", required=True, help="不含凭据的逐项执行结果 JSON")
        if name == "bind-report":
            p.add_argument("--report", required=True)
        p.set_defaults(func=cmd_acceptance)

# 本会话沉淀:把「视觉取证 → 自托管验收报告 → 项目/文件夹归类 → 直达深链」做成一等公民。
# 取证管线(chromium 穿 agent 代理 + 截图入库)见 cli/acceptance/ 与 reference/acceptance-reports.md。

def _code_review_project(args: argparse.Namespace) -> str:
    bound = os.environ.get("CDS_PROJECT_ID", "").strip()
    project = (getattr(args, "project", None) or bound).strip()
    if not project:
        die("代码审查需要项目：请先 cdscli connect，或传 --project <projectId>")
    if (os.environ.get("CDS_PROJECT_KEY", "").strip() and bound and project != bound):
        die("项目级凭据不能用于其他项目的代码审查")
    return project


def _code_review_request(method: str, path: str, body: Any = None,
                         headers: dict[str, str] | None = None) -> Any:
    status, result, _ = _request(method, path, body=body, timeout=60,
                                 extra_headers=headers, follow_redirects=False)
    if not 200 <= status < 300:
        # Upstream SMTP/model failures may contain credentials. Protected CDS
        # diagnostics hold the details; CLI errors expose only fixed status text.
        message = {400: "参数不符合要求", 401: "项目凭据无效或已过期", 403: "当前项目无权访问此资源",
                   404: "任务或报告不存在", 409: "任务状态或幂等键冲突", 413: "上传超过大小限制",
                   429: "请求过于频繁", 502: "审查上游服务失败", 503: "审查或邮件服务未配置或不可用"}.get(status, "请求失败，请查看 CDS 任务详情")
        die(f"HTTP {status}: {message}", code=2 if 400 <= status < 500 else 3)
    if not isinstance(result, dict):
        die("CDS 代码审查响应格式错误")
    return result


def _code_review_assert_project(result: Any, project: str, field: str = "task") -> None:
    resource = result.get(field) if isinstance(result, dict) else None
    if not isinstance(resource, dict) or resource.get("projectId") != project:
        die("CDS 返回资源与当前项目不匹配")


def _code_review_file(filename: str, allowed: tuple[str, ...], limit: int) -> tuple[str, bytes]:
    source = Path(filename).expanduser()
    if source.suffix.lower() not in allowed:
        die(f"上传文件类型必须为 {' / '.join(allowed)}")
    try:
        if not source.is_file() or source.stat().st_size > limit:
            die(f"上传文件必须为普通文件且不超过 {limit // 1024 // 1024} MiB")
        with source.open("rb") as handle:
            content = handle.read(limit + 1)
    except OSError:
        die("上传文件不存在或不可读")
    if not content or len(content) > limit:
        die(f"上传文件必须非空且不超过 {limit // 1024 // 1024} MiB")
    return source.name, content


def _code_review_multipart(fields: dict[str, Any], filename: str, content: bytes,
                            mime: str) -> tuple[bytes, dict[str, str]]:
    boundary = "cds-review-" + secrets.token_hex(16)
    chunks = []
    for key, value in fields.items():
        if value is not None:
            chunks.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode("utf-8"))
    # File names are presentation metadata, never paths; exclude header delimiters.
    safe_name = re.sub(r'[\r\n"\\]', "_", filename)
    chunks.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{safe_name}"\r\nContent-Type: {mime}\r\n\r\n'.encode("utf-8"))
    chunks.extend([content, f"\r\n--{boundary}--\r\n".encode("ascii")])
    return b"".join(chunks), {"Content-Type": f"multipart/form-data; boundary={boundary}"}


def cmd_code_review_submit(args: argparse.Namespace) -> None:
    project = _code_review_project(args)
    fields: dict[str, Any] = {"projectId": project}
    if args.ref and not args.github:
        die("只有 --github 来源接受 --ref；CDS 分支请使用 --branch-id")
    for name in ("title", "email", "idempotency_key"):
        if value := getattr(args, name, None):
            fields["idempotencyKey" if name == "idempotency_key" else name] = value
    if getattr(args, 'user_key_env', None):
        capability = _code_review_request('GET', '/api/code-reviews/capabilities')
        if capability.get('userKeyConfigured') is not True or capability.get('userKeyBindingVersion') != 1:
            die('当前 CDS 不支持用户 Key 任务隔离，未提交审查或使用平台额度')
        raw_key = os.environ.get(args.user_key_env, '').strip()
        if not raw_key or not args.provider or not args.model:
            die('用户 Key 需要已配置的 --user-key-env、--provider 与 --model')
        fields['userKey'] = {'provider': args.provider, 'model': args.model, 'apiKey': raw_key, 'tokenLimit': args.token_limit}
    if args.zip_file:
        if 'userKey' in fields: fields['userKey'] = json.dumps(fields['userKey'])
        if args.ref:
            die("ZIP 不接受 --ref；仓库版本只适用于 --github")
        filename, content = _code_review_file(args.zip_file, (".zip",), 100 * 1024 * 1024)
        fields["sourceType"] = "zip"
        if args.exclude:
            fields["excludePatterns"] = json.dumps(args.exclude, ensure_ascii=False)
        body, headers = _code_review_multipart(fields, filename, content, "application/zip")
        result = _code_review_request("POST", "/api/code-reviews", body, headers)
    else:
        fields.update({"sourceType": "cds", "branchId": args.branch_id} if args.branch_id else {"sourceType": "github", "githubUrl": args.github})
        if args.ref:
            fields["ref"] = args.ref
        if args.exclude:
            fields["excludePatterns"] = args.exclude
        result = _code_review_request("POST", "/api/code-reviews", fields)
    _code_review_assert_project(result, project)
    ok(result)


def cmd_code_review_list(args: argparse.Namespace) -> None:
    project = _code_review_project(args)
    result = _code_review_request("GET", "/api/code-reviews?" + urllib.parse.urlencode({"projectId": project}))
    if not isinstance(result.get("tasks"), list):
        die("CDS 返回任务列表格式错误")
    for task in result["tasks"]:
        _code_review_assert_project({"task": task}, project)
    if args.include_branches:
        branches = _code_review_request("GET", "/api/code-reviews/branches?" + urllib.parse.urlencode({"projectId": project})).get("branches")
        if not isinstance(branches, list) or any(not isinstance(branch, dict) or not isinstance(branch.get("id"), str) or not isinstance(branch.get("branch"), str) for branch in branches):
            die("CDS 返回分支列表格式错误")
        result["branches"] = [{key: branch.get(key) for key in ("id", "branch", "status")} for branch in branches]
    ok(result)


def cmd_code_review_task(args: argparse.Namespace) -> None:
    project = _code_review_project(args)
    endpoint = "/api/code-reviews/" + urllib.parse.quote(args.id, safe="")
    method = "GET"
    if args.sub == "usage":
        _code_review_assert_project(_code_review_request("GET", endpoint), project)
        ok(_code_review_request("GET", endpoint + "/usage"))
        return
    if args.sub == "show" and getattr(args, "results", False):
        query = {"includeResult": "1", "offset": args.offset, "limit": args.limit}
        if args.severity:
            query["severity"] = args.severity
        endpoint += "?" + urllib.parse.urlencode(query)
    if args.sub != "show":
        endpoint += {"cancel": "/cancel", "retry": "/retry", "mail-retry": "/delivery/retry"}[args.sub]
        method = "POST"
    result = _code_review_request(method, endpoint, {} if method == "POST" else None)
    _code_review_assert_project(result, project)
    if args.sub == "show" and getattr(args, "results", False) and result.get("result") is not None:
        _code_review_assert_project(result, project, "result")
        if result["result"].get("taskId") != args.id:
            die("CDS 返回问题与请求任务不匹配")
    ok(result)


def cmd_code_review_upload_report(args: argparse.Namespace) -> None:
    project = _code_review_project(args)
    filename, content = _code_review_file(args.file, (".html", ".htm", ".md", ".markdown"), 10 * 1024 * 1024)
    fmt = "md" if filename.lower().endswith((".md", ".markdown")) else "html"
    fields = {"projectId": project, "title": args.title, "format": fmt,
              "idempotencyKey": args.idempotency_key}
    body, headers = _code_review_multipart(fields, filename, content, "text/markdown" if fmt == "md" else "text/html")
    result = _code_review_request("POST", "/api/code-reviews/reports", body, headers)
    _code_review_assert_project(result, project, "report")
    ok(result)


def cmd_report_list(args: argparse.Namespace) -> None:
    qs = []
    if getattr(args, "project", None):
        qs.append(f"projectId={urllib.parse.quote(args.project)}")
    if getattr(args, "folder", None):
        qs.append(f"folderId={urllib.parse.quote(args.folder)}")
    path = "/api/reports" + ("?" + "&".join(qs) if qs else "")
    body = _call("GET", path, timeout=30)
    reports = body.get("reports", []) if isinstance(body, dict) else []
    if _HUMAN:
        print(f"{len(reports)} 份验收报告:")
        for r in reports:
            print(f"  - {r.get('id','?')[:8]}  {r.get('title','?')}  "
                  f"[{r.get('format','?')}]  proj={r.get('projectId') or '-'}  folder={r.get('folderId') or '-'}")
        return
    ok(reports)


def cmd_report_get(args: argparse.Namespace) -> None:
    body = _call("GET", f"/api/reports/{urllib.parse.quote(args.id)}", timeout=20)
    ok(body)


def cmd_report_create(args: argparse.Namespace) -> None:
    """创建一份验收报告。--html-file 读取自包含 HTML(截图建议已内联 base64,单份<10MB)。
    报告按设计是 CDS 登录态门控,无需知识库。可 --project / --folder 归类。"""
    fmt = args.format
    if args.html_file:
        with open(args.html_file, "r", encoding="utf-8") as f:
            content = f.read()
        if not args.format:
            fmt = "md" if args.html_file.lower().endswith((".md", ".markdown")) else "html"
    elif args.content:
        content = args.content
        fmt = fmt or "html"
    else:
        die("--html-file 或 --content 至少给一个", code=1)
        return
    payload: dict[str, Any] = {"title": args.title, "format": fmt, "content": content}
    if getattr(args, "project", None):
        payload["projectId"] = args.project
    if getattr(args, "folder", None):
        payload["folderId"] = args.folder
    # 项目 = 根目录,技能自取子文件夹路径("/"分隔,如 视觉创作/2026-06-22)。带项目 key 提交时
    # CDS 会在该项目下 find-or-create 这条嵌套文件夹链并把报告放进去,不再全堆在项目顶层。
    elif getattr(args, "folder_path", None):
        payload["folderPath"] = args.folder_path
    # 验收元数据 + E1 部署上下文(看板/跨系统展示/PR 回写都靠这些)。
    if getattr(args, "verdict", None):
        payload["verdict"] = args.verdict
    if getattr(args, "tier", None):
        payload["tier"] = args.tier
    if getattr(args, "branch", None):
        payload["branch"] = args.branch
    if getattr(args, "branch_id", None):
        payload["branchId"] = args.branch_id
    if getattr(args, "commit", None):
        payload["commitSha"] = args.commit
    if getattr(args, "pr", None) is not None:
        payload["prNumber"] = args.pr
    if getattr(args, "deploy_mode", None):
        payload["deployMode"] = args.deploy_mode
    if getattr(args, "source_id", None):
        payload["sourceId"] = args.source_id
    if getattr(args, "defects", None):
        # --defects 接受 JSON('{"p0":0,"p1":2}') 或 'p0=0,p1=2' 两种写法。
        raw = args.defects.strip()
        parsed: Any = None
        if raw.startswith("{"):
            try:
                parsed = json.loads(raw)
            except Exception:
                parsed = None
        else:
            parsed = {}
            for pair in raw.split(","):
                if "=" in pair:
                    k, v = pair.split("=", 1)
                    try:
                        parsed[k.strip()] = int(v.strip())
                    except Exception:
                        pass
        if parsed:
            payload["defectCounts"] = parsed
    body = _call("POST", "/api/reports", body=payload, timeout=60)
    rep = body.get("report") if isinstance(body, dict) else None
    rid = (rep or {}).get("id", "?")
    if _HUMAN:
        # 深链的 folder 取服务端实际归属的 folderId（--folder-path 由服务端解析成 id），
        # 而非仅 CLI 的 --folder，否则用 --folder-path 创建的报告深链会缺 folder=、
        # 左侧文件夹不高亮（Cursor Bugbot Medium）。
        folder_id = (rep or {}).get("folderId") or getattr(args, "folder", None)
        print(f"[OK] 已创建报告 {rid[:8]}  {args.title}")
        print(f"  直达: {_cds_base()}/reports?"
              + (f"folder={folder_id}&" if folder_id else "")
              + f"report={rid}")
        return
    ok({"report": rep}, note=f"已创建报告 {rid}")


def cmd_report_delete(args: argparse.Namespace) -> None:
    body = _call("DELETE", f"/api/reports/{urllib.parse.quote(args.id)}", timeout=20)
    ok(body, note=f"已删除报告 {args.id}")


def cmd_report_deeplink(args: argparse.Namespace) -> None:
    """打印某报告的应用内直达深链(点了直接打开该报告,左侧文件夹高亮)。"""
    meta = _call("GET", f"/api/reports/{urllib.parse.quote(args.id)}", timeout=20)
    rep = meta.get("report") if isinstance(meta, dict) else None
    if not rep:
        die("报告不存在", code=2)
        return
    folder = rep.get("folderId")
    project = rep.get("projectId")
    qs = []
    if project:
        qs.append(f"project={urllib.parse.quote(project)}")
    if folder:
        qs.append(f"folder={urllib.parse.quote(folder)}")
    qs.append(f"report={urllib.parse.quote(args.id)}")
    url = f"{_cds_base()}/reports?" + "&".join(qs)
    if _HUMAN:
        print(url)
        return
    ok({"url": url, "id": args.id})


def cmd_report_folder_list(args: argparse.Namespace) -> None:
    qs = f"?projectId={urllib.parse.quote(args.project)}" if getattr(args, "project", None) else ""
    body = _call("GET", "/api/report-folders" + qs, timeout=20)
    folders = body.get("folders", []) if isinstance(body, dict) else []
    if _HUMAN:
        print(f"{len(folders)} 个报告文件夹:")
        for f in folders:
            print(f"  - {f.get('id','?')[:8]}  {f.get('name','?')}  proj={f.get('projectId') or '-'}")
        return
    ok(folders)


def cmd_report_folder_create(args: argparse.Namespace) -> None:
    payload: dict[str, Any] = {"name": args.name}
    if getattr(args, "project", None):
        payload["projectId"] = args.project
    if getattr(args, "parent", None):
        payload["parentId"] = args.parent
    body = _call("POST", "/api/report-folders", body=payload, timeout=20)
    folder = body.get("folder") if isinstance(body, dict) else None
    ok({"folder": folder}, note=f"已新建文件夹 {(folder or {}).get('name','?')} id={(folder or {}).get('id','?')}")


def cmd_report_folder_rename(args: argparse.Namespace) -> None:
    body = _call("PATCH", f"/api/report-folders/{urllib.parse.quote(args.id)}",
                 body={"name": args.name}, timeout=20)
    ok(body, note=f"已重命名文件夹 {args.id} -> {args.name}")


def cmd_report_folder_delete(args: argparse.Namespace) -> None:
    body = _call("DELETE", f"/api/report-folders/{urllib.parse.quote(args.id)}", timeout=20)
    ok(body, note=f"已删除文件夹 {args.id}(内部报告改为未归类)")


def cmd_peer_pairing_code(args: argparse.Namespace) -> None:
    """生成一次性 peer-sync 配对码,交给 MAP「同步中心」配对本 CDS(验收报告整库 pull)。"""
    payload: dict[str, Any] = {}
    if getattr(args, "name", None):
        payload["displayName"] = args.name
    body = _call("POST", "/api/peer-sync/admin/pairing-codes", body=payload, timeout=20)
    if _HUMAN and isinstance(body, dict):
        print(f"配对码(明文仅此一次): {body.get('pairingCode','?')}")
        print(f"  过期: {body.get('expiresAt','?')}")
        print(f"  本 CDS nodeId: {body.get('selfNodeId','?')}")
        print(f"  用法: 在 MAP 同步中心新增 CDS 节点,填本 CDS 的 peer-sync baseUrl + 上面的配对码")
        return
    ok(body)


def cmd_peer_nodes(args: argparse.Namespace) -> None:
    """列出已与本 CDS 配对的对端节点(MAP 等)。"""
    body = _call("GET", "/api/peer-sync/admin/nodes", timeout=20)
    nodes = body.get("nodes", []) if isinstance(body, dict) else []
    if _HUMAN:
        print(f"本 CDS nodeId: {(body or {}).get('selfNodeId','?')}")
        print(f"{len(nodes)} 个已配对节点:")
        for n in nodes:
            print(f"  - {n.get('id','?')[:8]}  partner={n.get('partnerNodeId','?')[:12]}  "
                  f"{n.get('partnerDisplayName') or '-'}  lastUsed={n.get('lastUsedAt') or '-'}")
        return
    ok(nodes)


def cmd_peer_node_revoke(args: argparse.Namespace) -> None:
    body = _call("DELETE", f"/api/peer-sync/admin/nodes/{urllib.parse.quote(args.id)}", timeout=20)
    ok(body, note=f"已撤销 peer 节点 {args.id}")


def cmd_self_branches(args: argparse.Namespace) -> None:
    body = _call("GET", "/api/self-branches", timeout=10)
    ok(body)


def cmd_self_status(args: argparse.Namespace) -> None:
    body = _call("GET", "/api/self-status", timeout=20)
    ok(body)


# 不换进程的更新档位。与 cds/src/services/self-restart-wait.ts 的 NO_RESTART_UPDATE_MODES 同源
# （守卫测试逐项比对）。走到这几档的更新成功即成功，restarted=False，不等重启。
_NO_RESTART_UPDATE_MODES = ("web-only", "doc-only", "noOp")


def _run_self_action(path: str, payload: dict[str, Any], *, no_wait: bool, note: str) -> None:
    """执行 CDS 自身 SSE 动作，并把 error 事件转换为非零退出码。"""
    url = _cds_base() + path
    headers = {"Content-Type": "application/json", **_auth_headers()}
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, method="POST", data=data, headers=headers)
    events: list[dict[str, Any]] = []
    terminal_error: dict[str, Any] | None = None
    # done 事件里的 mode：web-only / doc-only 这类不换进程的档位在这里就说了
    done_mode: str | None = None
    correlation: dict[str, str] = {"agentSessionId": _AGENT_SESSION_ID}
    try:
        # 读超时 60s：服务端在等在途部署排空时每 10s 推一条 drain-deploys 进度，
        # 所以正常情况下流不会安静超过 60s；真安静了就是断了，下面按状态接口收尾。
        with urllib.request.urlopen(req, timeout=60) as resp:
            request_id = resp.headers.get("X-CDS-Request-Id")
            operation_id = resp.headers.get("X-CDS-Operation-Id")
            if request_id:
                correlation["requestId"] = request_id
            if operation_id:
                correlation["operationId"] = operation_id
            cur_event = None
            for line_bytes in resp:
                line = line_bytes.decode("utf-8", errors="replace").rstrip()
                if line.startswith("event: "):
                    cur_event = line[7:]
                elif line.startswith("data: "):
                    try:
                        parsed = json.loads(line[6:])
                    except (json.JSONDecodeError, ValueError):
                        parsed = {"raw": line[6:]}
                    if cur_event:
                        parsed["_event"] = cur_event
                    events.append(parsed)
                    if cur_event == "error":
                        terminal_error = parsed
                    if cur_event == "done" and isinstance(parsed.get("mode"), str):
                        done_mode = parsed["mode"]
                    if cur_event in ("done", "error"):
                        break
    except urllib.error.HTTPError as e:
        request_id = e.headers.get("X-CDS-Request-Id") if e.headers else None
        operation_id = e.headers.get("X-CDS-Operation-Id") if e.headers else None
        if request_id:
            correlation["requestId"] = request_id
        if operation_id:
            correlation["operationId"] = operation_id
        die(
            f"{path} HTTP {e.code}: {e.read().decode('utf-8','replace')[:200]}",
            code=2,
            extra=correlation,
        )
    except (urllib.error.URLError, TimeoutError) as e:
        # 连接断开是正常的，CDS 重启时流会被 kill
        pass
    if terminal_error is not None:
        message = str(terminal_error.get("message") or terminal_error.get("code") or f"{path} 被服务端拒绝")
        die(message, code=2, extra={"events": events, **correlation})
    if no_wait:
        ok({"events": events, "restarted": False, "restartStatus": "not-waited", **correlation}, note=note)
        return
    if done_mode in _NO_RESTART_UPDATE_MODES:
        # 服务端在 done 里就说了这次不换进程（前端零停机更新 / 纯文档）：成功，不等重启。
        # 之前这里也去等 completed，一次正常的 web-only 更新要白等 9 分钟再报失败（Codex #1543 P1）。
        ok({"events": events, "restarted": False, "restartStatus": "not_required", "updateMode": done_mode, **correlation},
           note=f"{note}（{done_mode}：不需要重启）")
        return
    # 等到「进程真的换了」才算重启完成。2026-09-16 之前这里只探 healthz 200 就报
    # restarted:true——旧进程照样能回 200，两次自更新都被报成完成，其实还在等
    # 在途部署排空（最多 5 分钟）。现在以 /api/self-status 的 restartStatus 为准：
    #   pending      → 还在等（restartWait 里写着在等谁、等了多久），继续轮询
    #   completed    → 新进程已起来（pidStartedAt 晚于更新时刻）
    #   not_required → 这次更新不需要重启（不换进程的档位），成功但 restarted=False
    #   incomplete   → 记录成功但进程没换，如实报失败
    deadline = time.time() + 9 * 60
    last_wait_msg = None
    wait_log: list[str] = []
    final_status = None
    while time.time() < deadline:
        time.sleep(5)
        status_code, body, _h = _request("GET", "/api/self-status", timeout=10, fatal_network_errors=False)
        if status_code != 200 or not isinstance(body, dict):
            # 换进程那几秒会 502 / 连接失败，属正常，继续等
            continue
        rs = body.get("restartStatus")
        wait = body.get("restartWait") or None
        if isinstance(wait, dict) and wait.get("message") and wait.get("message") != last_wait_msg:
            last_wait_msg = str(wait.get("message"))
            wait_log.append(last_wait_msg)
            sys.stderr.write(f"[self] {last_wait_msg}\n")
        if rs == "not_required" and not any(event.get("_event") == "done" for event in events):
            # A cut-off web build stream can expose the previous action's status.
            # Only this action's terminal event proves that no restart was required.
            die("自更新日志流中断，未收到本次完成事件；当前 not_required 可能是上次状态。请用 self status 核对构建版本后再决定重试",
                code=3, extra={"events": events, "restartStatus": "unconfirmed", "restartWaitLog": wait_log, **correlation})
        if rs in ("completed", "not_required"):
            final_status = rs
            break
        # incomplete 不是终态：旧版服务端在「等在途部署排空」的那几分钟里就报 incomplete，
        # 新版在等待时报 pending。两种都可能在几分钟后翻成 completed，所以等到 deadline
        # 仍不是 completed 才判失败，不在第一眼看到 incomplete 时就下结论。
        final_status = rs
    if final_status == "completed":
        ok({"events": events, "restarted": True, "restartStatus": "completed", "restartWaitLog": wait_log, **correlation}, note=note)
        return
    if final_status == "not_required":
        ok({"events": events, "restarted": False, "restartStatus": "not_required", "restartWaitLog": wait_log, **correlation},
           note=f"{note}（这次更新不需要重启）")
        return
    if final_status == "incomplete":
        die("等了 9 分钟，CDS 记录了更新成功但进程一直没换：新代码没在跑。看 self status 的 restartWait / 守护进程错误日志",
            code=3, extra={"events": events, "restartStatus": "incomplete", "restartWaitLog": wait_log, **correlation})
    die("等了 9 分钟 CDS 还没确认换进程（restartStatus 仍非 completed）",
        code=3, extra={"events": events, "restartStatus": final_status or "unknown", "restartWaitLog": wait_log, **correlation})


def cmd_self_update(args: argparse.Namespace) -> None:
    """更新 CDS 代码后重启；非快进切换必须提供显式发布或回滚意图。"""
    payload = {"branch": args.branch} if args.branch else {}
    if args.transition_intent:
        payload["transitionIntent"] = args.transition_intent
    if args.expected_from_sha:
        payload["expectedFromSha"] = args.expected_from_sha
    if args.reason:
        payload["transitionReason"] = args.reason
    _run_self_action(
        "/api/self-update",
        payload,
        no_wait=args.no_wait,
        note="self-update 完成",
    )


def cmd_self_restart(args: argparse.Namespace) -> None:
    """只重启当前精确 SHA，不 fetch、checkout、pull 或 reset。"""
    _run_self_action(
        "/api/self-restart",
        {},
        no_wait=args.no_wait,
        note="当前精确版本重启完成",
    )


def cmd_global_key_list(args: argparse.Namespace) -> None:
    body = _call("GET", "/api/global-agent-keys")
    ok(body)


def cmd_global_key_create(args: argparse.Namespace) -> None:
    body = _call("POST", "/api/global-agent-keys", body={"label": args.label or ""})
    # 明文一次性显示
    ok(body, note="已签发全局通行证（明文只显示一次）")


def cmd_key_list(args: argparse.Namespace) -> None:
    project = args.project or os.environ.get("CDS_PROJECT_ID", "")
    if not project:
        die("需要 --project 或 CDS_PROJECT_ID", code=1)
    body = _call("GET", f"/api/projects/{urllib.parse.quote(project)}/agent-keys")
    ok(body)


def cmd_diagnose(args: argparse.Namespace) -> None:
    """一键诊断：状态 + 容器日志 + env + 最近 history。
    取代技能里"场景 2"的 5-6 条 curl，避免跨 Bash 调用变量丢失。
    """
    branch_id = args.id
    out: dict[str, Any] = {"branchId": branch_id, "trace": _TRACE_ID}

    # 1. 状态
    body = _call("GET", "/api/branches", timeout=30, quiet=True)
    match = None
    if isinstance(body, dict) and not body.get("__error__"):
        for b in body.get("branches", []):
            if b.get("id") == branch_id:
                match = b
                break
    out["status"] = match.get("status") if match else "unknown"
    out["services"] = match.get("services") if match else None
    out["errorMessage"] = match.get("errorMessage") if match else None

    # 2. 每个 profile 的容器日志（失败优先取 tail）
    out["logs"] = {}
    profiles = list((match or {}).get("services", {}).keys()) or ["api", "admin"]
    for pid in profiles[:args.max_profiles]:
        logs_body = _call("POST", f"/api/branches/{urllib.parse.quote(branch_id)}/container-logs",
                          body={"profileId": pid}, timeout=15, quiet=True)
        if isinstance(logs_body, dict) and logs_body.get("__error__"):
            out["logs"][pid] = f"<logs unavailable: {logs_body.get('status')}>"
        else:
            raw = logs_body.get("logs", "") if isinstance(logs_body, dict) else str(logs_body)
            lines = raw.splitlines()
            out["logs"][pid] = "\n".join(lines[-args.tail:])

    # 3. env
    env_body = _call("POST", f"/api/branches/{urllib.parse.quote(branch_id)}/container-env",
                     body={"profileId": profiles[0] if profiles else "api"},
                     timeout=10, quiet=True)
    if isinstance(env_body, dict) and not env_body.get("__error__"):
        env_map = env_body.get("env", {}) if isinstance(env_body, dict) else {}
        # 屏蔽敏感
        out["envKeys"] = sorted(env_map.keys()) if isinstance(env_map, dict) else []

    # 4. 最近操作
    hist = _call("GET", f"/api/branches/{urllib.parse.quote(branch_id)}/logs",
                 timeout=10, quiet=True)
    if isinstance(hist, list):
        out["lastOperation"] = hist[-1] if hist else None
    ok(out, note="诊断完成")


# ── NEW: init wizard, scan, smoke, help-me-check, deploy ──────────


def cmd_init_legacy(args: argparse.Namespace) -> None:
    """旧版交互式 env 向导；仅在显式 --legacy-env 时使用。"""
    import subprocess
    print("=== CDS 初始化向导 ===\n", file=sys.stderr)
    cdsrc = os.path.expanduser("~/.cdsrc")
    local_env = os.path.join(os.getcwd(), ".cds.env")

    # Step 1 CDS_HOST
    current = os.environ.get("CDS_HOST", "")
    print(f"Step 1/3: CDS 地址 (当前: {current or '未设置'})", file=sys.stderr)
    host_in = (input("  输入 CDS 地址（如 cds.miduo.org）: ").strip()
               if not args.yes else current)
    host = host_in.replace("https://", "").replace("http://", "").rstrip("/") or current
    if not host:
        die("CDS_HOST 不能为空", code=1)
    os.environ["CDS_HOST"] = host
    print(f"  [OK] CDS_HOST={host}\n", file=sys.stderr)

    # Step 2 auth method
    print("Step 2/3: 认证方式", file=sys.stderr)
    print("  (A) 静态 AI_ACCESS_KEY（最常用）", file=sys.stderr)
    print("  (B) 动态配对（Dashboard 批准）", file=sys.stderr)
    print("  (C) 项目级 cdsp_* 通行证（从项目页复制）", file=sys.stderr)
    choice = (input("  选择 [A/B/C] (默认 A): ").strip().upper() or "A"
              if not args.yes else "A")
    key_line = ""
    if choice == "A":
        existing = os.environ.get("AI_ACCESS_KEY", "")
        if not existing:
            val = input("  粘贴 AI_ACCESS_KEY: ").strip()
            if not val:
                die("AI_ACCESS_KEY 不能为空", code=1)
            os.environ["AI_ACCESS_KEY"] = val
            key_line = f'export AI_ACCESS_KEY="{val}"'
        else:
            print(f"  [OK] 已读到环境里的 AI_ACCESS_KEY (长度 {len(existing)})", file=sys.stderr)
    elif choice == "B":
        # 触发配对请求
        status, body, _ = _request("POST", "/api/ai/request-access",
                                   body={"agentName": "Claude Code",
                                         "purpose": "cdscli init"}, timeout=10)
        if status != 200 and status != 201:
            die(f"配对请求失败 HTTP {status}", code=2)
        req_id = body.get("requestId") if isinstance(body, dict) else None
        print(f"  请去 https://{host}/ Dashboard 右上角批准 AI 配对 (requestId={req_id})",
              file=sys.stderr)
        print("  等待最多 5 分钟…", file=sys.stderr)
        token = None
        for _ in range(60):
            time.sleep(5)
            s2, b2, _ = _request("GET", f"/api/ai/request-status/{req_id}", timeout=5)
            if isinstance(b2, dict) and b2.get("status") == "approved":
                token = b2.get("token")
                break
        if not token:
            die("配对超时", code=2)
        os.environ["AI_ACCESS_KEY"] = token
        key_line = f'# 动态配对 Token（24h 有效）\nexport AI_ACCESS_KEY="{token}"'
    elif choice == "C":
        val = input("  粘贴 cdsp_<slug>_<suffix>: ").strip()
        if not val.startswith("cdsp_"):
            die("格式错误，应以 cdsp_ 开头", code=1)
        os.environ["CDS_PROJECT_KEY"] = val
        key_line = f'export CDS_PROJECT_KEY="{val}"'
    else:
        die(f"未知选择: {choice}", code=1)

    # 跑 auth check 确认
    status, _b, _ = _request("GET", "/api/config", timeout=5)
    if status != 200:
        die(f"认证失败: HTTP {status}（凭据无效或 CDS_HOST 错）", code=2)
    print("  [OK] 认证通过\n", file=sys.stderr)

    # Step 3 projectId
    print("Step 3/3: 首个目标项目（可选）", file=sys.stderr)
    status, projs, _ = _request("GET", "/api/projects", timeout=10)
    plist = projs.get("projects", []) if isinstance(projs, dict) else []
    print("  可用项目: " + ", ".join(p.get("id", "?") for p in plist), file=sys.stderr)
    pid = (input("  输入 projectId (回车跳过): ").strip()
           if not args.yes else "")

    # 写入 ~/.cdsrc
    lines = [
        "# cdscli init 生成，由向导维护，请勿手动编辑该 HOST/KEY 区块",
        f'export CDS_HOST="{host}"',
    ]
    if key_line:
        lines.append(key_line)
    if pid:
        lines.append(f'export CDS_PROJECT_ID="{pid}"')
        os.environ["CDS_PROJECT_ID"] = pid
    content = "\n".join(lines) + "\n"
    with open(cdsrc, "w") as f:
        f.write(content)
    os.chmod(cdsrc, 0o600)
    print(f"  [OK] 已写入 {cdsrc}", file=sys.stderr)
    print(f'\n下一步: source {cdsrc} 然后 cdscli auth check', file=sys.stderr)
    ok({"host": host, "authMethod": choice, "projectId": pid or None,
        "cdsrcPath": cdsrc}, note="init 完成")


def _restore_auth_env(previous: dict[str, str | None]) -> None:
    for key, value in previous.items():
        if value is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = value


def _wait_for_original_project_access(project_id: str, proof: str, deadline: float,
                                      interval: int) -> bool | None:
    """只读等待原身份/原授权恢复；绝不改成匿名申请或签发替代权限。"""
    last_progress = 0.0
    waited = False
    while time.monotonic() < deadline:
        status, body, _ = _request(
            "GET", f"/api/projects/{urllib.parse.quote(project_id)}/access-status",
            timeout=10, extra_headers={"x-ai-access-key": proof}, fatal_network_errors=False,
        )
        if status in (401, 403, 404, 405):
            # 旧控制面的认证门也可能先于不存在的路由返回 401/403。
            # 用已经提供的公开凭据自检核对原凭据，不把拒绝直接降级为匿名。
            identity_status, identity, _ = _request(
                "GET", "/api/credentials/self-check", timeout=10,
                extra_headers={"x-ai-access-key": proof}, fatal_network_errors=False,
            )
            if identity_status == 200 and isinstance(identity, dict):
                if identity.get("status") == "active":
                    return False
                if (proof.startswith("cdsp_") and identity.get("kind") == "project"
                        and identity.get("status") in ("expired", "revoked")):
                    return False  # 仅继续原项目的人工审批，仍携带原凭据。
                if (proof.startswith("cdsp_") and identity.get("kind") == "project"
                        and identity.get("status") == "never-issued"):
                    return None  # 只允许调用方另行核验已有用户身份，不能匿名降级。
            if identity_status == 0 or 500 <= identity_status < 600:
                status = identity_status
            else:
                die("原凭据自检未通过，未创建匿名申请、未覆盖凭据；请由管理员核对原身份。", code=2)
        if status == 0 or 500 <= status < 600:
            now = time.monotonic()
            if now - last_progress >= 10:
                print("网络或服务短暂不可用，保留原身份并继续等待恢复。", file=sys.stderr)
                last_progress = now
            time.sleep(interval)
            continue
        if status != 200 or not isinstance(body, dict):
            die(f"原访问身份暂时无法核对（HTTP {status}），未创建匿名申请、未覆盖凭据。", code=2)
        state = body.get("state")
        if state in ("ready", "approval-required", "credential-unusable"):
            if proof.startswith("cdsu_") and state == "credential-unusable":
                die("原身份凭据已失效，未改成匿名申请；请管理员恢复原身份凭据。", code=2)
            return waited or state == "ready"
        if state not in ("account-disabled", "project-access-revoked", "access-update-pending"):
            die("CDS 返回了无法识别的恢复状态，未改变任何授权或凭据。", code=2)
        waited = True
        now = time.monotonic()
        if now - last_progress >= 10:
            print(str(body.get("message") or "原访问权限暂停，等待管理员恢复；同一条命令将自动继续。"), file=sys.stderr)
            last_progress = now
        time.sleep(interval)
    die("等待原访问权限恢复超时；原项目和凭据保留，恢复后重跑原命令即可。", code=2)


def _identity_ticket_path(personal: bool) -> str:
    if personal:
        return str(_workspace_pointer().with_suffix(".pending.json"))
    return os.path.join(_workspace_root(), ".cds", "identity-recovery.json")


def _pending_identity_request(host: str, repository: str, *, personal: bool = False) -> dict[str, Any]:
    path = _identity_ticket_path(personal)
    try:
        with open(path, encoding="utf-8") as f:
            saved = json.load(f)
        if (isinstance(saved, dict) and saved.get("host") == host
                and saved.get("repository") == _repository_identity(repository)
                and saved.get("expires", 0) > time.time() and saved.get("requestId") and saved.get("pollToken")):
            return saved
    except (OSError, ValueError, TypeError):
        pass
    return {}


def _new_device_request(args: argparse.Namespace, host: str, repository: str, project_hint: str,
                        deadline: float, save_ticket: Callable[[dict[str, Any]], dict[str, Any]],
                        clear_ticket: Callable[[], None]) -> dict[str, Any]:
    expected_id = getattr(args, "user_id", None)
    payload = {
        "repository": repository, "agentName": str(getattr(args, "agent", "Agent") or "Agent"), "selfService": True,
        "deviceLabel": _device_label(args),
        **({"projectId": project_hint} if project_hint else {}),
        **({"requireProjectId": True} if project_hint and getattr(args, "from_repository", False) else {}),
        **({"expectedAccountId": expected_id} if expected_id else {}),
    }

    def start_request() -> dict[str, Any]:
        extension = getattr(args, "_extend_device", None)
        options = {}
        if extension:
            payload["extendCollaboration"] = True
            options["extra_headers"] = {"X-AI-Access-Key": extension["projectKey"]}
        status, body, _ = _request("POST", "/api/identity-connections", body=payload, timeout=30, follow_redirects=False, **options)
        if extension and (status != 201 or not isinstance(body, dict) or body.get("extendCollaboration") is not True):
            die("未能对原连接补充协作。已保留原 Key，未发起其他申请。", code=2)
        if status != 201 or not isinstance(body, dict) or not body.get("requestId") or not body.get("pollToken"):
            die("无法发起设备接入，请核对 CDS 地址或稍后重试。", code=2)
        if expected_id and body.get("accountBound") is not True:
            die("此 CDS 版本无法核对指定账号，请使用已支持本人确认的 CDS。", code=2)
        return body

    if getattr(args, "device_code", False) or _headless_terminal():
        return start_request()

    verifier = secrets.token_urlsafe(32)
    state = secrets.token_urlsafe(32)
    code = ""
    callback_path = "/cds-device/callback"

    class Callback(BaseHTTPRequestHandler):
        def setup(self) -> None:
            self.request.settimeout(2)
            super().setup()

        def log_message(self, *args: Any) -> None:
            pass  # The request path contains the one-time code.

        def do_GET(self) -> None:
            nonlocal code
            url = urllib.parse.urlsplit(self.path)
            params = urllib.parse.parse_qs(url.query)
            candidate = params.get("code", [""])
            if (url.path != callback_path or url.netloc or url.scheme
                    or self.headers.get("Host") != f"127.0.0.1:{self.server.server_port}"
                    or params.get("state") != [state] or len(candidate) != 1
                    or not re.fullmatch(r"[A-Za-z0-9_-]{43}", candidate[0])):
                self.send_error(400, "Invalid CDS device callback")
                return
            code = candidate[0]
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Referrer-Policy", "no-referrer")
            self.end_headers()
            self.wfile.write("已确认接入。请返回终端查看连接结果。".encode("utf-8"))

    if urllib.parse.urlsplit(host).scheme != "https":
        die("同机接入需要 CDS 的 HTTPS 地址，请核对接入地址。", code=1)
    with HTTPServer(("127.0.0.1", 0), Callback) as listener:
        listener.timeout = 0.5
        payload["loopback"] = {
            "port": listener.server_port, "state": state,
            "challenge": base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).rstrip(b"=").decode("ascii"),
        }
        body = start_request()
        if body.get("mode") != "local":
            return body  # Compatibility with an older CDS that only supports device codes.
        try:
            save_ticket({**body, "listenerPort": listener.server_port})
            url = urllib.parse.urlsplit(str(body.get("confirmationUrl") or ""))
            authority = urllib.parse.urlsplit(host)
            if (url.scheme != "https" or url.netloc.lower() != authority.netloc.lower()
                    or url.path != "/connect-device" or url.fragment
                    or urllib.parse.parse_qs(url.query) != {"request": [body["requestId"]], "mode": ["local"]}):
                die("CDS 返回的确认地址不匹配，请核对目标实例。", code=2)
            print(f"请在本机浏览器确认接入：{url.geturl()}", file=sys.stderr, flush=True)
            try:
                webbrowser.open(url.geturl())
            except (OSError, webbrowser.Error):
                pass  # The printed link is available on the same machine.
            while not code and time.monotonic() < deadline:
                listener.handle_request()
            if not code:
                die("等待浏览器确认超时。请在本机重跑；浏览器不在同一台设备时，加 --device-code。", code=2)
            return {**body, "callbackCode": code, "codeVerifier": verifier}
        finally:
            if not code and _cancel_device_request(body):
                clear_ticket()


def _cancel_device_request(body: dict[str, Any]) -> bool:
    path = "/api/identity-connections/" + urllib.parse.quote(str(body["requestId"]), safe="")
    headers = {"X-Poll-Token": str(body["pollToken"])}
    status, _, _ = _request("POST", path + "/cancel", body={}, timeout=3, extra_headers=headers,
                            fatal_network_errors=False, follow_redirects=False)
    if status == 409:  # The previous process may have cancelled before clearing the local record.
        status, result, _ = _request("GET", path, timeout=3, extra_headers=headers,
                                     fatal_network_errors=False, follow_redirects=False)
        return status in (404, 410) or (
            status == 200 and isinstance(result, dict) and result.get("status") in ("cancelled", "rejected")
        )
    return status in (200, 404, 410)


def _connect_original_identity(args: argparse.Namespace, host: str, repository: str, project_hint: str = "") -> None:
    """没有本地身份时，通过 CDS 网页确认原项目的设备接入。"""
    if not repository:
        die("无法读取原仓库origin；请让Agent先核对所在仓库，不要另建项目。", code=1)
    previous = {key: os.environ.get(key) for key in ("CDS_HOST", "CDS_PROJECT_ID", "CDS_PROJECT_KEY", "AI_ACCESS_KEY")}
    os.environ["CDS_HOST"] = host
    for key in ("CDS_PROJECT_ID", "CDS_PROJECT_KEY", "AI_ACCESS_KEY"):
        os.environ.pop(key, None)
    deadline = time.monotonic() + max(10, int(getattr(args, "timeout", 300) or 300))
    interval = max(1, int(getattr(args, "interval", 2) or 2))
    try:
        before = _read_local_credentials_file()
        context = _connection_context()
        personal = getattr(args, "from_repository", False)
        body = _pending_identity_request(host, repository, personal=personal)
        ticket_path = _identity_ticket_path(personal)
        expected = getattr(args, "user_id", None)
        def clear_ticket() -> None:
            try: os.unlink(ticket_path)
            except FileNotFoundError: pass

        def save_ticket(ticket: dict[str, Any]) -> dict[str, Any]:
            saved = {**ticket, "host": host, "repository": _repository_identity(repository),
                     "projectHint": project_hint, "expectedAccountId": expected, "expires": time.time() + 15 * 60}
            if not personal:
                _exclude_local_path(_workspace_root(), "/.cds/identity-recovery.json")
                _exclude_local_path(_workspace_root(), "/.cds/*.tmp")
            _write_private_json(ticket_path, saved)
            return saved

        if body and body.get("expectedAccountId") and not expected:
            expected = body["expectedAccountId"]
        if body.get("mode") == "local" and not body.get("callbackCode"):
            # Avoid cancelling a concurrent CLI that still owns this loopback port.
            with socket.socket() as probe:
                try:
                    probe.bind(("127.0.0.1", int(body["listenerPort"])))
                except (OSError, KeyError, ValueError, TypeError, OverflowError):
                    die("本工作区已有接入正在等待确认。请返回原命令，或等待原接入结束后再重跑。", code=2)
                if not _cancel_device_request(body):
                    die("暂时无法清理上一次接入，请稍后重跑原命令。", code=2)
                clear_ticket()
            body = {}
        if body and body.get("projectHint") and body["projectHint"] != project_hint and project_hint:
            die("本地未完成申请对应不同项目，未覆盖原申请。", code=2)
        if body and expected and body.get("expectedAccountId") != expected:
            die("有一条接入仍在进行，归属账号不同。请先完成原接入或等待它过期。", code=2)
        if not body:
            body = save_ticket(_new_device_request(args, host, repository, project_hint, deadline, save_ticket, clear_ticket))
        path = "/api/identity-connections/" + urllib.parse.quote(str(body["requestId"]))
        headers = {"X-Poll-Token": str(body["pollToken"])}
        local = body.get("mode") == "local"
        if local:
            headers.update({"X-CDS-Device-Code": str(body["callbackCode"]), "X-CDS-Device-Verifier": str(body["codeVerifier"])})
            deadline = max(deadline, time.monotonic() + 15)  # Allow delivery after the last-second confirmation.
        confirmation_code = str(body.get("confirmationCode") or "")
        confirmation_url = urllib.parse.urlsplit(str(body.get("confirmationUrl") or ""))
        self_confirm = (bool(re.fullmatch(r"[a-f0-9]{16}", confirmation_code))
                        and confirmation_url.scheme == "https" and bool(confirmation_url.hostname)
                        and not confirmation_url.username and not confirmation_url.password
                        and confirmation_url.path == "/connect-device" and not confirmation_url.fragment
                        and urllib.parse.parse_qs(confirmation_url.query) == {"request": [body["requestId"]]})
        # A member site can name its own control plane. The CLI only displays this
        # HTTPS URL. Neither the saved Key nor the polling ticket is forwarded to it.
        if local:
            print("浏览器已确认，正在保存并验证连接。", file=sys.stderr)
        elif self_confirm:
            print(f"请打开 {confirmation_url.geturl()}，"
                  f"使用自己的 CDS 账号登录，输入本机确认码 {confirmation_code}，核对项目后确认。"
                  "确认码有效期 15 分钟，请只在此 CDS 页面输入。", file=sys.stderr)
        else:
            print(f"设备接入申请 {body['requestId']} 已提交。请系统管理员打开 "
                  f"{host}/cds-settings?accountView=recovery#users，在「设备接入与身份恢复」核对原账号和原项目。"
                  "申请有效期 15 分钟，无需复制密钥。", file=sys.stderr)

        def reuse_saved_receipt() -> bool:
            local = _read_local_credentials_file()
            key = str(local.get("projectKey") or "")
            if (not body.get("receivedProjectId") or local.get("host") != host
                    or local.get("projectId") != body["receivedProjectId"]
                    or hashlib.sha256(key.encode()).hexdigest() != body.get("projectKeyHash")):
                return False
            if personal:
                if not local.get("principalId"):
                    return False
                device = _saved_device(host, repository, local["projectId"], expected,
                                       bound_principal=local["principalId"])
                user = device.get("credential", "")
            else:
                user = _project_user_credential(host, local["projectId"], repository, expected)
            if not user or hashlib.sha256(user.encode()).hexdigest() != body.get("userKeyHash"):
                return False
            status, actual, _ = _request("GET", "/api/projects/" + urllib.parse.quote(local["projectId"]),
                timeout=10, extra_headers={"X-AI-Access-Key": key}, fatal_network_errors=False, follow_redirects=False)
            project = actual.get("project", actual) if isinstance(actual, dict) else None
            if (status != 200 or not isinstance(project, dict) or project.get("id") != local["projectId"]
                    or (personal and _project_repository(project) != _repository_target(repository))):
                return False
            clear_ticket()
            ok({"projectId": local["projectId"], "reused": True, "verified": True}, note="原身份交接已完成，已复用保存的原项目连接。")
            return True

        last = 0.0
        while time.monotonic() < deadline:
            _instance_store()
            code, result, _ = _request("GET", path, timeout=10, extra_headers=headers, fatal_network_errors=False,
                                       follow_redirects=False)
            if code == 0:
                result = {"status": "pending"}
            elif code in (403, 404, 410):
                if reuse_saved_receipt(): return
                clear_ticket()
                die("恢复申请不可用或已过期，请让Agent重新发起；未另建项目。", code=2)
            elif code == 409 and isinstance(result, dict) and result.get("error") == "device_confirmation_changed":
                clear_ticket()
                die("设备、关联 Key 或协作设置已变化。请核对原连接，不重复提交。", code=2)
            elif code != 200 or not isinstance(result, dict):
                die("恢复服务暂时不可用，原申请已保留，请让智能体在原工作区继续接入。", code=2)
            state = result.get("status")
            if state == "scope-confirmed" and body.get("extendCollaboration") is True:
                clear_ticket()
                row = _saved_device(host, repository, project_hint, expected)
                if (not row or result.get("projectId") != row["projectId"] or _read_local_credentials_file() != before
                        or _connection_context() != context):
                    die("项目或设备发生变化，请核对原连接。未覆盖凭据。", code=2)
                args._verify_extended = True
                _reuse_device(args, host, repository, row)
                return
            if state == "approved":
                if body.get("extendCollaboration"):
                    die("原连接协作确认返回异常，保留原 Key。", code=2)
                project_id = str(result.get("projectId") or "")
                project_key = str(result.get("authorizationKey") or "")
                user_key = str(result.get("userCredential") or "")
                if not project_id or not project_key.startswith("cdsp_") or not user_key.startswith("cdsu_"):
                    die("恢复结果缺少原身份或项目凭据，未保存。", code=2)
                verify, actual, _ = _request("GET", "/api/projects/" + urllib.parse.quote(project_id), timeout=10,
                    extra_headers={"X-AI-Access-Key": project_key}, fatal_network_errors=False, follow_redirects=False)
                project = actual.get("project", actual) if isinstance(actual, dict) else None
                if verify != 200 or not isinstance(project, dict) or project.get("id") != project_id:
                    die("原项目恢复验证未通过，未保存凭据。", code=2)
                if (_read_local_credentials_file() != before or _connection_context() != context
                        or _repository_identity(_origin_repository()) != _repository_identity(repository)
                        or project.get("gitRepoUrl") and _repository_identity(project["gitRepoUrl"]) != _repository_identity(repository)):
                    die("确认期间工作区或项目发生了变化。已保留原连接，未覆盖凭据。", code=2)
                if project_hint and project_hint not in (project_id, project.get("slug")):
                    die("恢复项目与原目标不同，未覆盖凭据。", code=2)
                body.update(receivedProjectId=project_id, projectKeyHash=hashlib.sha256(project_key.encode()).hexdigest(),
                            userKeyHash=hashlib.sha256(user_key.encode()).hexdigest())
                _write_private_json(ticket_path, body)
                # 未确认领取前可从相同加密票据重取，两个文件都落地后才清除服务端信封。
                principal_id = result.get("principalId")
                if expected and principal_id and principal_id != "human:" + expected:
                    die("设备接入返回的账号与本人不一致，未覆盖本机连接。", code=2)
                link = None
                if principal_id and _repository_identity(repository):
                    link = {"projectId": project_id, "projectSlug": result.get("projectSlug"),
                            "principalId": principal_id, "projectKey": project_key,
                            "repository": _repository_identity(repository), "deviceLabel": result.get("deviceLabel")}
                if personal and (not link or _project_repository(project) != _repository_target(repository)
                                 or (project_hint and project_hint != project_id)):
                    die("无法核对设备归属和仓库，未绑定该项目。", code=2)
                save_user_credential(host, user_key, device=link)
                if personal:
                    _remember_device(host, project_id, principal_id, repository)
                else:
                    _save_local_credentials(host=host, project_id=project_id, project_key=project_key,
                        project_name=result.get("projectName"), project_slug=result.get("projectSlug"), repository=repository)
                ack, _, _ = _request("POST", path + "/ack", body={}, timeout=10, extra_headers=headers, fatal_network_errors=False, follow_redirects=False)
                if ack == 200:
                    clear_ticket()
                if ack != 200:
                    print("原连接已验证保存，领取回执暂未确认；在原工作区继续接入会直接复用。", file=sys.stderr)
                ok({"projectId": project_id, "identityRecovered": True, "verified": True}, note="原账号与原项目已接通，无需复制密钥。")
                return
            if state == "cancelled":
                clear_ticket()
                die("接入已取消，请重跑原命令。", code=2)
            if state in ("rejected", "delivered"):
                if state == "delivered" and reuse_saved_receipt(): return
                clear_ticket()
                die("恢复申请已拒绝或已完成，请让Agent核对本地连接后重新发起。", code=2)
            if state not in ("pending", "blocked"):
                die("恢复状态无法识别，未保存凭据。", code=2)
            if time.monotonic() - last >= 10:
                waiting = "等待你在 CDS 页面确认设备" if self_confirm else "等待管理员核对原账号与原项目"
                print(str(result.get("message") or waiting + "；原命令将自动继续。"), file=sys.stderr)
                last = time.monotonic()
            time.sleep(interval)
        die("设备确认等待超时；请在 CDS 页面确认后让智能体在原工作区继续接入。", code=2)
    finally:
        _restore_auth_env(previous)


def _verify_connect_account(credential: str, expected_id: str | None) -> None:
    if not expected_id:
        return
    status, data, _ = _request("GET", "/api/identity/whoami", timeout=10,
                                extra_headers={"X-AI-Access-Key": credential}, follow_redirects=False)
    principal = data.get("principal") if isinstance(data, dict) else None
    if status != 200 or not isinstance(principal, dict) or principal.get("id") != "human:" + expected_id:
        die("已保存的 CDS 身份与指定账号不一致或无法验证，请核对当前设备的 CDS 身份。", code=2)


def cmd_connect(args: argparse.Namespace) -> None:
    """同设备上并发的恢复共用首个连接结果，进程结束自动释放锁。"""
    if (getattr(args, "reconnect", False) or getattr(args, "collaboration", False)) and not getattr(args, "recover", False):
        die("请结合 --recover 使用，保留原项目和账号。", code=1)
    if any(getattr(args, k, False) for k in ("recover", "device_code", "user_id", "from_repository")):
        repo = _repository_identity(_origin_repository())
        raw = str(getattr(args, "host", "") or os.environ.get("CDS_HOST", "")
                  or _connection_context().get("host") or _default_user_credential_host()).strip()
        if repo and raw:
            try:
                origin = _setup_origin(raw if raw.startswith("http") else "https://" + raw)
            except ValueError:
                die("请提供有效的 CDS 站点地址。", code=1)
            with _device_lock("connect:" + origin + ":" + repo):
                return _connect_locked(args)
    _connect_locked(args)


def _connect_locked(args: argparse.Namespace) -> None:
    """免密发起页面授权，并把一次性结果保存为当前项目凭据。"""
    raw_host = str(getattr(args, "host", "") or os.environ.get("CDS_HOST", "")).strip()
    if not raw_host:
        raw_host = str(_connection_context().get('host') or _default_user_credential_host())
    if not raw_host:
        die("请核对目标 CDS 站点，未找到本机绑定。", code=1)
    if not raw_host.startswith("http"):
        raw_host = "https://" + raw_host
    try:
        host = _setup_origin(raw_host)
    except ValueError:
        die("请提供有效的 CDS 站点地址。", code=1)
    project_id = str(getattr(args, "project", "") or "").strip()
    new_project = bool(getattr(args, "new_project", False))
    recover = bool(getattr(args, "recover", False))
    design_access = getattr(args, "design_access", None)
    expected_id = getattr(args, "user_id", None)
    device_code = getattr(args, "device_code", False)
    if expected_id and not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", expected_id):
        die("请使用 CDS 的用户 ID。", code=1)
    if (expected_id or device_code) and (design_access or new_project):
        die("本人设备确认用于接入已有项目。", code=1)
    if sum((bool(project_id), new_project, recover)) != 1:
        die("请选择项目接入、新建或原身份恢复中的一项", code=1)
    if design_access:
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", project_id):
            die("设计接入需要已存在项目的真实 ID。", code=1)
        try:
            host = _setup_origin(host)
            summary = _credential_summary(getattr(args, "instance", None), workspace=getattr(args, "workspace_binding", None))
            known_host = summary["host"] or _connection_context().get("host")
            known_project = summary["projectId"] or _connection_context().get("projectId")
            if (summary["conflicts"] or (known_host and _setup_origin(known_host) != host)
                    or (known_project and known_project != project_id)
                    or (not summary["host"] and _auth_headers().get("X-AI-Access-Key"))):
                die("当前工作区的主机或项目绑定与申请不一致，请先确认目标。", code=2)
        except (ValueError, TypeError):
            die("请使用接入页面提供的 CDS 主机地址。", code=1)
    # Reject an already broken local archive before creating an approval or
    # consuming a one-time delivery. Do not discover it only while saving the key.
    _instance_store()
    if getattr(args, "from_repository", False):
        repo = _safe_repository_url(_origin_repository())
        origin = _repository_target(repo)
        if not origin or new_project or design_access or getattr(args, "reconnect", False):
            die("请在已有 Git 仓库核对 origin。按仓库接入不会新建项目或扩大权限。", code=2)
        configured = _EXPLICIT_CREDENTIAL_ENV.get("CDS_HOST")
        try:
            configured_origin = _setup_origin(configured) if configured else None
        except (TypeError, ValueError):
            die("环境中的 CDS_HOST 不是有效站点地址，已停止接入。", code=2)
        if configured_origin and configured_origin != host:
            die("本机配置和页面指向不同 CDS 站点。未发送接入请求或更改连接。", code=2)
        if _EXPLICIT_CREDENTIAL_ENV.get("CDS_PROJECT_KEY", ""):
            die("已配置项目 Key，请先用 setup-check 自检。未申请设备或替换凭据。", code=2)
        if _read_instance_private("active-instance.json", {}).get("id"):
            die("已选择 CDS 实例，请先核对原实例，不自动更改连接。", code=2)
        local = _read_local_credentials_file()
        context = _connection_context()
        pending = _pending_identity_request(host, repo, personal=True)
        if not pending and _pending_identity_request(host, repo):
            die("工作区还有旧版接入待确认，请先继续原申请。未创建重复请求。", code=2)
        if any((item.get("host") and str(item["host"]).rstrip("/") != host)
               or (item.get("repository") and item["repository"] != origin)
               for item in (context, local, pending)):
            die("本机站点或仓库不匹配。保留已有授权，未重新申请。", code=2)
        hints = {x for x in (project_id, context.get("projectId"), local.get("projectId"),
                             pending.get("projectHint"), _EXPLICIT_CREDENTIAL_ENV.get("CDS_PROJECT_ID")) if x}
        if len(hints) > 1:
            die("页面和当前仓库指向不同项目，已停止接入。", code=2)
        target_id = next(iter(hints), "")
        if pending:
            _connect_original_identity(args, host, repo, target_id)
            return
        if os.path.lexists(_credentials_path()):
            if not local.get("projectKey") or not target_id:
                die("当前工作区有未完成的连接。请先核对原接入，未发起新申请。", code=2)
            # A pre-existing workspace key must pass the very same read check.
            args.project, args.host, args.skills = target_id, host, "cds"
            args.verify_repository = True
            cmd_setup_check(args)
            return
        device = _saved_device(host, repo, target_id, expected_id, bound_principal=local.get("principalId", ""))
        if device:
            if target_id and device["projectId"] != target_id:
                die("项目 ID 与设备绑定不一致，未切换。", code=2)
            _reuse_device(args, host, repo, device)
            return
        _connect_original_identity(args, host, repo, target_id)
        return
    if recover:
        args._recover_requested = True
        repo = _safe_repository_url(_origin_repository())
        pending = _pending_identity_request(host, repo)
        if pending.get("receivedProjectId"):
            # Complete a partial write/ack before treating either credential as the whole connection.
            _connect_original_identity(args, host, repo, str(pending.get("projectHint") or ""))
            return
        known = _connection_context() or _read_local_credentials_file()
        if (known.get("host") and str(known["host"]).rstrip("/") != host
                or known.get("repository") and known["repository"] != _repository_identity(repo)):
            die("当前工作区关联的站点或仓库不同。已保留原连接，未发起新申请。", code=2)
        if pending:
            if known.get("projectId") and pending.get("projectHint") and known["projectId"] != pending["projectHint"]:
                die("原申请和当前工作区的项目不同，保留原申请。", code=2)
            _connect_original_identity(args, host, repo, str(pending.get("projectHint") or known.get("projectId") or ""))
            return
        if getattr(args, "reconnect", False) or getattr(args, "collaboration", False):
            row = _saved_device(host, repo, str(known.get("projectId") or ""), expected_id)
            if not row:
                die("此设备没有匹配的原连接。请先用 --recover 核对原项目。", code=2)
            _reuse_device(args, host, repo, row)
            return
        if known.get("projectId") and str(known.get("host") or "").rstrip("/") == host:
            args.project = known["projectId"]
            args.recover = False
            _connect_locked(args)
            return
        device = _saved_device(host, repo, expected_id=expected_id)
        if device:
            _reuse_device(args, host, repo, device)
            return
        current = _device_store().get("hosts", {}).get(_normalize_host_key(host), {})
        saved = "" if current.get("projectId") else _load_user_credential(host)
        if saved:
            previous_host = os.environ.get("CDS_HOST")
            os.environ["CDS_HOST"] = host
            try:
                _verify_connect_account(saved, expected_id)
                code, body, _ = _request("GET", "/api/projects", extra_headers={"X-AI-Access-Key": saved}, timeout=10)
            finally:
                if previous_host is None: os.environ.pop("CDS_HOST", None)
                else: os.environ["CDS_HOST"] = previous_host
            if code != 200 or not isinstance(body, dict):
                die("本机原身份已失效，请管理员恢复原身份；未降为匿名申请。", code=2)
            repo = _repository_identity(_origin_repository())
            matches = [p for p in body.get("projects", []) if _repository_identity(str(p.get("gitRepoUrl") or "")) == repo]
            if len(matches) != 1:
                die("原身份下仓库项目不唯一，请管理员在原项目入口核对；未覆盖身份或新建项目。", code=2)
            args.project = matches[0]["id"]; args.recover = False
            _connect_locked(args)
            return
        _connect_original_identity(args, host, repo)
        return
    # --create-project 的校验必须在发起申请**之前**做完。放到批准之后再报错，等于让用户
    # 白批一次、还把已经换来的一次性授权丢掉（明文只发一次），下一轮得重新申请重新批。
    create_name_raw = getattr(args, "create_project", None)
    create_name = str(create_name_raw or "").strip()
    if create_name_raw is not None and not create_name:
        die("--create-project 需要一个非空项目名称", code=1)
    if create_name and not new_project:
        die("--create-project 只能与 --new-project 搭配使用", code=1)
    # --git-url / --slug 只在建项目时有意义。不带 --create-project 就给它们，命令会
    # 一路跑完（消耗掉一次人工批准、写下一次性凭据）然后**静默忽略**这两个参数，
    # 还报「接入完成」——用户以为项目建了，其实什么都没建。
    orphan_flags = [
        flag for flag, value in (
            ("--git-url", str(getattr(args, "git_url", "") or "").strip()),
            ("--slug", str(getattr(args, "slug", "") or "").strip()),
        ) if value
    ]
    if orphan_flags and not create_name:
        die(f"{' / '.join(orphan_flags)} 只在 --create-project 时生效；"
            f"要建项目请补上 --create-project <名称>，否则去掉这些参数。", code=1)
    git_url = _safe_repository_url(str(getattr(args, "git_url", "") or "").strip() or _origin_repository())
    if new_project:
        if not git_url:
            die("当前仓库没有 origin；请让 Agent 自动补上 --git-url，再提交接入申请。", code=1)
        args.git_url = git_url
    context = _connection_context()
    local = _read_local_credentials_file()
    known = context if context else local
    if new_project and known.get("projectId") and str(known.get("host") or "").rstrip("/") == host:
        same_repository = bool(context.get("repository")) and context["repository"] == _repository_identity(git_url)
        # 旧连接没有名称时先自动补定位信息；明确换名/换slug的任务仍走新建审批。
        if (same_repository and not known.get("projectName") and local.get("projectKey")
                and str(local.get("host") or "").rstrip("/") == host
                and local.get("projectId") == known["projectId"]):
            previous_host = os.environ.get("CDS_HOST")
            os.environ["CDS_HOST"] = host
            try:
                meta_status, meta_body, _ = _request(
                    "GET", f"/api/projects/{urllib.parse.quote(str(known['projectId']))}", timeout=10,
                    extra_headers={"X-AI-Access-Key": str(local['projectKey'])}, fatal_network_errors=False,
                )
            finally:
                if previous_host is None: os.environ.pop("CDS_HOST", None)
                else: os.environ["CDS_HOST"] = previous_host
            if meta_status == 200 and isinstance(meta_body, dict):
                actual = meta_body.get("project", meta_body)
                if isinstance(actual, dict) and actual.get("id") == known["projectId"]:
                    known = {**known, "projectName": actual.get("name"), "projectSlug": actual.get("slug")}
            elif meta_status not in (401, 403):
                die(f"原项目暂时无法核对（HTTP {meta_status}），未新建或覆盖凭据，请稍后重试。", code=2)
        requested_slug = str(getattr(args, "slug", "") or "").strip().lower()
        creation_name = known.get("creationName") or known.get("projectName")
        creation_slug = known.get("creationSlug") or known.get("projectSlug")
        same_name = not create_name or not creation_name or creation_name == create_name
        same_slug = not requested_slug or not creation_slug or creation_slug == requested_slug
        if same_repository and same_name and same_slug:
            project_id = str(known["projectId"])
            new_project = False
            create_name = ""
    agent_name = str(getattr(args, "agent", "") or "Agent").strip()[:100] or "Agent"
    timeout_seconds = max(10, int(getattr(args, "timeout", 300) or 300))
    interval_seconds = max(1, int(getattr(args, "interval", 2) or 2))

    previous = {
        "CDS_HOST": os.environ.get("CDS_HOST"),
        "CDS_PROJECT_ID": os.environ.get("CDS_PROJECT_ID"),
        "CDS_PROJECT_KEY": os.environ.get("CDS_PROJECT_KEY"),
        "AI_ACCESS_KEY": os.environ.get("AI_ACCESS_KEY"),
    }
    os.environ["CDS_HOST"] = host
    os.environ.pop("CDS_PROJECT_ID", None)
    os.environ.pop("CDS_PROJECT_KEY", None)
    os.environ.pop("AI_ACCESS_KEY", None)

    saved_user_cred = (_project_user_credential(host, project_id, git_url, expected_id)
                       if project_id else _load_user_credential(host))
    recovery_deadline = time.monotonic() + timeout_seconds
    if saved_user_cred and expected_id:
        try:
            _verify_connect_account(saved_user_cred, expected_id)
        except SystemExit:
            _restore_auth_env(previous)
            raise
    local_key = ""
    # Keep a pending project request private to the original machine, workspace and proof.
    # Never place a transferable poll ticket in a Git checkout or recover it by project name alone.
    project_receipt = None
    project_pending: dict[str, Any] = {}
    if not new_project and not design_access:
        resume_scope = [os.path.realpath(_workspace_root()), host, project_id, _repository_identity(git_url)]
        receipt_id = hashlib.sha256(json.dumps(resume_scope).encode()).hexdigest()
        project_receipt = _approval_directory() / "project-approvals" / (receipt_id + ".json")
        if project_receipt.exists():
            try:
                project_pending = json.loads(project_receipt.read_text(encoding="utf-8"))
                if (not isinstance(project_pending, dict) or not project_pending.get("pollToken")
                        or not project_pending.get("requestId") or not project_pending.get("projectId")
                        or project_pending.get("proof") != hashlib.sha256(saved_user_cred.encode()).hexdigest()):
                    raise ValueError()
            except (ValueError, OSError):
                _restore_auth_env(previous)
                die("无法核实原项目申请的身份或进度，已保留申请，未重复提交。", code=2)
        pending = _pending_identity_request(host, git_url)
        if pending and not project_pending:
            _restore_auth_env(previous)
            _connect_original_identity(args, host, git_url, project_id)
            return
        local_key = str(local.get("projectKey") or "") if str(local.get("host") or "").rstrip("/") == host and local.get("projectId") == project_id else ""
        if not pending and not project_pending:
            device = _saved_device(host, git_url, project_id, expected_id)
            if device and (not local_key or local_key == device.get("projectKey")):
                _restore_auth_env(previous)
                _reuse_device(args, host, git_url, device)
                return
        if expected_id:
            if not saved_user_cred:
                local_key = ""
            elif local_key:
                status, ownership, _ = _request(
                    "GET", f"/api/projects/{urllib.parse.quote(project_id, safe='')}/access-status?include=project-principal",
                    timeout=10, extra_headers={"X-AI-Access-Key": local_key},
                    fatal_network_errors=False, follow_redirects=False,
                )
                if status not in (200, 401, 403, 404, 405):
                    _restore_auth_env(previous)
                    die("暂时无法核对项目凭据归属，当前连接已保留，请稍后重试。", code=2)
                if (status != 200 or not isinstance(ownership, dict)
                        or ownership.get("projectId") != project_id
                        or ownership.get("principalId") != "human:" + expected_id):
                    # Only the verified user credential can replace an unverified project key.
                    local_key = ""
        if local_key:
            check_status, check_body, _ = _request(
                "GET", f"/api/projects/{urllib.parse.quote(project_id)}", timeout=10,
                extra_headers={"x-ai-access-key": local_key}, fatal_network_errors=False,
            )
            if check_status == 200 and isinstance(check_body, dict):
                actual = check_body.get("project", check_body)
                if not isinstance(actual, dict) or actual.get("id") != project_id:
                    _restore_auth_env(previous)
                    die("CDS 返回的项目身份与本地连接不一致，未继续操作。", code=2)
                _save_local_credentials(host=host, project_id=project_id, project_key=local_key,
                                        project_name=actual.get("name"), project_slug=actual.get("slug"))
                _restore_auth_env(previous)
                ok({"projectId": project_id, "reused": True}, note="已复用原项目授权，无需再次批准。")
                return
            if check_status not in (401, 403):
                _restore_auth_env(previous)
                die(f"原项目暂时无法核对（HTTP {check_status}），未新建或覆盖凭据，请稍后重试。", code=2)
            try:
                waited = _wait_for_original_project_access(project_id, local_key, recovery_deadline, interval_seconds)
            except SystemExit:
                _restore_auth_env(previous)
                raise
            if waited is None:
                if not saved_user_cred:
                    _restore_auth_env(previous)
                    die("原项目凭据无法识别，且没有已保存的用户身份；未匿名申请或覆盖凭据。", code=2)
                local_key = ""
            if waited:
                check_status, check_body, _ = _request(
                    "GET", f"/api/projects/{urllib.parse.quote(project_id)}", timeout=10,
                    extra_headers={"x-ai-access-key": local_key}, fatal_network_errors=False,
                )
                if check_status == 200 and isinstance(check_body, dict):
                    actual = check_body.get("project", check_body)
                    if not isinstance(actual, dict) or actual.get("id") != project_id:
                        _restore_auth_env(previous)
                        die("恢复后的项目身份不一致，未覆盖凭据。", code=2)
                    _save_local_credentials(host=host, project_id=project_id, project_key=local_key,
                                            project_name=actual.get("name"), project_slug=actual.get("slug"))
                    _restore_auth_env(previous)
                    ok({"projectId": project_id, "reused": True}, note="原访问权限已恢复，已自动继续原项目。")
                    return
                if check_status not in (401, 403):
                    _restore_auth_env(previous)
                    die(f"恢复后原项目暂时无法核对（HTTP {check_status}），未改变凭据。", code=2)
            print("原项目凭据已失效，正在申请恢复原项目访问；不会重新建项目。", file=sys.stderr)
        if not local_key and not project_pending:
            if saved_user_cred:
                try:
                    _wait_for_original_project_access(project_id, saved_user_cred, recovery_deadline, interval_seconds)
                except SystemExit:
                    _restore_auth_env(previous)
                    raise
            # 有效身份与仍有效的授权可恢复丢失文件；已撤销密钥始终走页面确认。
            healed = try_self_heal_project_credential(host, project_id)
            if healed and healed.get("healed"):
                _restore_auth_env(previous)
                ok(healed, note="已恢复原项目授权，无需复制密钥。")
                return
            if not expected_id and not device_code and not pending and not getattr(args, '_recover_requested', False):
                print("正在申请恢复原项目访问；批准后自动保存凭据。", file=sys.stderr)
        if not project_pending and (expected_id or device_code or pending or getattr(args, '_recover_requested', False)):
            _restore_auth_env(previous)
            _connect_original_identity(args, host, git_url, project_id)
            return

    approval_url = host + "/project-list"
    safe_transport = {"follow_redirects": False, "fatal_network_errors": False} if design_access else {}
    read_or_feedback = design_access in ("read", "feedback")
    # An ordinary connection may replace the initial binding, but never a binding
    # changed by someone else during the approval wait (including a fresh request).
    check_binding_unchanged = project_receipt is not None or read_or_feedback or getattr(args, "workspace_credential", False)
    pending_path = ""
    pending: dict[str, Any] = project_pending
    design_scope = f"design-{design_access}" if design_access else ""
    project_endpoint = f"/api/projects/{urllib.parse.quote(project_id, safe='')}"
    if design_access:
        current_key = previous["CDS_PROJECT_KEY"] or previous["AI_ACCESS_KEY"]
        if current_key:
            check_status, intake, _ = _request(
                "GET", project_endpoint + "/design/intake", timeout=10,
                extra_headers={"X-AI-Access-Key": current_key}, **safe_transport,
            )
            if check_status == 200 and _design_intake_matches(intake, project_id):
                if _design_scope_available(intake, design_access):
                    _restore_auth_env(previous)
                    actor, guidance = _design_role_receipt(intake)
                    ok({"projectId": project_id, "scope": design_scope, "reused": True, **actor},
                       note="已复用当前项目的设计权限。" + guidance)
                    return
            elif check_status not in (401, 403, 404):
                _restore_auth_env(previous)
                die("暂时无法核对当前项目的设计接入清单，请核对项目和服务。", code=2)
            if current_key.startswith(("cdsp_", "cdsu_")):
                saved_user_cred = current_key
        workspace_key = str(local.get("projectKey") or local.get("bootstrapKey") or "").strip()
        if check_binding_unchanged and workspace_key:
            project_status, project_access = 0, None
            if current_key == workspace_key:
                project_status, project_access, _ = _request(
                    "GET", project_endpoint, timeout=10,
                    extra_headers={"X-AI-Access-Key": workspace_key}, **safe_transport,
                )
            # A dedicated design credential cannot read the ordinary project route.
            design_only = (project_status == 403 and isinstance(project_access, dict)
                           and project_access.get("error") == "design_key_scope")
            if not design_only and project_status not in (401, 404):
                _restore_auth_env(previous)
                die("当前工作区已有项目绑定。请保留此绑定，在同一仓库的独立工作区先自检，再申请所需设计权限。",
                    code=2, extra={"reason": "existing_project_binding"})
        # An old server may silently ignore the field and issue a general grant.
        status, manifest, _ = _request("GET", _design_setup_path(project_id), timeout=10, **safe_transport)
        if status != 200 or not isinstance(manifest, dict) or not _design_setup_supported(manifest, project_id):
            _restore_auth_env(previous)
            die("该 CDS 未确认支持当前项目的设计授权，请核对接入实例和技能版本。", code=2)
        pending_path = os.path.join(_workspace_root(), ".cds", "design-approval.json")
        try:
            with open(pending_path, encoding="utf-8") as existing_request:
                pending = json.load(existing_request)
        except FileNotFoundError:
            pass
        except (OSError, ValueError):
            _restore_auth_env(previous)
            die("本地设计授权申请无法读取，请保留申请记录并核对文件。", code=2)
        if not isinstance(pending, dict) or (pending and (
            pending.get("host") != host or pending.get("projectId") != project_id
            or pending.get("designAccess") != design_access
            or not pending.get("requestId") or not pending.get("pollToken")
        )):
            _restore_auth_env(previous)
            die("当前工作区已有不同的设计授权申请，请先处理原申请。", code=2)

    request_path = (
        "/api/bootstrap-access-requests"
        if new_project
        else f"/api/projects/{urllib.parse.quote(project_id)}/access-requests"
    )
    purpose = (
        "申请一次性创建项目权限；项目创建后自动切换到项目级授权。"
        if new_project
        else "申请恢复或连接原项目访问；项目由 CDS 自动核对，批准后自动保存凭据，不会重新建项目。"
    )
    if design_access:
        purpose = {"read": "申请读取当前项目的设计稿件。", "feedback": "申请读取稿件并回传实施反馈。",
                   "publish": "申请在当前项目发布、续版和读取设计稿件，以及回复实施反馈。"}[design_access]
    reason = str(getattr(args, "purpose", "") or "").strip()
    if reason:
        purpose = reason[:240] + " " + purpose
    # The ordinary recovery path uses the saved user credential. A project key
    # cannot preserve principal/expiry policy when requesting a replacement key.
    if local_key:
        identity_status, identity, _ = _request(
            "GET", "/api/credentials/self-check", timeout=10,
            extra_headers={"x-ai-access-key": saved_user_cred}, fatal_network_errors=False,
        ) if saved_user_cred else (0, {}, {})
        if (identity_status != 200 or not isinstance(identity, dict)
                or identity.get("kind") != "user" or identity.get("status") != "active"):
            _restore_auth_env(previous)
            die("原项目凭据已失效，需先恢复本机用户身份后再申请原项目授权；未降为匿名申请、未覆盖原连接。", code=2)
    request_proof = saved_user_cred
    if pending:
        status, body = 201, pending
    else:
        if read_or_feedback:
            bundle_status, bundle, _ = _request(
                "GET", _design_setup_path(project_id, implementation=True), timeout=10, **safe_transport,
            )
            # Older servers may not support the implementation selection.
            if _implementation_bundle_incompatible(bundle_status, bundle):
                _restore_auth_env(previous)
                die(_IMPLEMENTATION_BUNDLE_REPAIR, code=2, extra={"reason": "skill_bundle_incompatible"})
        status, body, _ = _request(
            "POST",
            request_path,
            body={
                "agentName": agent_name, "purpose": purpose, "deviceLabel": _device_label(args),
                **({"designAccess": design_access} if design_access else {}),
                **({"waitSeconds": max(10, int(recovery_deadline - time.monotonic()))} if new_project else {}),
                **({"requestedProject": {
                    "name": create_name or _repository_identity(git_url).rsplit("/", 1)[-1],
                    "repository": str(getattr(args, "git_url", "") or "").strip(),
                }} if new_project else {}),
            },
            timeout=30,
            extra_headers=({"x-ai-access-key": request_proof} if request_proof else None),
            **safe_transport,
        )
    if status not in (200, 201) or not isinstance(body, dict):
        _restore_auth_env(previous)
        if design_access:
            known_errors = {"account-disabled", "project-access-revoked", "access-update-pending", "recovery_credential_invalid", "design_key_revoked"}
            error = body.get("error") if isinstance(body, dict) else None
            if error == "design_key_revoked":
                die("原设计凭据已吊销，请由 CDS 系统管理员核对发布身份。", code=2, extra={"reason": error})
            die(f"设计授权申请未受理（HTTP {status}）。", code=2,
                extra={"reason": error} if isinstance(error, str) and error in known_errors else None)
        die(f"发起授权失败: HTTP {status} {body}", code=2)
    request_id = str(body.get("requestId") or "")
    poll_token = str(body.get("pollToken") or "")
    resolved_project_id = str(body.get("projectId") or project_id).strip()
    if not request_id or not poll_token:
        _restore_auth_env(previous)
        die("授权响应缺少 requestId 或 pollToken", code=3)
    if design_access and (body.get("designAccess") != design_access or body.get("projectId") != project_id):
        _restore_auth_env(previous)
        die("审批申请返回的项目或设计权限与请求不符。", code=2)
    if project_receipt and not pending:
        try:
            _write_private_json(str(project_receipt), {
                "requestId": request_id, "pollToken": poll_token, "projectId": resolved_project_id,
                "proof": hashlib.sha256(saved_user_cred.encode()).hexdigest(),
            })
        except OSError:
            _restore_auth_env(previous)
            die("项目申请已送达，但本机无法保存领取进度。请先核对这笔申请，避免重复提交。",
                code=3, extra={"requestId": request_id})
    if design_access and not pending:
        _exclude_local_path(_workspace_root(), "/.cds/design-approval.json")
        _exclude_local_path(_workspace_root(), "/.cds/*.tmp")
        _write_private_json(pending_path, {"host": host, "projectId": project_id, "designAccess": design_access,
                                          "requestId": request_id, "pollToken": poll_token})

    print(f"{'已恢复' if pending else '已向 CDS 发起'}授权申请 {request_id}。", file=sys.stderr)
    approval_button = {"read": "批准设计只读", "feedback": "批准实施反馈", "publish": "批准设计发布"}.get(design_access, "批准")
    print(f"请在浏览器打开 {approval_url}，在右下角授权申请中点击{approval_button}。", file=sys.stderr)
    print("等待批准，期间不需要复制任何密钥。", file=sys.stderr)

    poll_path = (
        f"/api/bootstrap-access-requests/{urllib.parse.quote(request_id)}"
        if new_project
        else f"/api/projects/{urllib.parse.quote(project_id)}/access-requests/{urllib.parse.quote(request_id)}"
    )
    deadline = recovery_deadline
    last_progress_at = 0.0
    authorization_key: str | None = None
    try:
        while time.monotonic() < deadline:
            _instance_store()
            poll_status, poll_body, _ = _request(
                "GET",
                poll_path,
                timeout=10,
                extra_headers={"X-Poll-Token": poll_token},
                fatal_network_errors=False,
                **({"follow_redirects": False} if design_access else {}),
            )
            if poll_status == 0:
                now = time.monotonic()
                if now - last_progress_at >= 10:
                    remaining = max(0, int(deadline - now))
                    print(f"网络短暂波动，继续等待批准，剩余约 {remaining} 秒。", file=sys.stderr)
                    last_progress_at = now
                time.sleep(interval_seconds)
                continue
            if poll_status != 200 or not isinstance(poll_body, dict):
                _restore_auth_env(previous)
                if design_access:
                    if poll_status == 404:
                        Path(pending_path).unlink(missing_ok=True)
                    die(f"暂时无法读取设计授权状态（HTTP {poll_status}）。", code=2)
                if project_receipt and poll_status == 404:
                    project_receipt.unlink(missing_ok=True)
                die(f"暂时无法核对原授权申请（HTTP {poll_status}）。", code=2, extra={"requestId": request_id})
            state = str(poll_body.get("status") or "")
            if state == "approved":
                authorization_key = str(poll_body.get("authorizationKey") or "")
                if not authorization_key:
                    _restore_auth_env(previous)
                    if project_receipt and poll_body.get("delivered") is True:
                        project_receipt.unlink(missing_ok=True)
                    if design_access and poll_body.get("delivered") is True:
                        Path(pending_path).unlink(missing_ok=True)
                    die("授权已批准，但凭据已被其他轮询方取走。请重新发起。", code=2)
                if design_access and (poll_body.get("designAccess") != design_access or not authorization_key.startswith("cdsp_")):
                    _restore_auth_env(previous)
                    die("实际发放的凭据与申请的设计范围不符。", code=2)
                break
            if state in ("rejected", "expired", "cancelled"):
                _restore_auth_env(previous)
                if project_receipt:
                    project_receipt.unlink(missing_ok=True)
                if design_access:
                    Path(pending_path).unlink(missing_ok=True)
                    die("设计授权申请已结束，请在 CDS 核对审批结果。", code=2, extra={"status": state})
                reason = poll_body.get("rejectReason") or poll_body.get("message") or "用户拒绝"
                die(f"授权未通过: {reason}", code=2)
            if state not in ("pending", "blocked"):
                _restore_auth_env(previous)
                die("无法识别授权状态，未保存凭据。", code=2)
            now = time.monotonic()
            if now - last_progress_at >= 10:
                remaining = max(0, int(deadline - now))
                print(((str(poll_body.get("message") or "") if not design_access else "")
                       or "等待管理员恢复原访问权限，同一条命令将自动继续。"
                       if state == "blocked" else f"仍在等待批准，剩余约 {remaining} 秒。"), file=sys.stderr)
                last_progress_at = now
            time.sleep(interval_seconds)
    finally:
        # 仅收回本次未领取的一次建项目授权。网络不通也有服务端截止时间兜底。
        if new_project and not authorization_key:
            try:
                _request("DELETE", poll_path, timeout=10,
                         extra_headers={"X-Poll-Token": poll_token}, fatal_network_errors=False)
            except Exception:
                pass
            _restore_auth_env(previous)

    if not authorization_key:
        _restore_auth_env(previous)
        if design_access or project_receipt:
            die("等待窗口已结束，原申请已保存。再次运行相同命令可继续领取。", code=2,
                extra={"requestId": request_id, "approvalUrl": approval_url, "status": "pending"})
        die("等待授权超时，未保存任何凭据。", code=2)

    if new_project:
        credentials_path = _save_local_credentials(
            host=host, bootstrap_key=authorization_key,
            bootstrap_source=BOOTSTRAP_SOURCE_PAGE_APPROVAL,
        )
        os.environ["AI_ACCESS_KEY"] = authorization_key
        os.environ.pop("CDS_PROJECT_KEY", None)
        os.environ.pop("CDS_PROJECT_ID", None)
        verification_path = "/api/projects"
        auth_scope = "create-project-once"
    else:
        if check_binding_unchanged and (_read_local_credentials_file() != local or _connection_context() != context):
            _restore_auth_env(previous)
            die("等待批准期间当前工作区的项目绑定已变化。请保留此绑定，在独立工作区重新自检。",
                code=2, extra={"reason": "existing_project_binding"})
        credentials_path = _save_local_credentials(
            host=host,
            project_id=resolved_project_id,
            project_key=authorization_key,
        )
        os.environ["CDS_PROJECT_ID"] = resolved_project_id
        os.environ["CDS_PROJECT_KEY"] = authorization_key
        os.environ.pop("AI_ACCESS_KEY", None)
        verification_path = f"/api/projects/{urllib.parse.quote(resolved_project_id)}"
        if design_access:
            verification_path += "/design/intake"
        auth_scope = design_scope or "project"

    if project_receipt:
        project_receipt.unlink(missing_ok=True)
    if design_access:
        Path(pending_path).unlink(missing_ok=True)
    verify_status, _verify_body, _ = _request("GET", verification_path, timeout=10, **safe_transport)
    if not 200 <= verify_status < 300:
        die(f"授权已保存，但验证失败: HTTP {verify_status}", code=2)

    if design_access:
        if not _design_intake_matches(_verify_body, resolved_project_id) or not _design_scope_available(_verify_body, design_access):
            die("已保存凭据。设计接入清单尚未验证当前项目和申请范围。", code=2)
    elif not new_project and isinstance(_verify_body, dict):
        actual = _verify_body.get("project", _verify_body)
        if isinstance(actual, dict) and actual.get("id") == resolved_project_id:
            _save_local_credentials(host=host, project_id=resolved_project_id, project_key=authorization_key,
                                    project_name=actual.get("name"), project_slug=actual.get("slug"))

    # --create-project：把「批准 → 一次性钥匙 → 建项目 → 换成项目级钥匙」压成
    # 同一条命令、同一个进程。分成两步时，那把一次性钥匙要在上层（往往是大模型）
    # 手里停留一轮，它少跑一步、跑错参数或中途改主意，钥匙就悬着——而它建完项目
    # 就会被吊销、明文只发一次，错过即不可逆。这里不给它这个机会。
    if create_name:
        payload: dict[str, Any] = {"name": create_name}
        if str(getattr(args, "git_url", "") or "").strip():
            payload["gitRepoUrl"] = str(args.git_url).strip()
        if str(getattr(args, "slug", "") or "").strip():
            payload["slug"] = str(args.slug).strip()
        if _HUMAN:
            print(f"授权已到手，正在创建项目 {create_name} 并换成项目级授权…", file=sys.stderr)
        outcome = _create_project_and_adopt_key(payload, timeout=30)
        ok({
            "host": host,
            "projectId": outcome["projectId"],
            "scope": "project" if outcome["adopted"] else "create-project-once",
            "adoptedProjectKey": outcome["adopted"],
            "verified": outcome["verified"],
            "credentialsPath": outcome["credentialsPath"] or credentials_path,
            "approvalUrl": approval_url,
        }, note=f"CDS 接入完成：项目 {outcome['projectId']} 已创建"
                + ("，一次性授权已换成项目级授权" if outcome["adopted"] else ""))
        return

    actor, guidance = _design_role_receipt(_verify_body) if design_access else ({}, "")
    ok({
        "host": host,
        "projectId": resolved_project_id or None,
        "scope": auth_scope,
        "credentialsPath": credentials_path,
        "approvalUrl": approval_url,
        **actor,
    }, note="CDS 接入完成；未修改 shell 配置或系统环境变量" + ("。" + guidance if guidance else ""))


def cmd_init(args: argparse.Namespace) -> None:
    """默认走页面批准；显式 --legacy-env 才运行旧版环境变量向导。"""
    if bool(getattr(args, "legacy_env", False)):
        cmd_init_legacy(args)
        return
    if bool(getattr(args, "yes", False)):
        host = os.environ.get("CDS_HOST", "").strip()
        project_id = os.environ.get("CDS_PROJECT_ID", "").strip()
        project_key = os.environ.get("CDS_PROJECT_KEY", "").strip()
        bootstrap_key = os.environ.get("AI_ACCESS_KEY", "").strip()
        if not host or not (project_key or bootstrap_key):
            die("init --yes 需要当前进程提供 CDS_HOST 与项目 Key 或 bootstrap Key", code=1)
        path = _save_local_credentials(
            host=host,
            project_id=project_id or None,
            project_key=project_key or None,
            bootstrap_key=None if project_key else bootstrap_key,
        )
        ok({"credentialsPath": path, "projectId": project_id or None},
           note="已迁移到当前项目凭据；未修改 shell 配置")
        return

    current = os.environ.get("CDS_HOST", "")
    print("=== CDS 安全接入向导 ===\n", file=sys.stderr)
    host = input(f"CDS 地址 [{current or 'https://cds.miduo.org'}]: ").strip() or current
    if not host:
        die("CDS 地址不能为空", code=1)
    project_id = input("已有项目请输入项目 ID；首次创建项目直接回车: ").strip()
    connect_args = argparse.Namespace(
        host=host,
        project=project_id or None,
        new_project=not bool(project_id),
        agent="cdscli",
        timeout=300,
        interval=2,
    )
    cmd_connect(connect_args)


# Presence hints only. Never return captured text, paths, config values or parser errors.
# Separate source from Compose: a dependency read through a configuration provider
# may have no corresponding environment variable in the deployment contract.
_STARTUP_HINTS = {
    "configProviders": {
        "apollo": ("addapollo", "ctrip.framework.apollo", "apollo.meta", "apollo:metaserver",
                   "apollo__metaserver", "apollo_meta", "apollo.bootstrap", "enableapolloconfig"),
        "nacos": ("addnacos", "nacos.config", "nacos_config", "nacos__serveraddresses"),
        "consul": ("addconsul", "consul.config", "consul_http_addr"),
    },
    "dependencies": {
        "redis": ("stackexchange.redis", "connectionmultiplexer.connect", "redisconnstr",
                  "redisconnectionstring", "redis__connectionstring", "redis:connectionstring",
                  "redis_host", "redis_url", "redis://", "rediss://", "spring.data.redis",
                  "spring.redis", "redis:"),
    },
}


def _scan_startup_dependencies(root: str) -> dict[str, Any]:
    """Bounded local inspection, including projects that already have cds-compose.yml."""
    found = {scope: {key: set() for key in _STARTUP_HINTS} for scope in ("source", "compose")}
    partial = False
    files_read = 0
    remaining = 16 * 1024 * 1024

    def unreadable(_error: OSError) -> None:
        nonlocal partial
        partial = True

    def inspect(path: Path, scope: str) -> None:
        nonlocal files_read, remaining, partial
        try:
            if path.is_symlink() or not path.is_file():
                partial = True
                return
            limit = min(remaining, 256 * 1024)
            with path.open("rb") as stream:
                data = stream.read(limit + 1)
        except OSError as error:
            unreadable(error)
            return
        if len(data) > limit:
            partial = True
        text = data[:limit].decode("utf-8", errors="ignore").lower()
        remaining -= min(limit, len(data))
        files_read += 1
        for category, patterns in _STARTUP_HINTS.items():
            for name, markers in patterns.items():
                if any(marker in text for marker in markers):
                    found[scope][category].add(name)
        # .NET also binds nested JSON options, e.g. Apollo -> MetaServer.
        if ('"apollo"' in text and '"metaserver"' in text) or (
                "apollo:" in text and ("metaserver:" in text or "meta:" in text)):
            found[scope]["configProviders"].add("apollo")

    excluded = {"node_modules", "vendor", "bin", "obj", "target", "dist", "build",
                "coverage", "tests", "test", "__tests__", "__pycache__", "venv"}
    source_ext = (".cs", ".csproj", ".deps.json", ".java", ".kt", ".ts", ".js", ".py", ".go")
    compose = Path(root) / "cds-compose.yml"
    try:
        has_contract = compose.exists() or compose.is_symlink()
    except OSError:
        has_contract = partial = True
    if has_contract:
        inspect(compose, "compose")
    for index, (directory, dirs, files) in enumerate(os.walk(root, onerror=unreadable)):
        if index >= 1024 or files_read >= 2048 or not remaining:
            partial = True
            break
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d.lower() not in excluded
                         and not d.lower().endswith(".tests"))
        for name in sorted(files):
            if files_read >= 2048 or not remaining:
                partial = True
                break
            lower = name.lower()
            if (not has_contract and lower.startswith(("docker-compose", "compose."))
                    and lower.endswith((".yaml", ".yml"))):
                inspect(Path(directory) / name, "compose")
            elif ((lower.endswith(source_ext) and not lower.endswith((".min.js", ".test.ts", ".test.js")))
                  or (lower.startswith(("appsettings", "application", "bootstrap"))
                      and lower.endswith((".json", ".yaml", ".yml", ".properties")))):
                inspect(Path(directory) / name, "source")
    result = {scope: {key: sorted(values) for key, values in hints.items()} for scope, hints in found.items()}
    return {**result, "filesRead": files_read, "partial": partial}


def cmd_scan(args: argparse.Namespace) -> None:
    """扫描本地项目结构，输出 cds-compose YAML。

    优先级（2026-04-30 重构，避免之前"骨架级 80% 要手改"的反模式）：
      1. 根目录已有 cds-compose.yml → 直接返回，这是 SSOT
      2. 否则识别 docker-compose.*.yml 的 services（基础设施 + 应用），
         按 image 关键词分类 infra（mongo/redis/postgres/mysql/nginx/...）
         vs app（含 build 的服务），生成完整 yaml
      3. 都没有 → monorepo 扫描，子目录有 manifest 的各起 service

    --apply-to-cds 直接 POST 到 CDS。
    """
    signals_only = getattr(args, "signals_only", False)
    if signals_only and (args.apply_to_cds is not None or args.output is not None or args.force_rescan):
        die("--signals-only 是只读操作，不能与 --output、--apply-to-cds 或 --force-rescan 同用")
    root = os.path.abspath(args.path or ".")
    if not os.path.isdir(root):
        die("扫描目录不存在" if signals_only else f"目录不存在: {root}", code=1)

    signals: dict[str, Any] = {"startup": _scan_startup_dependencies(root)}
    if signals_only:
        ok({"signals": signals}, note="只读线索，需沿启动代码核对实际依赖与隔离范围")
        return
    signals["root"] = root

    # 优先级 1: 根目录已有 cds-compose.yml 就直接返回（SSOT）
    # --force-rescan 跳过此步
    force_rescan = getattr(args, "force_rescan", False)
    cds_compose_path = os.path.join(root, "cds-compose.yml")
    if os.path.exists(cds_compose_path) and not force_rescan:
        try:
            with open(cds_compose_path, "r", encoding="utf-8") as f:
                yaml_content = f.read()
            signals["source"] = "cds-compose.yml"
            signals["bytes"] = len(yaml_content)
            _emit_scan_result(args, yaml_content, signals,
                              note="读取仓库根 cds-compose.yml（SSOT）")
            return
        except Exception as e:
            # 读不出来落到优先级 2
            signals["cdsComposeReadError"] = str(e)

    # 优先级 2: 解析 docker-compose.*.yml
    compose_candidates = sorted([f for f in os.listdir(root)
                                 if f.startswith("docker-compose") and f.endswith((".yml", ".yaml"))])
    signals["composeFiles"] = compose_candidates

    if compose_candidates:
        # 选最具代表性的:dev > local > 无后缀(prod-ish) > prod
        # name 形态:docker-compose.yml / docker-compose.dev.yml / docker-compose.local.yaml
        # stem 提取:去 .yml/.yaml 后缀 → 去 docker-compose 前缀 → 剩下中段就是 stem('' / 'dev' / 'local' / ...)
        priority = {"dev": 0, "local": 1, "": 2, "prod": 3}
        def rank(name: str) -> int:
            stem = name
            for ext in (".yaml", ".yml"):
                if stem.endswith(ext):
                    stem = stem[: -len(ext)]
                    break
            stem = stem.replace("docker-compose", "", 1).lstrip(".")
            return priority.get(stem, 99)
        compose_candidates.sort(key=rank)
        chosen = compose_candidates[0]
        signals["composeChosen"] = chosen
        try:
            services = _parse_compose_services(os.path.join(root, chosen))
            if services:
                # Phase 4:_yaml_from_compose_services 现在返回 (yaml, extras),
                # extras 含 orms / schemafulInfra 等给 signals 用
                yaml_content, extras = _yaml_from_compose_services(root, services)
                signals["source"] = f"docker-compose ({chosen})"
                signals["servicesCount"] = len(services)
                if extras.get("orms"):
                    signals["orms"] = extras["orms"]
                if extras.get("schemafulInfra"):
                    signals["schemafulInfra"] = extras["schemafulInfra"]
                if extras.get("deployModes"):
                    signals["deployModes"] = extras["deployModes"]
                # ORM 注入摘要(给用户一眼看到 migration 已自动注入)
                orm_summary = ""
                if extras.get("orms"):
                    pairs = ", ".join(f"{svc}={orm}" for svc, orm in extras["orms"].items())
                    orm_summary = f";已注入 ORM migration: {pairs}"
                _emit_scan_result(args, yaml_content, signals,
                                  note=f"从 {chosen} 解析出 {len(services)} 个服务{orm_summary}")
                return
        except Exception as e:
            signals["composeParseError"] = str(e)

    # 优先级 2.5: 扫描一层子目录中的 docker-compose 文件（记录到 signals，不展开）
    skipped_compose: list[str] = []
    try:
        for sub in sorted(os.listdir(root)):
            if sub.startswith(".") or sub in {"node_modules", "dist", "build", "target",
                                              ".git", ".cds-repos", "venv", ".venv"}:
                continue
            sub_path = os.path.join(root, sub)
            if not os.path.isdir(sub_path):
                continue
            for fname in os.listdir(sub_path):
                if fname.startswith("docker-compose") and fname.endswith((".yml", ".yaml")):
                    skipped_compose.append(f"{sub}/{fname}")
    except Exception:
        pass
    if skipped_compose:
        signals["skippedComposeFiles"] = skipped_compose

    # 优先级 3: monorepo 扫描 + 骨架兜底
    modules = _detect_modules(root)
    signals["modules"] = [{"dir": m["dir"], "kind": m["kind"]} for m in modules]
    # Issue #561 / #560:把每个 java 模块的 JDK 版本 / 端口 / 运行时依赖暴露给 Agent
    java_signals: list[dict] = []
    aggregated_deps: set[str] = set()
    warnings: list[str] = []
    for m in modules:
        if m.get("kind") != "java":
            continue
        info = {
            "service": m.get("_service_name") or m.get("dir"),
            "javaVersion": m.get("_java_version"),
            "image": m.get("image"),
            "port": m.get("port"),
        }
        run_args = m.get("_spring_run_args") or {}
        if run_args.get("profile"):
            info["profile"] = run_args["profile"]
        if run_args.get("needsTls12"):
            info["needsTls12"] = True
        deps = m.get("_runtime_deps") or {}
        missing = [k for k, v in deps.items() if v]
        if missing:
            info["runtimeDeps"] = missing
            for d in missing:
                aggregated_deps.add(d)
        java_signals.append(info)
        if not m.get("_java_version"):
            warnings.append(
                f"{info['service']}: 未在 pom 中识别 java.version,默认 JDK17"
                "; 如需 Java 8/11/21 请显式声明"
            )
    if java_signals:
        signals["javaModules"] = java_signals
    if aggregated_deps:
        signals["missingInfra"] = sorted(aggregated_deps)
        warnings.append(
            "后端检测到 " + ", ".join(sorted(aggregated_deps))
            + " 配置但 compose 未生成对应 infra; 请人工补齐或复用共享 infra"
        )
    # Issue #560:Vite 前端引用 VITE_*_API_* env 但 compose 是否注入,聚合为 signals
    vite_modules: list[dict] = []
    for m in modules:
        if m.get("kind") != "node":
            continue
        sub_full = os.path.join(root, m["dir"]) if m["dir"] != "." else root
        keys = _detect_vite_api_env_keys(sub_full)
        if keys:
            vite_modules.append({"service": m.get("dir"), "apiEnvKeys": keys})
    if vite_modules:
        signals["frontendApiEnv"] = vite_modules
        # 没有 java 服务时,前端 env 没法自动指向,提醒用户
        has_java = any(m.get("kind") == "java" for m in modules)
        if not has_java:
            warnings.append(
                "前端引用 VITE_*_API_* env 但本仓库未识别后端服务,"
                "请人工在 environment 段填写 API 地址"
            )
    # Issue #544 / mdimp 缺陷 #2:嵌套子目录 docker-compose 实际合并 infra 进生成 YAML
    # 不只是标 partial,把 mysql/redis/rabbitmq 等 service 真的拿过来
    # Issue #567 缺陷 #6:嵌套 compose 合并时,把 service.volumes / build.context 里
    # 的相对路径 (./xxx) 前缀重写成 <nested-dir>/xxx,否则 docker compose up 从项目根
    # 找 ./docker/mysql/init 会 ENOENT(实际文件在 imp-platform/docker/mysql/init)
    merged_nested_infra: dict[str, dict] = {}
    merged_from_files: list[str] = []
    if skipped_compose:
        for rel in skipped_compose:
            full = os.path.join(root, rel)
            nested_dir = os.path.dirname(rel).replace(os.sep, "/")  # imp-platform
            try:
                nested_services = _parse_compose_services(full) or {}
            except Exception:
                continue
            for name, svc in nested_services.items():
                if not isinstance(svc, dict):
                    continue
                image = svc.get("image", "") or ""
                # 只合并 infra(命中 _INFRA_TEMPLATES),应用 service 由 monorepo 扫描负责
                if not _is_infra_image(image):
                    continue
                # 同名优先保留先到的(避免多个嵌套 compose 撞名)
                if name in merged_nested_infra:
                    continue
                # Issue #567 缺陷 #6:相对路径 volumes 前缀重写
                if nested_dir:
                    svc = _rewrite_compose_relative_paths(svc, nested_dir)
                merged_nested_infra[name] = svc
            if rel not in merged_from_files:
                merged_from_files.append(rel)
        if merged_nested_infra:
            signals["mergedInfraFromNested"] = sorted(merged_nested_infra.keys())
            signals["mergedFromFiles"] = merged_from_files
        # 仍标 partial,部署者需复核合并质量(端口/挂载等可能与 CDS 共享 infra 不一致)
        signals["status"] = "partial"
        signals["partialReason"] = (
            f"子目录存在 {len(skipped_compose)} 个 docker-compose 文件,"
            f"已自动合并 {len(merged_nested_infra)} 个 infra service;"
            "请复核端口与挂载是否与 CDS 共享 infra 一致"
        )
    if warnings:
        signals.setdefault("warnings", []).extend(warnings)
        # 有 warning 一律降为 partial,Agent 不能盲目把它当成完整 compose 部署
        signals["status"] = "partial"
    # Issue #544 / #561 / #566 缺陷 #3:对 missingInfra 自动生成 infra service
    # 来源:1) scan 检测到的 mysql/redis/rabbitmq/minio 等关键字 → _INFRA_TEMPLATES
    #      2) 嵌套 compose 已合并的 service(跳过同类,避免重复)
    auto_infra_services: dict[str, dict] = {}
    auto_infra_added: list[str] = []
    nested_infra_kinds = set()
    for svc in merged_nested_infra.values():
        tpl = _find_infra_template(svc.get("image", "") or "")
        if tpl:
            nested_infra_kinds.add(tpl["name"])
    for dep in sorted(aggregated_deps):
        # 已经在嵌套 compose 中合并过的同类 infra,不再重复生成
        if dep in nested_infra_kinds:
            continue
        # v0.6.6:nacos 现在有标准 infra template(standalone + 鉴权关闭),走通用流程
        # 找模板:redis → _INFRA_TEMPLATES.match=["redis"]
        tpl = None
        for t in _INFRA_TEMPLATES:
            if dep in t["match"] or dep == t["name"]:
                tpl = t
                break
        if not tpl:
            continue
        # 用 template 名做 service 名(redis/mysql/...),避免和 monorepo 服务撞名
        if tpl["name"] in auto_infra_services:
            continue
        svc_def: dict = {"image": tpl["image"]}
        if tpl.get("service_env"):
            svc_def["environment"] = dict(tpl["service_env"])
        if tpl.get("service_command"):
            svc_def["command"] = tpl["service_command"]
        svc_def["ports"] = [tpl["container_port"]]
        # x-cds-auto: 标记为 cdscli 自动生成,Agent / 部署者一眼看到不是手写
        svc_labels = {"cds.auto-generated": "true",
                      "cds.source": f"missingInfra={dep}"}
        # v0.6.6:模板可声明额外 labels(如 nacos 要 cds.no-http-readiness 跳 HTTP probe)
        if tpl.get("service_labels"):
            svc_labels.update(tpl["service_labels"])
        svc_def["labels"] = svc_labels
        auto_infra_services[tpl["name"]] = svc_def
        auto_infra_added.append(tpl["name"])
    if auto_infra_added:
        signals["autoInfraGenerated"] = sorted(auto_infra_added)

    # 把 nested + auto-generated infra 合并;同名时 nested 优先(用户手写优先级更高)
    final_infra = dict(auto_infra_services)
    for name, svc in merged_nested_infra.items():
        final_infra[name] = svc

    # Issue #567 缺陷 #7:抑制已被合并/自动生成的 infra 在 missingInfra/warnings 中的噪音
    # 计算实际还缺的 infra:aggregated_deps - (nested + auto-generated)
    covered_kinds = set(nested_infra_kinds) | set(auto_infra_added)
    truly_missing = sorted(d for d in aggregated_deps if d not in covered_kinds)
    if covered_kinds:
        if truly_missing:
            signals["missingInfra"] = truly_missing
            # 重写 warnings:把列表中提到的"全部 deps"改成"真正还缺的"
            new_warnings = []
            for w in (signals.get("warnings") or []):
                if "后端检测到" in w and "compose 未生成对应 infra" in w:
                    new_warnings.append(
                        "后端检测到 " + ", ".join(truly_missing) +
                        " 配置但 compose 未生成对应 infra; 请人工补齐或复用共享 infra"
                    )
                else:
                    new_warnings.append(w)
            signals["warnings"] = new_warnings
        else:
            # 完全覆盖,清掉 missingInfra/warnings 噪音(verify 不再 WARN scan-missing-infra/scan-warning)
            signals.pop("missingInfra", None)
            old = signals.get("warnings") or []
            kept = [w for w in old if not (
                "后端检测到" in w and "compose 未生成对应 infra" in w
            )]
            if kept:
                signals["warnings"] = kept
            else:
                signals.pop("warnings", None)

    yaml_content = _yaml_from_modules(root, modules,
                                      infra_services=final_infra,
                                      scan_signals=signals)
    signals["source"] = "monorepo-scan" if modules else "skeleton"
    _emit_scan_result(args, yaml_content, signals,
                      note=f"通过子目录扫描识别 {len(modules)} 个模块" if modules
                           else "未识别已知栈，输出骨架 YAML，请手动补全")
    return


# ── cdscli scan 辅助函数（2026-04-30 Week 4.8 Round 3） ──

def _rewrite_compose_relative_paths(svc: dict, nested_dir: str) -> dict:
    """Issue #567 缺陷 #6:嵌套 docker-compose.yml 合并到顶层 cds-compose.yml 时,
    把 service 里所有 ./xxx 相对路径重写成 <nested_dir>/xxx,让 docker compose up
    从项目根能正确找到 init.sql / conf.d 等挂载点。

    覆盖字段: volumes (str list), build.context (str / dict), env_file (str / list)。
    nested_dir 已经是相对项目根的 posix 路径(如 'imp-platform')。
    """
    if not nested_dir:
        return svc

    def _rewrite(p):
        if not isinstance(p, str):
            return p
        if p == ".":
            return f"./{nested_dir}"
        if p.startswith("./"):
            return f"./{nested_dir}/{p[2:]}"
        # 已是绝对路径或命名 volume(无 ./ 前缀)不改
        return p

    out = dict(svc)
    # volumes: ["./docker/mysql/init:/docker-entrypoint-initdb.d:ro", ...]
    vols = out.get("volumes")
    if isinstance(vols, list):
        new_vols = []
        for v in vols:
            if isinstance(v, str) and ":" in v:
                parts = v.split(":")
                parts[0] = _rewrite(parts[0])
                new_vols.append(":".join(parts))
            elif isinstance(v, dict):
                # long-form: { type: bind, source: ./xxx, target: /yyy }
                vd = dict(v)
                if vd.get("source"):
                    vd["source"] = _rewrite(vd["source"])
                new_vols.append(vd)
            else:
                new_vols.append(v)
        out["volumes"] = new_vols
    # build: ./xxx | { context: ./xxx, dockerfile: ... }
    build = out.get("build")
    if isinstance(build, str):
        out["build"] = _rewrite(build)
    elif isinstance(build, dict) and build.get("context"):
        bd = dict(build)
        bd["context"] = _rewrite(bd["context"])
        out["build"] = bd
    # env_file: "./xxx" | ["./xxx", ...]
    ef = out.get("env_file")
    if isinstance(ef, str):
        out["env_file"] = _rewrite(ef)
    elif isinstance(ef, list):
        out["env_file"] = [_rewrite(x) for x in ef]
    return out


def _parse_compose_services(path: str) -> dict:
    """解析 docker-compose 的 services 段。优先 PyYAML，无则用正则兜底（够用）。"""
    with open(path, "r", encoding="utf-8") as f:
        text = f.read()
    try:
        import yaml  # type: ignore
        doc = yaml.safe_load(text) or {}
        return doc.get("services") or {}
    except ImportError:
        return _parse_compose_services_regex(text)


def _strip_dot_slash(p: str) -> str:
    """Strip a leading literal './' prefix from a path string.

    Bugbot fix(PR #521 第十二轮 Bug 2)— Python 的 `str.lstrip("./")` 是按
    *字符集* 删,不是按 *前缀* 删:
        '../sibling'.lstrip('./')   == 'sibling'   (错!应该保留 ../)
        '...hidden'.lstrip('./')    == 'hidden'    (错!应该保留 ...)
        './app'.lstrip('./')        == 'app'       (碰巧正确)
    必须用 removeprefix(Python 3.9+) 或显式 startswith 切片。
    """
    if p.startswith("./"):
        return p[2:]
    return p


# Bugbot fix(PR #521 第十二轮 Bug 1)— 与 TS isAppSourceMount(cds/src/services/
# compose-parser.ts)对齐:任意 ./ 挂载不算 app source,要排除 init script /
# 配置文件挂载,否则 mysql 这种自带 ./init.sql:/docker-entrypoint-initdb.d/init.sql
# 的 infra 会被 verify 误判为 app,_verify_schemaful_db_migration 漏 schemaful
# DB 检测,触发假 app-specific 错误。
_INIT_SCRIPT_TARGET_PREFIXES = (
    "/docker-entrypoint-initdb.d/",  # mysql / postgres / mongodb 标准初始化目录
    "/etc/",                          # 通用配置(redis.conf 等)
    "/usr/local/etc/",                # 通用配置变种
    "/init/",                         # 自定义 init 脚本约定路径
)
_CONFIG_FILE_EXT_RE_PATTERN = r"\.(sql|conf|cnf|ini|json|ya?ml|env|sh|properties|xml|toml)$"


def _is_app_source_mount(volume_str: str) -> bool:
    """单条 docker-compose 挂载条目是不是"应用源码"挂载(排除 init/配置)。

    与 TS isAppSourceMount 完全对齐。`./init.sql:/docker-entrypoint-initdb.d/init.sql:ro`
    类配置挂载返回 False,普通 ./app:/app 类源码挂载返回 True。
    """
    import re
    if not isinstance(volume_str, str):
        return False
    parts = volume_str.split(":")
    source = parts[0]
    target = parts[1] if len(parts) > 1 else ""
    if not (source.startswith("./") or source == "."):
        return False
    # 1. 目标路径属于 init / 配置目录 → 不算 app source
    if any(target.startswith(t) for t in _INIT_SCRIPT_TARGET_PREFIXES):
        return False
    # 2. 源路径以单文件配置扩展名结尾 → 不算 app source
    if re.search(_CONFIG_FILE_EXT_RE_PATTERN, source, re.IGNORECASE):
        return False
    return True


def _rewrite_env_value_with_infra_aliases(value: str, present_infra_names: set[str]) -> str:
    """把 docker-compose 里硬编码的连接字符串替换成 cdscli 模板的 ${VAR} 引用。

    例:
      `mongodb://admin:admin123@mongodb:27017` → `${MONGODB_URL}`
      `mysql://app:secret@mysql:3306/app`     → `${DATABASE_URL}`
      `redis://redis:6379`                     → `${REDIS_URL}`

    只替换:
      - 命中 _INFRA_TEMPLATES 任一已识别 infra(pres_infra_names 里有)
      - 用 service name 作 host 部分(确保引用的是同项目容器)

    没命中模板 / 没识别 infra 的连接串保持原样,carry over。
    """
    if not value or not isinstance(value, str):
        return value
    import re
    # mongodb://user:pass@host:port[/db][?...]
    # mysql://user:pass@host:port[/db]
    # redis://[:pass@]host:port[/db]
    # postgres://user:pass@host:port/db
    patterns: list[tuple[str, str, str]] = [
        # (regex, alias_var, infra_template_name) — alias 用 CDS_* 前缀(Phase 8 命名规范)
        (r"^mongodb(\+srv)?://[^@]+@(\w[\w-]*):", "CDS_MONGODB_URL", "mongodb"),
        (r"^mysql://[^@]+@(\w[\w-]*):", "CDS_DATABASE_URL", "mysql"),
        (r"^postgresql?://[^@]+@(\w[\w-]*):", "CDS_DATABASE_URL", "postgres"),
        (r"^redis://[^@]*@?(\w[\w-]*):", "CDS_REDIS_URL", "redis"),
        (r"^amqp://[^@]+@(\w[\w-]*):", "CDS_AMQP_URL", "rabbitmq"),
    ]
    for pat, alias, tpl_name in patterns:
        m = re.match(pat, value)
        if m and tpl_name in present_infra_names:
            return f"${{{alias}}}"
    return value


def _parse_compose_services_regex(text: str) -> dict:
    """无 PyYAML 时的正则降级:抽取 services 段下每个 service 的 image / build 配置。"""
    import re
    services: dict[str, dict] = {}

    def parse_inline_list(raw: str) -> list[str]:
        """Parse a simple YAML inline string list: ['a', "b", c]."""
        items: list[str] = []
        for part in raw.split(","):
            item = part.strip()
            if not item:
                continue
            items.append(item.strip().strip('"\''))
        return items

    # 找到 services: 段
    m = re.search(r"^services:\s*\n", text, re.MULTILINE)
    if not m:
        return services
    body = text[m.end():]
    # 直到下一个顶层 key（^[a-z]）
    end_m = re.search(r"^[a-z][\w-]*:\s*$", body, re.MULTILINE)
    if end_m:
        body = body[:end_m.start()]

    # 按 service 名称切块（缩进 2 空格的 key）
    blocks = re.split(r"\n  ([a-z][\w-]+):\s*\n", "\n" + body)
    # blocks[0] 是 services: 之前的文本（弃）；之后两两成对：name, content
    for i in range(1, len(blocks) - 1, 2):
        name = blocks[i]
        content = blocks[i + 1]
        svc: dict[str, Any] = {"name": name}
        img = re.search(r"^\s{4}image:\s*(.+)$", content, re.MULTILINE)
        if img:
            svc["image"] = img.group(1).strip().strip('"\'')
        build = re.search(r"^\s{4}build:", content, re.MULTILINE)
        if build:
            ctx = re.search(r"^\s{6}context:\s*(.+)$", content, re.MULTILINE)
            df = re.search(r"^\s{6}dockerfile:\s*(.+)$", content, re.MULTILINE)
            svc["build"] = {
                "context": (ctx.group(1).strip().strip('"\'') if ctx else "."),
                "dockerfile": (df.group(1).strip().strip('"\'') if df else None),
            }
        ports_block = re.search(r"^ {4}ports:\s*\n((?: {6}-\s+.+(?:\n|$))+)", content, re.MULTILINE)
        if ports_block:
            svc["ports"] = [
                p.strip().lstrip("- ").strip().strip('"\'')
                for p in ports_block.group(1).strip().split("\n") if p.strip()
            ]
        else:
            ports_inline = re.search(r"^\s{4}ports:\s*\[(.+)\]\s*$", content, re.MULTILINE)
            if ports_inline:
                svc["ports"] = parse_inline_list(ports_inline.group(1))
        # Phase 3:解析 volumes 段(给 yaml carry-over 用)。只支持短格式 list:
        #   volumes:
        #     - "./init.sql:/docker-entrypoint-initdb.d/init.sql:ro"
        #     - mysql_data:/var/lib/mysql
        # 长格式 dict({source, target}) 兜底跑不到这里(yaml.safe_load 优先),不补。
        volumes_block = re.search(r"^ {4}volumes:\s*\n((?: {6}-\s+.+(?:\n|$))+)", content, re.MULTILINE)
        if volumes_block:
            svc["volumes"] = [
                p.strip().lstrip("- ").strip().strip('"\'')
                for p in volumes_block.group(1).strip().split("\n") if p.strip()
            ]
        else:
            volumes_inline = re.search(r"^\s{4}volumes:\s*\[(.+)\]\s*$", content, re.MULTILINE)
            if volumes_inline:
                svc["volumes"] = parse_inline_list(volumes_inline.group(1))
        # Phase 3:解析 environment 段(给 _rewrite_env_value_with_infra_aliases 用)
        # 支持两种 yaml 形式 — dict 和 list
        env_dict_block = re.search(r"^ {4}environment:\s*\n((?: {6}\w[\w_-]*:\s*.+(?:\n|$))+)", content, re.MULTILINE)
        if env_dict_block:
            env: dict[str, str] = {}
            for line in env_dict_block.group(1).split("\n"):
                m = re.match(r"^\s{6}(\w[\w_-]*):\s*(.+)$", line)
                if m:
                    env[m.group(1)] = m.group(2).strip().strip('"\'')
            if env:
                svc["environment"] = env
        else:
            env_list_block = re.search(r"^\s{4}environment:\s*\n((?:\s{6}-\s+.+\n)+)", content, re.MULTILINE)
            if env_list_block:
                svc["environment"] = [
                    p.strip().lstrip("- ").strip().strip('"\'')
                    for p in env_list_block.group(1).strip().split("\n") if p.strip()
                ]
        # CDS labels 在无 PyYAML 的降级路径也必须保留。入口名称、页面路径和
        # 主入口识别都以这些 label 为 SSOT，静默丢弃会重新制造错误入口。
        labels_dict_block = re.search(
            r"^ {4}labels:\s*\n((?: {6}[\w.-]+:\s*.+(?:\n|$))+)",
            content,
            re.MULTILINE,
        )
        if labels_dict_block:
            labels: dict[str, str] = {}
            for line in labels_dict_block.group(1).split("\n"):
                label_match = re.match(r"^\s{6}([\w.-]+):\s*(.+)$", line)
                if label_match:
                    labels[label_match.group(1)] = label_match.group(2).strip().strip('"\'')
            if labels:
                svc["labels"] = labels
        else:
            labels_list_block = re.search(
                r"^ {4}labels:\s*\n((?: {6}-\s+.+(?:\n|$))+)",
                content,
                re.MULTILINE,
            )
            if labels_list_block:
                svc["labels"] = [
                    item.strip().lstrip("- ").strip().strip('"\'')
                    for item in labels_list_block.group(1).strip().split("\n") if item.strip()
                ]
        # Phase 3:解析 working_dir / command / depends_on(carry-over 用)
        wd = re.search(r"^\s{4}working_dir:\s*(.+)$", content, re.MULTILINE)
        if wd:
            svc["working_dir"] = wd.group(1).strip().strip('"\'')
        cmd = re.search(r"^\s{4}command:\s*(.+)$", content, re.MULTILINE)
        if cmd:
            svc["command"] = cmd.group(1).strip().strip('"\'')
        # depends_on:list 简写 [a, b] 或 - a / - b 缩进列表
        deps_inline = re.search(r"^\s{4}depends_on:\s*\[(.+)\]\s*$", content, re.MULTILINE)
        if deps_inline:
            svc["depends_on"] = [d.strip().strip('"\'') for d in deps_inline.group(1).split(",") if d.strip()]
        else:
            deps_block = re.search(r"^\s{4}depends_on:\s*\n((?:\s{6}-\s+.+\n)+)", content, re.MULTILINE)
            if deps_block:
                svc["depends_on"] = [
                    p.strip().lstrip("- ").strip().strip('"\'')
                    for p in deps_block.group(1).strip().split("\n") if p.strip()
                ]
        services[name] = svc
    return services


# 基础设施 image 关键词 → 是否为 infra
# ── 基础设施模板穷举(2026-05-01,Railway-style)──────────────────
# 每个模板:image / 容器 port / 容器初始化所需 env / 应用侧连接串。
# 命中规则:image name 包含任一 match_keywords 即认为是该 infra。
# password_keys 自动用 secrets.token_urlsafe(16) 生成,用户可改;
# 用 ${VAR} 引用让 service 段和 x-cds-env 段两边共享同一字符串。
#
# Phase 8 命名规范(2026-05-01):
#   - x-cds-env 顶层 key(global_env 第一项)**全部** CDS_ 前缀,
#     这是"CDS 自动生成 / 命名空间归 CDS 所有"的契约,避免和用户原项目
#     env 撞名(用户可能本来就有 MYSQL_PASSWORD,但和 CDS 生成的语义不同)
#   - service_env(容器内部)依然用上游 image 要求的 env 名(MYSQL_ROOT_PASSWORD
#     / POSTGRES_USER 等),value 引用 ${CDS_*} —— image 不变,容器内行为不变
#   - 应用侧连接串(URL)走 CDS_* 前缀,应用 env 引用 ${CDS_DATABASE_URL}
#     就能拿到完整字符串。一致性、不冲突、明示所有权
_INFRA_TEMPLATES: list[dict] = [
    {
        "name": "mongodb",
        "match": ["mongo"],
        "image": "mongo:8.0",
        "container_port": "27017",
        "service_env": {
            "MONGO_INITDB_ROOT_USERNAME": "${CDS_MONGO_USER}",
            "MONGO_INITDB_ROOT_PASSWORD": "${CDS_MONGO_PASSWORD}",
        },
        "global_env": [
            ("CDS_MONGO_USER", "root", False, "MongoDB root 用户名(CDS 命名空间)"),
            ("CDS_MONGO_PASSWORD", None, True, "MongoDB root 密码(CDS 自动随机生成)"),
            ("CDS_MONGODB_URL", "mongodb://${CDS_MONGO_USER}:${CDS_MONGO_PASSWORD}@mongodb:27017/admin?authSource=admin", False, "应用侧连接串(CDS 推导,可被应用 env 引用)"),
        ],
    },
    {
        "name": "redis",
        "match": ["redis"],
        "image": "redis:7-alpine",
        "container_port": "6379",
        "service_env": {},
        "service_command": "redis-server --requirepass ${CDS_REDIS_PASSWORD}",
        "global_env": [
            ("CDS_REDIS_PASSWORD", None, True, "Redis 密码(CDS 自动随机生成)"),
            ("CDS_REDIS_URL", "redis://:${CDS_REDIS_PASSWORD}@redis:6379/0", False, "应用侧连接串(CDS 推导)"),
        ],
    },
    {
        "name": "postgres",
        "match": ["postgres", "timescale"],
        "image": "postgres:16-alpine",
        "container_port": "5432",
        "schemaful": True,  # Phase 3:命中 schemaful DB 时,app command 自动加 wait-for 前缀
        "init_sql_path": "/docker-entrypoint-initdb.d/init.sql",
        "service_env": {
            "POSTGRES_USER": "${CDS_POSTGRES_USER}",
            "POSTGRES_PASSWORD": "${CDS_POSTGRES_PASSWORD}",
            "POSTGRES_DB": "${CDS_POSTGRES_DB}",
        },
        "global_env": [
            ("CDS_POSTGRES_USER", "postgres", False, "Postgres 用户名(CDS 命名空间)"),
            ("CDS_POSTGRES_PASSWORD", None, True, "Postgres 密码(CDS 自动随机生成)"),
            ("CDS_POSTGRES_DB", "app", False, "默认数据库(CDS 命名空间)"),
            ("CDS_DATABASE_URL", "postgresql://${CDS_POSTGRES_USER}:${CDS_POSTGRES_PASSWORD}@postgres:5432/${CDS_POSTGRES_DB}", False, "应用侧连接串(CDS 推导)"),
        ],
    },
    {
        "name": "mysql",
        "match": ["mysql", "mariadb"],
        "image": "mysql:8",
        "container_port": "3306",
        "schemaful": True,  # Phase 3:命中 schemaful DB 时,app command 自动加 wait-for 前缀
        "init_sql_path": "/docker-entrypoint-initdb.d/init.sql",
        "service_env": {
            "MYSQL_ROOT_PASSWORD": "${CDS_MYSQL_ROOT_PASSWORD}",
            "MYSQL_DATABASE": "${CDS_MYSQL_DATABASE}",
            "MYSQL_USER": "${CDS_MYSQL_USER}",
            "MYSQL_PASSWORD": "${CDS_MYSQL_PASSWORD}",
        },
        "global_env": [
            ("CDS_MYSQL_ROOT_PASSWORD", None, True, "MySQL root 密码(CDS 自动随机生成)"),
            ("CDS_MYSQL_DATABASE", "app", False, "默认数据库(CDS 命名空间)"),
            ("CDS_MYSQL_USER", "app", False, "应用专用用户(CDS 命名空间)"),
            ("CDS_MYSQL_PASSWORD", None, True, "应用密码(CDS 自动随机生成)"),
            ("CDS_DATABASE_URL", "mysql://${CDS_MYSQL_USER}:${CDS_MYSQL_PASSWORD}@mysql:3306/${CDS_MYSQL_DATABASE}", False, "应用侧连接串(CDS 推导)"),
        ],
    },
    {
        "name": "sqlserver",
        "match": ["mssql", "sql-server", "mcr.microsoft.com/mssql"],
        "image": "mcr.microsoft.com/mssql/server:2022-latest",
        "container_port": "1433",
        "schemaful": True,  # Phase 3:命中 schemaful DB 时,app command 自动加 wait-for 前缀
        "service_env": {
            "ACCEPT_EULA": "Y",
            "MSSQL_SA_PASSWORD": "${CDS_SQLSERVER_SA_PASSWORD}",
            "MSSQL_PID": "Developer",
        },
        "global_env": [
            ("CDS_SQLSERVER_SA_PASSWORD", None, True, "SQL Server SA 密码(CDS 自动随机生成,长度 22,含字母+数字+`-`/`_`,符合默认密码策略)"),
            ("CDS_SQLSERVER_URL", "Server=sqlserver,1433;Database=master;User Id=sa;Password=${CDS_SQLSERVER_SA_PASSWORD};TrustServerCertificate=True;", False, "ADO.NET 连接串(CDS 推导)"),
        ],
    },
    {
        "name": "clickhouse",
        "match": ["clickhouse"],
        "image": "clickhouse/clickhouse-server:24-alpine",
        "container_port": "8123",
        "service_env": {
            "CLICKHOUSE_USER": "${CDS_CLICKHOUSE_USER}",
            "CLICKHOUSE_PASSWORD": "${CDS_CLICKHOUSE_PASSWORD}",
            "CLICKHOUSE_DB": "${CDS_CLICKHOUSE_DB}",
            "CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT": "1",
        },
        "global_env": [
            ("CDS_CLICKHOUSE_USER", "default", False, "ClickHouse 用户名(CDS 命名空间)"),
            ("CDS_CLICKHOUSE_PASSWORD", None, True, "ClickHouse 密码(CDS 自动随机生成)"),
            ("CDS_CLICKHOUSE_DB", "default", False, "默认数据库(CDS 命名空间)"),
            ("CDS_CLICKHOUSE_URL", "http://${CDS_CLICKHOUSE_USER}:${CDS_CLICKHOUSE_PASSWORD}@clickhouse:8123/${CDS_CLICKHOUSE_DB}", False, "应用侧 HTTP 连接串(CDS 推导)"),
        ],
    },
    {
        "name": "rabbitmq",
        "match": ["rabbitmq"],
        "image": "rabbitmq:3-management-alpine",
        "container_port": "5672",
        "service_env": {
            "RABBITMQ_DEFAULT_USER": "${CDS_RABBITMQ_USER}",
            "RABBITMQ_DEFAULT_PASS": "${CDS_RABBITMQ_PASSWORD}",
        },
        "global_env": [
            ("CDS_RABBITMQ_USER", "guest", False, "RabbitMQ 用户名(CDS 命名空间)"),
            ("CDS_RABBITMQ_PASSWORD", None, True, "RabbitMQ 密码(CDS 自动随机生成)"),
            ("CDS_AMQP_URL", "amqp://${CDS_RABBITMQ_USER}:${CDS_RABBITMQ_PASSWORD}@rabbitmq:5672/", False, "AMQP 连接串(CDS 推导)"),
        ],
    },
    {
        "name": "elasticsearch",
        "match": ["elasticsearch", "elastic"],
        "image": "docker.elastic.co/elasticsearch/elasticsearch:8.11.0",
        "container_port": "9200",
        "service_env": {
            "discovery.type": "single-node",
            "xpack.security.enabled": "true",
            "ELASTIC_PASSWORD": "${CDS_ELASTIC_PASSWORD}",
            "ES_JAVA_OPTS": "-Xms512m -Xmx512m",
        },
        "global_env": [
            ("CDS_ELASTIC_PASSWORD", None, True, "Elasticsearch elastic 用户密码(CDS 自动随机生成)"),
            ("CDS_ELASTICSEARCH_URL", "http://elastic:${CDS_ELASTIC_PASSWORD}@elasticsearch:9200", False, "应用侧连接串(CDS 推导)"),
        ],
    },
    {
        "name": "minio",
        "match": ["minio"],
        "image": "minio/minio:latest",
        "container_port": "9000",
        "service_env": {
            "MINIO_ROOT_USER": "${CDS_MINIO_ROOT_USER}",
            "MINIO_ROOT_PASSWORD": "${CDS_MINIO_ROOT_PASSWORD}",
        },
        "service_command": "server /data --console-address :9001",
        "global_env": [
            ("CDS_MINIO_ROOT_USER", "minioadmin", False, "MinIO 管理用户(同时是 S3 access key,CDS 命名空间)"),
            ("CDS_MINIO_ROOT_PASSWORD", None, True, "MinIO 密码(CDS 自动随机生成,同时是 S3 secret key)"),
            ("CDS_S3_ENDPOINT", "http://minio:9000", False, "S3 API endpoint(CDS 推导)"),
            ("CDS_S3_ACCESS_KEY", "${CDS_MINIO_ROOT_USER}", False, "S3 access key(CDS 推导)"),
            ("CDS_S3_SECRET_KEY", "${CDS_MINIO_ROOT_PASSWORD}", False, "S3 secret key(CDS 推导)"),
        ],
    },
    {
        "name": "nats",
        "match": ["nats"],
        "image": "nats:2-alpine",
        "container_port": "4222",
        "service_env": {},
        # NATS 默认任何人都能连、能订阅任何主题。开认证只要 --user/--pass。
        # 与 redis 同一种写法:口令走 ${CDS_*} 占位,由 CDS 在 docker run 前解析。
        # (后端预设那条路把口令留在容器内展开、不进 argv;compose 这条路沿用 redis
        #  已有的取舍,见 https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.cds.md E49。)
        "service_command": "--user ${CDS_NATS_USER} --pass ${CDS_NATS_PASSWORD}",
        "global_env": [
            ("CDS_NATS_USER", "app", False, "NATS 账号(CDS 命名空间)"),
            ("CDS_NATS_PASSWORD", None, True, "NATS 口令(CDS 自动随机生成)"),
            ("CDS_NATS_URL", "nats://${CDS_NATS_USER}:${CDS_NATS_PASSWORD}@nats:4222", False,
             "应用侧连接串(CDS 推导)"),
        ],
    },
    {
        "name": "memcached",
        "match": ["memcached"],
        "image": "memcached:1-alpine",
        "container_port": "11211",
        "service_env": {},
        "global_env": [
            ("CDS_MEMCACHED_URL", "memcached:11211", False, "Memcached 连接串(CDS 命名空间)"),
        ],
    },
    {
        "name": "nginx",
        "match": ["nginx"],
        "image": "nginx:alpine",
        "container_port": "80",
        "service_env": {},
        "global_env": [],
    },
    # v0.6.6:Spring Cloud 项目(myTapd 等)需要 nacos 拿 datasource URL,
    # 否则 'Failed to configure a DataSource: url attribute is not specified'。
    # standalone + 关闭鉴权,带 cds.no-http-readiness 跳过 HTTP probe 误判。
    {
        "name": "nacos",
        "match": ["nacos"],
        "image": "nacos/nacos-server:v2.3.2-slim",
        "container_port": "8848",
        "service_env": {
            "MODE": "standalone",
            "NACOS_AUTH_ENABLE": "false",
        },
        "service_labels": {
            "cds.no-http-readiness": "true",
            "cds.readiness-timeout": "180",
        },
        "global_env": [],
    },
]


def _find_infra_template(image: str) -> dict | None:
    """根据 image 名查找匹配的基础设施模板;无匹配返回 None。"""
    if not image:
        return None
    img = image.lower().split(":")[0]
    for tpl in _INFRA_TEMPLATES:
        for kw in tpl["match"]:
            if kw in img:
                return tpl
    return None


def _is_infra_image(image: str) -> bool:
    return _find_infra_template(image) is not None


def _gen_password() -> str:
    """生成强随机密码:URL-safe + 长度 22(token_urlsafe(16) 出 22 字符)。

    Phase 3(2026-05-01)改动:**移除原 `!` 后缀**。
    历史:`!` 是为兜底 SQL Server 严格策略加的,但它出现在密码里就要 url-encode
    才能塞进连接串(如 `mysql://user:P@ss!@host`),实战中 url-encode 不到位
    导致 mysql client 解析失败 → "Access denied" 假象。token_urlsafe(16) 已含
    A-Z / a-z / 0-9 / - / _ 共 4 类字符,长度 22 远超 SQL Server 要求的 8 位
    最低长度 + 3 类字符(默认策略),完全合规且不需 url-encode。

    SQL Server 真要"必须含特殊字符"时,token_urlsafe 里的 `-` `_` 也算"非字母数字",
    一般能过策略校验。极端场景请在 cds-compose.yml 里手动改密码加 `!`(并自行
    url-encode 连接串)。
    """
    import secrets
    return secrets.token_urlsafe(16)


# Phase 8 — env 三色分类:导入后 CDS UI 强制用户感知 required;auto/infra-derived 自动跑
# - auto          : cdscli 自动生成或自动给定值(密码 / 默认值如 user='postgres' / 应用侧连接串模板)
# - required      : 用户必须填写,不填则 deploy block(value 是空 / TODO / 显式 required 标记)
# - infra-derived : 引用其他 ${VAR} 推导(连接串等),由 CDS 内部 infra 决定,用户不需要管
_REQUIRED_VALUE_MARKERS = ("TODO", "<填写", "<your-", "<YOUR_", "REPLACE_ME", "请填写")
# 这些 key 关键词命中且 value 为空 → required(用户必填的密钥/secret)
_SECRET_KEY_PATTERNS = ("PASSWORD", "SECRET", "TOKEN", "API_KEY", "APIKEY",
                        "ACCESS_KEY", "PRIVATE_KEY",
                        "OAUTH", "SMTP", "STRIPE", "TWILIO",
                        "SENDGRID", "MAILGUN", "S3_ACCESS_KEY", "S3_SECRET_KEY",
                        "AWS_ACCESS", "AWS_SECRET", "GOOGLE_CLIENT", "GITHUB_CLIENT")
# Bugbot fix(PR #521 第十三轮 Bug 2 后续)— 加 ACCESS_KEY 兜底,
# 之前 AI_ACCESS_KEY / WEBHOOK_ACCESS_KEY 等都漏检。Bug 2 把 fallback envs
# 路由经 _classify_env_kind 后,这个兜底必须能 catch 这类常见命名。


def _classify_env_kind(key: str, default: str | None, is_password: bool) -> tuple[str, str]:
    """分类 env 变量:返回 (kind, hint)。

    - is_password=True              → auto(cdscli 自动生成强密码)
    - default 含 "TODO" / "<填写>" → required(用户必填,deploy 前 block)
    - default 含 ${VAR}            → infra-derived(由 CDS infra 推导)
    - default 为空 + key 命中 _SECRET_KEY_PATTERNS → required
    - 其他(字面量默认值)           → auto
    """
    if is_password:
        return ("auto", "cdscli 自动生成的强密码")
    # Bugbot fix(PR #521 第十四轮 Bug 1)— ${VAR} 模板引用判定必须排在
    # 占位符 marker 检查之前。否则 `${REPLACE_ME_TOKEN}` 含子串 "REPLACE_ME"
    # 会被误归 required,而它实际是 infra-derived(由 CDS 自动推导),
    # 导致 deploy 被错误 block,让用户填一个本该自动算出来的值。
    if default and "${" in default:
        return ("infra-derived", "由 CDS 根据基础设施自动推导")
    # Bugbot fix(PR #521 第六轮)— case-insensitive,与 state.ts isPlaceholderValue
    # 保持一致。否则 cdscli 看 "Todo: fill" 不命中 → kind=auto;TS 后端看就命中
    # → 标 missing → 跨 boundary 不一致,占位符可能 silently 进容器
    if default:
        upper_default = default.upper()
        if any(m.upper() in upper_default for m in _REQUIRED_VALUE_MARKERS):
            return ("required", "请填写实际值")
    if not default:
        # Bugbot review:仅当 key 命中 secret 关键词(SECRET / PASSWORD / TOKEN /
        # KEY / PRIVATE / OAUTH / SMTP / API_KEY / S3_* / AWS_* 等)才标 required
        # 强制 deploy block;其它非密钥的空值变量(LOG_LEVEL / FEATURE_FLAGS 等)
        # 标 auto + 软提示,不阻塞 deploy(应用如果有内置默认或不依赖该 var,
        # 可以直接跑起来,不应该被 CDS 强制 block)
        key_upper = key.upper()
        if any(p in key_upper for p in _SECRET_KEY_PATTERNS):
            return ("required", f"请填写 {key}(密钥/凭据,可点「生成」按钮自动随机)")
        return ("auto", f"{key}(空值;应用若有内置默认可不填,或在 CDS UI 补充)")
    return ("auto", "默认值,可在 CDS UI 修改")


def _collect_required_envs_from_app_services(
    services: dict, app_names: list, present_global_keys: set
) -> dict:
    """扫描应用 service 的 environment 段,找出引用了 ${VAR} 但 VAR 不在
    cdscli 生成的 global_env_decls 里的变量 — 这些都是用户必填的。

    例如 Twenty docker-compose 里 server.environment 含:
      EMAIL_PASSWORD: ${EMAIL_PASSWORD}
      AUTH_GOOGLE_CLIENT_ID: ${AUTH_GOOGLE_CLIENT_ID}
    这两个 VAR 都没在 cdscli 模板里,本函数返回:
      {"EMAIL_PASSWORD": "", "AUTH_GOOGLE_CLIENT_ID": ""}
    主流程把它们注入 x-cds-env(空值)+ x-cds-env-meta(kind=required)。
    """
    import re
    found: dict[str, str] = {}
    # Bugbot fix(PR #521 第八轮)— 支持 mixed-case / lowercase env var 名,
    # docker-compose 常见 ${db_password} / ${Server__Port} 写法。POSIX env 名
    # 允许 [A-Za-z_][A-Za-z0-9_]*,跟着 docker-compose 的实际行为对齐
    var_re = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}")
    for name in app_names:
        svc = services.get(name) or {}
        env_section = svc.get("environment")
        env_pairs: list[tuple[str, str]] = []
        if isinstance(env_section, dict):
            env_pairs = [(str(k), str(v) if v is not None else "") for k, v in env_section.items()]
        elif isinstance(env_section, list):
            for item in env_section:
                if isinstance(item, str) and "=" in item:
                    k, _, v = item.partition("=")
                    env_pairs.append((k.strip(), v.strip()))
        for _, value in env_pairs:
            if not value:
                continue
            for m in var_re.finditer(value):
                var = m.group(1)
                fallback = m.group(2) or ""
                if var in present_global_keys:
                    continue
                # 跳过常见 docker-compose 内置(PWD / HOSTNAME 等)
                if var in ("PWD", "HOSTNAME", "PATH", "HOME", "USER"):
                    continue
                found.setdefault(var, fallback)
    return found


def _detect_app_port(svc: dict, root: str) -> tuple[str, str]:
    """启发式探测应用 service 的真实监听端口。

    Phase 3(2026-05-01)— 修 geo 实战根因 #5:webpack devServer.port=8000
    但 ports 段写 3000,proxy 直接 connection refused。

    优先级:
      1. compose 的 ports: 段(_first_port,既有行为),最权威
      2. webpack.config.js / webpack.config.ts 里的 devServer.port
      3. vite.config.{js,ts,mjs} 的 server.port
      4. package.json scripts 里 `--port N` / `-p N` / `PORT=N`
      5. .NET appsettings.Development.json 的 Kestrel.Endpoints.Http.Url
      6. .NET Properties/launchSettings.json 的 applicationUrl
      7. 兜底:返回 service 名 + image 推断的默认值(node→3000 / dotnet→5000)

    返回 (port, source) 元组,source 是命中的来源标识(给 signal 用)。
    """
    # 1. compose ports
    compose_port = _first_port(svc.get("ports") or [])
    if compose_port:
        return compose_port, "compose-ports"

    # 找应用源码目录(从 build context 或第一个相对 mount)
    src_dirs: list[str] = []
    build = svc.get("build")
    if isinstance(build, dict):
        ctx = build.get("context", ".")
        src_dirs.append(os.path.join(root, _strip_dot_slash(ctx)))
    elif isinstance(build, str):
        src_dirs.append(os.path.join(root, _strip_dot_slash(build)))
    for v in svc.get("volumes") or []:
        if not isinstance(v, str):
            continue
        host = v.split(":")[0]
        if host.startswith("./") or host == ".":
            src_dirs.append(os.path.join(root, _strip_dot_slash(host) or "."))
    if not src_dirs:
        src_dirs.append(root)

    import re
    for src in src_dirs:
        if not os.path.isdir(src):
            continue

        # 2. webpack
        for cand in ("webpack.config.js", "webpack.config.ts", "webpack.config.cjs", "webpack.config.mjs"):
            full = os.path.join(src, cand)
            if not os.path.exists(full):
                continue
            try:
                # Bugbot fix(PR #521 第九轮 Bug 4)— with-open 上下文管理,
                # 避免读异常时文件句柄泄漏(原 open(...).read() 写法,Python
                # 不保证立刻 close,且抛异常时 GC 才回收,扫描大仓库会累积)。
                with open(full, "r", encoding="utf-8", errors="ignore") as f:
                    text = f.read()
            except Exception:
                continue
            # Bugbot fix(PR #521 第五轮)— 删除全文 `port:\d+` 的 broad fallback。
            # 之前漏掉 devServer 块时,匹配任何 `port: 8080`(包括 proxy targets /
            # module federation port / 全局 webpack stats port),误返回错的端口。
            # 只信 devServer 块内的 port,失败就返空(让 _detect_app_port 走下一个
            # 候选 / 调用方决定不输出 ports 段)。
            m = re.search(r"devServer\s*:\s*\{[^}]*?port\s*:\s*(\d+)", text, re.DOTALL)
            if m:
                return m.group(1), f"webpack:{cand}"

        # 3. vite
        for cand in ("vite.config.js", "vite.config.ts", "vite.config.mjs", "vite.config.cjs"):
            full = os.path.join(src, cand)
            if not os.path.exists(full):
                continue
            try:
                with open(full, "r", encoding="utf-8", errors="ignore") as f:
                    text = f.read()
            except Exception:
                continue
            server_body = _extract_js_object_body(text, "server")
            if server_body:
                raw_port = _extract_top_level_numeric_prop(server_body, "port", 5)
                if raw_port:
                    validated = _normalize_port(raw_port)
                    if validated:
                        return validated, f"vite:{cand}"

        # 4. package.json scripts
        pkg = os.path.join(src, "package.json")
        if os.path.exists(pkg):
            try:
                import json as _json
                with open(pkg, "r", encoding="utf-8") as f:
                    pkg_doc = _json.load(f)
                scripts = pkg_doc.get("scripts") or {}
                # 优先看 dev / start
                for key in ("dev", "start", "serve"):
                    cmd = scripts.get(key) or ""
                    if not isinstance(cmd, str):
                        continue
                    m = re.search(r"--port[=\s]+(\d+)", cmd) or re.search(r"\s-p[=\s]+(\d+)", cmd) \
                        or re.search(r"PORT=(\d+)", cmd)
                    if m:
                        return m.group(1), f"package.json:scripts.{key}"
            except Exception:
                pass

        # 5/6. .NET
        for cand in ("appsettings.Development.json", "appsettings.json"):
            full = os.path.join(src, cand)
            if not os.path.exists(full):
                continue
            try:
                import json as _json
                with open(full, "r", encoding="utf-8") as f:
                    doc = _json.load(f)
                kestrel = doc.get("Kestrel") or {}
                eps = kestrel.get("Endpoints") or {}
                for ep in eps.values():
                    url = ep.get("Url") or ep.get("url") or ""
                    m = re.search(r":(\d+)", str(url))
                    if m:
                        return m.group(1), f"dotnet:{cand}"
            except Exception:
                continue
        ls = os.path.join(src, "Properties", "launchSettings.json")
        if os.path.exists(ls):
            try:
                import json as _json
                with open(ls, "r", encoding="utf-8") as f:
                    doc = _json.load(f)
                profiles = doc.get("profiles") or {}
                for prof in profiles.values():
                    url = prof.get("applicationUrl") or ""
                    m = re.search(r":(\d+)", str(url))
                    if m:
                        return m.group(1), "dotnet:launchSettings.json"
            except Exception:
                pass

    # Bugbot fix(PR #521 第五轮)— 删除 image-based 兜底猜测。
    # 之前任何 service 都返回 ("3000", "default:fallback") → worker / 后台
    # 队列消费者(没 ports 段 + 不监听 HTTP)被强行 emit ports: ["3000"],
    # 误导 cdscli verify + proxy 错路由。返回 ("", "no-signal") 让调用方
    # 据此判断是否输出 ports 段(老 _first_port 也是返 "" 的语义)。
    return "", "no-signal"


def _detect_app_infra_deps(
    env_dict: dict[str, str],
    explicit_deps: list[str],
    wait_targets: list[tuple[str, str]],
) -> list[tuple[str, str]]:
    """Per-app infra dep detection — pick the subset of wait_targets that
    THIS app actually references, instead of waiting for everything.

    `wait_targets` 包含**所有需要 TCP 探活的 infra**(schemaful DB +
    redis/mongodb/rabbitmq),不只是 schemaful DB。

    Bugbot fix(PR #521 第十一轮 Bug 1)— 之前 `_yaml_from_compose_services` 把
    全量 wait_targets 无脑套到每个 app(wait-for 命令 + depends_on),frontend
    只用 redis 也被注入 `until nc -z mysql 3306`,启动时白白等死掉的依赖。

    Detection sources (union):
      1. Explicit `depends_on` in this app's docker-compose entry
      2. Infra hostname appears in any of the app's env values
         (URL host / ADO.NET Server=name / `KEY=name` direct ref)

    Conservative fallback: if BOTH sources are empty (app has no env, no
    declared deps), include ALL targets — better over-wait than miss a
    real dep and crash on first DB query. This preserves the historic
    behavior for envless skeleton compose files while fixing the spam
    case where the app's env actually scopes its deps.
    """
    import re
    if not wait_targets:
        return []
    # Conservative fallback for projects with no env / no deps declared.
    if not env_dict and not explicit_deps:
        return list(wait_targets)

    deps: list[tuple[str, str]] = []
    explicit_set = set(explicit_deps)
    for tgt_name, tgt_port in wait_targets:
        if tgt_name in explicit_set:
            deps.append((tgt_name, tgt_port))
            continue
        # Match hostname as a token in env values:
        # - URL form:        mongodb://mongo:27017
        # - ADO.NET form:    Server=mysql,3306
        # - Direct host=name MYSQL_HOST=mysql
        # - Pure value:      mysql
        # Boundaries: start, [@/=,\s:], or end / [:,/;\s]
        host_re = re.compile(
            rf"(?:^|[@/=,\s:]){re.escape(tgt_name)}(?:[:,/;\s]|$)"
        )
        for v in env_dict.values():
            if host_re.search(str(v)):
                deps.append((tgt_name, tgt_port))
                break
    return deps


def _wrap_with_wait_for(command: str, infra_targets: list[tuple[str, str]]) -> str:
    """给 app command 前缀加 `until nc -z host port; do sleep 1; done && ...`。

    Phase 3 — 修 geo 实战根因 #2 的延伸:即使 Phase 2 兜底 deploy 起 infra,
    应用容器启动时 mongo / mysql 可能还没 ready 接受连接(初始化要 5-30s),
    应用一连就 crash。wait-for 用 `nc -z` 探活轮询直到 infra TCP 可达。

    幂等:如果原 command 里已经含 `nc -z` 或 `wait-for` 字样,不重复添加。

    infra_targets: list of (host, port) 二元组,如 [("mysql", "3306"), ("redis", "6379")]
    多个 infra 串行 wait,每个 1 秒间隔。

    设计取舍:为什么不用 `dockerize` / `wait-for-it.sh`?
    - 这俩都需要预装在镜像里(node/dotnet/python 镜像默认没有)
    - `nc` 在 alpine 里默认就有(busybox 自带),debian-slim 通过 `apt-get install -y netcat-openbsd` 自带
    - 直接用 sh 内置 `until ...` 语法,跨镜像兼容性最好
    """
    if not infra_targets:
        return command
    # 幂等:已含 wait 逻辑就不动
    if "nc -z" in command or "wait-for" in command or "dockerize" in command:
        return command
    waits = " && ".join(f"until nc -z {host} {port}; do sleep 1; done"
                        for host, port in infra_targets)
    # busybox nc 不支持 -z?其实支持。但 alpine 不带 netcat-openbsd,只有 busybox nc。
    # busybox nc 的 -z 行为是 connect-only(不发数据),我们要的就是这个。
    return f"{waits} && {command}"


# ── Phase 4(2026-05-01): ORM 识别 + migration 命令注入 ─────────────
#
# 北极星:让"任意 mysql/postgres/sqlserver 项目接 CDS"端到端跑通。Phase 1+2
# 修了 env 嵌套 + infra 自动起,Phase 3 修了 yaml 生成,但应用启动后第一件事
# 是 connect → query → "Table 'x.users' doesn't exist",**因为 schema 还没建**。
# Phase 4 自动检测项目用的 ORM,把 migration 命令前缀注入应用 command,让
# `<wait-for-db> && <migrate> && <原 command>` 一气呵成。

_ORM_TEMPLATES: list[dict] = [
    {
        "kind": "prisma",
        "label": "Prisma ORM",
        # 命中 prisma/schema.prisma 即认定 prisma 项目
        "detect_files": ["prisma/schema.prisma"],
        # detect_extra 用于二次确认,格式 (相对路径, 文件内必须含的子串)
        "detect_extra": [],
        # 注入到应用 command 启动前缀的 migration 命令
        "migrate_cmd": "npx prisma migrate deploy",
        # dev mode seed 命令(可选,目前没用到 — 给 Phase 4.3 dev/prod 模式用)
        "seed_cmd": "npx prisma db seed",
        # 用户文档链接,生成 yaml 注释里带上方便点击查
        "doc_url": "https://www.prisma.io/docs/orm/prisma-migrate",
    },
    {
        "kind": "ef-core",
        "label": "Entity Framework Core",
        # ef-core 不靠单一文件,靠 .csproj 含 Microsoft.EntityFrameworkCore 包引用
        "detect_files": [],
        "detect_glob": ["**/*.csproj"],
        "detect_extra": [("**/*.csproj", "Microsoft.EntityFrameworkCore")],
        # 必须先 dotnet tool restore(因为 dotnet-ef 是 global tool 需要 manifest)
        # 没 manifest 会失败 — Phase 4 的 verify 会提醒用户加 .config/dotnet-tools.json
        "migrate_cmd": "dotnet tool restore && dotnet ef database update",
        "seed_cmd": None,
        "doc_url": "https://learn.microsoft.com/en-us/ef/core/managing-schemas/migrations/",
    },
    {
        "kind": "typeorm",
        "label": "TypeORM",
        "detect_files": ["package.json"],
        "detect_extra": [("package.json", "typeorm")],
        "migrate_cmd": "npm run migration:run",
        "seed_cmd": None,
        "doc_url": "https://typeorm.io/migrations",
    },
    {
        "kind": "sequelize",
        "label": "Sequelize",
        "detect_files": ["package.json"],
        "detect_extra": [("package.json", "sequelize-cli")],
        "migrate_cmd": "npx sequelize-cli db:migrate",
        "seed_cmd": "npx sequelize-cli db:seed:all",
        "doc_url": "https://sequelize.org/docs/v6/other-topics/migrations/",
    },
    {
        "kind": "rails",
        "label": "Rails ActiveRecord",
        "detect_files": ["Gemfile"],
        "detect_extra": [("Gemfile", "rails")],
        "migrate_cmd": "bundle exec rails db:migrate",
        "seed_cmd": "bundle exec rails db:seed",
        "doc_url": "https://guides.rubyonrails.org/active_record_migrations.html",
    },
    {
        "kind": "flyway",
        "label": "Flyway",
        # flyway 通常作 sidecar 容器单独跑;这里识别只是给个提示让用户知道
        # cdscli 暂不主动注入(flyway 是独立进程,不该塞进应用 command)
        "detect_files": ["flyway.conf"],
        "detect_extra": [],
        "migrate_cmd": None,  # 不注入,让用户单独跑 flyway 容器
        "seed_cmd": None,
        "doc_url": "https://flywaydb.org/documentation/command/migrate",
    },
]


def _detect_orm(app_dir: str) -> dict | None:
    """探测应用目录用的 ORM。返回 {kind, label, migrate_cmd, seed_cmd, ...} 或 None。

    探测顺序按 _ORM_TEMPLATES 数组顺序,第一个命中即返回(prisma > ef-core > typeorm
    > sequelize > rails > flyway)。同一项目混用多 ORM 罕见,真出现以靠前的为准。

    探测规则:
      1. detect_files 里所有文件都必须存在
      2. 如果有 detect_glob,glob 必须命中至少 1 个文件
      3. 如果有 detect_extra,对应文件必须含指定子串
      所有条件 AND 关系。
    """
    import glob
    import re

    for tpl in _ORM_TEMPLATES:
        ok = True

        # detect_files 全部存在
        for rel in tpl.get("detect_files", []):
            if not os.path.exists(os.path.join(app_dir, rel)):
                ok = False
                break
        if not ok:
            continue

        # detect_glob 命中
        glob_patterns = tpl.get("detect_glob", [])
        if glob_patterns:
            glob_hit = False
            for pattern in glob_patterns:
                # 支持 ** 递归
                matches = glob.glob(os.path.join(app_dir, pattern), recursive=True)
                if matches:
                    glob_hit = True
                    break
            if not glob_hit:
                ok = False
        if not ok:
            continue

        # detect_extra:对应文件含子串
        for rel_pattern, must_contain in tpl.get("detect_extra", []):
            # rel_pattern 可能是 glob(*.csproj),也可能是直接路径(package.json)
            candidates: list[str]
            if "*" in rel_pattern:
                candidates = glob.glob(os.path.join(app_dir, rel_pattern), recursive=True)
            else:
                full = os.path.join(app_dir, rel_pattern)
                candidates = [full] if os.path.exists(full) else []
            if not candidates:
                ok = False
                break
            # 任一候选文件含子串就算命中
            extra_hit = False
            for cand in candidates:
                try:
                    # Bugbot fix(PR #521 第九轮 Bug 4)— with-open 同上。
                    with open(cand, "r", encoding="utf-8", errors="ignore") as f:
                        text = f.read()
                    if must_contain in text:
                        extra_hit = True
                        break
                except Exception:
                    continue
            if not extra_hit:
                ok = False
                break
        if not ok:
            continue

        return tpl

    return None


def _wrap_with_migration(command: str, orm: dict | None) -> str:
    """在应用 command 前注入 ORM migration 命令。

    幂等:原 command 已含 migration 关键词(migrate / prisma / dotnet ef /
    sequelize-cli / rails db:migrate / flyway)就不重复添加,尊重用户写法。

    flyway 等 migrate_cmd=None 的 ORM 不注入(用户应单独跑 flyway 容器)。
    """
    if not orm or not orm.get("migrate_cmd"):
        return command
    cmd_lower = command.lower()
    # 幂等检查
    skip_keywords = ["prisma migrate", "dotnet ef", "sequelize-cli", "rails db:migrate",
                     "flyway migrate", "alembic upgrade", "migration:run",
                     "npm run migrate", "yarn migrate", "pnpm migrate", "bundle exec rake db:migrate"]
    if any(kw in cmd_lower for kw in skip_keywords):
        return command
    return f"{orm['migrate_cmd']} && {command}"


def _yaml_from_compose_services(root: str, services: dict) -> "tuple[str, dict]":
    """把 docker-compose services 转成 cds-compose 格式。

    基础设施识别(2026-05-01 增强):
      - 命中 _INFRA_TEMPLATES 的 image → 用模板渲染完整 service 段(image
        统一替换为推荐 stable image,自动加初始化 env 引用 ${VAR})
      - 同时把账号密码 + 应用侧连接串写入 x-cds-env(随机生成密码,加注释)
      - 应用侧通过 ${MONGODB_URL} / ${DATABASE_URL} 等读取连接串,与容器
        side 共享同一字符串 — Railway 心智:同名变量两边自动通

    无模板的 image 走原"裸抄"路径,只把 image+ports 抄过来,加 TODO 注释。
    """
    import re  # 给后面 host_rewrite 的 re.compile / re.escape 用
    project_name = os.path.basename(root)
    # 先扫一遍服务,收集需要的 infra 模板 + 渲染信号
    infra_renders: list[dict] = []  # 命中模板的 infra:{name, template, original_image}
    raw_infras: list[str] = []  # 是 infra 但没匹配到模板,走兜底
    app_names: list[str] = []
    # Phase 4:每个应用 service 的 ORM 检测结果(给 signals.orms 用)
    detected_orms_for_signal: dict[str, str] = {}  # service_name → orm_kind
    # Phase 4.3:dev/prod 模式 — 收集每个 app 的 dev mode command(带 seed)
    # 在 services 渲染完后输出 x-cds-deploy-modes 段
    # 格式:{app_name: dev_command_with_seed}
    dev_mode_commands: dict[str, str] = {}

    for name, svc in services.items():
        if not isinstance(svc, dict):
            continue
        image = svc.get("image", "")
        tpl = _find_infra_template(image)
        if tpl is not None:
            # Phase 3:同时记录 original_svc(给 volumes carry-over 用)
            # Phase 7 fix(B13,2026-05-01):name 用用户原 service 名(不是
            # 模板默认名),否则其它 service 内的 ${PG_DATABASE_HOST:-db} /
            # depends_on: [db] 等引用会断。"用户写 db 我们就保留 db,
            # 用户写 mongo 我们就保留 mongo"。
            infra_renders.append({
                "name": name,                          # ← B13:用 svc 在 docker-compose 里的真实 name
                "template_name": tpl["name"],          # 模板分类用(给 wait_targets 等)
                "template": tpl,
                "original_image": image,
                "original_svc": svc,
            })
        elif _is_infra_image(image):  # 历史 _is_infra_image 现在与 _find_infra_template 等价,保留保险
            raw_infras.append(name)
        else:
            app_names.append(name)

    def _service_labels(svc: dict) -> dict[str, str]:
        raw = svc.get("labels") or {}
        if isinstance(raw, dict):
            return {str(k): str(v) for k, v in raw.items()}
        parsed: dict[str, str] = {}
        if isinstance(raw, list):
            for item in raw:
                if isinstance(item, str) and "=" in item:
                    key, value = item.split("=", 1)
                    parsed[key.strip()] = value.strip()
        return parsed

    # 主入口优先尊重原 compose 的根路由，其次按常见 Web service 名识别，最后
    # 才退回首个应用。避免把第一个后端误当成用户首页。
    root_routed = [
        name for name in app_names
        if _service_labels(services[name]).get("cds.path-prefix", "").strip() == "/"
    ]

    def _looks_like_web_service_name(name: str) -> bool:
        # 不能做裸子串搜索：builder/build-worker 都含连续字符 "ui"，旧逻辑会把
        # 构建服务误认成用户页面。先拆 camelCase，再按非字母数字分词；构建角色
        # 明确排除，Web 角色允许常见的紧凑命名（webapp/adminportal），但不会把
        # webhook 这类仅共享前缀的服务算成页面。
        separated = re.sub(r"([a-z0-9])([A-Z])", r"\1-\2", name)
        tokens = set(re.findall(r"[a-z0-9]+", separated.lower()))
        if tokens & {"build", "builder", "worker", "runner", "compiler"}:
            return False
        web_role = re.compile(
            r"^(?:web|admin|front|frontend|ui|client)"
            r"(?:app|application|portal|site|ui|web)?$"
        )
        return any(web_role.fullmatch(token) for token in tokens)

    web_named = [
        name for name in app_names
        if _looks_like_web_service_name(name)
    ]
    primary_app_name = (root_routed or web_named or app_names or [None])[0]

    # 收集 x-cds-env 顶层键(去重,后到的覆盖)
    global_env_decls: dict[str, tuple] = {}  # key → (value, is_password, comment)
    env_meta: dict[str, dict] = {}  # Phase 8:key → {kind, hint}
    for r in infra_renders:
        # Bugbot fix(PR #521 第七轮)— Phase 7 B13 修复了"不 rename infra service
        # 名"(保留用户的 `db`,不强行改成 `postgres`),但连接串模板里 hostname
        # 还硬编码 template 默认名(如 `@postgres:5432` / `@mysql:3306` /
        # `Server=sqlserver,1433` 等)。container.ts 用 `service.id`(用户 `db`)
        # 给 docker --network-alias,所以 DNS 只解析 `db` 而不是 `postgres` →
        # 应用拿到 CDS_DATABASE_URL 指向不存在的 hostname,连接失败。
        #
        # 修法:把 template global_env value 里硬编码的 template 默认 hostname
        # 替换成用户实际 service name。用 \b<host>(?=[:,]\d) 模式 — 匹配
        # `<host>:<port>` 或 ADO.NET 的 `<host>,<port>`,排除 URL scheme
        # `mongodb://`(scheme 后是 `/`,不是 digit,不被替换)
        actual_host = r["name"]
        template_host = r["template_name"]
        host_rewrite = None
        if actual_host != template_host:
            host_rewrite = re.compile(
                rf"\b{re.escape(template_host)}(?=[:,]\d)"
            )

        for entry in r["template"]["global_env"]:
            key, default, is_password, comment = entry
            value = _gen_password() if is_password and default is None else default
            # 替换模板默认 hostname → 用户实际 service name
            if host_rewrite and value:
                value = host_rewrite.sub(actual_host, value)
            global_env_decls[key] = (value, is_password, comment)
            kind, hint = _classify_env_kind(key, default, is_password)
            env_meta[key] = {"kind": kind, "hint": hint or comment}

    # 通用 env(应用通用 - 仅注入"几乎所有项目都需要的"项)
    #
    # Bugbot fix(PR #521 第五轮)— 删除 AI_ACCESS_KEY 默认注入。
    # 之前在 common_env 强制注入 AI_ACCESS_KEY="TODO: 请填写实际值",
    # 配合 Phase 8.3 deploy 412 block + 第四轮的 TODO 占位符判定,
    # 导致每个项目(即使根本不用 AI)都被 block 必须先填 AI_ACCESS_KEY。
    # 修法:不默认注入,改由 _collect_required_envs_from_app_services 路径
    # 在用户 docker-compose 真的引用了 ${AI_ACCESS_KEY} 时才识别注入,
    # 跟 SMTP_PASSWORD / OAUTH_SECRET 等"用户必填项"处理方式统一。
    common_env = [
        ("CDS_JWT_SECRET", _gen_password(), True, "JWT 签名密钥(CDS 自动随机生成,改了所有 token 失效)"),
    ]
    for key, value, is_pwd, comment in common_env:
        if global_env_decls.setdefault(key, (value, is_pwd, comment)) == (value, is_pwd, comment):
            kind, hint = _classify_env_kind(key, value if not is_pwd else None, is_pwd)
            env_meta.setdefault(key, {"kind": kind, "hint": hint or comment})

    # Phase 8:扫描 app services 的 environment,把引用的 ${VAR} 但 cdscli 没生成的
    # 变量补到 global_env_decls,让 CDS 弹窗强制用户填(密钥类才 block)。
    #
    # Bugbot fix(PR #521 第十三轮 Bug 2)— 走 _classify_env_kind,**尊重 fallback**:
    # `${LOG_LEVEL:-info}` 类有非空默认值的变量自动归 auto,不再被错误标 required
    # 在 UI 上 block 用户。`${EMAIL_PASSWORD}` 类无 fallback + 命中 secret 关键词
    # 才标 required。统一与 _classify_env_kind 的 SSOT 判定。
    user_required_vars = _collect_required_envs_from_app_services(
        services, app_names, set(global_env_decls.keys())
    )
    for var, fallback_value in user_required_vars.items():
        kind, hint = _classify_env_kind(var, fallback_value or None, is_password=False)
        global_env_decls[var] = (
            fallback_value or "",
            False,
            f"应用引用:{var}" + (f"(默认 {fallback_value})" if fallback_value else ""),
        )
        env_meta[var] = {"kind": kind, "hint": hint}

    lines: list[str] = [
        "# CDS Compose 配置 — 由 cdscli scan 从 docker-compose 自动生成",
        "# 导入方式：CDS Dashboard → 设置 → 一键导入 → 粘贴",
        "",
        "x-cds-project:",
        f"  name: {project_name}",
        f"  description: \"{project_name} 全栈项目\"",
        "",
        "# 项目级环境变量(本项目独占 — 不会跨项目泄漏 / 污染其它项目)",
        "# CDS 把这里的变量注入到本项目的所有容器(基础设施 + 应用),通过",
        "# ${VAR_NAME} 引用,让基础设施容器和应用容器共享同一连接字符串",
        "# 密码字段由 cdscli 自动随机生成,可在此处直接修改",
        "x-cds-env:",
    ]
    for key, (value, is_password, comment) in global_env_decls.items():
        lines.append(f"  # {comment}")
        # 字符串值用双引号包,避免 yaml 把数字/特殊字符误解析
        safe = (value or "").replace("\\", "\\\\").replace("\"", "\\\"")
        lines.append(f"  {key}: \"{safe}\"")

    # Phase 8:env 三色 metadata — CDS 后端读这一段决定哪些必填 / 哪些自动 / 哪些推导
    # 用户导入项目后 CDS UI 弹窗:上面 required(必填)/ 下面 auto + infra-derived(CDS 搞定)
    if env_meta:
        lines.append("")
        lines.append("# 环境变量元信息 — CDS 据此弹窗强制用户填 required,auto/infra-derived 跑自动")
        lines.append("x-cds-env-meta:")
        for key, meta in env_meta.items():
            kind = meta.get("kind", "auto")
            hint = (meta.get("hint") or "").replace("\\", "\\\\").replace("\"", "\\\"")
            lines.append(f"  {key}:")
            lines.append(f"    kind: {kind}")
            if hint:
                lines.append(f"    hint: \"{hint}\"")

    lines.append("")
    lines.append("services:")

    # ── 渲染基础设施(用模板)──
    for r in infra_renders:
        name = r["name"]
        tpl = r["template"]
        original_svc = r.get("original_svc") or {}
        lines.append(f"  {name}:")
        lines.append(f"    image: {tpl['image']}")
        lines.append(f"    ports:")
        lines.append(f"      - \"{tpl['container_port']}\"")
        if tpl["service_env"]:
            lines.append(f"    environment:")
            for k, v in tpl["service_env"].items():
                lines.append(f"      {k}: \"{v}\"")
        if tpl.get("service_command"):
            lines.append(f"    command: {tpl['service_command']}")
        # Phase 3:carry over 用户原 docker-compose 的 volumes 段(尤其 init.sql)
        # 重要:挂 init.sql 到 /docker-entrypoint-initdb.d/ 是 schemaful DB 的关键
        # 初始化路径,必须保留。命名 volume(mysql_data:/var/lib/mysql)也保留,
        # 避免每次重建容器都重置数据。
        original_volumes = original_svc.get("volumes") or []
        if isinstance(original_volumes, list) and original_volumes:
            lines.append(f"    volumes:")
            for v in original_volumes:
                if isinstance(v, str):
                    lines.append(f"      - \"{v}\"")
                elif isinstance(v, dict) and v.get("source") and v.get("target"):
                    # docker-compose 长格式:{source, target, type, read_only}
                    src = v["source"]; dst = v["target"]
                    suffix = ":ro" if v.get("read_only") else ""
                    lines.append(f"      - \"{src}:{dst}{suffix}\"")
            # 提示:init.sql 修改后必须重置 data volume,否则不会重新执行
            init_path = tpl.get("init_sql_path") or ""
            if init_path and any(init_path in str(v) for v in original_volumes):
                lines.append(f"    # [警告] init.sql 已挂到 {init_path}")
                lines.append(f"    #   修改后必须重置 data volume(否则不会重新执行):")
                lines.append(f"    #   docker volume rm <项目>_<volume-name> 后再 deploy")
        lines.append(f"    # 来源 docker-compose 的 {r['original_image']!r},已切换为 cdscli 推荐 image")

    # ── 渲染未识别的 infra(裸抄,加 TODO)──
    for name in raw_infras:
        svc = services[name]
        image = svc.get("image", "")
        port = _first_port(svc.get("ports") or [])
        lines.append(f"  {name}:")
        lines.append(f"    image: {image}")
        if port:
            lines.append(f"    ports:")
            lines.append(f"      - \"{port}\"")
        lines.append(f"    # TODO: 未在 cdscli 模板表中,需手动确认账号密码/连接串")

    # 已识别的 infra **模板** 名字集合(给 app env 连接串重写用 — 检查项目"是否有"
    # 这类 infra,与 service 实际叫什么名字无关)。**用 template_name(分类),不是
    # service name**。
    present_infra_names: set[str] = {r["template_name"] for r in infra_renders}

    # Phase 3 + Phase 7 fix(B13):收集"需要应用 wait-for 的 infra"的 (host, port) —
    # 给 app command 的 wait-for 前缀用 nc -z <host> <port>。host **必须是实际
    # service 名**(用户原 yaml 里写啥就用啥,docker network DNS 走 service 名),
    # 不是模板名。
    #
    # Bugbot fix(PR #521 第十四轮 Bug 2)— 重命名 schemaful_targets → wait_targets。
    # 之前命名只反映"schemaful DB(mysql/postgres/sqlserver)",但实际还塞了
    # 非 schemaful 的 redis / mongodb / rabbitmq,变量名跟内容不符,后续维护者
    # 改 _detect_app_infra_deps 容易误以为只处理 DB。新名 wait_targets 直观对应
    # "所有需要 TCP 探活的 infra"。
    wait_targets: list[tuple[str, str]] = [
        (r["name"], r["template"]["container_port"])
        for r in infra_renders if r["template"].get("schemaful")
    ]
    # 非 schemaful 但需要 wait 的 infra(redis / mongo / rabbitmq):也加上,提高鲁棒性
    for r in infra_renders:
        if r["template"].get("schemaful"):
            continue
        if r["template_name"] in ("redis", "mongodb", "rabbitmq"):
            wait_targets.append((r["name"], r["template"]["container_port"]))

    # ── 渲染应用 service ──
    for name in app_names:
        svc = services[name]
        # Phase 3:用 _detect_app_port 取代 _first_port,自动检测 webpack/.NET 真实端口
        port, port_source = _detect_app_port(svc, root)
        build = svc.get("build")
        lines.append(f"  {name}:")
        if isinstance(build, dict):
            ctx = build.get("context", ".")
            df = build.get("dockerfile")
            lines.append(f"    build:")
            lines.append(f"      context: {ctx}")
            if df:
                lines.append(f"      dockerfile: {df}")
        elif isinstance(build, str) and build:
            # docker-compose 简写形式:`build: ./api` 直接是 context 路径
            lines.append(f"    build:")
            lines.append(f"      context: {build}")
        elif svc.get("image"):
            lines.append(f"    image: {svc['image']}")
        if port:
            lines.append(f"    ports:")
            lines.append(f"      - \"{port}\"  # 端口推断来源: {port_source}")

        # Phase 3:carry over working_dir(CDS BuildProfile 需要 containerWorkDir,
        # 默认 /app,但用户 docker-compose 可能用别的路径)
        wd = svc.get("working_dir")
        if wd:
            lines.append(f"    working_dir: {wd}")

        # Phase 3: carry over volumes（关键：相对路径 mount ./xxx:/app 是 CDS
        # 识别"应用 service"的硬性要求 — compose-parser.ts 的 hasRelativeVolumeMount
        # 走这一项判定。漏掉的话 CDS 会把它当成 infra,完全跑不起来)
        original_volumes = svc.get("volumes") or []
        if isinstance(original_volumes, list) and original_volumes:
            lines.append(f"    volumes:")
            for v in original_volumes:
                if isinstance(v, str):
                    lines.append(f"      - \"{v}\"")
                elif isinstance(v, dict) and v.get("source") and v.get("target"):
                    src = v["source"]; dst = v["target"]
                    suffix = ":ro" if v.get("read_only") else ""
                    lines.append(f"      - \"{src}:{dst}{suffix}\"")
        else:
            # 应用 service 没有任何 volume → CDS 会把它当 infra
            # 如果有 build 就推断 context 当源码 mount,否则挂当前目录
            ctx = "."
            if isinstance(build, dict):
                ctx = build.get("context", ".")
            elif isinstance(build, str) and build:
                ctx = build
            if ctx and ctx != ".":
                ctx_clean = ctx if ctx.startswith("./") else f"./{ctx}"
            else:
                ctx_clean = "."
            wd_clean = wd or "/app"
            lines.append(f"    volumes:")
            lines.append(f"      - \"{ctx_clean}:{wd_clean}\"  # 自动推断:CDS 必须有相对 mount 才识别为应用")

        # Phase 4:ORM 探测 — 从应用源码目录(同 _detect_app_port 的 src_dirs 逻辑)
        # 找 prisma/ef-core/typeorm/sequelize/rails/flyway,命中就把 migration
        # 命令注入 command 前缀。链:<wait-for> && <migrate> && <原 command>
        app_src_dirs: list[str] = []
        if isinstance(build, dict):
            app_src_dirs.append(os.path.join(root, _strip_dot_slash(build.get("context", "."))))
        elif isinstance(build, str) and build:
            app_src_dirs.append(os.path.join(root, _strip_dot_slash(build)))
        for v in svc.get("volumes") or []:
            if isinstance(v, str):
                host = v.split(":")[0]
                if host.startswith("./") or host == ".":
                    app_src_dirs.append(os.path.join(root, _strip_dot_slash(host) or "."))
        if not app_src_dirs:
            app_src_dirs.append(root)
        detected_orm: dict | None = None
        for d in app_src_dirs:
            if os.path.isdir(d):
                detected_orm = _detect_orm(d)
                if detected_orm:
                    detected_orms_for_signal[name] = detected_orm["kind"]
                    break

        # carry over 原 environment 段(提前到 wait-for 之前,给 _detect_app_infra_deps 喂数据)
        # docker-compose 的 environment 可能是 dict 也可能是 list 形式,两种都处理
        env_section = svc.get("environment")
        env_dict: dict[str, str] = {}
        if isinstance(env_section, dict):
            for k, v in env_section.items():
                env_dict[str(k)] = str(v) if v is not None else ""
        elif isinstance(env_section, list):
            # list 形式:["KEY=VAL", "KEY2=VAL2"]
            for item in env_section:
                if isinstance(item, str) and "=" in item:
                    k, _, v = item.partition("=")
                    env_dict[k.strip()] = v.strip()

        # Phase 3:carry over depends_on(便于自文档化,Phase 2 兜底也尊重显式声明)
        deps_raw = svc.get("depends_on") or []
        deps: list[str] = []
        if isinstance(deps_raw, dict):
            deps = list(deps_raw.keys())
        elif isinstance(deps_raw, list):
            deps = [str(d) for d in deps_raw if isinstance(d, str)]

        # Bugbot fix(PR #521 第十一轮 Bug 1)— 只对该 app **真实引用**的 infra
        # 加 wait-for 和 depends_on,而不是对所有 wait_targets 一刀切。
        # frontend 只用 redis 不会再被注入 `until nc -z mysql 3306`。
        relevant_targets = _detect_app_infra_deps(env_dict, deps, wait_targets)

        # Phase 3:carry over command,命中 schemaful DB 时加 wait-for 前缀
        # Phase 4:再叠加 ORM migration 前缀(顺序:wait-for → migrate → 原 command)
        original_cmd = svc.get("command")
        if isinstance(original_cmd, list):
            original_cmd = " ".join(str(c) for c in original_cmd)
        if original_cmd:
            with_migration = _wrap_with_migration(original_cmd, detected_orm)
            wrapped = _wrap_with_wait_for(with_migration, relevant_targets)
            # 如果 command 含 shell 元字符($,&&,|),用 bash -c 包起来确保跑得了
            if any(ch in wrapped for ch in ("&&", "||", ";", "$(", "`")):
                # YAML 双引号字符串里 \" 转义就够;wrapped 里如果已含 " 也要转
                safe = wrapped.replace("\\", "\\\\").replace("\"", "\\\"")
                # Phase 6 fix(2026-05-01,B9):用 sh -c 不是 bash -c,因为很多
                # 应用镜像(alpine 全家)只有 sh 没 bash。POSIX sh 支持 until/&&,够用。
                lines.append(f"    command: sh -c \"{safe}\"")
            else:
                lines.append(f"    command: {wrapped}")
            if relevant_targets and "nc -z" in wrapped:
                target_list = ",".join(t[0] for t in relevant_targets)
                lines.append(f"    # wait-for 前缀:启动前先 TCP 探活 {target_list}(防 Phase 2 兜底起 infra 后应用抢跑)")
            if detected_orm and detected_orm.get("migrate_cmd") and detected_orm["migrate_cmd"] in wrapped:
                lines.append(f"    # migration 前缀({detected_orm['label']}):{detected_orm['migrate_cmd']}")
                lines.append(f"    # ↳ 文档: {detected_orm['doc_url']}")

            # Phase 4.3:dev mode 命令(带 seed,如果 ORM 支持)
            # 默认 base command 是 prod 友好(无 seed,不污染数据库),
            # dev mode 通过 x-cds-deploy-modes 提供 seed 选项,用户在 CDS UI 切
            if detected_orm and detected_orm.get("seed_cmd"):
                # 在 migration 之后、原 command 之前插 seed
                base = original_cmd
                with_migrate_seed = f"{detected_orm['migrate_cmd']} && {detected_orm['seed_cmd']} && {base}"
                dev_cmd = _wrap_with_wait_for(with_migrate_seed, relevant_targets)
                dev_mode_commands[name] = dev_cmd
        else:
            # Bugbot fix(PR #521 第十二轮 Bug 3)— 没声明 command 但需要
            # wait-for / migrate 注入时,镜像默认 CMD 不可见,无法安全前缀。
            # 为避免静默失败(应用抢跑炸 Connection refused / table doesn't exist),
            # 在 YAML 输出加显眼警告 + stderr 提醒,引导用户显式声明 command。
            needs_wait = bool(relevant_targets)
            needs_migrate = bool(detected_orm and detected_orm.get("migrate_cmd"))
            if needs_wait or needs_migrate:
                lines.append(f"    # [警告] 该 service 未声明 command,使用镜像默认 CMD,cdscli 无法注入 wait-for / migration 前缀。")
                if needs_wait:
                    target_list = ",".join(t[0] for t in relevant_targets)
                    lines.append(f"    # [警告] 检测到依赖 schemaful infra({target_list}):未 wait 启动可能 Connection refused。")
                if needs_migrate:
                    lines.append(f"    # [警告] 检测到 ORM({detected_orm['label']})migration:{detected_orm['migrate_cmd']}")
                    lines.append(f"    # [警告] 不跑 migration 会启动后报 'table doesn\\'t exist'。")
                lines.append(f"    # [警告] 修复:在 docker-compose 显式写 command,cdscli 会自动包装。")
                # stderr 同步告警,scan 输出可见
                print(
                    f"[scan] WARN: service '{name}' 未声明 command,无法注入 "
                    f"{'wait-for' if needs_wait else ''}{'+migrate' if needs_wait and needs_migrate else 'migrate' if needs_migrate else ''}"
                    f" 前缀;请在 docker-compose 显式 command,YAML 已加警告注释。",
                    file=sys.stderr,
                )

        if env_dict:
            lines.append(f"    environment:")
            for k, v in env_dict.items():
                rewritten = _rewrite_env_value_with_infra_aliases(v, present_infra_names)
                # yaml 字符串值用双引号包,防止 ${} 被误解析
                safe = rewritten.replace("\\", "\\\\").replace("\"", "\\\"")
                lines.append(f"      {k}: \"{safe}\"")

        # 如果 relevant_targets 有但 deps 没声明,自动补(Layer 1 显式声明优先)
        for tgt_name, _ in relevant_targets:
            if tgt_name not in deps:
                deps.append(tgt_name)
        if deps:
            lines.append(f"    depends_on:")
            for d in deps:
                lines.append(f"      - {d}")

        original_labels = _service_labels(svc)
        # 自动识别的 Web app 挂 / 路径；其它服务保留独立路由与用户入口声明。
        if name == primary_app_name:
            lines.append(f"    labels:")
            lines.append(f"      cds.path-prefix: \"/\"")
            entry_name = original_labels.get("cds.web-entry-name") or project_name
            safe_entry_name = entry_name.replace("\\", "\\\\").replace("\"", "\\\"")
            lines.append(f"      cds.web-entry-name: \"{safe_entry_name}\"")
            entry_path = original_labels.get("cds.web-entry-path") or "/"
            lines.append(f"      cds.web-entry-path: \"{entry_path}\"")
            if original_labels.get("cds.subdomain"):
                lines.append(f"      cds.subdomain: \"{original_labels['cds.subdomain']}\"")
        else:
            lines.append(f"    labels:")
            lines.append(f"      # TODO: 调整为实际路径前缀")
            lines.append(f"      cds.path-prefix: \"/{name}/\"")
            for key in ("cds.subdomain", "cds.web-entry-name", "cds.web-entry-path", "cds.web-entry-primary"):
                if original_labels.get(key):
                    safe_value = original_labels[key].replace("\\", "\\\\").replace("\"", "\\\"")
                    lines.append(f"      {key}: \"{safe_value}\"")

    # Phase 4.3:渲染 x-cds-deploy-modes,给有 seed 能力的 ORM 暴露 dev mode 选项
    # 默认 base command 是 prod 友好(无 seed),用户在 CDS UI 切到 dev mode 才跑 seed
    if dev_mode_commands:
        lines.append("")
        lines.append("# 部署模式 — 默认 command 是 prod(只 migrate),dev 模式额外跑 seed")
        lines.append("# 用户在 CDS UI 的「构建配置 → 部署模式」可切换")
        lines.append("x-cds-deploy-modes:")
        for svc_name, dev_cmd in dev_mode_commands.items():
            lines.append(f"  {svc_name}:")
            lines.append(f"    dev:")
            lines.append(f"      label: \"Dev(含 seed 数据库种子)\"")
            # Phase 6 fix(2026-05-01,B9):同样改 sh -c(alpine 兼容)
            safe_dev = dev_cmd.replace("\\", "\\\\").replace("\"", "\\\"")
            lines.append(f"      command: sh -c \"{safe_dev}\"")
            lines.append(f"    prod:")
            lines.append(f"      label: \"Prod(只 migrate,不 seed,不污染数据库)\"")
            lines.append(f"      # 即默认 services.{svc_name}.command,留空表示走默认")

    yaml_output = "\n".join(lines) + "\n"
    # Phase 4:把 ORM 检测结果作为额外 signals 返回。返回 (yaml, extras_dict)
    # 二元组,cmd_scan 用 extras 填充 signals.orms。
    extras = {
        "orms": detected_orms_for_signal,  # {"backend": "prisma", ...}
        # Phase 7 fix(B13):用 service 实际 name(用户原 yaml 写的),不是模板默认名
        "schemafulInfra": [r["name"] for r in infra_renders if r["template"].get("schemaful")],
        "deployModes": list(dev_mode_commands.keys()),  # 哪些 service 提供了 dev/prod 切换
    }
    return yaml_output, extras


def _first_port(ports: list) -> str:
    """从 docker-compose ports 列表里取第一个 host port。'5500:80' → '80'。"""
    if not ports:
        return ""
    p = str(ports[0])
    if ":" in p:
        # host:container,取 container 端口
        return p.split(":")[-1]
    return p


def _parse_maven_modules(pom_path: str) -> list[str]:
    """从 Maven parent pom 解析 <modules><module>X</module></modules>。"""
    import re
    try:
        with open(pom_path, "r", encoding="utf-8", errors="replace") as f:
            content = f.read()
        m = re.search(r"<modules>(.*?)</modules>", content, re.DOTALL)
        if not m:
            return []
        return re.findall(r"<module>\s*([^<\s]+)\s*</module>", m.group(1))
    except Exception:
        return []


def _read_java_version_from_pom(pom_path: str) -> str | None:
    """从 pom.xml 解析 Java 版本号。

    优先级:<java.version> > <maven.compiler.source> > <maven.compiler.target>
    返回简化版本(如 "8"、"11"、"17"、"21");未识别返回 None。

    Issue #561 / #550:myTapd 等 Java 8 项目被错误标为 JDK 17 镜像,
    导致 CDS 部署后跑不起来。这里读 pom 里的真实版本。
    """
    import re
    try:
        with open(pom_path, "r", encoding="utf-8", errors="replace") as f:
            content = f.read()
    except Exception:
        return None
    for tag in ("java.version", "maven.compiler.source",
                "maven.compiler.target", "maven.compiler.release"):
        m = re.search(rf"<{re.escape(tag)}>\s*([^<\s]+)\s*</{re.escape(tag)}>", content)
        if not m:
            continue
        raw = m.group(1).strip()
        # 处理 "1.8" → "8"、"1.7" → "7"
        if raw.startswith("1.") and len(raw) > 2 and raw[2:].isdigit():
            return raw[2:]
        # 处理 "${java.version}" 这类占位符,跳过
        if raw.startswith("${"):
            continue
        # 处理 "8"、"11"、"17"、"21"
        if raw.isdigit():
            return raw
    return None


def _read_java_version_from_parent(parent_pom_path: str, child_pom_path: str) -> str | None:
    """先读 child,再回退 parent。Maven 项目大多在 parent 里声明 java.version。"""
    return _read_java_version_from_pom(child_pom_path) \
        or _read_java_version_from_pom(parent_pom_path)


def _maven_image_for_java(version: str | None) -> str:
    """根据 Java 版本号选 Maven base image。

    Java 8 → eclipse-temurin-8(项目实测 myTapd 必需)
    Java 11 → eclipse-temurin-11
    Java 17 → eclipse-temurin-17(默认)
    Java 21 → eclipse-temurin-21
    其它 / 未识别 → eclipse-temurin-17
    """
    if not version:
        return "maven:3.9.9-eclipse-temurin-17"
    v = version.strip()
    if v in ("7", "8", "11", "17", "21"):
        return f"maven:3.9.9-eclipse-temurin-{v}"
    return "maven:3.9.9-eclipse-temurin-17"


def _read_spring_port(module_path: str) -> str | None:
    """从 application.yml / bootstrap.yml / application.properties 读 server.port。

    扫描顺序:bootstrap.yml > application.yml > application-dev.yml > application.properties
    其中 src/main/resources 下的文件优先级最高。
    Issue #550:miduo-admin 实际端口是 9186,不是默认 8080。
    """
    import re
    candidates = [
        "src/main/resources/bootstrap.yml",
        "src/main/resources/bootstrap.yaml",
        "src/main/resources/application.yml",
        "src/main/resources/application.yaml",
        "src/main/resources/application-dev.yml",
        "src/main/resources/application-dev.yaml",
        "src/main/resources/application.properties",
        "bootstrap.yml",
        "application.yml",
    ]
    for rel in candidates:
        path = os.path.join(module_path, rel)
        if not os.path.exists(path):
            continue
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as f:
                text = f.read()
        except Exception:
            continue
        # YAML 形式:server:\n  port: 9186
        m = re.search(r"(?ms)^server:\s*\n(?:[ \t]+[^\n]*\n)*?[ \t]+port:\s*([0-9]{2,5})\b", text)
        if m:
            validated = _normalize_port(m.group(1))
            if validated:
                return validated
        # properties 形式:server.port=9186
        m = re.search(r"(?m)^\s*server\.port\s*=\s*([0-9]{2,5})\b", text)
        if m:
            validated = _normalize_port(m.group(1))
            if validated:
                return validated
    return None


def _detect_spring_runtime_deps(module_path: str) -> dict:
    """扫描 application*.yml/properties 推断后端运行时依赖(MySQL/Redis/MinIO/RabbitMQ)。

    返回 {"mysql": True, "redis": True, ...},仅做线索探测,不展开 infra。
    Issue #561:myTapd 后端依赖 MySQL/Redis/MinIO,scan 应该至少在 signals 里告警。
    """
    deps = {"mysql": False, "redis": False, "minio": False,
            "rabbitmq": False, "mongodb": False, "postgres": False,
            "nacos": False}
    candidates = []
    # 同时扫子模块的 src/main/resources(parent pom 场景:bootstrap 在主模块)
    for d in (module_path, *(os.path.join(module_path, sub)
                              for sub in os.listdir(module_path)
                              if os.path.isdir(os.path.join(module_path, sub)))) \
            if os.path.isdir(module_path) else (module_path,):
        res_dir = os.path.join(d, "src", "main", "resources")
        if os.path.isdir(res_dir):
            try:
                for name in os.listdir(res_dir):
                    if name.startswith(("application", "bootstrap")) and \
                            name.endswith((".yml", ".yaml", ".properties")):
                        candidates.append(os.path.join(res_dir, name))
            except Exception:
                pass
    for path in candidates:
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as f:
                text = f.read().lower()
        except Exception:
            continue
        if "jdbc:mysql" in text or "datasource" in text and "mysql" in text:
            deps["mysql"] = True
        if "jdbc:postgres" in text or "postgresql" in text:
            deps["postgres"] = True
        if "redis:" in text or "spring.redis" in text or "spring.data.redis" in text:
            deps["redis"] = True
        # Issue #566 缺陷 #8 / #566 缺陷 #12:minio 关键字识别强化
        # 老逻辑漏识 myTapd application-dev.yml 中典型 `minio:` block(顶级 + 缩进 endpoint/access-key/secret-key/bucket)
        # 现在覆盖:
        #   - 字面包含 "minio"
        #   - "s3-endpoint" / "s3.endpoint" / "s3:" 段
        #   - 七牛云 (qiniu) endpoint
        #   - bucket + (access-key|accesskey) 同时出现(典型对象存储签名)
        #   - endpoint:.*:9000 / endpoint:.*minio
        if (
            "minio" in text
            or "s3-endpoint" in text or "s3.endpoint" in text
            or ("qiniu" in text and "endpoint" in text)
            or ("bucket" in text and ("access-key" in text or "accesskey" in text or "access_key" in text))
            or "endpoint: http" in text and ":9000" in text
        ):
            deps["minio"] = True
        if "rabbitmq" in text or "spring.rabbitmq" in text or "amqp:" in text:
            deps["rabbitmq"] = True
        if "mongodb" in text or "spring.data.mongodb" in text:
            deps["mongodb"] = True
        # Issue #566 缺陷 #8:nacos config / discovery
        if "nacos" in text and ("server-addr" in text or "namespace" in text
                                or "config" in text or "discovery" in text):
            deps["nacos"] = True
    return deps


def _detect_spring_run_args(module_path: str, parent_path: str | None = None,
                            root_path: str | None = None) -> dict:
    """扫描项目文档(AGENTS.md/README.md)和 yml 推断 Spring Boot 启动参数。

    返回 {"profile": "dev", "needsTls12": True} 等。
    Issue #561:myTapd 必须 -Dspring-boot.run.profiles=dev -Djdk.tls.client.protocols=TLSv1.2。
    Issue #566 缺陷 #7:必须扫仓库根 AGENTS.md(myTapd 的 TLS 提示只在 /AGENTS.md)。
    """
    args = {"profile": None, "needsTls12": False}
    docs = []
    seen: set[str] = set()
    for parent in (module_path, parent_path, root_path):
        if not parent:
            continue
        for name in ("AGENTS.md", "README.md", "README.markdown",
                     "readme.md", "Readme.md",
                     "doc/README.md", "docs/README.md"):
            path = os.path.join(parent, name)
            real = os.path.realpath(path)
            if real in seen:
                continue
            if os.path.exists(path):
                docs.append(path)
                seen.add(real)
    for path in docs:
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as f:
                text = f.read()
        except Exception:
            continue
        import re
        # spring-boot.run.profiles=dev
        m = re.search(r"spring-boot\.run\.profiles[=\s]+([a-z][a-zA-Z0-9_-]*)", text)
        if m and not args["profile"]:
            args["profile"] = m.group(1)
        # TLSv1.2 / jdk.tls.client.protocols
        if "jdk.tls.client.protocols" in text or "TLSv1.2" in text:
            args["needsTls12"] = True
    return args


def _detect_vite_api_env_keys(sub_path: str) -> list[str]:
    """扫描 Vite 前端项目源码,抽出 import.meta.env.VITE_*_API_* 风格的 env key 引用。

    Issue #560:imp-admin 等前端引用 VITE_API_BASE_URL / VITE_PARTNER_API_BASE_URL,
    若 compose 不注入,部署后浏览器 API 调用全 404。
    返回 ["VITE_API_BASE_URL", "VITE_PARTNER_API_BASE_URL"] 这样的列表。
    """
    import re
    found: set[str] = set()
    src_roots = [os.path.join(sub_path, "src")]
    if not os.path.isdir(src_roots[0]):
        src_roots = [sub_path]
    for root_dir in src_roots:
        if not os.path.isdir(root_dir):
            continue
        # 扫描深度限制 4 层,避免巨型 monorepo
        for cur, dirs, files in os.walk(root_dir):
            depth = cur[len(root_dir):].count(os.sep)
            if depth > 4:
                dirs[:] = []
                continue
            dirs[:] = [d for d in dirs if d not in
                       ("node_modules", "dist", "build", ".turbo", ".next")]
            for fname in files:
                if not fname.endswith((".ts", ".tsx", ".js", ".jsx",
                                       ".vue", ".svelte", ".env",
                                       ".env.development", ".env.production")):
                    continue
                fpath = os.path.join(cur, fname)
                try:
                    if os.path.getsize(fpath) > 512 * 1024:
                        continue  # 跳过超大文件
                    with open(fpath, "r", encoding="utf-8", errors="replace") as f:
                        text = f.read()
                except Exception:
                    continue
                # import.meta.env.VITE_API_BASE_URL / process.env.VITE_*
                for m in re.finditer(r"\b(VITE_[A-Z][A-Z0-9_]*?(?:API|URL|BASE|HOST|ENDPOINT)[A-Z0-9_]*)\b", text):
                    found.add(m.group(1))
    return sorted(found)


def _expand_maven_parent(parent_path: str, parent_dir: str, pom_path: str,
                         root_path: str | None = None) -> list[dict]:
    """从 Maven parent pom 展开 Spring Boot 子模块，每个可运行模块生成一个服务。

    volume 挂 parent 根目录（./parent:/app），command 用 -pl <module> -am，
    这样 sibling modules（如 imp-domain）能被 Maven reactor 正确解析。
    纯库模块（无 spring-boot-maven-plugin）会被跳过，不生成服务。
    Issue #566 缺陷 #7:把 root_path 透传下去,让 _detect_spring_run_args 能扫仓库根 AGENTS.md。
    """
    children = []
    parent_java_version = _read_java_version_from_pom(pom_path)
    parent_run_args = _detect_spring_run_args(parent_path, None, root_path)
    # 父模块也扫一次 runtime deps,把 imp-platform/docker-compose 旁边的 yml 信号拿到
    parent_runtime_deps = _detect_spring_runtime_deps(parent_path)
    # v0.6.7 Bug S: 兄弟模块列表,渲染 spring-boot:run 命令时用 `-pl A,B,-runModule`
    # 反向选择(install 所有 sibling,跑目标 module),避免 multi-module 父 install 失败
    sibling_modules = _parse_maven_modules(pom_path)
    for module_name in sibling_modules:
        child_path = os.path.join(parent_path, module_name)
        child_pom = os.path.join(child_path, "pom.xml")
        if not os.path.exists(child_pom):
            continue
        if _is_maven_parent_pom(child_pom):
            continue  # 嵌套 parent，跳过
        if not _is_spring_boot_pom(child_pom):
            continue  # 纯库模块，不是可运行服务
        java_version = _read_java_version_from_pom(child_pom) or parent_java_version
        spring_port = _read_spring_port(child_path) or "8080"
        runtime_deps = _detect_spring_runtime_deps(child_path)
        # 合并父模块扫到的 deps(子模块 yml 缺失时父模块兜底)
        for k, v in parent_runtime_deps.items():
            if v:
                runtime_deps[k] = True
        run_args = _detect_spring_run_args(child_path, parent_path, root_path)
        # 子模块文档没说,继承 parent 文档的 profile / TLS 标志
        if not run_args.get("profile") and parent_run_args.get("profile"):
            run_args["profile"] = parent_run_args["profile"]
        if parent_run_args.get("needsTls12"):
            run_args["needsTls12"] = True
        children.append({
            "dir": parent_dir,            # volume 挂 parent 目录
            "kind": "java",
            "image": _maven_image_for_java(java_version),
            "port": spring_port,
            "confidence": "high",
            "maven_module": module_name,  # 传给 -pl 参数
            "_service_name": module_name, # 服务名用模块名更清晰
            "_java_version": java_version,
            "_runtime_deps": runtime_deps,
            "_spring_run_args": run_args,
            "_maven_siblings": list(sibling_modules),  # v0.6.7 Bug S
        })
    return children


def _is_spring_boot_pom(pom_path: str) -> bool:
    """判断 pom.xml 是否是 Spring Boot 应用模块（含 spring-boot-maven-plugin）。"""
    try:
        with open(pom_path, "r", encoding="utf-8", errors="replace") as f:
            content = f.read()
        return "spring-boot-maven-plugin" in content or "SpringBootApplication" in content
    except Exception:
        return False


def _is_maven_parent_pom(pom_path: str) -> bool:
    """判断 pom.xml 是否是 Maven 多模块父 pom（含 <modules>）。"""
    try:
        with open(pom_path, "r", encoding="utf-8", errors="replace") as f:
            content = f.read()
        return "<modules>" in content and "packaging>pom" in content
    except Exception:
        return False


def _normalize_port(raw: str) -> str | None:
    try:
        port = int(raw)
    except (TypeError, ValueError):
        return None
    if 1 <= port <= 65535:
        return str(port)
    return None


def _extract_js_object_body(text: str, key: str) -> str | None:
    import re
    m = re.search(r"\b" + re.escape(key) + r"\s*:\s*\{", text)
    if not m:
        return None
    open_idx = m.end() - 1
    depth = 0
    for idx in range(open_idx, len(text)):
        ch = text[idx]
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return text[open_idx + 1:idx]
    return None


def _extract_top_level_numeric_prop(object_body: str, key: str, max_digits: int = 5) -> str | None:
    import re
    depth = 0
    top_chars: list[str] = []
    for ch in object_body:
        if ch == "{":
            depth += 1
            top_chars.append(" ")
            continue
        if ch == "}":
            depth = max(0, depth - 1)
            top_chars.append(" ")
            continue
        top_chars.append(ch if depth == 0 else " ")
    top_text = "".join(top_chars)
    m = re.search(r"\b" + re.escape(key) + r"\s*:\s*(\d{1," + str(max_digits) + r"})\b", top_text)
    return m.group(1) if m else None


def _read_vite_port(sub_path: str) -> str:
    """尝试从 vite.config.ts/js 读取 server.port，读不出来返回 '3000'。"""
    import re

    for cfg_name in ("vite.config.ts", "vite.config.js", "vite.config.mts", "vite.config.mjs"):
        cfg_path = os.path.join(sub_path, cfg_name)
        if not os.path.exists(cfg_path):
            continue
        try:
            with open(cfg_path, "r", encoding="utf-8", errors="replace") as f:
                content = f.read()
            # 只识别 server 顶层 port，避免误抓 preview.port / hmr.port。
            server_block = _extract_js_object_body(content, "server")
            raw_port = _extract_top_level_numeric_prop(server_block, "port", 5) if server_block else None
            if raw_port is not None:
                validated = _normalize_port(raw_port)
                if validated:
                    return validated
        except Exception:
            pass
    # 也检查 package.json scripts 中的 --port
    pkg_path = os.path.join(sub_path, "package.json")
    if os.path.exists(pkg_path):
        try:
            with open(pkg_path, "r", encoding="utf-8") as f:
                pkg = json.load(f)
            scripts = pkg.get("scripts", {})
            for v in scripts.values():
                if isinstance(v, str):
                    m = re.search(r"--port[=\s]+(\d{1,5})", v)
                    if m:
                        validated = _normalize_port(m.group(1))
                        if validated:
                            return validated
        except Exception:
            pass
    return "3000"


def _git_remote_url(root: str) -> str | None:
    """从 root 目录获取 git remote origin URL，失败返回 None。"""
    import subprocess as _sp
    try:
        result = _sp.run(
            ["git", "remote", "get-url", "origin"],
            capture_output=True, text=True, cwd=root, timeout=5,
        )
        if result.returncode == 0:
            return result.stdout.strip() or None
    except Exception:
        pass
    return None


def _fallback_project_slug(repo_root: str) -> str:
    """branch-id 等内部身份兼容路径使用的项目 slug。

    与 _project_slug_hints 共用同一优先序（SSOT）：泛型目录名优先 git remote
    仓库名，普通目录名优先目录 slug；两者皆空才回落 basename。
    """
    hints = _project_slug_hints(repo_root)
    if hints:
        return hints[0]
    return _slugify_for_preview(os.path.basename(repo_root))


def _detect_modules(root: str) -> list[dict]:
    """子目录扫描:每个有 manifest 的子目录起一个 service。

    支持：Node/Vite（自动读端口）、.NET、Go、Rust、Python、Java Maven/Spring Boot。
    """
    modules: list[dict] = []
    skip = {"node_modules", "dist", "build", "target", ".git", ".cds-repos",
            ".vscode", ".idea", ".next", ".nuxt", "venv", ".venv"}

    def _detect_one(sub_path: str, sub: str) -> dict | None:
        # Java Maven (Spring Boot 优先)
        pom = os.path.join(sub_path, "pom.xml")
        if os.path.exists(pom):
            if _is_maven_parent_pom(pom):
                # 标记为 parent pom，调用方负责展开子模块
                return {"dir": sub, "kind": "_maven_parent",
                        "_pom_path": pom, "_sub_path": sub_path}
            java_version = _read_java_version_from_pom(pom)
            spring_port = _read_spring_port(sub_path) or "8080"
            runtime_deps = _detect_spring_runtime_deps(sub_path)
            # Issue #566 缺陷 #7:把仓库根传下去,让 AGENTS.md 在仓库根时也能扫到
            run_args = _detect_spring_run_args(sub_path, None, root)
            return {
                "dir": sub, "kind": "java",
                "image": _maven_image_for_java(java_version),
                "port": spring_port,
                "confidence": "high" if _is_spring_boot_pom(pom) else "medium",
                "_java_version": java_version,
                "_runtime_deps": runtime_deps,
                "_spring_run_args": run_args,
            }
        if os.path.exists(os.path.join(sub_path, "package.json")):
            port = _read_vite_port(sub_path)
            return {"dir": sub, "kind": "node", "image": "node:22-slim", "port": port, "confidence": "high"}
        if any(f.endswith(".csproj") for f in _walk(sub_path, depth=2)):
            return {"dir": sub, "kind": "dotnet",
                    "image": "mcr.microsoft.com/dotnet/sdk:8.0", "port": "5000", "confidence": "high"}
        if os.path.exists(os.path.join(sub_path, "go.mod")):
            return {"dir": sub, "kind": "go",
                    "image": "golang:1.22-alpine", "port": "8080", "confidence": "high"}
        if os.path.exists(os.path.join(sub_path, "Cargo.toml")):
            return {"dir": sub, "kind": "rust", "image": "rust:1.78", "port": "3000", "confidence": "high"}
        if (os.path.exists(os.path.join(sub_path, "requirements.txt"))
                or os.path.exists(os.path.join(sub_path, "pyproject.toml"))):
            return {"dir": sub, "kind": "python",
                    "image": "python:3.12-slim", "port": "8000", "confidence": "high"}
        return None

    def _add_mod(mod: dict) -> None:
        if mod.get("kind") == "_maven_parent":
            # 展开 parent pom：只收 Spring Boot 子模块,把 root 传下去扫 AGENTS.md
            children = _expand_maven_parent(
                mod["_sub_path"], mod["dir"], mod["_pom_path"], root_path=root)
            modules.extend(children)
        else:
            modules.append(mod)

    # 先看根目录本身
    root_mod = _detect_one(root, ".")
    if root_mod:
        _add_mod(root_mod)

    # 再扫一层子目录（不管 root 是否有模块，确保 monorepo 各子目录都被扫到）
    try:
        entries = os.listdir(root)
    except Exception:
        entries = []
    for sub in sorted(entries):
        if sub in skip or sub.startswith("."):
            continue
        sub_path = os.path.join(root, sub)
        if not os.path.isdir(sub_path):
            continue
        mod = _detect_one(sub_path, sub)
        if mod:
            _add_mod(mod)
    return modules


def _extract_real_infra_env_overrides(tpl: dict, svc_def: dict) -> dict[str, str]:
    """v0.6.7 Bug K: 从用户原 docker-compose 的 infra service.environment 里提取
    真实字面值,反查 template.service_env 拿到对应的 ${CDS_*} 占位 key,返回
    {CDS_MYSQL_USER: "imp_user", CDS_MYSQL_DATABASE: "imp_db", ...} 这样的覆盖表。

    例如 template.service_env = {"MYSQL_USER": "${CDS_MYSQL_USER}", ...}
        svc_def.environment = {"MYSQL_USER": "imp_user", "MYSQL_DATABASE": "imp_db"}
    返回 {"CDS_MYSQL_USER": "imp_user", "CDS_MYSQL_DATABASE": "imp_db"}.

    跳过仍然是 ${...} 占位的字段(说明用户没写真实值,继续走 template default)。
    """
    import re
    overrides: dict[str, str] = {}
    tpl_service_env = tpl.get("service_env") or {}
    if not isinstance(tpl_service_env, dict):
        return overrides
    # 反查表: docker-compose env name → CDS key 名(从模板里 ${CDS_*} 占位提取)
    name_to_cds_key: dict[str, str] = {}
    for env_name, tpl_value in tpl_service_env.items():
        if not isinstance(tpl_value, str):
            continue
        m = re.match(r"^\$\{([A-Z_][A-Z0-9_]*)\}$", tpl_value.strip())
        if m:
            name_to_cds_key[env_name] = m.group(1)
    if not name_to_cds_key:
        return overrides
    svc_env = svc_def.get("environment") or {}
    # docker-compose 环境支持 dict 或 list("KEY=value")
    if isinstance(svc_env, list):
        parsed: dict[str, str] = {}
        for item in svc_env:
            if isinstance(item, str) and "=" in item:
                k, v = item.split("=", 1)
                parsed[k.strip()] = v.strip()
        svc_env = parsed
    if not isinstance(svc_env, dict):
        return overrides
    for env_name, cds_key in name_to_cds_key.items():
        raw = svc_env.get(env_name)
        if raw is None:
            continue
        sval = str(raw).strip()
        # 跳过 ${...} 占位 / 空串
        if not sval or sval.startswith("${"):
            continue
        overrides[cds_key] = sval
    return overrides


def _find_init_sql_dirs(root: str, max_depth: int = 4) -> list[str]:
    """v0.6.7 Bug L: 在项目内查找 mysql 初始化 SQL 目录(*.sql under **/mysql/init/)。
    返回相对 root 的目录路径列表(POSIX 风格,前缀 ./)。多个匹配按字典序返回。
    """
    skip = {"node_modules", "dist", "build", "target", ".git", ".cds-repos",
            ".vscode", ".idea", ".next", ".nuxt", "venv", ".venv"}
    matches: list[str] = []
    if not os.path.isdir(root):
        return matches
    for dirpath, dirnames, filenames in os.walk(root):
        # 跳过常见噪声目录
        dirnames[:] = [d for d in dirnames if d not in skip and not d.startswith(".")]
        # 限制扫描深度
        depth = dirpath[len(root):].count(os.sep)
        if depth > max_depth:
            dirnames[:] = []
            continue
        # 命中 .../mysql/init 目录,且其下有 .sql
        norm = dirpath.replace(os.sep, "/")
        if norm.endswith("/mysql/init") and any(f.endswith(".sql") for f in filenames):
            rel = os.path.relpath(dirpath, root).replace(os.sep, "/")
            matches.append("./" + rel if not rel.startswith(".") else rel)
    return sorted(matches)


def _detect_nacos_required_configs(root: str) -> list[str]:
    """v0.6.7 Bug M: 扫所有 **/bootstrap.yml/yaml,提取
    spring.cloud.nacos.config.shared-configs[].dataId,返回去重后的 dataId 列表。

    宽松正则匹配(不依赖 PyYAML),覆盖最常见格式:
      shared-configs:
        - dataId: ticket-platform-secrets.yaml
        - data-id: another.yaml  # spring 也支持连字符形式
    也兼容 refresh: true / group: DEFAULT 这类同级字段。
    """
    import re
    skip = {"node_modules", "dist", "build", "target", ".git", ".cds-repos",
            ".vscode", ".idea", ".next", ".nuxt", "venv", ".venv"}
    found: list[str] = []
    seen: set[str] = set()
    if not os.path.isdir(root):
        return found
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in skip and not d.startswith(".")]
        depth = dirpath[len(root):].count(os.sep)
        if depth > 6:
            dirnames[:] = []
            continue
        for fname in filenames:
            if fname not in ("bootstrap.yml", "bootstrap.yaml"):
                continue
            path = os.path.join(dirpath, fname)
            try:
                with open(path, "r", encoding="utf-8", errors="replace") as f:
                    text = f.read()
            except Exception:
                continue
            # 定位 shared-configs: 块,然后抓 dataId / data-id
            block = re.search(r"(?ms)shared-configs\s*:\s*\n((?:[ \t]+[^\n]*\n?)+)", text)
            if not block:
                continue
            for m in re.finditer(r"data[-_]?[Ii]d\s*:\s*['\"]?([^\s'\",}]+)", block.group(1)):
                data_id = m.group(1).strip()
                if data_id and data_id not in seen:
                    seen.add(data_id)
                    found.append(data_id)
    return found


_PROBE_PREFIX_RE = re.compile(r"(?:^|/)(?:health|healthz|health-check|ready|readyz|readiness|live|livez|liveness|actuator|metrics)(?:/|\?|$)", re.I)


def _is_probe_prefix(prefix: str) -> bool:
    """探活语义的路径段（与 CDS 后端 topology-lint 同一份口径）。"""
    return bool(_PROBE_PREFIX_RE.search(prefix.strip()))


def _spring_context_path(module_root: str) -> str | None:
    """application.yml / .properties 里的 server.servlet.context-path（有则整站都在它下面）。"""
    res_dir = os.path.join(module_root, "src", "main", "resources")
    if not os.path.isdir(res_dir):
        return None
    for name in ("application.yml", "application.yaml", "application.properties",
                 "bootstrap.yml", "bootstrap.yaml"):
        fp = os.path.join(res_dir, name)
        if not os.path.isfile(fp):
            continue
        try:
            with open(fp, "r", encoding="utf-8", errors="replace") as f:
                text = f.read()
        except OSError:
            continue
        m = re.search(r"context-path\s*[:=]\s*['\"]?(/[A-Za-z0-9._~-]*)", text)
        if m and m.group(1) and m.group(1) != "/":
            return m.group(1).rstrip("/") + "/"
    return None


def _detect_spring_route_prefixes(module_root: str, max_files: int = 4000) -> list[str]:
    """从模块源码扫出主域名路由前缀（plan.cds.service-relations 第一批）。

    规则：
      1. 有 server.servlet.context-path → 只返回它（整站都在它下面）；
      2. 否则收集 @RestController / @Controller 类上的 @RequestMapping 第一段，
         类上没写的看方法级 @XxxMapping 第一段；
      3. 探活段（health / actuator / metrics ...）一律不进前缀；
      4. 结果去重、按字典序，返回 `/seg/` 形态。扫不到返回 []，由调用方兜底 + TODO。
    """
    ctx = _spring_context_path(module_root)
    if ctx:
        return [ctx]
    src = os.path.join(module_root, "src", "main", "java")
    if not os.path.isdir(src):
        return []
    class_rm = re.compile(r"@RequestMapping\s*\(\s*(?:value\s*=|path\s*=)?\s*[\{]?\s*\"([^\"]*)\"")
    method_rm = re.compile(r"@(?:Get|Post|Put|Delete|Patch|Request)Mapping\s*\(\s*(?:value\s*=|path\s*=)?\s*[\{]?\s*\"([^\"]*)\"")
    prefixes: set[str] = set()
    seen = 0
    for dirpath, _dirs, files in os.walk(src):
        for fn in files:
            if not fn.endswith(".java"):
                continue
            seen += 1
            if seen > max_files:
                return sorted(prefixes)
            fp = os.path.join(dirpath, fn)
            try:
                with open(fp, "r", encoding="utf-8", errors="replace") as f:
                    text = f.read()
            except OSError:
                continue
            if "@RestController" not in text and "@Controller" not in text:
                continue
            cls_idx = text.find("class ")
            head = text[:cls_idx] if cls_idx > 0 else text
            cls_maps = class_rm.findall(head)
            candidates = cls_maps if cls_maps else method_rm.findall(text)
            for raw in candidates:
                seg = raw.strip().strip("/").split("/")[0].split("{")[0].strip()
                if not seg:
                    continue
                prefix = f"/{seg}/"
                if _is_probe_prefix(prefix):
                    continue
                prefixes.add(prefix)
    return sorted(prefixes)


def _yaml_from_modules(root: str, modules: list[dict],
                       infra_services: dict | None = None,
                       scan_signals: dict | None = None) -> str:
    """从 monorepo 模块扫描结果生成 yaml。无模块时输出骨架 + 提示。

    Issue #566 缺陷 #9 / mdimp 缺陷 #5:scan_signals 落到 x-cds-signals 顶层 key,
    让 verify / Agent 即便只看 YAML 也能感知 partial / missingInfra / warnings。
    Issue #544 / #561 / #566 缺陷 #3:infra_services(嵌套合并 + 自动生成)注入到 services 段。
    """
    project_name = os.path.basename(root)
    repo_url = _git_remote_url(root)
    repo_line = f"  repo: \"{repo_url}\"" if repo_url else "  repo: \"TODO: 请填写仓库地址\""

    # Issue #566 缺陷 #10 (CRITICAL):自动生成的 infra service 引用 ${CDS_*} 占位,
    # 必须把对应 _INFRA_TEMPLATES 的 global_env 同步声明到 x-cds-env / x-cds-env-meta,
    # 否则 verify 自家 env-var-unresolved 立刻报 ERROR,部署也起不来。
    # 收集 final_infra services 命中的 templates,展开 global_env(value=None 时 _gen_password)。
    #
    # v0.6.7 Bug K: 用户 docker-compose 显式声明了 MYSQL_USER/MYSQL_DATABASE/MYSQL_PASSWORD
    # 等真实值时,反查模板的 service_env 拿到对应 ${CDS_*} 占位,**用真实值覆盖**
    # template default("app"/随机密码),否则应用通过 ${CDS_DATABASE_URL} 拿到的连接串
    # 用 `app` 用户连不上 DB(实际 mysql 容器只为 imp_user 建账号)。
    extra_env: dict[str, str] = {}
    extra_env_meta: list[tuple[str, str, str]] = []  # (key, kind, hint)
    seen_extra_keys: set[str] = set()
    if infra_services:
        for svc_name, svc_def in infra_services.items():
            if not isinstance(svc_def, dict):
                continue
            tpl = _find_infra_template(svc_def.get("image", "") or "")
            if not tpl:
                continue
            # v0.6.7 Bug K: 反查 template.service_env 构建 ${CDS_*} → CDS env key 映射,
            # 然后从 svc.environment 里把字面值挑出来覆盖 default。
            real_env_overrides = _extract_real_infra_env_overrides(tpl, svc_def)
            for entry in (tpl.get("global_env") or []):
                # entry: (key, default, required, hint)
                key = entry[0]
                default = entry[1] if len(entry) > 1 else None
                required = entry[2] if len(entry) > 2 else False
                hint = entry[3] if len(entry) > 3 else ""
                if key in seen_extra_keys or key == "CDS_JWT_SECRET":
                    continue
                seen_extra_keys.add(key)
                # v0.6.7 Bug K: 用户在 docker-compose 里写了真实值就用真实值
                if key in real_env_overrides:
                    extra_env[key] = real_env_overrides[key]
                    extra_env_meta.append((key, "user-required", hint))
                    continue
                if default is None:
                    # 密码类:CDS 自动随机生成
                    extra_env[key] = _gen_password()
                    extra_env_meta.append((key, "auto", hint))
                elif required:
                    extra_env[key] = default
                    extra_env_meta.append((key, "user-required", hint))
                else:
                    extra_env[key] = default
                    extra_env_meta.append((key, "auto", hint))

    lines: list[str] = [
        "# CDS Compose 配置 — 由 cdscli scan 从子目录扫描自动生成",
        "# 导入方式：CDS Dashboard → 设置 → 一键导入 → 粘贴",
        "",
        "x-cds-project:",
        f"  name: {project_name}",
        f"  description: \"{project_name} 全栈项目\"",
        repo_line,
        "",
        "x-cds-env:",
        "  # 项目级环境变量(本项目独占,不会跨项目泄漏 / 污染其它项目)",
        "  # CDS_* 前缀 = CDS 自动生成 / 命名空间归 CDS 所有",
        f"  CDS_JWT_SECRET: \"{_gen_password()}\"",
    ]
    # Issue #566 缺陷 #10:auto-infra 的 ${CDS_*} 占位同步落 x-cds-env
    if extra_env:
        for k in sorted(extra_env.keys()):
            v = extra_env[k]
            # ${...} 引用类不加引号;字面值加双引号
            if isinstance(v, str) and v.startswith("${") and v.endswith("}"):
                lines.append(f"  {k}: {v}")
            else:
                lines.append(f"  {k}: \"{v}\"")
    lines += [
        "",
        "# Phase 8:env 三色 metadata — CDS 弹窗强制用户填 required",
        "x-cds-env-meta:",
        "  CDS_JWT_SECRET:",
        "    kind: auto",
        "    hint: \"CDS 自动生成的 JWT 签名密钥\"",
    ]
    if extra_env_meta:
        for key, kind, hint in extra_env_meta:
            lines.append(f"  {key}:")
            lines.append(f"    kind: {kind}")
            lines.append(f"    hint: \"{hint}\"")
    # v0.6.7 Bug M: 解析 **/bootstrap.yml 的 spring.cloud.nacos.config.shared-configs,
    # 输出 x-cds-nacos-required-configs 提醒 import 时手工 seed 到 nacos。
    nacos_required = _detect_nacos_required_configs(root)
    if nacos_required:
        lines += [
            "",
            "# v0.6.7 Bug M:Spring Cloud Nacos shared-configs 列表 — 应用 bootstrap.yml",
            "# 引用了这些 dataId,CDS import 后必须在 nacos 控制台 seed 这些配置,",
            "# 否则应用启动时拉不到配置直接退出。",
            "x-cds-nacos-required-configs:",
        ]
        for data_id in nacos_required:
            lines.append(f"  - \"{data_id}\"")
    lines += [
        "",
        "services:",
    ]
    if not modules:
        lines.append("  # TODO: 未识别已知栈,请手动补全 services 段")
        lines.append("  # 示例:")
        lines.append("  # api:")
        lines.append("  #   image: ubuntu:24.04")
        lines.append("  #   command: \"echo replace me\"")
        return "\n".join(lines) + "\n"

    # v0.6.6:扫到 nacos infra service → Java 服务自动注入 NACOS_SERVER_ADDR 等
    nacos_service_name: str | None = None
    if infra_services:
        for _svc_name, _svc_def in infra_services.items():
            if not isinstance(_svc_def, dict):
                continue
            _img = (_svc_def.get("image") or "").lower()
            if "nacos" in _img:
                nacos_service_name = _svc_name
                break

    # Issue #560:先确定第一个 java 服务名,前端要把 VITE_API_BASE_URL 指向它
    primary_java_service: str | None = None
    primary_java_port: str = "8080"
    for mod in modules:
        if mod.get("kind") == "java":
            primary_java_service = (mod.get("_service_name")
                                    or (mod["dir"] if mod["dir"] != "." else project_name))
            primary_java_service = primary_java_service.replace("prd-", "").replace("project-", "")
            primary_java_port = mod.get("port") or "8080"
            break

    java_seen = 0  # 第几个 Java 模块（没扫到前缀时第一个兜底 /api/，其余按名字分前缀避免撞车）
    for i, mod in enumerate(modules):
        # Maven multi-module: use module name as service name, parent dir for volumes
        if mod.get("_service_name"):
            raw_name = mod["_service_name"]
        else:
            raw_name = mod["dir"] if mod["dir"] != "." else project_name
        # 简化 name(去掉 prd- 前缀这种)
        clean_name = raw_name.replace("prd-", "").replace("project-", "")
        kind = mod["kind"]
        lines.append(f"  {clean_name}:")
        lines.append(f"    image: {mod['image']}")
        lines.append(f"    working_dir: /app")
        lines.append(f"    volumes:")
        lines.append(f"      - ./{mod['dir']}:/app")
        # v0.6.3 备注:Node service 不在这里再加 node_modules named volume —
        # CDS container.ts 会自动给 pnpm command 挂 cds-nm-<branch>-<profile>
        # 的 docker named volume 到 /app/node_modules,我们再写一份会触发
        # "Duplicate mount point" 错误。npm/yarn 项目 CDS 不挂(为了避免装错版本),
        # 这种项目要么改用 pnpm,要么 command 不要 rm -rf node_modules。
        lines.append(f"    ports:")
        lines.append(f"      - \"{mod['port']}\"")
        # v0.6.5:Node 服务统一注入 env(strict-builds 关闭 + 可选 VITE API 反代)
        if kind == "node":
            node_env: list[tuple[str, str]] = []
            # v0.6.5:绕开 pnpm 11 ERR_PNPM_IGNORED_BUILDS;双保险开关
            node_env.append(("NPM_CONFIG_STRICT_BUILDS", "false"))
            node_env.append(("PNPM_IGNORE_SCRIPTS", "false"))
            # v0.6.6:关掉 corepack 下载 pnpm 时的 Y/n 交互提示,否则容器 hang 住
            node_env.append(("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0"))
            # Issue #560:Vite 前端引用 VITE_*_API_* 时,把 base 指向后端容器
            if primary_java_service:
                sub_path_for_env = os.path.join(root, mod["dir"]) if mod["dir"] != "." else root
                api_keys = _detect_vite_api_env_keys(sub_path_for_env)
                if api_keys:
                    api_target = f"http://{primary_java_service}:{primary_java_port}"
                    for key in api_keys:
                        node_env.append((key, api_target))
            lines.append(f"    environment:")
            for k, v in node_env:
                lines.append(f"      {k}: \"{v}\"")
            # v0.6.5:命令行也带 --config.strict-builds=false,兜底 env 不生效场景
            lines.append(f"    command: corepack enable && pnpm install --frozen-lockfile --config.strict-builds=false && pnpm exec vite --host 0.0.0.0 --port {mod['port']}")
        elif kind == "java":
            run_args = mod.get("_spring_run_args") or {}
            extra = ""
            if run_args.get("profile"):
                extra += f" -Dspring-boot.run.profiles={run_args['profile']}"
            if run_args.get("needsTls12"):
                extra += " -Djdk.tls.client.protocols=TLSv1.2"
            # v0.6.6:扫到 nacos infra → 注入 server-addr,Spring Cloud Nacos 拿配置中心
            if nacos_service_name:
                nacos_addr = f"{nacos_service_name}:8848"
                lines.append(f"    environment:")
                lines.append(f"      NACOS_SERVER_ADDR: \"{nacos_addr}\"")
                lines.append(f"      SPRING_CLOUD_NACOS_DISCOVERY_SERVER_ADDR: \"{nacos_addr}\"")
                lines.append(f"      SPRING_CLOUD_NACOS_CONFIG_SERVER_ADDR: \"{nacos_addr}\"")
            maven_module = mod.get("maven_module")
            if maven_module:
                # v0.6.7 Bug S(替代旧 v0.6.5 写法):multi-module 拆两段
                # 1) 在 parent 目录 install 所有 sibling(`-pl <modules>,-<runModule>`
                #    用 maven 反向选择语法:列出全部 + 排除 runModule)
                # 2) `cd <runModule>` 后直接跑 spring-boot:run,避免 parent reactor
                #    跑 spring-boot:run 时找不到 mainClass(mdimp imp-api 实测踩过)
                siblings = mod.get("_maven_siblings") or []
                # 兄弟列表去掉自己,留下需要 install 的
                other_modules = [m for m in siblings if m != maven_module]
                lines.append(f"    command: |")
                if other_modules:
                    install_pl = ",".join(other_modules) + f",-{maven_module}"
                    lines.append(f"      mvn install -DskipTests -q -pl {install_pl}")
                else:
                    # 单模块 parent(理论上不会走到这里,兜底)
                    lines.append(f"      mvn install -DskipTests -q")
                lines.append(f"      cd {maven_module} && mvn spring-boot:run -DskipTests{extra}")
            elif mod.get("confidence") == "high":  # Spring Boot confirmed via spring-boot-maven-plugin
                lines.append(f"    command: mvn spring-boot:run -DskipTests{extra}")
            else:  # plain Maven, no spring-boot-maven-plugin detected
                lines.append(f"    command: mvn package -DskipTests && java -jar target/*.jar  # TODO: 请确认 jar 文件名")
            # 后端运行时依赖告警(Issue #561):MySQL/Redis/MinIO 等扫到却没生成 infra
            deps = mod.get("_runtime_deps") or {}
            missing_infra = [k for k, v in deps.items() if v]
            if missing_infra:
                lines.append(f"    # TODO infra: 检测到依赖 {', '.join(missing_infra)}; 请在本 compose 加 infra 服务或在 CDS 复用共享 infra")
        elif kind == "dotnet":
            lines.append(f"    command: dotnet run --urls http://0.0.0.0:{mod['port']}  # TODO: 改为实际入口")
        elif kind == "go":
            lines.append(f"    command: go run ./...")
        elif kind == "rust":
            lines.append(f"    command: cargo run")
        elif kind == "python":
            lines.append(f"    command: pip install -r requirements.txt && python -m http.server {mod['port']}")
        lines.append(f"    labels:")
        # Issue #560:Spring Boot 真实路由不是 /<module>/,而是 /api,/partner,/open,/actuator
        # 用 cds.path-prefixes 暴露完整列表,避免前端调 /api 打不到后端
        if kind == "java":
            # plan.cds.service-relations 第一批：前缀按模块从源码扫控制器，不再给所有 Java 模块复制
            # 同一份清单（那会让多个后端同时声明 /open/ /health，forwarder 只能按部署顺序二选一）。
            # 探活路径（/health /actuator）永远不进前缀：探活只走 cds.readiness-path。
            # 旧的 cds.path-prefixes（复数）从未被 CDS 解析，是死标签，不再输出。
            module_root = os.path.join(root, mod["dir"]) if mod["dir"] != "." else root
            if mod.get("maven_module"):
                module_root = os.path.join(module_root, mod["maven_module"])
            scanned = _detect_spring_route_prefixes(module_root)
            if scanned:
                lines.append(f"      cds.path-prefix: \"{','.join(scanned)}\"  # 从控制器 @RequestMapping / context-path 扫出")
            else:
                fallback = "/api/" if java_seen == 0 else f"/{clean_name}/"
                lines.append(f"      cds.path-prefix: \"{fallback}\"  # TODO: 源码里没扫到路由前缀，请按真实入口填写，多个后端不能共用同一前缀")
            java_seen += 1
            # v0.6.3:Maven 首次 build 要 3-5 分钟下依赖,CDS 默认 readiness 180s 不够
            # 写 600s(10min) — 单次部署足够,后续 .m2 缓存命中只需 30-60s
            lines.append(f"      cds.readiness-timeout: \"600\"  # v0.6.3:maven build 留 10min")
            lines.append(f"      cds.readiness-interval: \"5\"   # v0.6.3:5s 一次,running 后立刻反应")
            # v0.6.5:CDS HTTP 探测在 build-heavy 服务上误判,只看容器是否退出
            lines.append(f"      cds.no-http-readiness: \"true\" # v0.6.5:绕过 HTTP probe,只看容器存活")
        else:
            prefix = "/" if i == 0 else f"/{clean_name}/"
            lines.append(f"      cds.path-prefix: \"{prefix}\"")
            # v0.6.3:Node 前端 build(vite/webpack)有时也要 60-120s,稍微放宽
            lines.append(f"      cds.readiness-timeout: \"300\"  # v0.6.3:vite/webpack build 留 5min")
            # v0.6.5:vite dev server 启动有时不响应 HTTP HEAD,绕过 probe
            lines.append(f"      cds.no-http-readiness: \"true\" # v0.6.5:绕过 HTTP probe,只看容器存活")

    # Issue #544 / #561 / #566 缺陷 #3:渲染 infra services(自动生成 + 嵌套合并)
    # v0.6.7 Bug L:mysql 镜像 + 项目内存在 **/mysql/init/*.sql → 自动挂
    # /docker-entrypoint-initdb.d:ro,否则 mysql 启动后表是空的需手工灌。
    init_sql_dirs = _find_init_sql_dirs(root) if infra_services else []
    if infra_services:
        for svc_name in sorted(infra_services.keys()):
            svc = infra_services[svc_name] or {}
            lines.append(f"  {svc_name}:")
            if svc.get("image"):
                lines.append(f"    image: {svc['image']}")
            if svc.get("command"):
                cmd_val = svc["command"]
                if isinstance(cmd_val, list):
                    cmd_val = " ".join(str(x) for x in cmd_val)
                lines.append(f"    command: {cmd_val}")
            env = svc.get("environment") or {}
            if isinstance(env, dict) and env:
                lines.append(f"    environment:")
                for k, v in env.items():
                    lines.append(f"      {k}: \"{v}\"")
            elif isinstance(env, list) and env:
                lines.append(f"    environment:")
                for item in env:
                    lines.append(f"      - {item}")
            ports = svc.get("ports")
            if ports:
                lines.append(f"    ports:")
                if isinstance(ports, list):
                    for p in ports:
                        lines.append(f"      - \"{p}\"")
                else:
                    lines.append(f"      - \"{ports}\"")
            # v0.6.7 Bug L: 给 mysql/mariadb 自动加 init dir 挂载
            existing_vols = list(svc.get("volumes") or []) if isinstance(svc.get("volumes"), list) else []
            image_lc = (svc.get("image") or "").lower()
            is_mysql_like = ("mysql" in image_lc or "mariadb" in image_lc)
            already_has_initdb = any(
                "/docker-entrypoint-initdb.d" in str(v) for v in existing_vols
            )
            auto_init_mounts: list[str] = []
            if is_mysql_like and not already_has_initdb and init_sql_dirs:
                for d in init_sql_dirs:
                    auto_init_mounts.append(f"{d}:/docker-entrypoint-initdb.d:ro")
            if existing_vols or auto_init_mounts:
                lines.append(f"    volumes:")
                for v in existing_vols:
                    lines.append(f"      - {v}")
                for v in auto_init_mounts:
                    lines.append(f"      - \"{v}\"  # v0.6.7 Bug L:cdscli 自动挂 init SQL")
            labels = svc.get("labels")
            if labels and isinstance(labels, dict):
                lines.append(f"    labels:")
                for k, v in labels.items():
                    lines.append(f"      {k}: \"{v}\"")

    # Issue #566 缺陷 #9 / mdimp 缺陷 #5:scan signals 持久化进 YAML(让 verify / 下游 Agent 看得到)
    if scan_signals:
        s = scan_signals
        # 只输出关键白名单字段,避免 root/source 等噪声
        keys = ("status", "partialReason", "warnings", "missingInfra",
                "skippedComposeFiles", "mergedInfraFromNested",
                "mergedFromFiles", "autoInfraGenerated", "frontendApiEnv",
                "javaModules")
        present = {k: s[k] for k in keys if k in s and s[k]}
        if present:
            lines.append("")
            lines.append("# x-cds-signals: cdscli scan 阶段产生的诊断信号(verify 会读这块降级判定)")
            lines.append("x-cds-signals:")
            for k in keys:
                if k not in present:
                    continue
                v = present[k]
                if isinstance(v, str):
                    lines.append(f"  {k}: \"{v}\"")
                elif isinstance(v, list):
                    if not v:
                        continue
                    lines.append(f"  {k}:")
                    for item in v:
                        if isinstance(item, dict):
                            # 只展平一层,够用
                            first = True
                            for ik, iv in item.items():
                                if first:
                                    lines.append(f"    - {ik}: \"{iv}\"")
                                    first = False
                                else:
                                    lines.append(f"      {ik}: \"{iv}\"")
                        else:
                            lines.append(f"    - \"{item}\"")
                elif isinstance(v, dict):
                    lines.append(f"  {k}:")
                    for ik, iv in v.items():
                        lines.append(f"    {ik}: \"{iv}\"")

    # v0.6.3:扫描所有 service.volumes,把 named volumes(非相对、非绝对路径源)
    # 收集到顶层 volumes: 段。docker compose 在源是 named volume 时,顶层
    # 不声明会拒绝部署("named volume not declared")。我们的 cds-nm-* 就是这种。
    import re as _re
    named_vols = set()
    for line in lines:
        # 匹配 "      - <name>:/path" 形式,提取 name 部分
        m = _re.match(r"^      - ([A-Za-z][A-Za-z0-9_.-]*):/", line)
        if m:
            named_vols.add(m.group(1))
    if named_vols:
        lines.append("")
        lines.append("volumes:")
        for nv in sorted(named_vols):
            lines.append(f"  {nv}: {{}}")

    return "\n".join(lines) + "\n"


def _emit_scan_result(args: argparse.Namespace, yaml_content: str,
                      signals: dict, note: str) -> None:
    """统一处理 --apply-to-cds / --output / stdout 三种输出。"""
    if args.apply_to_cds:
        pid = args.apply_to_cds
        status, body, _ = _request(
            "POST", f"/api/projects/{urllib.parse.quote(pid)}/pending-import",
            body={"agentName": "cdscli", "purpose": "cdscli scan --apply-to-cds",
                  "composeYaml": yaml_content}, timeout=30,
        )
        if status >= 400:
            die(f"提交失败 HTTP {status}: {body}", code=2 if status < 500 else 3)
        import_id = body.get("importId") if isinstance(body, dict) else None
        approve_url = f"{_cds_base()}/project-list?pendingImport={import_id}"
        ok({"importId": import_id, "approveUrl": approve_url, "signals": signals,
            "yamlLen": len(yaml_content)},
           note=f"已提交待批 (importId={import_id}), 去 {approve_url} 批准")

    if args.output:
        with open(args.output, "w", encoding="utf-8") as f:
            f.write(yaml_content)
        ok({"signals": signals, "writtenTo": args.output},
           note=f"YAML 已写入 {args.output}: {note}")
    ok({"signals": signals, "yaml": yaml_content}, note=note)


# ── cdscli verify(2026-05-01,Phase 2.5)──────────────────────────
#
# 在 scan 之后立刻校验生成的 yaml(或仓库已有的 cds-compose.yml),
# 把"部署一定挂"的硬错误 + "很可能挂"的警告 + "可优化"的提示分级输出。
# 这是把过去 7 个 geo 实战根因(volumes 路径 / port 错位 / dependsOn 漏 /
# schemaful DB 缺 migration / 密码转义)在 scan 端提前拦截的入口。
#
# 校验规则的 SSOT 在 doc/spec.cds.compose-contract.md § 4。

_SCHEMAFUL_DB_NAMES = {"mysql", "mariadb", "postgres", "postgresql", "sqlserver", "mssql", "oracle", "db2"}
_MIGRATION_KEYWORDS = ["migrate", "prisma", "ef database update", "sequelize-cli", "flyway", "rake db:migrate", "alembic upgrade"]
_URL_UNSAFE_CHARS = set("!@#$&+/?")  # 出现在密码里需 URL encode 才能放进连接串


def _verify_load_compose(root: str, explicit_file: str | None = None) -> tuple[str, dict] | None:
    """按 CDS 探测顺序找 compose 文件并解析。返回 (path, doc) 或 None。

    explicit_file: 若传入非 None，直接加载该文件（支持自定义文件名如 cds-comose.yml）。
    """
    try:
        import yaml  # type: ignore
    except ImportError:
        # 尝试自动安装到用户目录，避免让用户手动操作
        import subprocess as _sp
        try:
            _sp.check_call(
                [sys.executable, "-m", "pip", "install", "--quiet", "--user", "pyyaml"],
                stdout=_sp.DEVNULL, stderr=_sp.DEVNULL,
            )
            import importlib as _il
            _il.invalidate_caches()
            import yaml  # type: ignore  # noqa: F811
        except Exception:
            die(
                "verify 需要 PyYAML，自动安装失败。\n"
                "请手动执行: pip install pyyaml（或 python3 -m pip install pyyaml）\n"
                "若无 pip，可用: python3 -m ensurepip --upgrade && python3 -m pip install pyyaml",
                code=4,
            )

    if explicit_file:
        path = explicit_file if os.path.isabs(explicit_file) else os.path.join(root, explicit_file)
        if not os.path.exists(path):
            return None
        with open(path, "r", encoding="utf-8") as f:
            try:
                doc = yaml.safe_load(f.read()) or {}
            except Exception as e:
                die(f"解析 {os.path.basename(path)} 失败: {e}", code=2)
        if not isinstance(doc, dict):
            die(f"{os.path.basename(path)} 顶层不是 dict，无法 verify", code=2)
        return path, doc

    candidates = [
        "cds-compose.yml", "cds-compose.yaml",
        "docker-compose.yml", "docker-compose.yaml",
        "docker-compose.dev.yml", "docker-compose.dev.yaml",
        "compose.yml", "compose.yaml",
    ]
    for name in candidates:
        path = os.path.join(root, name)
        if not os.path.exists(path):
            continue
        with open(path, "r", encoding="utf-8") as f:
            try:
                doc = yaml.safe_load(f.read()) or {}
            except Exception as e:
                die(f"解析 {name} 失败: {e}", code=2)
        if not isinstance(doc, dict):
            die(f"{name} 顶层不是 dict,无法 verify", code=2)
        return path, doc
    return None


def _verify_collect_env_keys(doc: dict) -> set[str]:
    """收集仓库声明的 env key。

    值可来自 x-cds-env 的非密钥默认值，也可只在 x-cds-env-meta 声明后由
    CDS 项目 env scope 托管。后者避免为了通过校验把密钥占位符写回仓库。
    """
    env = doc.get("x-cds-env") or {}
    meta = doc.get("x-cds-env-meta") or {}
    keys = set(env.keys()) if isinstance(env, dict) else set()
    if isinstance(meta, dict):
        keys.update(meta.keys())
    return keys


def _verify_extract_var_refs(value: str) -> list[str]:
    """从字符串里抽出所有 ${VAR} 引用名(不含 :- 默认值场景)。"""
    import re
    if not isinstance(value, str):
        return []
    return re.findall(r"\$\{(\w+)(?::-[^}]*)?\}", value)


def _verify_has_default(value: str, var: str) -> bool:
    """判断 ${VAR:-default} 形式是否带 default。"""
    import re
    return bool(re.search(rf"\$\{{{re.escape(var)}:-[^}}]*\}}", value or ""))


def _verify_is_app_service(svc: dict) -> bool:
    """与 TS `isAppServiceCandidate`(cds/src/services/compose-parser.ts)完全对齐。

    app 候选当且仅当满足下列任一:
      - 有"应用源码"挂载(./xxx:/path,排除 init / 配置文件挂载)— 强信号
      - 有 `build:` 指令且 *无* docker-level healthcheck

    后者把 `build: ./backend` 这类没声明 source mount 的应用服务也算 app(否则
    verify 会跳过 `_verify_app_workdir` / `_verify_app_ports`,让 app 漏检);
    同时把 `build: ./custom-postgres` + healthcheck 这种自建 infra 留在 infra 侧。

    Bugbot fix(PR #521 第十二轮 Bug 1)— 排除 init script / 配置文件挂载,
    防止 mysql 自带 `./init.sql:/docker-entrypoint-initdb.d/` 被误归 app。

    Bugbot fix(PR #521 第十五轮)— 补齐 build + no-healthcheck 分支,与 TS
    `isAppServiceCandidate` 真正对齐(之前 docstring 声称对齐 TS 但只覆盖
    源码挂载分支,build-only 应用在 verify 路径被错归 infra 漏检)。
    """
    vols = svc.get("volumes") or []
    if isinstance(vols, list) and any(_is_app_source_mount(v) for v in vols if isinstance(v, str)):
        return True
    if not svc.get("build"):
        return False
    healthcheck = svc.get("healthcheck")
    has_docker_healthcheck = (
        isinstance(healthcheck, dict) and healthcheck.get("test") is not None
    )
    return not has_docker_healthcheck


def _resolve_project_root(yaml_root: str, svc_volumes: list[str]) -> str:
    """mdimp 缺陷 #3:YAML 不在项目根时,verify 应聪明定位到真实项目根。

    策略:
      1. 收集 volumes 的相对源路径(./imp-admin 等)
      2. 候选目录 = yaml_root + 向上 5 级祖先 + yaml_root 一层子目录(覆盖 YAML 在 /tmp,
         项目在 /tmp/fix_fixture 的场景)
      3. 选第一个能解析到所有/最多 volumes 的候选
    """
    if not yaml_root:
        return yaml_root
    rel_sources: list[str] = []
    for v in svc_volumes or []:
        if not isinstance(v, str):
            continue
        src = v.split(":")[0]
        if src.startswith("./") or src == ".":
            rel_sources.append(_strip_dot_slash(src) or ".")
    if not rel_sources:
        return yaml_root
    cur = os.path.abspath(yaml_root)
    candidates: list[str] = [cur]
    # 向上找祖先(最多 5 级)
    walk = cur
    for _ in range(5):
        parent = os.path.dirname(walk)
        if parent == walk:
            break
        candidates.append(parent)
        walk = parent
    # 向下找一层子目录(YAML 放在父目录、项目在子目录的常见误用)
    try:
        for sub in os.listdir(cur):
            sub_path = os.path.join(cur, sub)
            if os.path.isdir(sub_path) and not sub.startswith(".") and \
                    sub not in {"node_modules", "dist", "build", "target"}:
                candidates.append(sub_path)
    except Exception:
        pass
    # 选解析到 volume 数最多的候选(且 > 0);打平时优先 yaml_root
    best = yaml_root
    best_score = -1
    for cand in candidates:
        score = sum(1 for rel in rel_sources if os.path.isdir(os.path.join(cand, rel)))
        if score > best_score:
            best_score = score
            best = cand
    return best if best_score > 0 else yaml_root


def _verify_app_workdir(svc_name: str, svc: dict, root: str) -> list[dict]:
    """ERROR:app 的相对 mount workDir 在仓库根不存在。

    mdimp 缺陷 #3:如果 root(YAML 父目录)解析失败,自动向上找 .git/pom.xml 仓库根。
    """
    issues: list[dict] = []
    vols = svc.get("volumes") or []
    if not isinstance(vols, list):
        return issues
    # 第一步:尝试用更聪明的项目根做基准
    effective_root = _resolve_project_root(root, vols)
    for v in vols:
        if not isinstance(v, str):
            continue
        src = v.split(":")[0]
        if not (src.startswith("./") or src == "."):
            continue
        rel = _strip_dot_slash(src) or "."
        full = os.path.join(effective_root, rel)
        if not os.path.isdir(full):
            issues.append({
                "severity": "ERROR",
                "service": svc_name,
                "rule": "app-workdir-missing",
                "message": f"应用 {svc_name} 引用的相对路径 {src!r} 在仓库内不存在(实际查 {full})",
                "fix": f"确认仓库里有该子目录,或修正 cds-compose.yml 的 volumes 段",
            })
    return issues


def _verify_app_ports(svc_name: str, svc: dict) -> list[dict]:
    """ERROR:app 缺 ports 段。"""
    if not svc.get("ports"):
        return [{
            "severity": "ERROR",
            "service": svc_name,
            "rule": "app-ports-missing",
            "message": f"应用 {svc_name} 缺 ports: 段,CDS 不知道容器监听哪个端口",
            "fix": "ports 段加一项,如 ['3000'],数字必须等于应用代码真实监听端口",
        }]
    return []


def _verify_web_entries(app_services: dict) -> list[dict]:
    """校验用户可见 Web 入口，禁止从 readiness/healthcheck 反推。"""
    import re
    issues: list[dict] = []
    declared: list[tuple[str, dict, dict]] = []
    probe_re = re.compile(
        r"(?:^|/)(?:health|healthz|health-check|ready|readyz|readiness|live|livez|liveness)(?:/|$)",
        re.IGNORECASE,
    )

    for name, svc in app_services.items():
        labels = svc.get("labels") or {}
        if isinstance(labels, list):
            parsed: dict[str, str] = {}
            for item in labels:
                if isinstance(item, str) and "=" in item:
                    key, value = item.split("=", 1)
                    parsed[key.strip()] = value.strip()
            labels = parsed
        if not isinstance(labels, dict):
            labels = {}
        entry_keys = [k for k in labels if str(k).startswith("cds.web-entry-")]
        entry_name = str(labels.get("cds.web-entry-name") or "").strip()
        entry_path = str(labels.get("cds.web-entry-path") or "/").strip()
        if entry_keys and not entry_name:
            issues.append({
                "severity": "ERROR",
                "service": name,
                "rule": "web-entry-name-missing",
                "message": f"应用 {name} 声明了 cds.web-entry-*，但缺少用户定义的 cds.web-entry-name",
                "fix": f"为 {name} 添加 cds.web-entry-name，例如产品或页面名称",
            })
            continue
        if not entry_name:
            continue
        if not entry_path.startswith("/") or entry_path.startswith("//") or probe_re.search(entry_path.split("?", 1)[0].split("#", 1)[0]):
            issues.append({
                "severity": "ERROR",
                "service": name,
                "rule": "web-entry-path-not-page",
                "message": f"应用 {name} 的 Web 入口 {entry_path!r} 不是站内页面，或是机器探活地址",
                "fix": "把 cds.web-entry-path 改为用户可操作页面；探活继续只写 cds.readiness-path",
            })
            continue
        declared.append((name, svc, labels))

    explicit_primary = [
        name for name, _svc, labels in declared
        if str(labels.get("cds.web-entry-primary") or "").strip().lower() in {"true", "1"}
    ]
    inferred_primary = [
        name for name, _svc, labels in declared
        if str(labels.get("cds.path-prefix") or "").strip() == "/"
    ]
    if len(explicit_primary) > 1:
        issues.append({
            "severity": "ERROR",
            "service": ",".join(explicit_primary),
            "rule": "web-entry-primary-duplicate",
            "message": f"多个服务同时声明主入口: {', '.join(explicit_primary)}",
            "fix": "只保留一个 cds.web-entry-primary；通常 path-prefix=/ 的 Web 服务会被自动识别",
        })
    if declared and not explicit_primary and not inferred_primary:
        issues.append({
            "severity": "WARNING",
            "service": "(web-entries)",
            "rule": "web-entry-primary-missing",
            "message": "已声明 Web 入口，但没有任何入口能被识别为主页面",
            "fix": "给主 Web 服务设置 cds.path-prefix: /，歧义场景再加 cds.web-entry-primary: true",
        })
    return issues


def _verify_infra_image(svc_name: str, svc: dict) -> list[dict]:
    """ERROR:infra 既无 build 又无 image。"""
    if not svc.get("image") and not svc.get("build"):
        return [{
            "severity": "ERROR",
            "service": svc_name,
            "rule": "infra-image-missing",
            "message": f"基础设施 {svc_name} 既无 image 又无 build,CDS 无法启动",
            "fix": "加 image: <镜像>:<tag>,如 mongo:8.0 / mysql:8 / redis:7-alpine",
        }]
    return []


def _verify_env_resolves(svc_name: str, svc: dict, env_keys: set[str]) -> list[dict]:
    """ERROR:env 里的 ${VAR} 在 x-cds-env 里没定义,也无 default。

    CDS 运行时变量白名单（由 CDS 服务端在容器启动时注入，verify 阶段无法预知）：
      - CDS_HOST：CDS 服务地址
      - CDS_PROJECT_ID / CDS_PROJECT_SLUG：项目身份
      - CDS_COMMIT_SHA / CDS_BRANCH_SLUG：本次部署的版本身份
      - CDS_*_PORT：CDS 为每个 service 分配的端口变量
      - CDS_*_HOST：CDS 为每个 service 分配的 hostname 变量
      - CDS_*_URL：CDS 自动组装的连接串
    这些变量不需要在 x-cds-env 中定义，verify 不报 ERROR。
    """
    # CDS 运行时注入变量的后缀模式，详见 reference/scan.md
    # 仅包含 CDS 服务端自动分配的网络层变量（端口/主机名/连接串）。
    # _PASSWORD / _USER / _DB 等凭据变量不在此列——它们必须由项目在 x-cds-env 中显式定义。
    _CDS_RUNTIME_SUFFIXES = ("_PORT", "_HOST", "_URL")
    _CDS_RUNTIME_EXACT = {
        "CDS_HOST",
        "CDS_PROJECT_ID",
        "CDS_PROJECT_SLUG",
        "CDS_COMMIT_SHA",
        "CDS_BRANCH_SLUG",
    }

    issues: list[dict] = []
    env = svc.get("environment") or {}
    env_self_keys = set(env.keys()) if isinstance(env, dict) else set()

    def _check_string(field_label: str, src_str: str) -> None:
        if not isinstance(src_str, str):
            return
        for var in _verify_extract_var_refs(src_str):
            if var in env_keys:
                continue
            if _verify_has_default(src_str, var):
                continue
            # 同 service environment 自身 key 也算定义
            if var in env_self_keys:
                continue
            # CDS 运行时变量白名单
            if var in _CDS_RUNTIME_EXACT or (
                var.startswith("CDS_") and any(var.endswith(sfx) for sfx in _CDS_RUNTIME_SUFFIXES)
            ):
                issues.append({
                    "severity": "INFO",
                    "service": svc_name,
                    "rule": "env-var-cds-runtime",
                    "message": f"{svc_name}.{field_label} 引用 ${{{var}}}，这是 CDS 运行时注入变量，无需在 x-cds-env 中定义",
                    "fix": "如需本地 verify 通过，可加 fallback: ${" + var + ":-localhost}",
                })
                continue
            issues.append({
                "severity": "ERROR",
                "service": svc_name,
                "rule": "env-var-unresolved",
                "message": f"{svc_name}.{field_label} 引用 ${{{var}}},但 x-cds-env 里没该变量也无默认值",
                "fix": f"在 x-cds-env 加 {var}: <值>,或改成 ${{{var}:-fallback}}",
                "meta": {"var": var},
            })

    if isinstance(env, dict):
        for k, v in env.items():
            if isinstance(v, str):
                _check_string(f"environment.{k}", v)

    # Issue #566 缺陷 #11:env-var-unresolved 必须扫 command / entrypoint / args
    # (redis: command: redis-server --requirepass ${CDS_REDIS_PASSWORD} 老规则会漏)
    for field_name in ("command", "entrypoint", "args"):
        val = svc.get(field_name)
        if isinstance(val, str):
            _check_string(field_name, val)
        elif isinstance(val, list):
            for idx, item in enumerate(val):
                if isinstance(item, str):
                    _check_string(f"{field_name}[{idx}]", item)
    return issues


# Bugbot fix(2026-05-04 PR #523):F13/F14 专用窄表 — 只匹配真 DB schema
# 初始化路径(mysql/postgres/mongodb 都用 `/docker-entrypoint-initdb.d/`)。
# 不复用上面的 `_INIT_SCRIPT_TARGET_PREFIXES`,那个为 `_is_app_source_mount`
# 设计,包含 `/etc/` `/usr/local/etc/` `/init/` 通用配置目录。如 redis.conf
# 挂到 `/etc/redis/` 不算 DB init script,但宽前缀会让 F14 误抑制 WARN +
# F13 误发 INFO。
_DB_INIT_SCRIPT_TARGET_PREFIXES = (
    "/docker-entrypoint-initdb.d/",
)


def _collect_init_script_mounts(infra_services: dict) -> list[tuple[str, str]]:
    """扫描所有 infra service,返回 (service_name, source_path) 列表 — 命中
    `/docker-entrypoint-initdb.d/` 这种 DB schema 初始化路径的本地挂载。

    用于 F13(verify INFO 提示)+ F14(`schemaful-db-no-migration` WARNING 抑制)。
    严格匹配 DB init 路径,不覆盖 `/etc/` 这类通用配置(redis.conf 等)。
    """
    out: list[tuple[str, str]] = []
    for svc_name, svc in infra_services.items():
        if not isinstance(svc, dict):
            continue
        vols = svc.get("volumes") or []
        if not isinstance(vols, list):
            continue
        for v in vols:
            if not isinstance(v, str):
                continue
            parts = v.split(":")
            if len(parts) < 2:
                continue
            source, target = parts[0], parts[1]
            if not (source.startswith("./") or source == "."):
                continue
            if any(target.startswith(t) for t in _DB_INIT_SCRIPT_TARGET_PREFIXES):
                out.append((svc_name, source))
    return out


def _is_schemaful_db_image(image_value: object) -> bool:
    """判断 docker image 是否是 schemaful DB(mysql/mariadb/postgres/sqlserver/oracle/db2)。"""
    if not isinstance(image_value, str):
        return False
    image_lower = image_value.lower()
    return any(kw in image_lower for kw in _SCHEMAFUL_DB_NAMES)


def _verify_schemaful_db_migration(infra_services: dict, app_services: dict) -> list[dict]:
    """WARNING:命中 schemaful DB 时,应用 command 应含 migration 关键词;但若
    *该 schemaful DB 自身* 已挂 init.sql 到 `/docker-entrypoint-initdb.d/` 也算
    "已自带 schema 引导",不再 WARN(F14 修复:demo 走 init.sql 不是 ORM 时被误报)。

    Bugbot fix(2026-05-04 PR #523 第五轮):之前 short-circuit 用
    `_collect_init_script_mounts(infra_services)` 扫了 *全部* infra,会出现
    「mysql 没 init,但 mongodb 有 init.js」也被当成 schemaful DB 已自带
    schema 的误判。现在按 service 名 → image 类型查表,只看 schemaful
    DB 自己有没有 init script。
    """
    schemaful_db_names = {
        name for name, svc in infra_services.items()
        if isinstance(svc, dict) and _is_schemaful_db_image(svc.get("image"))
    }
    if not schemaful_db_names:
        return []
    # 只取属于 schemaful DB 的 init mount(忽略 mongodb 等 schemaless DB 的 init.js)
    schemaful_db_init_mounts = [
        (svc_name, source)
        for svc_name, source in _collect_init_script_mounts(infra_services)
        if svc_name in schemaful_db_names
    ]
    if schemaful_db_init_mounts:
        return []
    issues: list[dict] = []
    for name, svc in app_services.items():
        cmd = svc.get("command") or ""
        if isinstance(cmd, list):
            cmd = " ".join(str(c) for c in cmd)
        cmd_lower = cmd.lower()
        if any(kw in cmd_lower for kw in _MIGRATION_KEYWORDS):
            continue
        issues.append({
            "severity": "WARNING",
            "service": name,
            "rule": "schemaful-db-no-migration",
            "message": f"项目含 schemaful DB(MySQL/Postgres/SQL Server),但应用 {name}.command 不含 migration 关键词,且 schemaful DB 自身未挂 init script",
            "fix": "二选一:(a) 在 command 前缀加 ORM migration 命令,如 prisma migrate deploy / dotnet ef database update / npm run migration:run;或 (b) 把建表脚本挂到 mysql/postgres 的 /docker-entrypoint-initdb.d/init.sql",
        })
    return issues


def _verify_init_script_ack(infra_services: dict) -> list[dict]:
    """INFO:扫描到 init script 挂载时给出确认提示(F13)。

    背景:用户在 mysql/postgres demo 里挂 `./init.sql:/docker-entrypoint-initdb.d/init.sql`
    走 schema 初始化,verify 只在 _verify_schemaful_db_migration 静默接受这个事实,
    用户看不到 cdscli 已经识别。F13 加 INFO 让"我知道你挂了 init.sql"显式可见。
    """
    mounts = _collect_init_script_mounts(infra_services)
    if not mounts:
        return []
    # 同 service 多脚本聚合成一行
    by_svc: dict[str, list[str]] = {}
    for svc_name, source in mounts:
        by_svc.setdefault(svc_name, []).append(source)
    issues: list[dict] = []
    for svc_name in sorted(by_svc):
        sources = sorted(set(by_svc[svc_name]))
        listing = ", ".join(sources)
        issues.append({
            "severity": "INFO",
            "service": svc_name,
            "rule": "infra-init-script-detected",
            "message": f"{svc_name} 已挂 init script: {listing} → /docker-entrypoint-initdb.d/(首次启动会执行,改脚本后需 reset data volume 才会重跑)",
            "fix": "无需修复;若想改 schema 后重跑,删除该 infra 的 data volume 后重 deploy",
        })
    return issues


def _verify_password_url_safety(env_decls: dict) -> list[dict]:
    """INFO:连接串 env 含密码引用,且 x-cds-env 里的密码值含未编码特殊字符。"""
    issues: list[dict] = []
    for k, v in env_decls.items():
        if not isinstance(v, str):
            continue
        # 启发式:连接串风格(含 ://)且含 ${VAR} 引用
        if "://" not in v or "${" not in v:
            continue
        # 找出引用的密码变量,看其值
        for var in _verify_extract_var_refs(v):
            ref_val = env_decls.get(var)
            if not isinstance(ref_val, str):
                continue
            if any(c in _URL_UNSAFE_CHARS for c in ref_val):
                issues.append({
                    "severity": "INFO",
                    "service": "x-cds-env",
                    "rule": "password-url-unsafe",
                    "message": f"x-cds-env.{k} 引用 ${{{var}}},而 {var} 含 URL 不安全字符({sorted(set(c for c in ref_val if c in _URL_UNSAFE_CHARS))})",
                    "fix": f"如果该变量出现在连接串中,可能需要 url-encode 或换密码;_gen_password 已改用 token_urlsafe 避免此问题",
                })
                break
    return issues


def _verify_dependsOn_hint(app_services: dict, infra_services: dict) -> list[dict]:
    """INFO:env 引用了 ${MONGODB_URL}/${DATABASE_URL}/${REDIS_URL} 但 dependsOn 不含对应 infra。
    Phase 2 兜底起 infra 后即使不写 dependsOn 也能跑,但显式声明仍利于自文档化。

    Bugbot fix(PR #521 第四轮):DATABASE_URL 不再硬编码 infra_id="mysql",
    根据本项目实际存在的 infra 动态选(postgres/mysql/mariadb 任一命中)→
    避免在 postgres 项目里 hint 文案误说"引用了 mysql 连接串"。"""
    # url_keys → 候选 infra(按优先级,本项目命中第一个就用)
    hint_map = [
        (["MONGODB_URL", "MONGO_URL", "CDS_MONGODB_URL"], ["mongodb"]),
        # DATABASE_URL 是通用名,可能是 mysql/mariadb/postgres,按 infra 实际存在的选
        (["DATABASE_URL", "CDS_DATABASE_URL"], ["postgres", "mysql", "mariadb"]),
        (["POSTGRES_URL", "CDS_POSTGRES_URL"], ["postgres"]),
        (["MYSQL_URL", "CDS_MYSQL_URL"], ["mysql", "mariadb"]),
        (["REDIS_URL", "CDS_REDIS_URL"], ["redis"]),
        (["AMQP_URL", "CDS_AMQP_URL"], ["rabbitmq"]),
        (["S3_ENDPOINT", "CDS_S3_ENDPOINT"], ["minio"]),
    ]
    issues: list[dict] = []
    infra_names = set(infra_services.keys())
    for app_name, svc in app_services.items():
        env = svc.get("environment") or {}
        if not isinstance(env, dict):
            continue
        deps_raw = svc.get("depends_on") or []
        deps = list(deps_raw.keys()) if isinstance(deps_raw, dict) else list(deps_raw)
        env_text = " ".join(str(v) for v in env.values())
        for url_keys, candidate_infras in hint_map:
            if not any(uk in env_text for uk in url_keys):
                continue
            # 在候选 infra 列表里挑本项目实际有的第一个,作为提示对象
            matched_infra = next((c for c in candidate_infras if c in infra_names), None)
            if matched_infra is None:
                continue
            # Bugbot fix(PR #521 第十三轮 Bug 1)— 只判断是否声明了**该 url 候选**
            # infra,不再用全量 declared_dep_aliases 一刀切。之前若 app 声明
            # depends_on:[redis] 就会把 postgres / mongo 等所有缺漏全部静音。
            # 现在 DATABASE_URL 命中的候选是 [postgres,mysql,mariadb],只要其中
            # 任一在 deps 里就不再 hint(声明 mysql 的项目用 DATABASE_URL 不算缺)。
            if any(c in deps for c in candidate_infras):
                continue
            issues.append({
                "severity": "INFO",
                "service": app_name,
                "rule": "depends-on-hint",
                "message": f"{app_name} environment 引用了 {matched_infra} 连接串,但 depends_on 没声明该 infra",
                "fix": f"考虑加 depends_on: [{matched_infra}](Phase 2 后即使不写也兜底自动起,但显式声明利于自文档化)",
                "meta": {"service": app_name, "infra": matched_infra},
            })
    return issues


def _verify_scan_signals(doc: dict) -> list[dict]:
    """Issue #566 缺陷 #9 / mdimp 缺陷 #5:读 x-cds-signals,把 scan 阶段的 partial /
    missingInfra / warnings / skippedComposeFiles 复盘成 verify 的 WARNING,
    防止 Agent 看到 verify=ok 误判可部署。
    """
    issues: list[dict] = []
    sig = doc.get("x-cds-signals")
    if not isinstance(sig, dict):
        return issues
    if sig.get("status") == "partial":
        reason = sig.get("partialReason") or "scan 阶段标记 partial"
        issues.append({
            "severity": "WARNING",
            "service": "(top-level)",
            "rule": "scan-status-partial",
            "message": f"scan 自评估为 partial: {reason}",
            "fix": "复核 x-cds-signals.warnings/missingInfra,补齐 infra 或人工确认后部署",
        })
    missing = sig.get("missingInfra") or []
    if isinstance(missing, list) and missing:
        issues.append({
            "severity": "WARNING",
            "service": "(top-level)",
            "rule": "scan-missing-infra",
            "message": f"后端检测到缺失 infra: {', '.join(str(x) for x in missing)}",
            "fix": "在 services 段补齐对应 infra 或在 CDS 复用共享 infra,然后重跑 scan",
        })
    warnings = sig.get("warnings") or []
    if isinstance(warnings, list):
        for w in warnings:
            issues.append({
                "severity": "WARNING",
                "service": "(top-level)",
                "rule": "scan-warning",
                "message": str(w),
            })
    skipped = sig.get("skippedComposeFiles") or []
    if isinstance(skipped, list) and skipped:
        issues.append({
            "severity": "INFO",
            "service": "(top-level)",
            "rule": "scan-skipped-compose",
            "message": f"scan 阶段未展开的 docker-compose: {', '.join(str(x) for x in skipped)}",
        })
    return issues


def _verify_run_all(doc: dict, root: str) -> list[dict]:
    services = doc.get("services") or {}
    if not isinstance(services, dict):
        return [{
            "severity": "ERROR",
            "service": "(top-level)",
            "rule": "services-section-missing",
            "message": "compose 文件 services 段缺失或不是 dict",
            "fix": "添加 services: 段并定义至少一个 service",
        }]
    env_keys = _verify_collect_env_keys(doc)
    env_decls = doc.get("x-cds-env") if isinstance(doc.get("x-cds-env"), dict) else {}
    app_services = {n: s for n, s in services.items() if isinstance(s, dict) and _verify_is_app_service(s)}
    infra_services = {n: s for n, s in services.items() if isinstance(s, dict) and not _verify_is_app_service(s)}

    issues: list[dict] = []
    # ERROR
    for name, svc in app_services.items():
        issues += _verify_app_workdir(name, svc, root)
        issues += _verify_app_ports(name, svc)
        issues += _verify_env_resolves(name, svc, env_keys)
    for name, svc in infra_services.items():
        issues += _verify_infra_image(name, svc)
        issues += _verify_env_resolves(name, svc, env_keys)
    # WARNING
    issues += _verify_schemaful_db_migration(infra_services, app_services)
    issues += _verify_scan_signals(doc)
    issues += _verify_web_entries(app_services)
    # INFO
    issues += _verify_init_script_ack(infra_services)
    issues += _verify_password_url_safety(env_decls)
    issues += _verify_dependsOn_hint(app_services, infra_services)
    return issues


# ── 评分(WS4)+ 自愈(WS5):SSOT doc/spec.cds.compose-contract.md § 4.4 / § 4.5 ──

# 每级严重度扣分。垃圾 compose(多 ERROR)分数被快速压到 F,挡在部署门外。
_VERIFY_SEVERITY_PENALTY = {"ERROR": 25, "WARNING": 8, "INFO": 2}
# 等级分档(score >= threshold → grade)。从高到低匹配。
_VERIFY_GRADE_BANDS = [(90, "A"), (75, "B"), (60, "C"), (40, "D"), (0, "F")]


def _verify_grade(score: int) -> str:
    for threshold, grade in _VERIFY_GRADE_BANDS:
        if score >= threshold:
            return grade
    return "F"


def _verify_score(issues: list[dict]) -> dict:
    """把 ERROR/WARNING/INFO 聚合成 0-100 评分 + 字母等级。

    SSOT:doc/spec.cds.compose-contract.md § 4.4。评分只看 issue 严重度,
    满分 100,逐条扣分,下限 0。等级用于教程示例与 CI 的质量门禁。
    """
    deductions = {sev: 0 for sev in _VERIFY_SEVERITY_PENALTY}
    for i in issues:
        sev = i.get("severity")
        if sev in _VERIFY_SEVERITY_PENALTY:
            deductions[sev] += _VERIFY_SEVERITY_PENALTY[sev]
    total = sum(deductions.values())
    score = max(0, 100 - total)
    return {
        "score": score,
        "grade": _verify_grade(score),
        "deductions": deductions,
    }


# ── 自愈 fixer 注册表 ──
# 只对"机器能确定地修对"的规则做自动修补;其余只给建议(复用 issue 的 fix 文案)。
# fixer 签名:fixer(doc: dict, issue: dict) -> str | None
#   返回人类可读的"我改了什么";返回 None 表示本条无法自动修(降级为建议)。


def _autofix_env_var_unresolved(doc: dict, issue: dict) -> str | None:
    """ERROR env-var-unresolved → 在 x-cds-env 补一个占位变量,让 ${VAR} 闭环解析。

    占位值是 CHANGE_ME,verify 会通过但**仍需人工填真值**——输出里会标注。
    """
    var = (issue.get("meta") or {}).get("var")
    if not var:
        return None
    env = doc.get("x-cds-env")
    if not isinstance(env, dict):
        env = {}
        doc["x-cds-env"] = env
    if var in env:
        # 同一次修复循环里已被前一条 issue 补入;视为已修,不降级为 manual。
        return f"x-cds-env 已含 {var}(同次修复,无需重复写入)"
    env[var] = "CHANGE_ME"
    return f"x-cds-env 新增 {var}: CHANGE_ME(占位,需人工改成真实值)"


def _autofix_depends_on_hint(doc: dict, issue: dict) -> str | None:
    """INFO depends-on-hint → 给应用 service 的 depends_on 补上引用到的 infra。"""
    meta = issue.get("meta") or {}
    svc_name, infra = meta.get("service"), meta.get("infra")
    if not svc_name or not infra:
        return None
    services = doc.get("services")
    if not isinstance(services, dict) or svc_name not in services:
        return None
    svc = services[svc_name]
    if not isinstance(svc, dict):
        return None
    deps = svc.get("depends_on")
    if isinstance(deps, dict):
        if infra in deps:
            return None
        deps[infra] = {"condition": "service_started"}
    else:
        if isinstance(deps, str):
            deps = [deps]
        elif not isinstance(deps, list):
            deps = []
        if infra in deps:
            return None
        deps.append(infra)
        svc["depends_on"] = deps
    return f"{svc_name}.depends_on 补上 {infra}"


# rule → (fixer, 是否需人工复核)。needsReview=True 表示自动修了但值是占位/需确认。
_AUTOFIX_RULES: dict[str, tuple] = {
    "env-var-unresolved": (_autofix_env_var_unresolved, True),
    "depends-on-hint": (_autofix_depends_on_hint, False),
}


def _verify_autofix(compose_path: str, doc: dict, issues: list[dict]) -> dict:
    """对可自愈的 issue 逐条修补 doc,产出 patched YAML + diff + 建议清单。

    返回 {autoFixed: [...], needsReview: bool, manual: [...], patchedYaml, diff}。
    不落盘——是否写文件由调用方按 --write 决定。
    """
    import copy as _copy
    import difflib as _difflib
    try:
        import yaml  # type: ignore
    except ImportError:
        die("verify --fix 需要 PyYAML", code=4)

    with open(compose_path, "r", encoding="utf-8") as f:
        original_text = f.read()

    patched = _copy.deepcopy(doc)
    auto_fixed: list[dict] = []
    needs_review = False
    manual: list[dict] = []

    for issue in issues:
        rule = issue.get("rule")
        entry = _AUTOFIX_RULES.get(rule) if rule else None
        if entry is None:
            # 不可自动修 → 收进建议清单
            manual.append({
                "severity": issue.get("severity"),
                "service": issue.get("service"),
                "rule": rule,
                "message": issue.get("message"),
                "fix": issue.get("fix"),
            })
            continue
        fixer, review = entry
        desc = fixer(patched, issue)
        if desc is None:
            # fixer 放弃(信息不足)→ 也降级为建议
            manual.append({
                "severity": issue.get("severity"),
                "service": issue.get("service"),
                "rule": rule,
                "message": issue.get("message"),
                "fix": issue.get("fix"),
            })
            continue
        auto_fixed.append({"rule": rule, "service": issue.get("service"), "applied": desc})
        if review:
            needs_review = True

    patched_text = yaml.safe_dump(
        patched, sort_keys=False, default_flow_style=False, allow_unicode=True
    )
    diff = "".join(_difflib.unified_diff(
        original_text.splitlines(keepends=True),
        patched_text.splitlines(keepends=True),
        fromfile=os.path.basename(compose_path),
        tofile=os.path.basename(compose_path) + " (patched)",
    ))
    return {
        "autoFixed": auto_fixed,
        "needsReview": needs_review,
        "manual": manual,
        "patchedYaml": patched_text,
        "diff": diff,
    }


def _verify_server_lint(compose_text: str) -> list[dict]:
    """拓扑体检走 CDS 后端（SSOT：cds/src/services/topology-lint.ts）。

    未连接 CDS 时不装作跑过：返回一条 INFO 说明跳过了哪些检查，让读者知道这份报告不完整。
    网络或服务端错误同样降级为 INFO，不让 verify 因为体检接口不可达而整体失败。
    """
    if not compose_text.strip():
        return []
    if not os.environ.get("CDS_HOST", "").strip() or not _has_cds_auth():
        return [{
            "severity": "INFO",
            "service": "(topology)",
            "rule": "topology-lint-skipped",
            "message": "未连接 CDS，拓扑体检（前缀冲突 / 探活前缀 / 子域抢根路径 / 游离服务）未运行",
            "fix": "cdscli connect 完成项目授权后重跑 verify",
        }]
    status, body, _headers = _request("POST", "/api/compose/lint",
                                      body={"composeYaml": compose_text},
                                      timeout=20, fatal_network_errors=False)
    if status != 200 or not isinstance(body, dict) or not isinstance(body.get("findings"), list):
        msg = body.get("message") if isinstance(body, dict) else str(body)[:200]
        return [{
            "severity": "INFO",
            "service": "(topology)",
            "rule": "topology-lint-unavailable",
            "message": f"拓扑体检接口不可用（HTTP {status}）：{msg}",
            "fix": "检查 CDS_HOST 与 CDS 版本（需要含 POST /api/compose/lint 的版本）后重跑",
        }]
    sev_map = {"error": "ERROR", "warn": "WARNING", "info": "INFO"}
    out: list[dict] = []
    for f in body["findings"]:
        if not isinstance(f, dict):
            continue
        out.append({
            "severity": sev_map.get(str(f.get("severity")), "INFO"),
            "service": ",".join(f.get("services") or []) or "(topology)",
            "rule": f"topology/{f.get('rule')}",
            "message": str(f.get("message") or ""),
            "fix": str(f.get("fix") or ""),
        })
    return out


def _resolve_branch_id_for_cwd() -> str:
    """当前 git 分支 → CDS 分支 id（与 preview-url 同一套项目身份匹配，找不到就 die）。"""
    try:
        branch = subprocess.check_output(["git", "branch", "--show-current"], text=True, stderr=subprocess.DEVNULL).strip()
        repo_root = subprocess.check_output(["git", "rev-parse", "--show-toplevel"], text=True, stderr=subprocess.DEVNULL).strip()
    except subprocess.CalledProcessError:
        die("当前目录不在 git 仓库内；请显式传分支 id", code=1)
        return ""
    if not branch:
        die("当前没有分支（detached HEAD？）；请显式传分支 id", code=1)
        return ""
    body = _call_safe("GET", _branches_path(), timeout=10)
    if not isinstance(body, dict) or body.get("__error__"):
        die("调 /api/branches 失败，无法解析当前分支的 CDS id", code=3, extra={"response": body})
        return ""
    hints = _branch_lookup_project_slug_hints(repo_root)
    project_scoped = bool(os.environ.get("CDS_PROJECT_ID", "").strip())
    matches = _match_branches_for_project(body.get("branches") or [], branch, hints, project_scoped)
    if not matches:
        die(f"CDS 上没有当前分支 '{branch}' 的记录；请显式传分支 id（cdscli branch list 可查）", code=2)
        return ""
    return str(matches[0].get("id"))


def _topology_tree_lines(payload: dict) -> list[str]:
    """把 GET /api/branches/:id/service-graph 的结果画成文字树（与运行画布同一份分层）。"""
    graph = payload.get("graph") or {}
    lint = payload.get("lint") or {}
    nodes = {n.get("rawId"): n for n in (graph.get("nodes") or []) if n.get("kind") == "service"}
    role_src = {"declared": "声明", "route": "路由事实", "name": "名字", "default": "默认"}
    findings_by_svc: dict[str, list[str]] = {}
    for f in lint.get("findings") or []:
        tag = {"error": "错误", "warn": "警告", "info": "建议"}.get(f.get("severity"), "?")
        for svc in f.get("services") or []:
            findings_by_svc.setdefault(svc, []).append(f"{tag}: {f.get('rule')}")

    def node_label(sid: str) -> str:
        n = nodes.get(sid) or {}
        role = (n.get("role") or "?").upper()
        src = role_src.get(n.get("roleSource"), "?")
        marks = findings_by_svc.get(sid) or []
        tail = f"   <{'; '.join(marks)}>" if marks else ""
        return f"{sid} ({role}, {src}){tail}"

    out = [f"入口 {payload.get('branch')} · 分支 {payload.get('branchId')}"]
    sites = graph.get("sites") or []
    for si, site in enumerate(sites):
        last_site = si == len(sites) - 1 and not graph.get("internal")
        head = "└─" if last_site else "├─"
        title = "主域名" if site.get("kind") == "main" else f"子域 {site.get('subdomain')}"
        shell = site.get("shellId")
        shell_note = "（按名兜底）" if site.get("shellSource") == "convention" else ""
        out.append(f"{head} {title}  壳 {node_label(shell) if shell else '（无）'}{shell_note}")
        indent = "   " if last_site else "│  "
        members = site.get("members") or []
        for mi, m in enumerate(members):
            mh = "└─" if mi == len(members) - 1 else "├─"
            conv = "（按名约定）" if m.get("viaConvention") else ""
            out.append(f"{indent}{mh} {' '.join(m.get('prefixes') or [])}{conv} → {node_label(m.get('id'))}")
    internal = graph.get("internal") or []
    callers: dict[str, list[str]] = {}
    for e in graph.get("edges") or []:
        if str(e.get("from", "")).startswith("service:") and str(e.get("to", "")).startswith("service:"):
            callers.setdefault(e["to"][8:], []).append(e["from"][8:])
    for ii, sid in enumerate(internal):
        ih = "└─" if ii == len(internal) - 1 else "├─"
        who = callers.get(sid)
        rel = f"被 {', '.join(who)} 调用" if who else "游离"
        out.append(f"{ih} 内网 {rel} → {node_label(sid)}")
    summ = lint.get("summary") or {}
    out.append(f"体检：{summ.get('errors', 0)} 错误 · {summ.get('warnings', 0)} 警告 · {summ.get('infos', 0)} 建议")
    for f in lint.get("findings") or []:
        tag = {"error": "错误", "warn": "警告", "info": "建议"}.get(f.get("severity"), "?")
        out.append(f"  [{tag}] {f.get('rule')}  {f.get('message')}")
        if f.get("fix"):
            out.append(f"         修法：{f.get('fix')}")
    return out


def cmd_topology(args: argparse.Namespace) -> None:
    """打印某分支的服务关系树 + 拓扑体检（数据与运行画布同源：GET /api/branches/:id/service-graph）。"""
    branch_id = getattr(args, "id", None) or _resolve_branch_id_for_cwd()
    body = _call("GET", f"/api/branches/{urllib.parse.quote(branch_id, safe='')}/service-graph", timeout=20)
    if not isinstance(body, dict):
        die("service-graph 返回非 JSON 响应", code=3, extra={"response": body})
        return
    tree = "\n".join(_topology_tree_lines(body))
    if _HUMAN:
        print(tree)
        sys.exit(0)
    ok({"branchId": body.get("branchId"), "graph": body.get("graph"), "lint": body.get("lint"), "tree": tree})


def cmd_verify(args: argparse.Namespace) -> None:
    """校验 cds-compose 文件:三级严重度(ERROR / WARNING / INFO)分级输出 + 评分 + 自愈。

    退出码:
      0 — 无 ERROR 且(若指定)score >= --min-score(可能含 WARNING/INFO,部署多半能跑)
      1 — 至少一个 ERROR,或 score < --min-score(质量门禁未过)
      2 — 解析失败 / yaml 不合法 / 文件找不到
      4 — 缺 PyYAML 等环境问题

    支持直接传入文件路径（如 cdscli verify cds-comose.yml）。
    可选 flag:
      --min-score N   评分 < N 时 exit 1(垃圾 compose 门禁)
      --fix           输出自愈修补(diff + 建议),不落盘
      --write         配合 --fix,把修补写回文件(先备份 .bak)
    校验规则 SSOT:doc/spec.cds.compose-contract.md § 4。
    """
    target = os.path.abspath(args.path or ".")

    # 支持直接传文件路径（如 cds-comose.yml）
    if os.path.isfile(target):
        root = os.path.dirname(target)
        explicit_file = target
    else:
        root = target
        explicit_file = None
        if not os.path.isdir(root):
            die(f"目录不存在: {root}", code=2)

    found = _verify_load_compose(root, explicit_file=explicit_file)
    if not found:
        die(f"未在 {root} 找到 cds-compose.yml / docker-compose.yml(等);先跑 cdscli scan", code=2)
    compose_path, doc = found

    issues = _verify_run_all(doc, root)
    # 拓扑体检（前缀冲突 / 探活前缀 / 子域抢根路径 / 游离服务）：规则只在 CDS 后端写一份，
    # 这里把 compose 原文交给 POST /api/compose/lint，发现合并进同一份 issues 参与门禁。
    if not getattr(args, "no_server_lint", False):
        try:
            with open(compose_path, "r", encoding="utf-8") as f:
                compose_text = f.read()
        except OSError:
            compose_text = ""
        issues += _verify_server_lint(compose_text)
    summary = {
        "errors":   sum(1 for i in issues if i["severity"] == "ERROR"),
        "warnings": sum(1 for i in issues if i["severity"] == "WARNING"),
        "infos":    sum(1 for i in issues if i["severity"] == "INFO"),
    }
    score = _verify_score(issues)
    summary["score"] = score["score"]
    summary["grade"] = score["grade"]

    payload: dict[str, Any] = {
        "composeFile": os.path.relpath(compose_path, root),
        "issues": issues,
        "summary": summary,
    }

    # ── 自愈(--fix) — 先在内存中计算 patch,不落盘 ──
    heal: dict | None = None
    if getattr(args, "fix", False):
        heal = _verify_autofix(compose_path, doc, issues)
        payload["heal"] = {
            "autoFixed": heal["autoFixed"],
            "needsReview": heal["needsReview"],
            "manual": heal["manual"],
            "diff": heal["diff"],
            "written": False,
        }

    # ── 质量门禁:ERROR 或 score 不达标 ──
    # 若 --fix --write 请求且有可自愈项,先按修复后剩余 issue 评分,再决定是否写盘。
    # 这样保证:门禁失败时磁盘不被改动;门禁通过后再落盘并用修复后状态作为输出。
    gate_summary = summary
    gate_score = score
    remaining: list[dict] = issues  # 默认指向原始列表
    will_write = (heal is not None and getattr(args, "write", False)
                  and bool(heal["autoFixed"]))
    if will_write:
        fixed_counter: dict = {}
        for fx in heal["autoFixed"]:  # type: ignore[index]
            k = (fx.get("rule"), fx.get("service"))
            fixed_counter[k] = fixed_counter.get(k, 0) + 1
        remaining = []
        pending = dict(fixed_counter)
        for iss in issues:
            k = (iss.get("rule"), iss.get("service"))
            if pending.get(k, 0) > 0:
                pending[k] -= 1
            else:
                remaining.append(iss)
        gate_score = _verify_score(remaining)
        gate_summary = {
            "errors":   sum(1 for i in remaining if i["severity"] == "ERROR"),
            "warnings": sum(1 for i in remaining if i["severity"] == "WARNING"),
            "infos":    sum(1 for i in remaining if i["severity"] == "INFO"),
        }
        gate_summary["score"] = gate_score["score"]
        gate_summary["grade"] = gate_score["grade"]

    min_score = getattr(args, "min_score", None)
    gate_fail = gate_summary["errors"] > 0 or (min_score is not None and gate_score["score"] < min_score)
    if gate_fail:
        reasons = []
        if gate_summary["errors"] > 0:
            reasons.append(f"{gate_summary['errors']} 个 ERROR")
        if min_score is not None and gate_score["score"] < min_score:
            reasons.append(f"评分 {gate_score['score']}(等级 {gate_score['grade']})< 门槛 {min_score}")
        die("verify 未过门禁: " + ", ".join(reasons), code=1, extra=payload)

    # ── 门禁通过后才落盘 ──
    if will_write:
        backup = compose_path + ".bak"
        try:
            with open(compose_path, "r", encoding="utf-8") as f:
                with open(backup, "w", encoding="utf-8") as b:
                    b.write(f.read())
            with open(compose_path, "w", encoding="utf-8") as f:
                f.write(heal["patchedYaml"])  # type: ignore[index]
            payload["heal"]["written"] = True  # type: ignore[index]
            payload["heal"]["backup"] = os.path.relpath(backup, root)  # type: ignore[index]
        except OSError as e:
            die(f"写回 {compose_path} 失败: {e}", code=2, extra=payload)
        # 用修复后状态更新 payload 顶层字段,使解析方读到一致的输出
        payload["issues"] = remaining
        payload["summary"] = gate_summary

    note = (f"verify 通过 评分={gate_score['score']}({gate_score['grade']}) "
            f"WARNING={gate_summary['warnings']} INFO={gate_summary['infos']}")
    ok(payload, note=note)


def _walk(root: str, depth: int = 2) -> list[str]:
    """轻量遍历，避免 node_modules 污染。"""
    out: list[str] = []
    for cur, dirs, files in os.walk(root):
        rel = os.path.relpath(cur, root)
        if rel.count(os.sep) >= depth:
            dirs.clear()
            continue
        dirs[:] = [d for d in dirs if d not in ("node_modules", ".git", "dist", "bin", "obj")]
        out.extend(os.path.join(rel, f) for f in files)
    return out


def cmd_smoke(args: argparse.Namespace) -> None:
    """分层冒烟：L1 预览域根路径 / L2 version-check / L3 认证 API。

    预览地址只使用 `/api/branches` 的 previewUrl / previewUrls。
    冒烟选择 CDS 返回的主入口（第一条）执行，不根据 branch id、
    previewSlug 或 CDS_HOST 拼接。
    """
    branch_id = args.id
    if not os.environ.get("CDS_HOST", "").strip() or not _has_cds_auth():
        die("smoke 缺少可用的 CDS 连接，无法取得真实预览地址；"
            "拒绝根据 branch id 或 host 自行拼接。",
            code=1)
        return
    body = _call_safe("GET", "/api/branches", timeout=30)
    if _warn_quiet_call_error(body, "拉 /api/branches"):
        die("smoke 无法从 CDS API 取得真实预览地址，拒绝本地推算。",
            code=3, extra={"response": body})
        return
    if not isinstance(body, dict):
        die(f"/api/branches 返回非 JSON 响应"
            f"（type={type(body).__name__}），smoke 无法取得真实预览地址。",
            code=3, extra={"response": body})
        return

    matched = next((b for b in (body.get("branches") or [])
                    if isinstance(b, dict) and b.get("id") == branch_id), None)
    if not matched:
        die(f"/api/branches 没找到 branch id '{branch_id}'，"
            f"smoke 拒绝使用推算预览地址。",
            code=4)
        return
    preview_urls = _preview_urls_from_branch(matched)
    if not preview_urls:
        die(f"/api/branches 匹配到 '{branch_id}' 但缺少可用的 "
            f"previewUrl / previewUrls，smoke 拒绝本地推算。",
            code=4, extra={"branch": matched})
        return
    preview = preview_urls[0].rstrip("/")
    results: list[dict[str, Any]] = []

    def probe(name: str, url: str, headers: dict[str, str] | None = None,
              expect_status: int = 200,
              json_contract: str | None = None) -> dict[str, Any]:
        req = urllib.request.Request(url, method="GET",
                                     headers={"User-Agent": "curl/8.5.0", **(headers or {})})
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                raw_bytes = r.read(65537 if json_contract else 200)
                raw = raw_bytes.decode("utf-8", errors="replace")
                content_type = str(r.headers.get("Content-Type", "")).strip()
                result: dict[str, Any] = {
                    "layer": name,
                    "url": url,
                    "status": r.status,
                    "pass": r.status == expect_status,
                    "preview": raw[:120],
                }
                if not json_contract:
                    return result

                result["contentType"] = content_type
                media_type = content_type.split(";", 1)[0].strip().lower()
                if media_type != "application/json" and not media_type.endswith("+json"):
                    result["pass"] = False
                    result["error"] = "expected_application_json"
                    return result
                if len(raw_bytes) > 65536:
                    result["pass"] = False
                    result["error"] = "json_response_too_large"
                    return result
                try:
                    payload = json.loads(raw)
                except (json.JSONDecodeError, UnicodeDecodeError):
                    result["pass"] = False
                    result["error"] = "invalid_json"
                    return result

                schema_ok = isinstance(payload, dict)
                if json_contract == "version-check":
                    version = payload.get("version") if isinstance(payload, dict) else None
                    schema_ok = isinstance(version, int) and not isinstance(version, bool)
                elif json_contract == "health":
                    status = str(payload.get("status", "")).strip().lower() if isinstance(payload, dict) else ""
                    schema_ok = isinstance(payload, dict) and (
                        status in {"healthy", "ok", "ready", "success"}
                        or payload.get("ok") is True
                        or payload.get("healthy") is True
                        or payload.get("success") is True
                    )
                if not schema_ok:
                    result["pass"] = False
                    result["error"] = "invalid_json_schema"
                return result
        except urllib.error.HTTPError as e:
            return {"layer": name, "url": url, "status": e.code,
                    "pass": e.code == expect_status, "error": e.reason}
        except Exception as e:
            return {"layer": name, "url": url, "status": 0, "pass": False,
                    "error": str(e)[:80]}

    # L1 根路径无认证
    l1_result = probe("L1-root", f"{preview}/")
    results.append(l1_result)
    # L2 无认证 API (常见路径)
    l2_results: list[dict[str, Any]] = []
    for path, contract in (
        ("/api/shortcuts/version-check", "version-check"),
        ("/healthz", "health"),
        ("/api/health", "health"),
    ):
        r = probe(f"L2{path}", f"{preview}{path}", json_contract=contract)
        l2_results.append(r)
        results.append(r)
        if r["pass"]:
            break
    # L3 认证 API
    #
    # 这一层打的是**被测应用**，不是 CDS。两者的密钥是两把不同的钥匙：
    # AI_ACCESS_KEY 是 cdscli 自己连 CDS 用的（见 _auth_headers），被测应用有它自己的
    # AI_ACCESS_KEY 配在项目环境变量里。早先这里直接复用了前者，于是除非两边碰巧同值，
    # L3 必然 401——报出来像「应用坏了」，实际是拿错了钥匙（一值两用，见
    # .claude/rules/cross-project-isolation.md §3）。所以优先读专用变量。
    app_key = (os.environ.get("MAP_AI_ACCESS_KEY", "")
               or os.environ.get("SMOKE_AI_ACCESS_KEY", "")).strip()
    # 兼容旧用法：两把钥匙同值的自托管场景仍然能过。但这条回退正是当初误报的来源，
    # 所以要记住 key 是不是回退来的，失败时把这个可能性直接写进错误里。
    key = app_key or os.environ.get("AI_ACCESS_KEY", "").strip()
    key_from_fallback = not app_key and bool(key)
    # 应用侧的 AiAccessKeyAuthenticationHandler 把 X-AI-Impersonate 列为必填，且要求
    # 该用户在 users 集合里真实存在（env 引导账号 root 不算）。缺它就是一个永远不可能
    # 通过的判据——那种失败只会掩盖真实状态，所以判为跳过，并说清缺什么。
    user = os.environ.get("MAP_AI_USER", "").strip()
    l3_result: dict[str, Any] | None = None
    l3_skip_reason = ""
    if not key:
        l3_skip_reason = "未提供被测应用的 AI key（设 MAP_AI_ACCESS_KEY）"
    elif not user:
        l3_skip_reason = "未提供冒充用户（设 MAP_AI_USER 为该部署 users 集合里真实存在的用户名）"
    if l3_skip_reason:
        results.append({"layer": "L3-authed", "skipped": True, "reason": l3_skip_reason})
    else:
        l3_result = probe("L3-authed", f"{preview}/api/users?pageSize=1",
                          headers={"X-AI-Access-Key": key, "X-AI-Impersonate": user},
                          expect_status=200)
        if not l3_result["pass"] and l3_result.get("status") == 401 and key_from_fallback:
            # 401 有两种可能：应用真的坏了，或者这把 key 压根不是被测应用的。
            # 后者不该报成前者——那正是这条探针历史上误报的形态。
            l3_result["hint"] = ("这把 key 来自 AI_ACCESS_KEY（cdscli 连 CDS 用的那把），"
                                 "不一定是被测应用配的那把。请用 MAP_AI_ACCESS_KEY 显式提供应用侧的 key 再判。")
        results.append(l3_result)

    # L3 无论跑没跑都要出现在 layers 里。上一版把它整层拿掉，于是「没测认证路由」被
    # 报成「冒烟全绿 (2/2)」——一个认证彻底坏掉的部署也能过闸。把假红改成假绿不是修复，
    # 后者更糟（predicate-and-wiring-discipline 形状 4b：不会红的证据比没有证据更糟）。
    layers = [
        {"layer": "L1", "pass": bool(l1_result["pass"])},
        {"layer": "L2", "pass": any(r["pass"] for r in l2_results)},
        {"layer": "L3", "pass": bool(l3_result["pass"]) if l3_result is not None else False,
         "skipped": l3_result is None,
         **({"reason": l3_skip_reason} if l3_result is None else {})},
    ]
    verified = [x for x in layers if not x.get("skipped")]
    skipped = [x for x in layers if x.get("skipped")]
    passed = sum(1 for layer in verified if layer["pass"])
    coverage_complete = not skipped
    summary = {"branchId": branch_id, "preview": preview,
               "passed": f"{passed}/{len(verified)}",
               "coverageComplete": coverage_complete,
               "layers": layers, "probes": results}

    if passed < len(verified):
        die(f"冒烟失败 ({passed}/{len(verified)} 通过)", code=2, extra={"data": summary})

    if coverage_complete:
        ok(summary, note=f"冒烟全绿 ({passed}/{len(layers)})")
        return

    # 跑过的都过了，但覆盖不全。
    #
    # 这里曾经调 ok() —— 退出码 0。上层 cmd_deploy 只认非零，于是照样打印
    # 「deploy 流水线全绿」，我在 summary 里写的 coverageComplete=false 根本没人看。
    # 「注释里说清楚了」不等于「调用方拿得到」：判据得让机器读得到才算数。
    # 所以改成独立退出码 3：区别于 2（真的测挂了），调用方据此既不能当成功、
    # 也不该当成部署失败。
    #
    # 但**只靠退出码 3 认不出这件事**：cmd_smoke 里读 /api/branches 失败、响应不是
    # JSON 之类的服务端错误也走 die(code=3)。上层若按退出码分流，那些真失败会被当成
    # 「只是覆盖不全」，而全新进程里的 gaps 又是空的——两个分支都不进，deploy 一路
    # 落到「流水线全绿」退 0。同一个假绿的第五次回潮，就长在治它的那个补丁里。
    #
    # 所以身份写进 payload：调用方认这面**自描述的旗**，不认那个全 CLI 共用的退出码。
    gaps = "；".join(f"{x['layer']} 未测（{x.get('reason', '原因未记录')}）" for x in skipped)
    die(f"冒烟覆盖不全：{gaps}（已跑的 {passed}/{len(verified)} 层都通过）",
        code=3,
        extra={"data": summary, "smokeCoverageIncomplete": True, "smokeGaps": gaps})


def cmd_help_me_check(args: argparse.Namespace) -> None:
    """diagnose + 根因模式匹配 + 修复建议。"""
    # 先跑 diagnose
    import io as _io
    import contextlib as _ctx
    buf = _io.StringIO()
    ns = argparse.Namespace(id=args.id, tail=120, max_profiles=4)
    with _ctx.redirect_stdout(buf):
        try:
            cmd_diagnose(ns)
        except SystemExit:
            pass
    try:
        payload = json.loads(buf.getvalue())
    except (json.JSONDecodeError, ValueError):
        die("diagnose 输出无法解析", code=3)
    data = payload.get("data", {})

    # 根因模式匹配
    patterns = [
        (r"error CS\d+", "C# 编译错误", "错误行号就在上面这段日志里，直接按它改；要复现的话，本地有 SDK 就 `dotnet build --no-restore`（最快），没有就翻这条部署自己的构建日志（branch logs 子命令，要给分支 id 与 --profile）或本仓库负责编译的那条流水线"),
        (r"connection refused", "下游服务拒接", "检查 infra 服务（MongoDB/Redis）是否 running: cdscli branch status <id>"),
        (r"ENOENT.*node_modules", "前端依赖缺失", "容器里跑 pnpm install 或重新触发 deploy"),
        (r"port \d+ already in use", "端口冲突", "POST /api/cleanup-orphans 清理孤儿容器"),
        (r"EACCES|permission denied", "权限问题", "检查挂载卷的 owner 和容器 user"),
        (r"OutOfMemory|OOMKilled", "OOM", "提升容器内存或优化启动内存占用"),
        (r"timeout.*exceeded|ETIMEDOUT", "超时", "检查外部依赖（LLM / 第三方 API）是否可达"),
        (r"Invalid.*token|401 Unauthorized|未授权", "认证失败", "检查 AI_ACCESS_KEY / 用户映射，参考 reference/auth.md 决策树"),
    ]
    import re as _re
    findings: list[dict[str, str]] = []
    all_logs = "\n".join((data.get("logs") or {}).values())
    for pat, cause, fix in patterns:
        if _re.search(pat, all_logs, _re.IGNORECASE):
            findings.append({"pattern": pat, "cause": cause, "suggestion": fix})
    data["findings"] = findings
    data["rootCause"] = findings[0] if findings else {"cause": "未命中已知模式",
                                                       "suggestion": "人工查看 logs/<profile> 字段"}
    ok(data, note=f"诊断+分析完成 (匹配 {len(findings)} 个已知模式)")


def cmd_sync_from_cds(args: argparse.Namespace) -> None:
    """维护者专用：诊断 cds/src/routes/*.ts 和 CLI+reference 之间的端点漂移。

    路径解析优先级（覆盖 CDS 未来独立仓库的场景）：
      1. --routes-dir <path>            命令行显式
      2. $CDS_ROUTES_DIR                  环境变量
      3. git rev-parse + cds/src/routes   假设 CDS 还在 monorepo 里
      4. 相对 cli 文件的历史推断           兜底
      任一存在且是目录即采用，否则给出清晰指引，拒绝扫描。

    不会跨到其它项目（prd-api / prd-admin 等）——只看给定目录下 .ts 文件。
    """
    import re
    import subprocess as _sp

    # 1. 路径解析
    routes_dir = (getattr(args, "routes_dir", None) or "").strip() \
        or os.environ.get("CDS_ROUTES_DIR", "").strip()

    if not routes_dir:
        # 2. 尝试 git rev-parse --show-toplevel + cds/src/routes
        try:
            git_root = _sp.check_output(
                ["git", "rev-parse", "--show-toplevel"],
                stderr=_sp.DEVNULL, text=True, timeout=5,
            ).strip()
            candidate = os.path.join(git_root, "cds", "src", "routes")
            if os.path.isdir(candidate):
                routes_dir = candidate
        except (_sp.SubprocessError, FileNotFoundError, OSError):
            pass

    if not routes_dir:
        # 3. 兜底：从 cli 文件反推（假设还在 .claude/skills/cds/cli/ 结构下）
        cli_path = os.path.abspath(__file__)
        skill_root = os.path.dirname(os.path.dirname(cli_path))
        claude_root = os.path.dirname(os.path.dirname(skill_root))
        repo_root = os.path.dirname(claude_root)
        candidate = os.path.join(repo_root, "cds", "src", "routes")
        if os.path.isdir(candidate):
            routes_dir = candidate

    if not routes_dir or not os.path.isdir(routes_dir):
        die(
            "未找到 CDS routes 目录。sync-from-cds 仅维护者使用。\n"
            "解决办法（任选一种）：\n"
            "  1. 在 prd_agent（或 CDS 独立仓库）根目录跑此命令\n"
            "  2. cdscli sync-from-cds --routes-dir /path/to/cds/src/routes\n"
            "  3. export CDS_ROUTES_DIR=/path/to/cds/src/routes",
            code=1)

    # stderr 打印实际扫描路径，避免"它到底扫了哪"的疑问
    if not getattr(args, "quiet", False):
        print(f"[sync-from-cds] 扫描路径: {routes_dir}", file=sys.stderr)

    cli_path = os.path.abspath(__file__)
    skill_root = os.path.dirname(os.path.dirname(cli_path))
    api_doc = os.path.join(skill_root, "reference", "api.md")

    def norm(p: str) -> str:
        return re.sub(r":\w+", ":X", p.split("?")[0])

    ep_re = re.compile(r"""router\s*\.\s*(get|post|put|delete|patch)\s*\(\s*['"]([^'"]+)['"]""")
    cds_endpoints: set[tuple[str, str]] = set()
    scanned_files: list[str] = []
    for fn in sorted(os.listdir(routes_dir)):
        if not fn.endswith(".ts"):
            continue
        scanned_files.append(fn)
        with open(os.path.join(routes_dir, fn), encoding="utf-8") as f:
            src = f.read()
        for m in ep_re.finditer(src):
            method = m.group(1).upper()
            path = m.group(2)
            if not path.startswith("/"):
                continue
            full = path if path.startswith("/api") else "/api" + path
            cds_endpoints.add((method, full))

    with open(cli_path, encoding="utf-8") as f:
        cli_src = f.read()
    call_re = re.compile(
        r"""_(?:call|request)\(\s*["'](GET|POST|PUT|DELETE|PATCH)["']\s*,\s*f?["']"""
        r"""(/api/[^"'\s{}?]+)""", re.IGNORECASE,
    )
    cli_endpoints: set[tuple[str, str]] = set()
    for m in call_re.finditer(cli_src):
        cli_endpoints.add((m.group(1).upper(), m.group(2)))
    fstr_re = re.compile(
        r"""_(?:call|request)\(\s*["'](GET|POST|PUT|DELETE|PATCH)["']\s*,\s*f["'](/api/[^"']+?)["']""",
        re.IGNORECASE,
    )
    for m in fstr_re.finditer(cli_src):
        method = m.group(1).upper()
        path = re.sub(r"\{[^}]+\}", ":X", m.group(2))
        cli_endpoints.add((method, path))

    doc_endpoints: set[tuple[str, str]] = set()
    if os.path.exists(api_doc):
        with open(api_doc, encoding="utf-8") as f:
            for line in f:
                m = re.search(
                    r"\|\s*(GET|POST|PUT|DELETE|PATCH)\s*\|\s*`?(/api/[^\s|`]+)",
                    line,
                )
                if m:
                    doc_endpoints.add((m.group(1).upper(), m.group(2)))

    cds_n = {(m, norm(p)) for m, p in cds_endpoints}
    cli_n = {(m, norm(p)) for m, p in cli_endpoints}
    doc_n = {(m, norm(p)) for m, p in doc_endpoints}

    new_in_cds = sorted(cds_n - cli_n - doc_n)
    missing_in_cli = sorted(cds_n - cli_n)
    missing_in_docs = sorted(cds_n - doc_n)
    removed_from_cds = sorted((cli_n | doc_n) - cds_n)

    def fmt(pairs: list[tuple[str, str]]) -> list[str]:
        return [f"{m} {p}" for m, p in pairs]

    suggestions: list[str] = []
    if missing_in_cli:
        suggestions.append(
            f"在 cli/cdscli.py 增加 {len(missing_in_cli)} 个命令封装：每个端点加 "
            f"cmd_xxx(args) + _build_parser() 挂 subparser")
    if missing_in_docs:
        suggestions.append(
            f"在 reference/api.md 相应分组表格补 {len(missing_in_docs)} 行")
    if removed_from_cds:
        suggestions.append(
            f"[WARN] CLI/docs 里 {len(removed_from_cds)} 个端点在 CDS 已删除，"
            f"删 CLI 命令 or 标 DEPRECATED")
    if missing_in_cli or missing_in_docs or removed_from_cds:
        suggestions.append("更新 CLI 与技能版本及分发清单，在提交和 PR 说明影响。长期接口或权限取舍先查 CDS 工程规划。")
    if not suggestions:
        suggestions.append("[OK] CDS / CLI / docs 三边同步，无需更新")

    ok({
        "routesDir": routes_dir,
        "scannedFiles": scanned_files,
        "scanned": {
            "cdsEndpoints": len(cds_endpoints),
            "cliEndpoints": len(cli_endpoints),
            "docEndpoints": len(doc_endpoints),
        },
        "newInCds": fmt(new_in_cds),
        "missingInCli": fmt(missing_in_cli),
        "missingInDocs": fmt(missing_in_docs),
        "removedFromCds": fmt(removed_from_cds),
        "suggestions": suggestions,
        "driftCount": len(missing_in_cli) + len(missing_in_docs) + len(removed_from_cds),
    }, note=f"drift={len(missing_in_cli) + len(missing_in_docs) + len(removed_from_cds)} "
           f"(scanned {len(scanned_files)} files → CDS={len(cds_endpoints)} "
           f"CLI={len(cli_endpoints)} docs={len(doc_endpoints)})")


def cmd_version(args: argparse.Namespace) -> None:
    """显示本地 VERSION + buildTime + manifest，并对比服务端最新 VERSION。

    输出（JSON）字段：
      version       本地 VERSION 字符串
      buildTime     cdscli.py 文件 mtime 的 ISO 时间戳（无网调用，恒可用）
      gitSha        从 cds-skill-manifest.json 读 commit SHA；不可用 → "unknown"
      manifest      同目录 cds-skill-manifest.json 完整内容（缺则 null）
      remote        服务端 /api/cli-version 返回（可达时）；离线 → null
      status        local vs remote: latest / stale / ahead / unknown
    """
    import datetime
    local = VERSION
    cli_path = os.path.abspath(__file__)

    # buildTime 取 file mtime（最便宜的"构建时间"近似）
    build_time: str
    try:
        mtime = os.path.getmtime(cli_path)
        build_time = datetime.datetime.fromtimestamp(
            mtime, tz=datetime.timezone.utc
        ).isoformat()
    except OSError:
        build_time = "unknown"

    # manifest 同目录 cds-skill-manifest.json，可缺
    manifest: dict[str, Any] | None = None
    git_sha: str = "unknown"
    manifest_path = os.path.join(os.path.dirname(cli_path),
                                 "cds-skill-manifest.json")
    if os.path.exists(manifest_path):
        try:
            with open(manifest_path, "r", encoding="utf-8") as f:
                manifest = json.load(f)
            if isinstance(manifest, dict):
                git_sha = (manifest.get("gitSha")
                           or manifest.get("git_sha")
                           or manifest.get("commit")
                           or "unknown")
        except (OSError, ValueError, json.JSONDecodeError):
            manifest = None  # 损坏的 manifest 视作不存在，不抛错

    # 远端版本（可选，离线时静默 fallback —— version 必须能离线运行）
    remote: str | None = None
    host = os.environ.get("CDS_HOST", "").strip()
    if host:
        # 直接做 HTTP 而非走 _request()：_request 在 URLError 时会 die() 退出，
        # version 命令需要在 CDS 不可达时仍能输出本地信息
        try:
            base = _cds_base()
            req = urllib.request.Request(
                base + "/api/cli-version",
                headers={"Accept": "application/json", **_auth_headers()},
            )
            with urllib.request.urlopen(req, timeout=5) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                body = json.loads(raw) if raw else {}
                if isinstance(body, dict):
                    remote = body.get("version")
        except (urllib.error.URLError, urllib.error.HTTPError,
                TimeoutError, socket.timeout, OSError, ValueError,
                json.JSONDecodeError, SystemExit):
            remote = None

    status_label = "unknown"
    if remote:
        cmp = _version_compare(local, remote)
        if cmp < 0:
            status_label = "stale"
        elif cmp == 0:
            status_label = "latest"
        else:
            status_label = "ahead"

    payload = {
        "version": local,
        "buildTime": build_time,
        "gitSha": git_sha,
        "manifest": manifest,
        "remote": remote,
        "status": status_label,
    }
    note = f"local={local} build={build_time[:19]}Z remote={remote or '?'} ({status_label})"
    if status_label == "stale":
        note += "  → 按接入说明检查技能升级状态"
    ok(payload, note=note)


def _version_compare(a: str, b: str) -> int:
    """语义版本比较。a<b 返 -1, 等 0, a>b 返 1。"""
    def parse(v: str) -> tuple[int, ...]:
        return tuple(int(x) for x in (v or "0").split(".") if x.isdigit())
    pa, pb = parse(a), parse(b)
    # 补齐长度
    m = max(len(pa), len(pb))
    pa = pa + (0,) * (m - len(pa))
    pb = pb + (0,) * (m - len(pb))
    return (pa > pb) - (pa < pb)


def cmd_update(args: argparse.Namespace) -> None:
    """自升级：从 /api/export-skill 拉最新 tar.gz，更新完整 CDS 技能包。

    步骤：
      1. 定位当前技能根（cli/cdscli.py 的父父目录）
      2. 下载 tar.gz 到临时目录
      3. 随包发布的 CDS 技能目录统一备份到当前项目 .cds/skill-backups
      4. 校验包内七个技能齐全后同步到当前 Agent Skills 根
      5. 用户自定义的非 tracked 文件（如用户本地脚本）保留不动

    不动：项目凭据 / shell profile / 系统环境变量
    """
    import tempfile
    import tarfile
    import io as _io

    cli_path = os.path.abspath(__file__)
    cli_dir = os.path.dirname(cli_path)            # .../cds/cli
    skill_root = os.path.dirname(cli_dir)          # .../cds
    if os.path.basename(skill_root) != "cds":
        die(f"cdscli.py 不在期望的 <skills>/cds/cli/ 位置（实际: {cli_path}）。"
            f"请用 Dashboard 的 (zip) 按钮重新下载完整包。", code=1)
    skills_root = os.path.dirname(skill_root)
    bundle_skills = list(CDS_SKILLS)

    # 1. 下载
    url = _cds_base() + "/api/export-skill"
    req = urllib.request.Request(url, headers=_auth_headers())
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            tar_bytes = resp.read()
    except urllib.error.HTTPError as e:
        die(f"下载失败 HTTP {e.code}: {e.read().decode('utf-8','replace')[:200]}", code=2)
    except (urllib.error.URLError, TimeoutError) as e:
        die(f"下载失败（网络）: {e}", code=1)
    if len(tar_bytes) < 100:
        die(f"下载内容过短（{len(tar_bytes)} bytes），疑似失败", code=3)

    # 2. 备份当前完整技能包
    ts = time.strftime("%Y%m%d-%H%M%S")
    workspace_root = _workspace_root()
    backup_base = os.path.join(workspace_root, ".cds", "skill-backups")
    os.makedirs(backup_base, exist_ok=True)
    _exclude_local_path(workspace_root, "/.cds/skill-backups/")
    bak_root = os.path.join(backup_base, f"cds-bundle-{ts}")
    try:
        os.makedirs(bak_root, exist_ok=False)
        for skill_name in bundle_skills:
            current_dir = os.path.join(skills_root, skill_name)
            if os.path.isdir(current_dir):
                shutil.copytree(current_dir, os.path.join(bak_root, skill_name))
    except Exception as e:
        die(f"备份失败: {e}", code=3)

    # 3. 解压到临时目录
    tmp_dir = tempfile.mkdtemp(prefix="cdscli-update-")
    try:
        with tarfile.open(fileobj=_io.BytesIO(tar_bytes), mode="r:gz") as tar:
            # 安全解压：拒绝 .. / 绝对路径
            safe_members: list[tarfile.TarInfo] = []
            for m in tar.getmembers():
                if m.name.startswith("/") or ".." in m.name.split("/"):
                    continue
                safe_members.append(m)
            tar.extractall(tmp_dir, members=safe_members)

        # 4. 找到解压内的通用 skills 根并校验技能目录齐全。
        src_skills_dir = None
        for root, dirs, _files in os.walk(tmp_dir):
            if os.path.basename(root) != "skills":
                continue
            if all(os.path.isfile(os.path.join(root, name, "SKILL.md")) for name in bundle_skills):
                src_skills_dir = root
                break
        if not src_skills_dir:
            die("tar.gz 内找不到完整的技能包（七个技能）。升级失败（已保留备份）。",
                code=3, extra={"backupAt": bak_root})

        # 5. 用内容同步：七个技能统一更新，保留用户自定义的额外文件。
        replaced_files: list[str] = []
        for skill_name in bundle_skills:
            src_skill_dir = os.path.join(src_skills_dir, skill_name)
            dst_skill_dir = os.path.join(skills_root, skill_name)
            os.makedirs(dst_skill_dir, exist_ok=True)
            shutil.copytree(src_skill_dir, dst_skill_dir, dirs_exist_ok=True)
            for root, _dirs, files in os.walk(src_skill_dir):
                for filename in files:
                    rel = os.path.relpath(os.path.join(root, filename), src_skill_dir)
                    replaced_files.append(f"{skill_name}/{rel}")
    except Exception as e:
        # 出错了，回滚
        try:
            for skill_name in bundle_skills:
                target_dir = os.path.join(skills_root, skill_name)
                backup_dir = os.path.join(bak_root, skill_name)
                shutil.rmtree(target_dir, ignore_errors=True)
                if os.path.isdir(backup_dir):
                    shutil.copytree(backup_dir, target_dir)
        except Exception as rollback_err:
            die(f"升级失败且回滚也失败！请从 {bak_root} 恢复七个技能目录 "
                f"（原错: {e}; 回滚错: {rollback_err}）", code=3)
        die(f"升级失败，已自动回滚: {e}", code=3)
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

    ok({
        "skillsRoot": skills_root,
        "skillsUpdated": bundle_skills,
        "backupAt": bak_root,
        "filesReplaced": len(replaced_files),
        "sample": replaced_files[:8],
    }, note=f"升级完成。备份在 {bak_root}，该目录不会被 Agent 当作技能扫描。")


def cmd_deploy(args: argparse.Namespace) -> None:
    """完整流水线：git push + CDS pull + deploy + ready wait + smoke。"""
    import subprocess
    # 1. 当前分支
    try:
        branch = subprocess.check_output(["git", "branch", "--show-current"],
                                         text=True).strip()
    except subprocess.CalledProcessError:
        die("git 仓库未检出", code=1)
    if branch in ("main", "master"):
        die(f"禁止在 {branch} 上部署", code=1)
    branch_id = _resolve_deploy_branch_id(branch)

    # 2. git push
    print(f"[1/4] git push origin {branch}", file=sys.stderr)
    rv = subprocess.run(["git", "push", "-u", "origin", branch],
                        capture_output=True, text=True)
    if rv.returncode != 0:
        die(f"git push 失败: {rv.stderr[:200]}", code=1)

    # 3. CDS pull
    print(f"[2/4] CDS pull branch={branch_id} (git={branch})", file=sys.stderr)
    _call("POST", f"/api/branches/{urllib.parse.quote(branch_id)}/pull", timeout=60)

    # 4. Deploy (use the same trigger-safe behavior as `branch deploy`)
    print(f"[3/4] CDS deploy (timeout={args.timeout}s)", file=sys.stderr)
    trigger = _request_stream_safe("POST", f"/api/branches/{urllib.parse.quote(branch_id)}/deploy", timeout=5)
    trigger_status = trigger.get("status")
    trigger_http_error = isinstance(trigger_status, int) and trigger_status >= 400
    if trigger_http_error or (not trigger["triggered"] and not str(trigger.get("error") or "").startswith("timeout_")):
        trigger_error = _describe_trigger_failure(trigger)
        die(f"deploy 触发失败: {trigger_error}",
            code=2 if trigger_status and trigger_status < 500 else 3,
            extra={
                "data": {
                    "stage": "deploy_trigger_failed",
                    "branchId": branch_id,
                    "triggerStatus": trigger_status,
                    "triggerBody": trigger.get("body"),
                    "triggerError": trigger.get("error"),
                    "errorType": trigger.get("errorType"),
                    "partial": trigger.get("partial", False),
                },
            })
        return
    if not trigger["triggered"]:
        print(f"[3/4] CDS deploy trigger not confirmed ({trigger.get('error')}); polling branch status", file=sys.stderr)
    time.sleep(3)
    deadline = time.time() + args.timeout
    final_status = None
    while time.time() < deadline:
        body = _call("GET", "/api/branches", timeout=30, quiet=True)
        if isinstance(body, dict) and body.get("__error__"):
            time.sleep(5)
            continue
        for b in body.get("branches", []):
            if b.get("id") == branch_id:
                st = b.get("status")
                if st in ("running", "error"):
                    final_status = st
                    break
        if final_status:
            break
        time.sleep(5)
    if final_status == "error":
        die(f"deploy 失败 branchId={branch_id}", code=2,
            extra={"hint": f"cdscli help-me-check {branch_id}"})
    if final_status != "running":
        die(
            f"deploy 轮询超时 branchId={branch_id}",
            code=2,
            extra={
                "data": {
                    "stage": "deploy_poll_timeout",
                    "branchId": branch_id,
                    "timeout": args.timeout,
                    "lastStatus": final_status,
                },
                "hint": f"cdscli help-me-check {branch_id}",
            },
        )

    # 5. Smoke (skip on --no-smoke)
    smoke_gaps = ""
    smoke_die = ""
    if not args.no_smoke:
        print(f"[4/4] Smoke test", file=sys.stderr)
        ns = argparse.Namespace(id=branch_id)
        smoke_payload: dict[str, Any] | None = None
        # 内部调用：smoke 自己不许打印结果，否则 deploy 会吐出两份互相矛盾的 JSON。
        with _nested_call():
            try:
                cmd_smoke(ns)
            except SystemExit as e:
                smoke_payload = _NESTED_PAYLOAD or {}
                # 按 payload 里那面**自描述的旗**分流，不按退出码。
                #
                # 上一版按退出码判：可 3 是整个 CLI 通用的「服务端/解析错误」码——
                # cmd_smoke 读不到 /api/branches 也退 3。那种情况下全新进程里的
                # 模块全局缺口是空串：gaps 分支拿到空、failure 分支又被挡住，
                # 两头落空，deploy 直接走到「流水线全绿」退 0——一个探针都没跑过。
                # 治假绿的补丁自己变成了第五次假绿。
                #
                # 现在只认 smokeCoverageIncomplete；其余任何非零一律当失败（default-deny）。
                if e.code != 0:
                    if smoke_payload.get("smokeCoverageIncomplete"):
                        smoke_gaps = str(smoke_payload.get("smokeGaps") or "（缺口未记录）")
                    else:
                        smoke_error = str(
                            smoke_payload.get("error") or f"smoke 以退出码 {e.code} 结束")
                        smoke_die = f"smoke 失败：{smoke_error}"
        if smoke_die:
            die(smoke_die, code=2, extra={"hint": f"cdscli smoke {branch_id}"})
    if smoke_gaps:
        # 退出码必须非零。上一轮我只改了 note 的措辞就以为把假绿治好了，可机器调用方
        # 看的是退出状态——ok() 退 0，于是「部署完成但关键一层没验」照样被当成通过。
        # 这是同一个假绿第四次回潮，前三次分别死在：改注释、改 note、改上层判断，
        # 每次都绕开了真正被读的那个值。所以这次动的是退出码本身。
        ok({"branch": branch, "branchId": branch_id, "status": final_status,
            "smokeCoverageComplete": False, "smokeGaps": smoke_gaps},
           note=f"deploy 已完成，但冒烟覆盖不全：{smoke_gaps}", code=3)
        return
    ok({"branch": branch, "branchId": branch_id, "status": final_status},
       note="deploy 流水线全绿")


# ── scheduled jobs prompt helpers ───────────────────────────────────

def _prompt_text(parts: Any) -> str:
    if isinstance(parts, list):
        return " ".join(str(p) for p in parts).strip()
    return str(parts or "").strip()


def _schedule_project_id(args: argparse.Namespace, *, required: bool = True) -> str:
    pid = (getattr(args, "project", None) or os.environ.get("CDS_PROJECT_ID", "")).strip()
    if required and not pid:
        die("缺少项目 ID: 请传 --project <projectId> 或设置 CDS_PROJECT_ID")
    return pid


def _parse_schedule_prompt(prompt: str) -> dict[str, Any]:
    text = re.sub(r"\s+", " ", prompt.strip())
    if not text:
        die("口令不能为空")

    timezone = "Asia/Shanghai"
    tz_match = re.search(r"(?:timezone|tz|时区)\s*[:=：]\s*([A-Za-z0-9_./+-]+)", text, re.I)
    if tz_match:
        timezone = tz_match.group(1)

    interval = re.search(r"(?:每隔|间隔|每)\s*(\d{1,5})\s*(分钟|分|小时|时|hour|hours|minute|minutes)", text, re.I)
    if interval:
        value = int(interval.group(1))
        unit = interval.group(2).lower()
        minutes = value * 60 if unit in ("小时", "时", "hour", "hours") else value
        return {"type": "interval", "intervalMinutes": max(1, minutes), "timezone": timezone}

    daily = re.search(
        r"(?:每天|每日|天天|daily).{0,20}?([01]?\d|2[0-3])\s*(?::|点|时|:)\s*([0-5]\d)?",
        text,
        re.I,
    )
    if not daily and re.search(r"每天|每日|天天|daily", text, re.I):
        daily = re.search(r"\b([01]?\d|2[0-3]):([0-5]\d)\b", text)
    if daily:
        hour = int(daily.group(1))
        minute = int(daily.group(2) or "0")
        return {"type": "daily", "timeOfDay": f"{hour:02d}:{minute:02d}", "timezone": timezone}

    if re.search(r"手动|只手动|不定时|(?:^|\s)manual(?:\s|$)", text, re.I):
        return {"type": "manual", "timezone": timezone}

    die("未识别调度口令: 请包含 '每天 02:00'、'每隔 10 分钟' 或 '手动'")


def _parse_actions_prompt(prompt: str) -> list[dict[str, Any]]:
    clauses = [c.strip() for c in re.split(r"\s*(?:然后|接着|再执行|并且)\s*", prompt) if c.strip()]
    actions: list[dict[str, Any]] = []
    for clause in clauses or [prompt]:
        target = _parse_action_clause(clause)
        if target:
            actions.append({
                **target,
                "id": f"action_{len(actions) + 1}",
                "name": _default_schedule_action_name(target),
            })
    if not actions:
        die("未识别执行动作: 请包含 curl、HTTP URL、'/api/...' 或 '执行命令 ...'")
    return actions


def _parse_action_clause(text: str) -> dict[str, Any] | None:
    if re.search(r"(^|\s)curl(\s|$)", text):
        return _parse_curl_action(text)

    http = _extract_http_action(text)
    if http:
        return http

    command = _extract_command_action(text)
    if command:
        return {"type": "command", "command": command}
    return None


def _parse_curl_action(text: str) -> dict[str, Any]:
    try:
        tokens = shlex.split(text)
    except ValueError as exc:
        die(f"curl 解析失败: {exc}")
    if "curl" in tokens:
        tokens = tokens[tokens.index("curl") + 1:]

    method = ""
    headers: dict[str, str] = {}
    body_parts: list[str] = []
    url = ""
    i = 0
    while i < len(tokens):
        token = tokens[i]
        low = token.lower()
        if low in ("-x", "--request") and i + 1 < len(tokens):
            method = tokens[i + 1].upper()
            i += 2
            continue
        if low.startswith("-x") and len(token) > 2:
            method = token[2:].upper()
            i += 1
            continue
        if low in ("-h", "--header") and i + 1 < len(tokens):
            _append_header(headers, tokens[i + 1])
            i += 2
            continue
        if low.startswith("-h") and len(token) > 2:
            _append_header(headers, token[2:])
            i += 1
            continue
        if low in ("-d", "--data", "--data-raw", "--data-binary", "--data-stdin") and i + 1 < len(tokens):
            body_parts.append(tokens[i + 1])
            if not method:
                method = "POST"
            i += 2
            continue
        if low.startswith("--data="):
            body_parts.append(token.split("=", 1)[1])
            if not method:
                method = "POST"
            i += 1
            continue
        if not token.startswith("-") and (token.startswith("http://") or token.startswith("https://") or token.startswith("/")):
            url = token
        i += 1

    if not url:
        die("curl 口令里没有识别到 URL")
    body = "&".join(body_parts) if body_parts else None
    return {
        "type": "http",
        "method": method or ("POST" if body else "GET"),
        "url": _clean_prompt_url(url),
        **({"headers": headers} if headers else {}),
        **({"body": body} if body else {}),
    }


def _append_header(headers: dict[str, str], raw: str) -> None:
    if ":" not in raw:
        return
    key, value = raw.split(":", 1)
    key = key.strip()
    value = value.strip()
    if key:
        headers[key] = value


def _extract_command_action(text: str) -> str | None:
    m = re.search(r"(?:^|\s)(?:执行命令|执行脚本|command|cmd)\s*[:：]?\s*(.+)$", text, re.I)
    if not m:
        m = re.search(r"^\s*(?:命令|脚本)\s*[:：]?\s*(.+)$", text, re.I)
    if not m:
        return None
    command = m.group(1).strip()
    if re.search(r"^curl(\s|$)", command):
        return None
    return command or None


def _extract_http_action(text: str) -> dict[str, Any] | None:
    method_match = re.search(r"\b(GET|POST|PUT|PATCH|DELETE)\b", text, re.I)
    url_match = re.search(r"(https?://[^\s，,]+|/[A-Za-z0-9_./?=&:%+-]+)", text)
    if not url_match:
        return None
    body_match = re.search(r"(?:body|请求体|数据)\s*[:=：]\s*(.+)$", text, re.I)
    method = method_match.group(1).upper() if method_match else ("POST" if body_match else "GET")
    body = body_match.group(1).strip() if body_match else None
    return {
        "type": "http",
        "method": method,
        "url": _clean_prompt_url(url_match.group(1)),
        **({"body": body} if body else {}),
    }


def _clean_prompt_url(url: str) -> str:
    return url.strip().strip("'\"`，,。")


def _default_schedule_action_name(target: dict[str, Any]) -> str:
    if target.get("type") == "command":
        return "执行命令脚本"
    method = target.get("method") or "POST"
    return f"调用 HTTP 接口 {method}"


def _infer_schedule_name(prompt: str) -> str:
    explicit = re.search(r"(?:名称|任务名|name)\s*[:=：]\s*([^，,。]+)", prompt, re.I)
    if explicit:
        return explicit.group(1).strip()[:80] or "口令定时任务"
    compact = re.sub(r"\s+", " ", _redact_schedule_prompt(prompt)).strip()
    return (compact[:40] or "口令定时任务")


def _build_schedule_job_from_prompt(args: argparse.Namespace, *, require_project: bool) -> dict[str, Any]:
    prompt = _prompt_text(args.prompt)
    safe_prompt = _redact_schedule_prompt(prompt)
    project_id = _schedule_project_id(args, required=require_project)
    schedule = _parse_schedule_prompt(prompt)
    actions = _parse_actions_prompt(prompt)
    explicit_name = getattr(args, "name", None)
    explicit_description = getattr(args, "description", None)
    return {
        **({"projectId": project_id} if project_id else {}),
        "name": (_redact_schedule_prompt(explicit_name) if explicit_name else _infer_schedule_name(prompt)).strip()[:120],
        "description": _redact_schedule_prompt(explicit_description) if explicit_description else safe_prompt,
        "enabled": not getattr(args, "disabled", False),
        "schedule": schedule,
        "actions": actions,
        "timeoutSeconds": max(1, int(getattr(args, "timeout", 300) or 300)),
        "retryCount": max(0, int(getattr(args, "retry", 0) or 0)),
    }


def _redact_schedule_prompt(prompt: str) -> str:
    text = prompt
    text = re.sub(
        r"(?i)(-H\s+['\"]?\s*Authorization\s*:\s*(?:Bearer\s+)?)('?[^\s'\"]+\"?)",
        r"\1[redacted]",
        text,
    )
    text = re.sub(
        r"(?i)(-H\s+['\"]?\s*Cookie\s*:\s*)('?[^\"]+\"?)",
        r"\1[redacted]",
        text,
    )
    text = re.sub(r"(?i)(Authorization\s*:\s*(?:Bearer\s+)?)[^\s'\"]+", r"\1[redacted]", text)
    text = re.sub(r"(?i)(Cookie\s*:\s*)[^'\"]+", r"\1[redacted]", text)
    text = re.sub(r"(?i)((?:X-Api-Key|X-AI-Access-Key|X-CDS-AI-Token)\s*:\s*)[^\s'\"]+", r"\1[redacted]", text)
    return text


def _redact_schedule_job_for_output(job: Any) -> Any:
    if not isinstance(job, dict):
        return job
    redacted = json.loads(json.dumps(job, ensure_ascii=False))
    actions = redacted.get("actions")
    if isinstance(actions, list):
        for action in actions:
            _redact_schedule_action(action)
    target = redacted.get("target")
    if isinstance(target, dict):
        _redact_schedule_action(target)
    return redacted


def _redact_schedule_action(action: dict[str, Any]) -> None:
    headers = action.get("headers")
    if not isinstance(headers, dict):
        return
    for key in list(headers.keys()):
        if re.search(r"^(authorization|cookie|set-cookie|x-api-key|x-ai-access-key|x-cds-ai-token|x-api-token|token)$", str(key), re.I):
            headers[key] = "[redacted]"


def _redact_schedule_checks_for_output(checks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    redacted = json.loads(json.dumps(checks, ensure_ascii=False))
    for item in redacted:
        action = item.get("action")
        if isinstance(action, dict):
            _redact_schedule_action(action)
    return redacted


def _schedule_check_actions(project_id: str, actions: list[dict[str, Any]], timeout: int) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    for action in actions:
        target = {k: v for k, v in action.items() if k not in ("id", "name")}
        res = _call("POST", "/api/scheduled-jobs/check-target", body={
            "projectId": project_id,
            "target": target,
            "timeoutSeconds": max(1, int(timeout)),
        }, timeout=max(5, int(timeout) + 5))
        result = res.get("result", res) if isinstance(res, dict) else res
        results.append({"action": action, "result": result})
    return results


def _die_if_schedule_checks_failed(results: list[dict[str, Any]]) -> None:
    failed = [
        r for r in results
        if not isinstance(r.get("result"), dict) or not r["result"].get("ok")
    ]
    if failed:
        die("任务动作检测未通过", code=2, extra={"checks": _redact_schedule_checks_for_output(results)})


def cmd_schedule_parse(args: argparse.Namespace) -> None:
    job = _build_schedule_job_from_prompt(args, require_project=False)
    ok(_redact_schedule_job_for_output(job), note="口令已解析")


def cmd_schedule_test(args: argparse.Namespace) -> None:
    job = _build_schedule_job_from_prompt(args, require_project=True)
    checks = _schedule_check_actions(job["projectId"], job["actions"], job["timeoutSeconds"])
    _die_if_schedule_checks_failed(checks)
    ok({
        "job": _redact_schedule_job_for_output(job),
        "checks": _redact_schedule_checks_for_output(checks),
    }, note="动作检测通过")


# ── 功能监控：一句话加一条「带逻辑的监控」 ────────────────────────────────
#
# 存活监控问「通不通」，功能监控问「返回的东西对不对」：发一次真业务请求，
# 在响应上跑多条结构化判据。判据是 path:op:value 三元组，不是表达式——
# 自由文本判据一旦开口，下一轮就会被要求加同义词和嵌套（CLAUDE.md 5.5）。


ASSERT_OPS = ("eq", "ne", "lt", "lte", "gt", "gte", "exists", "absent")


def _parse_assertion(raw: str) -> dict[str, str]:
    """把 `image.height:eq:1024` 解析成判据。

    冒号两头都可能出现冒号，所以不能简单地切两刀：

      期望值里自带冒号（时间、URL、比例）—— 切多了把 `16:9` 拦腰截断；
      **路径里也自带冒号** —— health+json 的 check 键按 IETF 规范就是
      `组件:度量`（`checks.serving:requests[0].observedValue`），
      从左边切第一刀会把路径切成 `checks.serving` + 一个不存在的运算。

    所以判据是「找运算符」而不是「按位置切」：运算符是**有限枚举**（八个），
    从左往右找第一个被冒号夹住的、且确实是枚举成员的片段，它就是运算符，
    左边全是路径、右边全是期望值。只有当路径里某一段**恰好等于**一个运算符名
    （如 `data.eq.x`）时才会歧义，那种字段名现实中不存在，也可以改写路径规避。
    """
    text = raw.strip()
    for i, piece in enumerate(text.split(":")):
        if i == 0 or piece.strip() not in ASSERT_OPS:
            continue
        head_len = len(":".join(text.split(":")[:i]))
        path = text[:head_len].strip()
        op = piece.strip()
        rest = text[head_len + 1 + len(piece):]
        value = rest[1:] if rest.startswith(":") else ""
        if not path:
            die(f"判据写法应为 path:op[:value]，收到 {raw!r}", code=2)
        item: dict[str, str] = {"path": path, "op": op}
        if value != "":
            item["value"] = value
        elif op not in ("exists", "absent"):
            die(f"判据 {raw!r} 的运算 {op} 需要期望值", code=2)
        return item
    die(
        f"判据写法应为 path:op[:value]，收到 {raw!r}"
        f"（运算必须是 {' / '.join(ASSERT_OPS)} 之一）",
        code=2,
    )


def _monitor_payload(args: argparse.Namespace) -> dict[str, Any]:
    if not args.assert_:
        die("至少要有一条判据（--assert path:op:value）——没有判据的功能监控任何返回都算通过", code=2)
    payload: dict[str, Any] = {
        "kind": "functional",
        "url": args.url,
        "requestMethod": args.method,
        "assertions": [_parse_assertion(a) for a in args.assert_],
    }
    if args.name:
        payload["name"] = args.name
    if args.body:
        payload["requestBody"] = args.body
    if args.artifact_path:
        payload["artifactUrlPath"] = args.artifact_path
    if args.interval:
        payload["intervalSeconds"] = args.interval
    if args.timeout_ms:
        payload["timeoutMs"] = args.timeout_ms
    if args.environment:
        payload["environment"] = args.environment
    if args.observe_mode:
        payload["observeMode"] = args.observe_mode
    if args.sample_count_path:
        payload["sampleCountPath"] = args.sample_count_path
    # 被动观测必须说清样本量从哪读：读不到样本量时「零流量」与「全部成功」
    # 长得一模一样，那条监控会永远绿着。服务端也会拒，这里先给一句人话。
    if args.observe_mode == "passive" and not args.sample_count_path:
        die(
            "被动观测必须加 --sample-count-path：读不到样本量的话，零流量会被读成一切正常",
            code=2,
        )
    project_id = args.project or os.environ.get("CDS_PROJECT_ID")
    if project_id:
        payload["projectId"] = project_id
    return payload


def cmd_monitor_add(args: argparse.Namespace) -> None:
    """先试跑、通过了才登记。

    这一步是整条命令的价值所在：跑不通就不写进去。否则加进来的监控从第一次探测
    起就红，而红的原因是判据自己写错了——那种「一加就红」的噪音会很快让人
    把整块面板静音，比没有监控更糟。
    """
    payload = _monitor_payload(args)
    trial = _call("POST", "/api/uptime/monitors/test", body=payload, timeout=max(30, (args.timeout_ms or 15000) // 1000 + 15))
    if not trial.get("up"):
        die(
            "试跑未通过，未登记。判据或地址先改对再加。",
            code=2,
            extra={"trial": trial, "payload": payload},
        )
    if args.dry_run:
        ok({"trial": trial, "payload": payload}, note="试跑通过（--dry-run，未登记）")
        return
    created = _call("POST", "/api/uptime/monitors", body=payload, timeout=20)
    ok({"trial": trial, "monitor": created.get("monitor", created)}, note="试跑通过并已登记")


def cmd_monitor_list(args: argparse.Namespace) -> None:
    data = _call("GET", "/api/uptime/monitors")
    monitors = data.get("monitors", data) if isinstance(data, dict) else data
    if args.functional_only and isinstance(monitors, list):
        monitors = [m for m in monitors if m.get("kind") == "functional"]
    ok({"monitors": monitors})


def cmd_monitor_identity(args: argparse.Namespace) -> None:
    if args.file:
        body = json.loads(Path(args.file).read_text(encoding="utf-8"))
        ok(_call("PUT", "/api/cds-system/alarm-identity", body=body))
    else:
        ok(_call("GET", "/api/cds-system/alarm-identity"))


def cmd_monitor_notifications(args: argparse.Namespace) -> None:
    ok(_call("GET", f"/api/cds-system/alarm-deliveries?hours={args.hours}"))


def cmd_monitor_incident_page(args: argparse.Namespace) -> None:
    config = json.loads(Path(args.file).read_text(encoding="utf-8"))
    channel_id = config["channelId"]
    url = urllib.parse.urlsplit(config["incidentPageUrl"])
    if url.scheme != "https" or not url.netloc or url.username or url.password:
        raise ValueError("故障入口必须为不含登录凭据的 HTTPS 地址")
    channels = _call("GET", "/api/cds-system/alarm-channels")["channels"]
    channel = next((c for c in channels if c["id"] == channel_id), None)
    if channel is None:
        raise ValueError("通知通道不存在")
    channel["incidentPageUrl"] = config["incidentPageUrl"]
    # 读视图不含密钥；服务端更新保留原值，不迁移接收者或扩大事件订阅。
    _call("PUT", "/api/cds-system/alarm-channels/" + urllib.parse.quote(channel_id, safe=""), body=channel)
    ok({"updated": True}, note="故障入口已更新，接收者与订阅保持原配置")


def cmd_monitor_observations(args: argparse.Namespace) -> None:
    data = _call("GET", f"/api/uptime/monitors/{urllib.parse.quote(args.id)}/observations")
    ok(data)


def cmd_schedule_create(args: argparse.Namespace) -> None:
    job = _build_schedule_job_from_prompt(args, require_project=True)
    checks: list[dict[str, Any]] = []
    if args.test:
        checks = _schedule_check_actions(job["projectId"], job["actions"], job["timeoutSeconds"])
        _die_if_schedule_checks_failed(checks)
    created = _call("POST", "/api/scheduled-jobs", body=job, timeout=20)
    ok({
        "job": _redact_schedule_job_for_output(created.get("job", created)),
        "checks": _redact_schedule_checks_for_output(checks),
    }, note="定时任务已创建")


def cmd_schedule_list(args: argparse.Namespace) -> None:
    project_id = _schedule_project_id(args, required=False)
    qs = f"?project={urllib.parse.quote(project_id)}" if project_id else ""
    data = _call("GET", f"/api/scheduled-jobs{qs}")
    ok(data)


def cmd_schedule_run(args: argparse.Namespace) -> None:
    data = _call("POST", f"/api/scheduled-jobs/{urllib.parse.quote(args.id)}/run", timeout=max(30, args.timeout))
    ok(data, note="任务已执行")


def cmd_schedule_delete(args: argparse.Namespace) -> None:
    data = _call("DELETE", f"/api/scheduled-jobs/{urllib.parse.quote(args.id)}")
    ok(data, note="任务已删除")



# ── Host-scoped instance selection (public catalog + private authorizations) ──

def _instance_origin(raw: str) -> str:
    url = urllib.parse.urlsplit(raw if "://" in raw else "https://" + raw)
    local = url.hostname in ("localhost", "127.0.0.1", "::1")
    if (not url.hostname or (url.scheme != "https" and not (local and url.scheme == "http"))
            or url.username or url.password or url.query or url.fragment or url.path not in ("", "/")):
        raise ValueError("实例地址必须为 HTTPS 根地址，不能包含凭据或页面路径")
    return f"{url.scheme}://{url.netloc.lower()}".rstrip("/")


def _instance_catalog(value: Any = None, *, strict: bool = True) -> dict[str, Any]:
    file = Path(_workspace_root()) / "cds-instances.json"
    if value is None and not file.exists():
        # Public release snapshot supports fresh installations even when the current
        # CDS is offline or predates /api/instance-catalog. Project config wins.
        file = Path(__file__).resolve().parents[1] / "reference" / "instance-catalog.json"
        if not file.exists():
            return {"version": 1, "instances": []}
    try:
        data = value if value is not None else json.loads(file.read_text(encoding="utf-8"))
        if data.get("version") != 1 or not isinstance(data.get("instances"), list) or len(data["instances"]) > 20:
            raise ValueError("格式错误")
        entries = []
        ids, hosts = set(), set()
        for entry in data["instances"]:
            ident, name = entry.get("id", ""), entry.get("name", "")
            host = _instance_origin(entry["url"])
            if (not re.fullmatch(r"[a-z][a-z0-9-]{0,39}", ident)
                    or not isinstance(name, str) or not name.strip() or len(name) > 60
                    or entry.get("role") not in ("primary", "standby") or ident in ids or host in hosts):
                raise ValueError("实例定义无效或重复")
            ids.add(ident)
            hosts.add(host)
            entries.append({"id": ident, "name": name.strip(), "role": entry["role"], "url": host})
        result = {"version": 1, "instances": entries}
        cluster = data.get("cluster")
        if cluster is not None:
            if (not isinstance(cluster, dict) or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,80}", str(cluster.get("id", "")))
                    or not any(e["id"] == cluster.get("authorityId") and e["role"] == "primary" for e in entries)):
                raise ValueError("集群目录无效")
            result["cluster"] = {"id": cluster["id"], "authorityId": cluster["authorityId"]}
        return result
    except (ValueError, KeyError, TypeError, AttributeError, OSError):
        if strict:
            die("cds-instances.json 无效，请检查实例标识、名称和 HTTPS 根地址", code=1)
        return {"version": 1, "instances": []}


def _instance_entry(ident: str) -> dict[str, Any]:
    for entry in _instance_catalog()["instances"]:
        if entry["id"] == ident:
            return entry
    die(f"未登记 CDS 实例：{ident}。请检查 cds-instances.json", code=1)
    return {}


def _private_instance_file(name: str) -> Path:
    return Path(_workspace_root()) / ".cds" / name


def _read_instance_private(name: str, default: dict[str, Any]) -> dict[str, Any]:
    file = _private_instance_file(name)
    if not file.exists():
        return default
    try:
        result = json.loads(file.read_text(encoding="utf-8"))
        if not isinstance(result, dict):
            raise ValueError("invalid")
        return result
    except (ValueError, OSError):
        die(f"本地 {name} 无法读取，未更改实例或凭据；请恢复该文件后重试", code=1)
        return {}


def _write_instance_private(name: str, payload: dict[str, Any]) -> None:
    target = _private_instance_file(name)
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temp = target.with_name(target.name + "." + secrets.token_hex(6) + ".tmp")
    try:
        with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as out:
            json.dump(payload, out, ensure_ascii=False, indent=2)
            out.write("\n")
        os.replace(temp, target)
    finally:
        temp.unlink(missing_ok=True)
    marker = name.split("/", 1)[0] + "/" if "/" in name else name
    _exclude_local_path(_workspace_root(), f"/.cds/{marker}")


def _credential_origin(raw: str) -> str:
    url = urllib.parse.urlsplit(raw if "://" in raw else "https://" + raw)
    if url.scheme not in ("http", "https") or not url.hostname or url.username or url.password:
        raise ValueError("凭据主机格式无效")
    return f"{url.scheme}://{url.netloc.lower()}"


def _instance_store() -> dict[str, Any]:
    store = _read_instance_private("instance-credentials.json", {"version": 1, "hosts": {}})
    if not isinstance(store.get("hosts"), dict):
        die("实例凭据格式无效，未覆盖原有授权", code=1)
    return store


def _archive_instance_credentials(payload: dict[str, Any]) -> None:
    if not payload.get("host"):
        return
    host = _credential_origin(payload["host"])
    store = _instance_store()
    existing = store["hosts"].get(host, {})
    if isinstance(existing, dict) and payload.get("projectId") and existing.get("projectId") == payload["projectId"]:
        # Legacy pointers omit creation metadata; archiving one must not erase it.
        payload = {**{k: existing[k] for k in _CONNECTION_FIELDS if k in existing}, **payload}
    store["hosts"][host] = payload
    _write_instance_private("instance-credentials.json", store)


def _instance_credentials(entry: dict[str, Any], *, archived_only: bool = False) -> dict[str, Any] | None:
    store = _instance_store()
    current = _read_local_credentials_file()
    # Legacy credential remains usable until the next successful connect archives it.
    candidate = store["hosts"].get(entry["url"])
    if not archived_only and current.get("host") and _credential_origin(current["host"]) == entry["url"]:
        candidate = current
    if not isinstance(candidate, dict) or not candidate.get("host"):
        return None
    if _credential_origin(candidate["host"]) != entry["url"]:
        die("实例与凭据地址不匹配，已停止；请重新接入目标实例", code=1)
    return candidate


def _cluster_shared_credentials(entry: dict[str, Any]) -> dict[str, Any] | None:
    """Only an authenticated authority may authorize forwarding credentials to a member."""
    catalog = _instance_catalog()
    if not catalog.get("cluster"):
        return None
    primary = next((item for item in catalog["instances"] if item["id"] == catalog["cluster"]["authorityId"]), None)
    if not primary:
        return None
    source = _instance_credentials(primary)
    explicit = _EXPLICIT_CREDENTIAL_ENV
    if explicit.get("CDS_HOST") and _credential_origin(explicit["CDS_HOST"]) == primary["url"]:
        source = {"host": primary["url"], "projectId": explicit.get("CDS_PROJECT_ID"),
                  "projectKey": explicit.get("CDS_PROJECT_KEY"), "bootstrapKey": explicit.get("AI_ACCESS_KEY")}
    else:
        current = _read_local_credentials_file()
        current_host = explicit.get("CDS_HOST") or current.get("host")
        if current_host and any(item["role"] == "standby" and item["url"] == _credential_origin(current_host) for item in catalog["instances"]):
            source = None  # Prefer the current member grant over an archived authority key.
    if primary["url"] == entry["url"] and source and (source.get("projectKey") or source.get("bootstrapKey")):
        return None  # The existing authority connection needs no cross-node reuse.
    source_member, member_bindings = None, None
    if not source or not (source.get("projectKey") or source.get("bootstrapKey")):
        candidate = _read_local_credentials_file()
        if explicit.get("CDS_HOST") and _credential_origin(explicit["CDS_HOST"]) != primary["url"]:
            candidate = {"host": explicit["CDS_HOST"], "projectId": explicit.get("CDS_PROJECT_ID"),
                         "projectKey": explicit.get("CDS_PROJECT_KEY"), "bootstrapKey": explicit.get("AI_ACCESS_KEY")}
        source_member = next((item for item in catalog["instances"] if item["role"] == "standby"
                              and candidate.get("host") and item["url"] == _credential_origin(candidate["host"])), None)
        if not source_member or not (candidate.get("projectKey") or candidate.get("bootstrapKey")):
            return None
        previous = {key: os.environ.get(key) for key in _EXPLICIT_CREDENTIAL_ENV}
        try:
            for key in _EXPLICIT_CREDENTIAL_ENV:
                os.environ.pop(key, None)
            os.environ["CDS_HOST"] = source_member["url"]
            for field, key in (("projectKey", "CDS_PROJECT_KEY"), ("bootstrapKey", "AI_ACCESS_KEY")):
                if candidate.get(field): os.environ[key] = candidate[field]
            status, proof, _ = _request("GET", "/api/cluster/identity/status", timeout=20,
                                        fatal_network_errors=False, follow_redirects=False)
        finally:
            _restore_auth_env(previous)
        verified = (status == 200 and isinstance(proof, dict) and proof.get("enabled") is True
                    and proof.get("role") == "member" and proof.get("nodeId") == source_member["id"]
                    and proof.get("clusterId") == catalog["cluster"]["id"] and proof.get("authorityUrl") == primary["url"]
                    and proof.get("authorityNodeId") == primary["id"] and isinstance(proof.get("projects"), dict))
        _write_instance_private(f"instance-checks/{secrets.token_hex(12)}.json", {"operation": "cluster-identity-discovery",
            "host": source_member["url"], "status": status, "verified": verified, "trace": _TRACE_ID})
        if not verified: return None
        member_bindings = proof["projects"]
        project = candidate.get("projectId")
        matches = [a for a, b in member_bindings.items() if b == project] if project else []
        if project and len(matches) != 1:
            die("当前项目的集群绑定未确认，未发送凭据到其他节点；无需申请独立授权。", code=2)
        source = {**candidate, "host": primary["url"], "projectId": matches[0] if matches else None}
    if not source or not (source.get("projectKey") or source.get("bootstrapKey")):
        return None
    previous = {key: os.environ.get(key) for key in _EXPLICIT_CREDENTIAL_ENV}
    started = time.time()
    try:
        for key in _EXPLICIT_CREDENTIAL_ENV:
            os.environ.pop(key, None)
        os.environ["CDS_HOST"] = primary["url"]
        for field, key in (("projectKey", "CDS_PROJECT_KEY"), ("bootstrapKey", "AI_ACCESS_KEY")):
            if source.get(field):
                os.environ[key] = source[field]
        status, body, _ = _request("GET", "/api/cluster/identity/status", timeout=15,
                                   fatal_network_errors=False, follow_redirects=False)
    finally:
        _restore_auth_env(previous)
    valid = isinstance(body, dict) and status == 200 and body.get("enabled") is True and body.get("role") == "authority" and body.get("clusterId") == catalog["cluster"]["id"]
    target = source_member if entry["url"] == primary["url"] else entry
    member = next((m for m in body.get("members", []) if isinstance(m, dict) and m.get("nodeId") == target["id"]
                   and m.get("url") == target["url"]), None) if valid and target else None
    bindings = member.get("projects") if member else None
    valid = bool(valid and member and isinstance(bindings, dict) and len(bindings) <= 1000
                 and all(isinstance(k, str) and isinstance(v, str) and re.fullmatch(r"[a-zA-Z0-9_.-]{1,80}", k)
                         and re.fullmatch(r"[a-zA-Z0-9_.-]{1,80}", v) for k, v in bindings.items()))
    if valid and source_member:
        registered = next((m for m in body.get("members", []) if isinstance(m, dict)
                           and m.get("nodeId") == source_member["id"] and m.get("url") == source_member["url"]), None)
        valid = bool(registered and registered.get("projects") == member_bindings)
    _write_instance_private(f"instance-checks/{secrets.token_hex(12)}.json", {
        "operation": "cluster-identity-membership", "host": primary["url"], "target": entry["url"], "status": status,
        "startedAt": started, "durationMs": round((time.time() - started) * 1000), "trace": _TRACE_ID,
        "responseReceived": status != 0, "snapshot": {"registeredMember": valid, "enabled": body.get("enabled") if isinstance(body, dict) and type(body.get("enabled")) is bool else None},
        "snapshotPolicy": "authenticated authority membership decision; credentials and account data omitted"})
    if not valid:
        return None
    project = source.get("projectId")
    if project and not bindings.get(project):
        die("当前项目尚未绑定到集群备用节点，请在主 CDS 核对项目绑定；无需另行申请授权。", code=2)
    return {**source, "host": entry["url"], "projectId": project if entry["url"] == primary["url"] else bindings.get(project) if project else None,
            "clusterId": body["clusterId"], "sharedCluster": True, "authorityHost": primary["url"]}


def _apply_instance(entry: dict[str, Any], *, require_project: bool = True) -> dict[str, Any]:
    shared = _cluster_shared_credentials(entry)
    if _instance_catalog().get("cluster") and entry["role"] != "primary" and not shared:
        die("备用节点的集群统一授权尚未核对，请检查主节点连接与成员登记；不会申请或使用独立授权。", code=2)
    credentials = shared or _instance_credentials(entry)
    if not credentials and _EXPLICIT_CREDENTIAL_ENV.get("CDS_HOST") and _credential_origin(_EXPLICIT_CREDENTIAL_ENV["CDS_HOST"]) == entry["url"]:
        credentials = {"host": entry["url"], "projectId": _EXPLICIT_CREDENTIAL_ENV.get("CDS_PROJECT_ID"),
                       "projectKey": _EXPLICIT_CREDENTIAL_ENV.get("CDS_PROJECT_KEY"), "bootstrapKey": _EXPLICIT_CREDENTIAL_ENV.get("AI_ACCESS_KEY")}
    system_cluster = credentials and credentials.get("sharedCluster") and credentials.get("bootstrapKey")
    system_cluster = system_cluster or (credentials and credentials.get("bootstrapKey") and entry["role"] == "primary")
    if not credentials or (require_project and not system_cluster and not (credentials.get("projectId") and credentials.get("projectKey"))):
        die(f"{entry['name']} 尚未接入当前项目。运行 instance connect {entry['id']} --project <目标项目ID>，"
            "或使用 --new-project --create-project <名称> 创建后再部署。原实例授权未改变。", code=1)
    # Cross-host reuse is allowed only for a member registered by the authenticated authority.
    for key in _EXPLICIT_CREDENTIAL_ENV:
        os.environ.pop(key, None)
    os.environ["CDS_HOST"] = entry["url"]
    for field, key in (("projectId", "CDS_PROJECT_ID"), ("projectKey", "CDS_PROJECT_KEY"), ("bootstrapKey", "AI_ACCESS_KEY")):
        if credentials.get(field):
            os.environ[key] = credentials[field]
    return credentials


def _check_instance(entry: dict[str, Any]) -> dict[str, Any]:
    previous = {key: os.environ.get(key) for key in _EXPLICIT_CREDENTIAL_ENV}
    try:
        creds = _apply_instance(entry)
        if creds.get("bootstrapKey") and not creds.get("projectId"):
            status, body, _ = _request("GET", "/api/cluster/identity/status", timeout=20,
                                      fatal_network_errors=False, follow_redirects=False)
            ready = status == 200 and isinstance(body, dict) and body.get("enabled") is True and (
                body.get("state") == "authority" if entry["role"] == "primary" else body.get("clusterId") == creds.get("clusterId") and body.get("state") == "synchronized")
            result = {"instance": entry["id"], "host": entry["url"], "clusterId": body.get("clusterId") if isinstance(body, dict) else None,
                      "sharedAuthorization": True, "projectBound": False, "ready": ready, "status": status, "trace": _TRACE_ID}
            _write_instance_private(f"instance-checks/{secrets.token_hex(12)}.json", {**result, "operation": "cluster-identity-check"})
            if not ready:
                die("集群统一授权尚未验证通过，未切换或部署；请核对主备连接。", code=2)
            return result
        project_id = str(creds["projectId"])
        started = time.time()
        status, body, headers = _request("GET", f"/api/projects/{urllib.parse.quote(project_id, safe='')}",
                                         timeout=15, fatal_network_errors=False, follow_redirects=False)
        project = body.get("project", body) if isinstance(body, dict) else {}
        if not isinstance(project, dict):
            project = {}
        repo = _repository_identity(_origin_repository())
        remote_url = str(project.get("gitRepoUrl") or "").strip()
        github_name = str(project.get("githubRepoFullName") or "").strip()
        # gitRepoUrl is the configured repository; provider metadata may be stale.
        remote_repo = _repository_identity(remote_url) if remote_url else (
            _repository_identity("https://github.com/" + github_name) if github_name else "")
        matched = bool(repo and remote_repo and repo == remote_repo)
        ready = 200 <= status < 300 and project.get("id") == project_id and matched
        result = {"instance": entry["id"], "host": entry["url"], "projectId": project_id,
                  "status": status, "repositoryMatched": matched, "ready": ready,
                  "checkedAt": time.time(), "trace": _TRACE_ID}
        # Persist bounded, allowlisted response evidence. Never store project envs/keys or raw errors.
        headers = {key.lower(): value for key, value in headers.items()}
        evidence = {**result, "operation": "instance-check", "startedAt": started,
                    "durationMs": round((time.time() - started) * 1000),
                    "upstreamRequestId": headers.get("x-cds-request-id"), "responseReceived": status != 0,
                    "upstream": {"id": project.get("id") if project.get("id") == project_id else None,
                                 "repositoryFieldPresent": bool(remote_repo),
                                 "projectFieldPresent": bool(project.get("id")),
                                 "contentType": headers.get("content-type")},
                    "snapshotPolicy": "project identity fields only; other fields omitted to protect secrets"}
        code = body.get("error") if isinstance(body, dict) else None
        evidence["upstream"]["errorCode"] = code if isinstance(code, str) and re.fullmatch(r"[a-z_]{1,60}", code) else None
        _write_instance_private(f"instance-checks/{secrets.token_hex(12)}.json", evidence)
        if not ready:
            die("目标实例项目校验未通过，未切换或发起部署。请确认授权、目标项目和仓库绑定后重试。",
                code=2, extra=result)
        return result
    finally:
        _restore_auth_env(previous)


def cmd_instance_sync(args: argparse.Namespace) -> None:
    # Import only public addresses, retaining a per-attempt audit even on failure.
    started = time.time()
    status, body, headers = _request("GET", "/api/instance-catalog", timeout=15,
                                     fatal_network_errors=False, follow_redirects=False)
    evidence = {"operation": "instance-sync", "trace": _TRACE_ID, "host": _cds_base(),
                "status": status, "responseReceived": status != 0, "startedAt": started,
                "durationMs": round((time.time() - started) * 1000),
                "responseType": type(body).__name__, "outcome": "rejected",
                "snapshotPolicy": "validated public addresses only; unknown fields and raw errors omitted to protect secrets"}
    try:
        if not 200 <= status < 300:
            die("无法同步实例目录，请检查当前 CDS 连接；本地目录未改变，可用 instance list 离线查看", code=2)
        data = _instance_catalog(body)
        evidence["response"] = data
        evidence["outcome"] = "validated"
        target = Path(_workspace_root()) / "cds-instances.json"
        temp = target.with_name(target.name + "." + secrets.token_hex(6) + ".tmp")
        try:
            temp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            os.replace(temp, target)
        finally:
            temp.unlink(missing_ok=True)
    finally:
        _write_instance_private(f"instance-checks/{secrets.token_hex(12)}.json", evidence)
    ok(data, note="已同步主备地址到当前仓库；未复制授权或选择实例")


def cmd_instance_list(args: argparse.Namespace) -> None:
    active = _read_instance_private("active-instance.json", {}).get("id")
    entries = [{**entry, "selected": active == entry["id"],
                "connected": bool((_instance_credentials(entry) or {}).get("projectKey"))}
               for entry in _instance_catalog()["instances"]]
    ok({"instances": entries, "activeInstance": active}, note="本地实例目录，不代表目标服务或项目已就绪")


# Reuse the server's load-high threshold: one-minute load / CPU cores >= 80%.
# Memory usage alone includes OS cache and cannot prove CPU saturation.
def _load_recommendation() -> dict[str, Any]:
    try:
        host = _instance_origin(_cds_base())
    except ValueError:
        die("当前 CDS 地址无效，请使用站点根地址后重试 instance recommend", code=1)
    entries = _instance_catalog()["instances"]
    started = time.time()
    try:
        status, body, _ = _request("GET", "/api/host-stats", timeout=3,
                                   fatal_network_errors=False, follow_redirects=False)
    except (OSError, http.client.HTTPException):
        status, body = 0, {"error": "response_read_failed"}
    cpu = body.get("cpu") if isinstance(body, dict) else None
    metrics = {}
    if isinstance(cpu, dict):
        for field in ("cores", "loadAvg1", "loadPercent"):
            value = cpu.get(field)
            if type(value) in (int, float) and math.isfinite(value) and value >= 0:
                metrics[field] = value
    valid = (200 <= status < 300 and len(metrics) == 3 and metrics["cores"] >= 1)
    state = "high" if valid and metrics["loadPercent"] >= 80 else "normal" if valid else "unknown"
    alternatives = []
    for entry in entries:
        if entry["url"] == host:
            continue
        credentials = _cluster_shared_credentials(entry) or _instance_credentials(entry) or {}
        # Presence only; no request to an alternative and no claim its key is valid.
        authorized = bool(credentials.get("sharedCluster") or credentials.get("projectId") and credentials.get("projectKey"))
        alternatives.append({**entry, "authorization": "shared-cluster" if credentials.get("sharedCluster") else "stored-not-verified" if authorized else "required",
                             "nextCommand": f"instance check {entry['id']}" if authorized else
                                            f"instance connect {entry['id']} --project <目标项目ID>"})
    result = {"host": host, "state": state, "cpu": metrics, "thresholdPercent": 80,
              "status": status, "alternatives": alternatives, "switched": False,
              "alternativeHealthChecked": False, "advisoryOnly": True, "requiresSiteChoice": False}
    # Preserve bounded response evidence without upstream free text, headers or credentials.
    snapshot = json.dumps(body, ensure_ascii=False, sort_keys=True, default=str).encode("utf-8")
    evidence = {"operation": "instance-load-check", "trace": _TRACE_ID, "host": host,
                "endpoint": "/api/host-stats", "startedAt": started,
                "durationMs": round((time.time() - started) * 1000), "status": status,
                "responseReceived": status != 0, "responseType": type(body).__name__,
                "responseSha256": hashlib.sha256(snapshot).hexdigest(),
                "responseBytes": len(snapshot), "cpu": metrics, "state": state,
                "snapshotPolicy": "finite public CPU numbers only; raw text and other fields omitted"}
    name = f"instance-load-checks/{secrets.token_hex(12)}.json"
    try:
        _write_instance_private(name, evidence)
        result["evidencePath"] = str(_private_instance_file(name))
    except OSError:
        result["evidenceSaved"] = False
        print("[cdscli] 负载查询证据未能保存，请检查当前项目 .cds 目录写入权限。", file=sys.stderr)
    return result


def _notify_high_load(result: dict[str, Any]) -> None:
    if result["state"] != "high":
        return
    options = "；".join(
        f"{item['name']} {item['url']}（{'复用集群授权' if item['authorization'] == 'shared-cluster' else '授权需校验'}）"
        for item in result["alternatives"])
    message = (f"当前 CDS {result['host']} CPU 负载偏高（{result['cpu']['loadPercent']}%），预览可能排队。"
               + "负载只作提示，不阻塞 Git 推送或 CI。沿用已确认的当前目标，无需等待选站。"
               + (f"备用站点供参考：{options}。" if options else "当前项目未登记备用站点。")
               + "已注册集群成员复用统一授权，切换前检查身份与项目绑定。尚未自动切换或向备用重试。")
    _LOAD_NOTICES.append({"code": "cds-load-high", "message": message, **result})
    print(f"[cdscli] {message}", file=sys.stderr)


def cmd_instance_recommend(args: argparse.Namespace) -> None:
    result = _load_recommendation()
    _notify_high_load(result)
    notes = {"normal": "当前站点负载未达到提示阈值；未检查备用站点健康状态",
             "high": "负载仅供参考，继续已授权的推送并沿用已确认的目标。实际准入由服务端决定，本次查询未切换或部署",
             "unknown": "无法确定当前负载，不据此认定过载；可用 instance list 查看已登记备用入口"}
    ok(result, note=notes[result["state"]])


def _deployment_load_preflight(handler: Any) -> None:
    if handler not in (cmd_deploy, cmd_branch_create, cmd_branch_deploy,
                       cmd_project_clone, cmd_deployment_version_deploy):
        return
    # Optional advice must not add requests when no matching local multi-site catalog exists.
    entries = _instance_catalog(strict=False)["instances"]
    if len(entries) < 2:
        return
    try:
        host = _instance_origin(_cds_base())
    except ValueError:
        return
    if any(entry["url"] == host for entry in entries):
        _notify_high_load(_load_recommendation())


def cmd_instance_check(args: argparse.Namespace) -> None:
    ok(_check_instance(_instance_entry(args.id)), note="目标项目授权与仓库绑定校验通过")


def cmd_instance_use(args: argparse.Namespace) -> None:
    entry = _instance_entry(args.id)
    result = _check_instance(entry)
    _write_instance_private("active-instance.json", {"id": entry["id"]})
    ok(result, note="已选择目标实例。后续命令使用该实例；未迁移数据或重试任何部署")


def cmd_instance_connect(args: argparse.Namespace) -> None:
    entry = _instance_entry(args.id)
    if _cluster_shared_credentials(entry):
        result = _check_instance(entry)
        _write_instance_private("active-instance.json", {"id": entry["id"]})
        ok(result, note="已复用集群统一授权并选择目标节点；未申请独立授权")
        return
    if _instance_catalog().get("cluster") and entry["role"] != "primary":
        die("备用节点尚未完成集群统一授权，请由系统管理员核对成员登记；不再申请独立授权。", code=2)
    previous = {
        name: _read_instance_private(name, {}) if _private_instance_file(name).exists() else None
        for name in ("credentials.json", "connection.json", "active-instance.json")
    }
    args.host = entry["url"]
    try:
        if getattr(args, "new_project", False) and getattr(args, "create_project", None):
            pending = _instance_credentials(entry, archived_only=True) or {}
            if pending.get("projectId") and not pending.get("bootstrapKey"):
                # Restore a coherent target-host pair for cmd_connect. Never put a
                # secret in the keyless locator or combine it with another host's key.
                _write_instance_private("connection.json", {k: pending[k] for k in _CONNECTION_FIELDS if k in pending})
                _write_instance_private("credentials.json", {k: pending[k] for k in
                    ("version", "host", "projectId", "projectKey") if k in pending})
        # Existing command exits through ok(); collect that result before checking/selection.
        connect_code = 0
        with _nested_call():
            try:
                cmd_connect(args)
            except SystemExit as exc:
                connect_code = exc.code or 0
        outcome = _NESTED_PAYLOAD or {}
        if connect_code:
            die(outcome.get("error") or "目标实例接入未完成，原默认连接已保留", code=connect_code)
        if not getattr(args, "new_project", False) or getattr(args, "create_project", None):
            _check_instance(entry)
        _write_instance_private("active-instance.json", {"id": entry["id"]})
    except BaseException:
        # A valid authorization can still point at the wrong repository. Keep it archived,
        # but restore the previous pointer and recovery metadata together on any failure.
        for name, payload in previous.items():
            if payload is not None:
                _write_instance_private(name, payload)
            else:
                _private_instance_file(name).unlink(missing_ok=True)
        raise
    ok(outcome.get("data"), note="目标实例接入并选择完成；其它实例授权已保留")


# ── argparse wiring ────────────────────────────────────────────────

def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="cdscli", description="CDS 管理 CLI")
    p.add_argument("--human", action="store_true", help="人读输出")
    p.add_argument("--trace", help="链路 ID (默认随机 8 hex)")
    p.add_argument("--version", action="version", version=f"cdscli {VERSION}")
    p.add_argument("--instance", help="仅本次命令使用指定 CDS 节点；已注册集群成员复用统一授权")
    p.add_argument("--workspace-credential", action="store_true",
                   help="项目自检、设计、预览库维护或回执查询使用已绑定的工作区授权，忽略进程传入的凭据")
    sub = p.add_subparsers(dest="cmd", required=True)
    release_targets = sub.add_parser("release-target", help="Agent 接入发布环境，供分支卡片选择").add_subparsers(dest="release_target_cmd", required=True)
    for command, handler in (("list", cmd_release_target_list), ("register", cmd_release_target_register)):
        item = release_targets.add_parser(command)
        item.add_argument("--project", required=True, help="当前项目 ID")
        if command == "register":
            item.add_argument("--file", required=True, help="环境配置 JSON；只登记，不触发发布")
        item.set_defaults(func=handler)
    for command in ("approval-list", "approval-request", "approval-revoke", "conflict-check", "merge-back"):
        item = release_targets.add_parser(command, help="真实发布审批、调试范围与回并核验")
        item.add_argument("--project", required=True, help="当前项目 ID")
        if command != "approval-list":
            item.add_argument("id", help="审批 ID" if command == "approval-revoke" else "发布目标 ID")
        if command == "approval-request":
            item.add_argument("--branch", required=True, help="执行分支的 canonical ID")
            item.add_argument("--kind", choices=("single", "debug"), default="single")
            item.add_argument("--scheduled-job", help="批准供同项目的指定发布任务执行，不改变真实申请人")
            item.add_argument("--expires-in", type=int, default=60, help="有效分钟数，最长 1440")
            item.add_argument("--scope", action="append", help="单个允许路径；目录以 / 结尾，可重复")
            item.add_argument("--rollback-version", help="同一目标的历史成功 ReleaseRun ID")
            item.add_argument("--deployment-version", help="当前项目与分支中已有的不可变部署版本 ID，批准固定提交而不回退分支")
            item.add_argument("--reason", required=True)
        elif command == "approval-revoke":
            item.add_argument("--reason", required=True)
        elif command == "conflict-check":
            item.add_argument("--branch", help="候选分支 ID；缺省检查线上成功版本")
        elif command == "merge-back":
            item.add_argument("--pr", type=int, required=True)
            item.add_argument("--owner", required=True)
            item.add_argument("--commit", help="有当前环境成功发布证据的完整 SHA")
        item.set_defaults(func=cmd_release_governance)
    instances = sub.add_parser("instance", help="主备实例发现、接入、检查与选择").add_subparsers(dest="instance_cmd", required=True)
    instances.add_parser("sync", help="从当前已授权 CDS 同步公共实例目录").set_defaults(func=cmd_instance_sync)
    instances.add_parser("recommend", help="只读检查当前负载并提示备用节点及集群授权状态").set_defaults(func=cmd_instance_recommend)
    instances.add_parser("list", help="离线列出已登记实例（不展示密钥）").set_defaults(func=cmd_instance_list)
    for command, handler in (("check", cmd_instance_check), ("use", cmd_instance_use)):
        item = instances.add_parser(command, help="校验目标项目" if command == "check" else "校验并选择后续命令使用的实例")
        item.add_argument("id")
        item.set_defaults(func=handler)
    item = instances.add_parser("connect", help="在指定实例申请项目授权，保留其它实例授权")
    item.add_argument("id")
    target = item.add_mutually_exclusive_group(required=True)
    target.add_argument("--project")
    target.add_argument("--new-project", action="store_true")
    item.add_argument("--create-project")
    item.add_argument("--git-url")
    item.add_argument("--slug")
    item.add_argument("--agent", default="Agent")
    item.add_argument("--timeout", type=int, default=300)
    item.add_argument("--interval", type=int, default=2)
    item.set_defaults(func=cmd_instance_connect)

    sub.add_parser("health", help="CDS /healthz").set_defaults(func=cmd_health)
    disk = sub.add_parser("disk", help="只读磁盘治理观测与候选预览").add_subparsers(dest="sub", required=True)
    disk.add_parser("state", help="磁盘档位、Janitor 与回收结果").set_defaults(func=cmd_disk)
    disk.add_parser("sources", help="预览源码候选、估计大小与保护原因，不执行删除").set_defaults(func=cmd_disk)
    disk.add_parser("backups", help="只读预览15天全局备份保留、租约及策略冲突").set_defaults(func=cmd_disk)
    disk.add_parser("tasks", help="只读预览验收资源租约、退役候选与未知对象").set_defaults(func=cmd_disk)
    disk.add_parser("images", help="只读预览宿主镜像ID、总量预算与保护原因").set_defaults(func=cmd_disk)
    disk.add_parser("data-cases", help="只读查看源码快照内持久化数据处置队列").set_defaults(func=cmd_disk)
    disk_target = disk.add_parser("target", help="读取指定发布目标的真实主机磁盘诊断")
    disk_target.add_argument("id", help="ReleaseTarget ID，须从目标清单读取")
    disk_target.set_defaults(func=cmd_disk)

    setup_check = sub.add_parser("setup-check", help="只读验证技能、凭据、目标项目与真实接入")
    setup_check.add_argument("--host", help="接入页面指定的 CDS 主机，云端可从 CDS_HOST 读取")
    setup_check.add_argument("--expected-project", help="云端接入时额外限定来源页面项目 ID，不能用于授予权限")
    setup_check.add_argument("--verify-repository", action="store_true", help="核对当前 Git origin，仅在项目读验通过后回报接入状态")
    setup_target = setup_check.add_mutually_exclusive_group()
    setup_target.add_argument("--project", help="目标项目 ID（新建后使用服务端返回的 ID）")
    setup_target.add_argument("--system", action="store_true", help="系统只读任务，不代入项目")
    setup_check.add_argument("--skills", default="cds", help="当前任务需要加载的技能，逗号分隔")
    setup_check.add_argument("--design-access", choices=("read", "feedback", "publish", "implementation"), help="核实当前项目的设计权限，implementation 只检查实施登记能力")
    setup_check.add_argument("--capture-route", help="另行核对内置取证入口，仅传路径，如 /release-center，不发起取证")
    setup_check.set_defaults(func=cmd_setup_check)

    auth = sub.add_parser("auth", help="认证").add_subparsers(dest="sub", required=True)
    ai = auth.add_parser("inspect", help="脱敏检查凭据来源、主机、项目与作用域")
    ai.add_argument("--strict", action="store_true", help="发现环境与仓库凭据冲突时返回非零状态")
    ai.set_defaults(func=cmd_auth_inspect)
    auth.add_parser("check", help="验证当前凭据").set_defaults(func=cmd_auth_check)
    devices = auth.add_parser("devices", help="查看本站点在本机保存的项目连接，不显示密钥")
    devices.add_argument("--host", help="目标 CDS 站点")
    devices.set_defaults(func=cmd_auth_devices)

    proj = sub.add_parser("project", help="项目").add_subparsers(dest="sub", required=True)
    pl = proj.add_parser("list")
    pl.add_argument("--include-sensitive", action="store_true",
                    help="显示 customEnv / agentKeys 等敏感字段（默认隐藏）")
    pl.set_defaults(func=cmd_project_list)
    ps = proj.add_parser("show")
    ps.add_argument("id")
    ps.add_argument("--include-sensitive", action="store_true",
                    help="显示 customEnv / agentKeys 等敏感字段（默认隐藏）")
    ps.set_defaults(func=cmd_project_show)
    pt = proj.add_parser("stats"); pt.add_argument("id"); pt.set_defaults(func=cmd_project_stats)
    pc = proj.add_parser("create", help="创建项目骨架(POST /api/projects)")
    pc.add_argument("--name", required=True, help="项目显示名,必填")
    pc.add_argument("--git-url", help="Git 仓库 URL(后续可 clone)")
    pc.add_argument("--slug", help="可选 slug(默认从 name slugify)")
    pc.add_argument("--description", help="可选项目简述")
    pc.set_defaults(func=cmd_project_create)
    pcl = proj.add_parser("clone", help="拉取项目 git(SSE 流式)")
    pcl.add_argument("id", help="projectId")
    pcl.set_defaults(func=cmd_project_clone)
    pd = proj.add_parser("delete", help="级联删除项目(branches/profiles/infra/routing 一起清)")
    pd.add_argument("id", help="projectId")
    pd.set_defaults(func=cmd_project_delete)

    task = sub.add_parser("task", help="查看或结束本工作区的临时任务授权").add_subparsers(dest="task_action", required=True)
    for operation, help_text in (("status", "查看申请进度"), ("finish", "撤回申请或提前结束授权")):
        action = task.add_parser(operation, help=help_text)
        action.add_argument("task_id")
        action.add_argument("--project")
        action.set_defaults(func=cmd_task)
    db = sub.add_parser("db", help="项目数据库：查表、查询或提交具体 SQL 审批").add_subparsers(dest="db_action", required=True)
    sample = db.add_parser("table-read", help="申请临时抽查 SQL Server 预览库中已授权的一张表")
    sample.add_argument("branch")
    sample.add_argument("resource", help="预览资源编号，如 infra:demo")
    sample.add_argument("--project")
    sample.add_argument("--database", required=True)
    sample.add_argument("--table", required=True, help="表名，如 dbo.Activity")
    sample.add_argument("--minutes", type=int, choices=(5, 15, 30), default=15)
    sample.add_argument("--limit", type=int, choices=(10, 25, 50), default=10)
    _add_task_options(sample)
    sample.set_defaults(func=cmd_table_read)
    plan = db.add_parser("preview-plan", help="只读核对 SQL Server 预览库，自动整理申请草稿")
    plan.add_argument("--project", help="默认使用已绑定的项目")
    plan.add_argument("--branch", help="CDS 分支 ID，默认匹配当前 Git 分支")
    plan.add_argument("--profile", help="多个服务绑定预览库时指定目标服务 ID")
    plan.set_defaults(func=cmd_db_preview_plan)
    upgrade = db.add_parser("upgrade-plan", help="只读核对已绑定原库，比较提交中的 EF 历史和基线，显式提交才申请升级")
    upgrade.add_argument("--project", help="默认当前项目")
    upgrade.add_argument("--branch", help="默认当前分支")
    upgrade.add_argument("--profile", help="目标服务 ID")
    upgrade.add_argument("--migrations", help="当前上下文的 EF 迁移目录")
    upgrade.add_argument("--baseline", action="append", default=[], help="结构基线 JSON，可多次传入")
    upgrade.add_argument("--read-table", action="append", default=[], help="新增获准查询的 dbo 表，可多次传入")
    upgrade.add_argument("--submit", action="store_true", help="向管理员提交一次升级申请，不触发部署")
    upgrade.add_argument("--wait", type=int, dest="timeout", help="等待本次审批的秒数")
    upgrade.add_argument("--purpose", help="提交时由智能体说明用途和预期结果，不含凭据")
    upgrade.set_defaults(func=cmd_db_upgrade_plan)
    data = db.add_parser("preview-data", help="原库列检查、失败收尾、业务表只读授权或独立样本导入")
    data.add_argument("data_action", choices=["inspect", "close", "reads", "examples", "retire"], nargs="?", default="inspect")
    data.add_argument("--project")
    data.add_argument("--branch")
    data.add_argument("--profile")
    data.add_argument("--column", action="append", default=[], help="inspect 检查的 dbo.表名.列名，可重复")
    data.add_argument("--failed-run", help="close 对应的原失败部署编号")
    data.add_argument("--table", action="append", default=[], help="reads 或 examples 使用的 dbo.表名，可重复")
    data.add_argument("--expected-rows", type=int, help="examples 预期追加总行数")
    data.add_argument("--tool-digest", help="CNB 独立工具在 CI 推送时返回的 sha256 镜像摘要")
    data.add_argument("--tool-dll", help="与构建摘要一起指定工具入口，如 Demo.PreviewData.dll")
    data.add_argument("--submit", action="store_true", help="提交本次申请，默认仅核对")
    data.add_argument("--purpose", help="用途、证据与影响，不含凭据")
    data.add_argument("--wait", type=int, dest="timeout")
    data.set_defaults(func=cmd_db_upgrade_plan)
    for action in ("resources", "tables", "query", "execute"):
        command = db.add_parser(action)
        command.add_argument("branch", help="CDS canonical branch id")
        command.add_argument("--project", required=True, help="明确的目标项目 ID")
        if action != "resources":
            command.add_argument("resource", help="数据库资源 ID（由 db resources 返回）")
        if action == "execute":
            command.add_argument("--purpose", help="本次数据库变更的用途和预期结果")
        if action in ("query", "execute"):
            sql_input = command.add_mutually_exclusive_group(required=True)
            sql_input.add_argument("--sql-file", help="UTF-8 SQL 文件（推荐）")
            sql_input.add_argument("--sql", help="不含凭据的 SQL")
        command.set_defaults(func=cmd_db)
    for action in ("mongo-collections", "mongo-query", "mongo-memory", "mongo-write"):
        command = db.add_parser(action)
        command.add_argument("branch", help="CDS canonical branch id")
        command.add_argument("resource", help="MongoDB 资源 ID")
        command.add_argument("--project", required=True)
        if action != "mongo-memory":
            command.add_argument("--database", required=True, help="明确的目标 database")
        if action == "mongo-query":
            command.add_argument("--pages", type=int, default=1, help="按 find 的 limit 续读 1 至 10 页，默认 1 页")
            command.add_argument("--offset", type=int, default=0, help="从上次的 nextOffset 续读，默认 0")
        if action == "mongo-write":
            command.add_argument("--purpose", help="本次写入的用途和预期结果")
        if action in ("mongo-query", "mongo-write"):
            command.add_argument("--input-file", required=True, help="UTF-8 文件：只读命令或结构化写入 JSON")
        command.set_defaults(func=cmd_db)
    operator = sub.add_parser("operator", help="查询可申请的运维操作、提交申请及恢复本人回执").add_subparsers(
        dest="operator_action", required=True)
    operator.add_parser("capabilities", help="查看当前身份可申请的操作和参数").set_defaults(func=cmd_operator)
    request = operator.add_parser("request", help="提交一项明确的运维申请，不自动重试")
    request.add_argument("op_id", help="来自 operator capabilities 的操作 ID")
    request.add_argument("--purpose", help="智能体填写原因与预期结果，shell.run 必填。单行 1–300 字，不含凭据")
    request.add_argument("--args-file", required=True, help="私有 UTF-8 JSON 参数对象文件，无参数时内容为 {}")
    request.add_argument("--wait", dest="timeout", type=int, metavar="SECONDS", help="提交一次后仅查询原编号，最多等待 1 至 3600 秒")
    request.set_defaults(func=cmd_operator)
    mine = operator.add_parser("mine", help="按当前凭据恢复自己的近期回执")
    mine.add_argument("--limit", type=int, default=20, help="最近 1 至 100 笔，默认 20")
    mine.set_defaults(func=cmd_operator)
    for group, handler in ((operator, cmd_operator), (db, cmd_db)):
        for action, title in (("status", "读取本人请求的审批与执行状态"), ("wait", "限时等待原请求，仅查询，不重发")):
            item = group.add_parser(action, help=title)
            item.add_argument("request_id", help="原站点返回的请求编号")
            if action == "wait":
                item.add_argument("--timeout", type=int, default=60, help="等待秒数，1 至 3600，默认 60")
            item.set_defaults(func=handler)

    br = sub.add_parser("branch", help="分支").add_subparsers(dest="sub", required=True)
    bl = br.add_parser("list"); bl.add_argument("--project"); bl.set_defaults(func=cmd_branch_list)
    bs = br.add_parser("status"); bs.add_argument("id"); bs.set_defaults(func=cmd_branch_status)
    bd = br.add_parser("deploy"); bd.add_argument("id"); bd.add_argument("--timeout", type=int, default=300)
    bd.add_argument("--commit", help="显式按指定 commit 触发部署(40 位 SHA)")
    bd.set_defaults(func=cmd_branch_deploy)
    brb = br.add_parser("rollback", help="回滚到指定版本，未指定时选择最近一个可复用历史版本")
    brb.add_argument("id", help="CDS canonical branch id")
    brb.add_argument("--version", help="目标 DeploymentVersion id")
    brb.add_argument("--wait", action="store_true", help="等待回滚 DeploymentRun 进入终态")
    brb.add_argument("--timeout", type=int, default=300)
    brb.set_defaults(func=cmd_branch_rollback)
    bcp = br.add_parser(
        "claim-prebuilt",
        help="手动认领已成功的 CI 预构建镜像,修复 webhook 漏投导致的 ciTargetSha 落后",
    )
    bcp.add_argument("id", help="CDS canonical branch id")
    bcp.add_argument("--commit", required=True, help="已由 Branch Image 成功构建的 40 位 commit SHA")
    bcp.add_argument("--workflow-url", help="GitHub Actions run 链接(证据)")
    bcp.add_argument("--dry-run", action="store_true", help="只校验并展示将写入的 metadata")
    bcp.add_argument("--deploy", action="store_true", help="认领后立即按同一 commit 触发部署")
    bcp.add_argument("--timeout", type=int, default=300, help="--deploy 时等待部署完成的秒数")
    bcp.set_defaults(func=cmd_branch_claim_prebuilt)
    blg = br.add_parser("logs"); blg.add_argument("id"); blg.add_argument("--profile", required=True)
    blg.add_argument("--task", action="store_true", help="按当前预览容器申请 30 分钟脱敏日志，已有读取权限时无需使用")
    blg.add_argument("--project")
    _add_task_options(blg)
    blg.add_argument("--tail", type=int, default=100); blg.set_defaults(func=cmd_branch_logs)
    be = br.add_parser("exec"); be.add_argument("id"); be.add_argument("--profile", required=True)
    be.add_argument("command"); be.add_argument("--timeout", type=int, default=30)
    be.set_defaults(func=cmd_branch_exec)
    bh = br.add_parser("history"); bh.add_argument("id"); bh.add_argument("--limit", type=int, default=1)
    bh.set_defaults(func=cmd_branch_history)
    bp = br.add_parser("preview-url",
                       help="打印分支真实预览地址(来自 /api/branches 的 previewUrl/previewUrls)")
    bp.add_argument("id", help="CDS canonical branch id (非裸 git 分支名)")
    bp.set_defaults(func=cmd_branch_preview_url)
    bc = br.add_parser("create",
                       help="显式创建分支(--project + --branch)。"
                            "API body 字段是 projectId,这里用 --project 抹平。")
    bc.add_argument("--project", help="projectId(或读 CDS_PROJECT_ID)")
    bc.add_argument("--branch", required=True, help="git 分支名(必填)")
    bc.add_argument("--from", dest="from_branch", metavar="SOURCE_BRANCH_ID",
                    help="从来源分支快照拷贝分支级配置(profileOverrides+extraProfiles,"
                         "拷贝后各自独立,写派生溯源指针)")
    bc.set_defaults(func=cmd_branch_create)
    bsm = br.add_parser("set-mode",
                        help="设置单分支的部署模式覆盖(activeDeployMode)。"
                             "如把某预览分支的 web 改成 dev 模式。")
    bsm.add_argument("id", help="CDS canonical branch id")
    bsm.add_argument("profile", help="构建配置 id(profileId)")
    bsm.add_argument("mode", help="部署模式名(须存在于该 profile 的 deployModes)")
    bsm.set_defaults(func=cmd_branch_set_mode)

    bx = br.add_parser(
        "extra-services",
        help="分支级临时额外服务(只作用于本分支,如临时接 Nacos;删分支即消失)",
    ).add_subparsers(dest="sub2", required=True)
    bxl = bx.add_parser("list", help="列出分支的临时额外服务(env 已脱敏)")
    bxl.add_argument("id", help="CDS canonical branch id")
    bxl.set_defaults(func=cmd_branch_extra_list)
    bxs = bx.add_parser("set", help="声明/更新一个额外服务(--id + 字段),或 --file 整体替换")
    bxs.add_argument("id", help="CDS canonical branch id")
    bxs.add_argument("--id", dest="service_id", help="额外服务 id(字母/数字开头,可含 - _)")
    bxs.add_argument("--image", help="镜像引用,如 nacos/nacos-server:v2.3.2")
    bxs.add_argument("--port", type=int, help="容器端口,如 8848")
    bxs.add_argument("--command", help="启动命令(镜像默认 CMD 够用则省略)")
    bxs.add_argument("--work-dir", help="宿主机相对路径挂载(纯镜像服务省略)")
    bxs.add_argument("--container-work-dir", help="容器内工作目录(绝对路径)")
    bxs.add_argument("--entrypoint", help="入口覆盖(单 token;空串=清空镜像 ENTRYPOINT)")
    bxs.add_argument("--db-scope", choices=["shared", "per-branch"],
                     help="数据库隔离档位(per-branch=DB 名追加分支后缀)")
    bxs.add_argument("--subdomain", help="命名子域(单 DNS label;空串=清空命名 URL)")
    bxs.add_argument("--env", action="append", metavar="KEY=VALUE",
                     help="环境变量,可重复;服务端按 key 合并,不会丢未提及的旧值")
    bxs.add_argument("--depends-on", action="append", metavar="SERVICE_ID",
                     help="启动依赖,可重复")
    bxs.add_argument("--path-prefix", action="append", metavar="PREFIX",
                     help="路由前缀,可重复(如 /nacos)")
    bxs.add_argument("--file", help="JSON 文件整体替换(数组或 {extraProfiles:[...]})")
    bxs.add_argument("--redeploy", action="store_true",
                     help="落库后立即触发分支重部署,让容器真正起来")
    bxs.set_defaults(func=cmd_branch_extra_set)
    bxr = bx.add_parser("remove", help="移除一个额外服务(--redeploy 才会真正下掉在跑容器)")
    bxr.add_argument("id", help="CDS canonical branch id")
    bxr.add_argument("service_id", help="要移除的额外服务 id")
    bxr.add_argument("--redeploy", action="store_true", help="移除后立即重部署下掉容器")
    bxr.set_defaults(func=cmd_branch_extra_remove)

    dr = sub.add_parser(
        "deployment-run",
        help="部署运行事实账本:列出、查看、等待终态",
    ).add_subparsers(dest="sub", required=True)
    drl = dr.add_parser("list", help="列出 DeploymentRun")
    drl.add_argument("--project", help="projectId(或读 CDS_PROJECT_ID)")
    drl.add_argument("--branch", help="CDS canonical branch id")
    drl.add_argument("--status", choices=[
        "pending", "queued", "preparing", "building", "starting",
        "verifying", "running", "failed", "cancelled",
    ])
    drl.add_argument("--limit", type=int, default=20)
    drl.set_defaults(func=cmd_deployment_run_list)
    drs = dr.add_parser("show", help="查看完整 DeploymentRun 快照和事件")
    drs.add_argument("id", help="runId")
    drs.set_defaults(func=cmd_deployment_run_show)
    drw = dr.add_parser("wait", help="等待 DeploymentRun 进入终态")
    drw.add_argument("id", help="runId")
    drw.add_argument("--timeout", type=int, default=300)
    drw.set_defaults(func=cmd_deployment_run_wait)
    drd = dr.add_parser("diagnose", help="读取结构化根因；--ai 经 AI Gateway 流式解释")
    drd.add_argument("id", help="runId")
    drd.add_argument("--ai", action="store_true", help="请求 AI Gateway 解释结构化事实")
    drd.add_argument("--timeout", type=int, default=60)
    drd.set_defaults(func=cmd_deployment_run_diagnose)

    dv = sub.add_parser(
        "deployment-version",
        help="不可变部署版本:列出、查看、重新部署",
    ).add_subparsers(dest="sub", required=True)
    dvl = dv.add_parser("list", help="列出 DeploymentVersion")
    dvl.add_argument("--project", help="projectId(或读 CDS_PROJECT_ID)")
    dvl.add_argument("--branch", help="CDS canonical branch id")
    dvl.add_argument("--commit", help="commit SHA")
    dvl.set_defaults(func=cmd_deployment_version_list)
    dvs = dv.add_parser("show", help="查看完整 DeploymentVersion")
    dvs.add_argument("id", help="versionId")
    dvs.set_defaults(func=cmd_deployment_version_show)
    dvd = dv.add_parser("deploy", help="重新部署一个可复用 DeploymentVersion")
    dvd.add_argument("id", help="versionId")
    dvd.add_argument("--branch", help="兼容参数；版本已绑定原分支")
    dvd.add_argument("--wait", action="store_true", help="等待 DeploymentRun 进入终态")
    dvd.add_argument("--timeout", type=int, default=300)
    dvd.set_defaults(func=cmd_deployment_version_deploy)

    mon = sub.add_parser(
        "monitor",
        help="功能监控: 一句话加一条带判据的监控（先试跑再登记）/ 列表 / 历史观测",
    ).add_subparsers(dest="sub", required=True)

    mona = mon.add_parser(
        "add",
        help="加一条功能监控。先试跑，通过了才登记——跑不通就不写进去，避免一加就红",
    )
    mona.add_argument("--name", help="展示名；留空由服务端按地址派生")
    mona.add_argument("--url", required=True, help="要打的业务端点（必须是本项目分支的预览地址）")
    mona.add_argument("--method", default="POST", choices=["GET", "POST"], help="请求方法，默认 POST")
    mona.add_argument(
        "--assert", dest="assert_", action="append", metavar="PATH:OP[:VALUE]",
        help="判据，可重复。OP ∈ eq/ne/lt/lte/gt/gte/exists/absent。"
             "例：image.height:eq:1024。路径与期望值都可以带冒号——"
             "health+json 的 check 键按规范就是「组件:度量」，写成 "
             "checks.serving:requests.0.observedValue:gt:0（数组下标用 .0，不是 [0]）",
    )
    mona.add_argument(
        "--body",
        help='请求体 JSON。可用 {{randomPrompt}} 占位，每次探测换一条随机提示词——'
             '固定提示词会被上游缓存，跑一万次也证明不了链路今天还活着',
    )
    mona.add_argument("--artifact-path", help="产物地址在响应里的路径，如 image.url；配了详情页才有画廊")
    mona.add_argument("--interval", type=int, help="探测间隔（秒），常设轻探针建议 21600（6 小时）")
    mona.add_argument("--timeout-ms", type=int, help="单次超时（毫秒）；生成类接口给足，别用默认值卡它")
    mona.add_argument("--project", help="项目 id（缺省读 CDS_PROJECT_ID）")
    mona.add_argument(
        "--environment", choices=["production", "staging", "other"],
        help="这条监控盯的是哪个环境，默认 production。第一屏按环境把同一条业务并排摆，"
             "只有一个环境红时问题就在那个环境的配置。"
             "地址指着分支预览时服务端会覆盖成 preview——那是结构性事实，声明改不了它",
    )
    mona.add_argument(
        "--observe-mode", choices=["active", "passive"], default=None,
        help="active（默认）自己发一次真请求；passive 读被监控方统计好的真实流量窗口。"
             "两种绿含义不同：主动绿 = 刚亲自跑通过；被动绿 = 最近没人用坏（前提是真有人用）",
    )
    mona.add_argument(
        "--sample-count-path",
        help="被动观测必填：样本量（窗口内真实调用次数）在响应里的字段路径。"
             "0 样本时界面判「绿灯不作数」，不判正常",
    )
    mona.add_argument("--dry-run", action="store_true", help="只试跑、不登记")
    mona.set_defaults(func=cmd_monitor_add)

    monl = mon.add_parser("list", help="列出监控")
    monl.add_argument("--functional-only", action="store_true", help="只看功能监控")
    monl.set_defaults(func=cmd_monitor_list)

    monh = mon.add_parser("notifications", help="通知发送历史与按目标、通道、小时统计（管理员）")
    monh.add_argument("--hours", type=int, choices=[1, 24, 168], default=24)
    monh.set_defaults(func=cmd_monitor_notifications)
    moni = mon.add_parser("identity", help="查看通知身份；--file 从私有 JSON 文件更新（管理员）")
    moni.add_argument("--file", help="实例身份配置文件，真实配置不得提交 Git")
    moni.set_defaults(func=cmd_monitor_identity)
    monp = mon.add_parser("incident-page", help="从私有文件更新现有通道的独立故障入口（管理员）")
    monp.add_argument("--file", required=True, help="含 channelId 与 incidentPageUrl 的私有 JSON，不得提交 Git")
    monp.set_defaults(func=cmd_monitor_incident_page)
    mono = mon.add_parser("observations", help="看一条功能监控的历史观测证据（判据逐条、产物地址）")
    mono.add_argument("id")
    mono.set_defaults(func=cmd_monitor_observations)

    sch = sub.add_parser("schedule", help="任务调度: 口令创建 / 测试动作 / 列表 / 手动执行").add_subparsers(dest="sub", required=True)
    sp = sch.add_parser("parse", help="解析口令,不请求 CDS")
    sp.add_argument("prompt", nargs="+", help="例如: 每天 02:00 调用 POST /api/jobs/sync")
    sp.add_argument("--project", help="projectId(可选,或读 CDS_PROJECT_ID)")
    sp.add_argument("--name", help="任务名称")
    sp.add_argument("--description", help="任务描述")
    sp.add_argument("--timeout", type=int, default=300, help="动作超时秒数")
    sp.add_argument("--retry", type=int, default=0, help="失败重试次数")
    sp.add_argument("--disabled", action="store_true", help="创建为禁用状态")
    sp.set_defaults(func=cmd_schedule_parse)

    st = sch.add_parser("test", help="按口令解析动作并调用 /check-target 检测,不创建任务")
    st.add_argument("prompt", nargs="+")
    st.add_argument("--project", help="projectId(或读 CDS_PROJECT_ID)")
    st.add_argument("--name", help="任务名称")
    st.add_argument("--description", help="任务描述")
    st.add_argument("--timeout", type=int, default=300, help="动作超时秒数")
    st.add_argument("--retry", type=int, default=0, help="失败重试次数")
    st.add_argument("--disabled", action="store_true", help="按禁用任务解析")
    st.set_defaults(func=cmd_schedule_test)

    scj = sch.add_parser("create", help="按口令创建任务；加 --test 会先检测动作")
    scj.add_argument("prompt", nargs="+")
    scj.add_argument("--project", help="projectId(或读 CDS_PROJECT_ID)")
    scj.add_argument("--name", help="任务名称")
    scj.add_argument("--description", help="任务描述")
    scj.add_argument("--timeout", type=int, default=300, help="动作超时秒数")
    scj.add_argument("--retry", type=int, default=0, help="失败重试次数")
    scj.add_argument("--disabled", action="store_true", help="创建为禁用状态")
    scj.add_argument("--test", action="store_true", help="创建前先检测所有动作")
    scj.set_defaults(func=cmd_schedule_create)

    sl = sch.add_parser("list", help="列出任务调度")
    sl.add_argument("--project", help="projectId(或读 CDS_PROJECT_ID)")
    sl.set_defaults(func=cmd_schedule_list)
    sr = sch.add_parser("run", help="手动执行任务")
    sr.add_argument("id", help="scheduledJobId")
    sr.add_argument("--timeout", type=int, default=3700, help="CLI 等待任务执行完成的 HTTP 超时秒数")
    sr.set_defaults(func=cmd_schedule_run)
    sd = sch.add_parser("delete", help="删除任务")
    sd.add_argument("id", help="scheduledJobId")
    sd.set_defaults(func=cmd_schedule_delete)

    # 代码审查：异步任务与已有报告上传，共用 CDS 项目级鉴权。
    review = sub.add_parser("code-review", help="代码审查：ZIP/GitHub/CDS 分支提交、任务、邮件重试、报告上传").add_subparsers(dest="sub", required=True)
    review_submit = review.add_parser("submit", help="提交源码审查，默认归档 CDS；--email 额外发送邮件")
    review_source = review_submit.add_mutually_exclusive_group(required=True)
    review_source.add_argument("--zip-file", help="本地 ZIP 文件路径")
    review_source.add_argument("--github", help="GitHub 仓库 HTTPS 地址")
    review_source.add_argument("--branch-id", help="当前项目的 CDS 分支 ID，使用 list --include-branches 查询")
    review_submit.add_argument("--project"); review_submit.add_argument("--ref")
    review_submit.add_argument("--title"); review_submit.add_argument("--email")
    review_submit.add_argument("--exclude", action="append", default=[], help="排除目录或模式，可重复")
    review_submit.add_argument("--idempotency-key", help="重试同一次提交时复用的幂等键")
    review_submit.add_argument('--user-key-env', help='从本地环境变量读取用户 Key，不接受明文参数')
    review_submit.add_argument('--provider', choices=['openai', 'anthropic', 'openrouter', 'deepseek'])
    review_submit.add_argument('--model', help='用户 Key 的模型名称')
    review_submit.add_argument('--token-limit', type=int, default=200000, help='任务保守 Token 保护额度')
    review_submit.set_defaults(func=cmd_code_review_submit)
    review_list = review.add_parser("list", help="列出当前项目的任务及报告")
    review_list.add_argument("--project"); review_list.set_defaults(func=cmd_code_review_list)
    review_list.add_argument("--include-branches", action="store_true", help="附带当前项目可审查的 CDS 分支 ID 与名称")
    for action, help_text in (("show", "查询进度和结果"), ("usage", "查询用户 Key 用量"), ("cancel", "取消任务"), ("retry", "重试失败任务"), ("mail-retry", "只重试邮件投递")):
        review_task = review.add_parser(action, help=help_text)
        review_task.add_argument("id"); review_task.add_argument("--project")
        if action == "show":
            review_task.add_argument("--results", action="store_true", help="读取已保存的问题、真实覆盖和报告链接，不执行分析")
            review_task.add_argument("--offset", type=int, default=0)
            review_task.add_argument("--limit", type=int, default=50)
            review_task.add_argument("--severity", choices=["critical", "high", "medium", "low", "info"])
        review_task.set_defaults(func=cmd_code_review_task)
    review_upload = review.add_parser("upload-report", help="将已有 HTML/Markdown 报告归档为代码审查报告")
    review_upload.add_argument("--file", required=True); review_upload.add_argument("--title", required=True)
    review_upload.add_argument("--project"); review_upload.add_argument("--idempotency-key")
    review_upload.set_defaults(func=cmd_code_review_upload_report)

    _register_acceptance_parser(sub)
    _register_dts_parser(sub)
    _register_planning_parser(sub)
    _register_design_parser(sub)

    # 验收报告(CDS 自托管 HTML/Markdown,登录态门控,可按项目/文件夹归类)
    rep = sub.add_parser("report", help="验收报告:列出/查看/创建/删除/直达深链").add_subparsers(dest="sub", required=True)
    rl = rep.add_parser("list", help="列出报告(可 --project / --folder 过滤)")
    rl.add_argument("--project"); rl.add_argument("--folder", help="folderId,或 'none' 仅未归类")
    rl.set_defaults(func=cmd_report_list)
    rg = rep.add_parser("get"); rg.add_argument("id"); rg.set_defaults(func=cmd_report_get)
    rc = rep.add_parser("create", help="创建报告(--html-file 自包含 HTML,截图内联 base64)")
    rc.add_argument("--title", required=True)
    rc.add_argument("--html-file", help="报告 HTML/MD 文件路径")
    rc.add_argument("--content", help="直接给正文(与 --html-file 二选一)")
    rc.add_argument("--format", choices=["html", "md"], help="默认按文件名/html 推断")
    rc.add_argument("--project"); rc.add_argument("--folder")
    rc.add_argument("--folder-path", help="项目下嵌套文件夹路径('/'分隔,如 视觉创作/2026-06-22);"
                    "带项目 key 提交时 CDS 自动 find-or-create 这条链。与 --folder 二选一")
    # 验收元数据 + E1 部署上下文(看板/跨系统/PR 回写)
    rc.add_argument("--verdict", choices=["pass", "conditional", "fail"], help="验收结论")
    rc.add_argument("--tier", help="验收档位(如 'P0 冒烟' / '视觉回归')")
    rc.add_argument("--branch", help="被验收分支名(E1 部署上下文)")
    rc.add_argument("--branch-id", help="关联 CDS 分支 ID(可从中自动补全分支名/commit)")
    rc.add_argument("--commit", help="被验收 commit SHA(E1 部署上下文)")
    rc.add_argument("--pr", type=int, help="关联 PR 编号(E1,便于 E4 回写)")
    rc.add_argument("--deploy-mode", help="部署模式(fast/source/preview)")
    rc.add_argument("--source-id", help="结构化验收任务或其他权威来源编号")
    rc.add_argument("--defects", help="缺陷计数,JSON('{\"p0\":0,\"p1\":2}')或 'p0=0,p1=2'")
    rc.set_defaults(func=cmd_report_create)
    rd = rep.add_parser("delete"); rd.add_argument("id"); rd.set_defaults(func=cmd_report_delete)
    rk = rep.add_parser("deeplink", help="打印某报告的应用内直达深链")
    rk.add_argument("id"); rk.set_defaults(func=cmd_report_deeplink)

    rf = sub.add_parser("report-folder", help="验收报告文件夹:列出/新建/重命名/删除").add_subparsers(dest="sub", required=True)
    rfl = rf.add_parser("list"); rfl.add_argument("--project"); rfl.set_defaults(func=cmd_report_folder_list)
    rfc = rf.add_parser("create"); rfc.add_argument("--name", required=True); rfc.add_argument("--project")
    rfc.add_argument("--parent", help="父文件夹 ID(嵌套子文件夹;省略=根级)")
    rfc.set_defaults(func=cmd_report_folder_create)
    rfr = rf.add_parser("rename"); rfr.add_argument("id"); rfr.add_argument("--name", required=True)
    rfr.set_defaults(func=cmd_report_folder_rename)
    rfd = rf.add_parser("delete"); rfd.add_argument("id"); rfd.set_defaults(func=cmd_report_folder_delete)

    # MAP-KBTP peer-sync 管理(让 MAP 等系统按知识库开放协议拉取 CDS 验收报告)
    peer = sub.add_parser("peer", help="peer-sync 配对:生成配对码 / 列举撤销节点").add_subparsers(dest="sub", required=True)
    ppc = peer.add_parser("pairing-code", help="生成一次性配对码(交给 MAP 同步中心)")
    ppc.add_argument("--name", help="备注:这把码发给谁"); ppc.set_defaults(func=cmd_peer_pairing_code)
    pnl = peer.add_parser("nodes", help="列出已配对节点"); pnl.set_defaults(func=cmd_peer_nodes)
    pnr = peer.add_parser("revoke", help="撤销一个已配对节点"); pnr.add_argument("id")
    pnr.set_defaults(func=cmd_peer_node_revoke)

    prof = sub.add_parser(
        "profile",
        help="构建配置:就绪超时(探活) / 部署模式。AI 用 key 直接设,不依赖 dashboard。",
    ).add_subparsers(dest="sub", required=True)
    pfl = prof.add_parser("list", help="列出构建配置 + 当前部署模式 + 就绪超时")
    pfl.add_argument("--project", help="projectId(或读 CDS_PROJECT_ID)")
    pfl.set_defaults(func=cmd_profile_list)
    pfdm = prof.add_parser("deploy-mode", help="切换 profile 的激活部署模式")
    pfdm.add_argument("id", help="构建配置 id(profileId)")
    pfdm.add_argument("mode", nargs="?", help="部署模式名(须存在于 deployModes)")
    pfdm.add_argument("--reset", action="store_true", help="恢复默认(清空 activeDeployMode)")
    pfdm.set_defaults(func=cmd_profile_deploy_mode)
    pfr = prof.add_parser(
        "readiness",
        help="设置就绪探测(探活):超时 / 间隔 / 路径 / 是否跳过 HTTP。GET-合并-PUT 保留未改字段。",
    )
    pfr.add_argument("id", help="构建配置 id(profileId)")
    pfr.add_argument("--timeout", type=int, default=None, help="就绪最长等待秒数(timeoutSeconds)")
    pfr.add_argument("--interval", type=int, default=None, help="探测间隔秒数(intervalSeconds)")
    pfr.add_argument("--path", default=None, help="HTTP 探测路径(如 /health)")
    pfr_http = pfr.add_mutually_exclusive_group()
    pfr_http.add_argument("--no-http", dest="no_http", action="store_const", const=True,
                          default=None, help="跳过 HTTP 探测只做 TCP(后台 worker 用)")
    pfr_http.add_argument("--http", dest="no_http", action="store_const", const=False,
                          help="恢复 HTTP 探测(撤销 --no-http)")
    pfr.add_argument("--project", help="projectId(或读 CDS_PROJECT_ID),用于按 id 定位 profile")
    pfr.set_defaults(func=cmd_profile_readiness)

    env = sub.add_parser("env", help="环境变量").add_subparsers(dest="sub", required=True)
    eg = env.add_parser("get")
    eg.add_argument("--scope")
    eg.add_argument("--metadata-only", action="store_true", help="只返回键名和元数据，不输出变量值")
    eg.set_defaults(func=cmd_env_get)
    es = env.add_parser(
        "set",
        help="设置 env 单键。支持 KEY=VALUE 位置参数,或 --key/--value 组合(value 含 = 时用后者)",
    )
    es.add_argument("kv", nargs="?", help="KEY=VALUE(经典形式,可选)")
    es.add_argument("--key", help="键名(--value 配合)")
    value_source = es.add_mutually_exclusive_group()
    value_source.add_argument("--value", help="键值(--key 配合,允许空字符串)")
    value_source.add_argument("--value-stdin", action="store_true", help="从标准输入读取值，避免密钥出现在命令行与进程列表")
    es.add_argument("--scope")
    es.set_defaults(func=cmd_env_set)

    slf = sub.add_parser("self", help="CDS 自身").add_subparsers(dest="sub", required=True)
    slf.add_parser("status", help="读取 CDS Self 当前版本与运行状态").set_defaults(func=cmd_self_status)
    slf.add_parser("branches").set_defaults(func=cmd_self_branches)
    su = slf.add_parser("update"); su.add_argument("--branch")
    su.add_argument(
        "--transition-intent",
        choices=("release", "rollback"),
        help="仅非快进控制面切换使用；普通更新和重启不要传",
    )
    su.add_argument(
        "--expected-from-sha",
        help="非快进切换的当前 CDS SHA 乐观锁，先从 /api/self-status 获取",
    )
    su.add_argument(
        "--reason",
        help="非快进 release/rollback 的审计原因（8-300 字符）",
    )
    su.add_argument("--no-wait", action="store_true", help="不等 CDS 重启")
    su.set_defaults(func=cmd_self_update)
    sr = slf.add_parser("restart", help="只重启当前精确 SHA，不拉取或切换代码")
    sr.add_argument("--no-wait", action="store_true", help="不等 CDS 重启")
    sr.set_defaults(func=cmd_self_restart)

    gk = sub.add_parser("global-key", help="全局通行证").add_subparsers(dest="sub", required=True)
    gk.add_parser("list").set_defaults(func=cmd_global_key_list)
    gkc = gk.add_parser("create"); gkc.add_argument("--label"); gkc.set_defaults(func=cmd_global_key_create)

    kc = sub.add_parser("key", help="项目级 Agent Key").add_subparsers(dest="sub", required=True)
    kl = kc.add_parser("list"); kl.add_argument("--project"); kl.set_defaults(func=cmd_key_list)

    dg = sub.add_parser("diagnose", help="一键诊断分支"); dg.add_argument("id")
    dg.add_argument("--tail", type=int, default=80)
    dg.add_argument("--max-profiles", type=int, default=4)
    dg.set_defaults(func=cmd_diagnose)

    # ── 新增：init / scan / smoke / help-me-check / deploy ──
    ini = sub.add_parser("init", help="首次安全接入向导（默认页面批准，不写全局环境变量）")
    ini.add_argument("--yes", action="store_true", help="把当前进程凭据迁移到项目本地配置（CI 用）")
    ini.add_argument("--legacy-env", action="store_true", help="兼容旧版：写入 ~/.cdsrc")
    ini.set_defaults(func=cmd_init)

    con = sub.add_parser("connect", help="免密发起页面授权并连接当前项目")
    con.add_argument("--host", help="CDS 地址，例如 https://cds.miduo.org")
    con.add_argument("--from-repository", action="store_true", help="仅匹配当前仓库和本人项目，保存到用户目录；已有项目可用 --project 锁定")
    con_target = con.add_mutually_exclusive_group(required=True)
    con_target.add_argument("--project", help="连接已有项目 ID")
    con_target.add_argument("--recover", action="store_true", help="身份和连接都丢失时，从原仓库自动发起恢复，无需填写项目ID")
    con_target.add_argument("--new-project", action="store_true", help="申请一次性创建项目权限")
    con.add_argument("--create-project", metavar="NAME",
                     help="批准后立刻用一次性授权创建该项目并换成项目级授权（与 --new-project 搭配，一条命令走完接入全链路）")
    con.add_argument("--git-url", help="随 --create-project 一起给新项目绑定的 Git 仓库地址（可选）")
    con.add_argument("--slug", help="随 --create-project 一起指定 slug（可选，默认后端从名称推导）")
    con.add_argument("--agent", default="Agent", help="接入页面显示的 Agent 名称")
    con.add_argument("--purpose", help="让审批人了解此次任务、影响对象和申请理由，不含凭据")
    con.add_argument("--user-id", help="期望接入的 CDS 用户 ID，仍由本人登录确认")
    continuation = con.add_mutually_exclusive_group()
    continuation.add_argument("--collaboration", action="store_true", help="在原设备上补充确认当前项目的协作范围，保留原 Key")
    continuation.add_argument("--reconnect", action="store_true", help="原设备已断开且本人明确要求重连时，登录原账号确认新连接")
    con.add_argument("--device-name", help="设备显示名称，例如 办公笔记本。留空自动区分本次连接")
    con.add_argument("--device-code", action="store_true", help="CLI 与浏览器不在同一台设备时使用确认码")
    con.add_argument("--design-access", choices=("read", "feedback", "publish"), help="申请所选范围的设计权限")
    con.add_argument("--timeout", type=int, default=300, help="等待批准秒数（默认 300）")
    con.add_argument("--interval", type=int, default=2, help="轮询间隔秒数（默认 2）")
    con.set_defaults(func=cmd_connect)

    pf = sub.add_parser("preflight", help="接入前置检查：CDS_HOST 连通 / 认证 / reposBase 配置")
    pf.set_defaults(func=cmd_preflight)

    onb = sub.add_parser(
        "onboard",
        help="一键 onboard:preflight + create + clone + 提示 required env keys",
    )
    onb.add_argument("git_url", help="Git 仓库 URL(必填)")
    onb.add_argument("--name", help="项目显示名(默认从 URL 推断)")
    onb.add_argument("--slug", help="项目 slug(默认从 URL 推断)")
    onb.add_argument("--description", help="项目简述")
    onb.set_defaults(func=cmd_onboard)

    imp = sub.add_parser("import", help="将已有 compose 文件直接提交到 CDS（不重新扫描）")
    imp.add_argument("--project", required=True, metavar="projectId", help="目标项目 ID")
    imp.add_argument("--compose", required=True, metavar="FILE", help="compose 文件路径（支持自定义文件名）")
    imp.set_defaults(func=cmd_import)

    # ── pending-import 状态查询（issue #553）──────────────────────────
    ist = sub.add_parser("import-status",
                         help="查询单个 pending-import 状态")
    ist.add_argument("id", nargs="?", help="importId")
    ist.set_defaults(func=cmd_import_status)

    iwt = sub.add_parser("import-wait",
                         help="阻塞等待 pending-import 进入终态")
    iwt.add_argument("id", nargs="?", help="importId")
    iwt.add_argument("--timeout", type=int, default=600,
                     help="最长等待秒数（默认 600）")
    iwt.add_argument("--interval", type=int, default=3,
                     help="轮询间隔秒数（默认 3）")
    iwt.set_defaults(func=cmd_import_wait)

    pim = sub.add_parser("project-imports",
                         help="列出某项目的 pending-import 记录")
    pim.add_argument("--project", required=True, metavar="projectId")
    pim.add_argument("--status", default="pending",
                     help="过滤状态：pending(默认)/all/approved/rejected/applied/failed")
    pim.set_defaults(func=cmd_project_imports)

    sc = sub.add_parser("scan", help="扫描本地项目 → compose YAML")
    sc.add_argument("path", nargs="?", default=".")
    sc.add_argument("--signals-only", action="store_true",
                    help="只读源码与 Compose，只输出启动依赖类别和扫描范围，不输出路径、YAML 或配置值")
    sc.add_argument("--apply-to-cds", metavar="projectId",
                    help="扫描后 POST 到 CDS pending-import")
    sc.add_argument("--output", "-o", help="YAML 写入文件（默认 stdout）")
    sc.add_argument("--force-rescan", action="store_true",
                    help="跳过根目录 cds-compose.yml 缓存，强制重新扫描")
    sc.set_defaults(func=cmd_scan)

    vf = sub.add_parser("verify", help="校验 cds-compose 文件(部署前预检 + 评分 + 自愈,SSOT: spec.cds.compose-contract.md)")
    vf.add_argument("path", nargs="?", default=".", help="项目根目录或 compose 文件路径,默认当前目录")
    vf.add_argument("--min-score", type=int, metavar="N",
                    help="评分 < N 时 exit 1(垃圾 compose 质量门禁,0-100)")
    vf.add_argument("--fix", action="store_true",
                    help="输出自愈修补(diff + 建议),默认不落盘")
    vf.add_argument("--write", action="store_true",
                    help="配合 --fix:把可自动修复的改动写回文件(先备份 .bak)")
    vf.add_argument("--no-server-lint", action="store_true",
                    help="跳过 CDS 后端的拓扑体检（默认走 POST /api/compose/lint；未连接 CDS 时自动跳过并注明）")
    vf.set_defaults(func=cmd_verify)

    tp = sub.add_parser("topology", help="打印分支的服务关系树与拓扑体检（与运行画布同源，零参数时解析当前 git 分支）")
    tp.add_argument("id", nargs="?", help="CDS 分支 id（缺省用当前 git 分支解析）")
    tp.set_defaults(func=cmd_topology)

    sm = sub.add_parser("smoke", help="分层冒烟（L1+L2+L3）")
    sm.add_argument("id", help="branchId")
    sm.set_defaults(func=cmd_smoke)

    account = sub.add_parser("account", help="提交及回读已授权项目范围的账号操作提案").add_subparsers(dest="account_action", required=True)
    propose = account.add_parser("propose", help="登记待系统管理员逐次确认的请求")
    propose.add_argument("action", choices=["reset-password", "disable-user", "revoke-sessions"])
    propose.add_argument("--target", required=True, help="当前授权项目中成员的 CDS 账号编号")
    propose.add_argument("--reason", required=True, help="变更原因，不包含任何凭据")
    propose.set_defaults(func=cmd_account_proposal)
    receipt = account.add_parser("receipt", help="回读由当前设备发起的提案")
    receipt.add_argument("request_id", help="服务端申请编号")
    receipt.set_defaults(func=cmd_account_proposal)

    ident = sub.add_parser("identity", help="身份层：用户级凭证 / 我是谁 / 凭据自愈").add_subparsers(dest="sub", required=True)
    isave = ident.add_parser("save", help="保存用户级凭证到用户目录（跟着人走，不跟着仓库走）")
    # 明文**不走命令行参数**：argv 对同机任何进程可见，还会留在 shell 历史里。
    # 默认从 stdin 读（管道）或交互式隐藏输入；--credential 保留只为兼容既有脚本，
    # 用到时会明确警告一次。
    isave.add_argument("--credential", default="", help="（不推荐）直接给明文；会进 argv 与 shell 历史，改用 stdin 或交互输入")
    isave.add_argument("--host", default="", help="CDS 主机（默认读 CDS_HOST）")
    isave.set_defaults(func=cmd_identity_save)
    iwho = ident.add_parser("whoami", help="我是谁 / 我对哪些项目有授权")
    iwho.set_defaults(func=cmd_identity_whoami)
    iheal = ident.add_parser("heal", help="凭据丢了就自己补回来（挪目录 / 换机器 / 新 clone 后用）")
    iheal.add_argument("--project", default="", help="项目 id（默认按 git 仓库反查）")
    iheal.set_defaults(func=cmd_identity_heal)

    pu = sub.add_parser(
        "preview-url",
        help="打印当前分支在 CDS 实际发布的全部预览 URL"
             "（零参数，只读 /api/branches 的 previewUrl/previewUrls）",
    )
    pu.add_argument("--changed-since", default="",
                    help="按「相对该 ref 的改动」收窄到被波及的项目（如 origin/main）；不给则列出全部可见项目的入口")
    pu.set_defaults(func=cmd_preview_url)

    bid = sub.add_parser(
        "branch-id",
        help="打印当前 git 分支对应的 CDS canonical id（零参数，多项目 CDS 必备）",
    )
    bid.set_defaults(func=cmd_branch_id)

    hc = sub.add_parser("help-me-check", help="diagnose + 根因分析 + 修复建议")
    hc.add_argument("id", help="branchId")
    hc.set_defaults(func=cmd_help_me_check)

    dp = sub.add_parser("deploy", help="完整流水线（push + pull + deploy + ready + smoke）")
    dp.add_argument("--timeout", type=int, default=300)
    dp.add_argument("--no-smoke", action="store_true")
    dp.set_defaults(func=cmd_deploy)

    # ── 技能自身生命周期 ──
    ver = sub.add_parser("version", help="显示本地 VERSION + 对比服务端最新版")
    ver.set_defaults(func=cmd_version)

    up = sub.add_parser("update", help="从 CDS 下载最新技能包原地替换自己")
    up.set_defaults(func=cmd_update)

    sy = sub.add_parser("sync-from-cds",
                        help="维护者：扫 CDS routes 对比 CLI+docs 找漂移（不改文件）")
    sy.add_argument("--routes-dir", help="CDS routes 目录路径（默认从 git root 推断）")
    sy.add_argument("--quiet", action="store_true", help="静默扫描，不打 stderr 提示")
    sy.set_defaults(func=cmd_sync_from_cds)

    return p


def _read_secret_stdin_or_prompt(prompt: str) -> str:
    """读一段不该出现在 argv 里的秘密。

    管道进来（`echo ... | cdscli identity save`）就读 stdin；交互式终端就用
    getpass 隐藏回显。两条路都不经过命令行参数，也就不进 shell 历史、不被
    同机的 `ps` 看见。
    """
    if not sys.stdin.isatty():
        return sys.stdin.readline().strip()
    try:
        import getpass
        return getpass.getpass(prompt).strip()
    except (EOFError, KeyboardInterrupt):
        return ""


def cmd_identity_save(args: argparse.Namespace) -> None:
    """把一张用户级凭证存进用户目录（跟着人走，不跟着仓库走）。"""
    host = str(getattr(args, "host", "") or os.environ.get("CDS_HOST", "")).strip()
    if not host:
        die("--host 必填（或先 export CDS_HOST）", code=1)
        return
    credential = str(getattr(args, "credential", "") or "").strip()
    if credential:
        # 兼容既有脚本，但要说清代价：这条路径已经把明文写进 argv 和 shell 历史了。
        print("[warn] --credential 会把明文留在 argv 与 shell 历史里；"
              "改用 `... | cdscli identity save` 或不带参数交互输入。", file=sys.stderr)
    else:
        credential = _read_secret_stdin_or_prompt("粘贴用户级凭证（cdsu_，输入不回显）：")
    if not credential.startswith("cdsu_"):
        die("用户级凭证应以 cdsu_ 开头；在 CDS 系统设置「权限总览」里签发", code=1)
        return
    path = save_user_credential(host, credential)
    ok({"host": host, "path": path}, note=f"用户级凭证已保存到 {path}（0600，不进仓库）")


def cmd_account_proposal(args: argparse.Namespace) -> None:
    credential = _load_user_credential(_cds_base())
    if not credential.startswith("cdsu_"):
        die("当前实例暂无设备授权。请通过 CDS 设备接入，获得账号提案权限。", code=2)
        return
    if args.account_action == "propose":
        method, endpoint = "POST", "/api/auth/account-proposals"
        body = {"action": args.action, "targetId": args.target.strip(), "reason": args.reason.strip()}
    else:
        if not re.fullmatch(r"[a-f0-9]{64}", args.request_id):
            die("申请编号无效，请使用服务端回执。", code=2)
            return
        method, endpoint = "GET", f"/api/auth/account-proposals/{args.request_id}"
        body = None
    status, response, _ = _request(method, endpoint, body, extra_headers={"X-AI-Access-Key": credential},
                                   fatal_network_errors=False, follow_redirects=False)
    if status not in (200, 201):
        error_code = response.get("code") if isinstance(response, dict) else None
        die(f"账号提案请求失败（HTTP {status}）", code=2, extra={"serverCode": error_code})
        return
    ok(response, note="账号操作提案回执")

def cmd_identity_whoami(args: argparse.Namespace) -> None:
    """我是谁 / 我对哪些项目有授权。"""
    host = os.environ.get("CDS_HOST", "").strip() or _default_user_credential_host()
    cred = _load_user_credential(host)
    if not cred:
        die("本机没有该 CDS 主机的用户级凭证。先在「权限总览」签发，再 "
            "`cdscli identity save`（粘贴时不回显）", code=1)
        return
    status, resp, _ = _request("GET", "/api/identity/whoami", timeout=15,
                               extra_headers={"x-ai-access-key": cred},
                               fatal_network_errors=False)
    if status != 200 or not isinstance(resp, dict):
        die(f"读取身份失败: HTTP {status}", code=2, extra={"response": resp})
        return
    if _HUMAN:
        principal = resp.get("principal") or {}
        print(f"主体：{principal.get('name')}（{principal.get('id')}，{principal.get('status')}）")
        grants = resp.get("grants") or []
        if not grants:
            print("项目授权：无 —— 只能建新项目；操作别人建的项目要先批准一次")
        for g in grants:
            print(f"  - {g.get('projectName') or g.get('projectId')}"
                  f"（{'创建' if g.get('origin') == 'created' else '批准'}）")
    else:
        ok(resp, note="身份与授权")


def cmd_identity_heal(args: argparse.Namespace) -> None:
    """凭据丢了就自己补回来。

    这条命令存在的理由：项目级凭据存在仓库根，挪个目录 / 换台机器 / 重新 clone
    它就不在了，而报出来是一句「未授权」。密钥其实没失效，是文件没跟着走。
    有用户级凭证 + 该项目的授权，就当场补一张写回仓库根，全程零人工。
    """
    host = os.environ.get("CDS_HOST", "").strip()
    if not host:
        die("CDS_HOST 未设置", code=1)
        return
    wanted = str(getattr(args, "project", "") or os.environ.get("CDS_PROJECT_ID", "")).strip()
    repository = _origin_repository()
    saved = _saved_device(host, repository, wanted)
    if saved:
        _reuse_device(args, _setup_origin(host), repository, saved)
        return
    cred = _project_user_credential(host, wanted, repository)
    if not cred:
        die("本机没有匹配的连接。由智能体在项目目录运行 connect --recover，登录本人账号核对设备即可。", code=1)
        return

    project_id = str(getattr(args, "project", "") or os.environ.get("CDS_PROJECT_ID", "")).strip()
    if not project_id:
        # 不知道项目 id 时按仓库反查：用户级凭证可以列出它看得见的项目。
        try:
            repo_root = subprocess.check_output(
                ["git", "rev-parse", "--show-toplevel"], text=True,
                stderr=subprocess.DEVNULL).strip()
        except (subprocess.CalledProcessError, FileNotFoundError):
            repo_root = ""
        repo = _git_repo_full_name(repo_root) if repo_root else ""
        if not repo:
            die("既没有 --project 也解析不出 git 仓库，无法确定要补哪个项目的凭据", code=1)
            return
        status, resp, _ = _request("GET", "/api/projects", timeout=20,
                                   extra_headers={"x-ai-access-key": cred},
                                   fatal_network_errors=False)
        projects = (resp or {}).get("projects") if isinstance(resp, dict) else None
        candidates = [
            p for p in (projects or [])
            if isinstance(p, dict) and str(p.get("githubRepoFullName") or "").lower() == repo.lower()
        ]
        if len(candidates) != 1:
            die(f"仓库 {repo} 对应 {len(candidates)} 个可见项目，请用 --project 指定要补哪一个",
                code=2, extra={"candidates": [p.get("id") for p in candidates]})
            return
        project_id = str(candidates[0].get("id"))

    result = try_self_heal_project_credential(host, project_id)
    if result is None:
        die("自愈失败：用户级凭证不可用（已吊销 / 已过期 / 主体被停用），"
            "或该项目不存在。先跑 `cdscli identity whoami` 看看这张凭证还认不认。",
            code=3, extra={"projectId": project_id})
        return
    if not result.get("healed"):
        die(f"该主体对项目 {project_id} 没有授权。{result.get('nextStep') or ''}",
            code=4, extra=result)
        return
    ok(result, note=f"已为项目 {project_id} 补发项目级凭据并写回仓库根"
                    f"（授权来源：{'创建' if result.get('grantOrigin') == 'created' else '批准'}）")


def _bind_workspace_credential(args: argparse.Namespace) -> dict[str, Any]:
    def fail(stage: str, reason: str, message: str) -> None:
        if args.func is cmd_setup_check:
            _fail_setup_check([], stage, reason, message)
        die(message, code=2, extra={"reason": reason})

    connecting = args.func is cmd_connect
    local = _read_local_credentials_file()
    pending = _read_instance_private("design-approval.json", {}) if connecting else {}

    expected_host = getattr(args, "host", None)
    expected_project = getattr(args, "project", None)
    try:
        expected_host = _setup_origin(expected_host) if expected_host is not None else None
        host = _setup_origin(local["host"]) if local.get("host") else None
        pending_host = _setup_origin(pending["host"]) if pending.get("host") else None
    except (AttributeError, TypeError, ValueError):
        fail("host", "invalid_host", "请核对接入页面指定的 CDS 地址和工作区保存的主机。")
        return {}
    project = str(local.get("projectId") or "").strip()
    project_key = str(local.get("projectKey") or "").strip()
    if expected_host and any(bound and expected_host != bound for bound in (host, pending_host)):
        fail("host", "host_mismatch", "命令指定的主机与工作区绑定不同，请在目标主机的工作区重试。")
    if expected_project is not None and any(bound and expected_project.strip() != bound for bound in (project, pending.get("projectId"))):
        fail("project", "project_mismatch", "命令指定的项目与工作区绑定不同，请在目标项目的工作区重试。")
    if pending and pending.get("designAccess") != args.design_access:
        fail("credentials", "design_scope_mismatch", "当前工作区已有其他设计范围的申请，请用原接入命令继续领取。")
    if not (host and project and project_key.startswith("cdsp_")):
        if not connecting or local or os.path.lexists(_credentials_path()):
            if args.func in (cmd_db_upgrade_plan, cmd_db, cmd_operator):
                fail("credentials", "missing_workspace_credential", "当前工作区没有完整的项目连接。请从目标仓库恢复本人已有的项目授权。")
            fail("credentials", "missing_workspace_credential",
                 "当前工作区没有完整的项目凭据。若已有环境来源的设计授权，用默认 CLI 自检并复用。也可以在原工作区继续领取授权。")
    for field in _EXPLICIT_CREDENTIAL_ENV:
        os.environ.pop(field, None)
    if host:
        os.environ["CDS_HOST"] = host
        os.environ["CDS_PROJECT_ID"] = project
        os.environ["CDS_PROJECT_KEY"] = project_key
    return local


def _refresh_installed_skills(args: argparse.Namespace) -> None:
    """Run before any business request. Never retry an operation after it was sent."""
    refreshed = os.environ.pop("_CDSCLI_REFRESHED", None)
    if (refreshed not in (None, "1") or os.environ.get("CDSCLI_NO_AUTO_UPDATE")
            or args.instance or args.cmd in {"instance", "version", "update", "connect", "init",
                                             "auth", "setup-check", "scan"}
            or args.func in (cmd_design_preview, cmd_db_preview_plan, cmd_db_upgrade_plan)):
        return
    root = Path(_workspace_root()).resolve()
    helper = Path(__file__).resolve().with_name("skill_update.py")
    managed = helper == root / ".cds/managed-skills/skills/cds/cli/skill_update.py"
    # 0.27.26 re-executes the new CLI with "1" after installing it. Let the
    # new managed updater inspect its predecessor's receipts before the request.
    if refreshed and not managed:
        return
    if (not (managed or (root / ".cds/credentials.json").is_file()) or not helper.is_file()
            or helper not in (root / host / "skills/cds/cli/skill_update.py"
                              for host in (".agents", ".claude", ".cds/managed-skills"))
            or (root / "cds/src/routes/bootstrap.ts").is_file()):
        return
    options = []
    for option in ("host", "project"):
        value = getattr(args, option, None)
        if isinstance(value, str) and value:
            options.extend(["--" + option, value])
    try:
        result = _run_bundled_updater(*options)
        if result is None:
            return
        if result.returncode and not result.stdout:
            die("技能检查意外中断，本次操作尚未执行。请重试。")
        status = json.loads(result.stdout)["status"]
    except (OSError, ValueError, KeyError):
        return
    if status == "busy":
        die("另一个命令正在更新技能，本次操作尚未执行。请稍后重试。")
    if status == "interrupted":
        die("技能更新已中断并回退，本次操作尚未执行。请重试。")
    if status == "restore-required":
        die("技能更新未完成，已停止操作。请按 .cds/skill-backups/pending 指向的备份恢复原版，确认完整后移除 pending 并重试。")
    if status == "permission-required":
        print("[cdscli] 新版技能的授权范围有变化，已保留当前版本。请确认权限后再升级。", file=sys.stderr)
    # A peer may have finished while this process was waiting for the lock.
    if status == "updated" or (status == "current" and not re.search(
            rf'^VERSION\s*=\s*"{re.escape(VERSION)}"', Path(__file__).read_text(encoding="utf-8"), re.M)):
        os.environ["_CDSCLI_REFRESHED"] = "2"
        original = sys.orig_argv[1:] if hasattr(sys, "orig_argv") else sys.argv
        os.execv(sys.executable, [sys.executable, *original])


def main(argv: list[str] | None = None) -> None:
    # Embedded callers can run several commands in one process. Restore both
    # views even when instance verification exits before the command runs.
    previous = {key: os.environ.get(key) for key in _AUTH_ENV_KEYS}
    explicit = _EXPLICIT_CREDENTIAL_ENV.copy()
    try:
        _dispatch_cli(argv)
    finally:
        _EXPLICIT_CREDENTIAL_ENV.update(explicit)
        _restore_auth_env(previous)


def _dispatch_cli(argv: list[str] | None) -> None:
    global _TRACE_ID, _HUMAN
    _LOAD_NOTICES.clear()
    parser = _build_parser()
    args = parser.parse_args(argv)
    _TRACE_ID = args.trace or secrets.token_hex(4)
    _HUMAN = args.human
    func = getattr(args, "func", None)
    if func is None:
        parser.print_help()
        sys.exit(1)
    implicit = func is cmd_setup_check and args.project is None and not args.system
    if func is cmd_setup_check and args.expected_project is not None and (
            not implicit or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", args.expected_project)):
        parser.error("--expected-project 仅用于云端自动识别时核对有效项目 ID")
    if implicit and (args.instance or args.workspace_credential):
        parser.error("云端自动匹配不能切换实例或引入工作区凭据，请使用明确的项目自检。")
    if func is cmd_setup_check and args.verify_repository and (args.system or args.design_access):
        parser.error("核对仓库仅适用于项目自检。")
    if func is cmd_setup_check and not implicit and not args.host:
        parser.error("指定项目或系统自检时请保留 --host。")
    if argv is None and __name__ == "__main__":
        _refresh_installed_skills(args)
    workspace_connection = func in (cmd_connect, cmd_init) and not getattr(args, "legacy_env", False)
    # Discovery and connection must work even if the selected host is unavailable or unconfigured.
    if args.cmd in ("instance", "connect") and args.instance:
        parser.error("接入请用 instance connect <实例ID> 或 connect --host <站点>，不与全局 --instance 混用")
    if args.workspace_credential:
        if args.instance:
            parser.error("--workspace-credential 使用当前工作区绑定，不能同时指定其他 --instance")
        if not ((func is cmd_setup_check and args.project is not None)
                or (func is cmd_db_upgrade_plan and args.db_action == "preview-data")
                or (func is cmd_db and args.db_action in ("status", "wait"))
                or (func is cmd_operator and args.operator_action in ("capabilities", "mine"))
                or (func is cmd_connect and args.design_access)
                or (func in (cmd_design_workspace, cmd_design_board) and not args.as_user)):
            parser.error("--workspace-credential 适用于项目自检、设计、db preview-data、db status/wait 和 operator capabilities/mine")
        args.workspace_binding = _bind_workspace_credential(args)
    else:
        if func is cmd_design_preview or (func is cmd_scan and args.signals_only):
            func(args)
            return
        if func in (cmd_design_workspace, cmd_design_board) and args.host is not None:
            parser.error("设计操作的 --host 须与 --workspace-credential 一起使用")
        _load_local_credentials()
        if args.cmd == "instance" and args.instance_cmd in ("sync", "recommend"):
            selected = _read_instance_private("active-instance.json", {}).get("id")
            if selected:
                _apply_instance(_instance_entry(selected), require_project=False)
        if args.cmd not in ("instance", "connect"):
            selected = args.instance or (None if workspace_connection else _read_instance_private("active-instance.json", {}).get("id"))
            if selected and not args.instance and (implicit or _EXPLICIT_CREDENTIAL_ENV.get("CDS_PROJECT_KEY", "")):
                die("已选实例与运行时项目凭据并存，保留原连接。请在独立工作区运行项目自检，未切换身份。", code=2,
                    extra={"reason": "credential_conflict"})
            if selected:
                entry = _instance_entry(selected)
                _apply_instance(entry, require_project=False)
                if args.instance:
                    # Scoped selection must prove project identity before any existing command can mutate.
                    _check_instance(entry)
                for key in _EXPLICIT_CREDENTIAL_ENV:
                    _EXPLICIT_CREDENTIAL_ENV[key] = os.environ.get(key, "")
    try:
        _deployment_load_preflight(func)
        func(args)
    except SystemExit as exc:
        if workspace_connection and not args.instance and exc.code in (None, 0):
            # Workspace onboarding adopts the saved pointer. A previous
            # instance choice must not override that newly reported connection.
            _private_instance_file("active-instance.json").unlink(missing_ok=True)
        raise


def _follow_managed_entry() -> None:
    """The previous vendor CLI path stays usable, without replacing custom skill trees."""
    root = Path(_workspace_root()).resolve()
    entry = Path(__file__).resolve()
    key = next((h for h in (".agents", ".claude") if entry == root / h / "skills/cds/cli/cdscli.py"), None)
    if not key:
        return
    managed = root / ".cds/managed-skills"
    binding = managed / "binding.json"
    cli = managed / "skills/cds/cli/cdscli.py"
    receipt = cli.with_name("cds-skill-manifest.json")
    if not binding.is_file() or any(p.resolve() != p for p in (binding, cli, receipt)):
        return
    try:
        # A worktree must not supply its own managed entry even before discovery.
        result = _run_bundled_updater("--check-source")
        if result is None or result.returncode or json.loads(result.stdout).get("status") != "private":
            return
        state = json.loads(binding.read_bytes())
        entry_hash = hashlib.sha256(entry.read_bytes()).hexdigest()
        if state.get("source") == "credentials":
            auth = root / ".cds/credentials.json"
            if state["entries"].get(key) != entry_hash or auth.resolve() != auth:
                return
            saved = json.loads(auth.read_bytes())
            if (not saved.get("projectKey") or saved["projectId"] != state["projectId"]
                    or _setup_origin(_with_cds_scheme(saved["host"].strip().rstrip("/"))) != state["host"]):
                return
        elif (key not in state.get("launchers", []) or state["entry"] != entry_hash
              or state["repository"] != hashlib.sha256(_origin_repository().encode()).hexdigest()):
            return
        expected = json.loads(receipt.read_bytes())["files"]["cds/cli/cdscli.py"]
        if hashlib.sha256(cli.read_bytes()).hexdigest() != expected:
            return
    except (OSError, KeyError, TypeError, ValueError, AttributeError, subprocess.SubprocessError):
        return
    os.execv(sys.executable, [sys.executable, "-I", "-B", str(cli), *sys.argv[1:]])


if __name__ == "__main__":
    _follow_managed_entry()
    main()
