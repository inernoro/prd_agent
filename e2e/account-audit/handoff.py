"""GitHub hosted source. The PR only carries public keys and signed receipts for this run."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

from containers import docker, wait

assert __debug__ and os.environ['GITHUB_ACTIONS'] == 'true'
assert os.environ['DRILL_RUNNER'] == 'github-hosted' and os.environ['GITHUB_REPOSITORY'] == 'inernoro/prd_agent'
commit = os.environ['GITHUB_SHA']
ticket = os.environ['GITHUB_RUN_ID'] + '-' + os.environ['GITHUB_RUN_ATTEMPT']
container = 'map-source-' + ticket
proof = Path('retirement.json')
custody = os.environ['GITHUB_REF'] == 'refs/heads/codex/map-recovery-custody'


def public_signal(name):
    # Match only a fixed-width public key or signature. No commands, endpoints or secrets in the channel.
    size = 908 if name == 'key' else 192
    tag = r'<!-- map-dr1 ' + commit + ' ' + ticket + ' ' + name + r' ([0-9a-f]{' + str(size) + r'}) -->'
    for _ in range(150):
        if custody:
            result = subprocess.check_output(['gh', 'api', 'repos/inernoro/prd_agent/pulls?state=open&'
                'base=codex%2Fmap-account-delivery&head=inernoro%3Acodex%2Fmap-recovery-custody'])
            matches = json.loads(result)
            if not matches:
                time.sleep(10)
                continue
            pr, = matches
            assert pr['head']['ref'] == 'codex/map-recovery-custody'
        else:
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
    {'ship':ship, 'retire':retire}[sys.argv[1]]()
