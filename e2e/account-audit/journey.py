"""Browser test against the unmodified MAP images. Only loopback Mongo, Redis, API and UI."""
import hashlib
import json
from pathlib import Path
import re
import secrets
import ssl
import subprocess
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit

from runtime import ca, children, config, mark, proof, run, start, until
from replica import select_scope
from bson import BSON
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from playwright.sync_api import sync_playwright
from pymongo import MongoClient

FRONT = 'http://127.0.0.1:8081'
VAULT = 'https://127.0.0.1:9443' if config.get('SITE') else 'https://audit-records-prd-agent:9443'
DATABASE = 'map_account_drill'
COMMIT = Path('/drill/commit').read_text().strip()
PROJECT = 'drill-group'
CLEAN = config.get('CLEAN_ROOM') == '1'
ACTOR, TARGET = 'drill_recovery' if CLEAN else 'drill_admin', 'drill_member'
SCREEN = Path('/tmp/screens')
SCREEN.mkdir()
SSL = ssl.create_default_context(cafile=str(ca))
CIPHER = AESGCM(bytes.fromhex(config['CIPHER']))
PASS = {ACTOR: 'Ax!' + config['A'] + '8', TARGET: 'Bx!' + config['B'] + '7'}
RIGHTS = ['access', 'groups.read']
MIGRATION = 'emergence-agent-use-from-access-2026-04'


def check_policy(db, target):
    # Without the migration marker MAP can re-grant a previously withdrawn permission on boot.
    assert db.appsettings.find_one({'_id':'global', 'CompletedOneTimeMigrations':MIGRATION})
    member = db.users.find_one({'_id':target})
    assert member['PermAllow'] == RIGHTS and not member.get('PermDeny')
    assert not member.get('SystemRoleKey') or member['SystemRoleKey']=='none'


def vault(name, data=None):
    req = urllib.request.Request(VAULT + '/' + name, data=data,
        headers={'Authorization': 'Bearer ' + config['BACKUP']})
    with urllib.request.urlopen(req, timeout=35, context=SSL) as response:
        return response.read()


def archive(name, data=None):
    binding = (config['RUN'] + ':' + COMMIT + ':' + name).encode()
    if data is not None:
        nonce = secrets.token_bytes(12)
        encrypted = nonce + CIPHER.encrypt(nonce, data, binding)
        assert json.loads(vault(name, encrypted))['locked']
    raw = vault(name)
    restored = CIPHER.decrypt(raw[:12], raw[12:], binding)
    if data is not None:
        assert data == restored
    return restored


def verified():
    status = json.loads(vault('verify'))
    assert status['locks'] == 'verified' and status['head'] > 0 and status['gaps'] == 0
    return status


def restore(db, manifest):
    # This is always a new container with a fresh, empty Mongo data directory.
    assert not db.list_collection_names() and manifest['worker'] != proof['worker']
    base = archive('base')
    delta = archive('delta')
    assert hashlib.sha256(base).hexdigest() == manifest['base']
    assert hashlib.sha256(delta).hexdigest() == manifest['delta']
    update = BSON(delta).decode()
    assert update['previous'] == manifest['base'] and update['sequence'] == 1
    assert update['member']['_id'] == manifest['target'] and update['group']['_id'] == PROJECT
    assert update['member']['AccountRevision'] == manifest['operation']
    subprocess.run(['mongorestore', '--archive', '--gzip', '--stopOnError',
                    '--nsInclude=' + DATABASE + '.users', '--nsInclude=' + DATABASE + '.groups',
                    '--nsInclude=' + DATABASE + '.groupmembers', '--nsInclude=' + DATABASE + '.appsettings',
                    '--nsInclude=' + DATABASE + '.system_roles'], input=base, check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    check_policy(db, manifest['target'])
    assert db.groups.find_one({'_id': PROJECT})['GroupName'] == 'Before'
    selected = select_scope(db, manifest, update)
    assert db.users.replace_one({'_id': manifest['target'], 'Removal': None}, update['member']).modified_count == 1
    assert db.groups.replace_one({'_id': PROJECT, 'GroupName': 'Before'}, update['group']).modified_count == 1
    assert db.users.find_one({'_id': manifest['target']})['Removal']['OperationId'] == manifest['operation']
    check_policy(db, manifest['target'])
    anchor = verified()
    assert anchor['head'] >= manifest['head']
    (SCREEN / 'scope.json').write_text(json.dumps(selected, sort_keys=True))
    mark('snapshot-and-delta-replayed', previousWorker=manifest['worker'], originalOperation=manifest['operation'],
         recoveredThrough=manifest['cut'], restoredCheckpoint=anchor['head'])


def boot(restart=False):
    if not restart:
        start('redis-server', '--bind', '127.0.0.1', '--port', '6379', '--save', '', '--appendonly', 'no')
        if CLEAN:
            from custody import reserve_ids
            reserve_ids()
        start('nginx', '-g', 'daemon off;')
    process = start('/usr/share/dotnet/dotnet', 'PrdAgent.Api.dll', directory='/drill/map',
          ASPNETCORE_URLS='http://127.0.0.1:8080', ASPNETCORE_ENVIRONMENT='Testing',
          MongoDB__ConnectionString='mongodb://127.0.0.1:27017', MongoDB__DatabaseName=DATABASE,
          LlmGateway__MongoConnectionString='mongodb://127.0.0.1:27017', LlmGateway__DatabaseName='map_gateway_drill',
          LlmGateway__ServeBaseUrl='http://127.0.0.1:9', Redis__ConnectionString='127.0.0.1:6379',
          MAP_INITIAL_ADMIN_USERNAME=ACTOR, MAP_INITIAL_ADMIN_PASSWORD=PASS[ACTOR],
          Jwt__Secret=secrets.token_hex(32), ASSETS_PROVIDER='local', ASSETS_LOCAL_DIR='/tmp/assets',
          GIT_COMMIT=COMMIT, AccountLedger__Endpoint=VAULT+'/ledger', AccountLedger__AppendKey=config['APPEND'],
          AccountLedger__ReadKey=config['READ'], SSL_CERT_FILE=str(ca))
    def ready():
        with urllib.request.urlopen(FRONT + '/api/v', timeout=3) as response:
            return COMMIT.encode() in response.read()
    until(ready, 120)
    return process


def api(page, path, token=None, data=None, expected=200, operation=None, method=None):
    headers = {'X-Client-Type': 'admin'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    if operation:
        headers['X-Account-Operation'] = operation
    r = page.request.fetch(FRONT + '/api/' + path, method=method or ('POST' if data is not None else 'GET'),
                           headers=headers, data=data, max_redirects=0)
    if r.status != expected:
        mark(proof['stage'], apiStatus=r.status, expected=expected)
        raise AssertionError()
    if expected == 200:
        result = r.json()
        assert result['success']
        return result['data']


def authenticate(page, user):
    return api(page, 'v1/auth/login', data=dict(username=user, password=PASS[user], clientType='admin'))


def login(page):
    page.goto(FRONT + '/login', wait_until='domcontentloaded')
    page.locator('input[autocomplete~="username"]').first.fill(ACTOR)
    page.locator('input[type="password"]').first.fill(PASS[ACTOR])
    with page.expect_response(lambda r: urlsplit(r.url).path == '/api/v1/auth/login') as login_response:
        page.get_by_role('button', name=re.compile('^(进入控制台|开始身份确认)$')).click()
    result = login_response.value.json()['data']
    assert result['user']['username'] == ACTOR
    page.wait_for_url(lambda u: '/login' not in u)
    page.goto(FRONT + '/users', wait_until='domcontentloaded')
    page.get_by_role('button', name='操作审计', exact=True).first.wait_for()
    return result


def capture(page, name):
    page.screenshot(path=SCREEN / (name + '.png'), animations='disabled')


def click(page, text):
    page.get_by_role('button', name=text, exact=True).first.click()


def confirm(page, text, path):
    dialog = page.get_by_role('dialog')
    field = dialog.locator('input').first
    field.wait_for()
    submit = dialog.get_by_role('button', name=text, exact=True)
    assert submit.is_disabled()
    field.fill(text)
    with page.expect_response(lambda r: urlsplit(r.url).path == path and r.request.method == 'POST') as result:
        submit.click()
    response = result.value
    assert response.status == 200
    return response.json()['data']


def lookup(page, field, value):
    dialog = page.get_by_role('dialog')
    assert field == 'targetId'
    dialog.get_by_label('查询条件').click()
    page.get_by_role('option', name='目标用户 ID', exact=True).click()
    dialog.get_by_label('查询内容').fill(value)
    with page.expect_response(lambda r: '/api/users/safety/audit?' in r.url and value in r.url) as response:
        click(dialog, '查询')
    return response.value.json()['data']


def check_chain(page, actor, target, operation, name, batch=None):
    mark('target-drilldown', operation=operation)
    click(page, '操作审计')
    result = lookup(page, 'targetId', target)
    event, = [e for e in result['events'] if e['operationId'] == operation and e['result'] == 'removed']
    assert event['targetId'] == target
    assert event['identity']['actorId'] == event['identity']['effectiveId'] == actor
    assert event['identity']['source'] == 'map'
    # The delivery receipt also displays the completion ID as its upstream reference.
    article = page.get_by_role('dialog').locator('article').filter(has_text='事件 '+event['eventId'])
    article.wait_for()
    with page.expect_response(lambda r: '/api/users/safety/audit?' in r.url and event['eventId'] in r.url) as res:
        click(article, '查看整次操作')
    chain = res.value.json()['data']
    assert not chain['gaps'] and not chain.get('next')
    events = {e['eventId']:e for e in chain['events']}
    for e in events.values():
        assert e['operationId'] == operation and e['requestId']
        assert not e.get('parentId') or e['parentId'] in events
    work = events[event['parentId']]
    assert work['stage'] == 'work' and work['result'] == 'persisted'
    receipt, = [e for e in events.values() if e['stage']=='delivery' and e['parentId']==event['eventId']]
    assert receipt['result'] == ('redelivered' if batch else 'witnessed')
    intent = events[work['parentId']]
    scope = events[intent['parentId']]
    assert intent['stage'] == 'intent' and scope['targets'] == (batch or [target])
    assert events[scope['parentId']]['stage'] == 'request'
    assert any(e['stage']=='response' and e['parentId']==scope['parentId'] for e in events.values())
    if batch:
        retry, = [e for e in events.values() if e['stage']=='retry']
        assert retry['parentId']==work['eventId'] and retry['result']=='resuming'
        assert all(e['identity']==event['identity'] and e['requestId']==event['requestId']
                   and e['targetId']==target for e in (retry, work, receipt, intent))
        skipped, = [e for e in events.values() if e['stage']=='skipped']
        assert skipped['targets']==batch[-1:] and skipped['parentId']==scope['eventId']
        assert any(e['result']=='self' and e['targetId']==actor for e in events.values())
        page.get_by_text('后台接手 1 次 · 双份回执已确认', exact=False).first.wait_for()
        page.get_by_text('其他下游结果未知', exact=False).first.wait_for()
        fields = ('eventId','operationId','parentId','requestId','at','action','stage','result','targetId',
                  'targets','permission','before','after')
        summary = [{**{k:e.get(k) for k in fields},
                    'identity':{k:e['identity'][k] for k in ('actorId','effectiveId','source')}} for e in events.values()]
        (SCREEN/'resumed-events.json').write_text(json.dumps(dict(head=chain['head'], gaps=chain['gaps'],
                                                    events=summary), indent=2))
        mark('verified-worker', witnessedRetries=1, resumedEvent=event['eventId'], job=work['eventId'],
             retry=retry['eventId'], receipt=receipt['eventId'], batchOperation=operation)
    page.get_by_text('已确认 '+str(len(scope['targets']))+' 个目标', exact=True).first.wait_for()
    capture(page, name)
    return event['eventId']


def recover(page, db, target, baseline, group='Later', label='restored', enrollment=None):
    mark('restore-via-users')
    click(page, '核对并恢复')
    response = confirm(page, '恢复账号', '/api/users/safety/restore')
    assert response['items'][0]['result'] == 'restored'
    page.get_by_text('已恢复', exact=True).first.wait_for()
    capture(page, label)
    click(page, '完成')
    if enrollment:
        from custody import enroll_member
        enroll_member(page, enrollment, target)
    fresh = authenticate(page, TARGET)
    assert fresh['user']['userId'] == target
    rights = api(page, 'authz/me', fresh['accessToken'])['effectivePermissions']
    assert set(RIGHTS).issubset(rights) and sorted(rights) == baseline
    projects = api(page, 'groups', fresh['accessToken'])['items']
    assert [g['groupName'] for g in projects if g['groupId'] == PROJECT] == [group]
    assert db.groupmembers.find_one({'GroupId': PROJECT, 'UserId': target})
    assert db.groups.find_one({'_id':PROJECT, 'OwnerId':target})['GroupName']==group
    check_policy(db, target)
    return response['operationId']


def prepare_sample(page, db, admin):
    result = api(page, 'users', admin['accessToken'], dict(username=TARGET, password=PASS[TARGET],
                 displayName='合成乙', role='QA'))
    target = result['userId']
    # Only seed the new, in-container synthetic fixture. No existing identity or shared database.
    assert db.users.update_one({'_id':target, 'Username':TARGET, 'MustResetPassword':True},
        {'$set':{'PermAllow':RIGHTS, 'MustResetPassword':False}}).modified_count == 1
    db.groups.insert_one({'_id':PROJECT, 'GroupName':'Before', 'OwnerId':target})
    db.groupmembers.insert_one({'_id':'membership', 'GroupId':PROJECT, 'UserId':target})
    return target


def remove_and_trace(page, actor, target, member, prefix=''):
    mark('confirm-removal')
    page.get_by_label('选择 合成乙', exact=True).click()
    click(page, '核对并移除 (1)')
    page.get_by_text('输入“移除 1 个账号”确认', exact=False).first.wait_for()
    capture(page, prefix+'confirm-removal')
    removed = confirm(page, '移除 1 个账号', '/api/users/bulk-delete')
    assert removed['items'][0]['result']=='removed' and removed['items'][0]['userId']==target
    api(page, 'authz/me', member['accessToken'], expected=401)
    page.get_by_text('已移除', exact=True).first.wait_for()
    capture(page, prefix+'removed')
    click(page, '完成')
    operation = removed['operationId']
    return operation, check_chain(page, actor, target, operation, prefix+'trace')


def interrupted_batch(page, db, actor, target, current, process):
    mark('partial-batch')
    token = current['accessToken']
    tail = api(page, 'users', token, dict(username='drill_tail', password='Tx!'+secrets.token_hex(24)+'6',
                                          displayName='合成丙', role='QA'))['userId']
    ids = [actor, target, tail]
    plan = api(page, 'users/safety/prepare', token, dict(action='account.remove', userIds=ids))
    op = plan['operationId']
    batch = api(page, 'users/bulk-delete', token, dict(userIds=ids, confirmation=plan['confirmation']), operation=op)
    results = [row['result'] for row in batch['items']]
    assert results == ['self','pending','notAttempted'] and batch['operationId']==op
    assert not db.users.find_one({'_id':tail}).get('Removal')
    stored = db.users.find_one({'_id':target})
    job = stored['PendingAuditDispatch']['Work']['EventId']
    event = stored['PendingAccountAudit']['EventId']
    assert stored['AccountRevision']==op and stored['PendingAccountAudit']['ParentId']==job
    chain = api(page, 'users/safety/audit?field=eventId&value='+event, token)
    assert chain['gaps']==['delivery:'+job] and sum(e['eventId']==event for e in chain['events'])==1
    mark('pending-restart', oldPid=process.pid, batchResults=results, pendingEvent=event)
    process.terminate()
    process.wait(timeout=30)
    children.remove(process)
    fresh = boot(restart=True)
    assert fresh.pid != process.pid
    until(lambda: not db.users.find_one({'_id':target}).get('PendingAccountAudit'), 70)
    member = db.users.find_one({'_id':target})
    assert member['Removal']==stored['Removal'] and member['SessionValidFrom']==stored['SessionValidFrom']
    assert not member.get('PendingAuditDispatch') and not db.users.find_one({'_id':tail}).get('Removal')
    mark('reopened', newPid=fresh.pid)
    page.evaluate('localStorage.clear(); sessionStorage.clear()')
    assert login(page)['user']['userId']==actor
    assert check_chain(page, actor, target, op, 'resumed-batch', batch=ids)==event


def exercise(page, db, manifest, began, process):
    mark('administrator-login')
    admin = login(page)
    actor = admin['user']['userId']
    if manifest:
        target = manifest['target']
        if CLEAN:
            assert actor == 'user3' and manifest['actor'] == 'user1'
            assert not db.users.find_one({'_id':manifest['actor']})
            mark('new-operator', originalActor=manifest['actor'], operator=actor)
        else:
            assert actor == manifest['actor']
        check_policy(db, target)
        mark('policy-after-startup', policyPreserved=True)
        if config.get('RELAY') == '1':
            # Recover the interrupted operation from the affected user alone, without a saved event ID.
            history = api(page, 'users/safety/audit?field=targetId&value='+target, admin['accessToken'])
            retry, = [item for item in history['events'] if item['stage']=='retry' and item['targetId']==target]
            tail = db.users.find_one({'Username':'drill_tail'}, {'Removal':1})
            assert tail and not tail.get('Removal')
            check_chain(page, actor, target, retry['operationId'], 'resumed-after-replacement',
                        batch=[actor, target, tail['_id']])
            page.reload(wait_until='domcontentloaded')
        event = check_chain(page, manifest['actor'], target, manifest['operation'], 'after-replacement')
        assert event == manifest['event']
        recovery = recover(page, db, target, manifest['permissions'], label='first-restored',
                           enrollment=admin['accessToken'] if CLEAN else None)
        mark('original-user-available', recovery=recovery, originalEvent=event, availableAtMs=int(time.time()*1000),
             elapsedMs=round((time.monotonic()-began)*1000), missingFixtureWrites=0)
        page.reload(wait_until='domcontentloaded')
    else:
        mark('seed-synthetic-member')
        target = prepare_sample(page, db, admin)
        page.reload(wait_until='domcontentloaded')
    before = authenticate(page, TARGET)
    assert before['user']['userId'] == target
    rights = sorted(api(page, 'authz/me', before['accessToken'])['effectivePermissions'])
    assert 'groups.read' in rights
    if manifest:
        assert rights == manifest['permissions']
    mark('switch-review')
    checkbox = page.get_by_label('选择 合成乙', exact=True)
    checkbox.wait_for()
    page.locator('tr').filter(has=checkbox).get_by_label('更多操作').click()
    page.get_by_role('menuitem', name='切换查看').click()
    view = confirm(page, '切换查看', '/api/lab/impersonate')
    assert view['actorId']==actor and view['user']['userId']==target
    mark('read-only-view', switch=view['operationId'])
    page.get_by_text('只读查看', exact=False).first.wait_for()
    page.get_by_text('Later' if manifest else 'Before', exact=True).first.wait_for()
    page.get_by_text('发起人 '+actor, exact=True).first.wait_for()
    page.get_by_text('当前身份 合成乙（'+target+'）', exact=True).first.wait_for()
    assert (page.locator('html').get_attribute('data-theme') == 'light') == bool(manifest)
    capture(page, 'view')
    page.set_viewport_size({'width':390,'height':844})
    assert page.get_by_role('button', name='退出查看并重新登录').is_visible()
    assert page.locator('main').evaluate('(el) => el.scrollWidth <= el.clientWidth')
    capture(page, 'view-narrow')
    page.set_viewport_size({'width':1440,'height':980})
    assert PROJECT in json.dumps(api(page, 'groups', view['accessToken']))
    api(page, 'users/bulk-delete', view['accessToken'], {'userIds':[target]}, 403)
    mark('end-view')
    with page.expect_response(lambda r: urlsplit(r.url).path == '/api/v1/auth/end-view') as ended:
        click(page, '退出查看并重新登录')
        mark('exit-clicked')
    assert ended.value.status == 200
    page.wait_for_url(lambda u: '/login' in u)
    api(page, 'authz/me', view['accessToken'], expected=401)
    mark('independent-relogin')
    current = login(page)
    assert current['user']['userId']==actor and current['sessionKey'] != admin['sessionKey']
    events = api(page, 'users/safety/audit?field=effectiveId&value=' + target, current['accessToken'])['events']
    denied = next(e for e in events if e['result']=='denied' and e['action']=='account.remove'
                  and e['identity'].get('grantOperationId')==view['operationId'])
    assert denied['identity']['actorId']==actor and denied['identity']['effectiveId']==target
    assert denied['identity']['grantId'] and denied['identity']['parentSessionRef']
    if not manifest:
        if config.get('RELAY')=='1':
            interrupted_batch(page, db, actor, target, current, process)
            first = proof['batchOperation']
        else:
            first, _ = remove_and_trace(page, actor, target, before, 'first-')
        recovery = recover(page, db, target, rights, group='Before')
        api(page, 'authz/me', before['accessToken'], expected=401)
        mark('first-roundtrip', firstRemoval=first, firstRecovery=recovery)
        page.reload(wait_until='domcontentloaded')
        before = authenticate(page, TARGET)
        assert before['user']['userId'] == target
        mark('snapshot')
        check_policy(db, target)
        dump = subprocess.check_output(['mongodump', '--db', DATABASE, '--archive', '--gzip'],
                                        stderr=subprocess.DEVNULL)
        archive('base', dump)
        base_hash = hashlib.sha256(dump).hexdigest()
    operation, event = remove_and_trace(page, actor, target, before)
    if not manifest:
        mark('backup-delta', originalEvent=event)
        db.groups.update_one({'_id':PROJECT}, {'$set':{'GroupName':'Later'}})
        member = db.users.find_one({'_id':target})
        assert member['Removal']['OperationId'] == operation and not member.get('PendingAccountAudit')
        batch = BSON.encode({'sequence':1, 'previous':base_hash, 'member':member,
                             'group':db.groups.find_one({'_id':PROJECT})})
        cut = int(time.time()*1000)
        archive('delta', batch)
        until(lambda: json.loads(vault('verify'))['gaps']==0, 12)
        status = verified()
        archive('manifest', json.dumps(dict(actor=actor, target=target, base=base_hash, event=event,
            operation=operation, delta=hashlib.sha256(batch).hexdigest(), head=status['head'],
            cut=cut, worker=proof['worker'], permissions=rights)).encode())
        mark('sealed', checkpoint=status['head'], cut=cut, lock=status['locks'], sealedAt=int(time.time()*1000))
    else:
        second = recover(page, db, target, rights)
        api(page, 'authz/me', before['accessToken'], expected=401)
        until(lambda: json.loads(vault('verify'))['gaps']==0, 12)
        status = verified()
        assert status['head'] > manifest['head']
        mark('verified', secondRecovery=second, checkpoint=status['head'], lock=status['locks'], gaps=0)


def main(restore_site=None):
    began = time.monotonic()
    mark('vault-connection', worker=secrets.token_hex(8), commit=COMMIT)
    def available():
        try:
            vault('manifest')
        except urllib.error.HTTPError as e:
            return e.code == 404
        return True
    until(available, 100)
    try:
        manifest = json.loads(archive('manifest'))
    except urllib.error.HTTPError as e:
        if e.code != 404:
            raise
        manifest = None
    assert bool(manifest) == (config['PHASE']=='restore')
    mark('new-empty-mongo')
    Path('/tmp/db').mkdir()
    mongo = start('mongod', '--bind_ip', '127.0.0.1', '--dbpath', '/tmp/db', '--wiredTigerCacheSizeGB', '0.25')
    db = MongoClient('mongodb://127.0.0.1:27017', serverSelectionTimeoutMS=2000)[DATABASE]
    until(lambda: db.command('ping')['ok'])
    if restore_site:
        assert manifest and not db.list_collection_names()
        restore_site(db, manifest)
        if CLEAN:
            from custody import clean_database
            db = clean_database(db, mongo, manifest)
    elif manifest:
        mark('restore-empty-database')
        restore(db, manifest)
    mark('start-map')
    process = boot()
    mark('launch-chromium')
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page(viewport={'width':1440,'height':980}, locale='zh-CN', service_workers='block')
        if manifest:
            page.add_init_script("""localStorage.setItem('map-mobile-theme-v2',
                JSON.stringify({state:{mode:'light'}, version:0}))""")
        page.set_default_timeout(20000)
        page.route('**/*', lambda route: route.continue_() if route.request.url.startswith(FRONT + '/') else route.abort())
        # Only stage and HTTP status. No request body, URL, credential, raw error or response.
        def report(r):
            if urlsplit(r.url).path == '/api/v1/auth/end-view':
                mark(proof['stage'], exitStatus=r.status)
            if r.status >= 400 and urlsplit(r.url).path in ('/api/lab/impersonate','/api/users/safety/prepare',
                '/api/users/bulk-delete','/api/users/safety/audit','/api/users/safety/restore','/api/v1/auth/login',
                '/api/authz/me','/api/groups'):
                mark(proof['stage'], browserStatus=r.status)
        page.on('response', report)
        page.on('request', lambda r: mark(proof['stage'], exitStarted=True)
                if urlsplit(r.url).path == '/api/v1/auth/end-view' else None)
        page.on('requestfailed', lambda r: mark(proof['stage'], exitFailed=True)
                if urlsplit(r.url).path == '/api/v1/auth/end-view' else None)
        try:
            exercise(page, db, manifest, began, process)
        except Exception:
            if urlsplit(page.url).path == '/users' and not page.locator('input[type=password]').count():
                capture(page, 'interruption')
            raise
        browser.close()
    return db


if __name__ == '__main__':
    run(main)
