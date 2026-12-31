# 第 5 章 创建团队和成员

## 你在做什么

你将在“教程咖啡店”中创建“客服组”和“内容组”，再添加一个只属于客服组的 Developer 和一个可读信息的 Viewer。这样后续 appCaller 与接入密钥可以按团队收窄，而不是所有人共享一套高权限身份。

## 为什么要做

用户只是登录身份，成员关系才把用户、租户、角色和团队连在一起。Owner 负责租户，Admin 管理配置，Developer 只管理所属团队的 appCaller 与限定密钥，Viewer 查看请求与用量，Billing 只看预算与用量。团队边界让某个接入方出问题时可以单独停用，不影响其他团队。

这里的“团队”目前是组织内的权限范围：它收窄成员、appCaller 和接入密钥。它还不是另一套独立账单账户，也不会复制一套 Provider、路由或日志。类似 OpenRouter 的 Workspace 会进一步隔离 API keys、路由默认值、BYOK、Guardrails、Observability 和预算；LLM Gateway 现阶段把这些能力放在租户或 appCaller 层，因此不要把一个团队误写成完整 Workspace。

## 开始前检查

- 当前租户显示“教程咖啡店”，当前角色是 Owner 或 Admin。
- 准备两个未被占用的账号短名和两个至少 12 位的临时初始密码；密码只通过安全渠道交给本人。
- 准备尚未在其他租户使用的教程账号。当前版本没有跨租户已有账号的自助邀请入口；遇到已有账号时停止创建并联系平台管理员。

## 跟我做

> 每做完一个编号步骤，就核对紧接在步骤下方的圈选图。同一步有两张图时，第一张确认入口或全貌，第二张确认字段或结果。

<!-- tutorial-step: organization-teams-members -->
1. 点击左侧“组织”下的“团队与成员”，找到“当前租户团队”。

**图 016 五种角色用大白话说明最小权限**

![图 016 五种角色用大白话说明最小权限](https://cds.miduo.org/api/reports/assets/b3fc528c31beaf467b34bda7c6074a4714f638abe3ec59ffad805e8ef35d50f9.png)

2. 输入“客服组”，点击“创建团队”；看到成功提示后，再用同样方法创建“内容组”。

**图 018 团队把成员、appCaller 和密钥收进同一工作范围**

![图 018 团队把成员、appCaller 和密钥收进同一工作范围](https://cds.miduo.org/api/reports/assets/7b3b663ad647d7eb317bd3aebb0682585fdd834bf9ebca169866bf6a7ab245f9.png)

3. 在“添加成员”中填写客服同事的账号短名和显示名，角色选 Developer，所属团队只勾选“客服组”。

**本步位置复核：在同一圈选画面完成本步后再继续。**

![图 018 团队把成员、appCaller 和密钥收进同一工作范围](https://cds.miduo.org/api/reports/assets/7b3b663ad647d7eb317bd3aebb0682585fdd834bf9ebca169866bf6a7ab245f9.png)

4. 输入至少 12 位的初始密码，点击“创建成员账号”。把初始密码通过安全渠道单独交给本人，不在清单中记录。

**图 019 添加成员时需要账号、初始密码、角色和团队范围**

![图 019 添加成员时需要账号、初始密码、角色和团队范围](https://cds.miduo.org/api/reports/assets/4e96e4a9afebc80e887c056a83adb3373dc7176749e4366376d357c309325624.png)

5. 再创建一名 Viewer，所属团队明确勾选“内容组”。后面的团队隔离自检会用客服组 Developer 和内容组 Viewer 做对照，因此这里不要留空。

**本步位置复核：在同一圈选画面完成本步后再继续。**

![图 020 成员列表支持角色、状态、团队和会话失效管理](https://cds.miduo.org/api/reports/assets/dbe54e448e83433a7c0ada151fb23bb1db96f48a99f976baa0aceabd26536f1c.png)

6. 在“成员与角色”列表核对角色、所属团队和状态。Developer 必须至少有一个活动团队。

**图 020 成员列表支持角色、状态、团队和会话失效管理**

![图 020 成员列表支持角色、状态、团队和会话失效管理](https://cds.miduo.org/api/reports/assets/dbe54e448e83433a7c0ada151fb23bb1db96f48a99f976baa0aceabd26536f1c.png)

7. 让新成员首次登录并设置自己的密码。回到本页时只核对账号状态，不会看到初始密码。

![图 020 成员列表支持角色、状态、团队和会话失效管理](https://cds.miduo.org/api/reports/assets/dbe54e448e83433a7c0ada151fb23bb1db96f48a99f976baa0aceabd26536f1c.png)

## 看图核对

先看红框 3：Developer 没有选择团队时不能创建，避免成员脱离工作范围。

![红框提示 Developer 至少选择一个团队](https://md-private-1251304948.cos.ap-guangzhou.myqcloud.com/data/cds/img/zhoif3mzpkfpcj7csz3xsxclkm.png)

再看红框 8：当前会话自己的 Owner 权限不能被随手改掉，避免把自己锁在租户外。

![红框标出最后管理身份的自锁保护](https://md-private-1251304948.cos.ap-guangzhou.myqcloud.com/data/cds/img/rqr526zuuyjyfpiaf6vmpc4n44.png)

## 看到什么算成功

团队列表同时出现“客服组”和“内容组”。Developer 行显示“客服组”，Viewer 行显示“内容组”。Developer 登录后能管理所属团队的 appCaller 和限定密钥，但看不到通配密钥、PromptPolicy 写入口或其他团队的写操作；Viewer 只能查看允许的页面。

## 失败怎么办

- Developer 的创建按钮不可用：至少选择一个活动团队，并检查账号短名为 3 至 48 位允许字符、初始密码不少于 12 位。
- 提示账号已存在：不要强行挂载其他租户账号。当前版本没有本人确认的自助邀请流程；换用隔离教程账号，或由平台管理员按组织流程处理。
- 成员登录后看不到预期菜单：先核对角色和团队，再保存成员范围；高权限菜单隐藏通常是正常保护。
- 无法停用某成员：系统会在租户权威 owner 集合上原子阻止移除最后一个 Owner，也会阻止当前会话修改自己；先安排另一个有效 Owner，再操作。即使控制台实例在变更中硬退出，恢复器也会收口成员状态，不需要重复点击绕过保护。

## 本章小结

团队承载工作范围，角色承载能做什么。教程后续使用客服组的 chat 身份和内容组的 vision 身份，避免一把通配 key 横跨所有用途。

## 下一章

点击 [[第 6 章：配置上游供应方与 3 口袋轮换]]，在「上游 → 供应方」中添加“教程假上游”并了解 3 口袋主备轮换。
