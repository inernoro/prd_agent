"""主备 CDS：离线发现、凭据隔离、失败不切换以及真实 HTTP 部署目标验证。"""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

spec = importlib.util.spec_from_file_location('instance_cli', Path(__file__).resolve().parents[1] / 'cli/cdscli.py')
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)


def run(*argv):
    output = io.StringIO()
    with contextlib.redirect_stdout(output):
        try:
            cli.main(list(argv))
        except SystemExit as error:
            return error.code, output.getvalue()
    return 0, output.getvalue()


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    subprocess.run(['git', 'init', '-q', str(tmp_path)], check=True)
    subprocess.run(['git', '-C', str(tmp_path), 'remote', 'add', 'origin', 'https://github.com/acme/app.git'], check=True)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(cli, '_USER_CREDENTIALS_PATH', str(tmp_path / 'personal' / 'connections.json'))
    for key in cli._EXPLICIT_CREDENTIAL_ENV:
        monkeypatch.delenv(key, raising=False)
        monkeypatch.setitem(cli._EXPLICIT_CREDENTIAL_ENV, key, '')
    catalog = {'version': 1, 'instances': [
        {'id': 'primary', 'name': '主用', 'role': 'primary', 'url': 'https://primary.example'},
        {'id': 'standby', 'name': '备用', 'role': 'standby', 'url': 'https://standby.example'},
    ]}
    (tmp_path / 'cds-instances.json').write_text(json.dumps(catalog))
    return tmp_path, catalog


def save(host, project, key):
    cli._save_local_credentials(host=host, project_id=project, project_key=key)


def ready(*args, **kwargs):
    return 200, {'id': 'b', 'githubRepoFullName': 'acme/app', 'customEnv': {'SECRET': 'never-log'}}, {'content-type': 'application/json'}


def test_connect_archives_both_hosts_and_offline_list_never_prints_keys(workspace):
    root, _ = workspace
    save('https://primary.example', 'a', 'primary-secret')
    save('https://standby.example', 'b', 'standby-secret')
    status, output = run('instance', 'list')
    assert status == 0
    assert 'secret' not in output
    store = json.loads((root / '.cds/instance-credentials.json').read_text())
    assert len(store['hosts']) == 2
    assert (root / '.cds/instance-credentials.json').stat().st_mode & 0o777 == 0o600
    exclude = (root / '.git/info/exclude').read_text()
    assert '/.cds/instance-credentials.json' in exclude


def test_selection_overrides_inherited_keys_and_keeps_old_host_reversible(workspace, monkeypatch):
    root, _ = workspace
    save('https://primary.example', 'a', 'primary-secret')
    save('https://standby.example', 'b', 'standby-secret')
    monkeypatch.setattr(cli, '_request', ready)
    assert run('instance', 'use', 'standby')[0] == 0
    monkeypatch.setenv('CDS_HOST', 'https://primary.example')
    monkeypatch.setenv('AI_ACCESS_KEY', 'primary-global-secret')
    calls = []
    def call(method, path, **kwargs):
        calls.append((os.environ['CDS_HOST'], os.environ['CDS_PROJECT_KEY'], os.environ.get('AI_ACCESS_KEY'), path))
        return {'projects': []}
    monkeypatch.setattr(cli, '_call', call)
    assert run('project', 'list')[0] == 0
    assert calls == [('https://standby.example', 'standby-secret', None, '/api/projects')]
    assert json.loads((root / '.cds/instance-credentials.json').read_text())['hosts']['https://primary.example']['projectKey'] == 'primary-secret'
    evidence = list((root / '.cds/instance-checks').glob('*.json'))
    assert len(evidence) == 1
    assert 'never-log' not in evidence[0].read_text()


@pytest.mark.parametrize('explicit', [False, True])
def test_strict_inspection_uses_selected_store_not_legacy_pointer(workspace, monkeypatch, explicit):
    root, _ = workspace
    save('https://standby.example', 'b', 'cdsp_standby_private')
    save('https://primary.example', 'a', 'cdsp_primary_private')
    legacy = (root / '.cds/credentials.json').read_bytes()
    monkeypatch.setattr(cli, '_request', ready)
    if explicit:
        argv = ('--instance', 'standby', 'auth', 'inspect', '--strict')
    else:
        assert run('instance', 'use', 'standby')[0] == 0
        argv = ('auth', 'inspect', '--strict')
    status, output = run(*argv)
    assert status == 0, output
    summary = json.loads(output)['data']
    assert summary['host'] == 'https://standby.example' and summary['projectId'] == 'b'
    assert summary['workspaceCredentials']['host'] == 'https://standby.example'
    assert summary['conflicts'] == []
    assert (root / '.cds/credentials.json').read_bytes() == legacy
    assert 'cdsp_primary_private' not in output and 'cdsp_standby_private' not in output


@pytest.mark.parametrize("offline", [False, True])
def test_embedded_instance_restores_the_callers_environment(workspace, monkeypatch, offline):
    save("https://standby.example", "b", "cdsp_standby_private")
    save("https://primary.example", "a", "cdsp_primary_private")
    monkeypatch.setenv("CDS_HOST", "https://primary.example")
    monkeypatch.setenv("CDS_PROJECT_KEY", "cdsp_primary_private")
    original = {key: os.environ.get(key) for key in cli._EXPLICIT_CREDENTIAL_ENV}
    explicit = cli._EXPLICIT_CREDENTIAL_ENV.copy()
    monkeypatch.setattr(cli, "_request", (lambda *a, **kw: (0, {}, {})) if offline else ready)
    code, _ = run("--instance", "standby", "auth", "inspect", "--strict")
    assert (code != 0) == offline
    assert original == {key: os.environ.get(key) for key in original}
    assert explicit == cli._EXPLICIT_CREDENTIAL_ENV
    status, output = run("auth", "inspect", "--strict")
    assert status == 0 and json.loads(output)["data"]["projectId"] == "a"
    assert original == {key: os.environ.get(key) for key in original}


def test_selected_bootstrap_inspection_cannot_reload_primary_project_key(workspace, monkeypatch):
    root, _ = workspace
    cli._save_local_credentials(host='https://standby.example', bootstrap_key='cdsg_standby_private')
    save('https://primary.example', 'a', 'cdsp_primary_private')
    cli._write_instance_private('active-instance.json', {'id': 'standby'})
    summarize = cli._credential_summary
    checked = []
    def observe(*args, **kwargs):
        summary = summarize(*args, **kwargs)
        assert cli._auth_headers()['X-AI-Access-Key'] == 'cdsg_standby_private'
        assert not os.environ.get('CDS_PROJECT_KEY') and not os.environ.get('CDS_PROJECT_ID')
        checked.append(summary['host'])
        return summary
    monkeypatch.setattr(cli, '_credential_summary', observe)
    status, output = run('auth', 'inspect', '--strict')
    assert status == 0, output
    assert checked == ['https://standby.example']
    assert json.loads(output)['data']['workspaceCredentials']['host'] == 'https://standby.example'
    assert 'X-AI-Access-Key' not in cli._auth_headers()
    assert all(os.environ.get(key) is None for key in cli._EXPLICIT_CREDENTIAL_ENV)


@pytest.mark.parametrize('response', [
    (401, {'error': 'unauthorized'}, {}),
    (0, {'error': 'timeout'}, {}),
    (200, {'id': 'b', 'githubRepoFullName': 'someone/else'}, {}),
    (200, {'id': 'wrong', 'githubRepoFullName': 'acme/app'}, {}),
    (200, {'project': None}, {}),
])
def test_failed_checks_do_not_select_or_deploy_and_are_audited(workspace, monkeypatch, response):
    root, _ = workspace
    save('https://primary.example', 'a', 'primary-secret')
    save('https://standby.example', 'b', 'standby-secret')
    cli._write_instance_private('active-instance.json', {'id': 'primary'})
    monkeypatch.setattr(cli, '_request', lambda *args, **kwargs: response)
    assert run('instance', 'use', 'standby')[0] != 0
    assert json.loads((root / '.cds/active-instance.json').read_text()) == {'id': 'primary'}
    assert len(list((root / '.cds/instance-checks').glob('*.json'))) == 1


@pytest.mark.parametrize('origin,target', [
    ('https://github.com/acme/app.git', {'gitRepoUrl': 'https://gitlab.com/unrelated/acme/app.git'}),
    ('https://github.com/acme/app.git', {'gitRepoUrl': 'https://gitlab.com/acme/app.git'}),
    ('https://gitlab.com/team-a/acme/app.git', {'gitRepoUrl': 'https://gitlab.com/team-b/acme/app.git'}),
    ('https://github.com/acme/app.git', {'gitRepoUrl': 'https://gitlab.com/acme/app.git', 'githubRepoFullName': 'acme/app'}),
])
@pytest.mark.parametrize('operation', ['connect', 'use', 'scoped-write'])
def test_complete_repository_identity_rejects_foreign_target(workspace, monkeypatch, origin, target, operation):
    root, _ = workspace
    subprocess.run(['git', 'remote', 'set-url', 'origin', origin], check=True)
    save('https://standby.example', 'b', 'standby-private')
    save('https://primary.example', 'a', 'primary-private')
    cli._write_instance_private('active-instance.json', {'id': 'primary'})
    names = ('credentials.json', 'connection.json', 'active-instance.json')
    before = {name: json.loads((root / '.cds' / name).read_text()) for name in names}
    writes = []
    def request(method, path, **kwargs):
        if path.endswith('/access-requests'):
            return 201, {'requestId': 'repo-check', 'pollToken': 'private-poll'}, {}
        if path.endswith('/access-requests/repo-check'):
            return 200, {'status': 'approved', 'authorizationKey': 'standby-private'}, {}
        if path == '/api/host-stats':
            return 200, {'cpu': {'cores': 4, 'loadAvg1': 1, 'loadPercent': 25}}, {}
        return 200, {'id': 'b', **target}, {}
    monkeypatch.setattr(cli, '_load_user_credential', lambda _host: '')
    monkeypatch.setattr(cli, '_request', request)
    monkeypatch.setattr(cli, '_call', lambda *a, **kw: (writes.append((a, kw)) or {}))
    argv = ('--instance', 'standby', 'branch', 'create', '--branch', 'feature') if operation == 'scoped-write' else (
        ('instance', 'connect', 'standby', '--project', 'b') if operation == 'connect' else ('instance', 'use', 'standby'))
    code, output = run(*argv)
    assert code != 0, output
    assert not writes
    assert {name: json.loads((root / '.cds' / name).read_text()) for name in names} == before
    evidence = [json.loads(p.read_text()) for p in (root / '.cds/instance-checks').glob('*.json')]
    assert evidence and all(not e['repositoryMatched'] and not e['ready'] for e in evidence)


@pytest.mark.parametrize('origin,target', [
    ('https://github.com/ACME/App.git', {'gitRepoUrl': 'git@github.com:acme/app.git'}),
    ('git@gitlab.com:group/nested/app.git', {'gitRepoUrl': 'https://gitlab.com/group/nested/app.git'}),
    ('https://github.com/acme/app.git', {'githubRepoFullName': 'Acme/App'}),
])
def test_complete_repository_identity_preserves_supported_same_repository(workspace, monkeypatch, origin, target):
    root, _ = workspace
    subprocess.run(['git', 'remote', 'set-url', 'origin', origin], check=True)
    save('https://standby.example', 'b', 'standby-private')
    monkeypatch.setattr(cli, '_request', lambda *a, **kw: (200, {'id': 'b', **target}, {}))
    code, output = run('instance', 'use', 'standby')
    assert code == 0 and json.loads(output)['data']['repositoryMatched'] is True
    assert json.loads((root / '.cds/active-instance.json').read_text()) == {'id': 'standby'}


def test_missing_credentials_never_send_primary_key_to_standby(workspace, monkeypatch):
    save('https://primary.example', 'a', 'primary-secret')
    monkeypatch.setattr(cli, '_request', lambda *a, **kw: pytest.fail('must not contact target without its credential'))
    assert run('--instance', 'standby', 'branch', 'create', '--branch', 'main')[0] != 0


def test_global_override_does_not_change_persistent_selection(workspace, monkeypatch):
    root, _ = workspace
    save('https://standby.example', 'b', 'standby-secret')
    cli._write_instance_private('active-instance.json', {'id': 'primary'})
    monkeypatch.setattr(cli, '_request', ready)
    monkeypatch.setattr(cli, '_call', lambda *a, **kw: {'projects': []})
    assert run('--instance', 'standby', 'project', 'list')[0] == 0
    assert json.loads((root / '.cds/active-instance.json').read_text()) == {'id': 'primary'}


def test_catalog_sync_projects_only_public_fields(workspace, monkeypatch):
    root, catalog = workspace
    save('https://primary.example', 'a', 'primary-secret')
    catalog['instances'][0]['key'] = 'never-copy'
    monkeypatch.setattr(cli, '_request', lambda *a, **kw: (200, catalog, {}))
    assert run('instance', 'sync')[0] == 0
    assert 'never-copy' not in (root / 'cds-instances.json').read_text()


def test_real_http_target_receives_only_its_key_after_selection_and_process_restart(workspace):
    root, catalog = workspace
    calls = []
    class Target(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass
        def do_GET(self):
            calls.append((self.command, self.path, self.headers.get('X-CDS-Project-Key'), self.headers.get('X-AI-Access-Key')))
            self.send_response(200); self.send_header('Content-Type', 'application/json'); self.end_headers()
            if self.path == '/api/host-stats':
                body = {'cpu': {'cores': 4, 'loadAvg1': 1, 'loadPercent': 25}}
            elif self.path == '/api/agent/setup.json':
                body = {'version': 'cds-agent-setup.v1', 'cliVersion': cli.VERSION, 'minCliVersion': '0.17.5'}
            elif self.path == '/api/credentials/self-check':
                body = {'status': 'active', 'kind': 'project', 'projectId': 'b'}
            else:
                body = {'id': 'b', 'githubRepoFullName': 'acme/app'}
            self.wfile.write(json.dumps(body).encode())
        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers['content-length'])))
            calls.append((self.command, self.path, payload, self.headers.get('X-CDS-Project-Key')))
            self.send_response(200); self.send_header('Content-Type', 'application/json'); self.end_headers()
            self.wfile.write(json.dumps({'id': 'target-branch', 'branch': payload['branch'], 'projectId': payload['projectId']}).encode())
    server = ThreadingHTTPServer(('127.0.0.1', 0), Target)
    thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
    host = f'http://127.0.0.1:{server.server_port}'
    catalog['instances'][1]['url'] = host
    (root / 'cds-instances.json').write_text(json.dumps(catalog))
    save('https://primary.example', 'a', 'primary-secret')
    save(host, 'b', 'standby-secret')
    # Start from the primary legacy pointer, as a process after primary failure would.
    save('https://primary.example', 'a', 'primary-secret')
    env = {k: v for k, v in os.environ.items() if k not in cli._EXPLICIT_CREDENTIAL_ENV}
    try:
        for argv in [('instance', 'use', 'standby'), ('auth', 'inspect', '--strict'),
                     ('setup-check', '--host', host, '--project', 'b', '--skills', 'cds'),
                     ('branch', 'create', '--branch', 'feature')]:
            completed = subprocess.run([os.sys.executable, str(Path(cli.__file__).resolve()), *argv], cwd=root, env=env, capture_output=True, text=True)
            assert completed.returncode == 0, completed.stdout + completed.stderr
            assert 'standby-secret' not in completed.stdout
        assert calls[0][0:2] == ('GET', '/api/projects/b')
        assert [call[1] for call in calls[1:4]] == ['/api/agent/setup.json', '/api/credentials/self-check', '/api/projects/b']
        assert calls[4][0:2] == ('GET', '/api/host-stats')
        assert calls[5][0:3] == ('POST', '/api/branches', {'projectId': 'b', 'branch': 'feature'})
        assert 'primary-secret' not in repr(calls)
        assert 'standby-secret' in repr(calls)
    finally:
        server.shutdown(); server.server_close(); thread.join()


@pytest.mark.parametrize("matching", [False, True])
@pytest.mark.parametrize("context_present", [False, True])
def test_connect_validates_repository_before_changing_default(workspace, monkeypatch, matching, context_present):
    root, _ = workspace
    save('https://primary.example', 'a', 'primary-secret')
    old = (root / '.cds/credentials.json').read_text()
    context = root / '.cds/connection.json'
    if not context_present:
        context.unlink()
    old_context = json.loads(context.read_text()) if context_present else None
    calls = []
    cli._write_instance_private('active-instance.json', {'id': 'primary'})
    def request(method, path, **kwargs):
        calls.append((method, path))
        if method == 'POST':
            return 201, {'requestId': 'r', 'pollToken': 'poll'}, {}
        if path.endswith('/access-requests/r'):
            return 200, {'status': 'approved', 'authorizationKey': 'standby-secret'}, {}
        if path == '/api/projects/a':
            return 200, {'id': 'a', 'githubRepoFullName': 'acme/app'}, {}
        return 200, {'id': 'b', 'githubRepoFullName': 'acme/app' if matching else 'wrong/repo'}, {}
    monkeypatch.setattr(cli, '_request', request)
    status, output = run('instance', 'connect', 'standby', '--project', 'b')
    assert status == 0 if matching else status != 0
    assert 'standby-secret' not in output
    current = json.loads((root / '.cds/credentials.json').read_text())
    assert current['projectId'] == 'b' if matching else current == json.loads(old)
    assert json.loads((root / '.cds/active-instance.json').read_text()) == {'id': 'standby' if matching else 'primary'}
    if matching:
        assert json.loads(context.read_text())['host'] == 'https://standby.example'
    else:
        assert (json.loads(context.read_text()) if context.exists() else None) == old_context
        code, restored = run('connect', '--host', 'https://primary.example', '--recover')
        assert code == 0 and json.loads(restored)['data']['reused'] is True
        assert all('identity-connections' not in path for _, path in calls)


def test_instance_check_refuses_redirect_without_forwarding_credentials(workspace):
    root, catalog = workspace
    paths = []
    class Target(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass
        def do_GET(self):
            paths.append(self.path)
            self.send_response(302)
            self.send_header('Location', '/would-leak')
            self.end_headers()
    server = ThreadingHTTPServer(('127.0.0.1', 0), Target)
    thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
    host = f'http://127.0.0.1:{server.server_port}'
    catalog['instances'][1]['url'] = host
    (root / 'cds-instances.json').write_text(json.dumps(catalog))
    save('https://primary.example', 'a', 'primary-secret')
    save(host, 'b', 'standby-secret')
    cli._write_instance_private('active-instance.json', {'id': 'primary'})
    try:
        status, output = run('instance', 'use', 'standby')
        assert status != 0
        assert paths == ['/api/projects/b']
        assert 'standby-secret' not in output
        assert json.loads((root / '.cds/active-instance.json').read_text()) == {'id': 'primary'}
    finally:
        server.shutdown(); server.server_close(); thread.join()


def test_fresh_install_discovers_bundled_sites_offline(workspace, monkeypatch):
    root, _ = workspace
    (root / 'cds-instances.json').unlink()
    monkeypatch.setattr(cli, '_request', lambda *a, **kw: pytest.fail('offline discovery must not call any host'))
    code, text = run('instance', 'list')
    data = json.loads(text)['data']
    assert code == 0
    assert [(x['id'], x['url']) for x in data['instances']] == [
        ('primary', 'https://cds.miduo.org'), ('standby', 'https://mycds.net')]
    assert all(not x['connected'] for x in data['instances'])
    assert not (root / 'cds-instances.json').exists()


def test_bundled_standby_without_membership_never_receives_primary_key(workspace, monkeypatch):
    root, _ = workspace
    (root / 'cds-instances.json').unlink()
    save('https://cds.miduo.org', 'source-project', 'primary-only-secret')
    monkeypatch.setenv('CDS_HOST', 'https://cds.miduo.org')
    monkeypatch.setenv('AI_ACCESS_KEY', 'primary-global-secret')
    def source_only(method, path, **kwargs):
        assert cli._cds_base() == 'https://cds.miduo.org'
        assert (method, path) == ('GET', '/api/cluster/identity/status')
        return 200, {'enabled': False}, {}
    monkeypatch.setattr(cli, '_request', source_only)
    code, text = run('instance', 'use', 'standby')
    assert code == 2 and '统一授权尚未核对' in json.loads(text)['error']
    assert 'secret' not in text
    assert not (root / '.cds/active-instance.json').exists()


@pytest.mark.parametrize("issued", [False, True])
@pytest.mark.parametrize("named", [False, True])
def test_created_project_locator_survives_instance_rollback_and_retry(workspace, monkeypatch, issued, named):
    root, _ = workspace
    save('https://primary.example', 'a', 'primary-secret')
    previous = {n: (root / '.cds' / n).read_bytes() for n in ('credentials.json', 'connection.json')}
    cli._write_instance_private('active-instance.json', {'id': 'primary'})
    monkeypatch.setattr(cli, '_load_user_credential', lambda host: '')
    monkeypatch.setattr(cli, 'try_self_heal_project_credential', lambda *a: None)
    calls = []
    project_reads = []
    def request(method, path, **kwargs):
        calls.append((method, path))
        headers = {k.lower(): v for k, v in {**cli._auth_headers(), **(kwargs.get('extra_headers') or {})}.items()}
        assert 'primary-secret' not in headers.values()
        if method == 'GET' and path == '/api/projects/created':
            project_reads.append(headers)
            if issued and len(project_reads) == 2:
                return 0, {'error': 'timeout'}, {}
        if path == '/api/bootstrap-access-requests':
            return 201, {'requestId': 'create', 'pollToken': 'poll'}, {}
        if path.endswith('/bootstrap-access-requests/create'):
            return 200, {'status': 'approved', 'authorizationKey': 'cdsg_once'}, {}
        if method == 'POST' and path == '/api/projects':
            return 201, {'project': {'id': 'created', **({'name': 'Demo'} if named else {}), 'slug': 'demo', 'gitRepoUrl': 'https://github.com/acme/app.git'},
                         **({'issuedProjectKey': {'plaintext': 'cdsp_target'}} if issued else {})}, {}
        if path == '/api/projects/created/access-requests':
            return 201, {'requestId': 'restore', 'pollToken': 'poll'}, {}
        if path.endswith('/access-requests/restore'):
            return 200, {'status': 'approved', 'authorizationKey': 'cdsp_target'}, {}
        return 200, {'id': 'created', 'gitRepoUrl': 'https://github.com/acme/app.git'}, {}
    monkeypatch.setattr(cli, '_request', request)
    argv = ('instance', 'connect', 'standby', '--new-project', '--create-project', 'Demo')
    code, output = run(*argv)
    assert code != 0, output
    assert all(json.loads((root / '.cds' / n).read_text()) == json.loads(b) for n, b in previous.items())
    assert json.loads((root / '.cds/active-instance.json').read_text()) == {'id': 'primary'}
    code, output = run(*argv)
    assert code == 0, output
    assert calls.count(('POST', '/api/projects')) == 1
    assert calls.count(('POST', '/api/bootstrap-access-requests')) == 1
    assert (('POST', '/api/projects/created/access-requests') in calls) is (not issued)
    assert json.loads((root / '.cds/credentials.json').read_text())['projectId'] == 'created'
    assert 'primary-secret' not in output and 'cdsp_target' not in output
    assert 'projectKey' not in json.loads((root / '.cds/connection.json').read_text())
    assert (root / '.cds/instance-credentials.json').stat().st_mode & 0o777 == 0o600


@pytest.mark.parametrize('approved', [False, True])
@pytest.mark.parametrize('mode', ['connect', 'init', 'init-yes'])
def test_plain_connect_reconciles_selection_only_after_success_across_processes(workspace, approved, mode):
    root, catalog = workspace
    calls = []
    class Target(BaseHTTPRequestHandler):
        def log_message(self, *args): pass
        def send(self, body):
            self.send_response(200); self.send_header('Content-Type', 'application/json'); self.end_headers()
            self.wfile.write(json.dumps(body).encode())
        def do_POST(self):
            calls.append((self.command, self.path, self.headers.get('X-AI-Access-Key')))
            self.send({'requestId': 'r', 'pollToken': 'poll'})
        def do_GET(self):
            key = self.headers.get('X-AI-Access-Key')
            calls.append((self.command, self.path, key))
            if self.path.endswith('/access-requests/r'):
                self.send({'status': 'approved', 'authorizationKey': 'cdsp_target'} if approved else {'status': 'rejected'})
            elif self.path == '/api/projects/b':
                assert key == 'cdsp_target'
                self.send({'id': 'b', 'gitRepoUrl': 'https://github.com/acme/app.git'})
            elif self.path == '/api/projects':
                assert key == 'cdsp_target'
                self.send({'projects': [{'id': 'b'}]})
            else: self.send({})
    server = ThreadingHTTPServer(('127.0.0.1', 0), Target)
    thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
    host = f'http://127.0.0.1:{server.server_port}'
    catalog['instances'][1]['url'] = host
    (root / 'cds-instances.json').write_text(json.dumps(catalog))
    save('https://primary.example', 'a', 'cdsp_primary')
    cli._write_instance_private('active-instance.json', {'id': 'primary'})
    env = {k: v for k, v in os.environ.items() if k not in cli._EXPLICIT_CREDENTIAL_ENV}
    def command(*argv, answers=None):
        return subprocess.run([os.sys.executable, str(Path(cli.__file__).resolve()), *argv], cwd=root, env=env, input=answers, capture_output=True, text=True)
    try:
        if mode == 'connect':
            connected = command('connect', '--host', host, '--project', 'b')
        elif mode == 'init':
            connected = command('init', answers=f'{host}\nb\n')
        else:
            env.update({'CDS_HOST': host, 'CDS_PROJECT_ID': 'b', 'CDS_PROJECT_KEY': 'cdsp_target' if approved else '', 'AI_ACCESS_KEY': ''})
            connected = command('init', '--yes')
            for k in cli._EXPLICIT_CREDENTIAL_ENV: env.pop(k, None)
        assert connected.returncode == (0 if approved else 1 if mode == 'init-yes' else 2), connected.stdout + connected.stderr
        active = root / '.cds/active-instance.json'
        if approved:
            saved = json.loads((root / '.cds/credentials.json').read_text())
            assert saved['host'] == host and saved['projectId'] == 'b'
            assert not active.exists()
            listed = command('project', 'list')
            assert listed.returncode == 0, listed.stdout + listed.stderr
            assert json.loads(listed.stdout)['data'] == [{'id': 'b'}]
            assert calls[-1] == ('GET', '/api/projects', 'cdsp_target')
        else:
            assert json.loads(active.read_text()) == {'id': 'primary'}
            assert json.loads((root / '.cds/credentials.json').read_text())['projectId'] == 'a'
        assert 'cdsp_primary' not in repr(calls)
    finally:
        server.shutdown(); server.server_close(); thread.join()


def test_implicit_cloud_setup_stops_before_using_the_selected_instance(workspace, monkeypatch):
    save('https://primary.example', 'a', 'cdsp_primary')
    cli._write_instance_private('active-instance.json', {'id': 'primary'})
    monkeypatch.setitem(cli._EXPLICIT_CREDENTIAL_ENV, 'CDS_HOST', 'https://standby.example')
    monkeypatch.setitem(cli._EXPLICIT_CREDENTIAL_ENV, 'CDS_PROJECT_KEY', 'cdsp_standby')
    monkeypatch.setattr(cli, '_request', lambda *a, **kw: pytest.fail('must not change hosts'))
    code, output = run('setup-check')
    assert code != 0 and 'credential_conflict' in output
    assert 'cdsp_' not in output


def test_explicit_scoped_init_keeps_previous_default_selection(workspace, monkeypatch):
    root, _ = workspace
    save('https://primary.example', 'a', 'cdsp_primary')
    save('https://standby.example', 'b', 'cdsp_standby')
    save('https://primary.example', 'a', 'cdsp_primary')
    cli._write_instance_private('active-instance.json', {'id': 'primary'})
    monkeypatch.setattr(cli, '_request', ready)
    code, output = run('--instance', 'standby', 'init', '--yes')
    assert code == 0, output
    assert json.loads((root / '.cds/active-instance.json').read_text()) == {'id': 'primary'}
    assert json.loads((root / '.cds/credentials.json').read_text())['host'] == 'https://standby.example'
    calls = []
    monkeypatch.setattr(cli, '_call', lambda *a, **kw: (calls.append((cli._cds_base(), cli._auth_headers()['X-AI-Access-Key'])) or {'projects': []}))
    assert run('project', 'list')[0] == 0
    assert calls == [('https://primary.example', 'cdsp_primary')]


@pytest.mark.parametrize('command', [
    ('connect', '--host', 'https://standby.example', '--project', 'b'),
    ('instance', 'connect', 'standby', '--project', 'b'),
])
def test_onboarding_rejects_global_instance_before_requests_or_pointer_changes(workspace, monkeypatch, command):
    root, _ = workspace
    save('https://primary.example', 'a', 'cdsp_primary')
    cli._write_instance_private('active-instance.json', {'id': 'primary'})
    before = {n: (root / '.cds' / n).read_bytes() for n in ('credentials.json', 'connection.json', 'active-instance.json', 'instance-credentials.json')}
    calls = []
    monkeypatch.setattr(cli, '_request', lambda method, path, **kw: (calls.append((method, path)) or (418, {}, {})))
    code, _ = run('--instance', 'standby', *command)
    assert code == 2
    assert calls == []
    assert all((root / '.cds' / n).read_bytes() == content for n, content in before.items())


def test_cluster_member_reuses_only_authenticated_authority_grant(workspace, monkeypatch):
    root, catalog = workspace
    catalog['cluster'] = {'id': 'fixture-cluster', 'authorityId': 'primary'}
    (root / 'cds-instances.json').write_text(json.dumps(catalog))
    save('https://primary.example', 'a', 'cdsp_source_value')
    calls = []
    def request(method, path, **kwargs):
        host = cli._cds_base()
        calls.append((host, method, path))
        assert cli._auth_headers().get('X-AI-Access-Key') == 'cdsp_source_value'
        if host == 'https://primary.example':
            assert path == '/api/cluster/identity/status'
            return 200, {'enabled': True, 'role': 'authority', 'clusterId': 'fixture-cluster',
                         'members': [{'nodeId': 'standby', 'url': 'https://standby.example', 'projects': {'a': 'b'}}]}, {}
        assert host == 'https://standby.example' and path == '/api/projects/b'
        return ready()
    monkeypatch.setattr(cli, '_request', request)
    code, text = run('instance', 'connect', 'standby', '--project', 'b')
    assert code == 0 and '统一授权' in text
    assert not any(method != 'GET' for _, method, _ in calls)
    assert 'cdsp_source_value' not in text
    assert json.loads((root / '.cds/credentials.json').read_text())['host'] == 'https://primary.example'
    assert all('access-requests' not in route for _, _, route in calls)


def test_declared_cluster_cannot_fall_back_to_an_old_member_key(workspace, monkeypatch):
    root, catalog = workspace
    catalog['cluster'] = {'id': 'fixture-cluster', 'authorityId': 'primary'}
    (root / 'cds-instances.json').write_text(json.dumps(catalog))
    save('https://standby.example', 'b', 'cdsp_old_member')
    save('https://primary.example', 'a', 'cdsp_source')
    def request(method, path, **kwargs):
        assert cli._cds_base() == 'https://primary.example'
        return 503, {'error': 'unavailable'}, {}
    monkeypatch.setattr(cli, '_request', request)
    code, text = run('instance', 'use', 'standby')
    assert code == 2 and '不会申请或使用独立授权' in text
    assert not (root / '.cds/active-instance.json').exists()


def test_member_issued_credentials_switch_back_without_new_approval(workspace, monkeypatch):
    root, catalog = workspace
    catalog['cluster'] = {'id': 'fixture-cluster', 'authorityId': 'primary'}
    (root / 'cds-instances.json').write_text(json.dumps(catalog))
    save('https://primary.example', 'a', 'cdsp_obsolete_authority_value')
    save('https://standby.example', 'b', 'cdsp_realm_value')
    def request(method, path, **kwargs):
        assert method == 'GET'
        assert cli._auth_headers().get('X-AI-Access-Key') == 'cdsp_realm_value'
        if path == '/api/projects/a':
            return 200, {'id': 'a', 'gitRepoUrl': 'https://github.com/acme/app.git'}, {}
        assert path == '/api/cluster/identity/status'
        if cli._cds_base() == 'https://standby.example':
            return 200, {'enabled': True, 'role': 'member', 'nodeId': 'standby', 'authorityNodeId': 'primary',
                         'authorityUrl': 'https://primary.example', 'clusterId': 'fixture-cluster', 'projects': {'a': 'b'}}, {}
        return 200, {'enabled': True, 'role': 'authority', 'clusterId': 'fixture-cluster',
                     'members': [{'nodeId': 'standby', 'url': 'https://standby.example', 'projects': {'a': 'b'}}]}, {}
    monkeypatch.setattr(cli, '_request', request)
    code, text = run('instance', 'connect', 'primary', '--project', 'a')
    assert code == 0 and '统一授权' in text
    assert 'cdsp_realm_value' not in text
    assert json.loads((root / '.cds/credentials.json').read_text())['host'] == 'https://standby.example'
