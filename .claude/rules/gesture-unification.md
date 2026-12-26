---
paths:
  - "prd-admin/src/**/*{Canvas,Flow,Topology,Graph,Whiteboard}*.tsx"
  - "prd-admin/src/{pages,components}/{visual-agent,workflow-agent,visual-creation}/**/*.tsx"
  - "cds/web/src/**/*{Canvas,Flow,Topology,Graph}*.tsx"
---

# 画布手势统一原则（Gesture Unification）

**一句话**：所有能平移缩放的 2D 画布共用一套手势：两指拖动平移、捏合或 Ctrl 加滚轮缩放、双击不缩放。
**什么时候撞上**：新建或改动任何画布（ReactFlow、自定义 DOM canvas、Konva 等）。

> 所有可平移/缩放的 2D 画布（视觉创作、涌现探索器、工作流画布、图像编辑、任何未来的 2D 编辑器）必须遵守同一套手势约定。禁止每个模块各搞各的。

---

## 一、统一手势语义（Apple 触控板优先）

| 手势 | 行为 | 实现要点 |
|------|------|---------|
| **两指拖动**（trackpad two-finger drag） | **平移**画布 | 吞掉原生 wheel 事件，用 `deltaX/deltaY` 直接调整 camera |
| **双指捏合**（pinch） | **缩放**画布 | macOS Chrome/Edge 上 pinch = `wheel` 事件 + `ctrlKey = true`（浏览器合成行为，非真实按键） |
| **⌘ / Ctrl + 滚轮** | **缩放**画布 | 用 `ctrlKey \|\| metaKey` 统一判定 |
| **单指点击空白 + 拖动** | **平移**画布（hand tool 行为） | pointer events + `setPointerCapture` |
| **Space + 拖动** | 临时进入 hand tool 平移 | 键盘按下切状态 |
| **单指点击节点/元素** | 选中 / 激活 | 正常 click 事件 |
| **双击空白** | 不触发缩放 | 显式禁用 `zoomOnDoubleClick`，避免"不小心双击就放大" |

**禁止**：把两指拖动映射为"滚动页面"或"缩放"，也禁止用单指拖动画布元素的同时不支持平移。

---

## 二、参考实现（两套标准）

### 标准 A：自定义 DOM 画布

**参考**：`prd-admin/src/pages/ai-chat/AdvancedVisualAgentTab.tsx`（视觉创作）

```ts
el.addEventListener('wheel', (ev) => {
  if (ev.ctrlKey || ev.metaKey) {
    // pinch / ⌘+滚轮 = 缩放
    ev.preventDefault();
    zoomAt(ev.clientX, ev.clientY, clampZoom(zoomRef.current * zoomFactorFromDeltaY(ev.deltaY)));
    return;
  }
  // 两指拖动 = 平移
  ev.preventDefault();
  const cam = cameraRef.current;
  setViewport(zoomRef.current, { x: cam.x - ev.deltaX, y: cam.y - ev.deltaY });
}, { passive: false });
```

关键点：
- `{ passive: false }` 让 `preventDefault()` 生效，阻止默认浏览器滚动
- 缩放曲线：`exp(-deltaY * 0.003)`（macOS trackpad 柔和的缩放感）
- 高频交互走 ref + 直接 DOM transform，不 setState（否则"不跟手"）

### 标准 B：ReactFlow 画布

**参考**：`prd-admin/src/pages/emergence/workbench/DirectionMap.tsx`（涌现探索）

```tsx
<ReactFlow
  panOnScroll                                 // 两指拖动 / 滚轮 = 平移
  panOnScrollSpeed={0.8}
  panOnDrag                                   // 单指拖动空白 = 平移
  zoomOnScroll={false}                        // 禁止无修饰键滚轮缩放
  zoomOnPinch                                 // 双指捏合 = 缩放
  zoomOnDoubleClick={false}                   // 禁止双击缩放
  zoomActivationKeyCode={['Meta', 'Control']} // ⌘/Ctrl+滚轮 = 缩放
  panActivationKeyCode="Space"                // Space + 拖动 = 平移
  selectionOnDrag={false}                     // 单指拖动不走框选
/>
```

---

## 三、强制规则（新画布必须过这个 checklist）

新增任何 2D 画布时，逐条核对：

- [ ] 两指拖动可以平移画布（不应触发页面滚动）
- [ ] 双指捏合可以缩放画布
- [ ] ⌘ / Ctrl + 滚轮可以缩放画布
- [ ] 双击空白**不**触发缩放
- [ ] 单指点击空白 + 拖动可以平移（hand tool 等价）
- [ ] Space + 拖动临时进入平移
- [ ] 有 mini-map / 缩放控件时，按钮 zoom-in/zoom-out 与手势一致（不要一个用乘法一个用加法）
- [ ] 缩放范围 `[0.05, 3]` 与其他画布一致，缩放动画曲线走同一个函数
- [ ] 代码注释引用 `.claude/rules/gesture-unification.md`，方便后来人对齐

---

## 四、为什么必须统一

1. **用户是同一个人**：用户在视觉创作学会了两指拖动 = 平移，进到涌现探索器时默认尝试同样手势。如果涌现里变成缩放或滚动页面，体验立刻割裂。
2. **Apple 用户占比高**：团队和客户大量使用 MacBook 触控板。trackpad 的两指拖动是肌肉记忆级别的交互，默认就应该是平移画布。
3. **减少文档负担**：一套手势文档覆盖所有画布，不用在每个页面再教用户一遍怎么操作。

---

## 五、反面案例

| 错误做法 | 问题 |
|---------|------|
| ReactFlow 默认配置（单指拖动节点 + 滚轮缩放） | 两指拖动变成滚动页面，用户以为画布"卡住不动" |
| 自定义画布：两指拖动映射为滚动容器 | 画布只能通过按钮平移，苹果用户骂街 |
| 不同画布有不同的缩放范围/曲线 | 用户在 A 画布缩到头，到 B 画布发现还能继续缩，产生困惑 |
| 双击空白触发缩放 | 用户想取消选中却意外放大 |
| 只支持滚轮缩放，不支持 ⌘ + 滚轮 | Windows 用户习惯 ⌘ 映射到 Ctrl，需要双支持 |

---

## 六、与其他原则的关系

- `frontend-architecture.md`：SSOT + 组件复用 —— 手势逻辑也是一种 SSOT，应提取到共享 hook（如未来的 `useCanvasGesture`）
- `zero-friction-input.md`：用户不应为了"学怎么用画布"发呆——统一手势意味着学一次用一辈子
- `guided-exploration.md`：陌生页面 3 秒内知道做什么 —— 统一手势让用户不需要在每个新画布重新试错

---

## 七、未来扩展

当团队新建 3+ 画布后，考虑抽取：

- `hooks/useCanvasGesture.ts`：把 wheel/pointer/key 监听封装为 React hook
- `components/canvas/CanvasControls.tsx`：统一的缩放控件/mini-map 样式
- 任何新画布直接引用这两个组件，不再重复造轮子

在抽取前，新画布必须引用本规则并复制标准 A 或标准 B 的配置。

---

## 八、2D 无限画布持久化、视口防迷失与越界自愈铁律

借鉴 Claude Canvas、Figma Tidy Up 与 tldraw 的生产规则，以及 CDS 设计草稿画布（`cds/src/shared/design-board.ts`、`DesignBoardCanvas.tsx`、`DesignWorkspacePage.tsx`）的线上血泪复盘，任何带节点坐标保存、本地镜头缓存和自动排布的 2D 无限画布**必须**同时守住以下 6 条契约：

1. **大文档分层增量保存 + 卸载 `keepalive` 幂等兜底**：
   - 节点正文（如单帧 `400 KB` HTML）与轻量几何坐标（`x / y / width / height / defaultLayout`）必须分离传输：前端按 `${sheetId}:${frameId}` 严格记录服务端已同步指纹（**严禁跨纸张共用 `any:${frameId}` 键**，防止同名节点在不同纸张误匹配导致编辑静默回滚），保存坐标或排布时自动剥离未变的大体积正文，将兆级请求压到 `< 5 KB`；
   - 拖拽松手（`pointerup`）与点击排布预设应 **`0ms` 即时提交**，禁止长防抖导致用户立刻按刷新丢盘；
   - 监听 `beforeunload` 与 `pagehide`，对尚未落盘的轻量草稿按 **真实 UTF-8 字节长度（`new TextEncoder().encode(body).byteLength <= 60_000`）** 触发 `fetch(..., { keepalive: true })`——禁止用 UTF-16 `string.length` 估算（中文超 64 KiB 上限会被静默拒绝）；且普通在途请求与 `keepalive` 兜底必须复用同一个 `requestId` 幂等键，避免并发到达产生 `409` 冲突；仅当未保存新内容超 60 KiB 时才触发浏览器原生离开确认框。
2. **人类手工摆位服务端持久化锁定（`manualPos: true`）**：
   - 人类拖拽或缩放节点松手时，必须把 `manualPos: true` 持久化到服务端（**严禁只存 React 内存态**，否则刷新后自动行距整理会把人类坐标悄悄推偏）；
   - 自动行距安全间距检查、外部智能体增量更新正文（含省略 `x/y` 或原样回传旧 `x/y`）及历史自由画板删帧均须严格保护人类锁定坐标；
   - 仅当用户主动点击格式化预设（`2x2` / `4x4` / `适屏` / `单行`）时显式传 `manualPos: false`（并在服务端清除锁），恢复为受控结构化布局。
3. **相机可见性门禁与平移边界代数统一（物理杜绝全黑空屏）**：
   - 相机可见性判定（`evaluateBoardCameraVisibility`）与平移边界钳位（`clampBoardCameraToContent`）**必须共用同一套安全视口盒与最小交叠判据**（底部安全区严格扣足固定工具栏高度 `min(72, stageH * 0.45)`，保证矮视口不躲进底栏背后）；
   - 平移钳位必须向**全部可见节点（含可见便签）各自的有效相机矩形集合做最近欧氏投影**，**严禁用联合总包围盒（Union AABB）**——当人类把单张画框拖到右远端形成 L 形离散分布时，Union AABB 的空白角仍会让全部节点滑出屏幕变成全黑；
   - 刷新恢复 `localStorage` 镜头前先过可见性门禁：至少可见 1 项（即便在初始屏幕外 `x = 7809`）则 100% 原位恢复；`0` 项可见则立即丢弃盲镜头并 `fitAll` 居中，且 `0` 项可见的镜头严禁写回 `localStorage`。
4. **结构化排布预设与逐帧混排行带推算**：
   - 为人类和智能体提供确定性排布预设（如 `compare-2` `2x2` 对比、`grid-4` `4x4` 全览、`autofit` 限列适屏、`row` 单行不折行），智能体漏传坐标或全传 `(0,0)` 重叠坐标时后端自动归一化；
   - 逐帧追加未定位画框时，必须按既有节点的视觉行带（`y` 相差 `<= 80px` 归同行）逐行累加实际行高，**严禁用 `max(allHeights) * row`**，防止桌面宽屏（`1440x900`）与手机超长屏（`375x2300`）混排时同行产生阶梯错位；`row` 单行模式追加超 6 帧时仍严格续接在单行右侧末尾。
5. **纯便签/空帧画板与移动端便签一视同仁**：
   - `hasContent` 判据必须同步覆盖可见便签（含移动端始终可见的便签），空帧纯便签场景的阅读视角必须回退 `fitAll`，禁止对空帧切片求 `Math.min/Math.max` 产出 `NaN` 相机变换。
6. **高频快捷键与防误选细节**：
   - 统一提供 `Shift+1`（适应全部画面）、`Shift+2`（聚焦选中或阅读视角）、双击节点标题聚焦/还原；
   - 拖拽平移画布时严格抑制文本选区（避免页面变蓝闪烁）并在松手前保护拖动状态不被惯性回弹吞没。

