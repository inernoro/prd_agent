# 版本差异：V2 → V3

> 程序生成（version-diff.mjs），不要手改。方向：升级。只列净变化：中间版本加了又删的不出现。

## 一、验收项

- 新增 1：`A-14` 00 框架首页首屏嵌入实时更新的系统基准截图墙与 1:1 真实外壳快照，逐项陈列 01–05 外壳重要元素硬约定（导航、顶部菜单、视图切换、主内容面、移动壳）、设计初衷边界以及人与智能体双读机器接入契约。
- 删除 0：无
- 改写 12：`A-01`（rule、expected）；`A-02`（rule）；`A-03`（rule、expected）；`A-04`（rule、expected）；`A-05`（rule）；`A-06`（rule、expected）；`A-07`（rule、expected）；`A-08`（rule）；`A-09`（rule）；`A-10`（rule）；`A-11`（rule、expected）；`A-13`（rule、expected）

## 二、画面

- 新增 1：`fw-home` 00 框架首页 · 实时基准截图与外壳五要素约定
- 删除 0：无
- 改动 7：`fw-canvas`（name）；`fw-components`（name）；`fw-governance`（name）；`fw-hub`（name）；`fw-principles`（name、route）；`fw-states`（name）；`fw-tokens`（name）

## 三、文件

- 新增 1：源码 1（src/live-shots.ts）
- 删除 0：无
- 改动 14：自检 3（checks/handoff.json、checks/result.json、checks/states.json）；其他 3（design.json、prototype.json、versions.json）；原型 1（dist/index.html）；源码 4（src/data-design.ts、src/fixtures.ts、src/overrides/DesignFramework.tsx、src/overrides/design-framework-v2.css）；文档 3（交付说明.md、交接清单.md、思路.md）

源码有 5 个文件变化，差异没有附在包里（见文末命令）。

## 四、自检

- V2：13/13
- V3：14/14

## 五、稿件属性

- prototypeVersion：2 → 3

源码差异没有附在包里（5 个文件）。需要时运行 `node version-diff.mjs --dir <稿件目录> --from v2 --to v3`；没有 git 时，从 CDS 下载两版归档，用 --from-dir、--to-dir 比较。
