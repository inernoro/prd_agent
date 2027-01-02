"""Regression tests for the actual full-release path, independent of Docker."""
import importlib.util
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch


ROOT = Path(__file__).resolve().parents[2]
DEPLOY = (ROOT / "exec_dep.sh").read_text()
SPEC = importlib.util.spec_from_file_location("handoff", ROOT / "scripts/lib/production-handoff.py")
roll = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(roll)
RELAY = "maprelay-0123456789abcdef"
CONF = (ROOT / "deploy/nginx/conf.d/branches/_standalone.conf").read_text()


def model():
    return {
        "services": {name: {"networks": {roll.NETWORK: {"aliases": [name]}}, "image": name,
                            "depends_on": {"mongodb": {}}, "restart": "unless-stopped"}
                     for name in (*roll.APPS, *roll.DATA, "gateway")},
        "networks": {roll.NETWORK: {"external": True, "name": "live"}},
        "volumes": {"store": {"name": "project_store"}},
    }


class ReleaseWiring(unittest.TestCase):
    def test_only_compatible_immutable_images_can_start_before_cutover(self):
        final = (ROOT / "prd-api/Dockerfile").read_text().split("FROM base AS final")[1]
        self.assertIn('LABEL ' + roll.PROTOCOL + '="1"', final)
        with TemporaryDirectory() as root, patch.object(roll, "check_infrastructure"), \
                patch.object(roll, "command") as compose, patch.object(roll.json, "load", return_value=model()), \
                patch.object(roll, "docker", side_effect=[""] + ["sha256:old"] * 6 + ["{}"]), \
                patch.object(Path, "read_text", side_effect=['{"gateway":{"id":"gw"}}', "MemAvailable: 4000000"]):
            with self.assertRaisesRegex(RuntimeError, "不支持并行发布"):
                roll.start(SimpleNamespace(checkpoint=Path(root), gateway="gw", relay=RELAY))
            compose.assert_not_called()

    def test_live_release_warms_and_drains_before_replacing_only_applications(self):
        live = DEPLOY[DEPLOY.index("\n  capture_production_runtime\n"):]
        self.assertNotIn("compose_services_without_gateway", live)
        steps = ["handoff start", "run_asset_storage_readiness", "route_to_relay",
                 "compose_run up -d --force-recreate", "verify_runtime_images",
                 "handoff ready", "run_asset_storage_readiness", "activate_pending_static_release",
                 "refresh_gateway_after_compose", "run_public_surface_smoke", "release_completed=1"]
        position = 0
        for step in steps:
            position = live.index(step, position) + len(step)
        self.assertIn("--no-deps", live)
        self.assertIn('release_services="' + ' '.join(roll.APPS) + '"', live)
        self.assertLess(DEPLOY.index('route_to_relay restoring || return 1'),
                        DEPLOY.index("production-runtime-rollback.py restore"))
        self.assertIn('handoff ready "$rollback_runtime_identity"', DEPLOY)
        self.assertIn('if [ "$relay_drained" = 1 ]; then\n      handoff cleanup', DEPLOY)

    def test_pool_has_private_names_shared_volume_and_no_automatic_scheduling(self):
        before = model()
        before["services"]["api"]["volumes"] = [{"type": "volume", "source": "store"}]
        new = roll.relay_model(before, RELAY)
        self.assertEqual(new["volumes"], {"store": {"external": True, "name": "project_store"}})
        self.assertEqual(set(new["services"]), {f"{RELAY}-{name}" for name in roll.APPS})
        for key, service in new["services"].items():
            self.assertEqual(key, service["container_name"])
            self.assertEqual(service["networks"], {roll.NETWORK: None})
            self.assertNotIn("depends_on", service)
            self.assertEqual(service["restart"], "no")
        env = new["services"][RELAY + "-api"]["environment"]
        self.assertEqual(env["Deployment__SharedScheduledWorkEnabled"], "false")
        self.assertEqual(env["Deployment__ReleaseRelay"], "true")
        self.assertEqual(env["Deployment__ReleaseRelayId"], RELAY)
        self.assertEqual(env["DesignRuntime__OpenDesign__BaseUrl"], f"http://{RELAY}-design-opendesign:8093")
        for name in ["llmgw-serve", "llmgw-serve-b"]:
            self.assertEqual(new["services"][f"{RELAY}-{name}"]["environment"]
                             ["LlmGateway__Retention__WorkerEnabled"], "false")

    def test_topology_changes_stop_before_start(self):
        for mutate in (lambda m: m["services"].pop("redis"),
                       lambda m: m["services"]["api"].update(ports=[8080]),
                       lambda m: m["networks"][roll.NETWORK].update(external=False)):
            data = model()
            mutate(data)
            with self.assertRaises(RuntimeError):
                roll.relay_model(data, RELAY)
        with self.assertRaises(RuntimeError):
            roll.relay_config(CONF.replace("http://api:", "http://another:"), RELAY)

    def test_all_public_upstreams_switch_together(self):
        conf = roll.relay_config(CONF, RELAY)
        for host in ("llmgw-serve", "llmgw-serve-b", "api", "llmgw", "llmgw-web"):
            self.assertIn(f"{RELAY}-{host}:", conf)
        self.assertNotRegex(conf, r"(?m)^\s*(?:server |proxy_pass http://)(?:api|llmgw[\w-]*):")
        self.assertIn("proxy_pass http://llmgw_serving;", conf)
        self.assertIn("root /usr/share/nginx/html/current;", conf)

    def test_waits_for_last_worker_and_checks_version(self):
        with patch.object(roll, "docker", return_value="branches/next.conf"), \
                patch.object(roll, "workers", side_effect=[{1, 2}, {1, 2, 3}, {2, 3}, {3}]), \
                patch.object(roll.time, "sleep") as sleep, \
                patch.object(roll, "fetch", side_effect=['{"actualCommit":"a"}', "ok"]):
            roll.rotate("gateway", "branches/next.conf", "a")
            self.assertEqual(sleep.call_count, 2)

    def test_only_renew_the_outgoing_pool_after_nginx_stops_accepting(self):
        active = "PID COMMAND\n 123 nginx: worker process\n 456 nginx: worker process"
        closing = active.replace("123 nginx: worker process", "123 nginx: worker process is shutting down")
        with patch.object(roll, "docker", side_effect=[active, closing, "app", "original", "1", "",
                                                        closing, "relayapi", ""]) as docker:
            roll.renew_subscriptions("gateway", {"123"}, RELAY, True)
            self.assertEqual(docker.call_count, 1)
            roll.renew_subscriptions("gateway", {"123"}, RELAY, True)
            roll.renew_subscriptions("gateway", {"123"}, RELAY, False)
            calls = [c.args for c in docker.call_args_list]
            self.assertIn("label=com.docker.compose.project=app", calls[3])
            self.assertIn("label=com.docker.compose.service=api", calls[3])
            self.assertIn("label=" + roll.OWNER + "=" + RELAY, calls[7])
            self.assertEqual([(c[1], c[-1]) for c in calls if c[0] == "exec"],
                             [(name, roll.RENEWAL_MARKER) for name in ("original", "relayapi")])
        with patch.object(roll, "docker", side_effect=[closing, "app", "legacy", "<no value>"]) as docker:
            roll.renew_subscriptions("gateway", {"123"}, RELAY, True)
            self.assertFalse(any(c.args[0] == "exec" for c in docker.call_args_list))
        with patch.object(roll, "docker", side_effect=[closing, "app", "a\nb"]):
            with self.assertRaisesRegex(RuntimeError, "唯一"):
                roll.renew_subscriptions("gateway", {"123"}, RELAY, True)

    def test_last_legacy_socket_requires_matching_proxy_ends_and_no_extra_requests(self):
        header = "sl local_address remote_address st\n"
        client = "0: 01010101:0050 01010102:AAAA 01 x x x x x 23\n"
        upstream = "1: 01010101:BBBB 01010103:1F90 01 x x x x x 24\n"
        api = "2: 0000000000000000FFFF000001010103:1F90 0000000000000000FFFF000001010101:BBBB 01 x x x x x 25\n"
        for view, valid in [(api, True), (api + api.replace("25", "26"), False),
                            (api.replace("BBBB", "ABCD"), False), (api.replace(" 01 ", " 08 "), False)]:
            with patch.object(roll, "docker", side_effect=[header + client + upstream + header, header * 2 + view]):
                self.assertEqual(roll.legacy_pair("gw", "api"), ({"23"}, ("25", "24")) if valid else None)
        with patch.object(roll, "docker", return_value=header):
            with self.assertRaisesRegex(RuntimeError, "全部 TCP"):
                roll.legacy_pair("gw", "api")

    def test_idle_proof_rejects_uploads_swapped_sockets_and_unverified_or_busy_renderer(self):
        initial = ({"film", "upload"}, ("a", "g"))
        health = dict(ready=True, idle=True, dispatch=True, transport="cos")
        for clients, sockets, changes, valid in [
            ({"film", "new"}, ("a", "g"), {}, True),
            ({"film", "upload"}, ("a", "g"), {}, False),
            ({"new"}, ("a", "g"), {}, False),
            ({"film"}, ("b", "g"), {}, False),
            ({"film"}, ("a", "b"), {}, False),
            ({"film"}, ("a", "g"), {"ready": False}, False),
            ({"film"}, ("a", "g"), {"idle": False}, False),
            ({"film"}, ("a", "g"), {"dispatch": False}, False),
        ]:
            with patch.object(roll, "legacy_pair", return_value=(clients, sockets)), \
                    patch.object(roll, "docker", return_value=json.dumps({**health, **changes})):
                self.assertEqual(roll.legacy_idle("gw", "api", initial, "worker"), valid)
        for error in [RuntimeError("503"), subprocess.TimeoutExpired("probe", 4), "invalid"]:
            with patch.object(roll, "docker", side_effect=[error]):
                self.assertFalse(roll.legacy_idle("gw", "api", initial, "worker"))

    def test_clients_on_new_worker_do_not_pin_the_old_worker(self):
        with patch.object(Path, "read_text", return_value="nginx\n"), \
                patch.object(Path, "iterdir", return_value=["socket:[1]", "socket:[2]", "pipe:[3]"]), \
                patch.object(roll.os, "readlink", side_effect=lambda path: path):
            self.assertTrue(roll.sole_client("123", "1", {"2", "3"}))
            self.assertFalse(roll.sole_client("123", "8", {"2", "3"}))
            self.assertFalse(roll.sole_client("123", "1", {"3", "4"}))
        with patch.object(Path, "read_text", side_effect=PermissionError):
            self.assertFalse(roll.sole_client("123", "1", {"2", "3"}))

    def test_rollback_to_unchanged_api_does_not_wait_for_its_own_renderer(self):
        with TemporaryDirectory() as root, patch.object(roll, "workers") as workers, \
                patch.object(roll, "wait_renderer") as renderer, patch.object(roll, "probe"):
            directory = Path(root)
            (directory / "containers.json").write_text('{"api":{"compose":"old.json"}}')
            (directory / "old.json").write_text('{"services":{"api":{"environment":{"Deployment__HandoffDirectory":"dir"}}}}')
            record = directory / "draining.json"
            record.write_text('{"workers":["old"],"idleRenderer":true}')
            args = SimpleNamespace(checkpoint=directory, gateway="gw", warmup_seconds=30, commit="o", design="required")
            roll.legacy_rollback(args, True)
            roll.ready(args, "")
            workers.assert_not_called()
            renderer.assert_not_called()
            self.assertTrue(record.exists())

    def test_legacy_idle_must_still_hold_after_chat_drain_and_confirm_reconnect_after_replacement(self):
        destination = f"branches/{RELAY}.conf"
        for final, enabled in ((False, True), (True, True), (True, False)):
            with TemporaryDirectory() as root, patch.object(roll, "docker", return_value=destination), \
                    patch.object(roll, "workers", return_value={"old", "new"}) as workers, \
                    patch.object(roll, "renew_subscriptions", return_value="original"), \
                    patch.object(roll, "legacy_pair", return_value=({"client"}, ("a", "g"))), \
                    patch.object(roll, "legacy_idle", side_effect=[True, final]), \
                    patch.object(roll, "film_queue_empty", return_value=True), \
                    patch.object(roll, "wait_turns") as turns, patch.object(roll, "wait_renderer") as renderer, \
                    patch.object(roll, "fetch", side_effect=['{"actualCommit":"n"}', "ok"]), \
                    patch.object(roll.time, "monotonic", side_effect=[0, 4, 16, 541]), patch.object(roll.time, "sleep"):
                directory = Path(root)
                (directory / "film-original").touch()
                if enabled:
                    (directory / "film-target").touch()
                (directory / "containers.json").write_text('{"api":{"id":"original"}}')
                workers.side_effect = [{"old"}, {"old", "new"}, {"old", "new"}, {"old", "new"}]
                if not final:
                    with self.assertRaisesRegex(RuntimeError, "尚未排空"):
                        roll.rotate("gw", destination, "n", directory, RELAY)
                else:
                    roll.rotate("gw", destination, "n", directory, RELAY)
                turns.assert_called_once()
                renderer.assert_not_called()
                record = directory / "draining.json"
                self.assertEqual(bool(json.loads(record.read_text()).get("idleRenderer")), final)
                if final:
                    workers.side_effect = [{"old", "new"}, {"new"}]
                    roll.time.monotonic.side_effect = [20, 21]
                    with patch.object(roll, "probe"):
                        roll.ready(SimpleNamespace(checkpoint=directory, gateway="gw", warmup_seconds=30,
                                                   commit="n", design="required"), "")
                    self.assertEqual(renderer.call_count, int(enabled))
                    self.assertFalse(record.exists())

    def test_renderer_repair_rejects_standby_or_disconnected(self):
        with patch.object(roll.time, "monotonic", side_effect=[0, 1, 76]), patch.object(roll.time, "sleep"), \
                patch.object(roll, "fetch", side_effect=[RuntimeError(), '{"ready":true,"dispatch":false}']):
            with self.assertRaisesRegex(RuntimeError, "配对"):
                roll.wait_renderer("gw", 100)

    def test_notification_creates_and_replaces_file_without_following_links(self):
        def local(*args):
            self.assertEqual(args[:2], ("exec", "api"))
            subprocess.run(args[2:], check=True)

        with TemporaryDirectory() as root, patch.object(roll, "docker", side_effect=local):
            marker = Path(root) / "renew"
            with patch.object(roll, "RENEWAL_MARKER", str(marker)):
                roll.signal_api("api")
                before = marker.stat()
                self.assertEqual(before.st_mode & 0o777, 0o600)
                roll.signal_api("api")
                self.assertNotEqual(before.st_ino, marker.stat().st_ino)
                reference = Path(root) / "reference"
                marker.rename(reference)
                marker.symlink_to(reference)
                roll.signal_api("api")
                self.assertFalse(marker.is_symlink())
                self.assertTrue(reference.is_file())
                self.assertEqual(sorted(p.name for p in Path(root).iterdir()), ["reference", "renew"])

    def test_notifying_subscribers_is_never_proof_of_drain(self):
        destination = f"branches/{RELAY}.conf"
        with TemporaryDirectory() as root, patch.object(roll, "docker", return_value=destination), \
                patch.object(roll, "report_drain") as report, patch.object(roll, "report_requests") as requests, \
                patch.object(roll, "renew_subscriptions") as notify, \
                patch.object(roll, "wait_turns") as turns, \
                patch.object(roll, "workers", side_effect=[{"1"}, {"1"}, {"1", "2"}, {"1", "2"}, {"1", "2"}]), \
                patch.object(roll.time, "monotonic", side_effect=[0, 5, 7, 38, roll.DRAIN_SECONDS + 1]), \
                patch.object(roll.time, "sleep"):
            with self.assertRaisesRegex(RuntimeError, "排空"):
                roll.rotate("gateway", destination, "new", Path(root), RELAY)
            self.assertEqual(notify.call_count, 2)
            notify.assert_called_with("gateway", {"1"}, RELAY, True)
            report.assert_called_once_with("gateway", 38)
            requests.assert_called_once_with(Path(root), 38)
            turns.assert_not_called()
            self.assertEqual(json.loads((Path(root) / "draining.json").read_text())["workers"], ["1"])

    def test_api_renewal_contract_is_scoped_to_resumable_subscriptions(self):
        api = ROOT / "prd-api/src/PrdAgent.Api"
        self.assertIn(roll.RENEWAL_MARKER, (api / "Services/Streaming/ReleaseSubscription.cs").read_text())
        consumers = {p.name for p in (api / "Controllers").rglob("*.cs") if "release.ShouldReconnect" in p.read_text()}
        self.assertEqual(consumers, {"ChangelogController.cs", "GroupsController.cs", "ChatRunsController.cs",
                                     "InfraAgentSessionsController.cs"})
        self.assertIn("STREAM_RECONNECT", (api / "Controllers/Api/InfraAgentSessionsController.cs").read_text())

    def test_failed_reload_or_busy_stream_never_permits_retirement(self):
        with patch.object(roll, "docker", return_value="branches/next.conf") as docker, \
                patch.object(roll, "workers", return_value={1}), \
                patch.object(roll.time, "monotonic", side_effect=[0, roll.DRAIN_SECONDS + 1]):
            with self.assertRaisesRegex(RuntimeError, "排空"):
                roll.rotate("gateway", "branches/next.conf", "a")
            self.assertFalse(any("stop" in call.args for call in docker.call_args_list))
        with patch.object(roll, "docker", return_value="unrecognized"):
            with self.assertRaises(RuntimeError):
                roll.workers("gateway")

    def test_undo_waits_for_relay_only_and_keeps_the_original_long_stream(self):
        with TemporaryDirectory() as root, patch.object(roll, "docker", return_value="relay") as docker, \
                patch.object(roll, "wait_turns"), \
                patch.object(roll, "workers", side_effect=[{1}, {1, 2}, {1, 2}, {1, 3}]), \
                patch.object(roll.time, "monotonic", side_effect=[0, roll.DRAIN_SECONDS + 1, 600]), \
                patch.object(roll, "fetch", side_effect=['{"actualCommit":"old"}', "ok"]):
            with self.assertRaisesRegex(RuntimeError, "排空"):
                roll.rotate("gateway", "relay", "new", Path(root))
            docker.return_value = "permanent"
            roll.rotate("gateway", "permanent", "old", Path(root))
            self.assertFalse((Path(root) / "draining.json").exists())
            self.assertFalse(any("stop" in call.args for call in docker.call_args_list))

    def test_detached_turns_block_retirement_even_after_workers_exit(self):
        results = [SimpleNamespace(returncode=code, stdout=value)
                   for code, value in [(0, "MAP_TURNS_DRAINED"), (0, ""), (42, ""), (1, "")]]
        with TemporaryDirectory() as root, patch.object(roll.time, "monotonic", return_value=5), \
                patch.object(roll.runpy, "run_path") as script:
            (Path(root) / "containers.json").write_text(json.dumps({"mongodb": {"id": "data"}}))
            mongo = Mock(side_effect=results)
            script.return_value = {"run_mongosh": mongo, "resolve_connection": Mock(), "default_runner": Mock()}
            roll.wait_turns(Path(root), 10, RELAY, True)
            self.assertIn("DeploymentSlug:null", mongo.call_args.args[1][1])
            self.assertIn('RunningTurnRelayId:{"$ne": "' + RELAY + '"}', mongo.call_args.args[1][1])
            for _ in range(3):
                with self.assertRaisesRegex(RuntimeError, "对话"):
                    roll.wait_turns(Path(root), 10, RELAY, False)
                self.assertIn('RunningTurnRelayId:"' + RELAY + '"', mongo.call_args.args[1][1])

    def test_failed_new_relay_cannot_veto_restoring_the_last_good_version(self):
        route = DEPLOY[DEPLOY.index("route_to_relay() {"):DEPLOY.index("reload_active_gateway() {")]
        restore = DEPLOY[DEPLOY.index("restore_production_runtime() {"):DEPLOY.index("write_static_only_rollback_evidence() {")]
        with TemporaryDirectory() as root:
            result = subprocess.run(["sh", "-eu"], input=route + restore + r"""
release_relay=relay apps_replaced=1 relay_serving=0 relay_drained=1
runtime_rollback_dir=. active_nginx_conf_root=. compose_dotenv_file=./test.env
STATIC_RELEASE_SWITCH_PERFORMED=0 compose_project_name=app gateway_service=gateway
COMPOSE=compose rollback_runtime_identity=old gateway_container_id=gateway
handoff() { echo "$1"; [ "$1" != check-relay ]; }
compose_run() { echo gateway; }
reload_active_gateway() { echo reload; }
python3() { echo "$2"; }
if route_to_relay; then exit 11; fi
restore_production_runtime
""", cwd=root, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines(), ["check-relay", "check-relay", "restore", "ready", "reload"])

    def test_only_known_out_of_scope_design_failure_is_deferred(self):
        replies = ['{"actualCommit":"new"}', '{"success":true,"data":{}}'] + ["ok"] * 6 + [RuntimeError("design")]
        with patch.object(roll, "fetch", side_effect=replies * 3), \
                patch.object(roll, "docker", side_effect=["true/unhealthy", "false/unhealthy"]):
            with self.assertRaisesRegex(RuntimeError, "design"):
                roll.probe("gateway", "", "new")
            roll.probe("gateway", "", "new", "existing-fault")
            with self.assertRaisesRegex(RuntimeError, "设计"):
                roll.probe("gateway", "", "new", "existing-fault")

    def test_legacy_rollback_always_resumes_even_when_restore_fails(self):
        restore = DEPLOY[DEPLOY.index("restore_production_runtime() {"):DEPLOY.index("write_static_only_rollback_evidence() {")]
        with TemporaryDirectory() as root:
            result = subprocess.run(["sh", "-eu"], input=restore + r"""
release_relay=relay apps_replaced=1 relay_serving=1 relay_drained=0
runtime_rollback_dir=. active_nginx_conf_root=. compose_dotenv_file=./test.env
STATIC_RELEASE_SWITCH_PERFORMED=0 compose_project_name=app gateway_service=gateway COMPOSE=compose
handoff() { echo "$1"; }
python3() { echo "$2"; return 1; }
restore_production_runtime
""", cwd=root, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout.splitlines(), ["pause-legacy", "restore", "resume-legacy"])

    def test_do_not_cut_over_on_an_old_commit_or_failed_business_path(self):
        for replies in (['{"actualCommit":"old"}'], ['{"actualCommit":"new"}', '{"success":false}']):
            with patch.object(roll, "fetch", side_effect=replies):
                with self.assertRaises(RuntimeError):
                    roll.probe("gateway", RELAY + "-", "new")

    def test_cleanup_limited_to_generated_project_and_release_label(self):
        with patch.object(roll, "docker", side_effect=["temp1\ntemp2", "", ""]) as docker, \
                patch.object(Path, "unlink"):
            roll.cleanup(SimpleNamespace(relay=RELAY, config=Path("relay.conf")))
            self.assertIn("label=com.docker.compose.project=" + RELAY, docker.call_args_list[0].args)
            self.assertIn("label=" + roll.OWNER + "=" + RELAY, docker.call_args_list[0].args)
            self.assertEqual(docker.call_args_list[-1].args, ("rm", "temp1", "temp2"))


if __name__ == "__main__":
    unittest.main()
