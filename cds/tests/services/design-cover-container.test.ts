import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDesignAcceptanceContainer, createDesignBoardSnapshotContainer, createDesignReferenceContainer } from '../../src/services/design-cover-container.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import type { DesignAcceptanceCapture, InstalledDesignCaptureBatch, InstalledDesignCaptureJob, ProgramCaptureInput } from '../../src/services/design-acceptance-browser.js';
import { createDesignCaptureCache } from '../../src/services/design-capture-cache.js';
import { PlanningError } from '../../src/services/engineering-planning-input.js';
import { preparedGroups, replayEach } from '../../src/services/design-workspace.js';
import { createSharedDesignBrowser } from '../../src/services/design-shared-browser.js';
import type { DesignReferenceTarget } from '../../src/services/design-framework-browser.js';

const id = 'a'.repeat(64);
const image = 'ghcr.io/example/cds/cds-design-cover:sha-' + 'b'.repeat(40);
const thumbnail = Buffer.from('test thumbnail');
const targets: DesignReferenceTarget[] = ['first', 'second', 'third', 'fourth', 'fifth'].map(id => ({
  screen: { id, name: id, route: '#/' + id, viewport: 'desktop', themes: ['light'], impl: null }, theme: 'light',
}));

afterEach(() => vi.restoreAllMocks());

describe('isolated design reference capture', () => {
  it('recovers from an interrupted batch and keeps capturing after a single screen fails', async () => {
    const shell = new MockShellExecutor();
    const attempts: string[][] = [];
    shell.addResponsePattern(/^docker create /, () => ({ stdout: id, stderr: '', exitCode: 0 }));
    shell.addResponse('docker rm -f ' + id, { stdout: '', stderr: '', exitCode: 0 });
    shell.addResponsePattern(/^docker start /, (_match, options) => {
      const request = JSON.parse(options!.stdin!) as { references: DesignReferenceTarget[] };
      const batch = request.references.map(target => target.screen.id);
      attempts.push(batch);
      if (batch.length > 1) return { stdout: '', stderr: 'synthetic private renderer details', exitCode: 137 };
      if (batch[0] === 'second') return { stdout: '', stderr: 'synthetic single screen failure', exitCode: 137 };
      return { stdout: JSON.stringify([thumbnail.toString('base64')]), stderr: '', exitCode: 0 };
    });
    const diagnostic = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const capture = createDesignReferenceContainer(shell, async () => image);
    const result = [];
    for await (const item of capture(Buffer.from('fixture prototype'), targets)) result.push(item);
    expect(attempts).toEqual([['first', 'second', 'third', 'fourth'], ...targets.map(target => [target.screen.id])]);
    expect(result.map(item => [item.screen.id, item.bytes])).toEqual([
      ['first', thumbnail], ['third', thumbnail], ['fourth', thumbnail], ['fifth', thumbnail],
    ]);
    expect(diagnostic).toHaveBeenCalledWith('[design-browser] request failed', expect.objectContaining({ stage: 'run', exitCode: 137 }));
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain('synthetic private renderer details');
    expect(shell.commands.filter(command => command === 'docker rm -f ' + id)).toHaveLength(attempts.length);
  });

  it('bounds retries when the renderer cannot start even with one screen', async () => {
    const shell = new MockShellExecutor();
    shell.addResponsePattern(/^docker create /, () => ({ stdout: id, stderr: '', exitCode: 0 }));
    shell.addResponsePattern(/^docker start /, () => { throw Object.assign(new Error('fixture'), { code: 'capacity' }); });
    shell.addResponse('docker rm -f ' + id, { stdout: '', stderr: '', exitCode: 0 });
    const diagnostic = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const capture = createDesignReferenceContainer(shell, async () => image);
    const result = [];
    for await (const item of capture(Buffer.from('fixture prototype'), targets)) result.push(item);
    expect(result).toEqual([]);
    expect(shell.commands.filter(command => command.startsWith('docker start '))).toHaveLength(1);
    expect(shell.commands.filter(command => command === 'docker rm -f ' + id)).toHaveLength(1);
    expect(diagnostic).toHaveBeenCalledWith('[design-browser] request failed', expect.objectContaining({ stage: 'run', reason: 'capacity' }));
  });

  it('bounds a renderer outage even when every individual capture times out', async () => {
    const shell = new MockShellExecutor();
    shell.addResponsePattern(/^docker create /, () => ({ stdout: id, stderr: '', exitCode: 0 }));
    shell.addResponsePattern(/^docker start /, () => { throw Object.assign(new Error('fixture'), { code: 'deadline' }); });
    shell.addResponse('docker rm -f ' + id, { stdout: '', stderr: '', exitCode: 0 });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const capture = createDesignReferenceContainer(shell, async () => image);
    const result = [];
    for await (const item of capture(Buffer.from('fixture prototype'), targets)) result.push(item);
    expect(result).toEqual([]);
    expect(shell.commands.filter(command => command.startsWith('docker start '))).toHaveLength(3);
    expect(shell.commands.filter(command => command === 'docker rm -f ' + id)).toHaveLength(3);
  });

  it('gives the remaining screenshots separate browser sessions when retrying a partial batch', async () => {
    const shell = new MockShellExecutor();
    const attempts: Array<{ ids: string[]; retry?: boolean; timeout?: number }> = [];
    shell.addResponsePattern(/^docker create /, () => ({ stdout: id, stderr: '', exitCode: 0 }));
    shell.addResponsePattern(/^docker start /, (_match, options) => {
      const request = JSON.parse(options!.stdin!) as { references: DesignReferenceTarget[]; retry?: boolean };
      attempts.push({ ids: request.references.map(target => target.screen.id), retry: request.retry, timeout: options?.timeout });
      const result = request.references.map(() => request.retry && request.references.length === 1 ? thumbnail.toString('base64') : null);
      return { stdout: JSON.stringify(result), stderr: '', exitCode: 0 };
    });
    shell.addResponse('docker rm -f ' + id, { stdout: '', stderr: '', exitCode: 0 });
    const capture = createDesignReferenceContainer(shell, async () => image);
    const result = [];
    for await (const item of capture(Buffer.from('fixture prototype'), targets.slice(1, 3), true)) result.push(item);
    expect(attempts.map(attempt => attempt.ids)).toEqual([['second'], ['third']]);
    expect(attempts.every(({ retry, timeout }) => retry === true && (timeout ?? 0) > 40_000)).toBe(true);
    expect(result.map(item => [item.screen.id, item.bytes])).toEqual([['second', thumbnail], ['third', thumbnail]]);
  });

  it('falls back to a locally cached design-cover image when the exact sha image cannot be pulled', async () => {
    const cachedImage = 'ghcr.io/example/cds/cds-design-cover:sha-' + 'e'.repeat(40);
    const shell = new MockShellExecutor();
    shell.addResponsePattern(/^docker create .*--pull=missing /, () => ({ stdout: '', stderr: 'manifest unknown', exitCode: 1 }));
    shell.addResponsePattern(/^docker images /, () => ({ stdout: `${cachedImage}\n`, stderr: '', exitCode: 0 }));
    shell.addResponsePattern(/^docker create .*--pull=never /, () => ({ stdout: id, stderr: '', exitCode: 0 }));
    shell.addResponsePattern(/^docker start /, () => ({ stdout: JSON.stringify([thumbnail.toString('base64')]), stderr: '', exitCode: 0 }));
    shell.addResponse('docker rm -f ' + id, { stdout: '', stderr: '', exitCode: 0 });
    const diagnostic = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const capture = createDesignReferenceContainer(shell, async () => image);
    const result = [];
    for await (const item of capture(Buffer.from('fixture prototype'), targets.slice(0, 1))) result.push(item);
    expect(result).toEqual([expect.objectContaining({ bytes: thumbnail })]);
    expect(shell.commands.some(command => command.includes('--pull=never') && command.includes(cachedImage))).toBe(true);
    expect(diagnostic).toHaveBeenCalledWith(
      '[design-browser] exact image unavailable, falling back to cached image',
      expect.objectContaining({ cachedTag: 'sha-' + 'e'.repeat(40) }),
    );
  });

  it('falls back to a cached image when pulling the exact sha image times out, but not when the exact image is already local', async () => {
    const cachedImage = 'ghcr.io/example/cds/cds-design-cover:sha-' + 'f'.repeat(40);
    const timeoutShell = new MockShellExecutor();
    timeoutShell.addResponsePattern(/^docker create .*--pull=missing /, () => { throw Object.assign(new Error('pull timeout'), { code: 'deadline' }); });
    timeoutShell.addResponsePattern(/^docker images /, () => ({ stdout: `${cachedImage}\n`, stderr: '', exitCode: 0 }));
    timeoutShell.addResponsePattern(/^docker create .*--pull=never /, () => ({ stdout: id, stderr: '', exitCode: 0 }));
    timeoutShell.addResponsePattern(/^docker start /, () => ({ stdout: JSON.stringify([thumbnail.toString('base64')]), stderr: '', exitCode: 0 }));
    timeoutShell.addResponse('docker rm -f ' + id, { stdout: '', stderr: '', exitCode: 0 });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const timeoutResult = [];
    for await (const item of createDesignReferenceContainer(timeoutShell, async () => image)(Buffer.from('fixture prototype'), targets.slice(0, 1))) {
      timeoutResult.push(item);
    }
    expect(timeoutResult).toEqual([expect.objectContaining({ bytes: thumbnail })]);

    const localShell = new MockShellExecutor();
    localShell.addResponsePattern(/^docker create .*--pull=missing /, () => ({ stdout: '', stderr: 'transient daemon error', exitCode: 1 }));
    localShell.addResponsePattern(/^docker images /, () => ({ stdout: `${image}\n${cachedImage}\n`, stderr: '', exitCode: 0 }));
    localShell.addResponsePattern(/^docker rm -f /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    const localResult = [];
    for await (const item of createDesignReferenceContainer(localShell, async () => image)(Buffer.from('fixture prototype'), targets.slice(0, 1))) {
      localResult.push(item);
    }
    expect(localResult).toEqual([]);
    expect(localShell.commands.some(command => command.includes('--pull=never'))).toBe(false);
  });
});

describe('isolated installed design acceptance', () => {
  it('binds the worker to the installed build and the same immutable input', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cds-evidence-'));
    const commit = 'b'.repeat(40);
    const blueprint = Buffer.from('fixture design');
    const shell = new MockShellExecutor();
    const version = {
      createdAt: '2026-11-28T00:00:00Z', notes: 'extra fixture metadata',
      delivery: { files: [{ path: 'src/fixtures.ts', title: 'extra fixture title' }] },
    };
    const captureInput: Parameters<DesignAcceptanceCapture>[0] = {
      projectId: 'fixture-project', commit, prototype: blueprint, rules: [], theme: 'light',
      screen: { ...targets[0].screen, impl: '/design?project=fixture-project' },
      version,
    };
    const pair = { fixtureDigest: 'c'.repeat(64), reference: thumbnail.toString('base64'),
      implementation: thumbnail.toString('base64'), checks: {}, rules: {} };
    let layoutIssues: unknown = [];
    let referenceTimedOut = false;
    const requests: Array<{ commit: string; buildDigest: string; prototype: string }> = [];
    shell.addResponsePattern(/^docker create /, () => ({ stdout: id, stderr: '', exitCode: 0 }));
    shell.addResponse('docker rm -f ' + id, { stdout: '', stderr: '', exitCode: 0 });
    shell.addResponsePattern(/^docker start /, (_match, options) => {
      const request = JSON.parse(options!.stdin!);
      requests.push(request);
      const reply = referenceTimedOut ? { ok: false, code: 'design_capture_reference_timeout', message: '打开发布原型超时（15 秒）。' }
        : { ok: true, result: { ...pair, layoutIssues } };
      return { stdout: JSON.stringify(reply), stderr: '', exitCode: 0 };
    });
    try {
      await mkdir(path.join(root, 'assets'));
      await writeFile(path.join(root, '.build-sha'), commit + '\n');
      await writeFile(path.join(root, 'index.html'), '<script src="/assets/app.js"></script>');
      await writeFile(path.join(root, 'assets', 'app.js'), 'draft example one');
      const capture = createDesignAcceptanceContainer(shell, async () => image, root);
      const result = await capture(captureInput);
      expect(result).toMatchObject({ fixtureDigest: pair.fixtureDigest, reference: thumbnail, implementation: thumbnail });
      expect(result?.layoutIssues).toEqual([]);
      expect(requests[0]).toMatchObject({ commit, prototype: blueprint.toString('base64'), buildDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(requests[0]).toHaveProperty('version', {
        createdAt: version.createdAt, delivery: { files: [{ path: 'src/fixtures.ts' }] },
      });
      expect(shell.commands[0]).toContain('--network=none --read-only');
      expect(shell.commands[0]).not.toMatch(/--mount|--volume/);
      await writeFile(path.join(root, '.web-input-sha'), 'source-mode-build-stamp');
      layoutIssues = ['1 个可见控件文字被裁切'];
      expect((await capture(captureInput))?.layoutIssues).toEqual(layoutIssues);
      expect(requests[1].buildDigest).toEqual(requests[0].buildDigest);
      await writeFile(path.join(root, 'assets', 'app.js'), 'draft example two');
      layoutIssues = undefined;
      expect(await capture(captureInput)).not.toHaveProperty('layoutIssues');
      expect(requests[2].buildDigest).not.toEqual(requests[0].buildDigest);
      layoutIssues = [false];
      expect(await capture(captureInput)).not.toHaveProperty('layoutIssues');
      referenceTimedOut = true;
      await expect(capture(captureInput)).rejects.toMatchObject({ status: 422, code: 'design_capture_reference_timeout',
        message: '打开发布原型超时（15 秒）。' });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it('renders a group in shared containers, keeps timed checks apart and reuses results while the page files are unchanged', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cds-batch-'));
    const captures = path.join(root, 'captures'), dist = path.join(root, 'dist');
    const shell = new MockShellExecutor();
    const requests: Array<InstalledDesignCaptureBatch> = [];
    let running = 0, peak = 0;
    shell.addResponsePattern(/^docker create /, () => ({ stdout: id, stderr: '', exitCode: 0 }));
    shell.addResponse('docker rm -f ' + id, { stdout: '', stderr: '', exitCode: 0 });
    const reply = (job: InstalledDesignCaptureJob) => job.screen.id === 'broken'
      ? { ok: false, code: 'design_capture_implementation_unavailable', message: '实现未到达同数据画面。' }
      : { ok: true, result: { fixtureDigest: 'c'.repeat(64), reference: thumbnail.toString('base64'), implementation: thumbnail.toString('base64'), checks: {}, rules: {}, readyMs: 80 } };
    const exec = shell.exec.bind(shell);
    vi.spyOn(shell, 'exec').mockImplementation(async (command, options) => {
      if (!command.startsWith('docker start ')) return exec(command, options);
      const request = JSON.parse(options!.stdin!) as InstalledDesignCaptureBatch;
      requests.push(request);
      peak = Math.max(peak, ++running);
      await new Promise(resolve => setTimeout(resolve, 5));
      running--;
      // The last screen of a full group is left for another attempt, as when the time budget ends.
      return { stdout: JSON.stringify(request.jobs.map((job, index) => index === 5 ? null : reply(job))), stderr: '', exitCode: 0 };
    });
    const commit = 'd'.repeat(40);
    const input = (screenId: string, measureSmoke = false): ProgramCaptureInput => ({
      prototype: Buffer.from('fixture prototype'), theme: 'light', rules: [], commit, projectId: 'fixture-project', ...(measureSmoke ? { measureSmoke } : {}),
      screen: { id: screenId, name: screenId, route: '#/design?project=demo', viewport: 'desktop', themes: ['light'], impl: '/design?project=fixture-project' },
      version: { createdAt: '2026-12-01T00:00:00Z', delivery: { files: [{ path: 'src/fixtures.ts' }, { path: 'src/data-design.ts' }] } },
    });
    const inputs = [input('timed', true), ...Array.from({ length: 22 }, (_, index) => input('screen-' + index)), input('broken')];
    try {
      await mkdir(dist);
      await writeFile(path.join(dist, '.build-sha'), commit + '\n');
      await writeFile(path.join(dist, 'index.html'), '<title>fixture build</title>');
      const capture = createDesignAcceptanceContainer(shell, async () => image, dist, createDesignCaptureCache(captures));
      const first = await capture.batch!(inputs);
      expect(requests.map(request => request.jobs.length)).toEqual([1, 6, 6, 6, 5, 3]);
      expect(requests[0].jobs[0]).toMatchObject({ screen: { id: 'timed' }, measureSmoke: true });
      expect(requests.every(request => gunzipSync(Buffer.from(request.prototypeGzip, 'base64')).toString() === 'fixture prototype')).toBe(true);
      expect(peak).toBe(3);
      // A timed check gets more cores than the groups that run side by side, within what the host has.
      const limits = shell.commands.filter(command => command.startsWith('docker create ')).map(command =>
        [Number(command.match(/--cpus=(\d+)/)![1]), Number(command.match(/--cpu-shares=(\d+)/)![1])]);
      const cores = (wanted: number) => Math.min(wanted, os.availableParallelism());
      expect(limits).toEqual([[cores(4), 1024], ...Array.from({ length: 5 }, () => [cores(2), 512])]);
      expect(first.every(outcome => outcome !== undefined)).toBe(true);
      expect(first.at(-1)).toMatchObject({ error: { code: 'design_capture_implementation_unavailable' } });

      // A new commit with the same page files keeps the images. Timed checks and failures run again.
      const next = 'e'.repeat(40);
      await writeFile(path.join(dist, '.build-sha'), next + '\n');
      requests.length = 0;
      const second = await capture.batch!(inputs.map(row => ({ ...row, commit: next })));
      expect(requests.flatMap(request => request.jobs.map(job => job.screen.id))).toEqual(['timed', 'broken']);
      expect(second[1]).toMatchObject({ value: { implementation: thumbnail, takenAt: expect.any(String) } });
      expect(second[0]).not.toMatchObject({ value: { takenAt: expect.anything() } });

      requests.length = 0;
      await capture.batch!([{ ...inputs[1], commit: next, fresh: true }]);
      await writeFile(path.join(dist, 'index.html'), '<title>changed build</title>');
      await capture.batch!([{ ...inputs[1], commit: next }]);
      expect(requests).toHaveLength(2);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it('renders the next group while the current one is saved, one group at a time', async () => {
    const started: number[] = [], finish = new Map<number, () => void>();
    let running = 0, peak = 0;
    const groups = preparedGroups(async start => {
      started.push(start);
      peak = Math.max(peak, ++running);
      await new Promise<void>(resolve => finish.set(start, resolve));
      running--;
      if (start === 19) throw new PlanningError(503, 'design_capture_unavailable', 'fixture');
      if (start === 37) throw new Error('fixture fault');
      return new Map([['screen-' + start, { binding: 'fixture', outcome: {} as never }]]) as never;
    }, 50);
    const first = groups(1);
    expect(started).toEqual([1]);
    finish.get(1)!();
    expect([...(await first).keys()]).toEqual(['screen-1']);
    expect(started).toEqual([1, 19]);
    finish.get(19)!();
    // An unavailable renderer leaves the group to single captures. Other faults still stop the run.
    expect((await groups(19)).size).toBe(0);
    expect(started).toEqual([1, 19, 37]);
    finish.get(37)!();
    await expect(groups(37)).rejects.toThrow('fixture fault');
    expect(started).toEqual([1, 19, 37]);
    expect(peak).toBe(1);
  });

  it('goes on after one lost container and retries it at the end, but stops when the renderer is down', async () => {
    const attempt = async (answers: Record<string, Array<'ok' | number>>, gate: string[] = []) => {
      const taken: string[] = [], failures: number[] = [];
      const finished = await replayEach(Object.keys(answers), async (row, _index, retry) => {
        taken.push(retry ? row + ' again' : row);
        const answer = answers[row].shift()!;
        if (answer !== 'ok') throw new PlanningError(answer, answer === 503 ? 'design_capture_unavailable' : 'fixture', 'fixture');
      }, error => failures.push(error.status), gate);
      return { taken, failures, finished };
    };
    expect(await attempt({ a: ['ok'], b: [503, 'ok'], c: [422], d: ['ok'] }))
      .toEqual({ taken: ['a', 'b', 'c', 'd', 'b again'], failures: [422], finished: true });
    expect(await attempt({ a: [503], b: [503], c: [503], d: ['ok'] })).toEqual({ taken: ['a', 'b', 'c'], failures: [503], finished: true });
    expect(await attempt({ a: ['ok'], b: [409], c: ['ok'] })).toEqual({ taken: ['a', 'b'], failures: [409], finished: true });
    expect(await attempt({ a: [503], b: ['ok'] }, ['design_capture_unavailable'])).toEqual({ taken: ['a'], failures: [503], finished: false });
  });

  it('ignores damaged and expired captures', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cds-captures-'));
    let time = Date.parse('2026-12-01T00:00:00Z');
    const key = 'f'.repeat(64), cache = createDesignCaptureCache(root, { now: () => new Date(time), maxAgeMs: 1000 });
    try {
      await cache.write(key, { page: 'fixture' });
      expect(await cache.read(key)).toEqual({ takenAt: '2026-12-01T00:00:00.000Z', result: { page: 'fixture' } });
      time += 1001;
      expect(await cache.read(key)).toBeUndefined();
      await cache.write(key, { page: 'fixture' });
      await writeFile(path.join(root, key + '.json.gz'), 'damaged');
      expect(await cache.read(key)).toBeUndefined();
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it('closes only the contexts of one capture and replaces a crashed browser', async () => {
    const launched: Array<{ alive: boolean; contexts: Array<{ close: ReturnType<typeof vi.fn> }> }> = [];
    const pool = createSharedDesignBrowser(async () => {
      const state: (typeof launched)[number] = { alive: true, contexts: [] };
      launched.push(state);
      return { isConnected: () => state.alive, close: vi.fn(async () => { state.alive = false; }),
        newContext: async () => { const context = { close: vi.fn(async () => {}) }; state.contexts.push(context); return context; } } as never;
    });
    const first = await pool.launch(), second = await pool.launch();
    await first.newContext();
    await second.newContext();
    await first.close();
    expect(first.isConnected()).toBe(false);
    await expect(first.newContext()).rejects.toThrow('closed');
    expect(launched).toHaveLength(1);
    expect(launched[0].contexts.map(context => context.close.mock.calls.length)).toEqual([1, 0]);
    launched[0].alive = false;
    await pool.launch();
    expect(launched).toHaveLength(2);
    // Different launch options need their own process. Closing the pool closes all of them.
    await pool.launch(undefined, ['--fixture']);
    expect(launched).toHaveLength(3);
    await pool.close();
    expect(launched.map(browser => browser.alive)).toEqual([false, false, false]);
  });

  it('renders freeform board PNG and PDF exports inside the isolated design browser container', async () => {
    const shell = new MockShellExecutor();
    const capturedRequests: Array<{ kind: string; htmlGzip: string; width: number; height: number; format: string }> = [];
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const fakeLargePdf = Buffer.concat([Buffer.from('%PDF-1.4\n', 'utf8'), Buffer.alloc(10 * 1024 * 1024, 0x20), Buffer.from('\n%%EOF\n', 'utf8')]);
    shell.addResponsePattern(/^docker create /, () => ({ stdout: id, stderr: '', exitCode: 0 }));
    shell.addResponse('docker rm -f ' + id, { stdout: '', stderr: '', exitCode: 0 });
    shell.addResponsePattern(/^docker start /, (_match, options) => {
      const req = JSON.parse(options!.stdin!);
      capturedRequests.push(req);
      const out = req.format === 'pdf' ? gzipSync(fakeLargePdf) : gzipSync(fakePng);
      return { stdout: out.toString('base64'), stderr: '', exitCode: 0 };
    });

    const renderSnapshot = createDesignBoardSnapshotContainer(shell, async () => image);
    const sampleBoard = {
      id: 'BRD-123456',
      title: '测试画板快照导出',
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:00:00.000Z',
      revision: 1,
      visibility: 'personal' as const,
      author: { id: 'human:admin', label: 'admin' },
      defaultLayout: 'row' as const,
      deviceHint: '2 张跨端 HTML',
      frames: [
        {
          id: 'frame-1a',
          code: '1a',
          title: '宽屏巡检工作台',
          file: '1a.html',
          x: 40,
          y: 180,
          width: 1440,
          height: 860,
          html: '<!doctype html><html><body><h1>Demo 1a</h1></body></html>',
        },
        {
          id: 'frame-1b',
          code: '1b',
          title: '微型徽章组件画框',
          file: '1b.html',
          x: 1520,
          y: 180,
          width: 200,
          height: 200,
          html: '<!doctype html><html><body><span>200x200</span></body></html>',
        },
      ],
    };

    const pngOut = await renderSnapshot(sampleBoard, { format: 'png', background: 'dots' });
    const pdfOut = await renderSnapshot(sampleBoard, { format: 'pdf', background: 'solid' });
    expect(pngOut).toEqual(fakePng);
    // Vitest 深比较会为这份 10 MiB 样本枚举上千万个键。用原生比较保留逐字节校验。
    expect(pdfOut?.equals(fakeLargePdf)).toBe(true);
    expect(capturedRequests).toHaveLength(2);
    expect(capturedRequests[0]).toMatchObject({ kind: 'board-snapshot', format: 'png' });
    expect(capturedRequests[1]).toMatchObject({ kind: 'board-snapshot', format: 'pdf', width: 1200, height: 900 });
    const pdfHtml = gunzipSync(Buffer.from(capturedRequests[1].htmlGzip, 'base64')).toString('utf8');
    expect(pdfHtml).toContain('BRD-123456');
    expect(pdfHtml).toContain('transform:scale(');
    expect(pdfHtml).toContain('200×200');
    expect(pdfHtml).toContain('width:200px;height:200px');
    expect(pdfHtml).toContain('max-height:184mm');
  });
});
