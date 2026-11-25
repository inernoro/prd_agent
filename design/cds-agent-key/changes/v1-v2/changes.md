# 版本差异：V1 → V2

> 程序生成（version-diff.mjs），不要手改。方向：升级。只列净变化：中间版本加了又删的不出现。

## 一、验收项

- 新增 0：无
- 删除 0：无
- 改写 1：`A-08`（screenId）

## 二、画面

- 新增 1：`card-menu-desktop` 项目卡菜单里的 Agent Key
- 删除 0：无
- 改动 8：`detail-desktop`（route）；`keys-desktop`（route）；`keys-phone`（route）；`project-desktop`（route）；`receipt-desktop`（route）；`sign-all-desktop`（route）；`sign-desktop`（route）；`sign-phone`（route）

## 三、文件

- 新增 15：自检 1（checks/source-diff.json）；其他 1（prototype.json）；源码 11（src/data-design.ts、src/fixtures.ts、src/main.tsx、src/overrides/CdsSettingsPage.tsx、src/overrides/CommandPalette.tsx、src/overrides/ProjectListPage.tsx…）；工具 1（tools/check-source-diff.mjs）；文档 1（交接清单.md）
- 删除 1：文档 1（设计文档/演示数据.json）
- 改动 7：自检 1（checks/result.json）；其他 2（design.json、versions.json）；原型 1（dist/index.html）；工具 1（tools/gate-allow.json）；文档 2（交付说明.md、思路.md）

源码差异在 `source.diff`：11 个文件。

## 四、自检

- V1：23/29
- V2：26/29；未过：A-23 状态与鉴权同一判据：已过期、主体停用、项目授权收回的 Key 不显示为有效；A-25 签发或吊销结果不明时不允许重复提交；A-26 明文只显示一次，切换页签 30 分钟内可回看，刷新后无法恢复

## 五、稿件属性

- prototypeVersion：1 → 2
