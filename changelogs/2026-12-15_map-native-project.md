| feat | prd-admin | 项目对话支持选择 Codex 和 Claude、核对改动与预览。获得部署授权的专用项目可保留未提交草稿并回收容器 |
| fix | prd-admin | 手机首页与百宝箱直达快速创作和网页托管，修复从筛选栏起滑时列表不动、预览浮条遮挡卡片导致连续滑动卡住的问题 |
| feat | prd-api | 专用项目按消息和工作区核对原生执行结果，回收时验证工作卷、草稿和容器身份 |
| feat | claude-sdk-sidecar | 在受限工作区接入官方 Codex App Server 与 Claude Agent SDK，共用草稿编辑与审批边界 |
| fix | llmgw | 项目授权的 Codex 请求保留分段工具调用与多轮工具结果，并区分上游计费拒绝、密钥额度上限与项目授权用尽 |
| fix | prd-admin | 原生工具失败后保留草稿和重选入口，手机首页和托管页面给预览浮条留出操作空间 |
| fix | prd-api | 专用项目发消息前核对原会话，仅在确认会话失效时恢复，送达结果不明时不重复执行 |
| fix | prd-admin, prd-api, claude-sdk-sidecar | 分支更新后可在查看改动时同步，保留未提交的草稿。同一文件有冲突时停止，更新后须重新核对 |
