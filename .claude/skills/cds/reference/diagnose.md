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

接入 CDS 的项目默认就有数据：CDS 转发每个请求时记下耗时，每 4 次有 1 次超过标准就算慢。一个项目有几个网站时，接入时声明了独立入口（`cds.web-entry-name` 加 `cds.subdomain`）的各算各的，没声明的当一个。只问快慢时只读，不改代码。

1. **读**：取慢的接口、慢在哪、先查什么。项目 Key 或范围包含该项目的全局 Key 都能读，用环境里已有的，不打印。`CDS_HOST` 没带协议时补 `https://`。

   ```bash
   curl -fsS "${CDS_HOST%/}/api/projects/$CDS_PROJECT_ID/speed/report" -H "X-AI-Access-Key: ${CDS_PROJECT_KEY:-$AI_ACCESS_KEY}"
   ```

   返回 401 时换另一把已有的 Key 再试一次，都不行再按[认证](auth.md)接入。返回 404 说明这把 Key 看不到该项目。
2. **改**：先在代码里找到接口，确认真正耗时的一步，再改那一步。功能和返回内容不变，不用缓存掩盖。一次改一个原因，按项目规则测试、提交、推送。
3. **看结果**：新版本部署后，这个接口在分支预览里被访问满 5 次，约 1 分钟内就出新结果。读 `/api/projects/$CDS_PROJECT_ID/speed/endpoint?key=<接口>`，key 用报告末尾给的写法并做 URL 编码：
   - `branches` 里这条分支有 `fresh`，表示新版本才攒了这么多次访问，还没有结论；
   - 没有 `fresh` 且 `p75` 低于 `item.std`，就是改好了；
   - 其他分支还在跑旧代码时，它会继续留在慢的列表里，合并部署后才移到「改好了」。
   没人访问时自己打开预览走一遍对应页面，不要拿本地耗时代替。没改好就继续找原因。

告诉用户：哪个接口、原来多少、现在多少、改了什么，附 `/perf?project=<项目编号>`。标准和归类由人在页面上改，觉得归错类时说明理由请用户改。
