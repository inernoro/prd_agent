"""Project-scoped updater. Also runs directly from a verified download for pre-updater installations."""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.parse
import urllib.request
from contextlib import contextmanager

SKILLS = {"cds", "cds-design", "cds-build", "cds-project-scan", "cds-deploy-pipeline", "cds-release", "preview-url"}
RECEIPT = "cds/cli/cds-skill-manifest.json"
CLI = "cds/cli/cdscli.py"
HELPER = "cds/cli/skill_update.py"
DISCOVERY = "/api/agent/setup.json?target=system&skills=cds"
ARCHIVE = "/api/skills/cds-pack/download"
POLICY = "reuse-existing"
MAX_PACK = 10 * 1024 * 1024
MANAGED = "managed-skills"
EARLY_SKILLS = SKILLS - {"cds-build", "cds-design"}
PROTOCOL = "cds-skill-update.v2"


# Release 767f6e9743 was the only version that switched tracked launchers.
# Pin its actual bytes, never the version string or a workspace-provided hash.
V25_ENTRY = "66ae8bb105e1685211b7528a499b9f273302ce66b7255c61637ba13c991586c6"
V25_FILES = "72844dafaa53c795220868bde1db9de8678007f4575a30caf1477ca8ffc3a681"
# The receipt contains a build timestamp. Only receipts known byte for byte
# (release source and the verified public archive) are themselves recoverable.
V25_RECEIPTS = {
    "b050994c351a9d324c257098e81c30dcf35328c6cb90cf5c4b757b1994bc2de1",
    "636a8f14287061c52a93c5d6552a937c834429ae009e4591c85037d2043abd0a",
}
V25_MARK = "recovery-0.27.25.json"
WINDOWS = os.name == "nt"
# Exact original launcher allowlist from 767f6e9743, for reading old backups only.
EARLY_CLI = {
    "5bf2a89c23a88bb6818bfe9aee64296cb2e78502c17f5321bd7eab72c6700779": "0.16.10",  # 38a158d64a
    "378ad9410bfc198d0c8e67a1c565eefb0684880f8ab9d39217c060dcad6d381b": "0.16.9",  # f42255b11e
    "d7ec309e1c8201c686d26a1b15c2fdfbd6fb5a5e4cdcd5aecb64de8f58b47efe": "0.16.9",  # 4e2ed3cd6d
    "4ec83d8716b18eca0eb1dc5cb0e6a1988c21af122deb293264b55366c70c4879": "0.16.6",  # e1a87480ad
    "0b10874dc019c3b6301bad2eac0b1fec3982ca010b40e7341ce7fb63f227d725": "0.16.6",  # 727cdfb2b0
    "3b5ae10079133279dc45376f7d80d70d6906536691f6b0c4810497a0d9465d3f": "0.16.6",  # 502c2b96f6
    "5ce2a1364fac97dc2c57e3269e229b8f17fa0a9161e583a9e826f5c6cd81dc0b": "0.16.5",  # e2d18c38d8
    "faf149e26134b9f54180be8cbfb5d98a8b85fcee2a7821b2d75166e1cd5166e3": "0.16.5",  # a038859af0
    "5c2e10ef45181bd3b22533569cd2ce802594c79a72937fe36546d7f409bd0a38": "0.16.5",  # ff5c97dbc7
    "1d43c219bc78fd9d9bac948d56d5bcceccb10783eabf3b87cbd1ed6be10489d4": "0.16.5",  # 6d1b6fca53
    "053f7d7ce63771f4c2496325965b3edc1d6405f4a2f982ceef129418cfece91b": "0.16.0",  # e77e31f9b2
    "0cbfeb54ad0c69eee82ce637647094510b23ce1bf6d0ab89bc8f4610f150ae08": "0.16.0",  # 2973003876
    "eda0202b02119ddd07aa45c383df7611a4b46a83b5cd26a50d4289aab06a3cd8": "0.16.0",  # 05ab62b953
    "a54a4cc98265b7780b54a763de365081d3b503743fb9780ebdff1107dcfcc877": "0.14.0",  # 390c309224
    "08df3290aeb2fdada4f7babb0731521fce0814de3abdb1c1594351db0f7feb06": "0.14.0",  # 0b3b0310c8
    "520e0cf7be478330d5d08c09007214e466d34af9a0448054c01df1b7264bb1e4": "0.13.2",  # 162da57c08
    "231ffb3adb0b39930d1b436d16cd7f0efb635575f7a61f47797a3a55bfb63d59": "0.13.2",  # 6307f33220
    "ed3d29131ea2959a25a5268ce0041b7f9dbe12bad3d15c2a33c8afc92fc87940": "0.13.2",  # 5e8f8b0315
    "30d223b4b101f40e9290abba28f1db07eec0f8d11c71bd53332fe6a8a60a4ebe": "0.13.0",  # f55912732c
    "42746eaf06e7937c307652cbfaea5b1f57613a61e231bef0f2ef6ec32ee3f8df": "0.12.1",  # 19d76e8791
    "34d1e00eb98a3056daca540fbf5fc00cca3c935cd2bcc674045f8921f68066ff": "0.12.1",  # cea4c6145d
    "105d083e849d3a52ca7f1b256c96c629c50680ce3f403f86e65471d89bb4dfec": "0.12.0",  # 6aec8efa8a
}


class Skip(Exception):
    """Only fixed status codes may reach the caller. Never log credentials, URLs or payloads."""


def require(condition, reason="invalid-package"):
    if not condition:
        raise Skip(reason)


def version(value):
    require(isinstance(value, str) and re.fullmatch(r"\d{1,8}\.\d{1,8}\.\d{1,8}", value))
    return tuple(map(int, value.split(".")))


def digest(data):
    return hashlib.sha256(data).hexdigest()


def workspace():
    cwd = Path.cwd().resolve()
    # Keep the standalone updater aligned with the CLI. A sandbox can mount
    # an empty .git on the parent of several independent project folders.
    return next((p for p in (cwd, *cwd.parents)
                 if (p / ".git").is_file() or (p / ".git" / "HEAD").is_file()), cwd)


def canonical_origin(value):
    require(isinstance(value, str), "untrusted-host")
    value = value.strip().rstrip("/")
    if "://" not in value:
        # Match the CLI's scheme inference. Plaintext downloads are restricted to loopback.
        local = value.startswith(("localhost", "127.", "0.0.0.0", "[::1]", "192.168.", "10.", "172."))
        value = ("http://" if local else "https://") + value
    try:
        url = urllib.parse.urlsplit(value)
        name, port = url.hostname, url.port
    except ValueError:
        raise Skip("untrusted-host") from None
    require(name and not url.path and not url.query and not url.fragment
            and re.fullmatch(r"[A-Za-z0-9.:\[\]-]+", url.netloc)
            and (url.scheme == "https" or (url.scheme == "http" and name in ("localhost", "127.0.0.1", "::1"))),
            "untrusted-host")
    host = f"[{name}]" if ":" in name else name
    default = 443 if url.scheme == "https" else 80
    return f"{url.scheme}://{host}" + (f":{port}" if port not in (None, default) else "")


def git(root, *args):
    return subprocess.run(["git", *args], cwd=root, check=True, capture_output=True, timeout=10).stdout


def repository_fingerprint(root):
    origin = git(root, "remote", "get-url", "origin").strip()
    require(origin, "unbound")
    return digest(origin)


def check_binding_source(root):
    """An installation receipt identifies a version. It cannot authorize its own download site."""
    private = root / ".cds"
    require(private.resolve() == private and not os.path.lexists(private / ".git"), "untrusted-binding")
    for path in (private / "credentials.json", private / "connection.json", private / MANAGED / "binding.json"):
        if os.path.lexists(path):
            regular_snapshot(path)
    if not os.path.lexists(root / ".git"):
        return
    # The index covers new files. Include HEAD paths removed from the index
    # (including renames) even when the worktree copy is now ignored. Both
    # queries also work before the first commit. Never interpret a Git error as clean.
    try:
        top = git(root, "rev-parse", "--show-toplevel").rstrip(b"\r\n")
        require(Path(os.fsdecode(top)).resolve() == root, "untrusted-binding")
        paths = ("--", ":(top,icase).cds")
        tracked = git(root, "ls-files", "--cached", "-z", *paths)
        removed = git(root, "diff", "--cached", "--no-renames", "--diff-filter=D",
                      "--name-only", "-z", *paths)
    except (OSError, subprocess.SubprocessError):
        raise Skip("untrusted-binding") from None
    for name in (tracked + removed).lower().split(b"\0"):
        require(name not in (b".cds", b".cds/credentials.json", b".cds/connection.json")
                and name.split(b"/", 2)[:2] != [b".cds", b"managed-skills"], "untrusted-binding")


def bound_host(root, host, project, *, managed=False):
    private = root / ".cds"
    file = private / "credentials.json"
    require(root != Path.home().resolve() and not private.is_symlink() and not file.is_symlink()
            and not os.path.lexists(private / "active-instance.json"), "unbound")
    check_binding_source(root)
    # Outside Git only an independently selected site can authorize a download.
    require((root / ".git").exists() or host or os.environ.get("CDS_HOST"), "unbound")
    if managed:
        state = private / MANAGED / "binding.json"
        require(state.resolve() == state and state.is_file(), "unbound")
        auth = json.loads(state.read_bytes())
        if auth.get("source") == "credentials":
            require(file.is_file() and json.loads(file.read_bytes()).get("projectKey"), "unbound")
        else:
            require(auth["repository"] == repository_fingerprint(root), "binding-conflict")
        if file.exists():
            saved = json.loads(file.read_bytes())
            require(canonical_origin(saved["host"]) == auth["host"]
                    and saved["projectId"] == auth["projectId"], "binding-conflict")
        # This verified, repository-scoped origin is only used for anonymous
        # package reads. Explicit hosts are checked below, never set business auth.
    else:
        require(file.is_file(), "unbound")
        auth = json.loads(file.read_bytes())
        require(auth.get("projectKey"), "unbound")
    origin = canonical_origin(auth["host"])
    require(auth.get("projectId"), "unbound")
    binding = private / "connection.json"
    if binding.exists():
        require(not binding.is_symlink(), "binding-conflict")
        context = json.loads(binding.read_bytes())
        require(canonical_origin(context.get("host")) == origin
                and context.get("projectId") == auth["projectId"], "binding-conflict")
    for expected in (host, os.environ.get("CDS_HOST")):
        require(not expected or canonical_origin(expected) == origin, "binding-conflict")
    for expected in (project, os.environ.get("CDS_PROJECT_ID")):
        require(not expected or expected == auth["projectId"], "binding-conflict")
    return origin


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def download(url, limit, timeout):
    # Never reuse the business client's headers, cookies, key or redirect policy.
    request = urllib.request.Request(url, headers={"User-Agent": "CDS-Skill-Updater/1"})
    with urllib.request.build_opener(NoRedirect).open(request, timeout=timeout) as response:
        require(response.status == 200 and response.geturl() == url)
        data = response.read(limit + 1)
    require(0 < len(data) <= limit)
    return data


def valid_path(name, skills):
    parts = name.split("/")
    require(len(parts) > 1 and parts[0] in skills and not any(
        p in ("", ".", "..") or "\\" in p or ":" in p or "\0" in p or p.endswith((" ", ".")) for p in parts))
    return name


def manifest(raw, *, legacy=False):
    receipt = json.loads(raw)
    skills, files = set(receipt["skills"]), receipt["files"]
    require(receipt["format"] == "agent-skills" and len(skills) == len(receipt["skills"]))
    require(skills == SKILLS or (legacy and SKILLS - {"cds-design", "cds-build", "cds-release"} <= skills <= SKILLS))
    require(receipt.get("updatePolicy", POLICY if legacy else None) == POLICY, "permission-required")
    require(isinstance(files, dict) and CLI in files and RECEIPT not in files
            and all(s + "/SKILL.md" in files for s in skills) and (legacy or HELPER in files))
    for name, sha in files.items():
        require(valid_path(name, skills) and re.fullmatch(r"[0-9a-f]{64}", sha))
    require(len({s.casefold() for s in [*files, RECEIPT]}) == len(files) + 1)
    version(receipt["version"])
    return receipt


def check_cli(raw, expected):
    match = re.search(rb'^VERSION\s*=\s*"([0-9.]+)"', raw, re.M)
    require(match and match[1].decode() == expected)


def unpack(data, expected):
    # No extractall. Only regular members declared in this exact receipt can reach disk.
    files = {}
    total = 0
    with tarfile.open(fileobj=io.BytesIO(data), mode="r|gz") as bundle:
        for index, member in enumerate(bundle):
            require(index < 4096 and (member.name == "skills" or member.name.startswith("skills/")))
            if member.isdir():
                continue
            name = valid_path(member.name[len("skills/"):], SKILLS)
            total += member.size
            require(member.isfile() and not member.issparse() and member.size >= 0
                    and total <= 48 * 1024 * 1024 and name not in files)
            files[name] = (bundle.extractfile(member).read(), member.mode & 0o111)
    receipt = manifest(files[RECEIPT][0])
    require(receipt.get("updateProtocol") == PROTOCOL)
    require(receipt["version"] == expected and files.keys() == set(receipt["files"]) | {RECEIPT})
    for name, sha in receipt["files"].items():
        require(digest(files[name][0]) == sha)
    check_cli(files[CLI][0], expected)
    # Catch incompatible Python syntax before replacing a working CLI.
    for name in (CLI, HELPER):
        compile(files[name][0], name, "exec")
    return files


def installed_roots(root, bootstrap, entry=None):
    require(not (root / "cds/src/routes/bootstrap.ts").is_file(), "source")
    managed = root / ".cds" / MANAGED / "skills"
    # A launcher passes its verified bytes on stdin. The path only identifies
    # which installation invoked us. Never load code from it.
    helper = (entry or Path(__file__)).resolve()
    if helper == managed / HELPER or (os.path.lexists(managed.parent) and (
            bootstrap or any(helper == root / host / "skills" / HELPER for host in (".agents", ".claude")))):
        require((managed / RECEIPT).is_file(), "local-changes")
        require(all((managed / name).resolve() == managed / name for name in (CLI, HELPER, RECEIPT)),
                "local-changes")
        return [managed]
    roots = []
    for host in (".claude", ".agents"):
        base = root / host / "skills"
        if not (base / "cds" / "cli" / "cdscli.py").is_file():
            continue
        # A sibling host can alias an installation. Never follow it as a second write target.
        if base.resolve() != base or (base / "cds").is_symlink():
            continue
        require((base / RECEIPT).resolve() == base / RECEIPT and (base / CLI).resolve() == base / CLI,
                "local-changes")
        roots.append(base)
    require(roots and (bootstrap or any((base / HELPER) == helper for base in roots)),
            "unmanaged")
    return roots


def unchanged(base, name, sha):
    path = base / name
    require(path.resolve() == path and not path.is_symlink(), "local-changes")
    if sha is None:
        require(not path.exists(), "local-changes")
        return
    require(path.is_file(), "local-changes")
    data = path.read_bytes()
    if digest(data) != sha:
        # Match setup-check's Windows text normalization, never normalize binary files.
        require((path.name == ".gitignore" or path.suffix in {".md", ".json", ".py", ".mjs", ".cjs"})
                and b"\0" not in data and b"\r\n" in data and digest(data.replace(b"\r\n", b"\n")) == sha,
                "local-changes")
        data.decode("utf-8")


def check_storage(private):
    """Neither an existing checkout nor the index may own this private runtime."""
    root = private.parent
    require(private.resolve() == private, "local-changes")
    if (root / ".git").exists():
        for args in (("--cached",), ("--others", "--exclude-standard")):
            require(not git(root, "ls-files", "-z", *args, "--", ".cds/skill-backups", ".cds/" + MANAGED),
                    "local-changes")
    for path in (private / "skill-backups", private / MANAGED):
        require(not path.is_symlink() and not os.path.lexists(path / ".git"), "local-changes")
        ignore = path / ".gitignore"
        if os.path.lexists(ignore):
            require(not ignore.is_symlink() and ignore.read_bytes() in (b"*\n", b"*\r\n"), "local-changes")
        elif path == private / MANAGED:
            require(not path.exists(), "local-changes")


@contextmanager
def update_lock(private):
    backups = private / "skill-backups"
    require(not os.path.lexists(backups / "pending"), "restore-required")
    check_storage(private)
    backups.mkdir(mode=0o700, exist_ok=True)
    ignore = backups / ".gitignore"
    try:
        with ignore.open("x") as file:
            file.write("*\n")
    except FileExistsError:
        pass
    # Kernel releases the lock if the process exits unexpectedly.
    lock = backups / "update.lock"
    require(not lock.is_symlink(), "local-changes")
    with lock.open("a+b") as file:
        deadline = time.monotonic() + 1.5
        while True:
            try:
                if os.name == "nt":
                    import msvcrt
                    msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise Skip("busy")
                time.sleep(.05)
        require(not os.path.lexists(backups / "pending"), "restore-required")
        yield backups


@contextmanager
def defer_termination():
    # A signal can arrive after replace() but before rollback bookkeeping. Only
    # interrupt between complete steps, and let rollback itself finish unimpeded.
    stopped = False

    def stop(*_):
        nonlocal stopped
        stopped = True

    def checkpoint():
        require(not stopped, "interrupted")

    previous = {}
    try:
        for sig in (signal.SIGINT, signal.SIGTERM, getattr(signal, "SIGHUP", None)):
            if sig is not None:
                previous[sig] = signal.signal(sig, stop)
        yield checkpoint
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)


def install(roots, incoming, remote, backups):
    require(roots == [backups.parent / MANAGED / "skills"], "local-changes")
    check_storage(backups.parent)
    # Re-read under the lock. A second caller or a local editor may have won the race.
    plan = []
    for base in roots:
        raw = (base / RECEIPT).read_bytes()
        old = manifest(raw, legacy=True)
        if version(old["version"]) >= version(remote):
            continue
        check_cli((base / CLI).read_bytes(), old["version"])
        hashes = {**old["files"], RECEIPT: digest(raw)}
        for name in incoming.keys() | hashes.keys():
            unchanged(base, name, hashes.get(name))
        plan.append((base, hashes))
    if not plan:
        return "current"
    backup = Path(tempfile.mkdtemp(prefix="cds-bundle-", dir=backups))
    changes = []
    with tempfile.TemporaryDirectory(dir=backups) as tmp:
        for base, hashes in plan:
            host = base.parent.name
            for name in sorted(hashes.keys() | incoming.keys(), key=lambda s: (s == RECEIPT, s == CLI, s)):
                target = base / name
                saved = backup / host / "skills" / name
                staged = Path(tmp) / host / name
                if name in hashes:
                    saved.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(target, saved)
                    unchanged(backup / host / "skills", name, hashes[name])
                if name in incoming:
                    content, execute = incoming[name]
                    if hashes.get(name) == digest(content):
                        continue
                    staged.parent.mkdir(parents=True, exist_ok=True)
                    staged.write_bytes(content)
                    staged.chmod(0o644 | execute)
                changes.append((base, name, hashes.get(name), staged, saved))
        promote(changes, incoming, backup)
    return "updated"


def promote(changes, incoming, backup):
    applied = []
    pending = backup.parent / "pending"
    with defer_termination() as checkpoint:
        # Hard termination cannot run a handler. A surviving marker blocks the
        # next invocation even when the server is offline or the receipt is new.
        with pending.open("x") as marker:
            marker.write(backup.name + "\n")
        try:
            checkpoint()
            for base, name, sha, staged, saved in changes:
                target = base / name
                unchanged(base, name, sha)
                if name in incoming:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    os.replace(staged, target)
                else:
                    target.unlink()
                applied.append((target, saved))
                checkpoint()
        except BaseException:
            failed = False
            for target, saved in reversed(applied):
                try:
                    if saved.exists():
                        os.replace(saved, target)
                    else:
                        target.unlink()
                except OSError:
                    failed = True
            if not failed:
                pending.unlink()
            raise
        # A committed release must not be rolled back if only marker cleanup fails.
        pending.unlink()


def regular_snapshot(path):
    require(path.resolve() == path, "local-changes")
    meta = path.lstat()
    require(stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1, "local-changes")
    return (meta.st_dev, meta.st_ino, meta.st_size, meta.st_mtime_ns, meta.st_ctime_ns,
            stat.S_IMODE(meta.st_mode))


def git_original(root, path, original, mode, old_digest):
    """Only a tracked file with an unchanged stage-0 entry and a plain worktree edit."""
    relative = path.relative_to(root).as_posix()
    args = ("--no-optional-locks",)
    tree = git(root, *args, "ls-tree", "-z", "HEAD", "--", relative)
    parts = tree.split(b"\t", 1)
    require(len(parts) == 2 and parts[1] == relative.encode() + b"\0", "local-changes")
    kind, obj, oid = parts[0].split()
    require(kind in (b"100644", b"100755") and obj == b"blob", "local-changes")
    require(WINDOWS or (kind == b"100755") == bool(mode & 0o100), "local-changes")
    index = git(root, *args, "ls-files", "-v", "--stage", "-z", "--", relative)
    require(index == b"H " + kind + b" " + oid + b" 0\t" + parts[1], "local-changes")
    raw = git(root, *args, "cat-file", "blob", oid.decode())
    if raw != original:
        # The old full-bundle updater accepted CRLF checkouts. Require the
        # exact checkout bytes from Git, never a custom filter or a loose match.
        require(b"\0" not in raw and b"\r" not in raw
                and raw.replace(b"\n", b"\r\n") == original, "local-changes")
        attrs = git(root, *args, "check-attr", "-z", "filter", "working-tree-encoding", "ident", "--", relative)
        values = attrs.split(b"\0")[2::3]
        require(len(values) == 3 and all(v in (b"unspecified", b"unset") for v in values), "local-changes")
        require(git(root, *args, "cat-file", "--filters", "--path=" + relative, oid.decode()) == original,
                "local-changes")
    require(old_digest in (digest(original), digest(raw)), "local-changes")
    status = git(root, *args, "status", "--porcelain=v1", "-z", "--", relative)
    require(status == b" M " + parts[1], "local-changes")


def v25_candidates(base, backups, host, standalone):
    # Explicit updates use a timestamp and a different directory layout.
    # The automatic updater used mkdtemp and stored a separate tree per host.
    candidates = []
    for folder in backups.glob("cds-bundle-*"):
        saved = folder / host / "skills"
        if (re.fullmatch(r"cds-bundle-[a-z0-9_]{8}", folder.name)
                and os.path.lexists(saved / CLI)
                and os.path.lexists(saved / RECEIPT) != standalone):
            candidates.append(saved)
    require(len(candidates) == 1, "ambiguous-backup")
    saved = candidates[0]
    regular_snapshot(base / RECEIPT)
    if standalone:
        receipt = json.loads((base / RECEIPT).read_bytes())
        require(receipt["format"] == "agent-skills" and "files" not in receipt
                and "updatePolicy" not in receipt and set(receipt["skills"]) == EARLY_SKILLS)
        regular_snapshot(saved / CLI)
        original = digest((saved / CLI).read_bytes())
        require(original in EARLY_CLI and EARLY_CLI[original] == receipt["version"])
        return saved, [(CLI, original, V25_ENTRY)]

    # A full in-place upgrade has a pre-upgrade receipt. The pinned release
    # file map, not editable JSON, identifies each generated file independently.
    regular_snapshot(saved / RECEIPT)
    before = (saved / RECEIPT).read_bytes()
    after = (base / RECEIPT).read_bytes()
    old = manifest(before, legacy=True)
    new = manifest(after, legacy=True)
    require(version(old["version"]) < (0, 27, 25) and new["version"] == "0.27.25")
    require(digest(json.dumps(new["files"], sort_keys=True, separators=(",", ":")).encode()) == V25_FILES)
    items = [(name, old["files"][name], sha) for name, sha in new["files"].items()
             if name in old["files"] and old["files"][name] != sha]
    if digest(after) in V25_RECEIPTS:
        items.append((RECEIPT, digest(before), digest(after)))
    return saved, items


def restore_v25_file(root, path, saved, old_digest, generated_digest, binding, proof, backups):
    original_stat = regular_snapshot(saved)
    target_stat = regular_snapshot(path)
    mode = target_stat[-1]
    # Win32 stat exposes writable regular files as 0666, without Git's execute bit.
    require(mode in ((0o666,) if WINDOWS else (0o644, 0o755)) and original_stat[-1] == mode, "local-changes")
    require(target_stat[3] <= proof[3], "local-changes")
    original = saved.read_bytes()
    require(digest(path.read_bytes()) == generated_digest, "local-changes")
    with tempfile.TemporaryDirectory(dir=backups) as tmp:
        staged = Path(tmp) / "original"
        staged.write_bytes(original)
        staged.chmod(mode)
        git_original(root, path, original, mode, old_digest)
        # A concurrent edit or replacement while Git was reading cancels this file only.
        require(regular_snapshot(binding) == proof and regular_snapshot(saved) == original_stat
                and regular_snapshot(path) == target_stat and digest(path.read_bytes()) == generated_digest
                and regular_snapshot(path) == target_stat, "local-changes")
        os.replace(staged, path)


def recover_v25(root, backups, origin, project):
    """One pass under the updater lock, only after the managed replacement is usable."""
    managed = root / ".cds" / MANAGED
    binding = managed / "binding.json"
    marker = managed / V25_MARK
    if os.path.lexists(marker) or not binding.is_file() or not (root / ".git").exists():
        return
    proof = regular_snapshot(binding)
    state = json.loads(binding.read_bytes())
    standalone = state.get("entry") == V25_ENTRY and "source" not in state
    entries = state.get("entries", {}) if state.get("source") == "credentials" else {}
    hosts = [h for h in (".agents", ".claude") if (
        (standalone and isinstance(state.get("launchers"), list) and h in state["launchers"])
        or entries.get(h) == V25_ENTRY)]
    if not hosts:
        return
    require(bound_host(root, origin, project, managed=True) == origin, "binding-conflict")
    check_storage(root / ".cds")
    runtime = managed / "skills"
    receipt = manifest((runtime / RECEIPT).read_bytes())
    require(version(receipt["version"]) >= (0, 27, 27) and receipt.get("updateProtocol") == PROTOCOL)
    for name in (CLI, HELPER):
        unchanged(runtime, name, receipt["files"][name])
    # Keep completed decisions across interruptions, including deliberate skips.
    # Only an atomic rename after the last candidate declares the pass finished.
    pending = managed / (V25_MARK + ".partial")
    decisions = {"version": "0.27.25", "restored": [], "skipped": []}
    if os.path.lexists(pending):
        regular_snapshot(pending)
        decisions = json.loads(pending.read_bytes())
        require(decisions["version"] == "0.27.25" and all(
            isinstance(decisions[k], list) and all(isinstance(p, str) for p in decisions[k])
            for k in ("restored", "skipped")), "local-changes")
    done = set(decisions["restored"] + decisions["skipped"])
    with tempfile.TemporaryDirectory(dir=backups) as tmp:
        def checkpoint():
            staged = Path(tmp) / "decisions.json"
            staged.write_text(json.dumps(decisions), encoding="utf-8")
            require(regular_snapshot(binding) == proof, "binding-conflict")
            os.replace(staged, pending)

        checkpoint()
        for host in hosts:
            base = root / host / "skills"
            if host in done:
                continue
            try:
                saved, changes = v25_candidates(base, backups, host, standalone)
            except (Skip, OSError, ValueError, TypeError, KeyError):
                decisions["skipped"].append(host)
                checkpoint()
                continue
            for name, before, after in changes:
                relative = f"{host}/skills/{name}"
                if relative in done:
                    continue
                try:
                    restore_v25_file(root, base / name, saved / name, before, after, binding, proof, backups)
                except (Skip, OSError, ValueError, subprocess.CalledProcessError):
                    decisions["skipped"].append(relative)
                else:
                    decisions["restored"].append(relative)
                checkpoint()
        require(not os.path.lexists(marker), "local-changes")
        os.replace(pending, marker)


def update(*, host=None, project=None, bootstrap=False, archive=None, entry=None):
    if os.environ.get("CDSCLI_NO_AUTO_UPDATE"):
        return "disabled"
    root = workspace()
    roots = installed_roots(root, bootstrap, entry)
    managed = roots == [root / ".cds" / MANAGED / "skills"]
    origin = bound_host(root, host, project, managed=managed)
    # Discovery is anonymous and can run concurrently. Check the workspace
    # under the lock even on network failure, before allowing old-CLI fallback.
    try:
        info = json.loads(download(origin + DISCOVERY, 128 * 1024, 3))
    except Exception:
        info = None
    with update_lock(root / ".cds") as backups:
        try:
            require(info is not None, "unavailable")
            status = update_locked(root, roots, origin, host, project, bootstrap, archive, info, backups)
            policy = info.get("skillUpdate")
            if (status in ("current", "updated") and isinstance(policy, dict)
                    and policy.get("policy") == POLICY and policy.get("protocol") == PROTOCOL):
                try:
                    recover_v25(root, backups, origin, project)
                except (Skip, OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError):
                    # Missing evidence cannot invalidate an otherwise successful upgrade.
                    pass
            return status
        finally:
            require(not os.path.lexists(backups / "pending"), "restore-required")


def update_locked(root, roots, origin, host, project, bootstrap, archive, info, backups):
    managed = roots == [root / ".cds" / MANAGED / "skills"]
    require(bound_host(root, host, project, managed=managed) == origin, "binding-conflict")
    remote = info.get("cliVersion")
    local = []
    for base in roots:
        require((base / RECEIPT).is_file(), "local-changes")
        receipt = manifest((base / RECEIPT).read_bytes(), legacy=True)
        check_cli((base / CLI).read_bytes(), receipt["version"])
        local.append(version(receipt["version"]))
    if min(local) >= version(remote):
        return "current"
    incoming = verified_package(origin, info, archive, bootstrap)
    require(bound_host(root, host, project, managed=managed) == origin, "binding-conflict")
    if managed:
        return install(roots, incoming, remote, backups)
    # The source is a receipt and a launcher, never a write target. Keep
    # the old collision checks even though the new tree is published separately.
    target = root / ".cds" / MANAGED
    if target.exists():  # A peer published while we waited for the lock.
        require(bound_host(root, host, project, managed=True) == origin, "binding-conflict")
        return install([target / "skills"], incoming, remote, backups)
    auth = json.loads((root / ".cds/credentials.json").read_bytes())
    entries = {}
    for base in roots:
        receipt = manifest((base / RECEIPT).read_bytes(), legacy=True)
        require(version(receipt["version"]) <= version(remote), "local-changes")
        for name in incoming.keys() | receipt["files"].keys():
            if name != RECEIPT:
                unchanged(base, name, receipt["files"].get(name))
        entries[base.parent.name] = digest((base / CLI).read_bytes())
    binding = {"host": origin, "projectId": auth["projectId"], "source": "credentials", "entries": entries}

    def recheck():
        require(bound_host(root, host, auth["projectId"]) == origin, "binding-conflict")

    return publish_managed(backups, incoming, binding, recheck)


def verified_package(origin, info, archive=None, bootstrap=False):
    remote = info["cliVersion"]
    policy = info.get("skillUpdate", {})
    require(policy.get("protocol") == PROTOCOL and policy.get("policy"))
    require(policy.get("policy") == POLICY, "permission-required")
    require(policy.get("archive") == ARCHIVE and policy.get("installer") == "skills/" + HELPER
            and set(info["installedSkills"]) == SKILLS and not info.get("error")
            and version(info["minCliVersion"]) <= version(remote))
    if archive:
        require(bootstrap and archive.stat().st_size <= MAX_PACK)
        data = archive.read_bytes()
    else:
        data = download(origin + ARCHIVE, MAX_PACK, 10)
    require(digest(data) == policy["sha256"])
    return unpack(data, remote)


def early_installations(root):
    """A version-only receipt proves layout, never ownership of any project file."""
    for host in (".agents", ".claude"):
        base = root / host / "skills"
        receipt = base / RECEIPT
        if not receipt.is_file() or receipt.resolve() != receipt:
            continue
        try:
            old = json.loads(receipt.read_bytes())
            if "files" in old or "updatePolicy" in old:
                continue
            require(old["format"] == "agent-skills" and set(old["skills"]) == EARLY_SKILLS)
            require(version(old["version"]) <= (0, 16, 10))
            require(all((base / p).resolve() == base / p and (base / p).is_file()
                        for p in (CLI, "cds/SKILL.md")))
            check_cli((base / CLI).read_bytes(), old["version"])
        except (KeyError, ValueError, TypeError, OSError, Skip):
            continue
        yield base, old["version"]


def publish_managed(backups, incoming, binding, recheck):
    """Publish the complete verified bundle atomically, without patching either host."""
    private = backups.parent
    managed = private / MANAGED
    with tempfile.TemporaryDirectory(dir=backups) as tmp:
        stage = Path(tmp) / MANAGED
        for name, (content, execute) in incoming.items():
            file = stage / "skills" / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(content)
            file.chmod(0o644 | execute)
        (stage / ".gitignore").write_text("*\n", encoding="utf-8")
        (stage / "binding.json").write_text(json.dumps(binding) + "\n", encoding="utf-8")
        recheck()
        check_storage(private)
        require(not os.path.lexists(managed), "local-changes")
        stage.rename(managed)
    return "updated"


def first_use_binding(root, host, project, repository):
    private = root / ".cds"
    require(root != Path.home().resolve() and not private.is_symlink()
            and not (root / "cds/src/routes/bootstrap.ts").is_file()
            and not os.path.lexists(private / "active-instance.json"), "unbound")
    check_binding_source(root)
    origin = canonical_origin(host)
    require(canonical_origin(os.environ.get("CDS_HOST")) == origin
            and os.environ.get("CDS_PROJECT_ID", project) == project
            and repository_fingerprint(root) == repository, "binding-conflict")
    for name in ("credentials.json", "connection.json"):
        file = private / name
        require(not file.is_symlink(), "binding-conflict")
        if file.exists():
            saved = json.loads(file.read_bytes())
            require(canonical_origin(saved.get("host")) == origin
                    and saved.get("projectId") == project, "binding-conflict")
    return origin


def on_project_read(host, project, repository, task_version=None):
    """Only called after the authenticated project response matched this Git origin."""
    root = workspace()
    private = root / ".cds"
    managed = private / MANAGED
    if os.environ.get("CDSCLI_NO_AUTO_UPDATE"):
        return
    if os.path.lexists(managed):
        # A v1 runtime cannot install a v2 archive. The trusted task CLI can
        # refresh that runtime directly, without replaying the authenticated GET.
        receipt = managed / "skills" / RECEIPT
        require(receipt.resolve() == receipt and receipt.is_file(), "local-changes")
        active = json.loads(receipt.read_bytes())
        binding = managed / "binding.json"
        needs_recovery = (task_version and version(task_version) >= (0, 27, 27)
                          and not os.path.lexists(managed / V25_MARK)
                          and binding.is_file() and binding.resolve() == binding
                          and V25_ENTRY.encode() in binding.read_bytes())
        if task_version and (version(active["version"]) < version(task_version) or needs_recovery):
            require(repository_fingerprint(root) == repository, "binding-conflict")
            return update(host=host, project=project, bootstrap=True)
        return
    installs = list(early_installations(root))
    if not installs:
        if (root / ".cds/credentials.json").is_file() and any(
                (root / host / "skills" / RECEIPT).is_file() for host in (".agents", ".claude")):
            return update(host=host, project=project, bootstrap=True)
        return
    origin = first_use_binding(root, host, project, repository)
    info = json.loads(download(origin + DISCOVERY, 128 * 1024, 10))
    require(version(info["cliVersion"]) > max(version(v) for _, v in installs))
    first_use_binding(root, host, project, repository)
    incoming = verified_package(origin, info)
    private.mkdir(mode=0o700, exist_ok=True)
    with update_lock(private) as backups:
        if os.path.lexists(managed):
            return
        def recheck():
            require(installs == list(early_installations(root)), "local-changes")
            first_use_binding(root, host, project, repository)

        binding = {"host": origin, "projectId": project, "repository": repository}
        return publish_managed(backups, incoming, binding, recheck)


def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--bootstrap", action="store_true")
    mode.add_argument("--bound-project", action="store_true")
    mode.add_argument("--check-origin", action="store_true")
    mode.add_argument("--check-source", action="store_true", help=argparse.SUPPRESS)
    mode.add_argument("--after-project-read", nargs=2, help=argparse.SUPPRESS)
    parser.add_argument("--entry", type=Path, help=argparse.SUPPRESS)
    parser.add_argument("--archive", type=Path)
    parser.add_argument("--host")
    parser.add_argument("--project")
    args = parser.parse_args()
    try:
        require(not args.entry or (__file__ == "<stdin>" and sys.flags.isolated and args.entry.is_absolute()),
                "unbound")
        if args.check_source:
            check_binding_source(workspace())
            print(json.dumps({"status": "private"}))
            return
        if args.after_project_read:
            # The task CLI already verified the authenticated response. Pass
            # only the repository fingerprint and version, never repeat the GET.
            require(args.entry and args.host and args.project and not args.archive, "unbound")
            on_project_read(args.host, args.project, *args.after_project_read)
            print(json.dumps({"status": "checked"}))
            return
        if args.check_origin:
            root = workspace()
            origin = bound_host(root, None, None, managed=os.path.lexists(root / ".cds" / MANAGED))
            print(json.dumps({"origin": origin}))
            return
        if args.bound_project:
            require((workspace() / ".git").exists() and not args.archive, "unbound")
        require(not args.bootstrap or args.host, "unbound")
        status = update(host=args.host, project=args.project, bootstrap=args.bootstrap or args.bound_project,
                        archive=args.archive, entry=args.entry)
    except Skip as exc:
        status = str(exc)
    except Exception:
        status = "unavailable"
    result = {"status": status}
    if status in ("current", "updated") and (workspace() / ".cds" / MANAGED / "skills" / RECEIPT).is_file():
        result["skillsRoot"] = str(workspace() / ".cds" / MANAGED / "skills")
    print(json.dumps(result))
    if status == "restore-required" or (args.bootstrap and status not in ("current", "updated")):
        sys.exit(1)


if __name__ == "__main__":
    main()
