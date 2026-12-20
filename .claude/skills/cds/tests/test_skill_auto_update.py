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
    (tmp_path / ".git").mkdir()
    (tmp_path / ".cds").mkdir()
    bundle = archive(package("0.27.25"))
    state = SimpleNamespace(root=tmp_path, base=tmp_path / ".agents/skills", bundle=bundle, requests=[],
                            policy="reuse-existing", sha=up.digest(bundle), version="0.27.25", status=200)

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
                                       "protocol": "cds-skill-update.v1", "policy": state.policy, "sha256": state.sha,
                                       "archive": up.ARCHIVE, "installer": "skills/" + up.HELPER}}).encode()
            elif self.path == up.ARCHIVE:
                data = state.bundle
            elif self.path == "/api/projects":
                data = b'{"projects":[{"id":"project-a"}]}'
            elif self.path == "/api/projects/project-a":
                data = json.dumps({"id": "project-a", "gitRepoUrl": state.repo}).encode()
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


def projects(site):
    output = run(sys.executable, site.base / up.CLI, "project", "list")
    assert json.loads(output.stdout)["ok"]
    assert "project-a" in output.stdout
    return output


@pytest.fixture
def early(site, monkeypatch):
    site.credentials.unlink()
    site.repo = "https://example.org/team/demo.git"
    monkeypatch.setenv("CDS_HOST", site.origin)
    monkeypatch.setenv("AI_ACCESS_KEY", KEY)
    run("git", "init", "-q")
    run("git", "remote", "add", "origin", "git@example.org:team/demo.git")
    site.old = b'VERSION = "0.16.0"\n'
    old = {"format": "agent-skills", "version": "0.16.0", "skills": sorted(up.EARLY_SKILLS)}
    install(site.base, {**{s + "/SKILL.md": b"our instructions" for s in old["skills"]},
                        up.CLI: site.old, up.RECEIPT: json.dumps(old).encode(), "cds/custom.md": b"local"})
    install(site.root / ".claude/skills", {"cds/SKILL.md": b"custom adapter", up.CLI: site.old})
    run("git", "add", ".agents")
    run("git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "commit", "-qm", "fixture")
    site.managed = site.root / ".cds" / up.MANAGED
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
    run(*early.task)
    assert [r[0] for r in early.requests] == ["/api/projects/project-a"]


def test_known_clean_entry_follows_current_bundle_and_next_release(early, monkeypatch):
    monkeypatch.setitem(up.EARLY_CLI, up.digest(early.old), "0.16.0")
    assert up.on_project_read(early.origin, "project-a", up.repository_fingerprint(early.root)) == "updated"
    assert (early.base / up.CLI).read_bytes() == package(early.version)[up.CLI]
    saved = next((early.root / ".cds/skill-backups").glob("cds-bundle-*"))
    assert (saved / ".agents/skills" / up.CLI).read_bytes() == early.old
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
    projects(early)
    assert early.requests == [(up.DISCOVERY, None, None), (up.ARCHIVE, None, None),
                              ("/api/projects", KEY, early.version)]
    assert run(sys.executable, early.base / up.CLI, "--version").stdout.strip() == "cdscli " + early.version
    assert snapshot(early.managed / "skills") == package(early.version)


@pytest.mark.parametrize("failure", ["entry", "publish"])
def test_failed_first_switch_leaves_next_query_retryable(early, monkeypatch, failure):
    monkeypatch.setitem(up.EARLY_CLI, up.digest(early.old), "0.16.0")
    before = snapshot(early.base)
    args = early.origin, "project-a", up.repository_fingerprint(early.root)
    with monkeypatch.context() as tx:
        def fail(*_):
            raise OSError("simulated transient write failure")

        if failure == "entry":
            tx.setattr(os, "replace", fail)
        else:
            tx.setattr(Path, "rename", fail)
        with pytest.raises(OSError, match="transient"):
            up.on_project_read(*args)
    assert snapshot(early.base) == before
    assert not early.managed.exists() and not (early.root / ".cds/skill-backups/pending").exists()
    assert up.on_project_read(*args) == "updated"
    assert snapshot(early.managed / "skills") == package(early.version)
    assert (early.base / up.CLI).read_bytes() == package(early.version)[up.CLI]


@pytest.mark.parametrize("changed", ["worktree", "index", "untracked"])
def test_even_a_known_vendor_hash_cannot_replace_user_work(early, monkeypatch, changed):
    entry = early.base / up.CLI
    if changed == "untracked":
        run("git", "rm", "--cached", "-q", str(entry))
    else:
        entry.write_bytes(early.old + b"# project\n")
        if changed == "index":
            run("git", "add", str(entry))
            entry.write_bytes(early.old)
    before = snapshot(early.base)
    monkeypatch.setitem(up.EARLY_CLI, up.digest(entry.read_bytes()), "0.16.0")
    assert up.on_project_read(early.origin, "project-a", up.repository_fingerprint(early.root)) == "updated"
    assert snapshot(early.base) == before
    assert json.loads((early.managed / "binding.json").read_bytes())["launchers"] == []


@pytest.mark.parametrize("reason", ["different-repo", "different-project", "opt-out", "tampered",
                                    "offline", "conflict", "active-instance", "symlink", "unknown"])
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
    assert not (site.base / "cds/retired.md").exists()
    assert (site.base / up.HELPER).is_file()
    assert snapshot(site.root / ".claude/skills") == package("0.27.25")
    backups = site.root / ".cds/skill-backups"
    assert snapshot(next(backups.glob("cds-bundle-*")) / ".agents/skills") == old

    site.version = "0.27.26"
    site.bundle = archive(package(site.version))
    site.sha = up.digest(site.bundle)
    site.requests.clear()
    result = projects(site)
    assert result.stderr == ""
    assert site.requests == [(up.DISCOVERY, None, None), (up.ARCHIVE, None, None),
                             ("/api/projects", KEY, "0.27.26")]
    site.requests.clear()
    projects(site)
    assert site.requests == [(up.DISCOVERY, None, None), ("/api/projects", KEY, "0.27.26")]
    assert len(list(backups.glob("cds-bundle-*"))) == 2
    assert custom.read_bytes() == b"my notes"
    assert site.credentials.read_bytes() == creds


@pytest.mark.skipif(not shutil.which("node"), reason="needs Node")
def test_node_preflight_upgrades_an_installed_crlf_bundle(site):
    install(site.base, package("0.27.24"))
    doc = site.base / "cds/SKILL.md"
    doc.write_bytes(doc.read_bytes().replace(b"\n", b"\r\n"))
    result = run("node", site.base / FRESH)
    assert json.loads(result.stdout.splitlines()[0])["updated"] is True
    assert site.requests == [(up.DISCOVERY, None, None), (up.ARCHIVE, None, None)]
    assert snapshot(site.base) == package("0.27.25")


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
    assert not (site.root / "outside").exists()


def test_mid_update_failure_restores_both_hosts(site, monkeypatch):
    before = package("0.27.24")
    peer = site.root / ".claude/skills"
    for base in (site.base, peer):
        install(base, before)
    real_replace = os.replace
    failed = False

    def replace(source, target):
        nonlocal failed
        if not failed and target == site.base / up.CLI:
            failed = True
            raise OSError("simulated filesystem failure after the first host")
        return real_replace(source, target)

    monkeypatch.setattr(os, "replace", replace)
    with pytest.raises(OSError):
        up.update(bootstrap=True, host=site.origin)
    assert failed
    assert snapshot(site.base) == snapshot(peer) == before


def test_sigterm_during_promotion_rolls_back_before_retry(site, monkeypatch):
    before = package("0.27.24")
    peer = site.root / ".claude/skills"
    for base in (site.base, peer):
        install(base, before)
    real_replace = os.replace
    interrupted = False
    original = signal.getsignal(signal.SIGTERM)

    def replace(source, target):
        nonlocal interrupted
        real_replace(source, target)
        if not interrupted and target == site.base / up.CLI:
            interrupted = True
            assert callable(signal.getsignal(signal.SIGTERM))
            signal.raise_signal(signal.SIGTERM)

    monkeypatch.setattr(os, "replace", replace)
    with pytest.raises(up.Skip, match="interrupted"):
        up.update(bootstrap=True, host=site.origin)
    assert interrupted and signal.getsignal(signal.SIGTERM) == original
    assert snapshot(site.base) == snapshot(peer) == before
    assert up.update(bootstrap=True, host=site.origin) == "updated"
    assert snapshot(site.base) == snapshot(peer) == package(site.version)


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
