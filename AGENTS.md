# AGENTS.md

PRD Agent / MAP 的共用规则在这里维护，根 `CLAUDE.md` 直接导入。模块约定和专项细则按本次任务读取，运行状态与验收证据归对应系统。

## 开始工作

- 以本次最新明确指令确定交付范围，遵守安全、权限和业务硬约束。授权充分时直接推进，先评估、只读、仅本地或先确认等限制优先于默认流程。工具可用或允许列表不代表获准操作。发布、合并、删除、停服务、付费等授权不跨任务沿用。
- 涉及仓库时确认 Git 根目录、分支、当前提交与现有改动，保护他人工作。路径相对当前 worktree 根目录，依赖按实际系统与构建清单定位，不假定用户名、设备路径或已装插件。
- 修改模块前读其 `AGENTS.md`，仅有 `CLAUDE.md` 时读后者。按任务读取下文对应规则，新增文件、跨模块和无文件操作也适用。路径匹配仅辅助发现。

## 跨任务底线

- 改共享配置、密钥、数据库、队列等全局状态前，按[跨项目隔离](.claude/rules/cross-project-isolation.md)列明所有消费方。先隔离或逐一确认兼容，改后逐一验证。
- 写兜底、重试回退、监控或验收有降级路径的功能时，按[降级告警](.claude/rules/degradation-must-alarm.md)区分主路径与降级结果。降级必须留痕并由常设探针自动告警。
- 存储报告、附件或生成物时，按[持久化规则](.claude/rules/durable-payload-storage.md)保证实体与元数据的持久等级一致。报告始终存对象存储，凭据不全禁止静默回退本地盘。
- 让用户能预判操作影响、了解进展和结果。定向修改只动指定部分，其余逐字保留，完成声明要有证据。设计交互、等待或反馈时读[预期管理](.claude/rules/expectation-management.md)。

## 项目与模块

PRD Agent 是工程名称，MAP 是产品平台：围绕产品知识、需求、缺陷、报告、评审和工作流开展可追溯的团队协作。产品能力见 [README](README.md)。 CDS 是自动交付平台，负责项目接入、分支预览、部署过程、日志、版本恢复与验收证据，见 [CDS 规格](doc/spec.cds.md)。

| 目录 | 职责与模块入口 |
|---|---|
| `prd-api/` | .NET 8 API 与后台任务；[模块约定](prd-api/CLAUDE.md) |
| `prd-admin/` | React + Vite Web；[模块约定](prd-admin/CLAUDE.md) |
| `llmgw/` | 统一模型网关，含控制台与 serving；[模块约定](llmgw/AGENTS.md) |
| `cds/` | CDS 控制面与 Web；[模块约定](cds/CLAUDE.md) |
| `claude-sdk-sidecar/` | Agent SDK 侧车；[说明](claude-sdk-sidecar/README.md) |

只在需要构建或运行时按 [开发环境](.claude/skills/dev-setup/SKILL.md) 核对当前源码、清单、锁文件与 CI。首次构建前，前端目标模块用 `pnpm install --frozen-lockfile`，后端在 `prd-api/` 先 `dotnet restore` 再使用 `--no-restore`。

## 环境与认证

以下变量名是用户指定的操作约定，不代表所有工具都会自动读取；不写入敏感值，不打印整份环境、凭据文件或认证响应。

| 变量/环境 | 用途 |
|---|---|
| 本地开发 | 当前 checkout 与本地依赖；不能代表线上版本。 |
| `CDS_HOST` / `CDS_TEST_HOST` | CDS 控制面 / CDS 测试控制面；查询项目、分支、状态、日志，均不是 MAP 业务入口。 |
| CDS 功能分支预览 | 当前分支的业务验收入口，从 CDS 查询，禁止拼域名或 branch ID。 |
| `MAP_CDS_MAIN_HOST` | MAP 的 CDS main 业务入口；main 分支、运行 SHA 与正式版本分别核对。 |
| `MAP_PROD_HOST` | MAP 正式业务入口；main 更新不等于正式已发布。 |
| `CDS_USER` / `CDS_PASSWORD` | CDS 人类登录账号；旧文档的 `CDS_USERNAME` 是服务端配置名，不假定 CLI 自动读取 `CDS_USER`。 |
| `MAP_USERNAME` / `MAP_PASSWORD` | MAP 页面登录账号，与 CDS 账号分开使用。 |
| `AI_ACCESS_KEY` | 自动化 API 鉴权；CDS 管理层与 MAP 业务层分别校验，不假定接受同一值或同一权限。 |

人类从 CDS `/login` 或 MAP 业务入口分别登录。Agent 复用已授权凭据，换设备先核对环境与项目授权。缺失时按 [认证说明](.claude/skills/cds/reference/auth.md) 的 `connect` 流程接入。`.cds/credentials.json` 不提交、不展示，不改 shell profile。缺配置或认证失败时报告原因，不猜地址或账号。只核对存在性或脱敏结果，详见 [环境指南](doc/guide.cds.env.md)。

**非必要禁止使用独立数据库。** 开发预览和业务验收沿用既有非正式验收库和账号，按工作区或测试数据区分样本，禁止为造数、清理或并行而另建库、覆盖库名或另设账号体系。不得连接正式库或重置用户密码。只有用户明确要求隔离或现有环境无法安全承载测试时才可例外，事先说明原因、受影响入口、账号与数据差异和恢复办法，限于必要范围并保留原配置，结束后恢复。交付前核对在服库绑定，用既有账号从交付链接登录并核验数据。

## CDS 只读查询

只收稿件链接时运行 `node .claude/skills/cds/scripts/design/resume.mjs '<完整链接>'`，从原站只读核对角色、目标、证据和下一手。反馈不授予权限，历史副本不能证明当前进度。

使用仓库 [CDS CLI](.claude/skills/cds/cli/cdscli.py) 与 [命令索引](.claude/skills/cds/SKILL.md)。按环境选择 Python 3，按需查 `--help`，ID 和 profile 从实例返回值获取。`history` 查操作，`logs` 查容器，`deployment-run` 查阶段与失败，入口见 §11。所有输出脱敏。
查询不触发推送、部署、重启、回滚或配置变更。推送、查询部署、排查 webhook 或交付预览时读[分支自动部署](.claude/rules/cds-auto-deploy.md)。已关联 GitHub 的项目 push 可能自动部署，先核对同一 SHA 的运行状态，避免重复操作。

## 0. 禁止 Emoji

代码、UI、文档、changelog、提交、PR 和给用户的回复均禁止 emoji。使用 SVG / lucide 图标或文字表达状态。

## 强制规则

### 1. 包管理器

前端统一 pnpm，禁止 npm / yarn；只保留 `pnpm-lock.yaml`，不提交其他包管理器锁文件。

### 2. C# 静态分析

改 `.cs` 后用 `dotnet --info` 检查 SDK；命令不可用时，按当前系统的实际安装位置定位，不假定固定路径。有 SDK 就在 `prd-api/` 跑 `dotnet build --no-restore`。修复编译错误，评估并修复本次新增的 `warning CS*`；保留退出码，不用日志过滤管道冒充 build 成功。远端判据见 §5.2。

### 3. 项目执行原则与交接

- 明确目标和验证方式后，完成授权内的实现、回归与交付。正常等待和可自行修复的失败继续推进，不逐步请示。计划、状态和交接共用同一份证据。
- 请求外部协助前核对[授权与能力边界](.claude/rules/self-imposed-blockers.md)，长任务反复受阻时读[阻塞处理](.claude/rules/blocked-state-circuit-breaker.md)。仅对缺权限、凭据、外部资源或触发安全、预算、评审上限的部分说明证据、最小所需输入和续接动作，继续独立工作。用户暂停或取消时立即遵从。
- 交付前亲查最终产物、真实路径和遗留风险，安全清理归属明确的本任务临时资源，保留用户改动、共享资源及诊断证据。不得把自测转交用户。
- 涉及 3+ 文件 / API 端点 / UI 页面变更，按 [task-handoff-checklist](.claude/skills/task-handoff-checklist/SKILL.md) 后台自查并默认输出一屏摘要（总结报告、预览地址、风险与待办），与 PR 收尾合并展示不重复贴表；可自行处理项直接完成。1–2 文件小改简要交付，PR 收尾按 §5。

### 4. Changelog

业务模块代码变更提交前，在 `changelogs/YYYY-MM-DD_<短描述>.md` 建一个碎片；同一 PR 全部变更放同一文件，禁止直接改 `CHANGELOG.md`。内容为无表头的表格行，例如 `| fix | prd-admin | 修复弹窗布局 |`。 类型：`feat/fix/perf/refactor/docs/chore/test/ci/security/ops/style/polish/rule/merge/revert`。纯文档、纯规则调整可选记录；发版由 `scripts/assemble-changelog.sh` 合并。

### 5. 提交与 PR

**5.1 中文提交**：标题与正文用中文，可保留技术术语和 Conventional Commits 前缀；类型沿用 §4，另可用 `build/release`。

**5.2 校验门禁**：push 前完成可执行的本地检查，失败不推送；push 后回看本次 SHA 对应 CI 和部署结果，失败当场修复。尚未运行或被跳过的检查不得写成通过。

| 改动 | 最低验证要求 |
|---|---|
| `prd-api/**/*.cs` | 有 SDK 时先 build。API 镜像构建成功只证明 API 项目编译；分支以 `Server Solution Build` 验证 sln，受影响的 main 提交以 `Server Build & Test (execution)` 验证非集成、非手工 xUnit。 |
| `prd-admin/` 的 TS/TSX | 在对应模块跑 `pnpm tsc --noEmit`、`pnpm lint`，改动文件零新增告警；改 CSS 另跑 `pnpm build`。 |
| 含测试的模块 | 跑模块测试套件。C# 常规测试过滤为 `Category!=Integration&Category!=Manual`。 |
| C# Integration / Manual | 仅按 `FullyQualifiedName` 点名受影响用例，先确认外部依赖和费用，禁止无过滤全跑；模块旧文档中的无过滤示例也须按此收窄。 |
| `prd-api/tests/PrdAgent.Tests/` | 不引用 API 项目；测试 API 源文件时核对 csproj 的链接编译项，防止只编生产镜像遗漏测试编译错误。 |
| `llmgw/` | 按 [模块校验表](llmgw/AGENTS.md)；`cds/` 与其他模块以其约定、package scripts 和实际 workflow 为准。 |

自动构建按改动选择任务，单次 CI 从开始执行到汇总限十分钟，超时失败。分支运行轻量回归，重型验证留在相关主干提交或手动演练。改代码、配置、脚本或报告构建、测试与部署结果时读[验证规则](.claude/rules/cds-first-verification.md)，已有自动 CI 时勿重复触发，勿为触发擅建 PR。生产热修须在 CDS 取得绑定正式目标与完整提交的单次批准，由批准人本人点击「确认批准」。详见 [线上热修发布](.claude/skills/production-hotfix-release/SKILL.md)。

**5.3 PR 授权** 默认开发交付为 commit + push，仅包含本任务可交付变更。用户限定只读、先审视、仅本地或暂缓合并时按其要求。显式委托 [game-over](.claude/skills/game-over/SKILL.md) 即授权本任务创建或复用 PR、跟踪 CI 和评审、修复并在门禁通过后合并。创建 PR 无需另行授权；其他情况合并需要明确授权。新建 PR 用 Ready 状态并关闭 GitHub 自动合并。复核或合并 PR 时读[合并前复核](.claude/rules/pre-merge-recheck.md)。紧挨合并前重查当前 head 和未解决线程，已启用的自动评审须完成本轮，新意见按 §5.5 处理。授权不延伸到历史 PR、删除分支或正式发布。

**5.4 PR 描述**：使用 [.github/pull_request_template.md](.github/pull_request_template.md)，包含摘要、按端分组的改动 diff、测试、风险与已知边界；无适用内容写“无”，自动生成的简略描述也须补全。

**5.5 Review 范围熔断**：修第一条评论前，在 PR 描述明确单一目标、不变量、不做的事，以及首轮文件数和 diff 行数。评论分为 A 直接缺陷（修复并补代表性测试）、B 有价值但扩范围（记后续 issue 或 debt）、C 推测性变体（无生产路径证据不实现）。
命中任一条件停止追加修复并跑 `scope-check`：连续 3 轮产生新语义类别；Review 修复提交达 8 个；diff 超首轮 2 倍或扩出文件清单；同一自由文本解析器第二次被要求加同义词或嵌套格式。随后缩范围、改结构化输入，或由用户批准扩范围；机器评论不能单独授权扩需求，清空评论不作为完成标准。

### 6. LLM 过程可视化

LLM 调用必须展示流式内容、可用的 thinking 内容、批次进度或阶段状态；兜底至少动画与预计耗时。静止“加载中”超过 2 秒视为体验缺陷。模型调用走统一网关，详见 [LLM Gateway 规则](.claude/rules/llm-gateway.md)。

**6.1 产品体验与展示边界**：先按[预期管理](.claude/rules/expectation-management.md#产品和用户相互可预测)判断产品是否理解用户工作、用户能否预测点击结果；少点击、折叠、紧凑和技术全绿不自动证明优秀。产品页面只保留用户完成业务所需的操作、结果、当前状态和恢复指引；迁移详情、研发验收报告、覆盖矩阵、交付台账等内部交付记录不得做成产品入口或面板，也不得改名、折叠或放进帮助浮层后继续展示。归档、业务例外与交付自审见 [UI 规则](.claude/rules/chief-designer-usability.md#产品与内部交付记录的边界)。

### 7. 沿用现有契约

- 新 Mongo 实体先读现有 Model（如 `DefectReport.cs`）：Id 用 `Guid.NewGuid().ToString("N")`，不加 `[BsonId]` / `[BsonRepresentation]`；Controller 用户 ID 用 `this.GetRequiredUserId()`。
- 新 `services/real/*.ts` 先读 `prd-admin/src/services/real/apiClient.ts`：`apiRequest` 的 body 传原始对象；FormData 用直接 fetch；响应判断 `res.success`，错误取 `res.error?.message`。

### 8. 「完成」标准

按本次要求的结果取证，涉及多个交付物时叠加对应标准。只报告已经验证的部分，骨架、计划和未运行的检查不能证明已实现。

| 交付目标 | 完成证据 |
|---|---|
| 只读审计 | 给出可复核的位置、依据与缺口，核对工作区未被本任务改变。 |
| 文档、规则或技能 | 核对差异、约束、引用与适用的契约测试。改书架引用的规则时按[验证规则](.claude/rules/cds-first-verification.md#适用例外)核对精读稿与真实案例。技能检查发现条件、正反例、相关分发包和离线快照。仅文档、Agent 元数据或 changelog 无需部署。 |
| 工程改动 | 执行 §2、§5.2 的适用检查和 §8.1 自测。涉及业务交付时验证外部依赖与端到端核心流程，不能只查 CRUD。CDS 运行状态不能替代编译结论。 |
| 页面或功能入口 | 在交付实例、账号和数据上下文中直连真实预览域名完成主体任务，核对页面渲染、双主题及适用的移动端表现。空态或缺权限仅算冒烟。其他环境和 container-exec 仅供诊断。 |
| 正式验收 | 用户要求页面验收、功能验收、回归验收或验收报告，或交付需要这些产物时，按下方验收链执行。 |
| 项目发布 | 按 [发布合同](.claude/rules/project-release-contract.md) 同步验证代码与资源变化。项目提交并经 CI 测试 `cds-release.sh`，CDS 执行同提交脚本并记录正文哈希。独立脚本仅作明确备选，旧模式仅兼容。保留同提交 CI、真实发布与公网证据，禁止借旧 CI、删校验、热改服务器或切旧模式绕过。 |

**正式验收链** 即使没有斜杠命令或宿主未列出技能，也要读取 [取证归档](.claude/skills/create-visual-test-to-kb/SKILL.md)，依次完成 [验收设计](.claude/skills/acceptance-test-design/SKILL.md)、[场景编排](.claude/skills/acceptance-scenario-orchestrator/SKILL.md)、真实路径取证和标准归档。执行类报告须经 `archive_report.py` 生成、准入校验、`verify-open.mjs` 线上打开验证。任一步缺失均为验收未完成。禁止手写 HTML、降档、补标记绕过。`human-verify`、`/uat`、交接清单和 CDS 上传回执均不能代替验收。

**8.1 自测优先** 提交前至少跑通一条自测路径，交付列明路径、断言、结果。纯文档、注释、changelog 或用户明确允许稍后测试时例外。未跑通时列出尝试和“自测未跑通，问题可能仍存在”，不得声称已修复。

重大视觉改动先读真实源码、样式和用户素材，自查并展示可运行的关键场景，再按已有授权推进，见 [视觉依据](.claude/rules/visual-anchor-first.md)。用户拒收时在原入口复现，保留首次失败，说明具体偏差与修正，按同一任务复验。反馈不自动授权扩范围。

用普通中文逐项回答原始业务目标、现在能做什么、怎样证明和仍未完成什么。按约定交付模板呈现，技术文件只作佐证。用户明确表示看不懂时保持未通过，补充可见证据并修正说明。

### 9. 新功能入口

新 Agent 默认在 `prd-admin/src/stores/toolboxStore.ts` 的 `BUILTIN_TOOLS` 注册，带 `wip: true`，通过 §8 后才转正式。导航与首页快捷按需升级；其他路由按 [导航注册规则](.claude/rules/navigation-registry.md) 选权威数据源，不重复维护清单，跑 `navCoverage`。 交付新功能必须包含三行：【位置】具体菜单或百宝箱；【路径】登录后逐步点击路径；【预览】实际功能页深链。不能只给路由或根地址。

### 10. doc/ 命名：`{类型前缀}.{appname}[.{子模块}].md`

按 [文档命名规范](doc/rule.doc.naming.md) 同时满足两项要求。
1. **类型前缀**：`spec.` `design.` `plan.` `rule.` `guide.` `report.` `debt.` `adr.` `pdr.`。类型原则同样放在 `doc/`，以 `guide.doc.pri.<类型>.md` 解释各类文章的作用并纳入统一索引；ADR/PDR 保存重要选择的理由与历史，现行规格与设计通过链接引用。
2. **appname 优先 + 点分层级**：topic 第一段是应用名，子模块用 `.` 续接，禁止用 `-` 把 appname 和子模块黏死

跨切面用保留域名段 `platform.` / `frontend.` / `skill.` / `doc.`。目录保持扁平，禁子目录。内容层级不授权根目录例外；规则或守卫变更须对照原约束与明确授权，不得扩白名单或豁免索引迁就错误产物。

工程债务登记到 CDS 工程规划，按项目和模块查阅，交付时保留正式债务编号及可复核来源。智能体遵循 [CDS 工程规划技能](.claude/skills/cds/SKILL.md) 提交并回读。`debt.*` 是旧版本文档的历史前缀，旧台账由 CDS 债务的固定 Git 链接回读。

**每篇文档必须带导读三行**（`**一句话**` / `**谁该读**` / `**读完能做什么**`，写在 H1 与版本行之后）。正文只写人类要掌控的层次（为什么做 / 给谁用 / 数据怎么流动 / 关键表设计 / 取舍与风险 / 验收标准）；**实现代码、接口签名、目录树、逐文件改法一律不进文档**——AI 要细节直接读源码。闸门：`python3 scripts/doc-readability-check.py --ratchet`（CI `docs-readability`，新文档不带导读三行会红）。

新增/重命名文档后同步 `doc/index.yml` 与 `doc/guide.list.directory.md`。评测产出的样本/证据/报告**不进 `doc/`**，归验收知识库。

### 11. 真实预览深链

代码 push 后或需人工验收时，用 [preview-url](.claude/skills/preview-url/SKILL.md) 取得 CDS 返回的全部公开入口，按各自真实路由追加页面、query 或锚点。不得猜域名、暴露内部入口或用历史 URL 替代本次查询。取不到时说明缺凭据、未部署或查询失败。仅文档、Agent 元数据或 changelog 变更不要求部署预览。

### 12. 跨系统故障归因与第三方响应审计
- 写日志、报错、告警或回答故障原因时，按[故障归因](.claude/rules/external-cause-first.md)说明已知原因、影响和行动。跨系统失败、卡顿或结果未知时，首接方负责推进恢复，按实际链路标出中断和证据缺口，凭证据分派修复并复验。
- 接入第三方、处理回调、解析响应或改调用日志时读[第三方响应审计](.claude/rules/external-response-audit.md)。每次调用须在转换结果前持久化可关联业务请求的脱敏响应证据。成功、失败、超时和解析异常均须可追溯，禁止只记 HTTP 状态或归一化错误。验收必须证明能从本系统查询上游返回与本地判定。

## 按任务读取规则与技能

- MAP 后台页面的设计只有一套标准 [.design/map-admin](.design/map-admin/rules.md)，新建、改版或出稿前先用 [map-design](.claude/skills/map-design/SKILL.md)；新增或调整 CDS 页面导航前必读[页面切换动效规范](.claude/rules/cds-page-motion.md)。凡与 Demo 演示、前端界面探索、多方案对比有关的任务优先在 CDS 创建设计草稿（`BRD-*`，见 [cds-design](.claude/skills/cds-design/SKILL.md) 与 [cds-demo](.claude/skills/cds-demo/SKILL.md)）；对既有页面做去横线降噪、表面统一或体验改版前，先用 [cds-contrast](.claude/skills/cds-contrast/SKILL.md)（`/cds-contrast`）在同一草稿内产出带可开关红绿标 Tips 的「左现状 Before / 右改造后 After」双列对照纸张，经批准后再动源码以保护成熟页面零回归。草稿免申请 `design-publish` 权限、默认随 CDS 项目权限共享（同仓联合项目共享单槽位），同一对话或功能主题只用一份草稿并通过草稿内新增「纸张」承载多轮演进，仅正式验收设计稿（`DSN-*`）及转需求需 `design-publish` 权限。
- 按任务查 `.claude/rules/` 的“一句话 / 什么时候撞上”，只读相关正文。涉及枚举、引用、模型与展示先查 `enum-ripple-audit`、`no-rootless-tree`、`llm-gateway`、`ai-model-visibility`。涉及手势、弹窗、画布或成果阅读查 `gesture-unification`、`frontend-modal`、`content-fills-canvas`、`artifact-is-experience`。
- 表单与导入查 `minimal-user-input`、`zero-friction-input`、`anti-detour`。页面外壳、首次访问与空状态查 `full-height-layout`、`guided-exploration`。视觉方向与方案评审查 `visual-anchor-first`、`chief-designer-usability`。
- 运行时集成及说明查 `agent-runtime-sdk-boundary`，新增或修改判定、接线、测试、CI 守卫或失败回退时读[判据与接线纪律](.claude/rules/predicate-and-wiring-discipline.md)，改启动入口查 `quickstart-zero-friction`。CDS 多出口查 `cds-dual-exit-topology`，已启用并获准的 Bridge 操作查 `bridge-ops`。
- 指标和演示按场景查 `conclusion-before-numbers`、`demo-causality-contract`。交付 UI、出截图、评审体验、编写定向修改提示词或验收前读[米多审查镜头](.claude/rules/miduo-review-lens.md)。所有 UI 交付与执行验收前必读 `closed-loop-acceptance`、[端到端验收](.claude/rules/e2e-verification.md)、`real-visual-acceptance` 的相应条款，按 §8 取证。模块剥离查 `extraction-readiness-gate`。预计至少三阶段、三天以上或需并线的工程按 `living-status-board` 维护六列看板。多轨工程按 `parallel-workstreams` 隔离并行，合流前回归。
- Codex 连调、视觉修复、接口排查先读 [.Codex/rules/local-debugging.md](.Codex/rules/local-debugging.md)，仅按授权同步分支。
- 修改用户可见错误时，读 [.Codex/rules/user-readable-errors.md](.Codex/rules/user-readable-errors.md)：说明结果与恢复动作，原始诊断仅留在脱敏日志或管理员详情中。
- 改发布脚本、nginx、compose 或发布 workflow 前，必读 [.Codex/rules/production-release-safety.md](.Codex/rules/production-release-safety.md)，再读其指向的生产安全合同。公网 HTML 与入口资源可用才算发布完成。
- 仓库技能位于 `.claude/skills/` 和 `.agents/skills/`；宿主可能额外生成链接，缺链接时直接读取仓库内实际的 `SKILL.md`，不依赖另一台设备的安装状态。按 `name/description` 选择，不按固定数量或旧清单判断；个人技能由当前宿主发现，不复制个人路径与无关偏好。发现技能目录缺少 SKILL.md 时按缺陷报告，不把它当作不存在。
- CDS 接入 / 鉴权 / CLI 用 [cds](.claude/skills/cds/SKILL.md)；项目扫描用 [cds-project-scan](.claude/skills/cds-project-scan/SKILL.md)；部署与日志排障用 [cds-deploy-pipeline](.claude/skills/cds-deploy-pipeline/SKILL.md)；正式发布用 [cds-release](.claude/skills/cds-release/SKILL.md)。收到「骨架扫描」或「骨架更新」直接执行 [cds-skeleton-review](.claude/skills/cds-skeleton-review/SKILL.md) 的对应模式。技能可读不等于远端权限或依赖已可用。
- API 排查用 [api-debug](.claude/skills/api-debug/SKILL.md)，核心旅程回归用 [stable-smoke](.claude/skills/stable-smoke/SKILL.md)，真实页面取证归档用 [create-visual-test-to-kb](.claude/skills/create-visual-test-to-kb/SKILL.md)，写文档用 [doc-writer](.claude/skills/doc-writer/SKILL.md)。
- 需求澄清、计划、风险、追踪、交叉审查、范围复核分别按需选 `skill-validation`、`cds-plan`、`risk-matrix`、`flow-trace`、`human-verify`、`scope-check`。文档索引同步用 `doc-sync`，跨维度审计用 `entropy-cleanup`。新增规则优先写入适用模块或已有专项文件。
