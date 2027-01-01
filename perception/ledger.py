"""One local incident per project and signal. The CDS view is a replace-only, redacted export."""

from contextlib import contextmanager, nullcontext
import fcntl
import hashlib
import json
import os
import secrets
import sqlite3
import tempfile
from pathlib import Path

from . import changes, duty, healing, literary, literary_api, receipts
from .analysis import DIRECT, HOUR, MINUTE, analyze, signal_key
from . import preview
from .sources import CDS, INSPECTION, MAP

TTL = {"overview": 3 * MINUTE, "verifier": 2 * MINUTE, "board": 61 * MINUTE, "boardReference": 61 * MINUTE}
PRIORITY = ("warn", "failed", "check", "gap", "verifying")
SCHEMA = """
CREATE TABLE IF NOT EXISTS settings (scope TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS samples (
  source TEXT NOT NULL, started INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (source,started));
CREATE TABLE IF NOT EXISTS stream_evidence (
  at INTEGER NOT NULL, kind INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (at,kind)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS cases (
  id TEXT PRIMARY KEY, project TEXT NOT NULL, signal TEXT NOT NULL, opened INTEGER NOT NULL,
  seen INTEGER NOT NULL, good INTEGER DEFAULT 0, owner TEXT, work TEXT, closed INTEGER, card TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS active ON cases(project,signal) WHERE closed IS NULL;
CREATE TABLE IF NOT EXISTS events (
  id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE, at INTEGER NOT NULL, kind TEXT NOT NULL,
  detail TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS trail ON events(id);
CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY REFERENCES cases(id) ON DELETE CASCADE, result TEXT NOT NULL, digest TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE, target TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY(id,target));
CREATE TABLE IF NOT EXISTS block_scope (
  id TEXT PRIMARY KEY REFERENCES cases(id) ON DELETE CASCADE, since INTEGER NOT NULL, preexisting INTEGER NOT NULL);
"""


def encode(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def private_directory(path):
    path = Path(path)
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.is_symlink() or not path.is_dir() or path.stat().st_mode & 0o077 or path.stat().st_uid != os.getuid():
        raise ValueError("状态目录须由本进程用户独占，权限设为 0700。")
    return path


@contextmanager
def writer(path):
    # A collector, a manual check and a hand-off can commit from different processes.
    with open(path / "publish.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def _deliveries(db, journey):
    for lane in journey.get("lanes", []):
        if lane["last"]:
            delivery = duty.status(db, lane["last"]["id"])
            lane["last"]["deliveries"] = [{k: d[k] for k in ("role", "kind", "status", "acceptedAt", "receivedAt")}
                                            for d in delivery]


def refresh_delivery(db, path):
    """Publish the receipt immediately. Never extend the lifetime of a business observation."""
    with writer(path):
        current = path / "view/perception.json"
        if current.is_file():
            view = json.loads(current.read_text(encoding="utf-8"))
            _deliveries(db, view.get("literary", {}))
            publish(path, view)


def publish(path, report):
    """Only the view directory is mounted in CDS. It needs no database or write permission."""
    view = private_directory(path / "view")
    data = {k: report[k] for k in ("generatedAt", "expiresAt", "sourceAt", "cases")}
    if report.get("isolated"):
        data["isolated"] = True
    if "literary" in report:
        data["literary"] = report["literary"]
    if "inspectionCoverage" in report:
        data["inspectionCoverage"] = report["inspectionCoverage"]
    if "admission" in report:
        data["admission"] = dict(report["admission"])
        action = preview.last_action(path, report["generatedAt"])
        if action:
            data["admission"]["action"] = action
    if report.get("buildFollowup"):
        data["buildFollowup"] = report["buildFollowup"]
    data["version"] = 1
    with tempfile.NamedTemporaryFile(dir=view, delete=False, mode="w", encoding="utf-8") as f:
        try:
            body = encode(data)
            # CDS enforces a 1 MiB read limit. Never trade incident visibility for a dense grid.
            if len(body.encode()) > 1024 * 1024 and "activity" in data.get("literary", {}):
                data["literary"] = {k: v for k, v in data["literary"].items() if k != "activity"}
                body = encode(data)
            if len(body.encode()) > 1024 * 1024 and "others" in data.get("admission", {}):
                del data["admission"]["others"]
                body = encode(data)
            f.write(body)
            f.flush()
            os.fsync(f.fileno())
            os.replace(f.name, view / "perception.json")
        finally:
            Path(f.name).unlink(missing_ok=True)


def open_db(path, projects):
    db = sqlite3.connect(private_directory(path) / "state.sqlite3", timeout=10)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys=ON")
    db.executescript(SCHEMA + receipts.SCHEMA + healing.SCHEMA + literary.SCHEMA + literary_api.SCHEMA + duty.SCHEMA + changes.SCHEMA)
    with db:
        db.execute("BEGIN IMMEDIATE")
        scope = ",".join(sorted(projects))
        db.execute("INSERT INTO settings SELECT ? WHERE NOT EXISTS (SELECT 1 FROM settings)", (scope,))
        if db.execute("SELECT scope FROM settings").fetchone()[0] != scope:
            raise ValueError("目标范围已变，请为新范围指定独立状态目录。")
        if db.execute("PRAGMA user_version").fetchone()[0] == 0:
            # Seed once from pre-upgrade redacted observations, never from a previous verdict.
            for row in db.execute("SELECT payload FROM samples WHERE source='streams' ORDER BY started"):
                remember_streams(db, json.loads(row["payload"]))
            db.execute("PRAGMA user_version=1")
        if db.execute("PRAGMA user_version").fetchone()[0] == 1:
            bind_inspections(db)
            db.execute("PRAGMA user_version=2")
    return db


def bind_inspections(db):
    """Preserve existing IDs and assignments when binding a target to a specific check."""
    active = {r["signal"]: r for r in db.execute(
        "SELECT id,signal,card FROM cases WHERE closed IS NULL AND project=?", (MAP,))}
    if not active:
        return
    for record in db.execute("SELECT payload FROM samples WHERE source='overview' ORDER BY started DESC"):
        for row in (json.loads(record["payload"]).get("data") or {}).get("rows", []):
            if row["project"] != MAP:
                continue
            case = active.pop(row["target"], None)
            if case and row["component"].startswith(INSPECTION):
                key = signal_key(row)
                card = dict(json.loads(case["card"]), key=key)
                db.execute("UPDATE cases SET signal=?,card=? WHERE id=?", (key, encode(card), case["id"]))
        if not active:
            break


def remember_streams(db, record):
    """Repeated queries overlap. Preserve the largest observed multiplicity per ms and class."""
    if record["outcome"] != "ok":
        return
    data, end = record["data"], record["at"]
    rows = [(at, int(reset), n) for at, reset, n in data.get("samples", [])]
    # Established aborts are a subset, never additional failures.
    rows.extend((at, 2, n) for at, n in data.get("openAborts", []))
    db.executemany("""INSERT INTO stream_evidence VALUES (?,?,?)
                   ON CONFLICT(at,kind) DO UPDATE SET n=excluded.n WHERE excluded.n>stream_evidence.n""",
                   (r for r in rows if r[0] > 0 and -5000 <= end - r[0] <= 6 * HOUR))
    # Bound state even during a storm. Any totals reported from this history are lower bounds.
    db.execute("""DELETE FROM stream_evidence WHERE at < (SELECT DISTINCT at FROM stream_evidence
               ORDER BY at DESC LIMIT 1 OFFSET 4999)""")


def stream_window(db, now):
    """Evidence for correlation only. Never refresh a source timestamp or open an incident here."""
    samples, aborts = [], []
    for at, kind, n in db.execute("SELECT at,kind,n FROM stream_evidence WHERE at BETWEEN ? AND ? ORDER BY at,kind",
                                  (now - 6 * HOUR, now)):
        if kind == 2:
            aborts.append([at, n])
        else:
            samples.append([at, bool(kind), n])
    return dict(samples=samples, openAborts=aborts, count=sum(n for _, _, n in samples),
                reset=sum(n for _, reset, n in samples if reset), last=samples[-1][0] if samples else 0)


def save(db, record):
    """Ignore a slower response superseded by a more recently started request."""
    source, begin = record["source"], record["started"]
    last = db.execute("SELECT MAX(started) FROM samples WHERE source=?", (source,)).fetchone()[0]
    if last is not None and begin <= last:
        return
    if source == "admission":
        row = db.execute("SELECT payload FROM samples WHERE source=? AND started=?", (source, last)).fetchone()
        record = preview.continue_observation(db, record, json.loads(row[0]) if row else None)
    if source == "streams":
        remember_streams(db, record)
    if source == "inspections" and record["outcome"] == "ok":
        receipts.remember(db, record)
    if source == "literary":
        if not literary_api.advance(db, record):
            return
        literary.ingest(db, record)
        healing.observe(db, record)
        record = {k: v for k, v in record.items() if k not in ("events", "cursor", "before")}
    db.execute("INSERT INTO samples VALUES (?,?,?)", (source, begin, encode(record)))
    db.execute("""DELETE FROM samples WHERE source=? AND started IN
               (SELECT started FROM samples WHERE source=? ORDER BY started DESC LIMIT -1 OFFSET 48)""",
               (source, source))


def latest(db):
    rows = db.execute("""SELECT s.source,s.payload FROM samples s JOIN
                      (SELECT source, MAX(started) AS started FROM samples GROUP BY source) USING(source,started)""")
    return {row["source"]: json.loads(row["payload"]) for row in rows}


def build_followup(db, now):
    """Follow only observed MAP stalls. A disappearing row is never proof of success."""
    seen, outcomes = {}, {}
    records = db.execute("""SELECT source,payload FROM samples WHERE source IN ('builds','buildOutcomes')
                             AND started BETWEEN ? AND ? ORDER BY started""", (now-HOUR, now))
    for source, payload in records:
        record = json.loads(payload)
        if record["outcome"] != "ok":
            continue
        if source == "builds":
            for ref in record["data"].get("stalledRefs", ()):
                seen.setdefault(ref, record["started"])
        else:
            for ref, result in record["data"].items():
                if ref in seen and seen[ref] <= result["end"] <= now:
                    outcomes[ref] = result
    if not seen:
        return None
    return dict(observed=len(seen), pending=len(seen)-len(outcomes),
                running=sum(x["state"] == "running" for x in outcomes.values()),
                cancelled=sum(x["state"] == "cancelled" for x in outcomes.values()),
                failed=sum(x["state"] == "failed" for x in outcomes.values()),
                wait=sum(x["cause"] == "wait" for x in outcomes.values()),
                artifact=sum(x["cause"] == "artifact" for x in outcomes.values()))


def event(db, case, at, kind, detail):
    db.execute("INSERT INTO events VALUES (?,?,?,?)", (case, at, kind, encode(detail)))
    db.execute("""DELETE FROM events WHERE id=? AND kind NOT IN ('opened','taken','blocked') AND rowid IN
               (SELECT rowid FROM events WHERE id=? ORDER BY rowid DESC LIMIT -1 OFFSET 64)
               AND rowid != COALESCE((SELECT MAX(rowid) FROM events WHERE id=? AND kind='block-revised'), -1)
               AND rowid != COALESCE((SELECT MIN(rowid) FROM events WHERE id=? AND kind='changed'
                  AND json_extract(detail,'$.state')='failed'), -1)""", (case, case, case, case))


def take(db, case, owner, work, now):
    _receipt(db, case, owner, now, work=work)


def review(db, case, owner, result, digest, now):
    """A test result is not proof of recovery. Only observations may close a case."""
    _receipt(db, case, owner, now, result=result, digest=digest)


def _receipt(db, case, owner, now, work=None, result=None, digest=None, expected=None):
    path = Path(db.execute("PRAGMA database_list").fetchone()[2]).parent
    with writer(path):
        current = path / "view/perception.json"
        if expected is not None:
            view = json.loads(current.read_text(encoding="utf-8"))
            row = db.execute("SELECT card FROM cases WHERE id=? AND closed IS NULL", (case,)).fetchone()
            if not row or view["expiresAt"] <= now or json.loads(row["card"])["observedAt"] != expected:
                raise ValueError("证据已更新，重新查看后再操作。")
            # The operator records exactly the inspected facts. This is not a successful retest.
            digest = hashlib.sha256(row["card"].encode()).hexdigest()
        if work:
            _take(db, case, owner, work, now)
        else:
            with db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute("SELECT owner FROM cases WHERE id=? AND closed IS NULL", (case,)).fetchone()
                if not row or row["owner"] != owner:
                    raise ValueError("请由本事件的接手人登记复核结果。")
                changed = db.execute("""INSERT INTO reviews VALUES (?,?,?) ON CONFLICT(id)
                                     DO UPDATE SET result=excluded.result,digest=excluded.digest
                                     WHERE result!=excluded.result OR digest!=excluded.digest""", (case, result, digest))
                if changed.rowcount:
                    event(db, case, now, "reviewed", dict(owner=owner, result=result, digest=digest))
        # A receipt must be visible at once, without extending any sample's lifetime.
        if current.is_file():
            view = json.loads(current.read_text(encoding="utf-8"))
            for card in view["cases"]:
                if card["id"] == case:
                    if work:
                        card.update(taken=True, work=work)
                    else:
                        card.update(review=result)
                    card["trail"] = milestones(db, case)
                    for lane in view.get("literary", {}).get("lanes", []):
                        if (lane.get("last") or {}).get("id") == case:
                            lane["last"]["taken"] = True
                            lane["last"]["takenAt"] = card["trail"].get("takenAt")
                    publish(path, view)
                    break


def _take(db, case, owner, work, now):
    with db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT * FROM cases WHERE id=? AND closed IS NULL", (case,)).fetchone()
        if not row:
            raise ValueError("未找到进行中的预告。")
        if row["owner"]:
            if row["owner"] != owner or row["work"] != work:
                raise ValueError("已有接手人，请先核对处理记录。")
            return
        db.execute("UPDATE cases SET owner=?,work=? WHERE id=?", (owner, work, case))
        event(db, case, now, "taken", dict(owner=owner, work=work))


def history(db, case=None):
    sql = "SELECT id,at,kind,detail FROM events"
    if case:
        sql += " WHERE id=?"
    items = db.execute(sql + " ORDER BY rowid DESC LIMIT 100", (case,) if case else ())
    return [dict(row, detail=json.loads(row["detail"])) for row in items]


def milestones(db, case):
    """Export the original decision and receipt times. Never publish identities or test artifacts."""
    trail = {}
    opened = None
    first_failure = None
    first_verifier_red = None
    for entry in db.execute("""SELECT at,kind,detail FROM events WHERE id=?
                            AND kind IN ('opened','taken','reviewed','changed','blocked','block-revised') ORDER BY rowid""", (case,)):
        if entry["kind"] == "opened":
            first = json.loads(entry["detail"])
            trail.update(firstState=first["state"], firstEvidence=first["evidence"])
            opened = entry["at"]
        elif entry["kind"] == "changed":
            if first_failure is None and trail.get("firstState") == "warn":
                changed = json.loads(entry["detail"])
                if changed["state"] == "failed" and not changed.get("blockedOnly"):
                    if first.get("verifierSince"):
                        # The global counter can turn red for a different deployment. A later
                        # queue response may corroborate this sample, never replace it.
                        if first_verifier_red is None:
                            first_verifier_red = changed.get("sampledAt", changed["observedAt"])
                        if (changed.get("thresholdAt") != first_verifier_red
                                or changed.get("verifierRef") != first["verifierRef"]
                                or changed.get("verifierSince") != first["verifierSince"]):
                            continue
                    first_failure = changed.get("thresholdAt", changed["observedAt"])
                    # Never compare the warning to ingestion time or treat this as a customer timestamp.
                    if first_failure > opened:
                        trail["firstFailureAt"] = first_failure
        elif entry["kind"] in ("blocked", "block-revised"):
            detail = json.loads(entry["detail"])
            if trail.get("firstState") == "warn" and detail.get("eligible", True):
                trail["firstBlockedAt"] = detail["first"]
            else:
                trail.pop("firstBlockedAt", None)
        elif entry["kind"] == "taken":
            trail["takenAt"] = entry["at"]
        else:
            trail["reviewedAt"] = entry["at"]
    return trail


def remember(db, case, samples):
    db.executemany("""INSERT INTO confirmations VALUES (?,?,?)
        ON CONFLICT(id,target) DO UPDATE SET at=MAX(at,excluded.at)""",
        ((case, target, at) for target, at in samples.items()))


def block_scope(db, case, opened, blocks):
    """An older unanswered 507 cannot be cleared by sliding the start of a query past it."""
    unclear = blocks.get("unclearAt")
    preexisting = 0 < blocks["first"] <= opened
    if preexisting or unclear is not None and unclear < opened:
        db.execute("""INSERT INTO block_scope VALUES (?,?,?) ON CONFLICT(id)
                      DO UPDATE SET since=min(since,excluded.since), preexisting=max(preexisting,excluded.preexisting)""",
                   (case, min(opened, unclear or blocks["since"]), preexisting))
    scope = db.execute("SELECT since,preexisting FROM block_scope WHERE id=?", (case,)).fetchone()
    return scope or (opened, False)


def reconcile_blocks(db, row, blocks, state, now):
    """Append corrections, retaining the original receipt when the six-hour window rolls forward."""
    if not blocks:
        return False
    since, preexisting = block_scope(db, row["id"], row["opened"], blocks)
    previous = db.execute("""SELECT detail FROM events WHERE id=? AND kind IN ('blocked','block-revised')
                             ORDER BY rowid DESC LIMIT 1""", (row["id"],)).fetchone()
    prior = json.loads(previous[0]) if previous else None
    if not prior and (state != "failed" or not blocks["count"]):
        return False
    first = min(t for t in (blocks["first"], prior and prior["first"]) if t)
    if first > now:
        return False
    unclear = blocks.get("unclearAt")
    earlier_unknown = unclear is not None and unclear < first
    if prior and not earlier_unknown and (not blocks["count"] or blocks["first"] > first):
        return False  # A missing older log is not contrary evidence.
    complete = not blocks["truncated"] and blocks["since"] <= since
    if prior and not earlier_unknown and not complete and first == prior["first"]:
        return False
    eligible = complete and not preexisting and row["opened"] < first and not earlier_unknown and not blocks.get("uncertainFirst")
    if prior and (first, eligible) == (prior["first"], prior.get("eligible", True)):
        return False
    event(db, row["id"], now, "block-revised" if prior else "blocked",
          dict(blocks, first=first, eligible=eligible))
    return True


def separate_dispatch(card, previous=None):
    """An unavailable target or an unconfirmed recovery is not a fresh branch count."""
    if card["state"] not in ("gap", "verifying"):
        return card
    source = card if "activeDispatch" in card or "previousDispatch" in card else previous or {}
    baseline = source.get("previousDispatch", source)
    if "activeDispatch" in baseline:
        card["previousDispatch"] = dict(checkedAt=baseline.get("checkedAt", baseline.get("recheckedAt", 0)),
                                        activeDispatch=baseline["activeDispatch"],
                                        activeBlocked=baseline.get("activeBlocked", 0),
                                        lastFailureAt=baseline.get("lastFailureAt", 0))
        for field in ("activeDispatch", "activeBlocked", "lastFailureAt", "sampledAt", "recheckedAt"):
            card.pop(field, None)
        card["title"] = "代码推送派发"
    return card


def interrupted_recovery(db, row, card, failure, now):
    """A late disconnect between two passes invalidates the earlier pass, even just after closure."""
    at = card["observedAt"]
    if not failure or failure >= at or card["state"] != "ok":
        return False
    if not row:
        row = db.execute("""SELECT * FROM cases WHERE project=? AND signal=? AND closed IS NOT NULL
                         AND seen=? ORDER BY closed DESC LIMIT 1""",
                         (card["projectId"], card["key"], at)).fetchone()
    if not row or not 0 < row["good"] < failure:
        return False
    case = row["id"]
    old = json.loads(row["card"])
    updated = dict(card, title=old["title"], state="verifying", lastFailureAt=failure,
                   evidence="两次通过之间仍有断连，断连后仅通过一次。",
                   action="等待同一目标再次独立通过。")
    remember(db, case, {t: at for t in card["targetIds"]})
    db.execute("UPDATE cases SET closed=NULL,seen=?,good=?,card=? WHERE id=?", (at, at, encode(updated), case))
    db.execute("DELETE FROM reviews WHERE id=?", (case,))
    event(db, case, now, "interrupted", updated)
    return True


def already_resolved(db, project, key, observed, samples):
    if project == MAP and key.startswith("map.") and samples:
        # A newer timestamp from the other observer must not suppress a late fault.
        clocks = dict(db.execute("""SELECT target, MAX(at) FROM confirmations JOIN cases USING(id)
                       WHERE project=? AND signal=? AND closed IS NOT NULL GROUP BY target""", (project, key)))
        return all(clocks.get(target, -1) >= at for target, at in samples.items())
    return db.execute("SELECT 1 FROM cases WHERE project=? AND signal=? "
                      "AND closed IS NOT NULL AND seen>=? LIMIT 1", (project, key, observed)).fetchone()


def transition(db, card, now, *, literary_correction=None):
    project, key = card["projectId"], card["key"]
    if key in literary.LANES and "isolated" in db.execute("SELECT scope FROM settings").fetchone()[0].split(","):
        card = dict(card, environment="isolated")
    if literary_correction:
        case, good = literary_correction
        if card["state"] == "ok":
            # The first pass arrived second. Keep seen as the later business time
            # and close now, never retroactively at the earlier observation.
            db.execute("UPDATE cases SET closed=?,good=? WHERE id=?", (now, good, case))
            event(db, case, now, "closed", card)
            return
        # Keep the original incident, ownership and delivery proofs. Only the
        # review and the pass(es) contradicted by the new evidence are obsolete.
        updated = card
        if good:
            updated = dict(card, state="verifying", observedAt=good,
                           evidence=card["evidence"] + "补到异常记录，异常后仅通过一次。",
                           action="等待同一链路再次独立通过。")
        db.execute("UPDATE cases SET closed=NULL,good=?,card=? WHERE id=?", (good, encode(updated), case))
        db.execute("DELETE FROM reviews WHERE id=?", (case,))
        event(db, case, now, "interrupted", updated)
        return
    row = db.execute("SELECT * FROM cases WHERE project=? AND signal=? AND closed IS NULL",
                     (project, key)).fetchone()
    state, observed = card["state"], card["observedAt"]
    blocks = card.pop("_rejections", None)
    stream_last = card.pop("_streamLast", None)
    verifier = card.pop("_verifier", None)
    samples = card.pop("_samples", {target: observed for target in card["targetIds"]})
    if stream_last and interrupted_recovery(db, row, card, stream_last, now):
        return
    if not row:
        if state not in ("failed", "warn", "check", "gap", "verifying"):
            return
        if state != "gap" and already_resolved(db, project, key, observed, samples):
            return
        case = secrets.token_hex(6)
        db.execute("INSERT INTO cases (id,project,signal,opened,seen,card) VALUES (?,?,?,?,?,?)",
                   (case, project, key, now, observed if state != "gap" else 0, encode(card)))
        remember(db, case, samples if state != "gap" else dict.fromkeys(samples, 0))
        event(db, case, now, "opened", card)
        if blocks and state == "warn":
            block_scope(db, case, now, blocks)
        return
    case, old = row["id"], json.loads(row["card"])
    if old.get("verifierRef"):
        # A new role verified, a return to upstream waiting, or leaving the queue
        # ends this stall. A truncated list that missed this deployment proves nothing.
        ref = old["verifierRef"]
        card.setdefault("verifierRef", ref)
        card.setdefault("verifierSince", old["verifierSince"])
        progress = [s for key, s in (verifier or {}).get("progress", []) if key == ref]
        clear = (all(s == 0 or s > old["verifierSince"] for s in progress) if progress
                 else verifier and not verifier["partial"])
        if state == "ok" and (not clear or verifier["checked"] < old.get("recheckedAt", 0)):
            state = "gap"
            card.update(state=state, facts=[], evidence="监控读数已通过，尚未确认原部署的镜像核验恢复进展。",
                        action="复核 MAP 在途部署和核验回执，再确认恢复。")
    if stream_last is not None and state == "check" and old.get("lastFailureAt"):
        # The newest query can be empty or unavailable. Keep the original comparison
        # point without presenting the previous response as a successful recheck.
        if old["lastFailureAt"] > card.get("lastFailureAt", 0):
            card["lastFailureAt"] = old["lastFailureAt"]
            if "lastFailureCount" in old:
                card["lastFailureCount"] = old["lastFailureCount"]
        card["observedAt"] = observed = max(observed, card["lastFailureAt"])
    if reconcile_blocks(db, row, blocks, state, now):
        db.execute("DELETE FROM reviews WHERE id=?", (case,))
    required = dict(db.execute("SELECT target,at FROM confirmations WHERE id=?", (case,)).fetchall())
    if not required and (old["targetIds"] or project == MAP and key.startswith("map.")):
        # Direct-only incidents used to have no confirmation row or public target ID.
        required = dict.fromkeys(old["targetIds"] or [DIRECT], row["seen"])
        remember(db, case, required)
    if state == "ok" and not required.keys() <= samples.keys():
        missing = DIRECT in required and DIRECT not in samples
        card = dict(old, facts=[], state="gap",
                    evidence="已有通过读数，但 MAP 直接观测仍缺失。" if missing else "已有通过读数，但原监控项仍缺失。",
                    action="核对原目标的订阅或采集状态，再复核恢复。")
        state = "gap"
    if state == "quiet":
        # No traffic says nothing about a previously failing service.
        card = dict(old, facts=[], state="gap", evidence="本窗口没有样本，原问题保留。", action="等待实际结果后复核。")
        state = "gap"
    if state == "ok":
        passing = samples
        if required:
            # Accept a new round only after every involved target has advanced. Never count
            # a sibling that never failed or reuse one timestamp in both rounds.
            if any(samples[t] <= last for t, last in required.items()):
                return
            samples = {t: samples[t] for t in required}
            observed = max(samples.values())
            links = sorted(required.keys() - {DIRECT}) or card["targetIds"]
            card = dict(card, targetIds=links, observedAt=observed)
        elif not observed or observed <= row["seen"]:
            return
        # Only the affected clocks gate closure. Keep the others at closure as
        # evidence against replaying a known older fault on that same input.
        remember(db, case, passing if row["good"] else samples)
        if row["good"]:
            db.execute("UPDATE cases SET closed=?,seen=? WHERE id=?", (now, observed, case))
            event(db, case, now, "closed", card)
            return
        if card.get("noticeAcceptedAt"):
            card.update(state="verifying", evidence=card["evidence"] + "已通过一次，等待第二次。",
                        action="核对设备实收情况，等待同一目标的下一次独立采样。")
        else:
            card = dict(old, facts=[], state="verifying", observedAt=observed, targetIds=card["targetIds"],
                        evidence="新样本已通过一次，等待第二次。",
                        action="等待同一目标的下一次独立采样。")
        good = observed
    else:
        if state != "gap" and observed < row["seen"] and not any(
                at > required.get(t, -1) for t, at in samples.items()):
            return
        if state != "gap":
            remember(db, case, samples)
        good = 0
    if not card["targetIds"] and old["targetIds"]:
        card = dict(card, targetIds=old["targetIds"])
    if "inspectionStage" in old:
        card.setdefault("inspectionStage", old["inspectionStage"])
    separate_dispatch(card, old)
    seen = row["seen"] if state == "gap" else max(observed, row["seen"])
    db.execute("UPDATE cases SET card=?,seen=?,good=? WHERE id=?", (encode(card), seen, good, case))
    baseline = old.get("previousDispatch", old)
    pressure = "remainingPoints" in card and card["remainingPoints"] < old.get("remainingPoints", card["remainingPoints"])
    escalated = (pressure or state == "failed" and old["state"] != "failed"
                 or card.get("noticeFailedAt", 0) > old.get("noticeFailedAt", 0)
                 or card.get("noticeDenied") and not old.get("noticeDenied")
                 or card.get("noticeCount", 0) > old.get("noticeCount", 1)
                 or card.get("inspectionStage") == "overdue" and old.get("inspectionStage") in ("soon", "current")
                 or card.get("verifierRef") and (card["verifierRef"] != old.get("verifierRef")
                                                or card["verifierSince"] > old.get("verifierSince", 0))
                 or card.get("lastFailureAt") == old.get("lastFailureAt") and "lastFailureCount" in old
                 and card.get("lastFailureCount", 0) > old["lastFailureCount"]
                 or card.get("activeDispatch", 0) > baseline.get("activeDispatch", 0)
                 or card.get("activeBlocked", 0) > baseline.get("activeBlocked", 0)
                 or card.get("unmatched", 0) > old.get("unmatched", 0) and "unmatched" in old
                 or card.get("lastFailureAt", 0) > baseline.get("lastFailureAt", old["observedAt"])
                 # Seeing the same fault through MAP as well adds a recovery requirement.
                 # Only a newly failing subscribed target expands the affected scope.
                 or bool(samples.keys() - required.keys() - {DIRECT}) and state in ("failed", "check", "warn"))
    if escalated:
        # Keep the historical receipt and owner. Previous tests did not cover this escalation.
        db.execute("DELETE FROM reviews WHERE id=?", (case,))
    if (old["state"] != card["state"] or old["title"] != card["title"]
            or old.get("noticeAcceptedAt") != card.get("noticeAcceptedAt")
            or old.get("inspectionStage") != card.get("inspectionStage")
            or old.get("blockedOnly") and card.get("thresholdAt")
            or old.get("verifierSince") and not old.get("thresholdAt") and card.get("thresholdAt")):
        event(db, case, now, "changed", card)
    elif escalated:
        event(db, case, now, "escalated", card)
    elif card.get("bursts") and (old.get("bursts"), old.get("unmatched")) != (card["bursts"], card["unmatched"]):
        event(db, case, now, "correlated", card)


def evaluate_sources(db, snapshots, projects, now):
    data = analyze(snapshots, projects, now, TTL, receipts.summary(db, now))
    if "admission" in snapshots and CDS in projects and MAP in projects:
        data["admission"], admission = preview.evaluate(db, snapshots["admission"], now, snapshots.get("buildOutcomes"))
        data["cards"].append(admission)
        if result := preview.recent_result(db, snapshots.get("buildOutcomes"), now):
            data["admission"]["recent"] = result
    return data


def expire_confirmations(db, projects, now):
    """After downtime, validate the previous sample before a fresh one can overwrite it."""
    pending = db.execute("SELECT id,project,signal,card FROM cases WHERE closed IS NULL AND good>0").fetchall()
    if not pending:
        return
    previous = evaluate_sources(db, latest(db), projects, now)
    valid = {(c["projectId"], c["key"]): c.get("_samples", dict.fromkeys(c["targetIds"], c["observedAt"]))
             for c in previous["cards"] if c["state"] == "ok"}
    for row in pending:
        samples = valid.get((row["project"], row["signal"]))
        needed = db.execute("SELECT target,at FROM confirmations WHERE id=?", (row["id"],))
        if row["signal"] in literary.LANES:
            continue  # Literary verification uses complete task identities, not monitor samples.
        if samples is None or any(samples.get(t, -1) < at for t, at in needed):
            missing = dict(json.loads(row["card"]), state="gap", facts=[],
                           evidence="前一次恢复读数已失效，无法确认连续恢复。",
                           action="等待同一目标重新取得两次独立通过。")
            transition(db, missing, now)


def report(db, projects, now, *, records=(), path=None, required=()):
    """Re-evaluate even on a quiet tick. Offline reads never advance recovery or renew the view."""
    with writer(path) if path else nullcontext():
        data = _report(db, projects, now, records, path, required)
        if path:
            publish(path, data)
        return data


def _report(db, projects, now, records, path, required):
    with db:
        db.execute("BEGIN IMMEDIATE" if path else "BEGIN")
        if path:
            if records:
                expire_confirmations(db, projects, now)
            for record in records:
                if record["source"] == "literary":
                    previous = latest(db).get("literary")
                    if previous and now - previous["at"] > healing.FRESH_MS:
                        for lane in literary.LANES:
                            literary.interrupt(db, lane, now, transition, cutoff=previous["at"] + healing.FRESH_MS)
                save(db, record)
            receipts.apply_due(db, now)
            db.execute("DELETE FROM stream_evidence WHERE at < ?", (now - 6 * HOUR,))
        snapshots = latest(db)
        stream = snapshots.get("streams")
        if stream and stream["outcome"] == "ok" and "samples" in stream["data"]:
            stream["data"]["retained"] = stream_window(db, now)
        for name in required:
            snapshots.setdefault(name, dict(outcome="missing", at=0, data=None))
        data = evaluate_sources(db, snapshots, projects, now)
        if "isolated" in projects:
            data["isolated"] = True
        if "builds" in snapshots:
            data["buildFollowup"] = build_followup(db, now)
        if MAP in projects:
            journey = literary.project(db, now, snapshots.get("literary"), transition if path else None)
            _deliveries(db, journey)
            data["literary"] = journey
        cards = data.pop("cards")
        current = {(c["projectId"], c["key"]): c for c in cards}
        for row in db.execute("SELECT * FROM cases WHERE closed IS NULL"):
            key = (row["project"], row["signal"])
            if row["signal"] not in literary.LANES and key not in current:
                card = dict(json.loads(row["card"]), facts=[], state="gap",
                            evidence="本轮没有取得该目标的有效证据，原问题保留。",
                            action="核对订阅和数据源，等待有效样本。")
                cards.append(separate_dispatch(card))
                current[key] = card
        if path:
            for card in cards:
                transition(db, card, now)
            db.execute("DELETE FROM cases WHERE id IN (SELECT id FROM cases WHERE closed IS NOT NULL "
                       f"AND ({duty.PRUNE_GUARD}) ORDER BY closed DESC LIMIT -1 OFFSET 512)")
        for card in cards:
            card.pop("_samples", None)
            card.pop("_rejections", None)
            card.pop("_streamLast", None)
            card.pop("_verifier", None)
        cases = []
        for row in db.execute("""SELECT cases.*,reviews.result FROM cases
                            LEFT JOIN reviews USING(id) WHERE closed IS NULL"""):
            card = json.loads(row["card"])
            fact = current.get((row["project"], row["signal"]))
            if fact and fact["state"] == "gap":
                card = separate_dispatch(dict(fact, targetIds=fact["targetIds"] or card["targetIds"]), card)
            card.pop("verifierRef", None)
            cases.append(dict(separate_dispatch(card), id=row["id"], openedAt=row["opened"], taken=bool(row["owner"]),
                              work=row["work"], review=row["result"], trail=milestones(db, row["id"])))
        data["cases"] = sorted(cases, key=lambda c: (PRIORITY.index(c["state"]), c["projectId"], c["key"]))
        if data.get("admission", {}).get("state") == "clear":
            data["admission"]["rechecking"] = any(c["key"] == preview.SIGNAL for c in cases)
        data["quiet"] = [c for c in cards if c["state"] == "quiet"]
        data["sources"] = {name: dict(at=r["at"], outcome=r["outcome"]) for name, r in snapshots.items()}
        verifier = snapshots.get("verifier")
        if verifier and verifier["outcome"] == "ok" and verifier["data"]["partial"]:
            data["sources"]["verifier"]["outcome"] = "partial"
        # A new positive reading from one source can coexist with a missing original target.
        # Surface that gap consistently in the CLI, process exit code, and mounted view.
        gaps = {(c["projectId"], c["key"]): c for c in cards if c["state"] == "gap" or c.get("inputGap")}
        gaps.update({(c["projectId"], c["key"]): c for c in cases if c["state"] == "gap"})
        data["gaps"] = list(gaps.values())
        data["expiresAt"] = now + TTL["overview"]
    return data
