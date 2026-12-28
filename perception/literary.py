"""Consume MAP's anonymous literary observations. Never store a manuscript or an account."""

from collections import defaultdict
import json
import os
from pathlib import Path
import re
import stat
import time

from . import healing
from .analysis import MINUTE, item
from .sources import MAP, clock

SCHEMA = """
CREATE TABLE IF NOT EXISTS literary_events (
 seq INTEGER PRIMARY KEY AUTOINCREMENT, lane TEXT NOT NULL, task TEXT NOT NULL,
 stage TEXT NOT NULL, at INTEGER NOT NULL, outcome TEXT NOT NULL, reason TEXT NOT NULL,
 UNIQUE(lane,task,stage));
CREATE INDEX IF NOT EXISTS literary_recent ON literary_events(at);
CREATE TABLE IF NOT EXISTS literary_decisions (
 lane TEXT NOT NULL, task TEXT NOT NULL, step TEXT NOT NULL, at INTEGER NOT NULL,
 PRIMARY KEY(lane,task,step));
CREATE TABLE IF NOT EXISTS literary_triggers (
 incident TEXT PRIMARY KEY REFERENCES cases(id) ON DELETE CASCADE,
 event INTEGER NOT NULL REFERENCES literary_events(seq) ON DELETE CASCADE);
"""

LANES = {"literary.creation": ("business", "creation"), "literary.draft": ("business", "draft"),
         "literary.probe": ("probe", "creation"), "literary.probe-draft": ("probe", "draft")}
STAGES = ("request", "route", "firstToken", "stream", "save", "verify", "readback")
REASONS = frozenset(("ok", "interrupted", "model_error", "empty", "fallback", "conflict", "write_error",
                     "read_error", "superseded", "missing", "version_mismatch", "content_mismatch", "output_mismatch"))
WINDOW = 15 * MINUTE
BURST = 2 * MINUTE
VERIFY_MS = 30_000
MAX_FILE = 1024 * 1024 + 2048
MAX_ROWS = 12_000
FIELDS = {"v", "at", "taskKey", "source", "flow", "stage", "outcome", "reason"}


def parse(line, now):
    if len(line) > 1024:
        raise ValueError
    x = json.loads(line)
    if (not isinstance(x, dict) or x.keys() != FIELDS or type(x["v"]) is not int or x["v"] != 1
            or type(x["at"]) is not int or not 0 < x["at"] <= now + 5000
            or not isinstance(x["taskKey"], str) or not re.fullmatch("[0-9a-f]{32}", x["taskKey"])
            or x["stage"] not in STAGES or x["outcome"] not in ("ok", "fail", "unknown")
            or not isinstance(x["reason"], str) or x["reason"] not in REASONS
            or (x["reason"] == "ok") != (x["outcome"] == "ok")):
        raise ValueError
    lane = next((k for k, v in LANES.items() if v == (x["source"], x["flow"])), None)
    if not lane or x["flow"] == "draft" and x["stage"] in ("route", "stream", "firstToken"):
        raise ValueError
    return lane, x["taskKey"], x["stage"], x["at"], x["outcome"], x["reason"]


def files(directory):
    base = Path(directory)
    if not base.is_absolute() or base.is_symlink() or not base.is_dir():
        raise ValueError
    return base / "literary.jsonl.1", base / "literary.jsonl"


def fingerprint(directory):
    try:
        result = []
        for file in files(directory):
            try:
                s = file.lstat()
                result.append((s.st_ino, s.st_mtime_ns, s.st_size))
            except FileNotFoundError:
                result.append(None)
        return tuple(result)
    except (ValueError, OSError):
        return None


def read(directory):
    # A write can be between its JSON body and newline, or between rotation and reopen.
    # Retry a torn observation before invalidating a prior independent pass.
    for attempt in range(3):
        result = _snapshot(directory)
        if result["outcome"] != "partial" or attempt == 2:
            return result
        time.sleep(.025)


def _snapshot(directory):
    """Read bounded current and rotated files, without following links or blocking on FIFOs."""
    started = clock()
    events, rejected, outcome = [], 0, "missing"
    try:
        before = fingerprint(directory)
        archive, latest = files(directory)
        for file in (archive, latest):
            try:
                fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            except FileNotFoundError:
                continue
            with os.fdopen(fd, "rb") as handle:
                if not stat.S_ISREG(os.fstat(fd).st_mode):
                    raise ValueError
                raw = handle.read(MAX_FILE+1)
            if len(raw) > MAX_FILE:
                raise ValueError
            if file == latest:
                outcome = "ok"
            for line in raw.removeprefix(b"\xef\xbb\xbf").split(b"\n"):
                if not line:
                    continue
                try:
                    event = parse(line, clock())
                    if event[3] >= started - WINDOW:
                        events.append(event)
                except (ValueError, TypeError, RecursionError):
                    rejected += 1
        after = fingerprint(directory)
        # MAP opens the same inode in append mode. A complete prefix remains valid while
        # the writer adds rows. Rotation, replacement and truncation require another read.
        appended = (before and after and before[0] == after[0] and before[1] and after[1]
                    and before[1][0] == after[1][0] and before[1][2] < after[1][2])
        if rejected or (before != after and not appended) or len(events) > MAX_ROWS:
            outcome = "partial"
    except (ValueError, OSError):
        outcome = "invalid"
    return dict(source="literary", started=started, at=clock(), outcome=outcome,
                data=dict(count=len(events), rejected=rejected), events=events[-MAX_ROWS:])


def ingest(db, record):
    # The journal is an overlapping window. Duplicate records cannot count as another task.
    known = set(map(tuple, db.execute("SELECT lane,task,stage FROM literary_events")))
    def unseen():
        for entry in record.get("events", ()):
            if entry[:3] not in known:
                known.add(entry[:3])
                yield entry
    db.executemany("INSERT INTO literary_events(lane,task,stage,at,outcome,reason) VALUES (?,?,?,?,?,?)", unseen())


def _complete(steps, draft):
    required = ["request", "save", "verify", "readback"]
    if not draft:
        required[1:1] = ["firstToken", "stream"]
    if not all(s in steps and steps[s]["outcome"] == "ok" for s in required):
        return False
    # The asynchronous server check and the user's read can arrive in either order.
    times = [steps[s]["at"] for s in required[:-1]]
    return times == sorted(times) and steps["readback"]["at"] >= steps["save"]["at"]


def _missing(steps, now):
    saved = steps.get("save")
    return bool(saved and saved["outcome"] == "ok" and "verify" not in steps
                and now - saved["at"] >= VERIFY_MS)


def _evidence(row, count):
    reason, stage = row["reason"], row["stage"]
    if stage in ("readback", "verify"):
        result = {"version_mismatch": "读到更早的版本", "output_mismatch": "生成结果与写入时不一致",
                  "content_mismatch": "正文与写入时不一致"}.get(reason, "内容校验失败")
        label = "刷新回读" if stage == "readback" else "写后核验"
        return (label + "异常", f"保存已返回成功，{label}时{result}。", "先保护原稿，避免覆盖。核对版本、正文和配图标记，修复后连续复测两次。")
    if stage == "save":
        return "作品写入失败", f"近期有 {count} 个不同任务写入失败。", "核对写入错误和持久化结果，先保护未保存的内容。"
    return "流式生成中断", f"近期有 {count} 个不同任务未完整生成。", "检查终止原因、模型路由与备用线路，复测完整生成。"


def _observe(db, lane, tasks, feed, now, transition):
    """Apply decisions in evidence order. A replay, a refresh or one successful HTTP call cannot close."""
    draft = LANES[lane][1] == "draft"
    actions = []
    for key, steps in tasks.items():
        for stage, row in steps.items():
            if row["outcome"] != "fail" or stage not in ("stream", "save", "verify", "readback"):
                continue
            if stage in ("verify", "readback") and (steps.get("save", {}).get("outcome") != "ok"
                                                    or steps["save"]["at"] > row["at"]):
                continue
            actions.append((row["at"], 1, key, stage, row))
        if feed == "ok" and _complete(steps, draft):
            actions.append((max(steps[s]["at"] for s in ("verify", "readback")), 0, key, "complete", None))
    if not actions:
        return
    known = set(map(tuple, db.execute("SELECT task,step FROM literary_decisions WHERE lane=?", (lane,))))
    failures = defaultdict(dict)
    for at, bad, task, stage, row in sorted(actions):
        if bad:
            group = failures[stage]
            group[task] = at
        if (task, stage) in known:
            continue
        db.execute("INSERT INTO literary_decisions VALUES (?,?,?,?)", (lane, task, stage, at))
        active = db.execute("SELECT * FROM cases WHERE project=? AND signal=? AND closed IS NULL",
                            (MAP, lane)).fetchone()
        if not bad:
            if not active or at <= active["seen"] or steps_started(tasks[task]) <= active["seen"]:
                continue
            report = item(MAP, lane, "ok", "创作链路复测通过", "同一任务的保存、核验和刷新回读均已通过。",
                          "继续观察下一次独立任务。", at)
        else:
            count = sum(t >= at - BURST for t in group.values())
            if stage in ("save", "stream") and count < 2 and not active:
                continue
            title, evidence, action = _evidence(row, count)
            level = "warn" if stage == "verify" else "failed"
            if active and json.loads(active["card"])["state"] == "failed":
                level = "failed"
            prefix = ("探针 · " if LANES[lane][0] == "probe" else "") + ("草稿" if draft else "文学创作")
            report = item(MAP, lane, level, prefix + " · " + title, evidence, action, at)
            report["facts"] = [dict(label="信号来源", value="独立探针" if LANES[lane][0] == "probe" else "实际业务"),
                               dict(label="关联任务", value=str(count))]
        report.update(lane=LANES[lane][0], flow=LANES[lane][1])
        transition(db, report, now)
        if bad and not active:
            # Record the exact event opening the case. Concurrent tasks can share a millisecond.
            db.execute("""INSERT OR IGNORE INTO literary_triggers(incident,event)
                          SELECT id,? FROM cases WHERE project=? AND signal=? AND closed IS NULL AND seen=?""",
                       (row["seq"], MAP, lane, at))


def steps_started(steps):
    return steps["request"]["at"]


def _visible_events(events, waiting):
    """Keep evidence together within CDS's 36-row limit, even with interleaved streams."""
    events.sort(key=lambda e: e["at"])
    if len(events) <= 36:
        return events
    sizes = defaultdict(int)
    for event in events:
        sizes[event["task"]] += 1
    newest = events[-1]["task"]
    last_failure = next((e["task"] for e in reversed(events) if e["outcome"] == "fail"), None)
    priority = [newest, waiting, last_failure]
    priority.extend(e["task"] for e in reversed(events))
    keep = set()
    remaining = 36
    for key in priority:
        if key is not None and key not in keep and sizes[key] <= remaining:
            keep.add(key)
            remaining -= sizes[key]
            if not remaining:
                break
    return [e for e in events if e["task"] in keep]


def project(db, now, record, transition=None):
    """Return only fixed vocabulary, counts and local ordinals. No source task keys leave the ledger."""
    status = "off" if not record else record["outcome"]
    if record and now - record["at"] > 45_000:
        status = "stale"
    if transition:
        db.execute("DELETE FROM literary_events WHERE at<?", (now-WINDOW,))
        db.execute("DELETE FROM literary_decisions WHERE at<?", (now-WINDOW,))
        db.execute("""DELETE FROM literary_events WHERE seq < (SELECT seq FROM literary_events
                      ORDER BY seq DESC LIMIT 1 OFFSET ?)""", (MAX_ROWS-1,))
    by_lane = {name: defaultdict(dict) for name in LANES}
    rows = db.execute("SELECT * FROM literary_events WHERE at BETWEEN ? AND ? ORDER BY at,seq", (now-WINDOW, now))
    for r in rows:
        by_lane[r["lane"]][r["task"]][r["stage"]] = dict(r)
    if sum(len(task) for tasks in by_lane.values() for task in tasks.values()) >= MAX_ROWS:
        status = "partial"
    lanes, activity = [], []
    for lane, tasks in by_lane.items():
        origin, flow = LANES[lane]
        if transition:
            if status != "ok":
                interrupt(db, lane, now, transition)
            else:
                _observe(db, lane, tasks, status, now, transition)
        events, waiting = [], []
        stages = STAGES if flow == "creation" else ("request", "save", "verify", "readback")
        totals = {s: dict(stage=s, ok=0, fail=0, unknown=0) for s in stages}
        last = db.execute("""SELECT c.id,c.opened,c.closed,c.owner,c.seen,c.good,t.event,
                          (SELECT MIN(e.at) FROM events e WHERE e.id=c.id AND e.kind='taken') AS taken_at
                          FROM cases c
                          LEFT JOIN literary_triggers t ON c.id=t.incident WHERE c.project=? AND c.signal=?
                          ORDER BY c.rowid DESC LIMIT 1""", (MAP, lane)).fetchone()
        for steps in tasks.values():
            task = min(e["seq"] for e in steps.values())
            # Keep each task intact. Preserve the local ordinal used in the existing detail view.
            activity.append(dict(task=task, signal=lane, complete=_complete(steps, flow == "draft"),
                                 samples=[[r["at"], r["stage"], r["outcome"], r["reason"]] for r in steps.values()]))
            if last and last["event"] and any(e["seq"] == last["event"] for e in steps.values()):
                activity[-1]["incident"] = last["id"]
            if _missing(steps, now):
                waiting.append((steps["save"]["at"], task))
                activity[-1]["gapAt"] = steps["save"]["at"] + VERIFY_MS
            for row in steps.values():
                events.append(dict(task=task, **{k: row[k] for k in ("at", "stage", "outcome", "reason")}))
                totals[row["stage"]][row["outcome"]] += 1
        events = _visible_events(events, min(waiting)[1] if waiting else None)
        lanes.append(dict(signal=lane, origin=origin, flow=flow, stages=list(totals.values()),
                          tasks=len(tasks), events=events,
                          complete=sum(_complete(s,flow == "draft") for s in tasks.values()),
                          pending=len(waiting),
                          last=dict(id=last["id"], opened=last["opened"], closed=last["closed"],
                                    taken=bool(last["owner"]), takenAt=last["taken_at"], firstConfirmedAt=last["good"] or None,
                                    confirmedAt=last["seen"] if last["closed"] else None) if last else None))
    result = dict(feed=status, at=record["at"] if record else 0, windowMs=WINDOW, lanes=lanes)
    if record:
        result["activity"] = dict(tasks=sorted(activity, key=lambda t: t["task"])[-1000:],
                                  runs=healing.recent(db, now, WINDOW))
    if record and ((status == "invalid" and record.get("issue") in ("access", "endpoint"))
                   or (status == "partial" and record.get("issue") == "loss")):
        result["issue"] = record["issue"]
    return result


def interrupt(db, lane, now, transition):
    row = db.execute("SELECT card FROM cases WHERE project=? AND signal=? AND closed IS NULL", (MAP,lane)).fetchone()
    if row and json.loads(row["card"])["state"] != "gap":
        transition(db, dict(json.loads(row["card"]), state="gap", facts=[],
                            evidence="采集出现缺口，连续恢复计数已中断。", action="恢复采集后重新核验两次独立任务。"), now)
