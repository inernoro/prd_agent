"""Exercise the design CLI entry points with an isolated workspace."""

import json
import subprocess
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit
from zipfile import ZipFile

import pytest

from test_cdscli_instances import cli, run, save, workspace  # noqa: F401


def test_framework_publish_reuses_project_authorization_and_validates_receipt(workspace, monkeypatch):
    root, _ = workspace
    save('https://cds.example', 'fixture', 'cdsp_fixture')
    source = root / 'framework.json'
    source.write_text(json.dumps({'rules': '# Shared'}), encoding='utf-8')
    commands = []

    def request(method, path, body, **kwargs):
        assert method == 'POST' and path == '/api/projects/fixture/design/frameworks/publish'
        assert kwargs['extra_headers'] == {}
        commands.append(body)
        return 201, {'projectId': 'fixture', 'reused': False, 'result': {
            'type': 'framework.publish', 'frameworkId': 'FW-shared', 'version': 1,
        }}, {}

    monkeypatch.setattr(cli, '_request', request)
    args = ('FW-shared', '--file', str(source), '--title', 'Shared', '--source-commit', 'a' * 40, '--expected-version', '0')
    for action in ('publish', 'import'):
        code, output = run('framework', action, *args)
        assert code == 0, output
        receipt = json.loads(output)['data']
        assert receipt['result']['version'] == 1
        assert receipt['adoptionUrl'] == 'https://cds.example/design?project=fixture&framework=FW-shared&version=1&tab=adoption'
    assert commands[0] == commands[1]
    assert commands[0] == {'type': 'framework.publish', 'frameworkId': 'FW-shared', 'title': 'Shared',
                           'expectedVersion': 0, 'sourceCommit': 'a' * 40, 'material': {'rules': '# Shared'},
                           'requestId': commands[0]['requestId']}
    code, output = run('framework', 'publish', *args, '--expected-version', '1')
    assert code == 2 and '回执' in output


@pytest.mark.parametrize('adopted, current, ask', [
    (None, None, True),          # 首次采用的版本也可能已经是 v6
    (5, None, True),             # 项目曾采用旧版，目标系统仍未接入
    (6, None, False),            # 没有待采用版本，回读不重复提示
    (5, 'FW-shared', False),      # 默认框架自动跟随下一次采用
    (None, 'FW-existing', False),  # 不提议覆盖其他框架
])
def test_intake_prompts_for_an_unbound_system_without_writing(workspace, monkeypatch, adopted, current, ask):
    save('https://cds.example', 'fixture', 'cdsp_fixture')
    system = {'id': 'orders', 'name': '订单系统', 'modules': [
        {'id': 'list'}, {'id': 'archive', 'framework': 'FW-legacy'}]}
    frame = {'id': 'FW-shared', 'latestVersion': 6}
    if current:
        system['framework'] = current
    if adopted:
        frame['adoptedVersion'] = adopted
    data = {'protocolVersion': 1, 'projectId': 'fixture', 'frameworks': [frame],
            'systems': [{'id': 'other', 'name': '订单系统', 'framework': 'FW-other', 'modules': []}, system]}
    requests = []

    def request(method, path, **kwargs):
        requests.append((method, path))
        return 200, data, {}

    monkeypatch.setattr(cli, '_request', request)
    args = ('--workspace-credential', 'design', 'intake')
    code, output = run(*args, '--check-default', 'orders', 'FW-shared')
    assert code == 0, output
    binding = json.loads(output)['data']['defaultBinding']
    assert binding['systemId'] == 'orders' and binding['currentFramework'] == current
    assert binding['adoptedVersion'] == adopted and binding['latestVersion'] == 6
    assert binding['moduleOverrides'] == [{'id': 'archive', 'framework': 'FW-legacy'}]
    assert ('prompt' in binding) is ask
    if ask:
        assert all(word in binding['prompt'] for word in ('订单系统', 'FW-shared', '采用 v6', '默认框架', '已有稿件'))
    assert requests == [('GET', '/api/projects/fixture/design/intake')]


def test_intake_distinguishes_unknown_or_incomplete_targets_from_unbound(workspace, monkeypatch):
    save('https://cds.example', 'fixture', 'cdsp_fixture')
    data = {'protocolVersion': 1, 'projectId': 'fixture', 'frameworks': [{'id': 'FW-a', 'latestVersion': 2}],
            'systems': [{'id': 'a', 'name': '系统 A', 'modules': []}, {'id': 'b', 'name': '系统 B'}]}
    monkeypatch.setattr(cli, '_request', lambda method, path, **kwargs: (200, data, {}))
    args = ('--workspace-credential', 'design', 'intake')
    code, output = run(*args)
    assert code == 0 and json.loads(output)['data'] == data
    for system_id, frame_id in [('missing', 'FW-a'), ('a', 'FW-missing'), ('b', 'FW-a')]:
        code, output = run(*args, '--check-default', system_id, frame_id)
        assert code != 0 and 'prompt' not in output and 'error' in json.loads(output)


def test_default_binding_check_is_discoverable_in_the_shipped_skills_and_menu():
    skills = Path(__file__).resolve().parents[2]
    for path in ('cds/SKILL.md', 'cds-design/SKILL.md', 'cds/reference/menu.md', 'cds/reference/design-intake.md'):
        guide = (skills / path).read_text(encoding='utf-8')
        assert 'design intake --check-default <系统编号> <框架编号>' in guide, path
        assert '系统默认' in guide and '首次采用' in guide, path
    reference = (skills / 'cds/reference/design-intake.md').read_text(encoding='utf-8')
    assert '只点了确认采用，都不写绑定' in reference
    assert 'moduleOverrides' in reference and 'scope.register' in reference


def test_scaffold_keeps_adopted_default_and_allows_an_explicit_trial(workspace, monkeypatch):
    root, _ = workspace
    save('https://cds.example', 'fixture', 'cdsp_fixture')
    framework = {'id': 'FW-01', 'projectId': 'fixture', 'versions': [
        {'version': 1, 'material': {'rules': '# Adopted'}},
        {'version': 2, 'adoption': None, 'material': {'rules': '# Trial'}},
    ]}
    monkeypatch.setattr(cli, '_request', lambda *_args, **_kwargs: (
        200, {'projectId': 'fixture', 'frameworks': [framework], 'designs': []}, {}))
    for label, expected, flags in [('default', 1, []), ('explicit', 2, ['--framework-version', '2'])]:
        destination = root / label
        code, output = run('design', 'scaffold', '--framework', 'FW-01', '--title', 'Fixture', '--dir', str(destination), *flags)
        assert code == 0, output
        assert json.loads((destination / 'design.json').read_text())['frameworkVersion'] == expected
    framework['versions'].pop(0)
    code, output = run('design', 'scaffold', '--framework', 'FW-01', '--title', 'Fixture', '--dir', str(root / 'missing'))
    assert code == 1 and '--framework-version' in output


def test_scaffold_pins_framework_and_preserves_rule_check_modes(workspace, monkeypatch):
    root, _ = workspace
    save('https://cds.example', 'fixture', 'cdsp_fixture')
    markdown = '''# Fixture

| 编号 | 规则 | 检查 |
|---|---|---|
| R-01 | Compare the header geometry | 自动：measure the same page header |
| R-02 | Check that the hierarchy is easy to read | 人工 |

## R-03 · Preserve existing headings
'''
    framework = {'id': 'FW-01', 'projectId': 'fixture', 'versions': [{'version': 4, 'material': {'rules': markdown}}]}
    monkeypatch.setattr(cli, '_request', lambda *_args, **_kwargs: (
        200, {'projectId': 'fixture', 'frameworks': [framework], 'designs': []}, {}))
    destination = root / 'draft'
    code, output = run('design', 'scaffold', '--framework', 'FW-01', '--title', 'Fixture', '--dir', str(destination))
    assert code == 0, output
    manifest = json.loads((destination / 'design.json').read_text())
    assert manifest['frameworkVersion'] == 4
    # 验收项编号是 A-xx（CDS 只认这种），ruleId 记框架规则；每条引用画面，测量项的预期以「检查：」开头
    assert [(row['id'], row['ruleId'], row['how']) for row in manifest['acceptance']] == [
        ('A-01', 'R-01', 'measure'), ('A-02', 'R-02', 'human'), ('A-03', 'R-03', 'human')]
    assert manifest['acceptance'][0]['expected'] == '检查：measure the same page header'
    assert {row['screenId'] for row in manifest['acceptance']} == {'home'}
    assert manifest['screens'][0]['entryReadySelector'] == '.cds-main'
    assert manifest['source'] == 'src'
    result = json.loads((destination / 'checks/result.json').read_text())
    assert result['passed'] == 0
    assert [(row['id'], row['ruleId']) for row in result['items']] == [('A-01', 'R-01'), ('A-02', 'R-02'), ('A-03', 'R-03')]
    assert {row['status'] for row in result['items']} == {'unverified'}
    # 原型由正式前端构建（门禁 G-10）：不再从 skeleton.html 生成静态页，写构建配置和入口
    assert (destination / 'prototype.json').exists() and (destination / 'src/main.tsx').exists()
    assert not (destination / 'dist/index.html').exists()


def test_scaffold_starts_with_the_v1_gate_layout_and_no_invented_results(workspace, monkeypatch):
    root, _ = workspace
    save('https://cds.example', 'fixture', 'cdsp_fixture')
    material = {'rules': '# Shared\n\n## R-01 · Preserve the active navigation state\n'}
    framework = {'id': 'FW-01', 'projectId': 'fixture', 'versions': [{'version': 4, 'material': material}]}
    monkeypatch.setattr(cli, '_request', lambda *_args, **_kwargs: (
        200, {'projectId': 'fixture', 'frameworks': [framework], 'designs': []}, {}))
    destination = root / 'draft'
    code, output = run('design', 'scaffold', '--framework', 'FW-01', '--title', '首稿', '--dir', str(destination))
    assert code == 0, output
    manifest = json.loads((destination / 'design.json').read_text(encoding='utf-8'))
    assert manifest['project'] == 'fixture' and manifest['title'] == '首稿'
    assert manifest['frameworkVersion'] == 4 and manifest['prototypeVersion'] == 1
    assert manifest['demo'] == [{'screen': 'home', 'title': '首稿', 'tip': '核对首画面主要内容与交互状态'}]
    assert manifest['highlights']['newScreens'] == ['home'] and manifest['highlights']['changes'][0]['screens'] == ['home']
    assert len(manifest['date']) == 10 and isinstance(manifest['notes'], str)
    assert [(item['id'], item['ruleId']) for item in manifest['acceptance']] == [('A-01', 'R-01')]
    screen = manifest['screens'][0]
    assert screen['route'] == '#/' and screen['entryReadySelector'] == '.cds-main'
    assert not (destination / manifest['prototype']).exists()
    assert (destination / 'prototype.json').exists()
    assert (destination / 'src/main.tsx').exists()
    assert all((destination / name).is_file() for name in [manifest['rationale'], manifest['checks'], *manifest['docs']])
    assert '（V1）' in (destination / '交付说明.md').read_text(encoding='utf-8').splitlines()[0]
    assert '（V1）' in (destination / manifest['rationale']).read_text(encoding='utf-8').splitlines()[0]
    assert json.loads((destination / 'versions.json').read_text()) == {'versions': []}
    assert json.loads((destination / 'changes/index.json').read_text()) == {'to': 1, 'from': []}
    results = json.loads((destination / manifest['checks']).read_text(encoding='utf-8'))
    assert results['total'] == len(results['items']) == 1 and results['passed'] == 0
    assert results['items'][0]['id'] == 'A-01' and results['items'][0]['ruleId'] == 'R-01'
    assert results['items'][0]['pass'] is False and results['items'][0]['status'] == 'unverified'
    assert not (destination / 'tools/gate-allow.json').exists()


def test_scaffold_follows_the_frontend_declared_by_the_framework(workspace, monkeypatch):
    root, _ = workspace
    save('https://cds.example', 'fixture', 'cdsp_fixture')
    subprocess.run(['git', 'init', '-q', str(root)], check=True)
    (root / 'starter').mkdir()
    (root / 'starter/main.tsx').write_text('// starter page', encoding='utf-8')
    outside = root.parent / 'outside-starter'
    outside.mkdir()
    (outside / 'main.tsx').write_text('// outside', encoding='utf-8')
    build = {'web': 'prd-admin', 'shellFile': 'src/layouts/AppShell.tsx', 'shellMarker': 'data-shell',
             'readySelector': 'main [data-page]', 'omitAssets': ['src/assets/art/'], 'starter': 'starter'}
    framework = {'id': 'FW-01', 'projectId': 'fixture', 'versions': [
        {'version': 1, 'material': {'rules': '| R-01 | One surface | 自动：measure |', 'tokens': {'build': build}}}]}
    monkeypatch.setattr(cli, '_request', lambda *_args, **_kwargs: (
        200, {'projectId': 'fixture', 'frameworks': [framework], 'designs': []}, {}))

    def scaffold(name):
        destination = root / name
        code, output = run('design', 'scaffold', '--framework', 'FW-01', '--title', 'MAP', '--dir', str(destination))
        assert code == 0, output
        return destination

    draft = scaffold('draft')
    prototype = json.loads((draft / 'prototype.json').read_text(encoding='utf-8'))
    assert (prototype['web'], prototype['shellFile'], prototype['omitAssets']) == ('prd-admin', 'src/layouts/AppShell.tsx', ['src/assets/art/'])
    assert 'shared' not in prototype and 'starter' not in prototype
    assert json.loads((draft / 'design.json').read_text(encoding='utf-8'))['screens'][0]['entryReadySelector'] == 'main [data-page]'
    assert (draft / 'src/main.tsx').read_text(encoding='utf-8') == '// starter page'
    assert (draft / 'src/overrides').is_dir()
    # 框架材料来自服务端：起步目录只能取仓库里的，指到仓库外就当没有
    build['starter'] = '../outside-starter'
    assert 'outside' not in (scaffold('escaped') / 'src/main.tsx').read_text(encoding='utf-8')


def test_design_accept_root_measurement_does_not_approve_a_container_rule(monkeypatch):
    route = '/fixture'
    full = {'id': 'R-07', 'rule': '375 宽下文档没有横向溢出；只有表格、图表、代码块可以在自身容器里横向滚动',
            'how': 'measure', 'probe': {'type': 'horizontal-overflow'}}
    version = {'acceptance': [full], 'screens': [{'impl': route, 'themes': ['light'], 'viewport': 'phone'}]}
    run = {'pullRequest': 7, 'commit': 'a' * 40, 'previewUrl': 'https://preview.example/',
           'cells': [{'itemId': 'R-07', 'slot': 'phone-light', 'status': 'unverified'}]}
    monkeypatch.setattr(cli, '_request', lambda *_args, **_kwargs: (
        200, {'projectId': 'fixture', 'commit': run['commit'], 'url': 'https://preview.example/fixture'}, {}))
    geometry = {'width': 375, 'height': 812, 'contentWidth': 375}

    def browser(_command, *, input, **_kwargs):
        (Path(json.loads(input)['directory']) / 'screen-0.png').write_bytes(b'fixture screenshot')
        return SimpleNamespace(stdout=json.dumps({'rows': [{'captured': True, 'geometry': geometry}]}))

    monkeypatch.setattr(cli.subprocess, 'run', browser)
    rows = []
    cli._design_acceptance_browser('fixture', version, run, {}, rows.append)
    assert rows[-1]['status'] == 'unverified'
    assert '容器' in rows[-1]['actual'] and rows[-1]['image']
    geometry['contentWidth'] = 520
    cli._design_acceptance_browser('fixture', version, run, {}, rows.append)
    assert rows[-1]['status'] == 'failed'
    geometry['contentWidth'] = 375
    version['acceptance'] = [{**full, 'rule': '375 宽下文档没有横向溢出'}]
    cli._design_acceptance_browser('fixture', version, run, {}, rows.append)
    assert rows[-1]['status'] == 'passed'


def test_design_diff_detects_a_local_capture_change_and_keeps_missing_captures_unverified(workspace, monkeypatch):
    save('https://cds.example', 'fixture', 'cdsp_fixture')
    screens = [{'id': 'source', 'themes': ['light', 'dark']}, {'id': 'unchanged', 'themes': ['light']},
               {'id': 'missing', 'themes': ['light']}]
    before = {'version': 1, 'sourceCommit': 'a' * 40, 'sha256': '1' * 64, 'prototypeSha256': '6' * 64, 'screens': screens, 'resolves': {},
              'renders': {'source': {'light': {'id': 'capture-1', 'sha256': '2' * 64}},
                           'unchanged': {'light': {'id': 'capture-2', 'sha256': '3' * 64}}}}
    after = {**before, 'version': 2, 'sourceCommit': 'b' * 40, 'sha256': '4' * 64, 'prototypeSha256': '7' * 64,
             'renders': {'source': {'light': {'id': 'capture-3', 'sha256': '5' * 64}},
                         'unchanged': {'light': {'id': 'capture-4', 'sha256': '3' * 64}}}}
    monkeypatch.setattr(cli, '_request', lambda *_args, **_kwargs: (
        200, {'projectId': 'fixture', 'designs': [{'projectId': 'fixture', 'id': 'DSN-fixture', 'versions': [before, after]}],
              'frameworks': []}, {}))
    code, output = run('design', 'diff', 'DSN-fixture', '1', '2')
    assert code == 0, output
    result = json.loads(output)['data']
    assert result['prototypeChanged'] is True
    assert result['left']['sourceCommit'] == before['sourceCommit'] and result['right']['sourceCommit'] == after['sourceCommit']
    changes = {row['id']: row for row in result['screens']}
    assert changes['source']['status'] == 'same'
    assert changes['source']['visual'] == {'light': 'changed', 'dark': 'unverified'}
    assert changes['unchanged']['visual'] == {'light': 'same'}
    assert changes['missing']['visual'] == {'light': 'unverified'}
    after['prototypeSha256'] = before['prototypeSha256']
    code, output = run('design', 'diff', 'DSN-fixture', '1', '2')
    assert code == 0, output
    result = json.loads(output)['data']
    assert result['prototypeChanged'] is False and result['packageChanged'] is True
    del before['prototypeSha256']
    code, output = run('design', 'diff', 'DSN-fixture', '1', '2')
    assert code == 0, output
    assert json.loads(output)['data']['prototypeChanged'] is None


@pytest.fixture
def design_route(workspace, monkeypatch):
    root, _ = workspace
    save('https://cds.example', 'fixture', 'cdsp_fixture')
    entry = {'projectId': 'fixture', 'id': 'DSN-fixture', 'versions': [{'version': 1}], 'frozen': 1, 'pullRequest': 7,
             'reviewers': [], 'runs': [{'id': 'RUN-fixture', 'version': 1, 'commit': 'a' * 40, 'cells': []}]}
    state = SimpleNamespace(root=root, writes=[], receipts={}, drop_response=False)

    def request(method, path, body=None, **_kwargs):
        if method == 'GET':
            assert path == '/api/projects/fixture/design'
            return 200, {'projectId': 'fixture', 'designs': [entry], 'frameworks': []}, {}
        assert method == 'POST' and path == '/api/projects/fixture/design/commands'
        assert body['designId'] == entry['id'] and body['requestId']
        state.writes.append(body)
        previous = state.receipts.get(body['requestId'])
        if previous:
            former, receipt = previous
            if body != former:
                return 409, {'message': '同一请求编号已经用于不同的内容'}, {}
            return 200, {**receipt, 'reused': True}, {}
        result = {'type': body['type'], 'designId': entry['id']}
        if body['type'] == 'design.review':
            entry['reviewers'] = [{'id': actor, 'label': actor} for actor in body['reviewerIds']]
            result['version'] = 1
        elif body['type'] == 'acceptance.record':
            assert body['runId'] == entry['runs'][0]['id'] and body['commit'] == entry['runs'][0]['commit']
            entry['runs'][0]['cells'] = body['cells']
            result['runId'] = body['runId']
        else:
            assert body['type'] == 'acceptance.start'
            result['runId'] = entry['runs'][0]['id']
        receipt = {'projectId': 'fixture', 'reused': False, 'result': result}
        state.receipts[body['requestId']] = (body, receipt)
        if state.drop_response:
            state.drop_response = False
            return 0, {'error': 'timeout'}, {}
        return 201, receipt, {}

    monkeypatch.setattr(cli, '_request', request)
    return state


def design_data(*args):
    code, output = run('design', *args)
    assert code == 0, output
    return json.loads(output)['data']


def test_design_request_review_applies_all_three_independent_requests(design_route):
    receipts = [design_data('request-review', 'DSN-fixture', '--reviewer', reviewer)
                for reviewer in ('reviewer-a', 'reviewer-b', 'reviewer-a')]
    final = design_data('list')['items'][0]['reviewers']
    ids = {body['requestId'] for body in design_route.writes}
    assert (len(ids), [receipt['reused'] for receipt in receipts], [reviewer['id'] for reviewer in final]) == (
        3, [False, False, False], ['reviewer-a'])


def test_design_record_applies_all_three_independent_requests(design_route):
    evidence = design_route.root / 'cells.json'
    receipts = []
    for observation in ('证据 A', '证据 B', '证据 A'):
        evidence.write_text(json.dumps([{'itemId': 'R-01', 'slot': 'desktop-light', 'status': 'unverified',
                                         'actual': observation}]), encoding='utf-8')
        receipts.append(design_data('record', 'DSN-fixture', '--run', 'RUN-fixture', '--commit', 'a' * 40, '--file', str(evidence)))
    final = design_data('result', 'DSN-fixture', '--run', 'RUN-fixture')['run']['cells']
    ids = {body['requestId'] for body in design_route.writes}
    assert (len(ids), [receipt['reused'] for receipt in receipts], final[0]['actual']) == (3, [False, False, False], '证据 A')


@pytest.mark.parametrize('explicit', [False, True])
def test_design_timeout_provides_the_request_id_for_exact_replay(design_route, explicit, capsys):
    args = ('request-review', 'DSN-fixture', '--reviewer', 'reviewer-a')
    initial = (*args, '--request-id', 'review-manual-fixture') if explicit else args
    design_route.drop_response = True
    code, output = run('design', *initial)
    assert code == 3, output
    request_id = json.loads(output)['retry']['requestId']
    assert request_id == design_route.writes[0]['requestId']
    if explicit:
        assert request_id == 'review-manual-fixture'
    repeated = design_data(*args, '--request-id', request_id)
    assert repeated['reused'] is True
    assert design_route.writes[0] == design_route.writes[1]
    assert len(design_route.receipts) == 1
    if not explicit:
        design_route.drop_response = True
        code, output = run('--human', 'design', *args)
        assert code == 3, output
        human_request_id = design_route.writes[-1]['requestId']
        assert human_request_id != request_id
        assert f'本次请求编号 {human_request_id}' in capsys.readouterr().err


def test_design_accept_uses_stable_derived_ids_for_automatic_capture(design_route, monkeypatch):
    row = {'itemId': 'R-01', 'slot': 'desktop-light', 'status': 'unverified', 'actual': '抓图完成'}

    def capture(_project, _version, _run, _identity, record):
        record(row)
        record(row)
        return {'captured': 1, 'measured': 0}

    monkeypatch.setattr(cli, '_design_acceptance_browser', capture)
    assert design_data('accept', 'DSN-fixture', '--request-id', 'start-fixture')['automation']['captured'] == 1
    started, first, repeated = design_route.writes
    assert started['type'] == 'acceptance.start' and started['requestId'] == 'start-fixture'
    assert first['type'] == 'acceptance.record' and first['cells'] == [row]
    assert first['requestId'] != started['requestId']
    assert repeated == first
    assert len(design_route.receipts) == 2


def test_design_publish_keeps_idempotency_for_the_same_immutable_package(workspace, monkeypatch):
    root, _ = workspace
    save('https://cds.example', 'fixture', 'cdsp_fixture')
    package = root / 'fixture.zip'
    with ZipFile(package, 'w') as bundle:
        bundle.writestr('design.json', json.dumps({'project': 'fixture', 'title': 'Fixture'}))
        bundle.writestr('dist/index.html', '<main>Fixture</main>')
    writes = []

    def request(method, path, body=None, **_kwargs):
        url = urlsplit(path)
        assert method == 'POST' and url.path == '/api/projects/fixture/design/packages'
        assert body == package.read_bytes()
        params = parse_qs(url.query)
        request_id = params['requestId'][0]
        assert params['sourceCommit'] == ['a' * 40]
        reused = request_id in writes
        writes.append(request_id)
        return 200 if reused else 201, {'projectId': 'fixture', 'reused': reused, 'result': {'version': 1}}, {}

    monkeypatch.setattr(cli, '_request', request)
    args = ('publish', '--zip', str(package), '--source-commit', 'a' * 40)
    assert [design_data(*args)['reused'] for _ in range(2)] == [False, True]
    assert writes[0] == writes[1]
