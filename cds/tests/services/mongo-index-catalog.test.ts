import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  readCatalogForBranch, buildApplyEval, buildCatalogExtractionSource, buildPlanScript, indexPlanHeadline, INSPECT_SOURCE,
  judgeIndexItem, LARGE_COLLECTION_DOCS, type RawIndexItem,
} from '../../src/services/mongo-index-catalog.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const catalog = fs.readFileSync(path.join(repoRoot, 'scripts/mongodb-indexes.js'), 'utf8');

function extract(source: string): { indexes: Array<{ collection: string; keys: Record<string, unknown>; options: Record<string, unknown> }>; otherSteps: Array<{ collection: string; op: string }>; error: string | null } {
  const ctx = vm.createContext({ print: () => {}, printjson: () => {} });
  vm.runInContext(`${buildCatalogExtractionSource(source)}\nglobalThis.__out = __cdsCatalog;`, ctx);
  return JSON.parse(JSON.stringify((ctx as { __out: unknown }).__out));
}

describe('从真实清单里提取声明的索引（不碰真实库）', () => {
  const out = extract(catalog);

  it('整份清单跑完不报错', () => {
    expect(out.error).toBeNull();
  });

  it('声明数与清单里 createIndex 的量级一致', () => {
    const literal = (catalog.match(/\.createIndex\(/g) || []).length;
    expect(out.indexes.length).toBeGreaterThan(literal * 0.8);
  });

  it('涌现工作台那一段声明的索引全部被提取到', () => {
    const names = new Set(out.indexes.map((i) => `${i.collection}.${i.options.name}`));
    for (const n of [
      'emergence_trees.idx_emergence_trees_owner_updated', 'emergence_runs.idx_emergence_runs_queue',
      'emergence_runs.idx_emergence_runs_timing', 'design_artifact_runs_v2.idx_design_run_v2_emergence_work',
      'image_gen_runs.idx_image_gen_runs_owner_workspace',
    ]) expect(names.has(n), n).toBe(true);
    // 以清单里涌现那一段的真实声明为准逐条核对，不写死条数（清单会随主干增减）
    const block = catalog.slice(catalog.indexOf('// collection: emergence_*'), catalog.indexOf('// end collection: emergence_*'));
    const declared = [...block.matchAll(/db\.(\w+)\.createIndex\(.*?name: "([^"]+)"/g)].map((m) => `${m[1]}.${m[2]}`);
    expect(declared.length).toBeGreaterThanOrEqual(10);
    for (const n of declared) expect(names.has(n), n).toBe(true);
  });

  it('数据修补与旧索引清理被记为「其他维护步骤」而不是索引', () => {
    expect(out.otherSteps.some((s) => s.op === 'updateMany')).toBe(true);
  });

  it('选项全是 JSON 可往返的值（执行时按 JSON 嵌入 eval）', () => {
    for (const i of out.indexes) expect(JSON.parse(JSON.stringify(i.options))).toEqual(i.options);
  });

  it('比对脚本整体可解析', () => {
    expect(() => new vm.Script(buildPlanScript(catalog))).not.toThrow();
  });
});

describe('对着库比对（用桩库模拟 mongosh 的 db）', () => {
  function stubDb(collections: Record<string, { count: number; indexes: Array<Record<string, unknown>>; dupGroups?: unknown[] }>) {
    return {
      getCollectionInfos: ({ name }: { name: string }) => (collections[name] ? [{ name }] : []),
      getCollection: (name: string) => ({
        getIndexes: () => collections[name].indexes,
        estimatedDocumentCount: () => collections[name].count,
        aggregate: () => ({ toArray: () => collections[name].dupGroups ?? [] }),
      }),
    };
  }
  const inspect = (db: unknown, declared: unknown[]): RawIndexItem[] => {
    const ctx = vm.createContext({ db, declared });
    return vm.runInContext(`${INSPECT_SOURCE}\n__cdsInspect(db, declared)`, ctx);
  };

  it('请求巡检只索引运行中的记录，保留大表提示、人工选择和选项冲突检查', () => {
    const name = 'idx_api_request_logs_running_deadline';
    const definitions = extract(catalog).indexes.filter((i) => i.collection === 'apirequestlogs' && i.options.name === name);
    const keys = { Status: 1, EndedAt: 1, StartedAt: 1 };
    const options = { name, partialFilterExpression: { Status: 'running' } };
    expect(definitions).toEqual([{ collection: 'apirequestlogs', keys, options }]);
    expect(Object.keys(definitions[0].keys)).toEqual(['Status', 'EndedAt', 'StartedAt']);

    const plan = (indexes: Array<Record<string, unknown>>) =>
      inspect(stubDb({ apirequestlogs: { count: 1_004_839, indexes } }), definitions)[0];
    const item = judgeIndexItem(plan([{ name: '_id_', key: { _id: 1 } }]));
    expect(item).toMatchObject({ impact: 'large', blocked: false, status: 'missing', unique: false });
    expect(plan([{ key: keys, ...options }]).status).toBe('present');
    expect(judgeIndexItem(plan([{ key: keys, name }]))).toMatchObject({ status: 'conflict', blocked: true });

    const calls: unknown[] = [];
    vm.runInNewContext(buildApplyEval(item), {
      db: { getCollection: (collection: string) => ({
        createIndex: (key: unknown, opts: unknown) => calls.push({ collection, keys: key, options: opts }),
      }) },
      print: () => {},
    });
    expect(calls).toEqual(definitions);
  });

  it('已有 / 缺失 / 集合不存在 / 同名不同键 / 唯一有重复，各归其位', () => {
    const items = inspect(stubDb({
      a: { count: 10, indexes: [{ name: 'ix_a', key: { X: 1 } }] },
      b: { count: 2_000_000, indexes: [{ name: 'ix_b', key: { Y: 1 } }] },
      u: { count: 5, indexes: [], dupGroups: [{ _id: { f0: 'dup' }, count: 3 }] },
    }), [
      { collection: 'a', keys: { X: 1 }, options: { name: 'ix_a' } },
      { collection: 'a', keys: { Z: 1 }, options: { name: 'ix_a2' } },
      { collection: 'nope', keys: { Q: 1 }, options: { name: 'ix_q', unique: true } },
      { collection: 'b', keys: { Y: -1 }, options: { name: 'ix_b' } },
      { collection: 'u', keys: { K: 1 }, options: { name: 'ix_u', unique: true } },
    ]);
    const byName = Object.fromEntries(items.map((i) => [i.name, i]));
    expect(byName.ix_a.status).toBe('present');
    expect(byName.ix_a2.status).toBe('missing');
    expect(byName.ix_q).toMatchObject({ status: 'missing', collectionExists: false, duplicateCheck: 'clean' });
    expect(byName.ix_b.status).toBe('conflict');
    expect(byName.ix_u).toMatchObject({ status: 'missing', duplicateCheck: 'duplicates' });

    const judged = items.map(judgeIndexItem);
    expect(judged.find((i) => i.name === 'ix_u')!.blocked).toBe(true);
    expect(judged.find((i) => i.name === 'ix_u')!.nextStep).toMatch(/重复/);
    expect(judged.find((i) => i.name === 'ix_b')!.blocked).toBe(true);
    expect(judged.find((i) => i.name === 'ix_a2')!.blocked).toBe(false);
  });
});

describe('判定与文案', () => {
  const base: RawIndexItem = { id: 'c.n', collection: 'c', name: 'n', keys: { a: 1 }, options: {}, unique: false, status: 'missing', collectionExists: true, docCount: 0 };

  it('大表给出占资源提示，但不拦', () => {
    const j = judgeIndexItem({ ...base, docCount: LARGE_COLLECTION_DOCS + 1 });
    expect(j.impact).toBe('large');
    expect(j.blocked).toBe(false);
    expect(j.impactText).toMatch(/低峰/);
  });

  it('查重失败的唯一索引不允许直接建', () => {
    expect(judgeIndexItem({ ...base, unique: true, duplicateCheck: 'failed', duplicateError: 'timeout' }).blocked).toBe(true);
  });

  it('头条把数字挂进句子', () => {
    expect(indexPlanHeadline({ declared: 10, present: 7, missing: 3, ready: 2, blocked: 1 }, null)).toBe('3 条索引还没建：2 条可以直接建，1 条要先处理。');
    expect(indexPlanHeadline({ declared: 10, present: 10, missing: 0, ready: 0, blocked: 0 }, null)).toMatch(/都已建好/);
  });

  it('执行 eval 只嵌入 JSON 字面量', () => {
    const src = buildApplyEval({ collection: 'x"; drop()', keys: { a: 1 }, options: { name: 'n' } });
    expect(src).toContain(JSON.stringify('x"; drop()'));
    expect(() => new vm.Script(src)).not.toThrow();
  });
});

describe('点确定后的执行流程（桩 docker exec）', () => {
  beforeEach(async () => {
    const m = await import('../../src/services/mongo-index-catalog.js');
    m.__resetIndexApplyJobsForTest();
  });

  it('重新检查后只建勾选且仍缺、未被拦的项，并写审计', async () => {
    const { startIndexApply, getIndexApplyJob, planBranchIndexes } = await import('../../src/services/mongo-index-catalog.js');
    const tmp = fs.mkdtempSync(path.join(repoRoot, 'cds', '.tmp-idx-'));
    try {
      fs.mkdirSync(path.join(tmp, 'scripts'));
      fs.writeFileSync(path.join(tmp, 'scripts/mongodb-indexes.js'), 'db.a.createIndex({X:1},{name:"ix1"})');
      let created = 0;
      let infraContainer = 'mongo-c';
      let planCalls = 0;
      const audits: unknown[] = [];
      const exec = async (argv: string[]) => {
        if (argv[0] === 'inspect') return { code: 0, stdout: `running\t${JSON.stringify(['MongoDB__DatabaseName=prdagent'])}`, stderr: '', truncated: false };
        if (argv.includes('--eval')) { created++; return { code: 0, stdout: 'CDSIDX_DONE "ix1"', stderr: '', truncated: false }; }
        if (argv.some((a) => a.startsWith('/tmp/cds-index-plan-')) && argv.includes('mongosh')) {
          planCalls++;
          const missing = created === 0;
          const items = [
            { id: 'a.ix1', collection: 'a', name: 'ix1', keys: { X: 1 }, options: { name: 'ix1' }, unique: false, status: missing ? 'missing' : 'present', collectionExists: true, docCount: 3 },
            { id: 'a.ix2', collection: 'a', name: 'ix2', keys: { Z: -1 }, options: { name: 'ix2' }, unique: false, status: 'missing', collectionExists: true, docCount: 3 },
            { id: 'a.ux', collection: 'a', name: 'ux', keys: { Y: 1 }, options: { name: 'ux', unique: true }, unique: true, status: 'missing', collectionExists: true, docCount: 3, duplicateCheck: 'duplicates', duplicateGroups: [{ values: ['Y=1'], count: 2 }] },
          ];
          return { code: 0, stdout: `CDSIDX_PLAN ${JSON.stringify({ dbName: 'prdagent', serverVersion: '7.0', catalogError: null, otherSteps: [], declared: 3, items })}`, stderr: '', truncated: false };
        }
        return { code: 0, stdout: '', stderr: '', truncated: false };
      };
      const state = {
        getBranch: () => ({ id: 'b1', projectId: 'p1', branch: 'main', worktreePath: tmp, services: { api: { containerName: 'api-c' } } }),
        getProjectRepoRoot: () => tmp,
        setIndexPlanSummary: () => {},
        recordIndexApplyAudit: async (j: unknown) => { audits.push(j); },
      };
      const resolveConnection = async () => ({
        connection: { profileId: 'api', infraContainer, port: 27017, dbName: 'prdagent', user: '', password: '', authSource: 'admin', credentialSource: 'none' as const },
      });
      const deps = { stateService: state as never, repoRoot: tmp, exec: exec as never, resolveConnection };
      const plan = await planBranchIndexes(deps, 'b1');
      expect(plan).not.toHaveProperty('connection');
      expect(plan.totals.ready).toBe(2);
      await expect(startIndexApply(deps, 'b1', [], 'alice', plan.revision)).rejects.toThrow('没有勾选');
      await expect(startIndexApply(deps, 'b1', ['a.ix1'], 'alice', '')).rejects.toThrow('刷新');
      infraContainer = 'other-container';
      await expect(startIndexApply(deps, 'b1', ['a.ix1'], 'alice', plan.revision)).rejects.toThrow('已变更');
      infraContainer = 'mongo-c';
      fs.appendFileSync(path.join(tmp, 'scripts/mongodb-indexes.js'), '\n// changed');
      await expect(startIndexApply(deps, 'b1', ['a.ix1'], 'alice', plan.revision)).rejects.toThrow('已变更');
      expect(created).toBe(0);
      expect(audits).toHaveLength(0);
      const current = await planBranchIndexes(deps, 'b1');
      const job = await startIndexApply(deps, 'b1', ['a.ix1', 'a.ux', 'a.ix1'], 'alice', current.revision);
      expect(job.items.map(i => i.id)).toEqual(['a.ix1', 'a.ux']);
      expect(job.items.find((i) => i.id === 'a.ux')).toMatchObject({ status: 'skipped' });
      for (let i = 0; i < 50 && getIndexApplyJob(job.id)?.status === 'running'; i++) await new Promise((r) => setTimeout(r, 10));
      const done = getIndexApplyJob(job.id)!;
      expect(done.status).toBe('done');
      expect(done.items.find((i) => i.id === 'a.ix1')!.status).toBe('done');
      expect(done.remainingAfter).toBe(2);
      expect(created).toBe(1);
      expect(planCalls).toBe(6);
      expect(audits.length).toBe(2);
      expect((audits[1] as { actor: string }).actor).toBe('alice');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('极速版主干清单随控制面发布', () => {
  it('绑定目标项目和真实仓库，忽略旧工作区，其他项目或分支继续用自己的清单', () => {
    const tmp = fs.mkdtempSync(path.join(repoRoot, 'cds', '.tmp-idx-'));
    try {
      fs.mkdirSync(path.join(tmp,'scripts'));
      fs.writeFileSync(path.join(tmp,'scripts/mongodb-indexes.js'), 'old');
      const read = (projectId:string, repo:string, branch:string, worktreePath = tmp) => readCatalogForBranch({
        repoRoot: tmp, stateService: {
          getProject: () => ({ id:projectId, githubRepoFullName:repo }),
          getBranch: () => ({ projectId, branch, worktreePath }),
          getProjectRepoRoot: () => tmp,
        } as never,
      },'b');
      const map = 'prd-agent', repo = 'inernoro/prd_agent';
      const current = read(map,repo,'main');
      expect(current.catalogSource).toBe('published');
      expect(current.source).toBe(catalog);
      expect(current.source).toContain('idx_api_request_logs_running_deadline');
      expect(read('cds-self',repo,'main')).toMatchObject({source:'old',catalogSource:'branch'});
      expect(read(map,'other/repo','main').source).toBe('old');
      expect(read(map,repo,'feature').source).toBe('old');
      expect(read('other',repo,'feature','')).toMatchObject({source:'old',catalogSource:'project'});
    } finally { fs.rmSync(tmp, { recursive:true, force:true }); }
  });
});
