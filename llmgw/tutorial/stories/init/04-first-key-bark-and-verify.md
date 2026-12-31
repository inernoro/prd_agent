# 4. 一键生成第一把 Key、配 Bark 提醒并看到首条调用

## 真实触发场景

底层的供应方、3 口袋和公开模型都已就绪，现在你只差“给业务发出第一把能调通的钥匙”，并且希望以后卡没钱或上游出问题时，手机能第一时间响铃。本篇走完初始化最后一公里：在「对话」（`/quickstart`）三分钟生成第一把 Key 并跑通零费用安全测试，再去「提醒与控制台」（`/settings`）绑定 Bark 手机提醒（记住：**先保存再测推送**），最后在「请求记录」里亲眼看到第一条调用。

## 开始前检查

- 租户内至少有一个活动团队（如“客服组”），且当前角色具备调用方与密钥写权限（Owner、Admin 或所属团队 Developer）。
- 如果要顺便配好 Bark 手机提醒，提前在 iPhone 装好 Bark App 并复制你的推送 Key（仅粘贴到表单，不进文档或截图）。
- 默认测试全程使用固定安全模式 `X-Gateway-Dry-Run: quickstart`，不访问付费上游。

## 跟我一步步做

<!-- tutorial-step: quickstart-three-minute -->
1. **打开「对话」（`/quickstart`）并锁定教程调用方身份**：从左侧“工作区”点击「对话」，在“API 与 Agent”“Cherry Studio”“OpenClaw”里选一个你要接入的客户端，选择团队「客服组」、环境「测试」、用途「文字对话」，**把 `appCallerCode` 显式设为 `tutorial.gateway-book::chat`**（否则后续第 6 篇 PromptPolicy 的验证命令会因调用方范围不匹配返回 403；接自己真实业务时再改成对应的 `产品.模块::用途`）。Base URL 由当前部署地址自动生成，不需要手猜域名。

**图 060 从左侧导航点击“Quickstart”，不用猜页面地址**

![图 060 从左侧导航点击“Quickstart”，不用猜页面地址](https://cds.miduo.org/api/reports/assets/c453d2ff0528b069d5190357623162da65608352ec05f73576031b8801178cbb.png)

2. **一键生成限定调用方与第一把 Key**：点击「生成并验证」（或「一键生成 appCaller 与 key」）。系统会创建范围受限的业务身份和团队密钥，**完整 Key 明文只在这一刻出现一次**，立即放进密码管理工具或 Secret，刷新后无法再找回。

**图 064 一键生成前仍可修改业务身份，生成后才会锁定**

![图 064 一键生成前仍可修改业务身份，生成后才会锁定](https://cds.miduo.org/api/reports/assets/fa5352db762895c9cb2fc2ff2bb5ec9f102f1e3242cd7a73968445a1ddb8c7eb.png)

3. **跑通零费用安全测试（支持四协议切换）**：系统自动发送带 `X-Gateway-Dry-Run: quickstart` 的安全探测，并在模型解析与上游调用前结束。页面必须返回 `requestId` 且明确标明 **`upstreamCalled=false`（未访问上游）** 才算通过；同一页还能切到 GW Native、OpenAI、Claude、Gemini 四协议核对请求形状。

**图 066 同一页提供 GW Native、OpenAI、Claude、Gemini 四协议**

![图 066 同一页提供 GW Native、OpenAI、Claude、Gemini 四协议](https://cds.miduo.org/api/reports/assets/cc15dcc8a820b1f5167a710645aa3476740b268de0f9478bb717d917d2e0b40e.png)

4. **复制接入片段（严禁把 Key 写进源码）**：根据客户端复制环境变量、cURL 或 Agent Skill 片段，把 Key 改为 Secret 引用；后续想核对或撤销该密钥，直接去左侧「接入密钥」（`/service-keys`），列表永远只展示前缀不回显明文。

**图 068 生成后可复制 cURL、配置和 Agent Skill 接入方式**

![图 068 生成后可复制 cURL、配置和 Agent Skill 接入方式](https://cds.miduo.org/api/reports/assets/e1a12b0d45aae1ecd284a51bcc7973294f2db418c35914f92ac91f1d12b6c2be.png)

5. **去「提醒与控制台」（`/settings`）配好 Bark 手机提醒**：点击左侧“设置 → 提醒与控制台”，默认停在「手机提醒（Bark）」页签。添加值班负责人手机并填入 Bark Key，勾选口袋切换、上游切换、全部不可用、充值恢复和调用方异常通知。**顺序很重要：先点击「保存提醒设置」落库，再点「发一条测试提醒」和「测试紧急强响铃」验证手机收到推送。**（同页第二个页签是「补齐模型单价」，可顺手扫一眼缺价模型。）

**图 101 从左侧导航点击“提醒与控制台”（原控制台设置），不用猜页面地址**

![图 101 从左侧导航点击“提醒与控制台”（原控制台设置），不用猜页面地址](https://cds.miduo.org/api/reports/assets/0021d15f354a77cdb249a8bccc665a19882e2bafc7b3c354eee47a026caf6042.png)

6. **打开「请求记录」（`/logs`）亲眼看到首条调用**：点测试结果里的 `requestId` 链接（或从左侧进 `/logs`），用顶栏唯一的 `requestId` 搜索框回车定位，打开右侧详情抽屉（或独立页 `/logs/:id`），确认身份前缀、协议与安全 dry-run 标记全部落库可查。

**图 069 从左侧导航点击“请求记录”，不用猜页面地址**

![图 069 从左侧导航点击“请求记录”，不用猜页面地址](https://cds.miduo.org/api/reports/assets/33d053d5fd2df3ad9c30472774463e9bdc148d24ea765e0bf5776e179f2b93f0.png)

## 怎么证明做好了

- 对话接入页返回 `requestId` 且显示未访问上游（`upstreamCalled=false`）；你已把一次性 Key 安全保存。
- Bark 手机端实测收到了“测试提醒”和“紧急强响铃”两条推送。
- 「请求记录」按该 `requestId` 能查到记录，Provider 标注安全 dry-run，费用不误显示为 `0` 元。

## 翻车了怎么补救

- **提示没有活动团队，无法生成 Key**：先让 Owner 或 Admin 到「团队与成员」创建至少一个团队；不要为了图快建无团队通配 Key。
- **测试 Bark 推送收不到或报错**：先检查是否**忘记先点「保存提醒设置」**；再确认设备已勾选启用、Bark Key 正确、服务端能连通 `serverUrl`（默认 `https://api.day.app`）。
- **页面刷新后找不到刚生成的 Key 明文**：这是安全设计，明文无法找回；去「接入密钥」撤销这把未存好的 Key，重新生成一把即可。
- **测试返回 401/403**：核对团队、appCaller 后缀与协议范围是否一致；切勿改用其他业务的 Key 顶替。

## 本篇小结

恭喜你，**故事线 1（第一次初始化）已全部完成**。你现在拥有一条从入口登录、3 口袋防断流上游、分层公开模型、受限首把 Key、Bark 手机报警到日志证据的完整链路。

## 下一篇

点击 [[5. 上游出新旗舰：一键替换批量切换与调用契约]]，进入日常运营故事线，学会上游发新版时怎么零风险批量切换。
