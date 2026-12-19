---
name: api-debug
description: "在已明确的业务环境诊断真实 API 状态，交付脱敏断言和原因。普通代码阅读不发请求。触发词：/api-debug、查 API 数据、调试接口。"
---

# API 调试

> **版本**：v1.0.0 | **状态**：已落地 | **触发**：`/api-debug`、"查 API 数据"、"调试接口"

## 目标与边界

在明确的 MAP 环境用最小只读请求核对实际状态、错误和可复现条件。先从 Controller 与权限配置确认路由。只查本次对象，区分诊断、修复与验收。写入、生成内容、付费请求和权限更改需要各自授权。

- 核实本地服务端口或通过 `preview-url` 查询已发布的业务入口。不能用 CDS 控制面地址代替业务目标，不能拼接主机名。
- 在目标业务服务单独核验 `AI_ACCESS_KEY` 与本次获准的真实 `MAP_AI_USER`。受控客户端用 `X-AI-Access-Key` 和 `X-AI-Impersonate` 发送。不要假设控制面接受相同凭据，不猜管理员、不枚举用户寻找可用身份。
- 密钥只由安全存储或当前受保护进程载入。禁止回显、日志记录、硬编码或转送到其他主机。所有请求保留脱敏审计。

## 证据与故障处理

检查状态码、响应类型、`success`、数据范围和业务断言。只报告必要的脱敏字段、关联标识与结论。涉及模型时，按同一请求关联 `requestPurpose`、实际模型、状态、耗时和错误类别。以字段存在性核对输入，避免输出原始请求、模型答案或用户数据。

| 现象 | 下一步 |
|---|---|
| 401 | 区分业务配置缺失、授权失效、用户状态和未知路径。使用 [双层认证说明](../cds/reference/auth.md)。 |
| 403 | 停止受限动作，核对授权范围。不得改用更高权限身份尝试。 |
| 404 | 核对路由、实例版本和实际资源。 |
| 5xx | 按请求关联入口、服务与上游故障。容器内部诊断不证明公网访问成功。 |

## 常用入口索引

以下是定位提示，执行前核对实际接口。列出写接口不代表获准调用。

### User Management
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/users` | List all users |
| GET | `/api/users/{userId}` | Get user details |

### Authentication & Authorization
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/authz/users` | List users with permissions |
| GET | `/api/authz/roles` | List system roles |

### Projects & PRD
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/prd/projects` | List projects |
| GET | `/api/prd/projects/{id}` | Get project details |

### Model Management
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/mds/model-groups` | List all model groups |
| PUT | `/api/mds/model-groups/{id}` | Update model group (e.g., set isDefaultForType) |
| GET | `/api/mds/platforms` | List LLM platforms |
| GET | `/api/mds/models` | List configured models |

### LLM Logs (Critical for debugging)
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/logs/llm?limit=10` | Get recent LLM request logs |

### Visual Agent
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/visual-agent/image-master/workspaces` | List workspaces |
| POST | `/api/visual-agent/image-gen/generate` | Generate image |
| POST | `/api/visual-agent/image-gen/compose` | Multi-image compose |

### System
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/init/status` | Get system initialization status |
