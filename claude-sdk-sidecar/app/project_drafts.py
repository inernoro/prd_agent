"""Authenticated control plane for drafts in a dedicated, volume-backed CDS worker."""
import asyncio
import difflib
import hashlib
import hmac
import os
import re
import tempfile
from pathlib import Path

from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import BaseModel, Field

from .schemas import SidecarRunRequest
from .workspace import (git_auth_env, normalize_git_ref, parse_github_repository,
                        run_git, workspace_lock, workspace_slug)

router = APIRouter()
MAX_BYTES = 256 * 1024
EDITABLE = {".html", ".css", ".tsx", ".ts", ".jsx", ".js", ".vue", ".md", ".cs", ".py"}


class Binding(BaseModel):
    session: str = Field(pattern=r"^cds-agent-[a-f0-9]{32}$")
    scope: str = Field(pattern=r"^[a-f0-9]{64}$")
    repository: str
    branch: str
    commit: str | None = Field(None, pattern=r"^[a-f0-9]{40}$")
    digest: str | None = Field(None, pattern=r"^[a-f0-9]{64}$")


def volume() -> Path:
    root = Path(os.environ.get("SIDECAR_WORKSPACES_ROOT", ""))
    if not root.is_absolute() or root.is_symlink() or not root.is_mount() or root == Path("/"):
        raise ValueError("项目持久卷未挂载，已暂停写入。")
    return root


def save(path: Path, data: bytes):
    fd, tmp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(fd)
        os.chmod(tmp, path.stat().st_mode & 0o777 if path.exists() else 0o600)
        os.replace(tmp, path)
    finally:
        Path(tmp).unlink(missing_ok=True)


def source(binding: Binding) -> Path:
    parsed = parse_github_repository(binding.repository)
    if not parsed or parsed[0] != binding.repository or not normalize_git_ref(binding.branch) or not binding.branch.startswith("codex/"):
        raise ValueError("仅支持已绑定的开发分支。")
    root = volume()
    path = root / binding.scope / workspace_slug(binding.repository, binding.branch)
    if path.resolve() != path or (path / ".git").is_symlink():
        raise ValueError("工作区路径异常。")
    return path


def _identity(binding: Binding) -> bytes:
    # Persist only the association. Never include the draft digest, revision or a model credential.
    return binding.model_dump_json(include={"session", "scope", "repository", "branch"}).encode()


def register(binding: Binding):
    path = source(binding)
    registry = volume() / ".cds-projects"
    registry.mkdir(mode=0o700, exist_ok=True)
    if registry.is_symlink():
        raise ValueError("会话注册目录无效。")
    identity = registry / binding.session
    data = _identity(binding)
    if identity.exists() and identity.read_bytes() != data:
        raise ValueError("会话已绑定其他工作区。")
    save(identity, data)
    return path


def attach(req: SidecarRunRequest) -> bool:
    if not os.environ.get("SIDECAR_PROJECT_TOKEN"):
        return False
    session = req.map_session_id or ""
    if not re.fullmatch(r"cds-agent-[a-f0-9]{32}", session) or req.workspace_root or req.tools:
        raise ValueError("需通过项目会话进入专用编程池。")
    file = volume() / ".cds-projects" / session
    if not file.is_file():
        raise ValueError("当前会话尚未绑定持久工作区，请重新连接。")
    b = Binding.model_validate_json(file.read_bytes())
    if b.session != session or b.repository != req.git_repository or b.branch != req.git_ref:
        raise ValueError("项目绑定不匹配，请重新选择原项目。")
    req.project_workspace_key = b.scope
    req.require_existing_workspace = req.require_existing_workspace or (volume() / ".cds-projects" / b.scope).exists()
    req.builtin_tools = []
    return True


def mark_ready(req: SidecarRunRequest):
    save(volume() / ".cds-projects" / req.project_workspace_key, b"ready")


def editable(root: Path, name: str, *, create=False) -> Path:
    path = root / name
    if (not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.@/ -]{0,239}", name)
            or path.suffix not in EDITABLE or name.startswith(("scripts/", "tests/fixtures/"))
            or any(not part or part.startswith(".") or part in {"node_modules", "bin", "obj"} for part in name.split("/"))
            or path.resolve() != path or not path.is_relative_to(root)
            or not (create and not path.exists()) and (
                not path.is_file() or path.stat().st_nlink != 1 or path.stat().st_size > MAX_BYTES
                or path.stat().st_mode & 0o111)):
        raise ValueError("请选择项目内的普通源码文件。")
    return path


def read(root: Path, name: str) -> str:
    text = editable(root, name).read_bytes().decode("utf-8")
    if "\x00" in text:
        raise ValueError("不支持二进制文件。")
    return text


async def changed(root: Path, sha: str) -> list[str]:
    # Include new files without staging anything. Only accept paths supported by our editor.
    tracked = await run_git(["diff", "--no-ext-diff", "--name-only", "-z", sha, "--"], cwd=root)
    new = await run_git(["ls-files", "--others", "--exclude-standard", "-z"], cwd=root)
    return sorted({name for name in (tracked + new).split("\0") if name})


async def _originals(root: Path, sha: str, names: list[str]) -> dict[str, str]:
    """Read only the validated paths from one immutable tree, in two Git processes."""
    if not names:
        return {}
    tree = await run_git(["ls-tree", "-l", "-z", sha, "--", *names], cwd=root)
    blobs = []
    for entry in tree.split("\0"):
        if not entry:
            continue
        meta, name = entry.split("\t", 1)
        mode, kind, oid, size = meta.split()
        if name not in names or mode != "100644" or kind != "blob":
            raise ValueError("不支持修改该文件。")
        if not size.isdecimal() or int(size) > MAX_BYTES:
            raise ValueError("无法读取原版本。")
        blobs.append((name, oid, int(size)))
    if not blobs:
        return {}

    # ls-tree bounded each original before reading. Git frames binary data by byte count,
    # not newlines. A short or reordered response must fail the entire review.
    proc = await asyncio.create_subprocess_exec(
        "git", "cat-file", "--batch", cwd=root,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    raw, _ = await proc.communicate(b"".join(oid.encode() + b"\n" for _, oid, _ in blobs))
    offset, result = 0, {}
    for name, oid, size in blobs:
        header = f"{oid} blob {size}\n".encode()
        start = offset + len(header)
        end = start + size
        if not raw.startswith(header, offset) or raw[end:end + 1] != b"\n":
            raise ValueError("无法读取原版本。")
        result[name] = raw[start:end].decode()
        offset = end + 1
    if proc.returncode or offset != len(raw):
        raise ValueError("无法读取原版本。")
    return result


async def snapshot(root: Path) -> dict:
    sha = await run_git(["rev-parse", "HEAD"], cwd=root)
    files = []
    size = 0
    fingerprint = hashlib.sha256(sha.encode())
    names = await changed(root, sha)
    pending = {}
    for name in names:
        text = read(root, name)
        data = text.encode()
        size += len(data)
        if len(pending) >= 12 or size > MAX_BYTES:
            raise ValueError("当前草稿较大，请拆分后再审批。")
        fingerprint.update(b"\0" + name.encode() + b"\0" + data)
        pending[name] = text
    originals = await _originals(root, sha, names)
    for name, text in pending.items():
        original = originals.get(name, "")
        diff = "".join(difflib.unified_diff(original.splitlines(True), text.splitlines(True),
                                             "a/" + name if name in originals else "/dev/null", "b/" + name))
        files.append({"path": name, "text": text, "diff": diff})
    return {"base": sha, "files": files, "digest": fingerprint.hexdigest()}


async def ignored(root: Path, name: str) -> bool:
    p = await asyncio.create_subprocess_exec("git", "check-ignore", "-q", "--", name, cwd=root)
    return await p.wait() != 1


async def replace(root: Path, name: str, before: str, after: str):
    async with workspace_lock(root):
        file = editable(root, name, create=not before)
        if file.exists():
            old = read(root, name)
            if not before or old.count(before) != 1:
                raise ValueError("原文需唯一匹配，请先读取文件后重试。")
            new = old.replace(before, after, 1)
        else:
            if before or not after or await ignored(root, name):
                raise ValueError("无法新建此文件。")
            new = after
        if "\x00" in new or len(new.encode()) > MAX_BYTES:
            raise ValueError("请分小步修改普通文本。")
        # Check the prospective draft before writing so the user can always review it.
        others = [f for f in (await snapshot(root))["files"] if f["path"] != name]
        if len(others) >= 12 or sum(len(f["text"].encode()) for f in others) + len(new.encode()) > MAX_BYTES:
            raise ValueError("请先让用户审批现有草稿。")
        # Create missing parents only after validating the complete draft, under the
        # same workspace lock. Reads and rejected edits must never create paths.
        if not file.parent.is_dir():
            try:
                file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            except (FileExistsError, NotADirectoryError) as exc:
                raise ValueError("文件目录与已有文件重名，请更换路径。") from exc
            file = editable(root, name, create=True)
        save(file, new.encode())
        return "已保存到当前对话的持久草稿，尚未提交。"


def authorize(authorization: str | None):
    token = os.environ.get("SIDECAR_PROJECT_TOKEN", "")
    if len(token) < 32 or not hmac.compare_digest((authorization or "").encode(), ("Bearer " + token).encode()):
        raise HTTPException(403, "项目连接未获授权。")


@router.post("/v1/project/prepare")
async def prepare(request: Request, authorization: str | None = Header(default=None)):
    from . import project_runs
    authorize(authorization)
    # Parse after authentication and never reflect malformed inputs in FastAPI's 422 response.
    try:
        binding = project_runs.Prepared.model_validate_json(await request.body())
    except ValueError:
        raise HTTPException(422, "本次执行配置不完整，请重新连接项目。") from None
    try:
        return project_runs.prepare(binding)
    except (OSError, ValueError):
        raise HTTPException(409, "原项目工作区未连接或仍在执行，请刷新后再试。") from None


async def sync_base(root: Path, binding: Binding, current: dict) -> dict:
    """Only fast-forward an explicitly reviewed worktree. Never stash or publish the user's edits."""
    from . import project_runs
    identity = volume() / ".cds-projects" / binding.session
    if not identity.is_file() or identity.is_symlink() or identity.read_bytes() != _identity(binding):
        raise ValueError("原对话已与该工作区断开。")
    if (binding.commit != current["base"] or binding.digest != current["digest"]
            or not current["files"] or project_runs.receipt(binding.scope).get("executionStatus") not in ("completed", "failed")):
        raise ValueError("请重新核对草稿。")
    repo = parse_github_repository(binding.repository)
    if (not repo or await run_git(["config", "--local", "--get", "remote.origin.url"], cwd=root) != repo[1]
            or await run_git(["symbolic-ref", "--short", "HEAD"], cwd=root) != binding.branch):
        raise ValueError("分支与工作区不匹配。")
    # Native project tools edit files only. Preserve any external staging and refuse this operation.
    await run_git(["diff", "--cached", "--quiet", "HEAD", "--"], cwd=root)
    try:
        await run_git(["fetch", "--no-tags", "--no-recurse-submodules", "--depth=8",
                       "origin", "refs/heads/" + binding.branch], cwd=root, env=git_auth_env())
    except (RuntimeError, OSError):
        raise HTTPException(503, "无法读取原项目的远端分支。") from None
    tip = await run_git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"], cwd=root)
    if tip == binding.commit:
        return {"base": tip}
    await run_git(["merge-base", "--is-ancestor", binding.commit, tip], cwd=root)
    # Git can overwrite ignored files or adopt an identical new file. Reject overlaps explicitly.
    touched = set((await run_git(["diff", "--no-renames", "--name-only", "-z",
                                  binding.commit, tip, "--"], cwd=root)).split("\0"))
    for item in current["files"]:
        path = Path(item["path"])
        if item["path"] in touched or any(str(parent / rule) in touched for parent in path.parents
                                         for rule in (".gitignore", ".gitattributes")):
            raise ValueError("远端也更新了草稿文件或其跟踪规则。")
    if project_runs.busy(binding.scope) or await snapshot(root) != current:
        raise ValueError("同步时工作区已变化。")
    await run_git(["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "--no-edit", tip], cwd=root)
    updated = await snapshot(root)
    if updated["base"] != tip or updated["files"] != current["files"]:
        raise ValueError("请重新核对当前草稿。")
    return {"base": tip}


@router.post("/v1/project/{action}")
async def control(action: str, binding: Binding, authorization: str | None = Header(default=None)):
    from . import project_runs
    authorize(authorization)
    try:
        if action == "bind":
            register(binding)
            return {"bound": True}
        root = source(binding)
        if action not in {"draft", "sync-base", "published"} or not (root / ".git").is_dir():
            raise HTTPException(404, "当前对话还没有工作区。")
        async with workspace_lock(root):
            current = await snapshot(root)
            if action == "draft":
                return {**current, **project_runs.receipt(binding.scope)}
            if project_runs.busy(binding.scope):
                raise ValueError("仍有修改在执行。")
            if action == "sync-base":
                return await sync_base(root, binding, current)
            sha = binding.commit
            if not sha or not binding.digest:
                raise ValueError("缺少提交凭据。")
            if current["base"] != sha:
                await run_git(["fetch", "--depth", "2", "origin", binding.branch], cwd=root, env=git_auth_env())
                if (await run_git(["rev-parse", "FETCH_HEAD"], cwd=root) != sha
                        or await run_git(["rev-parse", sha + "^"], cwd=root) != current["base"]
                        or current["digest"] != binding.digest):
                    raise ValueError("版本已经变化，请重新核对。")
                if sorted((await run_git(["diff", "--name-only", "-z", "HEAD", sha], cwd=root)).rstrip("\0").split("\0")) != [f["path"] for f in current["files"]]:
                    raise ValueError("提交文件清单与草稿不一致。")
                for item in current["files"]:
                    if (await run_git(["hash-object", "--no-filters", "--", item["path"]], cwd=root)
                            != await run_git(["rev-parse", sha + ":" + item["path"]], cwd=root)):
                        raise ValueError("提交内容与草稿不一致。")
                # Move only the baseline and index. Never checkout over the draft.
                await run_git(["read-tree", sha], cwd=root)
                await run_git(["update-ref", "HEAD", sha, current["base"]], cwd=root)
            return {"base": sha}
    except (OSError, RuntimeError, ValueError) as exc:
        raise HTTPException(409, "项目工作区未就绪或版本已变化。请刷新草稿后再试。") from exc

def editor_tools(root: Path, tool):
    """No shell, host paths, upstream credentials or Git writes exposed to the model."""
    def result(text, error=False):
        return {"content": [{"type": "text", "text": text}], "is_error": error}

    @tool("project_read", "Read a UTF-8 source file in the current draft. Use a relative path and 1-based line numbers.", {"path": str, "start": int, "end": int})
    async def read_file(args):
        try:
            lines = read(root, args["path"]).splitlines()
            start = max(1, int(args["start"]))
            return result("\n".join(lines[start-1:min(int(args["end"]), start+149)])[:20000])
        except (OSError, KeyError, TypeError, ValueError):
            return result("请检查源码文件路径和行号。", True)

    @tool("project_find", "Find project source paths including uncommitted additions by a literal part of the file name.", {"query": str})
    async def find_file(args):
        names = await run_git(["ls-files", "--cached", "--others", "--exclude-standard", "-z"], cwd=root)
        paths = [s for s in names.split("\0") if args["query"] in s and Path(s).suffix in EDITABLE]
        return result("\n".join(paths[:80]))

    @tool("project_replace", "Save one exact unique text replacement in the persistent draft. Empty before creates a new file and any missing folders. Does not commit.", {"path": str, "before": str, "after": str})
    async def write_file(args):
        try:
            return result(await replace(root, args["path"], args["before"], args["after"]))
        except ValueError as exc:
            return result(str(exc)[:160], True)
        except (RuntimeError, KeyError, OSError, TypeError):
            return result("写入未完成，请读取原文件再试。", True)
    return [read_file, find_file, write_file]
