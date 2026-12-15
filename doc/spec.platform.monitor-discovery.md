# 监控自发现协议 · 规格

**一句话**：服务在自己的健康自检响应里申报「该怎么监控我」，CDS 插上一个地址就把监控项建起来，像插 USB 一样——不需要任何声明文件、导入或审批。
**谁该读**：给服务加监控的人（不管是人还是 Agent）、实现自检端点的后端作者、维护 CDS 监控中心的人。
**读完能做什么**：给一个服务加上常设监控——在它的自检端点上写几行自描述，然后在监控中心插上那个地址。

版本：1（2026-09-11）

---

## 为什么不是一份声明文件

上一版把监控声明放在仓库根的一份 yml 里，由 CDS 导入。它有三个治不好的毛病：

- **要有人导**。写完不生效，得再走一次导入/审批，于是「声明了」与「在监控了」是两件事，中间那段落差没人看得见。
- **必然漂移**。服务改了自检端点，那份 yml 不会跟着改。两边从那一刻起说的话就不一样了，而且不会有任何东西变红。
- **放错了地方**。「我这条指标该怎么判」这件事，最清楚的是写这个指标的人，而他人就在服务那一侧。

把声明挪进服务自己的响应里，这三条同时消失：改了立刻生效，没了自动下线，判据和指标写在同一个文件里。

心智是 USB：主机只需要知道**一个地址**（插上），设备自报描述符。

---

## 协议

### 载体：不另造格式

用 IETF `draft-inadarei-api-health-check`（`application/health+json`）。它的 `checks` 本来就是半个描述符——每条 check 自带 `componentId` / `observedValue` / `observedUnit` / `status` / `time`，只缺「该怎么判我」。按该草案允许的扩展方式，在 check 上挂一个 `cds:monitor` 段补齐。

键名带冒号是刻意的：与 check 键本身的「组件:度量」同风格，且不会与草案保留字相撞。

### 自描述段

挂在任意一条 check 上。**没挂的 check 不生成监控项**——自愿申报，不是默认全抓；默认全抓会让服务加一条调试用的 check 就凭空多出一条会叫人的告警。

| 字段 | 必填 | 含义 |
|---|---|---|
| `op` | 是 | 比较运算，有限枚举：`eq` `ne` `lt` `lte` `gt` `gte` `exists` `absent` |
| `value` | 除 `exists`/`absent` 外必填 | 期望值。**`0` 是合法值**——「数量等于 0」正是最该写的那种判据 |
| `name` | 否 | 监控名。缺省用 `componentId` |
| `field` | 否 | 判 `observedValue`（默认）还是 `status` |
| `intervalSeconds` | 否 | 探测间隔，默认 21600（6 小时）。范围 60–86400 |
| `failuresToAlarm` | 否 | 连续几次失败才算故障，默认 2。范围 1–10 |
| `severity` | 否 | `P0` / `P1`（默认） / `P2` |
| `observeMode` | 否 | `active`（默认）自己发一次真请求；`passive` 读真实流量的窗口统计 |
| `sampleComponentId` | `passive` 时必填 | 样本量取哪条 check 的 `observedValue` |
| `environment` | 否 | 自称属于哪个环境：`production` / `staging` / `other`。**不许写 `preview`** —— 分支预览是 CDS 按地址推出来的事实，不需要也不该由服务自称 |
| `publicVisible` / `publicName` | 否 | 是否上公开状态页、对外叫什么。默认 `false`，公开必须是端点显式说的 |

判据刻意是**结构化三元组**而不是一句可解析的表达式：自由文本判据一旦开口，下一轮就会被要求加同义词和嵌套语法。

### 例

```
"checks": {
  "serving:unhandled-exceptions": [{
    "componentId": "serving.unhandled-exceptions",
    "observedValue": 0, "observedUnit": "count", "status": "pass",
    "cds:monitor": {
      "name": "网关 serving 近期未处理异常数",
      "op": "eq", "value": 0,
      "intervalSeconds": 21600, "failuresToAlarm": 1, "severity": "P0",
      "observeMode": "passive", "sampleComponentId": "serving.requests",
      "environment": "production", "publicVisible": true, "publicName": "AI 网关"
    }
  }]
}
```

### `environment` 是一句自称，不是事实

服务说自己是 `production`，CDS 不一定采信：**地址指着一条分支预览的监控，
无论它自称什么都算分支预览**。结构性证据压过声明，否则一条临时分支的自检端点
只要写上 `production`，就能混进项目负责人的第一屏。

所以这个字段只在拿不到结构性证据时才生效；写坏了（不在三个枚举里、或写了
`preview`）**整条拒掉**，不落默认值——默认成 `production` 会把一条写错的声明
直接推上第一屏，默认成 `other` 又会让它从该在的那一格里消失，两种都比拒掉糟。

### `publicVisible` 的授权方向

公开与否由**端点**说了算，不是 CDS 替它决定，也不是管理员在面板上勾一下就改得动——
自发现监控由端点维护，人在面板上改完，下一轮对账会按端点的声明覆盖回去。
要让一条上公开页，就在它自己的 `cds:monitor` 里写 `publicVisible: true`。

只有严格 `true` 才算：`"true"` 这种字符串不算，免得一个手滑把内部判据推上对外页。

---

## 三条命门

改这套东西之前先读这三条。每条都有守卫，删掉实现就红。

### 一、自描述只决定「判什么」，不决定「打哪」

服务可以说「我这条 check 该断言等于 0」，但**不能说「去打另一个地址」**。CDS 探测的永远是登记时那一个端点。

少了这条，一个写错（或被攻陷）的服务就能把 CDS 变成内网扫描器。所以协议里根本没有地址类字段，解析器也从不从文档里读地址。

### 二、端点打不通 ≠ 这些监控不需要了

- 端点通、某条 check 不在了 → **那条下线**（拔出）
- 端点整个打不通 → **一条都不下线**，它本身就是故障

一次网络抖动把一整个项目的监控删干净，比故障本身更糟：删完之后连「谁不见了」都没人知道。代码里这两种情况用不同的值表达（`undefined` vs 空数组），不允许用一个空数组同时表示两件事。

### 三、一条写坏不连累其它条，也不许拿默认值蒙混

非法声明**跳过并记下原因**，摆在监控中心上给人看。既不整份作废（其余条目本来是好的），也不落默认值——那会把一条写坏的声明变成一条永远绿的假判据，比没有更糟。静默跳过同样不行：那条监控凭空消失，没人会发现。

---

## CDS 自己也吃这份协议（2026-09-16）

用户：「先加上自己的吧，以代码初始化的方式来驱动，方便 CDS 迁移部署在其他服务器上。」

CDS 暴露 `GET /api/self-check`，每条 check 自带 `cds:monitor`；启动时把它插进一个 id 固定的
内置项目「CDS 自身」，地址走本机回环。于是：

- **搬到哪台机器都一样**：不依赖域名、不依赖任何人手配；项目被删了下次启动会回来；
  内置端点在面板上标「内置 · CDS 自身」，拔不掉（接口 400）。
- **分类按用户在意什么**，不按内部模块：部署（卡住、失败率）、构建（排队、最久等待）、
  页面（首屏最重接口 P95、5xx 比例）、探测器（上一轮距今）、接入（webhook 签名 / 派发）、
  宿主（磁盘、Docker）、通知（还有没有通道通着）、自身（前端产物是否落后于代码）。
- **量不到就说量不到**：磁盘读不到写 null、Docker 打不通写哨兵值、探测器一轮没跑写哨兵值；
  三处任何一处缺省成 0 都会被读成「一切正常」。页面三条是被动观测，半夜没人访问显示
  「没人用过」而不是「一切正常」。

**它不是公开端点**（用户 2026-09-16：「免登录不行，泄漏数据」）。它不走登录门，但只认
「本机回环 + 本进程内存里的一次性令牌」两个条件同时成立：令牌进程起来时随机生成，不落盘、
不进日志、不进任何接口，探测器与发现器在同一个进程里打它时自动带上，而且只对自检端点
自己的地址带——外部地址一律不带，内部令牌带出去就是泄漏。从外面打，无论走不走 nginx，
一律 401，文档一个字都不吐。

协议一致性不靠扫源码：守卫把自检文档喂给真解析器，断言 13 条全收零拒收。
这是「协议作者自己吃得下自己协议」的唯一证据（守卫位置见文末「实现来源」）。

---

## 谁能插

与登记监控同一道闸，不新造语义：

| 主体 | 能插什么地址 |
|---|---|
| 项目级 Key（Agent） | 只能插本项目分支预览台账里的地址（堵 SSRF） |
| 管理员 | 任意 http(s)——他本来就能加任意监控 |

插上和拔掉都会**当场跑一轮对账**，不让人对着空列表等下一轮。

---

## 自发现监控的定义不许手改

改了下一轮会被端点的声明覆盖，那是漂移源。要改就去改服务自己的自描述。界面上这类监控标「自检端点自报」，编辑入口关闭。

---

## 取舍与已知边界

- **拒绝的声明只在监控中心展示，不外发告警**。一条写坏的声明是开发期问题，不该在半夜叫人。
- **一个 componentId 只能申报一条监控**。要对同一个指标判两次（比如同时判上限与下限），拆成两条 check。
- **对账频率跟着探测轮次**，所以改了自描述最长一个轮次后生效，不是立刻。
- **`failuresToAlarm` 与 `severity` 目前没被消费**：对账只把名称、判据三件套、间隔、观测方式、样本量来源写进监控定义，去抖一律套全局阈值。声明里写「出现一次就报」不会生效——**别依赖它**。台账 MD-1（[debt.platform.md](https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.platform.md)）。
- **端点侧的「每条 check 都自带 `cds:monitor`」目前只由源码文本守卫保证，只认当前那两条 check**（`ServingFaultTrackerTests` 的 `CheckBlock`，按两个写死的起始标记切块）。**新增第三条 check 时它不会自动覆盖**，此时从目标 check 上摘掉 `cds:monitor` 可能仍判绿。**加第三条 check 的人必须同时把这个守卫改成解析响应**。台账 MD-2（[debt.platform.md](https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.platform.md)）。

---

## 实现来源

- `.claude/rules/degradation-must-alarm.md` —— 规则 SSOT（为什么要有常设探针）
- `cds/src/services/monitor-discovery.ts` —— 解析（判据在这）
- `cds/src/services/monitor-reconcile.ts` —— 对账（命门二在这）
- `cds/src/services/monitor-discovery-runner.ts` —— 什么时候跑、打完写哪
- `cds/src/services/self-check.ts` / `self-monitoring-bootstrap.ts` —— CDS 监控自己：自检文档与启动引导
- `cds/src/services/self-check-auth.ts` —— 自检端点的令牌门：只发给自己、只认回环
- `cds/tests/services/self-check.test.ts` —— CDS 自检文档喂真解析器的一致性守卫
- `scripts/tests/test_monitor_discovery_contract.py` —— 跨语言契约自检

## 独立测试采集器的可选字段

业务可以在单项声明里添加 `guidance`，提供检查目标 `target`、发生过的问题 `issue`、用户影响 `impact` 与操作建议 `action`。四项都是用于页面展示的短文本。历史统计另给 `windowSeconds` 和 `readingLabel`。例如预览服务声明过去六小时的连接失败次数。页面分别显示统计时段、实际次数和检查时间，事件打开时长只能说明处理进度。

逐笔判定使用同一个检查对象上的 `finalResults` 数组，与 `cds:monitor` 平级。每项给出在该组件内单调递增且连续的 `seq`、稳定业务请求 `id`、Unix 秒时间 `at`、`final: true`、最终结果 `outcome`（delivered 或 failed）、交付线路 `route`（primary 或 backup）。可附 HTTP 状态码 `code`。只有明确阻断交付时才附 `block`（billing、quota 或 rate_block）。普通 429 不附。业务方只返回近五分钟的最终记录，每批至多两千项，单个来源响应不超过 1 MB。没有逐笔记录时返回空数组。旧版聚合读数继续走现有检查。

独立服务只读取管理员登记的测试来源。使用独立目录保存配置与状态，构建 CDS 后以单实例运行 `node dist/monitor-runtime.js`。设置 `CDS_MONITOR_RUNTIME_DIR` 指向该目录。目录下的 `sources.json` 是来源数组，每项填写唯一的 `id`、实际授权项目 `projectId`、`environment`（staging 或 preview）、显示名 `name`、`url`、`intervalSeconds`（远端 30 至 300 秒）、`kind`（results 或 heartbeat）、`keyTasks`（重点任务的组件标识数组）。心跳只确认端点明确返回了 `ok: true`。它不证明具体业务可用。

仅将独立目录中的 `view` 子目录只读挂载给 CDS，并把 `CDS_MONITOR_VIEW_DIR` 指向挂载点。保留同一系统账号或匹配的文件访问权限。系统所有者或全权密钥可查看全部记录，项目密钥仅可查看本项目。匿名访问不返回记录。未配置时原页面保持原有数据来源。测试回执和去重位置共同保存在隔离目录，保留最近五百条回执。移除只读挂载配置即可撤回展示。默认只在本机记录提醒。

### 从 MAP 预览任务读取最终交付

没有单调序号的业务可提供同级的 `finalWindow`。每个组件在一次响应中只用一种协议。字段如下。

| 字段 | 约定 |
|---|---|
| `stream` | 同一部署内稳定的来源标识。版本变更或密钥轮换后另起连续计数 |
| `through` | 读取截止时间，Unix 毫秒。最多滞后 60 秒，时钟偏快容差 5 秒 |
| `results` | 截止时间往前五分钟的完整终态，左开右闭，按完成时间和稳定标识排序。字段沿用逐笔结果，省略 `seq`，`at` 仍为 Unix 秒，`route` 固定为 `business` |

采集器逐项核对两次读取重合区的摘要，重读不增加失败或成功次数。在末尾补入的同毫秒任务仍会计入。重合区内发生改写、删除或中途插入时提示记录变化，重新建立基线，只计算上次截止点之后的新记录。超过五分钟无重叠时重新累计。乱序、重复、混用两种协议或过期时保留上次业务证据。新的业务记录只说明任务交付情况，不能据此宣称指定模型或线路已恢复。

在带项目、分支和版本标识的预览实例上单独配置 `MAP_MONITOR_PREVIEW_TOKEN` 后，MAP 开放 `GET /api/healthz/delivery`。请求使用独立 Bearer 凭据。缺少配置时不注册该端点，不向公开健康检查追加结果。采集进程需配置同值的 `CDS_MONITOR_PREVIEW_TOKEN`、与来源完全一致的 `CDS_MONITOR_PREVIEW_URL` 和 `CDS_MONITOR_PREVIEW_PROJECT`。只允许一个匹配的 preview 结果来源。通过密钥管理分别注入，不写入配置文件、地址或日志。

MAP 只读当前部署的文生图和文章配图已完成或失败任务，留两秒等待写入。未完成与取消任务不计。两项合计超过 2000 笔、读取超时或成功标记与数量冲突时返回 503，避免依据残缺数据推断恢复。任务和人员分别以带密钥的摘要去重，不传账号、提示词、图片或原始报错。来源声明业务名称、目标、影响与处理建议。监控配置用 `keyTasks` 设定重点，组件为 `visual-image.text2img` 和 `literary-image.text2img`。

明确余额不足、欠费、付款受限和额度耗尽分别使用 `billing`、`overdue`、`payment`、`quota`。这些阻断与已有的 `rate_block` 均可首笔告警。普通请求限制用 `request_limit`，其他已知原因包括 `invalid_input`、`generation_timeout` 和 `generation_unavailable`。没有业务判据时只说明已证实的失败。通知复核见 [监控通知技能](../.claude/skills/monitor-notifications/SKILL.md)。

### 从通知核对交付

- 可选的 `userKey` 是该项目内稳定的匿名用户标识，最长 200 字符。禁止填写姓名、手机、邮箱、令牌或请求正文。采集器按任务分别计算摘要并在本地去重。挂载给 CDS 的数据只包含人数，不含这些标识及摘要。缺报时展示可证实的最低人数和缺报笔数，全缺时明确说明无法统计。
- 仅在业务侧确认原因时，失败结果才填写 `reason`。可用值为 `upstream_timeout`、`upstream_unavailable`、`auth_rejected`、`policy_rejected`。其他值忽略。单独一个 HTTP 502 无法证明上游超时。
- 失败和恢复各有通知编号，指向同一事件。触发时保存当时的证据和影响，后续失败更新累计值。每次事件保留最多 5000 个失败请求的去重摘要，达到上限后改报最低数量。每个来源保留未结束的事件及最近结束的 50 个事件。过期或无权访问时不跳到同名任务。
- `/status?resultEvent=<通知编号>` 使用原登录会话。摘要请求只在指定通知编号且授权匹配时返回该事件的 `resultIncident`。普通服务检查沿用目标、故障编号与触发时间定位检查证据，已归档的报告在详情下方打开。

### 隔离测试投递

测试进程支持明确指定的单项目收件端。仅为独立进程设置 `CDS_MONITOR_TEST_PROJECT`、`CDS_MONITOR_TEST_CONSOLE`、`CDS_MONITOR_TEST_BARK_SERVER` 与通过密钥管理注入的 `CDS_MONITOR_TEST_BARK_KEY`。控制台使用含部署前缀的基础地址，服务端使用不含密钥的 Bark 基础地址。两者均需使用 HTTPS，本机测试可使用 HTTP 回环。不要复用正式通道。移除测试密钥并重启后只写本地回执。

写入采集位置和可读快照后再投递。测试进程只尝试一次，回执中的 `accepted` 表示接收端确认，`unconfirmed` 表示需核实。发送前进程退出可能导致该条测试推送未发出。不能据此推断手机已收到或点击。接入前先关闭相同测试任务的重复发送者。
