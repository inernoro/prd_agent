"""行为测试：用安装脚本搭出真实的想法仓库，逐项验证门禁判据。

每个用例都从「装好骨架并提交」的 git 仓库出发，改动文件后跑检查，断言具体检查项的结论。
模板和判据放在同一组测试里：模板一改，判据认不出来就会在这里失败。
"""

from __future__ import annotations

import importlib.util
import io
import json
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent.parent / "scripts"


def load(name: str):
    spec = importlib.util.spec_from_file_location(f"idea_{name}", SCRIPTS / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module  # dataclass 需要在 sys.modules 里找到所属模块
    spec.loader.exec_module(module)
    return module


check = load("idea_check")
installer = load("install_skeleton")

BRIEF = """# 一页纸：补货助手

## 给谁用
门店店长，每天开门前要看昨天的销售。

## 他们现在怎么做，哪里难受
翻三张报表手算，经常漏补。

## 用了以后，成功是什么样子
店长 3 分钟内知道今天该补什么货。

## 第一版不做什么
- 不做线上下单

## 像什么
像收银系统的库存页。

## 选定方向
BRD-a1b2c3，选方向 A，信息最集中。
"""

JOBS = """# 要办成的事

| 编号 | 谁 | 要办成的事 | 从哪开始 | 办成的标志 | 出错时用户看到什么 | 本版 |
| --- | --- | --- | --- | --- | --- | --- |
| J1 | 店长 | 知道今天该补什么货 | 打开首页 | 看到补货清单并能导出 | 数据没同步时提示「昨日数据未到」 | 是 |
| J2 | 店长 | 查看历史补货 | 首页 | 看到近 30 天记录 | 无记录时显示空状态 | 否 |
"""

PAGES = """# 页面清单

模板自带，不计入上限，也不用登记：登录、首页框架、设置、空状态、出错页。

| 页面 | 从哪来 | 用户在这页能做什么 | 看到什么（见 04-data） | 去哪 | 服务哪件事 |
| --- | --- | --- | --- | --- | --- |
| 补货清单 | 首页 | 筛选门店、勾选、导出 | 商品、库存 | 商品详情 | J1 |
| 商品详情 | 补货清单 | 查看库存走势 | 商品 | 补货清单 | J1 |
"""

DATA = """# 数据和业务规则

## 数据

| 东西 | 有哪些信息 | 从哪来 | 谁能看 / 改 | 示例 |
| --- | --- | --- | --- | --- |
| 商品 | 名称、库存 | 其他系统接口 | 店长看 | 矿泉水 550ml，库存 12 |

## 业务规则

- R1 当库存低于安全库存时，商品进入补货清单。
- R2 当商品已下架时，不进入补货清单。
"""

ROUTES = """import type { ComponentType } from 'react';
export interface AppRoute { path: string; title: string; page: ComponentType; job: string | null; }
export const routes: AppRoute[] = [
  { path: '/login', title: '登录', page: Login, job: null },
  { path: '/home', title: '首页', page: Home, job: null },
  { path: '/restock', title: '补货清单', page: Restock, job: 'J1' },
  { path: '/product/:id', title: '商品详情', page: ProductDetail, job: 'J1' },
];
"""

MOCK = """// 数据: 商品
export const products = [{ name: '矿泉水 550ml', stock: 12 }];
"""


class Repo:
    def __init__(self, root: Path):
        self.root = root

    def git(self, *args: str) -> str:
        proc = subprocess.run(
            ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", *args],
            cwd=self.root, capture_output=True, text=True, check=True,
        )
        return proc.stdout.strip()

    def write(self, rel: str, text: str) -> None:
        p = self.root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")

    def read(self, rel: str) -> str:
        return (self.root / rel).read_text(encoding="utf-8")

    def commit(self, msg: str = "c") -> str:
        self.git("add", "-A")
        self.git("commit", "-q", "--allow-empty", "-m", msg)
        return self.git("rev-parse", "HEAD")

    def state(self, **changes) -> None:
        data = json.loads(self.read(check.STATE_FILE))
        data.update(changes)
        self.write(check.STATE_FILE, json.dumps(data, ensure_ascii=False))

    def run(self, gate: str | None = None):
        report = check.run(self.root, gate)
        return report, {i.id: i for i in report.items}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = Repo(Path(self.tmp.name))
        self.repo.git("init", "-q")
        installer.install(self.repo.root)
        self.repo.commit("skeleton")

    def tearDown(self):
        self.tmp.cleanup()

    def fill_start(self):
        self.repo.write(check.IDEA_FILES["brief"], BRIEF)
        self.repo.write(check.IDEA_FILES["jobs"], JOBS)

    def fill_iterate(self):
        self.fill_start()
        self.repo.write(check.IDEA_FILES["pages"], PAGES)
        self.repo.write(check.IDEA_FILES["data"], DATA)
        self.repo.write(check.ROUTES_FILE, ROUTES)
        self.repo.write(check.MOCK_DIR + "/index.ts", MOCK)
        self.repo.state(phase="iterate")

    def assertStatus(self, items, id_, status):
        self.assertIn(id_, items, f"缺少检查项 {id_}")
        self.assertEqual(items[id_].status, status, f"{id_}: {items[id_].detail}")


class FreshSkeleton(Base):
    def test_fresh_skeleton_passes_base_but_not_start_gate(self):
        report, items = self.repo.run()
        self.assertEqual(report.gates, ["base", "start"])
        for id_ in ("base.state", "base.files", "base.scope", "base.materials", "base.limits", "base.directives"):
            self.assertStatus(items, id_, "pass")
        for id_ in ("start.brief", "start.not-doing", "start.job", "start.direction"):
            self.assertStatus(items, id_, "fail")
        self.assertStatus(items, "base.build", "skip")

    def test_installer_never_overwrites(self):
        self.repo.write(check.IDEA_FILES["brief"], BRIEF)
        created, skipped = installer.install(self.repo.root)
        self.assertEqual(created, [])
        self.assertIn(check.IDEA_FILES["brief"], skipped)
        self.assertEqual(self.repo.read(check.IDEA_FILES["brief"]), BRIEF)

    def test_installer_ships_skill_with_templates(self):
        skill = self.repo.root / ".agents/skills/idea-to-ready"
        self.assertTrue((skill / "SKILL.md").is_file())
        self.assertTrue((skill / "scripts/idea_check.py").is_file())
        self.assertTrue((skill / "templates/idea/01-brief.md").is_file())
        self.assertFalse((skill / "tests").exists())
        self.assertTrue((self.repo.root / ".gitignore").is_file())
        # 原型自带导出到 CDS 画板的脚本，导出目录不进仓库。
        self.assertTrue((self.repo.root / "prototype/scripts/board-frames.mjs").is_file())
        package = json.loads(self.repo.read("prototype/package.json"))
        self.assertEqual(package["scripts"]["board"], "node scripts/board-frames.mjs")
        self.assertIn("dist-board/", self.repo.read(".gitignore"))


class StartGate(Base):
    def test_filled_start_files_pass(self):
        self.fill_start()
        report, items = self.repo.run()
        self.assertEqual(report.failed, 0, check.render(report))
        self.assertStatus(items, "start.owner", "pending")
        self.assertIn("申请过门", report.next_step())

    def test_draft_marker_blocks_gate(self):
        self.fill_start()
        self.repo.write(check.IDEA_FILES["brief"], "「草稿，待确认」\n" + BRIEF)
        _, items = self.repo.run()
        self.assertStatus(items, "start.confirmed", "fail")

    def test_draft_marker_inside_comment_is_ignored(self):
        self.fill_start()
        self.repo.write(check.IDEA_FILES["brief"], "<!-- 草稿，待确认 -->\n" + BRIEF)
        _, items = self.repo.run()
        self.assertStatus(items, "start.confirmed", "pass")

    def test_direction_needs_board_id(self):
        self.fill_start()
        self.repo.write(check.IDEA_FILES["brief"], BRIEF.replace("BRD-a1b2c3，", ""))
        _, items = self.repo.run()
        self.assertStatus(items, "start.direction", "fail")

    def test_direction_must_name_the_idea_board_once_synced(self):
        self.fill_start()
        self.repo.state(board="BRD-ffff01")
        _, items = self.repo.run()
        self.assertStatus(items, "start.direction", "fail")
        self.assertIn("BRD-ffff01", items["start.direction"].detail)
        self.repo.write(check.IDEA_FILES["brief"], BRIEF.replace("BRD-a1b2c3", "BRD-ffff01"))
        _, items = self.repo.run()
        self.assertStatus(items, "start.direction", "pass")
        self.assertStatus(items, "start.board", "pending")

    def test_not_doing_needs_a_bullet(self):
        self.fill_start()
        self.repo.write(check.IDEA_FILES["brief"], BRIEF.replace("- 不做线上下单", "不做线上下单"))
        _, items = self.repo.run()
        self.assertStatus(items, "start.not-doing", "fail")

    def test_current_job_needs_error_case(self):
        self.fill_start()
        self.repo.write(check.IDEA_FILES["jobs"], JOBS.replace("数据没同步时提示「昨日数据未到」", ""))
        _, items = self.repo.run()
        self.assertStatus(items, "start.job", "fail")
        self.assertIn("出错时", items["start.job"].detail)

    def test_zero_current_jobs_fails_gate(self):
        self.fill_start()
        self.repo.write(check.IDEA_FILES["jobs"], JOBS.replace("| 是 |", "| 否 |"))
        _, items = self.repo.run()
        self.assertStatus(items, "start.job", "fail")
        self.assertStatus(items, "base.limits", "pass")


class BaseChecks(Base):
    def test_out_of_scope_file_blocks(self):
        self.fill_start()
        self.repo.write("docs/白皮书.md", "很长的文章")
        _, items = self.repo.run()
        self.assertStatus(items, "base.scope", "fail")
        self.assertIn("docs/白皮书.md", items["base.scope"].detail)

    def test_new_material_is_allowed_but_editing_is_not(self):
        # 文件名带空格：git status 会给它加引号，判据必须照样认出来。
        self.repo.write("idea/materials/旧 方案.md", "v1")
        self.repo.commit()
        _, items = self.repo.run()
        self.assertStatus(items, "base.materials", "pass")
        self.repo.write("idea/materials/旧 方案.md", "v2")
        _, items = self.repo.run()
        self.assertStatus(items, "base.materials", "fail")
        self.assertIn("旧 方案.md", items["base.materials"].detail)
        self.repo.commit()
        _, items = self.repo.run()
        self.assertStatus(items, "base.materials", "fail")

    def test_deleting_material_is_caught(self):
        self.repo.write("idea/materials/旧方案.md", "v1")
        self.repo.commit()
        (self.repo.root / "idea/materials/旧方案.md").unlink()
        self.repo.commit()
        _, items = self.repo.run()
        self.assertStatus(items, "base.materials", "fail")

    def test_migration_rename_into_materials_is_fine(self):
        self.repo.write("notes/想法.md", "旧内容")
        self.repo.write('notes/引用"原话".md', "旧内容")
        self.repo.commit()
        (self.repo.root / "idea/materials/legacy").mkdir(parents=True)
        self.repo.git("mv", "notes", "idea/materials/legacy/notes")
        self.repo.commit()
        _, items = self.repo.run()
        self.assertStatus(items, "base.materials", "pass")
        self.assertStatus(items, "base.scope", "pass")

    def test_unacked_directive_blocks_until_acked(self):
        directive = {"id": "D1", "type": "提醒", "text": "先把不做什么写清楚", "issuedAt": "2026-12-18"}
        self.repo.state(directives=[directive])
        _, items = self.repo.run()
        self.assertStatus(items, "base.directives", "fail")
        self.assertIn("先把不做什么写清楚", items["base.directives"].detail)
        self.repo.state(directives=[{**directive, "ackedAt": "2026-12-18T10:00:00+08:00"}])
        _, items = self.repo.run()
        self.assertStatus(items, "base.directives", "pass")

    def test_withdrawn_directive_is_ignored(self):
        self.repo.state(directives=[{"id": "D1", "type": "收口", "text": "x", "active": False}])
        _, items = self.repo.run()
        self.assertStatus(items, "base.directives", "pass")

    def test_frozen_scope_blocks_edits(self):
        self.fill_start()
        head = self.repo.commit()
        self.repo.state(directives=[{"id": "D2", "type": "冻结范围", "text": "范围冻结", "baseline": head,
                                     "ackedAt": "2026-12-18"}])
        self.repo.commit()
        _, items = self.repo.run()
        self.assertStatus(items, "base.frozen", "pass")
        self.repo.write(check.IDEA_FILES["jobs"], JOBS.replace("查看历史补货", "查看历史补货和导出"))
        _, items = self.repo.run()
        self.assertStatus(items, "base.frozen", "fail")

    def test_frozen_without_baseline_fails(self):
        self.repo.state(directives=[{"id": "D2", "type": "冻结范围", "text": "冻结", "ackedAt": "x"}])
        _, items = self.repo.run()
        self.assertStatus(items, "base.frozen", "fail")

    def test_paused_blocks(self):
        self.repo.state(phase="paused")
        report, items = self.repo.run()
        self.assertEqual(report.gates, ["base"])
        self.assertStatus(items, "base.active", "fail")

    def test_limits(self):
        self.fill_start()
        rows = "".join(f"| J{n} | 店长 | 事情 {n} | 首页 | 标志 | 提示 | 否 |\n" for n in range(3, 6))
        self.repo.write(check.IDEA_FILES["jobs"], JOBS + rows)
        _, items = self.repo.run()
        self.assertStatus(items, "base.limits", "fail")
        self.assertIn("要办成的事 5 件", items["base.limits"].detail)

    def test_brief_item_line_limit(self):
        self.fill_start()
        self.repo.write(check.IDEA_FILES["brief"], BRIEF.replace("像收银系统的库存页。", "一\n二\n三\n四"))
        _, items = self.repo.run()
        self.assertStatus(items, "base.limits", "fail")
        self.assertIn("像什么", items["base.limits"].detail)

    def test_broken_state_file(self):
        self.repo.write(check.STATE_FILE, "{ 不是 json")
        _, items = self.repo.run()
        self.assertStatus(items, "base.state", "fail")

    def test_not_a_git_repo(self):
        with tempfile.TemporaryDirectory() as d:
            installer.install(Path(d))
            report = check.run(Path(d))
            items = {i.id: i for i in report.items}
            self.assertEqual(items["base.scope"].status, "fail")


class IterateGate(Base):
    def test_complete_iteration_passes(self):
        self.fill_iterate()
        report, items = self.repo.run()
        self.assertEqual(report.gates, ["base", "iterate"])
        self.assertEqual(report.failed, 0, check.render(report))
        self.assertStatus(items, "iterate.flow", "pending")
        self.assertStatus(items, "iterate.drafts", "pending")
        self.assertEqual(report.pages, ["补货清单", "商品详情"])
        self.assertEqual(report.to_dict()["pages"], report.pages)

    def test_orphan_route(self):
        self.fill_iterate()
        self.repo.write(check.ROUTES_FILE, ROUTES.replace("];", "  { path: '/kb', title: '知识库', page: Kb, job: 'J1' },\n];"))
        _, items = self.repo.run()
        self.assertStatus(items, "iterate.routes", "fail")
        self.assertIn("孤儿页面「知识库」", items["iterate.routes"].detail)

    def test_template_title_with_job_is_not_exempt(self):
        self.fill_iterate()
        self.repo.write(check.ROUTES_FILE, ROUTES.replace("title: '首页', page: Home, job: null",
                                                          "title: '首页', page: Home, job: 'J1'"))
        _, items = self.repo.run()
        self.assertStatus(items, "iterate.routes", "fail")

    def test_listed_page_without_route(self):
        self.fill_iterate()
        self.repo.write(check.ROUTES_FILE, ROUTES.replace("  { path: '/product/:id', title: '商品详情', page: ProductDetail, job: 'J1' },\n", ""))
        _, items = self.repo.run()
        self.assertStatus(items, "iterate.routes", "fail")
        self.assertIn("商品详情", items["iterate.routes"].detail)

    def test_route_job_must_match_list(self):
        self.fill_iterate()
        self.repo.write(check.ROUTES_FILE, ROUTES.replace("page: Restock, job: 'J1'", "page: Restock, job: 'J2'"))
        _, items = self.repo.run()
        self.assertStatus(items, "iterate.routes", "fail")

    def test_commented_out_route_does_not_count(self):
        self.fill_iterate()
        self.repo.write(check.ROUTES_FILE, ROUTES.replace("  { path: '/restock'", "  // { path: '/restock'"))
        _, items = self.repo.run()
        self.assertStatus(items, "iterate.routes", "fail")

    def test_page_must_serve_registered_job(self):
        self.fill_iterate()
        self.repo.write(check.IDEA_FILES["pages"], PAGES.replace("| 商品详情 | J1 |", "| 商品详情 | J9 |"))
        _, items = self.repo.run()
        self.assertStatus(items, "iterate.page-jobs", "fail")

    def test_data_needs_mock_marker_and_example(self):
        self.fill_iterate()
        self.repo.write(check.MOCK_DIR + "/index.ts", "export const products = [];\n")
        _, items = self.repo.run()
        self.assertStatus(items, "iterate.data", "fail")
        self.fill_iterate()
        self.repo.write(check.IDEA_FILES["data"], DATA.replace("矿泉水 550ml，库存 12", ""))
        _, items = self.repo.run()
        self.assertStatus(items, "iterate.data", "fail")
        self.assertIn("示例", items["iterate.data"].detail)

    def test_vague_rule_fails(self):
        self.fill_iterate()
        self.repo.write(check.IDEA_FILES["data"], DATA + "- R3 补货要智能一些\n")
        _, items = self.repo.run()
        self.assertStatus(items, "iterate.rules", "fail")
        self.assertIn("R3", items["iterate.rules"].detail)

    def test_seventh_business_page_hits_limit(self):
        self.fill_iterate()
        extra = "".join(f"| 页面{n} | 首页 | 看 | 商品 | 首页 | J1 |\n" for n in range(5))
        self.repo.write(check.IDEA_FILES["pages"], PAGES + extra)
        _, items = self.repo.run()
        self.assertStatus(items, "base.limits", "fail")


class Cli(Base):
    def test_json_output_and_exit_code(self):
        self.fill_start()
        buf = io.StringIO()
        with redirect_stdout(buf):
            code = check.main(["--root", str(self.repo.root), "--json"])
        data = json.loads(buf.getvalue())
        self.assertEqual(code, 0)
        self.assertEqual(data["phaseName"], "开始期")
        self.assertTrue(data["ok"])
        self.assertEqual(data["score"]["passed"], data["score"]["total"])

    def test_failure_exit_code_and_text(self):
        buf = io.StringIO()
        with redirect_stdout(buf):
            code = check.main(["--root", str(self.repo.root), "--gate", "all"])
        self.assertEqual(code, 1)
        self.assertIn("所在期：开始期", buf.getvalue())
        self.assertIn("下一步：", buf.getvalue())

    def test_gate_selection_by_phase(self):
        self.assertEqual(check.gates_for("launch", None), ["base", "iterate", "launch"])
        self.assertEqual(check.gates_for("start", "iterate"), ["base", "iterate"])
        self.assertEqual(check.gates_for("paused", None), ["base"])


if __name__ == "__main__":
    unittest.main()
