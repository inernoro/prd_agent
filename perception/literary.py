"""Consume MAP's anonymous literary observations. Never store a manuscript or an account."""

from bisect import bisect_right
from collections import defaultdict, deque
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
CREATE TABLE IF NOT EXISTS literary_boundaries (
 lane TEXT PRIMARY KEY, cutoff INTEGER NOT NULL);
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


def fingerprint(directory, *, include_publisher=False):
    try:
        result = []
        paths = files(directory)
        if include_publisher:
            paths += (Path(directory) / "literary.publisher.json",)
        for file in paths:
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
        result = _snapshot(directory, final_attempt=attempt == 2)
        if result["outcome"] != "partial" or result.get("issue") == "loss" or attempt == 2:
            return result
        time.sleep(.025)


def _read_bounded(path, limit):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as handle:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError
        raw = handle.read(limit+1)
    if len(raw) > limit:
        raise ValueError
    return raw


def _publisher(directory):
    """A readable journal may be left behind by a writer that is no longer working."""
    try:
        pulse = json.loads(_read_bounded(Path(directory) / "literary.publisher.json", 512))
    except FileNotFoundError:
        return "missing"
    if (type(pulse) is not dict or set(pulse) != {"v", "at", "ok"}
            or type(pulse["v"]) is not int or pulse["v"] != 1
            or type(pulse["ok"]) is not bool or type(pulse["at"]) is not int):
        raise ValueError
    age = clock() - pulse["at"]
    if age < -5000:
        raise ValueError
    if age > 45_000:
        return "timeout"
    return "ok" if pulse["ok"] else "loss"


def _snapshot(directory, *, final_attempt=False):
    """Read bounded current and rotated files, without following links or blocking on FIFOs."""
    started = clock()
    events, rejected, outcome = [], 0, "missing"
    details = {}
    try:
        before = fingerprint(directory)
        archive, latest = files(directory)
        for file in (archive, latest):
            try:
                raw = _read_bounded(file, MAX_FILE)
            except FileNotFoundError:
                continue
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
        publisher = _publisher(directory)
        # A stable bad row can survive a writer upgrade in the rotated journal. Only
        # accept the other rows as positive evidence with a fresh, valid heartbeat.
        if publisher == "loss" or (final_attempt and rejected and before == after and publisher == "ok"):
            outcome, details["issue"] = "partial", "loss"
        elif outcome == "ok":
            outcome = publisher
    except (ValueError, OSError, RecursionError):
        outcome = "invalid"
    return dict(source="literary", started=started, at=clock(), outcome=outcome,
                data=dict(count=len(events), rejected=rejected), events=events[-MAX_ROWS:], **details)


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


def _actions(tasks, draft, now):
    """Index the whole overlapping window before deciding which task can be a retest."""
    actions, starts = [], {}
    outstanding, gap = None, 0
    for key, steps in tasks.items():
        saved, verified = steps.get("save"), steps.get("verify")
        if saved and saved["outcome"] == "ok":
            if _missing(steps, now):
                gap = max(gap, saved["at"] + VERIFY_MS)
            elif not verified:
                # A newer task may finish before an earlier asynchronous check. Defer
                # counting its pass, without consuming it or paging about a normal delay.
                outstanding = min(outstanding or saved["at"], saved["at"])
            elif verified["outcome"] == "unknown":
                gap = max(gap, verified["at"])
        for stage, row in steps.items():
            if row["outcome"] != "fail" or stage not in ("stream", "save", "verify", "readback"):
                continue
            if stage in ("verify", "readback") and (not saved or saved["outcome"] != "ok"
                                                    or saved["at"] > row["at"]):
                continue
            actions.append((row["at"], 0, key, stage, row))
        if _complete(steps, draft):
            end = max(steps[s]["at"] for s in ("verify", "readback"))
            starts[end] = min(starts.get(end, end), steps["request"]["at"])
            actions.append((end, 1, key, "complete", None))
    return sorted(actions), starts, outstanding, gap


def _observe(db, lane, tasks, now, transition, *, failures_only=False):
    """Decide in event order, even when a prior read saw the later half of a burst first."""
    origin, flow = LANES[lane]
    actions, starts, outstanding, gap = _actions(tasks, flow == "draft", now)
    if gap:
        interrupt(db, lane, now, transition, cutoff=gap, missing=True)
    if not actions:
        return
    boundary = db.execute("SELECT cutoff FROM literary_boundaries WHERE lane=?", (lane,)).fetchone()
    cutoff = boundary[0] if boundary else 0
    known = set(map(tuple, db.execute("SELECT task,step FROM literary_decisions WHERE lane=?", (lane,))))
    failures = defaultdict(deque)
    bad_times = [at for at, complete, *_ in actions if not complete]

    def latest():
        return db.execute("SELECT * FROM cases WHERE project=? AND signal=? ORDER BY rowid DESC LIMIT 1",
                          (MAP, lane)).fetchone()

    last = latest()
    # Failure wins a timestamp tie. Each task contributes at most one row per stage.
    for at, complete, task, stage, row in actions:
        active = last if last and last["closed"] is None else None
        correction = None
        if complete:
            if failures_only or not active or (outstanding is not None and max(at, active["good"]) >= outstanding):
                continue
            started = tasks[task]["request"]["at"]
            if started <= cutoff:
                continue
            if started <= active["seen"]:
                # A delayed first task can complete the pair only if both requests
                # were independent and strictly after the most recent failure.
                if at >= starts.get(active["good"], 0):
                    continue
                pos = bisect_right(bad_times, active["good"])
                if pos and started <= bad_times[pos-1]:
                    continue
                correction = (active["id"], at)
            report = item(MAP, lane, "ok", "创作链路复测通过", "同一任务的保存、核验和刷新回读均已通过。",
                          "继续观察下一次独立任务。", active["good"] if correction else at)
        else:
            group = failures[stage]
            group.append(at)
            floor = at - BURST
            if last and last["closed"] is not None and at > last["seen"]:
                # Do not let a single new failure borrow a resolved incident's quorum.
                floor = max(floor, last["seen"] + 1)
            while group[0] < floor:
                group.popleft()
            count = len(group)
            weak = stage in ("save", "stream")
            if (task, stage) in known:
                # Older databases recorded even the first, unpaired weak signal as
                # consumed. Reconsider it only when newly eligible and still unseen.
                if not weak or count < 2 or (last and at <= last["seen"]):
                    continue
            if last and last["good"] and starts.get(last["good"], last["good"]) <= at <= last["seen"]:
                # An intervening failure invalidates the first pass. The second can
                # survive only if its independent request started after that failure.
                keep = not failures_only and last["closed"] and starts.get(last["seen"], 0) > max(at, cutoff)
                correction = (last["id"], last["seen"] if keep else 0)
            elif (weak and count < 2 and not active) or (last and at < last["seen"]):
                continue
            title, evidence, action = _evidence(row, count)
            level = "warn" if stage == "verify" else "failed"
            if active and json.loads(active["card"])["state"] == "failed":
                level = "failed"
            prefix = ("探针 · " if origin == "probe" else "") + ("草稿" if flow == "draft" else "文学创作")
            report = item(MAP, lane, level, prefix + " · " + title, evidence, action, at)
            report["facts"] = [dict(label="信号来源", value="独立探针" if LANES[lane][0] == "probe" else "实际业务"),
                               dict(label="关联任务", value=str(count))]
        db.execute("INSERT OR IGNORE INTO literary_decisions VALUES (?,?,?,?)", (lane, task, stage, at))
        report.update(lane=origin, flow=flow)
        transition(db, report, now, literary_correction=correction)
        last = latest()
        if not complete and not active and not correction and last and last["closed"] is None:
            # Concurrent tasks can share a millisecond. Keep the actual trigger.
            db.execute("INSERT OR IGNORE INTO literary_triggers VALUES (?,?)", (last["id"], row["seq"]))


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
    if record and now - record["at"] > healing.FRESH_MS:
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
            if status == "partial" and record.get("issue") == "loss":
                # The gap invalidates every pass. A validated, explicit failure (e.g.
                # a successful save followed by different content) remains actionable.
                interrupt(db, lane, now, transition, cutoff=now, keep_failure=True)
                _observe(db, lane, tasks, now, transition, failures_only=True)
            elif status != "ok":
                cutoff = record["at"] + healing.FRESH_MS if status == "stale" else now
                # Losing the publisher heartbeat during a restart is a source
                # problem. It cannot revoke an already established failure.
                # No new decisions are made from an untrusted batch.
                interrupt(db, lane, now, transition, cutoff=cutoff, keep_failure=status == "missing")
            else:
                _observe(db, lane, tasks, now, transition)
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
    if record and ((status == "invalid" and record.get("issue") in ("access", "endpoint", "audit"))
                   or (status == "partial" and record.get("issue") == "loss")):
        result["issue"] = record["issue"]
    return result


def interrupt(db, lane, now, transition, *, cutoff, missing=False, keep_failure=False):
    """A later backfill cannot turn pre-gap tasks into new recovery evidence."""
    row = db.execute("SELECT card,good FROM cases WHERE project=? AND signal=? AND closed IS NULL",
                     (MAP, lane)).fetchone()
    if not row and not missing and not keep_failure:
        return
    changed = db.execute("""INSERT INTO literary_boundaries VALUES (?,?)
                         ON CONFLICT(lane) DO UPDATE SET cutoff=excluded.cutoff WHERE cutoff<excluded.cutoff""",
                         (lane, cutoff))
    if not row or not changed.rowcount or (missing and (not row["good"] or row["good"] > cutoff)):
        return
    previous = json.loads(row["card"])
    if keep_failure and not row["good"] and previous["state"] in ("failed", "warn"):
        return
    if previous["state"] != "gap":
        evidence = "写后核验缺失，连续恢复计数已中断。" if missing else "采集出现缺口，连续恢复计数已中断。"
        transition(db, dict(previous, state="gap", facts=[], evidence=evidence,
                            action="恢复采集后重新核验两次独立任务。"), now)
