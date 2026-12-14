"""Plan or provision private CDS preview dependencies for an Apollo .NET consumer."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat
import time
from urllib.parse import urlsplit

import cdscli

META = ("apollo:MetaServer", "apollo__MetaServer")
# CDS persistence can round-trip unset profile fields as explicit JSON null.
# Keep unknown fields and non-null overrides visible to the full-replacement guard.
NULLABLE_PROFILE_FIELDS = {
    "dockerImage", "command", "containerWorkDir", "containerPort", "env", "pathPrefixes",
    "dependsOn", "resources", "activeDeployMode", "startupSignal", "readinessProbe",
    "dbScope", "dbInit", "notes",
}
FIELDS = {"project", "branchId", "profile", "commit", "appId", "cacheNamespace", "cacheKey", "logNamespace", "logKey"}
SERVER = Path(__file__).with_suffix(".cjs").read_text(encoding="utf-8")
REDIS_CMD = ['sh', '-c', 'exec docker-entrypoint.sh redis-server --requirepass "$REDIS_PASSWORD" --maxmemory 96mb --maxmemory-policy noeviction']
CHECK = ("node -e \"require('http').get('http://127.0.0.1:8080/health',"
         "r=>process.exit(r.statusCode===204?0:1)).on('error',()=>process.exit(1))\"")


class Refused(Exception):
    pass


def require(ok, message):
    if not ok:
        raise Refused(message)


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


def validate(spec):
    require(type(spec) is dict and set(spec) == FIELDS, "声明字段不匹配，不能包含密码、命令或地址")
    for key, value in spec.items():
        require(isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}", value)
                and value not in ("constructor", "prototype"), "声明包含非法标识")
    require(re.fullmatch("[0-9a-f]{40}", spec["commit"]), "需要完整提交 SHA")
    require((spec["cacheNamespace"], spec["cacheKey"]) != (spec["logNamespace"], spec["logKey"]),
            "缓存和日志配置不能使用同一个键")


def services(spec, token, password):
    # Include the project in each network alias. Never inherit an existing Redis or volume.
    key = sha(json.dumps([spec[k] for k in ("project", "branchId", "profile")]))[:16]
    cache, config = "pv-redis-" + key, "pv-apollo-" + key

    def service(name, image, port, env, command, check):
        return dict(id=name, projectId=spec["project"], dockerImage=image, containerPort=port,
                    restartPolicy="unless-stopped", command=command, env=env,
                    healthCheck=dict(command=check, interval=10, retries=3))

    redis = service(cache, "redis:7-alpine", 6379, dict(REDIS_PASSWORD=password, REDISCLI_AUTH=password),
                    REDIS_CMD, "redis-cli ping | grep -qx PONG")
    redis["initializeStorage"] = "new-only"
    apollo = service(config, "node:22-alpine", 8080, dict(
        APP_ID=spec["appId"], ACCESS_SHA256=sha(token), CACHE_HOST=cache, CONFIG_HOST=config,
        CACHE_PASSWORD=password, CACHE_KEY=spec["cacheKey"], CACHE_NAMESPACE=spec["cacheNamespace"],
        LOG_KEY=spec["logKey"], LOG_NAMESPACE=spec["logNamespace"],
    ), ["node", "-e", SERVER], CHECK)
    return [redis, apollo], "http://" + config + ":8080/" + token


def request(cli, method, route, body=None):
    status, data, _ = cli._request(method, "/api/" + route, body=body, timeout=180 if method == 'POST' else 30,
                                   follow_redirects=False, fatal_network_errors=False)
    require(status in (200, 201) and isinstance(data, dict),
            f"{method} {route.split('/')[0].split('?')[0]} HTTP {status}，未确认结果，请先复查")
    return data


def inspect_target(get, spec):
    project, branch = spec["project"], spec["branchId"]
    p = get("projects/" + project)
    require(p.get("id") == project and not p.get("paused"), "项目不匹配或已暂停")
    branches = get("branches?project=" + project + "&fresh=1&live=false")["branches"]
    entries = [b for b in branches if b.get("projectId") == project]
    require(len(entries) == 1 and entries[0].get("id") == branch, "只适用单一可信预览分支的独立项目")
    b = entries[0]
    require(b.get("commitSha") == spec["commit"] and b.get("branch") and
            not re.match(r"^(main|master|prod|production|release)(?:$|[-/._])", b["branch"], re.I)
            and b["branch"] != p.get("gitDefaultBranch")
            and p.get("defaultBranch") not in (branch, b["branch"]) and not b.get("isProduction")
            and b.get("executorId") in (None, "local"), "仅允许指定提交的本地非默认预览分支")
    data = get("branches/" + branch + "/profile-overrides")
    rows = [x for x in data["profiles"] if x.get("profileId") == spec["profile"]]
    require(data.get("branchId") == branch and len(rows) == 1 and
            rows[0]["baseline"].get("projectId") == project, "应用归属不匹配")
    row = rows[0]
    old = {k: v for k, v in (row.get("override") or {}).items()
           if v is not None or k not in NULLABLE_PROFILE_FIELDS}
    require(not set(old) - {"env", "dependsOn", "updatedAt", "notes"}, "已有复杂分支覆盖，请先核对")
    require(not any("***" in v for v in (old.get("env") or {}).values()), "覆盖包含脱敏值，不能整体写回")
    return {**row, "override": old}


def matches_service(current, expected):
    if not current or current.get("entrypoint"):
        return False
    fields = ("id", "projectId", "containerPort", "dockerImage", "healthCheck", "restartPolicy")
    if any(current.get(key) != expected[key] for key in fields):
        return False
    # CDS masks Redis flags and sensitive environment keys on GET.
    public = [arg.replace('--requirepass "$REDIS_PASSWORD"', '--requirepass ***') for arg in expected["command"]]
    if current.get("command") not in (expected["command"], public):
        return False
    env = current.get("env") or {}
    masked = {"REDIS_PASSWORD", "REDISCLI_AUTH", "CACHE_PASSWORD", "CACHE_KEY", "LOG_KEY"}
    return env.keys() == expected["env"].keys() and all(
        (key in masked and env[key] == "***") or env[key] == value
        for key, value in expected["env"].items()
    )


def save_private(path, data):
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as target:
        json.dump(data, target)
        target.flush()
        os.fsync(target.fileno())


def ensure_service(get, post, route, expected, fresh):
    name = expected["id"]
    path = "infra/" + name
    def lookup():
        found = [x for x in get("infra" + route)["services"] if x["id"] == name]
        require(len(found) <= 1, "基础设施标识重复")
        return found[0] if found else None

    current = lookup()
    if current is None:
        require(fresh, "已绑定的基础设施缺失，拒绝替换存储")
        post("infra" + route, expected)
        current = lookup()
    require(matches_service(current, expected), "已有基础设施不匹配，拒绝接管")
    if current["status"] != "running":
        post(path + "/start" + route, {})
    for _ in range(31):
        health = get(path + "/health" + route).get("health")
        if health == "healthy":
            return
        require(health == "starting", name + " 健康检查失败")
        time.sleep(2)
    raise Refused(name + " 健康检查超时")


def run(cli, spec, state_dir=None):
    validate(spec)
    origin = cli._cds_base()
    require(urlsplit(origin).scheme == "https", "只允许 HTTPS CDS")
    def get(path):
        return request(cli, "GET", path)
    def post(path, body):
        return request(cli, "POST", path, body)

    row = inspect_target(get, spec)
    route = "?project=" + spec["project"]
    draft, _ = services(spec, "", "")
    ids = [s["id"] for s in draft]
    existing = {s["id"] for s in get("infra" + route)["services"]}
    plan = {"infraIds": ids, "existing": sorted(existing.intersection(ids)), "commit": spec["commit"],
            "scope": "project", "branchId": spec["branchId"], "profile": spec["profile"]}
    if state_dir is None:
        return plan
    state_dir = Path(state_dir)
    require(state_dir.is_absolute() and not state_dir.is_symlink(), "使用绝对路径指定私有状态目录")
    state_dir.mkdir(mode=0o700, exist_ok=True)
    info = state_dir.stat()
    require(hasattr(os, "getuid") and info.st_uid == os.getuid() and not info.st_mode & 0o077, "状态目录必须由本人持有且权限为 0700")
    state = state_dir / (sha(origin + ids[1]) + ".json")
    old = row.get("override") or {}
    env = old.get("env") or {}
    contract = sha(json.dumps({**spec, "commit": None}, sort_keys=True) + SERVER)
    if not state.exists():
        require(not plan["existing"], "存在同名服务，缺少原始状态，拒绝接管")
        backup = {"env": {k: env[k] for k in META if k in env}, "dependsOn": old.get("dependsOn")}
        save_private(state, dict(contract=contract, token=secrets.token_hex(32),
                                 password=secrets.token_hex(32), before=backup))
    file_info = state.lstat()
    require(stat.S_ISREG(file_info.st_mode) and file_info.st_uid == os.getuid()
            and not file_info.st_mode & 0o077, "状态文件权限不安全")
    saved = json.loads(state.read_text(encoding="utf-8"))
    require(saved["contract"] == contract, "依赖契约已变更，需显式迁移")
    token = saved.get("token") or env.get(META[0], "").split("/")[-1]
    require(re.fullmatch("[0-9a-f]{64}", token), "未找到原配置入口")
    if "password" in saved:
        require(re.fullmatch("[0-9a-f]{64}", saved["password"]), "私有状态无效")
    definitions, meta = services(spec, token, saved.get("password", ""))
    bound = all(env.get(k) == meta for k in META) and set(ids).issubset(row["effective"].get("dependsOn") or [])
    fresh = "password" in saved
    require(fresh or (bound and saved.get("metaServerSha256") == sha(meta)), "分支入口已改变，拒绝覆盖")
    require(bound or saved["before"] == {"env": {k: env[k] for k in META if k in env},
                                         "dependsOn": old.get("dependsOn")}, "原有配置变更，拒绝覆盖")
    for service in definitions:
        ensure_service(get, post, route, service, fresh)
    if not bound:
        require(inspect_target(get, spec).get("override") == row.get("override"), "分支覆盖已改变，请重查")
        deps = list(dict.fromkeys([*(row["effective"].get("dependsOn") or []), *ids]))
        body = {**old, "env": {**env, **dict.fromkeys(META, meta)}, "dependsOn": deps}
        request(cli, "PUT", "branches/" + spec["branchId"] + "/profile-overrides/" + spec["profile"], body)
    effective = inspect_target(get, spec)["effective"]
    require(all(effective["env"].get(k) == meta for k in META) and set(ids).issubset(effective["dependsOn"]),
            "写入后读取的配置不一致")
    if fresh:
        receipt = dict(contract=contract, metaServerSha256=sha(meta), before=saved["before"])
        tmp = state.with_suffix("." + secrets.token_hex(6))
        save_private(tmp, receipt)
        tmp.replace(state)
    return {**plan, "metaServerSha256": sha(meta), "healthy": ids, "changed": not bound}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("file", type=Path)
    parser.add_argument("--apply-trusted-preview", type=Path, metavar="PRIVATE_STATE_DIR")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        cdscli._load_local_credentials()
        result = run(cdscli, json.loads(args.file.read_text(encoding="utf-8")), args.apply_trusted_preview)
    except Refused as exc:
        raise SystemExit(str(exc)) from None
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        raise SystemExit("输入、状态或 CDS 响应异常，请核对后重试") from None
    print(json.dumps(result))


if __name__ == "__main__":
    main()
