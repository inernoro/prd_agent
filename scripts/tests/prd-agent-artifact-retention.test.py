import importlib.util
import datetime as dt
import fcntl
import os
import sys
import time
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import subprocess
import json

spec = importlib.util.spec_from_file_location('retention', Path(__file__).parents[1] / 'prd-agent-artifact-retention.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class ArtifactRetentionTests(unittest.TestCase):
    def test_running_and_two_rollbacks_survive_with_both_static_pointers(self):
        a, b, c, old = ('a'*40, 'b'*40, 'c'*40, 'd'*40)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for sha in (a,b):
                (root / ('sha-'+sha+'-stamp')).mkdir()
            (root/'current').symlink_to('sha-'+a+'-stamp')
            (root/'previous').symlink_to('sha-'+b+'-stamp')
            protected = m.protected_revisions([{'Config': {'Labels': {'org.opencontainers.image.revision': old}}}],
                [{'status':'success','releaseRef':'sha-'+s,'endedAt':str(3-i)} for i,s in enumerate((a,b,c))], root)
            self.assertEqual(protected, {a,b,c,old})
            (root/'previous').unlink()
            with self.assertRaises(RuntimeError):
                m.protected_revisions([], [], root)

    def test_images_exclude_other_apps_running_and_rollback(self):
        rows = [{'Repository':repo,'Tag':'sha-'+sha,'ID':id} for repo,sha,id in [
            ('ghcr.io/inernoro/prd_agent/prdagent-server','a'*40,'running'),
            ('ghcr.io/inernoro/prd_agent/prdagent-server','b'*40,'rollback'),
            ('ghcr.io/other/app','c'*40,'other'),
            ('get.miduo.org/ghcr.io/inernoro/prd_agent/prdagent-server','d'*40,'old')]]
        self.assertEqual(m.image_candidates(rows, {'b'*40}, {'running'}),
            ['get.miduo.org/ghcr.io/inernoro/prd_agent/prdagent-server:sha-'+'d'*40])

    def test_disappearing_container_retries_a_complete_inventory(self):
        containers = [{'Name':'/prdagent-api','State':{'Running':True}}]
        with tempfile.TemporaryDirectory() as tmp, patch.object(m, 'run', side_effect=[
            'removed-id', subprocess.CalledProcessError(1, ['docker','inspect']),
            'live-id', json.dumps(containers)]), patch.object(m, 'protected_revisions', return_value={'a'*40}):
            actual, _, protected = m.inventory(Path(tmp), Path(tmp))
            self.assertEqual(actual, containers)
            self.assertEqual(protected, {'a'*40})

    def test_mounts_nested_below_worktree_protect_the_entire_worktree(self):
        candidate = Path('/root/releases/version')
        self.assertTrue(m.contains_live_path(candidate, {candidate/'deploy/web/dist'}))
        self.assertFalse(m.contains_live_path(candidate, {Path('/root/releases/version-other')}))

    def test_bind_of_parent_or_nested_folder_blocks_pressure_reclamation(self):
        p = Path(tempfile.gettempdir()).resolve() / 'retention-fixture/release'
        for source in (p.parent, p, p / 'deploy'):
            with self.subTest(source=source):
                self.assertTrue(m.in_use(p, [{'Config': {}, 'Mounts': [{'Type': 'bind', 'Source': str(source)}]}]))


class SourcePressureTests(unittest.TestCase):
    """Real detached Git worktrees and symlinks; production evidence and Docker are fixtures."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.repo = self.root / 'prd_agent'
        self.evidence = self.root / 'evidence'
        self.evidence.mkdir()
        self.repo.mkdir()
        self.git('init', '-q')
        self.git('config', 'user.name', 'Retention Test')
        self.git('config', 'user.email', 'retention@example.invalid')
        link = self.repo / m.NGINX
        link.parent.mkdir(parents=True)
        link.symlink_to('branches/_disconnected.conf')
        (self.repo / '.gitignore').write_text('*.ignored\n')
        (self.repo / 'source').write_text('original')
        self.git('add', '.')
        self.revs, self.paths = [], []
        self.old = time.time() - 3 * 86400
        written = dt.datetime.fromtimestamp(self.old, dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
        for i in range(5):
            self.git('commit', '-q', '--allow-empty', '-m', 'release-' + str(i))
            rev = self.git('rev-parse', 'HEAD')
            self.revs.append(rev)
            self.receipt(i, rev, self.old + i)
            p = self.root / ('prd_agent_release_' + rev)
            self.paths.append(p)
            self.git('worktree', 'add', '-q', '--detach', str(p), rev)
            (p / m.NGINX).unlink()
            (p / m.NGINX).symlink_to('branches/_standalone.conf')
            base = 'get.miduo.org/ghcr.io/inernoro/prd_agent/prdagent-'
            (p / m.INTENT).write_text(
                f'RELEASE_TAG=sha-{rev}\nRELEASE_REF_TYPE=commit\nRELEASE_REF={rev}\nREPO=inernoro/prd_agent\n'
                f'PRD_AGENT_API_IMAGE={base}server:sha-{rev}\nPRD_AGENT_LLMGW_IMAGE={base}llmgw:sha-{rev}\n'
                f'PRD_AGENT_LLMGW_SERVE_IMAGE={base}llmgw-serve:sha-{rev}\n'
                f'PRD_AGENT_LLMGW_WEB_IMAGE={base}llmgw-web:sha-{rev}\n'
                f'PRD_AGENT_DESIGN_OPENDESIGN_IMAGE={base}design-opendesign:sha-{rev}\n'
                f'WRITTEN_AT_UTC={written}\n')
            for file in [p / '.git', p / m.INTENT]:
                os.utime(file, (self.old, self.old))
        self.static = self.repo / 'deploy/web/dist'
        for name, rev in zip(('current', 'previous'), reversed(self.revs)):
            folder = self.static / '.releases' / ('sha-' + rev + '-fixture')
            folder.mkdir(parents=True)
            (self.static / name).symlink_to(folder)
        self.containers = [{'Name': '/prdagent-api', 'State': {'Running': True},
                            'Config': {'Labels': {'org.opencontainers.image.revision': self.revs[-1]}}}]
        self.original_run = m.run
        runner = patch.object(m, 'run', side_effect=self.run_command)
        runner.start()
        self.addCleanup(runner.stop)
        # Keep tests independent of the CI host's /proc contents.
        usage = patch.object(m, 'in_use', return_value=False)
        self.in_use = usage.start()
        self.addCleanup(usage.stop)

    def receipt(self, i, rev, timestamp):
        (self.evidence / f'{i}.json').write_text(json.dumps({
            'releaseRef': 'sha-' + rev, 'status': 'success',
            'endedAt': dt.datetime.fromtimestamp(timestamp, dt.timezone.utc).isoformat()}))

    def git(self, *args):
        return subprocess.check_output(['git', '-C', str(self.repo), *args], text=True).strip()

    def run_command(self, *args, **kwargs):
        if args == ('docker', 'ps', '-aq'):
            return 'api'
        if args == ('docker', 'inspect', 'api'):
            return json.dumps(self.containers)
        self.assertEqual(args[0], 'git', 'pressure-only must not list or remove images')
        self.assertNotIn('--force', args)
        return self.original_run(*args, **kwargs)

    def cli(self, *args):
        with patch.object(sys, 'argv', ['retention', '--repo', str(self.repo), '--evidence-dir',
                          str(self.evidence), '--lock', str(self.root / 'release.lock'),
                          '--pressure-worktrees-only', *args]):
            m.main()

    def test_wired_service_dry_run_lock_and_stop_as_soon_as_space_recovers(self):
        base = Path(__file__).parents[2]
        unit = 'prd-agent-source-pressure'
        service = (base / f'deploy/systemd/{unit}.service').read_text()
        timer = (base / f'deploy/systemd/{unit}.timer').read_text()
        installer = (base / 'scripts/prd-agent-install-disk-governance.sh').read_text()
        self.assertIn('--pressure-worktrees-only --execute', service)
        self.assertIn('OnUnitInactiveSec=15min', timer)
        self.assertIn(f'{unit}.service {unit}.timer', installer)
        self.assertIn('systemctl enable --now ' + unit + '.timer', installer)
        with (self.root / 'release.lock').open('a') as lock, patch.object(m, 'free_mib') as free:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.cli('--execute')
            free.assert_not_called()
        with patch.object(m, 'free_mib', return_value=8192), patch.object(m, 'inventory') as inventory:
            self.cli('--execute')
            inventory.assert_not_called()
        with patch.object(m, 'free_mib', return_value=3100):
            self.cli()
            self.cli('--execute', '--minimum-age-days', '7')
        self.assertTrue(all(p.is_dir() for p in self.paths))
        with patch.object(m, 'free_mib', side_effect=lambda _: 8191 if self.paths[0].exists() else 8192):
            self.cli('--execute')
        self.assertFalse(self.paths[0].exists())
        self.assertTrue(all(p.is_dir() for p in self.paths[1:]))

    def test_actual_removal_stops_at_two_rollbacks_and_preserves_static(self):
        before = sorted(self.static.rglob('*'))
        (self.evidence / 'gateway-recurrence-cache-candidates.json').write_text(json.dumps([
            {'image': 'fixture', 'size': 123, 'created': 'old', 'tags': []}]))
        (self.evidence / 'gateway-recurrence-verified-image-cache.json').write_text(json.dumps([
            {'image': 'fixture', 'revision': self.revs[0], 'imageId': 'unused'}]))
        with patch.object(m, 'free_mib', return_value=3100):
            report = m.pressure_worktrees(self.repo, self.evidence, True)
        self.assertEqual(report['removedWorktrees'], self.revs[:2])
        self.assertTrue(all(p.is_dir() for p in self.paths[-3:]))
        self.assertEqual(sorted(self.static.rglob('*')), before)

    def test_unrecognized_list_or_partial_receipt_stops_before_cleanup(self):
        for name, record in [('receipt.json', []), ('partial.json', {'releaseRef': 'sha-' + self.revs[0]}),
                             ('gateway-recurrence-cache-candidates.json', [{'status': 'success'}])]:
            with self.subTest(name=name), patch.object(m, 'free_mib', return_value=3100):
                path = self.evidence / name
                path.write_text(json.dumps(record))
                with self.assertRaises(ValueError):
                    self.cli('--execute')
                self.assertTrue(all(p.is_dir() for p in self.paths))
                path.unlink()

    def test_historical_latest_and_tag_never_authorize_or_block_old_sha_cleanup(self):
        for i, ref in enumerate(('latest', 'v2.1.0', 'sha-' + self.revs[0])):
            (self.evidence / f'tag{i}.json').write_text(json.dumps({
                'releaseRef': ref, 'status': 'success', 'commandSemantics': 'tag:' + ref,
                'endedAt': dt.datetime.fromtimestamp(self.old - 60, dt.timezone.utc).isoformat()}))
        with patch.object(m, 'free_mib', return_value=3100):
            self.cli('--execute')
        self.assertEqual([p.exists() for p in self.paths], [False, False, True, True, True])

    def test_recent_tag_protects_rollback_and_malformed_commit_is_not_a_tag(self):
        path = self.evidence / 'tag.json'
        for stamp in (self.old + 2, time.time() - 30):
            path.write_text(json.dumps({'releaseRef': 'latest', 'status': 'success',
                             'endedAt': dt.datetime.fromtimestamp(stamp, dt.timezone.utc).isoformat()}))
            with patch.object(m, 'free_mib', return_value=3100):
                self.cli('--execute')
            self.assertTrue(all(p.is_dir() for p in self.paths))
        self.receipt('tag', 'short', self.old - 60)
        with patch.object(m, 'free_mib', return_value=3100), self.assertRaises(ValueError):
            self.cli('--execute')
        self.assertTrue(all(p.is_dir() for p in self.paths))

    def test_local_changes_ignored_file_lock_and_modified_marker_are_untouched(self):
        a, b = self.paths[:2]
        (a / 'source').write_text('manual')
        (b / 'local.ignored').write_text('keep')
        original = [(p / m.INTENT).read_bytes() for p in (a, b)]
        with patch.object(m, 'free_mib', return_value=2000):
            self.cli('--execute')
            self.assertEqual((a / 'source').read_text(), 'manual')
            self.assertEqual((b / 'local.ignored').read_text(), 'keep')
            self.assertEqual([(p / m.INTENT).read_bytes() for p in (a, b)], original)
            (a / 'source').write_text('original')
            (b / 'local.ignored').unlink()
            self.git('worktree', 'lock', str(a))
            (b / m.INTENT).write_bytes(original[1] + b'MANUAL=1\n')
            os.utime(b / m.INTENT, (self.old, self.old))
            self.cli('--execute')
        self.assertTrue(a.exists())
        self.assertTrue((b / m.INTENT).read_bytes().endswith(b'MANUAL=1\n'))
        self.assertEqual(os.readlink(a / m.NGINX), m.STANDALONE)

    def test_latest_success_and_checkout_both_need_to_be_old(self):
        self.receipt(6, self.revs[0], time.time() - 3600)
        for i in range(2, 5):
            self.receipt(i, self.revs[i], time.time() - 1800 + i)
        os.utime(self.paths[1] / '.git', None)
        with patch.object(m, 'free_mib', return_value=3100):
            self.cli('--execute')
        self.assertTrue(all(p.is_dir() for p in self.paths))
        (self.evidence / '6.json').write_text('{')
        with patch.object(m, 'free_mib', return_value=3100), self.assertRaises(ValueError):
            self.cli('--execute')
        self.assertTrue(all(p.is_dir() for p in self.paths))

    def test_stopped_container_and_new_live_user_block_removal(self):
        self.containers.append({'Config': {'Labels': {'org.opencontainers.image.revision': self.revs[0]}},
                                'Name': '/stopped', 'State': {'Running': False}})
        self.in_use.side_effect = [False, True]
        with patch.object(m, 'free_mib', return_value=3100), self.assertRaisesRegex(RuntimeError, 'Live state'):
            self.cli('--execute')
        self.assertTrue(all(p.is_dir() for p in self.paths))

    def test_git_refusal_restores_exact_generated_files(self):
        p = self.paths[0]
        marker = (p / m.INTENT).read_bytes()
        def refuse(*args, **kwargs):
            if 'remove' in args:
                raise subprocess.CalledProcessError(1, ['git', 'worktree', 'remove'])
            return self.run_command(*args, **kwargs)
        with patch.object(m, 'free_mib', return_value=3100), patch.object(m, 'run', side_effect=refuse), \
                self.assertRaises(subprocess.CalledProcessError):
            self.cli('--execute')
        self.assertEqual((p / m.INTENT).read_bytes(), marker)
        self.assertEqual(os.readlink(p / m.NGINX), m.STANDALONE)


if __name__ == '__main__': unittest.main()
