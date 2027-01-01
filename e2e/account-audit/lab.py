"""An isolated, fixed MAP exercise. Only synthetic receipts and screenshots leave loopback."""
import base64
import http.server
import json
import os
from pathlib import Path
import queue
import re
import secrets
import subprocess
import threading
import time
import traceback
from urllib.error import HTTPError
from urllib.parse import urlsplit

MODE = os.getenv('LAB_MODE', 'check')
if not __debug__:
    raise RuntimeError('Practice requires assertions')
os.environ.clear()
os.environ.update(PATH='/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOME='/tmp')
from containers import credentials

# Stop well before the one-day disposable issuer expires. No long-term credentials.
available_until = int(time.time()) + 23 * 3600
for values in credentials():
    os.environ.update(values)
os.environ.update(DRILL_SITE='1', DRILL_PHASE='initial')
import runtime as rt
import records
import journey as j

PR = Path('/drill/pull').read_text().strip()
HARNESS = Path('/drill/lab-commit').read_text().strip()
assert re.fullmatch('[0-9a-f]{40}', HARNESS)
assert PR in ('2856', '2882', '2884', 'investigate') and MODE in ('check', 'ci', 'interactive')
assert MODE != 'interactive' or PR in ('2884', 'investigate')
if PR == 'investigate':
    import investigator
    assert HARNESS == j.COMMIT
    PAGE = Path('/drill/investigator.html').read_text().replace('__COMMIT__', HARNESS[:10]).replace(
        '__UNTIL__', str(available_until)).encode()
else:
    PAGE = Path('/drill/lab.html').read_bytes()
PROMPT = {1: '切换查看', 4: '移除 1 个账号', 6: '恢复账号'}
jobs = queue.Queue(maxsize=1)
lock = threading.Lock()
state = dict(step=0, busy=False, ticket=secrets.token_hex(12), facts={})
lease = None
expires = 0
phase = 'starting'


def action(request):
    global lease, expires
    client = request.get('client')
    if not isinstance(client, str) or not re.fullmatch('[0-9a-f]{32}', client):
        return 400, {}
    with lock:
        now = time.monotonic()
        step = state['step']
        if lease != client and (state['busy'] or (step != 7 and expires > now)):
            return 409, {'wait': max(1, int(expires - now))}
        if request.get('kind') == 'next':
            if state['busy'] or request.get('ticket') != state['ticket']:
                return 409, {}
            if request.get('confirm') != PROMPT.get(step, ''):
                return 422, {}
            lease, expires = client, now + 300
            state.update(busy=True, ticket=secrets.token_hex(12))
            jobs.put_nowait(step % 7)
        elif request.get('kind') != 'read':
            return 400, {}
        if state['busy']:
            # Stop (30 s), boot (120 s), re-authentication and the two audit lookups.
            restarting = phase == 'checking' and step == 5 and PR in ('2882', '2884')
            return 200, dict(busy=True, waitSeconds=270 if restarting else 60)
        if lease != client and step == 7:
            return 200, dict(step=0, busy=False, ticket=state['ticket'], facts={},
                             revision=j.COMMIT, pull=PR, until=available_until)
        return 200, dict(state, revision=j.COMMIT, pull=PR, until=available_until)


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, code, data):
        html = isinstance(data, bytes)
        raw = data if html else json.dumps(data).encode()
        self.send_response(code)
        self.send_header('Content-Type', ('text/html' if html else 'application/json') + '; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; "
                         "style-src 'unsafe-inline'; connect-src 'self'; img-src data:; "
                         "base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def accessible(self):
        return (phase == 'available' and MODE == 'interactive') or (
            phase == 'checking' and self.client_address[0] == '127.0.0.1')

    def do_GET(self):
        path = urlsplit(self.path).path.rstrip('/')
        if path in ('/health', '/account-drill/health', ''):
            return self.reply(200, dict(stage=phase, pull=PR, revision=j.COMMIT, harness=HARNESS, until=available_until))
        if path == '/account-drill' and self.accessible():
            return self.reply(200, PAGE)
        if path == '/account-drill' and MODE == 'interactive':
            message = {'expired': '本轮合成演练已到期。', 'failed': '隔离环境自检未通过，已暂停操作。'}
            return self.reply(503, ('<!doctype html><meta charset="utf-8"><p>' +
                              message.get(phase, '隔离环境正在自检，请稍后刷新。') + '</p>').encode())
        self.reply(404, {})

    def do_POST(self):
        if PR == 'investigate':
            if not self.accessible() or time.time() >= available_until or self.path != '/account-drill/investigate':
                return self.reply(404, {})
            return self.reply(*investigator.inquiry(self))
        if not self.accessible() or self.path != '/account-drill/step':
            return self.reply(404, {})
        if (self.headers.get('Content-Type') != 'application/json' or
                self.headers.get('Sec-Fetch-Site') != 'same-origin' or
                self.headers.get('X-Practice') != 'map' or self.headers.get('Transfer-Encoding')):
            return self.reply(403, {})
        try:
            size = int(self.headers.get('Content-Length', '0'))
            if not 1 <= size <= 384:
                return self.reply(400, {})
            data = json.loads(self.rfile.read(size))
            if not isinstance(data, dict):
                return self.reply(400, {})
        except (ValueError, UnicodeError):
            return self.reply(400, {})
        self.reply(*action(data))


def check_login_policy(page, actor):
    rt.mark('policy-check')
    j.click(page, 'SSO 接入')
    j.click(page, '登录页')
    page.get_by_label('登录页标题', exact=True).fill('合成登录')
    page.get_by_label('登录提示', exact=True).fill('example-synthetic')
    j.click(page, '上移通行密钥')
    with page.expect_response(lambda r: urlsplit(r.url).path == '/api/users/login-page'
                              and r.request.method == 'PUT') as saved:
        j.click(page, '保存登录页')
    assert saved.value.status == 200 and saved.value.json()['success']
    configured = saved.value.json()['data']
    assert configured['passwordLoginDisabled'] is False
    assert configured['page']['methodOrder'] == ['miduo-planet', 'passkey', 'google', 'cds']
    j.click(page, '操作审计')
    with page.expect_response(lambda r: '/api/users/safety/audit?' in r.url and 'login.configure' in r.url) as res:
        j.click(page, '修改登录方式记录')
    entries = res.value.json()['data']['events']
    event = next(e for e in entries if e['result'] == 'saved')
    assert event['identity']['actorId'] == event['identity']['effectiveId'] == actor
    assert event['after'] == 'password.on.methods.enterprise.passkey.google.cds'
    assert 'example-synthetic' not in json.dumps(entries) and '合成登录' not in json.dumps(entries, ensure_ascii=False)
    page.reload(wait_until='domcontentloaded')
    return event['eventId']


class Exercise:
    def __init__(self, browser, db, process):
        self.browser = browser
        self.db = db
        self.process = process
        self.page = self.target = None
        self.runs = 0

    def advance(self, step):
        rt.mark('practice', step=step, pull=PR, commit=j.COMMIT)
        if step == 0:
            if self.page:
                self.page.context.close()
            self.page = self.browser.new_page(viewport={'width': 1400, 'height': 940},
                                              locale='zh-CN', service_workers='block')
            self.page.set_default_timeout(20000)
            self.page.route('**/*', lambda r: r.continue_() if r.request.url.startswith(j.FRONT + '/') else r.abort())
            self.admin = j.login(self.page)
            self.actor = self.admin['user']['userId']
            if not self.target:
                self.target = j.prepare_sample(self.page, self.db, self.admin)
                self.policy = check_login_policy(self.page, self.actor)
            self.before = j.authenticate(self.page, j.TARGET)
            assert self.before['user']['userId'] == self.target
            self.rights = sorted(j.api(self.page, 'authz/me', self.before['accessToken'])['effectivePermissions'])
            assert 'groups.read' in self.rights
            self.page.reload(wait_until='domcontentloaded')
            self.page.get_by_label('选择 合成乙', exact=True).wait_for()
            self.facts = {'管理员 ID': self.actor, '合成乙 ID': self.target, '登录设置事件': self.policy}
        p = self.page
        target = self.target
        if step == 1:
            checkbox = p.get_by_label('选择 合成乙', exact=True)
            p.locator('tr').filter(has=checkbox).get_by_label('更多操作').click()
            p.get_by_role('menuitem', name='切换查看').click()
            self.view = j.confirm(p, PROMPT[1], '/api/lab/impersonate')
            assert self.view['actorId'] == self.actor and self.view['user']['userId'] == target
            p.get_by_text('发起人 '+self.actor, exact=True).first.wait_for()
            p.get_by_text('当前身份 合成乙（'+target+'）', exact=True).first.wait_for()
            j.api(p, 'users/bulk-delete', self.view['accessToken'], {'userIds': [target]}, 403)
            self.facts.update({'切换操作': self.view['operationId'], '查看时尝试移除': '已拒绝 · 403'})
        if step == 2:
            j.click(p, '退出查看并重新登录')
            p.wait_for_url(lambda u: '/login' in u)
            j.api(p, 'authz/me', self.view['accessToken'], expected=401)
            current = j.login(p)
            assert current['user']['userId'] == self.actor and current['sessionKey'] != self.admin['sessionKey']
            events = j.api(p, 'users/safety/audit?field=effectiveId&value='+target, current['accessToken'])['events']
            denied = next(e for e in events if e['result'] == 'denied' and e['action'] == 'account.remove'
                          and e['identity'].get('grantOperationId') == self.view['operationId'])
            identity = denied['identity']
            assert identity['actorId'] == self.actor and identity['effectiveId'] == target
            assert identity['grantId'] and identity['parentSessionRef']
            self.facts['拒绝事件'] = denied['eventId']
            p.get_by_label('选择 合成乙', exact=True).wait_for()
        if step == 3:
            p.get_by_label('选择 合成乙', exact=True).click()
            j.click(p, '核对并移除 (1)')
            p.get_by_text('输入“移除 1 个账号”确认', exact=False).first.wait_for()
        if step == 4:
            removed = j.confirm(p, PROMPT[4], '/api/users/bulk-delete')
            item, = removed['items']
            assert item['result'] == 'removed' and item['userId'] == target
            self.operation = removed['operationId']
            j.api(p, 'authz/me', self.before['accessToken'], expected=401)
            p.get_by_text('已移除', exact=True).first.wait_for()
            self.later = '演练项目-' + secrets.token_hex(4)
            assert self.db.groups.update_one({'_id': j.PROJECT, 'OwnerId': target},
                {'$set': {'GroupName': self.later}}).modified_count == 1
            self.facts.update({'移除操作': self.operation, '移除后更新的项目': self.later})
        if step == 5:
            j.click(p, '完成')
            # Only the automatic loopback check can restart the isolated API process.
            if phase == 'checking' and PR in ('2882', '2884', 'investigate'):
                old = self.process
                old.terminate()
                old.wait(timeout=30)
                rt.children.remove(old)
                self.process = j.boot(restart=True)
                assert self.process.pid != old.pid
                p.evaluate('localStorage.clear(); sessionStorage.clear()')
                assert j.login(p)['user']['userId'] == self.actor
                rt.mark('practice-api-restarted', oldPid=old.pid, newPid=self.process.pid)
            j.click(p, '操作审计')
            with p.expect_response(lambda r: '/api/users/safety/audit?' in r.url and 'account.remove' in r.url) as res:
                j.click(p, '移除账号记录')
            event, = [e for e in res.value.json()['data']['events']
                      if e['operationId'] == self.operation and e['result'] == 'removed']
            assert event['targetId'] == target
            p.reload(wait_until='domcontentloaded')
            event_id = j.check_chain(p, self.actor, target, self.operation, 'trace')
            assert event_id == event['eventId']
            self.facts.update({'移除事件': event_id, '请求 ID': event['requestId'], '来源': event['identity']['source'],
                               '发起人 / 执行身份': event['identity']['actorId'] + ' / ' + event['identity']['effectiveId'],
                               '移除目标': event['targetId'], '移除时间': event['at']})
        if step == 6:
            restored = j.recover(p, self.db, target, self.rights, group=self.later)
            j.api(p, 'authz/me', self.before['accessToken'], expected=401)
            rt.until(lambda: json.loads(j.vault('verify'))['gaps'] == 0, 15)
            head = j.verified()['head']
            self.facts.update({'恢复操作': restored, '已核对的账本序号': head})
            self.runs += 1
            rt.mark('practice-verified', actor=self.actor, target=target, operation=self.operation,
                    recovery=restored, policy=self.policy, head=head, gaps=0, cycles=self.runs)
            p.reload(wait_until='domcontentloaded')
            p.get_by_label('选择 合成乙', exact=True).wait_for()
        assert urlsplit(p.url).path not in ('/login', '/signup') and p.locator('input[type=password]').count() == 0
        image = p.screenshot(type='jpeg', quality=84, animations='disabled')
        with lock:
            state.update(step=step+1, busy=False, facts=dict(self.facts), image=base64.b64encode(image).decode())


def serve():
    global phase, lease, expires
    records.initialize()
    threading.Thread(target=records.serve, args=('127.0.0.1',), daemon=True).start()
    def ready():
        try:
            j.vault('manifest')
        except HTTPError as exc:
            return exc.code == 404
        return False
    rt.until(ready)
    Path('/tmp/db').mkdir()
    rt.start('mongod', '--bind_ip', '127.0.0.1', '--dbpath', '/tmp/db', '--wiredTigerCacheSizeGB', '0.25')
    db = j.MongoClient('mongodb://127.0.0.1:27017', serverSelectionTimeoutMS=2000)[j.DATABASE]
    rt.until(lambda: db.command('ping')['ok'])
    process = j.boot()
    with j.sync_playwright() as pw:
        app = Exercise(pw.chromium.launch(), db, process)
        phase = 'checking'
        if PR == 'investigate':
            investigator.verify(app)
            phase = 'available' if MODE == 'interactive' else 'verified'
            rt.mark(phase, pull=PR, commit=j.COMMIT, harness=HARNESS)
            if MODE == 'interactive':
                while time.time() < available_until:
                    investigator.process(app)
                phase = 'expired'
            return
        with subprocess.Popen(['python', '-u', '/drill/probe.py'], env=os.environ) as probe:
            deadline = time.monotonic() + 480
            try:
                while probe.poll() is None:
                    if time.monotonic() > deadline:
                        raise TimeoutError()
                    try:
                        app.advance(jobs.get(timeout=.25))
                    except queue.Empty:
                        pass
                assert probe.returncode == 0 and app.runs == 1
            finally:
                if probe.poll() is None:
                    probe.terminate()
        with lock:
            lease, expires = None, 0
            state.clear()
            state.update(step=0, busy=False, ticket=secrets.token_hex(12), facts={})
        phase = 'available' if MODE == 'interactive' else 'verified'
        rt.mark(phase, pull=PR, commit=j.COMMIT, harness=HARNESS)
        if MODE == 'interactive':
            while time.time() < available_until:
                try:
                    app.advance(jobs.get(timeout=2))
                except queue.Empty:
                    if any(child.poll() is not None for child in rt.children):
                        raise RuntimeError('isolated dependency unavailable')
            phase = 'expired'
            rt.mark(phase)


if __name__ == '__main__':
    server = http.server.ThreadingHTTPServer(('0.0.0.0', 8091), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        serve()
    except Exception as exc:
        phase = 'failed'
        lines = [f'{Path(x.filename).name}:{x.lineno}' for x in traceback.extract_tb(exc.__traceback__)
                 if x.filename.startswith('/drill/')]
        rt.mark('failed', failedAt=rt.proof['stage'], error=type(exc).__name__, lines=lines)
        if MODE == 'ci':
            raise SystemExit(1)
    finally:
        for child in rt.children:
            child.terminate()
    if MODE != 'ci':
        threading.Event().wait()
