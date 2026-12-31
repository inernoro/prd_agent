"""Isolated synthetic recovery. The forensic database is never used for MAP login."""
from pathlib import Path
import secrets
import subprocess

from pymongo import MongoClient

from runtime import children, mark, start, until


def clean_database(archive, process, manifest):
    import journey
    assert archive.name == 'map_account_drill' and archive.client.address == ('127.0.0.1', 27017)
    assert manifest['actor'] == 'user1' and manifest['target'] == 'user2'
    assert {u['_id'] for u in archive.users.find({}, {'_id':1})} == {'user1', 'user2'}
    journey.check_policy(archive, 'user2')
    # Only these synthetic business fields have a trusted reference in this fixture.
    allowed = ('_id','Username','DisplayName','Role','Status','CreatedAt','UserType','PermAllow',
               'PermDeny','SystemRoleKey','AccountRevision','Removal')
    member = archive.users.find_one({'_id':'user2'}, {k:1 for k in allowed})
    assert member['Role'] in (2, 'QA') and member['Status'] in (1, 'Disabled')
    assert member['Username'] == journey.TARGET and member['DisplayName'] == '合成乙'
    assert member['Removal']['PriorStatus'] in (0,'Active')
    assert member['Removal']['OperationId'] == member['AccountRevision'] == manifest['operation']
    assert 'PasswordHash' not in member
    group = archive.groups.find_one({'_id':journey.PROJECT})
    assert set(group) == {'_id','GroupName','OwnerId','DrillRevision'}
    assert group['OwnerId']=='user2' and group['GroupName']=='Later'
    link = archive.groupmembers.find_one({'_id':'membership'})
    assert link == {'_id':'membership','UserId':'user2','GroupId':journey.PROJECT}
    files = archive.drill_files.find_one({'_id':'drill/brief.txt'})
    log = archive.log_archive_batches.find_one({'_id':'drill-cold'})
    assert set(files) == {'_id','project','sha256'} and set(log) == {'_id','path','sha256'}

    # Shut down the quarantine mongod. The new service starts on an empty data directory.
    archive.client.close()
    process.terminate()
    assert process.wait(timeout=60) == 0
    children.remove(process)
    Path('/tmp/clean').mkdir()
    start('mongod','--bind_ip','127.0.0.1','--dbpath','/tmp/clean','--wiredTigerCacheSizeGB','0.25')
    clean = MongoClient('mongodb://127.0.0.1:27017',serverSelectionTimeoutMS=2000)[archive.name]
    until(lambda: clean.command('ping')['ok'])
    assert not clean.list_collection_names()
    clean.users.insert_one(member)
    clean.groups.insert_one(group)
    clean.groupmembers.insert_one(link)
    clean.drill_files.insert_one(files)
    clean.log_archive_batches.insert_one(log)
    # Only the migration verified above, never the archived global configuration or role table.
    clean.appsettings.insert_one({'_id':'global','CompletedOneTimeMigrations':[journey.MIGRATION]})
    assert clean.users.count_documents({}) == 1 and not clean.users.find_one({'_id':'user1'})
    mark('quarantine-offline', archivedAdminImported=False, importedSessions=0, importedPasswords=0)
    return clean


def reserve_ids():
    # A fresh Redis has no ID allocator state. Never give the new operator a historical actor ID.
    def redis(*args):
        return subprocess.check_output(['redis-cli','-h','127.0.0.1','--raw',*args],
                                       stderr=subprocess.DEVNULL,timeout=3).strip()
    until(lambda: redis('PING') == b'PONG')
    assert redis('SETNX','prd_agent:id_seq:user','2') == b'1'


def enroll_member(page, admin, target):
    import journey
    assert target == 'user2' and journey.ACTOR == 'drill_recovery'
    mark('new-member-enrollment')
    temporary = 'Aa!6'+secrets.token_hex(24)
    journey.api(page, 'users/user2/password', admin, dict(password=temporary), method='PUT')
    first = journey.api(page, 'v1/auth/login', data=dict(username=journey.TARGET, password=temporary,
                                                        clientType='admin'))
    assert first['user']['userId'] == target and first['mustResetPassword']
    new = journey.PASS[journey.TARGET]
    journey.api(page,'v1/auth/reset-password', first['accessToken'],
                dict(userId=target,newPassword=new,confirmPassword=new))
    mark('member-reenrolled', freshEnrollment=True)
