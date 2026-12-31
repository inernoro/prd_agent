# 流式文本动效 · 规则

> **版本**：v3.0 · 2026-12-31 · 适用范围为 `prd-admin` 的 AI 交互

**一句话**：用户在不同页面都能用同样的方式输入、发送、停止并阅读回答。
**谁该读**：设计、开发或验收对话、生成和选区改写功能的同学。
**读完能做什么**：选用合适的输入与输出组件，核对手机换行、停止反馈和长回答滚动行为。

新页面先选容器，再接入共用的输入与回答组件。宿主负责业务参数、可用权限、费用、持久化和后端动作。输入、停止、内容显现和滚动行为由公共组件负责。

## 1. 强制行为

### 窗口和输入

| 使用场合 | 接入点 | 宿主保留的内容 |
|---|---|---|
| 完整对话 | `AiTranscript` 与 `AiComposer` | 历史、会话、新对话、附件和工具 |
| 工作区侧栏 | `AiSidebar` 与 `AskHeading` | 当前资料、范围、实际模型、关闭入口 |
| 网页、知识库与录音 | `ContextAsk` 或 `RecordingAskComposer` | 范围、选中内容、引用、作者权限和技能 |
| 选区改写 | `MicroReplace` 与 `AskField` | 选区定位、差异预览、确认应用和撤回 |
| 图像引用和富文本 | `AiComposerFrame` | 原编辑器、粘贴、引用标记和光标位置 |
| 长稿和表单 | `AiComposer` 的 `manuscript`、`multilineOnly` 或 `submitOnModifier` | 参数、源材料、修改范围和费用确认 |

- 单行输入区高 54 px。发送图标所在区域高 36 px，按钮可点区域至少 44 × 44 px。输入多行向上增长，普通问答超过四行后内部滚动。长稿可以手动调高。
- 发送和停止共用输入框内的同一个按钮。停止等待、结束接收和取消服务器任务的文案要与接口能力相符。正在提交且无法撤销时保留进度反馈。只有收到终态才能宣告后台任务已停止。
- `disabled` 控制发送，`blocked` 控制编辑。选技能只加入上下文，既可直接按发送，也能补充文字。允许附件独立发送的页面同理。中文选词、长按回车、快捷候选与触屏软键盘不能误发。
- 普通问答在电脑上用 Enter 发送，Shift + Enter 换行。长稿和手机的普通回车换行。写入、采用、发布、付费批量操作保留明确的确认动作。
- 侧栏支持拖动和键盘调宽。缩窄屏幕只限制显示宽度，恢复时沿用原偏好。手机优先使用单面板。主内容、工具和输入区分别滚动，不能互相盖住。
- 覆盖正文的助手窗口、菜单与贴底提问区使用 `bg-token-dialog` 或自带实底的 `surface-popover`。深色主题中的 `bg-token-card` 是半透明色。检查两种主题时，换一段高对比的底层文字，确认前景始终清晰。
- 输入区里的稿件、尺寸、风格和语音菜单使用 `AiComposerPopover`。触屏轻点弹层外部只收起菜单，同一次点击不能触发底页的返回或发送。验收时应等页面停稳，再核对地址、草稿和可点击状态。
- 双栏改为上下排列时，输入区和结果区都要铺满可用宽度。用空稿、短句、长文、清空四种状态核对左右边缘。输入区只显示一层焦点提示，手机占位文案不写电脑快捷键。
- 长稿在独立滚动区内粘贴多段内容时，确认最下方的生成按钮仍可点击。只有在稿末输入且文本框增高时才按需滚动。回看前文、清空和后台回填时保持阅读位置。全屏装饰层须限制在视口内，用 PageDown 和 End 验证页面不会滚入空白区。

### 输出

- Markdown 正文使用 `AiAnswer`。专业内容可从 `MarkdownContent` 接入，保留代码、表格、公式、图表和引用。纯文本、源文、阶段摘要使用 `StreamingText`。
- 将同一轮的累计全文与 `streaming` 传给组件。默认 `phrase` 将已到达的内容按短句合并，只有新内容渐显。连续无标点时也有刷新上限。完成、停止、报错或正文被纠正时立即同步，旧消息直接展示。默认无光标。系统偏好减少动态效果时保持文字清晰。
- 书写中的 Markdown 与定稿用同一个渲染器。`closeOpenMarkdown` 只在展示层临时补齐未闭合标记。复制、历史、再次提问和确认替换使用原始正文。
- 使用 `AiPending` 或真实阶段反馈首段等待。模型、错误、阶段和最终正文分开呈现。保留已收到的部分。禁止将中断标为成功或让旧请求覆盖新一轮。
- `useFollowAnswer` 根据渲染后的实际高度跟随。用户向上翻阅时停止跟随，回到底部或主动追问时恢复。并排的每个模型单独跟随。
- 一次性端点按能力升级为 SSE。任务仍在后台运行时，关闭窗口只释放当前订阅。

## 2. 共享事实源

| 能力 | 位置 |
|---|---|
| 输入与发送状态 | `prd-admin/src/components/design/AiComposer.tsx` 与 `aiComposer.css` |
| 响应式侧栏 | `prd-admin/src/components/design/AiSidebar.tsx` 与 `prd-admin/src/components/context-ask/ReaderSidebar.tsx` |
| Markdown 正文 | `prd-admin/src/components/streaming/AiAnswer.tsx` |
| 短句合并与滚动 | `prd-admin/src/components/streaming/useReadableStream.ts` 与 `useFollowAnswer.ts` |
| 文本动效 | `prd-admin/src/components/streaming/StreamingText.tsx` |
| 流式中途的 Markdown 补全 | `prd-admin/src/components/streaming/streamingMarkdown.ts` |
| 渲染器身份稳定的参考实现与守卫 | `prd-admin/src/components/file-preview/MarkdownViewer.tsx` |
| 仅用于显式选择光标的预览 | `prd-admin/src/components/streaming/MapCursor.tsx` |
| AI 预览弹窗 | `prd-admin/src/components/streaming/AiPreviewModal.tsx` |
| 前端流式状态 | `prd-admin/src/lib/useAiPreviewStream.ts` |
| 后端 SSE 写入 | `AiStreamingHelpers.WriteSseStreamAsync` |

特殊模式或自定义光标需要明确的产品用途，继续复用公共组件。

## 3. SSE 事件职责

| 事件 | 用途 |
|---|---|
| `status` | 当前阶段和可读提示 |
| `thinking` | 模型支持时的思考增量 |
| `content` | 最终正文增量 |
| `model` | 实际模型信息 |
| `done` | 完成与最终元数据 |
| `error` | 可恢复或终止错误 |
| `heartbeat` | 保持连接和识别断连 |

页面应按事件更新共享状态，不自行解析混合文本协议。

## 4. 禁止事项

- 用 `setInterval` 或 `setTimeout` 模拟模型输出。
- 每次渲染时重新创建 Markdown 的组件函数。这会让旧内容重新播放、清空原生选区并重复初始化公式或图表。自定义渲染器定义在模块层，或按实际依赖缓存，变化的回调可经 ref 传入。
- 裸 `pre` 长时间展示静止文本。
- 在多个页面复制 SSE parser。
- 流结束后仍显示活动光标。
- 用静止的“加载中”替代真实阶段和进度。

## 5. 验收

- 分别在宽屏、320 px 与 375 px、深浅主题检查单行、多行、附件、技能、停止和长按钮。确认按钮未移位、标签完整、键盘不遮住输入区。
- 走通普通发送、加技能不配文字、加技能并补充文字。分别在排队、派发准备、发出请求等待接单和收到首段后停止。停止后重新开始，旧轮次的延迟输出不能串入新内容。
- 对局部改写检查只替换选区、差异可读、取消保留原文和撤回可定位。对长稿检查换行不会提交，对批量生成检查原有确认仍然有效。
- 首个响应前持续展示阶段反馈。
- 增量内容平滑追加，不反复跳动或重置。
- 完成后 Markdown、复制和选择文本正常。
- 取消、断网、服务端错误和模型未绑定均有明确状态。
- 页面刷新后的服务端任务状态可恢复。
- 类型检查、相关测试和至少一条浏览器路径通过。

具体属性和事件类型以共享组件及 Hook 的源码为准。
