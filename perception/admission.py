"""MAP preview start admission. Pure decisions, no transport or credentials.

A scheduling warning is not evidence of a memory stall. A slot is blocked
only when the current operation's start queue says so. The observer cannot
grant a lease. CDS remains the sole authority for every container start.
"""

from dataclasses import dataclass
import math
import re

from .sources import MAP, identifier, operation_ref, timestamp, verifier_ref

TIMEOUT = "cds.start.memory_timeout"
RECENT_MS = 5000
SAMPLES = 3
MIN_GAP = 5000
MAX_GAP = 20000


def amount(x):
    return type(x) in (int, float) and 0 <= x < 2**40 and math.isfinite(x)


def reservation_owners(doc):
    """Private join evidence only. Active starts can contribute unkeyed charges."""
    rows = doc.get("deploymentMemoryReservations")
    if (not isinstance(rows, list) or not 1 <= len(rows) <= 256
            or doc["deploymentPhases"]["start"].get("active") != []):
        return {}
    owners = {}
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("owner"), dict):
            return {}
        owner, mb, key = row["owner"], row.get("memoryMB"), identifier(row.get("key"))
        ref = operation_ref(owner)
        if (not key or not ref or owner.get("projectId") != MAP or not identifier(owner.get("profileId"))
                or type(mb) is not int or not 0 < mb < 2**40 or verifier_ref(key) in owners):
            return {}
        owners[verifier_ref(key)] = dict(op=ref, mb=mb)
    return owners


def failed_reservations(samples, results, reserved):
    """A terminal job can still have a live container. Never deduct its reservation."""
    if not reserved or not results or len(samples) < 2:
        return 0
    current, previous = samples[:2]
    owners = current.get("reservations")
    if (not owners or current["at"] - previous["at"] < MIN_GAP
            or sum(entry["mb"] for entry in owners.values()) != reserved):
        return 0
    queued = {g["ref"] for sample in (current, previous) for g in sample["groups"]}
    total = 0
    for key, entry in owners.items():
        ref = entry["op"]
        result = results.get(ref)
        if (result and result["state"] == "failed" and ref not in queued
                and result["end"] <= previous["at"] - 300_000
                and previous.get("reservations", {}).get(key) == entry):
            total += entry["mb"]
    return total


@dataclass(frozen=True)
class Scope:
    branch_id: str
    branch: str
    sha: str
    failed: str

    def __post_init__(self):
        if not (re.fullmatch(r"prd-agent-[a-z0-9-]{1,145}", self.branch_id)
                and re.fullmatch(r"feat/[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}", self.branch)
                and re.fullmatch(r"[a-f0-9]{40}", self.sha)
                and re.fullmatch(r"dr_[a-f0-9]{24}", self.failed)):
            raise ValueError("invalid MAP preview target")

    def matches(self, branch):
        return (branch.get("projectId") == MAP and branch.get("id") == self.branch_id
                and branch.get("branch") == self.branch
                and branch.get("githubRepoFullName") == "inernoro/prd_agent"
                and all(branch.get(k) == self.sha for k in ("targetCommitSha", "githubCommitSha", "ciTargetSha"))
                and not any(branch.get(k) for k in ("pinnedCommit", "archive", "deleting")))

    def eligible(self, branch, run, remote_sha):
        preview = branch.get("previewDeployment") or {}
        failure = run.get("failure") or {}
        return (self.matches(branch) and self.sha == remote_sha
                and run.get("projectId") == MAP and run.get("branchId") == self.branch_id
                and run.get("commitSha") == self.sha == preview.get("commitSha")
                and self.failed == run.get("id") == branch.get("lastDeploymentRunId") == preview.get("id")
                and branch.get("status") == "error" and not branch.get("runningCommitSha")
                and branch.get("ciImageStatus") == "ready" and branch.get("ciWorkflowConclusion") == "success"
                and run.get("status") == "failed" == preview.get("status") and not run.get("profileId")
                and run.get("trigger") == "webhook" and run.get("phase") == "start-admission"
                and failure.get("owner") == "cds" and failure.get("retryable") is True
                and failure.get("code") == TIMEOUT and failure.get("phase") == "start-admission")

    def serving(self, branch, run, receipt_id, services):
        preview = branch.get("previewDeployment") or {}
        actual = branch.get("services") or {}
        drift = (branch.get("deployRuntime") or {}).get("drift") or {}
        # Unchanged components can reuse prior digests. runningCommitSha is null for that
        # case by design. Require the serving manifest for this exact receipt and version.
        images = [str(v.get("deployedImage") or "") for v in actual.values()]
        return (self.matches(branch) and receipt_id != self.failed and bool(receipt_id)
                and run.get("projectId") == MAP and run.get("branchId") == self.branch_id
                and run.get("commitSha") == self.sha == preview.get("commitSha")
                and branch.get("runningCommitSha") in (None, self.sha)
                and run.get("phase") == "complete" and timestamp(run.get("finishedAt")) > 0
                and run.get("versionId") == branch.get("currentVersionId") and bool(run.get("versionId"))
                and preview.get("status") == "running" and drift.get("hasDrift") is False
                and drift.get("expectedCount") == drift.get("healthyCount") == len(services)
                and all(re.search(r"@sha256:[a-f0-9]{64}$", image) for image in images)
                and any(image.split("@")[0].endswith(":sha-"+self.sha) for image in images)
                and receipt_id == run.get("id") == branch.get("lastDeploymentRunId") == preview.get("id")
                and run.get("status") == "running" == branch.get("status")
                and preview.get("servingVersionVerified") is True and not run.get("failure")
                and bool(services) and set(actual) == set(services)
                and all(s.get("status") == "running" and s.get("profileId") == k for k, s in actual.items()))


def request_budget(run):
    """Legacy failures expose the contract only in this CDS template. No guessed defaults."""
    failure = run.get("failure") or {}
    if failure.get("code") != TIMEOUT:
        return None
    match = re.fullmatch(r"部署阶段等待超时，启动排队 [0-9]+ 秒。末次检查显示启动预算内可用 [0-9]+ MB，"
                         r"需要 ([0-9]{1,9}) MB（申请 ([0-9]{1,9})、安全余量 ([0-9]{1,9})、其他预留 ([0-9]{1,9}) MB）。",
                         str(failure.get("summary") or ""))
    if match:
        required, requested, headroom, reserved = map(int, match.groups())
        if requested > 0 and headroom > 0 and required == requested + headroom + reserved:
            return requested, headroom
    return None


def capacity(perf, now, requested, headroom):
    """Check an entire concurrent wave including existing reservations, not just one slot."""
    at = timestamp(perf.get("generatedAt"))
    scheduler = perf.get("scheduler") or {}
    memory = scheduler.get("memoryCapacity") or {}
    start = (perf.get("deploymentPhases") or {}).get("start") or {}
    limit = start.get("limit")
    reserved = perf.get("deploymentMemoryReservations")
    total, used, ceiling = (memory.get(k) for k in ("totalMB", "usedMB", "limitMB"))
    if not (at and -1000 <= now-at <= RECENT_MS and scheduler.get("enabled") is True
            and memory.get("scope") in ("host", "docker") and all(map(amount, [total, used, ceiling]))
            and 0 < ceiling <= total and used <= total
            and type(limit) is int and 0 < limit <= 256 and isinstance(reserved, list)
            and all(isinstance(r, dict) and amount(r.get("memoryMB")) and r["memoryMB"] > 0 for r in reserved)
            and isinstance(start.get("active"), list) and isinstance(start.get("queued"), list)
            and amount(requested) and requested > 0 and amount(headroom) and headroom > 0):
        return None
    available = math.floor(max(0, ceiling-used))
    required = math.ceil(headroom + requested*limit + sum(r["memoryMB"] for r in reserved))
    return {"at": at, "available": available, "required": required, "slots": limit,
            "busy": bool(start["queued"] or start["active"]), "scope": memory["scope"]}


def stable(samples, sample):
    """Demand independent, recent readings. Source loss, contention or drift resets the streak."""
    if not sample or sample["busy"] or sample["available"] < sample["required"]:
        return []
    if samples:
        gap = sample["at"] - samples[-1]["at"]
        if not MIN_GAP <= gap <= MAX_GAP or any(samples[-1][k] != sample[k] for k in ("scope", "required", "slots")):
            return [sample]
    return [*samples, sample][-SAMPLES:]
