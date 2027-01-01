# 15. 端到端实战：从零接入视觉与生图模型并完成闭环验收

## 真实触发场景

视觉创作团队抱怨：“模型下拉里只有一款图，一到高峰就超时或报 429；而且每次加新供应商都要改业务前端代码！”你要在不改视觉前端代码的前提下，从零把 `image2`、`nanobanana-2`、`nanobanana-2-lite` 接到网关，挂好多家不同协议的上游（OpenAI Images、OpenRouter 专用图片 API、Google 原生 `generateContent` 或转接上游），再用新版「按任务」日志和防中断检查完成闭环验收。

## 开始前检查

- 当前角色是 Owner 或 Admin；测试与正式环境使用不同的上游密钥。
- 主力生图供应方建议先在「上游 → 供应方 → 管理口袋」配好 1 号主力 / 2 号超限 / 3 号兜底。
- 动手前先打开「上游 → 生图契约」（`/platforms?view=imagegen`）与「模型名录」（`/platforms?view=catalog`），核对目标供应商的真实模型 ID、必填参数和端点形状，**绝不拿公开模型名去猜厂商 ID**。

## 跟我一步步做

1. **在「上游」登记多条真实生图上游并核对契约**：先在「供应方」建好 OpenAI 直连 / OpenRouter / Google 等连接，再到「上游模型」逐条勾选图片生成能力与真实模型 ID。特别注意：**OpenRouter 专用图片 API 的协议必须填 `openrouter-image`，且 `Endpoint path` 留空**（网关自动生成 `/api/v1/images`；若在 Base URL 为 `/api` 时又手填 `images`，会打到网页 HTML 报解析失败）。

**图 027 从左侧导航进入上游模型页签，不用猜页面地址**

![图 027 从左侧导航进入上游模型页签，不用猜页面地址](https://cds.miduo.org/api/reports/assets/bc2a15f59662bd1d6d9ffe0d70332c853fe92404500e601689853a2410fead04.png)

**图 028 模型列表显示供应方、协议、能力、价格币种和运行统计**

![图 028 模型列表显示供应方、协议、能力、价格币种和运行统计](https://cds.miduo.org/api/reports/assets/1b0a80ab495b7ff961310e09076ddcef2557caed5faf6810c35be5179f13eedc.png)

2. **在「公开模型」建立视觉分层目录**：打开 `/logical-models`，新增 `image2`（GPT Image 2）、`nanobanana-2`（Nano Banana 2）、`nanobanana-2-lite`（Nano Banana 2 Lite），类型选“图片生成”，分层按需选「对外原始型号」（`pinned_model`）或业务统一服务「系统内置标准服务」（`builtin_service`），并把 `visual-agent.image.text2img::generation` 加入可用调用方范围。

**图 033 从左侧导航进入公开模型（原模型池位置已合并至此）**

![图 033 从左侧导航进入公开模型（原模型池位置已合并至此）](https://cds.miduo.org/api/reports/assets/b57af8493b4d98af81f9bf1ffc38e1977ad9ee9d943a868838f9580e36c386b6.png)

3. **给同一公开模型绑定多条异构协议上游线路（Offering 容灾）**：选中 `image2`，主线路挂 OpenAI 直连（优先级 `10`，权重 `100`），备用线路挂 `openrouter-image`（优先级 `20`，若厂商模型名不同填“上游模型覆盖”）；`nanobanana-2` 挂 Google 原生 `generateContent` 与兼容代理线路；`nanobanana-2-lite` 至少配一条启用线路。网关保存协议无关的 canonical 图片请求，主力 429/超时/5xx 时会在下一次尝试**按备用协议重新组装请求体**（例如参考图改走 `input_references`），不会把前一家 body 原样转发。

**图 038 线路列表逐项展示健康、优先级、协议、能力和价格币种**

![图 038 线路列表逐项展示健康、优先级、协议、能力和价格币种](https://cds.miduo.org/api/reports/assets/2016514decea89d72156a671c2e6eb283c4e1863ee99cbea009d6d400fa9017a.png)

4. **做一次免费边界检查并核对「调用契约」**：在视觉创作刷新模型选择器，确认只看到 `image2`、`nanobanana-2`、`nanobanana-2-lite` 等 PublicId，**不泄漏供应方名称、Endpoint 或口袋名**；用无该功能权限的账号登录确认不可见；必要时在公开模型「调用契约」页签核对必填与禁用参数。

**图 112 模型独立详情页集中展示真实 Provider、能力、路由和最近活动**

![图 112 模型独立详情页集中展示真实 Provider、能力、路由和最近活动](https://cds.miduo.org/api/reports/assets/86ba6dfde76ed6625ac78c49922feb465aec92795acbe502cea1f623f7013a87.png)

5. **发最小真实生图请求，并在「按任务」日志验收闭环**：选 `image2` 用无敏感短提示词只生成一张图，记下 `requestId`。进「请求记录」（`/logs`）验证：
   - 「按任务」把同执行 ID 的步骤折成一组；切页回来无感增量刷新保留筛选和滚动位；
   - **统计与缩略图**：输出显示真实返回图片数与平均每张耗时；「请求与响应」先显示异步抓存后的安全缩略图、媒体类型与大小，**不把超长 Base64 直接塞进日志正文**；
   - **路由与费用**：详情「路由」同时记录 `LogicalModelId`、`OfferingId`、`GatewayTransport: http`、实际协议与口袋/切换轨迹（若走 `openrouter-image` 应见 `/api/v1/images`）；费用按 `usage.cost` 或单价快照区分实际/估算，CNY/USD 分币种展示，缺价保持未计价。

**图 114 Provider 独立详情页分区展示连接、模型和最近活动**

![图 114 Provider 独立详情页分区展示连接、模型和最近活动](https://cds.miduo.org/api/reports/assets/88b5f4e9a8f611259a3b37231bebd3bc9e7abd018cf82fa49b50ebe834817f57.png)

**图 115 App 独立详情页分区展示身份、路由、治理和最近活动**

![图 115 App 独立详情页分区展示身份、路由、治理和最近活动](https://cds.miduo.org/api/reports/assets/e38e4a3e27ae158758766fa4a44da5efaa44ae25b3da11bee11ac6b4a7d5e58d.png)

6. **验证容灾回退与安全回滚**：在测试环境用可控假上游模拟主线路 429/503，确认同一 `PublicId` 下自动切换至第二条 `OfferingId`；若新上游不稳定，禁用新公开模型或用「一键替换」（先 `dryRun` 预览）切回上一稳定上游，**绝不要靠删除供应方或清空口袋回滚**。

**图 029 点击“添加模型”进入模型配置**

![图 029 点击“添加模型”进入模型配置](https://cds.miduo.org/api/reports/assets/ed1a81cbe5603a2983950bb1d01160426dd59320aa052f033aa4bc56d7a885e2.png)

## 怎么证明做好了

- 视觉创作模型选择器呈现 `image2`、`nanobanana-2`、`nanobanana-2-lite`，无供应方/Endpoint 泄漏，无权限角色看不到。
- 真实生图 `requestId` 在「按任务」日志同时拥有 `LogicalModelId`、`OfferingId`、真实图片数、异步安全缩略图与可解释路由。
- 模拟主线路故障时 `PublicId` 不变而上游尝试成功切到备用协议线路；费用口径无假 `0`。

## 翻车了怎么补救

- **OpenRouter 返回“没有支持图片输出的端点”或输入 token 错**：把误用的旧 `openrouter` 协议改为 `openrouter-image` 并清空 `Endpoint path`。
- **上游返回 HTTP 200 但正文是 HTML**：Base URL 含 `/api` 时又手填了 `images`，清空 `Endpoint path` 重试。
- **日志正文出现超长 Base64**：后台异步图片抓存未完成，检查抓存任务与资产存储配置，别让浏览器直接渲染整段 Base64。
- **选了一个模型却命中另一个 `PublicId`**：除非显式携带 `X-Gateway-Model-Fallback: auto` 并看到回退响应头，否则属于解析缺陷，立刻停发排查。

## 本篇小结

应用永远只认稳定 `PublicId`，网关负责跨协议重组请求、多上游 Offering 容灾和缩略图脱敏留痕——这是接入视觉与生图模型的标准范式。

## 下一篇

点击 [[16. 核心术语速查、旧路径迁移对照与高频接口清单]]，收下最后一张速查地图与每周 5 分钟例行巡检清单。
