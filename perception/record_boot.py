"""ExecStartPost for a MAP production systemd service. Never send or restart anything."""

import hashlib
import json
import os
from pathlib import Path
import re
import stat

from .sources import clock, MAP


def append(root, invocation):
    if (not root.is_absolute() or root.is_symlink() or not root.is_dir()
            or root.stat().st_mode & 0o022 or not re.fullmatch("[0-9a-f]{32}", invocation)):
        raise ValueError("需要 MAP 正式服务本次启动标识与专属日志目录。")
    key = hashlib.sha256(invocation.encode()).hexdigest()
    content = json.dumps(dict(project=MAP, kind="process.start", run=key, at=clock())).encode()+b"\n"
    file = root / "map-changes.jsonl"
    if os.path.lexists(file):
        info = file.lstat()
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("进程启动记录只允许写入普通文件。")
        if info.st_size >= 512 * 1024:
            file.replace(root / "map-changes.jsonl.1")
    flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(file, flags, 0o640), "ab") as stream:
        stream.write(content)
        stream.flush()
        os.fsync(stream.fileno())


if __name__ == "__main__":
    append(Path(os.environ["MAP_PERCEPTION_CHANGES_DIR"]), os.environ["INVOCATION_ID"])
