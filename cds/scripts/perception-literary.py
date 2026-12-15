"""文学创作探针。一个独立实例绑定一条 MAP 旅程，不从请求中选择环境或收件人。"""

from contextlib import closing, contextmanager
import hashlib
import json
import re
import secrets
import sqlite3
from urllib.parse import urlsplit


ROLES = ('primary', 'backup')
LIMITS = {'confirm', 'receiptSeconds', 'ackSeconds', 'settleSeconds', 'maxGap', 'completeMs', 'mitigationSeconds'}
CHECKS = {'textOk', 'outputOk', 'versionOk', 'stateOk'}
TIMINGS = {'firstServerWriteMs', 'elapsedMs'}
STANDBY = ['primary-unavailable', 'standby-ok']
UNAVAILABLE = ['primary-unavailable', 'standby-unavailable']
ACTIONS = {'switch-route', 'check-capacity', 'check-stream', 'check-storage', 'rollback', 'investigate'}
SUGGEST = {'generation-failed': 'switch-route', 'capacity-risk': 'check-capacity',
           'readback-failed': 'check-storage', 'slow': 'check-stream'}


def classify(sample, complete_ms):
    """只接受脱敏证据。缺证和主动取消都不能累计故障或证明恢复。"""
    if (not isinstance(sample, dict) or not isinstance(sample.get('request'), str)
            or not re.fullmatch('[0-9a-f]{32}', sample['request'])
            or type(sample.get('observedMs')) is not int
            or sample.keys() - CHECKS - TIMINGS - {'request', 'observedMs', 'attempts', 'generated', 'cancelled', 'free'}
            or any(type(sample[k]) is not bool for k in (CHECKS | {'generated', 'cancelled'}) & sample.keys())
            or any(type(sample[k]) is not int or not 0 <= sample[k] < 2**53 for k in (TIMINGS | {'free'}) & sample.keys())
            or sample.get('attempts', []) not in ([], ['primary-ok'], STANDBY, UNAVAILABLE)):
        raise ValueError('无效的创作观测')
    if sample.get('cancelled'):
        return 'cancelled'
    if sample.get('generated') is False:
        return 'generation-failed'
    if not sample.get('generated') or not sample.get('attempts') or sample['attempts'] == UNAVAILABLE:
        return 'unknown'
    if any(sample.get(k) is False for k in CHECKS):
        return 'readback-failed'
    if not (CHECKS | TIMINGS) <= sample.keys() or sample['firstServerWriteMs'] > sample['elapsedMs']:
        return 'unknown'
    if sample['firstServerWriteMs'] >= 2000 or sample['elapsedMs'] > complete_ms:
        return 'slow'
    return 'healthy'


def capacity(state, sample, outcome, limits):
    # free 为此旅程固定备用线路的同一可用量单位。缺测、换路和采样中断均切断趋势。
    if outcome != 'healthy' or sample.get('attempts') != STANDBY or 'free' not in sample:
        state['capacity'] = []
    else:
        state['capacity'] = state['capacity'][-2:] + [[sample['observedMs'], sample['free']]]
    if len(state['capacity']) == 3:
        (start, a), (_, b), (end, c) = state['capacity']
        if a > b > c:
            remaining = (end - start) * c / (a - c) / 1000
            if remaining <= limits['mitigationSeconds']:
                return 'capacity-risk', round(remaining, 1)
    event = state['current']
    if (event and event['reason'] == 'capacity-risk' and outcome == 'healthy'
            and sample['attempts'] == STANDBY and (len(state['capacity']) < 3 or not sample['free'])):
        return 'unknown', None
    return outcome, None


def cancel_pending(event):
    for recipient, result in event['alerts'].items():
        if result == 'queued':
            event['alerts'][recipient] = 'superseded'


def advance(state, sample, outcome, limits, now):
    observed = sample['observedMs']
    event = state['current']
    if (observed - state['observedMs'] > limits['maxGap'] * 1000
            or now - state['lastAt'] > limits['maxGap']):
        state.update(failures=0, capacity=[], suspectMs=None)
        if event:
            event['healthySince'] = None
    outcome, remaining = capacity(state, sample, outcome, limits)
    state.update(observedMs=observed, lastAt=now, outcome=outcome, samples=state['samples'] + 1)
    if event:
        event.update(latest=sample['request'], latestOutcome=outcome)
        if outcome != 'healthy':
            event['healthySince'] = None
    if outcome == 'healthy':
        state.update(failures=0, lastHealthy=observed, suspectMs=None)
        if event:
            if event['healthySince'] is None:
                event['healthySince'] = observed
                event['healthyAt'] = now
            # 不能用一次短暂复联、进程停机时间或积压样本的集中补交证明稳定。
            if min((observed - event['healthySince']) / 1000, now - event['healthyAt']) >= limits['settleSeconds']:
                event['closedAt'] = now
                cancel_pending(event)
                event['restore'] = {role: 'queued' for role in event['received']}
                state.update(previous=event, current=None)
    elif outcome in ('cancelled', 'unknown'):
        state.update(failures=0, suspectMs=None)
    else:
        if not state['failures']:
            state['suspectMs'] = observed
        state['failures'] += 1
        if not event and (outcome == 'capacity-risk' or state['failures'] >= limits['confirm']):
            start = state['capacity'][0][0] if outcome == 'capacity-risk' else state['suspectMs']
            state['current'] = dict(id=secrets.token_hex(16), reason=outcome, decidedAt=now,
                                    request=sample['request'], scope='probe-only', suggested=SUGGEST[outcome],
                                    firstEvidenceMs=start, qualifiedMs=observed,
                                    receiptDueAt=now + limits['receiptSeconds'], ackDueAt=now + limits['ackSeconds'],
                                    failedChecks=sorted(k for k in CHECKS if sample.get(k) is False and sample.get('generated')),
                                    remainingSeconds=remaining, trend=state['capacity'], healthySince=None,
                                    alerts={'primary': 'queued'}, received={}, owner=None)
    return outcome


class Literary:
    def __init__(self, path, config, catalog):
        self.path, self.catalog = path, catalog
        policy = config['literary']
        self.environment = policy['environment']
        self.limits = policy['limits']
        if (self.environment not in catalog['environments'] or self.environment == 'unknown'
                or self.limits.keys() != LIMITS or any(type(n) is not int or n <= 0 for n in self.limits.values())
                or self.limits['receiptSeconds'] >= self.limits['ackSeconds']):
            raise ValueError('须明确环境、判据、实收和接手时限')
        tokens = {role: policy[role]['token'] for role in ('probe', *ROLES)}
        if (len(set(tokens.values())) != len(tokens)
                or any(not re.fullmatch('[A-Za-z0-9_-]{32,128}', t) for t in tokens.values())
                or any(p['token'] in tokens.values() for p in config['sources'].values())):
            raise ValueError('探针、主备值班和发布来源必须使用不同的独立令牌')
        self.tokens = tokens
        self.channels = {r: config['channels'][policy[r]['channel']] for r in ROLES}
        self.people = {r: policy[r]['operator'] for r in ROLES}
        keys = []
        for channel in self.channels.values():
            bark = channel['bark']
            url = urlsplit(bark.get('serverUrl', 'https://api.day.app'))
            if (not bark.get('key') or not url.hostname or url.username or url.query or url.fragment
                    or not (url.scheme == 'https' or (url.scheme == 'http' and url.hostname == '127.0.0.1'))):
                raise ValueError('值班通道须预先绑定安全地址及收件人')
            keys.append(bark['key'])
        if (keys[0] == keys[1] or len(set(self.people.values())) != 2
                or any(not re.fullmatch('[A-Za-z0-9_.-]{1,64}', name) for name in self.people.values())):
            raise ValueError('主备须绑定不同的值班人和设备')
        binding = json.dumps([self.environment, self.channels, self.people, self.limits], sort_keys=True)
        self.revision = hashlib.sha256(binding.encode()).hexdigest()
        with closing(sqlite3.connect(path)) as db, db:
            db.execute('CREATE TABLE IF NOT EXISTS literary_samples (request TEXT PRIMARY KEY, payload TEXT, '
                       'observed_ms INTEGER UNIQUE, received REAL, outcome TEXT, incident TEXT)')
            db.execute('CREATE TABLE IF NOT EXISTS literary_state (id INTEGER PRIMARY KEY, revision TEXT, data TEXT)')
            db.execute('CREATE TABLE IF NOT EXISTS literary_history (id TEXT PRIMARY KEY, data TEXT)')
            empty = dict(samples=0, observedMs=0, lastAt=0, lastHealthy=None, failures=0, suspectMs=None, capacity=[],
                         current=None, previous=None, outcome='unknown')
            db.execute('INSERT OR IGNORE INTO literary_state VALUES (1, ?, ?)', (self.revision, json.dumps(empty)))
            if db.execute('SELECT revision FROM literary_state WHERE id=1').fetchone()[0] != self.revision:
                raise ValueError('值班或判据已变更，请先核对原事故及待发记录，按新绑定隔离状态库')

    def authorize(self, action, header):
        roles = ('probe',) if action == 'observe' else ROLES
        for role in roles:
            if secrets.compare_digest(header.encode(), ('Bearer ' + self.tokens[role]).encode()):
                return role
        return None

    @contextmanager
    def transaction(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute('BEGIN IMMEDIATE')
            raw = db.execute('SELECT data FROM literary_state WHERE id=1').fetchone()[0]
            state = json.loads(raw)
            yield db, state
            updated = json.dumps(state)
            if updated != raw:
                db.execute('UPDATE literary_state SET data=? WHERE id=1', (updated,))

    def status(self, now):
        with closing(sqlite3.connect(self.path)) as db:
            state = json.loads(db.execute('SELECT data FROM literary_state WHERE id=1').fetchone()[0])
        if now - state['observedMs'] / 1000 > self.limits['maxGap']:
            state['outcome'] = 'unknown'
        if state['current']:
            event = state['current']
            event['overdue'] = not event['owner'] and now >= event['ackDueAt']
        return state

    def observe(self, sample, now):
        outcome = classify(sample, self.limits['completeMs'])
        payload = json.dumps(sample, sort_keys=True)
        with self.transaction() as (db, state):
            row = db.execute('SELECT payload, outcome, incident FROM literary_samples WHERE request=?',
                             (sample['request'],)).fetchone()
            if row:
                if row[0] != payload:
                    raise FileExistsError('同一任务的观测不同')
                return dict(outcome=row[1], incident=row[2], duplicate=True)
            observed = sample['observedMs']
            if observed <= state['observedMs'] or not 0 <= int(now * 1000) - observed <= self.limits['maxGap'] * 1000:
                raise ValueError('观测已过期、乱序或来自未来')
            before = state['current']
            outcome = advance(state, sample, outcome, self.limits, now)
            event = before or state['current']
            incident = event['id'] if event else None
            db.execute('INSERT INTO literary_samples VALUES (?, ?, ?, ?, ?, ?)',
                       (sample['request'], payload, observed, now, outcome, incident))
            if event and not before:
                # 判定前的复查证据也必须能沿同一事故查到。判定时间仍为当下，不能回填到首个异常。
                db.execute('UPDATE literary_samples SET incident=? WHERE observed_ms>=? AND incident IS NULL',
                           (incident, event['firstEvidenceMs']))
            if before and not state['current']:
                db.execute('INSERT INTO literary_history VALUES (?, ?)', (incident, json.dumps(before)))
            return dict(outcome=outcome, incident=incident, duplicate=False)

    def feedback(self, action, role, data, now):
        fields = {'incident'} if action == 'receipt' else {'incident', 'action'}
        if (not isinstance(data, dict) or data.keys() != fields or role not in ROLES
                or (action == 'take' and (not isinstance(data['action'], str) or data['action'] not in ACTIONS))):
            raise ValueError('须提交当前事故和有效的处置动作')
        with self.transaction() as (_, state):
            event = state['current']
            if (not event or data['incident'] != event['id']
                    or event['alerts'].get(role) not in ('provider-accepted', 'unconfirmed')):
                raise FileExistsError('只接受本次已尝试投递的本人反馈')
            if action == 'receipt':
                return {'receivedAt': event['received'].setdefault(role, now)}
            if role not in event['received']:
                raise FileExistsError('尚无本人收件证据')
            owner = event['owner']
            if owner and (role != owner['role'] or data['action'] != owner['action']):
                raise FileExistsError('事故已有值班人接手')
            if not owner:
                event['owner'] = dict(role=role, operator=self.people[role], at=now, action=data['action'])
                cancel_pending(event)
            return event['owner']

    def message(self, event, restore):
        template, feature = {
            'generation-failed': ('MON-01', '文学创作生成'),
            'readback-failed': ('MON-01', '文学创作保存回读'),
            'slow': ('MON-04', '文学创作耗时'),
            'capacity-risk': ('GW-02', '文学创作'),
        }[event['reason']]
        if restore:
            template, feature = 'MON-03', '文学创作'
        body = self.catalog['templates'][template]['text'].replace('{function}', feature).replace('{provider}', '备用线路')
        return dict(title=self.catalog['environments'][self.environment] + ' ' + self.catalog['systems']['map'],
                    body=body, level='passive' if restore else 'critical', routineChange=restore,
                    notificationOrigin=dict(environment=self.environment, system='map'))

    @staticmethod
    def identifier(event, role, kind):
        return 'literary:' + event['id'] + ':' + role + ':' + kind

    def can_send(self, identifier, now):
        # 在手机预算放行前重新读取，撤销已接手的升级、过时故障及复发前的待发恢复。
        state = self.status(now)
        event = state['current']
        if event:
            return not event['owner'] and any(
                identifier == self.identifier(event, role, 'alerts')
                for role, result in event['alerts'].items() if result == 'queued')
        event = state['previous']
        return bool(event and state['outcome'] == 'healthy' and any(
            identifier == self.identifier(event, role, 'restore')
            for role, result in event['restore'].items() if result == 'queued' and role in event['received']))

    def submit(self, dispatcher, event, role, kind, now):
        if event[kind][role] != 'queued':
            return
        restore = kind == 'restore'
        key = None if restore else 'literary:' + self.environment + ':' + event['reason']
        accepted = dispatcher.submit(self.channels[role], self.message(event, restore),
                                     self.identifier(event, role, kind), now, urgent_key=key, conditional=True)
        if accepted is not None:
            event[kind][role] = 'provider-accepted' if accepted else 'unconfirmed'

    def dispatch(self, dispatcher, now):
        with self.transaction() as (db, state):
            event = state['current']
            previous = state['previous']
            if previous and 'queued' in previous['restore'].values():
                for role, result in previous['restore'].items():
                    if result == 'queued':
                        if event or state['outcome'] != 'healthy' or now - state['observedMs'] / 1000 > self.limits['maxGap']:
                            previous['restore'][role] = 'superseded'
                        else:
                            self.submit(dispatcher, previous, role, 'restore', now)
                db.execute('UPDATE literary_history SET data=? WHERE id=?', (json.dumps(previous), previous['id']))
            if not event or event['owner']:
                return
            self.submit(dispatcher, event, 'primary', 'alerts', now)
            alerts = event['alerts']
            if 'backup' not in alerts:
                if not event['received'] and (alerts['primary'] == 'unconfirmed' or now >= event['receiptDueAt']):
                    event['escalation'] = 'no-receipt'
                elif now >= event['ackDueAt']:
                    event['escalation'] = 'no-owner'
                else:
                    return
                alerts['backup'] = 'queued'
                event['escalatedAt'] = now
            self.submit(dispatcher, event, 'backup', 'alerts', now)
