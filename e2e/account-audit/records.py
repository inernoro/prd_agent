"""A private, short-lived exercise of object locking, outside the replaced API container.
No production account, real endpoint, cloud IAM or cross-site guarantee is involved.
"""
import base64
import datetime as dt
import hashlib
import hmac
import http.server
import json
import secrets
import ssl
import threading
from pathlib import Path

from runtime import ca, config, mark, run, start, until
import boto3
from botocore.config import Config
from botocore.exceptions import ClientError
from map_account_ledger import Journal, LockedBucket, encode, gaps, verify_checkpoint

BUCKET = 'proof-' + config['RUN']
FILES = ('base', 'delta', 'manifest')
guard = threading.Lock()
unconfirmed = set()


def store(port):
    username, password = secrets.token_hex(8), secrets.token_hex(24)
    url = '127.0.0.1:' + str(port)
    start('minio', 'server', '/tmp/objects-' + str(port), '--address', url,
          '--console-address', '127.0.0.1:' + str(port + 100),
          MINIO_ROOT_USER=username, MINIO_ROOT_PASSWORD=password, MINIO_BROWSER='off')
    s3 = boto3.client('s3', region_name='us-east-1', endpoint_url='http://' + url,
                      aws_access_key_id=username, aws_secret_access_key=password,
                      config=Config(retries={'max_attempts': 1}, connect_timeout=2, read_timeout=4))
    until(lambda: s3.list_buckets() is not None)
    s3.create_bucket(Bucket=BUCKET, ObjectLockEnabledForBucket=True)
    assert s3.get_bucket_versioning(Bucket=BUCKET)['Status'] == 'Enabled'
    assert s3.get_object_lock_configuration(Bucket=BUCKET)['ObjectLockConfiguration']['ObjectLockEnabled'] == 'Enabled'
    return s3


def seal(key, body, client=None):
    return (client or backup).put_object(Bucket=BUCKET, Key=key, Body=body,
        ChecksumSHA256=base64.b64encode(hashlib.sha256(body).digest()).decode(), IfNoneMatch='*',
        ObjectLockMode='COMPLIANCE', ObjectLockRetainUntilDate=dt.datetime.now(dt.timezone.utc)+dt.timedelta(days=1))


def canary():
    # Never attempt deletion against any receipt or backup. Only this disposable synthetic canary.
    obj = seal('canary', b'protected')
    assert obj['VersionId']
    try:
        seal('canary', b'replacement')
        raise AssertionError('overwrite accepted')
    except ClientError as e:
        assert e.response['ResponseMetadata']['HTTPStatusCode'] == 412
    try:
        backup.delete_object(Bucket=BUCKET, Key='canary', VersionId=obj['VersionId'])
        raise AssertionError('locked version deletion accepted')
    except ClientError as e:
        # This release identifies ErrObjectLocked as InvalidRequest / HTTP 400.
        # An unrelated validation or authorization failure is not storage evidence.
        status = e.response['ResponseMetadata']['HTTPStatusCode']
        error = e.response['Error']
        mark('delete-check', storageStatus=status, storageCode=error['Code'])
        assert status == 400 and error['Code'] == 'InvalidRequest' and 'WORM' in error['Message']
    original = backup.get_object(Bucket=BUCKET, Key='canary')
    assert original['VersionId'] == obj['VersionId'] and original['Body'].read() == b'protected'
    assert original['ObjectLockMode'] == 'COMPLIANCE'
    assert original['ObjectLockRetainUntilDate'] > dt.datetime.now(dt.timezone.utc)
    versions = backup.list_object_versions(Bucket=BUCKET, Prefix='canary')
    assert len(versions['Versions']) == 1 and not versions.get('DeleteMarkers')


class Receiver(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, code, value):
        body = value if isinstance(value, bytes) else encode(value)
        self.send_response(code)
        self.send_header('Content-Type', 'application/octet-stream' if isinstance(value, bytes) else 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.handle_call(False)

    def do_POST(self):
        self.handle_call(True)

    def handle_call(self, writing):
        try:
            n = int(self.headers.get('Content-Length', '0'))
            # The MAP client can use HTTP/1.1 chunked transfer for JsonContent.
            if self.headers.get('Transfer-Encoding', '').lower() == 'chunked':
                chunks = bytearray()
                while True:
                    size = int(self.rfile.readline(128).split(b';')[0], 16)
                    if not size:
                        self.rfile.readline(128)
                        break
                    if size < 0 or len(chunks)+size > 131072:
                        raise ValueError()
                    chunks.extend(self.rfile.read(size))
                    if self.rfile.read(2) != b'\r\n':
                        raise ValueError()
                body = bytes(chunks)
            else:
                if not 0 <= n <= 8*1024*1024:
                    raise ValueError()
                body = self.rfile.read(n)
            method = 'backup'
            if self.path == '/ledger' and writing:
                call = json.loads(body)
                method = call['method']
                if method not in ('append', 'read'):
                    return self.reply(403, {})
            if not hmac.compare_digest(self.headers.get('Authorization',''), 'Bearer ' + config[method.upper()]):
                return self.reply(403, {})
            if method == 'append':
                event = call['data']
                with guard:
                    seq = journal.append(event)
                    # A real committed pair, then one lost acknowledgement in the synthetic fixture only.
                    if (config.get('RELAY') == '1' and not unconfirmed and event['stage']=='completion'
                            and event['result']=='removed' and event.get('targetId')=='user2'):
                        unconfirmed.add(event['eventId'])
                        mark('acknowledgement-withheld', acknowledgedPair=seq, delayedEvent=event['eventId'])
                        return self.reply(503, {})
                    if event['eventId'] in unconfirmed:
                        mark('same-event-replayed', repeatedPair=seq)
                return self.reply(200, dict(head=seq, eventId=event['eventId'], witnessed=True))
            if method == 'read':
                page = journal.read(call['data'])
                return self.reply(200, dict(head=page['head'], page=page, witnessed=True))
            if self.path == '/verify' and not writing:
                with guard:
                    rows = journal.verify()
                    verify_checkpoint(rows, checkpoint)
                    outstanding = gaps([r['event'] for r in rows])
                    return self.reply(200, {'head': len(rows), 'gaps': len(outstanding),
                        'locks': 'verified', 'checkpoint': list(checkpoint.entries())[-1]['headDigest']})
            if self.path not in ['/'+f for f in FILES]:
                return self.reply(404, {})
            key = self.path[1:]
            if writing:
                return self.reply(200, {'locked': bool(seal(key, body)['VersionId'])})
            try:
                item = backup.get_object(Bucket=BUCKET, Key=key)
            except backup.exceptions.NoSuchKey:
                return self.reply(404, {})
            assert item['VersionId'] and item['ObjectLockMode']=='COMPLIANCE'
            return self.reply(200, item['Body'].read())
        except Exception as e:
            print('Receiver failure', type(e).__name__, getattr(e, 'response', {}).get('Error', {}).get('Code'))
            return self.reply(503, {})


def initialize():
    global journal, backup, checkpoint
    # Independent processes and keys on the same temporary host, not independent IAM domains.
    mark('object-stores')
    first, second, third = [store(p) for p in (9110, 9111, 9112)]
    backup = third
    mark('object-lock')
    canary()
    def locked(client):
        return LockedBucket(client, BUCKET, client.list_buckets()['Owner']['ID'], config['RUN'])
    journal = Journal(locked(first), locked(second))
    checkpoint = locked(third)


def serve(address=''):
    server = http.server.ThreadingHTTPServer((address, 9443), Receiver)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    pem = Path('/tmp/private.pem')
    pem.write_bytes(base64.b64decode(config.pop('PRIVATE')))
    tls.load_cert_chain(ca, pem)
    pem.unlink()
    server.socket = tls.wrap_socket(server.socket, server_side=True)
    mark('ready', conditionalOverwrite='denied', versionDeletion='denied')
    server.serve_forever()


def main():
    initialize()
    serve()


if __name__ == '__main__':
    run(main)
