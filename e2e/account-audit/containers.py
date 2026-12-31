"""Cloud-only Docker rehearsal before making the two test images available for CDS."""
import base64
import json
import os
from pathlib import Path
import secrets
import subprocess
import time


def credentials():
    # A throwaway TLS issuer scoped to one test network. Nothing written to the worktree.
    bundle = subprocess.check_output(['openssl', 'req', '-newkey', 'rsa:2048', '-nodes',
        '-x509', '-days', '1', '-keyout', '/dev/stdout', '-out', '/dev/stdout',
        '-config', '/dev/stdin'], stderr=subprocess.DEVNULL, input=b"""[req]
prompt = no
distinguished_name = subject
x509_extensions = ext
[subject]
CN = audit-records-prd-agent
[ext]
subjectAltName = DNS:audit-records-prd-agent,IP:127.0.0.1
basicConstraints = critical,CA:TRUE
""")
    private, divider, certificate = bundle.partition(b'-----BEGIN CERTIFICATE-----')
    if not divider or b'PRIVATE KEY' not in private:
        raise ValueError('certificate generation')
    shared = {'DRILL_'+k:secrets.token_hex(32) for k in ('APPEND','READ','BACKUP')}
    shared.update(DRILL_CERT=base64.b64encode(divider+certificate).decode(), DRILL_RUN=secrets.token_hex(8))
    return ({**shared, 'DRILL_PRIVATE': base64.b64encode(private).decode()},
            {**shared, **{'DRILL_'+k:secrets.token_hex(32) for k in ('A','B','CIPHER')}})


def docker(*args, env=None):
    return subprocess.check_output(['docker','--host=unix:///var/run/docker.sock',*args],
        env={'PATH':os.environ['PATH'], **(env or {})}, stderr=subprocess.DEVNULL).decode().strip()


def wait(name, expected):
    last = None
    for _ in range(180):
        data = docker('logs', name)
        records = [json.loads(s[10:]) for s in data.splitlines() if s.startswith('MAP-DRILL ')]
        if records and records[-1] != last:
            last = records[-1]
            print(last, flush=True)
            if last['stage'] == expected:
                return last
            if last['stage'] == 'failed':
                raise RuntimeError('remote journey failed')
        if docker('inspect','--format','{{.State.Running}}',name) != 'true':
            raise RuntimeError('remote container exited')
        time.sleep(2)
    raise TimeoutError('remote journey timeout')


def main():
    if os.environ.get('GITHUB_ACTIONS') != 'true' or os.environ.get('DRILL_RUNNER') != 'github-hosted':
        raise RuntimeError('Only GitHub-hosted runners are supported')
    records, app = credentials()
    if os.environ.get('DRILL_RELAY') == '1':
        records['DRILL_RELAY'] = app['DRILL_RELAY'] = '1'
    net = 'drill-' + records['DRILL_RUN']
    docker('network','create','--internal',net)
    launched = []
    def launch(role, env):
        name = net+'-'+role
        docker('run','--detach','--name',name,'--network',net,'--network-alias','audit-'+role+'-prd-agent',
               '--shm-size=512m', *(item for k in env for item in ('-e', k)), 'map-drill:'+role,env=env)
        launched.append(name)
        return name
    def exercise(phase, expected):
        name = launch('journey', {**app, 'DRILL_PHASE':phase})
        try:
            return wait(name, expected)
        finally:
            out = Path('proof') / phase
            out.mkdir(parents=True)
            docker('cp',name+':/tmp/screens/.',str(out))
    try:
        service = launch('records',records)
        wait(service,'ready')
        first = exercise('initial','sealed')
        if records.get('DRILL_RELAY'):
            assert first['resumedEvent'] and first['batchResults'] == ['self','pending','notAttempted']
            assert first['oldPid'] != first['newPid'] and first['witnessedRetries'] == 1
            observed = [json.loads(s[10:]) for s in docker('logs',service).splitlines() if s.startswith('MAP-DRILL ')]
            accepted, = [s for s in observed if s['stage']=='acknowledgement-withheld']
            replay, = [s for s in observed if s['stage']=='same-event-replayed']
            assert first['pendingEvent']==first['resumedEvent']==accepted['delayedEvent']==replay['delayedEvent']
            assert accepted['acknowledgedPair']==replay['repeatedPair']>0
            first.update(originalSequence=accepted['acknowledgedPair'], replaySequence=replay['repeatedPair'])
            print('MAP-PROOF', json.dumps(dict(operation=first['batchOperation'], event=first['resumedEvent'],
                  initial=first['originalSequence'], repeated=first['replaySequence'], workerAttempts=1)))
        docker('rm','-f', launched[-1])
        first['sourceRemovedAt'] = int(time.time()*1000)
        first['protectedCutAgeMs'] = first['sourceRemovedAt'] - first['cut']
        launched.pop()
        second = exercise('restore','verified')
        assert first['worker'] == second['previousWorker'] != second['worker']
        assert first['operation'] == second['originalOperation'] != second['operation']
        assert first['originalEvent'] == second['originalEvent']
        assert first['checkpoint'] < second['checkpoint'] and second['gaps']==0
        if records.get('DRILL_RELAY'):
            assert all(first[k] == second[k] for k in ('resumedEvent','batchOperation','job','retry','receipt'))
            old, new = (json.loads((Path('proof') / phase / 'resumed-events.json').read_text())
                        for phase in ('initial', 'restore'))
            assert old['events'] and old['events'] == new['events'] and not old['gaps'] and not new['gaps']
            assert new['head'] > old['head']
            print('MAP-PROOF', json.dumps(dict(recoveredOperation=second['batchOperation'],
                  matchingEvents=len(old['events']), before=old['head'], after=new['head'])))
        Path('proof/result.json').write_text(json.dumps([first,second],indent=2))
    finally:
        if launched:
            for message in docker('logs', launched[0]).splitlines()[-12:]:
                if message.startswith('Receiver failure '):
                    print(message[:100])
        if launched:
            docker('rm','-f',*launched)
        docker('network','rm',net)


if __name__ == '__main__':
    main()
