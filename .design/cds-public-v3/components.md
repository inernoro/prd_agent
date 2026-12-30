## 可操作的框架示例

示例使用正式 CDS Web 中的组件和主题。各入口固定到同一份私有示意稿版本。

- [示意稿件](https://cds.miduo.org/design?project=prd-agent&design=DSN-40F72C21&version=1&tab=preview&screen=example-desktop)
- [组件陈列](https://cds.miduo.org/design?project=prd-agent&design=DSN-40F72C21&version=1&tab=preview&screen=components-desktop)
- [桌面导航](https://cds.miduo.org/design?project=prd-agent&design=DSN-40F72C21&version=1&tab=preview&screen=navigation-desktop)
- [手机导航](https://cds.miduo.org/design?project=prd-agent&design=DSN-40F72C21&version=1&tab=preview&screen=navigation-phone)
- [监控模块](https://cds.miduo.org/design?project=prd-agent&design=DSN-40F72C21&version=1&tab=preview&screen=monitor-desktop)
- [交付与可复用源码](https://cds.miduo.org/design?project=prd-agent&design=DSN-40F72C21&version=1&tab=delivery)

「组件陈列」可操作主要状态并复制实际运行的 React 源码。「交付」可下载完整文件和验收截图。
在固定源码与依赖上可重复生成同一份 HTML。重复写入现有相同输出会返回 unchanged。
示例保留 CDS 主按钮和橙色背景，暗色文字沿用交付源码中的深色前景。浅、深色文字对比分别实测为 4.86:1 和 7.10:1。

## 公共组件来源

- `ConsoleLayout`、`AppShell`、`TopBar`、`AppRail` 与手机菜单组成 CDS 公共壳。桌面与手机从同一份 `RailNav` 渲染主导航，按路由与权限显示入口和高亮；窄屏核心创建动作通过 `TopBar.mobilePrimary` 直接留在顶栏右侧，不随次级操作折进 `⋮` 溢出菜单。[公共壳源码](https://github.com/inernoro/prd_agent/blob/7f0f6e9ff3798985a79e55f64d6ea928b67452df/cds/web/src/components/layout/AppShell.tsx)
- **无横线表面共享原语**（`cds/web/src/styles/cds-borderless-surface.css`）：提供 `.cds-bl-toolbar`（无底线贴顶毛玻璃工具条）、`.cds-bl-fill`（浅底无描边搜索/下拉/筛选控件）、`.cds-bl-rail`（同面无竖线左轨）、`.cds-bl-card`（环境影抬升无描边卡片）、`.cds-bl-pill`（浅底无框胶囊）、`.cds-bl-compact-row`（48px 紧凑悬浮行）、`.cds-bl-fold`（无框折叠区）与 **`.cds-touch-target`**（32–36px 精致视觉外观 + 居中 `::after` 透明 `44×44px` Apple HIG 触控热区）。全站模块统一复用该套原语，双主题自动翻转，禁止另起套娃描边样式或把行内次级按钮拉成 48px 肥方块。
- **移动端可视化标尺与全场景标杆库**（草稿 `BRD-F7D9AE` + `DesignFramework` 设计规范页内嵌标本）：内置 375×812 真机壳 1:1 前后对照、热区与基线透视叠层及 MongoDB 工作台/七条硬公约标本，新接入移动端页面与后续场景扩充统一回写此标杆库。
- **紧凑边缘留白刻度**（`cds/web/src/index.css`）：`.cds-main` 固定 `--cds-main-px: 1.125rem`（超宽 `>=1536px` 为 `1.375rem`，窄屏 `<=767px` 为 `0.75rem`）、`--cds-main-pt: 0.75rem`；贴顶模块工具条与满宽工作区不得重复叠加 `--cds-main-pt`。
- 系统设置使用公共壳，桌面无竖线分组目录（`.cds-settings-rail`）与手机紧凑无框目录 `SettingsDirectory` 连接同一组设置页签，内部卡片统一使用 `.cds-bl-card` 与无横线 `DisclosurePanel`。[系统设置实站](https://cds.miduo.org/cds-settings#identity) · [手机目录源码](https://github.com/inernoro/prd_agent/blob/7f0f6e9ff3798985a79e55f64d6ea928b67452df/cds/web/src/pages/cds-settings/SettingsDirectory.tsx)
- 项目、分支、任务中心、报告与验收中心及代码审查均采用满宽无横线表面容器，保留各自成熟的业务布局（如分支 4 列卡阵、详情 4 泳道拓扑、报告按日期平铺与任务 30 天趋势条）。[项目](https://cds.miduo.org/project-list) · [分支](https://cds.miduo.org/branches/prd-agent) · [任务中心](https://cds.miduo.org/task-schedule) · [报告与验收](https://cds.miduo.org/reports) · [代码审查](https://cds.miduo.org/code-reviews)

## 模块差异样例

监控使用同一个公共壳，并在 `TopBar` 中部放入 `MonitorViewNav`。服务工作区有自己的密度档、筛选、状态符号和健康矩阵。监控的局部调色和断点在该模块内取用，公共主题的状态色保持原有语义。设计稿应把这类规则记录为模块差异。[监控实站](https://cds.miduo.org/status) · [监控入口源码](https://github.com/inernoro/prd_agent/blob/7f0f6e9ff3798985a79e55f64d6ea928b67452df/cds/web/src/pages/StatusPage.tsx) · [监控工作区样式](https://github.com/inernoro/prd_agent/blob/7f0f6e9ff3798985a79e55f64d6ea928b67452df/cds/web/src/pages/status/monitor-workspace.css)
