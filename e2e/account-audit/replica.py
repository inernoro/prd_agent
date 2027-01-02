"""Transfer a credential-free subset of the synthetic restore to a different runner."""
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import time

from pymongo import MongoClient


def select_scope(db, manifest, delta):
    # Only the fixed fixture may leave the first runner. Never export the users document,
    # archive, application settings, passwords, sessions, signing keys or encrypted dumps.
    target = manifest['target']
    assert target == 'user2' and re.fullmatch('[a-f0-9]{32}', manifest['operation'])
    member = db.users.find_one({'_id': target}, {'Role':1, 'PermAllow':1})
    assert member['Role'] in (2, 'QA') and member['PermAllow'] == ['access', 'groups.read']
    link = db.groupmembers.find_one({'_id':'membership'}, {'UserId':1, 'GroupId':1})
    assert link == {'_id':'membership', 'UserId':target, 'GroupId':'drill-group'}
    group = db.groups.find_one({'_id':link['GroupId']}, {'OwnerId':1, 'GroupName':1})
    assert group == {'_id':'drill-group', 'OwnerId':target, 'GroupName':'Before'}
    assert delta['group']['OwnerId'] == target and delta['group']['GroupName'] == 'Later'
    return dict(member=member, link=link, group=group, operation=manifest['operation'],
                cut=manifest['cut'], checkpoint=manifest['head'], later=delta['group']['GroupName'])


def replay():
    start = time.monotonic()
    raw = sys.stdin.buffer.read(8192)
    assert hashlib.sha256(raw).hexdigest() == sys.argv[1]
    data = json.loads(raw)
    target, project = data['member']['_id'], data['group']['_id']
    assert data['checkpoint'] > 0 and data['link']['UserId'] == target == data['group']['OwnerId']
    assert data['link']['GroupId'] == project
    Path('/tmp/restore').mkdir()
    process = subprocess.Popen(['mongod', '--bind_ip', '127.0.0.1', '--dbpath', '/tmp/restore',
                                '--wiredTigerCacheSizeGB', '0.25'], stdout=subprocess.DEVNULL)
    try:
        with MongoClient('mongodb://127.0.0.1:27017', serverSelectionTimeoutMS=15000) as client:
            # Quarantine only. This database cannot authenticate users or receive outside traffic.
            db = client.recovery_staging
            assert not db.list_collection_names()
            db.projects.insert_one(data['group'])
            db.memberships.insert_one(data['link'])
            assert db.projects.update_one(data['group'], {'$set':{'GroupName':data['later']}}).modified_count == 1
            db.accounts.insert_one({'_id':'unrelated', 'revision':2})
            assert not db.accounts.find_one({'_id':target})
            for attempt in range(2):
                result = db.accounts.update_one({'_id':target}, {'$setOnInsert':data['member']}, upsert=True)
                assert result.upserted_id == (target if attempt == 0 else None)
            assert db.accounts.find_one({'_id':target}) == data['member']
            assert db.accounts.find_one({'_id':'unrelated'})['revision'] == 2
            assert db.memberships.find_one({'UserId':target})['GroupId'] == project
            assert db.projects.find_one({'OwnerId':target})['GroupName'] == 'Later'
            print(json.dumps(dict(operation=data['operation'], cut=data['cut'], checkpoint=data['checkpoint'],
                                  hostChanged=True, recoveredAccounts=1, laterChangesPreserved=True,
                                  elapsedMs=round(1000*(time.monotonic()-start)))))
    finally:
        process.terminate()
        process.wait(timeout=20)


if __name__ == '__main__':
    replay()
