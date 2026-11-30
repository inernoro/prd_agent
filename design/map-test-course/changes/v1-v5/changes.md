# 版本差异：V1 → V5

> 程序生成（version-diff.mjs），不要手改。方向：升级。只列净变化：中间版本加了又删的不出现。

## 一、验收项

- 新增 6：`A-37` 课程目录：页面末尾「全部课程」与悬浮条目录按钮都列出 5 课（灰色两位编号、行间细线），当前课一个强调色圆点，已学课绿色圆点；点行切课；`A-38` 章末练习：三个练习三选一，默认选中本课配套的那个并标「本课配套」；主按钮文案随选中练习的状态变化（开始 / 接着做 / 再做一遍）；`A-39` 等待期主视觉是产物：评审中日志行与发现即时出现、代码编号同步出现，不用静止的加载圈；进度与预计时间做配角；`A-40` 判断有可见反馈：选择后按钮同色描边，该条右上角写「已采纳 / 已驳回」；改判时随之更新；`A-41` 排版刻度（与 Next.js Learn 实测一致）：字号只用 13 / 14 / 16 / 24 / 40，代码 13；每屏最多 5 种字号；字重只用 400 与 600；强调色只给当前状态与主按钮；`A-42` 秩序：按钮、页签与单行标签不折行；同一行里不同字号的文字按基线对齐；同一栏内容左边缘一致，页面左右边距桌面与手机各自统一
- 删除 0：无
- 改写 16：`A-05`（rule、expected）；`A-11`（rule、expected）；`A-12`（rule、expected）；`A-13`（rule）；`A-17`（expected）；`A-21`（rule、expected）；`A-22`（rule、expected）；`A-23`（rule）；`A-25`（rule、expected）；`A-26`（rule）；`A-27`（rule、expected）；`A-28`（rule、expected）；`A-31`（rule、expected）；`A-32`（rule、expected）；`A-33`（rule、expected）；`A-34`（rule、expected）

## 二、画面

- 新增 0：无
- 删除 0：无
- 改动 0：无

## 三、文件

- 新增 6：源码 4（src/added/pages/learning-course/FindingTicket.tsx、src/added/pages/learning-course/PracticeTicket.tsx、src/added/pages/learning-course/RunConsole.tsx、src/added/pages/learning-course/primitives.tsx）；工具 2（tools/order-audit.mjs、tools/type-audit.mjs）
- 删除 4：源码 4（src/added/pages/learning-course/AgentRunPanel.tsx、src/added/pages/learning-course/FindingCard.tsx、src/added/pages/learning-course/LessonRail.tsx、src/added/pages/learning-course/MediaSwitch.tsx）
- 改动 26：自检 2（checks/handoff-local.json、checks/result.json）；其他 2（design.json、versions.json）；原型 1（dist/index.html）；源码 12（src/added/pages/learning-course/ArticleLesson.tsx、src/added/pages/learning-course/CourseShelf.tsx、src/added/pages/learning-course/LearningCoursePage.tsx、src/added/pages/learning-course/LearningPracticePage.tsx、src/added/pages/learning-course/PdfLesson.tsx、src/added/pages/learning-course/PracticeWorkbench.tsx…）；工具 2（tools/self-check.mjs、tools/walkthrough.json）；文档 7（交付说明.md、交接清单.md、思路.md、设计文档/源码差异.diff、设计文档/演示数据.json、设计文档/目标与验收.md…）

源码差异在 `source.diff`：20 个文件。

## 四、自检

- V1：38/38
- V5：44/44

## 五、稿件属性

- prototypeVersion：1 → 5
