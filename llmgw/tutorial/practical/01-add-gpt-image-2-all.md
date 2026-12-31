# 实战 01：建立视觉创作公开模型分层目录

这篇实战把视觉创作的模型选择与上游配置拆开。视觉创作只看到稳定的公开模型标识，例如 `image2`、`nanobanana-2` 和 `nanobanana-2-lite`；供应方名称、真实模型标识、Endpoint、协议、3 口袋与通讯密钥全部留在 Gateway。

## 先理解两层目录与三层名称

| 层级 | 示例 | 谁使用 |
|---|---|---|
| 系统内置标准服务（`builtin_service`） | `default-*` 稳定业务入口 | 不希望随底模升级改代码的业务 |
| 对外原始型号（`pinned_model`） | `image2`、`nanobanana-2` | 精确指定型号的视觉创作等应用 |
| 上游线路（Offering） | OpenAI 直连、OpenRouter、Google 直连 | Gateway 路由器 |
| 上游模型标识 | 供应商文档中的真实 model id | Gateway 协议适配器 |

PublicId 由本租户维护，应该稳定。上游标识升级或下线时，只需调整线路或使用「一键替换」（先预览 `dryRun` 再执行），不要求视觉创作发版。

## 开始前检查

- 当前角色是 Owner 或 Admin。
- 测试和正式环境使用不同的上游通讯密钥，主力上游建议在「上游 → 供应方 → 管理口袋」配好 1 号主力 / 2 号超限 / 3 号兜底口袋轮换。
- 上游模型标识从供应商当前官方文档复制，不用公开模型名猜测。
- 接入生图上游前先查看「上游 → 生图契约」（`/platforms?view=imagegen`）与「模型名录」（`/platforms?view=catalog`），确认必填参数与端点形状。

## 跟我做

1. 进入「路由 → 上游」（`供应方` 与 `上游模型` 页签），创建或复用真实上游。每条上游记录必须有准确协议、Base URL、真实模型标识和图片生成能力；密钥保存后只显示指纹或已配置状态。
2. 进入「路由 → 公开模型」（`/logical-models`），新增 `image2`，类型选“图片生成”，分层选择对外原始型号（`pinned_model`）或业务所需的系统内置标准服务（`builtin_service`），并把 `visual-agent.image.text2img::generation` 加入可用调用方。
3. 同样新增 `nanobanana-2` 和 `nanobanana-2-lite`。显示名面向用户，PublicId 保存后不要随供应商版本变化频繁改名。
4. 选中每个公开模型，在右侧「上游线路」添加已配置好的上游模型。OpenRouter 专用图片 API 的协议填 `openrouter-image`，Endpoint path 默认留空，由协议自动生成；其他供应商按其真实接口选择协议。
5. 设置启用状态、优先级、权重与口袋绑定；关键模型可以绑定两条不同供应方的线路，并在「调用契约」页签核对推荐入口、必填参数与禁止误传参数。
6. 回到视觉创作刷新模型选择器，分别选择每个新模型完成一次文生图和一次带参考图生成，再到「工作区 → 请求记录」用「按任务 / 逐条」核对实际供应方、模型、Endpoint 与结果。

## 推荐的测试目录

| PublicId | 显示名 | 适合绑定的上游示例 |
|---|---|---|
| `image2` | GPT Image 2 | OpenAI 直连和 OpenRouter 的同能力供给 |
| `nanobanana-2` | Nano Banana 2 | Google Gemini 3.1 Flash Image 和兼容代理 |
| `nanobanana-2-lite` | Nano Banana 2 Lite | Google Gemini 3.1 Flash Lite Image 和兼容代理 |

模型 id 仍以保存当天的官方文档为准。OpenRouter 的模型目录和上游路由会持续变化，只能作为上游线路来源，不能成为应用的长期模型目录。

## 看到什么算成功

- 公开模型页有三条启用记录，分层清晰，PublicId 不含供应方或 Endpoint 信息。
- 每条记录的调用方可见范围明确，无权限调用方不会看到它们。
- 可以在列表直接看到每项「当前对照上游型号」，且「调用契约」页签准确列出入参与回退头。
- 上游密钥未出现在列表、日志、截图或教程中。

## 常见失败

- PublicId 保存冲突：同一租户内 PublicId 唯一，复用已有记录，不创建大小写不同的重复项。
- 视觉创作看不到记录：检查模型类型、启用状态、调用方可见范围，以及是否已绑定启用线路。
- 上游模型 id 找不到：这是供应方或上游模型配置问题，不要通过改 PublicId 掩盖。
- OpenRouter 返回输入 token 或输出模态错误：专用图片模型误走了旧聊天协议，改为 `openrouter-image` 并保持 Endpoint path 为空后重新验证。
- OpenRouter 返回 HTML 或“响应解析失败”：检查是否在 Base URL 为 `/api` 时又手填了 `images`，导致请求网页 `/api/images`；清空 Endpoint path 后重新验证。
- 仍想找旧版模型池菜单：旧 `/pools` 已并入「公开模型」（`/logical-models`），只需维护公开模型与上游线路即可。

## 官方参考

- [OpenRouter Provider Routing](https://openrouter.ai/docs/guides/routing/provider-selection)
- [OpenAI Image Generation](https://platform.openai.com/docs/guides/image-generation)
- [Google Gemini Image Generation](https://ai.google.dev/gemini-api/docs/image-generation)
