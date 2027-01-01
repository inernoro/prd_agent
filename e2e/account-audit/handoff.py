"""Isolated GitHub-hosted transfer. Neither MAP instance receives runner credentials."""
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import zipfile

from containers import docker, wait

assert __debug__ and os.environ['GITHUB_ACTIONS'] == 'true'
assert os.environ['DRILL_RUNNER'] == 'github-hosted' and os.environ['GITHUB_REPOSITORY'] == 'inernoro/prd_agent'
commit = os.environ['GITHUB_SHA']
ticket = os.environ['GITHUB_RUN_ID'] + '-' + os.environ['GITHUB_RUN_ATTEMPT']
container = 'map-source-' + ticket
proof = Path('retirement.json')
custody = os.environ['GITHUB_REF'] == 'refs/heads/codex/map-recovery-custody'
run_id, attempt = ticket.split('-')
assert run_id.isdigit() and attempt.isdigit() and re.fullmatch('[a-f0-9]{40}', commit)
repo = 'repos/inernoro/prd_agent/actions/'
current = repo+'runs/'+run_id
receiver = 'map-receiver-'+ticket


def query(path):
    return subprocess.check_output(['gh','api',path], timeout=40, stderr=subprocess.DEVNULL)


def artifact(name, filename):
    # An artifact is admitted only for this run, attempt, revision and single expected member.
    assert custody and (name,filename) in {('key','key.txt'),('ack','ack.txt'),('shipment','sealed.bin')}
    for _ in range(160):
        try:
            items = json.loads(query(current+'/artifacts'))['artifacts']
            matches = [a for a in items if a['name']=='custody-'+name+'-'+attempt]
            if matches:
                item, = matches
                assert not item['expired'] and 0 < item['size_in_bytes'] < 1048576
                assert str(item['workflow_run']['id']) == run_id and item['workflow_run']['head_sha']==commit
                raw = query(repo+'artifacts/'+str(int(item['id']))+'/zip')
                assert item['digest']=='sha256:'+hashlib.sha256(raw).hexdigest()
                with zipfile.ZipFile(io.BytesIO(raw)) as z:
                    assert z.namelist()==[filename] and 0 < z.getinfo(filename).file_size < 720000
                    return z.read(filename)
        except (subprocess.CalledProcessError,subprocess.TimeoutExpired):
            print('Waiting for current-run artifact metadata or transfer',flush=True)
        time.sleep(4)
    raise TimeoutError('missing '+name+' in this attempt')


def receive_signal(kind, stage):
    event = wait(receiver,stage)
    assert event['ticket']==ticket and event['commit']==commit and event['role']=='receiver'
    assert event['versionDeletion']==event['conditionalOverwrite']=='denied'
    value = docker('exec',receiver,'cat','/tmp/handoff/'+('public' if kind=='key' else 'ack'))
    if kind=='key':
        assert len(value)==908 and hashlib.sha256(bytes.fromhex(value)).hexdigest()==event['publicHash']
    else:
        assert len(value)==192 and value[-64:]==event['receiptDigest']
    Path(kind+'.txt').write_text(value)


def open_receiver():
    env = {'DRILL_ROLE':'receiver','DRILL_TICKET':ticket,'DRILL_CUSTODY':'isolated'}
    docker('run','--detach','--name',receiver,'--network=none','--shm-size=512m',
           *(item for k in env for item in ('-e',k)),'map-drill:site',env=env)
    receive_signal('key','custody-ready')


def accept():
    blob = artifact('shipment','sealed.bin')
    path = Path('transit')
    path.write_bytes(base64.b64encode(blob))
    docker('cp',str(path),receiver+':/tmp/handoff/transit')
    path.unlink()
    docker('exec',receiver,'mv','/tmp/handoff/transit','/tmp/handoff/shipment')
    receive_signal('ack','independent-copy-locked')


def wait_recovery():
    # Bound inactivity, not the entire recovery and subsequent browser exercise.
    # The hosted job's separate timeout still bounds total run time.
    observed = 0
    since = time.monotonic()
    while time.monotonic() - since < 360:
        events = [json.loads(s[10:]) for s in docker('logs',receiver).splitlines() if s.startswith('MAP-DRILL ')]
        if len(events) > observed:
            observed, since = len(events), time.monotonic()
            event = events[-1]
            assert event['ticket']==ticket and event['commit']==commit and event['role']=='receiver'
            print('Receiver progress', event['stage'], flush=True)
            if event['stage']=='failed':
                raise RuntimeError('receiver failed at '+event['failedAt'])
            if event['stage']=='host-recovered':
                return event
        if docker('inspect','--format','{{.State.Running}}',receiver) != 'true':
            raise RuntimeError('receiver stopped')
        time.sleep(2)
    raise TimeoutError('no recovery progress for six minutes')


def restore():
    # No post-cut source receipt or selection hints enter the restoration. Only the
    # control plane's completion status releases this gate, even if source logs are lost.
    for _ in range(180):
        try:
            jobs = json.loads(query(current+'/attempts/'+attempt+'/jobs'))['jobs']
            source, = [j for j in jobs if j['name']=='custody-source']
            if source['status']=='completed':
                assert source['conclusion']=='success' and source['head_sha']==commit
                break
        except (subprocess.CalledProcessError,subprocess.TimeoutExpired):
            print('Source job completion has not been confirmed',flush=True)
        time.sleep(3)
    else:
        raise TimeoutError('source retirement not established')
    docker('exec',receiver,'sh','-c','printf restore > /tmp/handoff/go && mv /tmp/handoff/go /tmp/handoff/retired')
    record = wait_recovery()
    assert record['commit']==commit and record['ticket']==ticket and record['role']=='receiver'
    assert record['targetHost']==hashlib.sha256(Path('/proc/sys/kernel/random/boot_id').read_bytes()).hexdigest()
    assert record['source']!=record['targetHost'] and record['protectedPrefixVerified']
    assert record['signatureVerified'] and record['sourceInputsAfterSeal']==0 and not record['oldOperatorActed']
    record.update(sourceJob=source['id'],sourceJobCompleted=source['completed_at'])
    Path('receiver.json').write_text(json.dumps(record,indent=2))
    print('MAP-RECOVERED', json.dumps(record))


def collect():
    out = Path('evidence')
    out.mkdir()
    if os.environ['DRILL_SITE_ROLE']=='source':
        if proof.exists():
            proof.rename(out/proof.name)
        return
    for name in ('key.txt','ack.txt','receiver.json'):
        path = Path(name)
        if path.exists():
            path.rename(out/name)
    if not docker('ps','-a','--filter','name=^/'+receiver+'$','--format','{{.ID}}'):
        return
    events = [json.loads(s[10:]) for s in docker('logs',receiver).splitlines() if s.startswith('MAP-DRILL ')]
    (out/'timeline.json').write_text(json.dumps(events,indent=2))
    # Fixed screenshot allow-list. No raw logs, DB files, environment or shipment.
    paths = set(docker('exec',receiver,'sh','-c','ls /tmp/screens 2>/dev/null || true').splitlines())
    for image in ('after-replacement','first-restored','view','view-narrow','confirm-removal','trace','restored','interruption'):
        filename = image+'.png'
        if filename in paths:
            docker('cp',receiver+':/tmp/screens/'+filename,str(out/filename))
    assert docker('rm','-f',receiver)==receiver


def public_signal(name):
    # Match only a fixed-width public key or signature. No commands, endpoints or secrets in the channel.
    size = 908 if name == 'key' else 192
    if custody:
        value = artifact(name,name+'.txt').decode('ascii')
        assert re.fullmatch('[0-9a-f]{'+str(size)+'}',value)
        return value
    tag = r'<!-- map-dr1 ' + commit + ' ' + ticket + ' ' + name + r' ([0-9a-f]{' + str(size) + r'}) -->'
    for _ in range(150):
        pr = json.loads(subprocess.check_output(['gh', 'api', 'repos/inernoro/prd_agent/pulls/2856']))
        assert pr['head']['sha'] == commit and pr['state'] == 'open'
        assert pr['head']['repo']['full_name'] == 'inernoro/prd_agent'
        values = re.findall(tag, pr.get('body') or '')
        if values:
            value, = values
            return value
        time.sleep(10)
    raise TimeoutError('no CDS handoff confirmation')


def ship():
    key = public_signal('key')
    env = {'DRILL_ROLE':'source', 'DRILL_TICKET':ticket, 'DRILL_RECIPIENT':key}
    if custody:
        env['DRILL_CUSTODY'] = 'isolated'
    docker('run', '--detach', '--name', container, '--network=none', '--shm-size=512m',
           *(item for k in env for item in ('-e', k)), 'map-drill:site', env=env)
    record = wait(container, 'awaiting-receipt')
    assert record['source'] == hashlib.sha256(Path('/proc/sys/kernel/random/boot_id').read_bytes()).hexdigest()
    assert record['commit'] == commit and record['ticket'] == ticket
    docker('cp', container+':/tmp/handoff/sealed.bin', 'sealed.bin')
    assert record['sealedDigest'] == hashlib.sha256(Path('sealed.bin').read_bytes()).hexdigest()


def retire():
    signature = public_signal('ack')
    docker('exec',container,'sh','-c','printf %s "$1" >/tmp/handoff/tmp && mv /tmp/handoff/tmp /tmp/handoff/ack',
           'sh',signature)
    record = wait(container, 'retiring')
    assert record['receiptDigest'] == signature[-64:] and record['unprotectedWrites'] == 1
    assert docker('rm', '-f', container) == container
    record['removedAtMs'] = time.time_ns() // 1_000_000
    assert not docker('ps', '-a', '--filter', 'name=^/'+container+'$', '--format', '{{.ID}}')
    record.update(stage='source-removed', rpoWindowMs=record['lossAtMs']-record['cut'])
    proof.write_text(json.dumps(record, indent=2))
    print('MAP-RETIRED', json.dumps(record))


if __name__ == '__main__':
    commands = {'ship':ship, 'retire':retire}
    if custody:
        role = os.environ['DRILL_SITE_ROLE']
        assert role in ('source','receiver')
        if role=='receiver':
            commands = {'open':open_receiver, 'accept':accept, 'restore':restore}
        commands['collect'] = collect
    commands[sys.argv[1]]()
