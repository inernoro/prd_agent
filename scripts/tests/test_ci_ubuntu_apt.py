#!/usr/bin/env python3
"""Fixture-only APT normalization and host APT and pinned browser consumer contracts."""

import importlib.util
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
HELPER = ROOT / 'scripts/ci/normalize-ubuntu-apt-sources.py'
WORKFLOW = ROOT / '.github/workflows/ci.yml'
spec = importlib.util.spec_from_file_location('ci_ubuntu_apt', HELPER)
apt = importlib.util.module_from_spec(spec)
spec.loader.exec_module(apt)


class UbuntuAptFixtures(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        (self.root / 'etc/apt/sources.list.d').mkdir(parents=True)

    def write(self, relative, text):
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(text.encode())
        return path

    def test_runner_deb822_mirror_file_covers_archive_and_same_file_security(self):
        original = '''# Preserve this source declaration.
Types: deb deb-src
URIs: mirror+file:/etc/apt/apt-mirrors.txt
Suites: noble noble-updates noble-backports
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: mirror+file:/etc/apt/apt-mirrors.txt
Suites: noble-security
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
'''
        path = self.write('etc/apt/sources.list.d/ubuntu.sources', original)
        path.chmod(0o640)
        result = subprocess.run([sys.executable, str(HELPER), '--root', str(self.root)], capture_output=True, text=True, check=True)
        actual = path.read_text()
        self.assertIn('normalized 1 source files', result.stdout)
        self.assertIn('URIs: https://archive.ubuntu.com/ubuntu\nSuites: noble noble-updates noble-backports', actual)
        self.assertIn('URIs: https://security.ubuntu.com/ubuntu\nSuites: noble-security', actual)
        self.assertEqual([line for line in actual.splitlines() if not line.startswith('URIs:')],
                         [line for line in original.splitlines() if not line.startswith('URIs:')])
        self.assertEqual(path.stat().st_mode & 0o777, 0o640)
        self.assertEqual(apt.prepare(self.root), 0, 'second normalization must be idempotent')
        self.assertEqual(path.read_text(), actual)

    def test_legacy_azure_sources_preserve_options_components_comments_and_third_party(self):
        original = '''# deb http://azure.archive.ubuntu.com/ubuntu jammy main
  deb [arch=amd64 signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] http://azure.archive.ubuntu.com/ubuntu/ jammy main universe # keep comment
 deb-src https://azure.archive.ubuntu.com/ubuntu jammy-security main
 deb http://us.archive.ubuntu.com/ubuntu jammy-updates main restricted
 deb [signed-by=/key/microsoft.gpg] https://packages.microsoft.com/repos/azure-cli jammy main
'''
        path = self.write('etc/apt/sources.list', original)
        extra = self.write('etc/apt/sources.list.d/ubuntu-extra.list', 'deb http://security.ubuntu.com/ubuntu jammy-security main\n')
        self.assertEqual(apt.prepare(self.root), 2)
        expected = original.replace('http://azure.archive.ubuntu.com/ubuntu/ jammy', 'https://archive.ubuntu.com/ubuntu jammy').replace('https://azure.archive.ubuntu.com/ubuntu jammy-security', 'https://security.ubuntu.com/ubuntu jammy-security').replace('http://us.archive.ubuntu.com/ubuntu jammy-updates', 'https://archive.ubuntu.com/ubuntu jammy-updates')
        self.assertEqual(path.read_text(), expected)
        self.assertEqual(extra.read_text(), 'deb https://security.ubuntu.com/ubuntu jammy-security main\n')

    def test_multiline_uri_fields_keep_inline_signing_key_and_third_party_byte_exact(self):
        original = '''Types: deb
URIs: http://azure.archive.ubuntu.com/ubuntu
 https://packages.microsoft.com/repos/code
Suites: noble
 noble-updates
Components: main universe
Enabled: no
Signed-By:
 -----BEGIN PGP PUBLIC KEY BLOCK-----
 .
 unchanged-key-content
 -----END PGP PUBLIC KEY BLOCK-----

Types: deb
URIs: https://third-party.example/ubuntu
Suites: noble
Signed-By: /key/third-party.gpg
'''
        path = self.write('etc/apt/sources.list.d/mixed.sources', original)
        apt.prepare(self.root)
        self.assertEqual(path.read_text(), original.replace('http://azure.archive.ubuntu.com/ubuntu', 'https://archive.ubuntu.com/ubuntu'))

    def test_unknown_or_authenticated_locations_are_never_rewritten(self):
        uris = ['https://archive.ubuntu.com.attacker.example/ubuntu', 'https://private.example/ubuntu',
                'https://user:credential@archive.ubuntu.com/ubuntu', 'https://archive.ubuntu.com:8443/ubuntu',
                'mirror+file:/etc/apt/private-mirrors.txt', 'http://azure.archive.ubuntu.com/other',
                'https://ports.ubuntu.com/ubuntu-ports']
        original = ''.join(f'deb {uri} noble main\n' for uri in uris)
        path = self.write('etc/apt/sources.list.d/third-party.list', original)
        self.assertEqual(apt.prepare(self.root), 0)
        self.assertEqual(path.read_text(), original)
        self.assertEqual(apt.canonical_uri('mirror+file:///etc/apt/apt-mirrors.txt'), 'https://archive.ubuntu.com/ubuntu')
        self.assertEqual(apt.canonical_uri('mirror+file:/etc/apt/apt-mirrors-security.txt'), 'https://security.ubuntu.com/ubuntu')

    def test_crlf_and_pgp_fields_are_preserved(self):
        original = 'Types: deb\r\nURIs: http://archive.ubuntu.com/ubuntu\r\nSuites: jammy\r\nComponents: main\r\nSigned-By: /key/ubuntu.gpg\r\n'
        path = self.write('etc/apt/sources.list.d/crlf.sources', original)
        apt.prepare(self.root)
        self.assertEqual(path.read_bytes().decode(), original.replace('http://archive.', 'https://archive.'))

    def test_bounded_acquisition_does_not_disable_package_or_tls_verification(self):
        apt.prepare(self.root)
        config = self.root / 'etc/apt/apt.conf.d/99-ci-network-bounds'
        directives = re.findall(r'^([^/\n][^\n]*);$', config.read_text(), re.MULTILINE)
        self.assertEqual(directives, ['Acquire::Retries "2"', 'Acquire::http::Timeout "20"', 'Acquire::https::Timeout "20"'])
        self.assertEqual(config.stat().st_mode & 0o777, 0o644)
        self.assertFalse((self.root / 'etc/apt/sources.list').exists(), 'do not invent repositories when none exist')
        result = subprocess.run([sys.executable, str(HELPER)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 2, 'root must be explicit; never default to the test host APT')

    def test_fixture_cannot_follow_source_or_config_symlinks_outside_root(self):
        outside = self.root / 'outside'
        sandbox = self.root / 'sandbox'
        outside.mkdir(); (sandbox / 'etc/apt/sources.list.d').mkdir(parents=True)
        source = outside / 'untouched.list'
        source.write_text('deb http://azure.archive.ubuntu.com/ubuntu noble main\n')
        link = sandbox / 'etc/apt/sources.list'
        link.symlink_to(source)
        with self.assertRaises(ValueError): apt.prepare(sandbox)
        self.assertIn('azure.archive', source.read_text())
        link.unlink()
        config_dir = sandbox / 'etc/apt/apt.conf.d'; config_dir.mkdir()
        config = config_dir / '99-ci-network-bounds'; config.symlink_to(outside / 'not-created')
        with self.assertRaises(ValueError): apt.prepare(sandbox)
        self.assertFalse((outside / 'not-created').exists())


    def test_kernel_mode_only_changes_managed_ubuntu_uris_and_retains_trust(self):
        original = '''Types: deb
URIs: mirror+file:/etc/apt/apt-mirrors.txt
Suites: noble noble-updates resolute
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
Check-Valid-Until: yes

Types: deb
URIs: https://security.ubuntu.com/ubuntu
Suites: noble-security resolute-security
Components: main universe
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
Check-Valid-Until: yes

Types: deb
URIs: https://packages.microsoft.com/repos/code
Suites: stable
Components: main
Signed-By: /key/microsoft.gpg
'''
        path = self.write('etc/apt/sources.list.d/ubuntu.sources', original)
        legacy = self.write('etc/apt/sources.list', 'deb [signed-by=/key/ubuntu.gpg check-valid-until=yes] http://azure.archive.ubuntu.com/ubuntu jammy-security main\n')
        subprocess.run([sys.executable, str(HELPER), '--root', str(self.root), '--mirror', 'kernel'], check=True, capture_output=True)
        expected = original.replace('mirror+file:/etc/apt/apt-mirrors.txt', 'https://mirrors.kernel.org/ubuntu').replace('https://security.ubuntu.com/ubuntu', 'https://mirrors.kernel.org/ubuntu')
        self.assertEqual(path.read_text(), expected)
        self.assertEqual(legacy.read_text(), 'deb [signed-by=/key/ubuntu.gpg check-valid-until=yes] https://mirrors.kernel.org/ubuntu jammy-security main\n')
        self.assertEqual(apt.prepare(self.root, 'kernel'), 0, 'fixed kernel output is idempotent')
        self.assertEqual((self.root / 'etc/apt/apt.conf.d/99-ci-network-bounds').read_text(), apt.NETWORK_BOUNDS)
        self.assertEqual(apt.canonical_uri('https://mirrors.kernel.org/debian', mirror='kernel'), 'https://mirrors.kernel.org/debian')
        self.assertEqual(apt.canonical_uri('https://private.example/ubuntu', mirror='kernel'), 'https://private.example/ubuntu')

    def test_explicit_canonical_can_restore_our_exact_kernel_output(self):
        path = self.write('etc/apt/sources.list', 'deb https://mirrors.kernel.org/ubuntu jammy main\ndeb https://mirrors.kernel.org/ubuntu jammy-security main\n')
        apt.prepare(self.root, 'canonical')
        self.assertEqual(path.read_text(), 'deb https://archive.ubuntu.com/ubuntu jammy main\ndeb https://security.ubuntu.com/ubuntu jammy-security main\n')

    def test_princeton_switches_archive_and_security_without_changing_apt_trust(self):
        original = '''Types: deb
URIs: https://archive.ubuntu.com/ubuntu
Suites: jammy jammy-updates
Components: main universe
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: https://security.ubuntu.com/ubuntu
Suites: jammy-security
Components: main universe
Check-Valid-Until: yes
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
'''
        path = self.write('etc/apt/sources.list.d/ubuntu.sources', original)
        mirror = 'https://mirror.math.princeton.edu/pub/ubuntu'
        expected = original.replace('https://archive.ubuntu.com/ubuntu', mirror)
        expected = expected.replace('https://security.ubuntu.com/ubuntu', mirror)
        self.assertEqual(apt.prepare(self.root, 'princeton'), 1)
        self.assertEqual(path.read_text(), expected)
        self.assertEqual(apt.prepare(self.root, 'princeton'), 0)
        self.assertEqual(apt.prepare(self.root, 'canonical'), 1)
        self.assertEqual(path.read_text(), original)

    def test_arbitrary_mirror_values_are_rejected_before_any_write(self):
        original = 'deb http://azure.archive.ubuntu.com/ubuntu noble main\n'
        path = self.write('etc/apt/sources.list', original)
        for mirror in ['https://untrusted.example/ubuntu', 'kernel-other', '']:
            with self.subTest(mirror=mirror):
                result = subprocess.run([sys.executable, str(HELPER), '--root', str(self.root), '--mirror', mirror], capture_output=True, text=True)
                self.assertEqual(result.returncode, 2)
                self.assertEqual(path.read_text(), original)
                self.assertFalse((self.root / 'etc/apt/apt.conf.d/99-ci-network-bounds').exists())
                with self.assertRaises(ValueError): apt.prepare(self.root, mirror)


class WorkflowAptWiring(unittest.TestCase):
    def test_browser_consumers_use_the_validated_lts_instead_of_moving_latest(self):
        source = WORKFLOW.read_text()
        for job_id in ['design-runtime-test', 'cds-framework-checks']:
            job = re.search(rf'(?ms)^  {job_id}:\n(.*?)(?=^  [a-z][a-z0-9-]*:|\Z)', source)
            self.assertIsNotNone(job)
            self.assertRegex(job[1], r'(?m)^    runs-on: ubuntu-24\.04$')

    def test_framework_browser_checks_still_gate_cds_branch_builds(self):
        source = WORKFLOW.read_text()
        job = re.search(r'(?ms)^  cds-framework-checks:\n(.*?)(?=^  [a-z][a-z0-9-]*:|\Z)', source)[1]
        self.assertIn("needs.changes.outputs.cds_framework == 'true'", job)
        self.assertIn("pnpm exec vitest run tests/web/design-v2-workspace.test.ts -t '已发布框架待采用时|框架采用页'", job)
        self.assertNotIn('continue-on-error', job)
        gate = re.search(r'(?ms)^  cds-build:\n(.*?)(?=^  [a-z][a-z0-9-]*:|\Z)', source)[1]
        self.assertRegex(gate, r'(?m)^    needs: .*cds-framework-checks')
        self.assertIn('needs.cds-branch-checks.result }}" == success', gate)
        self.assertIn('needs.cds-framework-checks.result }}" == success', gate)

    def test_design_browser_image_matches_the_locked_playwright_dependency(self):
        import json
        source = WORKFLOW.read_text()
        job = re.search(r'(?ms)^  design-runtime-test:\n(.*?)(?=^  [a-z][a-z0-9-]*:|\Z)', source)[1]
        package = json.loads((ROOT / 'design-runtime/opendesign/package.json').read_text())
        version = package['devDependencies'].get('playwright-core') or package.get('dependencies', {}).get('playwright-core')
        self.assertIn(f'image: mcr.microsoft.com/playwright:v{version}-noble@sha256:', job)
        self.assertRegex(job, r'image: mcr\.microsoft\.com/playwright:[^\n]+@sha256:[a-f0-9]{64}\n')
        self.assertIn('options: --init --shm-size=1g', job)
        self.assertNotIn('--privileged', job)
        self.assertNotIn('--ipc=host', job)
        self.assertIn('run: pnpm exec playwright-core install chromium', job)
        self.assertNotIn('--with-deps', job)
        self.assertNotIn('sudo ', job)
        self.assertNotIn('normalize-ubuntu-apt-sources.py', job)
        self.assertIn('run: pnpm test', job)

    def test_all_host_apt_consumers_explicitly_select_the_fixed_backup(self):
        source = WORKFLOW.read_text()
        self.assertEqual(source.count('scripts/ci/normalize-ubuntu-apt-sources.py" --root / --mirror canonical'), 4)

    def test_all_host_consumers_prepare_sources_before_unchanged_dependency_commands(self):
        source = WORKFLOW.read_text()
        helper = 'sudo python3 "${{ github.workspace }}/scripts/ci/normalize-ubuntu-apt-sources.py" --root /'
        steps = {
            'Install CDS framework browser fonts': [
                'sudo apt-get update', 'sudo apt-get install -y --no-install-recommends fonts-noto-cjk',
            ],
            'Install video test dependencies': ['sudo apt-get update', 'sudo apt-get install -y ffmpeg'],
            'Install browser regression dependencies': ['pnpm --dir cds exec playwright install --with-deps chromium'],
            'Start isolated loopback OpenSSH for release lifecycle tests': [
                'sudo apt-get update', 'sudo apt-get install -y --no-install-recommends openssh-server',
            ],
        }
        for name, commands in steps.items():
            with self.subTest(step=name):
                matches = re.findall(rf'(?ms)^      - name: {re.escape(name)}\n(.*?)(?=^      - name:|^  [a-zA-Z]|\Z)', source)
                self.assertEqual(len(matches), 1)
                step = matches[0]
                executable = '\n'.join(line for line in step.splitlines() if not line.lstrip().startswith('#'))
                timeout = re.search(r'(?m)^        timeout-minutes: ([0-9]+)$', step)
                self.assertIsNotNone(timeout)
                self.assertGreater(int(timeout[1]), 0)
                self.assertLessEqual(int(timeout[1]), 10)
                self.assertNotRegex(step, r'(?m)^        (?:continue-on-error|if):')
                self.assertIn(helper, executable)
                for command in commands:
                    self.assertIn(command, executable)
                    self.assertLess(executable.index(helper), executable.index(command))
        self.assertEqual(source.count(helper), len(steps))
        self.assertNotIn('sudo sed -i', source, 'the former partial Azure rewrite must not survive')

    def test_helper_changes_trigger_actual_host_jobs_and_fixture_guard_is_unconditional(self):
        source = WORKFLOW.read_text()
        helper = 'sudo python3 \"${{ github.workspace }}/scripts/ci/normalize-ubuntu-apt-sources.py\" --root /'
        consumers = set()
        for job in re.finditer(r'(?ms)^  ([a-z][a-z0-9-]*):\n(.*?)(?=^  [a-z][a-z0-9-]*:|\Z)', source):
            if helper not in job[2]:
                continue
            condition = re.search(r'(?m)^    if: (.+)$', job[2])
            self.assertIsNotNone(condition, f'APT consumer {job[1]} must declare its change filter')
            outputs = set(re.findall(r'needs\.changes\.outputs\.([a-z_]+)', condition[1]))
            # server_full combines the main branch condition and the service_tests path filter.
            if 'server_full' in outputs:
                self.assertRegex(source, r"(?m)^      server_full: .*steps\.filter\.outputs\.service_tests == 'true'")
                outputs.remove('server_full')
                outputs.add('service_tests')
            consumers.update(outputs - {'main_full'})
        self.assertEqual(consumers, {'server', 'service_tests', 'release_scripts', 'playwright_checks', 'cds', 'cds_framework'})
        for section in consumers:
            block = re.search(rf'(?ms)^            {section}:\n(.*?)(?=^            [a-z_]+:)', source)
            self.assertIsNotNone(block)
            self.assertIn("- 'scripts/ci/normalize-ubuntu-apt-sources.py'", block[1])
        layout = re.search(r'(?ms)^  repository-layout:\n(.*?)(?=^  [a-zA-Z])', source)
        self.assertIsNotNone(layout)
        self.assertNotRegex(layout[1], r'(?m)^    (?:if|needs):')
        self.assertIn('run: python3 scripts/tests/test_ci_ubuntu_apt.py', layout[1])


if __name__ == '__main__':
    unittest.main()
