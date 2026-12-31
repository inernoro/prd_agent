/**
 * ForwarderRoutePublisher 契约测试 (B'.2-forwarder MVP, 2026-05-08)
 *
 * 对应 doc/report.cds.forwarder-success.md
 * 验证:
 *   1. running 分支 → 路由记录(host = preview slug + 别名)
 *   2. building / starting 分支有端口时仍保留 preview host 路由
 *   3. 同样输入再发布一次不重复写盘(节省 IO + 减少 fs.watch 风暴)
 *   4. 原子写:tmp + rename(读到永远是完整 JSON)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StateService } from '../../src/services/state.js';
import { ForwarderRoutePublisher, dnsSafeProfile } from '../../src/services/forwarder-route-publisher.js';
import { projectBranchPublishedHosts } from '../../src/services/preview-entrypoints.js';
import { computePreviewSlug } from '../../src/services/preview-slug.js';
import { resolveRoute } from '../../src/forwarder/route-resolver.js';
import type { RouteRecord } from '../../src/forwarder/types.js';

import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
let tmpDir: string;
let stateFile: string;
let outFile: string;
let state: StateService;
let publisher: ForwarderRoutePublisher | null = null;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-fwd-pub-'));
  stateFile = path.join(tmpDir, 'state.json');
  outFile = path.join(tmpDir, 'forwarder-routes.json');
  state = new StateService(stateFile);
});

afterEach(async () => {
  await flushAllJsonStateStores();
  publisher?.stop();
  publisher = null;
  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function ensureProject(id: string, slug: string) {
  state.addProject({
    id,
    slug,
    name: slug,
    createdAt: new Date().toISOString(),
  } as Parameters<typeof state.addProject>[0]);
}

function addRunningBranch(opts: {
  projectId: string;
  branch: string;
  hostPort: number;
  aliases?: string[];
  /** profile id,默认 'web'(命中 default profile 启发式) */
  profileId?: string;
}) {
  const profileId = opts.profileId ?? 'web';
  state.addBranch({
    id: `${opts.projectId}-${opts.branch}`,
    projectId: opts.projectId,
    branch: opts.branch,
    worktreePath: path.join(tmpDir, opts.branch),
    services: {
      [profileId]: {
        profileId,
        containerName: `c-${opts.branch}`,
        hostPort: opts.hostPort,
        status: 'running',
      },
    },
    status: 'running',
    createdAt: new Date().toISOString(),
    subdomainAliases: opts.aliases,
  } as Parameters<typeof state.addBranch>[0]);
}

function addMultiProfileBranch(opts: {
  projectId: string;
  branch: string;
  services: Record<string, number>;
}) {
  const services: Record<string, { profileId: string; containerName: string; hostPort: number; status: string }> = {};
  for (const [profileId, hostPort] of Object.entries(opts.services)) {
    services[profileId] = {
      profileId,
      containerName: `c-${opts.branch}-${profileId}`,
      hostPort,
      status: 'running',
    };
  }
  state.addBranch({
    id: `${opts.projectId}-${opts.branch}`,
    projectId: opts.projectId,
    branch: opts.branch,
    worktreePath: path.join(tmpDir, opts.branch),
    services,
    status: 'running',
    createdAt: new Date().toISOString(),
  } as Parameters<typeof state.addBranch>[0]);
}

describe('ForwarderRoutePublisher', () => {
  it('合并后新旧项目入口在替换构建期间继续指向已确认的运行容器', () => {
    ensureProject('p1', 'old-project');
    addRunningBranch({ projectId: 'p1', branch: 'main', hostPort: 41200 });
    state.addBuildProfile({ id: 'web', name: 'web', projectId: 'p1', pathPrefixes: ['/'] } as Parameters<typeof state.addBuildProfile>[0]);
    state.updateProject('p1', { slug: 'short-project' });
    const branch = state.getBranch('p1-main')!;
    branch.status = 'building';
    branch.services.web.status = 'building';
    branch.services.web.servingRuntime = { containerName: 'confirmed-web', hostPort: 41200 };
    branch.services.web.hostPort = 41300;
    publisher = new ForwarderRoutePublisher({ state, outputPath: outFile, rootDomains: ['miduo.org'] });
    publisher.publishNow();
    const routes: RouteRecord[] = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    for (const slug of ['old-project', 'short-project']) {
      const route = resolveRoute(routes, `${computePreviewSlug('main', slug)}.miduo.org`, '/');
      expect(route?.upstreamPort).toBe(41200);
      expect(route?.healthState).toBe('running');
    }
  });

  it('共享入口枚举覆盖实际新旧复制集成员路由，沿用DNS编码与可路由成员判据', () => {
    ensureProject('p1', 'old-project');
    state.addBuildProfile({ id: 'api_v2', projectId: 'p1', name: 'API', dockerImage: 'nginx:alpine', workDir: '.', containerPort: 80 });
    addRunningBranch({ projectId: 'p1', branch: 'feature/demo', hostPort: 41200, profileId: 'api_v2' });
    const entry = state.getBranch('p1-feature/demo')!;
    entry.replicaSets = { api_v2: { profileId: 'api_v2', enabled: true, primaryWeight: 100,
      members: [{ id: 'res-1', status: 'running', hostPort: 41201, weight: 100 }, { id: 'res-2', status: 'stopped', hostPort: 41202, weight: 100 }],
    } } as typeof entry.replicaSets;
    state.updateProject('p1', { slug: 'new-project' });
    publisher = new ForwarderRoutePublisher({ state, outputPath: outFile, rootDomains: ['preview.test'] });
    publisher.publishNow();
    const routes = JSON.parse(fs.readFileSync(outFile, 'utf8')) as RouteRecord[];
    const enumerated = projectBranchPublishedHosts(entry, state.getProject('p1'), state.getEffectiveProfilesForBranch(entry), ['preview.test']);
    for (const slug of ['old-project', 'new-project']) {
      const label = `${computePreviewSlug(entry.branch, slug)}-${dnsSafeProfile('api_v2')}-res-1`;
      const host = `${label}.preview.test`;
      expect(enumerated).toContain(host);
      expect(routes.some(route => route.host === host && route.upstreamPort === 41201)).toBe(true);
      expect(enumerated.some(value => value.endsWith('-res-2.preview.test'))).toBe(false);
    }
    entry.replicaSets!.api_v2.enabled = false;
    expect(projectBranchPublishedHosts(entry, state.getProject('p1'), state.getEffectiveProfilesForBranch(entry), ['preview.test']).some(host => host.endsWith('-res-1.preview.test'))).toBe(false);
  });
  it.each(['main', 'codex/combo-gift-admin', 'feature/orders/v2', 'release/2026.10'])(
    '项目改 slug 后 %s 分支的新旧入口、API 和命名服务仍指向同一资源', (branch) => {
      ensureProject('p1', 'old-project');
      addMultiProfileBranch({ projectId: 'p1', branch, services: { admin: 41200, api: 41201, 'llmgw-web': 41202 } });
      state.addBuildProfile({ id: 'admin', name: 'admin', projectId: 'p1', pathPrefixes: ['/'] } as Parameters<typeof state.addBuildProfile>[0]);
      state.addBuildProfile({ id: 'api', name: 'api', projectId: 'p1', pathPrefixes: ['/api/'] } as Parameters<typeof state.addBuildProfile>[0]);
      state.addBuildProfile({ id: 'llmgw-web', name: 'gateway', projectId: 'p1', subdomain: 'llmgw' } as Parameters<typeof state.addBuildProfile>[0]);
      state.updateProject('p1', { slug: 'short-project' });
      publisher = new ForwarderRoutePublisher({ state, outputPath: outFile, rootDomains: ['miduo.org'] });
      publisher.publishNow();
      const routes: RouteRecord[] = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      expect(new Set(routes.map(route => route._id)).size).toBe(routes.length);
      for (const slug of ['old-project', 'short-project']) {
        const host = `${computePreviewSlug(branch, slug)}.miduo.org`;
        expect(resolveRoute(routes, host, '/')?.upstreamPort).toBe(41200);
        expect(resolveRoute(routes, host, '/api/orders')?.upstreamPort).toBe(41201);
        expect(resolveRoute(routes, `${computePreviewSlug(branch, slug)}-llmgw.miduo.org`, '/')?.upstreamPort).toBe(41202);
        expect(resolveRoute(routes, host, '/')?.branchId).toBe(`p1-${branch}`);
      }
      expect(publisher.publishNow()).toBe(false);
    },
  );
  it('单 profile 分支生成 1 条默认路由(无 pathPrefix → 接所有路径)', () => {
    ensureProject('demo', 'demo');
    addRunningBranch({ projectId: 'demo', branch: 'main', hostPort: 41000, profileId: 'web' });

    publisher = new ForwarderRoutePublisher({
      state,
      outputPath: outFile,
      rootDomains: ['miduo.org'],
    });
    const wrote = publisher.publishNow();
    expect(wrote).toBe(true);
    expect(fs.existsSync(outFile)).toBe(true);

    const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    expect(Array.isArray(data)).toBe(true);
    expect(data).toHaveLength(1);
    const expectedHost = `${computePreviewSlug('main', 'demo')}.miduo.org`;
    expect(data[0].host).toBe(expectedHost);
    expect(data[0].upstreamPort).toBe(41000);
    expect(data[0].upstreamHost).toBe('127.0.0.1');
    expect(data[0].weight).toBe(100);
    expect(data[0].pathPrefix).toBeUndefined();
  });

  it('多 profile (admin + api) → /api/* 走 api,默认走 admin(对齐 master detectProfileFromRequest)', () => {
    ensureProject('demo', 'demo');
    addMultiProfileBranch({
      projectId: 'demo',
      branch: 'main',
      services: { admin: 41100, api: 41101 },
    });

    publisher = new ForwarderRoutePublisher({
      state,
      outputPath: outFile,
      rootDomains: ['miduo.org'],
    });
    publisher.publishNow();
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    const expectedHost = `${computePreviewSlug('main', 'demo')}.miduo.org`;

    // 应该有 2 条:/api/* → api,默认 → admin
    expect(data).toHaveLength(2);
    const apiRoute = data.find((r: { pathPrefix?: string }) => r.pathPrefix === '/api/');
    expect(apiRoute).toBeDefined();
    expect(apiRoute.host).toBe(expectedHost);
    expect(apiRoute.upstreamPort).toBe(41101);

    const defaultRoute = data.find((r: { pathPrefix?: string }) => !r.pathPrefix);
    expect(defaultRoute).toBeDefined();
    expect(defaultRoute.host).toBe(expectedHost);
    expect(defaultRoute.upstreamPort).toBe(41100);
  });

  it('BuildProfile.pathPrefixes 配置驱动 → 显式 prefix 优先于 convention', () => {
    ensureProject('demo', 'demo');
    addMultiProfileBranch({
      projectId: 'demo',
      branch: 'main',
      services: { admin: 41100, api: 41101 },
    });
    state.addBuildProfile({
      id: 'api',
      name: 'api',
      pathPrefixes: ['/v2/'],
    } as Parameters<typeof state.addBuildProfile>[0]);

    publisher = new ForwarderRoutePublisher({
      state,
      outputPath: outFile,
      rootDomains: ['miduo.org'],
    });
    publisher.publishNow();
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));

    const v2Route = data.find((r: { pathPrefix?: string }) => r.pathPrefix === '/v2/');
    expect(v2Route).toBeDefined();
    expect(v2Route.upstreamPort).toBe(41101);

    // /api/* convention 仍生效(BuildProfile 没显式配 /api/,只配了 /v2/)
    const apiRoute = data.find((r: { pathPrefix?: string }) => r.pathPrefix === '/api/');
    expect(apiRoute).toBeDefined();
    expect(apiRoute.upstreamPort).toBe(41101);

    const defaultRoute = data.find((r: { pathPrefix?: string }) => !r.pathPrefix);
    expect(defaultRoute.upstreamPort).toBe(41100);
  });

  it('分支级额外服务的 pathPrefixes 也发布到 forwarder（Codex P2「Publish extra-service path prefixes to the forwarder」）', () => {
    ensureProject('demo', 'demo');
    // 分支有一个项目 web 服务 + 一个分支级额外服务 extra-api（仅存在于 branch.extraProfiles，不是项目 profile）。
    addMultiProfileBranch({
      projectId: 'demo',
      branch: 'main',
      services: { web: 41200, 'extra-api': 41201 },
    });
    state.addBuildProfile({ id: 'web', name: 'web', projectId: 'demo' } as Parameters<typeof state.addBuildProfile>[0]);
    // extra-api 只在分支额外服务里声明 pathPrefixes ['/api/']，不进项目 profiles。
    state.setBranchExtraProfiles('demo-main', [
      { id: 'extra-api', name: 'extra-api', dockerImage: 'nginx:alpine', workDir: '', command: '', containerPort: 8080, projectId: 'demo', pathPrefixes: ['/api/'] } as any,
    ]);

    publisher = new ForwarderRoutePublisher({ state, outputPath: outFile, rootDomains: ['miduo.org'] });
    publisher.publishNow();
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));

    // /api/* 必须路由到额外服务端口（此前因只取项目 profiles，分支级 prefix 发不出来）。
    const apiRoute = data.find((r: { pathPrefix?: string }) => r.pathPrefix === '/api/');
    expect(apiRoute).toBeDefined();
    expect(apiRoute.upstreamPort).toBe(41201);
  });

  it('声明 subdomain 的服务获得命名 host 路由 `<slug>-<sub>.<root>`（根路径直达容器，无 pathPrefix）', () => {
    ensureProject('demo', 'demo');
    // web 主应用 + 分支级额外服务 llmgw（声明 subdomain=llmgw）。
    addMultiProfileBranch({
      projectId: 'demo',
      branch: 'main',
      services: { web: 41400, llmgw: 41401 },
    });
    state.addBuildProfile({ id: 'web', name: 'web', projectId: 'demo' } as Parameters<typeof state.addBuildProfile>[0]);
    state.setBranchExtraProfiles('demo-main', [
      { id: 'llmgw', name: 'llmgw', dockerImage: 'nginx:alpine', workDir: '', command: '', containerPort: 8091, projectId: 'demo', subdomain: 'llmgw' } as any,
    ]);

    publisher = new ForwarderRoutePublisher({ state, outputPath: outFile, rootDomains: ['miduo.org'] });
    publisher.publishNow();
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));

    const slug = computePreviewSlug('main', 'demo');
    // 命名 host：单标签 `<slug>-llmgw.miduo.org` → llmgw 容器端口，根路径（无 pathPrefix）。
    const namedRoute = data.find((r: { host?: string }) => r.host === `${slug}-llmgw.miduo.org`);
    expect(namedRoute).toBeDefined();
    expect(namedRoute.upstreamPort).toBe(41401);
    expect(namedRoute.pathPrefix).toBeUndefined();
    // 主应用域名路由仍在（命名 host 是「额外」的，不取代默认入口）。
    const mainDefault = data.find(
      (r: { host?: string; pathPrefix?: string }) => r.host === `${slug}.miduo.org` && !r.pathPrefix,
    );
    expect(mainDefault).toBeDefined();
    expect(mainDefault.upstreamPort).toBe(41400);
  });

  it('另一个网站的独立域名带上网站标记，主站和没声明入口的服务不带', () => {
    ensureProject('demo', 'demo');
    addMultiProfileBranch({ projectId: 'demo', branch: 'main', services: { web: 41400, llmgw: 41401, api: 41402 } });
    const add = (p: object) => state.addBuildProfile({ projectId: 'demo', ...p } as Parameters<typeof state.addBuildProfile>[0]);
    add({ id: 'web', name: 'web', pathPrefixes: ['/'], webEntry: { name: '主站', path: '/' } });
    add({ id: 'llmgw', name: 'llmgw', subdomain: 'llmgw', webEntry: { name: '网关', path: '/' } });
    add({ id: 'api', name: 'api', subdomain: 'api' });
    publisher = new ForwarderRoutePublisher({ state, outputPath: outFile, rootDomains: ['miduo.org'] });
    publisher.publishNow();
    const slug = computePreviewSlug('main', 'demo');
    const site = Object.fromEntries(JSON.parse(fs.readFileSync(outFile, 'utf8')).map((r: { host: string; site?: string }) => [r.host, r.site]));
    expect(site[`${slug}-llmgw.miduo.org`]).toBe('llmgw');
    expect(site[`${slug}-api.miduo.org`]).toBeUndefined();
    expect(site[`${slug}.miduo.org`]).toBeUndefined();
  });

  it('历史别名可用时静默发布，被另一个 profile 占走时才告警且只告警一次（Codex P2）', () => {
    ensureProject('demo', 'demo');
    addMultiProfileBranch({
      projectId: 'demo',
      branch: 'main',
      services: { web: 41500, llmgw: 41501 },
    });
    state.addBuildProfile({ id: 'web', name: 'web', projectId: 'demo' } as Parameters<typeof state.addBuildProfile>[0]);
    state.setBranchExtraProfiles('demo-main', [
      { id: 'llmgw', name: 'llmgw', dockerImage: 'nginx:alpine', workDir: '', command: '', containerPort: 8091, projectId: 'demo', subdomain: 'llmgw' } as any,
    ]);

    const warnings: string[] = [];
    publisher = new ForwarderRoutePublisher({
      state, outputPath: outFile, rootDomains: ['miduo.org'],
      logger: { warn: (m: string) => { warnings.push(m); } } as never,
    });
    // 只有一个 profile 声明 llmgw，别名 `<slug>-llmgw-web` 没人占 —— 必须发出来且**不告警**。
    // 此前判断整个反了：可用的那支照常告警（每 2 秒刷一次日志），真被占的那支反而静默。
    publisher.publishNow();
    publisher.publishNow();
    const slug = computePreviewSlug('main', 'demo');
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    expect(data.find((r: { host?: string }) => r.host === `${slug}-llmgw-web.miduo.org`)).toBeDefined();
    expect(warnings.filter((w) => w.includes('历史别名'))).toHaveLength(0);
  });

  it('另一个 profile 显式声明了历史别名时：显式声明胜出，且重复发布只告警一次（Codex P2）', () => {
    ensureProject('demo', 'demo');
    addMultiProfileBranch({
      projectId: 'demo',
      branch: 'main',
      services: { web: 41600, llmgw: 41601, 'llmgw-legacy': 41602 },
    });
    state.addBuildProfile({ id: 'web', name: 'web', projectId: 'demo' } as Parameters<typeof state.addBuildProfile>[0]);
    state.setBranchExtraProfiles('demo-main', [
      { id: 'llmgw', name: 'llmgw', dockerImage: 'nginx:alpine', workDir: '', command: '', containerPort: 8091, projectId: 'demo', subdomain: 'llmgw' } as any,
      { id: 'llmgw-legacy', name: 'llmgw-legacy', dockerImage: 'nginx:alpine', workDir: '', command: '', containerPort: 8092, projectId: 'demo', subdomain: 'llmgw-web' } as any,
    ]);

    const warnings: string[] = [];
    publisher = new ForwarderRoutePublisher({
      state, outputPath: outFile, rootDomains: ['miduo.org'],
      logger: { warn: (m: string) => { warnings.push(m); } } as never,
    });
    publisher.publishNow();
    publisher.publishNow();
    publisher.publishNow();

    const slug = computePreviewSlug('main', 'demo');
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    const aliasRoutes = data.filter((r: { host?: string }) => r.host === `${slug}-llmgw-web.miduo.org`);
    // 同一个 host 只许有一条路由，且必须归显式声明它的那个 profile。
    expect(aliasRoutes).toHaveLength(1);
    expect(aliasRoutes[0].upstreamPort).toBe(41602);
    // 告警必须发生（真冲突），但 buildRoutes 每 2 秒重跑，不能每轮都刷。
    expect(warnings.filter((w) => w.includes('历史别名'))).toHaveLength(1);
  });

  it('兼容别名 host 已被别的分支保存为子域别名时跳过（存量别名/反序都拦得住，Codex P1）', () => {
    ensureProject('demo', 'demo');
    // A 分支：声明 llmgw，会展开出兼容别名 `<slugA>-llmgw-web`。
    addMultiProfileBranch({ projectId: 'demo', branch: 'main', services: { web: 41700, llmgw: 41701 } });
    state.addBuildProfile({ id: 'web', name: 'web', projectId: 'demo' } as Parameters<typeof state.addBuildProfile>[0]);
    state.setBranchExtraProfiles('demo-main', [
      { id: 'llmgw', name: 'llmgw', dockerImage: 'nginx:alpine', workDir: '', command: '', containerPort: 8091, projectId: 'demo', subdomain: 'llmgw' } as any,
    ]);
    // B 分支：**早于本次改名**就把 `<slugA>-llmgw-web` 存成了自己的子域别名。
    // 保存期的撞名检查管不到这种存量数据，只有发布器能拦。
    addMultiProfileBranch({ projectId: 'demo', branch: 'other', services: { web: 41800 } });
    const slugA = computePreviewSlug('main', 'demo');
    state.setBranchSubdomainAliases('demo-other', [`${slugA}-llmgw-web`]);

    const warnings: string[] = [];
    publisher = new ForwarderRoutePublisher({
      state, outputPath: outFile, rootDomains: ['miduo.org'],
      logger: { warn: (m: string) => { warnings.push(m); } } as never,
    });
    publisher.publishNow();
    publisher.publishNow();
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));

    // 同一个 host 只许有一条路由，且必须归已保存别名的那个分支（41800），
    // 不能被 A 的兼容别名再插一条指向 41701。
    const hosts = data.filter((r: { host?: string }) => r.host === `${slugA}-llmgw-web.miduo.org`);
    expect(hosts).toHaveLength(1);
    expect(hosts[0].upstreamPort).toBe(41800);
    // 规范名不受影响，照常发布。
    expect(data.find((r: { host?: string }) => r.host === `${slugA}-llmgw.miduo.org`)?.upstreamPort).toBe(41701);
    // 告警必须有，且每 2 秒重跑不刷屏。
    expect(warnings.filter((w) => w.includes('跳过该命名路由'))).toHaveLength(1);
  });

  it('规范服务 host 也要查已保存别名：撞上则跳过，不能只在别名那一趟查（Codex P1）', () => {
    ensureProject('demo', 'demo');
    addMultiProfileBranch({ projectId: 'demo', branch: 'main', services: { web: 41900, llmgw: 41901 } });
    state.addBuildProfile({ id: 'web', name: 'web', projectId: 'demo' } as Parameters<typeof state.addBuildProfile>[0]);
    state.setBranchExtraProfiles('demo-main', [
      { id: 'llmgw', name: 'llmgw', dockerImage: 'nginx:alpine', workDir: '', command: '', containerPort: 8091, projectId: 'demo', subdomain: 'llmgw' } as any,
    ]);
    // B 分支早于改名就把 A 的**规范** host 标签存成了自己的别名。
    addMultiProfileBranch({ projectId: 'demo', branch: 'other', services: { web: 42000 } });
    const slugA = computePreviewSlug('main', 'demo');
    state.setBranchSubdomainAliases('demo-other', [`${slugA}-llmgw`]);

    const warnings: string[] = [];
    publisher = new ForwarderRoutePublisher({
      state, outputPath: outFile, rootDomains: ['miduo.org'],
      logger: { warn: (m: string) => { warnings.push(m); } } as never,
    });
    publisher.publishNow();
    publisher.publishNow();
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));

    // 该 host 只有一条路由，归已保存别名的分支（42000）——A 的规范服务入口让路。
    const hosts = data.filter((r: { host?: string }) => r.host === `${slugA}-llmgw.miduo.org`);
    expect(hosts).toHaveLength(1);
    expect(hosts[0].upstreamPort).toBe(42000);
    // 兼容别名 host 没被占，照常发布（指向 A 的 llmgw 容器）。
    expect(data.find((r: { host?: string }) => r.host === `${slugA}-llmgw-web.miduo.org`)?.upstreamPort).toBe(41901);
    expect(warnings.filter((w) => w.includes('跳过该命名路由'))).toHaveLength(1);
  });

  it('自定义域名占走的 host 同样让路（别名判定按标签，自定义域名是整条 host，Codex P1）', () => {
    ensureProject('demo', 'demo');
    addMultiProfileBranch({ projectId: 'demo', branch: 'main', services: { web: 42100, llmgw: 42101 } });
    state.addBuildProfile({ id: 'web', name: 'web', projectId: 'demo' } as Parameters<typeof state.addBuildProfile>[0]);
    state.setBranchExtraProfiles('demo-main', [
      { id: 'llmgw', name: 'llmgw', dockerImage: 'nginx:alpine', workDir: '', command: '', containerPort: 8091, projectId: 'demo', subdomain: 'llmgw' } as any,
    ]);
    // B 分支把 A 的规范 host 整条存成了**自定义域名**（不是子域别名）——
    // 只按标签判的实现会漏掉它，而它那条路由在 buildRoutes 里更早就发出去了。
    addMultiProfileBranch({ projectId: 'demo', branch: 'other', services: { web: 42200 } });
    const slugA = computePreviewSlug('main', 'demo');
    state.setBranchCustomDomains('demo-other', [`${slugA}-llmgw.miduo.org`]);

    const warnings: string[] = [];
    publisher = new ForwarderRoutePublisher({
      state, outputPath: outFile, rootDomains: ['miduo.org'],
      logger: { warn: (m: string) => { warnings.push(m); } } as never,
    });
    publisher.publishNow();
    publisher.publishNow();
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));

    const hosts = data.filter((r: { host?: string }) => r.host === `${slugA}-llmgw.miduo.org`);
    expect(hosts).toHaveLength(1);
    expect(hosts[0].upstreamPort).toBe(42200);
    // 兼容别名 host 没被占，照常发布。
    expect(data.find((r: { host?: string }) => r.host === `${slugA}-llmgw-web.miduo.org`)?.upstreamPort).toBe(42101);
    expect(warnings.filter((w) => w.includes('跳过该命名路由'))).toHaveLength(1);
  });

  it('命名 host 第一 DNS 标签超 63 octet 时跳过该路由（Codex P2「Guard named hosts against overlong DNS labels」），主域名路径访问不受影响', () => {
    ensureProject('demo', 'demo');
    // 构造长分支名：无 `/` → previewSlug = `<branch>-demo`。branch 取 55 字 → slug = 60 字，
    // 命名标签 `<slug>-llmgw` = 60 + 6 = 66 > 63 octet → 必须被守卫跳过。
    const longBranch = 'b'.repeat(55);
    const slug = computePreviewSlug(longBranch, 'demo');
    expect(slug.length).toBe(60);
    expect(`${slug}-llmgw`.length).toBe(66);

    addMultiProfileBranch({
      projectId: 'demo',
      branch: longBranch,
      services: { web: 41500, llmgw: 41501 },
    });
    state.addBuildProfile({ id: 'web', name: 'web', projectId: 'demo' } as Parameters<typeof state.addBuildProfile>[0]);
    state.setBranchExtraProfiles(`demo-${longBranch}`, [
      { id: 'llmgw', name: 'llmgw', dockerImage: 'nginx:alpine', workDir: '', command: '', containerPort: 8091, projectId: 'demo', subdomain: 'llmgw' } as any,
    ]);

    publisher = new ForwarderRoutePublisher({ state, outputPath: outFile, rootDomains: ['miduo.org'] });
    publisher.publishNow();
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));

    // 命名 host 超长 → 不发布（避免无法解析 / 通配证书不覆盖的静默失效路由）。
    const namedRoute = data.find((r: { host?: string }) => r.host === `${slug}-llmgw.miduo.org`);
    expect(namedRoute).toBeUndefined();
    // 主应用域名默认路由仍在（第一标签 = 60 字 slug ≤ 63，合法）→ 该服务退回路径访问可达。
    const mainDefault = data.find(
      (r: { host?: string; pathPrefix?: string }) => r.host === `${slug}.miduo.org` && !r.pathPrefix,
    );
    expect(mainDefault).toBeDefined();
    expect(mainDefault.upstreamPort).toBe(41500);
  });

  it('命名 host 第一 DNS 标签恰好 ≤63 octet 时正常发布（守卫边界：63 通过、64 跳过）', () => {
    ensureProject('demo', 'demo');
    // slug 取 57 字 → `<slug>-llmgw` = 57 + 6 = 63（恰好上限）→ 应发布。
    const branch57 = 'c'.repeat(52); // 52 + '-demo'(5) = 57
    const slug = computePreviewSlug(branch57, 'demo');
    expect(slug.length).toBe(57);
    expect(`${slug}-llmgw`.length).toBe(63);

    addMultiProfileBranch({
      projectId: 'demo',
      branch: branch57,
      services: { web: 41600, llmgw: 41601 },
    });
    state.addBuildProfile({ id: 'web', name: 'web', projectId: 'demo' } as Parameters<typeof state.addBuildProfile>[0]);
    state.setBranchExtraProfiles(`demo-${branch57}`, [
      { id: 'llmgw', name: 'llmgw', dockerImage: 'nginx:alpine', workDir: '', command: '', containerPort: 8091, projectId: 'demo', subdomain: 'llmgw' } as any,
    ]);

    publisher = new ForwarderRoutePublisher({ state, outputPath: outFile, rootDomains: ['miduo.org'] });
    publisher.publishNow();
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));

    const namedRoute = data.find((r: { host?: string }) => r.host === `${slug}-llmgw.miduo.org`);
    expect(namedRoute).toBeDefined();
    expect(namedRoute.upstreamPort).toBe(41601);
  });

  it('profileOverrides 配的 pathPrefixes 也发布到 forwarder（Codex P2「Resolve overrides before routing」mirror）', () => {
    ensureProject('demo', 'demo');
    addMultiProfileBranch({
      projectId: 'demo',
      branch: 'main',
      services: { web: 41300, 'extra-api': 41301 },
    });
    state.addBuildProfile({ id: 'web', name: 'web', projectId: 'demo' } as Parameters<typeof state.addBuildProfile>[0]);
    // extra-api declares NO pathPrefixes itself; the prefix is supplied via a profile override (only
    // resolveEffectiveProfile merges it, not getEffectiveProfilesForBranch).
    state.setBranchExtraProfiles('demo-main', [
      { id: 'extra-api', name: 'extra-api', dockerImage: 'nginx:alpine', workDir: '', command: '', containerPort: 8080, projectId: 'demo' } as any,
    ]);
    state.setBranchProfileOverride('demo-main', 'extra-api', { pathPrefixes: ['/api/'] } as any);

    publisher = new ForwarderRoutePublisher({ state, outputPath: outFile, rootDomains: ['miduo.org'] });
    publisher.publishNow();
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));

    const apiRoute = data.find((r: { pathPrefix?: string }) => r.pathPrefix === '/api/');
    expect(apiRoute).toBeDefined();
    expect(apiRoute.upstreamPort).toBe(41301);
  });

  it('subdomainAliases 每个生成额外路由记录', () => {
    ensureProject('demo', 'demo');
    addRunningBranch({
      projectId: 'demo',
      branch: 'main',
      hostPort: 41000,
      aliases: ['api', 'admin'],
    });

    publisher = new ForwarderRoutePublisher({
      state,
      outputPath: outFile,
      rootDomains: ['miduo.org'],
    });
    publisher.publishNow();
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    const hosts = data.map((r: { host: string }) => r.host).sort();
    expect(hosts).toContain('admin.miduo.org');
    expect(hosts).toContain('api.miduo.org');
    expect(hosts).toContain(`${computePreviewSlug('main', 'demo')}.miduo.org`);
    expect(data).toHaveLength(3);
  });

  it('customDomains 生成完整 Host 精确路由，不拼接 rootDomains', () => {
    ensureProject('demo', 'demo');
    state.addBranch({
      id: 'demo-main',
      projectId: 'demo',
      branch: 'main',
      worktreePath: path.join(tmpDir, 'main'),
      services: {
        web: {
          profileId: 'web',
          containerName: 'c-main',
          hostPort: 41000,
          status: 'running',
        },
      },
      status: 'running',
      createdAt: new Date().toISOString(),
      customDomains: ['app.example.com', 'www.example.com'],
    } as Parameters<typeof state.addBranch>[0]);

    publisher = new ForwarderRoutePublisher({
      state,
      outputPath: outFile,
      rootDomains: ['miduo.org'],
    });
    publisher.publishNow();
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    const hosts = data.map((r: { host: string }) => r.host).sort();

    expect(hosts).toContain('app.example.com');
    expect(hosts).toContain('www.example.com');
    expect(hosts).toContain(`${computePreviewSlug('main', 'demo')}.miduo.org`);
    expect(hosts).not.toContain('app.example.com.miduo.org');
  });

  it('building / starting 分支有端口时仍发布路由，避免 preview host 消失', () => {
    ensureProject('demo', 'demo');
    state.addBranch({
      id: 'demo-feat',
      projectId: 'demo',
      branch: 'feat',
      worktreePath: path.join(tmpDir, 'feat'),
      services: {
        web: { profileId: 'web', containerName: 'c-feat', hostPort: 41001, status: 'starting' },
      },
      status: 'building',
      createdAt: new Date().toISOString(),
    } as Parameters<typeof state.addBranch>[0]);

    publisher = new ForwarderRoutePublisher({
      state,
      outputPath: outFile,
      rootDomains: ['miduo.org'],
    });
    publisher.publishNow();
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    expect(data).toHaveLength(1);
    expect(data[0].host).toBe(`${computePreviewSlug('feat', 'demo')}.miduo.org`);
    expect(data[0].upstreamPort).toBe(41001);
    expect(data[0].healthState).toBe('unknown');
  });

  it('error / stopped 分支没有可路由服务时仍跳过', () => {
    ensureProject('demo', 'demo');
    state.addBranch({
      id: 'demo-error',
      projectId: 'demo',
      branch: 'error',
      worktreePath: path.join(tmpDir, 'error'),
      services: {
        web: { profileId: 'web', containerName: 'c-error', hostPort: 41001, status: 'error' },
      },
      status: 'error',
      createdAt: new Date().toISOString(),
    } as Parameters<typeof state.addBranch>[0]);
    state.addBranch({
      id: 'demo-stopped',
      projectId: 'demo',
      branch: 'stopped',
      worktreePath: path.join(tmpDir, 'stopped'),
      services: {
        web: { profileId: 'web', containerName: 'c-stopped', hostPort: 41002, status: 'stopped' },
      },
      status: 'idle',
      createdAt: new Date().toISOString(),
    } as Parameters<typeof state.addBranch>[0]);

    publisher = new ForwarderRoutePublisher({
      state,
      outputPath: outFile,
      rootDomains: ['miduo.org'],
    });
    publisher.publishNow();
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    expect(data).toEqual([]);
  });

  it('默认站未运行时默认路由仍指向它并标 healthState 非 running（forwarder 据此转等待页），不落到碰巧在跑的服务', () => {
    ensureProject('demo', 'demo');
    state.addBranch({
      id: 'demo-mixed',
      projectId: 'demo',
      branch: 'mixed',
      worktreePath: path.join(tmpDir, 'mixed'),
      services: {
        admin: { profileId: 'admin', containerName: 'c-mixed-admin', hostPort: 41001, status: 'building' },
        web: { profileId: 'web', containerName: 'c-mixed-web', hostPort: 41002, status: 'running' },
      },
      status: 'building',
      createdAt: new Date().toISOString(),
    } as Parameters<typeof state.addBranch>[0]);

    publisher = new ForwarderRoutePublisher({
      state,
      outputPath: outFile,
      rootDomains: ['miduo.org'],
    });
    publisher.publishNow();
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8')) as RouteRecord[];
    // 默认站按 id 排序后按名兜底是 admin（building）：此前会把默认路由塞给碰巧在跑的 web，
    // 用户打开 / 看到的是另一个应用。现在仍指向 admin，healthState=unknown 让 forwarder 转等待页。
    const defaultRoute = data.find((r) => r.host.startsWith('mixed-demo.') && !r.pathPrefix);
    expect(defaultRoute).toMatchObject({ profileId: 'admin', upstreamPort: 41001, healthState: 'unknown' });
  });

  it('默认站在跑时发默认路由，且与 services 键序无关（同一配置永远同一份路由）', () => {
    ensureProject('demo', 'demo');
    const mk = (id: string, services: Record<string, { profileId: string; containerName: string; hostPort: number; status: string }>) => state.addBranch({
      id, projectId: 'demo', branch: id.replace('demo-', ''), worktreePath: path.join(tmpDir, id), services, status: 'running', createdAt: new Date().toISOString(),
    } as Parameters<typeof state.addBranch>[0]);
    mk('demo-order-a', {
      web: { profileId: 'web', containerName: 'a-web', hostPort: 42002, status: 'running' },
      admin: { profileId: 'admin', containerName: 'a-admin', hostPort: 42001, status: 'running' },
    });
    mk('demo-order-b', {
      admin: { profileId: 'admin', containerName: 'b-admin', hostPort: 42001, status: 'running' },
      web: { profileId: 'web', containerName: 'b-web', hostPort: 42002, status: 'running' },
    });
    publisher = new ForwarderRoutePublisher({ state, outputPath: outFile, rootDomains: ['miduo.org'] });
    publisher.publishNow();
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8')) as Array<{ pathPrefix?: string; host: string; profileId?: string; upstreamPort: number }>;
    const def = (prefix: string) => data.find((r) => r.host.startsWith(prefix) && !r.pathPrefix);
    expect(def('order-a-demo.')).toMatchObject({ profileId: 'admin', upstreamPort: 42001 });
    expect(def('order-b-demo.')).toMatchObject({ profileId: 'admin', upstreamPort: 42001 });
  });

  it.each(['running', 'building', 'starting', 'restarting', 'error', 'stopped'] as const)(
    '显式主入口为 %s 时，主域、API 与独立网关不串页', (status) => {
      ensureProject('demo', 'demo');
      // 网关故意排在主入口前：根路径声明优先于名字和健康状态。
      addMultiProfileBranch({ projectId: 'demo', branch: 'main', services: {
        'llmgw-web': 41202, admin: 41200, api: 41201,
      } });
      state.addBuildProfile({ id: 'admin', name: 'admin', projectId: 'demo', pathPrefixes: ['/'] } as Parameters<typeof state.addBuildProfile>[0]);
      state.addBuildProfile({ id: 'api', name: 'api', projectId: 'demo', pathPrefixes: ['/api/'] } as Parameters<typeof state.addBuildProfile>[0]);
      state.addBuildProfile({ id: 'llmgw-web', name: 'gateway', projectId: 'demo', subdomain: 'llmgw', pathPrefixes: ['/llmgw/'] } as Parameters<typeof state.addBuildProfile>[0]);
      state.getBranch('demo-main')!.services.admin.status = status;
      publisher = new ForwarderRoutePublisher({ state, outputPath: outFile, rootDomains: ['miduo.org'] });
      publisher.publishNow();
      const routes: RouteRecord[] = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      const host = `${computePreviewSlug('main', 'demo')}.miduo.org`;
      for (const requestPath of ['/', '/web-pages']) {
        const route = resolveRoute(routes, host, requestPath);
        if (status === 'error' || status === 'stopped') {
          // 不发布错误服务的旧端口；交给 master 的现有等待/错误页兜底。
          expect(route).toBeNull();
        } else {
          expect(route?.upstreamPort).toBe(41200);
        }
      }
      expect(resolveRoute(routes, host, '/api/users')?.upstreamPort).toBe(41201);
      expect(resolveRoute(routes, `${computePreviewSlug('main', 'demo')}-llmgw.miduo.org`, '/')?.upstreamPort).toBe(41202);
    },
  );

  it('主入口尚无端口时不把主域路由到已就绪的网关', () => {
    ensureProject('demo', 'demo');
    addMultiProfileBranch({ projectId: 'demo', branch: 'main', services: { admin: 0, 'llmgw-web': 41202 } });
    publisher = new ForwarderRoutePublisher({ state, outputPath: outFile, rootDomains: ['miduo.org'] });
    publisher.publishNow();
    const routes: RouteRecord[] = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    expect(resolveRoute(routes, `${computePreviewSlug('main', 'demo')}.miduo.org`, '/web-pages')).toBeNull();
  });

  it('同样输入再发布不重复写盘(unchanged hash 短路)', () => {
    ensureProject('demo', 'demo');
    addRunningBranch({ projectId: 'demo', branch: 'main', hostPort: 41000 });

    publisher = new ForwarderRoutePublisher({
      state,
      outputPath: outFile,
      rootDomains: ['miduo.org'],
    });
    expect(publisher.publishNow()).toBe(true);
    const stat1 = fs.statSync(outFile);

    // 同样状态再发一次,不应改 mtime
    expect(publisher.publishNow()).toBe(false);
    const stat2 = fs.statSync(outFile);
    expect(stat2.mtimeMs).toBe(stat1.mtimeMs);
  });

  it('按域名读取同一批已发布路由只解析一次，返回值不能改变后续登录判定', () => {
    ensureProject('demo', 'demo');
    addMultiProfileBranch({ projectId: 'demo', branch: 'main', services: { api: 42000, web: 43000 } });
    addRunningBranch({ projectId: 'demo', branch: 'other', hostPort: 44000 });
    publisher = new ForwarderRoutePublisher({ state, outputPath: outFile, rootDomains: ['miduo.org'] });
    const host = `${computePreviewSlug('main', 'demo')}.miduo.org`;
    expect(publisher.getPublishedRoutes(host)).toEqual([]);
    expect(publisher.publishNow()).toBe(true);
    const published = publisher.getPublishedRoutes().filter(route => route.host === host);
    expect(published.length).toBeGreaterThan(1);
    const raw = fs.readFileSync(outFile, 'utf8');
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const first = publisher.getPublishedRoutes(host.toUpperCase());
      expect(first).toEqual(published);
      first[0].upstreamPort = 45000;
      first.pop();
      expect(publisher.getPublishedRoutes('missing.miduo.org')).toEqual([]);
      expect(publisher.getPublishedRoutes(host)).toEqual(published);
      expect(parse.mock.calls.filter(([input]) => input === raw)).toHaveLength(1);
    } finally {
      parse.mockRestore();
    }
    state.removeBranch('demo-main');
    expect(publisher.publishNow()).toBe(true);
    expect(publisher.getPublishedRoutes(host)).toEqual([]);
  });

  it('stableSamplesRequired=2 时变更需连续出现两次才写盘,减少中间态 route reload', () => {
    ensureProject('demo', 'demo');
    addRunningBranch({ projectId: 'demo', branch: 'main', hostPort: 41000 });

    publisher = new ForwarderRoutePublisher({
      state,
      outputPath: outFile,
      rootDomains: ['miduo.org'],
      stableSamplesRequired: 2,
    });
    expect(publisher.publishNow()).toBe(true);
    const data1 = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    expect(data1[0].upstreamPort).toBe(41000);
    const host = data1[0].host;
    expect(publisher.getPublishedRoutes(host)[0].upstreamPort).toBe(41000);

    state.removeBranch('demo-main');
    addRunningBranch({ projectId: 'demo', branch: 'main', hostPort: 41001 });

    expect(publisher.publishNow()).toBe(false);
    const pendingData = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    expect(pendingData[0].upstreamPort).toBe(41000);
    expect(publisher.getPublishedRoutes(host)[0].upstreamPort).toBe(41000);

    expect(publisher.publishNow()).toBe(true);
    const data2 = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    expect(data2[0].upstreamPort).toBe(41001);
    expect(publisher.getPublishedRoutes(host)[0].upstreamPort).toBe(41001);
  });

  it('多个根域名 → 每个分支为每个根都生成一条路由', () => {
    ensureProject('demo', 'demo');
    addRunningBranch({ projectId: 'demo', branch: 'main', hostPort: 41000 });

    publisher = new ForwarderRoutePublisher({
      state,
      outputPath: outFile,
      rootDomains: ['miduo.org', 'mycds.net'],
    });
    publisher.publishNow();
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    expect(data).toHaveLength(2);
    const hosts = data.map((r: { host: string }) => r.host).sort();
    expect(hosts).toEqual([
      `${computePreviewSlug('main', 'demo')}.miduo.org`,
      `${computePreviewSlug('main', 'demo')}.mycds.net`,
    ]);
  });

  it('Codex P1 (PR #541): port 41000 → 41001 同 length,必须重新写盘(不能误判 unchanged)', () => {
    ensureProject('demo', 'demo');
    addRunningBranch({ projectId: 'demo', branch: 'main', hostPort: 41000, profileId: 'web' });

    publisher = new ForwarderRoutePublisher({
      state,
      outputPath: outFile,
      rootDomains: ['miduo.org'],
    });
    expect(publisher.publishNow()).toBe(true);
    const data1 = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    expect(data1[0].upstreamPort).toBe(41000);

    // 模拟容器重启后端口换成 41001(同位数)
    state.removeBranch('demo-main');
    addRunningBranch({ projectId: 'demo', branch: 'main', hostPort: 41001, profileId: 'web' });

    expect(publisher.publishNow()).toBe(true); // 必须 true,不能因 length 一样跳过
    const data2 = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    expect(data2[0].upstreamPort).toBe(41001);
  });

  it('Codex P2 (PR #541): 默认 fallback route 必须带 branchName(否则 / 路径 widget 不注入)', () => {
    ensureProject('demo', 'demo');
    addRunningBranch({ projectId: 'demo', branch: 'main', hostPort: 41000, profileId: 'admin' });

    publisher = new ForwarderRoutePublisher({
      state,
      outputPath: outFile,
      rootDomains: ['miduo.org'],
    });
    publisher.publishNow();
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));

    // 单 profile 分支生成 1 条默认 route(无 pathPrefix)
    const defaultRoute = data.find((r: { pathPrefix?: string }) => !r.pathPrefix);
    expect(defaultRoute).toBeDefined();
    expect(defaultRoute.branchId).toBe('demo-main');
    expect(defaultRoute.branchName).toBe('main'); // 关键:必须有 branchName 否则 widget 不注入
  });

  it('Bugbot 第 3 bug (PR #541): 跨时间点 publishNow 仍 dedup,不能因 updatedAt 时间戳让 hash 永远变(否则 fs.watch 风暴)', async () => {
    ensureProject('demo', 'demo');
    addRunningBranch({ projectId: 'demo', branch: 'main', hostPort: 41000, profileId: 'web' });

    publisher = new ForwarderRoutePublisher({
      state,
      outputPath: outFile,
      rootDomains: ['miduo.org'],
    });
    expect(publisher.publishNow()).toBe(true);
    // 模拟生产 2s interval:等一会儿再 publish,实际状态没变
    await new Promise((r) => setTimeout(r, 50));
    expect(publisher.publishNow()).toBe(false); // 必须 false:状态没变 → 不重写盘
    await new Promise((r) => setTimeout(r, 50));
    expect(publisher.publishNow()).toBe(false); // 再过一会儿仍 false
  });

  it("Bugbot (PR #541): pickDefaultProfile 必须严格对齐 master detectProfileFromRequest — ['api', 'reporting'] 默认选 api(profileIds[0]),不是 reporting", () => {
    ensureProject('demo', 'demo');
    addMultiProfileBranch({
      projectId: 'demo',
      branch: 'main',
      services: { api: 41100, reporting: 41101 }, // 没有 web/frontend/admin → master 走 profileIds[0] = api
    });

    publisher = new ForwarderRoutePublisher({
      state,
      outputPath: outFile,
      rootDomains: ['miduo.org'],
    });
    publisher.publishNow();
    const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));

    // 默认 route(无 pathPrefix)应指向 api(profileIds[0]),与 master 一致
    const defaultRoute = data.find((r: { pathPrefix?: string }) => !r.pathPrefix);
    expect(defaultRoute).toBeDefined();
    expect(defaultRoute.upstreamPort).toBe(41100); // api 的端口,不是 reporting

    // /api/ prefix route 也存在(即使 api == default profile,/api/ 显式 prefix 仍写)
    // Cursor Bugbot Medium (PR #541):删了 apiSvc !== defaultProfile guard 后必须断言这条
    const apiRoute = data.find((r: { pathPrefix?: string }) => r.pathPrefix === '/api/');
    expect(apiRoute).toBeDefined();
    expect(apiRoute.upstreamPort).toBe(41100);
  });

  it('rootDomains 为空抛错(配置错误显式失败,不静默)', () => {
    expect(
      () =>
        new ForwarderRoutePublisher({
          state,
          outputPath: outFile,
          rootDomains: [],
        }),
    ).toThrow(/rootDomains required/);
  });
});
