#!/usr/bin/env python3
"""Reject SSH escape paths before any production-side operation is possible."""
import importlib.util
import gzip
import hashlib
import io
import json
import os
import shutil
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('source_rpc', Path(__file__).resolve().parents[1] / 'prd-agent-backup-source-rpc.py')
rpc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rpc)
client_spec = importlib.util.spec_from_file_location('offsite', Path(rpc.__file__).with_name('prd-agent-linux-offsite-backup.py'))
offsite = importlib.util.module_from_spec(client_spec)
client_spec.loader.exec_module(offsite)


class StreamTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.backup = self.root / 'mirror'
        self.backup.mkdir()
        self.source = self.root / 'source'
        self.lock = self.root / 'source.lock'
        self.mem = self.root / 'meminfo'
        self.psi = self.root / 'pressure'
        self.mem.write_text('MemAvailable: 524288 kB\nSwapFree: 1048576 kB\n')
        self.psi.write_text('some avg10=5.01 avg60=4.91\nfull avg10=0.03 avg60=0.01\n')
        monitor = rpc.MEMORY_WATCH.replace('/proc/meminfo', str(self.mem)).replace('/proc/pressure/memory', str(self.psi))
        self.fixture_watch = monitor
        # Skip wall-clock delays only in the host handoff probe. The export
        # watchdog and interrupt tests below still use real processes/signals.
        monitor = 'if [[ $0 == backup-handoff ]]; then sleep() { :; }; fi\n' + monitor
        for setting, value in [('BASE', self.root), ('SOURCE_LOCK', self.lock), ('MEMORY_WATCH', monitor)]:
            arg = patch.object(rpc, setting, value)
            arg.start()
            self.addCleanup(arg.stop)
        # Stub only Docker. Exercise the sender, framing and receiver with real pipes.
        docker = self.root / 'docker'
        docker.write_text('#!' + os.sys.executable + '\nimport sys,gzip\n'
                          'if "mongosh" in sys.argv: print(\'{"admin":[],"llm_gateway":[],"prdagent":[]}\')\n'
                          'else: sys.stdout.buffer.write(gzip.compress(" ".join(sys.argv).encode()))\n')
        docker.chmod(0o700)
        env = patch.dict(os.environ, PATH=str(self.root) + os.pathsep + os.environ['PATH'])
        env.start()
        self.addCleanup(env.stop)
        alert = patch.object(rpc.syslog, 'syslog')
        self.alert = alert.start()
        self.addCleanup(alert.stop)

    def send(self):
        out = io.BytesIO()
        with patch.object(rpc, 'RESERVE', 0):
            rpc.stream_snapshot(self.source, out)
        state = {'status': (self.source / 'status').read_text().strip(),
                 'stream': json.loads((self.source / 'stream.json').read_text())}
        return out.getvalue(), state

    def test_real_frames_verify_independent_digests_and_no_production_archive(self):
        wire, state = self.send()
        sizes = offsite.receive_stream(io.BytesIO(wire), self.backup, 0)
        expected = offsite.check_stream(self.backup, state, sizes)
        self.assertEqual(len(expected), 4)
        self.assertFalse(list(self.source.glob('*.gz*')))
        for name in rpc.STREAM_ORDER:
            contents = gzip.decompress((self.backup / (name + '.archive.gz')).read_bytes())
            self.assertIn(b'--numParallelCollections=1', contents)
            self.assertIn(b'--collection log_archive_batches' if name == 'log-archive-index'
                          else ('--db ' + name).encode(), contents)
        rows = [dict(file=name, **details, gzipVerified=True) for name, details in expected.items()]
        receipt = dict(restoreStatus='passed', archives=rows[:-1], archiveMetadataSupplement=rows[-1],
                       coldArchiveReferencesVerified=True, restoreReportSha256='a' * 64)
        for bad in [dict(restoreStatus='failed'), dict(coldArchiveReferencesVerified=False),
                    dict(archives=rows[:2]), dict(archiveMetadataSupplement=dict(rows[-1], bytes=0))]:
            with self.assertRaises(ValueError):
                rpc.stream_receipt(self.source, {**receipt, **bad})
        self.assertFalse((self.source / 'offsite-restored.json').exists())
        rpc.stream_receipt(self.source, receipt)
        self.assertEqual(json.loads((self.source / 'offsite-restored.json').read_text()), receipt)

    def test_guard_stops_before_writing_and_detects_corruption(self):
        with patch.object(rpc, 'RESERVE', 1 << 62), self.assertRaises(RuntimeError):
            rpc.stream_snapshot(self.root / 'low', io.BytesIO())
        self.assertEqual((self.root / 'low/status').read_text().strip(), 'failed')
        wire, state = self.send()
        for n, (data, reserve) in enumerate([(wire[:-1], 0), (wire + b'extra', 0), (wire, 1 << 62)]):
            dest = self.root / str(n)
            dest.mkdir()
            with self.assertRaises((EOFError, RuntimeError)):
                offsite.receive_stream(io.BytesIO(data), dest, reserve)
        sizes = offsite.receive_stream(io.BytesIO(wire), self.backup, 0)
        (self.backup / 'prdagent.archive.gz.partial').write_bytes(b'wrong')
        with self.assertRaises(ValueError):
            offsite.check_stream(self.backup, state, sizes)

    def test_serial_dumps_share_one_budget_and_cannot_overrun_the_receiver(self):
        self.assertLess(rpc.STREAM_DUMP_BUDGET + 120, 12 * 3600)
        with patch.object(rpc, 'RESERVE', 0), patch.object(rpc, 'STREAM_DUMP_BUDGET', 100), \
                patch.object(rpc, 'time') as timer:
            # 90s left for the first dump, 10s stabilizing at the next
            # handoff, then 30s left. No time to even poll for a third.
            timer.monotonic.side_effect = [0, 10, 60, 70, 70, 100]
            wire = io.BytesIO()
            with self.assertRaises(TimeoutError):
                rpc.stream_snapshot(self.source, wire)
        self.assertEqual((self.source / 'status').read_text().strip(), 'failed')
        self.assertFalse((self.source / 'stream.json').exists())
        for seconds in [90, 30]:
            size = int.from_bytes(wire.getvalue()[:4], 'big')
            payload = gzip.decompress(wire.getvalue()[4:4 + size])
            self.assertIn(('timeout --foreground --kill-after=5s ' + str(seconds) + ' bash -c ' + rpc.MEMORY_WATCH
                           + ' backup-guard setpriv --pdeathsig KILL -- nice -n 19 ionice -c 3 mongodump').encode(),
                          payload)
            wire = io.BytesIO(wire.getvalue()[size + 8:])

    def run_handoff(self, samples):
        # Each simulated 2s tick updates the same Linux fixtures used by
        # the real shell guard. The first measurement always sees high PSI.
        self.mem.write_text('MemAvailable: 524288 kB\nSwapFree: 1048576 kB\n')
        self.psi.write_text('full avg10=2.72\n')
        (self.root / 'ticks').write_text(''.join(f'{a} {s} {p}\n' for a, s, p in samples))
        driver = r'''
exec 3<ticks
sleep() {
    [[ $1 == 2 ]] || exit 90
    read -r a s p <&3 || exit 91
    printf 'MemAvailable: %s kB\nSwapFree: %s kB\n' "$a" "$s" > meminfo
    printf 'full avg10=%s\n' "$p" > pressure
    echo tick >&2
}
'''
        with patch.object(rpc, 'MEMORY_WATCH', driver + self.fixture_watch):
            cmd = rpc.guarded_command([], handoff=True)
        proc = subprocess.run(cmd, cwd=self.root, timeout=4, capture_output=True)
        self.assertEqual(proc.stdout, b'')
        return proc.returncode, proc.stderr.count(b'tick')

    def test_handoff_requires_five_quiet_samples_with_full_admission_capacity(self):
        good = (393216, 917504, '0.99')
        for rebound in [(524288, 1048576, '1.00'), (524288, 1048576, '2.72'),
                        (393215, 1048576, '0.01'), (393216, 917503, '0.01')]:
            self.assertEqual(self.run_handoff([good] * 4 + [rebound] + [good] * 5), (0, 10))

    def test_handoff_never_extends_deadline_or_waits_below_runtime_floors(self):
        for bad in [(262143, 1048576, '2.72'), (524288, 262143, '0.01'),
                    ('?', 1048576, '0.00'), (524288, 1048576, '?')]:
            self.assertEqual(self.run_handoff([bad]), (75, 1))
        self.assertEqual(self.run_handoff([(524288, 1048576, '2.01')] * 30), (75, 30))

    def test_no_partial_success_when_handoff_times_out_before_admin_or_indexes(self):
        real_run = subprocess.run
        for fail_at in (2, 4):
            seen = []

            def run(cmd, **kwargs):
                if 'backup-handoff' in cmd:
                    seen.append(kwargs['timeout'])
                    if len(seen) == fail_at:
                        raise subprocess.TimeoutExpired(cmd, kwargs['timeout'])
                return real_run(cmd, **kwargs)

            root = self.root / f'failed-{fail_at}'
            with patch.object(rpc, 'RESERVE', 0), patch.object(subprocess, 'run', side_effect=run), \
                    self.assertRaises(MemoryError):
                rpc.stream_snapshot(root, io.BytesIO())
            self.assertEqual(seen, [60] * fail_at)
            self.assertEqual(len(list(root.glob('*.completed'))), fail_at)
            self.assertEqual(len(list(root.glob('*.started'))), fail_at)
            self.assertEqual((root / 'status').read_text().strip(), 'failed')
            self.assertEqual((root / 'failure').read_text().strip(), 'memory-guard')
            self.assertIn('no restore receipt', self.alert.call_args.args[1])
            for name in ('indexes.json', 'stream.json', 'offsite-restored.json'):
                self.assertFalse((root / name).exists())

    def test_handoff_rechecks_disk_and_shared_deadline_before_launch(self):
        with patch.object(rpc, 'check_reserve', side_effect=[None, RuntimeError('low disk')]), \
                self.assertRaisesRegex(RuntimeError, 'low disk'):
            rpc.wait_for_stage(time.monotonic() + 90, 'admin')
        with patch.object(rpc, 'RESERVE', 0), patch.object(rpc, 'time') as timer, \
                patch.object(subprocess, 'run', wraps=subprocess.run) as run, self.assertRaises(TimeoutError):
            timer.monotonic.side_effect = [10, 11]
            rpc.wait_for_stage(11, 'indexes')
        self.assertEqual(run.call_args.kwargs['timeout'], 1)

    def test_container_can_still_refuse_indexes_after_stable_host_samples(self):
        refused = subprocess.CalledProcessError(75, 'index guard')
        with patch.object(rpc, 'RESERVE', 0), patch.object(subprocess, 'check_output', side_effect=refused) as index, \
                self.assertRaises(MemoryError):
            rpc.stream_snapshot(self.source, io.BytesIO())
        args = index.call_args.args[0]
        self.assertEqual(args[:3], ['docker', 'exec', 'prdagent-mongodb'])
        self.assertEqual(args[3:], rpc.timed_export(['mongosh', '--quiet', '--eval', args[-1]], 120))
        self.assertEqual(index.call_args.kwargs['timeout'], 120)
        self.assertEqual((self.source / 'failure').read_text().strip(), 'memory-guard')
        self.assertFalse((self.source / 'stream.json').exists())
        self.assertFalse((self.source / 'offsite-restored.json').exists())

    def test_memory_gate_refuses_pressure_and_missing_telemetry_before_dump(self):
        self.mem.write_text('MemTotal:  3745456 kB\nMemAvailable:   393216 kB\nSwapFree:     917504 kB\n')
        rpc.require_memory()
        for n, (available, swap, pressure) in enumerate([
                ('350000', '2097152', '0.10'), ('524288', '0', '0.10'),
                ('524288', '1048576', '2.01'), ('?', '1048576', '0.00'),
                ('524288', '1048576', 'n/a')]):
            self.mem.write_text(f'MemAvailable: {available} kB\nSwapFree: {swap} kB\n')
            self.psi.write_text(f'full avg10={pressure} avg60=0.50\n')
            target = self.root / str(n)
            with self.assertRaises(MemoryError):
                rpc.stream_snapshot(target, io.BytesIO())
            self.assertEqual((target / 'failure').read_text(), 'memory-guard\n')
            self.assertEqual((target / 'status').read_text(), 'failed\n')
            self.assertFalse(list(target.glob('*.started')))
            self.assertFalse((target / 'offsite-restored.json').exists())
        self.assertEqual(self.alert.call_count, 5)
        self.assertIn('memory-guard', self.alert.call_args.args[1])

    def test_monitor_stops_only_its_child_even_with_a_blocked_output_pipe(self):
        marker = self.root / 'child'
        command = rpc.timed_export(['bash', '-c', 'echo $$ > "$1"; exec yes backup', 'dump', str(marker)], 15)
        with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
            for _ in range(150):
                if marker.is_file() and marker.stat().st_size:
                    break
                time.sleep(.02)
            pid = int(marker.read_text())
            self.mem.write_text('MemAvailable: 200000 kB\nSwapFree: 2000000 kB\n')
            self.assertEqual(child.wait(timeout=11), 75)
            self.assertIn(b'memory-guard: stopping', child.stderr.read())
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)

    def paused_dump(self, budget='15'):
        # Advance one sample at a time. Real signals, process state and outer timeout.
        self.step = self.root / 'step'
        self.mem.write_text('MemAvailable: 524288 kB\nSwapFree: 1048576 kB\n')
        self.psi.write_text('full avg10=0.03\n')
        driver = r'''
sleep() {
    while [[ ! -f ready ]]; do command sleep .01; done
    if [[ -f done ]]; then command sleep .05; return; fi
    echo "$child" > step.tmp
    mv step.tmp step
    while [[ ! -f tick ]]; do command sleep .01; done
    SECONDS=$((SECONDS + $(cat tick)))
    rm tick
}
'''
        dump = ('import pathlib, time, os, signal\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\n'
                'signal.signal(signal.SIGCONT, lambda *_: pathlib.Path("continued").touch())\n'
                'os.write(1, bytes([0]))\npathlib.Path("ready").touch()\n'
                'while not pathlib.Path("done").exists(): time.sleep(.01)\nos.write(1, bytes([255]))')
        with patch.object(rpc, 'MEMORY_WATCH', driver + rpc.MEMORY_WATCH):
            cmd = rpc.timed_export([os.sys.executable, '-c', dump], budget)
        proc = subprocess.Popen(cmd, cwd=self.root, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.addCleanup(proc.communicate, timeout=22)
        self.await_step()
        self.pid = int(self.step.read_text())
        self.advance('2.00')
        self.await_step()
        self.assert_stopped()
        return proc

    def await_step(self):
        for _ in range(300):
            if self.step.exists():
                return
            time.sleep(.01)
        self.fail('memory monitor did not request the next sample')

    def advance(self, pressure, seconds=2):
        self.psi.write_text(f'full avg10={pressure}\n')
        self.step.unlink()
        tmp = self.root / 'tick.tmp'
        tmp.write_text(str(seconds))
        tmp.rename(self.root / 'tick')

    def assert_stopped(self):
        self.assertEqual(int(self.step.read_text()), self.pid)
        for _ in range(100):
            if Path(f'/proc/{self.pid}/stat').read_text().split()[2] == 'T':
                return
            time.sleep(.01)
        self.fail('exporter still running during pressure')

    def test_transient_pressure_pauses_then_resumes_the_same_binary_stream(self):
        proc = self.paused_dump()
        for psi in ['1.72', *(['0.95'] * 4), '1.00', *(['0.23'] * 4)]:
            self.advance(psi)
            self.await_step()
            self.assert_stopped()
        (self.root / 'done').touch()
        self.advance('0.99')
        out, err = proc.communicate(timeout=5)
        self.assertEqual((proc.returncode, out), (0, b'\x00\xff'))
        self.assertTrue((self.root / 'continued').is_file())
        self.assertEqual(err.count(b'paused this export'), 1)
        self.assertEqual(err.count(b'resumed this export'), 1)

    def test_stopped_dump_aborts_on_pressure_deadline_hard_limits_and_bad_metrics(self):
        for seconds, available, swap, psi in [(60, 524288, 1048576, '2.11'), (2, 250000, 1048576, '2.00'),
                                             (2, 524288, 0, '0.00'), (2, 524288, 1048576, '?')]:
            proc = self.paused_dump()
            self.mem.write_text(f'MemAvailable: {available} kB\nSwapFree: {swap} kB\n')
            self.advance(psi, seconds)
            out, err = proc.communicate(timeout=5)
            self.assertEqual(proc.returncode, 75)
            self.assertIn(b'memory-guard: stopping', err)
            self.assertNotIn(b'resumed', err)
            self.assertNotIn(b'\xff', out)
            self.assertFalse((self.root / 'continued').exists())
            with self.assertRaises(ProcessLookupError):
                os.kill(self.pid, 0)
            (self.root / 'ready').unlink()

    def test_outer_budget_expires_while_dump_is_stopped(self):
        proc = self.paused_dump('3')
        proc.communicate(timeout=10)
        self.assertEqual(proc.returncode, 124)
        self.assertFalse((self.root / 'continued').exists())
        with self.assertRaises(ProcessLookupError):
            os.kill(self.pid, 0)

    def test_monitored_pipe_preserves_binary_output_and_failure_code(self):
        for code in [0, 17]:
            cmd = rpc.timed_export(['bash', '-c', r'printf "\\000\\377"; exit "$1"', 'dump', str(code)], 10)
            proc = subprocess.run(cmd, capture_output=True, timeout=7)
            self.assertEqual(proc.returncode, code)
            self.assertEqual(proc.stdout, bytes([0, 255]))

    def test_absent_stream_retires_after_grace_without_contending_with_queued_job(self):
        now = offsite.dt.datetime.now(offsite.dt.timezone.utc)
        stamp = (now - offsite.dt.timedelta(hours=23)).strftime('%Y%m%dT%H%M%SZ')
        active = self.root / 'active.json'
        def status(value):
            with patch.dict(os.environ, SSH_ORIGINAL_COMMAND='status ' + value), \
                    patch.object(rpc.fcntl, 'flock', side_effect=AssertionError('status must not lock')), \
                    patch('sys.stdout', new_callable=io.StringIO) as out:
                rpc.main()
                return json.loads(out.getvalue())
        active.write_text(json.dumps(dict(sourceHost='fixture', stamp=stamp)))
        with self.assertRaises(RuntimeError):
            offsite.inspect_active(active, 'fixture', status)
        active.write_text(json.dumps(dict(sourceHost='fixture', stamp=now.strftime('%Y%m%dT%H%M%SZ'), stream=True)))
        with self.assertRaises(RuntimeError):
            offsite.inspect_active(active, 'fixture', status)
        active.write_text(json.dumps(dict(sourceHost='fixture', stamp=stamp, stream=True)))
        (self.root / stamp).mkdir()
        with self.assertRaises(RuntimeError):
            offsite.inspect_active(active, 'fixture', status)
        self.assertTrue(active.exists())
        (self.root / stamp).rmdir()
        self.assertIsNone(offsite.inspect_active(active, 'fixture', status))
        self.assertFalse(active.exists())

    def test_retry_measures_free_space_after_releasing_incomplete_catalogue(self):
        path = self.backup / 'log-archive-index.archive.gz'
        data = gzip.compress(b'complete archive index')
        meta = dict(bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
        path.write_bytes(data[:-1])
        def space(parent):
            self.assertEqual(parent, self.backup)
            self.assertEqual(path.stat().st_size, 0)
            return type('Usage', (), dict(free=100 + len(data)))
        def fetch(command, stdout, timeout):
            self.assertEqual(command, 'read stamp log-archive-index.archive.gz 0')
            stdout.write(data)
        with patch.object(offsite.shutil, 'disk_usage', space):
            offsite.receive_catalogue(path, meta, 'stamp', 100, fetch)
            offsite.receive_catalogue(path, meta, 'stamp', 101, self.fail)
            self.assertEqual(path.read_bytes(), data)
            path.write_bytes(data[:-1])
            with self.assertRaises(RuntimeError):
                offsite.receive_catalogue(path, meta, 'stamp', 101, self.fail)

    def test_failed_active_is_retired_without_overwriting_prior_data(self):
        stamp = offsite.dt.datetime.now(offsite.dt.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
        active = self.root / 'active.json'
        active.write_text(json.dumps({'sourceHost': 'fixture', 'stamp': stamp}))
        directory = self.root / stamp
        directory.mkdir()
        partial = directory / 'archive.partial'
        partial.write_text('preserve')
        for state in ['pending', 'streaming', 'unavailable']:
            with self.assertRaises(RuntimeError):
                offsite.inspect_active(active, 'fixture', lambda _: {'status': state})
        for state in ['running', 'completed']:
            self.assertEqual(offsite.inspect_active(active, 'fixture', lambda _: {'status': state}), stamp)
        with self.assertRaises(ValueError):
            offsite.inspect_active(active, 'another-host', lambda _: {'status': 'failed'})
        self.assertIsNone(offsite.inspect_active(active, 'fixture', lambda _: {'status': 'failed'}))
        self.assertFalse(active.exists())
        self.assertTrue((self.root / ('retired-' + stamp + '.json')).is_file())
        self.assertEqual(partial.read_text(), 'preserve')

    def test_disk_snapshot_resume_still_verifies_prefix_and_checksum(self):
        data = gzip.compress(b'previous disk snapshot')
        meta = dict(bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
        filename = 'prdagent.archive.gz'
        (self.backup / (filename + '.partial')).write_bytes(data[:5])
        def transfer(command, stdout, timeout):
            self.assertEqual(command, 'read example prdagent.archive.gz 5')
            stdout.write(data[5:])
        row = offsite.receive_spooled('prdagent', self.backup, 'example', 0,
                                      lambda _: {'files': {filename: meta}}, transfer)
        self.assertEqual(row, meta)
        self.assertEqual((self.backup / filename).read_bytes(), data)

    def test_only_remaining_spool_bytes_require_reserve(self):
        data = gzip.compress(b'fully downloaded')
        meta = dict(bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
        partial = self.backup / 'prdagent.archive.gz.partial'
        def resume():
            return offsite.receive_spooled('prdagent', self.backup, 'example', 1 << 62,
                lambda _: {'files': {'prdagent.archive.gz': meta}}, self.fail)
        partial.write_bytes(data[:-1])
        with self.assertRaises(RuntimeError):
            resume()
        partial.write_bytes(data)
        self.assertEqual(resume(), meta)


class SourceBoundaryTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which('prlimit'), 'Native Linux resource-limit test')
    def test_dump_ceiling_uses_the_full_byte_budget_and_still_stops_overflow(self):
        script = Path(__file__).resolve().parents[1] / 'prd-agent-business-backup-source.sh'
        for payload_size, metadata_size, expected_success in [(6000, 6000, True), (12000, 6000, False), (6000, 12000, False)]:
            with self.subTest(payload_size=payload_size, metadata_size=metadata_size), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary).resolve()
                binaries = root / 'bin'; binaries.mkdir()
                fake_df = binaries / 'df'
                fake_df.write_text('#!/bin/sh\nprintf "Filesystem 1024-blocks Used Available Capacity Mounted\\nfixture 20000000 0 10485768 0%% /fixture\\n"\n')
                fake_df.chmod(0o700)
                docker = binaries / 'docker'
                docker.write_text('#!' + os.sys.executable + '\nimport gzip,random,sys\n'
                    'size=' + str(metadata_size) + ' if "log_archive_batches" in sys.argv else ' + str(payload_size) + '\n'
                    'sys.stdout.buffer.write(gzip.compress(random.Random(7).randbytes(size)) if "mongodump" in sys.argv else b"{}")\n')
                docker.chmod(0o700)
                program = root / 'source.sh'
                program.write_text(script.read_text().replace('/var/lib/prd-agent/business-backups', str(root / 'backups'))
                    .replace('/run/lock/prd-agent-business-backup.lock', str(root / 'source.lock')))
                result = subprocess.run(['sh', str(program), '20261117T000000Z'],
                    env={**os.environ, 'PATH': str(binaries) + os.pathsep + os.environ['PATH']},
                    capture_output=True, text=True, timeout=30)
                self.assertEqual(result.returncode == 0, expected_success, result.stderr)
                folder = root / 'backups' / '20261117T000000Z'
                self.assertEqual((folder / 'status').read_text().strip(), 'completed' if expected_success else 'failed')
                if expected_success:
                    self.assertGreater((folder / 'prdagent.archive.gz').stat().st_size, 4096)
                    self.assertTrue((folder / 'admin.archive.gz.sha256').is_file())
                else:
                    failed = 'prdagent' if payload_size > 8192 else 'log-archive-index'
                    self.assertLessEqual((folder / (failed + '.archive.gz.partial')).stat().st_size, 8192)

    def test_unmounted_vault_is_rejected_before_creating_a_backup_or_contacting_source(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config = root / 'config.json'
            config.write_text(json.dumps({'vaultMount': str(root), 'destination': str(root / 'must-not-exist')}))
            script = Path(__file__).resolve().parents[1] / 'prd-agent-linux-offsite-backup.py'
            result = subprocess.run([os.sys.executable, str(script), '--config', str(config)], capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('vault is not mounted', result.stderr)
            self.assertFalse((root / 'must-not-exist').exists())

    def test_only_fixed_backup_files_can_be_read(self):
        for name in rpc.FILES:
            self.assertEqual(rpc.parse('read 20261117T000000Z ' + name + ' 123')[2], name)

    def test_arbitrary_commands_paths_and_options_are_rejected(self):
        for command in ('', 'sh', 'status 20261117T000000Z; id',
                        'read 20261117T000000Z ../../root/.ssh/id_ed25519 0',
                        'read 20261117T000000Z /etc/shadow 0',
                        'read 20261117T000000Z indexes.json -1',
                        'read 20261117T000000Z indexes.json 0;id',
                        'read 20261117T000000Z indexes.json 99999999999999999',
                        'read ../20261117T000000Z indexes.json 0',
                        'config /etc/shadow', 'config environment.snapshot extra',
                        'start 20261317T000000Z', 'receipt 20261117T000000Z extra'):
            with self.subTest(command=command), self.assertRaises(ValueError):
                rpc.parse(command)

    def test_symlinked_spool_directory_is_rejected(self):
        original = rpc.BASE
        with tempfile.TemporaryDirectory() as temporary:
            rpc.BASE = Path(temporary) / 'spool'
            rpc.BASE.mkdir()
            (rpc.BASE / '20261117T000000Z').symlink_to(Path(temporary))
            try:
                with self.assertRaises(ValueError):
                    rpc.folder('20261117T000000Z')
            finally:
                rpc.BASE = original


if __name__ == '__main__':
    unittest.main()
