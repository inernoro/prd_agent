import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyPreviewCachePolicy, previewCacheRules, previewCacheScope } from '../../src/services/preview-cache-policy.js';
import { readPreviewManifest } from '../../src/services/preview-cache-manifest.js';
import { PreviewCacheSync } from '../../src/services/preview-cache-sync.js';
import { pinServingRuntimeDuringCommit } from '../../src/services/service-runtime.js';
import type { StateService } from '../../src/services/state.js';
import type { BranchEntry, ServiceState } from '../../src/types.js';

const rule = { id: 'auto', projectId: 'p', branchId: 'b', profileId: 'web', host: 'preview.invalid',
  manifest: { path: '/.dist/site/build.json', key: 'digest', overrides: { '/entry.js': 'rev' } } };
const project = (...rules: unknown[]) => ({ id: 'p', customEnv: { CDS_PREVIEW_CACHE_RULES: JSON.stringify(rules) } });
const runtime = { containerName: 'cds-b-web', hostPort: 8042, deployedMode: 'custom' };
const containerId = '1'.repeat(64);
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const entry = { file: 'bin/index.js', mime: 'application/javascript', sha256: sha('init()'), bytes: 6 };
const css = { file: 'a.css', mime: 'text/css', sha256: sha('a{}'), bytes: 3 };
const files = { '/index.html': { mime: 'text/html' }, '/entry.js': entry, '/a.css': css };
const urls = ['/entry.js?rev=' + entry.sha256, '/a.css?digest=' + css.sha256];
const labels = { 'cds.project.id': 'p', 'cds.profile.id': 'web', 'cds.branch.id': 'b' };
const ports = { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '8042' }] };
function fakeDocker(options: { data?: unknown; labels?: object; ports?: object; replacement?: boolean } = {}) {
  let checks = 0;
  return vi.fn(async (args: string[]) => {
    if (args[0] === 'container') {
      expect(args.at(-1)).toBe(runtime.containerName);
      return JSON.stringify([checks++ && options.replacement ? '2'.repeat(64) : containerId, '/' + runtime.containerName,
        true, 'start', options.labels ?? labels, options.ports ?? ports]);
    }
    expect(args.slice(0, 2)).toEqual(['exec', containerId]);
    if (args[2] === 'cat') {
      expect(args[3]).toBe(rule.manifest.path);
      return JSON.stringify(options.data ?? { files, external: { '/bad.js': entry } });
    }
    const size = args[2] === 'wc';
    expect(args.slice(size ? 4 : 3)).toEqual(['/.dist/site/bin/index.js', '/.dist/site/a.css']);
    return [entry, css].map(item => (size ? item.bytes : item.sha256) + '  /.dist/site/' + item.file).join('\n');
  });
}

function setup(read: ConstructorParameters<typeof PreviewCacheSync>[1]) {
  const service: ServiceState = { ...runtime, status: 'running', profileId: 'web' };
  const branch = { id: 'b', projectId: 'p', services: { web: service } } as unknown as BranchEntry;
  const config = project(rule);
  let save: () => void;
  const state = { getProjects: () => [config], getBranch: () => branch, onSave: (fn: () => void) => { save = fn; } };
  const report = vi.fn();
  const sync = new PreviewCacheSync(state as unknown as StateService, read, report);
  const scope = () => previewCacheScope(config, { ...rule, upstreamPort: runtime.hostPort }, sync.lookup);
  return { service, branch, sync, config, report, scope, save: () => save() };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('自动预览清单', () => {
  it('现有容器没有 ID，核对标签和端口后按 ID 读取，参数映射只覆盖精确路径', async () => {
    const docker = fakeDocker();
    expect(await readPreviewManifest(rule, runtime, 'local', docker)).toEqual({ containerId, urls });
    expect(docker.mock.calls.map(([args]) => args[2])).toEqual(['--format', 'cat', 'sha256sum', 'wc', 'cat', '--format']);
  });

  it('错误归属、端口、容器替换和清单内容异常均不接受', async () => {
    for (const options of [
      ...Object.keys(labels).map(key => ({ labels: { ...labels, [key]: 'other' } })),
      { labels: { ...labels, 'cds.instance': 'other' } }, { ports: {} }, { replacement: true },
      { data: { files: {} } }, { data: { files: { '/api/index.js': entry } } },
      ...[{ mime: 'text/html' }, { file: '../index.js' }, { file: '/index.js' }, { bytes: 0 },
        { sha256: sha('wrong') }, { sha256: 'bad' }].map(change => ({ data: { files: { ...files, '/entry.js': { ...entry, ...change } } } })),
    ]) {
      await expect(readPreviewManifest(rule, runtime, 'local', fakeDocker(options))).rejects.toThrow(/ownership|changed|empty|metadata|path|content/);
    }
    await expect(readPreviewManifest(rule, { ...runtime, containerId: '3'.repeat(64) }, 'local', fakeDocker())).rejects.toThrow('ownership');
  });

  it('不接受歧义规则和越界路径，允许其他入口保留手工地址', () => {
    const { manifest, ...route } = rule;
    const manual = { ...route, id: 'fixed', urls };
    expect(previewCacheRules(project(rule, manual))).toBeUndefined();
    expect(previewCacheRules(project(manual, rule))).toBeUndefined();
    expect(previewCacheRules(project({ ...rule, urls }))).toBeUndefined();
    for (const change of [{ path: '/a/../b.json' }, { path: 'a.json' }, { key: 'a&b' }, { overrides: { '/entry.js': '?' } }]) {
      expect(previewCacheRules(project({ ...rule, manifest: { ...manifest, ...change } }))).toBeUndefined();
    }
    const other = { ...manual, host: 'other.invalid' };
    expect(previewCacheScope(project(rule, other), other)?.urls).toEqual(urls);
  });

  it('冷启动、保存后立即同步和撤销，失败收紧、去重告警、重试恢复，失联路由到期收紧', async () => {
    vi.useFakeTimers();
    const read = vi.fn(async () => ({ urls, containerId }));
    const { config, sync, save, report, scope } = setup(read);
    sync.start();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(scope()?.urls).toEqual(urls);
      config.customEnv.CDS_PREVIEW_CACHE_RULES = '[]';
      save();
      await vi.advanceTimersByTimeAsync(1);
      expect(scope()).toBeUndefined();
      Object.assign(config, project(rule));
      save();
      await vi.advanceTimersByTimeAsync(1);
      const old = scope()!;
      expect(old.urls).toEqual(urls);
      read.mockRejectedValueOnce(Error('secret')).mockRejectedValueOnce(Error('secret'));
      await vi.advanceTimersByTimeAsync(73_000);
      expect(scope()).toBeUndefined();
      expect(report.mock.calls.map(c => c[1])).toEqual(['synced', 'synced', 'read']);
      expect(JSON.stringify(report.mock.calls)).not.toContain('secret');
      await vi.advanceTimersByTimeAsync(20_000);
      expect(scope()?.urls).toEqual(urls);
      expect(report.mock.calls.at(-1)?.[1]).toBe('synced');
      const req = { headers: { host: rule.host }, method: 'GET', url: urls[0] };
      for (const [snapshot, port] of [[old, runtime.hostPort], [scope(), 9999]] as const) {
        const headers = { 'cache-control': 'public, max-age=31536000, immutable', 'content-type': entry.mime };
        applyPreviewCachePolicy(req as any, headers, true, 200, { ...rule, upstreamPort: port, previewCache: snapshot });
        expect(headers['cache-control']).toBe('no-cache, must-revalidate');
      }
    } finally { sync.stop(); }
  });

  it('发布临界区、慢结果乱序、同名同端口回滚不会复用旧批次', async () => {
    let late!: (result: { urls: string[]; containerId: string }) => void;
    const read = vi.fn(async () => ({ urls, containerId }))
      .mockImplementationOnce(() => new Promise(resolve => { late = resolve; }))
      .mockResolvedValueOnce({ urls: [urls[1]], containerId: '2'.repeat(64) });
    const { service, sync, scope } = setup(read);
    const slow = sync.reconcile();
    service.servingRuntime = { ...runtime, containerId: '2'.repeat(64) };
    await sync.reconcile();
    expect(scope()?.urls).toEqual([urls[1]]);
    const unpin = pinServingRuntimeDuringCommit(service);
    service.servingRuntime = { ...runtime };
    expect(scope()?.urls).toEqual([urls[1]]);
    unpin();
    expect(scope()).toBeUndefined();
    await sync.reconcile();
    late({ urls: [urls[0]], containerId });
    await slow;
    expect(scope()?.urls).toEqual(urls);
    service.status = 'stopped';
    expect(scope()).toBeUndefined();
    await sync.reconcile();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('常设监控按项目与入口报告降级和恢复，同一故障不重复投递', async () => {
    vi.useFakeTimers();
    const notify = vi.fn(async () => {});
    const read = vi.fn(async () => ({ urls, containerId })).mockRejectedValueOnce(Error('private'));
    const { service, sync, config } = setup(read);
    const observe = () => sync.observeHealth(notify);
    await sync.reconcile();
    observe();
    observe();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('uptime.target.down', expect.objectContaining({
      projectId: rule.projectId, branchId: rule.branchId, source: 'branch', notificationEnvironment: 'preview',
    }));
    vi.advanceTimersByTime(10_001);
    await sync.reconcile();
    observe();
    observe();
    service.status = 'stopped';
    await sync.reconcile();
    observe();
    service.status = 'running';
    await sync.reconcile();
    observe();
    expect(notify.mock.calls.map(c => c[0])).toEqual([
      'uptime.target.down', 'uptime.target.recovered', 'uptime.target.down', 'uptime.target.recovered',
    ]);
    expect(new Set(notify.mock.calls.map(c => c[1].targetId)).size).toBe(1);
    expect(JSON.stringify(notify.mock.calls)).not.toContain('private');
    config.customEnv.CDS_PREVIEW_CACHE_RULES = '{';
    observe();
    Object.assign(config, project(rule));
    observe();
    expect(notify.mock.calls.slice(4).map(c => c[0])).toEqual(['uptime.target.down', 'uptime.target.recovered']);
  });

  it('主进程启动同步，主代理和独立路由发布器共用查询入口', () => {
    const source = readFileSync(new URL('../../src/index.ts', import.meta.url), 'utf8');
    expect(source).toContain('previewCacheSync?.start()');
    expect(source).toMatch(/new UptimeMonitorService\(\{\s*observeScheduledJobs: [^}]+previewCacheSync\?\.observeHealth\(dispatchMonitorAlarm\)/);
    expect(source).toMatch(/new ProxyService\([^)]*previewCacheSync\?\.lookup/);
    expect(source).toMatch(/new ForwarderRoutePublisher\(\{[^}]*previewCacheSync\?\.lookup/);
  });
});
