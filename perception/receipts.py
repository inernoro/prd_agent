"""Private, inspection-specific matching of failed notifications to later receipts."""

import hmac
import json
import secrets


SCHEMA = """
CREATE TABLE IF NOT EXISTS receipt_key (id INTEGER PRIMARY KEY CHECK(id=1), value BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS inspection_routes (
  component TEXT NOT NULL, route TEXT NOT NULL, failed INTEGER NOT NULL,
  denied INTEGER NOT NULL, accepted INTEGER NOT NULL, PRIMARY KEY(component, route));
CREATE TABLE IF NOT EXISTS inspection_attempts (
  component TEXT NOT NULL, route TEXT NOT NULL, failed INTEGER NOT NULL,
  denied INTEGER NOT NULL, accepted INTEGER NOT NULL,
  PRIMARY KEY(component, route, failed, accepted));
"""

# A standalone parser can still correlate records in memory. The worker uses a
# different persistent key for each state directory, including across restarts.
_EPHEMERAL = secrets.token_bytes(32)


def key_for(db):
    with db:
        db.execute("INSERT OR IGNORE INTO receipt_key VALUES (1,?)", (secrets.token_bytes(32),))
        return db.execute("SELECT value FROM receipt_key WHERE id=1").fetchone()[0]


def route(key, component, notice):
    values = [component, notice.get("channel"), notice.get("recipient")]
    if not all(isinstance(v, str) and v.strip() for v in values):
        return ""
    encoded = json.dumps([v.strip() for v in values], separators=(",", ":")).encode()
    return hmac.digest(key or _EPHEMERAL, encoded, "sha256").hex()


def remember(db, record):
    """A run without an attempt cannot clear a failure, even after sample pruning."""
    for name, plan in record["data"].items():
        notice = plan.get("notice", {})
        failed, accepted = notice.get("failedAt", 0), notice.get("acceptedAt", 0)
        if not (0 < max(failed, accepted) <= record["at"] + 300_000):
            continue
        target = notice.get("route", "")
        if accepted and not target:
            continue
        db.execute("""INSERT INTO inspection_attempts VALUES (?,?,?,?,?)
                   ON CONFLICT(component,route,failed,accepted) DO UPDATE SET
                     denied=MAX(denied,excluded.denied)""",
                   (name, target, failed, int(notice.get("denied", False)), accepted))


def apply_due(db, now):
    """Fold only elapsed attempts into each route, in the writer's transaction.

    CDS can record attempts up to five minutes ahead. Keeping each future
    timestamp separately prevents a retry from eclipsing a current failure
    or acceptance. Quiet ticks and process restarts must also release them.
    """
    db.execute("""INSERT INTO inspection_routes
               SELECT component,route,failed,denied,accepted FROM inspection_attempts
               WHERE failed<=? AND accepted<=?
               ON CONFLICT(component,route) DO UPDATE SET
                 denied=CASE WHEN excluded.failed>failed THEN excluded.denied
                             WHEN excluded.failed=failed THEN MAX(denied,excluded.denied) ELSE denied END,
                 failed=MAX(failed,excluded.failed), accepted=MAX(accepted,excluded.accepted)""", (now, now))
    db.execute("DELETE FROM inspection_attempts WHERE failed<=? AND accepted<=?", (now, now))


def summary(db, now):
    """Return only aggregate evidence. Each failed route needs its own later acceptance."""
    pending, resolved = {}, {}
    for name, failed, denied, accepted in db.execute(
            "SELECT component, failed, denied, accepted FROM inspection_routes WHERE failed BETWEEN 1 AND ?", (now,)):
        if failed < accepted <= now:
            if accepted > resolved.get(name, {}).get("acceptedAt", 0):
                resolved[name] = dict(failedAt=failed, acceptedAt=accepted, confirmations={})
            continue
        current = pending.setdefault(name, dict(failedAt=0, denied=False, count=0))
        current["failedAt"] = max(failed, current["failedAt"])
        current["denied"] |= bool(denied)
        current["count"] += 1
    # A later routine success is not a recovery. An acknowledgment can only
    # update an incident that actually observed the failure on this component.
    if resolved:
        for signal, raw in db.execute("SELECT signal,card FROM cases WHERE closed IS NULL"):
            target = resolved.get(signal.partition("/")[2])
            if not target:
                continue
            card = json.loads(raw)
            if not (card.get("noticeFailedAt") or card.get("noticeAcceptedAt")):
                continue
            previous = card.get("noticeAcceptedAt", 0)
            target["confirmations"][signal] = previous if previous > target["failedAt"] else target["acceptedAt"]
    return {**resolved, **pending}
