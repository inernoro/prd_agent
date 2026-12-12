"""python3 -B cds/scripts/test-check-live-build-scopes.py"""
import json
from pathlib import Path
import runpy
import unittest

compare = runpy.run_path(str(Path(__file__).with_name("check-live-build-scopes.py")))["compare"]


class ScopeCheckTest(unittest.TestCase):
    def setUp(self):
        self.mode = {"prebuilt": True, "dockerImage": "example/llmgw", "buildScope": ["transport/**", "console/**"]}
        self.profile = {"id": "llmgw-prd-agent", "projectId": "prd-agent", "deployModes": {"express": self.mode},
                        "env": {"SECRET": "never-print"}}
        self.repo = {"services": {"llmgw": {"labels": {}}}, "x-cds-deploy-modes": {
            "llmgw": {"express": {"prebuilt": True, "image": "example/llmgw",
                                   "buildScope": ["console/**", "transport/**"]}}}}

    def test_order_is_irrelevant(self):
        self.assertEqual(compare(self.repo, [self.profile])["differences"], [])

    def test_reproduces_stale_live_profile(self):
        self.mode["buildScope"] = ["console/**", "prd-api/**"]
        report = compare(self.repo, [self.profile])
        self.assertEqual(report["differences"], [{"profile": self.profile["id"], "field": "express.buildScope",
                                                   "missing": ["transport/**"], "extra": ["prd-api/**"]}])
        self.assertNotIn("never-print", json.dumps(report))

    def test_top_level_and_mode_are_independent(self):
        self.repo["services"]["llmgw"]["labels"]["cds.build-scope"] = "transport/**, console/**"
        self.profile["buildScope"] = ["console/**"]
        self.mode["buildScope"] = ["transport/**"]
        diff = compare(self.repo, [self.profile])["differences"]
        self.assertEqual({d["field"] for d in diff}, {"buildScope", "express.buildScope"})

    def test_unrelated_project_does_not_count(self):
        self.profile["projectId"] = "other"
        self.assertTrue(compare(self.repo, [self.profile])["differences"])

    def test_rejects_empty_or_malformed_scope(self):
        with self.assertRaises(ValueError):
            compare({"x-cds-deploy-modes": {}}, [])
        self.mode["buildScope"] = "console/**"
        with self.assertRaises(ValueError):
            compare(self.repo, [self.profile])


if __name__ == "__main__":
    unittest.main()
