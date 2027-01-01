"""One isolated, disposable S3 object-lock check. Never accepts an external endpoint."""
import base64
import contextlib
import datetime as dt
import hashlib
import io
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import time

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError, EndpointConnectionError


SIZES = (1_000_000, 128, 2_700_000_000, 3_780_000_000)
BUCKET = "isolated-synthetic"
ADDRESS = "127.0.0.1:19000"
DAYS = 90
RETENTION = {"Mode": "COMPLIANCE", "Days": DAYS}


def record(step, **fields):
    print(json.dumps({"step": step, **fields}, sort_keys=True))


def verify(ok, msg):
    if not ok:
        raise RuntimeError(msg)


@contextlib.contextmanager
def store(directory, account, password):
    client = boto3.client(
        "s3", region_name="us-east-1", endpoint_url="http://" + ADDRESS,
        aws_access_key_id=account, aws_secret_access_key=password,
        # urllib3 also uses the connection timeout while sending the request body.
        config=Config(connect_timeout=240, read_timeout=300, retries={"total_max_attempts": 1},
                      request_checksum_calculation="when_required", s3={"addressing_style": "path"}),
    )
    with subprocess.Popen(
        ["./minio", "server", "--quiet", "--address", ADDRESS, str(directory)],
        env={"HOME": "/tmp", "MINIO_BROWSER": "off", "MINIO_ROOT_USER": account,
             "MINIO_ROOT_PASSWORD": password, "MINIO_UPDATE": "off"},
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    ) as process:
        try:
            for _ in range(100):
                verify(process.poll() is None, "storage exited")
                try:
                    client.list_buckets()
                    break
                except (EndpointConnectionError, ClientError):
                    time.sleep(0.2)
            else:
                raise RuntimeError("storage did not start")
            yield client
        finally:
            client.close()
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=30)


def validate_config(s3):
    config = s3.get_object_lock_configuration(Bucket=BUCKET)["ObjectLockConfiguration"]
    verify(config["ObjectLockEnabled"] == "Enabled", "no lock")
    verify(config["Rule"]["DefaultRetention"] == RETENTION, "not 90 days of compliance")
    verify(s3.get_bucket_versioning(Bucket=BUCKET)["Status"] == "Enabled", "no versions")


def retention_metadata(s3, key, version):
    location = {"Bucket": BUCKET, "Key": key, "VersionId": version}
    h = s3.head_object(**location)
    r = s3.get_object_retention(**location)["Retention"]
    verify(h["ObjectLockMode"] == r["Mode"] == "COMPLIANCE", "wrong protection mode")
    until = r["RetainUntilDate"]
    verify(abs((h["ObjectLockRetainUntilDate"] - until).total_seconds()) < 1, "retention mismatch")
    return until, h["LastModified"]


def verify_duration(s3, key, version, started, completed):
    original, modified = retention_metadata(s3, key, version)
    span = dt.timedelta(days=DAYS)
    origin = original - span
    record("default", key=key, start=started.isoformat(), ack=completed.isoformat(),
           modified=modified.isoformat(), default_until=original.isoformat(),
           seconds_short_of_90d_from_modified=round((modified + span - original).total_seconds(), 3),
           seconds_short_of_90d_from_ack=round((completed + span - original).total_seconds(), 3))
    # Check the default on its own. The service can date it at admission, before the final byte.
    verify(started - dt.timedelta(seconds=1) <= origin <= completed + dt.timedelta(seconds=1),
           "default retention is not 90 days from the request")
    minimum = max(modified, completed) + span
    # Only the disposable store's test administrator may lengthen a synthetic version.
    # This is a separate experiment, never an action for a transfer identity.
    if original < minimum:
        later = minimum.replace(microsecond=0) + dt.timedelta(seconds=1)
        s3.put_object_retention(Bucket=BUCKET, Key=key, VersionId=version,
                                Retention={"Mode": "COMPLIANCE", "RetainUntilDate": later})
    until, _ = retention_metadata(s3, key, version)
    verify(until >= minimum and until >= original, "less than 90 days after completed write")
    record("post_write_floor", key=key, extended=original < minimum, effective_until=until.isoformat())
    return until.isoformat()


class Sample(io.RawIOBase):
    """Seekable input without keeping a second multi-GB file on the runner."""

    def __init__(self, size):
        self.size = size
        self.pos = 0
        self.block = secrets.token_bytes(1024 * 1024)

    def seekable(self):
        return True

    def readable(self):
        return True

    def tell(self):
        return self.pos

    def seek(self, offset, whence=os.SEEK_SET):
        pos = {os.SEEK_SET: 0, os.SEEK_CUR: self.pos, os.SEEK_END: self.size}[whence] + offset
        verify(0 <= pos <= self.size, "invalid position")
        self.pos = pos
        return pos

    def readinto(self, dest):
        count = min(len(dest), self.size - self.pos)
        written = 0
        while written < count:
            offset = self.pos % len(self.block)
            n = min(count - written, len(self.block) - offset)
            dest[written:written+n] = self.block[offset:offset+n]
            written += n
            self.pos += n
        return written


def prepare(s3, key, size):
    h = hashlib.sha256()
    with io.BufferedReader(Sample(size), buffer_size=1024 * 1024) as tmp:
        while piece := tmp.read(1024 * 1024):
            h.update(piece)
        tmp.seek(0)
        begin = time.monotonic()
        started = dt.datetime.now(dt.timezone.utc)
        obj = s3.put_object(
            Bucket=BUCKET, Key=key, Body=tmp, ContentLength=size, IfNoneMatch="*",
            ChecksumSHA256=base64.b64encode(h.digest()).decode("ascii"),
        )
        completed = dt.datetime.now(dt.timezone.utc)
        duration = time.monotonic() - begin
    version = obj["VersionId"]
    verify(version and version != "null", "missing object version")
    verify_denials(s3, key, version)
    until = verify_duration(s3, key, version, started, completed)
    record("sealed", key=key, size=size, sha256=h.hexdigest(), until=until, put_s=round(duration, 3))
    return key, size, h.hexdigest(), version, until


def verify_denials(s3, key, version):
    try:
        s3.put_object(Bucket=BUCKET, Key=key, Body=b"collision", IfNoneMatch="*",
                      ChecksumSHA256=base64.b64encode(hashlib.sha256(b"collision").digest()).decode("ascii"))
    except ClientError as error:
        verify(error.response["ResponseMetadata"]["HTTPStatusCode"] == 412, "not a conditional rejection")
    else:
        raise RuntimeError("conditional overwrite succeeded")
    # A plain DELETE can add a marker without testing protection of the locked version.
    try:
        s3.delete_object(Bucket=BUCKET, Key=key, VersionId=version)
    except ClientError as error:
        result = error.response["Error"]
        status = error.response["ResponseMetadata"]["HTTPStatusCode"]
        verify(status == 400 and result["Code"] == "InvalidRequest" and "WORM" in result["Message"],
               "expected an explicit storage retention rejection")
    else:
        raise RuntimeError("locked version deletion succeeded")
    record("denied", key=key, conditional_put=412, version_delete=status, reason="WORM")


def check_content(s3, entry):
    key, size, expected, version, until = entry
    verify(retention_metadata(s3, key, version)[0].isoformat() == until, "retention changed after restart")
    start = time.monotonic()
    response = s3.get_object(Bucket=BUCKET, Key=key)
    verify(response["VersionId"] == version, "latest version changed")
    count, h = 0, hashlib.sha256()
    with contextlib.closing(response["Body"]) as stream:
        for part in stream.iter_chunks(chunk_size=1024 * 1024):
            h.update(part)
            count += len(part)
    verify(count == size and h.hexdigest() == expected, "read-back failed")
    record("recovered", key=key, size=count, sha256=h.hexdigest(), until=until, read_s=round(time.monotonic()-start, 3))


def main():
    verify(os.listdir("/sys/class/net") == ["lo"], "run only in an offline container")
    account, password = secrets.token_hex(10), secrets.token_hex(24)
    with tempfile.TemporaryDirectory() as directory:
        data = Path(directory) / "objects"
        data.mkdir()
        with store(data, account, password) as s3:
            s3.create_bucket(Bucket=BUCKET, ObjectLockEnabledForBucket=True)
            s3.put_object_lock_configuration(Bucket=BUCKET, ObjectLockConfiguration={
                "ObjectLockEnabled": "Enabled", "Rule": {"DefaultRetention": RETENTION},
            })
            validate_config(s3)
            entries = [prepare(s3, "sample-" + str(i), size) for i, size in enumerate(SIZES, start=1)]
        with store(data, account, password) as after:
            validate_config(after)
            for entry in entries:
                verify_denials(after, entry[0], entry[3])
                check_content(after, entry)
            versions = after.list_object_versions(Bucket=BUCKET)
            verify(not versions.get("DeleteMarkers") and len(versions["Versions"]) == 4, "unexpected versions")
    record("finished", fixture_bytes=sum(SIZES), mode="COMPLIANCE", days=DAYS, verified=len(entries),
           remote_process_restart=True, disposable=True, enduring_retention=False)


if __name__ == "__main__":
    main()
