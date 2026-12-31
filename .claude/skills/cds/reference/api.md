# CDS API 参考（CLI 未覆盖场景用）

> **首选**：`cdscli <cmd>`。以下表格是"CLI 没封装时直接 curl"的 fallback 手册。
> 每个端点的认证一栏以"cdsg / cdsp / bootstrap"标注所需密钥类型。

## 路径

- [核心分组速查](#核心分组速查)
- [按任务申请临时权限](#按任务申请临时权限)
- [AI 配对](#ai-配对)
- [项目](#项目)
- [工程规划](#工程规划)
- [分支](#分支)
- [日志与诊断](#日志与诊断)
- [基础设施](#基础设施)
- [运维申请与本人回执](#运维申请与本人回执)
- [环境变量（scope 感知）](#环境变量scope-感知)
- [Agent Key](#agent-key)
- [自更新](#自更新)
- [维护](#维护)

## 智能体短入口

- `GET /api/agent/setup.md`：匿名接入说明，只返回公开操作约定；目标使用 `target=existing&project=<id>`、`target=new` 或 `target=system`。
- `mission=<登记任务 ID>` 复用页面任务目录；`stage=task` 在自检后按需读取该任务的步骤、安全边界和验收条件。
- `GET /api/agent/setup.json`：匿名协议与 CLI 版本、技能选择，不查询项目数据、不签发凭据。可升级的归档通过 `skillUpdate` 返回协议、权限策略和归档摘要。Agent 按[首次自动升级](drop-in.md#首次自动升级)核对同站归档。
- `cdscli setup-check --host <接入主机> --project <真实项目 ID> --skills <逗号分隔技能>`：实际校验技能、版本、凭据及目标访问；系统只读任务使用 `--system`。失败返回非零状态和脱敏的阶段、原因与恢复动作，不能作为业务验收通过的证据。
  自检请求不跟随重定向；任一阶段遇到 301/302/303/307/308 时返回 `unexpected_redirect`，停止后续请求并提示核对主机与代理，不把它当作缺权限重新授权。
  完整技能包（七个技能）必须包含可读、版本匹配的 `cds/cli/cds-skill-manifest.json`，并通过其中所有分发文件的 SHA-256 摘要校验；缺失或混装时统一更新完整包，用户额外文件不受影响。

## 核心分组速查

| 分组 | 路径前缀 | 何时用 |
|------|----------|--------|
| AI 配对 | `/api/ai/*` | 动态认证（方式 B）|
| 项目 | `/api/projects*` | 项目 CRUD + stats |
| 分支 | `/api/branches*` | 部署 / 拉取 / 停止 / 删除 |
| 诊断 | `/api/branches/:id/container-*` | 容器日志 / exec / env |
| 基础设施 | `/api/infra*` | MongoDB / Redis 等 |
| 运维申请 | `/api/cds-system/operator/*` | 可申请动作与本人回执 |
| 环境变量 | `/api/env*` | scope 感知 _global / projectId |
| Agent Key | `/api/projects/:id/agent-keys`, `/api/global-agent-keys` | 签发 / 吊销 |
| 自更新 | `/api/self-*` | 切 CDS 自身分支 |
| 结构化验收 | `/api/acceptance/*` | 模板版本、任务领取、逐项结果和历史矩阵 |
| 工程规划 | `/api/projects/:id/planning` | 推进、项目内提案和工程债务 |

## 结构化验收

所有读写沿用 CDS 身份，项目级 Key 仅能访问所属项目。任务领取票据只在领取响应返回，后续读取不返回票据或摘要。

| 方法 | 路径 | CLI 等价 |
|------|------|----------|
| GET / POST | `/api/acceptance/templates` | `acceptance templates / publish --file` |
| GET | `/api/acceptance/templates/:id` | 模板读取（可指定 version） |
| GET / POST | `/api/acceptance/tasks` | `acceptance tasks / create --template` |
| GET | `/api/acceptance/tasks/:id` | `acceptance get` |
| POST | `/api/acceptance/tasks/:id/claim` | `acceptance claim --agent` |
| POST | `/api/acceptance/tasks/:id/heartbeat` | `acceptance heartbeat` |
| POST | `/api/acceptance/tasks/:id/release` | `acceptance release` |
| POST | `/api/acceptance/tasks/:id/results/:caseId` | `acceptance result --case --file` |
| POST | `/api/acceptance/tasks/:id/complete` | `acceptance complete` |
| POST | `/api/acceptance/tasks/:id/cancel` | 页面取消待执行任务 |
| GET | `/api/acceptance/matrix` | `acceptance matrix` |
| POST | `/api/acceptance/tasks/:id/report` | `acceptance report-source` |
| POST | `/api/acceptance/tasks/:id/bind-report` | `acceptance bind-report --report` |

归档走已有 `POST /api/reports`，携带任务 `sourceId`；规范正文与结果不一致时拒绝归档。
`acceptance archive-report` 顺序执行报告源、归档、绑定。绑定成功只代表持久化关联，线上打开仍为待验证，不能自动放行发布。

## 按任务申请临时权限

优先用[公共 CLI 的任务流程](auth.md#按任务申请临时权限)。只有初始实例身份时，CLI 自动保存本工作区的私有申请凭证。申请状态和操作都绑定原身份及本地凭证，不签发或替换项目 Key。不要手工复制请求头。仅有项目权限时不能批准，系统管理员可在信息中心处理。关闭登录的开发环境只支持直连本机回环地址的同源页面决定，不接受机器凭据、代理转发或公开预览。

| 操作 | API | 约束 |
| --- | --- | --- |
| 申请一份草稿 | `POST /api/projects/:id/draft-access-requests` | 标题、稳定主题、具体用途 |
| 申请一项临时任务 | `POST /api/projects/:id/task-access-requests` | 仅 `purpose` 和 `target`，使用项目 ID |
| 核对申请 | `GET <上述申请路径>/:requestId` | 获批后核对目标、状态及到期时间 |
| 撤回或结束 | `POST <上述申请路径>/:requestId/finish` | 原申请者操作，重复调用不重发 |
| 受限读取 | `POST /api/branches/:id/container-logs` | `preview-logs` 限 `branchId` 和 `profileId`，只返回脱敏日志 |
| 临时查表 | `POST /api/branches/:id/resources/:resourceId/data/sqlserver-sample` | `table-read` 限 `branchId`、`resourceId`、`database`、`table`、`minutes`。执行只接收 `database`、`table`、`limit` |
| 实施反馈 | `POST /api/projects/:id/design/feedback` | `design-feedback` 限 `designId` 和 `version`，仅新增或普通回复 |

管理员决定时由 CDS 页面提交原申请编号和任务类型，草稿核对草稿编号。重试必须沿用原申请凭证。遇到服务切换、原读表授权变化、版本不符或授权收回立即停止，禁止回退到范围更大的操作。

## AI 配对

| 方法 | 路径 | 用途 | 认证 |
|------|------|------|------|
| POST | `/api/ai/request-access` | 发起配对 | 无 |
| GET | `/api/ai/request-status/:id` | 查状态 | 无 |
| POST | `/api/ai/approve/:id` | 批准 | bootstrap |
| POST | `/api/ai/reject/:id` | 拒绝 | bootstrap |

## 项目

| 方法 | 路径 | 用途 | CLI 等价 |
|------|------|------|----------|
| GET | `/api/projects` | 列表（含 branchCount / runningServiceCount / lastDeployedAt）| `cdscli project list` |
| GET | `/api/projects/:id` | 详情 | `cdscli project show <id>` |
| POST | `/api/projects` | 创建（仅 bootstrap / global key；项目 key 403） | `cdscli project create --name --git-url --slug --description` |
| PUT | `/api/projects/:id` | 更新 | — |
| DELETE | `/api/projects/:id` | 删除（含级联清理：branches/buildProfiles/infraServices/routingRules）| `cdscli project delete <id>` |
| POST | `/api/projects/:id/clone` | 异步 git clone（SSE：progress / detect / profile / env-meta / done / error）| `cdscli project clone <id>` |
| POST | `/api/projects/:id/pending-import` | 提交 compose YAML 待审批 | `cdscli scan --apply-to-cds <id>` |

> 一键 onboarding（create + clone + 检测 required env keys）: `cdscli onboard <git-url>`。

## 工程规划

| 方法 | 路径 | CLI 等价 |
|------|------|----------|
| GET | `/api/projects/:id/planning` | `planning show`、`proposal list`、`decision show`、`pr list`、`pr show` |
| GET | `/api/projects/:id/planning?view=history` | 回顾已确认的决定，按决定日、确认日或录入日倒序，标明日期来源，不含提案、计划或债务 |
| GET | `/api/projects/:id/planning/decisions` | `decision search` 按日常说法、适用对象查找已有记录，含提议中记录 |
| GET | `/api/projects/:id/planning/capabilities` | `planning capabilities` |
| POST | `/api/projects/:id/planning/decision-confirmations` | Agent 用 `decision request-confirmation` 加 `--no-wait`，立即回复一次性链接并结束本轮 |
| GET | `/api/projects/:id/planning/decision-confirmations/:proposalId?requestId=...` | 用户回复「可以了」后，发起者用 `decision wait-confirmation` 加 `--timeout 2` 查询原请求，无需链接票据 |
| POST | `/api/projects/:id/planning/decision-confirmations/review` | 登录成员核对提案和当前身份，无写入 |
| POST | `/api/projects/:id/planning/decision-confirmations/confirm` | 成员主动确认，服务端复核身份、项目、票据和版本，原子保存决定与确认结果 |
| GET | `/api/projects/:id/planning/duplicates?title=...` | `debt duplicates --title` |
| GET | `/api/projects/:id/planning/checkup` | `debt checkup` |
| POST | `/api/projects/:id/planning/commands` | `planning submit --file`、`proposal create`、`debt create` |

确认链接使用当前项目绑定的 CDS 主站。发起只传 `proposalId` 和 `expectedVersion`。`ticket` 只用于成员页核对和确认，不能代替登录。链接 15 分钟有效，同一提案再次发起会替换旧链接。按[对话确认流程](../SKILL.md#在对话中确认决策)用原 `requestId` 回读，只有 `confirmed` 且回读到 `decisionId` 才代表此次确认成功。`handled` 表示已由其他路径处理，应核对原记录。

项目内的技能可以提交结构化 `proposal.submit`。`skill`、`confidence` 和 `source.excerpt` 为可选字段，提案身份由 CDS 授权确定。同一来源编号和标题的同类新提案返回原有记录。待确认的债务提案可能含有 CDS 查出的 `suggest.dupOf`。

Agent 用 `decision record --title <结论> --why <原因> --ref <稳定来源>` 先查重再提交 `proposal.submit`，可附 `--url` 和有原始依据的 `--occurred-on`。成员本人用 `decision confirm <提案编号> --if-version <版本> --as-user <本人用户名>` 提交 `proposal.confirm-decision`，新决定一次确认后进入回顾。`proposal.withdraw` 仅允许原 Agent 撤回自己待确认的决策提案，保留原因和事件。两者都要传 `proposalId`、`expectedVersion` 和 `requestId`。撤回还需 `reason`，回执状态为 `withdrawn`。

决策提案可附上 `decisionChange`，指定同项目的 `decisionId`、`expectedVersion` 及 `change`（`amended` 或 `accepted`）。成员确认时再次核对当前版本，更新原决策并记录提案来源。债务草稿以 `module` 填写所属模块，`GET /api/projects/:id/planning/debts?module=...` 按同名模块筛选。

普通登记遇到高度相似的债务会返回 `possible_duplicate` 和该项目的候选。核对后决定单独登记时，在 `debt.create` 提交 `distinction: { debtIds, reason }`。保存时系统会再核对候选，并把区别写入记录历史。

计划和债务提案仍由有审批权限的项目成员在页面调用 `proposal.accept` 或 `proposal.reject`。确认疑似重复时发送 `as: 'hit'` 和页面显示的 `debtId`，服务器在原债追加一次踩坑。`as: 'new'` 表示明确新记一笔。

## 分支

| 方法 | 路径 | CLI 等价 |
|------|------|----------|
| GET | `/api/branches?project=<id>` | `cdscli branch list --project` |
| POST | `/api/branches` | `cdscli branch create --project --branch`（CLI 用 `--project`，body 字段是 `projectId`，CLI 抹平此 friction） |
| PATCH | `/api/branches/:id` | — |
| DELETE | `/api/branches/:id` | —（当前 CLI 未封装，删除前必须由人类确认精确 branchId） |
| POST | `/api/branches/:id/pull` | — |
| POST | `/api/branches/:id/deploy` | `cdscli branch deploy` (SSE) |
| POST | `/api/branches/:id/deploy/:profileId` | 单 profile 重部 |
| POST | `/api/branches/:id/stop` | — |
| POST | `/api/branches/:id/reset` | 清 error 标记 |

## 日志与诊断

| 方法 | 路径 | CLI 等价 |
|------|------|----------|
| GET | `/api/branches/:id/logs` | `cdscli branch history` |
| POST | `/api/branches/:id/container-logs` | `cdscli branch logs --profile` |
| POST | `/api/branches/:id/container-env` | — |
| POST | `/api/branches/:id/container-exec` | `cdscli branch exec --profile` |
| GET | `/api/branches/:id/git-log` | — |

`container-logs` / `container-env` / `container-exec` 的 body 都要 `{ "profileId": "api|admin|..." }`。

## 基础设施

| 方法 | 路径 | 用途 |
|------|------|------|
| GET | `/api/infra?project=<id>` | 列表 |
| POST | `/api/infra/:id/start` | 启动 |
| POST | `/api/infra/:id/stop` | 停止 |
| POST | `/api/infra/:id/restart` | 重启 |
| GET | `/api/infra/:id/logs` | 日志 |
| GET | `/api/infra/:id/health` | 健康 |

## MongoDB 只读排查

以 `/api/branches/:branchId/resources/:resourceId/data/mongo` 为入口。先在目标项目执行 `db resources` 核对分支和资源。网页入口为「数据库 → 操作面板」。

- `GET /memory` 对应 `db mongo-memory <branchId> <resourceId> --project <projectId>`。读取整个实例的进程 RSS（`serverStatus.mem.resident`，MiB 近似值），以及 WiredTiger 缓存的 `usedBytes`、`maxBytes`、`dirtyBytes` 和累计读写页数。核对 `sampledAt` 与 `partial`。缺项不当零，不把缓存与 RSS 相加，不归因到单个库。无监控权限时报告缺项，不索要 SSH。
- `GET /documents`、`POST /command` 的 find 和 `POST /query` 支持 `offset`（0 至 100000）。每页 1 至 100 条，按 `nextOffset` 续读。`capped=true` 应缩小范围。`db mongo-query <branchId> <resourceId> --project <projectId> --database <db> --input-file read.mongo --pages 3` 最多读三页，默认一页，最多十页。可传 `--offset` 续读。find 必须有 limit，勿混用 skip。默认按 _id 排序，自订排序建议追加唯一字段。数据持续变化时分页不保证快照一致。

## 运维申请与本人回执

申请时参照[审批提示模板](approval-prompts.md)。管理员在信息中心按到期时间和原申请编号撤销一笔有效授权，使用 `POST /api/cds-system/operator/grants/:id/revoke`。智能体不能代用户决定。

| 方法 | 路径 | CLI 等价 |
|------|------|----------|
| GET | `/api/cds-system/operator/capabilities` | `operator capabilities` |
| POST | `/api/cds-system/operator/request` | `operator request <opId> --args-file <私有参数文件.json> --purpose "<用途及预期>" --wait 60`、`db execute`、`db mongo-write` |
| GET | `/api/cds-system/operator/requests/:id` | `operator status <id>`、`operator wait <id> --timeout 60`。数据库也支持 `db status` 和 `db wait`。`shell.run` 的 `verification.stderrPresent=true` 仅表明有标准错误输出，按 `verify_result` 回读目标，勿重放 |
| GET | `/api/cds-system/operator/mine?limit=20` | `operator mine --limit 20`，取本人最近 1 至 100 笔回执 |

按当前凭据的 `ops[].requestable` 和参数清单选择操作。文件只含参数对象，CLI 组装 `{opId,args,purpose}`。说明与执行参数分开，旧版可省略说明，公共 CLI 的 Shell 申请必填。数据库用目标项目凭据，绑定项目、分支、资源和具体操作。受管 SQL Server 的 `database.sql` 仅允许单次审批建库。`database.sqlserver-preview` 独立审批，适用于下述预览服务。

HTTP 受理与业务执行分开判断。CLI 从服务端 `receipt` 提取安全字段，旧版从 `request` 判断。仅 `completed` 报执行成功。待批和执行中继续按编号查询，回执不明时查本人记录，勿重放。若等待期间记录 `gateway_empty_400`，CLI 只在原期限内续查同一编号。单次查询或申请遇到该信号返回 `response_unknown`，仍须在原站点用原凭据核对。详细恢复动作见[授权运维与审批回执](../SKILL.md#授权运维与审批回执)。机器无审批权限。

### SQL Server 网页临时只读

在目标项目的分支页打开「数据库」。按分支和资源名核对实例，点击「网页临时只读」，选库后可开启 5、15 或 30 分钟的查看权限。选择表后可以查看 10、25 或 50 行样本，并在已返回的行里筛选。结束访问、授权失效或服务重启后需重新开启。离开面板会请求结束，网络异常时由服务端按原期限收回。

- 此入口仅限登录的个人账号，在原站访问由主控托管的 SQL Server。系统管理员可选该项目实例中在线的业务库。项目成员需有个人项目授权和当前预览分支有效的已授权预览记录，仅可查询已批准的表。主分支和生产相关资源仅限系统管理员。Git 项目的成员查表时，CDS 会读取仓库远端的默认分支。无法核实时暂停成员查询，仍可结束访问。网页查表不要求外部连接权限。记录到期、未完成迁移授权或实例变更时不会自动扩大权限。
- 共享实例可能有多个业务库。核对目标库后再查看。仅支持由英文字母或下划线开头、含英文数字下划线的库名。结果仅预览前 50 个受支持的普通列，每格最多 256 个字符。空表、无权访问和当前无表是不同结果。
- 不支持任意 T-SQL、写入、导出完整数据或 SQL Server 原生客户端通行证。网页访问不依赖公网直连，不会生成登录凭据。不要用项目密钥替代个人登录，也不要将查表需求转交建库审批。

### SQL Server 预览库维护

从原仓库运行 `cdscli db preview-data inspect`。默认识别项目、分支和已绑定的预览库。若有多项，智能体用 `--project`、`--branch`、`--profile` 消除歧义。项目 Key 核对结构无需审批。若环境里另有全站 Key，先核实目标站点和工作区绑定，使用 `cdscli --workspace-credential db preview-data inspect`。同一个全局选项适用于 `db status`、`db wait`、`operator capabilities` 和 `operator mine`。项目不符或本机缺少连接时停止，勿借用他人项目凭据、Cookie 或全站权限。

| 当前需要 | 命令（接在 `db preview-data` 后） | 审核人核对 | 完成凭证 |
| --- | --- | --- | --- |
| 中文兼容性 | `inspect --column dbo.Activity.Name` | 不发申请。列可重复，最多 16 个。只读系统目录，不读业务行 | `inspection` 含库默认排序、列类型、最大字节数、排序规则、代码页及可安全显示的中文默认值 |
| 已过期且仍在 verify 的失败单 | `close --failed-run <原失败部署 ID>` | 原备份、未完成事务、旧版结果、原样本、业务读权。仅按失败收尾 | `sqlserver_failed_closed` 且 `closedFailed=true`，回查 `failedUpgrade` |
| 单独追加业务查询权 | `reads --table dbo.Prize` | 已有读表保留。新增表逐项核对，合计最多 16 张。持续生效，不增加网页查表范围和期限 | `sqlserver_reads` 和新增数，回查实际读表和绑定记录一致 |
| 独立样本 | `examples --table dbo.Activity --table dbo.Prize --expected-rows 12` | 仅当前运行提交的工具，逐表 SELECT、INSERT，1 至 16 张，预计追加 1 至 1000 行 | `sqlserver_examples`，实际增量和 `revoked=true`。仍要核对原数据、中文和业务接口 |
| 上次任务中断、撤权回执不明 | `retire` | 先对照原回执和样本。任务开始满 5 分钟后，仅回收原单记录的临时身份 | `sqlserver_example_retired` 和 `revoked=true`。不证明写入成功，不重放同一提交 |

**按用户委托决定停在哪里**

- 只要求核查时，报告证据、缺口和本次未提交。文档中的例句、审批按钮、`requestable=true` 或构建 PR 合并都不能扩大委托。
- 已委托具体变更时，智能体查原请求、部署和项目版本，核对目标后直接向 CDS 申请，不在聊天重复索要同意。每种变更由系统管理员在 CDS 批准本次。只委托一项就做到该项验证结束。
- 同时委托多项时，每步成功后再次 `inspect`。失败收尾后核实原单和读权，合并申请全部缺失表的 SELECT。独立工具构建可并行推进，只有导入依赖工具。核实构建提交、镜像和实际授权后才申请导入。不要通过空迁移、任意命令、重置登录或建库绕行。

**提交和续查**

1. 用原连接查 `operator mine` 和已有编号。对选定操作先不加 `--submit` 预演。`approval.state` 只说明本次调用。`read_only` 表示检查，`not_required` 表示读权已齐，`preview_only` 表示尚未提交。若 `requestable=false`，先核实站点和本人的项目连接。操作目录缺项也可能是当前身份受限。
2. 确认没有在途单且无未明结果，已受托并具备申请权限时，智能体在原命令补齐 `--purpose "用途、证据和影响"` 并追加 `--expect-plan <approval.planId> --submit --wait 60`。预演标识由 CLI 自动生成，只用于比对站点、目标、结构和变更范围。发现变化时未提交，重新核实。旧版没有该字段时，核对 `operation`、`proposed` 和 `requestable` 后省略 `--expect-plan`。提交时服务端仍会校验备份或工具镜像。
3. 收到 `pending` 或 `approved` 仅代表待审或执行中。用原连接和 `db status <编号>` 或 `db wait <编号>` 追踪。超时、断线或缺编号时先查原单，状态不明核实执行证据，勿重发。拒绝后停止。仅当上表所列凭证和实际结果一致时继续。

**核验要点**

1. 核对上表中的完成凭证。提交后使用同一项目连接，使用过 `--workspace-credential` 时续查也保留它。
2. 收尾只接受原部署确实失败且交付窗口已结束的记录。CDS 核对原库身份、备份出处及校验和、无迁移会话和未结束的写事务，核对原有 EF 历史、表列和直接 SELECT 基线，重新轮换迁移密码。不会恢复备份或把部署改成成功。结构相同不能证明业务行没变，审批人应先确认原样本和写入结果。缺证据就保留旧单。
3. `defaultKind=question-mark` 表示发现问号，`undisclosed` 表示表达式或文本未展示。nchar、nvarchar 用 Unicode，即使排序规则关联 1252 也以实际类型为准。varchar 的 1252 无法无损保存中文。还要核对长度、客户端参数和回读。发现异常先停止导入，改结构另走评审。
4. 独立工具必须与当前服务镜像 `仓库:sha-<40位提交>` 同仓库、同提交。工具用 `仓库:preview-data-<40位提交>`，镜像声明 `org.opencontainers.image.revision` 为完整提交，入口为 `["dotnet","项目名.PreviewData.dll"]`，不声明卷。有可用的 `/bin/sh`，支持非 root、只读文件系统和临时目录。预置审核过的非敏感合成分表配置，禁止内置凭据。若应用使用 CNB，由项目 CI 推送工具到原仓库，智能体从构建结果读出推送摘要，附 `--tool-digest sha256:<64位小写十六进制> --tool-dll 项目名.PreviewData.dll`。只使用推送返回的仓库摘要。系统管理员核对后，CDS 通过项目仓库权限拉取固定标签，核验摘要、提交和入口后才签发临时身份。无法核实时不会换用缓存。其他镜像仓库只支持主控上已准备的同版本工具。禁止给用户转发 Docker 登录信息或索要 SSH。
5. 仅运行 `dotnet 项目名.PreviewData.dll examples`。CDS 连接独立内部网络，向独立进程注入 `PreviewData__ConnectionString`、`PreviewData__Server` 和原分支归属。API 的迁移和种子开关保持关闭。工具应在同一事务核对归属、原样本、冲突、中文回读并提交，返回零和一行 `Goose AssemblyVersion=主.次.修订.构建 examples 已提交`。任务结束或失败均回收独立账号，核对用户、登录和会话。工具限时最多 75 秒，数据库容器另安排一次延后回收。回执缺失或数量不一致时保留待核实，禁止盲目重试。撤权不回滚已提交的数据。
6. 业务 API 通过 `reads` 仅获得指定表的查询权。当前没有给业务登录临时开放 INSERT、UPDATE、DELETE 的正式入口。不要拿样本账号给 API 用，也不要给用户制造一张无法执行的审批。后续正向写入要另行落实可清理样本、单项动作、时限和撤权证明。

### SQL Server 原库增量升级

用户说「升级当前分支的数据库」时，从原项目使用 `db upgrade-plan`。不索要密码、接入包或内部 ID。仅咨询、核实表结构和排障时停在只读步骤。

1. 运行 `db upgrade-plan`，自动匹配当前项目、Git 分支和已配置的迁移目标。多个候选服务时核对 `--profile`。目标项目凭据或系统管理员可通过 `GET /api/branches/:id/resources/:resourceId/data/sqlserver-schema?profile=…&database=…` 检查已签名的库绑定、数据库标识、归属、账号映射、EF 历史、dbo 表列及直接对象读权。只返回结构和核验信息，不读取业务行。错误时先核实归属，不推断空库，也不改用初始化。
2. 由 Agent 核对应用启动入口、实际业务连接和部署提交，选择该上下文的 EF 迁移目录和全部结构基线。基线 JSON 使用 `Schema` 为 `dbo`、`Tables[].Name` 和 `Tables[].Columns[].Name`。CLI 通过 Git 读取部署提交中的文件，按数字时间戳排序迁移文件，排除设计器和模型快照。任一来源不明确时停止。只加业务实际需要查询的表，保留原授权，总计最多 16 张。不要将所有迁移表自动授给业务账号。
3. 重跑 `db upgrade-plan --migrations <目录> --baseline <文件> --read-table dbo.Prize`，多份基线或多张表可重复相应参数。核对待执行迁移、原样本、读权变化和可用备份空间。仅支持可识别的普通 dbo 表、ASCII 标识符和追加式结构。还需人工或代码评审核实类型、约束、数据变换和其他消费者。历史相同且结构与读权匹配时报告新增 0 条，不重提。
4. 明确要求升级且条件满足时，在同一命令追加 `--submit --wait 60`。只提交一次 `database.sqlserver-upgrade`，由系统管理员在信息中心确认本次升级。超时按原编号 `db wait`。回执中的 `sqlserver_upgrade` 和 `prepared=true` 只表示已获准交付。此时尚未改库。
5. 获准部署后，在 24 小时内只对指定分支服务打开 `DatabaseMigration__Enabled`，保持 `DatabaseMigration__SeedEnabled=false`，按指定提交部署。CDS 在实例数据目录创建唯一的 COPY_ONLY 备份并执行 RESTORE VERIFYONLY，随后轮换迁移登录、交付一次连接。备份名在活动记录中。备份与实例同盘，须另核对卷持久性和恢复策略。校验不等于恢复演练。禁止自动覆盖、删除备份或重放不明结果。
6. 应用执行 EF 后，CDS 在授予业务表查询权的事务中核对整组 EF 历史、表名及列名。完成后轮换迁移登录并关闭该交付窗口。部署结束恢复迁移开关为 false。原命令去掉 `--submit` 后复核，核对历史、列数、读权和真实样本。若显示 `verify`，先查部署、备份名和实际库状态，未确认前勿重试。网页个人读权依赖项目授权和表授权，新批准的读权自迁移通过起有效 7 天，原记录不自动续期。

一个服务可以按实例和库名分别保存绑定，每次启动只向当前配置的目标库注入迁移参数。另一个 EF 上下文必须具备自己的应用执行入口、业务配置和已隔离的目标库。不可把不同库的历史混在一份清单中。

### SQL Server 预览库初始化

本入口面向使用 Apollo 业务配置、Redis 迁移锁和 EF Core 的 CdsPreview 服务。普通服务类型也可能是受管 SQL Server。控制面核对官方镜像、运行容器、项目及分支。数据面板的通用 SQL 浏览、任意脚本导入与本入口分开。

用户只需说明“帮我初始化当前分支的预览库”。先核实使用 SQL Server，复用原项目绑定。仅咨询、排查或查看方案时止于只读检查，不提交申请。

- Agent 运行 `cdscli db preview-plan`，默认匹配当前 Git 分支。用户已指定其他目标时，从当前项目查得实际 ID 后按需传 `--branch`、`--profile`。没有默认项目时用已核实的 `--project`。无需专用接入包，不让用户在模板之间做选择。
- 检查覆盖当前项目的生效配置，包括休眠分支。遇到共享就先报告实际影响，例如“旧分支仍在使用这套配置。为了避免它连到新库，已暂停初始化，两个分支都没改。” 若没有隔离授权且需要用户决定，只问“要给当前分支单独配一套，保留旧分支原样吗？” 说明实际资源成本。已有隔离授权时直接在授权范围内办理。不要申请数据库写权限来处理配置问题。
- `draft` 只表示已整理资料。由 Agent 用 `args` 起草，按 `unresolved` 从项目配置、建库回执、启动校验、迁移代码和业务查询补齐。不要把缺项列表或权限代码抛给用户。核对 Redis 实际绑定、业务登录名、归属属性和最小只读表清单。缺少证据时不猜测，不照抄示例，不默认授予所有迁移表的权限。把无法自行查清且影响本次操作的业务选择一次问清。
- 仅在准备提交时处理缺少的权限。`requestable=false` 时先核实是否已在原项目工作区使用正确凭据。有待批申请就跟踪原编号。确实缺少项目授权时，按[原项目接入流程](auth.md)说明需谁批准、对应哪个项目和本次用途，不要求粘贴密钥或授予管理员权限。申请初始化与申请项目访问是两件事。
- 用户已要求初始化、范围明确并完成以下核对时，由 Agent 将核实过的参数对象写入本地私有临时文件，提交一次并跟踪。用户和系统管理员只需了解实际影响，例如“给当前分支的空库建立迁移和查询账号。迁移完成后，查询账号只读指定的两张表。这一步不会启动迁移。” 按实际库名、建库方式与表数表述，不承诺部署或迁移已完成。

初始化和迁移部署仅支持主控本机。分支归属远端执行器时不能申请。审批后若迁移部署被调度至远端，CDS 会在交接前拒绝，请选择主控本机重新部署同一提交。不要向执行器手动转交连接配置。

1. 项目方核对分支独占配置与目标库、备份、所有消费者和休眠分支的唤醒路径，确认 Apollo 中的业务主从、登录和数据库与申请一致。共享时先隔离。CDS 检查其他分支生效环境中的配置服务地址和显式数据库绑定，无法发现外部消费者或代读 Apollo 的业务路由。
2. 项目方准备本机已有 `:sha-<完整提交>` 镜像的服务，使用镜像默认启动命令。两项 .NET 环境为 `CdsPreview`，`current_env=cds`，`CDS_PROJECT_ID`、`CDS_BRANCH`、`CDS_SQL_RESOURCE` 对应项目、分支 ID 和资源 ID。`DatabaseMigration__Server` 为资源 ID 去掉 `infra:` 后加 `,1433`，`DatabaseMigration__TargetDatabase` 为库名，`DatabaseMigration__Enabled` 和 `DatabaseMigration__SeedEnabled` 均为 `false`。`apollo__MetaServer` 或 `apollo:MetaServer` 指向该项目的配置服务。服务现有 `DB_PASSWORD` 须满足 SQL Server 口令策略且为 8 至 128 个可打印 ASCII 字符。Redis 使用项目内 6379 端口与逻辑库 0。
3. 项目 Agent 确认 `database.sqlserver-preview` 的 `requestable=true`。已有草稿记录了该值，换凭据后用 `operator capabilities` 复核。仅通过 `operator request database.sqlserver-preview --args-file preview.json --wait 60` 提交一次。系统管理员复核提交、空库、业务登录、归属、服务与表清单后只批准本次。`existing` 要求现有独占空库，`create` 要求库不存在。登录已存在、有用户对象、其他会话或库级扩展属性时停止，禁止自动清库、重置登录或重复建库。

```json
{
  "projectId": "example", "branchId": "example-feature", "profileId": "api",
  "resourceId": "infra:preview-sql", "configResourceId": "infra:preview-config",
  "redisResourceId": "infra:preview-redis", "database": "example_preview",
  "mode": "existing", "login": "example_reader", "ownerProperty": "ExamplePreviewOwner",
  "readTables": ["dbo.Activity", "dbo.ActivityExtend"]
}
```

4. 用 `db wait <原编号> --timeout 60` 查询。`completed` 且 `verification.prepared=true` 证明账号与归属已准备。业务登录此时无业务表权限。迁移登录仅在目标库获得建表、查看定义、修改 dbo 架构、引用、查询和插入权限。库级属性值为 `项目ID|分支ID|资源ID`。结果未知先核实数据库、账号及记录，建库与写入本地记录无法跨系统回滚。待批有误请系统管理员拒绝原编号。
5. 经部署授权后，在 24 小时内只对目标分支服务切换迁移开关，按需要启用合成样本。部署同一提交，CDS 校验原容器、库 GUID、登录 SID、归属、配置及镜像 ID 后，在运行时注入 `DatabaseMigration__Owner`、`DatabaseMigration__ConnectionString` 和 `DatabaseMigration__Redis`。私有绑定保存在主控数据目录 `sqlserver-preview/`，需按敏感数据保护。部署后最多等 60 秒，核对 `dbo.__EFMigrationsHistory` 和指定表后授予业务账号对象级 `SELECT`。未确认时检查迁移日志、历史与实际权限。
6. 项目方验证首次迁移、同提交幂等重部署、重启及业务接口。管理员复核实际权限和样本数量。关闭两个开关并重新部署以移除运行时凭据，管理员收回临时迁移权限和登录。24 小时只限制再次注入，已运行的容器和现有 SQL 登录不会在到期时自动失效。更换镜像、数据库或配置后需重新核实绑定，禁止重放初始化。

## 环境变量（scope 感知）

| 方法 | 路径 | 行为 | CLI 等价 |
|------|------|------|----------|
| GET | `/api/env?scope=_global` | 只返回全局桶 | `cdscli env get` |
| GET | `/api/env?scope=<projectId>` | 只返回该项目桶（不合并）| `cdscli env get --scope <projectId>` |
| GET | `/api/env?scope=_all` | 返回整颗 `{_global, <proj1>, <proj2>, ...}` | `cdscli env get --scope _all` |
| PUT | `/api/env?scope=<scope>` | 整体替换该 scope | — |
| PUT | `/api/env/:key?scope=<scope>` | 单键 upsert | `cdscli env set KEY=VALUE [--scope]` 或 `cdscli env set --key K --value V`（value 含 `=` 时优先后者） |
| DELETE | `/api/env/:key?scope=<scope>` | 单键删除 | — |

## Agent Key

| 方法 | 路径 | 认证要求 |
|------|------|----------|
| POST | `/api/projects/:id/agent-keys` | bootstrap 或 cookie |
| GET | `/api/projects/:id/agent-keys` | bootstrap / cookie / 同项目 cdsp |
| DELETE | `/api/projects/:id/agent-keys/:keyId` | 同上 |
| POST | `/api/global-agent-keys` | bootstrap / cookie（项目 key 403）|
| GET | `/api/global-agent-keys` | 任意已认证 |
| DELETE | `/api/global-agent-keys/:keyId` | 非项目 key |

## 自更新

| 方法 | 路径 | 用途 |
|------|------|------|
| GET | `/api/self-branches` | 当前分支 + commitHash + 可切换分支 |
| POST | `/api/self-update` | 切分支 + tsc 预检 + 重启（SSE）|
| POST | `/api/self-update-dry-run` | 只跑预检不重启 |

body: `{"branch": "claude/xxx"}`（可选，不传则当前分支 pull）。

## 维护

| 方法 | 路径 | 用途 |
|------|------|------|
| POST | `/api/cleanup?project=<id>` | 清该项目（或全部）非默认分支容器 |
| POST | `/api/cleanup-orphans?project=<id>` | 清孤儿容器 |
| POST | `/api/prune-stale-branches?project=<id>` | 清远端已删分支 |
| POST | `/api/factory-reset?project=<id>` | 重置（项目 or 全局）|

## 认证 Header 一览

| Header | 取值 | 适用场景 |
|--------|------|----------|
| `X-AI-Access-Key: <bootstrap>` | `process.env.AI_ACCESS_KEY` | 静态密钥（方式 A）|
| `X-AI-Access-Key: cdsg_<suffix>` | Global Agent Key | 跨项目 bootstrap-equivalent |
| `X-AI-Access-Key: cdsp_<slug>_<suffix>` | Project Agent Key | 绑定单项目 |
| `X-CDS-AI-Token: <token>` | 配对成功后返回 | 动态配对（方式 B）24h 有效 |
| `Cookie: cds_token=xxx` | 浏览器登录后 | 兜底，不推荐 AI 用 |

详细认证决策树见 [auth.md](auth.md)。

## Agent 能力边界

本文件不是“所有 REST 都允许 Agent 直接调用”的白名单。Web 能力注册表会把接口模块分为：

- `direct`：可以按项目作用域和风险合同直接使用。
- `guided`：Agent 只能先做只读预检，写操作需要页面明确批准。
- `protocol-only`：OAuth、Webhook、Bridge、Peer 等专用协议，不包装成普通命令。
- `internal-only`：Executor、调度节点等内部控制面，不向项目 Agent 暴露。

CLI 未封装的能力不得编造命令。需要 fallback 时先确认认证类型、项目作用域、风险等级、
是否仅人类可操作以及验证与回滚方式；无法确认就停在只读状态。

## 通知实例身份

现有通道的故障入口可用 `cdscli monitor incident-page --file` 更新。私有文件提供 channelId 与 incidentPageUrl；CLI 先读当前通道，再使用已有管理员 PUT 接口保留其他配置，地址限 HTTPS 且不得含登录凭据。

管理员使用 `cdscli monitor identity` 读取，或 `--file` 从私有 JSON 文件更新。对应 `GET/PUT /api/cds-system/alarm-identity`，使用与通知通道相同的系统管理员权限；项目 Key 不可读写。配置含当前 instance 与可选 targets，名称与环境必填，自身稳定 ID 由服务端生成且改名不变。真实配置不得作为文档示例提交。


## 主备实例目录

`GET /api/instance-catalog`：通过现有 CDS 鉴权后读取仓库根目录 `cds-instances.json`，只返回
`version` 与实例的 `id/name/role/url`。无配置返回空列表，无效配置返回 503，响应禁止缓存。
CLI：`instance sync` 同步目录，`instance list` 离线发现；网页与 CLI 使用相同目录格式。
CLI 优先读取项目根目录；没有时回退技能包 `reference/instance-catalog.json` 的公开快照，
快照由仓库根目录生成且 CI 对拍。它不包含凭据，不检查站点健康，也不要求当前服务支持目录 API。

`instance recommend` 只读查询当前 `GET /api/host-stats`，返回 `state=normal|high|unknown`、
CPU 数值、阈值 80%、HTTP 状态和备用列表。备用 `authorization` 是本地授权存在性
（`required|stored-not-verified|shared-cluster`），不代表健康或授权有效；命令不会访问备用或改变选择。
已验证的集群成员按登记的身份和项目绑定复用统一授权，未核实的地址不得转发 Key 或复用 ID。
`advisoryOnly=true` 和 `requiresSiteChoice=false` 表示负载建议本身不要求选站，不阻塞 Git 推送或 CI，也不授予写权限。仅沿用目标明确且获授权的实例，实际资源准入与正式发布门禁独立判断。
常用部署命令的高负载提示额外出现在顶层 `notices`，正常结果不增加该字段，也不改变原命令退出码。
负载查询成功、非成功响应、网络失败和解析异常均在本地 `.cds/instance-load-checks/` 留下
trace、来源、状态、响应类型/哈希及有限 CPU 数值；不保存原始正文、密钥或错误文本。

不返回或复用任何实例 Key，不进行远端探测或写请求转发。
