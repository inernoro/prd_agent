/* 结构化设计说明数据：严格区分「3 处页面真实变更」与「底层概念及开放协议（无新页面）」 */

export interface PageDiffRow {
  surface: string;
  route: string;
  before: string;
  after: string;
  unchanged: string;
}

export interface SecurityBaselineItem {
  id: string;
  title: string;
  metric: string;
  mechanism: string;
  isolation: string;
}

export interface ProtocolStepItem {
  step: string;
  endpoint: string;
  purpose: string;
  guard: string;
}

export interface McpToolItem {
  name: string;
  group: '入库与上传' | '同步与映射' | '检索与分享';
  summary: string;
}

export const REAL_PAGE_DIFFS: PageDiffRow[] = [
  {
    surface: '01 · 知识库上传入口',
    route: '/document-store',
    before: '单文件上限 20 MB，仅支持常见文档/图片，一次性提交',
    after: '放宽多类型格式白名单，上限提至 2 GB；大于 20 MB 自动切换 8 MB 分片流式上传，64 MB 内预算 SHA-256 同户秒传',
    unchanged: '页面布局、左侧导航、目录树、小于等于 20 MB 既有单次上传完全不变',
  },
  {
    surface: '02 · 分享设置弹窗',
    route: 'ShareLinkPanel',
    before: '原有 5 行：分享范围、有效期、已被打开、数字短链、撤销链接',
    after: '在原清单内精准插入 3 行折叠设置：访问门槛、提取码、原件下载，升级为 8 行',
    unchanged: '主链高亮区、不可枚举长链优先、原有 5 行文案与撤销位置完全不变',
  },
  {
    surface: '03 · 访客分享阅读页',
    route: '/s/lib/:token',
    before: '仅正常阅读态与链接不存在/已撤销错误页',
    after: '新增 3 种安全门禁状态：登录/团队拦截页（401/403）、提取码解锁卡、关闭原件下载时的只读提示态',
    unchanged: '正常阅读器排版、目录树、双链跳转、明暗主题切换完全不变',
  },
];

export const SECURITY_BASELINES: SecurityBaselineItem[] = [
  {
    id: 'S-01',
    title: '流式分片与零内存驻留',
    metric: '单文件 2 GB / 8 MB 分片',
    mechanism: '超过 20 MB 自动走初始化、分片直写、完成提交三段式协议，每片独立校验摘要与字节偏移。',
    isolation: 'API 进程不缓冲整包，杜绝大文件上传引发内存溢出或拖慢同集群其他用户。',
  },
  {
    id: 'S-02',
    title: '租户级配额与并发限流',
    metric: '个人 10 GB / 并发 3 会话',
    mechanism: '初始化阶段原子预检配额并登记活跃会话，超时未完成的分片由后台定时清理。',
    isolation: '单用户大批量导入不会挤占对象存储或网关连接池，超限时返回明确恢复建议。',
  },
  {
    id: 'S-03',
    title: '同账号内容寻址秒传',
    metric: 'SHA-256 仅限本人作用域',
    mechanism: '客户端在 64 MB 阈值内预计算内容哈希，命中本人已有健康对象时 0 秒复用引用。',
    isolation: '严禁跨用户全局去重秒传，阻断攻击者通过提交哈希探测他人私有知识库文件。',
  },
  {
    id: 'S-04',
    title: '魔数嗅探与附件沙箱响应',
    metric: 'Content-Disposition + nosniff',
    mechanism: '上传完成按文件头魔数校验真实格式，拒绝伪装可执行脚本；下载响应固定隔离策略。',
    isolation: '强制附带 X-Content-Type-Options: nosniff 与 CSP sandbox，阻断存储型脚本执行。',
  },
];

export const PROTOCOL_STEPS: ProtocolStepItem[] = [
  {
    step: '01 能力协商',
    endpoint: 'GET /api/open/document-store/protocol',
    purpose: '外部客户端或智能体拉取分片大小、单文件上限、白名单格式与支持特性。',
    guard: '统一以服务端能力声明为准，消除多平台硬编码适配。',
  },
  {
    step: '02 初始化与秒传匹配',
    endpoint: 'POST /api/open/document-store/uploads/init',
    purpose: '申报文件元信息与可选 SHA-256；命中同户对象直接秒传，否则返回 uploadSessionId 与分片计划。',
    guard: '校验个人配额、并发会话数与目标知识库写权限。',
  },
  {
    step: '03 分片上载与完成提交',
    endpoint: 'PUT /uploads/:id/parts/:n + POST /uploads/:id/complete',
    purpose: '按片流式写入对象存储并校验偏移，全部到齐后原子入库并触发正文提取与索引。',
    guard: '缺失分片、哈希失配或魔数不符时回滚会话，绝不暴露半成品。',
  },
  {
    step: '04 增量同步与权限映射',
    endpoint: 'POST /api/open/document-store/sync/reconcile',
    purpose: '外部平台按外部来源 ID 与内容哈希做无损差量同步，并绑定外部 ACL 规则。',
    guard: '未映射的外部权限默认拒绝访问（fail-closed），不静默降级为公开。',
  },
  {
    step: '05 双模安全检索',
    endpoint: 'POST /api/open/document-store/search',
    purpose: '同时支持关键词精确匹配与语义片段召回，供人与 AI 统一检索。',
    guard: '召回结果在返回前按当前调用方身份逐条二次鉴权，零越权泄露。',
  },
];

export const MCP_TOOLS: McpToolItem[] = [
  { name: 'kb_protocol_info', group: '入库与上传', summary: '查询开放协议版本、格式白名单、分片大小与个人配额余量' },
  { name: 'kb_upload_init', group: '入库与上传', summary: '初始化上传会话或触发同户 SHA-256 秒传，支持签发短期直传凭证' },
  { name: 'kb_upload_part', group: '入库与上传', summary: '分片写入大文件数据块并校验分片摘要' },
  { name: 'kb_upload_complete', group: '入库与上传', summary: '原子提交分片上传并生成知识库资产条目与提取索引' },
  { name: 'kb_save_document', group: '入库与上传', summary: '一键将文本或结构化摘要保存至指定知识库' },
  { name: 'kb_sync_diff', group: '同步与映射', summary: '对比本地或外部文件清单与知识库远端哈希，返回新增/变更/删除差量' },
  { name: 'kb_sync_push', group: '同步与映射', summary: '按差量计划无损推送目录映射并保持外部来源追踪' },
  { name: 'kb_permission_map', group: '同步与映射', summary: '配置外部来源角色与 MAP 知识库访问级别的映射规则（默认拒绝未映射项）' },
  { name: 'kb_search', group: '检索与分享', summary: '执行关键词 + 语义双模检索，返回带出处引用的二次鉴权片段' },
  { name: 'kb_share_create', group: '检索与分享', summary: '创建受控分享链接，可设访问门槛、提取码与禁止原件下载' },
  { name: 'kb_share_update', group: '检索与分享', summary: '动态调整既有分享链接的安全策略或即时撤销链接' },
];
