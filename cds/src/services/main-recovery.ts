import { CACHE_CATALOG } from './cache-catalog.js';
import { hasBranchDeleteIntentReason } from './branch-wake-eligibility.js';
import fs from 'node:fs';
import path from 'node:path';
import type { BranchEntry, BuildProfile, InfraService, IShellExecutor, ServiceState } from '../types.js';
import { isRemoteExecutorOwned } from './executor-ownership.js';
import { fingerprint, legacySource } from './legacy-data.js';
import { inspectStoragePlan, profileStoragePlan, type DeploymentStoragePlan, type StorageBirthRequirements } from './deployment-storage-plan.js';
import type { ObservedContainer } from './preview-healing.js';

type Host = {
  shell: IShellExecutor; instance: string; network: string; repo: string; storageInstanceId?: string;
  births: (plan: DeploymentStoragePlan) => StorageBirthRequirements;
};
type Mount = { Type: string; Source: string; Destination: string; RW: boolean; Name?: string };
type Native = {
  Id: string; Name: string; Image: string; ref: string; labels: Record<string,string>;
  ports: Record<string, {HostPort: string}[]>; Mounts: Mount[];
  status: string; started: string; health?: string;
  networks?: Record<string,{NetworkID?:string}>;
};

async function inspect(host: Host, name: string): Promise<Native> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) throw Error('invalid-runtime');
  const fields = {Id:'.Id', Name:'.Name', Image:'.Image', ref:'.Config.Image', labels:'.Config.Labels',
    ports:'.HostConfig.PortBindings', networks:'.NetworkSettings.Networks', Mounts:'.Mounts', status:'.State.Status', started:'.State.StartedAt'};
  const format = '{' + Object.entries(fields).map(([key,v]) => '"' + key + '":{{json ' + v + '}}').join(',')
    + ',"health":{{if index .State "Health"}}{{json .State.Health.Status}}{{else}}null{{end}}}';
  const result = await host.shell.exec("docker container inspect --format '" + format + "' " + name,
    {timeout: 5000, executionLane: 'observation'});
  if (result.exitCode) throw Error('runtime-unconfirmed');
  return JSON.parse(result.stdout);
}

function matchesProject(host: Host, n: Native, project: string, name: string, port: number, target: number) {
  const l = n.labels;
  return n.Name === '/' + name && l['cds.managed'] === 'true'
    && l['cds.project.id'] === project && !!host.network && l['cds.network'] === host.network
    && port > 0 && n.ports?.[target + '/tcp']?.some(p => p.HostPort === String(port));
}

export function mainCandidate(b: BranchEntry, s: ServiceState) {
  if (b.branch !== 'main' || !b.projectId || b.deleting || b.archive || hasBranchDeleteIntentReason(b) || isRemoteExecutorOwned(b.executorId)
    || !['running','error','starting'].includes(b.status) || b.services[s.profileId] !== s || s.pendingRuntime
    || b.replicaSets?.[s.profileId] || s.staticWeb || s.runtimeKind === 'static' || !s.deployedImage
    || b.ciImageStatus === 'waiting' || ['idle','stopped','stopping','building','starting'].includes(s.status)) return false;
  // An older CI failure does not veto an already serving, SHA-confirmed release.
  if (b.ciImageStatus === 'failed' && (!b.ciTargetSha || !/^[a-f0-9]{40}$/i.test(b.ciTargetSha)
    || s.deployedImage.match(/:sha-([a-f0-9]{40})(?:@sha256:[a-f0-9]+)?$/i)?.[1] !== b.ciTargetSha)) return false;
  if (b.lastStopSource && b.lastStopSource !== 'cds' && b.lastStopSource !== 'crash'
    && !(Date.parse(b.lastReadyAt || '') > Date.parse(b.lastStoppedAt || ''))) return false;
  return true;
}

type Proof = { id:string; stop:string; infra:string; intent:string; proof:string; at:number };
function proofs(b: BranchEntry): Proof[] {
  if (!b.mainBootProofs) return [];
  if (Buffer.byteLength(b.mainBootProofs) > 65_000) throw Error('main-proof-capacity');
  const rows: Proof[] = JSON.parse(b.mainBootProofs);
  if (!Array.isArray(rows) || rows.length > 128 || !rows.every(row =>
    [row.id,row.stop,row.infra,row.intent,row.proof].every(value => /^[a-f0-9]{64}$/.test(value)) && Number.isSafeInteger(row.at))) {
    throw Error('main-proof-invalid');
  }
  return rows;
}

export function proofFor(b: BranchEntry,s: ServiceState) {
  return proofs(b).find(row => row.id === s.containerId);
}

// Crash attribution is shared by all siblings. It does not revoke the healthy
// observations of unrelated services. Every other stop must still match exactly.
const stopStamp = (b: BranchEntry) => fingerprint([b.lastStoppedAt,b.lastStopSource]);
function intent(b: BranchEntry, s: ServiceState, p: BuildProfile) {
  return fingerprint([b.projectId,b.id,b.branch,b.executorId,b.lastDeploymentRunId,
    s.profileId,s.containerName,s.hostPort,s.deployedImage,s.deployedMode,p.containerPort,p.dependsOn,p.cacheMounts]);
}

export function enrolled(b: BranchEntry, s: ServiceState, p: BuildProfile) {
  const row = proofFor(b,s);
  return !!row && mainCandidate(b,s) && row.intent === intent(b,s,p)
    && (b.lastStopSource === 'crash' || row.stop === stopStamp(b));
}

export function bootExit(found: ObservedContainer, boot: number, since: number) {
  const finished = Date.parse(found.finishedAt || '');
  return !found.running && found.exitCode === 255 && found.oomKilled === false
    && since < boot && since < finished && Math.abs(finished - boot) <= 120_000;
}

// A restart can recreate a missing bind source. Require the original inode, or a
// native storage proof for every volume. Never restart a mutable code checkout.
async function runtimeProof(host: Host, b: BranchEntry, s: ServiceState, p: BuildProfile, id: string, running: boolean) {
  const n = await inspect(host,id);
  const l = n.labels;
  const stopped = Date.parse(b.lastStoppedAt || '');
  // A partial CDS replacement can leave healthy siblings older than its stop stamp.
  // Only a completed later readiness or another verified sibling can supersede it.
  const partial = b.lastStopSource === 'cds' && (Date.parse(b.lastReadyAt || '') > stopped
    || proofs(b).some(row => row.at > stopped && row.id !== id
      && Object.values(b.services).some(other => other.containerId === row.id)));
  if (n.Id !== id || n.status !== (running ? 'running' : 'exited') || (running && n.health && n.health !== 'healthy')
    || l['cds.instance'] !== host.instance || !matchesProject(host,n,b.projectId,s.containerName,s.hostPort,p.containerPort)
    || l['cds.type'] !== 'app' || l['cds.branch.id'] !== b.id || l['cds.profile.id'] !== s.profileId
    || !/^sha256:[0-9a-f]{64}$/.test(n.Image) || (n.ref !== s.deployedImage && n.ref !== n.Image)
    || !(Date.parse(n.started) > 0) || (b.lastStopSource && b.lastStopSource !== 'crash' && !partial && !(Date.parse(n.started) > stopped))) {
    throw Error('runtime-ownership-unconfirmed');
  }
  if (n.ref === n.Image && n.ref !== s.deployedImage) {
    if (!s.deployedImage || !/^[a-zA-Z0-9][a-zA-Z0-9./_:@-]*$/.test(s.deployedImage)) throw Error('image-ref');
    const image = await host.shell.exec("docker image inspect --format '{{.Id}}' " + s.deployedImage,
      {timeout:5000,executionLane:'observation'});
    if (image.exitCode || image.stdout.trim() !== n.Image) throw Error('image-unconfirmed');
  }
  const declared = p.cacheMounts || [];
  if (!Array.isArray(n.Mounts)) throw Error('mount-inventory-missing');
  const native = n.Mounts.filter(m => m.Type !== 'tmpfs' || m.Destination !== '/tmp');
  const retired: unknown[] = [];
  for (const m of native.slice()) {
    if (declared.some(d => d.containerPath === m.Destination) || m.Type !== 'bind' || !m.RW
      || !legacySource(host.repo,m.Source) || !CACHE_CATALOG.some(c => c.hostSubdir === path.basename(m.Source)
        && c.containerPath === m.Destination)) continue;
    const st = fs.lstatSync(m.Source);
    if (!st.isDirectory() || fs.realpathSync(m.Source) !== m.Source) throw Error('retired-cache-unconfirmed');
    retired.push([m,st.dev,st.ino]);
    native.splice(native.indexOf(m),1);
  }
  if (native.length !== declared.length || new Set(declared.map(m => m.containerPath)).size !== declared.length) throw Error('mount-count');
  const pins = declared.map(m => {
    const actual = native.find(a => a.Destination === m.containerPath);
    if (!actual || actual.RW !== !m.readOnly) throw Error('mount-unconfirmed');
    if (m.kind === 'volume' && m.storage && actual.Type === 'volume' && actual.Name === m.hostPath) return actual;
    if (m.storage || actual.Type !== 'bind' || !legacySource(host.repo, actual.Source)
      || ![actual.Source,path.basename(actual.Source)].includes(m.hostPath) || fs.realpathSync(actual.Source) !== actual.Source) {
      throw Error('bind-unconfirmed');
    }
    const st = fs.lstatSync(actual.Source);
    if (!st.isDirectory()) throw Error('bind-missing');
    return [actual,st.dev,st.ino];
  });
  const plan = profileStoragePlan(b,{...p,prebuiltImage:true,cacheMounts:declared.filter(m => m.kind === 'volume' && !!m.storage)},host);
  await inspectStoragePlan(host.shell,plan,false,host.births(plan));
  return fingerprint([n.Id,n.Image,n.ref,host.instance,host.network,pins,retired]);
}

export async function enrollMain(host: Host,b: BranchEntry,s: ServiceState,p: BuildProfile,found: ObservedContainer,
  eligible: () => boolean, ready: () => Promise<boolean>, inspectInfra: () => Promise<string>) {
  const id = found.containerId;
  const snapshot = intent(b,s,p), stop = stopStamp(b);
  const current = () => eligible() && mainCandidate(b,s) && b.status === 'running' && s.status === 'running'
    && (!s.previewRecovery || s.previewRecovery.phase === 'observing')
    && (!s.containerId || s.containerId === id) && found.containerName === s.containerName && stop === stopStamp(b) && snapshot === intent(b,s,p)
    && (!s.servingRuntime || ((!s.servingRuntime.containerId || s.servingRuntime.containerId === id)
      && s.servingRuntime.containerName === s.containerName && s.servingRuntime.hostPort === s.hostPort));
  if (!found.running || !id || !/^[a-f0-9]{64}$/.test(id) || !current() || enrolled(b,s,p)) return false;
  const proof = await runtimeProof(host,b,s,p,id,true);
  const infra = await inspectInfra();
  if (!current() || !await ready() || !current() || await runtimeProof(host,b,s,p,id,true) !== proof || !current()
    || await inspectInfra() !== infra || !current()) return false;
  const active = new Set(Object.values(b.services).filter(other => other !== s).map(other => other.containerId));
  const rows = proofs(b).filter(row => active.has(row.id));
  if (rows.length >= 128 || active.has(id)) throw Error('main-proof-capacity');
  const next = JSON.stringify([...rows,{id,stop,infra,intent:snapshot,proof,at:Date.now()}]);
  if (Buffer.byteLength(next) > 65_000) throw Error('main-proof-capacity');
  b.mainBootProofs = next;
  s.containerId = id;
  if (s.servingRuntime) s.servingRuntime.containerId = id;
  return true;
}

// No adoption or infra mutation. Only pre-instance dependencies can use the
// legacy path. Require immutable native ID, real network membership and volume
// identity on both sides of readiness, then compare against the pre-boot pin.
function dependencyIdentity(host: Host, d: InfraService, n: Native) {
  const l = n.labels;
  const legacy = !Object.hasOwn(l,'cds.instance');
  if (!matchesProject(host,n,d.projectId,d.containerName,d.hostPort,d.containerPort)
    || d.scope === 'system' || d.status !== 'running' || l['cds.type'] !== 'infra'
    || l['cds.service.id'] !== d.id || n.status !== 'running' || (n.health && n.health !== 'healthy')
    || (!legacy && l['cds.instance'] !== host.instance)
    || !/^[a-f0-9]{64}$/.test(n.Id)) throw Error('infra-unconfirmed');
  const network = n.networks?.[host.network]?.NetworkID;
  if (legacy && (!network || !/^[a-f0-9]{64}$/.test(network)
    || (Object.hasOwn(l,'cds.protected') && l['cds.protected'] !== 'true')
    || !/^sha256:[a-f0-9]{64}$/.test(n.Image)
    || !n.Mounts.some(m => m.Type === 'volume' && !!m.Name && !!m.Source && !!m.Destination))) {
    throw Error('legacy-infra-unconfirmed');
  }
  const mounts = n.Mounts.map(m => [m.Type,m.Name,m.Source,m.Destination,m.RW]).sort();
  return {legacy, pin:fingerprint([d.id,d.projectId,d.containerName,d.containerPort,d.hostPort,
    n.Id,n.Image,network,legacy,mounts])};
}

export async function infrastructureProof(host: Host,b: BranchEntry,p: BuildProfile, profiles: BuildProfile[],
  infra: InfraService[], probe: (port:number) => Promise<boolean>) {
  const pins: string[] = [];
  for (const key of new Set(p.dependsOn || [])) {
    const app = profiles.find(a => a.id === key);
    const db = infra.filter(d => d.projectId === b.projectId && (d.id === key || d.name === key));
    if (app && !db.length) continue;
    if (app || db.length !== 1) throw Error('ambiguous-dependency');
    const d = db[0];
    const first = dependencyIdentity(host,d,await inspect(host,d.containerName));
    if (!await probe(d.hostPort) || dependencyIdentity(host,d,await inspect(host,d.containerName)).pin !== first.pin) {
      throw Error('dependency-not-ready');
    }
    if (first.legacy) pins.push(first.pin);
  }
  return fingerprint(pins);
}

export async function verifyMainStart(host: Host,b: BranchEntry,s: ServiceState,p: BuildProfile,
  profiles: BuildProfile[], infra: InfraService[], probe: (port: number, profile?: BuildProfile) => Promise<boolean>) {
  if (!enrolled(b,s,p)) return false;
  for (const key of new Set(p.dependsOn || [])) {
    const app = profiles.find(a => a.id === key);
    if (!app) continue;
    const dep = b.services[key];
    if (!dep || dep.status !== 'running' || !enrolled(b,dep,app)
      || !await probe(dep.hostPort,app) || await runtimeProof(host,b,dep,app,dep.containerId!,true) !== proofFor(b,dep)?.proof) return false;
  }
  const receipt = proofFor(b,s);
  return await infrastructureProof(host,b,p,profiles,infra,probe) === receipt?.infra
    && await runtimeProof(host,b,s,p,s.containerId!,false) === receipt?.proof;
}

// Keep the original order outside main. Cycles and missing dependencies cannot satisfy verifyMainStart.
export function mainOrder(b: BranchEntry, profiles: BuildProfile[]) {
  const seen = new Set<string>(), order: Array<[string,ServiceState]> = [];
  function visit(id: string) {
    if (seen.has(id) || !Object.hasOwn(b.services,id)) return;
    seen.add(id);
    for (const dep of profiles.find(p => p.id === id)?.dependsOn || []) visit(dep);
    order.push([id,b.services[id]]);
  }
  for (const id of Object.keys(b.services)) visit(id);
  return order;
}
