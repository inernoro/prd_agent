# CDS (Cloud Dev Suite) 模块约束

> Node/Express 分支预览部署工具。代码在 `cds/` 内自洽，Dashboard 使用 React。

---

## 0. 禁止 Emoji

遵守根规则 §0，HTML、JS 字面量、按钮、提示、API 文案、提交及文档一律使用文字或 SVG。React 使用 `lucide-react`，旧版参考 `ICON.*`。

**CDS 图标**只改 `src/widget-v13/cds-hole.js`。在仓库根运行 `pnpm -C cds brand:sync` 导出静态帧并一并提交，`pnpm -C cds brand:check` 核对同步。不要手改静态帧或另存 favicon。

部署或预览异常按[跨系统故障归因原则](../.claude/rules/external-cause-first.md#跨系统故障归因)核对同一部署记录，从实际制品、运行节点和路由追到浏览器可用的版本。

## 构建 & 运行

进入 `cds/` 后按需使用 `./exec_cds.sh`。`init` 首次安装并配置，`start` 构建启动，浏览器验收优先 `start --fg`。仅在获准且确认服务归属后重启。类型检查用 `pnpm tsc --noEmit`。`cds/web` 的 `lint` 脚本仅回显时，标注未执行静态检查。迁移参考 [迁移计划](../doc/plan.cds.web-migration.md) 与 [交接指南](../doc/guide.cds.web-migration-runbook.md)。

| 目录 | 是什么 | 改动方式 |
|------|--------|----------|
| `cds/web/` | React + Vite + TS + Tailwind + shadcn/ui（**新功能写这里**） | `cd cds/web && pnpm dev`（HMR）；`pnpm build` 出 `cds/web/dist/`；启动脚本会自动 build |
| `cds/web-legacy/` | 旧 HTML/JS/CSS | 仅供功能对照，不提供运行时页面，保留至明确获准删除。 |

URL 路由优先级：`/api/*`（含复活接口 `POST /api/factory-reset`） > React SPA 兜底（`server.ts` 的 `installSpaFallback()` 注册 `app.get('*')`）。**React Router 是 dashboard 唯一权威**：所有非 API 的 HTML 路由都由 Vite bundle 服务，旧 `.html` 文件名只保留显式 redirect，**不存在 legacy 静态 fallback**（`web-legacy/` 不再被服务，仅作代码对照层）。

路由清单以 `cds/web/src/App.tsx` 的 `<Route>` 表为准（本文件不维护副本，避免漂移）。`/settings.html?project=<id>` 等兼容入口会重定向到对应 React 路由。

删除 legacy 代码有单独确认门槛：`cds/web-legacy/` 当前仍是功能对照层，特别是 `web-legacy/app.js` 里的容量、集群、活动流、拓扑详情等运维能力。除非用户在当前对话里明确确认可以删除，否则不要删除 `web-legacy/`、旧 HTML 或旧 JS；先按 `doc/plan.cds.web-migration.md` 的 Week 4.5 做功能差距收敛。

新初始化默认使用 MongoDB split store：`CDS_STORAGE_MODE=mongo-split`。`state.json` 只作为旧数据迁移入口，不再作为新业务默认存储；fresh install 不应自动生成空 `default` 项目。

核心链路优先级高于边缘设置：选择 GitHub 仓库 → 创建项目 → clone → detect stack → 自动 BuildProfile → 分支预览。`POST /api/projects/:id/clone` 已负责 clone 后 detect/profile；GitHub clone URL 创建项目时会自动记录 `githubRepoFullName`，首次 webhook 回填 `githubInstallationId`。后续迁移不得把这些步骤重新变成手动配置。

---

## 强制规则

### 0. 浅色主题使用浅底深字

弹窗、代码块、YAML 预览、SSE 日志和进度面板等所有表面，浅色主题下都使用浅底深字，确保阅读对比度。背景与文字使用主题变量（如 `--bg-terminal`、`--text-primary`），在浅色和深色主题中实测。禁止以下写法。

- `background: #0a0a0f` / `#0b0b10` / `#1f1d2b` 之类的字面量
- `color: #e8e8ec` / `#cbd5e1` / `#fff` 之类的字面量
- 在 `[data-theme="light"]` 块里把 `--bg-*` 定义成暗色

提交前检查清单见仓库根 `.claude/rules/cds-theme-tokens.md` 顶部。

### 0.1. API label 全量覆盖（Activity Monitor 必须可读）

CDS Dashboard 左上角 Activity Monitor 展示 AI/用户每一次 `/api/*` 调用。**每条 `/api/*` 路由必须在 `cds/src/server.ts` 的 `resolveApiLabel()` 里有中文 label**（通过 staticMap 精确命中，或 patterns 正则命中）。没有 label 的路由在面板上只显示裸 URL（如 `api/me`），用户看不懂 AI 在干啥。

**硬性要求**：
- 新增 `router.get/post/put/delete/patch('/xxx', ...)` 时，同步在 `resolveApiLabel()` 里加条目
- 启动时 `auditApiLabels(app)` 会扫遍 Express 路由表，对缺失 label 的路由打 `[api-label]` warning。CI / 本地开发时看到这个 warning 必须立刻补上
- `:param` 动态路由走 `patterns: Array<[RegExp, string]>`；纯静态路径走 `staticMap`

**命名风格**：中文动词开头，6 字以内最佳：
- 推荐 `获取构建配置` / `列出远程分支` / `批准导入` / `停止分支服务`
- 避免 `build-profiles 查询` / `get remote branches` / `branches stop API`

### 1. 按钮图标尺寸（icon-to-button ratio ≥ 55%）

图标过小会削弱可读性，例如 36×36 容器里的 14×14 SVG。以下保留设计表原始尺寸。

| 按钮外框 | 最小 SVG 尺寸 | 比例 |
|---------|--------------|-----|
| 28×28 (xs) | 16 | 57% |
| 32×32 | 18 | 56% |
| 36×36 (默认 `.icon-btn`) | 20 | 55% |
| 40×40 | 22 | 55% |
| 44×44 (touch target) | 24（历史记录） | 约 54.5%，低于 55% |

44×44 与 24 的组合和比例门槛不一致，不作为通过样例。保留原尺寸和门槛，是否允许例外由设计负责人决定。其余尺寸优先继承样式类，`.icon-btn svg` 默认 20px，避免行内尺寸覆盖。

有特殊尺寸需求（比如 sidebar 缩略 icon）再用 `style="width:14px;height:14px"` 覆盖，**但必须同步调小容器**，保持 ≥55% 比例。

例如 34px 按钮配 18px SVG 约 53%，未达标。40px 配 22px 为 55%，达标。

### 2. Flex 折叠容器必须 `min-height: 0`

Flex 子元素默认 `min-height: auto`，会阻止 `max-height: 0` 的收缩生效。
任何"展开/收起"的 flex 面板（侧栏、抽屉、手风琴）**必须**同时设：

```css
.collapsible {
  max-height: 0;
  min-height: 0;        /* ← 少了这行就永远收不下去 */
  overflow: hidden;
  transition: max-height 260ms;
}
.collapsible.open { max-height: 480px; }
```

详见仓库根 `.claude/rules/frontend-modal.md` 第 3 条。

### 3. 主题 token 双写 + 禁止暗色 fallback

所有 `--bg-*` / `--text-*` token 必须在 `cds/web/src/index.css` 的 `:root` 和 `[data-theme="light"]` 同时定义。需要维护旧版对照层时，`cds/web-legacy/style.css` 遵循相同约束。
禁止 `var(--x, #darkColor)` 这种兜底色——缺定义时直接 `transparent` 或不写 fallback。

详见仓库根 `.claude/rules/cds-theme-tokens.md`（含完整 token 表 + z-index 分层表）。

### 4. Bridge 操作（`cds/src/routes/bridge.ts`）

> 暂停状态（2026-05-28）：Bridge HTTP 轮询默认关闭。除非显式设置 `CDS_BRIDGE_ENABLED=1`，Widget 不会轮询 `/api/bridge/*`，Dashboard 也不主动查询 Bridge 状态。

Agent 通过 CDS 操作用户浏览器的规范见仓库根 `.claude/rules/bridge-ops.md`：
- 端点 `POST /api/bridge/command/:branchId`（branchId 在 URL **不**在 body）
- 每条指令必须带 `description`（中文，用户可见）
- 登录后页面跳转用 `spa-navigate` 不用 `navigate`（避免 token 丢失）

---

## 相关规则速查

行内弹窗与新增画布分别查 `frontend-modal.md`、`gesture-unification.md`。设置表单查 `minimal-user-input.md`，状态面板查 `conclusion-before-numbers.md`，生成结果查 `artifact-is-experience.md`。跨模块或没有对应路径时仍按根文件的场景入口读取。

> 模块规则在 `cds/.claude/rules/`，共用规则在仓库根 `.claude/rules/`。

| 规则 | 所在 | 触发范围 | 核心 |
|------|------|---------|------|
| `borderless-surface.md` | `cds/.claude/rules/` | `cds/web/src/pages/**/*.tsx`, `cds/web/src/styles/` | **CDS 无横线表面与交互品味**：减法优先，复用 `.cds-bl-*` 共享原语，禁横竖线与双箭头，返回微高亮锚定，弹窗一步极简配「让 Agent 帮你」栏，成熟核心页改前必先走 `/cds-contrast` 出对照组 |
| `scope-naming.md` | `cds/.claude/rules/` | 任何 UI 文案 / API 路径 / 状态字段 / commit | **强命名规范**：「CDS 系统设置」vs「项目设置」必须明示，禁裸用「设置」「用户设置」「全局设置」 |
| `settings-taxonomy.md` | `cds/.claude/rules/` | 系统与项目设置页签、导航文案 | 复用常用、接入、运行、数据、观测、危险区六组词表，遵循各组适用范围。 |
| `mobile-layout-fallback.md` | `cds/.claude/rules/` | `cds/web/src/**/*.tsx`, `cds/web/src/index.css` | desktop-fill 必须配 mobile-flow 兜底：< lg 从「填满」切到「自然流」（`flex flex-col` + 限高滚动区 + 模态 body 可滚 + 浮层限宽截断），desktop 用 `lg:` 叠回 fill；防止富面板在手机重叠/塌陷/溢出 |
| `gesture-unification.md` | 仓库根 `.claude/rules/` | `cds/web/src/pages/design-workspace/`, 任意 2D 画布 | Mac 触控板双指平移/捏合缩放统一 + 2D 画布持久化、增量 `keepalive` 落盘、`manualPos` 锁定与防越界黑屏铁律 |
| `cds-theme-tokens.md` | 仓库根 `.claude/rules/` | `cds/web-legacy/*.css`, `cds/web/src/index.css`, 新 modal/弹窗 | token 双主题 + 禁暗色 fallback + z-index 表 |
| `frontend-modal.md` | 仓库根 `.claude/rules/` | React 和 legacy 的弹层 | 核实 inline style 尺寸、根挂载和 `min-height: 0` 滚动链，使用 shadcn Dialog 也要核对最终渲染和移动端表现 |
| `bridge-ops.md` | 仓库根 `.claude/rules/` | `cds/src/routes/bridge.ts` | 仅已启用且获准时使用，命令分支 ID 放 URL，中文 description 必填，登录后用 spa-navigate |
| `cds-auto-deploy.md` | 仓库根 `.claude/rules/` | 已 link GitHub 的项目 | push 即部署，不再手动 /cds-deploy |
| `quickstart-zero-friction.md` | 仓库根 `.claude/rules/` | `exec_cds.sh` | 一键启动包办所有依赖 |
| `content-fills-canvas.md` | 仓库根 `.claude/rules/` | `cds/web/src/**/*.tsx`, `cds/web/src/index.css` | 内容填满画布：预览/详情/结果区必须 flex-1 填满占主导，禁小盒子 + 大片留白；高度从外壳（`.cds-workspace--fill`）一路传到产物 |
| `expectation-management.md` | 仓库根 `.claude/rules/` | 任何用户感知的交互/等待/反馈 | 预期管理总纲：让用户随时知道在做什么/还要多久/接下来怎样/变了什么；CDS 的 ETA 等待页、构建进度即其落地 |
