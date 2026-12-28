<!--
PR 标准格式（本系统所有 PR 的 SSOT）。任何人 / 任何 Agent 新建 PR 都按本模板填写。
GitHub 网页或 `gh pr create` 新建 PR 时会自动用本文件预填描述框。
规则见 AGENTS.md §5.4 和 §0。禁止 emoji。正文须有摘要、分组差异、测试、风险与已知边界。
无适用内容的必填段落写“无”。按需要补充细节与截图，不能只列标题或一行差异。
提交类型可用 feat/fix/perf/refactor/docs/chore/test/ci/security/ops/style/polish/rule/merge/revert/build/release。
提交前删除本段注释与用不到的占位行。
-->

## 摘要
<!-- 1-3 句：本 PR 解决什么问题、用什么方案。 -->


<!-- 重要取舍写明沿用、新增或取代、理由与重议条件，引用真实 ADR/PDR 或 CDS 提案链接。
     已核实 CDS 编号时单独写一行 ADR: 后接真实编号。普通变更删除本段，无需建决策或本地碎片。 -->

## 改动 diff
<!-- 按实际模块分组，例如 prd-api、prd-admin、llmgw、CDS、文档。
     每条「文件或模块：一句话变更说明」。禁止只写一行。 -->
- `路径或模块`：变更说明


## 测试
<!-- 勾选实际跑过的；无关项删除。需人工验收时贴预览地址（走 `python3 .claude/skills/cds/cli/cdscli.py --human preview-url`，禁手拼）。 -->
- [ ] 后端本地 `dotnet build --no-restore` 零错误，已处理本次新增 CS 告警
- [ ] Branch Image 对应组件已构建并核对提交。CDS 部署结果单列
- [ ] 同一 SHA 的 `Server Solution Build` 已通过分支解决方案编译
- [ ] 涉及后端的 main 提交已核对同一 SHA 的 `Server Build & Test (execution)`，解决方案编译与常规 xUnit 通过（`Category!=Integration&Category!=Manual`）
- [ ] Integration / Manual 已核对依赖与费用，仅按 `FullyQualifiedName` 点名验证受影响用例
- [ ] 前端 `pnpm tsc --noEmit` 与 `pnpm lint` 零新增告警，改 CSS 时 `pnpm build` 通过
- [ ] 相关模块测试已执行，列明实际命令与范围。仅回显的检查标为未执行
- [ ] 通过实际预览域名按真人路径验收，附入口与证据
<!-- 未执行、跳过或待定的相关检查保留未勾选并说明原因，只有同一提交的实际通过项才打勾。 -->


## 风险与已知边界
<!-- 数据破坏性 / Breaking Change / 迁移注意 / 已知限制 / 回滚方案。无则写「无」。 -->
- 无


## 后续事项
<!-- 本 PR 未做、留待后续的项（带优先级）。无则删除本段。 -->
