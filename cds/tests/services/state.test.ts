import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { StateService } from '../../src/services/state.js';
import { resolveCacheBase } from '../../src/services/cache-paths.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
describe('StateService', () => {
  let stateFile: string;
  let service: StateService;

  beforeEach(() => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-test-'));
    stateFile = path.join(tmpDir, 'state.json');
    service = new StateService(stateFile);
  });

  afterEach(async () => {
    await flushAllJsonStateStores();
    const dir = path.dirname(stateFile);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('新 push 与完成回执清空旧 CI 诊断，null 可随 SSE 序列化', () => {
    service.load();
    service.addBranch({ id: 'diagnosis', branch: 'feature/diagnosis', worktreePath: '/tmp/diagnosis',
      services: {}, status: 'idle', createdAt: new Date().toISOString() });
    const diagnosis = { code: 'cancelled' as const, title: 'CI 已取消', message: 'cancelled', targetSha: 'a'.repeat(40),
      checkedAt: new Date().toISOString(), actionUrl: '', actionLabel: '' };
    for (const update of [{ ciImageStatus: 'waiting' as const, ciTargetSha: 'b'.repeat(40) }, { ciImageStatus: 'ready' as const }]) {
      service.updateBranchGithubMeta('diagnosis', { ciDiagnosis: diagnosis });
      service.updateBranchGithubMeta('diagnosis', update);
      expect(service.getBranch('diagnosis')?.ciDiagnosis).toBeNull();
      expect(JSON.stringify(service.getBranch('diagnosis'))).toContain('"ciDiagnosis":null');
    }
  });

  describe('initialization', () => {
    it('should create empty state when file does not exist', () => {
      service.load();
      const state = service.getState();
      expect(state.defaultBranch).toBeNull();
      expect(state.routingRules).toEqual([]);
      expect(state.buildProfiles).toEqual([]);
      expect(state.branches).toEqual({});
      expect(state.nextPortIndex).toBe(0);
    });

    it('should load existing state from file', () => {
      const existing = {
        defaultBranch: 'main',
        routingRules: [],
        buildProfiles: [],
        branches: {
          main: {
            id: 'main', branch: 'main', worktreePath: '/tmp/wt/main',
            services: {}, status: 'running', createdAt: '2026-02-12T00:00:00Z',
          },
        },
        nextPortIndex: 2,
        logs: {},
      };
      fs.writeFileSync(stateFile, JSON.stringify(existing));
      service.load();
      expect(service.getState().defaultBranch).toBe('main');
      expect(service.getState().branches.main.status).toBe('running');
    });

    it('should resolve cache base from an explicit template', () => {
      const oldCdsCacheBase = process.env.CDS_CACHE_BASE;
      const oldCacheBase = process.env.CACHE_BASE;
      try {
        process.env.CDS_CACHE_BASE = '/tmp/cds-cache/{projectSlug}';
        delete process.env.CACHE_BASE;
        expect(resolveCacheBase('prd_agent', '/repo')).toBe('/tmp/cds-cache/prd-agent');

        process.env.CDS_CACHE_BASE = '.cds-cache/${projectSlug}';
        expect(resolveCacheBase('prd_agent', '/repo')).toBe('/repo/.cds-cache/prd-agent');
      } finally {
        if (oldCdsCacheBase === undefined) delete process.env.CDS_CACHE_BASE;
        else process.env.CDS_CACHE_BASE = oldCdsCacheBase;
        if (oldCacheBase === undefined) delete process.env.CACHE_BASE;
        else process.env.CACHE_BASE = oldCacheBase;
      }
    });

    it('retires known legacy compiler binds as metadata without moving cache files or regenerating mounts', async () => {
      const oldCdsCacheBase = process.env.CDS_CACHE_BASE;
      const repoRoot = path.join(path.dirname(stateFile), 'prd_agent');
      const cacheRoot = path.join(path.dirname(stateFile), 'local-cache', '{projectSlug}');
      fs.mkdirSync(repoRoot);
      try {
        process.env.CDS_CACHE_BASE = cacheRoot;
        fs.writeFileSync(stateFile, JSON.stringify({
          defaultBranch: null,
          routingRules: [],
          buildProfiles: [
            {
              id: 'api',
              name: 'api',
              dockerImage: 'mcr.microsoft.com/dotnet/sdk:8.0',
              workDir: '.',
              command: 'dotnet run',
              containerPort: 8080,
              cacheMounts: [
                { hostPath: '/data/cds/prd-agent/cache/nuget', containerPath: '/root/.nuget/packages' },
              ],
            },
            {
              id: 'admin',
              name: 'admin',
              dockerImage: 'node:20-slim',
              workDir: '.',
              command: 'pnpm dev',
              containerPort: 5173,
              cacheMounts: [
                { hostPath: 'pnpm', containerPath: '/root/.local/share/pnpm/store' },
              ],
            },
          ],
          branches: {},
          nextPortIndex: 0,
          logs: {},
          customEnv: {},
          infraServices: [],
          previewMode: 'multi',
          activityLogs: {},
        }));

        const scoped = new StateService(stateFile, repoRoot);
        scoped.load();
        const profiles = scoped.getBuildProfiles();
        expect(profiles[0].cacheMounts).toEqual([]);
        expect(profiles[1].cacheMounts).toEqual([]);
        expect(profiles[0].retiredCatalogCacheMounts).toEqual([{hostPath:'/data/cds/prd-agent/cache/nuget',containerPath:'/root/.nuget/packages'}]);
        expect(profiles[1].retiredCatalogCacheMounts).toEqual([{hostPath:'pnpm',containerPath:'/root/.local/share/pnpm/store'}]);
        expect(fs.existsSync(path.join(path.dirname(stateFile),'local-cache'))).toBe(false);
        await scoped.flush(); const restored=new StateService(stateFile,repoRoot);restored.load();
        expect(restored.getBuildProfiles().map(p=>p.cacheMounts)).toEqual([[],[]]);
        expect(restored.getBuildProfiles().map(p=>p.retiredCatalogCacheMounts)).toEqual(profiles.map(p=>p.retiredCatalogCacheMounts));
        await restored.flush();
      } finally {
        if (oldCdsCacheBase === undefined) delete process.env.CDS_CACHE_BASE;
        else process.env.CDS_CACHE_BASE = oldCdsCacheBase;
      }
    });
  });

  describe('addBranch', () => {
    it('should add a new branch entry', () => {
      service.load();
      service.addBranch({
        id: 'feature-new-ui', branch: 'feature/new-ui',
        worktreePath: '/tmp/wt/feature-new-ui', services: {},
        status: 'idle', createdAt: '2026-02-12T10:00:00Z',
      });
      expect(service.getState().branches['feature-new-ui']).toBeDefined();
      expect(service.getState().branches['feature-new-ui'].branch).toBe('feature/new-ui');
    });

    it('should throw if branch id already exists', () => {
      service.load();
      const entry = {
        id: 'main', branch: 'main', worktreePath: '/tmp/wt/main',
        services: {}, status: 'idle' as const, createdAt: '2026-02-12T00:00:00Z',
      };
      service.addBranch(entry);
      expect(() => service.addBranch(entry)).toThrow('已存在');
    });
  });

  describe('removeBranch', () => {
    it('should remove an existing branch', () => {
      service.load();
      service.addBranch({
        id: 'test', branch: 'test', worktreePath: '/tmp/wt/test',
        services: {}, status: 'idle', createdAt: '2026-02-12T00:00:00Z',
      });
      service.removeBranch('test');
      expect(service.getState().branches['test']).toBeUndefined();
    });

    it('should throw if branch does not exist', () => {
      service.load();
      expect(() => service.removeBranch('nonexistent')).toThrow('不存在');
    });

    it('should clear defaultBranch if removing the default', () => {
      service.load();
      service.addBranch({
        id: 'default-one', branch: 'default-one', worktreePath: '/tmp/wt/a',
        services: {}, status: 'running', createdAt: '2026-02-12T00:00:00Z',
      });
      service.setDefaultBranch('default-one');
      service.removeBranch('default-one');
      expect(service.getState().defaultBranch).toBeNull();
    });
  });

  describe('allocatePort', () => {
    beforeEach(() => { service.load(); });

    it('should allocate first port when no services exist', () => {
      const port = service.allocatePort(10001);
      expect(port).toBe(10001);
    });

    it('should skip ports already in use', () => {
      service.addBranch({
        id: 'a', branch: 'a', worktreePath: '/a',
        services: { api: { profileId: 'api', containerName: 'c', hostPort: 10001, status: 'running' } },
        status: 'running', createdAt: '2026-02-12T00:00:00Z',
      });
      const port = service.allocatePort(10001);
      expect(port).toBeGreaterThan(10001);
    });

    it('should skip ports already assigned to infra services', () => {
      service.addInfraService({
        id: 'mongodb',
        name: 'MongoDB',
        dockerImage: 'mongo:8',
        containerPort: 27017,
        hostPort: 10001,
        containerName: 'cds-infra-mongodb',
        status: 'stopped',
        volumes: [],
        env: {},
        createdAt: '2026-02-12T00:00:00Z',
      });
      const port = service.allocatePort(10001);
      expect(port).toBeGreaterThan(10001);
    });
  });

  describe('routing rules', () => {
    beforeEach(() => { service.load(); });

    it('should add and retrieve routing rules', () => {
      service.addRoutingRule({
        id: 'r1', name: 'Test', type: 'domain',
        match: '{{feature_*}}.dev.example.com', branch: '$1',
        priority: 0, enabled: true,
      });
      expect(service.getRoutingRules()).toHaveLength(1);
      expect(service.getRoutingRules()[0].id).toBe('r1');
    });

    it('should sort rules by priority', () => {
      service.addRoutingRule({ id: 'r2', name: 'Low', type: 'domain', match: 'b', branch: 'b', priority: 10, enabled: true });
      service.addRoutingRule({ id: 'r1', name: 'High', type: 'domain', match: 'a', branch: 'a', priority: 1, enabled: true });
      const rules = service.getRoutingRules();
      expect(rules[0].id).toBe('r1');
      expect(rules[1].id).toBe('r2');
    });

    it('should update routing rules', () => {
      service.addRoutingRule({ id: 'r1', name: 'Test', type: 'domain', match: 'a', branch: 'a', priority: 0, enabled: true });
      service.updateRoutingRule('r1', { enabled: false });
      expect(service.getRoutingRules()[0].enabled).toBe(false);
    });

    it('should remove routing rules', () => {
      service.addRoutingRule({ id: 'r1', name: 'Test', type: 'domain', match: 'a', branch: 'a', priority: 0, enabled: true });
      service.removeRoutingRule('r1');
      expect(service.getRoutingRules()).toHaveLength(0);
    });
  });

  describe('build profiles', () => {
    beforeEach(() => { service.load(); });

    it('should add and retrieve profiles', () => {
      service.addBuildProfile({
        id: 'api', name: 'API', dockerImage: 'dotnet/sdk:8.0',
        workDir: 'prd-api', command: 'dotnet run', containerPort: 8080,
      });
      expect(service.getBuildProfiles()).toHaveLength(1);
      expect(service.getBuildProfile('api')?.name).toBe('API');
    });

    it('normalizes mode images on create and update, rejecting a conflict before writing', () => {
      const mode = { label: 'Fast', image: 'example/api:sha-${CDS_COMMIT_SHA}', prebuilt: true };
      const profile = { id: 'api', name: 'API', dockerImage: 'node:20-slim', workDir: '.', command: 'x',
        containerPort: 8080, deployModes: { express: mode } };
      service.addBuildProfile(profile);
      expect(service.getBuildProfile('api')!.deployModes!.express).toEqual({ label: mode.label, dockerImage: mode.image, prebuilt: true });
      const changed = { ...mode, image: 'example/next:stable' };
      service.updateBuildProfile('api', { deployModes: { express: changed } });
      const conflict = { express: { ...mode, dockerImage: 'example/api:other' } };
      expect(() => service.updateBuildProfile('api', { name: 'changed', deployModes: conflict })).toThrow('不一致');
      expect(() => service.assertBuildProfileBatchStorageAllowed([profile, { ...profile, deployModes: conflict }])).toThrow('不一致');
      expect(service.getBuildProfile('api')).toMatchObject({ name: 'API', deployModes: { express: { dockerImage: changed.image } } });
      const forbidden = { ...mode, image: 'example/claude-sidecar:stable' };
      expect(() => service.updateBuildProfile('api', { deployModes: { express: forbidden } })).toThrow('agent runtime');
    });

    it('should throw on duplicate profile id', () => {
      const p = { id: 'api', name: 'API', dockerImage: 'x', workDir: '.', command: 'x', containerPort: 8080 };
      service.addBuildProfile(p);
      expect(() => service.addBuildProfile(p)).toThrow('已存在');
    });

    it('should update and remove profiles', () => {
      service.addBuildProfile({ id: 'api', name: 'API', dockerImage: 'x', workDir: '.', command: 'x', containerPort: 8080 });
      service.updateBuildProfile('api', { name: 'Updated API' });
      expect(service.getBuildProfile('api')?.name).toBe('Updated API');
      service.removeBuildProfile('api');
      expect(service.getBuildProfiles()).toHaveLength(0);
    });

    it('rejects Claude Agent SDK runtime sidecars as branch BuildProfiles', () => {
      expect(() => service.addBuildProfile({
        id: 'claude-sidecar-prd-agent',
        projectId: 'default',
        name: 'Claude Sidecar',
        dockerImage: 'prdagent/claude-sidecar:dev',
        workDir: 'claude-sdk-sidecar',
        command: 'uvicorn app.main:app --host 0.0.0.0 --port 7400',
        containerPort: 7400,
      })).toThrow('agent runtime 必须由 CDS shared-service runtime pool 管理');
    });

    it('rejects updates that would turn a branch BuildProfile into a runtime sidecar', () => {
      service.addBuildProfile({
        id: 'api',
        projectId: 'default',
        name: 'API',
        dockerImage: 'mcr.microsoft.com/dotnet/sdk:8.0',
        workDir: 'prd-api',
        command: 'dotnet run',
        containerPort: 8080,
      });

      expect(() => service.updateBuildProfile('api', {
        env: { SIDECAR_AGENT_ADAPTER: 'claude-agent-sdk' },
      })).toThrow('agent runtime 必须由 CDS shared-service runtime pool 管理');
    });

    it('does not reject ordinary profiles whose env values mention runtime docs', () => {
      service.addBuildProfile({
        id: 'api-docs',
        projectId: 'default',
        name: 'API Docs',
        dockerImage: 'node:20',
        workDir: 'docs',
        command: 'npm run docs',
        containerPort: 8080,
        env: {
          HELP_URL: 'https://example.test/docs/claude-sidecar-migration',
        },
      });

      expect(service.getBuildProfile('api-docs')).toBeDefined();
    });

    it('allows runtime-looking profiles only for shared-service projects', () => {
      service.addProject({
        id: 'shared-sidecar-pool-test',
        slug: 'shared-sidecar-pool-test',
        name: 'Shared Sidecar Pool',
        kind: 'shared-service',
      } as any);

      service.addBuildProfile({
        id: 'claude-sidecar-shared',
        projectId: 'shared-sidecar-pool-test',
        name: 'Claude Sidecar Shared',
        dockerImage: 'prdagent/claude-sidecar:dev',
        workDir: 'claude-sdk-sidecar',
        command: 'uvicorn app.main:app --host 0.0.0.0 --port 7400',
        containerPort: 7400,
      });

      expect(service.getBuildProfile('claude-sidecar-shared')).toBeDefined();
    });
  });

  describe('logs', () => {
    beforeEach(() => {
      service.load();
      service.addBranch({
        id: 'log-test', branch: 'log/test', worktreePath: '/tmp/lt',
        services: {}, status: 'idle', createdAt: '2026-02-12T00:00:00Z',
      });
    });

    it('should append and retrieve logs', () => {
      service.appendLog('log-test', {
        type: 'build', startedAt: '2026-02-12T10:00:00Z',
        status: 'completed', events: [{ step: 'env', status: 'done', timestamp: '2026-02-12T10:00:00Z' }],
      });
      const logs = service.getLogs('log-test');
      expect(logs).toHaveLength(1);
      expect(logs[0].type).toBe('build');
    });

    it('should return empty array for branch with no logs', () => {
      expect(service.getLogs('log-test')).toEqual([]);
    });

    it('should trim logs to max 10 per branch', () => {
      for (let i = 0; i < 15; i++) {
        service.appendLog('log-test', {
          type: 'run', startedAt: `2026-02-12T${String(i).padStart(2, '0')}:00:00Z`,
          status: 'completed', events: [],
        });
      }
      expect(service.getLogs('log-test')).toHaveLength(10);
      expect(service.getLogs('log-test')[0].startedAt).toBe('2026-02-12T05:00:00Z');
    });

    it('should remove logs for a branch', () => {
      service.appendLog('log-test', {
        type: 'build', startedAt: '2026-02-12T10:00:00Z',
        status: 'completed', events: [],
      });
      service.removeLogs('log-test');
      expect(service.getLogs('log-test')).toEqual([]);
    });

    it('should migrate old state without logs field', () => {
      const oldState = {
        defaultBranch: null, routingRules: [], buildProfiles: [],
        branches: {}, nextPortIndex: 0,
      };
      fs.writeFileSync(stateFile, JSON.stringify(oldState));
      service.load();
      expect(service.getLogs('anything')).toEqual([]);
    });
  });

  describe('container log archives（黑匣子 per-branch 上限 + 孤儿裁剪，2026-07-09）', () => {
    beforeEach(() => {
      service.load();
      service.addBranch({
        id: 'arch-test', branch: 'arch/test', worktreePath: '/tmp/at',
        services: {}, status: 'idle', createdAt: '2026-02-12T00:00:00Z',
      });
    });

    function appendArchive(branchId: string, opts: { capturedAt?: string; logs?: string } = {}) {
      return service.appendContainerLogArchive(branchId, {
        projectId: 'default',
        profileId: 'api',
        containerName: 'c1',
        source: 'deploy-error',
        masked: true,
        capturedAt: opts.capturedAt,
        logs: opts.logs ?? 'line1\nline2',
      } as any);
    }

    it('同一毫秒完成的归档在环形窗口满后仍有独立的持久化 ID', async () => {
      const capturedAt = new Date().toISOString();
      const ids = Array.from({ length: 16 }, (_, i) =>
        appendArchive('arch-test', { capturedAt, logs: String(i) }).id);
      expect(new Set(ids).size).toBe(ids.length);
      service.save();
      await service.flush();
      const cold = new StateService(stateFile);
      cold.load();
      expect(cold.getContainerLogArchives('arch-test').map(item => item.id)).toEqual(ids.slice(-10));
    });

    it('caps entries per branch at 10, keeping the newest', () => {
      for (let i = 0; i < 14; i++) {
        appendArchive('arch-test', { capturedAt: `2026-07-09T00:${String(i).padStart(2, '0')}:00Z` });
      }
      const archives = service.getContainerLogArchives('arch-test');
      expect(archives).toHaveLength(10);
      expect(archives[0].capturedAt).toBe('2026-07-09T00:04:00Z');
      expect(archives[archives.length - 1].capturedAt).toBe('2026-07-09T00:13:00Z');
    });

    it('caps total bytes per branch at 2MB while always keeping the newest entry', () => {
      const bigLog = 'x'.repeat(900 * 1024); // 900KB × 4 = 3.6MB > 2MB
      for (let i = 0; i < 4; i++) {
        appendArchive('arch-test', { capturedAt: `2026-07-09T01:0${i}:00Z`, logs: bigLog });
      }
      const archives = service.getContainerLogArchives('arch-test');
      const totalBytes = archives.reduce((sum, e) => sum + e.byteLength, 0);
      expect(archives.length).toBeGreaterThanOrEqual(1);
      expect(archives.length).toBeLessThan(4);
      expect(totalBytes).toBeLessThanOrEqual(2 * 1024 * 1024);
      expect(archives[archives.length - 1].capturedAt).toBe('2026-07-09T01:03:00Z');
    });

    it('load() removes orphan archives older than the retention window but keeps recent ones', async () => {
      // 孤儿 1：14 天前（应删）；孤儿 2：刚刚（保留期内，应留）
      const oldAt = new Date(Date.now() - 20 * 24 * 3600 * 1000).toISOString();
      const recentAt = new Date(Date.now() - 60 * 1000).toISOString();
      appendArchive('gone-branch-old', { capturedAt: oldAt });
      service.appendLog('gone-branch-old', { type: 'build', startedAt: oldAt, status: 'completed', events: [] });
      appendArchive('gone-branch-recent', { capturedAt: recentAt });
      service.save();
      await (service.getBackingStore() as unknown as { flush(): Promise<void> }).flush();

      const reloaded = new StateService(stateFile);
      reloaded.load();
      expect(reloaded.getContainerLogArchives('gone-branch-old')).toEqual([]);
      expect(reloaded.getLogs('gone-branch-old')).toEqual([]);
      expect(reloaded.getContainerLogArchives('gone-branch-recent')).toHaveLength(1);
      // 仍存在的分支不受影响
      appendArchive('arch-test');
      expect(service.getContainerLogArchives('arch-test')).toHaveLength(1);
    });
  });

  describe('persistence', () => {
    it('should save and reload state correctly', async () => {
      service.load();
      service.addBranch({
        id: 'persist-test', branch: 'persist/test', worktreePath: '/tmp/pt',
        services: {}, status: 'idle', createdAt: '2026-02-12T00:00:00Z',
      });
      service.setDefaultBranch('persist-test');
      service.save();
      // json store 的 save 是去抖异步落盘（2026-07-09），跨实例 reload 前先 flush
      await (service.getBackingStore() as unknown as { flush(): Promise<void> }).flush();

      const service2 = new StateService(stateFile);
      service2.load();
      expect(service2.getState().defaultBranch).toBe('persist-test');
      expect(service2.getState().branches['persist-test'].branch).toBe('persist/test');
    });
  });

  describe('slugify', () => {
    it('should convert branch name to slug id', () => {
      expect(StateService.slugify('feature/new-ui')).toBe('feature-new-ui');
      expect(StateService.slugify('hotfix/bug#123')).toBe('hotfix-bug-123');
      expect(StateService.slugify('main')).toBe('main');
      expect(StateService.slugify('release/v1.2.3')).toBe('release-v1-2-3');
    });
  });

  describe('subdomain aliases', () => {
    const makeBranch = (id: string, aliases?: string[]) => ({
      id,
      branch: id,
      worktreePath: `/tmp/wt/${id}`,
      services: {},
      status: 'idle' as const,
      createdAt: '2026-02-12T00:00:00Z',
      ...(aliases ? { subdomainAliases: aliases } : {}),
    });

    it('returns empty array when no aliases set', () => {
      service.load();
      service.addBranch(makeBranch('feat-a'));
      expect(service.getBranchSubdomainAliases('feat-a')).toEqual([]);
    });

    it('setBranchSubdomainAliases stores list as-is', () => {
      service.load();
      service.addBranch(makeBranch('feat-a'));
      service.setBranchSubdomainAliases('feat-a', ['demo', 'paypal-webhook']);
      expect(service.getBranchSubdomainAliases('feat-a')).toEqual(['demo', 'paypal-webhook']);
    });

    it('setBranchSubdomainAliases with empty array clears the field', () => {
      service.load();
      service.addBranch(makeBranch('feat-a', ['demo']));
      service.setBranchSubdomainAliases('feat-a', []);
      expect(service.getBranchSubdomainAliases('feat-a')).toEqual([]);
      // Field should be deleted, not just emptied
      expect((service.getBranch('feat-a') as unknown as { subdomainAliases?: string[] }).subdomainAliases).toBeUndefined();
    });

    it('setBranchSubdomainAliases throws for unknown branch', () => {
      service.load();
      expect(() => service.setBranchSubdomainAliases('ghost', ['x'])).toThrow('不存在');
    });

    it('findBranchByAlias returns branch id for an alias (case-insensitive)', () => {
      service.load();
      service.addBranch(makeBranch('feat-a', ['paypal-webhook']));
      service.addBranch(makeBranch('feat-b', ['demo', 'staging']));
      expect(service.findBranchByAlias('paypal-webhook')).toBe('feat-a');
      expect(service.findBranchByAlias('DEMO')).toBe('feat-b');
      expect(service.findBranchByAlias('PAYPAL-WEBHOOK')).toBe('feat-a');
    });

    it('findBranchByAlias returns null when no match', () => {
      service.load();
      service.addBranch(makeBranch('feat-a', ['demo']));
      expect(service.findBranchByAlias('unknown')).toBeNull();
      expect(service.findBranchByAlias('')).toBeNull();
    });

    it('findAliasCollisions detects collisions with another branch slug', () => {
      service.load();
      service.addBranch(makeBranch('feat-a'));
      service.addBranch(makeBranch('demo'));
      const collisions = service.findAliasCollisions('feat-a', ['demo', 'paypal']);
      expect(collisions).toHaveLength(1);
      expect(collisions[0]).toMatchObject({ alias: 'demo', conflictWith: 'demo', reason: 'slug' });
    });

    it('findAliasCollisions detects collisions with another branch alias', () => {
      service.load();
      service.addBranch(makeBranch('feat-a'));
      service.addBranch(makeBranch('feat-b', ['paypal-webhook', 'staging']));
      const collisions = service.findAliasCollisions('feat-a', ['paypal-webhook', 'new-alias']);
      expect(collisions).toHaveLength(1);
      expect(collisions[0]).toMatchObject({ alias: 'paypal-webhook', conflictWith: 'feat-b', reason: 'alias' });
    });

    it('findAliasCollisions does not flag own aliases when checking same branch', () => {
      service.load();
      service.addBranch(makeBranch('feat-a', ['demo']));
      // Same branch checking its own existing alias — should be clean
      const collisions = service.findAliasCollisions('feat-a', ['demo', 'new-one']);
      expect(collisions).toHaveLength(0);
    });

    it('findAliasCollisions is case-insensitive for both sides', () => {
      service.load();
      service.addBranch(makeBranch('feat-a'));
      service.addBranch(makeBranch('feat-b', ['STAGING']));
      const collisions = service.findAliasCollisions('feat-a', ['staging']);
      expect(collisions).toHaveLength(1);
    });
  });

  describe('removed-branch tombstones', () => {
    const makeTombstone = (slug: string, removedAt: string) => ({
      previewSlug: slug,
      branch: slug,
      projectId: 'proj',
      reason: 'merged' as const,
      removedAt,
    });

    it('records and reads a tombstone by previewSlug', () => {
      service.load();
      service.recordRemovedBranch(makeTombstone('login-feat-demo', '2026-06-24T00:00:00.000Z'));
      const got = service.getRemovedBranch('login-feat-demo');
      expect(got?.reason).toBe('merged');
      expect(got?.branch).toBe('login-feat-demo');
      expect(service.getRemovedBranch('nope')).toBeUndefined();
    });

    it('persists tombstones across reload', async () => {
      service.load();
      service.recordRemovedBranch(makeTombstone('a-feat-demo', '2026-06-24T00:00:00.000Z'));
      // json store 的 save 是去抖异步落盘（2026-07-09），跨实例 reload 前先 flush
      await (service.getBackingStore() as unknown as { flush(): Promise<void> }).flush();
      const reloaded = new StateService(stateFile);
      reloaded.load();
      expect(reloaded.getRemovedBranch('a-feat-demo')?.reason).toBe('merged');
    });

    it('merged is sticky: a later abandoned does not downgrade it', () => {
      service.load();
      // 合并 PR 先落 merged 墓碑，随后 GitHub 自动删分支的 delete 事件想落 abandoned。
      service.recordRemovedBranch({
        previewSlug: 'login-feat-demo',
        branch: 'feat/login',
        projectId: 'proj',
        reason: 'merged',
        removedAt: '2026-06-24T00:00:00.000Z',
      });
      service.recordRemovedBranch({
        previewSlug: 'login-feat-demo',
        branch: 'feat/login',
        projectId: 'proj',
        reason: 'abandoned',
        removedAt: '2026-06-24T00:00:05.000Z',
      });
      expect(service.getRemovedBranch('login-feat-demo')?.reason).toBe('merged');
    });

    it('a different-PR abandoned replaces a stale merged (branch slug reuse)', () => {
      service.load();
      // PR #1 合并 → merged 墓碑。
      service.recordRemovedBranch({
        previewSlug: 'login-feat-demo', branch: 'feat/login', projectId: 'proj',
        reason: 'merged', prNumber: 1, prUrl: 'https://x/pr/1',
        removedAt: '2026-06-24T00:00:00.000Z',
      });
      // 同名分支被 PR #2 复用后关闭（未合并）→ 不同 prNumber，应替换陈旧 merged。
      service.recordRemovedBranch({
        previewSlug: 'login-feat-demo', branch: 'feat/login', projectId: 'proj',
        reason: 'abandoned', prNumber: 2, prUrl: 'https://x/pr/2',
        removedAt: '2026-06-24T01:00:00.000Z',
      });
      const t = service.getRemovedBranch('login-feat-demo');
      expect(t?.reason).toBe('abandoned');
      expect(t?.prNumber).toBe(2);            // 不承袭旧 PR #1 元数据
      expect(t?.prUrl).toBe('https://x/pr/2');
    });

    it('a much-later raw delete replaces a stale merged (reuse, no prNumber)', () => {
      service.load();
      service.recordRemovedBranch({
        previewSlug: 'login-feat-demo', branch: 'feat/login', projectId: 'proj',
        reason: 'merged', prNumber: 1, removedAt: '2026-06-24T00:00:00.000Z',
      });
      // 数小时后 raw delete（无 prNumber）= 复用分支被删的不同生命周期。
      service.recordRemovedBranch({
        previewSlug: 'login-feat-demo', branch: 'feat/login', projectId: 'proj',
        reason: 'abandoned', removedAt: '2026-06-24T05:00:00.000Z',
      });
      expect(service.getRemovedBranch('login-feat-demo')?.reason).toBe('abandoned');
    });

    it('abandoned can be upgraded to merged when delete arrives before pr-close', () => {
      service.load();
      service.recordRemovedBranch({
        previewSlug: 'login-feat-demo',
        branch: 'feat/login',
        projectId: 'proj',
        reason: 'abandoned',
        removedAt: '2026-06-24T00:00:00.000Z',
      });
      service.recordRemovedBranch({
        previewSlug: 'login-feat-demo',
        branch: 'feat/login',
        projectId: 'proj',
        reason: 'merged',
        removedAt: '2026-06-24T00:00:05.000Z',
      });
      expect(service.getRemovedBranch('login-feat-demo')?.reason).toBe('merged');
    });

    it('preserves richer PR metadata when a later delete tombstone lacks it', () => {
      service.load();
      // 关 PR：abandoned 墓碑带 prNumber/prUrl。
      service.recordRemovedBranch({
        previewSlug: 'login-feat-demo',
        branch: 'feat/login',
        projectId: 'proj',
        reason: 'abandoned',
        prNumber: 42,
        prUrl: 'https://github.com/o/r/pull/42',
        removedAt: '2026-06-24T00:00:00.000Z',
      });
      // GitHub 删分支：delete 事件再写一条 abandoned，但不带任何 PR 字段。
      service.recordRemovedBranch({
        previewSlug: 'login-feat-demo',
        branch: 'feat/login',
        projectId: 'proj',
        reason: 'abandoned',
        removedAt: '2026-06-24T00:00:05.000Z',
      });
      const got = service.getRemovedBranch('login-feat-demo');
      expect(got?.prNumber).toBe(42); // 「查看 PR」按钮不丢
      expect(got?.prUrl).toBe('https://github.com/o/r/pull/42');
    });

    it('keeps the first-written branchId and demotes a later differing id to aliases', () => {
      service.load();
      // delete 先写：真实 entry.id 作 branchId。
      service.recordRemovedBranch({
        previewSlug: 'feat-x-demo', branch: 'feat/x', projectId: 'p', reason: 'abandoned',
        branchId: 'real-entry-id', removedAt: '2026-06-24T00:00:00.000Z',
      });
      // closed（无 entry）后写：用计算的 canonicalId，不得覆盖真实 id。
      service.recordRemovedBranch({
        previewSlug: 'feat-x-demo', branch: 'feat/x', projectId: 'p', reason: 'merged',
        branchId: 'computed-canonical-id', removedAt: '2026-06-24T00:00:05.000Z',
      });
      // 两个 id 都能查到（主键 + alias 兜底），且 reason 升级为 merged。
      expect(service.findRemovedBranchByIdentifier('real-entry-id')?.reason).toBe('merged');
      expect(service.findRemovedBranchByIdentifier('computed-canonical-id')?.reason).toBe('merged');
      expect(service.getRemovedBranch('feat-x-demo')?.branchId).toBe('real-entry-id');
    });

    it('findRemovedBranchByIdentifier falls back to branchId / aliases', () => {
      service.load();
      service.recordRemovedBranch({
        previewSlug: 'login-feat-demo',
        branch: 'feat/login',
        projectId: 'proj',
        reason: 'merged',
        branchId: 'demo-feat-login',
        aliases: ['Login-Alias'],
        removedAt: '2026-06-24T00:00:00.000Z',
      });
      // 主键命中
      expect(service.findRemovedBranchByIdentifier('login-feat-demo')?.reason).toBe('merged');
      // branchId 兜底（自定义子域解析成分支 id）
      expect(service.findRemovedBranchByIdentifier('demo-feat-login')?.reason).toBe('merged');
      // 别名兜底（大小写不敏感）
      expect(service.findRemovedBranchByIdentifier('login-alias')?.reason).toBe('merged');
      expect(service.findRemovedBranchByIdentifier('nope')).toBeUndefined();
    });

    it('caps tombstones to 200, evicting oldest by removedAt', () => {
      service.load();
      // 写 205 条，时间递增 → 最旧 5 条应被淘汰。
      for (let i = 0; i < 205; i += 1) {
        const stamp = `2026-06-24T00:00:${String(i).padStart(2, '0')}.000Z`;
        service.recordRemovedBranch(makeTombstone(`slug-${i}`, stamp));
      }
      const map = service.getState().removedBranches ?? {};
      expect(Object.keys(map)).toHaveLength(200);
      // 最旧的 slug-0..slug-4 被淘汰，最新的还在。
      expect(service.getRemovedBranch('slug-0')).toBeUndefined();
      expect(service.getRemovedBranch('slug-4')).toBeUndefined();
      expect(service.getRemovedBranch('slug-5')).toBeDefined();
      expect(service.getRemovedBranch('slug-204')).toBeDefined();
    });
  });

  describe('CI 镜像可观测性字段（极速版 waiting 看门狗）', () => {
    it('updateBranchGithubMeta 能写入并清空 ciWaitingSince / ciImageError', () => {
      service.load();
      service.addBranch({
        id: 'ci-express', branch: 'feat/ci-express',
        worktreePath: '/tmp/wt/ci-express', services: {},
        status: 'idle', createdAt: '2026-06-24T08:00:00.000Z',
      });
      // 进入「等待 CI 镜像」：钉计时起点。
      service.updateBranchGithubMeta('ci-express', {
        ciImageStatus: 'waiting',
        ciWaitingSince: '2026-06-24T08:02:00.000Z',
        ciImageError: undefined,
      });
      let b = service.getBranch('ci-express');
      expect(b?.ciImageStatus).toBe('waiting');
      expect(b?.ciWaitingSince).toBe('2026-06-24T08:02:00.000Z');

      // 看门狗超时：翻 failed + 写归因 + 停掉计时。
      service.updateBranchGithubMeta('ci-express', {
        ciImageStatus: 'failed',
        ciWorkflowConclusion: 'timed_out_no_run',
        ciWaitingSince: undefined,
        ciImageError: 'CI 预构建镜像 abcdef0 等待超时（15 分钟无匹配构建完成）。',
      });
      b = service.getBranch('ci-express');
      expect(b?.ciImageStatus).toBe('failed');
      expect(b?.ciWaitingSince).toBeUndefined();
      expect(b?.ciImageError).toContain('等待超时');
    });
  });

  // Codex P1 (2026-07-15): 删除带 TCP 外部访问代理的分支后，enabled 策略残留在
  // resourceExternalAccess（removeBranch 不清它），若 getActiveExternalAccessProxy
  // ContainerNames 仍把它的代理名算作 active，收割器会永远跳过这个仍在公网暴露的
  // resource-external-access 容器。归属存活校验确保归属消失后代理不再被保护。
  describe('getActiveExternalAccessProxyContainerNames — 归属存活校验', () => {
    beforeEach(() => {
      service.load();
    });

    function addExternalAccessBranch(branchId: string): void {
      service.addBranch({
        id: branchId,
        projectId: 'default',
        branch: `feature/${branchId}`,
        worktreePath: path.join(path.dirname(stateFile), 'wt', branchId),
        status: 'running',
        createdAt: '2026-07-15T00:00:00Z',
        services: {},
      });
      service.upsertResourceExternalAccess({
        projectId: 'default',
        branchId,
        resourceId: 'mysql',
        enabled: true,
        kind: 'tcp',
        proxyContainerName: `cds-proxy-${branchId}`,
        allowlist: [],
        expiresAt: null,
      });
    }

    it('活分支的启用策略：代理名在 active 集合中（受保护，不被收割）', () => {
      addExternalAccessBranch('alive');
      const active = service.getActiveExternalAccessProxyContainerNames();
      expect(active.has('cds-proxy-alive')).toBe(true);
    });

    it('分支删除后：残留策略的代理名不再算 active（收割器可断掉公网暴露）', () => {
      addExternalAccessBranch('to-delete');
      expect(service.getActiveExternalAccessProxyContainerNames().has('cds-proxy-to-delete')).toBe(true);
      // removeBranch 只删 branch 记录，不清 resourceExternalAccess —— 策略残留
      service.removeBranch('to-delete');
      expect(service.getResourceExternalAccessForBranch('default', 'to-delete').length).toBe(1);
      // 但归属分支已消失，代理不再受保护
      expect(service.getActiveExternalAccessProxyContainerNames().has('cds-proxy-to-delete')).toBe(false);
    });

    it('过期策略照旧排除，与归属校验正交', () => {
      addExternalAccessBranch('expired');
      service.upsertResourceExternalAccess({
        projectId: 'default',
        branchId: 'expired',
        resourceId: 'mysql',
        enabled: true,
        kind: 'tcp',
        proxyContainerName: 'cds-proxy-expired',
        allowlist: [],
        expiresAt: '2026-07-15T00:00:00Z',
      });
      const active = service.getActiveExternalAccessProxyContainerNames('2026-07-15T01:00:00Z');
      expect(active.has('cds-proxy-expired')).toBe(false);
    });
  });
});
