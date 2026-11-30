# 版本差异：V7 → V13

> 程序生成（version-diff.mjs），不要手改。方向：升级。只列净变化：中间版本加了又删的不出现。

## 一、验收项

- 新增 7：`A-55` 开工前就知道成片多长，也能自己定：时长和风格收在输入框里同一个按钮上（按钮写「约 3 分钟 · 视觉笔记」），面板顶部是时长，默认自动并直接写出估算值；可选约 1 / 3 / 5 / 10 分钟；面板写明依据（稿件字数、全文照念多长）、幕数和预计生成耗时；估算由服务端给出，前端不自己算；`A-56` 分镜脚本按目标时长写：每幕写秒数，顶部写合计与目标；「短一点 / 长一点」在 1–10 分钟的档位间重写这版脚本；对话里说「5 分钟」「长一点」同样生效；培训、教程类先问一次想要多长；服务端校验脚本总时长落在目标的 ±15%，不够就补写；`A-57` 服务器不渲染视频：成片是能播放的网页（画面代码 + 配音），播放与导出都在用户浏览器里；完成卡写实际时长与目标；「导出 MP4 文件」显示帧数进度、已用与还需时间、保持前台的提醒，可取消，完成后可下载；发布到网页托管发布的是能播放的网页（约几 MB），不传视频文件；`A-58` 浏览器不能本机合成时（没有 WebCodecs，或 H.264 与 VP9 都编不了）说明原因并给两条路：换电脑上的 Chrome / Edge / Safari 打开这一页，或请服务器代为导出（排队，作为兜底）；`A-59` 先试看再做完：3 分钟及以上默认先只做封面和第 1 幕（带配音），约占整片一成的时间；做好后在右边播放，满意就从断点接着做完（试看的两幕沿用），不满意回去换风格或改要求；等确认时任务暂停、不占排队名额；时长与风格面板和分镜脚本卡都能开关。试看卡只有一个主按钮，「换配音」只重配两幕旁白、画面不动，换好前主按钮置灰；右栏画面下一格一幕标出试看在整片里占多少；`A-60` 生成中可以补一句要求：任务页底部是一个小输入框（不是「离开」按钮）；服务端判断能用在哪些还没做好的幕上并如实回复，做好的不重做；排队中补的要求整支照做；`A-61` 视频保留一个完整的封面帧，而不是空的第一帧：脚本最前面是封面幕（标题、副标题、主视觉，不配旁白，停留约 2 秒），成片第一帧就是完整封面；播放器开播前显示封面，作品卡、网页托管分享图、导出文件的封面都用这一帧；完成后可以换成别的幕
- 删除 1：`A-42` 上传 Markdown / TXT 稿件或图片：读出文字的可直接生成，空文件或不支持的格式显示原因
- 改写 15：`A-05`（expected）；`A-11`（rule、expected）；`A-12`（rule、expected）；`A-16`（rule、expected）；`A-19`（rule、expected）；`A-21`（rule、expected）；`A-35`（rule、expected）；`A-37`（rule、expected）；`A-39`（rule、expected）；`A-41`（rule、expected）；`A-43`（rule、expected）；`A-44`（rule、expected）；`A-45`（rule）；`A-47`（rule、expected）；`A-48`（rule、expected）

## 二、画面

- 新增 8：`duration-picker` 开工前定时长：「做成什么」按钮的面板里，自动写出估算值，可选 1 / 3 / 5 / 10 分钟；`export-done` 成片导出完成，可下载；`export-progress` 成片在浏览器里导出：帧数进度与还需时间；`export-unsupported` 浏览器不能本机合成：换浏览器或请服务器导出；`phone-plus` 手机 · 输入框左下的「+」：上传与知识库；`phone-style` 手机 · 「做成什么」按钮：产出、时长与先试看；`trial-ready` 试看好了：先看封面和第 1 幕，满意再做完；`trial-revoicing` 试看时换配音：只重配旁白，画面不动
- 删除 0：无
- 改动 5：`assets`（name、entryActions）；`assets-team`（name、entryActions）；`compose-web`（entryActions）；`phone-assets`（name、entryActions）；`phone-compose`（entryActions）

## 三、文件

- 新增 6：源码 5（src/added/pages/quick-creation-agent/BrowserExport.tsx、src/added/pages/quick-creation-agent/Duration.tsx、src/added/pages/quick-creation-agent/Landing.tsx、src/added/pages/quick-creation-agent/browserExport.ts、src/estimate.ts）；文档 1（设计文档/成片时长与浏览器渲染.md）
- 删除 0：无
- 改动 26：自检 2（checks/handoff-local.json、checks/result.json）；其他 2（design.json、versions.json）；原型 1（dist/index.html）；源码 12（src/added/pages/quick-creation-agent/BriefChat.tsx、src/added/pages/quick-creation-agent/Conversation.tsx、src/added/pages/quick-creation-agent/QuickCreationAgentPage.tsx、src/added/pages/quick-creation-agent/ResultPanel.tsx、src/added/pages/quick-creation-agent/RunProgress.tsx、src/added/pages/quick-creation-agent/StyleLibrary.tsx…）；工具 3（tools/manifest-src.mjs、tools/self-check.mjs、tools/walkthrough.json）；文档 6（交付说明.md、交接清单.md、思路.md、设计文档/源码差异.diff、设计文档/演示数据.json、设计文档/验收计划.md）

源码有 17 个文件变化，差异没有附在包里（见文末命令）。

## 四、自检

- V7：55/55
- V13：61/61

源码差异没有附在包里（17 个文件）。需要时运行 `node version-diff.mjs --dir <稿件目录> --from v7 --to v13`；没有 git 时，从 CDS 下载两版归档，用 --from-dir、--to-dir 比较。
