"""The secondary business host must never vote on the state of production."""

import os
from unittest.mock import patch

from perception import sources
from perception.__main__ import channels
from perception.analysis import HOUR
from perception.sources import BOARD, BOARDS, CDS, MAP
from perception.tests.test_incidents import LedgerFixture, NOW, PROJECTS, point, record, summary


def health(**overrides):
    sample = dict(componentId=BOARD, time=NOW, status="warn", observedValue=75,
                  coverage=dict(total=11, missing=0, stale=11, fetchOverdue=1, oldestAt=NOW-75*HOUR),
                  sync=dict(phase="completed", endedAt=NOW, sourceFailures=1, storageFailures=0,
                            agentSourceIssue="publication_mismatch", message="private"))
    return dict(checks=dict(leaderboard=[dict(sample, **overrides)]))


class BoardComparison(LedgerFixture):
    def collect(self, *replies, endpoint="https://main.example.invalid", projects=PROJECTS):
        settings = dict(MAP_PROD_HOST="https://prod.example.invalid", MAP_CDS_MAIN_HOST=endpoint,
                        PERCEPTION_CDS_KEY="private")
        with patch.dict(os.environ, settings, clear=True), patch.object(sources, "clock", return_value=NOW), \
                patch.object(sources, "get_json", side_effect=list(replies)) as get:
            result = sources.collect("boardReference", projects, 10)
            for call in get.call_args_list:
                self.assertTrue(call.args[0].startswith("https://main.example.invalid/api/"))
                self.assertIsNone(call.args[1])
            self.assertNotIn("private", repr(result))
            return result, get.call_count

    def test_public_reference_is_opt_in_and_requires_a_different_host_and_map(self):
        self.assertNotIn("boardReference", channels(PROJECTS, True))
        self.assertNotIn("boardReference", channels([CDS], True, True))
        self.assertIn("boardReference", channels(PROJECTS, True, True))
        for kwargs in (dict(projects=[CDS]), dict(endpoint="https://PROD.example.invalid.:443/")):
            result, count = self.collect(health(), **kwargs)
            self.assertEqual((result["outcome"], count), ("invalid", 0))
        result, count = self.collect(health())
        self.assertEqual((result["outcome"], count), ("ok", 1))
        self.assertNotIn("status", result["data"])
        self.assertNotIn("value", result["data"])

    def test_reference_differs_from_production_without_voting_or_creating_an_incident(self):
        ref, _ = self.collect(health())
        self.assertFalse(self.run_at(0, ref)["cases"])
        row = point(BOARD, 99, project=MAP, limit=48, op="lte", up=False, status="down")
        board = record("board", dict(total=11, checked=11, stale=11, fetchOverdue=11))
        report = self.run_at(1, summary(row), board)
        case = self.only(report)
        self.assertEqual((report["red"], report["total"], case["state"]), (1, 1, "failed"))
        self.assertIn("11 个榜单均超过 48 小时未抓取新快照，最旧已有 4 天 3 小时", case["evidence"])
        self.assertIn("CDS main 对照中，10/11", case["evidence"])
        self.assertIn("对照实例的 Agent 总榜与分项发布日期不同", case["evidence"])
        self.assertNotIn("本实例最近一轮", case["evidence"])
        for n in (2, 3):
            ok = dict(coverage=dict(total=11, checked=11, stale=0, fetchOverdue=0))
            current = self.only(self.run_at(n, record("boardReference", ok, NOW+n)))
            self.assertEqual((current["id"], current["state"]), (case["id"], "failed"))

    def test_older_server_reads_public_snapshots_but_partial_comparisons_are_not_claimed(self):
        reply = health(coverage=None, sync=None)
        ref, count = self.collect(reply, dict(fetchedAt=NOW+10000), dict(fetchedAt=NOW),
                                  *[OSError() for _ in BOARDS[2:]])
        self.assertEqual((count, ref["data"]["coverage"]["checked"]), (1+len(BOARDS), 1))
        stats = record("board", dict(checked=11, total=11, stale=3, fetchOverdue=0))
        row = point(BOARD, 80, project=MAP, limit=48, op="lte", up=False, status="down")
        case = self.only(self.run_at(0, summary(row), stats, ref))
        self.assertIn("上游发布日期", case["evidence"])
        self.assertNotIn("CDS main", case["evidence"])
        for invalid in ({"checks": []}, health(time=NOW-HOUR), health(status="unknown")):
            data, calls = self.collect(invalid)
            self.assertEqual((data["outcome"], calls), ("invalid", 1))

    def test_only_a_recent_completed_source_failure_may_name_the_agent_board(self):
        row = point(BOARD, 99, project=MAP, limit=48, op="lte", up=False, status="down")
        for n, (changes, message) in enumerate([
            ({}, "总榜与分项发布日期不同"),
            (dict(agentSourceIssue="missing_model_association"), "模型缺少分项"),
            (dict(agentSourceIssue="private"), None),
            (dict(phase="running"), None),
            (dict(sourceFailures=0), None),
            (dict(endedAt=NOW-49*HOUR), None),
        ]):
            data = health(time=NOW+n)
            data["checks"]["leaderboard"][0]["sync"].update(changes)
            direct = record("map", sources.map_health(data), NOW+n)
            case = self.only(self.run_at(n, summary(dict(row, at=NOW+n), at=NOW+n), direct))
            self.assertNotIn("private", repr(case))
            if message:
                self.assertIn(message, case["evidence"])
            else:
                self.assertNotIn("Agent", case["evidence"])
