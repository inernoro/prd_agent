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

  it('只有一个 V13 挂载点，保留移动避让和键盘入口，删除旧版 DOM、样式与事件', () => {
    const script = buildWidgetScript('branch-a', 'branch/a');
    const code = script.replace(/^\s*<script[^>]*>/, '').replace(/<\/script>\s*$/, '');
    expect(() => new Function(code)).not.toThrow();
    expect(script.match(/=mountCdsPanel\(mount,/g)).toHaveLength(1);
    expect(script).toContain('root.appendChild(v13Host)');
    expect(script).toContain('function fitV13Panel(');
    expect(script).toContain('role="dialog" aria-label="CDS 操纵面板"');
    expect(script).toContain("more.setAttribute('aria-expanded'");
    expect(script).not.toMatch(/widgetContent|cds-badge-main|cds-badge--compact|cds-login-button|renderCollapsed|scheduleMobileCompact|状态读取无权限/);
  });

  it('保留 AI 操作提示和桥接指示器', () => {
    const script = buildWidgetScript('branch-a', 'branch/a');
    expect(script).toContain("v13Root?.querySelector('.cds-branch')");
    expect(script).toContain("addOpsStep('end','snapshot','AI 操作完成');");
    expect(script).toContain("showHandshakeToast('已授权 AI 操作此页面','#60a5fa');");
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
