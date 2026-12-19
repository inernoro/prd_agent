#!/usr/bin/env python3
"""想法项目门禁检查：判断一个「想法仓库」现在处在哪一期、离下一道门还差什么。

只用标准库。本地会话和 CDS 服务端跑同一份判据，以 CDS 的结果为准。
判据只认文件里写了什么，不认谁说「做完了」：

  base     每次推送都跑：写入范围、原料不动、上限、纠偏指令已回报、范围冻结、构建
  start    立项门：一页纸五项有内容、不做什么至少一条、本版那件事写清成功标志与出错表现、选定方向
  iterate  开工门：页面清单与原型路由一一对应、每页服务已登记的事、每样数据有示例和假数据、规则可判对错

需要 CDS 才能判的项（冒烟 / 流程 / 视觉验收、画板是否存在、人工确认）报告为「待 CDS」，
不算通过也不算失败。

用法：
  python3 idea_check.py                       # 按 idea/idea.json 里的阶段选门
  python3 idea_check.py --gate start          # 指定门
  python3 idea_check.py --gate all --json     # 全部检查，输出 JSON
  python3 idea_check.py --build               # 额外构建 prototype/

退出码：0 = 没有未过项；1 = 有未过项；2 = 用法或环境错误。
"""

from __future__ import annotations

import argparse
import fnmatch
import json
import re
import shutil
import subprocess
import sys
from dataclasses import asdict, dataclass, field
from pathlib import Path

DRAFT_MARK = "草稿，待确认"

IDEA_FILES = {
    "brief": "idea/01-brief.md",
    "jobs": "idea/02-jobs.md",
    "pages": "idea/03-pages.md",
    "data": "idea/04-data.md",
    "later": "idea/05-later.md",
}
STATE_FILE = "idea/idea.json"
MATERIALS_DIR = "idea/materials"
ROUTES_FILE = "prototype/src/routes.ts"
MOCK_DIR = "prototype/src/mock"

# 想法仓库里允许出现的文件。其余一律算越界：知识库式的文章堆、
# 平行的「方案 v2」目录、散落的页面草稿，都在这里被挡住。
ALLOWED_PATHS = [
    "AGENTS.md",
    "CLAUDE.md",
    "README.md",
    ".gitignore",
    ".gitattributes",
    "idea/01-brief.md",
    "idea/02-jobs.md",
    "idea/03-pages.md",
    "idea/04-data.md",
    "idea/05-later.md",
    "idea/idea.json",
    "idea/materials/*",
    "idea/drafts/*",
    "prototype/*",
    ".agents/*",
    ".claude/*",
    ".codex/*",
    ".cds/*",
]

# 一页纸的五项（按关键词认标题，措辞小改不影响判定）和「选定方向」。
BRIEF_ITEMS = [
    ("给谁用", "给谁用"),
    ("现在哪里难受", "难受"),
    ("成功的样子", "成功"),
    ("不做什么", "不做"),
    ("像什么", "像什么"),
]
DIRECTION_KEY = "选定方向"
BRIEF_ITEM_MAX_LINES = 3
MAX_JOBS = 3
CURRENT_JOBS = 1
MAX_BUSINESS_PAGES = 6
# 起步模板自带的页面：不进 03-pages.md，不计入上限，路由的 job 写 null。
TEMPLATE_PAGES = {"登录", "首页", "首页框架", "设置", "空状态", "出错页"}
# 冻结范围期间只读的文件。
FROZEN_FILES = [IDEA_FILES["brief"], IDEA_FILES["jobs"]]

PHASES = {
    "start": "开始期",
    "iterate": "迭代期",
    "launch": "上线期",
    "live": "已上线",
    "paused": "暂停",
}

RULE_RE = re.compile(r"^R\d+\s*当.+时[，,].+")
JOB_ID_RE = re.compile(r"^J\d+$")
BOARD_RE = re.compile(r"BRD-[A-Za-z0-9-]+")
MOCK_MARK_RE = re.compile(r"^\s*//\s*(?:数据|实体)\s*[:：]\s*(\S+)", re.M)
ROUTE_OBJ_RE = re.compile(r"\{[^{}]*\bpath\s*:\s*['\"]([^'\"]+)['\"][^{}]*\}", re.S)
ROUTE_TITLE_RE = re.compile(r"\btitle\s*:\s*['\"]([^'\"]*)['\"]")
ROUTE_JOB_RE = re.compile(r"\bjob\s*:\s*(?:['\"]([^'\"]*)['\"]|null)")
COMMENT_RE = re.compile(r"<!--.*?-->", re.S)
BLANKS = {"", "-", "—", "–", "无", "待定", "TBD", "TODO", "...", "…"}


@dataclass
class Item:
    id: str
    gate: str
    title: str
    status: str  # pass / fail / pending / skip
    detail: str = ""


@dataclass
class Report:
    root: str
    phase: str
    gates: list[str]
    items: list[Item] = field(default_factory=list)
    # 开工门要由 CDS 核对的业务页面（03-pages.md 的「页面」列），CDS 据此检查每页是否已推到想法画板。
    pages: list[str] = field(default_factory=list)

    def add(self, gate: str, id_: str, title: str, ok: bool, detail: str = "") -> None:
        self.items.append(Item(id_, gate, title, "pass" if ok else "fail", "" if ok else detail))

    def note(self, gate: str, id_: str, title: str, status: str, detail: str) -> None:
        self.items.append(Item(id_, gate, title, status, detail))

    @property
    def passed(self) -> int:
        return sum(1 for i in self.items if i.status == "pass")

    @property
    def failed(self) -> int:
        return sum(1 for i in self.items if i.status == "fail")

    def next_step(self) -> str:
        for item in self.items:
            if item.status == "fail":
                return f"{item.title}：{item.detail}" if item.detail else item.title
        if any(i.status == "pending" for i in self.items):
            return "本地检查全部通过，可以在 CDS 申请过门；剩余项由 CDS 和人工判定"
        return "本地检查全部通过"

    def to_dict(self) -> dict:
        return {
            "root": self.root,
            "phase": self.phase,
            "phaseName": PHASES.get(self.phase, self.phase),
            "gates": self.gates,
            "score": {"passed": self.passed, "total": self.passed + self.failed},
            "ok": self.failed == 0,
            "next": self.next_step(),
            "items": [asdict(i) for i in self.items],
            "pages": self.pages,
        }


# ---------- 读取 ----------


def read_text(root: Path, rel: str) -> str | None:
    p = root / rel
    if not p.is_file():
        return None
    return p.read_text(encoding="utf-8", errors="replace")


def strip_comments(text: str) -> str:
    return COMMENT_RE.sub("", text)


def sections(text: str) -> dict[str, str]:
    """按二级标题切段，提示性注释不算正文。"""
    result: dict[str, str] = {}
    current: str | None = None
    buf: list[str] = []
    for line in strip_comments(text).splitlines():
        m = re.match(r"^##\s+(.+?)\s*$", line)
        if m:
            if current is not None:
                result[current] = "\n".join(buf).strip()
            current, buf = m.group(1), []
        elif current is not None:
            buf.append(line)
    if current is not None:
        result[current] = "\n".join(buf).strip()
    return result


def find_section(secs: dict[str, str], keyword: str) -> str | None:
    for title, body in secs.items():
        if keyword in title:
            return body
    return None


def table_rows(text: str) -> list[dict[str, str]]:
    """解析文本里第一张 markdown 表格，返回每一行（表头 -> 单元格）。"""
    lines = [l.strip() for l in strip_comments(text).splitlines()]
    header: list[str] | None = None
    rows: list[dict[str, str]] = []
    for i, line in enumerate(lines):
        if header is None:
            nxt = lines[i + 1] if i + 1 < len(lines) else ""
            if line.startswith("|") and re.match(r"^\|?\s*:?-{3,}", nxt):
                header = split_row(line)
            continue
        if not line.startswith("|"):
            break
        cells = split_row(line)
        if all(re.fullmatch(r":?-{3,}:?", c) for c in cells if c) or not any(cells):
            continue
        rows.append({h: (cells[j] if j < len(cells) else "") for j, h in enumerate(header)})
    return rows


def split_row(line: str) -> list[str]:
    return [c.strip() for c in line.strip().strip("|").split("|")]


def col(row: dict[str, str], keyword: str) -> str:
    """按关键词取列，表头措辞小改（如「服务哪件事」「服务的任务」）都认。"""
    for k, v in row.items():
        if keyword in k:
            return v
    return ""


def is_blank(value: str) -> bool:
    return value.strip() in BLANKS


def content_lines(text: str) -> list[str]:
    return [l for l in text.splitlines() if not is_blank(re.sub(r"^\s*(?:[-*+]|\d+[.、)])\s*", "", l))]


def bullets(text: str) -> list[str]:
    out = []
    for line in text.splitlines():
        m = re.match(r"^\s*(?:[-*+]|\d+[.、)])\s+(.*)$", line)
        if m and not is_blank(m.group(1)):
            out.append(m.group(1).strip())
    return out


def split_refs(value: str) -> list[str]:
    return [v for v in re.split(r"[\s,，、/]+", value.strip()) if v and not is_blank(v)]


def load_state(root: Path) -> tuple[dict | None, str]:
    raw = read_text(root, STATE_FILE)
    if raw is None:
        return None, f"缺少 {STATE_FILE}"
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as e:
        return None, f"{STATE_FILE} 不是合法 JSON（第 {e.lineno} 行）"
    if not isinstance(data, dict):
        return None, f"{STATE_FILE} 顶层必须是对象"
    return data, ""


def git(root: Path, *args: str) -> tuple[int, str]:
    try:
        # core.quotepath=off：中文文件名原样输出，否则会被转义成 "\346..." 而匹配不上允许范围。
        proc = subprocess.run(["git", "-C", str(root), "-c", "core.quotepath=off", *args],
                              capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as e:
        return 1, str(e)
    return proc.returncode, proc.stdout


def git_paths(root: Path, *args: str) -> list[str]:
    """以 NUL 分隔读取路径列表：空格、引号、中文都原样返回，不经 git 的转义。"""
    code, out = git(root, args[0], "-z", *args[1:])  # -z 必须在 -- 之前，否则被当成路径
    if code != 0:
        return []
    return [p for p in out.split("\0") if p.strip()]


def jobs(root: Path) -> list[dict[str, str]]:
    rows = table_rows(read_text(root, IDEA_FILES["jobs"]) or "")
    return [r for r in rows if JOB_ID_RE.match(col(r, "编号"))]


def filled_jobs(rows: list[dict[str, str]]) -> list[dict[str, str]]:
    return [r for r in rows if not is_blank(col(r, "要办成的事"))]


def current_jobs(rows: list[dict[str, str]]) -> list[dict[str, str]]:
    return [r for r in rows if col(r, "本版").strip() == "是"]


def pages(root: Path) -> list[dict[str, str]]:
    rows = table_rows(read_text(root, IDEA_FILES["pages"]) or "")
    return [r for r in rows if not is_blank(col(r, "页面")) and col(r, "页面") not in TEMPLATE_PAGES]


def active_directives(state: dict | None) -> list[dict]:
    out = []
    for d in (state or {}).get("directives", []) or []:
        if isinstance(d, dict) and d.get("active", True):
            out.append(d)
    return out


# ---------- 基础检查 ----------


def check_base(root: Path, report: Report, state: dict | None, state_err: str, build: bool) -> None:
    g = "base"
    report.add(g, "base.state", "状态文件可读", state is not None, state_err)

    missing = [rel for rel in IDEA_FILES.values() if not (root / rel).is_file()]
    report.add(g, "base.files", "五份文件齐全", not missing, "缺少：" + "、".join(missing))

    phase = str((state or {}).get("phase", "start"))
    report.add(g, "base.active", "想法未暂停", phase != "paused",
               "流程负责人已暂停这个想法，恢复前不做任何改动")

    directives = active_directives(state)
    pending = [d for d in directives if not d.get("ackedAt")]
    report.add(g, "base.directives", "纠偏指令已执行并回报", not pending,
               "先执行并回报这些指令：" + "；".join(f"[{d.get('type', '指令')}] {d.get('text', '')}".strip() for d in pending))

    is_repo = git(root, "rev-parse", "--is-inside-work-tree")[1].strip() == "true"
    if not is_repo:
        for id_, title in (("base.scope", "写入范围"), ("base.materials", "原料不动")):
            report.add(g, id_, title, False, "不是 git 仓库，无法判定；先 git init 并提交一次")
    else:
        check_scope(root, report)
        check_materials(root, report)
        check_frozen(root, report, directives)

    check_limits(root, report)
    check_build(root, report, build)


def check_scope(root: Path, report: Report) -> None:
    files = sorted(set(git_paths(root, "ls-files")) | set(git_paths(root, "ls-files", "--others", "--exclude-standard")))
    outside = [f for f in files if not any(fnmatch.fnmatchcase(f, p) for p in ALLOWED_PATHS)]
    shown = "、".join(outside[:8]) + (f" 等 {len(outside)} 个" if len(outside) > 8 else "")
    report.add("base", "base.scope", "写入范围", not outside,
               f"这些文件不在允许范围内：{shown}。参考资料放进 {MATERIALS_DIR}/，"
               "产品结论写进五份文件，页面写进 prototype/")


def check_materials(root: Path, report: Report) -> None:
    changed: set[str] = {p.strip("\n") for p in git_paths(root, "log", "--no-renames", "--diff-filter=MD",
                                                       "--name-only", "--format=", "--", MATERIALS_DIR)}
    for entry in git_paths(root, "status", "--porcelain", "--no-renames", "--", MATERIALS_DIR):
        if len(entry) > 3 and ("M" in entry[:2] or "D" in entry[:2]):
            changed.add(entry[3:])
    report.add("base", "base.materials", "原料不动", not changed,
               "原料只能新增，不能修改或删除：" + "、".join(sorted(changed)[:8]))


def check_frozen(root: Path, report: Report, directives: list[dict]) -> None:
    frozen = [d for d in directives if d.get("type") == "冻结范围"]
    if not frozen:
        return
    problems = []
    for d in frozen:
        base = str(d.get("baseline", "")).strip()
        if not base:
            problems.append("冻结范围指令没有 baseline（冻结时的提交），无法判定")
            continue
        if git(root, "rev-parse", "--verify", "--quiet", base + "^{commit}")[0] != 0:
            problems.append(f"找不到冻结时的提交 {base}")
            continue
        touched = sorted(set(git_paths(root, "diff", "--name-only", base, "--", *FROZEN_FILES))
                         | set(git_paths(root, "ls-files", "--others", "--exclude-standard", "--", *FROZEN_FILES)))
        if touched:
            problems.append("范围已冻结，这些文件不能再改：" + "、".join(touched) + "；新想法写进 05-later.md")
    report.add("base", "base.frozen", "冻结范围未被突破", not problems, "；".join(problems))


def check_limits(root: Path, report: Report) -> None:
    over = []
    brief = read_text(root, IDEA_FILES["brief"])
    if brief is not None:
        secs = sections(brief)
        for name, key in BRIEF_ITEMS:
            body = find_section(secs, key)
            if body is not None and len(content_lines(body)) > BRIEF_ITEM_MAX_LINES:
                over.append(f"一页纸「{name}」超过 {BRIEF_ITEM_MAX_LINES} 行")
    rows = filled_jobs(jobs(root))
    if len(rows) > MAX_JOBS:
        over.append(f"要办成的事 {len(rows)} 件（上限 {MAX_JOBS}）")
    cur = current_jobs(rows)
    if len(cur) > CURRENT_JOBS:
        over.append(f"本版的事 {len(cur)} 件（上限 {CURRENT_JOBS} 件，其余改成「否」）")
    biz = pages(root)
    if len(biz) > MAX_BUSINESS_PAGES:
        over.append(f"业务页面 {len(biz)} 个（上限 {MAX_BUSINESS_PAGES}）")
    detail = "；".join(over) + ("。放不下的写进 05-later.md" if over else "")
    report.add("base", "base.limits", "上限", not over, detail)


def check_build(root: Path, report: Report, build: bool) -> None:
    proto = root / "prototype"
    title = "原型能构建"
    if not build:
        report.note("base", "base.build", title, "skip", "未加 --build，本次跳过")
        return
    if not (proto / "package.json").is_file():
        report.add("base", "base.build", title, False, "缺少 prototype/package.json")
        return
    tool = shutil.which("pnpm") or shutil.which("npm")
    if tool is None:
        report.add("base", "base.build", title, False, "本机没有 pnpm 或 npm")
        return
    try:
        proc = subprocess.run([tool, "run", "build"], cwd=proto, capture_output=True, text=True, timeout=900)
    except (OSError, subprocess.TimeoutExpired) as e:
        report.add("base", "base.build", title, False, f"构建没有跑完：{e}")
        return
    tail = " / ".join((proc.stdout + proc.stderr).strip().splitlines()[-5:])
    report.add("base", "base.build", title, proc.returncode == 0, "构建失败：" + tail)


# ---------- 立项门 ----------


def check_start(root: Path, report: Report, state: dict | None = None) -> None:
    g = "start"
    secs = sections(read_text(root, IDEA_FILES["brief"]) or "")
    empty = [name for name, key in BRIEF_ITEMS if not content_lines(find_section(secs, key) or "")]
    report.add(g, "start.brief", "一页纸五项都有内容", not empty, "这些项还是空的：" + "、".join(empty))

    not_doing = bullets(find_section(secs, "不做") or "")
    report.add(g, "start.not-doing", "不做什么至少一条", bool(not_doing), "在「第一版不做什么」里用列表至少写一条")

    cur = current_jobs(filled_jobs(jobs(root)))
    gaps = []
    for r in cur:
        jid = col(r, "编号")
        if is_blank(col(r, "办成的标志")):
            gaps.append(f"{jid} 没写办成的标志")
        if is_blank(col(r, "出错时")):
            gaps.append(f"{jid} 没写出错时用户看到什么")
    if len(cur) != 1:
        gaps.append(f"本版的事有 {len(cur)} 件，要恰好 1 件")
    report.add(g, "start.job", "本版那件事写清成功标志和出错表现", not gaps, "；".join(gaps))

    direction = find_section(secs, DIRECTION_KEY) or ""
    board = str((state or {}).get("board") or "").strip()
    if board:
        report.add(g, "start.direction", "选定方向已记录", board.upper() in direction.upper(),
                   f"在「选定方向」里写上想法画板编号 {board}、选了哪个方向（画框代号）、为什么")
    else:
        report.add(g, "start.direction", "选定方向已记录", bool(BOARD_RE.search(direction)),
                   "在「选定方向」里写上想法画板编号（BRD-…）、选了哪个方向、为什么")

    check_no_drafts(root, report, g)
    report.note(g, "start.board", "画板上有方向稿并已选定", "pending", "由 CDS 核对：想法画板上至少两个方向，并已选定一个")
    report.note(g, "start.owner", "老板确认立项", "pending", "在 CDS 立项门页面确认")
    report.note(g, "start.review", "流程负责人审查", "pending", "上线验收规定第二十一条，在 CDS 记录")


def check_no_drafts(root: Path, report: Report, gate: str) -> None:
    drafts = [rel for rel in IDEA_FILES.values() if DRAFT_MARK in strip_comments(read_text(root, rel) or "")]
    report.add(gate, f"{gate}.confirmed", "没有待确认的草稿", not drafts,
               f"这些文件还标着「{DRAFT_MARK}」，老板逐条确认后再去掉：" + "、".join(drafts))


# ---------- 开工门 ----------


def strip_ts_comments(text: str) -> str:
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.S)
    return re.sub(r"(^|[^:])//[^\n]*", r"\1", text)


def parse_routes(text: str) -> list[dict]:
    routes = []
    for m in ROUTE_OBJ_RE.finditer(strip_ts_comments(text)):
        obj = m.group(0)
        tm = ROUTE_TITLE_RE.search(obj)
        jm = ROUTE_JOB_RE.search(obj)
        routes.append({
            "path": m.group(1),
            "title": tm.group(1).strip() if tm else "",
            "job": (jm.group(1) or None) if jm else None,
        })
    return routes


def check_iterate(root: Path, report: Report) -> None:
    g = "iterate"
    job_ids = {col(r, "编号") for r in filled_jobs(jobs(root))}
    page_rows = pages(root)
    by_title = {col(r, "页面"): r for r in page_rows}
    report.pages = [t for t in by_title if t]
    cur = current_jobs(filled_jobs(jobs(root)))
    report.add(g, "iterate.job", "本版恰好一件事", len(cur) == 1, f"02-jobs.md 里本版的事有 {len(cur)} 件，要恰好 1 件")
    report.add(g, "iterate.pages", "页面清单不为空", bool(page_rows), "03-pages.md 还没有业务页面")

    bad = []
    for r in page_rows:
        refs = split_refs(col(r, "服务"))
        unknown = [x for x in refs if x not in job_ids]
        if not refs:
            bad.append(f"「{col(r, '页面')}」没写服务哪件事")
        elif unknown:
            bad.append(f"「{col(r, '页面')}」服务的 {'、'.join(unknown)} 在 02-jobs.md 里没有")
    report.add(g, "iterate.page-jobs", "每个页面服务一件已登记的事", not bad, "；".join(bad))

    routes_text = read_text(root, ROUTES_FILE)
    if routes_text is None:
        report.add(g, "iterate.routes", "原型路由与页面清单一一对应", False, f"缺少 {ROUTES_FILE}")
    else:
        problems = []
        seen = set()
        for r in parse_routes(routes_text):
            title = r["title"]
            if r["job"] is None and title in TEMPLATE_PAGES:
                continue
            row = by_title.get(title)
            if row is None:
                problems.append(f"孤儿页面「{title or r['path']}」：登记进 03-pages.md 或删掉")
                continue
            seen.add(title)
            want = split_refs(col(row, "服务"))
            if r["job"] not in want:
                problems.append(f"「{title}」路由的 job 是 {r['job'] or '空'}，清单里是 {'、'.join(want) or '空'}")
        for title in by_title:
            if title not in seen:
                problems.append(f"清单里的「{title}」在原型里没有路由")
        report.add(g, "iterate.routes", "原型路由与页面清单一一对应", not problems, "；".join(problems))

    secs = sections(read_text(root, IDEA_FILES["data"]) or "")
    things = [r for r in table_rows(find_section(secs, "数据") or "") if not is_blank(col(r, "东西"))]
    names = [col(r, "东西") for r in things]
    no_example = [col(r, "东西") for r in things if is_blank(col(r, "示例"))]
    marked: set[str] = set()
    mock = root / MOCK_DIR
    if mock.is_dir():
        for p in sorted(mock.rglob("*")):
            if p.is_file() and p.suffix in (".ts", ".tsx", ".js", ".json"):
                marked.update(MOCK_MARK_RE.findall(p.read_text(encoding="utf-8", errors="replace")))
    no_mock = [n for n in names if n not in marked]
    detail = []
    if not names:
        detail.append("04-data.md 的「数据」表还是空的")
    if no_example:
        detail.append("这些没填示例：" + "、".join(no_example))
    if no_mock:
        detail.append(f"这些在 {MOCK_DIR}/ 里找不到「// 数据: 名称」标记：" + "、".join(no_mock))
    report.add(g, "iterate.data", "每样数据都有示例和假数据", not detail, "；".join(detail))

    rules = bullets(find_section(secs, "业务规则") or "")
    vague = [r for r in rules if not RULE_RE.match(r)]
    if not rules:
        rule_detail = "「业务规则」至少写一条，格式：R1 当……时，……"
    else:
        rule_detail = "这些规则判断不了对错，改成「R编号 当……时，……」：" + "；".join(v[:30] for v in vague[:5])
    report.add(g, "iterate.rules", "业务规则能判断对错", bool(rules) and not vague, rule_detail)

    check_no_drafts(root, report, g)
    report.note(g, "iterate.drafts", "原型页面都已推到画板", "pending",
                "由 CDS 核对：构建原型后运行 cdscli idea draft --pages，每个页面本期都要推到想法画板")
    for id_, title in (("iterate.smoke", "冒烟：每个页面能打开"), ("iterate.flow", "流程：走通本版那件事"),
                       ("iterate.visual", "视觉：无截断、无横向滚动、深色可读")):
        report.note(g, id_, title, "pending", "推送后由 CDS 在预览上验收")
    report.note(g, "iterate.owner", "老板确认本版就是这样", "pending", "在 CDS 开工门页面确认")
    report.note(g, "iterate.review", "研发产品审查并估时", "pending", "上线验收规定第二十二条，在 CDS 记录")


def check_launch(report: Report) -> None:
    report.note("launch", "launch.policy", "上线门按上线验收规定执行", "pending",
                "底线项、五阶段审查记录、上线审查者批准，均在 CDS 记录")


# ---------- 入口 ----------


def gates_for(phase: str, requested: str | None) -> list[str]:
    if requested == "all":
        return ["base", "start", "iterate"]
    if requested:
        return ["base"] if requested == "base" else ["base", requested]
    return {
        "start": ["base", "start"],
        "iterate": ["base", "iterate"],
        "launch": ["base", "iterate", "launch"],
        "live": ["base", "iterate", "launch"],
    }.get(phase, ["base"])


def run(root: Path, gate: str | None = None, build: bool = False) -> Report:
    state, err = load_state(root)
    phase = str((state or {}).get("phase", "start"))
    report = Report(root=str(root), phase=phase, gates=gates_for(phase, gate))
    check_base(root, report, state, err, build)
    if "start" in report.gates:
        check_start(root, report, state)
    if "iterate" in report.gates:
        check_iterate(root, report)
    if "launch" in report.gates:
        check_launch(report)
    return report


MARK = {"pass": "通过", "fail": "未过", "pending": "待 CDS", "skip": "跳过"}


def render(report: Report) -> str:
    total = report.passed + report.failed
    lines = [f"所在期：{PHASES.get(report.phase, report.phase)}　检查：{' + '.join(report.gates)}　"
             f"得分：{report.passed}/{total}", ""]
    for item in report.items:
        line = f"[{MARK[item.status]}] {item.title}"
        if item.detail and item.status != "pass":
            line += f"：{item.detail}"
        lines.append(line)
    lines += ["", f"下一步：{report.next_step()}"]
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="想法项目门禁检查")
    ap.add_argument("--root", default=".", help="想法仓库根目录，默认当前目录")
    ap.add_argument("--gate", choices=["base", "start", "iterate", "all"], help="指定门；默认按 idea.json 的阶段")
    ap.add_argument("--build", action="store_true", help="额外构建 prototype/")
    ap.add_argument("--json", action="store_true", help="输出 JSON")
    args = ap.parse_args(argv)

    root = Path(args.root).resolve()
    if not root.is_dir():
        print(f"目录不存在：{root}", file=sys.stderr)
        return 2
    report = run(root, args.gate, args.build)
    print(json.dumps(report.to_dict(), ensure_ascii=False, indent=2) if args.json else render(report))
    return 0 if report.failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
