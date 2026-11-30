# 版本差异：V9 → V13

> 程序生成（version-diff.mjs），不要手改。方向：升级。只列净变化：中间版本加了又删的不出现。

## 一、验收项

- 新增 2：`A-60` 生成中可以补一句要求：任务页底部是一个小输入框（不是「离开」按钮）；服务端判断能用在哪些还没做好的幕上并如实回复，做好的不重做；排队中补的要求整支照做；`A-61` 视频保留一个完整的封面帧，而不是空的第一帧：脚本最前面是封面幕（标题、副标题、主视觉，不配旁白，停留约 2 秒），成片第一帧就是完整封面；播放器开播前显示封面，作品卡、网页托管分享图、导出文件的封面都用这一帧；完成后可以换成别的幕
- 删除 1：`A-42` 上传 Markdown / TXT 稿件或图片：读出文字的可直接生成，空文件或不支持的格式显示原因
- 改写 16：`A-05`（expected）；`A-11`（rule、expected）；`A-12`（rule、expected）；`A-16`（rule、expected）；`A-19`（rule、expected）；`A-21`（rule、expected）；`A-35`（rule、expected）；`A-37`（rule、expected）；`A-39`（rule、expected）；`A-41`（rule、expected）；`A-43`（rule、expected）；`A-44`（rule、expected）；`A-45`（rule）；`A-47`（rule、expected）；`A-48`（rule、expected）；`A-59`（rule、expected）

## 二、画面

- 新增 1：`trial-revoicing` 试看时换配音：只重配旁白，画面不动
- 删除 0：无
- 改动 7：`assets`（name、entryActions）；`assets-team`（name、entryActions）；`compose-web`（entryActions）；`duration-picker`（name、entryActions）；`phone-assets`（name、entryActions）；`phone-style`（name、entryActions）；`trial-ready`（name）

## 三、文件

- 新增 1：源码 1（src/added/pages/quick-creation-agent/Landing.tsx）
- 删除 0：无
- 改动 29：自检 2（checks/handoff-local.json、checks/result.json）；其他 2（design.json、versions.json）；原型 1（dist/index.html）；源码 14（src/added/pages/quick-creation-agent/BriefChat.tsx、src/added/pages/quick-creation-agent/BrowserExport.tsx、src/added/pages/quick-creation-agent/Conversation.tsx、src/added/pages/quick-creation-agent/Duration.tsx、src/added/pages/quick-creation-agent/QuickCreationAgentPage.tsx、src/added/pages/quick-creation-agent/ResultPanel.tsx…）；工具 3（tools/manifest-src.mjs、tools/self-check.mjs、tools/walkthrough.json）；文档 7（交付说明.md、交接清单.md、思路.md、设计文档/成片时长与浏览器渲染.md、设计文档/源码差异.diff、设计文档/演示数据.json…）

源码有 15 个文件变化，差异没有附在包里（见文末命令）。

## 四、自检

- V9：60/60
- V13：61/61

源码差异没有附在包里（15 个文件）。需要时运行 `node version-diff.mjs --dir <稿件目录> --from v9 --to v13`；没有 git 时，从 CDS 下载两版归档，用 --from-dir、--to-dir 比较。
