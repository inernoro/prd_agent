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

仅将独立目录中的 `view` 子目录只读挂载给 CDS，并把 `CDS_MONITOR_VIEW_DIR` 指向挂载点。保留同一系统账号或匹配的文件访问权限。系统所有者或全权密钥可查看全部记录，项目密钥仅可查看本项目。匿名访问不返回记录。未配置时原页面保持原有数据来源。测试回执和去重位置共同保存在隔离目录，保留最近五百条回执。移除只读挂载配置即可撤回展示。这个进程没有手机发送权限。
