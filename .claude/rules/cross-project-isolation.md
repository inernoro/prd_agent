---
paths:
  - "cds-compose.yml"
  - "cds/src/services/{container,env-provenance}.ts"
  - "prd-api/src/**/{DeploymentScope,DeploymentAuthority,ApiKeyCrypto,PlatformKeyIntegrityWorker,*RunWorker}.cs"
  - ".claude/skills/rotate-platform-secrets/SKILL.md"
  - "doc/rule.cds.project-isolation-audit.md"
---

# 跨项目隔离原则（Cross-Project Isolation）

**一句话**：改任何被多方共享的全局值之前先列出消费方清单——共享密钥、共享库、共享队列已经出过四次静默事故。
**什么时候撞上**：动全局密钥、全局环境变量、共享 Mongo / Redis，或任何跨项目共用的状态。

> 一份全局状态被多个项目/分支共享时，为 A 项目改它就可能静默打坏 B 项目。
> 这类「隔离穿透」事故在本系统已爆发多次（见底部事故台账），且每次出现在
> 不同层面。本规则把所有已知共享通道列成清单，规定改动前的强制审计动作。

---

## 核心判定

改任何「全局值」之前先问：**这个值有几个消费方？改完之后每个消费方还成立吗？**

- 只有一个消费方 → 放心改
- 多个消费方（跨项目/跨分支/跨服务） → 必须先解耦（把值下沉到项目级），
  或逐一确认每个消费方兼容后再改，**并在改动说明里列出消费方清单**

## 已知共享通道清单（改动前逐条对照）

| # | 共享通道 | 消费方 | 穿透方式 | 现状 |
|---|---------|--------|---------|------|
| 1 | CDS master 的 `CDS_JWT_SECRET`（`cds/.cds.env`） | CDS 自身鉴权 + **所有项目**容器的 `Jwt__Secret` | `container.ts` 注入 | **已解耦**（2026-06-12）：项目 customEnv 显式定义 `Jwt__Secret` 时优先，全局值仅兜底。受影响项目应在「项目设置 → 项目环境变量」钉住自己的值 |
| 2 | `Jwt__Secret` 在 prd-agent 内部的双重身份 | JWT 签名 + 平台 API key 的 AES 静态加密（`ApiKeyCrypto`） | 同一个配置值两用 | 轮换密钥 = 存量密文全哑。**轮换前必须先解密重加密所有 `ApiKeyEncrypted` 字段**（llmplatforms / llmmodels）。`PlatformKeyIntegrityWorker` 启动自检 + 站内告警兜底 |
| 3 | CDS 全局变量 `_global` customEnv | 所有项目容器 | `getCustomEnv` 合并 | 合并顺序正确（项目值覆盖全局值）。新增全局变量前先确认没有项目把同名 key 用作不同语义 |
| 4 | 共享 Mongo/Redis 基础设施 | 同项目所有分支预览 + 可能的生产实例 | 同一连接串/同一 database（dbScope 默认 shared，`MongoDB__DatabaseName` 不做 per-branch 后缀，恒为 `prdagent`） | 分支间共享数据是有意设计，但意味着：**A 分支写坏的数据 B 分支立刻可见**；llmrequestlogs 里会混入其他部署的记录（排障时先按时间窗 + 行为特征区分来源，勿误判）。**全局单行状态（`admin_notifications` 里 `TargetUserId=null` + 固定 Key 的行）尤其危险**：任何容器都能开/关同一行，旧构建/异钥分支会把误报复活成看似全局的事故。写共享库全局状态前必须判「是否权威部署」（`DeploymentAuthority.IsAuthoritativeDeployment`：非 CDS 分支预览才写），分支预览只读自检 + 本地日志 |
| 5 | 生产 CDS 单实例多 Agent 共用 | 所有 Agent 的分支预览 + self-update | 任一 Agent self-update 即重启 CDS | 重启清空内存态（agent sessions）；self-update 切分支会替换 CDS 行为。self-update 前跑 dry-run，并意识到会影响所有人 |
| 6 | `cds-compose.yml` 的 `x-cds-env` 占位值 | CDS 项目 env 导入 | re-import/sync 可能用占位值（`TODO: 请填写实际值`）覆盖真实值 | 重新导入 compose 前 diff 现有项目 env，含 `TODO` 的 key 一律不覆盖 |
| 7 | CDS 平台注入的 `BULLMQ_PREFIX`（2026-07-09） | 同项目所有分支容器的 BullMQ 队列前缀 | 同项目多分支共用 Redis 时 BullMQ 默认前缀相同 → 兄弟分支互抢 job；平台按分支注入 `BULLMQ_PREFIX=<branch-db-slug>` 隔离 | **只兜底不覆盖**：customEnv/分支 env/profile.env 显式定义一律优先（`cds/src/services/env-provenance.ts` 步骤 4.5 在 profile 层之后判空注入，slug 与 per-branch DB 后缀同 SSOT）；系统级逃生阀 `CDS_BULLMQ_PREFIX_INJECTION=0`。项目若刻意要跨分支共享队列，显式钉住同一个 BULLMQ_PREFIX 即可 |
| 8 | 共享 Mongo 的 run 队列集合（`image_gen_runs` 等，2026-07-19） | 所有分支预览 + 生产的 `ImageGenRunWorker` | 认领过滤只看 `Status=Queued`，任何部署的 worker 都能抢走任意部署入队的 run——旧构建 worker 抢到新分支的 run 用旧代码执行 | **已隔离**：`ImageGenRun.DeploymentSlug`（入队盖 `DeploymentScope.Current`——`CDS_PROJECT_ID` 标记判分支预览，作用域为 `{projectId}::{分支slug}` 复合（分支 slug 优先取平台强制注入的 `VITE_GIT_BRANCH`、兜底 `BULLMQ_PREFIX`（后者可被项目钉死跨分支共享，非可信分支身份）；纯分支值会让共库项目的同名分支撞车，故必须带项目 ID；不读 `CDS_BRANCH_SLUG`——它只做镜像模板替换、**不注入容器 env**，容器里若出现只能来自项目可配置层，读它等于允许配置伪造作用域），worker 认领只取同作用域（生产认 null，兼容存量无字段文档）；幂等键经 `DeploymentScope.ScopeIdempotencyKey` 加 `{scope}::` 前缀（生产原样），防前端确定性键跨分支撞唯一索引；WeeklyPoster 复用查询同作用域过滤。过渡期已知边界：仍在跑旧构建的存量部署（认领谓词无作用域）在其重建前仍可能抢走新 run。新增其他 Mongo run 队列（video_gen_runs / 对话 Run 等）必须照此加作用域，禁止裸 Status 认领 |
| 9 | CDS **项目级** env（`customEnv[projectId]`，2026-09-01） | 该项目**所有分支预览**容器 | 项目 env 是项目范围的单份值，任一分支的 Agent 改它，其余分支在**下一次部署**时静默拿到新值——改的人看到自己那条分支好了，别人的分支在几十分钟后才发现登不进去，两件事之间没有任何提示 | **未隔离**（现状）。cds-self 一个项目下同时挂着三条 Agent 分支预览，`CDS_PREVIEW_USERNAME` / `CDS_PREVIEW_PASSWORD` 只有一份。改项目 env 前先 `GET /api/branches` 看这个项目还有谁在跑；门禁类的键（`CDS_PREVIEW_*`）尤其不要「为了自己能登进去」就地轮换。真要按分支隔离，得让预览实例支持分支级 env 覆盖——那是新契约，现在没有 |
| 10 | 共享 Mongo 的**外站快照集合**（`model_leaderboard_snapshots`，2026-09-15） | 所有分支预览 + 权威部署的榜单页与首页挂件 | 一个榜在库里只有一条文档。周期同步已按 `DeploymentAuthority.CanRunSharedScheduledWork` 只在权威部署跑，但**手动同步入口没有这道判断**——预览上点一次「立即同步」就把兄弟分支正在读的那条换成本分支未合并解析器的产物。后果不是打坏数据，是**把别人的验收变成谎话**：兄弟分支以为看到的是自己代码的产出（通道 8 那次「修了像没修」的形状） | **已隔离**（2026-09-15，PR #1538）：`ModelLeaderboardSnapshot.DeploymentSlug` 盖 `DeploymentScope.CurrentDurable`（取**分支级**、不含 revision——快照怕跨分支互覆，不怕滚动发布抢单；带 revision 会让每次推送都丢掉自己刚同步的那份，而预览上没有周期 worker 来补）。读取是「自己的优先、权威的兜底」，预览没自己同步过时照旧显示权威那份，否则每条新预览都是空页、验收无从下手。判据（看得见 / 是自己的 / 挑哪一份 / 写哪条文档的 Id）全部收在 `ModelLeaderboardScope` 一处。权威部署（作用域 null）行为逐字不变，存量文档缺该字段读作 null，**不需要迁移**。新增其它「存外站数据的共享集合」照此加作用域 |

## CDS 上没有「生产」（2026-08-21 用户明确）

用户原话：「只要是在 CDS 上，预览分支和生产就没有意义，这些都是预览、都是测试环境。」

所以判断风险时不要再用「这会碰生产数据」当理由拦人——CDS 上的任何部署都是测试环境。
**仍然成立的是纯技术约束**：同一个 CDS 项目下所有分支共用同一个 Mongo 库（通道 4），
所以「A 分支写坏的数据 B 分支立刻可见」这件事照旧，只是它的后果是「测试数据互相干扰」，
不是「打坏生产」。`DeploymentAuthority` 区分权威部署仍然有用（它防的是共享库里的
全局单行状态被多个容器互相覆盖），但不要把它读成「生产 vs 非生产」的风险分级。

## 强制动作

1. **改全局密钥/全局 env**（CDS_JWT_SECRET、`_global` 变量、`.cds.env` 任何值）：
   - 列出上表对应行的全部消费方，逐个确认兼容
   - 涉及加密密钥轮换 → 先迁移存量密文（解密-重加密），后切换
   - 改完后验证**每个**消费方（不只是触发你改它的那一个）
2. **新增全局注入**（往 `container.ts` mergedEnv、`_global` scope 等加 key）：
   - 默认项目值优先（`if (!mergedEnv[k])` guard），禁止无条件覆盖
   - 在本规则的清单表加一行
3. **新增「一值两用」**（同一配置同时当签名密钥/加密密钥/鉴权凭据）：
   - 禁止。新用途必须用独立的配置项，即使初始值相同

## 事故台账

| 日期 | 层面 | 事故 |
|------|------|------|
| 2026-06-12 | CDS env 注入 | 为 miduo-backend HS512 弱钥换 `CDS_JWT_SECRET`，穿透打哑 prd-agent 全部 6 平台 key 密文，模型池静默 401 约 2 小时（无告警）。修复：通道 1 解耦 + 通道 2 自检 Worker |
| 2026-07-19 | 共享 Mongo run 队列抢单 | 视觉创作 stub-vision 修复在分支预览「修了像没修」——`image_gen_runs` 认领无部署作用域，旧构建部署的 worker 抢走新分支入队的 run 用旧解析器/旧 stub 执行，同一错误反复复现且新旧两种错误文案混出（用户三次反馈同一画面）。修复：`ImageGenRun.DeploymentSlug` 盖戳 + worker 同作用域认领（通道 8） |
| 2026-07-14 | 共享库全局告警行 | 「平台 API key 解密失败」告警反复出现——`admin_notifications` 全局单行被所有分支预览容器共享，跑旧构建（缺 IsStub）或异钥的分支不断把 dev-stub 误报「复活」成看似全局的事故；且分支预览的密文自动重加密会用本分支密钥改写共享库存量密文。修复：`DeploymentAuthority` 判权威部署，只有生产（非分支预览）才写共享库全局告警行 + 自动重加密，分支预览改为只读自检 + 本地日志；告警文案带来源标签 |
| 2026-09-01 | CDS 项目级 env 跨分支 | cds-self 的 `CDS_PREVIEW_USERNAME` / `CDS_PREVIEW_PASSWORD` 在 10:52 被同项目另一条分支（`claude/cds-button-skill-source-design-mpq1bh`）的 Agent 用 `PUT /api/env/<KEY>?scope=f9e8b956d3dd` 轮换，它随即部署了自己的分支；`claude/task-schedule-redesign-lunkri` 在 11:11 的下一次部署把新口令一起烤进容器，原本 07:00 还能登进去的那对口令 11:18 起 401，验收链路断了一整轮。证据：父实例 http-logs 两条 PUT（同一秒、同一出口段）+ 两次登录响应头（200/401，同分支同上游）。修复：本表新增通道 9。**曾试图**给子实例补一条 `CDS_PREVIEW_AI_ACCESS_KEY` 专用钥匙通道让 Agent 不必为自测去动共享门禁口令——**该方案已在合并前撤除，不要照做**：它本身就落在通道 9 上（项目级 env 同项目所有分支共用一份），而进程级静态钥匙在鉴权里不带项目作用域、等价管理员，结果是任一条未合并分支能以管理员身份打到兄弟分支的预览。正解是让子实例**在自己库里**建一把只对自己有效的凭据——注意不是把父实例签的项目级 Agent Key 转交过去，那把钥匙是拿收方实例自己库里的哈希比对的，而子实例独立存储、首启 seed，父签的它不认——判据是「一条预览的凭据拿去打同项目另一条预览必须被拒」；在它落地之前，Agent 自测只能由人给口令，台账见 `https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.cds.md` |
| （此前 3 次） | 各异 | 用户口述「隔离问题爆发 4 次，总在不同层面」。历史事故发生时未记台账——此后每次隔离穿透事故必须在本表补一行，含层面 + 根因 + 修复 |

## 相关

- `cds/.claude/rules/scope-naming.md` —— 系统级 vs 项目级的命名与归属判定
- `cds/src/services/container.ts` —— 容器 env 注入的唯一入口
- `prd-api/src/PrdAgent.Api/Services/PlatformKeyIntegrityWorker.cs` —— 密钥完整性自检
- `cds/tests/services/container.test.ts` —— 项目值优先的回归测试
