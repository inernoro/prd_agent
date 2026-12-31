"""Dedicated security-account Lambda. No MAP database, update or delete capability.

Deploy one immutable stream per environment, with a second, separately owned bucket.
Invoke verify() independently from a scheduled read-only role as well as on each read.
"""
import base64
import datetime as dt
import hashlib
import hmac
import json
import os
import re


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
                response = self.client.get_object(Key=obj['Key'], **self.args)
                if response.get('ObjectLockMode') != 'COMPLIANCE' or not response.get('VersionId'):
                    raise IntegrityError('unlocked')
                raw = response['Body'].read()
                row = json.loads(raw)
                if obj['Key'] != self.key(row['sequence']) or raw != encode(row):
                    raise IntegrityError('unexpected object')
                if response['ObjectLockRetainUntilDate'] < dt.datetime.fromisoformat(row['retainUntil']):
                    raise IntegrityError('retention')
                yield row

    def key(self, seq):
        return self.prefix + f'{seq:020d}.json'

    def create(self, row):
        data = encode(row)
        response = self.client.put_object(**self.args, Key=self.key(row['sequence']), Body=data,
            IfNoneMatch='*', ChecksumSHA256=base64.b64encode(hashlib.sha256(data).digest()).decode(),
            ObjectLockMode='COMPLIANCE', ObjectLockRetainUntilDate=dt.datetime.fromisoformat(row['retainUntil']))
        if not response.get('VersionId') or response.get('ChecksumSHA256') != base64.b64encode(hashlib.sha256(data).digest()).decode():
            raise IntegrityError('missing durable receipt')


ID = re.compile(r'[a-zA-Z0-9_.:@-]{1,128}')
GUID = re.compile('[a-f0-9]{32}')
FIELDS = {'eventId', 'operationId', 'requestId', 'parentId', 'at', 'identity', 'action',
          'stage', 'result', 'permission', 'targetId', 'before', 'after'}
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
    for k, v in list(event.items()) + list(who.items()):
        if k != 'identity' and v is not None and not ID.fullmatch(v):
            raise ValueError('value')


def checked(rows):
    previous = '0' * 64
    for n, row in enumerate(rows, 1):
        body = {k: v for k, v in row.items() if k != 'digest'}
        if row['sequence'] != n or row['previous'] != previous or row['digest'] != digest(body):
            raise IntegrityError('broken chain')
        previous = row['digest']
    return previous


class Journal:
    def __init__(self, primary, witness):
        self.primary, self.witness = primary, witness

    def verify(self):
        rows, copies = list(self.primary.entries()), list(self.witness.entries())
        checked(rows)
        checked(copies)
        if rows != copies:
            raise IntegrityError('checkpoint mismatch')
        return rows

    def append(self, event):
        validate(event)
        # Conditional creates serialize competing writers. Only the exact same
        # event can complete a previously interrupted second delivery.
        rows, copies = list(self.primary.entries()), list(self.witness.entries())
        previous = checked(rows)
        checked(copies)
        if rows != copies:
            if rows[:-1] != copies or not rows or rows[-1]['event'] != event:
                raise IntegrityError('unwitnessed tail')
            self.witness.create(rows[-1])
        for row in rows:
            if row['event']['eventId'] == event['eventId']:
                if row['event'] != event:
                    raise IntegrityError('conflicting replay')
                return row['sequence']
        now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0)
        record = dict(sequence=len(rows)+1, previous=previous, event=event,
                      receivedAt=now.isoformat(), retainUntil=(now + dt.timedelta(days=365)).isoformat())
        record['digest'] = digest(record)
        self.primary.create(record)
        self.witness.create(record)
        return record['sequence']

    def read(self, query):
        rows = self.verify()
        events = [r['event'] for r in rows]
        field, value = query['field'], query['value']
        if field not in {'targetId', 'action', 'operationId', 'eventId', 'requestId', 'actorId',
                          'effectiveId', 'sessionRef', 'grantId', 'recent'} or (field != 'recent' and not ID.fullmatch(value)):
            raise ValueError('query')
        if field == 'eventId':
            value = next((e['operationId'] for e in events if e['eventId'] == value), '')
            field = 'operationId'
        def matches(e):
            who = e['identity']
            return (field == 'recent' or e.get(field) == value or who.get(field) == value
                    or (field == 'sessionRef' and who.get('parentSessionRef') == value))
        cursor = query.get('cursor')
        if cursor is None:
            cursor = len(events)
        if not isinstance(cursor, int) or not 0 <= cursor <= len(events):
            raise ValueError('cursor')
        limit = 500 if field == 'operationId' else 50
        found = [(i, e) for i, e in reversed(list(enumerate(events[:cursor]))) if matches(e)][:limit+1]
        return dict(events=[e for _, e in found[:limit]], head=len(rows),
                    next=found[limit-1][0] if len(found) > limit else None, gaps=gaps(events, {e['operationId'] for _, e in found}))


def gaps(events, operations=None):
    by_id = {e['eventId']: e for e in events}
    closed = {e.get('parentId') for e in events if e['stage'] in ('completion', 'response', 'delivery')}
    issues = []
    for event in events:
        if operations is not None and event['operationId'] not in operations:
            continue
        parent = event.get('parentId')
        if parent and (parent not in by_id or by_id[parent]['operationId'] != event['operationId']):
            issues.append('parent:' + event['eventId'])
        if event['stage'] in ('intent', 'request', 'commit') and event['eventId'] not in closed:
            issues.append('pending:' + event['eventId'])
    return issues


def lambda_handler(request, _context):
    # API Gateway HTTP API v2. Direct EventBridge invocation is restricted by IAM.
    scheduled = request.get('source') == 'aws.events'
    try:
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
            rows = journal.verify()
            threshold = dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=5)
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
