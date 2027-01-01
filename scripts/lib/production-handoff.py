"""Keep the public Nginx and data services online while Compose replaces MAP applications."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time


APPS = ("api", "llmgw", "llmgw-serve", "llmgw-serve-b", "llmgw-web", "design-opendesign")
DATA = ("mongodb", "redis")
OWNER = "org.map.release.relay"
NETWORK = "prdagent-network"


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
    config = relay_config(Path("deploy/nginx/conf.d/branches/_standalone.conf").read_text(), args.relay)
    with args.config.open("x") as target:
        target.write(config)
    args.config.chmod(0o644)
    print(f"并行预热 {args.relay}，可用内存 {int(mem[1]) // 1024} MiB", flush=True)
    command(*args.compose.split(), "-p", args.relay, "-f", "-", "up", "-d", "--no-deps",
            "--no-build", "--pull", "never", stdin=json.dumps(desired).replace("$", "$$"), timeout=150)
    ready(args.gateway, args.relay + "-", args.commit)


def fetch(gateway, url):
    return docker("exec", gateway, "wget", "-q", "-T", "5", "-O", "-", "http://" + url, timeout=9)


def probe(gateway, prefix, commit):
    version = json.loads(fetch(gateway, f"{prefix}api:8080/api/version"))
    if commit:
        require(version.get("actualCommit") == commit, "API 运行版本不一致")
    options = json.loads(fetch(gateway, f"{prefix}api:8080/api/v1/auth/miduo-planet/options"))
    require(options.get("success") is True and isinstance(options.get("data"), dict), "登录配置未就绪")
    for endpoint in ("api:8080/health", "llmgw:8090/gw/healthz", "llmgw-serve:8091/gw/v1/healthz",
                     "llmgw-serve-b:8091/gw/v1/healthz", "llmgw-web:80/llmgw/gw/healthz",
                     "llmgw-web:80/llmgw/gw/v1/healthz", "design-opendesign:8093/healthz/ready"):
        try:
            fetch(gateway, prefix + endpoint)
        except RuntimeError:
            raise RuntimeError(f"{endpoint} 未就绪") from None


def ready(gateway, prefix, commit):
    deadline = time.monotonic() + 150
    while True:
        try:
            probe(gateway, prefix, commit)
            print(f"应用就绪，已核对 API、登录、网关双实例、控制台和设计引擎 {prefix or '正式组'}")
            return
        except (RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
            if time.monotonic() >= deadline:
                reason = str(error) if isinstance(error, RuntimeError) else type(error).__name__
                raise RuntimeError(f"应用预热超时，{reason}") from None
            time.sleep(2)


def workers(gateway):
    listing = docker("top", gateway, "-eo", "pid,args")
    pids = set(re.findall(r"(?m)^\s*(\d+)\s+nginx: worker process\b", listing))
    require(pids, "未能确认 Nginx 工作进程")
    return pids


def rotate(gateway, expected, commit):
    require(docker("exec", gateway, "readlink", "/etc/nginx/conf.d/default.conf") == expected,
            "网关未看到本次切换目标")
    previous = workers(gateway)
    docker("exec", gateway, "nginx", "-t")
    docker("exec", gateway, "nginx", "-s", "reload")
    # nginx -s reload returns before workers start or previous requests finish.
    deadline = time.monotonic() + 300
    while workers(gateway) & previous:
        require(time.monotonic() < deadline, "旧连接尚未排空，保留原服务，禁止强行中断")
        time.sleep(1)
    version = json.loads(fetch(gateway, "127.0.0.1/api/version"))
    require(not commit or version.get("actualCommit") == commit, "网关切换后版本不一致")
    fetch(gateway, "127.0.0.1:8081/llmgw/gw/v1/healthz")
    print(f"Nginx 已切换到 {expected}，原有 {len(previous)} 个工作进程均已排空")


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
    parser.add_argument("action", choices=["start", "check-relay", "ready", "rotate", "verify", "cleanup"])
    parser.add_argument("relay")
    parser.add_argument("gateway")
    parser.add_argument("root", type=Path)
    parser.add_argument("checkpoint", type=Path)
    parser.add_argument("commit")
    parser.add_argument("--compose", choices=["docker-compose", "docker compose"])
    args = parser.parse_args()
    require(re.fullmatch(r"maprelay-[0-9a-f]{16}", args.relay), "并行发布标识无效")
    args.config = args.root / "branches" / (args.relay + ".conf")
    if args.action == "start":
        start(args)
    elif args.action == "ready":
        ready(args.gateway, "", args.commit)
    elif args.action == "check-relay":
        probe(args.gateway, args.relay + "-", args.commit)
    elif args.action == "rotate":
        rotate(args.gateway, os.readlink(args.root / "default.conf"), args.commit)
    elif args.action == "verify":
        verify_preserved(args.checkpoint)
    else:
        cleanup(args)


if __name__ == "__main__":
    try:
        main()
    except (KeyError, OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        sys.exit("ERROR: " + (str(exc) if isinstance(exc, RuntimeError) else type(exc).__name__))
