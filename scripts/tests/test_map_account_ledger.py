"""No credentials, network or production data. Run by CI's scripts/tests/test_*.py discovery."""
import copy
import datetime as dt
import hashlib
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import time
import unittest
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from map_account_ledger import Journal, IntegrityError, encode, gaps, LockedBucket


class WriteOnce:
    """Fixture with exclusive create and re-open. Only the test custodian mutates its files."""
    def __init__(self, path):
        self.path = path
        path.mkdir(exist_ok=True)

    def entries(self):
        for entry in sorted(self.path.iterdir()):
            yield json.loads(entry.read_bytes())

    def create(self, row):
        with (self.path / f"{row['sequence']:020d}").open('xb') as output:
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

    def test_partial_delivery_retries_only_the_original_event(self):
        request = fact()
        witness = self.ledger.witness
        def unavailable(_):
            raise OSError()
        witness.create = unavailable
        self.assertRaises(OSError, self.ledger.append, request)
        self.assertRaises(IntegrityError, self.open().verify)
        self.assertRaises(IntegrityError, self.open().append, fact())
        self.assertEqual(1, self.open().append(request))
        self.assertEqual(1, len(self.open().verify()))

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
