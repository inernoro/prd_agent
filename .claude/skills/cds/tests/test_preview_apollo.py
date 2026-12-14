"""In-memory CDS protocol tests for the opt-in private Apollo preview command."""
import contextlib
from copy import deepcopy
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import subprocess
import tempfile
import unittest
from unittest.mock import patch

MODULE = Path(__file__).resolve().parents[1] / 'cli' / 'preview_apollo.py'
loader = importlib.util.spec_from_file_location('preview_apollo', MODULE)
preview = importlib.util.module_from_spec(loader)
# No installed CLI, local credentials or network access required.
with patch.dict(sys.modules, {'cdscli': object()}):
    loader.loader.exec_module(preview)

SPEC = dict(project='sandbox', branchId='feature-1', profile='api-demo', commit='a' * 40,
            appId='demo', cacheNamespace='Infrastructure.UCC', cacheKey='RedisConnStr',
            logNamespace='Logging', logKey='LogConfig')
PROFILE = '/api/branches/feature-1/profile-overrides'
INFRA = '/api/infra?project=sandbox'
CANARY = 'do-not-log-this-fixture'


class FakeCDS:
    def __init__(self):
        self.origin = 'https://cds.invalid'
        self.project = dict(id='sandbox', gitDefaultBranch='master')
        self.branch = dict(id='feature-1', projectId='sandbox', branch='feature/test',
                           commitSha=SPEC['commit'], executorId='local')
        self.branches = [self.branch]
        self.baseline = dict(id='api-demo', projectId='sandbox', dependsOn=['queue'])
        self.override = dict(env={'apollo:MetaServer': 'http://old.invalid', 'KEEP': CANARY},
                             notes='keep this', updatedAt='old')
        self.services = {}
        self.health = []
        self.calls = []
        self.deny = None
        self.lose_response = None
        self.on_health = None
        self.mask_command = True
        self.read_only = False

    def _cds_base(self):
        return self.origin

    def _load_local_credentials(self):
        pass

    @property
    def writes(self):
        return [(method, path) for method, path in self.calls if method != 'GET']

    def public_service(self, row):
        # Match GET /infra masking of command flags and sensitive env keys.
        result = deepcopy(row)
        for k in ('REDIS_PASSWORD', 'REDISCLI_AUTH', 'CACHE_PASSWORD', 'CACHE_KEY', 'LOG_KEY'):
            if k in result['env']:
                result['env'][k] = '***'
        if self.mask_command:
            result['command'] = [s.replace('--requirepass "$REDIS_PASSWORD"', '--requirepass ***')
                                 for s in result['command']]
        return result

    def _request(self, method, path, *, body, timeout, follow_redirects, fatal_network_errors):
        assert not follow_redirects and not fatal_network_errors and timeout > 0
        if self.read_only and method != 'GET':
            raise AssertionError('Write attempted on a read-only fixture')
        self.calls.append((method, path))
        status = 200
        if self.deny:
            return self.deny, {'message': CANARY}, {}
        if method == 'GET' and path == '/api/projects/sandbox':
            data = self.project
        elif method == 'GET' and path == '/api/branches?project=sandbox&fresh=1&live=false':
            data = {'branches': self.branches}
        elif method == 'GET' and path == PROFILE:
            row = dict(profileId='api-demo', baseline=self.baseline, override=self.override,
                       effective={**self.baseline, **(self.override or {})})
            data = {'branchId': 'feature-1', 'profiles': [row]}
        elif method == 'GET' and path == INFRA:
            data = {'services': [self.public_service(s) for s in self.services.values()]}
        elif method == 'POST' and path == INFRA:
            name = body['id']
            assert name not in self.services and body['projectId'] == 'sandbox'
            if body['containerPort'] == 6379:
                assert body.get('initializeStorage') == 'new-only' and 'volumes' not in body
            service = dict(deepcopy(body), status='stopped')
            service.pop('initializeStorage', None)
            self.services[name] = service
            data, status = {'service': self.public_service(service)}, 201
        elif method == 'PUT' and path == PROFILE + '/api-demo':
            self.override = dict(deepcopy(body), updatedAt='new')
            data = {'override': self.override}
        else:
            for name, service in self.services.items():
                if method == 'POST' and path == f'/api/infra/{name}/start?project=sandbox':
                    service['status'] = 'running'
                    data = {'service': self.public_service(service)}
                    break
                if method == 'GET' and path == f'/api/infra/{name}/health?project=sandbox':
                    assert service['status'] == 'running'
                    if self.on_health:
                        self.on_health()
                    data = {'health': self.health.pop(0) if self.health else 'healthy'}
                    break
            else:
                raise AssertionError(f'Unexpected CDS request {method} {path}')
        if self.lose_response == (method, path):
            self.lose_response = None
            return 503, {'message': CANARY}, {}
        return status, deepcopy(data), {}


class PreviewApolloTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.private = self.root / 'state'
        self.cli = FakeCDS()
        self.addCleanup(os.umask, os.umask(0o077))
        sleep = patch.object(preview.time, 'sleep')
        self.sleep = sleep.start()
        self.addCleanup(sleep.stop)

    def apply(self):
        return preview.run(self.cli, SPEC, self.private)

    def invoke(self, *options):
        manifest = self.root / 'inputs.json'
        manifest.write_text(json.dumps(SPEC), encoding='utf-8')
        out = io.StringIO()
        with patch.object(preview, 'cdscli', self.cli), patch.object(
                sys, 'argv', [str(MODULE), str(manifest), *map(str, options)]), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            try:
                preview.main()
            finally:
                self.assertNotIn(CANARY, out.getvalue())
        return out.getvalue()

    def state(self):
        files = list(self.private.glob('*.json'))
        self.assertEqual(len(files), 1)
        self.assertEqual(files[0].stat().st_mode & 0o077, 0)
        return json.loads(files[0].read_text(encoding='utf-8'))

    def test_default_plan_is_read_only(self):
        self.cli.read_only = True
        plan = json.loads(self.invoke())
        self.assertEqual(plan['existing'], [])
        self.assertEqual(len(set(plan['infraIds'])), 2)
        self.assertEqual(plan['commit'], SPEC['commit'])
        self.assertFalse(self.private.exists())
        self.assertFalse(self.cli.writes)
        self.assertFalse(self.cli.services)

    def test_apply_preserves_other_settings_and_does_not_publish_credentials(self):
        self.cli.health = ['starting', 'healthy', 'healthy']
        before = deepcopy(self.cli.override)
        output = self.invoke('--apply-trusted-preview', self.private)
        result = json.loads(output)
        self.assertTrue(result['changed'])
        redis, apollo = result['infraIds']
        self.assertEqual(result['healthy'], [redis, apollo])
        self.assertEqual(self.cli.writes, [
            ('POST', INFRA), ('POST', f'/api/infra/{redis}/start?project=sandbox'),
            ('POST', INFRA), ('POST', f'/api/infra/{apollo}/start?project=sandbox'),
            ('PUT', PROFILE + '/api-demo'),
        ])
        self.sleep.assert_called_once_with(2)
        cache, config = (self.cli.services[name] for name in (redis, apollo))
        self.assertEqual(cache['command'][:2], ['sh', '-c'])
        self.assertIn('docker-entrypoint.sh redis-server --requirepass "$REDIS_PASSWORD"', cache['command'][2])
        self.assertIn('redis-cli ping', cache['healthCheck']['command'])
        self.assertIn('PONG', cache['healthCheck']['command'])
        self.assertEqual(config['command'], ['node', '-e', MODULE.with_suffix('.cjs').read_text(encoding='utf-8')])
        self.assertIn('127.0.0.1:8080/health', config['healthCheck']['command'])
        self.assertIn('204', config['healthCheck']['command'])
        self.assertEqual(config['env']['CACHE_HOST'], redis)
        self.assertEqual(config['env']['CONFIG_HOST'], apollo)
        self.assertEqual(config['env']['APP_ID'], SPEC['appId'])
        password = cache['env']['REDIS_PASSWORD']
        self.assertRegex(password, '^[a-f0-9]{64}$')
        self.assertEqual(password, cache['env']['REDISCLI_AUTH'])
        self.assertEqual(password, config['env']['CACHE_PASSWORD'])
        after = self.cli.override
        self.assertEqual(after['notes'], before['notes'])
        self.assertEqual(after['dependsOn'], ['queue', redis, apollo])
        meta = after['env']['apollo:MetaServer']
        self.assertEqual(after['env'], {'KEEP': CANARY, 'apollo:MetaServer': meta, 'apollo__MetaServer': meta})
        self.assertTrue(meta.startswith(f'http://{apollo}:8080/'))
        token = meta.split('/')[-1]
        self.assertRegex(token, '^[a-f0-9]{64}$')
        self.assertNotEqual(password, token)
        self.assertEqual(config['env']['ACCESS_SHA256'], hashlib.sha256(token.encode()).hexdigest())
        self.assertEqual(result['metaServerSha256'], hashlib.sha256(meta.encode()).hexdigest())
        receipt = self.state()
        self.assertEqual(receipt['metaServerSha256'], result['metaServerSha256'])
        self.assertEqual(receipt['before']['env'], {'apollo:MetaServer': 'http://old.invalid'})
        for private in (password, token, CANARY):
            self.assertNotIn(private, output + json.dumps(receipt) + json.dumps(self.cli.calls))
            for service in (cache, config):
                self.assertNotIn(private, json.dumps([service['command'], service['healthCheck']]))

    def test_repeat_apply_rechecks_health_without_writes(self):
        self.cli.override['dependsOn'] = ['keep-me']
        result = self.apply()
        self.cli.calls.clear()
        self.cli.read_only = True
        self.cli.mask_command = False
        second = self.apply()
        self.assertFalse(second['changed'])
        self.assertEqual(result['metaServerSha256'], second['metaServerSha256'])
        self.assertEqual(self.cli.override['dependsOn'], ['keep-me', *result['infraIds']])
        self.assertFalse(self.cli.writes)
        self.assertEqual(sum('/health?' in path for _, path in self.cli.calls), 2)

    def test_restart_null_placeholders_are_unset_and_repeat_does_not_write(self):
        original = self.apply()
        self.cli.calls.clear()
        self.cli.read_only = True
        placeholders = dict.fromkeys(("dockerImage", "command", "containerWorkDir", "containerPort",
                                      "pathPrefixes", "resources", "activeDeployMode", "startupSignal",
                                      "readinessProbe", "dbScope", "dbInit", "notes"))
        self.cli.override.update(placeholders)
        self.assertEqual(json.loads(self.invoke())["existing"], sorted(original["infraIds"]))
        self.assertFalse(self.apply()["changed"])
        self.assertFalse(self.cli.writes)
        self.assertEqual(sum('/health?' in path for _, path in self.cli.calls), 2)
        for key, value in [("command", ""), ("resources", {}), ("containerPort", 0),
                           ("readinessProbe", False), ("unrecognized", None)]:
            self.cli.override.update(placeholders)
            self.cli.override[key] = value
            with self.subTest(key=key), self.assertRaises(preview.Refused):
                self.apply()
        self.assertFalse(self.cli.writes)

    def test_null_columns_are_not_sent_to_the_full_replacement_route(self):
        self.cli.override.update(resources=None, command=None, env=None, dependsOn=None)
        self.assertTrue(self.apply()["changed"])
        self.assertNotIn("resources", self.cli.override)
        self.assertNotIn("command", self.cli.override)
        self.assertEqual(self.cli.override["notes"], "keep this")

    def test_unhealthy_then_resume_reuses_the_original_cache(self):
        before = deepcopy(self.cli.override)
        self.cli.health = ['unhealthy']
        with self.assertRaises(preview.Refused):
            self.apply()
        self.assertEqual(len(self.cli.services), 1)
        self.assertEqual(self.cli.override, before)
        checkpoint = self.state()
        self.assertEqual(checkpoint['password'], next(iter(self.cli.services.values()))['env']['REDIS_PASSWORD'])
        self.assertTrue(self.apply()['changed'])
        self.assertEqual(self.cli.writes.count(('POST', INFRA)), 2)
        self.assertNotIn('password', self.state())

    def test_lost_create_and_put_responses_are_reconciled_without_repeating_writes(self):
        for operation in [('POST', INFRA), ('PUT', PROFILE + '/api-demo')]:
            self.cli.lose_response = operation
            with self.assertRaises(preview.Refused) as refusal:
                self.apply()
            self.assertNotIn(CANARY, str(refusal.exception))
        writes = self.cli.writes
        self.assertEqual(writes.count(('POST', INFRA)), 2)
        self.assertEqual(writes.count(('PUT', PROFILE + '/api-demo')), 1)
        self.assertFalse(self.apply()['changed'])
        self.assertEqual(self.cli.writes, writes)
        self.assertNotIn('token', self.state())

    def test_concurrent_edit_prevents_put(self):
        self.cli.on_health = lambda: self.cli.override['env'].update(KEEP='newer')
        with self.assertRaises(preview.Refused):
            self.apply()
        self.assertEqual(self.cli.override['env']['KEEP'], 'newer')
        self.assertFalse(any(method == 'PUT' for method, _ in self.cli.writes))

    def test_rejects_production_wrong_target_or_untrusted_project_before_provisioning(self):
        for change in [dict(branch='main'), dict(branch='master'), dict(branch='production'),
                       dict(branch='Main'), dict(branch='PROD'), dict(branch='Production'),
                       dict(branch='prod'), dict(isProduction=True), dict(executorId='remote'),
                       dict(projectId='other'), dict(commitSha='b' * 40), dict(id='different')]:
            with self.subTest(change=change):
                self.cli = FakeCDS()
                self.cli.read_only = True
                self.cli.branch.update(change)
                with self.assertRaises(preview.Refused):
                    self.apply()
                self.assertFalse(self.cli.writes)
        for change in [dict(paused=True), dict(defaultBranch='feature-1'), dict(gitDefaultBranch='feature/test')]:
            self.cli = FakeCDS()
            self.cli.read_only = True
            self.cli.project.update(change)
            with self.assertRaises(preview.Refused):
                self.apply()
            self.assertFalse(self.cli.writes)
        self.cli = FakeCDS()
        self.cli.read_only = True
        self.cli.branches.append(dict(self.cli.branch, id='another'))
        with self.assertRaises(preview.Refused):
            self.apply()
        self.assertFalse(self.cli.writes)

    def test_unauthorized_or_plain_http_never_provisions_or_echoes_server_error(self):
        self.cli.read_only = True
        for code in [401, 403]:
            self.cli.deny = code
            with self.assertRaises(SystemExit) as error:
                self.invoke('--apply-trusted-preview', self.private)
            self.assertNotIn(CANARY, str(error.exception))
            self.assertIn(str(code), str(error.exception))
            self.assertFalse(self.cli.writes)
        self.cli = FakeCDS()
        self.cli.origin = 'http://cds.invalid'
        with self.assertRaises(preview.Refused):
            self.apply()
        self.assertFalse(self.cli.calls)
        self.assertFalse(self.private.exists())

    def test_untrusted_manifest_and_unsafe_existing_overrides_are_rejected(self):
        for change in [dict(command='echo'), dict(password=CANARY), dict(profile='../other'),
                       dict(commit='a' * 7), dict(logNamespace=SPEC['cacheNamespace'], logKey=SPEC['cacheKey'])]:
            with self.assertRaises(preview.Refused):
                preview.run(self.cli, dict(SPEC, **change), self.private)
        self.assertFalse(self.cli.calls)
        for override in [{'env': {'PASSWORD': '***'}}, {'command': 'custom'}]:
            self.cli.override = override
            with self.assertRaises(preview.Refused):
                self.apply()
        self.assertFalse(self.cli.writes)

    def test_missing_private_state_or_missing_bound_resource_never_replaces_data(self):
        result = self.apply()
        self.cli.calls.clear()
        with self.assertRaises(preview.Refused):
            preview.run(self.cli, SPEC, self.root / 'other-state')
        del self.cli.services[result['infraIds'][0]]
        with self.assertRaises(preview.Refused):
            self.apply()
        self.assertFalse(self.cli.writes)

    def test_shared_or_symlinked_state_is_refused_before_remote_writes(self):
        self.private.mkdir(mode=0o700)
        self.private.chmod(0o755)
        with self.assertRaises(preview.Refused):
            self.apply()
        self.private.chmod(0o700)
        link = self.root / 'state-link'
        link.symlink_to(self.private, target_is_directory=True)
        with self.assertRaises(preview.Refused):
            preview.run(self.cli, SPEC, link)
        self.assertFalse(self.cli.writes)
        self.apply()
        self.cli.calls.clear()
        next(self.private.glob('*.json')).chmod(0o644)
        with self.assertRaises(preview.Refused):
            self.apply()
        self.assertFalse(self.cli.writes)

    def test_stuck_health_is_bounded_and_changed_contract_cannot_adopt_checkpoint(self):
        self.cli.health = ['starting'] * 100
        with self.assertRaises(preview.Refused):
            self.apply()
        self.assertGreater(self.sleep.call_count, 0)
        self.assertLess(self.sleep.call_count, 100)
        self.assertFalse(any(method == 'PUT' for method, _ in self.cli.writes))
        self.cli.calls.clear()
        self.cli.health.clear()
        with self.assertRaises(preview.Refused):
            preview.run(self.cli, dict(SPEC, appId='another'), self.private)
        self.assertFalse(self.cli.writes)

    def test_changed_binding_after_success_is_not_overwritten(self):
        self.apply()
        self.cli.calls.clear()
        self.cli.override['env']['apollo:MetaServer'] = 'http://manual.invalid'
        with self.assertRaises(preview.Refused):
            self.apply()
        self.assertFalse(self.cli.writes)

    def test_service_drift_is_refused_before_restart_or_rebinding(self):
        redis, apollo = self.apply()['infraIds']
        self.cli.calls.clear()
        self.cli.read_only = True
        original = deepcopy(self.cli.services)
        env = original[apollo]['env']
        for name, change in [
            (redis, {'command': ['sh', '-c', 'redis-server']}),
            (apollo, {'command': ['node', '-e', 'process.exit(0)']}),
            (redis, {'restartPolicy': 'always'}),
            (apollo, {'entrypoint': 'sh'}),
            (apollo, {'env': dict(env, APP_ID='another')}),
            (apollo, {'env': dict(env, CACHE_HOST='***')}),
            (apollo, {'env': dict(env, EXTRA='unexpected')}),
            (apollo, {'env': {k: v for k, v in env.items() if k != 'LOG_KEY'}}),
            (redis, {'healthCheck': {'command': 'true'}}),
        ]:
            with self.subTest(service=name, field=next(iter(change))):
                self.cli.services = deepcopy(original)
                self.cli.services[name].update(change, status='stopped')
                with self.assertRaises(preview.Refused):
                    self.apply()
        self.assertFalse(self.cli.writes)

    def test_private_checkpoint_and_receipt_ignore_permissive_process_umask(self):
        os.umask(0o022)
        self.cli.health = ['unhealthy']
        with self.assertRaises(preview.Refused):
            self.apply()
        self.assertIn('password', self.state())
        self.assertTrue(self.apply()['changed'])
        self.assertNotIn('password', self.state())


class ApolloRuntimeTests(unittest.TestCase):
    def test_private_configuration_protocol(self):
        # The CDS Skill workflow runs this Python suite on a runner with Node.
        subprocess.run(['node', '--test', str(Path(__file__).with_suffix('.cjs'))],
                       check=True, timeout=30)


if __name__ == '__main__':
    unittest.main()
