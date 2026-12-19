---
name: add-agent-permission
description: "用于注册新 Agent 或为已有功能新增代码中的权限定义（add permission）。按类别同步内置角色、守卫和菜单，只有新 Agent 默认注册工具箱。普通权限咨询、排查 403 和真实账号授权不触发修改。"
---

# Agent 权限注册

> **版本**：v1.0.0 | **状态**：已落地 | **触发**：注册新 Agent、为已有功能新增权限定义

## 适用范围

- 注册新 Agent 时核对权限分类、内置角色、后端、前端、工具箱、文档及回归。保留施工中标识和正式验收门槛。
- 为已有功能新增单项权限时，按权限类型同步定义、角色和受影响的守卫、菜单、文档。复用已有入口，不重复注册 Agent。
- 查询现有权限或排查无权访问时只诊断。真实账号授权、角色分配或权限提升需独立授权，不由本技能直接执行。

## 执行流程

### Step 1: 读取规则文档

先读取 `doc/rule.platform.agent-permissions.md`，理解权限分类决策树和命名规范。

### Step 2: 判断权限分类

根据决策树判定新功能属于哪个分类：

```
是否调用 LLM/AI? → YES → 有独立页面? → YES → Agent 权限
是否调用 LLM/AI? → NO  → 面向管理员? → YES → 基础设施权限
```

**关键判定依据**：
- 有 LLM 调用 + 独立页面 → `{key}-agent.use`（Agent 权限）
- 有管理/跨用户操作 → 追加 `{key}-agent.manage`
- 纯管理功能 → `{module}.read` / `{module}.write`

### Step 3: 同步受影响的定义和引用

按权限类型核对下列位置。示例为新增 Agent，既有功能逐项确认适用性，避免越权授予。

#### 3.1 后端权限定义
**文件**: `prd-api/src/PrdAgent.Core/Security/AdminPermissionCatalog.cs`

```csharp
// 1. 添加常量
public const string NewAgentUse = "new-agent.use";

// 2. 在 All 列表中注册
new(NewAgentUse, "新 Agent 名称", "功能描述"),
```

#### 3.2 后端内置角色
**文件**: `prd-api/src/PrdAgent.Core/Security/BuiltInSystemRoles.cs`

**规则**：
- Agent `.use` 权限 → 必须添加到 `agent_tester`、`viewer`、`operator`
- Agent `.manage` 权限 → 仅添加到 `operator`
- 基础设施 `.read` → 添加到 `viewer`、`operator`
- 基础设施 `.write` → 仅添加到 `operator`

#### 3.3 后端 Controller
**文件**: 对应的 Controller 文件

```csharp
[AdminController("new-agent", AdminPermissionCatalog.NewAgentUse)]
```

#### 3.4 前端权限菜单映射
**文件**: `prd-admin/src/lib/authzMenuMapping.ts`

```typescript
// menuList 中添加
{
  appKey: 'new-agent',
  label: '新 Agent',
  icon: 'IconName',
  permissions: ['new-agent.use'],
},

// allPermissions 中添加
{ key: 'new-agent.use', label: '新 Agent', description: '功能描述', category: 'use' },
```

#### 3.5 前端路由守卫
**文件**: `prd-admin/src/app/App.tsx`

```tsx
<Route path="new-agent" element={
  <RequirePermission perm="new-agent.use"><NewAgentPage /></RequirePermission>
} />
```

#### 3.6 百宝箱注册（新 Agent 默认必做）
**文件**: `prd-admin/src/stores/toolboxStore.ts`

在 `BUILTIN_TOOLS` 追加条目，参考现有条目（如 `builtin-prd-agent`）格式。**新条目必须带 `wip: true`**，卡片会显示“施工中”徽章。通过 AGENTS.md §8 标准验收后才删除该字段，详见 `.claude/rules/navigation-registry.md`。

### Step 4: 更新规则文档

将新权限登记到 `doc/rule.platform.agent-permissions.md` 的对应表格中。

### Step 5: 验证清单

完成后输出验证清单：

- [ ] `AdminPermissionCatalog.cs` — 常量 + All 列表
- [ ] `BuiltInSystemRoles.cs` — 按 3.2 核对允许与拒绝的角色，不能给只读角色管理权限
- [ ] Controller — `[AdminController]` 属性正确
- [ ] `authzMenuMapping.ts` — menuList + allPermissions
- [ ] `App.tsx` — `RequirePermission` 使用正确权限
- [ ] 新 Agent 已在 `toolboxStore.ts` 的 `BUILTIN_TOOLS` 中注册并标注 `wip: true`
- [ ] 回归授权角色可访问、未授权角色被拒绝、菜单与路由守卫和 API 结果一致
- [ ] `doc/rule.platform.agent-permissions.md` — 已登记

## 禁止事项

- 禁止使用 `access` 作为 Agent 路由的权限检查（太宽松）
- 禁止前端路由权限与后端 Controller 权限不一致
- 禁止新增 Agent 而不更新 `agent_tester` 角色
- 禁止将 AI 应用的权限挂在非 agent 分类下（如 lab、settings）
