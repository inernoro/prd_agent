/**
 * 自动 / 手动两档与防破坏保护的接线守卫。
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f: string) => fs.readFileSync(path.join(DIR, f), 'utf8');

describe('自动 / 手动能力范围与防破坏保护的接线', () => {
  it('接入弹窗签发时必须把 scopeMode、blockDestructive 与 readOnly 一起发过去', () => {
    const source = read('ConnectAgentDialog.tsx');
    const call = source.slice(
      source.indexOf('await createAgentApiKey('),
      source.indexOf('if (!res.success'),
    );
    expect(call.length).toBeGreaterThan(0);
    expect(call).toContain('scopeMode');
    expect(call).toContain('blockDestructive');
    expect(call).toContain('readOnly');
  });

  it('接入弹窗默认档为「禁删除」（auto + blockDestructive=true），只读档走服务端 readOnly=true，自选模块显式走 manual', () => {
    const source = read('ConnectAgentDialog.tsx');
    expect(source).toContain("useState<PermissionPreset>('no-delete')");
    expect(source).toContain("preset === 'no-delete'");
    expect(source).toContain('readOnly: true');
    expect(source).toContain("scopeMode: 'manual'");
  });

  it('客户端那一行要把模式、防破坏状态与「你还没给它什么」说出来', () => {
    const encoding = read('signalEncoding.ts');
    expect(encoding, '档位不再由 scopeMode 推出来').toContain('scopeMode');

    const source = read('McpConsolePage.tsx');
    expect(source, '页面没有把档位渲染出来').toContain('signal.pinned');
    expect(source, '防破坏状态没渲染').toContain('blockDestructive');
    expect(source, '「你还没给它什么」没渲染').toContain('missingCapabilities');
  });

  it('接入弹窗为单屏零代码设计，不展示原始代码块也不回到多步能力向导', () => {
    const source = read('ConnectAgentDialog.tsx');
    expect(source).not.toContain('<pre');
    expect(source).not.toContain("type Step = 'capabilities'");
    expect(source).toContain('复制接入指令');
  });
});

describe('跨页面接入一致性', () => {
  it('业务页面统一进入接入台，只有接入向导能创建智能体凭证', () => {
    const pages = path.resolve(DIR, '..');
    const issuers = fs.readdirSync(pages, { recursive: true, encoding: 'utf8' })
      .filter(file => /\.tsx?$/.test(file) && !/(__tests__|\.test\.|\.spec\.)/.test(file))
      .filter(file => /\b(?:createAgentApiKey|ensureDefectAutomationAuthorization)\s*\(/.test(fs.readFileSync(path.join(pages, file), 'utf8')))
      .map(file => file.split(path.sep).join('/'));
    expect(issuers).toEqual(['mcp-console/ConnectAgentDialog.tsx']);
    for (const file of ['marketplace/MarketplacePage', 'document-store/DocumentStorePage',
      'defect-agent/components/DefectAutomationPanel', 'defect-agent/components/ShareDefectDialog',
      'defect-agent/components/SharesListPanel']) {
      expect(read('../' + file + '.tsx'), file).toContain('navigate(MAP_CONSOLE');
    }
  });
});
