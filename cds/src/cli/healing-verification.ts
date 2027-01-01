// Trusted verifier with no access to the writer's checkout. Never imported into createServer().
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { queryRoute, stopRoute, type InvestigationCode } from '../shared/healing.js';
import { git, github, repo, storeObject } from './healing-github.js';

const execute = promisify(execFile);
const test = 'cds/tests/';
const source = 'cds/src/';
const shared = [source + 'shared/healing.ts', source + 'services/healing-sources.ts',
  source + 'services/healing-day.ts', source + 'services/healing-agent.ts', 'cds/web/src/pages/status/healing-live.ts'];
const routes = [source + 'routes/branches.ts', source + 'services/api-incidents.ts'];
const http = [test + 'routes/healing.test.ts', test + 'services/api-incidents.test.ts'];
const classifier = 'services/deployment-failure-classifier';
const day = test + 'services/healing-day.test.ts';

export const scopes = {
  branch_stop_partial: { tests: [...http, day], fixes: [...routes, ...shared] },
  'runtime.network.unconfirmed': {
    tests: [test + classifier + '.test.ts', day, test + 'services/service-replacement-container.test.ts'],
    fixes: [source + classifier + '.ts', ...shared],
  },
  'cds.operation.busy': {
    tests: [...http, day, test + classifier + '.test.ts'],
    fixes: [...routes, ...shared, source + classifier + '.ts'],
  },
} satisfies Record<InvestigationCode, { tests: string[]; fixes: string[] }>;

export function ensure(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason);
}

export async function checkout(branch: string, expected: string) {
  // The first checkout runs before claim(), so missing trust configuration never consumes an attempt.
  ensureTrustedImage(process.env.CDS_HEALING_REVIEW_IMAGE);
  ensure(/^codex\/cds-healing-[a-z0-9][a-z0-9-]{0,69}$/.test(branch) && /^[a-f0-9]{40}$/.test(expected), 'invalid_checkout');
  ensure(await git('symbolic-ref', 'HEAD') === 'refs/heads/' + branch &&
    await git('rev-parse', 'HEAD') === expected, 'checkout_changed');
}

export function changedFiles(raw: string, allowed: string[]) {
  // --raw --no-renames --no-abbrev. Only ordinary tracked files, no deletes, symlinks or mode changes.
  const files = raw.split('\n').map(line => {
    const name = /^:100644 100644 [a-f0-9]{40} [a-f0-9]{40} M\t([^\t\n]+)$/.exec(line)?.[1];
    ensure(name && allowed.includes(name), 'outside_review_scope');
    return name;
  });
  return files;
}

// branches.ts is shared with deployment and lifecycle management. Restrict even an allowed change to its own handler.
export function outsideHandler(text: string, code: InvestigationCode) {
  const route = code === 'branch_stop_partial' ? stopRoute : code === 'cds.operation.busy' ? queryRoute : undefined;
  ensure(route, 'outside_review_scope');
  const signature = "  router.post('" + route + "', async (req, res) => {";
  const start = text.indexOf(signature);
  const end = text.indexOf('\n  });', start);
  ensure(start >= 0 && start === text.lastIndexOf(signature) && end > start, 'unknown_handler');
  return text.slice(0, start + signature.length) + text.slice(end);
}

export interface CommitInput { commit?: string; files?: Record<string, string> }

// Rebuild just the allowed UTF-8 blobs. No filesystem paths, Git metadata, archive or pack from the writer.
export async function checkCommit(branch: string, parent: string, head: string, allowed: string[], code: InvestigationCode,
  { commit, files: contents }: CommitInput) {
  await checkout(branch, parent);
  ensure(/^[a-f0-9]{40}$/.test(head) && typeof commit === 'string' && commit.length <= 65_536 &&
    contents && typeof contents === 'object' && !Array.isArray(contents), 'missing_commit_data');
  const entries = Object.entries(contents);
  ensure(entries.length && entries.every(([name, value]) => allowed.includes(name) &&
    typeof value === 'string' && !value.includes('\0')), 'outside_review_scope');
  await git('read-tree', parent);
  for (const [name, value] of entries) {
    const blob = await storeObject('blob', value);
    await git('update-index', '--cacheinfo', '100644', blob, name);
  }
  const tree = await git('write-tree');
  ensure(commit.startsWith('tree ' + tree + '\nparent ' + parent + '\nauthor ') &&
    await storeObject('commit', commit) === head, 'commit_mismatch');
  ensure(await git('show', '-s', '--format=%P', head) === parent, 'unexpected_commit_parent');
  await git('diff', '--check', parent, head);
  const files = changedFiles(await git('diff', '--raw', '--no-renames', '--no-abbrev', parent, head), allowed);
  if (files.includes(routes[0])) {
    const outside = async (sha: string) => outsideHandler(await git('cat-file', 'blob', sha + ':' + routes[0]), code);
    ensure(await outside(parent) === await outside(head), 'outside_review_scope');
  }
  await git('update-ref', 'HEAD', head, parent);
  return files;
}

interface Report {
  success: boolean;
  numFailedTests: number;
  testResults: Array<{ name: string; assertionResults: Array<{
    fullName: string; status: string; failureMessages: string[];
  }> }>;
}

export function evaluateReport(report: Report, files: string[], exit: number, expected?: string[] | 'baseline', root = path.resolve('..')) {
  const green = expected !== undefined;
  const remaining = new Set(files);
  const passed = new Set<string>();
  const failed = new Set<string>();
  for (const suite of report.testResults) {
    const name = path.relative(root, suite.name);
    ensure(remaining.delete(name) && suite.assertionResults.length, 'unexpected_test_suite');
    for (const item of suite.assertionResults) {
      const key = name + '\n' + item.fullName;
      if (item.status === 'passed') passed.add(key);
      if (item.status !== 'failed') continue;
      ensure(item.failureMessages.length && item.failureMessages.every(m => /^AssertionError\b/.test(m)), 'non_assertion_failure');
      failed.add(key);
    }
  }
  ensure(!remaining.size && report.numFailedTests === failed.size, 'incomplete_test_results');
  if (expected === 'baseline') {
    ensure(exit === 0 && report.success && !failed.size && passed.size, 'baseline_failure');
    return [...passed];
  }
  if (green) {
    ensure(exit === 0 && report.success && !failed.size && expected.length &&
      expected.every(name => passed.has(name)), 'regression_not_verified');
    return expected;
  }
  ensure(exit === 1 && !report.success && failed.size, 'no_reproduction');
  return [...failed].sort();
}

const suites = new Set(Object.values(scopes).flatMap(scope => scope.tests));

function ensureTrustedImage(image?: string): asserts image is string {
  ensure(image && /^sha256:[a-f0-9]{64}$/.test(image), 'untrusted_review_image');
}

// The image contains only the trusted runtime and locked dependencies, built before assigning the task.
// Send tracked input via stdin, never a bind mount. Scratch files, process IDs and the loopback network
// are private to the container. Do not inherit Docker CLI proxy settings from the host's home directory.
export function sandboxArgs(image: string | undefined, files: string[], cid: string) {
  ensureTrustedImage(image);
  ensure(files.length && files.every(file => suites.has(file)), 'outside_review_scope');
  return ['run', '--rm', '--pull=never', '--cidfile', cid, '--interactive', '--init',
    '--network=none', '--read-only', '--user=1000:1000', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--no-healthcheck', '--log-driver=none', '--pids-limit=128', '--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=256m',
    '--workdir=/tmp', '--entrypoint=/usr/bin/env', image,
    '-i', 'HOME=/tmp', 'TMPDIR=/tmp', 'LANG=C.UTF-8', 'CI=1', 'PATH=/usr/local/bin:/usr/bin:/bin',
    '/bin/sh', '-ceu', [
      'tar -xf -',
      'cd cds',
      'ln -s /opt/cds/node_modules node_modules',
      'ln -s /opt/cds/web/node_modules web/node_modules',
      'exec timeout -k 3s 220s node node_modules/vitest/vitest.mjs run "$@" --maxWorkers=1 --minWorkers=1 --no-cache --silent --reporter=json',
    ].join('\n'), 'healing-check', ...files.map(file => file.slice(4))];
}

/** No host fallback. Only the container's bounded JSON report and its exit status reach the verifier. */
export async function runChecks(files: string[], expected?: string[] | 'baseline') {
  const home = await mkdtemp(path.join(tmpdir(), 'healing-check-'));
  const cid = path.join(home, 'cid');
  const env = { HOME: home, DOCKER_CONFIG: home, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8',
    DOCKER_HOST: process.env.DOCKER_HOST || 'unix:///var/run/docker.sock' };
  try {
    const args = sandboxArgs(process.env.CDS_HEALING_REVIEW_IMAGE, files, cid);
    ensure(env.DOCKER_HOST.startsWith('unix:///'), 'local_review_engine_required');
    const archive = path.join(home, 'source.tar');
    const head = await git('rev-parse', 'HEAD');
    ensure(/^[0-9a-f]{40}$/.test(head), 'invalid_checkout');
    await git('archive', '--format=tar', '--output=' + archive, head, '--',
      'cds/src', 'cds/tests/helpers', 'cds/web/src/pages/status/healing-live.ts', 'cds/package.json',
      'cds/web/package.json', 'cds/vitest.config.ts', 'cds/tsconfig.json', ...files);
    const child = execute('docker', args, { env, timeout: 240_000, maxBuffer: 2_000_000 });
    const output = child.then(({ stdout }) => ({ stdout, exit: 0 }), (error: { code?: number; stdout?: string }) => {
      if (error.code === 1 && error.stdout) return { stdout: error.stdout, exit: 1 };
      throw new Error('review_sandbox_failed');
    });
    const [result] = await Promise.all([output, pipeline(createReadStream(archive), child.child.stdin!)]);
    return evaluateReport(JSON.parse(result.stdout), files, result.exit, expected, '/tmp');
  } finally {
    // A disconnected Docker client may have left the short-lived container running.
    try {
      const id = (await readFile(cid, 'utf8').catch(() => '')).trim();
      if (/^[0-9a-f]{64}$/.test(id))
        await execute('docker', ['rm', '-f', id], { env, timeout: 10_000 }).catch(() => {});
    } finally { await rm(home, { recursive: true, force: true }); }
  }
}

interface Ref { repo: { full_name: string }; ref: string; sha: string }
export function confirmProposal(result: { number: number; state: string; draft: boolean; merged: boolean;
  auto_merge: unknown; base: Ref; head: Ref }, number: number, branch: string, sha: string) {
  ensure(result.number === number && result.state === 'open' && result.draft === false && result.merged === false && result.auto_merge === null &&
    result.base.repo.full_name === repo && result.base.ref === 'main' && result.head.repo.full_name === repo &&
    result.head.ref === branch && result.head.sha === sha, 'proposal_mismatch');
  return { number, sha };
}

// The publishing adapter has separate GitHub write authority. The verifier only needs pull-request read access.
export async function readProposal(number: number, branch: string, sha: string, attempts: string[]) {
  ensure(Number.isSafeInteger(number) && number > 0, 'invalid_proposal');
  const stdout = await github({ branch, head: sha, attempts })('confirm', 'repos/' + repo + '/pulls/' + number);
  return confirmProposal(JSON.parse(stdout), number, branch, sha);
}
