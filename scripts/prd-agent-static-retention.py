#!/usr/bin/env python3
"""Share identical MAP asset blocks. This job never unlinks or replaces a URL.

The release timer owns expiry of old trees. Inherited JS is still needed by open
tabs and rollback, even when the original release no longer exists. Work below
the filesystem namespace, including for trees predating the retention manifest.
"""
import argparse
import collections
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import stat
import struct
import sys
import time


LOCK = Path('/run/lock/prd-agent-production.lock')
RELEASE = re.compile(r'\.releases/(?:legacy-)?sha-[0-9a-f]{40}-[0-9]{8}T[0-9]{6}Z-[0-9]+')
# Only the flat Vite assets/[name]-[hash]-[buildId][extname] output.
ASSET = re.compile(r'([^.\\/][^/\\]*)-[\w-]{8}-[a-f0-9]{40}\.(js|mjs|css|png|svg|webp|jpg|jpeg|woff2?|ttf|avif|wasm)', re.ASCII)
BLOCK = 4096
MAX_FILE = 8 * 1024 * 1024
MAX_INDEX = 32768
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
# Linux asm-generic ioctl ABI. file_dedupe_range plus one file_dedupe_range_info.
FIDEDUPERANGE = 0xC0189436
REQUEST = struct.Struct('=QQHHIqQQiI')
FS_IOC_FIEMAP = 0xC020660B
MAP_HEADER = struct.Struct('=QQIIII')
EXTENT = struct.Struct('=QQQQQIIII')
SHARED = 0x2000


class Busy(Exception):
    """A release took priority. The timer will revisit the new tree."""


def identity(st):
    return st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_uid, st.st_mode, st.st_nlink


@contextlib.contextmanager
def opened(name, flags, parent=None):
    fd = os.open(name, flags, 0o600, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


def inventory(root):
    if root.resolve(strict=True) != root or (root / '.releases').is_symlink():
        raise ValueError('unexpected static root')
    links = tuple(os.readlink(root / key) for key in ('current', 'previous'))
    if links[0] == links[1] or not all(RELEASE.fullmatch(link) for link in links):
        raise ValueError('unverified release links')
    for target in links:
        p = root / target
        if p.resolve(strict=True) != p or not (p / 'index.html').is_file():
            raise ValueError('incomplete release')
    return links


def check_file(directory, name, expected):
    st = os.stat(name, dir_fd=directory, follow_symlinks=False)
    if identity(st) != expected or not stat.S_ISREG(st.st_mode):
        raise Busy('asset identity changed')


def check_links(name, fd, asset_dirs):
    # A release can inherit assets as hard links. Exclude any alias which
    # cannot be accounted for inside recognised release directories.
    st = os.fstat(fd)
    if st.st_nlink == 1:
        return True
    count = 0
    for asset_dir in asset_dirs:
        if asset_dir.is_symlink() or asset_dir.parent.is_symlink():
            continue
        try:
            other = (asset_dir / name).lstat()
        except FileNotFoundError:
            continue
        if os.path.samestat(st, other):
            count += 1
            if count == st.st_nlink:
                return True
    return False


def shared_blocks(fd, length):
    # Only skip complete, already shared blocks. A fragmented tail beyond
    # the first page is safe to compare again. Never use physical addresses.
    count = 64
    buf = bytearray(MAP_HEADER.size + EXTENT.size * count)
    MAP_HEADER.pack_into(buf, 0, 0, length, 0, 0, count, 0)
    fcntl.ioctl(fd, FS_IOC_FIEMAP, buf, True)
    mapped = MAP_HEADER.unpack_from(buf)[3]
    for i in range(mapped):
        extent = EXTENT.unpack_from(buf, MAP_HEADER.size + EXTENT.size * i)
        if extent[5] & SHARED:
            yield from range((extent[0] + BLOCK - 1) // BLOCK,
                             min(length, extent[0] + extent[2]) // BLOCK)


def share(src, dst, offset, length):
    # The filesystem atomically compares every byte again. A hash match
    # alone is never permission to copy, rewrite, remove, or link anything.
    buf = bytearray(REQUEST.pack(offset, length, 1, 0, 0, dst, offset, 0, 0, 0))
    fcntl.ioctl(src, FIDEDUPERANGE, buf, True)
    done, status = REQUEST.unpack(buf)[7:9]
    if status < 0:
        raise OSError(-status, os.strerror(-status))
    if status or done != length:
        raise RuntimeError('kernel rejected or only partially shared range')
    return done


def matches(content, name, stamp, index, shared):
    """Combine adjacent equal blocks at the same offset in the same Vite family."""
    pending = None
    for offset in range(0, len(content) - BLOCK + 1, BLOCK):
        key = offset, hashlib.sha256(content[offset:offset + BLOCK]).digest()
        other, expected = index.setdefault(key, (name, stamp))
        if other == name or stamp[:2] == expected[:2] or offset // BLOCK in shared:
            continue
        if pending and other == pending[0] and pending[2] + pending[3] == offset:
            pending[3] += BLOCK
        else:
            if pending:
                yield pending
            pending = [other, expected, offset, BLOCK]
    if pending:
        yield pending


@contextlib.contextmanager
def maintenance(lock):
    # /run is volatile. Create the same lock as the deployment wrapper,
    # without truncating or replacing an existing lock after a reboot.
    with opened(lock, READ | os.O_CREAT) as fd:
        st = os.fstat(fd)
        if (not stat.S_ISREG(st.st_mode) or st.st_nlink != 1
                or st.st_uid != os.geteuid() or st.st_mode & 0o022):
            raise ValueError('unexpected production lock')
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise Busy('production lock is held') from exc
        if not os.path.samestat(st, os.stat(lock, follow_symlinks=False)):
            raise Busy('production lock changed')
        yield


def process(root, lock, apply, report):
    with maintenance(lock):
        links = inventory(root)
        # static_release_retain_assets also inherits from pre-switch assets.
        # Count these aliases only. All ioctl targets still come from current.
        asset_dirs = [p / 'assets' for p in (root / '.releases').iterdir()
                      if RELEASE.fullmatch('.releases/' + p.name) and p.is_dir() and not p.is_symlink()]
        if (root / 'assets').is_dir() and not (root / 'assets').is_symlink():
            asset_dirs.append(root / 'assets')
        assets = root / links[0] / 'assets'
        expected_dir = assets.lstat()
        if not stat.S_ISDIR(expected_dir.st_mode) or expected_dir.st_dev != root.stat().st_dev:
            raise ValueError('unexpected assets directory')
        if os.statvfs(assets).f_frsize != BLOCK:
            raise ValueError('requires a 4 KiB filesystem')
    # Scan without the production lock. Only hold it across a single file's
    # comparisons, and stop if a deployment or rollback starts.
    with opened(assets, DIRECTORY) as directory:
        def fence():
            if (inventory(root) != links or not os.path.samestat(expected_dir, os.fstat(directory))
                    or not os.path.samestat(expected_dir, assets.lstat())):
                raise Busy('static root changed')

        fence()
        families = collections.defaultdict(list)
        with os.scandir(directory) as entries:
            for e in entries:
                match = ASSET.fullmatch(e.name)
                if not match:
                    continue
                st = e.stat(follow_symlinks=False)
                if (not stat.S_ISREG(st.st_mode) or st.st_dev != expected_dir.st_dev
                        or st.st_uid != os.geteuid() or st.st_mode & 0o022
                        or not BLOCK <= st.st_size <= MAX_FILE):
                    report['excluded'] += 1
                    continue
                families[match.groups()].append((e.name, identity(st)))
        report['families'] = len(families)
        progress_at = time.monotonic() + 30
        # Large, repeated vendor bundles first. Memory is bounded per family.
        for group in sorted(families.values(), key=lambda g: -sum(r[1][2] for r in g)):
            if len(group) < 2:
                continue
            index = {}
            with maintenance(lock):
                fence()
            for name, stamp in sorted(group):
                if time.monotonic() >= progress_at:
                    print(json.dumps({**report, 'status': 'running'}), flush=True)
                    progress_at = time.monotonic() + 30
                if len(index) >= MAX_INDEX:
                    index.clear()
                check_file(directory, name, stamp)
                with opened(name, READ, directory) as src:
                    if identity(os.fstat(src)) != stamp:
                        raise Busy('asset changed during open')
                    if not check_links(name, src, asset_dirs):
                        report['excluded'] += 1
                        continue
                    shared = set(shared_blocks(src, stamp[2]))
                    data = os.pread(src, stamp[2], 0)
                    if len(data) != stamp[2] or identity(os.fstat(src)) != stamp:
                        raise Busy('asset changed during read')
                report['scannedFiles'] += 1
                report['alreadySharedBytes'] += BLOCK * len(shared)
                plan = list(matches(data, name, stamp, index, shared))
                if not plan:
                    continue
                report['candidateBytes'] += sum(r[3] for r in plan)
                if not apply:
                    continue
                with maintenance(lock):
                    fence()
                    check_file(directory, name, stamp)
                    with opened(name, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, directory) as dst:
                        if identity(os.fstat(dst)) != stamp:
                            raise Busy('destination changed')
                        for other, expected, offset, size in plan:
                            check_file(directory, other, expected)
                            with opened(other, READ, directory) as src:
                                if identity(os.fstat(src)) != expected:
                                    raise Busy('source changed')
                                report['matchedBytes'] += share(src, dst, offset, size)
                        if os.pread(dst, len(data), 0) != data or identity(os.fstat(dst)) != stamp:
                            raise RuntimeError('asset failed post-share verification')
                        check_file(directory, name, stamp)
                        report['verifiedFiles'] += 1
        fence()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True,
                        help='Absolute gateway static bind root containing current and previous')
    parser.add_argument('--execute', action='store_true')
    args = parser.parse_args()
    if not args.root.is_absolute() or args.root.resolve(strict=True) != args.root:
        parser.error('requires an absolute static root without symlinks')
    if sys.platform != 'linux' or platform.machine() not in ('x86_64', 'aarch64'):
        parser.error('unsupported ioctl ABI')
    report = dict(execute=args.execute, scannedFiles=0, excluded=0, alreadySharedBytes=0,
                  candidateBytes=0, matchedBytes=0, verifiedFiles=0, status='failed')
    start = time.monotonic()
    before = os.statvfs(args.root)
    try:
        process(args.root, LOCK, args.execute, report)
        report['status'] = 'complete'
    except Busy as e:
        report.update(status='deferred', reason=str(e))
        return 75
    finally:
        after = os.statvfs(args.root)
        report['filesystemAvailableChange'] = (after.f_bavail - before.f_bavail) * before.f_frsize
        report['seconds'] = round(time.monotonic() - start, 2)
        print(json.dumps(report), flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
