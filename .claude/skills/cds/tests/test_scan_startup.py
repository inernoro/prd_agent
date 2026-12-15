"""Offline startup discovery must not echo source, YAML, paths or credentials."""

import json
import subprocess
import sys
from pathlib import Path

import pytest

CLI = Path(__file__).resolve().parents[1] / "cli" / "cdscli.py"
CANARY = "private-fixture-value"


def scan(root, *options, success=True):
    result = subprocess.run([sys.executable, str(CLI), "scan", str(root), "--signals-only", *options],
                            capture_output=True, text=True, timeout=10)
    assert CANARY not in result.stdout + result.stderr
    assert str(root) not in result.stdout + result.stderr
    assert (result.returncode == 0) == success
    return json.loads(result.stdout)


def test_existing_compose_never_suppresses_source_hints_or_echoes_credentials(tmp_path):
    repo = tmp_path / CANARY
    app = repo / "src" / "Api"
    app.mkdir(parents=True)
    (app / "Program.cs").write_text(f'builder.AddApollo().AddNamespace("{CANARY}");')
    (app / "Cache.cs").write_text('var conn = configuration["RedisConnStr"];')
    contract = repo / "cds-compose.yml"
    contents = f"services:\n  app:\n    environment:\n      Apollo__MetaServer: {CANARY}\n"
    contract.write_text(contents)
    # A stale development Compose isn't evidence that CDS already runs Redis.
    (repo / "docker-compose.yml").write_text("services:\n  redis:\n    image: redis:7\n")

    assert scan(repo)["data"] == {"signals": {"startup": {
        "source": {"configProviders": ["apollo"], "dependencies": ["redis"]},
        "compose": {"configProviders": ["apollo"], "dependencies": []},
        "filesRead": 3,
        "partial": False,
    }}}
    assert contract.read_text() == contents


def test_local_legacy_scan_still_preserves_yaml_and_reports_new_hints(tmp_path):
    contract = "services:\n  app:\n    image: example/app\n"
    (tmp_path / "cds-compose.yml").write_text(contract)
    (tmp_path / "appsettings.json").write_text('{"Apollo": {"MetaServer": "example.invalid"}}')
    result = subprocess.run([sys.executable, str(CLI), "scan", str(tmp_path)],
                            capture_output=True, text=True, check=True, timeout=10)
    data = json.loads(result.stdout)["data"]
    assert data["yaml"] == contract
    assert data["signals"]["startup"]["source"]["configProviders"] == ["apollo"]


def test_non_cds_compose_uses_separate_hints_without_generating_yaml(tmp_path):
    (tmp_path / "docker-compose.dev.yml").write_text(f"services:\n  redis:\n    image: redis:7\n# {CANARY}")
    (tmp_path / "application.yml").write_text("spring.cloud.nacos.config.server-addr: example.invalid")
    (tmp_path / "main.ts").write_text('import { ApolloClient } from "@apollo/client";')
    (tmp_path / "node_modules").mkdir()
    (tmp_path / "node_modules" / "demo.ts").write_text("RedisConnStr AddApollo")
    hints = scan(tmp_path)["data"]["signals"]["startup"]
    assert hints["source"] == {"configProviders": ["nacos"], "dependencies": []}
    assert hints["compose"] == {"configProviders": [], "dependencies": ["redis"]}
    assert not (tmp_path / "cds-compose.yml").exists()


def test_untrusted_symlink_and_oversized_file_never_report_complete_scan(tmp_path):
    repo = tmp_path / "app"
    repo.mkdir()
    outside = tmp_path / CANARY
    outside.write_text("AddApollo()")
    (repo / "Program.cs").symlink_to(outside)
    (repo / "cds-compose.yml").symlink_to(outside)
    (repo / "large.go").write_text("x" * (256 * 1024) + "RedisConnStr")
    hints = scan(repo)["data"]["signals"]["startup"]
    assert hints["partial"] is True
    assert hints["filesRead"] == 1
    assert hints["source"] == hints["compose"] == {"configProviders": [], "dependencies": []}


@pytest.mark.parametrize("options", [("--apply-to-cds", CANARY), ("--output", CANARY), ("--force-rescan",)])
def test_read_only_scan_rejects_conflicting_modes(tmp_path, options):
    result = scan(tmp_path, *options, success=False)
    assert "--signals-only" in result["error"]
    assert not list(tmp_path.iterdir())


def test_dotnet_prebuilt_without_source_reports_package_hints_only(tmp_path):
    (tmp_path / "Api.deps.json").write_text(json.dumps({
        "libraries": {"StackExchange.Redis/2": {}, "Com.Ctrip.Framework.Apollo/1": {}, CANARY: {}}
    }))
    hints = scan(tmp_path)["data"]["signals"]["startup"]
    assert hints["source"] == {"configProviders": ["apollo"], "dependencies": ["redis"]}
