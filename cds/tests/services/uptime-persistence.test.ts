import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UptimeHistoryPrefetch, UptimeMonitorService, uptimeConfigFromEnv, type UptimeMonitorConfig } from '../../src/services/uptime-monitor.js';
import { publicUptimeSample } from '../../src/services/monitor-evidence.js';

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function fixture(count = 40) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-uptime-write-')); dirs.push(dir);
  const fp = path.join(dir, 'history.json');
  const targets = Array.from({ length: count }, (_, i) => ({
    id: `b${i}::api`, source: 'branch', name: `b${i}`, status: 'up', firstSeenAt: 1,
    samples: Array.from({ length: 1000 }, (_, j) => ({ t: j, up: true, ms: 3, err: '诊断历史'.repeat(20) })),
    daily: [], incidents: [],
  }));
  fs.writeFileSync(fp, JSON.stringify({ version: 1, savedAt: 1, targets }));
  const warn = vi.fn();
  const config: UptimeMonitorConfig = { enabled: true, intervalMs: 60000, timeoutMs: 5000,
    failureThreshold: 3, recoveryThreshold: 1, maxSamples: 1440, excludePatterns: [], scope: 'all', storePath: fp };
  const monitor = new UptimeMonitorService({ state: { getAllBranches: () => [] }, config, logger: { warn } });
  return { monitor, fp, warn, config };
}

describe('存活历史异步持久化', () => {
  it('停机复用本进程已经同步并原子替换的历史，不重复序列化或改写保存时间', async () => {
    const { monitor, fp } = fixture(2);
    monitor.forgetTarget('b0::api');
    await monitor.flush();
    const before = fs.readFileSync(fp);
    const rename = vi.spyOn(fs.promises, 'rename');
    const stringify = vi.spyOn(JSON, 'stringify');
    await monitor.stop();
    const serialized = stringify.mock.calls.some(([item]) => item?.id === 'b1::api');
    stringify.mockRestore();
    expect(serialized).toBe(false);
    expect(rename).not.toHaveBeenCalled();
    expect(fs.readFileSync(fp).equals(before)).toBe(true);
  });

  it('已确认过历史，下一轮在变更后异常中断，停机仍补写未排队的变更', async () => {
    const { monitor, fp } = fixture(2);
    monitor.forgetTarget('b0::api');
    await monitor.flush();
    expect(JSON.parse(fs.readFileSync(fp, 'utf8')).targets).toHaveLength(1);
    // 当前没有存活目标，清理旧目标后、发出保存请求前模拟轮次中断。
    vi.spyOn(monitor as unknown as { probeBuiltins(): Promise<number> }, 'probeBuiltins')
      .mockRejectedValueOnce(new Error('interrupted'));
    await expect(monitor.runCycle()).rejects.toThrow('interrupted');
    await monitor.stop();
    expect(JSON.parse(fs.readFileSync(fp, 'utf8')).targets).toEqual([]);
  });

  it('停机遇到在途原子替换，等待它完成，不追加一笔相同写入', async () => {
    const { monitor, fp } = fixture(2);
    const replace = fs.promises.rename.bind(fs.promises);
    let release!: () => void, enter!: () => void;
    const barrier = new Promise<void>(r => { release = r; });
    const started = new Promise<void>(r => { enter = r; });
    const rename = vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async (src, dst) => {
      enter(); await barrier; return replace(src, dst);
    });
    monitor.forgetTarget('b0::api');
    await started;
    let stopped = false;
    const stop = monitor.stop().then(() => { stopped = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(stopped).toBe(false);
    release(); await stop;
    expect(rename).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(fp, 'utf8')).targets[0].id).toBe('b1::api');
  });

  it.each(['removed', 'replaced', 'failed'] as const)('没有可复用的确认文件时停机仍保存最新样本 %s', async kind => {
    const { monitor, fp } = fixture(3);
    monitor.forgetTarget('b0::api');
    await monitor.flush();
    if (kind === 'removed') fs.unlinkSync(fp);
    if (kind === 'replaced') {
      fs.writeFileSync(fp + '.other', Buffer.alloc(fs.statSync(fp).size));
      fs.renameSync(fp + '.other', fp);
    }
    if (kind === 'failed') {
      vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('disk full'));
      monitor.forgetTarget('b1::api');
      await expect(monitor.flush()).rejects.toThrow('disk full');
    }
    await monitor.stop();
    const rows = JSON.parse(fs.readFileSync(fp, 'utf8')).targets;
    expect(rows.map((row: {id: string}) => row.id)).toEqual(kind === 'failed' ? ['b2::api'] : ['b1::api', 'b2::api']);
    expect(rows.at(-1).samples).toHaveLength(1000);
  });

  it.each([false, true])('恢复时只复用刚解码的标准计时样本，其他字段仍经公开投影，预读 %s', async prepared => {
    const { fp, config } = fixture(0);
    const normal = { t: 1, up: true, ms: 7, code: 200 };
    const samples = [
      normal,
      { ...normal, up: false, code: 503 },
      { ...normal, extra: 'only-fixture' },
      { ...normal, noData: true, err: '连接超时' },
      { t: 5, up: true, ms: 8 },
      { ...normal, measurement: { name: '延迟', field: 'observedValue' as const, op: 'lt' as const, expected: '20', unit: 'ms', actual: 12 } },
      { ...normal, exchange: { request: { method: 'GET', url: 'https://example.test/?k=only-fixture' }, note: 'ok' } },
    ];
    const text = JSON.stringify({ version: 1, targets: [{ id: 'b::api', samples }] });
    fs.writeFileSync(fp, text);
    let decoded: unknown[] = [];
    const parse = JSON.parse;
    const spy = vi.spyOn(JSON, 'parse').mockImplementation((s, reviver) => {
      const result = parse(s, reviver);
      if (s === text) decoded = [...result.targets[0].samples];
      return result;
    });
    const state = { getAllBranches: () => [] };
    const preparedHistory = prepared ? await UptimeMonitorService.prepareHistory(config) : undefined;
    const monitor = new UptimeMonitorService({ state, config, preparedHistory });
    spy.mockRestore();
    const restored = monitor.getRecord('b::api')!.samples;
    expect(restored[0]).toBe(decoded[0]);
    expect(restored[1]).toBe(decoded[1]);
    expect(restored[2]).not.toBe(decoded[2]);
    expect(restored).toStrictEqual(samples.map(publicUptimeSample));
    expect(JSON.stringify(restored)).not.toContain('only-fixture');
    await monitor.stop();
    const reopened = new UptimeMonitorService({ state, config });
    expect(reopened.getRecord('b::api')?.samples).toStrictEqual(restored);
  });

  it('大历史分段序列化并让出事件循环，关键flush后能按原v1格式冷读', async () => {
    const { monitor, fp, config } = fixture();
    let wholeSnapshots = 0;
    const stringify = JSON.stringify;
    vi.spyOn(JSON, 'stringify').mockImplementation((value, ...args) => {
      if (value?.version === 1 && Array.isArray(value?.targets)) wholeSnapshots++;
      return stringify(value, ...args);
    });
    let yielded = false;
    monitor.forgetTarget('b0::api');
    setImmediate(() => { yielded = true; });
    await monitor.flush();
    expect(yielded).toBe(true);
    expect(wholeSnapshots).toBe(0);
    const stored = JSON.parse(fs.readFileSync(fp, 'utf8'));
    expect(stored.version).toBe(1);
    expect(stored.targets).toHaveLength(39);
    expect(stored.targets[0].samples).toHaveLength(1000);
    const reopened = new UptimeMonitorService({ state: { getAllBranches: () => [] }, config });
    expect(reopened.getRecord('b0::api')).toBeUndefined();
    expect(reopened.getRecord('b1::api')?.samples).toHaveLength(1000);
    expect(stored.targets.every((t: { id: string }) => t.id !== 'b0::api')).toBe(true);
    await reopened.stop(); await monitor.stop();
  });

  it('在途写入后又删除目标，flush必须等待最新台账，不能让旧快照最后覆盖', async () => {
    const { monitor, fp } = fixture(3);
    const rename = fs.promises.rename.bind(fs.promises);
    let release!: () => void, entered!: () => void;
    const blocked = new Promise<void>(r => { release = r; });
    const reached = new Promise<void>(r => { entered = r; });
    vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async (from, to) => { entered(); await blocked; return rename(from, to); });
    monitor.forgetTarget('b0::api');
    await reached;
    monitor.forgetTarget('b1::api');
    const flushed = monitor.flush(); release(); await flushed;
    expect(JSON.parse(fs.readFileSync(fp, 'utf8')).targets.map((t: { id: string }) => t.id)).toEqual(['b2::api']);
    await monitor.stop();
  });

  it('原子替换失败保留原历史、flush明确失败；恢复后重试保留最新结果并清临时文件', async () => {
    const { monitor, fp, warn } = fixture(2);
    vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('owned disk write failed'));
    monitor.forgetTarget('b0::api');
    await expect(monitor.flush()).rejects.toThrow('owned disk write failed');
    expect(JSON.parse(fs.readFileSync(fp, 'utf8')).targets).toHaveLength(2);
    expect(warn).toHaveBeenCalled();
    await monitor.flush();
    expect(JSON.parse(fs.readFileSync(fp, 'utf8')).targets).toHaveLength(1);
    expect(fs.readdirSync(path.dirname(fp))).toEqual(['history.json']);
    await monitor.stop();
  });

  it('停机先等在途真实探测并保存最后样本，同时拒绝新探测', async () => {
    const { fp, config } = fixture(0);
    let release!: () => void;
    const pending = new Promise<{ up: boolean; ms: number; code: number }>(r => { release = () => r({ up: true, ms: 7, code: 200 }); });
    const probe = vi.fn(() => pending);
    const monitor = new UptimeMonitorService({
      state: { getAllBranches: () => [{ id: 'branch', projectId: 'p', branch: 'feature', status: 'running',
        services: { api: { profileId: 'api', containerName: 'owned-api', hostPort: 10001, status: 'running' } } } as never] },
      config, probe,
    });
    const cycle = monitor.runCycle();
    const stopped = monitor.stop();
    expect(await monitor.probeNow('branch::api')).toMatchObject({ ok: false });
    await monitor.runCycle();
    release(); await cycle; await stopped;
    expect(probe).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fs.readFileSync(fp, 'utf8')).targets[0].samples).toMatchObject([{ up: true, ms: 7, code: 200 }]);
  });
});

describe('主控接管前恢复存活历史', () => {
  const state = { getAllBranches: () => [] };

  it.each(['same', 'retry', 'limit', 'path', 'replacement', 'broken', 'legacy'] as const)(
    '分片首次读到全局配置后只预取一次，按最终配置和文件核对 %s', async kind => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-uptime-prefetch-')); dirs.push(dir);
      const config = uptimeConfigFromEnv(dir);
      fs.mkdirSync(path.dirname(config.storePath));
      const text = JSON.stringify({ version: 1, targets: [{ id: 'one', samples: [] }] });
      fs.writeFileSync(config.storePath, kind === 'broken' ? '[invalid' : text);
      const read = vi.spyOn(fs.promises, 'readFile');
      const pending = new UptimeHistoryPrefetch();
      const env = kind === 'legacy' ? { CDS_REPO_ROOT: dir } : { _global: { CDS_REPO_ROOT: dir } };
      pending.start(dir + '/unused', env);
      if (kind !== 'legacy') await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      if (kind === 'retry') pending.cancel();
      pending.start(dir + '/unused', env);
      if (kind === 'path') config.storePath += '.changed';
      if (kind === 'limit') config.maxSamples++;
      if (kind === 'replacement') {
        fs.writeFileSync(config.storePath + '.next', text.replace('one', 'two'));
        fs.renameSync(config.storePath + '.next', config.storePath);
      }
      const result = await pending.take(config);
      expect(read).toHaveBeenCalledTimes(kind === 'legacy' ? 0 : 1);
      expect(await pending.take(config)).toBeUndefined();
      if (kind === 'same') {
        const m = new UptimeMonitorService({ config, state, preparedHistory: result!.prepared });
        expect(m.getRecord('one')).toBeDefined();
      } else expect(result).toBeUndefined();
      if (kind === 'replacement' || kind === 'broken') {
        const m = new UptimeMonitorService({ config, state, preparedHistory: await UptimeMonitorService.prepareHistory(config) });
        if (kind === 'replacement') expect(m.getRecord('two')).toBeDefined();
        else expect(m.getCycleHealth().historyReadOnly).toBe(true);
      }
    },
  );

  it('预读只做一次，保持 v1 的原始样本、脱敏、交换窗口、告警和历史上限', async () => {
    const { fp, config } = fixture(1);
    const sample = { t: 777, up: true, ms: 3, extra: '不应保留',
      exchange: { request: { method: 'GET', url: 'https://example.org/?test=only-fixture' }, note: 'ok' } };
    const record = { id: 'b0::api', lastSample: sample, samples: Array(24).fill(sample),
      notification: { open: true, attempted: 3 }, daily: Array(35).fill({}), incidents: Array(55).fill({}) };
    fs.writeFileSync(fp, JSON.stringify({ version: 1, savedAt: 1, targets: [null, {}, record] }));
    config.maxSamples = 22;
    const expected = new UptimeMonitorService({ state, config }).getRecord(record.id);
    const syncRead = vi.spyOn(fs, 'readFileSync');
    const preparedHistory = await UptimeMonitorService.prepareHistory(config);
    const monitor = new UptimeMonitorService({ state, config, preparedHistory });
    expect(syncRead.mock.calls.some(([file]) => file === fp)).toBe(false);
    const restored = monitor.getRecord(record.id)!;
    expect(restored).toEqual(expected);
    expect(restored.samples).toHaveLength(22);
    expect(restored.samples[1].exchange).toBeUndefined();
    expect(restored.samples[2].exchange?.request.method).toBe('GET');
    expect(restored.daily).toHaveLength(30);
    expect(restored.incidents).toHaveLength(50);
    expect(restored.notification).toEqual(record.notification);
    expect(JSON.stringify(restored)).not.toMatch(/only-fixture|不应保留/);
    expect(() => new UptimeMonitorService({ state, config, preparedHistory })).toThrow(/已被使用/);
  });

  it('读取与核验并行，大历史按目标让出事件循环，不能被其他配置误用', async () => {
    const { fp, config } = fixture(4);
    const now = vi.spyOn(performance, 'now');
    // 让文件在微任务内返回；只有整理目标时主动让出，下一轮事件循环才有机会运行。
    vi.spyOn(fs.promises, 'readFile').mockResolvedValueOnce(fs.readFileSync(fp, 'utf8'));
    let clock = 0, turns = 0;
    now.mockImplementation(() => {
      setImmediate(() => { turns++; });
      return clock += 10;
    });
    const preparedHistory = await UptimeMonitorService.prepareHistory(config);
    expect(turns).toBeGreaterThan(1);
    expect(() => new UptimeMonitorService({ state, config: { ...config, storePath: fp + '.other' }, preparedHistory })).toThrow(/不匹配/);
    expect(() => new UptimeMonitorService({ state, config: { ...config, maxSamples: 1 }, preparedHistory })).toThrow(/不匹配/);
    const monitor = new UptimeMonitorService({ state, config, preparedHistory });
    expect(monitor.getRecord('b3::api')?.samples).toHaveLength(1000);
  });

  it.each(['{"targets":["only-fixture', '{}', '{"version":2,"targets":[]}', '{"targets":[{"id":"good"},{"id":"bad","samples":[null]}]}'])(
    '无法完整解码时不接受半份历史，拒绝用空快照覆盖原文件 %s', async contents => {
      const { config, fp, warn } = fixture(0);
      fs.writeFileSync(fp, contents);
      const preparedHistory = await UptimeMonitorService.prepareHistory(config);
      const monitor = new UptimeMonitorService({ state, config, preparedHistory, logger: { warn } });
      expect(monitor.getRecord('good')).toBeUndefined();
      expect(monitor.getCycleHealth()).toMatchObject({ ok: true, historyReadOnly: true });
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0][0]).not.toContain('only-fixture');
      await expect(monitor.stop()).rejects.toThrow(/保留原文件/);
      expect(fs.readFileSync(fp, 'utf8')).toBe(contents);
    });

  it('主控分段解码现有大历史，逐目标内容与同步冷读一致', async () => {
    const { fp, config, monitor: expected } = fixture(12);
    const fullSize = fs.statSync(fp).size;
    const parse = vi.spyOn(JSON, 'parse');
    let preparedHistory;
    try {
      preparedHistory = await UptimeMonitorService.prepareHistory(config);
      const portions = parse.mock.calls.filter(([text]) => text.includes('诊断历史'));
      expect(portions.length).toBeGreaterThan(1);
      expect(Math.max(...portions.map(([text]) => Buffer.byteLength(text)))).toBeLessThan(fullSize / 2);
    } finally { parse.mockRestore(); }
    const monitor = new UptimeMonitorService({ state, config, preparedHistory });
    for (let i = 0; i < 12; i++) expect(monitor.getRecord('b' + i + '::api')).toEqual(expected.getRecord('b' + i + '::api'));
  });

  it('嵌套成员、转义文本和重复目标跨分段时与完整 v1 解码一致', async () => {
    const { fp, config } = fixture(0);
    const targets = [
      { id: 'old', name: 'first', samples: [] },
      { id: 'group', name: '测试'.repeat(66000), collectionMembers: [{ id: 'a', name: '},{"id":' }, { id: 'b', name: '下一项' }], samples: [] },
      { id: 'old', name: 'last', samples: [] },
      { id: 'last', samples: [{ t: 1, up: true, ms: 1, code: 200, extra: 'private' }] },
    ];
    fs.writeFileSync(fp, JSON.stringify({ version: 1, savedAt: 123, targets }));
    const expected = new UptimeMonitorService({ state, config });
    const preparedHistory = await UptimeMonitorService.prepareHistory(config);
    const monitor = new UptimeMonitorService({ state, config, preparedHistory });
    for (const id of ['old', 'group', 'last', 'a', 'b']) expect(monitor.getRecord(id)).toEqual(expected.getRecord(id));
    expect(monitor.getRecord('old')?.name).toBe('last');
  });

  it('大文件在 targets 后追加数组或重新指定 targets，沿用完整 v1 解码且不留下旧前缀', async () => {
    const { fp, config } = fixture(0);
    const prefix = JSON.stringify({ version: 1, savedAt: 12, targets: [
      { id: 'large', name: '大'.repeat(65000), samples: [] },
      { id: 'next', samples: [] },
    ] }).slice(0, -1);
    for (const suffix of [',"future":[]}', ',"targets":[{"id":"replacement","samples":[]}]}']) {
      fs.writeFileSync(fp, prefix + suffix);
      const full = new UptimeMonitorService({ state, config });
      const preparedHistory = await UptimeMonitorService.prepareHistory(config);
      const monitor = new UptimeMonitorService({ state, config, preparedHistory });
      expect(monitor.getCycleHealth().historyReadOnly).toBeUndefined();
      for (const id of ['large', 'next', 'replacement']) expect(monitor.getRecord(id)).toEqual(full.getRecord(id));
    }
  });

  it('末段损坏时丢弃全部临时记录并保护原文件，日志不含探测内容', async () => {
    const { fp, config, warn } = fixture(0);
    const head = JSON.stringify({ id: 'good', name: '测'.repeat(150000), samples: [] });
    const contents = '{"version":1,"savedAt":12,"targets":[' + head + ',{"id":"bad","samples":[only-fixture]}]}';
    fs.writeFileSync(fp, contents);
    const preparedHistory = await UptimeMonitorService.prepareHistory(config);
    const monitor = new UptimeMonitorService({ state, config, preparedHistory, logger: { warn } });
    expect(monitor.getRecord('good')).toBeUndefined();
    expect(monitor.getCycleHealth().historyReadOnly).toBe(true);
    expect(warn.mock.calls[0][0]).not.toContain('only-fixture');
    await expect(monitor.stop()).rejects.toThrow(/保留原文件/);
    expect(fs.readFileSync(fp, 'utf8')).toBe(contents);
  });

  it('首次启动缺文件不告警，停机后原路径可再读', async () => {
    const { config, fp, warn } = fixture(0);
    fs.unlinkSync(fp);
    const preparedHistory = await UptimeMonitorService.prepareHistory(config);
    await new UptimeMonitorService({ state, config, preparedHistory, logger: { warn } }).stop();
    expect(warn).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(fp, 'utf8'))).toMatchObject({ version: 1, targets: [] });
  });

  it('预读和后续写入只使用状态库中的自定义目录，默认目录原样保留', async () => {
    const defaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-uptime-default-'));
    const actualDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-uptime-custom-'));
    dirs.push(defaultDir, actualDir);
    const file = (dir: string) => path.join(dir, '.cds', 'uptime-monitor.json');
    for (const dir of [defaultDir, actualDir]) {
      fs.mkdirSync(path.dirname(file(dir)));
      const id = dir === defaultDir ? 'default-record' : 'custom-record';
      fs.writeFileSync(file(dir), JSON.stringify({ version: 1, targets: [{ id, source: 'branch', samples: [] }] }));
    }
    const original = fs.readFileSync(file(defaultDir));
    const config = uptimeConfigFromEnv(defaultDir, actualDir);
    expect(config.storePath).toBe(file(actualDir));
    expect(uptimeConfigFromEnv(defaultDir, '').storePath).toBe(file(defaultDir));
    const preparedHistory = await UptimeMonitorService.prepareHistory(config);
    const monitor = new UptimeMonitorService({ config, preparedHistory, state: { getAllBranches: () => [] } as any });
    expect(monitor.getRecord('custom-record')).toBeDefined();
    expect(monitor.getRecord('default-record')).toBeUndefined();
    await monitor.stop();
    expect(fs.readFileSync(file(defaultDir))).toEqual(original);
    expect(JSON.parse(fs.readFileSync(file(actualDir), 'utf8')).targets.map((r: { id: string }) => r.id)).toEqual(['custom-record']);
  });

  it('先取持久化目录再预读，执行器不读，主控等待恢复完成才接管', () => {
    const source = fs.readFileSync(new URL('../../src/index.ts', import.meta.url), 'utf8');
    expect(source).toMatch(/async function prepareUptimeHistory\(\) \{\s*if \(config.mode === 'executor'\) return;/);
    expect(source).toContain("if (config.mode !== 'executor') historyPrefetch.start(config.repoRoot, env)");
    const order = ['config.storageInstanceId = await restoreWithPools({', 'const customEnv = stateService.getCustomEnv()',
      'uptimeConfigFromEnv(config.repoRoot, customEnv.CDS_REPO_ROOT)', 'await historyPrefetch.take(uptimeConfig)',
      'UptimeMonitorService.prepareHistory(uptimeConfig)',
      "rawStorageMode === 'mongo-split' ? prepareUptimeHistory() : undefined", 'await initAuthStore()',
      'async function recoverReservations()', 'await containerService.restoreStaticWebRuntimes(',
      'restoreDeploymentMemoryReservations(localMemoryBranches,', 'resolveWorkloadCgroup(shell)',
      'const [memoryRecovery, cg, preparedHistory] = await Promise.all([',
      'recoverReservations(), detectWorkloadCgroup(), preloadedHistory ?? prepareUptimeHistory()',
      'const app = createServer(', 'await takeDashboard(', 'new UptimeMonitorService({', '    preparedHistory,',
      'serverDeps.uptimeMonitor = uptimeMonitor', 'uptimeMonitor.start()'].map(fragment => source.indexOf(fragment));
    expect(order.every((index, i) => index >= 0 && (!i || index > order[i - 1]))).toBe(true);
  });
});

describe('暂停监控历史按需恢复', () => {
  const day = 86400000, clock = 20 * day;
  const id = 'cold::api';
  function history() {
    const { fp, config } = fixture(0);
    const state = { getAllBranches: () => [] };
    const samples = Array.from({ length: 300 }, (_, i) => ({
      t: clock - 2 * day + i, up: i % 2 === 0, ms: i + 12, code: i % 2 ? 504 : 200,
    }));
    const cold = { id, branchId: 'cold', projectId: 'unit', profileId: 'api', probeKind: 'url',
      name: 'cold target', status: 'paused', daily: [], incidents: [], firstSeenAt: 1,
      samples, lastSample: samples.at(-1), consecutiveSuccesses: 0, consecutiveFailures: 0 };
    const source = {
      version: 1, savedAt: 1, targets: [cold, ...[1, 2, 3].map(k => ({ ...cold, id: 'drop' + k, samples: [] }))],
    };
    const start = (now: () => number = () => clock) => {
      fs.writeFileSync(fp, JSON.stringify(source));
      return new UptimeMonitorService({ config, state, now });
    };
    const save = async (monitor: UptimeMonitorService, k: number) => {
      expect(monitor.forgetTarget('drop' + k)).toBe(true);
      await monitor.flush();
      return JSON.parse(fs.readFileSync(fp, 'utf8')).targets[0];
    };
    return { start, save, samples, cold, config, state, fp };
  }
  it('复用旧样本，摘要不唤醒，v1 文件、详细历史和重启保持一致', async () => {
    const { start, save, samples, config, state, fp } = history();
    const monitor = start();
    const summary = monitor.getSummary(8).targets.find(t => t.id === id);
    const first = await save(monitor, 1);
    expect(first.samples).toEqual(samples);
    const record = (monitor as unknown as { records: Map<string, object> }).records.get(id)!;
    const getter = Object.getOwnPropertyDescriptor(record, 'samples')!.get;
    expect(getter).toBeTypeOf('function');
    expect(monitor.getSummary(8).targets.find(t => t.id === id)).toEqual(summary);
    expect(await save(monitor, 2)).toEqual(first);
    expect(Object.getOwnPropertyDescriptor(record, 'samples')!.get).toBe(getter);
    const bytes = fs.readFileSync(fp);
    const preparedHistory = await UptimeMonitorService.prepareHistory(config);
    const restored = new UptimeMonitorService({ config, state, preparedHistory, now: () => clock });
    expect(restored.getRecord(id)?.samples).toEqual(samples);
    expect(monitor.getHistory(id, 7 * day, 5)?.recentSamples).toEqual(samples.slice(-20).reverse());
    expect(monitor.getHistory(id, day, 5)).toEqual(restored.getHistory(id, day, 5));
    expect(monitor.getRecord(id)?.samples).toEqual(samples);
    expect(fs.readFileSync(fp)).toEqual(bytes);
  });

  it('时钟回拨到采样边界时完整恢复，最新采样不假设有序', async () => {
    const { start, save, samples } = history();
    let now = clock;
    samples[3].t = clock - day - 1;
    const monitor = start(() => now);
    await save(monitor, 1);
    expect(monitor.getSummary(2).targets.find(t => t.id === id)?.sampleCount24h).toBe(0);
    now -= 1;
    expect(monitor.getSummary(2).targets.find(t => t.id === id)?.sampleCount24h).toBe(1);
    expect((await save(monitor, 2)).samples).toEqual(samples);
  });

  it('已交给调用方的数组继续原地更新，最近采样与未脱敏的旧字段不会进入冷副本', async () => {
    const { start, save, samples } = history();
    Object.assign(samples[1], { extra: 'sensitive-legacy', observation: { results: [] } });
    const monitor = start();
    const record = monitor.getRecord(id)!;
    const old = record.samples;
    await save(monitor, 1);
    old[7].code = 499;
    expect((await save(monitor, 2)).samples[7].code).toBe(499);
    expect(record.samples).toBe(old);
    samples[11].t = clock - day;
    const recent = start();
    const saved = await save(recent, 1);
    expect(JSON.stringify(saved)).not.toContain('sensitive-legacy');
    expect(recent.getSummary(2).targets.find(t => t.id === id)?.sampleCount24h).toBe(1);
    expect(saved.samples[11]).toEqual(samples[11]);
  });

  it('恢复探测后更新的是同一个有界台账，历史样本不丢失或重复', async () => {
    const { start, save, samples } = history();
    const monitor = start();
    await save(monitor, 1);
    const sample = { t: clock, up: true, ms: 8, code: 200 };
    const api = monitor as unknown as { applySample(target: object, sample: object): void };
    api.applySample({ id, branchId: 'cold', profileId: 'api', source: 'branch', projectId: 'unit', probeKind: 'url', name: 'cold target' }, sample);
    expect((await save(monitor, 2)).samples).toEqual([...samples, sample]);
    expect(monitor.getRecord(id)?.samples.at(-1)).toEqual(sample);
    expect(monitor.getSummary(2).targets.find(t => t.id === id)?.sampleCount24h).toBe(1);
  });

  it('不复用从磁盘读取的敏感原文，保留中间字段和多字节字符的顺序', async () => {
    const { start, save, cold, fp, samples } = history();
    Object.assign(samples[0], { confidential: 'private-value' });
    Object.assign(samples[2], { err: '上游响应超时' });
    Object.assign(cold, { extension: { note: '转义"}],"samples":[' } });
    const monitor = start();
    const saved = await save(monitor, 1);
    const first = fs.readFileSync(fp, 'utf8');
    expect(first).not.toContain('private-value');
    expect(Object.keys(saved)).toEqual([...Object.keys(cold), 'source']);
    expect(saved.samples[2].err).toBe('上游响应超时');
    expect(saved.extension.note).toBe('转义"}],"samples":[');
    expect((await save(monitor, 2))).toEqual(saved);
    const record = monitor.getRecord(id)!;
    record.samples[3].ms = 999;
    expect((await save(monitor, 3)).samples[3].ms).toBe(999);
  });

  it('单项目标转码异常时保留数组和正常写入，不把样本写到日志', async () => {
    const { start, save, samples } = history();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stringify = JSON.stringify;
    const spy = vi.spyOn(JSON, 'stringify').mockImplementation(value => {
      if (Array.isArray(value) && value.length === samples.length) throw new Error('sensitive-fixture');
      return stringify(value);
    });
    const monitor = start();
    spy.mockRestore();
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('sensitive-fixture');
    expect((await save(monitor, 1)).samples).toEqual(samples);
  });

  it('底层分段短写跨过 UTF-8 边界仍可完整恢复，零写入拒绝替换旧文件并可重试', async () => {
    const { start, samples, fp } = history();
    Object.assign(samples[1], { err: '缓存暂时不可用' });
    const monitor = start();
    const original = fs.readFileSync(fp);
    const open = fs.promises.open.bind(fs.promises);
    let zero = true, calls = 0;
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      const writev = handle.writev.bind(handle);
      vi.spyOn(handle, 'writev').mockImplementation(async buffers => {
        calls++;
        if (zero) return { bytesWritten: 0, buffers };
        const raw = Buffer.concat(buffers.map(buffer =>
          Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength)));
        const cut = raw.indexOf('缓存');
        const { bytesWritten } = await writev([raw.subarray(0, cut >= 0 ? cut + 1 : 1024)]);
        return { bytesWritten, buffers };
      });
      return handle;
    });
    monitor.forgetTarget('drop1');
    await expect(monitor.flush()).rejects.toThrow(/写入未前进/);
    expect(fs.readFileSync(fp)).toEqual(original);
    expect(fs.readdirSync(path.dirname(fp))).toEqual([path.basename(fp)]);
    zero = false;
    await monitor.flush();
    spy.mockRestore();
    expect(calls).toBeGreaterThan(3);
    expect(JSON.parse(fs.readFileSync(fp, 'utf8')).targets[0].samples).toEqual(samples);
  });
});
