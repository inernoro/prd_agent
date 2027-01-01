"""Score adjudicated literary incidents against the independent ledger, without external calls."""

import json
import re
from statistics import median
from .literary import LANES
from .sources import MAP


def require(value):
    if not value:
        raise ValueError("请核对独立事故清单、观察窗口、凭据摘要与事件归属。")


def score(db, truth, now):
    """Unknown customer times and unadjudicated receipts must remain visible."""
    require(type(truth) is dict and truth.keys() == {"signal", "since", "until", "sha256", "incidents", "receipts"})
    signal, start, end = truth["signal"], truth["since"], truth["until"]
    isolated = "isolated" in db.execute("SELECT scope FROM settings").fetchone()[0].split(",")
    require(type(signal) is str and signal in LANES and type(start) is int and type(end) is int
            and 0 < start < end <= now and type(truth["sha256"]) is str
            and re.fullmatch(r"[0-9a-f]{64}", truth["sha256"]))
    expected, decisions = truth["incidents"], truth["receipts"]
    require(type(expected) is list and type(decisions) is dict)
    captures = list(db.execute("""SELECT d.delivery,d.incident,d.received,d.kind FROM duty_deliveries d
            JOIN cases c ON c.id=d.incident WHERE c.project=? AND c.signal=? AND d.received BETWEEN ? AND ?""",
                               (MAP, signal, start, end)))
    require(decisions.keys() <= {r["delivery"] for r in captures}
            and all(x in ("valid", "invalid") for x in decisions.values()))
    valid = {d["delivery"] for d in captures if decisions.get(d["delivery"]) == "valid"}
    invalid = sum(x == "invalid" for x in decisions.values())
    unknown = len(captures)-len(decisions)
    leads, linked, missed, late, missing, no_take = [], set(), 0, 0, 0, 0
    milestones = []
    for item in expected:
        require(type(item) is dict and item.keys() == {"case", "eligibleAt", "deadlineAt", "customerAt"})
        cid, at, due, customer = (item[k] for k in ("case", "eligibleAt", "deadlineAt", "customerAt"))
        # A timed synthetic refresh can measure probe lead but never customer lead.
        if isolated or LANES[signal][0] == "probe":
            require(customer is None)
        require(type(at) is int and type(due) is int and start <= at < due <= end
                and (customer is None or type(customer) is int and start <= customer <= end))
        # A positive detection lead can coexist with a late receipt or handoff. Keep all
        # three tied to the same incident; an unknown customer time stays unknown.
        timing = dict(case=cid, detectionLeadMs=None, receiptLeadMs=None, takeLeadMs=None)
        milestones.append(timing)
        if cid is None:
            missed += 1
            missing += 1
            no_take += 1
            continue
        require(type(cid) is str and cid not in linked)
        linked.add(cid)
        case = db.execute("SELECT opened,closed FROM cases WHERE id=? AND project=? AND signal=?",
                          (cid,MAP,signal)).fetchone()
        require(case and start <= case["opened"] <= end and (not case["closed"] or case["closed"] >= at))
        if customer is not None:
            leads.append(customer-case["opened"])
            timing["detectionLeadMs"] = leads[-1]
        taken = db.execute("SELECT MIN(at) FROM events WHERE id=? AND kind='taken' AND at<=?",(cid,end)).fetchone()[0]
        if not taken:
            no_take += 1
        times = [d["received"] for d in captures if d["incident"] == cid and d["kind"] == "alert"
                 and d["delivery"] in valid and d["received"] >= max(at, case["opened"])]
        if customer is not None:
            if times:
                timing["receiptLeadMs"] = customer-min(times)
            if taken and taken >= case["opened"]:
                timing["takeLeadMs"] = customer-taken
        if not times or min(times) > due:
            missed += 1
            late += int(bool(times))
    return dict(signal=signal, origin=LANES[signal][0], isolated=isolated, since=start, until=end, sha256=truth["sha256"],
                expected=len(expected), undetected=missing, missed=missed, late=late, notTaken=no_take, milestones=milestones,
                missingLead=len(expected)-len(leads), leadSamples=len(leads), leadMs=leads,
                positiveLeadRate=sum(x > 0 for x in leads)/len(leads) if leads else None, medianLeadMs=median(leads) if leads else None,
                received=len(captures), invalid=invalid, unclassified=unknown,
                missRate=missed/len(expected) if expected and not unknown else None,
                invalidRate=invalid/len(captures) if captures and not unknown else None)


def evaluate(db, path, now):
    with path.open("rb") as source:
        raw = source.read(1024*1024+1)
    require(len(raw) <= 1024*1024)
    try:
        data = json.loads(raw)
    except (RecursionError,ValueError):
        raise ValueError("验收清单格式错误。") from None
    with db:
        db.execute("BEGIN")
        return score(db, data, now)
