# LLM Gateway 开发规则

本目录继承仓库根 `AGENTS.md` 的全部规则。

## 模块与校验

| 模块 | 路径 | 必跑校验 |
|---|---|---|
| 控制台 API | `llmgw/console-api` | `dotnet build llmgw/console-api/prd-llmgw.csproj --no-restore` |
| Web 控制台 | `llmgw/web` | `pnpm --dir llmgw/web build` |
| Serving host | `llmgw/serving` | `dotnet build llmgw/serving/PrdAgent.LlmGateway.csproj --no-restore` |
| Gateway 回归 | `prd-api/tests` | `dotnet test prd-api/PrdAgent.sln --no-build --filter "Category!=Integration&Category!=Manual"` |

## 设计标准

- `llmgw/web` 控制台唯一视觉与交互标准为 [.design/llmgw-console/rules.md](../.design/llmgw-console/rules.md)（A3 安静精密风格，对应 CDS 框架 `FW-LLMGW`）。
- 新页面或改版前先读该规范；草稿预演通过 `cdscli design draft template --framework FW-LLMGW` 生成 1:1 正式壳体脚手架，并用 `validate --framework FW-LLMGW --strict` 校验。

## 不变量

- 调用日志使用厂商官方型号，计费和路由依据独立留存。变更适配器、日志或费用投影须遵守[模型标识与计费分离](../.claude/rules/llm-gateway.md#模型标识与计费分离)并回归新旧凭证。
- 不得通过目录迁移重命名 HTTP 路径、Mongo 集合、环境变量、镜像或容器。
- `llmgw/serving` 只负责 host 装配与 HTTP 端点，核心实现仍由明确的 ProjectReference 复用。
- Web 包管理器只允许 pnpm。
