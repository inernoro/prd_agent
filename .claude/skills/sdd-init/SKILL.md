---
name: sdd-init
description: "明确请求 /sdd-init 或为当前项目初始化 SDD 角色套装、共用规则与文档骨架时使用。已有文件和导入关系优先。仅问如何开始或盘点安装状态时只读。"
---

# SDD 初始化 — 把技能套装变成一套能用的工作方法

> **版本**：v1.0.0 | **状态**：已落地 | **触发**：`/sdd-init` 或明确要求初始化当前项目的角色套装、规则与文档骨架。

## 初始化范围

只问安装后如何使用、缺什么或要求评估时只交付发现与建议。明确委托初始化时按现有结构增量补齐。保留用户内容、宿主专属规则、导入和符号链接。不创建 Git 仓库、不安装技能或 hooks，不将初始化扩展为推送、发布或远端登记。

## 探测项目与角色

从当前根目录的构建清单、锁文件、文档目录和现有规则判断项目类型。核对 `AGENTS.md`、`AGENTS.override.md` 与 `CLAUDE.md` 的导入关系，检查 `.claude/skills` 和 `.agents/skills` 的实际技能，按真实路径去重。保留双宿主探测顺序。以下示例只列出实际存在的技能入口，不运行安装。

```bash
for d in .claude/skills .agents/skills; do
  [ -d "$d" ] || continue
  for file in "$d"/*/SKILL.md; do
    [ -f "$file" ] || continue
    printf '%s\n' "$file"
  done
done
```

下表用于推断候选角色，多个套装可并存。

| 探测到 | 推断 |
|---|---|
| 装了 `product-document-generator` / `skill-validation` / `cds-plan` | 角色 = 产品经理 |
| 装了 `code-hygiene` / `human-verify` / `conflict-resolution` | 角色 = 开发 |
| 装了 `acceptance-checklist` / `acceptance-test-design` | 角色 = 测试 / 验收 |
| 有 `package.json` | Node 项目，构建命令从 `scripts` 字段读 |
| 有 `pyproject.toml` / `requirements.txt` | Python 项目 |
| 已有 `doc/` 或 `docs/` | 增量补齐模式，**不覆盖已有文件** |
| 已有规则或导入关系 | 保留现有入口与正文，仅列缺口。指定增补时才按其范围修改。 |

## 确定需要的输入

复用已知的项目名称、定位、角色和文档目录。已有 `docs/` 或 `doc/` 时沿用，不另起平行目录。新项目无约定时默认 `doc/`。仅对影响结果且无法推导的定位、模板或多目录选择合并提问，给出采用的默认值。

## 生成骨架

只在已授权范围创建缺失项，写入前复核目标未变化。现有文件不覆盖、不默认追加。既有入口与导入方向优先，不能产生循环导入。

| 新项目宿主 | 共用正文与入口 |
|---|---|
| 只有 `.claude/skills` | 在 `CLAUDE.md` 写共用正文 |
| 只有 `.agents/skills` | 在 `AGENTS.md` 写共用正文 |
| 两者都有 | 共用正文只写 `AGENTS.md`，`CLAUDE.md` 单独一行 `@AGENTS.md`，其后仅放宿主差异 |

已有共用 `AGENTS.md` 且缺 Claude 入口时，确认没有反向导入后可新建导入文件。若已有独立正文、覆盖文件或冲突，保留现场，列出整合建议。不要自动改写已有入口。

| 产物 | 来源模板 | 说明 |
|---|---|---|
| 共用规则与适用的宿主入口 | `reference/claude-md-template.md` | 项目信息、八项约束、动态发现入口 |
| `{{DOC_DIR}}/rule.doc.naming.md` | `reference/doc-naming-rule.md` | 文档命名规范，SDD 的地基 |
| `{{DOC_DIR}}/guide.list.directory.md` | 见下方「文档索引怎么写」 | 人类可读的文档清单 |
| `changelogs/.gitkeep` | 空文件 | 变更记录碎片目录 |
| `{{DOC_DIR}}/spec.<项目名>.md` | `reference/doc-templates.md` 的 spec 模板 | 第一份文档，让用户有地方下笔 |

以下占位符只替换到已确认的共用正文和文档模板中。

- `{{PROJECT_NAME}}` → 目录名或用户给的项目名
- `{{PROJECT_ONE_LINER}}` → 项目中已核实的一句话定位
- `{{DOC_DIR}}` → `doc` 或 `docs`
- `{{BUILD_COMMANDS}}` → 从 `package.json` scripts / `pyproject.toml` 探测出的真实命令；探测不到就写「（待补：本项目的构建/测试命令）」，**不要编造**
- 技能详情仅在初始化报告中列出。从真实头部解析 `name` 和 `description`，兼容 YAML 折叠与多行。触发别名以正文和声明为准，不按目录猜测。用途用简短中文说明，分为日常工作和平台工具。不要把技能总表写入规则文件。

### 文档索引怎么写

索引使用 `guide.list.directory.md` 和项目的命名约定。新建文档目录采用模板约定，禁止额外创建不合规的 README。


内容是一张表 + 一段怎么加新文档的说明：

```markdown
# 文档目录

> 本目录的命名规范见 `rule.doc.naming.md`。新增文档前先读它。

| 文件 | 类型 | 说明 |
|---|---|---|
| `rule.doc.naming.md` | 规范 | 文档命名规范 |
| `spec.<项目名>.md` | 规格 | 产品要做什么 |

## 新增文档

1. 选前缀：spec / design / plan / rule / guide / report / debt
2. 命名 `{前缀}.{应用名}[.{子模块}].md`
3. 建完回来在上表加一行
```

## 验证与交付

按实际产物报告，检查路径、导入、链接、模板替换结果及构建依据。再次运行应不重复创建或覆盖。

```
SDD 初始化完成

【已生成】
  <实际规则入口>                 共用正文或导入关系
  <DOC_DIR>/rule.doc.naming.md        文档命名规范
  <DOC_DIR>/guide.list.directory.md   文档索引
  <DOC_DIR>/spec.<项目>.md             第一份需求文档（骨架）
  changelogs/                   变更记录目录

【已跳过】（文件已存在，未覆盖）
  <逐条列出>

【已装技能】<N> 个
  <技能名>  <触发词>  <一句话用途>

【缺什么】
  <按角色对照 reference/role-playbooks.md，列出该角色常用但当前没装的技能 + 下载命令>

【下一步做什么】
  1. <按角色给的第一个动作，具体到敲哪个斜杠命令>
  2. <第二个动作>
  3. <第三个动作>
```

下一步来自 `reference/role-playbooks.md`，只推荐已核实可用的入口。涉及新增安装或外部操作时仅列要求，不代为执行。

## 硬约束

- **不覆盖**：任何已存在的文件都跳过，只在报告里列出。用户的东西比模板重要。
- **不编造**：探测不到构建命令就写「待补」，不要猜一个 `npm start` 填上去。
- **可执行** 根据实际角色列出下一步和前置条件，无可用入口时写明缺口。
- **不加 emoji**：所有生成内容禁止 emoji 字符，状态和重要程度用文字分级表达。

## 参考文件

| 文件 | 内容 |
|---|---|
| `reference/claude-md-template.md` | 共用规则模板，按宿主选择正文位置 |
| `reference/doc-naming-rule.md` | doc/ 七类前缀命名规范 |
| `reference/doc-templates.md` | 七类文档各自的骨架模板 |
| `reference/role-playbooks.md` | 各角色的技能清单、第一步动作、典型工作流 |
