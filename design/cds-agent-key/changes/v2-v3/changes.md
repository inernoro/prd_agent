# 版本差异：V2 → V3

> 程序生成（version-diff.mjs），不要手改。方向：升级。只列净变化：中间版本加了又删的不出现。

## 一、验收项

- 新增 3：`A-30` 同一个弹窗里可以改为「让 Agent 申请」，用户只转发一句话，不经手密钥；`A-31` 权限显示以鉴权实际结果为准，不低报；`A-32` 只有登录的系统所有者能签发项目管理员、工程规划和设计稿权限
- 删除 0：无
- 改写 25：`A-01`（priority）；`A-02`（priority）；`A-03`（priority）；`A-04`（expected、priority）；`A-05`（expected、priority）；`A-06`（priority）；`A-07`（rule、expected）；`A-08`（rule、expected、interaction）；`A-09`（rule、expected、priority）；`A-10`（rule、expected、priority）；`A-11`（rule、expected、interaction）；`A-12`（rule、expected、interaction）；`A-13`（rule、expected）；`A-14`（rule、expected、priority）；`A-15`（rule、expected、priority、interaction）；`A-16`（expected、priority、interaction）；`A-17`（expected、priority）；`A-19`（rule、expected）；`A-20`（expected、priority）；`A-22`（rule、expected、priority）；`A-23`（rule、expected）；`A-24`（rule、expected、interaction）；`A-26`（rule、expected、priority）；`A-27`（priority）；`A-28`（expected、priority）

## 二、画面

- 新增 1：`ask-desktop` 让 Agent 自己申请
- 删除 0：无
- 改动 2：`detail-desktop`（name）；`sign-all-desktop`（name）

## 三、文件

- 新增 1：自检 1（checks/handoff.json）
- 删除 0：无
- 改动 18：自检 2（checks/result.json、checks/source-diff.json）；其他 3（design.json、prototype.json、versions.json）；原型 1（dist/index.html）；源码 7（src/data-design.ts、src/fixtures.ts、src/main.tsx、src/overrides/CdsSettingsPage.tsx、src/overrides/ProjectListPage.tsx、src/overrides/lib/agentKeyCatalog.ts…）；工具 1（tools/gate-allow.json）；文档 4（交付说明.md、思路.md、设计文档/源码差异.diff、设计文档/目标与验收.md）

源码差异在 `source.diff`：7 个文件。

## 四、自检

- V2：26/29
- V3：32/32

## 五、稿件属性

- prototypeVersion：2 → 3
