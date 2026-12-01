# 版本差异：V5 → V9

> 程序生成（version-diff.mjs），不要手改。方向：升级。只列净变化：中间版本加了又删的不出现。

## 一、验收项

- 新增 0：无
- 删除 5：`A-38` 章末练习：三个练习三选一，默认选中本课配套的那个并标「本课配套」；主按钮文案随选中练习的状态变化（开始 / 接着做 / 再做一遍）；`A-39` 等待期主视觉是产物：评审中日志行与发现即时出现、代码编号同步出现，不用静止的加载圈；进度与预计时间做配角；`A-40` 判断有可见反馈：选择后按钮同色描边，该条右上角写「已采纳 / 已驳回」；改判时随之更新；`A-41` 排版刻度（与 Next.js Learn 实测一致）：字号只用 13 / 14 / 16 / 24 / 40，代码 13；每屏最多 5 种字号；字重只用 400 与 600；强调色只给当前状态与主按钮；`A-42` 秩序：按钮、页签与单行标签不折行；同一行里不同字号的文字按基线对齐；同一栏内容左边缘一致，页面左右边距桌面与手机各自统一
- 改写 37：`A-01`（expected、screenId）；`A-02`（rule、expected、screenId）；`A-03`（expected、screenId）；`A-04`（expected、screenId）；`A-05`（rule、expected、screenId）；`A-06`（rule、screenId）；`A-07`（rule、expected、screenId）；`A-08`（rule、expected、screenId）；`A-09`（expected、screenId）；`A-10`（rule、expected、screenId）；`A-11`（rule、expected、screenId）；`A-12`（rule、expected、screenId）；`A-13`（rule、expected、screenId）；`A-14`（rule、expected、screenId、interaction）；`A-15`（rule、expected、screenId）；`A-16`（rule、expected、how、screenId、interaction）；`A-17`（rule、expected、screenId、interaction）；`A-18`（rule、expected、screenId、interaction）；`A-19`（rule、expected、how、screenId、interaction）；`A-20`（rule、expected、how、screenId）；`A-21`（rule、expected、screenId）；`A-22`（rule、expected、how、screenId、interaction）；`A-23`（rule、expected、screenId）；`A-24`（rule、expected、screenId、interaction）；`A-25`（rule、expected、screenId）；`A-26`（rule、expected、screenId、interaction）；`A-27`（rule、expected、screenId）；`A-28`（rule、expected、how、screenId、interaction）；`A-29`（rule、expected、how、screenId）；`A-30`（rule、expected、screenId）；`A-31`（rule、expected、screenId）；`A-32`（rule、expected、screenId、slots）；`A-33`（rule、expected、screenId）；`A-34`（rule、expected、how、screenId、slots）；`A-35`（rule、expected、how、screenId、slots）；`A-36`（rule、screenId）；`A-37`（rule、expected、how、screenId、slots）

## 二、画面

- 新增 12：`agent-home` 教程智能体 · 首页；`agent-new` 新建教程 · 空白；`agent-new-filled` 新建教程 · 用示例资料填好；`draft-generating` 草稿 · 逐课生成（一课视频失败）；`draft-outline` 草稿 · 改大纲；`draft-outlining` 草稿 · 智能体正在拟大纲；`draft-published` 草稿 · 已发布与学习情况；`draft-ready` 草稿 · 生成完成待发布；`kb-preview` 生成的教程 · 发布前预览；`lesson-follow` 第 1 课 · 跟着做；`phone-agent-new` 手机 · 新建教程；`phone-follow` 手机 · 跟着做
- 删除 10：`phone-practice` 手机 · 逐条判断；`practice-brief` 练习 · 读任务；`practice-deliver` 练习 · 写交付说明；`practice-done` 练习 · 完成；`practice-retest-failed` 练习 · 复测没通过；`practice-review` 练习 · Agent 评审中（意见逐条出现）；`practice-review-failed` 练习 · 评审没有完成；`practice-triage` 练习 · 逐条判断；`practice-unit` 练习 · 审生成的测试；`practice-visual` 练习 · 视觉验收逐条判断
- 改动 4：`center`（name）；`lesson-article`（name）；`lesson-video`（name）；`phone-lesson`（name）

## 三、文件

- 新增 41：源码 39（src/added/pages/learning-course/FollowSteps.tsx、src/added/pages/learning-course/TutorialAgentPage.tsx、src/added/pages/learning-course/TutorialCreatePage.tsx、src/added/pages/learning-course/TutorialDraftPage.tsx、src/added/pages/learning-course/visuals.tsx、src/added/services/real/tutorialAgent.ts…）；工具 2（tools/depth-audit.mjs、tools/make-step-shots.mjs）
- 删除 6：源码 6（src/added/pages/learning-course/FindingTicket.tsx、src/added/pages/learning-course/LearningPracticePage.tsx、src/added/pages/learning-course/PracticeTicket.tsx、src/added/pages/learning-course/PracticeWorkbench.tsx、src/assets/visual-actual.webp、src/assets/visual-baseline.webp）
- 改动 33：自检 2（checks/handoff-local.json、checks/result.json）；其他 3（design.json、prototype.json、versions.json）；原型 1（dist/index.html）；源码 15（src/added/pages/learning-course/CourseShelf.tsx、src/added/pages/learning-course/LearningCoursePage.tsx、src/added/pages/learning-course/RunConsole.tsx、src/added/pages/learning-course/learningCourse.css、src/added/pages/learning-course/registry.ts、src/added/pages/learning-course/types.ts…）；工具 5（tools/make-assets.mjs、tools/order-audit.mjs、tools/self-check.mjs、tools/shoot.mjs、tools/walkthrough.json）；文档 7（交付说明.md、交接清单.md、思路.md、设计文档/源码差异.diff、设计文档/演示数据.json、设计文档/目标与验收.md…）

源码有 60 个文件变化，差异没有附在包里（见文末命令）。

## 四、自检

- V5：44/44
- V9：39/39

## 五、稿件属性

- prototypeVersion：5 → 9

源码差异没有附在包里（60 个文件）。需要时运行 `node version-diff.mjs --dir <稿件目录> --from v5 --to v9`；没有 git 时，从 CDS 下载两版归档，用 --from-dir、--to-dir 比较。
