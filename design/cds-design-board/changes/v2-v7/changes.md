# 版本差异：V2 → V7

> 程序生成（version-diff.mjs），不要手改。方向：升级。只列净变化：中间版本加了又删的不出现。

## 一、验收项

- 新增 12：`A-13` 免登录签名外链管理面板支持设置 24 小时 / 7 天 / 30 天有效期签发 Signed Token 外链与飞书 iframe 嵌入码，并展示已生效分享令牌列表，支持一键立即吊销。；`A-14` 新建与导入自由画板面板（?panel=new-board）支持填写标题、绑定同库模块文件夹，以及拖入本地 .html、Claude Design .dc.html 或标准多文件 .zip 包零门禁直接建板。；`A-15` 自由错落全景画布支持右下角可折叠小地图雷达（Minimap）展开查看全局便签与画框空间分布、点击雷达快速定位，并支持空白处拖拽框选多张画框与切换排布。；`A-16` 方案说明便签编辑器（?panel=note）支持按「定义 / 做法 / 代价」三段式结构化编辑 JSON Canvas 1.0 标准文本便签节点，保存后实时更新画布便签与 board.canvas 拓扑。；`A-17` 单画框属性编辑器（?panel=frame-edit）支持单帧改代号与标题、精确输入视口宽高、一键复制为衍生变体及删除单帧，配合画布右下角拉伸手柄实现自由尺寸控制。；`A-18` 画框选型简评与拍板面板（?panel=review）支持成员赞同投票、提交一句话选型短评、标记「已拍板」胜出方案，并支持一键将胜出画框转入 CDS 正式待出稿设计需求。；`A-19` 标准多文件源码包导出与 MCP 智能体交接支持真下载含 frames/*.html + board.canvas + tokens.json + README.md 的 .zip 包，并支持一键复制 MCP Server（2025-03-26）JSON 配置与 cdscli 拉取指令。；`A-20` 飞书与外部文档免登录只读嵌入视图（/b/:token 与 embed=1）彻底隐去控制台全局侧栏与一切编辑/删除入口，仅保留免登录只读标识、2D 平移缩放与一键进入全屏 Present 演示。；`A-21` 同一画板并排挂载多张可交互 HTML 沙箱画框时，平移缩放仅驱动单容器复合层变换，在 4 倍 CPU 降速下首屏 5 秒内就绪且静止态无高频重排占用。；`A-22` 自由画板采用独立 /design/boards 存储命名空间与 BRD-* 标识前缀，新建、编辑或分享画板零侵入现有 DSN-* 结构化设计稿的冻结基线、交接门禁与签收流水线。；`A-23` 画板宿主外壳（点阵底、悬浮胶囊坞、便签卡、底栏决策条与小地图）须保持无色安静的暖石中性视觉，不出现电光紫、亮蓝或亮黄贴片，把色彩焦点完整留给画框内的业务界面。；`A-24` 同库主页两行卡片结构与线上现有《设计》主页浑然一体，且画板内每张画框头顶的「定义 / 做法 / 代价」三段式便签能让评审人在 3 秒内看清各方案的核心取舍。
- 删除 0：无
- 改写 11：`A-01`（expected、priority）；`A-02`（rule、priority）；`A-03`（rule、expected）；`A-04`（expected、priority）；`A-05`（rule、expected、priority）；`A-07`（rule、expected）；`A-08`（rule）；`A-09`（rule、expected）；`A-10`（rule、expected）；`A-11`（rule）；`A-12`（rule、expected）

## 二、画面

- 新增 7：`board-canvas-minimap` 自由错落三方案拓扑画布 · 右下角小地图雷达（Minimap）展开与框选导航；`board-create-import` 新建与导入自由画板 · 纯画板筛选态与 .html / .dc.html / .zip 零门禁建板；`board-frame-editor` 单画框属性与尺寸编辑 · 单帧改名、精确宽高、复制衍生变体与删除；`board-frame-review` 画框投票短评与拍板转正式需求 · 团队选型共识一键转入待出稿队列；`board-note-editor` 方案说明便签编辑器 · JSON Canvas 1.0「定义 / 做法 / 代价」三段式便签；`board-public-embed` 飞书 / 外部文档免登录纯净只读嵌入视图（/b/:token 与 embed=1 无侧栏画布）；`board-share-embed` 帧级深链与免登录签名外链管理 · 有效期签发、飞书嵌入代码与一键吊销
- 删除 0：无
- 改动 4：`board-canvas-desktop`（name）；`board-canvas-mobile`（name）；`board-export-handoff`（name）；`board-spec-inspector`（name）

## 三、文件

- 新增 0：无
- 删除 0：无
- 改动 15：自检 2（checks/handoff.json、checks/states.json）；其他 2（design.json、versions.json）；原型 1（dist/index.html）；源码 7（src/data-design.ts、src/fixtures.ts、src/main.tsx、src/overrides/DesignBoardCanvas.tsx、src/overrides/DesignLibrary.tsx、src/overrides/DesignWorkspacePage.tsx…）；文档 3（交付说明.md、交接清单.md、思路.md）

源码有 7 个文件变化，差异没有附在包里（见文末命令）。

## 四、自检

- V2：12/12
- V7：12/12

## 五、稿件属性

- prototypeVersion：2 → 7

源码差异没有附在包里（7 个文件）。需要时运行 `node version-diff.mjs --dir <稿件目录> --from v2 --to v7`；没有 git 时，从 CDS 下载两版归档，用 --from-dir、--to-dir 比较。
