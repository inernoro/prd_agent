# 6. 多上游负载均衡、Exchange 转接与 PromptPolicy

## 真实触发场景

业务量上来以后，三件日常需求往往同时找上门：第一，主力供应商快撑不住并发，你想把流量按权重分给两家上游并留一个 `0%` 宕机兜底位；第二，语音团队要接一家非标准协议的外部接口（甚至是豆包流式语音识别的 `wss://`）；第三，客服团队希望所有 `chat` 和 `vision` 请求统一加上安全开场白和收尾规范，但又不准把提示词正文写进请求日志。本篇一次打通这三件事。

## 开始前检查

- 当前租户为“教程咖啡店”，角色是 Owner 或 Admin（Developer 只读，不能改路由、Exchange 和 PromptPolicy）。
- Exchange 演练继续使用公开教程桩 `https://map.ebcone.net/api/v1/stub/v1/chat/completions` 与占位标记 `tutorial-stub-only`。
- 牢记安全边界：常规 Exchange 只允许 HTTP/HTTPS；**只有豆包流式 ASR 使用 WSS**，任何内网、保留地址、明文 `ws://`、localhost 与 URL 用户凭据都会被拒绝。

## 跟我一步步做

1. **在「公开模型」选择四种调度策略之一**：展开目标公开模型的上游线路工作台，按场景切换调度策略：
   - **主备顺位容灾（`priority`）**：平时 100% 走顺位 10 的主线路，保护 Prompt Cache 与单卡对账。
   - **权重负载均衡（`weighted`）**：多条已验收上游按相对份额分流；**把某家备用滑块拖到 `0%`**，它就会变成“平时零流量、主力全挂立刻 100% 接管”的池内宕机兜底位。
   - **均匀轮询（`round_robin`）**：池内健康上游 1:1 均匀分摊并发。
   - **最低延迟优先（`least_latency`）**：按近期实测平均耗时自动优选最快上游。
   同时留意「上游」顶栏的「模型名录」（`/platforms?view=catalog`）与「生图契约」（`/platforms?view=imagegen`），接新上游前先核对元数据与入参矩阵。

**图 071 请求趋势和状态分布让用户先看有没有流量与失败**

![图 071 请求趋势和状态分布让用户先看有没有流量与失败](https://cds.miduo.org/api/reports/assets/af4fb1eb6028d571e6923c337b807fab3c0872eff1a16817fa744082a486bb37.png)

<!-- tutorial-step: exchange-create-and-wss -->
2. **切到「上游 → 转接上游」创建 Exchange**：从左侧“路由 → 上游”切到「转接上游」页签（旧 `/exchanges` 自动落到此），点击「新建 Exchange」。

**图 089 从左侧导航进入上游的转接上游页签（原 Exchange 独立入口已合并至此）**

![图 089 从左侧导航进入上游的转接上游页签（原 Exchange 独立入口已合并至此）](https://cds.miduo.org/api/reports/assets/1859b9a8b590ff623a69d43e6680c8971ddbb37d00b817526c03aea0bdca4f30.png)

3. **选择转发方式、认证方式与目标地址**：名称填“教程假上游映射”，接口类型选“直接转发”（`passthrough`），认证选“Bearer”。目标地址填 `https://map.ebcone.net/api/v1/stub/v1/chat/completions`。如果是豆包流式 ASR，必须新建独立 Exchange 并选“豆包流式语音识别”配公网 `wss://` 地址——保存时拒绝私网或保留地址，**运行时会重新解析并固定公网 IP**，TLS 仍按原主机名校验且不跟跳转。

**图 093 创建表单内直接选择转发方式和认证方式**

![图 093 创建表单内直接选择转发方式和认证方式](https://cds.miduo.org/api/reports/assets/d3bd7d40f6e2daf7851f1d1f925332d7ee891b039613395032c0da3937d0b286.png)

4. **填入只写通讯密钥与模型映射**：通讯密钥填 `tutorial-stub-only`（保存后加密存储，永不回显也不进审计）；模型映射填写上游标识 `stub-chat`、显示名“教程 Exchange 对话”、用途“文字对话”。点击「创建并读回」，并打开「查看路由」与「审计」核对记录。

**图 094 通讯密钥创建时必填，加密保存且不进入响应和审计**

![图 094 通讯密钥创建时必填，加密保存且不进入响应和审计](https://cds.miduo.org/api/reports/assets/9f03f7b8aa98c0b6e999f2eed1eeebe35d2d45a69b7713ef511571e271821b82.png)

**图 095 每条上游模型标识必须映射到明确用途并可独立启用**

![图 095 每条上游模型标识必须映射到明确用途并可独立启用](https://cds.miduo.org/api/reports/assets/0d9f2bf2db600405f09834cf6b90c5d30a5b023dbe4352844aabfde90ab3a8d0.png)

5. **把 Exchange 增量挂进公开模型**：回到「公开模型」，先记下原有线路总数，再添加一条目标类型为 Exchange 的线路指向“教程假上游映射 / 教程 Exchange 对话”。保存后刷新核对：线路总数只增加 1，既有供应方线路保持不动。

**添加前核对：在目标选择中明确选到 Exchange 来源映射**

![添加前核对：明确选中 Exchange 来源映射](https://cds.miduo.org/api/reports/assets/f0ccd34792ab4b15ee8c7fbceb26f61a56e9b6aac91edb5dfd98fd5d5e5b8d6c.png)

**添加后核对：新增 Exchange 线路且原有线路保持不变**

![添加后核对：新增 Exchange 线路且原有线路保持不变](https://cds.miduo.org/api/reports/assets/c57a8dbd92478c80f20ef599e1cfbc11f3add5f7ce314c04e98440d993183acf.png)

6. **为 `chat` / `vision` 配置 PromptPolicy（版本化不落正文）**：到「调用方」（`/app-callers`）打开目标业务（如 `tutorial.gateway-book::chat`）的「提示词策略」（`/app-callers/:id/prompt-policy`）。填写固定开场/收尾要求，先输入样例 system prompt 点**预览**检查合并结果与字符数，再点「保存新版本」（每次保存生成新版本，历史可回滚但不被改写）。

**图 049 前缀、后缀、变量和最大字符数在同一编辑区**

![图 049 前缀、后缀、变量和最大字符数在同一编辑区](https://cds.miduo.org/api/reports/assets/4d66a5774f555fe14080c1e944693a7abc72dcbd6eadefeac51d22edc32388e6.png)

**图 051 预览返回合并结果、策略字符数、hash 和实际变量**

![图 051 预览返回合并结果、策略字符数、hash 和实际变量](https://cds.miduo.org/api/reports/assets/154ed01202892a18842007791a1e7b6f6e285da9e38057d451015f242635ea12.png)

7. **用一次非 dry-run 教程桩请求确认策略证据**：使用 `read -s LLMGW_API_KEY` 无回显粘贴有效的 chat 测试 Key（不要把明文写进命令历史），向公开教程桩发一次请求，完成后 `unset` 变量。再去「请求记录 → 路由」核对，日志只出现 `policy id`、`version` 与 `hash`，**绝不出现策略正文**。

**图 052 每次保存创建新版本，历史版本可回滚但不会被改写**

![图 052 每次保存创建新版本，历史版本可回滚但不会被改写](https://cds.miduo.org/api/reports/assets/1ab94eb9234a65228095b560693ae0f7268f0c137f93a559267b235a393a3e75.png)

```bash
export LLMGW_BASE_URL="https://map.ebcone.net"
curl -sS -D /tmp/llmgw-tutorial-policy.headers -o /tmp/llmgw-tutorial-policy.json \
  "$LLMGW_BASE_URL/v1/chat/completions" \
  -H "Authorization: Bearer $LLMGW_API_KEY" \
  -H "X-Gateway-Source: external" \
  -H "X-Gateway-App-Caller: tutorial.gateway-book::chat" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","model_policy":"auto","messages":[{"role":"user","content":"只回答：教程策略已检查"}],"max_tokens":16}'
rg -i '^x-request-id:' /tmp/llmgw-tutorial-policy.headers
unset LLMGW_API_KEY LLMGW_BASE_URL
```

## 怎么证明做好了

- 公开模型调度策略已按需生效（含 `0%` 兜底位），刷新后队列顺序仍由服务端一致返回。
- 「转接上游」卡片显示启用、密钥已配置且无明文，挂入公开模型后线路数仅增加 1；审计可按 Exchange ID 定位。
- PromptPolicy 有当前版本与历史版本，回滚会生成新的当前版本；非 dry-run 请求详情的「路由」页签只展示 `policy id`、`version` 与 `hash`。

## 翻车了怎么补救

- **Exchange 提示缺少通讯密钥或地址被拒**：这里填的是外部上游通讯密钥（教程桩用 `tutorial-stub-only`），不是租户 Key；检查常规接口是否用了 HTTP/HTTPS、豆包流式 ASR 是否用了公网 `wss://`，且 DNS 返回的全部地址均非私网/保留 IP。
- **WSS 保存成功但调用失败**：确认上游 TLS 证书覆盖 URL 原始主机名，且公网 IP 无代理/重定向要求。
- **PromptPolicy 页没有保存按钮或请求里没看到策略证据**：只有 Owner/Admin 能改策略；并且只有 `chat`/`vision` 的**非 dry-run** 请求才应用策略，Quickstart 安全测试会在应用策略前结束。
- **保存提示版本冲突（409）**：保留草稿内容，重新加载最新版本后再人工合并提交，不要盲目覆盖。

## 本篇小结

权重与 `0%` 兜底位管稳并发，Exchange 把异构/WSS 协议收编成标准线路，PromptPolicy 把 `chat/vision` 统一要求版本化并杜绝正文入日志。

## 下一篇

点击 [[7. 日常盯流量：按任务折叠日志、筛选与语音临时扩容]]，掌握新版请求记录页的高效盯盘方式。
