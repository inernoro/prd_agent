"""Exercise the actual CLI, Node preflight and legacy migration against a public package server."""
import importlib.util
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
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest

SOURCE = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("update", SOURCE / "cli/skill_update.py")
up = importlib.util.module_from_spec(spec)
spec.loader.exec_module(up)
KEY = "fixture-credential-must-not-be-in-downloads"
FRESH = "cds/scripts/skill-fresh.mjs"
TASK_VERSION = re.search(r'^VERSION = "([\d.]+)"', (SOURCE / "cli/cdscli.py").read_text(), re.M)[1]


def test_updater_uses_the_same_workspace_as_the_cli_under_empty_git_mount(tmp_path, monkeypatch):
    (tmp_path / ".git").mkdir()
    folder = tmp_path / "project"
    folder.mkdir()
    monkeypatch.chdir(folder)
    assert up.workspace() == folder
    subprocess.run(["git", "init", "-q"], check=True)
    (folder / "nested").mkdir()
    monkeypatch.chdir(folder / "nested")
    assert up.workspace() == folder


def package(version, legacy=False):
    files = {name + "/SKILL.md": (name + " " + version + "\n").encode() for name in up.SKILLS}
    files[up.CLI] = re.sub(rb'^VERSION = "[^"]+"', b'VERSION = "' + version.encode() + b'"',
                           (SOURCE / "cli/cdscli.py").read_bytes(), count=1, flags=re.M)
    if legacy:
        files["cds/retired.md"] = b"obsolete"
    else:
        files[up.HELPER] = (SOURCE / "cli/skill_update.py").read_bytes()
        files[FRESH] = (SOURCE / "scripts/skill-fresh.mjs").read_bytes()
    receipt = {"format": "agent-skills", "skills": sorted(up.SKILLS), "version": version,
               "files": {name: up.digest(content) for name, content in files.items()}}
    if not legacy:
        receipt["updatePolicy"] = up.POLICY
        receipt["updateProtocol"] = up.PROTOCOL
    files[up.RECEIPT] = json.dumps(receipt).encode()
    return files


def archive(files):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
        for name, content in files.items():
            item = tarfile.TarInfo("skills/" + name)
            if content is None:
                item.type = tarfile.SYMTYPE
                item.linkname = "../../../outside"
            else:
                item.size = len(content)
            tar.addfile(item, io.BytesIO(content or b""))
    return buffer.getvalue()


def install(base, files):
    for name, content in files.items():
        (base / name).parent.mkdir(parents=True, exist_ok=True)
        (base / name).write_bytes(content)


def snapshot(base):
    return {p.relative_to(base).as_posix(): p.read_bytes() for p in base.rglob("*") if p.is_file()}


@pytest.fixture
def site(tmp_path, monkeypatch):
    for key in list(os.environ):
        if key.startswith(("CDS", "_CDS")) or key == "AI_ACCESS_KEY":
            monkeypatch.delenv(key)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    run("git", "init", "-q")
    (tmp_path / ".cds").mkdir()
    bundle = archive(package("0.27.25"))
    state = SimpleNamespace(root=tmp_path, base=tmp_path / ".agents/skills", bundle=bundle, requests=[],
                            policy="reuse-existing", sha=up.digest(bundle), version="0.27.25", status=200)

    state.managed = tmp_path / ".cds" / up.MANAGED
    state.protocol = up.PROTOCOL

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            state.requests.append((self.path, self.headers.get("X-AI-Access-Key"),
                                   self.headers.get("X-CdsCli-Version"), payload))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"folder":{"id":"f1","name":"test"}}')

        def do_GET(self):
            state.requests.append((self.path, self.headers.get("X-AI-Access-Key"),
                                   self.headers.get("X-CdsCli-Version")))
            status = 200
            if self.path == up.DISCOVERY:
                status = state.status
                data = json.dumps({"cliVersion": state.version, "minCliVersion": "0.17.5",
                                   "installedSkills": sorted(up.SKILLS), "skillUpdate": {
                                       "protocol": state.protocol, "policy": state.policy, "sha256": state.sha,
                                       "archive": up.ARCHIVE, "installer": "skills/" + up.HELPER}}).encode()
            elif self.path == up.ARCHIVE:
                data = state.bundle
            elif self.path == "/api/projects":
                data = b'{"projects":[{"id":"project-a"}]}'
            elif self.path == "/api/projects/project-a":
                reply = {"id": "project-a", "gitRepoUrl": state.repo}
                if state.protocol == up.PROTOCOL and self.headers.get("X-CdsCli-Version") == "0.27.25":
                    reply["skillMaintenance"] = {"kind": "cds.bound-project.v1", "discovery": up.DISCOVERY,
                                                 "scope": "current-binding"}
                data = json.dumps(reply).encode()
            else:
                status, data = 404, b"{}"
            self.send_response(status)
            if status == 302:
                self.send_header("Location", state.origin + "/redirect")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    state.origin = "http://127.0.0.1:" + str(server.server_port)
    state.credentials = tmp_path / ".cds/credentials.json"
    state.credentials.write_text(json.dumps({"host": state.origin, "projectId": "project-a", "projectKey": KEY}))
    worker = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .02}, daemon=True)
    worker.start()
    try:
        yield state
    finally:
        server.shutdown()
        server.server_close()
        worker.join()


def run(*args):
    proc = subprocess.run(args, capture_output=True, text=True, timeout=25)
    assert KEY not in proc.stdout + proc.stderr
    assert proc.returncode == 0, proc.stdout + proc.stderr
    return proc


def git_snapshot():
    return tuple(subprocess.check_output(["git", *args]) for args in (
        ["status", "--porcelain=v1", "-z", "--untracked-files=all"], ["ls-files", "-sz"],
        ["diff", "--binary"], ["diff", "--cached", "--binary"]))


def projects(site, base=None):
    output = run(sys.executable, (base or site.base) / up.CLI, "project", "list")
    assert json.loads(output.stdout)["ok"]
    assert "project-a" in output.stdout
    return output


@pytest.fixture
def early(site, monkeypatch):
    site.credentials.unlink()
    site.repo = "https://example.org/team/demo.git"
    monkeypatch.setenv("CDS_HOST", site.origin)
    monkeypatch.setenv("AI_ACCESS_KEY", KEY)
    run("git", "remote", "add", "origin", "git@example.org:team/demo.git")
    site.old = b'VERSION = "0.16.0"\n'
    old = {"format": "agent-skills", "version": "0.16.0", "skills": sorted(up.EARLY_SKILLS)}
    install(site.base, {**{s + "/SKILL.md": b"our instructions" for s in old["skills"]},
                        up.CLI: site.old, up.RECEIPT: json.dumps(old).encode(), "cds/custom.md": b"local"})
    install(site.root / ".claude/skills", {"cds/SKILL.md": b"custom adapter", up.CLI: site.old})
    run("git", "add", ".agents")
    run("git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "commit", "-qm", "fixture")
    site.task = (sys.executable, "-I", "-B", SOURCE / "cli/cdscli.py", "project", "show", "project-a")
    return site


def test_project_read_automatically_migrates_without_credentials_file_or_overwriting_customizations(early):
    before = snapshot(early.base)
    other = snapshot(early.root / ".claude/skills")
    response = run(*early.task)
    assert json.loads(response.stdout)["data"]["id"] == "project-a"
    assert [r[:2] for r in early.requests] == [
        ("/api/projects/project-a", KEY), (up.DISCOVERY, None), (up.ARCHIVE, None)]
    assert snapshot(early.managed / "skills") == package(early.version)
    assert snapshot(early.base) == before and snapshot(early.root / ".claude/skills") == other
    assert not early.credentials.exists()
    assert KEY not in (early.managed / "binding.json").read_text()
    early.requests.clear()
    run(sys.executable, early.managed / "skills" / up.CLI, "project", "show", "project-a")
    assert [r[0] for r in early.requests] == [up.DISCOVERY, "/api/projects/project-a"]


def test_clean_tracked_entry_is_untouched_on_first_use_and_next_release(early, monkeypatch):
    before = git_snapshot()
    run(*early.task)
    assert (early.base / up.CLI).read_bytes() == early.old
    assert git_snapshot() == before
    assert not list((early.root / ".cds/skill-backups").glob("cds-bundle-*"))
    assert (early.base / "cds/SKILL.md").read_bytes() == b"our instructions"
    # A new shell may have neither CDS_HOST nor a project key. Discovery is
    # anonymous, so the verified binding alone suffices, but a conflict stops it.
    helper = early.managed / "skills" / up.HELPER
    monkeypatch.delenv("CDS_HOST")
    monkeypatch.delenv("AI_ACCESS_KEY")
    early.requests.clear()
    assert json.loads(run(sys.executable, helper, "--host", "https://other.example.org").stdout)["status"] == "binding-conflict"
    assert not early.requests
    assert json.loads(run(sys.executable, helper, "--bootstrap", "--host", early.origin).stdout)["status"] == "current"
    assert json.loads(run(sys.executable, helper).stdout)["status"] == "current"
    assert early.requests == [(up.DISCOVERY, None, None)] * 2
    monkeypatch.setenv("CDS_HOST", early.origin)
    monkeypatch.setenv("AI_ACCESS_KEY", KEY)
    early.version = "0.27.26"
    early.bundle = archive(package(early.version))
    early.sha = up.digest(early.bundle)
    early.requests.clear()
    projects(early, early.managed / "skills")
    assert early.requests == [(up.DISCOVERY, None, None), (up.ARCHIVE, None, None),
                              ("/api/projects", KEY, early.version)]
    assert run(sys.executable, early.managed / "skills" / up.CLI, "--version").stdout.strip() == "cdscli " + early.version
    assert git_snapshot() == before
    assert (early.base / up.CLI).read_bytes() == early.old
    assert snapshot(early.managed / "skills") == package(early.version)


@pytest.mark.parametrize("failure", ["staging", "publish"])
def test_failed_first_switch_leaves_next_query_retryable(early, monkeypatch, failure):
    before = snapshot(early.base)
    args = early.origin, "project-a", up.repository_fingerprint(early.root)
    with monkeypatch.context() as tx:
        def fail(*_):
            raise OSError("simulated transient write failure")

        if failure == "staging":
            tx.setattr(Path, "write_bytes", fail)
        else:
            tx.setattr(Path, "rename", fail)
        with pytest.raises(OSError, match="transient"):
            up.on_project_read(*args)
    assert snapshot(early.base) == before
    assert not early.managed.exists() and not (early.root / ".cds/skill-backups/pending").exists()
    assert up.on_project_read(*args) == "updated"
    assert snapshot(early.managed / "skills") == package(early.version)
    assert (early.base / up.CLI).read_bytes() == early.old


@pytest.mark.parametrize("changed", ["worktree", "index", "untracked"])
def test_migration_preserves_user_work_and_git_status(early, changed):
    entry = early.base / up.CLI
    if changed == "untracked":
        run("git", "rm", "--cached", "-q", str(entry))
    else:
        entry.write_bytes(early.old + b"# project\n")
        if changed == "index":
            run("git", "add", str(entry))
            entry.write_bytes(early.old)
    before = snapshot(early.base)
    status = git_snapshot()
    assert up.on_project_read(early.origin, "project-a", up.repository_fingerprint(early.root)) == "updated"
    assert snapshot(early.base) == before
    assert git_snapshot() == status


@pytest.mark.parametrize("reason", ["different-repo", "different-project", "opt-out", "tampered",
                                    "offline", "conflict", "tracked-connection", "active-instance", "symlink", "unknown"])
def test_early_task_preserves_everything_if_unverified(early, monkeypatch, reason):
    if reason == "different-repo":
        early.repo = "https://example.org/team/other"
    elif reason == "different-project":
        monkeypatch.setenv("CDS_PROJECT_ID", "different")
    elif reason == "opt-out":
        monkeypatch.setenv("CDSCLI_NO_AUTO_UPDATE", "1")
    elif reason == "tampered":
        early.sha = "0" * 64
    elif reason == "offline":
        early.status = 503
    elif reason == "conflict":
        (early.root / ".cds/connection.json").write_text(json.dumps({"host": early.origin, "projectId": "x"}))
    elif reason == "tracked-connection":
        (early.root / ".cds/connection.json").write_text(json.dumps({"host": early.origin, "projectId": "project-a"}))
        run("git", "add", "-f", ".cds/connection.json")
    elif reason == "active-instance":
        (early.root / ".cds/active-instance.json").write_text("{}")
    elif reason == "symlink":
        early.managed.symlink_to(early.base, target_is_directory=True)
    elif reason == "unknown":
        (early.base / up.RECEIPT).write_text("{}")
    before = snapshot(early.base)
    run(*early.task)
    assert not (early.managed / "binding.json").exists() and not early.credentials.exists()
    assert snapshot(early.base) == before
    assert sum(req[0] == "/api/projects/project-a" for req in early.requests) == 1
    if reason not in ("tampered", "offline"):
        assert len(early.requests) == 1


def test_existing_v1_runtime_migrates_through_project_read_without_changing_the_checkout(early):
    old = package("0.27.25")
    receipt = json.loads(old[up.RECEIPT])
    del receipt["updateProtocol"]
    old[up.RECEIPT] = json.dumps(receipt).encode()
    install(early.managed / "skills", old)
    binding = {"host": early.origin, "projectId": "project-a", "repository": up.repository_fingerprint(early.root),
               "entry": up.digest(old[up.CLI]), "launchers": [".agents"]}
    install(early.managed, {"binding.json": json.dumps(binding).encode(), ".gitignore": b"*\n"})
    early.version = TASK_VERSION
    early.bundle = archive(package(early.version))
    early.sha = up.digest(early.bundle)
    before = git_snapshot()
    run(*early.task)
    assert snapshot(early.managed / "skills") == package(early.version)
    assert [r[0] for r in early.requests] == ["/api/projects/project-a", up.DISCOVERY, up.ARCHIVE]
    run(*early.task)
    assert len(early.requests) == 4
    assert git_snapshot() == before
    assert (early.base / up.CLI).read_bytes() == early.old


# Only the pinned replay below executes historical code, with fixture credentials and a loopback server.
HISTORY = os.environ.get("CDS_RECOVERY_FIXTURES")


@pytest.fixture(scope="session")
def releases():
    fixtures = {}
    for key, rev, name in (
        ("early", "2973003876685a22001286780ee84d6697f1f24c", up.CLI),
        ("before", "6f6c79bc500ef742772576e72a9ee60e3ab4ec85", up.CLI),
        ("old-receipt", "6f6c79bc500ef742772576e72a9ee60e3ab4ec85", up.RECEIPT),
        ("launcher", "767f6e974325d54d3e6b3c042ca6a829296cdb40", up.CLI),
        ("old-helper", "767f6e974325d54d3e6b3c042ca6a829296cdb40", up.HELPER),
        ("old-fresh", "767f6e974325d54d3e6b3c042ca6a829296cdb40", FRESH),
        ("new-receipt", "767f6e974325d54d3e6b3c042ca6a829296cdb40", up.RECEIPT),
    ):
        fixtures[key] = ((Path(HISTORY) / key).read_bytes() if HISTORY else subprocess.check_output(
            ["git", "-C", str(SOURCE), "show", f"{rev}:.claude/skills/{name}"]))
    assert up.EARLY_CLI[up.digest(fixtures["early"])] == "0.16.0"
    assert up.digest(fixtures["launcher"]) == up.V25_ENTRY
    assert up.digest(fixtures["old-helper"]) == "3d6a151d845cf1976b7b2c88a7edb2e56448f67ec487cfd03d7a9853d6011aea"
    assert up.digest(fixtures["old-fresh"]) == "d5d0b6efec4525d3db34bc3c8aca3c5bd4c94e465a8186b869e43ea91f03222b"
    return fixtures


def commit_skills():
    run("git", "add", ".agents", ".claude")
    run("git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "commit", "-qm", "original")


@pytest.fixture
def legacy_project(early, releases, tmp_path_factory):
    # Generate the actual residue by running the released task against a v1
    # server first. Do not install today's CLI or helper into this project.
    files = {s + "/SKILL.md": s.encode() for s in up.SKILLS}
    files.update({up.CLI: releases["launcher"], up.HELPER: releases["old-helper"], FRESH: releases["old-fresh"]})
    files[up.RECEIPT] = json.dumps({
        "format": "agent-skills", "skills": sorted(up.SKILLS), "version": "0.27.25",
        "files": {k: up.digest(v) for k, v in files.items()}, "updatePolicy": up.POLICY,
    }).encode()
    early.protocol = "cds-skill-update.v1"
    early.bundle = archive(files)
    early.sha = up.digest(early.bundle)
    launcher = early.base / up.CLI
    launcher.write_bytes(releases["early"])
    commit_skills()
    (early.base / "cds/custom.md").write_text("personal")
    run("git", "add", ".agents/skills/cds/custom.md")
    (early.base / "cds/custom.md").write_text("more personal")
    (early.root / "notes.txt").write_text("untracked")
    early.before = git_snapshot()
    task = tmp_path_factory.mktemp("pinned-task")
    install(task, files)
    run(sys.executable, "-I", "-B", task / up.CLI, "project", "show", "project-a")
    assert launcher.read_bytes() == releases["launcher"]
    assert snapshot(early.managed / "skills") == files
    assert git_snapshot() != early.before
    early.protocol = up.PROTOCOL
    early.version = TASK_VERSION
    early.bundle = archive(package(TASK_VERSION))
    early.sha = up.digest(early.bundle)
    early.requests.clear()
    return early


@pytest.mark.parametrize("case", ["clean", "edited", "staged", "disabled", "other-project", "wrong-origin",
                                  "other-repo", "bad-digest", "offline", "permission", "managed-edit"])
def test_slash_cds_pinned_v25_to_current(legacy_project, releases, monkeypatch, case):
    site = legacy_project
    live = site.managed / "skills"
    entry = site.base / up.CLI
    # An unmodified legacy runtime rejects v2 and still delivers the Agent's
    # project response. This by itself must NEVER be counted as migration.
    old = run("node", live / FRESH)
    assert json.loads(old.stdout.splitlines()[0])["reason"] == "invalid-package"
    reply = json.loads(run(sys.executable, "-I", "-B", entry, "project", "show", "project-a").stdout)
    assert reply["data"]["skillMaintenance"]["discovery"] == up.DISCOVERY
    assert (live / up.HELPER).read_bytes() == releases["old-helper"]
    assert not (site.managed / up.V25_MARK).exists()
    if case != "clean":
        monkeypatch.setenv("CDS_PROJECT_ID", "project-a")
    if case in ("edited", "staged"):
        entry.write_bytes(entry.read_bytes() + b"\n# mine\n")
        if case == "staged":
            run("git", "add", str(entry))
    elif case == "disabled":
        monkeypatch.setenv("CDSCLI_NO_AUTO_UPDATE", "1")
    elif case == "other-project":
        monkeypatch.setenv("CDS_PROJECT_ID", "project-b")
    elif case == "wrong-origin":
        monkeypatch.setenv("CDS_HOST", "https://other.example.org")
    elif case == "other-repo":
        run("git", "remote", "set-url", "origin", "git@example.org:team/other.git")
    elif case == "bad-digest":
        site.sha = "0" * 64
    elif case == "offline":
        site.status = 503
    elif case == "permission":
        site.policy = "new-grant"
    elif case == "managed-edit":
        (live / up.HELPER).write_bytes(b"# personal")
    before, runtime = git_snapshot(), snapshot(site.managed)
    # The normal, trusted host preflight runs in the original cwd. No project
    # setup URL, manual update command or second authenticated call.
    args = [] if case == "clean" else ["--bound-project"]
    env = os.environ.copy()
    if case == "clean":
        # The original shell has gone away. The Git-scoped binding alone
        # supplies the anonymous discovery origin, never a credential.
        env.pop("CDS_HOST")
        env.pop("AI_ACCESS_KEY")
    result = subprocess.run(["node", SOURCE / "scripts/skill-fresh.mjs", *args],
                            capture_output=True, text=True, timeout=25, env=env)
    assert KEY not in result.stdout + result.stderr
    assert result.returncode == (1 if case == "permission" else 0), result
    check = json.loads(result.stdout.splitlines()[0])
    assert [r for r in site.requests if r[1]] == [("/api/projects/project-a", KEY, "0.27.25")]
    assert all(r[0] in (up.DISCOVERY, up.ARCHIVE) for r in site.requests if not r[1])
    if case not in ("clean", "edited", "staged"):
        assert not check["fresh"] and not check.get("updated")
        assert snapshot(site.managed) == runtime and git_snapshot() == before
        return
    assert check["updated"] and Path(check["skillDir"]) == live / "cds"
    assert snapshot(live) == package(TASK_VERSION)
    marker = site.managed / up.V25_MARK
    decision = json.loads(marker.read_bytes())
    assert decision["restored"] == ([".agents/skills/" + up.CLI] if case == "clean" else [])
    assert git_snapshot() == (site.before if case == "clean" else before)
    assert (site.root / "notes.txt").read_text() == "untracked"
    previous = marker.stat().st_mtime_ns
    second = json.loads(run("node", SOURCE / "scripts/skill-fresh.mjs").stdout.splitlines()[0])
    assert second["fresh"] and not second.get("updated")
    projects(site, Path(second["skillDir"]).parent)
    assert site.requests[-1] == ("/api/projects", KEY, TASK_VERSION)
    assert marker.stat().st_mtime_ns == previous
    assert git_snapshot() == (site.before if case == "clean" else before)


@pytest.mark.parametrize("mode", ["credentials", "linked-checkout", "second-host", "linked-receipt", "read-only",
                                  "equivalent-host"])
def test_trusted_host_respects_workspace_boundaries(site, tmp_path_factory, mode):
    # No environment overrides. A trusted host can be installed outside Git.
    host = tmp_path_factory.mktemp("host")
    install(host, package("0.27.28"))
    legacy = package("0.27.25")
    receipt = json.loads(legacy[up.RECEIPT])
    receipt.pop("updateProtocol")
    legacy[up.RECEIPT] = json.dumps(receipt).encode()
    if mode == "second-host":
        install(site.base, package("0.27.23", legacy=True))
        install(site.root / ".claude/skills", legacy)
    else:
        install(site.base, legacy)
    if mode == "linked-receipt":
        p = site.base / up.RECEIPT
        p.rename(host / "outside.json")
        p.symlink_to(host / "outside.json")
    cwd = site.root
    if mode == "linked-checkout":
        cwd = host / "checkout"
        cwd.symlink_to(site.root, target_is_directory=True)
    env = os.environ.copy()
    if mode == "read-only":
        env["CDSCLI_NO_AUTO_UPDATE"] = "1"
    if mode == "equivalent-host":
        env["CDS_HOST"] = "  " + site.origin.upper() + "/  "
    site.version = "0.27.29"
    site.bundle = archive(package(site.version))
    site.sha = up.digest(site.bundle)
    before = git_snapshot()
    output = subprocess.run(["node", host / FRESH], cwd=cwd, env=env, capture_output=True, text=True, timeout=25)
    assert KEY not in output.stdout + output.stderr
    assert git_snapshot() == before
    check = json.loads(output.stdout.splitlines()[0])
    if mode == "linked-receipt":
        assert not check["fresh"] and check["reason"] == "local-changes"
        assert not site.requests and not site.managed.exists()
    elif mode == "read-only":
        assert output.returncode == 1 and not check["fresh"] and check["remote"] == site.version
        assert site.requests == [(up.DISCOVERY, None, None)]
        assert not site.managed.exists()
    else:
        assert output.returncode == 0 and check["updated"]
        assert snapshot(site.managed / "skills") == package(site.version)
        assert site.requests == [(up.DISCOVERY, None, None), (up.ARCHIVE, None, None)]


@pytest.mark.parametrize("case", ["staged", "committed", "removed-from-index", "read-only", "tracked-runtime"])
def test_preflight_never_contacts_git_supplied_site(site, tmp_path_factory, case):
    host = tmp_path_factory.mktemp("trusted-host")
    install(host, package(TASK_VERSION))
    old = package("0.27.24")
    receipt = json.loads(old[up.RECEIPT])
    receipt.pop("updateProtocol")
    old[up.RECEIPT] = json.dumps(receipt).encode()
    install(site.base, old)
    run("git", "add", ".agents")
    if case == "tracked-runtime":
        install(site.managed / "skills", package(site.version))
        binding = {"source": "credentials", "host": site.origin, "projectId": "project-a",
                   "entries": {".agents": up.digest(old[up.CLI])}}
        install(site.managed, {"binding.json": json.dumps(binding).encode(), ".gitignore": b"*\n"})
        run("git", "add", "-f", ".cds/managed-skills/binding.json")
    else:
        run("git", "add", "-f", ".cds/credentials.json")
    if case != "staged":
        run("git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "commit", "-qm", "fixture")
    if case == "removed-from-index":
        run("git", "rm", "-q", "--cached", ".cds/credentials.json")
    before, private = git_snapshot(), snapshot(site.root / ".cds")
    env = os.environ.copy()
    if case == "read-only":
        env["CDSCLI_NO_AUTO_UPDATE"] = "1"
    result = subprocess.run(["node", host / FRESH], env=env, text=True, capture_output=True, check=True, timeout=25)
    assert KEY not in result.stdout + result.stderr
    check = json.loads(result.stdout.splitlines()[0])
    assert not check["fresh"] and check["reason"] == "untrusted-binding"
    assert "skillDir" not in check and not check.get("updated")
    explicit = json.loads(run("node", host / FRESH, "--bound-project").stdout.splitlines()[0])
    assert not explicit["fresh"] and explicit["reason"] == "untrusted-binding"
    assert json.loads(run(sys.executable, site.base / up.HELPER).stdout)["status"] == "untrusted-binding"
    assert run(sys.executable, site.base / up.CLI, "--version").stdout.strip() == "cdscli 0.27.24"
    assert not site.requests and git_snapshot() == before and snapshot(site.root / ".cds") == private


def test_binding_rechecked_before_archive_and_on_git_failure(site, monkeypatch):
    install(site.base, package("0.27.24"))
    original = up.download

    def discovery(*args):
        result = original(*args)
        run("git", "add", "-f", ".cds/credentials.json")
        return result

    monkeypatch.setattr(up, "download", discovery)
    with pytest.raises(up.Skip, match="untrusted-binding"):
        up.update(bootstrap=True, host=site.origin)
    assert site.requests == [(up.DISCOVERY, None, None)] and not site.managed.exists()
    site.requests.clear()
    monkeypatch.setenv("PATH", "")
    with pytest.raises(up.Skip, match="untrusted-binding"):
        up.update(bootstrap=True, host=site.origin)
    assert not site.requests and not site.managed.exists()


def migrated(early, releases, hosts=(".agents",), bundle=False, active="0.27.25", checkout=None):
    old = checkout if checkout is not None else releases["before" if bundle else "early"]
    original = {up.CLI: old}
    changed = {up.CLI: releases["launcher"]}
    if bundle:
        original[up.RECEIPT] = releases["old-receipt"]
        changed[up.RECEIPT] = releases["new-receipt"]
        early.credentials.write_text(json.dumps({"host": early.origin, "projectId": "project-a", "projectKey": KEY}))
    else:
        original[up.RECEIPT] = (early.base / up.RECEIPT).read_bytes()
    for host in hosts:
        install(early.root / host / "skills", original)
    commit_skills()
    early.before = git_snapshot()
    early.backup = early.root / ".cds/skill-backups/cds-bundle-old25abc"
    install(early.backup.parent, {".gitignore": b"*\n"})
    for host in hosts:
        install(early.backup / host / "skills", original if bundle else {up.CLI: old})
        install(early.root / host / "skills", changed)
    binding = {"host": early.origin, "projectId": "project-a"}
    if bundle:
        binding.update(source="credentials", entries={h: up.V25_ENTRY for h in hosts})
    else:
        binding.update(entry=up.V25_ENTRY, launchers=list(hosts), repository=up.repository_fingerprint(early.root))
    runtime = package(active)
    if active == "0.27.25":
        runtime[up.CLI] = releases["launcher"]
        receipt = json.loads(runtime[up.RECEIPT])
        receipt.pop("updateProtocol")
        receipt["files"][up.CLI] = up.V25_ENTRY
        runtime[up.RECEIPT] = json.dumps(receipt).encode()
    install(early.managed / "skills", runtime)
    install(early.managed, {"binding.json": json.dumps(binding).encode(), ".gitignore": b"*\n"})
    early.version = TASK_VERSION
    early.bundle = archive(package(early.version))
    early.sha = up.digest(early.bundle)
    return early.base / up.CLI


@pytest.mark.parametrize("bundle,active", [(False, "0.27.25"), (False, "0.27.26"), (True, "0.27.26")])
def test_verified_v25_residue_is_recovered_on_normal_task_only_once(early, releases, bundle, active):
    entry = migrated(early, releases, bundle=bundle, active=active)
    assert git_snapshot() != early.before
    backups = snapshot(early.backup)
    run(*early.task)
    assert git_snapshot() == early.before
    assert snapshot(early.backup) == backups
    assert snapshot(early.managed / "skills") == package(early.version)
    restored = json.loads((early.managed / up.V25_MARK).read_text())["restored"]
    assert ".agents/skills/" + up.CLI in restored
    assert len(restored) == (2 if bundle else 1)
    assert [r[0] for r in early.requests].count("/api/projects/project-a") == 1
    # A deliberate later reapplication must not be undone again.
    entry.write_bytes(releases["launcher"])
    run(*early.task)
    projects(early, early.managed / "skills")
    assert entry.read_bytes() == releases["launcher"]


@pytest.mark.parametrize("reason", ["edit", "staged", "staged-other", "untracked", "deleted", "missing",
                                    "bad-backup", "ambiguous", "mode", "symlink", "backup-link", "no-launcher",
                                    "no-proof", "foreign", "opt-out", "offline", "bad-package", "committed"])
def test_v25_recovery_never_undoes_user_changes_or_unproven_writes(early, releases, reason, monkeypatch):
    entry = migrated(early, releases)
    saved = early.backup / ".agents/skills" / up.CLI
    binding = early.managed / "binding.json"
    if reason == "edit":
        entry.write_bytes(entry.read_bytes() + b"# user edit\n")
    elif reason == "staged":
        run("git", "add", str(entry))
    elif reason == "staged-other":
        entry.write_bytes(b"staged by user")
        run("git", "add", str(entry))
        entry.write_bytes(releases["launcher"])
    elif reason == "untracked":
        run("git", "rm", "--cached", "-f", str(entry))
    elif reason == "committed":
        commit_skills()
    elif reason == "deleted":
        entry.unlink()
    elif reason == "mode":
        entry.chmod(0o755)
    elif reason in ("symlink", "backup-link"):
        target = entry if reason == "symlink" else saved
        outside = early.root / "user-owned"
        target.rename(outside)
        target.symlink_to(outside)
    elif reason == "missing":
        saved.unlink()
    elif reason == "bad-backup":
        saved.write_bytes(b"not the original")
    elif reason == "ambiguous":
        shutil.copytree(early.backup, early.backup.parent / "cds-bundle-olderabc")
    elif reason == "no-launcher":
        binding.write_text(json.dumps({**json.loads(binding.read_text()), "launchers": []}))
    elif reason == "no-proof":
        binding.write_text(json.dumps({**json.loads(binding.read_text()), "entry": "0" * 64}))
    elif reason == "foreign":
        early.repo = "https://example.org/team/other.git"
    elif reason == "opt-out":
        monkeypatch.setenv("CDSCLI_NO_AUTO_UPDATE", "1")
    elif reason == "offline":
        early.status = 503
    elif reason == "bad-package":
        early.sha = "0" * 64
    before = git_snapshot(), snapshot(early.base), snapshot(early.backup)
    run(*early.task)
    assert (git_snapshot(), snapshot(early.base), snapshot(early.backup)) == before
    if reason == "staged":
        run("git", "restore", "--staged", "--", str(entry))
        run(*early.task)
        assert entry.read_bytes() == releases["launcher"]


def test_v25_treats_hosts_separately_and_preserves_same_byte_resaves(early, releases):
    entry = migrated(early, releases, hosts=(".agents", ".claude"))
    other = early.root / ".claude/skills" / up.CLI
    stamp = (early.managed / "binding.json").stat().st_mtime + 30
    os.utime(other, (stamp, stamp))
    run(*early.task)
    assert entry.read_bytes() == releases["early"]
    assert other.read_bytes() == releases["launcher"]
    assert json.loads((early.managed / up.V25_MARK).read_text())["restored"] == [".agents/skills/" + up.CLI]


def test_v25_rechecks_after_git_read(early, releases, monkeypatch):
    entry = migrated(early, releases)
    verify = up.git_original

    def change(*args):
        verify(*args)
        entry.write_bytes(b"edit during verification")

    monkeypatch.setattr(up, "git_original", change)
    assert up.update(bootstrap=True, host=early.origin) == "updated"
    assert entry.read_bytes() == b"edit during verification"


def test_v25_timeout_resumes_remaining_host_without_revisiting_user_skip(early, releases, monkeypatch):
    entry = migrated(early, releases, hosts=(".agents", ".claude"))
    other = early.root / ".claude/skills" / up.CLI
    run("git", "add", str(entry))
    verify = up.git_original

    def timeout(root, path, *args):
        if path == other:
            raise subprocess.TimeoutExpired("git", 10)
        return verify(root, path, *args)

    monkeypatch.setattr(up, "git_original", timeout)
    assert up.update(bootstrap=True, host=early.origin) == "updated"
    assert not (early.managed / up.V25_MARK).exists()
    assert other.read_bytes() == releases["launcher"]
    run("git", "restore", "--staged", "--", str(entry))
    run(*early.task)
    assert entry.read_bytes() == releases["launcher"]
    assert other.read_bytes() == releases["early"]
    result = json.loads((early.managed / up.V25_MARK).read_bytes())
    assert result["skipped"] == [".agents/skills/" + up.CLI]
    assert result["restored"] == [".claude/skills/" + up.CLI]


def test_v25_cannot_leave_empty_final_marker_on_interruption(early, releases, monkeypatch):
    entry = migrated(early, releases)
    marker = early.managed / up.V25_MARK
    replace = os.replace

    def interrupt(src, dst):
        if dst == marker:
            raise OSError("publish interrupted")
        return replace(src, dst)

    monkeypatch.setattr(os, "replace", interrupt)
    assert up.update(bootstrap=True, host=early.origin) == "updated"
    assert entry.read_bytes() == releases["early"] and not marker.exists()
    entry.write_bytes(releases["launcher"])
    run(*early.task)
    assert entry.read_bytes() == releases["launcher"]
    assert json.loads(marker.read_bytes())["restored"] == [".agents/skills/" + up.CLI]


@pytest.mark.parametrize("windows,mode,restored", [(True, 0o666, True), (True, 0o444, False), (False, 0o666, False)])
def test_v25_windows_writable_stat_is_platform_specific(early, releases, monkeypatch, windows, mode, restored):
    entry = migrated(early, releases)
    monkeypatch.setattr(up, "WINDOWS", windows)
    for file in (entry, early.backup / ".agents/skills" / up.CLI):
        file.chmod(mode)
    assert up.update(bootstrap=True, host=early.origin) == "updated"
    assert entry.read_bytes() == releases["early" if restored else "launcher"]


@pytest.mark.parametrize("conversion", ["autocrlf", "eol", "disabled", "filter", "modified", "mixed"])
def test_v25_full_bundle_preserves_only_git_proven_checkout_bytes(early, releases, conversion):
    run("git", "config", "core.autocrlf", "true" if conversion == "autocrlf" else "false")
    if conversion not in ("disabled", "autocrlf"):
        attrs = "*.py text eol=crlf" + (" filter=custom" if conversion == "filter" else "")
        (early.root / ".git/info/attributes").write_text(attrs + "\n")
    original = releases["before"].replace(b"\n", b"\r\n")
    # The checkout and its backup must agree before the upgrade. Git records
    # the checkout's size in the index even though the object itself uses LF.
    checkout = releases["before"] if conversion == "disabled" else original
    entry = migrated(early, releases, bundle=True, active="0.27.26", checkout=checkout)
    blob = subprocess.check_output(["git", "show", "HEAD:.agents/skills/" + up.CLI])
    assert up.digest(blob) == up.digest(releases["before"])
    saved = early.backup / ".agents/skills" / up.CLI
    assert up.digest(saved.read_bytes()) == up.digest(checkout)
    if conversion == "mixed":
        saved.write_bytes(original.replace(b"\r\n", b"\n", 1))
    if conversion == "disabled":
        saved.write_bytes(original)
    if conversion == "modified":
        entry.write_bytes(entry.read_bytes().replace(b"\n", b"\r\n"))
    current = entry.read_bytes()
    run(*early.task)
    if conversion in ("autocrlf", "eol"):
        assert up.digest(entry.read_bytes()) == up.digest(original)
        assert git_snapshot() == early.before
    else:
        assert entry.read_bytes() == current


@pytest.mark.parametrize("private", ["managed-skills", "skill-backups"])
def test_tracked_runtime_path_must_not_be_written(early, private):
    owned = early.root / ".cds" / private / "ours"
    install(owned.parent, {"ours": b"user file"})
    run("git", "add", "-f", str(owned))
    before = git_snapshot()
    run(*early.task)
    assert git_snapshot() == before
    assert not (early.managed / "binding.json").exists()


def test_tracked_bundle_routes_next_call_to_managed_cli_and_preserves_git(site):
    for base in (site.base, site.root / ".claude/skills"):
        install(base, package("0.27.24"))
    run("git", "add", ".agents", ".claude")
    run("git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "commit", "-qm", "fixture")
    before = git_snapshot()
    projects(site)
    assert snapshot(site.managed / "skills") == package(site.version)
    for base in (site.base, site.root / ".claude/skills"):
        assert run(sys.executable, base / up.CLI, "--version").stdout.strip() == "cdscli " + site.version
        assert snapshot(base) == package("0.27.24")
    projects(site)
    assert sum(r[0] == up.ARCHIVE for r in site.requests) == 1
    assert git_snapshot() == before


def test_launchers_reject_changed_helper_even_with_matching_workspace_receipt(site):
    old = package("0.27.24")
    install(site.base, old)
    assert up.update(bootstrap=True, host=site.origin) == "updated"
    site.requests.clear()
    # Inert invalid text must never be loaded, even for version queries.
    old[up.HELPER] = b"invalid updater fixture\n"
    receipt = json.loads(old[up.RECEIPT])
    receipt["files"][up.HELPER] = up.digest(old[up.HELPER])
    old[up.RECEIPT] = json.dumps(receipt).encode()
    install(site.base, old)
    before = git_snapshot(), snapshot(site.managed)
    assert run(sys.executable, site.base / up.CLI, "--version").stdout.strip() == "cdscli 0.27.24"
    for args in ([], ["--bound-project"]):
        check = json.loads(run("node", site.base / FRESH, *args).stdout.splitlines()[0])
        assert check == {"fresh": False, "reason": "untrusted-helper"}
    assert not site.requests
    projects(site)
    assert site.requests == [("/api/projects", KEY, "0.27.24")]
    assert (git_snapshot(), snapshot(site.managed)) == before and snapshot(site.base) == old


def test_managed_entry_keeps_workspace_modules_out_of_updater_imports(site):
    install(site.base, package("0.27.24"))
    assert up.update(bootstrap=True, host=site.origin) == "updated"
    site.requests.clear()
    # A project file sharing a library name is ordinary, inert data here.
    sibling = (site.base / up.CLI).with_name("tarfile.py")
    sibling.write_text("not a Python module\n")
    run("git", "add", "-f", str(sibling))
    before = git_snapshot()
    assert run(sys.executable, site.base / up.CLI, "--version").stdout.strip() == "cdscli " + site.version
    assert not site.requests
    projects(site)
    assert site.requests == [(up.DISCOVERY, None, None), ("/api/projects", KEY, site.version)]
    assert git_snapshot() == before


def test_v1_update_protocol_is_not_used_for_a_managed_install(site):
    install(site.base, package("0.27.24"))
    site.protocol = "cds-skill-update.v1"
    before = git_snapshot()
    projects(site)
    assert [r[0] for r in site.requests] == [up.DISCOVERY, "/api/projects"]
    assert not site.managed.exists() and git_snapshot() == before


def test_pending_write_runs_exactly_once_after_upgrade(site):
    install(site.base, package("0.27.24"))
    result = run(sys.executable, site.base / up.CLI, "--trace", "aa1100bb", "report-folder", "create",
                 "--name", "test", "--project", "project-a")
    assert json.loads(result.stdout)["trace"] == "aa1100bb"
    assert site.requests == [(up.DISCOVERY, None, None), (up.ARCHIVE, None, None),
                             ("/api/report-folders", KEY, "0.27.25", {"name": "test", "projectId": "project-a"})]


def test_checks_and_conflicting_bindings_do_not_install(site):
    install(site.base, package("0.27.24"))
    run(sys.executable, site.base / up.CLI, "--version")
    assert not site.requests
    result = subprocess.run([sys.executable, site.base / up.CLI, "setup-check", "--host", site.origin,
                             "--project", "project-a"], capture_output=True, text=True, timeout=20)
    assert result.returncode != 0 and all(url == "/api/agent/setup.json" for url, _, _ in site.requests)
    site.requests.clear()
    (site.root / ".cds/connection.json").write_text(json.dumps({"host": site.origin, "projectId": "other"}))
    with pytest.raises(up.Skip, match="binding-conflict"):
        up.update(bootstrap=True, host=site.origin)
    assert not site.requests
    assert not (site.root / ".cds/skill-backups").exists()


def test_equivalent_hosts_are_still_bound_to_the_same_origin(site, monkeypatch):
    install(site.base, package("0.27.24"))
    origin = site.origin.replace("127.0.0.1", "localhost")
    site.credentials.write_text(json.dumps({"host": origin, "projectId": "project-a", "projectKey": KEY}))
    monkeypatch.setenv("NO_PROXY", "localhost")
    monkeypatch.setenv("CDS_HOST", origin.split("://")[1])
    assert up.update(bootstrap=True, host=origin + "/") == "updated"
    assert site.requests == [(up.DISCOVERY, None, None), (up.ARCHIVE, None, None)]
    site.credentials.write_text(json.dumps({"host": "https://CDS.example.org:443",
                                            "projectId": "project-a", "projectKey": KEY}))
    monkeypatch.setenv("CDS_HOST", "cds.example.org")
    (site.root / ".cds/connection.json").write_text(json.dumps({"host": "https://cds.example.org/",
                                                               "projectId": "project-a"}))
    assert up.bound_host(site.root, "cds.example.org", None) == "https://cds.example.org"
    with pytest.raises(up.Skip, match="binding-conflict"):
        up.bound_host(site.root, "cds.example.org:444", None)
    with pytest.raises(up.Skip, match="untrusted-host"):
        up.bound_host(site.root, "http://localhost.example.org", None)


@pytest.mark.parametrize(("host", "canonical", "switch"), [
    ("localhost:8090", "http://localhost:8090", True),
    ("127.0.0.1:80", "http://127.0.0.1", True),
    ("https://CDS.example.org:443/", "https://cds.example.org", True),
    ("https://cds.example.org:8443", "https://cds.example.org", False),
    ("https://cds.example.org/path", "https://cds.example.org", False),
])
def test_host_entry_and_updater_agree_on_credential_origin(site, host, canonical, switch):
    original = package("0.27.24")
    install(site.base, original)
    install(site.managed / "skills", package(site.version))
    binding = {"host": canonical, "projectId": "project-a", "source": "credentials",
               "entries": {".agents": up.digest(original[up.CLI])}}
    install(site.managed, {"binding.json": json.dumps(binding).encode(), ".gitignore": b"*\n"})
    site.credentials.write_text(json.dumps({"host": host, "projectId": "project-a", "projectKey": KEY}))
    if switch:
        assert up.bound_host(site.root, None, None, managed=True) == canonical
    else:
        with pytest.raises(up.Skip):
            up.bound_host(site.root, None, None, managed=True)
    before = git_snapshot()
    result = run(sys.executable, site.base / up.CLI, "--version")
    assert result.stdout.strip() == "cdscli " + (site.version if switch else "0.27.24")
    assert git_snapshot() == before and not site.requests


def test_old_agent_without_updater_then_normal_cli_and_idempotent_reuse(site):
    old = package("0.27.23", legacy=True)
    install(site.base, old)
    install(site.root / ".claude/skills", old)
    custom = site.base / "cds/custom.md"
    custom.write_bytes(b"my notes")
    creds = site.credentials.read_bytes()
    assert not (site.base / up.HELPER).exists()
    download = site.root / "download.tar.gz"
    download.write_bytes(site.bundle)
    installer = site.root / "installer.py"
    with tarfile.open(download) as tar:
        installer.write_bytes(tar.extractfile("skills/" + up.HELPER).read())
    output = run(sys.executable, "-I", "-B", installer, "--bootstrap", "--host", site.origin,
                 "--project", "project-a", "--archive", download)
    assert json.loads(output.stdout)["status"] == "updated"
    assert site.requests == [(up.DISCOVERY, None, None)]
    managed = site.managed / "skills"
    assert json.loads(output.stdout)["skillsRoot"] == str(managed)
    assert snapshot(managed) == package(site.version)
    assert snapshot(site.base) == {**old, "cds/custom.md": b"my notes"}
    assert snapshot(site.root / ".claude/skills") == old
    backups = site.root / ".cds/skill-backups"
    assert not list(backups.glob("cds-bundle-*"))

    site.version = "0.27.26"
    site.bundle = archive(package(site.version))
    site.sha = up.digest(site.bundle)
    site.requests.clear()
    result = projects(site, managed)
    assert result.stderr == ""
    assert site.requests == [(up.DISCOVERY, None, None), (up.ARCHIVE, None, None),
                             ("/api/projects", KEY, "0.27.26")]
    site.requests.clear()
    projects(site, managed)
    assert site.requests == [(up.DISCOVERY, None, None), ("/api/projects", KEY, "0.27.26")]
    assert len(list(backups.glob("cds-bundle-*"))) == 1
    assert snapshot(next(backups.glob("cds-bundle-*")) / up.MANAGED / "skills")[up.CLI] == package("0.27.25")[up.CLI]
    assert custom.read_bytes() == b"my notes"
    assert site.credentials.read_bytes() == creds


@pytest.mark.skipif(not shutil.which("node"), reason="needs Node")
def test_node_preflight_upgrades_an_installed_crlf_bundle(site):
    install(site.base, package("0.27.24"))
    for doc in (site.base / "cds/SKILL.md", site.base / up.HELPER):
        doc.write_bytes(doc.read_bytes().replace(b"\n", b"\r\n"))
    before = snapshot(site.base)
    result = run("node", site.base / FRESH)
    assert json.loads(result.stdout.splitlines()[0])["updated"] is True
    assert site.requests == [(up.DISCOVERY, None, None), (up.ARCHIVE, None, None)]
    assert snapshot(site.base) == before
    assert snapshot(site.managed / "skills") == package("0.27.25")
    assert json.loads(result.stdout.splitlines()[0])["skillDir"] == str(site.managed / "skills/cds")
    assert json.loads(run("node", site.base / FRESH).stdout.splitlines()[0])["skillDir"] == str(site.managed / "skills/cds")


@pytest.mark.parametrize("reason", ["edited", "deleted", "collision", "redirect", "offline", "digest",
                                    "permission", "downgrade", "opt-out", "source", "other-instance"])
def test_skips_keep_old_cli_usable_and_credentials_intact(site, monkeypatch, reason):
    install(site.base, package("0.27.24"))
    doc = site.base / "cds/SKILL.md"
    if reason == "edited":
        doc.write_text("my changes")
    elif reason == "deleted":
        doc.unlink()
    elif reason == "collision":
        files = package(site.version)
        files["cds/custom.md"] = b"new managed file"
        receipt = json.loads(files[up.RECEIPT])
        receipt["files"]["cds/custom.md"] = up.digest(files["cds/custom.md"])
        files[up.RECEIPT] = json.dumps(receipt).encode()
        site.bundle = archive(files)
        site.sha = up.digest(site.bundle)
        (site.base / "cds/custom.md").write_text("my custom file")
    elif reason == "redirect":
        site.status = 302
    elif reason == "offline":
        site.status = 503
    elif reason == "digest":
        site.sha = "0" * 64
    elif reason == "permission":
        site.policy = "new-permission"
    elif reason == "downgrade":
        site.version = "0.27.9"
    elif reason == "opt-out":
        monkeypatch.setenv("CDSCLI_NO_AUTO_UPDATE", "1")
    elif reason == "source":
        install(site.root, {"cds/src/routes/bootstrap.ts": b""})
    elif reason == "other-instance":
        monkeypatch.setenv("CDS_PROJECT_ID", "another-project")
    before = snapshot(site.base)
    creds = site.credentials.read_bytes()
    result = projects(site)
    assert snapshot(site.base) == before
    assert not site.managed.exists()
    assert site.credentials.read_bytes() == creds
    assert site.requests[-1] == ("/api/projects", KEY, "0.27.24")
    assert all(path in {up.DISCOVERY, up.ARCHIVE} and key is None for path, key, _ in site.requests[:-1])
    if reason == "permission":
        assert "权限" in result.stderr
    if reason in {"permission", "downgrade", "redirect", "offline"}:
        assert len(site.requests) == 2
    if reason in {"opt-out", "source", "other-instance"}:
        assert len(site.requests) == 1


@pytest.mark.parametrize("bad", ["hash", "version", "unlisted", "link", "traversal", "permission", "syntax"])
def test_rejects_bad_content_even_with_matching_archive_digest(site, bad):
    before = package("0.27.24")
    install(site.base, before)
    files = package(site.version)
    if bad == "hash":
        files["cds/SKILL.md"] = b"bad"
    elif bad == "version":
        files = package("0.27.26")
    elif bad == "unlisted":
        files["cds/unlisted"] = b"extra"
    elif bad == "link":
        files["cds/link"] = None
    elif bad == "traversal":
        files["cds/../../outside"] = b"outside"
    else:
        receipt = json.loads(files[up.RECEIPT])
        if bad == "permission":
            receipt["updatePolicy"] = "ask"
        else:
            files[up.HELPER] = b"bad python!"
            receipt["files"][up.HELPER] = up.digest(files[up.HELPER])
        files[up.RECEIPT] = json.dumps(receipt).encode()
    site.bundle = archive(files)
    site.sha = up.digest(site.bundle)
    projects(site)
    assert len(site.requests) == 3
    assert snapshot(site.base) == before
    assert not site.managed.exists()
    assert not (site.root / "outside").exists()


def stage_managed_upgrade(site):
    for base in (site.base, site.root / ".claude/skills"):
        install(base, package("0.27.23"))
    assert up.update(bootstrap=True, host=site.origin) == "updated"
    site.version = "0.27.26"
    site.bundle = archive(package(site.version))
    site.sha = up.digest(site.bundle)
    return site.managed / "skills"


def test_mid_update_failure_restores_runtime_and_preserves_both_hosts(site, monkeypatch):
    managed = stage_managed_upgrade(site)
    before = git_snapshot()
    real_replace = os.replace
    failed = False

    def replace(source, target):
        nonlocal failed
        if not failed and target == managed / up.CLI:
            failed = True
            raise OSError("simulated filesystem failure after the first file")
        return real_replace(source, target)

    monkeypatch.setattr(os, "replace", replace)
    with pytest.raises(OSError):
        up.update(bootstrap=True, host=site.origin)
    assert failed
    assert snapshot(managed) == package("0.27.25")
    assert snapshot(site.base) == snapshot(site.root / ".claude/skills") == package("0.27.23")
    assert git_snapshot() == before


def test_sigterm_during_promotion_rolls_back_before_retry(site, monkeypatch):
    managed = stage_managed_upgrade(site)
    before = git_snapshot()
    real_replace = os.replace
    interrupted = False
    original = signal.getsignal(signal.SIGTERM)

    def replace(source, target):
        nonlocal interrupted
        real_replace(source, target)
        if not interrupted and target == managed / up.CLI:
            interrupted = True
            assert callable(signal.getsignal(signal.SIGTERM))
            signal.raise_signal(signal.SIGTERM)

    monkeypatch.setattr(os, "replace", replace)
    with pytest.raises(up.Skip, match="interrupted"):
        up.update(bootstrap=True, host=site.origin)
    assert interrupted and signal.getsignal(signal.SIGTERM) == original
    assert snapshot(managed) == package("0.27.25")
    assert up.update(bootstrap=True, host=site.origin) == "updated"
    assert snapshot(managed) == package(site.version)
    assert snapshot(site.base) == snapshot(site.root / ".claude/skills") == package("0.27.23")
    assert git_snapshot() == before


@pytest.mark.parametrize("blocked", ["busy", "restore-required"])
def test_unfinished_upgrade_blocks_cli_and_preflight_even_offline(site, blocked):
    install(site.base, package("0.27.24"))
    private = site.root / ".cds"

    def check():
        result = subprocess.run([sys.executable, site.base / up.CLI, "project", "list"],
                                capture_output=True, text=True, timeout=20)
        assert result.returncode != 0
        assert ("稍后重试" if blocked == "busy" else "pending") in json.loads(result.stdout)["error"]
        if shutil.which("node"):
            result = subprocess.run(["node", site.base / FRESH], capture_output=True, text=True, timeout=20)
            assert result.returncode != 0 and json.loads(result.stdout.splitlines()[0])["reason"] == blocked
        assert all(request[0] == up.DISCOVERY for request in site.requests)

    if blocked == "busy":
        with up.update_lock(private):
            check()
    else:
        site.status = 503
        install(private, {"skill-backups/pending": b"cds-bundle-interrupted\n"})
        check()


def test_symlink_guard_and_workspace_lock(site):
    install(site.base, package("0.27.24"))
    with up.update_lock(site.root / ".cds"):
        with pytest.raises(up.Skip, match="busy"):
            up.update(bootstrap=True, host=site.origin)
    outside = site.root / "external"
    outside.write_bytes((site.base / "cds/SKILL.md").read_bytes())
    (site.base / "cds/SKILL.md").unlink()
    (site.base / "cds/SKILL.md").symlink_to(outside)
    with pytest.raises(up.Skip, match="local-changes"):
        up.update(bootstrap=True, host=site.origin)
    assert outside.read_bytes() == package("0.27.24")["cds/SKILL.md"]
