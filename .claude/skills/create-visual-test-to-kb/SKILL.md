---
name: create-visual-test-to-kb
description: "用于执行 /验收、/视觉验收、/video-check、视频验收、实走录屏与重剪、页面或功能验收、回归验收、视觉测试、功能交付收尾中的正式验收、验收报告纠偏与归档（create visual test）。先做验收设计和场景编排，真人路径取证，按 ZZ 照做风标准生成，经准入、CDS 项目归档和线上打开验证后交付可达深链。只列人工清单、代码审查或离线诊断不构成正式验收。先电脑后手机，按实际时间和原速呈现操作、结果与问题等级，复核压缩后的播放器、字幕和页面文字是否清晰。"
metadata:
  version: 1.8.0
---

# 验收归档 v2 — 统一视觉验收全流水线

> **版本**：v1.8.0 | **状态**：已落地 | **触发**：`/验收`、`/视觉验收`、"视觉验收"、"验收"、"视觉测试"、"实走录屏"、"视频验收"、`/video-check`、"验收归档"、"create visual test"

> 一条不可分的流水线:**标准定义测什么/怎么截/怎么命名 → 模拟人类浏览器取证 → 证据落 CDS 验收中心出直达深链**。
> 主纲在此,完整规则按需加载(见下"按需文件")。规则 SSOT 先读仓库 `doc/`,外部技能包才读 `references/rules/`;`reference/standard-v2.md` 是执行协议和准入下限,同样必读。

未接入设计的项目可直接执行本技能，无需设计稿和框架。接入设计后沿用同一套检查与报告，按 [CDS 验收入口](../cds/reference/acceptance-reports.md) 从实际运行解析任务，核对同一项目、版本、提交后回写证据。

## 操作入口与 MECE 覆盖（2026-10-15 更新）

每份报告必须有「操作入口」：从登录后首页开始，逐步列出导航、按钮、对象选择、最终面板及预期可见状态，配入口截图；有简版时该章节必须默认可见，不能藏在完整版或只给深链。

数据库、连接或权限类验收按通道 × 数据库类型 × 操作类型建立覆盖账本，再覆盖角色/审批、生命周期/异常、隔离/清理、明暗主题。通道至少区分 UI、CLI/技能和原生工具；操作区分 CRUD、批量、事务、克隆/恢复/迁移和引擎特性。全组合只是候选集，按真实能力标记已通过、失败、未支持、按设计拒绝、未执行，不把不适用或只读拒写算成功能已实现。对未执行项列补跑入口和关闭条件。

技能发布到市场后，必须读回条目的 version/updatedAt，并重新下载安装包核对 CLI 与文档版本；上传成功不能代替消费端校验。

## 交付视频前先按人类视角验收

## 技能版本单源同步与页面强绑定（强制）

- 每次修改本技能的执行协议、归档脚本、页面模板或质量门禁（`SKILL.md`、`reference/standard-v2.md`、`scripts/` 非测试文件），**必须同步递增**本文件 `metadata.version` 与顶部 `> **版本**：vX.Y.Z`（CI `Acceptance Report Gate` 会自动拦截未升版改动）。
- `archive_report.py` 动态读取本文件 `metadata.version`，强制写入每份生成页面的 `<html data-skill-version>`、`<meta name="acceptance-skill-version">`、首屏与页脚可见的 `模板 vX.Y.Z` 标识、`acceptance-meta` 以及 `report-ssot-summary`，并如实记录质量门禁执行态（`enforced` / `force-bypassed` / `diagnostic-failed`）；禁止在脚本中另写硬编码版本。
- 业务文档版次（`report_version`，默认 `v0.9`）仍仅由人工显式改版，与技能模板版本各司其职、互不混淆。

按 `guide.acceptance.report-evidence.md` §4.2 和 [成片步骤](reference/standard-v2.md#walkthrough) 执行，包含 `/video-check` 和重剪任务。

- 先电脑、后手机，最多切换一次。每端从入口连续走到结果和必要的恢复。细节对照放进截图报告。原片、操作日志和失败证据一起保留，旧素材、并行场次和模拟设备明确标出。
- 每场按实际时间顺序。关键等待、首次失败、重试、闪屏和结果不能剪掉。画内字幕说清操作、预期和实际。出问题当场标级并讲明影响，片头、片尾、报告和回复同步警告与下一步。恢复成功与主任务失败分开算。
- 操作提示在动作前出现，结果只在画面可见后出现。默认预留 1 秒给观众看提示，压缩或裁切后仍须先显示至少 0.8 秒。按键、触屏、切换主题和取消也要预告。逐项看首帧、动作帧和结果帧，时间不够就重录或重选原片区间，禁止整轨平移、拿事后截图倒推操作时间。
- 用最终归档的压缩视频在报告播放器里复看。至少核对默认画幅、放大和手机窄屏，逐段读出关键按钮、数字、引用和字幕。区分页面对比度与录屏压缩问题。看不清时保持时序，优先调整取景、码率或分段，重新出片复核。原图和字幕都不能替代看清实际变化。
- 交付前脱离报告静音回读。只看视频也要能复述设备、操作、结果、失败影响和未验内容。按时间对回原片与请求，记录谁以何种方式读过、哪些尚未验证。

## 快速上手：三步零翻车标准流水线（全模型通用，严禁手算汇总数字）

无论使用高阶模型还是轻量模型，执行标准页面验收只需严格按以下三步调用技能内置脚本（**所有产物必须写到仓库外临时目录**，严禁写进 Git 仓库；**用约定和结构化数字替代长句复读，去负重、多讲人话**——所有检查项总数、通过/失败数与 P0-P3 缺陷求和均由脚本唯一真源 SSOT 自动填入结构化数字胶囊，导语只留一句短人话结论）：

1. **第一步：浏览器实走取证 + 录屏（`harness.mjs`）**
   编写一个位于仓库外临时目录的 `driver.mjs`，使用跨平台 `pathToFileURL` 导入本技能 `scripts/harness.mjs`（兼容 Windows 盘符与 Linux/macOS 绝对路径）：
   ```js
   import { pathToFileURL } from 'node:url';
   const { loadConfig, launch, createMobileContext, stepClick, stepShot, withActionCue, finalizeVideo, writeManifest } =
     await import(pathToFileURL('<SKILL_DIR>/scripts/harness.mjs').href);
   ```
   - 用 `const cfg = loadConfig('<SKILL_DIR>/acceptance.config.json')` 与 `const { browser, ctx, page } = await launch(cfg, { outDir })` 启动桌面端（自动开启 1:1 防闪烁录屏、极光指针轨迹与同源 5xx/console 异常捕获）。
   - 逐步调用 `await stepClick(page, outDir, 1, locator, '01-entry', '点击导航进入目标页')` 与 `await stepShot(page, outDir, 2, '02-result', '核验列表与状态展示正常', highlightLocator)`（若发现失败现场，传 `{ color: '#ff3b30', failureEvidence: true, failureSeverity: 'P1', failureReason: '具体报错和用户影响' }`）。
   - 普通点击用 `stepClick`，检查返回的 `ok`；悬停看浮层/悬浮卡用 `stepHover` / `hoverWithPointer`（禁止裸调 `locator.hover()` 瞬移鼠标），内部会自动先让极光光标平滑滑到目标中心、渲染到位并短暂停顿后再触发动作，彻底杜绝「鼠标没到位置、按钮先按」。点击失败时，清单保留操作失败原因，报告判为未通过。点击前的定位图只能说明目标位置。用 `stepShot` 另拍失败现场，停止依赖该点击的后续操作，保留录屏并写入清单。
   - 键盘或原生操作用 `await withActionCue(page, '按 Escape 取消', () => page.keyboard.press('Escape'))`，必须传回调。等弹窗消失并验证焦点后用 `stepShot` 写“弹窗已关闭，焦点回到创建快照”。不要先操作再用结果截图讲操作，提示里不得包含输入值或凭据。
   - 若正文在 iframe 内，传给 `shot` 的 `frameSelector` 指向当前唯一可见的正文 iframe，`expectText` 填完整原句。分别核对内外层错误和目标处遮挡，保留正文最小字数限制。不要把工具栏文字当作发布或撤回的证明。
   - 每场结束先用 `await finalizeVideo(page, ctx, outDir + '/desktop', 'walkthrough', { transcode: false })` 保存原片和时间轴。手机另用 `const {ctx: mCtx, page: mPage} = await createMobileContext(browser, cfg, { recordVideoDir: outDir + '/mobile' })`，从首页重走触控流程。L1 至少一张手机证据，L2 至少两张，分别覆盖入口或操作与结果。用 `await finalizeVideo(mPage, mCtx, outDir + '/mobile', 'walkthrough', { transcode: false })` 收尾。多个独立场次各用新目录。统一 `writeManifest(outDir, { target: '验收目标名称' })` 后再关闭浏览器。
   - `python3 "<SKILL_DIR>/scripts/prepare_walkthrough.py" --plan "<outDir>/plan.json" --output "<outDir>/demo.mp4"`（v1.8.0 方案 A 默认：`1440x900` 深色舞台满幅无白边、0 秒直开播无死静止首尾卡、页面轻浮同步字幕 + MP4 内嵌 `mov_text` 软字幕轨，原速稳定输出；仅离线裸片需画内硬顶栏时显式传 `--caption-mode burned --card-sec 2`，如需试验性开启超 1 秒闲置快进显式传 `--accelerate-idle`；桌面端默认保留完整视口，禁止随手 `crop` 硬裁弹窗或按钮）。有成片时第三步追加 `--video "<outDir>/demo.mp4" --video-note "<范围、实测速率和未验项>"`，保留同名 `.meta.json`。未能录制或编码时如实说明缺口。
2. **第二步：软件一键生成零断链 Markdown 报告（`scaffold_report_md.py`）**
   用软件从 `manifest.json`（及同目录 `result.json`）自动装配全部章节、图号锚点、一页结论、移动端七要素与缺陷分级算式：
   ```bash
   python3 "<SKILL_DIR>/scripts/scaffold_report_md.py" \
     --manifest "<outDir>/manifest.json" \
     --target "<至少4字的验收目标>" \
     --url "<被测真实URL>" \
     --out "<outDir>/report.md"
   # 若需补充说明缺陷或范围边界，可追加：
   #   --defect "P0|保存接口报错|点击提交按钮返回 HTTP 500|02-submit-fail"
   #   --defect "P2|次要提示折行|窄屏提示文案换两行但不遮挡操作|03-mobile"
   #   --gap "GAP-01|第三方短信网关|隔离测试环境不触发真实运营商下发"
   # 若被测对象确属无移动 Web 的桌面专用/内部工具，追加：--mobile-na "内部专用控制台不提供移动 Web 页面"
   ```
   脚本末尾会输出一行 JSON（含自动推导的 `"verdict"` 与 `"tierSuggestion"`），直接传给第三步即可，可在不改图号锚点的前提下按需补充业务说明。
3. **第三步：归档交互 HTML 并执行 `verify-open.mjs` 实开验真（`archive_report.py` + `verify-open.mjs`）**
   ```bash
   python3 "<SKILL_DIR>/scripts/archive_report.py" \
     --config "<SKILL_DIR>/acceptance.config.json" \
     --target "<与第二步一致的验收目标>" \
     --verdict "<pass|conditional|fail>" \
     --tier "<L1|L2>" \
     --report-md "<outDir>/report.md" \
     --video "<outDir>/demo.mp4" --video-note "<本次实录的范围与未验项>" \
     --manifest "<outDir>/manifest.json" > "<outDir>/archive.log" &&
   node "<SKILL_DIR>/scripts/verify-open.mjs" --receipt "<outDir>/archive.log" "<标题片段>" 1 --video
   ```
   只在报告含录屏时传 `--video`。**只转发核验成功后输出的最后一行 Markdown**，自动化直接取 `VERIFIED_REPORT_JSON` 中的 `markdown` 或 `url`。保留原字符串的域名、参数顺序、编码和文件夹。禁止手拼、重抄编号、改写或改用别的地址。没有该输出就不交付链接。

   使用 `ACC_BROWSER_EXECUTABLE` 指定桌面无头 Chrome 时，技能会在打开页面前让浏览器按目标视口校准内容区。遇到沙箱报告底边点不中，保留首次失败，核对窗口与内容区尺寸。复验必须用原回执、原视口和默认中心点击，禁止改点边角、强制点击、脚本派发事件或解除沙箱来判通过。
   若直达入口要求本人登录，在有桌面的环境把 `CDS_HOST` 设为回执所属的 HTTPS 站点，保留原命令及 `--receipt`，追加 `--interactive-login`。本人在独立窗口登录 CDS，三分钟内进入项目列表后脚本会自动打开原报告。此模式不向页面发送机器密钥，不导入或导出浏览器会话。没有权限或无法交互时保留未通过结果，不能改发正文接口或另建分享。
   （仅在离线排障或无 CDS 凭据的沙箱自检时，复制一份 `report.mode="local"` 的临时配置并加 `--local-diagnostic` 生成本地诊断 HTML，同样必须跑通 `verify-open.mjs --video`。）

## 何时用

- 一个功能/PR 开发完成,需要可查收、可追溯、结构化的验收报告(替代塞 PR 评论 / 塞 HTML 进 doc/)。
- AI 自测完(CLAUDE #8.1)后,以**真人路径**复验并归档结论 + 证据。
- 用户自然语言要求「页面验收」「回归验收」「验收报告」，或开发交付需要验收结论时自动触发，不以显式 `/验收` 为前提。宿主未注入本技能时按仓库 `AGENTS.md` 的链接读取，不能因此省略。
- 从 CDS、`human-verify`、`acceptance-checklist` 或交接流程进入时，本技能仍负责正式报告。上游测试记录是输入；自行生成 HTML、直接 `report create` 上传和自行抽查图片均不能替代标准生成、准入校验与 `verify-open`。复杂场景沿用下文规定的设计与编排前置。

## 前置依赖（接入即查,缺一不可)

| 依赖 | 用途 | 怎么装/拿 |
|------|------|----------|
| **Playwright + Chromium** | harness 跑无头浏览器取证 | `npm i -g playwright && npx playwright install chromium`;运行时设 `PWPATH=$(npm root -g)/playwright` |
| **Python 3** | 跑 `archive_report.py` | 系统自带 |
| **登录凭据 env** | harness 表单登录(被验收应用) | `MAP_AI_USER`(用户名)、`MAP_ACCEPT_PASS`(密码)。**禁止写进文件**,运行时 export |
| **CDS 归档 env**(默认 cds 模式) | 落 CDS 验收中心鉴权 | `CDS_HOST`(CDS 服务地址) + (`CDS_PROJECT_KEY`=项目级最小权限 key,推荐;或 `AI_ACCESS_KEY`=全局)。**禁止写进文件**,运行时 export |
| **cdscli** | 取预览域名 + report/report-folder 命令 | 仓库内 `.claude/skills/cds/cli/cdscli.py`;没有就在 config 填 `previewUrlOverride` |

`report.mode=local` 仅允许在断网排障时配合归档命令的显式 `--local-diagnostic` 参数生成本机诊断草稿,默认写入 `/tmp/map-acceptance-local`;只改配置而不带参数会被拒绝。它不是验收报告,不得交付、通知或标记为完成。正式验收必须恢复 CDS 归档并通过线上 `verify-open`。任何临时产物都不得写入仓库内 `doc/acceptance/`。

本地诊断沿用下文正式归档命令的全部必填参数,但配置必须为 `report.mode=local`,并额外添加:

```bash
# 解析当前项目的技能根（Claude Code 用 .claude，Codex 用 .agents）。
SKILLS_ROOT=$(for h in .claude .agents; do [ -d "$h/skills" ] && { echo "$h/skills"; break; }; done)
python3 "$SKILLS_ROOT/create-visual-test-to-kb/scripts/archive_report.py" \
  --local-diagnostic \
  --config "$SKILLS_ROOT/create-visual-test-to-kb/acceptance.config.json" \
  <其余报告与证据参数>
```
`report.format=html` 是每日验收默认交付格式。报告正文仍用 Markdown 写作,归档脚本会转换成交互 HTML,首屏是结论加一张大图，右侧切图，另有表格筛选、章节折叠和图号放大。HTML 与 Markdown 必须使用不同模板:Markdown 保持审计文本结构不变,HTML 才启用更强的视觉和交互阅读层。只有下游系统明确要求 Markdown 时才改 `format=md`。

接入新仓库:见文末"跨仓库复用",改 `acceptance.config.json` 一处即可。

## Rule Source SSOT

执行任何验收前,按以下顺序加载规范:

1. 仓库 SSOT: `doc/rule.acceptance.map-enterprise.md`, `doc/rule.acceptance.report-quality.md`, `doc/rule.acceptance.ssot.md`, `doc/guide.acceptance.daily-sop.md`, `doc/guide.acceptance.report-evidence.md`, `doc/design.acceptance.knowledge-governance.md`。
2. 技能包离线快照: `references/rules/*.md` 与 `references/rules/manifest.json`。仅当技能安装在外部项目、没有本仓库 `doc/` 时使用。
3. 执行协议: `reference/standard-v2.md`。它定义归档准入、截图命名、报告结构和脚本约束,不得替代上面的规则源。

`doc/` 是唯一主源。`references/rules/` 由 `python3 scripts/sync-acceptance-rule-snapshots.py` 生成,用于官方技能下载包离线运行。若两者都不存在,必须失败并说明缺少验收规范源;不得临时编一套规则。正文不得自动注入重复的「基础知识：MAP 自动化测试规范」科普条；如需引用规范，先用自己的话说明本轮如何改变测试动作或判定，再给链接。

### 质量标准与问题自动发现（VR-01 至 VR-10）

`archive_report.py` 在归档 HTML 前自动执行 `scripts/report_quality_rules.py` 对照 `doc/rule.acceptance.report-quality.md` 逐项体检：
- **阻断级（error）自动拦截**：空重点卡（`VR-01`）、首屏占位套话导语（`VR-02`）、分支名误抓标题词（`VR-03`）、有视频零跳点（`VR-05`）、重复一级标题或八股科普条或 Emoji（`VR-07`）、唯一算术真源与 fail 状态矛盾（`VR-08`）。
- **告警级（warn）治理提醒**：移动端连续流程误归对照图（`VR-04`）、双端视频跳点重名（`VR-05`）、单份截图超 40 张或视频超 3 分钟膨胀（`VR-06`，建议单份控制在 8~30 张关键帧与 1~2 分钟内，多场景按主题拆轮）、缩略图带机械免圈注尾巴或声称双端缺单端图（`VR-09`）、关联 `DSN-*` 设计稿却未传 `--design` / `--task-id` 绑定闭环（`VR-10`）。
- **在长期功能分支执行归档前**：确认本分支的验收技能脚本不落后于 `origin/main`，避免用旧分支模板生成缺账本、缺首屏视频的过期版式。
- **独立自检 / 线上巡检命令**：
  ```bash
  python3 "<SKILL_DIR>/scripts/report_quality_rules.py" --html "<outDir>/report.html"
  python3 "<SKILL_DIR>/scripts/report_quality_rules.py" --cds-recent 7 --limit 30
  ```

单个验收、每日验收和日报的链路边界、样式差异、归档位置和 Verdict 权限，统一由 `doc/rule.acceptance.map-enterprise.md` 的“验收链路总控矩阵”定义。本技能只承担验收执行和归档，不重新定义日报样式；日报若需要图片，只能借用本技能 harness 的取证环节。

## 三个核心规矩(v2 相对 v1 的升级,违反即不合格)

1. **模拟人类,禁地址栏直达**:登录后用 `gotoByClick(可见文本)` 点击导航进入目标页,`page.goto` 只许用于登录页。**从导航点不到目标页 = P1 缺陷**(功能做了但用户找不到/没进菜单)——这是 goto 直达永远测不出的真问题。
2. **人类可读优先**:报告首屏是"验收速览卡"(Verdict + 一句话结论 + 元信息表),不是 YAML。
3. **命名 + 防 `---`**:报告名固定为 `{验收前缀} · {重点对象} · {目标日期}`；项目、Verdict、档位、分支、commit、PR 和操作方式走元数据，不进入标题。正文必须以 `# 标题` 打头(目录显示名取 summary 首行,见标准 §2.1)。`archive_report.py` 已内置,手工归档也照此。
4. **准入门槛(入口准则)**:归档前强制校验——目标有意义、档位/Verdict 合法、截图数达档位下限、证据完整、报告结构齐、无半成品残留;**任一不达标直接拒收、不写库**(见标准 §3.5)。输入不对,输出不可能对。
5. **证据文件不进代码库**:截图、录屏、临时 HTML、manifest、报告草稿等验收产物必须写到 `/tmp`、系统临时目录、对象存储或知识库,**禁止落到 git 仓库目录内**。默认配置已把 `screenshot.outDir` 与 `report.localOutDir` 指向 `/tmp`;`harness.mjs` 和 `archive_report.py` 会拒绝仓库内截图路径。归档前必须看一眼 `git status --short`,发现 `*.png/*.jpg/*.jpeg/*.webp/*.gif/*.mp4/*.webm` 或 `doc/acceptance/`、`acceptance-*`、`peer-sync-effect-*.html` 这类验收产物在仓库内,先移到 `/tmp` 或删除,不得提交。
6. **比例原则**:严格不等于吹毛求疵。测试深度必须由风险、用户影响和证明力决定;低风险、非运行态、观察型问题不得被包装成 P0/P1。报告必须说明为什么当前深度足够,也必须说明继续加测不会改变 Verdict 的边界。
7. **问题可定位**:凡报告写 P0/P1/P2 视觉问题,读者必须能从图里 3 秒定位。缺陷行要写清`位置 + 阻挡物/异常物 + 被影响对象 + 用户影响`,证据图必须有红/橙框或圈和短标签。只写"遮挡""异常""看这里"不合格。
8. **移动端是独立硬门禁**:存在用户可见 Web 页面的 L1 至少 1 张、L2 至少 2 张真实触控移动端证据。必须使用独立 `isMobile:true,hasTouch:true` context，从登录或首页点击进入；桌面 context 仅缩窄视口不算。完整规则见 `doc/rule.acceptance.map-enterprise.md` §11.2、`reference/standard-v2.md` §5.0 和 `doc/rule.frontend.mobile-visual-check-matrix.md`。
9. **第一屏先说人话**:每日/昨日验收正文的第一个 H2 固定为「给你的一页结论」,五行答完不看代码的决策读者真正会问的四件事(产品能不能用 / 验收测完了吗 / 昨天上了什么 / 需要你决定什么),答案用固定开头,禁止验收行话。**产品失败与验收失败必须分开**:测试脚本、环境或硬门禁自身的问题写「这次没测出来」,不得说成产品坏了;已有 P0/P1 或核心用例失败也不得粉饰成「可以正常使用」。判据与拒收条件见 `reference/standard-v2.md` §6.0 与 `doc/rule.acceptance.map-enterprise.md` §7.0；含本节的报告归档成 HTML 时默认停在「看结论」,一键切「完整记录」。
10. **结论必须语义分层**:每日/昨日验收首屏必须分别写 `产品质量`、`验收完整性`、`综合结论`、`发布建议`、`判定性质`；`产品质量` 必须包含唯一结构化事实 `核心用例=通过/失败/未执行`，不得靠自然语言猜测核心用例状态。`核心用例=未执行` 或根因链存在 `覆盖缺口` 时不能同时声称验收完整。conditional/fail 还必须提供 `目标要求 -> 观察事实 -> 系统原因 -> 证据影响 -> 结论 -> 关闭动作` 根因链。根因链的 `结论` 只允许 `通过`、`覆盖缺口`、`非阻断风险`、`产品失败`、`核心用例失败`、`验收链路失败`、`硬门禁失败`；前四列是人类可读证据，不参与 Verdict 文本猜测。缺陷为 0 且唯一问题是覆盖不足、目标版本无法复现或非阻断风险时用 `conditional`，不得用笼统 `fail` 暗示产品失败。
11. **未执行项必须可操作**:报告出现 `not-run`、未执行数量大于零或判定性质为覆盖不足时，首屏后必须有「执行覆盖账本」。先逐环境列计划/已执行/通过/失败/未执行，再逐项写阻塞类别、具体原因、代码或页面入口、补跑命令和关闭条件。只写“149 项未执行”但不给路径，视为报告不完整并拒绝归档。
12. **验收报告必须在线**:验收的完成条件是 CDS 不可变报告已生成、直达深链可打开、正文/证据/内部链接全部通过 `verify-open`。`/tmp`、`file://`、本机 HTML 和 Markdown 只是生成过程的临时产物，不得称为验收报告。CDS 不可用时应判定验收链路失败并保持未完成，不得回退交付本地文件。

## 复杂验收前置（每日/PR/commit/未发布分支/缺陷复测/视觉回归/发布前必用）

当用户要求每日验收、昨天验收、PR 验收、commit 验收、未发布分支验收、缺陷复测、视觉回归或发布前验收时,先使用 `acceptance-test-design` 生成「验收测试设计稿」,再使用 `acceptance-scenario-orchestrator` 生成「验收场景编排」,最后执行本技能。该编排必须给出:

- `改动断言 -> 影响面 -> 风险假设 -> 融合测试 -> 证明力矩阵 -> 覆盖缺口` 的测试设计链。
- `PR/commit -> 归属模块 -> 页面位置 -> 预期结果 -> 证据要求` 的映射。
- `PR/commit -> changed files -> 改动断言 -> 用户可见页面/状态 -> 必要证明 -> 实际证据 -> 关联性结论` 的映射。
- 每个测试单元开测前的指差法说明:现在开测哪个 PR/commit、归属于哪个功能模块、页面面包屑是什么、预期看到什么。
- 不可视觉验收项的替代证据类型,如 API、日志、文件规则或环境状态,并解释为什么没有用户可见页面证据。
- 未发布分支的 branch/preview URL/commit SHA/容器状态,并明确环境可达不等于功能通过。
- 结论语义分层和根因链:把产品失败、验收完整性不足、验收链路失败分开；任何目标 SHA 漂移都要说明为什么当前预览不能证明冻结版本。

执行和报告必须能反查测试设计稿与场景编排。任何 PR/commit 未出现在最终结果里,都视为覆盖缺口。

每日/昨日自动验收必须先跑机器盘点:

```bash
# 解析当前项目的技能根（Claude Code 用 .claude，Codex 用 .agents）。
# 不带这行的话 $SKILLS_ROOT 为空，命令会去找 /cds/cli/cdscli.py —— 比写死路径更难查。
SKILLS_ROOT=$(for h in .claude .agents; do [ -d "$h/skills" ] && { echo "$h/skills"; break; }; done)
python3 "$SKILLS_ROOT/acceptance-test-design/scripts/daily_scope.py" \
  --date <YYYY-MM-DD> \
  --json-out /tmp/daily-scope.json \
  --md-out /tmp/daily-scope.md
```

后续测试设计必须以 `/tmp/daily-scope.json` 为范围输入,不得只凭 `git log` 摘几条或只看 main。若 JSON 中存在 open PR、未发布分支或高风险模块,报告必须在「未发布状态」和「改动规模与深度预算」中逐项交代覆盖/未覆盖结论。

官方 `create-visual-test-to-kb` 下载包已内置 `acceptance-test-design` 与 `acceptance-scenario-orchestrator`。只有在使用旧包或手工补装依赖时,才按下面命令安装;执行前必须把 `PRD_AGENT_BASE` 设为当前 PRD Agent API 根地址(例如 `https://your-host`),否则不要运行:

```bash
test -n "${PRD_AGENT_BASE:-}" || { echo "请先 export PRD_AGENT_BASE=https://你的 PRD Agent 域名"; exit 1; }
curl -sSLo /tmp/acceptance-test-design.zip "$PRD_AGENT_BASE/api/official-skills/acceptance-test-design/download" \
  && unzip -o /tmp/acceptance-test-design.zip -d "${CODEX_HOME:-$HOME/.codex}/skills/"
curl -sSLo /tmp/acceptance-scenario-orchestrator.zip "$PRD_AGENT_BASE/api/official-skills/acceptance-scenario-orchestrator/download" \
  && unzip -o /tmp/acceptance-scenario-orchestrator.zip -d "${CODEX_HOME:-$HOME/.codex}/skills/"
```

若暂时无法安装依赖,不要跳过前置设计:在本技能内按 `验收测试设计稿 -> 验收场景编排 -> 截图归档` 的顺序手写同名章节,并把缺失依赖记入报告风险。

## 自动化任务契约（自动化只做调度壳）

每日 6 点这类 cron 自动化只负责调度和注入运行上下文,验收规则必须由技能链维护。自动化 prompt 只允许保留:

- 工作目录、目标日期规则、允许的预览测试数据前缀和禁止触碰生产破坏性数据。
- Slack 通知目标,如 `#map` / `C0B23U0V9U4`。
- 必要 env 名称,如 `MAP_AI_USER`、`MAP_ACCEPT_PASS`、`MAP_DOC_STORE_KEY`、`AI_ACCESS_KEY`;禁止写入明文账号密码。
- 必用技能链:`acceptance-test-design -> acceptance-scenario-orchestrator -> create-visual-test-to-kb`。
- 一句话说明:报告结构、深度门禁、CDS ready、归档、`verify-open` 和失败降级均以本技能为准。

自动化 prompt 不得复制维护每日验收章节、截图数量、颜色标记、CDS 检查细则、报告模板或 Slack 长格式。规则只在技能中改,避免 prompt 与技能漂移。

自动化启动后必须先执行这些运行门禁:

- 读取当前仓库 `AGENTS.md`;保持 tracked 工作区干净,不得在旧 worktree 或脏 worktree 上验收。
- 同步目标基线到最新远端代码。每日验收默认 `git fetch --all --prune` 后测试最新 `origin/main`,并在报告和 Slack 同时记录 `测试 commit` 与 `origin/main commit`。二者不一致必须解释原因。
- `MAP_AI_USER` / `MAP_ACCEPT_PASS` 只用于 MAP 登录;CDS API、知识库写入和 Slack 不能误用这两个账号密码。
- 缺少 `MAP_AI_USER`、`MAP_ACCEPT_PASS`、`MAP_DOC_STORE_KEY` 或 `AI_ACCESS_KEY` 时,仍必须生成失败报告并通知 Slack,不能静默退出或只报本地错误。

## 最终回复与 Slack 直观汇报模板（自动化验收统一使用）

自动化 prompt 不再自带汇报格式,一律用本节。读者是**不看代码的决策读者**,他要在 30 秒内答出:
产品能不能用、昨天上了什么、要不要我做决定、要不要拦住发布。

语言约束(与 `reference/standard-v2.md` §6.0 同一套判据):

- 每条问题先写「用户做什么会遇到什么」,再写技术原因;只写技术现象不写用户后果的一律重写。
- 内部名词首次出现必须紧跟「(一句话解释)」,否则不许出现。默认禁用:门禁、断言、契约测试、冻结提交、证明力、覆盖矩阵、根因链、Verdict、SHA、smoke、ready、verify-open、integration-live。
- 缺陷级别后必须跟后果词:P0/P1 = 拦住发布,P2 = 可以发布但要盯着,P3 = 记录即可。
- 禁止把测试脚本的内部状态(第几段、第几次重试、断言值)当作问题正文的主语,这类细节只进线上报告。
- 门禁/自动化用例失败必须先归因:产品原因 / 测试脚本原因 / 暂时分不清,并与报告首屏判定性质一致。

```
产品能不能用：{可以正常使用 / 有功能坏了 / 这次没测出来}
验收测完了吗：{测完了 / 没测完，缺 N 项}
综合结论：{通过 / 原则性通过 / 不通过}。{一句话说清为什么}

昨天交付了什么
- {功能大白话名称}：{对用户的意义}。验收结果：{能用 / 没测 / 坏了}

需要你决定的事
- {事项}：{可选做法}。建议：{建议}。不处理的后果：{后果}
（无事项时整段写：本次不需要你做任何事。）

[发现问题]
- {P级，拦住发布 / 可以发布但要盯着 / 记录即可}：用户{做什么}时会{看到什么}。技术原因：{一句话}。归因：{产品原因 / 测试脚本原因 / 暂时分不清}

[需要注意]
- {只列影响发布判断或需要后续处理的事项，用大白话写}

报告：{线上 HTTPS 链接}
运行信息（无需处理）：验收版本 {test commit 与 origin/main，相同则合并}；归档 {结果}；verify-open {结果}
```

方括号段落仅在有内容时出现;「昨天交付了什么」和「需要你决定的事」即使全绿也必须出现。
测试数量、截图数量和长 commit 默认不占首屏。Slack 发送失败时在「需要注意」写清原因和重试次数,不得伪报已发送。

## CDS 预览 ready 门禁（自动化/每日验收强制）

每日验收开始取证前必须证明被测预览环境真的可测:

- 预览域名和 branch 信息只能来自 `python3 "$SKILLS_ROOT/cds/cli/cdscli.py" --human preview-url` 及 cdscli/API 查询结果;禁止手拼具体域名。
- 必须检查目标 branch 的部署状态和 smoke 结果。状态为 building、starting、stopped、error、missing,或 smoke 非 0 时,最多每 30 秒重试一次,总等待不超过 15 分钟。
- 必须比较 `target_sha` 与 CDS 实际部署 `tested_sha`。不一致时优先借用现有 commit-pinned、snapshot 或隔离预览能力复现目标 SHA；能力不存在时把该项标为 `unverifiable`，写清平台能力缺口。当前 HEAD 健康只能证明当前版本，不能回推目标日版本。
- 15 分钟后仍未 ready,这轮每日验收判链路可运行但产品环境不可验,生成线上失败报告并通知 Slack。不得把登录页、构建中页面、503 页面、CDS shell 截图当作功能证据。
- 取证过程中遇到 503/502/preview not ready,必须在报告「重试记录」写清每次 URL、HTTP 状态、时间和最终结论。偶发一次后重试通过可以继续,但首试失败不能从报告里抹掉。

## CDS 平台与 CDS Agent 证据边界

`CDS` 和 `CDS Agent` 是两类验收对象,不能互相替代:

- `CDS 平台`: `cds/` 下的部署、预览、报告中心、branch network、extra-services、self-update、scheduler、proxy、smoke、CDS CLI/API 等。有效证据是 cdscli/API branch status、deploy/smoke 输出、`/reports` 页面、preview routing 结果、服务状态、日志或报告归档结果。
- `CDS Agent`: prd-admin 的 `/cds-agent` 工作台、CdsAgent adapter/event renderer、runtime/session/tool-call 流程。有效证据是 `/cds-agent` 页面、会话状态、runtime events、相关 API 响应。
- 每日验收报告里,凡是 `CDS 预览/部署/报告中心/分支网络/extra-services/self-update/scheduler/proxy` 断言,不得用 `CDS Agent 页面可见` 或 `/cds-agent` 截图判通过。若两者都变更,必须拆成两个改动断言和两条证据链。
- `CDS Agent 入口可见` 最多证明 CDS Agent 工作台入口可见,不能证明 CDS 平台部署、预览、报告归档或 branch ready。

## 交互 HTML 报告（每日验收默认）

每日验收报告应交付 HTML,不是纯 Markdown 长文:

- 写作源仍是 Markdown 模板,继续使用 `{{IMG:name}}`、证据表、缺陷表和截图回读表。
- `format=md` 输出写作源的原始审计结构,保持现有 Markdown 格式不变。
- `format=html` 使用独立阅读模板,归档脚本负责生成首屏的结论和大图、右侧的截图与目录、图号放大、表格搜索、按未通过/有缺陷/未覆盖过滤、章节折叠。
- 版式是「看图优先」(`.claude/rules/report-design-system.md` 第四节):读者打开先看到结论和一张大图,有问题的图排第一;点右侧缩略图或按左右方向键换图,点正文里的图号就地放大。没有刊头、印章和指标大卡,完整记录里不属于结论的章节默认收成一行标题。
- 正文每张证据是一块「档案图版」(`figure.shot`):图注在上(图号 + 说明 + 失败/风险标签 + 放大入口)、图版在下、底部返回证据列表;点正文图片开大图灯箱(左右方向键翻页,ESC 关闭),禁用 JS 时「放大查看」退化为直接打开原图链接,整页仍是可读静态页。
- HTML 交互只用于阅读和定位证据,不得把验收结论只藏在 JS 状态里。核心结论、缺陷、未覆盖项仍必须以正文表格存在,保证 raw 内容和跨系统同步可读。
- 不要手写复杂前端应用或远程依赖。报告 HTML 必须单文件可归档。截图先逐张上传到 CDS 内容寻址资产库,正文只引用不可变 URL;10MB 只约束文本/HTML 正文,不限制一份报告需要多少张合格证据图。
- 执行类验收 HTML 必须由 `archive_report.py` 从 Markdown 写作源和 manifest 生成,并带 `map-acceptance-template` 模板标记。禁止把 `/tmp/*.html`、临时手写页面或外部生成的自由样式 HTML 直接上传到 CDS 作为每日/视觉验收报告。CDS 会对带 verdict 或 L0/L1/L2 档位的验收 HTML 做模板血统校验,不合格返回 `acceptance_html_template_required`。

## 线上报告与通知门禁（自动化/每日验收强制）

每日自动化的交付入口必须是线上可打开地址:

- 任何通知和交付都禁止使用 `/tmp`、`file://` 或本机 HTML/Markdown 作为报告入口。报告必须发布到 CDS 验收中心；MAP 等系统只通过开放协议消费 CDS 报告，不作为交付回退。
- 通知里出现的报告链接、raw 链接和页面链接必须同源且可由接收者打开。raw 内容验证通过不等于页面验证通过。
- 归档后必须跑 `scripts/verify-open.mjs`，检查标题、正文、全部内部链接和可见跳转。标准交互报告逐张核对导航缩略图与首屏大图，再打开每张证据卡片，核对地址片段、正文锚点和对应图片，逐张返回证据列表。最低图数按正文证据图计算。每个图片节点须独立加载完成、尺寸有效且解码成功。报告内图片或交互核验失败时立即保留失败结果。入口加载失败默认最多尝试三次。复测首开问题时设置 `VERIFY_OPEN_MAX_ATTEMPTS=1`，不刷新页面。
- 如果 CDS 归档或线上打开校验失败,本轮必须判定「验收链路失败」并保持未完成；本地路径只能进入内部排障日志，不得出现在面向验收人的报告入口或交付摘要中。
- Slack 摘要保持短格式:总 Verdict、线上报告链接、测试 commit、origin/main commit、P0/P1/P2/P3 数量、非零严重级的一句话问题概述、未覆盖数量、归档结果、打开验证结果。不能只给缺陷总数；详细证据放报告,不要塞进 automation prompt。
- Slack 必须增加一句 Verdict 性质说明。例如：`综合结论 conditional：已测范围未发现缺陷，但目标日冻结版本有 4 项无法确认`。禁止发送 `FAIL + 缺陷 0 + 未覆盖 N` 而不解释失败对象。

## 证据关联性门禁（2026-06-20 反哺）

> 事故反哺：用户指出“知识库同步功能变更，却只截知识库列表页”，这是模块相邻，不是行为证明。验收报告必须证明提交信息里的行为，不是证明同一模块的某个页面能打开。

- 每个 PR/commit 必须先抽取「改动断言」：这次代码声称改变了什么可观察行为。不要先决定截图页面。
- 每条改动断言必须写「必要证明」：最小可证明动作或状态。例如同步功能要开测同步动作、同步结果、同步日志或接口返回；不能用列表页可见替代。
- 报告必须包含「改动断言到证据表」,列为: `PR/commit`、`changed files`、`改动断言`、`必要证明`、`实际证据`、`关联性`、`结论`。
- `关联性` 只允许: `相关`、`弱相关`、`无关`、`未覆盖`。只有 `相关` 可以支撑 pass；`弱相关` 最多支撑原则性通过；`无关/未覆盖` 必须进入缺陷或未覆盖项。
- `列表可见`、`页面可达`、`按钮可见` 只证明入口/承载可用。除非提交本身改的是入口、路由、布局或按钮显隐，否则不得作为该提交通过证据。
- 同步、恢复、上传/压缩、鉴权、异步任务、外部下载、部署/canary、状态流转、数据写入类改动必须至少有一个动作/结果证据或 API/log/state 证据。无法安全触发时标 `未深测`，不能用邻近页面截图顶替。
- CDS 平台改动必须走 CDS 平台证据,不能用 CDS Agent 页面顶替。报告中出现“CDS 预览/部署/报告/branch/extra-services/self-update/scheduler/proxy”与“CDS Agent 页面”绑定为通过证据,属于 `无关证据`,必须改为未覆盖或补 CDS 平台证据。
- 截图 caption 和图内标签必须写行为断言,不是写模块名。例如正确: `知识库同步：点击同步后同步日志新增成功记录`;错误: `知识库列表：列表可见`。

## 页面优先证据分层（2026-06-20 反哺）

> 用户心智反哺：验收报告首先是给验收用户看的。用户先关心“我在哪个页面看到这个改动生效/失败”，再关心“后台数据为什么这么判断”。内部数据不能压过页面反馈。

- 对所有用户可感知的改动,必须先找页面证据:页面位置、可见状态、按钮状态、错误提示、同步状态、进度条、结果行、详情面板、空状态、toast、或“禁止动作不存在”。
- API、日志、数据库、命令输出只能作为第二证据,用于解释页面结果、证明持久化、证明负面路径或诊断失败。除非该改动明确是内部能力,否则内部数据不得单独支撑通过。
- 报告必须包含「页面优先证据分层」章节或等价表格,列出: `改动断言`、`用户可见页面/状态`、`页面证据`、`内部佐证`、`缺口`、`结论`。
- 如果没有页面证据,必须写成 `无用户可见页面`、`内部能力` 或 `未覆盖`,并说明原因。不能把 API 200、日志存在、数据库有记录包装成视觉验收通过。
- 每个页面截图的说明要回答用户心智问题:用户应该从这张图看懂什么、问题在哪里、为什么这能代表提交结果。只写“接口返回”“数据存在”不合格。
- 高级他测顺序固定为:先按用户路径操作并观察页面反馈,再用内部证据反证或解释,最后质疑“这个页面反馈是否真的由该 commit 导致”。不能倒过来先找数据再找一个附近页面贴图。

## 每日验收深度门禁（2026-06-20 反哺）

> 事故反哺：2026-06-18 有 103 条 commit，上一版只用 6 张入口/API 图就写成 L2 每日验收，用户质疑“才六个图，不像深入功能验收”。复跑后发现 MCP POST 授权边界、短视频非法 URL 入队等入口冒烟抓不到的问题。结论：**广度冒烟不是深度验收**。

- 每日/昨日验收必须先做「改动规模盘点」：写清目标日期、commit 数、PR 数、模块数、高风险模块数。
- 报告必须显式声明验收深度：`广度冒烟` / `深度验收` / `发布前阻断验收`。不声明时按广度冒烟处理。
- 只有入口可达、页面主体可见、少量 API 200 的报告，只能叫 `广度冒烟`，不能写“深度验收”“深入功能验收”“完整验收通过”。
- 若报告声称 `深度验收` 或 `深度复验`，默认至少需要 12 张有效截图；归档脚本会对每日/昨日深度报告做硬门禁，少于 12 张直接拒收。
- 深度验收的每个高风险模块至少要有 2 个证据点：一个用户路径截图 + 一个结果截图/API/负面路径证据。典型高风险模块包括鉴权、异步任务、文件上传/压缩、外部下载、发布/部署、状态流转、数据恢复。
- 深度验收必须包含负面路径或边界测试。没有负面路径时，只能判“广度冒烟通过”或“原则性通过”，不得判深度通过。
- 如果因成本或安全性不能触发真实流程（如真实生图、外部视频下载、CDS canary、生产写入），必须在报告中标为 `未深测`，不能用入口截图替代。

## 每日验收内容充裕门禁（2026-06-21 演练反哺）

> 演练反哺：每日验收不是“截几张图 + 写一个结论”。用户要判断的是昨天到底做了什么、哪些提交被证明了、哪些只是有条件覆盖、哪些完全没覆盖。报告内容必须充裕到能防遗漏，而不是靠读者补脑。

- 报告必须先讲清“昨天做了什么”：按模块总结新增、修复、优化、文档/规则、环境/部署、未发布状态。不要只写“完成若干改动”。
- 每个高风险或运行态改动必须有落点：`pass`、`conditional`、`fail`、`internal-only`、`non-runtime`、`uncovered` 六选一。没有落点就是遗漏。
- 每个主要表格都要填实质内容：来源 commit/PR、changed files、改动断言、页面位置、预期结果、实际证据、关联性、结论。禁止用 `同上`、`见上文`、`略`、`待补`、`按常规` 代替。
- 报告必须同时回答五个问题：改了什么；用户在哪能感知；怎么触发；预期应该看到什么；这张图或内部证据为什么能证明它。
- 充裕不等于堆字。重复截图、泛泛描述、无关页面、流水账日志不算充裕。只有补足范围、断言、预期、证据、缺口、风险解释的内容才算充裕。
- 如果一天变更很多,允许合并为功能簇,但功能簇内必须保留 commit 列表和覆盖结论。合并是为了理解,不是为了隐藏没测项。
- 报告结尾必须有“总缺口账本”：列出未深测、弱相关、内部证据、环境抖动、需要后续专测的项。没有缺口账本的原则性通过报告不合格。
- 归档前自问:一个没参与开发的人只看这篇报告,能否复述昨天的主要变更、哪些被证明、哪些没被证明、为什么总 Verdict 不是更高或更低。不能复述就继续补内容。

## 取证选材与标注（重点,2026-05-31 强化）

> 用户反复反馈的体验缺陷:截了一堆图,但读者**不知道这部分在验证什么**。本节是硬要求。

### A. 框选重要的东西(不是全截,也不是只截一张)

- **框选**:覆盖本次验收里**所有"用户能直接看到的重要变化"**——核心页面、关键交互、新增入口、状态切换。不要只截一个首页就交差。
- **但只截重要的**:跳过纯后端 / 纯配置 / 无视觉变化的改动;不为凑数截无关页面。
- **判定**:"用户会因为这个变化而感知到差异" → 必须有图;"用户看不见" → 不截,但在报告里用文字说明已验证。
- 多功能验收时,**每个重要功能至少一张结果图**,关键交互补"点这里"步骤图(stepClick)。

### B. 每张截图必须标注"验证了什么"(caption 硬约束)

- caption 格式:**`{功能/区域}：{这张图证明了什么}`**。
- 正确:`AI 大事双栏布局：feed 居左 + 右侧栏填充,宽屏无大片留白`
- 正确:`网页托管评论：右下角浮动按钮点击后滑出评论抽屉`
- 错误:`首页截图` / `AI 大事` / `截图1`(只说在哪/是什么,不说验证了什么——读者只能靠猜)
- **harness 的 `shot/stepShot/stepClick` 的 caption 参数即此用途**;`writeManifest` 落进 manifest 的 `caption` 字段会原样进报告图注。**caption 为空或只有功能名 → 视为证据不合格**(准入校验 §3.5 已对空 caption 拒收,本节进一步要求"必须含验证点")。

### B2. 框选重点是硬要求（caption 文字在图外,读者不知道看哪——必须在图上画框）

> 历史教训(2026-06-04):给用户发"证据图"、"手机端改造前后"等截图,只配了文字 caption、**没在图上框出重点**,用户反馈「我甚至都不知道你指的是哪些」。caption 在图的外面,读者的眼睛在图里面——**文字说不清"看这里"**。

- **任何"指向具体元素/区域/差异/问题"的截图,必须在图上画标记 + 一句标签**(harness `box(page,locator,label,{shape})` / `stepShot(...,highlight,{shape})` / `stepClick(...)`)。标记 + 序号/短标签直接压在目标上,读者一眼定位。
- **形状选择(2026-06-05 起)**:指向**单个**按钮/输入框/图标/pill → 用**圈圈** `shape:'circle'`(更友好、更像人手画的指向,治"看到一个单独页面就懵逼");框**一片区域/差异/列表** → 用**方框**(默认)。`annotate.mjs` 的 box 项加 `"shape":"circle"`,harness `box(page,loc,label,{shape:'circle'})`,`stepClick` 默认已是圈圈。
- **标签必须答"看这里:是什么"**:caption/标签写成「看这里:右上角『本页教程』入口」这种**指路 + 命名**句式,而不是只写功能名。读者顺着圈 + 这句话就懂这张图在证明什么,不用猜。
- **同一张图里有多个有先后关系的操作/状态时,必须用数字标顺序**:标签写成 `① 生成连接串`、`② 复制连接串`、`③ 粘贴对端连接串`、`④ 添加按钮禁用/可点` 这种形式。禁止只写「串」「复制」「禁用」「表单」这类无序语义标签,除非这些重点确实可以无序阅读。判定标准:读者如果需要知道"先做哪个、后看哪个",就必须编号。
- **唯一豁免**:纯"整体观感/全局布局"的 overview 图(就是要看整体,无单一重点)可不画标记,但 caption 要写明"看整体布局,无单点"。
- **本规则不限于全流程验收 driver**——**任何发给用户的截图都适用**,包括:临时诊断、方案评估、critique、改造前后对比。哪怕只是一次性 `page.screenshot()`,也要**先注入带标签的红框再截**。**最省事的做法:直接用 `scripts/annotate.mjs`** —— 一条命令对任意页面按 selector/坐标画框 + 标签再截图,不用写整个 driver(支持 `--login` 表单登录、`--mobile` 手机视口、`--click` 截图前先点开某元素)。也可 `import { box, clearBoxes } from harness.mjs` 脱离 driver 单独用。
- **多个重点画多个框 + 编号**(①②③),标签用不同颜色区分维度(如 红=错误/问题、橙=冗余、蓝=缺失)。框要框在"我这句话说的那个东西"上,不能泛框一大片。**同页多步骤截图没有数字顺序 = 不合格**,需要返工截图或把该图拆成多张 stepClick/stepShot。
- 判定:**把这张图单独发给一个没听我解释的人,他能不能 3 秒看出"重点在哪、这框说的是什么"?** 不能 → 没框/框错,返工。
- **这是硬门禁,不是自觉(2026-06-05 起,治"技能这么多次给没标注的截图")**:`harness.shot()` 在截图瞬间自动探测页面有没有标记(`.__acc_box`),把 `annotated` 落进 `manifest.json`;`archive_report.py` 准入对 `annotated:false && !overview` 的图**直接拒收**——**没画框/圈的指向性证据图,报告归档不进去**。所以:
  - 用 `stepClick` / `stepShot(...,highlight)` / 截图前先 `box(page,loc,label,{shape})` —— 它们都会留下 `.__acc_box`,自动算"已标注"。
  - **唯一豁免**:纯整体观感/全局布局图,`shot(page,out,name,cap,{overview:true})` 显式标 overview,门禁放行(对应"当然没必要的除外")。
  - 直接 `page.screenshot()` 不进 manifest、不受门禁保护,**禁止**用它出证据图;一次性发图也走 `annotate.mjs`(它本就带框/圈)。

### C. 报告里图文对应,不留疑问

- 每张图在正文里**紧跟它所验证的那段文字**(ZZ 照做风:文字在上、图在下、`{{IMG:<name>}}` 占位)。
- 某个重要功能**没截到图**时,必须显式写「本功能未取截图,原因:……」,不留空白让读者怀疑是漏测还是没做。

## 自动选模板（AI 自决，告知用户；歧义才问）

技能本身按规则自动决定用哪套模板（v2.1 起），**不让用户每次都选**。AI 调用本技能时按下表判定，并在第一句话告诉用户「本次用 X 模板，理由 Y」：

| 信号 | 选模板 | 理由 |
|---|---|---|
| 单一功能/单页/单模块；流程线性（点A→点B→看结果） | **ZZ 照做风**（默认） | 步骤化叙事让"同岗位照做能复现"，对线性交互最直观 |
| L0 / L1 档位；用户提了具体场景化诉求 | **ZZ 照做风** | 步骤序号天然映射诉求条目，便于一一对应 |
| 跨模块/跨端（后端+前端+桌面）；L2 档位 | **九段集中证据** | DoD/自测路径/硬约束/缺陷分段更适合复杂证据 |
| 安全/性能/合规重点；用例非线性需要 ISO 25010 维度分类 | **九段集中证据** | 用例表带 Phase + 维度列，集中证据段适合截图+日志混排 |
| 单纯回归测试，不引入新行为 | **九段精简版**（删 5.5 节，保留其他） | 用户没提新需求 → 不需要"需求一一对应表" |
| 信号矛盾（如 L2 但单页、或多端但单一诉求） | **问用户**（仅此场景才问） | 用 AskUserQuestion 给两个选项 + 推荐项 |

**实操**：AI 在 driver 写完截图后、归档前，按上表挑模板，并在交付消息里第一段写：

> 本次验收用「ZZ 照做风」模板。理由：单页交互 + 用户提了 10 条线性诉求，步骤号天然对齐诉求表。

歧义场景才走 AskUserQuestion。**禁止"凭感觉随便选"或"两套都跑一遍"**。

## 工作流(五步)

1. **定标准与档位 + 选模板**:读 `reference/standard-v2.md`,按改动定 L0/L1/L2(下限见 §3);按上表「自动选模板」决定 zz-report.md / report-template.md(歧义才问用户)。
2. **写 driver 取证**:用 `scripts/harness.mjs` 的 helper 写本次验收的真人路径脚本。基础 helper:`launch/createMobileContext/login/gotoByClick/click/type/setTheme/shot`。桌面流程用 `launch`;移动端流程在同一 browser 内用 `createMobileContext(browser,cfg)` 新建真实触控 context，并重新登录、从首页点击入口。L1 至少 1 张移动端证据，L2 至少 2 张且分别证明入口/操作与结果/状态。**ZZ 照做 helper(画框 + 步骤序号,默认用)**:`stepClick(page,outDir,N,locator,name,caption)` 在点击目标上画红框 + 标序号 → 截"点这里"图 → 清框 → 真点击;`stepShot(page,outDir,N,name,caption,highlight?)` 截结果图并框住变化处;`box/clearBoxes` 手动画框。跨用户前置(如造分享链)走 API。结束 `writeManifest(outDir, {verdict,target,themeSupport,timing})`。全面复测的每次 `shot()` 还必须传 `coverageStates`、`testType`、`status`、`methodAnchor` 和 `breadcrumb`，使主管报告能逐图判断通过、失败或需干预；普通单功能验收可不启用该扩展门禁。
   - **v1.0 自动捕获(默认开,零配置)**:`launch()` 已默认挂 `attachAutoCapture`——取证全程自动收集 console.error / 同源 4xx-5xx / 未捕获异常(标准 §5.3),P0 级(未捕获异常 + 5xx)自动折叠进截图 warnings → 准入直接拒收。这是"人眼扫静态图永远漏"的维度,机器替你盯。
   - **v1.0 双主题**:先 `detectThemeSupport(page,cfg)` 探测本页是否真支持 light(标准 §5.4);`supportsLight=true` 才双主题各一张,dark-only 页单图 + 注明不计 fail。别交两张一模一样的暗图。
   - **v1.0 机读产物**:`writeManifest` 同时写 `result.json`(verdict/autoFindings/themeSupport/timing),供下游 Agent 直接消费。
   - **v2.14 移动端元数据**:`shot()` 自动记录 `viewport`、`touchPoints`、`isMobile`;归档脚本只把宽度不大于 480、触控点不少于 1 且 `isMobile=true` 的截图计为真实移动端证据。报告必须有「移动端验收」章节，写清视口、路径、触控、滚动、溢出、遮挡/裁切和结果。
   - **实走与回放（v1.7.0 首屏聚焦 + 标题遮掩 + 防闪烁闲置快进 + 自适应分段进度条）**。用 `stepClick` 和 `stepShot` 记录意图、结果与圈注，用 `holdStatic` 预留观察时间。归档前依 §5.5 用 `prepare_walkthrough.py` 制作可独立阅读的成片（默认桥接相邻闲置并平滑快进，仅对明显长等待用淡入淡出的柔和深色半透明 `>> 快进 Nx` 徽标提示，避免频繁闪烁抢视线，写出 `speedSegments` 供底部进度条联动）。`archive_report.py` 在**第一屏**呈现紧凑聚焦栏（Verdict + 数字胶囊 + 统一 28px 按钮尺度 + 次要元信息收进「详情」弹层）与「左双模主舞台 + 右侧验收图片列表」：嵌在 CDS `/reports` 等带外层标题的宿主壳中时自动开启**标题遮掩**（保留完整文档与无障碍标题、不视觉重复，右上角一键「显示标题/遮掩标题」并支持 `?hideTitle=1/0`）；视频底部标配短视频风格**自适应关键步骤分段进度条**（6 步以内直出步骤标题，超过 6 步自动切为 100% 全宽紧凑分段条 + 上/下一步箭头 + 「全部 N 步」展开目录，零横向溢出；悬停任意段均弹出对应关键帧缩略图预览）；右侧栏在 780px 以上常驻右列，不再在 CDS 分栏宽度下塌到顶部挤压视频首屏。当运行机器未安装 `ffmpeg/libx264` 或不支持录屏时，自动优雅降级为首屏大图模式。归档后用 `verify-open.mjs <url> "<标题片段>" <最少截图数> --video` 逐张核对右侧换图与视频回放。
   运行:`PWPATH=$(npm root -g)/playwright node <driver>.mjs`(无 playwright 先 `npm i -g playwright && npx playwright install chromium`)。
3. **读图核对（全量,不许抽查)**:manifest 里**每一张**截图都用 Read 工具读回,肉眼级核对 caption 与图内容一致(这套抓到过"匿名未登录""按钮没渲染"等真 bug)。图文不符 → 修 driver 重拍,**禁止改 caption 迁就错图**。pass 用例必须连图、图必须独立可证 claim(反例:声称"下拉含 8 选项"但图里下拉收起——先 `select.size=N` 展开再截)、关键词断言不得同义反复(排除自己输入的消息,锚定产物区域)。详见 standard §3.6 证据链连线,准入第 8 项机检兜底。据此填**自动选定的模板**得出 Verdict。两套模板共享同一速览卡(H1 + Verdict + 一句话结论 + 元信息表) + 同一结尾(meta 注释);中间章节按所选风格走。
   - **每日验收报告结构(2026-06-18 固化,2026-06-20 修订)**:每日/昨日验收类报告必须先给类似周报的「昨日工作总结」,说明昨天做了什么、按模块覆盖了哪些内容、哪些没覆盖;紧接「PR/commit 到结果映射」「改动断言到证据表」「改动断言表」「影响面矩阵」「融合测试设计」「证明力矩阵」「覆盖缺口」和「覆盖矩阵」,再按大章节逐页验收。正文**不放目录**,避免目录占位替代证据链。页面章节顺序建议:总结 → PR/commit 到结果映射 → 改动断言到证据表 → 改动断言表 → 影响面矩阵 → 融合测试设计 → 证明力矩阵 → 覆盖缺口 → 覆盖矩阵 → 验收地址 → DoD/自测 → 需求一一对应 → 用例表 → 截图回读检查 → 页面验收章节 → 重试记录 → 缺陷清单 → 总结论。不得直接堆截图。
   - **每日验收必须写明深度预算(2026-06-20 修订)**:每日/昨日验收类报告必须在「覆盖矩阵」前写「改动规模与深度预算」,包含 commit 数、PR 数、模块数、高风险模块、计划证据数、实际证据数。数据来源优先用 `daily_scope.py` 的 JSON。证据不足时顶部结论必须降级为 `广度冒烟` 或 `不通过`,不能把少量入口截图包装成深度验收。
   - **批量验收必须给执行覆盖账本(2026-08-04 修订)**:只要正文出现 `not-run`、未执行数量大于零或覆盖不足，必须紧跟速览卡列「执行覆盖账本」。每个未执行 caseId 都要给原因、代码/页面入口、无密钥补跑命令与关闭条件；旧报告保持不可变，新规则从下一份报告生效。
   - **每日验收必须内容充裕(2026-06-21 修订)**:每日/昨日验收类报告不能只有截图清单和短结论。必须充分展开昨日工作总结、commit/PR 映射、改动断言到证据、页面优先分层、覆盖缺口、缺陷清单和总缺口账本。复杂日报里出现 `同上`、`见上文`、`略`、`待补`、`按常规` 等空泛填充,视为半成品。
   - **每日验收证据引用必须可点击(2026-07-01 修订)**:`PR/commit 到结果映射`、`改动断言到证据表`、`覆盖矩阵`、`需求一一对应表`、`验收用例`、`缺陷清单`、`截图回读检查` 等表格里的证据列,不要只写裸 `图01`。优先写完整截图名锚点,例如 `{{IMG:01-login-home}}` 对应 `[图01](#fig-01-login-home)`；多图写 `[图01](#fig-01-login-home)、[图02](#fig-02-voc)`。`archive_report.py` 会给每个 `{{IMG:<name>}}` 截图自动注入 `fig-<name>` 锚点,并把唯一编号的裸 `图XX` 或旧式 `#fig-XX` 规范化为完整锚点；同编号多图时必须写完整锚点,避免跳错证据。
   - **每日验收必须内置标记法则与验收标准**:每日/昨日验收报告必须有「标记法则与验收标准」章节,把颜色含义、严重级、测试规则、所用验收标准写清楚,让读者不用回看技能文档也知道图上的框是什么意思、为什么最终判通过/不通过。
   - **颜色标记统一**:红色=P0 阻断缺陷(空白/崩溃/核心不可用),橙色=P1/P2 中高风险或体验干扰(遮挡/错位/可用但不稳),蓝色=环境/路径/数据可达性说明(顶栏可见/路由可达/接口返回),绿色=通过证据(主体可见/关键区域正常)。同一张图里同时存在「可达」和「失败」时必须拆成不同颜色标记,不能全用一种颜色。
   - **问题标记必须可定位**:问题区域必须框到具体范围,标签写清严重级 + 现象,如 `P0: 正文区域空白`;禁止只写「有问题」「异常」「看这里」。通过标记也要写清通过了什么,如 `通过: CDS Agent 主体可见`;禁止只写「正常」。
   - **问题定位自测必须入报告**:日报、争议复测、失败报告必须加「问题定位自测」或等价段落。每条 P0/P1/P2 视觉问题要回答:具体页面区域、异常物是什么、挡住或破坏了什么、用户为什么受影响、图内哪个框/圈证明它。回答不出来就不能把该问题写成有效缺陷。
   - **规范一致性自测必须入报告**:日报、争议复测、失败报告必须加「规范一致性自测」或等价段落,核对本轮实际流程是否真的使用 `acceptance-test-design -> acceptance-scenario-orchestrator -> create-visual-test-to-kb`,深度标签是否与证据一致,规范引用是否真正改变了测试动作而不是装饰性引用。
   - **截图回读必须显式写进报告**:截图后不仅要自己看一眼,还要在报告里增加「截图回读检查」表,逐图记录是否截歪、是否加载完成、是否空白、问题是否入镜。发现缓慢加载/半截/空白但不是目标缺陷时,必须重拍;如果空白正是目标缺陷,要在图上框出空白区域并在回读表中说明。
4. **归档(默认进 CDS 验收中心,职责分离)**:`python3 scripts/archive_report.py --config acceptance.config.json --target "<目标>" --report-kind "<验收前缀>" --title-focus "<重点对象>" --report-date "<YYYY-MM-DD>" --module "<模块>" --feature "<功能>" --type "<新增功能|优化|修复>" --verdict <pass|conditional|fail> --tier <L0|L1|L2> --report-md <正文.md> --manifest <outDir>/manifest.json [--branch --commit --pr]`。
   - **归属唯一:CDS**。验收能力归 CDS(平台自带、按项目分类、证据链内置);技能**不再分流到 MAP 知识库**——MAP 等系统通过知识库开放协议(peer-sync)从 CDS 拉取展示。`report.mode` 缺省=`cds`;`local` 仅为排障草稿模式，不产生可交付验收报告;`doc-store` 仅向后兼容(需 config 显式保留)。详见 `../cds/reference/acceptance-reports.md`。
   - **设计稿结构化账本联动（`--task-id` / `--design`）**：归档设计稿验收时传入 `--task-id <taskId>` 或 `--design <DSN-*> --run <RUN-*>`，自动领取租约、将归一化 `[0, 1]` `marks` 与证据回填到每个可查检查项，再创建 HTML 报告并调用 `cdscli acceptance bind-report` 完成双向绑定（详见下节）。
   - **交互 HTML 默认**:正文保留 `{{IMG:name}}`/`{{EVIDENCE}}` 结构作为 Markdown 写作源,归档脚本默认转成 `format=html` 交互报告（首屏大图/表格筛选/章节折叠/图号放大）。归档时先把每张截图上传到 CDS report assets,再把正文占位符替换为不可变 URL。10MB 仅是文本/HTML 正文的安全上限,不得通过删减必要截图来迁就该限制。CDS 鉴权走 env `CDS_HOST` + (`CDS_PROJECT_KEY` 或 `AI_ACCESS_KEY`)。仅在下游明确要求 Markdown 时把 config `report.format` 改为 `md`。
   - **按项目 + 文件夹归类(文件夹归类是默认行为,不是可选项)**:报告永远带 projectId(config.report.cdsProjectId > env CDS_PROJECT_ID > config.project);文件夹三级解析 `--folder-path`('/'分隔可嵌套,如 `每日验收/2026-07`) > `config.report.cdsFolder` > `--module` 自动归类——三者都空才落项目根,所以只要按规范传了 `--module`,报告就不会散在根上(2026-07-10 用户反馈 54 份报告大半未归类,由此固化)。服务端在项目作用域内按名 find-or-create,不会跨项目串文件夹。`--verdict/--tier/--branch/--commit/--pr` 作为元数据 + E1 部署上下文 stamp 进报告(看板/跨系统/PR 回写都靠这些)。
   - **命名固定结构**(用户定 2026-07-23):标题 = `{验收前缀} · {重点对象} · {目标日期}`。前缀只允许 `功能验收`、`每日验收`、`PR验收`、`Commit验收`、`分支验收`、`缺陷复测`、`视觉回归`、`发布验收`、`规范演练`。复杂验收必须显式传 `--report-kind/--title-focus/--report-date`；每日验收的日期是被验收自然日。项目和状态等信息走 CDS 元数据，不靠标题表达。
   - 保存本次命令的标准输出到独立的 `archive.log`，禁止追加多份回执。归档成功后才可继续。历史报告没有原回执时，用 `cdscli report deeplink <报告编号> > archive.log` 读取 CDS 的 JSON 回执，勿用 `--human`。
5. **归档后自查能否打开**。运行 `node scripts/verify-open.mjs --receipt archive.log "<标题里必现的一段>" <最少图片数>`，有录屏追加 `--video`。使用受保护的 CDS 会话从链接进入，核对原报告、正文、图片、内部链接与跳转、证据卡片和录屏。只有报告正文接口可读、登录页、本地预览、任务关联失败或跳到其他位置均不交付。核实最后一行和回执原地址相同再原样转发。
   - 入口加载失败默认最多尝试 3 次。正文图片在原页等待加载和解码，交互失败不重开。首开核验设置 `VERIFY_OPEN_MAX_ATTEMPTS=1`。重试不能抹掉首试失败，记录首次结果、重试动作、通过次数、最终判定及风险。退出码非零或缺少交付输出时保留现场，修复后复验同一份回执。仅在归档内容需要更正时才重新归档。

## 对接 CDS 设计稿结构化验收账本（DSN-* / AcceptanceTask）

当本次验收来自 CDS《设计》模块的锁定轮次（`DSN-*` 验收页签 / `AcceptanceTask`）时，保持独立视觉报告向后兼容的同时，按三步完成账本闭环（服务端仅负责存与取及五条门禁：**项不漏、证据齐、提交一致、查判分离、项未篡改**，由本技能负责取证与结构化回填）：

1. **绑定任务与租约校验（`scripts/design-acceptance.mjs`）**：
   - 支持传 `--task-id <taskId>`，或传 `--design <DSN-*> [--run <RUN-*>]`（自动调用 `cdscli design result` 解析 `run.taskId` 与 `run.commit`）。
   - 调用 `cdscli acceptance get <taskId>` 读取锁定的 `commit` 与 `cases[]`，校验实测 `--commit` 与锁定 `commit` 一致（不一致立即阻断），并调用 `cdscli acceptance claim <taskId>` 领取租约（`leaseToken` 仅保存在仓库忽略目录 `.cds/acceptance-leases/<taskId>.json`，绝不写入任何 JSON 载荷）。
   - 自动区分检查项归属：可回填项（`flow/*`、`regress/*`、`human/*` 及项目自定义判法）由本技能提交；程序托管项（`visual/*`、`mece/*`、`smoke/<screenId>`、`compare/*` 及 `type=image` 项）保留给 CDS 程序取证，避免触发 `program_capture_required`。
2. **圈注像素框转 `0..1` 归一化 `marks` 与逐项回填**：
   - 在浏览器 driver 中使用 `box()` / `stepClick()` / `stepShot()` 或在单图工具 `annotate.mjs` 中传入 `--marks-out <json>`，自动把目标包围盒 `(px, py, pw, ph)` 相对视口 `(vw, vh)` 裁剪并量化为严格满足 `0 <= x,y <= 1`、`w > 0`、`h > 0`、`x + w <= 1`、`y + h <= 1` 的 `marks: [{ x, y, w, h }]` 写入 `manifest.json`。
   - 用 `shot(..., { caseId, assertionId })` 指明截图证明的检查项和断言。多人在同一画面取证时，指定给一项的图和圈注只归该项。确实共用一张图时用 `caseIds` 列出各检查项。单项内多条断言共用整图时省略 `assertionId`，仍需分别填写实测值。旧记录只给 `slotId` 且能唯一对应时可照常使用。出现 `ambiguous_slot` 时补上适用的检查项编号，出现 `missing_assertion_evidence` 时补查提示的断言。
   - manifest 可带 `evidenceKind`、`actualText`（`equal` 断言实测文本）、`actualValue`（`number` 或数字型 `equal` 断言实测数值），也可通过 `--observations <json>` 传按 `caseId -> assertionId` 组织的观测值。
   - `archive_report.py` 先将截图上传到 `/api/reports/assets` 取得不可变 HTTPS URL，由 `scripts/design_acceptance_bridge.py` 组装**无凭据** `AcceptanceSubmission`（仅 `{ submissionId, evidence: [...] }`，每个 `AcceptanceEvidence` 仅含 `kind`、`url`、`assertionId`、`commit`、`caption`、`text`、`value`、`marks`）并逐项调用 `cdscli acceptance result <taskId> --case <caseId> --file <tmp.json>`。
   - 严格查判分离：`human/*`（`review` 判法）仅提交带 `url` 与非空 `marks` 的图片证据，进入 `judging` 状态由评审人独立判定，不预填通过/不通过结论。
3. **正式报告归档与双向绑定（`archive_report.py` + `verify-open.mjs`）**：
   - **一步模式（默认）**：`archive_report.py` 以 `sourceId=<taskId>`、`commitSha=<lockedCommit>` 归档 HTML。先由 CDS 核对原任务、项目、提交与报告正文，确认 `bind-report` 回执里的任务和报告编号，再结束本轮执行。归档后仍要运行 `verify-open.mjs` 核对图片与内部链接。
   - **先验真再绑定**：归档时传 `--defer-bind`，再运行 `verify-open.mjs --receipt archive.log --task-id <taskId>`。打开的报告、跳转后的编号与显式传入的 `--report-id` 必须一致。验真通过后沿用上述绑定顺序。
   - **多人接续**：已绑定的报告不可替换。绑定失败或回执不明时用 `cdscli acceptance get <taskId>` 回读，核对原报告再重试，禁止重复归档。只有本轮仍在执行且持有有效领取票据时才提交完成。仅 `questions_pending` 允许主动释放，服务端返回 `pending` 时仍待处理，不能据此签收。
   - **向后兼容**：不传 `--task-id` 与 `--design` 时，完整保留原有独立视觉报告取证、准入与 CDS 归档行为。

### 命令用法与载荷契约

```bash
SKILLS_ROOT=$(for h in .claude .agents; do [ -d "$h/skills" ] && { echo "$h/skills"; break; }; done)
SKILL="$SKILLS_ROOT/create-visual-test-to-kb"

# (1) 解析并领取设计验收任务（读取锁定 commit 与可回填 cases[]）
node "$SKILL/scripts/design-acceptance.mjs" prepare --design DSN-0E5D8912 --run RUN-001 --commit "$(git rev-parse HEAD)"

# (2) 可选：单张页面标注并导出 0..1 归一化 marks
PWPATH=$(npm root -g)/playwright node "$SKILL/scripts/annotate.mjs" \
  --url "https://<preview-host>/design" --out /tmp/acc_shots/human-shot.png \
  --boxes '[{"sel":"[data-action=\"export\"]","n":"1","label":"确认导出按钮视觉层级","shape":"circle"}]' \
  --case-id "human/A-02/desktop-light" --marks-out /tmp/acc_shots/human-shot.marks.json

# (3) 一步完成逐项回填、HTML 归档、bind-report 后核对回执再结束执行（或加 --defer-bind 交由 verify-open 绑定）
python3 "$SKILL/scripts/archive_report.py" \
  --config "$SKILL/acceptance.config.json" \
  --design DSN-0E5D8912 --run RUN-001 \
  --target "DSN-0E5D8912 结构化视觉验收" \
  --report-kind "功能验收" --title-focus "设计验收" --report-date "2026-12-16" \
  --module "设计工作区" --verdict pass --tier L1 \
  --report-md /tmp/report_body.md --manifest /tmp/acc_shots/manifest.json \
  --defer-bind > /tmp/acc_shots/archive.log &&

# (4) 核验原入口，通过后绑定
node "$SKILL/scripts/verify-open.mjs" --receipt /tmp/acc_shots/archive.log \
  "设计验收" 1 --task-id "<taskId>"
```

**字段契约清单**：

| 字段 / 结构 | 约束 | 说明 |
|---|---|---|
| `manifest[].marks` | `[{ x, y, w, h }]`，均为有限浮点数，满足 `0 <= x,y <= 1`、`w,h > 0`、`x+w <= 1`、`y+h <= 1` | 由 `box()` / `stepClick()` / `stepShot()` / `annotate.mjs` 自动归一化 |
| `manifest[].caseId` | `flow/*`、`regress/*`、`human/*` 或自定义判法 ID | 建立截图与 `AcceptanceCase` 的显式映射（也可配 `caseIds` 或 `slotId`） |
| `manifest[].actualText` / `actualValue` | 实测观测文本或有限数值 | `equal` / `number` 断言回填值；`review` 禁止预填通过/不通过 |
| `AcceptanceSubmission` | 仅 `{ submissionId, evidence }`，严禁包含 `leaseToken`、`status`、`passed`、`verdict` | 租约由 `cdscli.py` 从 `.cds/acceptance-leases/<taskId>.json` 注入 |
| `AcceptanceEvidence` | 允许键：`kind` (`image`\|`trace`\|`artifact`)、`url`、`assertionId`、`commit`、`caption`、`text`、`value`、`marks` | `commit` 必须等于 `task.commit`；`url` 必须为公开 HTTPS 资产地址或项目设计附件路径 |

## 端到端示例(照抄即可)

`scripts/example-driver.mjs` 是可直接改的取证脚本骨架。完整一轮:

```bash
# 解析当前项目的技能根（Claude Code 用 .claude，Codex 用 .agents）。
# 不带这行的话 $SKILLS_ROOT 为空，命令会去找 /cds/cli/cdscli.py —— 比写死路径更难查。
SKILLS_ROOT=$(for h in .claude .agents; do [ -d "$h/skills" ] && { echo "$h/skills"; break; }; done)
SKILL="$SKILLS_ROOT/create-visual-test-to-kb"
export PWPATH=$(npm root -g)/playwright
export MAP_AI_USER='<login-user>' MAP_ACCEPT_PASS='<login-password>' AI_ACCESS_KEY='<access-key>'

# 1. 复制示例 driver,按本次验收改 gotoByClick/click/shot 步骤
cp $SKILL/scripts/example-driver.mjs /tmp/my-driver.mjs
#   编辑 /tmp/my-driver.mjs:登录 → gotoByClick(目标菜单) → 操作 → shot(...)

# 2. 取证(产出 /tmp/acc_shots/*.png + manifest.json)
node /tmp/my-driver.mjs "$(python3 $SKILL/../cds/cli/cdscli.py --human preview-url | head -1)"

# 3. 读图核对(用 Read 工具逐张看),据 templates/report-template.md 写 /tmp/report_body.md
#    正文里用 {{EVIDENCE}} 占位,脚本自动替换为内联截图

# 4. 归档(只有 CDS 线上归档 + verify-open 通过才是验收完成)
python3 $SKILL/scripts/archive_report.py --config $SKILL/acceptance.config.json \
  --target "你的验收目标" \
  --report-kind "功能验收" --title-focus "模块 / 核心能力" --report-date "2026-07-23" \
  --verdict pass --tier L2 \
  --report-md /tmp/report_body.md --manifest /tmp/acc_shots/manifest.json \
  --branch "$(git branch --show-current)" --commit "$(git rev-parse --short HEAD)" \
  > /tmp/acc_shots/archive.log &&
node "$SKILL/scripts/verify-open.mjs" --receipt /tmp/acc_shots/archive.log "模块 / 核心能力" 1
```

## 交付(CDS 验收中心,职责分离)

> **验收能力归 CDS,MAP 只消费**(用户 2026-06-25 定调):报告永远入 CDS 验收中心(平台自带、按项目分类、证据链内置)。MAP 等系统通过知识库开放协议(peer-sync)从 CDS 拉取展示,**无需各自再建「验收中心知识库」**。技能不再做 MAP/CDS 分流判断。

- **① CDS 直达深链**。聊天、PR 和通知都使用 `verify-open.mjs --receipt` 成功后提供的原文。保留项目、文件夹、报告编号和其他原始参数，不能用归档日志里的待验地址或浏览器跳转后的地址替换。
- **② CDS 匿名分享链**。仅在明确授权分享时，单独打开 CDS 返回的分享原链并核验。不得因登录态不足而自行分享。
- **③ MAP 知识库(跨系统展示)**:MAP 管理员在「同步中心」配对 CDS 节点 → 选 `acceptance-report` → pull,CDS 报告落成 MAP 知识库(可搜索/打标签/关联)。增量靠 contentHash 去重,MAP 核心零改动。
- **聊天内直给**:截图发给用户(authed 渲染图)是最稳的"立即可读"方式,不依赖任何链接。

> 历史教训:(2026-05-26)曾把 share 链接当"点开即看"交付却空白——根因是正文没落库。交付前必须自己用无头浏览器(`verify-open.mjs`)走一遍目标查看路径,确认报告正文 + 截图真的渲染,exit 0 才算交付完成。

## 按需文件(渐进式披露)

| 文件 | 内容 | 何时读 |
|------|------|--------|
| `reference/standard-v2.md` | 完整标准:命名/档位/浏览器操作/截图/报告结构/Verdict 规则/国际标准对照 | **必读**,动手前 |
| `../acceptance-scenario-orchestrator/SKILL.md` | 每日/PR/commit/未发布分支等复杂场景的范围编排与证据契约 | 验收目标不只是单页单流程时 |
| `../acceptance-test-design/scripts/daily_scope.py` | 每日范围盘点:目标日期 commit、模块、高风险标签、open PR、未发布分支;输出 JSON/Markdown | 每日/昨日自动验收第一步 |
| `templates/zz-report.md` | **默认** ZZ 照做风骨架(全大标题 + 一句话一步 + `{{IMG:}}` 逐步配图) | 写报告时(首选) |
| `templates/report-template.md` | 旧版九段骨架(速览卡 + 九段 + 用例表 + `{{EVIDENCE}}` 集中证据) | 要集中证据段时 |
| `scripts/harness.mjs` | 模拟人类浏览器 helper(点击导航/截图/主题 + ZZ 画框 stepClick/stepShot/box，自动生成 `0..1` `marks`，`holdStatic` 静止豁免与 `sceneSwitch` 跨系统/场景切换登记) | 写 driver 时 |
| `scripts/prepare_walkthrough.py` | 校验分端时序、阅读时间和问题分级，默认对非豁免超 1 秒闲置自动快进并烧录 `>> 快进 Nx` 徽标，生成硬字幕 MP4、文字轨、`speedSegments` 与原片时间映射（支持 `--card-sec` 与 `--no-accelerate-idle`） | 交付视频前 |
| `scripts/prepare_video.py` | 内部快速预览，录屏自动剥离首段白屏、`freezedetect` 默认将超 1 秒闲置转为带 `>> 快进 Nx` 徽标的快进段（兼容 `--idle-mode trim`）、1:1 原生分辨率 `CRF 20 + tune stillimage` 无呼吸闪烁转码及章节/字幕/快进段/跨系统提示时间轴重映射 | 录屏转码时(由 harness 自动调用) |
| `scripts/design_ledger_view.py` | HTML 报告视频下方 1:1 像素级对齐 CDS《设计》验收账本视图(`dc-workspace` 总览/冒烟/对照图/历史易错/流程分组与行内双栏证据对照 + 500ms 场景切换悬浮提示) | 报告渲染时(由 archive_report 调用) |
| `scripts/annotate.mjs` | 通用「框选重点」工具:一条命令对任意页面按 selector/坐标画框+标签再截图(--login/--mobile/--click/--marks-out) | 发任何指向性截图前(§B2 硬要求) |
| `scripts/design-acceptance.mjs` | Node 侧设计验收任务解析与 `marks` 归一化(`--task-id`/`--design`/`--run`、`cdscli` 租约领取与 commit 核对) | 联动 CDS 设计验收任务时 |
| `scripts/design_acceptance_bridge.py` | Python 侧 `AcceptanceEvidence` 构建、`0..1` `marks` 校验、`acceptance result` 回填与 `bind-report` 串联 | 维护回填或独立测试时 |
| `scripts/archive_report.py` | 配置驱动归档(支持 `--task-id`/`--design` 逐项回填与 `bind-report`；默认 cds:HTML 交互报告；local 仅排障草稿) | 归档时 |
| `scripts/verify-open.mjs` | 读取 `--receipt` 原回执并实开核验，通过后输出可直接转发的链接。支持 `--task-id` 在开页验真通过后先核对 `bind-report` 回执再结束执行 | 归档后(强制) |
| `../cds/reference/acceptance-reports.md` | CDS 验收中心:报告/文件夹 API、cdscli report 命令、取证管线、深链格式、10MB/份压图注意 | 归档到 CDS 时 |
| `acceptance.config.json` | 项目配置(预览域名/登录/CDS 项目与文件夹/截图);跨仓库改这个 | 接新仓库时 |

## 回读批注闭环(用户批注 → 智能体复测;仅 doc-store 向后兼容路径)

> 适用范围:**仅当 config 显式 `report.mode=doc-store`**(旧 MAP 知识库归档)。默认 CDS 路径的报告回读走 CDS(在报告页查看/评论),不经下面的知识库批注接口。`scripts/read_comments.py` 仅服务 doc-store 路径。

知识库与本技能是双向的:doc-store 模式把验收报告**写**进知识库;用户在那篇报告里**划词/框选文字批注**(或对整篇评论)留下反馈,验收智能体再把这些批注**读**回来做下一轮复测。最简实现是按需轮询(不是监听):

```bash
# 归档后,归档脚本会输出 storeId/entryId;隔段时间或被要求复测时拉一次最近批注
python3 $SKILL/scripts/read_comments.py --config $SKILL/acceptance.config.json \
  --store "验收报告" --entry <报告条目 entryId> --since <上次拉取时间ISO>
```

- 鉴权复用归档同一把 `MAP_DOC_STORE_KEY`(`document-store:write` 写蕴含读,可调读接口);后端 `GET /stores/{storeId}/recent-comments` 已做读权限校验,只返回该 key 可读库的批注。
- 输出末尾 `COMMENTS_JSON: {...}` 供智能体解析:每条含 `entryTitle / selectedText(被批注原文) / content / authorDisplayName / createdAt / isWholeDocument / status`。智能体据此定位"用户对哪段不满意",针对性复测/修复,再走第 4 步重新归档(新 report_id)。
- `--since` 做增量:只取上次拉取后的新批注,避免重复处理。监听式(webhook/SSE 主动推送)是后续增强,先用这条拉取路径跑通。

## 跨仓库复用

整个技能项目无关,耦合点全在 `acceptance.config.json`:预览域名命令、登录选择器与 env、文档空间 API base、报告库名、截图参数。别的仓库装本技能 + 改配置即用;`report.mode=local` 只能把中间草稿写到 `/tmp/map-acceptance-local` 这类仓库外临时目录，正式交付仍必须切回 `cds` 并通过线上打开校验。

## 与既有技能的关系

- `acceptance-checklist`(/uat):执行**前**生成真人逐步打勾清单。本技能:执行**后**沉淀结果报告。互补。
- `bridge`:操作"用户当前真实浏览器"(交互/演示)。本技能取证走**本地无头浏览器**,二者不混用。

## 合规

全中文;禁 emoji(CLAUDE §0);截图通过知识库传输共享协议一次性提交,最终正文只能保留正式 HTTPS 图链,不允许 `data:image`;报告不可变(重测出新 report_id);预览地址走 cdscli 禁手拼(规则 #11)。

## 报告图片与资产存储（2026-06-22）

验收报告/知识库正文的图片走后端统一资产存储 `IAssetStorage`，由 `ASSETS_PROVIDER` 决定后端，**SHA256 内容去重**：

| 后端 | ASSETS_PROVIDER | 必需 env | 用途 |
|------|-----------------|----------|------|
| 本地 | `local`（或未配凭据时自动兜底） | `ASSETS_LOCAL_DIR`（可选，默认 `{ContentRoot}/data/assets`） | 开发/预览/占位——无云凭据也能存图 |
| Cloudflare R2 | `cloudflareR2` | `R2_ACCOUNT_ID` `R2_ACCESS_KEY_ID` `R2_SECRET_ACCESS_KEY` `R2_BUCKET`（+ 可选 `R2_PUBLIC_BASE_URL` `R2_PREFIX` `R2_ENDPOINT`） | 生产云端 |
| 腾讯云 COS | `tencentCos` | `TENCENT_COS_BUCKET` `TENCENT_COS_REGION` `TENCENT_COS_SECRET_ID` `TENCENT_COS_SECRET_KEY` | 生产云端 |

`ASSETS_PROVIDER` 未显式设置时按 **auto** 选择：有 COS 凭据→COS；否则有 R2 凭据→R2；都没有→**local 占位**（不再像旧逻辑那样直接抛异常，避免 CDS 预览等无凭据实例传图失败）。

### 两种传图入口（接口已规范）
1. **截图先单独上传**（本技能默认）：`POST /api/reports/assets`（multipart `file`），返回内容寻址的不可变 URL。`archive_report.py` 会逐张上传并把 `{{IMG:name}}` / `{{EVIDENCE}}` 改写为 URL，正文不再携带 base64。
2. **MAP 知识库单独传图**：`POST /api/document-store/stores/{storeId}/images`（multipart `file`），返回 `{ url, sha256, mime, sizeBytes }`，供教程或文档正文按 URL 引用。
