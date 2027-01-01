# 14. 正式上线前双核验收、小流量灰切与回滚清单

## 真实触发场景

所有功能在测试环境好像都能通了，明天就要切正式流量。如果直接一把梭把全部业务迁上去，最常见两类事故是：某一种协议（比如 Claude 或 Gemini 的流式/图片参数）转换丢字段，或者正式费用报表跟供应商账单对不上。本篇给你上线前最后一道门：**四协议保真 + 费用可信度双核验收 + 单客户端小流量灰切 + 撤旧前后可执行回滚清单**。

## 开始前检查

- 上游供应方（含 3 口袋）、上游模型、公开模型、调用方、PromptPolicy 与 Exchange 均已在隔离环境验证。
- 手里备好 `tutorial.gateway-book::chat` 旧正式 Key 的安全 Secret 与 `tutorial-production-canary` 灰切计划（只切一个本地客户端、发一次公开教程桩请求，不搞大流量压测付费模型）。
- 完整代码合同套件仅由具备 .NET SDK 的验收人员在测试环境执行，普通租户只需完成页面八格零费用 dry-run。

## 跟我一步步做

1. **跑通四协议八格零费用 dry-run**：在「对话」（`/quickstart`）分别为 `chat`（客服组）和 `vision`（内容组）各建一把临时 `test` Key（如 `tutorial-protocol-chat` / `tutorial-protocol-vision`），依次切换 **GW Native / OpenAI / Claude / Gemini** 四个协议点击安全测试，确认全部 8 次都返回独立 `requestId` 且 `upstreamCalled=false`。

**图 063 先选文字对话或图片理解，appCaller 后缀自动同步**

![图 063 先选文字对话或图片理解，appCaller 后缀自动同步](https://cds.miduo.org/api/reports/assets/089d63fa6894e6bef38fb7f9c7ab336258891278174aaf6027cf50973e9607a7.png)

**图 067 点击测试固定使用安全 dry-run，结果必须带 requestId 且未访问上游**

![图 067 点击测试固定使用安全 dry-run，结果必须带 requestId 且未访问上游](https://cds.miduo.org/api/reports/assets/27a28b5293ff82a1ad6e82c6bd75abc592a3e7e6e6e4ecf89592f7318d8db2f1.png)

2. **验收人员加跑四协议合同套件（假上游零费用）**：在仓库根目录执行合同测试，覆盖流式事件、图片、工具与参数保真；记录总数和通过结果。完成后立刻去「接入密钥」撤销步骤 1 的两把临时验收 Key。

**合同套件实跑图：命令、假上游边界和 92/92 结果在同一张证据中**

![合同套件实跑图：命令、假上游边界和 92/92 结果在同一张证据中](https://cds.miduo.org/api/reports/assets/b173c275c109623d1cc5760d90e44466b3e2fe39183ba5d7d1000e76279cb553.png)

```bash
dotnet test prd-api/PrdAgent.sln --no-restore \
  --filter "FullyQualifiedName~GatewayKeyGateContractTests"
```

3. **费用可信度双核自检**：对照「概览」（`/`）、「请求记录」（`/logs`）与「预算与用量」（`/usage`）两边互相核对——`estimated`、`actual`、`unknown`、`reconciled` 四种状态必须分清，**`unknown` 不得写成 `0`，无审计汇率凭证时 CNY 与 USD 不计算差额或合计**。

**图 007 费用可信度分币种显示覆盖率，unknown 不写成 0**

![图 007 费用可信度分币种显示覆盖率，unknown 不写成 0](https://cds.miduo.org/api/reports/assets/09528dceb85219f3e0e4074df5fbf246f0270de2b484a3d21a80db18d946568c.png)

**图 078 estimated、actual、unknown、reconciled 四种证据状态分开显示**

![图 078 estimated、actual、unknown、reconciled 四种证据状态分开显示](https://cds.miduo.org/api/reports/assets/f5ed7ebe9c9602be745412c4a6426955c52a945ae2ea277e945a74c05a6f1d1b.png)

4. **签发 canary 新正式 Key（先保留旧 Key 有效）**：在 `/quickstart` 选「文字对话 / 客服组 / 生产」，Client code 填 `tutorial-production-canary`，保存一次性明文并先跑一次零费用安全测试。

**图 061 Quickstart 从自动 Gateway 地址开始，三步完成首个可审计请求**

![图 061 Quickstart 从自动 Gateway 地址开始，三步完成首个可审计请求](https://cds.miduo.org/api/reports/assets/645624ce183b542039cb6bd3b810ca7a13144fe0a2021122ce87fe559518fc59.png)

5. **单客户端小流量灰切**：用 `read -s LLMGW_API_KEY` 注入 canary 新 Key，拿此前保存的 chat cURL 仅去掉 `X-Gateway-Dry-Run` 头，向公开教程桩发唯一一次请求（完后 `unset`）。在 `/logs` 按新 `ServiceKeyId` 核对 appCaller、实际模型、供应方、耗时、费用状态和 PromptPolicy 证据。

**图 074 每条请求显示模型、Provider、App、token、费用、速度和 key 身份**

![图 074 每条请求显示模型、Provider、App、token、费用、速度和 key 身份](https://cds.miduo.org/api/reports/assets/6905aa13616c5bd2191b0971714064d307f8e9a5d9f543fd302d4c4b3989d1a4.png)

6. **执行回滚检查与旧 Key 收口**：
   - **撤旧之前**：任意指标异常，立刻把本地客户端切回旧正式 Key，撤销新 canary Key 即可无损回滚。
   - **确认全量无旧流量后**：撤销旧 Key，再用隐藏输入法验一次旧 Key 返回 `401`；**撤旧之后**若再出故障，回滚手段是停止异常客户端、撤销异常 Key 并签发新后继 Key（不删共享公开模型或供应方）。

**图 090 Exchange 首屏用三步说明创建映射、加入池和用 requestId 验证**

![图 090 Exchange 首屏用三步说明创建映射、加入池和用 requestId 验证](https://cds.miduo.org/api/reports/assets/7de827d0a2445a72180471bfa9da7691a1ffe65cec8857a3cc196c0f0fc33dd3.png)

## 怎么证明做好了

- 8 格 dry-run（含 `upstreamCalled=false`）与 `GatewayKeyGateContractTests` 全部通过，两把临时协议验收 Key 已撤销。
- 概览、日志、用量三处费用状态与分币种口径完全一致，零假 `0`、零无汇率合计。
- 新 `ServiceKeyId` 唯一标识 `tutorial-production-canary`，撤旧前可回退、撤旧后旧 Key 返回 `401`。

## 翻车了怎么补救

- **dry-run 成功但 `upstreamCalled` 不是 `false`**：立即停测并升级缺陷，这可能触发真实计费。
- **合同套件某协议流式或图片用例失败**：按测试名交研发排查 SSE/转换器，不要在界面上乱找不存在的“关闭安全模式”开关。
- **新旧流量混在一起分不清**：说明业务复用了同一个 Key 或 appCaller，先拆回独立身份再谈切流。
- **撤旧后发现仍有成功请求**：按 `ServiceKeyId` 追查是否漏换了其他 Key，确认异常立即暂停扩大。

## 本篇小结

**故事线 4（团队协作与正式上线）到此收口**。上线前的安全感来自四协议双核、费用不伪算、单客户端灰切和写进纸面的撤旧前后回滚方案。

## 下一篇

点击 [[15. 端到端实战：从零接入视觉与生图模型并完成闭环验收]]，用一个真实多上游视觉/生图案例把全书本领串起来。
