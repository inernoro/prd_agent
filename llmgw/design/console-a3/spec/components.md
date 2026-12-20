## LLMGW 网关核心组件清单

| 场景职责 | 标准组件 | 源码归属与硬约束 |
|---|---|---|
| 6 组可折叠控制台外壳 | `ConsoleLayout` | `src/components/ConsoleLayout.tsx` · 含租户栏、SSO 跳转与 `<=860px` inert 抽屉 |
| 贴边全宽请求遥测日志表 | `LogsTable` | 零外阴影、行高 36px、`tabular-nums` 数字列、点行滑出右侧抽屉 |
| 右侧调用链与脱敏报文抽屉 | `GenerationDetailsDrawer` | 四段展示：多跳时间轴、请求摘要、脱敏上游返回体、Token 计费明细 |
| 调用链多跳追踪步骤条 | `CallTraceFlow` | 还原网关鉴权 -> 主池 429/超时 -> 备池 200 回包的逐跳耗时 |
| 写会话防重动作按钮 | `GatewayButton` + `useMutationOutcome` | 全屏唯一星云紫主按钮；写超时锁死防重，吊销/熔断必弹影响确认框 |
| 单次明文密钥签发弹窗 | `ApiKeyRevealDialog` | 创建成功当刻单次复制明文，关闭后全站仅露 `sk-gw...xxxx` 掩码 |
| 上游供应商渠道健康卡 | `ProviderChannelCard` | 展示主备权重、近 5 分钟成功率、P95 首字延迟 TTFT 与半开探针态 |
| 路由异常下一步自救卡 | `RoutingAlertActionCard` | 429 激增或配额临近阈值时给出唯一提权分流或扩容动作 |
| 在线流式快测与连通探针 | `ConnectivityTester` | 实时回显 SSE 流式正文、TTFT 首字毫秒与实际命中渠道节点 |
| 遥测时间窗与筛选胶囊条 | `LogsFilterToolbar` + `TimeWindowSegmented` | `15m / 24h / 7d` 零闪烁切换，非默认过滤必出可一键清除胶囊 |