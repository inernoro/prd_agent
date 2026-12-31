import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createServer } from 'vite';
import React, { act } from 'react';

test('W4：自动补价探测、MCP 高危拦截二次确认、哈希链完整性横条与意图匹配', async () => {
  const rootDir = fileURLToPath(new URL('../', import.meta.url));
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/quickstart', pretendToBeVisual: true });
  const names = ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'Event', 'MouseEvent', 'KeyboardEvent', 'localStorage', 'sessionStorage'];
  const previous = Object.fromEntries(names.map((n) => [n, globalThis[n]]));
  for (const n of names) if (dom.window[n]) globalThis[n] = dom.window[n];
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const { createRoot } = await import('react-dom/client');
  const routerModule = await import('react-router-dom');
  globalThis.__w4Router = { ...routerModule.default, ...routerModule };

  const state = {
    mcpCalls: [],
    applyCalls: [],
    reverifyCalls: 0,
  };
  globalThis.__w4State = state;

  const server = await createServer({
    root: rootDir,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
    optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { noExternal: ['react-router-dom'] },
    plugins: [{
      name: 'w4-ops-fixture',
      enforce: 'pre',
      resolveId(id) {
        if (id === 'react-router-dom') return '\0w4-router';
        if (id.endsWith('/lib/platformOpsApi') || id === '@/lib/platformOpsApi') return '\0w4-ops-api';
      },
      load(id) {
        if (id === '\0w4-router') {
          return Object.keys(globalThis.__w4Router).filter((n) => n !== 'default').map((n) => `export const ${n}=globalThis.__w4Router.${n};`).join('\n');
        }
        if (id === '\0w4-ops-api') {
          return `
export function formatHashShort(hash) {
  if (!hash) return '—';
  return hash.length <= 12 ? hash : hash.slice(0, 6) + '…' + hash.slice(-4);
}
export function matchMcpIntent(query, tools) {
  const q = String(query || '').toLowerCase();
  if (/撤销/.test(q)) return tools.filter(t => t.name === 'gw_revoke_service_key').map(t => ({ toolName: t.name, title: t.title, reason: '高危拦截测试', args: { keyId: 'k-risk-1' } }));
  if (/费用/.test(q)) return tools.filter(t => t.name === 'gw_get_overview').map(t => ({ toolName: t.name, title: t.title, reason: '排查费用', args: { range: '24h' } }));
  return [];
}
export async function getPricingCollectorStatus() {
  return {
    success: true,
    data: {
      unpricedModelCount: 2,
      cdsRuntime: { configured: true, reachable: true, providers: [{ id: 'codex', implementationStatus: 'planned', selectable: false, reason: '运行时容器未接入' }], summary: 'codex planned', integrationHint: 'hint' },
      channels: [
        { id: 'cds_codex_agent', name: 'CDS 云端 Codex / Agent 调度', status: 'unavailable', available: false, summary: 'codex 状态为 planned（暂不可选）' },
        { id: 'openrouter_public_catalog', name: 'OpenRouter 公开价目源（免密钥）', status: 'ready', available: true, summary: '已缓存 320 个公开模型' },
        { id: 'official_builtin', name: '内置权威官方价目表', status: 'ready', available: true, summary: '覆盖主流厂商' }
      ],
      coveredVendors: ['OpenAI', '火山方舟豆包'],
      checkedAt: '2026-12-31T00:00:00Z'
    }
  };
}
export async function runAutoPricingCollect() {
  return {
    success: true,
    data: {
      scannedCount: 2, matchedCount: 2, unmatchedCount: 0,
      channelUsed: 'openrouter_public_catalog+official_builtin', openRouterStatus: 'ready', openRouterCount: 320, fallbackUsed: false,
      proposals: [
        { modelId: 'm1', modelName: 'gpt-5.4-nano-2026-03-17', platformName: 'OpenAI', isMapModel: false, inputPricePerMillion: 0.08, outputPricePerMillion: 0.5, currency: 'USD', source: 'official_builtin:OpenAI', sourceLabel: 'OpenAI 官方价目表', matchedKey: 'gpt-5.4-nano', matchKind: 'alias', confidence: 0.91, updatedAt: '2026-12' },
        { modelId: 'm2', modelName: 'doubao-seed-2-0-pro', platformName: '火山方舟', isMapModel: false, inputPricePerMillion: 3.2, outputPricePerMillion: 16, currency: 'CNY', source: 'official_builtin:火山方舟豆包', sourceLabel: '火山方舟官方价目表', matchedKey: 'doubao-seed-2.0-pro', matchKind: 'exact', confidence: 1.0, updatedAt: '2026-12' }
      ],
      unmatched: [], collectedAt: '2026-12-31T00:00:00Z'
    }
  };
}
export async function applyAutoPricingProposals(items) {
  globalThis.__w4State.applyCalls.push(items);
  return { success: true, data: { updatedCount: items.length, skippedCount: 0, updatedModelIds: items.map(x => x.modelId), message: '已应用 ' + items.length + ' 条补价' } };
}
export async function getMcpTools() {
  return {
    success: true,
    data: {
      role: 'owner', total: 2, highRiskCount: 1,
      tools: [
        { name: 'gw_get_overview', title: '查看网关总览指标', category: '总览观测', riskLevel: 'read', description: '只读指标', inputSchema: { properties: {} }, guideSteps: ['检查 24h 指标'] },
        { name: 'gw_revoke_service_key', title: '安全撤销接入密钥', category: '密钥与接入', riskLevel: 'high_risk', description: '高危停用', inputSchema: { properties: { keyId: { type: 'string' } }, required: ['keyId'] }, guideSteps: ['核对前缀'] }
      ]
    }
  };
}
export async function executeMcpTool(toolName, args, confirmationToken) {
  globalThis.__w4State.mcpCalls.push({ toolName, args, confirmationToken });
  if (toolName === 'gw_revoke_service_key' && !confirmationToken) {
    return {
      success: true,
      data: {
        status: 'interception_required', toolName, riskLevel: 'high_risk', summary: '已拦截高风险操作',
        interception: {
          status: 'interception_required', riskLevel: 'high_risk', toolName,
          impactSummary: '密钥停用后调用方将立刻收到 401', affectedTargets: ['Service Key ID：k-risk-1'],
          rollbackHint: '撤销不可恢复明文', confirmationToken: 'mct1.9999999999.nonce.sig', expiresAt: '2027-01-01T00:05:00Z'
        }
      }
    };
  }
  return { success: true, data: { status: 'ok', toolName, riskLevel: 'high_risk', summary: '已安全撤销密钥', data: { keyId: args.keyId, enabled: false } } };
}
export async function getAuditIntegrity() {
  globalThis.__w4State.reverifyCalls += 1;
  return { success: true, data: { verified: true, checkedCount: 12, chainedCount: 12, legacyUnchainedCount: 3, pendingCount: 0, tamperedIds: [], tamperedDetails: [], latestSequence: 12, latestHash: '8f3a11223344556677889900aabbccdd11223344556677889900aabbccdd21c9', verifiedAt: '2026-12-31T00:00:00Z' } };
}
export async function getAuditChainIndex() { return { success: true, data: [] }; }
export async function getAuditActors() { return { success: true, data: [{ actor: 'alice', displayName: 'Alice', role: 'owner', sources: ['audit'] }] }; }
export async function getUserAuditTimeline() {
  return {
    success: true,
    data: {
      actor: 'alice', from: '2026-12-24T00:00:00Z', to: '2026-12-31T00:00:00Z', category: 'all',
      summary: { totalEvents: 1, authCount: 0, configCount: 0, keyCount: 0, mcpCount: 1, trafficBuckets: 0, trafficRequests: 0, trafficFailed: 0, trafficCostUsd: 0, trafficCostCny: 0 },
      items: [{ id: 'ev1', category: 'mcp', source: 'operation_audit', timestamp: '2026-12-30T10:00:00Z', title: 'mcp.high_risk.intercepted', action: 'mcp.high_risk.intercepted', targetName: 'gw_revoke_service_key', success: true, changesJson: '{}', chainStatus: 'sealed', chainSequence: 12, entryHash: '8f3a11223344556677889900aabbccdd11223344556677889900aabbccdd21c9', chainVerified: true }]
    }
  };
}
`;
        }
        if (id.endsWith('/src/lib/api.ts')) {
          return 'export async function getOperationAudits(){return {success:true,data:{items:[],total:0,configTotal:0,systemTotal:0,page:1,pageSize:50,actions:[],targetTypes:[],actors:[]}}}';
        }
      },
    }],
  });

  let root;
  const { MemoryRouter } = globalThis.__w4Router;
  try {
    // 1. 测试 AutoPricingCollectDrawer 诚实展示 CDS codex planned 与双币种批量应用
    const { AutoPricingCollectDrawer } = await server.ssrLoadModule('/src/components/a3/AutoPricingCollectDrawer.tsx');
    root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(React.createElement(MemoryRouter, {}, React.createElement(AutoPricingCollectDrawer, { onClose: () => {} })));
    });
    assert.match(document.body.textContent, /codex 状态为 planned/);
    assert.match(document.body.textContent, /OpenRouter 公开价目源/);
    await act(async () => {
      document.querySelector('[data-a3="auto-pricing-scan-btn"]').click();
    });
    assert.match(document.body.textContent, /gpt-5.4-nano/);
    assert.match(document.body.textContent, /CNY\/M/);
    await act(async () => {
      document.querySelector('[data-a3="auto-pricing-apply-btn"]').click();
    });
    assert.equal(state.applyCalls.length, 1);
    assert.equal(state.applyCalls[0].length, 2);
    await act(async () => root.unmount());

    // 2. 测试 McpWorkbenchPanel 高危操作服务端拦截卡与二次确认令牌回传
    const { McpWorkbenchPanel } = await server.ssrLoadModule('/src/components/a3/McpWorkbenchPanel.tsx');
    root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(React.createElement(MemoryRouter, {}, React.createElement(McpWorkbenchPanel)));
    });
    await act(async () => {
      document.querySelector('[data-a3="mcp-tool-gw_revoke_service_key"]').click();
    });
    await act(async () => {
      document.querySelector('[data-a3="mcp-execute-btn"]').click();
    });
    const card = document.querySelector('[data-a3="mcp-intercept-card"]');
    assert.ok(card, '高风险工具首次调用必须弹出高危拦截确认卡');
    assert.match(card.textContent, /401/);
    assert.equal(state.mcpCalls[0].confirmationToken, undefined);

    await act(async () => {
      document.querySelector('[data-a3="mcp-intercept-confirm"]').click();
    });
    assert.equal(state.mcpCalls.length, 2);
    assert.equal(state.mcpCalls[1].confirmationToken, 'mct1.9999999999.nonce.sig');
    assert.match(document.querySelector('[data-a3="mcp-result-box"]').textContent, /已安全撤销密钥/);
    await act(async () => root.unmount());

    // 3. 测试 AuditsPage 不可篡改完整性横条与全链路轨迹视图
    const { AuditsPage } = await server.ssrLoadModule('/src/pages/AuditsPage.tsx');
    root = createRoot(document.getElementById('root'));
    await act(async () => {
      root.render(React.createElement(MemoryRouter, { initialEntries: ['/audits'] }, React.createElement(AuditsPage)));
    });
    const bar = document.querySelector('[data-a3="audit-chain-bar"]');
    assert.ok(bar, '渲染哈希链完整性横条');
    assert.match(bar.textContent, /已校验 12 条完整/);
    assert.match(bar.textContent, /历史未上链 3 条/);
    assert.match(bar.textContent, /8f3a11…21c9/);
    assert.ok(document.querySelector('[data-a3="timeline-item"]'), '主视图渲染用户全链路轨迹节点');

    await act(async () => {
      document.querySelector('[data-a3="audit-reverify-btn"]').click();
    });
    assert.ok(state.reverifyCalls >= 2, '点击立即重新校验会触发二次核验');
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
    dom.window.close();
    for (const n of names) globalThis[n] = previous[n];
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    delete globalThis.__w4Router;
    delete globalThis.__w4State;
  }
});
