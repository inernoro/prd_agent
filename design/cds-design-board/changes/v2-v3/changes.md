# 版本差异：V2 → V3

> 程序生成（version-diff.mjs），不要手改。方向：升级。只列净变化：中间版本加了又删的不出现。

## 一、验收项

- 新增 1：`A-13` 支持签发带有效期、可随时吊销的免登录只读签名分享链接与外部文档 iframe 嵌入代码，同时在画布内提供方案说明便签、流程箭头连线、画框投票拍板及标准 .zip / MCP 交接能力。
- 删除 0：无
- 改写 0：无

## 二、画面

- 新增 1：`board-share-embed` 帧级深链、免登录只读签名分享与飞书外部嵌入面板
- 删除 0：无
- 改动 0：无

## 三、文件

- 新增 0：无
- 删除 0：无
- 改动 14：自检 2（checks/handoff.json、checks/states.json）；其他 2（design.json、versions.json）；原型 1（dist/index.html）；源码 6（src/data-design.ts、src/fixtures.ts、src/overrides/DesignBoardCanvas.tsx、src/overrides/DesignLibrary.tsx、src/overrides/DesignWorkspacePage.tsx、src/overrides/design-board.css）；文档 3（交付说明.md、交接清单.md、思路.md）

源码有 6 个文件变化，差异没有附在包里（见文末命令）。

## 四、自检

- V2：12/12
- V3：12/12

## 五、稿件属性

- prototypeVersion：2 → 3

源码差异没有附在包里（6 个文件）。需要时运行 `node version-diff.mjs --dir <稿件目录> --from v2 --to v3`；没有 git 时，从 CDS 下载两版归档，用 --from-dir、--to-dir 比较。
