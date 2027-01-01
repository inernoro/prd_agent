"""No credentials, network or production data. Run by CI's scripts/tests/test_*.py discovery."""
import datetime as dt
import hashlib
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from map_account_ledger import Journal, IntegrityError, encode, gaps, LockedBucket, verify_checkpoint


class WriteOnce:
    """Fixture with exclusive create and re-open. Only the test custodian mutates its files."""
    lock = threading.Lock()

    def __init__(self, path):
        self.path = path
        path.mkdir(exist_ok=True)
        self.index = path.with_name(path.name + '-index')
        self.index.mkdir(exist_ok=True)

    def point(self, name, row):
        with self.lock:
            (self.index / f"{name}.{row['sequence']:020d}").touch(exist_ok=True)

    def lookup(self, name, limit=1, before=None):
        with self.lock:
            seq = sorted((int(p.suffix[1:]) for p in self.index.glob(name + '.*')), reverse=True)
            return [n for n in seq if before is None or n < before][:limit]

    def get(self, seq):
        with self.lock:
            path = self.path / f'{seq:020d}'
            return json.loads(path.read_bytes()) if path.exists() else None

    def entries(self):
        for entry in sorted(self.path.iterdir()):
            yield json.loads(entry.read_bytes())

    def create(self, row):
        with self.lock, (self.path / f"{row['sequence']:020d}").open('xb') as output:
            output.write(encode(row))


def fact(stage='request', parent=None, operation=None):
    return dict(eventId=uuid.uuid4().hex, operationId=operation or uuid.uuid4().hex, parentId=parent,
                requestId=uuid.uuid4().hex, at=dt.datetime.now(dt.timezone.utc).isoformat(),
                action='account.remove', stage=stage, result='received', permission='users.remove',
                targetId='target-c', identity=dict(actorId='admin-a', effectiveId='viewer-b',
                    sessionRef='view-session', parentSessionRef='admin-session', source='lab-view'))


class JournalTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.ledger = self.open()

    def open(self):
        return Journal(WriteOnce(self.base / 'primary'), WriteOnce(self.base / 'witness'))

    def test_reopen_drilldown_retry_missing_parent_and_sensitive_fields(self):
        request = fact()
        self.assertEqual(1, self.ledger.append(request))
        self.assertEqual(1, self.ledger.append(request))
        self.assertRaises(IntegrityError, self.ledger.append, dict(request, result='other'))
        self.assertRaises(ValueError, self.ledger.append, dict(request, password='never'))
        self.assertRaises(ValueError, self.ledger.append, dict(request, identity=dict(request['identity'], token='never')))
        same_time = dict(fact(), at=request['at'])
        self.ledger.append(same_time)
        result = fact('response', request['eventId'], request['operationId'])
        self.ledger.append(result)
        with self.assertRaises(FileExistsError):
            self.ledger.primary.create(next(self.ledger.primary.entries()))
        cold = self.open()
        self.assertEqual(3, len(cold.verify()))
        for key, value in [('eventId', result['eventId']), ('operationId', result['operationId'])]:
            page = cold.read(dict(field=key, value=value))
            self.assertEqual([result, request], page['events'])
            self.assertEqual([], page['gaps'])
        for key, value in [('actorId', 'admin-a'), ('effectiveId', 'viewer-b'), ('sessionRef', 'admin-session'),
                           ('targetId', 'target-c'), ('requestId', result['requestId'])]:
            self.assertIn(result, cold.read(dict(field=key, value=value))['events'])
        self.assertTrue(gaps([request]))
        self.assertTrue(gaps([result]))
        self.assertTrue(gaps([request, dict(result, operationId=same_time['operationId'])]))

    def test_partial_delivery_recovered_by_next_unrelated_request(self):
        request = fact()
        witness = self.ledger.witness
        def unavailable(_):
            raise OSError()
        witness.create = unavailable
        self.assertRaises(OSError, self.ledger.append, request)
        self.assertRaises(IntegrityError, self.open().verify)
        self.assertEqual(2, self.open().append(fact()))
        self.assertEqual(1, self.open().append(request))
        rows = self.open().verify()
        self.assertEqual(2, len(rows))
        self.assertEqual(request, rows[0]['event'])

    def test_verified_handoff_after_restart_and_replayed_receipt(self):
        root = dict(fact(), targetId=None, identity=dict(actorId='a', effectiveId='a',
                    source='map', sessionRef='admin-session'))
        def child(parent, stage, result, **fields):
            e = dict(root, eventId=uuid.uuid4().hex, parentId=parent['eventId'], stage=stage,
                     result=result, targetId='b')
            e.update(fields)
            return e
        scope = child(root, 'scope', 'confirmed', targetId=None, targets=['b','c'])
        intent = child(scope, 'intent', 'confirmed', before='Active.QA')
        work = child(intent, 'work', 'persisted', before='Active.QA', after='removed')
        complete = child(work, 'completion', 'removed', before='Active.QA', after='removed')
        tail = child(scope, 'skipped', 'notAttempted', targetId=None, targets=['c'])
        response = child(root, 'response', 'unconfirmed', targetId=None)
        for e in (root, scope, intent):
            self.ledger.append(e)
        for invalid in (dict(work, requestId='another'), dict(work, targetId='c'),
                        dict(work, identity=dict(root['identity'], actorId='other', effectiveId='other')),
                        dict(work, operationId=uuid.uuid4().hex), dict(work, parentId=scope['eventId']),
                        dict(tail, targets=['b'])):
            self.assertRaises(IntegrityError, self.ledger.append, invalid)
        self.ledger.append(work)
        self.assertRaises(IntegrityError, self.ledger.append, dict(work, eventId=uuid.uuid4().hex))
        self.assertRaises(IntegrityError, self.ledger.append, dict(complete, result='restored'))
        seq = self.ledger.append(complete)
        self.ledger.append(tail)
        self.ledger.append(response)
        other = self.ledger.append(dict(fact(), at=work['at']))
        cold = self.open()
        self.assertEqual(['delivery:'+work['eventId']], cold.read(dict(field='eventId', value=complete['eventId']))['gaps'])
        retry = child(work, 'retry', 'resuming')
        cold.append(retry)
        self.assertEqual(seq, cold.append(complete))
        receipt = child(complete, 'delivery', 'redelivered')
        self.assertEqual(cold.append(receipt), self.open().append(receipt))
        self.assertRaises(IntegrityError, cold.append, dict(receipt, eventId=uuid.uuid4().hex))
        self.assertRaises(IntegrityError, cold.append, dict(receipt, eventId=uuid.uuid4().hex,
                                                         identity=dict(root['identity'], sessionRef='another')))
        for event in [work,retry,complete,receipt,tail]:
            chain = cold.read(dict(field='eventId', value=event['eventId']))
            self.assertEqual([], chain['gaps'])
            self.assertEqual(9, len(chain['events']))
            self.assertNotIn(cold.primary.get(other)['event'], chain['events'])
        self.assertTrue(gaps([root,scope,intent,work,complete,tail,response,
                              dict(receipt, identity=dict(root['identity'], sessionRef='other'))]))
        # Historical direct intent -> completion remains readable without inventing work.
        self.assertFalse(gaps([root,scope,intent,dict(complete,parentId=intent['eventId']),tail,response]))

    def test_concurrent_append_and_queries_do_not_scan_the_archive(self):
        with ThreadPoolExecutor(max_workers=3) as pool:
            result = list(pool.map(self.ledger.append, [fact() for _ in range(3)]))
        self.assertEqual([1, 2, 3], sorted(result))
        self.assertEqual(3, len(self.ledger.verify()))
        def no_scan():
            raise AssertionError('full history read')
        self.ledger.primary.entries = self.ledger.witness.entries = no_scan
        for _ in range(40):
            self.ledger.append(fact())
        first = self.ledger.read(dict(field='recent', value=''))
        second = self.ledger.read(dict(field='recent', value='', cursor=first['next']))
        self.assertEqual(43, len({e['eventId'] for e in first['events'] + second['events']}))
        self.assertIsNone(second['next'])

    def test_contention_uses_a_time_budget_and_verifier_pins_its_prefix(self):
        from unittest.mock import patch
        create = self.ledger.primary.create
        attempts = 0
        def reserve(row):
            nonlocal attempts
            attempts += 1
            if attempts < 11:
                raise FileExistsError
            create(row)
        self.ledger.primary.create = reserve
        with patch('map_account_ledger.time.sleep'):
            self.assertEqual(1, self.ledger.append(fact()))
        self.assertEqual(11, attempts)
        head, _ = self.ledger._head()
        self.ledger.append(fact())
        self.assertEqual(1, len(self.ledger.verify(through=head)))
        self.assertRaises(IntegrityError, self.ledger.verify, 3)
        with patch('map_account_ledger.time.monotonic', side_effect=[0, 7]):
            self.assertRaises(TimeoutError, self.ledger.append, fact())

    def test_confirmed_list_and_unfinished_targets_are_visible(self):
        request = dict(fact(), targetId=None, targets=None)
        scope = dict(fact('scope', request['eventId'], request['operationId']),
                     targets=['b', 'c'], targetId=None)
        self.assertRaises(ValueError, self.ledger.append, dict(scope, targets=['b','b']))
        self.assertRaises(ValueError, self.ledger.append, dict(scope, targets=['mail@example.test']))
        self.ledger.append(request)
        self.ledger.append(scope)
        for target in ['b', 'c']:
            page = self.open().read(dict(field='targetId', value=target))
            self.assertEqual([scope], page['events'])
            chain = self.open().read(dict(field='eventId', value=scope['eventId']))
            self.assertIn('scope:' + scope['eventId'], chain['gaps'])
            intent = dict(fact('intent', scope['eventId'], request['operationId']), targetId=target)
            self.ledger.append(intent)
            completed = dict(fact('completion', intent['eventId'], request['operationId']), targetId=target)
            self.ledger.append(completed)
        self.ledger.append(dict(fact('response', request['eventId'], request['operationId']), targetId=None))
        self.assertEqual([], self.open().read(dict(field='eventId', value=scope['eventId']))['gaps'])

    def test_scheduled_verification_also_inspects_both_unpublished_tails(self):
        self.ledger.append(fact())
        head, _ = self.ledger._head()
        self.ledger.append(fact())
        self.assertEqual(1, len(self.ledger.verify(through=head)))
        # The independent custodian simulates lost publication and missing objects.
        published = sorted(self.ledger.primary.index.glob('published.*'))
        published[-1].unlink()
        future = dt.datetime.now(dt.timezone.utc) + dt.timedelta(minutes=6)
        self.assertRaisesRegex(IntegrityError, 'unpublished tail', self.ledger.verify, head, future)
        second = sorted(self.ledger.primary.path.iterdir())[-1]
        original = second.read_bytes()
        second.unlink()
        self.assertRaisesRegex(IntegrityError, 'orphan witness', self.ledger.verify, head)
        second.write_bytes(original)
        published[-1].touch()
        self.ledger.append(fact())
        for marker in sorted(self.ledger.primary.index.glob('published.*'))[1:]:
            marker.unlink()
        self.assertRaisesRegex(IntegrityError, 'unexpected tail', self.ledger.verify, head)
        second.unlink()
        self.assertRaisesRegex(IntegrityError, 'broken chain', self.ledger.verify, head)

    def test_detect_missing_record_changed_content_and_truncation(self):
        for _ in range(3):
            self.ledger.append(fact())
        first, middle, last = sorted(self.ledger.primary.path.iterdir())
        data = middle.read_bytes()
        middle.unlink()
        self.assertRaises(IntegrityError, self.open().verify)
        middle.write_bytes(data)
        first_data = first.read_bytes()
        first.write_bytes(first_data.replace(b'admin-a', b'admin-z'))
        self.assertRaises(IntegrityError, self.open().verify)
        first.write_bytes(first_data)
        last.unlink()
        self.assertRaises(IntegrityError, self.open().verify)

    def test_independent_checkpoint_catches_both_streams_cut_short(self):
        anchors = WriteOnce(self.base / 'security')
        self.ledger.append(dict(fact(), at='2026-12-31T07:00:00.0123456Z'))
        verify_checkpoint(self.ledger.verify(), anchors)
        self.ledger.append(fact())
        verify_checkpoint(self.ledger.verify(), anchors)
        for bucket in (self.ledger.primary, self.ledger.witness):
            sorted(bucket.path.iterdir())[-1].unlink()
        self.assertRaises(IntegrityError, verify_checkpoint, self.open().verify(), anchors)
        self.assertRaises(ValueError, self.ledger.append, dict(fact(), at='2026-12-31T07:00:00'))

    def test_same_confirmation_cannot_issue_another_grant(self):
        intent = dict(fact('intent'), action='account.switch')
        self.ledger.append(intent)
        self.assertEqual(1, self.open().append(intent))
        self.assertRaises(IntegrityError, self.open().append, dict(intent, eventId=uuid.uuid4().hex))

    def test_storage_adapter_requires_version_and_compliance(self):
        from unittest.mock import Mock
        client = Mock()
        client.put_object.return_value = {}
        row = dict(sequence=1, retainUntil='2030-01-01T00:00:00+00:00')
        self.assertRaises(IntegrityError, LockedBucket(client, 'synthetic', 'owner', 'test').create, row)
        kwargs = client.put_object.call_args.kwargs
        self.assertEqual('*', kwargs['IfNoneMatch'])
        self.assertEqual('COMPLIANCE', kwargs['ObjectLockMode'])
        self.assertEqual('owner', kwargs['ExpectedBucketOwner'])

    def test_isolated_selective_recovery_when_source_is_offline(self):
        # A portable logical snapshot plus a contiguous, independently pinned delta.
        # This tests selective merge semantics, not the deployed Mongo archive format.
        source = sqlite3.connect(':memory:')
        source.executescript("""
            create table accounts(id text primary key, role text, rights text);
            create table projects(id text primary key, owner text, note text);
            insert into accounts values('original','qa','read'),('other','dev','read');
            insert into projects values('p','original','before');
        """)
        snapshot = '\n'.join(source.iterdump()).encode()
        (self.base / 'snapshot').write_bytes(snapshot)
        pinned = hashlib.sha256(snapshot).hexdigest()
        delta = dict(previous=pinned, sequence=1, at=101, id='original', rights='read-edit')
        checkpoint = hashlib.sha256(encode(delta)).hexdigest()
        (self.base / 'delta').write_bytes(encode(delta))
        source.close()
        live = sqlite3.connect(':memory:')
        self.addCleanup(live.close)
        live.executescript("""
            create table accounts(id text primary key, role text, rights text);
            create table projects(id text primary key, owner text, note text);
            insert into accounts values('other','dev','later-right');
            insert into projects values('p','original','later-note');
        """)
        start = time.monotonic()
        raw = (self.base / 'snapshot').read_bytes()
        restored = sqlite3.connect(':memory:')
        self.addCleanup(restored.close)
        self.assertEqual(pinned, hashlib.sha256(raw).hexdigest())
        restored.executescript(raw.decode())
        last = json.loads((self.base / 'delta').read_bytes())
        incident = 102
        def replay(change):
            if (change['previous'] != pinned or change['sequence'] != 1 or change['at'] >= incident
                    or hashlib.sha256(encode(change)).hexdigest() != checkpoint):
                raise IntegrityError('untrusted recovery point')
            restored.execute('update accounts set rights=? where id=?', (change['rights'], change['id']))
        self.assertRaises(IntegrityError, replay, dict(last, sequence=2))
        self.assertRaises(IntegrityError, replay, dict(last, rights='other'))
        replay(last)
        original = restored.execute('select * from accounts where id=?', ('original',)).fetchone()
        with live:
            live.execute('insert into accounts values(?,?,?)', original)
        self.assertRaises(sqlite3.IntegrityError, live.execute, 'insert into accounts values(?,?,?)', original)
        self.assertEqual(('original', 'qa', 'read-edit', 'later-note'),
            live.execute('select a.id,role,rights,note from accounts a join projects p on p.owner=a.id').fetchone())
        self.assertEqual(('later-right',), live.execute("select rights from accounts where id='other'").fetchone())
        print(f'synthetic logical restore: elapsed_ms={(time.monotonic()-start)*1000:.3f} '
              f'recovery_window_s={incident-last["at"]} lost_commits=0 original_identity=ok project=ok later_writes=ok')


if __name__ == '__main__':
    unittest.main(verbosity=2)
