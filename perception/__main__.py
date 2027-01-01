"""Independent observation, operator hand-off and optional targeted delivery."""

import argparse
from contextlib import closing
import fcntl
import json
import os
import re
from pathlib import Path
from queue import Empty, Queue
from threading import Thread
import signal
import sqlite3
import sys
import time

from . import acceptance, changes, control, duty, healing, literary, literary_api, literary_audit, receipts
from .analysis import DIRECT_PERIOD, LEVELS, stamp
from .ledger import TTL, history, open_db, refresh_delivery, report, review, take
from .sources import CDS, MAP, WEBHOOK, clock, collect, identifier

PERIOD = {"admission": 10, "overview": 60, "map": DIRECT_PERIOD, "inspections": 300, "board": 3600, "boardReference": 3600,
          "janitor": 300, "blocks": 60, "dispatch": 300, "verifier": 60, "builds": 300, "buildOutcomes": 300,
          "handoffs": 60, "streams": 600}
STATIC_SECONDS = 30
REVIEWS = {"tested": "本地验证通过，待线上复核", "investigated": "已核查，持续观察", "incomplete": "已核查，待补证据"}
EVENTS = {"opened": "立项", "taken": "接手", "reviewed": "核查", "changed": "变化",
          "blocked": "确认拦截", "block-revised": "拦截复核", "correlated": "关联",
          "escalated": "升级", "interrupted": "恢复中断", "closed": "结案"}
WORK = {"business": "排查业务", "monitor": "排查监控", "verify": "复核现场"}


def heartbeat(path, now):
    """Check the live writer and its publication. Never probe downstream or refresh old observations."""
    try:
        with (path / "watch.lock").open("rb") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
                return False  # An unlocked file may be left by a terminated process.
            except BlockingIOError:
                pass
            data = json.loads((path / "view/perception.json").read_bytes())
            start, end = data["generatedAt"], data["expiresAt"]
            return (data["version"] == 1 and type(start) is int and type(end) is int
                    and start <= now + 5000 and 0 < end - start <= TTL["overview"] and end > now)
    except (KeyError, ValueError, OSError, TypeError, RecursionError):
        return False


def channels(projects, diagnose=False, compare_board=False):
    if "admission-only" in projects:
        return ["admission"]
    result = ["overview"]
    if MAP in projects:
        result.extend(["map", "inspections"])
        if diagnose:
            result.append("board")
            if compare_board:
                result.append("boardReference")
    if CDS in projects and diagnose:
        result.extend(["streams", "handoffs", "janitor", "blocks"])
        if MAP in projects:
            result.extend(["dispatch", "verifier", "builds", "buildOutcomes", "admission"])
    return result


def show(data, structured=False):
    if structured:
        print(json.dumps(data, ensure_ascii=False), flush=True)
        return
    if isinstance(data, list):
        for row in data:
            detail = row["detail"]
            if row["kind"] in ("blocked", "block-revised"):
                description = (f"首条已核实的部署拦截 {stamp(detail['first'])}。"
                               if detail.get("eligible", True) else
                               "已核实部署受阻，首次拦截时间或先后关系不足以计算提前量。")
            else:
                description = " ".join(filter(None, [detail.get("title") or detail.get("owner"),
                    WORK.get(detail.get("work")), REVIEWS.get(detail.get("result")), detail.get("evidence")]))
            print(stamp(row["at"]), row["id"], EVENTS.get(row["kind"], row["kind"]), description)
        return
    if data.get("literary"):
        journey = data["literary"]
        if journey["feed"] != "off":
            print("MAP 文学创作 · 最近 15 分钟 ·", journey["feed"])
            for lane in journey["lanes"]:
                if lane["tasks"]:
                    print(f"  {lane['signal']}  {lane['tasks']} 个任务，完整回读 {lane['complete']}，核验超时 {lane['pending']}")
    if queue := data.get("admission"):
        if queue["state"] == "gap":
            print("MAP 预览启动队列待核对，当前没有可靠读数。")
        else:
            print(f"MAP 预览启动队列 · {stamp(queue['at'])} · 预算内可用 {queue['available']} MB · "
                  f"{queue['operations']} 次部署共 {queue['starts']} 个服务等待内存。")
            if queue.get("failedReservedMB"):
                print(f"在当前启动门槛中，{queue['failedReservedMB']} MB 由失败单预留。核实容器和创建回执前保留预算。")
    if data["sourceAt"]:
        print(f"CDS 正式环境 · {stamp(data['sourceAt'])} · {data['total']} 个订阅目标 · "
              f"{data['red']} 红 · {data['unknown']} 未知")
    elif "overview" in data["sources"]:
        print("CDS 当前读数不可用，不能确认监控状态。")
    for card in data["cases"]:
        progress = REVIEWS.get(card.get("review"), "已接手" if card["taken"] else "待接手")
        if not card.get("review") and card["trail"].get("reviewedAt"):
            progress = "风险有变化，需重新核查"
        print(f"{card['id']}  {LEVELS[card['state']]}  {card['projectId']}  {card['title']}  "
              f"{progress}\n  {card['evidence']} {card['action']}")
        if card["trail"].get("firstFailureAt"):
            seconds = round((card["trail"]["firstFailureAt"] - card["openedAt"]) / 1000)
            print(f"  预告比首次异常采样早 {seconds//60} 分 {seconds%60} 秒。")
        if card["trail"].get("firstBlockedAt"):
            seconds = round((card["trail"]["firstBlockedAt"] - card["openedAt"]) / 1000)
            print(f"  预告比首条已核实的部署拦截早 {seconds//60} 分 {seconds%60} 秒。")
    for case in data.get("closed", []):
        print(case, "已采到两次独立通过，结束跟踪。")
    followup = data.get("buildFollowup")
    if followup:
        print(f"近一小时 MAP 构建超时 {followup['observed']} 个。已运行 {followup['running']}，"
              f"已取消 {followup['cancelled']}，失败 {followup['failed']}，终态待确认 {followup['pending']}。"
              f"失败中阶段等待超时 {followup['wait']}，本地产物未确认 {followup['artifact']}。")
    if data["quiet"]:
        print(f"{len(data['quiet'])} 项无有效样本，未据此派发故障。")
    if data["gaps"]:
        print("采集缺口", "、".join(sorted(set(c["title"] for c in data["gaps"]))))
    reference = data["sources"].get("boardReference")
    if reference and reference["outcome"] != "ok":
        print("CDS main 榜单对照不可用。正式环境结论仍以正式数据为准。")
    verifier = data["sources"].get("verifier")
    if verifier and verifier["outcome"] != "ok":
        print("镜像核验明细不完整，无法排除其他排队风险。")
    sys.stdout.flush()


def dispatch_sample(record):
    """Identify a changed production count, never trigger branch lookups from a stale summary."""
    if record["source"] != "overview" or record["outcome"] != "ok" or record["data"]["stale"]:
        return None
    return max((r["at"] for r in record["data"]["rows"]
                if r["project"] == CDS and r["component"] == WEBHOOK and not r["empty"]
                and not r["unavailable"] and r["value"] is not None and 0 < r["at"] <= record["at"]), default=None)


def readings(projects, options, once=False, receipt_key=None):
    """Keep at most one reader per source. A stuck socket cannot delay the clock or process exit."""
    inbox = Queue()
    selected = channels(projects, options.diagnose, getattr(options, "compare_board", False))
    if "admission-only" in projects and getattr(options, "deployment_results", False):
        selected.append("buildOutcomes")
    folder = os.getenv("PERCEPTION_LITERARY_DIR") if MAP in projects and "admission-only" not in projects else None
    if getattr(options, "literary_only", False):
        selected = []
    remote = getattr(options, "literary_api", None)
    if folder or remote:
        selected.append("literary")
    periods = {name: PERIOD.get(name, 600) for name in selected}
    if folder or remote:
        periods["literary"] = 1
    literary_version, next_scan = None, 0
    recheck = healing.LocalRecheck()
    due = dict.fromkeys(periods, 0)
    last_dispatch = 0
    stream_started = stream_after = 0
    active, deadlines = set(), {}
    stopped = object()
    if not once:
        for sig in (signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, lambda *_: inbox.put(stopped))

    def reader(name, cursor):
        if name == "literary":
            result = remote.read(cursor, options.timeout, once) if remote else literary.read(folder)
        else:
            result = collect(name, projects, options.timeout, receipt_key=receipt_key if name == "inspections" else None,
                             state_dir=getattr(options, "state_dir", None))
        inbox.put((result, time.monotonic()))

    def timed_out(name):
        started, _ = deadlines.pop(name)
        return dict(source=name, started=started, at=clock(), outcome="timeout", data=None)

    tick = time.monotonic() + STATIC_SECONDS
    while True:
        if "streams" in due and stream_after > stream_started:
            # A request already in flight can predate the handoff. Keep the newest
            # boundary until that request returns, even if it missed its deadline.
            due["streams"] = min(due["streams"], time.monotonic() + max(0, stream_after-clock())/1000)
        for name in list(due):
            if name not in active and time.monotonic() >= due[name]:
                if name == "literary" and folder and not once:
                    version = literary.fingerprint(folder, include_publisher=True)
                    if version == literary_version and time.monotonic() < next_scan:
                        due[name] = time.monotonic()+periods[name]
                        continue
                    literary_version, next_scan = version, time.monotonic()+15
                due.pop(name)
                active.add(name)
                deadlines[name] = (clock(), time.monotonic()+options.timeout)
                if name == "streams":
                    stream_started = deadlines[name][0]
                # The reader may persist private HTTP facts. Only the main loop advances a cursor.
                cursor = remote.cursor() if remote and name == "literary" else None
                Thread(target=reader, args=(name, cursor), daemon=True, name="read-"+name).start()
        if once and not deadlines:
            return
        wake = min([tick, *due.values(), *(end for _, end in deadlines.values())])
        try:
            message = inbox.get(timeout=max(0, wake-time.monotonic()))
        except Empty:
            for name, (_, end) in list(deadlines.items()):
                if time.monotonic() >= end:
                    yield timed_out(name)
            if time.monotonic() >= tick:
                tick = time.monotonic() + STATIC_SECONDS
                if not once:
                    yield None
            continue
        if message is stopped:
            return
        record, finished = message
        name = record["source"]
        active.remove(name)
        if not once:
            delay = periods[name]
            if name == "literary":
                outcome = record["outcome"] if name in deadlines and finished < deadlines[name][1] else "timeout"
                if remote:
                    delay = remote.next_delay(outcome, options.timeout)
                elif folder:
                    next_scan = finished + recheck.delay(outcome)
            due[name] = finished + delay
        if name not in deadlines:
            continue
        if finished >= deadlines[name][1]:
            yield timed_out(name)
        else:
            deadlines.pop(name)
            if not once and name == "handoffs" and record["outcome"] == "ok":
                # Only a completed v2 readiness receipt can advance a large log query.
                # Leave two seconds for the final forwarder entries to reach the log.
                ready = max((end for _, end in record["data"] if 0 <= record["at"]-end < PERIOD["streams"]*1000),
                            default=0)
                if ready:
                    stream_after = max(stream_after, ready+2000)
            if name == "dispatch":
                last_dispatch = record["at"]
            elif "dispatch" in due and not once:
                # If the monitor has sampled again since the last branch read, advance the next
                # scheduled lookup once. Replaying a summary must not multiply requests.
                if (dispatch_sample(record) or 0) > last_dispatch:
                    due["dispatch"] = 0
            yield record


def signature_of(card):
    dispatch = card.get("previousDispatch", card)
    return (card["state"], card["taken"], card.get("review"), card.get("remainingPoints"),
            card.get("bursts"), card.get("unmatched"), card["trail"].get("firstBlockedAt"),
            dispatch.get("lastFailureAt"), card.get("lastFailureCount"), card.get("verifierSince"),
            dispatch.get("activeDispatch"), dispatch.get("activeBlocked"),
            card.get("noticeFailedAt"), card.get("noticeDenied"), card.get("noticeCount"),
            card.get("noticeAcceptedAt"), card.get("inspectionStage"))


def poll(db, path, projects, options, workers=()):
    previous = last_lane = last_builds = None
    for record in readings(projects, options, receipt_key=receipts.key_for(db)):
        if any(not worker.is_alive() for worker in workers):
            raise ValueError("值班服务异常退出，请核查进程并恢复。")
        data = report(db, projects, clock(), records=[record] if record else [], path=path,
                      required=() if record or options.literary_only else channels(projects))
        signature = {c["id"]: signature_of(c) for c in data["cases"]}
        journey = data.get("literary", {})
        lane = (journey.get("feed"), [(x["tasks"], x["pending"], x["complete"], x["events"][-1:],
                                      x["last"]) for x in journey.get("lanes", [])])
        builds = data.get("buildFollowup")
        if (previous != signature or lane != last_lane or builds != last_builds) and (signature or data["sourceAt"] or journey or builds):
            changed = [c for c in data["cases"] if (previous or {}).get(c["id"]) != signature[c["id"]]]
            closed = sorted((previous or {}).keys() - signature.keys())
            show(dict(data, cases=changed, closed=closed), options.json)
            previous, last_lane, last_builds = signature, lane, builds



def parser():
    root = argparse.ArgumentParser(prog="python3 -m perception", description="独立感知服务 · 早于客户发现问题",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""在项目根目录运行，使用 Python 3.10 及以上的 Linux 或 macOS 环境。
  python3 -m perception check --diagnose
  python3 -m perception watch --diagnose
  python3 -m perception status

通过环境变量设置 CDS_HOST 与只读 PERCEPTION_CDS_KEY（或 AI_ACCESS_KEY），
以及 MAP_PROD_HOST。使用 HTTPS 站点根地址。只采集已授权的正式目标。
可将状态目录下的 view 子目录只读挂载到 CDS，设置 CDS_PERCEPTION_VIEW_DIR
指向挂载点。使用有读取权限的同一用户。不要挂载账本和凭据。
需要榜单对照时，核对 MAP_CDS_MAIN_HOST 为 CDS main 的业务根地址，
使用 --diagnose --compare-board。对照读数不能确认正式环境恢复。
check 和 status 返回 2 表示采集缺口或执行失败。风险以事件状态为准。
接手和复核只写入本地账本。默认不外发，watch --duty 才会启用获准的定向投递。""")
    root.add_argument("--state-dir", type=Path, default=Path(os.getenv("PERCEPTION_STATE_DIR", "perception/.state")),
                      help="独占状态目录，默认使用 PERCEPTION_STATE_DIR 或 perception/.state")
    root.add_argument("--project", action="append", choices=(CDS, MAP), help="限制目标，可重复。默认同时观测 MAP 和 CDS。")
    root.add_argument("--json", action="store_true", help="输出结构化数据")
    root.add_argument("--timeout", type=int, choices=range(1, 31), default=12, metavar="SECONDS",
                      help="每个来源每轮的总时限，1 至 30 秒，默认 12 秒")
    subs = root.add_subparsers(dest="command", required=True)
    for name, description in (("check", "立即采样、判断和复核"), ("watch", "独立常驻，按源采集并定期盘查")):
        cmd = subs.add_parser(name, help=description)
        if name == "watch":
            cmd.add_argument("--duty", action="store_true", help="按显式授权的信号范围定向通知主备值班人")
            cmd.add_argument("--control-socket", type=Path, help="通过独立的本地 Unix 套接字接受 CDS 值班接手与复核")
        cmd.add_argument("--diagnose", action="store_true", help="另查状态流、磁盘、部署拦截、镜像核验、归档和公开榜单时效")
        cmd.add_argument("--compare-board", action="store_true", help="诊断时附上 CDS main 的公开榜单对照")
    subs.add_parser("status", help="只读最近结论，离线检查时效")
    reads = subs.add_parser("literary-audit", help="查看最近 20 次文学信号读取的脱敏响应证据")
    reads.add_argument("--attempt", type=int, help="仅核对一次读取编号")
    source_reads = subs.add_parser("source-audit", help="按来源或编号核对最近 20 次采集的脱敏响应证据")
    source_reads.add_argument("--attempt", type=int, help="仅核对一次采集编号")
    source_reads.add_argument("--source", choices=sorted(PERIOD), help="只查看指定采集来源")
    scoring = subs.add_parser("acceptance", help="用独立事故清单核算提前量、漏报和无效实收")
    scoring.add_argument("manifest", type=Path)
    change = subs.add_parser("changes", help="核对已订阅的正式变更、启动与定向受理状态")
    change.add_argument("--audit", metavar="ID", help="按变更编号查看每次投递的脱敏响应证据")
    delivery = subs.add_parser("duty-status", help="查看定向通知受理、实收和升级状态")
    delivery.add_argument("case", nargs="?")
    confirm = subs.add_parser("duty-receipt", help="凭独立证据登记设备实收，不代替人工接手")
    confirm.add_argument("delivery")
    confirm.add_argument("--sha256", required=True)
    audit = subs.add_parser("duty-audit", help="查看单次投递的脱敏尝试记录")
    audit.add_argument("delivery")
    subs.add_parser("heartbeat", help="仅核对常驻进程和摘要时效，数据源故障不影响进程心跳")
    trail = subs.add_parser("history", help="最近 100 条处置记录")
    trail.add_argument("case", nargs="?")
    ack = subs.add_parser("take", help="接手一项风险，仅写入本地账本")
    ack.add_argument("case")
    ack.add_argument("--owner", required=True)
    ack.add_argument("--work", choices=["business", "monitor", "verify"], required=True)
    verify = subs.add_parser("review", help="登记核查结果和脱敏证据摘要，不关闭事件")
    verify.add_argument("case")
    verify.add_argument("--owner", required=True)
    verify.add_argument("--result", choices=REVIEWS, required=True)
    verify.add_argument("--sha256", required=True)
    root.add_argument("--literary-only", action="store_true", help="仅消费 MAP 文学创作信号，使用独立的状态目录")
    root.add_argument("--isolated", action="store_true", help="隔离文学创作演练，仅允许本机回环投递")
    root.add_argument("--admission-only", action="store_true", help="仅读取 MAP 预览启动队列，使用独立的状态目录")
    root.add_argument("--deployment-results", action="store_true", help="在队列独立观测时额外只读核对 MAP 部署结果与预留")
    return root


def main():
    args = parser().parse_args()
    os.umask(0o077)
    projects = tuple(sorted(set(args.project or [CDS, MAP])))
    if args.isolated and not args.literary_only:
        raise ValueError("隔离演练请使用 --literary-only --isolated 和独立的状态目录。")
    if args.deployment_results and (not args.admission_only or args.command not in ("watch", "check")):
        raise ValueError("--deployment-results 只适用于 --admission-only 的 watch 或 check。")
    if args.admission_only:
        if args.project or args.literary_only or getattr(args, "diagnose", False) or getattr(args, "duty", False):
            raise ValueError("队列独立观测仅支持 MAP 和 CDS 联合只读，不能与其他采集或投递选项混用。")
        projects = (CDS, MAP, "admission-only")
    if args.literary_only:
        if args.project or getattr(args, "diagnose", False):
            raise ValueError("仅文学创作模式不能同时指定项目或 CDS 诊断。")
        if args.command in ("watch", "check") and not (os.getenv("PERCEPTION_LITERARY_DIR") or os.getenv("PERCEPTION_LITERARY_ORIGIN")):
            raise ValueError("请设置 PERCEPTION_LITERARY_DIR 只读目录或 PERCEPTION_LITERARY_ORIGIN 接口。")
        projects = (MAP, "literary-only", "isolated") if args.isolated else (MAP, "literary-only")
    if getattr(args, "compare_board", False) and (not args.diagnose or MAP not in projects):
        raise ValueError("榜单对照需包含 MAP 项目并开启 --diagnose。")
    path = args.state_dir
    if args.command == "heartbeat":
        ok = heartbeat(path, clock())
        print(json.dumps({"alive": ok}) if args.json else "感知进程运行中，摘要有效。" if ok else "未确认常驻进程或摘要已失效。")
        return 0 if ok else 2
    if args.command not in ("check", "watch") and not (path / "state.sqlite3").is_file():
        raise ValueError("尚无观测记录，请先运行 check 或 watch。")
    with closing(open_db(path, projects)) as db:
        if args.command in ("watch", "check") and not args.admission_only:
            args.literary_api = literary_api.bind(db, projects)
        if args.command == "watch":
            with open(path / "watch.lock", "a") as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    raise ValueError("同一状态目录已有感知进程。") from None
                if args.duty:
                    # Replay available signals first: a case may have recovered while we were offline.
                    folder = os.getenv("PERCEPTION_LITERARY_DIR")
                    startup = [literary.read(folder)] if folder and MAP in projects else []
                    if args.literary_api:
                        startup = [args.literary_api.read(args.literary_api.cursor(), args.timeout, once=True)]
                    report(db, projects, clock(), records=startup, path=path,
                           required=() if args.literary_only else channels(projects))
                with control.workers(path, projects, args) as workers:
                    poll(db, path, projects, args, workers)
            return
        if args.command == "acceptance":
            result = acceptance.evaluate(db, args.manifest, clock())
            print(json.dumps(result, ensure_ascii=False, indent=None if args.json else 2))
            return 0
        if args.command in ("literary-audit", "source-audit"):
            if args.attempt is not None and not 0 < args.attempt < 2**63:
                raise ValueError("请指定有效的读取编号。")
            attempts = (literary_api.audit(db, args.attempt) if args.command == "literary-audit"
                        else literary_audit.source_audit(db, args.attempt, args.source))
            print(json.dumps(attempts, ensure_ascii=False, indent=None if args.json else 2))
            return 0 if attempts else 2
        if args.command == "changes":
            if args.audit is not None:
                attempts = changes.audit(db, args.audit)
                print(json.dumps(attempts, ensure_ascii=False, indent=None if args.json else 2))
                return 0 if attempts else 2
            result = changes.status(db)
            print(json.dumps(result, ensure_ascii=False, indent=None if args.json else 2))
            source = result["source"]
            return 0 if source and source["state"] == "ok" and clock()-source["at"] < 45_000 else 2
        if args.command.startswith("duty-"):
            if args.command == "duty-receipt":
                duty.receive(db, args.delivery, args.sha256, clock())
                refresh_delivery(db, path)
                print('{"recorded": true}' if args.json else "已登记本次实收凭据。")
            else:
                rows = duty.status(db, args.case) if args.command == "duty-status" else duty.audit(db, args.delivery)
                print(json.dumps(rows, ensure_ascii=False, indent=None if args.json else 2))
            return
        if args.command == "history":
            show(history(db, args.case), args.json)
            return
        if args.command in ("take", "review"):
            if not identifier(args.owner) or len(args.owner) > 48:
                raise ValueError("接手人须使用 1 至 48 位的值班代号。")
            if args.command == "take":
                take(db, args.case, args.owner, args.work, clock())
            else:
                if not re.fullmatch("[0-9a-f]{64}", args.sha256):
                    raise ValueError("请提供核查证据的 SHA-256 摘要。")
                review(db, args.case, args.owner, args.result, args.sha256, clock())
            show(history(db, args.case), args.json)
            return
        records = []
        if args.command == "check":
            records = list(readings(projects, args, once=True, receipt_key=receipts.key_for(db)))
        data = report(db, projects, clock(), records=records, path=path if records else None,
                      required=() if args.literary_only else channels(projects))
        show(data, args.json)
        if args.admission_only:
            return 2 if not data.get("admission") or data["gaps"] else 0
        if (not data["sourceAt"] and not args.literary_only) or data["gaps"] or (
                MAP in projects and data["literary"]["feed"] != "ok" and (
                    args.literary_only or os.getenv("PERCEPTION_LITERARY_DIR")
                    or db.execute("SELECT 1 FROM literary_cursor").fetchone())):
            return 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except ValueError as exc:
        print(exc, file=sys.stderr)
        sys.exit(2)
    except (OSError, sqlite3.Error) as exc:
        print(f"本地感知账本读写失败（{type(exc).__name__}），请检查目录权限及容量。", file=sys.stderr)
        sys.exit(2)
