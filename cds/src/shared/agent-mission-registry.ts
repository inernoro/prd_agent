import { DTS_TOOLS } from './dts.js';
import { CODE_REVIEW_MCP_TOOLS } from './code-review.js';
import { PLANNING_MCP_TOOLS } from './engineering-planning.js';
import { releaseCenterHref } from './release-center-links.js';
import type { AgentRoleId, CdsConnectTarget } from './agent-setup.js';

export type AgentMissionScope = 'system' | 'project';

export type AgentMissionCategoryId =
  | 'access'
  | 'inspect'
  | 'deploy'
  | 'integrate'
  | 'code'
  | 'operate'
  | 'deliver';

export type AgentMissionIconKey =
  | 'api'
  | 'auth'
  | 'branch'
  | 'check'
  | 'code'
  | 'database'
  | 'github'
  | 'health'
  | 'key'
  | 'logs'
  | 'maintenance'
  | 'preview'
  | 'project'
  | 'release'
  | 'rollback'
  | 'schedule'
  | 'service'
  | 'settings'
  | 'startup';

export type AgentPageContextId =
  | 'agent-access'
  | 'auth'
  | 'github'
  | 'projects'
  | 'system-health'
  | 'system-observability'
  | 'maintenance'
  | 'settings'
  | 'project-onboarding'
  | 'code-review'
  | 'engineering-planning'
  | 'design-publish'
  | 'branches'
  | 'build-diagnostics'
  | 'startup-diagnostics'
  | 'log-diagnostics'
  | 'api-diagnostics'
  | 'preview-diagnostics'
  | 'project-settings'
  | 'service-integration'
  | 'env-diagnostics'
  | 'release'
  | 'rollback'
  | 'tasks'
  | 'reports'
  | 'general';

export interface AgentMissionCategoryDefinition {
  id: AgentMissionCategoryId;
  label: string;
  description: string;
}

export interface AgentMissionDefinition {
  id: AgentPageContextId;
  categoryId: AgentMissionCategoryId;
  scope: AgentMissionScope;
  connectTargets?: readonly CdsConnectTarget['kind'][];
  icon: AgentMissionIconKey;
  shortLabel: string;
  cardDescription: string;
  title: string;
  summary: string;
  goal: string;
  steps: string[];
  checks: string[];
  completion: string[];
  /** Workflow skills that are required beyond each API capability's preferred skill. */
  requiredSkills?: readonly CdsAgentSkillDefinition['id'][];
  pagePath: (projectId?: string) => string;
}

export interface AgentPageContext extends Omit<AgentMissionDefinition, 'pagePath'> {
  pagePath: string;
}

export type CdsCapabilityRisk = 'read-only' | 'write' | 'destructive' | 'protocol';
export type CdsCapabilityAccess = 'public' | 'project' | 'system' | 'human-only' | 'protocol-token';
export type CdsMcpExposure = 'read-only-candidate' | 'approval-required' | 'not-exposed' | 'available';

export interface CdsAgentSkillDefinition {
  id: 'cds' | 'cds-design' | 'cds-build' | 'cds-project-scan' | 'cds-deploy-pipeline' | 'cds-release' | 'preview-url';
  label: string;
  role: string;
  required: boolean;
}

export interface CdsAgentCapabilityDefinition {
  id: string;
  label: string;
  routeSource: string;
  scope: AgentMissionScope | 'mixed';
  access: CdsCapabilityAccess;
  risk: CdsCapabilityRisk;
  agentUse: 'direct' | 'guided' | 'protocol-only' | 'internal-only';
  preferredSkill: CdsAgentSkillDefinition['id'];
  cliFamily?: string;
  mcpExposure: CdsMcpExposure;
  mcpTools?: readonly string[];
  note: string;
}

function projectPath(prefix: string, projectId?: string): string {
  return `${prefix}/${encodeURIComponent(projectId || '<project-id>')}`;
}

function projectQueryPath(prefix: string, projectId?: string): string {
  return `${prefix}?project=${encodeURIComponent(projectId || '<project-id>')}`;
}

export const AGENT_MISSION_CATEGORY_DEFINITIONS: readonly AgentMissionCategoryDefinition[] = [
  { id: 'access', label: '接入与授权', description: '身份、项目绑定与权限范围' },
  { id: 'inspect', label: '状态与排障', description: '健康状态、日志和异常定位' },
  { id: 'deploy', label: '部署与预览', description: '构建、启动和公开入口' },
  { id: 'integrate', label: '项目与服务', description: '仓库、配置和依赖服务' },
  { id: 'code', label: '代码与接口', description: '代码检查和重要接口诊断' },
  { id: 'operate', label: '维护与恢复', description: '更新、回滚和任务调度' },
  { id: 'deliver', label: '发布与验收', description: '正式发布和证据归档' },
] as const;

export const CDS_AGENT_SKILL_DEFINITIONS: readonly CdsAgentSkillDefinition[] = [
  { id: 'cds', label: 'CDS 核心技能', role: '认证、能力分诊、环境变量、系统维护和共享 CLI', required: true },
  { id: 'cds-design', label: '设计技能', role: '发布框架和私有稿件，检查交接场景并提供稿件地址', required: true },
  { id: 'cds-build', label: '实施技能', role: '按已获准的稿件版本实现并回填验收', required: true },
  { id: 'cds-project-scan', label: '项目扫描技能', role: '扫描仓库、生成和校验 Compose、提交项目接入', required: true },
  { id: 'cds-deploy-pipeline', label: '部署排障技能', role: '部署、日志、诊断、冒烟和灰度状态', required: true },
  { id: 'cds-release', label: '正式发布技能', role: '生产目标发现、预检、发布、回滚和证据归档', required: true },
  { id: 'preview-url', label: '真实预览地址技能', role: '只读取 CDS API 已发布的公开入口', required: true },
] as const;

type CapabilitySeed = readonly [
  id: string,
  label: string,
  routeSource: string,
  scope: CdsAgentCapabilityDefinition['scope'],
  access: CdsCapabilityAccess,
  risk: CdsCapabilityRisk,
  agentUse: CdsAgentCapabilityDefinition['agentUse'],
  preferredSkill: CdsAgentSkillDefinition['id'],
  cliFamily: string,
  note: string,
];

const CDS_AGENT_CAPABILITY_SEEDS = [
  ['dts', '数据传输与账号资料同步', 'dts.ts', 'project', 'project', 'write', 'direct', 'cds', 'dts', '项目内批准连接的版本与容量比较、只追加和选定账号字段校准；SeaTunnel 原生传输后独立对账；MCP 与 CLI 共用项目权限，连接与引擎仅系统管理员配置；暂停取消须确认终态，未知结果保留写入保护，不支持未经验证的连接器写入'],
  ['host-capacity-sampling', '只读容量采样', 'host-capacity-sampling.ts', 'system', 'human-only', 'write', 'guided', 'cds', '', '仅正常系统管理员可显式启用/暂停或立即采样；固定已知CDS目录，历史有界，不接受任意路径或命令，不执行清理，机器与项目凭据均不可配置'],
  ['speed', '接口快慢与提速建议', 'speed.ts', 'mixed', 'project', 'read-only', 'direct', 'cds', '', '项目 Agent Key 可读本项目、全局 Key 可读其范围内项目的慢接口报告与慢因，数据由 CDS 转发时自动记下，不接受上传；接口归类仅限项目成员本人，全局标准仅限系统管理员。'],
  ['improvements', '持续优化报告', 'improvements.ts', 'system', 'human-only', 'write', 'guided', 'cds', '', '主站活跃成员可查看已发布的脱敏汇总，系统管理员可在原站发布。机器凭据和预览身份不可用。'],
  ['perception', '感知', 'perception.ts', 'system', 'human-only', 'read-only', 'internal-only', 'cds', '', '仅启用身份认证时，系统所有者本人可查看 MAP 文学创作的实时摘要与自愈回执。读取不触发探测、生成或修复，不向机器凭据开放。'],
  ['healing', '自愈中心', 'healing.ts', 'system', 'human-only', 'write', 'internal-only', 'cds', '', '控制台仅上报脱敏分类，真实问题池仅系统管理员可读。隔离预览仅读样例。诊断任务由服务端内部领取，机器凭据不能读写队列或触发修复。'],
  ['host-capacity-observation', '宿主容量来源与增长', 'host-capacity-observation.ts', 'system', 'human-only', 'read-only', 'guided', 'cds', '', '仅正常系统管理员可查看宿主报告；项目凭据、普通成员、SSO及机器身份不能读取。只读缓存，不执行采集、清理或变更保留策略'],
  ['janitor-observation', '部署源码回收候选与保护原因', 'janitor-observation.ts', 'mixed', 'project', 'read-only', 'direct', 'cds', 'disk', '只读预览，不签发删除许可；项目 Key 只能盘点本项目，完整宿主盘点由系统管理员或既有全局只读授权执行；未知引用保持保护，分配块估计不代表实际释放'],
  ['backup-retention', '全局备份保留与退役', 'backup-retention.ts', 'mixed', 'system', 'destructive', 'guided', 'cds', 'disk', '全局 Agent 仅只读盘点；归属登记、有限批次与取消需要系统管理员；唯一业务恢复点或未知来源保持保护并报告15天策略冲突'],
  ['owned-resource-retention', '验收资源与镜像退役', 'owned-resource-retention.ts', 'mixed', 'system', 'destructive', 'guided', 'cds', 'disk', '全局 Agent 仅只读；系统管理员执行受控批次。任务租约、当前与回滚引用、运行及停止容器、未知归属均保护；数据处置登记不授权删除'],
  ['identity-connections', '原账号设备接入与恢复', 'identity-connections.ts', 'mixed', 'public', 'write', 'direct', 'cds', 'connect --recover', '已获项目授权的用户可在 CDS 登录后自助确认本人设备；旧申请和历史匿名凭据由系统管理员核对'],
  ['code-reviews', '代码审查任务与报告上传', 'code-reviews.ts', 'mixed', 'project', 'write', 'direct', 'cds', 'code-review', 'ZIP/GitHub/CDS 项目分支固定快照；list 可附带当前项目分支 ID，submit 三选一且复用项目仓库授权；四个本地 stdio MCP 工具仅限项目任务与报告，复用项目权限，get 可分页读取已保存的问题、覆盖说明和报告链接，不触发分析；settings 仅限无项目作用域的管理员或 bootstrap 配置引擎引用，不暴露 settings MCP 工具；取消可停止任务，报告上传按内容去重，邮件仅在提交者指定时发送'],
  ['instance-catalog', '主备 CDS 实例目录', 'instance-catalog.ts', 'mixed', 'project', 'read-only', 'direct', 'cds', 'instance', '只读公共地址；已登记集群成员沿用统一授权，切换不迁移数据库或接管流量'],
  ['task-access', '按任务申请临时权限', 'task-access.ts', 'project', 'system', 'write', 'guided', 'cds', 'task', '原工作区按需申请一份草稿、一个服务的日志、一张预览表或一版稿件的反馈。系统管理员批准后生效，结束、收回或到期即失效。'],
  ['access-requests', 'Agent 项目授权申请', 'access-requests.ts', 'mixed', 'public', 'write', 'direct', 'cds', 'connect', '发起申请可免密，批准和拒绝必须由人类页面完成'],
  ['auth-local', '本地账号与用户管理', 'auth-local.ts', 'system', 'human-only', 'write', 'guided', 'cds', '', '密码和用户管理不得经对话或普通 Agent 工具传递'],
  ['account-identities', '账号登录方式与邀请激活', 'account-identities.ts', 'system', 'human-only', 'protocol', 'protocol-only', 'cds', '', '本人通过 CDS 页面使用 GitHub、Google 或有效邀请。绑定和解绑须验证本人会话，解绑后须保留可用登录方式。'],
  ['account-recovery', '账号身份恢复', 'account-recovery.ts', 'system', 'public', 'write', 'guided', 'cds', '', '匿名仅可提交恢复申请。系统管理员核实身份并审批恢复链接。核实人与批准人必须不同。'],
  ['key-notification-owners', 'Key 通知收件归属与交接', 'key-notification-owners.ts', 'system', 'human-only', 'write', 'guided', 'cds', '', '本人可查自己的收件归属。系统管理员确认交接并填写原因，接手人须为在用的系统管理员。存量 Key 沿用历史受众。'],
  ['system-password', '系统账号口令变更', 'system-password.ts', 'system', 'human-only', 'destructive', 'guided', 'cds', '', '仅系统管理员可登记申请，由发起人逐次确认目标账号、原口令及旧会话退出影响。口令仅在 CDS 页面填写。'],
  ['account-proposals', '设备账号操作提案与回执', 'account-proposals.ts', 'project', 'project', 'write', 'guided', 'cds', 'account', '限已授权管理员设备凭据及当前获授权项目内的成员，仅提交提案和回读同一设备的回执。系统管理员在页面批准实际账号操作。'],
  ['passkeys', '通行密钥登录', 'passkeys.ts', 'system', 'human-only', 'protocol', 'guided', 'cds', '', '由用户在 CDS 登录域完成绑定和身份验证'],
  ['hosted-sso', '托管站点登录与授权', 'hosted-sso.ts', 'system', 'human-only', 'protocol', 'guided', 'cds', '', '系统管理员在 CDS 登录域登记已发布的同注册域站点，项目自行实现登录与回调。面板只从本机代理读取接入状态和站内登录入口'],
  ['hosted-google', 'CDSIdentity 托管 Google 登录', 'hosted-google.ts', 'system', 'human-only', 'protocol', 'protocol-only', 'cds', '', '用户在浏览器完成 Google 授权，CDSIdentity 统一接收回调。原站点仅允许已绑定的 MAP 账号登录。'],
  ['user-project-access', '人类账号项目授权', 'user-project-access.ts', 'system', 'human-only', 'write', 'guided', 'cds', '', '系统管理员可分配当前项目，也可单独开启未来项目自动授权'],
  ['project-activity', '项目运行与验收', 'project-activity.ts', 'project', 'human-only', 'read-only', 'guided', 'cds', '', '成员在已授权项目查看发布、任务、监控、验收结果和异常汇总'],
  ['auth-session', '会话与 GitHub 登录', 'auth.ts', 'system', 'human-only', 'protocol', 'protocol-only', 'cds', '', 'OAuth 回调和浏览器会话不是普通 Agent 工具'],
  ['branches', '分支、构建、资源与数据工作台', 'branches.ts', 'project', 'project', 'write', 'direct', 'cds-deploy-pipeline', 'branch', '写查询、恢复、清空和删除资源必须单独升级为破坏性审批'],
  ['branch-service-isolation', '分支服务隔离', 'branch-service-isolation.ts', 'project', 'project', 'destructive', 'guided', 'cds', '', '仅对已停止并对账的分支，按读取到的配置版本原子调整服务排除与依赖；不启动容器，不复制至其他分支'],
  ['branch-lifecycle', '分支清理、归档与恢复', 'branch-lifecycle.ts', 'project', 'project', 'destructive', 'guided', 'cds', '', '先读取清理范围并确认停止；仅处理获授权项目，主干及固定分支受保护，归档保留30天，恢复不自动启动容器'],
  ['preview-address', '分支地址、项目 slug 与独立子域', 'preview-address.ts', 'project', 'human-only', 'write', 'guided', 'preview-url', '', '仅已认证且有项目访问权的人类可查看，保存与验证仅系统管理员；唯一性校验、版本锁和审计由服务端执行，Agent 不得伪造会话或修改他人项目'],
  ['bootstrap', '项目初始化与技能分发', 'bootstrap.ts', 'system', 'public', 'read-only', 'direct', 'cds', '', '匿名只读：发引导脚本与代理 MAP 技能包，不签发凭据也不碰项目数据'],
  ['bug-reports', '快捷提 bug 与缺陷转发', 'bug-reports.ts', 'system', 'system', 'write', 'direct', 'cds', '', '缺陷系统凭据只在服务端读取；未配置转发时只做本地留存，不得声称已同步'],
  ['bridge', '页面 Bridge 与导航握手', 'bridge.ts', 'project', 'protocol-token', 'protocol', 'protocol-only', 'cds', '', '使用 Bridge 会话令牌和页面批准，不作为万能浏览器控制接口'],
  ['cache', '缓存状态、导入导出与修复', 'cache.ts', 'system', 'system', 'destructive', 'guided', 'cds', '', 'repair、import 和 purge 需要快照、影响说明和人工批准'],
  ['cds-events', 'CDS 事件与自刷新', 'cds-events.ts', 'system', 'system', 'write', 'direct', 'cds', '', '事件可只读查询，自刷新属于写操作'],
  ['cds-system-connections', 'CDS 系统间连接', 'cds-system-connections.ts', 'system', 'protocol-token', 'protocol', 'protocol-only', 'cds', '', '连接签发、接受和撤销走专用长令牌协议'],
  ['cds-system-topology', 'CDS 网络拓扑', 'cds-system-topology.ts', 'system', 'system', 'read-only', 'direct', 'cds', '', '只读拓扑用于判断控制面、节点和路由故障范围'],
  ['cds-system-diagnostics', 'CDS 主线程诊断', 'cds-system-diagnostics.ts', 'system', 'system', 'read-only', 'direct', 'cds', '', '只读观测主线程被卡时间、分段耗时、卡顿归因与 SSE 长连接；CPU 采样会给主线程加少量开销，同一时刻只允许一次'],
  ['cds-system-offsite-backup', 'CDS 离机备份配置', 'cds-system-offsite-backup.ts', 'system', 'system', 'write', 'guided', 'cds', '', '凭据先对 R2 实测再落盘，通不过一律不保存；读取永不返回 secret，access key 只回尾四位'],
  ['cds-system-sealed-storage', 'CDS 密封存储初始化', 'cds-system-sealed-storage.ts', 'system', 'human-only', 'destructive', 'guided', 'cds', '', '只允许全局人工管理员同源初始化；服务端生成密钥且永不接受或回显客户端密钥材料'],
  ['credential-self-check', '凭据自检', 'credential-self-check.ts', 'system', 'public', 'read-only', 'direct', 'cds', 'connect', '匿名只读诊断：把「未授权」拆成有效 / 已吊销 / 从未签发 / 项目前缀不符；不返回明文或哈希，也不签发任何凭据'],
  ['identity', '身份、用户级凭证与项目授权', 'identity.ts', 'system', 'system', 'write', 'guided', 'cds', 'connect', '用户级凭证只能建项目/列项目/为已授权项目签钥，可达路由一处收口；签发、撤销与授权变更留痕，撤源头级联撤下游'],
  ['cluster', '集群与 Build Gate', 'cluster.ts', 'system', 'protocol-token', 'destructive', 'guided', 'cds', '', 'join、leave 和调度策略变更必须由系统管理员确认'],
  ['comment-template', 'PR 评论模板', 'comment-template.ts', 'mixed', 'system', 'write', 'direct', 'cds', '', '预览后再保存，项目模板和系统模板不能混用'],
  ['deployment-runs', '部署运行与结构化诊断', 'deployment-runs.ts', 'project', 'project', 'read-only', 'direct', 'cds-deploy-pipeline', 'deployment-run', 'SSE 诊断需要持续反馈并保留终态证据'],
  ['deployment-versions', '不可变部署版本与回滚', 'deployment-versions.ts', 'project', 'project', 'destructive', 'direct', 'cds-deploy-pipeline', 'deployment-version', '部署历史版本前必须锁定完整版本和目标分支'],
  ['docker-network-health', 'Docker 网络健康', 'docker-network-health.ts', 'system', 'system', 'read-only', 'direct', 'cds', '', '用于网络故障证据，不自动执行网络重建'],
  ['github-oauth', 'GitHub OAuth 与仓库发现', 'github-oauth.ts', 'system', 'human-only', 'protocol', 'protocol-only', 'cds', '', '设备授权由用户在 GitHub 完成，Agent 只轮询脱敏状态'],
  ['github-webhook', 'GitHub App、仓库绑定与 Webhook', 'github-webhook.ts', 'mixed', 'system', 'write', 'guided', 'cds', '', 'Webhook 回调由 HMAC 鉴权，不作为普通调用工具'],
  ['infra-backup', '基础设施备份与恢复', 'infra-backup.ts', 'project', 'project', 'destructive', 'guided', 'cds', '', '恢复前必须确认备份、目标资源、影响范围和回滚点'],
  ['infra-credential-rotation', '基础设施凭据轮换', 'infra-credential-rotation.ts', 'project', 'project', 'destructive', 'guided', 'cds', '', '仅在密封存储就绪、维护作业排空并完成可恢复备份后轮换；必须验证旧凭据撤销和业务就绪'],
  ['infra-data', '基础设施数据与 Schema', 'infra-data.ts', 'project', 'project', 'write', 'guided', 'cds', 'db', 'db query 默认只读。db execute 申请具体项目、分支与数据库资源，db wait 跟踪原编号。SQL Server 仅支持受管实例单次审批创建数据库。'],
  ['legacy-cleanup', '遗留数据清理', 'legacy-cleanup.ts', 'system', 'human-only', 'destructive', 'guided', 'cds', '', '只允许先查看状态，再由人类明确批准清理或重命名'],
  ['managed-projects', '托管项目目录', 'managed-projects.ts', 'system', 'system', 'write', 'direct', 'cds', '', '托管目录和普通项目身份需要分别核对'],
  ['notices', '服务端站内信账本', 'notices.ts', 'mixed', 'system', 'write', 'direct', 'cds', '', '账本记录发布失败、生产掉线等告警；外发未配置时状态是「未外发」，不得当作已通知到人'],
  ['operator-console', '系统运维审批台', 'operator-console.ts', 'system', 'system', 'destructive', 'guided', 'cds', 'operator', '用 operator capabilities 查本凭据可申请的操作，operator request 申请。CDS 在授权范围内代为执行。仅系统管理员可批准、拒绝与直接执行。'],
  ['peer-sync', 'Peer Sync 配对与资源同步', 'peer-sync.ts', 'system', 'protocol-token', 'destructive', 'protocol-only', 'cds', 'peer', '配对码、HMAC 和资源 apply 属于专用同步协议'],
  ['pending-import', '项目配置导入审批', 'pending-import.ts', 'project', 'project', 'write', 'direct', 'cds-project-scan', 'import', 'Agent 可提交，审批和拒绝由页面完成'],
  ['project-compose', 'Compose 与配置漂移', 'project-compose.ts', 'project', 'project', 'write', 'direct', 'cds-project-scan', 'scan / verify', '变更 Compose 前先读取当前 SSOT 并执行 drift scan'],
  ['project-infra-resync', '基础设施重新同步', 'project-infra-resync.ts', 'project', 'project', 'destructive', 'guided', 'cds-project-scan', '', '必须先 preview，再批准 execute'],
  ['project-migration', '项目与数据迁移', 'project-migration.ts', 'project', 'project', 'destructive', 'guided', 'cds', '', '迁移需要来源、目标、快照、进度和可回滚证据'],
  ['registry-credentials', '项目镜像仓库凭据', 'registry-credentials.ts', 'project', 'system', 'write', 'guided', 'cds', '', '仅系统管理员或全权管理凭据可管理和验证当前项目的镜像读取权限，密钥只写不读'],
  ['db-ledger', '数据台账：派生库备份、演练、丢弃、时间点克隆与回写', 'db-ledger.ts', 'project', 'project', 'destructive', 'guided', 'cds', '', '一本血缘台账：查看、扫描补录、预览回写可直接执行；丢弃派生库必须先有演练验证过的备份或用户复述库名强制；回写 / 回退会整库覆盖源库，必须用户复述目标库名，系统先自动备份并演练——不许绕过门禁'],
  ['db-probe', '分支数据库实测', 'db-probe.ts', 'project', 'project', 'read-only', 'direct', 'cds', '', '只读：配置说的 / 容器持有 / 连上的库三列并排，回答「这个分支现在真的连着哪个库」；判定 mismatch 时先看原因再决定重新部署'],
  ['mongo-indexes', '分支库待建索引', 'mongo-indexes.ts', 'project', 'project', 'write', 'guided', 'cds', '', '检查只读，可直接执行；建索引必须由人在分支详情看过清单后点确定，有重复数据的唯一索引与冲突索引会被拦下，不许绕过'],
  ['project-db-isolation', '项目数据库隔离', 'project-db-isolation.ts', 'project', 'project', 'write', 'direct', 'cds', '', '改的是项目默认（BuildProfile.dbScope），先全量校验再一次落盘；分支覆盖不受影响，重新部署后才生效'],
  ['project-storage', '项目存储占用', 'project-storage.ts', 'project', 'project', 'read-only', 'direct', 'cds', '', '只读容量检查可直接执行，清理必须转入对应破坏性能力'],
  ['projects', '项目、环境变量与 Agent Key', 'projects.ts', 'mixed', 'project', 'write', 'direct', 'cds', 'project / env / key', '所有命令都必须锁定项目 ID，机器凭据不得自行提权'],
  ['releases', '正式发布控制面', 'releases.ts', 'project', 'project', 'destructive', 'direct', 'cds-release', '', '发现、预检、发布、验证、回滚和归档必须形成完整证据链'],
  ['release-hub', '发布中心总览、发布单与发布历史', 'release-hub.ts', 'project', 'project', 'destructive', 'direct', 'cds-release', '', '发布单按波次调用同一套发布执行；预检、审批和回滚规则与正式发布控制面一致，批准仍由另一位成员完成'],
  ['release-governance', '发布审批与回并', 'release-governance.ts', 'project', 'project', 'destructive', 'direct', 'cds-release', 'release-target', '执行凭据申请、人类独立批准；连续调试受范围、主干、基线和有效期约束'],
  ['replica-sets', '复制集成员、隔离库与执行计划', 'replica-sets.ts', 'project', 'project', 'destructive', 'direct', 'cds-deploy-pipeline', '', '加副本/调权重可逆；解散、隔离库、回切涉及数据库克隆与容器拆除，执行前必须锁定分支与服务'],
  ['remote-hosts', '远程主机、Sidecar 与 Agent 会话', 'remote-hosts.ts', 'mixed', 'system', 'destructive', 'guided', 'cds', '', '主机密钥、工具审批和会话停止需要人类边界'],
  ['reports', '报告、资产、分享与 PR 回写', 'reports.ts', 'mixed', 'project', 'write', 'direct', 'cds', 'report / report-folder', '分享和推送 PR 前检查脱敏与目标项目'],
  ['acceptance-tasks', '结构化功能清单、领取任务与历史矩阵', 'acceptance-tasks.ts', 'project', 'project', 'write', 'direct', 'cds', 'acceptance', '先读冻结清单再领取，按真实业务路径回填断言、线上证据与清理；正式环境无需发布分支，报告绑定不等于线上验真通过'],
  ['engineering-planning', '工程规划与债务', 'engineering-planning.ts', 'project', 'project', 'write', 'guided', 'cds', 'planning / debt', 'MCP 读取当前项目并提交提案或明确授权的直接登记。项目成员确认提案及处理债务。'],
  ['design-workspace', '项目设计稿件', 'design-workspace.ts', 'project', 'project', 'write', 'guided', 'cds-design', 'design / framework', '读取和发布授权项目的稿件及框架版本。定稿、框架采用和签收由项目成员确认。'],
  ['preview-workspace-demo', '隔离预览工作区演示', 'preview-workspace-demo.ts', 'project', 'public', 'read-only', 'internal-only', 'cds', '', '仅无登录的子预览提供固定演示数据，无项目存储读取、访问凭据或写入能力'],
  ['planning-preview-access', '分支预览进入票据', 'planning-preview-access.ts', 'system', 'protocol-token', 'write', 'protocol-only', 'cds', '', '票据只用于当前分支的登录。访问申请由项目授权流程审批。'],
  ['scheduled-jobs', '定时任务与运行记录', 'scheduled-jobs.ts', 'project', 'project', 'write', 'direct', 'cds', 'schedule', '先 parse 和 test，默认不直接创建或执行危险命令'],
  ['snapshots', '配置快照、回滚与撤销', 'snapshots.ts', 'system', 'system', 'destructive', 'guided', 'cds', '', '破坏性操作前建立快照，优先使用 undo 而不是再次修改'],
  ['storage-mode', '状态存储模式切换', 'storage-mode.ts', 'system', 'human-only', 'destructive', 'guided', 'cds', '', '切换前必须预检后端、迁移路径和回滚策略'],
  ['ticket-sso', '平台无关票据 SSO', 'ticket-sso.ts', 'system', 'human-only', 'protocol', 'guided', 'cds', '', '保留当前管理员会话，在隔离会话完成登录验证'],
  ['topology', '服务关系图、拓扑体检与引用切换', 'topology.ts', 'project', 'project', 'write', 'direct', 'cds', 'verify / topology', '体检与读图只读；切换引用（PUT references）会写该服务的分支覆盖并要求重新部署，所以整组按写能力对待；修正 compose 仍回写仓库根再导入'],
  ['alarm-channels', '通知通道：哪些出问题通知谁（Bark / Webhook / MAP）', 'alarm-channels.ts', 'system', 'human-only', 'write', 'guided', 'cds', 'monitor', '通道是系统级的，项目级 Key 一律 403；密钥只写不读（读接口只回名字、末四位与指纹）；「演练」会真的往外发一条通知，不是干跑'],
  ['uptime', '监控中心：存活探测、故障时间线与自定义监控', 'uptime.ts', 'mixed', 'system', 'write', 'direct', 'cds', 'monitor', '探测结果只读，可用率与故障判定以探测器采样为准；自定义监控的增删改与「立即探测」是写操作，项目级 Key 只能改自己项目的目标，不代表可直接重启服务'],
  ['monitor-onboarding', '监控接入：只读说明、草案与用户确认', 'monitor-onboarding.ts', 'system', 'protocol-token', 'write', 'protocol-only', 'cds', '', '系统管理员管理接入会话，经系统管理员确认后才持久化监控与所选通知设置；短期会话令牌仅可 GET 只读说明和 POST 监控提议草案，不执行探测、不创建监控，也不授予其他系统 API 权限；令牌到期、撤销或完成后失效，不作为通用 CLI 或 MCP 工具暴露'],
  ['project-inspections', '项目巡检：逐项实测结果与通知回执', 'project-inspections.ts', 'project', 'project', 'write', 'direct', 'cds', '', '仅回填自己项目的实测事实，不创建新调度，不改变通知通道；不能把回填声明当作独立探测或手机已读证明'],
  ['public-status', '公开状态页：匿名只读面板与项目侧开关', 'public-status.ts', 'project', 'project', 'write', 'guided', 'cds', 'monitor', '读取那条是匿名的（token 自鉴权），载荷由白名单构造，只出业务名与红黄绿；开关是写操作且对外可见——开公开页等于把这几条业务的红绿交给任何拿到链接的人，必须由人确认'],
  ['workspaces', '工作区、成员与邀请', 'workspaces.ts', 'system', 'human-only', 'write', 'guided', 'cds', '', '成员角色和邀请变更必须由工作区管理员确认'],
  ['server-control-plane', '健康、观测、AI 配对与系统状态', 'server.ts', 'mixed', 'system', 'write', 'direct', 'cds', 'health / auth / self', '公开探针只读，AI 批准和系统写操作保持人类边界'],
  ['executor-scheduler', 'Executor 注册、容量与调度', 'scheduler/routes.ts', 'system', 'protocol-token', 'destructive', 'internal-only', 'cds', '', '永久 Executor Token 专用，不向普通项目 Agent 暴露'],
  ['executor-agent', 'Executor 部署代理接口', 'executor/routes.ts', 'system', 'protocol-token', 'destructive', 'internal-only', 'cds-deploy-pipeline', '', '仅供 CDS 调度器与执行节点通信'],
] as const satisfies readonly CapabilitySeed[];

function deriveMcpExposure(
  risk: CdsCapabilityRisk,
  agentUse: CdsAgentCapabilityDefinition['agentUse'],
): CdsMcpExposure {
  if (agentUse === 'protocol-only' || agentUse === 'internal-only' || risk === 'protocol') {
    return 'not-exposed';
  }
  if (risk === 'read-only' && agentUse === 'direct') {
    return 'read-only-candidate';
  }
  return 'approval-required';
}

const MCP_TOOLS_BY_CAPABILITY: Readonly<Partial<Record<string, readonly string[]>>> = {
  'code-reviews': CODE_REVIEW_MCP_TOOLS,
  dts: DTS_TOOLS,
  'engineering-planning': PLANNING_MCP_TOOLS,
  'design-workspace': ['cds_design_read', 'cds_design_publish', 'cds_design_framework_publish', 'cds_design_feedback', 'cds_design_acceptance'],
  'account-proposals': ['cds_account_propose', 'cds_account_receipt'],
};

const CAPABILITIES_WITHOUT_MCP = new Set([
  'task-access',
  'registry-credentials',
  'improvements',
  'host-capacity-observation',
  'host-capacity-sampling',
  'healing',
  'account-recovery',
  'key-notification-owners',
  'system-password',
]);

export const CDS_AGENT_CAPABILITY_DEFINITIONS: readonly CdsAgentCapabilityDefinition[] =
  CDS_AGENT_CAPABILITY_SEEDS.map(([
    id,
    label,
    routeSource,
    scope,
    access,
    risk,
    agentUse,
    preferredSkill,
    cliFamily,
    note,
  ]) => {
    const mcpTools = MCP_TOOLS_BY_CAPABILITY[id];
    const mcpExposure = CAPABILITIES_WITHOUT_MCP.has(id) ? 'not-exposed'
      : mcpTools ? 'available' : deriveMcpExposure(risk, agentUse);
    return {
      id,
      label,
      routeSource,
      scope,
      access,
      risk,
      agentUse,
      preferredSkill,
      ...(cliFamily ? { cliFamily } : {}),
      mcpExposure,
      ...(mcpTools ? { mcpTools } : {}),
      note,
    };
  });

export const AGENT_MISSION_CAPABILITY_BINDINGS: Record<AgentPageContextId, readonly string[]> = {
  'agent-access': ['access-requests', 'task-access', 'projects', 'operator-console'],
  auth: ['auth-local', 'auth-session', 'ticket-sso', 'user-project-access'],
  github: ['github-oauth', 'github-webhook'],
  projects: ['projects', 'managed-projects', 'workspaces', 'project-activity'],
  'system-health': ['server-control-plane', 'cds-system-topology', 'cds-system-diagnostics', 'docker-network-health', 'cluster', 'executor-scheduler'],
  'system-observability': ['server-control-plane', 'cds-events', 'operator-console', 'improvements'],
  maintenance: ['operator-console', 'server-control-plane', 'cache', 'snapshots', 'storage-mode', 'legacy-cleanup', 'janitor-observation', 'host-capacity-observation', 'host-capacity-sampling', 'backup-retention', 'owned-resource-retention'],
  settings: ['comment-template', 'cds-system-connections', 'cds-system-offsite-backup', 'cds-system-sealed-storage', 'peer-sync', 'remote-hosts'],
  'project-onboarding': ['projects', 'pending-import', 'project-compose'],
  'code-review': ['code-reviews', 'project-compose', 'deployment-runs'],
  'engineering-planning': ['engineering-planning'],
  'design-publish': ['design-workspace'],
  branches: ['branches', 'branch-lifecycle', 'branch-service-isolation', 'deployment-runs', 'deployment-versions', 'replica-sets', 'infra-credential-rotation'],
  'build-diagnostics': ['branches', 'deployment-runs'],
  'startup-diagnostics': ['branches', 'deployment-runs', 'docker-network-health'],
  'log-diagnostics': ['branches', 'server-control-plane'],
  'api-diagnostics': ['branches', 'server-control-plane', 'infra-data'],
  'preview-diagnostics': ['branches', 'docker-network-health'],
  'project-settings': ['projects', 'project-compose', 'project-storage', 'project-db-isolation', 'db-probe', 'db-ledger', 'comment-template'],
  'service-integration': ['branches', 'infra-data', 'infra-backup', 'project-infra-resync', 'remote-hosts'],
  'env-diagnostics': ['projects', 'branches', 'db-probe'],
  release: ['releases', 'remote-hosts'],
  rollback: ['deployment-versions', 'releases', 'snapshots'],
  tasks: ['scheduled-jobs'],
  reports: ['acceptance-tasks', 'reports'],
  general: ['branches', 'projects', 'server-control-plane', 'project-inspections'],
};

export function getAgentCapabilitiesForMission(
  contextId: AgentPageContextId,
): CdsAgentCapabilityDefinition[] {
  const ids = new Set(AGENT_MISSION_CAPABILITY_BINDINGS[contextId] || []);
  return CDS_AGENT_CAPABILITY_DEFINITIONS.filter((capability) => ids.has(capability.id));
}

const READ_STARTUP_DEPENDENCIES = '先运行 cdscli scan --signals-only，再读启动源码和已有 Compose，沿配置源、命名空间、键名核对间接依赖（如 Apollo → Redis），只回报脱敏摘要';
const DECLARE_PREVIEW_DEPENDENCIES = '按 cds-project-scan 声明依赖和隔离范围，确认同项目信任边界后才可使用项目私网专属依赖，预览用分支覆盖，禁止自动改动生产配置';
const OPERATOR_FOLLOWUP = '如任务需要运维操作，先用 cdscli operator capabilities 核对当前凭据可申请的操作与参数。先按 approval-prompts.md 说明目标和影响。用户已授权的操作用 operator request <opId> --args-file <私有文件> --purpose "<本次用途及预期>" --wait 60 提交一次。待批或执行中用 operator wait <原编号> 继续，断线缺编号先用 operator mine 查回执。未受理或失败按 code 与 nextAction 处理，结果未知先核实，禁止重复提交。只有 completed 且业务验收通过才算完成。';
const VERIFY_PREVIEW_DEPENDENCIES = '固定提交验收冷启动、健康检查、实际依赖访问与预览入口，核对运行版本';

/**
 * CDS Agent 任务与提示词的唯一注册表。
 *
 * 新增或调整任务时只改这里。界面、页面上下文和接入口令都从该注册表读取，
 * 避免同一个任务在多个组件中出现不同的目标、安全边界或完成标准。
 */
export const AGENT_MISSION_DEFINITIONS: Record<AgentPageContextId, AgentMissionDefinition> = {
  'agent-access': {
    id: 'agent-access',
    categoryId: 'access',
    scope: 'system',
    icon: 'key',
    shortLabel: 'Agent 授权与提权',
    cardDescription: '静默复用、项目授权、跨项目提权',
    title: 'Agent 授权与提权',
    summary: '先静默复用已有凭据，只有缺少目标项目权限时才申请授权；跨项目长期操作必须明确提权。',
    goal: '判断当前 Agent 对目标项目的实际权限，采用最小范围完成接入，并解释项目级、一次性和全局通行证的差异。',
    steps: [
      '运行 cdscli auth check，再用 cdscli project show <projectId> 验证目标项目权限',
      '同一 CDS 主机和目标项目都验证通过时直接继续，不要求用户重复认证',
      '仅做草稿且只有初始实例凭据时，用 design draft create --title <标题> --topic <主题> --purpose <业务用途> 申请单份草稿。按稿名核对回执中的 taskId，用 design draft finish <申请编号> 撤回待审申请或结束该稿授权',
      '已有日志权限就直接查。按任务限定容器用 branch logs --task，抽查一张已授权的 SQL Server 预览表用 db table-read，反馈用 design feedback-create 或 feedback-reply 带原版本。按 task status 核对，任务完成后用 task finish 收回',
      '任务确实需要项目读写时才运行 connect --project <projectId> --purpose <业务用途>。等待中断后继续原申请',
      '确需长期跨项目时，引导用户在 CDS 系统设置的 Agent Key 中明确选择授权范围',
    ],
    checks: [
      '项目级授权可长期复用直到被吊销，不把它误称为一次性登录',
      '全局通行证属于提权，不得由 Agent 自行签发或扩大范围',
      '当前仅支持单项目或所有项目的全局范围，不声称支持多个指定项目组合',
      '任何凭据都不得进入对话、命令输出或日志',
    ],
    completion: [
      '目标项目的只读检查通过',
      '实际权限范围与用户预期一致',
      '项目凭据保存在当前仓库的 .cds/credentials.json。任务授权独立保存在本机，不替换项目绑定。两者均不提交',
    ],
    pagePath: () => '/cds-settings#access-keys',
  },
  auth: {
    id: 'auth',
    categoryId: 'access',
    scope: 'system',
    icon: 'auth',
    shortLabel: '登录与 SSO',
    cardDescription: '账号、身份提供方与回调',
    title: '登录与 SSO 认证',
    summary: '识别身份提供方、准备回调与票据配置，用户只处理受保护的密钥输入和明确授权。',
    goal: '检查当前认证状态，按平台无关的一次性票据协议完成账号密码或 SSO 接入，并验证登录闭环。',
    steps: [
      '读取 /api/auth/status 与脱敏后的 /api/auth/sso/config',
      '识别当前认证模式和已登录身份，已生效时不重复修改',
      '需要配置时准备身份提供方、回调地址和默认返回页',
      '保存后完成退出、登录和返回 /project-list 的闭环验证',
    ],
    checks: [
      '客户端密钥和登录密码只允许在受保护的页面输入框或运行环境中处理',
      '不得把密钥复制到对话、命令输出或日志',
      'SSO 登录后默认返回 /project-list，验证完成前不退出当前管理会话',
    ],
    completion: ['认证状态接口返回预期模式', '登录闭环成功', '回调与默认返回页正确'],
    pagePath: () => '/cds-settings#auth',
  },
  github: {
    id: 'github',
    categoryId: 'integrate',
    scope: 'system',
    icon: 'github',
    shortLabel: 'GitHub 接入',
    cardDescription: 'GitHub App、仓库与 Webhook',
    title: 'GitHub 接入',
    summary: '检查 GitHub App、仓库授权与 Webhook 状态，用户只完成平台侧确认。',
    goal: '完成 GitHub App 接入并验证仓库读取、Webhook 和私有仓库授权。',
    steps: [
      '读取 GitHub OAuth、App 和 Webhook 的脱敏状态',
      '核对回调地址、仓库范围和最小权限',
      '完成平台侧授权后验证仓库读取',
      '触发或检查一条 Webhook 记录确认事件链路',
    ],
    checks: ['使用最小仓库权限', '不在对话中传递私钥或 OAuth 密钥', '不把未验证的 Webhook 状态报告为成功'],
    completion: ['目标仓库可读取', 'Webhook 有真实事件记录', '私有仓库授权范围正确'],
    pagePath: () => '/cds-settings#github',
  },
  projects: {
    id: 'projects',
    // Project discovery covers both the system overview and explicit repository onboarding.
    connectTargets: ['system', 'new', 'existing'],
    requiredSkills: ['cds-deploy-pipeline', 'preview-url'],
    categoryId: 'integrate',
    scope: 'system',
    icon: 'project',
    shortLabel: '项目总览',
    cardDescription: '识别已有项目和接入入口',
    title: '项目与 Agent 接入',
    summary: '识别仓库、连接已有项目或创建新项目，并把部署推进到可预览状态。',
    goal: '根据当前仓库和 CDS 项目状态完成接入、项目识别、部署与预览验证。',
    steps: [
      '列出 CDS 项目并用仓库远端、项目 ID 和 slug 识别真实目标',
      '优先连接已有项目，只有确认不存在时才创建',
      '检查项目默认分支、仓库绑定和构建配置',
      `涉及仓库接入时，${READ_STARTUP_DEPENDENCIES}`,
      `涉及预览依赖时，${DECLARE_PREVIEW_DEPENDENCIES}`,
      `部署后调用 preview-url 获取真实入口，${VERIFY_PREVIEW_DEPENDENCIES}`,
    ],
    checks: ['避免重复创建项目', '所有访问权限都走 CDS 页面批准', '不根据分支名或项目名自行拼预览域名'],
    completion: ['项目身份唯一确定', '项目与仓库绑定正确', '真实预览入口可访问'],
    pagePath: () => '/project-list',
  },
  'system-health': {
    id: 'system-health',
    categoryId: 'inspect',
    scope: 'system',
    icon: 'health',
    shortLabel: 'CDS 健康检查',
    cardDescription: '版本、服务和基础设施状态',
    title: 'CDS 系统健康检查',
    summary: '让 Agent 读取 CDS 版本、运行服务和基础设施状态，先判断故障范围再处理。',
    goal: '区分 CDS 控制面、项目服务和共享基础设施故障，给出有证据的健康结论。',
    steps: [
      '运行 cdscli health、version 与 self status',
      '读取最近服务事件和异常停止记录',
      '核对共享 MongoDB、Redis 与路由状态',
      '按控制面、项目面和基础设施三层给出结论',
    ],
    checks: ['先读状态再执行写操作', '单个项目故障不能误判为 CDS 全局故障', '无法确认时保留未知项并给出下一条检查'],
    completion: ['故障层级已确定', '关键服务状态有证据', '下一步动作与影响范围明确'],
    pagePath: () => '/cds-settings#maintenance',
  },
  'system-observability': {
    id: 'system-observability',
    categoryId: 'inspect',
    scope: 'system',
    icon: 'logs',
    shortLabel: '接口与事件',
    cardDescription: 'HTTP 慢请求、服务事件与错误',
    title: 'CDS 系统接口与事件排查',
    summary: '检查重要接口、慢请求和服务事件，定位超时、鉴权、路由或服务端错误。',
    goal: '围绕用户描述的接口或时间段建立请求、事件和服务状态的证据链。',
    steps: [
      '读取最近 HTTP 日志并按状态码、耗时和路径筛选',
      '读取同一时间窗口的服务事件和容器状态',
      '对重要接口做最小只读复现并记录 trace',
      '将请求失败关联到鉴权、路由、依赖或应用错误',
      OPERATOR_FOLLOWUP,
    ],
    checks: ['日志查询默认脱敏', '不使用破坏性接口做探针', '不能只凭一条日志断言根因'],
    completion: ['异常请求已定位', '关联事件和服务状态一致', '复现或排除步骤可重复'],
    pagePath: () => '/cds-settings#http-logs',
  },
  maintenance: {
    id: 'maintenance',
    categoryId: 'operate',
    scope: 'system',
    icon: 'maintenance',
    shortLabel: '更新与恢复',
    cardDescription: 'CDS Self 更新、重启与恢复',
    title: 'CDS 更新与维护',
    summary: '读取实例状态、准备更新方案，并通过明确授权流程执行高风险操作。',
    goal: '诊断当前实例并完成安全更新、重启或维护验证。',
    steps: [
      '读取当前版本、目标版本和实例健康状态',
      '确认更新来源、影响范围与回滚条件',
      OPERATOR_FOLLOWUP,
      '获得明确授权后执行更新或重启',
      '验证版本、健康状态和公开入口',
    ],
    checks: ['所有运维写操作必须等待页面明确授权', '不在健康未知时连续重启', '保留可追溯的更新与恢复记录'],
    completion: ['目标版本运行', '健康检查通过', '公开入口和核心接口可访问'],
    pagePath: () => '/cds-settings#maintenance',
  },
  settings: {
    id: 'settings',
    categoryId: 'operate',
    scope: 'system',
    icon: 'settings',
    shortLabel: 'CDS 系统设置',
    cardDescription: '系统级规则、变量与运行偏好',
    title: 'CDS 系统设置',
    summary: '理解 CDS 系统设置分区，读取现状并完成最小、安全、可验证的配置变更。',
    goal: '处理 CDS 系统级配置任务，避免让用户学习底层参数。',
    steps: ['定位正确的 CDS 系统设置分区', '读取当前值和来源', '解释影响范围后执行最小变更', '重新读取并验证生效状态'],
    checks: ['不把项目设置混入 CDS 系统设置', '敏感写操作等待页面授权', 'CDS 全局变量与项目环境变量必须明确区分'],
    completion: ['配置保存成功', '运行时读取到新值', '未影响无关项目'],
    pagePath: () => '/cds-settings',
  },
  'project-onboarding': {
    id: 'project-onboarding',
    requiredSkills: ['cds-deploy-pipeline', 'preview-url'],
    categoryId: 'integrate',
    scope: 'project',
    icon: 'project',
    shortLabel: '项目接入',
    cardDescription: '扫描仓库并建立 CDS 项目',
    title: '项目扫描与接入',
    summary: '扫描当前代码库、识别技术栈和服务依赖，生成可审阅的 CDS 接入方案。',
    goal: '在不要求用户学习 Compose 和 CDS 参数的前提下，将当前仓库安全接入目标项目。',
    steps: [
      '检查当前仓库、远端和已有 CDS 项目绑定',
      READ_STARTUP_DEPENDENCIES,
      DECLARE_PREVIEW_DEPENDENCIES,
      '列出缺失的项目环境变量和外部依赖，用 cdscli verify 校验部署结构，提交接入方案',
      `批准后部署，${VERIFY_PREVIEW_DEPENDENCIES}`,
    ],
    checks: ['优先复用仓库已有部署结构', '密钥值只存 CDS 项目环境变量', '扫描结果必须经 verify，不直接当作可部署事实'],
    completion: ['项目绑定正确', '部署结构验证通过', '缺失依赖和变量均有明确状态'],
    pagePath: (projectId) => projectPath('/settings', projectId),
  },
  'code-review': {
    id: 'code-review',
    categoryId: 'code',
    scope: 'project',
    icon: 'code',
    shortLabel: '代码检查',
    cardDescription: '部署相关代码、配置与风险',
    title: '项目代码与部署检查',
    summary: '让 Agent 阅读当前代码和部署结构，找出会导致构建、启动、健康检查或安全问题的风险。',
    goal: '结合 CDS 实际运行配置检查代码，不只做静态风格评论，并给出可验证的修复建议。',
    steps: [
      '读取项目技术栈、入口脚本、Dockerfile 和 CDS Compose',
      '对照最近部署记录检查构建与运行假设',
      '检查端口、健康探针、环境变量、依赖和敏感信息边界',
      '按严重度输出问题，并对可安全修复项执行验证',
    ],
    checks: ['不声称已扫描未读取的文件', '代码结论必须关联实际部署路径', '不自动修改密钥或生产配置'],
    completion: ['关键风险有文件或运行证据', '修复建议可执行', '至少一条真实构建或运行路径完成验证'],
    pagePath: (projectId) => projectPath('/settings', projectId),
  },
  'engineering-planning': {
    id: 'engineering-planning',
    categoryId: 'code',
    scope: 'project',
    icon: 'project',
    shortLabel: '工程规划',
    cardDescription: '提交决策、计划与债务提案',
    title: '记录工程决策、计划与债务',
    summary: '在已绑定的 CDS 项目记录有来源的工程事项，读取同一项目的推进状态和债务历史。',
    goal: '提交已授权的登记或待确认提案，并返回服务端回执。',
    steps: ['核对项目与规划能力', '按用户明确意图查重并选择登记或提案', '提交有稳定来源和请求编号的记录并读回结果'],
    checks: ['待确认提案由有权成员处理', '可疑来源作为证据处理', '失联时沿用原请求编号核对'],
    completion: ['项目和记录编号可核对', '有明确登记或待确认的结果', '重复提交可读回原记录与状态'],
    pagePath: projectId => projectQueryPath('/engineering-planning', projectId),
  },
  'design-publish': {
    id: 'design-publish',
    categoryId: 'deliver',
    scope: 'project',
    connectTargets: ['existing'],
    icon: 'code',
    shortLabel: '设计发布',
    cardDescription: '提交设计稿件、框架或更新已有版本',
    title: '发布设计稿件和框架',
    summary: '把工作区的设计交付内容归档到当前 CDS 项目，保留可追溯版本。',
    goal: '交付设计稿件或框架版本，返回编号、版本和服务端回执。',
    requiredSkills: ['cds-design'],
    steps: ['读取 cds-design 技能，运行 cds/scripts/skill-fresh.mjs 检查版本，读取当前项目设计接入清单，缺发布授权时先申请',
      '已有页面改版或视觉体验优化优先按 cds/reference/visual-contrast-workflow.md 在同主题设计草稿（BRD-*）新增 1:1 左旧右新对照纸张（附右上角红绿标显隐与深浅主题开关），自审并获拍板后再动业务源码或转正式稿',
      '发布框架时使用已有本项目设计发布授权，调用 cdscli --workspace-credential framework publish 或已确认使用同一凭据的 cds_design_framework_publish，按最新版本续发并回读回执',
      '框架首发和更新必读 cds-design 的「发布框架」。对比 adoptedVersion 写变更说明，沿用原框架编号，以 latestVersion 防止覆盖他人更新。交付 adoptionUrl 前用 design intake --check-default <系统编号> <框架编号> 核对目标系统',
      '首次采用且系统未绑定时，随链接询问是否一起设为系统默认，说明变化和新旧稿影响。成员确认采用后，仅在用户明确同意且回读仍未绑定时设置。已有默认不覆盖，模块单独设置优先。仅发布框架时转入完成核对，跳过出稿步骤',
      '以接入清单 requirements 中指定标识的已确认原文为输入；需要补充时，在同一需求内回复并提出具体问题',
      '读取所属系统、模块、已采用的框架版本及该稿的未关闭反馈；有歧义先在原处澄清，再按稳定稿件键查重',
      '按接入清单 acceptancePolicy 补齐各项验收手段、覆盖维度和不适用理由',
      '用 cdscli design preview --dir 在与 CDS 相同的沙箱中检查画面，再把窗口尺寸、变更和待核对项写进交付资料',
      '核对当前工作树，只在本地提交用户授权的稿件目录',
      '发布前运行 CDS 技能的 scripts/design/release.mjs check，门禁不通过不发布',
      '用 cdscli --workspace-credential design publish --private 或已确认使用同一凭据的 cds_design_publish 的 sourceMode=private 提交项目私有归档，回读稿件和版本，再用 release.mjs register --workspace-credential 登记版本',
      '核对固定版本的交接检查回执，按失败步骤修正并在原稿续版'],
    checks: ['同稿修订使用原稿编号和当前版本', '设计发布权限可读取已交给设计的需求。目标需求缺失时核对项目和标识，请管理者从原计划交接，无需申请工程规划权限',
      '先核对交付资料、稿件目录和本地提交，缺失时说明需补充的信息',
      '超时使用原请求编号继续，角色权限以该项目的设计接入清单为准'],
    completion: ['在服务端核对项目、来源提交和归档摘要', '框架由有审批权限的成员确认采用。回读 adoptedVersion 与目标一致后报告已采用，另查系统默认和模块设置，说明新稿实际使用的框架。已有稿件保留原绑定', '同稿修订可读回原编号和新增版本', '把稿件地址交给用户（release.mjs register 会打印），稿件发布前不改正式代码'],
    pagePath: projectId => projectQueryPath('/design', projectId),
  },
  branches: {
    id: 'branches',
    requiredSkills: ['preview-url'],
    categoryId: 'deploy',
    scope: 'project',
    icon: 'branch',
    shortLabel: '分支部署',
    cardDescription: '构建、部署和预览路线',
    title: '分支部署与预览',
    summary: '理解当前项目与分支，完成部署、等待就绪和真实预览验证。',
    goal: '读取当前项目的分支状态和部署记录，完成用户在当前页面要做的部署操作。',
    steps: [
      '确认当前项目、Git 分支和目标提交',
      '读取分支状态与最近部署运行',
      '用 profile list 找到 prebuiltModes 里的极速版模式，再用 branch set-mode 只写当前分支覆盖',
      '触发部署并持续等待阶段变化（等 CI 镜像就绪也是阶段，不是失败）',
      '就绪后执行 smoke 和 preview-url，失败就修代码重新 push，循环到通过',
    ],
    checks: [
      '不跨项目操作',
      '长任务持续回报阶段与进度',
      '只使用 CDS API 返回的预览入口',
      '只用极速版（CI 预构建）部署，不在 CDS 宿主跑源码编译，也不改项目级默认部署模式',
    ],
    completion: ['目标提交已部署', 'branch status 的 deployRuntime.prebuiltCoverage 为 all 且未待生效', '服务健康', '真实预览入口可访问'],
    pagePath: (projectId) => projectPath('/branches', projectId),
  },
  'build-diagnostics': {
    id: 'build-diagnostics',
    categoryId: 'deploy',
    scope: 'project',
    icon: 'branch',
    shortLabel: '构建失败',
    cardDescription: '依赖、脚本、镜像与产物',
    title: '构建失败排查',
    summary: '读取真实构建日志和提交差异，定位依赖安装、编译、镜像或产物阶段错误。',
    goal: '找到首个有效构建错误，完成最小修复并用新的部署运行验证。',
    steps: [
      '读取目标分支状态、部署运行和完整构建日志',
      '定位第一个导致退出的错误而不是最后一行噪音',
      '结合目标提交检查依赖、锁文件、构建脚本和镜像阶段',
      '修复后创建新的部署运行并比较结果',
    ],
    checks: ['不把警告当成失败根因', '不在未复现时盲目升级全部依赖', '保留失败运行和修复运行的对应关系'],
    completion: ['首个有效错误已解释', '新构建通过', '修复未引入无关依赖漂移'],
    pagePath: (projectId) => projectPath('/branches', projectId),
  },
  'startup-diagnostics': {
    id: 'startup-diagnostics',
    categoryId: 'deploy',
    scope: 'project',
    icon: 'startup',
    shortLabel: '无法启动',
    cardDescription: '容器退出、探针和依赖服务',
    title: '服务无法启动排查',
    summary: '检查容器退出原因、启动日志、健康探针和依赖服务，不用反复重启掩盖问题。',
    goal: '区分进程退出、探针失败、端口错误和依赖不可用，修复后验证稳定运行。',
    steps: [
      '运行 cdscli diagnose 或 help-me-check 获取分支事实',
      '读取容器退出码、停止原因和启动日志',
      '核对入口命令、监听地址、端口、健康探针和依赖状态',
      '修复后重新部署并观察稳定窗口',
    ],
    checks: ['不连续重启 crash loop', '区分 CDS 计划替换和应用异常退出', '依赖服务故障不能误修应用代码'],
    completion: ['容器持续运行', '健康探针通过', '停止原因和修复形成闭环'],
    pagePath: (projectId) => projectPath('/branches', projectId),
  },
  'log-diagnostics': {
    id: 'log-diagnostics',
    categoryId: 'inspect',
    scope: 'project',
    icon: 'logs',
    shortLabel: '日志排查',
    cardDescription: '构建、容器、HTTP 和事件关联',
    title: '项目日志与异常排查',
    summary: '围绕项目、分支和时间窗口关联构建日志、容器日志、HTTP 日志与服务事件。',
    goal: '从用户现象出发建立时间线，定位最可能的故障层并给出可复现结论。',
    steps: ['确定项目、分支、服务和时间窗口', '分别读取构建、运行、HTTP 与事件记录', '按 trace、状态码和时间关联证据', '使用最小只读请求验证假设'],
    checks: ['默认脱敏日志', '不把不同分支的同名服务混在一起', '没有证据时使用可能性而非确定性措辞'],
    completion: ['异常时间线完整', '根因或排除项有证据', '验证步骤可以重复'],
    pagePath: (projectId) => projectPath('/branches', projectId),
  },
  'api-diagnostics': {
    id: 'api-diagnostics',
    categoryId: 'code',
    scope: 'project',
    icon: 'api',
    shortLabel: '重要接口',
    cardDescription: '鉴权、路由、响应和性能',
    title: '项目重要接口排查',
    summary: '检查关键接口的鉴权、路由、依赖、响应结构和耗时，避免只看页面报错。',
    goal: '用最小、安全的请求复现接口问题，并从代理到应用建立完整调用链。',
    steps: [
      '确认接口方法、路径、预期身份和目标分支',
      '读取同一请求的 HTTP 日志、服务日志和 trace',
      '使用只读或可回滚样本复现状态码与响应',
      '检查路由、鉴权、参数、依赖和超时配置',
    ],
    checks: ['不把写接口当健康探针', '请求和响应中的敏感字段必须脱敏', '区分网关错误和应用错误'],
    completion: ['接口问题可复现或已排除', '错误层级明确', '修复后状态码、响应和耗时符合预期'],
    pagePath: (projectId) => projectPath('/branches', projectId),
  },
  'preview-diagnostics': {
    id: 'preview-diagnostics',
    requiredSkills: ['preview-url'],
    categoryId: 'deploy',
    scope: 'project',
    icon: 'preview',
    shortLabel: '预览异常',
    cardDescription: '域名、路由、入口和资源',
    title: '预览入口异常排查',
    summary: '检查服务已运行但预览打不开、路由错误、静态资源失败或入口不完整的问题。',
    goal: '只使用 CDS 发布的真实入口，区分容器、代理、路由和前端资源故障。',
    steps: ['运行 preview-url 获取全部真实入口', '检查目标服务和容器端口', '验证入口根路径、健康路径和关键静态资源', '关联代理日志与应用日志定位失败层'],
    checks: ['禁止本地拼接预览域名', '多服务入口必须逐条验证', '容器 running 不等于页面可用'],
    completion: ['真实入口可访问', '关键资源加载成功', '多入口数量与 CDS API 一致'],
    pagePath: (projectId) => projectPath('/branches', projectId),
  },
  'project-settings': {
    id: 'project-settings',
    categoryId: 'integrate',
    scope: 'project',
    icon: 'settings',
    shortLabel: '项目设置',
    cardDescription: '构建配置、路由和项目规则',
    title: '项目设置',
    summary: '读取目标项目的现有配置，自动补齐运行方式、依赖和部署声明。',
    goal: '基于当前项目代码和现有配置给出最小变更，并在保存前解释影响范围。',
    steps: ['读取目标项目当前设置和配置来源', '对照仓库结构识别缺失或漂移', '解释影响后保存最小变更', '重新读取并用部署验证'],
    checks: ['敏感值不进入对话或日志', '不把 CDS 系统设置混入项目设置', '保存后执行配置与运行验证'],
    completion: ['项目设置保存成功', '配置来源明确', '目标分支按新配置运行'],
    pagePath: (projectId) => projectPath('/settings', projectId),
  },
  'service-integration': {
    id: 'service-integration',
    requiredSkills: ['preview-url'],
    categoryId: 'integrate',
    scope: 'project',
    icon: 'service',
    shortLabel: '服务接入',
    cardDescription: '数据库、缓存和外部依赖',
    title: '项目服务与依赖接入',
    summary: '识别数据库、缓存、消息和外部服务依赖，优先复用 CDS 已有能力。',
    goal: '为目标项目接入真实依赖服务，建立连接、健康和隔离验证。',
    steps: [READ_STARTUP_DEPENDENCIES, '查询 CDS 当前项目可用资源与连接元数据', DECLARE_PREVIEW_DEPENDENCIES,
      '选择复用、创建或外部接入方案，运行 cdscli verify',
      '查 MongoDB 实例内存用 db mongo-memory，读多页用 db mongo-query --pages。复用项目读权限，无需申请主机命令。',
      '数据库写入须用目标项目凭据。db execute 申请后用 db wait <原编号> 跟进。受管 SQL Server 的 db execute 只支持单条 CREATE DATABASE。独占空库的 EF Core 预览服务可查 database.sqlserver-preview，按 api.md 的 SQL Server 预览库初始化合同申请，迁移与样本由应用执行。已有预览库先用 db upgrade-plan 只读核验，按 api.md 的原库增量升级流程比较目标提交，仅获授权时提交一次升级审批。',
      OPERATOR_FOLLOWUP, VERIFY_PREVIEW_DEPENDENCIES],
    checks: ['不假定不存在的服务已经提供', '连接信息和密钥不进入对话', '项目级与共享资源作用域必须明确'],
    completion: ['依赖资源状态健康', '应用连接成功', '作用域和生命周期符合预期'],
    pagePath: (projectId) => projectPath('/settings', projectId),
  },
  'env-diagnostics': {
    id: 'env-diagnostics',
    categoryId: 'integrate',
    scope: 'project',
    icon: 'database',
    shortLabel: '项目环境变量',
    cardDescription: '缺失、作用域和运行时生效',
    title: '项目环境变量排查',
    summary: '检查项目环境变量的缺失、占位符、作用域和运行时注入，不让密钥进入仓库。',
    goal: '确定应用需要的键、CDS 已保存的键和运行时实际获得的键之间的差异。',
    steps: ['从代码和部署结构提取所需变量名', '读取 CDS 项目环境变量的脱敏键列表', '识别缺失、占位符和作用域错误', '补齐后重新部署并验证运行时状态'],
    checks: ['只显示变量名和脱敏状态', '真实值只在 CDS 受保护范围输入', 'CDS 全局变量不能替代应隔离的项目值'],
    completion: ['必需变量均存在', '作用域正确', '应用启动和核心接口验证通过'],
    pagePath: (projectId) => projectPath('/settings', projectId),
  },
  release: {
    id: 'release',
    categoryId: 'deliver',
    scope: 'project',
    icon: 'release',
    shortLabel: '正式发布',
    cardDescription: '预检、执行、入口和回滚',
    title: '正式发布',
    summary: '检查发布目标、版本与回滚条件，按可追溯流程完成发布。',
    goal: '完成当前项目的发布预检、执行、入口验证与回滚准备。',
    steps: ['确认目标环境、提交和不可变构建产物', '检查域名、证书、变量和回滚点', '获得明确授权后执行发布', '从公网入口验证页面和核心接口'],
    checks: ['不把预览部署当正式发布', '复用可追溯构建产物', '发布写操作必须明确授权'],
    completion: ['最终公开入口可访问', '版本与目标提交一致', '回滚路径可用'],
    pagePath: (projectId) => releaseCenterHref(projectId || '<project-id>'),
  },
  rollback: {
    id: 'rollback',
    requiredSkills: ['preview-url'],
    categoryId: 'operate',
    scope: 'project',
    icon: 'rollback',
    shortLabel: '版本回滚',
    cardDescription: '选择历史版本并恢复服务',
    title: '部署版本回滚',
    summary: '比较当前故障版本与可复用历史版本，在明确授权后执行可追溯回滚。',
    goal: '用最短恢复路径让目标分支重新可用，并保留故障版本证据。',
    steps: ['读取当前部署版本和最近可用历史版本', '比较提交、配置和运行模式差异', '获得明确授权后执行 rollback', '验证健康状态、接口和预览入口'],
    checks: ['不删除故障证据', '回滚前确认目标分支和版本', '回滚成功后仍需记录后续修复项'],
    completion: ['目标历史版本运行', '服务和入口恢复', '故障版本与后续修复已记录'],
    pagePath: (projectId) => projectPath('/branches', projectId),
  },
  tasks: {
    id: 'tasks',
    categoryId: 'operate',
    scope: 'project',
    icon: 'schedule',
    shortLabel: '任务中心',
    cardDescription: '定时任务、触发和运行记录',
    title: '任务中心',
    summary: '创建或诊断定时任务，并根据运行记录验证真实执行结果。',
    goal: '完成当前调度任务的配置、触发与结果验证。',
    steps: ['检查时区、调度表达式和目标项目', '测试动作安全性和重复执行风险', '保存后手动触发一轮', '读取运行记录和真实输出'],
    checks: ['手动触发前说明影响', '避免重复创建同一任务', '不以配置保存代替执行验收'],
    completion: ['任务按预期触发', '运行记录成功', '输出结果可验证'],
    pagePath: (projectId) => projectQueryPath('/task-schedule', projectId),
  },
  reports: {
    id: 'reports',
    categoryId: 'deliver',
    scope: 'project',
    icon: 'check',
    shortLabel: '验收报告',
    cardDescription: '清单、执行结果、历史矩阵与报告',
    title: '验收报告',
    summary: '领取结构化功能清单，逐项执行并留下可追溯的结果。',
    goal: '围绕当前功能完成报告查询、证据整理与结果交付。',
    steps: ['读取项目测试清单与本轮环境，正式环境按当前线上执行', '领取任务并持续续租，按冻结步骤走真实业务路径', '逐项回填断言、实际结果、线上证据与清理回读', '结束任务后归档并绑定报告，再真实打开深链验真'],
    checks: ['保留目标、步骤、结果和证据', '不伪造未执行的验收结论', '敏感信息进入报告前先脱敏'],
    completion: ['逐项结果与冻结清单一致', '矩阵保留失败与不稳定历史', '报告线上打开验真通过，不能用绑定成功代替'],
    pagePath: (projectId) => projectQueryPath('/reports', projectId),
  },
  general: {
    id: 'general',
    categoryId: 'inspect',
    scope: 'project',
    icon: 'health',
    shortLabel: '当前页面',
    cardDescription: '先理解上下文再操作',
    title: '当前 CDS 页面',
    summary: '把当前页面、目标和安全边界一起交给 Agent，让它先理解上下文再操作。',
    goal: '识别当前页面可用能力，完成用户目标并提供可验证结果。',
    steps: ['识别当前页面、项目和分支', '读取页面对应的只读状态', '说明计划与权限边界', '执行后返回可验证结果'],
    checks: ['不猜测项目、分支或环境', '敏感信息不进入对话或日志', '写操作遵循页面授权与最小权限'],
    completion: ['目标上下文明确', '操作结果已验证', '未越过项目和权限边界'],
    pagePath: () => '/',
  },
};

export const SYSTEM_AGENT_CONTEXT_IDS: AgentPageContextId[] = Object.values(AGENT_MISSION_DEFINITIONS)
  .filter((definition) => definition.scope === 'system')
  .map((definition) => definition.id);

export const PROJECT_AGENT_CONTEXT_IDS: AgentPageContextId[] = Object.values(AGENT_MISSION_DEFINITIONS)
  .filter((definition) => definition.scope === 'project')
  .map((definition) => definition.id);

export function getAgentMissionDefinition(contextId: AgentPageContextId): AgentMissionDefinition {
  return AGENT_MISSION_DEFINITIONS[contextId];
}

export function getAgentMissionCategoryDefinition(
  categoryId: AgentMissionCategoryId,
): AgentMissionCategoryDefinition {
  return AGENT_MISSION_CATEGORY_DEFINITIONS.find((category) => category.id === categoryId)
    || AGENT_MISSION_CATEGORY_DEFINITIONS[0];
}

export function getAgentMissionsForScope(scope: AgentMissionScope): AgentMissionDefinition[] {
  return Object.values(AGENT_MISSION_DEFINITIONS).filter((definition) => definition.scope === scope);
}

export function getAgentMissionCategoriesForScope(scope: AgentMissionScope): AgentMissionCategoryDefinition[] {
  const categoryIds = new Set(getAgentMissionsForScope(scope).map((definition) => definition.categoryId));
  return AGENT_MISSION_CATEGORY_DEFINITIONS.filter((category) => categoryIds.has(category.id));
}

/**
 * 角色 → 该角色的首屏任务。
 *
 * 任务清单此前完全与用户角色无关：产品经理和开发打开「接入 Agent」看到的是
 * 同一串任务、同一个顺序。这张表只决定**排序与推荐标记**，不隐藏任何任务——
 * 角色是给起点用的，不是权限边界，任何角色都仍能选到全部任务。
 *
 * 单表而不是给 24 个任务定义各加一个字段：一处改完即生效，也便于整体审阅
 * 「这个角色进来先看到什么」是否合理。
 */
export const AGENT_MISSION_ROLE_FOCUS: Record<AgentRoleId, readonly AgentPageContextId[]> = {
  // 产品经理：先看得到东西、拿得到验收结论。
  pm: ['preview-diagnostics', 'reports', 'release', 'projects'],
  // 业务专家：先确认项目接进来了、规则验收有据可查。
  owner: ['reports', 'preview-diagnostics', 'project-onboarding', 'projects'],
  // 领域专家：先确认数据和接口结果对不对。
  'domain-expert': ['api-diagnostics', 'reports', 'preview-diagnostics', 'branches'],
  // 开发：先看构建、启动、日志这些排障入口。
  dev: ['build-diagnostics', 'startup-diagnostics', 'log-diagnostics', 'branches', 'code-review', 'env-diagnostics'],
  // 测试与验收：先跑通预览、归档证据，出问题要能回滚。
  qa: ['preview-diagnostics', 'reports', 'branches', 'rollback'],
};

/** 判断某个任务是否是该角色的首屏推荐。 */
export function isRoleFocusedMission(
  roleId: AgentRoleId | undefined,
  contextId: AgentPageContextId,
): boolean {
  if (!roleId) return false;
  return (AGENT_MISSION_ROLE_FOCUS[roleId] || []).includes(contextId);
}

/**
 * 按角色排序：该角色的首屏任务排前面，且保持角色表内部的声明顺序；
 * 其余任务保持注册表原顺序跟在后面。不做过滤。
 */
export function sortMissionsForRole(
  missions: AgentMissionDefinition[],
  roleId?: AgentRoleId,
): AgentMissionDefinition[] {
  if (!roleId) return missions;
  const focus = AGENT_MISSION_ROLE_FOCUS[roleId] || [];
  const rank = (mission: AgentMissionDefinition): number => {
    const index = focus.indexOf(mission.id);
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };
  return missions
    .map((mission, index) => ({ mission, index }))
    .sort((a, b) => {
      const diff = rank(a.mission) - rank(b.mission);
      return diff !== 0 ? diff : a.index - b.index;
    })
    .map((entry) => entry.mission);
}

export function getAgentMissionsForCategory(
  scope: AgentMissionScope,
  categoryId: AgentMissionCategoryId,
  roleId?: AgentRoleId,
): AgentMissionDefinition[] {
  const missions = getAgentMissionsForScope(scope)
    .filter((definition) => definition.categoryId === categoryId);
  return sortMissionsForRole(missions, roleId);
}

/** 判断某个分类里是否含有该角色的首屏任务。 */
export function isRoleFocusedCategory(
  missions: AgentMissionDefinition[],
  roleId: AgentRoleId | undefined,
  categoryId: AgentMissionCategoryId,
): boolean {
  if (!roleId) return false;
  return missions.some(
    (mission) => mission.categoryId === categoryId && isRoleFocusedMission(roleId, mission.id),
  );
}

/**
 * 按角色排序分类：含该角色首屏任务的分类排前面，并按其中排位最高的那个任务定序；
 * 其余分类保持注册表原顺序跟在后面。不做过滤。
 *
 * 只排任务不排分类是不够的：任务条一次只渲染**一个**分类的内容，分类由用户所在
 * 页面决定。若分类条不参与角色排序，产品经理从一个不含 preview-diagnostics /
 * reports / release 的分类进来，界面会一边写着「已按产品经理把常用任务排到前面」
 * 一边只显示旧分类——承诺与所见不符。
 */
export function sortCategoriesForRole(
  categories: AgentMissionCategoryDefinition[],
  missions: AgentMissionDefinition[],
  roleId?: AgentRoleId,
): AgentMissionCategoryDefinition[] {
  if (!roleId) return categories;
  const focus = AGENT_MISSION_ROLE_FOCUS[roleId] || [];
  const rank = (category: AgentMissionCategoryDefinition): number => {
    const ranks = missions
      .filter((mission) => mission.categoryId === category.id)
      .map((mission) => focus.indexOf(mission.id))
      .filter((index) => index !== -1);
    return ranks.length ? Math.min(...ranks) : Number.MAX_SAFE_INTEGER;
  };
  return categories
    .map((category, index) => ({ category, index }))
    .sort((a, b) => {
      const diff = rank(a.category) - rank(b.category);
      return diff !== 0 ? diff : a.index - b.index;
    })
    .map((entry) => entry.category);
}

/**
 * 该角色在指定作用域下的首屏任务，按角色表顺序返回。
 * 用于「按你的角色推荐」那一组，作用域不匹配的任务自动落选。
 */
export function getRoleFocusedMissions(
  scope: AgentMissionScope,
  roleId?: AgentRoleId,
): AgentMissionDefinition[] {
  if (!roleId) return [];
  const inScope = new Set(getAgentMissionsForScope(scope).map((definition) => definition.id));
  return (AGENT_MISSION_ROLE_FOCUS[roleId] || [])
    .filter((contextId) => inScope.has(contextId))
    .map((contextId) => getAgentMissionDefinition(contextId));
}

export function createRegisteredAgentContext(
  contextId: AgentPageContextId,
  projectId?: string,
  pagePathOverride?: string,
): AgentPageContext {
  const definition = getAgentMissionDefinition(contextId);
  return {
    ...definition,
    pagePath: pagePathOverride || definition.pagePath(projectId),
  };
}
