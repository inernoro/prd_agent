import { retiredExtraIds } from './branch-retirement.js';
import type { BranchEntry, IShellExecutor, PreviewReclaimRecord, ServiceState } from '../types.js';
import { shellQuoteArg } from './secure-database-cli.js';
import { serviceRuntimeRefs } from './service-runtime.js';

const DAY = 86_400_000;
const objectId = /^[a-f0-9]{64}$/;
export function rememberReclaim(branch: BranchEntry, item: PreviewReclaimRecord) {
  branch.previewReclaims = [item, ...(branch.previewReclaims || [])].slice(0, 20);
}

export function previewCandidates(branch: BranchEntry, now: number): ServiceState[] {
  const cutoff = now - DAY;
  if (!branch.archive || !(Date.parse(branch.archive.archivedAt) < cutoff)
    || !(Date.parse(branch.archive.retireAt) > now) || !branch.projectId || !branch.lastDeploymentRunId
    || branch.status !== 'idle' || Object.keys(branch.replicaSets || {}).length
    || [branch.lastAccessedAt, branch.lastPushAt, branch.lastDeployAt, branch.lastStoppedAt]
      .some(value => value != null && !(Date.parse(value) < cutoff))) return [];
  return Object.values(branch.services).filter(svc =>
    !retiredExtraIds(branch).includes(svc.profileId) && svc.status === 'stopped' && !svc.runtimeKind && !svc.sourceCheckoutPath && !svc.pendingRuntime
    && !svc.servingRuntime && !svc.retainedRuntimes?.length && !svc.previewRecovery
    && !!svc.containerName && objectId.test(svc.containerId || '')
    && /^(?:ghcr\.io|docker\.cnb\.cool)\/[a-z0-9._/-]+(?::(?:sha-)?[a-f0-9]{40}(?:@sha256:[a-f0-9]{64})?|@sha256:[a-f0-9]{64})$/.test(svc.deployedImage || '')
    && !branch.previewReclaims?.some(row => row.containerId === svc.containerId && row.result !== 'cancelled')
    && !Object.values(branch.services).some(other => other !== svc && serviceRuntimeRefs(other).some(ref =>
      ref.containerId === svc.containerId || ref.containerName === svc.containerName)));
}

// Do not inspect environment variables, log contents or volume paths.
const format = '{"id":{{json .Id}},"name":{{json .Name}},"image":{{json .Config.Image}},"state":{{json .State.Status}},'
  + '"running":{{json .State.Running}},"finished":{{json .State.FinishedAt}},"mounts":{{len .Mounts}},'
  + '"restart":{{json .HostConfig.RestartPolicy.Name}},'
  + ['managed', 'type', 'instance', 'project.id', 'branch.id', 'profile.id', 'protected']
    .map(key => `"${key}":{{json (index .Config.Labels "cds.${key}")}}`).join(',') + '}';

export type PreviewPressure = {
  shell: IShellExecutor;
  instance: string;
  usage: () => number | null;
};

export async function releaseArchivedPreview(opts: PreviewPressure, branch: BranchEntry, svc: ServiceState,
  now: () => number, fence: () => void, persist: (entry: PreviewReclaimRecord) => Promise<void>) {
  const id = svc.containerId;
  const image = svc.deployedImage;
  if (!id || !objectId.test(id) || !opts.instance || !image || !previewCandidates(branch, now()).includes(svc)) return;
  const usage = opts.usage();
  if (usage == null || !Number.isFinite(usage) || usage < 85 || usage > 100) return;
  const inspect = async () => {
    const probe = await opts.shell.exec(`docker container inspect --format ${shellQuoteArg(format)} ${id}`,
      { timeout: 5000, executionLane: 'observation' });
    if (probe.exitCode !== 0) return false;
    const o = JSON.parse(probe.stdout);
    return o.id === id && o.name === '/' + svc.containerName && o.image === image && o.state === 'exited'
      && o.running === false && o.mounts === 0 && o.restart === 'no' && o.managed === 'true'
      && o.type === 'app' && o.instance === opts.instance && o['project.id'] === branch.projectId
      && o['branch.id'] === branch.id && o['profile.id'] === svc.profileId && !o.protected
      && Date.parse(o.finished) > 0 && Date.parse(o.finished) < now() - DAY;
  };
  if (!await inspect()) return;
  fence();
  if (!previewCandidates(branch, now()).includes(svc) || svc.containerId !== id || svc.deployedImage !== image) return;
  const item: PreviewReclaimRecord = { at: new Date(now()).toISOString(), containerId: id, profileId: svc.profileId,
    usedPercent: usage, cause: 'disk', result: 'pending', reason: `Docker 磁盘已用 ${usage}%，归档与停止均超过 24 小时` };
  rememberReclaim(branch, item);
  // A failed or interrupted flush must leave the container untouched.
  await persist(item);
  let result: PreviewReclaimRecord['result'] = 'cancelled';
  try {
    if (!await inspect()) return;
    fence();
    const latest = opts.usage();
    if (latest == null || !Number.isFinite(latest) || latest < 85 || latest > 100
      || svc.status !== 'stopped' || svc.containerId !== id || svc.deployedImage !== image) return;
    // Docker itself rejects a concurrent start. No force, no volumes, no name lookup.
    result = 'unconfirmed';
    const ack = await opts.shell.exec(`docker container rm ${id}`, { timeout: 10_000 });
    if (ack.exitCode === 0 && ack.stdout.trim() === id) result = 'removed';
  } finally {
    item.result = result;
    await persist(item);
  }
}
