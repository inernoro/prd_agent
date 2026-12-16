import express from 'express';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { createDesignWorkspaceRouter } from '../../src/routes/design-workspace.js';
import { projectKeyAllowsRequest } from '../../src/server.js';
import { DesignBoardService, InMemoryBoardRevisionStore } from '../../src/services/design-board.js';
import { DesignWorkspaceService, type DesignActor, type DesignWorkspaceCommit } from '../../src/services/design-workspace.js';
import { FileProjectRevisionStore } from '../../src/services/project-revision-store.js';

describe('Design Framework MCP Code Template & Compliance Validator', () => {
  const servers: Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const srv of servers.splice(0)) {
      await new Promise<void>(resolve => srv.close(() => resolve()));
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function startMcpHarness(actorMode: 'writer' | 'reader' = 'writer') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-fw-mcp-'));
    tempDirs.push(dir);
    const workspaceService = new DesignWorkspaceService(
      new FileProjectRevisionStore<DesignWorkspaceCommit>(path.join(dir, 'design')),
    );
    const boardService = new DesignBoardService(new InMemoryBoardRevisionStore());
    const writerActor: DesignActor = {
      kind: 'agent',
      id: 'agent:mcp-dev',
      label: 'MCP Developer Subagent',
      permissions: ['read', 'propose', 'write', 'approve'],
    };
    const readerActor: DesignActor = {
      kind: 'agent',
      id: 'agent:mcp-reader',
      label: 'MCP ReadOnly Subagent',
      permissions: ['read'],
    };

    const app = express();
    app.use(
      '/api',
      createDesignWorkspaceRouter({
        service: workspaceService,
        boards: boardService,
        knownProjects: () => ['prd-agent'],
        resolveAccess: () => (actorMode === 'writer' ? writerActor : readerActor),
      }),
    );

    const server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    const mcpUrl = `http://127.0.0.1:${port}/api/projects/prd-agent/design/boards-mcp`;

    async function callTool(name: string, args: Record<string, unknown> = {}) {
      const res = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: `${name}-${Date.now()}`,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      expect(res.status).toBe(200);
      const rpc = (await res.json()) as {
        result: { content: Array<{ type: string; text: string }>; isError: boolean };
      };
      return rpc.result;
    }

    return { mcpUrl, callTool, workspaceService, boardService };
  }

  it('exposes cds_framework_list, cds_framework_get_template, and passes strict tier validation for all 4 built-in frameworks', async () => {
    const { callTool } = await startMcpHarness('writer');

    const listRes = await callTool('cds_framework_list');
    expect(listRes.isError, listRes.content[0]?.text).toBe(false);
    const listed = JSON.parse(listRes.content[0].text);
    expect(listed.frameworks.map((f: { id: string }) => f.id)).toEqual([
      'FW-CDS-UI',
      'FW-MAP-ADMIN',
      'FW-LLMGW',
      'FW-FIELD-MOBILE',
    ]);

    for (const fwId of ['FW-CDS-UI', 'FW-MAP-ADMIN', 'FW-LLMGW', 'FW-FIELD-MOBILE']) {
      const tplRes = await callTool('cds_framework_get_template', {
        frameworkId: fwId,
        featureTitle: '制品镜像与缓存治理',
        featureSlug: 'artifact-cache-governance',
        navActiveKey: 'projects',
        target: 'all',
      });
      expect(tplRes.isError, `${fwId} get_template`).toBe(false);
      const rawJson = tplRes.content[0].text;
      // Contract text itself must never contain emojis or circled numbers
      expect(rawJson).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2460}-\u{2473}]/u);

      const tpl = JSON.parse(rawJson);
      expect(tpl.frameworkId).toBe(fwId);
      expect(tpl.codeFramework.tokensCss).toContain('[hidden] { display: none !important; }');
      expect(tpl.codeFramework.reactPageTemplateTsx).toContain('ArtifactCacheGovernancePage');
      expect(tpl.codeFramework.htmlPrototypeTemplate).toContain('制品镜像与缓存治理');
      expect(tpl.codeFramework.htmlPrototypeTemplate).toContain("getAttribute('data-theme')");

      if (fwId === 'FW-CDS-UI') {
        expect(tpl.codeFramework.reactPageTemplateTsx).toContain('active="projects"');
        expect(tpl.codeFramework.htmlPrototypeTemplate).toContain('data-nav="projects" data-active="true"');
        expect(tpl.codeFramework.htmlPrototypeTemplate).not.toContain('data-nav="monitor" data-active="true"');
        const protoJson = JSON.parse(tpl.codeFramework.prototypeBundle['prototype.json']);
        expect(protoJson.baseline).toMatch(/^[0-9a-f]{7,40}$/i);
      }

      const valRes = await callTool('cds_framework_validate', {
        frameworkId: fwId,
        tsx: tpl.codeFramework.reactPageTemplateTsx,
        css: tpl.codeFramework.tokensCss,
        html: tpl.codeFramework.htmlPrototypeTemplate,
        tier: 'strict',
        strict: true,
      });
      expect(valRes.isError, `${fwId} validate`).toBe(false);
      const val = JSON.parse(valRes.content[0].text);
      expect(val.passed, `${fwId} strict validation issues: ${JSON.stringify(val.issues)}`).toBe(true);
      expect(val.errorCount).toBe(0);
      expect(val.warningCount).toBe(0);
    }
  });

  it('catches all P0-P2 framework violations including TSX twin primary CTAs, Tailwind text-white, strict palette, and hidden/dark traps', async () => {
    const { callTool } = await startMcpHarness('writer');
    const badRes = await callTool('cds_framework_validate', {
      frameworkId: 'FW-CDS-UI',
      tier: 'strict',
      strict: true,
      tsx: `
        import { AppShell, Workspace } from '@/components/layout/AppShell';
        import { Button } from '@/components/ui/button';
        export function BrokenPage() {
          return (
            <AppShell>
              <Workspace>
                <div className="cds-project-inventory-actions">
                  <Button size="sm" className="text-white">主操作一</Button>
                  <Button size="sm">主操作二</Button>
                </div>
                <div style={{ width: 420 }}>① 错误提示 HTTP 500 访问 https://cds.miduo.org</div>
              </Workspace>
            </AppShell>
          );
        }
      `,
      css: `
        .bad-box { padding: 16px; background: #0a0a0f; color: #ff00ff; --primary-foreground: 0 0% 100%; }
      `,
      html: `
        <!doctype html><html data-theme="dark"><body>
          <style>.modal { display: flex; }</style>
          <div class="fake-browser-dots"></div>
          <div class="modal" hidden>穿透浮层</div>
          <div class="cds-project-inventory-actions">
            <button class="cds-btn--primary">主操作一</button>
            <button class="cds-btn--primary">主操作二</button>
          </div>
          <script>var initTheme = params.get('theme') === 'dark' ? 'dark' : 'light';</script>
        </body></html>
      `,
    });
    expect(badRes.isError).toBe(false);
    const report = JSON.parse(badRes.content[0].text);
    expect(report.passed).toBe(false);
    const ruleIds = new Set(report.issues.map((i: { ruleId: string }) => i.ruleId));
    expect(ruleIds.has('G-EMOJI')).toBe(true);
    expect(ruleIds.has('G-DOMAIN')).toBe(true);
    expect(ruleIds.has('G-LIGHT-DARK-LEAK')).toBe(true);
    expect(ruleIds.has('G-REM-SCALE')).toBe(true);
    expect(ruleIds.has('G-PRIMARY-CONTRAST')).toBe(true);
    expect(ruleIds.has('G-SHELL-CONTRACT')).toBe(true);
    expect(ruleIds.has('G-SINGLE-PRIMARY-CTA')).toBe(true);
    expect(ruleIds.has('G-HUMAN-ERROR-COPY')).toBe(true);
    expect(ruleIds.has('G-RESPONSIVE-375')).toBe(true);

    // Ensure TSX-specific primary contrast & duplicate primary CTA were caught
    const tsxIssues = report.issues.filter((i: { source: string }) => i.source === 'tsx');
    expect(tsxIssues.some((i: { ruleId: string }) => i.ruleId === 'G-SINGLE-PRIMARY-CTA')).toBe(true);
    expect(tsxIssues.some((i: { ruleId: string }) => i.ruleId === 'G-PRIMARY-CONTRAST')).toBe(true);

    // Ensure CSS-only validation marks DOM checks as skipped instead of false-positive passed
    const cssOnlyRes = await callTool('cds_framework_validate', {
      frameworkId: 'FW-CDS-UI',
      css: '.clean { padding: 1rem; color: hsl(var(--foreground)); }',
      strict: true,
    });
    const cssOnly = JSON.parse(cssOnlyRes.content[0].text);
    expect(cssOnly.passed).toBe(true);
    expect(cssOnly.checks.find((c: { ruleId: string }) => c.ruleId === 'G-SHELL-CONTRACT')?.status).toBe('skipped');

    // ADV-5B: <html data-theme="dark"> with theme-toggle getAttribute('data-theme') present, but init script resetting to 'light'
    const tplForAdv = JSON.parse(
      (await callTool('cds_framework_get_template', { frameworkId: 'FW-CDS-UI' })).content[0].text,
    );
    const brokenDarkHtmlA = (tplForAdv.codeFramework.htmlPrototypeTemplate as string)
      .replace('data-theme="light"', 'data-theme="dark"')
      .replace(
        /var initTheme = params\.get\('theme'\)[\s\S]*?\(htmlTheme === 'dark' \? 'dark' : 'light'\);/,
        "var initTheme = params.get('theme') === 'dark' ? 'dark' : 'light';",
      );
    const adv5bResA = JSON.parse(
      (
        await callTool('cds_framework_validate', {
          frameworkId: 'FW-CDS-UI',
          html: brokenDarkHtmlA,
          tier: 'strict',
          strict: true,
        })
      ).content[0].text,
    );
    expect(adv5bResA.passed).toBe(false);
    expect(adv5bResA.issues.some((i: { ruleId: string }) => i.ruleId === 'G-SHELL-CONTRACT')).toBe(true);

    const brokenDarkHtmlB = (tplForAdv.codeFramework.htmlPrototypeTemplate as string)
      .replace('data-theme="light"', 'data-theme="dark"')
      .replace('applyTheme(initTheme);', "document.documentElement.setAttribute('data-theme', 'light');");
    const adv5bResB = JSON.parse(
      (
        await callTool('cds_framework_validate', {
          frameworkId: 'FW-CDS-UI',
          html: brokenDarkHtmlB,
          tier: 'strict',
          strict: true,
        })
      ).content[0].text,
    );
    expect(adv5bResB.passed).toBe(false);
    expect(adv5bResB.issues.some((i: { ruleId: string }) => i.ruleId === 'G-SHELL-CONTRACT')).toBe(true);
  });

  it('creates clean zero-placeholder MCP boards and supports notes + edges directly in cds_board_create', async () => {
    const { callTool } = await startMcpHarness('writer');

    const emptyCreated = JSON.parse((await callTool('cds_board_create', { title: '空画板初始化校验' })).content[0].text);
    expect(emptyCreated.frameCount).toBe(0);
    await callTool('cds_board_put_frame', {
      boardId: emptyCreated.boardId,
      code: '1a',
      title: '首帧',
      html: '<!doctype html><html><body>1a</body></html>',
    });
    const winner = JSON.parse((await callTool('cds_board_pull_winner', { boardId: emptyCreated.boardId })).content[0].text);
    expect(winner.frame.code).toBe('1a');

    const richCreated = JSON.parse(
      (
        await callTool('cds_board_create', {
          title: '一站式带便签与连线画板',
          frames: [
            {
              code: '1a',
              title: '浅色主屏',
              html: '<!doctype html><html><body>1a</body></html>',
              note: { title: '1a 说明', definition: '主态', approach: '网格', tradeoff: '无', color: 'emerald' },
            },
            {
              code: '1b',
              title: '深色主屏',
              html: '<!doctype html><html data-theme="dark"><body>1b</body></html>',
              connectFrom: '1a',
              edgeLabel: '切换黑天',
              note: { title: '1b 说明', definition: '深色态', approach: '同源令牌', tradeoff: '无', color: 'violet' },
            },
          ],
        })
      ).content[0].text,
    );
    expect(richCreated.frameCount).toBe(2);
    expect(richCreated.noteCount).toBe(2);
    expect(richCreated.edgeCount).toBe(1);
  });

  it('permits read-only design keys to pull templates via boards-mcp while blocking board writes', async () => {
    const mockState = {
      getProject: (id: string) => (id === 'prd-agent' ? { id: 'prd-agent', agentKeyCollaboration: false } : undefined),
    } as never;
    const readKey = {
      keyId: 'key-design-read',
      projectId: 'prd-agent',
      designAccess: 'read',
    } as never;
    expect(
      projectKeyAllowsRequest(
        { method: 'POST', path: '/api/projects/prd-agent/design/boards-mcp', query: {} } as never,
        readKey,
        mockState,
      ),
    ).toBe(true);

    const { callTool } = await startMcpHarness('reader');
    const tplRes = await callTool('cds_framework_get_template', { frameworkId: 'FW-CDS-UI' });
    expect(tplRes.isError).toBe(false);

    const writeRes = await callTool('cds_board_create', { title: '越权创建测试' });
    expect(writeRes.isError).toBe(true);
    expect(writeRes.content[0].text).toContain('design_write_required');
  });
});
