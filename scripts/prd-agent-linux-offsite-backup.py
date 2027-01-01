#!/usr/bin/env python3
"""Daily offsite backup and real isolated restore using a restricted SSH endpoint."""
import argparse
import datetime as dt
import fcntl
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import socket
import struct
import subprocess
import sys
import time

DATABASES = ('prdagent', 'llm_gateway', 'admin')
STREAM_ORDER = (*DATABASES, 'log-archive-index')


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def write_json(path, value):
    temporary = path.with_name(path.name + '.tmp')
    temporary.write_text(json.dumps(value, indent=2) + '\n')
    temporary.chmod(0o600)
    temporary.replace(path)


def inspect_active(active, host, status):
    """Never replay an uncertain start. Retain terminal failures for diagnosis."""
    if not active.exists():
        return None
    current = json.loads(active.read_text())
    stamp = current['stamp']
    if current['sourceHost'] != host or not re.fullmatch(r'[0-9]{8}T[0-9]{6}Z', stamp):
        raise ValueError('Invalid active backup identity')
    source = status(stamp)
    state = source['status']
    # A stream is synchronous under the client's exclusive backup lock.
    # Allow for a lost handshake, but never treat a queued disk job this way.
    started = dt.datetime.strptime(stamp, '%Y%m%dT%H%M%SZ').replace(tzinfo=dt.timezone.utc)
    age = dt.datetime.now(dt.timezone.utc) - started
    idle_stream = (current.get('stream') and state == 'pending' and source.get('sourceAbsent') is True
                   and age > dt.timedelta(minutes=5))
    expired = state == 'pending' and age > dt.timedelta(days=1)
    if state == 'failed' or expired or idle_stream or (current.get('stream') and state == 'streamed'):
        # A stream cannot be resumed at an arbitrary offset. Its files and all
        # evidence survive this rotation, including any unacknowledged receipt.
        target = active.with_name('retired-' + stamp + '.json')
        if target.exists():
            raise RuntimeError('Retired marker already exists')
        active.rename(target)
        print('Retired prior attempt: ' + stamp + ' source=' + state, file=sys.stderr, flush=True)
        return None
    if current.get('stream') or state not in ('running', 'completed'):
        raise RuntimeError('Active operation unresolved; inspect source before retry')
    return stamp


def receive_stream(stream, backup, reserve):
    """A zero-length frame ends one archive. Require all four and clean EOF."""
    rows = {}
    for label in STREAM_ORDER:
        name = label + '.archive.gz'
        print('Receiving backup: ' + label, flush=True)
        with (backup / (name + '.partial')).open('xb') as output:
            while True:
                header = stream.read(4)
                if len(header) != 4:
                    raise EOFError('Truncated backup header')
                size, = struct.unpack('!I', header)
                if not size:
                    break
                if size > 256 * 1024 or shutil.disk_usage(backup).free < reserve + size:
                    raise RuntimeError('Invalid frame or offsite reserve would be exceeded')
                block = stream.read(size)
                if len(block) != size:
                    raise EOFError('Truncated backup body')
                output.write(block)
            output.flush()
            os.fsync(output.fileno())
            if not output.tell():
                raise RuntimeError('Empty archive')
            rows[name] = output.tell()
    if stream.read(1):
        raise RuntimeError('Unexpected bytes after last archive')
    return rows


def check_stream(backup, state, sizes):
    expected = state.get('stream', {})
    if state.get('status') != 'streamed' or set(expected) != set(sizes):
        raise ValueError('Incomplete source snapshot')
    for name, size in sizes.items():
        partial = backup / (name + '.partial')
        if expected[name] != {'bytes': size, 'sha256': digest(partial)}:
            raise ValueError('Stream differs from source')
        with gzip.open(partial, 'rb') as stream:
            while stream.read(4 * 1024 * 1024):
                pass
        partial.replace(backup / name)
    return expected


def receive_spooled(database, backup, stamp, reserve, status, rpc):
    name = database + '.archive.gz'
    print('Waiting for complete source archive: ' + database, flush=True)
    deadline = time.monotonic() + 8 * 3600
    while True:
        state = status(stamp)
        row = state['files'].get(name, {})
        if row.get('sha256'):
            break
        if state['status'] == 'failed' or time.monotonic() > deadline:
            raise RuntimeError('Source backup failed or timed out')
        time.sleep(15)

    partial = backup / (name + '.partial')
    offset = partial.stat().st_size if partial.exists() else 0
    if offset > row['bytes']:
        raise RuntimeError('Partial backup is larger than source; retain for inspection')
    remaining = row['bytes'] - offset
    if remaining:
        if shutil.disk_usage(backup).free < remaining + reserve:
            raise RuntimeError('Offsite reserve would be exceeded')
        print('Receiving ' + database + ' from offset ' + str(offset), flush=True)
        with partial.open('ab') as out:
            rpc('read ' + stamp + ' ' + name + ' ' + str(offset), stdout=out, timeout=12 * 3600)
    if partial.stat().st_size != row['bytes'] or digest(partial) != row['sha256']:
        raise RuntimeError('Offsite archive differs from source; retain partial for inspection')
    with gzip.open(partial, 'rb') as stream:
        while stream.read(4 * 1024 * 1024):
            pass
    partial.replace(backup / name)
    return row


def receive_catalogue(path, supplement, stamp, reserve, rpc):
    if path.is_file() and digest(path) == supplement['sha256']:
        return
    # A prior interrupted write is not a usable catalogue. Reclaim that file
    # before measuring the actual remaining capacity, never a verified copy.
    with path.open('wb') as out:
        if shutil.disk_usage(path.parent).free < reserve + supplement['bytes']:
            raise RuntimeError('Offsite reserve would be exceeded')
        rpc('read ' + stamp + ' ' + path.name + ' 0', stdout=out, timeout=600)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True)
    parser.add_argument('--source-stamp', help='Adopt a source dump that was already started and inspected')
    parser.add_argument('--stream', action='store_true', help='Stream new snapshots directly to the mounted backup vault')
    args = parser.parse_args()
    config = json.loads(Path(args.config).read_text())
    if config.get('vaultMount') and not os.path.ismount(config['vaultMount']):
        raise RuntimeError('Offsite vault is not mounted; refusing a local fallback directory')
    base = Path(config['destination']).resolve()
    base.mkdir(parents=True, exist_ok=True, mode=0o700)
    base.chmod(0o700)
    lock = (base / 'backup.lock').open('a')
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    if not re.fullmatch(r'(?:[A-Za-z0-9_.-]+@)?[A-Za-z0-9][A-Za-z0-9.-]*', config['host']):
        raise ValueError('Invalid source host')
    ssh = ['ssh', '-T', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
           '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=15',
           '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=6',
           '-o', 'UserKnownHostsFile=' + config['knownHosts'], '-i', config['identity'], config['host']]

    def rpc(command, **kwargs):
        return subprocess.run(ssh + [command], check=True, **kwargs)

    def status(stamp):
        return json.loads(rpc('status ' + stamp, capture_output=True, text=True, timeout=60).stdout)

    active = base / 'active.json'
    reserve = config.get('minimumFreeGiB', 100) * 1024 ** 3
    if args.stream and (not config.get('vaultMount') or not base.is_relative_to(Path(config['vaultMount']).resolve())):
        raise RuntimeError('Stream destination must be on the mounted backup vault')
    stamp = inspect_active(active, config['host'], status)
    streaming = args.stream and not stamp and not args.source_stamp
    if not stamp:
        if not args.source_stamp and shutil.disk_usage(base).free < reserve:
            raise RuntimeError('Offsite reserve is below safety threshold; existing backups retained')
        stamp = args.source_stamp or dt.datetime.now(dt.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
        if not re.fullmatch(r'[0-9]{8}T[0-9]{6}Z', stamp):
            raise ValueError('Invalid source identity')
        if args.source_stamp and status(stamp)['status'] not in ('running', 'completed'):
            raise ValueError('Existing source dump is not running or completed')
        # Persist identity before requesting start: an unknown result is inspected, never replayed.
        if not streaming:
            write_json(active, {'stamp': stamp, 'sourceHost': config['host']})
            if not args.source_stamp:
                rpc('start ' + stamp, capture_output=True, timeout=60)
    if not re.fullmatch(r'[0-9]{8}T[0-9]{6}Z', stamp):
        raise ValueError('Invalid active identity')
    backup = base / stamp
    backup.mkdir(exist_ok=not streaming, mode=0o700)
    manifest_path = backup / 'manifest.json'
    manifest = json.loads(manifest_path.read_text()) if manifest_path.exists() else {
        'startedAt': dt.datetime.now(dt.timezone.utc).isoformat(), 'sourceHost': config['host'],
        'offsiteHost': socket.gethostname(), 'scope': list(DATABASES), 'exclusions': [],
        'sourceDirectory': '/var/lib/prd-agent/business-backups/' + stamp,
        'consistency': 'online standalone logical backup; not a transaction-wide point-in-time snapshot',
        'status': 'running', 'archives': []}
    write_json(manifest_path, manifest)
    try:
        manifest['status'] = 'running'
        for name in ('environment.snapshot', 'compose.snapshot.yml', 'logging-overlay.snapshot.yml', 'api-environment.snapshot.json'):
            path = backup / name
            with path.open('wb') as out:
                rpc('config ' + name, stdout=out, timeout=60)
        manifest['configuration'] = [{'file': p.name, 'bytes': p.stat().st_size, 'sha256': digest(p)}
                                     for p in backup.iterdir() if '.snapshot' in p.name]
        streamed = {}
        if streaming:
            write_json(active, {'stamp': stamp, 'sourceHost': config['host'], 'stream': True})
            with subprocess.Popen(['timeout', '12h', *ssh, 'stream ' + stamp],
                                  stdin=subprocess.DEVNULL, stdout=subprocess.PIPE) as proc:
                sizes = receive_stream(proc.stdout, backup, reserve)
                if proc.wait():
                    raise RuntimeError('Backup stream did not finish')
            streamed = check_stream(backup, status(stamp), sizes)
        for database in DATABASES:
            name = database + '.archive.gz'
            completed = next((row for row in manifest['archives'] if row['database'] == database), None)
            if completed and (backup / name).is_file() and digest(backup / name) == completed['sha256']:
                continue
            if streaming:
                row = streamed[name]
            else:
                row = receive_spooled(database, backup, stamp, reserve, status, rpc)
            for suffix in ('.dump.log', '.started', '.completed'):
                with (backup / (database + suffix)).open('wb') as out:
                    rpc('read ' + stamp + ' ' + database + suffix + ' 0', stdout=out, timeout=60)
            manifest['archives'].append({'database': database, 'file': name, 'bytes': row['bytes'],
                'sha256': row['sha256'], 'gzipVerified': True,
                'dumpStartedAt': (backup / (database + '.started')).read_text().strip(),
                'dumpCompletedAt': (backup / (database + '.completed')).read_text().strip()})
            write_json(manifest_path, manifest)
            print('SHA256 and gzip verified: ' + database, flush=True)
        deadline = time.monotonic() + 300
        while not streaming and status(stamp)['status'] != 'completed':
            if time.monotonic() > deadline:
                raise RuntimeError('Source did not publish a complete index snapshot')
            time.sleep(5)
        with (backup / 'indexes.json').open('wb') as out:
            rpc('read ' + stamp + ' indexes.json 0', stdout=out, timeout=60)
        supplement_name = 'log-archive-index.archive.gz'
        supplement = streamed[supplement_name] if streaming else status(stamp)['files'].get(supplement_name, {})
        if not supplement.get('sha256'):
            raise RuntimeError('Post-dump archive directory snapshot is required')
        catalogue = backup / supplement_name
        if not streaming:
            receive_catalogue(catalogue, supplement, stamp, reserve, rpc)
        if digest(catalogue) != supplement['sha256']:
            raise RuntimeError('Archive directory checksum mismatch')
        with gzip.open(backup / supplement_name, 'rb') as stream:
            while stream.read(1024 * 1024):
                pass
        for suffix in ('.dump.log', '.started', '.completed'):
            with (backup / ('log-archive-index' + suffix)).open('wb') as out:
                rpc('read ' + stamp + ' log-archive-index' + suffix + ' 0', stdout=out, timeout=60)
        manifest['archiveMetadataSupplement'] = {'file': supplement_name, **supplement,
            'database': 'prdagent', 'collection': 'log_archive_batches', 'gzipVerified': True}
        manifest.update({'indexSnapshotSha256': digest(backup / 'indexes.json'), 'status': 'completed',
            'completedAt': dt.datetime.now(dt.timezone.utc).isoformat(),
            'sourceWindowStart': min(row['dumpStartedAt'] for row in manifest['archives']),
            'sourceWindowEnd': max(row['dumpCompletedAt'] for row in manifest['archives'])})
        write_json(manifest_path, manifest)
        restore_root = Path(config.get('restoreRoot', str(backup))).resolve()
        restore_root.mkdir(parents=True, exist_ok=True, mode=0o700)
        if shutil.disk_usage(restore_root).free < 40 * 1024 ** 3:
            raise RuntimeError('Isolated restore reserve is below 40 GiB')
        work = restore_root / ('restore-check-' + stamp + '-' + dt.datetime.now(dt.timezone.utc).strftime('%Y%m%dT%H%M%SZ'))
        subprocess.run([sys.executable, str(Path(__file__).with_name('prd-agent-isolated-restore.py')),
                        '--backup', str(backup), '--work', str(work)], check=True)
        proof = json.loads((work / 'result.json').read_text())
        if (proof.get('status') != 'passed' or not proof.get('isolatedProcessStopped')
                or proof.get('coldArchiveReferences', {}).get('missing') != 0):
            raise RuntimeError('Isolated restore proof incomplete')
        # Only disposable data belonging to this stopped drill is removed.
        shutil.rmtree(work / 'data')
        report = work
        if work.parent != backup:
            report = backup / work.name
            shutil.copytree(work, report)
        manifest.update({'restoreVerifiedAt': dt.datetime.now(dt.timezone.utc).isoformat(),
                         'restoreReport': str(report / 'result.json')})
        write_json(manifest_path, manifest)
        receipt = {'sourceDirectory': manifest['sourceDirectory'], 'offsiteHost': socket.gethostname(),
            'offsiteFolder': str(backup), 'verifiedAt': manifest['restoreVerifiedAt'], 'restoreStatus': 'passed',
            'archives': manifest['archives'], 'archiveMetadataSupplement': manifest['archiveMetadataSupplement'],
            'coldArchiveReferencesVerified': proof.get('coldArchiveReferences', {}).get('missing') == 0,
            'restoreReportSha256': digest(report / 'result.json')}
        done = rpc('receipt ' + stamp, input=json.dumps(receipt), capture_output=True, text=True, timeout=600)
        manifest['sourceRetention'] = json.loads(done.stdout)
        if manifest['sourceRetention'].get('receiptStored') is not True:
            raise RuntimeError('Source did not confirm restore receipt')
        write_json(manifest_path, manifest)
        write_json(base / 'latest.json', {'folder': str(backup), 'manifestSha256': digest(manifest_path)})
        active.unlink()
        print('Backup and actual isolated restore passed: ' + stamp, flush=True)
    except Exception as error:
        manifest.update({'status': 'failed', 'errorType': type(error).__name__})
        write_json(manifest_path, manifest)
        raise


if __name__ == '__main__':
    main()
