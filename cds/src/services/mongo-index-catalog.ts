/**
 * 待建索引：CDS 比对「索引清单」与库里实际索引，人点确定后由 CDS 代为执行。
 *
 * ## 为什么这样做，而不是放回部署链路
 *
 * 2026-09-15 撤掉过一个 cds-compose 里跑 `scripts/mongodb-indexes.js` 的一次性容器
 * （守卫 tests/services/compose-no-index-job.test.ts）。撤掉的原因有两条：
 *   1. CDS 的 compose 解析把挂了源码目录的一次性容器当成应用服务，等一个永远不会开的端口，
 *      重新导入就失败，并连坐拖住依赖它的 api；
 *   2. api 的启动被挂在索引脚本成功退出之上——索引冲突直接变成「应用起不来」，
 *      这正是 no-auto-index 规则要防的事。
 *
 * 本模块避开这两条：它不是 compose 服务、不进部署链路、不和任何容器的启动绑定；
 * 只在有人打开分支「待建索引」并点确定时，由 CDS 控制面进 Mongo 基础设施容器执行。
 * 建索引失败只影响这一次执行记录，不影响任何服务的启动。
 *
 * ## 怎么读清单而不执行清单
 *
 * 清单是一份可直接给 mongosh 跑的脚本，里面除了 createIndex 还有数据修补（updateMany）
 * 和旧索引清理（dropIndex / collMod）。CDS 只负责「建缺的索引」，所以把整份脚本包进一个
 * 函数，用参数 `db` 遮住真实库，传进一个只记录调用的假库：
 *   - createIndex / createIndexes → 记为「声明的索引」
 *   - 其他写操作 → 记为「其他维护步骤」，CDS 不执行，只在页面上如实说出来
 * 提取在 Mongo 容器里的 mongosh 中跑（和 DBA 手动跑时同一信任边界），不在 CDS 进程里执行仓库代码。
 * 同一段 JS 在单测里用 node:vm 跑真实清单，保证提取结果覆盖到每一条声明。
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { githubExpressLocked } from './github-express-policy.js';
import type { StateService } from './state.js';
import { runDockerExec } from '../routes/infra-data.js';
import { resolveBranchMongoConnection, type BranchMongoConnection, type DbProbeExec } from './db-probe.js';
import { buildSecureMongoDockerInvocation, redactSecretValues } from './secure-database-cli.js';

export const INDEX_CATALOG_RELATIVE_PATH = 'scripts/mongodb-indexes.js';
/** 超过这个文档数按「大表」提示：建索引期间持续占用 IO / CPU。 */
export const LARGE_COLLECTION_DOCS = 1_000_000;
export const MEDIUM_COLLECTION_DOCS = 100_000;

// ───────────────────────── 在 mongosh 里跑的 JS（也供单测用 vm 跑） ─────────────────────────

/** 只记录调用的假库。任何没列出的集合方法都按「其他维护步骤」记一笔并返回空结果。 */
export const FAKE_DB_SOURCE = String.raw`
function __cdsMakeFakeDb(out) {
  const cursor = () => {
    const c = { toArray: () => [], forEach: () => {}, map: () => [], next: () => null, hasNext: () => false,
      count: () => 0, itcount: () => 0, limit: () => c, sort: () => c, project: () => c, skip: () => c };
    return c;
  };
  const collections = {};
  const coll = (name) => {
    if (collections[name]) return collections[name];
    // 模拟「空库上建索引都成功」：getIndexes 返回本集合已声明的索引，清单里的事后校验因此成立。
    const created = [{ v: 2, key: { _id: 1 }, name: '_id_' }];
    const base = {
      getName: () => name,
      createIndex: (keys, options) => {
        const o = options || {};
        out.indexes.push({ collection: name, keys: keys, options: o });
        const idxName = o.name || Object.keys(keys).map((f) => f + '_' + keys[f]).join('_');
        created.push(Object.assign({ v: 2 }, o, { key: keys, name: idxName }));
        return idxName;
      },
      createIndexes: (list, options) => { (list || []).forEach((k) => base.createIndex(k, options)); return []; },
      getIndexes: () => created.slice(), find: cursor, aggregate: cursor, findOne: () => null,
      countDocuments: () => 0, estimatedDocumentCount: () => 0, count: () => 0, distinct: () => [], stats: () => ({}),
    };
    const proxy = new Proxy(base, {
      get(t, p) {
        if (p in t) return t[p];
        if (typeof p !== 'string') return undefined;
        return () => { out.otherSteps.push({ collection: name, op: p }); return {}; };
      },
    });
    collections[name] = proxy;
    return proxy;
  };
  const dbBase = {
    getCollection: coll,
    getCollectionInfos: () => [],
    getCollectionNames: () => [],
    getName: () => '__cds_catalog__',
    runCommand: (cmd) => {
      const op = Object.keys(cmd || {})[0] || 'unknown';
      out.otherSteps.push({ collection: String((cmd && cmd[op]) || ''), op: 'runCommand:' + op });
      return { ok: 1 };
    },
    adminCommand: () => { out.otherSteps.push({ collection: '', op: 'adminCommand' }); return { ok: 1 }; },
    createCollection: (n) => { out.otherSteps.push({ collection: n, op: 'createCollection' }); return { ok: 1 }; },
  };
  const dbProxy = new Proxy(dbBase, {
    get(t, p) {
      if (p in t) return t[p];
      if (p === 'getSiblingDB') return () => dbProxy;
      if (typeof p !== 'string') return undefined;
      return coll(p);
    },
  });
  return dbProxy;
}
`;

/** 对着真实库逐条比对。纯读：getCollectionInfos / getIndexes / estimatedDocumentCount / aggregate。 */
export const INSPECT_SOURCE = String.raw`
function __cdsInspect(realDb, declared) {
  const BOOL_OPTIONS = ['unique', 'sparse'];
  const VALUE_OPTIONS = ['partialFilterExpression', 'expireAfterSeconds'];
  const j = (v) => JSON.stringify(v === undefined ? null : v);
  const nameOf = (keys, options) => (options && options.name) || Object.keys(keys).map((f) => f + '_' + keys[f]).join('_');
  const optionsMatch = (existing, options) =>
    BOOL_OPTIONS.every((o) => !!existing[o] === !!options[o]) &&
    VALUE_OPTIONS.every((o) => j(existing[o]) === j(options[o]));
  const clip = (v) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s && s.length > 60 ? s.slice(0, 60) + '…' : s; };
  const cache = {};
  const seen = {};
  const items = [];
  for (const d of declared) {
    const options = d.options || {};
    const name = nameOf(d.keys, options);
    const id = d.collection + '.' + name;
    if (seen[id]) continue;
    seen[id] = true;
    const r = { id: id, collection: d.collection, name: name, keys: d.keys, options: options,
      unique: !!options.unique, status: 'missing', collectionExists: false, docCount: 0 };
    try {
      if (!(d.collection in cache)) {
        const exists = realDb.getCollectionInfos({ name: d.collection }).length > 0;
        const c = realDb.getCollection(d.collection);
        cache[d.collection] = exists ? { indexes: c.getIndexes(), count: Number(c.estimatedDocumentCount()) || 0 } : null;
      }
      const info = cache[d.collection];
      if (info) {
        r.collectionExists = true;
        r.docCount = info.count;
        const byName = info.indexes.find((i) => i.name === name);
        const byKey = info.indexes.find((i) => j(i.key) === j(d.keys) && i.name !== name && optionsMatch(i, options));
        if (byName && j(byName.key) === j(d.keys) && optionsMatch(byName, options)) {
          r.status = 'present';
        } else if (byName) {
          r.status = 'conflict';
          r.conflict = '库里已有同名索引 ' + name + '，但键或选项与清单不同（现有：' + clip(byName.key) + (byName.unique ? '，唯一' : '') + '）';
        } else if (byKey) {
          r.status = 'conflict';
          r.conflict = '同样的键已经以另一个名字 ' + byKey.name + ' 建过了，MongoDB 不允许再建一个同键索引';
        }
      }
      if (r.status === 'missing' && r.unique) {
        if (!r.collectionExists || r.docCount === 0) {
          r.duplicateCheck = 'clean';
        } else {
          const fields = Object.keys(d.keys);
          const group = {};
          fields.forEach((f, i) => { group['f' + i] = '$' + f; });
          const pipeline = [];
          if (options.partialFilterExpression) pipeline.push({ $match: options.partialFilterExpression });
          if (options.sparse) pipeline.push({ $match: { $and: fields.map((f) => ({ [f]: { $exists: true } })) } });
          pipeline.push({ $group: { _id: group, count: { $sum: 1 } } }, { $match: { count: { $gt: 1 } } }, { $limit: 5 });
          try {
            const groups = realDb.getCollection(d.collection).aggregate(pipeline, { allowDiskUse: true, maxTimeMS: 60000 }).toArray();
            if (groups.length > 0) {
              r.duplicateCheck = 'duplicates';
              r.duplicateGroups = groups.map((g) => ({
                values: fields.map((f, i) => f + '=' + clip(g._id ? g._id['f' + i] : null)), count: Number(g.count) || 0 }));
            } else {
              r.duplicateCheck = 'clean';
            }
          } catch (e) {
            r.duplicateCheck = 'failed';
            r.duplicateError = String((e && e.message) || e).slice(0, 300);
          }
        }
      }
    } catch (e) {
      r.status = 'error';
      r.error = String((e && e.message) || e).slice(0, 300);
    }
    items.push(r);
  }
  return items;
}
`;

/** 包住清单：用函数参数 db 遮住真实库，清单里的所有 db.xxx 都落到假库上。 */
export function buildCatalogExtractionSource(catalogSource: string, outVar = '__cdsCatalog'): string {
  return [
    FAKE_DB_SOURCE,
    `const ${outVar} = { indexes: [], otherSteps: [], error: null };`,
    'try {',
    '  (function (db) {',
    catalogSource,
    `  })(__cdsMakeFakeDb(${outVar}));`,
    '} catch (e) {',
    `  ${outVar}.error = String((e && e.message) || e).slice(0, 500);`,
    '}',
  ].join('\n');
}

/** 在 mongosh 里跑的完整比对脚本：先提取清单，再对真实 db 比对，最后一行打印 JSON。 */
export function buildPlanScript(catalogSource: string, indexId?: string): string {
  return [
    buildCatalogExtractionSource(catalogSource),
    INSPECT_SOURCE,
    // Filter before inspecting any real collection. Never scan unrelated collections
    // for duplicate keys when reviewing one non-unique maintenance operation.
    ...(indexId === undefined ? [] : [
      `const __cdsId = ${JSON.stringify(indexId)};`,
      'const one = __cdsCatalog.indexes.filter(d => {',
      '  const name = d.options.name || Object.keys(d.keys).map(k => k + "_" + d.keys[k]).join("_");',
      '  return d.collection + "." + name === __cdsId;',
      '});',
      'if (one.length !== 1 || Object.keys(one[0].options).some(k => !["name", "partialFilterExpression"].includes(k))) throw new Error("ineligible index");',
      'const collectionUUID = db.getCollectionInfos({ name: one[0].collection })[0]?.info?.uuid;',
      'if (!collectionUUID) throw new Error("missing collection identity");',
      '__cdsCatalog.indexes = one;',
    ]),
    'let __cdsVersion = null;',
    'try { __cdsVersion = db.version(); } catch (e) { __cdsVersion = null; }',
    'print("CDSIDX_PLAN " + JSON.stringify({',
    '  dbName: db.getName(), serverVersion: __cdsVersion,',
    '  catalogError: __cdsCatalog.error, otherSteps: __cdsCatalog.otherSteps,',
    '  declared: __cdsCatalog.indexes.length,',
    ...(indexId === undefined ? [] : ['  collectionUUID: String(collectionUUID),']),
    '  items: __cdsInspect(db, __cdsCatalog.indexes),',
    '}));',
  ].join('\n');
}

/** 建一条索引的 eval。参数全部经 JSON 序列化嵌入，不拼接任何来自用户的字符串。 */
export function buildApplyEval(item: Pick<IndexPlanItem, 'collection' | 'keys' | 'options'>, expectedUUID?: string): string {
  return [
    'try {',
    ...(expectedUUID ? [
      `  if (String(db.getCollectionInfos({name:${JSON.stringify(item.collection)}})[0]?.info?.uuid) !== ${JSON.stringify(expectedUUID)}) throw new Error("collection changed");`,
    ] : []),
    `  const r = db.getCollection(${JSON.stringify(item.collection)}).createIndex(${JSON.stringify(item.keys)}, ${JSON.stringify(item.options)});`,
    '  print("CDSIDX_DONE " + JSON.stringify(r));',
    '} catch (e) {',
    '  print("CDSIDX_FAIL " + JSON.stringify(String((e && e.message) || e).slice(0, 500)));',
    '}',
  ].join('\n');
}

// ───────────────────────── 判定（纯函数，可离线单测） ─────────────────────────

export type IndexItemStatus = 'present' | 'missing' | 'conflict' | 'error';

export interface RawIndexItem {
  id: string;
  collection: string;
  name: string;
  keys: Record<string, unknown>;
  options: Record<string, unknown>;
  unique: boolean;
  status: IndexItemStatus;
  collectionExists: boolean;
  docCount: number;
  duplicateCheck?: 'clean' | 'duplicates' | 'failed';
  duplicateGroups?: Array<{ values: string[]; count: number }>;
  duplicateError?: string;
  conflict?: string;
  error?: string;
}

export interface IndexPlanItem extends RawIndexItem {
  impact: 'none' | 'small' | 'medium' | 'large';
  impactText: string;
  /** true = 不允许点确定直接建，必须先按 nextStep 处理 */
  blocked: boolean;
  blockedReason?: string;
  nextStep?: string;
}

export interface IndexPlan {
  branchId: string;
  projectId: string;
  branch: string;
  profileId: string;
  dbName: string;
  serverVersion: string | null;
  checkedAt: string;
  catalogPath: string;
  catalogSha: string;
  catalogSource?: 'published' | 'branch' | 'project';
  /** 绑定本次人工核对的目标与索引定义，不含凭据或每次变化的文档数。 */
  revision: string;
  catalogError: string | null;
  totals: { declared: number; present: number; missing: number; ready: number; blocked: number };
  /** 只列没建好的（缺失 / 冲突 / 检查出错），已建好的只计数 */
  items: IndexPlanItem[];
  /** 清单里 CDS 不代为执行的步骤（数据修补、旧索引清理），按操作聚合 */
  otherSteps: Array<{ op: string; collections: string[] }>;
  headline: string;
}

function formatCount(n: number): string {
  if (n >= 10_000) return `约 ${Math.round(n / 10_000)} 万条`;
  return `${n} 条`;
}

export function judgeIndexItem(raw: RawIndexItem): IndexPlanItem {
  let impact: IndexPlanItem['impact'];
  let impactText: string;
  if (!raw.collectionExists) {
    impact = 'none';
    impactText = '集合还不存在，建索引即时完成';
  } else if (raw.docCount >= LARGE_COLLECTION_DOCS) {
    impact = 'large';
    impactText = `大表（${formatCount(raw.docCount)}），建索引期间持续占用 IO / CPU，可能数分钟，建议低峰期确认`;
  } else if (raw.docCount >= MEDIUM_COLLECTION_DOCS) {
    impact = 'medium';
    impactText = `${formatCount(raw.docCount)}，建索引约需数十秒，期间写入稍慢`;
  } else {
    impact = 'small';
    impactText = `${formatCount(raw.docCount)}，几秒内完成`;
  }
  const item: IndexPlanItem = { ...raw, impact, impactText, blocked: false };
  if (raw.status === 'conflict') {
    item.blocked = true;
    item.blockedReason = raw.conflict || '库里已有与清单冲突的索引';
    item.nextStep = '旧索引要先迁移：删旧建新之间会有无保护窗口，按 doc/guide.platform.mongodb-indexes.md 的「冲突处理」由有库权限的人处理后，再回来重新检查';
  } else if (raw.status === 'error') {
    item.blocked = true;
    item.blockedReason = `检查这个集合时出错：${raw.error || '未知错误'}`;
    item.nextStep = '点「重新检查」；仍失败时看分支日志里 Mongo 容器是否健康';
  } else if (raw.status === 'missing' && raw.unique && raw.duplicateCheck === 'duplicates') {
    const groups = raw.duplicateGroups || [];
    const sample = groups[0] ? `（例：${groups[0].values.join('，')} 出现 ${groups[0].count} 次）` : '';
    item.blocked = true;
    item.blockedReason = `这是唯一索引，但集合里已有 ${groups.length >= 5 ? '至少 5' : groups.length} 组重复数据${sample}，直接建会失败`;
    item.nextStep = `先清理 ${raw.collection} 里 ${Object.keys(raw.keys).join(' + ')} 相同的重复记录（每组只留一条，先确认业务上该留哪条），再点「重新检查」`;
  } else if (raw.status === 'missing' && raw.unique && raw.duplicateCheck === 'failed') {
    item.blocked = true;
    item.blockedReason = `这是唯一索引，但没能确认有没有重复数据：${raw.duplicateError || '查询失败'}`;
    item.nextStep = '稍后点「重新检查」；大表查重超时时可在低峰期再查';
  }
  return item;
}

export function summarizeOtherSteps(steps: Array<{ collection: string; op: string }>): IndexPlan['otherSteps'] {
  const byOp = new Map<string, Set<string>>();
  for (const s of steps || []) {
    const set = byOp.get(s.op) ?? new Set<string>();
    if (s.collection) set.add(s.collection);
    byOp.set(s.op, set);
  }
  return [...byOp.entries()].map(([op, cols]) => ({ op, collections: [...cols].sort() }));
}

export function indexPlanHeadline(totals: IndexPlan['totals'], catalogError: string | null): string {
  if (catalogError) return `索引清单没能完整读出来（${catalogError}），先修清单再执行。`;
  if (totals.missing === 0) return `清单里的 ${totals.declared} 条索引都已建好，没有待建项。`;
  if (totals.blocked === 0) return `${totals.missing} 条索引还没建，确认后可由 CDS 一次建完。`;
  if (totals.ready === 0) return `${totals.missing} 条索引还没建，全部需要先处理（重复数据或冲突），暂不能直接建。`;
  return `${totals.missing} 条索引还没建：${totals.ready} 条可以直接建，${totals.blocked} 条要先处理。`;
}

export function parsePlanOutput(stdout: string): {
  collectionUUID?: string;
  dbName: string; serverVersion: string | null; catalogError: string | null;
  otherSteps: Array<{ collection: string; op: string }>; declared: number; items: RawIndexItem[];
} {
  const line = stdout.split('\n').reverse().find((l) => l.startsWith('CDSIDX_PLAN '));
  if (!line) throw new Error('mongosh 没有返回比对结果');
  return JSON.parse(line.slice('CDSIDX_PLAN '.length));
}

// ───────────────────────── 执行面 ─────────────────────────

export interface IndexCatalogDeps {
  stateService: StateService;
  /** 仅限系统所有者单项审批。只读发布清单，规划、写入和回读都绑定同一容器。 */
  publishedApproval?: { projectId: string; indexId: string };
  /** 项目仓库根（分支没有 worktree 时退回这里读清单） */
  repoRoot: string;
  exec?: DbProbeExec;
  now?: () => Date;
  /** 测试注入；生产走库探测同口径的解析 */
  resolveConnection?: typeof resolveBranchMongoConnection;
}

export function readCatalogForBranch(deps: IndexCatalogDeps, branchId: string): { source: string; catalogPath: string; catalogSource: NonNullable<IndexPlan['catalogSource']> } {
  const branch = deps.stateService.getBranch(branchId);
  if (!branch) throw new Error(`分支不存在: ${branchId}`);
  // MAP's image-only main checkout may predate its GitHub receipt by months. The control-plane
  // release carries that repository's reviewed catalog. Never run a downloaded script or fall
  // back to a stale checkout when this asset is missing. Other projects cannot select it.
  const project = deps.stateService.getProject?.(branch.projectId);
  if (githubExpressLocked(project) && branch.branch === 'main') {
    const file = fileURLToPath(new URL(import.meta.url.endsWith('.ts')
      ? '../../../scripts/mongodb-indexes.js' : './map-index-catalog.txt', import.meta.url));
    let source = '';
    try { source = fs.readFileSync(file, 'utf8'); }
    catch { /* A missing published asset is a visible, blocking error, never a checkout fallback. */ }
    if (!source.trim()) throw new Error('当前 CDS 版本缺少已发布的 MAP 主干索引清单，请检查控制面构建产物。');
    return { source, catalogPath: file, catalogSource: 'published' };
  }
  const roots = [branch.worktreePath, deps.stateService.getProjectRepoRoot(branch.projectId, deps.repoRoot)];
  for (const [i, root] of roots.entries()) {
    if (!root) continue;
    const file = path.join(root, INDEX_CATALOG_RELATIVE_PATH);
    if (fs.existsSync(file)) return { source: fs.readFileSync(file, 'utf8'), catalogPath: file, catalogSource: i ? 'project' : 'branch' };
  }
  throw new Error(`这个项目没有索引清单（${INDEX_CATALOG_RELATIVE_PATH}）`);
}

async function runMongosh(
  exec: DbProbeExec, conn: BranchMongoConnection, extraArgs: string[], timeoutMs: number, maxBytes: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const args = [
    `mongodb://127.0.0.1:${conn.port}/${conn.dbName}`, '--quiet',
    ...(conn.user ? ['-u', conn.user, '--authenticationDatabase', conn.authSource] : []),
    ...extraArgs,
  ];
  const inv = buildSecureMongoDockerInvocation(conn.infraContainer, 'mongosh', args, conn.user ? conn.password : '');
  const r = await exec(inv.argv, inv.stdinPrefix, timeoutMs, maxBytes);
  const mask = (s: string): string => redactSecretValues(s, [conn.password]);
  return { code: r.code, stdout: r.stdout, stderr: mask(r.stderr || '') };
}

function lastLines(text: string, n = 3): string {
  return text.split('\n').map((l) => l.trim()).filter(Boolean).slice(-n).join(' ').slice(0, 400);
}

export async function planBranchIndexes(deps: IndexCatalogDeps, branchId: string): Promise<IndexPlan> {
  return (await inspectBranchIndexes(deps, branchId)).plan;
}

// 重新检查与真正建索引必须用同一份解析结果。连接只在服务端使用。
async function inspectBranchIndexes(deps: IndexCatalogDeps, branchId: string) {
  const exec = deps.exec || runDockerExec;
  const now = deps.now || (() => new Date());
  const branch = deps.stateService.getBranch(branchId);
  if (!branch) throw new Error(`分支不存在: ${branchId}`);
  const approval = deps.publishedApproval;
  if (approval && (branch.projectId !== approval.projectId || branch.branch !== 'main'
      || !githubExpressLocked(deps.stateService.getProject(branch.projectId)))) {
    throw new IndexApplyRejected('该主干没有随主控发布的可信清单。');
  }
  const { source, catalogSource } = readCatalogForBranch(deps, branchId);
  if (approval && catalogSource !== 'published') throw new IndexApplyRejected('未找到已发布的清单。');
  const { connection: resolved, reason } = await (deps.resolveConnection ?? resolveBranchMongoConnection)(deps.stateService, branchId, exec);
  if (!resolved) throw new Error(`连不上这条分支的 MongoDB：${reason}`);
  const connection = { ...resolved };
  if (approval) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(connection.infraContainer)) throw new IndexApplyRejected('容器名异常。');
    const target = await exec(['inspect', '--type', 'container', '--format', '{{.Id}}', connection.infraContainer], '', 10_000, 1024);
    if (target.code || !/^[a-f0-9]{64}$/.test(target.stdout.trim())) throw new IndexApplyRejected('无法固定容器身份。');
    connection.infraContainer = target.stdout.trim();
  }

  const tmp = `/tmp/cds-index-plan-${randomUUID().slice(0, 8)}.js`;
  const put = await exec(['exec', '-i', connection.infraContainer, 'sh', '-c', `cat > ${tmp}`], buildPlanScript(source, approval?.indexId), 20_000, 16 * 1024);
  if (put.code !== 0) throw new Error(`没能把比对脚本放进 Mongo 容器：${lastLines(put.stderr || put.stdout)}`);
  let run: { code: number; stdout: string; stderr: string };
  try {
    run = await runMongosh(exec, connection, [tmp], 10 * 60_000, 4 * 1024 * 1024);
  } finally {
    await exec(['exec', connection.infraContainer, 'rm', '-f', tmp], '', 10_000, 4 * 1024).catch(() => undefined);
  }
  if (run.code !== 0 && !run.stdout.includes('CDSIDX_PLAN ')) {
    throw new Error(`比对失败：${lastLines(run.stderr || run.stdout) || `mongosh 退出码 ${run.code}`}`);
  }
  const parsed = parsePlanOutput(run.stdout);
  if (approval && (run.code || !parsed.collectionUUID || parsed.dbName !== connection.dbName ||
      parsed.items.length !== 1 || parsed.items[0].id !== approval.indexId)) {
    throw new IndexApplyRejected('未能核实单项索引与目标集合。');
  }
  const judged = parsed.items.map(judgeIndexItem);
  const pending = judged.filter((i) => i.status !== 'present');
  const totals = {
    declared: judged.length,
    present: judged.length - pending.length,
    missing: pending.length,
    ready: pending.filter((i) => !i.blocked).length,
    blocked: pending.filter((i) => i.blocked).length,
  };
  const plan: IndexPlan = {
    branchId, projectId: branch.projectId, branch: branch.branch,
    profileId: connection.profileId, dbName: parsed.dbName || connection.dbName,
    serverVersion: parsed.serverVersion, checkedAt: now().toISOString(),
    catalogPath: INDEX_CATALOG_RELATIVE_PATH, catalogSource,
    catalogSha: createHash('sha256').update(source).digest('hex').slice(0, 12),
    revision: createHash('sha256').update(JSON.stringify([
      branch.projectId, branchId, branch.branch, connection.profileId,
      connection.infraContainer, connection.port, connection.dbName, parsed.dbName, catalogSource, source,
      parsed.items.map(({ id, collection, keys, options }) => [id, collection, keys, options]),
      ...(approval ? [parsed.collectionUUID] : []),
    ])).digest('hex'),
    catalogError: parsed.catalogError, totals, items: pending,
    otherSteps: summarizeOtherSteps(parsed.otherSteps),
    headline: indexPlanHeadline(totals, parsed.catalogError),
  };
  // A single-item comparison must not overwrite the project's full pending count.
  if (!approval) deps.stateService.setIndexPlanSummary({
    branchId, projectId: branch.projectId, branch: branch.branch, dbName: plan.dbName,
    checkedAt: plan.checkedAt, missing: totals.missing, ready: totals.ready, blocked: totals.blocked,
    catalogSha: plan.catalogSha,
  });
  if (approval && (plan.dbName !== connection.dbName || plan.catalogError ||
      deps.stateService.getBranch(branchId)?.projectId !== approval.projectId)) {
    throw new IndexApplyRejected('目标库或清单未能核实。');
  }
  return { plan, connection, expectedUUID: approval ? parsed.collectionUUID : undefined };
}

export type IndexApplyItemStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

export interface IndexApplyJob {
  id: string;
  branchId: string;
  projectId: string;
  branch: string;
  dbName: string;
  actor: string;
  confirmedAt: string;
  status: 'running' | 'done' | 'partial' | 'failed';
  items: Array<{
    id: string; collection: string; name: string; unique: boolean; docCount: number;
    status: IndexApplyItemStatus; reason?: string; startedAt?: string; finishedAt?: string; durationMs?: number;
  }>;
  finishedAt?: string;
  /** 执行完后重新检查得到的剩余待建数；检查失败为 null */
  remainingAfter?: number | null;
  summary?: string;
}

const jobs = new Map<string, IndexApplyJob>();

export function getIndexApplyJob(jobId: string): IndexApplyJob | undefined {
  const j = jobs.get(jobId);
  return j ? structuredClone(j) : undefined;
}

export function runningJobForBranch(branchId: string): IndexApplyJob | undefined {
  return [...jobs.values()].find((j) => j.branchId === branchId && j.status === 'running');
}

export class IndexApplyRejected extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

/**
 * 人点了确定：先重新检查一次（确认时看到的清单可能已经过期），只执行「这次确认里勾到的、
 * 现在仍缺失、且没有被拦下」的那几条；其余照实记成跳过。执行在后台进行，返回任务供轮询。
 */
export async function startIndexApply(
  deps: IndexCatalogDeps, branchId: string, confirmedIds: string[], actor: string, expectedRevision: string,
): Promise<IndexApplyJob> {
  const exec = deps.exec || runDockerExec;
  const now = deps.now || (() => new Date());
  if (runningJobForBranch(branchId)) throw new IndexApplyRejected('这条分支已经有一次建索引在进行，等它结束再确认');
  if (!Array.isArray(confirmedIds) || confirmedIds.length === 0) throw new IndexApplyRejected('没有勾选要建的索引', 400);

  if (typeof expectedRevision !== 'string' || !/^[0-9a-f]{64}$/.test(expectedRevision)) {
    throw new IndexApplyRejected('请刷新页面，重新检查后勾选要建的索引。');
  }
  const { plan, connection, expectedUUID } = await inspectBranchIndexes(deps, branchId);
  if (plan.revision !== expectedRevision || plan.dbName !== connection.dbName ||
    deps.stateService.getBranch(branchId)?.projectId !== plan.projectId) {
    throw new IndexApplyRejected('目标库或索引清单已变更，请重新检查和确认。');
  }
  if (plan.catalogError) throw new IndexApplyRejected(`索引清单没能完整读出来（${plan.catalogError}），先修清单`);
  const byId = new Map(plan.items.map((i) => [i.id, i]));
  if (deps.publishedApproval) {
    const id = deps.publishedApproval.indexId;
    if (confirmedIds.length !== 1 || confirmedIds[0] !== id) throw new IndexApplyRejected('审批仅限指定的一条索引。');
    approvedCatalogItem(plan, id);
  }
  const items: IndexApplyJob['items'] = [];
  for (const id of [...new Set(confirmedIds)]) {
    const item = byId.get(id);
    if (!item) {
      items.push({ id, collection: id.split('.')[0] || '', name: id.split('.').slice(1).join('.'), unique: false, docCount: 0, status: 'skipped', reason: '重新检查时它已经建好了（或已不在清单里）' });
    } else if (item.blocked) {
      items.push({ id, collection: item.collection, name: item.name, unique: item.unique, docCount: item.docCount, status: 'skipped', reason: item.blockedReason });
    } else {
      items.push({ id, collection: item.collection, name: item.name, unique: item.unique, docCount: item.docCount, status: 'pending' });
    }
  }
  if (!items.some((i) => i.status === 'pending')) {
    throw new IndexApplyRejected(`勾选的索引都不能执行：${items.map((i) => `${i.id}（${i.reason}）`).join('；')}`);
  }
  // 同时提交的两次检查可能都从入口通过，登记任务前再次核对。
  if (runningJobForBranch(branchId)) throw new IndexApplyRejected('该分支已有正在执行的建索引任务。');

  const job: IndexApplyJob = {
    id: `idx_${randomUUID().slice(0, 12)}`,
    branchId, projectId: plan.projectId, branch: plan.branch, dbName: plan.dbName,
    actor, confirmedAt: now().toISOString(), status: 'running', items,
  };
  jobs.set(job.id, job);
  try { await deps.stateService.recordIndexApplyAudit(structuredClone(job)); }
  catch (err) {
    // No write has begun. A failed initial audit must not leave the branch locked forever.
    jobs.delete(job.id);
    throw err;
  }

  const completion = (async () => {
    for (const it of job.items) {
      if (it.status !== 'pending') continue;
      const item = byId.get(it.id)!;
      it.status = 'running';
      it.startedAt = now().toISOString();
      const started = Date.now();
      try {
        const r = await runMongosh(exec, connection, ['--eval', buildApplyEval(item, expectedUUID)], 60 * 60_000, 64 * 1024);
        const failLine = r.stdout.split('\n').find((l) => l.startsWith('CDSIDX_FAIL '));
        if (r.stdout.includes('CDSIDX_DONE ')) {
          it.status = 'done';
        } else {
          it.status = 'failed';
          it.reason = failLine ? JSON.parse(failLine.slice('CDSIDX_FAIL '.length)) : (lastLines(r.stderr || r.stdout) || `mongosh 退出码 ${r.code}`);
        }
      } catch (err) {
        it.status = 'failed';
        it.reason = err instanceof Error ? err.message : String(err);
      }
      it.finishedAt = now().toISOString();
      it.durationMs = Date.now() - started;
    }
    const attempted = job.items.filter((i) => i.status === 'done' || i.status === 'failed');
    const done = attempted.filter((i) => i.status === 'done').length;
    const failed = attempted.length - done;
    job.status = failed === 0 ? 'done' : done === 0 ? 'failed' : 'partial';
    let verified = false;
    try {
      const after = await planBranchIndexes(deps, branchId);
      if (deps.publishedApproval) verified = after.revision === expectedRevision && after.totals.present === 1;
      else job.remainingAfter = after.totals.missing;
    } catch {
      job.remainingAfter = null;
    }
    const skipped = job.items.filter((i) => i.status === 'skipped').length;
    job.summary = `建成 ${done} 条${failed ? `，失败 ${failed} 条` : ''}${skipped ? `，跳过 ${skipped} 条` : ''}`
      + (job.remainingAfter == null ? '；执行后重新检查失败' : `；清单里还剩 ${job.remainingAfter} 条未建`);
    job.finishedAt = now().toISOString();
    if (deps.publishedApproval) {
      job.summary = verified && job.status === 'done' ? '建成 1 条，已回读核实' : '未能核实单项执行结果，请先检查，勿重复提交';
      if (!verified) job.status = 'failed';
      await deps.stateService.recordIndexApplyAudit(structuredClone(job));
    } else await deps.stateService.recordIndexApplyAudit(structuredClone(job)).catch(() => undefined);
  })();

  if (deps.publishedApproval) await completion;
  return structuredClone(job);
}

/** 只接受已存在集合的普通检索索引。TTL、唯一性约束和其他维护动作保持独立的人工流程。 */
export function approvedCatalogItem(plan: IndexPlan, id: string) {
  const matches = plan.items.filter(i => i.id === id);
  const item = matches[0];
  if (plan.catalogSource !== 'published' || plan.catalogError || matches.length !== 1 || !item ||
      item.status !== 'missing' || item.blocked || item.unique || !item.collectionExists ||
      !Number.isSafeInteger(item.docCount) || item.docCount < 0 ||
      Object.keys(item.options).some(k => !['name', 'partialFilterExpression'].includes(k)) ||
      !Object.values(item.keys).every(k => k === 1 || k === -1)) {
    throw new IndexApplyRejected('仅支持已发布清单中明确缺失、无冲突的非唯一、非 TTL 普通索引。');
  }
  return item;
}

/** 单测用：清空内存中的任务表。 */
export function __resetIndexApplyJobsForTest(): void {
  jobs.clear();
}
