"""Private HTTP facts for each literary read. No response body or identity enters the CDS view."""
from hashlib import sha256
import json
import sqlite3
import time

from .sources import MAP

PATH = "/api/logs/literary-signals"
KEEP = 4096
SCHEMA = """
CREATE TABLE IF NOT EXISTS literary_attempts (
 id INTEGER PRIMARY KEY AUTOINCREMENT, started INTEGER NOT NULL, finished INTEGER,
 stage TEXT NOT NULL, evidence TEXT NOT NULL);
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
    facts = dict(project=MAP, service="MAP", method="GET", path=PATH, scopeTag=scope[:16],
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
