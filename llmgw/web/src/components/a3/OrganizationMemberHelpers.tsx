import type { OrganizationData } from '@/lib/types';

export type OrganizationMemberItem = OrganizationData['members'][number];

export type MemberKind = 'human' | 'bot';

export function classifyMemberKind(member: OrganizationMemberItem): MemberKind {
  const provider = (member.identityProvider || '').trim().toLowerCase();
  const uname = (member.username || '').trim().toLowerCase();
  const dname = (member.displayName || '').trim();
  if (provider === 'stable-smoke' || provider === 'automation' || provider === 'service') return 'bot';
  if (/^(stsmk-|smoke-|traceuat|uat-|ci-|bot-)/.test(uname) || /\.traceuat-/.test(uname)) return 'bot';
  if (/(冒烟|验收临时|只读临时|自动化|机器人)/.test(dname)) return 'bot';
  return 'human';
}

export function describeMemberAuthSource(member: OrganizationMemberItem): {
  label: string;
  tone: 'map' | 'bot' | 'local';
  tag?: string;
} {
  const provider = (member.identityProvider || '').trim().toLowerCase();
  const uname = (member.username || '').trim().toLowerCase();
  const kind = classifyMemberKind(member);
  if (provider === 'stable-smoke' || uname.startsWith('stsmk-')) {
    return { label: 'CDS 平台联邦冒烟授权', tone: 'bot', tag: '自动化' };
  }
  if (kind === 'bot') {
    return { label: '临时验收 / 系统授权', tone: 'bot', tag: '临时' };
  }
  if (provider === 'map') {
    return { label: 'MAP 平台单点登录', tone: 'map' };
  }
  if (uname.startsWith('map-internal.')) {
    return { label: '独立账密（组织同步）', tone: 'local' };
  }
  return { label: '独立账密登录', tone: 'local' };
}

export function describeMemberRole(role: string): { title: string; detail: string } {
  const key = (role || '').toLowerCase();
  if (key === 'owner') return { title: '所有者（Owner）', detail: '租户、成员与全部配置' };
  if (key === 'admin') return { title: '管理员（Admin）', detail: '路由、密钥、费用与审计' };
  if (key === 'developer') return { title: '开发者（Developer）', detail: '管理自己团队的调用方和密钥' };
  if (key === 'viewer') return { title: '只读（Viewer）', detail: '仅查看请求记录与用量' };
  if (key === 'billing') return { title: '财务（Billing）', detail: '只查看预算与用量' };
  return { title: role || '未分配', detail: '按成员配置授予权限' };
}

export function memberAvatarText(member: OrganizationMemberItem, kind: MemberKind): string {
  if (kind === 'bot') {
    const d = (member.displayName || '').trim();
    if (d.includes('验收')) return '验';
    return '机';
  }
  const raw = (member.displayName || member.username || '?').trim();
  return raw.slice(0, 1).toUpperCase();
}
