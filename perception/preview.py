"""Read the live CDS admission queue. Group siblings, never aggregate their memory deficits."""
import json
import math

from .admission import amount, failed_reservations, reservation_owners
from .analysis import item
from .sources import CDS, MAP, identifier, operation_ref, timestamp

TTL = 45_000
SIGNAL = "preview.map.start-memory"
ROLES = ("api", "admin", "llmgw", "llmgw-serve", "design-opendesign", "llmgw-web")
PROFILES = {name + "-prd-agent": name for name in ROLES}


def cooling_report(scheduler, at, now):
    """The host's most recent scheduling decision, never a list of branches or a command."""
    report = scheduler.get("lastCooling")
    if (scheduler.get("enabled") is not True or not isinstance(report, dict)
            or report.get("trigger") not in ("memory", "startup")
            or report.get("scope") not in ("host", "docker")
            or report["scope"] != (scheduler.get("memoryCapacity") or {}).get("scope")):
        return None
    observed, idle = report.get("observedAt"), report.get("idleSeconds")
    outcome, counts = report.get("outcome"), report.get("candidates")
    if (type(observed) is not int or not 0 < observed <= at or max(now, at)-observed > 90_000
            or type(idle) is not int or not 0 <= idle <= 315_360_000 or not isinstance(counts, dict)
            or outcome not in ("no-candidate", "cooled", "failed")):
        return None
    values = {k: counts.get(k) for k in ("eligible", "busy", "protected", "recent", "unknown", "unobserved")}
    if (not all(type(n) is int and 0 <= n <= 100_000 for n in values.values())
            or (outcome == "no-candidate") != (values["eligible"] == 0)):
        return None
    return dict(at=observed, idleSeconds=idle, outcome=outcome, **values)


def normalize(doc, now):
    at = timestamp(doc["generatedAt"])
    start = doc["deploymentPhases"]["start"]
    rows, slots = start["queued"], start["limit"]
    if (not at or not -1000 <= now-at <= 10_000 or not isinstance(rows, list) or len(rows) > 64
            or type(slots) is not int or not 1 <= slots <= 256):
        raise ValueError("invalid start queue")
    capacity = (doc.get("scheduler") or {}).get("memoryCapacity") or {}
    ceiling, used, physical = (capacity.get(k) for k in ("limitMB", "usedMB", "totalMB"))
    measured = (all(map(amount, (ceiling, used, physical))) and 0 < ceiling <= physical
                and used <= physical and capacity.get("scope") in ("host", "docker"))
    available = math.floor(max(0, ceiling-used)) if measured else None
    groups = {}
    seen = set()
    unknown = 0
    for row in rows:
        if row.get("reason") != "memory-headroom":
            continue
        if not row.get("projectId"):
            unknown += 1
            continue
        if row["projectId"] != MAP:
            continue
        ref, profile = operation_ref(row), identifier(row.get("profileId"))
        enqueued = row.get("enqueuedAt")
        if (not ref or not profile
                or type(enqueued) is not int or not 0 <= at-enqueued <= 1_205_000):
            unknown += 1
            continue
        if (ref, profile) in seen:
            raise ValueError("duplicate active start")
        seen.add((ref, profile))
        mem = row.get("memory") or {}
        free, request, reserve, margin, total, deficit = (mem.get(k+"MB") for k in
            ("available", "requested", "reserved", "headroom", "required", "deficit"))
        if (not all(map(amount, (free, request, reserve, margin, total, deficit))) or deficit <= 0
                or request <= 0 or margin <= 0 or abs(request + reserve + margin - total) > .001
                or abs(total - free - deficit) > .001):
            unknown += 1
            continue
        group = groups.setdefault(ref, dict(ref=ref, since=enqueued, roles=[], count=0))
        group["count"] += 1
        group["since"] = min(group["since"], enqueued)
        group["roles"].append(PROFILES.get(profile, "other"))
        if "deficit" not in group or deficit < group["deficit"]:
            group.update(available=math.floor(free), requested=request, headroom=margin, reserved=reserve,
                         required=total, deficit=deficit)
    data = dict(at=at, available=available, slots=slots, unknown=unknown,
                groups=sorted(groups.values(), key=lambda g: (g["since"], g["ref"])))
    if measured and groups and not unknown and (owners := reservation_owners(doc)):
        data["reservations"] = owners
    if measured and groups and (cooling := cooling_report(doc["scheduler"], at, now)):
        data["cooling"] = cooling
    return data


def one_clear_sample(previous, data):
    """Keep a confirmed timestamp for one good absence, never a second positive reading."""
    if (not previous or not 0 < data["at"] - previous["at"] <= TTL
            or any(s.get("unknown") or s.get("available") is None for s in (previous, data))):
        return {}, {}
    present = {g["ref"] for g in data["groups"]}
    absent = {}
    for old in previous["groups"]:
        evidence = old.get("initial", old)
        if old["ref"] not in present and "confirmedAt" in evidence:
            absent[old["ref"]] = dict(since=old["since"], first=evidence["first"],
                                      confirmedAt=evidence["confirmedAt"], last=previous["at"])
    return previous.get("absent", {}), absent


def continue_observation(db, record, previous):
    """Keep the first confirmed warning separate from the current uninterrupted readings."""
    data = record.get("data") if record["outcome"] == "ok" else None
    if not data:
        return record
    before = previous.get("data") if previous and previous["outcome"] == "ok" else None
    at, known = data["at"], {}
    if before and 0 < at - before["at"] <= TTL:
        known = {g["ref"]: g for g in before["groups"]}
    returned, absent = one_clear_sample(before, data)
    groups = []
    for group in data["groups"]:
        old = known.get(group["ref"])
        first = old.get("first", before["at"]) if old else at
        # Keep the original enqueue time even when the first sibling is no longer waiting.
        since = min(group["since"], old["since"]) if old else group["since"]
        current = dict(group, first=first, since=since, waitingSince=group["since"])
        prior = returned.get(group["ref"])
        if old and "initial" in old:
            current["initial"] = old["initial"]
        elif (not old and prior and prior["since"] <= group["since"] <= prior["last"]
              and 0 < at - prior["last"] <= TTL):
            # Same deployment generation, with a start already queued before the quiet sample.
            # Do not change first or confirmedAt for this new streak, or the live deadline.
            current["since"] = prior["since"]
            current["initial"] = dict(first=prior["first"], confirmedAt=prior["confirmedAt"],
                                      clearAt=before["at"])
        if at - first >= 5000:
            if "confirmedAt" in old or before["at"] - first < 5000:
                current["confirmedAt"] = old.get("confirmedAt", at)
            else:
                # A rolling upgrade may have the first observation but no confirmation
                # timestamp. Only reconstruct it when the original series is retained.
                rows = db.execute("SELECT payload FROM samples WHERE source='admission' ORDER BY started")
                found = False
                for row in rows:
                    sample = json.loads(row[0]).get("data")
                    if not sample or not any(g["ref"] == group["ref"] for g in sample["groups"]):
                        continue
                    found |= sample["at"] == first
                    if found and sample["at"] >= first + 5000:
                        current["confirmedAt"] = sample["at"]
                        break
        groups.append(current)
    saved = dict(data, groups=groups)
    if absent:
        saved["absent"] = absent
    return dict(record, data=saved)


def operation_view(focus, samples, at, operations):
    """Keep each timeline and its budget together even when the queue changes order."""
    view = {"history": []}
    for sample in reversed(samples):
        match = next((g for g in sample["groups"] if g["ref"] == focus.get("ref")), None)
        if match and sample["at"] >= focus.get("first", at):
            view.setdefault("waiting", []).append(dict(at=sample["at"], roles=match["roles"], need=match["required"]))
        samples_free = match["available"] if match else sample["available"]
        view["history"].append([sample["at"], samples_free, sum(g["count"] for g in sample["groups"])])
    if not focus:
        return view
    confirmed = at-focus.get("first", at) >= 5000
    fields = ("roles", "available", "since", "first", "confirmedAt", "waitingSince", "initial",
              "requested", "headroom", "reserved", "required")
    view.update({k: focus[k] for k in fields if k in focus})
    view.setdefault("first", at)
    view["state"] = "confirmed" if confirmed else "observed"
    if confirmed and (held := failed_reservations(samples, operations, focus.get("reserved"))):
        view["failedReservedMB"] = held
    return view


def evaluate(db, reading, now, outcomes=None):
    """Only distinct, consecutive source timestamps confirm. Wall time never creates a second sample."""
    data = reading.get("data") if reading["outcome"] == "ok" else None
    at = data["at"] if data else reading["at"]
    ok = bool(data and -1000 <= now-at <= TTL)
    view = dict(at=at, state="gap", starts=0, operations=0, unknown=0, roles=[], history=[])
    if not ok:
        return view, item(CDS, SIGNAL, "gap", "MAP 预览启动队列缺少读数",
                          "当前无法确认预览部署的启动内存。", "检查 CDS 只读权限、采集时间和队列返回值。", at)
    rows = db.execute("SELECT payload FROM samples WHERE source='admission' ORDER BY started DESC LIMIT 48")
    samples = []
    prev = at + 1
    for row in rows:
        sample = json.loads(row[0])
        previous = sample["data"] if sample.get("outcome") == "ok" else None
        if not previous or previous["at"] >= prev or prev - previous["at"] > TTL:
            break
        prev = previous["at"]
        samples.append(previous)
    groups = data["groups"]
    view.update(available=data["available"], slots=data["slots"], unknown=data["unknown"],
                operations=len(groups), starts=sum(g["count"] for g in groups))
    # A new operation cannot borrow a previous one's persistence, even on the same branch.
    # The earliest sibling may already have started. Of confirmed deployments, highlight
    # the one whose remaining start is closest to timeout, without resetting its first signal.
    focus = min(groups, key=lambda g: (at - g.get("first", at) < 5000,
                g.get("waitingSince", g["since"]), g.get("first", at)), default={})
    operations = terminal_operations(outcomes, now)
    view.update(operation_view(focus, samples, at, operations))
    if len(groups) > 1 and len({g["since"] for g in groups}) == len(groups):
        # Select by queue time only when it is unambiguous. No operation ID leaves this process.
        view["others"] = [operation_view(g, samples, at, operations) for g in groups if g is not focus]
    if not focus:
        if data["unknown"] or data["available"] is None:
            return view, item(CDS, SIGNAL, "gap", "MAP 预览启动内存待核对", "内存采样或部署归属缺失。",
                              "检查调度器采样。保留已有事件，暂停自动处置。", at)
        view["state"] = "clear"
        return view, item(CDS, SIGNAL, "ok", "MAP 预览启动队列", "未发现等待内存的 MAP 预览服务。",
                          "部署成败另查运行记录。", at)
    confirmed = view["state"] == "confirmed"
    card = item(CDS, SIGNAL, "warn" if confirmed else "check", "MAP 预览部署等待启动内存",
                f"{len(groups)} 次部署共 {view['starts']} 个服务在等内存。"
                f"所选部署最小缺口 {math.ceil(focus['deficit'])} MB。" +
                ("持续阻塞已复核。" if confirmed else "首次发现，等待独立复核。"),
                "保留原队列，避免重复部署。检查预览调度与安全余量，超时后按失败单核对恢复条件。", at)
    card["facts"] = [dict(label="可用", value=f"{focus['available']} MB"),
                     dict(label="单项需要", value=f"{math.ceil(focus['required'])} MB"),
                     dict(label="同次受阻", value=f"{focus['count']} 项")]
    cooling = data.get("cooling")
    if cooling and now-cooling["at"] <= 90_000:
        view["cooling"] = cooling
        if confirmed and cooling["outcome"] == "no-candidate":
            card["action"] = "CDS 最近检查没有符合回收条件的空闲分支。保留原队列，请值班核查容量。"
        elif confirmed and cooling["outcome"] == "failed":
            card["action"] = "CDS 最近一次自动回收失败。请值班核查调度记录，避免重复部署。"
    if held := view.get("failedReservedMB"):
        card["action"] += f" 其中 {held} MB 仍由失败单预留，请核查对应容器和创建回执。"
    return view, card


def terminal_operations(reading, now):
    """One fresh terminal result per operation generation, excluding ambiguous matches."""
    if not reading or reading.get("outcome") != "ok" or not 0 <= now-reading["at"] <= 360_000:
        return {}
    by_operation = {}
    for result in reading["data"].values():
        ref = result.get("operation")
        if ref:
            by_operation[ref] = result if ref not in by_operation else None
    return by_operation


def recent_result(db, reading, now):
    """Use the existing joint diagnosis feed. Leaving the queue alone is never a terminal result."""
    by_operation = terminal_operations(reading, now)
    if not by_operation:
        return None
    candidates = []
    visited = set()
    for row in db.execute("SELECT payload FROM samples WHERE source='admission' ORDER BY started DESC LIMIT 48"):
        sample = json.loads(row[0]).get("data")
        if not sample or now - sample["at"] > 600_000:
            continue
        for group in sample["groups"]:
            ref = group["ref"]
            if ref in visited:
                continue
            result = by_operation.get(ref)
            evidence = group.get("initial", group)
            if not result or not evidence.get("confirmedAt") or not sample["at"] <= result["end"] <= now:
                visited.add(ref)
                continue
            # Siblings can still be in the queue after the first one times out.
            # Use the last observation before that error, never a later sibling's deadline.
            if (result.get("cause") == "memory" and result.get("firstErrorAt")
                    and sample["at"] > result["firstErrorAt"]):
                continue
            visited.add(ref)
            outcome = "memory" if result.get("cause") == "memory" else result["state"]
            entry = dict(since=group["since"], first=evidence["first"], confirmedAt=evidence["confirmedAt"],
                         last=sample["at"], ended=result["end"], outcome=outcome)
            if outcome == "failed" and result.get("cause") == "artifact":
                entry["reason"] = "artifact"
            if outcome == "memory" and "waitingSince" in group:
                entry["waitingSince"] = group["waitingSince"]
                at = result.get("firstErrorAt")
                if at and evidence["confirmedAt"] <= at <= result["end"]:
                    entry["firstErrorAt"] = at
            candidates.append(entry)
    return max(candidates, key=lambda r: r["ended"], default=None)


def last_action(path, now):
    """An optional local operator receipt. Never instructions to the worker."""
    import os
    import re
    import stat
    try:
        fd = os.open(path/"preview-action.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as source:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_size > 1024:
                raise ValueError
            data = json.loads(source.read(1025))
        keys = ("at", "stage", "sha", "total", "running", "passes")
        action = {k: data[k] for k in keys}
        if (action["stage"] not in ("dispatch", "accepted", "observe", "verified", "handoff")
                or not re.fullmatch("[0-9a-f]{9}", action["sha"])
                or not all(type(action[k]) is int for k in ("at", "total", "running", "passes"))
                or not 0 <= action["running"] <= action["total"] <= 256 or not action["total"]
                or not 0 <= action["passes"] <= 2 or action["at"] > now + 1000
                or (action["stage"] == "verified") != (action["passes"] == 2)
                or (action["passes"] and action["running"] != action["total"])):
            raise ValueError
        if now-action["at"] > 86_400_000:
            return None
        if now-action["at"] > 180_000 and action["stage"] not in ("verified", "handoff"):
            return {"stage": "unknown"}
        return action
    except FileNotFoundError:
        return None
    except (OSError, ValueError, TypeError, KeyError, RecursionError):
        return {"stage": "unknown"}
