---
paths:
  - "prd-api/src/**/*.cs"
  - "prd-admin/src/services/**/*.ts"
  - "prd-admin/src/**/*{Gateway,Llm,LLM,Model,Streaming,Prompt}*.{ts,tsx}"
  - "prd-admin/src/{pages,components}/{model-manage,lab-llm,llm-logs,model}/**/*.{ts,tsx}"
  - "llmgw/**/*.cs"
  - "llmgw/web/src/**/*.ts"
  - "llmgw/web/src/**/*.tsx"
---

# LLM Gateway 统一调用规则

**一句话**：所有大模型调用走网关；MAP 选择 AppCaller 获准的模型池，LLMGW 默认只在池内调度，跨池代选必须显式开启。
**什么时候撞上**：写任何调用大模型的 Controller、Service 或 Worker。

所有大模型调用必须通过 `ILlmGateway`，禁止直接调用底层 LLM 客户端。

## 职责与故障隔离硬规则

1. 用户可选模型必须来自 AppCallerCode 获准的模型池，提交稳定池标识；禁止用 Provider 模型名或 Offering 代替业务选择。
2. LLMGW 可以在所选池内更换成员。跨模型池代选默认禁止，只有 AppCaller 明确配置允许时才能发生。
3. 显式池未知、越权、类型不符或候选耗尽时必须结构化失败，禁止静默落到全局默认或 legacy 路由。
4. 单成员失败只更新该成员健康，不得清空模型目录、禁用 AppCaller 或关闭 MAP 功能。
5. MAP 维护推荐、风险建议与用户偏好；LLMGW 只返回池目录、健康和真实执行指标。
6. Open 成员通过受限真实业务请求进入 HalfOpen；禁止默认创建消耗额度的合成探测请求。
7. 通知、指标和控制台不是请求执行或自动恢复的前置依赖。任一辅助链路故障不得扩大到数据面。
8. 所有池不可用时仍必须保留目录、错误详情、恢复和回滚入口。
9. 隔离、恢复、默认池切换、跨池授权与回滚必须写入审计。
10. Gateway 模型目录是“模型是否存在”的唯一事实源；MAP 只保存开放范围与默认意图。运行时必须将 MAP 策略与实时目录求交集，失效引用不得继续执行、不得继续标成默认，也不得静默替换成列表第一项。
11. 删除任何逻辑模型 PublicId 前，必须统一审计 MAP 中仍会参与未来执行的引用，包括视觉模型策略、固定模型/API Key 绑定和未终结生图任务。规则按传入的 PublicId 生效，覆盖全部当前及未来模型，禁止为单个模型追加特判。
12. 图生图参考图必须作为独立结构化字段贯穿“入口 → 交接包 → 编辑器 → 资产落盘 → ImageRefs → Gateway”；所有新请求必须显式提交入口看到的参考图数量，字段缺失或数量不一致都必须在上游调用前拒绝。禁止把 `data:` / `blob:` 图片塞进消息文本或依赖缩略图推断业务类型。参考图无法持久化时必须阻断生成，禁止静默降级成文生图。
13. 文生图/图生图的 AppCaller 与日志分类必须由最终提交给后端的结构化 `ImageRefs` 判定，不能由按钮、预览缩略图或页面来源判定。新增入口必须复用同一个交接包构造/解析器，并补一条“data URL 最终仍进入 ImageRefs”的回归测试。
14. 模型目录、开放策略、默认选择、交接与删除审计属于通用契约层，禁止按某个产品模型 PublicId 写分支。回归测试必须至少使用一个仓库和正式环境从未配置过的虚构未来模型，证明新增模型不需要修改这些通用层代码；具体模型协议差异只能留在 Adapter/Offering 配置层。

详细规则与验收边界见 `doc/rule.platform.llm-gateway.md` 和 `doc/design.platform.model-pool.md`。

## 模型标识与计费分离

- 调用日志中的实际模型以厂商官方接口文档和本次真实请求为准。优先记录最终发送的 `model` 或 `model_id`。协议仅通过资源选择模型时，由对应适配器按官方映射识别型号，保留文档依据。无法确认时标明未知，禁止拼造名称或把调用方、逻辑别名、路由、音色、计费商品当作型号。
- 单独记录本次调用的计费依据。按上游金额、价格快照或有明确依据的用量和计价方式计算。禁止从显示名称、线路名称或当前配置倒推新请求的费用。证据不足时标为待计价，禁止套用其他商品的费率或记为免费。
- 重试和切换上游时每次独立取证。请求、上游调用、会话、筛选和汇总遵循同一型号口径。历史兼容仅在明确的协议和旧记录范围内只读处理，保留原始审计和计价依据。
- 改动须覆盖同型号不同计价方式、未知资源、旧记录、上游实报优先和失败重试。核对实际发出的请求、合成结果、金额及币种，禁止为更正显示改变路由、合成参数或历史账单。

## 使用方式

通过 `GatewayRequest` 调用，必填字段：`AppCallerCode`、`ModelType`。

## 必须设置 LlmRequestContext（最常被漏掉的陷阱）

**症状**：日志里先看到 `[LlmLog] UserId 为空，请检查调用方是否设置了 LlmRequestContext 或 GatewayRequestContext`，紧跟着就是 `LLM stream error: User not found`。这不是"上游 LLM 的 User not found"，是**我方 LLM 访问控制层**因为拿不到 UserId 而拒绝调用。

**根因**：`ILlmGateway` 在执行前会读 `ILLMRequestContextAccessor.Current`；若 `UserId == null`，走授权/限流逻辑就会炸。HTTP 入站请求默认**不会**自动填入 UserId —— 必须由调用方显式 `BeginScope` 一次。

### 硬规则

任何 LLM 调用前（Controller / Service / Worker 均适用），必须在调用栈上打开 `LlmRequestContext` 作用域：

```csharp
using var _ = _llmRequestContext.BeginScope(new LlmRequestContext(
    RequestId: Guid.NewGuid().ToString("N"),
    GroupId:   groupId,                     // 可为 null
    SessionId: sessionId,                   // 可为 null
    UserId:    this.GetRequiredUserId(),    //  Controller 里必填
    ViewRole:  null,
    DocumentChars: null,
    DocumentHash:  null,
    SystemPromptRedacted: null,
    RequestType:   "chat",                  // chat / intent / vision / generation ...
    AppCallerCode: "your-agent.feature::chat"
));

// 然后才能调：
await foreach (var chunk in _gateway.StreamAsync(request, CT.None)) { ... }
```

Worker / BackgroundService 场景：UserId 从触发任务的实体读出（如 `run.OwnerUserId`），同样必须设置，否则 LLM 日志里 `UserId` 会是空，告警/配额/账单都对不上人。

参考实现：`ChatService.cs:278`、`AIGapDetector.cs:53`、`ImageGenController.cs:405`。

### 判定清单

写任何新 Controller / Service 调 LLM 时逐条核对：

- [ ] 调用方注入了 `ILLMRequestContextAccessor`？（字段常见名 `_llmRequestContext` / `_ctxAccessor`）
- [ ] LLM 调用前用 `using var _ = ctx.BeginScope(new LlmRequestContext(...))` 打开作用域？
- [ ] `UserId` 从 `this.GetRequiredUserId()`（Controller）/ 实体字段（Worker）填入，不是 `null`？
- [ ] `AppCallerCode` 格式为 `{app-key}.{feature}::{model-type}`？
- [ ] 跑一次真实流程，`llmrequestlogs` 集合里对应记录的 `userId` 非空？

### 反面案例（真实踩过）

某次 `pa-agent` Controller 实现调用 `_gateway.StreamAsync` 前没有 `BeginScope`，导致：
1. 日志出现 `[LlmLog] UserId 为空` warning，但 warning 不阻断
2. Gateway 继续往下走，访问控制层查不到用户，抛 `User not found`
3. Service 层看到 "LLM stream error: User not found" 以为是上游模型出错
4. 重试 3 次都是同一个错，用户看到超时

修复：Controller 在 `_gateway.StreamAsync` 之前 `using var _ = _llmRequestContext.BeginScope(...)`，UserId 走 `this.GetRequiredUserId()`。

## AppCallerCode 命名规范

格式：`{app-key}.{feature}::{model-type}`

示例：`visual-agent.image.vision::generation`、`prd-agent.chat::chat`

## 模型调度优先级

1. 专属模型池（AppCallerCode 绑定的 ModelGroupIds）
2. 默认模型池（ModelType 对应的 IsDefaultForType 池）
3. 传统配置（IsMain / IsIntent / IsVision / IsImageGen 标记）

## Gateway 核心文件

`ILlmGateway.cs`、`LlmGateway.cs`、`GatewayRequest.cs`、`GatewayResponse.cs`、`Adapters/*.cs`

## 日志字段

Gateway 自动记录到 `llmrequestlogs`：`RequestPurpose`、`ModelResolutionType`、`ModelGroupId`、`Model`

---

## 流式场景关键陷阱

下列坑都是真实线上踩过的，每一条都对应过"几十秒空白等待"级别的故障。
**任何新增的流式 LLM 调用必须逐条对照**。

### 1. `firstByteAt` 指标的语义歧义

`llmrequestlogs.firstByteAt` 记录的是 **Gateway 的 `sseReader.ReadEventsAsync` yield 第一个 data 字符串的时间**，不是"LLM 吐出第一个文本 token 的时间"。

具体差异：
- firstByteAt ≈ 上游 HTTP body 的第一个 SSE 事件时间（可能只是 `role: assistant` 头或 keepalive）
- 真正的"文本首字"可能要等 reasoning 结束后才到达

**排查空白等待时，不要只看 firstByteAt—— 必须加一条服务层 debug 日志，打印前 5 个 chunk 的 type + elapsed + content 前 50 字**。

示例诊断代码（故障时临时加，验证后删）：
```csharp
var chunkIndex = 0;
var startAt = DateTime.UtcNow;
await foreach (var chunk in _gateway.StreamAsync(request, CT.None))
{
    chunkIndex++;
    if (chunkIndex <= 5)
    {
        var elapsed = (DateTime.UtcNow - startAt).TotalMilliseconds;
        _logger.LogInformation(
            "[XxxService] chunk #{Idx} @ {Elapsed:F0}ms type={Type} len={Len} preview={Preview}",
            chunkIndex, elapsed, chunk.Type, chunk.Content?.Length ?? 0,
            (chunk.Content ?? "").Length > 50 ? chunk.Content![..50] : chunk.Content);
    }
    // ... 正常处理 ...
}
```

### 2. OpenRouter Reasoning：必须显式要求流式推送

OpenRouter 默认**不向客户端转发 reasoning 内容**。即使上游模型（qwen-thinking / deepseek-r1 等）实际生成了几千个 reasoning token，OpenRouter 也会把它们留在服务端，等 reasoning 结束后才开始向客户端 flush content。表现为：
- `latency: 2204ms`（OpenRouter 收到上游第一个 byte）
- 我们的 Gateway 收到第一个 Text chunk 要 50+ 秒
- 之间 48 秒是 OpenRouter hold 住 reasoning 的时间

**职责边界**：业务层只设置 `GatewayRequest.IncludeThinking = true`，不在 `RequestBody` 中手写 OpenRouter 扩展。Gateway 先检查模型推理能力，再将有效意图交给实际发送的协议适配器；Intent 类型仍强制关闭思考输出。

`OpenAIGatewayAdapter` 仅在真实 HTTPS 目标 Host 精确为 `openrouter.ai` 时编码：
```csharp
requestBody["include_reasoning"] = true;                    // OpenRouter 旧扩展
requestBody["reasoning"] = new JsonObject { ["exclude"] = false }; // OpenRouter 扩展
```

该双字段兼容行为集中在适配器，保留不同 OpenRouter 上游的推理输出。严格原生 OpenAI 和其他 OpenAI 兼容目标不注入这些未知扩展；不能根据模型名字或 URL 子串猜供应商。经自建代理转发的 OpenRouter 目标尚无显式能力声明时，也不自动注入扩展。

`IncludeThinking` 同时表达请求推理输出与向调用方透传 Thinking chunk 的意图，并不保证模型一定产生推理内容；能力不支持时保留 `THINKING_UNSUPPORTED` 等结构化错误，禁止为此静默切换模型。

### 3. Reasoning 字段名不统一

推理模型通过不同上游返回 reasoning 时字段名不一致：
| 上游 | 字段名 |
|------|--------|
| DeepSeek 原生 / 硅基流动 / Alibaba 原生 | `reasoning_content` |
| OpenRouter 归一 deepseek-r1 | `reasoning` |
| 某些模型内嵌 `<think>...</think>` | 走 `content` 字段，由 LlmGateway 的 `ThinkTagStripper` 剥离 |

`OpenAIGatewayAdapter.ParseStreamChunk` 必须同时识别 `reasoning_content` 和 `reasoning`，否则切换上游会有一边完全看不到思考内容。

### 4. Fake Streaming 的降级体验

即使加了 `include_reasoning: true`，某些上游供应商仍然可能是"假流式"—— 服务端生成接近完成才开始 flush。对这种情况能做的只有 UX 降级：
- 心跳事件文案分级（0-15s / 15-40s / 40s+）
- 文案里带出 model 名，让用户明确知道是"这个特定模型慢"不是系统卡死
- 40s+ 提示用户可以中止重试

实现参考：`PrReviewController.StreamLlmWithHeartbeatAsync`。

### 5. 诊断工具定位

以下 3 个信息源互相校验，缺一个都可能误判根因：

1. **LLM 日志页**（`/admin/llm-logs`）：看 `firstByteAt`、`durationMs`、`inputTokens/outputTokens`——但注意 firstByteAt 的歧义
2. **OpenRouter Generations 页**：看 `latency`、`native_tokens_reasoning`、`generation_time`——这是最接近真相的上游视角
3. **服务层 debug 日志**：临时在 service 里打 `chunk #N @ Xms type=...`——这是**唯一**能准确测量"Gateway → 业务代码"延迟的手段

**禁止仅凭单一信息源下结论**。曾经有一次我连续三轮都错判根因（先以为是 LLM 慢、然后以为是 `<think>` 标签被 Stripper 吞掉、最后才发现是 OpenRouter 不转发 reasoning），就是因为没有同时看这三个源。
