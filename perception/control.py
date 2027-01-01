"""Optional, private same-host channel for authenticated CDS operators."""

from contextlib import closing, contextmanager
import json
import os
from pathlib import Path
import re
import socket
import socketserver
import stat
import threading

from . import changes, duty, ledger
from .sources import clock


def operate(db, doc):
    if not isinstance(doc, dict) or doc.keys() != {"case", "actor", "operation", "observedAt"}:
        return "invalid"
    cid, actor, op, seen = (doc[k] for k in ("case", "actor", "operation", "observedAt"))
    if not (isinstance(cid, str) and re.fullmatch("[a-f0-9]{12}", cid)
            and isinstance(actor, str) and re.fullmatch("cds[.][a-f0-9]{32}", actor)
            and op in ("business", "monitor", "verify", "investigated", "incomplete")
            and type(seen) is int and seen >= 0):
        return "invalid"
    now = clock()
    try:
        if op in ("business", "monitor", "verify"):
            ledger._receipt(db, cid, actor, now, work=op, expected=seen)
        else:
            ledger._receipt(db, cid, actor, now, result=op, expected=seen)
        return "recorded"
    except ValueError:
        return "conflict"


def _bind(path, handler):
    if not path.is_absolute() or not path.parent.is_dir() or path.parent.is_symlink():
        raise ValueError("请先为值班接口准备独立的私有目录。")
    directory = path.parent.stat()
    if directory.st_uid != os.getuid() or directory.st_mode & 0o077:
        raise ValueError("值班接口目录须由运行用户独占，权限设为 0700。")
    if os.path.lexists(path):
        entry = path.lstat()
        if not stat.S_ISSOCK(entry.st_mode) or entry.st_uid != os.getuid():
            raise ValueError("值班接口路径被其他文件占用。")
        with socket.socket(socket.AF_UNIX) as check:
            check.settimeout(1)
            try:
                check.connect(str(path))
            except ConnectionRefusedError:
                if path.lstat().st_ino != entry.st_ino:
                    raise ValueError("值班接口已发生变化，请复查。")
                path.unlink()
            else:
                raise ValueError("值班接口已由其他进程使用。")
    server = socketserver.UnixStreamServer(str(path), handler)
    path.chmod(0o600)
    return server


@contextmanager
def workers(path, projects, options):
    """Use independent connections. A slow notification must not delay observation."""
    server = None
    stop = threading.Event()
    threads = []
    config = duty.configure() if getattr(options, "duty", False) else None
    if config and "isolated" in projects:
        duty.check_loopback(config)

    def watch_changes(inputs):
        with closing(ledger.open_db(path, projects)) as db:
            while not stop.is_set():
                changes.import_changes(db, inputs, projects, config, clock())
                changes.send_one(db, config, clock())
                stop.wait(3)

    def dispatch():
        with closing(ledger.open_db(path, projects)) as db:
            while not stop.is_set():
                changed = db.total_changes
                duty.tick(db, config, clock())
                if changed != db.total_changes:
                    ledger.refresh_delivery(db, path)
                stop.wait(1)

    class Handler(socketserver.StreamRequestHandler):
        timeout = 2

        def handle(self):
            try:
                raw = self.rfile.readline(1025)
                if not raw.endswith(b"\n") or len(raw) > 1024:
                    return
                doc = json.loads(raw)
                with closing(ledger.open_db(path, projects)) as db:
                    result = operate(db, doc)
            except (ValueError, RecursionError):
                result = "invalid"
            self.wfile.write((result+"\n").encode())

    def start(fn):
        worker = threading.Thread(target=fn, daemon=True)
        worker.start()
        threads.append(worker)

    try:
        if options.control_socket:
            target = Path(options.control_socket)
            if target.parent.resolve().is_relative_to(path.resolve()):
                raise ValueError("请为值班接口单独挂载目录，不可共用账本或摘要目录。")
            server = _bind(target, Handler)
            inode = target.lstat().st_ino
            start(lambda: server.serve_forever(poll_interval=0.2))
        if not getattr(options, "literary_only", False) and not getattr(options, "admission_only", False):
            inputs = {name: os.environ[key] for name in ("cds", "map")
                      if os.getenv(key := "PERCEPTION_" + name.upper() + "_CHANGES_DIR")}
            if inputs:
                start(lambda: watch_changes(inputs))
        if config:
            start(dispatch)
        yield threads
    finally:
        stop.set()
        if server:
            server.shutdown()
            server.server_close()
            if os.path.lexists(target) and target.lstat().st_ino == inode:
                target.unlink()
        for thread in threads:
            thread.join(timeout=6)
