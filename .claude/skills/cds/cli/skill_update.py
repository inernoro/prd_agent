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
    return next((p for p in (cwd, *cwd.parents) if (p / ".git").exists()), cwd)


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


def bound_host(root, host, project):
    private = root / ".cds"
    file = private / "credentials.json"
    require(root != Path.home().resolve() and not private.is_symlink() and not file.is_symlink()
            and file.is_file() and not (private / "active-instance.json").exists(), "unbound")
    auth = json.loads(file.read_bytes())
    origin = canonical_origin(auth["host"])
    require(auth.get("projectId") and auth.get("projectKey"), "unbound")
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
    require(receipt["version"] == expected and files.keys() == set(receipt["files"]) | {RECEIPT})
    for name, sha in receipt["files"].items():
        require(digest(files[name][0]) == sha)
    check_cli(files[CLI][0], expected)
    # Catch incompatible Python syntax before replacing a working CLI.
    for name in (CLI, HELPER):
        compile(files[name][0], name, "exec")
    return files


def installed_roots(root, bootstrap):
    require(not (root / "cds/src/routes/bootstrap.ts").is_file(), "source")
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
    require(roots and (bootstrap or any((base / HELPER) == Path(__file__).resolve() for base in roots)),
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


@contextmanager
def update_lock(private):
    backups = private / "skill-backups"
    require(not backups.is_symlink(), "local-changes")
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
            pending.unlink()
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


def update(*, host=None, project=None, bootstrap=False, archive=None):
    if os.environ.get("CDSCLI_NO_AUTO_UPDATE"):
        return "disabled"
    root = workspace()
    roots = installed_roots(root, bootstrap)
    origin = bound_host(root, host, project)
    # Discovery is anonymous and can run concurrently. Check the workspace
    # under the lock even on network failure, before allowing old-CLI fallback.
    try:
        info = json.loads(download(origin + DISCOVERY, 128 * 1024, 3))
    except Exception:
        info = None
    with update_lock(root / ".cds") as backups:
        try:
            require(info is not None, "unavailable")
            return update_locked(root, roots, origin, host, project, bootstrap, archive, info, backups)
        finally:
            require(not os.path.lexists(backups / "pending"), "restore-required")


def update_locked(root, roots, origin, host, project, bootstrap, archive, info, backups):
    remote = info.get("cliVersion")
    local = []
    for base in roots:
        require((base / RECEIPT).is_file(), "local-changes")
        receipt = manifest((base / RECEIPT).read_bytes(), legacy=True)
        check_cli((base / CLI).read_bytes(), receipt["version"])
        local.append(version(receipt["version"]))
    if min(local) >= version(remote):
        return "current"
    policy = info.get("skillUpdate", {})
    require(policy.get("protocol") == "cds-skill-update.v1" and policy.get("policy"))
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
    incoming = unpack(data, remote)
    require(bound_host(root, host, project) == origin, "binding-conflict")
    return install(roots, incoming, remote, backups)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--bootstrap", action="store_true")
    parser.add_argument("--archive", type=Path)
    parser.add_argument("--host")
    parser.add_argument("--project")
    args = parser.parse_args()
    try:
        require(not args.bootstrap or args.host, "unbound")
        status = update(**vars(args))
    except Skip as exc:
        status = str(exc)
    except Exception:
        status = "unavailable"
    print(json.dumps({"status": status}))
    if status == "restore-required" or (args.bootstrap and status not in ("current", "updated")):
        sys.exit(1)


if __name__ == "__main__":
    main()
