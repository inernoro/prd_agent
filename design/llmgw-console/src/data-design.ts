// 演示数据：全部为虚构的型号用量、供应方、密钥指纹与请求，不调用任何真实模型或上游。
// 所有请求在浏览器内由下面的 fetch 合成响应；完整密钥从不出现，只有头尾指纹。
type Json = Record<string, unknown> | unknown[] | null

const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data }), { headers: { 'Content-Type': 'application/json' } })

const M = (o: Record<string, unknown>) => ({
  name: null, protocol: null, price: null, priceSource: '上游返回', priceStaleDays: 0, keyMode: 'inherit', authority: 'gateway', enabled: true,
  calls7d: 0, successRate: null, p95Ms: null, imageGen: false, publicModels: [], alert: null, ...o,
})
const OPENAI_FP = 'sk-proj-…7Q2f'
const OR_FP = 'sk-or-v1-…9c2a'
const models = [
  M({ id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', modelName: 'gpt-5.6-sol', provider: 'OpenAI', capabilities: ['对话', '代码', '工具调用', '图像输入'], price: { input: 4, output: 20, cachedInput: 0.4 }, priceSource: '人工录入', priceStaleDays: 64, keyFingerprint: OPENAI_FP, calls7d: 1284, successRate: 99.2, p95Ms: 4100, publicModels: ['gpt-5.6-sol', 'map-default-chat'] }),
  M({ id: 'gpt-5.1', name: 'GPT-5.1', modelName: 'gpt-5.1', provider: 'OpenAI', capabilities: ['对话'], keyFingerprint: OPENAI_FP, calls7d: 2512, successRate: 98.9, p95Ms: 3600, publicModels: ['gpt-5.1'] }),
  M({ id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', modelName: 'gpt-5.6-terra', provider: 'OpenAI', capabilities: ['对话'], keyFingerprint: OPENAI_FP, calls7d: 314, successRate: 99.7, p95Ms: 2900, publicModels: ['gpt-5.6-terra'] }),
  M({ id: 'gpt-5.5', name: 'GPT-5.5', modelName: 'gpt-5.5', provider: 'OpenAI', capabilities: ['对话', '工具调用'], price: { input: 2.5, output: 10, cachedInput: 0.25 }, keyMode: 'own', keyFingerprint: 'sk-proj-…a91c', calls7d: 742, successRate: 99.5, p95Ms: 3200 }),
  M({ id: 'gpt-4o-mini', modelName: 'gpt-4o-mini', provider: 'OpenAI', capabilities: ['对话', '图像输入'], price: { input: 0.15, output: 0.6 }, keyFingerprint: OPENAI_FP, calls7d: 19, successRate: 100, p95Ms: 1100 }),
  M({ id: 'gpt-4.1-mini', modelName: 'gpt-4.1-mini', provider: 'OpenAI', capabilities: ['对话'], price: { input: 0.4, output: 1.6 }, keyFingerprint: OPENAI_FP, authority: 'pending', calls7d: 1, successRate: 100, p95Ms: 900 }),
  M({ id: 'gpt-image-2', name: 'GPT Image 2', modelName: 'gpt-image-2', provider: 'OpenAI', capabilities: ['图片生成'], protocol: 'OpenAI', price: { perCall: 0.04 }, priceSource: '人工录入', keyMode: 'own', keyFingerprint: 'sk-proj-…e04d', calls7d: 87, successRate: 97.7, p95Ms: 18000, imageGen: true, publicModels: ['gpt-image-2'] }),
  M({ id: 'gpt-audio', name: 'GPT Audio', modelName: 'gpt-audio', provider: 'OpenAI', capabilities: ['语音识别'], price: { input: 2.5, output: 10 }, keyFingerprint: OPENAI_FP, calls7d: 46, successRate: 100, p95Ms: 2100, publicModels: ['gpt-audio'] }),
  M({ id: 'text-embedding-3-large', modelName: 'text-embedding-3-large', provider: 'OpenAI', capabilities: ['向量'], price: { input: 0.13, output: null }, keyFingerprint: OPENAI_FP, calls7d: 6103, successRate: 100, p95Ms: 300 }),
  M({ id: 'dall-e-3', modelName: 'dall-e-3', provider: 'OpenAI', capabilities: ['图片生成'], price: { perCall: 0.04 }, keyFingerprint: OPENAI_FP, enabled: false, imageGen: true }),
  M({ id: 'anthropic/claude-sonnet-5', name: 'Claude Sonnet 5', modelName: 'anthropic/claude-sonnet-5', provider: 'OpenRouter', capabilities: ['对话', '代码', '工具调用'], protocol: 'Anthropic', price: { input: 3, output: 15, cachedInput: 0.3 }, keyFingerprint: OR_FP, calls7d: 1108, successRate: 99.1, p95Ms: 5400, publicModels: ['claude-sonnet-5'] }),
  M({ id: 'openai/gpt-6.3-astra', modelName: 'openai/gpt-6.3-astra', provider: 'OpenRouter', capabilities: ['对话'], protocol: 'OpenAI', keyFingerprint: OR_FP, calls7d: 300, successRate: 56, p95Ms: 400, alert: '上游拒绝 132 次', publicModels: ['gpt-6.3-astra'] }),
  M({ id: 'google/gemini-3-pro', name: 'Gemini 3 Pro', modelName: 'google/gemini-3-pro', provider: 'OpenRouter', capabilities: ['对话', '图像输入'], protocol: 'OpenAI', price: { input: 1.25, output: 10 }, keyFingerprint: OR_FP, calls7d: 58, successRate: 100, p95Ms: 4800 }),
  M({ id: 'deepseek/deepseek-v4', modelName: 'deepseek/deepseek-v4', provider: 'OpenRouter', capabilities: ['对话', '代码'], protocol: 'OpenAI', price: { input: 0.27, output: 1.1 }, keyFingerprint: OR_FP, authority: 'pending', calls7d: 12, successRate: 100, p95Ms: 2200 }),
]
const modelsResponse = {
  total: 125, providers: 2, enabled: 118, unpriced: 64, pending: 9, disabled: 7, syncedAt: '3 分钟前', models,
  groups: [
    { provider: 'OpenAI', letter: 'O', tone: 'a', modelCount: 121, keyStatus: 'ok', lastCall: '3 分钟前', alert: null, hiddenCount: 111 },
    { provider: 'OpenRouter', letter: 'R', tone: 'b', modelCount: 4, keyStatus: 'ok', lastCall: '1 分钟前', alert: '16:00 起上游拒绝 132 次', hiddenCount: 0 },
  ],
}

const providers = [
  { id: 'openai', name: 'OpenAI', letter: 'O', tone: 'a', host: 'api.openai.com', keyFingerprint: OPENAI_FP, keyStatus: 'ok', keyRecordedAt: '2026/09/02', keyRecordedBy: '林舟',
    verify: { state: 'ok', text: '验证通过', at: '今天 04:30', ms: 182 }, models: 121, ownKeyModels: 2, calls24h: 9812, successRate24h: 99.1, status: 'on',
    keyHistory: [{ fingerprint: OPENAI_FP, from: '09/02', to: null, note: '当前使用 · 替换后测试 10/10 通过' }, { fingerprint: 'sk-proj-…1b8e', from: '06/10', to: '09/02', note: '已替换' }] },
  { id: 'openrouter', name: 'OpenRouter', letter: 'R', tone: 'b', host: 'openrouter.ai', keyFingerprint: OR_FP, keyStatus: 'ok', keyRecordedAt: '2026/11/08', keyRecordedBy: '林舟',
    verify: { state: 'err', text: '403 被上游拒绝', at: '16:02 起 · 连续 132 次', ms: null }, models: 4, ownKeyModels: 0, calls24h: 312, successRate24h: 56, status: 'err',
    keyHistory: [{ fingerprint: OR_FP, from: '11/08', to: null, note: '当前使用' }] },
  { id: 'deepseek', name: 'DeepSeek', letter: 'D', tone: 'a', host: 'api.deepseek.com', keyFingerprint: null, keyStatus: 'unreadable', keyRecordedAt: null, keyRecordedBy: null,
    verify: { state: 'unreadable', text: '密钥无法解密', at: '服务端加密密钥已更换', ms: null }, models: 6, ownKeyModels: 0, calls24h: 0, successRate24h: null, status: 'on', keyHistory: [] },
  { id: 'moonshot', name: 'Moonshot', letter: 'M', tone: 'b', host: 'api.moonshot.cn', keyFingerprint: null, keyStatus: 'missing', keyRecordedAt: null, keyRecordedBy: null,
    verify: { state: 'missing', text: '未配置密钥', at: null, ms: null }, models: 0, ownKeyModels: 0, calls24h: null, successRate24h: null, status: 'new', keyHistory: [] },
]

const hostOf = (id: string) => (providers.find(p => p.id === id)?.host ?? 'api.openai.com')
function keyCheck(providerId: string, scenario: string) {
  const host = hostOf(providerId)
  if (scenario === 'fail') {
    return { passed: false, elapsedMs: 640, candidateFingerprint: 'sk-or-v1-…0d1e', steps: [
      { id: 'connect', label: `连接 ${host}`, state: 'ok', result: '241 ms' },
      { id: 'auth', label: '鉴权与额度', state: 'err', result: '401', reason: '上游拒绝了这把密钥：密钥不存在或已被撤销。', next: '到上游后台确认密钥是否复制完整、是否属于当前账号，再重新粘贴。' },
      { id: 'models', label: '读取型号列表', state: 'skip', result: '已跳过' },
      { id: 'invoke', label: '试调用', state: 'skip', result: '已跳过' },
    ] }
  }
  return { passed: true, elapsedMs: 1600, candidateFingerprint: providerId === 'openrouter' ? 'sk-or-v1-…5f3a' : 'sk-proj-…Xk3m', steps: [
    { id: 'connect', label: `连接 ${host}`, state: 'ok', result: '182 ms' },
    { id: 'auth', label: '鉴权与额度', state: 'ok', result: '账户可用' },
    { id: 'models', label: '读取型号列表', state: 'ok', result: providerId === 'openrouter' ? '覆盖 4 / 4 个启用型号' : '132 个 · 覆盖 119 / 119 个启用型号' },
    { id: 'invoke', label: providerId === 'openrouter' ? '试调用 openai/gpt-6.3-astra' : '试调用 gpt-5.1', state: 'ok', result: '首字 0.8 s · $0.00002' },
  ] }
}

const TOP10 = ['text-embedding-3-large', 'gpt-5.1', 'gpt-5.6-sol', 'gpt-5.5', 'gpt-5.6-terra', 'gpt-image-2', 'gpt-audio', 'gpt-5.6-luna', 'gpt-4o-mini', 'gpt-4.1-mini']
const ms = [190, 840, 1210, 980, 760, 6400, 0, 690, 520, 450]
function item(i: number) {
  const model = TOP10[i]
  return model === 'gpt-audio'
    ? { model, state: 'err', ms: null, status: 404, reason: '新密钥所属的项目没有开通这个型号。公开模型 gpt-audio 会按路由策略切到备用线路；没有备用线路时，给它单独配一把专属密钥，或在 OpenAI 后台开通。' }
    : { model, state: 'ok', ms: ms[i], status: 200 }
}
function rotation(id: string, done: number) {
  const items = Array.from({ length: done }, (_, i) => item(i))
  const failed = items.filter(x => x.state === 'err').length
  return { id, scope: 'top', total: 10, done, passed: done - failed, failed, elapsedMs: Math.round(done * 2.6 * 1000), costUsd: +(done * 0.0002).toFixed(4),
    coverage: '近 7 天调用量前 10 的型号，占调用的 92%', oldFingerprint: OPENAI_FP, newFingerprint: 'sk-proj-…Xk3m', finished: done >= 10, items }
}
let liveDone = 0

const overview = {
  range: '24h',
  kpis: [
    { key: 'req', label: '请求量', value: '12,480', delta: '较前一日 +8.2%', series: [31, 35, 30, 42, 38, 45, 52, 61, 58, 66, 70, 64, 72, 69, 75, 80] },
    { key: 'succ', label: '成功率', value: '98.7', unit: '%', delta: '较前一日 -0.6%', tone: 'err', series: [99, 99.1, 98.9, 99, 99.2, 98.8, 99, 98.1, 97.2, 98.3, 98.9, 99, 98.7] },
    { key: 'p95', label: 'P95 耗时', value: '4.21', unit: 's', delta: '较前一日 -0.3 s', tone: 'ok', series: [4.6, 4.4, 4.5, 4.3, 4.4, 4.2, 4.1, 4.3, 4.2, 4.0, 4.2, 4.21] },
    { key: 'ids', label: '活跃调用身份', value: '37', delta: '12 个调用方', series: [20, 22, 25, 24, 28, 30, 33, 31, 35, 37] },
    { key: 'tok', label: 'Token', value: '25.0', unit: 'M', delta: '缓存节省 $243', series: [12, 14, 15, 18, 17, 20, 22, 21, 24, 25] },
    { key: 'cost', label: '估算费用', value: '$62.94', delta: '仅 22% 调用可计价', tone: 'warn', series: [20, 24, 28, 31, 35, 40, 44, 50, 57, 62] },
  ],
  traffic: [300, 320, 290, 280, 310, 330, 360, 420, 520, 610, 640, 600, 650, 700, 680, 720, 690, 640, 560, 480, 420, 380, 350, 330].map((v, i) => ({ ok: v, err: i === 16 ? 74 : i === 17 ? 58 : Math.round(v * 0.008) })),
  todos: [
    { tone: 'err', title: 'OpenRouter 拒绝请求', desc: '132 次 403，影响 map-quick-creation', when: '16:00 起', to: '#/platforms?open=replace-openrouter' },
    { tone: 'warn', title: '64 个型号没有价格', desc: '78% 的调用费用无法估算', when: '持续', to: '#/models?status=unpriced' },
    { tone: 'warn', title: '旧共享密钥仍在使用', desc: '2 个调用方未迁移，尚未设置撤销时间', when: '25 分钟前', to: '#/service-keys' },
  ],
  recent: [
    { time: '04:51:05', caller: 'map-quick-creation', model: 'openai/gpt-6.3-astra', ok: false, result: '403 上游拒绝', ms: '0.42 s', cost: '—' },
    { time: '04:50:47', caller: 'map-defect-agent', model: 'gpt-5.6-sol', ok: true, result: '200', ms: '2.40 s', cost: '$0.012' },
    { time: '04:50:12', caller: 'map-emergence', model: 'gpt-5.1', ok: true, result: '200', ms: '1.92 s', cost: '未知' },
    { time: '04:49:58', caller: 'deepaudit', model: 'claude-sonnet-5', ok: true, result: '200', ms: '5.12 s', cost: '$0.031' },
    { time: '04:49:12', caller: 'map-quick-creation', model: 'openai/gpt-6.3-astra', ok: false, result: '403 上游拒绝', ms: '0.39 s', cost: '—' },
    { time: '04:48:40', caller: 'map-emergence', model: 'text-embedding-3-large', ok: true, result: '200', ms: '0.21 s', cost: '$0.000' },
  ],
  distribution: {
    caller: [{ name: 'map-emergence', pct: 41 }, { name: 'map-defect-agent', pct: 22 }, { name: 'deepaudit', pct: 14 }, { name: 'map-quick-creation', pct: 9 }, { name: '其他 8 个调用方', pct: 14 }],
    model: [{ name: 'text-embedding-3-large', pct: 38 }, { name: 'gpt-5.1', pct: 21 }, { name: 'gpt-5.6-sol', pct: 13 }, { name: 'claude-sonnet-5', pct: 11 }, { name: '其他 21 个型号', pct: 17 }],
    identity: [{ name: 'u-3f81', pct: 18 }, { name: 'u-a02c', pct: 12 }, { name: 'u-77e0', pct: 9 }, { name: '其他 34 个身份', pct: 61 }],
    key: [{ name: 'MAP runtime 生产', pct: 57 }, { name: 'CDS DeepAudit 代码审查', pct: 14 }, { name: 'MAP 内部 Agent 快速接入', pct: 12 }, { name: '其他 12 把密钥', pct: 17 }],
  },
  trust: { priced: 1300, unpriced: 4700, unreconciled: 6100 },
  health: { latencyMs: 38, version: 'main · 69d607f', upstreams: [{ name: 'OpenAI', ok: true }, { name: 'OpenRouter', ok: false }] },
}

const K = (o: Record<string, unknown>) => ({ protocols: 4, scopes: ['invoke'], rotation: '未轮换', cidr: '不限', rpm: '不限速', creator: '林舟', createdAt: '2026/09/14', ...o })
const serviceKeys = {
  total: 82, valid: 15, external: 4, attention: 9, expired: 3,
  coverage: [{ label: 'runtime', ok: true }, { label: '发布 Gate', ok: false }, { label: 'Canary', ok: false }, { label: '外部平台', ok: false }],
  keys: [
    K({ id: 'k-runtime', name: 'MAP runtime 生产', prefix: 'gwk_pr0d…9aQe', client: 'map-runtime', env: '生产', source: 'MAP', uses: ['map-emergence', 'map-defect-agent', 'map-report'], scopes: ['invoke', 'route:read'], team: '租户级', lastUsed: '刚刚', expires: '不过期', status: 'ok' }),
    K({ id: 'k-canary', name: 'Canary 灰度探针', prefix: 'gwk_cn4r…77Lm', client: 'map-canary', env: '生产', source: 'MAP', uses: ['map-canary'], protocols: 1, team: '平台研发', lastUsed: '1 分钟前', expires: '不过期', status: 'ok', rpm: '60 / 分钟' }),
    K({ id: 'k-agent', name: 'MAP 内部 Agent 快速接入', prefix: 'gwk_U9om…Bv5Q', client: 'map-internal-agent', env: '测试', source: '外部', uses: ['map-internal-agent'], team: 'MAP 默认团队', lastUsed: '12 分钟前', expires: '12/31', status: 'ok', rotation: '等待客户端切换' }),
    K({ id: 'k-1215', name: 'MAP 专用开发 · 项目验收 1215', prefix: 'gwk_MEm…F761', client: 'map-isolated-1215a', env: '测试', source: '外部', uses: ['map-isolated-1215a'], scopes: ['invoke', 'route:read'], team: '租户级', lastUsed: '3 天前', expires: '4 天后', status: 'soon' }),
    K({ id: 'k-audit', name: 'CDS DeepAudit 代码审查', prefix: 'gwk_6uL…S2Ka', client: 'deepaudit', env: '预发布', source: '外部', uses: ['deepaudit', 'deepaudit-embed'], protocols: 2, scopes: ['invoke', 'route:read', 'usage:read'], team: '平台研发', lastUsed: '4 天前', expires: '不过期', status: 'ok', cidr: '10.0.0.0/8' }),
    K({ id: 'k-od3', name: 'opendesign 验收 v3', prefix: 'gwk_r6v…XDJ1', client: 'opendesign-mvp', env: '测试', source: 'MAP', uses: ['od-chat', 'od-vision', 'od-image', 'od-agent', 'od-embed', 'od-rerank', 'od-intent'], team: '租户级', lastUsed: '3 个月前', expires: '不过期', status: 'idle' }),
    K({ id: 'k-od2', name: 'opendesign 验收 v2', prefix: 'gwk_e9Q…P2x7', client: 'opendesign-mvp', env: '测试', source: 'MAP', uses: ['od-chat', 'od-vision'], team: '租户级', lastUsed: '3 个月前', expires: '不过期', status: 'idle' }),
    K({ id: 'k-legacy', name: '旧共享密钥', prefix: 'gwk_leg…0001', client: null, env: null, source: '旧版', uses: [], scopes: ['*'], team: '租户级', lastUsed: '25 分钟前', expires: '未设置', status: 'legacy', rotation: '替换观察中' }),
  ],
}

const nativeFetch = window.fetch.bind(window)
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input), 'https://demo.invalid')
  const path = url.pathname.replace(/^.*?\/gw\//, '/gw/')
  const method = (init?.method ?? 'GET').toUpperCase()
  const body = (() => { try { return JSON.parse(String(init?.body ?? '{}')) as Record<string, string> } catch { return {} } })()
  if (path === '/gw/models' && url.searchParams.get('view') === 'console') return ok(modelsResponse)
  if (path === '/gw/platforms' && url.searchParams.get('view') === 'console') return ok(providers)
  let m = path.match(/^\/gw\/platforms\/([^/]+)\/api-key\/check$/)
  if (m && method === 'POST') { await new Promise(r => setTimeout(r, 350)); return ok(keyCheck(m[1], body.scenario ?? 'ok')) }
  m = path.match(/^\/gw\/platforms\/([^/]+)\/api-key$/)
  if (m && method === 'PUT') { liveDone = 0; return ok({ rotationTestId: 'rt-live' }) }
  m = path.match(/^\/gw\/key-rotation-tests\/([^/]+)$/)
  if (m) {
    if (m[1] === 'rt-done') return ok(rotation('rt-done', 10))
    if (m[1] === 'rt-frozen') return ok(rotation('rt-frozen', 6))
    liveDone = Math.min(10, liveDone + 1)
    return ok(rotation('rt-live', liveDone))
  }
  m = path.match(/^\/gw\/models\/(.+)\/tests$/)
  if (m && method === 'POST') {
    await new Promise(r => setTimeout(r, 300))
    return ok({ status: 200, firstTokenMs: 620, totalMs: 1840, tokens: 21, costUsd: 0.0002, text: '你好，有什么可以帮你？', requestId: 'req_8f2c41…d07a', keyFingerprint: OPENAI_FP, route: `${decodeURIComponent(m[1])} → OpenAI` })
  }
  if (m) return ok([
    { trigger: '替换密钥后自动测试', state: 'ok', ms: 1210, at: '今天 04:30' },
    { trigger: '手动测试', state: 'ok', ms: 980, at: '昨天 18:12 · 林舟' },
    { trigger: '手动测试', state: 'err', ms: 40, at: '10/15 · 林舟', detail: '429 触发上游限速' },
  ])
  if (path === '/gw/overview/console') return ok(overview)
  if (path === '/gw/service-keys' && url.searchParams.get('view') === 'console') return ok(serviceKeys)
  if (url.origin !== 'https://demo.invalid' && !path.startsWith('/gw/')) return nativeFetch(input, init)
  return ok(null as Json)
}
export {}
