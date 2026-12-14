---
name: cds-project-scan
metadata:
  version: 1.2.0
description: Scans local project structure and generates or uploads CDS compose YAML for project onboarding (the cold path of CDS lifecycle). Activates when the user wants to register a new project to CDS, regenerate the compose contract after structural changes, or push cds-compose.yml to CDS for approval. Checks startup code for configuration providers and indirect dependencies (Apollo, Redis) even with existing Compose. Detects tech stacks (.NET, Node, Rust, Python, Go), infrastructure services (MongoDB/Redis/Postgres), environment variables and routing prefixes; can submit via --apply-to-cds. Does NOT handle deployed-branch debugging, container logs, deploy failures, smoke tests, or CDS service self-update — those belong to cds-deploy-pipeline (hot path) and cds (core). Trigger phrases include "扫描项目", "接入 CDS", "生成 compose", "上传 cds 配置", "apply to cds", "注册项目到 cds", "register project", "/cds-scan", "--apply-to-cds".
---

# CDS 项目扫描（冷路径：项目接入 / 配置生成）

> **版本**：v1.2.0 | **状态**：已落地 | **触发**：`/cds-scan`、"扫描项目"、"接入 CDS"、"生成 compose"、"--apply-to-cds"

> **冷路径定位**：一次性 / 低频。把"本地仓库"变成"CDS 可识别的项目"。
> 已部署后的调试、日志、冒烟 → 走 `cds-deploy-pipeline`（热路径）。
> 认证、env、key 管理、CDS 服务自更新 → 走 `cds`（核心）。

## 主备实例选择

备用 CDS 也必须完成项目接入：从 `cdscli instance list` 选择已登记实例，再运行
`instance connect <实例ID> --project <目标项目ID>`；尚未建项目时使用核心技能的
`--new-project --create-project` 流程。授权独立保存，项目配置、环境变量与预构建模式需要单独核对。
不要将主用项目 ID 或授权复制到备用，也不自动迁移数据库。

## 本技能处理 / 不处理

| 处理 | 不处理（去对应技能） |
|---|---|
| 扫描本地代码树，识别技术栈和基础设施 | 看灰度环境运行状态（`cds-deploy-pipeline`） |
| 生成 `cds-compose.yml` / docker-compose YAML | 看容器日志 / 诊断 deploy 失败（`cds-deploy-pipeline`） |
| 提交 YAML 到 CDS 等待审批（`--apply-to-cds`） | 配置 `AI_ACCESS_KEY` / 项目 Key（`cds`） |
| 重新扫描、刷新 compose 契约 | 更新 CDS 服务本体代码（`cds` 的 self-update） |

## 触发判定

满足任一即进入本技能（不与 cds-deploy-pipeline 共享触发词）：

- 用户明确说："**扫描**项目"、"**接入** CDS"、"**生成** compose"、"**上传** cds 配置"
- 用户传命令：`/cds-scan`、`cdscli scan`、`--apply-to-cds <projectId>`
- 用户表达"项目还没在 CDS 上 / 想让 Claude 帮忙装到 CDS"

歧义场景（用户只说"cds"或"部署"，未提扫描/接入）→ 让 `cds` 分诊器先反问方向。

## 快速开始

按 `cds` 接入说明完成自检，复用工作区技能包中的 `cds/cli/cdscli.py`。本流程需要 CLI 0.26.46 或更新版本，缺命令时更新整个技能包。

```bash
# 在待接入仓库根目录运行，CDS_CLI 指向实际安装的 cds/cli 目录
python3 "$CDS_CLI/cdscli.py" scan --signals-only
```

## 先读启动链路，再声明基础设施

1. 核对仓库、目标项目、分支和提交。先运行 `cdscli scan --signals-only`。查看 `data.signals.startup` 下的 `source` 和 `compose`，分别列出 `configProviders`、`dependencies` 类别。此模式只读本地文件，无需凭据。命中仅供查找，空结果也须检查实际入口。遇到 `partial: true`，手动补查未覆盖模块。
2. 沿启动源码核对配置加载顺序、命名空间、键名、覆盖方式和真实消费者。已有 `cds-compose.yml` 时保留原声明，逐项核对缺口。例如 .NET 通过 `AddApollo` 加载命名空间后读取 `RedisConnStr`，单独设置 `Redis__ConnectionString` 可能无效。缺少可用 Apollo 时，按 [Apollo 预览接入](../cds/reference/preview-apollo.md) 核对兼容范围和分支覆盖。
3. 按服务列出依赖类别、启动必需或可选、现有来源、作用域、隔离方式、缺口与验收方法。确认同项目信任边界后才可使用项目私网专属依赖。只修改已授权的预览分支覆盖，保留原覆盖与其他服务，不自动连接生产或改动项目默认配置。无法确认隔离时说明具体缺口。
4. 无现有契约且需要生成时，使用 `cdscli scan --output cds-compose.yml`，检查生成内容并移除真实凭据。项目级持久依赖走经确认的 Compose 变更和审批。按实际使用方声明 `depends_on`，需要外部配置时用受保护的配置引用。禁止向对话、日志或仓库输出原始 YAML、密码、连接串、令牌或配置值。普通 `scan` 会输出完整 YAML，Agent 默认使用 `--signals-only`。
5. 运行 `cdscli verify <repo-root>`，展示脱敏差异。获准提交项目变更时再运行 `cdscli scan --apply-to-cds <projectId>`。仅分支覆盖无需重新导入整个项目。
6. 固定提交重新部署，按 `cds-deploy-pipeline` 检查冷启动、全部健康检查、实际依赖访问和运行版本。通过 `preview-url` 验证公开入口。分别报告已验证、失败和未验证项。

扫描信号覆盖范围见 [技术栈检测规则](reference/tech-detection.md)。

## 输出契约（cds-compose YAML）

标准 docker-compose + CDS 扩展：

| 字段 | 含义 |
|---|---|
| `x-cds-project` | 项目元数据：`name` / `description` / `repo`（git remote URL） |
| `x-cds-env` | 全局共享环境变量，CDS 注入所有容器 |
| `services.*.environment` | 服务特有变量；**禁止**与 `x-cds-env` 重复声明，用 `${VAR}` 引用 |
| 有相对路径 volume mount（`./xxx:/app`） | App 服务 |
| 无相对路径 mount + 有 ports | 基础设施 |
| `labels.cds.path-prefix` | 代理路由前缀 |
| `labels.cds.web-entry-name` | 用户在 CDS 看到的页面名称；有多个入口时逐个声明 |
| `labels.cds.web-entry-path` | 用户点击后到达的站内页面，默认 `/`；禁止健康检查路径 |
| `labels.cds.web-entry-primary` | 仅路由歧义时显式指定主入口；通常 `cds.path-prefix: /` 会自动识别 |
| `labels.cds.role` | 显式服务角色 `web` / `api` / `worker`；不写则 CDS 按入口、探活、前缀、服务名推断并标「推断」。名字看不出角色的服务（初始化作业、内网服务）请显式写 |
| `labels.cds.calls` | 显式声明调用了哪些服务（逗号分隔）；环境变量推不出关系时用 |
| `${CDS_HOST}` / `${CDS_<SERVICE>_PORT}` | 运行时替换 |

提交前自检：`cdscli verify <repo-root>` exit code 必须 == 0（允许 WARNING/INFO，不允许 ERROR）。

拓扑体检（前缀冲突 / 探活前缀 / 子域抢根路径 / 游离服务）由 CDS 后端统一判定，`verify` 已连接 CDS 时自动调用；未连接会注明跳过，此时报告不完整。Java 模块的 `cds.path-prefix` 由生成器从控制器注解或 context-path 扫出，扫不到会留 TODO，多个后端不得共用同一前缀；探活路径永远不进前缀。

### 多 Web 入口规范（强制）

1. `cds.subdomain` 只声明独立路由，不代表该服务应该显示在“应用已上线”的入口列表。
2. 用户可见入口必须声明 `cds.web-entry-name`；`cds.web-entry-path` 缺省为 `/`。
3. `cds.readiness-path` 只给机器探活，禁止用作 Web 入口。`/healthz`、`/readyz`、`/livez` 及同类路径会被 `verify` 拒绝。
4. 主入口优先从同时具有 `cds.path-prefix: /` 与 `cds.web-entry-name` 的服务自动识别。同一服务即使还声明了 `cds.subdomain`，入口列表也只显示一次。
5. 只有多个服务都承载 `/` 时才使用 `cds.web-entry-primary: "true"` 消除歧义；一个项目最多一个显式主入口。
6. 用户要求增删改入口时，Agent 直接维护仓库根 `cds-compose.yml` 并重新提交 CDS，不让用户去分支覆盖、隐藏设置或代理配置中重复维护。

## 7 类常见漏洞（提交前对照）

详见 [doc/spec.cds.compose-contract.md](../../../doc/spec.cds.compose-contract.md) § 3-4。Top hits：

| 现象 | 根因 | 自检 |
|---|---|---|
| 容器 env 收到 `${VAR}` 字面量 | cdsVars 嵌套引用未递归展开 | `cdscli verify` 报未解析 `${UNDEFINED}` |
| backend `Name or service not known` | dependsOn 漏写 | `cdscli verify` 给 INFO 提示 |
| 容器挂空目录 | scan 的 workDir 拼错 | `cdscli verify` 报 ERROR `app-workdir-missing` |
| proxy connection refused | 应用监听端口 ≠ ports 段 | 手 grep `port` 应用配置 |
| 改完 compose 但 CDS 不识别 | first clone 后 detect 不再跑 | 重新 `cdscli scan --apply-to-cds <projectId>` 提交 |

## 提交到 CDS（仅显式触发时）

默认关闭。仅当用户说"提交到 CDS" / "apply to cds"，或传 `--apply-to-cds <projectId>` 才执行。

进度可见性硬要求（违反 CLAUDE.md 规则 #6 即缺陷）：每步必须渲染清单：

```
CDS 提交进度：
- [x] 步骤 1/5：检查环境变量
- [x] 步骤 2/5：确认目标 projectId
- [>] 步骤 3/5：POST /api/projects/:id/pending-import
- [ ] 步骤 4/5：解析 importId
- [ ] 步骤 5/5：打印审批链接
```

完整 API + 错误处理 → [reference/cds-pending-import.md](reference/cds-pending-import.md)

## 关联技能

| 后续动作 | 走哪个技能 |
|---|---|
| 审批通过后部署到分支 | `cds-deploy-pipeline`（热路径） |
| 部署后看日志 / 诊断报错 | `cds-deploy-pipeline` |
| 改 `AI_ACCESS_KEY` / 旋转项目 Key | `cds`（核心） |
| 改完 cds 服务本体重启 CDS | `cds` 的 self-update |

## 参考索引（按需加载）

| 文件 | 何时读 |
|---|---|
| [reference/tech-detection.md](reference/tech-detection.md) | 扫描规则细节、栈识别优先级 |
| [reference/cds-pending-import.md](reference/cds-pending-import.md) | `--apply-to-cds` 端点契约 + 错误处理 |
| [reference/infra-init.md](reference/infra-init.md) | 用户拒绝 CDS 管理时的手动初始化兜底 |
