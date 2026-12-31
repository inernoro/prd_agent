"""Synthetic one-way handoff. No command interface, foreign database, volume or cloud key."""
import base64
import datetime as dt
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import threading
import time

role = os.environ.get('DRILL_ROLE')
ticket = os.environ.get('DRILL_TICKET', '')
recipient = os.environ.get('DRILL_RECIPIENT', '')
custody = os.environ.get('DRILL_CUSTODY') == 'isolated'
os.environ.clear()
os.environ.update(PATH='/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOME='/tmp')
from containers import credentials
service, client = credentials()
os.environ.update(service)
os.environ.update(client)
os.environ.update(DRILL_SITE='1', DRILL_PHASE='restore' if role == 'receiver' else 'initial')
if custody and role == 'receiver':
    os.environ['DRILL_CLEAN_ROOM'] = '1'

from runtime import config, mark, proof, run, until
import records
from map_account_ledger import checked, digest, encode, gaps, verify_checkpoint
from bson import BSON, json_util
from bson.codec_options import CodecOptions
from bson.raw_bson import RawBSONDocument
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ed25519, padding, rsa
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

COMMIT = Path('/drill/commit').read_text().strip()
HOST = hashlib.sha256(Path('/proc/sys/kernel/random/boot_id').read_bytes()).hexdigest()
assert re.fullmatch('[a-f0-9]{40}', COMMIT) and re.fullmatch('[0-9]{1,20}-[0-9]{1,3}', ticket)
assert role in ('receiver', 'source') and __debug__
BINDING = ('map-host-v1/' + COMMIT + '/' + ticket).encode()
DBS = ('map_account_drill', 'map_gateway_drill', 'map_admin_drill')
PROJECT = 'drill-group'
OBJECTS = ('drill/brief.txt', 'drill/log.ndjson.gz')
ROOT = Path('/tmp/assets')
OUT = Path('/tmp/handoff')
OUT.mkdir()


def now():
    return time.time_ns() // 1_000_000


def sha(data):
    return hashlib.sha256(data).hexdigest()


def wait_file(name):
    path = OUT / name
    until(path.is_file, 1800)
    return path.read_bytes()


def oaep():
    return padding.OAEP(mgf=padding.MGF1(hashes.SHA256()), algorithm=hashes.SHA256(), label=BINDING)


def envelope(payload):
    keys = bytes.fromhex(recipient)
    key = serialization.load_der_public_key(keys[32:])
    assert isinstance(key, rsa.RSAPublicKey) and key.key_size == 3072
    aes = AESGCM.generate_key(bit_length=256)
    nonce = secrets.token_bytes(12)
    raw = gzip.compress(BSON.encode(payload), mtime=0)
    return key.encrypt(aes, oaep()) + nonce + AESGCM(aes).encrypt(nonce, raw, BINDING)


def inventory(client):
    # Preserve BSON types, document field order, compound index order and collection options.
    result = {}
    for name in DBS:
        db = client[name]
        rows = {}
        for spec in db.list_collections():
            assert spec['type'] == 'collection' and not spec['name'].startswith('system.')
            collection = db[spec['name']]
            indexes = []
            for index in collection.list_indexes():
                index['key'] = list(index['key'].items())
                indexes.append(index)
            metadata = [spec['options'], sorted(indexes, key=lambda i: i['name'])]
            raw = collection.with_options(codec_options=CodecOptions(document_class=RawBSONDocument))
            data = hashlib.sha256()
            count = 0
            for doc in raw.find({}).sort('_id', 1):
                data.update(doc.raw)
                count += 1
            rows[spec['name']] = dict(count=count, indexes=len(indexes), data=data.hexdigest(),
                schema=sha(json_util.dumps(metadata, sort_keys=True,
                                           json_options=json_util.CANONICAL_JSON_OPTIONS).encode()))
        assert rows
        result[name] = rows
    return result


def summary(catalog):
    return {name:dict(collections=len(rows), documents=sum(x['count'] for x in rows.values()),
                      indexes=sum(x['indexes'] for x in rows.values())) for name, rows in catalog.items()}


def objects(db):
    content = {name:(ROOT/name).read_bytes() for name in OBJECTS}
    assert db.drill_files.find_one({'_id':OBJECTS[0], 'sha256':sha(content[OBJECTS[0]]), 'project':PROJECT})
    assert db.log_archive_batches.find_one({'_id':'drill-cold', 'path':OBJECTS[1],
                                           'sha256':sha(content[OBJECTS[1]])})
    assert json.loads(gzip.decompress(content[OBJECTS[1]]))['project'] == PROJECT
    return content


def evidence():
    journal = records.journal
    rows = journal.verify()
    verify_checkpoint(rows, records.checkpoint)
    return dict(primary=rows, witness=list(journal.witness.entries()),
                anchors=list(records.checkpoint.entries()))


def verify_rows(audit, head):
    rows, copy, anchors = audit['primary'], audit['witness'], audit['anchors']
    assert rows and rows == copy and len(rows) == head and anchors
    tail = checked(rows)
    checked(anchors)
    assert anchors[-1]['head'] == head and anchors[-1]['headDigest'] == tail
    assert all(0 < a['head'] <= head and rows[a['head']-1]['digest'] == a['headDigest'] for a in anchors)
    assert not gaps([r['event'] for r in rows])
    return tail


def prepare(db, manifest):
    assert db.name == DBS[0] and db.client.address == ('127.0.0.1', 27017)
    assert manifest['target'] == 'user2' and manifest['actor'] == 'user1'
    project = db.groups.find_one({'_id':PROJECT})
    assert project['GroupName'] == 'Later'
    db.client[DBS[1]].drill_usage.insert_one({'_id':'call', 'project':PROJECT, 'owner':manifest['target']})
    db.client[DBS[2]].drill_catalog.insert_one({'_id':'policy', 'owner':manifest['actor']})
    brief = secrets.token_bytes(48).hex().encode()
    log = gzip.compress(encode(dict(project=PROJECT, operation=manifest['operation'])) + b'\n')
    (ROOT/'drill').mkdir(parents=True)
    (ROOT/OBJECTS[0]).write_bytes(brief)
    (ROOT/OBJECTS[1]).write_bytes(log)
    db.drill_files.insert_one({'_id':OBJECTS[0], 'project':PROJECT, 'sha256':sha(brief)})
    db.log_archive_batches.insert_one({'_id':'drill-cold', 'path':OBJECTS[1], 'sha256':sha(log)})
    # This mongod belongs solely to this job. Quiesce it only for the multi-DB snapshot.
    mark('snapshot-all')
    db.client.admin.command('fsync', lock=True)
    try:
        catalog = inventory(db.client)
        archives = {n:subprocess.check_output(['mongodump', '--host=127.0.0.1', '--db='+n,
                     '--archive', '--gzip'], stderr=subprocess.DEVNULL) for n in DBS}
    finally:
        db.client.admin.command('fsyncUnlock')
    # One explicit sequenced change after the snapshot. No claim of continuous oplog coverage.
    revision = secrets.token_hex(16)
    assert db.groups.update_one({'_id':PROJECT, 'GroupName':'Later', 'DrillRevision':{'$exists':False}},
        {'$set':{'DrillRevision':revision}}).modified_count == 1
    cut = now()
    delta = dict(sequence=1, previous=digest(catalog), revision=revision, cut=cut)
    final = inventory(db.client)
    assert [(n,k) for n in DBS for k,v in final[n].items() if v != catalog[n].get(k)] == [(DBS[0],'groups')]
    return dict(archives=archives, objects=objects(db), catalog=catalog, change=delta, final=final)


def start_journal():
    threading.Thread(target=records.serve, args=('127.0.0.1',), daemon=True).start()


def source():
    import journey
    records.initialize()
    start_journal()
    db = journey.main()
    mark('export-source')
    recovery = {name:journey.archive(name) for name in records.FILES}
    manifest = json.loads(recovery['manifest'])
    snapshot = prepare(db, manifest)
    audit = evidence()
    head = verify_rows(audit, manifest['head'])
    payload = dict(host=HOST, ticket=ticket, commit=COMMIT, audit=audit, recovery=recovery, **snapshot)
    if not custody:
        payload['fixture'] = {k:config[k] for k in ('A','B')}
    blob = envelope(payload)
    (OUT/'sealed.bin').write_bytes(blob)
    marker = sha(blob)
    mark('awaiting-receipt', source=HOST, cut=snapshot['change']['cut'], archiveBytes=len(blob),
         sealedDigest=marker, census=summary(snapshot['final']), censusHash=digest(snapshot['final']),
         auditHash=digest(audit), headDigest=head, anchors=len(audit['anchors']))
    receipt = bytes.fromhex(wait_file('ack').decode().strip())
    signing = ed25519.Ed25519PublicKey.from_public_bytes(bytes.fromhex(recipient)[:32])
    signing.verify(receipt[:64], BINDING + bytes.fromhex(marker) + receipt[64:])
    assert len(receipt) == 96
    # An acknowledged write outside the protected prefix makes the real loss observable.
    assert db.drill_tail.insert_one({'_id':'after-cut', 'project':PROJECT}).acknowledged
    assert db.drill_tail.count_documents({}) == 1
    mark('retiring', receiptDigest=receipt[64:].hex(), afterCutAtMs=now(), unprotectedWrites=1,
         lossAtMs=now())


def compare(actual, expected):
    if actual != expected:
        for database in DBS:
            for name in sorted(set(actual[database]) | set(expected[database])):
                left = actual[database].get(name, {})
                right = expected[database].get(name, {})
                if left != right:
                    mark('catalog-drift', database=database, collection=name,
                         mismatch=[k for k in set(left)|set(right) if left.get(k)!=right.get(k)])
                    raise ValueError('restored content differs')
        raise ValueError('catalog scope')


def validate(payload):
    assert payload['commit'] == COMMIT and payload['ticket'] == ticket and payload['host'] != HOST
    assert set(payload['archives']) == set(payload['catalog']) == set(payload['final']) == set(DBS)
    assert set(payload['objects']) == set(OBJECTS)
    recovery = payload['recovery']
    manifest = json.loads(recovery['manifest'])
    assert sha(recovery['base']) == manifest['base'] and sha(recovery['delta']) == manifest['delta']
    delta = BSON(recovery['delta']).decode()
    assert delta['previous'] == manifest['base'] and delta['sequence'] == 1
    assert delta['member']['Removal']['OperationId'] == manifest['operation']
    change = payload['change']
    assert change['sequence'] == 1 and change['previous'] == digest(payload['catalog'])
    assert re.fullmatch('[a-f0-9]{32}', change['revision']) and change['cut'] >= manifest['cut']
    return verify_rows(payload['audit'], manifest['head'])


def restore_database(db, manifest, payload):
    assert db.client.address == ('127.0.0.1', 27017)
    assert not set(db.client.list_database_names()).intersection(DBS)
    assert manifest['target'] == 'user2' and manifest['actor'] == 'user1'
    mark('restore-all', previousWorker=manifest['worker'], originalOperation=manifest['operation'])
    for name in DBS:
        subprocess.run(['mongorestore', '--host=127.0.0.1', '--archive', '--gzip', '--stopOnError',
                        '--nsInclude='+name+'.*'], input=payload['archives'][name], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    compare(inventory(db.client), payload['catalog'])
    delta = BSON(payload['recovery']['delta']).decode()
    assert db.groups.find_one({'_id':PROJECT}) == delta['group']
    assert db.users.find_one({'_id':manifest['target']})['AccountRevision'] == manifest['operation']
    change = payload['change']
    assert db.groups.update_one({'_id':PROJECT, 'GroupName':'Later', 'DrillRevision':{'$exists':False}},
        {'$set':{'DrillRevision':change['revision']}}).modified_count == 1
    compare(inventory(db.client), payload['final'])
    for path in OBJECTS:
        (ROOT/path).parent.mkdir(exist_ok=True, parents=True)
        with (ROOT/path).open('xb') as out:
            out.write(payload['objects'][path])
    assert objects(db) == payload['objects']
    assert not db.drill_tail.find_one({'_id':'after-cut'})
    mark('catalog-verified', matched=summary(payload['final']), censusHash=digest(payload['final']),
         filesMatched=len(OBJECTS), lostTail=1, protectedLoss=0, recoveredThrough=change['cut'])


def locked_read(store, key, version):
    assert version
    obj = store.get_object(Bucket=records.BUCKET, Key=key, VersionId=version)
    assert obj['VersionId'] == version and obj['ObjectLockMode'] == 'COMPLIANCE'
    assert obj['ObjectLockRetainUntilDate'] > dt.datetime.now(dt.timezone.utc)
    return obj['Body'].read()


def open_copy(store, version, marker, secret):
    blob = locked_read(store, 'shipment', version)
    assert sha(blob) == marker
    key = secret.decrypt(blob[:384], oaep())
    payload = BSON(gzip.decompress(AESGCM(key).decrypt(blob[384:396], blob[396:], BINDING))).decode()
    return payload, validate(payload)


def reference(payload, head):
    assert 'fixture' not in payload
    return dict(source=payload['host'], cut=payload['change']['cut'], headDigest=head,
                auditHash=digest(payload['audit']), censusHash=digest(payload['final']),
                originalEvent=json.loads(payload['recovery']['manifest'])['event'])


def receiver():
    store = records.store(9113)
    records.backup = store
    records.canary()
    secret = rsa.generate_private_key(public_exponent=65537, key_size=3072)
    signer = ed25519.Ed25519PrivateKey.generate()
    public = signer.public_key().public_bytes_raw() + secret.public_key().public_bytes(
        serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    (OUT/'public').write_text(public.hex())
    mark('custody-ready', targetHost=HOST, publicHash=sha(public), conditionalOverwrite='denied',
         versionDeletion='denied')
    blob = base64.b64decode(wait_file('shipment'), validate=True)
    marker = sha(blob)
    version = records.seal('shipment', blob, store)['VersionId']
    assert locked_read(store, 'shipment', version) == blob
    del blob
    (OUT/'shipment').unlink()
    commitment = {}
    if custody:
        # Verify and pin the accepted prefix on the receiver before the handoff closes.
        inspected, head = open_copy(store, version, marker, secret)
        commitment = reference(inspected, head)
        del inspected
    receipt = encode(dict(ticket=ticket, commit=COMMIT, version=version, sealedDigest=marker,
                          destination=HOST, publicHash=sha(public), receivedAtMs=now(), **commitment))
    receipt_version = records.seal('receipt', receipt, store)['VersionId']
    assert locked_read(store, 'receipt', receipt_version) == receipt
    ref = hashlib.sha256(receipt).digest()
    ack = signer.sign(BINDING + bytes.fromhex(marker) + ref) + ref
    if custody:
        signed_version = records.seal('signed-receipt', ack, store)['VersionId']
        assert locked_read(store, 'signed-receipt', signed_version) == ack
        del signer, commitment
    (OUT/'ack').write_text(ack.hex())
    mark('independent-copy-locked', sealedDigest=marker, receiptDigest=ref.hex(), version=version,
         receiptVersion=receipt_version, lockedAtMs=now())
    # In custody mode, only the recipient's start command is accepted. No source metadata,
    # archived operator password or recovery instruction is needed after custody closes.
    trigger = wait_file('retired')
    start = now()
    if custody:
        assert trigger == b'restore'
        signed = locked_read(store, 'signed-receipt', signed_version)
        saved = locked_read(store, 'receipt', receipt_version)
        assert len(signed) == 96 and signed[64:] == hashlib.sha256(saved).digest()
        loss = json.loads(saved)
        ed25519.Ed25519PublicKey.from_public_bytes(public[:32]).verify(
            signed[:64], BINDING + bytes.fromhex(loss['sealedDigest']) + signed[64:])
        assert loss['destination'] == HOST and loss['publicHash'] == sha(public)
        assert loss['ticket'] == ticket and loss['commit'] == COMMIT
        version, marker = loss['version'], loss['sealedDigest']
        mark('independent-restore', startedAtMs=start, sourceInputsAfterSeal=0,
             signedVersion=signed_version, signatureVerified=True)
    else:
        loss = json.loads(trigger)
        assert loss['ticket'] == ticket and loss['commit'] == COMMIT and loss['receiptDigest'] == ref.hex()
        assert loss['unprotectedWrites'] == 1 and loss['sealedDigest'] == marker
        assert loss['afterCutAtMs'] <= loss['lossAtMs'] <= loss['removedAtMs'] <= start
        assert loss['completedAtMs'] <= start and loss['completedAtMs'] + 1000 >= loss['removedAtMs']
        mark('read-only-locked-copy', startedAtMs=start, lossAtMs=loss['lossAtMs'],
             sourceJobEndMs=loss['completedAtMs'])
        assert locked_read(store, 'receipt', receipt_version) == receipt
    payload, head = open_copy(store, version, marker, secret)
    del secret
    audit, raw = payload['audit'], payload['recovery']
    assert loss['source'] == payload['host'] and loss['headDigest'] == head
    assert loss['auditHash'] == digest(audit) and loss['censusHash'] == digest(payload['final'])
    assert loss['cut'] == payload['change']['cut']
    if custody:
        assert reference(payload, head).items() <= loss.items()
    else:
        assert loss['cut'] < loss['afterCutAtMs']
    # Read-only negative controls. Never touch the original objects.
    for variant in (dict(payload, audit=dict(audit, primary=audit['primary'][:-1], witness=audit['witness'][:-1])),
                    dict(payload, change=dict(payload['change'], sequence=2)),
                    dict(payload, objects={OBJECTS[0]:payload['objects'][OBJECTS[0]]})):
        try:
            validate(variant)
        except AssertionError:
            continue
        raise ValueError('incomplete set accepted')
    mark('restore-primary-and-witness', source=payload['host'], negativeControls=3, headDigest=head,
         auditHash=digest(audit), originalCount=len(audit['primary']), anchorCount=len(audit['anchors']))
    if not custody:
        assert set(payload['fixture']) == {'A','B'}
        config.update(payload['fixture'])
    import journey
    records.initialize()
    journal = records.journal
    previous = '0'*64
    for row in audit['primary']:
        journal.primary.create(row)
        journal._publish(row, previous)
        previous = row['digest']
    for item in audit['anchors']:
        records.checkpoint.create(item)
    assert evidence() == audit
    start_journal()
    until(lambda: journey.verified()['head'] == len(audit['primary']))
    for name in records.FILES:
        journey.archive(name, raw[name])
    db = journey.main(lambda db, m:restore_database(db, m, payload))
    assert proof['stage'] == 'verified' and proof['policyPreserved'] and proof['gaps'] == 0
    assert db.groups.find_one({'_id':PROJECT, 'DrillRevision':payload['change']['revision']})
    assert objects(db) == payload['objects']
    final = evidence()
    for name in audit:
        assert final[name][:len(audit[name])] == audit[name]
    tail = verify_rows(final, proof['checkpoint'])
    assert proof['checkpoint'] > len(audit['primary'])
    assert proof['originalEvent'] == loss['originalEvent']
    available = proof['availableAtMs']
    if custody:
        new = [row['event'] for row in final['primary'][len(audit['primary']):]]
        assert not any(e['identity']['actorId'] == 'user1' for e in new)
        recovered, = [e for e in new if e['operationId']==proof['recovery'] and e['result']=='restored']
        assert recovered['identity']['actorId'] == recovered['identity']['effectiveId'] == 'user3'
        assert recovered['targetId']=='user2' and proof['freshEnrollment']
        assert not db.users.find_one({'_id':'user1'})
        mark('operator-verified', oldOperatorActed=False, recoveryEvent=recovered['eventId'])
        # External timing is calculated from independent job receipts, never fed to recovery.
        timing = {}
    else:
        timing = dict(rpoWindowMs=loss['lossAtMs']-loss['cut'],rtoMs=available-loss['lossAtMs'],
                      afterJobMs=available-loss['completedAtMs'])
    mark('host-recovered', **timing, restoreMs=available-start, finishedAtMs=now(),
         finalDigest=tail, protectedPrefixVerified=True, missingFixtureWrites=1)
    # Keep the locked versions and keyless receipt readable until evidence collection ends.
    threading.Event().wait()


if __name__ == '__main__':
    mark('isolated-site', ticket=ticket, role=role, commit=COMMIT)
    run(receiver if role == 'receiver' else source)
