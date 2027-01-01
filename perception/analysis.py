"""Deterministic decisions on time-stamped facts. No network, notifications or clock reads."""

from datetime import datetime, timezone

from .sources import (BOARD, CATALOG, CDS, CORE_CHECK, DISK, EXTRA, IMAGE, INSPECTION, LIVE, MAP,
                      MODEL_CHECK, PUBLISHER, STUCK, VERIFIER, WEBHOOK, WIDGET)

MINUTE = 60_000
HOUR = 60 * MINUTE
LEVELS = {"warn": "预告", "failed": "异常", "check": "待核查", "gap": "采集缺口",
          "quiet": "无样本", "verifying": "恢复待确认", "ok": "正常", "closed": "已复核"}
NAMES = {
    "host.resource-sample": "CDS 资源采样完整性",
    "host.disk-sample": "CDS 磁盘采样完整性",
    "release.change-journal": "正式变更记录",
    "active-models.route-health": "在用模型路由可用性",
    DISK: "CDS 磁盘容量", WEBHOOK: "代码推送派发", WIDGET: "预览状态连接",
    "self.bundle-stale": "CDS 前端版本", VERIFIER: "部署镜像核验", STUCK: "在途部署进度",
    BOARD: "模型榜快照", CATALOG: "模型选择目录",
    PUBLISHER: "文学创作信号发布",
    INSPECTION + "active-models-48h": "在用模型巡检",
    INSPECTION + "core-business-48h": "核心业务巡检",
    IMAGE + "default-route": "生图默认路由", IMAGE + "recent-outcomes": "生图调用结果",
    IMAGE + "latency": "生图响应耗时", IMAGE + "requests": "生图调用量",
}
SOURCE_NAMES = {"overview": "CDS 监控中心", "map": "MAP 直接观测", "inspections": "巡检台账"}
# The slash is outside the CDS target alphabet. This key only exists in the private ledger.
DIRECT = "/map"
DIRECT_PERIOD = 300
DIRECT_TTL = 15 * MINUTE


def source_issue(outcome, source):
    """Explain the failed observation without exposing upstream error bodies or inferring an outage."""
    if outcome == "ok":
        return "订阅范围没有返回目标。", "核对项目范围与启用的正式订阅。"
    if outcome == "audit":
        return "采集响应凭证没有写入，本次读数未采用。", "核对独立账本的容量、权限与可写状态。"
    if outcome in ("http-401", "http-403", "not-configured"):
        return ("未配置采集来源或读凭据。" if outcome == "not-configured" else "读取权限不足。"), "核对来源和项目只读权限。"
    if outcome.startswith("http-") and len(outcome) == 8 and outcome[5:].isascii() and outcome[5:].isdigit():
        action = ("先核对 MAP 就绪检查，再复测深度检查，分别确认各项业务状态。"
                  if source == "map" else "核对服务就绪状态并复查此来源，保留原事件。")
        return f"采集请求返回 HTTP {outcome[5:]}，本次未取得有效读数。", action
    return {
        "timeout": "超过采集时限。", "transport": "连接失败或响应不完整。",
        "contract": "返回内容缺少必要字段或格式不符。", "too-large": "响应超过采集容量。",
        "stale": "来源没有提供新的有效样本。", "expired": "上次采集结果已经过期。",
    }.get(outcome, "没有获取到有效的新读数。"), "检查来源、时效和采集进程心跳。"


def stamp(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime("%m-%d %H:%M:%S UTC") if ms else "暂无记录"


def recent(at, now, ttl):
    return bool(at and -5000 <= now - at <= ttl)


def phase(row, now):
    """A red incident and a current observation are separate pieces of evidence."""
    ttl = DIRECT_TTL if row["target"] == DIRECT else row["interval"] * 1000 + 2 * MINUTE
    if row["unavailable"] or not recent(row["at"], now, ttl):
        return "gap"
    if row["empty"]:
        return "quiet"
    if row["up"] is None or row["code"] in (401, 403) or row["status"] == "unknown" and row["up"]:
        return "gap"
    if row["up"]:
        return "verifying" if row["status"] == "down" else "ok"
    return "failed" if row["status"] == "down" else "warn"


def item(project, key, state, title, evidence, action, at, targets=()):
    return dict(projectId=project, environment=LIVE, key=key, state=state, title=title,
                evidence=evidence, action=action, observedAt=at, targetIds=list(targets), facts=[])


def match_handoffs(log, windows):
    """Correlation is supporting evidence, never grounds for subtracting an alert."""
    counts = {}
    resets = 0
    for at, reset, n in log.get("samples", []):
        matches = [start for start, end in windows if start <= at <= end]
        if len(matches) == 1:
            start = matches[0]
            counts[start] = counts.get(start, 0) + n
            if reset:
                resets += n
    return [dict(at=at, count=n) for at, n in sorted(counts.items())], resets


def disconnect_at(extra):
    log = extra.get("streams")
    return log.get("retained", log).get("last", 0) if log else 0


def newer_disconnect(row, extra, now):
    last = disconnect_at(extra)
    return (row["project"] == CDS and row["component"] == WIDGET and
            row["at"] < last <= now and now - last < 6 * HOUR)


def verifier_risk(row, extra, now):
    if row["project"] == CDS and row["component"] == VERIFIER:
        risk = extra.get("verifier", {}).get("pending")
        if risk and recent(risk["last"], now, 2 * MINUTE):
            return risk
    return None


def newer_rejection(row, extra, now):
    blocks = extra.get("blocks")
    return (row["project"] == CDS and row["component"] == DISK and blocks
            and blocks["count"] and row["at"] < blocks["last"] <= now
            and now - blocks["last"] < 6 * HOUR)


def newer_dispatch(row, extra, now):
    d = extra.get("dispatch")
    return (row["project"] == CDS and row["component"] == WEBHOOK and d and not d.get("ambiguous")
            and d.get("active") and row["at"] < d.get("lastActiveAt", 0) <= now)


def reclaim_evidence(extra, now):
    """Report what the image pass actually confirmed. A zero error count cannot establish cleanup."""
    j = extra.get("janitor", {})
    if not j.get("partial") or not recent(j.get("at"), now, 2 * HOUR):
        return ""
    text = f"上轮盘点有 {j['unknown']} 个镜像对象未确认" if j.get("unknown") else "上轮镜像盘点不完整"
    delta = j.get("delta")
    if delta is not None and delta <= 0:
        text += "，可用空间未增加"
    return text + "。"


def association_evidence(sync, now):
    if not recent(sync.get("ended"), now, 48 * HOUR):
        return ""
    return {
        "publication_mismatch": "Agent 总榜与分项发布日期不同，保留旧快照。",
        "missing_model_association": "Agent 总榜中的模型缺少分项，保留旧快照。",
    }.get(sync.get("agentIssue"), "")


def reference_evidence(reference, production, now):
    """A reference can explain an existing finding, never confirm or clear one."""
    coverage = reference.get("coverage", {})
    count = coverage.get("checked")
    if not count or count != coverage.get("total") or count != production.get("total"):
        return ""
    current = count - coverage["fetchOverdue"]
    text = f"CDS main 对照中，{current}/{count} 个榜单在 48 小时内抓取。"
    issue = association_evidence(reference.get("sync", {}), now)
    return text + ("对照实例的 " + issue if issue else "")


def facts(row, extra):
    """Comparable, sanitized readings behind a finding. No fabricated intermediate events."""
    name = row["component"]
    value, limit = row["value"], row["limit"]
    if row["project"] == CDS:
        if name == DISK and value is not None and limit is not None:
            result = [("磁盘已用", f"{value}%"), ("部署冻结线", f"{limit}%")]
            j = extra.get("janitor")
            if j:
                result.append(("工作盘可用", f"{j['free'] / (1024**3):.1f} GiB"))
            return result
        if name == WEBHOOK:
            d = extra.get("dispatch")
            if d and not d.get("ambiguous") and d.get("checked", 0) >= row["at"]:
                return [("监控未闭环", f"{value} 项" if value is not None else "缺少样本"),
                        ("可见已归档", f"{d['archived']} 项"), ("可见活跃", f"{d['active']} 项")]
        if name == WIDGET:
            log = extra.get("streams")
            if log and value is not None:
                return [("监控采样", f"{value} 次"), ("本次查询", f"{log['count']} 次"),
                        ("同秒最多", f"{log['peak']} 次")] if log.get("peak") else []
    if row["project"] == MAP:
        plan = extra.get("inspections", {}).get(name)
        if plan:
            return [("上轮纳入", f"{plan['checked']} 项"), ("结果未知", f"{plan['unknown']} 项"),
                    ("上轮失败", f"{plan['failed']} 项")]
        direct = extra.get("map", {}).get(name) if row["target"] == DIRECT else None
        if direct:
            if name == CATALOG and direct.get("selectors") and direct.get("duplicates"):
                return [("检查选择器", f"{direct['selectors']} 个"), ("目录冲突", f"{direct['value']} 处"),
                        ("物理模型重复", f"{direct['duplicates']} 处")]
            value = direct["value"]
        if name == BOARD and value is not None and limit is not None and value != 9999:
            coverage = (direct or {}).get("coverage") or extra.get("board") or {}
            if coverage.get("checked") and limit == 48:
                return [("已核对", f"{coverage['checked']}/{coverage['total']} 榜"),
                        ("数据过期", f"{coverage['stale']} 榜"), ("抓取超期", f"{coverage['fetchOverdue']} 榜")]
            return [("快照年龄", f"{value:g} 小时"), ("最长允许", f"{limit:g} 小时")]
    return []


def signal_key(row):
    if row["project"] == MAP:
        if row["component"].startswith(INSPECTION):
            return row["target"] + "/" + row["component"]
        if row["component"] in EXTRA:
            return "map." + row["component"]
    return row["target"]


def classify(row, now, extra):
    project, name, at = row["project"], row["component"], row["at"]
    level = phase(row, now)
    title = NAMES.get(name, "自检数据源" if row.get("collection") else "订阅目标")
    if project == CDS and name == "healing.collector":
        title = "CDS 自愈采集与诊断"
    key = signal_key(row)
    value, limit = row["value"], row["limit"]
    newer = newer_disconnect(row, extra, now) or newer_dispatch(row, extra, now)
    direct = extra.get("map", {}).get(name) if row["target"] == DIRECT else None

    def finding(state, text, action, heading=title, when=None):
        result = item(project, key, state, heading, text, action, at if when is None else when, [row["target"]])
        if project == CDS and name == DISK and "blocks" in extra:
            # A late log can correct a milestone even after the pressure has subsided.
            result["_rejections"] = extra["blocks"]
        if project == CDS and name == WIDGET:
            result["_streamLast"] = disconnect_at(extra)
        if project == CDS and name == VERIFIER:
            result["_verifier"] = extra.get("verifier")
        if state in ("warn", "failed", "check"):
            result["facts"] = [dict(label=label, value=v) for label, v in facts(row, extra)]
            if result["observedAt"] > row["at"]:
                result.update(sampledAt=row["at"], recheckedAt=result["observedAt"])
        return result

    if name == "release.change-journal" and project == CDS and level in ("warn", "failed"):
        return finding(level, "正式变更日志不可写、积压或已有遗漏。发布与重启通知可能不完整。",
                       "检查挂载和磁盘空间，按发布单和启动时间核对缺口，再核实逐次投递回执。")
    if project == CDS and name == "healing.collector" and level in ("warn", "failed") and value == 1:
        # A sticky flag covers a recent failure too. It cannot prove a lost record or a failed repair.
        return finding(level, "自愈系统近期在采集、读取历史或诊断时遇到故障，记录可能不完整。",
                       "核对待写入、未确认和丢弃计数，检查历史读取与诊断队列。按原业务请求复测。")
    if name == "host.disk-sample" and project == CDS and level in ("warn", "failed"):
        return finding("check", "磁盘读数不完整，当前最高占用仅涵盖可读取的挂载点。",
                       "检查仓库、工作目录和 Docker 数据目录的挂载与权限，补齐读数后再确认部署空间。")
    if name == "host.resource-sample" and project == CDS and level in ("warn", "failed"):
        return finding("check", "资源采样过期、时间无效或近 10 分钟出现过缺测，不能据此判断内存不足。",
                       "核对资源热点与最近一次完整采样，再检查对应部署的实际等待原因。")
    if name == PUBLISHER and project == MAP and level in ("warn", "failed"):
        return finding(level, "发布心跳缺失或近期丢失信号。采集有缺口，暂时无法判断新的创作任务是否成功。",
                       "核对挂载权限、磁盘余量和写入队列，恢复后用新任务验证保存与回读。",
                       "文学创作信号发布中断")
    if name == "active-models.route-health" and project == MAP and level in ("warn", "failed"):
        if value == 9999 or value is None:
            return finding("check", "没有取得可用的路由盘查结果。", "核查目录读取和探测器状态。")
        if value > 0:
            return finding(level, f"{value:g} 个已绑定的逻辑模型没有可选路由。尚未核实具体请求是否失败。",
                           "核对供给、平台与熔断状态，按受影响业务的原路径复测。")
    if name == DISK and project == CDS:
        blocks = extra.get("blocks")
        crossed = (level not in ("gap", "quiet") and row["op"] == "lt" and value is not None
                   and limit is not None and value >= limit)
        if crossed or newer_rejection(row, extra, now):
            text = f"磁盘已用 {value}%，达到 {limit}% 冻结线。" if crossed else ""
            heading, action = "新部署有被拦截的风险", "检查磁盘治理结果，确认新部署是否被拦截。"
            confirmed = blocks and blocks["count"] and recent(blocks["last"], now, 6 * HOUR)
            if confirmed:
                heading = "磁盘保护已拦截部署"
                text += f"近 6 小时{'至少' if blocks['truncated'] else ''} {blocks['count']} 次部署请求因磁盘保护被拒绝（HTTP 507）。"
                if blocks.get("uncertainFirst"):
                    text += "另有拒绝记录时间或原因不明，首次拦截时间待核实。"
                action = "检查回收与扩容条件。解除冻结后，核实未派发的提交和部署结果。"
            text += reclaim_evidence(extra, now)
            when = max(at if crossed else 0, blocks["last"]) if confirmed else at
            case = finding("failed", text, action, heading, when)
            if crossed:
                case["thresholdAt"] = at
            else:
                case["blockedOnly"] = True
            if confirmed:
                case["blocks"] = blocks
            if level in ("gap", "quiet"):
                case.update(inputGap=True, facts=[])
            return case

    if name == VERIFIER and project == CDS:
        queue = extra.get("verifier")
        risk = verifier_risk(row, extra, now)
        # A read of one project's queue can give a head start. It cannot clear or
        # attribute a global count, which includes recently ended timeouts.
        global_count = level in ("failed", "warn") and value is not None and value > 0
        original = f"CDS 采到 {value:g} 项停滞或近期超时。" if global_count else ""
        if risk:
            if level in ("gap", "quiet"):
                original = "原监控缺少有效样本。"
            seconds = (queue["checked"] - risk["since"]) // 1000
            subject = "设计服务镜像" if risk["design"] else "同一批镜像"
            text = (f"MAP 一次部署已核验 {risk['done']}/{risk['total']} 项。{subject}连续 {risk['rounds']} 轮等待拉取回执。"
                    f"截至复核已有 {seconds // 60} 分 {seconds % 60} 秒无进展。")
            text += "满 5 分钟将达到停滞告警线。" if seconds < 300 else "已达到 5 分钟停滞告警线。"
            state = "failed" if level == "failed" else "warn"
            title = "部署镜像核验停滞" if global_count else "部署镜像核验持续等待"
            case = finding(state, original + text, "核对原拉取任务是否结束、回执是否入账。避免并发补拉。", title,
                           max(at, risk["last"]))
            case.update(verifierRef=risk["ref"], verifierSince=risk["since"],
                        sampledAt=at, recheckedAt=queue["checked"],
                        facts=[dict(label="核验进度", value=f"{risk['done']} / {risk['total']}"),
                               dict(label="连续等待", value=f"{risk['rounds']} 轮"),
                               dict(label="停滞告警线", value="5 分钟")])
            if level == "failed" and global_count and risk["since"] + 5 * MINUTE <= at <= queue["checked"]:
                case["thresholdAt"] = at
            if level in ("gap", "quiet"):
                case["inputGap"] = True
            return case
        if global_count:
            return finding(level, original + "包含核验无进展满 5 分钟的部署和近 15 分钟因核验停滞结束的部署。",
                           "查看 CDS 系统事件，区分仍在等待和已经超时结束的任务。", "部署镜像核验异常")

    if project == CDS and name == STUCK and level in ("warn", "failed") and value is not None and value > 0:
        text = f"CDS 采样有 {value} 个在途部署超过 45 分钟或心跳已停超过 10 分钟。"
        subset = extra.get("builds")
        if subset and recent(subset["checked"], now, 6 * MINUTE):
            text += (f"另查 MAP 构建子集，{subset['total']} 个中有 {subset['silent']} 个心跳超时、"
                     f"{subset['old']} 个在途超时，去重后 {subset['stalled']} 个。")
            if subset["silent"] and "staleEvent" in subset:
                missing = subset["silent"] - subset["recentEvent"] - subset["staleEvent"]
                text += (f"心跳超时的构建中，{subset['recentEvent']} 个近 10 分钟有新事件，"
                         f"{subset['staleEvent']} 个事件也已超时。")
                if subset["lastEnv"]:
                    text += f"其中 {subset['lastEnv']} 个最后记录为环境配置。"
                if missing:
                    text += f"另有 {missing} 个缺少可比的事件时间。"
            if subset["partial"]:
                text += "部分构建记录或时间缺失。"
        card = finding(level, text, "先核对构建输出和最近心跳，再查进程交接与任务终态。无心跳不能证明已停止。",
                       "在途部署长时间未更新")
        card["facts"] = [dict(label="原监控", value=f"{value} 个"), dict(label="心跳超时线", value="10 分钟"),
                         dict(label="在途超时线", value="45 分钟")]
        return card

    if project == MAP and name == IMAGE + "requests" and value is None and row["code"] == 200 and not row["empty"]:
        return finding("gap", "生图调用日志没有有效读数，无法判断实际调用量。", "核对网关日志读取与采样权限。",
                       "生图日志采集缺口")
    if level == "gap" and not newer:
        return finding(level, "缺少有效的新读数，旧结论保留。", "检查采集周期、授权与探针心跳。")
    if project == MAP and name == IMAGE + "latency" and (level == "quiet" or value == 0):
        return finding("quiet", "缺少最近一次成功生图的有效耗时。", "等待有耗时记录的成功生图。")
    if level == "quiet" and not newer:
        if name == "self.bundle-stale" and project == CDS:
            return finding(level, "本次没有可比对的前端版本。", "核对启动或自更新进度，等待新版本读数。")
        return finding(level, "本窗口没有有效样本。", "等待新的业务结果。")
    if level == "verifying" and not newer:
        if name == WEBHOOK and project == CDS:
            return finding(level, "最新派发计数已通过，监控仍在确认恢复。",
                           "等待连续有效采样，另按提交核对曾受阻的部署结果。")
        return finding(level, "最新一次检查通过，原事故仍未关闭。", "继续核对下一次独立采样。")

    if name == DISK and project == CDS and value is not None and limit is not None and row["op"] == "lt":
        # Align with the existing CDS active reclamation tier. No time-to-full extrapolation.
        if value >= 85:
            text = f"磁盘已用 {value}%，距 {limit}% 冻结线仅 {limit-value:g} 个百分点。"
            action = "核对镜像与构建缓存占用，并检查自动回收结果。"
            reclaim = reclaim_evidence(extra, now)
            if reclaim:
                text += reclaim
                action = "先核对镜像扫描结果和引用保护记录，再评估扩容。"
            case = finding("warn", text, action, "构建与部署接近冻结线")
            case["remainingPoints"] = limit - value
            return case

    if name.startswith(INSPECTION) and project == MAP:
        plan = extra.get("inspections", {}).get(name)
        if plan and plan.get("enabled") is False:
            return finding("gap", "计划已停用，历史结果不能证明当前业务状态。",
                           "核对替代检查是否覆盖原业务。", title + "已停用")
        if not plan and "inspections" in extra and name in (CORE_CHECK, MODEL_CHECK):
            return finding("check", "监控仍有订阅，本次巡检台账未返回对应计划。",
                           "核对计划归属和监控订阅。", title + "缺少台账")
        if plan:
            due = plan["due"]
            if now > due:
                record = f"上次回填 {stamp(plan['received'])}。"
                if plan.get("runnerUnavailable"):
                    record += "上轮报告执行环境不可用。"
                if plan["checked"]:
                    record += f"纳入 {plan['checked']} 项，{plan['failed']} 项失败，{plan['unknown']} 项未知。"
                if plan.get("skipped"):
                    record += f"另跳过 {plan['skipped']} 项" + ("，包括文学创作、保存与回读。" if plan.get("literarySkipped") else "。")
                action = ("核查执行器能否持续运行，补测创作、保存与回读。" if plan.get("literarySkipped")
                          else "检查执行记录和逐项回填。不能凭逾期判业务故障。")
                return finding("check", record, action,
                               title + "回填逾期")
            # A timely upload only proves freshness. Never use a fresh monitor
            # sample as a substitute for the outcome of an individual check.
            if name in (CORE_CHECK, MODEL_CHECK) and (plan.get("businessFailed") or plan.get("businessUnknown")):
                details = f"巡检已按时回填，业务检查 {plan['businessFailed']} 项失败、{plan['businessUnknown']} 项未知。"
                if name == CORE_CHECK and plan.get("literaryFailed"):
                    details += "文学创作、保存与回读未通过。"
                return finding("check", details, "核对逐项记录，在原入口复测。未确认前不判业务中断。",
                               title + "结果待核查", max(at, min(now, plan["received"])))
            if 0 <= due - now <= row["interval"] * 1000:
                return finding("warn", f"最早一项将在 {stamp(due)} 到期。",
                               "在下次监控采样前核对执行器和回填进度。", title + "即将到期")
            if level == "failed":
                return finding("verifying", "台账已更新，监控仍保留上次逾期。", "等待同一检查采到新的结果。")
        elif level != "ok":
            return finding("check", "巡检完成时间或逐项记录超期。", "先查执行记录，再查回填链路。", title + "回填逾期")

    if direct:
        if name == CATALOG and direct["status"] == "fail" and direct.get("duplicates") and direct["duplicates"] == value:
            entries = direct.get("entries", [])
            known = len(entries) == value
            subject = "、".join(entries) if known else f"MAP 的 {value} 个选择器"
            return finding("failed", subject + "各自重复列出了同一物理模型。",
                           "核对默认项、能力与实际线路，仅合并等价选项并复测入口。",
                           "生图模型重复展示" if known else "模型选择器重复展示", at)

    if name == BOARD and project == MAP and value is not None and limit is not None:
        sync = (direct or {}).get("sync") or {}
        sync_errors = ""
        if recent(sync.get("ended"), now, 48 * HOUR):
            if sync.get("source") or sync.get("storage"):
                sync_errors = f"本实例最近一轮有 {sync['source'] or 0} 项来源异常、{sync['storage'] or 0} 项存储异常。"
                sync_errors += association_evidence(sync, now)
            elif sync.get("phase") == "failed" or sync.get("other"):
                sync_errors = "本实例最近一轮执行异常。"
        if value == 9999:
            return finding("check", "榜单缺失或读取失败，无法计算年龄。" + sync_errors, "先核对榜单覆盖和数据库读取。", when=at)
        if value > limit:
            oldest = f"{int(value // 24)} 天 {int(value % 24)} 小时" if value >= 72 else f"{value:g} 小时"
            evidence = f"最旧榜单已有 {oldest}，时限 {limit:g} 小时。"
            coverage = (direct or {}).get("coverage") or extra.get("board") or {}
            action = "核对正式环境的同步任务、上游发布日期与落库结果。"
            if coverage.get("checked") and limit == 48:
                if coverage["stale"] == coverage["fetchOverdue"] == coverage["checked"] == coverage["total"]:
                    evidence = f"正式环境 {coverage['total']} 个榜单均超过 48 小时未抓取新快照，最旧已有 {oldest}。"
                else:
                    evidence += f"复核 {coverage['checked']}/{coverage['total']} 个榜单，{coverage['stale']} 个已过期。"
                    if coverage["fetchOverdue"]:
                        evidence += f"{coverage['fetchOverdue']} 个榜单的抓取时间超期。"
                if coverage["fetchOverdue"]:
                    action = "核查正式环境的自动同步任务，确认超期榜单是否成功写入。"
                elif coverage["stale"]:
                    evidence += "抓取时间均在时限内，过期的是上游发布日期。"
                    action = "核对上游最近发布的批次和日期。"
                evidence += reference_evidence(extra.get("boardReference", {}), coverage, now)
            if sync.get("phase") == "running":
                evidence += "当前实例正在同步。"
            elif sync.get("phase") == "inactive":
                evidence += "本实例不负责同步。"
                action = "定位负责同步的实例，核对最近一轮的执行和入库结果。"
            return finding("failed", evidence + sync_errors, action, "模型榜数据过期", at)
        # The worker waits 24 hours *after* each run. Only warn when the current
        # snapshot may expire before then. A partial failure need not affect the oldest board.
        if sync_errors and recent(sync["ended"], now, 24 * HOUR):
            hours_left = 24 - (now - sync["ended"]) / HOUR
            if value + hours_left >= limit:
                return finding("warn", sync_errors + f"最旧快照已 {value:g} 小时，下轮同步前可能达到 {limit:g} 小时时限。",
                               "逐榜核对同步结果，确认最旧榜单能否及时更新。", "模型榜有过期风险", at)
        if level == "ok" and value + row["interval"] / 3600 > limit:
            return finding("warn", f"数据已 {value:g} 小时，按当前快照可能在下次采样前超过 {limit:g} 小时。",
                           "检查最近一次同步是否成功。", "模型榜即将过期", at)

    if name == WEBHOOK and project == CDS and (level != "ok" or newer):
        d = extra.get("dispatch")
        if d and not d.get("ambiguous") and d.get("checked", 0) < at:
            text = f"监控采到 {value} 项未闭环。" if value is not None else ""
            case = finding("check", text + "分支明细早于这次采样，暂不判断哪些分支仍受阻。",
                           "等待新的分支明细，核对归档时间和同一提交的部署结果。", "派发状态待复核")
            # Keep the comparison baseline so an unchanged recheck cannot revoke a review.
            case["previousDispatch"] = dict(checkedAt=d["checked"], activeDispatch=d["active"],
                                            activeBlocked=d.get("diskBlocked", 0), lastFailureAt=d.get("lastActiveAt", 0))
            return case
        if d and d.get("active") and not d.get("ambiguous"):
            n = d.get("diskBlocked", 0)
            missing = level in ("gap", "quiet") or value is None
            text = "原监控缺少有效样本。" if missing else f"原采样 {value} 项。"
            text += f"复核时可见 {d['active']} 项活跃派发未闭环，另有 {d['archived']} 项已归档。"
            if n:
                text += f"其中 {n} 项活跃派发明确因磁盘冻结被拒绝。"
            last = d.get("lastActiveAt", 0)
            case = finding("check", text, "核对每个提交的部署记录，结果不明的派发不能重复执行。",
                           "活跃分支派发受阻", max(at, last))
            case.update(activeDispatch=d["active"], activeBlocked=n, lastFailureAt=last)
            if d.get("checked") and at:
                case.update(sampledAt=at, recheckedAt=d["checked"])
            if missing:
                case.update(inputGap=True, facts=[])
            return case
        if d and not d.get("ambiguous") and d["archived"] and not d["active"] and d["archived"] == value:
            code = f"其中 {d['archived507']} 项曾因空间不足被拒绝。" if d["archived507"] else ""
            case = finding("check", f"可见范围内 {value} 项派发失败发生在分支归档前。{code}",
                           "比对全部分支的待派发数，保留历史记录。", "疑似归档分支遗留告警")
            if d.get("checked") and at:
                case.update(sampledAt=at, recheckedAt=d["checked"])
            return case
        return finding("check", "仍有未闭环的代码推送。", "核对提交、归档时间和部署记录，避免重复派发。")

    if name == WIDGET and project == CDS and (value is not None or newer):
        log = extra.get("streams")
        if level != "ok" or newer:
            missing = level in ("gap", "quiet") or value is None
            original = "原监控缺少有效样本。" if missing else f"原采样 {value} 次。"
            detail = original
            if log:
                detail += f"复核近 6 小时{'至少' if log['truncated'] else ''} {log['count']} 次，其中 {log['reset']} 次连接重置。"
            case = finding("check", detail, "检查当前状态流是否重新收到数据。历史断连无法证明仍在中断。",
                           "预览进度曾断连", disconnect_at(extra) if newer else at)
            if missing:
                case.update(inputGap=True, facts=[])
            if log and log.get("checked"):
                case.update(sampledAt=at, recheckedAt=log["checked"])
                observed = log.get("retained", log)
                if not observed["count"] and log["count"] and any(not t or t > now for t, _, _ in log.get("samples", [])):
                    case["evidence"] += "部分日志时间不可核实，暂不关联交接。"
                    return case
                if observed.get("last"):
                    case["lastFailureAt"] = observed["last"]
                    if observed.get("samples"):
                        case["lastFailureCount"] = sum(n for t, _, n in observed["samples"] if t == observed["last"])
                total = observed["count"]
                count = "至少" if log["truncated"] else ""
                description = f"{original}近 6 小时复核{count} {total} 次失败，"
                if observed is not log and observed["samples"] != log["samples"]:
                    description = (f"{original}本次查询返回{count} {log['count']} 次。"
                                   f"近 6 小时账本去重后至少 {total} 次失败，")
                    case["evidence"] = description + f"其中 {observed['reset']} 次连接重置。"
                windows = extra.get("handoffs", [])
                bursts, resets = match_handoffs(observed, windows)
                if bursts:
                    linked = sum(b["count"] for b in bursts)
                    other = total - linked
                    # Keep the text if the full breakdown exceeds the CDS view contract.
                    if len(bursts) <= 20 and total <= 5000:
                        case.update(bursts=bursts, unmatched=other)
                    case["evidence"] = (description +
                                        f"{linked} 次落在 {len(bursts)} 次 CDS 自更新交接期间，"
                                        f"其中有 {resets} 次连接重置。另有 {other} 次未匹配。")
                    case["action"] = "核对交接前旧流的收尾和新连接的首条数据。"
                    if other:
                        case["action"] += f"另查未匹配的 {other} 次失败。"
                established = sum(n for at_ms, n in observed.get("openAborts", [])
                                  if sum(start <= at_ms <= end for start, end in windows) != 1)
                if established:
                    case["evidence"] += f"其中 {established} 次在状态流建立后中断，无法确认哪一端先断开。"
                    case["action"] = "核对交接时的收尾和重连记录。检查中断前浏览器与上游各自的关闭时间。"
            return case

    if name == IMAGE + "requests" and value == 0 and project == MAP:
        return finding("quiet", "窗口内没有真实生图调用。", "等待真实样本，单独核对路由。")
    if level == "ok":
        return finding("ok", "最新有效读数通过。", "")
    evidence = "本次探测未通过。"
    if value is not None and limit is not None:
        operator = {"eq": "等于", "lte": "不超过", "gte": "不低于", "gt": "大于", "lt": "小于"}.get(row["op"], "满足阈值")
        evidence = f"当前值 {value:g}，预期{operator} {limit:g}。"
    return finding(level, evidence, "核对本次读数、业务结果和最近变更。")


def combine_targets(group):
    """Coalesce one incident without letting an unrelated passing sibling hide a failure."""
    if len(group) == 1:
        return group[0]
    order = ("failed", "warn", "check", "gap", "verifying", "quiet", "ok")
    lead = min(group, key=lambda c: (order.index(c["state"]), -c["observedAt"], c["targetIds"]))
    affected = [c for c in group if c["state"] in ("failed", "warn", "check")]
    if not affected:
        affected = [c for c in group if c["state"] == lead["state"]]
    targets = sorted({t for c in affected for t in c["targetIds"]})
    # The ledger confirms each affected target independently, never a min/max across siblings.
    samples = {t: c["observedAt"] for c in affected for t in c["targetIds"]}
    return dict(lead, targetIds=targets, _samples=samples)


def link_map(group, key, metric, template, now, extra):
    """Share one incident, but keep each failed observer's own confirmation clock."""
    if not metric or not recent(metric["at"], now, DIRECT_TTL):
        return combine_targets(group) if group else None
    failed = metric["status"] == "fail" or key == BOARD and metric["status"] == "warn"
    value = metric["value"]
    missing_count = key == IMAGE + "requests" and value is None
    no_result = (key in (IMAGE + "latency", IMAGE + "recent-outcomes") and metric["status"] == "warn"
                 and value in (None, 0))
    limit = 48 if key == BOARD else metric.get("limit") or template.get("limit")
    if key == IMAGE + "latency" and metric["status"] == "warn" and limit and value and value > limit > 0:
        failed = True
    if not (failed or metric["status"] == "pass" or missing_count or no_result
            or (key == IMAGE + "requests" and value == 0 and metric["status"] == "warn")):
        return combine_targets(group) if group else None
    row = dict(project=MAP, component=key, target=DIRECT, interval=DIRECT_PERIOD,
               unavailable=False, empty=no_result, status="down" if failed else "up", up=not failed,
               at=metric["at"], value=value, code=200,
               op="lte" if key == IMAGE + "latency" else template.get("op", ""), limit=limit)
    probe = classify(row, now, extra)
    combined = combine_targets([probe, *group])
    samples = combined.setdefault("_samples", {DIRECT: metric["at"]})
    # Public IDs are navigation links only. An unaffected subscription is never
    # allowed to confirm that the independent probe has recovered.
    combined["targetIds"] = sorted(samples.keys() - {DIRECT}) or sorted(t for c in group for t in c["targetIds"])
    if DIRECT in samples and probe["state"] in ("failed", "warn", "check"):
        if group and all(c["state"] == "ok" for c in group):
            combined["evidence"] += "MAP 直接观测仍有异常，CDS 本次通过。"
            combined["action"] = "沿两路分别复查。" + combined["action"]
    # A valid current result is compatible with a risk before the next CDS poll.
    # It can contradict a recorded failure, but it cannot turn a forecast into a recovery.
    elif (probe["state"] == "ok" and combined["state"] == "failed"
          and metric["at"] >= max(samples.values())):
        combined.update(state="verifying", facts=[], evidence="MAP 直接复核已通过，监控仍保留上次失败。",
                        action="等待原监控用新样本确认。")
    return combined


def inspection_delivery(card, name, notice, now):
    """One inspection case can carry evidence about both the runner and its notification."""
    failure, acceptance = notice.get("failedAt", 0), notice.get("acceptedAt", 0)
    if not 0 < failure <= now:
        return
    if failure < acceptance <= now:
        card["noticeAcceptedAt"] = acceptance
        note = f"{stamp(acceptance)} 已记录通知受理回执，尚未验证设备送达。"
        card["evidence"] += note
        if card["state"] == "ok" and card["observedAt"] <= acceptance:
            card.update(state="verifying", evidence=note,
                        action="等待回执之后的两次独立监测读数。")
        return
    denied = notice.get("denied", False)
    count = notice.get("count", 1)
    if count > 1:
        unresolved = f"最近一次通知失败在 {stamp(failure)}。共 {count} 条通知线路待核实。"
        if denied:
            unresolved += "其中有通知目标未获授权。"
    else:
        unresolved = f"{stamp(failure)} 巡检通知失败。" + ("记录显示通知目标未获授权。" if denied else "")
    action = ("核对指定收件人的配置和授权。" if denied else "查验本次通知失败原因。")
    if card["state"] in ("gap", "quiet"):
        card["inputGap"] = True
    if card["state"] in ("ok", "verifying"):
        card.update(title=NAMES.get(name, "巡检") + "通知失败", evidence="", action="")
    card.update(state="check", noticeFailedAt=failure, noticeDenied=denied, noticeCount=count,
                observedAt=max(card["observedAt"], failure),
                evidence=card["evidence"] + unresolved + "未见后续受理回执。",
                action=card["action"] + action + "确认后续受理凭据和设备送达情况。")
    card["facts"] = card["facts"][:2] + [dict(label="巡检通知", value="目标未授权" if denied else "失败")]


def inspection_coverage(plans, rows, now):
    """Include the two agreed plans even after retirement removes their monitor subscriptions."""
    subscribed = {r["component"] for r in rows if r["project"] == MAP}
    checks = []
    for kind, name in (("core", CORE_CHECK), ("models", MODEL_CHECK)):
        plan = plans.get(name, {})
        state = ("missing" if not plan else "disabled" if plan.get("enabled") is False
                 else "unsubscribed" if name not in subscribed else "overdue" if now > plan["due"]
                 else "current")
        failure = plan.get("lastNoticeFailed", 0)
        checks.append(dict(kind=kind, state=state, checked=plan.get("checked", 0), skipped=plan.get("skipped", 0),
                           failed=plan.get("failed", 0), unknown=plan.get("unknown", 0),
                           readbackSkipped=kind == "core" and bool(plan.get("literarySkipped")),
                           noticeFailed=0 < failure <= now, completedAt=plan.get("last", 0)))
    return checks


def analyze(sources, projects, now, ttl, receipts=None):
    """The worker and an offline query both use the same source-expiration rules."""
    cards = []
    extra = {}
    overview = None
    for source, response in sources.items():
        outcome = response["outcome"]
        if outcome == "ok" and not recent(response["at"], now, ttl.get(source, 15 * MINUTE)):
            outcome = "expired"
        if source == "map" and outcome == "ok" and not any(
                f["status"] != "unknown" and recent(f["at"], now, DIRECT_TTL)
                for f in response["data"].values()):
            outcome = "stale"
        if source == "overview" and outcome == "ok":
            data = response["data"]
            if data["stale"] or not recent(data["at"], now, ttl["overview"]):
                outcome = "stale"
            else:
                overview = data
        elif outcome == "ok":
            extra[source] = (dict(response["data"], checked=response["at"])
                             if source in ("streams", "dispatch", "verifier", "builds") else response["data"])
        if source in SOURCE_NAMES:
            scope = projects if source == "overview" else (MAP,)
            for project in scope:
                missing = source == "overview" and not any(t["project"] == project for t in (overview or {}).get("rows", []))
                bad = outcome != "ok" or missing
                problem, action = source_issue(outcome, source) if bad else ("采集正常。", "")
                at = overview["at"] if source == "overview" and overview else response["at"]
                cards.append(item(project, "source." + source, "gap" if bad else "ok", SOURCE_NAMES[source],
                                  problem, action, at))

    rows = (overview or {}).get("rows", [])
    details = {}
    if "inspections" in extra and MAP in projects:
        coverage = inspection_coverage(extra["inspections"], rows, now)
        details["inspectionCoverage"] = coverage
        # Without a subscription there is no target to page. Keep one review
        # task, separate from the retired plan's historical notification.
        if overview:
            for entry in coverage:
                if entry["state"] not in ("unsubscribed", "current", "overdue"):
                    continue
                name = CORE_CHECK if entry["kind"] == "core" else MODEL_CHECK
                plan = extra["inspections"][name]
                missing = entry["state"] == "unsubscribed"
                if missing and not (entry["noticeFailed"] or plan.get("businessFailed") or plan.get("businessUnknown")):
                    continue
                cards.append(item(MAP, "subscription." + name, "check" if missing else "ok",
                                  NAMES[name] + "缺少订阅" if missing else NAMES[name] + "已订阅",
                                  "计划已启用，监控中心未纳入此项。" + ("上次巡检通知失败。" if entry["noticeFailed"] else "")
                                  if missing else "已在监控中心核对到对应订阅。",
                                  "核对订阅范围和通知授权。" if missing else "", overview["at"]))
    by_id = {r["target"]: r for r in rows}
    grouped = {}
    templates = {}
    for row in rows:
        name = row["component"]
        notice = {}
        plan = {}
        if row["project"] == MAP and name.startswith(INSPECTION):
            plan = extra.get("inspections", {}).get(name, {})
            notice = (receipts or {}).get(name, plan.get("notice", {}))
            if "confirmations" in notice:
                accepted = notice["confirmations"].get(signal_key(row))
                notice = dict(failedAt=notice["failedAt"], acceptedAt=accepted) if accepted else {}
        parent = by_id.get(row["parent"])
        if parent and parent["project"] == row["project"] and phase(parent, now) not in ("ok", "verifying"):
            # One collection outage must not create one business incident per dependent metric.
            if not (newer_disconnect(row, extra, now) or newer_rejection(row, extra, now)
                    or newer_dispatch(row, extra, now) or verifier_risk(row, extra, now)
                    or notice.get("failedAt") and not notice["failedAt"] < notice.get("acceptedAt", 0) <= now):
                continue
            row = dict(row, unavailable=True)
        result = classify(row, now, extra)
        if plan:
            remaining = plan["due"] - now
            result["inspectionStage"] = ("overdue" if remaining < 0 else
                                         "soon" if remaining <= row["interval"] * 1000 else "current")
        if notice:
            inspection_delivery(result, name, notice, now)
        if row["project"] == MAP and name in EXTRA:
            grouped.setdefault(name, []).append(result)
            templates.setdefault(name, row)
        else:
            cards.append(result)

    # MAP remains an independent input even while the CDS control plane is unavailable.
    probes = extra.get("map", {})
    for name in sorted(grouped.keys() | probes.keys()):
        linked = link_map(grouped.get(name, []), name, probes.get(name), templates.get(name, {}), now, extra)
        if linked:
            cards.append(linked)

    return {"generatedAt": now, "sourceAt": (overview or {}).get("at"), "total": len(rows),
            "red": sum(r["status"] == "down" for r in rows),
            "unknown": sum(r["status"] == "unknown" for r in rows), "cards": cards, **details}
