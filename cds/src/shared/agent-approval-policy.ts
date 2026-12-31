import { AGENT_SETUP_MANIFEST_PATH } from './agent-setup.js';

/**
 * Agent Key 首页和免登录接入清单共用的决策顺序。只说明怎样申请，不参与鉴权。
 * 这里绝不能放项目、账号、申请或凭据数据。
 */
export const AGENT_APPROVAL_POLICY = {
  version: 'cds-agent-approval.v1',
  match: 'first',
  fallback: 'stop',
  summary: '每个操作只看最先符合的一项。已获准的步骤不用再批。',
  rules: [
    {
      id: 'stop', label: '暂停处理',
      when: '目标不明、身份失效、本次申请被拒或撤回、平台不支持。',
      action: '说明原因，不发新申请。',
    },
    {
      id: 'reuse', label: '直接执行',
      when: '用户已委托，权限和必要审批都有效。',
      action: '换目录或智能体先核验原连接。按原范围改设计稿、部署预览、查日志或回填验收。',
    },
    {
      id: 'resume', label: '跟进原申请',
      when: '同一申请还在等待或结果不明。',
      action: '按原编号核对，获批后复查权限并继续。',
    },
    {
      id: 'system', label: '系统管理员审批',
      when: '涉及 CDS 自更新、主机管理、全站权限、预览库授权变更或样本导入。',
      action: '单独交系统管理员决定，项目授权不覆盖。',
    },
    {
      id: 'separate', label: '单独审批',
      when: '生产发布或回滚、跨项目操作、共享库写入、创建或删除项目、变更他人权限。',
      action: '逐项说明影响和恢复办法。',
    },
    {
      id: 'task', label: '按任务临时申请',
      when: '只需一份草稿、某版反馈、一个服务的额外日志或一张预览表的抽样。',
      action: '限定对象和时长，任务结束就释放。',
    },
    {
      id: 'project', label: '项目接入一次',
      when: '受托持续协作，缺少本项目的常规权限。',
      action: '设计、实施、预览和验收一次说清。新设备由本人登录确认，沿用有效项目授权，无需转发 Key。',
    },
  ],
  grouping: '同一项目、同一任务、同一授权能覆盖的步骤只申请一次。查日志和查表可以一起说明，各自批准和收回。高风险操作单独审。',
  duration: '运维中的「授权 7 天」只复用发起方、操作和参数都相同的请求。项目授权按自身有效期执行。',
  boundary: '以站点实际权限为准。无法判断或没有合适入口时先核实，不扩大授权，不让用户转发 Key。',
} as const;

/** The link is public and intentionally carries no project or key identifiers. */
export function agentApprovalPrompt(origin: string): string {
  return `请按 CDS「Agent Key → 审批方式」处理。匿名读取 ${origin}${AGENT_SETUP_MANIFEST_PATH} 的 approvalPolicy，读不到就看 cds 技能的 reference/approval-policy.json。逐项按顺序判断，只申请缺少的范围。`;
}
