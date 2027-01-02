"""Keep the public Nginx and data services online while Compose replaces MAP applications."""
import argparse
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import time
from urllib.parse import urlsplit


APPS = ("api", "llmgw", "llmgw-serve", "llmgw-serve-b", "llmgw-web", "design-opendesign")
DATA = ("mongodb", "redis")
OWNER = "org.map.release.relay"
PROTOCOL = "org.map.release.handoff"
NETWORK = "prdagent-network"
# CDS bounds the entire release command to 30 minutes. Keep time for a reverse
# cutover. A timeout cancels replacement, it never authorizes killing a stream.
DRAIN_SECONDS = 540
RENEWAL_MARKER = "/tmp/map-renew-subscriptions"
FILM_HEALTH = "/api/quick-creation/film-renderer/health"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def command(*args, stdin=None, timeout=30):
    # Compose diagnostics can contain interpolated values. Never relay its output on errors.
    result = subprocess.run(args, input=stdin, capture_output=True, text=True, timeout=timeout)
    require(not result.returncode, f"{args[0]} {args[1]} 执行失败，退出码 {result.returncode}")
    return result.stdout.strip()


def docker(*args, **kwargs):
    return command("docker", *args, **kwargs)


def relay_model(model, relay):
    """Only the transient application pool gets new names. No new ingress, data or DNS aliases."""
    source = model["services"]
    require(set(source) == {*APPS, *DATA, "gateway"}, "服务清单变化，请先核对发布范围")
    require(model["networks"][NETWORK].get("external"), "发布需要当前的外部生产网络")
    services, volumes = {}, {}
    for name in APPS:
        service = source[name]
        require(not service.get("ports") and set(service["networks"]) == {NETWORK},
                f"{name} 的端口或网络不符合并行运行要求")
        service.pop("depends_on", None)
        service.pop("build", None)
        service["container_name"] = f"{relay}-{name}"
        service["networks"] = {NETWORK: None}
        service["restart"] = "no"
        service.setdefault("labels", {})[OWNER] = relay
        for mount in service.get("volumes", []):
            if mount["type"] == "volume":
                key = mount["source"]
                volumes[key] = {"external": True, "name": model["volumes"][key]["name"]}
        env = service.setdefault("environment", {})
        if name == "api":
            env.update(DesignRuntime__OpenDesign__BaseUrl=f"http://{relay}-design-opendesign:8093",
                       Deployment__ReleaseRelay="true",
                       Deployment__ReleaseRelayId=relay,
                       Deployment__SharedScheduledWorkEnabled="false",
                       PlatformKeyIntegrity__ManageGlobalNotification="false",
                       Deployment__AdoptLegacyBranchOwners="false",
                       Transcript__AdoptLegacyUnownedRuns="false",
                       LlmGateway__ModelUpgrades__ScheduledCanaryEnabled="false")
        if name.startswith("llmgw"):
            env.update(LlmGateway__Retention__WorkerEnabled="false",
                       LlmGateway__ModelUpgrades__WorkerEnabled="false")
        if name == "llmgw-web":
            # The inner Nginx resolves its own /llmgw/gw/* backends via Docker DNS.
            # Rewrite only the disposable container's copy before its first request.
            service["entrypoint"] = ["/bin/sh", "-ec"]
            service["command"] = [
                f"sed -i 's/ llmgw-serve;/ {relay}-llmgw-serve;/g; s/ llmgw;/ {relay}-llmgw;/g' "
                "/etc/nginx/conf.d/default.conf && exec nginx -g 'daemon off;'"]
        services[service["container_name"]] = service
    return {"services": services, "volumes": volumes, "networks": {NETWORK: model["networks"][NETWORK]}}


def relay_config(template, relay):
    for name, port in (("api", 8080), ("llmgw", 8090), ("llmgw-web", 80),
                       ("llmgw-serve", 8091), ("llmgw-serve-b", 8091)):
        pattern = rf"(?m)^(\s*(?:server\s+|proxy_pass\s+http://)){name}:{port}\b"
        template, count = re.subn(pattern, rf"\g<1>{relay}-{name}:{port}", template)
        require(count, f"缺少网关上游 {name}")
    return template


def check_infrastructure(snapshot, model):
    """Recreation of a DB/cache or gateway is a separate maintenance operation."""
    for name in (*DATA, "gateway"):
        old = snapshot[name]
        require(old["running"], f"发布前 {name} 未运行")
        row = json.loads(docker("inspect", old["id"]))[0]
        require(row["State"]["Running"] and row["Id"] == old["id"], f"{name} 运行实例发生变化")
        if name == "gateway":
            continue
        cfg = model["services"][name]
        actual = row["Config"]
        wanted_image = cfg["image"]
        same_image = (actual["Image"] == wanted_image or
                      docker("image", "inspect", "--format", "{{.Id}}", wanted_image) == row["Image"])
        require(same_image and (not cfg.get("command") or cfg["command"] == actual["Cmd"])
                and all(f"{key}={value}" in actual["Env"] for key, value in cfg.get("environment", {}).items())
                and all(any(m.get("Name") == model["volumes"][v["source"]]["name"]
                            and m["Destination"] == v["target"] for m in row["Mounts"])
                        for v in cfg.get("volumes", []) if v["type"] == "volume"),
                f"{name} 镜像、启动参数或数据配置变更，需要单独迁移，保留在线实例")
        print(f"保留 {name} {old['id'][:12]}", flush=True)


def verify_preserved(checkpoint):
    snapshot = json.loads((checkpoint / "containers.json").read_text())
    for name in (*DATA, "gateway"):
        cid = snapshot[name]["id"]
        require(docker("inspect", "--format", "{{.State.Running}}", cid) == "true",
                f"{name} 原运行实例未保留")
        print(f"已验证 {name} 仍由原实例 {cid[:12]} 提供服务")


def start(args):
    model = json.load(sys.stdin)
    snapshot = json.loads((args.checkpoint / "containers.json").read_text())
    require(snapshot["gateway"]["id"].startswith(args.gateway), "生产入口与备份不一致")
    check_infrastructure(snapshot, model)
    mem = re.search(r"MemAvailable:\s+(\d+)", Path("/proc/meminfo").read_text())
    require(mem and int(mem[1]) >= 1024 * 1024, "可用内存不足 1 GiB，停止并行预热并保留原服务")
    require(not docker("ps", "-aq", "--filter", f"label=com.docker.compose.project={args.relay}"),
            "并行发布项目已存在")
    desired = relay_model(model, args.relay)
    # The resolved model contains credentials. Pass it through stdin only, with a second
    # interpolation disabled. Always use the exact local images selected by the release.
    for name, service in desired["services"].items():
        service["image"] = docker("image", "inspect", "--format", "{{.Id}}", service["image"])
    # An older API could reconcile live turns before responding to its first
    # health probe. Check the immutable image itself before creating anything.
    api_image = desired["services"][args.relay + "-api"]["image"]
    labels = json.loads(docker("image", "inspect", "--format", "{{json .Config.Labels}}", api_image))
    require((labels or {}).get(PROTOCOL) == "1",
            "目标 API 镜像不支持并行发布，保留在线版本。历史版本须使用其原发布记录恢复")
    original = json.loads((args.checkpoint / snapshot["api"]["compose"]).read_text())
    for group, config in (("original", original), ("target", model)):
        env = config["services"]["api"].get("environment", {})
        if str(env.get("FilmRenderer__Enabled")).lower() == "true":
            (args.checkpoint / f"film-{group}").touch()
    config = relay_config(Path("deploy/nginx/conf.d/branches/_standalone.conf").read_text(), args.relay)
    with args.config.open("x") as target:
        target.write(config)
    args.config.chmod(0o644)
    print(f"并行预热 {args.relay}，可用内存 {int(mem[1]) // 1024} MiB", flush=True)
    command(*args.compose.split(), "-p", args.relay, "-f", "-", "up", "-d", "--no-deps",
            "--no-build", "--pull", "never", stdin=json.dumps(desired).replace("$", "$$"), timeout=150)
    ready(args, args.relay + "-")


def fetch(gateway, url):
    try:
        return docker("exec", gateway, "wget", "-q", "-T", "5", "-O", "-", "http://" + url, timeout=9)
    except (RuntimeError, subprocess.TimeoutExpired):
        raise RuntimeError(f"{url} 未就绪") from None


def probe(gateway, prefix, commit, design="required"):
    version = json.loads(fetch(gateway, f"{prefix}api:8080/api/version"))
    if commit:
        require(version.get("actualCommit") == commit, "API 运行版本不一致")
    options = json.loads(fetch(gateway, f"{prefix}api:8080/api/v1/auth/miduo-planet/options"))
    require(options.get("success") is True and isinstance(options.get("data"), dict), "登录配置未就绪")
    for endpoint in ("api:8080/health", "llmgw:8090/gw/healthz", "llmgw-serve:8091/gw/v1/healthz",
                     "llmgw-serve-b:8091/gw/v1/healthz", "llmgw-web:80/llmgw/gw/healthz",
                     "llmgw-web:80/llmgw/gw/v1/healthz"):
        fetch(gateway, prefix + endpoint)
    try:
        fetch(gateway, prefix + "design-opendesign:8093/healthz/ready")
    except RuntimeError:
        if design != "existing-fault":
            raise
        # The permanent group still goes through check_design_runtime_after_deploy.
        state = docker("inspect", "--format", "{{.State.Running}}/{{.State.Health.Status}}",
                       (prefix or "prdagent-") + "design-opendesign")
        require(state in ("true/starting", "true/unhealthy"), "设计引擎状态与已知故障不符")
        print("WARN: 设计引擎已存在就绪故障且不在变更范围，保留发布后完整检查", file=sys.stderr)


def ready(args, prefix):
    deadline = time.monotonic() + args.warmup_seconds
    last = ""
    while True:
        try:
            probe(args.gateway, prefix, args.commit, args.design)
            record = args.checkpoint / "draining.json"
            pending = json.loads(record.read_text()) if not prefix and record.exists() else {}
            if pending.get("idleRenderer") and not (args.checkpoint / "restoring").exists():
                require(not workers(args.gateway).intersection(pending["workers"]),
                        "旧视频连接仍未退出")
                if (args.checkpoint / "film-target").exists():
                    wait_renderer(args.gateway, deadline)
                record.unlink()
            print(f"应用就绪，已核对 API、登录、网关双实例和控制台 {prefix or '正式组'}")
            return
        except (RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
            reason = str(error) if isinstance(error, RuntimeError) else type(error).__name__
            if reason != last:
                print(f"等待预热，{reason}", flush=True)
                last = reason
            if time.monotonic() >= deadline:
                raise RuntimeError(f"应用预热超时，{reason}") from None
            time.sleep(2)


def workers(gateway):
    listing = docker("top", gateway, "-eo", "pid,args")
    pids = set(re.findall(r"(?m)^\s*(\d+)\s+nginx: worker process\b", listing))
    require(pids, "未能确认 Nginx 工作进程")
    return pids


def signal_api(container):
    # The API has a read-only root and a private /tmp. GNU touch -h cannot
    # create a missing path, unlike BusyBox. Replace an empty file atomically
    # without writing through any existing link.
    docker("exec", container, "sh", "-ec", """
        umask 077
        test ! -d "$1"
        file=$(mktemp "$1.XXXXXX")
        trap 'rm -f "$file"' EXIT
        mv -f "$file" "$1"
        test -f "$1" && test ! -L "$1"
    """, "map-renew", RENEWAL_MARKER)


def renew_subscriptions(gateway, pending, relay, to_relay):
    """Notify only the outgoing API, after its workers have stopped accepting traffic."""
    listing = docker("top", gateway, "-eo", "pid,args")
    closing = set(re.findall(r"(?m)^\s*(\d+)\s+nginx: worker process is shutting down\b", listing))
    if not pending <= closing or not re.search(r"(?m)^\s*\d+\s+nginx: worker process\s*$", listing):
        print(f"等待旧网关停止接单，尚有 {len(pending - closing)} 个进程未确认退出状态", flush=True)
        return
    if to_relay:
        project = docker("inspect", "--format", '{{index .Config.Labels "com.docker.compose.project"}}', gateway)
        require(project and project != "<no value>", "无法确认正式 API 的项目")
        filters = [f"label=com.docker.compose.project={project}", "label=com.docker.compose.service=api"]
    else:
        filters = [f"label={OWNER}={relay}", f"name=^/{relay}-api$"]
    ids = docker("ps", "-q", "--filter", filters[0], "--filter", filters[1], "--no-trunc").split()
    require(len(ids) == 1, "无法唯一确认待退出的 API")
    if to_relay:
        protocol = docker("inspect", "--format", '{{index .Config.Labels "' + PROTOCOL + '"}}', ids[0])
        if protocol != "1":
            print(f"旧 API 未声明交接协议，等待 {len(pending)} 个旧进程自然退出", flush=True)
            return ids[0]
    signal_api(ids[0])
    print(f"已发送旧 API 续订通知，仍需等待 {len(pending)} 个旧进程自然退出", flush=True)


def wait_renderer(gateway, deadline):
    until = min(deadline, time.monotonic() + 75)
    while True:
        try:
            health = json.loads(fetch(gateway, "127.0.0.1" + FILM_HEALTH))
            if health.get("ready") is True and health.get("dispatch") is True and health.get("transport") == "cos":
                print("已核对影片处理器通过当前网关重新配对", flush=True)
                return
        except (RuntimeError, ValueError):
            pass
        require(time.monotonic() < until, "影片处理器未能在当前网关重新配对")
        time.sleep(2)


def tcp_sockets(container):
    # Compare the two ends of the SAME socket, including IPv4-mapped Kestrel
    # listeners. Never persist addresses or log connection details.
    rows = docker("exec", container, "cat", "/proc/net/tcp", "/proc/net/tcp6", timeout=5)
    require(rows.count("local_address") == 2, "无法确认全部 TCP 连接")
    result = set()
    for line in rows.splitlines():
        fields = line.split()
        if not fields or fields[0] == "sl" or fields[3] in ("06", "0A"):  # TIME_WAIT, LISTEN
            continue
        local, remote = (re.sub("^0000000000000000FFFF0000", "", s) for s in fields[1:3])
        result.add((local, remote, fields[3], fields[9]))
    return result


def legacy_pair(gateway, api):
    # Only after nginx confirms every outgoing worker has closed its listener.
    # Include uploads which have a client socket but no upstream request yet.
    connections = tcp_sockets(gateway)
    clients = {row[3] for row in connections if row[0].endswith((":0050", ":1F91"))}
    incoming = [row for row in tcp_sockets(api) if row[0].endswith(":1F90")]
    if len(incoming) != 1:
        return None
    local, remote, state, inode = incoming[0]
    proxy = [row for row in connections if row[:3] == (remote, local, "01")]
    if state != "01" or not clients or len(proxy) != 1 or "0" in (inode, proxy[0][3]):
        return None
    return clients, (inode, proxy[0][3])


def sole_client(worker, proxy, clients):
    if len(clients) == 1:
        return True
    if not clients or not re.fullmatch(r"[1-9]\d*", worker):
        return False
    # docker top returned this retiring nginx worker's host PID. A client
    # already accepted by a NEW worker may survive both snapshots. Attribute
    # sockets only if this worker also owns the exact upstream we matched.
    proc = Path("/proc") / worker
    try:
        if (proc / "comm").read_text().strip() != "nginx":
            return False
        owned = {match[1] for fd in (proc / "fd").iterdir()
                 if (match := re.fullmatch(r"socket:\[(\d+)\]", os.readlink(fd)))}
        return proxy in owned and len(owned & clients) == 1
    except OSError:
        print("无法区分多条网关连接，继续等待旧进程退出", flush=True)
        return False


def legacy_idle(gateway, api, before, worker):
    try:
        health = json.loads(docker("exec", api, "curl", "-fsS", "--max-time", "4",
                                   "http://127.0.0.1:8080" + FILM_HEALTH, timeout=6))
    except (RuntimeError, ValueError, subprocess.TimeoutExpired):
        print("未确认旧影片连接，继续等待旧进程自然退出", flush=True)
        return False
    if not (health.get("idle") is True and health.get("dispatch") is True
            and health.get("ready") is True and health.get("transport") == "cos"):
        return False
    after = legacy_pair(gateway, api)
    return bool(before and after and before[1] == after[1]
                and sole_client(worker, after[1][1], before[0] & after[0]))


def film_queue_empty(checkpoint):
    result = mongo_read(checkpoint, """
        const work = db.getCollection('design_artifact_runs_v2').find({
            DeploymentSlug:null, $or:[
                {'BrowserFilmExport.Status':{$in:['queued','running']}},
                {'BrowserFilmCover.Result':'rendering','BrowserFilmCover.At':{$gte:new Date(Date.now()-300000)}}
            ]
        }, {_id:1}).limit(1).maxTimeMS(5000);
        if (!work.hasNext()) print('MAP_FILM_IDLE');
    """, 10)
    return result.returncode == 0 and "MAP_FILM_IDLE" in result.stdout.splitlines()


def report_drain(gateway, elapsed):
    # Aggregate inside the gateway. No client addresses, request data or
    # credentials enter release logs. Both generations may contribute counts.
    try:
        counts = docker("exec", gateway, "awk", """
            $4 == "01" {
                if ($2 ~ /:(0050|1F91)$/) clients++
                else if ($3 ~ /:1F90$/) api++
                else if ($3 ~ /:(1F9A|1F9B|0050)$/) llm++
            }
            END {print clients+0, api+0, llm+0}
        """, "/proc/net/tcp", timeout=5)
        require(re.fullmatch(r"\d+ \d+ \d+", counts), "连接计数格式异常")
        print(f"等待排空 {int(elapsed)} 秒，网关全部 IPv4 连接数（客户端/API/模型网关）{counts}", flush=True)
    except (RuntimeError, subprocess.TimeoutExpired):
        print("WARN: 未取得网关连接计数，仍按旧进程实际退出情况判断", file=sys.stderr)


def mongo_read(checkpoint, script, timeout):
    indexes = runpy.run_path(str(Path(__file__).resolve().parents[1] / "release-mongo-indexes.py"))
    run = indexes["default_runner"]
    mongo = json.loads((checkpoint / "containers.json").read_text())["mongodb"]["id"]
    conn = indexes["resolve_connection"]({**os.environ, "PRD_AGENT_MONGO_CONTAINER": mongo}, run)
    return indexes["run_mongosh"](conn, ["--eval", script], run, timeout)


def report_requests(checkpoint, elapsed):
    # Running log entries may be stale and both generations share the log.
    # Only use aggregate counts for diagnosis, never as permission to stop.
    try:
        host = urlsplit(os.environ.get("PRD_AGENT_PUBLIC_BASE_URL", "")).hostname
        require(host and re.fullmatch(r"[a-z0-9.-]+", host), "未识别公网主机")
        script = r"""
        const now = Date.now();
        const counts = [0,0,0,0,0,0];
        db.getCollection("apirequestlogs").find({
            Status:"running", EndedAt:null,
            AbsoluteUrl:{$regex:%s},
            StartedAt:{$gte:new Date(now-7200000),$lt:new Date(now-%d)}
        }, {_id:0,Method:1,Path:1,IsEventStream:1}).limit(200).maxTimeMS(3000).forEach(row => {
            const paths = [/^\/api\/changelog\/stream$/i, /^\/api\/v1\/groups\/[^/]+\/messages\/stream$/i,
                           /^\/api\/v1\/chat-runs\/[^/]+\/stream$/i, /^\/api\/infra-agent-sessions\/[^/]+\/stream$/i];
            const n = row.Method === "GET" ? paths.findIndex(re => re.test(row.Path)) : -1;
            counts[n >= 0 ? n : row.IsEventStream ? 4 : 5]++;
        });
        print("MAP_COUNTS " + counts.join(" "));
        """ % (json.dumps("^https?://" + re.escape(host) + "/api/"), int(elapsed * 1000))
        result = mongo_read(checkpoint, script, 10)
        counts = re.search(r"(?m)^MAP_COUNTS (\d+(?: \d+){5})$", result.stdout)
        require(result.returncode == 0 and counts, "未取得请求分类计数")
        print("切换前未结束的请求日志抽样（更新/群消息/对话订阅/工作台/其他流/其他）" + counts[1], flush=True)
    except (KeyError, OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        print("WARN: 无法统计长请求类型，仍按旧进程实际退出情况判断", file=sys.stderr)


def wait_turns(checkpoint, deadline, relay, to_relay):
    # ChatAgentService sets RunningTurnId before enqueue, including on the old
    # release. Only this exact relay can be the new owner. Legacy versions can
    # leave a previous release's id behind after rollback, so drain those too.
    remaining = int(deadline - time.monotonic())
    require(remaining > 0, "没有足够时间确认在途对话，保留应用组")
    script = """
    const until = Date.now() + %d;
    const sessions = db.getCollection('chat_agent_sessions');
    const filter = {DeploymentSlug:null, RunningTurnId:{$ne:null}, RunningTurnRelayId:%s};
    while (sessions.find(filter, {_id:1}).limit(1).maxTimeMS(5000).hasNext()) {
        if (Date.now() >= until) quit(42);
        sleep(2000);
    }
    print('MAP_TURNS_DRAINED');
    """ % (remaining * 1000, json.dumps({"$ne": relay} if to_relay else relay))
    result = mongo_read(checkpoint, script, remaining + 15)
    require(result.returncode == 0 and "MAP_TURNS_DRAINED" in result.stdout.splitlines(),
            "仍有对话执行中或无法确认队列，保留应用组")
    print("已确认本次切换前的正式站对话排空")


def rotate(gateway, expected, commit, checkpoint=None, relay=None):
    require(docker("exec", gateway, "readlink", "/etc/nginx/conf.d/default.conf") == expected,
            "网关未看到本次切换目标")
    previous = workers(gateway)
    # If returning after an aborted drain, stragglers already serving the
    # destination must remain online. Wait only for workers serving the other pool.
    retired = set(previous)
    records = checkpoint / "draining.json" if checkpoint else None
    restoring = checkpoint and (checkpoint / "restoring").exists()
    if records and records.exists():
        pending = json.loads(records.read_text())
        if pending["destination"] != expected:
            retired.difference_update(pending["workers"])
            restoring = True
    docker("exec", gateway, "nginx", "-t")
    if records:
        # Also preserve the old generation for a reverse switch if a Docker
        # command fails midway through the drain, before the deadline.
        records.write_text(json.dumps({"destination": expected, "workers": sorted(retired)}))
    docker("exec", gateway, "nginx", "-s", "reload")
    # nginx -s reload returns before workers start or previous requests finish.
    started = time.monotonic()
    deadline = started + DRAIN_SECONDS
    next_renewal = started + 3
    reported = False
    to_relay = expected == f"branches/{relay}.conf"
    old_film = checkpoint and (checkpoint / "film-original").exists()
    new_film = checkpoint and (checkpoint / "film-target").exists()
    before = None

    def verify_destination():
        version = json.loads(fetch(gateway, "127.0.0.1/api/version"))
        require(not commit or version.get("actualCommit") == commit, "网关切换后版本不一致")
        fetch(gateway, "127.0.0.1:8081/llmgw/gw/v1/healthz")
        if checkpoint:
            wait_turns(checkpoint, deadline, relay, to_relay)

    while True:
        current = workers(gateway)
        if current - previous and not current & retired:
            break
        now = time.monotonic()
        if now >= deadline:
            raise RuntimeError("旧连接尚未排空，保留原服务，禁止强行中断")
        if relay and current - previous and now >= next_renewal:
            # Also covers a subscription admitted just before the reload that
            # only entered the controller after the first notification.
            outgoing = renew_subscriptions(gateway, current & retired, relay, to_relay)
            if old_film and to_relay and outgoing and len(current & retired) == 1:
                # First transition from a pre-notification image. All its
                # workers have stopped accepting. A new client cannot enter
                # the captured set. An extra upload or stream keeps us waiting.
                saved = json.loads((checkpoint / "containers.json").read_text())["api"]["id"]
                require(outgoing == saved, "待交接的 API 与发布前记录不符")
                worker = next(iter(current & retired))
                if not before:
                    before = legacy_pair(gateway, saved)
                elif legacy_idle(gateway, saved, before, worker) and film_queue_empty(checkpoint):
                    verify_destination()
                    if film_queue_empty(checkpoint) and legacy_idle(gateway, saved, before, worker):
                        # Only Compose retires the API. ready() confirms the
                        # actual worker exit and re-pairing after replacement.
                        records.write_text(json.dumps({"destination": expected, "workers": sorted(retired),
                                                       "idleRenderer": True}))
                        print("首次交接仅余已核对的空闲影片连接，等待应用替换后核验退出与重连", flush=True)
                        return
            if now - started >= 30:
                report_drain(gateway, now - started)
                if checkpoint and not reported:
                    report_requests(checkpoint, now - started)
                    reported = True
            next_renewal = now + (10 if old_film and outgoing else 30)
        time.sleep(1)
    verify_destination()
    renderer_required = old_film if restoring and not to_relay else new_film
    if renderer_required:
        wait_renderer(gateway, deadline)
    if records:
        records.unlink(missing_ok=True)
    print(f"Nginx 已切换到 {expected}，待退出的 {len(retired)} 个工作进程均已排空")


def legacy_rollback(args, pause):
    # The pre-handoff API reconciles every running turn on startup. Fence
    # acceptance before taking the last snapshot, then reopen after readiness.
    if pause:
        # Recovery can preserve the original container and its socket. Only
        # forward replacement requires it to exit before probing the relay.
        (args.checkpoint / "restoring").touch()
    api = json.loads((args.checkpoint / "containers.json").read_text())["api"]
    model = json.loads((args.checkpoint / api["compose"]).read_text())
    if model["services"]["api"]["environment"].get("Deployment__HandoffDirectory"):
        return
    container = args.relay + "-api"
    if not docker("ps", "-q", "--filter", f"label={OWNER}={args.relay}",
                  "--filter", f"name=^/{container}$"):
        return
    if not pause:
        docker("exec", container, "rm", "-f", "/tmp/map-restore-pending")
        print("旧版恢复检查结束，已开放临时组对话接单")
        return
    print("旧版无交接锁，等待临时组对话完成后再恢复", flush=True)
    docker("exec", container, "sh", "-ec",
           "touch /tmp/map-restore-pending; "
           "while :; do set -- /tmp/map-claim-*; [ -e \"$1\" ] || break; sleep 1; done",
           timeout=90)
    wait_turns(args.checkpoint, time.monotonic() + DRAIN_SECONDS, args.relay, False)


def cleanup(args):
    ids = docker("ps", "-aq", "--filter", f"label=com.docker.compose.project={args.relay}",
                 "--filter", f"label={OWNER}={args.relay}").split()
    if ids:
        docker("stop", "-t", "45", *ids, timeout=75)
        docker("rm", *ids)
    args.config.unlink(missing_ok=True)
    print(f"已清理临时应用组 {args.relay}，保留共享卷和网络")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["start", "check-relay", "ready", "rotate", "verify", "cleanup",
                                           "pause-legacy", "resume-legacy"])
    parser.add_argument("relay")
    parser.add_argument("gateway")
    parser.add_argument("root", type=Path)
    parser.add_argument("checkpoint", type=Path)
    parser.add_argument("commit")
    parser.add_argument("--compose", choices=["docker-compose", "docker compose"])
    parser.add_argument("--warmup-seconds", type=int, default=150)
    parser.add_argument("--design", choices=["required", "existing-fault"], default="required")
    parser.add_argument("--destination", choices=["permanent", "relay"], default="permanent")
    args = parser.parse_args()
    require(re.fullmatch(r"maprelay-[0-9a-f]{16}", args.relay), "并行发布标识无效")
    args.config = args.root / "branches" / (args.relay + ".conf")
    if args.action == "start":
        start(args)
    elif args.action == "ready":
        ready(args, "")
    elif args.action == "check-relay":
        probe(args.gateway, args.relay + "-", args.commit, args.design)
    elif args.action == "rotate":
        relay = args.destination == "relay"
        expected = f"branches/{args.relay}.conf" if relay else "branches/_standalone.conf"
        rotate(args.gateway, expected, args.commit, args.checkpoint, args.relay)
    elif args.action == "verify":
        verify_preserved(args.checkpoint)
    elif args.action in ("pause-legacy", "resume-legacy"):
        legacy_rollback(args, args.action == "pause-legacy")
    else:
        cleanup(args)


if __name__ == "__main__":
    try:
        main()
    except (KeyError, OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        sys.exit("ERROR: " + (str(exc) if isinstance(exc, RuntimeError) else type(exc).__name__))
