#!/usr/bin/env python3
"""Bound production release worktrees/images without touching volumes or other apps.

Dry-run by default. Deployment and execution must share the same flock path.
"""
import argparse
import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import time

SHA = re.compile(r"[0-9a-f]{40}")
IMAGE_REPO = re.compile(r"^(?:get\.miduo\.org/)?ghcr\.io/inernoro/prd_agent/prdagent-[a-z-]+$")
WORKTREE = re.compile(r"prd_agent_release_[A-Za-z0-9_-]+")
# Headroom for the 4 GiB release gate, a ~2 GiB image pull and the next checkout.
# This is a maintenance threshold, never a substitute for either release check.
RESERVE_MIB = 8192
INTENT = '.prd-agent-release-intent.env'
NGINX = 'deploy/nginx/conf.d/default.conf'
STANDALONE = 'branches/_standalone.conf'
DISCONNECTED = 'branches/_disconnected.conf'
# Gateway maintenance shares the evidence directory. These two inventories
# describe images, not deployments; no other array may stand in for a receipt.
IMAGE_INVENTORIES = {
    'gateway-recurrence-verified-image-cache.json': {'image', 'imageId', 'revision'},
    'gateway-recurrence-cache-candidates.json': {'created', 'image', 'size', 'tags'},
}


def run(*args, timeout=120):
    return subprocess.check_output(args, text=True, stderr=subprocess.PIPE, timeout=timeout).strip()


def protected_revisions(containers, evidence, static):
    revisions = set()
    for c in containers:
        revision = (c['Config'].get('Labels') or {}).get('org.opencontainers.image.revision', '')
        if SHA.fullmatch(revision):
            revisions.add(revision)
    successful = sorted((e for e in evidence if e.get('status') == 'success'),
                        key=lambda e: e.get('endedAt', ''), reverse=True)
    recent = []
    for e in successful:
        ref = e.get('releaseRef', '').removeprefix('sha-')
        if SHA.fullmatch(ref) and ref not in recent:
            recent.append(ref)
    if len(recent) < 3:
        raise RuntimeError('Need three distinct successful release records before reclamation')
    revisions.update(recent[:3])
    for name in ('current', 'previous'):
        p = static / name
        if not p.is_symlink() or not p.resolve().is_dir():
            raise RuntimeError(f'Missing live static pointer: {name}')
        match = re.search(r'sha-([0-9a-f]{40})(?:-|$)', p.resolve().name)
        if not match:
            raise RuntimeError('Cannot identify static release revision')
        revisions.add(match[1])
    return revisions


def live_paths(containers):
    paths = set()
    for c in containers:
        # Even stopped containers can be restarted with these bind paths.
        for mount in c.get('Mounts', []):
            if mount.get('Type') == 'bind':
                paths.add(Path(mount['Source']).resolve())
        labels = c['Config'].get('Labels') or {}
        if labels.get('com.docker.compose.project.working_dir'):
            paths.add(Path(labels['com.docker.compose.project.working_dir']).resolve())
    # Protect running commands in any release tree, not only Compose containers.
    for entry in Path('/proc').iterdir():
        if entry.name.isdigit():
            try:
                paths.add((entry / 'cwd').resolve(strict=True))
            except (OSError, RuntimeError):
                pass
    return paths


def contains_live_path(candidate, paths):
    return any(p == candidate or candidate in p.parents for p in paths)


def image_candidates(images, protected, referenced):
    result = []
    for row in images:
        repo, tag, image_id = row['Repository'], row['Tag'], row['ID']
        if not IMAGE_REPO.fullmatch(repo) or not tag.startswith('sha-'):
            continue
        revision = tag[4:]
        if SHA.fullmatch(revision) and revision not in protected and image_id not in referenced:
            result.append(f'{repo}:{tag}')
    return sorted(set(result))


def read_evidence(evidence_dir, *, strict=False):
    evidence = []
    for p in evidence_dir.glob('*.json'):
        try:
            record = json.loads(p.read_text())
            if isinstance(record, dict):
                if strict and 'releaseRef' in record and record.get('status') not in ('success', 'failed'):
                    raise ValueError('Unknown release status')
                evidence.append(record)
            elif strict:
                keys = IMAGE_INVENTORIES.get(p.name)
                if not keys or not isinstance(record, list) or not all(
                        isinstance(row, dict) and set(row) == keys for row in record):
                    raise ValueError('Invalid release evidence')
        except (ValueError, OSError):
            if strict:
                raise
    return evidence


def inventory(repo, evidence_dir, *, evidence=None):
    for attempt in range(3):
        ids = run('docker', 'ps', '-aq').split()
        if not ids:
            raise RuntimeError('No containers; refusing to infer production state')
        try:
            containers = json.loads(run('docker', 'inspect', *ids))
            break
        except subprocess.CalledProcessError:
            # Unrelated/stopped containers may disappear between list and inspect.
            # Re-list the complete set; never proceed with a partial inventory.
            if attempt == 2:
                raise
            time.sleep(0.2)
    expected = next((c for c in containers if c['Name'] == '/prdagent-api'), None)
    if not expected or not expected['State']['Running']:
        raise RuntimeError('Production API must be running')
    if evidence is None:
        evidence = read_evidence(evidence_dir)
    static = repo / 'deploy/web/dist'
    protected = protected_revisions(containers, evidence, static)
    return containers, static, protected


def free_mib(directory):
    return shutil.disk_usage(directory).free // (1024 * 1024)


def successful_releases(evidence):
    """Keep the latest use per SHA and the last release with no immutable revision."""
    latest = {}
    last_tag = None
    for record in evidence:
        if record.get('status') != 'success':
            continue
        ref = record['releaseRef']
        rev = ref.removeprefix('sha-')
        ended = dt.datetime.fromisoformat(record['endedAt'].replace('Z', '+00:00'))
        if ended.tzinfo is None or not re.fullmatch(r'[A-Za-z0-9._-]+', ref):
            raise ValueError('Ambiguous successful release receipt')
        # exec_dep.sh also supports latest and --tag. A tag can move; never
        # resolve it today or use it to authorize deleting a checkout.
        if record.get('commandSemantics') == 'tag:' + ref or not SHA.fullmatch(rev):
            if ref.startswith('sha-') and record.get('commandSemantics') != 'tag:' + ref:
                raise ValueError('Malformed release revision')
            last_tag = max(last_tag or 0, ended.timestamp())
        else:
            latest[rev] = max(latest.get(rev, 0), ended.timestamp())
    return latest, last_tag


def generated_intent(data, rev, cutoff):
    """Exact fast.sh commit marker. Never source the file or trust just the directory name."""
    lines = data.splitlines()
    if len(lines) != 10:
        return False
    try:
        written = dt.datetime.strptime(lines[-1], 'WRITTEN_AT_UTC=%Y-%m-%dT%H:%M:%SZ')
    except ValueError:
        return False
    if written.replace(tzinfo=dt.timezone.utc).timestamp() > cutoff:
        return False
    tag = 'sha-' + rev
    prefix = 'ghcr.io/inernoro/prd_agent/prdagent-'
    if lines[4].startswith('PRD_AGENT_API_IMAGE=get.miduo.org/'):
        prefix = 'get.miduo.org/' + prefix
    expected = [f'RELEASE_TAG={tag}', 'RELEASE_REF_TYPE=commit', f'RELEASE_REF={rev}', 'REPO=inernoro/prd_agent']
    for key, suffix in [('API', 'server'), ('LLMGW', 'llmgw'), ('LLMGW_SERVE', 'llmgw-serve'),
                        ('LLMGW_WEB', 'llmgw-web'), ('DESIGN_OPENDESIGN', 'design-opendesign')]:
        expected.append(f'PRD_AGENT_{key}_IMAGE={prefix}{suffix}:{tag}')
    return data == '\n'.join([*expected, lines[-1], ''])


def verified_checkout(repo, p, rev, cutoff):
    """Reject unrelated, locked, edited or even ignored content before normalizing any files."""
    gitfile, intent, link = p / '.git', p / INTENT, p / NGINX
    if (p != repo.parent / ('prd_agent_release_' + rev) or p.resolve() != p
            or not p.is_dir() or p.stat().st_dev != repo.parent.stat().st_dev
            or any(f.is_symlink() or not f.is_file() or f.stat().st_mtime > cutoff for f in (gitfile, intent))
            or intent.stat().st_nlink != 1 or intent.stat().st_size > 2048
            or not link.is_symlink() or os.readlink(link) != STANDALONE or link.parent.resolve() != link.parent):
        return None
    entries = run('git', '-C', str(repo), 'worktree', 'list', '--porcelain').split('\n\n')
    if f'worktree {p}\nHEAD {rev}\ndetached' not in entries:
        return None
    git = ('git', '--no-optional-locks', '-C', str(p))
    if (run(*git, 'rev-parse', 'HEAD') != rev
            or run(*git, 'rev-parse', '--show-toplevel') != str(p)
            or run(*git, 'rev-parse', '--path-format=absolute', '--git-common-dir') != str(repo / '.git')
            or not run(*git, 'ls-tree', rev, '--', NGINX).startswith('120000 blob ')
            or run(*git, 'show', 'HEAD:' + NGINX) != DISCONNECTED):
        return None
    data = intent.read_bytes().decode('ascii', errors='replace')
    if not generated_intent(data, rev, cutoff):
        return None
    flags = run(*git, 'ls-files', '-v', '-z').split('\0')
    if any(row and not row.startswith('H ') for row in flags):
        return None
    # Preserve the leading space on unstaged changes; run() normally strips it.
    state = subprocess.check_output([*git, 'status', '--porcelain=v1', '-z', '--untracked-files=all',
                                     '--ignored=matching', '--ignore-submodules=none'], timeout=120)
    if state != f' M {NGINX}\0?? {INTENT}\0'.encode():
        return None
    return data


def in_use(p, containers):
    if contains_live_path(p, live_paths(containers)):
        return True
    if any(Path(m['Source']).resolve() in p.parents for c in containers
           for m in c.get('Mounts', []) if m.get('Type') == 'bind'):
        return True
    # Git ignores empty directories, including empty bind mounts.
    mounts = Path('/proc/self/mountinfo').read_text().splitlines()
    if contains_live_path(p, (Path(line.split()[4].replace('\\040', ' ')) for line in mounts)):
        return True
    for fd in Path('/proc').glob('[0-9]*/fd/*'):
        try:
            if os.readlink(fd).startswith(str(p) + '/'):
                return True
        except (FileNotFoundError, ProcessLookupError):
            continue
    return False


def remove_verified(repo, p, data):
    intent, link = p / INTENT, p / NGINX
    meta = intent.lstat()
    if (intent.is_symlink() or intent.read_bytes() != data.encode()
            or not link.is_symlink() or os.readlink(link) != STANDALONE):
        raise RuntimeError('Generated files changed before removal')
    intent.unlink()
    try:
        run('git', '-C', str(p), 'restore', '--source=HEAD', '--worktree', '--', NGINX)
        run('git', '-C', str(repo), 'worktree', 'remove', str(p), timeout=180)
    finally:
        # If Git refused the removal, put back only our generated changes.
        if (p / '.git').is_file():
            if link.is_symlink() and os.readlink(link) == DISCONNECTED:
                link.unlink()
                link.symlink_to(STANDALONE)
            if not os.path.lexists(intent):
                with intent.open('xb') as f:
                    f.write(data.encode())
                os.chmod(intent, meta.st_mode & 0o777)
                os.utime(intent, ns=(meta.st_atime_ns, meta.st_mtime_ns))


def pressure_worktrees(repo, evidence_dir, execute, minimum_age_days=1):
    """Under the production lock, recover headroom from proven old source copies only."""
    before = free_mib(repo.parent)
    report = {'beforeMiB': before, 'reserveMiB': RESERVE_MIB, 'execute': execute,
              'worktrees': [], 'removedWorktrees': [], 'kept': {}}
    if before < RESERVE_MIB:
        cutoff = time.time() - minimum_age_days * 86400
        evidence = read_evidence(evidence_dir, strict=True)
        releases, last_tag = successful_releases(evidence)
        containers, _, protected = inventory(repo, evidence_dir, evidence=evidence)
        ordered = sorted(releases, key=releases.get)
        if len(ordered) < 3:
            raise RuntimeError('Incomplete release history')
        rollback_floor = releases[ordered[-3]]
        # A recent tag may be the current version or either rollback. Only
        # proceed once three newer distinct SHAs and the age window cover it.
        if last_tag is not None and (last_tag >= rollback_floor or last_tag > cutoff):
            report['kept']['tag'] = 'unresolved release in rollback or minimum-age window'
            ordered = []
        protected.update(rev for rev in ordered if releases[rev] >= rollback_floor)
        api = next(c for c in containers if c['Name'] == '/prdagent-api')
        running = api['Config']['Labels']['org.opencontainers.image.revision']
        if running not in releases:
            raise RuntimeError('No successful receipt for running API')
        for rev in ordered:
            if free_mib(repo.parent) >= RESERVE_MIB:
                break
            p = repo.parent / ('prd_agent_release_' + rev)
            if rev in protected or releases[rev] > cutoff or p.is_symlink() or not p.is_dir():
                continue
            if in_use(p, containers) or subprocess.run(
                    ['git', '-C', str(repo), 'merge-base', '--is-ancestor', rev, running], timeout=30).returncode:
                report['kept'][rev] = 'in use or outside running history'
                continue
            data = verified_checkout(repo, p, rev, cutoff)
            if data is None:
                report['kept'][rev] = 'not an untouched old release checkout'
                continue
            report['worktrees'].append(rev)
            if not execute:
                continue
            fresh = read_evidence(evidence_dir, strict=True)
            current, _, latest = inventory(repo, evidence_dir, evidence=fresh)
            if (successful_releases(fresh) != (releases, last_tag) or latest - protected
                    or rev in latest or verified_checkout(repo, p, rev, cutoff) != data or in_use(p, current)):
                raise RuntimeError('Live state changed; stopping pressure cleanup')
            if free_mib(repo.parent) >= RESERVE_MIB:
                break
            remove_verified(repo, p, data)
            report['removedWorktrees'].append(rev)
            print('Removed verified source checkout: ' + rev, flush=True)
    report['afterMiB'] = free_mib(repo.parent)
    print(json.dumps(report), flush=True)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', required=True)
    parser.add_argument('--evidence-dir', required=True)
    parser.add_argument('--lock', default='/run/lock/prd-agent-production.lock')
    parser.add_argument('--minimum-age-days', type=int, help='Defaults to 7 days, or 1 for pressure-only checks')
    parser.add_argument('--pressure-worktrees-only', action='store_true',
                        help='Only verified source checkouts over 24h old below 8 GiB free; no images or static files')
    parser.add_argument('--execute', action='store_true')
    parser.add_argument('--json-out')
    args = parser.parse_args()
    if args.minimum_age_days is None:
        args.minimum_age_days = 1 if args.pressure_worktrees_only else 7
    if args.minimum_age_days < 1:
        parser.error('minimum age must be at least one day')
    if args.pressure_worktrees_only and args.json_out:
        parser.error('Pressure-only checks write to the service journal, not the daily inventory')
    repo = Path(args.repo).resolve(strict=True)
    if Path(run('git', '-C', str(repo), 'rev-parse', '--show-toplevel')).resolve() != repo:
        raise RuntimeError('Expected Git root')
    lock = open(args.lock, 'a')
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print('Skipped: production release/maintenance lock is held')
        return
    if args.pressure_worktrees_only:
        pressure_worktrees(repo, Path(args.evidence_dir), args.execute, args.minimum_age_days)
        return
    containers, static, protected = inventory(repo, Path(args.evidence_dir))
    paths = live_paths(containers)
    records = run('git', '-C', str(repo), 'worktree', 'list', '--porcelain').split('\n\n')
    registered = {}
    for rec in records:
        fields = dict(line.split(' ', 1) for line in rec.splitlines() if ' ' in line)
        if fields.get('worktree') and fields.get('HEAD'):
            registered[Path(fields['worktree']).resolve()] = fields['HEAD']
    cutoff = time.time() - args.minimum_age_days * 86400
    candidates, kept = [], {}
    for path in sorted(repo.parent.glob('prd_agent_release_*')):
        resolved = path.resolve()
        reason = None
        if path.is_symlink() or resolved.parent != repo.parent or not WORKTREE.fullmatch(path.name):
            reason = 'unsafe path'
        elif resolved not in registered:
            reason = 'not a registered worktree'
        elif registered[resolved] in protected:
            reason = 'running/rollback revision'
        elif contains_live_path(resolved, paths):
            reason = 'container/process path'
        elif (path / '.git').stat().st_mtime > cutoff:
            reason = 'younger than minimum age'
        if reason:
            kept[path.name] = reason
        else:
            candidates.append(path)
    images = [json.loads(line) for line in run('docker', 'image', 'ls', '--no-trunc', '--format', '{{json .}}').splitlines()]
    image_refs = image_candidates(images, protected, {c['Image'] for c in containers})
    # Static entries can also accumulate; keep current/previous and rollback revisions.
    static_candidates = []
    static_root = static / '.releases'
    for p in sorted(static_root.glob('sha-*')):
        match = re.fullmatch(r'sha-([0-9a-f]{40})-[A-Za-z0-9-]+', p.name)
        if (match and not p.is_symlink() and p.is_dir() and p.stat().st_mtime <= cutoff
                and match[1] not in protected and not contains_live_path(p.resolve(), paths)):
            static_candidates.append(p)
    report = {'at': dt.datetime.now(dt.timezone.utc).isoformat(), 'execute': args.execute,
              'protectedRevisions': sorted(protected), 'worktrees': [str(p) for p in candidates],
              'images': image_refs, 'staticVersions': [str(p) for p in static_candidates], 'kept': kept,
              'removedWorktrees': [], 'removedImages': [], 'removedStaticVersions': []}
    print(json.dumps({'protectedRevisions': sorted(protected), 'plannedWorktrees': len(candidates),
                      'plannedImages': len(image_refs), 'plannedStaticVersions': len(static_candidates)}, ensure_ascii=False), flush=True)
    if args.execute:
        # Re-read all live protections under the deployment lock before each removal.
        for p in candidates:
            current, _, latest = inventory(repo, Path(args.evidence_dir))
            if registered[p.resolve()] in latest or contains_live_path(p.resolve(), live_paths(current)):
                raise RuntimeError('Live state changed; stopping reclamation')
            # fast.sh leaves this generated, non-secret intent marker untracked.
            # Remove only this exact marker; Git still refuses every other dirty file.
            intent = p / '.prd-agent-release-intent.env'
            if intent.is_file() and not intent.is_symlink():
                intent.unlink()
            # exec_dep.sh switches this tracked symlink for standalone operation.
            # Normalize only that exact generated value; preserve every other source edit.
            nginx = p / 'deploy/nginx/conf.d/default.conf'
            if nginx.is_symlink() and os.readlink(nginx) == 'branches/_standalone.conf':
                entry = run('git', '-C', str(p), 'ls-files', '-s', '--', 'deploy/nginx/conf.d/default.conf')
                if entry.startswith('120000 '):
                    run('git', '-C', str(p), 'restore', '--source=HEAD', '--', 'deploy/nginx/conf.d/default.conf')
            # No --force: refuse dirty/untracked/locked worktrees, never delete user changes.
            try:
                run('git', '-C', str(repo), 'worktree', 'remove', str(p), timeout=180)
                report['removedWorktrees'].append(str(p))
                print('Removed worktree: '+p.name, flush=True)
            except subprocess.CalledProcessError:
                report['kept'][p.name] = 'git refused removal (modified/untracked files or lock)'
                print('Kept dirty/locked worktree: '+p.name, flush=True)
        for p in static_candidates:
            current, _, latest = inventory(repo, Path(args.evidence_dir))
            revision = re.search(r'sha-([0-9a-f]{40})', p.name)[1]
            if revision in latest or contains_live_path(p.resolve(), live_paths(current)):
                raise RuntimeError('Static state changed; stopping reclamation')
            shutil.rmtree(p)
            report['removedStaticVersions'].append(str(p))
        for ref in image_refs:
            current, _, latest = inventory(repo, Path(args.evidence_dir))
            if ref.rsplit('sha-', 1)[1] in latest:
                raise RuntimeError('Image protection changed; stopping reclamation')
            try:
                # No --force, no prune, no volume commands.
                run('docker', 'image', 'rm', ref)
                report['removedImages'].append(ref)
            except subprocess.CalledProcessError:
                report['kept'][ref] = 'docker refused removal'
    if args.json_out:
        output = Path(args.json_out)
        tmp = output.with_suffix('.tmp')
        tmp.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
        os.chmod(tmp, 0o600)
        tmp.replace(output)
    print(json.dumps({k:len(report[k]) for k in ('removedWorktrees','removedImages','removedStaticVersions')}))


if __name__ == '__main__':
    main()
