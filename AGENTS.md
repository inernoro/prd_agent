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

- [MAP](README.md) 是 PRD Agent 产品平台，[CDS](doc/spec.cds.md) 是交付平台。模块约定见 [prd-api](prd-api/CLAUDE.md)、[prd-admin](prd-admin/CLAUDE.md)、[llmgw](llmgw/AGENTS.md)、[cds](cds/CLAUDE.md) 和 [claude-sdk-sidecar](claude-sdk-sidecar/README.md)。
- 构建前读 [dev-setup](.claude/skills/dev-setup/SKILL.md)。登录、切换项目或环境前核对[环境](doc/guide.cds.env.md)和[认证](.claude/skills/cds/reference/auth.md)。CDS 控制面、MAP 预览、主干、正式环境和权限分开核实，禁止猜地址、打印凭据、提交凭据或修改 shell profile。
- [CDS CLI](.claude/skills/cds/cli/cdscli.py) 的查询不授权推送、部署、重启、回滚或改配置。收到稿件链接先按 [CDS](.claude/skills/cds/SKILL.md) 从原站只读接手。核对部署阶段用 deployment-run。反馈不授予操作权限。推送、查部署、排查 webhook 或交付预览先读[分支自动部署](.claude/rules/cds-auto-deploy.md)，避免同一 SHA 重复部署。
- 账号和主机只用约定的环境变量，不混用控制面和业务账号。API 凭据按项目、环境、端点核权，缺配置不猜账号和权限。

## 0. 禁止 Emoji

代码、UI、文档、changelog、提交、PR 和给用户的回复均禁止 emoji。使用 SVG / lucide 图标或文字表达状态。

### 1. 包管理器

前端统一 pnpm，禁止 npm / yarn；只保留 `pnpm-lock.yaml`，不提交其他包管理器锁文件。

### 2. C# 静态分析
涉及 C# 先核实 SDK，按 [API](prd-api/CLAUDE.md) 和 §5.2 构建并处理新增 CS 警告，保留真实退出码。

### 3. 项目执行原则与交接

- 明确目标和验证方式后，完成授权内的实现、回归与交付。正常等待和可自行修复的失败继续推进，不逐步请示。计划、状态和交接共用同一份证据。
- 请求外援前核对[授权与能力边界](.claude/rules/self-imposed-blockers.md)，反复受阻时读[阻塞处理](.claude/rules/blocked-state-circuit-breaker.md)。保留原定栏目，给出证据、最小缺口和续接点，继续独立工作。用户暂停或取消即停。
- 交付前亲查最终产物、真实路径和遗留风险，安全清理归属明确的本任务临时资源，保留用户改动、共享资源及诊断证据。不得把自测转交用户。
- 3 个以上文件、端点或页面按 [交接清单](.claude/skills/task-handoff-checklist/SKILL.md) 自查并交付一屏摘要，与 PR 收尾合并；长会话沉淀、零历史接力与受控退场读[生生不息与凋零](.claude/rules/sunset-and-continuity.md)并用 [sunset-plan](.claude/skills/sunset-plan/SKILL.md)。

### 4. 变更与关键决策
普通变更由 Git 和 PR 记录，禁止新增碎片或手改 CHANGELOG.md。对话中敲定影响产品方向、协作规范或重要取舍时，由 Agent 按[静默沉淀规范](.claude/rules/silent-decision-capture.md)与 [CDS 工程规划](.claude/skills/cds/SKILL.md#工程规划与债务登记) 静默写入 `decision capture` / `milestone`（日常中文、禁代码与路径、标记决策人与智能体；历史整理标为 `curated` 默认折叠）。需正式确认的提案沿用 `proposal`/`decision record` 流程。版本范围与用户说明按 [release-version](.claude/skills/release-version/SKILL.md) 核实。

### 5. 提交与 PR

**5.1 中文提交**：标题与正文用中文，可保留技术术语和 Conventional Commits 前缀；类型见 §5.4 模板。

**5.2 校验门禁**：push 前完成可执行的本地检查，失败不推送；push 后回看本次 SHA 对应 CI 和部署结果，失败当场修复。尚未运行或被跳过的检查不得写成通过。
改代码、脚本、配置或报告测试、构建与部署结果时读[验证规则](.claude/rules/cds-first-verification.md)和模块门禁，跑受影响模块的测试与核心业务流程。Integration / Manual 禁止无过滤全跑，仅按 FullyQualifiedName 点名运行，先核依赖和费用。禁止重复触发 CI 或以验证名义扩权。

**5.3 PR 授权** 默认提交并推送本任务改动，可建 Ready PR，关闭自动合并。仅明确授权或显式委托 [game-over](.claude/skills/game-over/SKILL.md) 才可合并本轮 PR。反馈或历史授权不扩权。合并前按[复核](.claude/rules/pre-merge-recheck.md)重查当前 head、评审和线程。不得据此删分支或发布。
**5.4 PR 描述** 按[模板](.github/pull_request_template.md)写摘要、分组差异、测试、风险与已知边界。
**5.5 Review 范围熔断** 修首条评论前按 game-over 固定单一目标、范围和首轮差异。只修直接缺陷，扩范围有价值项按授权留待后续，推测项不实现。
命中任一条件停止追加修复并跑 `scope-check`：连续 3 轮产生新语义类别；Review 修复提交达 8 个；diff 超首轮 2 倍或扩出文件清单；同一自由文本解析器第二次被要求加同义词或嵌套格式。随后缩范围、改结构化输入，或由用户批准扩范围；机器评论不能单独授权扩需求，清空评论不作为完成标准。

### 6. LLM 过程可视化
模型调用走[统一网关](.claude/rules/llm-gateway.md)，等待展示流式内容、批次或阶段进度，至少提供动画与预计耗时，静止加载超过 2 秒为缺陷。交互设计读 §6.1。
**6.1 产品边界** 交互先查[预期管理](.claude/rules/expectation-management.md#产品和用户相互可预测)。内部验收、迁移与交付记录禁止放入产品页面，详见[UI 规则](.claude/rules/chief-designer-usability.md#产品与内部交付记录的边界)。

### 7. 沿用现有契约
新增实体、身份或请求封装先读现有模块约定和调用实例。修改判定、接线、CI 守卫、测试或回退先读[判据与接线纪律](.claude/rules/predicate-and-wiring-discipline.md)。

### 8. 「完成」标准

按本次要求的结果取证，涉及多个交付物时叠加对应标准。只报告已经验证的部分，骨架、计划和未运行的检查不能证明已实现。
- 只读审计给出位置、依据与缺口，核对工作区。规则、技能及生成物变更按[验证规则](.claude/rules/cds-first-verification.md#适用例外)核对契约、引用、书架案例、发现正反例、分发包与离线快照。
- UI 交付、截图、体验评审或验收读[米多审查镜头](.claude/rules/miduo-review-lens.md)。UI 与正式验收须读[端到端验收](.claude/rules/e2e-verification.md)、closed-loop-acceptance、real-visual-acceptance，用真实预览、账号和数据完成任务，验证双主题与适用的移动端。
- 正式验收依次按 [验收设计](.claude/skills/acceptance-test-design/SKILL.md)、[场景编排](.claude/skills/acceptance-scenario-orchestrator/SKILL.md)、真实取证和[归档复验](.claude/skills/create-visual-test-to-kb/SKILL.md)执行，用 `archive_report.py` 生成并通过准入与 `verify-open.mjs` 线上复验，不得手写或降档。
- 发布须按[发布合同](.claude/rules/project-release-contract.md)核验同一提交、实际发布和公网结果。[生产热修](.claude/skills/production-hotfix-release/SKILL.md)单次授权绑定正式目标和完整提交，由批准人本人点击确认。
**8.1 自测优先** 提交前至少跑通一条自测路径，交付列明路径、断言、结果。纯文档、注释、changelog 或用户明确允许稍后测试时例外。未跑通时列出尝试和“自测未跑通，问题可能仍存在”，不得声称已修复。
重大视觉改动先读真实源码、样式和用户素材，自查并展示可运行的关键场景，再按已有授权推进，见 [视觉依据](.claude/rules/visual-anchor-first.md)。用户拒收时在原入口复现，保留首次失败，说明具体偏差与修正，按同一任务复验。反馈不自动授权扩范围。

用普通中文逐项回答原始业务目标、现在能做什么、怎样证明和仍未完成什么。按约定交付模板呈现，技术文件只作佐证。用户明确表示看不懂时保持未通过，补充可见证据并修正说明。

### 9. 新功能入口
新功能按[导航注册](.claude/rules/navigation-registry.md)登记，跑 `navCoverage`，验收前保持 WIP。交付写明【位置】【路径】【预览】。

### 10. doc/ 命名：`{类型前缀}.{appname}[.{子模块}].md`
写文档先读[文档类型](.claude/rules/doc-types.md)和[命名规范](doc/rule.doc.naming.md)，用 [doc-writer](.claude/skills/doc-writer/SKILL.md) 和 doc-sync 核对导读、双索引和内容边界，遵守 docs-readability。证据入验收知识库，工程债务归 CDS 工程规划，不扩白名单。

### 11. 真实预览深链
推送后或需人工验收时按 [preview-url](.claude/skills/preview-url/SKILL.md)核实全部公开深链，不猜地址、不泄露内部入口。文档、元数据和 changelog 变更可免部署。

### 12. 跨系统故障归因与第三方响应审计
- 故障、错误提示、日志或告警按[故障归因](.claude/rules/external-cause-first.md)说明原因、影响与行动。首接方负责推进恢复和复验。
- 第三方调用、回调、解析或日志变更先读[响应审计](.claude/rules/external-response-audit.md)，转化结果前持久化与请求关联的脱敏响应证据，覆盖异常。

## 按任务读取规则与技能
- MAP 界面先按[设计规范](.design/map-admin/rules.md)用 [map-design](.claude/skills/map-design/SKILL.md)。CDS 导航读[切换动效](.claude/rules/cds-page-motion.md)。全站前端改版与自审遵循[前端工艺与免提醒审查](.claude/rules/proactive-ui-craftsmanship.md)、[米多审查镜头](.claude/rules/miduo-review-lens.md)与[移动端公约](.claude/rules/mobile-first-density.md)。
- 演示与多方案探索按 [cds-design](.claude/skills/cds-design/SKILL.md)、[cds-demo](.claude/skills/cds-demo/SKILL.md) 按主题共用一份草稿，逐轮增纸，既有界面改版按 [cds-contrast](.claude/skills/cds-contrast/SKILL.md) 做同纸双列对照，批准后再动源码。草稿不授予正式设计或转需求的 design-publish 权限。
- Codex 连调、视觉修复、接口排查读 [.Codex/rules/local-debugging.md](.Codex/rules/local-debugging.md)，修改错误提示读 [.Codex/rules/user-readable-errors.md](.Codex/rules/user-readable-errors.md)。
- 改发布脚本、nginx、compose 或发布 workflow 前，必读 [.Codex/rules/production-release-safety.md](.Codex/rules/production-release-safety.md)，再读其指向的生产安全合同。公网 HTML 与入口资源可用才算发布完成。
- 规则从 `.claude/rules/` 的导读按任务选择，技能按仓库内 name/description 读取。未列出的技能直接核对文件与权限，禁止依赖个人目录。
- 枚举、引用和模型可见性查 enum-ripple-audit、no-rootless-tree、ai-model-visibility。手势、弹窗、画布和产物读 gesture-unification、frontend-modal、content-fills-canvas、artifact-is-experience。
- 表单与导入查 `minimal-user-input`、`zero-friction-input`、`anti-detour`。页面外壳、首次访问与空状态查 `full-height-layout`、`guided-exploration`。视觉方向与方案评审查 `visual-anchor-first`、`chief-designer-usability`。
- 运行时、启动、CDS 多出口和 Bridge 查 agent-runtime-sdk-boundary、quickstart-zero-friction、cds-dual-exit-topology、bridge-ops。指标与演示查 conclusion-before-numbers、demo-causality-contract。
- 模块剥离读 extraction-readiness-gate。三阶段、三天以上或需并线的工程用 living-status-board，多轨工程用 parallel-workstreams。
- CDS 接入 / 鉴权 / CLI 用 [cds](.claude/skills/cds/SKILL.md)；项目扫描用 [cds-project-scan](.claude/skills/cds-project-scan/SKILL.md)；部署与日志排障用 [cds-deploy-pipeline](.claude/skills/cds-deploy-pipeline/SKILL.md)；正式发布用 [cds-release](.claude/skills/cds-release/SKILL.md)。收到「骨架扫描」或「骨架更新」直接执行 [cds-skeleton-review](.claude/skills/cds-skeleton-review/SKILL.md) 的对应模式。技能可读不等于远端权限或依赖已可用。
- API 排查用 [api-debug](.claude/skills/api-debug/SKILL.md)，核心旅程回归用 [stable-smoke](.claude/skills/stable-smoke/SKILL.md)。
- 需求澄清、计划、风险、追踪、交叉审查、范围复核分别按需选 `skill-validation`、`cds-plan`、`risk-matrix`、`flow-trace`、`human-verify`、`scope-check`。文档索引同步用 `doc-sync`，跨维度审计用 `entropy-cleanup`。新增规则优先写入适用模块或已有专项文件。
