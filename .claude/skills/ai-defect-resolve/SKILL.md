---
name: ai-defect-resolve
description: "适用于明确委托 MAP/PrdAgent 缺陷自动化任务、点名 ai-defect-resolve 执行或获准使用有效 agentLaunch 的情形，按协议领取单个缺陷、轻量修复并回写。一般缺陷修复或查询不进入自动化领单。"
---

# AI 辅助缺陷修复

> **版本**：v1.9.2 | **状态**：已落地 | **触发**：`ai-defect-resolve`、明确委托的 MAP 缺陷自动化任务或已授权的有效 `agentLaunch` | **SSOT**：`doc/design.defect-agent.automation-autonomy.md`

仅在本次授权涵盖相应目标和动作时领取一条缺陷并走下述协议。普通代码修复、只读诊断、查看分享或讨论流程不触发领单、回写、通知或提交。自动化执行仍须满足下文的身份、版本、自治分档和通知前置条件。

## 版本与优先级

- 如果 `agentLaunch.skill.minVersion` 高于头部声明的当前版本，停止执行并提示升级技能。
- 项目内置优先：当前仓库内置的 `.claude/skills/ai-defect-resolve/SKILL.md` 优先级最高；不得用托管技能、市场技能或官方下载兜底包覆盖本项目内置技能。

## 主输入

日常任务优先使用正式缺陷页面“缺陷自动化”按钮复制出的 `domain + K`：

1. `domain`：缺陷系统访问域名，例如 `https://map.ebcone.net`。正式闭环必须使用正式环境 domain；测试环境只允许演练协议，不允许当成正式缺陷处理结果。
2. `K`：长期 AgentApiKey，推荐名称为“缺陷处理 Agent 授权”。
3. `scope`：K 必须包含 `defect-agent:use`。

日常执行缺少 domain 或 K 时停止，不要猜测环境变量、历史密钥或默认主站。

首次 setup 推荐在缺陷页面点击“缺陷自动化”按钮，再点击“生成并复制每日任务配置”。这会生成名为“缺陷处理 Agent 授权”的长期 K，并把每日计划内容复制到剪贴板。

接口 setup 允许只提供 domain，但必须处于用户登录态或由用户在主站页面发起：

```http
POST {domain}/api/defect-agent/agent/authorization/ensure
Content-Type: application/json

{
  "forceNew": false
}
```

如果已有名为“缺陷处理 Agent 授权”且包含 `defect-agent:use` scope 的可用 Key，接口返回 `created=false` 和 Key 元信息；如果没有则新建永不过期 K 并仅本次返回明文 `apiKey`。后端不保存明文 K，定时任务必须保存这次返回的 K。明文丢失时，重新点击按钮生成新 K。

兼容输入：

- 如果用户提供 `agentLaunch` 且 `scope.type == daily-next`，按其中的 `domain/auth/scope.nextUrl` 执行。
- 如果用户提供旧分享包且仅有 `scope.shareUrl`，走“分享兼容流程”，但不要把它当成日常任务主路径。

## 自动化主流程

完成标准不是“生成计划”，而是至少有一条真实缺陷完成可审计闭环。日常任务执行时必须先跑线上接口，不能停在流程复述或提示词整理。

优先使用缺陷工作流协议 `defect-agent-workflow.v1`。固定编排由后端工作流端点完成，智能体只负责理解缺陷、评论计划、判断轻量、修代码、验证和提交。

如果仓库存在 `scripts/defect-automation-probe.mjs`，日常任务启动前必须先运行安全自检：

```bash
DEFECT_AGENT_DOMAIN="{domain}" DEFECT_AGENT_KEY="{K}" node scripts/defect-automation-probe.mjs --safe
```

安全自检只调用 `connector` 和 `published-pending`，不会领取缺陷。它必须证明：

- `connector` 返回 200。
- `auth.requiredScope == defect-agent:use`。
- `workflow.version == defect-agent-workflow.v1`。

自检失败时停止本轮，不要调用 `start-next`。

1. 读取连接器协议。
2. 调用 `workflow/start-next` 创建或复用运行记录，并领取一条缺陷。
3. 发表评论说明计划。
4. 判断是否轻量修复。
5. 轻量修复则改代码、验证、commit，按仓库规则和用户授权处理 PR，然后调用 `workflow/complete` 一次性回写 PR、commit、写入 `defect_resolution_traces`、标记缺陷已修复。
6. 非轻量或无法自测时调用 `workflow/block`，写入阻塞原因并默认停止本轮运行。
7. `workflow/complete` 返回下一次 `workflow/start-next` 入参后，继续下一条或结束。

旧端点 `runs`、`next`、`comments`、`commit-info`、`fix-status` 只用于兼容和排障；日常自动化不要优先使用旧端点拆步骤。

## 自治纪律：自主边界 + 五层自治回路

> SSOT：`doc/design.defect-agent.automation-autonomy.md`。本技能不是线性脚本，是一个有边界、能担责的自治体系。下面的判断先于、并贯穿上面的流程步骤。判定口诀：动手前先问「这条该不该我全权改，还是该停下问人」。

### 自主三档边界（动手前先定档）

| 档位 | 判定 | 动作 |
|------|------|------|
| 全权自主 | 轻量：≤200 行 / ≤10 分钟 / 根因清晰 / 可自测 | 直接修 → `workflow/complete` |
| 请示后做 | 超阈值 / 根因不清 / 影响面大 | 评论说明 → `workflow/block`（`stopRun=true`） |
| 禁止自动做 | `forbiddenScopes`：破坏性删除 / DB 迁移 / 权限模型重写 / 跨服务协议改造 / 无法自测的关键路径 | 一律 `block` 升级，绝不自动执行 |

### 五层自治回路（每条缺陷按序自检）

1. **认知（指令≠目标）**：领单后先还原「这条缺陷要解决的真实问题」，并**实际复现/定位**，确认描述仍成立。描述与代码现状不符 → `block`（`failurePhase=analysis`），不照着过时描述改。
2. **规划（值不值，不只看行数）**：即使 ≤200 行，也要心算成功率 / 影响面 / 回滚代价；高风险或没把握 → 主动降档「请示后做」。行数小 ≠ 该自动修。
3. **执行（事实核查）**：执行中工具/代码实况与预判**严重不符**，停下重规划或 `block`（`failurePhase=fix`），不硬按原计划走；推送前跑通至少一条真实自测（CLAUDE.md §8.1）。
4. **记忆（情景召回）**：动手前先查同模块 / 同症状的历史处置——`git log` 相关改动、已有修复 commit、相似缺陷评论——复用上次策略与踩过的坑。（后端 `start-next.similarRecall` 钩子落地前，用 git/代码检索兜底；不假装有语义检索。）
5. **监督（三道事前阀，按序）**：① 合规红线：触 `forbiddenScopes` / protected paths / 跨环境 → 拒绝执行；② 不确定性预警：没把握 → `block` 升级而非硬猜着改；③ 紧急熔断：同一 `defectId` 最近几轮反复领取/反复 `failed`（fix-break-fix），或长任务兜圈（≥8 提交 / ≥2h 净零进展，见 `blocked-state-circuit-breaker.md`）→ 停 + 在 `failureReason` 标 `loopGuard`，不再自动领取。

### complete / block 前的自治自查（必过）

- [ ] 我定了档，且这条确属「全权自主」才走 `complete`？
- [ ] 认知：还原了真实目标 + 复现确认了描述成立？
- [ ] 规划：算过值不值，不是只看行数就修？
- [ ] 执行：跑通真实自测，没把验证甩给用户？
- [ ] 记忆：查过相似历史处置？
- [ ] 监督：三道阀都过了（没踩红线、没硬猜、没陷入 fix-break-fix）？

任一为否，转 `block` 或降档，**不许 `complete`**。

### 0. 真实闭环验收门禁

任何声称“缺陷自动化可用”的交付，必须拿到以下证据。缺一项只能说“未完成”，不能让用户代为校验：

1. `GET /agent/connector` 返回 200，证明 `domain + K` 可用。
2. `POST /agent/workflow/start-next` 返回 `runId` 和具体缺陷，证明运行记录和领取缺陷都由工作流完成。
3. 领取响应包含 `protocol.version == defect-agent-workflow.v1`。
4. `POST /agent/defects/{id}/comments` 返回 `messageId`，证明已评论开始分析和轻量判定。
5. 代码或技能实际产生 diff，并通过对应校验。
6. git commit 成功，取得完整 `commitSha`；仅在仓库规则和用户授权允许时创建或更新 PR，取得 `pullRequestUrl`。
7. `POST /agent/workflow/complete` 返回成功，证明 commit 和已有 PR 已写回缺陷系统，且单缺陷已标记修复。
8. `workflow/complete` 返回下一次 `workflow/start-next` 入参，证明流程能继续下一条。
9. 阻塞或重量级缺陷必须调用 `POST /agent/workflow/block` 并写入失败原因。
10. 更新中心的 commit 记录应在 UI 上出现可点击的“关联缺陷 N”或“我的缺陷 N”标志，点击后能看到缺陷编号、标题、PR、commit、发布状态、验收报告或知识库链接；只验证接口 `linkedDefects` 不能把闭环证据标为完整。普通 changelog 文案行没有 commit id，不允许按日期批量贴缺陷标志。如果目标 commit 越出最近一周列表、预览分支已下线、弹窗或截图无法取得，必须把闭环证据标为 `partial` 或 `blocked` 并使用完整历史、PR、commit、API trace 等可核验证据兜底；不得因此把已经通过的功能验收降为失败。
11. 正式发布后才能跑 `create-visual-test-to-kb`，报告必须进入 CDS 项目内的“缺陷修复验收报告”文件夹；MAP 知识库按开放协议拉取，不另建归档分支。
12. 只有正式发布且验收报告已归档后，才能调用 `validation-report` 通知提交人。功能通过且证据完整用 `pass`；功能通过但闭环证据不完整，或功能本身存在已说明限制时用 `conditional`；只有用户可见功能仍失败或出现回归时才用 `fail`。

执行者必须维护一份本轮证据摘要，至少记录 `domain`、`environment`、`runId`、`defectNo`、`defectId`、`messageId`、`commitSha`、`pullRequestUrl`、`commitInfoResult`、`fixStatusResult`、`nextResult`、`previewUrl`、`visualReportUrl`、更新中心 UI 截图路径和点击弹窗截图路径。摘要不能包含 K 明文。

每日任务无缺陷时也要正常收尾：`start-next` 返回 `hasNext=false` 时，不创建 PR，不制造测试缺陷；`published-pending` 为空时，只报告“无正式发布后待验收通知项”。

## 每日自动修复闭环规则

自动化运行时，正式缺陷系统是唯一闭环落点；测试或预览环境只用于验证，不得从测试库领取正式缺陷，也不得把测试演练数据写成正式结果。

1. PR 不得为草稿：自动化创建的缺陷修复 PR 必须是 ready for review。创建 PR 后、调用正式缺陷系统 `workflow/complete` 前，必须通过 GitHub CLI/API/连接器确认 `isDraft=false`；如果仍是草稿，先执行等价于 `gh pr ready <number>` 的操作再回写。
2. 验证失败不得完成：本地校验、远端构建或必要自测未通过时，不得推送半成品，不得调用 `workflow/complete`。应在正式缺陷系统评论原因，并调用 `workflow/block`。
3. 待审核入口：修复 PR 创建后，更新中心的“GitHub 待审核提交”页签应能看到该 open PR。该页签用于区分“已经提交但尚未合并”的缺陷修复，避免只看 GitHub commits 列表时误判为没有提交。
4. 继续或停止要明说：`workflow/complete` 返回下一次 `start-next` 入参后，如果当前自动化提示允许继续，按一次一个缺陷继续领取下一条；如果提示限制本轮只处理一条，必须在最终报告写明“因本轮一次只处理一个缺陷而停止”，不得静默停下。

### 1. 读取连接器协议

```http
GET {domain}/api/defect-agent/agent/connector
Authorization: Bearer {K}
```

响应会返回：

- 当前连接器类型：`map-defect-agent`
- 当前 K 的 `keyId/name/expiresAt`，如果请求来自 AgentApiKey。
- 长期授权创建建议：优先使用缺陷页面“缺陷自动化”按钮；接口兜底调用 `/api/defect-agent/agent/authorization/ensure`；兼容手动创建 `/api/agent-api-keys`，名称“缺陷处理 Agent 授权”，scope `defect-agent:use`。
- 自动化端点清单。

后端不保存明文 K。没有可用 K 时，必须先完成 setup 并保存明文；日常任务后续只需要 `domain + K`。

### 2. 领取单个缺陷

```http
POST {domain}/api/defect-agent/agent/workflow/start-next
Authorization: Bearer {K}
Content-Type: application/json

{
  "runId": "可选；为空则创建新 run",
  "triggerType": "schedule",
  "defectId": "可选；精确领取某个缺陷 ID 或缺陷编号，主要用于演练和回归",
  "projectId": "可选",
  "teamId": "可选",
  "status": "submitted,assigned,processing"
}
```

响应中的 `data.run.id` 是本轮运行记录，`data.defect` 是当前唯一要处理的缺陷。当 `data.hasNext == false` 或 `data.defect == null` 时，本轮结束。

日常任务默认不传 `defectId`，让系统按项目、团队和状态自动领取。演练、回归或人工确认后的单点处理必须传 `defectId`，避免误领其它存量缺陷。

### 2.1. 先取得异步业务终态

领取后先调用连接器返回的 `diagnostics`：`GET /api/defect-agent/agent/defects/{defectId}/diagnostics`，仍用当前 `defect-agent:use` Key。该接口只读服务端日志捕获、且归属报告人的关联生图任务，返回终态、尺寸、错误和关联 requestId，不要求增加文学或视觉权限。

- 创建任务或 SSE 返回 200 只说明入口可达；必须看 run 和 item 的最终状态。
- 诊断缺失或 403 时，先检查已有附件及用户已授权的浏览器会话，复现并查看网关请求详情。不要因为缺陷 Key 不能访问另一应用，就直接判定为需要报告人补信息；不能扩大 Key 权限或读取其他用户任意任务。
- 分开记录参数错误、供应商额度/健康和配置问题；网关泛化错误或旧验收的 SKIP 不能作为具体根因或全模型通过证据。
- 在已授权范围内仍取不到必要证据时才 block，写清已尝试的路径和具体缺口。

### 3. 发表评论

```http
POST {domain}/api/defect-agent/agent/defects/{defectId}/comments
Authorization: Bearer {K}
Content-Type: application/json

{
  "runId": "{runId}",
  "agentName": "Codex",
  "content": "修复计划..."
}
```

评论至少出现三次：

- 开始修复前：说明理解、计划、风险。
- 遇到阻塞时：说明阻塞点和需要人类确认的事项。
- 修复完成后：说明 PR、commit、测试或预览验收地址、验收步骤；发布后验收报告生成后必须再评论报告地址和知识库地址。

### 4. 轻量修复判定

参考 `issues-autofix` 的轻量标准：

- 预计改动不超过 200 行。
- 单个缺陷预计 10 分钟内能定位并完成主要修复。
- 根因清晰，行为可验证。
- 不涉及破坏性删除、数据库迁移、权限模型重写、跨服务协议改造。
- 能跑通本地测试、集成测试、CDS 预览或浏览器验收中的至少一条。

不满足轻量标准时：

1. 不提交半成品。
2. 评论说明原因、风险、建议拆分方式。
3. 调用 `workflow/block` 停止当前缺陷。后端会把缺陷切到 `awaiting`，让它退出默认自动领取队列，等待用户确认或后续任务接管。

### 5. 修复与提交

修复代码后按仓库规则执行校验并提交 commit。commit message 使用中文。

提交完成后必须取得：

- `commitSha`
- `shortSha`
- `commitMessage`
- `repository`
- `branch`
- `pullRequestNumber`，如果可用
- `pullRequestUrl`
- `commitUrl`，如果可用
- `previewUrl`，如果已部署预览
- `visualReportUrl`，如果已完成视觉验收

提交与发布遵循仓库规则和用户授权；用户没有授权创建 PR 时不得自动创建。`pullRequestUrl` 有则填写，不能把缺少 PR 单独当成业务缺陷阻塞。commit、配置调整或发布动作都不等于完成：必须验证实际用户路径，并记录正式版本和验收证据后才回写修复状态。

### 6. 完成工作流

```http
POST {domain}/api/defect-agent/agent/workflow/complete
Authorization: Bearer {K}
Content-Type: application/json

{
  "runId": "{runId}",
  "defectId": "{defectId}",
  "agentName": "Codex",
  "commitSha": "完整 commit id",
  "shortSha": "短 commit id",
  "commitMessage": "中文提交标题",
  "repository": "owner/repo 或仓库名",
  "branch": "当前分支",
  "pullRequestNumber": 861,
  "pullRequestUrl": "PR 地址",
  "commitUrl": "commit 地址",
  "previewUrl": "预览地址",
  "visualReportUrl": "视觉验收报告地址",
  "resolution": "修复说明",
  "completionComment": "修复完成评论，可选"
}
```

该接口会同时写入：

- 缺陷结构化字段 `提交信息`
- 缺陷结构化字段 `修复提交`
- 缺陷结构化字段 `修复PR地址`
- 更新中心关联用的 `defect_resolution_traces`
- 缺陷状态 `已解决`
- 缺陷评论：自动包含 PR、commit、验收地址和“正式发布后生成验收报告”的说明

因此更新中心不需要人工点“关联缺陷”。它只需要读取 commit id 关联结果。

正式发布后的用户通知不要在这里提前发送；发布到正式环境并完成视觉验收后，再由发布验收链路通知提交人。

### 7. 阻塞当前缺陷

无法轻量修复、验证失败、提交失败或回写失败时，调用：

```http
POST {domain}/api/defect-agent/agent/workflow/block
Authorization: Bearer {K}
Content-Type: application/json

{
  "runId": "{runId}",
  "defectId": "{defectId}",
  "failurePhase": "analysis|fix|test|commit|callback",
  "failureReason": "失败原因和下一步建议",
  "comment": "写给缺陷提交者或维护者的阻塞说明",
  "stopRun": true
}
```

重量级缺陷默认停止，让用户确认。只有明确要求继续时，才允许 `stopRun=false`。

`workflow/block` 会把缺陷状态切到 `awaiting`。日常任务默认状态过滤是 `submitted,assigned,processing`，因此被阻塞缺陷不会在下一轮自动反复领取；需要人工补充或重新提交后再进入自动化队列。

## 正式发布后的验收通知

修复 commit 被正式发布后，更新中心会把对应 `defect_resolution_traces` 标记为 `published` 且 `notifyStatus=pending`。这时再做验收和通知。

### 发布后验收双轴判定（强制）

发布后验收必须先形成两个互不覆盖的结论，并在报告与缺陷评论中分别写明：

1. `functionalVerdict`：`pass`、`conditional`、`fail` 或 `invalid`，只根据缺陷所述用户场景、真实行为、自测与回归风险判定。
2. `evidenceStatus`：`complete`、`partial` 或 `blocked`，只描述更新中心 commit 行、关联缺陷弹窗、报告可访问性和截图等闭环证据是否齐全。

严禁用证据缺口推翻功能事实。更新中心只展示最近一周导致目标 commit 不可见、目标分支预览下线、截图失败、关联弹窗暂时不可用、报告链接尚未出现在弹窗中，均属于 `evidenceStatus` 问题，不等于功能未修复。应优先用更新中心完整历史、正式 commit、PR、工作流 trace 或接口结果兜底，并如实记录缺少哪一项 UI 证据。

`validation-report.verdict` 映射规则：

- 功能通过且证据完整：`pass`。
- 功能通过但证据为 `partial` 或 `blocked`：`conditional`，消息以“功能验收通过；闭环证据不完整”开头，并说明缺口与补证路径。
- 功能本身有已确认限制但核心修复成立：`conditional`，明确写功能限制；若同时有证据缺口，两类限制分别陈述。
- 用户可见场景仍失败、出现回归，或缺少关键功能验证而无法确认修复：`fail`。只有此时才能使用“验收未通过，需要继续改进”。
- 正式证据证明缺陷陈述不成立：`invalid`。

知识库归档使用独立的 `reportVerdict`，只能取 `pass`、`conditional` 或 `fail`，不得把 `invalid` 传给 `create-visual-test-to-kb` 或 `archive_report.py`。当 `functionalVerdict=invalid` 时，归档报告必须使用 `reportVerdict=conditional`，正文明确写“缺陷陈述不成立”并引用核验证据；报告成功归档后，正式系统 `validation-report.verdict` 再使用 `invalid`。

报告正文必须分别展示 `functionalVerdict`、`evidenceStatus` 和 `reportVerdict`。不得把自动化取证能力不足描述成代码仍未修复，也不得让提交人为取证基础设施问题承担复测责任。

### 1. 拉取待验收通知项

```http
GET {domain}/api/defect-agent/agent/published-pending?limit=20
Authorization: Bearer {K}
```

对每个 item：

1. 正式缺陷系统只负责读取待验收 trace、回写报告和通知提交人；使用 `create-visual-test-to-kb` 在测试或预览环境跑视觉验收。目标优先取 `item.acceptance.target`，commit 取 `item.acceptance.commitSha`，验收地址取 `item.acceptance.previewUrl`。
2. 复制 `.claude/skills/create-visual-test-to-kb/acceptance.config.json` 到 `/tmp/defect-acceptance.config.json`，保留 `report.mode=cds`，在临时副本里把 `report.cdsFolder` 改成“缺陷修复验收报告”。不要设置已经下线的 `report.storeName` 或 `doc-store` 模式。
3. 用验收技能归档到 CDS 项目验收中心；文件夹按 find-or-create 创建，截图由归档脚本上传到内容寻址资产库，返回可打开的报告深链。MAP 知识库通过开放协议拉取 CDS 报告，禁止直接写 Mongo、手动拼图片 URL 或把 `data:image` 写进报告。回调兼容字段 `knowledgeBaseUrl` 填真实归档报告链接，明确归档位置是 CDS。
4. 视觉验收应进入更新中心的 commit 记录列表，截取对应 commit 行上的“关联缺陷 N”或“我的缺陷 N”按钮，并点击按钮截取弹窗，证明缺陷编号、标题、发布状态、验收报告或知识库链接可见。提交者本人场景应证明按钮显示“我的缺陷 N”或弹窗内出现“我提交的”。普通 changelog 文案行不作为缺陷关联验收目标。若 UI 因时间窗口或环境状态无法展示目标 commit，按双轴规则将证据标为不完整并记录兜底证据，不得直接判功能失败。
5. 归档后必须用验收技能的 `verify-open.mjs` 打开报告地址，确认标题、正文和截图可见。
6. 回写验收报告并通知提交人。只有功能验收为 `fail` 时才发送“需要继续改进”；功能通过但闭环证据不完整时回写 `conditional`，且必须提供 `message`，明确说明功能已通过以及待补证据，后端会拒绝缺少 `message` 的 conditional 回调。如果正式验收报告证明用户描述不成立，知识库报告先用 `conditional` 归档，正式回调 `verdict` 再使用 `invalid`，回复必须引用验收报告证明该结论。

建议归档参数：

- `--target`：`item.acceptance.target`
- `--module`：`缺陷管理`
- `--feature`：缺陷标题或缺陷编号
- `--type`：`修复`
- `--verdict`：`pass`、`conditional` 或 `fail`

### 2. 回写报告并通知提交人

```http
POST {domain}/api/defect-agent/agent/resolution-traces/{traceId}/validation-report
Authorization: Bearer {K}
Content-Type: application/json

{
  "visualReportId": "视觉验收报告 ID",
  "visualReportUrl": "视觉验收报告地址",
  "knowledgeBaseName": "缺陷修复验收报告",
  "knowledgeBaseDocId": "知识库文档 ID",
  "knowledgeBaseUrl": "知识库文档地址",
  "verdict": "pass",
  "message": "你的问题已修复，请查看验收报告。"
}
```

该接口会更新 trace 的验收状态、验收报告字段和通知状态，并给缺陷提交人发送通知，同时在缺陷评论里写入知识库、验收报告、commit 和 PR 证据链。正式发布前不要调用。

`verdict` 可取值：

- `pass`：功能验收通过、闭环证据完整，且报告已回写正式缺陷系统。
- `conditional`：功能验收通过但闭环证据不完整，或功能本身存在已确认限制；必须在报告和消息中分别说明功能结论、证据状态和限制。
- `fail`：用户可见功能仍失败、出现回归，或缺少关键功能验证而无法确认修复，需要继续改进。
- `invalid`：验收报告证明用户提交的缺陷陈述不成立，用于正式回调和有证据地回复用户；知识库归档 verdict 必须使用 `conditional`，不能传 `invalid`。

`conditional` 回调必须填写 `message`，分别说明功能结论、闭环证据状态以及限制或缺口；缺少时后端返回 400，不再发送泛化通知。

`knowledgeBaseUrl` 必须填写为验收报告知识库可打开地址；缺少该地址时后端会拒绝发送通知，避免用户收到无法查收的消息。

## 分享兼容流程

旧分享包仍可用：

1. `GET {domain}{scope.shareUrl}` 读取缺陷。
2. `POST {scope.shareUrl}/comments` 评论计划。
3. `POST {scope.shareUrl}/report` 提交分析和 commit 信息。
4. `POST {scope.shareUrl}/fix-status` 标记修复。

优先使用 `agentLaunch` 提供的端点，不要自行拼错路径。

## 安全规则

1. 不泄露 K：不要把密钥写入日志、commit、评论、报告或截图。
2. 一次只修一个缺陷：提交并回写 commit 后再继续下一条。
3. 不确定就停：破坏性、重量级、跨系统变更必须评论并等待确认。
4. 不跳过回写：只 commit 不调用 `workflow/complete` 不算闭环完成；旧 `commit-info` 只用于兼容和排障。
5. 不提前通知用户：正式发布前只在缺陷内更新进度，不给提交人发“已修复”通知。
6. 不把“已创建 PR”当作完成：必须等 commit 被正式发布后，才进入视觉验收和提交人通知。
7. 不处理无关缺陷：验收或演练时先创建独立项目，运行记录带 `projectId` 过滤，避免领取线上其它人的存量缺陷。
8. 不混淆环境：正式缺陷系统负责拉取、评论、commit/PR/validation-report 回写和通知；测试或预览环境负责修复验证与视觉验收。测试库里的演练缺陷不能当正式闭环结果，正式缺陷的状态和评论必须写回正式缺陷系统。
