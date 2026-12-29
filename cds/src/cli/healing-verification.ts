// Trusted verifier in a disposable checkout. Never imported into createServer().
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { queryRoute, stopRoute, type InvestigationCode } from '../shared/healing.js';
import { github, repo } from './healing-github.js';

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

export async function git(...args: string[]) {
  const result = await execute('git', args, { timeout: 15_000, maxBuffer: 256_000 });
  return result.stdout.trimEnd();
}

export async function checkout(branch: string, expected: string) {
  ensure(/^codex\/cds-healing-[a-z0-9][a-z0-9-]{0,69}$/.test(branch) && /^[a-f0-9]{40}$/.test(expected), 'invalid_checkout');
  ensure(await git('rev-parse', '--show-prefix') === 'cds/' &&
    await git('branch', '--show-current') === branch && await git('rev-parse', 'HEAD') === expected &&
    !await git('status', '--porcelain', '--untracked-files=normal'), 'checkout_changed');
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

export async function checkCommit(branch: string, parent: string, head: string, allowed: string[], code: InvestigationCode) {
  await checkout(branch, head);
  ensure(await git('show', '-s', '--format=%P', head) === parent, 'unexpected_commit_parent');
  await git('diff', '--check', parent, head);
  const files = changedFiles(await git('diff', '--raw', '--no-renames', '--no-abbrev', parent, head), allowed);
  if (files.includes(routes[0])) {
    const outside = async (sha: string) => outsideHandler((await execute('git', ['cat-file', 'blob', sha + ':' + routes[0]],
      { timeout: 10_000, maxBuffer: 3_000_000 })).stdout, code);
    ensure(await outside(parent) === await outside(head), 'outside_review_scope');
  }
  return files;
}

interface Report {
  success: boolean;
  numFailedTests: number;
  testResults: Array<{ name: string; assertionResults: Array<{
    fullName: string; status: string; failureMessages: string[];
  }> }>;
}

export function evaluateReport(report: Report, files: string[], exit: number, expected?: string[] | 'baseline') {
  const green = expected !== undefined;
  const remaining = new Set(files);
  const passed = new Set<string>();
  const failed = new Set<string>();
  for (const suite of report.testResults) {
    const name = path.relative(path.resolve('..'), suite.name);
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

/** Only fixed commands and files selected from the scope above. The coding agent never supplies argv or test results. */
export async function runChecks(files: string[], expected?: string[] | 'baseline') {
  const home = await mkdtemp(path.join(tmpdir(), 'healing-check-'));
  try {
    const report = path.join(home, 'result.json');
    const opts = { timeout: 240_000, maxBuffer: 2_000_000,
      env: { HOME: home, TMPDIR: home, PATH: process.env.PATH, LANG: 'C.UTF-8', CI: '1' } };
    let exit = 0;
    try {
      await execute(process.execPath, ['node_modules/vitest/vitest.mjs', 'run',
        ...files.map(file => file.slice(4)), '--maxWorkers=1', '--minWorkers=1', '--reporter=json', '--outputFile=' + report], opts);
    } catch (err) {
      if ((err as { code?: number }).code !== 1) throw err;
      exit = 1;
    }
    return evaluateReport(JSON.parse(await readFile(report, 'utf8')), files, exit, expected);
  } finally { await rm(home, { recursive: true, force: true }); }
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
