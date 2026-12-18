| feat | create-visual-test-to-kb, cds | 打通视觉验收技能与 CDS 设计稿结构化验收账本闭环，支持 taskId/design 解析、0..1 归一化 marks、逐项证据回填与正式 HTML 报告双向绑定 |
| feat | create-visual-test-to-kb | 统一合并视频与截图为单一视觉验收流水线，新增双态同步讲解字幕（动作预告与重点标记微驻留）、恢复首屏右侧验收图片列表与视频/大图原位切换，并重构右侧分层卡片目录 |
| fix | create-visual-test-to-kb, cds | 修复报告看图翻页触发整页跳回顶部与沙箱内「打开被测页面」外链无法弹出的问题（补齐 ReportsPage iframe allow-popups 权限并提供严格沙箱自动复制地址浮层兜底） |
| feat | create-visual-test-to-kb | 建立全报告唯一算术真源 SSOT 守卫、新增轻量模型防呆报告骨架生成器 scaffold_report_md.py，并基于双轻量模型实跑与三角色陌生人盲测修复筛选联动、紧凑常驻小窗及目录断号体验 |
| docs | doc, create-visual-test-to-kb | 沉淀统一视觉验收与结构化账本设计文档 design.acceptance.unified-visual-ledger.md，并补齐 verify-open 深链自动回退与复杂回归骨架矩阵生成 |
| polish | create-visual-test-to-kb | 首屏与账本全面改用结构化数字胶囊替代长句复读数字，删减多余阅读说明与收起态重复标题，修复未执行项回填拦截与 P2 告警证据分级守恒 |
