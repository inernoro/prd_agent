# 版本差异：V1 → V2

> 程序生成（version-diff.mjs），不要手改。方向：升级。只列净变化：中间版本加了又删的不出现。

## 一、验收项

- 新增 0：无
- 删除 0：无
- 改写 14：`A-01`（rule、expected）；`A-02`（rule、expected）；`A-03`（rule、expected、priority）；`A-04`（rule、expected、screenId）；`A-05`（rule、expected、screenId）；`A-06`（rule、expected、screenId）；`A-07`（rule、expected）；`A-08`（rule、expected、how、screenId、interaction）；`A-09`（rule、expected、how、screenId）；`A-10`（rule、expected、how、screenId、priority）；`A-11`（rule、expected、how、screenId、priority、slots、interaction）；`A-12`（rule、expected、how、interaction）；`A-13`（rule、expected、priority）；`A-14`（rule、expected、how、screenId、slots、interaction）

## 二、画面

- 新增 4：`kb-guest-login` 访客分享 · 需登录拦截（/s/lib/:token）；`kb-guest-readonly` 访客分享 · 禁下载只读阅读（/s/lib/:token）；`kb-guest-team` 访客分享 · 仅共享团队拦截（/s/lib/:token）；`kb-share-modal` 分享设置弹窗（ShareLinkPanel）
- 删除 3：`kb-concepts` 概念与开放协议架构（非新增业务页面）；`kb-guest-gate` 页面变更 03b · 访客端门禁状态（401 / 403 / 只读）；`kb-share-panel` 页面变更 02 · 分享设置弹窗（ShareLinkPanel）
- 改动 3：`kb-guest-code`（name）；`kb-mobile-upload`（name）；`kb-upload`（name）

## 三、文件

- 新增 1：源码 1（src/pages/KbGuestSharePage.tsx）
- 删除 4：源码 4（src/pages/KbConceptsPage.tsx、src/pages/KbGuestCodePage.tsx、src/pages/KbGuestGatePage.tsx、src/pages/KbSharePanelPage.tsx）
- 改动 14：自检 3（checks/handoff.json、checks/result.json、checks/states.json）；其他 3（design.json、prototype.json、versions.json）；原型 1（dist/index.html）；源码 4（src/fixtures.ts、src/main.tsx、src/pages/KbMobileUploadPage.tsx、src/pages/KbUploadPage.tsx）；文档 3（交付说明.md、交接清单.md、思路.md）

源码差异在 `source.diff`：9 个文件。

## 四、自检

- V1：38/38
- V2：38/38

## 五、稿件属性

- prototypeVersion：1 → 2
