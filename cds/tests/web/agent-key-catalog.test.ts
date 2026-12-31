/**
 * Agent Key 管理页的说明函数（web/src/lib/agentKeyCatalog.ts）。
 *
 * 签发预览、签发回执、列表详情都调用 describeAgentKey；这里守住它说的话：
 * 范围、能做 / 不能做、到期、风险等级，以及来源不靠猜。
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  accessShort,
  describeAgentKey,
  accessParts,
  agentKeyEnv,
  catalogHeadline,
  expiryChoiceToDescribe,
  sourceWho,
  validityText,
  expiryChoiceToIso,
  sourceSentence,
  sourceSteps,
  statusText,
  type AgentKeyAccessView,
} from '../../web/src/lib/agentKeyCatalog';

const RW: AgentKeyAccessView['grants'] = { projectAccess: 'rw' };
const project = (grants: AgentKeyAccessView['grants'] = RW): AgentKeyAccessView => ({
  scope: 'project', projects: [{ id: 'p1', name: 'Alpha' }], canCreateProjects: false, grants,
});
const NOW = Date.parse('2026-11-25T00:00:00Z');

describe('describeAgentKey', () => {
  it('单项目读写：中风险，说清不能访问其他项目与数据库写入要审批', () => {
    const d = describeAgentKey({ access: project(), expiry: 'never' }, 5, NOW);
    expect(d.scope).toBe('只能访问 Alpha');
    expect(d.can).toContain('修改构建配置与项目环境变量');
    expect(d.cannot).toEqual(expect.arrayContaining(['不能访问其他项目', '不能签发或吊销 Key', '写入数据库需单独审批，已获批的操作按原范围执行']));
    expect(d.expiry).toBe('永久有效，直到被吊销');
    expect(d.risk.level).toBe('mid');
  });

  it.each([
    ['preview', '预览与日志'],
    ['collaboration', '项目协作与预览'],
  ] as const)('设备 %s 以服务端返回的范围为准，列表和详情不能套用普通项目读写', (deviceAccess, permission) => {
    const access = { ...project(), deviceAccess };
    const d = describeAgentKey({ access, expiry: 'fixed', expiresAt: '2026-12-02T00:00:00Z' }, 5, NOW);
    expect(accessParts(access)).toEqual({ scope: 'Alpha', permission });
    expect(d.headline).toBe(accessShort(access));
    expect(d.scope).toBe('只能访问 Alpha');
    expect(d.can).toContain('查看分支和日志，部署、重启或停止预览');
    expect(d.can).not.toContain('修改构建配置与项目环境变量');
    expect(d.can.some(line => /设计.*工程规划.*实施反馈.*验收/.test(line))).toBe(deviceAccess === 'collaboration');
    expect(d.cannot.join()).toMatch(/生产发布.*其他项目.*所有复用它的工作区/);
    expect(d.risk.level).toBe('mid');
    expect(d.expiry).toContain('还剩 7 天');
  });

  it('全部项目一律高风险，并说明包括以后新建的项目', () => {
    const d = describeAgentKey({ access: { scope: 'all', projects: [], canCreateProjects: false, grants: RW }, expiry: 'never' }, 7, NOW);
    expect(d.scope).toContain('当前 7 个');
    expect(d.scope).toContain('以后新建的项目也包括在内');
    expect(d.risk.level).toBe('high');
  });

  it('只读模块权限是低风险，且明说不能部署或改配置', () => {
    const d = describeAgentKey({ access: project({ planningAccess: 'read' }), expiry: 'never' }, 5, NOW);
    expect(d.can).toEqual(['查看工程规划与债务']);
    expect(d.cannot).toContain('不能部署分支，不能修改构建配置或环境变量');
    expect(d.risk.level).toBe('low');
  });

  it('仅创建新项目：不能碰现有项目，一次性授权要说明只能用一次', () => {
    const d = describeAgentKey({ access: { scope: 'create', projects: [], canCreateProjects: true, grants: {}, oneTime: true }, expiry: 'never' }, 3, NOW);
    expect(d.scope).toContain('不能访问任何现有项目');
    expect(d.cannot).toEqual(expect.arrayContaining(['不能读取或修改任何现有项目', '建成第一个项目后自动吊销，只能用一次']));
    expect(d.risk.level).toBe('mid');
  });

  it('存量全局 Key 没有授权范围：如实说明是旧版全权', () => {
    const d = describeAgentKey({ access: { scope: 'all', projects: [], canCreateProjects: true, grants: RW, legacyFullAccess: true }, expiry: 'never' }, 2, NOW);
    expect(d.can[0]).toContain('旧版全权');
    expect(accessShort({ scope: 'all', projects: [], canCreateProjects: true, grants: RW, legacyFullAccess: true })).toBe('全部项目 · 旧版完整权限');
  });

  it('项目管理员：高风险，写出能删项目、能吊销 Key，但不能签发', () => {
    const d = describeAgentKey({ access: project({ projectAccess: 'admin' }), expiry: 'never' }, 5, NOW);
    expect(d.can).toEqual(expect.arrayContaining(['删除这个项目', '查看和吊销这个项目的 Key']));
    expect(d.cannot).toContain('不能签发新的 Key');
    expect(d.risk.level).toBe('high');
    expect(accessShort(project({ projectAccess: 'admin' }))).toBe('Alpha · 项目管理员');
  });

  it('三类权限可以组合，每一类都写进说明和列表', () => {
    const access = project({ projectAccess: 'rw', planningAccess: 'read', designAccess: 'publish' });
    const d = describeAgentKey({ access, expiry: 'never' }, 5, NOW);
    expect(d.headline).toBe('能部署和修改 Alpha，也能查看工程规划、发布设计稿，不能访问其他项目');
    expect(d.can).toEqual(expect.arrayContaining(['修改构建配置与项目环境变量', '查看工程规划与债务', '发布经 Git 校验的设计稿']));
    expect(accessShort(access)).toBe('Alpha · 读写、工程规划只读、设计稿发布');
  });

  it('旧版项目 Key 与开了凭据共享的项目，说明不低报实际权限', () => {
    const legacy = describeAgentKey({ access: { ...project({}), legacyFullAccess: true }, expiry: 'never' }, 5, NOW);
    expect(legacy.can.join()).toContain('签发和吊销它的 Key');
    expect(legacy.cannot).not.toContain('不能签发或吊销 Key');
    expect(legacy.risk.level).toBe('high');
    const shared = describeAgentKey({ access: { ...project({ designAccess: 'read' }), shared: true }, expiry: 'never' }, 5, NOW);
    expect(shared.can).toContain('修改构建配置与项目环境变量');
    expect(shared.cannot).not.toContain('不能部署分支，不能修改构建配置或环境变量');
    expect(shared.headline).toContain('凭据共享');
  });

  it('到期说明区分固定与滑动续期', () => {
    expect(describeAgentKey({ access: project(), expiry: 'fixed', expiresAt: '2026-12-02T00:00:00Z' }, 1, NOW).expiry).toContain('还剩 7 天');
    expect(describeAgentKey({ access: project(), expiry: 'sliding', expiresAt: '2026-12-20T00:00:00Z' }, 1, NOW).expiry).toContain('每次使用自动续期');
    expect(describeAgentKey({ access: project(), expiry: 'fixed', expiresAt: '2026-11-20T00:00:00Z' }, 1, NOW).expiry).toContain('已于');
  });
});

describe('来源与状态文案', () => {
  it('Agent 申请经批准：写出 Agent 与批准人', () => {
    expect(sourceSentence({ type: 'agent', via: 'access-request', agentName: 'Codex', approvedBy: 'alice' })).toBe('Codex 申请，alice 批准');
  });
  it('设备接入只展示已记录的确认人与连接，不猜测管理员代批或指定页面', () => {
    const source = { type: 'agent' as const, via: 'device-recovery' as const, credentialId: 'uc_9', agentName: '助手' };
    expect(sourceSentence(source)).toContain('确认人未记录');
    expect(sourceSteps(source).join()).toContain('未记录确认人');
    const known = { ...source, approvedBy: 'alice' };
    expect(sourceSentence(known)).toBe('助手 设备接入，alice 确认');
    expect(sourceSteps(known).join()).toMatch(/alice 确认设备接入.*uc_9/);
    expect([...sourceSteps(source), ...sourceSteps(known)].join()).not.toMatch(/管理员|用户管理|批准/);
  });
  it('来源未记录不推测签发人，只交代账号字段这一事实', () => {
    const source = { type: 'unknown' as const, recordedAccount: 'bob' };
    expect(sourceSentence(source)).toBe('签发时未记录来源，账号字段为 bob');
    expect(sourceSteps(source).join('')).toContain('无法确认是本人签发还是批准了 Agent 申请');
    // 只记了「由登录用户完成」的 Key：归为用户，但不说成一定是在页面亲手签发。
    expect(sourceSentence({ type: 'user', via: 'session', actor: 'bob' })).toBe('bob 登录后签发或批准');
  });
  it('即将过期的 Key 给出剩余时间', () => {
    expect(statusText({ status: { code: 'expiring', usable: true }, expiresAt: '2026-11-27T00:00:00Z' }, NOW)).toBe('2 天后过期');
    expect(statusText({ status: { code: 'expiring', usable: true }, expiresAt: '2026-11-25T05:00:00Z' }, NOW)).toBe('5 小时后过期');
    expect(statusText({ status: { code: 'grant-revoked', usable: false } }, NOW)).toBe('项目授权已收回');
  });
});

describe('有效期选择', () => {
  it('永久不提交到期时间，天数换算成具体时间，指定日期取当天 23:59', () => {
    expect(expiryChoiceToIso('never', '', NOW)).toBeUndefined();
    expect(expiryChoiceToIso('7', '', NOW)).toBe('2026-12-02T00:00:00.000Z');
    expect(expiryChoiceToIso('date', '2026-12-31', NOW)).toBe(new Date('2026-12-31T23:59:00').toISOString());
    expect(expiryChoiceToIso('date', '', NOW)).toBeNull();
    expect(expiryChoiceToIso('date', '2026-01-01', NOW)).toBeNull();
  });

  it('选了指定日期但还没选好日期时，说明不能写成永久有效', () => {
    const text = (choice: Parameters<typeof expiryChoiceToDescribe>[0], date: string) =>
      describeAgentKey({ access: project(), ...expiryChoiceToDescribe(choice, date, NOW) }, 1, NOW).expiry;
    expect(text('date', '')).toBe('尚未选择失效日期');
    expect(text('date', '2026-01-01')).toBe('尚未选择失效日期');
    expect(text('date', '2026-12-31')).toContain('自动失效');
    expect(text('never', '')).toBe('永久有效，直到被吊销');
  });
});

describe('签发前的一句话与列表各栏', () => {
  it('一句话先说能干什么，再说碰不到什么', () => {
    const say = (access: Parameters<typeof describeAgentKey>[0]['access']) => describeAgentKey({ access, expiry: 'never' }, 3, NOW).headline;
    expect(say(project())).toMatch(/^能部署和修改 .+，不能访问其他项目$/);
    expect(say(project({ designAccess: 'read' }))).toBe('在 Alpha 只能查看设计稿');
    expect(say(project({}))).toBe('还没选能做什么');
    expect(say({ scope: 'all', projects: [], canCreateProjects: true, grants: RW })).toBe('能部署和修改全部项目，包括以后新建的，也能创建新项目');
    expect(say({ scope: 'create', projects: [], canCreateProjects: true, grants: {} })).toBe('只能创建新项目，不能访问现有项目');
    expect(say({ scope: 'project', projects: [], canCreateProjects: false, grants: RW })).toBe('还没选项目');
  });

  it('有效期一栏：能用的说到什么时候，不能用的说为什么', () => {
    const active = { code: 'active' as const, usable: true };
    expect(validityText({ status: active, expiry: 'never' }, NOW)).toBe('永久');
    expect(validityText({ status: active, expiry: 'fixed', expiresAt: '2026-12-20T04:00:00Z' }, NOW)).toBe('到 2026-12-20');
    expect(validityText({ status: active, expiry: 'sliding', expiresAt: '2026-12-20T04:00:00Z' }, NOW)).toBe('闲置 30 天后失效');
    expect(validityText({ status: { code: 'expiring', usable: true }, expiry: 'fixed', expiresAt: '2026-11-27T00:00:00Z' }, NOW)).toBe('2 天后过期');
    expect(validityText({ status: { code: 'revoked', usable: false }, expiry: 'never' }, NOW)).toBe('已吊销');
  });

  it('来源未记录时只说账号字段，不当成签发人', () => {
    expect(sourceWho({ type: 'user', via: 'console', actor: 'li.wei' })).toBe('li.wei');
    expect(sourceWho({ type: 'unknown', recordedAccount: 'li.wei' })).toBe('账号字段 li.wei');
    expect(sourceWho({ type: 'unknown' })).toBe('');
  });

  it('页首只数能用的 Key，并点出范围大和快过期的', () => {
    const key = (scope: 'project' | 'all', code: 'active' | 'expiring' | 'revoked') => ({
      access: { ...project(), scope }, status: { code, usable: code !== 'revoked' },
    }) as Parameters<typeof catalogHeadline>[0][number];
    expect(catalogHeadline([key('project', 'active'), key('all', 'active'), key('project', 'expiring'), key('all', 'revoked')])).toBe('3 把能用，其中 1 把能访问全部项目，1 把 3 天内过期。');
    expect(catalogHeadline([key('project', 'active')])).toBe('1 把能用。');
    expect(catalogHeadline([key('all', 'revoked')])).toBe('现在没有能用的 Key。');
  });

  it('环境变量名与 cdscli 读取的一致：项目 Key 与全局 Key 用不同变量', () => {
    expect(agentKeyEnv({ host: 'https://cds.example', plaintext: 'P', projectId: 'demo' })).toBe('CDS_HOST=https://cds.example\nCDS_PROJECT_ID=demo\nCDS_PROJECT_KEY=P');
    expect(agentKeyEnv({ host: 'https://cds.example', plaintext: 'G' })).toBe('CDS_HOST=https://cds.example\nAI_ACCESS_KEY=G');
    const cli = fs.readFileSync(path.resolve(__dirname, '../../../.claude/skills/cds/cli/cdscli.py'), 'utf8');
    for (const name of ['CDS_HOST', 'CDS_PROJECT_ID', 'CDS_PROJECT_KEY', 'AI_ACCESS_KEY']) expect(cli).toContain(`"${name}"`);
  });

  it('只能建新项目的 Key 不写成能访问某个项目', () => {
    expect(accessParts({ scope: 'create', projects: [], canCreateProjects: true, grants: {}, oneTime: true })).toEqual({ scope: '不含现有项目', permission: '只能建一个新项目' });
  });
});

describe('接线：说明只有一个来源', () => {
  it('每次打开签发都从头开始，不沿用上次取消时的选择', () => {
    const page = fs.readFileSync(path.resolve(__dirname, '../../web/src/pages/cds-settings/tabs/AccessKeysTab.tsx'), 'utf8');
    expect(page).toMatch(/function openSign\([^)]*\): void \{[^}]*setDraft\(defaultDraft\(/);
  });


  it('签发预览、回执与列表详情都调用 describeAgentKey，页面里没有第二份说明拼装', () => {
    const page = fs.readFileSync(path.resolve(__dirname, '../../web/src/pages/cds-settings/tabs/AccessKeysTab.tsx'), 'utf8');
    // 三处：签发表单预览、签发回执、列表行详情（另一处是结果未知时的请求快照摘要）。
    expect(page.match(/describeAgentKey\(/g)?.length).toBeGreaterThanOrEqual(4);
    // 列表状态来自服务端判定，页面不再用 revokedAt 自己推「有效」。
    expect(page).not.toMatch(/revokedAt \? '已吊销' : .*'有效'/);
    expect(page).toContain('/api/global-agent-keys/catalog');
  });
});
