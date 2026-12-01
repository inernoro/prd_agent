# 版本差异：V7 → V8

> 程序生成（version-diff.mjs），不要手改。方向：升级。只列净变化：中间版本加了又删的不出现。

## 一、验收项

- 新增 1：`A-37` 层次：每屏首屏有画面或实物（封面、模板结构、步骤示意图、数据图、视频与教材页）；有凸起的纸面层；说明文字用次要色，弱化色只给时间与计数
- 删除 0：无
- 改写 0：无

## 二、画面

- 新增 0：无
- 删除 0：无
- 改动 0：无

## 三、文件

- 新增 31：源码 29（src/added/pages/learning-course/visuals.tsx、src/assets/steps/kb1s1.webp、src/assets/steps/kb1s2.webp、src/assets/steps/kb1s3.webp、src/assets/steps/kb2s1.webp、src/assets/steps/kb2s2.webp…）；工具 2（tools/depth-audit.mjs、tools/make-step-shots.mjs）
- 删除 0：无
- 改动 25：自检 2（checks/handoff-local.json、checks/result.json）；其他 2（design.json、versions.json）；原型 1（dist/index.html）；源码 12（src/added/pages/learning-course/CourseShelf.tsx、src/added/pages/learning-course/FollowSteps.tsx、src/added/pages/learning-course/LearningCoursePage.tsx、src/added/pages/learning-course/TutorialAgentPage.tsx、src/added/pages/learning-course/TutorialCreatePage.tsx、src/added/pages/learning-course/TutorialDraftPage.tsx…）；工具 2（tools/self-check.mjs、tools/walkthrough.json）；文档 6（交付说明.md、思路.md、设计文档/源码差异.diff、设计文档/演示数据.json、设计文档/目标与验收.md、设计文档/验收计划.md）

源码有 41 个文件变化，差异没有附在包里（见文末命令）。

## 四、自检

- V7：38/38
- V8：39/39

## 五、稿件属性

- prototypeVersion：7 → 8

源码差异没有附在包里（41 个文件）。需要时运行 `node version-diff.mjs --dir <稿件目录> --from v7 --to v8`；没有 git 时，从 CDS 下载两版归档，用 --from-dir、--to-dir 比较。
