# 版本差异：V1 → V11

> 程序生成（version-diff.mjs），不要手改。方向：升级。只列净变化：中间版本加了又删的不出现。

## 一、验收项

- 新增 5：`A-37` 层次：每屏首屏有画面或实物（封面、模板结构、步骤示意图、数据图、视频与教材页）；有凸起的纸面层；说明文字用次要色，弱化色只给时间与计数；`A-38` 学与做在一起：打开一课，第 1 步在首屏内；每一步就地带「看讲解」——有视频的只播这一段，没有视频的直接给教材那一页；`A-39` 填一次，后面自动带上：「给智能体的话」里的花括号变成就地的空；前面步骤填过的内容自动换进后面的话里并标「已从第 n 步带过来」；复制出去的是换好的整段话；填的内容存服务端；`A-40` 做完有去处：本课最后一步做完，出现「第 n 课学完了」与唯一主按钮「下一课：…」，点了进入下一课；`A-41` 要判断的步骤给口诀：逐条判断、判缺陷、删不稳定测试、读交付说明、检查拆分、找同事试搜，各有一句「怎么判断」
- 删除 0：无
- 改写 36：`A-01`（expected、screenId）；`A-02`（rule、expected、screenId）；`A-03`（expected、screenId）；`A-04`（expected、screenId）；`A-05`（rule、expected、screenId）；`A-06`（rule、screenId）；`A-07`（rule、expected、screenId）；`A-08`（rule、expected、screenId）；`A-09`（expected、screenId）；`A-10`（rule、expected、screenId）；`A-11`（rule、expected、screenId）；`A-12`（rule、expected、screenId）；`A-13`（rule、expected、screenId）；`A-14`（rule、expected、screenId、interaction）；`A-15`（rule、expected、screenId）；`A-16`（rule、expected、how、screenId、interaction）；`A-17`（rule、expected、screenId、interaction）；`A-18`（rule、expected、screenId、interaction）；`A-19`（rule、expected、how、screenId、interaction）；`A-20`（rule、expected、how、screenId）；`A-21`（rule、expected、screenId）；`A-22`（rule、expected、how、screenId、interaction）；`A-23`（rule、expected、screenId）；`A-24`（rule、expected、screenId、interaction）；`A-25`（rule、expected、screenId）；`A-26`（rule、expected、screenId、interaction）；`A-27`（rule、expected、screenId）；`A-28`（rule、expected、how、screenId、interaction）；`A-29`（rule、expected、how、screenId）；`A-30`（rule、expected、screenId）；`A-31`（rule、expected、screenId）；`A-32`（rule、expected、screenId、slots）；`A-33`（rule、expected、screenId）；`A-34`（rule、expected、how、screenId、slots）；`A-35`（rule、expected、how、screenId、slots）；`A-36`（rule、screenId）

## 二、画面

- 新增 13：`agent-home` 教程智能体 · 首页；`agent-new` 新建教程 · 空白；`agent-new-filled` 新建教程 · 用示例资料填好；`draft-generating` 草稿 · 逐课生成（一课视频失败）；`draft-outline` 草稿 · 改大纲；`draft-outlining` 草稿 · 智能体正在拟大纲；`draft-published` 草稿 · 已发布与学习情况；`draft-ready` 草稿 · 生成完成待发布；`kb-preview` 生成的教程 · 发布前预览；`lesson-follow` 第 1 课 · 跟着做；`lesson-start` 打开一课：从第 1 步开始；`phone-agent-new` 手机 · 新建教程；`phone-follow` 手机 · 跟着做
- 删除 10：`phone-practice` 手机 · 逐条判断；`practice-brief` 练习 · 读任务；`practice-deliver` 练习 · 写交付说明；`practice-done` 练习 · 完成；`practice-retest-failed` 练习 · 复测没通过；`practice-review` 练习 · Agent 评审中（意见逐条出现）；`practice-review-failed` 练习 · 评审没有完成；`practice-triage` 练习 · 逐条判断；`practice-unit` 练习 · 审生成的测试；`practice-visual` 练习 · 视觉验收逐条判断
- 改动 4：`center`（name）；`lesson-article`（name）；`lesson-video`（name）；`phone-lesson`（name）

## 三、文件

- 新增 58：自检 5（checks/handoff.json、checks/model/lesson.json、checks/model/outline.json、checks/model/step-check.json、checks/states.json）；其他 3（model/lesson.json、model/outline.json、model/step-check.json）；源码 45（src/added/assets/agent-card-art/tutorial-agent-light.webp、src/added/assets/agent-card-art/tutorial-agent.webp、src/added/pages/learning-course/FollowSteps.tsx、src/added/pages/learning-course/RunConsole.tsx、src/added/pages/learning-course/TutorialAgentPage.tsx、src/added/pages/learning-course/TutorialCreatePage.tsx…）；工具 5（tools/depth-audit.mjs、tools/make-step-shots.mjs、tools/order-audit.mjs、tools/states-allow.json、tools/type-audit.mjs）
- 删除 8：源码 8（src/added/pages/learning-course/AgentRunPanel.tsx、src/added/pages/learning-course/FindingCard.tsx、src/added/pages/learning-course/LearningPracticePage.tsx、src/added/pages/learning-course/LessonRail.tsx、src/added/pages/learning-course/MediaSwitch.tsx、src/added/pages/learning-course/PracticeWorkbench.tsx…）
- 改动 35：自检 2（checks/handoff-local.json、checks/result.json）；其他 3（design.json、prototype.json、versions.json）；原型 1（dist/index.html）；源码 17（src/added/pages/learning-course/ArticleLesson.tsx、src/added/pages/learning-course/CourseShelf.tsx、src/added/pages/learning-course/LearningCoursePage.tsx、src/added/pages/learning-course/PdfLesson.tsx、src/added/pages/learning-course/VideoLesson.tsx、src/added/pages/learning-course/learningCourse.css…）；工具 5（tools/make-assets.mjs、tools/self-check.mjs、tools/shoot.mjs、tools/source-diff.mjs、tools/walkthrough.json）；文档 7（交付说明.md、交接清单.md、思路.md、设计文档/源码差异.diff、设计文档/演示数据.json、设计文档/目标与验收.md…）

源码差异在 `source.diff`：70 个文件。

## 四、自检

- V1：38/38
- V11：43/43

## 五、稿件属性

- prototypeVersion：1 → 11
