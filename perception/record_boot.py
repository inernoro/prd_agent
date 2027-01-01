"""ExecStartPost for a MAP production systemd service. Never send or restart anything."""

import hashlib
import json
import os
from pathlib import Path
import re
import stat

from .sources import clock, MAP


def repair_tail(root, file):
    """Keep the one-writer boot journal readable without guessing an interrupted boot."""
    try:
        info = file.lstat()
    except FileNotFoundError:
        return 0
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("进程启动记录只允许写入独占的普通文件。")
    flags = os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(file, os.O_RDWR | flags), "r+b") as journal:
        size = journal.seek(0, os.SEEK_END)
        journal.seek(max(0, size - 513))
        tail = journal.read(513).rsplit(b"\n", 1)[-1]
        if not tail:
            return size
        if len(tail) > 512:
            raise ValueError("进程启动记录超过单行上限。")
        try:
            json.loads(tail)
        except (json.JSONDecodeError, UnicodeError):
            marker = root / "map-changes.jsonl.incomplete"
            mode = os.O_WRONLY | os.O_CREAT | os.O_APPEND | flags
            with os.fdopen(os.open(marker, mode, 0o600), "ab") as out:
                info = os.fstat(out.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise ValueError("进程启动记录的缺口标记不可写。")
                if info.st_size < 64 * 1024:
                    gap = dict(at=clock(), history=file.suffix == ".1", bytes=len(tail),
                               sha256=hashlib.sha256(tail).hexdigest())
                    out.write(json.dumps(gap).encode() + b"\n")
                    out.flush()
                os.fsync(out.fileno())
            directory = os.open(root, os.O_RDONLY | os.O_DIRECTORY | flags)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
            journal.truncate(size - len(tail))
        else:
            journal.write(b"\n")
            journal.flush()
        os.fsync(journal.fileno())
        return journal.seek(0, os.SEEK_END)


def append(root, invocation):
    if (not root.is_absolute() or root.is_symlink() or not root.is_dir()
            or root.stat().st_mode & 0o022 or not re.fullmatch("[0-9a-f]{32}", invocation)):
        raise ValueError("需要 MAP 正式服务本次启动标识与专属日志目录。")
    key = hashlib.sha256(invocation.encode()).hexdigest()
    content = json.dumps(dict(project=MAP, kind="process.start", run=key, at=clock())).encode()+b"\n"
    file = root / "map-changes.jsonl"
    history = root / "map-changes.jsonl.1"
    repair_tail(root, history)
    if repair_tail(root, file) >= 512 * 1024:
        file.replace(history)
    flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(file, flags, 0o640), "ab") as stream:
        stream.write(content)
        stream.flush()
        os.fsync(stream.fileno())


if __name__ == "__main__":
    append(Path(os.environ["MAP_PERCEPTION_CHANGES_DIR"]), os.environ["INVOCATION_ID"])
