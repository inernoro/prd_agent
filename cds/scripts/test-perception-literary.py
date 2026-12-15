"""真实独立进程、临时 SQLite 和回环推送端。所有演练均不访问外部服务。"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import importlib.util
import json
from pathlib import Path
import secrets
import select
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


inbox = load('perception-inbox')
phone = load('phone-dispatch')
fixtures = load('test-perception-inbox')
rules = load('perception-literary')


def config(port=0, **overrides):
    limits = dict(confirm=2, receiptSeconds=20, ackSeconds=120, settleSeconds=60, maxGap=60,
                  completeMs=30000, mitigationSeconds=120)
    policy = dict(environment='local', limits={**limits, **overrides}, probe=dict(token=secrets.token_urlsafe()))
    channels = {}
    for role in rules.ROLES:
        channels[role] = {'bark': {'key': role, 'serverUrl': f'http://127.0.0.1:{port}'}}
        policy[role] = dict(operator='oncall-' + role, channel=role, token=secrets.token_urlsafe())
    return dict(port=0, sources={}, channels=channels, literary=policy)


def sample(at, **overrides):
    return dict(request=secrets.token_hex(16), observedMs=int(at * 1000), attempts=['primary-ok'],
                firstServerWriteMs=10, elapsedMs=100, generated=True, textOk=True, outputOk=True,
                versionOk=True, stateOk=True) | overrides


class Decision(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / 'perception-events.sqlite3'
        self.config = config()
        self.lit = inbox.PerceptionInbox(self.path, self.config).literary
        self.calls = []
        self.reject = False
        self.dispatcher = phone.PhoneDispatch({}, lambda: None, self.send)

    def send(self, channel, message):
        self.calls.append((channel['bark']['key'], message['body']))
        return not self.reject

    def tick(self, now):
        self.lit.dispatch(self.dispatcher, now)
        self.dispatcher.flush(now, self.lit.can_send)
        self.lit.dispatch(self.dispatcher, now)

    def observe(self, at, **kwargs):
        return self.lit.observe(sample(at, **kwargs), at)

    def fault(self, start=100):
        self.observe(start, attempts=rules.UNAVAILABLE, generated=False)
        case = self.observe(start + 30, attempts=rules.UNAVAILABLE, generated=False)['incident']
        self.tick(start + 30)
        return {'incident': case}

    def test_only_complete_results_are_healthy(self):
        for changes, expected in [
            (dict(cancelled=True, generated=False), 'cancelled'),
            (dict(elapsedMs=30001), 'slow'), (dict(firstServerWriteMs=2000, elapsedMs=2200), 'slow'),
            (dict(elapsedMs=1), 'unknown'), (dict(attempts=[]), 'unknown'),
            *[({key: False}, 'readback-failed') for key in rules.CHECKS]
        ]:
            self.assertEqual(rules.classify(sample(100, **changes), 30000), expected)
        observation = sample(100)
        del observation['textOk']
        self.assertEqual(rules.classify(observation, 30000), 'unknown')
        for changes in [dict(attempts='x'), dict(request='test'), dict(generated=1), dict(free=-1),
                        dict(text='not allowed'), dict(channel='backup'), dict(urgent=True)]:
            with self.assertRaises(ValueError):
                self.observe(100, **changes)

    def test_unique_request_concurrent_replay_and_config_binding(self):
        fact = sample(100, versionOk=False)
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(lambda _: self.lit.observe(fact, 100), range(8)))
        self.assertEqual(sum(not r['duplicate'] for r in results), 1)
        self.assertEqual(self.lit.status(100)['samples'], 1)
        with self.assertRaises(FileExistsError):
            self.lit.observe({**fact, 'versionOk': True}, 100)
        for when in (99, 100, 103):
            with self.assertRaises(ValueError):
                self.lit.observe(sample(when), 102)
        with self.assertRaises(ValueError):
            self.lit.observe(sample(110), 180)
        self.config['channels']['backup']['bark']['key'] = 'new-device'
        with self.assertRaises(ValueError):
            inbox.PerceptionInbox(self.path, self.config)
        for bad in (config(ackSeconds=20), config(confirm=True)):
            with self.assertRaises(ValueError):
                inbox.PerceptionInbox(self.path, bad)
        bad = config()
        bad['literary']['probe']['token'] = bad['literary']['primary']['token']
        with self.assertRaises(ValueError):
            inbox.PerceptionInbox(self.path, bad)

    def test_failover_three_cycles_never_queues_anything(self):
        for at in range(100, 280, 60):
            self.observe(at, attempts=rules.STANDBY, free=1000)
            self.tick(at)
            self.observe(at + 30)
            self.tick(at + 30)
        self.tick(400)
        self.assertEqual(self.dispatcher.state, {})
        self.assertEqual(self.lit.status(400)['outcome'], 'unknown')
        self.assertEqual(self.lit.status(400)['lastHealthy'], 250000)

    def test_capacity_trend_can_alert_before_generation_fails(self):
        for at, free in [(100, 180), (130, 140), (160, 100)]:
            self.observe(at, attempts=rules.STANDBY, free=free)
            self.tick(at)
        event = self.lit.status(160)['current']
        self.assertEqual(event['reason'], 'capacity-risk')
        self.assertEqual(event['remainingSeconds'], 75)
        self.assertEqual(len(self.calls), 1)
        for at in (190, 220, 250):
            self.assertEqual(self.observe(at, attempts=rules.STANDBY)['outcome'], 'unknown')
        self.assertEqual(event['id'], self.lit.status(250)['current']['id'])

    def test_partial_failure_restart_and_unattended_receipt(self):
        self.observe(100, versionOk=False)
        self.lit = inbox.PerceptionInbox(self.path, self.config).literary
        case = self.observe(130, outputOk=False)['incident']
        self.tick(130)
        self.assertIn('保存回读', self.calls[0][1])
        receipt = {'incident': case}
        self.lit.feedback('receipt', 'primary', receipt, 135)
        self.lit = inbox.PerceptionInbox(self.path, self.config).literary
        for at in (150, 210, 249):
            self.tick(at)
        self.assertEqual(len(self.calls), 1)
        self.tick(250)
        self.tick(600)
        self.assertEqual([who for who, _ in self.calls], ['primary', 'backup'])
        self.assertEqual(self.lit.status(600)['current']['escalation'], 'no-owner')
        event = self.lit.status(600)['current']
        self.assertTrue(event['overdue'])
        self.assertEqual((event['firstEvidenceMs'], event['qualifiedMs'], event['decidedAt']), (100000, 130000, 130))
        self.assertEqual(event['failedChecks'], ['outputOk'])
        with fixtures.closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM literary_samples WHERE incident=?', (case,)).fetchone()[0], 2)

    def test_unconfirmed_never_implies_received_and_rejection_does_not_wait(self):
        self.reject = True
        case = self.fault()
        self.tick(131)
        self.assertEqual([who for who, _ in self.calls], ['primary', 'backup'])
        self.assertEqual(self.lit.status(131)['current']['received'], {})
        self.observe(160)
        self.observe(220)
        self.tick(250)
        self.assertEqual(len(self.calls), 2)
        with self.assertRaises(FileExistsError):
            self.lit.feedback('receipt', 'primary', case, 251)

    def test_no_orphan_restore_or_duplicate_after_restart(self):
        case = self.fault()
        self.tick(149)
        self.assertEqual(len(self.calls), 1)
        self.tick(150)
        self.assertEqual(len(self.calls), 2)
        receipt = self.lit.feedback('receipt', 'backup', case, 153)
        self.assertEqual(self.lit.feedback('receipt', 'backup', case, 155), receipt)
        claim = {**case, 'action': 'switch-route'}
        owner = self.lit.feedback('take', 'backup', claim, 155)
        self.assertEqual(self.lit.feedback('take', 'backup', claim, 156), owner)
        for at, changes in [(160, {}), (190, {'cancelled': True}), (210, {}), (281, {}),
                            (310, {'generated': False}), (330, {}), (389, {})]:
            self.observe(at, **changes)
            self.tick(at)
            self.assertEqual(self.lit.status(at)['current']['id'], case['incident'])
        self.observe(390)
        self.tick(390)
        self.lit = inbox.PerceptionInbox(self.path, self.config).literary
        self.tick(420)
        self.tick(500)
        self.assertEqual([who for who, _ in self.calls], ['primary', 'backup', 'backup'])
        self.assertIn('已恢复', self.calls[-1][1])
        self.assertNotEqual(self.fault(510), case)

    def test_recurrence_cancels_queued_recovery_and_budgeted_alert(self):
        case = self.fault()
        self.lit.feedback('receipt', 'primary', case, 131)
        self.observe(140)
        self.observe(200)
        self.tick(200)
        self.observe(205, textOk=False)
        self.observe(210, textOk=False)
        self.tick(210)
        self.assertEqual(len(self.calls), 2)
        self.assertIn('保存回读', self.calls[-1][1])
        self.tick(230)
        self.assertNotIn('已恢复', str(self.calls))

    def test_both_receipts_mean_one_restore_each_and_no_new_owner(self):
        case = self.fault()
        self.lit.feedback('receipt', 'primary', case, 131)
        self.tick(250)
        self.lit.feedback('receipt', 'backup', case, 251)
        self.lit.feedback('take', 'backup', {**case, 'action': 'investigate'}, 252)
        with self.assertRaises(FileExistsError):
            self.lit.feedback('take', 'primary', {**case, 'action': 'rollback'}, 253)
        self.observe(260)
        self.observe(320)
        for at in (320, 350, 410, 500):
            self.tick(at)
        self.assertEqual(sorted(role for role, body in self.calls if '已恢复' in body), ['backup', 'primary'])

    def test_receipt_without_take_escalates_but_take_cancels_pending_backup(self):
        case = self.fault()
        self.lit.feedback('receipt', 'primary', case, 131)
        self.lit.dispatch(self.dispatcher, 250)
        self.lit.feedback('take', 'primary', {**case, 'action': 'investigate'}, 251)
        self.tick(252)
        self.assertEqual(len(self.calls), 1)
        self.assertFalse(any(r['pending'] or r.get('conditional') for r in self.dispatcher.state['destinations'].values()))

    def test_old_sender_does_not_see_conditional_alerts_and_normal_messages_stay_queued(self):
        channel = self.lit.channels['primary']
        self.dispatcher.submit(channel, {'title': '普通', 'body': '普通'}, 'ordinary', 100)
        self.observe(100, textOk=False)
        self.observe(110, textOk=False)
        self.lit.dispatch(self.dispatcher, 110)
        route = next(iter(self.dispatcher.state['destinations'].values()))
        self.assertEqual(list(route['pending']), ['ordinary'])
        self.dispatcher.flush(110)
        self.assertEqual(self.calls, [])
        self.tick(111)
        self.assertIn('保存回读', self.calls[0][1])
        self.assertEqual(list(route['pending']), ['ordinary'])
        self.assertEqual(route['conditional'], {})
        self.tick(171)
        self.assertIn(('primary', '普通'), self.calls)


@contextmanager
def provider(on_message=None):
    received = []

    class Receiver(fixtures.BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            received.append((time.time(), json.loads(self.rfile.read(int(self.headers['Content-Length'])))))
            if on_message:
                on_message(*received[-1])
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"code":200}')

    with fixtures.running_server(Receiver) as server:
        yield server.server_port, received


@contextmanager
def running(root, cfg):
    path = root / 'config.json'
    path.write_text(json.dumps({'perception': cfg}))
    path.chmod(0o600)
    program = Path(__file__).with_name('independent-monitor.py')
    with subprocess.Popen([sys.executable, str(program), '--config', str(path)],
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True) as proc:
        try:
            if not select.select([proc.stdout], [], [], 10)[0]:
                raise TimeoutError('进程未就绪')
            ready = json.loads(proc.stdout.readline())
            assert ready['result'] == 'perception-intake-ready'
            base = f"http://127.0.0.1:{ready['port']}/v1/literary/"

            def request(role='primary', action='status', data=None, expected=200):
                token = cfg['literary'][role]['token']
                req = urllib.request.Request(base + action, None if data is None else json.dumps(data).encode(),
                                             {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
                try:
                    response = urllib.request.urlopen(req, timeout=4)
                except urllib.error.HTTPError as error:
                    response = error
                with response:
                    result = json.load(response)
                    if response.status != expected:
                        raise AssertionError((action, response.status, result))
                    return result

            yield request
        finally:
            proc.terminate()
            proc.wait(timeout=5)


def wait_for(read, condition, seconds=12):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = read()
        if condition(value):
            return value
        time.sleep(0.1)
    raise TimeoutError('未按时出现预期状态')


class Process(unittest.TestCase):
    def test_no_cds_restart_after_receipt_and_handoff_without_more_probes(self):
        with tempfile.TemporaryDirectory() as folder, provider() as (port, received):
            root = Path(folder)
            cfg = config(port, receiptSeconds=2, ackSeconds=5)
            with running(root, cfg) as request:
                now = time.time()
                fact = sample(now - 1, textOk=False)
                request('primary', 'observe', fact, 403)
                request('probe', 'status', None, 403)
                request('probe', 'observe', {**fact, 'text': 'private'}, 400)
                request('probe', 'observe', fact, 202)
                self.assertTrue(request('probe', 'observe', fact, 202)['duplicate'])
                request('probe', 'observe', {**fact, 'outputOk': False}, 409)
                case = request('probe', 'observe', sample(now, versionOk=False), 202)
                message = {'incident': case['incident']}
                take = {**message, 'action': 'check-storage'}
                request('probe', 'receipt', message, 403)
                request('backup', 'receipt', message, 409)
                request('primary', 'take', take, 409)
                state = wait_for(request, lambda s: s['current']['alerts']['primary'] == 'provider-accepted')
                self.assertEqual(state['current']['received'], {})
                self.assertEqual(state['current']['suggested'], 'check-storage')
                request('primary', 'receipt', message)
                request('primary', 'take', {**take, 'operator': 'other'}, 400)
            with running(root, cfg) as request:
                state = wait_for(request, lambda s: s['current']['alerts'].get('backup') == 'provider-accepted')
                event = state['current']
                self.assertEqual(event['id'], message['incident'])
                self.assertEqual(event['escalation'], 'no-owner')
                self.assertGreaterEqual(event['escalatedAt'] - event['decidedAt'], 5)
                request('backup', 'receipt', message)
                self.assertEqual(request('backup', 'take', take)['operator'], 'oncall-backup')
                request('primary', 'take', take, 409)
                self.assertEqual(request()['samples'], 2)
            self.assertEqual([data['device_key'] for _, data in received], ['primary', 'backup'])
            for role in ('probe', *rules.ROLES):
                self.assertNotIn(cfg['literary'][role]['token'].encode(), (root / 'perception-events.sqlite3').read_bytes())


if __name__ == '__main__':
    unittest.main()
