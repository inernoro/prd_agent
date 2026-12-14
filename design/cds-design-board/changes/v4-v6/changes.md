# 版本差异：V4 → V6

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

- 新增 0：无
- 删除 0：无
- 改动 14：自检 2（checks/handoff.json、checks/states.json）；其他 2（design.json、versions.json）；原型 1（dist/index.html）；源码 6（src/fixtures.ts、src/main.tsx、src/overrides/DesignBoardCanvas.tsx、src/overrides/DesignLibrary.tsx、src/overrides/DesignWorkspacePage.tsx、src/overrides/design-board.css）；文档 3（交付说明.md、交接清单.md、思路.md）

源码有 6 个文件变化，差异没有附在包里（见文末命令）。

## 四、自检

- V4：12/12
- V6：12/12

## 五、稿件属性

- prototypeVersion：4 → 6

源码差异没有附在包里（6 个文件）。需要时运行 `node version-diff.mjs --dir <稿件目录> --from v4 --to v6`；没有 git 时，从 CDS 下载两版归档，用 --from-dir、--to-dir 比较。
