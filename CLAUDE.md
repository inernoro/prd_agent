@AGENTS.md

## Claude Code 专属

- 共用规则仅写入根 `AGENTS.md`。`.claude/rules/` 的文件范围用 `paths:`，每条模式都要命中现有文件。跨目录底线常驻，专项规则同时在任务入口注明。条目和数量以当前检出为准。
- 宿主从 `.claude/skills/` 注入名称与描述。项目技能按根规则读取，不另维护清单。
- 导入、规则路径与条款用 `python3 scripts/tests/test_claude_memory_contract.py` 校验。
