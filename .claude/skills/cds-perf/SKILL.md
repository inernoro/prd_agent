---
name: cds-perf
description: CDS 性能（持续优化）。用户说「/cds-perf」「给 xx 项目铺开性能」「采集接口耗时上传到 CDS」「让 CDS 复测性能」「登记这次优化」「这次优化有没有变快」时使用。智能体按代码整理接口清单、本地采样后上传为自报，再请 CDS 独立复测计入达标率；优化先登记再复测，由 CDS 自动判定是否有效；分类争议与持续监控开关交给项目成员。只查看达标情况时只读。
---

# CDS 性能

CDS「持续优化 → 项目性能」按部门速度标准 v1.2 衡量每个接口。智能体负责把接口找全、写清代码位置、给出自测数据；**是否达标只认 CDS 自己的复测**。

| 等级 | 来源 | 计入达标率 |
|---|---|---|
| L1 智能体自报 | 本技能 `upload` | 否，只作参考 |
| L2 独立复测 | CDS 向功能分支预览请求 | 是 |
| L3 发布后验证 | CDS 向默认分支复测 | 是 |
| L4 持续监控 | 项目成员开启后，CDS 按间隔自动复测默认分支 | 是 |

接口由 CDS 发请求计时；页面（`PAGE`）由 CDS 用无头浏览器打开，按最大内容绘制计时，这台 CDS 没有浏览器时会标明「需浏览器实测」并跳过。

九类标准（P75）：登录 1.5 s、页面显示 2.5 s、列表加载 500 ms、详情查询 300 ms、搜索 800 ms、交互提交 400 ms、即时下载 5 s、后台导出 60 s、流式生成首字 1.5 s。分类由结构化特征判定（`traits`），不靠描述文字。

## 步骤

脚本：`python3 <技能根>/cds-perf/scripts/cds_perf.py <命令>`，凭据沿用同包 `cdscli`（`CDS_HOST` + 项目级 Agent Key 或工作区凭据），不打印密钥。

1. **整理清单**：读路由、控制器和前端调用，写 `perf-manifest.json`：
   ```json
   {"label": "首轮铺开", "branch": "<当前分支>", "commitSha": "<提交>",
    "measurements": [
      {"method": "GET", "path": "/api/orders/:id", "samplePath": "/api/orders/1024",
       "traits": ["single"], "code": {"route": "OrdersController.Get", "data": "orders 集合按 _id"}},
      {"method": "POST", "path": "/api/orders", "samples": [180, 210, 260]}]}
   ```
   - `traits` 取值：`auth` `stream` `attachment` `async-job` `collection` `single` `keyword`。按真实响应选，GET 至少给出 `collection`、`single` 或 `keyword` 之一。
   - 带参数的 GET 必须给 `samplePath`（真实可请求的路径），否则 CDS 无法复测。
   - 非 GET 在真实操作中计时后填 `samples`，CDS 不会自动请求有副作用的接口。页面写 `"method": "PAGE"` 和路由路径即可，CDS 用浏览器实测；也可先填 `samples` 作为自报。
   - 你认为规则判错时可写 `category`，它会进入「分类裁决」等成员确认，不会直接生效。
2. **采样**：`measure --base <你能访问的服务地址> --manifest perf-manifest.json --out perf-snapshot.json`（需要登录时加 `--header 'Authorization: Bearer …'`，令牌只放命令行环境，不写进文件）。
3. **检查覆盖**：`check --file perf-snapshot.json`。项目第一次上传时 `upload` 会停下并列出覆盖范围，**把这段原样给用户确认**，用户同意后再加 `--yes`。
4. **上传**：`upload --project <项目 ID> --file perf-snapshot.json`。
5. **请 CDS 复测**：`remeasure --project <项目 ID> --branch <分支> --wait`。不给分支时复测默认分支，记为发布后验证。需要登录的接口由项目成员在「项目设置 → 项目环境变量」配置 `CDS_PERF_PROBE_HEADER`（`Name: value`），智能体不要自行写入——项目环境变量被同项目所有分支共用。
6. **登记优化**（改代码时）：先 `round --project <项目 ID> --title '订单列表加覆盖索引' --key 'GET /api/orders' --branch <分支> --commit <提交>`，再 `remeasure`。是否有效由登记之后第一次 CDS 复测自动判定（变化不足 10% 记为无明显变化），不要自己填效果。`rounds --project <项目 ID>` 查看结论。
7. **汇报**：`show --project <项目 ID>`，按「以前 → 现在」说明哪些变快、变慢、跨过标准线，给出页面地址 `<CDS>/perf?project=<项目 ID>`。

## 边界

- 智能体不能裁决分类争议，也不能开关持续监控（接口返回 403）。在汇报里列出，请成员在页面「分类裁决」「发布验证」处理。
- 自报数字不能写成「已达标」。只有 L2 及以上的值才能作为结论。
- 复测只请求 CDS 解析出的分支预览地址，不接受任意主机。
