/**
 * 自动 / 手动两档的接线守卫。
 *
 * 这两条接线删掉之后，页面照常渲染、类型照常过、上面那几个纯函数测试照常绿 ——
 * 只有真的去接一台客户端、并且等到平台下次新增能力，才会发现「自动档」从来没生效过。
 * 正是 predicate-and-wiring-discipline 形状 2（链路只建一半）说的那种静默退化。
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f: string) => fs.readFileSync(path.join(DIR, f), 'utf8');

describe('自动 / 手动能力范围的接线', () => {
  it('接入弹窗签发时必须把 scopeMode 一起发过去', () => {
    const source = read('ConnectAgentDialog.tsx');
    const call = source.slice(
      source.indexOf('await createAgentApiKey('),
      source.indexOf('if (!res.success'),
    );
    expect(call.length).toBeGreaterThan(0);
    // 不传的话服务端按 manual 建：钥匙被钉在弹窗当时算出的那份预览清单上，
    // 平台以后新上的能力永远不会自动进来，而界面上写着「跟着你的权限走」。
    expect(call).toContain('scopeMode');
  });

  it('模式由「这份清单跟默认档一不一样」决定，不由「有没有点开过面板」决定', () => {
    const source = read('ConnectAgentDialog.tsx');
    expect(source).toMatch(/scopeMode[^=]*=\s*samePicks\(picks, defaults\)\s*\?\s*'auto'\s*:\s*'manual'/);
  });

  it('客户端那一行要把模式与「你还没给它什么」说出来', () => {
    // 手动档的语义是「用户知道、钥匙没权限」。不渲染这两样，前半句就没了：
    // 用户既不知道它已经被钉死，也不知道自己还能给什么。
    //
    // 断言的是这条**链路**，不是某个文件里的某个字面量：改成视觉编码之后，
    // 读 scopeMode 的那一步收进了 signalEncoding（纯函数，另有行为用例），
    // 页面渲染的是它算出来的 pinned。上一版钉的是 `client.scopeMode` 出现在页面文件里 ——
    // 那是实现位置，不是性质；判据跟着接线走一格就该跟着改，而不是把接线钉死在原地。
    const encoding = read('signalEncoding.ts');
    expect(encoding, '档位不再由 scopeMode 推出来').toContain('scopeMode');

    const source = read('McpConsolePage.tsx');
    expect(source, '页面没有把档位渲染出来').toContain('signal.pinned');
    expect(source, '「你还没给它什么」没渲染').toContain('missingCapabilities');
  });

  it('接入弹窗只有两屏，选能力收在高级设置里', () => {
    const source = read('ConnectAgentDialog.tsx');
    // 主路径上不放选择（minimal-user-input）：默认那一屏只有名字和一个可改的入口
    expect(source).toContain('高级设置');
    expect(source).not.toContain("type Step = 'capabilities'");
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
