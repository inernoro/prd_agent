"""CI-only handoff exercise with Docker DNS, two Nginx layers and an in-flight response."""
import concurrent.futures
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.request
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/lib/production-handoff.py"
IMAGE = "nginx:1.27-alpine"
MONGO = "mirror.gcr.io/library/mongo:8.0@sha256:409c6c0c62512e19f2b24460e17d5114ed147d555ef4b782d72c902cb816c81c"
RUN = "handoff" + secrets.token_hex(5)
RELAY = "maprelay-" + secrets.token_hex(8)
NETWORK = "prdagent-network"
APPS = ["api", "llmgw", "llmgw-serve", "llmgw-serve-b", "llmgw-web", "design-opendesign"]
OLD, NEW = "a" * 40, "b" * 40
spec = importlib.util.spec_from_file_location("release", SCRIPT)
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


def execute(*argv, data=None):
    return subprocess.check_output(argv, input=data, text=True).strip()


def compose(*args):
    return execute("docker", "compose", "-p", RUN, "-f", "test.json", *args)


def check_gnu_signal():
    # The already-pinned Ubuntu test image supplies GNU coreutils. Exercise
    # the actual notification on the same read-only root + tmpfs as the API.
    container = execute("docker", "run", "-d", "--network", "none", "--read-only", "--tmpfs", "/tmp",
                        "--entrypoint", "sleep", MONGO, "90")
    try:
        assert "GNU coreutils" in execute("docker", "exec", container, "touch", "--version")
        marker = release.RENEWAL_MARKER
        execute("docker", "exec", container, "test", "!", "-e", marker)
        release.signal_api(container)
        before = execute("docker", "exec", container, "stat", "-c", "%i", marker)
        release.signal_api(container)
        assert before != execute("docker", "exec", container, "stat", "-c", "%i", marker)
        print("PASS: GNU first and subsequent notifications on private tmpfs", flush=True)
    finally:
        execute("docker", "rm", "-fv", container)


def configure(revision):
    backend = f"""
server {{
    listen 8080;
    listen 8090;
    listen 8091;
    listen 8093;
    default_type application/json;
    location = /api/slow {{ limit_rate 1024; alias /opt/slow; }}
    location = /api/version {{ return 200 '{{"actualCommit":"{revision}"}}'; }}
    location = /api/v1/auth/miduo-planet/options {{ return 200 '{{"success":true,"data":{{}}}}'; }}
    location / {{ return 200 '{{"ok":true}}'; }}
}}
"""
    path = Path(f"{revision}.conf").absolute()
    path.write_text(backend)
    slow = Path("slow").absolute()
    if not slow.exists():
        slow.write_bytes(b"x" * 12288)
    services = {key: {"image": IMAGE, "networks": [NETWORK]} for key in [*APPS, "gateway", "redis", "mongodb"]}
    services["mongodb"]["image"] = MONGO
    if revision == NEW:
        services["api"]["image"] = RUN + "-api"
    for key in APPS:
        services[key]["volumes"] = [f"{path}:/etc/nginx/conf.d/default.conf:ro"]
    services["llmgw-web"] = {"image": RUN + "-web", "networks": [NETWORK], "depends_on": ["llmgw"]}
    services["api"]["depends_on"] = ["redis", "mongodb"]
    services["api"]["volumes"].append(f"{slow}:/opt/slow:ro")
    services["api"]["volumes"].append("keys:/keys")
    services["gateway"].update(volumes=["./conf.d:/etc/nginx/conf.d:ro"],
                               ports=["127.0.0.1::80", "127.0.0.1::8081"])
    Path("test.json").write_text(json.dumps({"services": services, "volumes": {"keys": {}},
        "networks": {NETWORK: {"external": True, "name": RUN}}}))


def exercise():
    conf = Path("conf.d").absolute()
    shutil.copytree(ROOT / "deploy/nginx/conf.d", conf, symlinks=True)
    link = conf / "default.conf"

    def switch(filename):
        (conf / "new-link").symlink_to("branches/" + filename)
        os.replace(conf / "new-link", link)

    switch("_standalone.conf")
    configure(OLD)
    compose("up", "-d", "--pull", "never", *APPS, "mongodb", "redis")
    compose("up", "-d", "--no-deps", "gateway")
    ids = {name: compose("ps", "-q", name) for name in ("gateway", "mongodb", "redis")}
    snapshot = {name: {"id": cid, "running": True} for name, cid in ids.items()}
    snapshot["api"] = {"compose": "old.json"}
    Path("old.json").write_text(json.dumps({"services": {"api": {"environment": {}}}}))
    Path("containers.json").write_text(json.dumps(snapshot))
    gateway = ids["gateway"]
    http, web = [compose("port", "gateway", str(port)) for port in (80, 8081)]
    configure(NEW)

    def handoff(action, sha=NEW, data=None, destination="permanent"):
        print("handoff", action, flush=True)
        subprocess.run(["python3", "-u", SCRIPT, action, RELAY, gateway, conf, Path.cwd(), sha,
                        "--compose", "docker compose", "--warmup-seconds", "30", "--destination", destination],
                       input=data, text=True, check=True)

    def mongo(js):
        return execute("docker", "exec", ids["mongodb"], "mongosh", "prdagent", "--quiet", "--eval", js)

    def get(path, host=http):
        with urllib.request.urlopen("http://" + host + path, timeout=12) as response:
            return json.load(response)

    def sample():
        while not done.is_set():
            commits.add(get("/api/version")["actualCommit"])
            assert get("/api/v1/auth/miduo-planet/options")["success"]
            assert get("/llmgw/gw/v1/healthz", web)["ok"]
            assert get("/llmgw/gw/healthz", web)["ok"]
            done.wait(0.08)

    done, commits = threading.Event(), set()
    handoff("ready", OLD)
    # Real Docker connection tuples, without publishing any addresses. A
    # second request must veto the first-upgrade path even on the same API.
    api = compose("ps", "-q", "api")
    with urllib.request.urlopen("http://" + http + "/api/slow", timeout=30) as first:
        assert first.read(1) == b"x"
        pair = release.legacy_pair(gateway, api)
        assert pair and len(pair[0]) == 1
        with urllib.request.urlopen("http://" + http + "/api/slow", timeout=30) as second:
            assert second.read(1) == b"x"
            assert release.legacy_pair(gateway, api) is None
            assert first.read() == second.read() == b"x" * 12287
    assert release.film_queue_empty(Path.cwd())
    mongo("db.design_artifact_runs_v2.insertOne({BrowserFilmExport:{Status:'queued'}})")
    assert not release.film_queue_empty(Path.cwd())
    mongo("db.design_artifact_runs_v2.updateOne({},{$set:{'BrowserFilmExport.Status':'done'}})")
    assert release.film_queue_empty(Path.cwd())
    print("PASS: live proxy socket correlation, concurrent request veto and film queue guard")
    mongo("db.chat_agent_sessions.insertMany([{DeploymentSlug:'preview', RunningTurnId:'keep'},"
          "{DeploymentSlug:null, RunningTurnId:null}])")
    mongo("""
        const base = {Status:'running', StartedAt:new Date(Date.now()-90000), Method:'GET'};
        const url = 'https://map.example.test/api/';
        db.apirequestlogs.insertMany([
            {...base, AbsoluteUrl:url+'changelog/stream', Path:'/api/changelog/stream'},
            {...base, AbsoluteUrl:url+'other', Path:'/api/private', IsEventStream:true},
            {...base, AbsoluteUrl:'https://other.example.test/api/test', Path:'/api/test'}
        ])
    """)
    with patch.dict(os.environ, PRD_AGENT_PUBLIC_BASE_URL="https://map.example.test"), \
            contextlib.redirect_stdout(io.StringIO()) as output:
        release.report_requests(Path.cwd(), 31)
    assert "1 0 0 0 1 0" in output.getvalue() and "private" not in output.getvalue()
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        traffic = pool.submit(sample)
        try:
            desired = compose("config", "--format", "json")
            old = json.loads(desired)
            old["services"]["api"]["image"] = IMAGE
            refused = subprocess.run(["python3", SCRIPT, "start", RELAY, gateway, conf, Path.cwd(), NEW,
                                      "--compose", "docker compose"], input=json.dumps(old),
                                     capture_output=True, text=True)
            assert refused.returncode != 0 and "不支持并行发布" in refused.stderr
            assert not execute("docker", "ps", "-aq", "--filter", "label=com.docker.compose.project=" + RELAY)
            handoff("start", data=desired)
            assert get("/api/version")["actualCommit"] == OLD
            result = subprocess.run(["python3", SCRIPT, "check-relay", RELAY, gateway, conf, Path.cwd(), OLD])
            assert result.returncode != 0 and get("/api/version")["actualCommit"] == OLD
            handoff("check-relay")
            with urllib.request.urlopen("http://" + http + "/api/slow", timeout=30) as response:
                assert response.read(1) == b"x"
                switch(RELAY + ".conf")
                before = time.monotonic()
                handoff("rotate", destination="relay")
                assert time.monotonic() - before > 6, "Nginx returned before the old worker drained"
                assert response.read() == b"x" * 12287
                marker = "/tmp/map-renew-subscriptions"
                execute("docker", "exec", compose("ps", "-q", "api"), "sh", "-ec", f"test ! -e {marker}")
                execute("docker", "exec", RELAY + "-api", "sh", "-ec", f"test ! -e {marker}")
            handoff("pause-legacy")
            execute("docker", "exec", RELAY + "-api", "sh", "-ec", "[ -e /tmp/map-restore-pending ]")
            handoff("resume-legacy")
            execute("docker", "exec", RELAY + "-api", "sh", "-ec", "[ ! -e /tmp/map-restore-pending ]")
            with urllib.request.urlopen("http://" + http + "/api/slow", timeout=30) as response:
                assert response.read(1) == b"x"
                switch("_standalone.conf")
                handoff("rotate", OLD)
                assert response.read() == b"x" * 12287
                execute("docker", "exec", RELAY + "-api", "sh", "-ec", f"test -f {marker}")
                execute("docker", "exec", compose("ps", "-q", "api"), "sh", "-ec", f"test ! -e {marker}")
            assert get("/api/version")["actualCommit"] == OLD
            # A destination turn must not block retirement of the old pool.
            mongo(f"db.chat_agent_sessions.insertOne({{RunningTurnId:'queued', RunningTurnRelayId:'{RELAY}'}})")
            mongo("db.chat_agent_sessions.insertOne({RunningTurnId:'legacy', RunningTurnRelayId:'prior-release'})")
            switch(RELAY + ".conf")
            with concurrent.futures.ThreadPoolExecutor() as retiring:
                pending = retiring.submit(handoff, "rotate", destination="relay")
                time.sleep(5)
                assert not pending.done(), "previous relay id hid a legacy turn"
                mongo("db.chat_agent_sessions.updateOne({RunningTurnId:'legacy'},{$set:{RunningTurnId:null}})")
                pending.result(timeout=25)
            assert get("/api/version")["actualCommit"] == NEW
            compose("up", "-d", "--force-recreate", "--no-deps", *APPS)
            handoff("ready")
            mongo("db.chat_agent_sessions.insertOne({DeploymentSlug:null, RunningTurnId:'new-permanent'})")
            switch("_standalone.conf")
            with concurrent.futures.ThreadPoolExecutor() as retiring:
                pending = retiring.submit(handoff, "rotate")
                time.sleep(5)
                assert not pending.done(), "queued chat was not protected"
                mongo("db.chat_agent_sessions.updateOne({RunningTurnId:'queued'},{$set:{RunningTurnId:null}})")
                pending.result(timeout=25)
            handoff("verify")
            handoff("cleanup")
            assert get("/api/version")["actualCommit"] == NEW
            assert all(compose("ps", "-q", name) == cid for name, cid in ids.items())
            assert not execute("docker", "ps", "-aq", "--filter", "label=com.docker.compose.project=" + RELAY)
        finally:
            done.set()
        traffic.result()
    assert commits == {OLD, NEW}
    print("PASS: live traffic, long request drain, database/cache/gateway identity and cleanup")


with tempfile.TemporaryDirectory() as root:
    os.chdir(root)
    check_gnu_signal()
    Path("deploy/nginx/conf.d/branches").mkdir(parents=True)
    shutil.copy(ROOT / "deploy/nginx/conf.d/branches/_standalone.conf", "deploy/nginx/conf.d/branches/")
    shutil.copy(ROOT / "llmgw/web/nginx.conf", "web.conf")
    protocol = next(line for line in (ROOT / "prd-api/Dockerfile").read_text().splitlines()
                    if line.startswith("LABEL org.map.release.handoff="))
    Path("Dockerfile").write_text("FROM " + IMAGE + "\n" + protocol + "\n")
    execute("docker", "build", "-q", "-t", RUN + "-api", ".")
    Path("Dockerfile").write_text("FROM " + IMAGE + "\nCOPY web.conf /etc/nginx/conf.d/default.conf\n")
    execute("docker", "build", "-q", "-t", RUN + "-web", ".")
    execute("docker", "network", "create", RUN)
    try:
        exercise()
    finally:
        for project in (RELAY, RUN):
            owned = execute("docker", "ps", "-aq", "--filter", "label=com.docker.compose.project=" + project)
            if owned:
                execute("docker", "rm", "-f", *owned.split())
        if Path("test.json").exists():
            compose("down", "-v")
        execute("docker", "network", "rm", RUN)
        execute("docker", "image", "rm", RUN + "-web", RUN + "-api")
