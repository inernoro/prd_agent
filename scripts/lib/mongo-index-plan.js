// 发布用索引比对库：在 Mongo 容器里的 mongosh 中运行，由 scripts/release-mongo-indexes.py 拼装。
// __rmiMakeFakeDb(out)：假库。整份 scripts/mongodb-indexes.js 包进函数、用参数 db 遮住真实库，只记录 createIndex，
//   其余写操作（数据修补、旧索引迁移）记为「其他维护步骤」，不执行。
// __rmiInspect(db, list)：对真实库只读比对（缺失 / 已有 / 冲突、文档数、唯一索引查重）。
// 与 cds/src/services/mongo-index-catalog.ts 中的同名逻辑保持一致；本文件只定义函数，不连库、不写库。
function __rmiMakeFakeDb(out) {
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
function __rmiInspect(realDb, declared) {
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
