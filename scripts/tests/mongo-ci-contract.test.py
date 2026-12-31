#!/usr/bin/env python3
"""锁住真实 CI 的临时 Mongo 8.0 兼容环境，不替代原生服务启动与 xUnit。

运行：python3 scripts/tests/mongo-ci-contract.test.py
原事故：Actions run 39374522104 / job 118469606598 在 checkout 前启动 Mongo 失败。
"""

import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import tempfile
import textwrap
import unittest


ROOT = Path(__file__).resolve().parents[2]
GUARD = "scripts/tests/mongo-ci-contract.test.py"
SERVICE_RUNNER = "scripts/ci/run-service-tests.py"
WORKFLOW = ".github/workflows/ci.yml"
MONGO_IMAGE = ("mirror.gcr.io/library/mongo:8.0@sha256:"
               "409c6c0c62512e19f2b24460e17d5114ed147d555ef4b782d72c902cb816c81c")


def block(text, heading, indent):
    """按当前 workflow 的同级缩进切块；重复声明拒收，不从注释取值。"""
    matches = list(re.finditer(rf"(?m)^{' ' * indent}{re.escape(heading)}:\s*$", text))
    if len(matches) != 1:
        raise AssertionError(f"必须且只能有一个 {heading}")
    tail = text[matches[0].end():]
    end = re.search(rf"(?m)^\S|^ {{1,{indent}}}\S", tail)
    return tail[:end.start()] if end else tail


class MongoCiContractTests(unittest.TestCase):
    def setUp(self):
        self.workflow = (ROOT / WORKFLOW).read_text(encoding="utf-8")

    def executable_run(self, server, name):
        """只读当前单行/竖线 run 形状，命令注释不能充当执行证据。"""
        steps = re.findall(
            rf"(?ms)^      - name: {re.escape(name)}\n(.*?)(?=^      - name:|\Z)", server,
        )
        self.assertEqual(len(steps), 1, name)
        step = steps[0]
        self.assertNotRegex(step, r"(?m)^        (?:if|continue-on-error):")
        runs = re.findall(r"(?m)^        run: (.+)\n((?:          .*\n|\n)*)", step)
        self.assertEqual(len(runs), 1, name)
        value, body = runs[0]
        source = body if value == "|" else value
        return "\n".join(line.strip() for line in source.splitlines()
                         if line.strip() and not line.lstrip().startswith("#"))

    def assert_server_contract(self, text):
        server = block(text, "server-build", 2)
        self.assertEqual(re.findall(r"(?m)^    runs-on: (.+)$", server), ["ubuntu-22.04"])
        self.assertIn("needs.changes.outputs.server == 'true'", server)
        self.assertRegex(text, r"(?m)^  DOTNET_VERSION: '8\.0\.x'$")
        mongo = block(block(server, "services", 4), "mongodb", 6)
        self.assertEqual(re.findall(r"(?m)^        image: (.+)$", mongo), [MONGO_IMAGE])
        for required in ("27017:27017", "27389:27017", "db.runCommand({ ping: 1 }).ok",
                         "--health-interval 5s", "--health-timeout 5s", "--health-retries 20"):
            self.assertIn(required, mongo)
        self.assertIn("MONGODB_TEST_CONNECTION: mongodb://127.0.0.1:27017", server)
        self.assertIn("dotnet-version: ${{ env.DOTNET_VERSION }}", server)
        self.assertEqual(self.executable_run(server, "Restore dependencies"), "dotnet restore PrdAgent.sln")
        self.assertEqual(self.executable_run(server, "Build"), "dotnet build PrdAgent.sln -c Release --no-restore")
        self.assertIn("DESIGN_RUN_MONGO_TEST_CONNECTION: mongodb://127.0.0.1:27389", server)
        self.assertIn("apt-get install -y ffmpeg", self.executable_run(server, "Install video test dependencies"))
        step = "Run isolated MongoDB and FFmpeg integrations by exact method"
        self.assertEqual(self.executable_run(server, step), f"python3 ../{SERVICE_RUNNER}")
        tests = self.executable_run(server, "Run tests (exclude integration and manual tests)")
        self.assertEqual(re.findall(r'(?m)^--filter "([^"]+)"', tests),
                         ["Category!=Integration&Category!=Manual"])
        self.assertRegex(tests, r"(?m)^dotnet test PrdAgent[.]sln -c Release --no-build --verbosity detailed(?: |$)")
        self.assertRegex(tests, r"(?m)^set -o pipefail$")

    def test_real_server_job_preserves_database_build_and_test_contract(self):
        self.assert_server_contract(self.workflow)

    def test_regular_tests_keep_time_limits_and_require_both_projects(self):
        server = block(self.workflow, "server-build", 2)
        self.assertRegex(server, r"(?m)^    timeout-minutes: 9$")
        step = self.executable_run(server, "Run tests (exclude integration and manual tests)")
        # 执行工作流原样的管道，模拟测试宿主退出、丢失一份报告和正常完成。
        stub = r"""
        dotnet() {
          printf '%s\n' "$@" > args
          for suite in PrdAgent.Tests PrdAgent.Api.Tests; do
            if [ "$suite" != "$missing" ]; then
              mkdir -p "tests/$suite/TestResults"
              echo fixture > "tests/$suite/TestResults/test-results.trx"
            fi
          done
          return "$code"
        }
        """
        for missing, code, expected in [("", 0, 0), ("config", 0, 1), ("PrdAgent.Tests", 0, 1),
                                         ("PrdAgent.Api.Tests", 0, 1), ("", 124, 124)]:
            with self.subTest(missing=missing, code=code), tempfile.TemporaryDirectory() as work:
                suite = Path(work) / "tests/PrdAgent.Api.Tests"
                output = suite / "bin/Release/net8.0"
                output.mkdir(parents=True)
                (suite / "xunit.runner.json").write_text("{}")
                (output / "xunit.runner.json").write_text("old" if missing == "config" else "{}")
                result = subprocess.run(["bash", "-e"], input=textwrap.dedent(stub) + step,
                                        cwd=work, text=True, capture_output=True, timeout=10,
                                        env={**os.environ, "missing": missing, "code": str(code)})
                self.assertEqual(result.returncode, expected, result.stdout + result.stderr)
                if missing == "config":
                    self.assertFalse((Path(work) / "args").exists())
                    continue
                args = (Path(work) / "args").read_text().splitlines()
                self.assertIn("-m:1", args)
                self.assertIn("RunConfiguration.TreatNoTestsAsError=true", args)
                self.assertNotIn("--results-directory", args)
                self.assertEqual(args[args.index("--blame-hang-timeout") + 1], "60s")
                self.assertEqual(args[args.index("--blame-hang-dump-type") + 1], "none")

    def test_old_runner_and_reduced_test_contract_are_rejected(self):
        for before, after in (("runs-on: ubuntu-22.04", "runs-on: ubuntu-latest"),
                              ("runs-on: ubuntu-22.04", "runs-on: ubuntu-24.04"),
                              ("mongo:8.0", "mongo:7.0"),
                              (MONGO_IMAGE, MONGO_IMAGE.split("@")[0]),
                              (MONGO_IMAGE, MONGO_IMAGE.split("@")[0] + "@sha256:" + "0" * 64),
                              ("--health-retries 20", "--health-retries 1"),
                              ("27389:27017", "27388:27017"),
                              (f"run: python3 ../{SERVICE_RUNNER}", "run: echo skipped"),
                              ("Category!=Integration&Category!=Manual", "FullyQualifiedName~Smoke"),
                              ("run: dotnet restore PrdAgent.sln", "run: echo # dotnet restore PrdAgent.sln"),
                              ("run: dotnet build PrdAgent.sln -c Release --no-restore",
                               "run: echo # dotnet build PrdAgent.sln -c Release --no-restore")):
            with self.subTest(regression=after), self.assertRaises(AssertionError):
                self.assert_server_contract(self.workflow.replace(before, after))

    def test_commented_test_pipeline_is_rejected(self):
        pipeline = re.search(
            r"(?ms)^      - name: Run tests \(exclude integration and manual tests\)\n        run: \|\n(.*?)(?=^        shell:)",
            self.workflow,
        )
        self.assertIsNotNone(pipeline)
        comments = "".join(f"          # {line.strip()}\n" for line in pipeline.group(1).splitlines())
        mutant = self.workflow[:pipeline.start(1)] + comments + "          :\n" + self.workflow[pipeline.end(1):]
        with self.assertRaises(AssertionError):
            self.assert_server_contract(mutant)

    def test_guard_runs_without_mongo_and_both_input_paths_trigger_it(self):
        release = block(self.workflow, "release-script-test", 2)
        self.assertIn("needs.changes.outputs.release_scripts == 'true'", release)
        self.assertNotIn("services:", release)
        layout = block(self.workflow, "repository-layout", 2)
        self.assertNotRegex(layout, r"(?m)^    (?:needs|if|services|continue-on-error):")
        command = f"python3 {GUARD}"
        self.assertEqual(self.executable_run(layout, "MongoDB CI compatibility contract"), command)
        self.assertLess(layout.index("uses: actions/checkout@v4"), layout.index(f"run: {command}"))
        self.assertNotIn(f"run: {command}", release)
        required = block(self.workflow, "server-required", 2)
        self.assertEqual(re.findall(r"(?m)^    (?:name|needs|if): (.+)$", required),
                         ["Server Build & Test", "[changes, repository-layout, server-build, server-branch-build]", "always()"])
        self.assertNotRegex(required, r"(?m)^    (?:continue-on-error|services|defaults):")
        self.assertNotIn(f"run: {command}", required)
        self.assertIn("needs.repository-layout.result", required)
        server = block(self.workflow, "server-build", 2)
        self.assertEqual(re.findall(r"(?m)^    name: (.+)$", server), ["Server Build & Test (execution)"])
        self.assertNotIn(f"run: {command}", server)
        server_filters = block(self.workflow, "server", 12)
        for path in (WORKFLOW, GUARD, SERVICE_RUNNER):
            self.assertIn(f"- '{path}'", server_filters)
        service_filters = block(self.workflow, "service_tests", 12)
        for path in (WORKFLOW, GUARD, SERVICE_RUNNER, "prd-api/tests/**"):
            self.assertIn(f"- '{path}'", service_filters)
        self.assertIn("server_full: ${{ (github.ref == 'refs/heads/main' && github.event_name != 'pull_request') "
                      "|| steps.filter.outputs.service_tests == 'true' }}", block(self.workflow, "changes", 2))
        self.assertIn("needs.changes.outputs.server_full == 'true'", server)
        self.assertIn("needs.changes.outputs.server_full != 'true'", block(self.workflow, "server-branch-build", 2))
        filters = block(self.workflow, "release_scripts", 12)
        for path in (WORKFLOW, GUARD):
            self.assertIn(f"- '{path}'", filters)

    def test_runtime_receipt_reports_only_kernel_and_mongo_version(self):
        server = block(self.workflow, "server-build", 2)
        receipt = re.search(r"(?ms)^      - name: MongoDB runtime versions\n(.*?)(?=^      - name:)", server)
        self.assertIsNotNone(receipt)
        body = receipt.group(1)
        for required in ("uname -r", "${{ job.services.mongodb.id }}", "mongosh --quiet --eval",
                         "db.version()", "db.adminCommand({ ping: 1 }).ok !== 1", "quit(1)"):
            self.assertIn(required, body)
        self.assertNotRegex(body, r"(?m)^        (?:if|continue-on-error):")
        self.assertNotRegex(body, r"(?i)printenv|\bsecrets\b|process\.env")

    def test_aggregate_rejects_failed_required_jobs_and_missing_selected_jobs(self):
        summary = block(self.workflow, "ci-status", 2)
        self.assertRegex(summary, r"(?m)^    if: always\(\)$")
        job_names = re.search(r"(?m)^    needs: \[([^\]]+)\]$", summary).group(1).split(', ')
        self.assertIn('release-script-test', job_names)
        self.assertIn('release-browser-test', job_names)
        step = summary.split('      - name: Enforce the ten-minute CI budget')[0]
        script = textwrap.dedent(step.split('        run: |\n', 1)[1])
        self.assertIn('RESULTS: ${{ toJSON(needs) }}', step)
        for job in ('repository-layout', 'release-script-test', 'release-browser-test'):
            for result in ('success', 'failure', 'cancelled', 'skipped'):
                with self.subTest(job=job, result=result):
                    jobs = {key: {'result': 'success'} for key in job_names}
                    jobs['changes']['outputs'] = {'release_scripts': 'true', 'main_full': 'true'}
                    jobs[job]['result'] = result
                    actual = subprocess.run(['bash', '-e'], input=script, text=True, capture_output=True,
                                            env={**os.environ, 'RESULTS': json.dumps(jobs)}, timeout=10)
                    self.assertEqual(actual.returncode, 0 if result == 'success' else 1,
                                     actual.stdout + actual.stderr)
                    if result != 'success':
                        self.assertIn(job, actual.stderr)

    def test_ci_budget_rejects_an_attempt_over_ten_minutes(self):
        summary = block(self.workflow, "ci-status", 2)
        step = summary.split('      - name: Enforce the ten-minute CI budget', 1)[1]
        script = textwrap.dedent(step.split('        run: |\n', 1)[1])
        with tempfile.TemporaryDirectory(prefix='ci-budget-') as directory:
            binaries = {
                'gh': '#!/bin/sh\nprintf "%s\\n" 2026-12-09T09:00:00Z\n',
                'date': '#!/bin/sh\nif [ "$2" = +%s ]; then echo "$NOW"; else echo 1000; fi\n',
            }
            for name, code in binaries.items():
                executable = Path(directory) / name
                executable.write_text(code)
                executable.chmod(0o755)
            for now, expected in ((1599, 0), (1600, 0), (1601, 1)):
                env = {**os.environ, 'PATH': f"{directory}:{os.environ['PATH']}", 'NOW': str(now),
                       'GITHUB_REPOSITORY': 'fixture/repo', 'GITHUB_RUN_ID': '1', 'GITHUB_RUN_ATTEMPT': '2'}
                result = subprocess.run(['bash'], input=script, text=True, capture_output=True, env=env, timeout=10)
                self.assertEqual(result.returncode, expected, result.stdout + result.stderr)

    def test_required_wrapper_shell_rejects_missing_scope_evidence(self):
        required = block(self.workflow, "server-required", 2)
        self.executable_run(required, "Forward server result")
        script = textwrap.dedent(required.split('        run: |\n', 1)[1])
        cases = [
            ('true', 'true', 'success', 'skipped', 'success', 0),
            ('true', 'false', 'skipped', 'success', 'success', 0),
            ('true', 'true', 'skipped', 'success', 'success', 1),
            ('true', 'false', 'success', 'skipped', 'success', 1),
            ('false', 'false', 'skipped', 'skipped', 'failure', 1),
            ('false', 'false', 'skipped', 'skipped', 'success', 0),
        ]
        for selected, server_full, full, branch, layout, expected in cases:
            with self.subTest(selected=selected, server_full=server_full, full=full, branch=branch, layout=layout):
                values = {'needs.changes.result': 'success', 'needs.repository-layout.result': layout,
                          'needs.changes.outputs.server': selected, 'needs.changes.outputs.server_full': server_full,
                          'needs.server-build.result': full, 'needs.server-branch-build.result': branch}
                rendered = re.sub(r"\$\{\{(.*?)\}\}", lambda m: values[m.group(1).strip()], script)
                result = subprocess.run(['bash', '-e'], input=rendered, text=True, capture_output=True, timeout=10)
                self.assertEqual(result.returncode, expected, result.stdout + result.stderr)

    def test_guard_process_rejects_real_old_runner_fixture_without_recursion(self):
        with tempfile.TemporaryDirectory(prefix="mongo-ci-contract-") as directory:
            fixture = Path(directory)
            guard = fixture / GUARD
            guard.parent.mkdir(parents=True)
            guard.write_bytes(Path(__file__).read_bytes())
            workflow = fixture / WORKFLOW
            workflow.parent.mkdir(parents=True)
            target = "MongoCiContractTests.test_real_server_job_preserves_database_build_and_test_contract"
            for runner, expected in (("ubuntu-22.04", 0), ("ubuntu-latest", 1)):
                with self.subTest(runner=runner):
                    workflow.write_text(self.workflow.replace("runs-on: ubuntu-22.04",
                                                             f"runs-on: {runner}", 1), encoding="utf-8")
                    actual = subprocess.run([sys.executable, str(guard), target], text=True,
                                            capture_output=True, check=False, timeout=10)
                    self.assertEqual(actual.returncode, expected, actual.stdout + actual.stderr)
                    self.assertIn("Ran 1 test", actual.stderr)


class ServiceRunnerTests(unittest.TestCase):
    def test_only_exact_methods_opted_into_isolated_services_are_eligible(self):
        runner = runpy.run_path(str(ROOT / SERVICE_RUNNER))
        self.assertEqual(runner["exact_filter"](["A.One", "A.Two"]),
                         "Category=Integration&Category!=Manual&(CIService=MongoDB|CIService=FFmpeg)"
                         "&(FullyQualifiedName=A.One|FullyQualifiedName=A.Two)")
        with self.assertRaises(ValueError):
            runner["exact_filter"]([])

    def test_every_selected_method_and_every_theory_row_must_pass(self):
        verify = runpy.run_path(str(ROOT / SERVICE_RUNNER))["verify_results"]
        with tempfile.TemporaryDirectory() as directory:
            report = Path(directory) / "fixture.trx"
            data = ('<TestRun xmlns="urn:trx"><UnitTest id="1"><TestMethod className="A" name="One"/>'
                    '</UnitTest><UnitTestResult testId="1" outcome="Passed"/>'
                    '<UnitTestResult testId="1" outcome="Passed"/></TestRun>')
            report.write_text(data)
            self.assertEqual(verify(report, ["A.One"]), 2)
            with self.assertRaises(RuntimeError):
                verify(report, ["A.One", "A.Two"])
            report.write_text(data.replace("Passed", "NotExecuted", 1))
            with self.assertRaises(RuntimeError):
                verify(report, ["A.One"])


if __name__ == "__main__":
    unittest.main()
