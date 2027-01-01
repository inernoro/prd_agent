/**
 * Agent Key 目录的前端类型与「这把 Key 能做什么」说明（2026-11-25，Agent Key 管理一期）。
 *
 * 数据契约镜像 cds/src/services/agent-key-catalog.ts：来源与状态由服务端判定，
 * 这里只负责把它们翻成人话。
 *
 * describeAgentKey 是唯一的说明生成函数：签发前的实时预览、签发后的回执、列表
 * 详情三处都调用它，所以用户签发前读到的内容，就是签发后记录里写的内容。
 */

import type { ProjectAgentKeyPermissions } from '../../../src/shared/project-agent-key';

export type AgentKeyScope = 'project' | 'all' | 'create';
export type AgentKeyExpiry = 'never' | 'fixed' | 'sliding';

export type AgentKeySource =
  | { type: 'user'; via: 'console' | 'session'; actor?: string }
  | {
    type: 'agent';
    via: 'machine-api' | 'access-request' | 'self-service' | 'device-recovery' | 'project-create' | 'user-credential' | 'unspecified';
    agentName?: string;
    approvedBy?: string;
    requestId?: string;
    credentialId?: string;
    parentKeyId?: string;
  }
  | { type: 'unknown'; recordedAccount?: string; claimedBy?: string; claimedAt?: string };

export type AgentKeyStatusCode =
  | 'active'
  | 'expiring'
  | 'expired'
  | 'revoked'
  | 'principal-disabled'
  | 'principal-missing'
  | 'grant-revoked'
  | 'grant-pending';

export interface AgentKeyAccessView {
  scope: AgentKeyScope;
  projects: Array<{ id: string; name: string; missing?: true }>;
  canCreateProjects: boolean;
  /** 三类权限各自独立，可组合；范围是「只能创建新项目」时为空。 */
  grants: ProjectAgentKeyPermissions;
  legacyFullAccess?: true;
  deviceAccess?: 'preview' | 'collaboration';
  /** 项目开了凭据共享，本项目任何一把 Key 都不受 grants 限制。 */
  shared?: true;
  oneTime?: true;
}

export interface AgentKeyCatalogEntry {
  id: string;
  kind: 'project' | 'global';
  label: string;
  projectId?: string;
  access: AgentKeyAccessView;
  createdAt: string;
  createdBy?: string;
  lastUsedAt?: string;
  revokedAt?: string;
  expiresAt?: string;
  expiry: AgentKeyExpiry;
  source: AgentKeySource;
  status: { code: AgentKeyStatusCode; usable: boolean };
}

/** 列表行的稳定身份：项目 Key 的 8 位编号只在项目内唯一。 */
export function agentKeyRowId(entry: Pick<AgentKeyCatalogEntry, 'kind' | 'projectId' | 'id'>): string {
  return entry.kind === 'project' ? `project:${entry.projectId}:${entry.id}` : `global:${entry.id}`;
}

/** 校验接口返回，字段对不上就拒绝显示，不把半截数据当成有效状态。 */
export function isAgentKeyCatalogEntry(value: unknown): value is AgentKeyCatalogEntry {
  const v = value as Partial<AgentKeyCatalogEntry> | null;
  return Boolean(v && typeof v.id === 'string' && (v.kind === 'project' || v.kind === 'global')
    && typeof v.createdAt === 'string' && v.access && Array.isArray(v.access.projects) && v.access.grants
    && v.source && typeof v.source.type === 'string' && v.status && typeof v.status.code === 'string');
}

export const PROJECT_LEVELS = { rw: '读写', admin: '项目管理员' } as const;
export const PLANNING_LEVELS = { read: '只看', propose: '看和提案' } as const;
export const DESIGN_LEVELS = { read: '只看', feedback: '看和反馈', publish: '看和发布' } as const;

const PLANNING_LABEL = { read: '工程规划只读', propose: '工程规划提案' } as const;
const DESIGN_LABEL = { read: '设计稿只读', feedback: '设计实施反馈', publish: '设计稿发布' } as const;
const PLANNING_CAN = { read: ['查看工程规划与债务'], propose: ['查看工程规划与债务', '提交工程规划提案（由人处理后生效）'] };
const DESIGN_CAN = {
  read: ['查看私有设计稿'],
  feedback: ['查看私有设计稿', '提交设计实施反馈'],
  publish: ['查看私有设计稿', '提交设计实施反馈', '发布经 Git 校验的设计稿'],
};
const PROJECT_CAN = [
  '部署、重启、停止分支，查看部署记录与容器日志',
  '修改构建配置与项目环境变量',
];

export interface AgentKeyDescription {
  /** 一句话：拿到这把 Key 能干什么。签发前、回执都先说这句，清单按需展开。 */
  headline: string;
  scope: string;
  can: string[];
  cannot: string[];
  expiry: string;
  risk: { level: 'low' | 'mid' | 'high'; label: string; reason: string };
}

export interface DescribeInput {
  access: AgentKeyAccessView;
  expiry: AgentKeyExpiry;
  expiresAt?: string;
}

const DAY = 86_400_000;

export function formatKeyDateTime(value: string | number): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function describeExpiry(expiry: AgentKeyExpiry, expiresAt: string | undefined, now: number = Date.now()): string {
  if (expiry === 'never') return '永久有效，直到被吊销';
  if (!expiresAt) return '尚未选择失效日期';
  const at = Date.parse(expiresAt);
  if (Number.isNaN(at)) return '到期时间无法读取，请重新读取列表';
  if (at <= now) return `已于 ${formatKeyDateTime(at)} 失效`;
  const days = Math.ceil((at - now) / DAY);
  if (expiry === 'sliding') return `闲置 30 天自动失效，每次使用自动续期（目前到 ${formatKeyDateTime(at)}）`;
  return `${formatKeyDateTime(at)} 自动失效（还剩 ${days} 天）`;
}

/** 工程规划、设计两类权限的短句，拼进一句话说明。 */
function extraPhrases({ planningAccess, designAccess }: ProjectAgentKeyPermissions): string[] {
  return [
    planningAccess === 'propose' ? '提交工程规划提案' : planningAccess === 'read' ? '查看工程规划' : '',
    designAccess === 'publish' ? '发布设计稿' : designAccess === 'feedback' ? '提交设计反馈' : designAccess === 'read' ? '查看设计稿' : '',
  ].filter(Boolean);
}

function headlineOf(access: AgentKeyAccessView): string {
  if (access.scope === 'create') return '只能创建新项目，不能访问现有项目';
  const also = access.canCreateProjects ? '，也能创建新项目' : '';
  if (access.scope === 'all') return `能部署和修改全部项目，包括以后新建的${also}`;
  if (access.projects.length === 0) return '还没选项目';
  const names = access.projects.map((p) => p.name).join('、');
  const { projectAccess } = access.grants;
  if (access.shared) return `能读写 ${names} 的全部内容，因为这个项目开了凭据共享${also}`;
  if (access.legacyFullAccess) return `对 ${names} 有完整权限，包括签发和吊销它的 Key`;
  const extras = extraPhrases(access.grants).join('、');
  if (projectAccess) {
    return `${projectAccess === 'admin' ? `能部署、修改和删除 ${names}，还能吊销它的 Key` : `能部署和修改 ${names}`}${extras ? `，也能${extras}` : ''}${also || '，不能访问其他项目'}`;
  }
  return extras ? `在 ${names} 只能${extras}` : '还没选能做什么';
}

/** 唯一说明函数：签发预览、回执、列表详情共用。 */
export function describeAgentKey(input: DescribeInput, totalProjects?: number, now: number = Date.now()): AgentKeyDescription {
  const { access } = input;
  const names = access.projects.map((p) => (p.missing ? `${p.name}（项目已不存在）` : p.name));
  let scope: string;
  if (access.scope === 'project') {
    scope = names.length === 0 ? '尚未选择项目' : names.length === 1 ? `只能访问 ${names[0]}` : `只能访问 ${names.length} 个指定项目：${names.join('、')}`;
  } else if (access.scope === 'all') {
    scope = `可访问全部现有项目${typeof totalProjects === 'number' ? `（当前 ${totalProjects} 个）` : ''}，以后新建的项目也包括在内`;
  } else {
    scope = '不能访问任何现有项目，只能创建新项目。每建一个项目，CDS 会另发一把只能用于该项目的 Key';
  }
  if (access.scope !== 'create' && access.canCreateProjects) scope += '；也可以创建新项目';

  if (access.deviceAccess) {
    const collaboration = access.deviceAccess === 'collaboration';
    return { headline: accessShort(access), scope,
      can: ['查看分支和日志，部署、重启或停止预览', ...(collaboration ? ['参与项目设计、工程规划、实施反馈和验收'] : [])],
      cannot: ['不能管理项目密钥、系统设置、生产发布或访问其他项目', '断开这条连接会影响所有复用它的工作区'],
      expiry: describeExpiry(input.expiry, input.expiresAt, now),
      risk: { level: 'mid', label: '中风险', reason: '可以更新或停止预览服务' } };
  }
  const can: string[] = [];
  const cannot: string[] = [];
  const { projectAccess, planningAccess, designAccess } = access.grants;
  const full = Boolean(access.legacyFullAccess || access.shared);
  const writesProject = full || access.scope !== 'create' && Boolean(projectAccess);
  if (access.scope === 'create') {
    can.push('创建新项目', '每建一个项目，拿到该项目的读写 Key');
  } else if (access.legacyFullAccess && access.scope === 'all') {
    can.push('旧版全权：读写、配置并部署全部项目，也能创建项目（签发时还没有授权范围）');
  } else {
    if (writesProject) can.push(...PROJECT_CAN);
    if (access.shared) can.push('查看和修改工程规划与设计稿（项目开了凭据共享，每把 Key 都一样）');
    else if (access.legacyFullAccess) can.push('查看和修改工程规划与设计稿', '删除这个项目，签发和吊销它的 Key（旧版完整权限）');
    else {
      if (projectAccess === 'admin') can.push('删除这个项目', '查看和吊销这个项目的 Key');
      if (planningAccess) can.push(...PLANNING_CAN[planningAccess]);
      if (designAccess) can.push(...DESIGN_CAN[designAccess]);
    }
    if (access.canCreateProjects || access.scope === 'all') can.push('签发和吊销项目的 Key');
    if (access.canCreateProjects) can.push('创建新项目');
  }

  if (access.scope === 'project' && access.projects.length > 0) cannot.push('不能访问其他项目');
  if (access.scope === 'create') cannot.push('不能读取或修改任何现有项目');
  if (access.scope === 'project' && !writesProject) cannot.push('不能部署分支，不能修改构建配置或环境变量');
  // 只限一个项目的新 Key 不能管理 Key；全局 Key 与旧版 Key 沿用原有能力。
  const limitedKey = access.scope === 'project' && !access.canCreateProjects && !access.legacyFullAccess;
  cannot.push(!limitedKey ? '不能签发或吊销全局 Key' : projectAccess === 'admin' ? '不能签发新的 Key' : '不能签发或吊销 Key');
  if (writesProject) cannot.push('写入数据库需单独审批，已获批的操作按原范围执行');
  if (access.oneTime) cannot.push('建成第一个项目后自动吊销，只能用一次');

  let risk: AgentKeyDescription['risk'];
  if (access.scope === 'all') {
    risk = { level: 'high', label: '高风险', reason: '能改动全部项目，泄露后影响整个 CDS' };
  } else if (access.scope === 'project' && (projectAccess === 'admin' || access.legacyFullAccess)) {
    risk = { level: 'high', label: '高风险', reason: '能删除这个项目' };
  } else if (access.scope === 'create' || access.canCreateProjects) {
    risk = { level: 'mid', label: '中风险', reason: '能创建新项目' };
  } else if (writesProject) {
    risk = { level: 'mid', label: '中风险', reason: '能部署并修改这个项目' };
  } else if (designAccess === 'publish') {
    risk = { level: 'mid', label: '中风险', reason: '能发布设计稿' };
  } else {
    const submits = planningAccess === 'propose' || designAccess === 'feedback';
    risk = { level: 'low', label: '低风险', reason: submits ? '只能提交待人工处理的内容' : '只读' };
  }

  return { headline: headlineOf(access), scope, can, cannot, expiry: describeExpiry(input.expiry, input.expiresAt, now), risk };
}

export function sourceLabel(source: AgentKeySource): string {
  if (source.type === 'user') return '用户签发';
  if (source.type === 'agent') return 'AI Agent 签发';
  return '来源未记录';
}

/** 列表行里跟在来源后面的名字：谁签的、哪个 Agent。来源未记录时只说账号字段，不当成签发人。 */
export function sourceWho(source: AgentKeySource): string {
  if (source.type === 'user') return source.actor || '';
  if (source.type === 'agent') return source.agentName || '';
  return source.recordedAccount ? `账号字段 ${source.recordedAccount}` : '';
}

/** 来源的一句话说明，用于搜索。 */
export function sourceSentence(source: AgentKeySource): string {
  if (source.type === 'user') return `${source.actor ? `${source.actor} ` : ''}${source.via === 'session' ? '登录后签发或批准' : '在页面签发'}`;
  if (source.type === 'agent') {
    const agent = source.agentName || 'Agent';
    switch (source.via) {
      case 'access-request': return `${agent} 申请，${source.approvedBy ? `${source.approvedBy} ` : ''}批准`;
      case 'self-service': return `${agent} 用用户凭据自助签发`;
      case 'device-recovery': return `${agent} 设备接入，${source.approvedBy ? `${source.approvedBy} 确认` : '确认人未记录'}`;
      case 'project-create': return `${agent} 建项目时获得`;
      case 'user-credential': return '经用户凭据签发，具体通道未记录';
      case 'unspecified': return `${agent} 获得，具体方式未记录`;
      default: return '通过接口签发，没有人工会话';
    }
  }
  return source.recordedAccount ? `签发时未记录来源，账号字段为 ${source.recordedAccount}` : '签发时未记录来源';
}

/** 来源链：详情里逐步讲清这把 Key 是怎么来的。 */
export function sourceSteps(source: AgentKeySource): string[] {
  if (source.type === 'user') {
    const who = source.actor || '已登录用户';
    return [source.via === 'session' ? `${who} 登录 CDS 后签发；是自己签发还是批准了 Agent 的申请，当时没有记录` : `${who} 在 CDS 页面签发`];
  }
  if (source.type === 'unknown') {
    const steps = ['签发这把 Key 时没有记录来源，也不会根据名称推测。'];
    if (source.recordedAccount) steps.push(`记录里的账号字段是 ${source.recordedAccount}，但无法确认是本人签发还是批准了 Agent 申请。`);
    if (source.claimedBy) steps.push(`归属已由 ${source.claimedBy} 人工核对${source.claimedAt ? `（${formatKeyDateTime(source.claimedAt)}）` : ''}；核对的是归属，签发来源仍未记录。`);
    return steps;
  }
  const agent = source.agentName || 'Agent';
  switch (source.via) {
    case 'access-request':
      return [
        `${agent} 发起接入申请${source.requestId ? `（申请编号 ${source.requestId}）` : ''}`,
        `${source.approvedBy || '有权限的用户'} 在 CDS 页面批准`,
        'CDS 签发这把 Key，由 CLI 直接保存到项目本地',
      ];
    case 'self-service':
      return [
        `${agent} 使用用户凭据${source.credentialId ? ` ${source.credentialId}` : ''} 为已授权项目自助签发`,
        '该用户凭据被吊销或主体停用时，这把 Key 同时失效',
      ];
    case 'device-recovery':
      return [
        `${agent} 发起设备接入`,
        source.approvedBy ? `${source.approvedBy} 确认设备接入` : '接入已确认，未记录确认人',
        `CDS 为此连接${source.credentialId ? ` ${source.credentialId}` : ''} 签发这把项目 Key`,
      ];
    case 'project-create':
      return [
        `${agent} 使用“仅创建新项目”的 Key${source.parentKeyId ? ` ${source.parentKeyId}` : ''} 创建了项目`,
        'CDS 自动签发这把只能用于该项目的 Key',
      ];
    case 'user-credential':
      return [`经用户凭据${source.credentialId ? ` ${source.credentialId}` : ''} 签发；是自助签发还是设备接入，签发时没有记录`];
    case 'unspecified':
      return ['由 AI Agent 获得；是自助签发、建项目还是接口签发，当时没有记录'];
    default:
      return ['调用方没有人工登录会话（例如 bootstrap 静态 Key），通过接口签发'];
  }
}

export const STATUS_TEXT: Record<AgentKeyStatusCode, string> = {
  active: '有效',
  expiring: '即将过期',
  expired: '已过期',
  revoked: '已吊销',
  'principal-disabled': '所属主体已停用',
  'principal-missing': '所属主体不存在',
  'grant-revoked': '项目授权已收回',
  'grant-pending': '授权保存中',
};

export function statusText(entry: Pick<AgentKeyCatalogEntry, 'status' | 'expiresAt'>, now: number = Date.now()): string {
  if (entry.status.code === 'expiring' && entry.expiresAt) {
    const left = Date.parse(entry.expiresAt) - now;
    if (left > 0) return left < DAY ? `${Math.max(1, Math.round(left / 3_600_000))} 小时后过期` : `${Math.ceil(left / DAY)} 天后过期`;
  }
  return STATUS_TEXT[entry.status.code];
}

/** 列表「能访问」一栏：第一行是哪些项目，第二行是能做什么。 */
export function accessParts(access: AgentKeyAccessView): { scope: string; permission: string } {
  if (access.scope === 'create') return { scope: '不含现有项目', permission: access.oneTime ? '只能建一个新项目' : '只能创建新项目' };
  const scope = access.scope === 'all' ? '全部项目' : access.projects.map((p) => p.name).join('、') || '未选项目';
  if (access.deviceAccess) return { scope, permission: access.deviceAccess === 'collaboration' ? '项目协作与预览' : '预览与日志' };
  if (access.shared) return { scope, permission: '项目内共享，全部可读写' };
  if (access.legacyFullAccess) return { scope, permission: '旧版完整权限' };
  const { projectAccess, planningAccess, designAccess } = access.grants;
  const permission = [
    projectAccess ? PROJECT_LEVELS[projectAccess] : '',
    planningAccess ? PLANNING_LABEL[planningAccess] : '',
    designAccess ? DESIGN_LABEL[designAccess] : '',
    access.canCreateProjects ? '可建项目' : '',
  ].filter(Boolean).join('、');
  return { scope, permission: permission || '未授予任何权限' };
}

/** 搜索用的一行文字。 */
export function accessShort(access: AgentKeyAccessView): string {
  const { scope, permission } = accessParts(access);
  return `${scope} · ${permission}`;
}

/** 列表「有效期」一栏：能用的说到什么时候，不能用的说为什么。 */
export function validityText(entry: Pick<AgentKeyCatalogEntry, 'status' | 'expiry' | 'expiresAt'>, now: number = Date.now()): string {
  if (entry.status.code !== 'active') return statusText(entry, now);
  if (entry.expiry === 'never' || !entry.expiresAt) return '永久';
  if (entry.expiry === 'sliding') return '闲置 30 天后失效';
  return `到 ${formatKeyDateTime(entry.expiresAt).slice(0, 10)}`;
}

/** 页首一句话：现在有多少把能用，哪些值得留意。 */
export function catalogHeadline(entries: AgentKeyCatalogEntry[]): string {
  const usable = entries.filter((entry) => entry.status.usable);
  if (usable.length === 0) return '现在没有能用的 Key。';
  const wide = usable.filter((entry) => entry.access.scope === 'all').length;
  const soon = usable.filter((entry) => entry.status.code === 'expiring').length;
  const notes = [wide ? `${wide} 把能访问全部项目` : '', soon ? `${soon} 把 3 天内过期` : ''].filter(Boolean);
  return `${usable.length} 把能用${notes.length ? `，其中 ${notes.join('，')}` : ''}。`;
}

/** 交给 Agent 或脚本用的环境变量，变量名与 cdscli 读取的一致。 */
export function agentKeyEnv({ host, plaintext, projectId }: { host: string; plaintext: string; projectId?: string }): string {
  return (projectId
    ? [`CDS_HOST=${host}`, `CDS_PROJECT_ID=${projectId}`, `CDS_PROJECT_KEY=${plaintext}`]
    : [`CDS_HOST=${host}`, `AI_ACCESS_KEY=${plaintext}`]).join('\n');
}

export type ExpiryChoice = 'never' | '1' | '7' | '30' | '90' | 'date';

/** 页面上选的有效期 → 说明函数的输入。选了「指定日期」但日期无效时仍是定期，不能说成永久。 */
export function expiryChoiceToDescribe(choice: ExpiryChoice, date: string, now: number = Date.now()): Pick<DescribeInput, 'expiry' | 'expiresAt'> {
  const iso = expiryChoiceToIso(choice, date, now);
  if (iso === undefined) return { expiry: 'never' };
  return { expiry: 'fixed', ...(iso ? { expiresAt: iso } : {}) };
}

/** 页面上选的有效期 → 提交给接口的 expiresAt（undefined = 永久）。指定日期取当天 23:59。 */
export function expiryChoiceToIso(choice: ExpiryChoice, date: string, now: number = Date.now()): string | undefined | null {
  if (choice === 'never') return undefined;
  if (choice === 'date') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const at = new Date(`${date}T23:59:00`).getTime();
    return Number.isNaN(at) || at <= now ? null : new Date(at).toISOString();
  }
  return new Date(now + Number(choice) * DAY).toISOString();
}
