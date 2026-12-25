#!/usr/bin/env python3
"""CDS 性能：生成接口清单的自测快照、上传到 CDS、发起 CDS 独立复测。

凭据与主机沿用同一技能包里的 cdscli（CDS_HOST + 项目级 Agent Key 或工作区凭据），
本脚本不保存、不打印任何密钥。

  measure   按清单向一个可访问的地址采样 GET 接口，写出快照文件（智能体自报）
  check     本地检查快照：接口数、按规则推断的分类、缺数据的项
  upload    上传快照；项目首次上传时先展示覆盖范围，需加 --yes 确认
  show      查看项目当前达标情况
  remeasure 请 CDS 自己向分支预览复测，计入达标率；--wait 等待结束
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve()
CLI_DIR = HERE.parents[2] / "cds" / "cli"
sys.path.insert(0, str(CLI_DIR))
try:
    import cdscli  # type: ignore  # noqa: E402
except ImportError:  # pragma: no cover - 技能包不完整时直接说明
    print(f"找不到 cdscli（期望在 {CLI_DIR}）。请先安装 cds 技能。", file=sys.stderr)
    sys.exit(2)

THRESHOLDS = {"login": 1500, "page": 2500, "list": 500, "detail": 300, "search": 800,
              "submit": 400, "download": 5000, "export": 60000, "stream": 1500}
NAMES = {"login": "登录", "page": "页面显示", "list": "列表加载", "detail": "详情查询", "search": "搜索",
         "submit": "交互提交", "download": "即时下载", "export": "后台导出", "stream": "流式生成"}
METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE", "PAGE")


def classify(method: str, traits: list[str]) -> str | None:
    """与 cds/src/shared/perf.ts 的 classifyPerf 同序，仅用于本地预览。"""
    t = set(traits)
    if "auth" in t: return "login"
    if "stream" in t: return "stream"
    if "attachment" in t: return "download"
    if "async-job" in t: return "export"
    if method == "PAGE": return "page"
    if method == "GET":
        if "keyword" in t: return "search"
        if "collection" in t: return "list"
        if "single" in t: return "detail"
        return None
    return "submit"


def percentile(values: list[int], p: float) -> int:
    s = sorted(values)
    if not s: return 0
    return s[min(len(s), max(1, math.ceil(p / 100 * len(s)))) - 1]


def fail(message: str, code: int = 1) -> None:
    print(message, file=sys.stderr)
    sys.exit(code)


def load_json(path: str) -> dict[str, Any]:
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        fail(f"读不了 {path}：{error}")
    if not isinstance(data, dict) or not isinstance(data.get("measurements"), list):
        fail(f"{path} 需要是包含 measurements 数组的 JSON 对象")
    return data


def api(method: str, path: str, body: Any = None, timeout: float = 30) -> Any:
    cdscli._load_local_credentials()
    status, data, _ = cdscli._request(method, path, body, timeout=timeout)
    if status >= 400 or status == 0:
        message = data.get("message") if isinstance(data, dict) else None
        fail(f"CDS 返回 {status}：{message or data}")
    return data


def project_of(args: argparse.Namespace) -> str:
    cdscli._load_local_credentials()
    project = args.project or os.environ.get("CDS_PROJECT_ID", "")
    if not project:
        fail("请用 --project 指定项目 ID")
    return urllib.parse.quote(project, safe="")


def sample(url: str, headers: dict[str, str], count: int, timeout: float) -> tuple[list[int], dict[int, int]]:
    durations: list[int] = []
    statuses: dict[int, int] = {}
    for i in range(count + 1):
        req = urllib.request.Request(url, headers={"User-Agent": "cds-perf/1", **headers})
        start = time.perf_counter()
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                resp.read()
                status = resp.status
        except urllib.error.HTTPError as error:
            status = error.code
        except (urllib.error.URLError, TimeoutError, OSError):
            status = 0
        elapsed = round((time.perf_counter() - start) * 1000)
        if i == 0:
            continue  # 预热，不计入
        statuses[status] = statuses.get(status, 0) + 1
        if 200 <= status < 400:
            durations.append(elapsed)
    return durations, statuses


def cmd_measure(args: argparse.Namespace) -> None:
    manifest = load_json(args.manifest)
    headers: dict[str, str] = {}
    for raw in args.header or []:
        name, _, value = raw.partition(":")
        if not name.strip() or not value.strip():
            fail(f"请求头格式应为 'Name: value'：{raw}")
        headers[name.strip()] = value.strip()
    base = args.base.rstrip("/") + "/"
    out: list[dict[str, Any]] = []
    for item in manifest["measurements"]:
        method = str(item.get("method", "")).upper()
        path = item.get("samplePath") or item.get("path", "")
        entry = {k: v for k, v in item.items() if k not in ("samples", "p50", "p75", "p95", "n")}
        has_params = any(c in str(item.get("path", "")) for c in "{}:") and not item.get("samplePath")
        if method != "GET" or has_params:
            if item.get("samples") or item.get("p75") is not None:
                out.append(item)
            else:
                reason = "缺少带真实参数的 samplePath" if method == "GET" else "非 GET 需在真实操作中计时，请填 samples"
                print(f"跳过 {method} {item.get('path')}：{reason}")
            continue
        durations, statuses = sample(urllib.parse.urljoin(base, path.lstrip("/")), headers, args.samples, args.timeout)
        if len(durations) < max(3, args.samples // 2):
            top = max(statuses, key=statuses.get) if statuses else 0
            print(f"跳过 GET {item.get('path')}：成功样本不足（多数返回 {top or '超时'}）")
            continue
        entry["samples"] = durations
        out.append(entry)
        category = item.get("category") or classify(method, item.get("traits") or [])
        p75 = percentile(durations, 75)
        mark = "" if not category else ("达标" if p75 <= THRESHOLDS[category] else "超标")
        print(f"GET {item.get('path')}  P75 {p75} ms  {NAMES.get(category or '', '未分类')} {mark}")
    snapshot = {k: v for k, v in manifest.items() if k != "measurements"}
    snapshot["measurements"] = out
    Path(args.out).write_text(json.dumps(snapshot, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"已写出 {args.out}：{len(out)} 个接口。这是智能体自报，上传后需 CDS 复测才计入达标率。")


def coverage(snapshot: dict[str, Any]) -> list[str]:
    rows = snapshot["measurements"]
    by: dict[str, int] = {}
    issues: list[str] = []
    for item in rows:
        method = str(item.get("method", "")).upper()
        if method not in METHODS:
            issues.append(f"{item.get('path')}：method 不在 {'/'.join(METHODS)}")
            continue
        rule = classify(method, item.get("traits") or [])
        category = item.get("category") or rule
        if item.get("category") and rule and item["category"] != rule:
            issues.append(f"{method} {item.get('path')}：提交为{NAMES[item['category']]}，规则判为{NAMES[rule]}，上传后进入分类裁决")
        by[category or "未分类"] = by.get(category or "未分类", 0) + 1
        if not item.get("samples") and item.get("p75") is None:
            issues.append(f"{method} {item.get('path')}：没有 samples 或 p75")
        if method == "GET" and any(c in str(item.get("path")) for c in "{}:") and not item.get("samplePath"):
            issues.append(f"GET {item.get('path')}：没有 samplePath，CDS 无法复测")
    lines = [f"共 {len(rows)} 个接口：" + "、".join(f"{NAMES.get(k, k)} {v}" for k, v in sorted(by.items(), key=lambda x: -x[1]))]
    lines += [f"  - {i}" for i in issues]
    return lines


def cmd_check(args: argparse.Namespace) -> None:
    print("\n".join(coverage(load_json(args.file))))


def cmd_upload(args: argparse.Namespace) -> None:
    snapshot = load_json(args.file)
    project = project_of(args)
    current = api("GET", f"/api/projects/{project}/perf")
    if not current.get("snapshots") and not args.yes:
        print("这是该项目的第一次上传。请先让用户确认下面的覆盖范围是否完整，再加 --yes 重跑：")
        print("\n".join(coverage(snapshot)))
        sys.exit(3)
    result = api("POST", f"/api/projects/{project}/perf/snapshots", snapshot)
    print(f"已上传 {result.get('count')} 个接口（快照 {result.get('snapshotId')}，记为智能体自报）。")
    print("下一步：运行 remeasure 让 CDS 独立复测，复测值才计入达标率。")


def cmd_show(args: argparse.Namespace) -> None:
    project = project_of(args)
    view = api("GET", f"/api/projects/{project}/perf")
    eps = view.get("endpoints", [])
    counted = [e for e in eps if e.get("current") and e.get("status") != "dispute"]
    ok = [e for e in counted if e.get("status") == "ok"]
    print(f"标准 {view.get('standardVersion')} · 快照 {len(view.get('snapshots', []))} 次 · 接口 {len(eps)} 个")
    print(f"计入 {len(counted)} 个，达标 {len(ok)}，超标 {len(counted) - len(ok)}，争议 {sum(1 for e in eps if e.get('status') == 'dispute')}，"
          f"未计入 {sum(1 for e in eps if e.get('status') == 'uncounted')}")
    for e in [e for e in counted if e.get("status") == "over"][: args.top]:
        print(f"  超标 {e.get('ratio', 0):.1f}x  {e.get('key')}  P75 {e['current']['p75']} ms / {NAMES[e['category']]} {THRESHOLDS[e['category']]} ms")


def cmd_remeasure(args: argparse.Namespace) -> None:
    project = project_of(args)
    body = {"branch": args.branch} if args.branch else {}
    job = api("POST", f"/api/projects/{project}/perf/remeasure", body)["job"]
    print(f"CDS 已开始复测 {job['branch']}：{job['total']} 个接口，{len(job.get('skipped', []))} 个无法直接复测。")
    if not args.wait:
        return
    while job.get("state") == "running":
        time.sleep(3)
        job = api("GET", f"/api/projects/{project}/perf/remeasure")["job"] or job
        print(f"  {job.get('done')}/{job.get('total')}  {job.get('current') or ''}")
    print(job.get("message") or job.get("state"))
    for s in job.get("skipped", []):
        print(f"  未复测 {s['key']}：{s['reason']}")
    if job.get("state") != "done":
        sys.exit(1)


def cmd_round(args: argparse.Namespace) -> None:
    project = project_of(args)
    keys = [k.strip() for k in args.key if k.strip()]
    if not keys:
        fail("请用 --key 至少指定一个目标接口，例如 --key 'GET /api/orders'")
    body: dict[str, Any] = {"title": args.title, "change": args.change or "", "keys": keys}
    if args.branch:
        body["branch"] = args.branch
    if args.commit:
        body["commitSha"] = args.commit
    saved = api("POST", f"/api/projects/{project}/perf/rounds", body)
    print(f"已登记优化「{saved.get('title')}」，针对 {len(saved.get('keys', []))} 个接口。")
    print("效果由之后第一次 CDS 复测自动判定：运行 remeasure 后，用 rounds 查看结论。")


def cmd_rounds(args: argparse.Namespace) -> None:
    project = project_of(args)
    view = api("GET", f"/api/projects/{project}/perf")
    names = {"pending": "待验证", "effective": "有效", "mixed": "有快有慢", "flat": "无明显变化", "regressed": "变慢了"}
    rounds = list(reversed(view.get("rounds", [])))[: args.top]
    if not rounds:
        print("还没有登记过优化。改完代码后用 round 登记，再 remeasure。")
    for r in rounds:
        print(f"[{names.get(r.get('verdict'), r.get('verdict'))}] {r.get('title')}  ({r.get('actor', {}).get('label', '')})")
        for e in r.get("effects", []):
            if e.get("after") is None:
                print(f"    {e['key']}  等待复测" + (f"（之前 {e['before']} ms）" if e.get("before") is not None else ""))
            else:
                print(f"    {e['key']}  {e.get('before')} ms -> {e['after']} ms  {e.get('delta', 0) * 100:+.0f}%"
                      + ({"in": "  进入标准线", "out": "  跌出标准线"}.get(e.get("crossed"), "")))


def main() -> None:
    parser = argparse.ArgumentParser(prog="cds_perf", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    m = sub.add_parser("measure", help="按清单采样 GET 接口，写出快照")
    m.add_argument("--base", required=True, help="可访问的服务地址，例如本地 http://127.0.0.1:5000")
    m.add_argument("--manifest", required=True)
    m.add_argument("--out", default="perf-snapshot.json")
    m.add_argument("--samples", type=int, default=12)
    m.add_argument("--timeout", type=float, default=15)
    m.add_argument("--header", action="append", help="'Name: value'，可多次")
    m.set_defaults(run=cmd_measure)
    c = sub.add_parser("check", help="本地检查快照覆盖范围")
    c.add_argument("--file", required=True)
    c.set_defaults(run=cmd_check)
    u = sub.add_parser("upload", help="上传快照（智能体自报）")
    u.add_argument("--project")
    u.add_argument("--file", required=True)
    u.add_argument("--yes", action="store_true", help="用户已确认首次上传的覆盖范围")
    u.set_defaults(run=cmd_upload)
    s = sub.add_parser("show", help="查看达标情况")
    s.add_argument("--project")
    s.add_argument("--top", type=int, default=10)
    s.set_defaults(run=cmd_show)
    r = sub.add_parser("remeasure", help="请 CDS 独立复测")
    r.add_argument("--project")
    r.add_argument("--branch", help="默认是项目的默认分支（记为发布后验证）")
    r.add_argument("--wait", action="store_true")
    r.set_defaults(run=cmd_remeasure)
    o = sub.add_parser("round", help="登记一次优化（做了什么、针对哪些接口）")
    o.add_argument("--project")
    o.add_argument("--title", required=True, help="一句话写明做了什么")
    o.add_argument("--change", help="改动说明，可选")
    o.add_argument("--key", action="append", default=[], help="目标接口，形如 'GET /api/orders'，可多次")
    o.add_argument("--branch")
    o.add_argument("--commit")
    o.set_defaults(run=cmd_round)
    v = sub.add_parser("rounds", help="查看优化轮次与自动判定")
    v.add_argument("--project")
    v.add_argument("--top", type=int, default=10)
    v.set_defaults(run=cmd_rounds)
    args = parser.parse_args()
    args.run(args)


if __name__ == "__main__":
    main()
