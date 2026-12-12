#!/usr/bin/env python3
"""发布时的 MongoDB 索引步骤：先建索引、再切代码。

    python3 scripts/release-mongo-indexes.py check  [--evidence <path>]
    python3 scripts/release-mongo-indexes.py apply  [--evidence <path>]

check  只读：用本次发布提交里的 scripts/mongodb-indexes.js 比对目标库，列出待建索引、给唯一索引查重。
       失败（退出码 1）的情形：连不上库；「必需」索引缺失且不能直接建；唯一索引有重复数据 / 查重失败 / 与现有索引冲突。
apply  由 exec_dep.sh 在切换代码前调用：先做一遍 check，有拦截项就在切代码前终止发布；
       然后逐条建缺失索引。唯一索引或必需索引建失败 -> 终止发布（此时还没切代码，线上不受影响）；
       普通索引建失败 -> 只告警，发布继续。回滚不删索引（多一条索引不影响旧代码）。

连接：默认沿用目标机上应用已经在用的 Mongo 连接（运行中 api 容器的 MongoDB__ConnectionString /
MongoDB__DatabaseName）；配置了 MAP_INDEX_MONGO_USER / MAP_INDEX_MONGO_PASSWORD 时优先用这个专用受限账号。
输出只写明用的是哪一种连接，从不打印连接串或口令；口令经 stdin 交给 mongosh，不进 argv。

必需索引：scripts/mongodb-indexes.required.json 里登记的 "集合.索引名"。
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import subprocess
import sys
import urllib.parse
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

ROOT = Path(__file__).resolve().parent.parent
CATALOG = ROOT / "scripts" / "mongodb-indexes.js"
REQUIRED = ROOT / "scripts" / "mongodb-indexes.required.json"
PLAN_LIB = ROOT / "scripts" / "lib" / "mongo-index-plan.js"

LARGE_DOCS = 1_000_000
MEDIUM_DOCS = 100_000
# 粗估：在线建索引约每秒处理 2 万条文档（实际取决于磁盘与字段大小），只用于提示量级。
DOCS_PER_SECOND = 20_000

Runner = Callable[[list[str], str, int], "subprocess.CompletedProcess[str]"]


def default_runner(argv: list[str], stdin: str, timeout: int) -> "subprocess.CompletedProcess[str]":
    return subprocess.run(argv, input=stdin, capture_output=True, text=True, timeout=timeout, check=False)


# ───────────────────────── 连接 ─────────────────────────

@dataclass
class Connection:
    container: str
    host: str
    db: str
    user: str = ""
    password: str = field(default="", repr=False)
    auth_db: str = "admin"
    label: str = ""

    def mongosh_args(self) -> list[str]:
        args = [f"mongodb://{self.host}/{self.db}", "--quiet"]
        if self.user:
            args += ["-u", self.user, "--authenticationDatabase", self.auth_db]
        return args

    def stdin_prefix(self) -> str:
        return f"{self.password}\n" if self.user else ""

    def password_args(self) -> list[str]:
        return ["--password"] if self.user else []


def _api_container_env(run: Runner) -> dict[str, str] | None:
    service = os.environ.get("PRD_AGENT_API_SERVICE", "api")
    ps = run(["docker", "ps", "-q", "--filter", f"label=com.docker.compose.service={service}"], "", 20)
    cid = (ps.stdout or "").split()[:1]
    if ps.returncode != 0 or not cid:
        return None
    ins = run(["docker", "inspect", "-f", "{{json .Config.Env}}", cid[0]], "", 20)
    if ins.returncode != 0:
        return None
    env: dict[str, str] = {}
    for item in json.loads(ins.stdout.strip() or "[]"):
        key, _, value = item.partition("=")
        env[key] = value
    return env


def resolve_connection(env: dict[str, str], run: Runner) -> Connection:
    container = env.get("PRD_AGENT_MONGO_CONTAINER", "prdagent-mongodb")
    app_env = _api_container_env(run) or {}
    uri = app_env.get("MongoDB__ConnectionString", "")
    source = "运行中 api 容器的 MongoDB__ConnectionString"
    if not uri:
        uri = "mongodb://mongodb:27017"
        source = "docker-compose.yml 的默认连接（未找到运行中的 api 容器）"
    db = env.get("MAP_INDEX_MONGO_DB") or app_env.get("MongoDB__DatabaseName") or "prdagent"
    parsed = urllib.parse.urlsplit(uri)
    host = parsed.hostname or "mongodb"
    port = parsed.port or 27017
    query = dict(urllib.parse.parse_qsl(parsed.query))
    conn = Connection(container=container, host=f"{host}:{port}", db=db)
    if env.get("MAP_INDEX_MONGO_USER"):
        conn.user = env["MAP_INDEX_MONGO_USER"]
        conn.password = env.get("MAP_INDEX_MONGO_PASSWORD", "")
        conn.auth_db = env.get("MAP_INDEX_MONGO_AUTH_DB", "admin")
        conn.label = f"专用受限账号 MAP_INDEX_MONGO_USER（库 {db}）"
    elif parsed.username:
        conn.user = urllib.parse.unquote(parsed.username)
        conn.password = urllib.parse.unquote(parsed.password or "")
        conn.auth_db = query.get("authSource", "admin")
        conn.label = f"应用连接：{source}，带认证（库 {db}）"
    else:
        conn.label = f"应用连接：{source}，无认证（库 {db}）"
    return conn


# ───────────────────────── 比对 ─────────────────────────

def build_plan_script(catalog_source: str, lib_source: str) -> str:
    return "\n".join([
        lib_source,
        "const __rmiCatalog = { indexes: [], otherSteps: [], error: null };",
        "try {",
        "  (function (db) {",
        catalog_source,
        "  })(__rmiMakeFakeDb(__rmiCatalog));",
        "} catch (e) { __rmiCatalog.error = String((e && e.message) || e).slice(0, 500); }",
        "let __rmiReplicaSet = null;",
        "try { const h = db.hello(); __rmiReplicaSet = h.setName || null; } catch (e) { __rmiReplicaSet = null; }",
        "let __rmiVersion = null;",
        "try { __rmiVersion = db.version(); } catch (e) { __rmiVersion = null; }",
        'print("RMI_PLAN " + JSON.stringify({ dbName: db.getName(), serverVersion: __rmiVersion,',
        "  replicaSet: __rmiReplicaSet, catalogError: __rmiCatalog.error, otherSteps: __rmiCatalog.otherSteps,",
        "  items: __rmiInspect(db, __rmiCatalog.indexes) }));",
    ])


def build_apply_eval(item: dict) -> str:
    return "\n".join([
        "try {",
        f"  const r = db.getCollection({json.dumps(item['collection'])}).createIndex({json.dumps(item['keys'])}, {json.dumps(item['options'])});",
        '  print("RMI_DONE " + JSON.stringify(r));',
        '} catch (e) { print("RMI_FAIL " + JSON.stringify(String((e && e.message) || e).slice(0, 500))); }',
    ])


def run_mongosh(conn: Connection, extra: list[str], run: Runner, timeout: int) -> "subprocess.CompletedProcess[str]":
    argv = ["docker", "exec", "-i", conn.container, "mongosh", *conn.mongosh_args(), *extra, *conn.password_args()]
    return run(argv, conn.stdin_prefix(), timeout)


def mask(text: str, conn: Connection) -> str:
    out = text or ""
    if conn.password and len(conn.password) >= 3:
        out = out.replace(conn.password, "******")
    return out


def last_lines(text: str, n: int = 3) -> str:
    lines = [l.strip() for l in (text or "").splitlines() if l.strip()]
    return " ".join(lines[-n:])[:400]


class PlanError(Exception):
    pass


def fetch_plan(conn: Connection, run: Runner) -> dict:
    script = build_plan_script(CATALOG.read_text(encoding="utf-8"), PLAN_LIB.read_text(encoding="utf-8"))
    tmp = f"/tmp/release-index-plan-{uuid.uuid4().hex[:8]}.js"
    put = run(["docker", "exec", "-i", conn.container, "sh", "-c", f"cat > {tmp}"], script, 30)
    if put.returncode != 0:
        raise PlanError(f"没能把比对脚本放进 Mongo 容器 {conn.container}：{last_lines(put.stderr or put.stdout)}")
    try:
        r = run_mongosh(conn, [tmp], run, 900)
    finally:
        run(["docker", "exec", conn.container, "rm", "-f", tmp], "", 15)
    line = next((l for l in reversed((r.stdout or "").splitlines()) if l.startswith("RMI_PLAN ")), None)
    if line is None:
        raise PlanError(f"连不上库或比对失败：{mask(last_lines(r.stderr or r.stdout), conn) or f'mongosh 退出码 {r.returncode}'}")
    return json.loads(line[len("RMI_PLAN "):])


# ───────────────────────── 判定（纯函数） ─────────────────────────

def load_required() -> set[str]:
    if not REQUIRED.exists():
        return set()
    data = json.loads(REQUIRED.read_text(encoding="utf-8"))
    return {str(x) for x in data.get("required", [])}


def estimate(item: dict) -> str:
    if not item.get("collectionExists"):
        return "集合还不存在，即时完成"
    docs = int(item.get("docCount") or 0)
    seconds = max(1, docs // DOCS_PER_SECOND)
    eta = f"约 {seconds} 秒" if seconds < 90 else f"约 {round(seconds / 60)} 分钟"
    if docs >= LARGE_DOCS:
        return f"大表 {docs:,} 条，粗估{eta}，期间占用 IO / CPU"
    if docs >= MEDIUM_DOCS:
        return f"{docs:,} 条，粗估{eta}"
    return f"{docs:,} 条，几秒内完成"


def judge(plan: dict, required: set[str]) -> dict:
    pending, blocking, warnings = [], [], []
    for item in plan.get("items", []):
        if item.get("status") == "present":
            continue
        item = dict(item)
        item["required"] = item["id"] in required
        item["estimate"] = estimate(item)
        strict = item["unique"] or item["required"]
        reason = None
        if item["status"] == "conflict":
            reason = f"与现有索引冲突：{item.get('conflict')}"
            fix = "旧索引需按 doc/guide.platform.mongodb-indexes.md 迁移后再发布"
        elif item["status"] == "error":
            reason = f"检查这个集合时出错：{item.get('error')}"
            fix = "确认 Mongo 健康后重新发布"
        elif item["unique"] and item.get("duplicateCheck") == "duplicates":
            sample = (item.get("duplicateGroups") or [{}])[0]
            reason = f"唯一索引但已有重复数据（例：{'，'.join(sample.get('values', []))} 出现 {sample.get('count')} 次）"
            fix = f"先清理 {item['collection']} 中 {' + '.join(item['keys'])} 相同的重复记录（每组留一条），再重新发布"
        elif item["unique"] and item.get("duplicateCheck") == "failed":
            reason = f"唯一索引但没能确认有无重复：{item.get('duplicateError')}"
            fix = "低峰期重新发布；大表查重超时可先人工查重"
        else:
            fix = None
        if reason:
            item["reason"], item["fix"] = reason, fix
            (blocking if strict else warnings).append(item)
        else:
            pending.append(item)
    return {"pending": pending, "blocking": blocking, "warnings": warnings}


def render(conn: Connection, plan: dict, verdict: dict) -> str:
    lines = [
        "== MongoDB 索引（发布前检查）==",
        f"连接：{conn.label}",
        f"库：{plan.get('dbName')}  版本：{plan.get('serverVersion') or '未知'}",
    ]
    if plan.get("replicaSet"):
        lines.append(f"副本集 {plan['replicaSet']}：主节点建索引，从节点随复制各自再建；4.4+ 需多数可投票成员建完才生效，期间留意复制延迟")
    else:
        lines.append("单机部署：建索引期间仅开头结尾短暂加锁，中间可读写")
    if plan.get("catalogError"):
        lines.append(f"清单读取出错：{plan['catalogError']}")
    total = len(verdict["pending"]) + len(verdict["blocking"]) + len(verdict["warnings"])
    if total == 0:
        lines.append("结论：无待建索引")
    else:
        lines.append(f"结论：待建 {len(verdict['pending'])} 条，拦住发布 {len(verdict['blocking'])} 条，跳过并告警 {len(verdict['warnings'])} 条")
    for item in verdict["pending"]:
        tag = "唯一" if item["unique"] else "普通"
        if item["required"]:
            tag += "·必需"
        lines.append(f"  [待建] {item['id']}（{tag}）{item['estimate']}")
    for item in verdict["blocking"]:
        lines.append(f"  [拦住] {item['id']}：{item['reason']}；处理：{item['fix']}")
    for item in verdict["warnings"]:
        lines.append(f"  [告警] {item['id']}：{item['reason']}（普通索引，不拦发布）")
    others = sorted({s.get("op") for s in plan.get("otherSteps", [])})
    if others:
        lines.append(f"清单里另有数据修补 / 旧索引迁移步骤（{'、'.join(others)}），发布流程不执行")
    return "\n".join(lines)


def write_evidence(path: str | None, payload: dict) -> None:
    if not path:
        return
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def actor(env: dict[str, str]) -> str:
    return env.get("CDS_RELEASE_ACTOR") or env.get("RELEASE_ACTOR") or env.get("SUDO_USER") or env.get("USER") or "unknown"


# ───────────────────────── 入口 ─────────────────────────

def main(argv: list[str], env: dict[str, str] | None = None, run: Runner = default_runner) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("mode", choices=["check", "apply"])
    parser.add_argument("--evidence", help="写入本次索引步骤的 JSON 证据")
    args = parser.parse_args(argv)
    env = dict(os.environ if env is None else env)
    started = _dt.datetime.now(_dt.timezone.utc).isoformat()
    evidence: dict = {"mode": args.mode, "startedAt": started, "actor": actor(env), "commit": env.get("PRD_AGENT_DEPLOY_COMMIT", "")}

    conn = resolve_connection(env, run)
    evidence["connection"] = conn.label
    try:
        plan = fetch_plan(conn, run)
    except PlanError as exc:
        print("== MongoDB 索引（发布前检查）==")
        print(f"连接：{conn.label}")
        print(f"结论：检查失败，{exc}")
        print("CDS_INDEX_CHECK=failed")
        evidence.update(result="check-failed", error=str(exc))
        write_evidence(args.evidence, evidence)
        return 1

    verdict = judge(plan, load_required())
    print(render(conn, plan, verdict))
    evidence.update(dbName=plan.get("dbName"), replicaSet=plan.get("replicaSet"),
                    pending=[i["id"] for i in verdict["pending"]],
                    blocking=[{"id": i["id"], "reason": i["reason"], "fix": i["fix"]} for i in verdict["blocking"]],
                    warnings=[{"id": i["id"], "reason": i["reason"]} for i in verdict["warnings"]])
    if plan.get("catalogError") or verdict["blocking"]:
        print("CDS_INDEX_CHECK=blocked")
        evidence["result"] = "blocked"
        write_evidence(args.evidence, evidence)
        return 1
    if args.mode == "check":
        print("CDS_INDEX_CHECK=ok")
        evidence["result"] = "ok"
        write_evidence(args.evidence, evidence)
        return 0

    created, failed = [], []
    for item in verdict["pending"]:
        print(f"建索引 {item['id']}（{item['estimate']}）...", flush=True)
        r = run_mongosh(conn, ["--eval", build_apply_eval(item)], run, 4 * 3600)
        if "RMI_DONE " in (r.stdout or ""):
            created.append(item["id"])
            print(f"  已建好 {item['id']}")
            continue
        fail = next((l for l in (r.stdout or "").splitlines() if l.startswith("RMI_FAIL ")), None)
        reason = json.loads(fail[len("RMI_FAIL "):]) if fail else mask(last_lines(r.stderr or r.stdout), conn) or f"mongosh 退出码 {r.returncode}"
        failed.append({"id": item["id"], "reason": reason, "strict": item["unique"] or item["required"]})
        if item["unique"] or item["required"]:
            print(f"ERROR: {item['id']} 建失败：{reason}。这是唯一/必需索引，终止发布（尚未切换代码）", file=sys.stderr)
            print("CDS_INDEX_APPLY=failed")
            evidence.update(result="failed", created=created, failed=failed)
            write_evidence(args.evidence, evidence)
            return 1
        print(f"WARN: {item['id']} 建失败：{reason}。普通索引，发布继续", file=sys.stderr)
    evidence.update(result="ok" if not failed else "ok-with-warnings", created=created, failed=failed,
                    finishedAt=_dt.datetime.now(_dt.timezone.utc).isoformat())
    write_evidence(args.evidence, evidence)
    print(f"索引步骤完成：建成 {len(created)} 条，普通索引失败 {len(failed)} 条")
    print("CDS_INDEX_APPLY=ok")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
