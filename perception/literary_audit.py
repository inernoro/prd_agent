"""Private HTTP facts for literary and monitoring reads. Never export bodies or identities."""
from contextlib import contextmanager
from contextvars import ContextVar
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
import time
from urllib.parse import urlsplit
from uuid import uuid4

from . import sources

PATH = "/api/logs/literary-signals"
KEEP = 4096
SCHEMA = """
CREATE TABLE IF NOT EXISTS literary_attempts (
 id INTEGER PRIMARY KEY AUTOINCREMENT, started INTEGER NOT NULL, finished INTEGER,
 stage TEXT NOT NULL, evidence TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS source_attempts (
 id INTEGER PRIMARY KEY AUTOINCREMENT, batch TEXT NOT NULL, sequence INTEGER NOT NULL,
 source TEXT NOT NULL, sampled INTEGER NOT NULL, started INTEGER NOT NULL, finished INTEGER,
 stage TEXT NOT NULL, evidence TEXT NOT NULL, outcome TEXT, UNIQUE(batch, sequence));
"""
REASONS = {
    "INVALID_CURSOR": "采集位置或等待时间无效",
    "LITERARY_SIGNALS_UNAVAILABLE": "文学创作采集服务未运行",
    "PERMISSION_DENIED": "权限不足",
    "UNAUTHORIZED": "未获授权",
}


def digest(value):
    return sha256(value.encode("utf-8", "replace")).hexdigest()


def _shape(doc, key, kind):
    if key not in doc:
        return dict(state="missing")
    v = doc[key]
    state = "null" if v is None else "type" if type(v) is not kind else "present"
    if isinstance(v, str) and kind is str:
        state = "empty" if v == "" else "blank" if not v.strip() else state
    result = dict(state=state, type=type(v).__name__)
    if type(v) in (str, list, dict):
        result["length"] = len(v)
    return result


def snapshot(facts, doc, feed, valid_uuid):
    envelope = doc if type(doc) is dict else {}
    data = envelope.get("data") if type(envelope.get("data")) is dict else {}
    err = envelope.get("error") if type(envelope.get("error")) is dict else {}
    fields = {k: _shape(envelope, k, v) for k, v in (("data", dict), ("success", bool), ("error", dict))}
    for k in ("feedId", "generation"):
        field = fields[k] = _shape(data, k, str)
        if field["state"] == "present":
            field["state"] = "valid" if valid_uuid(data[k]) else "invalid"
            if k == "feedId" and field["state"] == "valid":
                field["state"] = "match" if data[k] == feed else "mismatch"
    for k in ("at", "floor", "head", "dropped"):
        field = fields[k] = _shape(data, k, int)
        if field["state"] == "present":
            if 0 <= data[k] < 2**63:
                field["value"] = data[k]
            else:
                field["state"] = "invalid"
    fields["events"] = _shape(data, "events", list)
    facts["fields"] = fields
    if type(envelope.get("success")) is bool:
        facts["success"] = envelope["success"]
    code = err.get("code")
    if isinstance(code, str):
        if code in REASONS:
            facts.update(errorCode=code, upstreamReason=REASONS[code])
        else:
            facts["errorCodeSha256"] = digest(code)
    for k in ("traceId", "requestId"):
        v = err.get(k) or envelope.get(k)
        if isinstance(v, str):
            facts[k + "Sha256"] = digest(v)


def connect(path):
    # A worker owns this short-lived connection. It never advances the business cursor.
    return sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=2)


def begin(db, started, scope, previous, wait, timeout, limit, configured_at, instance, build):
    facts = dict(project=sources.MAP, service="MAP", method="GET", path=PATH, scopeTag=scope[:16],
                 cursorTag=digest(json.dumps(previous))[:24], wait=wait, timeout=timeout, limit=limit,
                 credentialUpdatedAt=configured_at, readerInstance=instance, readerBuild=build, bodyOmitted="privacy")
    with db:
        row = db.execute("""INSERT INTO literary_attempts(started,stage,evidence)
                            SELECT ?, 'request', ? FROM literary_cursor WHERE scope=?""",
                         (started, json.dumps(facts), scope))
        if row.rowcount != 1:
            raise sqlite3.DatabaseError("literary scope changed")
        db.execute("DELETE FROM literary_attempts WHERE id<=?", (row.lastrowid - KEEP,))
    return row.lastrowid, facts


def persist(db, attempt, stage, facts, finished, start):
    facts["elapsedMs"] = int(1000 * (time.monotonic() - start))
    with db:
        row = db.execute("UPDATE literary_attempts SET stage=?, finished=?, evidence=? WHERE id=?",
                         (stage, finished, json.dumps(facts, ensure_ascii=False), attempt))
        if row.rowcount != 1:
            raise sqlite3.DatabaseError("missing literary attempt")


def audit(db, attempt=None):
    rows = db.execute("""SELECT id AS attemptId,started,finished,stage,evidence FROM literary_attempts
                         WHERE ? IS NULL OR id=? ORDER BY id DESC LIMIT 20""", (attempt, attempt))
    return [dict(row, evidence=json.loads(row["evidence"])) for row in rows]


# The same source can issue several requests (one per board, or a queue followed
# by individual checks). Context is local to the reader and reset even on timeout.
_batch = ContextVar("source_batch", default=None)
_instance = uuid4().hex[:16]
_build = sha256(Path(__file__).read_bytes() + Path(__file__).with_name("sources.py").read_bytes()).hexdigest()[:16]
_required = {
    "overview": {"targets": list, "generatedAt": "time"}, "map": {"checks": dict},
    "inspections": {"projectId": str, "inspections": list}, "dispatch": {"branches": list},
    "blocks": {"logs": list}, "streams": {"logs": list}, "handoffs": {"records": list},
    "admission": {"generatedAt": "time", "deploymentPhases": dict}, "janitor": {"disk": dict},
    "builds": {"runs": list}, "buildOutcomes": {"runs": list}, "verifier": {"runs": list},
    "boardReference": {"checks": dict}, "board": {"fetchedAt": "time"},
    "snapshot": {"fetchedAt": "time"}, "run": {"run": dict},
}
_paths = frozenset(("/api/healthz/deep", "/api/uptime/summary", "/api/projects/prd-agent/inspection-checks",
                    "/api/deployment-runs", "/api/branches", "/api/janitor/state", "/api/http-logs",
                    "/api/self-update-history", "/api/cds-system/perf-health"))
_codes = {**REASONS, "FORBIDDEN": "禁止访问", "NOT_FOUND": "未找到资源", "UNAVAILABLE": "暂不可用",
          "RATE_LIMITED": "请求过于频繁", "BAD_REQUEST": "请求参数无效", "INTERNAL_ERROR": "上游内部错误"}


def response_headers(facts, headers):
    kind = headers.get("Content-Type", "").partition(";")[0].strip().lower()
    types = ("application/json", "application/problem+json", "application/health+json",
             "text/html", "text/plain", "application/octet-stream")
    facts["contentType"] = kind if kind in types else ("other" if kind else "missing")
    length = headers.get("Content-Length", "").strip()
    if length.isascii() and length.isdecimal() and len(length) <= 18:
        facts["declaredBytes"] = int(length)
    trace = headers.get("X-Request-Id") or headers.get("X-Trace-Id")
    if trace:
        facts["headerIdSha256"] = digest(trace)


def source_snapshot(facts, payload):
    """Only fixed field names, shape, known codes and fingerprints can cross this boundary."""
    facts["jsonType"] = type(payload).__name__
    doc = payload if isinstance(payload, dict) else {}
    err = doc.get("error")
    obj = err if isinstance(err, dict) else {}
    if type(doc.get("success")) is bool:
        facts["success"] = doc["success"]
    code = obj.get("code", doc.get("code", err))
    if isinstance(code, str) and code.upper() in _codes:
        facts.update(errorCode=code.upper(), upstreamReason=_codes[code.upper()])
    elif type(code) is int and 0 <= code <= 599:
        facts["errorCode"] = code
    elif type(code) in (str, int):
        facts["errorCodeSha256"] = digest(str(code))
    reason = obj.get("message") or doc.get("message") or doc.get("reason")
    if isinstance(reason, str):
        facts.update(reasonLength=len(reason), reasonSha256=digest(reason))
    for k in ("traceId", "requestId"):
        v = obj.get(k) or doc.get(k)
        if isinstance(v, str):
            facts[k + "Sha256"] = digest(v)
    fields = facts["fields"] = {}
    if facts["operation"] == "snapshot" and "data" in doc:
        fields["data"] = _shape(doc, "data", dict)
        doc = doc["data"] if isinstance(doc["data"], dict) else {}
    for k, kind in _required.get(facts["operation"], {}).items():
        field = fields[k] = _shape(doc, k, str if kind == "time" else kind)
        if kind == "time" and field["state"] not in ("missing", "null", "empty", "blank"):
            field["state"] = ("valid" if sources.timestamp(doc[k]) else "invalid"
                              if type(doc[k]) in (str, int) else "type")
        if k == "projectId" and field["state"] == "present":
            field["state"] = "match" if doc[k] == sources.MAP else "mismatch"
        if field["state"] == "present" and kind is list and any(type(x) is not dict for x in doc[k]):
            field["itemTypeMismatch"] = True
        if k == "checks" and field["state"] == "present":
            if any(type(group) is not list or any(type(x) is not dict for x in group) for group in doc[k].values()):
                field["itemTypeMismatch"] = True
    if facts["operation"] == "admission":
        fields["scheduler"] = _shape(doc, "scheduler", dict)
        scheduler = doc["scheduler"] if isinstance(doc.get("scheduler"), dict) else {}
        path = "scheduler.memoryCapacity"
        fields[path] = _shape(scheduler, "memoryCapacity", dict)
        capacity = scheduler.get("memoryCapacity")
        if isinstance(capacity, dict):
            scope = fields[path + ".scope"] = _shape(capacity, "scope", str)
            if scope["state"] == "present" and capacity["scope"] not in ("host", "docker"):
                scope["state"] = "invalid"
            for name in ("limitMB", "usedMB", "totalMB"):
                kind = float if type(capacity.get(name)) is float else int
                fields[path + "." + name] = _shape(capacity, name, kind)


class SourceBatch:
    def __init__(self, path, projects, source, started):
        self.path, self.source, self.sampled = path, source, started
        self.scope = ",".join(sorted(projects))
        self.id, self.sequence, self.db = uuid4().hex, 0, None

    def begin(self, url, key, timeout, limit):
        if self.path is None or self.source not in _required:
            raise sqlite3.DatabaseError("missing source audit scope")
        if self.db is None:
            self.db = connect((self.path / "state.sqlite3").absolute())
        target = urlsplit(url)
        path = target.path if target.path in _paths else "[omitted]"
        operation = self.source
        if target.path.startswith("/api/deployment-runs/"):
            path, operation = "/api/deployment-runs/:id", "run"
        if target.path.startswith("/api/model-leaderboard/public-snapshot/"):
            path, operation = "/api/model-leaderboard/public-snapshot/:board", "snapshot"
        facts = dict(service="MAP" if self.source in ("map", "board", "boardReference") else "CDS",
                     scope=self.scope, operation=operation, method="GET", path=path,
                     hostTag=digest(target.netloc)[:16], targetTag=digest(url)[:24], timeoutMs=round(timeout*1000),
                     limit=limit, readerInstance=_instance, readerBuild=_build, bodyOmitted="privacy",
                     configSource="environment", configUpdatedAt=None)
        if key:
            facts["credentialTag"] = digest(key)[:16]
        self.sequence += 1
        with self.db:
            row = self.db.execute("""INSERT INTO source_attempts(batch,sequence,source,sampled,started,stage,evidence)
                SELECT ?,?,?,?,?, 'request',? FROM settings WHERE scope=?""",
                (self.id, self.sequence, self.source, self.sampled, sources.clock(), json.dumps(facts), self.scope))
            if row.rowcount != 1:
                raise sqlite3.DatabaseError("source scope changed")
            self.db.execute("DELETE FROM source_attempts WHERE id<=?", (row.lastrowid - KEEP,))
        return row.lastrowid, facts

    def persist(self, attempt, stage, facts, start):
        facts["elapsedMs"] = int(1000 * (time.monotonic() - start))
        with self.db:
            row = self.db.execute("UPDATE source_attempts SET stage=?, finished=?, evidence=? WHERE id=?",
                                  (stage, None if stage == "headers" else sources.clock(),
                                   json.dumps(facts, ensure_ascii=False), attempt))
            if row.rowcount != 1:
                raise sqlite3.DatabaseError("missing source evidence")

    def finish(self, outcome):
        if self.db:
            with self.db:
                row = self.db.execute("UPDATE source_attempts SET outcome=? WHERE batch=?", (outcome, self.id))
                if row.rowcount != self.sequence:
                    raise sqlite3.DatabaseError("incomplete source audit")


@contextmanager
def source_batch(path, projects, source, started):
    batch = SourceBatch(path, projects, source, started)
    token = _batch.set(batch)
    try:
        yield batch
    finally:
        _batch.reset(token)
        if batch.db:
            batch.db.close()


def current_batch():
    batch = _batch.get()
    if batch is None:
        raise sqlite3.DatabaseError("unscoped source read")
    return batch


def source_audit(db, attempt=None, source=None):
    rows = db.execute("""SELECT id AS attemptId,batch,sequence,source,sampled,started,finished,stage,evidence,outcome
        FROM source_attempts WHERE (? IS NULL OR id=?) AND (? IS NULL OR source=?) ORDER BY id DESC LIMIT 20""",
        (attempt, attempt, source, source))
    return [dict(row, evidence=json.loads(row["evidence"])) for row in rows]
