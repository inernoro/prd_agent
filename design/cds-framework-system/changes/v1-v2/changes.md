# 版本差异：V1 → V2

> 程序生成（version-diff.mjs），不要手改。方向：升级。只列净变化：中间版本加了又删的不出现。

## 一、验收项

- 新增 1：`A-13` 全屏规范画布（?mode=canvas）摆脱侧栏遮挡一次铺开 00–03 四张完整规范大画板，支持「全景四板并排」与「通栏长卷连读」一键切换，且三级约束机制默认隐藏、点击才展开。
- 删除 0：无
- 改写 12：`A-01`（rule、expected）；`A-02`（rule、expected）；`A-03`（rule、expected）；`A-04`（rule、expected）；`A-05`（rule、expected）；`A-06`（rule、expected）；`A-07`（rule、expected）；`A-08`（rule、expected）；`A-09`（rule、expected）；`A-10`（rule、expected）；`A-11`（rule、expected）；`A-12`（rule、expected）

## 二、画面

- 新增 1：`fw-canvas` 全屏规范画布 · 四大画板全景并排与长卷连读
- 删除 0：无
- 改动 6：`fw-components`（name）；`fw-governance`（name）；`fw-hub`（name）；`fw-principles`（name）；`fw-states`（name）；`fw-tokens`（name）

## 三、文件

- 新增 0：无
- 删除 0：无
- 改动 14：自检 3（checks/handoff.json、checks/result.json、checks/states.json）；其他 2（design.json、versions.json）；原型 1（dist/index.html）；源码 5（src/data-design.ts、src/main.tsx、src/overrides/DesignFramework.tsx、src/overrides/DesignLibrary.tsx、src/overrides/design-framework-v2.css）；文档 3（交付说明.md、交接清单.md、思路.md）

源码差异在 `source.diff`：5 个文件。

## 四、自检

- V1：12/12
- V2：13/13

## 五、稿件属性

- prototypeVersion：1 → 2
