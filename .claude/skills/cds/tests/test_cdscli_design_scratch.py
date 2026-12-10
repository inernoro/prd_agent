"""design scratch 子命令：临时区只走自己的接口，不碰稿件发布、自检或版本登记。"""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

CLI = Path(__file__).resolve().parents[1] / 'cli' / 'cdscli.py'
BASE = '/api/projects/fixture/design/scratch'


class DesignScratchCli(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='design-scratch-cli-')
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        previous = Path.cwd()
        self.addCleanup(os.chdir, previous)
        os.chdir(self.root)
        environment = patch.dict(os.environ, {'PATH': os.environ['PATH'], 'CDS_HOST': 'http://127.0.0.1:1',
                                              'CDS_PROJECT_ID': 'fixture', 'CDS_PROJECT_KEY': 'cdsp_fixture_scope'}, clear=True)
        environment.start()
        self.addCleanup(environment.stop)
        spec = importlib.util.spec_from_file_location('cds_scratch_fixture', CLI)
        self.cli = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.cli)
        self.calls = []

        def api(method, path, body=None, **kwargs):
            self.calls.append((method, path, body))
            if method == 'GET' and path == BASE + '/TMP-0000AAAA':
                return 200, {'id': 'TMP-0000AAAA', 'revision': 3, 'notes': '旧想法'}, {}
            if method == 'GET':
                return 200, {'projectId': 'fixture', 'items': []}, {}
            return 201, {'projectId': 'fixture', 'reused': False, 'result': {'itemId': 'TMP-0000AAAA', 'revision': 1}}, {}
        mock = patch.object(self.cli, '_request', api)
        mock.start()
        self.addCleanup(mock.stop)

    def command(self, *args):
        emitted = io.StringIO()
        with contextlib.redirect_stdout(emitted):
            with self.assertRaises(SystemExit) as ending:
                self.cli.main(list(args))
        return ending.exception.code, emitted.getvalue()

    def test_create_upload_comment_edit_use_only_scratch_routes(self):
        (self.root / 'a.html').write_text('<!doctype html><main>方向 A</main>', encoding='utf-8')
        (self.root / 'notes.md').write_text('倾向 A', encoding='utf-8')
        for args in (('create', '--title', '首页方向', '--notes', 'A 和 B', '--design-key', 'home/landing', '--module', 'map/home'),
                     ('upload', 'TMP-0000AAAA', '--html', 'a.html', '--label', 'A'),
                     ('comment', 'TMP-0000AAAA', '--body', 'A 更清楚', '--on', '1'),
                     ('edit', 'TMP-0000AAAA', '--notes-file', 'notes.md')):
            status, output = self.command('design', 'scratch', *args)
            self.assertEqual(status, 0, output)
        writes = [(path, body) for method, path, body in self.calls if method == 'POST']
        self.assertEqual([path for path, _ in writes], [BASE, BASE + '/TMP-0000AAAA/versions',
                                                       BASE + '/TMP-0000AAAA/comments', BASE + '/TMP-0000AAAA/edit'])
        self.assertEqual(writes[0][1]['designKey'], 'home/landing')
        self.assertEqual(writes[0][1]['scope'], {'systemId': 'map', 'moduleId': 'home'})
        self.assertIn('方向 A', writes[1][1]['html'])
        self.assertEqual(writes[2][1]['versionNumber'], 1)
        # 编辑带上读到的修改号，别人先改过时服务端会拒绝覆盖
        self.assertEqual((writes[3][1]['baseRevision'], writes[3][1]['notes']), (3, '倾向 A'))
        self.assertTrue(all(body.get('requestId') for _, body in writes))
        self.assertFalse(any('/packages' in path or '/commands' in path for _, path, _ in self.calls))

    def test_promote_requires_a_formal_version(self):
        status, _ = self.command('design', 'scratch', 'promote', 'TMP-0000AAAA')
        self.assertNotEqual(status, 0)
        self.assertFalse([call for call in self.calls if call[0] == 'POST'])


if __name__ == '__main__':
    unittest.main()
