"""Measure draft snapshots on a disposable Git fixture. No service or model needed.

Run from the sidecar checkout before and after a change:
    python tests/measure_project_drafts.py before.jsonl
    python tests/measure_project_drafts.py after.jsonl --baseline before.jsonl
The output contains timings and hashes only. Keep both files outside the checkout.
"""

import argparse
import asyncio
import datetime
import hashlib
import json
import math
import os
from pathlib import Path
import random
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import project_drafts  # noqa: E402

COUNTS = (1, 6, 12)
ROUNDS = 50


def git(path, *args):
    env = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1",
           "GIT_AUTHOR_DATE": "2026-12-29T00:00:00Z", "GIT_COMMITTER_DATE": "2026-12-29T00:00:00Z"}
    subprocess.run(["git", *args], cwd=path, env=env, capture_output=True, check=True)


def fixture(root, count):
    path = root / str(count)
    (path / "course").mkdir(parents=True)
    git(path, "init", "--quiet", "--initial-branch=main")
    for number in range(count):
        source = path / "course" / f"{number:02}.md"
        body = "".join(f"第{j}行 课程 {number} 练习部分页面的讲解，代码有空格和换行。\n" for j in range(164))
        source.write_text(f"# 练习册 {number}\n" + body, encoding="utf-8")
    git(path, "add", "course")
    git(path, "-c", "user.name=Measurement", "-c", "user.email=measurement@example.invalid",
        "commit", "--quiet", "-m", "准备固定对照材料")
    for source in (path / "course").iterdir():
        body = source.read_text(encoding="utf-8").replace("第53行", "已修改一处 第53行")
        source.write_text(body, encoding="utf-8")
    return path


async def collect(root, out):
    paths = {n: fixture(root, n) for n in COUNTS}
    module = hashlib.sha256(Path(project_drafts.__file__).read_bytes()).hexdigest()
    order = list(COUNTS)
    randomizer = random.Random(4645)
    calls = 0

    def observe(event, args):
        nonlocal calls
        if event == "subprocess.Popen" and args[0] == "git":
            calls += 1

    sys.addaudithook(observe)
    for i in range(-2, ROUNDS + 1):
        randomizer.shuffle(order)
        for n in order:
            calls = 0
            start = time.perf_counter_ns()
            result = await project_drafts.snapshot(paths[n])
            elapsed = (time.perf_counter_ns() - start) / 1e6
            if len(result["files"]) != n:
                raise ValueError("草稿文件数量不一致")
            data = json.dumps(result, sort_keys=True, ensure_ascii=False).encode()
            row = dict(utc=datetime.datetime.now(datetime.timezone.utc).isoformat(), module=module,
                       round=i, files=n, latency_ms=round(elapsed, 4), git=calls, bytes=len(data),
                       sha256=hashlib.sha256(data).hexdigest())
            print(json.dumps(row), file=out, flush=True)


def summarize(file):
    rows = [json.loads(line) for line in file.read_text(encoding="utf-8").splitlines()]
    if len(rows) != len(COUNTS) * (ROUNDS + 3) or len({r["module"] for r in rows}) != 1:
        raise ValueError("样本缺失或混用了多个版本")
    metrics = {}
    for n in COUNTS:
        data = [row for row in rows if row["files"] == n]
        if [row["round"] for row in data] != list(range(-2, ROUNDS + 1)) or len({r["sha256"] for r in data}) != 1:
            raise ValueError("样本轮次或草稿内容不一致")
        times = sorted(row["latency_ms"] for row in data if row["round"] > 0)
        metrics[n] = (data[0]["sha256"], times[math.ceil(ROUNDS * 0.95) - 1])
        print(file.name, n, "files", "p50 / p95 ms", times[math.ceil(ROUNDS * 0.5) - 1],
              metrics[n][1], "git calls", sorted({row["git"] for row in data}))
    return metrics


def compare(before, after):
    for n in COUNTS:
        old_hash, old = before[n]
        new_hash, new = after[n]
        if new_hash != old_hash:
            raise ValueError(f"{n} 份文件的返回值与基线不同，不能比较性能")
        limit = old + max(10.0, old * 0.1) if n == 1 else old * 0.8
        if new > limit:
            raise ValueError(f"{n} 份文件的 P95 未达到预先设定的目标")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--baseline", type=Path)
    args = parser.parse_args()
    baseline = summarize(args.baseline) if args.baseline else None
    with tempfile.TemporaryDirectory() as temp, args.output.open("x", encoding="utf-8") as out:
        asyncio.run(collect(Path(temp).resolve(), out))
    after = summarize(args.output)
    if baseline:
        compare(baseline, after)
