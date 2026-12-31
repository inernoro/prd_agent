"""Keep MAP public URLs independent of the last HTTP hop inside production."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
COMPOSE = ROOT / "docker-compose.yml"


class ProductionOrigin(unittest.TestCase):
    def test_public_base_reaches_api_only_in_production(self):
        # Production requires this input. Standalone Compose still allows it to be unset.
        deploy = (ROOT / "exec_dep.sh").read_text(encoding="utf-8")
        self.assertIn("PRD_AGENT_PUBLIC_BASE_URL is required for production deployment", deploy)
        api = COMPOSE.read_text(encoding="utf-8").split("\n  api:\n", 1)[1].split("\n    volumes:", 1)[0]
        self.assertIn("      - ServerUrl=${PRD_AGENT_PUBLIC_BASE_URL:-}", api.splitlines())
        self.assertNotIn("PRD_AGENT_PUBLIC_BASE_URL", (ROOT / "cds-compose.yml").read_text(encoding="utf-8"))

    @unittest.skipUnless(shutil.which("docker"), "Docker Compose CLI required for rendering")
    def test_rendered_api_uses_release_origin_not_gateway_home(self):
        # Render only, without a daemon, the machine's .env or real credentials.
        origin = "https://map.example.org"
        env = {key: os.environ[key] for key in ("PATH", "HOME", "SystemRoot", "USERPROFILE") if key in os.environ}
        env.update(PRD_AGENT_PUBLIC_BASE_URL=origin, LLMGW_MAP_HOME_URL="https://other.example.org",
                   API_KEY_CRYPTO_SECRET="fixture", LLMGW_SERVE_KEY="fixture", LLMGW_JWT_SECRET="fixture")
        with tempfile.TemporaryDirectory() as directory:
            empty = Path(directory, "empty.env")
            empty.touch()
            result = subprocess.run(
                ["docker", "compose", "--env-file", str(empty), "-f", str(COMPOSE), "config", "--format", "json"],
                cwd=ROOT, env=env, check=True, capture_output=True,
            )
        api = json.loads(result.stdout)["services"]["api"]
        self.assertEqual(api["environment"]["ServerUrl"], origin)


if __name__ == "__main__":
    unittest.main()
