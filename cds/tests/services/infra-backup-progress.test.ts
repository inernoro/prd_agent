import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { runMysqlExport, type ExportProgress } from '../../src/services/infra-backup-progress.js';

vi.mock('node:fs/promises', async original => ({
  ...await original<typeof import('node:fs/promises')>(), lstat: vi.fn(),
}));
const minute = 60_000;
const file = (size: number, ino = 3, regular = true) => ({
  isFile: () => regular, size, dev: 4, ino,
}) as Awaited<ReturnType<typeof lstat>>;

function exportFixture() {
  let finish!: () => void;
  let stopped = false;
  const progress: ExportProgress = {};
  const run = vi.fn(({ signal, timeout }: { signal: AbortSignal; timeout: number }) => {
    expect(timeout).toBe(40 * minute);
    return new Promise<number>((resolve, reject) => {
      finish = () => resolve(7);
      signal.addEventListener('abort', () => { stopped = true; reject(new Error('cancelled')); });
    });
  });
  const result = runMysqlExport('private-name', 20 * minute, run, progress).catch(error => error.message);
  return { result, run, progress, stopped: () => stopped, finish: () => finish() };
}

describe('周期 MySQL 导出按实际文件进度续时', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }); vi.mocked(lstat).mockReset(); });
  afterEach(() => { vi.useRealTimers(); });

  it('短任务不做额外查询，只执行一次，保留真实返回值并回收定时器', async () => {
    const e = exportFixture();
    await vi.advanceTimersByTimeAsync(20_000);
    e.finish();
    expect(await e.result).toBe(7);
    expect(e.run).toHaveBeenCalledTimes(1);
    expect(lstat).not.toHaveBeenCalled();
    expect(e.progress).toMatchObject({ elapsedMs: 20_000, extended: false });
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['empty', 'missing', 'same', 'replaced', 'symlink', 'late', 'hung'])(
    '%s 不足以证明持续写入，仍在原 20 分钟停止', async version => {
      let n = 0;
      vi.mocked(lstat).mockImplementation(async () => {
        n++;
        if (version === 'hung') return new Promise<never>(() => {});
        if (version === 'missing' || (version === 'late' && n < 19)) throw new Error('ENOENT private-name');
        return file(version === 'empty' ? 0 : version === 'same' ? 14 : n, version === 'replaced' ? n : 1, version !== 'symlink');
      });
      const e = exportFixture();
      await vi.advanceTimersByTimeAsync(20 * minute - 1);
      expect(e.stopped()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(e.stopped()).toBe(true);
      expect(await e.result).toContain('导出');
      expect(e.progress).toMatchObject({ extended: false, elapsedMs: 20 * minute });
      expect(JSON.stringify(e.progress)).not.toContain('private-name');
      expect(vi.getTimerCount()).toBe(0);
      if (version === 'hung') expect(lstat).toHaveBeenCalledTimes(1);
    });
  it('持续增长的导出只运行一次，在原截止点后仍能走完后续回读', async () => {
    let n = 0;
    vi.mocked(lstat).mockImplementation(async () => file(++n * 1024));
    const e = exportFixture();
    await vi.advanceTimersByTimeAsync(23 * minute + 400);
    expect(e.stopped()).toBe(false);
    e.finish();
    expect(await e.result).toBe(7);
    expect(e.run).toHaveBeenCalledTimes(1);
    expect(e.progress).toMatchObject({ elapsedMs: 23 * minute + 400, extended: true, observedBytes: 23 * 1024 });
    expect(vi.getTimerCount()).toBe(0);
  });
  it('增长停止，5 分钟后停止，抖动和倒退不能续时', async () => {
    let n = 0;
    vi.mocked(lstat).mockImplementation(async () => { n++; return file(n <= 21 ? n : 20 + (n % 2)); });
    const e = exportFixture();
    await vi.advanceTimersByTimeAsync(26 * minute);
    expect(e.stopped()).toBe(true);
    expect(await e.result).toContain('导出');
    expect(e.progress).toMatchObject({ elapsedMs: 26 * minute, extended: true, observedBytes: 21 });
  });
  it('迟到的文件检查不得延长已过期的许可', async () => {
    let resolve!: (value: ReturnType<typeof file>) => void;
    vi.mocked(lstat).mockResolvedValueOnce(file(32)).mockImplementation(() => new Promise(r => { resolve = r; }));
    const e = exportFixture();
    await vi.advanceTimersByTimeAsync(20 * minute);
    await e.result;
    resolve(file(48));
    await vi.advanceTimersByTimeAsync(0);
    expect(e.progress.observedBytes).toBe(32);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('再大的库也不能越过 40 分钟总上限', async () => {
    let n = 0;
    vi.mocked(lstat).mockImplementation(async () => file(++n));
    const e = exportFixture();
    await vi.advanceTimersByTimeAsync(40 * minute);
    expect(e.stopped()).toBe(true);
    expect(await e.result).toContain('导出');
    expect(e.run).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('取消后即使有迟到的成功结果，也等执行器确认收尾再拒绝', async () => {
    const p: ExportProgress = {};
    let end!: () => void;
    const result = runMysqlExport('file', 20 * minute, () => new Promise<void>(resolve => { end = resolve; }), p);
    await vi.advanceTimersByTimeAsync(21 * minute);
    expect(p.elapsedMs).toBeUndefined();
    end();
    await expect(result).rejects.toThrow('导出超时');
    expect(p.elapsedMs).toBe(21 * minute);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('收尾失败原样返回，不能用超时覆盖', async () => {
    const error = Object.assign(new Error('worker cleanup failure'), { code: 'cleanup' });
    const result = runMysqlExport('file', 20 * minute, ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(error));
    }), {}).catch(value => value);
    await vi.advanceTimersByTimeAsync(20 * minute);
    expect(await result).toBe(error);
  });
  it('只接管周期 MySQL 导出，仍使用原来限额内的命令并先验包再外发', () => {
    const src = readFileSync('src/index.ts', 'utf8');
    expect(src).toContain("if (t.kind === 'mysql') exportProgress = {}");
    expect(src).toMatch(/runMysqlExport\(out, INFRA_BACKUP_TIMEOUT_MS,\s+options => shell.exec\(capped.command, \{ \.\.\.options,/);
    const dump = src.indexOf('await runMysqlExport(');
    const verify = src.indexOf('gzip -t', dump);
    const transfer = src.indexOf('await uploadAndVerifyR2Backup(', dump);
    expect(verify).toBeGreaterThan(dump);
    expect(transfer).toBeGreaterThan(verify);
  });
  it('原有失败照常上抛，不产生补跑或残留检查', async () => {
    const run = vi.fn(async () => { throw new Error('mock failure'); });
    await expect(runMysqlExport('file', 20 * minute, run, {})).rejects.toThrow('mock failure');
    expect(run).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
