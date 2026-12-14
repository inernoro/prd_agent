# 版本差异：V1 → V4

> 程序生成（version-diff.mjs），不要手改。方向：升级。只列净变化：中间版本加了又删的不出现。

## 一、验收项

- 新增 1：`A-13` 支持签发带有效期、可随时吊销的免登录只读签名分享链接与外部文档 iframe 嵌入代码，同时在画布内提供方案说明便签、流程箭头连线、画框投票拍板及标准 .zip / MCP 交接能力。
- 删除 0：无
- 改写 5：`A-04`（expected）；`A-06`（rule）；`A-08`（rule、expected）；`A-09`（rule、expected）；`A-11`（rule）

## 二、画面

- 新增 1：`board-share-embed` 帧级深链、免登录只读签名分享与飞书外部嵌入面板
- 删除 0：无
- 改动 0：无

## 三、文件

- 新增 0：无
- 删除 0：无
- 改动 19：自检 3（checks/handoff.json、checks/result.json、checks/states.json）；其他 3（design.json、spec/tokens.json、versions.json）；原型 1（dist/index.html）；文档 5（spec/components.md、spec/rules.md、交付说明.md、交接清单.md、思路.md）；源码 7（src/data-design.ts、src/fixtures.ts、src/main.tsx、src/overrides/DesignBoardCanvas.tsx、src/overrides/DesignLibrary.tsx、src/overrides/DesignWorkspacePage.tsx…）

源码差异在 `source.diff`：7 个文件。

## 四、自检

- V1：12/12
- V4：12/12

## 五、稿件属性

- frameworkVersion：3 → 5
- prototypeVersion：1 → 4
