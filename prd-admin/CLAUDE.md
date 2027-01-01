# prd-admin — React 18 管理后台 (Vite, TypeScript, Zustand, Radix UI)

```bash
pnpm install --frozen-lockfile
pnpm dev          # Dev server (port 8000, proxies /api → localhost:5000)
pnpm build        # tsc && vite build → dist/
pnpm lint         # ESLint
pnpm tsc --noEmit # Type check only
pnpm test         # vitest
```

构建问题先核对模块 `packageManager`、锁文件、CI 的安装设置与实际 `pnpm --version`。启动脚本、CI 基础版本和最终选用版本可能不同，记录运行结果再判断兼容性。

## 按行为查专项约束

新页面、行内实现、跨模块修改与没有文件变化的交互评审也适用。下列文件均在仓库根 `.claude/rules/`。即使文件名未命中，涉及行为时也要读取。

- 画布缩放与拖动查 `gesture-unification`。Modal、Drawer、Popover、Toast 查 `frontend-modal`。预览和结果布局查 `content-fills-canvas`，生成与等待查 `artifact-is-experience`。
- 新增或删除枚举、联合类型和注册项查 `enum-ripple-audit`。能力清单与提示词查 `no-rootless-tree`。调用模型查 `llm-gateway`，中大型 AI 功能再查 `ai-model-visibility`。
- 指标首屏查 `conclusion-before-numbers`，自动演示查 `demo-causality-contract`，表单、导入与就地编辑查 `minimal-user-input`、`zero-friction-input`、`anti-detour`。页面外壳和空状态查 `full-height-layout`、`guided-exploration`。交付按根规则 §8 保留真实路径、双主题、移动端与产物证据。

## 已注册共享组件（页面设计只有一套标准：先读 [`.design/map-admin/`](../.design/map-admin/rules.md) 和 `map-design` 技能）

| 组件 | 路径 | 数据源 |
|------|------|--------|
| `ModelTypePicker` | `components/model/ModelTypePicker.tsx` | `lib/appCallerUtils.ts → MODEL_TYPE_DEFINITIONS` |
| `ModelTypeFilterBar` | `components/model/ModelTypePicker.tsx` | 同上 |
| `UserSearchSelect` | `components/UserSearchSelect.tsx` | `getUsers()` API（自动获取）或外部传入 `users` |
| `useSseStream` | `lib/useSseStream.ts` | 通用 SSE 流式 hook（连接管理、认证、状态追踪） |
| `ListDisplayOptions` / `SegmentPills` / `ToolbarPopover` | `components/design/` | 网页创作与海鲜市场共用显示面板、分段选项和锚定入口；页面传入业务选项，附加筛选通过 children 扩展，避免各页另写样式 |
| `Breakdown` / `FigureRow` | `components/charts/Breakdown.tsx` | 一组数各占多少、一排关键数字；颜色跟主题走。echarts 画布读不到主题变量，简单占比优先用它 |
| `useListDisplayPreferences` | `hooks/useListDisplayPreferences.ts` | 排序和卡片尺寸等设备本地 UI 偏好；页面使用独立 key，已有页面保留原 key，失效选项回退默认值 |
| `SsePhaseBar` | `components/sse/SsePhaseBar.tsx` | 阶段状态栏（连接中/分析中/完成/失败） |
| `SseTypingBlock` | `components/sse/SseTypingBlock.tsx` | LLM 打字效果区块（原始流式输出展示） |
| `SseStreamPanel` | `components/sse/SseStreamPanel.tsx` | 组合面板（PhaseBar + TypingBlock + 业务内容） |
| `AiComposer` / `AiComposerFrame` | `components/design/AiComposer.tsx` | AI 问答、长稿、局部改写和富文本统一使用框内发送与原位停止。权限、引用和确认由宿主提供 |
| `AiSidebar` / `AiTranscript` | `components/design/AiSidebar.tsx`、`components/streaming/AiTranscript.tsx` | 侧栏调宽、手机单面板与独立消息滚动 |
| `AiAnswer` / `StreamingText` | `components/streaming/` | Markdown 正文和纯文本都按新短句渐显。页面不另设打字机或闪烁光标。见 `doc/rule.frontend.streaming-text.md` |
| `DocBrowser` | `components/doc-browser/DocBrowser.tsx` | 左右分栏阅读或编辑页面必须先复用此受控组件。省略写回调即只读。私库编辑参考 DocumentStorePage，分享页参考 LibraryShareViewPage（`created-desc` 与 `?entry=`），更新中心参考 WeeklyReportsTab（`cards` 与 NEW 徽章）。按组件契约选 `sortMode`、`appearance`、`isEntryFresh`、`sidebarHeader`。留债条件见 `https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.knowledge-base.md「知识库文档阅读器」` 和 `https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.report-agent.md「周报 Agent 详情页」`。 |

## 请求封装

新 `services/real/*.ts` 先读 `prd-admin/src/services/real/apiClient.ts`：`apiRequest` 的 body 传原始对象；FormData 用直接 fetch；响应判断 `res.success`，错误取 `res.error?.message`。
