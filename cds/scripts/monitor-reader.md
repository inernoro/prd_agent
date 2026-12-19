# CDS 测试监控的独立读取

用户继续访问原来的 `/status` 和 `/status?resultEvent=…`。CDS 可用时由原页面处理。原站返回 502、503 或 504 时，稳定入口把这两个地址交给只读页面。已打开的页面在下一次摘要读取失败、且确认替代页面可用后自动切换。CDS 恢复后点「刷新」返回原页面。监控管理、写操作、首次登录和服务检查报告仍依赖 CDS。

## 在隔离环境部署

1. 需要 Node.js 20 或以上版本。在已安装依赖的 CDS 开发目录运行 `pnpm build:monitor-kit /独立目录/新版本`。目标的父目录要存在，版本目录要全新。发布时将生成的目录整体移到 CDS 和 MAP 发布目录之外，运行时无需安装依赖。
2. 单独准备三个受限目录。采集进程读写工作目录，其中 `sources.json` 为经确认的测试来源，`checkpoint.json` 仅由采集进程持有。CDS 和读取进程只读工作目录里的 `view/`。另一个授权目录只允许 CDS 写入，读取进程只读。所有目录均不得放进静态文件服务。
3. 在原测试实例配置 `CDS_PREVIEW_INSTANCE=1`、`CDS_MONITOR_VIEW_DIR`、`CDS_MONITOR_ACCESS_DIR`、`CDS_MONITOR_READER_INSTANCE`。后两项为独立授权目录和部署实例标识。仅对启用了系统账号登录的隔离预览站生效。CDS 需要包含本次读取授权代码。
4. 使用独立进程管理器启动 `node monitor-runtime.mjs`，环境只需 `CDS_MONITOR_RUNTIME_DIR` 指向工作目录。默认只记录，不继承 CDS 或 MAP 的通知配置。不要同时启动两个写入同一工作目录的采集进程。
5. 单独启动 `node monitor-reader.mjs`，使用第 3 步的四项配置和 `CDS_MONITOR_READER_PORT`。监听地址为本机回环地址，端口范围为 1024 至 65535。保留两个进程及它们的版本目录，分别管理启停和回退。
6. 将同包的 Nginx 片段纳入独立于 CDS 进程的测试入口。在 http 层将 `cds_preview`、`cds_reader` 分别指向原 CDS 与只读进程。保留原有登录、访问限制、Host、HTTPS 和其余路由。检查同名 location 冲突，先通过 `nginx -t` 再在测试站启用。不要暴露读取端口或私有文件。

## 短时授权

由测试授权维护方原子更新授权目录下的 `policy.json`。字段包括 `instance`（与部署实例标识一致）、`origin`（精确 HTTPS 源，本机回环允许 HTTP）、`projectId`、`projectName`、`environment`（仅 staging 或 preview）、`generation`（唯一授权版本）、`validUntil`（Unix 毫秒）。授权有效期必须在未来 15 分钟以内。仅在核对当前权限后续期，变更或撤权时更换版本且不重复使用。没有接通授权维护时，策略过期后自动关闭读取。

CDS 核对预览系统管理员身份后，为浏览器签发最多 6 分钟的独立只读授权。读进程不会续权。未获授权、授权过期或项目不一致时隐藏业务内容，保留通知地址。切走页面清除显示，返回时重新读取。只读页每 4 秒核对一次权限与结果。需要紧急关闭时移除策略并撤下独立路由。禁止把本机验证配置和测试接收端直接迁到正式环境。

## 查询测试通知回执

只有启用独立测试通道并匹配项目时才发送。采集进程在私有工作目录的 `bark-deliveries.json` 保留最近 500 次投递，按 `receiptId` 与 `checkpoint.json` 的回执关联。部署时可将独立包对应的完整提交号写入 `CDS_COMMIT_SHA`。重启后继续轮换记录，禁止将此文件放入 `view/`。

按事件查询可执行 `jq --arg id "$EVENT_ID" '.[] | select(.receiptId == $id)' "$CDS_MONITOR_RUNTIME_DIR/bark-deliveries.json"`。先看调用阶段和是否收到响应，再核对 HTTP 状态、通道业务码及本地判定。最多读取 16 KiB，超限记录前缀摘要。自由文本、设备密钥、请求路径与原始正文不落盘。通道接受只证明请求获接收。日志出现 `delivery-evidence-missing` 时，检查工作目录的权限、空间和记录文件，保留原文件，避免重复发送。

## 复验与回退

从监控总览进入原事件，停止隔离 CDS，刷新原通知。核对累计影响、最后记录、原线路连续两次成功后的恢复，以及新事件的独立统计。停止模拟来源时应显示采集中断。撤销授权后，原页面应隐藏私有内容。重启 CDS，点刷新，核对地址和回执数量。回退时恢复原入口配置，关闭读取进程并撤销策略。保留采集状态以防重复提醒。

## MAP 预览项目

在独立预览实例配置一次性生成的专用只读凭据 `MAP_MONITOR_PREVIEW_TOKEN`，要求 32 至 256 位 URL 安全字符。实例需具备项目、分支与版本信息。在采集器的 `sources.json` 登记实际项目、环境 `preview`、类型 `results` 和该实例 HTTPS 地址下的 `/api/healthz/delivery`。采集器只向唯一匹配的来源附加凭据。把完全相同的地址、项目和凭据分别注入 `CDS_MONITOR_PREVIEW_URL`、`CDS_MONITOR_PREVIEW_PROJECT` 和 `CDS_MONITOR_PREVIEW_TOKEN`。凭据只交给 MAP 与采集服务，不提供给只读页面。移除两端这组配置并重启即可关闭。

文生图和文章配图分别声明为 `visual-image.text2img`、`literary-image.text2img`。将要重点关注的标识加入来源的 `keyTasks`。首轮核对最后五分钟的已结束任务与监控记录，空窗口应显示等待结果。两笔成功只能证明业务恢复，无法证明具体上游线路已恢复。

临时联测同时为 MAP 配置 `MAP_MONITOR_PREVIEW_UNTIL`，使用绝对的 Unix 毫秒到期时间。到期后即使进程没有重启，原令牌也无法读取。格式不合法时不开启接口。未设置时按持续采集处理。联测结束移除相应配置，核对原令牌失效。仅清除配置不能证明运行中的服务已经更新。

采集进程通过代理访问测试站时，确认 Node.js 进程实际使用了预定的代理与受信任的根证书。先用匿名读取确认已到达接口，再核对授权读取和发现的任务。空窗口表示目前没有完成记录。
