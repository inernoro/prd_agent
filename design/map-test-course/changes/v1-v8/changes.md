# 版本差异：V1 → V8

> 程序生成（version-diff.mjs），不要手改。方向：升级。只列净变化：中间版本加了又删的不出现。

## 一、验收项

- 新增 1：`A-37` 层次：每屏首屏有画面或实物（封面、模板结构、步骤示意图、数据图、视频与教材页）；有凸起的纸面层；说明文字用次要色，弱化色只给时间与计数
- 删除 0：无
- 改写 36：`A-01`（expected、screenId）；`A-02`（rule、expected、screenId）；`A-03`（expected、screenId）；`A-04`（expected、screenId）；`A-05`（rule、expected、screenId）；`A-06`（rule、screenId）；`A-07`（rule、expected、screenId）；`A-08`（rule、expected、screenId）；`A-09`（expected、screenId）；`A-10`（rule、expected、screenId）；`A-11`（rule、expected、screenId）；`A-12`（rule、expected、screenId）；`A-13`（rule、expected、screenId）；`A-14`（rule、expected、screenId、interaction）；`A-15`（rule、expected、screenId）；`A-16`（rule、expected、how、screenId、interaction）；`A-17`（rule、expected、screenId、interaction）；`A-18`（rule、expected、screenId、interaction）；`A-19`（rule、expected、how、screenId、interaction）；`A-20`（rule、expected、how、screenId）；`A-21`（rule、expected、screenId）；`A-22`（rule、expected、how、screenId、interaction）；`A-23`（rule、expected、screenId）；`A-24`（rule、expected、screenId、interaction）；`A-25`（rule、expected、screenId）；`A-26`（rule、expected、screenId、interaction）；`A-27`（rule、expected、screenId）；`A-28`（rule、expected、how、screenId、interaction）；`A-29`（rule、expected、how、screenId）；`A-30`（rule、expected、screenId）；`A-31`（rule、expected、screenId）；`A-32`（rule、expected、screenId、slots）；`A-33`（rule、expected、screenId）；`A-34`（rule、expected、how、screenId、slots）；`A-35`（rule、expected、how、screenId、slots）；`A-36`（rule、screenId）

## 二、画面

- 新增 12：`agent-home` 教程智能体 · 首页；`agent-new` 新建教程 · 空白；`agent-new-filled` 新建教程 · 用示例资料填好；`draft-generating` 草稿 · 逐课生成（一课视频失败）；`draft-outline` 草稿 · 改大纲；`draft-outlining` 草稿 · 智能体正在拟大纲；`draft-published` 草稿 · 已发布与学习情况；`draft-ready` 草稿 · 生成完成待发布；`kb-preview` 生成的教程 · 发布前预览；`lesson-follow` 第 1 课 · 跟着做；`phone-agent-new` 手机 · 新建教程；`phone-follow` 手机 · 跟着做
- 删除 10：`phone-practice` 手机 · 逐条判断；`practice-brief` 练习 · 读任务；`practice-deliver` 练习 · 写交付说明；`practice-done` 练习 · 完成；`practice-retest-failed` 练习 · 复测没通过；`practice-review` 练习 · Agent 评审中（意见逐条出现）；`practice-review-failed` 练习 · 评审没有完成；`practice-triage` 练习 · 逐条判断；`practice-unit` 练习 · 审生成的测试；`practice-visual` 练习 · 视觉验收逐条判断
- 改动 4：`center`（name）；`lesson-article`（name）；`lesson-video`（name）；`phone-lesson`（name）

## 三、文件

- 新增 45：源码 41（src/added/pages/learning-course/FollowSteps.tsx、src/added/pages/learning-course/RunConsole.tsx、src/added/pages/learning-course/TutorialAgentPage.tsx、src/added/pages/learning-course/TutorialCreatePage.tsx、src/added/pages/learning-course/TutorialDraftPage.tsx、src/added/pages/learning-course/primitives.tsx…）；工具 4（tools/depth-audit.mjs、tools/make-step-shots.mjs、tools/order-audit.mjs、tools/type-audit.mjs）
- 删除 8：源码 8（src/added/pages/learning-course/AgentRunPanel.tsx、src/added/pages/learning-course/FindingCard.tsx、src/added/pages/learning-course/LearningPracticePage.tsx、src/added/pages/learning-course/LessonRail.tsx、src/added/pages/learning-course/MediaSwitch.tsx、src/added/pages/learning-course/PracticeWorkbench.tsx…）
- 改动 34：自检 2（checks/handoff-local.json、checks/result.json）；其他 3（design.json、prototype.json、versions.json）；原型 1（dist/index.html）；源码 17（src/added/pages/learning-course/ArticleLesson.tsx、src/added/pages/learning-course/CourseShelf.tsx、src/added/pages/learning-course/LearningCoursePage.tsx、src/added/pages/learning-course/PdfLesson.tsx、src/added/pages/learning-course/VideoLesson.tsx、src/added/pages/learning-course/learningCourse.css…）；工具 4（tools/make-assets.mjs、tools/self-check.mjs、tools/shoot.mjs、tools/walkthrough.json）；文档 7（交付说明.md、交接清单.md、思路.md、设计文档/源码差异.diff、设计文档/演示数据.json、设计文档/目标与验收.md…）

源码差异在 `source.diff`：66 个文件。

## 四、自检

- V1：38/38
- V8：39/39

## 五、稿件属性

- prototypeVersion：1 → 8
