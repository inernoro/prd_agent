"""Consume an opt-in MAP literary feed without mounting another service's disk."""
from hashlib import sha256
import http.client
import json
import os
from pathlib import Path
import re
import socket
import stat
from urllib import error, parse, request

from . import literary
from .sources import MAP, NoRedirect, clock, origin

SCHEMA = """
CREATE TABLE IF NOT EXISTS literary_cursor (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), scope TEXT NOT NULL,
 generation TEXT NOT NULL, head INTEGER NOT NULL, dropped INTEGER NOT NULL);
"""
LIMIT = 2 * 1024 * 1024


def _valid_uuid(value):
    return isinstance(value, str) and re.fullmatch("[0-9a-f]{32}", value) and value != "0" * 32


def _check(condition):
    if not condition:
        raise ValueError("文学创作信号不符合约定。")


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
    return token


def _fetch(url, token, timeout):
    req = request.Request(url, headers={"Accept": "application/json", "User-Agent": "perception/1",
                                       "Authorization": "Bearer " + token, "Cache-Control": "no-cache"})
    # Single HTTPS origin, no redirect and no credential fallback to the CDS key.
    with request.build_opener(NoRedirect()).open(req, timeout=timeout) as response:
        _check(response.status == 200 and response.headers.get_content_type() == "application/json")
        raw = response.read(LIMIT + 1)
        _check(len(raw) <= LIMIT)
        return json.loads(raw)


def _decode(doc, feed, previous, now):
    _check(isinstance(doc, dict) and doc.get("success") is True and doc.get("error") is None)
    data = doc["data"]
    _check(isinstance(data, dict) and data["feedId"] == feed and _valid_uuid(data["generation"]))
    at, floor, head, dropped = (data[k] for k in ("at", "floor", "head", "dropped"))
    _check(all(type(v) is int and 0 <= v < 2**63 for v in (at, floor, head, dropped)))
    _check(-5000 <= now - at <= 30000 and 0 <= head - floor <= 4096)
    generation, after, losses = previous
    same = generation == data["generation"]
    _check(not same or (after <= head and losses <= dropped))
    start = max(floor, after) if same else floor
    gap = (bool(generation) and not same) or (after < floor if same else floor > 0) or (
        losses != dropped if same else dropped > 0)
    rows = data["events"]
    _check(isinstance(rows, list) and len(rows) == head - start)
    events = [literary.parse(json.dumps(x, allow_nan=False), now) for x in rows]
    _check(all(e[3] <= at + 5000 and e[3] >= at - literary.WINDOW for e in events))
    return events, (data["generation"], head, dropped), gap


class Reader:
    def __init__(self, db, site, feed, path):
        self.db, self.site, self.feed, self.path = db, site, feed, path
        self._delay = 1

    def next_delay(self, outcome, timeout):
        # Back off a rejected or unavailable endpoint. Keep the 45s freshness budget.
        if outcome in ("ok", "partial"):
            self._delay = 1
        else:
            self._delay = min(self._delay * 2, 30, 42 - timeout)
        return self._delay

    def cursor(self):
        # Only the main thread owns SQLite. The background thread receives a copy.
        return tuple(self.db.execute("SELECT generation,head,dropped FROM literary_cursor").fetchone())

    def read(self, previous, timeout, once=False):
        started = clock()
        record = dict(source="literary", started=started, outcome="invalid", data=None, before=previous)
        issue = "access"
        try:
            token = _credential(self.path, self.site, self.feed)
            issue = "endpoint"
            generation, after, _ = previous
            query = {"wait": 0 if once else max(0, min(8, timeout - 2))}
            if generation:
                query.update(generation=generation, after=after)
            url = self.site + "/api/logs/literary-signals?" + parse.urlencode(query)
            payload = _fetch(url, token, timeout)
            events, cursor, gap = _decode(payload, self.feed, previous, clock())
            record.update(outcome="partial" if gap else "ok", events=events, cursor=cursor,
                          data=dict(count=len(events), rejected=0))
            if gap:
                record["issue"] = "loss"
        except error.HTTPError as exc:
            if exc.code in (401, 403):
                issue = "access"
            exc.close()
        except (TimeoutError, socket.timeout):
            record["outcome"] = "timeout"
        except (error.URLError, ValueError, OSError, TypeError, KeyError, OverflowError,
                http.client.HTTPException, RecursionError):
            pass
        if record["outcome"] == "invalid":
            record["issue"] = issue
        return dict(record, at=clock())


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
