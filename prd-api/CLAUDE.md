# prd-api · .NET 8 后端（C# 12）

## 构建和测试

从 `prd-api/` 执行。首次构建或依赖变化时先 `dotnet restore`。修改 C# 后核实 SDK，执行 `dotnet build --no-restore`。以原命令退出码判断成败，记录后再摘录日志。修复编译错误及本次新增的 `warning CS*`。

- 常规测试用 `dotnet test PrdAgent.sln --filter "Category!=Integration&Category!=Manual"`。
- Integration 和 Manual 仅在确认外部依赖、身份、费用与授权后，用 `FullyQualifiedName=完整测试名` 精确点选受影响的用例。不得无过滤跑全套。
- 核对同一提交的 CI 作业。分支 `Server Solution Build` 验证 sln 编译，受影响的 main 提交由 `Server Build & Test (execution)` 验证解决方案和常规 xUnit。API 镜像成功只覆盖 API 项目的编译。`PrdAgent.Tests` 不引用 API 项目，测试 API 源文件时核对 csproj 的链接编译项。
- 本地调试入口是 `dotnet watch run --project src/PrdAgent.Api`（5000）。容器构建入口是 `../scripts/build-server-docker.sh`。只在相应任务中启动。

## 实体与身份

新 Mongo 实体先读现有 Model（如 `DefectReport.cs`）：Id 用 `Guid.NewGuid().ToString("N")`，不加 `[BsonId]` / `[BsonRepresentation]`；Controller 用户 ID 用 `this.GetRequiredUserId()`。
