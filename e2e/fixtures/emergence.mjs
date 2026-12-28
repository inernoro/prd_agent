/**
 * 涌现的固定数据：全部接口被截获，不连后端、不调模型、不写任何真实数据。
 * 几次涌现各停在一种样子：t-talk 在聊，t-run 正在汇聚，t-map 有完整的一棵树，t-big 主方向多到一屏放不下，t-deep 每层拆三条、一路往下想了七层。
 */

let pinned = [];
const AT = '2026-12-04T10:00:00Z';
const TEXT = {
  talk: ['受访者甲：价目表我看过，列了十几行功能，我不知道哪一行跟我有关。', '受访者乙：我们三个人一起审稿，买完才发现基础套餐没有审阅。', '受访者丙：要是一开始就问我几个人用，我十秒就能选好。'],
  service: ['本月有 214 次套餐咨询，其中 131 次问的是同一句：「两个套餐到底差在哪？」', '标准答复是把价目表发过去。发完以后，仍有 58 人接着问：「那我该买哪个？」', '一次咨询平均要来回 6 条消息，客服要在聊天记录和价目表之间来回切换。'],
  price: ['基础套餐：供个人使用，包含内容整理和草稿导出。', '协作套餐：在基础套餐上增加共享资料和团队审阅，适合几个人共同维护一个项目。', '两个套餐的差异已经在价目表里逐项列出，用户可以自行对照选择。'],
};
const NAME = { talk: '产品访谈摘录', service: '客服问题整理（10 月）', price: '套餐说明（现行版）' };
const ref = (m, p) => ({ materialId: m, paragraph: p, materialTitle: NAME[m], quote: TEXT[m][p - 1], hash: `${m}${p}` });
const material = (id) => ({ id, kind: 'document', title: NAME[id], storeId: id === 'price' ? 's2' : 's1', storeName: id === 'price' ? '产品资料' : '用户研究', entryId: `e-${id}`, state: 'ok', paragraphs: 3, readTo: 3, used: [1, 2] });
const ALL = ['talk', 'service', 'price'].map(material);
const node = (id, title, over = {}) => ({
  id, treeId: 't', parentId: 'seed', parentIds: ['seed'], title, description: '进价目表之前先问「几个人一起用」，按答案直接指给一个套餐，另一个收起来。', groundingContent: '', bridgeAssumptions: [], missingCapabilities: [], nodeType: 'capability',
  valueScore: 5, difficultyScore: 2, status: 'idea', tags: [], createdAt: AT, refs: [ref('talk', 1), ref('service', 2), ref('price', 1)], task: '做一张一屏的选择页：先问几个人用，再给出推荐套餐和一句理由', audience: '第一次来看套餐的客户', unknown: '三个人以上但不审稿的人，该推荐哪个', ...over,
});
const seed = { ...node('seed', '客户自己选不出该买哪个'), nodeType: 'seed', parentId: undefined, parentIds: [], goalRef: null, asked: '让客户少问一句该买哪个', stated: '用户可以自行对照套餐说明选择', gap: '客户到底是看不懂说明，还是根本不想自己对照？', refs: [ref('service', 2), ref('talk', 1)] };
const kid = (id, up, title) => node(id, title, { parentId: up, parentIds: [up], description: '第一次开协作套餐的人，先看一分钟就能做第一件事' });
const ROOTS = [node('a', '问人数的选择器', { face: 0, notes: [{ id: 'n1', kind: 'limit', text: '不改现有价目表' }, { id: 'n2', kind: 'must', text: '手机上十秒看完' }] }), node('b', '把差别写成一句话', { face: 1, status: 'planned' }), node('c', '客服用的两问一答', { face: 2, status: 'done', refs: [ref('price', 2)] })];
const MAP = [seed, ...ROOTS, kid('b1', 'b', '套餐卡片的第一行'), kid('b2', 'b', '买错了能换'), kid('c1', 'c', '咨询次数每周看一眼'),
  node('join', '选完直接给客服看', { nodeType: 'combination', parentId: 'a', parentIds: ['a', 'b'] }), node('dream', '不用选的套餐', { nodeType: 'fantasy', parentId: 'a', parentIds: ['a', 'c'] })];
const BIG = [seed, ...Array.from({ length: 7 }, (_, i) => node(`r${i}`, `第 ${i + 1} 个主方向的名字`, { face: i })), ...Array.from({ length: 16 }, (_, i) => kid(`k${i}`, `r${i % 7}`, `往下拆的第 ${i + 1} 条`))];
/* 一条一直往下想到第七层，每层的标题和说明都长，看分栏里会不会被截 */
const STEPS = [['先找到愿意讲的客户', '用真实的故事', '和同行联名'], ['从订单里筛出名单', '答谢怎么给', '不愿露名怎么办'], ['请数据组本周导出', '销售认领的规则', '先打十个电话试'], ['表里要哪几列', '谁来核对数字', '周五前交'], ['先导出前五十家', '复购次数怎么算', '退款的算不算'], ['用表格，不做对接', '按金额排序', '标出负责的销售']];
/* 每层拆三条，正中那条接着往下拆，一路到第七层 */
const DEEP = [seed, ...ROOTS, ...STEPS.flatMap((titles, i) => titles.map((title, k) => node(`d${i + 1}${'abc'[k]}`, title, { parentId: i ? `d${i}b` : 'a', parentIds: [i ? `d${i}b` : 'a'], description: `第 ${i + 2} 层：${title}。说清楚这一步谁来做、做到什么程度才算数，做完看哪个数字。`, unknown: '这一步现在有没有人能接' })))];
const page = { id: 'site', siteUrl: 'https://fixture.invalid/page.html', entryFile: 'index.html', wrappedAssetType: null, contentShape: 'self-contained-html', requiresPreviewBridge: false };
export const PICTURE = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900"><rect width="600" height="900" fill="#f4efe4"/><text x="300" y="130" font-size="84" font-weight="700" text-anchor="middle" fill="#16324f">几个人用</text><circle cx="300" cy="450" r="210" fill="#ff8f4d"/><text x="300" y="830" font-size="60" text-anchor="middle" fill="#16324f">十秒选好</text></svg>')}`;
const work = (id, nodeId, kind, state, stateLabel, over = {}) => ({ id, treeId: 't', nodeId, kind, title: '问人数的选择器', state, stateLabel, createdAt: AT, ...over });
const ROWS = [{ id: 'unknown', ask: '三个人以上但不审稿的人，该推荐哪个', how: '问三位这样的客户', from: '还没弄清的', held: true, finding: '推荐协作套餐' }, { id: 'r2', ask: '改了价格，页面没跟着改', how: '后台把价格改一个数', from: '追问', held: false, finding: '' }, { id: 'r3', ask: '手机上一屏放不下', how: '用 375 宽看一眼', from: '要求', held: null }];
const WORKS = [work('w-web', 'a', 'web', 'done', '已做好', { siteId: 'site', page }), work('w-video', 'a', 'video', 'running', '生成中 40%'), work('w-poster', 'a', 'poster', 'done', '已做好', { workspaceId: 'ws', imageUrl: PICTURE }),
  work('w-plan', 'b', 'plan', 'review', '评审没通过，64 分', { submissionId: 'sub' }), work('w-trial', 'c', 'trial', 'review', '3 件试了 1 件', { rows: ROWS }), work('w-know', 'c', 'knowledge', 'done', '已存入「涌现的方向」', { entryId: 'e1', storeId: 's3', storeName: '涌现的方向' })];
const lens = (i, title, severe) => ({ id: `A-0${i}`, deck: i < 9 ? '关键假设' : '我的评分表', code: i < 9 ? `A-0${i}` : undefined, title, ask: '我们默认有人在。周五晚上坏了，谁会第一个知道？', breaks: '周五晚上发布', see: '看上一次半夜出错到有人处理隔了多久', fix: '写明谁值守、多久没人应就找谁', severe, source: '《研发质量审查标准》', own: i >= 9, kinds: i < 9 ? ['break'] : ['weigh'], kindsGuessed: i < 9 ? undefined : true });
const LENSES = ['网络', '部署', '外部系统', '规模', '使用者', '身份', '数据', '值守'].map((t, i) => lens(i + 1, t, i === 7)).concat(lens(9, '给谁用'), { ...lens(10, '换成反对者'), title: '换成反对者', ask: '站到反对的人那边，他最先从哪里打进来？', kinds: ['attack', 'guard'] });
const probe = (id, nodeId, state, l) => ({ id, treeId: 't', nodeId, lens: LENSES[l], title: '页面改了价格没跟着改', text: '「问人数的选择器」里写着两个套餐的价钱，活动期间后台调了价，页面上还是旧的，客户按旧价来问客服。', see: '后台把价格改一个数，看页面多久跟着变', fix: '价格只从后台取，页面里不另写一份', state, createdAt: AT });
const PROBES = [probe('p1', 'a', 'open', 9), probe('p2', 'a', 'firm', 0), probe('p3', 'b', 'firm', 3), probe('p4', 'a', 'clear', 5)];
const run = (over) => ({ id: 'run', treeId: 't', kind: 'launch', status: 'Running', phase: 'think', picked: [], liveText: '', expected: 3, landed: 0, resolvedModel: 'fixture-model', resolvedPlatform: '固定数据', estimateSeconds: 90, revision: 1, createdAt: new Date().toISOString(), thinkingTail: '先看几份材料各说了什么，再找对不上的地方。', ...over });
const MESSAGES = [
  { id: 'q1', role: 'user', text: '两篇文章哪里矛盾？', refs: [], createdAt: AT },
  {
    id: 'a1', role: 'assistant', text: '客服发完价目表，仍有 58 人问该买哪个套餐[1]。受访者看不出哪些功能跟自己有关[2]，套餐说明却说用户能自行对照选择[3]。',
    refs: [ref('service', 2), ref('talk', 1), ref('price', 3)], createdAt: AT,
    followUps: ['哪项功能最容易让人选错套餐？', '客服先问哪一个问题，最能帮用户选对套餐？', '怎么验证改版后用户能自己选对？'],
  },
];
const tree = (id, over = {}) => ({ id, title: '客户自己选不出该买哪个', isPublic: false, focus: '', fedCount: 3, useSystem: false, legacy: false, createdAt: AT, updatedAt: AT, ...over });
const detail = (id, over = {}) => ({ tree: tree(id), canEdit: true, materials: ALL, nodes: [], messages: [], works: [], inherited: {}, probes: [], run: null, ...over });

/** 从首页点「直接涌现」也走得完：先想一会儿，再写原点和三个方向，最后写完。thinkMs 是想多久 */
export async function installEmergenceFixture(target, { thinkMs = 5000, posterSubmitMs = 0, posterDrawMs = 1500, withOriginProbe = false, posterAdaptive = false } = {}) {
  let launched = 0;
  const trees = {
    't-talk': detail('t-talk', { messages: MESSAGES }), 't-run': detail('t-run', { run: run({ treeId: 't-run', picked: [ref('talk', 3), ref('service', 2), ref('price', 1), ref('talk', 1)] }) }),
    't-map': detail('t-map', { messages: MESSAGES, nodes: MAP, works: WORKS, probes: withOriginProbe ? [{ ...probe('p-origin', 'seed', 'open', 9), title: '原点还有一个问题' }, ...PROBES] : PROBES, inherited: { b1: [{ id: 'n9', kind: 'must', text: '手机上十秒看完', fromId: 'b', fromTitle: '把差别写成一句话' }] } }),
    't-big': detail('t-big', { nodes: BIG }),
    't-deep': detail('t-deep', { nodes: DEEP }),
  };
  const history = [['t-talk', { directions: 0, question: '两篇文章哪里矛盾？', quote: '你能再举个例子吗？' }], ['t-map', { directions: 3, works: ['web', 'poster', 'plan', 'knowledge'] }], ['t-big', { directions: 7 }], ['t-web', { directions: 4, works: ['web'], page }], ['t-poster', { directions: 4, works: ['poster'], imageUrl: PICTURE }]]
    .flatMap(([id, over]) => [0, 1].map((n) => ({ id: n ? `${id}-${n}` : id, title: n ? '名字很长很长，一行放不下的那一次涌现，看它怎么收' : '客户自己选不出该买哪个', nodeCount: 6, directions: 3, quote: '本月有 214 次套餐咨询，其中 131 次问的是同一句：「两个套餐到底差在哪？」', works: [], updatedAt: AT, ...(over.directions ? { origin: '客户分不清两个套餐', heads: ['先问几个人用', '把差别写成一句话', '给一个默认推荐'].slice(0, over.directions) } : {}), ...over })));
  const handoff = (id) => { const w = WORKS.find((x) => x.id === id) ?? WORKS[0], d = MAP.find((n) => n.id === w.nodeId); return { work: w.kind === 'plan' ? { ...w, submissionId: undefined, state: 'draft' } : w.kind === 'web' ? { ...w, state: 'draft', siteId: undefined, page: null } : w.kind === 'video' ? { ...w, state: 'draft', upstream: { siteId: 'site', title: '两问选套餐', versionAt: AT } } : w, nodeTitle: d.title, originTitle: seed.title, rounds: 1, description: d.description, task: d.task, audience: d.audience, unknown: d.unknown, notes: d.notes ?? [], refs: d.refs, request: '做一张一屏的选择页：先问几个人用，再给出推荐套餐和一句理由。\n给第一次来看套餐的客户看。\n限制：不改现有价目表' }; };
  const entries = Object.keys(NAME).map((id) => ({ id: `e-${id}`, title: NAME[id], summary: TEXT[id][0], storeId: id === 'price' ? 's2' : 's1' }));
  const stores = [['s1', '用户研究', 2], ['s2', '产品资料', 1], ['s3', '涌现的方向', 4], ['s4', '一个名字很长很长、长到一行放不下的知识库', 12]].map(([id, name, n]) => ({ id, name, documentCount: n, recentEntries: [], updatedAt: AT, createdAt: AT, ownerId: 'fixture', tags: [] }));
  await target.addInitScript(() => {
    localStorage.setItem('prd-admin-auth', JSON.stringify({ state: { isAuthenticated: true, user: { userId: 'fixture', username: 'fixture', displayName: '验收', role: 'ADMIN' }, token: 'fixture-not-a-real-token', isRoot: true, permissions: ['access', 'super'], permissionsLoaded: true, menuCatalog: [], menuCatalogLoaded: true }, version: 0 }));
    localStorage.setItem('tipsAutoStartedGuidesForever', JSON.stringify(['emergence-page-guide', 'emergence-first-seed'])); sessionStorage.setItem('tipsAutoStartedGuides', JSON.stringify(['emergence-page-guide']));
  });
  let made = 0, drawnAt = 0, drawnSize = '', posterKey = '';
  const posterDrawing = () => drawnAt > 0 && Date.now() - drawnAt < posterDrawMs;
  await target.route('https://fixture.invalid/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><body style="margin:0;background:#f4efe4;font:700 90px sans-serif;padding:60px;color:#16324f">先问几个人用' }));
  await target.route((url) => url.pathname.startsWith('/api/'), async (route) => {
    const url = new URL(route.request().url()), method = route.request().method(), at = url.pathname.split('/').slice(3), body = () => { try { return route.request().postDataJSON() ?? {}; } catch { return {}; } };
    const send = (data) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data, error: null }) });
    if (url.pathname === '/api/authz/me') return send({ userId: 'fixture', isRoot: true, effectivePermissions: ['access', 'super'], menuCatalog: [] });
    if (url.pathname.startsWith('/api/emergence/')) {
      const [kind, id, sub, subId] = at;
      if (kind === 'trees' && !id) { if (method === 'POST') { const key = `t-new-${++made}`; trees[key] = detail(key, { materials: [], tree: tree(key, { title: '新的涌现', useSystem: true }) }); return send({ tree: trees[key].tree }); } const q = url.searchParams.get('q'); const items = q ? history.filter((h) => h.title.includes(q)) : history; return send({ items: items.slice(0, Number(url.searchParams.get('pageSize') ?? 20)), total: items.length + (q ? 0 : 20) }); }
      if (kind === 'trees') {
        const t = trees[id] ?? trees['t-map'];
        if (sub === 'materials' && subId) return send({ ...material(subId in TEXT ? subId : 'talk'), paragraphs: TEXT[subId] ?? TEXT.talk, hashes: (TEXT[subId] ?? TEXT.talk).map((_, i) => `${subId}${i + 1}`), headings: [{ at: 0, text: '原话', hash: 'h' }] });
        if (sub === 'materials') { t.materials = [...t.materials, ...(body().entryIds ?? []).map((e) => material(e.replace('e-', '')))]; t.tree.useSystem = false; return send({ skipped: [] }); }
        if (sub === 'runs' && body().kind === 'launch') { launched = Date.now(); t.run = run({ id: `go-${id}`, treeId: id, picked: [] }); return send({ treeId: id, run: t.run }); }
        if (sub === 'runs' && body().kind === 'discuss') {
          const { prompt, clientRequestId } = body(), runId = `talk-${id}-${t.messages.length}`;
          t.messages = [...t.messages,
            { id: `${runId}-q`, role: 'user', runId, clientRequestId, text: prompt, refs: [], createdAt: AT },
            { id: `${runId}-a`, role: 'assistant', runId, text: '可以先问有几个人一起用[1]。', refs: [ref('talk', 3)], followUps: ['如果三个人都要审稿，该选哪个套餐？'], createdAt: AT }];
          return send({ treeId: id, run: run({ id: runId, treeId: id, kind: 'discuss', status: 'Done', prompt }) });
        }
        if (sub === 'runs') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: false, data: null, error: { code: 'FIXTURE', message: '固定数据里不跑模型' } }) });
        if (method === 'DELETE' && !sub) {
          const at = history.findIndex((item) => item.id === id);
          if (at !== -1) history.splice(at, 1);
          delete trees[id];
          return send({ deleted: true });
        }
        if (method === 'GET') {
          const works = posterDrawing() ? t.works?.map((work) => work.id === 'w-poster' ? { ...work, state: 'running', stateLabel: '正在画' } : work) : t.works;
          return send({ ...t, works });
        }
        return send({ updated: true });
      }
      /* 收进袋子要记住，刷新后还在 */
      if (kind === 'nodes' && method === 'PUT' && 'kept' in body()) { const kept = Boolean(body().kept); for (const t of Object.values(trees)) t.nodes = t.nodes.map((n) => n.id === id ? { ...n, kept } : n); return send({ updated: true }); }
      if (kind === 'lenses') { if (id === 'pins') pinned = body().lensIds ?? []; if (sub === 'kinds') { const l = LENSES.find((x) => x.id === id); if (l) { l.kinds = body().kinds; l.kindsGuessed = false; } } return send({ items: LENSES, pinned }); }
      if (kind === 'runs' && id.startsWith('go-')) {
        const t = trees[id.slice(3)], past = Date.now() - launched - thinkMs, landed = Math.max(0, Math.min(3, Math.floor(past / 900)));
        if (past > 0) { t.nodes = [seed, ...ROOTS.slice(0, landed)]; t.run = { ...(t.run ?? run({ id, treeId: id.slice(3) })), phase: past < 900 ? 'origin' : 'spread', landed, revision: 2 + landed + (past < 900 ? 0 : 1) }; }
        const now = { ...t.run, ...(past > 3600 ? { status: 'Done' } : {}) };
        if (past > 3600) t.run = null;
        return sub === 'stream' ? route.fulfill({ status: 200, contentType: 'text/event-stream', body: `event: snapshot\ndata: ${JSON.stringify(now)}\n\n${past > 3600 ? 'event: done\ndata: {}\n\n' : ''}` }) : send({ run: now });
      }
      if (kind === 'runs') return sub === 'stream' ? route.fulfill({ status: 200, contentType: 'text/event-stream', body: `event: snapshot\ndata: ${JSON.stringify(trees['t-run'].run)}\n\n` }) : send({ run: trees['t-run'].run });
      if (kind === 'works') return id === 'by-site' || id === 'by-entry' ? send(id === 'by-entry' ? null : handoff('w-web')) : sub === 'plan' ? send({ markdown: `# 问人数的选择器\n\n| 项 | 内容 |\n| --- | --- |\n| 版本 | V1 |\n\n## 项目目的\n\n${TEXT.service[0]}` }) : method === 'GET' ? send(handoff(id)) : send({ work: WORKS.find((w) => w.id === id) });
      return send({ updated: true, settled: true, work: WORKS[0] });
    }
    if (/document-store\/stores\/[^/]+\/entries/.test(url.pathname)) { const s = at[1]; return send({ items: entries.filter((e) => e.storeId === s), total: 2, page: 1, pageSize: 30 }); }
    if (url.pathname.startsWith('/api/document-store/stores')) return send({ items: url.searchParams.get('scope') === 'team' ? [] : stores, total: stores.length });
    if (url.pathname.includes('plan-intake')) return send({ checks: [{ id: 'c1', category: '安全', text: '权限控制：谁能看、谁能改写清楚了' }, { id: 'c2', category: '数据', text: '旧数据怎么办写清楚了' }], notifies: [{ name: '产品评审群', channel: 'wecom', mentionAll: true }] });
    if (url.pathname.includes('/changelog/')) return send({ fragments: [], releases: [], items: [], dataSourceAvailable: false, hasMore: false });
    /* 海报在涌现页里就画：一个默认生图模型、两种尺寸，画一张要 1.5 秒 */
    if (url.pathname.startsWith('/api/visual-agent/image-gen/models')) return send([{ id: 'pool-image', code: 'fixture-image', name: '示例生图', modelType: 'generation', resolutionType: 'LogicalModel', isDefault: true, priority: 1, models: [{ healthStatus: 'Healthy', priority: 1 }] }]);
    if (url.pathname.startsWith('/api/visual-agent/image-gen/adapter-info')) return send(posterAdaptive ? { matched: true, sizesNotApplicable: true } : { matched: true, sizesByResolution: { '1k': [{ size: '1024x1024', aspectRatio: '1:1' }, { size: '832x1248', aspectRatio: '2:3' }] } });
    if (/workspaces\/ws\/image-gen\/runs$/.test(url.pathname) && method === 'POST') {
      drawnAt = Date.now();
      drawnSize = body().size;
      posterKey = body().targetKey;
      if (posterSubmitMs) await new Promise((resolve) => setTimeout(resolve, posterSubmitMs));
      return send({ runId: 'run-poster' });
    }
    if (url.pathname.endsWith('/image-gen/runs/run-poster')) {
      const done = !posterDrawing();
      return send({ run: { id: 'run-poster', status: done ? 'Completed' : 'Running', createdAt: new Date(drawnAt).toISOString() }, items: done ? [{ url: PICTURE }] : [] });
    }
    if (/workspaces\/ws/.test(url.pathname)) {
      const canvas = posterDrawing() ? { payloadJson: JSON.stringify({ schemaVersion: 1, elements: [{ id: posterKey, kind: 'image', status: 'running', runId: 'run-poster' }] }) } : null;
      const assets = drawnAt && !posterDrawing() ? [{ id: 'a1', url: PICTURE, createdAt: AT, prompt: drawnSize }] : [];
      return send({ workspace: { id: 'ws', title: '海报', emergenceWorkId: 'w-poster' }, assets, messages: [], canvas });
    }
    return send({ items: [], total: 0, tags: [], folders: [], teams: [], categories: [], list: [], runtimes: [], models: [], styles: [], options: [] });
  });
}
