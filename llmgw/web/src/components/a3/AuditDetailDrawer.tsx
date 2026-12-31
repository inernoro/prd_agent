import type { OperationAuditItem } from '@/lib/types';
import type { AuditChainIndexItem } from '@/lib/platformOpsApi';
import { Drawer, Sec, Tag } from './kit';
import { fmtDate } from '@/lib/logsHelpers';

export const AUDIT_ACTION_LABELS: Record<string, string> = {
  'map.preview-session-check': '预览会话巡检',
  'model-upgrade.discovery.response': '模型升级发现巡检',
  'model-upgrade.check': '模型升级版本巡检',
  'platform.create': '添加上游',
  'platform.update': '修改上游配置',
  'platform.set_enabled': '修改上游启停状态',
  'platform.delete': '删除上游',
  'platform.models.import': '导入上游模型',
  'platform.claim_to_gateway': '导入上游配置',
  'platform.check_api_key': '验证上游密钥',
  'platform.rotate_api_key': '轮换上游密钥',
  'platform.delete_api_key': '删除上游密钥',
  'platform.bulk_rotate_api_key': '批量轮换上游密钥',
  'platform.cleanup_unused_models': '清理上游未使用模型',
  'pocket_group.create': '新建多口袋轮换组',
  'pocket_group.update': '更新多口袋轮换组',
  'pocket_group.upsert': '更新多口袋轮换组',
  'pocket_group.delete': '删除多口袋轮换组',
  'pocket_group.recover': '探测归位轮换口袋',
  'pocket-group.upsert': '更新多口袋轮换组',
  'bark_alert.update': '修改 Bark 手机提醒',
  'bark_alert.test': '发送 Bark 测试通知',
  'tenant.create': '创建租户',
  'tenant.delete': '删除租户',
  'team.create': '创建团队',
  'team.update': '修改团队',
  'team.delete': '删除团队',
  'membership.create': '添加成员',
  'membership.update': '修改成员权限',
  'membership.delete': '移出成员',
  'membership.invalidate_sessions': '使成员会话失效',
  'service_key.create': '创建接入密钥',
  'service_key.create_wildcard': '创建通配密钥',
  'service_key.rotation_client_cutover': '完成密钥轮换切换',
  'service_key.rotation_abort': '中止密钥轮换',
  'service_key.revoke': '撤销接入密钥',
  'prompt_policy.update': '保存提示词策略版本',
  'prompt_policy.rollback': '回滚提示词策略',
  'model.create': '创建模型',
  'model.update': '修改模型配置',
  'model.set_enabled': '修改模型启停状态',
  'model.rotate_api_key': '轮换模型密钥',
  'model.delete_api_key': '删除模型密钥',
  'model.pricing.apply': '补齐模型单价',
  'pricing.auto_apply': '自动采集批量补价',
  'pricing.quick_fill': '一键参考单价补齐',
  'mcp.tool.execute': '执行 MCP 工具',
  'mcp.high_risk.intercepted': 'MCP 高危拦截',
  'team_key_request.create': '提交团队密钥申请',
  'team_key_request.approve': '批准团队密钥申请',
  'team_key_request.reject': '驳回团队密钥申请',
  'team.budget.update': '更新团队预算上限',
  'exchange.create': '创建转接上游',
  'exchange.update': '修改转接映射',
  'exchange.rotate_api_key': '轮换转接密钥',
  'exchange.delete_api_key': '删除转接密钥',
  'exchange.claim_to_gateway': '导入旧转接上游',
  'pool.model.add': '向模型池增加模型',
  'pool.model.update': '修改模型池成员',
  'pool.model.remove': '移除模型池成员',
  'logical_model.create': '新建公开模型',
  'logical_model.update': '修改公开模型',
  'logical_model.delete': '删除公开模型',
  'logical-model.create': '新建公开模型',
  'logical-model.update': '修改公开模型',
  'logical-model.delete': '删除公开模型',
  'app_caller.update': '更新调用方治理',
  'app-caller.update': '更新调用方治理',
  'cost.reconciliation.import': '导入供应商账单',
  'governance.tenant.update': '修改租户预算与限流',
};

export const AUDIT_TARGET_LABELS: Record<string, string> = {
  'gateway-request': '网关会话请求',
  llmgw_platform: '上游供应方',
  platform: '上游供应方',
  llmgw_key_pocket_group: '多口袋轮换组',
  llmgw_pocket_group: '多口袋轮换组',
  pocket_group: '多口袋轮换组',
  llmgw_tenant: '租户',
  llmgw_team: '团队',
  llmgw_membership: '成员关系',
  llmgw_service_key: '接入密钥',
  llmgw_prompt_policy: '提示词策略',
  llmgw_model: '上游模型',
  llmgw_model_exchange: '转接上游',
  llmgw_pool: '模型池',
  llmgw_logical_model: '公开模型',
  llmgw_app_caller: '调用方',
  llmgw_cost_reconciliation: '费用对账记录',
  mcp_tool: 'MCP 工具',
  llmgw_team_key_requests: '团队密钥申请',
  llmgw_team_budgets: '团队预算',
};

export function auditActionLabel(value?: string | null): string {
  if (!value) return '未记录操作';
  return AUDIT_ACTION_LABELS[value] ?? value;
}

export function auditTargetTypeLabel(value?: string | null): string {
  if (!value) return '配置对象';
  return AUDIT_TARGET_LABELS[value] ?? value;
}

export function isSystemAuditAction(value?: string | null): boolean {
  return value === 'map.preview-session-check'
    || value === 'model-upgrade.discovery.response'
    || value === 'model-upgrade.check';
}

export function formatAuditTime(value?: string | null): string {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return `${fmtDate(value)} ${d.toLocaleTimeString('zh-CN', { hourCycle: 'h23' })}`;
}

export function summarizeAuditItem(item: OperationAuditItem): string {
  const actor = item.actorUsername || item.actorUserId || '系统';
  const action = auditActionLabel(item.action);
  const target = item.targetName || item.targetId || auditTargetTypeLabel(item.targetType);
  if (item.action === 'map.preview-session-check') {
    const outcome = item.reason === 'active' ? '会话有效' : item.reason ? `核验结果：${item.reason}` : '已完成核验';
    return `预览环境自动核对 MAP 单点会话状态（${outcome}），属系统例行巡检。`;
  }
  if (item.action === 'model-upgrade.check' || item.action === 'model-upgrade.discovery.response') {
    const suffix = item.reason ? `（${item.reason}）` : '';
    return `后台定时执行「${action}」（${target}），状态：${item.success ? '完成' : '未通过'}${suffix}，属系统例行巡检。`;
  }
  const suffix = item.reason ? `；备注：${item.reason}` : '';
  return `${actor} 对「${target}」执行了「${action}」，执行${item.success ? '成功' : '未通过'}${suffix}。`;
}

function prettyJson(raw?: string | null): string {
  if (!raw) return '{}';
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

export function AuditDetailDrawer({
  item,
  chainInfo,
  onClose,
  onFilterAction,
  onFilterTargetType,
  onFilterActor,
}: {
  item: OperationAuditItem;
  chainInfo?: AuditChainIndexItem | null;
  onClose: () => void;
  onFilterAction: (value: string) => void;
  onFilterTargetType: (value: string) => void;
  onFilterActor: (value: string) => void;
}) {
  return (
    <Drawer
      title={auditActionLabel(item.action)}
      badge={<Tag tone={item.success ? 'ok' : 'err'}>{item.success ? '成功' : '失败'}</Tag>}
      idline={<span className="a3-mono">{formatAuditTime(item.createdAt)}</span>}
      onClose={onClose}
      testid="audit-detail-drawer"
    >
      <Sec title="人话变更摘要">
        <div className="lg-audit-summary-box">
          {summarizeAuditItem(item)}
        </div>
      </Sec>

      <Sec title="核心信息">
        <dl className="a3-kv">
          <dt>影响对象</dt>
          <dd>{item.targetName || item.targetId || '未记录'}</dd>
          <dt>对象类型</dt>
          <dd>{auditTargetTypeLabel(item.targetType)} {item.targetType ? <span className="a3-mono a3-t3">({item.targetType})</span> : null}</dd>
          <dt>对象编号</dt>
          <dd className="a3-mono">{item.targetId || '—'}</dd>
          <dt>操作者</dt>
          <dd>{item.actorUsername || item.actorUserId || '未记录'}</dd>
          <dt>原始动作</dt>
          <dd className="a3-mono">{item.action || '—'}</dd>
          <dt>来源 IP</dt>
          <dd className="a3-mono">{item.remoteIp || '内部调用 / 未记录'}</dd>
          {item.reason ? (
            <>
              <dt>说明 / 原因</dt>
              <dd>{item.reason}</dd>
            </>
          ) : null}
        </dl>
      </Sec>

      <Sec title="快捷筛选">
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {item.actorUsername ? (
            <button type="button" className="a3-btn is-sm" onClick={() => { onFilterActor(item.actorUsername!); onClose(); }}>
              只看此操作者
            </button>
          ) : null}
          {item.action ? (
            <button type="button" className="a3-btn is-sm" onClick={() => { onFilterAction(item.action!); onClose(); }}>
              只看此类动作
            </button>
          ) : null}
          {item.targetType ? (
            <button type="button" className="a3-btn is-sm" onClick={() => { onFilterTargetType(item.targetType!); onClose(); }}>
              只看此类对象
            </button>
          ) : null}
        </div>
      </Sec>

      <Sec title="不可篡改哈希链查验">
        {chainInfo ? (
          <dl className="a3-kv">
            <dt>链状态</dt>
            <dd>
              <Tag tone={chainInfo.chainStatus === 'sealed' ? 'ok' : chainInfo.chainStatus === 'tampered' ? 'err' : 'warn'}>
                {chainInfo.chainStatus === 'sealed'
                  ? '已封印完整'
                  : chainInfo.chainStatus === 'tampered'
                    ? '校验异常'
                    : chainInfo.chainStatus === 'pending'
                      ? '待封印'
                      : '历史未上链'}
              </Tag>
            </dd>
            {chainInfo.chainSequence != null ? (
              <>
                <dt>链序号</dt>
                <dd className="a3-mono">#{chainInfo.chainSequence} ({chainInfo.chainVersion || 'v1'})</dd>
              </>
            ) : null}
            {chainInfo.prevEntryHash ? (
              <>
                <dt>PrevHash</dt>
                <dd className="a3-mono">{chainInfo.prevEntryHash}</dd>
              </>
            ) : null}
            {chainInfo.payloadDigest ? (
              <>
                <dt>PayloadDigest</dt>
                <dd className="a3-mono">{chainInfo.payloadDigest}</dd>
              </>
            ) : null}
            {chainInfo.entryHash ? (
              <>
                <dt>EntryHash</dt>
                <dd className="a3-mono">{chainInfo.entryHash}</dd>
              </>
            ) : null}
            {chainInfo.verificationNote ? (
              <>
                <dt>核验结论</dt>
                <dd className={chainInfo.chainStatus === 'tampered' ? 'a3-err' : 'a3-t2'}>{chainInfo.verificationNote}</dd>
              </>
            ) : null}
          </dl>
        ) : (
          <p className="a3-t3 a3-small" style={{ margin: 0 }}>正在读取或暂未返回该条记录的哈希链指纹。</p>
        )}
      </Sec>

      <Sec title="原始变更数据">
        <details>
          <summary className="a3-small a3-t2" style={{ cursor: 'pointer' }}>
            展开原始 JSON 变更载荷（研发排查用）
          </summary>
          <pre className="lg-audit-raw-json">
            {item.userAgent ? `userAgent: ${item.userAgent}\n` : ''}
            {prettyJson(item.changesJson)}
          </pre>
        </details>
      </Sec>
    </Drawer>
  );
}
