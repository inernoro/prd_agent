# findmapskills 技能包

PrdAgent 海鲜市场的官方操作技能。支持搜索、下载、用户上传与更新检查；平台维护者还可按仓库官方目录流程同步和验证发布。

版本见 `SKILL.md` 头部的「版本」行。最新版下载：`$PRD_AGENT_BASE/api/official-skills/findmapskills/download`
（`$PRD_AGENT_BASE` 在下发的技能包里已经预置成实际地址，无需自己设）。

下载或更新时可以用 `MAP_MARKETPLACE_PROJECT` 登记已确认可展示的项目名，个人使用可以留空。操作见 [下载与安装](SKILL.md#下载与安装)。

## 安装到哪

**装到项目级技能目录，不是用户主目录。** 技能跟着项目的版本库走，团队每个人 clone 下来都有；
装到 `~` 的话，人一走团队什么都不剩。宿主识别与 CDS 初始化脚本同一套约定：

```bash
# 装到项目级，且**存在几个宿主就装几个**。
# 一个仓库可能同时装了多个 Agent（比如同时有 .claude 和 .agents）：
# 只装第一个命中的，从另一个 Agent 跑就「装完了一个技能都看不见」。
SKILLS_DIRS=""
for h in .claude .agents; do
  [ -d "$h" ] && SKILLS_DIRS="$SKILLS_DIRS $h/skills"
done
[ -n "$SKILLS_DIRS" ] || SKILLS_DIRS=".agents/skills"   # 一个都没有时兜底
for d in $SKILLS_DIRS; do mkdir -p "$d" && unzip -o findmapskills.zip -d "$d"; done
```

装完重开 AI 编程工具，说「找个海鲜市场里做 X 的技能」即可触发。

## 凭据

公开搜索、下载和更新轮询不需要凭据。**上传、收藏需要 API Key**：

```bash
mkdir -p ~/.codex/secrets
umask 077
printf '%s\n' '<只在页面显示一次的 Key>' > ~/.codex/secrets/prd-agent-api-key
chmod 600 ~/.codex/secrets/prd-agent-api-key
export PRD_AGENT_API_KEY="$(cat ~/.codex/secrets/prd-agent-api-key)"
```

Key 只能存在本机 secrets / Keychain / CI Secret，或当前 shell 的临时变量。
禁止写进仓库、`.claude/settings.local.json`、PR 描述、验收报告或任何公开日志。

## 与 CDS 初始化的分工

两条路都能把技能装进项目，职责不同，别混用：

| 场景 | 走哪条 | 要凭据吗 |
|---|---|---|
| 从零把一个项目立起来（装齐一个角色需要的全套） | CDS 的「项目初始化」，一条命令 | 不要 |
| 搜索市场、看详情、按需装单个技能 | 本技能 | **不要** |
| 上传自己的技能、收藏 | 本技能 | 要 API Key |
| 公开轮询、检查官方版本 | 本技能 | 不要 |
| 平台仓库官方同步与上架 | 本技能的官方发布参考 | 搜索下载免凭据；Git/发布权限按现有平台流程 |

读技能一律免凭据 —— 别因为这张表把人劝回注册流程，那正是本次改动要消掉的摩擦。

两边的安装目录约定完全一致，不会在同一个项目里分裂出两处技能库。

## 文档

从 [SKILL.md](SKILL.md) 选择操作路径。官方维护读 [同步与发布](references/official-publishing.md)，遇到实际工具、版本与下载问题读 [实战坑与处理](references/field-notes.md)。两个参考文件都随官方 ZIP 分发。
