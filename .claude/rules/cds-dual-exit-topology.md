---
paths:
  - "cds-compose.yml"
  - "cds/src/forwarder/**/*.ts"
  - "cds/src/routes/{branches,topology,project-compose,cds-system-topology}.ts"
  - "cds/src/services/{web-entry,topology-lint}.ts"
  - ".claude/skills/cds-project-scan/SKILL.md"
  - "doc/design.platform.llm-gateway.physical-isolation.md"
---

# CDS 双出口契约与容器拓扑

**一句话**：主应用与独立服务分别提供 HTTPS 入口，去重并标注各容器职责、可见范围与共享基础设施。
**什么时候撞上**：同一分支部署或规划多个对外服务，或调整多出口路由、配置和面板时。

## 强制条款

### 1. 双出口必须是两个独立 HTTPS，禁止 http 混入

- 主应用走分支主域名；其它用户页面可用独立命名子域，走 `BuildProfile.subdomain` + forwarder 命名 host 路由。主应用服务即使也有命名子域，入口列表只能显示一次，禁止把同一页面伪装成两个入口。
- 两个出口**全部 HTTPS**。任一出口出现 `http://`（含内部转发对外暴露、混合内容）即违规，必须修到全 HTTPS。
- 交付时按 [AGENTS.md §11](../../AGENTS.md) 给出每个出口的真实页面深链。
- 入口名称与页面路径必须由 `cds.web-entry-name` / `cds.web-entry-path` 声明（compose 是 Agent 侧的 SSOT；用户侧等价入口是分支面板「应用已上线 → 配置入口」，写的是同一份 `BuildProfile.subdomain` / `webEntry`，可选存项目档或分支档）。`cds.readiness-path` 是机器探针，禁止展示成用户入口；API-only 服务可以有 `cds.subdomain`，但不应声明 Web 入口。

### 2. 每个容器职责必须在面板/文档显式标注

多容器部署的看板/拓扑说明里，逐个容器标注：**容器名 → 角色 → 对外/对内 → 出口 URL（若对外）**。角色枚举至少覆盖：

| 角色 | 说明 | 本次实例 |
|---|---|---|
| 前端（web） | 用户直接访问的 UI | prd-admin（MAP 前端）、llmgw-web（网关观测前端，自带登录） |
| 后端（api） | 主应用业务 API | prd-api（MAP 后端） |
| serving | 独立可被调用的服务引擎 | llmgw-serve（网关 serving，8091，`/gw/v1/*`，X-Gateway-Key 门） |
| 共享 infra | 跨部件共享的基础设施 | Mongo（**不分离**，两侧共享同一库）、Redis |

- **共享 infra 必须显式说明「谁在共享它」**：网关剥离**不分离数据库**，serving 与 MAP 读写同一个 Mongo——这一点必须写明，否则排障时会误判数据来源（呼应 `cross-project-isolation.md` 通道 4：共享 Mongo/Redis，A 写坏 B 立刻可见）。
- 匿名容器（面板上只有一串 id、没有角色标注）不允许作为交付终态。

### 3. 网关多容器的命名 / 数量契约

- **命名契约**：serving 容器名以 `llmgw-serve` 为前缀、观测前端以 `llmgw-web` 为前缀；主应用维持 `prd-api` / `prd-admin`。命名即角色，禁止随机名。
- **数量契约**：网关部件在一个分支里的对外容器数量是确定的（serving 1 + 观测前端 1），对应 2 个 HTTPS 出口。数量变化（加副本、加容器）必须更新拓扑说明并说明原因，禁止悄悄多出一个没人认识的容器。
- 通过 `preview-url` 查询所有对外入口，只追加已核实的页面路径，不自行拼接子域。

### 4. 拓扑说明挂进状态看板

把「容器角色表 + 两个出口 URL + 共享 infra 说明」放进该工程状态看板（`living-status-board.md`），作为交付/验收时的拓扑真相，用户不必去 CDS 面板逐个猜。

---

## 自查清单（多容器部署交付时）

- [ ] 两个独立 HTTPS 出口各自可达，主应用入口已去重，无 HTTP 混入？
- [ ] 每个容器都标了角色（前端/后端/serving/共享 infra），没有匿名容器？
- [ ] 共享 infra（Mongo/Redis）写明了「谁在共享、数据库不分离」？
- [ ] 网关容器命名合契约（llmgw-serve / llmgw-web）、数量确定？
- [ ] 出口 URL 走 cdscli 取根域名、给到落地深链，不是自己拼、不是只给根域名？
- [ ] 拓扑说明挂进看板了？

---

## 与既有规则的关系

- `cross-project-isolation.md`：共享 Mongo/Redis 是已知隔离通道；本规则强制「共享 infra 显式标注」，让排障时不误判数据来源。
- [AGENTS.md §11](../../AGENTS.md) 要求核实真实预览入口与深链。
- `cds-auto-deploy.md`：push 即部署 + 分支状态 SSE；本规则补「多容器部署时每个容器职责要透明」。
- `living-status-board.md`：拓扑说明挂进看板。
- `content-fills-canvas.md` / `full-height-layout.md`：观测前端（llmgw-web）等 UI 出口本身也要满足内容填满 / 撑满高度。
- 当前部署拓扑和波 2.5 命名子域实施证据可按以下资料核对。 [部署拓扑](../../doc/design.platform.llm-gateway.physical-isolation.md) · [历史证据](https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.platform.llm-gateway.isolation.md)

## 历史背景

网关拆分后，主应用和网关在同一预览分支运行，共用 MongoDB 和 Redis。面板只列容器名，用户反复询问网关入口及两个出口的 HTTPS 状态。把每个公开地址与服务职责、共享依赖对应起来，才能看清新的部署边界。
