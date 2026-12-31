# 13. 分环境授权与密钥零中断轮换、撤销及会话失效

## 真实触发场景

两件最容易引发事故的运维动作是：测试和正式共用同一把 Key（测崩了把线上一起打挂），以及怀疑密钥泄露或同事离组时“先撤旧 Key 再补新 Key”直接把线上打断流，或者以为隐藏菜单就能拦住旧标签页里的请求。本篇带你走完**分环境授权、零中断轮换、撤销后 401 负面验证，以及成员停用/降权/强制重新登录**全流程。

## 开始前检查

- 已在「团队与成员」备好客服组 Developer（仅操作这名测试成员，**不要动唯一 Owner**）。
- 手边准备一把尚未撤销的客服组 `chat test` 密钥以及只引用 `$LLMGW_API_KEY` 的安全测试 cURL。
- 终端验证一律用 `read -s` 无回显输入并在结束时立即 `unset`，绝不把密钥明文敲进命令历史。

## 跟我一步步做

1. **在「接入密钥」（`/service-keys`）为测试和正式分别签发 Key**：`test` 与 `production` 必须使用不同密钥，填写明确的接入方（Client code）、环境、用途、appCaller、协议、scope、到期日与 RPM 上限（单 Key 限流可比调用方更严格）。列表永久只显示前缀，不回显完整明文。

**图 054 接入密钥列表按接入方、环境、调用方、协议、速率和有效期展示**

![图 054 接入密钥列表按接入方、环境、调用方、协议、速率和有效期展示](https://cds.miduo.org/api/reports/assets/6dc1f580e61d83fd7e0f70131b4b18e229a7c2235852814bfead14493c65a6aa.png)

**图 055 test 与 production 使用不同 key，任一方可独立撤销**

![图 055 test 与 production 使用不同 key，任一方可独立撤销](https://cds.miduo.org/api/reports/assets/238d20abfe7ff8a19a887d906f8fc51a728dacadf19fab9f79799c271a1d0410.png)

2. **验证高风险通配拦截（Developer 越权边界）**：用客服组 Developer 登录进入「接入密钥」点「新建密钥」，若在 `AppCallerCodes` 填 `*` 且留空团队，页面必须明确提示“Developer 不能创建通配密钥”并禁用提交按钮。记录文案后点取消（提交前已拦截，不会进审计，也不让 Owner 代建）。

**图 058 密钥表单要求接入方、环境、用途、appCaller、协议、scope 和限流**

![图 058 密钥表单要求接入方、环境、用途、appCaller、协议、scope 和限流](https://cds.miduo.org/api/reports/assets/ce500ea7ce5e615dee224bfd087be9b5a63673f54cbd755f9dba2d3720ea8cd0.png)

3. **执行零中断轮换：先建新 Key 并重选到期日**：在客服组 `chat test` 行点「轮换」，核对环境/团队/appCaller/协议/scope/限流后，**重新选择批准的到期日**（轮换不会自动复制旧过期时间）。保存新 Key 明文；此时旧 Key 仍有效，进入“等待客户端切换”阶段。

**图 056 列表只显示 key 前缀，不回显完整明文**

![图 056 列表只显示 key 前缀，不回显完整明文](https://cds.miduo.org/api/reports/assets/e88bbb93bc29143203df11d7983b5c4cbab76d8565bd9e549cf4aa0ca4b07ada.png)

**图 057 点击“新建密钥”打开签发表单**

![图 057 点击“新建密钥”打开签发表单](https://cds.miduo.org/api/reports/assets/d3aaf92d5ec3e467f9b488c04b1c3aae10a89a8c09381e8787becbe0b32793a7.png)

4. **切换客户端并用 `ServiceKeyId` 客观核实**：用 `read -s LLMGW_API_KEY` 临时注入新 Key 执行一次带 `dry-run` 的安全 cURL（完后 `unset`），在「请求记录」确认新流量已经落到**新 `ServiceKeyId`** 且不再出现旧 Key 后，回列表点「确认已切换」。

**图 059 单把 key 的每分钟上限可比 appCaller 更严格**

![图 059 单把 key 的每分钟上限可比 appCaller 更严格](https://cds.miduo.org/api/reports/assets/2b88455d6623093368e0937c06f2234fc41c15e840ee1f643acfb450a137e76e.png)

5. **撤销旧 Key 并做 401 负面验证**：点击「撤销旧钥并完成」，用同样隐藏输入法把**旧 Key** 喂给同一条 dry-run cURL，必须只打印 `401`；再换新 Key 测一次确认仍正常通过。

**图 065 生成结果只在当前时刻展示完整 key，并提示立即保存**

![图 065 生成结果只在当前时刻展示完整 key，并提示立即保存](https://cds.miduo.org/api/reports/assets/6dc1b657df8a373550e7064b1b4b904e41a954ff39ae624d06f7f67878d9648b.png)

```bash
export LLMGW_BASE_URL="https://map.ebcone.net" # 若使用其他部署入口，请替换为 Quickstart 显示的 Gateway 地址
read -s REVOKE_KEY
curl -sS -o /tmp/llmgw-revoked-result.json -w '%{http_code}\n' \
  "$LLMGW_BASE_URL/v1/chat/completions" \
  -H "Authorization: Bearer $REVOKE_KEY" \
  -H "X-Gateway-Source: external" \
  -H "X-Gateway-App-Caller: tutorial.gateway-book::chat" \
  -H "X-Gateway-Dry-Run: quickstart" \
  -H "Content-Type: application/json" \
  -d '{"model":"stub-chat","messages":[{"role":"user","content":"revoked-key-check"}]}'
unset REVOKE_KEY LLMGW_BASE_URL
```

6. **验证成员停用、降权与强制重新登录（会话立刻失效）**：在保留一个 Developer 旧标签页的情况下，由 Owner 去「团队与成员」先后测试：停用（旧会话刷新即踢出）、恢复后降为 Viewer（写请求被后端拒绝，导航收敛）、点「强制重新登录」（既有会话立即失效），最后恢复原角色与团队。若需本人改密走 `/change-password`。全部动作回「审计」核对记录。

**图 014 单个接入方的速率与撤销在接入密钥管理**

![图 014 单个接入方的速率与撤销在接入密钥管理](https://cds.miduo.org/api/reports/assets/394491eb2ee240f07aa006741c2591f53961609b4b90b8ec23bd69eff8e7f7eb.png)

## 怎么证明做好了

- 测试与正式使用完全不同的 Key，Developer 填 `*` 无法提交通配 Key。
- 轮换期间无中断；切换后新日志只含新 `ServiceKeyId`；撤旧后旧 Key 返回 `401`、新 Key 正常通过。
- 成员停用、降权、强制退出后旧浏览器会话立刻失去能力，审计记录完整且无明文密钥。

## 翻车了怎么补救

- **新 Key 还没切好或测试失败**：绝对别点「撤销旧钥」，先把客户端 Secret 退回旧 Key，按 401/403 核对新 Key 的范围与到期日。
- **日志里仍不断冒出旧 `ServiceKeyId`**：说明还有实例没换完配置，顺着 client 和环境找漏掉的部署节点。
- **命令历史意外回显了完整 Key**：立刻按泄露处理发起轮换撤销，不要只删 shell history 了事。
- **停用成员后旧会话居然还能写入**：立即上报最高级别权限缺陷，检查服务端逐请求状态校验。

## 本篇小结

零中断轮换的铁律只有八个字：**新建、切换、观察、撤旧**。旧 Key 的 401 与旧会话的立刻失效，才算真正把门锁上。

## 下一篇

点击 [[14. 正式上线前双核验收、小流量灰切与回滚清单]]，跑通四协议保真、费用双核和单客户端灰切上线。
