# 版本差异：V10 → V11

> 程序生成（version-diff.mjs），不要手改。方向：升级。只列净变化：中间版本加了又删的不出现。

## 一、验收项

- 新增 0：无
- 删除 0：无
- 改写 0：无

## 二、画面

- 新增 0：无
- 删除 0：无
- 改动 0：无

## 三、文件

- 新增 13：自检 5（checks/handoff.json、checks/model/lesson.json、checks/model/outline.json、checks/model/step-check.json、checks/states.json）；其他 3（model/lesson.json、model/outline.json、model/step-check.json）；源码 4（src/added/assets/agent-card-art/tutorial-agent-light.webp、src/added/assets/agent-card-art/tutorial-agent.webp、src/overrides/components/agent-shell/AgentCardArtwork.tsx、src/overrides/styles/tokens.css）；工具 1（tools/states-allow.json）
- 删除 0：无
- 改动 21：自检 1（checks/result.json）；其他 3（design.json、prototype.json、versions.json）；原型 1（dist/index.html）；源码 9（src/added/pages/learning-course/LearningCoursePage.tsx、src/added/pages/learning-course/TutorialCreatePage.tsx、src/added/pages/learning-course/TutorialDraftPage.tsx、src/added/pages/learning-course/learningCourse.css、src/added/pages/learning-course/primitives.tsx、src/main.tsx…）；工具 1（tools/source-diff.mjs）；文档 6（交付说明.md、交接清单.md、思路.md、设计文档/源码差异.diff、设计文档/目标与验收.md、设计文档/验收计划.md）

源码有 13 个文件变化，差异没有附在包里（见文末命令）。

## 四、自检

- V10：43/43
- V11：43/43

## 五、稿件属性

- prototypeVersion：10 → 11

源码差异没有附在包里（13 个文件）。需要时运行 `node version-diff.mjs --dir <稿件目录> --from v10 --to v11`；没有 git 时，从 CDS 下载两版归档，用 --from-dir、--to-dir 比较。
