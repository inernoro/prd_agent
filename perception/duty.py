"""Opt-in, targeted MAP notifications for existing perception cases.

The private ledger is the only incident source. MAP acceptance, independently
confirmed device receipt and the existing take() action are different facts.
"""
from dataclasses import dataclass
from datetime import datetime, timezone
from hashlib import sha256
import http.client
import json
import os
import re
import secrets
import time
from urllib import error, parse, request

from . import receipts
from .sources import CDS, LIVE, MAP, NoRedirect, identifier, origin

PATH = "/api/dashboard/notifications/events"
TIMEOUT = 4
LIMIT = 32 * 1024
LEASE = 20_000
MAX_ATTEMPTS = 3
SCHEMA = """
CREATE TABLE IF NOT EXISTS duty_deliveries (
  delivery TEXT PRIMARY KEY, incident TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  role TEXT NOT NULL, kind TEXT NOT NULL, route TEXT NOT NULL, standby TEXT NOT NULL,
  decided INTEGER NOT NULL, created INTEGER NOT NULL, receipt_due INTEGER, ack_due INTEGER,
  status TEXT NOT NULL, reason TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL, accepted INTEGER, received INTEGER, proof TEXT UNIQUE,
  UNIQUE(incident,role,kind));
CREATE INDEX IF NOT EXISTS duty_due ON duty_deliveries(status,next_at);
CREATE TABLE IF NOT EXISTS duty_attempts (
  delivery TEXT NOT NULL REFERENCES duty_deliveries(delivery) ON DELETE CASCADE,
  attempt INTEGER NOT NULL, started INTEGER NOT NULL, finished INTEGER, evidence TEXT NOT NULL,
  PRIMARY KEY(delivery,attempt));
"""


# A closing storm must not discard an interrupted send or a recovery awaiting scheduling.
PRUNE_GUARD = """NOT EXISTS (
    SELECT 1 FROM duty_deliveries d WHERE d.incident=cases.id
    AND (d.status IN ('sending','pending') OR
        (d.kind='alert' AND d.status='received' AND NOT EXISTS (
            SELECT 1 FROM duty_deliveries r WHERE r.incident=d.incident AND r.role=d.role AND r.kind='recovery'
        )))
)"""


@dataclass(frozen=True, repr=False)
class Route:
    host: str
    target: str
    token: str


@dataclass(frozen=True, repr=False)
class Config:
    primary: Route
    backup: Route
    signals: frozenset
    receipt_ms: int
    ack_ms: int
    board: str


def configure(environ=None):
    """Only called when duty delivery is explicitly enabled. No inherited read credentials."""
    env = os.environ if environ is None else environ

    def read(name, fallback=""):
        return env.get("PERCEPTION_DUTY_" + name, fallback).strip()

    def route(host, target, token):
        try:
            root = origin(host)
            port = parse.urlsplit(root).port
            if (port == 0 or not re.fullmatch(r"[!-~]+", root) or "\\" in root
                    or not re.fullmatch(r"[A-Za-z0-9._:-]{1,128}", target)
                    or not re.fullmatch(r"[A-Za-z0-9._~+/=-]{1,8192}", token)):
                raise ValueError
        except ValueError:
            raise ValueError("请为值班通知配置 MAP 根地址、定向用户标识和独立的授权凭据。") from None
        return Route(root, target, token)

    primary = route(read("URL"), read("PRIMARY"), read("TOKEN"))
    separate = read("BACKUP_URL") or read("BACKUP_TOKEN")
    backup = route(read("BACKUP_URL") if separate else primary.host, read("BACKUP"),
                   read("BACKUP_TOKEN") if separate else primary.token)
    if primary.target.casefold() == backup.target.casefold():
        raise ValueError("主备值班人须使用两个不同的用户标识。")
    if primary.host != backup.host and primary.token == backup.token:
        raise ValueError("另一个 MAP 实例需要单独授权，请核对备用地址与凭据。")
    signals = set()
    for item in read("SIGNALS", MAP + "/literary.creation").split(","):
        project, _, signal = item.strip().partition("/")
        if project not in (MAP, CDS) or not all(identifier(s) for s in signal.split("/")):
            raise ValueError("请按项目和信号逐项配置值班范围，不支持空项或通配符。")
        signals.add((project, signal))
    receipt, ack = read("RECEIPT_SECONDS", "30"), read("ACK_SECONDS", "90")
    if not all(re.fullmatch("[0-9]{1,5}", s) for s in (receipt, ack)) or not 0 < int(receipt) < int(ack) <= 86400:
        raise ValueError("请将实收和接手时限设为正整数秒，实收时限须更短，最长一天。")
    board = read("BOARD_URL")
    if board:
        try:
            address = parse.urlsplit(board)
            if (not re.fullmatch(r"https://[a-zA-Z0-9.:-]+/status", board)
                    or not address.hostname or address.port == 0):
                raise ValueError
        except ValueError:
            raise ValueError("监控入口须使用 HTTPS 的 /status 页面，不能携带账号、参数或片段。") from None
    return Config(primary, backup, frozenset(signals), int(receipt)*1000, int(ack)*1000, board)


def status(db, case=None):
    """Read-only operator status. Address, proof, recipient and credentials stay private."""
    sql = """SELECT incident AS "case",delivery,role,kind,status,reason,attempts,
             created AS createdAt,accepted AS acceptedAt,received AS receivedAt,
             receipt_due AS receiptDue,ack_due AS ackDue FROM duty_deliveries"""
    if case is not None:
        sql += " WHERE incident=?"
    rows = db.execute(sql + " ORDER BY rowid DESC LIMIT 100", (case,) if case is not None else ())
    return [dict(row) for row in rows]


def audit(db, delivery):
    rows = db.execute("SELECT * FROM duty_attempts WHERE delivery=? ORDER BY attempt", (delivery,))
    return [dict(r, evidence=json.loads(r["evidence"])) for r in rows]


def receive(db, delivery, digest, now):
    """Operator attestation for this exact delivery. Do not infer it from HTTP 200 or take()."""
    if not re.fullmatch("[0-9a-f]{64}", digest):
        raise ValueError("请提供该次设备实收凭据的 SHA-256 摘要。")
    with db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT * FROM duty_deliveries WHERE delivery=?", (delivery,)).fetchone()
        if not row or not row["accepted"] or row["accepted"] > now:
            raise ValueError("尚无本次投递的有效受理记录，请核对投递编号和两端时间。")
        if row["proof"] == digest:
            return
        if row["proof"] or db.execute("SELECT 1 FROM duty_deliveries WHERE proof=?", (digest,)).fetchone():
            raise ValueError("实收凭据与已有记录冲突，请核对设备、收件人及投递编号。")
        db.execute("""UPDATE duty_deliveries SET proof=?,received=?,status='received',
                      reason='已登记设备实收凭据' WHERE delivery=?""", (digest, now, delivery))


def _enqueue(db, case, role, kind, route, standby, decided, now, receipt_due=None, ack_due=None):
    db.execute("""INSERT INTO duty_deliveries
               (delivery,incident,role,kind,route,standby,decided,created,receipt_due,ack_due,status,reason,next_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,'pending','等待投递',?)
               ON CONFLICT(incident,role,kind) DO NOTHING""",
               (secrets.token_hex(12), case, role, kind, route, standby, decided, now, receipt_due, ack_due, now))


def check_loopback(config):
    for channel in (config.primary, config.backup):
        if parse.urlsplit(channel.host).hostname not in ("127.0.0.1", "::1"):
            raise ValueError("隔离演练只允许主备通道使用本机回环地址。")


def _environment(db):
    scope = db.execute("SELECT scope FROM settings").fetchone()[0].split(",")
    return "isolated" if "isolated" in scope else LIVE


def _schedule(db, config, routes, now):
    """One pair of destinations per case. Role changes must never redirect a recovery."""
    for row in db.execute("SELECT * FROM cases WHERE closed IS NULL AND owner IS NULL"):
        if (row["project"], row["signal"]) not in config.signals:
            continue
        card = json.loads(row["card"])
        if card.get("environment") != _environment(db):
            continue
        case = row["id"]
        primary = db.execute("""SELECT * FROM duty_deliveries
                              WHERE incident=? AND role='primary' AND kind='alert'""", (case,)).fetchone()
        if not primary:
            if card["state"] not in ("warn", "failed"):
                continue
            # A gap may predate the actionable finding. Do not charge that interval to the operator.
            decision = db.execute("""SELECT MIN(at) FROM events WHERE id=?
                                   AND kind IN ('opened','changed','escalated')
                                   AND json_extract(detail,'$.state') IN ('warn','failed')""", (case,)).fetchone()[0]
            decided = decision or now
            if decided <= now:
                _enqueue(db, case, "primary", "alert", routes["primary"], routes["backup"], decided,
                         now, decided + config.receipt_ms, decided + config.ack_ms)
            continue
        backup = db.execute("""SELECT * FROM duty_deliveries
                             WHERE incident=? AND role='backup' AND kind='alert'""", (case,)).fetchone()
        if backup:
            if now >= primary["ack_due"] and backup["status"] in ("received", "accepted"):
                message = ("已登记备班实收。" if backup["received"]
                           else "备班实收未证实。") + "已超接手时限，请核对最新处理进展。"
                if backup["reason"] != message:
                    db.execute("UPDATE duty_deliveries SET reason=? WHERE delivery=?",
                               (message, backup["delivery"]))
            continue
        if primary["status"] == "failed":
            reason = "主渠道投递失败"
        elif primary["accepted"] and not primary["received"] and now >= primary["receipt_due"]:
            reason = "主班设备实收超时"
        elif primary["accepted"] and now >= primary["ack_due"]:
            reason = "主班接手超时"
        else:
            continue
        _enqueue(db, case, "backup", "alert", primary["standby"], "", primary["decided"], now,
                 primary["receipt_due"], primary["ack_due"])
        if primary["status"] == "accepted" or primary["status"] == "received":
            db.execute("UPDATE duty_deliveries SET reason=? WHERE delivery=?",
                       (reason + "，已安排备班", primary["delivery"]))

    for row in db.execute("""SELECT d.* FROM duty_deliveries d JOIN cases c ON d.incident=c.id
                          WHERE d.kind='alert' AND d.status='received' AND c.closed IS NOT NULL
                          AND c.closed>d.decided AND c.closed<=? AND NOT EXISTS (
                            SELECT 1 FROM duty_deliveries r WHERE r.incident=d.incident
                            AND r.role=d.role AND r.kind='recovery')""", (now,)):
        _enqueue(db, row["incident"], row["role"], "recovery", row["route"], "", row["decided"], now)


def _claim(db, config, routes, now):
    # Never hold a transaction across HTTP. Reclaim an interrupted attempt with the same MAP identity.
    with db:
        db.execute("BEGIN IMMEDIATE")
        _schedule(db, config, routes, now)
        due = db.execute("""SELECT d.*, c.project,c.signal,c.owner,c.closed,c.card FROM duty_deliveries d
                          JOIN cases c ON c.id=d.incident WHERE d.status IN ('pending','sending') AND d.next_at<=?
                          ORDER BY d.next_at,d.rowid""", (now,)).fetchall()
        for row in due:
            delivery = row["delivery"]
            if row["status"] == "sending":
                db.execute("""UPDATE duty_attempts SET finished=?,evidence=json_set(evidence,'$.result','interrupted')
                              WHERE delivery=? AND attempt=? AND finished IS NULL""",
                           (now, delivery, row["attempts"]))
            card = json.loads(row["card"])
            reason = None
            if (row["project"], row["signal"]) not in config.signals or card.get("environment") != _environment(db):
                reason = "投递范围已变，请核对值班配置。"
            elif routes[row["role"]] != row["route"]:
                reason = "原投递目标与当前配置不一致，请人工核对原收件人。"
            elif row["kind"] == "alert":
                if row["closed"] or row["owner"]:
                    reason = "事件已关闭或有人接手，取消未发出的告警。"
                elif row["role"] == "primary" and not row["attempts"] and card["state"] not in ("warn", "failed"):
                    continue
            elif not row["closed"]:
                continue
            elif db.execute("""SELECT 1 FROM cases WHERE project=? AND signal=? AND opened>=? AND id!=?""",
                            (row["project"], row["signal"], row["closed"], row["incident"])).fetchone():
                reason = "同一目标已经出现新事件，停止补发历史恢复。"
            if reason or row["attempts"] >= MAX_ATTEMPTS:
                db.execute("UPDATE duty_deliveries SET status=?,reason=? WHERE delivery=?",
                           ("cancelled" if reason else "failed", reason or "投递多次中断，请人工复核。", delivery))
                continue
            attempt = row["attempts"] + 1
            db.execute("""UPDATE duty_deliveries SET status='sending',reason='投递中',attempts=?,next_at=?
                          WHERE delivery=?""", (attempt, now + LEASE, delivery))
            # An interrupted post may have reached MAP. A new level on the same incident can trigger
            # a second push. Keep the original allowlisted fields, even if the live signal changed.
            state = card["state"] if card["state"] in ("warn", "failed", "verifying") else "check"
            event = dict(state=state, probe=card.get("lane") == "probe")
            if card["environment"] == "isolated":
                event["isolated"] = True
            if attempt > 1:
                first = db.execute("SELECT evidence FROM duty_attempts WHERE delivery=? AND attempt=1",
                                   (delivery,)).fetchone()
                event = json.loads(first["evidence"]).get("event", event)
            evidence = dict(method="POST", path=PATH, service="MAP", project=row["project"],
                            role=row["role"], routeTag=row["route"][:16],
                            timeout=TIMEOUT, limit=LIMIT, result="sending", event=event)
            db.execute("INSERT INTO duty_attempts VALUES (?,?,?,NULL,?)",
                       (delivery, attempt, now, json.dumps(evidence)))
            return dict(row, attempts=attempt, snapshot=event), evidence
    return None


def _iso(at):
    return datetime.fromtimestamp(at / 1000, timezone.utc).isoformat(timespec="milliseconds")


def _payload(row, target, board):
    if "change" in row:
        name = "MAP" if row["project"] == MAP else "CDS"
        label = row["change"]
        return dict(source="system-alert", section="admin", targetUserId=target, title="正式 " + name + " · " + label,
                    message=f"{name} 正式环境{label}，记录 {row['delivery'][:12]}。请核对发布记录或进程启动时间。",
                    incidentId="change-" + row["delivery"], incidentState="unknown", requestOutcome="unknown",
                    evidenceRequestId=row["delivery"], occurrenceCount=1, firstOccurredAt=_iso(row["decided"]),
                    lastOccurredAt=_iso(row["decided"]), level="error" if row["failed"] else "info")
    recovered = row["kind"] == "recovery"
    card = row["snapshot"]
    feature = "MAP" if row["project"] == MAP else "CDS"
    if row["project"] == MAP and row["signal"].startswith("literary."):
        feature += " 文学创作"
        if card["probe"]:
            feature += "探针"
    stage = {"failed": "检查失败", "warn": "存在风险", "verifying": "恢复待确认"}.get(card["state"], "待复核")
    if recovered:
        stage, action = "已恢复", "原路径连续复测已通过，请核对处理结果。"
    else:
        role = "备班" if row["role"] == "backup" else "主班"
        action = f"请{role}在监控中心查看感知证据，核对影响并登记接手。"
    level = "error" if card["state"] == "failed" or row["role"] == "backup" else "warning"
    # Only allowlisted labels and the case reference leave the ledger.
    prefix = "隔离演练 " if card.get("isolated") else "正式 "
    body = dict(source="uptime-alert", section="admin", targetUserId=target, title=prefix + feature + stage,
                message=f"感知事件 {row['incident']}。{action}", incidentId="perception-" + row["incident"],
                incidentState="recovered" if recovered else "active", requestOutcome="unknown",
                evidenceRequestId=row["delivery"], occurrenceCount=1, firstOccurredAt=_iso(row["decided"]),
                lastOccurredAt=_iso(row["decided"]), level="success" if recovered else level)
    if recovered:
        body["recoveredAt"] = _iso(row["closed"])
    if board:
        if row["signal"].startswith("literary.") and re.fullmatch("[a-f0-9]{12}", row["incident"]):
            board += "?perception=" + row["incident"]
        body.update(actionUrl=board, actionLabel="查看感知证据", actionKind="open-url")
    return body


def _shape(doc, key, expected):
    """Retain structural evidence, never arbitrary response content."""
    if key not in doc:
        return "missing"
    value = doc[key]
    if value is None:
        return "null"
    if type(value) is not type(expected):
        return "type-" + type(value).__name__
    if not value:
        return "empty"
    if not value.strip():
        return "blank"
    return "match" if value == expected else f"mismatch-{len(value)}"


def _assess(body, evidence, raw, persist=None):
    try:
        result = json.loads(raw)
    except (ValueError, UnicodeError, RecursionError):
        result = None
    result = result if isinstance(result, dict) else {}
    err = result.get("error")
    err = err if isinstance(err, dict) else {}
    data = result.get("data")
    data = data if isinstance(data, dict) else {}
    notice = data.get("notification")
    notice = notice if isinstance(notice, dict) else {}
    # Mirror MAP AdminNotificationEventService.UpsertIncidentAsync for the ASCII identities allowed above.
    identity = [body["source"], body["targetUserId"], body["incidentId"]]
    key = sha256(json.dumps(identity, separators=(",", ":")).encode()).hexdigest()
    expected = dict(id="incident-" + key, key="admin-incident:" + key, level=body["level"],
                    source=body["source"], targetUserId=body["targetUserId"])
    fields = {name: _shape(notice, name, value) for name, value in expected.items()}
    code = err.get("code")
    message = err.get("message")
    reasons = ("无权创建管理员通知事件", "通知目标未获授权", "通知目标用户不存在或不可用",
               "通知正在更新", "通知缺少有效的发生时间或恢复证据", "通知事实状态无效")
    evidence.update(parsed=bool(result), success=result.get("success") if type(result.get("success")) is bool else None,
                    created=data.get("created") if type(data.get("created")) is bool else None,
                    errorCode=code if code in ("PERMISSION_DENIED", "INVALID_FORMAT", "UNAUTHORIZED") else None,
                    upstreamReason=next((s for s in reasons if type(message) is str and s in message), None),
                    fields=fields)
    for field in ("traceId", "requestId"):
        if type(err.get(field)) is str:
            evidence[field + "Sha256"] = sha256(err[field].encode()).hexdigest()
    if persist:
        persist()
    status_code = evidence["http"]
    if status_code in (401, 403) or evidence["errorCode"] in ("PERMISSION_DENIED", "UNAUTHORIZED"):
        return "denied"
    if status_code in (408, 429) or status_code >= 500:
        return "unavailable"
    if status_code != 200:
        return "rejected"
    if not result:
        return "format"
    if evidence["success"] is not True:
        return "rejected"
    if any(shape != "match" for shape in fields.values()):
        return "mismatch"
    return "accepted"


def _post(row, route, evidence, board, *, persist=None):
    body = _payload(row, route.target, board)
    req = request.Request(route.host + PATH, json.dumps(body, ensure_ascii=False).encode(), headers={
        "Authorization": "Bearer " + route.token, "Content-Type": "application/json",
        "Accept": "application/json", "Idempotency-Key": row["delivery"]})
    evidence.update(receivedResponse=False, bytesRead=0)
    deadline = time.monotonic() + TIMEOUT
    raw = bytearray()
    try:
        try:
            handlers = [NoRedirect()]
            if parse.urlsplit(route.host).hostname in ("127.0.0.1", "::1"):
                handlers.append(request.ProxyHandler({}))
            response = request.build_opener(*handlers).open(req, timeout=TIMEOUT)
        except error.HTTPError as exc:
            response = exc
        with response:
            content = response.headers.get_content_type()
            evidence.update(http=response.status, receivedResponse=True,
                            contentType=content if content in ("text/html", "text/plain", "application/json") else "other")
            while len(raw) <= LIMIT:
                if time.monotonic() >= deadline:
                    evidence["truncated"] = "timeout"
                    break
                chunk = response.read1(min(8192, LIMIT + 1 - len(raw)))
                if not chunk:
                    break
                raw.extend(chunk)
                evidence["bytesRead"] = len(raw)
            if len(raw) > LIMIT:
                evidence["truncated"] = "size"
            elif response.length and "truncated" not in evidence:
                evidence["truncated"] = "incomplete"
    except (OSError, ValueError, http.client.HTTPException) as exc:
        evidence["transport"] = type(exc).__name__
        if evidence["receivedResponse"]:
            evidence["truncated"] = "transport"
    if evidence["receivedResponse"]:
        evidence["responseSha256"] = sha256(raw).hexdigest()
    if "transport" in evidence or "truncated" in evidence:
        if persist:
            persist()
        return "format" if evidence.get("truncated") == "size" else "unavailable"
    return _assess(body, evidence, raw, persist)


_REASONS = dict(accepted="MAP 已受理，待核实设备实收。", denied="通知未获授权，请核对值班账号和权限。",
                rejected="通知请求被拒绝，请核对目标和通知配置。", unavailable="未确认受理，请核查通知服务和网络。",
                format="通知服务返回异常，请核对受理记录。", mismatch="缺少匹配的目标或事件回执，请核查投递记录。")


def _finish(db, row, evidence, result, now):
    success = result == "accepted"
    # Fail over immediately. Only retry a transient failure of the last route or a paired recovery.
    retry = result == "unavailable" and row["attempts"] < MAX_ATTEMPTS and (
        row["role"] == "backup" or row["kind"] == "recovery")
    state = "accepted" if success else "pending" if retry else "failed"
    reason = "通知服务暂不可用，等待重试。" if retry else _REASONS[result]
    evidence.update(result=result, action="retry" if retry else state)
    with db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("""UPDATE duty_attempts SET finished=?,evidence=?
                      WHERE delivery=? AND attempt=? AND finished IS NULL""",
                   (now, json.dumps(evidence, ensure_ascii=False), row["delivery"], row["attempts"]))
        db.execute("""UPDATE duty_deliveries SET status=?,reason=?,accepted=?,next_at=?
                      WHERE delivery=? AND attempts=? AND status='sending'""",
                   (state, reason, now if success else None, now + 2000 * row["attempts"],
                    row["delivery"], row["attempts"]))


def tick(db, config, now):
    """Use a separate SQLite connection on the delivery thread. No configuration means no sending."""
    if config is None:
        return 0
    if _environment(db) == "isolated":
        check_loopback(config)
    secret = receipts.key_for(db)
    routes = {role: receipts.route(secret, "duty", dict(channel=route.host, recipient=route.target))
              for role, route in (("primary", config.primary), ("backup", config.backup))}
    start = time.monotonic()
    count = 0
    for _ in range(4):
        claim = _claim(db, config, routes, now + int((time.monotonic() - start) * 1000))
        if not claim:
            break
        row, evidence = claim

        def persist():
            # Commit the redacted facts before interpreting the response. A reclaimed lease
            # cannot be overwritten by the old sender, even on a late timeout.
            with db:
                db.execute("""UPDATE duty_attempts SET evidence=?
                              WHERE delivery=? AND attempt=? AND finished IS NULL""",
                           (json.dumps(evidence, ensure_ascii=False), row["delivery"], row["attempts"]))

        result = _post(row, getattr(config, row["role"]), evidence, config.board, persist=persist)
        count += 1
        _finish(db, row, evidence, result, now + int((time.monotonic() - start) * 1000))
    return count
