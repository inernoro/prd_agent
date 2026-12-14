## 可操作的框架示例

示例使用正式 CDS Web 中的组件和主题。各入口固定到同一份私有示意稿版本。

- [示意稿件](https://console.example.org/design?project=prd-agent&design=DSN-40F72C21&version=1&tab=preview&screen=example-desktop)
- [组件陈列](https://console.example.org/design?project=prd-agent&design=DSN-40F72C21&version=1&tab=preview&screen=components-desktop)
- [桌面导航](https://console.example.org/design?project=prd-agent&design=DSN-40F72C21&version=1&tab=preview&screen=navigation-desktop)
- [手机导航](https://console.example.org/design?project=prd-agent&design=DSN-40F72C21&version=1&tab=preview&screen=navigation-phone)
- [监控模块](https://console.example.org/design?project=prd-agent&design=DSN-40F72C21&version=1&tab=preview&screen=monitor-desktop)
- [交付与可复用源码](https://console.example.org/design?project=prd-agent&design=DSN-40F72C21&version=1&tab=delivery)

「组件陈列」可操作主要状态并复制实际运行的 React 源码。「交付」可下载完整文件和验收截图。
在固定源码与依赖上可重复生成同一份 HTML。重复写入现有相同输出会返回 unchanged。
示例保留 CDS 主按钮和橙色背景，暗色文字沿用交付源码中的深色前景。浅、深色文字对比分别实测为 4.86:1 和 7.10:1。

## 公共组件来源

- `ConsoleLayout`、`AppShell`、`TopBar`、`AppRail` 与手机菜单组成 CDS 公共壳。桌面与手机从同一份 `RailNav` 渲染主导航，按路由与权限显示入口和高亮。新增模块内容由壳体承载。[公共壳源码](https://github.com/inernoro/prd_agent/blob/7f0f6e9ff3798985a79e55f64d6ea928b67452df/cds/web/src/components/layout/AppShell.tsx)
- 系统设置使用公共壳，桌面分组目录与手机 `SettingsDirectory` 连接同一组设置页签。选择权限总览可直接核对两端。[系统设置实站](https://console.example.org/cds-settings#identity) · [手机目录源码](https://github.com/inernoro/prd_agent/blob/7f0f6e9ff3798985a79e55f64d6ea928b67452df/cds/web/src/pages/cds-settings/SettingsDirectory.tsx)
- 项目、分支和代码审查的页面容器、筛选和控件以正式站为参照。各模块按任务保留已有的列表、卡片与详情布局。[项目](https://console.example.org/project-list) · [分支](https://console.example.org/branches/prd-agent) · [代码审查](https://console.example.org/code-reviews)

## 模块差异样例

监控使用同一个公共壳，并在 `TopBar` 中部放入 `MonitorViewNav`。服务工作区有自己的密度档、筛选、状态符号和健康矩阵。监控的局部调色和断点在该模块内取用，公共主题的状态色保持原有语义。设计稿应把这类规则记录为模块差异。[监控实站](https://console.example.org/status) · [监控入口源码](https://github.com/inernoro/prd_agent/blob/7f0f6e9ff3798985a79e55f64d6ea928b67452df/cds/web/src/pages/StatusPage.tsx) · [监控工作区样式](https://github.com/inernoro/prd_agent/blob/7f0f6e9ff3798985a79e55f64d6ea928b67452df/cds/web/src/pages/status/monitor-workspace.css)

## 自由画板与沙箱画框组件约定（V5 新增）

- **同库双形态卡片（`.dw-card`）**：左顶角固定类型胶囊（设计稿蓝标 / 画板紫标含画面张数），缩略图区展示微缩界面结构或点阵多画框排布，底栏展示作者首字、版本/画板号与单向推导引用胶囊（`引自画板 BRD-*` / `被 DSN-* 引用`）。
- **无边框 2D 点阵画布与三组悬浮胶囊（`.db-canvas-stage`）**：左上排布胶囊（一行并排 / 双排矩阵 / 自由错落）、右上动作胶囊（导入 HTML/.dc.html、演示 Present、深链与嵌入、导出/Handoff、规范）、底部居中 FigJam 缩放与抓手胶囊（交互与摆位 / 抓手 Space / 缩放步进 / 适应全部 / 100% / 画面计数）。
- **独立沙箱 HTML 画框（`.db-frame-node` + `iframe.db-frame-iframe`）**：顶部拖拽把手显示编号、标题、标准视口断点宽度切换（375/430 或 560/760/920）、帧深链与单帧聚焦；下部视口采用 `sandbox="allow-scripts"` 隔离渲染完整自包含 HTML。
- **全窗口沉浸演示舞台（`.db-present-theater`）**：激活 `mode=present` 时收起左侧全局导航轨，顶部居中帧切换胶囊条，中央聚光灯舞台展示当前沙箱画框，支持键盘 `← / →` 切帧与 `Esc` 退出。
