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
# SHA-256 of the actual upstream CLI, never of a project's working tree.
# git log --first-parent 6aec8efa8a^..7dc75e89e5^ -- .claude/skills/cds/cli/cdscli.py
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


def git(root, *args):
    return subprocess.run(["git", *args], cwd=root, check=True, capture_output=True, timeout=10).stdout


def repository_fingerprint(root):
    origin = git(root, "remote", "get-url", "origin").strip()
    require(origin, "unbound")
    return digest(origin)


def bound_host(root, host, project, *, managed=False):
    private = root / ".cds"
    file = private / "credentials.json"
    require(root != Path.home().resolve() and not private.is_symlink() and not file.is_symlink()
            and not os.path.lexists(private / "active-instance.json"), "unbound")
    if managed:
        state = private / MANAGED / "binding.json"
        require(state.resolve() == state and state.is_file(), "unbound")
        auth = json.loads(state.read_bytes())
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
    managed = root / ".cds" / MANAGED / "skills"
    if (managed / HELPER) == Path(__file__).resolve() or (bootstrap and (managed / RECEIPT).is_file()):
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


def promote(changes, incoming, backup, *, publish=None):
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
            if publish is not None:
                publish()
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


def update(*, host=None, project=None, bootstrap=False, archive=None):
    if os.environ.get("CDSCLI_NO_AUTO_UPDATE"):
        return "disabled"
    root = workspace()
    roots = installed_roots(root, bootstrap)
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
    incoming = verified_package(origin, info, archive, bootstrap)
    managed = roots == [root / ".cds" / MANAGED / "skills"]
    require(bound_host(root, host, project, managed=managed) == origin, "binding-conflict")
    return install(roots, incoming, remote, backups)


def verified_package(origin, info, archive=None, bootstrap=False):
    remote = info["cliVersion"]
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


def clean_launcher(root, base, old_version):
    path = base / CLI
    raw = path.read_bytes()
    sha = digest(raw)
    if EARLY_CLI.get(sha) != old_version:
        return None
    # The worktree, index and HEAD must agree. Never adopt an untracked file,
    # even when it happens to match a different official version.
    relative = path.relative_to(root).as_posix()
    try:
        if (git(root, "show", "HEAD:" + relative) == raw == git(root, "show", ":" + relative)
                and not git(root, "status", "--porcelain", "--", relative)):
            return sha
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def first_use_binding(root, host, project, repository):
    private = root / ".cds"
    require(root != Path.home().resolve() and not private.is_symlink()
            and not (root / "cds/src/routes/bootstrap.ts").is_file()
            and not os.path.lexists(private / "active-instance.json"), "unbound")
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


def on_project_read(host, project, repository):
    """Only called after the authenticated project response matched this Git origin."""
    root = workspace()
    private = root / ".cds"
    managed = private / MANAGED
    if os.environ.get("CDSCLI_NO_AUTO_UPDATE") or os.path.lexists(managed):
        return
    installs = list(early_installations(root))
    if not installs:
        return
    origin = first_use_binding(root, host, project, repository)
    info = json.loads(download(origin + DISCOVERY, 128 * 1024, 10))
    require(version(info["cliVersion"]) > max(version(v) for _, v in installs))
    incoming = verified_package(origin, info)
    private.mkdir(mode=0o700, exist_ok=True)
    with update_lock(private) as backups:
        if os.path.lexists(managed):
            return
        require(installs == list(early_installations(root)), "local-changes")
        with tempfile.TemporaryDirectory(dir=backups) as tmp:
            stage = Path(tmp) / MANAGED
            for name, (content, execute) in incoming.items():
                file = stage / "skills" / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(content)
                file.chmod(0o644 | execute)
            (stage / ".gitignore").write_text("*\n", encoding="utf-8")
            # No credentials and no per-project file hashes are sent to the server.
            binding = {"host": origin, "projectId": project, "repository": repository,
                       "entry": digest(incoming[CLI][0]), "launchers": []}
            changes = []
            for base, old_version in installs:
                sha = clean_launcher(root, base, old_version)
                if not sha:
                    continue
                if not changes:
                    backup = Path(tempfile.mkdtemp(prefix="cds-bundle-", dir=backups))
                key = base.parent.name
                saved = backup / key / "skills" / CLI
                saved.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(base / CLI, saved)
                unchanged(backup / key / "skills", CLI, sha)
                target = Path(tmp) / key
                shutil.copy2(stage / "skills" / CLI, target)
                target.chmod((base / CLI).stat().st_mode & 0o777)
                changes.append((base, CLI, sha, target, saved))
                binding["launchers"].append(key)
            (stage / "binding.json").write_text(json.dumps(binding) + "\n", encoding="utf-8")
            # The standalone CLI remains usable until this final atomic rename.
            # No persistent installation is advertised on a rolled-back switch.
            def publish():
                first_use_binding(root, host, project, repository)
                require(not os.path.lexists(managed), "local-changes")
                stage.rename(managed)

            if changes:
                promote(changes, incoming, backup, publish=publish)
            else:
                publish()
    return "updated"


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
