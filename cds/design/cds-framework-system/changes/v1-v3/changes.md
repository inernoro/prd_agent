# 版本差异：V1 → V3

> 程序生成（version-diff.mjs），不要手改。方向：升级。只列净变化：中间版本加了又删的不出现。

## 一、验收项

- 新增 2：`A-13` 全屏五画板全景舞台（?mode=canvas）一次铺开 00–04 五张带三段便签导读卡的画板列，支持一键切换 CDS / MAP / LLMGW 三大系统框架，且显式展示「约束机制 · 当前【宽松】」并可在弹窗内实时切换生效约束。；`A-14` 00 框架首页首屏嵌入实时更新的系统基准截图墙与 1:1 真实外壳快照，逐项陈列 01–05 外壳重要元素硬约定（导航、顶部菜单、视图切换、主内容面、移动壳）、设计初衷边界以及人与智能体双读机器接入契约。
- 删除 0：无
- 改写 12：`A-01`（rule、expected）；`A-02`（rule、expected）；`A-03`（rule、expected）；`A-04`（rule、expected）；`A-05`（rule、expected）；`A-06`（rule、expected）；`A-07`（rule、expected）；`A-08`（rule、expected）；`A-09`（rule、expected）；`A-10`（rule、expected）；`A-11`（rule、expected）；`A-12`（rule、expected）

## 二、画面

- 新增 2：`fw-canvas` 全屏五画板全景舞台 · 三大系统切换与便签导读；`fw-home` 00 框架首页 · 实时基准截图与外壳五要素约定
- 删除 0：无
- 改动 6：`fw-components`（name）；`fw-governance`（name）；`fw-hub`（name）；`fw-principles`（name、route）；`fw-states`（name）；`fw-tokens`（name）

## 三、文件

- 新增 1：源码 1（src/live-shots.ts）
- 删除 0：无
- 改动 16：自检 3（checks/handoff.json、checks/result.json、checks/states.json）；其他 3（design.json、prototype.json、versions.json）；原型 1（dist/index.html）；源码 6（src/data-design.ts、src/fixtures.ts、src/main.tsx、src/overrides/DesignFramework.tsx、src/overrides/DesignLibrary.tsx、src/overrides/design-framework-v2.css）；文档 3（交付说明.md、交接清单.md、思路.md）

源码差异在 `source.diff`：7 个文件。

## 四、自检

- V1：12/12
- V3：14/14

## 五、稿件属性

- prototypeVersion：1 → 3
