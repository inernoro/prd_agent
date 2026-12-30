import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isPerceptionSnapshot } from '../../cds/dist/shared/perception.js';
import { emptySnapshot, restoreSnapshot, acceptFocus, acceptSweep, interruptChecks, MAX_GAP } from '../analysis.mjs';
import { evidenceLog, mapReader, target, parseLog, parseSweep, parseFocus, ObservationError } from '../map.mjs';
import { watcher } from '../watch.mjs';

const revision = 'e'.repeat(40);
const config = { revision, branch: 'prd-agent-feat-sensor', origin: 'https://preview.example.com' };
const bad = { total: 4, available: 3, unavailable: 1, probeEligible: 0, defaultAvailable: true, failures: 1 };
const good = { ...bad, available: 4, unavailable: 0, failures: 0 };
const afterSave = (t) => ({
  ...good,
  recovery: {
    observedAt: t,
    startedAt: t + 500,
    completedAt: t + 1_000,
    phase: 'confirmed',
    markers: 1,
  },
});
const full = (at) => ({ ...bad, at, declared: 21600, selectors: 5, entries: 16 });
const logs = (at) => ({
  at,
  minutes: 360,
  polls: 1,
  lastAt: at,
  ms: 17,
  status: 404,
  requests: 0,
  exceptions: 0,
  literary: 0,
  errors: 0,
});

test('only an explicitly pinned test deployment may be read, with no body, credentials, redirects or arbitrary URLs', async () => {
  const env = {
    PERCEPTION_MAP_SHA: revision,
    PERCEPTION_MAP_BRANCH: config.branch,
    PERCEPTION_MAP_ORIGIN: config.origin,
  };
  assert.deepEqual(target(env), config);
  for (const value of [
    'http://preview.example.com',
    'https://example.com/x',
    'https://name:pw@example.com',
    'https://127.0.0.1',
    'https://example.com:4321',
  ])
    assert.throws(() => target({ ...env, PERCEPTION_MAP_ORIGIN: value }));
  assert.throws(() => target({ ...env, PERCEPTION_MAP_BRANCH: 'prd-agent-main' }));
  const reader = mapReader(config, {
    audit: async () => {},
    request: async (url, init) => {
      assert.equal(url, config.origin + '/api/version');
      assert.equal(init.method, 'GET');
      assert.equal(init.credentials, 'omit');
      assert.equal(init.redirect, 'error');
      assert.equal(init.body, undefined);
      return Response.json({ actualCommit: 'b'.repeat(40), expectedCommit: revision, commitMatch: 'mismatch' });
    },
  });
  await assert.rejects(reader.version(), { code: 'revision' });
});

test('a liveness 404, no traffic, missing heartbeat and a stale summary are different signals', () => {
  const now = Date.now(),
    checkedAt = new Date(now).toISOString();
  const sample = {
    checkedAt,
    revision,
    polls: { windowMinutes: 360, count: 1, lastAt: checkedAt, status: 404, elapsedMs: 17 },
    requests: 0,
    exceptions: 0,
    literary: { count: 0, serverErrors: 0 },
  };
  assert.deepEqual(parseLog(sample, revision, now), logs(now));
  assert.equal(parseLog({ ...sample, polls: { windowMinutes: 360, count: 0 } }, revision, now).lastAt, null);
  assert.throws(() => parseLog(sample, revision, now + 60_000), { code: 'stale' });
  assert.throws(() => parseLog({ ...sample, literary: null }, revision, now));
});

test('untrusted narrative and unrelated failures cannot imply an affected chat model', () => {
  const now = Date.now();
  const item = {
    componentId: 'model-catalog.selector-runtime-contract',
    status: 'fail',
    observedUnit: 'count',
    observedValue: 3,
    time: new Date(now).toISOString(),
    targetCount: 5,
    catalogEntryCount: 16,
    output: 'never parse this',
    'cds:monitor': { intervalSeconds: 21600 },
    literaryChat: good,
  };
  const payload = {
    checks: {
      'model-catalog:selector-runtime-contract': [item],
      'deployment:version-match': [
        {
          componentId: 'deployment.version-match',
          status: 'pass',
          expectedCommit: revision.slice(0, 8),
          actualCommit: revision.slice(0, 8),
        },
      ],
    },
  };
  assert.equal(parseSweep(payload, revision, now).unavailable, 0);
  item.literaryChat = null;
  assert.throws(() => parseSweep(payload, revision, now), { code: 'incomplete' });
  assert.throws(() => parseFocus({ revision, checkedAt: item.time, failures: 0, literaryChat: bad }, revision, now));
  assert.equal(
    parseFocus({ revision, checkedAt: item.time.replace('Z', '+00:00'), failures: 1, literaryChat: bad }, revision, now)
      .at,
    now,
  );
});

test('a weak signal, duplicate cache or interrupted proof never creates a warning or a recovery', () => {
  const now = Date.now();
  const state = emptySnapshot(config, now);
  assert.ok(acceptSweep(state, full(now), now));
  assert.equal(acceptSweep(state, full(now), now + 20_000), false);
  assert.equal(state.incident.alertedAt, null);
  interruptChecks(state, 'source', now + 21_000);
  assert.equal(state.incident, null);
  acceptSweep(state, full(now + 32_000), now + 33_000);
  acceptSweep(state, full(now + 34_000 + MAX_GAP), now + 35_000 + MAX_GAP);
  assert.equal(state.incident.alertedAt, null);
  acceptSweep(state, { ...full(now + 40_000 + MAX_GAP), ...good }, now + 41_000 + MAX_GAP);
  assert.equal(state.incident, null);
  assert.ok(state.events.every((e) => e.kind !== 'restored' && e.kind !== 'warning'));
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'perception-test-'));
  let clock = Date.now(),
    focus = bad;
  const now = () => clock;
  const state = emptySnapshot(config, clock);
  const reader = {
    version: async () => clock,
    ready: async () => ({ at: clock, ok: true }),
    logs: async () => logs(clock),
    sweep: async () => full(clock),
    focus: async () => ({ ...focus, at: clock }),
  };
  const create = () =>
    watcher({
      state,
      reader,
      now,
      filename: join(root, 'tasks.json'),
      save: async () => {
        assert.ok(isPerceptionSnapshot(state), 'all intermediate writes must satisfy the read-only contract');
      },
    });
  let worker = create();
  t.after(async () => {
    await worker.close();
    await rm(root, { force: true, recursive: true });
  });
  return {
    state,
    reader,
    setFocus(value) {
      focus = value;
    },
    async restart() {
      await worker.close();
      worker = create();
    },
    async tick(ms) {
      clock += ms;
      await worker.tick();
      assert.equal(state.fault, null);
    },
    detail: () => worker.detail(state.ticket.id),
    async failTick(ms) {
      clock += ms;
      await worker.tick();
    },
  };
}

test('another observer’s cached sample before the alert is neither a receipt nor an interruption', async (t) => {
  const f = await fixture(t);
  await f.tick(0);
  await f.tick(19_000);
  const s = f.state;
  const cached = { ...afterSave(s.incident.firstAt), at: s.incident.alertedAt - 7_950 };
  const fresh = f.reader.focus;
  let reads = 0;
  f.reader.focus = async () => (++reads === 1 ? cached : fresh());
  await f.tick(4_000);
  assert.equal(reads, 2);
  assert.equal(s.ticket.attempts, 1);
  assert.equal(s.ticket.readings, 1);
  assert.equal(s.focus.unavailable, 1);
  assert.equal(s.incident.firstGoodAt, null);
  assert.equal(s.ticket.verifiedAt, null);
  assert.equal(s.events.filter((e) => e.kind === 'warning').length, 1);
  assert.equal(s.events.filter((e) => ['interrupted', 'saved', 'verified', 'restored'].includes(e.kind)).length, 0);
});

test('a frozen focus timestamp gets at most one cache retry and a truly stale source gets none', async (t) => {
  for (const [age, expected] of [
    [11_950, 2],
    [45_000, 1],
  ]) {
    const f = await fixture(t);
    await f.tick(0);
    await f.tick(19_000);
    const stamp = f.state.incident.alertedAt + 4_000 - age;
    let reads = 0;
    f.reader.focus = async () => {
      reads++;
      return { ...good, at: stamp };
    };
    await f.failTick(4_000);
    assert.equal(reads, expected);
    assert.equal(f.state.fault.code, 'stale');
    assert.equal(f.state.ticket.readings, 0);
    assert.equal(f.state.ticket.appliedAt, null);
    assert.equal(f.state.incident.closedAt, null);
  }
});

test('the real queue provides one lease and two fresh checks, resumes after restart and pairs recovery', async (t) => {
  const f = await fixture(t);
  const s = f.state;
  await f.tick(0);
  assert.equal(s.ticket, null);
  await f.tick(19_000);
  assert.equal(s.ticket.state, 'queued');
  await f.tick(4_000);
  assert.ok(s.ticket.appliedAt);
  assert.equal(s.ticket.readings, 1);
  assert.equal(s.ticket.verifiedAt, null);
  assert.ok(!acceptFocus(s, { ...good, at: s.focus.at }));
  await f.tick(16_000);
  assert.equal(s.ticket.verifiedAt, null);
  assert.equal(s.incident.closedAt, null);
  const first = await f.detail();
  assert.equal(first.history[0].status, 'completed');
  assert.ok(!first.lastSuccessAt);
  assert.equal(first.count, 1);
  await f.restart();
  await f.tick(2_000);
  assert.equal((await f.detail()).id, first.id);
  assert.equal((await f.detail()).count, 1);
  f.setFocus(good);
  await f.tick(16_000);
  assert.equal(s.incident.closedAt, null);
  f.setFocus(bad);
  await f.tick(16_000);
  assert.equal(s.incident.firstGoodAt, null);
  f.setFocus(afterSave(s.focus.at));
  await f.tick(16_000);
  assert.ok(s.incident.firstGoodAt);
  assert.equal(s.ticket.verifiedAt, null);
  await f.tick(16_000);
  assert.equal(s.incident.closedAt, s.focus.at);
  assert.equal(s.ticket.verifiedAt, s.focus.at);
  assert.equal((await f.detail()).lastSuccessAt, s.incident.closedAt);
  assert.equal(s.events.filter((e) => e.kind === 'saved').length, 1);
  assert.equal(s.events.filter((e) => e.kind === 'warning').length, 1);
  assert.equal(s.events.filter((e) => e.kind === 'restored').length, 1);
});

test('the receipt is a finite contract, strips untrusted extra fields and rejects impossible timelines', () => {
  const now = Date.now(),
    iso = (v) => new Date(v).toISOString();
  const proof = {
    observedAt: iso(now - 15_000),
    startedAt: iso(now - 10_000),
    completedAt: iso(now - 5_000),
    phase: 'confirmed',
    markers: 1,
    text: 'private',
  };
  const read = (patch) =>
    parseFocus(
      { revision, checkedAt: iso(now), failures: 0, literaryChat: good, recovery: { ...proof, ...patch } },
      revision,
      now,
    );
  assert.equal(read({}).recovery.markers, 1);
  assert.ok(!JSON.stringify(read({})).includes('private'));
  for (const patch of [
    { markers: 0 },
    { startedAt: iso(now - 20_000) },
    { phase: 'ok' },
    { completedAt: null },
    { markers: -1 },
    { phase: 'fallback' },
    { observedAt: iso(now + 40) },
  ])
    assert.throws(() => read(patch), { code: 'invalid' });
});

test('no success on catalog alone, fallback, old receipts, changing transactions or receipt loss', async (t) => {
  const f = await fixture(t),
    s = f.state;
  await f.tick(0);
  await f.tick(19_000);
  await f.tick(4_000);
  const start = s.focus.at;
  const healthySweep = f.reader.sweep;
  f.reader.sweep = async () => ({ ...(await healthySweep()), ...good });
  const fallback = afterSave(start);
  fallback.recovery = { ...fallback.recovery, phase: 'fallback', markers: 0 };
  for (const sample of [
    good,
    good,
    fallback,
    afterSave(s.startedAt - 1000),
    afterSave(start),
    afterSave(start + 3000),
    good,
    afterSave(start + 3000),
  ]) {
    f.setFocus(sample);
    await f.tick(31_000);
    assert.equal(s.incident.closedAt, null);
    assert.equal(s.ticket.verifiedAt, null);
    assert.ok(!(await f.detail()).lastSuccessAt);
  }
  await f.tick(31_000);
  assert.equal(s.incident.closedAt, s.focus.at);
  assert.equal(s.events.filter((e) => e.kind === 'fallback').length, 1);
  assert.ok(isPerceptionSnapshot(s));
  const fake = structuredClone(s);
  delete fake.focus.recovery;
  assert.equal(isPerceptionSnapshot(fake), false);
  fake.focus.recovery = { ...s.focus.recovery, secret: 'private' };
  assert.equal(isPerceptionSnapshot(fake), false);
});

test('a failed independent check is not a completed repair and does not clear a warning', async (t) => {
  const f = await fixture(t);
  await f.tick(0);
  await f.tick(19_000);
  f.reader.focus = async () => {
    throw new ObservationError('source');
  };
  await f.failTick(4_000);
  const s = f.state;
  assert.equal(s.fault.code, 'source');
  assert.equal(s.ticket.appliedAt, null);
  assert.equal(s.ticket.verifiedAt, null);
  assert.equal(s.incident.closedAt, null);
  assert.equal((await f.detail()).history[0].status, 'failed');
});

test('a new literary 5xx advances the periodic inspection once, no replay on repeated counts', async (t) => {
  const f = await fixture(t);
  let scans = 0;
  const sweep = f.reader.sweep;
  f.reader.sweep = async () => {
    scans++;
    return { ...(await sweep()), ...good };
  };
  await f.tick(0);
  assert.equal(f.state.next.kind, 'sweep');
  const logged = f.reader.logs;
  f.reader.logs = async () => ({ ...(await logged()), errors: 1, literary: 1, requests: 1 });
  await f.tick(15_000);
  assert.equal(scans, 2);
  assert.equal(f.state.events.filter((e) => e.kind === 'expedite').length, 1);
  await f.tick(15_000);
  assert.equal(scans, 2);
  assert.equal(f.state.ticket, null);
});

test('concurrent ticks share work and an early HTTP error schedules a single inspection after cooldown', async (t) => {
  const f = await fixture(t);
  const baseLogs = f.reader.logs;
  const probe = f.reader.sweep;
  let sweeps = 0,
    requests = 0,
    failed = false;
  f.reader.logs = async () => {
    requests++;
    return { ...(await baseLogs()), status: failed ? 503 : 404 };
  };
  f.reader.sweep = async () => {
    sweeps++;
    return { ...(await probe()), ...good };
  };
  await Promise.all([f.tick(0), f.tick(0)]);
  assert.equal(requests, 1);
  failed = true;
  await f.tick(4_000);
  assert.equal(sweeps, 1);
  assert.equal(f.state.next.at, f.state.sweep.at + 12_000);
  await f.tick(8_000);
  assert.equal(sweeps, 2);
  assert.equal(f.state.events.filter((e) => e.kind === 'expedite').length, 1);
  // Application reachability alone cannot prove a failure of a specific model.
  assert.equal(f.state.ticket, null);
  await f.tick(4_000);
  assert.equal(sweeps, 2);
});

test('a version change cannot deliver a recovery, and a new incident after recovery obtains a new ticket', async (t) => {
  const f = await fixture(t);
  await f.tick(0);
  await f.tick(19_000);
  await f.tick(4_000);
  await f.tick(16_000);
  const ticket = f.state.ticket.id;
  f.setFocus(afterSave(f.state.focus.at));
  await f.tick(16_000);
  const readVersion = f.reader.version;
  await f.restart();
  f.reader.version = async () => {
    throw new ObservationError('revision');
  };
  await f.failTick(16_000);
  assert.equal(f.state.fault.code, 'revision');
  assert.equal(f.state.incident.firstGoodAt, null);
  assert.equal(f.state.incident.closedAt, null);
  f.reader.version = readVersion;
  const baseline = f.reader.sweep;
  f.reader.sweep = async () => ({ ...(await baseline()), ...good });
  await f.tick(5_000);
  assert.equal(f.state.incident.closedAt, null);
  await f.tick(16_000);
  assert.ok(f.state.incident.closedAt);
  f.reader.sweep = baseline;
  await f.tick(91_000);
  assert.equal(f.state.ticket, null);
  assert.equal(f.state.incident.strikes, 1);
  await f.tick(19_000);
  assert.notEqual(f.state.ticket.id, ticket);
  assert.equal(f.state.events.filter((e) => e.kind === 'warning').length, 2);
  assert.equal(f.state.events.filter((e) => e.kind === 'restored').length, 1);
});

test('the observable log is bounded without losing the original incident and receipt', async (t) => {
  const f = await fixture(t);
  await f.tick(0);
  await f.tick(19_000);
  await f.tick(4_000);
  await f.tick(16_000);
  const ticket = f.state.ticket.id;
  for (let i = 0; i < 52; i++) await f.tick(4_000);
  assert.equal(f.state.events.length, 48);
  assert.equal(f.state.events[0].id, f.state.serial);
  assert.equal(f.state.ticket.id, ticket);
  assert.equal(f.state.ticket.attempts, 1);
  assert.equal((await f.detail()).count, 1);
  assert.ok(isPerceptionSnapshot(f.state));
});

test('unhealthy HTTP 503 is a readiness observation and does not stop catalog inspection or focused healing', async (t) => {
  const f = await fixture(t);
  const reader = mapReader(config, {
    request: async () => Response.json({ status: 'unhealthy' }, { status: 503 }),
    audit: async () => {},
  });
  f.reader.ready = reader.ready;
  await f.tick(0);
  assert.equal(f.state.ready.ok, false);
  assert.ok(f.state.sweep);
  await f.tick(19_000);
  await f.tick(4_000);
  await f.tick(16_000);
  assert.equal(f.state.ticket.verifiedAt, null);
  assert.equal(f.state.ready.ok, false);
  assert.equal(f.state.events.filter((e) => e.kind === 'ready').length, 1);
  for (const [status, body] of [
    [503, 'healthy'],
    [503, 'unknown'],
    [200, 'unhealthy'],
    [200, 'missing'],
    [502, 'unhealthy'],
  ]) {
    const other = mapReader(config, {
      request: async () => Response.json({ status: body }, { status }),
      audit: async () => {},
    });
    await assert.rejects(other.ready());
    await assert.rejects(other.logs());
  }
});

test('a private audit preserves each attempt before consumption, distinguishes failures and drops arbitrary values', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'perception-audit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const secret = 'unsafe-person@example.com';
  const queue = [
    new Response('<title>' + secret + '</title>', {
      status: 502,
      headers: { 'content-type': 'text/html;charset=utf-8', 'x-request-id': secret },
    }),
    new Response('{' + secret, { headers: { 'content-type': 'application/json' } }),
    Response.json({ status: 'healthy', token: secret, code: 401, message: secret }, { status: 503 }),
    Response.json({ status: 'unhealthy', code: 503, app: { password: secret } }, { status: 503 }),
    new Response(secret.repeat(20_000), { headers: { 'content-type': 'application/json' } }),
    Response.json({ status: 'healthy' }, { status: 500 }),
  ];
  const reader = mapReader(config, {
    audit: evidenceLog(directory),
    request: async () => {
      if (queue.length) return queue.shift();
      throw new Error(secret);
    },
  });
  for (let i = 0; i < 3; i++) await assert.rejects(reader.ready());
  assert.equal((await reader.ready()).ok, false);
  for (let i = 0; i < 3; i++) await assert.rejects(reader.ready());
  await assert.rejects(reader.focus(AbortSignal.abort()), { code: 'timeout' });
  const file = join(directory, 'observations.ndjson');
  const raw = await readFile(file, 'utf8');
  assert.ok(!raw.includes(secret) && !raw.includes('password') && !raw.includes('token'));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const records = raw
    .trim()
    .split('\n')
    .map((row) => JSON.parse(row));
  const calls = records.filter((r) => r.operationId);
  assert.equal(new Set(calls.map((x) => x.requestId)).size, 8);
  assert.deepEqual(
    calls.map((x) => x.attempt),
    [1, 2, 3, 4, 1, 2, 3, 1],
  );
  assert.equal(calls[3].operationId, calls[0].operationId);
  assert.notEqual(calls[4].operationId, calls[0].operationId);
  assert.deepEqual(
    calls.map((x) => x.stage),
    ['content-type', 'parse', 'response', 'response', 'size', 'response', 'connect', 'connect'],
  );
  assert.equal(calls[0].status, 502);
  assert.equal(calls[0].contentType, 'text/html');
  assert.equal(calls[0].trace.length, 64);
  assert.equal(calls[3].summary.status, 'unhealthy');
  assert.equal(calls[3].summary.code, 503);
  assert.equal(calls[4].truncated, true);
  assert.equal(calls[6].received, false);
  assert.equal(calls[7].problem, 'timeout');
  assert.equal(calls[7].status, null);
  assert.equal(calls[7].path, '/api/healthz/perception/literary');
  assert.deepEqual(
    records.filter((r) => r.requestId === calls[2].requestId).map((r) => r.result),
    [undefined, 'invalid'],
  );
  assert.deepEqual(
    records.filter((r) => r.requestId === calls[5].requestId).map((r) => r.stage),
    ['response', 'http'],
  );
  const broken = mapReader(config, {
    request: async () => Response.json({ status: 'healthy' }),
    audit: async () => {
      throw new Error('read-only');
    },
  });
  await assert.rejects(broken.ready(), { code: 'audit' });
});

test('audit retention is bounded and a symlink cannot redirect evidence', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'perception-retention-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const append = evidenceLog(root, 40);
  for (let i = 0; i < 40; i++) await append({ attempt: i });
  const file = join(root, 'observations.ndjson');
  assert.equal((await readdir(root)).length, 2);
  for (const name of [file, file + '.1']) assert.ok((await stat(name)).size <= 40);
  await rm(file);
  const other = join(root, 'elsewhere');
  await writeFile(other, 'untouched');
  await symlink(other, file);
  await assert.rejects(append({ attempt: 40 }));
  assert.equal(await readFile(other, 'utf8'), 'untouched');
});

test('a dedicated credential only reaches the pinned literary probe and never appears in the evidence journal', async () => {
  const now = Date.now();
  const iso = (d) => new Date(d).toISOString();
  const token = 'c'.repeat(64);
  const audit = [];
  const source = {
    revision,
    checkedAt: iso(now),
    failures: 1,
    literaryChat: { ...bad, probeEligible: 1 },
    lastQuotaAt: iso(now - 86_400_000),
    recovery: {
      phase: 'waiting',
      observedAt: iso(now),
      startedAt: null,
      completedAt: null,
      markers: 0,
      modelCode: 'test/model-1.0',
      body: token,
    },
  };
  const get = (readerToken) =>
    mapReader(config, {
      now: () => now,
      readerToken,
      audit: async (item) => audit.push(item),
      request: async (url, init) => {
        const focus = url === config.origin + '/api/healthz/perception/literary';
        assert.equal(init.headers.authorization, focus && readerToken ? 'Bearer ' + readerToken : undefined);
        assert.equal(init.redirect, 'error');
        assert.equal(init.credentials, 'omit');
        return Response.json(focus ? source : { status: 'healthy' });
      },
    });
  assert.throws(() => get('invalid'));
  const reader = get(token);
  await reader.ready();
  const focus = await reader.focus();
  assert.equal(focus.lastQuotaAt, now - 86_400_000);
  assert.equal(focus.recovery.phase, 'waiting');
  assert.equal(focus.recovery.modelCode, 'test/model-1.0');
  assert.ok(!JSON.stringify(audit).includes('test/model-1.0'));
  for (const modelCode of ['../value', 'a/b/c', 'file://server', 'user secret', 'x'.repeat(65), '', 123]) {
    assert.throws(() => parseFocus({ ...source, recovery: { ...source.recovery, modelCode } }, revision, now));
  }
  assert.equal(JSON.stringify([audit, focus]).includes(token), false);
  const publicRead = await get(undefined).focus();
  assert.equal(publicRead.recovery, undefined);
  assert.equal(publicRead.lastQuotaAt, undefined);
  for (const patch of [
    { lastQuotaAt: iso(now + 1) },
    { lastQuotaAt: iso(now - 31 * 86_400_000) },
    { recovery: null },
    { literaryChat: good, failures: 0 },
    { literaryChat: bad },
    { failures: 2 },
  ])
    assert.throws(() => parseFocus({ ...source, ...patch }, revision, now));
});

test('one historical quota clue stays dated and never clears a live incident', async (t) => {
  const f = await fixture(t);
  const s = f.state;
  await f.tick(0);
  await f.tick(19_000);
  const historical = s.startedAt - 30_000;
  f.setFocus({
    ...bad,
    probeEligible: 1,
    lastQuotaAt: historical,
    recovery: {
      phase: 'waiting',
      observedAt: s.startedAt,
      startedAt: null,
      completedAt: null,
      markers: 0,
    },
  });
  await f.tick(4_000);
  await f.tick(16_000);
  const clues = s.events.filter((e) => e.kind === 'quota');
  assert.equal(clues.length, 1);
  assert.equal(clues[0].value, historical);
  assert.ok(clues[0].at > s.incident.alertedAt);
  assert.equal(s.ticket.verifiedAt, null);
  assert.equal(s.incident.closedAt, null);
  for (const patch of [{ lastQuotaAt: s.focus.at + 1 }, { recovery: undefined }, { probeEligible: 0 }])
    assert.equal(isPerceptionSnapshot({ ...s, focus: { ...s.focus, ...patch } }), false);
});

test('upgrading an old coverage success withdraws its claim and retains the open warning', async (t) => {
  const f = await fixture(t);
  for (const ms of [0, 19_000, 4_000, 16_000]) await f.tick(ms);
  const raw = structuredClone(f.state);
  raw.ticket.verifiedAt = raw.focus.at;
  raw.events.unshift({ id: ++raw.serial, kind: 'verified', at: raw.focus.at, value: 2, extra: null });
  assert.equal(isPerceptionSnapshot(raw), false);
  const restored = restoreSnapshot(raw, isPerceptionSnapshot);
  assert.ok(isPerceptionSnapshot(restored));
  assert.equal(restored.incident.alertedAt, f.state.incident.alertedAt);
  assert.equal(restored.ticket, null);
  assert.equal(restored.focus, null);
  assert.ok(!restored.events.some((e) => e.kind === 'verified'));
  assert.equal(isPerceptionSnapshot(restoreSnapshot({ ...raw, unknown: 1 }, isPerceptionSnapshot)), false);
});
