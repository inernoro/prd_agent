# 在没有可达 Apollo 的预览中声明依赖

先运行 `cdscli.py scan --signals-only`。根据启动代码、实际配置加载顺序、镜像启动日志或隔离运行观测，确定配置源、消费点、命名空间、键名、默认集群和健康路径。已有 compose 也要核对。只报告键名和证据，不展示变量值、路径令牌、凭据或完整 YAML。先验证镜像读取与提交，再区分配置发现、读取、Redis 连接和应用就绪。拿不到源码时，可在获准读取的镜像应用目录内扫描 .NET 的 `*.deps.json` 和 `appsettings*.json`，只将依赖包视为线索。用隔离冷启动确认实际读取的键，注明依据和未覆盖的业务依赖。

## 适用条件

- 已授权的独立预览项目，当前只有一个可信非默认分支，使用本地执行器。基础设施在项目内共享，CDS 会向同项目服务派发连接变量，能读分支配置的成员也能访问配置服务。严格隔离的不同租户或分支不可共用这个项目。不能用于正式发布。
- 应用使用 Apollo 默认集群、.NET 的 MetaServer 覆盖、StackExchange.Redis 和 MDB.Log 控制台日志。兼容层只提供服务发现、两个已声明配置键、只读配置获取和无变化的通知轮询。没有管理后台、写入、热更新、生产数据或上游转发。不同客户端、签名、集群或更多业务依赖需要单独验证，不能凭健康页宣称业务已接通。
- 优先使用已获授权且可达的真实测试配置。若需独立预览，先说明使用空 Redis、持久卷、日志和共享边界，并确认写入范围。仅持仓库权限时，先按项目申请流程提交脱敏声明，由授权操作者应用。

## 声明与执行

按实际读取结果填写以下九项，禁止把任意密码、连接串、命令或入口地址放入声明。示例字段需替换成目标项目的真实标识。

```json
{
  "project": "demo",
  "branchId": "demo-feature-preview",
  "profile": "api",
  "commit": "0123456789abcdef0123456789abcdef01234567",
  "appId": "demo",
  "cacheNamespace": "Infrastructure.UCC",
  "cacheKey": "RedisConnStr",
  "logNamespace": "application",
  "logKey": "demo_core_log_config"
}
```

使用工作区技能包中的 CLI。先核对 CDS_HOST、项目、预览分支、完整 SHA 和身份。私有状态目录为仓库外当前操作者独占的持久目录，权限 0700，不能提交或随报告上传。

```bash
python3 "$CDS_CLI/preview_apollo.py" "$SPEC"
python3 "$CDS_CLI/preview_apollo.py" "$SPEC" --apply-trusted-preview "$STATE_DIR"
python3 "$CDS_CLI/cdscli.py" branch deploy "$BRANCH_ID" --commit "$COMMIT"
```

第一步只读。第二步单独创建 Redis 新卷和只读配置服务，不创建站点路由，验证 Redis 认证及 PING，合并分支依赖和两种 MetaServer 键并回读。成功才执行第三步。中断后核对控制台状态，在同一私有目录重跑第二步。不得删除卷、接管同名服务或将核验失败解释为镜像未拉取。部署回执未知时先查原部署，禁止盲目重发。

按 `cds-deploy-pipeline` 核对镜像校验、依赖健康、应用完整就绪探针、运行提交和部署回执。再用 `preview-url` 获取真实入口，在浏览器检查健康页及实际页面请求。只记录状态、耗时和提交。回退时先读最新覆盖，按私有回执的 before 恢复两个 MetaServer 相关键及原有依赖，保留并发新增的其他设置，重新部署并验证。确认没有消费者后按授权停用这两项专用服务，保留卷和回执。项目转为共享或正式用途前完成上述清理。
