import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IMAGE_CACHE_PROGRAM } from '../../src/services/image-cache-program.js';
import { ImageCacheGovernance, collectImageCacheReferences } from '../../src/services/image-cache-governance.js';
import { captureDeploymentIntent, readDeploymentIntent } from '../../src/services/deployment-intent.js';
import type { DeploymentRun, IShellExecutor } from '../../src/types.js';
import { resumedReclaimExecution, recordReclaimExecution } from '../../src/services/reclaim-execution-journal.js';
import { StateService } from '../../src/services/state.js';

const roots: string[] = [], now = Date.now(), id = 'sha256:' + 'a'.repeat(64), digest = 'registry.example/test@sha256:' + 'b'.repeat(64);
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

it('emits pull quota alerts on observed changes and leaves alerts active during an unknown scan', () => {
  const record=vi.fn();
  const cache=new ImageCacheGovernance({shell:{} as IShellExecutor,catalog:'/unused',instanceId:'master-a',budgetBytes:100,protectedReferences:()=>[],audit:{record}});
  const blocked={reservedBytes:40,overdueCount:2,overdueReservedBytes:40,availableBytes:10,peakBytes:20,headroom:'blocked'} as const;
  cache.observePullBudget(blocked);
  cache.observePullBudget(blocked);
  cache.observePullBudget();
  expect(record.mock.calls.map(([entry])=>[entry.action,entry.severity])).toEqual([
    ['image.cache.pull.overdue.alert','warn'],['image.cache.pull.headroom.alert','error'],
  ]);
  cache.observePullBudget({ ...blocked, reservedBytes:0, overdueCount:0, overdueReservedBytes:0, availableBytes:50, headroom:'normal' });
  expect(record.mock.calls.slice(2).map(([entry])=>entry.action)).toEqual([
    'image.cache.pull.overdue.recovered','image.cache.pull.headroom.recovered',
  ]);
  const normal={...blocked,reservedBytes:0,overdueCount:0,overdueReservedBytes:0,headroom:'normal'} as const;
  cache.observePullBudget({...normal,activeSlotCount:32,slotLimit:32});
  cache.observePullBudget();
  cache.observePullBudget({...normal,activeSlotCount:31,slotLimit:32});
  expect(record.mock.calls.slice(4).map(([entry])=>entry.action)).toEqual([
    'image.cache.pull.slots.alert','image.cache.pull.slots.recovered',
  ]);
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'image-cache-native-unit-'));roots.push(root);
  const db = path.join(root, 'docker.json'), calls = path.join(root, 'calls.jsonl');
  let values: any = { images: [], containers: [], fail: false };
  const save = () => fs.writeFileSync(db, JSON.stringify(values));save();
  fs.writeFileSync(path.join(root, 'docker'), `#!/usr/bin/env python3
import json,sys,pathlib,time
p=pathlib.Path(${JSON.stringify(db)});v=json.loads(p.read_text());a=sys.argv[1:]
with open(${JSON.stringify(calls)},'a') as f:f.write(json.dumps(a)+chr(10))
if v.get('fail'):sys.exit(2)
if a[0]=='info':
 if v.get('infoDelay'):time.sleep(v['infoDelay'])
 print(json.dumps({'ID':'owned-daemon','DockerRootDir':${JSON.stringify(root)},'Architecture':'x86_64','OSType':'linux'}))
elif a[0]=='pull':
 if v.get('pullDelay'):time.sleep(v['pullDelay'])
 if v.get('pullError'):print(v['pullError'],file=sys.stderr);sys.exit(1)
 if v.get('pullImage'):v['images']=[v['pullImage']];p.write_text(json.dumps(v))
 pulled=next((r for r in v['images'] if a[1] in [*r['RepoTags'],*r['RepoDigests']] or any(a[1]==tag+'@'+d.split('@')[-1] for tag in r['RepoTags'] for d in r['RepoDigests'])),None)
 print('Digest: '+(pulled['RepoDigests'][0].split('@')[-1] if pulled and pulled['RepoDigests'] else ${JSON.stringify(id)}))
elif a[:2]==['image','ls']:
 if v.get('rejectInventoryList'):sys.exit(1)
 if v.get('listDelay'):time.sleep(v['listDelay'])
 sys.stdout.write(chr(10).join(r['Id'] for r in v['images']))
elif a[:2]==['ps','-aq']:sys.stdout.write(chr(10).join(r['Id'] for r in v['containers']))
elif a[:2]==['image','inspect']:
 if a[2:] == [v.get('slowImageIdentity')]:time.sleep(4)
 if a[2:] == [v.get('rejectInspect')]:print('daemon unavailable',file=sys.stderr);sys.exit(1)
 if v.get('removed') and v.get('rejectPostRemovalInspect'):print('daemon unavailable',file=sys.stderr);sys.exit(1)
 rows=[r for r in v['images'] if any(q in [r['Id'],*r['RepoTags'],*r['RepoDigests']] for q in a[2:])]
 if len(a)==3 and a[2] in v.get('inspectOverrides',{}):rows=[v['inspectOverrides'][a[2]]]
 if not rows and len(a)==3:print('Error response from daemon: No such image: '+a[2],file=sys.stderr);sys.exit(1)
 print(json.dumps(rows))
elif a[0]=='inspect':print(json.dumps([r for r in v['containers'] if r['Id'] in a[1:]]))
elif a[:2]==['image','rm']:
 q=a[-1];r=next(r for r in v['images'] if q in [r['Id'],*r['RepoTags']])
 if v.get('referenceDuringRemoval'):v['containers'].append({'Id':'late-container','Image':r['Id']})
 if any(c['Image']==r['Id'] for c in v['containers']):p.write_text(json.dumps(v));sys.exit(1)
 if q in r['RepoTags']:r['RepoTags'].remove(q)
 if not r['RepoTags']:v['images'].remove(r)
 v['removed']=True;p.write_text(json.dumps(v));print('deleted')
else:sys.exit(2)
`, { mode: 0o700 });
  const invocation = (input: any, dockerHost?: string) => ({
    input: JSON.stringify({ action: 'preview', catalog: path.join(root, 'catalog'), instanceId: 'master-a', budgetBytes: 1024 ** 3, nowMs: now, ...input }),
    env: { ...process.env, PATH: root + ':' + process.env.PATH, ...(dockerHost ? { DOCKER_HOST: dockerHost } : {}) },
  });
  const request = (input: any, dockerHost?: string, program = IMAGE_CACHE_PROGRAM) => JSON.parse(execFileSync('python3', ['-c', program], { ...invocation(input, dockerHost), encoding: 'utf8', timeout: 30_000 }));
  const image = (aliases = ['registry.example/test:old']) => ({ Id: id, Created: '2026-10-01T00:00:00Z', RepoTags: aliases, RepoDigests: [digest], Size: 1024, Os: 'linux', Architecture: 'amd64', Config: { Labels: {} } });
  const born = () => { request({ action: 'publish', references: [] });const pin = request({ action: 'prepare', image: 'registry.example/test:old', peakBytes: 1024 });values.images = [image()];save();request({ action: 'confirm', token: pin.token });request({ action: 'publish', references: [], nowMs: now + 600001 }); };
  const reconcile = () => request({ action: 'reconcile', targetIdentities: [id], registryProofs: { [digest]: { manifest: { config: { digest: id } }, verifiedAt: Date.now() } } });
  return { root, request, invocation, image, born, reconcile, save, values, calls };
}

const cnbAuth = { repository: 'docker.cnb.cool/team/project/runtime', username: 'fake-cnb-user', token: 'fake-secret:$t\"est', version: '9'.repeat(32) };

function registryFixture() {
  const f = fixture(), catalog = path.join(f.root, 'catalog'), shared = path.join(f.root, 'shared');
  const image = cnbAuth.repository + ':latest';
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, 'config.json'), '{"auths":{}}');
  // The fake CLI observes the real inherited file, including after the worker's gated execvp.
  fs.renameSync(path.join(f.root, 'docker'), path.join(f.root, 'original'));
  fs.writeFileSync(path.join(f.root, 'docker'), `#!/usr/bin/env python3
import base64,hashlib,json,os,pathlib,signal,stat,sys
root=pathlib.Path(__file__).parent
args=sys.argv[1:];folder=pathlib.Path(os.environ['DOCKER_CONFIG']);config=folder/'config.json'
obs={'action':args[0],'folder':str(folder),'host':os.environ.get('DOCKER_HOST'),'config':config.exists()}
if folder!=root/'shared' and args[0]=='pull':
 data=json.loads(config.read_text())
 obs.update(directoryMode=stat.S_IMODE(folder.stat().st_mode),fileMode=stat.S_IMODE(config.stat().st_mode),
  unlinked=config.stat().st_nlink==0,publicOnly=data=={'auths':{'docker.cnb.cool':{}}})
 if not obs['publicOnly']:
  encoded=data['auths']['docker.cnb.cool']['auth'];basic=base64.b64decode(encoded)
  user,token=basic.decode().split(':',1)
  obs.update(exact=data=={'auths':{'docker.cnb.cool':{'auth':encoded}}},credential=hashlib.sha256(basic).hexdigest(),
   exposed=any(secret in s for secret in (user,token,encoded) for s in [*sys.argv,*os.environ.values()]))
with open(root/'config-observations','a') as log:log.write(json.dumps(obs)+chr(10))
mode=json.loads((root/'docker.json').read_text()).get('registryMode')
if folder!=root/'shared':
 if mode=='drift' and args[0]=='info':print(json.dumps({'ID':'other-daemon','DockerRootDir':str(root)}));sys.exit(0)
 if mode=='denied' and args[0]=='pull':
  print('Digest: sha256:'+token)
  print(encoded);print('Error response from daemon: unauthorized: '+user+' '+token,file=sys.stderr);sys.exit(1)
 if mode=='interrupted' and args[0]=='pull':os.kill(os.getpid(),signal.SIGTERM)
os.execv(sys.executable,[sys.executable,str(root/'original'),*args])
`, { mode: 0o700 });
  f.values.pullImage = { ...f.image([image]), RepoDigests: [cnbAuth.repository + '@' + id] };
  f.save();
  const host = 'unix://' + path.join(f.root, 'fake.sock');
  const outputs: string[] = [], managedActions: string[] = [];
  const shell: IShellExecutor = {
    async exec(command, options) {
      const { stdin, ...other } = options!;
      const input = JSON.parse(stdin!);
      if ('registryAuth' in input) managedActions.push(input.action);
      else outputs.push(stdin!);
      const { stdout, stderr, status } = spawnSync('/bin/sh', ['-c', command], {
        input: stdin, encoding: 'utf8', env: { ...f.invocation({}, host).env, DOCKER_CONFIG: shared }, timeout: options?.timeout,
      });
      outputs.push(command, JSON.stringify(other), stdout, stderr);
      return { exitCode: status ?? 1, stdout, stderr };
    },
  };
  const record = vi.fn();
  const cache = new ImageCacheGovernance({ shell, catalog, instanceId: 'master-a', budgetBytes: 1024 ** 3,
    peakBytes: 4096, protectedReferences: () => [], audit: { record } });
  const observations = () => fs.readFileSync(path.join(f.root, 'config-observations'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  function verifyIsolation(auth = cnbAuth) {
    expect(managedActions).toEqual(['execute-pull']);
    expect(fs.readFileSync(path.join(shared, 'config.json'), 'utf8')).toBe('{"auths":{}}');
    for (const obs of observations()) {
      expect(obs.host).toBe(host);
      if (obs.folder === shared) continue;
      expect(fs.existsSync(obs.folder)).toBe(false);
      expect(obs.config).toBe(obs.action === 'pull');
    }
    const evidence = [...outputs, JSON.stringify(record.mock.calls), ...fs.readdirSync(catalog).map(name =>
      fs.readFileSync(path.join(catalog, name), 'utf8'))].join('\n');
    for (const secret of [auth.username, auth.token, auth.version, Buffer.from(auth.username + ':' + auth.token).toString('base64')]) {
      expect(evidence).not.toContain(secret);
    }
  }
  return { ...f, cache, image, observations, shared, record, verifyIsolation };
}

describe('CNB credentials in the governed pull worker', () => {
  const current = () => {};
  it.each(['success', 'denied', 'interrupted'])('isolates credentials and preserves safe receipts on pull result %s', async mode => {
    const f = registryFixture();
    const auth = mode === 'denied' ? { ...cnbAuth, token: 'e'.repeat(64) } : cnbAuth;
    f.values.registryMode = mode;f.save();
    const { token } = await f.cache.prepare(f.image, current, false, true, true);
    const outcome = mode === 'success' ? 'success' : mode === 'denied' ? 'access-denied' : 'verification-unavailable';
    expect(await f.cache.executePull(token, f.image, current, undefined, auth)).toEqual({ outcome, recorded: mode !== 'interrupted' });
    const pulls = f.observations().filter(row => row.action === 'pull');
    expect(pulls).toMatchObject([{ exact: true, directoryMode: 0o700, fileMode: 0o600, unlinked: true, exposed: false,
      credential: createHash('sha256').update(auth.username + ':' + auth.token).digest('hex') }]);
    const receipt = JSON.parse(fs.readFileSync(path.join(f.root, 'catalog', 'pull-receipt-' + token), 'utf8'));
    expect(receipt).toMatchObject({ image: f.image, daemonId: 'owned-daemon', outcome, executionState: mode === 'interrupted' ? 'interrupted' : 'exited' });
    if (mode === 'interrupted') {
      expect(await f.cache.settlePulls()).toEqual([]);
      expect((await f.cache.inspect()).pullBudget.reservedBytes).toBe(4096);
    } else {
      expect(await f.cache.settlePulls()).toMatchObject([{ outcome, source: 'scheduled' }]);
      expect(f.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'image.cache.pulls.settled' }));
    }
    f.verifyIsolation(auth);
  }, 10_000);

  it.each([
    ['other repository', cnbAuth.repository + '-other:tag', cnbAuth],
    ['other registry', 'docker.cnb.cool.example/team/runtime:tag', { ...cnbAuth, repository: 'docker.cnb.cool.example/team/runtime' }],
    ['anonymous outside CNB', 'registry.example/test:old', null],
    ['malformed digest', cnbAuth.repository + ':tag@bad', cnbAuth],
    ['invalid username', cnbAuth.repository + ':tag', { ...cnbAuth, username: 'user:bad' }],
    ['invalid token', cnbAuth.repository + ':tag', { ...cnbAuth, token: 'bad\nvalue' }],
    ['drift', cnbAuth.repository + ':tag', cnbAuth],
  ] as const)('keeps the reservation unstarted for %s', async (mode, image, auth) => {
    const f = registryFixture();
    f.values.registryMode = mode;f.save();
    const { token } = await f.cache.prepare(image, current, false, true, true);
    await expect(f.cache.executePull(token, image, current, undefined, auth)).rejects.toThrow();
    expect(await f.cache.settlePulls(token, true)).toMatchObject([{ outcome: 'never-started' }]);
    expect(f.observations().some(row => row.action === 'pull')).toBe(false);
    f.verifyIsolation();
  });

  it('uses an empty CNB auth entry for managed anonymous pulls without consulting shared credentials', async () => {
    const f = registryFixture();
    const { token } = await f.cache.prepare(f.image, current, false, true, true);
    expect(await f.cache.executePull(token, f.image, current, undefined, null)).toEqual({ outcome: 'success', recorded: true });
    expect(f.observations().filter(row => row.action === 'pull')).toMatchObject([{ publicOnly: true, unlinked: true }]);
    expect(await f.cache.settlePulls(token)).toMatchObject([{ outcome: 'success', observedId: id }]);
    f.verifyIsolation();
  });

  it('hides executor input and unexpected output fields while preserving lease errors', async () => {
    const f = registryFixture();
    const execute = (check = current) => f.cache.executePull('stub', f.image, check, undefined, cnbAuth);
    f.cache.options.shell.exec = async (_, options) => { throw new Error(options?.stdin); };
    await expect(execute()).rejects.toThrow(/^镜像拉取结果未确认，请稍后重试。$/);
    const stale = new Error('stale');
    await expect(execute(() => { throw stale; })).rejects.toBe(stale);
    f.cache.options.shell.exec = async (_, options) => ({ exitCode: 0, stderr: '', stdout: JSON.stringify({
      outcome: 'access-denied', recorded: true, signal: cnbAuth.token, details: options?.stdin,
    }) });
    expect(await execute()).toEqual({ outcome: 'access-denied', recorded: true });
  });

  it('keeps the existing Docker configuration and CLI behavior for pulls without scoped credentials', async () => {
    const f = registryFixture(), image = 'registry.example/test:old';
    f.values.pullImage = { ...f.values.pullImage, RepoTags: [image], RepoDigests: [digest] };
    f.save();
    const { token } = await f.cache.prepare(image, current, false, true, true);
    expect(await f.cache.executePull(token, image, current)).toEqual({ outcome: 'success', recorded: true });
    expect(await f.cache.settlePulls(token)).toMatchObject([{ outcome: 'success', observedId: id }]);
    expect(f.observations().every(row => row.folder === f.shared)).toBe(true);
    expect(f.observations().filter(row => row.action === 'pull')).toHaveLength(1);
  });
});

async function batchFixture(taggedDigest = false) {
  const f = fixture();
  const socket = path.join(f.root, 'batch.sock');
  const engine = spawn('python3', ['-c', `
import socketserver,http.server,json
class Handler(http.server.BaseHTTPRequestHandler):
 def log_message(self,*args):pass
 def do_GET(self):
  assert self.path=='/info'
  data=json.dumps({'ID':'owned-daemon','DockerRootDir':${JSON.stringify(f.root)}}).encode()
  self.send_response(200);self.send_header('Content-Length',str(len(data)));self.end_headers();self.wfile.write(data)
with socketserver.UnixStreamServer(${JSON.stringify(socket)},Handler) as server:
 print('ready',flush=True);server.serve_forever()
`], { stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = once(engine, 'exit');
  const stop = async () => { engine.kill(); await exited; };
  try {
    await once(engine.stdout!, 'data');
    const revision = 'e'.repeat(40), label = 'org.opencontainers.image.revision';
    const first = 'registry.example/test:sha-' + revision, second = 'registry.example/second:sha-' + revision;
    const secondDigest = 'registry.example/second@sha256:' + 'c'.repeat(64);
    const a = { ...f.image([first]), Config: { Labels: { [label]: revision, private: 'not-public' }, Env: ['SECRET=not-public'] } };
    const b = { ...a, Id: 'sha256:' + 'd'.repeat(64), RepoTags: [second], RepoDigests: [secondDigest] };
    // The daemon deliberately returns the tags in the opposite order to the arguments.
    f.values.images = [b, a];
    f.save();
    const tokens = [taggedDigest ? first + '@' + digest.split('@')[1] : first, second].map(image => {
      const { token } = f.request({ action: 'prepare', image, forceNew: !image.includes('@'), nativePull: true, peakBytes: 4096 });
      f.request({ action: 'execute-pull', token, image, pullTimeoutMs: 2500 });
      expect(f.request({ action: 'settle-pulls', token, nowMs: Date.now() }).settled[0].outcome).toBe('success');
      return token;
    });
    const input = { action: 'reuse-batch', imageDigests: { [first]: digest, [second]: secondDigest },
      references: ['current:protected'], nowMs: Date.now() + 1000, budgetBytes: 1 };
    const ledger = path.join(f.root, 'catalog', 'images.json');
    const read = () => JSON.parse(fs.readFileSync(ledger, 'utf8'));
    const restore = (data: unknown) => fs.writeFileSync(ledger, JSON.stringify(data));
    const reuse = (opts = {}) => f.request({ ...input, ...opts }, 'unix://' + socket);
    const before = fs.readFileSync(f.calls, 'utf8').length;
    const commands = () => fs.readFileSync(f.calls, 'utf8').slice(before).trim().split('\n').map(row => JSON.parse(row));
    return { ...f, stop, first, second, a, b, tokens, input, read, restore, reuse, commands, label, revision };
  } catch (e) { await stop(); throw e; }
}

function idleProof(engine: string | null) {
  return IMAGE_CACHE_PROGRAM.replace('def settle_preboot_capacity(pull,boot):',
    `def verified_docker_host_boot_ms():return 1000
def verified_idle_pull_runtime():return ${engine === null ? 'None' : JSON.stringify(engine)}
def settle_preboot_capacity(pull,boot):`);
}
describe('image ID governance native protocol with a simulated Docker CLI', () => {
  it('accepts a socket-activated daemon only when dockerd holds the exact kernel listener', () => {
    const f = fixture();
    const proc = path.join(f.root, 'proc');
    const endpoint = path.join(f.root, 'docker.sock');
    const table = path.join(proc, 'net', 'unix');
    const processFd = path.join(proc, '123', 'fd', '4');
    fs.mkdirSync(path.dirname(table), { recursive: true });
    fs.mkdirSync(path.dirname(processFd), { recursive: true });
    fs.symlinkSync('/usr/bin/dockerd (deleted)', path.join(proc, '123', 'exe'));
    fs.symlinkSync('socket:[901]', processFd);
    const program = IMAGE_CACHE_PROGRAM.replace('def docker_summary(endpoint):', `
print(json.dumps({'verified':local_docker_listener(${JSON.stringify(endpoint)},1,pathlib.Path(${JSON.stringify(proc)}))}))
sys.exit(0)
def docker_summary(endpoint):`);
    const check = () => f.request({}, undefined, program).verified;
    fs.writeFileSync(table, `0: 2 0 00010000 0001 01 900 ${endpoint}\n`);
    expect(check()).toBe(false);
    fs.writeFileSync(table, `0: 2 0 00010000 0001 01 901 ${endpoint}\n`);
    expect(check()).toBe(true);
    fs.appendFileSync(table, `0: 2 0 00010000 0001 01 902 ${endpoint}\n`);
    expect(check()).toBe(false);
  });
  it('settles only local pre-boot bytes after a verified host reboot and keeps their image references', () => {
    const f = fixture();
    const boot = now - 2_000_000;
    const diagnostic = IMAGE_CACHE_PROGRAM.replace('def settle_preboot_capacity(pull,boot):',
      `def verified_docker_host_boot_ms():return ${boot}\ndef settle_preboot_capacity(pull,boot):`);
    const image = 'registry.example/test:old';
    f.request({ action: 'prepare', image, peakBytes: 1024, nowMs: boot - 700_000 });
    f.request({ action: 'prepare', image, peakBytes: 512, nowMs: boot - 5_000 });
    f.request({ action: 'prepare', image, peakBytes: 2048, nowMs: boot + 1 });
    f.request({ action: 'prepare', image, instanceId: 'other-master', peakBytes: 4096, nowMs: boot - 700_000 });
    expect(f.request({ action: 'settle-pulls' }).settled).toEqual([]);
    const first = f.request({ action: 'settle-pulls' }, undefined, diagnostic);
    expect(first.settled).toMatchObject([1024, 512].map(reservedBytesEstimate => ({
      outcome: 'host-reboot-ended-write', completedAt: boot, referenceRetained: true, reservedBytesEstimate,
    })));
    expect(f.request({ action: 'settle-pulls' }, undefined, diagnostic).settled).toEqual([]);
    expect(f.request({}).pullReservations).toMatchObject([
      { image, reservedBytesEstimate: 0, slotState: 'reference-only' },
      { image, reservedBytesEstimate: 0, slotState: 'reference-only' },
      { image, reservedBytesEstimate: 2048 },
      { image, reservedBytesEstimate: 4096 },
    ]);
  });
  it('reconciles overdue bytes only after two consistent host idle samples and preserves references', () => {
    const f = fixture();
    const catalog = path.join(f.root, 'catalog');
    const timed = 'registry.example/test:timed', lost = 'registry.example/test:lost', legacy = 'registry.example/test:legacy';
    const reserve = (image: string, extra = {}) => f.request({ action: 'prepare', image, nativePull: true, peakBytes: 1024, ...extra });
    const timeout = reserve(timed);
    f.values.pullDelay = 0.25;
    f.save();
    expect(f.request({ action: 'execute-pull', image: timed, token: timeout.token, pullTimeoutMs: 20 }).recorded).toBe(false);
    const missing = reserve(lost);
    f.values.pullDelay = 0;
    f.values.pullImage = f.image([lost]);
    f.save();
    expect(f.request({ action: 'execute-pull', image: lost, token: missing.token, pullTimeoutMs: 2_000 }).recorded).toBe(true);
    fs.unlinkSync(path.join(catalog, 'pull-receipt-' + missing.token));
    reserve(legacy, { nativePull: false });
    reserve('registry.example/test:foreign', { instanceId: 'master-b' });
    reserve('registry.example/test:fresh', { nowMs: now + 690_000 });
    const settle = (offset: number) => f.request({ action: 'settle-pulls', nowMs: now + offset }, undefined, idleProof('test-engine'));
    expect(settle(700_000).settled).toEqual([]);
    expect(settle(710_000).settled).toEqual([]);
    expect(f.request({}).pullBudget.reservedBytes).toBe(5 * 1024);
    const { settled } = settle(770_000);
    expect(settled).toHaveLength(3);
    expect(settled).toEqual(expect.arrayContaining([timed, lost, legacy].map(image => expect.objectContaining({
      image, outcome: 'host-idle-ended-write', referenceRetained: true, reservedBytesEstimate: 1024,
    }))));
    expect(settle(840_000).settled).toEqual([]);
    const state = JSON.parse(fs.readFileSync(path.join(catalog, 'images.json'), 'utf8'));
    expect(state.images).toEqual({});
    expect(f.request({}).pullBudget.reservedBytes).toBe(2 * 1024);
    for (const image of [timed, lost, legacy]) {
      expect(Object.values(state.pulls)).toContainEqual(expect.objectContaining({ image, reserveBytes: 0, capacitySettledAt: expect.any(Number) }));
    }
  }, 15_000);
  it.each([null, 'different-engine'])('does not bridge interrupted or changed host idle evidence (%s)', engine => {
    const f = fixture();
    f.request({ action: 'prepare', image: 'registry.example/test:legacy', peakBytes: 1024 });
    const settle = (offset: number, identity: string | null) =>
      f.request({ action: 'settle-pulls', nowMs: now + offset }, undefined, idleProof(identity)).settled;
    expect(settle(700_000, 'test-engine')).toEqual([]);
    expect(settle(770_000, engine)).toEqual([]);
    expect(settle(840_000, 'test-engine')).toEqual([]);
    expect(f.request({}).pullBudget.reservedBytes).toBe(1024);
  });
  it('stops the verified expired Docker client after its native caller is killed, while preserving unknown bytes', async () => {
    const f = fixture();
    f.values.pullDelay = 30;
    f.save();
    const image = 'registry.example/test:interrupted';
    const pin = f.request({ action: 'prepare', image, nativePull: true, peakBytes: 4096 });
    const catalog = path.join(f.root, 'catalog');
    const worker = spawn('python3', ['-c', IMAGE_CACHE_PROGRAM], {
      env: { ...process.env, PATH: f.root + ':' + process.env.PATH },
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    const exited = once(worker, 'exit');
    worker.stdin!.end(JSON.stringify({
      action: 'execute-pull', image, token: pin.token, catalog, instanceId: 'master-a',
      budgetBytes: 1024 ** 3, pullTimeoutMs: 25_000,
    }));
    const hypotheticalFuture = Date.now() + 50_000;
    try {
      await vi.waitFor(() => expect(fs.readFileSync(f.calls, 'utf8')).toContain(JSON.stringify(['pull', image]).replace(',', ', ')),
        { timeout: 4000 });
      worker.kill('SIGKILL');
      await exited;
      expect(f.request({ action: 'settle-pulls', nowMs: hypotheticalFuture }))
        .toMatchObject({ settled: [], clientStops: [expect.stringMatching(/^pull:[a-f0-9]{16}$/)] });
      expect(f.request({ action: 'settle-pulls', nowMs: hypotheticalFuture + 1000 }).clientStops).toEqual([]);
      expect(f.request({}).pullReservations).toMatchObject([
        { image, confirmed: false, reservedBytesEstimate: 4096, clientStopRequestedAt: hypotheticalFuture },
      ]);
    } finally {
      worker.kill('SIGKILL');
      await exited;
      f.request({ action: 'settle-pulls', nowMs: hypotheticalFuture + 1000 });
    }
  }, 15_000);
  it('uses the same daemon’s bulk inventory, preserving existing size units and stopped references', async () => {
    const f = fixture();
    const socket = path.join(f.root, 'engine.sock');
    const gate = path.join(f.root, 'scan-gate');
    const entered = path.join(f.root, 'scan-entered');
    const failedInventory = path.join(f.root, 'failed-inventory');
    const server = spawn('python3', ['-c', `
import socketserver,http.server,json,pathlib,time
gate=pathlib.Path(${JSON.stringify(gate)})
class Handler(http.server.BaseHTTPRequestHandler):
 def log_message(self,*args):pass
 def do_GET(self):
  if self.path.startswith('/images/json') and pathlib.Path(${JSON.stringify(failedInventory)}).exists():
   self.send_error(503);return
  gated=gate.exists()
  if gated and self.path.startswith('/images/json'):
   pathlib.Path(${JSON.stringify(entered)}).touch()
   while gate.exists():time.sleep(.02)
  value={
   '/info':{'ID':'owned-daemon','DockerRootDir':${JSON.stringify(f.root)}},
   '/images/json?all=1&digests=1&manifests=1':[{'Id':${JSON.stringify(id)},'Created':1790812800,'Size':65536,'RepoDigests':[${JSON.stringify(digest)}],
    'RepoTags':['registry.example/test:old'],
    'Manifests':[{'Kind':'image','Available':True,'Size':{'Content':1024,'Total':65536}}]}],
   '/containers/json?all=1':[] if pathlib.Path(${JSON.stringify(entered)}).exists() else [{'Id':'stopped','ImageID':${JSON.stringify(id)},'Names':['/stopped'],'State':'exited'}],
  }[self.path]
  content=json.dumps(value).encode()
  self.send_response(200);self.send_header('Content-Length',str(len(content)));self.end_headers();self.wfile.write(content)
with socketserver.ThreadingUnixStreamServer(${JSON.stringify(socket)},Handler) as server:
 print('ready',flush=True);server.serve_forever()
`], { stdio: ['ignore', 'pipe', 'ignore'] });
    const exited = once(server, 'exit');
    try {
      await once(server.stdout!, 'data');
      const report = f.request({}, 'unix://' + socket);
      expect(report.imageBytesEstimate).toBe(1024);
      expect(report.held[0]).toMatchObject({ identity: id, reason: 'running-or-stopped-container-reference' });
      expect(fs.readFileSync(f.calls, 'utf8')).not.toContain('inspect');
      const host = 'unix://' + socket;
      const peakBytes = 128 * 1024 ** 2;
      const diskReserveBytes = report.filesystem.availableBefore - peakBytes * 3 / 2;
      const dynamic = { budgetBytes: 1, peakBytes, diskReserveBytes };
      const image = 'registry.example/test:new';
      f.values.images = [f.image()];
      f.values.listDelay = 5;
      f.save();
      const pin = f.request({ ...dynamic, action: 'prepare', image, nativePull: true }, host);
      expect(pin.token).toBeTruthy();
      const budget = f.request(dynamic, host).pullBudget;
      expect(budget).toMatchObject({ reservedBytes: peakBytes, diskReserveBytes, headroom: 'blocked' });
      expect(budget.availableBytes).toBe(budget.filesystemAvailableBytes - diskReserveBytes - peakBytes);
      fs.writeFileSync(failedInventory, '');
      f.values.listDelay = 0;
      f.save();
      expect(f.request(dynamic, host)).toMatchObject({
        scanStatus: 'partial', imageBytesEstimate: 1024,
        held: [{ identity: id, reason: 'running-or-stopped-container-reference' }],
        pullBudget: { reservedBytes: peakBytes, diskReserveBytes, headroom: 'blocked' },
      });
      f.values.rejectInventoryList = true;
      f.save();
      expect(f.request(dynamic, host)).toMatchObject({
        scanStatus: 'partial', catalogError: expect.any(String), canExecute: false,
        pullBudget: { reservedBytes: peakBytes, diskReserveBytes, headroom: 'blocked' },
        pullReservations: [{ image, reservedBytesEstimate: peakBytes }],
      });
      fs.rmSync(failedInventory);
      f.values.rejectInventoryList = false;
      f.values.listDelay = 5;
      f.save();
      expect(() => f.request({ ...dynamic, action: 'prepare', image: image + 'er', nativePull: true }, host))
        .toThrow(/host-image-cache-budget-exceeded/);
      expect(() => f.request({
        ...dynamic, diskReserveBytes: budget.filesystemAvailableBytes, action: 'execute-pull',
        image, token: pin.token, pullTimeoutMs: 1000, pullDeadlineMs: Date.now() + 10_000,
      }, host)).toThrow(/host-image-cache-budget-exceeded/);
      f.values.pullImage = f.image([image]);
      f.save();
      expect(f.request({ ...dynamic, action: 'execute-pull', image, token: pin.token, pullTimeoutMs: 1000 }, host))
        .toMatchObject({ outcome: 'success', recorded: true });
      expect(f.request({ action: 'settle-pulls', token: pin.token }, host).settled).toMatchObject([{ outcome: 'success' }]);
      const ledgerPath = path.join(f.root, 'catalog', 'images.json');
      expect(JSON.parse(fs.readFileSync(ledgerPath, 'utf8')).images[id]).toBeUndefined();
      expect(f.request(dynamic, host).pullBudget.reservedBytes).toBe(0);
      expect(f.request(dynamic, 'tcp://127.0.0.1:1').catalogError).toBe('docker-filesystem-identity-unconfirmed');

      f.values.listDelay = 0;
      f.values.images = [];
      f.save();
      f.born();
      fs.writeFileSync(gate, '');
      const { env, input } = f.invocation({ action: 'reconcile', targetIdentities: [id],
        registryProofs: { [digest]: { manifest: { config: { digest: id } }, verifiedAt: Date.now() } } }, host);
      const reconciliation = spawn('python3', ['-c', IMAGE_CACHE_PROGRAM], { env, stdio: ['pipe', 'pipe', 'inherit'] });
      const closed = once(reconciliation, 'close');
      let output = '';
      reconciliation.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
      reconciliation.stdin.end(input);
      try {
        await vi.waitFor(() => expect(fs.existsSync(entered)).toBe(true));
        expect(f.request({ action: 'publish', references: [digest] }, host)).toEqual({ published: true });
        const next = f.request({ ...dynamic, action: 'prepare', image: `${image}er`, nativePull: true }, host);
        expect(next.token).toBeTruthy();
        fs.rmSync(gate);
        expect(await closed).toEqual([0, null]);
        expect(JSON.parse(output)).toMatchObject({ removed: [], held: [{ identity: id, reason: 'current-rollback-or-inflight-reference' }] });
        expect(f.request({ action: 'settle-pulls', token: next.token, releaseUnstarted: true }, host).settled)
          .toMatchObject([{ outcome: 'never-started' }]);
        f.request({ action: 'publish', references: [] }, host);
        fs.writeFileSync(failedInventory, '');
        f.values.rejectInventoryList = true;
        f.save();
        fs.rmSync(entered);
        expect(f.request({ ...dynamic, knownBatch: true }, host)).toMatchObject({
          knownBatch: true, scanStatus: 'partial', imageBytesEstimate: null, nextBatch: [],
          held: [{ identity: id, reason: 'running-or-stopped-container-reference' }],
        });
        fs.writeFileSync(entered, '');
        const slowIdentity = 'sha256:' + '0'.repeat(64);
        const saved = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
        saved.images[slowIdentity] = { ...saved.images[id], id: slowIdentity };
        delete saved.scanAfterImage;
        fs.writeFileSync(ledgerPath, JSON.stringify(saved));
        f.values.slowImageIdentity = slowIdentity;
        f.save();
        const batch = f.request({ ...dynamic, knownBatch: true }, host);
        expect(batch.nextBatch).toMatchObject([{ identity: id }]);
        expect(batch.scanCursor).toBe(id);
        expect(f.request({ ...dynamic, action: 'reconcile', knownBatch: true, scanCursor: batch.scanCursor,
          targetIdentities: [id], registryProofs: { [digest]: { manifest: { config: { digest: id } }, verifiedAt: Date.now() } },
        }, host)).toMatchObject({ knownBatch: true, removed: [id] });
      } finally {
        fs.rmSync(gate, { force: true });
        reconciliation.kill();
        await closed;
      }
    } finally { server.kill(); await exited; }
  }, 25_000);
  it('retires all known aliases once by physical identity with exact registry config proof', () => {
    const f = fixture();f.born();expect(f.request({}).candidates).toHaveLength(1);
    expect(f.reconcile().removed).toEqual([id]);expect(JSON.parse(fs.readFileSync(path.join(f.root, 'docker.json'), 'utf8')).images).toEqual([]);
    const commands = fs.readFileSync(f.calls, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]);
    const deletion = commands.findIndex(command => command[0] === 'image' && command[1] === 'rm');
    expect(commands.slice(deletion + 1)).toEqual([['image', 'inspect', id]]);
    expect(f.request({}).candidates).toEqual([]);
  });
  it('keeps the retirement receipt if exact post-delete image identity cannot be confirmed', () => {
    const f = fixture();f.born();f.values.rejectPostRemovalInspect = true;f.save();
    expect(f.reconcile()).toMatchObject({ removed: [], failed: [{ identity: id, reason: 'docker-image-inspect-unconfirmed' }] });
    const ledger = JSON.parse(fs.readFileSync(path.join(f.root, 'catalog', 'images.json'), 'utf8'));
    expect(ledger.images[id].retiring).toBe(true);
    expect(ledger.retired).toEqual([]);
  });
  it.each([false, true])('accepts the Docker 29 descriptor for a manifest or index (index=%s) and rejects drift', (index) => {
    const f = fixture();
    const mediaType = 'application/vnd.oci.image.manifest.v1+json';
    const indexType = 'application/vnd.oci.image.index.v1+json';
    const reference = 'registry.example/test@' + id;
    const child = 'sha256:' + 'd'.repeat(64);
    const config = 'sha256:' + 'c'.repeat(64);
    const manifest = { schemaVersion: 2, mediaType, config: { digest: config }, layers: [{ digest: child }] };
    const indexManifest = { schemaVersion: 2, mediaType: indexType, manifests: [{ digest: child, platform: { os: 'linux', architecture: 'amd64' } }] };
    const image = { ...f.image(), RepoDigests: [reference], Descriptor: { digest: id, mediaType: index ? indexType : mediaType } };
    f.values.images = [image];
    f.save();
    const adoption = {
      action: 'adopt', identity: id, created: image.Created, aliases: image.RepoTags, digests: image.RepoDigests,
      projectId: 'project', ownershipEvidence: 'immutable artifact', attestedBy: 'owner', dataDisposition: 'reproducible-artifact',
      registryProofs: {
        [reference]: { manifest: index ? indexManifest : manifest, verifiedAt: Date.now() },
        ['registry.example/test@' + child]: { manifest, verifiedAt: Date.now() },
      },
    };
    image.Descriptor.digest = config;
    f.save();
    expect(() => f.request(adoption)).toThrow(/registry-rehydration-identity-unconfirmed/);
    image.Descriptor.digest = id;
    f.save();
    expect(f.request(adoption).registered).toBe(true);
    const removal=f.request({ action: 'reconcile', targetIdentities: [id], registryProofs: adoption.registryProofs });
    expect(removal.failed).toEqual([]);
    expect(removal.removed).toEqual([id]);
  });
  it('never adopts a pre-existing foreign image through a new pull/tag', () => {
    const f = fixture();f.values.images = [f.image()];f.save();f.request({ action: 'publish', references: [] });
    const pin = f.request({ action: 'prepare', image: 'registry.example/test:old' });f.request({ action: 'confirm', token: pin.token });f.request({ action: 'publish', references: [], nowMs: now + 600001 });
    expect(f.request({}).held[0].reason).toBe('legacy-image-ownership-needs-review');
  });
  it('matches tagged immutable rollback references to the Docker repository digest', () => {
    const f = fixture();
    f.born();
    const pinned = digest.replace('@', ':old@');
    f.request({ action: 'publish', references: [pinned] });
    expect(f.request({}).held[0]).toMatchObject({
      identity: id, reason: 'current-rollback-or-inflight-reference',
      referenceSources: [{ reference: pinned }],
    });
    const pin = f.request({ action: 'prepare', image: pinned, requirePresent: true });
    expect(pin.alreadyPresent).toBe(true);
    expect(f.request({ action: 'confirm', token: pin.token }).confirmed).toBe(true);
    expect(f.request({ action: 'prepare', image: pinned.replace('/test:', '/other:'), requirePresent: true })).toEqual({ absent: true });
  });
  it('pins and confirms an already local immutable image without a host inventory scan', () => {
    const f = fixture();
    f.values.images = [f.image()];
    f.save();
    const pinned = digest.replace('@', ':old@');
    const pin = f.request({ action: 'prepare', image: pinned, budgetBytes: 1, requirePresent: true });
    expect(pin.alreadyPresent).toBe(true);
    expect(f.request({ action: 'confirm', token: pin.token }).confirmed).toBe(true);
    const calls = fs.readFileSync(f.calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(calls.filter(args => args[0] === 'image')).toEqual([
      ['image', 'inspect', digest],
      ['image', 'inspect', digest],
    ]);
    expect(f.request({}).held[0].reason).toBe('current-rollback-or-inflight-reference');
  });
  it('protects stopped containers, pending pulls, other masters, and newly added aliases', () => {
    const f = fixture();f.born();f.values.containers = [{ Id: 'stopped', Image: id, State: { Running: false } }];f.save();
    expect(f.request({}).held[0].reason).toBe('running-or-stopped-container-reference');
    f.values.containers = [];f.save();f.request({ action: 'prepare', image: digest });expect(f.request({}).held[0].reason).toBe('current-rollback-or-inflight-reference');
    const g = fixture();g.born();g.request({ action: 'publish', instanceId: 'other-master', references: [digest] });expect(g.request({}).held[0].reason).toBe('current-rollback-or-inflight-reference');
    const h = fixture();h.born();h.values.images[0].RepoTags.push('foreign:alias');h.save();expect(h.request({}).held[0].reason).toBe('foreign-alias-needs-review');
  });
  it('revalidates changed references and refuses a mismatched recovery identity or failed query', () => {
    const f = fixture();f.born();const result = f.request({ action: 'reconcile', targetIdentities: [id], registryProofs: { [digest]: { manifest: { config: { digest: 'sha256:' + 'c'.repeat(64) } }, verifiedAt: Date.now() } } });
    expect(result.removed).toEqual([]);expect(result.failed[0].reason).toBe('registry-rehydration-identity-unconfirmed');
    f.values.referenceDuringRemoval = true;f.save();expect(f.reconcile().removed).toEqual([]);
    f.values.fail = true;f.save();expect(f.request({})).toMatchObject({ scanStatus: 'partial', catalogError: 'docker-query-or-operation-unconfirmed', imageBytesEstimate: null, canExecute: false });expect(() => f.request({ action: 'reconcile' })).toThrow();
  });
  it('reserves peak capacity before pulling and does not invent a budget from released bytes', () => {
    const f = fixture();f.request({ action: 'publish', references: [] });
    expect(() => f.request({ action: 'prepare', image: 'missing:tag', budgetBytes: 1024, peakBytes: 2048 })).toThrow();
    expect(f.request({}).filesystem.netAvailableBytesDelta).toEqual(expect.any(Number));
  });
  it.each(['2026-10-01T00:00:00Z', '2026-10-01T00:00:00.123456789Z'])('replays a durable native receipt for Docker timestamp %s without charging the peak twice', created => {
    const f=fixture(), image='registry.example/test:old';
    const pin=f.request({action:'prepare',image,nativePull:true,peakBytes:4096});
    f.values.pullImage={...f.image(),Created:created};f.save();
    expect(f.request({action:'execute-pull',token:pin.token,image,pullTimeoutMs:1_000})).toEqual({outcome:'success',recorded:true});
    expect(f.request({peakBytes:4096,nowMs:Date.now()+700_000}).pullBudget).toMatchObject({reservedBytes:4096,overdueCount:1});
    expect(f.request({action:'settle-pulls',instanceId:'other-master'}).settled).toEqual([]);
    const {settled}=f.request({action:'settle-pulls'});
    expect(settled).toMatchObject([{outcome:'success',source:'scheduled',image,exitCode:0,observedId:id,reservedBytesEstimate:4096}]);
    expect(f.request({})).toMatchObject({pullBudget:{reservedBytes:0,overdueCount:0},recentPullSettlements:settled,
      pullReservations:[{confirmed:true}]});
    expect(f.request({action:'settle-pulls'}).settled).toEqual([]);
    expect(f.request({action:'settle-pulls',token:pin.token}).settled).toEqual(settled);
  });
  it.each([false,true])('uses only conclusive failed pulls with an unchanged local identity (present=%s)', present => {
    const f=fixture(), image='registry.example/test:old';
    if(present){f.values.images=[f.image()];f.save();}
    const pin=f.request({action:'prepare',image,forceNew:true,nativePull:true,peakBytes:4096});
    f.values.pullError='manifest unknown';f.save();
    expect(f.request({action:'execute-pull',token:pin.token,image,pullTimeoutMs:1_000})).toEqual({outcome:'missing',recorded:true});
    expect(f.request({action:'settle-pulls'}).settled).toMatchObject([{outcome:'missing',source:'scheduled'}]);
    expect(f.request({}).pullReservations).toEqual([]);
  });
  it('settles six terminal daemon errors and admits a subsequent pull without deleting images', () => {
    const f = fixture();
    const budget = { budgetBytes: 6 * 4096, peakBytes: 4096, nativePull: true };
    const prepare = (image: string) => f.request({ ...budget, action: 'prepare', image });
    f.values.pullError = 'Error response from daemon: registry returned an unexpected status';
    f.save();
    for (let index = 0; index < 6; index++) {
      const image = `registry.example/test:failed-${index}`;
      const { token } = prepare(image);
      expect(f.request({ action: 'execute-pull', token, image, pullTimeoutMs: 1_000 }))
        .toEqual({ outcome: 'verification-unavailable', recorded: true });
    }
    expect(() => prepare('registry.example/test:next')).toThrow(/host-image-cache-budget-exceeded/);
    const { settled } = f.request({ action: 'settle-pulls' });
    expect(settled).toHaveLength(6);
    expect(settled.every((row: any) => row.outcome === 'verification-unavailable' && row.daemonRejected)).toBe(true);
    expect(f.request({ action: 'settle-pulls' }).settled).toEqual([]);
    expect(prepare('registry.example/test:next').token).toBeTruthy();
    expect(fs.readFileSync(f.calls, 'utf8')).not.toContain('"rm"');
  }, 15_000);
  it('bypasses inventory briefly only for an exact, locally absent tag with a conclusive missing receipt', () => {
    const f = fixture(), revision = 'e'.repeat(40);
    const image = `registry.example/test:sha-${revision}`;
    const prepare = { action: 'prepare', image, forceNew: true, nativePull: true, peakBytes: 1024, reuseVerifiedRevision: revision };
    const pin = f.request(prepare);
    f.values.pullError = 'manifest unknown'; f.save();
    f.request({ action: 'execute-pull', token: pin.token, image, pullTimeoutMs: 1_000 });
    const { settled } = f.request({ action: 'settle-pulls' });
    expect(settled).toMatchObject([{ outcome: 'missing', observation: 'absent' }]);
    const firstStartedAt = settled[0].startedAt;
    const callsBefore = fs.readFileSync(f.calls, 'utf8').trim().split('\n').length;
    expect(f.request({ ...prepare, nowMs: firstStartedAt + 30_000 })).toEqual({ knownMissing: true });
    const retryCommands = fs.readFileSync(f.calls, 'utf8').trim().split('\n').slice(callsBefore).map(line => JSON.parse(line));
    expect(retryCommands).toEqual([['info', '--format', '{{json .}}'], ['image', 'inspect', image]]);
    const other = f.request({ ...prepare, instanceId: 'other-master', nowMs: firstStartedAt + 30_000 });
    expect(other.token).toBeTruthy();
    expect(f.request({ ...prepare, nowMs: firstStartedAt + 120_000 })).toEqual({ awaitingPullResult: true });
    f.request({ action: 'settle-pulls', instanceId: 'other-master', token: other.token, releaseUnstarted: true });
    const later = f.request({ ...prepare, nowMs: firstStartedAt + 120_000 });
    expect(later.token).toBeTruthy();
    f.request({ action: 'settle-pulls', token: later.token, releaseUnstarted: true });
    f.values.images = [f.image([image])]; f.save();
    expect(f.request({ ...prepare, nowMs: firstStartedAt + 30_000 })).toMatchObject({ token: expect.any(String), alreadyPresent: true });
  });
  it('keeps one unresolved reservation across native retries and admits another image', () => {
    const f = fixture(), image = 'registry.example/test:interrupted';
    const request = { action: 'prepare', image, nativePull: true, peakBytes: 4096, budgetBytes: 8192 };
    const first = f.request(request);
    f.values.pullDelay = 0.25;
    f.save();
    expect(f.request({ action: 'execute-pull', token: first.token, image, pullTimeoutMs: 20 }).recorded).toBe(false);
    const overdue = Date.now() + 700_000;
    for (let index = 0; index < 5; index++) {
      expect(f.request({ ...request, nowMs: overdue })).toEqual({ awaitingPullResult: true });
    }
    expect(f.request({ budgetBytes: 8192 }).pullBudget.reservedBytes).toBe(4096);
    expect(f.request({ ...request, image: 'registry.example/test:healthy' }).token).toBeTruthy();
  });
  it('pins the verified digest of an explicitly allowed overdue fallback without ownership or new transfer', () => {
    const f = fixture(), revision = 'e'.repeat(40), image = 'registry.example/test:branch-main';
    const request = { action: 'prepare', image, nativePull: true, forceNew: true, peakBytes: 4096 };
    const { token } = f.request(request);
    f.values.pullDelay = 0.25;
    f.save();
    expect(f.request({ action: 'execute-pull', image, token, pullTimeoutMs: 20 }).recorded).toBe(false);
    const ledger = () => JSON.parse(fs.readFileSync(path.join(f.root, 'catalog', 'images.json'), 'utf8'));
    const historical = ledger().pulls[token];
    const labels = { 'org.opencontainers.image.revision': revision };
    f.values.images = [{ ...f.image([image]), RepoDigests: [digest, digest.replace('/test@', '/other@')],
      Config: { Env: ['PRIVATE=value'], Labels: { ...labels, private: 'value' } } }];
    f.save();
    // The native pull starts on the host clock. A slow suite can spend
    // over 100s between module initialization and this test.
    expect(Number.isSafeInteger(historical.startedAt)).toBe(true);
    const boundary = historical.startedAt + 600_000;
    const later = { ...request, nowMs: boundary + 1 };
    expect(f.request({ ...request, allowPendingFallback: true, nowMs: boundary })).toEqual({ awaitingPullResult: true });
    expect(f.request({ ...request, allowPendingFallback: true })).toEqual({ awaitingPullResult: true });
    expect(f.request(later)).toEqual({ awaitingPullResult: true });
    const offset = fs.readFileSync(f.calls, 'utf8').length;
    expect(f.request({ ...later, allowPendingFallback: true })).toEqual({
      confirmedImage: { Id: id, RepoDigests: [digest], Os: 'linux', Architecture: 'amd64', Config: { Labels: labels } },
    });
    const calls = fs.readFileSync(f.calls, 'utf8').slice(offset).trim().split('\n').map(line => JSON.parse(line));
    expect(calls.filter(row => row[0] === 'image' || row[0] === 'pull')).toEqual([
      ['image', 'inspect', image], ['image', 'inspect', digest],
    ]);
    expect(f.request({ ...later, allowPendingFallback: true })).toHaveProperty('confirmedImage.Id', id);
    const after = ledger();
    expect(after.pulls[token]).toEqual(historical);
    expect(Object.keys(after.pulls)).toHaveLength(2);
    expect(after.images).toEqual({});
    expect(Object.values(after.pulls)).toContainEqual(expect.objectContaining({
      image: digest, identity: id, confirmed: true, reserveBytes: 0,
    }));
    expect(f.request({}).pullBudget.reservedBytes).toBe(4096);
  });
  it('does not reuse an overdue tag with a concurrent reservation, or a pending immutable reference', () => {
    const f = fixture(), image = 'registry.example/test:branch-main';
    const request = { action: 'prepare', image, nativePull: true, forceNew: true, peakBytes: 4096 };
    const { token } = f.request(request);
    f.request({ ...request, image: digest });
    const ledgerPath = path.join(f.root, 'catalog', 'images.json');
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    ledger.pulls['9'.repeat(32)] = { ...ledger.pulls[token], instanceId: 'other-master', createdAt: now + 650_000 };
    fs.writeFileSync(ledgerPath, JSON.stringify(ledger));
    f.values.images = [{ ...f.image([image]), Config: { Labels: { 'org.opencontainers.image.revision': 'e'.repeat(40) } } }];
    f.save();
    const retry = { ...request, allowPendingFallback: true, nowMs: now + 700_000 };
    expect(f.request(retry)).toEqual({ awaitingPullResult: true });
    expect(f.request({ ...retry, image: digest })).toEqual({ awaitingPullResult: true });
    expect(JSON.parse(fs.readFileSync(ledgerPath, 'utf8')).pulls).toEqual(ledger.pulls);
  });
  it('holds an overdue fallback if the tag or unique repository digest cannot be verified', () => {
    const f = fixture(), image = 'registry.example/test:branch-main';
    const request = { action: 'prepare', image, nativePull: true, forceNew: true, peakBytes: 4096 };
    f.request(request);
    const retry = () => f.request({ ...request, allowPendingFallback: true, nowMs: now + 700_000 });
    const pending = { awaitingPullResult: true };
    const valid = { ...f.image([image]), Config: { Labels: { 'org.opencontainers.image.revision': 'e'.repeat(40) } } };
    expect(retry()).toEqual(pending);
    for (const change of [
      { RepoDigests: [] }, { RepoDigests: [digest.replace('/test@', '/other@')] },
      { RepoDigests: [digest, 'registry.example/test@' + id] }, { Config: { Labels: {} } },
      { Architecture: 'arm64' }, { Os: 'windows' }, { Config: { Labels: 'invalid' } },
    ]) {
      f.values.images = [{ ...valid, ...change }];
      f.save();
      expect(retry()).toEqual(pending);
    }
    f.values.images = [valid];
    f.values.rejectInspect = digest;
    f.save();
    expect(retry()).toEqual(pending);
    delete f.values.rejectInspect;
    for (const change of [
      { Id: 'sha256:' + 'f'.repeat(64) }, { RepoDigests: [] }, { Architecture: 'arm64' }, { Os: 'windows' },
      { Config: { Labels: { 'org.opencontainers.image.revision': 'f'.repeat(40) } } },
    ]) {
      f.values.inspectOverrides = { [digest]: { ...valid, ...change } };
      f.save();
      expect(retry()).toEqual(pending);
    }
    expect(f.request({}).pullBudget.reservedBytes).toBe(4096);
    expect(fs.readFileSync(f.calls, 'utf8')).not.toContain('["pull"');
  }, 15_000);
  it('replays a durable completion across a CDS interruption before the local image can be inspected', () => {
    const f = fixture(), image = 'registry.example/test:old';
    const pin = f.request({ action: 'prepare', image, nativePull: true, peakBytes: 4096 });
    f.values.pullImage = { ...f.image(), RepoDigests: [`registry.example/test@${id}`] };
    f.save();
    const entry = path.join(f.root, 'catalog', `pull-receipt-${pin.token}`);
    // Simulate loss of the whole request as soon as its terminal record has reached disk.
    const crash = IMAGE_CACHE_PROGRAM.replace(' write_pull_receipt(token,receipt)\n print(',
      ' write_pull_receipt(token,receipt)\n os.kill(os.getpid(),signal.SIGKILL)\n print(');
    expect(() => f.request({ action: 'execute-pull', token: pin.token, image, pullTimeoutMs: 1_000 }, undefined, crash)).toThrow();
    const receipt = JSON.parse(fs.readFileSync(entry, 'utf8'));
    expect(receipt).toMatchObject({ exitCode: 0, observation: 'unconfirmed', registryDigest: id });
    expect(f.request({ action: 'settle-pulls' }).settled).toMatchObject([{ outcome: 'success', observedId: id }]);
    expect(f.request({ action: 'settle-pulls' }).settled).toEqual([]);
    expect(f.request({}).pullBudget.reservedBytes).toBe(0);
  });
  it('retains incomplete, malformed and legacy capacity and protects the changed image reference', () => {
    const f=fixture(), image='registry.example/test:old';
    const old=now-700_000;
    f.request({action:'prepare',image,peakBytes:1024,nowMs:old});
    const timed=f.request({action:'prepare',image,nativePull:true,peakBytes:1024,nowMs:old});
    const driftedImage='registry.example/test:drifted', invalidImage='registry.example/test:invalid';
    const drifted=f.request({action:'prepare',image:driftedImage,nativePull:true,peakBytes:1024,nowMs:old});
    const invalid=f.request({action:'prepare',image:invalidImage,nativePull:true,peakBytes:1024,nowMs:old});
    f.values.pullDelay=0.25;f.save();
    expect(f.request({action:'execute-pull',token:timed.token,image,pullTimeoutMs:20,nowMs:old}).recorded).toBe(false);
    expect(f.request({}).pullReservations).toEqual(expect.arrayContaining([
      expect.objectContaining({confirmed:false,diagnostic:{executionState:'timeout',summary:'拉取等待超时，完成结果未知',signals:[],stdoutTailBytes:0,stderrTailBytes:0}}),
    ]));
    f.values.pullDelay=0;f.values.pullImage=f.image([driftedImage,invalidImage]);f.save();
    for(const [pin,ref] of [[drifted,driftedImage],[invalid,invalidImage]] as const)
      f.request({action:'execute-pull',token:pin.token,image:ref,pullTimeoutMs:1_000,nowMs:old});
    const proofPath=path.join(f.root,'catalog','pull-receipt-'+invalid.token);
    const proof=JSON.parse(fs.readFileSync(proofPath,'utf8'));
    fs.writeFileSync(proofPath,JSON.stringify({...proof,daemonId:'other-daemon'}));
    f.values.images=[{...f.image([driftedImage]),Id:'sha256:'+'d'.repeat(64),RepoDigests:[]}];f.save();
    expect(f.request({action:'settle-pulls'}).settled)
      .toMatchObject([{ image: driftedImage, outcome:'completed-without-artifact', referenceRetained:true }]);
    expect(f.request({budgetBytes:6144,peakBytes:2048,nowMs:Date.now()+700_000}).pullBudget)
      .toMatchObject({reservedBytes:3072,availableBytes:2048,overdueCount:3,overdueReservedBytes:3072,headroom:'low'});
  });
  it('records only a bounded credentials signal and settles the failed native pull', () => {
    const f = fixture(), image = 'registry.example/test:old';
    const pin = f.request({ action: 'prepare', image, nativePull: true, peakBytes: 1024 });
    const marker = 'private-registry-detail';
    f.values.pullError = `Error response from daemon: failed to resolve reference "${image}": pull access denied, repository does not exist or may require authorization: ${marker}: authorization failed: no basic auth credentials`;
    f.save();
    expect(f.request({ action: 'execute-pull', token: pin.token, image, pullTimeoutMs: 1_000 })).toEqual({
      outcome: 'access-denied', recorded: true, signal: 'registry-no-credentials',
    });
    const proof = fs.readFileSync(path.join(f.root, 'catalog', 'pull-receipt-' + pin.token), 'utf8');
    expect(proof).not.toContain(marker);
    expect(JSON.parse(proof)).toMatchObject({ outcome: 'access-denied', diagnostic: { signals: [{ code: 'registry-no-credentials' }] } });
    const { settled } = f.request({ action: 'settle-pulls', token: pin.token });
    expect(settled).toMatchObject([{ outcome: 'access-denied', diagnostic: { signals: [{ code: 'registry-no-credentials' }] } }]);
    expect(JSON.stringify(settled)).not.toContain(marker);
    expect(f.request({}).pullReservations).toEqual([]);
  });
  it('keeps a queryable safe diagnostic for an unknown native failure with arbitrary stderr', () => {
    const f=fixture(), image='registry.example/test:old';
    const pin=f.request({action:'prepare',image,nativePull:true,peakBytes:1024});
    const privateDetail='https://registry.example/private?token=example-secret fixture-private-note';
    f.values.pullError='x509: certificate signed by unknown authority '+privateDetail;f.save();
    expect(f.request({action:'execute-pull',token:pin.token,image,pullTimeoutMs:1_000})).toEqual({outcome:'verification-unavailable',recorded:true});
    const proof=fs.readFileSync(path.join(f.root,'catalog','pull-receipt-'+pin.token),'utf8');
    expect(proof).not.toContain('example-secret');
    expect(proof).not.toContain('fixture-private-note');
    expect(f.request({action:'settle-pulls'}).settled).toEqual([]);
    expect(f.request({}).pullReservations).toMatchObject([{
      image,confirmed:false,diagnostic:{executionState:'exited',summary:'镜像仓库证书或加密连接校验失败',
        signals:[{code:'tls'}],stderrTailBytes:Buffer.byteLength(f.values.pullError+'\n')},
    }]);
  });
  it('fences a never-started managed pull before returning its reservation', () => {
    const f=fixture(), image='registry.example/test:old';
    const pin=f.request({action:'prepare',image,nativePull:true,peakBytes:1024,nowMs:now-700_000});
    expect(f.request({action:'settle-pulls'}).settled).toMatchObject([{outcome:'never-started'}]);
    expect(()=>f.request({action:'execute-pull',token:pin.token,image,pullTimeoutMs:1_000})).toThrow(/pull-authorization-unconfirmed/);
  });
  it('returns a never-started reservation to the caller immediately and keeps a started pull with unknown outcome', () => {
    const f = fixture(), image = 'registry.example/test:old';
    const idleImage = 'registry.example/test:idle';
    const notStarted = f.request({ action: 'prepare', image: idleImage, nativePull: true, peakBytes: 1024 });
    const started = f.request({ action: 'prepare', image, nativePull: true, peakBytes: 1024 });
    f.values.pullDelay = 0.25;
    f.save();
    expect(f.request({ action: 'execute-pull', token: started.token, image, pullTimeoutMs: 20 }).recorded).toBe(false);
    expect(f.request({ action: 'settle-pulls', token: started.token, releaseUnstarted: true }).settled).toEqual([]);
    expect(f.request({ action: 'settle-pulls', token: notStarted.token }).settled).toEqual([]);
    expect(f.request({ action: 'settle-pulls', token: notStarted.token, releaseUnstarted: true }).settled)
      .toMatchObject([{ outcome: 'never-started', source: 'caller' }]);
    expect(f.request({}).pullBudget.reservedBytes).toBe(1024);
    expect(() => f.request({ action: 'execute-pull', token: notStarted.token, image: idleImage, pullTimeoutMs: 1_000 }))
      .toThrow(/pull-authorization-unconfirmed/);
  });
  it('reuses a settled SHA-tag pull only for the same local identity, revision, platform and repository digest', () => {
    const f = fixture(), commit = 'c'.repeat(40), image = `registry.example/test:sha-${commit}`;
    const input = { action: 'prepare', image, forceNew: true, nativePull: true, peakBytes: 1024 };
    const expected = { ...f.image([image]), Config: { Labels: { 'org.opencontainers.image.revision': commit } } };
    const pin = f.request(input);
    f.values.pullImage = { ...expected, Config: { Env: ['PRIVATE=value'], Labels: { ...expected.Config.Labels, private: 'value' } } };
    f.save();
    f.request({ action: 'execute-pull', token: pin.token, image, pullTimeoutMs: 1_000 });
    const settlements = f.request({ action: 'settle-pulls', token: pin.token }).settled;
    expect(settlements[0].freshImage).toEqual({ Id: id, RepoDigests: [digest], Os: 'linux', Architecture: 'amd64',
      Config: { Labels: { 'org.opencontainers.image.revision': commit } } });
    expect(f.request({ action: 'settle-pulls', token: pin.token }).settled[0]).not.toHaveProperty('freshImage');
    const reuse = { ...input, budgetBytes: 1, reuseVerifiedRevision: commit, nowMs: now + 500_000 };
    expect(f.request(reuse)).toMatchObject({ confirmedImage: { Id: id, RepoDigests: [digest] } });
    f.request({ action: 'publish', nowMs: now + 610_000, references: [] });
    expect(f.request({}).pullReservations).toMatchObject([{ confirmed: true }]);
    for (const changed of [
      { Id: 'sha256:' + 'd'.repeat(64) }, { Config: { Labels: {} } },
      { Architecture: 'arm64' }, { RepoDigests: [] }, { RepoDigests: [digest.replace('/test@', '/other@')] },
    ]) {
      f.values.images = [{ ...expected, ...changed }];
      f.save();
      expect(() => f.request(reuse)).toThrow(/host-image-cache-budget-exceeded/);
    }
  });
  it('rechecks local native receipts by tag in one inspect and only renews their original pins', async () => {
    const f = await batchFixture();
    try {
      const before = f.read();
      const result = f.reuse();
      const expected = (row: typeof f.a) => ({ Id: row.Id, RepoDigests: row.RepoDigests, Architecture: 'amd64', Os: 'linux',
        Config: { Labels: { [f.label]: f.revision } } });
      expect(result).toEqual({ images: { [f.first]: expected(f.a), [f.second]: expected(f.b) } });
      expect(f.commands()).toEqual([['info', '--format', '{{json .}}'], ['image', 'inspect', f.first, f.second]]);
      const after = f.read();
      expect(after.images).toEqual(before.images);
      expect(after.settledPulls).toEqual(before.settledPulls);
      expect(after.masters['master-a'].references).toEqual(f.input.references);
      for (const token of f.tokens) before.pulls[token].reuseUntil = f.input.nowMs + 600_000;
      expect(after.pulls).toEqual(before.pulls);
      expect(f.reuse()).toEqual(result);
      expect(f.read().pulls).toEqual(after.pulls);
    } finally { await f.stop(); }
  }, 15_000);

  it('rechecks deployment digests in one inspect and protects expired pins without a new transfer or ownership', async () => {
    const f = await batchFixture(true);
    try {
      const images = [digest, f.b.RepoDigests[0]];
      const input = { action: 'reuse-deployment-digests', images };
      expect(Object.keys(f.reuse(input).images).sort()).toEqual([...images].sort());
      const later = f.input.nowMs + 700_000;
      f.request({ action: 'publish', references: [], nowMs: later });
      const before = f.read();
      expect(before.pulls).toEqual({});
      expect(before.settledPulls[f.tokens[0]].image).toBe(f.first + '@' + digest.split('@')[1]);
      expect(f.reuse({ nowMs: later })).toEqual({ images: {} });
      const start = f.commands().length;
      const expected = (row: typeof f.a) => ({ Id: row.Id, RepoDigests: row.RepoDigests, Architecture: 'amd64', Os: 'linux',
        Config: { Labels: { [f.label]: f.revision } } });
      const result = f.reuse({ ...input, nowMs: later });
      expect(result).toEqual({ images: { [digest]: expected(f.a), [images[1]]: expected(f.b) } });
      expect(f.commands().slice(start)).toEqual([['info', '--format', '{{json .}}'], ['image', 'inspect', ...images]]);
      const after = f.read();
      expect(after.images).toEqual(before.images);
      expect(after.settledPulls).toEqual(before.settledPulls);
      expect(after.masters['master-a'].references).toEqual(f.input.references);
      expect(Object.values(after.pulls)).toHaveLength(images.length);
      expect(Object.values(after.pulls)).toEqual(expect.arrayContaining(images.map((image, i) => expect.objectContaining({
        image, instanceId: 'master-a', identity: [f.a.Id, f.b.Id][i], reserveBytes: 0, confirmed: true, reuseUntil: later + 600_000,
      }))));
      expect(f.reuse({ ...input, nowMs: later + 1 })).toEqual(result);
      const renewed = f.read();
      for (const pin of Object.values(after.pulls) as any[]) pin.reuseUntil++;
      expect(renewed.pulls).toEqual(after.pulls);
    } finally { await f.stop(); }
  }, 15_000);

  it('rejects untrusted deployment digest history, later failures and unresolved pulls including tagged aliases', async () => {
    const f = await batchFixture(true);
    try {
      const base = f.read(), token = f.tokens[0], success = base.settledPulls[token];
      const one = { action: 'reuse-deployment-digests', images: [digest] };
      for (const opts of [
        { images: [] }, { images: [digest, digest] }, { images: [success.image] }, { images: [f.first] },
        { images: Array.from({ length: 17 }, (_, i) => digest.replace('test@', 'test' + i + '@')) },
        { instanceId: 'other' }, { references: null }, { nowMs: success.startedAt - 1 },
      ]) expect(f.reuse({ ...one, ...opts })).toEqual({ images: {} });
      for (const patch of [
        { daemonId: 'another' }, { instanceId: 'another' }, { reservation: 'wrong' }, { observedId: f.b.Id },
        { registryDigest: id }, { observation: 'absent' }, { exitCode: 1 }, { outcome: 'missing' }, { executionState: 'timeout' },
        { reconciledAt: success.completedAt - 1 },
      ]) {
        f.restore({ ...base, pulls: {}, settledPulls: { [token]: { ...success, ...patch } } });
        expect(f.reuse(one)).toEqual({ images: {} });
      }
      for (const patch of [
        { daemonId: 'another' }, { settledPulls: {} },
        { settledPulls: { ...base.settledPulls, later: { image: digest, outcome: 'missing' } } },
        { settledPulls: { ...base.settledPulls, later: { image: success.image, outcome: 'access-denied' } } },
        { settledPulls: { conflict: success, ...base.settledPulls } },
        ...[digest, success.image, digest.replace('@', ':alias@')].map(image => ({ pulls: {
          ...base.pulls, pending: { image, instanceId: 'other', nativePull: true, createdAt: now },
        } })),
      ]) {
        f.restore({ ...base, ...patch });
        expect(f.reuse(one)).toEqual({ images: {} });
      }
      const cnb = digest.replace('registry.example/test@', 'docker.cnb.cool/team/app@');
      f.restore({ ...base, pulls: {}, settledPulls: { [token]: { ...success, image: cnb } } });
      f.values.images = [{ ...f.a, RepoDigests: [cnb] }]; f.save();
      expect(f.reuse({ ...one, images: [cnb] })).toEqual({ images: {} });
      f.restore(base);
      for (const change of [
        { Id: f.b.Id }, { Architecture: 'arm64' }, { Os: 'windows' }, { Config: { Labels: { [f.label]: 'abcd' } } },
        { RepoDigests: [digest, digest] }, { RepoDigests: [digest, 'registry.example/test@' + id] },
      ]) {
        f.values.images = [{ ...f.a, ...change }]; f.save();
        expect(f.reuse(one)).toEqual({ images: {} });
      }
      expect(f.read()).toEqual(base);
      expect(f.commands().every(cmd => cmd[0] === 'info' || cmd[1] === 'inspect')).toBe(true);
    } finally { await f.stop(); }
  }, 20_000);

  it('does not turn a changed, missing, duplicate or ambiguous Docker result into batch evidence', async () => {
    const f = await batchFixture();
    try {
      const before = f.read();
      const { a, b } = f;
      for (const rows of [
        [a], [a, a], [a, { ...b, RepoTags: [f.first] }], [b, { ...a, RepoTags: [f.first, f.second] }],
        [b, { ...a, RepoTags: ['registry.example/test:other'] }], [b, { ...a, Id: b.Id }],
        [b, { ...a, RepoDigests: [digest, digest] }], [b, { ...a, RepoDigests: [digest, 'registry.example/test@' + id] }],
        [b, { ...a, RepoDigests: b.RepoDigests }], [b, { ...a, Architecture: 'arm64' }], [b, { ...a, Os: 'windows' }],
        [b, { ...a, Config: { Labels: { [f.label]: '1'.repeat(40) } } }], [b, { ...a, Config: {} }],
      ]) {
        f.values.images = rows; f.save();
        expect(f.reuse()).toEqual({ images: {} });
      }
      expect(f.read()).toEqual(before);
      expect(f.commands().every(cmd => cmd[0] === 'info' || cmd[1] === 'inspect')).toBe(true);
    } finally { await f.stop(); }
  }, 15_000);

  it('rejects stale, foreign, unbound and superseded receipts without consulting negative cache or starting a pull', async () => {
    const f = await batchFixture();
    try {
      const base = f.read(), token = f.tokens[0], success = base.settledPulls[token], pin = base.pulls[token];
      const one = { imageDigests: { [f.first]: digest } };
      for (const opts of [
        { ...one, references: 'bad' }, { ...one, instanceId: 'other' }, { ...one, nowMs: success.startedAt - 1 }, { ...one, nowMs: success.startedAt + 120_000 },
        { imageDigests: {} }, { imageDigests: { [f.first]: 'registry.example/other@' + id } },
        { imageDigests: { [f.first]: 'registry.example/test@' + id } }, { imageDigests: { 'registry.example/test:main': digest } },
        { imageDigests: Object.fromEntries(Array.from({ length: 17 }, (_, i) => ['registry.example/test:sha-' + i.toString().padStart(40, '0'), digest])) },
      ]) expect(f.reuse(opts)).toEqual({ images: {} });
      for (const patch of [
        { daemonId: 'another' }, { instanceId: 'another' }, { reservation: 'invalid' }, { observedId: f.b.Id },
        { registryDigest: id }, { observation: 'absent' }, { exitCode: 1 }, { outcome: 'missing' }, { executionState: 'timeout' },
      ]) {
        f.restore({ ...base, settledPulls: { [token]: { ...success, ...patch } } });
        expect(f.reuse(one)).toEqual({ images: {} });
      }
      for (const patch of [
        { daemonId: 'other-daemon' }, { pulls: {} }, { pulls: { [token]: { ...pin, nativePull: false } } },
        { settledPulls: {} }, { settledPulls: { ...base.settledPulls, duplicate: success } },
        { settledPulls: { conflict: { ...success, startedAt: success.startedAt - 1, completedAt: success.startedAt + 1 }, ...base.settledPulls } },
        { settledPulls: { ...base.settledPulls, newer: { image: f.first, startedAt: success.startedAt + 1, outcome: 'missing' } } },
        { settledPulls: { ...base.settledPulls, unconfirmed: { image: f.first, outcome: 'host-idle-ended-write' } } },
      ]) {
        f.restore({ ...base, ...patch });
        expect(f.reuse(one)).toEqual({ images: {} });
      }
      expect(f.commands().every(cmd => cmd[0] === 'info')).toBe(true);
      f.restore({ ...base, pulls: { ...base.pulls, pending: { ...pin, instanceId: 'other', confirmed: false } } });
      expect(Object.keys(f.reuse().images)).toEqual([f.second]);
      expect(f.commands().at(-1)).toEqual(['image', 'inspect', f.second]);
      expect(f.read().pulls[token]).toEqual(pin);
      f.restore(base);
      expect(f.request(f.input, 'unix://' + path.join(f.root, 'no-engine.sock'))).toEqual({ images: {} });
      expect(f.read()).toEqual(base);
    } finally { await f.stop(); }
  }, 20_000);
  it('spends the original deadline on daemon startup before launching a native pull', () => {
    const f=fixture(), image='registry.example/test:old';
    const pin=f.request({action:'prepare',image,nativePull:true,peakBytes:1024});
    f.values.infoDelay=0.65;f.save();
    expect(f.request({action:'execute-pull',token:pin.token,image,pullTimeoutMs:90_000,pullDeadlineMs:Date.now()+350}))
      .toEqual({outcome:'verification-unavailable',recorded:false});
    const commands=fs.readFileSync(f.calls,'utf8').trim().split('\n').map(line=>JSON.parse(line) as string[]);
    expect(commands.some(command=>command[0]==='pull')).toBe(false);
    const ledger=JSON.parse(fs.readFileSync(path.join(f.root,'catalog','images.json'),'utf8'));
    expect(ledger.pulls[pin.token].startedAt).toBeUndefined();
  });
  it('reuses a settled exact commit after its temporary pin has expired', () => {
    const f = fixture();
    const commit = 'c'.repeat(40);
    const image = `registry.example/test:sha-${commit}`;
    const repoDigest = `registry.example/test@${id}`;
    const request = { action: 'prepare', image, forceNew: true, nativePull: true, peakBytes: 1024 };
    const pin = f.request(request);
    f.values.pullImage = {
      ...f.image([image]), RepoDigests: [repoDigest], Config: { Labels: { 'org.opencontainers.image.revision': commit } },
    };
    f.save();
    f.request({ action: 'execute-pull', token: pin.token, image, pullTimeoutMs: 1_000 });
    f.request({ action: 'settle-pulls', token: pin.token });
    const later = now + 600_001;
    f.request({ action: 'publish', references: [], nowMs: later });
    expect(f.request({}).pullReservations).toEqual([]);
    const reuse = { ...request, budgetBytes: 1, reuseVerifiedRevision: commit, nowMs: later };
    f.values.images = [{ ...f.values.pullImage, RepoDigests: [digest] }];
    f.save();
    expect(() => f.request(reuse)).toThrow(/host-image-cache-budget-exceeded/);
    f.values.images = [f.values.pullImage];
    f.save();
    expect(f.request(reuse)).toMatchObject({ confirmedImage: { Id: id, RepoDigests: [repoDigest] } });
    expect(f.request({}).pullReservations).toMatchObject([{ confirmed: true, reservedBytesEstimate: 0 }]);
  });
  it('admits new pulls with 33 overdue records while retaining old bytes, references and evidence', () => {
    const f = fixture();
    f.request({ action: 'publish', references: [] });
    const ledgerPath = path.join(f.root, 'catalog', 'images.json');
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    const older = now - 600_001;
    const old = Object.fromEntries(Array.from({ length: 33 }, (_, index) => [index.toString(16).padStart(32, '0'), {
      image: `registry.example/test:old-${index}`, instanceId: index % 2 ? 'master-a' : 'master-b',
      createdAt: older, ...(index % 3 ? { startedAt: older, nativePull: true } : {}),
      beforeId: null, reserveBytes: 1024,
    }]));
    fs.writeFileSync(ledgerPath, JSON.stringify({ ...ledger, pulls: old }));
    const first = { action: 'prepare', image: 'registry.example/test:new-1', forceNew: true,
      nativePull: true, peakBytes: 1024, budgetBytes: 36 * 1024 };
    const second = { ...first, image: 'registry.example/test:new-2', instanceId: 'master-b' };
    f.values.images = [f.image(['registry.example/test:old-0'])];
    f.save();
    expect(() => f.request({ ...first, budgetBytes: 35 * 1024 - 1 })).toThrow(/host-image-cache-budget-exceeded/);
    expect(() => f.request({ ...first, budgetBytes: 0 })).toThrow(/unsettled-image-pull-budget-reached/);
    expect(f.request(first)).toMatchObject({ token: expect.any(String) });
    expect(f.request(second)).toMatchObject({ token: expect.any(String) });
    expect(() => f.request({ ...first, image: 'registry.example/test:new-3' })).toThrow(/host-image-cache-budget-exceeded/);
    const report = f.request({ budgetBytes: 36 * 1024 });
    expect(report.pullBudget).toMatchObject({
      reservedBytes: 35 * 1024, overdueCount: 33, activeSlotCount: 2, slotLimit: 32, reconciliationCount: 33,
    });
    expect(report.held).toMatchObject([{ identity: id, reason: 'current-rollback-or-inflight-reference' }]);
    expect(report.pullReservations[0]).toMatchObject({ slotState: 'awaiting-reconciliation' });
    const after = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')).pulls;
    for (const [token, row] of Object.entries(old)) expect(after[token]).toEqual(row);
  });
  it('rejects 32 active reservations before inventory but admits a zero-byte immutable pin', () => {
    const f = fixture();
    f.request({ action: 'publish', references: [] });
    const ledgerPath = path.join(f.root, 'catalog', 'images.json');
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    const pulls = Object.fromEntries(Array.from({ length: 32 }, (_, index) => [index.toString(16).padStart(32, '0'), {
      image: `registry.example/test:active-${index}`, instanceId: 'master-a', createdAt: now - 600_001,
      startedAt: now, nativePull: true, beforeId: null, reserveBytes: 1024,
    }]));
    fs.writeFileSync(ledgerPath, JSON.stringify({ ...ledger, pulls }));
    const callsBeforeBlock = fs.readFileSync(f.calls, 'utf8').length;
    expect(() => f.request({ action: 'prepare', image: 'registry.example/test:another', nativePull: true, references: [digest] }))
      .toThrow(/unsettled-image-pull-budget-reached/);
    expect(fs.readFileSync(f.calls, 'utf8').slice(callsBeforeBlock)).not.toContain('["image", "ls"');
    expect(JSON.parse(fs.readFileSync(ledgerPath, 'utf8')).masters['master-a'].references).toEqual([digest]);
    f.values.images = [f.image()];
    f.save();
    expect(f.request({ action: 'prepare', image: digest, requirePresent: true }))
      .toMatchObject({ token: expect.any(String), alreadyPresent: true });
    expect(f.request({}).pullBudget).toMatchObject({ activeSlotCount: 32, reconciliationCount: 0 });
  });
  it('fences a delayed native worker as soon as its reservation leaves the active window', () => {
    const f = fixture(), image = 'registry.example/test:old';
    const pin = f.request({ action: 'prepare', image, nativePull: true, peakBytes: 1024 });
    expect(() => f.request({ action: 'execute-pull', token: pin.token, image, pullTimeoutMs: 1_000, nowMs: now + 600_001 }))
      .toThrow(/pull-authorization-unconfirmed/);
    expect(fs.readFileSync(f.calls, 'utf8')).not.toContain('["pull"');
    const after = f.request({ action: 'settle-pulls', nowMs: now + 600_001 });
    expect(after.settled).toMatchObject([{ outcome: 'never-started', source: 'scheduled' }]);
    expect(f.request({}).pullReservations).toEqual([]);
  });
  it('releases the bytes of a completed pull whose image can no longer be verified', () => {
    const f = fixture();
    const image = 'registry.example/test:old';
    const pin = f.request({ action: 'prepare', image, nativePull: true, peakBytes: 1024 });
    f.values.pullImage = { ...f.image(), RepoDigests: [`registry.example/test@${id}`] };
    f.save();
    expect(f.request({ action: 'execute-pull', token: pin.token, image, pullTimeoutMs: 1_000 }).recorded).toBe(true);
    const receiptPath = path.join(f.root, 'catalog', `pull-receipt-${pin.token}`);
    const proof = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    fs.writeFileSync(receiptPath, JSON.stringify({ ...proof, observation: 'unconfirmed', observedId: null }));
    f.values.images = [f.image()];
    f.save();
    expect(f.request({ action: 'settle-pulls' }).settled)
      .toMatchObject([{ outcome: 'completed-without-artifact', referenceRetained: true }]);
    expect(f.request({}).pullBudget.reservedBytes).toBe(0);
    expect(f.request({}).pullReservations).toMatchObject([{ image, confirmed: false, slotState: 'reference-only' }]);
  });
  it('settles completed failed refreshes of unchanged cached IDs across independent worker invocations', () => {
    const f=fixture();f.values.images=[f.image()];f.save();f.request({action:'publish',references:[]});
    for(let retry=0;retry<2;retry++){
      const pin=f.request({action:'prepare',image:'registry.example/test:old',forceNew:true,peakBytes:1024});
      expect(()=>f.request({action:'abort',token:pin.token})).toThrow(/failed-pull-created-an-image/);
      expect(f.request({action:'abort',token:pin.token,completedNativeOperation:true}).settled).toBe(true);
      expect(f.request({}).pullReservations).toEqual([]);
    }
  });
  it('keeps failed pull reservations when contents changed or native identity queries fail', () => {
    const f=fixture();f.values.images=[f.image()];f.save();f.request({action:'publish',references:[]});
    const pin=f.request({action:'prepare',image:'registry.example/test:old',forceNew:true,peakBytes:1024});
    f.values.images[0].Id='sha256:'+'c'.repeat(64);f.save();
    expect(()=>f.request({action:'abort',token:pin.token,completedNativeOperation:true})).toThrow(/failed-pull-created-an-image/);
    expect(f.request({}).pullReservations[0].reservedBytesEstimate).toBe(1024);
    f.values.fail=true;f.save();expect(()=>f.request({action:'abort',token:pin.token,completedNativeOperation:true})).toThrow();
    f.values.fail=false;f.save();expect(f.request({}).pullReservations[0].reservedBytesEstimate).toBe(1024);
  });
  it('adopts an explicitly attested legacy build only after exact metadata and registry proof, then keeps fresh native references protected', () => {
    const f=fixture();f.values.images=[f.image()];f.save();f.request({action:'publish',references:[]});
    const adoption={action:'adopt',identity:id,created:f.image().Created,aliases:f.image().RepoTags,digests:[digest],projectId:'retired-project',ownershipEvidence:'Original deployment record and reproducible image artifact',attestedBy:'system-owner-fixture',dataDisposition:'reproducible-artifact',registryProofs:{[digest]:{manifest:{config:{digest:id}},verifiedAt:Date.now()}}};
    expect(()=>f.request({...adoption,aliases:['unrelated:tag']})).toThrow();
    expect(()=>f.request({...adoption,registryProofs:{[digest]:{manifest:{config:{digest:'sha256:'+'c'.repeat(64)}},verifiedAt:Date.now()}}})).toThrow();
    expect(f.request(adoption).registered).toBe(true);expect(f.request({}).candidates).toHaveLength(1);
    f.values.containers=[{Id:'late-stopped-reference',Image:id,State:{Running:false}}];f.save();expect(f.reconcile().removed).toEqual([]);
    f.values.containers=[];f.save();expect(f.reconcile().removed).toEqual([id]);
  });
  it('exposes unresolved peak reservations without disclosing the capability token or treating them as zero usage', () => {
    const f=fixture();f.request({action:'publish',references:[]});const pin=f.request({action:'prepare',image:'pending:image',peakBytes:1024});
    const plan=f.request({});expect(plan.scanStatus).toBe('partial');expect(plan.pullReservations).toHaveLength(1);expect(plan.pullReservations[0].reservedBytesEstimate).toBe(1024);expect(JSON.stringify(plan)).not.toContain(pin.token);
  });
  it('tracks a second platform pull alias on the same ID without claiming unrelated aliases', () => {
    const f=fixture();f.born();const alias='registry.example/test:canonical';const pin=f.request({action:'prepare',image:alias,peakBytes:1});
    f.values.images[0].RepoTags.push(alias);f.save();f.request({action:'confirm',token:pin.token});f.request({action:'publish',references:[],nowMs:now+600001});
    expect(f.request({}).candidates[0].aliases).toEqual(expect.arrayContaining([alias,'registry.example/test:old']));
    expect(f.reconcile().removed).toEqual([id]);
  });
});
describe('image cache orchestration and durable status', () => {
  it('sends deployment digests and current references in one host request within the admission deadline', async () => {
    const exec = vi.fn<IShellExecutor['exec']>().mockResolvedValue({ exitCode: 0, stdout: '{"images":{}}', stderr: '' });
    const current = vi.fn();
    const service = new ImageCacheGovernance({ shell: { exec }, catalog: '/unused', instanceId: 'owned', budgetBytes: 1,
      protectedReferences: () => ['rollback:protected'] });
    await expect(service.reuseDeploymentDigests([digest], current, 2_000)).resolves.toEqual({});
    expect(exec).toHaveBeenCalledOnce();
    const options = exec.mock.calls[0][1]!;
    expect(JSON.parse(options.stdin!)).toMatchObject({ action: 'reuse-deployment-digests', images: [digest], references: ['rollback:protected'] });
    expect(options.timeout).toBeLessThanOrEqual(2_000);
    expect(options.beforeStart).toBe(current);
    expect(current).toHaveBeenCalledTimes(2);
  });

  it('publishes the current protected references with the reservation in one native request', async () => {
    const exec = vi.fn<IShellExecutor['exec']>().mockResolvedValue({ exitCode: 0, stdout: '{"token":"fixture"}', stderr: '' });
    const service = new ImageCacheGovernance({ shell: { exec }, catalog: '/unused', instanceId: 'owned', budgetBytes: 1, protectedReferences: () => [digest] });
    await expect(service.prepare('registry.example/test:new', () => {})).resolves.toEqual({ token: 'fixture' });
    expect(exec).toHaveBeenCalledOnce();
    expect(JSON.parse(exec.mock.calls[0][1]!.stdin!)).toMatchObject({ action: 'prepare', references: [digest] });
  });

  it('retries a busy runtime catalog with freshly read protection references', async () => {
    const exec = vi.fn<IShellExecutor['exec']>()
      .mockResolvedValueOnce({ exitCode: 3, stdout: '{"catalogError":"catalog-busy"}', stderr: '' })
      .mockResolvedValueOnce({ exitCode: 0, stdout: '{"published":true}', stderr: '' });
    const references = vi.fn<() => string[]>().mockReturnValueOnce(['previous']).mockReturnValueOnce(['current']);
    const service = new ImageCacheGovernance({ shell: { exec }, catalog: '/unused', instanceId: 'owned', budgetBytes: 1, protectedReferences: references });

    await expect(service.publish()).resolves.toEqual({ published: true });

    expect(exec.mock.calls.map(([, options]) => JSON.parse(options!.stdin!).references)).toEqual([['previous'], ['current']]);
    expect(exec.mock.calls[1][1]!.timeout).toBeLessThan(exec.mock.calls[0][1]!.timeout!);
  });

  it('does not retry a lock-busy request after its deployment lease expires', async () => {
    let current = true;
    const exec = vi.fn<IShellExecutor['exec']>().mockImplementationOnce(async () => {
      setTimeout(() => { current = false; }, 0);
      return { exitCode: 3, stdout: '{"catalogError":"catalog-busy"}', stderr: '' };
    });
    const service = new ImageCacheGovernance({ shell: { exec }, catalog: '/unused', instanceId: 'owned', budgetBytes: 1, protectedReferences: () => [] });
    await expect(service.prepare(digest, () => { if (!current) throw new Error('lease expired'); })).rejects.toThrow('lease expired');
    expect(exec).toHaveBeenCalledOnce();
  });

  it('does not repeat a native operation with an unconfirmed outcome', async () => {
    const exec = vi.fn<IShellExecutor['exec']>().mockResolvedValue({ exitCode: 1, stdout: '', stderr: 'native operation failed' });
    const service = new ImageCacheGovernance({ shell: { exec }, catalog: '/unused', instanceId: 'owned', budgetBytes: 1, protectedReferences: () => [] });
    await expect(service.confirm('receipt', () => {})).rejects.toThrow('对象身份或引用未确认');
    expect(exec).toHaveBeenCalledOnce();
  });

  it.each([
    { versionId: 'fixed-version' },
    { hasOneShotOptions: true },
  ])('protects an in-flight one-shot deployment without making it replayable (%j)', (oneShot) => {
    const commitSha = 'a'.repeat(40);
    const run = { id: 'run', branchId: 'branch', projectId: 'project', operationId: 'operation', operationGeneration: 4,
      configHash: 'config', commitSha, versionId: oneShot.versionId } as DeploymentRun;
    const intent = captureDeploymentIntent(run, {
      request: { kind: 'deploy', branchId: run.branchId, projectId: run.projectId, configHash: run.configHash,
        commitSha, commitPinned: true, trigger: 'manual', ...oneShot },
      input: { profiles: [{ id: 'web', dockerImage: digest }] as any, configuredEnv: {}, configHash: run.configHash,
        targetCommitSha: commitSha, ciTargetSha: undefined, profileOverrides: undefined },
    });
    const state = {
      getDeploymentIntents: () => [intent], getDeploymentRun: () => run,
      getBranch: () => ({ id: run.branchId }), getDeploymentVersions: () => [], getReleaseBatches: () => [],
    };
    expect(() => readDeploymentIntent(run, intent)).toThrow('Deployment intent target mismatch');
    expect(collectImageCacheReferences(state as any)).toContain(digest);
    expect(() => readDeploymentIntent(run, { ...intent, inputDigest: 'invalid' }, 'image-protection'))
      .toThrow('Deployment intent content mismatch');
    if (oneShot.versionId) {
      expect(() => readDeploymentIntent({ ...run, versionId: 'wrong-version' }, intent, 'image-protection'))
        .toThrow('Deployment intent target mismatch');
    }
  });
  it('does not call a registry or delete when durable audit is unavailable', async () => {
    const shell = { exec: vi.fn() };
    const service = new ImageCacheGovernance({ shell: shell as any, catalog: '/unused', instanceId: 'owned', budgetBytes: 1, protectedReferences: () => [] });
    const request = vi.spyOn(service, 'request').mockImplementation(async action => action === 'preview' ? { nextBatch: [{ identity: id, recoveryDigests: [digest] }] } : action === 'reconcile' ? { held: [], pending: [id], failed: [], counts: {} } : {});
    const result: any = await service.inspect(false);expect(shell.exec).not.toHaveBeenCalled();expect(result.failed).toHaveLength(1);
    const reconcile = request.mock.calls.find(c => c[0] === 'reconcile')?.[1];
    expect(typeof reconcile === 'function' ? reconcile() : reconcile).toMatchObject({ targetIdentities: [] });
  });
  it('preserves the current ledger anchor independently of idle cache generation order', () => {
    const state = { getDeploymentVersions: () => Array.from({ length: 8 }, (_, i) => ({ id: String(i), projectId: 'p', branchId: 'b', createdAt: '2026-11-' + String(10 - i).padStart(2, '0'), profiles: [{ profileId: 'web', artifactImage: 'image:' + i, reusable: true }] })), getBranch: () => ({ id: 'b', projectId: 'p', status: 'idle', currentVersionId: '7', lastAccessedAt: '2026-01-01' }), getProject: () => undefined, getDefaultBranchFor: () => undefined, getDeploymentIntents: () => [], getReleaseBatches: () => [] };
    const refs = collectImageCacheReferences(state as any);expect(refs).toContain('image:7');expect(refs).toContain('image:0');
  });
  it('checks idle retention once per branch, without sharing a decision across branches or inventories', () => {
    const versions = ['idle', 'active'].flatMap(branchId => Array.from({ length: 8 }, (_, i) => ({
      id: branchId + i, projectId: 'p', branchId, createdAt: '2026-11-0' + (8 - i),
      profiles: [{ profileId: 'web', artifactImage: branchId + ':' + i, reusable: true }],
    })));
    const getReleaseBatches = vi.fn(() => []);
    const state = {
      getDeploymentVersions: () => versions, getDeploymentIntents: () => [], getReleaseBatches,
      getProject: () => undefined, getDefaultBranchFor: () => undefined,
      getBranch: (id: string) => ({ id, projectId: 'p', status: id === 'idle' ? 'idle' : 'running', lastAccessedAt: '2026-01-01' }),
    };
    const collect = (pinned: string[]) => collectImageCacheReferences(state as any, pinned, 5, 7, Date.parse('2026-12-01'));
    const refs = collect([]);
    expect(refs).toContain('active:4');
    expect(refs).not.toContain('idle:2');
    expect(getReleaseBatches.mock.calls.filter(args => args.length)).toHaveLength(1);
    expect(collect(['idle'])).toContain('idle:4');
  });
  it('pins the real default reusable rollback even when it lies outside both cache-generation windows', () => {
    const state = { getDeploymentVersions: () => Array.from({ length: 8 }, (_, i) => ({ id: String(i), projectId: 'p', branchId: 'b', createdAt: '2026-11-' + String(10 - i).padStart(2, '0'), profiles: [{ profileId: 'web', artifactImage: 'image:' + i, reusable: i === 7 }] })), getBranch: () => ({ id: 'b', projectId: 'p', status: 'idle', currentVersionId: '0', lastAccessedAt: '2026-01-01' }), getProject: () => undefined, getDefaultBranchFor: () => undefined, getDeploymentIntents: () => [], getReleaseBatches: () => [] };
    const refs = collectImageCacheReferences(state as any);expect(refs).toEqual(expect.arrayContaining(['image:0', 'image:1', 'image:7']));expect(refs).not.toContain('image:3');
  });
  it('restores an interrupted execution honestly and bounds retained evidence', () => {
    let saved: any;const journal = { read: () => saved, write: (v: any) => { saved = v; } };
    recordReclaimExecution(journal, { id: 'a'.repeat(32), status: 'running', report: { held: Array(2000).fill({ reason: 'protected' }), counts: { held: 2000 } } });
    const restored = resumedReclaimExecution(journal);expect(restored.status).toBe('interrupted');expect(restored.report.held).toHaveLength(20);expect(restored.report.counts.held).toBe(2000);
  });
  it('pins an old prepared batch version and releases its cache pin after cancellation without removing the version record', () => {
    const batch: any = { versionId:'7',branchId:'b',projectId:'p',status:'ready',targets:[] };
    const versions = Array.from({ length:8 },(_,i)=>({id:String(i),projectId:'p',branchId:'b',createdAt:new Date(2026,10,10-i).toISOString(),profiles:[{profileId:'web',artifactImage:'image:'+i,reusable:true}]}));
    const state = { getDeploymentVersions:()=>versions,getReleaseBatches:()=>[batch],getBranch:()=>({id:'b',projectId:'p',status:'idle',currentVersionId:'0',lastAccessedAt:'2026-01-01'}),getProject:()=>undefined,getDefaultBranchFor:()=>undefined,getDeploymentIntents:()=>[] };
    expect(collectImageCacheReferences(state as any)).toContain('image:7');
    batch.status='cancelled';expect(collectImageCacheReferences(state as any)).not.toContain('image:7');
    expect(versions.find(v=>v.id==='7')).toBeTruthy();
    batch.status='ready';batch.versionId='missing';expect(()=>collectImageCacheReferences(state as any)).toThrow(/未确认/);
  });
  it('preserves a batch fixed version when version-ledger pruning crosses its ordinary limit, including after restart', async () => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'batch-version-retention-'));roots.push(root);const file=path.join(root,'state.json');
    const state=new StateService(file,root);state.load();state.addProject({id:'p',slug:'p',name:'p'} as any);state.addBranch({id:'b',projectId:'p',branch:'feature/batch',status:'idle',services:{}} as any);
    state.saveReleaseBatch({id:'batch',projectId:'p',branchId:'b',versionId:'v0',status:'ready',targets:[],createdAt:new Date().toISOString()} as any);
    for(let i=0;i<102;i++)state.addDeploymentVersion({id:'v'+i,projectId:'p',branchId:'b',commitSha:'a'.repeat(40),createdAt:new Date(2026,10,1,0,0,i).toISOString(),profiles:{}} as any);
    await state.flush();const restarted=new StateService(file,root);restarted.load();
    expect(restarted.getDeploymentVersion('v0')).toBeTruthy();expect(restarted.getDeploymentVersion('v1')).toBeUndefined();
    expect(restarted.getReleaseBatch('batch')?.versionId).toBe('v0');
  });
  it('recovers the same job identity from the actual state file after a service restart', async () => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'resource-job-restart-'));roots.push(root);const file=path.join(root,'state.json');
    const state=new StateService(file,root);state.load();
    recordReclaimExecution(state.resourceRetirementJournal('owned-host','images'),{id:'c'.repeat(32),status:'running',startedAt:new Date().toISOString()});await state.flush();
    const restarted=new StateService(file,root);restarted.load();
    const result=resumedReclaimExecution(restarted.resourceRetirementJournal('owned-host','images'));expect(result.id).toBe('c'.repeat(32));expect(result.status).toBe('interrupted');
  });
});

it('rotates beyond two blocked recoveries without skipping the rest of the known image window', async () => {
  const f = fixture();
  f.born();
  const catalog = path.join(f.root, 'catalog', 'images.json');
  const state = JSON.parse(fs.readFileSync(catalog, 'utf8'));
  const original = state.images[id];
  const ids = ['1','2','3','4'].map(n => 'sha256:' + n.repeat(64));
  state.images = {};
  f.values.images = ids.map((identity, i) => {
    const aliases = ['registry.example/test:old-' + i];
    const digests = ['registry.example/test@' + identity];
    state.images[identity] = { ...original, id: identity, aliases, digests };
    return { ...f.image(aliases), Id: identity, RepoDigests: digests };
  });
  fs.writeFileSync(catalog, JSON.stringify(state));
  f.save();
  const socket = path.join(f.root, 'engine.sock');
  const server = spawn('python3', ['-c', `
import socketserver,http.server,json
class Handler(http.server.BaseHTTPRequestHandler):
 def log_message(self,*args):pass
 def do_GET(self):
  value={'/info':{'ID':'owned-daemon','DockerRootDir':${JSON.stringify(f.root)}},'/containers/json?all=1':[]}[self.path]
  content=json.dumps(value).encode()
  self.send_response(200);self.send_header('Content-Length',str(len(content)));self.end_headers();self.wfile.write(content)
with socketserver.UnixStreamServer(${JSON.stringify(socket)},Handler) as server:
 print('ready',flush=True);server.serve_forever()
`], { stdio: ['ignore','pipe','ignore'] });
  const exited = once(server, 'exit');
  try {
    await once(server.stdout!, 'data');
    const request = (params = {}) => f.request({ diskReserveBytes: 1, knownBatch: true, ...params }, 'unix://' + socket);
    const first = request();
    expect(first.nextBatch.map((i: any) => i.identity)).toEqual(ids.slice(0, 2));
    const failed = request({ action: 'reconcile', targetIdentities: [], attemptedIdentities: ids.slice(0, 2), scanCursor: first.scanCursor });
    expect(failed.removed).toEqual([]);
    const next = request();
    expect(next.nextBatch.map((i: any) => i.identity)).toEqual(ids.slice(2));
    expect(next.batchCoverage).toMatchObject({ catalog: 4, attempted: 4, inspected: 4, unresolved: 0 });
    const target = ids[2];
    const proof = { ['registry.example/test@' + target]: { manifest: { config: { digest: target } }, verifiedAt: Date.now() } };
    const result = request({ action:'reconcile', scanCursor:next.scanCursor, targetIdentities:[target], registryProofs:proof });
    expect(result.removed).toEqual([target]);
    expect(Object.keys(JSON.parse(fs.readFileSync(catalog,'utf8')).images).sort()).toEqual([ids[0],ids[1],ids[3]]);
  } finally { server.kill(); await exited; }
}, 20_000);

it('retains the partial inventory evidence, retries the narrow path and eventually rechecks the full inventory', async () => {
  const service = new ImageCacheGovernance({
    shell: {} as IShellExecutor, catalog: '/unused', instanceId: 'owner',
    budgetBytes: 1024, diskReserveBytes: 512, protectedReferences: () => [digest],
  });
  const spy = vi.spyOn(Date, 'now').mockReturnValue(100_000);
  let large = 0, narrow = 0, writes = 0;
  const coverage = { catalog: 11, attempted: 4, inspected: 3, unresolved: 1, unoffered: 0 };
  vi.spyOn(service, 'request').mockImplementation(async (op, input) => {
    const payload = typeof input === 'function' ? input(10_000) : input;
    if (op === 'publish') return { published: true };
    if (op === 'reconcile') {
      writes++;
      expect(payload?.references).toEqual([digest]);
      return { knownBatch:payload?.knownBatch, held:[], removed:[], failed:[], pending:[], counts:{} };
    }
    expect(op).toBe('preview');
    if (payload?.knownBatch) {
      narrow++;
      return { scanStatus:'partial', knownBatch:true, scanCursor:id, batchCoverage:coverage, nextBatch:[],
        held:[{ identity:id, reason:'running-or-stopped-container-reference' }] };
    }
    large++;
    return large > 1 ? { scanStatus:'complete', nextBatch:[] } : { catalogError:'docker-query-timeout' };
  });
  try {
    expect(await service.inspect(false)).toMatchObject({
      inventoryError:'docker-query-timeout', scanCursor:id, batchCoverage:coverage, knownBatch:true,
      batchHeld:{ 'running-or-stopped-container-reference':1 },
    });
    // Older ImageCachePanel builds disable manual reconciliation by catalogError.
    expect(await service.inspect()).toMatchObject({
      scanStatus:'partial', knownBatch:true, canExecute:false,
      inventoryError:'docker-query-timeout', catalogError:'docker-query-timeout', batchCoverage:coverage,
    });
    expect([large,narrow,writes]).toEqual([1,2,1]);
    expect(await service.inspect(false)).toMatchObject({ knownBatch:true });
    expect([large,narrow,writes]).toEqual([1,3,2]);
    spy.mockReturnValue(500_000);
    expect(await service.inspect()).toMatchObject({ scanStatus:'complete' });
    expect([large,narrow,writes]).toEqual([2,3,2]);
  } finally { spy.mockRestore(); }
});

it('does not mask a catalog failure or alter a non-dynamic preview', async () => {
  for (const [diskReserveBytes,reason] of [[0,'docker-query-timeout'],[512,'catalog-busy']] as const) {
    const service = new ImageCacheGovernance({ shell:{} as IShellExecutor, catalog:'/unused',
      instanceId:'owner', budgetBytes:1024, diskReserveBytes, protectedReferences:() => [] });
    const request = vi.spyOn(service,'request').mockResolvedValue({ catalogError:reason });
    expect(await service.inspect()).toEqual({ catalogError:reason });
    expect(request).toHaveBeenCalledTimes(1);
  }
});

it('keeps the final inventory failure separate from the earlier Docker timeout', async () => {
  const service = new ImageCacheGovernance({
    shell: {} as IShellExecutor, catalog: '/unused', instanceId: 'owner',
    budgetBytes: 1024, diskReserveBytes: 512, protectedReferences: () => [],
  });
  vi.spyOn(service, 'request').mockImplementation(async (op, input) => {
    const payload = typeof input === 'function' ? input(10_000) : input;
    if (op === 'publish') return { published: true };
    if (op === 'reconcile') return { catalogError: 'catalog-busy', scanStatus: 'partial' };
    return payload?.knownBatch ? { knownBatch: true, nextBatch: [], scanCursor: id }
      : { catalogError: 'docker-query-timeout' };
  });
  expect(await service.inspect(false)).toMatchObject({
    inventoryError: 'docker-query-timeout', catalogError: 'catalog-busy', scanStatus: 'partial',
  });
});

describe('targeted owner review of historical images', () => {
  const second = 'sha256:' + '2'.repeat(64);
  const secondDigest = 'registry.example/second@sha256:' + '3'.repeat(64);
  const other = 'sha256:' + '4'.repeat(64);
  function sample() {
    const f = fixture();
    f.values.rejectInventoryList = true;
    f.values.images = [f.image(), { ...f.image(['registry.example/second:tag']), Id: second, RepoDigests: [secondDigest] }];
    f.save();
    return f;
  }
  it('never writes a catalog or infers capacity from a subset, even if one identity is missing or unconfirmed', () => {
    const f = sample();
    f.values.rejectInspect = second;
    f.save();
    const result = f.request({ adoptionIdentities: [second, id, other] });
    expect(result.items.map((row: any) => [row.identity, row.reason])).toEqual([
      [second, 'image-inspection-unconfirmed'], [id, 'legacy-image-ownership-needs-review'], [other, 'image-not-found'],
    ]);
    expect(result).not.toHaveProperty('imageBytesEstimate');
    expect(result).not.toHaveProperty('candidates');
    expect(fs.existsSync(path.join(f.root, 'catalog'))).toBe(false);
    expect(fs.readFileSync(f.calls, 'utf8')).not.toMatch(/"ls"|"pull"|"rm"/);
    for (const ids of [[], [id, id], ['latest'], [id.slice(0, 18)]]) {
      expect(() => f.request({ adoptionIdentities: ids })).toThrow(/invalid-adoption-identities/);
    }
  }, 15000);
  it('looks up fixed project sources only, merging duplicate IDs and preserving each lookup result', () => {
    const f = sample();
    const alias = 'registry.example/alias@' + id;
    f.values.images[0].RepoDigests.push(alias); f.save();
    const missing = 'registry.example/missing@' + other;
    const batch = f.request({ adoptionSources: [digest, missing, alias] });
    expect(batch.items).toHaveLength(1);
    expect(batch.items[0].identity).toEqual(id);
    expect(batch.lookups).toEqual([
      { source: digest, reason: 'resolved', identity: id },
      { source: missing, reason: 'image-not-found' },
      { source: alias, reason: 'resolved', identity: id },
    ]);
    for (const source of ['test:latest', '--format', 'test@' + id + ' ']) {
      expect(() => f.request({ adoptionSources: [source] })).toThrow(/invalid-adoption-identities/);
    }
    expect(fs.existsSync(path.join(f.root, 'catalog'))).toBe(false);
    expect(fs.readFileSync(f.calls, 'utf8')).not.toMatch(/"ls"|"pull"|"rm"/);
  }, 15000);
  it('keeps references, protection and missing registry recovery in the same decision path', () => {
    const f = sample();
    f.values.images[1].RepoDigests = [];
    f.values.containers = [{ Id: 'stopped', Image: id, State: { Running: false } }];
    f.save();
    const inspect = (references: string[]) => f.request({ adoptionIdentities: [id, second], references }).items;
    expect(inspect([]).map((x: any) => x.reason)).toEqual(['running-or-stopped-container-reference', 'registry-recovery-reference-unconfirmed']);
    f.values.containers = []; f.save();
    expect(inspect([digest])[0].reason).toBe('current-rollback-or-inflight-reference');
    f.values.images[0].Config.Labels = { 'cds.protected': 'true' }; f.save();
    expect(inspect([])[0].reason).toBe('explicit-protection');
    expect(fs.existsSync(path.join(f.root, 'catalog'))).toBe(false);
  }, 15000);
  it('registers only the reviewed stable ID with durable audit, rejecting new aliases and late pins without deleting', async () => {
    const f = sample();
    f.request({ action: 'publish', references: [] });
    const file = path.join(f.root, 'catalog', 'images.json');
    const read = () => fs.readFileSync(file, 'utf8');
    const before = read();
    const pins: string[] = [];
    const audit: any[] = [];
    let duringProof: () => void = () => {};
    const cache = new ImageCacheGovernance({
      catalog: path.dirname(file), instanceId: 'master-a', budgetBytes: 1024 ** 3,
      protectedReferences: () => [...pins],
      audit: { record: vi.fn(), recordImmediate: async (row: any) => { audit.push(row); }, findRecent: async () => audit },
      shell: { exec: async (command: string, options: any) => {
        if (command.startsWith('docker manifest inspect ')) {
          duringProof();
          return { exitCode: 0, stdout: JSON.stringify({ config: { digest: command.includes(secondDigest) ? second : id } }), stderr: '' };
        }
        const payload = JSON.parse(options.stdin);
        expect(options.executionLane).toBe(payload.action === 'preview' ? 'observation' : 'operation');
        return { exitCode: 0, stdout: JSON.stringify(f.request(payload)), stderr: '' };
      } } as IShellExecutor,
    });
    const preview = await cache.previewAdoption([id, second]);
    expect(preview.items.map(x => x.reason)).toEqual(Array(2).fill('legacy-image-ownership-needs-review'));
    expect(read()).toBe(before);
    expect(audit).toHaveLength(0);
    function submit(index: number) {
      const row = preview.items[index];
      return cache.adopt({
        identity: row.identity, aliases: row.aliases!, created: row.created!, digests: row.digests!,
        projectId: 'example', ownershipEvidence: 'Reproducible synthetic fixture', attestedBy: 'test-owner',
        dataDisposition: 'reproducible-artifact',
      });
    }
    expect(await submit(0)).toMatchObject({ registered: true, identity: id, deletionAuthorized: false });
    expect(audit).toHaveLength(1);
    const stable = read();
    expect(JSON.parse(stable).images[id]).toMatchObject({ ownerProject: 'example', registryAuditId: audit[0].operationId });
    f.values.images[1].RepoTags.push('registry.example/second:extra'); f.save();
    await expect(submit(1)).rejects.toThrow(/变化/);
    expect(audit).toHaveLength(1);
    f.values.images[1].RepoTags.pop(); f.save();
    duringProof = () => { pins.push(second); };
    await expect(submit(1)).rejects.toThrow(/adoption-no-longer-eligible/);
    expect(read()).toBe(stable);
    expect((await cache.previewAdoption([id])).items[0].reason).toBe('already-registered');
    expect(fs.readFileSync(f.calls, 'utf8')).not.toMatch(/"ls"|"pull"|"rm"/);
    expect(JSON.parse(fs.readFileSync(path.join(f.root, 'docker.json'), 'utf8')).images).toHaveLength(2);
  }, 25000);
});
