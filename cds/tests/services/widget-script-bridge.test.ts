import { afterEach, describe, expect, it } from 'vitest';
import { buildWidgetScript } from '../../src/widget-script.js';
import { readFileSync, mkdtempSync, rmdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';

describe('widget bridge polling gate', () => {
  const original = process.env.CDS_BRIDGE_ENABLED;

  afterEach(() => {
    if (original == null) delete process.env.CDS_BRIDGE_ENABLED;
    else process.env.CDS_BRIDGE_ENABLED = original;
  });

  it('renders Bridge disabled by default', () => {
    delete process.env.CDS_BRIDGE_ENABLED;
    const script = buildWidgetScript('branch-a', 'branch/a');
    expect(script).toContain('var BRIDGE_ENABLED=false;');
    expect(script).toContain('if(!BRIDGE_ENABLED)return;');
    expect(script).toContain('if(BRIDGE_ENABLED){');
  });

  it('can still be explicitly enabled for rollback', () => {
    process.env.CDS_BRIDGE_ENABLED = '1';
    const script = buildWidgetScript('branch-a', 'branch/a');
    expect(script).toContain('var BRIDGE_ENABLED=true;');
  });

  it('keeps the preview widget above mobile bottom navigation by default', () => {
    const script = buildWidgetScript('branch-a', 'branch/a');
    expect(script).toContain('function defaultWidgetBottom(){');
    expect(script).toContain('return window.innerWidth<=640?88:12;');
    expect(script).toContain('var pos={x:defaultWidgetLeft(),y:defaultWidgetBottom()};');
    expect(script).toContain('@media (max-width:640px)');
    expect(script).toContain('#cds-widget .cds-branch,#cds-widget .cds-mode,#cds-widget .cds-tag{display:none}');
    // 44px 和同步/失败可读性由真实 IIFE/CSS 夹具断言，不再把错误的通配隐藏规则锁成合同。
    expect(script).toContain('#cds-widget .cds-panel{width:calc(100vw - 24px)');
    expect(script).toContain('max-height:calc(100vh - 176px);overflow-x:hidden;overflow-y:auto;overscroll-behavior:contain');
    expect(script).toContain('data-action="close-panel" title="关闭 CDS 操纵面板" aria-label="关闭 CDS 操纵面板"');
    // 收起后恢复展开前的位置，作为动画落点。
    const code = script.replace(/^\s*<script[^>]*>/, '').replace(/<\/script>\s*$/, '');
    const file = ts.createSourceFile('widget.js', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    let setExpanded = '';
    const visit = (node: ts.Node) => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === 'setPanelExpanded') setExpanded = node.getText(file);
      ts.forEachChild(node, visit);
    };
    visit(file);
    expect(setExpanded).not.toBe('');
    const close = new Function(`var expanded=true,pos={x:12,y:46},panelOrigin={x:12,y:88};${setExpanded};setPanelExpanded(false);return {expanded,pos};`);
    expect(close()).toEqual({ expanded: false, pos: { x: 12, y: 88 } });
    expect(script).toContain('#cds-widget button{min-width:44px;min-height:44px}');
    expect(script).toContain('#cds-widget .cds-mode-select{min-height:44px}');
  });

  it('keeps the preview widget in a right-side safe area outside expanded navigation', () => {
    const script = buildWidgetScript('branch-a', 'branch/a');
    expect(script).toContain('function defaultWidgetLeft(){');
    expect(script).toContain('return window.innerWidth<=640?12:Math.max(12,window.innerWidth-492);');
    expect(script).toContain('var widgetWasDragged=false;');
    expect(script).toContain("window.addEventListener('resize'");
    expect(script).toContain('function setWidgetPosition(x,y){');
    expect(script).toContain('var compactMobile=window.innerWidth<=640&&!expanded;');
    expect(script).toContain('var widgetWidth=Math.max(compactMobile?44:180,root.offsetWidth||0);');
    expect(script).toContain('var widgetHeight=Math.max(compactMobile?44:50,Math.ceil(root.getBoundingClientRect().height));');
    expect(script).toContain('setWidgetPosition(pos.x,pos.y);');
    expect(script).not.toContain('if(widgetWasDragged)return;');
  });

  it('exposes explicit labels and focus treatment for the controlled diagnostic panel', () => {
    const script = buildWidgetScript('branch-a', 'branch/a');
    expect(script).toContain('aria-expanded="\'+expanded+\'" aria-controls="cds-widget-panel"');
    expect(script).toContain('role="region" aria-label="CDS 操纵面板"');
    expect(script).toContain('#cds-widget button:focus-visible{outline:2px solid var(--cds-accent);outline-offset:2px;opacity:1}');
    expect(script).toContain('aria-label="关闭 CDS 调试工具"');
  });

  it('uses text or SVG instead of emoji and symbolic state characters', () => {
    const script = buildWidgetScript('branch-a', 'branch/a');
    expect(script).not.toMatch(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    expect(script).toContain("else if(s.status==='done')h+='<span>完成</span>';");
    expect(script).toContain("else if(s.status==='error')h+='<span>错误</span>';");
    expect(script).toContain("if(s.status==='pending')icon='待';");
    expect(script).toContain("else if(s.status==='running')icon='中';");
    expect(script).toContain("addOpsStep('end','snapshot','AI 操作完成');");
    expect(script).toContain("showHandshakeToast('已授权 AI 操作此页面','#60a5fa');");
  });

  it('uses a hollow button for idle or manual collapse and keeps live sync feedback visible', () => {
    const script = buildWidgetScript('branch-a', 'branch/a');
    expect(script).toContain('function isMobileViewport(){');
    expect(script).toContain('return window.innerWidth<=640;');
    expect(script).toContain('function scheduleMobileCompact(delayMs){');
    // 同步进行中或失败时不缩：否则自动更新的转圈与失败态在手机上完全不可见（Codex review 2026-09-15 P2）。
    expect(script).toContain('var showSync=syncState.visible&&!delivery;');
    expect(script).toContain('var compactNow=compact&&!expanded&&!showSync;');
    expect(script).toContain("root.setAttribute('data-cds-layout',compactNow?'compact':'full');");
    expect(script).toContain('if(compactNow){');
    expect(script).toContain('cds-badge cds-badge--compact');
    expect(script).toContain("if(action==='close-panel'||action==='toggle'||action==='expand-compact'){");
    expect(script).toContain('type="button" data-action="expand-compact" aria-label="展开 CDS 操纵面板"');
    expect(script).toContain('  render();\n  scheduleMobileCompact(4000);');
    expect(script).toContain('if(!isMobileViewport()||expanded||compact||v13Panel)return;');
  });

  it('把生产徽标浏览器夹具接在已安装 Chromium 的既有离线入口', () => {
    const smoke = readFileSync(new URL('../../scripts/mobile-layout-smoke.mjs', import.meta.url), 'utf8');
    const fixture = readFileSync(new URL('../../scripts/widget-mobile-status-fixture.ts', import.meta.url), 'utf8');
    expect(smoke).toContain('if (OFFLINE && !only) execFileSync(');
    expect(smoke).toContain("new URL('./widget-mobile-status-fixture.ts', import.meta.url)");
    expect(fixture).toContain('buildWidgetScript(');
    expect(fixture).toContain("provenance: 'deterministic-fixture'");
  });

  it('浏览器夹具沿用父入口的PWPATH优先、原包兜底及明确失败合同', () => {
    const source = readFileSync(new URL('../../scripts/widget-mobile-status-fixture.ts', import.meta.url), 'utf8');
    const file = ts.createSourceFile('fixture.ts', source, ts.ScriptTarget.Latest, true);
    const loader = file.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'loadPlaywright');
    expect(loader).toBeDefined();
    const compiled = ts.transpileModule(loader!.getText(file), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } });
    const actualRequire = createRequire(new URL('../../package.json', import.meta.url));
    const externalPackage = actualRequire.resolve('playwright'), chromium = actualRequire('playwright').chromium;
    const directory = mkdtempSync(path.join(tmpdir(), 'cds-widget-pwpath-'));
    const isolatedRequire = createRequire(path.join(directory, 'entry.cjs'));
    const load = (require: NodeRequire, PWPATH: string) => new Function('require', 'process', `${compiled.outputText}\nreturn loadPlaywright;`)(require, { env: { PWPATH } })();
    try {
      expect(() => isolatedRequire.resolve('playwright')).toThrow();
      expect(load(isolatedRequire, externalPackage).chromium).toBe(chromium);
      expect(load(actualRequire, path.join(directory, 'missing')).chromium).toBe(chromium);
      expect(() => load(isolatedRequire, path.join(directory, 'missing'))).toThrow('Unable to load Playwright. Tried');
    } finally { rmdirSync(directory); }
  });
});
