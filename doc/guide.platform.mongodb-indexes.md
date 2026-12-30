# MongoDB 索引维护 · 指南

> **版本**：v2.4 | **日期**：2026-12-05 | **状态**：已落地

**一句话**：本平台禁止程序启动时自动建索引：索引登记在仓库可执行清单里，由人在 CDS「MongoDB 待建索引」看清单点确定、CDS 代为执行；CDS 管不到的库仍用 mongosh 手动跑。
**谁该读**：负责数据库维护的人；新加了集合或查询、需要配套索引的后端工程师。
**读完能做什么**：按可执行清单手动建好索引，验证是否生效，必要时回滚。

---

PRD API 禁止在应用启动时自动创建 MongoDB 索引。应用库与 LLMGW 独立数据库的索引都由 DBA 使用仓库内的可执行清单手动维护，文档不再复制一千余行 DDL。

## 1. 事实源

| 内容 | 位置 | 职责 |
|---|---|---|
| 可执行 DBA 索引清单 | `scripts/mongodb-indexes.js` | 应用库索引的执行入口 |
| Model 与集合定义 | `prd-api/src/PrdAgent.Infrastructure/Database/MongoDbContext.cs` | 集合名称和查询模型 |
| 历史索引构造参考 | 同文件的 `CreateIndexes()` | 只供对照，不在启动时调用 |
| 禁止自动建索引规则 | `.claude/rules/no-auto-index.md` | 约束 PRD API 应用库 |

新增或修改查询时，应先更新可执行清单，再在设计或债务文档中引用集合名和索引名；不要把完整 DDL 再粘回文档。

海鲜市场用 `marketplace_skill_project_usages.idx_marketplace_skill_projects_recent` 统计各技能的登记项目数，并按最近获取时间列出项目。固定主键保证同一技能和同名项目只计一次，查询索引随 DBA 清单维护。

MAP 启用 CDS 登录前，在试点应用库建立 `cds_sso_sessions` 的 `ttl_cds_sso_sessions_expires_at`。该索引清理过期的委托会话，应用每次鉴权仍实时核对有效期。

OpenDesign 直连 LLMGW 使用的 `llmgw_runtime_grants` 需要三条人工维护索引：授权哈希唯一索引、
过期时间 TTL 索引，以及租户与任务联合索引。它们只在网关库生效；首次初始化空网关库时，
DBA 必须按脚本说明设置 `PRD_GATEWAY_DB=1` 后执行清单。API 和 LLMGW 启动过程都不会创建这些索引。

网关最低消费保护的三条辅助索引也只在网关库由 DBA 按上述清单手工维护：
`llmgw_consumption_rate_windows.ttl_llmgw_consumption_windows` 清理过期窗口，
`llmgw_consumption_rate_windows.idx_llmgw_consumption_baseline_scope_window` 加速同范围历史基线查询，
`llmgw_consumption_alerts.idx_llmgw_consumption_alerts_tenant_status_created` 服务告警列表。
请求路径不创建或修改索引；计数与告警的确定性 `_id` 及 MongoDB 内建唯一索引继续保证幂等。

网页托管的删除清理新增两项人工维护索引：`hosted_sites` 的
`idx_hosted_sites_asset_cleanup_due`（只收还欠着待删对象的站点）与 `hosted_site_deletion_tasks` 的
`idx_hosted_site_deletion_due`。两者都服务于按分钟轮询的清理任务——没有它们，每一轮空扫都是
整表扫描加排序。同样只通过 DBA 清单创建。执行与验证步骤见 3.1 节。

网页生成「我的风格」新增一项人工维护索引：`personal_design_styles` 的
`idx_personal_design_styles_owner_updated`。风格画廊按归属人列出自己的风格、新建前按归属人计数，
两条读法都以 `OwnerUserId` 为前导；集合很小（每人最多 20 套），缺索引只会让打开风格画廊变慢，
不影响正确性。同样只通过 DBA 清单创建。

## 2. 执行

### 2.0 默认方式：在 CDS 点确定

1. 打开 CDS 分支详情的配置检查器，找到「MongoDB 待建索引」，点「检查」。CDS 用该分支 api 服务自己的库名和凭据，进 Mongo 基础设施容器对照仓库里的可执行索引清单比对，只读。
2. 清单逐条列出：集合、索引名与键、文档数、是不是唯一索引、唯一索引有没有重复数据、预计影响（百万级以上的大表会提示建索引期间占用 IO / CPU）。
3. 被拦下的不能直接建：唯一索引有重复数据（会给出重复样本与清理方向）、查重失败、库里已有同名不同定义或同键不同名的索引（属于旧索引迁移，按下文人工处理）。
4. 点「建这 N 条索引」并确定。CDS 先重新检查一次，只建仍缺失且未被拦下的项，后台逐条执行，面板显示进度；每条失败给出原因。结束后自动再检查，清单当场变化。
5. 每次执行写入审计（谁确认、建了哪些、各自结果），在同一面板的「执行记录」里可查。发布中心若发现某分支最近一次检查仍有待建索引，会给出提醒，但不拦发布。

CDS 这条路径刻意不进部署链路：2026-09-15 曾把清单做成 compose 一次性容器并让 api 等它成功退出，结果 CDS 把它当应用服务等端口、索引冲突直接拖住 api 启动，因此撤掉并加了守卫。现在的执行只在人点确定时发生，失败不影响任何服务。

CDS 只执行清单里的 `createIndex`。清单中的数据修补（`updateMany`）与旧索引迁移（`collMod`、`dropIndex` 后重建）不会被 CDS 代为执行，面板会列出有哪几类；需要时按下面的 mongosh 方式在维护窗口整份执行。网关独立库、CDS 管不到的正式库同样走下面的方式。

#### 请求日志巡检

`ApiRequestLogWatchdog` 会定时检查未结束的请求。多个 API 副本共用库时会重复检查同一集合。优先核对 `apirequestlogs.idx_api_request_logs_running_deadline`，它只收录状态为 `running` 的请求，不修改日志或保留期。

1. 在配置检查器核对目标库、共享该库的预览和正式实例、备份与可用空间。百万级集合首次建索引需要扫描集合，在业务低峰只勾选这一项。遇到同名或选项冲突先核对定义。
2. 建好后用相同的状态、结束时间和开始时间条件执行只读查询计划检查，确认命中该索引，并核对检查文档数、巡检耗时和写入延迟。查询计划改善后，已经进入引擎缓存的页仍可能保留。
3. 若性能退化，由 DBA 复核是否需临时隐藏这一条新增索引。保留原索引、原始日志和执行记录。按编号查找和最近请求列表使用各自的索引，独立验证。

### 2.1 mongosh 整份执行

多上游语音新增 `speech_runs` 的队列、租约、额度补偿和个人历史索引，以及 `speech_presets`
的个人环境索引，索引名分别以 `idx_speech_runs_`、`idx_speech_presets_` 开头。
配置与额度账本通过固定主键访问，幂等任务也复用唯一主键，不需要额外唯一索引。
这些索引只通过 DBA 清单维护，语音 Worker 不会在启动时建索引。

确认目标连接串和数据库名称后，由 DBA 在维护窗口执行：

```bash
mongosh "<connection-uri>/<database>" scripts/mongodb-indexes.js
```

执行前必须：

- 备份目标数据库并确认当前连接的环境。
- 审查新增或收紧的唯一索引是否存在重复数据。
- 评估大集合在线建索引的资源影响。
- 检查脚本中的迁移目标，确认 `collMod` 和已知旧索引重建均在本次维护范围内。
- 为旧索引重建预留维护窗口；重建期间对应查询可能暂时没有该索引。

该脚本包含以下三类操作：

| 操作 | 触发条件 | 行为 |
|---|---|---|
| `createIndex` | 新库或索引不存在 | 幂等创建目录中的索引 |
| `collMod` | 同名、同键、同 partial filter 的历史索引尚未启用唯一约束 | 先设置 `prepareUnique`，检查重复组后原地转换为唯一索引 |
| `dropIndex` 后重建 | 索引命中脚本内明确登记的旧定义 | 先按新定义检查重复组，再短暂删除旧索引并重建；重建失败时尝试恢复旧定义 |

`dropIndex` 不用于通用清理，只允许处理脚本内登记的已知旧定义。迁移失败会集中记录，脚本继续应用无关索引后以非零状态退出。生产连接串不得写入仓库、终端共享记录或文档。

## 3. 验证

对本次涉及的集合执行 `getIndexes()`，核对：

- 索引名称和键顺序。
- `unique`、TTL 和 partial filter 等选项。
- 查询计划是否命中新索引。
- 应用错误率和写入延迟是否异常。

唯一索引创建失败时，先定位重复数据并给出迁移方案，不能通过去掉唯一约束掩盖问题。

若错误信息包含 `duplicate groups must be cleaned`：

1. 记录错误中的集合、索引名和重复键样本。
2. 核对业务主记录，制定合并、归档或删除重复数据的方案。
3. 清理后重新执行完整脚本，不要只手工补建失败索引。
4. 再次执行 `getIndexes()`；同定义收紧失败的索引可能处于 `prepareUnique` 状态，这是阻止新增重复数据的保护状态。

### 米多星球登录绑定

在启用空手机号登录前，确认星球用户 ID 在同一服务和应用内唯一、稳定且不会被重新分配。核对用户表的两个部分唯一索引 `uniq_users_miduo_user_id` 和 `uniq_users_miduo_bound_mobile`。前者限制同一个星球身份只能对应一个 MAP 账号，后者防止并发注册把同一手机号绑定给不同身份。只有已绑定星球 ID 的记录受约束。应用账号需要能读取索引清单。

任一索引缺失或无权读取时，正常手机号登录仍可用，系统暂停新增绑定、拒绝空手机号登录并通知管理员。索引就绪后，存量用户须用正常手机号登录一次。换绑手机号会撤销原星球 ID，禁止从旧日志补绑。按告警中的请求追踪号查系统日志，确认上游字段状态、绑定判定和通知结果。

## 3.1 给 DBA 的待执行项：网页托管清理索引（2026-09-24）

**要做什么**：确认目标库上有下面两条索引，没有就跑一次可执行清单补上。

| 集合 | 索引名 | 服务的查询 |
|---|---|---|
| `hosted_sites` | `idx_hosted_sites_asset_cleanup_due` | 认领「还欠着待删对象、到点了、租约已过期」的站点，按下次尝试时间从早到晚取一条。带 partial filter，只收 `PendingAssetCleanupKeys` 非空的站点 |
| `hosted_site_deletion_tasks` | `idx_hosted_site_deletion_due` | 认领「到点了、租约已过期」的删除任务，按下次尝试时间从早到晚取一条 |

**为什么要建**：API 里的后台任务 `HostedSiteDeletionCleanupService` 每分钟跑一轮，每轮最多认领 20 次，
每次各向这两个集合发一条「按条件找一条并加租约」的请求。缺了索引，这两条请求每次都是整表扫描
再在内存里排序——哪怕根本没有待清理的东西，空扫也照样付全表的代价。站点与删除任务越多，
数据库每分钟被拖一次的程度越重。它不报错、不变红，只会表现为数据库负载与慢查询。

**怎么知道缺没缺**：API 启动后会查一次（只查不建），缺了在日志里写一条 Warning，开头就是后果，
例如「缺少 MongoDB 索引 idx_hosted_site_deletion_due（集合 hosted_site_deletion_tasks），于是：网页托管删除清理每分钟一轮……」。
同一份结论也挂在 `GET /health/ready` 的 `missingIndexes` / `unverifiedIndexes` / `indexesCheckedAt`
三个字段上，只读附带，**不影响**就绪判定。另外 `GET /api/healthz/deep` 每次被探测都会现查一次，
缺失数挂在 `mongo.required-indexes` 这条检查上并声明了 `cds:monitor`，CDS 的常设探针（2 小时一轮，连败 3 次即 6 小时内告警）
会在缺失时响铃；它现查的同时刷新 `/health/ready` 的快照，所以补建后不必重启。
这次启动巡检同时覆盖三条唯一索引（`hosted_site_revisions.uniq_hosted_site_revision_rollback_idempotency`、
`infra_agent_sessions.uniq_infra_agent_sessions_prewarm_key`、`activity_logs.uniq_activity_logs_deduplication_key`），
它们缺席时是并发重复写入而不是变慢；补建方式与本节相同。巡检清单与脚本的名字一致性有 xUnit 守卫。

### 执行

按第 2 节的前置检查做完（备份、确认环境、评估在线建索引的影响），整份执行：

```bash
mongosh "<connection-uri>/<database>" scripts/mongodb-indexes.js
```

脚本不支持只跑其中几条，而且也不需要：它是幂等的，已存在的同名同定义索引不会重建。
但整份执行会同时处理脚本里登记的其它迁移（见第 2 节「三类操作」表），维护窗口按整份脚本的范围评估，
不要只按这两条估。

### 验证

**第一步，核对名称、键与 partial filter**（把连接串换成目标库）：

```bash
mongosh "<connection-uri>/<database>" --quiet --eval 'printjson(db.hosted_sites.getIndexes().filter(i => i.name === "idx_hosted_sites_asset_cleanup_due"))'
mongosh "<connection-uri>/<database>" --quiet --eval 'printjson(db.hosted_site_deletion_tasks.getIndexes().filter(i => i.name === "idx_hosted_site_deletion_due"))'
```

| 索引 | 键（依次） | partial filter |
|---|---|---|
| `idx_hosted_sites_asset_cleanup_due` | `AssetCleanupNextAttemptAt` 升序、`AssetCleanupLeaseExpiresAt` 升序 | `PendingAssetCleanupKeys.0` 存在 |
| `idx_hosted_site_deletion_due` | `NextAttemptAt` 升序、`LeaseExpiresAt` 升序 | 无 |

定义以脚本为准，这张表只是核对口径；两边对不上时以脚本为准，并回来改表。

**第二步，确认清理查询命中索引**。下面两条照搬后台任务的真实条件与排序（每次找一条、按下次尝试时间升序）：

| 集合 | 条件（同时满足） | 排序 |
|---|---|---|
| `hosted_sites` | `PendingAssetCleanupKeys.0` 存在；租约到期时间为空或已过；下次尝试时间为空或已到 | 下次尝试时间升序 |
| `hosted_site_deletion_tasks` | 租约到期时间为空或已过；下次尝试时间已到 | 下次尝试时间升序 |

```bash
mongosh "<connection-uri>/<database>" --quiet --eval 'const now = new Date(); printjson(db.hosted_sites.find({"PendingAssetCleanupKeys.0": {$exists: true}, $and: [{$or: [{AssetCleanupLeaseExpiresAt: null}, {AssetCleanupLeaseExpiresAt: {$lte: now}}]}, {$or: [{AssetCleanupNextAttemptAt: null}, {AssetCleanupNextAttemptAt: {$lte: now}}]}]}).sort({AssetCleanupNextAttemptAt: 1}).limit(1).explain("executionStats"))'
mongosh "<connection-uri>/<database>" --quiet --eval 'const now = new Date(); printjson(db.hosted_site_deletion_tasks.find({$or: [{LeaseExpiresAt: null}, {LeaseExpiresAt: {$lte: now}}], NextAttemptAt: {$lte: now}}).sort({NextAttemptAt: 1}).limit(1).explain("executionStats"))'
```

判定：`queryPlanner.winningPlan` 里出现 `IXSCAN` 且 `indexName` 是对应索引，没有 `COLLSCAN`，也没有单独的内存排序 `SORT` 阶段；
`executionStats.totalDocsExamined` 远小于集合总文档数。第一条的条件里必须带着 `PendingAssetCleanupKeys.0` 存在这一项，
partial 索引才会被选中——后台任务的真实查询带着它，照搬即可，不要删。

**第三步，打一次 `GET /api/healthz/deep`**，确认 `mongo.required-indexes` 的 `observedValue` 为 0，随后 `/health/ready` 的 `missingIndexes` 为空数组（不需要重启 API）。

### 回滚

只有在确认这两条索引本身导致写入或资源异常时才回滚（它们只加速读，通常不会）：

```bash
mongosh "<connection-uri>/<database>" --quiet --eval 'db.hosted_sites.dropIndex("idx_hosted_sites_asset_cleanup_due")'
mongosh "<connection-uri>/<database>" --quiet --eval 'db.hosted_site_deletion_tasks.dropIndex("idx_hosted_site_deletion_due")'
```

回滚后清理任务照常工作，只是回到每轮整表扫描；下一次深度自检（或下次启动）会重新报出缺失并触发 CDS 告警。
其余步骤按第 6 节。

### 风险

- **在线建索引的资源占用**：MongoDB 4.2 起建索引只在开头和结尾短暂持有排它锁，中间允许读写，
  但会占用 CPU、磁盘 IO 与内存，集合大时持续时间长。`hosted_sites` 的 partial filter 只收待清理的站点，
  实际要写入索引的条目通常很少；`hosted_site_deletion_tasks` 是短命的任务表，一般不大。
  两者都放在低峰执行。
- **副本集**：索引在主节点建完后会复制到从节点，从节点各自再建一遍；执行期间留意复制延迟。
- **不会阻塞 API**：应用不依赖这两条索引才能启动或工作，建索引期间清理任务照常跑，只是先慢后快。

## 4. 维护规则

1. 新集合上线前同步登记必要索引。
2. 查询字段或排序变化时审计现有索引是否仍匹配。
3. 删除索引必须有使用证据、回滚方案和维护窗口。
4. 文档只解释目的和操作，DDL 只维护在 `scripts/mongodb-indexes.js`。
5. 代码注释可引用本指南，不复制完整命令。

## 5. CDS 自持数据库例外

CDS 的 `cds_state_db` 不属于 PRD API 应用库。其 split store 由
`cds/src/infra/state-store/mongo-split-store.ts` 在 `init()` 中幂等创建自持索引，包括：

| 集合 | 索引 |
|---|---|
| `cds_activity_logs` | `projectId_1_at_-1` |
| `cds_acceptance_tasks` | `projectId_1` |
| `cds_webhook_deliveries` | `receivedAt_-1` |

DBA 不应对这两个索引重复执行应用库脚本。若 CDS 改变索引策略，应在 CDS 源码和对应测试中维护。

## 5.1 网关自持数据库的一次性索引升级

网关（llmgw）的库同样不是 PRD API 应用库。这里的索引**不在启动时创建**：启动只查它在不在，
缺了往日志写一条警告，说清缺席期间什么会退化，建索引这一步归 DBA。

为什么定这条线：在一个已经有数据的集合上建索引可能阻塞写入、拖慢就绪；副本集滚动重启时
每个实例各建各的；而建失败若没被接住，整个进程起不来。这三种后果都发生在没人盯着的启动路径上。
（历史上这几条曾在启动时自动建，2026-09-17 起改为只查不建。存量还有一批仍在启动时创建，
见 [debt.platform.llm-gateway.md](https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.platform.llm-gateway.md)，逐步搬到本节。）

### 5.1.1 待办：线路身份索引换键

| 集合 | 旧索引 | 要换成 | 为什么 |
|---|---|---|---|
| `llmgw_model_offerings` | `uniq_llmgw_offering_tenant_logical_target_v2`（或更早的四字段版 `..._target`） | `uniq_llmgw_offering_tenant_logical_target_v3`，在旧键基础上多一个 `UpstreamModelId` | 同一个兑换所下的不同别名是不同的线路。旧索引不认这一维，第二条别名会撞 `E11000`，池搬迁在那里半途停下 |

判断要不要做：启动日志里出现「线路身份唯一索引还是旧版」那条警告就是要做。做之前照第 2 节的
通例检查（备份、确认环境、评估大集合影响），在维护窗口里先删旧的再建新的——新索引比旧的**更松**
（多一个字段只会让约束更宽），所以不需要预先清理重复数据。没做之前旧索引继续生效，后果是
「同一个兑换所的第二条别名建不出来」，会如实报错而不是静默走偏。

一条都没有时（全新库，或索引被误删）启动会报「线路身份唯一索引不存在」。那期间线路身份
没有唯一约束，两次并发创建同身份线路都会插进去。

它的定义：集合 `llmgw_model_offerings`，键依次是 `TenantId`、`LogicalModelId`、`TargetKind`、
`TargetId`、`UpstreamModelId`、`SupersededByOfferingId`（全部升序），唯一，无部分过滤器。

**不用手敲**：这条与下一节那四条都在第 3 节那份可执行索引清单里，对着网关库跑一次即可。
脚本会先建好 v3、确认它在了之后再丢掉更严的旧版，顺序不会反；清单里的其它索引与网关无关，
脚本按集合是否存在自行跳过。下面的表用于核对与排障，不是让人照着一条条敲。

### 5.1.2 待办：控制台的四条唯一索引

这四条是库级不变量——端点里的「先查有没有别人」在并发下挡不住，Mongo 没有跨文档原子性可用。
缺哪一条，启动日志里就有对应的一行，写着缺席期间会退化成什么样。

| 集合 | 索引 | 缺了会怎样 |
|---|---|---|
| `llmgw_logical_models` | `uniq_llmgw_logical_default_per_type` | 两个管理员同时把不同模型设成同一个用途的默认，两次都成功，库里有两个默认，解析到哪个全看排序 |
| `llmgw_logical_models` | `uniq_llmgw_logical_claim_per_type` | 同一个调用方被两条模型同时认领 |
| `llmgw_model_catalog_entries` | `uniq_llmgw_catalog_entry_key` | 两条补登抢同一个标识或等价写法 |
| `llmgw_imagegen_model_configs` | `uniq_llmgw_imagegen_tenant_pattern` | 同一个匹配模式两条契约，生图的尺寸与参数翻译每次刷新可能不一样 |

| 集合 | 键（依次，全部升序） | 部分过滤器 |
|---|---|---|
| `llmgw_logical_models` | `TenantId`、`ModelType` | `IsDefaultForType` 等于 true |
| `llmgw_logical_models` | `TenantId`、`ModelType`、`DefaultForAppCallerCodes` | `DefaultForAppCallerCodes` 的类型是字符串 |
| `llmgw_model_catalog_entries` | `TenantId`、`Keys` | `Keys` 的类型是字符串 |
| `llmgw_imagegen_model_configs` | `TenantId`、`ModelIdPattern` | 无 |

四条全部是唯一索引，名字见上一张表。同样**不用手敲**：它们都在那份可执行清单里，
对着网关库跑一次脚本即可。

网关库通常与应用库分开，所以清单里这一段带着一道「当前库是不是网关库」的判断，
判据是库里已经有 `llmgw_` 开头的集合——对着应用库跑不会凭空建出一堆空集合。
**第一次建网关库时库还是空的**，这个判据必然不成立，照常规命令跑会打印跳过、一条也建不出来。
库是不是网关库只有执行的人知道，所以这时由他点名：

```bash
PRD_GATEWAY_DB=1 mongosh "<connection-uri>/<网关库名>" scripts/mongodb-indexes.js
```

点名之后这一段照跑，缺的集合由 `createIndex` 顺带建出来，空库一次到位。
库里已经有 `llmgw_` 集合时不需要这个变量。

后两条的部分过滤器不是可选项：认领与补登的键存在数组里，走多键唯一索引，而空数组在多键索引里
记成 `undefined`，不加这个过滤器的话所有「一个都没认领」的文档会互相撞车，索引根本建不起来。

建不出来通常说明存量里已经有冲突的两条。按上表那一列去界面上清掉多余的那条（取消默认 /
摘掉认领 / 删掉重复补登或重复契约），再建。

## 6. 回滚

索引导致写入或资源异常时：

1. 停止继续执行剩余变更。
2. 记录已创建、原地转换和重建的索引名及执行时间。
3. 仅删除本次新建且已确认可回滚的索引；已转换的唯一索引不得直接按普通新索引处理。
4. 已知旧定义重建失败时先确认脚本是否已恢复旧索引；若恢复也失败，按备份中的旧定义人工重建。
5. 恢复服务并核对查询与写入。
6. 将未解决问题登记到对应 `debt.*`。


模型兼容命名空间由专用人工维护脚本预检、条件回填并建立
`llmgw_logical_models.uniq_llmgw_model_identity_namespace`。索引覆盖同租户、同用途下的公开标识、
显式兼容标识与历史池身份，阻止并发导入占用旧调用标识。先在目标网关库 dry-run，确认无重复后
显式执行 apply；应用启动不创建索引，不自动重命名冲突模型。删除索引不会回滚已登记别名，
需先停用兼容写入，再按审计恢复对应模型的别名配置。

## 实现来源

- [模型兼容命名空间维护脚本](../scripts/migrate-gateway-model-identities.js)
- [发布索引脚本](../scripts/release-mongo-indexes.py)、[比对库](../scripts/lib/mongo-index-plan.js)、[必需索引清单](../scripts/mongodb-indexes.required.json)、[正式发布脚本](../exec_dep.sh)


## 日志冷归档索引

启用自动归档前，由运维在正确环境执行日志归档索引迁移脚本。归档策略的部署归属必须具有唯一索引，避免两个进程创建重复策略并同时处理同一范围；归档批次按部署、时间和请求标识建立检索索引。

源日志的归档标记与时间组合索引必须在启用前建立，网关源还必须包含租户条件；缺少这些索引或策略唯一索引时拒绝启用。迁移脚本的源索引开关还会补齐系统日志计数、进行中筛选与筛选元数据的覆盖索引，同一集合的多项索引共用一次扫描。应在低负载窗口执行，并验证执行计划无需扫描正文。该操作不随应用启动执行，也不删除日志或冷库对象。

## 完整日志与临时状态的过期边界

日志、审计、影子比较和执行记录不能因为时间到期直接删除。处理存量过期索引时先暂停全局过期线程，在正确环境核对完整清单，先建立普通查询覆盖，再移除删除型索引。只保留已经明确属于限流、锁、并发槽、短期登录票据和数据库会话的过期索引；未知项阻止恢复全局线程。

操作前必须已有当前三库的异机真实恢复回执，并在独立恢复副本确认日志全文哈希不变、临时状态正常过期。生产运行版本不能在启动时重建日志过期索引。回滚先暂停全局线程；恢复线程需要版本、备份新鲜度、归档指针、独立密钥与保留开关共同通过守卫。仅看到索引名称或压缩文件完整，不能代替这些条件。

## 网关日志翻页与操作审计

网关控制台启动时只按名称检查下列三个非唯一索引。缺失时会提示哪类查询可能变慢，服务仍可启动。按上文的网关库步骤核对目标库和清单，已有同名同定义的索引可沿用。缺失时由有权限的维护者在低负载时段执行网关索引清单，再核对字段顺序、升降序和查询计划。

| 用途 | 网关集合 | 索引名 | 字段顺序与方向 |
|---|---|---|---|
| 按时间翻页 | `llmrequestlogs` | `idx_llmgw_logs_tenant_started_id` | `TenantId` 升序、`StartedAt` 降序、`_id` 升序 |
| 按操作类型筛选 | `llmrequestlogs` | `idx_llmgw_logs_tenant_operation_started` | `TenantId` 升序、`Operation` 升序、`StartedAt` 降序 |
| 按动作查询审计记录 | `llmgw_operation_audits` | `idx_llmgw_audits_tenant_action_created` | `TenantId` 升序、`Action` 升序、`CreatedAt` 降序 |

## 调用链排查与写入实例租约（2026-11-12）

调用链通过请求、业务运行、逻辑请求、上游回执／作业及逐次尝试编号覆盖保留期内的日志。网关索引清单对 `RequestId`、`RunId`、`LogicalRequestId`、`ProviderRequestId`、`ProviderTaskId`、`ProviderAttempts.AttemptId`、`ProviderAttempts.ProviderRequestId`、`ProviderAttempts.ProviderTaskId` 分别维护 `TenantId + 字段 + StartedAt + _id` 非唯一索引，名字为 `idx_llmgw_trace_` 加字段名。三个数组字段各建独立多键索引，不将多个数组字段放入同一复合索引。必须覆盖所有 `$or` 身份分支，否则连精确业务编号查询也可能扫描租户历史；`_id` 分支使用原生主键索引。控制台启动只巡检，DBA显式执行清单；缺失时查询仍可用，但可能扫描历史日志。

serving 持久化写入实例租约。`idx_llmgw_logs_writer_lifecycle` 限定需收口的实例与进行中记录，`idx_llmgw_writer_lease_scan` 支持过期实例轮转扫描；均为非唯一索引，不修改日志或历史费用，不自动执行。租约不设 TTL，以保留收口依据。

## 正式发布中的索引步骤（2026-12-06）

正式发布脚本在替换任何容器之前调用发布索引脚本的 apply：用本次发布提交里的清单比对目标库，先建缺失索引，再切换代码，新代码上线时即可用上索引。

| 情形 | 处理 |
|---|---|
| 没有待建索引 | 输出「结论：无待建索引」，直接进入切换 |
| 普通索引缺失 | 发布前建好；建失败只告警，发布继续 |
| 唯一索引，或登记在必需索引清单里的索引 | 有重复数据、查重失败、与现有索引冲突或建失败时终止发布；此时尚未切代码，线上不受影响，输出写明处理方法 |
| 连不上目标库 | 终止发布并写明原因 |
| 回滚 | 不删除索引，多一条索引对旧代码没有影响 |

连接默认沿用目标机上运行中 api 容器的 `MongoDB__ConnectionString` 与 `MongoDB__DatabaseName`；配置了 `MAP_INDEX_MONGO_USER` / `MAP_INDEX_MONGO_PASSWORD`（可选 `MAP_INDEX_MONGO_AUTH_DB`）时优先使用这个专用账号，它只需要目标库的读权限与 `createIndex`。输出只写明用了哪一种连接，不打印连接串或口令。大表给出粗估耗时，副本集会说明建索引方式。每次执行把用的连接、执行人、建成与失败的索引写进发布证据目录下与发布记录同名的 `.mongo-indexes.json`。

发布索引脚本的 check 只做比对，不建任何东西，可在发布前单独运行。清单中的数据修补和旧索引迁移不会在发布流程里执行。
