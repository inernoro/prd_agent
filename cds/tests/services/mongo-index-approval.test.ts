import { afterEach, describe, expect, it, vi } from 'vitest';
import vm from 'node:vm';
import { prepareIndexRequest, runIndexRequest } from '../../src/services/mongo-index-approval.js';
import { __resetIndexApplyJobsForTest, startIndexApply, type IndexCatalogDeps } from '../../src/services/mongo-index-catalog.js';

const request = { projectId:'prd-agent', branchId:'prd-agent-main', indexId:'apirequestlogs.idx_api_request_logs_running_deadline' };
function fixture() {
  const state = { branch:'main', uuid:'v1', container:'c'.repeat(64), db:'unit', ack:true, fail:false };
  const writes: unknown[] = [], reads: string[] = [];
  const indexes: unknown[] = [];
  const coll = {
    estimatedDocumentCount: () => 1_000_000, getIndexes: () => indexes,
    createIndex: (key: object, options: object) => {
      writes.push({key, ...options});
      if (state.fail) throw new Error('write failed');
      if (state.ack) indexes.push({key, ...options});
      return 'idx_api_request_logs_running_deadline';
    },
  };
  const db = {
    getName: () => state.db, version: () => 'unit',
    getCollectionInfos: ({name}: {name:string}) => { reads.push(name); return [{info:{uuid:state.uuid}}]; },
    getCollection: (name:string) => { reads.push(name); return coll; },
  };
  const audit = vi.fn(), summary = vi.fn();
  let script = '';
  const deps: IndexCatalogDeps = {
    repoRoot: '.', stateService: {
      getBranch: () => ({ projectId: request.projectId, branch: state.branch }),
      getProject: () => ({id: request.projectId, githubRepoFullName:'inernoro/prd_agent'}),
      setIndexPlanSummary: summary, recordIndexApplyAudit: audit,
    } as never,
    resolveConnection: async () => ({connection: {profileId:'api', infraContainer:'mongo', port:27017,
      dbName:state.db, user:'', password:'do-not-leak', authSource:'admin', credentialSource:'none' as never}}),
    exec: async (argv, input) => {
      const reply = (stdout:string) => ({stdout, stderr:'', code:0, truncated:false});
      if (argv[0] === 'inspect') return reply(state.container);
      if (!argv.includes(state.container)) throw new Error('unbound container');
      if (argv.includes('sh') && input.includes('__cdsCatalog')) script = input;
      if (!argv.includes('mongosh')) return reply('');
      const lines:string[] = [];
      vm.runInNewContext(argv.includes('--eval') ? argv[argv.indexOf('--eval')+1] : script,
        { db, print:(s:string) => lines.push(s) }, {timeout:3000});
      return reply(lines.join('\n'));
    },
  };
  return { state, writes, reads, deps, audit, summary };
}

describe('主干单条索引审批', () => {
  afterEach(__resetIndexApplyJobsForTest);
  it('按真实发布清单核实一项，固定容器，批准前零写入，读回后才回执，不覆盖全量摘要', async () => {
    const { deps, writes, reads, audit, summary } = fixture();
    const prepared = await prepareIndexRequest(deps, request);
    expect(JSON.stringify(prepared)).not.toContain('do-not-leak');
    expect(prepared).toMatchObject({ ...request, docCount:1_000_000, dbName:'unit' });
    expect(writes).toEqual([]);
    await expect(runIndexRequest(deps,'owner',prepared)).resolves.toMatchObject({details:{verified:true}});
    expect(writes).toEqual([{name:'idx_api_request_logs_running_deadline',key:{Status:1,EndedAt:1,StartedAt:1},partialFilterExpression:{Status:'running'}}]);
    expect(new Set(reads)).toEqual(new Set(['apirequestlogs']));
    expect(summary).not.toHaveBeenCalled();
    expect(audit.mock.calls.map(([j])=>[j.actor,j.status])).toEqual([['owner','running'],['owner','done']]);
    await expect(runIndexRequest(deps,'owner',prepared)).rejects.toThrow();
    expect(writes).toHaveLength(1);
  });
  it.each(['branch','db','container','uuid'] as const)('审批后 %s 改变时停止',async k=>{
    const {deps,state,writes} = fixture();
    const prepared = await prepareIndexRequest(deps,request);
    state[k] = k==='container' ? 'b'.repeat(64) : 'different';
    await expect(runIndexRequest(deps,'owner',prepared)).rejects.toThrow();
    expect(writes).toHaveLength(0);
  });
  it('拒绝附带参数、跨项目、混入第二条及旧版本清单', async () => {
    const {deps,writes} = fixture();
    await expect(prepareIndexRequest(deps,{...request,ids:['other']})).rejects.toThrow();
    await expect(prepareIndexRequest(deps,{...request,projectId:'another'})).rejects.toThrow();
    const prepared = await prepareIndexRequest(deps,request);
    await expect(startIndexApply({...deps, publishedApproval:request},request.branchId,
      [request.indexId,'other'],'owner',prepared.revision)).rejects.toThrow();
    await expect(runIndexRequest(deps,'owner',{...prepared,revision:'e'.repeat(64)})).rejects.toThrow();
    expect(writes).toHaveLength(0);
  });
  it.each(['ack','fail'] as const)('写入失败或回读缺失不报成功 %s', async k => {
    const {deps,state,writes} = fixture();
    const prepared = await prepareIndexRequest(deps,request);
    state[k]=!state[k];
    await expect(runIndexRequest(deps,'owner',prepared)).rejects.toThrow('未核实');
    expect(writes).toHaveLength(1);
  });
  it('审计写入失败不写库且不留运行锁，集合被替换时不继续', async () => {
    const {deps, state, writes, audit} = fixture();
    const prepared = await prepareIndexRequest(deps, request);
    audit.mockRejectedValueOnce(new Error('audit failed'));
    await expect(runIndexRequest(deps,'owner',prepared)).rejects.toThrow();
    expect(writes).toHaveLength(0);
    audit.mockImplementationOnce(() => { state.uuid = 'v2'; });
    await expect(runIndexRequest(deps,'owner',prepared)).rejects.toThrow('未核实');
    expect(writes).toHaveLength(0);
  });
});
