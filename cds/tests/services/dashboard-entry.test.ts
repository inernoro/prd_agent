import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDashboardEntry } from '../../src/services/dashboard-entry.js';

describe('dashboard release reads', () => {
  let dir: string, dist: string, index: string, previous: string, stamp: string;
  const publish = (id: string) => {
    fs.mkdirSync(dist, { recursive: true });
    fs.writeFileSync(index, '<head>' + id);
    fs.writeFileSync(stamp, id.repeat(40));
  };
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-entry-'));
    dist = path.join(dir, 'dist');
    index = path.join(dist, 'index.html');
    previous = path.join(dist + '.previous', 'index.html');
    stamp = path.join(dist, '.build-sha');
    publish('a');
  });
  afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('shares a cold read and reuses only the current generation', async () => {
    const read = createDashboardEntry(index, previous);
    const io = vi.spyOn(fs.promises, 'readFile');
    const results = await Promise.all(Array.from({ length: 40 }, () => read(true)));
    expect(results.every(x => x?.build === 'a'.repeat(40) && x.html === '<head>a')).toBe(true);
    expect(await read(true)).toEqual(results[0]);
    expect(io).toHaveBeenCalledTimes(2);
    fs.renameSync(dist, dist + '.previous');
    expect(await read(true)).toEqual(results[0]);
    publish('b');
    expect(await read(true)).toEqual({ html: '<head>b', build: 'b'.repeat(40) });
    fs.rmSync(dist, { recursive: true });
    fs.rmSync(dist + '.previous', { recursive: true });
    expect(await read(true)).toBeUndefined();
  });

  it('rejects mixed HTML and stamp when a new release wins an in-flight read', async () => {
    const read = createDashboardEntry(index, previous);
    const pending = read(true);
    fs.renameSync(dist, dist + '.previous');
    publish('b');
    const fresh = read(true);
    const target = { html: '<head>b', build: 'b'.repeat(40) };
    expect(await Promise.all([pending, fresh])).toEqual([target, target]);
    expect(await read(true)).toEqual(target);
  });

  it('retries failed HTML and optional version reads without leaking an unverified marker', async () => {
    const read = createDashboardEntry(index, previous);
    const io = vi.spyOn(fs.promises, 'readFile').mockRejectedValueOnce(new Error('fixture'));
    await expect(read(true)).rejects.toThrow('fixture');
    io.mockResolvedValueOnce('<head>a').mockRejectedValueOnce(new Error('marker'));
    expect(await read(true)).toEqual({ html: '<head>a', build: '' });
    expect((await read(true))?.build).toBe('a'.repeat(40));
    expect((await read(false))?.build).toBe('');
    fs.writeFileSync(stamp, 'f'.repeat(256));
    expect((await read(true))?.build).toBe('');
    fs.unlinkSync(stamp);
    expect((await read(true))?.build).toBe('');
  });

  it('never preloads an oversized file synchronously', async () => {
    fs.writeFileSync(index, 'x'.repeat(65537));
    const sync = vi.spyOn(fs, 'readFileSync');
    const read = createDashboardEntry(index, previous, true);
    expect(sync).not.toHaveBeenCalled();
    expect((await read(true))?.html.length).toBe(65537);
  });
});
