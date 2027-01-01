"""An already removed synthetic member. No public restore, selection or admin proxy."""
import json
import queue
import secrets
import subprocess
import time
from pathlib import Path
from urllib.parse import urlsplit

import journey as j
import runtime as rt

QUESTION = '合成乙怎么不见了'
READ = 'users/safety/investigate'
INSPECTOR = 'drill_auditor'
jobs = queue.Queue(maxsize=1)
proof_dir = Path('/tmp/practice-proof')
last_read = 0


def inquiry(handler):
    if (handler.headers.get('Content-Type') != 'application/json' or
            handler.headers.get('X-Practice') != 'map' or handler.headers.get('Transfer-Encoding') or
            (handler.client_address[0] != '127.0.0.1' and handler.headers.get('Sec-Fetch-Site') != 'same-origin')):
        return 403, {}
    try:
        size = int(handler.headers.get('Content-Length', '0'))
        if not 1 <= size <= 256:
            return 400, {}
        body = json.loads(handler.rfile.read(size))
        if body != {'question': QUESTION}:
            return 422, {}
    except (ValueError, UnicodeError):
        return 400, {}
    reply = queue.Queue(maxsize=1)
    try:
        jobs.put_nowait(reply)
        return reply.get(timeout=30)
    except (queue.Empty, queue.Full):
        return 503, {}


def snapshot(app):
    member = app.db.users.find_one({'_id': app.target}, {
        'AccountRevision': 1, 'Removal': 1, 'PermAllow': 1, 'Status': 1, 'SessionValidFrom': 1})
    assert member['Removal']['OperationId'] == app.operation
    return member, app.db.groups.find_one({'_id': j.PROJECT})


def check(app, report):
    assert report['targetId'] == app.target and report['canReview']
    rows = {item['title']: item['evidence'] for item in report['findings']}
    removed = rows['移除结果']
    assert removed['eventId'] == app.facts['移除事件'] and removed['operationId'] == app.operation
    assert removed['requestId'] == app.facts['请求 ID']
    assert removed['identity']['actorId'] == removed['identity']['effectiveId'] == app.actor
    assert removed['parentId'] == rows['后台工作']['eventId']
    assert rows['送达结果']['parentId'] == removed['eventId']
    assert rows['确认范围']['targets'] == [app.target]
    denied = rows['查看期间拒绝移除']
    assert denied['eventId'] == app.facts['拒绝事件']
    assert denied['identity']['actorId'] == app.actor and denied['identity']['effectiveId'] == app.target
    assert rows['另一次身份切换']['operationId'] == denied['identity']['grantOperationId'] == app.facts['切换操作']
    assert rows['退出查看']['identity']['grantId'] == denied['identity']['grantId']
    assert QUESTION not in json.dumps(report, ensure_ascii=False)


def project(report):
    # Only explicitly allowed synthetic fields can leave this container.
    facts = []
    for row in report['findings']:
        event = row['evidence']
        facts.append(dict(title=row['title'], detail=row['detail'], at=event['at'],
                          eventId=event['eventId'], operationId=event['operationId'], requestId=event['requestId'],
                          parentId=event.get('parentId'), actorId=event['identity']['actorId'],
                          effectiveId=event['identity']['effectiveId'], source=event['identity']['source']))
    return dict(mode='synthetic-readonly', revision=j.COMMIT, targetId=report['targetId'],
                summary=report['summary'], advice=report['advice'], limits=report['limits'], facts=facts)


def process(app):
    global last_read
    if any(child.poll() is not None for child in rt.children):
        raise RuntimeError('isolated dependency unavailable')
    try:
        reply = jobs.get(timeout=.5)
    except queue.Empty:
        return
    try:
        time.sleep(max(0, last_read + 1 - time.monotonic()))
        last_read = time.monotonic()
        before = snapshot(app)
        if time.monotonic() >= app.renew:
            viewer(app)
        report = j.api(app.page, READ, app.reader, {'question': QUESTION})
        check(app, report)
        assert snapshot(app) == before
        reply.put((200, project(report)))
    except Exception as exc:
        app.renew = 0
        rt.mark('investigation-unavailable', error=type(exc).__name__)
        reply.put((503, {}))


def viewer(app):
    app.reader = j.authenticate(app.page, INSPECTOR)['accessToken']
    rights = j.api(app.page, 'authz/me', app.reader)['effectivePermissions']
    assert 'users.audit.read' in rights and 'users.read' in rights
    assert not set(rights).intersection({'*', 'users.write', 'users.restore', 'users.remove'})
    app.renew = time.monotonic() + 180


def prepare(app, first):
    app.advance(0)
    if first:
        rt.mark('verify-read-scope')
        p = app.page
        token = app.admin['accessToken']
        j.api(p, READ, app.before['accessToken'], {'question': QUESTION}, 403)
        j.api(p, READ, token, {'question': '没有这个合成用户怎么不见了'}, 404)
        j.PASS[INSPECTOR] = 'I!' + secrets.token_hex(16) + 'b4'
        inspector = j.api(p, 'users', token, dict(username=INSPECTOR, displayName='合成审计员',
                          password=j.PASS[INSPECTOR], role='QA'))['userId']
        assert app.db.users.update_one({'_id': inspector, 'Username': INSPECTOR},
            {'$set': {'DisplayName': '合成乙', 'MustResetPassword': False,
                      'PermAllow': ['access', 'users.read', 'users.audit.read'],
                      'PermDeny': ['users.write', 'users.restore', 'users.remove']}}).modified_count == 1
        j.api(p, READ, token, {'question': QUESTION}, 409)
        assert app.db.users.update_one({'_id': inspector, 'Username': INSPECTOR},
            {'$set': {'DisplayName': '合成审计员'}}).modified_count == 1
    app.advance(1)
    j.api(app.page, READ, app.view['accessToken'], {'question': QUESTION}, 403)
    for step in (2, 3, 4, 5):
        app.advance(step)


def map_ui(app):
    page = app.page
    rt.mark('investigate-by-event')
    before = snapshot(app)
    row = page.get_by_role('dialog').locator('article').filter(has_text='事件 '+app.facts['移除事件'])
    def submit(element, button):
        with page.expect_response(lambda r: urlsplit(r.url).path == '/api/'+READ, timeout=45000) as inquiry:
            j.click(element, button)
        assert inquiry.value.status == 200
        check(app, inquiry.value.json()['data'])
        page.get_by_role('region', name='只读调查结果').wait_for()
        assert snapshot(app) == before
    submit(row, '让 Agent 调查')
    page.get_by_text('核对证据', exact=True).first.click()
    with page.expect_response(lambda r: '/api/users/safety/audit?' in r.url and app.operation in r.url):
        j.click(page, '打开原始操作')
    page.reload(wait_until='domcontentloaded')
    rt.mark('investigate-by-question')
    j.click(page, '让 Agent 调查')
    page.get_by_label('账号调查问题').fill(QUESTION)
    submit(page, '开始调查')
    page.screenshot(path=proof_dir/'map-report.png', animations='disabled')
    assert page.get_by_role('button', name='恢复账号', exact=True).count() == 0
    # The real admin moves to a separate review. journey.confirm verifies the button
    # is disabled until it enters the exact phrase on that independent screen.
    app.advance(6)
    rt.mark('verify-restored-state')
    fresh = j.authenticate(page, INSPECTOR)
    restored = j.api(page, READ, fresh['accessToken'], {'question': QUESTION})
    assert not restored['canReview'] and '已恢复' in restored['summary']
    assert any(f['title'] == '当前版本' and f['evidence']['operationId'] == app.facts['恢复操作']
               for f in restored['findings'])


def verify(app):
    proof_dir.mkdir(exist_ok=True)
    prepare(app, True)
    map_ui(app)
    # Leave a new real, unresolved case ready for the next user. No public mutation capability.
    prepare(app, False)
    viewer(app)
    j.api(app.page, 'users/safety/prepare', app.reader, {'action': 'account.restore', 'userIds': [app.target]}, 403)
    j.api(app.page, READ, app.reader, {'targetId': app.actor, 'eventId': app.facts['移除事件']}, 409)
    rt.mark('verify-agent-and-portal')
    with subprocess.Popen(['python', '-u', '/drill/investigator_probe.py']) as probe:
        deadline = time.monotonic()+150
        while probe.poll() is None:
            if time.monotonic() > deadline:
                probe.kill()
                raise TimeoutError()
            process(app)
        assert probe.returncode == 0
    time.sleep(.5)
    rt.until(lambda: json.loads(j.vault('verify'))['gaps'] == 0, 20)
    head = j.verified()['head']
    rt.mark('investigation-verified', questionMatched=True, ambiguous=409, unauthorized=403,
            viewingDenied=403, readerCannotRestore=403, head=head, gaps=0, readonly=True,
            caseId=app.facts['移除事件'], refused=app.facts['拒绝事件'], caseOperation=app.operation)
