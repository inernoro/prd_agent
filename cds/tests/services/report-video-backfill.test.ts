import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { StateService } from '../../src/services/state.js';
import * as video from '../../src/services/report-video.js';
import { ReportVideoBackfill, videoInventory } from '../../src/services/report-video-backfill.js';
import type { AcceptanceReportMeta } from '../../src/types.js';

describe('历史报告视频标记', () => {
  let dir: string;
  let state: StateService;
  let backfill: ReportVideoBackfill;
  const player = '<video controls><source src="sample.webm"></video>';
  const create = (content: string, extra: Partial<AcceptanceReportMeta> = {}) => {
    const report = state.createAcceptanceReport({ title: '回填样例', format: 'html', content, verdict: 'conditional' });
    Object.assign(report, extra);
    delete report.hasVideo;
    return report;
  };
  const plan = (after = '', limit = 5) => videoInventory(state, null, after, limit);
  const apply = (batch = plan(), signal = new AbortController().signal) => backfill.apply(null, batch.candidates, signal);
  const file = (id: string) => path.join(state.getReportsBase(), id + '.html');
  const readDisk = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).acceptanceReports;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-video-test-'));
    vi.stubEnv('CDS_CACHE_BASE', path.join(dir, 'cache'));
    state = new StateService(path.join(dir, 'state.json'));
    state.load();
    backfill = new ReportVideoBackfill(state);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await state.flush();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it('只读统计按验收中心口径分组，不读正文、不将已存 false 计作待写值', async () => {
    const report = create(player);
    create('event', { monitorEvent: { eventId: 'e', state: 'open', targetId: 't', snapshots: [] } });
    create('audit', { reportType: 'code-review' });
    create('legacy', { title: '代码审查报告 · 项目 · 2026-12-22' });
    state.createAcceptanceReport({ title: '已有', format: 'html', content: 'text' });
    state.createAcceptanceReport({ title: '已有录屏', format: 'html', content: player });
    await state.readAcceptanceReportContentAsync(report.id);
    const read = vi.spyOn(state, 'readReportForVideoBackfill');
    const save = vi.spyOn(state, 'save');
    const stats = plan();
    expect(stats).toMatchObject({ total: 6, missing: 4, byCategory: {
      monitor: { total: 1, missing: 1 }, codeReview: { total: 2, missing: 2 }, other: { total: 3, missing: 1 },
    } });
    expect(stats.candidates).toHaveLength(4);
    expect(read).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('小批试写、续跑与持久化核对只改变缺失的 hasVideo，失败项不堵塞后续游标', async () => {
    const reports = [create(player), create('只有文本'), create('missing')].sort((a, b) => a.id.localeCompare(b.id));
    const kept = state.createAcceptanceReport({ title: '已有标记', format: 'html', content: player });
    kept.hasVideo = false;
    await state.flush();
    const before = readDisk();
    fs.unlinkSync(file(reports[0].id));
    const first = plan('', 1);
    expect(await apply(first)).toEqual([{ id: reports[0].id, status: 'unreadable' }]);
    const rest = plan(first.nextAfter!);
    const bodies = rest.candidates.map(({ id }) => fs.readFileSync(file(id), 'utf8'));
    const save = vi.spyOn(state, 'save');
    const results = await apply(rest);
    expect(results?.map(r => r.status)).toEqual(['updated', 'updated']);
    expect(save).toHaveBeenCalledTimes(1);
    const expected = before.map((r: AcceptanceReportMeta) => {
      const i = rest.candidates.findIndex(c => c.id === r.id);
      return i < 0 ? r : { ...r, hasVideo: bodies[i] === player };
    });
    expect(readDisk()).toEqual(expected);
    expect(rest.candidates.map(({ id }) => fs.readFileSync(file(id), 'utf8'))).toEqual(bodies);
    expect(plan().missing).toBe(1);
    expect((await apply(rest))?.every(r => r.status === 'changed')).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('权威对象优先于旧缓存，解析大报告不拦住清单，重叠批次被拒绝', async () => {
    const body = ' '.repeat(40000) + player;
    const report = create('x'.repeat(body.length), { storage: 'object', objectKey: 'object' });
    const get = vi.fn(async () => body);
    state.setReportObjectStore({ isConfigured: () => true, get, put: vi.fn(), remove: vi.fn() });
    const pending = apply();
    expect(await apply()).toBeNull();
    expect(state.listAcceptanceReports()).toHaveLength(1);
    expect(await pending).toEqual([{ id: report.id, status: 'updated', hasVideo: true }]);
    expect(get).toHaveBeenCalledOnce();
    expect(fs.readFileSync(file(report.id), 'utf8')).toEqual('x'.repeat(body.length));
  });

  it('对象缺失、读取失败、正文不完整时均不从缓存猜测 false', async () => {
    const row = create(player, { storage: 'object', objectKey: 'object' });
    const get = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('read failed')).mockResolvedValueOnce('short');
    state.setReportObjectStore({ isConfigured: () => true, get, put: vi.fn(), remove: vi.fn() });
    for (let i = 0; i < 3; i++) {
      expect(await apply()).toEqual([{ id: row.id, status: 'unreadable' }]);
      expect(row).not.toHaveProperty('hasVideo');
    }
  });

  it('跳过盘点后或读取期间的并发改动，即使时间没有变化也不覆盖', async () => {
    const row = create(player);
    const old = plan();
    row.title = '改名';
    const read = vi.spyOn(state, 'readReportForVideoBackfill');
    expect(await apply(old)).toEqual([{ id: row.id, status: 'changed' }]);
    expect(read).not.toHaveBeenCalled();
    read.mockImplementationOnce(async () => { row.verdict = 'fail'; return player; });
    expect(await apply()).toEqual([{ id: row.id, status: 'changed' }]);
    expect(row).not.toHaveProperty('hasVideo');
    read.mockImplementationOnce(async () => { row.hasVideo = false; return player; });
    expect(await apply()).toEqual([{ id: row.id, status: 'changed' }]);
    expect(row.hasVideo).toBe(false);
  });

  it('正文写入尚未完成时不读旧版本', async () => {
    const row = create(player);
    const before = plan();
    const writing = state.updateAcceptanceReportAsync(row.id, { content: '替换' });
    const read = vi.spyOn(state, 'readReportForVideoBackfill');
    expect(await apply(before)).toEqual([{ id: row.id, status: 'changed' }]);
    expect(read).not.toHaveBeenCalled();
    await writing;
    expect(row.hasVideo).toBe(false);
  });

  it('同一报告按顺序保存格式与正文，其他报告可同时写入', async () => {
    const row = create('旧正文');
    const other = create('另一份');
    let release!: () => void;
    const reading = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(state, 'readAcceptanceReportContentAsync').mockImplementationOnce(async () => {
      await reading;
      return '旧正文';
    });
    const detect = vi.spyOn(video, 'reportHasVideoAsync');

    const format = state.updateAcceptanceReportAsync(row.id, { format: 'md' });
    const content = state.updateAcceptanceReportAsync(row.id, { content: player });
    try {
      await state.updateAcceptanceReportAsync(other.id, { content: '已单独保存' });
      expect(other.hasVideo).toBe(false);
      expect(state.isReportWritePending(other.id)).toBe(false);
      expect(state.isReportWritePending(row.id)).toBe(true);
      expect(detect).not.toHaveBeenCalledWith(player, expect.anything());
    } finally {
      release();
      await Promise.all([format, content]);
    }

    await state.flush();
    expect(detect).toHaveBeenCalledWith(player, 'md');
    expect(await state.readAcceptanceReportContentAsync(row.id)).toBe(player);
    expect(readDisk().find((r: AcceptanceReportMeta) => r.id === row.id)).toMatchObject({ format: 'md', hasVideo: true });
    expect(state.isReportWritePending(row.id)).toBe(false);
  });

  it('同一报告前次写入失败仍向调用方报错，后续写入继续执行', async () => {
    const row = create('旧正文');
    const put = vi.fn().mockRejectedValueOnce(new Error('write failed')).mockResolvedValue('saved.html');
    state.setReportObjectStore({ isConfigured: () => true, get: vi.fn(), put, remove: vi.fn() });
    const first = state.updateAcceptanceReportAsync(row.id, { format: 'md', content: '未保存' });
    const second = state.updateAcceptanceReportAsync(row.id, { content: player });
    await expect(first).rejects.toThrow('write failed');
    await expect(second).resolves.toMatchObject({ format: 'html', hasVideo: true, objectKey: 'saved.html' });
    expect(put).toHaveBeenCalledTimes(2);
    expect(state.isReportWritePending(row.id)).toBe(false);
  });

  it('中断不提交在途结果，重试仍能识别，同一服务的批次之间也有限速', async () => {
    const row = create(player);
    const controller = new AbortController();
    const times: number[] = [];
    vi.spyOn(state, 'readReportForVideoBackfill').mockImplementation(async () => {
      times.push(performance.now());
      controller.abort();
      return player;
    });
    expect(await apply(plan(), controller.signal)).toEqual([]);
    expect(row).not.toHaveProperty('hasVideo');
    expect(await apply()).toEqual([{ id: row.id, status: 'updated', hasVideo: true }]);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(490);
  });

  it('取消慢读会通知对象存储并释放批次，不会写入迟到的结果', async () => {
    const report = create(player, { storage: 'object', objectKey: 'object' });
    const controller = new AbortController();
    let cancelled = false;
    state.setReportObjectStore({
      isConfigured: () => true, put: vi.fn(), remove: vi.fn(),
      get: (_key, signal) => new Promise((_resolve, reject) => signal!.addEventListener('abort', () => {
        cancelled = true;
        reject(signal!.reason);
      })),
    });
    const pending = apply(plan(), controller.signal);
    controller.abort();
    expect(await pending).toEqual([]);
    expect(cancelled).toBe(true);
    expect(report).not.toHaveProperty('hasVideo');
    expect(await apply({ ...plan(), candidates: [] })).toEqual([]);
  });

  it('回填只等待全局报告落盘，不受其他项目写入失败影响', async () => {
    const row = create(player);
    await state.flush();
    const flush = state.flush.bind(state);
    const confirm = vi.spyOn(state, 'flush').mockImplementation(async scope => {
      if (scope !== null) throw new Error('unrelated project write failed');
      await flush(scope);
    });
    expect(await apply()).toEqual([{ id: row.id, status: 'updated', hasVideo: true }]);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith(null);
    expect(readDisk()[0].hasVideo).toBe(true);
  });

  it('异步新建和替换大正文在线程中识别视频，多次读取旧正文从不启动解析', async () => {
    const content = ' '.repeat(40000) + player;
    const terminated = vi.spyOn(Worker.prototype, 'terminate');
    const row = await state.createAcceptanceReportAsync({ title: '大报告', format: 'html', content });
    expect(row.hasVideo).toBe(true);
    expect(terminated).toHaveBeenCalledTimes(1);
    delete row.hasVideo;
    expect(await state.readAcceptanceReportContentAsync(row.id)).toBe(content);
    expect(await state.readAcceptanceReportContentAsync(row.id)).toBe(content);
    expect(row).not.toHaveProperty('hasVideo');
    expect(state.listAcceptanceReports()[0]).not.toHaveProperty('hasVideo');
    expect(terminated).toHaveBeenCalledTimes(1);
    await state.updateAcceptanceReportAsync(row.id, { content: '<!--' + content + '-->' });
    expect(row.hasVideo).toBe(false);
    expect(terminated).toHaveBeenCalledTimes(2);
    await state.updateAcceptanceReportAsync(row.id, { content: 'a'.repeat(40000) });
    expect(terminated).toHaveBeenCalledTimes(2);
  });

  it('仅改格式时视频识别读取失败仍可保存，不沿用旧标记或改写正文', async () => {
    const row = create(player, { storage: 'object', objectKey: 'original.html' });
    row.hasVideo = true;
    fs.unlinkSync(file(row.id));
    const get = vi.fn().mockRejectedValue(new Error('temporary object read failure'));
    const put = vi.fn();
    const remove = vi.fn();
    state.setReportObjectStore({ isConfigured: () => true, get, put, remove });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const since = Date.now();

    await state.updateAcceptanceReportAsync(row.id, { format: 'md' });
    await state.flush();

    expect(get).toHaveBeenCalledWith('original.html');
    expect(put).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(row).not.toHaveProperty('hasVideo');
    const [stored] = readDisk();
    expect(stored).toMatchObject({ id: row.id, format: 'md', storage: 'object', objectKey: 'original.html' });
    expect(stored).not.toHaveProperty('hasVideo');
    expect(state.reportVideoDetectionFailedSince(since)).toBe(true);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('识别器失败不阻止归档，也不把未知当作 false 或沿用替换前的标记', async () => {
    const content = ' '.repeat(40000) + player;
    const old = state.createAcceptanceReport({ title: '已有录屏', format: 'html', content: player });
    const detect = vi.spyOn(video, 'reportHasVideoAsync').mockRejectedValue(new Error('video worker stopped'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const row = await state.createAcceptanceReportAsync({ title: '新录屏', format: 'html', content });
    expect(row).not.toHaveProperty('hasVideo');
    await state.updateAcceptanceReportAsync(old.id, { title: '仅标题' });
    expect(old.hasVideo).toBe(true);
    await state.updateAcceptanceReportAsync(old.id, { content: '<!--' + content + '-->' });
    expect(old).not.toHaveProperty('hasVideo');
    await state.flush();
    expect(readDisk().every((item: AcceptanceReportMeta) => !Object.hasOwn(item, 'hasVideo'))).toBe(true);
    expect(await state.readAcceptanceReportContentAsync(row.id)).toBe(content);
    expect(await state.readAcceptanceReportContentAsync(old.id)).toBe('<!--' + content + '-->');
    expect(detect).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(plan().missing).toBe(2);
    expect((await apply())?.map(r => r.status)).toEqual(['unreadable', 'unreadable']);
    expect(plan().missing).toBe(2);
    detect.mockRestore();
    await state.updateAcceptanceReportAsync(old.id, { content: player });
    expect(old.hasVideo).toBe(true);
  });

  it('已落盘但确认丢失时保留标记，后续保存不会将其删除，显式重提交只核对保存', async () => {
    const row = create(player);
    await state.flush();
    const original = plan();
    const read = vi.spyOn(state, 'readReportForVideoBackfill');
    const flush = state.flush.bind(state);
    vi.spyOn(state, 'flush').mockImplementationOnce(async scope => {
      await flush(scope);
      throw new Error('unconfirmed');
    });
    await expect(apply(original)).rejects.toThrow('unconfirmed');
    expect(readDisk()[0].hasVideo).toBe(true);
    expect(row.hasVideo).toBe(true);
    expect(plan()).toMatchObject({ missing: 0, unconfirmed: 1, candidates: original.candidates });
    state.save();
    await state.flush();
    expect(readDisk()[0].hasVideo).toBe(true);
    expect(await apply(original)).toEqual([{ id: row.id, status: 'updated', hasVideo: true }]);
    expect(read).toHaveBeenCalledOnce();
    expect(plan()).toMatchObject({ missing: 0, unconfirmed: 0, candidates: [] });
  });

  it('保存前报错仍可显式确认 false，确认前不谎报完成', async () => {
    const row = create('仅文字');
    await state.flush();
    const original = plan();
    vi.spyOn(state, 'save').mockImplementationOnce(() => { throw new Error('unconfirmed'); });
    await expect(apply(original)).rejects.toThrow('unconfirmed');
    expect(readDisk()[0]).not.toHaveProperty('hasVideo');
    expect(plan()).toMatchObject({ missing: 0, unconfirmed: 1 });
    expect(await apply()).toEqual([{ id: row.id, status: 'updated', hasVideo: false }]);
    expect(readDisk()[0].hasVideo).toBe(false);
    expect(plan().unconfirmed).toBe(0);
  });

  it('未确认的写入不会覆盖后来的业务编辑，旧请求不可重复生效', async () => {
    const row = create(player);
    await state.flush();
    const original = plan();
    vi.spyOn(state, 'flush').mockImplementationOnce(async () => {
      row.title = '并发修改';
      row.hasVideo = false;
      throw new Error('unconfirmed');
    });
    await expect(apply()).rejects.toThrow('unconfirmed');
    expect(row.hasVideo).toBe(false);
    expect(plan()).toMatchObject({ unconfirmed: 0, candidates: [] });
    expect(await apply(original)).toEqual([{ id: row.id, status: 'changed' }]);
    expect(row.hasVideo).toBe(false);
  });
});
