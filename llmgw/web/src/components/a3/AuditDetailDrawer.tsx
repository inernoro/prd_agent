import type { OperationAuditItem } from '@/lib/types';
import type { AuditChainIndexItem } from '@/lib/platformOpsApi';
import { Drawer, Sec, Tag } from './kit';
import { fmtDate } from '@/lib/logsHelpers';

export const AUDIT_ACTION_LABELS: Record<string, string> = {
  'auth.login': '账号登录',
  'auth.login.succeeded': '账号登录成功',
  'auth.login.failed': '账号登录失败',
  'auth.logout': '退出登录',
  'auth.change_password': '修改登录密码',
  'auth.sso_login': '单点登录',
  'auth.map_sso_login': 'MAP 单点登录',
  'auth.session.revoke': '注销登录会话',
  'auth.password.reset': '重置登录密码',
  'admin.bootstrap': '初始化管理员账号',
  'admin.reactivate': '重新激活管理员账号',
  'admin.force_reset': '强制重置管理员凭证',
  'admin.force_reset_bootstrap': '强制重置初始化引导',
  'admin.env_authority_bootstrap': '环境权威配置初始化',
  'admin.env_authority_reconcile': '环境权威配置校准',
  'config_authority.bind_active_app_callers': '绑定活跃调用方至配置权威',
  'config_authority.bulk_claim_to_gateway': '批量认领配置至网关',
  'lifecycle.unbind_and_delete': '解绑并删除资源',
  'lifecycle.cleanup_disabled': '清理已停用资源',
  'map.preview-session-check': '预览会话巡检',
  'model-upgrade.discovery.response': '模型升级发现巡检',
  'model-upgrade.check': '模型升级版本巡检',
  'key-rotation-test.completed': '完成密钥轮换自动测试',
  'traffic.hourly_aggregate': '每小时模型调用汇总',
  'platform.create': '添加上游',
  'platform.update': '修改上游配置',
  'platform.set_enabled': '修改上游启停状态',
  'platform.delete': '删除上游',
  'platform.models.import': '导入上游模型',
  'platform.claim_to_gateway': '导入上游配置',
  'platform.check_api_key': '验证上游密钥',
  'platform.verify_keys': '批量校验上游密钥',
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
  'tenant.governance.update': '修改租户预算与限流',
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
  'legacy_key.cutover_update': '更新旧共享密钥收口策略',
  'legacy_key.revoke': '撤销旧共享密钥',
  'prompt_policy.update': '保存提示词策略版本',
  'prompt_policy.rollback': '回滚提示词策略',
  'model.create': '创建模型',
  'model.update': '修改模型配置',
  'model.delete': '删除模型',
  'model.set_enabled': '修改模型启停状态',
  'model.check_api_key': '验证模型密钥',
  'model.claim_to_gateway': '导入模型配置',
  'model.rotate_api_key': '轮换模型密钥',
  'model.delete_api_key': '删除模型密钥',
  'model.bulk_rotate_api_key': '批量轮换模型密钥',
  'model.capabilities.bulk_update': '批量更新模型能力',
  'model.probe.update': '更新模型探活配置',
  'model.update_image_size_control': '更新生图尺寸策略',
  'model.pricing.apply': '补齐模型单价',
  'model-offering.recover': '恢复模型上游线路',
  'offering.delete': '移除公开模型线路',
  'catalog_entry.create': '新增模型名录条目',
  'catalog_entry.update': '修改模型名录条目',
  'catalog_entry.delete': '删除模型名录条目',
  'imagegen_config.create': '新增生图契约配置',
  'imagegen_config.update': '修改生图契约配置',
  'imagegen_config.delete': '删除生图契约配置',
  'capability.image_layering.install': '安装图像分层能力',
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
  'exchange.delete': '删除转接上游',
  'exchange.proxy.update': '更新转接代理配置',
  'exchange.rotate_api_key': '轮换转接密钥',
  'exchange.delete_api_key': '删除转接密钥',
  'exchange.bulk_rotate_api_key': '批量轮换转接密钥',
  'exchange.claim_to_gateway': '导入旧转接上游',
  'exchange.auth.probe': '探测转接上游鉴权',
  'exchange.auth.control': '校准转接上游鉴权',
  'exchange.chat.invoke': '调用转接对话测试',
  'pool.model.add': '向模型池增加模型',
  'pool.model.update': '修改模型池成员',
  'pool.model.remove': '移除模型池成员',
  'pool.migrate-to-models': '迁移模型池至公开模型',
  'logical_model.create': '新建公开模型',
  'logical_model.update': '修改公开模型',
  'logical_model.delete': '删除公开模型',
  'logical-model.create': '新建公开模型',
  'logical-model.update': '修改公开模型',
  'logical-model.delete': '删除公开模型',
  'logical-model.aliases.intent': '智能生成公开模型别名',
  'logical-model.batch-replace-upstream': '批量替换公开模型上游',
  'logical-model.pinned_auto_sync': '自动同步公开模型指定线路',
  'app_caller.create': '新建调用方',
  'app_caller.update': '更新调用方治理',
  'app_caller.delete': '删除调用方',
  'app_caller.bulk_governance': '批量更新调用方治理',
  'app-caller.update': '更新调用方治理',
  'cost.reconciliation.import': '导入供应商账单',
  'governance.tenant.update': '修改租户预算与限流',
};

export const AUDIT_TARGET_LABELS: Record<string, string> = {
  'gateway-request': '网关会话请求',
  auth: '身份认证',
  session: '登录会话',
  operation: '操作记录',
  tenant: '租户',
  llmgw_console_user: '控制台账号',
  llmgw_config_authority: '配置权威',
  llmgw_capability: '扩展能力',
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
  llmgw_models: '上游模型',
  llmgw_model_offering: '公开模型线路',
  llmgw_model_catalog_entry: '模型名录',
  llmgw_imagegen_model_config: '生图契约配置',
  llmgw_model_exchange: '转接上游',
  llmgw_pool: '模型池',
  llmgw_model_pool: '模型池',
  llmgw_logical_model: '公开模型',
  llmgw_app_caller: '调用方',
  llmgw_app_callers: '调用方',
  llmgw_cost_reconciliation: '费用对账记录',
  llmrequestlogs: '模型请求日志',
  mcp_tool: 'MCP 工具',
  llmgw_team_key_requests: '团队密钥申请',
  llmgw_team_budgets: '团队预算',
};

export function normalizeAuditNote(value?: string | null): string {
  if (!value) return '';
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'ok') return '通过';
  if (lower === 'legacy') return '早期记录';
  if (lower === 'active') return '有效';
  if (lower === 'pending') return '待封印';
  if (lower === 'sealed') return '已封印完整';
  if (lower === 'tampered') return '校验异常';
  return trimmed;
}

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
  const suffix = item.reason ? `；备注：${normalizeAuditNote(item.reason)}` : '';
  return `${actor} 对「${target}」执行了「${action}」，执行${item.success ? '通过' : '未通过'}${suffix}。`;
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
  chainLoading = false,
  onClose,
  onFilterAction,
  onFilterTargetType,
  onFilterActor,
  onFilterSuccess,
}: {
  item: OperationAuditItem;
  chainInfo?: AuditChainIndexItem | null;
  chainLoading?: boolean;
  onClose: () => void;
  onFilterAction: (value: string) => void;
  onFilterTargetType: (value: string) => void;
  onFilterActor: (value: string) => void;
  onFilterSuccess?: (value: 'true' | 'false') => void;
}) {
  return (
    <Drawer
      title={auditActionLabel(item.action)}
      badge={item.success ? <Tag>通过</Tag> : <Tag tone="err">失败</Tag>}
      idline={<span className="a3-mono">{formatAuditTime(item.createdAt)}</span>}
      onClose={onClose}
      testid="audit-detail-drawer"
    >
      <Sec title="变更摘要">
        <div className="lg-audit-summary-box">
          {summarizeAuditItem(item)}
        </div>
      </Sec>

      <Sec title="核心信息">
        <dl className="a3-kv">
          <dt>影响对象</dt>
          <dd>{item.targetName || item.targetId || '未记录'}</dd>
          <dt>对象类型</dt>
          <dd>{auditTargetTypeLabel(item.targetType)}</dd>
          <dt>对象编号</dt>
          <dd className="a3-mono">{item.targetId || '—'}</dd>
          <dt>操作者</dt>
          <dd>{item.actorUsername || item.actorUserId || '未记录'}</dd>
          <dt>来源地址</dt>
          <dd className="a3-mono">{item.remoteIp || '内部调用 / 未记录'}</dd>
          {item.reason ? (
            <>
              <dt>说明 / 原因</dt>
              <dd>{normalizeAuditNote(item.reason)}</dd>
            </>
          ) : null}
        </dl>
      </Sec>

      <Sec title="快捷筛选">
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {item.actorUsername ? (
            <button type="button" className="a3-btn is-sm" onClick={() => { onFilterActor(item.actorUsername!); onClose(); }}>
              仅看此用户
            </button>
          ) : null}
          {item.action ? (
            <button type="button" className="a3-btn is-sm" onClick={() => { onFilterAction(item.action!); onClose(); }}>
              仅看此操作
            </button>
          ) : null}
          {item.targetType ? (
            <button type="button" className="a3-btn is-sm" onClick={() => { onFilterTargetType(item.targetType!); onClose(); }}>
              仅看此资源
            </button>
          ) : null}
          {onFilterSuccess ? (
            <button type="button" className="a3-btn is-sm" onClick={() => { onFilterSuccess(item.success ? 'true' : 'false'); onClose(); }}>
              {item.success ? '仅看通过记录' : '仅看失败记录'}
            </button>
          ) : null}
        </div>
      </Sec>

      <Sec title="不可篡改哈希链查验">
        {chainInfo ? (
          <dl className="a3-kv">
            <dt>链状态</dt>
            <dd>
              {chainInfo.chainStatus === 'sealed' ? (
                <Tag>已封印完整</Tag>
              ) : chainInfo.chainStatus === 'tampered' ? (
                <Tag tone="err">校验异常</Tag>
              ) : chainInfo.chainStatus === 'pending' ? (
                <Tag tone="warn">待封印</Tag>
              ) : (
                <Tag>早期记录</Tag>
              )}
            </dd>
            {chainInfo.chainSequence != null ? (
              <>
                <dt>链序号</dt>
                <dd className="a3-mono">#{chainInfo.chainSequence}</dd>
              </>
            ) : null}
            {chainInfo.prevEntryHash ? (
              <>
                <dt>上条链哈希</dt>
                <dd className="a3-code">{chainInfo.prevEntryHash}</dd>
              </>
            ) : null}
            {chainInfo.payloadDigest ? (
              <>
                <dt>载荷摘要</dt>
                <dd className="a3-code">{chainInfo.payloadDigest}</dd>
              </>
            ) : null}
            {chainInfo.entryHash ? (
              <>
                <dt>本条链哈希</dt>
                <dd className="a3-code">{chainInfo.entryHash}</dd>
              </>
            ) : null}
            {chainInfo.verificationNote ? (
              <>
                <dt>核验结论</dt>
                <dd className={chainInfo.chainStatus === 'tampered' ? 'a3-err' : 'a3-t2'}>
                  {normalizeAuditNote(chainInfo.verificationNote)}
                </dd>
              </>
            ) : null}
          </dl>
        ) : chainLoading ? (
          <p className="a3-t3 a3-small" style={{ margin: 0 }}>正在核验该条记录的哈希链指纹…</p>
        ) : (
          <p className="a3-t3 a3-small" style={{ margin: 0 }}>暂未返回该条记录的哈希链指纹。</p>
        )}
      </Sec>

      <Sec title="技术明细与原始数据">
        <details>
          <summary className="a3-small a3-t2" style={{ cursor: 'pointer' }}>
            展开技术字段与变更载荷（研发排查用）
          </summary>
          <dl className="a3-kv" style={{ marginTop: 10 }}>
            <dt>动作标识</dt>
            <dd className="a3-code">{item.action || '—'}</dd>
            <dt>资源标识</dt>
            <dd className="a3-code">{item.targetType || '—'}</dd>
            {chainInfo?.chainVersion ? (
              <>
                <dt>链协议版本</dt>
                <dd className="a3-code">{chainInfo.chainVersion}</dd>
              </>
            ) : null}
          </dl>
          <pre className="lg-audit-raw-json">
            {item.userAgent ? `客户端标识: ${item.userAgent}\n` : ''}
            {prettyJson(item.changesJson)}
          </pre>
        </details>
      </Sec>
    </Drawer>
  );
}
