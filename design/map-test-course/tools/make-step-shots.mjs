/* 生成「跟着做」每一步的「做完应该看到」画面（只用于原型，不进源码差异）。
 * 每张是一个示意界面：窗口框 + 内容，橙色圈出「做完应该看到」的那一块。
 *   node tools/make-step-shots.mjs   需要 playwright 与 ffmpeg */
import { createRequire } from 'node:module';
let chromium; try { ({ chromium } = createRequire(import.meta.url)('playwright')); } catch { ({ chromium } = createRequire(path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../prd-admin/package.json'))('playwright')); }
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'src/assets/steps');
const tmp = path.join(root, '.asset-tmp-steps');
rmSync(tmp, { recursive: true, force: true }); mkdirSync(tmp, { recursive: true }); mkdirSync(out, { recursive: true });

const css = `*{box-sizing:border-box;margin:0;padding:0}
body{font-family:"WenQuanYi Zen Hei","Noto Sans CJK SC",sans-serif;background:#e9e5dc;width:960px;height:600px;display:flex;align-items:center;justify-content:center}
.w{width:880px;height:536px;background:#fbfaf7;border-radius:14px;box-shadow:0 18px 50px rgba(40,30,10,.18),0 0 0 1px rgba(0,0,0,.06);overflow:hidden;display:flex;flex-direction:column}
.bar{height:44px;display:flex;align-items:center;gap:8px;padding:0 18px;background:#f1eee7;border-bottom:1px solid #e3ded3;font-size:15px;color:#6b665d}
.dot{width:12px;height:12px;border-radius:50%;background:#d9d4c9}.bar b{margin-left:12px;color:#2a2722;font-weight:600}
.body{flex:1;padding:26px 32px;display:flex;flex-direction:column;gap:14px;overflow:hidden}
.h{font-size:24px;font-weight:700;color:#1f1d19}.p{font-size:16px;color:#5f5a51;line-height:1.6}
.card{border:1px solid #e3ded3;border-radius:12px;padding:16px 18px;background:#fff;position:relative}
.card .t{font-size:17px;font-weight:600;color:#1f1d19;margin-bottom:6px}.card .l{font-size:15px;color:#5f5a51;line-height:1.7}
.hl{outline:3px solid #d97757;outline-offset:4px;box-shadow:0 0 0 10px rgba(217,119,87,.14)}
.row{display:flex;align-items:center;gap:12px;padding:11px 14px;border-bottom:1px solid #eee9df;font-size:16px;color:#2a2722}
.row:last-child{border-bottom:0}.row .n{width:26px;color:#9a948a;font-variant-numeric:tabular-nums}.row .x{flex:1}
.chip{display:inline-block;padding:3px 12px;border-radius:999px;font-size:14px;font-weight:600;white-space:nowrap}
.ok{background:#dcefe2;color:#23663d}.no{background:#ece9e2;color:#5f5a51}.bad{background:#f8ddd5;color:#a63c22}.info{background:#dde8f6;color:#2d5c96}.warn{background:#f6ebcf;color:#85621a}
.chat{display:flex;flex-direction:column;gap:12px}
.me{align-self:flex-end;max-width:70%;background:#2f4d3b;color:#f4f1ea;border-radius:14px 14px 4px 14px;padding:12px 16px;font-size:15px;line-height:1.6}
.ai{align-self:flex-start;width:86%;background:#fff;border:1px solid #e3ded3;border-radius:14px 14px 14px 4px;padding:12px 16px}
.term{background:#15171c;border-radius:12px;padding:16px 20px;font-family:monospace;font-size:15px;line-height:1.85;color:#d6d2c8}
.term .g{color:#7fd19b}.term .r{color:#ef8a7a}.term .m{color:#8b867c}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.th{border-radius:10px;height:150px;position:relative;overflow:hidden;border:1px solid #e3ded3}
.th span{position:absolute;left:10px;bottom:8px;font-size:13px;padding:2px 8px;border-radius:6px;background:rgba(0,0,0,.55);color:#fff}
.th i{position:absolute;left:14px;right:14px;height:10px;border-radius:5px}
.flow{display:flex;align-items:center;gap:10px;font-size:16px}.flow .s{padding:10px 16px;border-radius:10px;background:#fff;border:1px solid #e3ded3}.flow .a{color:#a9a399}
.input{height:46px;border:1px solid #d7d1c5;border-radius:10px;padding:0 14px;display:flex;align-items:center;font-size:16px;color:#2a2722;background:#fff}
.btn{display:inline-flex;align-items:center;height:40px;padding:0 18px;border-radius:999px;background:#2f4d3b;color:#f4f1ea;font-size:15px;font-weight:600}
.btn2{display:inline-flex;align-items:center;height:40px;padding:0 18px;border-radius:999px;border:1px solid #d7d1c5;font-size:15px}
.side{display:flex;gap:18px;flex:1}.nav{width:200px;border-right:1px solid #eee9df;padding-right:14px;display:flex;flex-direction:column;gap:6px;font-size:15px;color:#5f5a51}
.nav div{padding:8px 10px;border-radius:8px}.nav .on{background:#ece7dc;color:#1f1d19;font-weight:600}
.big{font-size:40px;font-weight:700;color:#1f1d19}`;

const win = (app, body) => `<div class="w"><div class="bar"><i class="dot"></i><i class="dot"></i><i class="dot"></i><b>${app}</b></div><div class="body">${body}</div></div>`;
const rows = (list, hl) => `<div class="card ${hl ? 'hl' : ''}" style="padding:4px 4px">${list.map(([n, x, c, t]) => `<div class="row"><span class="n">${n}</span><span class="x">${x}</span>${c ? `<span class="chip ${c}">${t}</span>` : ''}</div>`).join('')}</div>`;
const card = (t, l, hl) => `<div class="card ${hl ? 'hl' : ''}"><div class="t">${t}</div><div class="l">${l}</div></div>`;
const th = (bg, label, bars) => `<div class="th" style="background:${bg}">${bars.map(([top, w, c]) => `<i style="top:${top}px;width:${w}%;background:${c}"></i>`).join('')}<span>${label}</span></div>`;
const L = ['#fff', '#2a2d35'], ink = ['#d8d3c8', '#4a4e59'], acc = '#d97757';

const shots = {
  l1s1: win('合并请求 #482', `<div class="h">结算：满减与折扣叠加</div><div class="p">改动 3 个文件 · +41 −12 · 作者 王磊</div>${card('一句话需求', '用户同时用满减券和折扣券时，应付金额要先减后折，且不能低于 0。', true)}${card('改动链接', 'https://code.example/merge/482', true)}`),
  l1s2: win('智能体', `<div class="chat"><div class="me">请评审这个改动：…/merge/482　需求是：先减后折，不能低于 0</div><div class="ai hl">${rows([[1, 'applyCoupons.ts:13　满减被乘上折扣率', 'bad', '严重'], [2, 'applyCoupons.ts:21　删掉了不低于 0 的保护', 'bad', '严重'], [3, 'applyCoupons.ts:8　建议给计算加锁', 'warn', '一般'], [4, 'CouponList.tsx:40　券名过长被截断', 'info', '轻微']])}</div></div>`),
  l1s3: win('评审清单', `<div class="h">逐条判断</div>${rows([[1, '满减被乘上折扣率', 'ok', '采纳'], [2, '删掉了不低于 0 的保护', 'ok', '采纳'], [3, '建议加锁　理由：函数没有共享状态', 'no', '驳回'], [4, '券名过长被截断', 'ok', '采纳']], true)}`),
  l1s4: win('智能体', `<div class="chat"><div class="me">请修复 1、2、4 条，只改这几处，用同一组输入重跑测试</div><div class="ai">${card('改了 2 个文件', 'applyCoupons.ts　先减后折、补回不低于 0<br>CouponList.tsx　券名超出两行省略并悬停显示')}</div></div><div class="term hl"><span class="g">PASS</span> 满减后再折扣　242.10<br><span class="g">PASS</span> 优惠后不低于 0<br><span class="g">PASS</span> 长券名两行省略<br><span class="m">3 passed · 0 failed</span></div>`),
  l2s1: win('截图', `<div class="h">改动前后 × 浅色深色</div><div class="grid hl">${th(L[0], '改动前 · 浅色', [[20, 60, ink[0]], [44, 40, ink[0]], [110, 30, acc]])}${th(L[0], '改动后 · 浅色', [[20, 60, ink[0]], [44, 40, ink[0]], [110, 46, acc]])}${th(L[1], '改动前 · 深色', [[20, 60, ink[1]], [44, 40, ink[1]], [110, 30, acc]])}${th(L[1], '改动后 · 深色', [[20, 60, ink[1]], [44, 40, '#34373f'], [110, 46, acc]])}</div>`),
  l2s2: win('智能体', `<div class="chat"><div class="me">这是改动前后的两张截图，请逐处列出差异</div><div class="ai hl">${rows([[1, '底部按钮　「去支付 ¥242…」文案被截断', 'bad', '影响'], [2, '深色主题　明细文字几乎看不清', 'bad', '影响'], [3, '卡片阴影　向下偏 1px', 'no', '不影响']])}</div></div>`),
  l2s3: win('差异清单', `<div class="h">哪些是缺陷</div>${rows([[1, '按钮文案被截断，看不到金额', 'bad', '缺陷'], [2, '深色下明细对比度不足', 'bad', '缺陷'], [3, '阴影偏 1px　理由：在容差内', 'no', '容差内']], true)}`),
  l3s1: win('智能体', `<div class="chat"><div class="me">请为「优惠券叠加计算」补单元测试</div><div class="ai hl">${rows([[1, '满减后再打折，结果正确', 'info', '新增'], [2, '优惠后金额不低于 0', 'info', '新增'], [3, '券过期时不参与计算', 'info', '新增'], [4, '今天是周末时享受额外折扣', 'warn', '新增']])}</div></div>`),
  l3s2: win('测试文件', `<div class="h">留下会说真话的测试</div>${rows([[1, '满减后再打折，结果正确', 'ok', '保留'], [2, '优惠后金额不低于 0', 'ok', '保留'], [3, '券过期时不参与计算', 'ok', '保留'], [4, '<s>今天是周末时享受额外折扣</s>　依赖当前日期', 'no', '已删']], true)}`),
  l3s3: win('终端', `<div class="term hl"><span class="m">第 1 遍</span>　<span class="g">3 passed</span><br><span class="m">第 2 遍</span>　<span class="g">3 passed</span><br><span class="m">第 3 遍</span>　<span class="g">3 passed</span><br><br><span class="g">三遍结果一致</span></div>`),
  l4s1: win('笔记', `<div class="h">要串起来的链路</div><div class="flow hl"><span class="s">加购</span><span class="a">→</span><span class="s">选券</span><span class="a">→</span><span class="s">下单</span><span class="a">→</span><span class="s">订单详情</span></div><div class="p">在预览地址上走，不用本地模拟数据。</div>`),
  l4s2: win('智能体', `<div class="chat"><div class="me">请在预览地址上按「加购 → 选券 → 下单 → 订单详情」走一遍</div><div class="ai hl">${rows([[1, '加购　购物车 2 件，¥299.00', 'ok', '看到'], [2, '选券　满 200 减 30、9 折', 'ok', '看到'], [3, '下单　应付 ¥242.10', 'ok', '看到'], [4, '订单详情　¥242.10 = 接口返回', 'ok', '一致']])}</div></div>`),
  l5s1: win('交付准备', `<div class="grid hl">${card('已修复 3 条', '满减被乘上折扣率<br>不低于 0 的保护<br>长券名截断')}${card('已驳回 1 条', '建议加锁<br>理由：函数没有共享状态')}</div>`),
  l5s2: win('智能体', `<div class="chat"><div class="me">请按三段式起草交付说明</div><div class="ai hl">${card('能做什么', '满减与折扣叠加时先减后折，应付不低于 0。')}<div style="height:8px"></div>${card('怎么证明', '单元测试 3 条、联合测试 1 条，连续 3 遍全部通过。')}<div style="height:8px"></div>${card('还没做到什么', '多张折扣券同时使用的规则待产品确认。')}</div></div>`),
  l5s3: win('交付说明', `<div class="h">每句都有出处</div>${rows([[1, '先减后折，应付不低于 0', 'ok', '测试 1、2'], [2, '长券名两行省略', 'ok', '截图 2'], [3, '<s>性能应该没问题</s>', 'no', '无证据，已删'], [4, '多券规则待确认', 'info', '还没做到']], true)}`),
  kb1s1: win('MAP · 知识库', `<div class="side"><div class="nav"><div>我的空间</div><div class="on">知识库</div><div>收藏</div></div><div style="flex:1;display:flex;flex-direction:column;gap:12px"><div class="h">知识库</div>${rows([['', '产品组 · 需求归档', 'no', '全员'], ['', '客服组 · 操作手册', 'info', '新建']], true)}</div></div>`),
  kb1s2: win('MAP · 知识库设置', `<div class="h">客服组 · 操作手册</div><div class="card hl"><div class="t">可见范围</div><div class="row"><span class="x">团队内可见</span><span class="chip ok">已选</span></div><div class="row"><span class="x">全员可见</span><span class="chip no">以后再开</span></div></div>`),
  kb1s3: win('MAP · 知识库', `<div class="h">客服组 · 操作手册</div>${card('简介', '这里放客服日常操作的步骤与话术；不放客户个人信息和临时通知。有问题找维护人周妍。', true)}<div class="p">0 篇文档 · 团队内可见</div>`),
  kb2s1: win('MAP · 知识库', `<div class="h">客服组 · 操作手册</div>${card('客服操作文档.docx', '已读取 18,420 字 · 32 页', true)}<div class="p">上传完成，可以开始整理。</div>`),
  kb2s2: win('智能体', `<div class="chat"><div class="me">请把这份资料拆成知识条目，标题写成同事会问的问题</div><div class="ai hl">${rows([[1, '怎么给客户退款？'], [2, '发票开错了怎么重开？'], [3, '客户要改收货地址怎么办？'], [4, '订单超时未发货怎么催？']])}</div></div>`),
  kb2s3: win('条目检查', `<div class="h">检查拆分结果</div>${rows([[1, '怎么给客户退款？', 'ok', '清楚'], [2, '发票开错了怎么重开？', 'ok', '清楚'], [3, '退款与换货　一条讲了两件事', 'warn', '再拆'], [4, '其他问题　看不出讲什么', 'warn', '改标题']], true)}`),
  kb3s1: win('MAP · 知识库', `<div class="h">标签</div><div class="card hl" style="display:flex;gap:10px;flex-wrap:wrap"><span class="chip info">订单</span><span class="chip info">退款</span><span class="chip info">发票</span><span class="chip info">物流</span><span class="chip info">账户</span></div>${rows([[1, '怎么给客户退款？', 'info', '退款'], [2, '发票开错了怎么重开？', 'info', '发票']])}`),
  kb3s2: win('MAP · 知识库', `<div class="side"><div class="nav hl"><div class="on">订单</div><div style="padding-left:24px">下单与改单</div><div style="padding-left:24px">催发货</div><div class="on">售后</div><div style="padding-left:24px">退款</div><div style="padding-left:24px">发票</div></div><div style="flex:1"><div class="h">目录不超过两层</div><div class="p" style="margin-top:10px">一级按业务对象，二级按要做的事。</div></div></div>`),
  kb3s3: win('MAP · 搜索', `<div class="input">客户想退钱</div>${rows([[1, '「客户想退钱」→ 怎么给客户退款？', 'ok', '搜到'], [2, '「票开错了」→ 发票开错了怎么重开？', 'ok', '搜到'], [3, '「换地址」→ 已补关键词', 'warn', '已补']], true)}`),
  kb4s1: win('MAP · 分享', `<div class="h">分享知识库</div><div class="card hl"><div class="t">分享链接</div><div class="input">https://map.example/kb/kefu-handbook</div><div style="margin-top:12px;display:flex;gap:10px"><span class="btn">复制链接</span><span class="btn2">团队内可打开</span></div></div>`),
  kb4s2: win('MAP · 知识条目', `<div class="h">怎么给客户退款？</div><div class="p">1. 在订单详情点「退款」　2. 选择原因　3. 确认金额后提交</div><div class="card hl" style="display:flex;align-items:center;gap:12px"><span class="l" style="flex:1">这条对你有帮助吗？</span><span class="btn2">有帮助</span><span class="btn2">没帮助</span></div>`),
  kb4s3: win('MAP · 反馈', `<div class="h">「没帮助」最多的条目</div><div class="card hl"><div class="t">发票开错了怎么重开？</div><div style="display:flex;align-items:flex-end;gap:16px;height:150px;margin-top:10px">${[34, 30, 21, 12].map((v, i) => `<div style="display:flex;flex-direction:column;align-items:center;gap:6px"><div style="width:56px;height:${v * 3.6}px;border-radius:6px;background:${i ? '#d97757' : '#c9c4ba'}"></div><span class="l">第 ${i + 1} 周</span></div>`).join('')}<div class="l" style="margin-left:12px">改写后「没帮助」从 34 次降到 12 次</div></div></div>`),
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 960, height: 600 } });
for (const [id, html] of Object.entries(shots)) {
  await page.setContent(`<style>${css}</style>${html}`);
  const png = path.join(tmp, `${id}.png`);
  await page.screenshot({ path: png });
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', png, '-c:v', 'libwebp', '-quality', '64', path.join(out, `${id}.webp`)]);
}
await browser.close();
rmSync(tmp, { recursive: true, force: true });
console.log(Object.keys(shots).length, 'shots');
