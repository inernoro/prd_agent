# 维护者工作流（prd_agent/cds 仓库维护者专用）

> 这篇给 **我**（`inernoro/prd_agent` 的维护者）看。
> 消费方下载用户的升级流程在 [drop-in.md](drop-in.md)，两码事。

---

## 核心认知

技能源码在本仓库的 `.claude/skills`。分支检查、合并和 CDS 实例更新分别核对。实例上线后，检查匿名接入元数据的 `cliVersion` 和 `skillUpdate.sha256` 是否对应同一实例的公开压缩包，再检查旧项目首次升级和新版日常调用。

## AI 辅助同步（推荐工作流）

站点授权必须先于版本查询和归档下载。回归覆盖 Git 索引、HEAD、已移出索引的副本、托管入口和无法读取 Git 的情况。确认不会向未核实的站点请求元数据或归档，同时保留本机私有绑定及自建站点的静默升级。

原项目的 `/cds` 由 Agent 执行[原项目版本检查](drop-in.md#原项目版本检查)。匿名请求无法区分 0.27.25 与 0.27.26，不按来源 IP、请求顺序或时间猜测协议。旧版的项目与分支查询仅提供同站检查标识。回放须用固定提交的 CLI、版本脚本与旧升级器产生真实差异，确认旧程序独自运行仍拒绝 v2，再验证可信宿主的日常检查。区分历史回放与未迁移的真实工作区。

早期五技能安装使用 `project show` 的已认证回执和 Git 来源核对归属。首次迁移和常规更新统一使用 `cds-skill-update.v2`，只在 Git 忽略的托管目录中发布和备份。v1 会原地改写项目文件，禁止将 v2 包标成 v1。回归须覆盖早期项目、带文件摘要的安装、已有托管包和两个宿主。对比前后的 Git 状态、索引、团队定制、未跟踪文件与活动版本，保留冲突、中断和断网场景。不得靠执行显式升级命令代替普通项目查询取证。

0.27.25 遗留恢复是一次性例外。历史 CLI、文件清单与备份来源以发布提交和已核验的官方包为准。禁止用用户磁盘上当前文件的摘要扩展可恢复范围。历史版本只作测试数据。回归须核对正常项目查询、用户编辑、暂存、提交、双宿主、备份不唯一、权限、链接、重复使用及检查期间并发编辑。

### 修改随仓库分发的技能包

修改 `skill_update.py` 后，评审升级器内容并按 LF 换行核对 SHA-256，同步更新可信入口 `cdscli.py` 与 `skill-fresh.mjs` 内固定的摘要，再生成分发清单。两个入口只运行已校验的同一份内容。工作区清单不能替代入口中的摘要。回归需覆盖版本查询、普通业务查询、旧版接续和 Windows 换行。

修改 `cds`、`cds-design`、`cds-build`、`cds-project-scan`、`cds-deploy-pipeline`、`cds-release` 或 `preview-url`
后，同步递增 CLI 的 VERSION 和 cds/SKILL.md 的版本。升级涉及新权限时必须在两种清单生成器中将 updatePolicy 改为需要确认的策略，不能沿用 reuse-existing。然后在仓库根运行 `pnpm -C cds run sync:skill-manifest`，将生成的
`cds/cli/cds-skill-manifest.json` 与改动一同提交。它记录完整包的版本与文件 SHA-256，
使仓库内 CLI 无需下载即可通过 `setup-check`；CI 会拒绝缺失或过期的 manifest。
匿名下载和已登录导出也使用同一生成器。预览镜像仍需 CI 构建并实际冒烟通过后才发布。

**你一句话，Agent 全包**：

> 改完 CDS 端点后，**必须用明确包含 "cds" 的指令**（避免误触发）。
> 认可的触发词（SKILL.md 保持同步）：
>
> - `/cds-sync`
> - `/cds-sync-skill`
> - `帮我同步 cds 技能`
> - `cdscli sync-from-cds`
>
> 禁止 Agent 把 `"同步技能"` / `"更新技能"` 这种泛指令当成触发 —— 日常对话里
> 这两个词可能指代任何技能（写文档、写 skill-validation 等）。

### CDS 未来独立仓库后的路径处理

CDS 目前**临时住在** `prd_agent/cds/` 下，未来会搬出成独立仓库。
工具已经抽象了路径解析，不假设 monorepo：

| 解析优先级 | 来源 |
|-----------|------|
| 1 | `cdscli sync-from-cds --routes-dir /path/to/cds/src/routes` |
| 2 | `$CDS_ROUTES_DIR` 环境变量 |
| 3 | `git rev-parse --show-toplevel` + `cds/src/routes`（当前 monorepo 兜底）|
| 4 | 相对 cli 文件反推（最脆弱，只作最后兜底）|

CDS 独立仓库后，你在 cds 仓库内跑 `cdscli sync-from-cds`，git root 推断
自动就是 cds 仓库根 → 找 `./src/routes` 即可（改一下 3 号兜底逻辑）。
或者维护者仅在当前进程显式传 `CDS_ROUTES_DIR`；不要为了该参数修改终端启动文件。

整个流程：

```
你: "我刚加了 POST /api/projects/:id/archive，帮我同步技能"
 ↓
Agent 读 SKILL.md 里「维护者：我改了 CDS」段 → 知道要走 6 步
 ↓
Agent: $ cdscli sync-from-cds
 → 拿到 JSON: { newInCds: ["POST /api/projects/:X/archive"], ... }
 ↓
Agent 用 `/cds-plan` 展示分阶段执行计划：
  "检测到 1 个新端点。建议：
   1. cli/cdscli.py 加 cmd_project_archive:
      def cmd_project_archive(args):
          body = _call('POST', f'/api/projects/{args.id}/archive')
          ok(body, note=f'项目 {args.id} 已归档')
   2. argparse:
      pa = proj.add_parser('archive'); pa.add_argument('id')
      pa.set_defaults(func=cmd_project_archive)
   3. reference/api.md 项目段加一行:
      | POST | /api/projects/:id/archive | cdscli project archive <id> |
   4. VERSION: 0.2.0 → 0.3.0 (minor bump, 加新命令)
   确认 OK 吗？"
 ↓
你: "OK" / "archive 改成 close，更符合 CDS 里其它命名"
 ↓
Agent 按最终版改三个文件 → 本地自检 → 汇报
 ↓
你: "commit push"
 ↓
Agent 提交 + push
 ↓
CDS 下次 self-update 拉到新代码 → 已接入项目下次通过 Agent 使用时按绑定自动升级
```

**关键属性**：
- Agent **不会擅自改代码**：步骤 2 必须等你确认
- Agent **不会跳过自检**：改完必须跑 `--help` 和 `sync-from-cds` 复测
- Agent **不会自动 commit**：commit 明确由你发指令（CLAUDE.md §5 硬规定）
- Agent **全程透明**：每步告诉你在读什么写什么，不是黑箱

## 改技能的三种常见场景

### 场景 A：CDS 加了新 REST 端点，要给 CLI 加对应命令

1. 改 `cli/cdscli.py`：
   - 在 "NEW: init wizard, scan, smoke..." 段后新增 `cmd_xxx()` 函数
   - 复用 `_call()` / `_request()` / `ok()` / `die()` 辅助
   - 返回 `ok({...})` 形 `{ok, data, trace}` JSON（`--human` 走分支）
2. 在 `_build_parser()` 结尾前加 subparser：
   ```python
   xx = sub.add_parser("xxx", help="说明")
   xx.add_argument("id", help="...")
   xx.set_defaults(func=cmd_xxx)
   ```
3. **bump VERSION** —— 改 `cdscli.py` 顶部的 `VERSION = "x.y.z"`。
   规则：加端点/命令 = minor（0.1.0 → 0.2.0）；修 bug = patch（0.2.0 → 0.2.1）；
   破坏性改动 = major（实际上社区极少跨 major）。
4. 本地测：
   ```bash
   CLI="python3 $(git rev-parse --show-toplevel)/.claude/skills/cds/cli/cdscli.py"
   $CLI --help          # 新命令在列表里
   $CLI xxx --help      # 子 help 展开
   $CLI xxx <args>      # 真连 noroenrn 跑一次
   ```
5. 如果端点需要 reference 文档（比如新端点的契约、认证要求），**同时改**
   `reference/api.md` 加一行。**不要让 reference 和 CLI 失同步**。
6. commit → push → CDS 实例更新后，核对公开归档与老项目的自动升级路径。

### 场景 B：CDS 改了某个响应字段（schema drift）

举例：`/api/projects` 把 `runningServiceCount` 改名为 `activeServiceCount`。

1. 改 `cli/cdscli.py` 里用到该字段的所有地方：
   ```bash
   grep -n "runningServiceCount" .claude/skills/cds/cli/cdscli.py
   ```
2. 改 `SKILL.md` + `reference/api.md` 的示例。
3. bump minor VERSION（字段改名是消费方可感知的变化）。
4. 本地跑 `cdscli project list --human` 确认字段没了。
5. **留个兼容回退**：读新字段，同时 fallback 读旧字段，这样即使消费方
   CDS 还是老版本 CLI 也能继续用：
   ```python
   count = p.get("activeServiceCount", p.get("runningServiceCount", 0))
   ```

### 场景 C：加根因模式（帮助诊断失败）

每次生产遇到新种类的报错日志，**立刻**把它加进 `cmd_help_me_check` 的
`patterns` 列表：

```python
patterns = [
    (r"error CS\d+", "C# 编译错误", "..."),
    (r"your new pattern here", "可读原因", "具体修复建议"),
    # ...
]
```

这是**单向增长**的列表——永远不要删，哪怕模式过时也留着，因为老 CDS
上的 bug 还在用老错误文案。bump patch VERSION。

## VERSION 字段的"两处对齐"

VERSION 字符串现在住在两个地方，**都要 bump**：

1. `cdscli.py` 的 `VERSION = "0.2.0"`（CLI 自身知道）
2. 服务端 `/api/cli-version` 读取 **同一个** cdscli.py（自动同步，不用改）

所以只要你 bump `cdscli.py` 里的 VERSION 常量就够了。服务端下次启动会通过
`readBundledCliVersion()` 重新读这个值（60s 缓存）。

## 发版 checklist（prd_agent 维护者清单）

```
改动前：
- [ ] 明确改的是哪一类：新命令 / schema drift / 根因模式 / 文档
- [ ] 如果涉及 CDS API 变更，CDS 那头已经改好并自更新到 noroenrn

改动：
- [ ] cli/cdscli.py 代码 + 新 help 文案
- [ ] reference/*.md 对应章节
- [ ] SKILL.md 如果影响顶层命令表，同步
- [ ] VERSION 常量 bump

本地验证：
- [ ] python3 cdscli.py --help 正常列出
- [ ] python3 cdscli.py <new-cmd> --help 子 help 正常
- [ ] python3 cdscli.py <new-cmd> <args> 真连 noroenrn 成功
- [ ] tar -czf /tmp/t.tar.gz -C /tmp/fake-root .claude/
      然后解到别的目录 → cdscli.py 独立跑得通（测通用 skills/ 包结构）

push 前：
- [ ] changelogs/YYYY-MM-DD_cds-skill-xxx.md 加碎片
- [ ] commit 消息写明新 VERSION + 主要变更

push 后：
- [ ] noroenrn 手动 self-update 验证新 cdscli 生效
- [ ] 点一次下载 tar.gz，确认根目录是 `skills/` + `manifest.json`
- [ ] 用 `connect` 验证页面批准，确认没有修改 shell profile 或输出密钥
- [ ] 没有惊吓 → 收工
```

## 反面案例（我自己犯过的错，记在这里避免复发）

| [FAIL] 我做过什么 | 结果 | [OK] 应该怎么做 |
|---------|------|---------|
| 改了 CLI 没 bump VERSION | 消费方 `cdscli version` 一直显示老版本，没人知道该升级 | 代码改动 = VERSION bump，机械动作，不要想 |
| 改了端点没改 reference/api.md | AI 助手在其他会话继续用旧 API 名字，人肉 debug 半天 | grep 所有 reference/ 和 SKILL.md 里的旧名字 |
| 在 SKILL.md 顶部写新触发词但没在 cli/ 加命令 | 用户喊 `/cds-xxx` 发现"命令不存在" | SKILL 触发词必须有对应 CLI 命令支撑 |
| 改 compose YAML 生成逻辑忘了本地跑 | 推到 noroenrn 发现 YAML 语法错 | scan 一次本地目录 → head 10 肉眼验证 |
| 删 patterns 里老模式（觉得过时） | 老分支 bug 不再匹配，help-me-check 退化 | patterns 只增不减，纯追加 |

## 升级影响追踪

想知道哪些用户还在用老 cdscli？看 CDS 的 Activity Monitor 里的请求头：
每个 cdscli 请求都带 `X-CdsCli-Version: x.y.z`。做 dashboard 统计即可。
（当前还没做这个面板，但数据已经在了。）

## 何时要 breaking change（major bump）

罕见。真正破坏性的只有：
- CLI 移除某个命令（比如合并两个命令为一个）
- CLI 改 CLI 参数语义（`--foo` 从布尔变成 string）
- JSON 输出结构翻天覆地

这种时候：
1. major bump（1.0.0 → 2.0.0）
2. 顶部 README 写 **Migration** 段
3. 给旧命令留**别名**，打 DeprecationWarning 一到两个 minor 版后再删
4. 周知消费方：在 Dashboard 项目卡片弹一次 toast "cds 技能 v2.0 发布，请 `cdscli update`"

## 相关文件速查

| 文件 | 谁改 | 何时改 |
|------|------|-------|
| `cli/cdscli.py` | 维护者 | 新命令 / 根因模式 / 输出改版 |
| `SKILL.md` | 维护者 | 顶层命令表 / 触发词 / 快速场景 |
| `reference/api.md` | 维护者 | CDS API 契约变化 |
| `reference/diagnose.md` | 维护者 | 新根因 + 决策树扩展 |
| `reference/auth.md` | 维护者 | 鉴权链路变化（rare）|
| `reference/scan.md` | 维护者 | 扫描启发式 / compose 规范 |
| `reference/smoke.md` | 维护者 | 冒烟策略 / 端点优先级 |
| `reference/drop-in.md` | 维护者 | 消费方接入体验变化 |
| `reference/maintainer.md` | 维护者 | 本文件 —— self-referential |
| `cds/src/routes/branches.ts` `/api/cli-version` | 维护者 | 实际上不用改，读 cdscli.py 的 VERSION |
| `cds/src/routes/branches.ts` `/api/export-skill` | 维护者 | 打包逻辑需要变时（新增 reference 子目录等）|


## 双站技能同步与收据

主备应分发同一完整技能包。分别基于各站当前运行提交发布技能范围内的更新，保留各站业务代码；
下载后比较版本与源码摘要，不能只看主站成功。公开主备快照来自仓库根目录，项目目录可覆盖，
包内不放任何站点授权；接入与续部署沿用核心技能中的完整流程。

技能改动后执行 `python3 <已安装的CDS技能目录>/scripts/refresh_manifest.py` 刷新包内收据；
CI 对拍公开目录与收据，匿名安装及登录下载均需覆盖全部五项技能。不要移除另一站已有的 CLI
命令、自检能力或测试以实现表面版本一致。凭据只在各自站点接入与本地私有存储中管理。
