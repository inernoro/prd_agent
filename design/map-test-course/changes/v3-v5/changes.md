# 版本差异：V3 → V5

> 程序生成（version-diff.mjs），不要手改。方向：升级。只列净变化：中间版本加了又删的不出现。

## 一、验收项

- 新增 1：`A-42` 秩序：按钮、页签与单行标签不折行；同一行里不同字号的文字按基线对齐；同一栏内容左边缘一致，页面左右边距桌面与手机各自统一
- 删除 0：无
- 改写 10：`A-11`（rule、expected）；`A-12`（rule、expected）；`A-13`（rule）；`A-21`（expected）；`A-31`（rule、expected）；`A-33`（rule、expected）；`A-34`（rule）；`A-37`（rule、expected）；`A-38`（rule）；`A-41`（rule）

## 二、画面

- 新增 0：无
- 删除 0：无
- 改动 0：无

## 三、文件

- 新增 1：工具 1（tools/order-audit.mjs）
- 删除 2：源码 2（src/added/pages/learning-course/CourseMetro.tsx、src/added/pages/learning-course/Desk.tsx）
- 改动 26：自检 2（checks/handoff-local.json、checks/result.json）；其他 2（design.json、versions.json）；原型 1（dist/index.html）；源码 13（src/added/pages/learning-course/ArticleLesson.tsx、src/added/pages/learning-course/CourseShelf.tsx、src/added/pages/learning-course/LearningCoursePage.tsx、src/added/pages/learning-course/LearningPracticePage.tsx、src/added/pages/learning-course/PdfLesson.tsx、src/added/pages/learning-course/PracticeTicket.tsx…）；工具 2（tools/self-check.mjs、tools/walkthrough.json）；文档 6（交付说明.md、交接清单.md、思路.md、设计文档/源码差异.diff、设计文档/目标与验收.md、设计文档/验收计划.md）

源码有 15 个文件变化，差异没有附在包里（见文末命令）。

## 四、自检

- V3：43/43
- V5：44/44

## 五、稿件属性

- prototypeVersion：3 → 5

源码差异没有附在包里（15 个文件）。需要时运行 `node version-diff.mjs --dir <稿件目录> --from v3 --to v5`；没有 git 时，从 CDS 下载两版归档，用 --from-dir、--to-dir 比较。
