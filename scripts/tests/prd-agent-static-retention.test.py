#!/usr/bin/env python3
"""Run on an ephemeral reflink-enabled XFS in the release script job."""
import collections
import fcntl
import hashlib
import importlib.util
import os
import sys
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[2]
NAME = 'prd-agent-static-retention'
SPEC = importlib.util.spec_from_file_location('static_retention', REPO / 'scripts' / (NAME + '.py'))
job = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(job)
LIB = REPO / 'scripts/lib/static-release.sh'
BLOCK = 4096


class Reclamation(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=os.environ['STATIC_TEST_XFS'])
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.lock = self.root / 'production.lock'
        self.lock.touch(mode=0o600)
        self.targets = []
        self.files = []
        for i in 'abc':
            target = 'sha-' + i * 40 + '-20270101T090001Z-1'
            self.targets.append('.releases/' + target)
            assets = self.root / '.releases' / target / 'assets'
            assets.mkdir(parents=True)
            (assets.parent / 'index.html').write_text(i)
            name = 'lazy-page-' + i * 8 + '-' + i * 40 + '.js'
            self.files.append(assets / name)
        self.root.joinpath('current').symlink_to(self.targets[2])
        self.root.joinpath('previous').symlink_to(self.targets[1])
        for i, f in enumerate(self.files):
            f.write_bytes(b'a' * BLOCK + bytes([i + 1]) * BLOCK + b'z' * (128 * BLOCK) + b'tail')
            for version in self.targets[i+1:]:
                os.link(f, self.root / version / 'assets' / f.name)
        self.live = self.root / 'current' / 'assets'
        self.items = [self.live / f.name for f in self.files]
        for f in self.files:
            with f.open('rb') as fp:
                os.fsync(fp.fileno())

    def sweep(self, execute=True):
        result = collections.Counter()
        job.process(self.root, self.lock, execute, result)
        return result

    def snapshot(self):
        return {str(p.relative_to(self.root)): (job.identity(p.stat()), hashlib.sha256(p.read_bytes()).digest())
                for p in (self.root / '.releases').rglob('*') if p.is_file()}

    def test_real_xfs_partial_blocks_lazy_url_repeat_and_rollback(self):
        before = self.snapshot()
        dry = self.sweep(False)
        self.assertEqual(dry['candidateBytes'], 2 * 129 * BLOCK)
        self.assertEqual(dry['matchedBytes'], 0)
        self.assertEqual(before, self.snapshot())
        result = self.sweep()
        self.assertEqual(result['matchedBytes'], dry['candidateBytes'])
        self.assertEqual(result['verifiedFiles'], 2)
        self.assertEqual(self.snapshot(), before)
        again = self.sweep()
        self.assertEqual(again['matchedBytes'], 0)
        self.assertGreaterEqual(again['alreadySharedBytes'], result['matchedBytes'])
        print('real XFS', dict(result), 'second run', dict(again), flush=True)
        # The old tab has not fetched the first lazy chunk yet.
        self.assertEqual(self.items[0].read_bytes(), self.files[0].read_bytes())
        for version in [1, 0]:
            subprocess.run(['sh', '-eu', '-c', '. "$1"; static_release_rollback "$2" "$3"',
                            'rollback', str(LIB), str(self.root), self.targets[version]],
                           check=True, cwd=REPO)
            self.assertEqual(os.readlink(self.root / 'current'), self.targets[version])
            for path, old in zip(self.items, self.files):
                self.assertEqual(path.read_bytes(), old.read_bytes())
        # Writes to another release cannot mutate the original inode.
        baseline = self.files[0].read_bytes()
        with self.files[2].open('r+b') as f:
            f.write(b'other')
        self.assertEqual(baseline, self.files[0].read_bytes())

    def test_kernel_refuses_different_bytes(self):
        before = self.snapshot()
        with self.files[0].open('rb') as a, self.files[1].open('r+b') as b:
            with self.assertRaises(RuntimeError):
                job.share(a.fileno(), b.fileno(), BLOCK, BLOCK)
        self.assertEqual(before, self.snapshot())

    def test_legacy_previous_and_rollback_with_root_aliases(self):
        previous = self.root / 'previous'
        legacy = self.targets[2].replace('/sha-', '/legacy-sha-')
        (self.root / self.targets[1]).rename(self.root / legacy)
        previous.unlink()
        previous.symlink_to(legacy)
        old = self.root / 'assets'
        old.mkdir()
        for path in self.items:
            os.link(path, old / path.name)
        before = self.snapshot()
        self.assertEqual(self.sweep(False)['candidateBytes'], 2 * 129 * BLOCK)
        subprocess.run(['sh', '-eu', '-c', '. "$1"; static_release_rollback "$2" "$3"',
                        'rollback', str(LIB), str(self.root), legacy], check=True, cwd=REPO)
        self.assertEqual(os.readlink(self.root / 'current'), legacy)
        self.assertEqual(self.sweep()['matchedBytes'], 2 * 129 * BLOCK)
        for path in self.items:
            self.assertTrue(path.samefile(old / path.name))
            key = str(Path(self.targets[2]) / 'assets' / path.name)
            self.assertEqual(hashlib.sha256(path.read_bytes()).digest(), before[key][1])

    def test_reboot_creates_lock_without_replacing_or_following(self):
        self.lock.unlink()
        self.assertGreater(self.sweep(False)['candidateBytes'], 0)
        self.assertEqual(self.lock.stat().st_mode & 0o777, 0o600)
        self.lock.write_text('held by release wrapper')
        saved = self.lock.stat()
        with self.lock.open('a') as wrapper:
            fcntl.flock(wrapper, fcntl.LOCK_EX)
            with self.assertRaises(job.Busy):
                self.sweep()
        self.assertTrue(os.path.samestat(saved, self.lock.stat()))
        self.assertEqual(self.lock.read_text(), 'held by release wrapper')
        self.lock.unlink()
        self.lock.symlink_to(self.files[0])
        with self.assertRaises(OSError):
            self.sweep()

    def test_lock_and_changed_pointer_stop_before_writing(self):
        with self.lock.open('rb') as f, patch.object(job, 'share') as call:
            fcntl.flock(f, fcntl.LOCK_EX)
            with self.assertRaises(job.Busy):
                self.sweep()
            call.assert_not_called()
        real = job.matches
        def switch(*args):
            yield from real(*args)
            link = self.root / 'current'
            link.unlink()
            link.symlink_to(self.targets[0])
        with patch.object(job, 'matches', switch), patch.object(job, 'share') as call:
            with self.assertRaises(job.Busy):
                self.sweep()
            call.assert_not_called()

    def test_no_links_outside_release_tree_no_unknown_objects(self):
        external = self.root / 'unmanaged'
        os.link(self.files[1], external)
        self.files[2].unlink()
        self.files[2].symlink_to(external)
        (self.live / 'unversioned.js').write_bytes(external.read_bytes())
        (self.live / 'uploaded.data').write_bytes(external.read_bytes())
        before = external.read_bytes()
        with patch.object(job, 'share') as call:
            self.assertGreaterEqual(self.sweep()['excluded'], 2)
            call.assert_not_called()
        self.assertEqual(before, external.read_bytes())
        link = self.root / 'previous'
        link.unlink()
        link.symlink_to('..')
        with self.assertRaises(ValueError):
            self.sweep()

    def test_unavailable_kernel_facility_does_not_copy_or_discard(self):
        before = self.snapshot()
        with patch.object(job.fcntl, 'ioctl', side_effect=OSError('not supported')):
            with self.assertRaises(OSError):
                self.sweep()
        self.assertEqual(before, self.snapshot())

    def test_installed_path_and_schedule(self):
        installer = (REPO / 'scripts/prd-agent-install-disk-governance.sh').read_text()
        units = REPO / 'deploy/systemd'
        service = (units / (NAME + '.service')).read_text()
        timer = (units / (NAME + '.timer')).read_text()
        unit_root = next(line.split('=', 1)[1] for line in service.splitlines()
                         if line.startswith('ReadWritePaths='))
        self.assertTrue(Path(unit_root).is_absolute())
        self.assertTrue(unit_root.endswith('/deploy/web/dist'))
        self.assertIn('ExecStart=/usr/local/sbin/' + NAME + ' --root ' + unit_root + ' --execute', service)
        with patch.object(sys, 'argv', [NAME, '--root', str(self.root)]), patch.object(job, 'LOCK', self.lock):
            self.assertEqual(job.main(), 0)
        self.assertGreater(self.sweep(False)['candidateBytes'], 0)
        self.assertIn('SuccessExitStatus=75', service)
        self.assertIn('ReadWritePaths=/run/lock', service.splitlines())
        self.assertIn('OnCalendar=', timer)
        self.assertIn('Persistent=true', timer)
        self.assertIn('scripts/' + NAME + '.py" /usr/local/sbin/' + NAME, installer)
        self.assertIn(NAME + '.service ' + NAME + '.timer', installer)
        self.assertIn('systemctl enable --now ' + NAME + '.timer', installer)


if __name__ == '__main__':
    unittest.main(verbosity=2)
