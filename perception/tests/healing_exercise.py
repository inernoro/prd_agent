"""Build the offline, explicitly labelled MAP exercise. No network, credentials or worker state.

Run python3 -m perception.tests.healing_exercise from the checkout to regenerate the recording.
Each row contains stage offsets (four for drafts or seven for creation) and optionally
[incident kind, detected, action, first independent check, second check] or "unseen" when
no matching version was reported. Times are virtual ms.
"""
from itertools import accumulate
import json
from pathlib import Path
from random import Random
import sqlite3

from perception import healing, literary

OUTPUT = Path("cds/web/src/pages/status/healing/exercise.json")
ORIGIN = 900_000
FAULTS = {
    "route": "route", "latency": "firstToken", "empty": "firstToken", "interrupt": "stream",
    "receipt": "save", "verify": "verify", "index": "readback", "marker": "verify",
    "stale": "readback", "cache": "readback", "conflict": "save", "diverged": "verify",
}
MANUAL = {"conflict", "diverged"}


def recovery(db, kind, ordinal, detected, rng):
    # Each probe runs against an isolated working copy. No write to the source is permitted.
    source = ("draft", ordinal, "text", "marker")
    cache = {
        "route": None, "latency": None, "empty": (), "interrupt": source[:2],
        "receipt": None, "verify": None, "index": (), "marker": source[:-1],
        "stale": ("draft", ordinal-1, "text", "marker"), "cache": None,
        "conflict": ("draft", ordinal+1, "another revision"), "diverged": ("draft", ordinal, "other text"),
    }[kind]
    assert source != cache
    db.execute("DELETE FROM reader_recovery")
    healing.observe(db, dict(started=detected-1, at=detected, outcome="timeout"))
    if kind not in MANUAL:
        retry = detected + rng.randrange(4700, 8700)
        if kind == "interrupt":
            cache += source[len(cache):]
        elif kind in ("index", "receipt"):
            index = {ordinal: source}
            cache = index[ordinal]
        elif kind in ("route", "empty", "latency"):
            alternate = iter(source)
            cache = tuple(alternate)
        else:
            # A local verified copy stands in for a cache refresh. Never write back to source.
            cache = tuple(json.loads(json.dumps(source)))
        for _ in range(2):
            at = retry + rng.randrange(2850, 4900)
            readback = json.loads(json.dumps(cache))
            healing.observe(db, dict(started=retry, at=at, outcome="ok" if tuple(readback) == source else "invalid"))
            retry = at + 100
    record, = healing.recent(db, detected+30000, literary.WINDOW)
    assert (record["closed"] is None) == (kind in MANUAL)
    return [kind, record["opened"], record["retry"], record["first"], record["closed"]]


def recording(seed=74150):
    rng = Random(seed)
    rows = []
    kinds = list(FAULTS)[:-2]
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.executescript(healing.SCHEMA)
    # One gradually increasing, bounded batch. The UI never synthesizes extra measurements.
    at = ORIGIN - 106000
    next_fault = at + 4000
    count = 0
    try:
        while len(rows) < 1000:
            t = (at - ORIGIN) / 1000
            rate = (4 + (106 + t) * .055 if t < -26 else
                    8.4 + (26 + t) * .145 if t < 0 else min(18, 13.8 + t * .39))
            at += round(rng.uniform(520, 1480) / rate)
            kind = None
            if at >= next_fault:
                count += 1
                kind = (("conflict" if count % 2 else "diverged") if count % 19 == 0
                        else kinds[(count * 7 + count // len(kinds)) % len(kinds)])
                next_fault = at + (rng.randrange(2500, 6700) if t < -48 else rng.randrange(320, 560))
            draft = kind == "conflict" or ((not kind or FAULTS[kind] in ("save", "verify", "readback")) and rng.random() < .31)
            stages = ("request", "save", "verify", "readback") if draft else literary.STAGES
            delays = [at]
            if not draft:
                delays.extend([rng.randrange(50, 230), rng.randrange(90, 800), rng.randrange(320, 2900)])
            delays.extend([rng.randrange(18, 290), rng.randrange(30, 145), rng.randrange(70, 1610)])
            visibility = rng.random()
            if not kind and .042 <= visibility < .132:
                # A reader can refresh much later than the save, or never request this version.
                delays[-1] += rng.randrange(18000, 114000)
            stamps = list(accumulate(delays))
            row = [stamps]
            if kind:
                detected = stamps[stages.index(FAULTS[kind])]
                if kind == "verify":
                    detected = stamps[-3] + literary.VERIFY_MS
                row.append(recovery(db, kind, len(rows)+1, detected, rng))
            elif visibility < .042:
                row.append("unseen")
            rows.append(row)
    finally:
        db.close()
    return rows


def encode(rows):
    return "[\n" + ",\n".join(json.dumps(r, separators=(",", ":")) for r in rows) + "\n]\n"


if __name__ == "__main__":
    OUTPUT.write_text(encode(recording()), encoding="utf8")
