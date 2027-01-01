"""Dedicated security-account Lambda. No MAP database, update or delete capability.

Deploy one immutable stream per environment, with a second, separately owned bucket.
Full verification belongs to an independent scheduled role. Online reads check each returned pair.
"""
from concurrent.futures import ThreadPoolExecutor
import base64
import datetime as dt
import hashlib
import hmac
import json
import os
import random
import re
import time


def encode(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=True, separators=(',', ':')).encode()


def digest(value):
    return hashlib.sha256(encode(value)).hexdigest()


class IntegrityError(Exception):
    pass


class LockedBucket:
    def __init__(self, client, bucket, owner, stream):
        self.client = client
        self.args = dict(Bucket=bucket, ExpectedBucketOwner=owner)
        self.prefix = 'map/' + stream + '/'

    def entries(self):
        pages = self.client.get_paginator('list_objects_v2').paginate(Prefix=self.prefix, **self.args)
        for page in pages:
            for obj in page.get('Contents', []):
                row = self._read(obj['Key'])
                if row is None or obj['Key'] != self.key(row['sequence']):
                    raise IntegrityError('unexpected object')
                yield row

    def _read(self, key):
        try:
            response = self.client.get_object(Key=key, **self.args)
        except self.client.exceptions.NoSuchKey:
            return None
        if response.get('ObjectLockMode') != 'COMPLIANCE' or not response.get('VersionId'):
            raise IntegrityError('unlocked')
        raw = response['Body'].read()
        row = json.loads(raw)
        if raw != encode(row) or response['ObjectLockRetainUntilDate'] < dt.datetime.fromisoformat(row['retainUntil']):
            raise IntegrityError('invalid record or retention')
        return row

    def get(self, seq):
        return self._read(self.key(seq))

    def point(self, name, row):
        # Derived indexes live outside the evidence prefix. They can be rebuilt from the journal.
        key = 'lookup/' + self.prefix + name + '/' + reverse(row['sequence'])
        marker = {k: row[k] for k in ('sequence', 'digest', 'retainUntil')}
        try:
            self._create(key, marker)
        except FileExistsError:
            if self._read(key) != marker:
                raise IntegrityError('conflicting index')

    def lookup(self, name, limit=1, before=None):
        base = 'lookup/' + self.prefix + name + '/'
        after = {} if before is None else {'StartAfter': base + reverse(before)}
        page = self.client.list_objects_v2(Prefix=base, MaxKeys=limit, **after, **self.args)
        return [MAX_SEQ - int(item['Key'][len(base):]) for item in page.get('Contents', [])]

    def key(self, seq):
        return self.prefix + f'{seq:020d}.json'

    def create(self, row):
        self._create(self.key(row['sequence']), row)

    def _create(self, key, row):
        data = encode(row)
        checksum = base64.b64encode(hashlib.sha256(data).digest()).decode()
        try:
            response = self.client.put_object(**self.args, Key=key, Body=data, IfNoneMatch='*',
                ChecksumSHA256=checksum, ObjectLockMode='COMPLIANCE',
                ObjectLockRetainUntilDate=dt.datetime.fromisoformat(row['retainUntil']))
        except Exception as exc:
            if getattr(exc, 'response', {}).get('Error', {}).get('Code') in ('PreconditionFailed', 'ConditionalRequestConflict'):
                raise FileExistsError from None
            raise
        if not response.get('VersionId') or response.get('ChecksumSHA256') != checksum:
            raise IntegrityError('missing durable receipt')


MAX_SEQ = 10**20 - 1


def reverse(n):
    return f'{MAX_SEQ - n:020d}'


def axis(field, value):
    return field + '-' + digest(value)


def axes(e):
    who = e['identity']
    names = {axis(k, e[k]) for k in ('eventId', 'operationId', 'requestId', 'action')}
    if e['action'] != 'account.query':
        names.add('recent')
    if e['action'] == 'account.switch' and e['stage'] == 'intent':
        names.add(axis('issued', e['operationId']))
    if e['stage'] in ('work', 'delivery') or (e['stage'] == 'completion' and e['result'] in ('removed','restored')):
        names.add(axis('child-' + e['stage'], e.get('parentId')))
    for target in [e.get('targetId'), *(e.get('targets') or [])]:
        if target:
            names.add(axis('targetId', target))
    for k in ('actorId', 'effectiveId', 'sessionRef', 'parentSessionRef', 'grantId'):
        if who.get(k):
            names.add(axis('sessionRef' if k == 'parentSessionRef' else k, who[k]))
    return names


ID = re.compile(r'[a-zA-Z0-9_.:@-]{1,128}')
GUID = re.compile('[a-f0-9]{32}')
FIELDS = {'eventId', 'operationId', 'requestId', 'parentId', 'at', 'identity', 'action',
          'stage', 'result', 'permission', 'targetId', 'targets', 'before', 'after'}
IDENTITY = {'actorId', 'effectiveId', 'source', 'sessionRef', 'parentSessionRef', 'grantId', 'grantOperationId'}


def validate(event):
    who = event['identity']
    if set(event) - FIELDS or set(who) - IDENTITY:
        raise ValueError('field')
    for key in ('actorId', 'effectiveId', 'source', 'sessionRef'):
        if not who.get(key):
            raise ValueError('identity')
    for key in ('eventId', 'operationId'):
        if not GUID.fullmatch(event[key]):
            raise ValueError('identifier')
    for key in ('action', 'requestId', 'stage', 'result', 'permission'):
        if not event.get(key):
            raise ValueError('metadata')
    # The wire format includes both System.Text.Json's 'Z' and ISO offsets.
    stamp = re.fullmatch(r'([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:[.][0-9]{1,7})?(?:Z|[+]00:00)', event['at'])
    if not stamp:
        raise ValueError('expected UTC')
    dt.datetime.fromisoformat(stamp.group(1))
    targets = event.get('targets')
    if event['stage'] in ('scope','skipped') or targets is not None:
        if (event['stage'] not in ('scope','skipped') or not isinstance(targets, list) or not 1 <= len(targets) <= 200
                or any(not re.fullmatch('[a-zA-Z0-9_-]{1,96}', v) for v in targets)
                or len(set(targets)) != len(targets)):
            raise ValueError('scope')
    for k, v in list(event.items()) + list(who.items()):
        if k not in ('identity', 'at', 'targets') and v is not None and not ID.fullmatch(v):
            raise ValueError('value')


def checked(rows):
    previous = '0' * 64
    for n, row in enumerate(rows, 1):
        body = {k: v for k, v in row.items() if k != 'digest'}
        if row['sequence'] != n or row['previous'] != previous or row['digest'] != digest(body):
            raise IntegrityError('broken chain')
        previous = row['digest']
    return previous


def dispatch_parent(event, lookup):
    """Admission and offline verification use the same authenticated links. Never infer by time."""
    stage = event['stage']
    if stage not in ('work', 'retry', 'delivery', 'skipped') and not (
            stage == 'completion' and event['result'] in ('removed', 'restored')):
        return None
    result = {'account.remove':'removed', 'account.restore':'restored'}.get(event['action'])
    identity = event['identity']
    if not result or identity['source'] != 'map' or identity['actorId'] != identity['effectiveId']:
        raise IntegrityError('invalid dispatch origin')

    def upstream(child, allowed):
        key = child.get('parentId')
        parent = lookup(key) if key else None
        if not parent or parent['eventId'] != key or parent['stage'] not in allowed or any(
                parent.get(k) != event.get(k) for k in ('operationId','requestId','action','identity','permission')):
            raise IntegrityError('unbound dispatch')
        if parent['stage'] not in ('scope','request') and parent.get('targetId') != event.get('targetId'):
            raise IntegrityError('wrong dispatch target')
        return parent

    if stage == 'skipped':
        scope = upstream(event, {'scope'})
        if (event['result'] != 'notAttempted' or scope['result'] != 'confirmed'
                or scope['targets'][-len(event['targets']):] != event['targets']):
            raise IntegrityError('unbound batch tail')
        upstream(scope, {'request'})
        return None
    item = event
    if stage == 'delivery':
        if item['result'] not in ('witnessed', 'redelivered'):
            raise IntegrityError('invalid receipt')
        item = upstream(item, {'completion'})
    if stage == 'retry':
        if item['result'] != 'resuming':
            raise IntegrityError('invalid attempt')
        item = upstream(item, {'work'})
    if item['stage'] == 'completion':
        if item['result'] != result:
            raise IntegrityError('unexpected outcome')
        # Bring forward the original v1 parent, never synthesize a missing historical work item.
        parent = upstream(item, {'intent','work'})
        if parent['stage'] == 'work' and any(parent.get(k) != item.get(k) for k in ('before','after')):
            raise IntegrityError('state mismatch')
        item = parent
    work = None
    if item['stage'] == 'work':
        work = item['eventId']
        if item['result'] != 'persisted':
            raise IntegrityError('invalid work item')
        intent = upstream(item, {'intent'})
        if item.get('before') != intent.get('before'):
            raise IntegrityError('prior state mismatch')
        item = intent
    scope = upstream(item, {'scope'})
    if item['result'] != 'confirmed' or scope['result'] != 'confirmed' or event.get('targetId') not in scope['targets']:
        raise IntegrityError('missing approval')
    upstream(scope, {'request'})
    return work


class Journal:
    def __init__(self, primary, witness):
        self.primary, self.witness = primary, witness

    def verify(self, through=None, now=None):
        # The checkpoint is pinned, but both *entire* namespaces are checked. A
        # second scan may see legitimate appends since the first scan started.
        rows, copies = list(self.primary.entries()), list(self.witness.entries())
        checked(rows)
        checked(copies)
        if through is None:
            if rows != copies:
                raise IntegrityError('checkpoint mismatch')
            return rows
        common = min(len(rows), len(copies))
        if common < through or rows[:common] != copies[:common]:
            raise IntegrityError('checkpoint mismatch')
        # A witness can never precede its primary. Resolve a racing primary
        # listing by re-reading the exact keys, never by guessing from time.
        for row in copies[common:]:
            if self.primary.get(row['sequence']) != row:
                raise IntegrityError('orphan witness')
        latest, _ = self._head()
        if latest < through or max(len(rows), len(copies)) > latest+1 or len(rows) > len(copies)+1:
            raise IntegrityError('unexpected tail')
        if len(rows) > common and len(rows) <= latest and self.witness.get(len(rows)) != rows[-1]:
            raise IntegrityError('missing witness')
        longest = rows if len(rows) >= len(copies) else copies
        if len(longest) > latest:
            threshold = (now or dt.datetime.now(dt.timezone.utc)) - dt.timedelta(minutes=5)
            if dt.datetime.fromisoformat(longest[-1]['receivedAt']) < threshold:
                raise IntegrityError('unpublished tail')
        return rows[:through]

    def _pair(self, n):
        row = self.primary.get(n)
        if not row or row != self.witness.get(n) or row['sequence'] != n or row['digest'] != digest(
                {k: v for k, v in row.items() if k != 'digest'}):
            raise IntegrityError('unverified pair')
        return row

    def _head(self):
        latest = self.primary.lookup('published')
        if not latest:
            return 0, '0' * 64
        return latest[0], self._pair(latest[0])['digest']

    def _publish(self, row, previous):
        n = row['sequence']
        if row['previous'] != previous or row['digest'] != digest({k: v for k, v in row.items() if k != 'digest'}):
            raise IntegrityError('invalid pending tail')
        # Only the unpublished successor of an already witnessed head can be repaired.
        # A different request never supplies the content to be copied.
        try:
            self.witness.create(row)
        except FileExistsError:
            if self.witness.get(n) != row:
                raise IntegrityError('conflicting witness')
        with ThreadPoolExecutor(max_workers=12) as pool:
            list(pool.map(lambda name: self.primary.point(name, row), axes(row['event'])))
        self.primary.point('published', row)

    def append(self, event):
        validate(event)
        # At most one successor can be reserved before the current head is published.
        # Re-read after contention or a partial delivery, without scanning history.
        deadline = time.monotonic() + 6
        contended = False
        while time.monotonic() < deadline:
            if contended:
                time.sleep(random.uniform(0.01, 0.05))
            contended = True
            head, previous = self._head()
            pending = self.primary.get(head+1)
            if pending is not None:
                if pending['sequence'] != head+1:
                    raise IntegrityError('wrong successor')
                self._publish(pending, previous)
                continue
            prior = self.primary.lookup(axis('eventId', event['eventId']))
            if prior:
                if prior[0] > head:
                    continue
                if self._pair(prior[0])['event'] != event:
                    raise IntegrityError('conflicting replay')
                return prior[0]
            if (event['action'] == 'account.switch' and event['stage'] == 'intent'
                    and self.primary.lookup(axis('issued', event['operationId']))):
                raise IntegrityError('grant already requested')
            def published(key):
                found = self.primary.lookup(axis('eventId', key), before=head+1)
                return self._pair(found[0])['event'] if found else None
            work = dispatch_parent(event, published)
            if work and event['stage'] != 'retry' and self.primary.lookup(
                    axis('child-' + event['stage'], event['parentId']), before=head+1):
                raise IntegrityError('conflicting dispatch successor')
            if self.witness.get(head+1) is not None:
                if self.primary.get(head+1) is None:
                    raise IntegrityError('missing primary')
                continue
            now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
            row = dict(sequence=head+1, previous=previous, event=event,
                       receivedAt=now.isoformat(), retainUntil=(now + dt.timedelta(days=365)).isoformat())
            row['digest'] = digest(row)
            try:
                self.primary.create(row)
            except FileExistsError:
                continue
            self._publish(row, previous)
            return row['sequence']
        raise TimeoutError('append deadline')

    def read(self, query):
        head, _ = self._head()
        field, value = query['field'], query['value']
        if field not in {'targetId', 'action', 'operationId', 'eventId', 'requestId', 'actorId',
                          'effectiveId', 'sessionRef', 'grantId', 'recent'} or (field != 'recent' and not ID.fullmatch(value)):
            raise ValueError('query')
        def by_event(key):
            seq = self.primary.lookup(axis('eventId', key), before=head+1)
            if not seq:
                return None
            found = self._pair(seq[0])['event']
            if found['eventId'] != key:
                raise IntegrityError('event lookup')
            return found
        if field == 'eventId':
            event = by_event(value)
            value = event['operationId'] if event else ''
            field = 'operationId'
        cursor = query.get('cursor')
        if cursor is not None and (not isinstance(cursor, int) or not 0 <= cursor <= head):
            raise ValueError('cursor')
        name = 'recent' if field == 'recent' else axis(field, value)
        seqs = self.primary.lookup(name, limit=41, before=(head if cursor is None else cursor)+1)
        with ThreadPoolExecutor(max_workers=12) as pool:
            events = [r['event'] for r in pool.map(self._pair, seqs[:40])]
        if any(name not in axes(e) for e in events):
            raise IntegrityError('index mismatch')
        more = seqs[40] if len(seqs) > 40 else None
        issues = []
        if field == 'operationId':
            if more is not None or cursor is not None:
                issues = ['partial']
            else:
                links = {e['identity'].get('grantId') for e in events} - {None} - {e['eventId'] for e in events}
                grants = [event for key in links if (event := by_event(key))]
                issues = gaps(grants + events[::-1], {value})
        return dict(events=events, head=head, next=more, gaps=issues)


def gaps(events, operations=None):
    by_id = {}
    closes = {'completion': 'intent', 'response': 'request'}
    closed = set()
    started = {}
    issues = []
    outstanding = set()
    skipped = {}
    for e in events:
        parent = by_id.get(e.get('parentId'))
        selected = operations is None or e['operationId'] in operations
        if selected:
            try:
                work = dispatch_parent(e, by_id.get)
                if e['stage'] == 'skipped':
                    skipped.setdefault(e['parentId'], set()).update(e['targets'])
                if work and e['stage'] == 'work':
                    outstanding.add(work)
                elif work and e['stage'] == 'completion':
                    closed.add(by_id[work]['parentId'])
                elif work and e['stage'] == 'delivery':
                    outstanding.discard(work)
            except IntegrityError:
                issues.append('dispatch:' + e['eventId'])
        if parent and parent['operationId'] == e['operationId']:
            if (parent['stage'] == closes.get(e['stage']) and parent.get('targetId') == e.get('targetId')
                    and parent['action'] == e['action']):
                closed.add(parent['eventId'])
            if e['stage'] == 'intent' and parent['stage'] == 'scope':
                started.setdefault(parent['eventId'], set()).add(e.get('targetId'))
        elif selected and (e.get('parentId') or e['stage'] not in ('request', 'policy', 'refresh')):
            issues.append('parent:' + e['eventId'])
        grant = e['identity'].get('grantId')
        if grant and selected and (grant not in by_id or by_id[grant]['action'] != 'account.switch'
                or by_id[grant]['operationId'] != e['identity'].get('grantOperationId')
                or by_id[grant].get('targetId') != e['identity']['effectiveId']
                or by_id[grant]['identity']['actorId'] != e['identity']['actorId']):
            issues.append('grant:' + e['eventId'])
        by_id[e['eventId']] = e
    for event in events:
        if operations is not None and event['operationId'] not in operations:
            continue
        if event['stage'] == 'scope':
            intents = started.get(event['eventId'], set())
            tail = skipped.get(event['eventId'], set())
            if set(event['targets']) != intents | tail or intents & tail:
                issues.append('scope:' + event['eventId'])
        if event['stage'] in ('intent', 'request') and event['eventId'] not in closed:
            issues.append('pending:' + event['eventId'])
    return issues + ['delivery:' + key for key in sorted(outstanding)]


def verify_checkpoint(rows, checkpoints):
    # Separate scheduled principal. The ingestion role has no access to this bucket.
    # Check the last persisted head even when BOTH ingestion copies were truncated.
    anchors = list(checkpoints.entries())
    checked(anchors)
    if anchors:
        last = anchors[-1]
        if len(rows) < last['head'] or rows[last['head']-1]['digest'] != last['headDigest']:
            raise IntegrityError('independent checkpoint mismatch')
        if len(rows) == last['head']:
            return
    if rows:
        now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
        anchor = dict(sequence=len(anchors)+1, previous=checked(anchors), head=len(rows),
                      headDigest=rows[-1]['digest'], receivedAt=now.isoformat(),
                      retainUntil=(now + dt.timedelta(days=365)).isoformat())
        anchor['digest'] = digest(anchor)
        checkpoints.create(anchor)


def lambda_handler(request, _context):
    # API Gateway HTTP API v2. Direct EventBridge invocation is restricted by IAM.
    scheduled = request.get('source') == 'aws.events'
    try:
        if scheduled != (os.environ.get('VERIFY_ONLY') == '1'):
            return {'statusCode': 403, 'body': '{}'}
        call = {} if scheduled else json.loads(request['body'])
        method = 'verify' if scheduled else call['method']
        if not scheduled:
            if method not in ('append', 'read'):
                raise ValueError('method')
            append, read = os.environ['APPEND_KEY'], os.environ['READ_KEY']
            key = append if method == 'append' else read
            if len(key) < 32 or read == append or not hmac.compare_digest(
                    request['headers'].get('authorization', ''), 'Bearer ' + key):
                return {'statusCode': 403, 'body': '{}'}
        import boto3
        if os.environ['PRIMARY_ACCOUNT'] == os.environ['WITNESS_ACCOUNT']:
            raise IntegrityError('same owner')
        def bucket(name):
            return LockedBucket(boto3.client('s3', region_name=os.environ[name+'_REGION']),
                                os.environ[name+'_BUCKET'], os.environ[name+'_ACCOUNT'], os.environ['STREAM'])
        journal = Journal(bucket('PRIMARY'), bucket('WITNESS'))
        if scheduled:
            head, _ = journal._head()
            rows = journal.verify(through=head)
            threshold = dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=5)
            if os.environ['CHECKPOINT_ACCOUNT'] in (os.environ['PRIMARY_ACCOUNT'], os.environ['WITNESS_ACCOUNT']):
                raise IntegrityError('checkpoint must have a separate owner')
            verify_checkpoint(rows, bucket('CHECKPOINT'))
            old = {r['event']['operationId'] for r in rows if dt.datetime.fromisoformat(r['receivedAt']) < threshold}
            if gaps([r['event'] for r in rows], old):
                raise IntegrityError('missing outcome')
            return {'head': len(rows)}
        if method == 'append':
            event = call['data']
            result = dict(eventId=event['eventId'], head=journal.append(event), witnessed=True)
        else:
            page = journal.read(call['data'])
            result = dict(page=page, head=page['head'], witnessed=True)
        return {'statusCode': 200, 'headers': {'content-type': 'application/json', 'cache-control': 'no-store'},
                'body': encode(result).decode()}
    except Exception as exc:
        print('account-ledger unavailable', type(exc).__name__)
        if scheduled:
            raise IntegrityError('independent audit verification failed') from None
        return {'statusCode': 503, 'body': '{}'}
