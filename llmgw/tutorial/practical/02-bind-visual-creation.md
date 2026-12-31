# 实战 02：给公开模型绑定多条上游线路

公开模型只是应用可见目录。真正能发请求，还需要至少一条启用的上游线路；为了防断流，关键模型建议绑定两条由不同供应方或不同 Endpoint 承载的线路，同时在供应方内配好 3 口袋轮换。

## 配置原则

- 一条上游线路只指向一个 Gateway 已拥有的上游模型或转接上游（Exchange）。
- 同一公开模型的多个线路应提供可替代的业务能力，不要把完全不同的产品混在一起。
- 协议、上游模型覆盖、并发与 RPM 属于线路，不属于视觉创作。
- 主备顺位容灾（`priority`）适合保护缓存与明确主备；权重负载均衡（`weighted`）适合多个稳定上游分担流量（滑到 `0%` 即成为池内宕机兜底位）。

## 跟我做

1. 打开「路由 → 公开模型」（`/logical-models`），选中 `image2`。
2. 在「上游线路」新增主线路，目标选择 OpenAI 直连模型，协议按模型配置，优先级填 10，权重填 100，并填写供应商允许的最大并发和每分钟速率。
3. 新增备用线路，目标选择 OpenRouter 或另一条兼容 Endpoint，优先级填 20。若使用 OpenRouter 专用图片 API，协议填 `openrouter-image`，Endpoint path 默认留空；Gateway 会自动生成 `/api/v1/images`。若真实上游模型名不同，在“上游模型覆盖”填写供应商精确 id。
4. 为 `nanobanana-2` 配置 Google 原生线路和一条兼容代理线路。Google 原生请求使用 `generateContent`；OpenRouter 专用图片 API 使用 `/images`，参考图放在 `input_references`；其他代理也可使用 OpenAI Images 或转接上游。不要要求不同上游使用相同 wire shape。
5. 为 `nanobanana-2-lite` 至少配置一条启用线路。测试环境如果还没有可信备用上游，保留单线路并如实记录，不要拿无效地址凑数量。
6. 核对「调用契约」页签确认必填、可选与禁止误传参数，再回视觉创作刷新模型选择器。列表项应是三个公开模型，而不是多个供应方或真实上游 id。

## 为什么不同协议也能回退

视觉创作提交 prompt、尺寸和参考图等业务信息。Gateway 保存协议无关的图片请求，在每次尝试前分别构建 OpenAI Images、OpenAI multipart、OpenRouter `/images`、Google `generateContent` 或 Exchange 请求。首个上游 429、超时或 5xx 时，下一次尝试会重新构建请求，不会把前一个供应商的 body 原样转发。

## 看到什么算成功

- `image2` 和 `nanobanana-2` 各有至少两条启用线路，目标、协议、优先级和限额可区分。
- 视觉创作显示多个公开模型，列表不泄漏线路数量、密钥或 Endpoint。
- `visual-agent.image.text2img::generation` 能看到这些模型，未授权调用方默认看不到。
- 无需为每家供应方复制一套旧式配置组合。

## 常见失败

- 公开模型有记录但列表不显示：没有可用线路，或全部线路已禁用、口袋全耗尽。
- 保存线路返回 404：目标上游模型或转接上游不属于当前租户，Gateway 会 fail-closed。
- Google 备用收到 OpenAI body：检查线路协议和 canonical 图片请求是否贯通，不能通过硬填 EndpointPath 兼容。
- OpenRouter 返回“没有支持图片输出的端点”或“输入至少需要 1 个 token”：核对该线路是否误用了旧 `openrouter` 协议，应改为 `openrouter-image`。
- 上游返回 HTTP 200 但正文是 HTML：Base URL 为 `/api` 时又手填了 `images`，清空 Endpoint path 即可。
- 接入参数不确定：先到「上游 → 生图契约」核对官方参数矩阵，再回本页保存。
