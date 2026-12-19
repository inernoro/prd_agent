---
name: createzzdemo
description: "明确要求 /createzzdemo、创建教程小书、DailyTip 或多步 Tour 演示时，核对页面锚点、步骤和打断风险，交付配置草稿。保存、试播或对外发布需有可用入口和相应授权。"
---

# 创建教程演示

> **版本**：v1.0.0 | **状态**：已落地 | **触发**：`/createzzdemo`、"帮我创建一个小技巧 XX"、"创建 XX 演示"、"增加教程"

## 触发

- **主推**:"帮我创建一个小技巧 XX"(最自然的中文表达)
- "创建 XX 演示"、"做一个 XX 教程"、"XX 演示生成"
- "/createzzdemo"、"/create-demo"
- 「新增一条小贴士教程」
- 「缺陷管理全链路演示」/「大全套演示」等具体模板名

## 核心职责

给定一个「要演示的功能名」,生成一条完整的 DailyTip 记录:
- `kind = "card"`(显示在右下角抽屉)
- 完整的 **多步 Tour autoAction**(步骤序列),每步指向一个 `data-tour-id`
- 合理的 `actionUrl`(起点页面)、`title`、`body`、`ctaText`
- 交付可检查的 JSON 草稿、步骤清单和打断风险分析。当前检出未找到旧版管理员新建或批量植入接口，不生成写库命令，不自行发布。

## 使用方法

### A. 内置模板(直接用)

用户说"创建缺陷管理演示"、"创建 Ctrl+K 演示"等,匹配下表的模板名,直接套用:

| 触发关键词 | 模板 | 起点 | 步骤数 |
|-----------|------|------|--------|
| 缺陷管理 / 反馈 bug / defect | `defect-full-flow` | `/` 首页 | 5 步 |
| Ctrl+B / 命令面板 / 快捷键 | `shortcut-cmd-b` | 当前页 | 2 步 |
| Ctrl+K / 搜索 / 命令搜索 | `shortcut-cmd-k` | 当前页 | 3 步 |
| 周报 / 更新中心 / changelog | `changelog-weekly` | `/` 首页 | 3 步 |
| 知识库发布 / 智识殿堂 / library | `library-publish` | `/library` | 4 步 |

### B. 自定义(自然语言描述)

用户说"做一个从首页到海鲜市场搜索 XX 模板的演示",按以下流程:

1. **跑 flow-trace 或询问**,确认目标页面的 `data-tour-id` 锚点列表
2. **构造 Tour steps**:每步一个 selector + title + 可选 body
3. **生成 DailyTip JSON**
4. 对照当前服务契约验证草稿，分别说明可复用字段和目标版本未支持或未核实的部分。

## 内置模板详情

### 1. 缺陷管理全链路 `defect-full-flow`

```json
{
  "kind": "card",
  "title": "缺陷管理全链路演示",
  "body": "跟着这 5 步走一遍:从首页进入 → 填写缺陷 → 选负责人 → 提交。",
  "actionUrl": "/",
  "ctaText": "从头开始",
  "targetSelector": "[data-tour-id=quicklink-defect]",
  "displayOrder": 5,
  "isActive": true,
  "autoAction": {
    "scroll": "center",
    "steps": [
      {
        "selector": "[data-tour-id=quicklink-defect]",
        "title": "第 1 步:首页进入缺陷管理",
        "body": "点首页的「缺陷管理」快捷入口,跳转到反馈页。"
      },
      {
        "selector": "[data-tour-id=defect-create]",
        "title": "第 2 步:点「提交缺陷」按钮",
        "body": "在缺陷页右上角点「+ 提交缺陷」打开表单。"
      },
      {
        "selector": "[data-tour-id=defect-title-input]",
        "title": "第 3 步:填标题 + 描述",
        "body": "标题一句话说清楚,描述支持粘贴截图和 markdown。"
      },
      {
        "selector": "[data-tour-id=defect-assignee-picker]",
        "title": "第 4 步:选负责人",
        "body": "搜索用户名或选择默认负责人(产品/后端/前端)。"
      },
      {
        "selector": "[data-tour-id=defect-submit]",
        "title": "第 5 步:点「提交」完成",
        "body": "提交成功后会收到「已创建」通知,开发修复后再收「已修复」。"
      }
    ]
  }
}
```

**前置检查**:这 5 个 `data-tour-id` 必须都存在于代码中。调用 skill 时先
跑 `grep -rn "data-tour-id=\"defect-\"" prd-admin/src` 核对,缺哪个提醒用户
补上。

### 2. Ctrl+B 命令面板 `shortcut-cmd-b`

```json
{
  "kind": "card",
  "title": "Cmd/Ctrl+B 切换侧边栏",
  "body": "任何页面按 Cmd+B(Mac)/ Ctrl+B(Win)快速折叠/展开左侧导航。",
  "actionUrl": "/",
  "ctaText": "试一试",
  "displayOrder": 80,
  "autoAction": {
    "scroll": "none",
    "steps": [
      {
        "selector": "[data-tour-id=sidebar]",
        "title": "按下 Cmd/Ctrl+B",
        "body": "键盘按一下看侧边栏折叠效果。"
      },
      {
        "selector": "[data-tour-id=sidebar-toggle]",
        "title": "或点这个按钮",
        "body": "不习惯快捷键也可以直接点折叠按钮。"
      }
    ]
  }
}
```

### 3. Ctrl+K 命令搜索 `shortcut-cmd-k`

```json
{
  "kind": "card",
  "title": "Cmd/Ctrl+K 一键搜 Agent",
  "body": "任何页面按 Cmd+K 弹出搜索,直接敲 Agent 名或文档标题即可跳转。",
  "actionUrl": "/",
  "ctaText": "打开搜索",
  "autoAction": {
    "scroll": "none",
    "steps": [
      {
        "selector": "[data-tour-id=home-search]",
        "title": "Cmd/Ctrl+K 弹出搜索",
        "body": "按快捷键或点搜索框,全站 Agent/文档都在里面。"
      },
      {
        "selector": "[data-tour-id=command-palette-input]",
        "title": "输入关键词",
        "body": "敲 2-3 个字,列表实时过滤。"
      },
      {
        "selector": "[data-tour-id=command-palette-result-item]",
        "title": "回车跳转",
        "body": "上下箭头选中,Enter 跳转到目标 Agent/页面。"
      }
    ]
  }
}
```

### 4. 更新中心周报 `changelog-weekly`

```json
{
  "kind": "card",
  "title": "看本周都更新了什么",
  "body": "更新中心按周汇总所有 commit + PR,点每条能跳到 GitHub 代码。",
  "actionUrl": "/changelog",
  "ctaText": "查看更新",
  "autoAction": {
    "scroll": "center",
    "steps": [
      {
        "selector": "[data-tour-id=changelog-latest]",
        "title": "第 1 步:本周更新",
        "body": "最新版本在第一位,展开看每一天的改动。"
      },
      {
        "selector": "[data-tour-id=changelog-filter]",
        "title": "第 2 步:按模块过滤",
        "body": "只关心 prd-admin?在筛选器勾上它。"
      },
      {
        "selector": "[data-tour-id=changelog-entry-link]",
        "title": "第 3 步:跳到代码",
        "body": "每条记录点进去直接跳 GitHub commit/PR。"
      }
    ]
  }
}
```

### 5. 知识库发布 `library-publish`

```json
{
  "kind": "card",
  "title": "把你的知识发布出来",
  "body": "从上传文档、自动同步订阅源,到发布到社区知识库,3 分钟搞定。",
  "actionUrl": "/document-store",
  "ctaText": "开始发布",
  "autoAction": {
    "scroll": "center",
    "steps": [
      {
        "selector": "[data-tour-id=library-create]",
        "title": "第 1 步:新建知识库",
        "body": "点「发布我的知识」创建一个新的知识库。"
      },
      {
        "selector": "[data-tour-id=document-upload]",
        "title": "第 2 步:上传文档",
        "body": "拖入 PDF/Markdown/Word,也可以粘贴 URL 自动抓取。"
      },
      {
        "selector": "[data-tour-id=document-store-publish]",
        "title": "第 3 步:发布到社区",
        "body": "勾选「公开」后会出现在智识殿堂排行榜。"
      },
      {
        "selector": "[data-tour-id=document-store-sync]",
        "title": "第 4 步:设置自动同步",
        "body": "配置订阅源后系统每天自动拉最新内容。"
      }
    ]
  }
}
```

## 两阶段工作流(核心)

**阶段 1 · 枚举可用步骤让用户选**

当用户说"创建 XX 演示"时,**不要直接生成完整 JSON**,先按下面这张表列出可用步骤:

```
【候选步骤清单 — XX 演示】(人类挑 2-N 步组合)

 A. 高亮一个元素        → selector 任意稳定 data-tour-id
 B. 高亮 + 自动点击     → 自动 click 目标按钮
 C. 高亮 + 预填输入     → 在 input 里预填关键词
 D. 跨页跳转后高亮      → step.navigateTo 切路由 + wait + highlight
 E. 纯文字说明          → 同 selector 不同 body(文案指导用户下一步)
 F. 提示输入数据        → "打开空间后会看到 XX"(当下一步不可预测时)

人类回复:"A + D + B + E"
```

**场景分类(SourceType)同时必问**:`feature-release`(新功能)/ `tip`(技巧)/
`bug-fix`(缺陷修复回执)/ `onboarding`(新手教程)/ `manual`(兜底手建)。
后台列表按场景 chip 高亮,默认按"技巧"分类。

**阶段 2 · 按选中组合输出**

1. 前置 grep `data-tour-id` 核对每步 selector 存在性
2. 输出 **步骤清单 + 打断风险分析**(必产,见下方)
3. 输出 DailyTip JSON 草稿及实际验证情况。若目标实例确有受支持的管理入口，且用户已授权写入，先核实权限、字段和实际影响再操作。

**阶段 3 · 试播核验**

核对目标版本和身份，通过可用的试播入口走完 Spotlight，逐步复查选择器、预填、跨页切换及最后一步按钮位置的完成反馈。仅有模板或缺少试播入口时明确未试播，禁止宣称已入库。`showcase-all-features` 保留预填、多步切换、完成按钮位置撒花的回归检查。

---

## 角色智能推荐

不同角色(`UserRole`)习惯用的 Agent 不一样,推荐教程时**默认按下表**:

| 角色 | 优先推荐 | 跳过 |
|------|---------|------|
| PM | 需求分析、海鲜市场、提示词 Fork、更新中心 | 开发类工作流 |
| DEV | 缺陷提交、代码级周报、工作流编辑、CDS 部署 | 营销类 |
| QA | 缺陷反馈、缺陷统计、测试报告、模型评测 | 创作类 |
| ADMIN | 用户管理、权限配置、Daily Tips 后台 | 基础 Agent 入门 |

使用方式:用户如果说"给 DEV 创建教程",技能直接按 DEV 清单挑 3 条最刚需的演示;
说"给所有角色"时再走全量。

如需针对特定角色，先核对实际入口支持的字段及可见范围。`targetRoles` 仅作旧版意图参考，不能当作已生效的推送设置。

---

## 执行流程

1. **识别模板** — 匹配上表的关键词;没匹配就按 B 流程自定义
2. **前置校验** — 对模板里用到的每个 `data-tour-id`,grep 核对存在性;缺失
   的写在警告里,列给用户,让他决定"先补锚点"还是"先跳过这一步"
3. **打断风险分析(必产)** — 在输出 JSON 前,**先**列出这份教程的:
   - 一共几步(≥ 2,否则不接受)
   - 每步的「打断风险」分类(见下表),以及应对方案
   - 前置锚点清单及存在性

   ```
   【教程清单】  缺陷管理全链路 / 4 步 / 起点 /
   【步骤】
     1. defect-create        [data-tour-id=defect-create] 存在
     2. defect-description   [data-tour-id=defect-description] 存在
     3. defect-assignee-picker 存在
     4. defect-submit        存在
   【打断风险】
     - Step 1 → 2:跳转到 /defect-agent 后需先点击「+ 提交缺陷」打开
       面板,description 才会渲染。缓解:Step 1 用按钮 selector,让
       SpotlightOverlay 的「下一步」自动点一下
     - Step 3:UserSearchSelect 是 dropdown,Tour 无法模拟选人,
       保留用户手动操作;Body 提示「可用默认负责人」
     - Step 4:提交成功后 SubmitPanel 会关闭,Tour 结束;不用再跳下一步
   ```

4. **交付草稿** 输出经核验的 JSON、锚点与未证事项。禁止展示登录令牌或使用未知的管理接口。
5. **核验实际演示** 已具备受支持入口与授权时复查以下路径。
   - 登录目标账号,去首页看书图标是否自动弹出抽屉
   - 点「从头开始」,Spotlight 按 steps 一步步走
   - 每步点「下一步」验证 selector 能命中

## 扩展:自定义演示(B 流程)

当用户描述一个不在上表的演示时:

1. **听清楚目标**:起点 URL、终点动作、涉及哪些页面/按钮
2. **搜锚点** 或 **提醒加锚点**
3. **构造 steps**:3-5 步最合适,太多用户点烦,太少看不懂
4. **写 title(第 N 步:XX)+ 简短 body(一句话说清怎么做)**
5. **输出 JSON 和风险清单**，与 A 流程一致。

## CDS Bridge 兼容说明

CDS Bridge HTTP 轮询默认关闭。`CDS_BRIDGE_ENABLED=1` 只是启用条件，生成教程不授权更改配置、开启会话或操控用户浏览器。首选当前页面源码与已授权的浏览器证据核实 `data-tour-id`。在已明确启用并获准的旧环境排障时遵守 `bridge-ops.md`，复用动作语义，保持 Bridge 命令与 DailyTip 配置独立。

## 不要做

- 不直接改数据库。仅在核实管理接口、目标版本和具体写入授权后保存，其他情况只交付草稿。
- **不要改前端代码** — 只产出配置数据,不碰组件
- **不要编造 data-tour-id** — 必须先 grep 确认存在,不存在就如实告诉用户
- **不要跳过前置校验** — 没锚点的演示等于空跑,用户体验会崩

## 参考链路

- `prd-api/src/PrdAgent.Api/Controllers/Api/DailyTipsController.cs` 提供 `/api/daily-tips` 下的可见内容、进度与交互记录，不能据此推断存在管理员新建接口。
- `prd-admin/src/services/real/dailyTips.ts` 定义前端读取与回执契约。
- 抽屉与引导参考 `prd-admin/src/components/daily-tips/TipsDrawer.tsx` 和 `SpotlightOverlay.tsx`。
- 锚点规范使用 `data-tour-id`，可对照 `prd-admin/scripts/check-daily-tip-anchors.mjs` 检查。
