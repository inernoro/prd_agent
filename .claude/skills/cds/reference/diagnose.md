# 故障诊断决策树

## CLI 入口

```bash
cdscli help-me-check <branchId>   # 自动抓数据 + 模式匹配
cdscli diagnose <branchId>        # 只抓数据不分析（原始素材）
```

## 数据源优先级

```
1. 分支状态 (status / errorMessage / services)  ← 最粗，最快
2. 容器日志 (container-logs per profile)        ← 看编译错误 / 运行时异常
3. 容器环境变量 (container-env)                 ← 看 env 是否注入
4. 最近操作历史 (branches/:id/logs)             ← 看卡在哪一步
5. 基础设施健康 (infra/:id/health)              ← MongoDB/Redis 正常？
```

## 根因模式库（cdscli help-me-check 内置）

| 日志模式 | 推断 | 建议修复 |
|---------|------|---------|
| `error CS\d+` | C# 编译错误 | 错误行号就在日志里，直接按它改；要复现的话，本地有 SDK 就 `dotnet build --no-restore`（最快），没有就翻这条部署自己的构建日志或本仓库负责编译的那条流水线 |
| `connection refused` | 下游服务拒接 | 检查 infra (`cdscli branch status`), MongoDB/Redis 是否 running |
| `ENOENT.*node_modules` | 前端依赖缺失 | 容器内 `pnpm install` 或重新 deploy |
| `port \d+ already in use` | 端口冲突 | `POST /api/cleanup-orphans` |
| `EACCES` / `permission denied` | 权限问题 | 检查挂载卷 owner / 容器 user |
| `OutOfMemory` / `OOMKilled` | OOM | 加内存 or 优化启动占用 |
| `timeout.*exceeded` / `ETIMEDOUT` | 外部依赖超时 | LLM / 第三方 API 可达性 |
| `Invalid.*token` / `401 Unauthorized` / `未授权` | 认证失败 | 走 [auth.md](auth.md) 决策树 |

新模式请提 PR 补充到 `cmd_help_me_check` 的 `patterns` 列表。

## 决策树

```
status == error
│
├─ services.api.status == error
│   ├─ 日志含 "error CS"    → C# 编译错误 → 修代码
│   ├─ 日志含 "connection"  → infra 问题 → 检查 MongoDB/Redis
│   ├─ 日志含 "port in use" → /api/cleanup-orphans
│   ├─ 日志含 "ENOSPC"      → 磁盘满或 inotify 耗尽 → CDS 运维介入
│   └─ 容器不存在            → POST /branches/:id/reset 后再 deploy
│
├─ services.admin.status == error
│   ├─ 日志含 "ENOENT"       → pnpm install 失败 → 检查 node 版本
│   ├─ 日志含 "vite error"   → TS 编译错误 → 本地 tsc 看报错
│   └─ 日志含 "EADDRINUSE"   → 端口冲突
│
├─ services.*.status == starting （长时间卡住）
│   ├─ 超过 2min 仍 starting  → 看日志确认容器已 "listening"
│   └─ 日志 "listening"       → CDS 状态延迟 bug，cdscli 自动识别为 running
│
└─ 所有服务都 error
    └─ 基础设施 / 宿主机问题 → infra health + 宿主机磁盘内存
```

## 诊断报告示例

```
=== help-me-check 报告 [trace:a1b2c3d4] ===

branchId: claude/fix-xxx
status  : error
services: api=error, admin=running

[根因匹配]
pattern : error CS\d+
cause   : C# 编译错误
found in: logs.api line 123

[上下文]
  error CS0103: The name 'Foo' does not exist in the current context
  at Program.cs(42, 13)

[建议]
1. 错误行号上面这段日志里就有，直接按它改；要复现的话，本地有 SDK 就 `dotnet build --no-restore`（最快），没有就翻这条部署自己的构建日志，或本仓库负责编译的那条流水线（如果有）
2. 修复 Program.cs:42
3. push 后等负责编译的那条流水线绿（那才是「编得出来」的判据）；项目已连 GitHub 且开着 autoDeploy 时 push 会自动部署，等它就位后冒烟即可，别再手动 `cdscli deploy`（会重复重启）——只有关了 autoDeploy 或分支被过滤掉时才需要手动

[环境变量检查]
  envKeys 包含 AI_ACCESS_KEY: [OK]
  envKeys 包含 JWT_SECRET   : [OK]
```

## 未命中已知模式时

仅提取与本次部署关联的脱敏错误类型、失败阶段与最少上下文。证据不足时写明未知项，不要求用户转发整份诊断、日志或环境。

## 常见伪阳性

| 现象 | 实际 | 处理 |
|------|------|------|
| 状态长时间为 starting | 进程监听不代表就绪 | 结合探活、部署记录和实际入口核对 |
| 404 | 版本、路由或目标可能不符 | 先核对运行版本与接口契约 |
| 认证 API 出现空体 500 | 代理或后端可能出错 | 对照脱敏日志与授权诊断，修复后在同一入口重验 |
| build_ts 跳过编译 | HEAD SHA sentinel 命中 | 这是正确行为（2026-04-18 修复后的机制） |

## 把慢接口改快

接入 CDS 的项目默认就有数据：CDS 转发每个请求时零配置自动计时（页面加载由浏览器上报），每 4 次有 1 次超过全局标准（P75）就算慢。一个项目有几个网站时，接入时声明了独立入口（`cds.web-entry-name` 加 `cds.subdomain`）的各算各的，没声明的先当一个。只问快慢时只读，不改代码。

1. **读**：优先用 `cdscli speed`（复用当前项目凭据，支持 `--site` / `--kind` / `--format json`）：

   ```bash
   cdscli speed overview                        # 达标率、离 95% 目标差距、六类标准、Top 慢接口
   cdscli speed report [--site <s>] [--kind <k>] # 按综合影响排序的慢接口分析报告与建议
   cdscli speed endpoint "<接口键>"             # 单接口 P50/P75/P95、30 天走势、慢因与分支对比
   ```

   如需直调接口（项目 Key 或包含该项目的全局 Key 均可，不打印凭据）：
   ```bash
   curl -fsS "${CDS_HOST%/}/api/projects/$CDS_PROJECT_ID/speed/report" -H "X-AI-Access-Key: ${CDS_PROJECT_KEY:-$AI_ACCESS_KEY}"
   ```
   返回 401 时换另一把已有的 Key 再试一次，都不行再按[认证](auth.md)接入。返回 404 说明这把 Key 看不到该项目。
2. **改**：先在代码里找到接口，确认真正耗时的一步，再改那一步。功能和返回内容不变，不用缓存掩盖。一次改一个原因，按项目规则测试、提交、推送。
3. **验证结果**：新版本部署后，这个接口在分支预览里被访问满 5 次，约 1 分钟内就出新结果。运行：
   ```bash
   cdscli speed verify "<接口键>" --branch <当前分支>
   ```
   - `verdict = pending`（`branches` 里该分支带 `fresh`）：新版本才攒了这么多次访问，还没有结论；无人访问时自己打开预览触发真实请求，不要拿本地耗时代替。
   - `verdict = improved`（无 `fresh` 且 `p75 <= std`）：这条分支已经改好；其他分支还在跑旧代码时，它会继续留在慢列表，合并主分支并替换旧流量后自动转入「已改好」。
   - `verdict = still_slow`：还没降到标准以内，继续排查剩余原因。

4. **向用户交代四件事**：
   - **影响了哪些指标**：接口 P75 前后对比与提速幅度，以及所属大类、网站/项目和全局达标率的带动变化；
   - **什么时候能看到效果**：新部署满 5 次真实访问约 1 分钟刷新分支读数，合并主分支承接流量后移入「已改好」；
   - **效果怎么展示**：单接口耗时走势回落标准线以下 + 「已改好」前后对比榜 + 系统与全局 30 天达标率曲线，附 `/perf?project=<项目编号>` 直达链接；
   - **统计周期**：P75 判定（4 次里 1 次超标即慢），近 2 天最近 20 次算当前，新版本满 5 次生效，每日北京时间 00:00 切点保留 30 天曲线，7 天无访问退出活跃统计。
   标准和归类由人在页面上改，觉得归错类时说明理由请用户改。
