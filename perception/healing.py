"""Observe MAP reader retries in the same transaction as cursor advancement.

Only the collector may retry. Neither this ledger nor CDS can write to a manuscript,
submit a model request, change credentials, acknowledge a case or send a notification.
"""
SCHEMA = """
CREATE TABLE IF NOT EXISTS reader_recovery (
 opened INTEGER PRIMARY KEY, issue TEXT NOT NULL, last INTEGER NOT NULL, retry INTEGER,
 attempts INTEGER NOT NULL DEFAULT 0, first INTEGER, closed INTEGER);
CREATE UNIQUE INDEX IF NOT EXISTS one_reader_recovery ON reader_recovery((1)) WHERE closed IS NULL;
"""
FRESH_MS = 45_000
MAX_RUNS = 48


class LocalRecheck:
    """Time between full reads of an unchanged file. A new fingerprint always takes priority."""
    def __init__(self):
        self.failures = 0

    def delay(self, outcome):
        if outcome != "ok":
            self.failures = min(4, self.failures + 1)
            return min(15, 2 ** self.failures)
        # A successful reopen needs one prompt independent recheck, then resume normal scans.
        recovering, self.failures = self.failures, 0
        return 4 if recovering else 15


def observe(db, record):
    """One outage per reader, even across worker restarts. Two distinct good reads end it."""
    at, started = record["at"], record["started"]
    active = db.execute("SELECT * FROM reader_recovery WHERE closed IS NULL").fetchone()
    if started > at or active and (started < active["last"] or at <= active["last"]):
        return
    good = record["outcome"] == "ok"
    issue = record.get("issue") or record["outcome"]
    if issue not in ("access", "loss", "missing", "timeout", "endpoint", "audit"):
        issue = "invalid"
    if not active:
        if not good:
            last = db.execute("SELECT last FROM reader_recovery ORDER BY opened DESC LIMIT 1").fetchone()
            if last and (started < last["last"] or at <= last["last"]):
                return
            db.execute("INSERT INTO reader_recovery(opened,issue,last) VALUES (?,?,?)", (at, issue, at))
            db.execute("""DELETE FROM reader_recovery WHERE opened IN
                          (SELECT opened FROM reader_recovery ORDER BY opened DESC LIMIT -1 OFFSET ?)""", (MAX_RUNS,))
        return
    # A disconnection between passes invalidates the first pass. Don't count clock ticks.
    first = active["first"] if good and at - active["last"] <= FRESH_MS else None
    closed = at if first is not None else None
    first = (first or at) if good else None
    # An access problem or a lost segment stays explicit after the reader is back.
    if active["issue"] == "loss" or good or (active["issue"] == "access" and issue != "loss"):
        issue = active["issue"]
    db.execute("""UPDATE reader_recovery SET last=?,issue=?,attempts=attempts+1,
                  retry=COALESCE(retry,?), first=?,closed=? WHERE opened=?""",
               (at, issue, started, first, closed, active["opened"]))


def recent(db, now, window):
    rows = db.execute("""SELECT opened,issue,last,retry,attempts,first,closed FROM reader_recovery
                         WHERE (closed IS NULL OR closed>=?) AND last<=? ORDER BY opened DESC LIMIT ?""",
                      (now-window, now, MAX_RUNS))
    return [dict(row) for row in rows]
