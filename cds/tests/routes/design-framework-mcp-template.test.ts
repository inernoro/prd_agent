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
import {
  buildFrameworkCodeTemplate,
  listProjectFrameworksForMcp,
} from '../../src/services/design-framework-template.js';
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

      if (fwId === 'FW-CDS-UI' || fwId === 'FW-MAP-ADMIN') {
        expect(tpl.codeFramework.prototypeBundleSupported).toBe(true);
        expect(tpl.codeFramework.prototypeBundle['src/main.tsx']).toContain('ArtifactCacheGovernancePage');
        expect(tpl.codeFramework.prototypeBundle['src/overrides/ArtifactCacheGovernancePage.tsx']).toContain(
          'ArtifactCacheGovernancePage',
        );
      } else {
        expect(tpl.codeFramework.prototypeBundleSupported).toBe(false);
        expect(tpl.codeFramework.prototypeBundle).toBeUndefined();
        const unsupportedBundleRes = await callTool('cds_framework_get_template', {
          frameworkId: fwId,
          target: 'prototype-bundle',
        });
        expect(unsupportedBundleRes.isError).toBe(true);
      }

      if (fwId === 'FW-MAP-ADMIN') {
        expect(tpl.codeFramework.prototypeBundle['src/main.tsx']).toContain("import '@/styles/tailwind.css';");
      }

      if (fwId === 'FW-CDS-UI') {
        expect(tpl.codeFramework.prototypeBundle['src/main.tsx']).toContain('applyThemeMode(initialTheme)');
        expect(tpl.codeFramework.reactPageTemplateTsx).toContain('active="projects"');
        expect(tpl.codeFramework.htmlPrototypeTemplate).toContain('data-nav="projects" data-active="true"');
        expect(tpl.codeFramework.htmlPrototypeTemplate).not.toContain('data-nav="monitor" data-active="true"');
        expect(tpl.codeFramework.htmlPrototypeTemplate).toContain('cds-official-hole');
        expect(tpl.codeFramework.htmlPrototypeTemplate).toContain('data:image/png;base64,');
        expect(tpl.codeFramework.htmlPrototypeTemplate).not.toContain('<ellipse');
        const protoJson = JSON.parse(tpl.codeFramework.prototypeBundle['prototype.json']);
        expect(protoJson.baseline).toMatch(/^[0-9a-f]{7,40}$/i);

        // Reject fake hand-drawn <ellipse> brand icons inside .cds-topbar-brand
        const fakeBrandHtml = (tpl.codeFramework.htmlPrototypeTemplate as string)
          .replace('cds-official-hole', 'fake-hole')
          .replace(/<use href="#cds-official-hole"[^/]*\/>/, '<ellipse cx="14" cy="14" rx="8" ry="2.2" />');
        const fakeBrandRes = JSON.parse(
          (
            await callTool('cds_framework_validate', {
              frameworkId: 'FW-CDS-UI',
              html: fakeBrandHtml,
              tier: 'strict',
              strict: true,
            })
          ).content[0].text,
        );
        expect(fakeBrandRes.passed).toBe(false);
        expect(fakeBrandRes.issues.some((i: { ruleId: string }) => i.ruleId === 'G-SHELL-CONTRACT')).toBe(true);
      }
      if (fwId === 'FW-MAP-ADMIN') {
        expect(tpl.codeFramework.htmlPrototypeTemplate).toContain('M5 7.4 10 12.8v12.8H5ZM27 7.4 22 12.8v12.8h5Z');
      }
      if (fwId === 'FW-LLMGW') {
        expect(tpl.codeFramework.htmlPrototypeTemplate).toContain('M22 12h-2.48');
        expect(tpl.codeFramework.htmlPrototypeTemplate).toContain('lg-console-shell');
        expect(tpl.codeFramework.htmlPrototypeTemplate).toContain('lg-console-header');
        expect(tpl.codeFramework.htmlPrototypeTemplate).toContain('lg-console-sidebar');
        expect(tpl.codeFramework.htmlPrototypeTemplate).toContain('a3-page');
        expect(tpl.codeFramework.tokensCss).toContain('#7C3AED');
        expect(tpl.codeFramework.tokensCss).toContain('#03080A');
        expect(tpl.codeFramework.tokensCss).toContain('#0C1114');
        expect(tpl.codeFramework.tokensCss).toMatch(/:root\s*\{[\s\S]*--font-sans:/);
        expect(tpl.codeFramework.htmlPrototypeTemplate).toContain('lg-mobile-nav-btn');
        expect(tpl.codeFramework.reactPageTemplateTsx).toContain('PageHead');
        expect(tpl.codeFramework.reactPageTemplateTsx).not.toContain('<div className="a3-actions">');

        // Reject missing 56px topbar or twin primary buttons on FW-LLMGW (both HTML and TSX)
        const brokenGwHtml = (tpl.codeFramework.htmlPrototypeTemplate as string)
          .replaceAll('lg-console-header', 'removed-header')
          .replace(
            '<button type="button" class="a3-btn">次要操作</button>',
            '<button type="button" class="a3-btn is-primary">重复主操作</button>',
          );
        const brokenGwTsx = (tpl.codeFramework.reactPageTemplateTsx as string).replace(
          '<button type="button" className="a3-btn is-primary">执行主操作</button>',
          '<button type="button" className="a3-btn is-primary">主操作一</button><button type="button" className="a3-btn is-primary">主操作二</button>',
        );
        const brokenGwVal = JSON.parse(
          (
            await callTool('cds_framework_validate', {
              frameworkId: 'FW-LLMGW',
              html: brokenGwHtml,
              tsx: brokenGwTsx,
              tier: 'strict',
              strict: true,
            })
          ).content[0].text,
        );
        expect(brokenGwVal.passed).toBe(false);
        expect(brokenGwVal.issues.some((i: { ruleId: string }) => i.ruleId === 'G-SHELL-CONTRACT')).toBe(true);
        expect(brokenGwVal.issues.filter((i: { ruleId: string }) => i.ruleId === 'G-SINGLE-PRIMARY-CTA').length).toBeGreaterThanOrEqual(2);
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

    // Negated dark selector `:root:not([data-theme='dark'])` must NOT be stripped when checking light-theme dark leak
    const negatedLeak = JSON.parse(
      (
        await callTool('cds_framework_validate', {
          frameworkId: 'FW-CDS-UI',
          tier: 'standard',
          css: "[data-theme='light'], :root:not([data-theme='dark']) { background: #111827; }",
        })
      ).content[0].text,
    );
    expect(negatedLeak.passed).toBe(false);
    expect(negatedLeak.issues.some((i: { ruleId: string }) => i.ruleId === 'G-LIGHT-DARK-LEAK')).toBe(true);

    // Nested dark rules inside @media or CSS nesting must NOT falsely fail G-LIGHT-DARK-LEAK
    const nestedDarkOk = JSON.parse(
      (
        await callTool('cds_framework_validate', {
          frameworkId: 'FW-CDS-UI',
          tier: 'standard',
          css: `
            @media (min-width: 48rem) {
              [data-theme='dark'] .panel { background: #0d0f13; }
            }
            [data-theme="dark"] {
              .nested-card { background: #090b0e; }
            }
          `,
        })
      ).content[0].text,
    );
    expect(nestedDarkOk.passed).toBe(true);

    // Special characters in featureTitle / featureSubtitle / featureRoute must escape cleanly
    const specialTpl = JSON.parse(
      (
        await callTool('cds_framework_get_template', {
          frameworkId: 'FW-CDS-UI',
          featureTitle: `网关'引号"与<标签>{大括号}*/测试`,
          featureSubtitle: `包含'单引号'与{表达式}的副标题`,
          featureRoute: `/route-'quote"`,
        })
      ).content[0].text,
    );
    expect(specialTpl.codeFramework.reactPageTemplateTsx).toContain('&#123;大括号&#125;');
    expect(specialTpl.codeFramework.reactPageTemplateTsx).toContain('* /测试');
  });

  it('creates clean zero-placeholder MCP boards atomically and rolls back completely if a later frame fails validation', async () => {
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

    // Atomic rollback test: if frame #2 leaks a secret, zero boards must be created
    const beforeBoards = JSON.parse((await callTool('cds_board_list')).content[0].text).count as number;
    const failedCreate = await callTool('cds_board_create', {
      title: '原子回滚验证画板',
      frames: [
        {
          code: '1a',
          title: '合法首帧',
          html: '<!doctype html><html><body>ok</body></html>',
          note: { title: '说明', definition: '主态' },
        },
        {
          code: '1b',
          title: '违规次帧',
          html: '<!doctype html><html><body>AI_ACCESS_KEY=secret_leak_value</body></html>',
          connectFrom: '1a',
        },
      ],
    });
    expect(failedCreate.isError).toBe(true);
    const afterBoards = JSON.parse((await callTool('cds_board_list')).content[0].text).count as number;
    expect(afterBoards).toBe(beforeBoards);

    // Unknown connectFrom must fail atomically instead of silently dropping the edge
    const badEdgeCreate = await callTool('cds_board_create', {
      title: '非法连线回滚验证画板',
      frames: [
        {
          code: '1a',
          title: '合法首帧',
          html: '<!doctype html><html><body>ok</body></html>',
          connectFrom: '9z-nonexistent',
        },
      ],
    });
    expect(badEdgeCreate.isError).toBe(true);
    expect(JSON.parse((await callTool('cds_board_list')).content[0].text).count).toBe(beforeBoards);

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

  it('permits read-only and plain project keys to create personal boards via boards-mcp without design-publish application while still blocking formal design packages', async () => {
    const mockState = {
      getProject: (id: string) => (id === 'prd-agent' ? { id: 'prd-agent', agentKeyCollaboration: false } : undefined),
    } as never;
    const readKey = {
      keyId: 'key-design-read',
      projectId: 'prd-agent',
      designAccess: 'read',
    } as never;
    const plainProjectRwKey = {
      keyId: 'key-proj-rw',
      projectId: 'prd-agent',
      projectAccess: 'rw',
    } as never;
    expect(
      projectKeyAllowsRequest(
        { method: 'POST', path: '/api/projects/prd-agent/design/boards-mcp', query: {} } as never,
        readKey,
        mockState,
      ),
    ).toBe(true);
    expect(
      projectKeyAllowsRequest(
        { method: 'POST', path: '/api/projects/prd-agent/design/boards-mcp', query: {} } as never,
        plainProjectRwKey,
        mockState,
      ),
    ).toBe(true);
    expect(
      projectKeyAllowsRequest(
        { method: 'POST', path: '/api/projects/prd-agent/design/packages', query: {} } as never,
        plainProjectRwKey,
        mockState,
      ),
    ).toBe(false);

    const { callTool } = await startMcpHarness('reader');
    const tplRes = await callTool('cds_framework_get_template', { frameworkId: 'FW-CDS-UI' });
    expect(tplRes.isError).toBe(false);

    const personalBoardRes = await callTool('cds_board_create', {
      title: '免申权个人自由画板测试',
      ownerId: 'u-reader',
      ownerLabel: '只读成员',
    });
    expect(personalBoardRes.isError).toBe(false);
    const createdPayload = JSON.parse(personalBoardRes.content[0].text);
    expect(createdPayload.visibility).toBe('team');
    expect(createdPayload.ownerId).toBe('u-reader');

    // Creating agent retains full mutation and list visibility on the member-assigned board
    const pushAssignedFrameRes = await callTool('cds_board_put_frame', {
      boardId: createdPayload.boardId,
      code: '1a',
      title: '代生成首屏方案',
      html: '<!doctype html><html lang="zh-CN"><body><main>代生成画面</main></body></html>',
      note: {
        title: '1a 方案说明',
        definition: '智能体代成员生成的个人画板画面',
        approach: '创建后继续推入画框与便签',
        tradeoff: '无',
      },
    });
    expect(pushAssignedFrameRes.isError).toBe(false);
    expect(JSON.parse(pushAssignedFrameRes.content[0].text).frameCount).toBe(1);

    const listAssignedRes = await callTool('cds_board_list', {});
    expect(listAssignedRes.isError).toBe(false);
    expect(JSON.parse(listAssignedRes.content[0].text).boards.map((b: { id: string }) => b.id)).toContain(
      createdPayload.boardId,
    );
  });

  it('reports adoptedVersion: null for unadopted frameworks and reads activeTier from adopted revision rather than unadopted draft', () => {
    const slice = {
      frameworks: [
        {
          id: 'FW-CDS-UI',
          key: 'cds-ui',
          versions: [
            {
              version: 1,
              title: 'CDS 正式已采用版',
              adoption: { adoptedAt: '2026-12-16T00:00:00.000Z', adoptedBy: { kind: 'human' as const, id: 'u1', label: 'Admin' } },
              material: { tokens: { profile: { defaultTier: 'strict' } } },
            },
            {
              version: 2,
              title: 'CDS 未采用草稿版',
              material: { tokens: { profile: { defaultTier: 'loose' } } },
            },
          ],
        },
        {
          id: 'FW-CUSTOM-DRAFT',
          key: 'custom-draft',
          versions: [
            {
              version: 1,
              title: '从未采用的自定义草稿框架',
              material: { tokens: { profile: { defaultTier: 'standard' } } },
            },
          ],
        },
      ],
    } as never;

    const listed = listProjectFrameworksForMcp('prd-agent', slice);
    const cdsFw = listed.frameworks.find(f => f.id === 'FW-CDS-UI');
    expect(cdsFw?.adoptedVersion).toBe(1);
    expect(cdsFw?.latestVersion).toBe(2);
    expect(cdsFw?.activeTier).toBe('strict');

    const draftFw = listed.frameworks.find(f => f.id === 'FW-CUSTOM-DRAFT');
    expect(draftFw?.adoptedVersion).toBeNull();
    expect(draftFw?.latestVersion).toBe(1);
    expect(draftFw?.activeTier).toBe('standard');

    const tpl = buildFrameworkCodeTemplate('prd-agent', slice, { frameworkId: 'FW-CDS-UI', target: 'react-tsx' });
    expect(tpl.adoptedVersion).toBe(1);
    expect(tpl.latestVersion).toBe(2);
    expect(tpl.activeTier).toBe('strict');
  });
});
