import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createBootstrapRouter, upstreamSkillPackCache, UpstreamSkillPackCache } from '../../src/routes/bootstrap.js';
import { createGithubAuthMiddleware } from '../../src/middleware/github-auth.js';
import type { AuthService } from '../../src/services/auth-service.js';
import type { SkillProxy } from '../../src/services/skill-proxy.js';
import { buildCdsAgentPrompt, createAgentMissionContext } from '../../web/src/lib/agent-onboarding.js';
import { isPublicAgentSetupRoute } from '../../src/shared/agent-setup.js';
import { AGENT_APPROVAL_POLICY, agentApprovalPrompt } from '../../src/shared/agent-approval-policy.js';
import { AGENT_MISSION_DEFINITIONS, getAgentCapabilitiesForMission } from '../../src/shared/agent-mission-registry.js';

const shippedCliVersion = fs.readFileSync(
  path.resolve(process.cwd(), '../.claude/skills/cds/cli/cdscli.py'), 'utf8',
).match(/^VERSION\s*=\s*"([0-9.]+)"/m)![1];
const distributedSkills = ['cds', 'cds-design', 'cds-build', 'cds-project-scan', 'cds-deploy-pipeline', 'cds-release', 'preview-url'];

describe('Agent public bootstrap through the real auth gate', () => {
  let server: http.Server;
  let origin: string;
  let bootstrapDeps: Parameters<typeof createBootstrapRouter>[0];
  const validateSession = vi.fn().mockResolvedValue(null);

  beforeEach(async () => {
    const app = express();
    app.use(createGithubAuthMiddleware({ authService: { validateSession } as unknown as AuthService }));
    bootstrapDeps = { repoRoot: path.resolve(process.cwd(), '..'), cdsUpstream: '', skillProxy: {} as SkillProxy };
    app.use('/api', createBootstrapRouter(bootstrapDeps));
    app.get('/api/private', (_req, res) => res.json({ secret: 'must-stay-private' }));
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('仓库接入口令不带项目猜测。指定目标时本地和云端均锁定同一 ID', async () => {
    const url = origin + '/api/agent/setup.md?target=repository&skills=cds';
    const automatic = await (await fetch(url)).text();
    expect(automatic).toContain('--from-repository --recover');
    expect(automatic).not.toContain('--expected-project');
    const pinned = await (await fetch(url + '&project=project-two')).text();
    expect(pinned).toContain("--expected-project 'project-two'");
    expect(pinned).toContain("--from-repository --project 'project-two'");
    expect(pinned).toContain('--verify-repository');
    for (const extra of ['&mission=maintenance', '&project=a&project=b', '&project=', '&stage=task']) {
      expect((await fetch(url + extra)).status).toBe(400);
    }
    expect(validateSession).not.toHaveBeenCalled();
  });

  it('follows the copied short prompt anonymously and loads only the task skills', async () => {
    const prompt = buildCdsAgentPrompt({ cdsOrigin: origin, target: { kind: 'existing', projectId: 'proj-a' }, context: createAgentMissionContext('log-diagnostics', 'proj-a') });
    const url = prompt.match(/https?:\/\/[^，]+/)![0];
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/markdown');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const guide = await response.text();
    expect(guide).toContain('setup-check');
    expect(guide).toContain("--project 'proj-a'");
    expect(guide).toContain('本次只加载这些技能的 SKILL.md：cds-deploy-pipeline');
    expect(guide).not.toContain('本次只加载这些技能的 SKILL.md：cds-release');
    expect(guide.length).toBeLessThan(5000);
    expect(guide).toContain('/api/bootstrap/cds-only');
    expect(guide).toContain('安装后按任务读取所需的 SKILL.md');
    expect(guide).toContain('成功时直接复用权限');
    expect(guide).toContain('主机、项目或凭据来源冲突时停止');
    expect(guide).not.toContain('--design-access');
    expect(guide).toContain('prebuiltCoverage=all');
    expect(guide).toContain('previewUrl / previewUrls');
    expect(guide).toContain('cds/reference/visual-contrast-workflow.md');
    expect(guide).not.toContain('sk-ak-');
  });

  it('已有项目先复用或由本人确认设备，仅首次缺少授权时请管理员批准', async () => {
    bootstrapDeps.publicBaseUrl = 'https://cds.example.test/';
    const response = await fetch(`${origin}/api/agent/setup.md?target=existing&project=proj-a&skills=cds`);
    expect(response.status).toBe(200);
    const guide = await response.text();
    const [beforeRequest, firstRequest] = guide.split('### 首次申请项目权限');
    const command = "connect --host 'https://cds.example.test' --project 'proj-a'";
    const recovery = command + ' --device-code';
    expect(beforeRequest).toContain("setup-check --host 'https://cds.example.test' --project 'proj-a'");
    expect(beforeRequest).toContain(recovery);
    expect(beforeRequest.indexOf(recovery)).toBeGreaterThan(beforeRequest.indexOf('setup-check --host'));
    expect(beforeRequest).toContain('直接复用原 Key');
    expect(beforeRequest).toContain('新设备沿用原项目授权');
    expect(beforeRequest).toContain('无需复制 Key');
    expect(beforeRequest).toContain('设备已断开、账号停用、授权被收回或申请被拒时停止');
    expect(beforeRequest).toContain('不能转为首次申请');
    expect(beforeRequest).toMatch(/canConfirmCollaboration 为 true[^\n]*--recover --collaboration/);
    expect(beforeRequest).not.toMatch(/--project 'proj-a'[^\n]*--recover|--reconnect|让系统管理员打开/);
    expect(firstRequest).toContain('本人从未获该项目授权、没有待处理申请');
    expect(firstRequest).toContain(command + ' --agent');
    expect(firstRequest).toContain('让系统管理员打开 https://cds.example.test/project-list');
    expect(firstRequest).not.toContain('--device-code');
  });

  it('exposes version and selection, never resolves project data or mints credentials', async () => {
    const response = await fetch(`${origin}/api/agent/setup.json?target=existing&project=does-not-exist&skills=preview-url`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ version: 'cds-agent-setup.v1', target: { kind: 'existing', projectId: 'does-not-exist' }, skills: ['preview-url'], minCliVersion: '0.17.5', cliVersion: shippedCliVersion, authentication: 'existing-page-approval' });
    expect([...body.installedSkills].sort()).toEqual([...distributedSkills].sort());
    expect(body.project).toBeUndefined();
    expect(body.designAccess).toBeUndefined();
    expect(body.authorizationKey).toBeUndefined();
    expect((await fetch(`${origin}/api/private`)).status).toBe(401);
  });

  it('Agent Key 复制的入口可匿名读取同一审批顺序，接入和任务说明都能发现它', async () => {
    const url = agentApprovalPrompt(origin).match(/https?:\/\/\S+/)![0];
    expect(url).toBe(`${origin}/api/agent/setup.json`);
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const { approvalPolicy } = await response.json();
    expect(approvalPolicy).toEqual(AGENT_APPROVAL_POLICY);
    const offline = 'reference/approval-policy.json';
    const snapshot = fs.readFileSync(path.resolve('../.claude/skills/cds', offline), 'utf8');
    expect(JSON.parse(snapshot), '请运行 pnpm exec tsx scripts/sync-cds-menu-routes.ts 更新审批说明').toEqual(approvalPolicy);
    expect(agentApprovalPrompt(origin)).toContain(offline);
    expect(approvalPolicy).toMatchObject({ version: 'cds-agent-approval.v1', match: 'first', fallback: 'stop' });
    expect(approvalPolicy.rules.map((rule: { id: string }) => rule.id))
      .toEqual(['stop', 'reuse', 'resume', 'system', 'separate', 'task', 'project']);
    for (const query of ['target=system', 'target=new&stage=task', 'target=existing&project=proj-a&mission=log-diagnostics&stage=task']) {
      const guide = await (await fetch(`${origin}/api/agent/setup.md?${query}`)).text();
      expect(guide).toContain('approvalPolicy');
      expect(guide).toContain(offline);
      const manifest = await (await fetch(`${url}?${query}`)).json();
      expect(manifest.approvalPolicy).toEqual(approvalPolicy);
      expect(JSON.stringify(manifest.approvalPolicy)).not.toContain('proj-a');
    }
  });

  it('匿名设计发布引导先自检并申请同项目设计发布权限，再进入设计接入清单', async () => {
    const query = 'target=existing&project=proj-a&mission=design-publish';
    const response = await fetch(`${origin}/api/agent/setup.md?${query}`);
    expect(response.status).toBe(200);
    const guide = await response.text();
    expect(guide).toMatch(/setup-check[^\n]*--project 'proj-a'[^\n]*--design-access publish/);
    expect(guide).toContain('cdscli.py --workspace-credential setup-check');
    expect(guide).not.toMatch(/--device-code|--recover|--collaboration/);
    const command = guide.split('\n').find(line => line.includes('cdscli.py --workspace-credential connect') && line.includes('--design-access'));
    expect(command).toContain("--project 'proj-a'");
    expect(command).toMatch(/--design-access (?:publish|'publish'|"publish")(?=\s|$)/);
    expect(guide).toContain('右下角');
    expect(guide).toContain('批准');
    expect(guide).toContain('0.26.40');
    expect(guide).toContain('0.26.31');
    expect(guide).toContain('等待中断时，运行同一条命令继续领取原申请');
    expect(guide).toContain('同稿发布或回填反馈');
    expect(guide).toContain('首次接入和后续更新框架都必读 cds-design');
    expect(guide).toContain('首次采用且系统未绑定时，随链接询问是否一起设为系统默认');
    expect(guide).toContain('只确认采用不改绑定');
    expect(guide).toContain('adoptionUrl');
    expect(guide).toContain(`${origin}/api/skills/cds-pack/download`);
    expect(guide).toContain('用本机工具解压');
    expect(guide).toMatch(/Windows[^\n]*0\.26\.10[^\n]*CRLF/);
    expect(guide).not.toContain('先运行 cdscli update');
    expect(guide).toContain('stage=task');

    const manifest = await fetch(`${origin}/api/agent/setup.json?${query}`);
    expect(manifest.status).toBe(200);
    const body = await manifest.json();
    expect(body).toMatchObject({ target: { kind: 'existing', projectId: 'proj-a' }, mission: 'design-publish',
      designAccess: 'publish', minCliVersion: '0.26.40', cliVersion: shippedCliVersion, authentication: 'existing-page-approval' });
    expect(body.skills).toEqual(['cds-design']);
    expect(body).not.toHaveProperty('authorizationKey');

    const task = await fetch(`${origin}/api/agent/setup.md?${query}&stage=task`);
    expect(task.status).toBe(200);
    const instructions = await task.text();
    expect(instructions).toMatch(/设计接入清单|cds_design_intake|design intake/);
    expect(instructions).toContain('acceptancePolicy');
    expect(instructions).toMatch(/原稿|同稿|已有稿件/);
    expect(instructions).toContain('只在本地提交');
    expect(instructions).toContain('sourceMode=private');
    expect(instructions).toContain('cdscli --workspace-credential design publish --private');
    expect(instructions).toContain('cdscli --workspace-credential framework publish');
    expect(instructions).toContain('cds_design_framework_publish');
    expect(instructions).toMatch(/adoptedVersion.*latestVersion.*adoptionUrl/);
    expect(instructions).toContain('design intake --check-default');
    expect(instructions).toContain('首次采用且系统未绑定时，随链接询问是否一起设为系统默认');
    expect(instructions).toContain('仅在用户明确同意且回读仍未绑定时设置');
    expect(instructions).toContain('已有默认不覆盖，模块单独设置优先');
    expect(instructions).toContain('另查系统默认和模块设置');
    expect(instructions).toContain('已有稿件保留原绑定');
    expect(instructions).not.toMatch(/git push|推送[^。]*稿件/);
  });

  it('按实施委托区分登记能力、读稿与取证入口，单独读稿仍沿用原有只读授权', async () => {
    const query = 'target=existing&project=proj-a&skills=cds-build';
    const response = await fetch(`${origin}/api/agent/setup.md?${query}`);
    expect(response.status).toBe(200);
    const guide = await response.text();
    expect(guide).toContain(`setup-check --host '${origin}' --project 'proj-a' --skills 'cds-build' --design-access read`);
    expect(guide).toContain(`connect --host '${origin}' --project 'proj-a' --design-access read`);
    expect(guide).not.toMatch(/--device-code|--recover|--collaboration/);
    expect(guide).toContain(`${origin}/api/skills/cds-pack/download`);
    expect(guide).not.toContain('/api/bootstrap/cds-only');
    expect(guide).toContain('已有该项目的设计只读权限时直接复用');
    expect(guide).toContain('--design-access implementation');
    expect(guide).toContain('涉及实施登记或反馈时跳过下方只读申请');
    expect(guide).not.toMatch(/connect --host .*--design-access implementation/);
    expect(guide).toContain('仅在自检明确报告当前没有可复用凭据或缺少设计只读权限时');
    expect(guide).toContain('批准设计只读');
    expect(guide).toContain('等待中断时，运行同一条命令继续领取原申请');
    expect(guide).toContain('auth inspect --strict');
    expect(guide).toContain('保留原绑定');
    expect(guide).toContain('独立工作区');
    expect(guide).toContain('凭据已吊销时停止申请');
    expect(guide).toContain('已签发密钥');
    expect(guide).toContain('交付 → 反馈');
    expect(guide).toContain('读取已获准的实施版本、该版本的交付资料和交接回执');
    expect(guide).not.toContain('是否一起设为系统默认');
    expect(guide).not.toContain('branch set-mode');
    expect(guide).not.toContain('previewUrl / previewUrls');
    expect(guide).not.toContain('--design-access publish');
    expect(guide).not.toContain('--design-access feedback');

    const metadata = await fetch(`${origin}/api/agent/setup.json?${query}`);
    expect(metadata.status).toBe(200);
    const receipt = await metadata.json();
    expect(receipt).toMatchObject({ target: { kind: 'existing', projectId: 'proj-a' }, designAccess: 'read',
      minCliVersion: '0.26.30', cliVersion: shippedCliVersion, skills: ['cds-build'],
      designCapture: { paths: ['/design', '/release-center'] } });
    expect([...receipt.installedSkills].sort()).toEqual([...distributedSkills].sort());
    expect(receipt).not.toHaveProperty('authorizationKey');
  });

  it('TLS 在反代前终止时，安装和接入说明均使用已配置的公网 HTTPS 地址', async () => {
    bootstrapDeps.publicBaseUrl = 'https://cds.example.test/';
    for (const endpoint of ['/api/agent/setup.md?target=new&mission=projects', '/api/bootstrap/cds-only']) {
      const response = await fetch(origin + endpoint, { headers: { 'x-forwarded-proto': 'http', 'x-forwarded-host': 'internal.example.test' } });
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toContain('https://cds.example.test');
      expect(text).not.toContain('http://internal.example.test');
    }
  });

  it('公网配置缺失或不合法时保留原有反代地址解析，不输出配置中的凭据', async () => {
    bootstrapDeps.publicBaseUrl = 'https://user:secret@invalid.test';
    const response = await fetch(origin + '/api/bootstrap/cds-only', { headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'public.example.test' } });
    const text = await response.text();
    expect(text).toContain("CDS_ORIGIN='https://public.example.test'");
    expect(text).not.toContain('user:secret');
  });

  it('anonymous installation includes current hashes for all companion skills and their references', async () => {
    const response = await fetch(`${origin}/api/skills/cds-pack/download`);
    expect(response.status).toBe(200);
    const archive = Buffer.from(await response.arrayBuffer());
    const manifest = JSON.parse(execFileSync('tar', ['-xzOf', '-', 'skills/cds/cli/cds-skill-manifest.json'], { input: archive, encoding: 'utf8' }));
    expect(manifest).toMatchObject({ format: 'agent-skills', version: shippedCliVersion });
    expect([...manifest.skills].sort()).toEqual([...distributedSkills].sort());
    for (const skill of manifest.skills) {
      const content = fs.readFileSync(path.resolve(process.cwd(), '../.claude/skills', skill, 'SKILL.md'));
      expect(manifest.files[`${skill}/SKILL.md`]).toBe(createHash('sha256').update(content).digest('hex'));
    }
    expect(manifest.files['cds/cli/cdscli.py']).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.files['cds/reference/api.md']).toMatch(/^[0-9a-f]{64}$/);
    for (const file of ['cds/cli/preview_apollo.py', 'cds/cli/preview_apollo.cjs', 'cds/reference/preview-apollo.md', 'cds/reference/visual-contrast-workflow.md']) {
      const content = execFileSync('tar', ['-xzOf', '-', `skills/${file}`], { input: archive });
      expect(manifest.files[file]).toBe(createHash('sha256').update(content).digest('hex'));
    }
    const scan = execFileSync('tar', ['-xzOf', '-', 'skills/cds-project-scan/SKILL.md'], { input: archive, encoding: 'utf8' });
    expect(scan).toContain('scan --signals-only');
    expect(scan).toContain('../cds/reference/preview-apollo.md');
    expect(manifest.files['cds/cli/cds-skill-manifest.json']).toBeUndefined();
    const implementation = execFileSync('tar', ['-xzOf', '-', 'skills/cds-build/SKILL.md'], { input: archive });
    expect(manifest.files['cds-build/SKILL.md']).toBe(createHash('sha256').update(implementation).digest('hex'));
    const instructions = implementation.toString('utf8');
    expect(instructions).toMatch(/^name: cds-build\r?$/m);
    expect(instructions).toContain('/api/agent/setup.md?target=existing&project=<项目 ID>&skills=cds-build');
    expect(instructions).toMatch(/setup-check[^\n]*--skills cds-build --design-access read/);
    expect(instructions).toMatch(/connect[^\n]*--design-access read/);
    expect(instructions).toMatch(/setup-check[^\n]*--skills cds-build --design-access feedback/);
    expect(instructions).toMatch(/connect[^\n]*--design-access feedback/);
    expect(instructions).toContain('批准实施反馈');
    expect(instructions).toMatch(/setup-check[^\n]*--design-access implementation/);
    expect(instructions).toContain('permissions.implementation');
    const lifecycle = execFileSync('tar', ['-xzOf', '-', 'skills/cds/reference/project-lifecycle.md'], { input: archive, encoding: 'utf8' });
    expect(lifecycle).toContain('capture.routeSupported');
    expect(lifecycle).toContain('不要把菜单里的所有功能都申请一遍');
    expect(instructions).toContain('design_scope_required');
    expect(instructions).toContain('凭据已吊销时停止申请');
    expect(instructions).toContain('验收写权限');
    const dispatcher = execFileSync('tar', ['-xzOf', '-', 'skills/cds/SKILL.md'], { input: archive, encoding: 'utf8' });
    expect(dispatcher.split('<!-- cds-menu:start')[0]).toMatch(
      /\/cds 帮我实现 DSN-xxx[^。\n]*\[cds-build\]\(\.\.\/cds-build\/SKILL\.md\)/,
    );
  });

  it.each(Object.values(AGENT_MISSION_DEFINITIONS))('retains every required skill for mission $id', async mission => {
    const target = mission.scope === 'system' ? 'target=system' : 'target=existing&project=proj-a';
    const response = await fetch(`${origin}/api/agent/setup.json?${target}&mission=${mission.id}`);
    expect(response.status).toBe(200);
    const body = await response.json();
    const required = [...new Set([
      ...getAgentCapabilitiesForMission(mission.id).map(item => item.preferredSkill),
      ...(mission.requiredSkills || []),
    ])];
    expect(body.skills).toEqual(required);
  });

  it.each(['project-settings', 'release'])('includes core and specialized instructions for %s', async mission => {
    const guide = await (await fetch(`${origin}/api/agent/setup.md?target=existing&project=proj-a&mission=${mission}`)).text();
    const skills = guide.match(/本次只加载这些技能的 SKILL.md：([^。]+)/)![1].split('、');
    expect(skills).toContain('cds');
    expect(skills).toContain(mission === 'release' ? 'cds-release' : 'cds-project-scan');
  });

  it.each(['projects', 'project-onboarding', 'branches', 'preview-diagnostics', 'rollback'])('loads the preview URL reader for %s', async mission => {
    const query = `target=existing&project=proj-a&mission=${mission}&skills=cds`;
    const manifest = await (await fetch(`${origin}/api/agent/setup.json?${query}`)).json();
    expect(manifest.skills).toContain('preview-url');
    if (mission === 'projects' || mission === 'project-onboarding') expect(manifest.skills).toContain('cds-deploy-pipeline');
    for (const stage of ['connect', 'task']) {
      const guide = await (await fetch(`${origin}/api/agent/setup.md?${query}&stage=${stage}`)).text();
      expect(guide.match(/本次只加载这些技能的 SKILL.md：([^。]+)/)?.[1].split('、')).toContain('preview-url');
    }
  });

  it.each([
    ['CDS.Example:443', 'https', 'https://cds.example'],
    ['CDS.Example:80', 'http', 'http://cds.example'],
    ['CDS.Example:8443', 'https', 'https://cds.example:8443'],
  ])('normalizes a valid proxy origin %s with %s', async (host, proto, canonical) => {
    const headers = { 'x-forwarded-host': host, 'x-forwarded-proto': proto };
    const manifest = await fetch(`${origin}/api/agent/setup.json?target=existing&project=proj-a`, { headers });
    expect(manifest.status).toBe(200);
    const response = await fetch(`${origin}/api/agent/setup.md?target=existing&project=proj-a`, { headers });
    expect(response.status).toBe(200);
    const guide = await response.text();
    expect(guide).toContain(`--host '${canonical}'`);
    expect(guide).toContain(`${canonical}/api/agent/setup.md`);
    expect(guide).not.toContain(host);
  });

  it.each(['owner:password@cds.example', 'cds.example/injected-path', 'cds.example?query=bad', 'cds.example#fragment', 'cds.example/path?query=bad'])('rejects non-origin proxy hosts: %s', async host => {
    for (const suffix of ['md', 'json']) {
      const response = await fetch(`${origin}/api/agent/setup.${suffix}`, {
        headers: { 'x-forwarded-host': host, 'x-forwarded-proto': 'https' },
      });
      expect(response.status).toBe(400);
    }
  });

  it('keeps new-project creation and credential adoption in the existing single command', async () => {
    const guide = await (await fetch(`${origin}/api/agent/setup.md?target=new&skills=cds-project-scan`)).text();
    expect(guide).toContain('connect --host');
    expect(guide).toContain('--new-project --create-project');
    expect(guide).not.toMatch(/--device-code|--recover|--collaboration/);
    expect(guide).toContain('返回的 projectId 再次执行自检');
  });

  it('system setup never invents a project or instructs project connect', async () => {
    const guide = await (await fetch(`${origin}/api/agent/setup.md?target=system`)).text();
    expect(guide).toContain('--system');
    expect(guide).not.toContain('connect --host');
    expect(guide).toContain('不执行项目 connect');
  });

  it.each([['new', '--new-project --create-project'], ['system', '--system']])(
    '选择实施技能时仍保留 %s 的原接入范围', async (target, scope) => {
      const response = await fetch(`${origin}/api/agent/setup.md?target=${target}&skills=cds-build`);
      expect(response.status).toBe(200);
      const guide = await response.text();
      expect(guide).toContain(scope);
      expect(guide).not.toContain('--design-access');
    },
  );

  it('loads a single mission after connection without losing its registered safety and acceptance rules', async () => {
    const initial = await (await fetch(`${origin}/api/agent/setup.md?target=existing&project=proj-a&mission=startup-diagnostics`)).text();
    expect(initial).toContain('stage=task');
    expect(initial).not.toContain('容器退出码、停止原因和启动日志');
    const task = await (await fetch(`${origin}/api/agent/setup.md?target=existing&project=proj-a&mission=startup-diagnostics&stage=task`)).text();
    const context = createAgentMissionContext('startup-diagnostics', 'proj-a');
    for (const item of [...context.steps, ...context.checks, ...context.completion]) expect(task).toContain(item);
    expect(task).toContain('setup-check');
    const authTask = await (await fetch(`${origin}/api/agent/setup.md?mission=auth&stage=task`)).text();
    expect(authTask).toContain('客户端密钥和登录密码只允许在受保护的页面输入框或运行环境中处理');
  });

  it.each([
    'target=invalid', 'target=existing', 'target=existing&project=x%0Aecho_bad',
    'target=system&project=proj-a', 'skills=../../secret', 'skills=cds&skills=preview-url',
    'target[]=existing&project=proj-a', 'project[]=proj-a&target=existing',
    'stage=unknown', 'mission=unknown', 'mission=__proto__',
    'target[toString]=bad',
  ])('rejects malformed selections rather than reflecting instructions: %s', async (query) => {
    expect((await fetch(`${origin}/api/agent/setup.md?${query}`)).status).toBe(400);
  });

  it.each([
    'target=new&mission=auth',
    'target=existing&project=proj-a&mission=auth',
    'target=system&mission=branches',
    'target=new&mission=design-publish',
    'target=system&mission=design-publish',
  ])('rejects contradictory mission scopes in both stages: %s', async query => {
    for (const stage of ['connect', 'task']) {
      for (const format of ['md', 'json']) {
        expect((await fetch(`${origin}/api/agent/setup.${format}?${query}&stage=${stage}`)).status).toBe(400);
      }
    }
  });

  it.each(['projects', 'project-onboarding'])('preserves the explicit first-project workflow: %s', async mission => {
    const response = await fetch(`${origin}/api/agent/setup.md?target=new&mission=${mission}`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('--new-project --create-project');
    expect((await fetch(`${origin}/api/agent/setup.md?target=new&mission=${mission}&stage=task`)).status).toBe(200);
  });

  it.each(['projects', 'project-onboarding', 'service-integration'])('先核对启动依赖再声明和验证预览服务 %s', async mission => {
    const query = `target=existing&project=proj-a&mission=${mission}`;
    const manifest = await (await fetch(`${origin}/api/agent/setup.json?${query}`)).json();
    expect(manifest.minCliVersion).toBe(mission === 'service-integration' ? '0.27.2' : '0.26.46');
    expect(manifest.skills).toEqual(expect.arrayContaining(['cds-project-scan', 'cds-deploy-pipeline', 'preview-url']));
    const task = await (await fetch(`${origin}/api/agent/setup.md?${query}&stage=task`)).text();
    expect(task).toMatch(/scan --signals-only[\s\S]*启动源码和已有 Compose[\s\S]*Apollo → Redis[\s\S]*声明依赖[\s\S]*固定提交验收/);
    expect(task).toContain('同项目信任边界');
    expect(task).toContain('分支覆盖');
    expect(task).toContain('禁止自动改动生产配置');
  });

  it.each(['system-observability','maintenance','service-integration'])('把当前权限、原请求跟踪和失联恢复直接交给 Agent %s', async mission => {
    const target=mission==='service-integration'?'existing&project=proj-a':'system';
    const query='target='+target+'&mission='+mission;
    const manifest=await (await fetch(origin+'/api/agent/setup.json?'+query)).json();
    expect(manifest.minCliVersion).toBe(mission === 'maintenance' ? '0.27.4' : '0.27.2');
    const task=await (await fetch(origin+'/api/agent/setup.md?'+query+'&stage=task')).text();
    expect(task).toMatch(/operator capabilities.*operator request.*operator wait.*operator mine.*nextAction.*completed/);
    if (mission==='service-integration') expect(task).toContain('db wait');
  });

  it('新项目默认安装具备脱敏扫描能力的技能，普通系统任务保持原版本下限', async () => {
    const fresh = await (await fetch(`${origin}/api/agent/setup.json?target=new`)).json();
    expect(fresh.skills).toContain('cds-project-scan');
    expect(fresh.minCliVersion).toBe('0.26.46');
    const system = await (await fetch(`${origin}/api/agent/setup.json?target=system&mission=projects`)).json();
    expect(system.skills).not.toContain('cds-project-scan');
    expect(system.minCliVersion).toBe('0.17.5');
  });

  it('public discovery is GET-only and does not open sibling routes', async () => {
    expect((await fetch(`${origin}/api/agent/setup.md`, { method: 'POST' })).status).toBe(401);
    expect(isPublicAgentSetupRoute('GET', '/api/agent/setup.md/other')).toBe(false);
    expect(isPublicAgentSetupRoute('DELETE', '/api/agent/setup.json')).toBe(false);
  });
});


describe('setup version follows the actual distributed skill bundle', () => {
  const servers: http.Server[] = [];
  const roots: string[] = [];
  beforeEach(() => {
    const cache = new UpstreamSkillPackCache();
    vi.spyOn(upstreamSkillPackCache, 'get').mockImplementation(url => cache.get(url));
  });
  const listen = async (app: express.Express) => {
    const server = app.listen(0, '127.0.0.1');
    servers.push(server);
    await new Promise<void>(resolve => server.once('listening', resolve));
    return `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  };
  const appFor = (repoRoot: string, cdsUpstream = '') => {
    const app = express();
    app.use('/api', createBootstrapRouter({ repoRoot, cdsUpstream, skillProxy: {} as SkillProxy }));
    return app;
  };
  const tempRoot = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-setup-source-'));
    roots.push(root);
    return root;
  };
  const bundleVersion = (body: Buffer) => JSON.parse(execFileSync('tar', [
    '-xzOf', '-', 'skills/cds/cli/cds-skill-manifest.json',
  ], { input: body, encoding: 'utf8' })).version;

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(server => {
      server.closeAllConnections();
      return new Promise<void>(resolve => server.close(() => resolve()));
    }));
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('reports the version installed from the supported parent-directory layout', async () => {
    const root = tempRoot();
    const parentSkills = path.join(root, '.claude/skills');
    fs.mkdirSync(parentSkills, { recursive: true });
    for (const skill of distributedSkills) {
      fs.cpSync(path.resolve(process.cwd(), '../.claude/skills', skill), path.join(parentSkills, skill), { recursive: true });
    }
    const child = path.join(root, 'cds');
    fs.mkdirSync(child);
    const origin = await listen(appFor(child));
    const downloaded = await fetch(`${origin}/api/skills/cds-pack/download`);
    expect(downloaded.status).toBe(200);
    const version = bundleVersion(Buffer.from(await downloaded.arrayBuffer()));
    const metadata = await (await fetch(`${origin}/api/agent/setup.json`)).json();
    expect(metadata.cliVersion).toBe(version);
    expect(metadata.cliVersion).toBe(shippedCliVersion);
  });

  it('reports the cached upstream bundle version instead of an incomplete local CLI', async () => {
    const upstreamApp = express();
    let available = true;
    let downloads = 0;
    upstreamApp.use((req, res, next) => {
      if (req.path === '/api/skills/cds-pack/download') {
        downloads++;
        if (!available) { res.sendStatus(503); return; }
      }
      next();
    });
    upstreamApp.use(appFor(path.resolve(process.cwd(), '..')));
    const upstream = await listen(upstreamApp);
    const root = tempRoot();
    fs.mkdirSync(path.join(root, '.claude/skills/cds/cli'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude/skills/cds/cli/cdscli.py'), 'VERSION = "0.0.1"\n');
    const origin = await listen(appFor(root, upstream));
    const downloaded = await fetch(`${origin}/api/skills/cds-pack/download`);
    expect(downloaded.status).toBe(200);
    const version = bundleVersion(Buffer.from(await downloaded.arrayBuffer()));
    available = false;
    const metadata = await (await fetch(`${origin}/api/agent/setup.json`)).json();
    expect(metadata.cliVersion).toBe(version);
    expect(metadata.cliVersion).toBe(shippedCliVersion);
    expect(downloads).toBe(1);
  });

  it('fails discovery when the actual upstream bundle is below the server minimum', async () => {
    const upstreamRoot = tempRoot();
    const skills = path.join(upstreamRoot, '.claude/skills');
    fs.mkdirSync(skills, { recursive: true });
    for (const skill of distributedSkills) {
      fs.cpSync(path.resolve(process.cwd(), '../.claude/skills', skill), path.join(skills, skill), { recursive: true });
    }
    const cli = path.join(skills, 'cds/cli/cdscli.py');
    fs.writeFileSync(path.join(skills, 'cds/upstream-fixture.txt'), 'Distinct upstream fixture content signature');
    fs.writeFileSync(cli, fs.readFileSync(cli, 'utf8').replace(/^VERSION = ".*"/m, 'VERSION = "0.17.4"'));
    const upstream = await listen(appFor(upstreamRoot));
    const origin = await listen(appFor(tempRoot(), upstream));
    const downloaded = await fetch(`${origin}/api/skills/cds-pack/download`);
    expect(bundleVersion(Buffer.from(await downloaded.arrayBuffer()))).toBe('0.17.4');
    const discovery = await fetch(`${origin}/api/agent/setup.json`);
    expect(discovery.status).toBe(503);
    expect(await discovery.json()).toMatchObject({ cliVersion: '0.17.4', minCliVersion: '0.17.5' });
  });

  it('设计发布和项目依赖扫描拒绝 0.26.26 上游包，普通接入维持既有最低版本', async () => {
    const upstreamRoot = tempRoot();
    const skills = path.join(upstreamRoot, '.claude/skills');
    fs.mkdirSync(skills, { recursive: true });
    for (const skill of distributedSkills) {
      fs.cpSync(path.resolve(process.cwd(), '../.claude/skills', skill), path.join(skills, skill), { recursive: true });
    }
    const cli = path.join(skills, 'cds/cli/cdscli.py');
    fs.writeFileSync(cli, fs.readFileSync(cli, 'utf8').replace(/^VERSION = ".*"/m, 'VERSION = "0.26.26"'));
    const upstream = await listen(appFor(upstreamRoot));
    const origin = await listen(appFor(tempRoot(), upstream));
    const entry = `${origin}/api/agent/setup.json?target=existing&project=proj-a`;
    const general = await fetch(entry);
    expect(general.status).toBe(200);
    expect(await general.json()).toMatchObject({ minCliVersion: '0.17.5', cliVersion: '0.26.26' });
    const onboarding = await fetch(`${entry}&mission=project-onboarding`);
    expect(onboarding.status).toBe(503);
    expect(await onboarding.json()).toMatchObject({ error: 'skill_bundle_incompatible', minCliVersion: '0.26.46', cliVersion: '0.26.26' });
    const scoped = await fetch(`${entry}&mission=design-publish`);
    expect(scoped.status).toBe(503);
    expect(await scoped.json()).toMatchObject({ error: 'skill_bundle_incompatible', minCliVersion: '0.26.40', cliVersion: '0.26.26' });
  });

  it.each(['0.26.29', '0.26.30', '0.26.39'])('%s 回源包没有画面和真实模型检查，设计发布要求更新包，实施接入按自己的最低版本', async version => {
    const root = tempRoot();
    for (const skill of distributedSkills) {
      const directory = path.join(root, 'skills', skill);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'SKILL.md'), `name: ${skill}\n`);
    }
    const cliDir = path.join(root, 'skills/cds/cli');
    fs.mkdirSync(cliDir);
    fs.writeFileSync(path.join(cliDir, 'cds-skill-manifest.json'), JSON.stringify({ version }));
    const archive = execFileSync('tar', ['-czf', '-', '-C', root, 'skills']);
    const upstreamApp = express();
    upstreamApp.get('/api/skills/cds-pack/download', (_req, res) => res.type('application/gzip').send(archive));
    const upstream = await listen(upstreamApp);
    const origin = await listen(appFor(tempRoot(), upstream));
    const entry = `${origin}/api/agent/setup.json?target=existing&project=proj-a`;

    const publish = await fetch(`${entry}&mission=design-publish`);
    expect(publish.status).toBe(503);
    expect(await publish.json()).toMatchObject({ error: 'skill_bundle_incompatible', minCliVersion: '0.26.40', cliVersion: version });
    const build = await fetch(`${entry}&skills=cds-build`);
    expect(build.status).toBe(version === '0.26.29' ? 503 : 200);
    expect(await build.json()).toMatchObject({ minCliVersion: '0.26.30', cliVersion: version });
  });
});
