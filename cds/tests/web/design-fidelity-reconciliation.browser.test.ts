import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { afterEach, describe, expect, it } from 'vitest';
import { DesignBoardService } from '../../src/services/design-board.js';
import { handleDesignBoardMcpRpc } from '../../src/services/design-board-mcp.js';
import {
  buildFrameworkCodeTemplate,
  extractCanonicalProjectCssTokens,
  validateFrameworkCode,
} from '../../src/services/design-framework-template.js';
import { DesignWorkspaceService, type DesignActor, type DesignWorkspaceCommit } from '../../src/services/design-workspace.js';
import { FileProjectRevisionStore } from '../../src/services/project-revision-store.js';
import {
  buildDesignSourceAnchor,
  compareDesignHtmlAgainstAnchor,
  computeDesignHtmlSha256,
  extractDesignHtmlFingerprint,
  DESIGN_ANCHOR_POLICY,
  DESIGN_FIDELITY_POLICY,
} from '../../src/shared/design-fidelity.js';
import { projectKeyAllowsRequest } from '../../src/server.js';
import { designContentDigest, inspectDesignPublication } from '../../src/shared/design-publication-rules.mjs';
import { normalizedDesignPath } from '../../src/routes/design-workspace.js';
import { concreteVisualEvidence, designVisualStandard, type DesignVisualCheckId } from '../../src/shared/design-visual.js';
import http from 'node:http';

const tmpDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

const humanActor: DesignActor = {
  id: 'basic:admin',
  label: '项目负责人',
  kind: 'human',
  steward: true,
  permissions: ['read', 'write', 'review', 'sign', 'design-publish'],
};

const SOURCE_DRAFT_HTML = `<!doctype html>
<html lang="zh-CN" data-theme="light" data-cds-token-source="canonical">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    :root { --surface-base: #f7f5f0; --surface-raised: #ffffff; --foreground: #1f1d1a; --primary: #f26d0d; }
    body { margin: 0; background: var(--surface-base); color: var(--foreground); font-family: sans-serif; }
    .shell { display: grid; grid-template-columns: 220px 1fr; min-height: 100vh; }
    .cards { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
    .card { background: var(--surface-raised); border-radius: 10px; padding: 16px; }
  </style>
</head>
<body>
  <div class="shell">
    <aside><nav><h2>导航工作区</h2></nav></aside>
    <main>
      <header>
        <h1>发布中心与灰度状态</h1>
        <button type="button">触发生产发布</button>
        <button type="button">查看日志</button>
      </header>
      <section class="cards">
        <article class="card"><h2>当前健康状态</h2><p>全部实例正常</p></article>
        <article class="card"><h2>最近发布记录</h2><p>3 分钟前发布成功</p></article>
      </section>
    </main>
  </div>
</body>
</html>`;

const DRIFTED_CANDIDATE_HTML = `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="UTF-8" />
  <style>
    :root { --surface-base: #0a0c10; --surface-raised: #14171f; --foreground: #f4f4f6; --primary: #3b82f6; }
    body { background: var(--surface-base); color: var(--foreground); }
    .row { border-bottom: 1px solid #333; border-top: 1px solid #333; border-left: 1px solid #333; border-right: 1px solid #333; }
    .sep1 { border-bottom: 1px solid #444; }
    .sep2 { border-bottom: 1px solid #444; }
    .sep3 { border-bottom: 1px solid #444; }
    .sep4 { border-bottom: 1px solid #444; }
    .sep5 { border-bottom: 1px solid #444; }
    .sep6 { border-bottom: 1px solid #444; }
    .sep7 { border-bottom: 1px solid #444; }
    .sep8 { border-bottom: 1px solid #444; }
  </style>
</head>
<body>
  <main>
    <h1>完全换掉的未知控制台</h1>
    <hr /><hr /><hr />
    <button type="button">其他按钮</button>
  </main>
</body>
</html>`;

function minimalGatePackageFiles(protoHtml: string, extra: Record<string, string | Buffer> = {}) {
  const manifest = {
    project: 'prd-agent',
    title: '发布中心正式稿',
    rationale: '思路.md',
    prototype: 'dist/index.html',
    checks: 'checks/result.json',
    prototypeVersion: 1,
    date: '2026-12-27',
    notes: '首版正式稿',
    docs: ['交付说明.md'],
    screens: [
      { id: 'home', name: '发布中心首页', route: '#/home', viewport: 'desktop', themes: ['light'], entryReadySelector: 'main' },
    ],
    acceptance: [
      { id: 'A-01', screenId: 'home', how: 'screenshot', rule: '首屏与草稿一致', expected: '结构、标题与主按钮一致' },
    ],
    acceptancePlan: {
      smoke: { applicable: true, enabled: true },
      compare: { applicable: true, enabled: true },
      visual: { applicable: true, enabled: true },
      flow: { applicable: false, reason: '纯展示页无多步表单' },
      regress: { applicable: false, reason: '首版尚无历史缺陷' },
      human: { applicable: true, enabled: true },
      mece: { applicable: true, enabled: true },
    },
    risks: [
      { dimension: 'functional', risk: '首屏核心按钮缺失', ruleIds: ['A-01'] },
      { dimension: 'visual', risk: '首屏视觉风格偏离草稿', ruleIds: ['A-01'] },
      { dimension: 'responsive', risk: '宽屏与窄屏布局溢出', ruleIds: ['A-01'] },
      { dimension: 'theme', risk: '明暗主题反转', ruleIds: ['A-01'] },
      { dimension: 'a11y', risk: '对比度与语义标题不足', ruleIds: ['A-01'] },
      { dimension: 'state', risk: '空态与异常态缺失', ruleIds: ['A-01'] },
    ],
  };
  const protoBytes = Buffer.from(protoHtml, 'utf8');
  const statesObj = {
    policy: 'states-v1',
    prototype: designContentDigest(protoBytes),
    screens: {
      home: {
        widths: [1920, 1440, 1000, 375],
        machines: ['减少动态', '慢机器', '手机打字'],
        openMs: 320,
        idleCpu: 2,
        overflow: 0,
        status: 'passed',
      },
    },
  };
  const files = new Map<string, Buffer>([
    ['design.json', Buffer.from(JSON.stringify(manifest), 'utf8')],
    ['思路.md', Buffer.from('# 发布中心设计思路（V1）\n\n对齐已拍板草稿。\n', 'utf8')],
    ['交付说明.md', Buffer.from('# 发布中心交付说明（V1）\n\n已核对源草稿。\n', 'utf8')],
    ['dist/index.html', protoBytes],
    ['checks/result.json', Buffer.from(JSON.stringify({ total: 1, passed: 1, items: [{ name: '结构核对', pass: true }] }), 'utf8')],
    ['checks/states.json', Buffer.from(JSON.stringify(statesObj), 'utf8')],
  ]);
  for (const [k, v] of Object.entries(extra)) {
    files.set(k, typeof v === 'string' ? Buffer.from(v, 'utf8') : v);
  }
  return { manifest, files, protoBytes };
}

describe('草稿到正式稿全链路保真闭环（Phase 1-3）', () => {
  it('拍板转需求自动冻结不可篡改的 sourceAnchor，并在 handoffSnapshot、DesignRequirement 与 MCP/REST 保真接口中全链路贯通', async () => {
    const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cds-fidelity-ws-'));
    tmpDirs.push(storeDir);
    const workspace = new DesignWorkspaceService(new FileProjectRevisionStore<DesignWorkspaceCommit>(storeDir));
    const boards = new DesignBoardService(undefined, {
      promoteBrief: (projectId, actor, input) => workspace.promoteBoardFrameBrief(projectId, actor, input),
    });

    const created = await boards.create('prd-agent', humanActor, {
      title: '发布中心无横线草稿',
      topicKey: 'release-center-fidelity',
      frames: [
        {
          code: '01-release',
          order: 1,
          title: '发布中心主视图',
          width: 1280,
          height: 800,
          html: SOURCE_DRAFT_HTML,
        },
      ],
    });
    const boardId = created.board.id;

    // 拍板转需求 -> 自动冻结 sourceAnchor
    const promoted = await boards.decideFrame('prd-agent', humanActor, boardId, '01-release', {
      action: 'promote-requirement',
      designKey: 'release/center-v1',
    });
    const handoffRev = promoted.result.handoffRevision!;
    expect(handoffRev).toBeGreaterThan(0);

    // 后续修改草稿不污染冻结快照
    await boards.upsertFrame('prd-agent', humanActor, boardId, {
      expectedRevision: promoted.board.revision,
      code: '01-release',
      title: '发布中心主视图（后续改动）',
      width: 1280,
      height: 800,
      html: DRIFTED_CANDIDATE_HTML,
    });

    const snapshot = await boards.handoffSnapshot('prd-agent', humanActor, boardId, handoffRev);
    expect(snapshot.sourceAnchor.policy).toBe(DESIGN_ANCHOR_POLICY);
    expect(snapshot.sourceAnchor.boardId).toBe(boardId);
    expect(snapshot.sourceAnchor.frameCode).toBe('01-release');
    expect(snapshot.sourceAnchor.handoffRevision).toBe(handoffRev);
    expect(snapshot.sourceAnchor.htmlSha256).toBe(computeDesignHtmlSha256(SOURCE_DRAFT_HTML));
    expect(snapshot.sourceAnchor.fingerprint.theme).toBe('light');
    expect(snapshot.sourceAnchor.fingerprint.headingTexts).toContain('发布中心与灰度状态');
    expect(snapshot.sourceAnchor.fingerprint.ctaTexts).toContain('触发生产发布');

    // DesignRequirement 也自动落盘了同一个 sourceAnchor
    const wsData = await workspace.workspace('prd-agent', humanActor);
    const req = wsData.requirements?.find(r => r.designKey === 'release/center-v1');
    expect(req?.sourceAnchor?.htmlSha256).toBe(snapshot.sourceAnchor.htmlSha256);

    // 路由规范化覆盖 /boards/:id/fidelity-check 和 /drafts/:id/fidelity-check
    expect(normalizedDesignPath(`/api/projects/prd-agent/design/boards/${boardId}/fidelity-check`)).toBe(
      '/api/projects/:projectId/design/boards/:boardId/fidelity-check',
    );
    expect(normalizedDesignPath(`/api/projects/prd-agent/design/drafts/${boardId}/fidelity-check`)).toBe(
      '/api/projects/:projectId/design/boards/:boardId/fidelity-check',
    );

    // MCP 工具 cds_draft_fidelity_check 对照冻结快照：忠实页面通过，漂移页面被拦截
    const passRpc = await handleDesignBoardMcpRpc('prd-agent', humanActor, boards, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'cds_draft_fidelity_check',
        arguments: {
          boardId,
          handoffRevision: handoffRev,
          candidateHtml: SOURCE_DRAFT_HTML,
        },
      },
    });
    const passPayload = JSON.parse((passRpc.body as { result: { content: Array<{ text: string }> } }).result.content[0].text);
    expect(passPayload.report.status).toBe('passed');
    expect(passPayload.report.overallScore).toBe(100);
    expect(passPayload.report.unexplainedDrifts).toEqual([]);

    const failRpc = await handleDesignBoardMcpRpc('prd-agent', humanActor, boards, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'cds_draft_fidelity_check',
        arguments: {
          boardId,
          handoffRevision: handoffRev,
          candidateHtml: DRIFTED_CANDIDATE_HTML,
        },
      },
    });
    const failPayload = JSON.parse((failRpc.body as { result: { content: Array<{ text: string }> } }).result.content[0].text);
    expect(failPayload.report.status).toBe('failed');
    expect(failPayload.report.overallScore).toBeLessThan(80);
    expect(failPayload.report.unexplainedDrifts.length).toBeGreaterThanOrEqual(3);
  });

  it('G-15 源草稿保真门禁：老稿件不误伤；关联草稿缺回执、摘要不符、敷衍偏离均拦截，真实达标后放行', () => {
    const anchor = buildDesignSourceAnchor({
      boardId: 'BRD-ANCHOR',
      sheetId: 'sheet-1',
      frameId: 'f1',
      frameCode: '01-release',
      frameTitle: '发布中心主视图',
      boardRevision: 2,
      handoffRevision: 5,
      capturedAt: '2026-12-27T12:00:00.000Z',
      width: 1280,
      height: 800,
      html: SOURCE_DRAFT_HTML,
    });

    // 1. 不关联源草稿的老稿件 -> 零 G-15 问题
    const legacy = minimalGatePackageFiles(SOURCE_DRAFT_HTML);
    const legacyIssues = inspectDesignPublication(
      { manifest: legacy.manifest, archiveBytes: 12000, files: legacy.files, indexedFiles: [], screens: legacy.manifest.screens, acceptance: legacy.manifest.acceptance },
      { history: [], privateHosts: [] },
    );
    expect(legacyIssues.filter(i => i.rule === 'G-15')).toEqual([]);

    // 2. 关联源草稿但缺 checks/fidelity.json -> 拦截 G-15
    const missingIssues = inspectDesignPublication(
      { manifest: legacy.manifest, archiveBytes: 12000, files: legacy.files, indexedFiles: [], screens: legacy.manifest.screens, acceptance: legacy.manifest.acceptance },
      { history: [], privateHosts: [], sourceAnchor: anchor },
    );
    expect(missingIssues.some(i => i.rule === 'G-15' && i.message.includes('checks/fidelity.json'))).toBe(true);

    // 3. 携带敷衍偏离声明「整体微调」-> 拦截 G-15
    const vagueReport = compareDesignHtmlAgainstAnchor(anchor, SOURCE_DRAFT_HTML, {
      prototypeDigest: designContentDigest(legacy.protoBytes),
    });
    vagueReport.declaredDeviations = [{ dimension: 'layout', what: '整体微调', why: '适当优化' }];
    const vaguePkg = minimalGatePackageFiles(SOURCE_DRAFT_HTML, {
      'checks/fidelity.json': JSON.stringify(vagueReport),
    });
    const vagueIssues = inspectDesignPublication(
      { manifest: vaguePkg.manifest, archiveBytes: 12000, files: vaguePkg.files, indexedFiles: [], screens: vaguePkg.manifest.screens, acceptance: vaguePkg.manifest.acceptance },
      { history: [], privateHosts: [], sourceAnchor: anchor },
    );
    expect(vagueIssues.some(i => i.rule === 'G-15' && i.message.includes('敷衍'))).toBe(true);

    // 4. 真实通过且摘要与锚点一致 -> G-15 放行
    const validReport = compareDesignHtmlAgainstAnchor(anchor, SOURCE_DRAFT_HTML, {
      prototypeDigest: designContentDigest(legacy.protoBytes),
      deviations: [
        { dimension: 'layout', what: '将右侧卡片改为自适应最小宽度 280px 栅格', why: '避免 1000px 窄屏时卡片文案被挤折行' },
      ],
    });
    expect(validReport.policy).toBe(DESIGN_FIDELITY_POLICY);
    expect(validReport.status).toBe('passed');
    const okPkg = minimalGatePackageFiles(SOURCE_DRAFT_HTML, {
      'checks/fidelity.json': JSON.stringify(validReport),
    });
    const okIssues = inspectDesignPublication(
      { manifest: okPkg.manifest, archiveBytes: 12000, files: okPkg.files, indexedFiles: [], screens: okPkg.manifest.screens, acceptance: okPkg.manifest.acceptance },
      { history: [], privateHosts: [], sourceAnchor: anchor },
    );
    // 5. LLMGW 真实事故回归：缺失侧栏导航项 + 擅加全屏暗色遮罩弹窗（.a3-scrim）+ 多屏某屏不达标均须被拦截
    const navSourceHtml = `<!doctype html><html data-theme="light"><body><aside><nav><a href="#1">概览</a><a href="#2">请求记录</a><a href="#3">防中断检查</a><a href="#4">提醒与控制台</a></nav></aside><main><h1>请求记录</h1><button>测一下备用方案</button></main></body></html>`;
    const scrimCandidateHtml = `<!doctype html><html data-theme="light"><body><aside><nav><a href="#1">概览</a></nav></aside><main><h1>请求记录</h1><button>测一下备用方案</button></main><div class="a3-scrim" style="position:fixed;inset:0;background:rgba(0,0,0,0.45)"></div></body></html>`;
    const navAnchor = buildDesignSourceAnchor({
      boardId: 'BRD-LLMGW',
      sheetId: 'sheet-6',
      frameId: 'f2',
      frameCode: '02-logs',
      frameTitle: '请求记录',
      boardRevision: 6,
      handoffRevision: 10,
      capturedAt: '2026-12-27T12:00:00.000Z',
      width: 1440,
      height: 900,
      html: navSourceHtml,
    });
    const scrimReport = compareDesignHtmlAgainstAnchor(navAnchor, scrimCandidateHtml);
    expect(scrimReport.status).toBe('failed');
    expect(scrimReport.unexplainedDrifts.some(d => d.id === 'layout-unexpected-scrim')).toBe(true);
    expect(scrimReport.unexplainedDrifts.some(d => d.id === 'nav-items-missing')).toBe(true);

    // 多屏中任意一屏 status=failed，即使综合平均分达标，G-15 也必须阻断
    const multiScreenFailReport = {
      ...validReport,
      overallScore: 90,
      screenReports: [
        { screenId: 's1', frameCode: '01', status: 'passed', overallScore: 98, scores: validReport.scores, unexplainedDrifts: [] },
        { screenId: 's2', frameCode: '02', status: 'failed', overallScore: 72, scores: validReport.scores, unexplainedDrifts: [{ id: 'layout-unexpected-scrim', dimension: 'layout', severity: 'error', summary: '引入全屏遮罩', expected: '纯平分栏', actual: '遮罩弹窗' }] },
      ],
    };
    const msPkg = minimalGatePackageFiles(SOURCE_DRAFT_HTML, {
      'checks/fidelity.json': JSON.stringify(multiScreenFailReport),
    });
    const msIssues = inspectDesignPublication(
      { manifest: msPkg.manifest, archiveBytes: 12000, files: msPkg.files, indexedFiles: [], screens: msPkg.manifest.screens, acceptance: msPkg.manifest.acceptance },
      { history: [], privateHosts: [], sourceAnchor: anchor },
    );
    // 6. 回归：裸 HSL CDS 令牌解析 + sourceFrames 逐屏完整唯一覆盖 + 项目凭据 POST fidelity-check 路由放行
    const cdsHslHtml = `<!doctype html><html data-theme="light"><head><style>:root{--surface-base:30 28% 96%;--primary:24 90% 50%;--foreground:24 20% 15%;}</style></head><body><main><h1>CDS 页面</h1></main></body></html>`;
    const cdsHslFp = extractDesignHtmlFingerprint(cdsHslHtml);
    expect(cdsHslFp.palette.bg).toBe('#f8f5f2');
    expect(cdsHslFp.palette.accent).toBe('#f2690d');

    const partialMultiManifest = {
      ...okPkg.manifest,
      sourceBoard: 'BRD-ANCHOR',
      sourceFrames: [
        { screenId: 'home', frameCode: '01-release' },
        { screenId: 'detail', frameCode: '02-detail' },
      ],
    };
    const missingScreenReportsIssues = inspectDesignPublication(
      { manifest: partialMultiManifest, archiveBytes: 12000, files: okPkg.files, indexedFiles: [], screens: okPkg.manifest.screens, acceptance: okPkg.manifest.acceptance },
      { history: [], privateHosts: [], sourceAnchor: anchor },
    );
    expect(missingScreenReportsIssues.some(i => i.rule === 'G-15' && i.message.includes('逐屏结果数量'))).toBe(true);

    const noBoardFramesManifest = {
      ...okPkg.manifest,
      sourceFrames: [{ screenId: 'home', frameCode: '01-release' }],
    };
    const noBoardIssues = inspectDesignPublication(
      { manifest: noBoardFramesManifest, archiveBytes: 12000, files: okPkg.files, indexedFiles: [], screens: okPkg.manifest.screens, acceptance: okPkg.manifest.acceptance },
      { history: [], privateHosts: [] },
    );
    expect(noBoardIssues.some(i => i.rule === 'G-15' && i.message.includes('sourceFrames'))).toBe(true);

    const mockReq = {
      method: 'POST',
      path: '/api/projects/prd-agent/design/boards/BRD-TEST/fidelity-check',
      get: () => undefined,
      query: {},
    } as unknown as Parameters<typeof projectKeyAllowsRequest>[0];
    const mockKey = {
      id: 'pk-1',
      projectId: 'prd-agent',
      scopes: ['read', 'write'],
      agentKeyCollaboration: false,
    } as unknown as Parameters<typeof projectKeyAllowsRequest>[1];
    const mockState = {
      getProject: (id: string) => ({ id, mirror: false, gitRepoUrl: 'https://example.com/repo.git' }),
      getProjects: () => [{ id: 'prd-agent', mirror: false, gitRepoUrl: 'https://example.com/repo.git' }],
    } as unknown as Parameters<typeof projectKeyAllowsRequest>[2];
    expect(projectKeyAllowsRequest(mockReq, mockKey, mockState)).toBe(true);
  });

  it('Phase 3：模板直读项目真实 CSS Token 且通过 strict 校验，fidelity.mjs CLI 端到端产出合法 checks/fidelity.json', async () => {
    const canonical = extractCanonicalProjectCssTokens('FW-CDS-UI');
    expect(canonical.liveSynced).toBe(true);
    expect(canonical.tokenCount).toBeGreaterThanOrEqual(20);

    const tpl = buildFrameworkCodeTemplate('prd-agent', undefined, {
      frameworkId: 'FW-CDS-UI',
      featureTitle: '发布中心健康总览',
    });
    expect(tpl.canonicalTokenSource.liveSynced).toBe(true);
    expect(tpl.codeFramework.htmlPrototypeTemplate).toContain('data-cds-token-source="canonical"');

    // 自身生成的模板必须 0 错误 0 警告通过 strict 校验
    const selfCheck = validateFrameworkCode('prd-agent', undefined, {
      frameworkId: 'FW-CDS-UI',
      html: tpl.codeFramework.htmlPrototypeTemplate,
      strict: true,
    });
    expect(selfCheck.passed).toBe(true);
    expect(selfCheck.errorCount).toBe(0);
    expect(selfCheck.warningCount).toBe(0);

    // 密集 <hr> 分割线触发 G-BORDERLESS-DIVIDERS 告警
    const denseHrCheck = validateFrameworkCode('prd-agent', undefined, {
      frameworkId: 'FW-CDS-UI',
      html: tpl.codeFramework.htmlPrototypeTemplate.replace('</main>', '<hr/><hr/><hr/><hr/><hr/></main>'),
    });
    expect(denseHrCheck.issues.some(i => i.ruleId === 'G-BORDERLESS-DIVIDERS')).toBe(true);

    // 本地 CLI fidelity.mjs 端到端实测
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cds-fidelity-cli-'));
    tmpDirs.push(dir);
    await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
    await fs.writeFile(path.join(dir, 'dist/index.html'), SOURCE_DRAFT_HTML, 'utf8');
    await fs.writeFile(
      path.join(dir, 'design.json'),
      JSON.stringify({ project: 'prd-agent', title: '测试稿', prototype: 'dist/index.html', sourceBoard: 'BRD-CLI01' }),
      'utf8',
    );
    const anchor = buildDesignSourceAnchor({
      boardId: 'BRD-CLI01',
      sheetId: 'sheet-1',
      frameId: 'f1',
      frameCode: '01-release',
      frameTitle: '发布中心主视图',
      boardRevision: 1,
      handoffRevision: 3,
      capturedAt: '2026-12-27T12:00:00.000Z',
      width: 1280,
      height: 800,
      html: SOURCE_DRAFT_HTML,
    });
    const anchorFile = path.join(dir, 'anchor.json');
    await fs.writeFile(anchorFile, JSON.stringify({ sourceAnchor: anchor }), 'utf8');

    const cliScript = path.resolve('..', '.claude/skills/cds/scripts/design/fidelity.mjs');
    const stdout = execFileSync(process.execPath, [cliScript, '--dir', dir, '--anchor-file', anchorFile, '--no-render'], {
      encoding: 'utf8',
    });
    const parsedOut = JSON.parse(stdout.trim());
    expect(parsedOut.fidelity).toBe('passed');
    expect(parsedOut.overallScore).toBe(100);
    const savedReceipt = JSON.parse(await fs.readFile(path.join(dir, 'checks/fidelity.json'), 'utf8'));
    expect(savedReceipt.policy).toBe('fidelity-v1');
    expect(savedReceipt.prototype).toBe(designContentDigest(Buffer.from(SOURCE_DRAFT_HTML, 'utf8')));
    expect(savedReceipt.anchor.boardId).toBe('BRD-CLI01');

    // Playwright 真机渲染模式：对动态 JS 渲染的 SPA（空 <div id="root">）进行真实 DOM + 视觉像素相似度核验
    const spaDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cds-fidelity-spa-'));
    tmpDirs.push(spaDir);
    await fs.mkdir(path.join(spaDir, 'dist'), { recursive: true });
    const spaHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8" /><style>
      :root { --surface-base: #f7f5f0; --surface-raised: #ffffff; --foreground: #1f1d1a; --primary: #f26d0d; }
      body { margin: 0; background: var(--surface-base); color: var(--foreground); font-family: sans-serif; }
      .shell { display: grid; grid-template-columns: 220px 1fr; min-height: 100vh; }
      .cards { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
      .card { background: var(--surface-raised); border-radius: 10px; padding: 16px; }
    </style></head><body><div id="root"></div><script type="module">
      document.getElementById('root').innerHTML = ${JSON.stringify(
        SOURCE_DRAFT_HTML.match(/<body>([\s\S]*?)<\/body>/i)?.[1] ?? '',
      )};
    </script></body></html>`;
    await fs.writeFile(path.join(spaDir, 'dist/index.html'), spaHtml, 'utf8');
    await fs.writeFile(
      path.join(spaDir, 'design.json'),
      JSON.stringify({
        project: 'prd-agent',
        title: 'SPA 真机对账测试',
        prototype: 'dist/index.html',
        sourceBoard: 'BRD-SPA01',
        screens: [{ id: 'home', name: '发布中心首页', route: '#/home', viewport: 'desktop', themes: ['light'], entryReadySelector: 'main' }],
      }),
      'utf8',
    );
    const spaAnchorFile = path.join(spaDir, 'anchor.json');
    await fs.writeFile(
      spaAnchorFile,
      JSON.stringify({ sourceAnchor: { ...anchor, boardId: 'BRD-SPA01' }, sourceHtml: SOURCE_DRAFT_HTML }),
      'utf8',
    );
    const spaOut = execFileSync(process.execPath, [cliScript, '--dir', spaDir, '--anchor-file', spaAnchorFile, '--render'], {
      encoding: 'utf8',
    });
    const parsedSpa = JSON.parse(spaOut.trim());
    expect(parsedSpa.renderMode).toBe('playwright');
    expect(parsedSpa.fidelity).toBe('passed');
    expect(parsedSpa.scores.visual).toBeGreaterThanOrEqual(90);
  });

  it('Phase 2 Chromium 实测：「与源草稿对账」卷帘拉杆/叠影/并排、偏离清单与视觉验收弹窗卷帘拉杆在浅深双主题及 375px 零横向溢出', async () => {
    const anchor = buildDesignSourceAnchor({
      boardId: 'BRD-UI99',
      sheetId: 'sheet-1',
      frameId: 'f1',
      frameCode: '01-release',
      frameTitle: '发布中心主视图',
      boardRevision: 2,
      handoffRevision: 6,
      capturedAt: '2026-12-27T12:00:00.000Z',
      width: 1280,
      height: 800,
      html: SOURCE_DRAFT_HTML,
    });
    const report = compareDesignHtmlAgainstAnchor(anchor, SOURCE_DRAFT_HTML, {
      prototypeDigest: computeDesignHtmlSha256(SOURCE_DRAFT_HTML),
      deviations: [
        { dimension: 'layout', what: '顶部筛选按钮增加自动换行防窄屏遮挡', why: '保证 375px 移动端工具条不产生横向滚动' },
      ],
    });

    // 1x1 tiny PNG data URLs for VisualComparison swipe test
    const pngA = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const pngB = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

    const cssContent = await fs.readFile(
      path.resolve('web/src/pages/design-workspace/design-v17-acceptance.css'),
      'utf8',
    );
    const bundle = await build({
      stdin: {
        resolveDir: path.resolve('web'),
        loader: 'tsx',
        contents: `
          import { createRoot } from 'react-dom/client';
          import { MemoryRouter } from 'react-router-dom';
          import { DesignSourceFidelityPanel } from './src/pages/design-workspace/DesignSourceFidelityPanel';
          import { DesignVisualAcceptance } from './src/pages/design-workspace/DesignVisualAcceptance';

          const anchor = ${JSON.stringify(anchor)};
          const report = ${JSON.stringify(report)};
          const sourceHtml = ${JSON.stringify(SOURCE_DRAFT_HTML)};

          const version = {
            version: 1,
            title: '发布中心正式稿',
            sourceCommit: '1111111111111111111111111111111111111111',
            sha256: 'a'.repeat(64),
            prototypeId: 'proto-1',
            createdAt: '2026-12-27T12:00:00.000Z',
            publisher: { id: 'basic:admin', label: '管理员' },
            rationale: '思路',
            screens: [{ id: 'home', name: '发布中心首页', route: '#/home', viewport: 'desktop', themes: ['light', 'dark'], impl: '/release' }],
            acceptance: [],
            spec: {},
            resolves: {},
            renders: { home: { light: { id: 'ref-light', sha256: 'b'.repeat(64) }, dark: { id: 'ref-dark', sha256: 'b'.repeat(64) } } },
            sourceAnchor: anchor,
            fidelityReport: report,
          };
          const entry = {
            id: 'DSN-TEST01',
            projectId: 'prd-agent',
            createdAt: '2026-12-27T12:00:00.000Z',
            updatedAt: '2026-12-27T12:00:00.000Z',
            versions: [version],
            comments: [],
            runs: [{
              id: 'run-1', version: 1, pullRequest: 1, commit: '1111111111111111111111111111111111111111',
              previewUrl: 'https://example.com', createdAt: '2026-12-27T12:00:00.000Z', verdict: 'needs_evidence',
              cells: [], issues: {},
              visual: {
                'home/desktop-light': { imageId: 'impl-light', by: 'basic:admin', at: '2026-12-27T12:00:00.000Z', checks: {} },
                'home/desktop-dark': { imageId: 'impl-dark', by: 'basic:admin', at: '2026-12-27T12:00:00.000Z', checks: {} },
              },
            }],
          };

          function App() {
            return (
              <MemoryRouter>
                <div style={{ padding: '16px', maxWidth: '100%', boxSizing: 'border-box' }}>
                  <DesignSourceFidelityPanel
                    entry={entry}
                    version={version}
                    initialSourceHtml={sourceHtml}
                    candidateHtml={sourceHtml}
                  />
                  <DesignVisualAcceptance
                    entry={entry}
                    version={version}
                    run={entry.runs[0]}
                    busy={false}
                    writable={false}
                    command={async () => false}
                    onRule={() => {}}
                  />
                </div>
              </MemoryRouter>
            );
          }

          createRoot(document.getElementById('root')!).render(<App />);
        `,
      },
      alias: { '@': path.resolve('web/src') },
      define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
      loader: { '.css': 'empty', '.svg': 'dataurl' },
      jsx: 'automatic',
      bundle: true,
      write: false,
      format: 'esm',
    });

    const appJs = bundle.outputFiles[0]!.text;
    const browser = await chromium.launch(
      process.env.CDS_CHROMIUM_PATH
        ? { executablePath: process.env.CDS_CHROMIUM_PATH }
        : { channel: 'chrome' },
    );
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const errors: string[] = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.pathname === '/app.js') {
          return route.fulfill({ contentType: 'text/javascript', body: appJs });
        }
        if (url.pathname.includes('/artifacts/ref-')) {
          return route.fulfill({ contentType: 'image/png', body: Buffer.from(pngA.split(',')[1]!, 'base64') });
        }
        if (url.pathname.includes('/artifacts/impl-')) {
          return route.fulfill({ contentType: 'image/png', body: Buffer.from(pngB.split(',')[1]!, 'base64') });
        }
        if (url.pathname.includes('view=thumbnails')) {
          return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ state: 'ready', completed: 2, total: 2 }) });
        }
        return route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html><html data-theme="light"><head><meta charset="utf-8" /><style>
            :root { --dw-pane: #ffffff; --dw-sunken: #f3efe8; --dw-ink: #1f1d1a; --dw-muted: #6e685f; --dw-line: #e4ded3; --dw-accent: #f26d0d; --dw-link-ink: #c65307; --dw-ok: #059467; --dw-ok-ink: #046c4e; --dw-warn: #c8793b; --dw-danger: #c83232; --dw-danger-text: #a51c1c; }
            [data-theme="dark"] { --dw-pane: #1c1c1a; --dw-sunken: #141413; --dw-ink: #f4f3ef; --dw-muted: #a19d94; --dw-line: #32312d; --dw-accent: #f26d0d; --dw-link-ink: #ff8c3a; --dw-ok: #3fb974; --dw-ok-ink: #5fd694; --dw-warn: #f09a3e; --dw-danger: #e55353; --dw-danger-text: #ff7b7b; }
            body { margin: 0; background: var(--dw-sunken); color: var(--dw-ink); font-family: sans-serif; }
            ${cssContent}
          </style></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`,
        });
      });

      await page.goto('http://127.0.0.1/');
      await page.locator('.dw-fid-panel').waitFor();

      // 1. 结论先行、指标、已声明偏离与默认卷帘拉杆
      expect(await page.locator('.dw-fid-badge').textContent()).toContain('G-15 保真通过');
      expect(await page.locator('.dw-fid-panel').textContent()).toContain('100%');
      expect(await page.locator('.dw-fid-list--deviations').textContent()).toContain('顶部筛选按钮增加自动换行');

      const fidSlider = page.getByLabel('源草稿与正式稿卷帘对比位置');
      await fidSlider.fill('28');
      const clipAfter = await page.locator('.dw-fid-layer--top').evaluate(el => (el as HTMLElement).style.clipPath);
      expect(clipAfter).toBe('inset(0px 0px 0px 28%)');

      // 切换半透明叠影 & 并排对照
      await page.getByRole('button', { name: '半透明叠影' }).click();
      expect(await page.getByLabel('正式稿叠影透明度').isVisible()).toBe(true);
      await page.getByRole('button', { name: '并排对照' }).click();
      expect(await page.locator('.dw-fid-pair').isVisible()).toBe(true);
      await page.getByRole('button', { name: '卷帘拉杆' }).click();

      // 2. 视觉验收弹窗的卷帘拉杆对比
      await page.locator('button[data-action="visual-open"]').first().click();
      await page.locator('.dw-vc').waitFor();
      const modalSwipeBtn = page.locator('.dw-vc').getByRole('button', { name: '卷帘拉杆' });
      await modalSwipeBtn.click();
      const modalSlider = page.getByLabel('对照图与实现图卷帘位置');
      await modalSlider.fill('72');
      const modalClip = await page.locator('.dw-vc-swipe img').nth(1).evaluate(el => (el as HTMLElement).style.clipPath);
      expect(modalClip).toBe('inset(0px 0px 0px 72%)');
      await page.keyboard.press('Escape');

      // 3. 深色主题切换 + 375x812 手机视口零横向溢出
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
      await page.setViewportSize({ width: 375, height: 812 });
      const overflowPx = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflowPx).toBeLessThanOrEqual(1);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  it('LLMGW 实测回归：双主题浅色页不误判深色、HTML 哈希与服务端 trim 一致、识别 Link 主按钮且精准拦下缺失导航与原生灰底按钮', async () => {
    // 1. 双主题浅色页含 [data-theme="dark"] CSS 块时，服务端不能误判为 dark，且 CRLF / 尾随换行哈希一致
    const dualThemeLight = `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head><style>
  :root, [data-theme='light'] { --bg-page: #f8fafc; --bg-surface: #ffffff; --text-primary: #111827; --accent-fill: #7c3aed; }
  [data-theme='dark'] { --bg-page: #03080a; --bg-surface: #0c1114; --text-primary: #fcfcfe; --accent-fill: #7c3aed; }
  body { margin: 0; background: var(--bg-page); color: var(--text-primary); display: flex; min-height: 100vh; }
  aside.sb { width: 220px; min-height: 100vh; display: flex; flex-direction: column; }
  main { flex: 1; padding: 24px; }
  .a3-btn.is-primary { display: inline-block; background: #7c3aed; color: #fff; padding: 8px 14px; border: 0; text-decoration: none; }
  .bars { display: flex; gap: 4px; align-items: flex-end; height: 80px; }
  .bar { width: 24px; height: 48px; background: #cbd5e1; }
</style></head>
<body>
  <aside class="sb">
    <a href="#/1">对话</a><a href="#/2">概览</a><a href="#/3">请求记录</a><a href="#/4">调用方</a><a href="#/5">公开模型</a>
    <a href="#/6">上游</a><a href="#/7">接入密钥</a><a href="#/8">学习中心</a><a href="#/9">团队与成员</a><a href="#/10">预算与用量</a>
    <a href="#/11">审计</a><a href="#/12">防中断检查</a><a href="#/13">服务网关设置</a><a href="#/14">提醒与控制台</a><a href="#/15">提交缺陷</a>
  </aside>
  <main>
    <h1>概览</h1>
    <button class="a3-btn is-primary" type="button">排查失败请求</button>
    <div class="bars">${'<div class="bar"></div>'.repeat(24)}</div>
  </main>
</body>
</html>\r\n`;

    const fpLight = extractDesignHtmlFingerprint(dualThemeLight);
    expect(fpLight.theme).toBe('light');
    expect(fpLight.palette.dark).toBe(false);
    expect(fpLight.palette.bg).toBe('#f8fafc');
    expect(fpLight.palette.accent).toBe('#7c3aed');
    expect(computeDesignHtmlSha256(dualThemeLight)).toBe(computeDesignHtmlSha256(dualThemeLight.replace(/\r\n/g, '\n').trim()));

    // 1b. 仅定义在 [data-theme='dark'] 中的变量不得回流到浅色帧；详情抽屉 <aside class="a3-drawer"> 不混入导航清单
    const darkOnlyVarHtml = `<!doctype html><html data-theme="light"><head><style>[data-theme='dark'] { --surface-base: #010203; --primary: #00ff00; }</style></head><body><aside class="sb"><a href="#/a">概览</a><a href="#/b">设置</a></aside><aside class="a3-drawer"><button>关闭抽屉</button><button>再测一次</button></aside><main><h1>页</h1></main></body></html>`;
    const fpScoped = extractDesignHtmlFingerprint(darkOnlyVarHtml);
    expect(fpScoped.palette.bg).not.toBe('#010203');
    expect(fpScoped.navItems).toEqual(['概览', '设置']);

    // 2. 服务端静态对账：15 项侧栏丢 2 项（13/15 = 86.7%）必须作为 error 拦下，且 h1 同名不能掩盖侧栏缺失
    const anchor = buildDesignSourceAnchor({
      boardId: 'BRD-LLMGW',
      sheetId: 'sheet-6',
      frameId: 'f1',
      frameCode: '01-overview-quiet',
      frameTitle: '01 · 概览',
      boardRevision: 1,
      handoffRevision: 0,
      capturedAt: '2026-12-27T12:00:00.000Z',
      width: 1440,
      height: 900,
      html: dualThemeLight,
    });
    const missingNavHtml = dualThemeLight
      .replace('<a href="#/12">防中断检查</a>', '')
      .replace('<a href="#/14">提醒与控制台</a>', '')
      .replace('<h1>概览</h1>', '<h1>防中断检查</h1>');
    const serverMissingNav = compareDesignHtmlAgainstAnchor(anchor, missingNavHtml);
    expect(serverMissingNav.status).toBe('failed');
    expect(serverMissingNav.unexplainedDrifts.some(d => d.id === 'nav-items-missing' && d.severity === 'error')).toBe(true);
    // 2b. 其他 screenId 的偏离声明不得豁免当前画面
    const wrongScreenScope = compareDesignHtmlAgainstAnchor(anchor, missingNavHtml, {
      screenId: 'overview',
      deviations: [{ screenId: 'other-screen', driftId: 'nav-items-missing', dimension: 'layout', what: '仅其他页收起侧栏', why: '另一页为全屏模式' }],
    });
    expect(wrongScreenScope.unexplainedDrifts.some(d => d.id === 'nav-items-missing')).toBe(true);

    // 3. fidelity.mjs --render 真机对账：
    //    (a) 合法 React <a class="a3-btn is-primary"> 主按钮不误报 #f26d0d，直接通过；
    //    (b) 漂移版（丢 2 项侧栏 + 浏览器原生灰底按钮 + 12 粗柱条）被阻断并命中全部真实根因
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cds-fidelity-llmgw-reg-'));
    tmpDirs.push(dir);
    const alignedDir = path.join(dir, 'aligned');
    const driftedDir = path.join(dir, 'drifted');
    await fs.mkdir(path.join(alignedDir, 'dist'), { recursive: true });
    await fs.mkdir(path.join(driftedDir, 'dist'), { recursive: true });

    const manifest = {
      project: 'prd-agent',
      title: 'LLMGW 回归测试',
      prototype: 'dist/index.html',
      screens: [{ id: 'overview', name: '概览', route: '#/', viewport: 'desktop', themes: ['light'], entryReadySelector: 'main' }],
    };
    const anchorPayload = {
      boardId: 'BRD-LLMGW',
      sheetId: 'sheet-6',
      primaryAnchor: anchor,
      pairs: [{ screenId: 'overview', frameCode: '01-overview-quiet', frameTitle: '01 · 概览', anchor, sourceHtml: dualThemeLight }],
    };
    const anchorFile = path.join(dir, 'anchor.json');
    await fs.writeFile(anchorFile, JSON.stringify(anchorPayload), 'utf8');

    // (a) Aligned candidate uses <a class="a3-btn is-primary"> instead of <button>
    const alignedHtml = dualThemeLight.replace(
      '<button class="a3-btn is-primary" type="button">排查失败请求</button>',
      '<a class="a3-btn is-primary" href="#/logs">排查失败请求</a>',
    );
    await fs.writeFile(path.join(alignedDir, 'design.json'), JSON.stringify(manifest), 'utf8');
    await fs.writeFile(path.join(alignedDir, 'dist', 'index.html'), alignedHtml, 'utf8');

    const repoRoot = path.resolve(process.cwd(), '..');
    const fidelityScript = path.join(repoRoot, '.claude', 'skills', 'cds', 'scripts', 'design', 'fidelity.mjs');
    const alignedOut = execFileSync(
      process.execPath,
      [fidelityScript, '--dir', alignedDir, '--anchor-file', anchorFile, '--render', '--checkout', repoRoot],
      { encoding: 'utf8' },
    );
    const alignedSummary = JSON.parse(alignedOut.trim().split('\n').pop()!);
    expect(alignedSummary.fidelity).toBe('passed');
    expect(alignedSummary.scores.palette).toBe(100);
    expect(alignedSummary.overallScore).toBeGreaterThanOrEqual(95);

    // (b) Drifted candidate: missing 2 nav items + unstyled UA button + 12 fat bars
    const driftedHtml = dualThemeLight
      .replace('<a href="#/12">防中断检查</a>', '')
      .replace('<a href="#/14">提醒与控制台</a>', '')
      .replace('<h1>概览</h1>', `<h1>概览</h1>
        <button type="button">未样式化原生按钮</button>
        <button type="button" style="color-scheme:dark" disabled>深色原生按钮</button>
        <button type="button" style="background:ButtonFace;border:0;border-radius:8px">已定制的灰色按钮</button>
        <button type="button" hidden>隐藏按钮</button>`)
      .replace('<div class="bar"></div>'.repeat(24), '<div class="bar" style="width:55px"></div>'.repeat(12));
    await fs.writeFile(path.join(driftedDir, 'design.json'), JSON.stringify(manifest), 'utf8');
    await fs.writeFile(path.join(driftedDir, 'dist', 'index.html'), driftedHtml, 'utf8');

    let driftedFailed = false;
    try {
      execFileSync(
        process.execPath,
        [fidelityScript, '--dir', driftedDir, '--anchor-file', anchorFile, '--render', '--checkout', repoRoot],
        { encoding: 'utf8', stdio: 'pipe' },
      );
    } catch (err: unknown) {
      driftedFailed = (err as { status?: number })?.status === 1;
    }
    expect(driftedFailed).toBe(true);
    const driftedReceipt = JSON.parse(await fs.readFile(path.join(driftedDir, 'checks', 'fidelity.json'), 'utf8'));
    const driftIds = driftedReceipt.unexplainedDrifts.map((d: { id: string }) => d.id);
    expect(driftIds).toContain('nav-items-missing');
    expect(driftIds).toContain('layout-unstyled-controls');
    expect(driftedReceipt.unexplainedDrifts.find((d: { id: string }) => d.id === 'layout-unstyled-controls').actual)
      .toBe('2 个原生灰底按钮');
    expect(driftIds).toContain('layout-chart-density-drift');

    // (c) 显式标记的黑色主按钮（无根强调色变量）改为浅灰时，不得退回默认橙色掩盖漂移
    const monoSrcHtml = `<!doctype html><html data-theme="light"><head><style>body{margin:0;background:#fff;color:#111}.a3-btn.is-primary{background:#111111;color:#fff;border:0;padding:8px 14px}</style></head><body><main><h1>极简控制台</h1><button class="a3-btn is-primary" type="button">立即执行</button></main></body></html>`;
    const monoCandHtml = monoSrcHtml.replace('#111111', '#bbbbbb');
    const monoAnchor = buildDesignSourceAnchor({
      boardId: 'BRD-MONO',
      sheetId: 'sheet-1',
      frameId: 'm1',
      frameCode: '01-mono',
      frameTitle: '极简黑按钮',
      boardRevision: 1,
      handoffRevision: 0,
      capturedAt: '2026-12-27T12:00:00.000Z',
      width: 1280,
      height: 800,
      html: monoSrcHtml,
    });
    const monoDir = path.join(dir, 'mono');
    await fs.mkdir(path.join(monoDir, 'dist'), { recursive: true });
    await fs.writeFile(path.join(monoDir, 'design.json'), JSON.stringify(manifest), 'utf8');
    await fs.writeFile(path.join(monoDir, 'dist', 'index.html'), monoCandHtml, 'utf8');
    const monoAnchorFile = path.join(dir, 'mono-anchor.json');
    await fs.writeFile(
      monoAnchorFile,
      JSON.stringify({
        boardId: 'BRD-MONO',
        primaryAnchor: monoAnchor,
        pairs: [{ screenId: 'overview', frameCode: '01-mono', frameTitle: '极简黑按钮', anchor: monoAnchor, sourceHtml: monoSrcHtml }],
      }),
      'utf8',
    );
    let monoFailed = false;
    try {
      execFileSync(
        process.execPath,
        [fidelityScript, '--dir', monoDir, '--anchor-file', monoAnchorFile, '--render', '--checkout', repoRoot],
        { encoding: 'utf8', stdio: 'pipe' },
      );
    } catch (err: unknown) {
      monoFailed = (err as { status?: number })?.status === 1;
    }
    expect(monoFailed).toBe(true);
    const monoReceipt = JSON.parse(await fs.readFile(path.join(monoDir, 'checks', 'fidelity.json'), 'utf8'));
    expect(monoReceipt.unexplainedDrifts.some((d: { id: string; expected: string; actual: string }) => d.id === 'palette-accent-drift' && d.expected === '#111111' && d.actual === '#bbbbbb')).toBe(true);
  }, 30_000);

  it('真实线上预览页保真（--live-url）与 0.27.38 实测反馈修复：BOM 兼容、summary CTA、exemptLabels 精细豁免、溢出/黑三角探针与 V-01..V-10 实测证据', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cds-live-url-fidelity-'));
    tmpDirs.push(dir);
    await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
    await fs.mkdir(path.join(dir, 'tools'), { recursive: true });

    const protoHtml = `<!doctype html>
<html lang="zh-CN" data-theme="light"><head><meta charset="utf-8" /><style>
  body { margin: 0; background: #f8fafc; color: #111827; font-family: sans-serif; display: flex; min-height: 100vh; }
  aside.sb { width: 200px; min-height: 100vh; display: flex; flex-direction: column; padding: 12px; gap: 6px; }
  main { flex: 1; padding: 20px; }
  .a3-btn.is-primary { background: #7c3aed; color: #fff; border: 0; padding: 8px 14px; text-decoration: none; display: inline-block; }
  details summary { list-style: none; cursor: pointer; }
</style></head><body>
  <aside class="sb"><a href="#/">概览</a><a href="#/logs">请求记录</a><a href="#/gov">防中断检查</a></aside>
  <main>
    <header><details><summary>组织 MAP Internal</summary></details><button type="button">蒋云峰</button><button type="button">关键操作</button><button type="button">排查失败</button></header>
    <h1>概览</h1>
    <a class="a3-btn is-primary" href="#/logs">排查失败请求</a>
    <details><summary>高级选项</summary><p>内容</p></details>
  </main>
</body></html>`;

    const manifest = {
      project: 'prd-agent',
      title: '真实预览页保真测试',
      prototype: 'dist/index.html',
      screens: [
        { id: 'overview', name: '概览', route: '#/', impl: '/overview', viewport: 'desktop', themes: ['light'] },
        { id: 'overview-phone', name: '概览手机', route: '#/', impl: '/phone-broken', viewport: 'phone', themes: ['light'] },
      ],
    };
    await fs.writeFile(path.join(dir, 'design.json'), JSON.stringify(manifest), 'utf8');
    await fs.writeFile(path.join(dir, 'dist', 'index.html'), protoHtml, 'utf8');

    // 带 Windows UTF-8 BOM 的偏离声明，仅精细豁免「蒋云峰」脱敏，不得打包放过其他真实缺失按钮
    const bomDev = '\uFEFF' + JSON.stringify({
      deviations: [
        {
          screenId: 'overview',
          dimension: 'copy',
          exemptLabels: ['蒋云峰'],
          what: '将演示账号姓名蒋云峰脱敏为演示管理员',
          why: '对外展示需去除个人真实姓名',
        },
      ],
    });
    await fs.writeFile(path.join(dir, 'tools', 'fidelity-deviations.json'), bomDev, 'utf8');

    // 启动真实本地 HTTP 预览服务：/overview 干净匹配（脱敏蒋云峰为演示管理员），/phone-broken 故意带横向溢出 + 原生黑三角 details
    const liveOkHtml = protoHtml.replace('蒋云峰', '演示管理员');
    const liveBrokenPhoneHtml = protoHtml
      .replace('details summary { list-style: none; cursor: pointer; }', '')
      .replace('<h1>概览</h1>', '<h1>概览</h1><div style="width:900px;height:20px;background:#ccc">超宽溢出块</div>');

    const liveServer = http.createServer((req, res) => {
      const p = (req.url ?? '/').split('?')[0];
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(p === '/phone-broken' ? liveBrokenPhoneHtml : liveOkHtml);
    });
    await new Promise<void>(ok => liveServer.listen(0, '127.0.0.1', ok));
    const port = (liveServer.address() as { port: number }).port;

    try {
      const repoRoot = path.resolve(process.cwd(), '..');
      const fidelityScript = path.join(repoRoot, '.claude', 'skills', 'cds', 'scripts', 'design', 'fidelity.mjs');

      // 1. 干净真页面（overview）应 0 误报通过（识别 summary + 精细豁免 蒋云峰 + UTF-8 BOM 兼容）
      const { stdout: okOut } = await execFileAsync(
        process.execPath,
        [fidelityScript, '--dir', dir, '--live-url', `http://127.0.0.1:${port}`, '--screens', 'overview', '--checkout', repoRoot],
        { encoding: 'utf8' },
      );
      const okSummary = JSON.parse(okOut.trim().split('\n').pop()!);
      expect(okSummary.fidelity).toBe('passed');
      expect(okSummary.overallScore).toBeGreaterThanOrEqual(90);

      const okReport = JSON.parse(await fs.readFile(path.join(dir, 'checks', 'real-page-fidelity.json'), 'utf8'));
      const checks = okReport.screenReports[0].visualChecks;
      // 核对自动产出的全部 V-01..V-10 仅含服务端 parseVisualChecks 允许的 { status, evidence } 键，
      // 通过 concreteVisualEvidence 严检，且未单独执行的 V-02/V-07(浅)/V-08/V-09/V-10 诚实标为 missing
      for (const [vid] of designVisualStandard) {
        const entry = checks[vid as DesignVisualCheckId];
        expect(entry).toBeTruthy();
        expect(Object.keys(entry).sort()).toEqual(['evidence', 'status']);
        expect(concreteVisualEvidence(vid as DesignVisualCheckId, entry.evidence)).toBe(true);
      }
      expect(checks['V-01'].status).toBe('passed');
      expect(checks['V-04'].status).toBe('passed');
      expect(checks['V-07'].status).toBe('missing');
      expect(checks['V-09'].status).toBe('missing');

      // 2. 存在横向溢出 + 原生黑三角 <details> 的手机真页面必须被自动阻断并报精确问题 ID
      let brokenFailed = false;
      try {
        await execFileAsync(
          process.execPath,
          [fidelityScript, '--dir', dir, '--live-url', `http://127.0.0.1:${port}`, '--screens', 'overview-phone', '--checkout', repoRoot],
          { encoding: 'utf8' },
        );
      } catch (err: unknown) {
        brokenFailed = (err as { code?: number })?.code === 1;
      }
      expect(brokenFailed).toBe(true);
      const brokenReport = JSON.parse(await fs.readFile(path.join(dir, 'checks', 'real-page-fidelity.json'), 'utf8'));
      const driftIds = brokenReport.screenReports[0].unexplainedDrifts.map((d: { id: string }) => d.id);
      expect(driftIds).toContain('layout-horizontal-overflow');
      expect(driftIds).toContain('layout-native-details-marker');
      expect(brokenReport.screenReports[0].visualChecks['V-04'].status).toBe('failed');
    } finally {
      liveServer.close();
    }
  }, 30_000);

  it('验收弹窗长清单下 .dw-vc-swipe 与 .dw-fid-stage 卷帘画布在真实 Chromium 布局中不塌陷为 0 高度', async () => {
    const designCss = await fs.readFile(path.resolve('web/src/pages/design-workspace/design.css'), 'utf8');
    const acceptCss = await fs.readFile(path.resolve('web/src/pages/design-workspace/design-v17-acceptance.css'), 'utf8');
    const browser = await chromium.launch(
      process.env.CDS_CHROMIUM_PATH
        ? { executablePath: process.env.CDS_CHROMIUM_PATH }
        : { channel: 'chrome' },
    );
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const svgA = "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='1280' height='800'><rect width='1280' height='800' fill='%23224488'/></svg>";
      const svgB = "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='1280' height='800'><rect width='1280' height='800' fill='%23228844'/></svg>";

      // 1. 复现 Radix DialogContent（max-height + overflow-y:auto CSS Grid）下带 1200px 验收项清单的 .dw-vc-swipe
      await page.setContent(`<!doctype html><html><head><style>${designCss}\n${acceptCss}</style></head><body>
        <div role="dialog" class="dw-modal dw-surface dw-vc" style="position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);display:flex;flex-direction:column;width:1264px;max-height:720px;background:#181a1f;">
          <div style="display:grid;min-height:0px;grid-template-columns:minmax(0px,1fr);overflow-y:auto;gap:16px;padding:24px;">
            <h2>提醒与费用校准 · 桌面深色</h2>
            <div class="dw-vc-mode">对照方式</div>
            <div class="dw-vc-swipe">
              <img width="1280" height="800" src="${svgA}" alt="对照图" />
              <img width="1280" height="800" src="${svgB}" alt="实现图" style="clip-path:inset(0 0 0 50%)" />
              <span class="dw-vc-swipe-tag dw-vc-swipe-tag--left">对照图</span>
              <span class="dw-vc-swipe-tag dw-vc-swipe-tag--right">实现图</span>
              <div class="dw-vc-swipe-line" style="left:50%"><span class="dw-vc-swipe-handle"></span></div>
            </div>
            <h4 id="vc-next">稿件验收项</h4>
            <div style="height:1200px">长验收清单内容</div>
          </div>
        </div>
      </body></html>`);
      const vcSwipeBox = await page.locator('.dw-vc-swipe').boundingBox();
      const vcImg0Box = await page.locator('.dw-vc-swipe img').nth(0).boundingBox();
      const vcImg1Box = await page.locator('.dw-vc-swipe img').nth(1).boundingBox();
      const vcNextBox = await page.locator('#vc-next').boundingBox();
      expect(vcSwipeBox?.height ?? 0).toBeGreaterThanOrEqual(500);
      expect(vcImg0Box?.height ?? 0).toBeGreaterThanOrEqual(500);
      expect(vcImg1Box?.height ?? 0).toBeGreaterThanOrEqual(500);
      // 必须真实撑开 CSS Grid 行轨，不得与下方「稿件验收项」发生重叠遮挡
      expect(vcNextBox!.y).toBeGreaterThanOrEqual(vcSwipeBox!.y + vcSwipeBox!.height);

      // 2. 手机竖屏 data-portrait 应限制在自然手机宽度（<= 420px），避免被 54rem 拉伸成 2 倍巨图
      const svgPhone = "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='375' height='812'><rect width='375' height='812' fill='%23224488'/></svg>";
      await page.setContent(`<!doctype html><html><head><style>${designCss}\n${acceptCss}</style></head><body>
        <div role="dialog" class="dw-modal dw-surface dw-vc" style="position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);display:flex;flex-direction:column;width:1264px;max-height:720px;background:#181a1f;">
          <div style="display:grid;min-height:0px;grid-template-columns:minmax(0px,1fr);overflow-y:auto;gap:16px;padding:24px;">
            <div class="dw-vc-swipe" data-portrait="true">
              <img width="375" height="812" src="${svgPhone}" alt="对照图" />
              <img width="375" height="812" src="${svgPhone}" alt="实现图" style="clip-path:inset(0 0 0 50%)" />
            </div>
            <h4 id="phone-next">稿件验收项</h4>
          </div>
        </div>
      </body></html>`);
      const phoneSwipeBox = await page.locator('.dw-vc-swipe').boundingBox();
      const phoneNextBox = await page.locator('#phone-next').boundingBox();
      expect(phoneSwipeBox!.width).toBeLessThanOrEqual(420);
      expect(phoneNextBox!.y).toBeGreaterThanOrEqual(phoneSwipeBox!.y + phoneSwipeBox!.height);

      // 3. 同类高内容 Grid 滚动容器下的 .dw-fid-stage（源草稿 vs 正式稿卷帘）同样不塌陷且不与下方清单重叠
      await page.setContent(`<!doctype html><html><head><style>${designCss}\n${acceptCss}</style></head><body>
        <div style="display:flex;flex-direction:column;width:1200px;max-height:720px;">
          <div style="display:grid;min-height:0px;grid-template-columns:minmax(0px,1fr);overflow-y:auto;gap:16px;">
            <div class="dw-fid-stage dw-fid-stage--swipe">
              <div class="dw-fid-layer dw-fid-layer--base">
                <div class="dw-fid-scaled-host" style="aspect-ratio:1280/800">
                  <img class="dw-fid-render-img" src="${svgA}" alt="源草稿" />
                </div>
              </div>
              <div class="dw-fid-layer" style="clip-path:inset(0 0 0 50%)">
                <div class="dw-fid-scaled-host" style="aspect-ratio:1280/800">
                  <img class="dw-fid-render-img" src="${svgB}" alt="正式稿" />
                </div>
              </div>
            </div>
            <div id="fid-next" style="height:1200px">长保真检查项内容</div>
          </div>
        </div>
      </body></html>`);
      const fidStageBox = await page.locator('.dw-fid-stage').boundingBox();
      const fidNextBox = await page.locator('#fid-next').boundingBox();
      expect(fidStageBox?.height ?? 0).toBeGreaterThanOrEqual(500);
      expect(fidNextBox!.y).toBeGreaterThanOrEqual(fidStageBox!.y + fidStageBox!.height);
    } finally {
      await browser.close();
    }
  }, 30_000);

  it('fidelity.mjs --live-url 检出反向冗余控件（多余筛选药丸与吸底厚操作条）及表格单元格硬裁切', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cds-fidelity-extra-chrome-'));
    tmpDirs.push(dir);
    await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
    await fs.mkdir(path.join(dir, 'checks'), { recursive: true });

    const cleanProtoHtml = `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head><meta charset="utf-8" /><style>
  body { margin: 0; background: #f8fafc; color: #0f172a; font-family: sans-serif; }
  main { padding: 24px; max-width: 1100px; margin: 0 auto; }
  header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; }
  button.primary { background: #7c3aed; color: #fff; border: 0; border-radius: 8px; padding: 8px 14px; }
  .tabs { display: flex; gap: 8px; margin-bottom: 12px; }
  .tabs div { background: #e2e8f0; border-radius: 999px; padding: 6px 12px; }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; }
  th, td { text-align: left; padding: 10px 12px; }
</style></head>
<body>
  <main>
    <header>
      <h1>常用模型单价</h1>
      <button type="button" class="primary">按参考价一键填好</button>
    </header>
    <div class="tabs">
      <div>全部</div>
      <div>文本</div>
    </div>
    <table>
      <thead><tr><th>模型名称</th><th>近 30 天调用</th><th>操作</th></tr></thead>
      <tbody><tr><td>doubao-tts-1.0</td><td>1.1k 次</td><td><a href="#edit">去模型页</a></td></tr></tbody>
    </table>
  </main>
</body>
</html>`;

    // 洁净且补全 ARIA + 首屏下方含正常 top-sticky 分节条的候选页：不得因把 div 页签改为 button[role="tab"] 或首屏外 sticky 工具栏被误报
    const accessibleCleanLiveHtml = `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head><meta charset="utf-8" /><style>
  body { margin: 0; background: #f8fafc; color: #0f172a; font-family: sans-serif; }
  main { padding: 24px; max-width: 1100px; margin: 0 auto; }
  header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; }
  button.primary { background: #7c3aed; color: #fff; border: 0; border-radius: 8px; padding: 8px 14px; }
  .tabs { display: flex; gap: 8px; margin-bottom: 12px; }
  .tabs button { background: #e2e8f0; border: 0; border-radius: 999px; padding: 6px 12px; }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; }
  th, td { text-align: left; padding: 10px 12px; }
  .below-fold-sticky { margin-top: 1100px; position: sticky; top: 0; height: 56px; background: #ffffff; display: flex; align-items: center; gap: 12px; padding: 0 16px; }
  .below-fold-sticky button { background: #e2e8f0; border: 0; border-radius: 6px; padding: 6px 12px; }
</style></head>
<body>
  <main>
    <header>
      <h1>常用模型单价</h1>
      <button type="button" class="primary">按参考价一键填好</button>
    </header>
    <div class="tabs" role="tablist">
      <button type="button" role="tab" aria-pressed="true">全部</button>
      <button type="button" role="tab" aria-pressed="false">文本</button>
    </div>
    <table>
      <thead><tr><th>模型名称</th><th>近 30 天调用</th><th>操作</th></tr></thead>
      <tbody><tr><td>doubao-tts-1.0</td><td>1.1k 次</td><td><a href="#edit">去模型页</a></td></tr></tbody>
    </table>
    <section class="below-fold-sticky"><button type="button">分节筛选</button></section>
  </main>
</body>
</html>`;

    // 劣化实现页：额外堆出 7 个冗余筛选控件 + 透明 fixed <nav> 外壳包裹底色内条 + 位于第 180+ 单元格后由 td 内 div 承担的 3 处无 ellipsis 硬裁切
    const fillerDivs = '<div class="pad-node"></div>'.repeat(350);
    const fillerRows = '<tr><td>ok</td><td>1</td><td><a href="#ok">ok</a></td></tr>'.repeat(60);
    const bloatedLiveHtml = `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head><meta charset="utf-8" /><style>
  body { margin: 0; background: #f8fafc; color: #0f172a; font-family: sans-serif; padding-bottom: 84px; }
  main { padding: 24px; max-width: 1100px; margin: 0 auto; }
  header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; }
  button.primary { background: #7c3aed; color: #fff; border: 0; border-radius: 8px; padding: 8px 14px; }
  .extra-filters { display: flex; gap: 8px; margin-bottom: 12px; }
  .extra-filters button { background: #e2e8f0; border: 0; border-radius: 999px; padding: 6px 12px; }
  table { width: 320px; border-collapse: collapse; table-layout: fixed; }
  th, td { text-align: left; padding: 6px; width: 64px; }
  .cell-clip { width: 52px; white-space: nowrap; overflow: hidden; }
  .pad-node { display: none; }
  nav.heavy-bottom-wrap { position: fixed; left: 0; right: 0; bottom: 0; height: 64px; background: transparent; display: flex; }
  nav.heavy-bottom-wrap > .bar-inner { width: 100%; height: 100%; background: #ffffff; border-top: 1px solid #cbd5e1; display: flex; align-items: center; justify-content: flex-end; padding: 0 24px; gap: 12px; }
</style></head>
<body>
  <main>
    <header>
      <h1>常用模型单价</h1>
      <button type="button" class="primary">按参考价一键填好</button>
    </header>
    <div class="extra-filters">
      <button type="button" aria-pressed="true">全部</button>
      <button type="button" aria-pressed="false">文本</button>
      <button type="button" aria-pressed="false">仅语音</button>
      <button type="button" aria-pressed="false">仅图像</button>
      <button type="button" aria-pressed="false">高耗费</button>
      <button type="button" aria-pressed="false">仅禁用</button>
      <button type="button" aria-pressed="false">最近报错</button>
      <select aria-label="额外排序"><option>默认排序</option></select>
    </div>
    ${fillerDivs}
    <table>
      <thead><tr><th>名称</th><th>调用</th><th>操作</th></tr></thead>
      <tbody>
        ${fillerRows}
        <tr>
          <td><div class="cell-clip">doubao-tts-1.0-very-long-identifier</div></td>
          <td><div class="cell-clip">1123456 次调用超长无省略</div></td>
          <td><div class="cell-clip"><a href="#edit">打开模型配置详情页入口</a></div></td>
        </tr>
      </tbody>
    </table>
    <nav class="heavy-bottom-wrap">
      <div class="bar-inner">
        <button type="button" class="primary">批量导出全部数据</button>
      </div>
    </nav>
  </main>
</body>
</html>`;

    await fs.writeFile(path.join(dir, 'dist', 'index.html'), cleanProtoHtml, 'utf8');
    await fs.writeFile(path.join(dir, 'design.json'), JSON.stringify({
      project: 'prd-agent',
      title: '反向冗余与表格硬裁切探针回归',
      prototype: 'dist/index.html',
      screens: [
        { id: 'clean-page', name: '洁净对照页', route: '#/', viewport: 'desktop', themes: ['light'], impl: '/clean' },
        { id: 'bloated-page', name: '冗余裁切劣化页', route: '#/', viewport: 'desktop', themes: ['light'], impl: '/bloated' },
      ],
    }), 'utf8');

    const server = http.createServer((req, res) => {
      const p = (req.url ?? '/').split('?')[0];
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(p === '/bloated' ? bloatedLiveHtml : accessibleCleanLiveHtml);
    });
    await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
    const port = (server.address() as { port: number }).port;

    try {
      const repoRoot = path.resolve(process.cwd(), '..');
      const fidelityScript = path.join(repoRoot, '.claude', 'skills', 'cds', 'scripts', 'design', 'fidelity.mjs');

      // 1. 洁净真页面：零误报通过，V-03 明确通过
      const { stdout: cleanOut } = await execFileAsync(
        process.execPath,
        [fidelityScript, '--dir', dir, '--live-url', `http://127.0.0.1:${port}`, '--screens', 'clean-page', '--checkout', repoRoot],
        { encoding: 'utf8' },
      );
      const cleanSummary = JSON.parse(cleanOut.trim().split('\n').pop()!);
      expect(cleanSummary.fidelity).toBe('passed');
      const cleanReport = JSON.parse(await fs.readFile(path.join(dir, 'checks', 'real-page-fidelity.json'), 'utf8'));
      expect(cleanReport.screenReports[0].visualChecks['V-03'].status).toBe('passed');

      // 2. 冗余控件 + 吸底条 + 表格硬裁切页面：必须被阻断并命中全部 3 个探针 ID，同时 V-03 判 failed
      let bloatedFailed = false;
      try {
        await execFileAsync(
          process.execPath,
          [fidelityScript, '--dir', dir, '--live-url', `http://127.0.0.1:${port}`, '--screens', 'bloated-page', '--checkout', repoRoot],
          { encoding: 'utf8' },
        );
      } catch (err: unknown) {
        bloatedFailed = (err as { code?: number })?.code === 1;
      }
      expect(bloatedFailed).toBe(true);
      const bloatedReport = JSON.parse(await fs.readFile(path.join(dir, 'checks', 'real-page-fidelity.json'), 'utf8'));
      const driftIds = bloatedReport.screenReports[0].unexplainedDrifts.map((d: { id: string }) => d.id);
      expect(driftIds).toContain('layout-extra-bottom-bar');
      expect(driftIds).toContain('layout-extra-controls');
      expect(driftIds).toContain('layout-table-cell-clip');
      expect(bloatedReport.screenReports[0].visualChecks['V-03'].status).toBe('failed');
    } finally {
      server.close();
    }
  }, 30_000);
});
