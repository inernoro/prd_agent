"""Bounded, read-only collectors. Never persist requests, raw responses, names or credentials."""

from collections import Counter
from hashlib import sha256
import http.client
import json
import math
import os
import re
import sqlite3
import sys
import time
from datetime import datetime, timezone
from urllib import error, parse, request

from . import literary_audit as trace, receipts

CDS = "cds-self-monitor"
MAP = "prd-agent"
DISK = "host.disk-used-percent"
WEBHOOK = "webhook.dispatch-unresolved"
WIDGET = "api.widget-stream-failures-6h"
VERIFIER = "deploy.artifact-verification-stalled"
STUCK = "deploy.stuck"
CATALOG = "model-catalog.selector-runtime-contract"
BOARD = "model-leaderboard.staleness"
PUBLISHER = "literary.publisher"
INSPECTION = "inspection.freshness."
CORE_CHECK = INSPECTION + "core-business-48h"
MODEL_CHECK = INSPECTION + "active-models-48h"
IMAGE = "visual-image."
LIVE = "production"
EXTRA = (CATALOG, BOARD, PUBLISHER, IMAGE + "default-route", IMAGE + "recent-outcomes", IMAGE + "latency", IMAGE + "requests")
ID = re.compile(r"[a-zA-Z0-9_.:@-]{1,160}")
BOARDS = ("agent", "code", "text", "vision", "search", "document", "text-to-image", "image-edit",
          "text-to-video", "image-to-video", "video-edit")
IMAGE_SELECTORS = ("文学创作文生图", "文学创作图生图", "百宝箱视觉创作")
MAX_BYTES = 8 * 1024 * 1024


def clock():
    return time.time_ns() // 1_000_000


def timestamp(value):
    if isinstance(value, str):
        try:
            date = datetime.fromisoformat(value.replace("Z", "+00:00"))
            if date.tzinfo:
                return round(date.timestamp() * 1000)
        except (ValueError, OverflowError, OSError):
            pass
    if type(value) is int and 0 < value < 253402300800000:
        return value
    return 0


def number(value):
    if type(value) in (float, int, str):
        try:
            n = float(value)
            if math.isfinite(n) and abs(n) < 2**53:
                return int(n) if n.is_integer() else n
        except (ValueError, OverflowError):
            pass
    return None


def identifier(s):
    return s if isinstance(s, str) and ID.fullmatch(s) else ""


class NoRedirect(request.HTTPRedirectHandler):
    # A redirect must never forward the CDS key to another origin.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def origin(url):
    u = parse.urlsplit(url)
    local = u.scheme == "http" and u.hostname in ("127.0.0.1", "::1")
    if (not (u.scheme == "https" or local) or not u.hostname or u.username is not None
            or u.query or u.fragment or u.path not in ("", "/")):
        raise ValueError("invalid source")
    return url.rstrip("/")


class UpstreamFailure(ValueError):
    pass


def get_json(url, key, timeout, *, budget=None):
    """Write a private receipt before any endpoint-specific interpretation."""
    headers = {"Accept": "application/json", "User-Agent": "perception/1"}
    if key:
        headers["X-AI-Access-Key"] = key
    start = time.monotonic()
    limit = MAX_BYTES if budget is None else budget["remaining"]
    batch = trace.current_batch()
    attempt, facts = batch.begin(url, key, timeout, limit)
    facts.update(receivedResponse=False, bytesRead=0, phase="connect")
    try:
        remaining = start + timeout - time.monotonic()
        if remaining <= 0:
            raise TimeoutError
        try:
            response = request.build_opener(NoRedirect()).open(request.Request(url, headers=headers), timeout=remaining)
        except error.HTTPError as exc:
            response = exc
        with response:
            status = response.status
            facts.update(receivedResponse=True, http=status, phase="body")
            trace.response_headers(facts, response.headers)
            batch.persist(attempt, "headers", facts, start)
            if status != 200:
                # The original status still matters when an error body is oversized or malformed.
                limit = min(limit, 16 * 1024)
                facts["limit"] = limit
            try:
                data = read_json(response, start + timeout, limit, budget, facts)
            except (OSError, http.client.HTTPException, OverflowError, ValueError, RecursionError):
                if status == 200:
                    raise
                facts["bodyUnavailable"] = True
            else:
                trace.source_snapshot(facts, data)
            if status != 200:
                facts["failure"] = "http"
                if isinstance(response, error.HTTPError):
                    raise response
                raise http.client.HTTPException()
            if not isinstance(data, dict):
                facts["failure"] = "root"
                raise ValueError
            if data.get("success") is False:
                facts["failure"] = "business"
                raise UpstreamFailure
    except (OSError, http.client.HTTPException, OverflowError, ValueError, RecursionError) as exc:
        if isinstance(exc, http.client.IncompleteRead):
            facts.update(failure="incomplete", truncated=True)
        elif isinstance(getattr(exc, "reason", exc), TimeoutError):
            facts["failure"] = "timeout"
        facts.setdefault("failure", "transport")
        batch.persist(attempt, "failed", facts, start)
        raise
    batch.persist(attempt, "response", facts, start)
    return data


def read_json(response, deadline, limit, budget, facts):
    expected = getattr(response, "length", None)
    if expected is not None and expected > limit:
        facts.update(failure="too-large", truncated=True)
        raise OverflowError
    body = bytearray()
    # read(n) can return a parseable JSON prefix after a premature EOF.
    while True:
        chunk = response.read1(min(65536, limit + 1 - len(body)))
        body.extend(chunk)
        facts["bytesRead"] = len(body)
        if budget is not None:
            budget["remaining"] = max(0, limit - len(body))
        if len(body) > limit:
            facts.update(failure="too-large", truncated=True)
            raise OverflowError
        if time.monotonic() >= deadline:
            facts["truncated"] = True
            raise TimeoutError
        if not chunk:
            break
    if expected is not None and len(body) != expected:
        raise http.client.IncompleteRead(b"")
    facts.update(phase="json", bodySha256=sha256(body).hexdigest(), truncated=False)
    try:
        return json.loads(body)
    except (ValueError, RecursionError):
        facts["failure"] = "json"
        raise


def overview(doc, projects):
    """Consume the same subscribed production targets as the monitoring center."""
    rows = doc["targets"]
    at = timestamp(doc["generatedAt"])
    if not isinstance(rows, list) or not at or len(rows) > 5000:
        raise ValueError
    raw = {}
    cycle = doc.get("cycle") or {}
    prober = doc.get("prober") or {}
    stale = bool(cycle.get("stale") or prober.get("stalled") or doc.get("enabled") is False)
    for row in rows:
        project = row.get("projectId")
        if (project not in projects or row.get("environment") != LIVE
                or row.get("overviewIncluded") is not True or row.get("excluded")
                or row.get("enabled") is False or row.get("status") == "paused"):
            continue
        target = identifier(row.get("id"))
        if not target or target in raw:
            raise ValueError
        sample = row.get("lastSample") or {}
        m = sample.get("measurement") or {}
        component = identifier((row.get("healthCheck") or {}).get("componentId") or m.get("name"))
        interval = row.get("intervalSeconds") or doc.get("intervalSeconds")
        if type(interval) is not int or not 0 < interval <= 31_536_000:
            raise ValueError
        # A successful poll of a passive metric says nothing about business traffic.
        # Keep a confirmed failure, but never let a missing count clear it.
        state = row.get("status") if row.get("status") in ("down", "up", "unknown") else "unknown"
        count = row.get("sampleCount")
        passive = row.get("observeMode") == "passive"
        missing_count = passive and (type(count) is not int or count < 0)
        if passive and state == "up" and (missing_count or count == 0):
            state = "unknown"
        # Repeated reads of an old sample do not advance its expiry.
        raw[target] = dict(
            project=project, target=target, component=component, interval=interval,
            parent=identifier(row.get("collectionTargetId")), collection=bool(row.get("collectionMembers")),
            status=state,
            since=timestamp(row.get("openIncidentSince")), at=timestamp(sample.get("t")),
            up=sample.get("up") if type(sample.get("up")) is bool else None,
            empty=bool(sample.get("noData") or row.get("measured") is False
                       or any(type(c) is int and c == 0 for c in (sample.get("sampleCount"), row.get("sampleCount")))),
            value=number(m.get("actual")), limit=number(m.get("expected")),
            op=m.get("op") if m.get("op") in ("eq", "lte", "gt", "gte", "lt") else "",
            code=number(sample.get("code")), unavailable=stale or (missing_count and sample.get("up") is not False),
        )
    return {"at": at, "stale": stale, "rows": list(raw.values())}


def map_health(doc):
    facts = {}
    for entries in doc["checks"].values():
        for check in entries:
            key = check.get("componentId")
            if key not in EXTRA:
                continue
            if key in facts:
                raise ValueError
            state = check.get("status")
            metric = dict(at=timestamp(check.get("time")), value=number(check.get("observedValue")),
                          status=state if state in ("pass", "fail", "warn") else "unknown")
            if key == CATALOG:
                # Do not expose model names, providers, user content or diagnostic prose.
                summary = str(check.get("output", ""))[:2048]
                metric["duplicates"] = summary.count(":DUPLICATE_PHYSICAL_OFFERING")
                metric["entries"] = [name for name in IMAGE_SELECTORS
                                     if name + ":DUPLICATE_PHYSICAL_OFFERING" in summary]
                metric["selectors"] = number(check.get("targetCount"))
            if key == BOARD:
                metric.update(board_health(check))
            if key == IMAGE + "latency":
                rule = check.get("cds:monitor")
                if isinstance(rule, dict) and rule.get("op") == "lte" and rule.get("field") == "observedValue":
                    metric["limit"] = number(rule.get("value"))
            facts[key] = metric
    # Legacy MAP exposes -1 failed results and 0 requests when its log query throws.
    # The observation failed. No customer result or recovery was measured.
    outcomes = facts.get(IMAGE + "recent-outcomes")
    if outcomes and outcomes["value"] == -1:
        outcomes.update(value=None, status="warn")
        facts[IMAGE + "requests"] = dict(at=outcomes["at"], value=None, status="warn")
    if not facts:
        raise ValueError
    return facts


def inspection_notice(row, receipt_key):
    """Never retain the recipient, channel, report URL or free-form result."""
    notice = row.get("notification")
    if not isinstance(notice, dict):
        return {}
    outcome = notice.get("outcome")
    at = timestamp(notice.get("at"))
    received = timestamp(row.get("receivedAt"))
    if not received or at > received + 300_000:
        return {}
    route = receipts.route(receipt_key, row["id"], notice)
    if outcome == "failed":
        denied = bool(at) and row["id"] == "core-business-48h" and any(
            c.get("id") == "F31" and c.get("outcome") == "fail"
            and timestamp(c.get("checkedAt")) == at
            and "通知目标未获授权" in str(c.get("result", "")) for c in row["checks"])
        # A resubmission changes receivedAt, not the time of the original attempt.
        failed = at or timestamp(row.get("lastCompletedAt")) or timestamp(row.get("registeredAt"))
        return dict(failedAt=failed, denied=denied, route=route)
    # CDS validates the link. Acceptance is not proof of device delivery.
    evidence = notice.get("evidenceUrl")
    if outcome == "accepted" and route and at and isinstance(evidence, str) and evidence.strip():
        return dict(acceptedAt=at, route=route)
    return {}


def inspections(doc, receipt_key=None):
    if doc["projectId"] != MAP:
        raise ValueError
    facts = {}
    for row in doc["inspections"]:
        key = identifier(row["id"])
        if type(row["enabled"]) is not bool:
            raise ValueError
        if not row["enabled"] and INSPECTION + key not in (CORE_CHECK, MODEL_CHECK):
            continue
        period = row["intervalSeconds"]
        if not key or INSPECTION + key in facts or type(period) is not int or not 60 <= period <= 31536000:
            raise ValueError
        start = timestamp(row["registeredAt"])
        last = timestamp(row.get("lastCompletedAt") or row["registeredAt"])
        checks = [c for c in row["checks"] if c["outcome"] != "skipped"]
        # F31 is a transport assertion. Keep it separate from business results.
        business = [c for c in checks if c.get("id") != "F31"]
        if any(c["outcome"] not in ("pass", "fail", "unknown") for c in checks):
            raise ValueError
        times = [last] + [timestamp(c.get("checkedAt") or row["registeredAt"]) for c in checks]
        if not min(times + [start]):
            raise ValueError
        # Mirrors inspectionOverdue: every active item, plus the job, gets a five-minute grace period.
        notice = inspection_notice(row, receipt_key)
        facts[INSPECTION + key] = dict(due=min(times) + period * 1000 + 300000, enabled=row["enabled"],
            received=timestamp(row.get("receivedAt")), last=timestamp(row.get("lastCompletedAt")),
            checked=len(checks), unknown=sum(c["outcome"] == "unknown" for c in checks),
            failed=sum(c["outcome"] == "fail" for c in checks), skipped=len(row["checks"]) - len(checks),
            # Store only fixed, verifiable coverage flags, never untrusted report text.
            literarySkipped=any(c.get("id") == "F14" and c.get("name") == "文学创作、保存与回读"
                                and c.get("outcome") == "skipped" for c in row["checks"]),
            runnerUnavailable="未暴露 durable 运行面" in str(row.get("executor", "")),
            businessFailed=sum(c["outcome"] == "fail" for c in business),
            businessUnknown=sum(c["outcome"] == "unknown" for c in business),
            literaryFailed=any(c.get("id") == "F14" and c["outcome"] == "fail" for c in business),
            # Retired plans retain their historical status, never a new delivery instruction.
            lastNoticeFailed=notice.get("failedAt", 0), notice=notice if row["enabled"] else {})
    return facts


def dispatch(doc, projects, now):
    """The producer counts all visible projects. A scoped subset cannot prove global attribution."""
    counts = dict(active=0, archived=0, archived507=0)
    for b in doc["branches"]:
        pending = b.get("maintenanceDeferredDeploy")
        at = timestamp(b.get("lastDeployDispatchAt"))
        if pending:
            at = timestamp(pending.get("createdAt"))
            if not at or now - at < 1800000:
                continue
        else:
            if b.get("lastDeployDispatchSource") != "webhook" or b.get("lastDeployDispatchStatus") != "failed":
                continue
            sha, tip = b.get("lastDeployDispatchCommitSha"), b.get("githubCommitSha")
            if (sha and tip and sha != tip) or (at and timestamp(b.get("lastDeployAt")) >= at):
                continue
        if b.get("projectId") not in projects:
            # No identifiers, error details or counts from outside the configured scope.
            counts["ambiguous"] = True
            continue
        archived = timestamp((b.get("archive") or {}).get("archivedAt"))
        if b.get("archive") is not None and (not at or not archived or archived < at or archived > now):
            # An archived branch cannot be called active. With missing or conflicting timestamps
            # the available facts also cannot attribute this failure to the period before archival.
            counts["ambiguous"] = True
            continue
        if at and archived >= at:
            counts["archived"] += 1
            if re.search(r"\bHTTP 507\b", str(b.get("lastDeployDispatchError", ""))):
                counts["archived507"] += 1
        else:
            counts["active"] += 1
            if 0 < at <= now:
                counts["lastActiveAt"] = max(at, counts.get("lastActiveAt", 0))
            message = str(b.get("lastDeployDispatchError", ""))
            if not pending and re.search(r"\bHTTP 507\b", message) and "磁盘" in message and "冻结" in message:
                counts["diskBlocked"] = counts.get("diskBlocked", 0) + 1
    return counts


def verifier_ref(run_id):
    # Several admissions can have the same millisecond timestamp. Correlate locally
    # without publishing or storing the underlying deployment identifier.
    return sha256(run_id.encode("ascii")).hexdigest()


def pull_progress(run, now):
    """Return the start of the current verifier wait (zero if cleared), and any early warning."""
    if run["status"] != "queued" or run["phase"] != "artifact-wait":
        return 0, None
    events, since = run["events"], timestamp(run["startedAt"])
    if (not since or not events or run["firstEventSeq"] != 1 or run["seq"] != len(events)
            or not isinstance(events, list)):
        raise ValueError
    waiting, verified, key, rounds, last = True, set(), None, 0, 0
    previous = since
    for seq, event in enumerate(events, 1):
        at, phase = timestamp(event["at"]), event["phase"]
        if event["seq"] != seq or not previous <= at <= now:
            raise ValueError
        previous = at
        detail = event.get("detail") or {}
        reason = detail.get("reason")
        if phase == "artifact-ready":
            return 0, None
        if phase == "artifact-wait" and reason:
            active = reason in ("verification-unavailable", "cache-budget")
            if reason not in ("verification-unavailable", "cache-budget", "missing", "revision-mismatch",
                              "platform-mismatch", "target-unresolved", "image-unresolved"):
                raise ValueError
            before = len(verified)
            ids = detail.get("verifiedProfileIds") or []
            if not isinstance(ids, list) or not all(identifier(p) for p in ids):
                raise ValueError
            verified.update(ids)
            if (not waiting and active) or len(verified) > before:
                since = at
            waiting = active
            if not waiting or key and (key[0] != len(verified) or key[2] != set(detail.get("profileIds") or [])):
                key, rounds = None, 0
        if phase != "artifact-check":
            continue
        done, total = detail.get("checkpointedProfiles"), detail.get("requiredProfiles")
        profiles = detail.get("profileIds")
        if (reason != "verification-unavailable" or not isinstance(detail.get("signals"), list)
                or "pull-reservation-pending" not in detail["signals"]
                or type(done) is not int or type(total) is not int or not 0 <= done < total <= 1000
                or not isinstance(profiles, list) or not profiles or not all(identifier(p) for p in profiles)):
            key, rounds = None, 0
            continue
        new = (done, total, frozenset(profiles))
        rounds = (rounds + int(at > last)) if new == key else 1
        key, last = new, at
    if not waiting:
        return 0, None
    if (not key or rounds < 2 or key[0] != len(verified) or key[2] & verified
            or last < since or now - last > 120_000 or now - since < 240_000):
        return since, None
    # Neither the deployment identity, role identifiers nor registry details leave this function.
    return since, dict(ref=verifier_ref(run["id"]), since=since, last=last, rounds=rounds,
                       done=key[0], total=key[1], design=key[2] == {"design-opendesign-prd-agent"})


def build_progress(doc, now):
    """Only the visible MAP build subset. Mirror CDS self-check thresholds without inferring a cause."""
    rows = doc["runs"]
    if not isinstance(rows, list) or len(rows) > 50:
        raise ValueError
    old = silent = stalled = unknown = 0
    recent_event = stale_event = after_environment = 0
    stalled_refs = []
    seen = set()
    for row in rows:
        if row["projectId"] != MAP or row["status"] != "building" or not identifier(row["id"]):
            raise ValueError
        if row["id"] in seen:
            continue
        seen.add(row["id"])
        start = timestamp(row.get("startedAt"))
        beat = timestamp(row.get("heartbeatAt") or row.get("updatedAt"))
        if not start or start > now or not beat or beat > now:
            unknown += 1
        too_old = bool(start and now - start > 45 * 60000)
        no_progress = bool(beat and now - beat > 10 * 60000)
        old += too_old
        silent += no_progress
        stalled += too_old or no_progress
        if too_old or no_progress:
            stalled_refs.append(verifier_ref(row["id"]))
        if no_progress:
            # A run event and a heartbeat are independent. Never retain the payload or profile.
            event = row.get("latestEvent")
            if not isinstance(event, dict):
                continue
            at = timestamp(event.get("at"))
            if not start or not start <= at <= now:
                continue
            if now - at <= 10 * 60000:
                recent_event += 1
            else:
                stale_event += 1
                phase = event.get("phase")
                after_environment += isinstance(phase, str) and phase.startswith("env-")
    return dict(old=old, silent=silent, stalled=stalled, total=len(seen), partial=bool(unknown or len(rows) == 50),
                recentEvent=recent_event, staleEvent=stale_event, lastEnv=after_environment, stalledRefs=stalled_refs)


def operation_ref(row):
    """Bind a start request to one operation generation without retaining the branch or run."""
    names = [identifier(row.get(k)) for k in ("branchId", "operationId")]
    generation = row.get("operationGeneration")
    if all(names) and type(generation) is int and generation > 0:
        return sha256(json.dumps([*names, generation]).encode()).hexdigest()


def build_outcomes(doc, now):
    """Keep only a private join key, an explicit terminal status and a small set of explanations."""
    rows = doc["runs"]
    if not isinstance(rows, list) or len(rows) > 50:
        raise ValueError
    results = {}
    for row in rows:
        if row["projectId"] != MAP or not identifier(row["id"]):
            raise ValueError
        end = timestamp(row.get("finishedAt"))
        if not end or end > now or row["status"] not in ("running", "cancelled", "failed"):
            continue
        ref = verifier_ref(row["id"])
        if ref in results:
            raise ValueError
        code = None
        if row["status"] == "failed":
            failure = row.get("failure") or {}
            code = failure.get("code")
            if code == "deploy.unknown" and (failure.get("phase") or row.get("phase")) == "ready":
                # Older CDS instances supply the final summary but no specific admission code.
                message = failure.get("summary")
                if isinstance(message, str) and 0 < len(message) <= 2048:
                    reasons = {re.sub(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}: ", "", line)
                               for line in re.split(r"\r?\n", message)}
                    if reasons == {"部署阶段等待超时，旧服务保持可用"}:
                        code = "cds.phase.wait_timeout"
                    elif reasons == {"本地产物的实际提交、平台或访问无法确认，请检查执行器或重新生成该版本"}:
                        code = "cds.artifact.unconfirmed"
        cause = {"cds.phase.wait_timeout": "wait", "cds.artifact.unconfirmed": "artifact"}.get(code)
        results[ref] = dict(end=end, state=row["status"], cause=cause)
        op = operation_ref(row)
        if op and (row["status"] != "running" or (row.get("phase") == "complete" and not row.get("failure"))):
            results[ref]["operation"] = op
            if code == "cds.start.memory_timeout" and row.get("phase") == "start-admission":
                results[ref]["cause"] = "memory"
    return results


def complete_memory_result(outcomes, rows, host, key, timeout, started):
    """Optional detail for the newest recent MAP start timeout. Never lose a valid terminal result."""
    candidates = [(result["end"], row["id"], result) for row in rows
                  if re.fullmatch(r"dr_[a-f0-9]{24}", row["id"])
                  and (result := outcomes.get(verifier_ref(row["id"])))
                  and result.get("cause") == "memory" and result.get("operation")
                  and result["end"] >= started-600_000]
    remaining = timeout - (clock() - started) / 1000 - .35
    if not candidates or remaining < .5:
        return
    end, run_id, result = max(candidates)
    try:
        row = get_json(host + "/api/deployment-runs/" + run_id, key, min(2, remaining))["run"]
        if (row["id"] != run_id or row["projectId"] != MAP or operation_ref(row) != result["operation"]
                or row["status"] != "failed" or row["failure"]["code"] != "cds.start.memory_timeout"
                or timestamp(row["finishedAt"]) != end or not isinstance(row["events"], list)):
            return
        times = [at for event in row["events"] if event.get("status") in ("failed", "error")
                 and "启动预算内可用" in str(event.get("message") or "")
                 and "超时" in str(event.get("message") or "")
                 and 0 < (at := timestamp(event.get("at"))) <= end]
        if times:
            result["firstErrorAt"] = min(times)
    except error.HTTPError as e:
        e.close()
    except (OSError, http.client.HTTPException, KeyError, TypeError, AttributeError,
            ValueError, OverflowError, RecursionError, error.URLError):
        return


def verifier_queue(host, key, timeout):
    """One scoped list per round. Fetch only plausible waiters and share the request deadline."""
    deadline = time.monotonic() + timeout - 0.1
    url = host + "/api/deployment-runs"
    budget = {"remaining": MAX_BYTES}
    response = get_json(url + "?project=prd-agent&status=queued&limit=50", key, timeout, budget=budget)
    rows, now = response["runs"], clock()
    if not isinstance(rows, list) or len(rows) > 50:
        raise ValueError
    queued = []
    for row in rows:
        if row["projectId"] != MAP or row["status"] != "queued":
            raise ValueError
        if row["phase"] == "artifact-wait":
            started = timestamp(row["startedAt"])
            if not started or not re.fullmatch(r"dr_[a-zA-Z0-9_-]{1,80}", row["id"]):
                raise ValueError
            if now - started >= 240_000:
                detail = (row.get("latestEvent") or {}).get("detail") or {}
                priority = "pull-reservation-pending" in (detail.get("signals") or [])
                queued.append((not priority, started, row["id"]))
    # All candidates share one byte and time budget. Inspect explicit hints first,
    # then recent candidates that could still benefit from an early warning.
    queued.sort(key=lambda row: (row[0], -row[1]))
    risks, progress, failure = [], [], None
    for _, start, ref in queued:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not budget["remaining"]:
            if not progress:
                raise TimeoutError
            break
        try:
            run = get_json(url + "/" + ref, key, remaining, budget=budget)["run"]
            if run["id"] != ref or run["projectId"] != MAP or timestamp(run["startedAt"]) != start:
                raise ValueError
            since, risk = pull_progress(run, clock())
            progress.append([verifier_ref(ref), since])
            if risk:
                risks.append(risk)
        except (KeyError, ValueError, TypeError, AttributeError, OSError, http.client.HTTPException, OverflowError) as exc:
            if isinstance(exc, error.HTTPError):
                exc.close()
            failure = exc
    if failure and not progress:
        raise failure
    return dict(pending=min(risks, key=lambda x: x["since"], default=None),
                progress=progress, partial=len(progress) < len(queued) or len(rows) == 50
                or response.get("total", len(rows)) > len(rows))


def rejections(doc, since, now):
    """Count only the master's structured disk guard refusals, without exporting request details."""
    if "message" in doc or not isinstance(doc["logs"], list):
        raise ValueError
    times, unclear = [], []
    for row in doc["logs"]:
        if (row.get("layer") != "master" or row.get("status") != 507 or row.get("method") != "POST"
                or not re.fullmatch(r"/api/branches/[^/]+/(?:deploy(?:/[^/]+)?|force-rebuild/[^/]+)/?",
                                    str(row.get("path", "")).split("?", 1)[0])):
            continue
        at = timestamp(row.get("ts"))
        if at and not since <= at <= now:
            continue
        response = row.get("response")
        preview = response.get("bodyPreview") if isinstance(response, dict) else None
        try:
            body = json.loads(preview) if isinstance(preview, str) and len(preview) <= 4096 else None
        except (ValueError, RecursionError):
            body = None
        reason = body.get("error") if isinstance(body, dict) else None
        if not isinstance(reason, str) or not reason.strip() or reason == "disk_low" and not at:
            unclear.append(at)
        elif reason == "disk_low":
            times.append(at)
    first = min(times, default=0)
    # A confirmed block still matters. An earlier unclassified 507 prevents claiming a lead.
    return dict(since=since, first=first, last=max(times, default=0), unclearAt=min(unclear, default=None),
                uncertainFirst=any(t < first for t in unclear),
                count=len(times), truncated=len(doc["logs"]) >= 500)


def streams(doc):
    if "message" in doc or not isinstance(doc["logs"], list):
        raise ValueError
    rows = [r for r in doc["logs"] if r.get("layer") == "forwarder" and r["status"] >= 500
            and re.match(r"^/_cds/api/(branches/stream|activity-stream)(\?|$)", r["path"])]
    # Only time and error class cross this boundary. Keep millisecond precision at either
    # end of each handoff; a rounded second can incorrectly absorb an unrelated failure.
    counts = Counter((timestamp(r.get("ts")), (r.get("error") or {}).get("code") == "ECONNRESET") for r in rows)
    # The old proxy recorded an abort in both close orders. A returned SSE content type
    # proves the stream was established, never which side closed first.
    open_aborts = Counter()
    for r in rows:
        if r["status"] != 502 or r.get("outcome") != "upstream-error" or r.get("method") != "GET":
            continue
        req = (r.get("request") or {}).get("headers") or {}
        res = (r.get("response") or {}).get("headers") or {}
        hint = str((r.get("error") or {}).get("message", "")).lower()
        at = timestamp(r.get("ts"))
        if (at and hint in ("aborted", "socket hang up") and "text/event-stream" in str(req.get("accept", ""))
                and str(res.get("content-type", "")).lower().split(";")[0].strip() == "text/event-stream"):
            open_aborts[at] += 1
    seconds = Counter()
    for (at, _), n in counts.items():
        if at:
            seconds[at // 1000] += n
    return dict(count=len(rows), peak=max(seconds.values(), default=0),
                reset=sum(n for (_, reset), n in counts.items() if reset),
                last=max((at for at, _ in counts), default=0), truncated=len(doc["logs"]) >= 5000,
                samples=[[at, reset, n] for (at, reset), n in sorted(counts.items())],
                openAborts=sorted(open_aborts.items()))


def handoffs(doc, now):
    """Only closed generation-to-generation handoffs attested by the CDS v2 readiness receipt."""
    windows = set()
    if not isinstance(doc["records"], list):
        raise ValueError
    for r in doc["records"]:
        if r.get("status") != "success" or r.get("timingVersion") != 2 or r.get("pendingReady"):
            continue
        at, ready = timestamp(r.get("ts")), timestamp(r.get("readyAt"))
        if 0 < at < ready <= now and ready - at == number(r.get("handoffMs")) and ready - at <= 300_000:
            windows.add((at, ready))
    return [list(w) for w in sorted(windows)]


def janitor(doc):
    disk = doc["disk"]
    free, total = number(disk["freeBytes"]), number(disk["totalBytes"])
    if free is None or total is None or not 0 <= free <= total or not total:
        raise ValueError
    sweep = doc.get("lastFullSweep") or {}
    images = sweep.get("imageRetention") or {}
    return dict(free=free, total=total, at=timestamp(sweep.get("at")),
                percent=number(disk.get("usedPercent")), partial=images.get("scanStatus") == "partial",
                unknown=number(images.get("unknown")), delta=number((images.get("filesystem") or {}).get("netAvailableBytesDelta")),
                removed=number(sweep.get("removedBranches")), errors=number(sweep.get("errors")))


def snapshot(doc):
    data = doc.get("data", doc)
    fetched = timestamp(data["fetchedAt"])
    published = timestamp(data.get("publishedAt"))
    if not fetched or data.get("publishedAt") and not published:
        raise ValueError
    return dict(fetched=fetched, published=published)


def catalog(host, started, timeout):
    """Backwards-compatible check of the public catalog, with one shared request deadline."""
    captured = []
    deadline = time.monotonic() + timeout
    for board in BOARDS:
        remaining = deadline - time.monotonic()
        if remaining < .1:
            break
        try:
            doc = get_json(host + "/api/model-leaderboard/public-snapshot/" + board, None, remaining)
            item = snapshot(doc)
            if max(item["fetched"], item["published"]) <= started + 5000:
                captured.append(item)
        except (OSError, http.client.HTTPException, OverflowError, KeyError, ValueError, AttributeError, TypeError):
            continue
    if not captured:
        raise ValueError
    cutoff = started - 48 * 3600_000
    return dict(total=len(BOARDS), checked=len(captured),
                stale=sum((b["published"] or b["fetched"]) < cutoff for b in captured),
                fetchOverdue=sum(b["fetched"] < cutoff for b in captured),
                oldest=min(b["published"] or b["fetched"] for b in captured))


def board_health(check):
    """The MAP endpoint reports only aggregates. A worker observation is local to one instance."""
    result = {}
    coverage = check.get("coverage") or {}
    if all(type(coverage.get(k)) is int and 0 <= coverage[k] <= 1000
           for k in ("total", "missing", "stale", "fetchOverdue")):
        count = coverage["total"] - coverage["missing"]
        if count >= max(coverage["stale"], coverage["fetchOverdue"]) and coverage["total"]:
            result["coverage"] = dict(total=coverage["total"], checked=count, stale=coverage["stale"],
                                      fetchOverdue=coverage["fetchOverdue"], oldest=timestamp(coverage.get("oldestAt")))
    sync = check.get("sync") or {}
    if sync.get("phase") in ("running", "failed", "completed", "unobserved", "inactive"):
        result["sync"] = dict(phase=sync["phase"], ended=timestamp(sync.get("endedAt")),
                              source=number(sync.get("sourceFailures")), storage=number(sync.get("storageFailures")),
                              other=number(sync.get("otherFailures")))
        issue = sync.get("agentSourceIssue")
        if (sync["phase"] == "completed" and (result["sync"]["source"] or 0) > 0
                and issue in ("publication_mismatch", "missing_model_association")):
            result["sync"]["agentIssue"] = issue
    return result


def board_reference(started, timeout):
    """Public comparison only. Never turn a reference into an observation of production."""
    reference = origin(os.environ["MAP_CDS_MAIN_HOST"])
    production = origin(os.environ["MAP_PROD_HOST"])
    def identity(url):
        u = parse.urlsplit(url)
        return u.hostname.rstrip("."), u.port or (443 if u.scheme == "https" else 80)
    if identity(reference) == identity(production):
        raise ValueError
    deadline = time.monotonic() + timeout
    doc = get_json(reference + "/api/healthz/deep", None, timeout)
    try:
        board = map_health(doc).get(BOARD) or {}
    except (KeyError, TypeError, AttributeError) as exc:
        raise ValueError from exc
    if board.get("status", "unknown") == "unknown" or not -5000 <= started - board["at"] <= 900_000:
        raise ValueError
    coverage = board.get("coverage")
    if not coverage:
        coverage = catalog(reference, started, deadline - time.monotonic())
    # Drop the other instance's state, targets and measured value at the source boundary.
    return dict(coverage=coverage, sync=board.get("sync", {}))


def collect(source, projects, timeout=10, *, receipt_key=None, state_dir=None):
    """Fixed endpoints only. No probes, model calls, deployment or notification writes."""
    started = clock()
    try:
        with trace.source_batch(state_dir, projects, source, started) as batch:
            result = _collect(source, projects, timeout, receipt_key, started)
            batch.finish(result["outcome"])
            return result
    except sqlite3.Error:
        print("采集响应审计写入失败，本轮读数未采用。请检查独立账本。", file=sys.stderr)
        return dict(source=source, started=started, at=clock(), outcome="audit", data=None)


def _collect(source, projects, timeout, receipt_key, started):
    outcome, data = "invalid", None
    try:
        if source == "boardReference":
            if MAP not in projects:
                raise ValueError
            data = board_reference(started, timeout)
            return dict(source=source, started=started, at=clock(), outcome="ok", data=data)
        if source in ("map", "board"):
            host, key = origin(os.environ["MAP_PROD_HOST"]), None
            path = "/api/healthz/deep"
            project = MAP
        else:
            host = origin(os.environ["CDS_HOST"])
            key = os.environ.get("PERCEPTION_CDS_KEY") or os.environ.get("AI_ACCESS_KEY")
            if not key:
                raise KeyError
            if source == "admission":
                if not (MAP in projects and CDS in projects):
                    raise ValueError
                from .preview import normalize
                doc = get_json(host + "/api/cds-system/perf-health", key, timeout)
                try:
                    data = normalize(doc, clock())
                except (KeyError, ValueError, TypeError, AttributeError):
                    outcome = "contract"
                else:
                    outcome = "ok"
                return dict(source=source, started=started, at=clock(), outcome=outcome, data=data)
            if source == "verifier":
                if MAP not in projects or CDS not in projects:
                    raise ValueError
                try:
                    data = verifier_queue(host, key, timeout)
                except (KeyError, ValueError, TypeError, AttributeError):
                    return dict(source=source, started=started, at=clock(), outcome="contract", data=None)
                return dict(source=source, started=started, at=clock(), outcome="ok", data=data)
            if source == "overview":
                path = "/api/uptime/summary?segments=1&subscribed=true"
                project = None
            elif source == "inspections":
                path, project = "/api/projects/prd-agent/inspection-checks", MAP
            elif source == "builds":
                path, project = "/api/deployment-runs?project=prd-agent&status=building&limit=50", MAP
            elif source == "buildOutcomes":
                path, project = "/api/deployment-runs?project=prd-agent&limit=50", MAP
            elif source == "dispatch":
                path, project = "/api/branches?fresh=1", CDS
            elif source == "janitor":
                path, project = "/api/janitor/state", CDS
            elif source == "handoffs":
                path, project = "/api/self-update-history?limit=20", CDS
            elif source == "blocks":
                cutoff = started - 21600_000
                since = datetime.fromtimestamp(cutoff / 1000, timezone.utc).isoformat()
                path = "/api/http-logs?" + parse.urlencode(dict(layer="master", method="POST", minStatus=507,
                    pathContains="/api/branches/", since=since, limit=500))
                project = CDS
            elif source == "streams":
                since = datetime.fromtimestamp(started / 1000 - 21600, timezone.utc).isoformat()
                path = "/api/http-logs?" + parse.urlencode(dict(layer="forwarder", minStatus=500,
                    pathContains="/_cds/api/", since=since, limit=5000))
                project = CDS
            else:
                raise ValueError
        if project and project not in projects:
            raise ValueError
        response = catalog(host, started, timeout) if source == "board" else get_json(host + path, key, timeout)
        convert = {"overview": lambda d: overview(d, projects), "map": map_health,
                   "inspections": lambda d: inspections(d, receipt_key), "builds": lambda d: build_progress(d, started),
                   "buildOutcomes": lambda d: build_outcomes(d, clock()),
                   "dispatch": lambda d: dispatch(d, projects, started),
                   "blocks": lambda d: rejections(d, cutoff, started), "streams": streams,
                   "board": lambda data: data, "janitor": janitor,
                   "handoffs": lambda d: handoffs(d, clock())}
        try:
            data = convert[source](response)
            if source == "buildOutcomes" and CDS in projects:
                complete_memory_result(data, response["runs"], host, key, timeout, started)
            outcome = "ok"
        except (KeyError, TypeError, ValueError, AttributeError):
            outcome = "contract"
    except error.HTTPError as e:
        e.close()
        outcome = "http-" + str(e.code)
    except (TimeoutError, error.URLError, OSError, http.client.HTTPException) as e:
        outcome = "timeout" if isinstance(getattr(e, "reason", e), TimeoutError) else "transport"
    except KeyError:
        outcome = "not-configured"
    except OverflowError:
        outcome = "too-large"
    except UpstreamFailure:
        outcome = "contract"
    except (ValueError, RecursionError, TypeError):
        outcome = "invalid"
    return {"source": source, "started": started, "at": clock(), "outcome": outcome, "data": data}
