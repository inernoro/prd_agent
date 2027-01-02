#!/usr/bin/env python3
"""Forced-command SSH endpoint: only the private three-database backup spool."""
import datetime as dt
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import runpy
import shlex
import shutil
import struct
import subprocess
import sys
import syslog
import time

BASE = Path('/var/lib/prd-agent/business-backups')
TOOLS = Path('/usr/local/lib/prd-agent-business-backup')
DATABASES = ('prdagent', 'llm_gateway', 'admin')
STREAM_ORDER = (*DATABASES, 'log-archive-index')
SOURCE_LOCK = Path('/run/lock/prd-agent-business-backup.lock')
RESERVE = 10 * 1024**3
# One 12 h request on the receiver. Leave time for SSH, the final index
# snapshot (120 s) and the trailer, regardless of the number of databases.
STREAM_DUMP_BUDGET = 12 * 3600 - 300
FILES = {'indexes.json'} | {db + suffix for db in DATABASES for suffix in
    ('.archive.gz', '.archive.gz.sha256', '.dump.log', '.started', '.completed')}
FILES |= {'log-archive-index' + suffix for suffix in
          ('.archive.gz', '.archive.gz.sha256', '.dump.log', '.started', '.completed')}
CONFIGS = {'environment.snapshot', 'compose.snapshot.yml', 'logging-overlay.snapshot.yml', 'api-environment.snapshot.json'}


def configuration_command(name):
    if name == 'logging-overlay.snapshot.yml':
        return ['cat', '/etc/prd-agent/compose.logging.yml']
    if name == 'api-environment.snapshot.json':
        return ['docker', 'inspect', 'prdagent-api', '--format', '{{json .Config.Env}}']
    config = json.loads(Path('/etc/prd-agent/backup-source.json').read_text())
    repository = Path(config['repository'])
    if not repository.is_absolute() or repository.is_symlink():
        raise ValueError('Backup repository must be an explicit physical directory')
    repository = repository.resolve(strict=True)
    actual = subprocess.check_output(['git', '-C', str(repository), 'rev-parse', '--show-toplevel'],
                                     text=True, timeout=15).strip()
    if actual != str(repository):
        raise ValueError('Backup repository identity mismatch')
    filename = '.env' if name == 'environment.snapshot' else 'docker-compose.yml'
    path = repository / filename
    if not path.is_file() or path.is_symlink():
        raise ValueError('Backup configuration must be a regular repository file')
    return ['cat', str(path)]


def parse(command):
    args = shlex.split(command)
    if len(args) == 2 and args[0] == 'config' and args[1] in CONFIGS:
        return args
    if len(args) not in (2, 4) or args[0] not in ('start', 'stream', 'status', 'read', 'receipt'):
        raise ValueError('Unsupported backup operation')
    if not re.fullmatch(r'[0-9]{8}T[0-9]{6}Z', args[1]):
        raise ValueError('Invalid backup identity')
    dt.datetime.strptime(args[1], '%Y%m%dT%H%M%SZ')
    if args[0] == 'read':
        if len(args) != 4 or args[2] not in FILES or not re.fullmatch(r'[0-9]{1,13}', args[3]):
            raise ValueError('Invalid backup file or offset')
    elif len(args) != 2:
        raise ValueError('Unexpected arguments')
    return args


def folder(stamp):
    path = BASE / stamp
    if BASE.is_symlink() or path.is_symlink() or path.resolve().parent != BASE.resolve():
        raise ValueError('Unsafe backup directory')
    return path


def check_reserve():
    if shutil.disk_usage(BASE).free < RESERVE + 16 * 1024**2:
        raise RuntimeError('Insufficient production headroom')


# Run next to the exporter, not in the pipe reader: a slow offsite connection
# can block stdout indefinitely. The outer timeout stays live while the
# guard stops only its own direct child (nice and ionice both exec the dump).
MEMORY_WATCH = r"""
set -eu
export LC_ALL=C
psi=0
headroom() {
    (( available >= $1 * 1024 && available + swap >= $2 * 1024 ))
}
check_memory() {
    local key value unit rest avg pressure=''
    available=''
    swap=''
    while read -r key value unit rest; do
        case "$key $unit" in
            "MemAvailable: kB") available=$value ;;
            "SwapFree: kB") swap=$value ;;
        esac
    done < /proc/meminfo || return 1
    while read -r key avg rest; do
        if [[ $key == full && $avg == avg10=* ]]; then pressure=${avg#avg10=}; fi
    done < /proc/pressure/memory || return 1
    [[ $available =~ ^[0-9]+$ && $swap =~ ^[0-9]+$ && $pressure =~ ^[0-9]+([.][0-9]+)?$ ]] || return 1
    # Swap is extra insurance. It cannot substitute for physical memory.
    headroom "$1" "$2" || return 1
    psi=$((10#${pressure%%.*}))
    if (( psi >= 2 )); then return 2; fi
    return 0
}
if [[ $0 == backup-handoff ]]; then
    # No exporter is running here. Keep the runtime floors even while
    # waiting, then require full admission headroom and a quiet 10 seconds.
    stable=0
    for ((sample=0; sample<30; sample++)); do
        result=0
        check_memory 256 768 || result=$?
        if (( result != 0 && result != 2 )); then exit 75; fi
        if (( sample > 0 && psi < 1 )) && headroom 384 1280; then
            stable=$((stable + 1))
            if (( stable == 5 )); then exit 0; fi
        else
            stable=0
        fi
        sleep 2 || exit 75
    done
    exit 75
fi
if ! check_memory 384 1280; then
    echo 'memory-guard: admission refused' >&2
    exit 75
fi
if (( $# == 0 )); then exit 0; fi
abort_export() {
    echo 'memory-guard: stopping this export' >&2
    exit 75
}
paused=0
stable=0
"$@" </dev/null &
child=$!
# On a hard limit or interruption, never resume a stopped exporter just to
# terminate it. Only this disposable read-only process can be signalled here.
trap 'kill -KILL "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true' EXIT
trap 'exit 75' HUP INT TERM
while kill -0 "$child" 2>/dev/null; do
    sleep 2 || abort_export
    kill -0 "$child" 2>/dev/null || break
    result=0
    check_memory 256 768 || result=$?
    if (( result != 0 && result != 2 )); then abort_export; fi
    if (( paused == 0 && result == 2 )); then
        kill -STOP "$child" 2>/dev/null || abort_export
        echo 'memory-guard: paused this export' >&2
        paused=1
        deadline=$((SECONDS + 60))
        stable=0
    elif (( paused )); then
        if (( SECONDS >= deadline )); then abort_export; fi
        # Five consecutive two-second samples below 1%. A rebound resets
        # the streak but never extends the pause or the overall dump budget.
        if (( psi < 1 )); then stable=$((stable + 1)); else stable=0; fi
        if (( stable >= 5 )); then
            kill -CONT "$child" 2>/dev/null || abort_export
            echo 'memory-guard: resumed this export' >&2
            paused=0
        fi
    fi
done
trap - EXIT
wait "$child"
"""


def guarded_command(command, *, handoff=False):
    return ['bash', '-c', MEMORY_WATCH, 'backup-handoff' if handoff else 'backup-guard', *command]


def timed_export(command, seconds):
    # GNU timeout normally sends CONT to the entire group on expiry. Signal
    # the guard alone, and kill the exporter even if the guard itself dies.
    return ['timeout', '--foreground', '--kill-after=5s', str(seconds),
            *guarded_command(['setpriv', '--pdeathsig', 'KILL', '--', *command])]


def require_memory():
    if subprocess.run(guarded_command([]), stdin=subprocess.DEVNULL, timeout=5).returncode:
        raise MemoryError('Backup admission refused')


def wait_for_stage(deadline, label):
    # Charge the wait to this stream, including the last index handoff.
    check_reserve()
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError('Shared dump budget exhausted')
    try:
        result = subprocess.run(guarded_command([], handoff=True), stdin=subprocess.DEVNULL,
                                timeout=min(60, remaining))
    except subprocess.TimeoutExpired as exc:
        if remaining <= 60:
            raise TimeoutError('Shared dump budget exhausted') from exc
        raise MemoryError('Backup handoff timed out') from exc
    if result.returncode:
        raise MemoryError('Backup handoff refused')
    check_reserve()
    if time.monotonic() >= deadline:
        raise TimeoutError('Shared dump budget exhausted')
    syslog.syslog(syslog.LOG_INFO, f'prd-agent backup admission stable before {label}')


def stream_snapshot(root, output):
    """Same fixed dump scope as the disk job. Only logs and proofs stay on production."""
    with SOURCE_LOCK.open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        root.mkdir(mode=0o700)
        status = root / 'status'
        status.write_text('streaming\n')
        try:
            require_memory()
            records = {}
            deadline = time.monotonic() + STREAM_DUMP_BUDGET
            for label in STREAM_ORDER:
                if records:
                    wait_for_stage(deadline, label)
                else:
                    check_reserve()
                remaining = int(deadline - time.monotonic())
                if remaining <= 0:
                    raise TimeoutError('Shared dump budget exhausted')
                database = label if label in DATABASES else 'prdagent'
                # The archive catalogue must be captured last, after every hot-log pointer.
                selection = [] if label in DATABASES else ['--collection', 'log_archive_batches']
                dump = ['nice', '-n', '19', 'ionice', '-c', '3', 'mongodump',
                        '--numParallelCollections=1', '--db', database, *selection, '--archive', '--gzip']
                cmd = ['docker', 'exec', 'prdagent-mongodb', *timed_export(dump, remaining)]
                (root / (label + '.started')).write_text(dt.datetime.now(dt.timezone.utc).isoformat())
                h, total = hashlib.sha256(), 0
                with (root / (label + '.dump.log')).open('xb') as log:
                    with subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=log) as p:
                        while block := p.stdout.read(256 * 1024):
                            check_reserve()
                            h.update(block)
                            total += len(block)
                            output.write(struct.pack('!I', len(block)))
                            output.write(block)
                        code = p.wait()
                        if code == 75:
                            raise MemoryError('Memory guard stopped backup')
                        if code or not total:
                            raise RuntimeError('Incomplete database stream')
                (root / (label + '.completed')).write_text(dt.datetime.now(dt.timezone.utc).isoformat())
                records[label + '.archive.gz'] = {'bytes': total, 'sha256': h.hexdigest()}
                output.write(struct.pack('!I', 0))
                output.flush()
            wait_for_stage(deadline, 'indexes')
            query = ('const out={};for(const name of ' + json.dumps(DATABASES) + '){'
                     'const d=db.getSiblingDB(name);out[name]=d.getCollectionInfos({type:"collection"})'
                     '.map(c=>({name:c.name,indexes:d.getCollection(c.name).getIndexes()}));}'
                     'print(EJSON.stringify(out));')
            # The container rechecks admission at exec, just like each dump.
            index_cmd = timed_export(['mongosh', '--quiet', '--eval', query], 120)
            try:
                indexes = subprocess.check_output(['docker', 'exec', 'prdagent-mongodb', *index_cmd],
                                                  stdin=subprocess.DEVNULL, timeout=120)
            except subprocess.CalledProcessError as exc:
                if exc.returncode == 75:
                    raise MemoryError('Memory guard stopped index snapshot') from exc
                raise
            check_reserve()
            if set(json.loads(indexes)) != set(DATABASES):
                raise RuntimeError('Missing index snapshot')
            (root / 'indexes.json').write_bytes(indexes)
            (root / 'stream.json').write_text(json.dumps(records))
            status.write_text('streamed\n')
        except BaseException as exc:
            status.write_text('failed\n')
            reason = 'memory-guard' if isinstance(exc, MemoryError) else type(exc).__name__
            (root / 'failure').write_text(reason + '\n')
            syslog.syslog(syslog.LOG_ERR, f'prd-agent backup {root.name} failed: {reason}; no restore receipt')
            raise


def stream_receipt(root, receipt):
    # No archive files are staged here. Compare with hashes recorded independently
    # at the source, without invoking the disk spool's old-copy pruning routine.
    expected = json.loads((root / 'stream.json').read_text())
    rows = receipt['archives'] + [receipt['archiveMetadataSupplement']]
    files = {r['file']: {'sha256': r['sha256'], 'bytes': r['bytes']} for r in rows}
    if ((root / 'status').read_text().strip() != 'streamed'
            or set(expected) != {name + '.archive.gz' for name in STREAM_ORDER}
            or len(rows) != len(expected) or files != expected
            or receipt.get('restoreStatus') != 'passed' or not all(r.get('gzipVerified') is True for r in rows)
            or receipt.get('coldArchiveReferencesVerified') is not True
            or not re.fullmatch(r'[a-f0-9]{64}', receipt.get('restoreReportSha256', ''))):
        raise ValueError('Incomplete streamed restore proof')
    with SOURCE_LOCK.open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        path = root / 'offsite-restored.json'
        if path.exists():
            if json.loads(path.read_text()) != receipt:
                raise ValueError('Receipt already recorded')
        else:
            tmp = path.with_suffix('.tmp')
            tmp.write_text(json.dumps(receipt))
            tmp.replace(path)
    print(json.dumps({'receiptStored': True, 'prunedSourceCopies': []}))


def main():
    os.umask(0o077)
    args = parse(os.environ.get('SSH_ORIGINAL_COMMAND', ''))
    op = args[0]
    if op == 'config':
        subprocess.run(configuration_command(args[1]), check=True)
        return
    root = folder(args[1])
    if op in ('start', 'stream'):
        instant = dt.datetime.strptime(args[1], '%Y%m%dT%H%M%SZ').replace(tzinfo=dt.timezone.utc)
        if abs((dt.datetime.now(dt.timezone.utc) - instant).total_seconds()) > 86400:
            raise ValueError('New backup identity must be current')
        if root.exists():
            raise ValueError('Backup identity already exists; inspect status before retry')
        if op == 'stream':
            stream_snapshot(root, sys.stdout.buffer)
            return
        subprocess.run(['systemd-run', '--unit=prd-agent-business-backup-' + args[1],
            '--property=Nice=19', '--property=IOSchedulingClass=idle',
            '/usr/local/sbin/prd-agent-business-backup-source', args[1]], check=True,
            stdout=subprocess.DEVNULL)
        print(json.dumps({'accepted': True, 'sourceDirectory': str(root)}))
    elif op == 'status':
        result = {'status': 'pending', 'files': {}}
        status = root / 'status'
        if status.is_file() and not status.is_symlink():
            result['status'] = status.read_text().strip()
        if result['status'] == 'pending':
            # Never contend with a queued disk job's nonblocking startup lock.
            result['sourceAbsent'] = not root.exists()
        elif result['status'] == 'streaming':
            # Only a process holding the source lock may publish 'streaming'.
            # A killed sender must not leave a permanently busy marker.
            with SOURCE_LOCK.open('a') as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    pass
                else:
                    value = status.read_text().strip()
                    result['status'] = 'failed' if value == 'streaming' else value
        if result['status'] == 'streamed':
            result['stream'] = json.loads((root / 'stream.json').read_text())
        for name in FILES:
            path = root / name
            if path.is_file() and not path.is_symlink():
                result['files'][name] = {'bytes': path.stat().st_size}
                if name.endswith('.archive.gz'):
                    checksum = root / (name + '.sha256')
                    if checksum.is_file() and not checksum.is_symlink():
                        value = checksum.read_text().split()[0]
                        if not re.fullmatch(r'[a-f0-9]{64}', value):
                            raise ValueError('Invalid published checksum')
                        result['files'][name]['sha256'] = value
        print(json.dumps(result))
    elif op == 'read':
        path = root / args[2]
        if path.is_symlink() or not path.is_file() or path.resolve().parent != root.resolve():
            raise ValueError('Backup file unavailable')
        if args[2].endswith('.archive.gz') and not (root / (args[2] + '.sha256')).is_file():
            raise ValueError('Archive is not complete')
        with path.open('rb') as stream:
            offset = int(args[3])
            if offset > path.stat().st_size:
                raise ValueError('Offset exceeds file size')
            stream.seek(offset)
            while block := stream.read(1024 * 1024):
                sys.stdout.buffer.write(block)
    else:
        data = sys.stdin.buffer.read(4 * 1024 * 1024 + 1)
        if len(data) > 4 * 1024 * 1024:
            raise ValueError('Receipt exceeds limit')
        receipt = json.loads(data)
        if receipt.get('sourceDirectory') != str(root):
            raise ValueError('Receipt identity mismatch')
        if (root / 'stream.json').is_file():
            stream_receipt(root, receipt)
            return
        supplement = receipt.get('archiveMetadataSupplement', {})
        name = 'log-archive-index.archive.gz'
        path = root / name
        checksum = root / (name + '.sha256')
        if (supplement.get('file') != name or path.is_symlink() or checksum.is_symlink()
                or supplement.get('bytes') != path.stat().st_size
                or supplement.get('sha256') != checksum.read_text().split()[0]):
            raise ValueError('Archive-directory receipt mismatch')
        # Reuse the existing guarded, checksum-verified source-spool retention.
        code = runpy.run_path(str(TOOLS / 'prd-agent-business-backup.py'))['SOURCE_RECEIPT_SCRIPT']
        sys.stdin = io.StringIO(data.decode())
        exec(compile(code, '<verified-source-receipt>', 'exec'), {})


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print('Backup source request rejected: ' + type(error).__name__, file=sys.stderr)
        sys.exit(1)
