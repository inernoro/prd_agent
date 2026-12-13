# 版本差异：V6 → V11

> 程序生成（version-diff.mjs），不要手改。方向：升级。只列净变化：中间版本加了又删的不出现。

## 一、验收项

- 新增 5：`A-37` 层次：每屏首屏有画面或实物（封面、模板结构、步骤示意图、数据图、视频与教材页）；有凸起的纸面层；说明文字用次要色，弱化色只给时间与计数；`A-38` 学与做在一起：打开一课，第 1 步在首屏内；每一步就地带「看讲解」——有视频的只播这一段，没有视频的直接给教材那一页；`A-39` 填一次，后面自动带上：「给智能体的话」里的花括号变成就地的空；前面步骤填过的内容自动换进后面的话里并标「已从第 n 步带过来」；复制出去的是换好的整段话；填的内容存服务端；`A-40` 做完有去处：本课最后一步做完，出现「第 n 课学完了」与唯一主按钮「下一课：…」，点了进入下一课；`A-41` 要判断的步骤给口诀：逐条判断、判缺陷、删不稳定测试、读交付说明、检查拆分、找同事试搜，各有一句「怎么判断」
- 删除 0：无
- 改写 2：`A-21`（rule、expected、screenId）；`A-25`（rule）

## 二、画面

- 新增 1：`lesson-start` 打开一课：从第 1 步开始
- 删除 0：无
- 改动 0：无

## 三、文件

- 新增 44：自检 5（checks/handoff.json、checks/model/lesson.json、checks/model/outline.json、checks/model/step-check.json、checks/states.json）；其他 3（model/lesson.json、model/outline.json、model/step-check.json）；源码 33（src/added/assets/agent-card-art/tutorial-agent-light.webp、src/added/assets/agent-card-art/tutorial-agent.webp、src/added/pages/learning-course/visuals.tsx、src/assets/steps/kb1s1.webp、src/assets/steps/kb1s2.webp、src/assets/steps/kb1s3.webp…）；工具 3（tools/depth-audit.mjs、tools/make-step-shots.mjs、tools/states-allow.json）
- 删除 0：无
- 改动 34：自检 2（checks/handoff-local.json、checks/result.json）；其他 3（design.json、prototype.json、versions.json）；原型 1（dist/index.html）；源码 18（src/added/pages/learning-course/ArticleLesson.tsx、src/added/pages/learning-course/CourseShelf.tsx、src/added/pages/learning-course/FollowSteps.tsx、src/added/pages/learning-course/LearningCoursePage.tsx、src/added/pages/learning-course/TutorialAgentPage.tsx、src/added/pages/learning-course/TutorialCreatePage.tsx…）；工具 3（tools/self-check.mjs、tools/source-diff.mjs、tools/walkthrough.json）；文档 7（交付说明.md、交接清单.md、思路.md、设计文档/源码差异.diff、设计文档/演示数据.json、设计文档/目标与验收.md…）

源码有 51 个文件变化，差异没有附在包里（见文末命令）。

## 四、自检

- V6：38/38
- V11：43/43

## 五、稿件属性

- prototypeVersion：6 → 11

源码差异没有附在包里（51 个文件）。需要时运行 `node version-diff.mjs --dir <稿件目录> --from v6 --to v11`；没有 git 时，从 CDS 下载两版归档，用 --from-dir、--to-dir 比较。
