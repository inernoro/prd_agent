#!/usr/bin/env python3
"""只读核对 PRD Agent 仓库和主用 CDS 的镜像构建范围。依赖 PyYAML 和 cdscli 的现有授权。

git fetch origin main
CDS_HOST=https://cds.miduo.org python3 cds/scripts/check-live-build-scopes.py origin/main

退出码 0 表示一致，1 表示漂移，2 表示核对未完成。不会导入配置或重启服务。
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys

import yaml

ROOT = Path(__file__).resolve().parents[2]
PROJECT = "prd-agent"
HOST = "https://cds.miduo.org"


def paths(values):
    if values is None:
        return set()
    if not isinstance(values, list) or any(not isinstance(x, str) or not x.strip() for x in values):
        raise ValueError("无效的构建范围")
    return {x.strip() for x in values}


def compare(compose, profiles):
    live = {p["id"]: p for p in profiles if p["projectId"] == PROJECT}
    differences = []
    checked = []
    for service, modes in compose["x-cds-deploy-modes"].items():
        expected = modes.get("express", {})
        if expected.get("prebuilt") is not True:
            continue
        pid = f"{service}-{PROJECT}"
        checked.append(pid)
        profile = live.get(pid)
        if not profile:
            differences.append(dict(profile=pid, error="缺少构建配置"))
            continue
        mode = (profile.get("deployModes") or {}).get("express") or {}
        if mode.get("prebuilt") is not True or mode.get("dockerImage") != expected["image"]:
            differences.append(dict(profile=pid, error="极速模式或镜像模板不一致"))
        labels = compose["services"][service].get("labels") or {}
        top = labels.get("cds.build-scope")
        if not paths(expected.get("buildScope")):
            raise ValueError("仓库未声明极速模式构建范围")
        # 模式覆盖顶层，单模式的服务也可能直接使用顶层。两处不能取并集。
        for field, want, got in (
            ("express.buildScope", expected["buildScope"], mode.get("buildScope")),
            ("buildScope", top.split(",") if top else [], profile.get("buildScope")),
        ):
            wanted, actual = paths(want), paths(got)
            if wanted != actual:
                differences.append(dict(profile=pid, field=field, missing=sorted(wanted - actual),
                                        extra=sorted(actual - wanted)))
    if not checked:
        raise ValueError("未找到可核对的服务")
    return {"checked": sorted(checked), "differences": differences}


def read_profiles():
    if os.environ.get("CDS_HOST", "").rstrip("/") != HOST:
        raise ValueError("请指定主用 CDS")
    spec = importlib.util.spec_from_file_location("cdscli", ROOT / ".claude/skills/cds/cli/cdscli.py")
    api = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(api)
    if api._cds_base().rstrip("/") != HOST:
        raise ValueError("CDS 目标不一致")

    def get(path):
        status, data, _ = api._request("GET", path, follow_redirects=False, fatal_network_errors=False)
        if status != 200:
            raise RuntimeError("读取 CDS 配置失败")
        return data

    project = get("/api/projects/" + PROJECT)
    if project.get("id") != PROJECT or project.get("githubRepoFullName") != "inernoro/prd_agent":
        raise ValueError("目标项目不符")
    return get("/api/build-profiles?project=" + PROJECT)["profiles"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("revision", help="仓库提交或已更新的远端跟踪分支")
    args = parser.parse_args()
    try:
        sha = subprocess.check_output(["git", "rev-parse", "--verify", "--end-of-options",
                                       args.revision + "^{commit}"], cwd=ROOT, text=True).strip()
        compose = yaml.safe_load(subprocess.check_output(["git", "show", sha + ":cds-compose.yml"], cwd=ROOT))
        report = compare(compose, read_profiles())
    except (OSError, subprocess.CalledProcessError, ValueError, RuntimeError, TypeError,
            AttributeError, KeyError, yaml.YAMLError) as error:
        # 异常可能包含原始配置，避免将其打印到日志。
        print("核对未完成，请检查提交、Compose 格式、主用站点和读取权限", type(error).__name__, file=sys.stderr)
        return 2
    print(json.dumps({"commit": sha, **report}, ensure_ascii=False))
    return int(bool(report["differences"]))


if __name__ == "__main__":
    sys.exit(main())
