import { probeRequestHeaders } from '../../src/services/probe-marker.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ProxyService } from '../../src/services/proxy.js';
import { StateService } from '../../src/services/state.js';
import type { BranchEntry, ServiceState } from '../../src/types.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';

/**
 * Preview auto-wake scoping guard.
 *
 * The only thing that may be auto-revived on a passive preview visit is a
 * branch the SCHEDULER cooled (idle, lastStopSource='scheduler', containers
 * preserved). Errored / user-stopped / no-service branches, and non-navigation
 * (asset/bot) requests, must NEVER trigger a revive — otherwise broken or
 * intentionally-stopped branches would redeploy on every stray hit.
 */
describe('ProxyService preview auto-wake scoping', () => {
  let stateService: StateService;
  let proxy: ProxyService;

  beforeEach(() => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-autowake-'));
    stateService = new StateService(path.join(tmpDir, 'state.json'));
    stateService.load();
    // Configure a preview domain so requests can route via a preview host —
    // auto-wake only fires on preview hosts (where the waiting poll resolves).
    proxy = new ProxyService(stateService, {
      masterPort: 9900, workerPort: 5500, repoRoot: '/tmp', worktreeBase: '/tmp',
      portStart: 9000, previewDomain: 'preview.example.com', rootDomains: ['preview.example.com'],
    } as never);
    // Upstream resolver present so an eligible HOT branch would proxy normally.
    proxy.setResolveUpstream(() => 'http://127.0.0.1:39999');
  });

  function svc(profileId: string, status: ServiceState['status']): ServiceState {
    return { profileId, containerName: `c-${profileId}`, hostPort: 30000, status } as ServiceState;
  }

  function addBranch(over: Partial<BranchEntry>): BranchEntry {
    const id = StateService.slugify('feat/cooled');
    const entry = {
      id,
      branch: 'feat/cooled',
      projectId: 'default',
      status: 'idle',
      services: { web: svc('web', 'stopped') },
      lastStopSource: 'scheduler',
      ...over,
    } as BranchEntry;
    stateService.addBranch(entry);
    return entry;
  }

  // The branch id is slugify('feat/cooled') = 'feat-cooled', so the preview
  // host `feat-cooled.preview.example.com` resolves to it via the v1 direct
  // lookup in resolveBranchEntry.
  function makeReq(url = '/', headers: Record<string, string> = {}): http.IncomingMessage {
    return { method: 'GET', url, headers: { host: 'feat-cooled.preview.example.com', accept: 'text/html', ...headers } } as unknown as http.IncomingMessage;
  }

  function makeRes(): http.ServerResponse {
    return {
      writeHead: vi.fn(),
      setHeader: vi.fn(),
      write: vi.fn(),
      end: vi.fn(),
      headersSent: false,
    } as unknown as http.ServerResponse;
  }

  it('受信任的 HTML 探测不能唤醒已休眠的预览，正常访问仍可继续', async () => {
    addBranch({});
    const resume = vi.fn(async () => {});
    proxy.setOnReviveCooled(resume);
    await proxy.handleRequest(makeReq('/', probeRequestHeaders()), makeRes());
    // A waiting-page fallback passes the public purpose but no private token.
    await proxy.handleRequest(makeReq('/', { 'x-purpose': 'preview' }), makeRes());
    expect(resume).not.toHaveBeenCalled();
    await proxy.handleRequest(makeReq('/', { 'x-cds-poll': 'true' }), makeRes());
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it('fires revive for a scheduler-cooled idle branch on navigation', async () => {
    addBranch({});
    const revive = vi.fn(async () => {});
    proxy.setOnReviveCooled(revive);

    await proxy.handleRequest(makeReq(), makeRes());

    expect(revive).toHaveBeenCalledTimes(1);
    expect(revive).toHaveBeenCalledWith(StateService.slugify('feat/cooled'));
  });

  it('does NOT fire for a user-stopped idle branch', async () => {
    addBranch({ lastStopSource: 'user' });
    const revive = vi.fn(async () => {});
    proxy.setOnReviveCooled(revive);

    await proxy.handleRequest(makeReq(), makeRes());

    expect(revive).not.toHaveBeenCalled();
  });

  it('does NOT fire for an errored branch', async () => {
    addBranch({ status: 'error', lastStopSource: 'crash' });
    const revive = vi.fn(async () => {});
    proxy.setOnReviveCooled(revive);

    await proxy.handleRequest(makeReq(), makeRes());

    expect(revive).not.toHaveBeenCalled();
  });

  it.each(['embedded', 'master-local'])('wakes a scheduler-cooled local branch on %s', async (executorId) => {
    addBranch({ executorId });
    const revive = vi.fn(async () => {});
    proxy.setOnReviveCooled(revive);
    await proxy.handleRequest(makeReq(), makeRes());
    expect(revive).toHaveBeenCalledTimes(1);
  });

  it('does NOT fire for an executor-owned (remote) branch', async () => {
    // Local docker restart cannot reach off-master containers.
    addBranch({ executorId: 'executor-remote-1' });
    const revive = vi.fn(async () => {});
    proxy.setOnReviveCooled(revive);

    await proxy.handleRequest(makeReq(), makeRes());

    expect(revive).not.toHaveBeenCalled();
  });

  it('does NOT fire for a cooled branch with no built services', async () => {
    addBranch({ services: {} });
    const revive = vi.fn(async () => {});
    proxy.setOnReviveCooled(revive);

    await proxy.handleRequest(makeReq(), makeRes());

    expect(revive).not.toHaveBeenCalled();
  });

  it('does NOT fire for a HEAD request (uptime monitors / link checkers)', async () => {
    // isHtmlNavigationRequest accepts HEAD; the wake path must require GET so a
    // `HEAD /` health check doesn't restart cooled containers.
    addBranch({});
    const revive = vi.fn(async () => {});
    proxy.setOnReviveCooled(revive);
    const req = {
      method: 'HEAD',
      url: '/',
      headers: { host: 'feat-cooled.preview.example.com', accept: 'text/html' },
    } as unknown as http.IncomingMessage;

    await proxy.handleRequest(req, makeRes());

    expect(revive).not.toHaveBeenCalled();
  });

  it('does NOT fire for non-preview-host routing (waiting poll cannot resolve it)', async () => {
    // X-Branch / cookie / routing-rule / default-branch requests hit the same
    // routeToBranch path, but the waiting page poll only resolves branches from
    // a preview host — so auto-wake must stay scoped to preview hosts, else the
    // page would spin forever.
    addBranch({});
    const revive = vi.fn(async () => {});
    proxy.setOnReviveCooled(revive);
    const req = {
      method: 'GET',
      url: '/',
      headers: { 'x-branch': 'feat/cooled', accept: 'text/html' },
    } as unknown as http.IncomingMessage;

    await proxy.handleRequest(req, makeRes());

    expect(revive).not.toHaveBeenCalled();
  });

  it('does NOT fire for a bare GET without an HTML nav signal (health probe / bot)', async () => {
    // isHtmlNavigationRequest treats a missing Accept as HTML; the wake path
    // additionally requires Accept: text/html or Sec-Fetch navigate/document so
    // a bare `GET /` probe can't restart cooled containers.
    addBranch({});
    const revive = vi.fn(async () => {});
    proxy.setOnReviveCooled(revive);
    const req = {
      method: 'GET',
      url: '/',
      headers: { host: 'feat-cooled.preview.example.com' }, // no accept / sec-fetch
    } as unknown as http.IncomingMessage;

    await proxy.handleRequest(req, makeRes());

    expect(revive).not.toHaveBeenCalled();
  });

  it('fires for a GET with only Sec-Fetch navigation metadata (no Accept)', async () => {
    addBranch({});
    const revive = vi.fn(async () => {});
    proxy.setOnReviveCooled(revive);
    const req = {
      method: 'GET',
      url: '/',
      headers: { host: 'feat-cooled.preview.example.com', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
    } as unknown as http.IncomingMessage;

    await proxy.handleRequest(req, makeRes());

    expect(revive).toHaveBeenCalledTimes(1);
  });

  it('does NOT fire for a prefetch / prerender request', async () => {
    // Prefetch/link-preview fetches send Accept: text/html but are not a real
    // visit — they must not restart cooled containers.
    addBranch({});
    const revive = vi.fn(async () => {});
    proxy.setOnReviveCooled(revive);
    for (const prefetchHeaders of [
      { 'sec-purpose': 'prefetch;prerender' },
      { purpose: 'prefetch' },
      { 'x-purpose': 'preview' },
      { 'x-moz': 'prefetch' },
    ]) {
      revive.mockClear();
      const req = {
        method: 'GET',
        url: '/',
        headers: { host: 'feat-cooled.preview.example.com', accept: 'text/html', ...prefetchHeaders },
      } as unknown as http.IncomingMessage;
      await proxy.handleRequest(req, makeRes());
      expect(revive).not.toHaveBeenCalled();
    }
  });

  it('does NOT fire for a static asset request (only top-level navigation)', async () => {
    addBranch({});
    const revive = vi.fn(async () => {});
    proxy.setOnReviveCooled(revive);

    await proxy.handleRequest(makeReq('/assets/app.js'), makeRes());

    expect(revive).not.toHaveBeenCalled();
  });

  it('passes the canonical branch.id (not the v3 preview slug) to the revive callback', async () => {
    // Non-legacy/v3 branch: stored under a canonical id `${projectSlug}-${slug}`,
    // reached via the v3 preview subdomain whose label differs from the id.
    // Regression for the P1 where triggerCooledWake received branchSlug (the
    // preview label) and the callback's getBranch(label) silently missed → no
    // wake, still showing the diagnostic page.
    stateService.addProject({
      id: 'prd-agent', slug: 'prd-agent', name: 'PRD Agent', kind: 'git',
      legacyFlag: false, createdAt: new Date().toISOString(),
    } as never);
    stateService.addBranch({
      id: 'prd-agent-claude-feat-cooled-xyz',
      projectId: 'prd-agent',
      branch: 'claude/feat-cooled-xyz',
      worktreePath: '/tmp/v3cooled',
      services: { admin: svc('admin', 'stopped') },
      status: 'idle',
      lastStopSource: 'scheduler',
      createdAt: new Date().toISOString(),
    } as BranchEntry);
    const previewProxy = new ProxyService(stateService, {
      masterPort: 9900, workerPort: 5500, repoRoot: '/tmp', worktreeBase: '/tmp',
      portStart: 9000, previewDomain: 'preview.example.com', rootDomains: ['preview.example.com'],
    } as never);
    previewProxy.setResolveUpstream(() => 'http://127.0.0.1:9100');
    const revive = vi.fn(async () => {});
    previewProxy.setOnReviveCooled(revive);

    const req = {
      method: 'GET',
      url: '/',
      headers: { host: 'feat-cooled-xyz-claude-prd-agent.preview.example.com', accept: 'text/html' },
      pipe: () => {},
    } as unknown as http.IncomingMessage;
    await previewProxy.handleRequest(req, makeRes());

    expect(revive).toHaveBeenCalledTimes(1);
    // Must be the stored canonical id, NOT the v3 preview label.
    expect(revive).toHaveBeenCalledWith('prd-agent-claude-feat-cooled-xyz');
  });

  it('dedupes concurrent navigation hits into a single revive', async () => {
    addBranch({});
    // Never-resolving promise keeps the slug "in flight" across both calls.
    const revive = vi.fn(() => new Promise<void>(() => {}));
    proxy.setOnReviveCooled(revive);

    await proxy.handleRequest(makeReq(), makeRes());
    await proxy.handleRequest(makeReq(), makeRes());

    expect(revive).toHaveBeenCalledTimes(1);
  });

  it('does nothing when no revive callback is wired (auto-wake disabled)', async () => {
    addBranch({});
    // No setOnReviveCooled — should fall through to the diagnostic page path
    // without throwing.
    await proxy.handleRequest(makeReq(), makeRes());
    expect(true).toBe(true);
  });
});
