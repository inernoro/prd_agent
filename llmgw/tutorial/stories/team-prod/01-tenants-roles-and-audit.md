# 12. 多人协同：租户与团队边界、五角色权限与审计追踪

## 真实触发场景

以前网关只有你一个人管，现在客服组和内容组都要进来自己接模型、查日志，财务也要看账单。如果直接给每个人都开 Owner，谁误删了供应方、误改了别人的密钥，连责任人都查不清。本篇带你创建租户与团队、按五角色最小权限拉人进组、确认跨租户隔离边界，并用「审计」（`/audits`）回答“谁在什么时候改了什么”。

## 开始前检查

- 当前租户为“教程咖啡店”，角色为 Owner（创建/切换租户需 Owner，管理团队与成员需 Owner 或 Admin）。
- 准备两个尚未在其他租户注册的教程账号短名和不少于 12 位的临时初始密码（通过安全渠道私发本人，绝不写进清单）。
- 提前分清：“团队”目前收窄成员、appCaller 和接入密钥的权限范围，**不是**一套独立的账单账户，也不会复制一份供应方/路由（不要和 OpenRouter Workspace 混为一谈）。

## 跟我一步步做

1. **进「团队与成员」（`/organization`）先看清租户隔离边界**：确认顶部明确标注当前租户由服务端登录会话确定，绝没有“自填 tenantId”入口。Owner 可以在此填写名称与短标识创建并切换新测试租户（如“教程面包店”）。

**图 010 从左侧导航点击“团队与成员”，不用猜页面地址**

![图 010 从左侧导航点击“团队与成员”，不用猜页面地址](https://cds.miduo.org/api/reports/assets/7d10c3faa03b6daaf25feb2fa662a0c61f4cdb3d607bca3ff3743a4e71a03e1e.png)

**图 011 页面顶部明确当前租户由服务端会话确定**

![图 011 页面顶部明确当前租户由服务端会话确定](https://cds.miduo.org/api/reports/assets/7b897dbf41822f1f84a4ffbccaba538da6eb0439e369d83dd67062dda3400eda.png)

<!-- tutorial-step: organization-teams-members -->
2. **创建“客服组”与“内容组”，并对照五角色最小权限拉人**：
   - **Owner**：租户最高负责人（系统会原子阻止移除最后一个 Owner 或自锁）。
   - **Admin**：管理配置、路由、策略、团队与账单。
   - **Developer**：只管所属团队的 appCaller 和限定密钥（**必须至少勾选一个活动团队**，且不能建通配 Key、不能改 PromptPolicy）。
   - **Viewer**：只读查看授权日志与用量。
   - **Billing**：只看预算与用量，不碰路由和日志正文。

**图 016 五种角色用大白话说明最小权限**

![图 016 五种角色用大白话说明最小权限](https://cds.miduo.org/api/reports/assets/b3fc528c31beaf467b34bda7c6074a4714f638abe3ec59ffad805e8ef35d50f9.png)

**图 018 团队把成员、appCaller 和密钥收进同一工作范围**

![图 018 团队把成员、appCaller 和密钥收进同一工作范围](https://cds.miduo.org/api/reports/assets/7b3b663ad647d7eb317bd3aebb0682585fdd834bf9ebca169866bf6a7ab245f9.png)

3. **创建成员账号并在列表复核范围**：分别添加一名只属“客服组”的 Developer 和一名只属“内容组”的 Viewer（初始密码至少 12 位，首次登录后引导本人在 `/change-password` 改为自己的密码）。

**图 019 添加成员时需要账号、初始密码、角色和团队范围**

![图 019 添加成员时需要账号、初始密码、角色和团队范围](https://cds.miduo.org/api/reports/assets/4e96e4a9afebc80e887c056a83adb3373dc7176749e4366376d357c309325624.png)

**图 020 成员列表支持角色、状态、团队和会话失效管理**

![图 020 成员列表支持角色、状态、团队和会话失效管理](https://cds.miduo.org/api/reports/assets/dbe54e448e83433a7c0ada151fb23bb1db96f48a99f976baa0aceabd26536f1c.png)

4. **做一次多租户与团队隔离自检**：若账号同时属于租户 A/B，用顶部切换分别看数量与遮盖名称，确认预算、速率和同名 Key 绝不串租户；再分别用客服组 Developer 与内容组 Viewer 看日志范围。项目验收人员可在隔离测试 MongoDB 上跑仓库对抗套件（**严禁连生产库**）：

**图 017 Owner 在同一页填写名称与短标识后创建并切换租户**

![图 017 Owner 在同一页填写名称与短标识后创建并切换租户](https://cds.miduo.org/api/reports/assets/b869ff90924791edc19bd08ded9c4d92bd8a92d6cbe9dac56541815e134f390f.png)

```bash
dotnet test prd-api/PrdAgent.sln --no-restore \
  --filter "FullyQualifiedName~GatewayConsoleTenantAccessTests"
dotnet test prd-api/PrdAgent.sln --no-restore \
  --filter "FullyQualifiedName~GatewayDataDomainGuardTests"
```

5. **到「审计」（`/audits`）核对全部变更痕迹**：按动作、对象类型和操作者筛选刚创建的团队、成员与配置动作，展开详情确认只保留带 TenantId 的变更摘要与安全元数据，**不含密码或 Key 明文**。

**图 084 从左侧导航点击“审计”，不用猜页面地址**

![图 084 从左侧导航点击“审计”，不用猜页面地址](https://cds.miduo.org/api/reports/assets/129d1d09f87a4ce6fa1496d75fb2c068f2813526040014f13cb67441b51ea8f6.png)

**图 086 可按动作、对象类型和操作者筛选审计**

![图 086 可按动作、对象类型和操作者筛选审计](https://cds.miduo.org/api/reports/assets/c204c60a594f4a9ce4f4cc76640fee876d1d12e32b1c009cb92d6a883bc1550a.png)

**图 087 审计记录包含对象、操作者、结果和时间，不包含 key 明文**

![图 087 审计记录包含对象、操作者、结果和时间，不包含 key 明文](https://cds.miduo.org/api/reports/assets/a5d9bfad4f2bc7e5f9b8c1fc705f841e4e7008d528aae4d244994a06f2b4953a.png)

## 怎么证明做好了

- 团队列表同时存在“客服组”和“内容组”，Developer 与 Viewer 各自登录后菜单和可见范围严格收敛。
- 隔离测试中租户 A/B 数据互不可见、预算与 Key 互不影响；如执行了代码套件，两项测试均全部通过。
- 「审计」里能按操作者查到刚执行的创建与权限变更记录，展开后无任何明文密码或密钥。

## 翻车了怎么补救

- **Developer 的创建按钮不可用**：检查是否至少选了一个活动团队、账号短名是否 3~48 位合规字符、初始密码是否满 12 位。
- **提示账号已存在**：当前版本无跨租户自助邀请入口，换用隔离测试账号或由平台管理员走组织流程处理。
- **无法停用某位 Owner**：系统在权威 owner 集合上原子拦截移除最后一个 Owner 和自锁；先指定另一位有效 Owner 再操作。
- **跨租户看到对方数据或同名判重**：立即停测并保留对象 ID 与时间证据，按最高安全级别上报，不要直接删除以免掩盖现场。

## 本篇小结

先画清租户与团队边界，再发权限；一切变更留进审计而不落明文密钥，多人协作才能又快又稳。

## 下一篇

点击 [[13. 分环境授权与密钥零中断轮换、撤销及会话失效]]，学会把测试与正式 Key 分开，并在不中断业务的前提下完成轮换与人员下线。
