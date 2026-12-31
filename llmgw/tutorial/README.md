# 模型网关权威教程源文件

这里保存《模型网关权威教程》的可审计源文件。教程已从旧版“按菜单拆成 33 章百科全书”彻底重构为 **5 条真实用户故事线、16 篇高密度实战**（位于 `stories/` 目录），知识库页面是发布结果，仓库文件是唯一正文来源；两者通过 `publisher + sourceId + SHA256` 对齐。

## 目录结构

- `book-index.md`：总导读与场景分流表
- `stories/init/`（`story-init`，4 篇）：第一次初始化，从 0 搭好不断流网关
- `stories/daily/`（`story-daily`，4 篇）：日常运营，换新模型、接新协议、看任务日志与月底对账
- `stories/incident/`（`story-incident`，3 篇）：异常与应急，报警处置、按 `requestId` 倒查、手机端值班与防中断演练
- `stories/team-prod/`（`story-team-prod`，3 篇）：团队协作与正式上线，分权限、分环境、零中断轮换、双核验收与灰切回滚
- `stories/reference/`（`story-reference`，2 篇）：端到端视觉/生图专题实战与核心术语/迁移/高频接口速查字典

## 本地检查

```bash
python3 llmgw/tutorial/publisher.py check
python3 -m unittest llmgw/tutorial/test_publisher.py llmgw/tutorial/test_maintenance.py
python3 llmgw/tutorial/maintenance.py --base-ref origin/main --fail-on-drift
```

发布器校验会强制确认：

- 5 条故事线目录与全部 16 篇实战文档按 `sortOrder` 严格有序，不包含旧版 `chapter-*` 或 `practical-*` 残留节点。
- 每篇具备完整故事结构（`真实触发场景` → `开始前检查` → `跟我一步步做` → `怎么证明做好了` → `翻车了怎么补救` → `本篇小结` → `下一篇`）。
- 每篇和每个编号步骤下方都有就近匹配的真实 HTTPS 截图，满足 `evidence-map.json` 阈值，零占位符、零 emoji、零疑似明文密钥、零请求自报 `tenantId`。
- 跨篇 wikilink `[[完整标题]]` 全部指向 `manifest.json` 内真实存在的文档，且不存在遗留的纯文字“第 N 章”引用。

## 双链维护与发布计划

`maintenance-map.json` 维护 `llmgw/web/src/pages/` 全部页面（含内嵌面 `PlatformsPage` 与 `ExchangesPage`）到 16 篇故事线的正向关系；`maintenance.py` 结合 `manifest.json` 与 `evidence-map.json` 自动生成反向表、校验稳定步骤标记（`<!-- tutorial-step: ... -->`）与证据注册，并执行固定种子随机抽检。

巡检始终是报告模式，不自动修改正文、截图或远端知识库。需要生成发布计划或执行受控发布时：

```bash
export MAP_DOC_STORE_KEY='<带 document-store:write scope 的临时 key>'
python3 llmgw/tutorial/publisher.py plan \
  --base-url https://map.ebcone.net \
  --store-id a406b53735494ac1bcf57c2de34b5b76

python3 llmgw/tutorial/publisher.py apply \
  --base-url https://map.ebcone.net \
  --store-id a406b53735494ac1bcf57c2de34b5b76
```

发布器不会打印 key。中途失败时会自动尝试恢复已更新节点并逆序删除本次运行新建节点；同一版本第二次 `apply` 必须全部为 `noop`。

### 从旧版 33 章受控迁移

`manifest.json` 通过 `retiredSourceIds` 显式列出旧版 4 个目录、33 章与 5 篇独立实战节点（`book-index` 原地更新，不在退役列表中）。对已发布旧版教程的知识库执行 `plan` / `apply` 时：

- 未在 `manifest.json` 的 `nodes` 与 `retiredSourceIds` 中声明的任何受管节点仍会触发 `ApiConflict`（保持 fail-closed）。
- 若待退役旧节点被人工修改过正文、存在 hash 不一致、仍是主文档，或带有人工评论 / Agent 运行记录，服务端 `POST /api/open/document-store/publisher/stores/{storeId}/nodes/{sourceId}/retire` 会拒绝退役并中断图谱发布。
- 干净迁移时，发布器先创建/更新新故事线节点并校验 SHA256 与主文档，再自底向上（先文档后目录）安全退役旧节点，最后发布新图谱；第二次 `apply` 全部为 `noop`。
