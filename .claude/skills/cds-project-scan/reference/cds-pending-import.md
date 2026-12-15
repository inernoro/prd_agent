# 提交项目级 Compose 审批

仅在已授权修改项目级配置且确实需要导入时执行。预览分支覆盖单独处理，避免把临时依赖写入整个项目。

## 提交前

1. 按 `cds` 的接入流程核对主机、凭据所属项目与仓库绑定，复用自检通过的工作区授权。缺少权限时使用页面审批，不索要、导出或复制系统密钥。
2. 运行 `cdscli scan --signals-only`，结合启动源码和原有契约核对依赖。确认仓库根目录的 `cds-compose.yml` 是准备提交的版本。已有契约时不加 `--force-rescan`。
3. 执行 `cdscli verify <repo-root>`。检查凭据是否已改为受保护的配置引用，只向用户展示服务、作用域和配置键的脱敏差异。不要打印原始 YAML、请求头或完整错误正文。

## 提交与核对回执

在仓库根目录运行以下命令。项目 ID 从 CDS 绑定结果获取，审批单 ID 从首次提交的回执获取。

```sh
cdscli scan --apply-to-cds <projectId>
cdscli import-wait <importId>
```

第一条命令通过 `POST /api/projects/{projectId}/pending-import` 提交含 `agentName`、`purpose`、`composeYaml` 的 JSON。保留 `data.importId` 和 `data.approveUrl`。操作者可从 CDS 的「Agent 导入」徽章或回执链接审阅和决定。第二条命令等待审批。中断或超时后先用 `cdscli project-imports --project <projectId> --status all` 复核原单，避免重复提交。

审批通过后核对配置是否已应用，再按部署技能固定提交验收健康检查、真实依赖访问和公开预览版本。被拒绝或应用失败时记录脱敏原因，修正后按原权限范围处理。

## 失败诊断

| HTTP 状态 | 下一步 |
|---|---|
| 400 或 413 | 检查契约、校验提示和内容大小 |
| 401 或 403 | 重新核对主机与项目授权，必要时走页面批准 |
| 404 | 复核目标项目、访问范围和实例是否支持导入 |
| 409 | 核对项目仓库和克隆状态，等待就绪 |
| 5xx 或超时 | 先复核是否已受理，再按请求时间和审批单核对 CDS 事件 |
