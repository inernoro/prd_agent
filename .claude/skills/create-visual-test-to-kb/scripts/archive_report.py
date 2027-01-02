#!/usr/bin/env python3
"""验收 · 报告归档（项目无关，配置驱动）。

职责分离（2026-06-25）：验收能力归 CDS 验收中心，技能不再分流到 MAP 知识库。
报告永远按项目入库 CDS；MAP 等系统通过知识库开放协议（peer-sync）从 CDS 拉取展示。

正式验收输出模式（由 acceptance.config.json 的 report.mode 决定，缺省 = cds）：
  - cds（默认主路）：截图先进入 CDS 内容寻址资产库，Markdown 写作源引用不可变图片地址
    → 交互 HTML → POST /api/reports，
    按项目 + 文件夹归类，带 verdict / tier / 部署上下文元数据 → 出 /reports 直达深链。
    依赖 env：CDS_HOST + (CDS_PROJECT_KEY 或 AI_ACCESS_KEY)。
  - local / doc-store：正式归档入口会明确拒绝。离线文件只能显式传
    --local-diagnostic 生成诊断草稿，以免调用方把本地草稿误记为已完成验收。

用法：
  python3 archive_report.py \
    --config <acceptance.config.json> \
    --target "知识库订阅保存双通道" \
    --report-kind "功能验收" \
    --title-focus "知识库订阅保存" \
    --report-date "2026-07-23" \
    --verdict pass --tier L2 \
    --report-md <报告正文.md，速览卡+九段，正文里用 {{EVIDENCE}} 占位> \
    --manifest <harness 产出的 manifest.json：[{name,caption,path}]> \
    [--branch xxx --commit xxx --pr 922]
"""
import argparse, json, os, subprocess, datetime, re, shutil, time, base64, tempfile, html, hashlib, sys
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urlencode

_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)
import design_acceptance_bridge as _design_bridge
import design_ledger_view as _ledger_view
import report_quality_rules as _quality_rules

LOCAL_DEFAULT_OUT_DIR = "/tmp/map-acceptance-local"
REPORT_KINDS = (
    "功能验收",
    "每日验收",
    "PR验收",
    "Commit验收",
    "分支验收",
    "缺陷复测",
    "视觉回归",
    "发布验收",
    "规范演练",
)


def require_cds_report_mode(mode):
    """Reject delivery paths that cannot produce an immutable online report."""
    if mode != "cds":
        raise ValueError(
            "[归档拒绝] 正式验收报告只允许 report.mode=cds，并且必须完成线上 verify-open；"
            f"当前 mode={mode!r}。本地文件只能作为独立诊断草稿，不能由正式归档入口交付。"
        )


def resolve_report_execution_mode(mode, local_diagnostic=False):
    """Select an explicit delivery or diagnostic path without implicit fallback."""
    if local_diagnostic:
        if mode != "local":
            raise ValueError(
                "[诊断拒绝] --local-diagnostic 只接受 report.mode=local；"
                f"当前 mode={mode!r}。正式 CDS 归档请移除该参数。"
            )
        return "local"
    require_cds_report_mode(mode)
    return "cds"

DAILY_REQUIRED_SECTIONS = (
    "结论分层",
    "缺陷分级速览",
    "昨日工作总结",
    "改动规模与深度预算",
    "标记法则与验收标准",
    "PR/commit 到结果映射",
    "覆盖矩阵",
    "截图回读检查",
    "重试记录",
    "未发布状态",
)

DAILY_CONCLUSION_FIELDS = (
    "产品质量",
    "验收完整性",
    "综合结论",
    "发布建议",
    "判定性质",
)

# 「给你的一页结论」：写给不看代码的决策读者的第一屏。
# 结论分层（DAILY_CONCLUSION_FIELDS）解决的是「验收员之间不要混淆语义」，
# 但它仍是验收行话；本节解决的是「产品负责人打开链接能不能自己判断」。
# 用户 2026-08-05：报告网页看得懂字、看不懂内容，读完既不敢提交也说不清哪里不对。
PLAIN_SUMMARY_SECTION = "给你的一页结论"
PLAIN_SUMMARY_FIELDS = (
    "产品能不能用",
    "验收测完了吗",
    "昨天上了什么",
    "需要你决定什么",
    "下面的内容",
)
PLAIN_PRODUCT_ANSWERS = ("可以正常使用", "有功能坏了", "这次没测出来")
PLAIN_COMPLETENESS_ANSWERS = ("测完了", "没测完")
PLAIN_NO_DECISION = "本次不需要你做任何事"
# 这一节里出现即拒收的验收行话，除非当场用「（……）」解释。
# 判据取的是「术语后面紧跟不跟解释」，不是「报告里有没有解释过」——
# 读者读的是这一屏，别处解释过对他没用。
PLAIN_JARGON_TERMS = (
    "门禁",
    "断言",
    "契约测试",
    "冻结提交",
    "证明力",
    "覆盖矩阵",
    "根因链",
    "Verdict",
    "SHA",
    "smoke",
    "ready",
    "verify-open",
    "integration-live",
)
DAILY_SEVERITY_SUMMARY_FIELDS = (
    "严重级",
    "数量",
    "问题概述",
)
DAILY_SEVERITY_LEVELS = ("P0", "P1", "P2", "P3")
DAILY_ROOT_CAUSE_FIELDS = (
    "目标要求",
    "观察事实",
    "系统原因",
    "证据影响",
    "结论",
    "关闭动作",
)
VERDICT_NATURES = {
    "pass": {"完整通过"},
    "conditional": {"覆盖不足", "非阻断风险"},
    "fail": {"产品失败", "核心用例失败", "验收链路失败", "硬门禁失败"},
}
ROOT_CAUSE_CONCLUSIONS = {
    "通过",
    "覆盖缺口",
    "非阻断风险",
    "产品失败",
    "核心用例失败",
    "验收链路失败",
    "硬门禁失败",
}
CORE_CASE_RESULTS = {"通过", "失败", "未执行"}


def curl(args, retries=5):
    """带超时 + 重试。网关 524/超时等瞬时故障会退避重试（GET/PUT 幂等安全）。"""
    last = ""
    for i in range(retries):
        r = subprocess.run(["curl", "-s", "--max-time", "150"] + args, capture_output=True, text=True)
        last = r.stdout
        try:
            return json.loads(r.stdout)
        except Exception:
            # 非 JSON（如 Cloudflare "error code: 524" / 空 / 预览环境准备中）→ 退避重试
            if i < retries - 1:
                time.sleep(3 * (i + 1)); continue
    print("RAW(重试后仍失败):", (last or "")[:200]); raise RuntimeError("curl 返回非 JSON（多为预览环境 524/重启）")


def curl_json(headers, method, url, payload, retries=5):
    """通过临时文件发送 JSON，避免截图 base64 过大触发系统 argv 长度限制。"""
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=".json", delete=False) as f:
        json.dump(payload, f, ensure_ascii=False)
        tmp = f.name
    try:
        return curl(headers + ["-H", "Content-Type: application/json", "-X", method, "--data-binary", f"@{tmp}", url], retries=retries)
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def data_or_raise(resp, context):
    if not isinstance(resp, dict) or not resp.get("success", True):
        raise RuntimeError(f"{context} 失败：{json.dumps(resp, ensure_ascii=False)[:500]}")
    if "data" not in resp or resp.get("data") is None:
        raise RuntimeError(f"{context} 响应缺少 data：{json.dumps(resp, ensure_ascii=False)[:500]}")
    return resp["data"]


def preview_from_cmd(cmd):
    """cdscli 可能在超时时往 stdout 打 [warn] 行 → 取最后一非空行作为 URL。"""
    out = subprocess.run(cmd, shell=True, capture_output=True, text=True).stdout
    lines = [l.strip() for l in out.splitlines() if l.strip()]
    return lines[-1] if lines else ""


def slugify(s):
    s = re.sub(r"[^a-z0-9一-鿿]+", "-", s.lower()).strip("-")
    return s[:40] or "report"


QUALITY_GATE_VERSION = "vr-1.0"
_SKILL_VERSION_CACHE = None


def get_skill_version(skill_md_path=None):
    """单一事实源：从同级 SKILL.md frontmatter 读取当前视觉验收技能版本（X.Y.Z）。"""
    global _SKILL_VERSION_CACHE
    if skill_md_path is None and _SKILL_VERSION_CACHE is not None:
        return _SKILL_VERSION_CACHE
    path = Path(skill_md_path) if skill_md_path is not None else (Path(__file__).resolve().parent.parent / "SKILL.md")
    version = "0.0.0-unknown"
    try:
        text = path.read_text(encoding="utf-8")
        fm = re.match(r"^---\r?\n(.*?)\r?\n---", text, re.S)
        if fm:
            vm = re.search(r'(?m)^\s*version:\s*["\']?(\d+\.\d+\.\d+)["\']?\s*$', fm.group(1))
            if vm:
                version = vm.group(1)
    except OSError:
        pass
    if skill_md_path is None:
        _SKILL_VERSION_CACHE = version
    return version


def build_meta(report_id, now, reviewer, a, preview, design_ctx=None, skill_version=None, quality_gate_mode="enforced"):
    generated_at = now.isoformat(timespec="seconds")
    report_version = (getattr(a, "report_version", "") or "v0.9").strip()
    resolved_skill_version = (skill_version or get_skill_version()).strip()
    resolved_gate_mode = (quality_gate_mode or "enforced").strip()
    task_id = ((design_ctx or {}).get("taskId") or getattr(a, "task_id", "") or "").strip()
    design_id = ((design_ctx or {}).get("designId") or getattr(a, "design", "") or "").strip()
    extra = ""
    if task_id:
        extra += f"acceptance_task_id: {task_id}\n"
    if design_id:
        extra += f"design_id: {design_id}\n"
    return (
        "\n\n<!-- acceptance-meta\n"
        "type: acceptance-report\nstandard: MAP-Acceptance-v2\n"
        f"report_id: {report_id}\ndate: {generated_at}\n"
        f"reviewer: {reviewer}\nverdict: {a.verdict}\ntier: {a.tier}\n"
        f"report_kind: {getattr(a, 'report_kind', '')}\n"
        f"report_date: {getattr(a, 'report_date', '')}\n"
        f"report_version: {report_version}\n"
        f"skill_version: {resolved_skill_version}\n"
        f"quality_gate: {QUALITY_GATE_VERSION}:{resolved_gate_mode}\n"
        f"target_ref: {a.target}\npreview_url: {preview}\n"
        f"branch: {a.branch}\ncommit: {a.commit}\n"
        f"{extra}-->\n"
    )


def ensure_report_time(body, generated_at):
    """Every acceptance report must render the current system time.

    Authors may still provide their own time block. If they do not, inject a
    visible section before Verdict so CDS/HTML/doc-store outputs are all covered.
    """
    text = body or ""
    if re.search(r"^##\s*(验收时间|报告时间|生成时间)\s*$", text, re.M):
        return text
    if re.search(r"\|\s*(验收时间|报告时间|生成时间)\s*\|", text):
        return text
    # 若正文以一级标题打头，将「## 验收时间」放在一级标题之后，避免前置 H2 再叠加重复 H1
    h1_m = re.match(r"^(#\s+[^\n]+)\n+", text)
    if h1_m:
        rest = text[h1_m.end():]
        return f"{h1_m.group(1)}\n\n## 验收时间\n\n{generated_at}\n\n{rest}"
    return f"## 验收时间\n\n{generated_at}\n\n" + text


def repo_root():
    try:
        out = subprocess.check_output(["git", "rev-parse", "--show-toplevel"], text=True, stderr=subprocess.DEVNULL).strip()
        return Path(out).resolve() if out else None
    except Exception:
        return None


def is_inside_repo(path, root=None):
    if os.environ.get("ALLOW_REPO_ACCEPTANCE_ARTIFACTS") == "1":
        return False
    root = root or repo_root()
    if not root:
        return False
    try:
        Path(path).resolve().relative_to(root)
        return True
    except Exception:
        return False


def artifact_path_errors(manifest, cfg=None):
    errs = []
    root = repo_root()
    for m in manifest:
        p = m.get("path", "")
        if p and is_inside_repo(p, root):
            errs.append(f"[证据文件位置] 截图位于代码库内：{Path(p).resolve()}。验收截图必须写到 /tmp、对象存储或知识库,不得进入 git diff")
    if cfg and cfg.get("report", {}).get("mode") == "local":
        out_dir = cfg.get("report", {}).get("localOutDir") or LOCAL_DEFAULT_OUT_DIR
        if is_inside_repo(out_dir, root):
            errs.append(f"[本地输出位置] localOutDir 位于代码库内：{Path(out_dir).resolve()}。local 模式默认应写 /tmp/map-acceptance-local")
    return errs


def _figure_key(name):
    raw = (name or "").strip().lower()
    if not re.match(r"^[0-9]{1,3}[a-z]?", raw, re.I):
        return ""
    return re.sub(r"[^a-z0-9-]+", "-", raw).strip("-")


_EVIDENCE_OWNER_BY_MODULE = {
    "登录、权限与头像": "身份与权限负责人",
    "录音和音频上传": "录音与转写负责人",
    "文件上传与解析": "文件解析负责人",
    "短视频上传与链接解析": "短视频解析负责人",
    "文学创作": "文学创作负责人",
    "单图视觉创作": "视觉创作负责人",
    "多图视觉创作": "视觉创作与模型网关负责人",
    "视频创作": "视频创作与模型网关负责人",
    "图片模型路由与切换": "模型网关负责人",
    "错误、进度与响应式": "质量与前端负责人",
}
_EVIDENCE_STATE_TRANSLATIONS = {
    "Offering": "可用模型通道",
}


def _evidence_action(shot):
    """Turn a vague evidence gap into an owned, executable close-out action."""
    status = str(shot.get("status") or shot.get("finalStatus") or "").strip()
    caption = str(shot.get("caption") or "").strip()
    if status not in {"需干预", "需补证", "未执行"} and "尚未形成通过证据" not in caption:
        return None
    module = str(shot.get("module") or caption.split("：", 1)[0] or "未归属模块").strip()
    raw_state = str(shot.get("primaryState") or "目标状态").strip()
    state = _EVIDENCE_STATE_TRANSLATIONS.get(raw_state, raw_state)
    owner = _EVIDENCE_OWNER_BY_MODULE.get(module, "对应业务与质量负责人")
    if re.search(r"上传|参考图|文件选择|视频上传|音频上传", state):
        action = f"{owner}使用合同规定的真实文件，完成选择、上传、预览和保存，并刷新页面回读结果"
    elif re.search(r"权限允许|权限拒绝", state):
        action = f"{owner}分别在允许和拒绝权限的浏览器状态下执行一次，并记录页面给出的可理解反馈"
    elif re.search(r"加载|准备|进度|生成中|流式|阶段|动态反馈", state):
        action = f"{owner}启动真实任务，连续记录从开始、处理中到完成或可恢复失败的状态变化"
    elif re.search(r"结果|预览|完成|保存|持久化|刷新", state):
        action = f"{owner}完成上游业务动作，确认结果出现、保存成功，并在刷新后再次回读"
    elif re.search(r"失败恢复|重试|无效|错误", state):
        action = f"{owner}制造一次可恢复失败，再执行重试，核对用户可读错误、恢复结果和最终状态"
    elif re.search(r"输入|描述|脚本|链接", state):
        action = f"{owner}填写真实输入并提交，确认输入被识别且流程进入下一业务阶段"
    else:
        action = f"{owner}沿报告记录的业务面包屑重新执行“{state}”，并保存操作结果和状态回读"
    close = f'“{state}”出现预期业务结果，刷新后仍可回读；如产生测试数据，清理后再次确认不存在'
    return {
        "module": module,
        "state": state,
        "owner": owner,
        "current": f'本图只证明页面已到达，尚未证明“{state}”后的真实业务结果',
        "action": action,
        "close": close,
        "caption": f"{module}：{state}待{owner}补证；报告查看者无需操作",
    }


_ROBOTIC_CAPTION_TAIL_RE = re.compile(r"\s*看整体布局[，,]\s*无单点[。.]?\s*")


def _evidence_caption(shot, fallback="截图"):
    action = _evidence_action(shot)
    if action:
        return action["caption"]
    raw = str(shot.get("caption") or shot.get("name") or fallback)
    cleaned = _ROBOTIC_CAPTION_TAIL_RE.sub(" ", raw).strip()
    return cleaned or raw


def _figure_number(name):
    m = re.match(r"^([0-9]{1,3}[A-Za-z]?)", (name or "").strip())
    return m.group(1).lower() if m else ""


def _figure_anchor(key):
    safe = re.sub(r"[^a-z0-9-]+", "-", (key or "").lower()).strip("-")
    return f"fig-{safe}" if safe else ""


def _with_figure_anchor(name, md):
    key = _figure_key(name)
    anchor = _figure_anchor(key)
    return f'<span id="{anchor}" class="figure-anchor"></span>\n\n{md}' if anchor else md


def link_figure_refs(content, manifest_names):
    """把正文里的裸「图01」引用补成站内锚点链接。

    报告作者仍应主动写 `[图01](#fig-01-login-home)` 这类完整锚点；这里是兜底，避免每日验收长表格
    只能看不能点。只链接 manifest 里真实存在且编号唯一的截图，重复编号保留纯文本，
    避免把双主题/多变体截图错连到第一张。
    """
    anchors_by_num = {}
    for name in manifest_names:
        num = _figure_number(name)
        anchor = _figure_anchor(_figure_key(name))
        if num and anchor:
            anchors_by_num.setdefault(num, []).append(anchor)
    anchors_by_num = {
        num: anchors[0]
        for num, anchors in anchors_by_num.items()
        if len(set(anchors)) == 1
    }
    if not anchors_by_num:
        return content

    def link_repl(m):
        anchor = anchors_by_num.get(m.group(1).lower())
        return "](#" + anchor + ")" if anchor else m.group(0)

    content = re.sub(r"\]\(#fig-([0-9]{1,3}[A-Za-z]?)\)", link_repl, content)

    def range_repl(m):
        start_raw, end_raw = m.group(1), m.group(2)
        start, end = int(start_raw), int(end_raw)
        if end < start or end - start > 99:
            return m.group(0)
        width = max(len(start_raw), len(end_raw))
        links = []
        for value in range(start, end + 1):
            num = str(value).zfill(width)
            anchor = anchors_by_num.get(num.lower())
            if not anchor:
                return m.group(0)
            links.append(f"[图{num}](#{anchor})")
        return "、".join(links)

    # 范围引用不能只把首图变成链接，否则「图02-05」会伪装成一个可点击范围，
    # 实际只指向图02。先确定性展开，再处理单个裸图号。
    content = re.sub(
        r"(?<!\[)图\s*([0-9]{1,3})\s*[-–—~至到]\s*([0-9]{1,3})",
        range_repl,
        content,
    )

    def repl(m):
        key = m.group(1).lower()
        anchor = anchors_by_num.get(key)
        if not anchor:
            return m.group(0)
        return f"[图{m.group(1)}](#{anchor})"

    # 负向前瞻/回顾避免把已经写成 [图01](...) 的链接再包一层。
    return re.sub(r"(?<!\[)图\s*([0-9]{1,3}[A-Za-z]?)(?!\]\()", repl, content)


def assemble(title, body, evidence, meta, img_md=None, manifest_names=None):
    """正文以 H1 标题打头（根治目录 `---`，见标准 §2.1），机读字段在文末注释。
    支持两种图片占位：
      - {{IMG:<截图name>}} —— ZZ 照做风：把该步截图内联到此处（文字在上图在下，逐步配图）
      - {{EVIDENCE}}       —— 旧版：把所有截图集中堆到此处（§9 证据段）
    """
    names = list(manifest_names or (img_md or {}).keys())
    referenced_names = {
        name.strip()
        for name in re.findall(r"\{\{IMG:([^}]+)\}\}", body or "")
    }
    uses_evidence_board = "{{EVIDENCE}}" in (body or "")
    content = link_figure_refs(body, names)
    if img_md:
        for name, md in img_md.items():
            content = content.replace(
                "{{IMG:%s}}" % name,
                "\n\n" + _with_figure_anchor(name, md) + "\n\n",
            )
    else:
        for name in names:
            ph = "{{IMG:%s}}" % name
            content = content.replace(ph, "\n\n" + _with_figure_anchor(name, ph) + "\n\n")
    evidence_board = evidence
    if uses_evidence_board and img_md:
        # 同时使用逐步插图和证据板时，证据板只补剩余截图，避免同一个 fig id
        # 在正文出现两次。纯证据板模式仍会按 manifest 顺序放入全部截图。
        evidence_board = "\n\n".join(
            _with_figure_anchor(name, img_md[name])
            for name in names
            if name not in referenced_names and name in img_md
        )
    content = content.replace("{{EVIDENCE}}", evidence_board)

    # manifest 是截图事实源。写作者漏放 {{IMG}} 时，由程序补入统一的补充证据段，
    # 不能继续生成「有卡片、无图片、无锚点」的半截关系。语义归属仍由 caption/
    # claim 字段说明；这里只补确定性的图片、图号和锚点，不猜它证明哪条需求。
    if not uses_evidence_board:
        missing = [name for name in names if name not in referenced_names]
        if missing:
            supplemental = []
            for name in missing:
                md = (img_md or {}).get(name) or "{{IMG:%s}}" % name
                supplemental.append(_with_figure_anchor(name, md))
            content = (
                content.rstrip()
                + "\n\n## 补充证据（归档程序自动填充）\n\n"
                + "> 以下截图存在于 manifest，但写作源未单独放置。归档程序仅补齐图片与锚点，不推断需求语义。\n\n"
                + "\n\n".join(supplemental)
                + "\n"
            )
    # 剥离写作源内重复的一级标题（代码块外），确保 assemble 产出的正文仅保留单个权威 H1（VR-07）
    dedup_lines = []
    in_fence = False
    for raw_line in content.splitlines():
        st = raw_line.strip()
        if st.startswith("```"):
            in_fence = not in_fence
            dedup_lines.append(raw_line)
            continue
        if not in_fence and re.match(r"^#\s+\S", st):
            continue
        dedup_lines.append(raw_line)
    content = "\n".join(dedup_lines).lstrip("\n")
    return f"# {title}\n\n" + content + meta


def report_format(cfg, mode):
    if mode == "doc-store":
        return "md"
    raw = str((cfg.get("report") or {}).get("format") or "html").strip().lower()
    return "md" if raw in {"md", "markdown"} else "html"


def _html_id(text, fallback):
    base = re.sub(r"[^a-z0-9一-鿿]+", "-", (text or "").lower()).strip("-")
    return base[:80] or fallback


GITHUB_COMMIT_BASE = "https://github.com/inernoro/prd_agent/commit/"
METHOD_FOLDER_BASE = "/reports?project=prd-agent&folder=b01a432f519541dbbd387286018e6721&report="
METHOD_DOC_ENTERPRISE = METHOD_FOLDER_BASE + "0efbef7c40fc4d94a8b14e60113524a9"
METHOD_DOC_DAILY = METHOD_FOLDER_BASE + "cf097d19b4b649ad92b15546bf13d996"
METHOD_DOC_SSOT = METHOD_FOLDER_BASE + "3992cb728a9c4a23958b4ec92933f59b"
METHOD_DOC_EVIDENCE = METHOD_FOLDER_BASE + "7bcc189776354b7db1600dcb91c97e17"
METHOD_DOC_GOVERNANCE = METHOD_FOLDER_BASE + "c67d7301c52d41359fc691978d923426"
METHOD_DOCS = [
    ("MAP 企业级自动化验收规范", METHOD_DOC_ENTERPRISE),
    ("MAP 验收规范 SSOT", METHOD_DOC_SSOT),
    ("验收报告与证据交互规范", METHOD_DOC_EVIDENCE),
]
METHOD_SECTION_DOCS = {
    "模块验收总览": (
        "模块总览测试：先把每个模块的冒烟、功能、视觉、问题和处理状态分开，避免技术细节遮住发布判断。",
        METHOD_DOC_EVIDENCE,
    ),
    "主管验收总览": (
        "主管决策测试：先把每个模块的冒烟、功能、视觉、问题和干预状态分开，避免技术细节遮住发布判断。",
        METHOD_DOC_EVIDENCE,
    ),
    "视觉证据预算": (
        "证据预算测试：按模块核对计划截图、实际截图和关键状态，数量或状态不足时不得标记视觉通过。",
        METHOD_DOC_EVIDENCE,
    ),
    "业务功能线与面包屑": (
        "真实路径测试：用稳定面包屑记录从登录或首页到结果的完整点击链，便于复测和定位断点。",
        METHOD_DOC_ENTERPRISE,
    ),
    "改动规模与深度预算": (
        "范围预算测试：先量化 commit、模块、高风险和证据预算，避免把大范围日报包装成深度通过。",
        METHOD_DOC_DAILY,
    ),
    "PR/commit 到结果映射": (
        "变更映射测试：把 commit 分组映射到模块和结果，确认没有把变更藏在总述里。",
        METHOD_DOC_ENTERPRISE,
    ),
    "改动断言表": (
        "断言抽取测试：先说明每个 commit 声称改变了什么，再决定需要什么证据。",
        METHOD_DOC_ENTERPRISE,
    ),
    "改动断言到证据表": (
        "证据关联测试：每条断言必须连到页面证据、内部佐证和关联性结论。",
        METHOD_DOC_ENTERPRISE,
    ),
    "影响面矩阵": (
        "影响面测试：沿上游输入、用户路径、下游输出、持久化、权限和异步依赖拆风险。",
        METHOD_DOC_ENTERPRISE,
    ),
    "融合测试设计": (
        "融合测试：把相关改动合并成用户旅程，验证跨模块行为而不是孤立页面。",
        METHOD_DOC_ENTERPRISE,
    ),
    "证明力矩阵": (
        "证明力测试：按页面证据、交互动作、内部佐证和失败条件评估证据强度。",
        METHOD_DOC_ENTERPRISE,
    ),
    "页面优先证据分层": (
        "页面优先测试：用户可感知改动先看页面反馈，API 和日志只作第二证据。",
        METHOD_DOC_EVIDENCE,
    ),
    "覆盖矩阵": (
        "覆盖测试：按模块列出已覆盖证据和缺口，防止把抽样误报成全量通过。",
        METHOD_DOC_ENTERPRISE,
    ),
    "截图回读检查": (
        "截图回读测试：每张图都回读核对是否截歪、加载完成、空白和标记准确。",
        METHOD_DOC_EVIDENCE,
    ),
    "验收规范 SSOT": (
        "规范同步测试：确认仓库文档、技能快照和 CDS Markdown 文档引用同一套规则,避免报告流程和规范描述分叉。",
        METHOD_DOC_SSOT,
    ),
    "知识库治理": (
        "知识治理测试：确认长期规范以可同步文档存在,验收报告只保存证据和结论,避免把临时报告混入代码文档。",
        METHOD_DOC_GOVERNANCE,
    ),
}


def _method_note(text):
    """依据 doc/rule.acceptance.ssot.md §7 与 doc/rule.acceptance.report-quality.md VR-07，
    不再向正文自动注入重复的「基础知识：MAP 自动化测试规范」科普条。"""
    return ""


def _render_inline(text):
    tokens = []

    def stash(value):
        key = f"@@HTML_TOKEN_{len(tokens)}@@"
        tokens.append((key, value))
        return key

    def image_repl(m):
        alt = html.escape(m.group(1).strip())
        url = html.escape(m.group(2).strip(), quote=True)
        return stash(f'<img src="{url}" alt="{alt}" loading="lazy"/>')

    def link_repl(m):
        label = html.escape(m.group(1).strip())
        url = html.escape(m.group(2).strip(), quote=True)
        target = ' target="_blank" rel="noopener noreferrer"' if re.match(r"https?://", url) else ""
        return stash(f'<a href="{url}"{target}>{label}</a>')

    def code_repl(m):
        value = m.group(1).strip()
        if re.fullmatch(r"https?://[^\s<>)，。；、]+", value):
            escaped = html.escape(value)
            href = html.escape(value, quote=True)
            return stash(f'<a href="{href}" target="_blank" rel="noopener noreferrer"><code>{escaped}</code></a>')
        if re.fullmatch(r"[a-f0-9]{8,40}", value, re.I):
            escaped = html.escape(value)
            href = GITHUB_COMMIT_BASE + html.escape(value, quote=True)
            return stash(f'<a href="{href}" target="_blank" rel="noopener noreferrer"><code>{escaped}</code></a>')
        return stash(f"<code>{html.escape(value)}</code>")

    def strong_repl(m):
        return stash(f"<strong>{html.escape(m.group(1).strip())}</strong>")

    raw = re.sub(r"!\[([^\]]*)\]\(([^)]+)\)", image_repl, text)
    raw = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", link_repl, raw)
    raw = re.sub(r"`([^`]+)`", code_repl, raw)
    raw = re.sub(r"\*\*([^*]+)\*\*", strong_repl, raw)
    raw = re.sub(
        r"(?<![\"'=])(https?://[^\s<>)，。；、]+)",
        lambda m: stash(
            f'<a href="{html.escape(m.group(1), quote=True)}" target="_blank" rel="noopener noreferrer">'
            f'{html.escape(m.group(1))}</a>'
        ),
        raw,
    )
    raw = re.sub(
        r"(?<![a-f0-9/])\b([a-f0-9]{8,40})\b(?![a-f0-9])",
        lambda m: stash(
            f'<a href="{GITHUB_COMMIT_BASE}{html.escape(m.group(1), quote=True)}" '
            f'target="_blank" rel="noopener noreferrer"><code>{html.escape(m.group(1))}</code></a>'
        ),
        raw,
    )
    out = html.escape(raw)
    for key, value in tokens:
        out = out.replace(key, value)
    return out


def _split_markdown_table_row(row):
    cells = []
    buf = []
    s = row.strip()
    i = 0
    while i < len(s):
        ch = s[i]
        if ch == "\\" and i + 1 < len(s) and s[i + 1] == "|":
            buf.append("|")
            i += 2
            continue
        if ch == "|":
            cells.append("".join(buf).strip())
            buf = []
            i += 1
            continue
        buf.append(ch)
        i += 1
    cells.append("".join(buf).strip())
    if cells and cells[0] == "":
        cells = cells[1:]
    if cells and cells[-1] == "":
        cells = cells[:-1]
    return cells


def _section_table(markdown, heading):
    """Return the header and data rows from the first table under an exact H2."""
    section = re.search(
        rf"^##\s+{re.escape(heading)}\s*$\n(.*?)(?=^##\s+|\Z)",
        markdown or "",
        re.M | re.S,
    )
    if not section:
        return [], []

    table = []
    for line in section.group(1).splitlines():
        stripped = line.strip()
        if stripped.startswith("|"):
            table.append(stripped)
        elif table:
            break
    if len(table) < 2:
        return [], []

    parsed = [_split_markdown_table_row(row) for row in table]
    has_separator = bool(re.match(
        r"^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$",
        table[1],
    ))
    rows = parsed[2:] if has_separator else parsed[1:]
    return parsed[0], [row for row in rows if any(cell.strip() for cell in row)]


def _section_table_rows(markdown, heading):
    """Return data rows from the first Markdown table under an exact H2."""
    _, rows = _section_table(markdown, heading)
    return rows


def _section_text(markdown, heading):
    """Return the Markdown body of the first exact H2 section."""
    section = re.search(
        rf"^##\s+{re.escape(heading)}\s*$\n(.*?)(?=^##\s+|\Z)",
        markdown or "",
        re.M | re.S,
    )
    return section.group(1) if section else ""


REVIEWER_REQUIRED_HEADERS = (
    "模块",
    "真实面包屑",
    "冒烟",
    "功能",
    "视觉",
    "最高问题",
    "是否需干预",
    "查看步骤",
    "查看截图",
    "查看缺陷",
    "关联测试方法",
)
EVIDENCE_BUDGET_REQUIRED_HEADERS = (
    "模块",
    "计划截图",
    "实际截图",
    "入口",
    "输入或动作",
    "加载",
    "结果",
    "失败或恢复",
    "移动端",
    "结论",
    "证据",
)
VISUAL_COVERAGE_REQUIRED_HEADERS = (
    "模块",
    "视觉结论",
    "真实面包屑",
    "采集文件",
    "关键状态",
    "缺口",
    "查看全部截图",
    "测试方法",
)
VISUAL_EVIDENCE_REQUIRED_FIELDS = (
    "primaryState",
    "coverageStates",
    "testType",
    "status",
    "theme",
    "viewportClass",
    "methodAnchor",
    "breadcrumb",
)
REVIEWER_STATUSES = {"通过", "不通过", "部分通过", "未执行", "需干预"}


def _plain_cell(value):
    """Remove Markdown decoration while preserving the reviewer-facing wording."""
    value = re.sub(r"!?(?:\[([^\]]*)\])\([^)]+\)", r"\1", value or "")
    return re.sub(r"[`*_\s]", "", value).strip()


def _table_records(markdown, heading):
    headers, rows = _section_table(markdown, heading)
    normalized = [_plain_cell(cell) for cell in headers]
    return normalized, [
        {normalized[index]: cell.strip() for index, cell in enumerate(row) if index < len(normalized)}
        for row in rows
    ]


def _reviewer_summary(markdown):
    """Return counts and rows for the non-technical supervisor first screen."""
    headers, rows = _table_records(markdown, "模块验收总览")
    if not rows:
        headers, rows = _table_records(markdown, "主管验收总览")
    if not rows:
        return None
    counts = {"pass": 0, "partial": 0, "fail": 0, "not_run": 0, "intervention": 0}
    for row in rows:
        axes = [_plain_cell(row.get(axis, "")) for axis in ("冒烟", "功能", "视觉")]
        intervention = _plain_cell(row.get("是否需干预", ""))
        if all(status == "通过" for status in axes):
            counts["pass"] += 1
        elif "不通过" in axes:
            counts["fail"] += 1
        elif "未执行" in axes:
            counts["not_run"] += 1
        else:
            counts["partial"] += 1
        if intervention in {"是", "需干预"}:
            counts["intervention"] += 1
    return {"headers": headers, "rows": rows, "counts": counts}


def _business_decision_summary(markdown):
    """Extract the stable-smoke use-case SSOT and visual evidence semantics.

    The supervisor module matrix is useful for ownership, but it cannot answer
    how many contract cases ran. Prefer the explicit boss-facing table when it
    exists and fail closed if its arithmetic is inconsistent.
    """
    headers, rows = _table_records(markdown, "结论与处理顺序")
    if not rows:
        headers, rows = _table_records(markdown, "老板一页结论")
    if not rows:
        return None
    values = {
        _plain_cell(row.get("指标", "")): _plain_cell(row.get("数量", ""))
        for row in rows
    }
    if "未执行" not in values and "功能未执行" in values:
        values["未执行"] = values["功能未执行"]
    required = ("计划测试", "已完成", "通过", "失败", "未执行")
    if any(not re.fullmatch(r"\d+", values.get(field, "")) for field in required):
        return None
    counts = {field: int(values[field]) for field in required}
    if counts["通过"] + counts["失败"] + counts["未执行"] != counts["计划测试"]:
        raise RuntimeError("结论与处理顺序统计不守恒：通过 + 失败 + 未执行必须等于计划测试")
    if counts["通过"] + counts["失败"] != counts["已完成"]:
        raise RuntimeError("结论与处理顺序统计不守恒：通过 + 失败必须等于已完成")
    visual_headers, visual_rows = _table_records(markdown, "截图证据怎么读")
    visual_values = {
        _plain_cell(row.get("视觉指标", "")): _plain_cell(row.get("数量", ""))
        for row in visual_rows
    }
    visual = {
        field: int(visual_values[field])
        for field in ("计划截图槽位", "已采集且可审核", "能直接证明通过", "明确不通过", "不能证明业务结果")
        if re.fullmatch(r"\d+", visual_values.get(field, ""))
    }
    failure_headers, failure_rows = _table_records(markdown, "不通过问题与复现")
    environment_headers, environment_rows = _table_records(markdown, "双环境覆盖差异")
    return {
        "counts": counts,
        "visual": visual,
        "failures": failure_rows,
        "environment": environment_rows,
        "headers": headers,
        "visual_headers": visual_headers,
        "failure_headers": failure_headers,
        "environment_headers": environment_headers,
    }


def _declares_supervisor_acceptance(target, body):
    scope = _scope_declaration_text(target, body)
    return bool(
        _section_text(body, "模块验收总览")
        or _section_text(body, "主管验收总览")
        or re.search(r"(全面|全量|十模块|多模块).{0,8}(视觉|验收|回归)|主管验收", scope, re.I)
    )


def _has_report_link(value):
    return bool(re.search(r"\[[^\]]+\]\((?:https?://|#)[^)]+\)", value or ""))


def _is_qualified_visual_evidence(shot):
    for field in VISUAL_EVIDENCE_REQUIRED_FIELDS:
        value = shot.get(field)
        if value is None or value == "" or (isinstance(value, list) and not value):
            return False
    return True


def _supervisor_report_errors(target, body, manifest):
    """Reject broad visual reports that hide status, paths or thin evidence budgets."""
    if not _declares_supervisor_acceptance(target, body):
        return []

    errors = []
    headers, rows = _table_records(body, "模块验收总览")
    if not rows:
        headers, rows = _table_records(body, "主管验收总览")
    missing_headers = [field for field in REVIEWER_REQUIRED_HEADERS if field not in headers]
    if missing_headers:
        errors.append("[模块总览] 缺字段：" + "、".join(missing_headers))
    if not rows:
        errors.append("[模块总览] 没有模块数据，无法判断哪些通过、失败、未执行或需处理")
    for index, row in enumerate(rows, start=1):
        module = _plain_cell(row.get("模块", "")) or f"第{index}行"
        breadcrumb = _plain_cell(row.get("真实面包屑", ""))
        if "→" not in breadcrumb or len([part for part in breadcrumb.split("→") if part.strip()]) < 3:
            errors.append(f"[模块总览] {module} 缺至少三级真实面包屑")
        for axis in ("冒烟", "功能", "视觉"):
            status = _plain_cell(row.get(axis, ""))
            if status not in REVIEWER_STATUSES - {"需干预"}:
                errors.append(f"[模块总览] {module} 的{axis}状态非法：{status or '空'}")
        intervention = _plain_cell(row.get("是否需干预", ""))
        if intervention not in {"是", "否", "需干预"}:
            errors.append(f"[模块总览] {module} 的处理状态只能是是、否或需干预")
        for link_field in ("查看步骤", "查看截图", "查看缺陷", "关联测试方法"):
            if not _has_report_link(row.get(link_field, "")):
                errors.append(f"[模块总览] {module} 的「{link_field}」不是可点击链接")

    coverage_headers, coverage_rows = _table_records(body, "模块覆盖")
    if coverage_rows:
        missing_coverage_headers = [field for field in VISUAL_COVERAGE_REQUIRED_HEADERS if field not in coverage_headers]
        if "可审核证据" not in coverage_headers and "合格证据" not in coverage_headers:
            missing_coverage_headers.append("可审核证据")
        if missing_coverage_headers:
            errors.append("[视觉覆盖] 缺字段：" + "、".join(missing_coverage_headers))

        manifest_counts = {}
        qualified_counts = {}
        for shot in manifest or []:
            module = _plain_cell(str(shot.get("module") or ""))
            if not module:
                errors.append(f"[视觉覆盖] 截图 {shot.get('name', '未命名')} 缺 module，无法归属业务模块")
                continue
            manifest_counts[module] = manifest_counts.get(module, 0) + 1
            if _is_qualified_visual_evidence(shot):
                qualified_counts[module] = qualified_counts.get(module, 0) + 1

        coverage_modules = set()
        for index, row in enumerate(coverage_rows, start=1):
            module = _plain_cell(row.get("模块", "")) or f"第{index}行"
            coverage_modules.add(module)
            breadcrumb = _plain_cell(row.get("真实面包屑", ""))
            if "→" not in breadcrumb or len([part for part in breadcrumb.split("→") if part.strip()]) < 3:
                errors.append(f"[视觉覆盖] {module} 缺至少三级真实面包屑")
            try:
                collected = int(_plain_cell(row.get("采集文件", "")))
            except ValueError:
                errors.append(f"[视觉覆盖] {module} 的采集文件不是整数")
                continue
            qualified_value = row.get("可审核证据", "") or row.get("合格证据", "")
            qualified_match = re.fullmatch(r"(\d+)/(\d+)", _plain_cell(qualified_value))
            if not qualified_match:
                errors.append(f"[视觉覆盖] {module} 的可审核证据必须为 已完成/计划 格式")
                continue
            qualified, planned = map(int, qualified_match.groups())
            if collected != manifest_counts.get(module, 0):
                errors.append(f"[视觉覆盖] {module} 报告采集 {collected}，manifest 归属 {manifest_counts.get(module, 0)}，数量不一致")
            if qualified != qualified_counts.get(module, 0):
                errors.append(f"[视觉覆盖] {module} 报告可审核 {qualified}，manifest 可审核 {qualified_counts.get(module, 0)}，数量不一致")
            if qualified > collected or qualified > planned:
                errors.append(f"[视觉覆盖] {module} 的可审核证据数量越界")
            conclusion = _plain_cell(row.get("视觉结论", ""))
            if conclusion not in REVIEWER_STATUSES:
                errors.append(f"[视觉覆盖] {module} 的视觉结论非法：{conclusion or '空'}")
            if conclusion == "通过" and qualified < planned:
                errors.append(f"[视觉覆盖] {module} 可审核 {qualified} < 计划 {planned}，不得标记通过")
            for link_field in ("查看全部截图", "测试方法"):
                if not _has_report_link(row.get(link_field, "")):
                    errors.append(f"[视觉覆盖] {module} 的「{link_field}」不是可点击链接")
        extra_modules = sorted(set(manifest_counts) - coverage_modules)
        if extra_modules:
            errors.append("[视觉覆盖] manifest 存在未列入模块覆盖的模块：" + "、".join(extra_modules))
        return errors

    budget_headers, budget_rows = _table_records(body, "视觉证据预算")
    missing_budget_headers = [field for field in EVIDENCE_BUDGET_REQUIRED_HEADERS if field not in budget_headers]
    if missing_budget_headers:
        errors.append("[视觉预算] 缺字段：" + "、".join(missing_budget_headers))
    if not budget_rows:
        errors.append("[视觉预算] 没有模块预算，少量入口图不得声称全面视觉通过")

    manifest_counts = {}
    for shot in manifest or []:
        module = _plain_cell(str(shot.get("module") or ""))
        if not module:
            errors.append(f"[视觉预算] 截图 {shot.get('name', '未命名')} 缺 module，无法归属业务模块")
            continue
        manifest_counts[module] = manifest_counts.get(module, 0) + 1

    budget_modules = set()
    for index, row in enumerate(budget_rows, start=1):
        module = _plain_cell(row.get("模块", "")) or f"第{index}行"
        budget_modules.add(module)
        try:
            planned = int(_plain_cell(row.get("计划截图", "")))
            actual = int(_plain_cell(row.get("实际截图", "")))
        except ValueError:
            errors.append(f"[视觉预算] {module} 的计划截图或实际截图不是整数")
            continue
        counted = manifest_counts.get(module, 0)
        if actual != counted:
            errors.append(f"[视觉预算] {module} 报告实际截图 {actual}，manifest 归属 {counted}，数量不一致")
        conclusion = _plain_cell(row.get("结论", ""))
        if conclusion not in REVIEWER_STATUSES - {"需干预"}:
            errors.append(f"[视觉预算] {module} 的结论非法：{conclusion or '空'}")
        if conclusion == "通过" and actual < planned:
            errors.append(f"[视觉预算] {module} 实际 {actual} < 计划 {planned}，不得标记通过")
        if conclusion == "通过":
            for stage in ("入口", "输入或动作", "加载", "结果", "失败或恢复", "移动端"):
                stage_status = _plain_cell(row.get(stage, ""))
                if stage_status not in {"通过", "不适用"}:
                    errors.append(f"[视觉预算] {module} 标记通过，但「{stage}」为{stage_status or '空'}")
            if not _has_report_link(row.get("证据", "")):
                errors.append(f"[视觉预算] {module} 标记通过，但证据不是可点击链接")
    extra_modules = sorted(set(manifest_counts) - budget_modules)
    if extra_modules:
        errors.append("[视觉预算] manifest 存在未列入预算的模块：" + "、".join(extra_modules))
    return errors


def _warning_evidence_errors(verdict, shot):
    """Apply the evidence contract even when the browser emitted no warning."""
    warnings = shot.get("warnings") or []
    name = shot.get("name", shot.get("path", "未命名"))
    if shot.get("failedAction") and verdict != "fail":
        return [f"[证据] 操作未完成，请保留失败现场并判 fail：{name}"]
    if shot.get("failureEvidence") is True:
        reason = str(shot.get("failureReason") or "").strip()
        severity = shot.get("failureSeverity")
        errors = []
        if len(reason) < 8:
            errors.append(f"[证据] 失败证据缺具体 failureReason：{name}")
        if severity is not None and severity not in ("P0", "P1", "P2", "P3"):
            errors.append(f"[证据] failureSeverity 必须是 P0/P1/P2/P3：{name}")
        if verdict == "pass":
            errors.append(f"[证据] pass 报告不能包含失败证据：{name}")
        elif verdict == "conditional" and severity not in ("P2", "P3"):
            errors.append(f"[证据] 阻断或未分级失败证据必须判 fail：{name}")
        return errors
    if warnings:
        return [
            f"[证据] 截图未就绪/有问题：{name} → {' | '.join(warnings)}"
            "（若该警告本身是本次检出的真实缺陷证据且 Verdict=fail，请在该截图记录补充 failureEvidence=true 与至少 8 字的 failureReason，或先运行 scaffold_report_md.py 自动归一化）"
        ]
    return []


ZERO_COVERAGE_GAP_PAT = re.compile(
    r"(?:(?:0|零)\s*(?:项|个)?\s*(?:无法确认|未覆盖|覆盖缺口|缺口)"
    r"|(?:无法确认|未覆盖|覆盖缺口|缺口)\s*(?:为|[:：=])?\s*(?:0|零)\s*(?:项|个)?"
    r"|(?:无|没有)\s*(?:任何)?\s*(?:无法确认|未覆盖|覆盖缺口|缺口))",
    re.I,
)


def _strip_zero_coverage_gap_phrases(text):
    """Remove explicit zero/negated gap claims before positive gap detection."""
    return ZERO_COVERAGE_GAP_PAT.sub(" ", text or "")


def _severity_counts_from_text(text):
    """Parse P0-P3 counts without losing non-zero values later in a vector."""
    raw = text or ""
    labels = r"P0\s*/\s*P1\s*/\s*P2\s*/\s*P3"
    vector = re.search(
        labels
        + r"\s*[:：=]\s*(\d+)\s*/\s*(\d+)\s*/\s*(\d+)\s*/\s*(\d+)",
        raw,
        re.I,
    )
    if vector:
        return {f"P{index}": int(value) for index, value in enumerate(vector.groups())}

    uniform = re.search(labels + r"\s*均?为\s*(\d+)", raw, re.I)
    if uniform:
        value = int(uniform.group(1))
        return {f"P{index}": value for index in range(4)}

    individual = {
        severity.upper(): int(value)
        for severity, value in re.findall(r"\b(P[0-3])\s*[:：=]\s*(\d+)\b", raw, re.I)
    }
    return individual or None


def _strip_severity_count_claims(text):
    """Remove parsed P0-P3 count declarations before free-text severity checks."""
    raw = text or ""
    labels = r"P0\s*/\s*P1\s*/\s*P2\s*/\s*P3"
    raw = re.sub(
        labels
        + r"\s*[:：=]\s*\d+\s*/\s*\d+\s*/\s*\d+\s*/\s*\d+",
        " ",
        raw,
        flags=re.I,
    )
    raw = re.sub(labels + r"\s*均?为\s*\d+", " ", raw, flags=re.I)
    return re.sub(r"\bP[0-3]\s*[:：=]\s*\d+\b", " ", raw, flags=re.I)


def _core_case_results_from_product_quality(text):
    """Read the finite core-case token from the product-quality field."""
    return [
        re.sub(r"[`*_\s]", "", value)
        for value in re.findall(
            r"核心用例\s*[:：=]\s*([^；;，,|\n]+)", text or "", re.I
        )
    ]


def _daily_fact_signals(values, body):
    """Extract only structured facts used to justify a daily Verdict.

    The first four root-cause columns are human-readable evidence. They may
    describe goals, counterfactuals and causes, so treating their wording as an
    observed failure makes the gate unstable. Machine judgment therefore reads
    only the finite conclusion column.
    """
    product_quality = values.get("产品质量", "").strip()
    completeness = values.get("验收完整性", "").strip()
    core_case_results = _core_case_results_from_product_quality(product_quality)
    core_case_result = core_case_results[0] if len(core_case_results) == 1 else ""

    severity_counts = _severity_counts_from_text(product_quality)
    zero_defects = bool(
        (
            severity_counts is not None
            and len(severity_counts) == 4
            and sum(severity_counts.values()) == 0
        )
        or (
            severity_counts is None
            and re.search(
            r"(?:未发现|没有发现|未检测到|无|不存在)[^。；;|\n]{0,32}(?:产品)?缺陷"
            r"|(?:缺陷(?:数(?:量)?)?)[^。；;|\n]{0,12}(?:为|[:：=])\s*0(?:\s*个)?"
            r"|\b0\s*/\s*0\s*/\s*0\s*/\s*0\b",
            product_quality,
            re.I,
            )
        )
    )

    positive_product = re.sub(
        r"(?:未发现|没有发现|未检测到|无|没有|未出现|不存在)"
        r"[^。；;，,|\n]{0,32}(?:缺陷|失败|错误|阻断|不通过)",
        " ",
        product_quality,
        flags=re.I,
    )
    positive_product = _strip_severity_count_claims(positive_product)

    defect_headers, defect_rows = _section_table(body, "缺陷清单")
    severity_index = next(
        (
            index
            for index, header in enumerate(defect_headers)
            if re.search(r"严重(?:级|程度)|^分级$|severity", header, re.I)
        ),
        -1,
    )
    blocking_defect_rows = (
        severity_index >= 0
        and any(
            severity_index < len(row)
            and bool(re.search(r"\bP[01]\b", row[severity_index], re.I))
            for row in defect_rows
        )
    )
    nonblocking_defect_rows = (
        severity_index >= 0
        and any(
            severity_index < len(row)
            and bool(re.search(r"\bP[23]\b", row[severity_index], re.I))
            for row in defect_rows
        )
    )
    blocking_count = bool(
        severity_counts
        and (severity_counts.get("P0", 0) > 0 or severity_counts.get("P1", 0) > 0)
    )
    nonblocking_count = bool(
        severity_counts
        and (severity_counts.get("P2", 0) > 0 or severity_counts.get("P3", 0) > 0)
    )
    blocking_product_failure = bool(
        blocking_count
        or blocking_defect_rows
        or re.search(
            r"\bP[01]\b"
            r"|产品[^。；;|\n]{0,20}(?:失败|阻断|不通过)",
            positive_product,
            re.I,
        )
    )
    nonblocking_product_risk = bool(
        nonblocking_count
        or nonblocking_defect_rows
        or re.search(r"\bP[23]\b|非阻断风险", positive_product, re.I)
    )
    product_risk = blocking_product_failure or nonblocking_product_risk
    _, root_cause_rows = _section_table(body, "根因链条")
    root_conclusions = {
        re.sub(r"[`*_\s]", "", row[4])
        for row in root_cause_rows
        if len(row) == len(DAILY_ROOT_CAUSE_FIELDS)
    }
    core_failure = core_case_result == "失败"
    core_unexecuted = core_case_result == "未执行"
    root_core_failure = "核心用例失败" in root_conclusions
    chain_failure = "验收链路失败" in root_conclusions
    hard_gate_failure = "硬门禁失败" in root_conclusions
    root_product_failure = "产品失败" in root_conclusions
    root_nonblocking_risk = "非阻断风险" in root_conclusions
    root_coverage_gap = "覆盖缺口" in root_conclusions
    coverage_gap_count = _coverage_gap_count(body)
    completeness_with_zero_gaps_removed = _strip_zero_coverage_gap_phrases(completeness)
    incomplete = bool(
        core_unexecuted
        or coverage_gap_count > 0
        or re.search(
            r"不完整|无法确认|未覆盖|覆盖不足|覆盖缺口|\d+\s*项?缺口",
            completeness_with_zero_gaps_removed,
            re.I,
        )
    )
    claims_complete = bool(re.search(r"(?:^|[：:；;，,\s])完整(?:$|[；;，,\s])", completeness))

    return {
        "zero_defects": zero_defects,
        "blocking_product_failure": blocking_product_failure,
        "nonblocking_product_risk": nonblocking_product_risk,
        "product_risk": product_risk,
        "root_product_failure": root_product_failure,
        "root_nonblocking_risk": root_nonblocking_risk,
        "root_coverage_gap": root_coverage_gap,
        "root_conclusions": root_conclusions,
        "core_case_results": core_case_results,
        "core_case_result": core_case_result,
        "core_failure": core_failure,
        "core_unexecuted": core_unexecuted,
        "root_core_failure": root_core_failure,
        "chain_failure": chain_failure,
        "hard_gate_failure": hard_gate_failure,
        "coverage_gap_count": coverage_gap_count,
        "incomplete": incomplete,
        "claims_complete": claims_complete,
    }


def _blocking_verdict_errors(verdict, body):
    """Apply the same blocking facts to visual, daily and other acceptance reports."""
    if verdict not in {"pass", "conditional"}:
        return []
    values = {
        _plain_cell(row[0]): row[1]
        for section in ("验收速览卡", "结论分层")
        for row in _section_table_rows(body, section)
        if len(row) >= 2
    }
    facts = _daily_fact_signals(values, body)
    failure_types = ("blocking_product_failure", "core_failure", "root_core_failure",
        "root_product_failure", "chain_failure", "hard_gate_failure")
    if any(facts[key] for key in failure_types):
        return ["[事实一致性] 已记录阻断失败，综合结论必须为 fail"]

    headers, rows = _section_table(body, "验收用例")
    columns = {_plain_cell(name): index for index, name in enumerate(headers)}
    status_index = columns.get("状态", columns.get("结果"))
    severity_index = columns.get("严重级", columns.get("分级"))
    kind_index = columns.get("类型", columns.get("用例类型"))
    if status_index is None:
        return []

    def cell(row, index):
        return _plain_cell(row[index]).lower() if index is not None and index < len(row) else ""

    for row in rows:
        if cell(row, status_index) not in {"fail", "failed", "失败", "不通过"}:
            continue
        if verdict == "pass" or cell(row, severity_index) not in {"p2", "p3"} or cell(row, kind_index) in {"核心", "核心用例"}:
            return [f"[事实一致性] 验收用例「{_plain_cell(row[0])}」已失败，综合结论必须为 fail"]
    return []


def _daily_severity_summary_errors(values, body):
    """Require a glanceable P0-P3 breakdown with a short summary per level."""
    errors = []
    headers, rows = _section_table(body, "缺陷分级速览")
    normalized_headers = [re.sub(r"[`*_\s]", "", cell) for cell in headers]
    if normalized_headers != list(DAILY_SEVERITY_SUMMARY_FIELDS):
        return [
            "[缺陷分级] 每日验收必须包含「缺陷分级速览」表，表头严格为："
            + "、".join(DAILY_SEVERITY_SUMMARY_FIELDS)
        ]

    parsed = {}
    for index, row in enumerate(rows, start=1):
        if len(row) != len(DAILY_SEVERITY_SUMMARY_FIELDS):
            errors.append(f"[缺陷分级] 第 {index} 行必须完整填写三列")
            continue
        severity = re.sub(r"[`*_\s]", "", row[0]).upper()
        if severity not in DAILY_SEVERITY_LEVELS:
            errors.append(f"[缺陷分级] 第 {index} 行严重级无效：{row[0]}")
            continue
        if severity in parsed:
            errors.append(f"[缺陷分级] 严重级 {severity} 重复")
            continue
        count_text = re.sub(r"[`*_\s]", "", row[1])
        if not re.fullmatch(r"\d+", count_text):
            errors.append(f"[缺陷分级] {severity} 数量必须是非负整数")
            continue
        overview = re.sub(r"\s+", " ", row[2]).strip()
        count = int(count_text)
        if not overview:
            errors.append(f"[缺陷分级] {severity} 缺少问题概述")
        elif count > 0 and (
            len(overview) < 4
            or re.fullmatch(r"(?:无|暂无|没有|未发现|略|见缺陷清单|详见报告|[-—])", overview)
        ):
            errors.append(
                f"[缺陷分级] {severity} 数量为 {count} 时必须简述代表性问题，不能只给数量"
            )
        parsed[severity] = (count, overview)

    missing = [severity for severity in DAILY_SEVERITY_LEVELS if severity not in parsed]
    if missing:
        errors.append("[缺陷分级] 缺少严重级行：" + "、".join(missing))

    product_counts = _severity_counts_from_text(values.get("产品质量", ""))
    if product_counts is None or set(product_counts) != set(DAILY_SEVERITY_LEVELS):
        errors.append(
            "[缺陷分级] 产品质量必须填写 P0/P1/P2/P3=数字/数字/数字/数字，便于通知直接复用"
        )
    elif not missing:
        summary_counts = {severity: parsed[severity][0] for severity in DAILY_SEVERITY_LEVELS}
        if product_counts != summary_counts:
            errors.append("[缺陷分级] 产品质量中的 P0-P3 数量与「缺陷分级速览」不一致")

    return errors


def _has_plain_summary_section(markdown):
    """True only when the report really carries the plain-summary H2 section.

    A plain substring test would also fire on a report that merely mentions the
    section name in prose, and the HTML would then open in brief view with no
    matching heading to keep — an empty body. The anchor here is deliberately
    the same `^## <heading>$` shape `_section_table` uses, so the renderer and
    the gate cannot drift into two different answers.
    """
    return bool(
        re.search(
            rf"^##\s+{re.escape(PLAIN_SUMMARY_SECTION)}\s*$",
            markdown or "",
            re.M,
        )
    )


def _plain_summary_jargon_errors(text):
    """Reject acceptance jargon that is not explained on the spot.

    The reader of this section does not read code and does not know what a
    gate, an assertion or a frozen SHA is. A term is allowed only when the very
    next characters are a parenthesised plain-language explanation, because an
    explanation living somewhere else in the report does not reach this screen.
    """
    errors = []
    for term in PLAIN_JARGON_TERMS:
        pattern = (
            rf"(?<![0-9A-Za-z]){re.escape(term)}(?![0-9A-Za-z])"
            if re.fullmatch(r"[0-9A-Za-z\-]+", term)
            else re.escape(term)
        )
        for match in re.finditer(pattern, text or "", re.I):
            # 允许术语与解释之间有任意空白：判的是「下一个非空白字符是不是左括号」，
            # 固定取两个字符再 lstrip 会把「门禁  （…）」这种多打一个空格的写法冤判。
            if re.match(r"\s*[（(]", (text or "")[match.end():]):
                continue
            errors.append(
                f"[说人话] 「{PLAIN_SUMMARY_SECTION}」出现未解释的验收行话「{term}」；"
                "要么换成大白话，要么紧跟「（一句话解释）」"
            )
            break
    return errors


def _plain_summary_errors(verdict, body, facts):
    """Require a decision-maker-readable first screen and keep it honest.

    The five-field conclusion table below answers auditor questions. This one
    answers the only four questions the person who signs off actually has: can
    people use the product, did we finish testing, what shipped, and do I have
    to decide anything. Cross-checks against the same fact signals keep it from
    drifting into a friendlier but false summary.
    """
    errors = []
    rows = _section_table_rows(body, PLAIN_SUMMARY_SECTION)
    if not rows:
        return [
            f"[说人话] 每日验收缺少实质填写的「{PLAIN_SUMMARY_SECTION}」表："
            "报告第一屏必须先用大白话回答产品能不能用、验收测完没、昨天上了什么、要不要你决定"
        ]

    values = {}
    for row in rows:
        if len(row) >= 2:
            values[re.sub(r"[`*_\s]", "", row[0])] = row[1].strip()
    for field in PLAIN_SUMMARY_FIELDS:
        if not values.get(field):
            errors.append(f"[说人话] 「{PLAIN_SUMMARY_SECTION}」缺少「{field}」字段或答案")

    product = values.get("产品能不能用", "")
    completeness = values.get("验收测完了吗", "")
    shipped = values.get("昨天上了什么", "")
    decision = values.get("需要你决定什么", "")

    product_answer = next(
        (item for item in PLAIN_PRODUCT_ANSWERS if product.startswith(item)), ""
    )
    if product and not product_answer:
        errors.append(
            "[说人话] 「产品能不能用」必须以固定答案开头："
            + "/".join(PLAIN_PRODUCT_ANSWERS)
        )
    completeness_answer = next(
        (item for item in PLAIN_COMPLETENESS_ANSWERS if completeness.startswith(item)), ""
    )
    if completeness and not completeness_answer:
        errors.append(
            "[说人话] 「验收测完了吗」必须以固定答案开头："
            + "/".join(PLAIN_COMPLETENESS_ANSWERS)
        )
    if shipped and (len(re.sub(r"\s", "", shipped)) < 8 or "详见" in shipped):
        errors.append(
            "[说人话] 「昨天上了什么」必须逐条写清楚功能和它对用户的意义，不得只写「详见报告」"
        )
    if decision and PLAIN_NO_DECISION not in decision and "建议" not in decision:
        errors.append(
            "[说人话] 「需要你决定什么」每条必须给出建议和不处理的后果；"
            f"确实无事项时只写「{PLAIN_NO_DECISION}」"
        )

    # 用户真正要的那条分界线：产品坏了，和「我们没测成」，是两件事。
    # 2026-08-04 每日验收把「测试脚本时序断言失败」写成首屏「不通过·阻断」，
    # 而报告自己写着未发现用户控件失效——读者当然既看不懂也不敢签字。
    broken = bool(facts["blocking_product_failure"] or facts["core_failure"])
    unconfirmed = bool(facts["chain_failure"] or facts["hard_gate_failure"])
    if product_answer == "有功能坏了" and not broken:
        errors.append(
            "[说人话] 「产品能不能用=有功能坏了」但没有 P0/P1 产品缺陷、核心用例也不是失败；"
            "测试脚本或环境自身的问题应写「这次没测出来」，不得说成产品坏了"
        )
    if product_answer in {"可以正常使用", "这次没测出来"} and broken:
        errors.append(
            "[说人话] 已有 P0/P1 产品缺陷或核心用例失败，「产品能不能用」不能写成"
            + product_answer
        )
    if product_answer == "可以正常使用" and unconfirmed:
        errors.append(
            "[说人话] 验收链路或硬门禁失败时无法证明产品可用，"
            "「产品能不能用」必须写「这次没测出来」"
        )
    if completeness_answer == "测完了" and (
        facts["incomplete"]
        or facts["coverage_gap_count"] > 0
        or facts["core_unexecuted"]
    ):
        errors.append(
            "[说人话] 「验收测完了吗=测完了」与验收完整性、覆盖缺口或核心用例未执行的事实矛盾"
        )
    if completeness_answer == "没测完" and not (
        facts["incomplete"] or facts["coverage_gap_count"] > 0 or facts["core_unexecuted"]
    ):
        errors.append(
            "[说人话] 「验收测完了吗=没测完」但报告没有任何未覆盖、无法确认或核心用例未执行的事实"
        )
    if verdict == "pass" and product_answer and product_answer != "可以正常使用":
        errors.append("[说人话] verdict=pass 时「产品能不能用」必须是「可以正常使用」")
    if verdict == "pass" and completeness_answer and completeness_answer != "测完了":
        errors.append("[说人话] verdict=pass 时「验收测完了吗」必须是「测完了」")

    errors.extend(_plain_summary_jargon_errors(_section_text(body, PLAIN_SUMMARY_SECTION)))
    return errors


def _daily_conclusion_contract_errors(verdict, body):
    """Keep product quality, acceptance completeness and delivery judgment distinct.

    A coverage-only gap must not be rendered as a product failure. Requiring a
    small structured contract makes the report readable to humans and gives the
    archive gate a deterministic consistency check.
    """
    errors = []
    conclusion_text = _section_text(body, "结论分层")
    conclusion_rows = _section_table_rows(body, "结论分层")
    if not conclusion_text or not conclusion_rows:
        return ["[结论语义] 每日验收缺少实质填写的「结论分层」表"]

    values = {}
    for row in conclusion_rows:
        if len(row) >= 2:
            values[re.sub(r"[`*_\s]", "", row[0])] = row[1].strip()

    for field in DAILY_CONCLUSION_FIELDS:
        if not values.get(field):
            errors.append(f"[结论语义] 「结论分层」缺少「{field}」字段或结果")

    errors.extend(_daily_severity_summary_errors(values, body))

    nature = re.sub(r"[`*_\s]", "", values.get("判定性质", ""))
    allowed = VERDICT_NATURES.get(verdict, set())
    if nature and nature not in allowed:
        expected = "/".join(sorted(allowed)) or "合法判定性质"
        errors.append(
            f"[Verdict 语义] verdict={verdict} 与判定性质「{nature}」不一致；"
            f"该 Verdict 只允许：{expected}。覆盖不足且无真实失败时必须用 conditional"
        )

    overall = re.sub(r"[`*_\s（）()/／·-]", "", values.get("综合结论", "")).lower()
    overall_matches = {
        "pass": overall in {"pass", "通过", "pass通过"},
        # 2026-09-09「原则性通过」转正：新旧两种写法都接受，存量与在途报告不因改词被拒收。
        "conditional": overall in {"conditional", "原则性通过", "有条件通过", "conditional原则性通过", "conditional有条件通过"},
        "fail": overall in {"fail", "不通过", "fail不通过"},
    }
    if overall and not overall_matches.get(verdict, False):
        errors.append(
            f"[Verdict 语义] verdict={verdict} 与综合结论「{values.get('综合结论')}」不一致"
        )

    facts = _daily_fact_signals(values, body)
    errors.extend(_plain_summary_errors(verdict, body, facts))
    if not facts["core_case_results"]:
        errors.append(
            "[事实一致性] 产品质量必须填写结构化核心用例结果：核心用例=通过/失败/未执行"
        )
    elif len(facts["core_case_results"]) != 1:
        errors.append("[事实一致性] 产品质量只能填写一个结构化核心用例结果")
    elif facts["core_case_result"] not in CORE_CASE_RESULTS:
        errors.append(
            "[事实一致性] 核心用例结果只允许："
            + "/".join(sorted(CORE_CASE_RESULTS))
        )
    if facts["zero_defects"] and facts["product_risk"]:
        errors.append("[事实一致性] 产品质量同时声称缺陷为 0/未发现缺陷，又报告了 P0-P3 缺陷事实")
    if facts["claims_complete"] and facts["coverage_gap_count"] > 0:
        errors.append(
            f"[事实一致性] 验收完整性声称完整，但覆盖缺口表仍有 {facts['coverage_gap_count']} 项"
        )
    if facts["claims_complete"] and facts["core_unexecuted"]:
        errors.append("[事实一致性] 核心用例=未执行时，验收完整性不能声称完整")
    if facts["claims_complete"] and facts["root_coverage_gap"]:
        errors.append("[事实一致性] 验收完整性声称完整，但根因链仍有覆盖缺口")
    product_failure = bool(
        facts["blocking_product_failure"] and facts["root_product_failure"]
    )
    if facts["root_product_failure"] and not facts["blocking_product_failure"]:
        errors.append("[事实一致性] 根因链结论为产品失败，但产品质量和缺陷清单没有 P0/P1 产品失败事实")
    if nature == "产品失败" and not product_failure:
        errors.append("[事实一致性] 判定性质为产品失败，但缺少 P0/P1 产品失败事实或根因链结构化结论")
    if facts["root_core_failure"] and not facts["core_failure"]:
        errors.append("[事实一致性] 根因链结论为核心用例失败，但产品质量的核心用例结果不是失败")
    if nature == "核心用例失败" and not (
        facts["core_failure"] and facts["root_core_failure"]
    ):
        errors.append(
            "[事实一致性] 判定性质为核心用例失败，但缺少产品质量的核心用例=失败或根因链同名结论"
        )
    if nature == "验收链路失败" and not facts["chain_failure"]:
        errors.append("[事实一致性] 判定性质为验收链路失败，但根因链结论没有「验收链路失败」")
    if nature == "硬门禁失败" and not facts["hard_gate_failure"]:
        errors.append("[事实一致性] 判定性质为硬门禁失败，但根因链结论没有「硬门禁失败」")
    if nature == "覆盖不足" and not facts["incomplete"]:
        errors.append("[事实一致性] 判定性质为覆盖不足，但验收完整性和覆盖缺口没有缺口事实")
    if nature == "覆盖不足" and not facts["root_coverage_gap"]:
        errors.append("[事实一致性] 判定性质为覆盖不足，但根因链结论没有「覆盖缺口」")
    if nature == "非阻断风险" and not facts["root_nonblocking_risk"]:
        errors.append("[事实一致性] 判定性质为非阻断风险，但根因链结论没有「非阻断风险」")
    blocking_failure = bool(
        facts["blocking_product_failure"]
        or facts["core_failure"]
        or facts["chain_failure"]
        or facts["hard_gate_failure"]
    )
    if verdict == "pass" and (
        facts["incomplete"]
        or facts["product_risk"]
        or facts["root_nonblocking_risk"]
        or facts["root_coverage_gap"]
        or facts["core_case_result"] != "通过"
        or blocking_failure
    ):
        errors.append("[事实一致性] pass 与未覆盖/无法确认、风险或失败事实不一致")
    if verdict == "conditional" and blocking_failure:
        errors.append("[事实一致性] 已有产品、核心用例、验收链路或硬门禁失败事实时不能使用 conditional，必须使用 fail")
    coverage_only = (
        facts["zero_defects"]
        and facts["incomplete"]
        and not facts["product_risk"]
        and not blocking_failure
    )
    if verdict == "fail" and coverage_only:
        errors.append(
            "[Verdict 语义] 已报事实仅支持覆盖不足且未发现产品失败，必须使用 conditional"
        )

    root_cause_text = _section_text(body, "根因链条")
    root_cause_headers, root_cause_rows = _section_table(body, "根因链条")
    if verdict in {"conditional", "fail"} and (not root_cause_text or not root_cause_rows):
        errors.append("[根因链] 每日验收缺少实质填写的「根因链条」表")
    elif root_cause_text or root_cause_rows:
        normalized_headers = [re.sub(r"[`*_\s]", "", cell) for cell in root_cause_headers]
        if normalized_headers != list(DAILY_ROOT_CAUSE_FIELDS):
            errors.append(
                "[根因链] 表头必须严格为：" + "、".join(DAILY_ROOT_CAUSE_FIELDS)
            )
        malformed_rows = [
            index
            for index, row in enumerate(root_cause_rows, start=1)
            if len(row) != len(DAILY_ROOT_CAUSE_FIELDS)
            or any(not cell.strip() for cell in row)
        ]
        if malformed_rows:
            errors.append(
                "[根因链] 每条数据必须完整填写六列；无效数据行："
                + "、".join(str(index) for index in malformed_rows)
            )
        unknown_conclusions = sorted(
            facts["root_conclusions"] - ROOT_CAUSE_CONCLUSIONS
        )
        if unknown_conclusions:
            errors.append(
                "[根因链] 「结论」只允许："
                + "、".join(sorted(ROOT_CAUSE_CONCLUSIONS))
                + "；当前无效值："
                + "、".join(unknown_conclusions)
            )

    return errors


def _coverage_gap_count(markdown):
    """Count distinct coverage gaps from the report's structured source of truth.

    Daily reports commonly repeat the same G1..Gn items in both "覆盖缺口" and
    "总缺口账本". The ledger is authoritative; counting matching words across
    the whole document makes the header depend on prose wording and can disagree
    with both tables.
    """
    for heading in ("总缺口账本", "覆盖缺口"):
        rows = _section_table_rows(markdown, heading)
        if rows:
            keys = set()
            for row in rows:
                first = re.sub(r"[`*_]", "", row[0]).strip().upper() if row else ""
                keys.add(first or "\x1f".join(cell.strip() for cell in row))
            return len(keys)

    explicit = re.search(r"覆盖缺口\s*[：:]\s*(\d+)\s*个?", markdown or "", re.I)
    if explicit:
        return int(explicit.group(1))

    gap_ids = {
        re.sub(r"[-_\s]", "", match.group(1)).upper()
        for match in re.finditer(r"^\|\s*(G[-_\s]?\d+)\s*\|", markdown or "", re.M | re.I)
    }
    if gap_ids:
        return len(gap_ids)

    legacy_lines = set()
    for line in (markdown or "").splitlines():
        stripped = line.strip()
        positive_gap_text = _strip_zero_coverage_gap_phrases(stripped)
        if (
            not re.match(r"^#{1,6}\s", stripped)
            and re.search(r"未覆盖|not-run|未深测|弱相关|无关", positive_gap_text, re.I)
        ):
            legacy_lines.add(re.sub(r"\s+", " ", stripped))
    return len(legacy_lines)


def _extract_report_time(markdown):
    """Read the visible report timestamp already injected into the report body."""
    text = markdown or ""
    section = re.search(
        r"^##\s*(?:验收时间|报告时间|生成时间)\s*$\n+\s*([^\n|#][^\n]*)",
        text,
        re.M,
    )
    if section:
        return re.sub(r"[`*_]", "", section.group(1)).strip()

    table = re.search(
        r"^\|\s*(?:验收时间|报告时间|生成时间)\s*\|\s*([^|\n]+)",
        text,
        re.M,
    )
    if table:
        return re.sub(r"[`*_]", "", table.group(1)).strip()

    meta = re.search(r"^date:\s*([^\n]+)", text, re.M)
    return meta.group(1).strip() if meta else ""


def _render_table(rows):
    if len(rows) < 2:
        return ""
    parsed = [_split_markdown_table_row(row) for row in rows]
    header = parsed[0]
    body_rows = parsed[2:] if re.match(r"^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$", rows[1]) else parsed[1:]
    th = "".join(f"<th>{_render_inline(c)}</th>" for c in header)
    body = []
    for row in body_rows:
        row_text = " ".join(row)
        cls = []
        explicit_sev = next((c.strip().upper() for c in row if re.fullmatch(r"P[0-3]", c.strip(), re.I)), "")
        severity = explicit_sev or _severity_from_text(row_text)
        if severity == "P0":
            cls.append("row-fail")
        elif severity in {"P1", "P2"} or re.search(r"\bP[12]\b|有缺陷|conditional|风险", _strip_negated_problem_phrases(row_text), re.I):
            cls.append("row-risk")
        elif severity == "P3" or re.search(r"\b(?:GAP[-_ ]?\d+|G\d+)\b|未覆盖|not-run|未深测|弱相关|无关", row_text, re.I):
            cls.append("row-gap")
        tds = "".join(f"<td>{_render_inline(c)}</td>" for c in row)
        body.append(f'<tr class="{" ".join(cls)}">{tds}</tr>')
    return '<div class="table-wrap"><table><thead><tr>' + th + "</tr></thead><tbody>" + "".join(body) + "</tbody></table></div>"


def _figure_src_map(markdown):
    """从已组装的 Markdown 里取图号对应的最终图片 src。

    local 模式这里会是相对路径；CDS 模式这里会是 data-URI，入库后再由服务端抽成
    report asset。HTML 证据画廊必须复用这个 src，不能引用 manifest 里的本地绝对路径。
    """
    srcs = {}
    block_pat = re.compile(
        r'<span id="(fig-[a-z0-9-]+)" class="figure-anchor"></span>(.*?)(?=<span id="fig-[a-z0-9-]+" class="figure-anchor"></span>|<!-- acceptance-meta|$)',
        re.I | re.S,
    )
    img_pat = re.compile(r"!\[[^\]]*\]\(([^)]+)\)")
    for m in block_pat.finditer(markdown or ""):
        img = img_pat.search(m.group(2))
        if img:
            srcs[m.group(1)] = img.group(1).strip()
    return srcs


class _EvidenceHtmlParser(HTMLParser):
    """Collect the relationships that must stay lossless in an archived report."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.ids = []
        self.figure_hrefs = []
        self.cards = []
        self.back_links = 0
        self.side_tabs = []
        self.directory_hrefs = []
        self.internal_hrefs = []
        self.mobile_nav_toggles = 0
        self._card = None

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        element_id = values.get("id")
        if element_id:
            self.ids.append(element_id)
        href = values.get("href", "")
        if tag == "a" and href.startswith("#") and len(href) > 1:
            self.internal_hrefs.append(unquote(href[1:]))
        if href.startswith("#fig-"):
            self.figure_hrefs.append(href[1:])
        classes = set(values.get("class", "").split())
        if href == "#evidence-gallery" and "figure-back-link" in classes:
            self.back_links += 1
        if tag == "button" and values.get("data-side-tab"):
            self.side_tabs.append(values["data-side-tab"])
        if tag == "button" and "data-mobile-nav-toggle" in values:
            self.mobile_nav_toggles += 1
        if tag == "a" and "section-nav-item" in classes and href.startswith("#"):
            self.directory_hrefs.append(href[1:])
        if tag == "a" and "evidence-card" in classes:
            self._card = {
                "href": href[1:] if href.startswith("#") else href,
                "has_image": False,
                "has_placeholder": False,
            }
            self.cards.append(self._card)
        elif self._card is not None and tag == "img":
            self._card["has_image"] = bool(values.get("src", "").strip())
        elif self._card is not None and "thumb-placeholder" in classes:
            self._card["has_placeholder"] = True

    def handle_endtag(self, tag):
        if tag == "a" and self._card is not None:
            self._card = None


def _manifest_figure_errors(manifest):
    errors = []
    names = [(shot.get("name") or "").strip() for shot in manifest or []]
    anchors = [_figure_anchor(_figure_key(name)) for name in names]
    if any(not name for name in names):
        errors.append("[证据关系] manifest 存在空 name，无法生成稳定图号和锚点")
    duplicate_names = sorted({name for name in names if names.count(name) > 1})
    if duplicate_names:
        errors.append("[证据关系] manifest 截图名重复：" + "、".join(duplicate_names))
    invalid_names = [name for name, anchor in zip(names, anchors) if name and not anchor]
    if invalid_names:
        errors.append("[证据关系] manifest 截图名无法生成锚点：" + "、".join(invalid_names))
    duplicate_anchors = sorted({anchor for anchor in anchors if anchor and anchors.count(anchor) > 1})
    if duplicate_anchors:
        errors.append("[证据关系] manifest 生成了重复锚点：" + "、".join(duplicate_anchors))
    return errors


def _interactive_evidence_errors(html_content, manifest):
    """Bidirectional gate: manifest, cards, thumbnails, hrefs and body anchors agree."""
    errors = _manifest_figure_errors(manifest)
    parser = _EvidenceHtmlParser()
    parser.feed(html_content or "")
    expected = [
        _figure_anchor(_figure_key(shot.get("name")))
        for shot in manifest or []
        if _figure_anchor(_figure_key(shot.get("name")))
    ]
    id_counts = {element_id: parser.ids.count(element_id) for element_id in set(parser.ids)}

    for anchor in expected:
        count = id_counts.get(anchor, 0)
        if count != 1:
            errors.append(f"[证据关系] 正文锚点 {anchor} 应出现 1 次，实际 {count} 次")

    card_targets = [card["href"] for card in parser.cards]
    if card_targets != expected:
        errors.append(
            "[证据关系] 缩略图卡片顺序/目标与 manifest 不一致："
            f"expected={expected} actual={card_targets}"
        )
    for index, card in enumerate(parser.cards, start=1):
        if not card["has_image"] or card["has_placeholder"]:
            errors.append(f"[证据关系] 第 {index} 张证据卡缺少真实缩略图")

    if id_counts.get("evidence-gallery", 0) != 1:
        errors.append(
            f"[证据关系] 证据列表锚点 evidence-gallery 应出现 1 次，实际 {id_counts.get('evidence-gallery', 0)} 次"
        )
    if parser.back_links != len(expected):
        errors.append(
            f"[证据关系] 每张正文证据必须有一个返回证据列表入口：expected={len(expected)} actual={parser.back_links}"
        )
    if parser.side_tabs != ["evidence", "contents"]:
        errors.append(
            "[报告导航] 左上角必须按顺序提供 evidence/contents 两个 Tab："
            f"actual={parser.side_tabs}"
        )
    if parser.mobile_nav_toggles != 1 or id_counts.get("mobile-nav-drawer", 0) != 1:
        errors.append(
            "[报告导航] 移动端必须提供一个可折叠导航按钮和一个抽屉："
            f"toggle={parser.mobile_nav_toggles} drawer={id_counts.get('mobile-nav-drawer', 0)}"
        )
    if not parser.directory_hrefs:
        errors.append("[报告导航] 报告目录不能为空")
    unresolved_sections = sorted({
        section_id for section_id in parser.directory_hrefs
        if id_counts.get(section_id, 0) != 1
    })
    if unresolved_sections:
        errors.append("[报告导航] 目录存在无法唯一解析的章节：" + "、".join(unresolved_sections))

    unresolved = sorted({anchor for anchor in parser.figure_hrefs if id_counts.get(anchor, 0) != 1})
    if unresolved:
        errors.append("[证据关系] 存在无法唯一解析的图链接：" + "、".join(unresolved))
    unresolved_internal = sorted({
        anchor for anchor in parser.internal_hrefs
        if id_counts.get(anchor, 0) != 1
    })
    if unresolved_internal:
        errors.append(
            "[报告交互] 存在无法唯一解析的内部链接：" + "、".join(unresolved_internal)
        )
    return errors


def _duplicate_evidence_errors(manifest):
    """Reject accidental evidence cloning unless the manifest declares it explicitly."""
    errors = []
    digest_by_name = {}
    shot_by_name = {}

    def file_digest(path):
        digest = hashlib.sha256()
        with open(path, "rb") as source:
            for chunk in iter(lambda: source.read(1024 * 1024), b""):
                digest.update(chunk)
        return digest.hexdigest()

    for shot in manifest or []:
        name = (shot.get("name") or "").strip()
        path = shot.get("path") or ""
        if not name or not os.path.isfile(path):
            continue
        digest_by_name[name] = file_digest(path)
        shot_by_name[name] = shot

    for name, shot in shot_by_name.items():
        duplicate_of = (shot.get("duplicateOf") or "").strip()
        if not duplicate_of:
            continue
        if duplicate_of not in digest_by_name:
            errors.append(f"[证据关系] {name} 的 duplicateOf 指向不存在的截图：{duplicate_of}")
        elif digest_by_name[name] != digest_by_name[duplicate_of]:
            errors.append(f"[证据关系] {name} 声明 duplicateOf={duplicate_of}，但文件内容不同")

    groups = {}
    for name, digest in digest_by_name.items():
        groups.setdefault(digest, []).append(name)
    for names in groups.values():
        if len(names) < 2:
            continue
        declared = {
            name for name in names
            if (shot_by_name[name].get("duplicateOf") or "").strip() in names
        }
        undeclared = [name for name in names[1:] if name not in declared]
        if undeclared:
            errors.append(
                "[证据关系] 多张截图文件完全相同却声明不同验证语义："
                + "、".join(names)
                + "。确认是复用证据时，为后续截图设置 duplicateOf"
            )
    return errors


NEGATED_PROBLEM_PAT = re.compile(
    r"(?:无|没有|未发现|未出现|未再|不再|未检测到|不存在|没有发现|没有检测到)"
    r"[^。；;，,\n]{0,32}"
    r"(?:撑破|挤出|超出|溢出|错位|遮挡|阻断|失败|错误|空白|崩溃|不通过|未通过)",
    re.I,
)


def _strip_negated_problem_phrases(text):
    """Remove negative success statements before severity extraction.

    Example: "没有文字挤出或面板撑破" is a pass statement, not a P0.
    """
    return NEGATED_PROBLEM_PAT.sub(" ", text or "")


def _severity_from_text(text):
    raw = text or ""
    stripped = _strip_negated_problem_phrases(raw)
    if re.search(r"\bP0\b|阻断|未通过|不通过|\bfail\b|撑破|挤出|超出|溢出", stripped, re.I):
        return "P0"
    if re.search(r"\bP1\b|必修|高风险", stripped, re.I):
        return "P1"
    if re.search(r"\bP2\b|有缺陷|风险|conditional|弱相关", stripped, re.I):
        return "P2"
    if re.search(r"\bP3\b|优化建议", stripped, re.I):
        return "P3"
    return ""


def _severity_class(severity):
    if severity == "P0":
        return "fail"
    if severity in {"P1", "P2"}:
        return "risk"
    if severity == "P3":
        return "gap"
    return ""


def _plain_cell_text(value):
    """把表格单元格里的 markdown 标记压成纯文本。

    重点卡直接把整行单元格拼给读者，若保留 `[图05](#fig-05-defect)` 这类原始语法，
    卡片上就会出现一串未渲染的方括号和井号，观感等同于半成品。锚点由调用方
    在压平之前从原始行里取，这里只负责显示层。
    """
    text = re.sub(r"!\[([^\]]*)\]\([^)]*\)", r"\1", value or "")
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"\*\*([^*]+)\*\*", r"\1", text)
    text = text.replace("`", "")
    return re.sub(r"\s+", " ", text).strip()


def _collect_problem_items(markdown, manifest):
    items = []
    seen = set()
    seen_anchor_severity = set()

    def add(severity, title, detail, anchor="", badge=""):
        sev = severity or _severity_from_text(" ".join([title or "", detail or ""]))
        if not sev:
            return
        if anchor:
            anchor_key = (sev, anchor)
            if anchor_key in seen_anchor_severity:
                return
            seen_anchor_severity.add(anchor_key)
        key = (sev, title or "", detail or "", anchor or "")
        if key in seen:
            return
        seen.add(key)
        items.append({
            "severity": sev,
            "title": (title or "").strip(),
            "detail": (detail or "").strip(),
            "anchor": anchor,
            "badge": (badge or sev).strip(),
        })

    def section_table_rows(section_name):
        in_section = False
        table_rows = []
        heading_suffix = r"(?:[（(]P0-P3[）)])?" if section_name == "缺陷清单" else ""
        heading_pattern = rf"^##\s+(?:\d+\.\s*)?{re.escape(section_name)}{heading_suffix}\s*$"
        for line in (markdown or "").splitlines():
            stripped = line.strip()
            if re.match(heading_pattern, stripped, re.I):
                in_section = True
                continue
            if in_section and stripped.startswith("## "):
                break
            if in_section and stripped.startswith("|"):
                table_rows.append(stripped)
            elif in_section and table_rows:
                break
        if len(table_rows) < 3:
            return [], []
        return _split_markdown_table_row(table_rows[0]), [
            _split_markdown_table_row(row) for row in table_rows[2:]
        ]

    def column_index(headers, pattern):
        for index, header in enumerate(headers):
            if re.search(pattern, header, re.I):
                return index
        return -1

    # 缺陷表允许 `严重级` 不在首列。每日验收常用 `ID | 严重级 | 页面/路径 | 现象...`，
    # 旧实现只读首列，导致 conditional 报告顶部显示 0 个风险且完全没有重点卡。
    defect_headers, defect_rows = section_table_rows("缺陷清单")
    severity_index = column_index(defect_headers, r"严重(?:级|程度)|severity")
    id_index = column_index(defect_headers, r"^(?:id|编号|缺陷号)$")
    symptom_index = column_index(defect_headers, r"现象|问题|异常")
    page_index = column_index(defect_headers, r"页面|路径|模块|位置")
    _SENTINEL_CELL_RE = re.compile(r"^(?:无|暂无|没有|未发现|0|-|—|none|null)$", re.I)
    _WHOLE_NO_DEFECT_RE = re.compile(
        r"^(?:"
        r"(?:无|暂无|没有|未发现|0|-|—|none|null)"
        r"|(?:(?:本轮|本次|本册|当前|全部)[^。；\n]{0,24})?(?:均未发现|未发现|未观察到|没有发现|未见|无)(?:任何)?(?:阻止[^。；\n]{0,12}|明显|新增)?(?:P0[-~至]P[1-3]|P[0-3])?(?:产品|功能|视觉)?缺陷"
        r"|(?:(?:共|合计|总计|缺陷总数)\s*)?(?:P[0-3]\s*)?0\s*[项个条次](?:缺陷)?"
        r")[。.]?$",
        re.I,
    )

    def _is_no_defect_statement(text):
        cleaned = re.sub(r"\s+", " ", (text or "")).strip()
        if not cleaned:
            return True
        return bool(_WHOLE_NO_DEFECT_RE.fullmatch(cleaned))

    for cells in defect_rows:
        if len(cells) < 2:
            continue
        plain_cells = [_plain_cell_text(c) for c in cells]
        non_empty_cells = [c for c in plain_cells if c]
        if not non_empty_cells or all(_SENTINEL_CELL_RE.fullmatch(c) for c in non_empty_cells):
            continue
        severity = ""
        if 0 <= severity_index < len(cells):
            severity = cells[severity_index].strip()
        if not re.fullmatch(r"P[0-3]", severity, re.I):
            severity = next(
                (cell.strip() for cell in cells if re.fullmatch(r"P[0-3]", cell.strip(), re.I)),
                "",
            )
        joined_plain = "；".join(non_empty_cells)
        if not severity:
            # 仅对无显式 P0-P3 级别的行做整句无缺陷哨兵拦截，避免「丢失 10 项记录」等真实缺陷被误杀
            if any(_is_no_defect_statement(c) for c in non_empty_cells) and all(
                _SENTINEL_CELL_RE.fullmatch(c)
                or _is_no_defect_statement(c)
                or re.match(r"^(?:https?://|图\d+)", c)
                for c in non_empty_cells
            ):
                continue
            # 兜底：无严重级列（如「问题 | 观察结果 | 处理状态」）时按文本语义推断，绝不静默丢弃真实缺陷行（VR-01）
            inferred = _severity_from_text(joined_plain)
            severity = inferred if inferred in {"P0", "P1", "P2", "P3"} else "P2"
        else:
            # 有显式 P0-P3 级别时，仅在其余全部单元格都是空/「无」占位时跳过
            other_cells = [c for c in non_empty_cells if not re.fullmatch(r"P[0-3]", c, re.I)]
            if not other_cells or all(_SENTINEL_CELL_RE.fullmatch(c) for c in other_cells):
                continue
        defect_id = cells[id_index].strip() if 0 <= id_index < len(cells) else ""
        symptom = cells[symptom_index].strip() if 0 <= symptom_index < len(cells) else ""
        page = cells[page_index].strip() if 0 <= page_index < len(cells) else ""
        fallback_title = next((c for c in plain_cells if c and not re.fullmatch(r"P[0-3]", c, re.I)), "缺陷")
        title_parts = [part for part in (defect_id, symptom or page or fallback_title) if part]
        anchor_m = re.search(r"#(fig-[a-z0-9-]+)", "；".join(cells), re.I)
        # 标题已经带上编号和现象，明细里再重复一遍只是噪声；同时压平 markdown 语法。
        skip = {defect_id.strip(), severity.strip(), (symptom or "").strip()}
        row_text = "；".join(
            _plain_cell_text(cell)
            for cell in cells
            if cell.strip() and cell.strip() not in skip and _plain_cell_text(cell)
        )
        add(
            severity.upper(),
            " · ".join(title_parts),
            row_text,
            anchor_m.group(1) if anchor_m else "",
            severity.upper(),
        )

    # 同时扫描《缺陷清单》中的非表格行（无论前面是否存在表格），防止作者把 P0/P1 写在表格下方自然段而被漏抽（VR-01/VR-08）
    in_defect_sec = False
    for raw_line in (markdown or "").splitlines():
        st_line = raw_line.strip()
        if re.match(r"^##\s+(?:\d+\.\s*)?缺陷清单(?:[（(]P0-P3[）)])?\s*$", st_line, re.I):
            in_defect_sec = True
            continue
        if in_defect_sec and st_line.startswith("## "):
            break
        if in_defect_sec and st_line and not st_line.startswith("|"):
            plain_line = _plain_cell_text(st_line)
            if _is_no_defect_statement(plain_line):
                continue
            bm = re.match(r"^(?:[-*]\s+)?\*{0,2}(P[0-3])\*{0,2}\s*[:：·\-]\s*(.+)$", st_line, re.I)
            if bm:
                sev_u = bm.group(1).upper()
                body_txt = bm.group(2).strip()
                anc_m = re.search(r"#(fig-[a-z0-9-]+)", body_txt, re.I)
                clean_txt = _plain_cell_text(body_txt)
                if clean_txt and not _is_no_defect_statement(clean_txt):
                    add(sev_u, clean_txt[:56] or f"{sev_u} 缺陷", clean_txt, anc_m.group(1) if anc_m else "", sev_u)
                continue
            # 捕获段内按句书写的 P0/P1/P2 说明（如「P1 见 00:50，预览挂件会话检查 5 次被浏览器拦截」）
            for seg in re.split(r"[。\n]+", st_line):
                seg_clean = _plain_cell_text(seg)
                if not seg_clean or _is_no_defect_statement(seg_clean):
                    continue
                if re.search(r"(?:^|\D)共\s*0\s*[项个次]|无\s*P[0-2]|P[0-2]\s*[=:：为]\s*0(?:\D|$)", seg_clean, re.I):
                    continue
                sm = re.match(r"^(?:[-*]\s+)?(P[0-2])\s*(?:[:：·\-]|见\b)\s*(.+)$", seg_clean, re.I)
                if sm:
                    sev_u = sm.group(1).upper()
                    anc_m = re.search(r"#(fig-[a-z0-9-]+)", seg, re.I)
                    add(sev_u, seg_clean[:56], seg_clean, anc_m.group(1) if anc_m else "", sev_u)

    # `有条件通过` 的重点不仅是已确认缺陷，也包括明确未覆盖的条件。优先读取
    # 总缺口账本，缺失时回退覆盖缺口，并以 P3 展示层级渲染但保留 G1/GAP-01 徽标。
    gap_headers, gap_rows = section_table_rows("总缺口账本")
    if not gap_rows:
        gap_headers, gap_rows = section_table_rows("覆盖缺口")
    gap_id_index = column_index(gap_headers, r"^(?:id|编号|缺口|缺口编号)$")
    gap_title_index = column_index(gap_headers, r"未覆盖|缺口|内容|事项|项目")
    extracted_gap_count = 0
    for cells in gap_rows:
        gap_id = cells[gap_id_index].strip() if 0 <= gap_id_index < len(cells) else ""
        if not re.fullmatch(r"(?:G\d+|GAP[-_ ]?\d+)", gap_id, re.I):
            gap_id = next(
                (
                    cell.strip()
                    for cell in cells
                    if re.fullmatch(r"(?:G\d+|GAP[-_ ]?\d+)", cell.strip(), re.I)
                ),
                "",
            )
        if not gap_id:
            continue
        gap_title = (
            cells[gap_title_index].strip()
            if 0 <= gap_title_index < len(cells) and cells[gap_title_index].strip() != gap_id
            else next((cell.strip() for cell in cells if cell.strip() and cell.strip() != gap_id), "未覆盖项")
        )
        row_text = "；".join(
            _plain_cell_text(cell)
            for cell in cells
            if cell.strip() and cell.strip() not in {gap_id, gap_title} and _plain_cell_text(cell)
        )
        add("P3", f"{gap_id} · {gap_title}", row_text, badge=gap_id)
        extracted_gap_count += 1

    # 兜底：仅当《总缺口账本》/《覆盖缺口》完全不含表格且自然段中明确陈述了真实未覆盖边界时，
    # 才抽取核心边界说明避免空重点卡（VR-01），绝不把引导语或「无未覆盖边界」误当成缺口。
    _PROSE_ZERO_GAP_RE = re.compile(
        r"^(?:无|暂无|无缺口|无覆盖缺口|无未覆盖|没有未覆盖|已全部覆盖|覆盖完整|不存在未覆盖)[。.]?$"
        r"|无未覆盖(?:边界|项|内容|范围)|没有未覆盖(?:边界|项|内容|范围)|已全部覆盖|覆盖缺口\s*(?:为\s*)?0(?:\D|$)|本轮无(?:覆盖)?缺口|暂无(?:覆盖)?缺口",
        re.I,
    )
    _PROSE_REAL_GAP_CUE_RE = re.compile(
        r"未覆盖|未验证|尚未|缺少|没有实体|不能保证|不能据此|受控模拟|触控模拟|浏览器模拟|"
        r"仅覆盖|未测试|未接入|无法确认|保留限制|局限|not-run|未在真机|未核验|未执行",
        re.I,
    )
    def _numbered_section_text(section_name):
        in_sec = False
        buf = []
        pat = rf"^##\s+(?:\d+\.\s*)?{re.escape(section_name)}\s*$"
        for ln in (markdown or "").splitlines():
            st_ln = ln.strip()
            if re.match(pat, st_ln, re.I):
                in_sec = True
                continue
            if in_sec and st_ln.startswith("## "):
                break
            if in_sec:
                buf.append(ln)
        return "\n".join(buf).strip()

    if extracted_gap_count == 0 and not gap_rows:
        prose_gap_text = _numbered_section_text("总缺口账本") or _numbered_section_text("覆盖缺口")
        if prose_gap_text:
            gap_candidates = []
            for raw_l in prose_gap_text.splitlines():
                line_t = _plain_cell_text(re.sub(r"^[-*•]\s+|\d+\.\s+", "", raw_l.strip()))
                if not line_t or line_t.startswith("|"):
                    continue
                if line_t.endswith(("：", ":")) or re.search(r"^(?:见下表|详见|如下|以下说明)", line_t):
                    continue
                # 按句拆分判定，避免同一行前半句是真实缺口、后半句写「其余已全部覆盖」而被整行误丢
                real_sents = []
                for sent in re.split(r"[。；;]+", line_t):
                    st_sent = sent.strip()
                    if not st_sent or _PROSE_ZERO_GAP_RE.search(st_sent):
                        continue
                    positive_probe = _strip_zero_coverage_gap_phrases(st_sent)
                    if _PROSE_REAL_GAP_CUE_RE.search(positive_probe):
                        real_sents.append(st_sent)
                if not real_sents:
                    continue
                gap_candidates.append("。".join(real_sents) + "。")
            for g_idx, g_txt in enumerate(gap_candidates[:3], start=1):
                gid = f"GAP-{g_idx:02d}"
                short_title = g_txt.split("。", 1)[0][:42].strip() or "未覆盖边界"
                add("P3", f"{gid} · {short_title}", g_txt, badge=gid)

    for shot in manifest or []:
        key = _figure_key(shot.get("name"))
        anchor = _figure_anchor(key)
        num = _figure_number(shot.get("name")) or key
        label = f"图{num.upper()}" if num else (shot.get("name") or "截图")
        cap = _evidence_caption(shot, label)
        raw_st = str(shot.get("status") or "").strip().lower()
        auto_st = str(shot.get("automatedStatus") or "").strip()
        manual_st = str(shot.get("manualStatus") or "").strip().lower()
        shot_fail_sev = str(shot.get("failureSeverity") or "").strip().upper()
        for warning in shot.get("warnings") or []:
            w_sev = shot_fail_sev if shot_fail_sev in {"P0", "P1", "P2", "P3"} else _severity_from_text(warning)
            add(w_sev, f"{label} · {cap}", warning, anchor, w_sev)
        has_existing_anchor_prob = any((s, anchor) in seen_anchor_severity for s in ("P0", "P1", "P2", "P3"))
        if (
            shot.get("failureEvidence")
            or raw_st in {"不通过", "fail", "failed"}
            or manual_st in {"不通过", "fail", "failed"}
            or auto_st == "不通过"
        ) and not has_existing_anchor_prob:
            synth_sev = shot_fail_sev if shot_fail_sev in {"P0", "P1", "P2", "P3"} else "P1"
            fail_detail = str(shot.get("failureReason") or shot.get("actualText") or "实走检出失败证据，详见标注截图").strip()
            add(synth_sev, f"{label} · {cap}", fail_detail, anchor, synth_sev)

    order = {"P0": 0, "P1": 1, "P2": 2, "P3": 3}
    return sorted(items, key=lambda it: order.get(it["severity"], 9))


def _collect_section_navigation(markdown, problem_items):
    """Build a deterministic H2 directory and mark sections that contain problems."""
    lines = (markdown or "").splitlines()
    sections = []
    anchor_lines = {}
    for index, line in enumerate(lines):
        stripped = line.strip()
        heading = re.match(r"^##\s+(.+)$", stripped)
        if heading:
            title = heading.group(1).strip()
            sections.append({
                "title": title,
                "id": _html_id(title, f"section-{index}"),
                "line": index,
                "problems": [],
            })
        anchor = re.fullmatch(r'<span id="(fig-[a-z0-9-]+)" class="figure-anchor"></span>', stripped)
        if anchor:
            anchor_lines[anchor.group(1)] = index

    def add_problem(section, item):
        key = (item.get("severity"), item.get("badge"), item.get("anchor"), item.get("title"))
        existing = {
            (entry.get("severity"), entry.get("badge"), entry.get("anchor"), entry.get("title"))
            for entry in section["problems"]
        }
        if key not in existing:
            section["problems"].append(item)

    for item in problem_items or []:
        target_line = anchor_lines.get(item.get("anchor") or "")
        if target_line is not None:
            containing = [
                section for section in sections
                if section["line"] <= target_line
            ]
            if containing:
                add_problem(containing[-1], item)
        severity = item.get("severity")
        fallback_pattern = r"缺口" if severity == "P3" else r"缺陷清单"
        fallback = next(
            (section for section in sections if re.search(fallback_pattern, section["title"])),
            None,
        )
        if fallback:
            add_problem(fallback, item)

    severity_order = {"P0": 0, "P1": 1, "P2": 2, "P3": 3}
    for section in sections:
        severities = [item.get("severity") for item in section["problems"] if item.get("severity")]
        section["severity"] = min(severities, key=lambda value: severity_order.get(value, 9)) if severities else ""
        badges = []
        for item in section["problems"]:
            badge = item.get("badge") or item.get("severity")
            if badge and badge not in badges:
                badges.append(badge)
        section["badges"] = badges
    return sections


def markdown_to_html(markdown):
    meta = ""
    m = re.search(r"\n?<!-- acceptance-meta.*?-->\s*$", markdown, re.S)
    if m:
        meta = m.group(0)
        markdown = markdown[:m.start()]
    lines = markdown.splitlines()
    out = []
    i = 0
    in_code = False
    code_buf = []
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        if stripped.startswith("```"):
            if in_code:
                out.append("<pre><code>" + html.escape("\n".join(code_buf)) + "</code></pre>")
                code_buf = []
                in_code = False
            else:
                in_code = True
            i += 1
            continue
        if in_code:
            code_buf.append(line)
            i += 1
            continue
        if not stripped:
            i += 1
            continue
        if re.fullmatch(r'<span id="fig-[a-z0-9-]+" class="figure-anchor"></span>', stripped):
            out.append(stripped)
            i += 1
            continue
        explicit_anchor = re.fullmatch(r'<a id="([a-z0-9-]+)"></a>', stripped)
        if explicit_anchor:
            # 报告表格会通过这些显式锚点跳到关联测试方法。仅接受严格的
            # 小写字母、数字和连字符，并转换为无交互 span，避免放行任意 HTML。
            out.append(f'<span id="{explicit_anchor.group(1)}"></span>')
            i += 1
            continue
        if stripped.startswith("|") and i + 1 < len(lines) and lines[i + 1].strip().startswith("|"):
            rows = []
            while i < len(lines) and lines[i].strip().startswith("|"):
                rows.append(lines[i])
                i += 1
            out.append(_render_table(rows))
            continue
        hm = re.match(r"^(#{1,6})\s+(.+)$", stripped)
        if hm:
            level = len(hm.group(1))
            text = hm.group(2).strip()
            hid = _html_id(text, f"section-{i}")
            out.append(f'<h{level} id="{hid}">{_render_inline(text)}</h{level}>')
            if level == 2:
                note = _method_note(text)
                if note:
                    out.append(note)
            i += 1
            continue
        if stripped.startswith(">"):
            out.append(f"<blockquote>{_render_inline(stripped.lstrip('> ').strip())}</blockquote>")
            i += 1
            continue
        if re.match(r"^[-*]\s+", stripped):
            items = []
            while i < len(lines) and re.match(r"^[-*]\s+", lines[i].strip()):
                items.append(re.sub(r"^[-*]\s+", "", lines[i].strip()))
                i += 1
            out.append("<ul>" + "".join(f"<li>{_render_inline(item)}</li>" for item in items) + "</ul>")
            continue
        if re.match(r"^\d+\.\s+", stripped):
            items = []
            while i < len(lines) and re.match(r"^\d+\.\s+", lines[i].strip()):
                items.append(re.sub(r"^\d+\.\s+", "", lines[i].strip()))
                i += 1
            out.append("<ol>" + "".join(f"<li>{_render_inline(item)}</li>" for item in items) + "</ol>")
            continue
        out.append(f"<p>{_render_inline(stripped)}</p>")
        i += 1
    if in_code:
        out.append("<pre><code>" + html.escape("\n".join(code_buf)) + "</code></pre>")
    return "\n".join(out) + (meta or "")


def _decorate_problem_figures(body_html, problem_anchors):
    """Stamp real failed or conditional evidence images only.

    Pass evidence may mention "no overflow" or "no breakage" in captions; those
    must not turn red/yellow. Styling is driven by structured defect rows or
    automated warnings mapped to anchors.
    """
    for anchor, severity in (problem_anchors or {}).items():
        if severity not in {"P0", "P1", "P2"}:
            continue
        marker = f'<span id="{anchor}" class="figure-anchor"></span>'
        if marker in body_html:
            status_class = "fail" if severity == "P0" else "risk"
            label = f"验收失败 · {severity}" if severity == "P0" else f"有条件风险 · {severity}"
            body_html = body_html.replace(
                marker,
                marker
                + f'<div class="figure-problem-banner is-{status_class}" '
                + f'data-label="{html.escape(label, quote=True)}" '
                + f'aria-label="{html.escape(label, quote=True)}">{html.escape(label)}</div>',
                1,
            )
    return body_html


def _wrap_body_figures(body_html, manifest, figure_srcs=None):
    """把正文里的「锚点 + 图片段落」升级成档案图版（figure）。

    旧版正文只有裸 `<p><img></p>`：没有图号、没有图注、失败标签靠
    `.figure-problem-banner + p::before` 取 `attr(data-label)`，而属性写在 banner 上、
    伪元素挂在段落上，渲染出来是一个没有文字的色块。这里改成显式结构：
    图注（图号 + 说明 + 状态标签 + 放大入口）在上，图版在下，底部给返回证据列表入口。
    放大入口本身是指向图片地址的普通链接，禁用 JS 时仍可直接打开原图。
    """
    figure_srcs = dict(figure_srcs or {})
    for shot in manifest or []:
        key = _figure_key(shot.get("name"))
        anchor = _figure_anchor(key)
        if not anchor:
            continue
        marker = f'<span id="{anchor}" class="figure-anchor"></span>'
        marker_at = body_html.find(marker)
        if marker_at < 0:
            continue
        cursor = marker_at + len(marker)
        banner = ""
        banner_match = re.match(
            r'\s*<div class="figure-problem-banner[^>]*>.*?</div>',
            body_html[cursor:],
            re.S,
        )
        if banner_match:
            banner = banner_match.group(0).strip()
            cursor += banner_match.end()
        next_anchor = body_html.find('<span id="fig-', cursor)
        search_end = next_anchor if next_anchor >= 0 else len(body_html)
        image_at = body_html.find("<img ", cursor, search_end)
        if image_at < 0:
            continue
        para_start = body_html.rfind("<p>", cursor, image_at)
        if para_start < 0:
            continue
        para_end = body_html.find("</p>", image_at, search_end)
        if para_end < 0:
            continue
        para_end += len("</p>")
        plate = body_html[para_start + len("<p>"):para_end - len("</p>")]
        num = (_figure_number(shot.get("name")) or key).upper()
        caption = html.escape(_evidence_caption(shot, f"图{num}"))
        action = _evidence_action(shot)
        action_html = ""
        if action:
            action_html = (
                '<div class="evidence-action" aria-label="证据缺口处理动作">'
                '<strong>这张图还不能判通过</strong>'
                f'<span><b>当前只证明：</b>{html.escape(action["current"])}</span>'
                f'<span><b>谁来处理：</b>{html.escape(action["owner"])}</span>'
                f'<span><b>处理动作：</b>{html.escape(action["action"])}</span>'
                f'<span><b>完成标准：</b>{html.escape(action["close"])}</span>'
                '</div>'
            )
        src = html.escape(figure_srcs.get(anchor, ""), quote=True)
        status = ""
        if 'is-fail' in banner:
            status = "fail"
        elif 'is-risk' in banner:
            status = "risk"
        zoom = (
            f'<a class="shot-zoom" href="{src}" target="_blank" rel="noopener noreferrer" '
            f'data-lb-open="{html.escape(anchor, quote=True)}">放大查看</a>'
            if src else ""
        )
        figure_class = f"shot is-{status}" if status else "shot"
        figure_html = (
            f'<figure class="{figure_class}" data-lb-src="{src}" '
            f'data-lb-no="图{html.escape(num, quote=True)}" data-lb-cap="{caption}">'
            f'<figcaption class="shot-head">'
            f'<span class="shot-no">图 {html.escape(num)}</span>'
            f'<span class="shot-cap">{caption}</span>'
            f'{banner}{zoom}</figcaption>'
            f'<div class="shot-frame">{plate}</div>'
            f'{action_html}'
            f'<div class="shot-foot">'
            f'<a class="figure-back-link" data-return-evidence="true" '
            f'href="#evidence-gallery" aria-label="图{html.escape(num, quote=True)}返回证据列表">'
            f'返回证据列表</a></div>'
            f'</figure>'
        )
        body_html = body_html[:marker_at] + marker + figure_html + body_html[para_end:]
    return body_html


# ── 看图优先的报告样式 ──
# 首屏只有两样：结论和一张大图。右侧切图，其余内容往下放，完整记录默认收起。
# 颜色跟随系统深浅，不引外部资源。
_REPORT_CSS = """
:root{color-scheme:light dark;
--bg:#f5f4f1;--surface:#fff;--soft:rgba(28,27,26,.05);--soft-2:rgba(28,27,26,.09);
--ink:#1c1b1a;--ink-2:#4d4a46;--ink-3:#6b6761;--line:rgba(28,27,26,.11);
--accent:#2f6b4f;--pass:#1a7f37;--warn:#8a5b00;--fail:#b42318;
--pass-soft:rgba(26,127,55,.10);--warn-soft:rgba(154,103,0,.12);--fail-soft:rgba(180,35,24,.10);
--shade:0 12px 32px rgba(28,27,26,.14);
--sans:-apple-system,"PingFang SC","HarmonyOS Sans SC","Microsoft YaHei","Helvetica Neue",sans-serif;
--mono:"SF Mono","JetBrains Mono",Consolas,monospace}
@media(prefers-color-scheme:dark){:root{
--bg:#17171b;--surface:#1f1f25;--soft:rgba(255,255,255,.06);--soft-2:rgba(255,255,255,.11);
--ink:#f2f1ef;--ink-2:#c9c6c1;--ink-3:#9c9891;--line:rgba(255,255,255,.11);
--accent:#7fc4a0;--pass:#63c98a;--warn:#e0b04d;--fail:#f08a7c;
--pass-soft:rgba(99,201,138,.14);--warn-soft:rgba(224,176,77,.14);--fail-soft:rgba(240,138,124,.15);
--shade:0 12px 32px rgba(0,0,0,.5)}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.7 var(--sans);-webkit-font-smoothing:antialiased}
a{color:var(--accent)}
button{border:0;border-radius:8px;background:var(--soft);padding:7px 12px;font:500 13px/1.4 var(--sans);color:var(--ink-2);cursor:pointer}
button:hover{background:var(--soft-2);color:var(--ink)}
button:focus-visible,input:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
/* 布局：左边看内容，右边切截图和目录 */
.layout{display:grid;grid-template-columns:minmax(0,1fr) 272px;max-width:1560px;min-height:100vh;margin:0 auto}
main{display:flex;flex-direction:column;grid-column:1;grid-row:1;min-width:0;padding:0 20px 0 32px}
aside{position:sticky;top:0;grid-column:2;grid-row:1;height:100vh;overflow:auto;overscroll-behavior:contain;padding:24px 20px 24px 8px}
.side-drawer-toggle,.side-panel{display:none}
.side-panel.active{display:block}
.side-tabs{position:sticky;top:0;z-index:1;display:flex;gap:2px;margin:0 0 10px;padding:3px;border-radius:10px;background:color-mix(in srgb,var(--ink) 7%,var(--bg))}
.side-tab{flex:1;background:transparent;color:var(--ink-3)}
.side-tab.active{background:var(--surface);color:var(--ink);font-weight:600}
.side-tab small{margin-left:5px;font:inherit;font-weight:400;color:var(--ink-3)}
.nav-empty,.section-nav-empty{color:var(--ink-3);font-size:13px}
.evidence-nav,.section-nav{display:flex;flex-direction:column;gap:4px}
.evidence-nav a{display:grid;grid-template-columns:92px minmax(0,1fr);gap:10px;align-items:center;padding:6px;border-radius:10px;color:var(--ink-2);text-decoration:none}
.evidence-nav a:hover,.section-nav-item:hover{background:var(--soft)}
.evidence-nav a.is-current{background:var(--soft-2);color:var(--ink)}
.evidence-nav .nav-thumb{display:block;width:92px;height:58px;border-radius:6px;background:var(--soft);object-fit:cover;object-position:top}
.nav-copy span{display:block;font-size:12px;color:var(--ink-3)}
.nav-copy small{display:-webkit-box;overflow:hidden;font-size:12.5px;line-height:1.45;-webkit-box-orient:vertical;-webkit-line-clamp:2}
.evidence-nav a.is-fail .nav-copy span::after{content:" · 不通过";color:var(--fail)}
.evidence-nav a.is-risk .nav-copy span::after{content:" · 有问题";color:var(--warn)}
.section-nav-item{display:flex;gap:8px;align-items:baseline;justify-content:space-between;padding:7px 10px;border-radius:8px;color:var(--ink-2);font-size:13px;line-height:1.5;text-decoration:none}
.section-nav-item.is-current{background:var(--soft-2);color:var(--ink);font-weight:600}
.section-nav-item>span small{display:none}
.section-nav-badge{flex-shrink:0;font-size:12px;font-style:normal;color:var(--fail)}
.section-nav-badge.risk{color:var(--warn)}
.section-nav-badge.gap{color:var(--ink-3)}
/* 首屏：结论一行，大图一张 */
.hero{padding:22px 0 14px}
.hero-top{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center}
.badge{padding:3px 12px;border-radius:8px;font-size:15px;font-weight:700;background:var(--soft-2)}
.badge.pass{background:var(--pass-soft);color:var(--pass)}
.badge.conditional{background:var(--warn-soft);color:var(--warn)}
.badge.fail{background:var(--fail-soft);color:var(--fail)}
.hero-top time,.hero-kind{font-size:13px;color:var(--ink-3)}
.title{margin:8px 0 0;font-size:22px;font-weight:700;line-height:1.4;text-wrap:balance}
.lead{max-width:none;margin:4px 0 0;font-size:15px;line-height:1.6;color:var(--ink-2)}
.lead b{margin-right:8px;color:var(--ink)}
.metric-grid{display:flex;flex-wrap:wrap;gap:2px 4px;margin:6px -8px 0}
.metric{display:inline-flex;gap:6px;align-items:baseline;padding:3px 8px;border-radius:8px;color:var(--ink-3);font-size:13px;text-decoration:none}
.metric:hover{background:var(--soft);color:var(--ink)}
.metric strong{font-size:15px;font-variant-numeric:tabular-nums;color:var(--ink)}
.metric.is-fail strong{color:var(--fail)}
.metric.is-risk strong{color:var(--warn)}
.metric small,.metric em{display:none}
.view-switch{display:flex;gap:2px;margin-left:auto;padding:3px;border-radius:10px;background:var(--soft)}
.view-switch button{background:transparent;padding:5px 12px}
.view-switch button.active{background:var(--surface);color:var(--ink);font-weight:600}
.viewer{flex-shrink:0;margin:0 0 28px;border-radius:14px;background:var(--surface);overflow:hidden}
.viewer.has-video{background:transparent;border-radius:0;overflow:visible}
.vw-fallback-tip{display:flex;align-items:center;gap:8px;padding:7px 14px;border-bottom:1px solid var(--line);background:var(--soft);color:var(--ink-3);font-size:12.5px;line-height:1.45}
.vw-fallback-dot{width:6px;height:6px;border-radius:50%;background:var(--ink-3);flex-shrink:0;opacity:.7}
.vw-video-slot{position:relative;margin:0 0 10px}
.vw-video-shell{border-radius:14px;background:var(--surface);border:1px solid var(--line);overflow:hidden}
.vw-vhead{display:flex;flex-wrap:wrap;gap:8px 10px;align-items:center;padding:8px 14px;border-bottom:1px solid var(--line);font-size:12.5px}
.vw-vbadge{display:inline-flex;align-items:center;gap:6px;font-weight:600;color:var(--ink)}
.vw-vbadge::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--pass)}
.vw-vnote{color:var(--ink-3);font-size:12px;min-width:0;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.vw-vtools{display:inline-flex;align-items:center;gap:4px;margin-left:auto}
.vw-vtools button{padding:3px 8px;border-radius:6px;font-size:12px}
.vw-vtools button.active{background:var(--soft-2);color:var(--ink);font-weight:600}
.vw-vtools [data-vw-top],.vw-vtools [data-vw-collapse]{display:none}
.vw-vmedia{background:var(--soft);display:flex;justify-content:center;align-items:center}
.vw-vmedia video{display:block;width:100%;max-height:clamp(260px,calc(100vh - 280px),620px);background:var(--soft);object-fit:contain}
.vw-chapters{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:8px 14px;background:var(--surface);border-top:1px solid var(--line)}
.vw-chapter{display:inline-flex;align-items:center;gap:5px;padding:4px 9px;border-radius:7px;background:var(--soft);color:var(--ink-2);font-size:12px;line-height:1.35;max-width:260px}
.vw-chapter b{font-family:var(--mono);font-size:11.5px;font-weight:600;color:var(--accent);flex-shrink:0}
.vw-chapter span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.vw-chapter.is-active{background:var(--pass-soft);color:var(--pass);font-weight:600}
.vw-chapter.is-active b{color:var(--pass)}
.vw-video-shell.is-pinned{position:fixed;top:0;left:var(--vw-pin-left,16px);width:var(--vw-pin-width,min(920px,calc(100vw - 32px)));z-index:65;display:grid;grid-template-columns:264px minmax(0,1fr);grid-template-rows:auto 1fr;gap:4px 14px;padding:8px 14px;border-radius:0 0 14px 14px;background:color-mix(in srgb,var(--surface) 95%,var(--bg));backdrop-filter:blur(12px);box-shadow:var(--shade)}
.vw-video-shell.is-pinned .vw-vmedia{grid-column:1;grid-row:1 / 3;border-radius:8px;overflow:hidden;height:152px}
.vw-video-shell.is-pinned .vw-vmedia video{height:152px;max-height:152px}
.vw-video-shell.is-pinned .vw-vhead{grid-column:2;grid-row:1;padding:0 0 4px;border-bottom:1px solid var(--line)}
.vw-video-shell.is-pinned .vw-chapters{grid-column:2;grid-row:2;padding:4px 0 0;border-top:0;background:transparent;align-content:flex-start;max-height:112px;overflow-y:auto}
.vw-video-shell.is-pinned .vw-vtools [data-vw-top],.vw-video-shell.is-pinned .vw-vtools [data-vw-collapse]{display:inline-block}
.vw-video-shell.is-pinned.is-collapsed{grid-template-columns:minmax(0,1fr);grid-template-rows:auto;padding:6px 14px}
.vw-video-shell.is-pinned.is-collapsed .vw-vmedia,.vw-video-shell.is-pinned.is-collapsed .vw-chapters{display:none}
.vw-video-shell.is-pinned.is-collapsed .vw-vhead{grid-column:1;padding:0;border-bottom:0}
body.video-is-pinned :is(h1,h2,h3,.figure-anchor,#evidence-gallery){scroll-margin-top:192px}
body.video-is-pinned.video-is-collapsed :is(h1,h2,h3,.figure-anchor,#evidence-gallery){scroll-margin-top:58px}
/* 画内已有字幕时，保留读屏播报和小窗字幕，主画面不再遮挡底部操作区。 */
.vw-subtitle-dock[data-burned-in]{width:1px;height:1px;padding:0;overflow:hidden;clip-path:inset(50%);pointer-events:none}
.vw-shot-details{border-radius:12px;background:var(--surface);border:1px solid var(--line);overflow:hidden}
.vw-shot-details>summary{padding:9px 14px;cursor:pointer;font-size:13px;font-weight:500;color:var(--ink-2);list-style:none;display:flex;align-items:center;justify-content:space-between}
.vw-shot-details>summary::-webkit-details-marker{display:none}
.vw-shot-details>summary::after{content:"展开查看关键帧";font-size:12px;color:var(--accent)}
.vw-shot-details[open]>summary{border-bottom:1px solid var(--line)}
.vw-shot-details[open]>summary::after{content:"收起关键帧"}
.vw-stage{position:relative;display:grid;place-items:center;height:clamp(280px,calc(100vh - 250px),920px);background:var(--soft)}
.vw-stage img{display:block;width:100%;height:100%;min-height:0;object-fit:contain;cursor:zoom-in}
.vw-arrow{position:absolute;top:50%;display:grid;place-items:center;width:44px;height:44px;padding:0 0 3px;border-radius:50%;background:color-mix(in srgb,var(--surface) 88%,transparent);color:var(--ink);font-size:24px;line-height:1;transform:translateY(-50%);opacity:0;transition:opacity .15s ease}
.vw-arrow:hover{background:var(--surface)}
.viewer:hover .vw-arrow,.vw-arrow:focus-visible{opacity:1}
.vw-arrow[data-vw-prev]{left:14px}
.vw-arrow[data-vw-next]{right:14px}
.vw-bar{display:flex;gap:10px;align-items:center;min-height:52px;padding:8px 16px}
.vw-no{flex-shrink:0;color:var(--ink-3);font-size:13px}
.vw-cap{min-width:0;flex:1;font-size:15px;font-weight:600;line-height:1.45}
.vw-flag{flex-shrink:0;padding:2px 9px;border-radius:6px;background:var(--warn-soft);color:var(--warn);font-size:12px;font-weight:600}
.vw-flag.fail{background:var(--fail-soft);color:var(--fail)}
.vw-flag:empty{display:none}
.vw-count{flex-shrink:0;color:var(--ink-3);font-size:13px;font-variant-numeric:tabular-nums}
/* 重点：失败、要处理的事 */
.failure-focus,.executive-focus,.business-decision{margin:0 0 28px}
.focus-kicker{display:none}
.failure-focus h2,.executive-focus h2,.business-decision h2{margin:0 0 12px;font-size:18px}
.business-decision h3{margin:20px 0 10px;font-size:15px}
.executive-summary,.decision-lead{max-width:none;margin:0 0 12px;color:var(--ink-2);font-size:14px}
.problem-grid,.executive-grid,.business-failure-grid,.environment-coverage{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:12px}
.problem-card,.executive-item,.business-failure-card,.environment-coverage-card,.evidence-meaning{padding:14px 16px;border-radius:12px;background:var(--surface)}
.problem-card strong,.executive-item strong,.environment-coverage-card strong,.evidence-meaning strong{display:block;font-size:14.5px;line-height:1.5}
.problem-card strong span{margin-right:8px;color:var(--fail)}
.problem-card.is-risk strong span{color:var(--warn)}
.problem-card.is-gap strong span{display:none}
.problem-card p,.executive-item p,.business-failure-card p{max-width:none;margin:6px 0;font-size:13px;line-height:1.65;color:var(--ink-2)}
.problem-card a,.executive-item a,.executive-matrix-link,.business-detail-links a,.business-failure-card a{font-size:13px;font-weight:600;text-decoration:none}
.problem-card a:hover,.executive-matrix-link:hover,.business-detail-links a:hover{text-decoration:underline}
.executive-item span,.environment-coverage-card span,.environment-coverage-card small,.evidence-meaning span,.evidence-meaning small{display:block;font-size:13px;color:var(--ink-3)}
.evidence-meaning .coincidence-warning{color:var(--warn)}
.executive-matrix-link{display:inline-block;margin-top:12px}
.executive-clear{color:var(--pass)}
.environment-coverage,.evidence-meaning{margin:0 0 12px}
.business-failure-card header{display:flex;gap:10px;justify-content:space-between;margin-bottom:6px;font-size:14.5px}
.business-failure-card header span{flex:none;color:var(--fail);font-size:13px}
.business-detail-links{display:flex;flex-wrap:wrap;gap:16px;margin-top:14px}
.decision-steps{display:flex;flex-wrap:wrap;gap:8px 24px;margin:0 0 14px}
.decision-steps a{display:flex;gap:8px;align-items:baseline;color:var(--ink);font-size:13px;text-decoration:none}
.decision-steps b{color:var(--ink-3)}
.decision-steps small{display:block;color:var(--ink-3);font-size:12px}
/* 完整记录 */
.toolbar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:0 0 12px}
.toolbar input{min-width:200px;flex:1;padding:8px 12px;border:0;border-radius:8px;background:var(--soft);font:inherit;font-size:14px;color:var(--ink)}
.toolbar button.active{background:var(--soft-2);color:var(--ink);font-weight:600}
.filter-count{margin-left:auto;color:var(--ink-3);font-size:12px}
#reportBody{display:block;margin:0 0 28px}
#reportBody>h1{display:none}
h1,h2,h3{scroll-margin-top:20px}
#reportBody h2{display:flex;gap:12px;align-items:center;margin:0;padding:13px 0;border-top:1px solid var(--line);font-size:17px;font-weight:600;line-height:1.5;cursor:pointer}
body[data-view="brief"] #reportBody h2{border-top:0;font-size:18px;cursor:default}
#reportBody h2.collapsed{color:var(--ink-2);font-size:15px;font-weight:500}
#reportBody h3{margin:18px 0 8px;font-size:15px}
.section-toggle{margin-left:auto;flex-shrink:0;background:transparent;color:var(--ink-3);font-weight:400}
body[data-view="brief"] .section-toggle{display:none}
p,ul,ol{margin:0 0 12px;font-size:14.5px;line-height:1.85;color:var(--ink-2)}
#reportBody>p,#reportBody>ul,#reportBody>ol,#reportBody>blockquote{max-width:760px}
ul,ol{padding-left:1.5em}
li{margin:3px 0}
b,strong{color:var(--ink)}
blockquote{margin:0 0 13px;padding:10px 14px;border-radius:10px;background:var(--soft);color:var(--ink-2)}
code{padding:1px 5px;border-radius:5px;background:var(--soft);font-family:var(--mono);font-size:.9em}
pre{margin:0 0 13px;padding:12px 14px;border-radius:10px;background:var(--soft);overflow:auto;font-size:12.5px;line-height:1.7}
pre code{padding:0;background:transparent}
.table-wrap{overflow-x:auto;margin:0 0 18px}
table{width:100%;border-collapse:collapse;font-size:14px}
th{padding:8px 16px 8px 0;color:var(--ink-3);font-size:12.5px;font-weight:500;text-align:left;white-space:nowrap}
td{padding:10px 16px 10px 0;border-top:1px solid var(--line);color:var(--ink-2);text-align:left;vertical-align:top}
td:first-child{color:var(--ink)}
tr.row-fail td:first-child{color:var(--fail);font-weight:600}
tr.row-risk td:first-child{color:var(--warn);font-weight:600}
tr.row-gap td{color:var(--ink-3)}
tr.is-hidden,tr.filter-empty-row,.evidence-card.is-hidden,.problem-card.is-hidden{display:none}
tr.filter-empty-row td{color:var(--ink-3)}
.table-wrap.has-filter-empty tr.filter-empty-row{display:table-row}
.method-note{margin:0 0 14px;color:var(--ink-3);font-size:13px}
.method-note strong{color:var(--ink-2);font-weight:500}
.evidence-action{display:grid;gap:4px;margin:0;padding:12px 16px;background:var(--warn-soft);font-size:13px;line-height:1.6}
.evidence-action strong{font-size:14px}
.evidence-action span{display:block;color:var(--ink-2)}
img{max-width:100%;height:auto;display:block}
.shot{margin:12px 0 24px;border-radius:12px;background:var(--surface);overflow:hidden}
.shot-head{display:flex;flex-wrap:wrap;gap:10px;align-items:center;padding:10px 16px}
.shot-no{flex-shrink:0;color:var(--ink-3);font-size:13px}
.shot-cap{min-width:0;flex:1;font-size:14px;font-weight:600}
.shot-zoom,.figure-back-link{flex-shrink:0;color:var(--ink-3);font-size:13px;text-decoration:none}
.shot-zoom:hover,.figure-back-link:hover{color:var(--ink)}
.shot-frame{display:flex;justify-content:center;background:var(--soft)}
.shot-frame p{margin:0;max-width:none}
.shot-frame img{max-height:min(80vh,860px);width:auto;cursor:zoom-in}
.shot-foot{padding:8px 16px}
.figure-problem-banner{flex-shrink:0;padding:2px 9px;border-radius:6px;background:var(--fail-soft);color:var(--fail);font-size:12px;font-weight:600}
.figure-problem-banner.is-risk{background:var(--warn-soft);color:var(--warn)}
.figure-anchor{display:block;height:1px;scroll-margin-top:20px}
#evidence-gallery{margin:0 0 28px;scroll-margin-top:20px}
.evidence-gallery-wrap h2{margin:0 0 12px;font-size:17px;font-weight:600}
.evidence-gallery{display:grid;grid-template-columns:repeat(auto-fill,minmax(248px,1fr));gap:16px}
.evidence-card{position:relative;display:block;color:var(--ink);text-decoration:none}
.evidence-card img{width:100%;aspect-ratio:16/10;border-radius:10px;background:var(--soft);object-fit:cover;object-position:top}
.evidence-card strong{display:block;margin-top:8px;color:var(--ink-3);font-size:12px;font-weight:400}
.evidence-card span{display:block;font-size:13px;line-height:1.5}
.card-badge{position:absolute;top:8px;left:8px;padding:2px 8px;border-radius:6px;background:var(--fail);color:#fff;font-size:12px;font-style:normal;font-weight:600}
.card-badge.risk{background:var(--warn)}
.empty-note{max-width:none;color:var(--fail)}
.colophon{margin-top:auto;padding:20px 0 32px;color:var(--ink-3);font-size:12px}
.edition-version{margin-left:6px;font-size:12px;font-weight:400;color:var(--ink-3)}
.skill-version{margin-left:8px;padding:1px 6px;border-radius:4px;background:var(--soft);font-size:11px;font-weight:500;color:var(--ink-3)}
.to-top{position:fixed;right:24px;bottom:20px;z-index:20;display:none;background:var(--surface);box-shadow:var(--shade)}
.to-top.is-on{display:block}
/* 看结论：只留结论、操作入口、问题和大图 */
body[data-view="brief"] .rb-hidden,body[data-view="brief"] .toolbar,body[data-view="brief"] #evidence-gallery{display:none}
.lightbox{position:fixed;inset:0;z-index:300;display:flex;align-items:center;justify-content:center}
.lightbox[hidden]{display:none}
.lb-backdrop,.lb-backdrop:hover{position:absolute;inset:0;border-radius:0;background:rgba(12,12,14,.94)}
.lb-frame{position:relative;display:flex;flex-direction:column;width:100%;height:100%;min-height:0;margin:0;pointer-events:none}
.lb-bar{display:flex;flex-wrap:wrap;gap:12px;align-items:center;flex-shrink:0;order:2;padding:10px 20px;color:#f2f1ef;pointer-events:auto}
.lb-no,.lb-count{color:#a8a49d;font-size:13px}
.lb-cap{min-width:0;flex:1;color:#f2f1ef;font-size:15px;font-weight:600}
.lb-bar button{background:rgba(255,255,255,.12);color:#f2f1ef}
.lb-bar button:hover{background:rgba(255,255,255,.22);color:#fff}
.lb-stage{display:flex;align-items:center;justify-content:center;flex:1;min-height:0;padding:16px 16px 0;overflow:auto;overscroll-behavior:contain}
.lb-stage img{max-width:100%;max-height:100%;width:auto;height:auto;pointer-events:auto}
@media(prefers-reduced-motion:reduce){*{scroll-behavior:auto!important;transition:none!important}}
@media print{.layout{display:block}aside,.toolbar,.to-top,.vw-arrow{display:none}}
@media(hover:none){.vw-arrow{opacity:1}}
@media(max-width:780px){
html,body{overflow-x:clip}
.layout{display:block}
main{padding:0 12px}
aside{position:sticky;top:0;z-index:20;height:auto;max-height:none;padding:6px 12px;background:var(--bg);overflow:visible}
.side-controls{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;align-items:center}
.side-tabs{margin:0}
.side-drawer-toggle{display:inline-flex;align-items:center;justify-content:center;height:32px;padding:0 10px;border-radius:7px;font-size:12px}
.side-tab{height:28px;padding:0 10px}
.side-drawer{display:none;max-height:min(54vh,420px);margin-top:8px;overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch}
aside.mobile-nav-open .side-drawer{display:block}
.side-panel{max-height:none;margin:0;overflow:visible}
.evidence-nav,.section-nav{display:flex;flex-direction:column;gap:4px}
.evidence-nav a,.section-nav-item{flex:none;min-height:44px}
.vw-stage{height:clamp(220px,52vh,640px)}
.vw-video-shell.is-pinned{left:0;width:100vw;grid-template-columns:176px minmax(0,1fr);padding:6px 12px;border-radius:0}
.vw-video-shell.is-pinned .vw-vmedia,.vw-video-shell.is-pinned .vw-vmedia video{height:104px;max-height:104px}
.figure-anchor,#evidence-gallery,h1,h2,h3{scroll-margin-top:118px}
}
@media(max-width:640px){
.side-drawer-toggle{min-height:40px}
.side-tab{min-height:34px}
.hero{padding-top:8px}
.title{font-size:17px}
.view-switch{margin-left:0}
.viewer{margin:0 -12px 20px;border-radius:0}
.vw-vhead{flex-wrap:wrap;height:auto;padding:6px 10px}
.vw-vnote{display:none}
.vw-stage{height:auto;min-height:200px}
.vw-stage img{height:auto;max-height:68vh}
.vw-bar{flex-wrap:wrap}
.vw-cap{flex-basis:100%;order:3}
.vw-no{margin-right:auto}
.evidence-gallery{grid-template-columns:1fr 1fr;gap:12px}
.filter-count{width:100%;margin-left:0}
.to-top{right:12px;bottom:12px}
.vw-arrow{width:36px;height:36px;font-size:20px;background:color-mix(in srgb,var(--surface) 72%,transparent)}
.vw-arrow[data-vw-prev]{left:6px}
.vw-arrow[data-vw-next]{right:6px}
td,th{min-width:88px}
}
"""


_BLOATED_LEAD_RE = re.compile(
    r"本轮(?:实走)?(?:核验)?共\s*\d+\s*项"
    r"|阻断与严重缺陷\s*\d+"
    r"|缺陷共\s*\d+\s*个"
    r"|P0\s*阻断"
    r"|[\(（]\d+\s*/\s*\d+[\)）]"
    r"|配齐\s*\d+\s*张",
    re.I,
)


def _clean_lead_sentence(raw_text):
    t = re.sub(r"\s+", " ", str(raw_text or "")).strip()
    t = re.sub(r"^(?:实走结论|验收结论|本轮结论|结论摘要|总结)\s*[:：]\s*", "", t).strip()
    return t


def _report_lead(markdown_content, has_ssot_metrics=False):
    """首屏一句话只说人话；所有计数交给下方结构化数字胶囊承担，剔除官腔前缀与数字复读长句。"""
    answers = {
        _plain_cell(row[0]): re.sub(r"\s+", " ", re.sub(r"[`*_]", "", row[1])).strip()
        for row in _section_table_rows(markdown_content, PLAIN_SUMMARY_SECTION)
        if len(row) >= 2
    }
    usable = _clean_lead_sentence(answers.get("产品能不能用", ""))
    if usable:
        decision = _clean_lead_sentence(answers.get("需要你决定什么", ""))
        lines = [("", usable)]
        if decision and PLAIN_NO_DECISION not in decision:
            lines.append(("待拍板", decision))
        return lines
    for match in re.finditer(r"^>\s*(.+)$", markdown_content or "", re.M):
        raw_quote = re.sub(r"\s+", " ", re.sub(r"[`*_]", "", match.group(1))).strip()
        if not raw_quote or re.match(r"Verdict\b", raw_quote, re.I):
            continue
        cleaned = _clean_lead_sentence(raw_quote)
        if not cleaned:
            continue
        if has_ssot_metrics and (len(cleaned) > 48 or _BLOATED_LEAD_RE.search(cleaned)):
            return []
        return [("", cleaned)]
    return []


def _build_webvtt_data_uri(subtitles):
    """生成内联标准 WebVTT 字幕轨 Data URI，兼容原生播放器与无障碍辅助读取。"""
    if not subtitles:
        return ""

    def _vtt_ts(sec):
        ms_total = max(0, int(round(float(sec or 0.0) * 1000)))
        hh = ms_total // 3600000
        mm = (ms_total % 3600000) // 60000
        ss = (ms_total % 60000) // 1000
        ms = ms_total % 1000
        return f"{hh:02d}:{mm:02d}:{ss:02d}.{ms:03d}"

    lines = ["WEBVTT", ""]
    for idx, cue in enumerate(subtitles, start=1):
        s_sec = float(cue.get("startSec") or 0.0)
        e_sec = max(s_sec + 0.35, float(cue.get("endSec") or (s_sec + 1.2)))
        badge = str(cue.get("badge") or "").strip()
        text = str(cue.get("text") or "").strip().replace("\n", " ")
        if not text:
            continue
        prefix = f"[{badge}] " if badge else ""
        lines.append(str(idx))
        lines.append(f"{_vtt_ts(s_sec)} --> {_vtt_ts(e_sec)}")
        lines.append(f"{prefix}{text}")
        lines.append("")
    from urllib.parse import quote
    return "data:text/vtt;charset=utf-8," + quote("\n".join(lines))


def _normalize_video_subtitles(video_subtitles, video_chapters, manifest):
    """归一化双态讲解字幕（即将操作 + 重点核验），缺失时自动从章节与截图清单补齐。"""
    shots_by_name = {
        str(s.get("name") or "").strip(): s
        for s in (manifest or [])
        if str(s.get("name") or "").strip()
    }
    cues = []
    for raw in video_subtitles or []:
        text = str(raw.get("text") or "").strip()
        if not text:
            continue
        phase = "verify" if str(raw.get("phase") or "") == "verify" else "intent"
        shot_name = str(raw.get("shotName") or "").strip()
        shot = shots_by_name.get(shot_name) if shot_name else None
        status = str(raw.get("status") or "").strip()
        if not status and shot:
            status = "fail" if (shot.get("failureEvidence") or shot.get("warnings")) else "pass"
        s_sec = round(max(0.0, float(raw.get("startSec") or 0.0)), 2)
        e_sec = round(max(s_sec + 0.4, float(raw.get("endSec") or (s_sec + 1.2))), 2)
        item = {
            "phase": phase,
            "badge": str(raw.get("badge") or ("重点核验" if phase == "verify" else "即将操作")).strip(),
            "text": text,
            "startSec": s_sec,
            "endSec": e_sec,
            "shotName": shot_name,
            "status": status or "pass",
        }
        if raw.get("isCard") is True:
            item["isCard"] = True
        if isinstance(raw.get("stepNo"), int) and not isinstance(raw.get("stepNo"), bool):
            item["stepNo"] = raw["stepNo"]
        # prepare_walkthrough 将实录等比放入 1440×900，顶部 180 像素是另有文字轨的字幕。
        # 只为能核对来源取景的硬字幕场次计算留白。片头、片尾、无取景或另有标记的片段保持全画幅。
        box = raw.get("crop")
        device = {"desktop": "电脑", "mobile": "手机"}.get(str(raw.get("device")))
        offset = raw.get("sourceStartSec")
        if (raw.get("burnedIn") is True and device and not raw.get("overlayMarks")
                and isinstance(box, list) and len(box) == 4 and all(type(n) is int and 0 <= n <= 65536 for n in box)
                and box[2] > 0 and box[3] > 0 and isinstance(offset, (float, int)) and 0 <= offset < 86400):
            item["gutterPct"] = max(0, 50 * (1 - (900 * box[2]) / (1440 * box[3])))
            item["frameLabel"] = f"{device} · {str(raw.get('label') or '局部')[:20]} · 原片 +{offset:g} 秒"
        if raw.get("overlayMarks") and isinstance(raw.get("marks"), list):
            item["marks"] = raw["marks"]
        cues.append(item)

    if not cues and video_chapters:
        chs = list(video_chapters)
        for idx, ch in enumerate(chs):
            t_sec = round(max(0.0, float(ch.get("timeSec") or 0.0)), 2)
            next_t = (
                round(float(chs[idx + 1].get("timeSec") or (t_sec + 2.0)), 2)
                if idx + 1 < len(chs)
                else round(t_sec + 2.2, 2)
            )
            shot_name = str(ch.get("name") or "").strip()
            shot = shots_by_name.get(shot_name)
            label = str(ch.get("label") or (shot and shot.get("caption")) or shot_name or f"步骤 {idx + 1}").strip()
            status = "fail" if (shot and (shot.get("failureEvidence") or shot.get("warnings"))) else "pass"
            # 旧章节只记录截图时刻，无法从结果倒推出真实操作时间。
            cues.append({
                "phase": "verify",
                "badge": f"重点核验 #{idx + 1}",
                "text": label,
                "startSec": t_sec,
                "endSec": round(max(t_sec + 0.9, min(next_t - 0.05, t_sec + 2.6)), 2),
                "shotName": shot_name,
                "status": status,
            })
    return cues


def build_interactive_html(
    title,
    verdict,
    markdown_content,
    manifest,
    flavor="acceptance",
    figure_srcs=None,
    report_version="v0.9",
    video_src="",
    video_note="",
    video_chapters=None,
    video_fallback_note="",
    video_scene_switches=None,
    video_subtitles=None,
    video_speed_segments=None,
    skill_version=None,
    quality_gate_mode="enforced",
):
    """交互式验收 HTML（模板契约 interactive-html-v2 不变，首屏是结论加一张大图）。

    flavor 只决定报告叫什么：acceptance 是单次验收，daily 是每日巡检。
    结构性 class（layout/hero/evidence-nav/reportBody 等）与模板标记保持兼容，
    CDS reports.ts 的 validateAcceptanceHtmlTemplate 与 gate 测试依赖它们。
    """
    report_kind_name = {"daily": "每日巡检"}.get(flavor, "验收报告")
    report_version = (report_version or "v0.9").strip()
    if not re.fullmatch(r"v\d+\.\d+", report_version):
        raise RuntimeError(f"报告版本号格式非法：{report_version!r}，应为 v<主版本>.<次版本>")
    resolved_skill_version = (skill_version or get_skill_version()).strip()
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:-[a-z0-9.]+)?", resolved_skill_version):
        raise RuntimeError(f"技能模板版本号格式非法：{resolved_skill_version!r}，应为 X.Y.Z")
    resolved_gate_mode = (quality_gate_mode or "enforced").strip()
    resolved_gate_stamp = f"{QUALITY_GATE_VERSION}:{resolved_gate_mode}"
    generator_meta = {
        "skillVersion": resolved_skill_version,
        "qualityGate": QUALITY_GATE_VERSION,
        "gateMode": resolved_gate_mode,
    }
    manifest_errors = _manifest_figure_errors(manifest)
    if manifest_errors:
        raise RuntimeError("交互报告证据关系门禁未通过：\n- " + "\n- ".join(manifest_errors))
    figure_srcs = dict(figure_srcs or _figure_src_map(markdown_content))
    render_markdown = markdown_content
    for shot in manifest:
        original_caption = str(shot.get("caption") or "").strip()
        display_caption = _evidence_caption(shot, original_caption)
        if original_caption and display_caption != original_caption:
            render_markdown = render_markdown.replace(original_caption, display_caption)
        action = _evidence_action(shot)
        if action:
            translated_gap = re.compile(
                rf'{re.escape(action["module"])}：\s*{re.escape(action["state"])}'
                r'尚未形成通过证据，需要干预或补跑'
            )
            render_markdown = translated_gap.sub(action["caption"], render_markdown)
    render_markdown = render_markdown.replace("代码不干扰主管", "技术信息不干扰结论阅读")
    for technical_state, readable_state in _EVIDENCE_STATE_TRANSLATIONS.items():
        render_markdown = render_markdown.replace(technical_state, readable_state)
    problem_items = _collect_problem_items(render_markdown, manifest)
    problem_anchors = {
        it["anchor"]: it["severity"]
        for it in problem_items
        if it.get("anchor")
    }
    body_html = _decorate_problem_figures(markdown_to_html(render_markdown), problem_anchors)
    body_html = _wrap_body_figures(body_html, manifest, figure_srcs)
    video_html = ""
    section_navigation = _collect_section_navigation(render_markdown, problem_items)

    def section_anchor(pattern):
        section = next(
            (entry for entry in section_navigation if re.search(pattern, entry["title"], re.I)),
            None,
        )
        return section["id"] if section else ""

    # 重点卡只能指向正文真实存在的章节。报告允许使用「总缺口账本」或
    # 「覆盖缺口」两种标题，链接目标必须跟随本次实际解析结果，禁止硬编码标题。
    gap_section_anchor = (
        section_anchor(r"^总缺口账本(?:\s|$)")
        or section_anchor(r"^覆盖缺口(?:\s|$)")
        or section_anchor(r"缺口")
    )
    defect_section_anchor = section_anchor(r"^(?:\d+\.\s*)?缺陷清单(?:[（(]P0-P3[）)])?(?:\s|$)")
    verdict_cn, verdict_class = {
        "pass": ("通过", "pass"),
        "conditional": ("原则性通过", "conditional"),
        "fail": ("不通过", "fail"),
    }.get(verdict, (verdict, "unknown"))
    row_fail_count = sum(1 for it in problem_items if it.get("severity") == "P0")
    row_risk_count = sum(1 for it in problem_items if it.get("severity") in {"P1", "P2"})
    row_gap_count = _coverage_gap_count(markdown_content)
    reviewer_summary = _reviewer_summary(markdown_content)
    business_summary = _business_decision_summary(markdown_content)
    report_time = _extract_report_time(markdown_content)
    report_time_html = (
        f'<time>报告时间 · {html.escape(report_time)}</time>' if report_time else ""
    )
    def _fmt_mmss(sec):
        total_s = max(0, int(round(float(sec or 0))))
        return f"{total_s // 60}:{total_s % 60:02d}"

    normalized_subtitles = _normalize_video_subtitles(video_subtitles, video_chapters, manifest) if video_src else []
    subtitles_json = json.dumps(normalized_subtitles, ensure_ascii=False).replace("</", "<\\/")

    # 统一在此处解析最终章节跳点（若未显式传 video_chapters 但有字幕轨，提前派生），
    # 确保缩略图秒数、结构化账本 seekSec、sceneSwitches 与顶部跳点按钮共用同一份跳点真源。
    effective_chapters = list(video_chapters or [])
    if video_src and not effective_chapters and normalized_subtitles:
        derived = []
        for cue in normalized_subtitles:
            badge = str(cue.get("badge") or "")
            if badge == "验收范围" and len(normalized_subtitles) > 1:
                continue
            if cue.get("phase") == "intent" or cue.get("status") == "fail" or cue.get("shotName"):
                txt = str(cue.get("text") or "").strip()
                if not txt:
                    continue
                t_val = float(cue.get("startSec") or 0.0)
                if derived and abs(t_val - derived[-1]["timeSec"]) < 1.5 and derived[-1]["label"] == txt:
                    continue
                derived.append({
                    "timeSec": t_val,
                    "label": txt,
                    "name": str(cue.get("shotName") or ""),
                })
                if len(derived) >= 16:
                    break
        if not derived:
            derived = [
                {
                    "timeSec": float(normalized_subtitles[0].get("startSec") or 0.0),
                    "label": str(normalized_subtitles[0].get("text") or "全程实走").strip(),
                    "name": str(normalized_subtitles[0].get("shotName") or ""),
                }
            ]
        effective_chapters = derived

    chapter_time_by_name = {}
    for ch in effective_chapters:
        ch_name = str(ch.get("name") or "").strip()
        if ch_name and ch_name not in chapter_time_by_name:
            chapter_time_by_name[ch_name] = float(ch.get("timeSec") or 0.0)

    figures = []
    gallery_cards = []
    stage_shots = []
    for shot in manifest:
        shot_name_raw = str(shot.get("name") or "").strip()
        key = _figure_key(shot_name_raw)
        anchor = _figure_anchor(key)
        if not anchor:
            continue
        num = _figure_number(shot_name_raw) or key
        label = f"图{num.upper()}"
        cap = html.escape(_evidence_caption(shot, label))
        raw_src = figure_srcs.get(anchor, "")
        if not raw_src:
            raise RuntimeError(f"交互报告证据关系门禁未通过：{anchor} 缺少最终图片地址")
        src = html.escape(raw_src, quote=True)
        thumb = f'<img src="{src}" alt="{cap}" loading="eager" decoding="async"/>'
        nav_thumb = f'<img class="nav-thumb" src="{src}" alt="{cap}" loading="eager" decoding="async"/>'
        warnings = " ".join(str(w) for w in (shot.get("warnings") or []))
        severity = problem_anchors.get(anchor) or _severity_from_text(warnings)
        status_class = _severity_class(severity)
        nav_class = f' class="is-{status_class}"' if status_class else ""
        card_class = f"evidence-card is-{status_class}" if status_class else "evidence-card"
        badge = f'<em class="card-badge {status_class}">{html.escape(severity)}</em>' if severity else ""
        has_ch_time = video_src and shot_name_raw in chapter_time_by_name
        ch_time_val = chapter_time_by_name.get(shot_name_raw, 0.0)
        nav_time_html = (
            f'<b class="nav-time" title="对应实走视频 {_fmt_mmss(ch_time_val)}">{_fmt_mmss(ch_time_val)}</b>'
            if has_ch_time else ""
        )
        extra_nav_attrs = f' data-shot-name="{html.escape(shot_name_raw, quote=True)}"' if shot_name_raw else ""
        if has_ch_time:
            extra_nav_attrs += f' data-shot-seek="{ch_time_val:.2f}"'
        figures.append(
            f'<a{nav_class} href="#{anchor}" data-stage-link title="{cap}"{extra_nav_attrs}>{nav_thumb}'
            f'<div class="nav-copy"><span>{label}{nav_time_html}</span><small>{cap}</small></div></a>'
        )
        stage_shots.append({
            "src": src,
            "cap": cap,
            "label": label,
            "status": status_class,
            "name": shot_name_raw,
            "seekSec": ch_time_val if has_ch_time else None,
        })
        gallery_cards.append(
            f'<a class="{card_class}" href="#{anchor}">{badge}'
            f'{thumb}<strong>{label}</strong><span>{cap}</span></a>'
        )

    # 统一视觉验收首屏：左主舞台支持「带双态讲解字幕的实走视频 <-> 高清圈注大图」原位切换，
    # 右侧保留验收图片列表；无视频时优雅降级为关键帧大图并给出轻量提示。
    viewer_html = ""
    speed_segments_json = "[]"
    start = 0
    shot_inner_html = ""
    if stage_shots:
        start = min(
            range(len(stage_shots)),
            key=lambda index: ({"fail": 0, "risk": 1}.get(stage_shots[index]["status"], 2), index),
        )
        first = stage_shots[start]
        flag = {"fail": "不通过", "risk": "有问题"}.get(first["status"], "")
        jump_video_btn = (
            '<button type="button" class="vw-jump-video" data-vw-jump-video>切回此步视频</button>'
            if video_src else ""
        )
        shot_inner_html = (
            f'<div class="vw-stage"><img data-vw-image src="{first["src"]}" alt="{first["cap"]}"/>'
            '<button type="button" class="vw-arrow" data-vw-prev aria-label="上一张">&#8249;</button>'
            '<button type="button" class="vw-arrow" data-vw-next aria-label="下一张">&#8250;</button></div>'
            f'<div class="vw-bar"><span class="vw-no" data-vw-no>{first["label"]}</span>'
            f'<span class="vw-cap" data-vw-cap>{first["cap"]}</span>'
            f'<span class="vw-flag {first["status"]}" data-vw-flag>{flag}</span>'
            f'{jump_video_btn}'
            f'<span class="vw-count" data-vw-count>{start + 1} / {len(stage_shots)}</span>'
            '<button type="button" data-vw-zoom>放大</button></div>'
        )
    if video_src:
        # 双端重名跳点自动补齐「桌面 · / 手机 ·」前缀，杜绝电脑与手机跳点名称完全相同（VR-05）
        shots_by_name_ch = {str(s.get("name") or "").strip(): s for s in (manifest or []) if s.get("name")}
        raw_labels = [
            str(ch.get("label") or ch.get("name") or f"步骤 {idx + 1}").strip()
            for idx, ch in enumerate(effective_chapters)
        ]
        dup_labels = {lbl for lbl in raw_labels if raw_labels.count(lbl) >= 2}

        def _chapter_viewport_prefix(ch_obj, raw_lbl):
            if re.match(r"^(?:桌面|电脑|手机|触控|窄屏|移动)", raw_lbl):
                return ""
            ch_name = str(ch_obj.get("name") or "").strip()
            shot_obj = shots_by_name_ch.get(ch_name) or {}
            probe = f"{ch_name} {shot_obj.get('caption') or ''}"
            if shot_obj.get("isMobile") or shot_obj.get("viewportClass") == "mobile" or re.search(r"mobile|phone|窄屏|手机|触控|\d+M\b", probe, re.I):
                return "手机 · "
            if shot_obj or re.search(r"desktop|pc|桌面|电脑", probe, re.I):
                return "桌面 · "
            return ""

        default_vnote = f"{len(effective_chapters)} 步连播 · 闲置自动快进" if effective_chapters else "连播 · 闲置自动快进"
        note_text = html.escape(video_note or default_vnote)
        normalized_speed_segs = []
        for seg in (video_speed_segments or []):
            if not isinstance(seg, dict):
                continue
            try:
                ss = float(seg.get("startSec") or 0.0)
                ee = float(seg.get("endSec") or 0.0)
                rt = float(seg.get("rate") or 1.0)
            except (TypeError, ValueError):
                continue
            if ee > ss and rt > 1.05:
                normalized_speed_segs.append({
                    "startSec": round(ss, 2),
                    "endSec": round(ee, 2),
                    "rate": round(rt, 1),
                    "label": str(seg.get("label") or "跳过闲置").strip(),
                    "burnedIn": bool(seg.get("burnedIn", False)),
                })
        est_total_dur = 0.0
        for cue in normalized_subtitles:
            est_total_dur = max(est_total_dur, float(cue.get("endSec") or 0.0))
        for ch in effective_chapters:
            est_total_dur = max(est_total_dur, float(ch.get("timeSec") or 0.0) + 4.0)
        for seg in normalized_speed_segs:
            est_total_dur = max(est_total_dur, float(seg.get("endSec") or 0.0))
        est_total_dur = max(est_total_dur, 1.0)
        stage_shot_by_name = {s["name"]: s for s in stage_shots if s.get("name")}

        chapter_btns = []
        step_menu_items = []
        first_ch_label = ""
        for idx, ch in enumerate(effective_chapters):
            t_sec = float(ch.get("timeSec") or 0.0)
            next_t = (
                float(effective_chapters[idx + 1].get("timeSec") or (t_sec + 4.0))
                if idx + 1 < len(effective_chapters)
                else max(est_total_dur, t_sec + 4.0)
            )
            seg_end = max(t_sec + 0.5, next_t)
            track_start = 0.0 if idx == 0 else t_sec
            seg_dur = max(0.5, seg_end - track_start)
            raw_lbl = raw_labels[idx]
            if raw_lbl in dup_labels:
                prefix = _chapter_viewport_prefix(ch, raw_lbl)
                if prefix:
                    raw_lbl = prefix + raw_lbl
            if idx == 0:
                first_ch_label = raw_lbl
            short_lbl = html.escape(raw_lbl[:24] + ("..." if len(raw_lbl) > 24 else ""))
            ch_name = str(ch.get("name") or "").strip()
            linked_shot = stage_shot_by_name.get(ch_name) or {}
            seg_status = linked_shot.get("status") or ""
            seg_status_cls = f" is-{seg_status}" if seg_status in {"fail", "risk"} else ""
            ch_shot_attr = f' data-vw-shot="{html.escape(ch_name, quote=True)}"' if ch_name else ""
            ch_thumb_attr = (
                f' data-seg-thumb="{linked_shot["src"]}"'
                if linked_shot.get("src") else ""
            )
            fast_ticks = []
            for fseg in normalized_speed_segs:
                ov_s = max(track_start, fseg["startSec"])
                ov_e = min(seg_end, fseg["endSec"])
                if ov_e > ov_s:
                    lp = (ov_s - track_start) / seg_dur * 100.0
                    wp = max(3.0, (ov_e - ov_s) / seg_dur * 100.0)
                    r_txt = f"{fseg['rate']:g}x"
                    fast_ticks.append(
                        f'<s class="vw-seg-fast" style="left:{lp:.2f}%;width:{min(100.0 - lp, wp):.2f}%" '
                        f'title="闲置快进 {r_txt}"></s>'
                    )
            chapter_btns.append(
                f'<button type="button" class="vw-chapter vw-seg{" is-active" if idx == 0 else ""}{seg_status_cls}" '
                f'data-vw-seek="{t_sec:.2f}" data-seg-start="{track_start:.2f}" data-seg-end="{seg_end:.2f}" '
                f'data-seg-idx="{idx}" data-seg-label="{html.escape(raw_lbl, quote=True)}"'
                f'{ch_shot_attr}{ch_thumb_attr} style="flex-grow:{max(2.0, seg_dur):.2f}" '
                f'title="{idx + 1} · {html.escape(raw_lbl, quote=True)} ({_fmt_mmss(t_sec)})">'
                f'<i class="vw-seg-track">{"".join(fast_ticks)}<em class="vw-seg-fill" style="width:0%"></em></i>'
                f'<span class="vw-seg-cap"><b>{idx + 1}</b><span>{short_lbl}</span></span></button>'
            )
            pick_thumb = (
                f'<img class="vw-step-pick-thumb" src="{linked_shot["src"]}" alt="" loading="lazy"/>'
                if linked_shot.get("src") else ""
            )
            pick_flag = (
                '<em class="vw-step-pick-flag is-fail">不通过</em>' if seg_status == "fail"
                else ('<em class="vw-step-pick-flag is-risk">风险</em>' if seg_status == "risk" else "")
            )
            step_menu_items.append(
                f'<button type="button" class="vw-step-pick{" is-active" if idx == 0 else ""}{seg_status_cls}" '
                f'data-vw-step-pick="{idx}" role="menuitem">'
                f'<b class="vw-step-pick-no">{idx + 1:02d}</b>{pick_thumb}'
                f'<span class="vw-step-pick-lbl">{html.escape(raw_lbl)}</span>{pick_flag}'
                f'<time class="vw-step-pick-time">{_fmt_mmss(t_sec)}</time></button>'
            )
        is_dense_scrubber = len(chapter_btns) > 6
        scrubber_cls = "vw-scrubber is-dense" if is_dense_scrubber else "vw-scrubber"
        steps_menu_html = (
            f'<details class="vw-steps-menu" data-vw-steps-menu>'
            f'<summary class="vw-steps-trigger">全部 {len(chapter_btns)} 步</summary>'
            f'<div class="vw-steps-pop" role="menu" aria-label="全部关键步骤">{"".join(step_menu_items)}</div>'
            '</details>'
            if is_dense_scrubber else ""
        )
        fast_pill_html = (
            f'<span class="vw-scrubber-fast-pill" data-vw-fast-pill '
            f'title="已对视频中超过 1 秒的无意义闲置等待做平滑快进">'
            f'闲置加速 {len(normalized_speed_segs)} 段</span>'
            if normalized_speed_segs else ""
        )
        video_note_html = f'<div class="vw-vnote" title="{note_text}">{note_text}</div>' if note_text else ""
        has_chapters = bool(chapter_btns)
        play_btn_html = (
            '<button type="button" class="vw-play-btn" data-vw-play-btn data-vw-video-only '
            'aria-label="播放视频" title="播放 / 暂停（空格）">'
            '<svg data-vw-play-svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">'
            '<polygon points="6 4 20 12 6 20 6 4"/></svg>'
            '<svg data-vw-pause-svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" hidden>'
            '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>'
            '</button>'
        )
        step_nav_html = (
            '<button type="button" class="vw-step-arrow" data-vw-seg-prev data-vw-video-only aria-label="上一步" title="上一步" disabled>&#8249;</button>'
            f'<span class="vw-scrubber-now" data-vw-scrubber-now data-vw-video-only><b>1/{len(chapter_btns)}</b>'
            f'<span>{html.escape(first_ch_label)}</span></span>'
            f'<button type="button" class="vw-step-arrow" data-vw-seg-next data-vw-video-only aria-label="下一步" title="下一步"{" disabled" if len(chapter_btns) <= 1 else ""}>&#8250;</button>'
            if has_chapters else ""
        )
        scrubber_bar_html = (
            f'<div class="vw-chapters vw-scrubber-bar" data-vw-video-only role="group" aria-label="视频步骤跳点">{"".join(chapter_btns)}</div>'
            if has_chapters
            else (
                '<div class="vw-scrubber-bar vw-progress-bar" data-vw-video-only role="group" aria-label="视频播放进度">'
                '<button type="button" class="vw-progress-fallback" data-vw-progress-fallback aria-label="拖动跳转播放进度">'
                '<i class="vw-seg-track"><em class="vw-seg-fill" data-vw-fallback-fill style="width:0%"></em></i></button></div>'
            )
        )
        speed_segments_json = json.dumps(normalized_speed_segs, ensure_ascii=False).replace("</", "<\\/")
        poster_attr = f' poster="{stage_shots[start]["src"]}"' if stage_shots else ""
        vtt_uri = _build_webvtt_data_uri(normalized_subtitles)
        track_html = (
            f'<track kind="captions" srclang="zh" label="验收讲解" src="{html.escape(vtt_uri, quote=True)}"/>'
            if vtt_uri else ""
        )
        first_sub = normalized_subtitles[0] if normalized_subtitles else None
        init_phase = html.escape(first_sub["phase"] if first_sub else "intent", quote=True)
        init_status = html.escape(first_sub["status"] if first_sub else "pass", quote=True)
        init_badge = html.escape(first_sub["badge"] if first_sub else "实走讲解")
        init_text = html.escape(first_sub["text"] if first_sub else "实走视频已就绪，点击播放查看完整操作与关键标记核验")
        sub_hidden = "" if first_sub and first_sub["startSec"] == 0 else " hidden"
        burned_in = bool(video_subtitles) and all(cue.get("burnedIn") for cue in video_subtitles)
        dock_attr = " data-burned-in" if burned_in else ""
        framed_attr = " data-walkthrough" if burned_in and any("gutterPct" in c for c in normalized_subtitles) else ""
        cc_button = "" if burned_in else (
            '<button type="button" class="active" data-vw-video-only data-vw-cc aria-pressed="true">字幕开</button>'
        )
        mode_tabs_html = (
            '<div class="vw-mode-tabs" role="tablist" aria-label="主舞台视图切换">'
            '<button type="button" role="tab" aria-selected="true" class="vw-mode-btn active" data-vw-mode="video" id="acceptance-video-title">实走视频</button>'
            f'<button type="button" role="tab" aria-selected="false" class="vw-mode-btn" data-vw-mode="image">验收大图 <small>{len(stage_shots)}</small></button>'
            '</div>'
            if stage_shots
            else '<span class="vw-vbadge" id="acceptance-video-title">实走视频</span>'
        )
        image_layer_html = (
            f'<div class="vw-image-layer" data-vw-image-layer>{shot_inner_html}</div>'
            if shot_inner_html else ""
        )
        unified_tools_html = (
            '<div class="vw-vtools">'
            f'{mode_tabs_html}'
            '<div class="vw-rate-group" data-vw-video-only role="group" aria-label="播放倍速">'
            '<button type="button" class="active" data-vw-rate="1">1x</button>'
            '<button type="button" data-vw-rate="1.5">1.5x</button>'
            '<button type="button" data-vw-rate="2">2x</button>'
            '</div>'
            f'{cc_button}'
            '<button type="button" class="active" data-vw-video-only data-vw-pin aria-pressed="true" title="向下滚动时自动缩小常驻顶部">常驻</button>'
            '<button type="button" data-vw-video-only data-vw-natural aria-pressed="false" title="按录制尺寸查看，可滚动看细节">原尺寸</button>'
            f'{steps_menu_html}'
            '<button type="button" data-vw-video-only data-vw-expand aria-label="放大视频" aria-pressed="false">放大</button>'
            '<button type="button" data-vw-video-only data-vw-top>回首屏</button>'
            '<button type="button" data-vw-video-only data-vw-collapse>收起</button>'
            '<button type="button" data-vw-image-only data-vw-prev-top>上一张</button>'
            '<button type="button" data-vw-image-only data-vw-next-top>下一张</button>'
            '<button type="button" data-vw-image-only data-vw-zoom-top>全屏放大</button>'
            '</div>'
        )
        chapters_html = (
            f'<div class="{scrubber_cls}" data-vw-scrubber aria-label="视频播放与关键步骤控制条">'
            f'{scrubber_bar_html}'
            '<div class="vw-scrubber-head">'
            '<div class="vw-scrubber-nav">'
            f'{play_btn_html}'
            f'{step_nav_html}'
            f'<span class="vw-scrubber-time" data-vw-video-only data-vw-scrubber-time>0:00 / {_fmt_mmss(est_total_dur)}</span>'
            '</div>'
            f'<div class="vw-scrubber-meta">{fast_pill_html}{unified_tools_html}</div>'
            '</div>'
            '<div class="vw-seg-tooltip" data-vw-seg-tooltip hidden aria-hidden="true">'
            '<img data-vw-tip-img alt="" hidden/>'
            '<div class="vw-seg-tip-copy"><b data-vw-tip-meta></b><span data-vw-tip-title></span></div>'
            '</div></div>'
        )
        video_block = (
            '<div class="vw-video-slot" data-vw-video-slot>'
            f'<div class="vw-video-shell" data-vw-video-shell{framed_attr}>'
            '<div class="vw-stage-deck">'
            '<div class="vw-vmedia">'
            f'<video data-acceptance-video aria-labelledby="acceptance-video-title" autoplay muted playsinline preload="metadata"{poster_attr} src="{html.escape(video_src, quote=True)}">{track_html}</video>'
            '<button type="button" class="vw-video-hit is-paused" data-vw-play-toggle aria-label="点击画面播放或暂停视频" title="点击画面播放 / 暂停">'
            '<span class="vw-play-icon" aria-hidden="true">'
            '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>'
            '</span></button>'
            '<div class="vw-accel-badge" data-vw-accel-badge aria-live="polite">'
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
            '<polygon points="13 19 22 12 13 5 13 19"/><polygon points="2 19 11 12 2 5 2 19"/></svg>'
            '<strong data-vw-accel-rate>快进 6x</strong><span data-vw-accel-label>跳过闲置</span></div>'
            '<div class="vw-marker-layer" data-vw-marker-layer aria-hidden="true"></div>'
            '<div class="vw-scene-toast" data-vw-scene-toast data-cross="true" aria-live="polite">'
            '<span class="vw-scene-kind" data-vw-scene-kind></span><strong data-vw-scene-text></strong></div>'
            f'<div class="vw-subtitle-dock" data-vw-subtitle-dock{dock_attr} data-phase="{init_phase}" data-status="{init_status}"{sub_hidden} aria-live="polite">'
            f'<span class="vw-sub-badge" data-vw-sub-badge>{init_badge}</span>'
            f'<span class="vw-sub-text" data-vw-sub-text>{init_text}</span></div>'
            '</div>'
            f'{image_layer_html}'
            '</div>'
            f'<div class="vw-pinned-sub" data-vw-pinned-sub{dock_attr}{sub_hidden}>'
            f'<span class="vw-sub-badge" data-vw-pin-badge>{init_badge}</span>'
            f'<span data-vw-pin-text>{init_text}</span></div>'
            f'{chapters_html}'
            '</div></div>'
        )
        viewer_html = (
            f'<section class="viewer has-video" data-viewer id="acceptance-main-stage" data-vw-start="{start}" data-stage-mode="video" aria-label="视觉验收主舞台">'
            f'{video_block}</section>'
        )
    elif stage_shots:
        speed_segments_json = "[]"
        fallback_bar = (
            '<div class="vw-fallback-tip" data-video-fallback>'
            '<span class="vw-fallback-dot" aria-hidden="true"></span>'
            f'<span>{html.escape(video_fallback_note)}</span></div>'
            if video_fallback_note else ""
        )
        viewer_html = (
            f'<section class="viewer" data-viewer id="acceptance-main-stage" data-vw-start="{start}" aria-label="验收截图">'
            f'{fallback_bar}{shot_inner_html}</section>'
        )

    def _clean_nav_title(raw_title):
        t = re.sub(r"<[^>]+>", " ", str(raw_title or ""))
        t = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", t)
        t = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", t)
        t = re.sub(r"`([^`]*)`", r"\1", t)
        t = re.sub(r"\*\*([^*]+)\*\*", r"\1", t)
        t = re.sub(r"[*`]", "", t)
        t = re.sub(r"(?<!\w)_+|_+(?!\w)", "", t)
        return re.sub(r"\s+", " ", t).strip()

    report_ssot = _ledger_view.compute_report_ssot(
        verdict=verdict,
        markdown_content=render_markdown,
        manifest=manifest or [],
        figure_srcs=figure_srcs,
        video_chapters=effective_chapters,
        problem_items=problem_items,
        row_gap_count=row_gap_count,
        figure_key_fn=_figure_key,
        figure_anchor_fn=_figure_anchor,
        evidence_caption_fn=_evidence_caption,
    )
    ledger_nav = _ledger_view.summarize_ledger_navigation(report_ssot)
    primary_nav_items = []
    if viewer_html:
        stage_badge = f"{len(stage_shots)} 图" if stage_shots else "视频"
        primary_nav_items.append(
            '<a class="section-nav-item" href="#acceptance-main-stage">'
            '<span><small>01</small><b class="nav-title-text">视频与大图</b></span>'
            f'<em class="section-nav-badge ok">{html.escape(stage_badge)}</em></a>'
        )
    if ledger_nav.get("total", 0) > 0:
        ld_total = ledger_nav["total"]
        ld_pass = ledger_nav["passed"]
        ld_fail = ledger_nav["failed"]
        ld_cls = "fail" if ld_fail > 0 else "ok"
        ld_badge = f"{ld_fail} 未过" if ld_fail > 0 else f"{ld_pass}/{ld_total}"
        primary_nav_items.append(
            '<a class="section-nav-item" href="#design-acceptance-ledger">'
            f'<span><small>{"02" if viewer_html else "01"}</small><b class="nav-title-text">检查清单</b></span>'
            f'<em class="section-nav-badge {ld_cls}">{html.escape(ld_badge)}</em></a>'
        )
        for w_entry in ledger_nav.get("ways") or []:
            w_ok = w_entry["passed"] == w_entry["total"]
            w_cls = "ok" if w_ok else "fail"
            primary_nav_items.append(
                f'<a class="section-nav-item is-sub" href="#dc-way-card-{html.escape(w_entry["id"], quote=True)}">'
                f'<span><b class="nav-title-text">{html.escape(w_entry["name"])}</b></span>'
                f'<em class="section-nav-badge {w_cls}">{w_entry["passed"]}/{w_entry["total"]}</em></a>'
            )

    alert_sections = []
    step_sections = []
    appendix_sections = []
    for index, section in enumerate(section_navigation, start=1):
        clean_title = _clean_nav_title(section["title"])
        step_match = re.match(r"^步骤\s*(\d+)\s*[：:·\-—]?\s*(.*)$", clean_title)
        if step_match:
            s_num = int(step_match.group(1))
            s_rest = re.sub(r"^(?:步骤\s*\d+\s*[：:·\-—]\s*)+", "", (step_match.group(2) or clean_title).strip())
            step_sections.append((index, s_num, s_rest or clean_title, section))
        elif section.get("severity"):
            alert_sections.append((index, clean_title, section))
        else:
            appendix_sections.append((index, clean_title, section))

    severity_order = {"P0": 0, "P1": 1, "P2": 1, "P3": 2}
    alert_sections.sort(
        key=lambda item: (
            severity_order.get(str(item[2].get("severity") or "").upper(), 3),
            item[0],
        )
    )

    def _render_sec_badge(section):
        status_class = _severity_class(section.get("severity") or "")
        item_class = f"section-nav-item is-{status_class}" if status_class else "section-nav-item"
        badges = section.get("badges") or []
        badge_text = "、".join(badges[:3])
        if len(badges) > 3:
            badge_text += f" 等{len(badges)}项"
        marker = (
            f'<em class="section-nav-badge {status_class}">{html.escape(badge_text)}</em>'
            if badge_text else ""
        )
        return status_class, item_class, marker

    alert_nav_items = []
    for _, clean_title, section in alert_sections:
        status_class, item_class, marker = _render_sec_badge(section)
        pill_tag = "!" if status_class == "fail" else ("注" if status_class == "risk" else "界")
        alert_nav_items.append(
            f'<a class="{item_class}" href="#{html.escape(section["id"], quote=True)}">'
            f'<span><small>{pill_tag}</small><b class="nav-title-text">{html.escape(clean_title)}</b></span>{marker}</a>'
        )
    step_nav_items = []
    for _, s_num, s_rest, section in step_sections:
        _, item_class, marker = _render_sec_badge(section)
        step_nav_items.append(
            f'<a class="{item_class}" href="#{html.escape(section["id"], quote=True)}">'
            f'<span><small>S{s_num}</small><b class="nav-title-text">{html.escape(s_rest)}</b></span>{marker}</a>'
        )
    appendix_nav_items = []
    for app_idx, (_, clean_title, section) in enumerate(appendix_sections, start=1):
        _, item_class, marker = _render_sec_badge(section)
        appendix_nav_items.append(
            f'<a class="{item_class}" href="#{html.escape(section["id"], quote=True)}">'
            f'<span><small>{app_idx:02d}</small><b class="nav-title-text">{html.escape(clean_title)}</b></span>{marker}</a>'
        )

    nav_groups = []
    if primary_nav_items:
        nav_groups.append(
            '<div class="nav-group"><div class="nav-group-head"><span>总览</span></div>'
            + "".join(primary_nav_items) + '</div>'
        )
    if alert_nav_items:
        nav_groups.append(
            f'<div class="nav-group"><div class="nav-group-head"><span>问题与缺口</span><small>{len(alert_nav_items)}</small></div>'
            + "".join(alert_nav_items) + '</div>'
        )
    if step_nav_items:
        nav_groups.append(
            f'<div class="nav-group"><div class="nav-group-head"><span>步骤</span><small>{len(step_nav_items)}</small></div>'
            + "".join(step_nav_items) + '</div>'
        )
    if appendix_nav_items:
        if len(appendix_nav_items) > 4 and (primary_nav_items or step_nav_items):
            nav_groups.append(
                f'<details class="nav-appendix"><summary><span>原始记录</span><small>{len(appendix_nav_items)}</small></summary>'
                f'<div class="nav-appendix-body">{"".join(appendix_nav_items)}</div></details>'
            )
        else:
            nav_groups.append(
                f'<div class="nav-group"><div class="nav-group-head"><span>章节</span><small>{len(appendix_nav_items)}</small></div>'
                + "".join(appendix_nav_items) + '</div>'
            )
    directory_html = "".join(nav_groups) or '<p class="section-nav-empty">正文没有二级目录</p>'
    section_ids = {section["id"] for section in section_navigation}

    def metric_target(*candidates):
        for candidate in candidates:
            if candidate in section_ids or candidate in {"evidence-gallery", "reportBody"}:
                return f"#{candidate}"
        return "#reportBody"

    # 指标条按语义上色：0 个阻断项是好消息（绿），有阻断项必须红，缺口用墨色弱化。
    if business_summary:
        counts = business_summary["counts"]
        summary_cards = [
            ("计划测试", str(counts["计划测试"]), "本轮合同项", "accent", metric_target("逐项验收账本"), "all"),
            ("已完成", str(counts["已完成"]), "通过 + 失败", "accent", metric_target("逐项验收账本"), "completed"),
            ("通过", str(counts["通过"]), "业务断言成立", "pass", metric_target("逐项验收账本"), "pass"),
            ("失败", str(counts["失败"]), "需要处理和复测", "fail" if counts["失败"] else "pass", metric_target("逐项验收账本"), "fail"),
            ("功能未执行", str(counts["未执行"]), "不能按通过计算", "gap" if counts["未执行"] else "pass", metric_target("逐项验收账本"), "not-run"),
        ]
    elif reviewer_summary:
        counts = reviewer_summary["counts"]
        summary_cards = [
            ("全部通过", str(counts["pass"]), "模块", "pass", metric_target("模块验收总览", "主管验收总览")),
            ("部分通过", str(counts["partial"]), "模块", "risk" if counts["partial"] else "pass", metric_target("模块验收总览", "主管验收总览")),
            ("不通过", str(counts["fail"]), "模块", "fail" if counts["fail"] else "pass", metric_target("缺陷清单", "模块验收总览", "主管验收总览")),
            ("未执行", str(counts["not_run"]), "模块", "gap" if counts["not_run"] else "pass", metric_target("执行覆盖账本", "模块验收总览", "主管验收总览")),
            ("待团队处理", str(counts["intervention"]), "模块", "risk" if counts["intervention"] else "pass", metric_target("需处理事项", "模块验收总览", "主管验收总览")),
            ("已采集截图", str(len(manifest)), "可审核不等于通过", "accent" if manifest else "gap", metric_target("evidence-gallery")),
        ]
    else:
        summary_cards = []
        if report_ssot["total"] > 0:
            summary_cards.append(
                (
                    "通过",
                    f'{report_ssot["passed_cnt"]}/{report_ssot["total"]}',
                    "实走检查",
                    "fail" if report_ssot["failed_cnt"] else "pass",
                    "#design-acceptance-ledger",
                )
            )
            if report_ssot["idle_cnt"] > 0:
                summary_cards.append(
                    (
                        "待测",
                        str(report_ssot["idle_cnt"]),
                        "待执行项",
                        "risk",
                        "#design-acceptance-ledger",
                    )
                )
        summary_cards.extend([
            ("P0", str(report_ssot["p0_count"]), "阻断问题", "fail" if report_ssot["p0_count"] else "pass", metric_target(defect_section_anchor or "reportBody"), "@mode:fail"),
            ("P1-P2 风险", str(report_ssot["p1_count"] + report_ssot["p2_count"]), "风险定位", "risk" if (report_ssot["p1_count"] + report_ssot["p2_count"]) else "pass", metric_target(defect_section_anchor or "reportBody"), "@mode:risk"),
            ("缺口", str(report_ssot["gap_count"]), "未覆盖与弱相关", "gap" if report_ssot["gap_count"] else "pass", metric_target(gap_section_anchor or "reportBody"), "@mode:gap"),
        ])
    summary_fragments = []
    for card in summary_cards:
        label, value, note, tone, href, *report_filter = card
        filter_attr = ""
        if report_filter:
            rf_val = report_filter[0]
            if rf_val.startswith("@mode:"):
                filter_attr = f'data-toolbar-mode="{html.escape(rf_val.split(":", 1)[1], quote=True)}" '
            else:
                filter_attr = f'data-report-filter="{html.escape(rf_val, quote=True)}" '
        summary_fragments.append(
            f'<a class="metric{(" is-" + tone) if tone else ""}" href="{html.escape(href, quote=True)}" '
            f'{filter_attr}aria-label="查看{html.escape(label, quote=True)}明细">'
            f'<span>{html.escape(label)}</span><strong>{html.escape(value)}</strong>'
            f'<small>{html.escape(note)}</small><em>查看明细</em></a>'
        )
    summary_html = "".join(summary_fragments)
    reviewer_focus_html = ""
    if business_summary:
        counts = business_summary["counts"]
        visual = business_summary["visual"]
        environment = business_summary.get("environment") or []
        completion_rate = counts["已完成"] / counts["计划测试"] * 100 if counts["计划测试"] else 0
        executed_pass_rate = counts["通过"] / counts["已完成"] * 100 if counts["已完成"] else 0
        failure_cards = []
        for row in business_summary["failures"][:8]:
            raw_count = _plain_cell(row.get("影响项数", "")).strip()
            if re.fullmatch(r"0+(?:\.0+)?", raw_count):
                continue
            reason = html.escape(_plain_cell(row.get("根因", "")) or "未说明失败原因")
            count = html.escape(raw_count or "0")
            modules = html.escape(_plain_cell(row.get("影响模块", "")) or "未标注模块")
            case_ids = html.escape(_plain_cell(row.get("验收项编号", "")) or "未标注编号")
            actual = html.escape(_plain_cell(row.get("实际结果", "")) or "未记录实际结果")
            expected = html.escape(_plain_cell(row.get("期望结果", "")) or "未记录期望结果")
            reproduction = html.escape(_plain_cell(row.get("复现方式", "")) or "未记录复现方式")
            recovery = html.escape(_plain_cell(row.get("恢复动作", "")) or "未记录恢复动作")
            owner = html.escape(_plain_cell(row.get("当前责任角色", "")) or "待认领")
            due = html.escape(_plain_cell(row.get("完成时限", "")) or "未约定")
            evidence_link = _render_inline(row.get("本次直接证据", "")) if row.get("本次直接证据") else ""
            method_link = _render_inline(row.get("复测方法", "")) if row.get("复测方法") else ""
            failure_cards.append(
                '<article class="business-failure-card">'
                f'<header><strong>{reason}</strong><span>{count} 项失败</span></header>'
                f'<p><b>编号：</b>{case_ids}</p><p><b>影响：</b>{modules}</p>'
                f'<p><b>实际：</b>{actual}</p><p><b>期望：</b>{expected}</p>'
                f'<p><b>复现：</b>{reproduction}</p><p><b>恢复：</b>{recovery}</p>'
                f'<p><b>责任：</b>{owner}；<b>时限：</b>{due}</p>'
                f'<nav>{evidence_link}{(" · " if evidence_link and method_link else "")}{method_link}</nav>'
                '</article>'
            )
        failure_html = "".join(failure_cards) or '<p class="executive-clear">本轮没有业务失败项。</p>'
        environment_cards = []
        for row in environment:
            name = html.escape(_plain_cell(row.get("环境", "")) or "未标注环境")
            planned = html.escape(_plain_cell(row.get("计划", "")) or "0")
            completed = html.escape(_plain_cell(row.get("已完成", "")) or "0")
            passed = html.escape(_plain_cell(row.get("通过", "")) or "0")
            failed = html.escape(_plain_cell(row.get("失败", "")) or "0")
            not_run = html.escape(_plain_cell(row.get("未执行", "")) or "0")
            conclusion = html.escape(_plain_cell(row.get("业务结论", "")))
            environment_cards.append(
                '<article class="environment-coverage-card">'
                f'<strong>{name}：完成 {completed}/{planned}</strong>'
                f'<span>通过 {passed}，失败 {failed}，未执行 {not_run}</span>'
                f'<small>{conclusion}</small>'
                '</article>'
            )
        environment_html = (
            '<div class="environment-coverage">' + "".join(environment_cards) + '</div>'
            if environment_cards else ""
        )
        visual_html = ""
        if visual:
            inconclusive_visual_count = visual.get("不能证明业务结果", 0)
            equal_count_note = (
                "；数字相同纯属巧合，不能一一对应"
                if counts["未执行"] == inconclusive_visual_count
                else "；两者不能一一对应"
            )
            visual_html = (
                '<div class="evidence-meaning">'
                f'<strong>截图：采集 {visual.get("已采集且可审核", 0)} / 计划 {visual.get("计划截图槽位", 0)}</strong>'
                f'<span>直接证明通过 {visual.get("能直接证明通过", 0)}，明确不通过 {visual.get("明确不通过", 0)}，不能证明业务结果 {inconclusive_visual_count}</span>'
                '<small>“已采集”只代表图、路径、时间和方法齐全，不代表业务已经通过。</small>'
                f'<small class="coincidence-warning">功能未执行 {counts["未执行"]} 项与不能证明业务结果 {inconclusive_visual_count} 张是两个独立维度{equal_count_note}。</small>'
                '</div>'
            )
        release_failed = (
            verdict == "fail"
            or counts["失败"] > 0
            or visual.get("明确不通过", 0) > 0
        )
        release_conditional = (
            verdict == "conditional"
            or counts["未执行"] > 0
            or visual.get("不能证明业务结果", 0) > 0
        )
        release_text = (
            "当前不能放行"
            if release_failed
            else "当前只能有条件放行"
            if release_conditional
            else "当前可以放行"
        )
        decision_steps_html = (
            '<nav class="decision-steps" aria-label="报告处理步骤">'
            f'<a href="{metric_target("双环境覆盖差异", "结论与处理顺序")}"><b>1</b><span>确认结论<small>核对双环境是否允许放行</small></span></a>'
            f'<a href="{metric_target("执行覆盖账本")}"><b>2</b><span>定位缺口<small>点数字查看具体项目</small></span></a>'
            f'<a href="{metric_target("不通过问题与复现", "未通过与未执行逐项清单")}"><b>3</b><span>执行处理<small>按责任和完成标准关闭</small></span></a>'
            f'<a href="{metric_target("关联测试方法")}"><b>4</b><span>原项复测<small>沿相同路径回读结果</small></span></a>'
            '</nav>'
        )
        reviewer_focus_html = (
            '<section class="business-decision" aria-label="结论与处理顺序">'
            '<div class="focus-kicker">第一步：确认结论</div>'
            f'<h2>{release_text}</h2>'
            f'<p class="decision-lead">计划 {counts["计划测试"]} 项，完成 {counts["已完成"]} 项；'
            f'通过 {counts["通过"]} 项、失败 {counts["失败"]} 项、未执行 {counts["未执行"]} 项。'
            f'完成率 {completion_rate:.1f}%，已执行通过率 {executed_pass_rate:.1f}%。</p>'
            f'{decision_steps_html}'
            f'{environment_html}'
            f'{visual_html}'
            '<h3>第三步：按失败类型处理，再按原项复测</h3>'
            f'<div class="business-failure-grid">{failure_html}</div>'
            '<nav class="business-detail-links" aria-label="结论明细入口">'
            f'<a href="{metric_target("执行覆盖账本")}">查看执行覆盖</a>'
            f'<a href="{metric_target("不通过问题与复现", "未通过与未执行逐项清单")}">查看失败结果</a>'
            f'<a href="{metric_target("关联测试方法")}">查看复测方法</a>'
            '</nav>'
            '</section>'
        )
    elif reviewer_summary:
        attention_rows = []
        for row in reviewer_summary["rows"]:
            axes = [_plain_cell(row.get(axis, "")) for axis in ("冒烟", "功能", "视觉")]
            intervention = _plain_cell(row.get("是否需干预", ""))
            if all(status == "通过" for status in axes) and intervention == "否":
                continue
            module = html.escape(_plain_cell(row.get("模块", "")) or "未命名模块")
            breadcrumb = html.escape(_plain_cell(row.get("真实面包屑", "")))
            status_text = " / ".join(axes)
            links = " · ".join(
                _render_inline(row.get(field, ""))
                for field in ("查看步骤", "查看截图", "查看缺陷", "关联测试方法")
                if row.get(field)
            )
            attention_rows.append(
                '<div class="executive-item">'
                f'<strong>{module}</strong><span>冒烟 / 功能 / 视觉：{html.escape(status_text)}</span>'
                f'<p>{breadcrumb}</p><nav>{links}</nav></div>'
            )
        counts = reviewer_summary["counts"]
        if attention_rows:
            attention_content = "".join(attention_rows)
            attention_title = "需要先处理的模块"
        else:
            attention_content = '<p class="executive-clear">所有模块的冒烟、功能和视觉均通过，无需人工干预。</p>'
            attention_title = "处理结论"
        reviewer_focus_html = (
            '<section class="executive-focus" aria-label="处理摘要">'
            '<div class="focus-kicker">第一步：查看需处理项</div>'
            f'<h2>{attention_title}</h2>'
            f'<p class="executive-summary">共 {len(reviewer_summary["rows"])} 个模块；'
            f'全部通过 {counts["pass"]}，部分通过 {counts["partial"]}，不通过 {counts["fail"]}，'
            f'未执行 {counts["not_run"]}，需干预 {counts["intervention"]}。</p>'
            f'<div class="executive-grid">{attention_content}</div>'
            f'<a class="executive-matrix-link" href="{metric_target("模块验收总览", "主管验收总览")}">查看完整模块验收矩阵</a>'
            '</section>'
        )
    problem_html = ""
    only_pass_scope_notes = (
        verdict == "pass"
        and bool(manifest)
        and bool(problem_items)
        and all((it.get("severity") or "") == "P3" for it in problem_items)
    )
    if not business_summary and not only_pass_scope_notes and (problem_items or verdict in {"conditional", "fail"}):
        if problem_items:
            cards = []
            for item in problem_items[:8]:
                sev = html.escape(item.get("badge") or item.get("severity") or "")
                cls = _severity_class(item.get("severity") or "") or "gap"
                title_text = html.escape(item.get("title") or "未通过项")
                detail = html.escape(item.get("detail") or "明细见正文对应表格")
                if item.get("anchor"):
                    href = f' href="#{html.escape(item["anchor"], quote=True)}"'
                    link_label = "查看证据图"
                elif item.get("severity") == "P3" and gap_section_anchor:
                    href = f' href="#{html.escape(gap_section_anchor, quote=True)}"'
                    link_label = "查看完整缺口账本"
                elif defect_section_anchor:
                    href = f' href="#{html.escape(defect_section_anchor, quote=True)}"'
                    link_label = "查看正文缺陷清单"
                else:
                    href = ""
                    link_label = ""
                action = f'<a{href}>{link_label}</a>' if href else ""
                cards.append(
                    f'<div class="problem-card is-{cls}">'
                    f'<strong><span>{sev}</span>{title_text}</strong>'
                    f'<p>{detail}</p>'
                    f'{action}'
                    f'</div>'
                )
            cards_html = "".join(cards)
        else:
            fallback_class = "risk" if verdict == "conditional" else "fail"
            fallback_badge = "条件" if verdict == "conditional" else "P0/P1"
            fallback_anchor = gap_section_anchor if verdict == "conditional" else defect_section_anchor
            fallback_link = (
                f'<a href="#{html.escape(fallback_anchor, quote=True)}">查看对应清单</a>'
                if fallback_anchor else ""
            )
            cards_html = (
                f'<div class="problem-card is-{fallback_class}">'
                f'<strong><span>{fallback_badge}</span>请查看正文风险与缺口清单</strong>'
                f'<p>报告 Verdict 为{html.escape(verdict_cn)}，但未抽取到结构化重点项。</p>'
                f'{fallback_link}</div>'
            )
        if verdict == "conditional":
            focus_kicker = "原则性通过重点"
            focus_title = "先看这里：风险证据和未覆盖项"
        elif verdict == "pass" and problem_items and all((it.get("severity") or "") == "P3" for it in problem_items):
            focus_kicker = "范围说明"
            focus_title = "本轮边界与覆盖说明"
        else:
            focus_kicker = "不通过定位"
            focus_title = "先看这里：失败位置和证据"
        problem_html = (
            f'<section class="failure-focus is-{verdict_class}">'
            f'<div class="focus-kicker">{focus_kicker}</div>'
            f'<h2>{focus_title}</h2>'
            f'<div class="problem-grid">{cards_html}</div>'
            f'</section>'
        )
    evidence_count = len(manifest or [])
    gallery_html = "".join(gallery_cards) or (
        '<p class="empty-note">本报告未附截图证据。验收标准 v2 要求真人路径取证，'
        '出现这种形态说明取证环节被跳过，结论不可直接采信。</p>'
    )
    nav_html = "".join(figures) or '<p class="nav-empty">未附截图证据</p>'
    # 简版/完整版：报告写了「给你的一页结论」才有简版可给，默认就落在简版——
    # 决策读者点开链接第一眼看到的是四行大白话 + 缺陷 + 截图，其余章节收起。
    # 没有那一节的报告（单次验收/历史报告）保持完整版，行为不变。
    has_plain_summary = _has_plain_summary_section(markdown_content)
    default_view = "brief" if has_plain_summary else "full"
    view_switch_html = (
        '<div class="view-switch" data-view-switch>'
        '<button type="button" class="active" data-view-mode="brief">看结论</button>'
        '<button type="button" data-view-mode="full">完整记录</button>'
        '</div>'
        if has_plain_summary
        else ""
    )
    lead_pairs = _report_lead(markdown_content, has_ssot_metrics=(report_ssot["total"] > 0))
    if not lead_pairs and report_ssot["total"] > 0:
        lead_pairs = [("", report_ssot["plain_lead"])]
    primary_lead_pairs = lead_pairs[:1]
    extra_lead_pairs = lead_pairs[1:]
    primary_lead_html = "".join(
        f'<p class="lead" title="{html.escape((name + "：" if name else "") + text, quote=True)}">'
        f'{"<b>" + html.escape(name) + "</b>" if name else ""}{html.escape(text)}</p>'
        for name, text in primary_lead_pairs
    )
    pending_pill_html = ""
    if extra_lead_pairs:
        p_label = html.escape(extra_lead_pairs[0][0] or "待拍板")
        p_full_title = html.escape("；".join(f"{n + '：' if n else ''}{t}" for n, t in extra_lead_pairs), quote=True)
        p_lines = "".join(
            f'<p class="lead is-secondary">{"<b>" + html.escape(n) + "</b>" if n else ""}{html.escape(t)}</p>'
            for n, t in extra_lead_pairs
        )
        pending_pill_html = (
            f'<details class="hero-pending" data-hero-pending>'
            f'<summary title="{p_full_title}">{p_label}</summary>'
            f'<div class="hero-pending-pop">{p_lines}</div>'
            '</details>'
        )
    if "video_note_html" not in locals():
        video_note_html = ""
    extra_lead_pop_html = video_note_html
    has_video_stage = bool(video_src)
    default_rail_collapsed = "true" if has_video_stage else "false"
    rail_toggle_label = "展开侧栏" if has_video_stage else "收起侧栏"
    rail_toggle_html = (
        f'<button type="button" class="hero-ctrl-btn" data-rail-toggle '
        f'aria-pressed="{"false" if has_video_stage else "true"}" '
        f'title="展开或收起右侧截图与目录栏">{rail_toggle_label}</button>'
    )
    if "speed_segments_json" not in locals():
        speed_segments_json = "[]"
    brief_sections_json = json.dumps(
        [PLAIN_SUMMARY_SECTION, "操作入口", "验收地址与操作入口", "验收地址", "执行覆盖账本", "昨日工作总结", "缺陷清单"],
        ensure_ascii=False,
    ).replace("</", "<\\/")
    merged_scene_switches = _ledger_view.build_scene_switches(manifest, effective_chapters, video_scene_switches)
    scene_switches_json = json.dumps(merged_scene_switches, ensure_ascii=False).replace("</", "<\\/")
    design_ledger_html = _ledger_view.build_design_ledger_html(
        title=title,
        verdict=verdict,
        markdown_content=render_markdown,
        manifest=manifest or [],
        figure_srcs=figure_srcs,
        video_chapters=effective_chapters,
        report_time=report_time,
        problem_items=problem_items,
        figure_key_fn=_figure_key,
        figure_anchor_fn=_figure_anchor,
        evidence_caption_fn=_evidence_caption,
        ssot=report_ssot,
        row_gap_count=row_gap_count,
        generator_meta=generator_meta,
    )
    dossier_open_attr = "" if design_ledger_html else " open"
    ledger_css = _ledger_view.DESIGN_LEDGER_CSS
    ledger_js = _ledger_view.DESIGN_LEDGER_JS
    skill_ver_esc = html.escape(resolved_skill_version, quote=True)
    gate_stamp_esc = html.escape(resolved_gate_stamp, quote=True)
    result = f"""<!doctype html>
<!-- map-acceptance-template: interactive-html-v2 -->
<html lang="zh-CN" data-template="map-acceptance-interactive-html-v2" data-skin="picture-first" data-skill-version="{skill_ver_esc}" data-quality-gate="{gate_stamp_esc}">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta name="map-acceptance-template" content="interactive-html-v2"/>
<meta name="acceptance-skill-version" content="{skill_ver_esc}"/>
<meta name="acceptance-quality-gate" content="{gate_stamp_esc}"/>
<title>{html.escape(title)}</title>
<script>(function(){{var r=document.documentElement,e=false;try{{e=window.self!==window.top;}}catch(x){{e=true;}}var q=new URLSearchParams(location.search||''),f=q.get('hideTitle');var m=(f==='1'||f==='true')?true:((f==='0'||f==='false')?false:e);if(m)r.setAttribute('data-title-masked','true');if(e)r.setAttribute('data-embedded','true');if('{default_rail_collapsed}'==='true')r.setAttribute('data-rail-collapsed','true');}})();</script>
<style>{_REPORT_CSS}
{ledger_css}</style>
</head>
<body data-view="{default_view}">
<div class="layout">
<aside id="report-navigation">
  <div class="side-controls">
    <div class="side-tabs" role="tablist" aria-label="报告导航">
      <button class="side-tab active" type="button" role="tab" aria-selected="true" aria-controls="side-panel-evidence" data-side-tab="evidence">截图<small>{evidence_count}</small></button>
      <button class="side-tab" type="button" role="tab" aria-selected="false" aria-controls="side-panel-contents" data-side-tab="contents">目录</button>
    </div>
    <button class="side-drawer-toggle" type="button" aria-expanded="false" aria-controls="mobile-nav-drawer" data-mobile-nav-toggle>展开导航</button>
  </div>
  <div id="mobile-nav-drawer" class="side-drawer" aria-hidden="false">
    <div id="side-panel-evidence" class="side-panel active" role="tabpanel">
      <div class="evidence-nav">{nav_html}</div>
    </div>
    <div id="side-panel-contents" class="side-panel" role="tabpanel"><nav class="section-nav" aria-label="报告目录">{directory_html}</nav></div>
  </div>
</aside>
<main>
  <header class="hero">
    <div class="hero-top">
      <span class="badge {verdict_class}">{html.escape(verdict_cn)}</span>
      <div class="metric-grid">{summary_html}</div>
      {primary_lead_html}
      {pending_pill_html}
      <div class="hero-controls">
        {view_switch_html}
        {rail_toggle_html}
        <details class="hero-more" data-hero-more>
          <summary class="hero-ctrl-btn">详情</summary>
          <div class="hero-more-pop">
            <div class="hero-more-meta"><span class="hero-kind">{report_kind_name}<small class="edition-version">{html.escape(report_version)}</small><small class="skill-version" data-skill-version="{skill_ver_esc}">模板 v{skill_ver_esc}</small></span>{report_time_html}</div>
            {extra_lead_pop_html}
            <div class="hero-more-actions">
              <button type="button" class="hero-ctrl-btn" data-title-toggle aria-pressed="false" title="遮掩或展开报告主标题（在宿主已有标题栏时避免重复，仍保留完整文档标题）">遮掩标题</button>
              <button class="theme-toggle hero-ctrl-btn" type="button" data-theme-toggle>切换深浅色</button>
            </div>
          </div>
        </details>
      </div>
    </div>
    <div class="hero-title-wrap"><h1 class="title">{html.escape(title)}</h1></div>
  </header>
  {viewer_html}
  {video_html}
  {design_ledger_html}
  {reviewer_focus_html}
  <details class="dc-rest" data-raw-dossier{dossier_open_attr}>
    <summary>书面台账、筛选器与全部截图墙（含缺陷明细表、覆盖矩阵与全文检索）</summary>
    <div class="dc-rest-body">
      {problem_html}
      <div class="toolbar">
        <input id="reportFilter" placeholder="筛选表格、缺陷、模块或图号"/>
        <button data-filter="all" class="active">全部</button>
        <button data-filter="fail">未通过/P0</button>
        <button data-filter="risk">风险/P1-P2</button>
        <button data-filter="gap">未覆盖</button>
        <span class="filter-count" id="filterCount"></span>
      </div>
      <article id="reportBody">{body_html}</article>
      <section id="evidence-gallery" class="evidence-gallery-wrap"><h2>全部截图</h2><div class="evidence-gallery">{gallery_html}</div></section>
    </div>
  </details>
  <footer class="colophon">{report_kind_name}<small class="edition-version">{html.escape(report_version)}</small> · <small class="skill-version" data-skill-version="{skill_ver_esc}">技能模板 v{skill_ver_esc}</small> · 截图 {evidence_count} 张 · 归档于 CDS 验收中心</footer>
</main>
</div>
<button class="to-top" type="button" data-to-top>回到顶部</button>
<div class="lightbox" id="evidence-lightbox" hidden aria-hidden="true" role="dialog" aria-modal="true" aria-label="证据大图">
  <button class="lb-backdrop" type="button" data-lb-close aria-label="关闭大图"></button>
  <figure class="lb-frame" style="max-height:94vh">
    <figcaption class="lb-bar">
      <span class="lb-no" data-lb-no></span>
      <b class="lb-cap" data-lb-cap></b>
      <span class="lb-count" data-lb-count></span>
      <button type="button" data-lb-prev>上一张</button>
      <button type="button" data-lb-next>下一张</button>
      <button type="button" data-lb-close>关闭</button>
    </figcaption>
    <div class="lb-stage"><img data-lb-image alt=""/></div>
  </figure>
</div>
<script>
(function(){{
  // 简版/完整版：把正文按 H2 分段，简版只留决策读者需要的几段。
  // 不改 DOM 结构，只加 class —— 模板契约（layout/hero/evidence-nav/reportBody）逐字节不变。
  var viewSwitch=document.querySelector('[data-view-switch]');
  var briefSections={brief_sections_json};
  var squeeze=function(text){{return (text||'').replace(/\\s+/g,'');}};
  var briefKeys=briefSections.map(squeeze);
  var isBriefHeading=function(heading){{
    var title=squeeze(heading.textContent);
    return briefKeys.some(function(name){{return title.indexOf(name)>=0;}});
  }};
  if(viewSwitch){{
    var keep=false;
    var kept=0;
    var hidden=[];
    Array.prototype.slice.call(document.querySelectorAll('#reportBody>*')).forEach(function(node){{
      if(node.tagName==='H1'){{return;}}
      if(node.tagName==='H2'){{
        keep=isBriefHeading(node);
      }}
      if(keep){{kept++;}}else{{hidden.push(node);}}
    }});
    // 一段都没留住说明这份报告的章节名不在简版清单里，
    // 此时收起全部正文会给出一页空白；宁可退回完整版，也不给空页面。
    if(kept){{hidden.forEach(function(node){{node.classList.add('rb-hidden');}});}}
    else{{document.body.setAttribute('data-view','full');viewSwitch.style.display='none';}}
    var syncingView=false;
    var rawDossierEl=document.querySelector('details[data-raw-dossier]');
    var setView=function(mode){{
      var nextMode=mode==='full'?'full':'brief';
      document.body.setAttribute('data-view',nextMode);
      if(rawDossierEl){{
        syncingView=true;
        rawDossierEl.open=(nextMode==='full');
        syncingView=false;
      }}
      Array.prototype.slice.call(viewSwitch.querySelectorAll('[data-view-mode]')).forEach(function(btn){{
        btn.classList.toggle('active',btn.getAttribute('data-view-mode')===nextMode);
      }});
    }};
    if(rawDossierEl){{
      rawDossierEl.addEventListener('toggle',function(){{
        if(syncingView) return;
        setView(rawDossierEl.open?'full':'brief');
      }});
    }}
    viewSwitch.addEventListener('click',function(event){{
      var btn=event.target.closest?event.target.closest('[data-view-mode]'):null;
      if(btn){{setView(btn.getAttribute('data-view-mode'));}}
    }});
    // 简版下点证据缩略图/目录跳到被收起的章节会「跳了没反应」，
    // 所以目标不可见时先自动展开完整版，再让浏览器滚过去。
    document.addEventListener('click',function(event){{
      if(document.body.getAttribute('data-view')!=='brief'){{return;}}
      var link=event.target.closest?event.target.closest('a[href^="#"]'):null;
      // 换大图和点图号都留在当前位置，不切到完整记录
      if(!link||link.hasAttribute('data-stage-link')||link.getAttribute('href').indexOf('#fig-')===0){{return;}}
      var target=document.getElementById(decodeURIComponent(link.getAttribute('href').slice(1)));
      if(target&&target.offsetParent===null){{setView('full');}}
    }},true);
  }}
  // 标题遮掩切换（宿主 iframe 默认自动遮掩避免重复标题，仍保留完整 DOM 标题并支持一键切换）
  var titleToggleBtn=document.querySelector('[data-title-toggle]');
  var syncTitleToggle=function(){{
    if(!titleToggleBtn) return;
    var masked=document.documentElement.getAttribute('data-title-masked')==='true';
    titleToggleBtn.textContent=masked?'显示标题':'遮掩标题';
    titleToggleBtn.setAttribute('aria-pressed',masked?'true':'false');
  }};
  if(titleToggleBtn){{
    syncTitleToggle();
    titleToggleBtn.addEventListener('click',function(){{
      var next=document.documentElement.getAttribute('data-title-masked')!=='true';
      if(next) document.documentElement.setAttribute('data-title-masked','true');
      else document.documentElement.removeAttribute('data-title-masked');
      syncTitleToggle();
    }});
  }}
  var heroMoreEl=document.querySelector('[data-hero-more]');
  var heroPendingEl=document.querySelector('[data-hero-pending]');
  document.addEventListener('click',function(ev){{
    if(heroMoreEl&&heroMoreEl.open&&!heroMoreEl.contains(ev.target)) heroMoreEl.open=false;
    if(heroPendingEl&&heroPendingEl.open&&!heroPendingEl.contains(ev.target)) heroPendingEl.open=false;
  }});
  var railToggleBtn=document.querySelector('[data-rail-toggle]');
  var syncRailToggle=function(){{
    if(!railToggleBtn) return;
    var collapsed=document.documentElement.getAttribute('data-rail-collapsed')==='true';
    railToggleBtn.textContent=collapsed?'展开侧栏':'收起侧栏';
    railToggleBtn.setAttribute('aria-pressed',collapsed?'false':'true');
  }};
  if(railToggleBtn){{
    syncRailToggle();
    railToggleBtn.addEventListener('click',function(){{
      var next=document.documentElement.getAttribute('data-rail-collapsed')!=='true';
      if(next) document.documentElement.setAttribute('data-rail-collapsed','true');
      else document.documentElement.removeAttribute('data-rail-collapsed');
      syncRailToggle();
      if(typeof syncVideoPinFn==='function') syncVideoPinFn();
    }});
  }}
  var reportNavigation=document.getElementById('report-navigation');
  var mobileNavDrawer=document.getElementById('mobile-nav-drawer');
  var mobileNavToggle=document.querySelector('[data-mobile-nav-toggle]');
  var mobileNavQuery=window.matchMedia('(max-width:780px)');
  function isMobileNavigation(){{return mobileNavQuery.matches;}}
  function setMobileNavOpen(open){{
    var expanded=isMobileNavigation()&&Boolean(open);
    reportNavigation.classList.toggle('mobile-nav-open',expanded);
    mobileNavToggle.setAttribute('aria-expanded',expanded?'true':'false');
    mobileNavToggle.textContent=expanded?'收起导航':'展开导航';
    mobileNavDrawer.setAttribute('aria-hidden',isMobileNavigation()&&!expanded?'true':'false');
  }}
  function setSideTab(name){{
    document.querySelectorAll('[data-side-tab]').forEach(function(tab){{
      var active=tab.getAttribute('data-side-tab')===name;
      tab.classList.toggle('active',active);
      tab.setAttribute('aria-selected',active?'true':'false');
    }});
    document.querySelectorAll('.side-panel').forEach(function(panel){{
      panel.classList.toggle('active',panel.id==='side-panel-'+name);
    }});
  }}
  document.querySelectorAll('[data-side-tab]').forEach(function(tab){{
    tab.addEventListener('click',function(){{
      setSideTab(tab.getAttribute('data-side-tab'));
      if(isMobileNavigation()) setMobileNavOpen(true);
    }});
  }});
  mobileNavToggle.addEventListener('click',function(){{
    setMobileNavOpen(mobileNavToggle.getAttribute('aria-expanded')!=='true');
  }});
  function syncMobileNavigation(){{
    if(isMobileNavigation()) setMobileNavOpen(false);
    else{{
      reportNavigation.classList.remove('mobile-nav-open');
      mobileNavToggle.setAttribute('aria-expanded','false');
      mobileNavToggle.textContent='展开导航';
      mobileNavDrawer.setAttribute('aria-hidden','false');
    }}
  }}
  if(mobileNavQuery.addEventListener) mobileNavQuery.addEventListener('change',syncMobileNavigation);
  else if(mobileNavQuery.addListener) mobileNavQuery.addListener(syncMobileNavigation);
  syncMobileNavigation();
  var filterInput=document.getElementById('reportFilter');
  var filterCount=document.getElementById('filterCount');
  var mode='all';
  var metricFilter='';
  function matchesMetricFilter(row){{
    if(!metricFilter||metricFilter==='all') return true;
    var cells=Array.prototype.map.call(row.querySelectorAll('td'),function(cell){{return (cell.textContent||'').trim();}});
    var isPass=cells.some(function(value){{return value==='通过'||value.indexOf('通过（')===0;}});
    var isFail=cells.some(function(value){{return value==='不通过'||value.indexOf('不通过（')===0;}});
    var isNotRun=cells.some(function(value){{return value==='未执行'||value.indexOf('未执行（')===0;}});
    if(metricFilter==='pass') return isPass&&!isFail;
    if(metricFilter==='fail') return isFail;
    if(metricFilter==='not-run') return isNotRun;
    if(metricFilter==='completed') return isPass||isFail;
    return true;
  }}
  function applyFilter(){{
    var q=(filterInput.value||'').toLowerCase();
    var totalRows=0,visibleRows=0;
    document.querySelectorAll('#reportBody tbody tr').forEach(function(row){{
      if(row.classList.contains('filter-empty-row')) return;
      totalRows+=1;
      var text=row.textContent.toLowerCase();
      var modeOk=mode==='all'
        ||(mode==='fail'&&(row.classList.contains('row-fail')||/\\bp0\\b|未通过|\\bfail\\b|阻断/i.test(text)))
        ||(mode==='risk'&&(row.classList.contains('row-risk')||/\\bp[12]\\b|有缺陷|conditional|风险/i.test(text)))
        ||(mode==='gap'&&(row.classList.contains('row-gap')||/\\b(?:gap[-_ ]?\\d+|g\\d+)\\b|未覆盖|缺口|not-run|未深测|弱相关|无关/i.test(text)));
      var queryOk=!q||text.indexOf(q)>=0;
      var show=modeOk&&queryOk&&matchesMetricFilter(row);
      if(show) visibleRows+=1;
      row.classList.toggle('is-hidden', !show);
    }});
    document.querySelectorAll('.table-wrap table').forEach(function(table){{
      var tbody=table.querySelector('tbody');
      if(!tbody) return;
      var empty=tbody.querySelector('.filter-empty-row');
      if(!empty){{
        empty=document.createElement('tr');
        empty.className='filter-empty-row';
        var td=document.createElement('td');
        td.colSpan=Math.max(1, table.querySelectorAll('thead th').length);
        td.textContent='当前筛选条件下无匹配行；请清空筛选或切回“全部”。';
        empty.appendChild(td);
        tbody.appendChild(empty);
      }}
      var visible=Array.prototype.some.call(tbody.querySelectorAll('tr:not(.filter-empty-row)'), function(row){{
        return !row.classList.contains('is-hidden');
      }});
      table.closest('.table-wrap').classList.toggle('has-filter-empty', !visible);
    }});
    var totalCards=0,visibleCards=0;
    document.querySelectorAll('.evidence-card').forEach(function(card){{
      totalCards+=1;
      var text=card.textContent.toLowerCase();
      var severityOk=mode==='fail'?card.classList.contains('is-fail')
        :mode==='risk'?card.classList.contains('is-risk')
        :mode==='gap'?card.classList.contains('is-gap'):true;
      var show=severityOk&&(!q||text.indexOf(q)>=0);
      if(show) visibleCards+=1;
      card.classList.toggle('is-hidden', !show);
    }});
    document.querySelectorAll('.problem-card').forEach(function(card){{
      var text=card.textContent.toLowerCase();
      var severityOk=mode==='fail'?card.classList.contains('is-fail')
        :mode==='risk'?card.classList.contains('is-risk')
        :mode==='gap'?card.classList.contains('is-gap'):true;
      card.classList.toggle('is-hidden', !(severityOk&&(!q||text.indexOf(q)>=0)));
    }});
    if(filterCount){{
      filterCount.textContent=(mode==='all'&&!q&&!metricFilter)
        ?('共 '+totalRows+' 行 · 证据 '+totalCards+' 张')
        :('命中 '+visibleRows+'/'+totalRows+' 行 · 证据 '+visibleCards+'/'+totalCards+' 张'+(metricFilter?' · 数字卡片筛选已生效':''));
    }}
  }}
  // 筛选命中的行可能在收起的章节里：有命中就摊开那一节
  function revealMatches(){{
    if(!filterInput.value&&mode==='all') return;
    document.querySelectorAll('#reportBody h2.collapsed').forEach(function(h){{
      var n=h.nextElementSibling;
      while(n&&n.tagName!=='H2'){{
        if(n.querySelector&&n.querySelector('tbody tr:not(.is-hidden):not(.filter-empty-row)')){{setSectionCollapsed(h,false);return;}}
        n=n.nextElementSibling;
      }}
    }});
  }}
  filterInput.addEventListener('input', function(){{metricFilter='';applyFilter();revealMatches();}});
  document.querySelectorAll('button[data-filter]').forEach(function(btn){{
    btn.addEventListener('click', function(){{
      mode=btn.getAttribute('data-filter');
      metricFilter='';
      document.querySelectorAll('button[data-filter]').forEach(function(b){{b.classList.remove('active')}});
      btn.classList.add('active');
      applyFilter();
      revealMatches();
    }});
  }});
  applyFilter();
  function setSectionCollapsed(h,collapsed){{
    h.classList.toggle('collapsed',collapsed);
    var toggle=h.querySelector('.section-toggle');
    if(toggle){{toggle.textContent=collapsed?'展开':'收起';toggle.setAttribute('aria-expanded',collapsed?'false':'true');}}
    var n=h.nextElementSibling;
    while(n&&n.tagName!=='H2'){{
      n.style.display=collapsed?'none':'';
      n=n.nextElementSibling;
    }}
  }}
  function expandSectionForTarget(target){{
    if(!target||!target.closest('#reportBody')) return;
    var h=target;
    while(h.parentElement&&h.parentElement.id!=='reportBody') h=h.parentElement;
    while(h&&h.tagName!=='H2') h=h.previousElementSibling;
    if(h&&h.classList.contains('collapsed')) setSectionCollapsed(h,false);
  }}
  function targetForHash(hash){{
    if(!hash||hash.charAt(0)!=='#') return null;
    var id=hash.slice(1);
    try{{id=decodeURIComponent(id);}}catch(error){{return null;}}
    return document.getElementById(id);
  }}
  document.querySelectorAll('#reportBody h2').forEach(function(h){{
    var b=document.createElement('button');
    b.className='section-toggle';
    b.type='button';
    b.textContent='收起';
    b.setAttribute('aria-expanded','true');
    h.appendChild(b);
    h.addEventListener('click', function(){{
      if(document.body.getAttribute('data-view')==='brief') return;
      setSectionCollapsed(h,!h.classList.contains('collapsed'));
    }});
  }});
  // 完整记录默认只摊开结论和问题这几节，其余收成一行标题，点一下再看。
  var bodyHeadings=Array.prototype.slice.call(document.querySelectorAll('#reportBody h2'));
  if(bodyHeadings.length>3) bodyHeadings.forEach(function(h){{if(!isBriefHeading(h)) setSectionCollapsed(h,true);}});
  function jumpToTarget(hash){{
    if(hash&&hash.indexOf('#dc-way-card-')===0&&window.__ensureLedgerWayCardsVisible){{
      window.__ensureLedgerWayCardsVisible();
    }}
    var t=targetForHash(hash);
    if(!t) return;
    var pd=t.closest&&t.closest('details');
    while(pd){{pd.open=true;pd=pd.parentElement&&pd.parentElement.closest&&pd.parentElement.closest('details');}}
    expandSectionForTarget(t);
    var scroll=function(){{
      t.scrollIntoView({{block:'start'}});
      if(viewer&&viewer.classList.contains('has-video')&&window.innerWidth>980&&stageMode==='video'){{
        var vRect=viewer.getBoundingClientRect();
        var tRect=t.getBoundingClientRect();
        if(vRect.bottom<=0&&tRect.top>=0&&tRect.top<144){{
          window.scrollBy(0,tRect.top-148);
        }}
      }}
      try{{history.replaceState(null,'',hash);}}catch(error){{
        // 沙箱内的 srcdoc 拒绝 History API 改写地址，原生片段替换仍限于报告自身。
        var url=new URL(location.href);
        url.hash=hash;
        location.replace(url.href);
      }}
    }};
    if(isMobileNavigation()){{
      setMobileNavOpen(false);
      requestAnimationFrame(function(){{requestAnimationFrame(scroll);}});
    }}else scroll();
  }}
  document.addEventListener('click', function(ev){{
    var a=ev.target.closest&&ev.target.closest('a[href^="#"]');
    if(!a) return;
    var hash=a.getAttribute('href');
    var t=targetForHash(hash);
    if(!t) return;
    ev.preventDefault();
    if(a.hasAttribute('data-stage-link')){{
      setStageMode('image');
      showStage(stageLinks.indexOf(a),true);
      if(viewer){{
        var vr=viewer.getBoundingClientRect();
        if(vr.bottom<=80||vr.top>=window.innerHeight-80) viewer.scrollIntoView({{block:'nearest'}});
      }}
      if(isMobileNavigation()) setMobileNavOpen(false);
      return;
    }}
    if(hash.indexOf('#fig-')===0&&!a.classList.contains('evidence-card')){{
      var plateIndex=plates.indexOf(t.nextElementSibling);
      if(plateIndex>=0){{openLightbox(plateIndex);return;}}
    }}
    if(a.hasAttribute('data-toolbar-mode')){{
      mode=a.getAttribute('data-toolbar-mode')||'all';
      metricFilter='';
      filterInput.value='';
      document.querySelectorAll('button[data-filter]').forEach(function(btn){{
        btn.classList.toggle('active',btn.getAttribute('data-filter')===mode);
      }});
      applyFilter();
      revealMatches();
    }}else if(a.hasAttribute('data-report-filter')){{
      metricFilter=a.getAttribute('data-report-filter')||'';
      filterInput.value='';
      mode='all';
      document.querySelectorAll('button[data-filter]').forEach(function(btn){{
        btn.classList.toggle('active',btn.getAttribute('data-filter')==='all');
      }});
      applyFilter();
    }}else if(metricFilter){{
      metricFilter='';
      document.querySelectorAll('button[data-filter]').forEach(function(btn){{
        btn.classList.toggle('active',btn.getAttribute('data-filter')==='all');
      }});
      applyFilter();
    }}
    if(a.hasAttribute('data-return-evidence')) setSideTab('evidence');
    jumpToTarget(hash);
  }});
  window.addEventListener('hashchange', function(){{
    var t=targetForHash(location.hash);
    expandSectionForTarget(t);
  }});
  // 首屏双模主舞台：默认播放带双态讲解字幕的实走视频，右侧点选任意图片即在同舞台切高清大图。
  var viewer=document.querySelector('[data-viewer]');
  var stageLinks=Array.prototype.slice.call(document.querySelectorAll('.evidence-nav a[data-stage-link]'));
  var stageIndex=-1;
  var stageMode=(viewer&&viewer.getAttribute('data-stage-mode'))||'image';
  var syncVideoPinFn=null;
  function setStageMode(nextMode){{
    if(!viewer||!viewer.classList.contains('has-video')) return;
    stageMode=(nextMode==='image')?'image':'video';
    viewer.setAttribute('data-stage-mode',stageMode);
    document.body.setAttribute('data-stage-view',stageMode);
    Array.prototype.slice.call(viewer.querySelectorAll('[data-vw-mode]')).forEach(function(btn){{
      var active=btn.getAttribute('data-vw-mode')===stageMode;
      btn.classList.toggle('active',active);
      btn.setAttribute('aria-selected',active?'true':'false');
    }});
    var vEl=viewer.querySelector('video');
    if(stageMode==='image'){{
      if(vEl&&!vEl.paused) try{{vEl.pause();}}catch(err){{}}
    }}else{{
      stageLinks.forEach(function(item){{item.classList.remove('is-current');}});
    }}
    if(syncVideoPinFn) syncVideoPinFn();
  }}
  function showStage(index,reveal){{
    if(!viewer||!stageLinks.length) return;
    stageIndex=(index+stageLinks.length)%stageLinks.length;
    var link=stageLinks[stageIndex];
    var part=function(name){{return viewer.querySelector('[data-vw-'+name+']');}};
    var caption=link.querySelector('small').textContent;
    var failed=link.classList.contains('is-fail');
    var labelNode=link.querySelector('.nav-copy span');
    var labelText=labelNode&&labelNode.childNodes.length?labelNode.childNodes[0].textContent:labelNode.textContent;
    part('image').src=link.querySelector('img').src;
    part('image').alt=caption;
    part('no').textContent=(labelText||'').trim();
    part('cap').textContent=caption;
    part('flag').textContent=failed?'不通过':link.classList.contains('is-risk')?'有问题':'';
    part('flag').className='vw-flag'+(failed?' fail':'');
    part('count').textContent=(stageIndex+1)+' / '+stageLinks.length;
    var jvBtn=part('jump-video');
    if(jvBtn){{
      jvBtn.textContent=link.hasAttribute('data-shot-seek')?'切回此步视频':'返回实走视频';
    }}
    if(!viewer.classList.contains('has-video')||stageMode==='image'){{
      stageLinks.forEach(function(item){{item.classList.toggle('is-current',item===link);}});
      var shotNameAttr=link.getAttribute('data-shot-name')||'';
      if(shotNameAttr){{
        Array.prototype.slice.call(viewer.querySelectorAll('.vw-chapter[data-vw-shot]')).forEach(function(chBtn){{
          chBtn.classList.toggle('is-active',chBtn.getAttribute('data-vw-shot')===shotNameAttr);
        }});
      }}
    }}
    if(!reveal) return;
    // 换图严格留在原位：只滚右侧缩略图列表自身滚动条，绝不调用整页 scrollIntoView 跳回顶部
    var panel=document.getElementById('report-navigation');
    if(panel){{
      var box=link.getBoundingClientRect(),frame=panel.getBoundingClientRect();
      if(box.top<frame.top+60) panel.scrollTop-=frame.top+60-box.top;
      else if(box.bottom>frame.bottom-12) panel.scrollTop+=box.bottom-frame.bottom+12;
    }}
  }}
  if(viewer){{
    var prevStageBtn=viewer.querySelector('[data-vw-prev]');
    var nextStageBtn=viewer.querySelector('[data-vw-next]');
    var zoomStageBtn=viewer.querySelector('[data-vw-zoom]');
    var prevTopBtn=viewer.querySelector('[data-vw-prev-top]');
    var nextTopBtn=viewer.querySelector('[data-vw-next-top]');
    var zoomTopBtn=viewer.querySelector('[data-vw-zoom-top]');
    var jumpVideoBtn=viewer.querySelector('[data-vw-jump-video]');
    var stageImageEl=viewer.querySelector('[data-vw-image]');
    if(prevStageBtn) prevStageBtn.addEventListener('click',function(ev){{ev.preventDefault();setStageMode('image');showStage(stageIndex-1,true);}});
    if(nextStageBtn) nextStageBtn.addEventListener('click',function(ev){{ev.preventDefault();setStageMode('image');showStage(stageIndex+1,true);}});
    if(prevTopBtn) prevTopBtn.addEventListener('click',function(ev){{ev.preventDefault();setStageMode('image');showStage(stageIndex-1,true);}});
    if(nextTopBtn) nextTopBtn.addEventListener('click',function(ev){{ev.preventDefault();setStageMode('image');showStage(stageIndex+1,true);}});
    if(zoomStageBtn) zoomStageBtn.addEventListener('click',function(){{openLightbox(stageIndex);}});
    if(zoomTopBtn) zoomTopBtn.addEventListener('click',function(){{openLightbox(stageIndex);}});
    if(stageImageEl) stageImageEl.addEventListener('click',function(){{openLightbox(stageIndex);}});
    Array.prototype.slice.call(viewer.querySelectorAll('[data-vw-mode]')).forEach(function(btn){{
      btn.addEventListener('click',function(){{
        var m=btn.getAttribute('data-vw-mode')||'video';
        setStageMode(m);
        if(m==='image') showStage(stageIndex>=0?stageIndex:0,false);
      }});
    }});
    // 手机上左右滑动换图
    var stage=viewer.querySelector('.vw-stage'),touchX=null;
    if(stage){{
      stage.addEventListener('touchstart',function(ev){{touchX=ev.touches.length===1?ev.touches[0].clientX:null;}},{{passive:true}});
      stage.addEventListener('touchend',function(ev){{
        var moved=touchX===null?0:ev.changedTouches[0].clientX-touchX;
        if(Math.abs(moved)>48){{setStageMode('image');showStage(stageIndex+(moved<0?1:-1),true);}}
      }},{{passive:true}});
      showStage(Number(viewer.getAttribute('data-vw-start'))||0,false);
    }}
    // 第一屏视频 + 双态讲解字幕 + 右侧图片列表联动 + 向下滚动无抖动顶部常驻
    var videoSlot=viewer.querySelector('[data-vw-video-slot]');
    var videoShell=viewer.querySelector('[data-vw-video-shell]');
    var accVideo=videoShell&&videoShell.querySelector('video');
    if(videoSlot&&videoShell&&accVideo){{
      var pinEnabled=true;
      var pinCollapsed=false;
      var ccEnabled=true;
      var mainEl=document.querySelector('main');
      var chapterBtns=Array.prototype.slice.call(videoShell.querySelectorAll('[data-vw-seek]'));
      var rateBtns=Array.prototype.slice.call(videoShell.querySelectorAll('[data-vw-rate]'));
      var ccBtn=videoShell.querySelector('[data-vw-cc]');
      var pinBtn=videoShell.querySelector('[data-vw-pin]');
      var topBtn=videoShell.querySelector('[data-vw-top]');
      var collapseBtn=videoShell.querySelector('[data-vw-collapse]');
      var sceneToast=videoShell.querySelector('[data-vw-scene-toast]');
      var sceneKind=videoShell.querySelector('[data-vw-scene-kind]');
      var sceneText=videoShell.querySelector('[data-vw-scene-text]');
      var subDock=videoShell.querySelector('[data-vw-subtitle-dock]');
      var subBadge=videoShell.querySelector('[data-vw-sub-badge]');
      var subText=videoShell.querySelector('[data-vw-sub-text]');
      var pinSub=videoShell.querySelector('[data-vw-pinned-sub]');
      var pinBadge=videoShell.querySelector('[data-vw-pin-badge]');
      var pinText=videoShell.querySelector('[data-vw-pin-text]');
      var markerLayer=videoShell.querySelector('[data-vw-marker-layer]');
      var sceneSwitches={scene_switches_json};
      var subtitleCues={subtitles_json};
      var speedSegments={speed_segments_json};
      var accelBadge=videoShell.querySelector('[data-vw-accel-badge]');
      var accelRateEl=videoShell.querySelector('[data-vw-accel-rate]');
      var accelLabelEl=videoShell.querySelector('[data-vw-accel-label]');
      var scrubberEl=videoShell.querySelector('[data-vw-scrubber]');
      var scrubberNowEl=videoShell.querySelector('[data-vw-scrubber-now]');
      var scrubberTimeEl=videoShell.querySelector('[data-vw-scrubber-time]');
      var segTooltip=videoShell.querySelector('[data-vw-seg-tooltip]');
      var tipImg=segTooltip&&segTooltip.querySelector('[data-vw-tip-img]');
      var tipMeta=segTooltip&&segTooltip.querySelector('[data-vw-tip-meta]');
      var tipTitle=segTooltip&&segTooltip.querySelector('[data-vw-tip-title]');
      var sceneToastTimer=0;
      var lastVideoTime=0;
      var lastSyncedShot='';
      function fmtMmSs(sec){{
        var s=Math.max(0,Math.floor(Number(sec)||0));
        return Math.floor(s/60)+':'+String(s%60).padStart(2,'0');
      }}
      var segPrevBtn=scrubberEl?scrubberEl.querySelector('[data-vw-seg-prev]'):null;
      var segNextBtn=scrubberEl?scrubberEl.querySelector('[data-vw-seg-next]'):null;
      var stepsMenuEl=scrubberEl?scrubberEl.querySelector('[data-vw-steps-menu]'):null;
      var stepPickBtns=scrubberEl?Array.prototype.slice.call(scrubberEl.querySelectorAll('[data-vw-step-pick]')):[];
      var fallbackProgBtn=scrubberEl?scrubberEl.querySelector('[data-vw-progress-fallback]'):null;
      var fallbackFillEl=scrubberEl?scrubberEl.querySelector('[data-vw-fallback-fill]'):null;
      if(fallbackProgBtn){{
        fallbackProgBtn.addEventListener('click',function(ev){{
          var dur=(accVideo.duration&&isFinite(accVideo.duration)&&accVideo.duration>0)?accVideo.duration:0;
          if(!dur) return;
          var tr=fallbackProgBtn.getBoundingClientRect();
          if(tr.width>0){{
            var ratio=Math.max(0,Math.min(1,(ev.clientX-tr.left)/tr.width));
            var targetSec=ratio*dur;
            lastVideoTime=targetSec;
            try{{accVideo.currentTime=targetSec;}}catch(err){{}}
            syncScrubberAt(targetSec);
          }}
        }});
      }}
      var playHitBtn=videoShell.querySelector('[data-vw-play-toggle]');
      var playCtrlBtn=videoShell.querySelector('[data-vw-play-btn]');
      var playSvgEl=playCtrlBtn?playCtrlBtn.querySelector('[data-vw-play-svg]'):null;
      var pauseSvgEl=playCtrlBtn?playCtrlBtn.querySelector('[data-vw-pause-svg]'):null;
      function syncPlayHitState(){{
        var paused=!!(accVideo.paused||accVideo.ended);
        if(playHitBtn){{
          playHitBtn.classList.toggle('is-paused',paused);
          playHitBtn.setAttribute('aria-label',paused?'点击画面播放视频':'点击画面暂停视频');
        }}
        if(playCtrlBtn){{
          playCtrlBtn.setAttribute('aria-label',paused?'播放视频':'暂停视频');
          if(playSvgEl) playSvgEl.hidden=!paused;
          if(pauseSvgEl) pauseSvgEl.hidden=paused;
        }}
      }}
      function toggleVideoPlay(){{
        if(accVideo.ended){{
          try{{accVideo.currentTime=0;}}catch(err){{}}
        }}
        if(accVideo.paused||accVideo.ended){{
          var pr=accVideo.play();
          if(pr&&pr.catch) pr.catch(function(){{}});
        }}else{{
          accVideo.pause();
        }}
      }}
      if(playHitBtn) playHitBtn.addEventListener('click',function(){{toggleVideoPlay();}});
      if(playCtrlBtn) playCtrlBtn.addEventListener('click',function(){{toggleVideoPlay();}});
      if(playHitBtn||playCtrlBtn){{
        accVideo.addEventListener('play',syncPlayHitState);
        accVideo.addEventListener('playing',syncPlayHitState);
        accVideo.addEventListener('pause',syncPlayHitState);
        accVideo.addEventListener('ended',syncPlayHitState);
        syncPlayHitState();
      }}
      document.addEventListener('keydown',function(ev){{
        if(ev.key!==' '||ev.altKey||ev.ctrlKey||ev.metaKey) return;
        if(/^(INPUT|TEXTAREA|SELECT|BUTTON|A|SUMMARY)$/.test(ev.target.tagName||'')) return;
        if(stageMode!=='video'&&!videoShell.classList.contains('is-expanded')) return;
        ev.preventDefault();
        toggleVideoPlay();
      }});
      var currentSegIdx=0;
      var overlaySpeedWindows=[];
      (function buildOverlaySpeedWindows(){{
        var raw=speedSegments.filter(function(s){{return !s.burnedIn&&s.endSec>s.startSec&&s.rate>1.05;}});
        raw.sort(function(a,b){{return a.startSec-b.startSec;}});
        raw.forEach(function(seg){{
          var prev=overlaySpeedWindows[overlaySpeedWindows.length-1];
          if(prev&&seg.startSec-prev.endSec<=1.25){{
            prev.endSec=Math.max(prev.endSec,seg.endSec);
            prev.rate=Math.max(prev.rate,seg.rate);
          }}else{{
            overlaySpeedWindows.push({{startSec:seg.startSec,endSec:Math.max(seg.endSec,seg.startSec+0.65),rate:seg.rate,label:seg.label||'跳过闲置'}});
          }}
        }});
      }})();
      function syncAccelBadgeAt(t){{
        if(!accelBadge) return;
        var hit=null;
        for(var k=0;k<overlaySpeedWindows.length;k+=1){{
          var win=overlaySpeedWindows[k];
          if(t>=win.startSec&&t<win.endSec){{hit=win;break;}}
        }}
        if(hit){{
          accelBadge.classList.add('is-visible');
          if(accelRateEl) accelRateEl.textContent='快进 '+hit.rate+'x';
          if(accelLabelEl) accelLabelEl.textContent=hit.label||'跳过闲置';
        }}else{{
          accelBadge.classList.remove('is-visible');
        }}
      }}
      function jumpToSegmentIndex(idx){{
        if(!chapterBtns.length) return;
        var safeIdx=Math.max(0,Math.min(chapterBtns.length-1,idx));
        var btn=chapterBtns[safeIdx];
        var s0=parseFloat(btn.getAttribute('data-vw-seek')||btn.getAttribute('data-seg-start')||'0')||0;
        setStageMode('video');
        lastVideoTime=s0;
        try{{accVideo.currentTime=s0;}}catch(err){{}}
        checkSceneSwitchOnSeek(s0);
        syncSubtitleAt(s0);
        syncAccelBadgeAt(s0);
        syncScrubberAt(s0);
        var p=accVideo.play();
        if(p&&p.catch) p.catch(function(){{}});
      }}
      if(segPrevBtn) segPrevBtn.addEventListener('click',function(){{jumpToSegmentIndex(currentSegIdx-1);}});
      if(segNextBtn) segNextBtn.addEventListener('click',function(){{jumpToSegmentIndex(currentSegIdx+1);}});
      stepPickBtns.forEach(function(pbtn){{
        pbtn.addEventListener('click',function(){{
          var idx=parseInt(pbtn.getAttribute('data-vw-step-pick')||'0',10)||0;
          if(stepsMenuEl) stepsMenuEl.open=false;
          jumpToSegmentIndex(idx);
        }});
      }});
      if(stepsMenuEl){{
        document.addEventListener('click',function(ev){{
          if(stepsMenuEl.open&&!stepsMenuEl.contains(ev.target)) stepsMenuEl.open=false;
        }});
      }}
      function syncScrubberAt(t){{
        var dur=(accVideo.duration&&isFinite(accVideo.duration)&&accVideo.duration>0)?accVideo.duration:0;
        if(scrubberTimeEl&&dur>0){{
          scrubberTimeEl.textContent=fmtMmSs(t)+' / '+fmtMmSs(dur);
        }}
        if(fallbackFillEl&&dur>0){{
          fallbackFillEl.style.width=Math.max(0,Math.min(100,(t/dur)*100)).toFixed(1)+'%';
        }}
        if(!chapterBtns.length) return;
        var activeIdx=0;
        for(var i=0;i<chapterBtns.length;i+=1){{
          var st=parseFloat(chapterBtns[i].getAttribute('data-vw-seek')||chapterBtns[i].getAttribute('data-seg-start')||'0')||0;
          if(t+0.15>=st) activeIdx=i;
        }}
        currentSegIdx=activeIdx;
        if(segPrevBtn) segPrevBtn.disabled=activeIdx<=0;
        if(segNextBtn) segNextBtn.disabled=activeIdx>=chapterBtns.length-1;
        chapterBtns.forEach(function(b,idx){{
          var s0=parseFloat(b.getAttribute('data-seg-start')||b.getAttribute('data-vw-seek')||'0')||0;
          var s1=parseFloat(b.getAttribute('data-seg-end')||'0')||(s0+1);
          if(idx===chapterBtns.length-1&&dur>s0) s1=dur;
          var span=Math.max(0.1,s1-s0);
          var pct=idx<activeIdx?100:(idx>activeIdx?0:Math.max(0,Math.min(100,(t-s0)/span*100)));
          if(idx===0&&t<s0) pct=0;
          var fill=b.querySelector('.vw-seg-fill');
          if(fill) fill.style.width=pct.toFixed(1)+'%';
          b.classList.toggle('is-active',idx===activeIdx);
          b.classList.toggle('is-done',idx<activeIdx);
        }});
        stepPickBtns.forEach(function(pb,idx){{pb.classList.toggle('is-active',idx===activeIdx);}});
        var curBtn=chapterBtns[activeIdx];
        if(scrubberNowEl&&curBtn){{
          var bEl=scrubberNowEl.querySelector('b');
          var sEl=scrubberNowEl.querySelector('span');
          if(bEl) bEl.textContent=(activeIdx+1)+'/'+chapterBtns.length;
          if(sEl) sEl.textContent=curBtn.getAttribute('data-seg-label')||'';
        }}
        var activeShot=curBtn&&curBtn.getAttribute('data-vw-shot');
        if(activeShot) syncRightRailForShot(activeShot);
      }}
      function syncRightRailForShot(shotName){{
        if(!shotName||shotName===lastSyncedShot) return;
        lastSyncedShot=shotName;
        var matched=null;
        stageLinks.forEach(function(link){{
          var hit=link.getAttribute('data-shot-name')===shotName;
          link.classList.toggle('is-video-sync',hit);
          if(hit) matched=link;
        }});
        if(matched&&stageMode==='video'){{
          var panel=document.getElementById('report-navigation');
          if(panel){{
            var box=matched.getBoundingClientRect(),frame=panel.getBoundingClientRect();
            if(box.top<frame.top+60) panel.scrollTop-=frame.top+60-box.top;
            else if(box.bottom>frame.bottom-16) panel.scrollTop+=box.bottom-frame.bottom+16;
          }}
        }}
      }}
      Array.prototype.slice.call(accVideo.textTracks||[]).forEach(function(tr){{try{{tr.mode='hidden';}}catch(e){{}}}});
      // 窄屏读实录时复用同一字幕与设备信息。只去掉制作时的左右补边，原尺寸和原生全屏保留全帧。
      var framed=videoShell.hasAttribute('data-walkthrough');
      var visibleFrame=null;
      function syncFraming(t){{
        if(!framed||!pinSub||!accVideo.videoWidth) return;
        if(visibleFrame&&t>=visibleFrame.startSec&&t<visibleFrame.endSec) return;
        var cue=subtitleCues.find(function(c){{return t>=c.startSec&&t<c.endSec;}});
        if(cue===visibleFrame) return;
        visibleFrame=cue;
        var active=cue&&cue.frameLabel&&accVideo.videoWidth===1440&&accVideo.videoHeight===1080;
        accVideo.toggleAttribute('data-footage',!!active);
        if(active){{
          var edge=Math.max(0,cue.gutterPct-0.15);
          accVideo.style.setProperty('--vw-edge',edge+'%');
          accVideo.style.setProperty('--vw-visible-width',1-edge/50);
          pinSub.setAttribute('data-frame-label',cue.frameLabel);
        }}else pinSub.removeAttribute('data-frame-label');
      }}
      if((framed||subtitleCues.length||speedSegments.length)&&accVideo.requestVideoFrameCallback){{
        accVideo.requestVideoFrameCallback(function showFrame(now,frame){{
          syncFraming(frame.mediaTime);
          syncSubtitleAt(frame.mediaTime);
          syncAccelBadgeAt(frame.mediaTime);
          syncScrubberAt(frame.mediaTime);
          accVideo.requestVideoFrameCallback(showFrame);
        }});
      }}
      var renderedCue, renderedCC;
      function syncSubtitleAt(t){{
        if(!accVideo.requestVideoFrameCallback)syncFraming(t);
        if(!subtitleCues.length||!subDock) return;
        var activeCue=null;
        for(var cIdx=0;cIdx<subtitleCues.length;cIdx+=1){{
          var cue=subtitleCues[cIdx];
          if(t>=cue.startSec&&t<cue.endSec) activeCue=cue;
        }}
        if(activeCue===renderedCue&&ccEnabled===renderedCC) return;
        renderedCue=activeCue;
        renderedCC=ccEnabled;
        if(!activeCue){{
          subDock.hidden=true;
          if(pinSub) pinSub.hidden=true;
          if(markerLayer) markerLayer.innerHTML='';
          return;
        }}
        subDock.hidden=!ccEnabled;
        subDock.setAttribute('data-phase',activeCue.phase||'intent');
        subDock.setAttribute('data-status',activeCue.status||'pass');
        if(subBadge) subBadge.textContent=activeCue.badge||'讲解';
        if(subText) subText.textContent=activeCue.text||'';
        if(pinSub){{
          pinSub.hidden=!ccEnabled;
          pinSub.setAttribute('data-phase',activeCue.phase||'intent');
          pinSub.setAttribute('data-status',activeCue.status||'pass');
          if(pinBadge) pinBadge.textContent=activeCue.badge||'讲解';
          if(pinText) pinText.textContent=activeCue.text||'';
        }}
        if(activeCue.shotName) syncRightRailForShot(activeCue.shotName);
        if(markerLayer){{
          if(ccEnabled&&activeCue.phase==='verify'&&Array.isArray(activeCue.marks)&&activeCue.marks.length){{
            markerLayer.innerHTML=activeCue.marks.map(function(m){{
              var l=(Math.max(0,Math.min(1,Number(m.x)||0))*100).toFixed(2)+'%';
              var tp=(Math.max(0,Math.min(1,Number(m.y)||0))*100).toFixed(2)+'%';
              var w=(Math.max(0.02,Math.min(1,Number(m.w)||0))*100).toFixed(2)+'%';
              var h=(Math.max(0.02,Math.min(1,Number(m.h)||0))*100).toFixed(2)+'%';
              return '<div class="vw-marker-spot" data-status="'+(activeCue.status||'pass')+'" style="left:'+l+';top:'+tp+';width:'+w+';height:'+h+'"></div>';
            }}).join('');
          }}else{{
            markerLayer.innerHTML='';
          }}
        }}
      }}
      function flashSceneToast(sw){{
        if(!sceneToast||!sw) return;
        sceneToast.setAttribute('data-cross',sw.crossSystem?'true':'false');
        if(sceneKind) sceneKind.textContent=sw.crossSystem?'跨系统切换':'切换场景';
        if(sceneText) sceneText.textContent=(sw.system?sw.system+' · ':'')+sw.pageTitle;
        sceneToast.classList.add('is-visible');
        if(sceneToastTimer) clearTimeout(sceneToastTimer);
        sceneToastTimer=setTimeout(function(){{sceneToast.classList.remove('is-visible');}},540);
      }}
      function checkSceneSwitchOnSeek(sec){{
        for(var k=sceneSwitches.length-1;k>=0;k-=1){{
          var sw=sceneSwitches[k];
          var st=sw.timeSec||0;
          if(sec+0.4>=st&&sec-st<=2.4){{flashSceneToast(sw);break;}}
        }}
      }}
      if(ccBtn) ccBtn.addEventListener('click',function(){{
        ccEnabled=!ccEnabled;
        viewer.classList.toggle('cc-off',!ccEnabled);
        ccBtn.classList.toggle('active',ccEnabled);
        ccBtn.setAttribute('aria-pressed',ccEnabled?'true':'false');
        ccBtn.textContent=ccEnabled?'字幕开':'字幕关';
        syncSubtitleAt(accVideo.currentTime||0);
      }});
      if(jumpVideoBtn) jumpVideoBtn.addEventListener('click',function(){{
        var curLink=stageLinks[stageIndex>=0?stageIndex:0];
        var targetSec=curLink&&curLink.hasAttribute('data-shot-seek')
          ?parseFloat(curLink.getAttribute('data-shot-seek')||'0')||0
          :0;
        setStageMode('video');
        lastVideoTime=Math.max(0,targetSec-0.45);
        try{{accVideo.currentTime=Math.max(0,targetSec-0.45);}}catch(err){{}}
        syncSubtitleAt(accVideo.currentTime||0);
        var p=accVideo.play();
        if(p&&p.catch) p.catch(function(){{}});
      }});
      rateBtns.forEach(function(btn){{
        btn.addEventListener('click',function(){{
          var r=parseFloat(btn.getAttribute('data-vw-rate')||'1')||1;
          accVideo.playbackRate=r;
          rateBtns.forEach(function(b){{b.classList.toggle('active',b===btn);}});
        }});
      }});
      chapterBtns.forEach(function(btn,idx){{
        btn.addEventListener('click',function(ev){{
          setStageMode('video');
          var seekSec=parseFloat(btn.getAttribute('data-vw-seek')||btn.getAttribute('data-seg-start')||'0')||0;
          var s0=parseFloat(btn.getAttribute('data-seg-start')||btn.getAttribute('data-vw-seek')||'0')||0;
          var s1=parseFloat(btn.getAttribute('data-seg-end')||'0')||s0;
          if(idx===chapterBtns.length-1&&accVideo.duration&&isFinite(accVideo.duration)&&accVideo.duration>s0){{
            s1=accVideo.duration;
          }}
          var targetSec=seekSec;
          var trackEl=ev.target&&ev.target.closest?ev.target.closest('.vw-seg-track'):null;
          if(trackEl&&s1>s0){{
            var tr=trackEl.getBoundingClientRect();
            if(tr.width>0){{
              var ratio=Math.max(0,Math.min(1,(ev.clientX-tr.left)/tr.width));
              targetSec=s0+ratio*(s1-s0);
            }}
          }}
          lastVideoTime=targetSec;
          try{{accVideo.currentTime=targetSec;}}catch(err){{}}
          checkSceneSwitchOnSeek(targetSec);
          syncSubtitleAt(targetSec);
          syncAccelBadgeAt(targetSec);
          syncScrubberAt(targetSec);
          var p=accVideo.play();
          if(p&&p.catch) p.catch(function(){{}});
        }});
        if(segTooltip&&scrubberEl){{
          btn.addEventListener('mouseenter',function(){{
            var s0=parseFloat(btn.getAttribute('data-vw-seek')||btn.getAttribute('data-seg-start')||'0')||0;
            var lbl=btn.getAttribute('data-seg-label')||'';
            var thumb=btn.getAttribute('data-seg-thumb')||'';
            if(tipMeta) tipMeta.textContent='步骤 '+(idx+1)+' · '+fmtMmSs(s0);
            if(tipTitle) tipTitle.textContent=lbl;
            if(tipImg){{
              if(thumb){{tipImg.src=thumb;tipImg.hidden=false;}}
              else{{tipImg.removeAttribute('src');tipImg.hidden=true;}}
            }}
            var sr=scrubberEl.getBoundingClientRect();
            var br=btn.getBoundingClientRect();
            var cx=Math.max(130,Math.min(sr.width-130,br.left-sr.left+br.width/2));
            segTooltip.style.left=Math.round(cx)+'px';
            segTooltip.hidden=false;
          }});
          btn.addEventListener('mouseleave',function(){{segTooltip.hidden=true;}});
        }}
      }});
      accVideo.addEventListener('timeupdate',function(){{
        var t=accVideo.currentTime||0;
        if(sceneSwitches.length&&t>=lastVideoTime&&t-lastVideoTime<1.8){{
          for(var sIdx=0;sIdx<sceneSwitches.length;sIdx+=1){{
            var sw=sceneSwitches[sIdx];
            var stSec=sw.timeSec||0;
            if(lastVideoTime<stSec&&t>=stSec){{flashSceneToast(sw);break;}}
          }}
        }}
        lastVideoTime=t;
        if(!accVideo.requestVideoFrameCallback){{
          syncSubtitleAt(t);
          syncAccelBadgeAt(t);
        }}
        syncScrubberAt(t);
      }});
      accVideo.addEventListener('seeked',function(){{
        var ct=accVideo.currentTime||0;
        syncSubtitleAt(ct);
        syncAccelBadgeAt(ct);
        syncScrubberAt(ct);
      }});
      accVideo.addEventListener('loadedmetadata',function(){{
        if(chapterBtns.length&&accVideo.duration&&isFinite(accVideo.duration)&&accVideo.duration>0){{
          var lastB=chapterBtns[chapterBtns.length-1];
          var ls0=parseFloat(lastB.getAttribute('data-seg-start')||'0')||0;
          if(accVideo.duration>ls0){{
            lastB.setAttribute('data-seg-end',accVideo.duration.toFixed(2));
            lastB.style.flexGrow=Math.max(2,accVideo.duration-ls0).toFixed(2);
          }}
        }}
        syncScrubberAt(accVideo.currentTime||0);
      }});
      syncSubtitleAt(0);
      syncAccelBadgeAt(0);
      syncScrubberAt(0);
      function syncPinnedGeometry(){{
        if(!mainEl) return;
        var mr=mainEl.getBoundingClientRect();
        if(window.innerWidth>780){{
          var pad=document.documentElement.getAttribute('data-rail-collapsed')==='true'?14:16;
          videoShell.style.setProperty('--vw-pin-left',Math.max(0,Math.round(mr.left+pad))+'px');
          videoShell.style.setProperty('--vw-pin-width',Math.max(320,Math.round(mr.width-pad*2))+'px');
        }}else{{
          videoShell.style.removeProperty('--vw-pin-left');
          videoShell.style.removeProperty('--vw-pin-width');
        }}
      }}
      function syncVideoPin(){{
        if(videoShell.classList.contains('is-expanded')){{
          document.documentElement.style.setProperty('--vw-pinned-offset','0px');
          return;
        }}
        var rect=videoSlot.getBoundingClientRect();
        if(!videoShell.classList.contains('is-pinned')&&rect.height>0&&stageMode==='video'){{
          videoSlot.style.minHeight=Math.round(rect.height)+'px';
        }}
        var shouldPin=pinEnabled&&window.innerWidth>780&&stageMode==='video'&&rect.bottom<=120;
        videoShell.classList.toggle('is-pinned',shouldPin);
        videoShell.classList.toggle('is-collapsed',shouldPin&&pinCollapsed);
        document.body.classList.toggle('video-is-pinned',shouldPin);
        document.body.classList.toggle('video-is-collapsed',shouldPin&&pinCollapsed);
        if(shouldPin){{
          syncPinnedGeometry();
          var pinH=Math.ceil(videoShell.getBoundingClientRect().height||0);
          document.documentElement.style.setProperty('--vw-pinned-offset',pinH+'px');
        }}else{{
          videoSlot.style.minHeight='';
          document.documentElement.style.setProperty('--vw-pinned-offset','0px');
        }}
      }}
      // 放大同一个播放器，保留进度、倍速、字幕和暂停状态。旧版宿主禁止全屏时铺满报告可见区。
      var expandBtn=videoShell.querySelector('[data-vw-expand]');
      var naturalBtn=videoShell.querySelector('[data-vw-natural]');
      var videoDeck=videoShell.querySelector('.vw-stage-deck');
      // 自动播放、拖动进度或翻阅报告时不抢走读者的位置。手动开播才补足屏外的画面。
      function revealPhoneCaption(){{
        if (!framed || !pinSub || stageMode !== 'video' || videoShell.classList.contains('is-expanded')
            || !navigator.userActivation || !navigator.userActivation.isActive
            || !window.matchMedia('(max-width:640px) and (orientation:portrait)').matches) return;
        var caption = pinSub.getBoundingClientRect();
        var deck = videoDeck.getBoundingClientRect();
        if (!caption.height || deck.top >= window.innerHeight || deck.bottom <= 0) return;
        var nav = document.getElementById('report-navigation');
        var top = Math.max(0,nav ? nav.getBoundingClientRect().bottom : 0);
        var above = Math.floor(caption.top - top - 6);
        var below = Math.ceil(deck.bottom - window.innerHeight + 6);
        if (above >= 0 && below <= 0) return;
        window.scrollBy({{
          top: Math.min(above,below > 0 ? below : 0),
          behavior: window.matchMedia('(prefers-reduced-motion:reduce)').matches ? 'instant' : 'smooth'
        }});
      }}
      accVideo.addEventListener('play', revealPhoneCaption);
      function setNatural(natural){{
        videoShell.classList.toggle('is-natural',natural);
        naturalBtn.setAttribute('aria-pressed',String(natural));
        naturalBtn.textContent=natural?'适应窗口':'原尺寸';
        videoDeck.tabIndex=natural?0:-1;
        videoDeck.scrollLeft=natural&&framed?Math.max(0,(videoDeck.scrollWidth-videoDeck.clientWidth)/2):0;
        videoDeck.scrollTop=0;
      }}
      function syncNaturalSize(){{
        videoShell.style.setProperty('--recording-width',accVideo.videoWidth+'px');
        if(accVideo.videoWidth&&accVideo.videoHeight){{
          videoShell.style.setProperty('--recording-ratio',accVideo.videoWidth+'/'+accVideo.videoHeight);
        }}
        videoShell.style.setProperty('--recording-height',accVideo.videoHeight+'px');
        naturalBtn.disabled=!accVideo.videoWidth;
      }}
      accVideo.addEventListener('loadedmetadata',syncNaturalSize);
      syncNaturalSize();
      naturalBtn.addEventListener('click',function(){{
        setNatural(!videoShell.classList.contains('is-natural'));
      }});
      function setExpanded(expand){{
        if(videoShell.classList.contains('is-expanded')===expand)return;
        if(expand){{
          videoSlot.style.minHeight=videoSlot.getBoundingClientRect().height+'px';
          videoShell.classList.remove('is-pinned','is-collapsed');
        }}
        videoShell.classList.toggle('is-expanded',expand);
        document.documentElement.classList.toggle('video-expanded',expand);
        expandBtn.setAttribute('aria-pressed',String(expand));
        expandBtn.setAttribute('aria-label',expand?'退出视频放大':'放大视频');
        expandBtn.textContent=expand?'退出放大':'放大';
        if(!expand){{
          setNatural(false);
          syncVideoPin();
          expandBtn.focus({{preventScroll:true}});
        }}
      }}
      function shrinkVideo(){{
        if(document.fullscreenElement===videoShell)document.exitFullscreen().catch(function(){{setExpanded(false);}});
        else setExpanded(false);
      }}
      expandBtn.addEventListener('click',function(){{
        if(videoShell.classList.contains('is-expanded')){{shrinkVideo();return;}}
        setExpanded(true);
        if(document.fullscreenEnabled&&videoShell.requestFullscreen){{
          videoShell.requestFullscreen().catch(function(){{ /* 已使用页内放大。 */ }});
        }}
      }});
      document.addEventListener('fullscreenchange',function(){{
        if(!document.fullscreenElement)setExpanded(false);
      }});
      document.addEventListener('keydown',function(ev){{
        if(!videoShell.classList.contains('is-expanded'))return;
        if(ev.key==='Escape'){{ev.preventDefault();ev.stopImmediatePropagation();shrinkVideo();}}
        if(ev.target!==accVideo&&(ev.key==='ArrowLeft'||ev.key==='ArrowRight'))ev.stopImmediatePropagation();
      }},true);
      syncVideoPinFn=syncVideoPin;
      window.__revealAndSeekVideo=function(sec){{
        setStageMode('video');
        if(pinCollapsed){{
          pinCollapsed=false;
          if(collapseBtn) collapseBtn.textContent='收起';
        }}
        syncVideoPin();
        if(!pinEnabled||window.innerWidth<=780){{
          var vr=viewer.getBoundingClientRect();
          if(vr.bottom<=80||vr.top>=window.innerHeight-80) viewer.scrollIntoView({{block:'start',behavior:'smooth'}});
        }}
        lastVideoTime=sec;
        try{{accVideo.currentTime=sec;}}catch(e){{}}
        checkSceneSwitchOnSeek(sec);
        syncSubtitleAt(sec);
        syncAccelBadgeAt(sec);
        syncScrubberAt(sec);
        var p=accVideo.play();
        if(p&&p.catch) p.catch(function(){{}});
      }};
      if(pinBtn) pinBtn.addEventListener('click',function(){{
        pinEnabled=!pinEnabled;
        pinCollapsed=false;
        pinBtn.classList.toggle('active',pinEnabled);
        pinBtn.setAttribute('aria-pressed',pinEnabled?'true':'false');
        pinBtn.textContent=pinEnabled?'常驻':'常驻关';
        syncVideoPin();
      }});
      if(collapseBtn) collapseBtn.addEventListener('click',function(){{
        pinCollapsed=!pinCollapsed;
        collapseBtn.textContent=pinCollapsed?'展开':'收起';
        syncVideoPin();
      }});
      if(topBtn) topBtn.addEventListener('click',function(){{
        window.scrollTo({{top:0,behavior:'smooth'}});
      }});
      window.addEventListener('scroll',syncVideoPin,{{passive:true}});
      window.addEventListener('resize',function(){{if(videoShell.classList.contains('is-pinned')) syncPinnedGeometry();}},{{passive:true}});
      syncVideoPin();
    }}
  }}
  // 证据大图：正文图版点击即放大，禁用 JS 时「放大查看」退化为直接打开原图链接。
  var lightbox=document.getElementById('evidence-lightbox');
  var lbImage=lightbox.querySelector('[data-lb-image]');
  var lbNo=lightbox.querySelector('[data-lb-no]');
  var lbCap=lightbox.querySelector('[data-lb-cap]');
  var lbCount=lightbox.querySelector('[data-lb-count]');
  // 按截图清单的顺序翻页，和右侧那一列一致；正文里的先后可能不同
  var plates=stageLinks.map(function(link){{
    var anchor=targetForHash(link.getAttribute('href'));
    return anchor&&anchor.nextElementSibling;
  }}).filter(function(plate){{return plate&&plate.hasAttribute('data-lb-src');}});
  var lbIndex=-1;
  var lastFocus=null;
  function renderLightbox(){{
    var plate=plates[lbIndex];
    if(!plate) return;
    lbImage.setAttribute('src',plate.getAttribute('data-lb-src')||'');
    lbImage.setAttribute('alt',plate.getAttribute('data-lb-cap')||'');
    lbNo.textContent=plate.getAttribute('data-lb-no')||'';
    lbCap.textContent=plate.getAttribute('data-lb-cap')||'';
    lbCount.textContent=(lbIndex+1)+' / '+plates.length;
  }}
  function openLightbox(index){{
    if(!plates.length) return;
    lbIndex=(index+plates.length)%plates.length;
    lastFocus=document.activeElement;
    renderLightbox();
    lightbox.hidden=false;
    lightbox.setAttribute('aria-hidden','false');
    document.body.style.overflow='hidden';
    var close=lightbox.querySelector('[data-lb-next]');
    if(close&&close.focus) try{{close.focus({{preventScroll:true}});}}catch(e){{close.focus();}}
  }}
  function closeLightbox(){{
    lightbox.hidden=true;
    lightbox.setAttribute('aria-hidden','true');
    document.body.style.overflow='';
    if(lastFocus&&lastFocus.focus) try{{lastFocus.focus({{preventScroll:true}});}}catch(e){{lastFocus.focus();}}
  }}
  function stepLightbox(delta){{
    if(!plates.length) return;
    lbIndex=(lbIndex+delta+plates.length)%plates.length;
    renderLightbox();
  }}
  plates.forEach(function(plate,index){{
    var image=plate.querySelector('.shot-frame img');
    if(image) image.addEventListener('click',function(){{openLightbox(index);}});
    var zoom=plate.querySelector('.shot-zoom');
    if(zoom) zoom.addEventListener('click',function(ev){{ev.preventDefault();openLightbox(index);}});
  }});
  lightbox.querySelectorAll('[data-lb-close]').forEach(function(btn){{
    btn.addEventListener('click',closeLightbox);
  }});
  var prevBtn=lightbox.querySelector('[data-lb-prev]');
  var nextBtn=lightbox.querySelector('[data-lb-next]');
  if(prevBtn) prevBtn.addEventListener('click',function(){{stepLightbox(-1);}});
  if(nextBtn) nextBtn.addEventListener('click',function(){{stepLightbox(1);}});
  document.addEventListener('keydown',function(ev){{
    if(lightbox.hidden){{
      if(/^(INPUT|TEXTAREA|SELECT|VIDEO)$/.test(ev.target.tagName||'')||ev.altKey||ev.ctrlKey||ev.metaKey) return;
      if(viewer&&viewer.classList.contains('has-video')&&stageMode!=='image') return;
      if(ev.key==='ArrowLeft'){{setStageMode('image');showStage(stageIndex-1,true);}}
      else if(ev.key==='ArrowRight'){{setStageMode('image');showStage(stageIndex+1,true);}}
      return;
    }}
    if(ev.key==='Escape'){{ev.preventDefault();closeLightbox();}}
    else if(ev.key==='ArrowLeft') stepLightbox(-1);
    else if(ev.key==='ArrowRight') stepLightbox(1);
  }});
  // 回到顶部与「读到哪一段」高亮：长档案不必回侧栏找位置。
  var toTop=document.querySelector('[data-to-top]');
  var navLinks=Array.prototype.slice.call(document.querySelectorAll('.section-nav-item'));
  function syncReadingState(){{
    if(toTop) toTop.classList.toggle('is-on',window.scrollY>560);
    var current='';
    var readOffset=(document.body.classList.contains('video-is-pinned')&&!document.body.classList.contains('video-is-collapsed'))?188:160;
    document.querySelectorAll('#acceptance-main-stage,#design-acceptance-ledger,[id^="dc-way-card-"]:not([hidden]),#reportBody h2').forEach(function(node){{
      if(node.offsetParent===null) return;
      if(node.getBoundingClientRect().top<=readOffset&&node.id) current=node.id;
    }});
    navLinks.forEach(function(link){{
      var href=link.getAttribute('href')||'';
      link.classList.toggle('is-current',current!==''&&href==='#'+current);
    }});
  }}
  if(toTop) toTop.addEventListener('click',function(){{window.scrollTo({{top:0,behavior:'smooth'}});}});
  window.addEventListener('scroll',syncReadingState,{{passive:true}});
  syncReadingState();
{ledger_js}
  if(location.hash){{setTimeout(function(){{jumpToTarget(location.hash);}},50);}}
}})();
</script>
</body>
</html>"""
    evidence_errors = _interactive_evidence_errors(result, manifest)
    if evidence_errors:
        raise RuntimeError("交互报告证据关系门禁未通过：\n- " + "\n- ".join(evidence_errors))
    return result


def _report_flavor(a, body):
    """报告刊头身份：每日验收 =「每日巡检特刊」，其余 =「MAP 验收档案」。

    直接复用门禁判定 _declares_daily_acceptance（每日措辞的唯一入口），
    皮肤与门禁不可能不一致——拿巡检刊头的报告必然也被要求满足每日门禁。
    """
    try:
        return "daily" if _declares_daily_acceptance(getattr(a, "target", "") or "", body or "") else "acceptance"
    except Exception:
        return "acceptance"


# ── CDS 验收中心（默认主路，职责分离：验收能力归 CDS，MAP 走开放协议消费）──
CDS_REPORT_CAP = 10 * 1024 * 1024  # 仅正文；截图通过 /api/reports/assets 独立上传
CDS_VIDEO_CAP = 5 * 1024 * 1024  # 为 Base64 编码及标准 HTML 正文留出空间


def read_video_attachment(path):
    path = Path(path)
    suffix = path.suffix.lower()
    if suffix not in {".mp4", ".webm"}:
        raise ValueError("录屏应为 MP4（或 WebM），请通过统一视觉验收 prepare_video.py 转码。")
    if is_inside_repo(path):
        raise ValueError("录屏路径必须位于 Git 仓库外。")
    if not path.is_file():
        raise ValueError("录屏文件不存在或不是普通文件。")
    with open(path, "rb") as f:
        data = f.read(CDS_VIDEO_CAP + 1)
    if len(data) > CDS_VIDEO_CAP:
        raise ValueError("录屏超过 5 MiB，请缩短保留区间或压缩后重试。")
    if suffix == ".webm":
        if len(data) < 4 or data[:4] != b"\x1a\x45\xdf\xa3":
            raise ValueError("录屏不是可识别的 WebM 文件。")
        return "data:video/webm;base64," + base64.b64encode(data).decode("ascii")
    if len(data) < 16 or data[4:8] != b"ftyp":
        raise ValueError("录屏不是可识别的 MP4 文件。")
    return "data:video/mp4;base64," + base64.b64encode(data).decode("ascii")


def _video_meta_matches_file(meta, vpath):
    if not isinstance(meta, dict):
        return False
    if vpath is not None:
        vp = Path(vpath)
        if vp.is_file():
            recorded_size = meta.get("sizeBytes")
            if isinstance(recorded_size, (int, float)) and int(recorded_size) > 0:
                if int(recorded_size) != vp.stat().st_size:
                    return False
    return True


def _pick_matching_video_meta(vpath, *candidates):
    for meta in candidates:
        if _video_meta_matches_file(meta, vpath):
            return meta
    return None


def resolve_visual_video_bundle(a, manifest_path, execution_mode, fmt):
    """统一视觉验收视频自动装配与环境能力优雅降级。

    返回 (video_src, video_note, video_chapters, video_fallback_note)：
    - 显式传 --no-video 时：不嵌入视频，给出简短降级说明。
    - 显式传 --video 时：支持 .mp4 直读，或对 .webm 自动调用 prepare_video.py 去静止转码；
      若当前机器无 ffmpeg，对 <=5MiB 的 .webm 自动降级直嵌 WebM，超大则优雅降级并保留说明。
    - 未传 --video 时：自动探测 manifest 同目录下的 video-status.json / walkthrough.mp4 / walkthrough.webm；
      未检出录屏时也不阻断报告生成，仅返回一行轻量降级提示。
    """
    explicit_note = (getattr(a, "video_note", "") or "").strip()
    explicit_fallback = (getattr(a, "video_fallback_note", "") or "").strip()
    if fmt != "html":
        if getattr(a, "video", None):
            raise ValueError("--video 适用于 HTML 格式报告")
        return "", explicit_note, [], ""
    if getattr(a, "no_video", False):
        return "", "", [], explicit_fallback or "本次运行已关闭实走视频，当前展示关键帧截图视图"

    def _load_meta_for(video_file: Path):
        meta_file = video_file.with_suffix(".meta.json")
        if meta_file.is_file():
            try:
                return json.loads(meta_file.read_text(encoding="utf-8"))
            except Exception:
                return None
        return None

    def _note_from_meta(meta_obj):
        if explicit_note:
            return explicit_note
        if not isinstance(meta_obj, dict):
            return ""
        raw_d = meta_obj.get("rawDurationSec")
        comp_d = meta_obj.get("compactDurationSec")
        accel_c = meta_obj.get("acceleratedIdleCount", 0)
        if meta_obj.get("burnedIn") and comp_d is not None:
            if raw_d and accel_c:
                return f"{raw_d}s 闲置快进至 {comp_d}s · 快进 {accel_c} 段 · 操作与结果见画内字幕"
            return f"{comp_d} 秒 · 分场原速实录 · 操作与结果见画内字幕"
        cuts = meta_obj.get("trimmedStaticCount", 0)
        if raw_d and comp_d is not None:
            if accel_c:
                return f"{raw_d}s 闲置快进至 {comp_d}s · 快进 {accel_c} 段"
            cut_part = f" · 跳过 {cuts} 段空白等待" if cuts else ""
            return f"{raw_d}s 自动精简至 {comp_d}s{cut_part}"
        return ""

    def _try_transcode_webm(webm_file: Path):
        try:
            import prepare_video as _pv
        except Exception:
            _scripts_dir = str(Path(__file__).resolve().parent)
            if _scripts_dir not in sys.path:
                sys.path.insert(0, _scripts_dir)
            import prepare_video as _pv
        caps = _pv.detect_video_capabilities()
        if not caps.get("available"):
            return None, None, caps.get("reason") or "当前环境未安装 ffmpeg，已自动降级为关键帧截图视图"
        timeline_file = webm_file.parent / "video-timeline.json"
        preserve_ranges = []
        chapters = []
        scene_switches = []
        subtitles = []
        action_times = []
        if timeline_file.is_file():
            try:
                tl = json.loads(timeline_file.read_text(encoding="utf-8"))
                preserve_ranges = [(float(x["startSec"]), float(x["endSec"])) for x in (tl.get("preserveRanges") or [])]
                chapters = list(tl.get("chapters") or [])
                scene_switches = list(tl.get("sceneSwitches") or [])
                subtitles = list(tl.get("subtitles") or [])
                action_times = list(tl.get("actionTimes") or [])
            except (ValueError, TypeError, KeyError, AttributeError) as exc:
                raise ValueError("录屏时间轴无法读取，请核对原片对应的 video-timeline.json。") from exc
        mp4_target = webm_file.with_suffix(".mp4")
        try:
            meta = _pv.compact_and_transcode(
                [(webm_file, 0.0, _pv.probe_duration(webm_file, ffprobe_bin=caps["ffprobe"]))],
                mp4_target,
                auto_compact=True,
                preserve_ranges=preserve_ranges,
                chapters=chapters,
                scene_switches=scene_switches,
                subtitles=subtitles,
                action_times=action_times,
                overwrite=True,
            )
            return mp4_target, meta, ""
        except _pv.CueTimingError:
            raise
        except Exception as exc:
            return None, None, f"实走录屏转码失败（{str(exc)[:120]}），已自动降级为关键帧截图视图"

    def _bind_resolved_video(vpath, meta_obj):
        setattr(a, "_resolved_video_path", Path(vpath) if vpath else None)
        setattr(a, "_resolved_video_meta", meta_obj if isinstance(meta_obj, dict) else None)

    explicit_video = getattr(a, "video", None)
    if explicit_video:
        if execution_mode != "cds" and not getattr(a, "local_diagnostic", False):
            raise ValueError("--video 适用于 CDS HTML 报告")
        vpath = Path(explicit_video)
        if vpath.suffix.lower() == ".webm" and vpath.is_file():
            mp4_out, meta, reason = _try_transcode_webm(vpath)
            if mp4_out and mp4_out.is_file() and mp4_out.stat().st_size <= CDS_VIDEO_CAP:
                try:
                    src = read_video_attachment(mp4_out)
                    _bind_resolved_video(mp4_out, meta)
                    return src, _note_from_meta(meta), (meta or {}).get("chapters") or [], ""
                except ValueError:
                    pass
            if vpath.stat().st_size <= CDS_VIDEO_CAP:
                _bind_resolved_video(vpath, None)
                return read_video_attachment(vpath), explicit_note or reason, [], ""
            _bind_resolved_video(None, None)
            return "", "", [], explicit_fallback or reason or "实走录屏体积超过 5 MiB 上限，已自动降级为关键帧截图视图"
        src = read_video_attachment(vpath)
        meta = _pick_matching_video_meta(vpath, _load_meta_for(vpath))
        _bind_resolved_video(vpath, meta)
        return src, _note_from_meta(meta), (meta or {}).get("chapters") or [], ""

    if explicit_note:
        raise ValueError("--video-note 需要与 --video 一起传入")

    # 自动探测 manifest 所在目录的统一视觉验收录屏产物
    mdir = Path(manifest_path).resolve().parent
    status_file = mdir / "video-status.json"
    status_obj = {}
    if status_file.is_file():
        try:
            status_obj = json.loads(status_file.read_text(encoding="utf-8"))
        except Exception:
            status_obj = {}

    if status_obj.get("status") == "invalid-timing":
        raise ValueError(status_obj.get("reason") or "录屏操作缺少提前提示，请重新取证。")
    candidate_mp4 = Path(status_obj["videoPath"]) if status_obj.get("videoPath") else (mdir / "walkthrough.mp4")
    if candidate_mp4.is_file() and not is_inside_repo(candidate_mp4) and candidate_mp4.stat().st_size <= CDS_VIDEO_CAP:
        try:
            src = read_video_attachment(candidate_mp4)
            meta = _pick_matching_video_meta(candidate_mp4, _load_meta_for(candidate_mp4), status_obj.get("meta"))
            _bind_resolved_video(candidate_mp4, meta)
            return src, _note_from_meta(meta), (meta or {}).get("chapters") or [], ""
        except ValueError:
            pass

    candidate_webm = Path(status_obj["rawPath"]) if status_obj.get("rawPath") else (mdir / "walkthrough.webm")
    if candidate_webm.is_file() and not is_inside_repo(candidate_webm):
        mp4_out, meta, reason = _try_transcode_webm(candidate_webm)
        if mp4_out and mp4_out.is_file() and mp4_out.stat().st_size <= CDS_VIDEO_CAP:
            try:
                src = read_video_attachment(mp4_out)
                _bind_resolved_video(mp4_out, meta)
                return src, _note_from_meta(meta), (meta or {}).get("chapters") or [], ""
            except ValueError:
                pass
        if candidate_webm.stat().st_size <= CDS_VIDEO_CAP:
            try:
                src = read_video_attachment(candidate_webm)
                _bind_resolved_video(candidate_webm, None)
                return src, reason or "原始实走录屏（当前环境未安装转码器，直接内嵌 WebM）", [], ""
            except ValueError:
                pass
        if reason:
            _bind_resolved_video(None, None)
            return "", "", [], explicit_fallback or reason

    fallback_reason = (
        explicit_fallback
        or str(status_obj.get("reason") or "").strip()
        or "当前运行环境未生成实走录屏，已自动降级为关键帧截图视图"
    )
    _bind_resolved_video(None, None)
    return "", "", [], fallback_reason


def _resolve_video_meta_field(a, manifest_path, field_name):
    def entries(meta):
        values = meta[field_name]
        if field_name == "subtitles" and meta.get("burnedIn") is True:
            return [dict(cue, burnedIn=True) for cue in values]
        if field_name == "speedSegments" and meta.get("burnedAccelBadge") is True:
            return [dict(seg, burnedIn=True) for seg in values]
        return values

    if getattr(a, "no_video", False):
        return []
    if hasattr(a, "_resolved_video_meta"):
        bound_meta = getattr(a, "_resolved_video_meta")
        if isinstance(bound_meta, dict) and isinstance(bound_meta.get(field_name), list):
            return entries(bound_meta)
        return []
    candidates = []
    if getattr(a, "video", None):
        candidates.append(Path(a.video).with_suffix(".meta.json"))
    mdir = Path(manifest_path).resolve().parent
    candidates.append(mdir / "walkthrough.meta.json")
    for meta_file in candidates:
        if meta_file.is_file():
            try:
                meta = json.loads(meta_file.read_text(encoding="utf-8"))
                if isinstance(meta, dict) and isinstance(meta.get(field_name), list):
                    return entries(meta)
            except Exception:
                pass
    status_file = mdir / "video-status.json"
    if status_file.is_file():
        try:
            st = json.loads(status_file.read_text(encoding="utf-8"))
            meta = st.get("meta")
            if isinstance(meta, dict) and isinstance(meta.get(field_name), list):
                return entries(meta)
        except Exception:
            pass
    return []


def resolve_visual_scene_switches(a, manifest_path):
    return _resolve_video_meta_field(a, manifest_path, "sceneSwitches")


def resolve_visual_subtitles(a, manifest_path):
    return _resolve_video_meta_field(a, manifest_path, "subtitles")


def resolve_visual_speed_segments(a, manifest_path):
    return _resolve_video_meta_field(a, manifest_path, "speedSegments")


def resolve_visual_degradations(a, manifest_path):
    """读取与本次实际嵌入视频绑定的结构化探测降级记录，避免过期残留 .meta.json 误拦原片回退。"""
    if getattr(a, "no_video", False):
        return []

    def _extract_degradations(meta):
        if not isinstance(meta, dict):
            return []
        items = meta.get("degradations")
        if isinstance(items, list) and items:
            return [dict(item) for item in items if isinstance(item, dict)]
        if meta.get("freezeDetectorDegraded") is True:
            return [
                {
                    "detector": str(meta.get("freezeDetector") or "freezedetect-fallback"),
                    "degraded": True,
                    "reason": "录屏元数据标记静止探测器已降级（缺少详细 reason 字段）",
                }
            ]
        return []

    # 若已走 resolve_visual_video_bundle，严格只信本次实际嵌入视频绑定的元数据（原片 .webm 回退时为 None）
    if hasattr(a, "_resolved_video_meta"):
        bound_meta = getattr(a, "_resolved_video_meta")
        bound_path = getattr(a, "_resolved_video_path", None)
        if not _video_meta_matches_file(bound_meta, bound_path):
            return []
        return _extract_degradations(bound_meta)

    # 直接单测或独立调用时，只按目标视频同名 .meta.json 精确匹配（校验体积防止串读旧产物）
    mdir = Path(manifest_path).resolve().parent
    explicit_video = getattr(a, "video", None)
    if explicit_video:
        vpath = Path(explicit_video)
        if vpath.suffix.lower() == ".webm":
            return []
        meta_file = vpath.with_suffix(".meta.json")
        if meta_file.is_file():
            try:
                meta = json.loads(meta_file.read_text(encoding="utf-8"))
                if _video_meta_matches_file(meta, vpath):
                    return _extract_degradations(meta)
            except Exception:
                pass
        return []

    candidate_mp4 = mdir / "walkthrough.mp4"
    meta_file = candidate_mp4.with_suffix(".meta.json")
    if candidate_mp4.is_file() and meta_file.is_file():
        try:
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
            if _video_meta_matches_file(meta, candidate_mp4):
                return _extract_degradations(meta)
        except Exception:
            pass
    return []


def video_degradation_errors(degradations):
    """将录屏探测器降级记录转为归档门禁阻断/告警项（遵循 AGENTS.md 降级必留痕与自动告警底线）。"""
    errs = []
    for item in degradations or []:
        if not isinstance(item, dict):
            continue
        if item.get("degraded") is False:
            continue
        detector = str(item.get("detector") or "freezedetect-fallback")
        stage = str(item.get("stage") or "video")
        reason = str(item.get("reason") or "主静止探测异常").strip()
        errs.append(
            f"[视频探测降级] {stage} 阶段主探测失败并降级为 {detector}（{reason}），"
            "可能影响小鼠标轨迹或单帧闪屏保留；请修复 FFmpeg 滤镜后重录，或逐帧人工复核后用 --force 显式放行"
        )
    return errs


def check_walkthrough_verdict(verdict, cues):
    """防止把实录中明确记录的关键失败当成通过。兼容早期没有分级的字幕轨。"""
    for cue in cues:
        if cue.get("status") not in {"fail", "blocked"} or not cue.get("severity"):
            continue
        if cue["severity"] in {"P0", "P1"} and verdict != "fail":
            raise ValueError(f"录屏有 {cue['severity']} 严重警告，请核对失败证据并将报告判为不通过")


def _cds_base():
    host = os.environ.get("CDS_HOST", "").strip().rstrip("/")
    if not host:
        raise RuntimeError("CDS_HOST 未设置（export CDS_HOST=<cds-host>）")
    if not host.startswith("http"):
        host = "https://" + host
    return host


def _cds_auth_headers():
    """与 cdscli._auth_headers 一致：项目级 key 优先，否则全局 AI_ACCESS_KEY。"""
    pk = os.environ.get("CDS_PROJECT_KEY", "").strip()
    if pk:
        return ["-H", f"X-AI-Access-Key: {pk}"]
    ak = os.environ.get("AI_ACCESS_KEY", "").strip()
    if not ak:
        raise RuntimeError("缺少 CDS 凭据（CDS_PROJECT_KEY 或 AI_ACCESS_KEY）")
    return ["-H", f"X-AI-Access-Key: {ak}"]


def _cds_call(method, path, payload=None):
    H = _cds_auth_headers()
    url = _cds_base() + path
    if payload is not None:
        return curl_json(H, method, url, payload)
    return curl(H + ["-X", method, url])


def _cds_upload_asset(path):
    """先上传单张截图，返回 CDS 内容寻址不可变 URL。正文不再携带 base64。"""
    suffix = Path(path).suffix.lower()
    content_type = {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
    }.get(suffix)
    if not content_type:
        raise RuntimeError(f"CDS 截图只支持 PNG、JPEG 或 WebP：{path}")
    resp = curl(_cds_auth_headers() + [
        "-H", f"Content-Type: {content_type}",
        "-X", "POST",
        "--data-binary", f"@{path}",
        _cds_base() + "/api/reports/assets",
    ])
    asset = resp.get("asset") if isinstance(resp, dict) else None
    if not asset or not asset.get("url"):
        raise RuntimeError(f"CDS 截图上传失败：{json.dumps(resp, ensure_ascii=False)[:300]}")
    url = str(asset["url"])
    if url.startswith("/"):
        url = _cds_base() + url
    return url, asset


def _cds_resolve_project(cfg):
    """CDS 项目 ID：config.report.cdsProjectId > env CDS_PROJECT_ID > config.project（项目身份 slug）。
    解析不到时返回 None（归到 CDS 自身 / 全局，仍可入库）。"""
    rep = cfg.get("report", {})
    pid = (rep.get("cdsProjectId") or os.environ.get("CDS_PROJECT_ID") or cfg.get("project") or "").strip()
    return pid or None


def _resolve_folder_path(cfg, a):
    """文件夹归类三级解析：--folder-path > config.report.cdsFolder > --module 自动归类。
    报告必须归文件夹是默认行为（2026-07-10 用户反馈「54 份报告大半散在根上」）——
    三者都空才落项目根。返回 '/' 分隔路径字符串，交给服务端 POST /api/reports 的
    folderPath 在项目作用域内 find-or-create（原生支持嵌套，客户端不再解析 folderId）。"""
    explicit = (getattr(a, "folder_path", "") or "").strip()
    if explicit:
        return explicit
    configured = (cfg.get("report", {}).get("cdsFolder") or "").strip()
    if configured:
        return configured
    return (a.module or "").strip()


def _cds_task_runner(cds_cli="", env=None):
    def _run(cli_args):
        return _design_bridge.run_cds_cli_json(cli_args, cds_cli=cds_cli, env=env)
    return _run


def _safe_release_lease(runner, design_ctx):
    if not design_ctx or not design_ctx.get("leaseClaimed"):
        return
    try:
        runner(["acceptance", "release", design_ctx["taskId"]])
    except Exception:
        pass


def run_cds(
    cfg,
    a,
    title,
    report_id,
    body,
    manifest,
    now,
    tags=None,
    video_src="",
    video_note="",
    video_chapters=None,
    video_fallback_note="",
    video_scene_switches=None,
    video_subtitles=None,
    video_speed_segments=None,
    design_ctx=None,
    cds_runner=None,
    observations=None,
):
    """职责分离主路：把验收报告和独立截图资产入库到 CDS 验收中心。
    报告永远按项目归类；MAP 等系统通过知识库开放协议（peer-sync）从 CDS 拉取展示。"""
    project_id = _cds_resolve_project(cfg)
    folder_path = _resolve_folder_path(cfg, a)

    # 截图先入 CDS 内容寻址资产库；正文只保留不可变 HTTPS 地址。
    # 这样截图数量由证据需要决定，不再占用 10MB 文本正文额度。
    evid_parts, img_md, figure_srcs = [], {}, {}
    asset_urls = {}
    for m in manifest:
        uri, asset = _cds_upload_asset(m["path"])
        evid_parts.append(_with_figure_anchor(m["name"], f"**{m['caption']}**\n\n![{m['caption']}]({uri})"))
        img_md[m["name"]] = f"![{m['caption']}]({uri})"
        figure_srcs[_figure_anchor(_figure_key(m["name"]))] = uri
        if m.get("name"):
            asset_urls[m["name"]] = uri
        if m.get("path"):
            asset_urls[m["path"]] = uri
        print(f"  上传截图 {m['name']} ({asset.get('sizeBytes', os.path.getsize(m['path']))}B) -> {asset.get('name', uri)}")

    # 先构建并校验最终交互报告与 VR-01..VR-10 质量门禁，再执行远端设计任务回填，
    # 防止门禁拒收时已把半成品结果写入远端 AcceptanceTask。
    skill_ver = get_skill_version()
    fmt = report_format(cfg, "cds")
    if getattr(a, "_preflight_force_bypassed", False):
        gate_mode = "force-bypassed"
    elif fmt != "html":
        gate_mode = "not-applicable"
    else:
        gate_mode = "enforced"

    def _render_cds_payload(cur_gate_mode):
        meta_txt = build_meta(
            report_id,
            now,
            "cds",
            a,
            "",
            design_ctx=design_ctx,
            skill_version=skill_ver,
            quality_gate_mode=cur_gate_mode,
        )
        assembled_md = assemble(title, body, "\n\n".join(evid_parts), meta_txt, img_md)
        if fmt != "html":
            return assembled_md
        return build_interactive_html(
            title,
            a.verdict,
            assembled_md,
            manifest,
            flavor=_report_flavor(a, body),
            figure_srcs=figure_srcs,
            report_version=a.report_version,
            video_src=video_src,
            video_note=video_note or getattr(a, "video_note", ""),
            video_chapters=video_chapters,
            video_fallback_note=video_fallback_note,
            video_scene_switches=video_scene_switches,
            video_subtitles=video_subtitles,
            video_speed_segments=video_speed_segments,
            skill_version=skill_ver,
            quality_gate_mode=cur_gate_mode,
        )

    content = _render_cds_payload(gate_mode)
    if fmt == "html":
        qr = _quality_rules.audit_report_html(
            content,
            verdict=a.verdict,
            metadata={"title": title, "branch": getattr(a, "branch", "")},
        )
        q_errs, q_warns = _quality_rules.format_audit_messages(qr)
        for w_line in q_warns:
            print(f"  [质量提醒] {w_line}")
        if q_errs:
            if getattr(a, "force", False):
                for e_line in q_errs:
                    print(f"  [质量门禁已 --force 放行] {e_line}")
                if gate_mode != "force-bypassed":
                    gate_mode = "force-bypassed"
                    content = _render_cds_payload(gate_mode)
            else:
                raise RuntimeError(
                    "验收报告质量标准门禁未通过（见 doc/rule.acceptance.report-quality.md）：\n- "
                    + "\n- ".join(q_errs)
                )
    size = len(content.encode("utf-8"))
    if size > CDS_REPORT_CAP:
        raise RuntimeError(
            f"报告文本正文 {size/1048576:.1f}MB 超 CDS 10MB 上限。"
            "截图已独立存储，因此无需减少证据图；请拆分过长文字或日志附件后重跑。")

    backfill_summary = None
    if design_ctx and not getattr(a, "skip_design_backfill", False):
        if cds_runner is None:
            cds_runner = _cds_task_runner(getattr(a, "cds_cli", ""))
        backfill_summary = _design_bridge.backfill_task_results(
            cds_runner,
            design_ctx["task"],
            manifest,
            asset_urls,
            extra_observations=observations,
        )
        print(
            f"  设计验收回填 {design_ctx['taskId']}：提交 {len(backfill_summary['submitted'])} 项，"
            f"程序托管跳过 {len(backfill_summary['skippedProgram'])} 项，"
            f"已锁定跳过 {len(backfill_summary['skippedLocked'])} 项，"
            f"未匹配检查项 {len(backfill_summary['unmatchedCases'])} 项"
        )
        if backfill_summary["errors"]:
            err_lines = "; ".join(f"{e['caseId']}({e['code']}): {e['message']}" for e in backfill_summary["errors"][:5])
            raise RuntimeError(f"设计验收逐项回填失败：{err_lines}")

    payload = {
        "title": title, "format": fmt, "content": content,
        "projectId": project_id,
        "verdict": a.verdict, "tier": a.tier,
    }
    if folder_path:
        payload["folderPath"] = folder_path
    if (a.branch or "").strip():
        payload["branch"] = a.branch.strip()
    if (a.commit or "").strip():
        payload["commitSha"] = a.commit.strip()
    elif design_ctx and design_ctx.get("commit"):
        payload["commitSha"] = design_ctx["commit"]
    if design_ctx and design_ctx.get("taskId") and not getattr(a, "skip_design_bind", False):
        payload["sourceId"] = design_ctx["taskId"]
    pr = getattr(a, "pr", None)
    if pr:
        payload["prNumber"] = pr
    resp = _cds_call("POST", "/api/reports", payload)
    rep = resp.get("report") if isinstance(resp, dict) else None
    if not rep or not rep.get("id"):
        raise RuntimeError(f"CDS 入库失败：{json.dumps(resp, ensure_ascii=False)[:300]}")
    rid = rep["id"]

    bind_summary = None
    if design_ctx and not getattr(a, "skip_design_bind", False) and not getattr(a, "defer_bind", False):
        if cds_runner is None:
            cds_runner = _cds_task_runner(getattr(a, "cds_cli", ""))
        design_ctx["archivedReportId"] = rid
        bind_summary = _design_bridge.finalize_and_bind_task(
            cds_runner,
            design_ctx["taskId"],
            rid,
            has_lease=bool(design_ctx.get("leaseClaimed")),
        )
        design_ctx["leaseClaimed"] = False
    elif design_ctx and getattr(a, "skip_design_bind", False) and not getattr(a, "defer_bind", False) and design_ctx.get("leaseClaimed"):
        if cds_runner is None:
            cds_runner = _cds_task_runner(getattr(a, "cds_cli", ""))
        _safe_release_lease(cds_runner, design_ctx)
        design_ctx["leaseClaimed"] = False

    base = _cds_base()
    # 深链必须用 CDS 返回的**规范 id**：config 给的可能是项目 slug(如 prd-agent)，POST 时 CDS
    # 会把 slug 规范成真实 projectId，但 Reports 页按存储的 projectId 过滤；深链若写回 slug，
    # 列表端点 /api/reports?projectId=<slug> 命中空集，点开是空白(Codex review P2)。folderId
    # 同理用返回值兜准。
    link_project = rep.get("projectId") or project_id
    link_folder = rep.get("folderId")
    qs = {}
    if link_project:
        qs["project"] = link_project
    if link_folder:
        qs["folder"] = link_folder
    qs["report"] = rid
    deeplink = f"{base}/reports?" + urlencode(qs)
    summary_obj = {
        "mode": "cds", "title": title, "report_id": report_id, "cdsReportId": rid,
        "projectId": link_project, "folderId": link_folder, "folderPath": folder_path or None,
        "format": fmt, "verdict": a.verdict, "deeplink": deeplink,
        "skillVersion": skill_ver, "qualityGateMode": gate_mode,
    }
    if design_ctx:
        summary_obj["taskId"] = design_ctx.get("taskId")
        summary_obj["designId"] = design_ctx.get("designId") or None
        summary_obj["runId"] = design_ctx.get("runId") or None
        summary_obj["designCommit"] = design_ctx.get("commit") or None
    if backfill_summary is not None:
        summary_obj["designBackfill"] = backfill_summary
    if bind_summary is not None:
        summary_obj["designBind"] = bind_summary
    elif design_ctx and getattr(a, "defer_bind", False):
        summary_obj["designBind"] = {"status": "deferred-until-verify-open", "taskId": design_ctx.get("taskId"), "reportId": rid}
    print(json.dumps(summary_obj, ensure_ascii=False))
    print("\n===== 验收归档完成 · CDS 验收中心 =====")
    print("还需核验原入口。请把本次输出作为 --receipt 传给 verify-open.mjs，只转发核验成功后输出的完整链接。")
    if bind_summary is not None:
        print(f"设计验收关联：task={bind_summary['taskId']} -> report={bind_summary['reportId']} (lease={bind_summary['leaseAction']})")
    elif design_ctx and getattr(a, "defer_bind", False):
        print(f"设计验收待绑定：请运行 verify-open.mjs --receipt <回执文件> --task-id {design_ctx['taskId']} 完成线上开页核验并自动绑定 {rid}")
    print("说明：报告已入 CDS（验收能力的唯一归属）；MAP 等系统通过知识库开放协议从 CDS 拉取展示，无需另建验收知识库。")


def run_local(
    cfg,
    a,
    title,
    report_id,
    body,
    manifest,
    now,
    tags=None,
    video_src="",
    video_note="",
    video_chapters=None,
    video_fallback_note="",
    video_scene_switches=None,
    video_subtitles=None,
    video_speed_segments=None,
):
    out_dir = cfg["report"].get("localOutDir") or LOCAL_DEFAULT_OUT_DIR
    os.makedirs(out_dir, exist_ok=True)
    shot_dir = os.path.join(out_dir, report_id)
    os.makedirs(shot_dir, exist_ok=True)
    evid_parts, img_md, figure_srcs = [], {}, {}
    for m in manifest:
        dst = os.path.join(shot_dir, f"{m['name']}.png")
        shutil.copyfile(m["path"], dst)
        rel = f"./{report_id}/{m['name']}.png"
        evid_parts.append(_with_figure_anchor(m["name"], f"**{m['caption']}**\n\n![{m['caption']}]({rel})"))
        img_md[m["name"]] = f"![{m['caption']}]({rel})"
        figure_srcs[_figure_anchor(_figure_key(m["name"]))] = rel
        print(f"  拷贝截图 {m['name']} -> {dst}")
    skill_ver = get_skill_version()
    fmt = report_format(cfg, "local")
    if getattr(a, "_preflight_force_bypassed", False):
        gate_mode = "force-bypassed"
    elif fmt != "html":
        gate_mode = "not-applicable"
    else:
        gate_mode = "enforced"

    def _render_local_payload(cur_gate_mode):
        meta_txt = build_meta(
            report_id,
            now,
            "local-diagnostic",
            a,
            "",
            skill_version=skill_ver,
            quality_gate_mode=cur_gate_mode,
        )
        assembled_md = assemble(title, body, "\n\n".join(evid_parts), meta_txt, img_md)
        if fmt != "html":
            return assembled_md
        return build_interactive_html(
            title,
            a.verdict,
            assembled_md,
            manifest,
            flavor=_report_flavor(a, body),
            figure_srcs=figure_srcs,
            report_version=a.report_version,
            video_src=video_src,
            video_note=video_note,
            video_chapters=video_chapters,
            video_fallback_note=video_fallback_note,
            video_scene_switches=video_scene_switches,
            video_subtitles=video_subtitles,
            video_speed_segments=video_speed_segments,
            skill_version=skill_ver,
            quality_gate_mode=cur_gate_mode,
        )

    content = _render_local_payload(gate_mode)
    if fmt == "html":
        qr = _quality_rules.audit_report_html(
            content,
            verdict=a.verdict,
            metadata={"title": title, "branch": getattr(a, "branch", "")},
        )
        q_errs, q_warns = _quality_rules.format_audit_messages(qr)
        for w_line in q_warns:
            print(f"  [质量提醒] {w_line}")
        for e_line in q_errs:
            print(f"  [本地诊断质量告警] {e_line}")
        if q_errs:
            next_mode = "force-bypassed" if getattr(a, "force", False) else "diagnostic-failed"
            if next_mode != gate_mode:
                gate_mode = next_mode
                content = _render_local_payload(gate_mode)
    ext = "html" if fmt == "html" else "md"
    report_path = os.path.join(out_dir, f"{report_id}.{ext}")
    with open(report_path, "w", encoding="utf-8") as f:
        f.write(content)
    print(json.dumps({"mode": "local", "title": title, "report_id": report_id,
                      "format": fmt, "reportPath": report_path, "shotsDir": shot_dir,
                      "skillVersion": skill_ver, "qualityGateMode": gate_mode}, ensure_ascii=False))


def run_doc_store(cfg, a, title, report_id, body, manifest, now, preview, tags=None):
    api = cfg["auth"]["api"]
    # 简便方式（推荐）：设 MAP_DOC_STORE_KEY=<scoped-agent-key>（带 document-store:write scope 的最小权限长效 Key），
    # 走 Authorization: Bearer，无需 impersonate、无需 AI 超级密钥。
    # 正式环境临时兜底可设 MAP_DOC_STORE_JWT=ey...（登录态 Bearer）。
    # 未设时回退 AI 超级密钥 + X-AI-Impersonate（向后兼容）。
    agent_key_env = api.get("agentKeyEnv", "MAP_DOC_STORE_KEY")
    agent_key = os.environ.get(agent_key_env, "").strip()
    jwt_env = api.get("jwtEnv", "MAP_DOC_STORE_JWT")
    jwt = os.environ.get(jwt_env, "").strip()
    if agent_key:
        H = ["-H", f"Authorization: Bearer {agent_key}"]
        imp = os.environ.get(api.get("impersonateEnv", ""), "") or "(scoped-key-owner)"
        print(f"  鉴权：AgentApiKey scope（{agent_key_env}，最小权限 document-store:write）")
    elif jwt:
        H = ["-H", f"Authorization: Bearer {jwt}"]
        imp = os.environ.get(api.get("impersonateEnv", ""), "") or "(jwt-user)"
        print(f"  鉴权：登录态 Bearer（{jwt_env}，正式环境临时兜底）")
    else:
        key = os.environ[api["keyEnv"]]
        imp = os.environ[api["impersonateEnv"]]
        H = ["-H", f"{api['keyHeader']}: {key}", "-H", f"{api['impersonateHeader']}: {imp}"]
        print("  鉴权：AI 超级密钥 + impersonate（建议改用 MAP_DOC_STORE_KEY scoped key）")
    HJ = H + ["-H", "Content-Type: application/json"]
    base = preview.rstrip("/") + cfg["report"]["apiBasePath"]

    store_name = cfg["report"]["storeName"]
    want_public = bool(cfg["report"].get("isPublic", False))
    want_template = cfg["report"].get("templateKey")
    stores = data_or_raise(curl(H + [f"{base}/stores?pageSize=100"]), "列出知识库")["items"]
    match = [s for s in stores if s["name"] == store_name]
    if match:
        rid = match[0]["id"]
        # 防可见性漂移：复用到的库若 isPublic 与 config 不符就告警。
        # 殿堂(isPublic=true,对所有人) ≠ 分享(token,对部分人)——验收报告默认私有,别让它悄悄公开进殿堂。
        cur_public = bool(match[0].get("isPublic"))
        if cur_public != want_public:
            print(f"  [告警] 复用库「{store_name}」isPublic={cur_public}，但 config 要 {want_public}："
                  + ("该库当前公开在殿堂(对所有人可见)，验收报告通常应私有；如非本意请把库设私有后重跑。"
                     if cur_public else "config 想公开但库是私有；如需进殿堂请手动设公开。"))
        # 补 templateKey：早就存在的库（find-or-create 复用）可能缺 templateKey，
        # 导致前端排序退化为字典序、最新报告不在最前。缺了就补，让 created-desc 生效。
        if want_template and match[0].get("templateKey") != want_template:
            curl(HJ + ["-X", "PUT", "-d", json.dumps({"templateKey": want_template}), f"{base}/stores/{rid}"])
            print(f"  复用库缺 templateKey，已补设为 {want_template}（让最新报告排最前）")
    else:
        rid = data_or_raise(curl(HJ + ["-X", "POST", "-d", json.dumps(
            {"name": store_name, "description": cfg["report"].get("storeDescription", ""),
             "isPublic": want_public,
             # 模板键：让"验收报告库"对写入条目做结构约束（design.acceptance.kb.md §5.B）。
             # 机器归档缺必填 metadata/正文 section 会被后端 422 拒收。
             "templateKey": want_template}
        ), f"{base}/stores"]), "创建知识库")["id"]
    print(f"  报告库 id={rid}")

    # 一次性知识库传输协议：
    # - 正文仍用 {{IMG:name}} 或 {{EVIDENCE}} 表达结构。
    # - 截图 bytes 随 PUT /content 的 assets[] 一次提交。
    # - 后端负责上传正式资产、重写 Markdown 图片 URL、写 ParsedPrd 与刷新 document 缓存。
    # 这样技能不再猜图片域名，也不会留下 data:image 破图或“上传临时图条目再删除”的中间状态。
    evidence = "\n\n".join(
        _with_figure_anchor(m["name"], f"**{m['caption']}**\n\n{{{{IMG:{m['name']}}}}}")
        for m in manifest
    )
    assets = []
    for m in manifest:
        with open(m["path"], "rb") as f:
            data = base64.b64encode(f.read()).decode("ascii")
        assets.append({
            "name": m["name"],
            "caption": m["caption"],
            "mime": "image/png",
            "base64": data,
            "fileName": f"{m['name']}.png",
            "extensionHint": "png",
        })
        print(f"  准备一次性图片资产 {m['name']} ({os.path.getsize(m['path'])}B)")

    doc_store_gate_mode = "force-bypassed" if getattr(a, "_preflight_force_bypassed", False) else "not-applicable"
    meta = build_meta(report_id, now, imp, a, preview, quality_gate_mode=doc_store_gate_mode)
    content = assemble(title, body, evidence, meta, manifest_names=[m["name"] for m in manifest])

    # metadata：结论可视(前端按 verdict 渲染绿/琥珀/红徽章) + 跨环境同步幂等(reportId 去重)。
    # kind=acceptance-report 让后端模板校验对本次写入"硬卡"(缺项 422 而非软放行)。
    entry_meta = {
        "kind": "acceptance-report",
        "verdict": a.verdict,          # pass / conditional / fail
        "tier": a.tier,                # L0 / L1 / L2
        "target": a.target,
        "reportId": report_id,
        "acceptedAt": now.isoformat(timespec="seconds"),
    }
    # 报告平铺在库根级（不自动分子文件夹）：用户最看重"最新报告一眼可见"，
    # 配合库的 created-desc 排序，新报告永远在最顶。曾经按模块自动建子文件夹，
    # 反而把最新报告藏进文件夹、与"最新最前"打架，已撤销。
    # （原始诉求 Q5 问的是"验收报告是否独立成库"，是库级隔离，不是库内再分子文件夹。）
    eid = data_or_raise(curl(HJ + ["-X", "POST", "-d", json.dumps({
        "title": title, "summary": f"# {title}",  # 双保险:summary 也以标题打头
        "sourceType": "reference", "contentType": "text/markdown",
        "tags": tags or [],  # 报告类型、状态、操作方式和档位走标签，不进标题
        "metadata": entry_meta,
    }), f"{base}/stores/{rid}/entries"]), "创建知识库条目")["id"]
    print(f"  报告条目 id={eid} title={title} tags={tags or []}")
    # 防「断头报告」：标题建了但 PUT 524 丢了正文 → 留下能看到标题、点开却空白的空壳条目。
    # PUT 本身可能 524 抛错（curl 重试耗尽），也可能返回了但正文没落库 → 两种都得兜住：
    # 强制校验 hasContent，写不进就删掉空壳 + 报错，绝不留半截。
    def _has_content():
        try:
            return bool(curl(H + [f"{base}/entries/{eid}/content"], retries=2).get("data", {}).get("hasContent"))
        except Exception:
            return False
    ok = False
    try:
        w = curl_json(H, "PUT", f"{base}/entries/{eid}/content", {
            "content": content,
            "assets": assets,
            "assetDomain": cfg["report"].get("assetDomain"),
        })
        print(f"  写正文 success={w.get('success')}")
        ok = _has_content()
        if not ok:  # 返回了但没落库 → 再写一次
            curl_json(H, "PUT", f"{base}/entries/{eid}/content", {
                "content": content,
                "assets": assets,
                "assetDomain": cfg["report"].get("assetDomain"),
            })
            ok = _has_content()
    except Exception as e:  # PUT 抛错（524 重试耗尽）；先确认是否其实写进去了
        print(f"  写正文异常：{str(e)[:120]}")
        ok = _has_content()
    if not ok:
        try:
            curl(H + ["-X", "DELETE", f"{base}/entries/{eid}"], retries=2)
            print(f"  正文写入未生效，已删除空壳条目 {eid}（不留断头报告）")
        except Exception:
            print(f"  正文写入未生效，且空壳条目 {eid} 删除也失败（预览环境不可达）；稳定后请手动删该空条目")
        raise RuntimeError("正文写入未生效(hasContent=false)：多为预览环境 524/重启，已尝试删除空壳条目，请稍后重跑")
    print("  正文已校验落库 hasContent=true")
    # E1 强制分享链：条目已建=归档成功；分享链单独 try，失败也给 owner 路径，绝不静默
    owner_view = "登录后 知识库 → 「" + store_name + "」库 → 本篇（授权路径,正文+截图完整渲染,本人验收用）"
    share_url = None
    try:
        tok = data_or_raise(curl(HJ + ["-X", "POST", "-d", json.dumps({"title": title, "expiresInDays": 0}),
                         f"{base}/stores/{rid}/share-links"]), "创建分享链接")["token"]
        # 正确路由(实测 2026-05-27)：App.tsx 是 /s/lib/:token，旧 /library/share/ 会落到首页。
        # 带 ?entry={eid}(2026-05-28)：让分享对象一打开就高亮本次归档的新报告，不用在目录里翻找。
        # LibraryShareViewPage 读 useSearchParams('entry')，优先级最高(高于 view.entryId / primaryEntryId / 最新创建)。
        share_url = f"{preview.rstrip('/')}/s/lib/{tok}?entry={eid}"
    except Exception as e:
        print("  分享链生成失败（可登录后在该库手动分享）：", str(e)[:120])
    print(json.dumps({
        "mode": "doc-store", "title": title, "report_id": report_id, "entryId": eid, "storeId": rid,
        "ownerView": owner_view, "shareUrl": share_url,
        "shareNote": "分享链 /s/lib/{token} 对部分人(拿到链接者)开放、库私有也能看(token 独立授权)，已实测渲染正文+截图;这不是殿堂(殿堂=isPublic=true 对所有人公开)，验收报告默认私有不进殿堂",
    }, ensure_ascii=False))
    # 醒目收尾：每次必给一个可达地址（分享链=对部分人，优先；owner 自看兜底；殿堂不作默认）
    print("\n===== 验收归档完成 · 必给地址 =====")
    print("分享链（对部分人，拿到链接即可看，库私有也行）：" + (share_url if share_url else "（分享接口超时未拿到；请登录后在该库「" + store_name + "」手动生成分享，或稍后重跑）"))
    print("Owner 自看（登录可达）：" + owner_view)
    print("注：分享≠殿堂。殿堂是 isPublic=true 对所有人公开，验收报告默认私有不进殿堂。")


# ── 准入门槛（入口准则，见 standard-v2.md §3.5）：输入不达标直接拒收 ──
TIER_MIN_SHOTS = {"L0": 1, "L1": 3, "L2": 5}
MOBILE_MIN_SHOTS = {"L0": 0, "L1": 1, "L2": 2}
MOBILE_MAX_WIDTH = 480
DEEP_DAILY_MIN_SHOTS = 12
JUNK_TARGETS = {"test", "测试", "xxx", "demo", "tmp", "临时", "aaa", "todo"}
PLACEHOLDER_PAT = re.compile(r"\{YYYY|\{target\}|\{project\}|\{verdict|\{date\}|\{commit\}|\{branch\}|\{sha\}|\{url\}|\{\{(?!EVIDENCE\}\}|IMG:)")
THIN_CELL_PAT = re.compile(r"^(同上|见上文|参见上文|略|省略|按常规|常规|待定|TBD|todo)$", re.I)
# #809：「同上第N条」是对前面某条已连图证据的合法复用（明确指向具体一条），
# 在证据连线检查里应豁免「0 证据」拒收（区别于裸「同上」——后者仍由 THIN_CELL_PAT 判为占位薄单元）。
DITTO_REF_PAT = re.compile(r"同上第\s*\d+\s*条")


MOBILE_NA_PAT = re.compile(r"移动端\s*(?:验收)?\s*不适用")
MOBILE_NA_BOUNDARY_PAT = re.compile(
    r"桌面原生|内部\s*(?:非页面|工具|证据|only|专用)|非页面(?:变更|改动|功能)?"
    r"|无\s*(?:移动|手机)\s*Web|不提供\s*(?:移动|手机)|internal[-\s]?only",
    re.I,
)


def _declares_mobile_not_applicable(body):
    """规则 §11.2 豁免：桌面原生页面 / 内部非页面变更可声明「移动端不适用」并说明产品边界，
    此类报告豁免移动端硬门禁。需同时满足：显式「移动端不适用」声明 + 产品边界理由。
    是否越界声称「移动端通过」属 Verdict 语义一致性，交由人/工具把关（见 validate_inputs 说明）。"""
    text = body or ""
    return bool(MOBILE_NA_PAT.search(text) and MOBILE_NA_BOUNDARY_PAT.search(text))


def _mobile_acceptance_errors(tier, body, manifest):
    """校验真实触控移动端证据；桌面 context 仅缩窄视口不能通过。"""
    need = MOBILE_MIN_SHOTS.get(tier, 0)
    if need == 0:
        return []
    # 规则 §11.2：明确不提供移动 Web 体验的桌面原生/内部非页面报告，声明「移动端不适用」
    # 并说明产品边界后，豁免移动端硬门禁。避免 API-only、后端、内部 CDS 证据报告
    # 因为没有移动 Web 面而被无差别拒收。
    if _declares_mobile_not_applicable(body):
        return []

    errors = []
    mobile_shots = []
    for shot in manifest:
        viewport = shot.get("viewport") or {}
        width = viewport.get("width") if isinstance(viewport, dict) else None
        touch_points = shot.get("touchPoints", shot.get("touch_points", 0))
        try:
            width_ok = 0 < int(width) <= MOBILE_MAX_WIDTH
            touch_ok = int(touch_points) >= 1
        except (TypeError, ValueError):
            width_ok = False
            touch_ok = False
        if shot.get("isMobile") is True and width_ok and touch_ok:
            mobile_shots.append(shot)

    if len(mobile_shots) < need:
        errors.append(
            f"[移动端] {tier} 需要 >= {need} 张真实触控移动端证据，当前 {len(mobile_shots)} 张。"
            f"必须使用 isMobile=true、hasTouch=true 的独立 context，manifest 记录 isMobile=true、"
            f"touchPoints>=1 且 viewport.width<={MOBILE_MAX_WIDTH}；桌面 setViewportSize 不算"
        )

    mobile_section = re.search(
        r"(?ms)^#{2,6}\s+[^\n]*移动端验收[^\n]*\n(.*?)(?=^#{2,6}\s+|\Z)",
        body or "",
    )
    if not mobile_section:
        errors.append("[移动端] 报告缺「移动端验收」章节")
    else:
        required_terms = {
            "视口": (r"视口|viewport",),
            "触控": (r"触控|touch",),
            "入口路径": (r"入口|路径|导航",),
            "结果状态": (r"结果|状态",),
            "滚动": (r"滚动|滑动",),
            "横向溢出": (r"横向|溢出",),
            "遮挡裁切": (r"遮挡|裁切",),
        }
        section = mobile_section.group(1)
        for label, patterns in required_terms.items():
            if not any(re.search(pattern, section, re.I) for pattern in patterns):
                errors.append(f"[移动端] 「移动端验收」章节缺{label}结论")

    if tier == "L2" and len(mobile_shots) >= need:
        stages = {str(shot.get("mobileStage") or "").strip().lower() for shot in mobile_shots}
        entry_stages = {"entry", "navigation", "action"}
        result_stages = {"result", "state"}
        if not stages.intersection(entry_stages) or not stages.intersection(result_stages):
            errors.append(
                "[移动端] L2 移动端证据必须分别标记入口/操作阶段与结果/状态阶段："
                "shot(...,{mobileStage:'entry'|'action'}) + shot(...,{mobileStage:'result'|'state'})"
            )
        if any(not (shot.get("mobilePathId") or shot.get("mobile_path_id")) for shot in mobile_shots):
            errors.append("[移动端] L2 移动端证据缺 mobilePathId，无法证明属于独立移动端用户路径")

    return errors


def _target_declares_daily_scope(target):
    t = (target or "").strip()
    if not t:
        return False
    if re.fullmatch(r"(每日|昨日|昨天)(?:的)?(?:全部|所有)?(?:内容|工作|变更|更新|改动)?(?:验收|复验|测试|报告)?", t):
        return True
    return bool(re.search(
        r"(每日验收|昨日验收|昨天验收|每日复验|昨日复验|昨天复验|每日测试|昨日测试|昨天测试|"
        r"每日报告|昨日报告|昨天报告|验收昨日|验收昨天|"
        r"(昨日|昨天)(?:的)?(?:全部|所有)(?:内容|开发|工作|更新|改动|变更|做完的内容)|"
        r"(昨日|昨天)(?:做完的内容|开发的全部内容|开发的所有内容))",
        t,
    ))


def _scope_declaration_text(target, body):
    """Only scan target and explicit report scope/scenario/depth lines."""
    picked = [(target or "").strip()]
    table_scope_section = False
    scope_label = re.compile(
        r"(目标日期|验收目标|验收范围|验收场景|主场景|修饰场景|scenario|scope|"
        r"提交范围|PR\s*范围|commit\s*(?:range|sha)|验收深度|深度预算|改动规模与深度预算)",
        re.I,
    )
    table_scope_token = re.compile(
        r"(PR\s*#?\s*\d+|[0-9a-f]{7,40}|pull[- ]request|commit[- ]range|"
        r"unpublished[- ]branch|defect[- ]retest|visual[- ]regression|release[- ]preflight)",
        re.I,
    )
    for line in (body or "").splitlines():
        s = line.strip()
        if not s:
            continue
        if s.startswith("#"):
            table_scope_section = bool(re.search(r"(PR/commit|PR\s*到|commit|提交|改动断言|范围映射)", s, re.I))
            picked.append(s)
            continue
        if scope_label.search(s):
            picked.append(s)
            continue
        if table_scope_section and s.startswith("|") and table_scope_token.search(s):
            picked.append(s)
    return "\n".join(picked)


def _declares_complex_acceptance(target, body):
    """Return true only for explicit complex acceptance scenarios, not generic metadata columns.

    复杂验收必须是每日验收的超集：每日判定唯一入口 _declares_daily_acceptance
    命中即复杂，避免「算每日却不算复杂」的缝隙。"""
    if _declares_daily_acceptance(target, body):
        return True
    text = _scope_declaration_text(target, body)
    patterns = [
        r"(每日|昨日|昨天)\s*(?:验收|复验|测试|报告)",
        r"(?:验收|复验|测试|报告).{0,8}(每日|昨日|昨天)",
        r"PR\s*#?\s*\d+",
        r"\b[0-9a-f]{7,40}\b",
        r"pull[- ]request",
        r"(commit|提交)\s*(?:[- ]?range|范围|验收|复验|测试|报告|[=:：# ]*[0-9a-f]{7,40})",
        r"(未发布分支|分支验收|缺陷复测|视觉回归|发布前验收|"
        r"unpublished[- ]branch|defect[- ]retest|visual[- ]regression|release[- ]preflight)",
        r"\bdaily[-_ ]?yesterday\b",
    ]
    return any(re.search(p, text, re.I) for p in patterns)


def _declares_daily_acceptance(target, body):
    """每日验收判定的唯一入口：门禁（validate_inputs 的每日结构/证据要求）与
    皮肤（_report_flavor 的巡检特刊）都走这一个函数，保证「拿巡检刊头的报告
    必过每日门禁」（Codex P2：措辞并入门禁本体而不是各自维护两套正则）。

    措辞覆盖：紧邻与中间插词（每日视觉验收报告）、巡检系（每日巡检/巡检特刊）、
    英文变体（daily-yesterday/daily-visual/daily-patrol）。扫描面仍是
    _scope_declaration_text（target + 标题 + 范围声明行），正文散句不触发。
    """
    if _target_declares_daily_scope(target):
        return True
    text = _scope_declaration_text(target, body)
    return bool(re.search(
        r"(每日|昨日|昨天).{0,8}(验收|复验|测试|报告|巡检)|"
        r"(?:验收|复验|测试|报告|巡检).{0,8}(每日|昨日|昨天)|"
        r"巡检特刊|\bdaily[-_ ]?(?:yesterday|visual|patrol)\b",
        text,
        re.I,
    ))


def _infer_report_kind(a, body):
    """Resolve the stable title prefix for every executable acceptance report."""
    explicit = (getattr(a, "report_kind", "") or "").strip()
    if explicit:
        return explicit
    target = a.target or ""
    scope_text = _scope_declaration_text(target, body)
    if _declares_daily_acceptance(target, body):
        return "每日验收"
    rules = (
        ("缺陷复测", r"缺陷复测|defect[- ]retest"),
        ("视觉回归", r"视觉回归|visual[- ]regression"),
        ("发布验收", r"发布前(?:阻断)?验收|发布验收|release[- ]preflight"),
        ("分支验收", r"未发布分支|分支验收|unpublished[- ]branch"),
        ("Commit验收", r"commit\s*(?:验收|复验|测试|报告)|提交验收"),
        ("规范演练", r"规范演练|验收样本|acceptance[- ]sample"),
    )
    for kind, pattern in rules:
        if re.search(pattern, scope_text, re.I):
            return kind
    if getattr(a, "pr", None) or re.search(r"PR\s*#?\s*\d+|pull[- ]request", scope_text, re.I):
        return "PR验收"
    return "功能验收"


def _resolve_report_date(a, now):
    explicit = (getattr(a, "report_date", "") or "").strip()
    if explicit:
        return _validate_report_date(explicit)
    target_date = re.search(r"\b(20\d{2}-\d{2}-\d{2})\b", a.target or "")
    return _validate_report_date(target_date.group(1)) if target_date else now.strftime("%Y-%m-%d")


def _validate_report_date(value):
    """Require the stable YYYY-MM-DD title date contract."""
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value or ""):
        raise argparse.ArgumentTypeError("报告目标日期必须使用 YYYY-MM-DD 格式")
    try:
        datetime.date.fromisoformat(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("报告目标日期不是有效日期") from exc
    return value


def _clean_title_focus(raw, project, report_kind, report_date, operation_type=""):
    """Keep only the human-distinguishing subject; project/status/type live in metadata."""
    generic = {
        project,
        report_kind,
        operation_type,
        "验收报告",
        "视觉验收",
        "自动验收",
        "每日巡检",
        "巡检特刊",
    }
    normalized = []
    for part in re.split(r"\s*[·|]\s*", raw or ""):
        value = re.sub(r"^(昨日|昨天|今日|当天)", "", part.strip())
        value = re.sub(r"\b20\d{2}-\d{2}-\d{2}\b", "", value).strip(" -·/")
        value = re.sub(r"(?:验收报告)$", "", value).strip(" -·/")
        if not value or value in generic or value == report_date:
            continue
        if value not in normalized:
            normalized.append(value)
    return " / ".join(normalized)


def build_report_title(a, cfg, now, body):
    """Unified contract: {report kind} · {focus} · {target date}."""
    report_kind = _infer_report_kind(a, body)
    report_date = _resolve_report_date(a, now)
    raw_focus = (getattr(a, "title_focus", "") or "").strip() or a.feature or a.target
    focus = _clean_title_focus(
        raw_focus,
        (cfg.get("project") or "").strip(),
        report_kind,
        report_date,
        a.type,
    )
    module = _clean_title_focus(
        a.module,
        (cfg.get("project") or "").strip(),
        report_kind,
        report_date,
        a.type,
    )
    if module and module not in focus and focus not in module:
        focus = f"{module} / {focus}" if focus else module
    if report_kind == "PR验收" and getattr(a, "pr", None):
        pr_label = f"#{a.pr}"
        if pr_label not in focus:
            focus = f"{pr_label} / {focus}" if focus else pr_label
    if report_kind == "Commit验收" and (a.commit or "").strip():
        commit_label = a.commit.strip()[:10]
        if commit_label not in focus:
            focus = f"{commit_label} / {focus}" if focus else commit_label
    return f"{report_kind} · {focus or '验收范围'} · {report_date}", report_kind, report_date


def _declares_deep_daily_acceptance(target, body):
    """Daily deep gate applies only to positive deep-acceptance declarations."""
    scope_text = _scope_declaration_text(target, body)
    daily_context = _declares_daily_acceptance(target, body) or bool(re.search(
        r"(每日|昨日|昨天).{0,12}(深度验收|深度复验|深入功能验收)|"
        r"(深度验收|深度复验|深入功能验收).{0,12}(每日|昨日|昨天)",
        target or "",
    ))
    if not daily_context:
        return False
    negated = re.compile(
        r"(不是|非|不属于|未达到|不满足|禁止|不能|不得|只能叫|只能标为|降级为).{0,14}(深度验收|深度复验|深入功能验收)|"
        r"(深度验收|深度复验|深入功能验收).{0,14}(不通过|不适用|不满足|不能|不得)"
    )
    positive = re.compile(
        r"(验收深度|深度|档位)\s*[:：|= ]+\s*(深度验收|深度复验|深入功能验收)|"
        r"(本次|本报告|目标|验收目标).{0,12}(深度验收|深度复验|深入功能验收)|"
        r"(每日|昨日|昨天).{0,12}(深度验收|深度复验|深入功能验收)|"
        r"(深度验收|深度复验|深入功能验收).{0,12}(每日|昨日|昨天)"
    )
    for line in [target or "", *((body or "").splitlines())]:
        s = line.strip()
        if not s or not re.search(r"(深度验收|深度复验|深入功能验收)", s) or negated.search(s):
            continue
        if "验收深度" in s and re.search(r"(深度验收|深度复验|深入功能验收)", s):
            return True
        if s.startswith("|") and re.search(r"\|\s*(深度验收|深度复验|深入功能验收)\s*\|", s):
            return True
        if positive.search(s):
            return True
    return False


def _thin_table_cells(body, section_names):
    """Find table cells that hide missing evidence with vague filler words."""
    hits = []
    active = False
    for line in (body or "").splitlines():
        ls = line.strip()
        if ls.startswith("#"):
            active = any(name in ls for name in section_names)
            continue
        if not active or not ls.startswith("|"):
            continue
        cells = [c.strip().strip("。；;,.，") for c in ls.strip("|").split("|")]
        for cell in cells:
            if THIN_CELL_PAT.fullmatch(cell):
                hits.append(ls[:120])
                break
    return hits


CDS_PLATFORM_PAT = re.compile(
    r"(CDS\s*(?:平台|预览|部署|报告|验收中心|分支|branch|网络|路由|proxy|"
    r"extra-services|self-update|scheduler|smoke)|"
    r"\bcds/|cdscli|preview routing|branch status|deploy/smoke)",
    re.I,
)
CDS_AGENT_PAT = re.compile(r"(CDS\s*Agent|/cds-agent|CdsAgent)", re.I)
CDS_AGENT_ALLOWED_PAT = re.compile(
    r"(CDS\s*Agent\s*(?:专项|工作台|入口|页面|会话|runtime|session|tool-call)|"
    r"CdsAgent|/cds-agent|InfraAgent|remote-hosts)",
    re.I,
)
CDS_AGENT_BOUNDARY_NEGATED_PAT = re.compile(
    r"(无关|不相关|非.*证据|不是.*证据|不能.*证明|不.*证明|不作为|不可作为|"
    r"禁止.*证明|不得.*证明|未通过|不通过|无效证据|"
    r"弱相关|弱关联|未覆盖|未深测|关联不足|关联性不足|覆盖不足|"
    r"\bfail\b|\bfailed\b|\binvalid-evidence\b|\bnot-run\b)",
    re.I,
)
CDS_AGENT_EXPLICIT_BOUNDARY_PAT = re.compile(
    r"(不(?:能)?证明\s*CDS\s*(?:平台|预览|部署|报告|验收中心|分支)|"
    r"(?:只|仅)证明\s*CDS\s*Agent|CDS\s*Agent.*不(?:能)?证明\s*CDS\s*平台)",
    re.I,
)
CDS_AGENT_POSITIVE_RESULT_CELLS = {"pass", "passed", "done", "完成", "已完成", "通过", "已通过"}

VISUAL_PROBLEM_PAT = re.compile(
    r"(遮挡|覆盖|错位|溢出|截断|空白|留白|不可见|看不到|打不开|点击无效|"
    r"无响应|图片缺失|无图|右侧为空|左侧为空|布局|重叠|压住|挡住|"
    r"contrast|overflow|blank|overlap|blocked|invisible|missing image)",
    re.I,
)
COVERAGE_GAP_PAT = re.compile(
    r"(未覆盖|没有覆盖|覆盖不足|覆盖缺口|覆盖率|测试覆盖|用例覆盖|场景覆盖|路径覆盖|缺少覆盖|未测|漏测)",
    re.I,
)
DEFECT_SEVERITY_PAT = re.compile(r"\b(P[0-2])\b", re.I)


def _figure_anchor_to_manifest(manifest):
    out = {}
    for m in manifest or []:
        key = _figure_key(m.get("name"))
        anchor = _figure_anchor(key)
        if anchor:
            out[anchor] = m
    return out


def _problem_localization_errors(body, manifest):
    """P0/P1/P2 visual defects must point to a marked screenshot.

    This closes the common failure mode where the report says "遮挡/错位"
    but the reader cannot tell where the issue is in the image.
    """
    errs = []
    anchor_map = _figure_anchor_to_manifest(manifest)
    in_defects = False
    candidates = []
    for line in (body or "").splitlines():
        stripped = line.strip()
        if re.match(r"^##\s+缺陷清单", stripped):
            in_defects = True
            continue
        if in_defects and stripped.startswith("## "):
            in_defects = False
        if not in_defects or not stripped:
            continue
        if re.match(r"^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?$", stripped):
            continue
        if stripped.startswith("|"):
            cells = _split_markdown_table_row(stripped)
            if not cells or all(c in {"", "---"} for c in cells):
                continue
            severity_match = DEFECT_SEVERITY_PAT.search(cells[0]) or DEFECT_SEVERITY_PAT.search(" ".join(cells))
            if not severity_match:
                continue
            severity = severity_match.group(1).upper()
            row_text = " ".join(cells)
        else:
            row_text = re.sub(r"^[-*+]\s+", "", stripped)
            row_text = re.sub(r"^\d+[.)]\s+", "", row_text)
            row_text = re.sub(r"^\*\*(P[0-2])\*\*", r"\1", row_text, flags=re.I)
            severity_match = DEFECT_SEVERITY_PAT.search(row_text)
            if not severity_match:
                continue
            severity = severity_match.group(1).upper()
        candidates.append((severity, row_text))
    for severity, row_text in candidates:
        if severity not in {"P0", "P1", "P2"}:
            continue
        if COVERAGE_GAP_PAT.search(row_text):
            continue
        if not VISUAL_PROBLEM_PAT.search(row_text):
            continue
        anchors = re.findall(r"#(fig-[a-z0-9-]+)", row_text, re.I)
        for img_name in re.findall(r"\{\{IMG:([^}]+)\}\}", row_text):
            anchor = _figure_anchor(_figure_key(img_name))
            if anchor:
                anchors.append(anchor)
        if not anchors:
            refs = re.findall(r"图\s*([0-9]+[a-zA-Z]?)", row_text)
            for ref in refs:
                matches = [
                    _figure_anchor(_figure_key(m.get("name")))
                    for m in manifest or []
                    if (m.get("name") or "").lower().startswith(ref.lower())
                ]
                anchors.extend(a for a in matches if a)
        if not anchors:
            errs.append(
                f"[问题定位] {severity} 视觉缺陷没有链接到截图锚点。"
                f"缺陷行必须写成 [图XX](#fig-完整截图名), 并在图内框出问题：{row_text[:120]}"
            )
            continue
        for anchor in anchors:
            shot = anchor_map.get(anchor)
            if not shot:
                errs.append(f"[问题定位] 缺陷行引用 {anchor}，但 manifest 中找不到对应截图：{row_text[:120]}")
                continue
            if shot.get("annotated") is not True:
                errs.append(
                    f"[问题定位] {severity} 视觉缺陷引用的截图未记录为已标注：{shot.get('name') or anchor}。"
                    f"必须用 box/stepShot/stepClick 在图内框出具体问题, 不能只在文字里说：{row_text[:120]}"
                )
    return errs


def _row_has_positive_result(line):
    return any(c.strip().lower() in CDS_AGENT_POSITIVE_RESULT_CELLS for c in _split_markdown_table_row(line))


def _cds_agent_substitution_hits(body):
    """Detect rows that use CDS Agent as proof for CDS platform assertions."""
    hits = []
    for line in (body or "").splitlines():
        ls = line.strip()
        if not ls.startswith("|"):
            continue
        platform_probe = CDS_AGENT_EXPLICIT_BOUNDARY_PAT.sub("", ls)
        if not CDS_PLATFORM_PAT.search(platform_probe) or not CDS_AGENT_PAT.search(ls):
            continue
        has_positive_result = _row_has_positive_result(ls)
        # Failure/irrelevance rows are valid audit evidence: the gate should reject
        # substituted proof, not block reports from documenting that substitution failed.
        if not has_positive_result and CDS_AGENT_EXPLICIT_BOUNDARY_PAT.search(ls):
            continue
        if not has_positive_result and CDS_AGENT_BOUNDARY_NEGATED_PAT.search(ls):
            continue
        # Rows explicitly scoped to CDS Agent are allowed; mixed platform rows are not.
        if CDS_AGENT_ALLOWED_PAT.search(ls) and not re.search(
            r"(CDS\s*(?:平台|预览|部署|报告|验收中心|分支|branch|网络|路由|proxy|"
            r"extra-services|self-update|scheduler|smoke)|cdscli|branch status)",
            ls,
            re.I,
        ):
            continue
        hits.append(ls[:160])
    return hits


def _coverage_ledger_errors(body):
    has_not_run = bool(
        re.search(r"\bnot-run\b", body, re.I)
        or re.search(r"未执行\s*(?:[:：为共计]?\s*)[1-9]\d*", body)
        or re.search(r"判定性质\s*\|\s*覆盖不足", body)
    )
    if not has_not_run:
        return []
    ledger = _section_text(body, "执行覆盖账本")
    if not ledger:
        return [
            "[覆盖透明度] 报告存在未执行项或判定为覆盖不足，但缺「执行覆盖账本」；"
            "必须逐环境列计划/已执行/通过/失败/未执行，并给每项补跑路径"
        ]
    errors = []
    for field in ("计划", "已执行", "通过", "失败", "未执行", "阻塞类别", "直接执行路径", "关闭条件"):
        if field not in ledger:
            errors.append(f"[覆盖透明度] 「执行覆盖账本」缺「{field}」字段")
    return errors


def validate_inputs(a, body, manifest, cfg=None):
    """返回拒收原因列表（空 = 通过准入）。结构层校验，语义层(Verdict 一致性)由人/工具把关。"""
    errs = []
    t = (a.target or "").strip()
    if len(t) < 4 or t.lower() in JUNK_TARGETS:
        errs.append(f"[目标] 无意义或太短：{a.target!r}（需 ≥4 字且非占位垃圾）")
    if a.tier not in TIER_MIN_SHOTS:
        errs.append(f"[档位] 非法：{a.tier}（应为 L0/L1/L2）")
    if a.verdict not in {"pass", "conditional", "fail"}:
        errs.append(f"[Verdict] 非法：{a.verdict}（应为 pass/conditional/fail）")
    report_version = (getattr(a, "report_version", "") or "v0.9").strip()
    if not re.fullmatch(r"v\d+\.\d+", report_version):
        errs.append(
            f"[报告版本] 非法：{report_version!r}（应为 v<主版本>.<次版本>，且只能人工显式改版）"
        )
    need = TIER_MIN_SHOTS.get(a.tier, 3)
    if len(manifest) < need:
        errs.append(f"[证据] 截图数 {len(manifest)} < {a.tier} 下限 {need}")
    errs.extend(_manifest_figure_errors(manifest))
    errs.extend(_duplicate_evidence_errors(manifest))
    errs.extend(_mobile_acceptance_errors(a.tier, body, manifest))
    daily_acceptance_claim = _declares_daily_acceptance(a.target, body)
    deep_daily_claim = _declares_deep_daily_acceptance(a.target, body)
    complex_acceptance_claim = _declares_complex_acceptance(a.target, body)
    if deep_daily_claim and len(manifest) < DEEP_DAILY_MIN_SHOTS:
        errs.append(
            f"[深度门禁] 每日/昨日报告声称深度验收，但截图数 {len(manifest)} < "
            f"{DEEP_DAILY_MIN_SHOTS}。少量入口图只能标为「广度冒烟」，不得冒充深度验收"
        )
    errs.extend(artifact_path_errors(manifest, cfg))
    for m in manifest:
        p = m.get("path", "")
        if not os.path.isfile(p) or os.path.getsize(p) < 1024:
            errs.append(f"[证据] 截图缺失/过小(<1KB)：{m.get('name', p)}")
        cap = (m.get("caption") or "").strip()
        nm = (m.get("name") or "").strip()
        if not cap:
            errs.append(f"[证据] 截图无 caption：{m.get('name', p)}")
        elif cap == nm or len(cap) < 6:
            # 落实 SKILL「取证选材与标注」§B：caption 必须写清"验证了什么"，
            # 只写名字 / 过短（如「首页截图」「AI 大事」）一律拒收，不能蒙混成合规证据。
            errs.append(f"[证据] caption 太弱（只写名字/过短，需写清验证点）：{m.get('name', p)} -> {cap!r}")
        # v2.2: harness 在截图前后做了就绪等待 + 内容校验，把 warning 写进 manifest；
        # 这里把 warning 提升为拒收硬条件，让"页面没加载完就拍"无法蒙混过关。
        errs.extend(_warning_evidence_errors(a.verdict, m))
        # §B2 标注硬门禁(2026-06-05)：指向性证据图截图瞬间必须有 box/circle 标记。
        # harness.shot() 自动探测页面上的 .__acc_box → 落进 manifest 的 annotated 字段。
        # `is False` 而非 falsy：老 manifest 无此字段(None)→不追溯拒收；只有新 harness 明确记为
        # 未标注(False)且非 overview 才拒收。根治"证据是没标注的裸页面、读者看到一个单独页面就懵逼"
        # (用户 2026-06-05：技能这么多次给没标注的截图)。整体观感图调用方传 overview=true 豁免。
        if m.get("annotated") is False and not m.get("overview"):
            errs.append(f"[证据·未标注] 没画框/圈，读者不知道看哪：{m.get('name', p)}。"
                        f"指向单个按钮/输入框用圈(stepClick / box(...,{{shape:'circle'}}))、"
                        f"框一片区域/差异用方框(stepShot(...,highlight))；纯整体观感图传 {{overview:true}} 豁免")
    for kw, label in [("Verdict", "Verdict 行"), ("用例", "验收用例段"), ("缺陷", "缺陷清单段")]:
        if kw not in body:
            errs.append(f"[结构] 报告缺{label}")
    # v2.1 强制：需求一一对应表（避免"用户提了 10 条只对应 6 条"的茫然，详见 standard-v2.md §6.4）
    if "需求一一对应表" not in body:
        errs.append("[结构] 报告缺「需求一一对应表」标题（v2.1 强制，详见 standard-v2.md §6.4）")
    if complex_acceptance_claim:
        if "改动断言到证据表" not in body:
            errs.append("[结构] 复杂验收缺「改动断言到证据表」标题：必须把 PR/commit 的改动断言连到真实操作/API/状态证据，不能用同模块邻近页面顶替")
        for kw in ("改动断言", "必要证明", "实际证据", "关联性"):
            if kw not in body:
                errs.append(f"[结构] 复杂验收缺「{kw}」字段：无法判断提交信息与截图/接口证据是否相关")
        if "页面优先证据分层" not in body:
            errs.append("[结构] 复杂验收缺「页面优先证据分层」标题：用户可感知改动必须先说明页面反馈，再用 API/日志/状态作内部佐证")
        for kw in ("用户可见页面", "页面证据", "内部佐证"):
            if kw not in body:
                errs.append(f"[结构] 复杂验收缺「{kw}」字段：无法判断报告是否把页面反馈放在内部数据之前")
        for section in ("改动断言表", "影响面矩阵", "融合测试设计", "证明力矩阵", "覆盖缺口"):
            if section not in body:
                errs.append(f"[结构] 复杂验收缺「{section}」：必须先完成验收测试设计，再进入视觉截图和归档")
    errs.extend(_coverage_ledger_errors(body))
    errs.extend(_blocking_verdict_errors(a.verdict, body))
    errs.extend(_supervisor_report_errors(a.target, body, manifest))
    if daily_acceptance_claim:
        errs.extend(_daily_conclusion_contract_errors(a.verdict, body))
        for section in DAILY_REQUIRED_SECTIONS:
            if section not in body:
                errs.append(f"[结构] 每日/昨日报告缺「{section}」：每日自动验收必须能说明范围、标准、未发布状态、截图回读和重试事实")
        if not re.search(r"(计划证据数|计划截图数|planned evidence|planned screenshots)", body, re.I):
            errs.append("[结构] 每日/昨日报告缺计划证据数：无法判断深度预算是否覆盖变更规模")
        if not re.search(r"(实际证据数|实际截图数|actual evidence|actual screenshots)", body, re.I):
            errs.append("[结构] 每日/昨日报告缺实际证据数：无法判断报告是否按预算执行")
        if deep_daily_claim and not re.search(r"(负面|边界|失败路径|negative|boundary)", body, re.I):
            errs.append("[深度门禁] 深度每日验收缺负面/边界路径说明：不能只用 happy path 声称深度通过")
        thin_hits = _thin_table_cells(body, (
            "PR/commit 到结果映射",
            "改动断言到证据表",
            "改动断言表",
            "页面优先证据分层",
            "覆盖矩阵",
            "覆盖缺口",
            "缺陷清单",
            "截图回读检查",
        ))
        if thin_hits:
            errs.append("[内容充裕] 每日/昨日报告关键表格含空泛占位单元（同上/见上文/略/按常规/TBD 等），会遮盖遗漏。示例：" + " | ".join(thin_hits[:3]))
    cds_agent_hits = _cds_agent_substitution_hits(body)
    if cds_agent_hits:
        errs.append(
            "[证据错配] CDS 平台改动不能用 CDS Agent 页面作为通过证据；请拆分 CDS 平台与 CDS Agent 行，"
            "或补 cdscli/API/deploy/smoke/reports/preview routing 等平台证据。示例："
            + " | ".join(cds_agent_hits[:3])
        )
    errs.extend(_problem_localization_errors(body, manifest))
    if "{{EVIDENCE}}" not in body and "{{IMG:" not in body:
        errs.append("[结构] 报告缺截图占位：{{EVIDENCE}}（集中证据段）或 {{IMG:<name>}}（ZZ 逐步配图）至少要有一种")
    if PLACEHOLDER_PAT.search(body):
        errs.append("[半成品] 报告含未替换模板占位（{xxx} / 裸 {{）")
    for kw in ("TODO", "待填", "待补"):
        if kw in body:
            errs.append(f"[半成品] 报告含未完成标记：{kw}")

    # ── v2.3 证据链连线（2026-06-10，用户指出「问题原因和结果截图完全不同/有些完全没有连线」后新增）──
    # 1) 正文 {{IMG:name}} 必须能连回 manifest（防图文脱节）
    # 2) 「验收用例」表里状态为 pass 的行，证据列必须引用真实截图（「图XX」且 manifest 有以 XX 开头的图）；
    #    「文字记录 / 无 / N.A.」一律拒收——没有图的断言不允许进 pass 报告。
    mani_names = [(m.get("name") or "").strip() for m in manifest]
    for ph in re.findall(r"\{\{IMG:([^}]+)\}\}", body):
        if ph.strip() not in mani_names:
            errs.append(f"[断链] 正文引用 {{{{IMG:{ph.strip()}}}}} 不在 manifest（图文脱节）")
    in_case_table = False
    for line in body.splitlines():
        ls = line.strip()
        if ls.startswith("#"):
            in_case_table = "验收用例" in ls
            continue
        if not in_case_table or not ls.startswith("|"):
            continue
        cells = [c.strip() for c in ls.strip("|").split("|")]
        if len(cells) < 3 or not any(c.lower() == "pass" for c in cells):
            continue  # 表头/分隔行/非 pass 行不查
        evidence = cells[-1]
        if re.fullmatch(r"(文字记录|文字断言|日志|无|—|-{1,3}|N/?\.?A\.?)?", evidence, re.I):
            errs.append(f"[断链] pass 用例无图证据（证据列={evidence!r}），无图断言不得 pass：{ls[:70]}")
            continue
        refs = re.findall(r"图\s*([0-9]+[a-zA-Z]?)", evidence)
        if not refs:
            errs.append(f"[断链] pass 用例证据列未引用截图（需「图XX」连到 manifest）：{ls[:70]}")
        else:
            for r0 in refs:
                if not any(n.lower().startswith(r0.lower()) for n in mani_names):
                    errs.append(f"[断链] pass 用例引用「图{r0}」但 manifest 无以 {r0} 开头的截图：{ls[:70]}")

    # ── v2.4 诉求连线（2026-06-10 第二波：用户在证据板上发现「诉求 3 由 0 张证据证明（无连线）」）──
    # 「需求一一对应表」里状态为已落地/已实现/完成/pass 的行，最后一列必须连到证据：
    # 引用「图XX」（manifest 有对应图）或「用例N」（用例行自身已被 v2.3 强制连图）。
    # 没连线的"已落地"诉求 = 无证声称，整份报告拒收。
    in_req_table = False
    for line in body.splitlines():
        ls = line.strip()
        if ls.startswith("#"):
            in_req_table = "需求一一对应" in ls
            continue
        if not in_req_table or not ls.startswith("|"):
            continue
        cells = [c.strip() for c in ls.strip("|").split("|")]
        if len(cells) < 3:
            continue
        if not any(re.fullmatch(r"(已落地|已实现|已完成|完成|pass|done)", c, re.I) for c in cells):
            continue  # 表头/分隔行/未落地行不查（未做的诉求本来就没有图）
        tail = cells[-1]
        img_refs = re.findall(r"图\s*([0-9]+[a-zA-Z]?)", tail)
        case_refs = re.findall(r"用例\s*[0-9]+", tail)
        if not img_refs and not case_refs:
            # #809：明确引用「同上第N条」= 复用前面某条已连图证据，不算 0 证据断链，豁免拒收。
            # 注意仅豁免带序号的「同上第N条」；裸「同上」不在此豁免（由 THIN_CELL_PAT 判占位）。
            if DITTO_REF_PAT.search(tail):
                continue
            errs.append(f"[断链] 已落地诉求 0 证据连线（需引用「图XX」或「用例N」）：{ls[:70]}")
            continue
        for r0 in img_refs:
            if not any(n.lower().startswith(r0.lower()) for n in mani_names):
                errs.append(f"[断链] 诉求引用「图{r0}」但 manifest 无以 {r0} 开头的截图：{ls[:70]}")

    # ── v2.5 验收地址 + 步骤式证据（2026-06-11 用户指出：报告无标的物地址无法跳转；
    #    集中 {{EVIDENCE}} 在证据板渲染成「没有可解析的证据步骤」）──
    if "验收地址" not in body or "http" not in body:
        errs.append("[结构] 报告缺「验收地址」段（被验收功能页的可点击深链 + 分支/commit）——读者必须能从报告一键跳到标的物")
    # 步骤式证据门禁按档位缩放：与 TIER_MIN_SHOTS 一致，L0 轻量验收不应被
    #「>=3 步骤」硬卡（Bugbot：L0 只要 1 图却被 3 步骤门拒）。下限 = min(档位截图下限, 3)。
    step_floor = min(TIER_MIN_SHOTS.get(a.tier, 3), 3)
    step_heads = re.findall(r"^## 步骤\s*\d+", body, re.M)
    img_count = len(re.findall(r"\{\{IMG:", body))
    if len(step_heads) < step_floor or img_count < step_floor:
        errs.append(f"[结构] 证据必须步骤式：{a.tier} 档需 >={step_floor} 个「## 步骤 N」段且逐段 {{{{IMG:}}}} 配图（当前步骤={len(step_heads)} 配图={img_count}）。"
                    "证据板按步骤解析，集中 {{EVIDENCE}} 会渲染成『没有可解析的证据步骤』")
    return errs


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    ap.add_argument("--target", required=True)
    ap.add_argument(
        "--report-kind",
        default="",
        choices=REPORT_KINDS,
        help="标题固定前缀；缺省按目标语义推断，建议复杂验收显式传入",
    )
    ap.add_argument("--title-focus", default="", help="标题重点对象；缺省使用 --feature 或 --target")
    ap.add_argument(
        "--report-date",
        default=None,
        type=_validate_report_date,
        help="标题目标日期，格式 YYYY-MM-DD；缺省从 --target 提取或使用当天",
    )
    ap.add_argument("--module", default="", help="模块（命名第2段，如 网页托管 / 知识库）")
    ap.add_argument("--feature", default="", help="功能（命名第3段，如 SaaS空间模型；缺省用 --target）")
    ap.add_argument("--type", default="", help="操作方式（命名第4段，如 新增功能 / 优化 / 修复）")
    ap.add_argument("--folder-path", default="", help="归档文件夹路径（'/'分隔可嵌套，如 每日验收/2026-07）。缺省依次回退 config.report.cdsFolder、--module（按模块自动归类）；三者都空才落项目根")
    ap.add_argument("--verdict", default="pass")
    ap.add_argument("--tier", default="L1")
    ap.add_argument("--report-md", required=True, help="正文 md（速览卡+九段，{{EVIDENCE}} 占位）")
    ap.add_argument("--manifest", required=True, help="截图清单 json：[{name,caption,path}]")
    ap.add_argument("--video", help="向 HTML 报告附上实走录屏（MP4/WebM，最多 5 MiB；缺省自动探测 manifest 同目录录屏）")
    ap.add_argument("--video-note", default="", help="录屏范围和去静止精简说明")
    ap.add_argument("--no-video", action="store_true", help="显式跳过实走录屏嵌入并展示关键帧降级说明")
    ap.add_argument("--video-fallback-note", default="", help="无录屏或环境不支持转码时的轻量降级提示语")
    ap.add_argument("--branch", default="")
    ap.add_argument("--commit", default="")
    ap.add_argument("--pr", type=int, default=None, help="关联 PR 编号（E1 部署上下文，便于 E4 回写）")
    ap.add_argument(
        "--report-version",
        default="v0.9",
        help="验收档案版本号；默认 v0.9。只接受显式人工改版，不根据 Verdict 自动升级",
    )
    ap.add_argument("--force", action="store_true", help="越过准入校验（仅在确知合理时用，会打印告警）")
    ap.add_argument(
        "--local-diagnostic",
        action="store_true",
        help="显式生成仓库外本地诊断草稿；要求 report.mode=local，产物不得交付或标记验收完成",
    )
    ap.add_argument("--task-id", default="", help="绑定 CDS 设计验收结构化任务 AcceptanceTask ID")
    ap.add_argument("--design", default="", help="绑定 CDS 设计稿编号 (DSN-*)，配合 --run 自动解析 taskId")
    ap.add_argument("--run", default="", help="设计验收轮次编号 (RUN-*)，与 --design 一起使用")
    ap.add_argument("--cds-cli", default="", help="cdscli.py 路径（缺省按仓库相对路径自动定位）")
    ap.add_argument("--design-agent", default="create-visual-test-to-kb", help="领取设计验收任务租约的智能体名称")
    ap.add_argument("--observations", default="", help="可选：按 caseId/assertionId 提供实测 text/value 的 JSON 文件")
    ap.add_argument("--skip-design-backfill", action="store_true", help="跳过逐项 acceptance result 回填（仅绑定报告）")
    ap.add_argument("--skip-design-bind", action="store_true", help="跳过报告绑定到任务（仅回填与建报告）")
    ap.add_argument("--defer-bind", action="store_true", help="将 bind-report 推迟到 verify-open.mjs 线上核验通过后执行")
    a = ap.parse_args()
    a.report_date = a.report_date or ""

    if a.run and not (a.design or a.task_id):
        ap.error("--run 需要与 --design 一起传入")

    with open(a.config, encoding="utf-8") as _cfg_fp:
        cfg = json.load(_cfg_fp)
    # 验收完成态只有 CDS 在线报告。local / doc-store 不能通过正式归档入口，
    # 否则调用方可能把本地草稿或旧知识库条目误记为已完成验收。
    mode = cfg.get("report", {}).get("mode", "cds")
    try:
        execution_mode = resolve_report_execution_mode(mode, a.local_diagnostic)
    except ValueError as error:
        raise SystemExit(str(error)) from error
    if (a.task_id or a.design) and execution_mode != "cds":
        raise SystemExit("[归档拒绝] --task-id / --design 设计验收绑定只支持 report.mode=cds。")
    active_fmt = report_format(cfg, "local" if execution_mode == "local" else "cds")
    try:
        video_src, resolved_video_note, video_chapters, video_fallback_note = resolve_visual_video_bundle(
            a, a.manifest, execution_mode, active_fmt
        )
        video_scene_switches = resolve_visual_scene_switches(a, a.manifest)
        video_subtitles = resolve_visual_subtitles(a, a.manifest)
        video_speed_segments = resolve_visual_speed_segments(a, a.manifest)
        video_degradations = resolve_visual_degradations(a, a.manifest) if video_src else []
        if video_src:
            check_walkthrough_verdict(a.verdict, video_subtitles)
    except (OSError, ValueError) as error:
        ap.error(str(error))
    now = datetime.datetime.now().astimezone()
    dt = now.strftime(cfg["report"].get("datetimeFormat", "%Y-%m-%d %H:%M:%S %Z%z"))
    verdict_cn = {"pass": "通过", "conditional": "原则性通过", "fail": "不通过"}.get(a.verdict, a.verdict)
    body = ensure_report_time(open(a.report_md, encoding="utf-8").read().lstrip(), dt)
    title, a.report_kind, a.report_date = build_report_title(a, cfg, now, body)
    # 项目由 projectId、状态由 verdict、操作方式与档位由 metadata/tags 表达，不再挤占标题。
    tags = [t for t in [verdict_cn, a.report_kind, a.type, a.tier] if (t or "").strip()]
    report_id = f"acc-{cfg['project']}-{now.strftime('%Y%m%d%H%M')}-{slugify(a.target)}"
    with open(a.manifest, encoding="utf-8") as _mani_fp:
        manifest = json.load(_mani_fp)

    # 准入校验：不达标直接拒收，不写库（--force 越权但告警）
    errs = validate_inputs(a, body, manifest, cfg)
    errs.extend(video_degradation_errors(video_degradations))
    if errs:
        head = "准入校验未通过，已拒收（输入不对，输出不可能对）：" if not a.force else "准入校验未通过，但 --force 强行继续："
        print(head)
        for e in errs:
            print("  - " + e)
        if not a.force:
            import sys as _sys; _sys.exit(2)
        setattr(a, "_preflight_force_bypassed", True)

    preview = (cfg.get("previewUrlOverride") or "").strip()

    design_ctx = None
    cds_runner = None
    observations = None
    if getattr(a, "observations", ""):
        observations = json.load(open(a.observations, encoding="utf-8"))

    try:
        if execution_mode == "local":
            run_local(
                cfg,
                a,
                title,
                report_id,
                body,
                manifest,
                now,
                tags,
                video_src=video_src,
                video_note=resolved_video_note,
                video_chapters=video_chapters,
                video_fallback_note=video_fallback_note,
                video_scene_switches=video_scene_switches,
                video_subtitles=video_subtitles,
                video_speed_segments=video_speed_segments,
            )
            return
        if a.task_id or a.design:
            cds_runner = _cds_task_runner(a.cds_cli)
            need_lease = not (a.skip_design_backfill and (a.skip_design_bind or a.defer_bind))
            design_ctx = _design_bridge.resolve_task_context(
                cds_runner,
                task_id=a.task_id,
                expected_project=_cds_resolve_project(cfg) or "",
                design_id=a.design,
                run_id=a.run,
                expected_commit=(a.commit or "").strip(),
                agent=a.design_agent,
                claim=need_lease,
                require_unbound=not a.skip_design_bind,
            )
            if not (a.commit or "").strip() and design_ctx.get("commit"):
                a.commit = design_ctx["commit"]
            existing_report = (design_ctx.get("task") or {}).get("report")
            if existing_report and existing_report.get("id") and not a.skip_design_bind:
                raise _design_bridge.DesignAcceptanceError(
                    "report_conflict", f"设计验收任务 {design_ctx['taskId']} 已绑定不可变报告 {existing_report['id']}，不能重复绑定。"
                )
        run_cds(
            cfg,
            a,
            title,
            report_id,
            body,
            manifest,
            now,
            tags,
            video_src=video_src,
            video_note=resolved_video_note,
            video_chapters=video_chapters,
            video_fallback_note=video_fallback_note,
            video_scene_switches=video_scene_switches,
            video_subtitles=video_subtitles,
            video_speed_segments=video_speed_segments,
            design_ctx=design_ctx,
            cds_runner=cds_runner,
            observations=observations,
        )
    except Exception as e:
        import sys as _sys
        if design_ctx and design_ctx.get("archivedReportId"):
            tid, rid = design_ctx["taskId"], design_ctx["archivedReportId"]
            print(f"\n[任务状态待核对] 报告 {rid} 已归档。请回读任务 {tid}，保留已绑定的报告。")
            print("  原因：" + str(e)[:300])
            print(f"  若确认仍需关联，请用 cdscli report deeplink {rid} 取得回执，交给 verify-open.mjs --receipt <回执文件> --task-id {tid} 核验，勿重复归档。")
            _sys.exit(3)
        if design_ctx and not design_ctx.get("leaseReused"):
            _safe_release_lease(cds_runner, design_ctx)
        if isinstance(e, _design_bridge.DesignAcceptanceError):
            print(f"\n[验收任务待核对] {e.message[:300]}")
            _sys.exit(3)
        print("\n[归档失败] 写库未完成（常见原因：预览环境 524 / 容器重启 / API 不可达）。")
        print("  原因：" + str(e)[:300])
        print("  报告正文与截图已就绪；待预览环境稳定后用同样命令重跑即可（生成新 report_id）。")
        _sys.exit(3)


if __name__ == "__main__":
    main()
