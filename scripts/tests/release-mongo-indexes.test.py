#!/usr/bin/env python3
"""release-mongo-indexes.py 的回归：用桩替代 docker，验证连接选择、拦截判定、先建后切与告警语义。

另外用 node 跑真实清单的提取，证明 scripts/lib/mongo-index-plan.js 能读出每一条声明。
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout, redirect_stderr
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("rmi", ROOT / "scripts" / "release-mongo-indexes.py")
rmi = importlib.util.module_from_spec(spec)
sys.modules["rmi"] = rmi
spec.loader.exec_module(rmi)


def item(id_, status="missing", unique=False, docs=10, **extra):
    coll, name = id_.split(".", 1)
    base = {"id": id_, "collection": coll, "name": name, "keys": {"A": 1}, "options": {"name": name, **({"unique": True} if unique else {})},
            "unique": unique, "status": status, "collectionExists": True, "docCount": docs}
    base.update(extra)
    return base


class FakeDocker:
    def __init__(self, items, app_env=None, fail_create=(), plan_ok=True):
        self.items = items
        self.app_env = app_env if app_env is not None else ["MongoDB__ConnectionString=mongodb://mongodb:27017", "MongoDB__DatabaseName=prdagent"]
        self.fail_create = set(fail_create)
        self.plan_ok = plan_ok
        self.calls: list[tuple[list[str], str]] = []
        self.created: list[str] = []

    def __call__(self, argv, stdin, timeout):
        self.calls.append((argv, stdin))
        ok = lambda out="": subprocess.CompletedProcess(argv, 0, out, "")
        if argv[:2] == ["docker", "ps"]:
            return ok("abc123\n" if self.app_env else "")
        if argv[:2] == ["docker", "inspect"]:
            return ok(json.dumps(self.app_env))
        if "mongosh" in argv and "--eval" in argv:
            src = argv[argv.index("--eval") + 1]
            target = next(i for i in self.items if json.dumps(i["collection"]) in src and json.dumps(i["options"]) in src)
            if target["id"] in self.fail_create:
                return ok('RMI_FAIL "boom"')
            self.created.append(target["id"])
            return ok('RMI_DONE "x"')
        if "mongosh" in argv:
            if not self.plan_ok:
                return subprocess.CompletedProcess(argv, 1, "", "MongoNetworkError: connect ECONNREFUSED")
            return ok("RMI_PLAN " + json.dumps({"dbName": "prdagent", "serverVersion": "8.0", "replicaSet": None,
                                                "catalogError": None, "otherSteps": [], "items": self.items}))
        return ok()


def run(mode, fake, env=None, required=None):
    out, err = io.StringIO(), io.StringIO()
    tmp = Path(tempfile.mkdtemp())
    try:
        evidence = tmp / "e.json"
        orig = rmi.load_required
        rmi.load_required = lambda: set(required or [])
        try:
            with redirect_stdout(out), redirect_stderr(err):
                code = rmi.main([mode, "--evidence", str(evidence)], env=env or {"USER": "ops"}, run=fake)
        finally:
            rmi.load_required = orig
        data = json.loads(evidence.read_text(encoding="utf-8")) if evidence.exists() else None
        return code, out.getvalue(), err.getvalue(), data
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


class ReleaseMongoIndexesTest(unittest.TestCase):
    def test_nothing_pending_says_so(self):
        code, out, _, ev = run("check", FakeDocker([item("a.ix", status="present")]))
        self.assertEqual(code, 0)
        self.assertIn("结论：无待建索引", out)
        self.assertIn("CDS_INDEX_CHECK=ok", out)
        self.assertEqual(ev["pending"], [])

    def test_default_connection_is_app_and_never_printed(self):
        fake = FakeDocker([], app_env=["MongoDB__ConnectionString=mongodb://appuser:s3cretpw@mongodb:27017/?authSource=admin", "MongoDB__DatabaseName=prdagent"])
        code, out, err, ev = run("check", fake)
        self.assertEqual(code, 0)
        self.assertIn("应用连接", out)
        self.assertIn("带认证", out)
        for argv, _ in fake.calls:
            self.assertNotIn("s3cretpw", " ".join(argv))
        self.assertNotIn("s3cretpw", out + err + json.dumps(ev))
        self.assertNotIn("mongodb://appuser", out)
        mongosh_calls = [(a, s) for a, s in fake.calls if "mongosh" in a]
        self.assertTrue(all(s == "s3cretpw\n" for _, s in mongosh_calls))

    def test_restricted_account_wins_when_configured(self):
        fake = FakeDocker([])
        code, out, _, _ = run("check", fake, env={"MAP_INDEX_MONGO_USER": "idx", "MAP_INDEX_MONGO_PASSWORD": "pw-xyz"})
        self.assertEqual(code, 0)
        self.assertIn("专用受限账号", out)
        argv = next(a for a, _ in fake.calls if "mongosh" in a)
        self.assertIn("idx", argv)

    def test_unreachable_db_fails_check_explicitly(self):
        code, out, _, ev = run("check", FakeDocker([], plan_ok=False))
        self.assertEqual(code, 1)
        self.assertIn("检查失败", out)
        self.assertEqual(ev["result"], "check-failed")

    def test_unique_with_duplicates_blocks_before_any_create(self):
        fake = FakeDocker([item("a.ux", unique=True, duplicateCheck="duplicates", duplicateGroups=[{"values": ["A=1"], "count": 2}]),
                           item("a.ix")])
        code, out, _, ev = run("apply", fake)
        self.assertEqual(code, 1)
        self.assertIn("[拦住] a.ux", out)
        self.assertEqual(fake.created, [], "有拦截项时不得建任何索引，也不得进入切代码")

    def test_normal_conflict_only_warns(self):
        code, out, _, _ = run("check", FakeDocker([item("a.ix", status="conflict", conflict="x")]))
        self.assertEqual(code, 0)
        self.assertIn("[告警] a.ix", out)

    def test_required_conflict_blocks(self):
        code, _, _, _ = run("check", FakeDocker([item("a.ix", status="conflict", conflict="x")]), required=["a.ix"])
        self.assertEqual(code, 1)

    def test_apply_creates_and_normal_failure_continues(self):
        fake = FakeDocker([item("a.ix1"), item("a.ix2")], fail_create=["a.ix2"])
        code, out, err, ev = run("apply", fake)
        self.assertEqual(code, 0)
        self.assertEqual(fake.created, ["a.ix1"])
        self.assertIn("普通索引，发布继续", err)
        self.assertEqual(ev["result"], "ok-with-warnings")
        self.assertEqual(ev["actor"], "ops")

    def test_apply_unique_failure_aborts(self):
        fake = FakeDocker([item("a.ux", unique=True, duplicateCheck="clean"), item("a.ix")], fail_create=["a.ux"])
        code, _, err, ev = run("apply", fake)
        self.assertEqual(code, 1)
        self.assertIn("终止发布", err)
        self.assertEqual(ev["result"], "failed")

    def test_large_collection_has_estimate(self):
        code, out, _, _ = run("check", FakeDocker([item("a.ix", docs=5_000_000)]))
        self.assertIn("大表", out)
        self.assertIn("粗估", out)

    def test_exec_dep_creates_indexes_before_switching_code(self):
        src = (ROOT / "exec_dep.sh").read_text(encoding="utf-8")
        hook = src.index("release-mongo-indexes.py apply")
        block = src.index('else' + chr(10) + '  release_failure_stage="compose-update"')
        self.assertLess(block, hook)
        self.assertLess(hook, src.index("capture_production_runtime" + chr(10), block))
        self.assertLess(hook, src.index("compose_run up -d --force-recreate $release_services"))

    def _extract_catalog(self, catalog, *, gateway=False):
        lib = (ROOT / "scripts" / "lib" / "mongo-index-plan.js").read_text(encoding="utf-8")
        program = "\n".join([
            lib, "const __rmiCatalog = { indexes: [], otherSteps: [], error: null };",
            "try { (function (db) {", catalog, "})(__rmiMakeFakeDb(__rmiCatalog)); } catch (e) { __rmiCatalog.error = String(e); }",
            "console.log(JSON.stringify(__rmiCatalog));",
        ])
        with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8") as fh:
            fh.write("globalThis.print = () => {}; globalThis.printjson = () => {};\n" + program)
        try:
            r = subprocess.run(
                ["node", fh.name], capture_output=True, text=True, check=True,
                env={**os.environ, "PRD_GATEWAY_DB": "1" if gateway else "0"},
            )
        finally:
            Path(fh.name).unlink()
        out = json.loads(r.stdout)
        self.assertIsNone(out["error"])
        return out

    @unittest.skipUnless(shutil.which("node"), "node 不可用，跳过真实清单提取")
    def test_real_catalog_extracts_emergence_indexes(self):
        catalog = (ROOT / "scripts" / "mongodb-indexes.js").read_text(encoding="utf-8")
        out = self._extract_catalog(catalog)
        names = {f"{i['collection']}.{i['options'].get('name')}" for i in out["indexes"]}
        self.assertIn("emergence_runs.idx_emergence_runs_queue", names)
        block = catalog[catalog.index("// collection: emergence_*"):catalog.index("// end collection: emergence_*")]
        declared = re.findall(r"db\.(\w+)\.createIndex\(.*?name: \"([^\"]+)\"", block)
        self.assertGreaterEqual(len(declared), 14)
        for coll, name in declared:
            self.assertIn(f"{coll}.{name}", names)
        for i in out["indexes"]:
            self.assertEqual(json.loads(json.dumps(i["options"])), i["options"])

    @unittest.skipUnless(shutil.which("node"), "node 不可用，跳过真实清单提取")
    def test_log_and_audit_indexes_belong_only_to_the_gateway_catalog(self):
        catalog = (ROOT / "scripts" / "mongodb-indexes.js").read_text(encoding="utf-8")
        # 复合索引的字段顺序影响排序，逐项比较，不能只比较字典。
        expected = {
            "idx_llmgw_logs_tenant_started_id":
                ("llmrequestlogs", [("TenantId", 1), ("StartedAt", -1), ("_id", 1)]),
            "idx_llmgw_logs_tenant_operation_started":
                ("llmrequestlogs", [("TenantId", 1), ("Operation", 1), ("StartedAt", -1)]),
            "idx_llmgw_audits_tenant_action_created":
                ("llmgw_operation_audits", [("TenantId", 1), ("Action", 1), ("CreatedAt", -1)]),
        }
        for gateway in (False, True):
            with self.subTest(gateway=gateway):
                indexes = self._extract_catalog(catalog, gateway=gateway)["indexes"]
                matches = [i for i in indexes if i["options"].get("name") in expected]
                self.assertCountEqual([i["options"]["name"] for i in matches], list(expected) if gateway else [])
                for index in matches:
                    name = index["options"]["name"]
                    self.assertEqual((index["collection"], list(index["keys"].items())), expected[name], name)
                    self.assertFalse(index["options"].get("unique"), name)

    def test_required_list_names_exist_in_catalog(self):
        data = json.loads((ROOT / "scripts" / "mongodb-indexes.required.json").read_text(encoding="utf-8"))
        catalog = (ROOT / "scripts" / "mongodb-indexes.js").read_text(encoding="utf-8")
        for entry in data["required"]:
            self.assertIn(entry.split(".", 1)[1], catalog, entry)

    @unittest.skipUnless(shutil.which("node"), "node 不可用，跳过真实清单提取")
    def test_image_assets_use_a_new_non_unique_lookup_alongside_the_legacy_index(self):
        fixture = """
globalThis.print = console.log;
globalThis.printjson = () => {};
const db = {
    getName: () => 'prdagent',
    getCollectionInfos: ({ name }) => name === 'image_assets' ? [{}] : [],
    getCollection: () => ({
        getIndexes: () => [{
            name: 'uniq_image_assets_workspace_sha256',
            key: { WorkspaceId: 1, Sha256: 1 },
            partialFilterExpression: { workspaceId: { $type: 'string' } },
        }],
        estimatedDocumentCount: () => 92,
        aggregate: () => { throw new Error('图片资产不是按文件哈希判重'); },
    }),
};
"""
        source = rmi.build_plan_script(rmi.CATALOG.read_text(encoding="utf-8"), rmi.PLAN_LIB.read_text(encoding="utf-8"))
        result = subprocess.run(["node", "-"], input=fixture + source, capture_output=True, text=True, check=True)
        plan_line = next(line for line in result.stdout.splitlines() if line.startswith("RMI_PLAN "))
        plan = json.loads(plan_line.removeprefix("RMI_PLAN "))
        self.assertIsNone(plan["catalogError"])
        asset_indexes = [entry for entry in plan["items"] if entry["collection"] == "image_assets"]
        self.assertNotIn("uniq_image_assets_workspace_sha256", {entry["name"] for entry in asset_indexes})
        lookup = next(entry for entry in asset_indexes if entry["name"] == "idx_image_assets_workspace_sha256")
        self.assertEqual(lookup["keys"], {"WorkspaceId": 1, "Sha256": 1})
        self.assertEqual(lookup["options"]["partialFilterExpression"], {"WorkspaceId": {"$type": "string"}})
        self.assertFalse(lookup["unique"])
        self.assertNotIn("duplicateCheck", lookup)
        verdict = rmi.judge({"items": [lookup]}, rmi.load_required())
        self.assertEqual(verdict["blocking"], [])
        self.assertTrue(verdict["pending"][0]["required"])


if __name__ == "__main__":
    unittest.main(verbosity=1)
