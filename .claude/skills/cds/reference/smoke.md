# 分层冒烟测试策略

## 原则

优先直连真实预览入口。容器内观察仅作已授权诊断，不能作为公网验收。

## 三层模型

| 层 | 何时通过才进下一层 | 目的 |
|----|---------------------|------|
| **L1** 根路径 | HTTP 200 | 前端静态资源可访问，CDS 代理正常 |
| **L2** 无认证 API | HTTP 200 + JSON Content-Type + 端点 schema 正确 | 后端进程活着，路由注册完成，且没有被 SPA fallback 假阳性冒充 |
| **L3** 认证 API | HTTP 200 + 数据正确 | `AI_ACCESS_KEY` / impersonate 链路正常 |

CLI 封装：`cdscli smoke <branchId>` 一次性跑完三层。

## 公开入口

按 [preview-url](../../preview-url/SKILL.md) 使用当前宿主实际安装的 `cdscli --human preview-url`。保留全部公开入口。依据项目、服务和路由明确选择本次 `PREVIEW_URL`，不默认取首条，不猜测域名。查询失败时不能继续向未核实的地址发送认证请求。

## L1 — 根路径

```bash
curl -sf "$PREVIEW_URL/" -o /dev/null -w "code=%{http_code}\n"
# 期望: code=200
```

失败 → 代理层或容器未就绪 → `cdscli branch status <id>`。

## L2 — 无认证 API（按栈挑路径）

| 栈 | 常用路径 |
|----|----------|
| .NET | `/api/shortcuts/version-check`, `/healthz` |
| Node Express | `/api/health`, `/health` |
| 通用 | `/robots.txt`（静态兜底）|

```bash
curl -sf "$PREVIEW_URL/api/shortcuts/version-check"
# 期望: {"version":N,...}
```

`cdscli smoke` 会同时校验 `Content-Type: application/json` 和端点最小 schema。
`/api/shortcuts/version-check` 必须包含数值型 `version`；健康端点必须明确返回
`status=healthy|ok|ready|success`，或布尔型 `ok/healthy/success=true`。API 路径
返回 HTTP 200 的 HTML/SPA、非法 JSON 或不匹配的 JSON 结构都判为 L2 失败。
这些路径是候选替代关系：CLI 会保留每次探测结果用于诊断，但任一候选满足对应
契约即可判定 L2 通过；只有全部候选失败时才判定 L2 失败。

## L3 — 认证 API

核实目标身份后，使用受保护的请求头输入注入 MAP 业务凭据及 `MAP_AI_USER`。请求最小范围的只读业务接口，核对响应结构和业务断言。禁止列出用户来选择身份、输出认证值或转发到别的主机。失败按 [auth.md](auth.md) 判断。

## 代码部署验证（L2.5）

当你需要"确认某个具体文件/类在容器里真的是新代码"时，用 `container-exec` grep：

```bash
cdscli branch exec <id> --profile api 'grep -c MyNewFunction /app/src/foo.cs'
# 期望: 数字 > 0
```

## 直连失败时

区分入口、代理、鉴权与应用错误。先查同一请求的脱敏审计和部署状态。容器内正常而公网失败只能缩小排查范围，不能单独证明某家代理造成故障。保留首次失败并在原公开入口复验。未验证的层级明确标为未通过或未测。
