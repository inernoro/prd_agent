"""Consume an opt-in MAP literary feed without mounting another service's disk."""
from contextlib import closing
from hashlib import sha256
import http.client
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import stat
import sys
import time
from urllib import error, parse, request
from uuid import uuid4

from . import literary, literary_audit as trace
from .literary_audit import audit
from .sources import MAP, NoRedirect, clock, origin

SCHEMA = trace.SCHEMA + """
CREATE TABLE IF NOT EXISTS literary_cursor (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), scope TEXT NOT NULL,
 generation TEXT NOT NULL, head INTEGER NOT NULL, dropped INTEGER NOT NULL);
"""
LIMIT = 2 * 1024 * 1024
READER_BUILD = sha256(Path(__file__).read_bytes() + Path(trace.__file__).read_bytes()).hexdigest()[:16]


def _valid_uuid(value):
    return isinstance(value, str) and re.fullmatch("[0-9a-f]{32}", value) and value != "0" * 32


class InvalidPage(ValueError):
    """Only these local, constant field names are recorded."""


def _check(condition, reason="credential"):
    if not condition:
        raise InvalidPage(reason)


def _credential(path, site, feed):
    # Read again on every request. The owner may rotate this file without restarting.
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        s = os.fstat(f.fileno())
        _check(stat.S_ISREG(s.st_mode) and not (s.st_mode & 0o077) and s.st_uid in (0, os.geteuid()))
        raw = f.read(16385)
    _check(len(raw) <= 16384)
    config = json.loads(raw)
    _check(isinstance(config, dict) and config.get("origin") == site and config.get("feedId") == feed)
    token = config.get("accessToken")
    _check(isinstance(token, str) and re.fullmatch(r"[A-Za-z0-9_.-]{20,12288}", token))
    return token, s.st_mtime_ns // 1_000_000


def _fetch(url, token, timeout, *, facts):
    req = request.Request(url, headers={"Accept": "application/json", "User-Agent": "perception/1",
                                       "Authorization": "Bearer " + token, "Cache-Control": "no-cache"})
    # Single HTTPS origin, no redirect and no credential fallback to the CDS key.
    deadline = time.monotonic() + timeout
    try:
        response = request.build_opener(NoRedirect()).open(req, timeout=timeout)
    except error.HTTPError as exc:
        response = exc
    with response:
        content = response.headers.get_content_type() if response.headers else None
        facts.update(receivedResponse=True, http=response.status,
                     contentType=content if content in ("application/json", "text/plain", "text/html") else "other")
        for header, key in (("X-Request-Id", "requestId"), ("X-Trace-Id", "traceId")):
            if response.headers and response.headers.get(header):
                facts[key + "HeaderSha256"] = trace.digest(response.headers[header])
        size = response.headers.get("Content-Length") if response.headers else None
        if size and re.fullmatch(r"[0-9]{1,16}", size):
            facts["declaredBytes"] = int(size)
        raw = bytearray()
        try:
            while len(raw) <= LIMIT:
                if time.monotonic() >= deadline:
                    raise TimeoutError
                chunk = response.read1(min(65536, LIMIT + 1 - len(raw)))
                if not chunk:
                    break
                raw.extend(chunk)
        except (OSError, http.client.HTTPException):
            facts["truncated"] = "transport"
            raise
        finally:
            facts.update(bytesRead=len(raw), responseSha256=sha256(raw).hexdigest())
        if len(raw) > LIMIT:
            facts["truncated"] = "size"
            raise InvalidPage("size")
        if facts.get("declaredBytes", len(raw)) != len(raw):
            facts["truncated"] = "incomplete"
            raise InvalidPage("incomplete")
        _check(content == "application/json", "content_type")
        try:
            return json.loads(raw)
        except (ValueError, UnicodeError, RecursionError):
            raise InvalidPage("json") from None


def _decode(doc, feed, previous, now):
    _check(isinstance(doc, dict) and doc.get("success") is True and doc.get("error") is None, "envelope")
    data = doc.get("data")
    _check(isinstance(data, dict), "data")
    _check(data.get("feedId") == feed, "feedId")
    _check(_valid_uuid(data.get("generation")), "generation")
    for k in ("at", "floor", "head", "dropped"):
        _check(type(data.get(k)) is int and 0 <= data[k] < 2**63, k)
    at, floor, head, dropped = (data[k] for k in ("at", "floor", "head", "dropped"))
    _check(-5000 <= now - at <= 30000, "timestamp")
    _check(0 <= head - floor <= 4096, "range")
    generation, after, losses = previous
    same = generation == data["generation"]
    _check(not same or (after <= head and losses <= dropped), "rewind")
    start = max(floor, after) if same else floor
    gap = (bool(generation) and not same) or (after < floor if same else floor > 0) or (
        losses != dropped if same else dropped > 0)
    rows = data.get("events")
    _check(isinstance(rows, list), "events")
    _check(len(rows) == head - start, "event_count")
    try:
        events = [literary.parse(json.dumps(x, allow_nan=False), now) for x in rows]
    except (ValueError, KeyError, TypeError, RecursionError, OverflowError):
        raise InvalidPage("event") from None
    _check(all(e[3] <= at + 5000 and e[3] >= at - literary.WINDOW for e in events), "event_time")
    return events, (data["generation"], head, dropped), gap


class Reader:
    def __init__(self, db, site, feed, path):
        self.db, self.site, self.feed, self.path = db, site, feed, path
        self.ledger = Path(db.execute("PRAGMA database_list").fetchone()[2])
        self.scope = sha256((site + "\n" + feed).encode()).hexdigest()
        self.instance = uuid4().hex[:16]
        self._delay = 1

    def next_delay(self, outcome, timeout):
        # Back off a rejected or unavailable endpoint. Keep the 45s freshness budget.
        if outcome in ("ok", "partial"):
            self._delay = 1
        else:
            self._delay = min(self._delay * 2, 30, 42 - timeout)
        return self._delay

    def cursor(self):
        # Only the main thread owns the cursor. The reader writes audit facts on its own connection.
        return tuple(self.db.execute("SELECT generation,head,dropped FROM literary_cursor").fetchone())

    def read(self, previous, timeout, once=False):
        started = clock()
        record = dict(source="literary", started=started, outcome="invalid", data=None, before=previous)
        try:
            token, configured_at = _credential(self.path, self.site, self.feed)
        except (OSError, ValueError, TypeError, RecursionError):
            return dict(record, at=clock(), issue="access")
        generation, after, _ = previous
        query = {"wait": 0 if once else max(0, min(8, timeout - 2))}
        if generation:
            query.update(generation=generation, after=after)
        url = self.site + trace.PATH + "?" + parse.urlencode(query)
        try:
            with closing(trace.connect(self.ledger)) as db:
                attempt, facts = trace.begin(db, started, self.scope, previous, query["wait"], timeout, LIMIT,
                                             configured_at, self.instance, READER_BUILD)
                record["attemptId"] = attempt
                return self._request(db, record, facts, url, token, timeout)
        except sqlite3.Error:
            print("文学创作信号审计写入失败，未推进采集位置。请检查独立账本。", file=sys.stderr)
            return dict(record, at=clock(), issue="audit")

    def _request(self, db, record, facts, url, token, timeout):
        start = time.monotonic()
        attempt = record["attemptId"]
        facts.update(receivedResponse=False, bytesRead=0)
        try:
            payload = _fetch(url, token, timeout, facts=facts)
            trace.snapshot(facts, payload, self.feed, _valid_uuid)
            trace.persist(db, attempt, "response", facts, clock(), start)
            _check(facts.get("http") == 200, "http")
            events, cursor, gap = _decode(payload, self.feed, record["before"], clock())
        except InvalidPage as exc:
            facts["failure"] = exc.args[0]
        except error.HTTPError as exc:
            facts.update(receivedResponse=True, http=exc.code, failure="http")
            exc.close()
        except (TimeoutError, socket.timeout):
            facts["failure"] = "timeout"
        except (error.URLError, OSError, http.client.HTTPException, ValueError, TypeError, RecursionError) as exc:
            facts["failure"] = "timeout" if isinstance(getattr(exc, "reason", None), TimeoutError) else "transport"
        else:
            facts.update(eventCount=len(events), gap=gap)
            trace.persist(db, attempt, "validated", facts, clock(), start)
            page = dict(record, at=clock(), outcome="partial" if gap else "ok", events=events, cursor=cursor,
                        data=dict(count=len(events), rejected=0))
            if gap:
                page["issue"] = "loss"
            return page
        trace.persist(db, attempt, "failed", facts, clock(), start)
        if facts["failure"] == "timeout":
            return dict(record, at=clock(), outcome="timeout")
        return dict(record, at=clock(), issue="access" if facts.get("http") in (401, 403) else "endpoint")


def bind(db, projects):
    if MAP not in projects:
        return None
    site, feed, path = (os.getenv("PERCEPTION_LITERARY_" + name, "")
                        for name in ("ORIGIN", "FEED_ID", "TOKEN_FILE"))
    prior = db.execute("SELECT scope FROM literary_cursor").fetchone()
    if not (site or feed or path):
        if prior:
            raise ValueError("此状态目录已绑定远端文学创作信号源，不能静默改用目录。")
        return None
    if os.getenv("PERCEPTION_LITERARY_DIR"):
        raise ValueError("同一个感知进程只能选择目录或只读接口中的一种。")
    try:
        site = origin(site)
        _check(site.startswith("https://") and _valid_uuid(feed) and Path(path).is_absolute())
    except ValueError:
        raise ValueError("请核对文学创作 HTTPS 站点、来源编号和凭据文件的绝对路径。") from None
    scope = sha256((site + "\n" + feed).encode()).hexdigest()
    with db:
        db.execute("BEGIN IMMEDIATE")
        prior = db.execute("SELECT scope FROM literary_cursor").fetchone()
        if prior is None:
            if (db.execute("SELECT 1 FROM samples WHERE source='literary' LIMIT 1").fetchone()
                    or db.execute("SELECT 1 FROM literary_events LIMIT 1").fetchone()):
                raise ValueError("请为文学创作只读接口使用独立的状态目录。")
            db.execute("INSERT INTO literary_cursor VALUES (1,?,'',0,0)", (scope,))
        elif prior[0] != scope:
            raise ValueError("文学创作信号源已变更，请使用独立的状态目录。")
    return Reader(db, site, feed, path)


def advance(db, record):
    # A concurrent check must not rewind a cursor advanced by the running watcher.
    if "cursor" not in record:
        if "before" not in record:
            return True
        current = db.execute("SELECT generation,head,dropped FROM literary_cursor").fetchone()
        return current is not None and tuple(current) == record["before"]
    updated = db.execute("""UPDATE literary_cursor SET generation=?,head=?,dropped=?
                            WHERE singleton=1 AND generation=? AND head=? AND dropped=?""",
                         (*record["cursor"], *record["before"]))
    return updated.rowcount == 1
