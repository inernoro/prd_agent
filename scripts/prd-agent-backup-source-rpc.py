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


def stream_snapshot(root, output):
    """Same fixed dump scope as the disk job. Only logs and proofs stay on production."""
    with SOURCE_LOCK.open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        root.mkdir(mode=0o700)
        status = root / 'status'
        status.write_text('streaming\n')
        try:
            records = {}
            deadline = time.monotonic() + STREAM_DUMP_BUDGET
            for label in STREAM_ORDER:
                check_reserve()
                remaining = int(deadline - time.monotonic())
                if remaining <= 0:
                    raise TimeoutError('Shared dump budget exhausted')
                database = label if label in DATABASES else 'prdagent'
                # The archive catalogue must be captured last, after every hot-log pointer.
                selection = [] if label in DATABASES else ['--collection', 'log_archive_batches']
                cmd = ['docker', 'exec', 'prdagent-mongodb', 'nice', '-n', '19', 'ionice', '-c', '3',
                       'timeout', str(remaining), 'mongodump', '--numParallelCollections=1', '--db', database,
                       *selection, '--archive', '--gzip']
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
                        if p.wait() or not total:
                            raise RuntimeError('Incomplete database stream')
                (root / (label + '.completed')).write_text(dt.datetime.now(dt.timezone.utc).isoformat())
                records[label + '.archive.gz'] = {'bytes': total, 'sha256': h.hexdigest()}
                output.write(struct.pack('!I', 0))
                output.flush()
            check_reserve()
            query = ('const out={};for(const name of ' + json.dumps(DATABASES) + '){'
                     'const d=db.getSiblingDB(name);out[name]=d.getCollectionInfos({type:"collection"})'
                     '.map(c=>({name:c.name,indexes:d.getCollection(c.name).getIndexes()}));}'
                     'print(EJSON.stringify(out));')
            indexes = subprocess.check_output(['docker', 'exec', 'prdagent-mongodb', 'mongosh',
                                               '--quiet', '--eval', query], timeout=120)
            if set(json.loads(indexes)) != set(DATABASES):
                raise RuntimeError('Missing index snapshot')
            (root / 'indexes.json').write_bytes(indexes)
            (root / 'stream.json').write_text(json.dumps(records))
            status.write_text('streamed\n')
        except BaseException:
            status.write_text('failed\n')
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
        if result['status'] in ('streaming', 'pending'):
            # Only a process holding the source lock may publish 'streaming'.
            # A killed sender must not leave a permanently busy marker.
            with SOURCE_LOCK.open('a') as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    pass
                else:
                    if not root.exists():
                        result['streamIdle'] = True
                    elif status.is_file() and not status.is_symlink():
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
