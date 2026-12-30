import { createHash } from 'node:crypto';
import {
  dayCutoff, investigations, stopRoute, queryRoute, type HealingIssueSummary, type HealingLiveIssue, type HealingSubmission,
  type InvestigationCode, type InvestigationStatus, type ReviewProgress,
} from '../shared/healing.js';
import { fingerprint, HealingQueue, type HealingLease, type HealingSignal } from './healing-queue.js';
import { MongoHealingStore, type HealingStore } from './healing-store.js';

const deploy = '分支部署';

// No inference from generic 500/503, filenames, log substrings or time proximity.
function target(row: HealingIssueSummary) {
  if (!row.projectId || !row.branchId) return;
  const deployment = row.source === 'deployment' && row.operation === deploy;
  const http = row.source === 'http';
  const code = row.code;
  if (!(code === 'branch_stop_partial' && http && row.operation === 'POST ' + stopRoute ||
    code === 'runtime.network.unconfirmed' && deployment ||
    code === 'cds.operation.busy' && (deployment || http && row.operation === 'POST ' + queryRoute))) return;
  // No branch of one project can supply evidence to a worker for another project.
  return { code, projectId: row.projectId, branchId: code === 'cds.operation.busy' ? undefined : row.branchId,
    source: 'platform' as const, operation: '自愈调查', priority: code === 'cds.operation.busy' ? 2 as const : 1 as const,
    evidence: { at: row.lastSeenAt } };
}

export function investigationDatabase(project: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,159}$/.test(project)) throw new Error('invalid_investigation_project');
  return 'cds_investigation_' + createHash('sha256').update(project).digest('hex').slice(0, 32);
}

/** Each project has an independent database. Grant its worker access ONLY to that database.
 * The issue collection and credentials of the control plane are never needed by the worker. */
export function openInvestigations(uri: string, project: string) {
  return new HealingInvestigations(new MongoHealingStore(uri, investigationDatabase(project)), Date.now, project);
}

export function configuredInvestigations() {
  const raw = process.env.CDS_HEALING_REVIEW_PROJECTS?.trim();
  if (!raw) return;
  const uri = process.env.CDS_HEALING_REVIEW_URI;
  const projects = new Set(raw.split(',').map(key => key.trim()));
  if (!uri || projects.size > 8) throw new Error('invalid_investigation_configuration');
  for (const key of projects) investigationDatabase(key);
  return new Map([...projects].map(key => [key, openInvestigations(uri, key)]));
}

const sequence: ReviewProgress[] = ['diagnosing', 'reproduced', 'verifying', 'verified'];

function submission(sha: string, proof: HealingSubmission['proof']): HealingSubmission {
  if (!proof || ![sha, proof.reproduction, proof.fix].every(value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)) ||
    proof.reproduction === proof.fix || !Number.isSafeInteger(proof.assertions) || proof.assertions <= 0)
    throw new Error('unverified_proposal');
  return { sha, proof: { reproduction: proof.reproduction, fix: proof.fix, assertions: proof.assertions } };
}

export class HealingInvestigations {
  constructor(private readonly store: HealingStore, private readonly now = Date.now, private readonly project?: string) {}

  async observe(rows: HealingLiveIssue[], asOf: number) {
    const cutoff = dayCutoff(asOf);
    const groups = new Map<string, { signal: HealingSignal; branches: Set<string>; occurrences: number; deployments: number }>();
    for (const row of rows) {
      if (this.project && row.projectId !== this.project) continue;
      const signal = target(row);
      if (!signal || !(row.lastSeenAt >= cutoff && row.lastSeenAt <= asOf)) continue;
      const count = row.dayActivity?.reduce((n, [t, v]) => t >= cutoff && t <= asOf ? n + v : n, 0);
      if (!count || count < 1 || !Number.isSafeInteger(count)) continue;
      const key = fingerprint(signal);
      const group = groups.get(key) ?? { signal, branches: new Set<string>(), occurrences: 0, deployments: 0 };
      group.branches.add(row.branchId!);
      group.occurrences += count;
      if (row.source === 'deployment') group.deployments += count;
      group.signal.evidence.at = Math.max(group.signal.evidence.at, row.lastSeenAt);
      groups.set(key, group);
    }
    const queue = new HealingQueue(this.store, this.now, this.project);
    for (const [key, { signal, branches, occurrences, deployments }] of groups) {
      const previous = await this.store.read(key);
      const at = signal.evidence.at;
      if (previous) {
        // Do not extend terminal retention forever on continued incidents. No further write until expiry.
        if (previous.state === 'needs-human' || previous.history.at(-1)?.diagnosis?.proposal) continue;
        const last = previous.evidence.at(-1)?.scope;
        if (previous.lastSeenAt > at || previous.lastSeenAt === at && (last?.occurrences ?? 0) >= occurrences) continue;
      }
      // One snapshot per change, not one write per archived event. Stable batch id across restarts.
      signal.evidence.scope = { occurrences, deployments, branches: branches.size };
      await queue.append({ id: 'day-' + at + '-' + occurrences, events: [signal] });
    }
  }

  async status(row: HealingIssueSummary): Promise<InvestigationStatus | undefined> {
    const signal = target(row);
    if (!signal || this.project && this.project !== row.projectId) return;
    const stored = await this.store.read(fingerprint(signal));
    if (!stored || stored.projectId !== signal.projectId) return;
    const attempt = stored.history.at(-1);
    if (stored.state === 'diagnosed' && attempt?.diagnosis?.proposal) {
      const { number, sha, proof } = attempt.diagnosis.proposal;
      if (!Number.isSafeInteger(number) || number <= 0) throw new Error('invalid_proposal');
      return { stage: 'submitted', pr: { number, ...submission(sha, proof) } };
    }
    if (stored.state === 'diagnosing') return { stage: attempt?.progress ?? 'diagnosing' };
    if (stored.state === 'queued' || stored.state === 'needs-human') return { stage: stored.state };
  }

  async claim(project: string) {
    if (!project || this.project && project !== this.project) return;
    const queue = new HealingQueue(this.store, this.now, project);
    const take = () => queue.claim('CDS · 隔离调查');
    let lease = await take();
    const cutoff = dayCutoff(this.now());
    while (lease && lease.task.lastSeenAt < cutoff) {
      if (!await queue.block(lease)) return;
      lease = await take();
    }
    if (!lease) return;
    return this.handle(queue, lease);
  }

  private async handle(queue: HealingQueue, lease: HealingLease) {
    const { task } = lease;
    const code = task.code as InvestigationCode;
    const scope = task.evidence.at(-1)?.scope;
    if (!Object.hasOwn(investigations, code) || !scope ||
      task.lastSeenAt > this.now() || ![scope.branches, scope.occurrences, scope.deployments].every(Number.isSafeInteger)
      || scope.branches < 1 || scope.branches > scope.occurrences || scope.deployments < 0 || scope.deployments > scope.occurrences) {
      await queue.block(lease);
      return;
    }
    const { branches, occurrences, deployments } = scope;
    const { finding, nextStep, title } = investigations[code];
    const work = Object.freeze({ code, title, finding, nextStep, branches, occurrences, deployments });
    let index = 0;
    let pending: HealingSubmission | undefined;
    return {
      id: task.id, attemptId: task.attemptId, work,
      renew: () => queue.heartbeat(lease),
      fail: () => queue.fail(lease),
      block: () => queue.block(lease),
      async advance(step: ReviewProgress) {
        if (step !== sequence[index + 1]) throw new Error('invalid_investigation_transition');
        if (!await queue.heartbeat(lease, step)) return false;
        index++;
        return true;
      },
      async prepare(sha: string, proof: HealingSubmission['proof']) {
        if (pending || sequence[index] !== 'verified') throw new Error('unverified_proposal');
        const plan = submission(sha, proof);
        if (!await queue.prepare(lease, plan)) return false;
        pending = plan;
        return true;
      },
      async submit(pr: { number: number; sha: string }) {
        if (!pending || pending.sha !== pr.sha || !Number.isSafeInteger(pr.number) || pr.number <= 0)
          throw new Error('unverified_proposal');
        return queue.complete(lease, { area: 'infrastructure', finding, nextStep,
          evidence: `近 24 小时共 ${occurrences} 次，涉及 ${branches} 个分支，其中部署 ${deployments} 次。`,
          proposal: { number: pr.number, ...pending } });
      },
    };
  }

  close() { return this.store.close(); }
}

export type InvestigationLease = NonNullable<Awaited<ReturnType<HealingInvestigations['claim']>>>;
