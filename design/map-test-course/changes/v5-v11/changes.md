# 版本差异：V5 → V11

> 程序生成（version-diff.mjs），不要手改。方向：升级。只列净变化：中间版本加了又删的不出现。

## 一、验收项

- 新增 0：无
- 删除 1：`A-42` 秩序：按钮、页签与单行标签不折行；同一行里不同字号的文字按基线对齐；同一栏内容左边缘一致，页面左右边距桌面与手机各自统一
- 改写 41：`A-01`（expected、screenId）；`A-02`（rule、expected、screenId）；`A-03`（expected、screenId）；`A-04`（expected、screenId）；`A-05`（rule、expected、screenId）；`A-06`（rule、screenId）；`A-07`（rule、expected、screenId）；`A-08`（rule、expected、screenId）；`A-09`（expected、screenId）；`A-10`（rule、expected、screenId）；`A-11`（rule、expected、screenId）；`A-12`（rule、expected、screenId）；`A-13`（rule、expected、screenId）；`A-14`（rule、expected、screenId、interaction）；`A-15`（rule、expected、screenId）；`A-16`（rule、expected、how、screenId、interaction）；`A-17`（rule、expected、screenId、interaction）；`A-18`（rule、expected、screenId、interaction）；`A-19`（rule、expected、how、screenId、interaction）；`A-20`（rule、expected、how、screenId）；`A-21`（rule、expected、screenId）；`A-22`（rule、expected、how、screenId、interaction）；`A-23`（rule、expected、screenId）；`A-24`（rule、expected、screenId、interaction）；`A-25`（rule、expected、screenId）；`A-26`（rule、expected、screenId、interaction）；`A-27`（rule、expected、screenId）；`A-28`（rule、expected、how、screenId、interaction）；`A-29`（rule、expected、how、screenId）；`A-30`（rule、expected、screenId）；`A-31`（rule、expected、screenId）；`A-32`（rule、expected、screenId、slots）；`A-33`（rule、expected、screenId）；`A-34`（rule、expected、how、screenId、slots）；`A-35`（rule、expected、how、screenId、slots）；`A-36`（rule、screenId）；`A-37`（rule、expected、how、screenId、slots）；`A-38`（rule、expected、screenId）；`A-39`（rule、expected、screenId、interaction）；`A-40`（rule、expected、how、screenId、interaction）；`A-41`（rule、expected、how、screenId、slots）

## 二、画面

- 新增 13：`agent-home` 教程智能体 · 首页；`agent-new` 新建教程 · 空白；`agent-new-filled` 新建教程 · 用示例资料填好；`draft-generating` 草稿 · 逐课生成（一课视频失败）；`draft-outline` 草稿 · 改大纲；`draft-outlining` 草稿 · 智能体正在拟大纲；`draft-published` 草稿 · 已发布与学习情况；`draft-ready` 草稿 · 生成完成待发布；`kb-preview` 生成的教程 · 发布前预览；`lesson-follow` 第 1 课 · 跟着做；`lesson-start` 打开一课：从第 1 步开始；`phone-agent-new` 手机 · 新建教程；`phone-follow` 手机 · 跟着做
- 删除 10：`phone-practice` 手机 · 逐条判断；`practice-brief` 练习 · 读任务；`practice-deliver` 练习 · 写交付说明；`practice-done` 练习 · 完成；`practice-retest-failed` 练习 · 复测没通过；`practice-review` 练习 · Agent 评审中（意见逐条出现）；`practice-review-failed` 练习 · 评审没有完成；`practice-triage` 练习 · 逐条判断；`practice-unit` 练习 · 审生成的测试；`practice-visual` 练习 · 视觉验收逐条判断
- 改动 4：`center`（name）；`lesson-article`（name）；`lesson-video`（name）；`phone-lesson`（name）

## 三、文件

- 新增 54：自检 5（checks/handoff.json、checks/model/lesson.json、checks/model/outline.json、checks/model/step-check.json、checks/states.json）；其他 3（model/lesson.json、model/outline.json、model/step-check.json）；源码 43（src/added/assets/agent-card-art/tutorial-agent-light.webp、src/added/assets/agent-card-art/tutorial-agent.webp、src/added/pages/learning-course/FollowSteps.tsx、src/added/pages/learning-course/TutorialAgentPage.tsx、src/added/pages/learning-course/TutorialCreatePage.tsx、src/added/pages/learning-course/TutorialDraftPage.tsx…）；工具 3（tools/depth-audit.mjs、tools/make-step-shots.mjs、tools/states-allow.json）
- 删除 6：源码 6（src/added/pages/learning-course/FindingTicket.tsx、src/added/pages/learning-course/LearningPracticePage.tsx、src/added/pages/learning-course/PracticeTicket.tsx、src/added/pages/learning-course/PracticeWorkbench.tsx、src/assets/visual-actual.webp、src/assets/visual-baseline.webp）
- 改动 36：自检 2（checks/handoff-local.json、checks/result.json）；其他 3（design.json、prototype.json、versions.json）；原型 1（dist/index.html）；源码 17（src/added/pages/learning-course/ArticleLesson.tsx、src/added/pages/learning-course/CourseShelf.tsx、src/added/pages/learning-course/LearningCoursePage.tsx、src/added/pages/learning-course/RunConsole.tsx、src/added/pages/learning-course/learningCourse.css、src/added/pages/learning-course/primitives.tsx…）；工具 6（tools/make-assets.mjs、tools/order-audit.mjs、tools/self-check.mjs、tools/shoot.mjs、tools/source-diff.mjs、tools/walkthrough.json）；文档 7（交付说明.md、交接清单.md、思路.md、设计文档/源码差异.diff、设计文档/演示数据.json、设计文档/目标与验收.md…）

源码有 66 个文件变化，差异没有附在包里（见文末命令）。

## 四、自检

- V5：44/44
- V11：43/43

## 五、稿件属性

- prototypeVersion：5 → 11

源码差异没有附在包里（66 个文件）。需要时运行 `node version-diff.mjs --dir <稿件目录> --from v5 --to v11`；没有 git 时，从 CDS 下载两版归档，用 --from-dir、--to-dir 比较。
