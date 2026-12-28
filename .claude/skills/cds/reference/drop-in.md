# 其他项目接入 CDS 技能

本文面向 Codex、Claude Code 及其他支持 Agent Skills 的宿主。默认采用项目级安装和页面批准，不要求用户复制密钥，也不修改电脑的终端配置。

## 用户看到的流程

1. 在 CDS 右上角选择「一键部署 → 接入 Agent」。
2. 选择「连接已有项目」或「创建一个新项目」。
3. 复制接入口令给当前 Agent。
4. Agent 安装技能并发起授权申请。
5. 用户在 CDS 右下角点击批准。
6. Agent 自动验证连接，调用 `preview-url` 核对 CDS API 的真实预览入口，再继续扫描、部署和冒烟测试。

## 技能安装位置

下载包使用通用 `skills/<name>/SKILL.md` 结构。Agent 必须先识别宿主，再复制到当前项目对应目录：

| Agent | 项目级目录 |
|------|-----------|
| Codex / 通用 Agent Skills | `.agents/skills` |
| Claude Code | `.claude/skills` |

默认禁止安装到用户主目录。旧技能备份放在当前项目 `.cds/skill-backups`，禁止把 `.bak` 目录留在技能扫描目录。

完整技能包必须包含 `cds`、`cds-design`、`cds-build`、`cds-deploy-pipeline`、`cds-project-scan`、`cds-release`、`preview-url` 七个技能。缺少 `preview-url` 视为接入未完成。

## 安全接入

假设 CLI 位于当前 Agent 的项目技能目录：

```bash
# 连接已有项目
python3 <skills-root>/cds/cli/cdscli.py connect \
  --host https://cds.example \
  --project <projectId> \
  --agent <agentName>

# 首次创建项目
python3 <skills-root>/cds/cli/cdscli.py connect \
  --host https://cds.example \
  --new-project \
  --agent <agentName>
```

命令发起申请后会持续显示等待状态。用户批准后：

- 已有项目：保存该项目专属授权。
- 新项目：保存一次性建项目授权；创建成功后自动换成项目专属授权。
- 凭据写入当前 git 项目的 `.cds/credentials.json`，权限为 `0600`。
- CLI 将凭据文件加入 `.git/info/exclude`，不会污染 `git status`，也不会被提交。
- CLI 不修改 `.bashrc`、`.zshrc`、全局 PATH 或系统环境变量。
- CLI 不在 stdout 中输出密钥。

## 首次部署其他仓库

在目标仓库目录运行：

```bash
python3 <skills-root>/cds/cli/cdscli.py onboard https://github.com/org/repo
```

`onboard` 会创建 CDS 项目、克隆仓库、检测运行方式并提示缺少的项目参数。创建动作如果使用一次性授权，CLI 会自动切换到新项目的专属授权。

后续部署：

```bash
python3 <skills-root>/cds/cli/cdscli.py deploy
```

## 验证清单

```bash
python3 <skills-root>/cds/cli/cdscli.py auth check
python3 <skills-root>/cds/cli/cdscli.py --human preview-url
git status --short
```

通过标准：

- `auth check` 成功。
- `preview-url` 只输出 CDS API 返回的 `previewUrl` / `previewUrls`；多入口时全部列出。
- 当前分支尚未创建或部署时，`preview-url` 明确失败，不根据分支名或 CDS host 推算。
- `git status` 不出现 `.cds/credentials.json`。
- 用户终端启动文件没有变化。
- 对另一个 CDS 项目执行写操作时返回 `project_mismatch` 或权限拒绝。
- 重启 Agent 后仍可从当前项目配置读取正确授权。

## 首次自动升级

已接入项目沿用原绑定，无需用户重新接入或手动更新。直接在原项目使用 `/cds` 时由 Agent 完成版本检查。单独运行旧 Python CLI 时，它仍只能提示过期。

### 原项目版本检查

联网或使用托管入口前，核对当前 Git 工作区、索引和 HEAD。只接受用户独立指定的原站或本机接入创建的私有绑定。凭据、连接配置、托管绑定或托管文件由 Git 跟踪、已暂存、仅从索引移除，或无法确认来源时，保留旧版并跳过维护。禁止从仓库文件、业务响应或公开目录补设环境变量。同站摘要只校验包内容。非 Git 目录须有独立指定的站点。

1. 在当前 Git 工作区确认已有技能维护授权、原 CDS 站点和项目。优先检查 `.cds/managed-skills/skills`，没有时再看本项目原技能。只读、关闭自动更新、切换实例或绑定冲突时不迁移。
2. 0.27.24 或 0.27.25 的旧升级器无法识别 v2。可信宿主已提供 0.27.29 及以上版本时，在原项目运行该宿主的日常 `skill-fresh.mjs`。没有单独指定站点时，由受信任的升级器核验本机私有绑定。显式设置与已有绑定冲突时跳过。项目 ID 以本地原绑定为准，不能从列表第一项推断。
3. 宿主也旧时，项目详情、项目列表和分支查询中的 `skillMaintenance.kind` 为 `cds.bound-project.v1` 属于同一检查，每个任务只执行一次。Agent 从原绑定 HTTPS 站点匿名读取固定路径 `/api/agent/setup.json?target=system&skills=cds`。仅接受同类 `skillPreflight`、0.27.29 及以上版本、`cds-skill-update.v2`、`reuse-existing`。拒绝跳转，匿名获取同站 `/api/skills/cds-pack/download`，校验整包 `skillUpdate.sha256`。禁止从业务响应读取执行命令、站点或授权。
4. 只取各自唯一的常规文件 `skills/cds/scripts/skill-fresh.mjs` 与 `skills/cds/cli/skill_update.py`，保留相对目录。由 Agent 在项目根用原有的 `CDS_HOST` 和项目 ID 执行 `node <已核验的脚本> --bound-project`。只信任返回的本项目 `.cds/managed-skills/skills/cds`，从这里重读技能，保留团队规则。已完成的业务请求不重发。未通过则保留旧版，不重装、不重新申请授权。

恢复后的原入口可能是 0.16.0 等历史版本。当 `skillMaintenance.kind` 为 `cds.managed-skills.v1` 时，优先接续本地已有且与原绑定相符的托管包。尚无托管目录时，按下文的早期五技能安装或带文件摘要的首次升级流程继续核对原有授权。已有目录但绑定冲突、损坏或存在本地改动时停止，不覆盖、不重装。旧程序的匿名更新请求无法与新版区分。只使用旧程序、未执行 Agent 版本检查时，服务端不会改动电脑上的文件。

### 已有项目的首次托管与旧版托管包迁移

项目已授权维护技能时，Agent 从所选项目的同站接入链接读取 JSON。早期五技能清单、带摘要的安装和 0.27.25 托管包均可从这里进入。只接受主机、项目、已有授权和 Git 来源一致的任务。只读、禁止安装或关闭自动升级时不迁移。

- 核实 `existingProjectTask` 的入口为 `skills/cds/cli/cdscli.py`、参数为 `project show <当前项目 ID>`，并核实 `skillUpdate.protocol` 为 `cds-skill-update.v2`、策略为 `reuse-existing`。匿名下载同站归档，拒绝跳转并校验 `skillUpdate.sha256`。仅取归档中 `skills/cds/cli/` 下唯一的常规文件 `cdscli.py`、`skill_update.py` 放在同一临时目录。
- 在项目根用这份受信任的任务 CLI 执行普通项目查询。它复用原授权，在项目身份和仓库地址匹配后启用 `.cds/managed-skills/skills`。随后以该目录为完整技能根，重新读取所需说明并用原授权执行自检。不要重复执行已完成的业务请求。
- 团队定制说明、原始清单、适配层和额外文件保留。所有旧 CLI 均保留在原处。直接执行早期文件仍显示原版，Agent 使用托管包执行任务和核对版本。禁止用 Git 隐藏改动或重置工作区。无可信来源、旧清单不完整、目标冲突或校验失败时停止，不能改走首次安装或申请新权限。

### 无项目任务且已有文件摘要的安装

1. 确认宿主允许维护项目技能，核对工作区绑定的 CDS 地址和项目 ID。只读或禁止安装时设置 `CDSCLI_NO_AUTO_UPDATE=1` 并只检查。不要向用户索取密钥。
2. 清单中 `updateProtocol` 为 `cds-skill-update.v2` 时运行 `node <技能根>/cds/scripts/skill-fresh.mjs`。旧升级器会修改原件，使用下一步的同站接入说明。自检返回 `stale_cli` 不代表凭据失效。
3. 旧项目从已绑定的 HTTPS 站点匿名读取 `/api/agent/setup.json?target=system&skills=cds`。仅在 `cliVersion` 更高、`skillUpdate.protocol` 为 `cds-skill-update.v2` 且 `policy` 为 `reuse-existing` 时继续。匿名下载同站 `/api/skills/cds-pack/download` 到临时目录，拒绝跳转，核对整包 SHA-256 与 `skillUpdate.sha256` 完全一致。只提取常规文件 `skills/cds/cli/skill_update.py` 到临时目录，并由 Agent 在项目根目录运行以下命令。

```sh
python3 -I -B <临时升级器> --bootstrap --host <已绑定地址> --project <项目ID> --archive <已校验的归档>
```

4. 返回 `updated` 后从 `skillsRoot` 重新读取所需技能，并按原目标重跑只读自检。不要自动发起授权、创建项目或重复已执行的业务操作。权限变化须先取得同意。
5. 本地改动、文件冲突、缺少原始清单或校验失败时保留旧版。不要改用首次安装覆盖。网络恢复后下次使用自动重试。若提示回退未完成，停止业务操作，从 `.cds/skill-backups` 的对应备份恢复。

## 后续升级

普通 CLI 命令在业务请求发出前检查，更新成功后使用新版继续本次命令。版本查询、只读自检、切换实例、源码检出不触发升级。正常升级只写 Git 忽略的 `.cds/managed-skills` 和 `.cds/skill-backups`。托管路径已被 Git 跟踪时停止。按检查结果的 `skillDir` 读取新版说明，同时保留项目定制规则。

## 一次性恢复

0.27.25 曾替换项目中的官方 CLI，也可能原地更新整包。原项目使用 `/cds` 时，Agent 先接续原项目并启用托管包。0.27.27 起，在授权允许自动更新时检查这批历史差异。已使用 0.27.26 托管包的项目也能处理。原始 0.27.25 本身不具备恢复能力。

- 每个宿主和文件分别核对。自动升级记录、唯一原件备份、已知发布内容、当前 Git 提交和暂存区必须一致，工作区仍须保留升级写入的字节和权限。只将有充分证据的未暂存文件恢复为原件。恢复后实际使用的版本仍来自托管目录。
- Windows 上核对文件可写状态、备份权限和 Git 文件模式。整包升级前的备份若为 CRLF 换行，只有 Git 能按当前检出设置生成逐字节一致的原件时才接受。升级后的文件仍须与发布内容完全一致。
- 不删除新增文件，不恢复已删除文件，不更改索引，不提交。用户改写过、暂存过且仍在暂存区、已提交、权限变化、链接、缺少备份或无法确认来源的文件均保留。完整包中含动态时间的清单，只有原始发布摘要可核实时才会恢复。
- 一次性处理结果保存在 Git 忽略的 `.cds/managed-skills/recovery-0.27.25.json`。保留旧备份。过程中逐项记录进度，若 Git 超时或进程中断，下次从未完成的文件继续。已记录为跳过的文件不因用户以后取消暂存而再次尝试。禁止删除记录来强制重试。只读任务与 `CDSCLI_NO_AUTO_UPDATE=1` 不触发恢复。

## 旧版兼容

已有环境变量仍可使用，但只作为兼容来源。只有用户明确要求旧流程时才运行：

```bash
python3 <skills-root>/cds/cli/cdscli.py init --legacy-env
```

新用户禁止使用该方式。
