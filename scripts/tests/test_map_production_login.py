"""Exercise the real deployment hook with an isolated environment and a fake Compose."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
DEPLOY = (ROOT / "exec_dep.sh").read_text(encoding="utf-8")
TARGET = {
    "CDS_PROJECT_ID": "prd-agent",
    "CDS_TARGET_ID": "rt_map_prod_managed_20260720",
    "PRD_AGENT_PUBLIC_BASE_URL": "https://map.ebcone.net",
}
REGISTRATION = {
    "MAP_CDS_SSO_ENABLED": "true",
    "MAP_CDS_SSO_ISSUER": "https://cds.miduo.org/api/oidc",
    "MAP_CDS_SSO_CLIENT_ID": "cds-site:project:prd-agent",
    "MAP_CDS_SSO_REDIRECT_URI": "https://map.ebcone.net/api/v1/auth/cds/callback",
}


class ProductionLogin(unittest.TestCase):
    def compose(self, dotenv="", **overrides):
        # Extract the call site too. A helper left unwired must fail this test.
        start = DEPLOY.index("configure_map_production_login() {")
        helper = DEPLOY[start:DEPLOY.index("\n}", start) + 2]
        capture = DEPLOY.index("\n  capture_production_runtime\n")
        call = DEPLOY.index("\n  (\n    configure_map_production_login\n", capture)
        invocation = DEPLOY[call:DEPLOY.index("\n  )", call) + 4]
        cmd = helper + """
compose_run() {
  test "$*" = "up -d --force-recreate api"
  env > observed
}
release_services=api
""" + invocation + "\nenv > after\n"
        env = {"PATH": os.environ["PATH"], "compose_dotenv_file": "production.env", **TARGET, **overrides}
        with tempfile.TemporaryDirectory() as tmp:
            config = Path(tmp, "production.env")
            if dotenv is not None:
                config.write_bytes(dotenv.encode())
            subprocess.run(["sh", "-euc", cmd], cwd=tmp, env=env, check=True, capture_output=True)
            if dotenv is None:
                self.assertFalse(config.exists())
            else:
                self.assertEqual(config.read_bytes(), dotenv.encode())
            def sso(name):
                return dict(line.split("=", 1) for line in Path(tmp, name).read_text().splitlines()
                            if line.startswith("MAP_CDS_SSO_"))
            self.assertEqual(sso("after"), {k: v for k, v in overrides.items() if k in REGISTRATION})
            return sso("observed")

    def test_only_registered_site_gets_all_four_public_values(self):
        for suffix in ("", "/"):
            self.assertEqual(self.compose("# MAP_CDS_SSO_ENABLED=false\nOTHER=1\n",
                                          PRD_AGENT_PUBLIC_BASE_URL=TARGET["PRD_AGENT_PUBLIC_BASE_URL"] + suffix),
                             REGISTRATION)
        compose = (ROOT / "docker-compose.yml").read_text(encoding="utf-8")
        for key in REGISTRATION:
            self.assertIn("${" + key + ":-", compose)

    def test_other_targets_and_incomplete_metadata_are_unchanged(self):
        for key in TARGET:
            self.assertEqual(self.compose(**{key: ""}), {})
        self.assertEqual(self.compose(CDS_PROJECT_ID="another-project"), {})
        self.assertEqual(self.compose(CDS_TARGET_ID="staging"), {})
        for url in ("http://map.ebcone.net", "https://map.ebcone.net.example.org", "https://map.ebcone.net/path"):
            self.assertEqual(self.compose(PRD_AGENT_PUBLIC_BASE_URL=url), {})

    def test_explicit_or_partial_settings_always_take_priority(self):
        self.assertEqual(self.compose(None), {})
        for setting in ("MAP_CDS_SSO_ENABLED=false", "MAP_CDS_SSO_ENABLED: false",
                        "export MAP_CDS_SSO_ISSUER=''", ' "MAP_CDS_SSO_ENABLED" = 0',
                        "MAP_CDS_SSO_REDIRECT_URI=", "MapLogin__Origin=https://other.example.org"):
            self.assertEqual(self.compose("OTHER=1\r\n" + setting + "\r\n"), {})
        for key in REGISTRATION:
            self.assertEqual(self.compose(**{key: ""}), {key: ""})
        self.assertEqual(self.compose(MAP_CDS_SSO_ENABLED="false"), {"MAP_CDS_SSO_ENABLED": "false"})
        self.assertEqual(self.compose(MapLogin__Origin="https://other.example.org"), {})


if __name__ == "__main__":
    unittest.main()
