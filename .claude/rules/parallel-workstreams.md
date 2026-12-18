---
paths:
  - "doc/plan.*.md"
  - ".claude/skills/{cds-plan,work-budget,scope-check,conflict-resolution}/SKILL.md"
---

# 大型工程的并行协作

**一句话**：弱耦合工作默认并行，隔离写入，每条轨道独立取证，合流前回归。
**什么时候撞上**：规划或执行可拆为两条以上独立轨道的大型工程。

文件归属基本不重叠、无先后依赖、各自可验收时并行。依赖同一接口、数据结构或核心文件时按依赖串行，在六列看板标明原因和先后关系。

以下场景优先落实并行。两条及以上弱耦合轨道且预计总工期 ≥ 2 天，用户明确要求加快或并线，或一条被外部依赖阻塞而有其他可执行轨道。遵守现有权限、环境能力与预算，协作规则本身不授予额外操作权限。

- 并行写入分别使用独立 Git worktree 与分支。按 `scope-check` 和 `cross-project-isolation.md` 声明各自负责文件和共享文件，协调共享写入，不能隔离时避免并发写同一工作区。
- 按 `living-status-board.md` 一轨一行记录依赖、阻塞、下一步与证据。遵守 `blocked-state-circuit-breaker.md`，切换到可独立验证的工作。
- 每条轨道独立验收，有 UI 时按 `real-visual-acceptance.md` 取证。合流前用 `/resolve` 预合并并做全量回归，遵守根规则 §5 的测试过滤、费用和合并权限。
