"""Independent, explicitly subscribed production changes. A change never opens or closes an incident."""

import hashlib
import json
import os
from pathlib import Path
import re
import stat
import time

from . import duty, receipts
from .sources import MAP, CDS

LABELS = {
    "release.start": "发布开始", "release.success": "发布完成", "release.fail": "发布失败",
    "rollback.start": "回滚开始", "rollback.success": "已回滚", "rollback.fail": "回滚失败",
    "process.start": "进程启动",
}
SCHEMA = """
CREATE TABLE IF NOT EXISTS production_changes (
 id TEXT PRIMARY KEY, project TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL,
 route TEXT, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL,
 accepted INTEGER, note TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS change_source (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, state TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS change_attempts (
 change_id TEXT NOT NULL REFERENCES production_changes(id) ON DELETE CASCADE,
 attempt INTEGER NOT NULL, started INTEGER NOT NULL, finished INTEGER, evidence TEXT NOT NULL,
 PRIMARY KEY(change_id,attempt));
"""
MAX_SIZE = 512 * 1024 + 512


def parse(raw, now, source):
    if len(raw) > 512:
        raise ValueError
    row = json.loads(raw)
    if (not isinstance(row, dict) or row.keys() != {"project", "kind", "run", "at"}
            or row["project"] not in (MAP, CDS) or row["kind"] not in LABELS
            or (source == "map" and (row["project"], row["kind"]) != (MAP, "process.start"))
            or (source == "cds" and (row["kind"] == "process.start") != (row["project"] == CDS))
            or type(row["at"]) is not int or not 0 < row["at"] <= now + 5000
            or not isinstance(row["run"], str) or not re.fullmatch("[0-9a-f]{64}", row["run"])):
        raise ValueError
    key = "/".join([row["project"], row["run"], row["kind"]])
    return hashlib.sha256(key.encode()).hexdigest()[:24], row["project"], row["kind"], row["at"]


def read(folder, source, now, *, gaps=None):
    root = Path(folder)
    if not root.is_absolute() or root.is_symlink() or not root.is_dir():
        raise ValueError
    events = []
    for suffix in (".1", ""):
        try:
            fd = os.open(root / (source+"-changes.jsonl"+suffix), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            if suffix:
                continue
            raise
        with os.fdopen(fd, "rb") as f:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise ValueError
            content = f.read(MAX_SIZE+1)
        if len(content) > MAX_SIZE:
            raise ValueError
        for row in content.splitlines():
            try:
                events.append(parse(row, now, source))
            except (json.JSONDecodeError, UnicodeError):
                # Older writers could glue a partial line to the next event. Never infer
                # either event from that row. Keep validating all other rows in full.
                if gaps is None:
                    raise
                gaps.add(source)
    if gaps is not None:
        try:
            (root / (source + "-changes.jsonl.incomplete")).lstat()
        except FileNotFoundError:
            pass
        else:
            gaps.add(source)
    return events


def import_changes(db, inputs, projects, config, now):
    secret = receipts.key_for(db) if config else None
    problems = set()
    rows = []
    for source, folder in inputs.items():
        try:
            rows.extend(read(folder, source, now, gaps=problems))
        except (ValueError, OSError, TypeError, RecursionError):
            problems.add(source)
    with db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("INSERT OR REPLACE INTO change_source VALUES (1,?,?)",
                   (now, ",".join(sorted(problems)) if problems else "ok"))
        for key, project, kind, at in sorted(rows, key=lambda x: x[-1]):
            if project not in projects or now-at > 30*86400_000:
                continue
            send = config and (project, "production.changes") in config.signals and now-at <= 3600_000
            route = receipts.route(secret, "duty", dict(channel=config.primary.host,
                                  recipient=config.primary.target)) if send else None
            db.execute("""INSERT OR IGNORE INTO production_changes(id,project,kind,at,route,status,next_at)
                          VALUES (?,?,?,?,?,?,?)""", (key,project,kind,at,route,"pending" if send else "recorded",now))
        db.execute("DELETE FROM production_changes WHERE at<? AND status IN ('accepted','recorded')", (now-30*86400_000,))


def status(db):
    source = db.execute("SELECT at,state FROM change_source WHERE id=1").fetchone()
    changes = db.execute("""SELECT id,project,kind,at,status,attempts,accepted,note
                             FROM production_changes ORDER BY at DESC,rowid DESC LIMIT 100""")
    return dict(source=dict(source) if source else None, changes=[dict(r, title=LABELS[r["kind"]]) for r in changes])


def audit(db, change_id):
    rows = db.execute("SELECT * FROM change_attempts WHERE change_id=? ORDER BY attempt", (change_id,))
    return [dict(row, evidence=json.loads(row["evidence"])) for row in rows]


def send_one(db, config, now):
    if not config:
        return
    secret = receipts.key_for(db)
    with db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("""SELECT * FROM production_changes WHERE status='pending' AND next_at<=?
                            ORDER BY at,rowid LIMIT 1""", (now,)).fetchone()
        if not row:
            return
        key, project = row["id"], row["project"]
        # A previous sender may have stopped after claiming the lease, even after getting a response.
        db.execute("""UPDATE change_attempts SET finished=?,evidence=json_set(evidence,'$.result','interrupted')
                      WHERE change_id=? AND finished IS NULL""", (now, key))
        route = receipts.route(secret, "duty", dict(channel=config.primary.host,
                               recipient=config.primary.target))
        if (route != row["route"] or (project, "production.changes") not in config.signals
                or row["attempts"] >= 3 or now-row["at"] > 3600_000):
            db.execute("UPDATE production_changes SET status='cancelled',note='需核对时效或原目标' WHERE id=?", (key,))
            return
        attempt = row["attempts"] + 1
        evidence = dict(method="POST", path=duty.PATH, service="MAP", project=project, role="primary",
                        routeTag=route[:16], kind=row["kind"], timeout=duty.TIMEOUT, limit=duty.LIMIT,
                        result="sending")
        db.execute("UPDATE production_changes SET attempts=?,next_at=? WHERE id=?", (attempt, now+30_000, key))
        db.execute("INSERT INTO change_attempts VALUES (?,?,?,NULL,?)",
                   (key, attempt, now, json.dumps(evidence)))

    start = time.monotonic()

    def persist():
        # Commit only the bounded, redacted HTTP facts, before mapping them to delivery state.
        with db:
            db.execute("""UPDATE change_attempts SET evidence=? WHERE change_id=? AND attempt=?
                          AND finished IS NULL""", (json.dumps(evidence, ensure_ascii=False), key, attempt))

    # Use the MAP incident identity contract for idempotency even across an interrupted HTTP response.
    result = duty._post(dict(delivery=key, change=LABELS[row["kind"]], project=project, decided=row["at"],
                             failed=row["kind"].endswith(".fail")), config.primary, evidence, "", persist=persist)
    finished = now + int((time.monotonic() - start) * 1000)
    state = "accepted" if result == "accepted" else "pending" if result == "unavailable" and attempt < 3 else "failed"
    evidence.update(result=result, action="retry" if state == "pending" else state)
    with db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("UPDATE change_attempts SET finished=?,evidence=? WHERE change_id=? AND attempt=?",
                   (finished, json.dumps(evidence, ensure_ascii=False), key, attempt))
        # A late response belongs to its own attempt and cannot undo a newer decision.
        db.execute("""UPDATE production_changes SET status=?,note=?,accepted=?
                      WHERE id=? AND attempts=? AND status='pending'""",
                   (state, duty._REASONS.get(result, ""), finished if state == "accepted" else None, key, attempt))
