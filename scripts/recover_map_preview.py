"""One incident, one guarded preview recovery. Run on the authorized operator host.

This adapter, not the perception container, holds the CDS CLI credentials.
No listener, command from a report, implicit current branch, or automatic site switch.
"""
import argparse
from contextlib import closing
import http.client
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
import sys
import time
from urllib import request, error

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / ".claude/skills/cds/cli"))
from perception.admission import Scope, SAMPLES, capacity, request_budget, stable
from perception.sources import MAP, NoRedirect, clock, timestamp
import cdscli as cli


def audit(stage, **values):
    print(json.dumps(dict(at=clock(), stage=stage, **values), separators=(",", ":")), flush=True)


def read(path):
    status, data, _ = cli._request("GET", path, timeout=12, follow_redirects=False, fatal_network_errors=False)
    if status != 200 or not isinstance(data, dict):
        raise ValueError("CDS read unavailable")
    return data


def current(scope):
    rows = [b for b in read("/api/branches")["branches"] if b.get("id") == scope.branch_id]
    if len(rows) != 1:
        raise ValueError("ambiguous preview")
    return rows[0]


def deployment(run_id):
    return read("/api/deployment-runs/"+run_id)["run"]


def head(scope):
    ref = "refs/heads/"+scope.branch
    result = subprocess.run(["git", "ls-remote", "--exit-code", "origin", ref], cwd=ROOT,
                            capture_output=True, text=True, check=True, timeout=15,
                            env=dict(os.environ, GIT_TERMINAL_PROMPT="0"))
    sha, actual = result.stdout.strip().split()
    return sha if actual == ref else None


def original_executor(run):
    # A new site or a different placement could have a completely different memory budget.
    events = [e.get("detail") for e in run.get("events", []) if e.get("phase") == "artifact-check"]
    last = events[-1] if events else None
    if not (isinstance(last, dict) and last.get("runId") == run["id"] and last.get("outcome") == "ready"
            and last.get("executorId") == "local" and last.get("requiredProfiles")
            and last.get("requiredProfiles") == last.get("checkpointedProfiles")):
        return None
    nodes = read("/api/executors")["executors"]
    if (len(nodes) == 1 and nodes[0].get("role") == "embedded" and nodes[0].get("status") == "online"
            and re.fullmatch("[a-zA-Z0-9_.-]{1,128}", nodes[0].get("id", ""))):
        return nodes[0]["id"]
    return None


def preflight(scope):
    imports = read("/api/pending-imports")
    if (imports.get("ok") is not True or imports.get("degraded") or not isinstance(imports.get("imports"), list)
            or any(i.get("projectId") == MAP and i.get("status") == "pending" for i in imports["imports"])):
        return None
    sha = head(scope)
    branch = current(scope)
    run = deployment(scope.failed)
    if not scope.eligible(branch, run, sha):
        return None
    budget = request_budget(run)
    if budget and branch.get("services") and 0 <= clock()-timestamp(run.get("finishedAt")) < 24*3600_000:
        executor = original_executor(run)
        if executor and not branch.get("executorId") and run["events"]:
            return budget, sorted(branch["services"]), executor
    return None


def post(scope, executor):
    # The server checks recoveryRunId again inside the branch lease, after artifact verification.
    # Do not follow redirects, replay the POST or log the stream. Reconcile using the run header.
    data = json.dumps(dict(commitSha=scope.sha, recoveryRunId=scope.failed, targetExecutorId=executor)).encode()
    req = request.Request(cli._cds_base()+"/api/branches/"+scope.branch_id+"/deploy", data=data, method="POST",
                          headers={"Content-Type": "application/json", "X-CdsCli-Version": cli.VERSION,
                                   "Accept": "text/event-stream", **cli._auth_headers()})
    try:
        with request.build_opener(NoRedirect()).open(req, timeout=150) as response:
            run_id = response.headers.get("X-CDS-Deployment-Run-Id", "")
            if response.status == 200 and re.fullmatch(r"dr_[a-f0-9]{24}", run_id) and run_id != scope.failed:
                return run_id, response.status
            if not run_id and response.headers.get_content_type() == "text/event-stream":
                # Some CDS versions report an admission rejection as SSE over HTTP 200.
                event = response.read(8192).decode("utf8", "replace").splitlines()
                if event and event[0].strip() == "event: error":
                    audit("rejected")
            return None, response.status
    except error.HTTPError as exc:
        exc.close()
        return None, exc.code
    except (http.client.HTTPException, OSError):
        return None, 0


def reserve(db, scope, services):
    # Claim before sending. A process crash or a lost reply can only lead to reconciliation.
    with db:
        result = db.execute("INSERT OR IGNORE INTO claims VALUES (?,?,?,?,?,NULL,NULL)",
                            (scope.failed, scope.branch_id, scope.sha, clock(), json.dumps(services)))
    return result.rowcount == 1


def publish(path, scope, stage, services, running=0, passes=0):
    if not path:
        return
    action = dict(at=clock(), stage=stage, sha=scope.sha[:9], total=len(services), running=running, passes=passes)
    with tempfile.NamedTemporaryFile(dir=path, mode="w", delete=False) as file:
        try:
            json.dump(action, file)
            file.flush()
            os.fsync(file.fileno())
            os.replace(file.name, path/"preview-action.json")
        finally:
            Path(file.name).unlink(missing_ok=True)


def check(scope, receipt, services, deadline, path=None):
    consecutive = 0
    while True:
        run = deployment(receipt)
        branch = current(scope)
        if (run.get("id") != receipt or run.get("branchId") != scope.branch_id
                or run.get("projectId") != MAP or run.get("commitSha") != scope.sha
                or branch.get("lastDeploymentRunId") != receipt or not scope.matches(branch)):
            publish(path, scope, "handoff", services)
            audit("superseded")
            return 3
        ready = scope.serving(branch, run, receipt, services)
        consecutive = consecutive+1 if ready else 0
        running = sorted(k for k, v in branch["services"].items() if k in services and v.get("status") == "running")
        stage = "verified" if consecutive >= 2 else "observe"
        publish(path, scope, stage, services, len(running), consecutive)
        audit(stage, run=receipt,
              phase=run.get("phase"), status=run.get("status"), services=running,
              manifestMatches=ready, sameImageTags=branch.get("runningCommitSha") == scope.sha,
              targetImages=sum(str(v.get("deployedImage", "")).split("@")[0].endswith(":sha-"+scope.sha)
                               for v in branch["services"].values()),
              version=(branch.get("previewDeployment") or {}).get("servingVersionVerified") is True,
              consecutive=consecutive)
        if consecutive >= 2:
            return 0
        if run.get("status") in ("failed", "cancelled") or time.monotonic()+5 > deadline:
            publish(path, scope, "handoff", services, len(running))
            audit("handoff")
            return 4
        time.sleep(5)


def recover(db, scope, execute, seconds, path=None):
    deadline = time.monotonic()+seconds
    db.execute("""CREATE TABLE IF NOT EXISTS claims(
        failed TEXT PRIMARY KEY, branch TEXT, sha TEXT, sent INTEGER, services TEXT, receipt TEXT, http INTEGER)""")
    row = db.execute("SELECT branch,sha,services,receipt FROM claims WHERE failed=?", (scope.failed,)).fetchone()
    if row:
        if row[0:2] == (scope.branch_id, scope.sha) and row[3] and re.fullmatch(r"dr_[a-f0-9]{24}", row[3]):
            return check(scope, row[3], json.loads(row[2]), deadline, path)
        audit("already-claimed")
        return 3

    initial = preflight(scope)
    if not initial:
        audit("ineligible")
        return 3
    budget, services, executor = initial
    samples = []
    while time.monotonic() < deadline:
        final = len(samples) >= SAMPLES-1
        if final and preflight(scope) != initial:
            audit("changed")
            return 3
        source = read("/api/cds-system/perf-health")
        sample = capacity(source, clock(), *budget)
        samples = stable(samples, sample)
        audit("recheck", sample=sample, consecutive=len(samples))
        if final and len(samples) == SAMPLES and time.monotonic() < deadline:
            if not execute:
                audit("read-only")
                return 0
            if not reserve(db, scope, services):
                audit("already-claimed")
                return 3
            publish(path, scope, "dispatch", services)
            audit("dispatch", failed=scope.failed, sha=scope.sha)
            receipt, status = post(scope, executor)
            with db:
                db.execute("UPDATE claims SET receipt=?, http=? WHERE failed=?", (receipt, status, scope.failed))
            audit("accepted" if receipt else "unconfirmed", run=receipt, http=status)
            publish(path, scope, "accepted" if receipt else "handoff", services)
            return check(scope, receipt, services, deadline, path) if receipt else 4
        time.sleep(5.1)
    if execute:
        publish(path, scope, "handoff", services)
    audit("no-window")
    return 4


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("branch-id", "branch", "sha", "failed", "state-dir"):
        parser.add_argument("--"+key, required=True)
    parser.add_argument("--seconds", type=int, default=1500)
    parser.add_argument("--execute-once", action="store_true", help="authorize one guarded POST for this incident")
    args = parser.parse_args()
    scope = Scope(args.branch_id, args.branch, args.sha, args.failed)
    if not 15 <= args.seconds <= 3600:
        parser.error("--seconds must be in [15,3600]")
    cli._load_local_credentials()
    site = cli._read_instance_private("active-instance.json", {}).get("id")
    if site:
        cli._apply_instance(cli._instance_entry(site), require_project=False)
    if not cli._cds_base().startswith("https://"):
        parser.error("HTTPS CDS instance required")
    path = Path(args.state_dir)
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.is_symlink() or path.stat().st_mode & 0o077 or path.stat().st_uid != os.getuid():
        parser.error("private state directory required")
    with closing(sqlite3.connect(path/"preview-recovery.sqlite3")) as db:
        return recover(db, scope, args.execute_once, args.seconds, path if args.execute_once else None)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        sys.exit(main())
    except (ValueError, KeyError, TypeError, AttributeError, OSError, http.client.HTTPException,
            sqlite3.Error, subprocess.SubprocessError) as exc:
        audit("unavailable", category=type(exc).__name__)
        sys.exit(4)
