"""Use the real CLI parser, local Git, and a loopback publication fixture."""

import base64
import contextlib
import importlib.util
import io
import json
import os
import shutil
import struct
import sys
import subprocess
import tempfile
import threading
import unittest
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock
from urllib.parse import parse_qs, urlsplit
from zipfile import ZipFile

CLI = Path(__file__).resolve().parents[1] / 'cli' / 'cdscli.py'
PROJECT = 'private-design-fixture'
KEY = 'cdsp_private_fixture_only'
API = f'/api/projects/{PROJECT}/design'
ROUTE = f'{API}/packages'
DESIGN = 'DSN-fixture'
GIT_ENV = {'PATH': os.defpath, 'LANG': 'C.UTF-8', 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null'}


class PrivatePublishCliTest(unittest.TestCase):
    def setUp(self):
        self.writes = []
        self.reads = []
        self.on_read = None
        self.fail_writes = False
        self.cookies = []
        self.run = {'id': 'RUN-fixture', 'version': 9, 'commit': 'a' * 40, 'pullRequest': 42, 'cells': []}
        self.returned_slot = None
        self.returned_record_id = None
        self.handoff_response_version = None
        self.can_record = True
        self.can_recheck = False
        self.program_receipt = {}
        self.handoff = {'status': 'failed', 'cases': [{'ruleIds': ['A-01'], 'code': 'expectation', 'step': 2, 'owner': 'design'}]}
        self.program_receipt_project = PROJECT
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def respond(self, status, data, headers=None):
                response = b'' if data is None else json.dumps(data).encode()
                self.send_response(status)
                for name, value in (headers or {}).items():
                    self.send_header(name, value)
                if data is not None:
                    self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(response)))
                self.end_headers()
                self.wfile.write(response)

            def do_GET(self):
                if urlsplit(self.path).path != API:
                    self.respond(404, {'error': 'fixture_route_missing'})
                    return
                query = parse_qs(urlsplit(self.path).query)
                fixture.reads.append(query)
                if fixture.on_read:
                    reply = fixture.on_read(query)
                    if reply is None:
                        self.close_connection = True
                    else:
                        self.respond(*reply)
                    return
                if query.get('view') == ['records']:
                    self.respond(200, {'projectId': PROJECT, 'designId': DESIGN, 'topics': [{'count': 1, 'latest': {
                        'itemIds': ['A-02'], 'trace': {'owner': '实现', 'result': '待验收'}}}]})
                    return
                self.respond(200, {'projectId': PROJECT, 'permissions': {'write': True, 'visual': fixture.can_record,
                                                                        'programRecheck': fixture.can_recheck},
                                   'frameworks': [], 'designs': [{'projectId': PROJECT, 'id': DESIGN,
                                   'versions': [{'version': 9, 'title': 'Fixture', 'handoff': fixture.handoff}], 'runs': [fixture.run]}]})

            def do_POST(self):
                target = urlsplit(self.path)
                body = self.rfile.read(int(self.headers['Content-Length']))
                query = {key: values[0] for key, values in parse_qs(target.query).items()}
                fixture.writes.append((target.path, self.headers['X-AI-Access-Key'],
                                       self.headers['Content-Type'], query, body))
                if fixture.fail_writes:
                    self.respond(503, {'error': 'busy'})
                    return
                fixture.cookies.append(self.headers['Cookie'])
                reused = fixture.writes[-1] in fixture.writes[:-1]
                project = PROJECT
                result = {'type': 'package', 'designId': DESIGN, 'version': 5}
                if target.path in (f'{API}/commands', f'{API}/acceptance/recheck', f'{API}/handoff/check'):
                    payload = json.loads(body)
                    action = payload['type'].split('.', 1)[-1]
                    result = {field: payload[field] for field in ('type', 'designId')}
                    if action in ('enable', 'disable'):
                        result.update(version=payload['version'], id=fixture.returned_record_id or payload['method'])
                    elif action == 'check':
                        result.update(version=fixture.handoff_response_version or payload['version'])
                    else:
                        result.update(runId=payload['runId'], version=fixture.run['version'])
                    if action == 'visual':
                        result.update(screenId=payload['screenId'], slot=fixture.returned_slot or payload['slot'])
                        if not reused and not fixture.returned_slot:
                            key = f"{payload['screenId']}/{payload['slot']}"
                            fixture.run['visual'] = {key: {'checks': payload['checks'], 'imageId': 'art-implementation',
                                                           'referenceImageId': 'art-reference'}}
                    elif action in ('flow', 'smoke'):
                        record = payload[action]
                        result['id'] = fixture.returned_record_id or record['id']
                        if not reused and not fixture.returned_record_id:
                            fixture.run['flows' if action == 'flow' else action] = [record]
                    elif action in ('capture', 'recheck'):
                        project = fixture.program_receipt_project
                        result.update(screenId=payload['screenId'], slot=payload['slot'])
                        result.update(fixture.program_receipt)
                elif target.path == f'{API}/feedback':
                    payload = json.loads(body)
                    if payload['type'] == 'record.append':
                        result = {'type': 'record.append', 'designId': DESIGN, 'id': 'REC-1', 'version': 9}
                    else:
                        result = {'type': payload['type'], 'designId': DESIGN, 'id': payload['feedbackId'], 'version': 8}
                self.respond(200 if reused else 201, {'projectId': project, 'reused': reused, 'result': result})

        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 1)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        sandbox = tempfile.TemporaryDirectory(prefix='cli-private-design-')
        self.addCleanup(sandbox.cleanup)
        self.repo = Path(sandbox.name)
        self.path = 'design/reports'
        self.directory = self.repo / self.path
        (self.directory / 'dist').mkdir(parents=True)
        self.files = {'design.json': json.dumps({'project': PROJECT, 'title': 'Fixture'}).encode(),
                      '思路.md': b'# Private design fixture',
                      'dist/index.html': b'<!doctype html><h1>Fixture</h1>'}
        for name, data in self.files.items():
            (self.directory / name).write_bytes(data)
        (self.repo / 'excluded.txt').write_text('Outside the requested design directory', encoding='utf-8')
        self.git('init', '-q')
        self.git('add', '.')
        self.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture')
        self.commit = self.git('rev-parse', 'HEAD').decode().strip()
        self.assertEqual(self.git('remote'), b'')
        self.env = {**GIT_ENV, 'CDS_PROJECT_ID': PROJECT, 'CDS_PROJECT_KEY': KEY,
                    'CDS_HOST': f'http://127.0.0.1:{server.server_port}'}
        self.git_ops = []

    def git(self, *args):
        return subprocess.check_output(['git', *args], cwd=self.repo, env=GIT_ENV)

    def call(self, *args, directory=None):
        return self.invoke('publish', DESIGN, '--dir', str(directory or self.directory),
                           '--intent', 'revise', '--design-key', 'reports/summary', '--expected-version', '4', *args)

    def invoke(self, *args, member_session=None):
        spec = importlib.util.spec_from_file_location('private_design_cli', CLI)
        cli = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cli)
        base_run = subprocess.run

        def record(command, **kwargs):
            if isinstance(command, list) and Path(command[0]).name == 'git':
                self.git_ops.append(tuple(command))
                self.assertNotIn('push', command, 'private publication must not push Git')
            return base_run(command, **kwargs)

        stdout, stderr = io.StringIO(), io.StringIO()
        authentication = mock.patch.object(cli, '_human_session_headers', return_value=member_session) \
            if member_session else contextlib.nullcontext()
        previous = Path.cwd()
        try:
            os.chdir(self.repo)
            with mock.patch.dict(os.environ, self.env, clear=True), mock.patch.object(cli.subprocess, 'run', record), \
                    authentication, contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr), self.assertRaises(SystemExit) as ended:
                cli.main(['design', *args])
        finally:
            os.chdir(previous)
        return ended.exception.code, stdout.getvalue(), stderr.getvalue()

    def check_receipts(self, *flags, mode):
        for reused in (False, True):
            code, output, error = self.call(*flags)
            self.assertEqual(code, 0, output or error)
            payload = json.loads(output)
            self.assertIs(payload['ok'], True)
            self.assertEqual(payload['data'], {'projectId': PROJECT, 'reused': reused,
                                               'result': {'type': 'package', 'designId': DESIGN, 'version': 5}})
        self.assertEqual(len(self.writes), 2)
        self.assertEqual(self.writes[0], self.writes[1])
        path, key, content_type, query, blob = self.writes[0]
        self.assertEqual((path, key, content_type), (ROUTE, KEY, 'application/zip'))
        self.assertEqual(query.get('sourceMode'), mode)
        for field, value in {'sourceCommit': self.commit, 'sourcePath': self.path, 'intent': 'revise',
                             'designKey': 'reports/summary', 'expectedVersion': '4', 'designId': DESIGN}.items():
            self.assertEqual(query[field], value)
        self.assertTrue(query['requestId'])
        with ZipFile(io.BytesIO(blob)) as archive:
            found = {item.filename: archive.read(item) for item in archive.infolist() if not item.is_dir()}
        self.assertEqual(found, self.files)
        self.assertTrue(any('archive' in command for command in self.git_ops))

    def test_handoff_reads_and_retries_only_the_fixed_version(self):
        code, output, error = self.invoke('handoff', DESIGN, '--version', '9')
        self.assertEqual(code, 0, output or error)
        self.assertEqual(json.loads(output)['data'], {'projectId': PROJECT, 'designId': DESIGN, 'version': 9, 'handoff': self.handoff})
        self.assertEqual(self.writes, [])
        for reused in (False, True):
            code, output, error = self.invoke('handoff', DESIGN, '--version', '9', '--run', '--request-id', 'fixture-handoff')
            self.assertEqual(code, 0, output or error)
            self.assertEqual(json.loads(output)['data']['reused'], reused)
        self.assertEqual(self.writes[0], self.writes[1])
        self.assertEqual(self.writes[0][0], f'{API}/handoff/check')
        self.assertEqual(json.loads(self.writes[0][-1]), {'type': 'handoff.check',
            'designId': DESIGN, 'version': 9, 'requestId': 'fixture-handoff'})
        self.handoff_response_version = 10
        code, output, error = self.invoke('handoff', DESIGN, '--version', '9', '--run')
        self.assertNotEqual(code, 0)
        self.assertIn('不同稿件或版本', output + error)

    def test_private_directory_revision_keeps_local_bytes_and_replays_original_id(self):
        self.check_receipts('--private', '--request-id', 'private-cli-fixture', mode='private')
        self.assertEqual(self.writes[0][3]['requestId'], 'private-cli-fixture')

    def test_default_directory_revision_still_uses_the_existing_git_query(self):
        self.check_receipts(mode=None)

    def test_generated_request_id_is_stable_and_distinguishes_private_and_git_mode(self):
        self.check_receipts('--private', mode='private')
        private_id = self.writes[0][3]['requestId']
        self.writes.clear()
        self.check_receipts(mode=None)
        self.assertNotEqual(self.writes[0][3]['requestId'], private_id)

    def test_private_directory_does_not_upload_when_project_or_local_commit_does_not_match(self):
        got = self.call('--private', '--project', 'unrelated')
        self.assertNotEqual(got[0], 0)
        self.assertIn('当前绑定的 CDS 项目', got[1])
        got = self.call('--private', '--source-commit', '0' * 40)
        self.assertNotEqual(got[0], 0)
        self.assertIn('--source-commit 不符', got[1])
        (self.directory / 'dist/index.html').write_bytes(b'Uncommitted change')
        got = self.call('--private')
        self.assertNotEqual(got[0], 0)
        self.assertIn('先提交稿件目录', got[1])
        self.assertEqual(self.writes, [])

    def test_private_publication_never_packages_repository_root(self):
        (self.repo / 'design.json').write_bytes(self.files['design.json'])
        self.git('add', 'design.json')
        self.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Root manifest')
        code, output, stderr = self.call('--private', directory=self.repo)
        self.assertNotEqual(code, 0)
        self.assertIn('稿件子目录', output or stderr)
        self.assertEqual(self.writes, [])

    def test_visual_record_and_readback_keep_the_exact_row_and_local_images(self):
        def png(width, height):
            def chunk(kind, data):
                return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))

            header = struct.pack('>IIBBBBB', width, height, 8, 0, 0, 0, 0)
            pixels = zlib.compress(bytes((width + 1) * height))
            return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header) + chunk(b'IDAT', pixels) + chunk(b'IEND', b'')

        checks = {'V-02': {'status': 'failed', 'evidence': '成员标题顶边 y=212，筛选器 y=208，差 4 px。'}}
        (self.repo / 'checks.json').write_text(json.dumps(checks, ensure_ascii=False), encoding='utf-8')
        screenshot = png(1280, 800)
        for image in ('reference.png', 'implementation.png'):
            (self.repo / image).write_bytes(screenshot)
        flags = ('visual', DESIGN, '--run', self.run['id'], '--commit', self.run['commit'], '--screen', 'members',
                 '--slot', 'desktop-light', '--file', 'checks.json', '--implementation', 'implementation.png',
                 '--path', '/members/', '--reference', 'reference.png', '--request-id', 'cli-visual-fixture')

        for reused in (False, True):
            code, output, stderr = self.invoke(*flags)
            self.assertEqual(code, 0, output or stderr)
            self.assertIs(json.loads(output)['data']['reused'], reused)
        self.assertEqual(self.writes[0], self.writes[1])
        uri, key, content_type, query, body = self.writes[0]
        self.assertEqual((uri, key, content_type, query), (f'{API}/commands', KEY, 'application/json', {}))
        data_url = 'data:image/png;base64,' + base64.b64encode(screenshot).decode('ascii')
        self.assertEqual(json.loads(body), {'type': 'acceptance.visual', 'requestId': 'cli-visual-fixture',
                                          'designId': DESIGN, 'runId': self.run['id'], 'commit': self.run['commit'],
                                          'screenId': 'members', 'slot': 'desktop-light', 'checks': checks,
                                          'image': data_url, 'referenceImage': data_url,
                                          'measured': {'width': 1280, 'height': 800, 'theme': 'light', 'path': '/members/'}})
        code, output, stderr = self.invoke('result', DESIGN, '--run', self.run['id'])
        self.assertEqual(code, 0, output or stderr)
        self.assertEqual(json.loads(output)['data']['run']['visual']['members/desktop-light']['checks'], checks)
        self.returned_slot = 'desktop-dark'
        code, output, stderr = self.invoke(*flags)
        self.assertNotEqual(code, 0, output or stderr)
        self.assertIn('回执', output or stderr)

    def test_record_reads_one_topic_and_reuses_its_own_request_id(self):
        code, result, err = self.invoke('records', DESIGN, '--topic', 'first')
        self.assertEqual(code, 0, err)
        topic = json.loads(result)['data']['topics'][0]
        self.assertEqual(topic['count'], 1)
        self.assertEqual(topic['latest']['trace'], {'owner': '实现', 'result': '待验收'})
        fact = dict(request='cli-record', version=9, kind='回复', lead='仍缺图证', topic='first', goal='G',
                    milestone='MS-1', round='RUN-fixture', parents=[], refs=[], itemIds=['A-02'])
        file = self.repo / 'fact.json'
        for bad in ({'trace': {'result': '通过'}}, {'owner': '成员'}, {'itemIds': []},
                    {'itemIds': ['A-02', 'A-02']}, {'itemIds': 'A-02'}, {'kind': '举证'}):
            file.write_text(json.dumps({**fact, **bad}))
            code, _, _ = self.invoke('record-append', DESIGN, '--file', str(file))
            self.assertNotEqual(code, 0)
            self.assertFalse(self.writes)
        file.write_text(json.dumps(fact))
        for reused in (False, True):
            code, result, err = self.invoke('record-append', DESIGN, '--file', str(file))
            self.assertEqual(code, 0, err)
            self.assertEqual(json.loads(result)['data']['reused'], reused)
            self.assertEqual(json.loads(self.writes[-1][-1]), dict(type='record.append', designId=DESIGN,
                                                                  requestId=fact['request'], fact=fact))

    def test_feedback_reads_one_design_preserving_old_threads_and_versioned_replies(self):
        feedback = [{'id': 'old', 'version': 3}, {'id': 'resolved', 'status': 'closed', 'version': 7},
                    {'id': 'reply', 'version': 5, 'status': 'closed', 'replies': [{'revision': 9}]},
                    {'id': 'attached', 'version': 6, 'status': 'closed', 'attachments': [{'version': 9}]}]
        self.on_read = lambda _: (200, {'projectId': PROJECT, 'designs': [
            {'id': DESIGN, 'versions': [{'version': 9}], 'feedback': feedback}]})
        code, raw, _ = self.invoke('feedback', DESIGN, '--version', '9')
        self.assertEqual(code, 0)
        self.assertEqual([x['id'] for x in json.loads(raw)['data']['items']], ['old', 'reply', 'attached'])
        self.assertEqual(self.reads, [{'designId': [DESIGN], 'view': ['content']}])

    def test_read_distinguishes_an_empty_gateway_response_from_a_design_refusal(self):
        for headers, data, count in [({}, None, 4), ({'X-CDS-Request-Id': 'abcdef12'}, None, 1),
                                     ({'Retry-After': '25'}, None, 1), ({}, {'error': 'bad_project'}, 1),
                                     ({}, '', 1)]:
            with self.subTest(headers=headers, data=data):
                self.reads.clear()
                self.on_read = lambda _: (400, data, headers)
                code, output, _ = self.invoke('control', DESIGN)
                self.assertNotEqual(code, 0)
                self.assertEqual(len(self.reads), count)
                if count == 4:
                    self.assertEqual(json.loads(output)['readFailure'], 'empty_response')
        for action in [('control', DESIGN), ('delivery', DESIGN, '--version', '9')]:
            self.reads.clear()
            self.on_read = lambda _: (400, None) if len(self.reads) < 3 else (200, {
                'projectId': PROJECT, 'items': [], 'designs': [{'id': DESIGN, 'projectId': PROJECT,
                'versions': [{'version': 9, 'delivery': {'files': []}}]}]})
            code, output, _ = self.invoke(*action)
            self.assertEqual(code, 0, output)
            self.assertEqual(len(self.reads), 3)

    def test_handoff_only_retries_transient_reads_once(self):
        for status, expected in [(503, 2), (401, 1), (403, 1), (409, 1), (429, 1)]:
            with self.subTest(status=status):
                self.reads.clear()
                self.on_read = lambda _: (status, {'error': 'fixture'})
                code, _, _ = self.invoke('control', DESIGN)
                self.assertNotEqual(code, 0)
                self.assertEqual(len(self.reads), expected)
        self.reads.clear()
        self.on_read = lambda _: (503, {}, {'Retry-After': '10'})
        self.assertNotEqual(self.invoke('control', DESIGN)[0], 0)
        self.assertEqual(len(self.reads), 1)
        self.reads.clear()
        self.on_read = lambda _: None if len(self.reads) == 1 else (200, {'projectId': PROJECT, 'items': []})
        self.assertEqual(self.invoke('control', DESIGN)[0], 0)
        self.assertEqual(len(self.reads), 2)
        self.fail_writes = True
        code, _, _ = self.invoke('feedback-reply', DESIGN, '--feedback-id', 'FDB-1', '--body', '核对中')
        self.assertNotEqual(code, 0)
        self.assertEqual(len(self.writes), 1)

    def watch(self, command='check', *args):
        private = self.repo / '.cds'
        (private / 'watch').mkdir(parents=True, exist_ok=True)
        (private / 'credentials.json').write_text(json.dumps(
            dict(host=self.env['CDS_HOST'], projectId=PROJECT, projectKey=KEY)))
        return subprocess.run([shutil.which('node'), str(CLI.parents[1] / 'scripts/design/watch.mjs'), command,
                               '--side', 'impl', '--feedback', 'FDB-1', '--design', DESIGN, *args],
                              cwd=self.repo, env={**GIT_ENV, 'PYTHON': sys.executable}, timeout=15,
                              capture_output=True, text=True)

    @unittest.skipUnless(shutil.which('node'), 'node is required for watch.mjs')
    def test_watch_restarts_at_assignment_after_blank_feedback_without_replaying_writes(self):
        file = self.repo / '.cds' / 'watch' / (DESIGN + '.json')
        claimed = json.dumps(dict(feedback='FDB-2', claim=dict(at='2099-01-01T00:00:00Z', expectMs=60000)))
        other = dict(id='design', kind='design-agent')
        thread = dict(id='FDB-1', status='responded')
        control = dict(id='CTL-new', holder=other, feedbackId=thread['id'])

        def reply(query):
            if query['view'] != ['control']:
                file.write_text(claimed)
                return 400, None
            row = dict(designId=DESIGN, mine=False, state='idle')
            actor = dict(id='impl', kind='impl-agent')
            summary = dict(designId=DESIGN, actor=actor, action='unassigned', threads=[thread])
            if len(self.reads) > 1:
                row.update(state='waiting', control=control)
                summary.update(action='wait', controlId=control['id'], feedbackId=thread['id'], holder=other)
            return 200, dict(projectId=PROJECT, actorId=actor['id'], items=[row], continuation=summary)

        self.on_read = reply
        run = self.watch()
        self.assertEqual(run.returncode, 0, run.stderr)
        result = json.loads(run.stdout)
        self.assertEqual((result['action'], result['controlId']), ('wait', 'CTL-new'))
        self.assertEqual([query['view'][0] for query in self.reads], ['control'] + ['content'] * 4 + ['control'])
        self.assertEqual(file.read_text(), claimed)
        self.assertEqual(self.writes, [])

    @unittest.skipUnless(shutil.which('node'), 'node is required for watch.mjs')
    def test_watch_does_not_mix_two_workspaces_across_a_blank_reply(self):
        def reply(query):
            if query['view'] != ['control']:
                return 400, None
            actor = dict(id='impl' if len(self.reads) == 1 else 'replaced', kind='impl-agent')
            return 200, dict(projectId=PROJECT, actorId=actor['id'], items=[dict(designId=DESIGN, state='idle')],
                             continuation=dict(designId=DESIGN, actor=actor, action='unassigned'))

        self.on_read = reply
        run = self.watch()
        self.assertEqual(run.returncode, 4)
        self.assertIn('身份已变化', run.stderr)
        self.assertEqual(len(self.reads), 6)
        self.assertFalse(run.stdout)
        self.assertEqual(self.writes, [])

    @unittest.skipUnless(shutil.which('node'), 'node is required for watch.mjs')
    def test_watch_bounds_read_recovery_and_never_discloses_server_text(self):
        for status, body, headers, expected, safe_reason in [
                (400, None, {}, 8, '空白 HTTP 400'),
                (400, None, {'Retry-After': '20'}, 1, '未能核实'),
                (403, {'message': KEY}, {}, 1, '拒绝读取'),
                (404, {'message': KEY}, {}, 1, '未找到'),
                (429, {'message': KEY}, {}, 1, '未能核实')]:
            with self.subTest(status=status, expected=expected):
                self.reads.clear()
                self.on_read = lambda _: (status, body, headers)
                run = self.watch()
                self.assertEqual(run.returncode, 4)
                self.assertEqual(len(self.reads), expected)
                self.assertFalse(run.stdout)
                self.assertIn(safe_reason, run.stderr)
                self.assertIn(f'HTTP {status}', run.stderr)
                self.assertNotIn(KEY, run.stderr)
                self.assertEqual(self.writes, [])
        self.reads.clear()
        self.on_read = lambda _: (400, None)
        self.assertEqual(self.watch('pickup', '--expect', '1h').returncode, 4)
        self.assertEqual(len(self.reads), 4)
        self.assertEqual(self.writes, [])

    @unittest.skipUnless(shutil.which('node'), 'node is required for watch.mjs')
    def test_handoff_watch_preserves_concurrent_claim_and_reads_no_unrelated_threads(self):
        actor = {'id': 'impl', 'kind': 'impl-agent'}
        other = {'id': 'design', 'kind': 'design-agent'}
        thread = {'id': 'FDB-1', 'status': 'responded', 'replies': [], 'author': other}
        ctl = {'id': 'CTL-1', 'holder': other, 'feedbackId': thread['id']}
        current = {'designId': DESIGN, 'mine': False, 'state': 'waiting', 'control': ctl}
        continuation = dict(designId=DESIGN, actor=actor, controlId=ctl['id'], feedbackId=thread['id'],
                            holder=other, action='wait', targetVersion=9, threads=[thread])
        file = self.repo / '.cds' / 'watch' / (DESIGN + '.json')
        newer = json.dumps({'feedback': 'FDB-2', 'claim': {'at': '2099-01-01T00:00:00Z', 'expectMs': 60000}})

        def reply(query):
            if query.get('view') == ['control']:
                file.write_text(newer)
                if len(self.reads) == 1:
                    return 503, {'error': 'service_starting'}
                return 200, dict(projectId=PROJECT, actorId='impl', items=[current], continuation=continuation)
            return 200, dict(projectId=PROJECT, designs=[dict(id=DESIGN, feedback=[thread])])

        self.on_read = reply
        run = self.watch()
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(json.loads(run.stdout)['action'], 'wait')
        self.assertEqual(file.read_text(), newer)
        self.assertEqual(self.reads, [{'designId': [DESIGN], 'view': ['control']}] * 2)
        self.assertEqual(self.writes, [])

    @unittest.skipUnless(shutil.which('node'), 'node is required for watch.mjs')
    def test_handoff_legacy_check_rechecks_assignment_and_skip_keeps_newer_progress(self):
        actor = dict(id='impl', kind='impl-agent')
        other = dict(id='design', kind='design-agent')
        thread = dict(id='FDB-1', status='open', replies=[
            dict(author=other, at='2026-12-01T10:00:00Z', body='下一手：实现方')])
        file = self.repo / '.cds' / 'watch' / (DESIGN + '.json')
        newer = json.dumps({'feedback': 'FDB-2', 'claim': {'at': '2099-01-01T00:00:00Z', 'expectMs': 60000}})
        change = 'assigned'

        def reply(query):
            if query['view'] == ['control']:
                row = dict(designId=DESIGN, mine=False, state='idle')
                summary = dict(designId=DESIGN, actor=actor, action='unassigned', threads=[thread])
                if change == 'assigned' and len(self.reads) > 1:
                    row.update(state='waiting', control=dict(id='CTL-new', holder=other, feedbackId='FDB-1'))
                    summary.update(action='wait', controlId='CTL-new', holder=other, feedbackId='FDB-1')
                return 200, dict(projectId=PROJECT, actorId='impl', items=[row], continuation=summary)
            if change == 'claim':
                file.write_text(newer)
            return 200, dict(projectId=PROJECT, designs=[dict(id=DESIGN, feedback=[thread])])

        self.on_read = reply
        self.assertEqual(json.loads(self.watch().stdout)['action'], 'wait')
        change = 'claim'
        self.assertEqual(json.loads(self.watch().stdout)['action'], 'busy')
        self.assertEqual(file.read_text(), newer)
        file.unlink()
        change = None
        self.assertEqual(json.loads(self.watch().stdout)['action'], 'act')
        self.assertTrue(json.loads(self.watch('release', '--skip').stdout)['skipped'])
        self.assertEqual(json.loads(self.watch().stdout)['action'], 'wait')
        change = 'claim'
        self.assertEqual(self.watch('release', '--skip').returncode, 3)
        self.assertEqual(file.read_text(), newer)
        self.assertEqual(self.writes, [])

    def test_supplement_uses_the_feedback_reply_endpoint(self):
        body = '## 诉求\n\n回复入口增加补写。\n\n## 怎么算解决\n\n关闭后仍保留往来。'
        code, output, stderr = self.invoke('feedback-reply', DESIGN, '--feedback-id', 'FDB-previous',
                                           '--body', body, '--supplement', '--request-id', 'cli-supplement-fixture')
        self.assertEqual(code, 0, output or stderr)
        self.assertEqual(len(self.writes), 1)
        route, key, content_type, _, payload = self.writes[0]
        self.assertEqual((route, key, content_type), (f'{API}/feedback', KEY, 'application/json'))
        self.assertEqual(json.loads(payload), {'type': 'feedback.reply', 'requestId': 'cli-supplement-fixture',
                                             'designId': DESIGN, 'feedbackId': 'FDB-previous', 'body': body, 'supplement': True})

    def test_program_recheck_uses_its_own_route_and_keeps_the_same_request_on_retry(self):
        self.can_record, self.can_recheck = False, True
        flags = (DESIGN, '--run', self.run['id'], '--screen', 'members', '--slot', 'phone-dark')
        code, output, stderr = self.invoke('capture', *flags)
        self.assertNotEqual(code, 0, output or stderr)
        self.assertIn('权限', output or stderr)
        self.assertEqual(self.writes, [])

        code, output, stderr = self.invoke('recheck', *flags, '--project', 'foreign-fixture')
        self.assertNotEqual(code, 0, output or stderr)
        self.assertEqual(self.writes, [])

        expected = {'type': 'acceptance.recheck', 'designId': DESIGN, 'runId': self.run['id'],
                    'screenId': 'members', 'slot': 'phone-dark'}
        for reused in (False, True):
            code, output, stderr = self.invoke('recheck', *flags)
            self.assertEqual(code, 0, output or stderr)
            self.assertEqual(json.loads(output)['data'], {
                'projectId': PROJECT, 'reused': reused, 'result': {**expected, 'version': self.run['version']},
            })
        self.assertEqual(self.writes[0], self.writes[1])
        route, key, content_type, query, payload = self.writes[0]
        self.assertEqual((route, key, content_type, query), (f'{API}/acceptance/recheck', KEY, 'application/json', {}))
        command = json.loads(payload)
        self.assertRegex(command.pop('requestId'), r'^[a-f0-9]{64}$')
        self.assertEqual(command, expected)

    def test_program_capture_rejects_a_receipt_for_another_project_run_screen_or_slot(self):
        flags = ('capture', DESIGN, '--run', self.run['id'], '--screen', 'members', '--slot', 'desktop-light',
                 '--request-id', 'cli-program-capture-fixture')
        code, output, stderr = self.invoke(*flags)
        self.assertEqual(code, 0, output or stderr)
        route, key, content_type, query, body = self.writes[0]
        self.assertEqual((route, key, content_type, query), (f'{API}/commands', KEY, 'application/json', {}))
        self.assertEqual(json.loads(body), {'type': 'acceptance.capture', 'designId': DESIGN, 'runId': self.run['id'],
                                          'screenId': 'members', 'slot': 'desktop-light',
                                          'requestId': 'cli-program-capture-fixture'})
        for field, value in (('runId', 'RUN-other'), ('screenId', 'other-screen'), ('slot', 'phone-dark')):
            with self.subTest(field=field):
                self.program_receipt = {field: value}
                code, output, stderr = self.invoke(*flags)
                self.assertNotEqual(code, 0, output or stderr)
                self.assertIn('回执', output or stderr)
        self.program_receipt = {}
        self.program_receipt_project = 'foreign-fixture'
        code, output, stderr = self.invoke(*flags)
        self.assertNotEqual(code, 0, output or stderr)
        self.assertIn('当前项目', output or stderr)

    def test_member_toggles_acceptance_method_and_checks_receipt(self):
        session = {'Cookie': 'cds_session=fixture-member', 'X-AI-Access-Key': ''}
        reason = '本地夹具的流程环境正在恢复。'
        flags = (DESIGN, '--version', '9', '--method', 'flow', '--as-user', 'fixture-member')
        for action, extra in (('disable', ('--reason', reason)), ('enable', ())):
            with self.subTest(action=action):
                request_id = f'cli-{action}-method-fixture'
                command = (f'{action}-method', *flags, '--request-id', request_id, *extra)
                code, output, stderr = self.invoke(*command, member_session=session)
                self.assertEqual(code, 0, output or stderr)
                self.assertEqual(json.loads(output)['data'], {
                    'projectId': PROJECT, 'reused': False,
                    'result': {'type': f'acceptance.{action}', 'designId': DESIGN, 'version': 9, 'id': 'flow'},
                })
                route, key, content_type, query, payload = self.writes[-1]
                self.assertEqual((route, key, content_type, query), (f'{API}/commands', '', 'application/json', {}))
                self.assertEqual(self.cookies[-1], session['Cookie'])
                expected = {'type': f'acceptance.{action}', 'designId': DESIGN, 'version': 9,
                            'method': 'flow', 'requestId': request_id}
                if action == 'disable':
                    expected['reason'] = reason
                self.assertEqual(json.loads(payload), expected)

        self.returned_record_id = 'smoke'
        code, output, stderr = self.invoke('enable-method', *flags, '--request-id', 'wrong-method-receipt', member_session=session)
        self.assertNotEqual(code, 0, output or stderr)
        self.assertIn('验收回执', output or stderr)

    def test_disable_method_requires_reason_before_request(self):
        code, output, stderr = self.invoke('disable-method', DESIGN, '--version', '9',
                                           '--method', 'flow', '--as-user', 'fixture-member')
        self.assertEqual(code, 2, output or stderr)
        self.assertIn('--reason', output or stderr)
        self.assertEqual(self.writes, [])

    def test_flow_and_smoke_records_reuse_acceptance_permissions_and_verify_the_returned_id(self):
        records = {
            'flow': {'id': 'new-member', 'title': '成员初始化', 'dimension': 'correctness', 'role': '成员',
                     'steps': [{'action': '进入成员页面', 'expected': '显示成员列表',
                                'actual': '显示夹具中的三条记录', 'status': 'passed'}]},
            'smoke': {'id': 'members-api', 'title': '成员 API 冒烟', 'dimension': 'operations',
                      'target': 'api', 'path': '/api/members', 'expected': '返回成员列表',
                      'actual': '返回夹具数据，状态 200', 'status': 'passed'},
        }
        record_path = self.repo / 'record.json'
        for action, record in records.items():
            with self.subTest(action=action):
                self.writes.clear()
                self.returned_record_id = None
                flags = (action, DESIGN, '--run', self.run['id'], '--commit', self.run['commit'],
                         '--file', record_path.name, '--request-id', f'cli-{action}-fixture')
                record_path.write_text(json.dumps(record, ensure_ascii=False), encoding='utf-8')
                self.can_record = False
                code, output, stderr = self.invoke(*flags)
                self.assertNotEqual(code, 0, output or stderr)
                self.assertIn('权限', output or stderr)
                self.assertEqual(self.writes, [])

                self.can_record = True
                record_path.write_text('[]', encoding='utf-8')
                code, output, stderr = self.invoke(*flags)
                self.assertNotEqual(code, 0, output or stderr)
                self.assertEqual(self.writes, [])
                record_path.write_text(json.dumps(record, ensure_ascii=False), encoding='utf-8')

                for reused in (False, True):
                    code, output, stderr = self.invoke(*flags)
                    self.assertEqual(code, 0, output or stderr)
                    receipt = json.loads(output)['data']
                    self.assertIs(receipt['reused'], reused)
                    self.assertEqual(receipt['result']['id'], record['id'])
                self.assertEqual(self.writes[0], self.writes[1])
                route, key, content_type, query, payload = self.writes[0]
                self.assertEqual((route, key, content_type, query), (f'{API}/commands', KEY, 'application/json', {}))
                self.assertEqual(json.loads(payload), {'type': f'acceptance.{action}', 'requestId': f'cli-{action}-fixture',
                                                      'designId': DESIGN, 'runId': self.run['id'], 'commit': self.run['commit'],
                                                      action: record})
                code, output, stderr = self.invoke('result', DESIGN, '--run', self.run['id'])
                self.assertEqual(code, 0, output or stderr)
                self.assertEqual(json.loads(output)['data']['run']['flows' if action == 'flow' else action], [record])

                self.returned_record_id = 'wrong-record'
                code, output, stderr = self.invoke(*flags)
                self.assertNotEqual(code, 0, output or stderr)
                self.assertIn('回执', output or stderr)


if __name__ == '__main__':
    unittest.main()
