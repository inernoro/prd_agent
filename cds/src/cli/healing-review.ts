/**
 * Single-use, external worker. Standard output carries only a fixed diagnosis, paths and commit IDs.
 * A trusted host attaches a coding agent and a separate publisher over JSON Lines.
 * Neither their credentials nor an execution endpoint belong in the CDS web process.
 */
import { pathToFileURL } from 'node:url';
import { openInvestigations, type InvestigationLease } from '../services/healing-investigations.js';
import { HEARTBEAT_MS } from '../services/healing-queue.js';
import { publish, type PublishRequest } from './healing-publish.js';
import { withReviewRepository } from './healing-github.js';
import { checkout, checkCommit, type CommitInput, ensure, readProposal, runChecks, scopes } from './healing-verification.js';

type Lease = InvestigationLease;
type Verified = { lease: Lease; reproduction: string; fix: string; tests: string[]; required: string[]; assertions: number };
type Response = CommitInput & { head?: string; number?: number };
type Request =
  | { stage: 'test' | 'fix'; base: string; task: Lease['work']; allowed: string[] }
  | PublishRequest;
export type Adapter = (message: Request) => Promise<Response>;

export async function review(branch: string, base: string, claim: () => Promise<Lease | undefined>, request: Adapter,
  limit = 1, verifier = { checkout, checkCommit, runChecks, readProposal }) {
  ensure(Number.isInteger(limit) && limit >= 1 && limit <= 3, 'invalid_batch_size');
  await verifier.checkout(branch, base);
  const active = new Set<Lease>();
  const verified: Verified[] = [];
  let head = base;
  let publishing = false;
  let stopped = false;
  const renew = async () => {
    for (const lease of active) {
      if (!await lease.renew() && active.has(lease)) stopped = true;
    }
    ensure(!stopped, 'lease_lost');
  };
  let timer: NodeJS.Timeout;
  const heartbeat = () => {
    timer = setTimeout(() => {
      void renew().then(() => { if (!stopped) heartbeat(); }, () => { stopped = true; });
    }, HEARTBEAT_MS).unref();
  };
  heartbeat();
  try {
    while (active.size < limit) {
      const lease = await claim();
      if (!lease) break;
      active.add(lease);
      const task = lease.work;
      const { tests, fixes } = scopes[task.code];
      const baseline = await verifier.runChecks(tests, 'baseline');
      await verifier.checkout(branch, head);
      const commit = async (stage: 'test' | 'fix', allowed: string[]) => {
        await renew();
        const response = await request({ stage, base: head, task, allowed: [...allowed] });
        const next = response.head;
        ensure(typeof next === 'string' && /^[a-f0-9]{40}$/.test(next), 'missing_commit');
        await renew();
        const files = await verifier.checkCommit(branch, head, next, allowed, task.code, response);
        head = next;
        return files;
      };
      const changedTests = await commit('test', tests);
      const reproduction = head;
      const failures = await verifier.runChecks(changedTests);
      await verifier.checkout(branch, head);
      ensure(await lease.advance('reproduced'), 'lease_lost');
      await commit('fix', fixes);
      ensure(await lease.advance('verifying'), 'lease_lost');
      // The writer chooses where to reproduce the issue. The verifier owns the full regression scope.
      const required = [...new Set([...baseline, ...failures])];
      await verifier.runChecks(tests, required);
      await verifier.checkout(branch, head);
      ensure(await lease.advance('verified'), 'lease_lost');
      verified.push({ lease, reproduction, fix: head, tests, required, assertions: failures.length });
    }
    if (!verified.length) return { processed: 0 };
    // A later fix must not invalidate an earlier case in the same proposal.
    if (verified.length > 1) {
      const tests = [...new Set(verified.flatMap(v => v.tests))];
      const required = [...new Set(verified.flatMap(v => v.required))];
      await verifier.runChecks(tests, required);
    }
    await verifier.checkout(branch, head);
    await renew();
    for (const { lease, reproduction, fix, assertions } of verified) {
      ensure(await lease.prepare(head, { reproduction, fix, assertions }), 'lease_lost');
    }
    publishing = true;
    const attempts = verified.map(v => v.lease.attemptId);
    const { number } = await request({ stage: 'publish', base: 'main', repo: 'inernoro/prd_agent', head, branch, attempts,
      changes: verified.map(({ lease, reproduction, fix, assertions }) => ({
        title: lease.work.title, reproduction, fix, assertions,
      })) });
    ensure(number && Number.isSafeInteger(number) && number > 0, 'missing_proposal');
    await verifier.checkout(branch, head);
    const proposal = await verifier.readProposal(number, branch, head, attempts);
    await renew();
    for (const { lease } of verified) {
      ensure(await lease.submit(proposal), 'lease_lost');
      active.delete(lease);
    }
    return { processed: verified.length, ...proposal };
  } catch (error) {
    // Retrying an unknown push/PR result could create a second remote side effect.
    await Promise.allSettled([...active].map(lease => publishing ? lease.block() : lease.fail()));
    throw error;
  } finally {
    stopped = true;
    clearTimeout(timer!);
  }
}

// Bound a JSON line while reading, including when the writer disconnects without sending its delimiter.
export async function* replyLines(input: AsyncIterable<Buffer>) {
  let parts: Buffer[] = [], bytes = 0;
  for await (const chunk of input) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      bytes += part.length;
      ensure(bytes <= 4 * 1024 * 1024, 'reply_too_large');
      parts.push(part);
      if (end < 0) break;
      yield Buffer.concat(parts).toString('utf8');
      parts = [];
      bytes = 0;
      start = end + 1;
    }
  }
  ensure(!bytes, 'incomplete_reply');
}

export function stdio() {
  const replies = replyLines(process.stdin);
  const request: Adapter = async message => {
    process.stdout.write(JSON.stringify(message) + '\n');
    let timer: NodeJS.Timeout;
    try {
      const reply = await Promise.race([replies.next(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('agent_timeout')), 45 * 60_000);
      })]);
      ensure(!reply.done, 'agent_disconnected');
      return JSON.parse(reply.value);
    } finally { clearTimeout(timer!); }
  };
  return { request, close() { process.stdin.destroy(); } };
}

async function main() {
  ensure(process.env.CDS_HEALING_AGENT !== '0' && process.env.CDS_HEALING !== '0', 'review_disabled');
  const { CDS_HEALING_REVIEW_URI: uri, CDS_HEALING_REVIEW_PROJECT: project, CDS_HEALING_REVIEW_BASE: base } = process.env;
  const branch = process.env.CDS_HEALING_REVIEW_BRANCH;
  const github = process.argv[3] === '--github';
  ensure(process.argv[2] === '--stdio' && process.argv.length === (github ? 4 : 3) && uri && project && base && branch,
    'missing_review_configuration');
  const desk = openInvestigations(uri, project);
  const channel = stdio();
  try {
    const adapter: Adapter = message => github && message.stage === 'publish'
      ? publish(message, base) : channel.request(message);
    const result = await withReviewRepository(branch, base, () => review(branch, base, () => desk.claim(project), adapter));
    process.stdout.write(JSON.stringify({ stage: 'done', ...result }) + '\n');
  } finally {
    channel.close();
    await desk.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    const reason = error instanceof Error && /^[a-z_]{3,48}$/.test(error.message) ? error.message : 'review_failed';
    process.stderr.write(JSON.stringify({ stage: 'stopped', reason }) + '\n');
    process.exitCode = 1;
  });
}
