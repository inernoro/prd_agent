import {unitBindMountInspector} from '../helpers/storage-bind-fixture.js';
import { describe, it, expect, afterEach, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runInNewContext } from 'node:vm';
import { Long } from 'mongodb';
import { mongoMemorySample, mongoMemoryScript } from '../../src/services/mongo-read.js';
import { DatabasePassService } from '../../src/services/database-pass.js';
import { createHumanProjectAccessMiddleware } from '../../src/middleware/human-project-access.js';
import { createAccessRequestsRouter } from '../../src/routes/access-requests.js';
import { createBranchRouter } from '../../src/routes/branches.js';
import { previewReadGrants, attachSqlServerPreview, requiresLocalSqlServerPreview } from '../../src/services/sqlserver-preview.js';
import { ExecutorRegistry } from '../../src/scheduler/executor-registry.js';
import { createOperatorConsoleRouter } from '../../src/routes/operator-console.js';
import { cdsEventsBus } from '../../src/services/cds-events-bus.js';
import { StateService } from '../../src/services/state.js';
import { WorktreeService } from '../../src/services/worktree.js';
import { ContainerService } from '../../src/services/container.js';
import { executeSqlConsole } from '../../src/services/sql-console-executor.js';
import { SqlConsoleExecutionError, type SqlConsoleResult } from '../../src/services/sql-console-results.js';
import { operatorOpRegistry } from '../../src/services/operator-console.js';
import { OperationExecutionError } from '../../src/services/isolated-shell-executor.js';
import { operatorReview } from '../../src/shared/operator-review.js';
import { operatorApprovalService } from '../../src/services/operator-approval.js';
import { computeCdsInstanceId } from '../../src/services/orphan-container-reaper.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import type { BranchEntry, CdsConfig } from '../../src/types.js';

import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
async function request(
  server: http.Server,
  method: string,
  urlPath: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const addr = server.address() as { port: number };
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: urlPath,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...headers,
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk: Buffer) => (raw += chunk.toString()));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode!, body: raw ? JSON.parse(raw) : null });
          } catch {
            resolve({ status: res.statusCode!, body: raw });
          }
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function sqlResult(columns: string[] = [], rows: Array<Array<string | null>> = [], output = 'SQL 执行完成。'): SqlConsoleResult {
  return { columns, rows, rowCount: rows.length, resultSets: columns.length ? [{ columns, rows, rowCount: rows.length }] : [], output };
}

function makeHarness(): {
  tmpDir: string;
  config: CdsConfig;
  stateService: StateService;
  shell: MockShellExecutor;
  sqlExecutor: ReturnType<typeof vi.fn<typeof executeSqlConsole>>;
  app: express.Express;
} {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-resource-db-'));
  const config: CdsConfig = {
    repoRoot: tmpDir,
    worktreeBase: path.join(tmpDir, 'worktrees'),
    masterPort: 9900,
    workerPort: 5500,
    dockerNetwork: 'cds-network',
    portStart: 10001,
    sharedEnv: {},
    rootDomains: ['miduo.org'],
    jwt: { secret: 'test-secret', issuer: 'cds' },
  };
  fs.mkdirSync(config.worktreeBase, { recursive: true });
  const stateService = new StateService(path.join(tmpDir, 'state.json'), tmpDir);
  stateService.load();
  const now = new Date().toISOString();
  stateService.addProject({
    id: 'prd-agent',
    slug: 'prd-agent',
    name: 'prd_agent',
    kind: 'git',
    dockerNetwork: 'cds-proj-prd-agent',
    legacyFlag: false,
    createdAt: now,
    updatedAt: now,
  });
  const branch: BranchEntry = {
    id: 'main-branch',
    projectId: 'prd-agent',
    branch: 'main',
    worktreePath: path.join(tmpDir, 'worktrees/main'),
    status: 'running',
    createdAt: now,
    lastDeployAt: now,
    services: {},
  };
  stateService.addBranch(branch);
  const shell = new MockShellExecutor();
  shell.addResponsePattern(/docker inspect --format '\{"id":/, () => ({ stdout: JSON.stringify({ id: 'a'.repeat(64), running: true }), stderr: '', exitCode: 0 }));
  const sqlExecutor = vi.fn<typeof executeSqlConsole>().mockResolvedValue(sqlResult());
  const worktreeService = new WorktreeService(shell);
  const containerService = new ContainerService(shell, config, {
    getDockerNetwork: () => 'cds-proj-prd-agent',
    getProjectSlug: () => 'prd-agent',
  }, undefined, undefined, undefined, unitBindMountInspector);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.headers['x-test-session-admin'] === '1') {
      Object.assign(req, {
        cdsUser: { username: 'stored-admin', isSystemOwner: false, isAdministrator: true, authProvider: 'local', status: 'active' },
        cdsSession: { id: 'local-session' },
      });
    }
    if (req.headers['x-test-cookie-auth'] === '1') {
      (req as any)._cdsCookieAuth = true;
      (req as any)._cdsBasicHumanAuth = true;
      (req as any).cdsUser = {
        username: 'owner',
        isSystemOwner: true,
        authProvider: 'legacy',
      };
    }
    if (req.headers['x-test-viewer']) {
      Object.assign(req, { cdsUser: { id: 'viewer', status: 'active', authProvider: 'local' }, cdsSession: { id: 'signed-in' } });
    }
    if (req.headers['x-test-project-key']) {
      (req as any).cdsProjectKey = { projectId: req.headers['x-test-project-key'] === '1' ? 'prd-agent' : 'other-project',
        keyId: req.headers['x-test-key-id'] || 'test-key' };
    }
    if (req.headers['x-test-ai-session'] === 'initial') {
      Object.assign(req, { _aiSession: { id: 'static', token: 'fixture-instance' } });
    }
    if (req.headers['x-test-ai-session'] === '1') {
      (req as any)._aiSession = { id: 'test-ai', agentName: 'test', token: 'token', approvedAt: '', expiresAt: '' };
    }
    next();
  });
  app.use(createHumanProjectAccessMiddleware(stateService));
  app.use('/api', createBranchRouter({ stateService, worktreeService, containerService, shell, config, sqlConsoleExecutor: sqlExecutor,
    registry: new ExecutorRegistry(stateService) }));
  return { tmpDir, config, stateService, shell, app, sqlExecutor };
}

describe('resource database access', () => {
  let server: http.Server | null = null;
  let tmpDir = '';

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await flushAllJsonStateStores();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it.each([{}, {MYSQL_USER:'application',MYSQL_PASSWORD:'application-secret'}])('issues MySQL passes with explicitly empty root authentication: %j',async extra=>{
    const harness=makeHarness();tmpDir=harness.tmpDir;
    harness.stateService.addInfraService({id:'mysql-pass',projectId:'prd-agent',name:'mysql-pass',dockerImage:'mysql:8',containerPort:3306,hostPort:3311,containerName:'mysql-pass',status:'running',dbName:'qa',env:{MYSQL_ALLOW_EMPTY_PASSWORD:'yes',MYSQL_DATABASE:'qa',...extra},volumes:[]});
    harness.shell.addResponsePattern(/cat \/var\/lib\/mysql\/ca.pem/,()=>({stdout:'-----BEGIN CERTIFICATE-----test',stderr:'',exitCode:0}));
    const target=vi.fn();
    vi.spyOn(DatabasePassService.prototype,'prepare').mockImplementation(async function(scope){const resolved=await (this as any).target(scope);target(resolved);return {id:'prepared'} as any;});
    await new Promise<void>(resolve=>{server=harness.app.listen(0,'127.0.0.1',resolve);});
    const result=await request(server!,'POST','/api/branches/main-branch/resources/infra%3Amysql-pass/database-passes',{allowlist:['192.0.2.1/32']},{'x-test-cookie-auth':'1'});
    expect(result.status).toBe(200);expect(target).toHaveBeenCalledWith(expect.objectContaining({adminUser:'root',adminPassword:''}));
  });
  it.each(['main-branch','legacy-branch'])('旧 TCP 入口未关闭前不签发通行证，包含同库其他分支：%s',async legacyBranch=>{
    const h=makeHarness();tmpDir=h.tmpDir;
    h.stateService.addInfraService({id:'mongo-pass',projectId:'prd-agent',name:'mongo-pass',dockerImage:'mongo:7',containerPort:27017,hostPort:27018,containerName:'shared-mongo-pass',status:'running',dbName:'qa',env:{MONGO_INITDB_ROOT_USERNAME:'root',MONGO_INITDB_ROOT_PASSWORD:'private'},volumes:[]});
    if(legacyBranch!=='main-branch')h.stateService.addBranch({...h.stateService.getBranch('main-branch')!,id:legacyBranch,branch:'legacy'});
    h.stateService.upsertResourceExternalAccess({projectId:'prd-agent',branchId:legacyBranch,resourceId:'infra:mongo-pass',kind:'tcp',enabled:true,proxyContainerName:'old-mongo-proxy',targetHost:'shared-mongo-pass',targetPort:27017,allowlist:['203.0.113.1/32'],expiresAt:new Date(Date.now()+3600000).toISOString()});
    h.shell.addResponsePattern(/^docker rm -f /,()=>({stdout:'',stderr:'',exitCode:0}));
    const prepare=vi.spyOn(DatabasePassService.prototype,'prepare').mockResolvedValue({id:'prepared'} as any);
    await new Promise<void>(resolve=>{server=h.app.listen(0,'127.0.0.1',resolve);});
    const endpoint='/api/branches/main-branch/resources/infra%3Amongo-pass/database-passes',headers={'x-test-cookie-auth':'1'};
    const denied=await request(server!,'POST',endpoint,{allowlist:['192.0.2.1/32']},headers);expect(denied.status).toBe(409);expect(denied.body.error).toContain('旧版 TCP');expect(prepare).not.toHaveBeenCalled();
    const closed=await request(server!,'PUT','/api/branches/'+legacyBranch+'/resources/infra%3Amongo-pass/external-access',{enabled:false},headers);expect(closed.status).toBe(200);
    expect((await request(server!,'POST',endpoint,{allowlist:['192.0.2.1/32']},headers)).status).toBe(200);expect(prepare).toHaveBeenCalledOnce();
  });
  it('资源 ID 或项目不同但代理指向同一数据库时仍拒绝签发',async()=>{
    const h=makeHarness();tmpDir=h.tmpDir;h.stateService.addInfraService({id:'mongo-pass',projectId:'prd-agent',name:'mongo-pass',dockerImage:'mongo:7',containerPort:27017,hostPort:27018,containerName:'shared-mongo-pass',status:'running',dbName:'qa',env:{},volumes:[]});
    h.stateService.upsertResourceExternalAccess({projectId:'other',branchId:'other',resourceId:'infra:old-name',kind:'tcp',enabled:true,targetHost:'shared-mongo-pass',targetPort:27017,proxyContainerName:'old-proxy',allowlist:['203.0.113.1/32']});
    const prepare=vi.spyOn(DatabasePassService.prototype,'prepare').mockResolvedValue({id:'prepared'} as any);await new Promise<void>(resolve=>{server=h.app.listen(0,'127.0.0.1',resolve);});
    expect((await request(server!,'POST','/api/branches/main-branch/resources/infra%3Amongo-pass/database-passes',{allowlist:['192.0.2.1/32']},{'x-test-cookie-auth':'1'})).status).toBe(409);expect(prepare).not.toHaveBeenCalled();
  });
  it('关闭通行证开关后，有待回收账号的实例仍不能打开旧 TCP 入口',async()=>{
    const h=makeHarness();tmpDir=h.tmpDir;vi.stubEnv('CDS_DATABASE_PASS_ENABLED','0');vi.stubEnv('CDS_RESOURCE_TCP_ENABLED','1');vi.stubEnv('CDS_RESOURCE_TCP_HOST','192.0.2.20');vi.stubEnv('CDS_RESOURCE_TCP_BIND_IP','192.0.2.20');
    h.stateService.addInfraService({id:'mongo-pass',projectId:'prd-agent',name:'mongo-pass',dockerImage:'mongo:7',containerPort:27017,hostPort:27018,containerName:'shared-mongo-pass',status:'running',dbName:'qa',env:{},volumes:[]});
    const pending=vi.spyOn(DatabasePassService.prototype,'hasUnreclaimedPassesForTarget').mockReturnValue(true);await new Promise<void>(resolve=>{server=h.app.listen(0,'127.0.0.1',resolve);});
    const result=await request(server!,'PUT','/api/branches/main-branch/resources/infra%3Amongo-pass/external-access',{enabled:true,ttlMinutes:30,allowlist:['192.0.2.1/32']},{'x-test-cookie-auth':'1'});
    expect(result.status).toBe(409);expect(result.body.error).toContain('待回收');expect(pending).toHaveBeenCalledWith({runtime:'mongodb',port:27018},{projectId:'prd-agent',resourceId:'infra:mongo-pass',shared:false});expect(h.shell.commands.some(c=>c.startsWith('docker run -d'))).toBe(false);
  });
  it('通行证准备与共享实例其他分支的旧入口更新互斥，开关变化也不能并发绕过',async()=>{
    const h=makeHarness();tmpDir=h.tmpDir;vi.stubEnv('CDS_DATABASE_PASS_ENABLED','0');vi.stubEnv('CDS_RESOURCE_TCP_ENABLED','1');vi.stubEnv('CDS_RESOURCE_TCP_HOST','192.0.2.20');vi.stubEnv('CDS_RESOURCE_TCP_BIND_IP','192.0.2.20');
    h.stateService.addInfraService({id:'mongo-pass',projectId:'prd-agent',name:'mongo-pass',dockerImage:'mongo:7',containerPort:27017,hostPort:27018,containerName:'shared-mongo-pass',status:'running',dbName:'qa',env:{},volumes:[]});h.stateService.addBranch({...h.stateService.getBranch('main-branch')!,id:'other-branch',branch:'other'});
    let release:()=>void=()=>{};const wait=new Promise<void>(resolve=>{release=resolve;});const prepare=vi.spyOn(DatabasePassService.prototype,'prepare').mockImplementation(async()=>{await wait;return {id:'prepared'} as any;});await new Promise<void>(resolve=>{server=h.app.listen(0,'127.0.0.1',resolve);});
    const preparing=request(server!,'POST','/api/branches/main-branch/resources/infra%3Amongo-pass/database-passes',{allowlist:['192.0.2.1/32']},{'x-test-cookie-auth':'1'});
    try{await vi.waitFor(()=>expect(prepare).toHaveBeenCalledOnce());const concurrent=await request(server!,'PUT','/api/branches/other-branch/resources/infra%3Amongo-pass/external-access',{enabled:true,ttlMinutes:30,allowlist:['192.0.2.1/32']},{'x-test-cookie-auth':'1'});expect(concurrent.status).toBe(409);expect(concurrent.body.error).toContain('正在更新');expect(h.shell.commands.some(c=>c.startsWith('docker run -d'))).toBe(false);}finally{release();await preparing;}
  });
  it('每个实际注册的运维动作都有页面模板与公共技能入口，且单次授权范围一致', () => {
    const h = makeHarness();
    tmpDir = h.tmpDir;
    const catalog = fs.readFileSync(path.resolve('../.claude/skills/cds/reference/approval-prompts.md'), 'utf8');
    const variants = operatorOpRegistry.list().flatMap(op => {
      const cases = op.id === 'database.mongo'
        ? ['insertOne', 'updateMany', 'deleteMany', 'createCollection', 'dropCollection'].map(action => ({ write: { action, collection: 'items' } }))
        : op.id === 'database.sql' ? ['mysql', 'postgres', 'sqlserver'].map(runtime => ({ databaseTarget: { runtime } }))
        : op.id === 'database.sqlserver-preview' ? [{ mode: 'existing' }, { mode: 'create' }] : [{}];
      expect(catalog).toContain('| ' + op.id + ' ');
      return cases.map(args => operatorReview(op.id, args));
    });
    expect(variants).toHaveLength(24);
    expect(variants.every(item => item.known && item.impact)).toBe(true);
    expect(variants.filter(item => item.once)).toHaveLength(10);
    expect(variants.filter(item => item.read)).toHaveLength(3);
    expect(operatorReview('database.mongo', { write: { action: 'updateMany', filter: {} } }).impact).toContain('整个集合');
  });

  it('MongoDB 诊断脚本在 JSON 序列化前转换 BSON Long，保留超过 2 GiB 的缓存指标', () => {
    const gib = 2 ** 30;
    const cache = {
      'bytes currently in the cache': Long.fromNumber(3 * gib),
      'maximum bytes configured': Long.fromNumber(4 * gib),
      'tracked dirty bytes in the cache': Long.ZERO,
      'pages read into cache': Long.fromNumber(2 ** 34),
      'pages written from cache': 73,
    };
    const db = { adminCommand: () => ({ mem: { resident: Long.fromNumber(3200) }, wiredTiger: { cache } }) };
    // Execute the exact fixed script on driver values. A JSON-only fixture would miss the Long boundary.
    const wire = runInNewContext(mongoMemoryScript, { db });
    const result = mongoMemorySample(JSON.parse(wire));
    expect(result).toMatchObject({ rssMiB: 3200, partial: false, wiredTiger: {
      usedBytes: 3 * gib, maxBytes: 4 * gib, dirtyBytes: 0, pagesRead: 2 ** 34, pagesWritten: 73,
    } });
    const partial = runInNewContext(mongoMemoryScript, { db: { adminCommand: () => ({ mem: { resident: 1 } }) } });
    expect(mongoMemorySample(JSON.parse(partial))).toMatchObject({ partial: true, wiredTiger: { maxBytes: null } });
  });

  it('MongoDB 内存仅返回实例指标，保留零值，不返回服务端原文或凭据', async () => {
    const h = makeHarness();
    tmpDir = h.tmpDir;
    h.stateService.addInfraService({ id: 'memory', projectId: 'prd-agent', name: 'mongodb', dockerImage: 'mongo:8',
      containerPort: 27017, hostPort: 27017, containerName: 'cds-mongo-memory', status: 'running', dbName: 'app',
      env: { MONGO_INITDB_ROOT_USERNAME: 'instance_monitor', MONGO_INITDB_ROOT_PASSWORD: 'private-value' }, volumes: [] });
    h.stateService.setCustomEnvVar('MONGODB_DATABASE', 'branchdb', 'main-branch');
    h.stateService.setCustomEnvVar('MONGODB_USERNAME', 'cds_main', 'main-branch');
    h.stateService.setCustomEnvVar('MONGODB_PASSWORD', 'branch-pw', 'main-branch');
    let denied = false;
    h.shell.addResponsePattern(/serverStatus: 1.*wiredTiger/s, () => denied
      ? { exitCode: 1, stdout: '', stderr: 'not authorized private-value' }
      : { exitCode: 0, stdout: JSON.stringify({ residentMiB: 180, usedBytes: 25, maxBytes: 100, dirtyBytes: 0,
        host: 'private-value', pagesRead: -1 }), stderr: '' });
    h.shell.addResponsePattern(/.*/, () => ({ exitCode: 0, stdout: '', stderr: '' }));
    await new Promise<void>(resolve => { server = h.app.listen(0, '127.0.0.1', resolve); });
    const url = '/api/branches/main-branch/resources/infra%3Amemory/data/mongo/memory';
    const ok = await request(server!, 'GET', url + '?command=private-value');
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ scope: 'instance', rssMiB: 180, partial: true, wiredTiger: {
      usedBytes: 25, maxBytes: 100, dirtyBytes: 0, pagesRead: null, pagesWritten: null } });
    denied = true;
    const error = await request(server!, 'GET', url);
    expect(error.status).toBe(403);
    expect(error.body.error).toContain('serverStatus');
    expect(JSON.stringify([ok.body, error.body, h.shell.commands])).not.toContain('private-value');
    const probes = h.shell.commands.filter(cmd => cmd.includes('serverStatus: 1'));
    expect(probes).toHaveLength(2);
    expect(probes[0]).toMatch(/mongosh.*admin.*instance_monitor.*--authenticationDatabase.*admin/s);
    expect(probes.join('')).not.toMatch(/branchdb|branch-pw|cds_main/);
  });

  it('MongoDB 三个只读入口都有界分页，保留用户过滤与排序，非法起点不执行', async () => {
    const h = makeHarness();
    tmpDir = h.tmpDir;
    h.stateService.addInfraService({ id: 'reader', projectId: 'prd-agent', name: 'mongo', dockerImage: 'mongo:8',
      containerPort: 27017, hostPort: 27017, containerName: 'cds-mongo-reader', status: 'running', dbName: 'qa', env: {}, volumes: [] });
    h.shell.addResponsePattern(/\.skip\(100\)\.limit\(101\)/, () => ({
      exitCode: 0, stdout: JSON.stringify({ documents: Array.from({ length: 100 }, (_, i) => i + 101), hasMore: true }), stderr: '',
    }));
    h.shell.addResponsePattern(/.*/, () => ({ exitCode: 0, stdout: '', stderr: '' }));
    await new Promise<void>(resolve => { server = h.app.listen(0, '127.0.0.1', resolve); });
    const base = '/api/branches/main-branch/resources/infra%3Areader/data/mongo/';
    const command = 'db.items.find({n:1}).sort({_id:-1}).limit(100);';
    for (const result of [
      await request(server!, 'GET', base + 'documents?collection=items&limit=100&offset=100'),
      await request(server!, 'POST', base + 'command', { command, offset: 100 }),
      await request(server!, 'POST', base + 'query', { collection: 'items', limit: 100, offset: 100 }),
    ]) {
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ offset: 100, limit: 100, nextOffset: 200, hasMore: true });
      expect(result.body.documents).toHaveLength(100);
    }
    expect(h.shell.commands.join('\n')).toContain('find({n:1}).sort({_id:-1})');
    const before = h.shell.commands.filter(s => s.includes('mongosh')).length;
    for (const offset of [-1, 0.2, 100001, 'x', null]) {
      expect((await request(server!, 'POST', base + 'command', { command, offset })).status).toBe(400);
    }
    expect((await request(server!, 'POST', base + 'command', { command: 'db.items.findOne({})', offset: 1 })).status).toBe(400);
    expect((await request(server!, 'POST', base + 'command', { command: 'db.adminCommand({serverStatus:1})', offset: 0 })).status).toBe(400);
    expect(h.shell.commands.filter(s => s.includes('mongosh'))).toHaveLength(before);
  });

  it('selects an existing business MongoDB database when the configured default is missing', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'mongo-main',
      projectId: 'prd-agent',
      name: 'mongo-main',
      dockerImage: 'mongo:7',
      containerPort: 27017,
      hostPort: 27017,
      containerName: 'cds-mongo-main',
      status: 'running',
      dbName: 'app',
      env: {
        MONGO_INITDB_ROOT_USERNAME: 'app',
        MONGO_INITDB_ROOT_PASSWORD: 'pw',
        MONGO_INITDB_DATABASE: 'app',
      },
      volumes: [],
    });
    harness.shell.addResponsePattern(/listDatabases/, () => ({
      stdout: '[{"name":"admin","sizeOnDisk":0},{"name":"config","sizeOnDisk":0},{"name":"local","sizeOnDisk":0},{"name":"prdagent","sizeOnDisk":4096}]\n',
      stderr: '',
      exitCode: 0,
    }));
    harness.shell.addResponsePattern(/.*/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const res = await request(
      server!,
      'GET',
      '/api/branches/main-branch/resources/infra%3Amongo-main/data/mongo/databases',
    );

    expect(res.status).toBe(200);
    expect(res.body.configuredDatabase).toBe('app');
    expect(res.body.currentDatabase).toBe('prdagent');
  });

  it('queries MongoDB collections against the selected database', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'mongo-main',
      projectId: 'prd-agent',
      name: 'mongo-main',
      dockerImage: 'mongo:7',
      containerPort: 27017,
      hostPort: 27017,
      containerName: 'cds-mongo-main',
      status: 'running',
      dbName: 'app',
      env: {
        MONGO_INITDB_ROOT_USERNAME: 'app',
        MONGO_INITDB_ROOT_PASSWORD: 'pw',
        MONGO_INITDB_DATABASE: 'app',
      },
      volumes: [],
    });
    harness.shell.addResponsePattern(/mongosh.*--host.*localhost.*orders.*--authenticationDatabase.*admin/s, () => ({
      stdout: '[{"name":"users","type":"collection"}]\n',
      stderr: '',
      exitCode: 0,
    }));
    harness.shell.addResponsePattern(/.*/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const res = await request(
      server!,
      'GET',
      '/api/branches/main-branch/resources/infra%3Amongo-main/data/mongo/collections?database=orders',
    );

    expect(res.status).toBe(200);
    expect(res.body.database).toBe('orders');
    expect(res.body.collections).toEqual([{ name: 'users', type: 'collection' }]);
    expect(harness.shell.commands.some((cmd) => cmd.includes('orders') && cmd.includes('--authenticationDatabase'))).toBe(true);
    expect(harness.shell.commands.join('\n')).not.toContain('pw');
    expect(harness.shell.stdins.some((stdin) => Boolean(stdin))).toBe(true);
  });

  it('resolves local migration MongoDB by project and reads rotated credentials only at execution time', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    const now = new Date().toISOString();
    harness.stateService.addProject({
      id: 'project-b', slug: 'project-b', name: 'project-b', kind: 'git',
      dockerNetwork: 'cds-proj-project-b', legacyFlag: false, createdAt: now, updatedAt: now,
    });
    for (const [projectId, port, password] of [
      ['prd-agent', 27017, 'project-a-canary'],
      ['project-b', 27018, 'project-b-old-canary'],
    ] as const) {
      harness.stateService.addInfraService({
        id: 'mongodb', projectId, name: `${projectId}-mongo`, dockerImage: 'mongo:7',
        containerPort: 27017, hostPort: port, containerName: `${projectId}-mongo`, status: 'running',
        env: { MONGO_INITDB_ROOT_USERNAME: `${projectId}-root`, MONGO_INITDB_ROOT_PASSWORD: password },
        volumes: [], createdAt: now,
      });
    }
    harness.shell.addResponsePattern(/listDatabases/, () => ({ stdout: '[]\n', stderr: '', exitCode: 0 }));
    harness.shell.addResponsePattern(/.*/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    await new Promise<void>((resolve) => { server = harness.app.listen(0, '127.0.0.1', resolve); });

    const connection = {
      type: 'local', host: '', port: 0, projectId: 'project-b', serviceId: 'mongodb', database: 'app',
    };
    const first = await request(server!, 'POST', '/api/data-migrations/list-databases', { connection }, { 'x-test-cookie-auth': '1' });
    expect(first.status).toBe(200);
    expect(harness.shell.commands.at(-1)).toContain('--port');
    expect(harness.shell.commands.at(-1)).toContain('27018');
    expect(harness.shell.commands.at(-1)).not.toContain('project-b-old-canary');
    expect(harness.shell.stdins.at(-1)).toBe('project-b-old-canary\n');

    const ambiguous = await request(server!, 'POST', '/api/data-migrations/list-databases', {
      connection: { type: 'local', host: '', port: 0, database: 'app' },
    }, { 'x-test-cookie-auth': '1' });
    expect(ambiguous.body.databases).toEqual([]);
    expect(ambiguous.body.error).toMatch(/不唯一/);

    harness.stateService.updateInfraService('mongodb', {
      env: {
        MONGO_INITDB_ROOT_USERNAME: 'project-b-rotated-root',
        MONGO_INITDB_ROOT_PASSWORD: 'project-b-new-canary',
      },
    }, 'project-b');
    const second = await request(server!, 'POST', '/api/data-migrations/list-databases', { connection }, { 'x-test-cookie-auth': '1' });
    expect(second.status).toBe(200);
    expect(harness.shell.commands.at(-1)).not.toContain('project-b-new-canary');
    expect(harness.shell.stdins.at(-1)).toBe('project-b-new-canary\n');
    expect(JSON.stringify(second.body)).not.toContain('project-b-new-canary');
  });

  it('runs audited MongoDB writes with admin confirmation', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'mongo-main',
      projectId: 'prd-agent',
      name: 'mongo-main',
      dockerImage: 'mongo:7',
      containerPort: 27017,
      hostPort: 27017,
      containerName: 'cds-mongo-main',
      status: 'running',
      dbName: 'app',
      env: {
        MONGO_INITDB_ROOT_USERNAME: 'app',
        MONGO_INITDB_ROOT_PASSWORD: 'pw',
        MONGO_INITDB_DATABASE: 'app',
      },
      volumes: [],
    });
    harness.shell.addResponsePattern(/insertOne/, () => ({
      stdout: '{"acknowledged":true,"insertedId":"abc123"}\n',
      stderr: '',
      exitCode: 0,
    }));
    harness.shell.addResponsePattern(/.*/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const res = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Amongo-main/data/mongo/write',
      {
        action: 'insertOne',
        database: 'app',
        collection: 'users',
        document: { name: 'Ada' },
        confirmResourceName: 'mongo-main',
      },
      { 'x-test-cookie-auth': '1' },
    );

    expect(res.status).toBe(200);
    expect(res.body.result).toEqual({ acknowledged: true, insertedId: 'abc123' });
    expect(harness.shell.commands.some((cmd) => cmd.includes('insertOne'))).toBe(true);
  });

  it('returns a usable Redis external connection string with the real password', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'redis-main',
      projectId: 'prd-agent',
      name: 'redis-main',
      dockerImage: 'redis:7',
      containerPort: 6379,
      hostPort: 6379,
      containerName: 'cds-redis-main',
      status: 'running',
      env: { REDIS_PASSWORD: 'redis-secret' },
      volumes: [],
    });
    harness.stateService.upsertResourceExternalAccess({
      projectId: 'prd-agent',
      branchId: 'main-branch',
      resourceId: 'infra:redis-main',
      enabled: true,
      kind: 'tcp',
      address: 'tcp://miduo.org:43111',
      host: 'miduo.org',
      port: 43111,
      allowlist: ['203.0.113.10/32'],
      allowlistEnforced: true,
      updatedBy: 'test',
    });
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const res = await request(
      server!,
      'GET',
      '/api/branches/main-branch/resources/infra%3Aredis-main/connection-string?scope=external',
      undefined,
      { 'x-test-project-key': '1' },
    );

    expect(res.status).toBe(200);
    expect(res.body.connectionString).toBe('redis://:redis-secret@miduo.org:43111');
    expect(res.body.maskedConnectionString).toBe('redis://:******@miduo.org:43111');
  });

  it('expires temporary external access before returning connection strings', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'redis-main',
      projectId: 'prd-agent',
      name: 'redis-main',
      dockerImage: 'redis:7',
      containerPort: 6379,
      hostPort: 6379,
      containerName: 'cds-redis-main',
      status: 'running',
      env: { REDIS_PASSWORD: 'redis-secret' },
      volumes: [],
    });
    harness.stateService.upsertResourceExternalAccess({
      projectId: 'prd-agent',
      branchId: 'main-branch',
      resourceId: 'infra:redis-main',
      enabled: true,
      kind: 'tcp',
      address: 'tcp://miduo.org:43111',
      host: 'miduo.org',
      port: 43111,
      connectionString: 'redis://:redis-secret@miduo.org:43111',
      proxyContainerName: 'cds-ext-redis-main',
      targetHost: 'cds-redis-main',
      targetPort: 6379,
      allowlistEnforced: true,
      firewallChain: 'CDS_EXT_REDIS',
      allowlist: ['203.0.113.10/32'],
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
      updatedBy: 'test',
    });
    harness.shell.addResponsePattern(/.*/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const res = await request(
      server!,
      'GET',
      '/api/branches/main-branch/resources/infra%3Aredis-main/connection-string?scope=external',
      undefined,
      { 'x-test-project-key': '1' },
    );

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('资源尚未开启公网访问，无法生成外部连接串');
    const policy = harness.stateService.getResourceExternalAccess('prd-agent', 'main-branch', 'infra:redis-main');
    expect(policy?.enabled).toBe(false);
    expect(harness.shell.commands.some((cmd) => cmd.includes('docker rm -f') && cmd.includes('cds-ext-redis-main'))).toBe(true);
  });

  it('blocks connection string reveal for unscoped AI callers', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'redis-main',
      projectId: 'prd-agent',
      name: 'redis-main',
      dockerImage: 'redis:7',
      containerPort: 6379,
      hostPort: 6379,
      containerName: 'cds-redis-main',
      status: 'running',
      env: { REDIS_PASSWORD: 'redis-secret' },
      volumes: [],
    });
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const res = await request(
      server!,
      'GET',
      '/api/branches/main-branch/resources/infra%3Aredis-main/connection-string?scope=internal',
      undefined,
      { 'x-test-ai-session': '1' },
    );

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('forbidden_secret_reveal');
  });

  it('does not trust client-supplied resource role headers for destructive actions', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'redis-main',
      projectId: 'prd-agent',
      name: 'redis-main',
      dockerImage: 'redis:7',
      containerPort: 6379,
      hostPort: 6379,
      containerName: 'cds-redis-main',
      status: 'running',
      env: {},
      volumes: [],
    });
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const res = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Aredis-main/clear-data',
      { confirmResourceName: 'Redis 7' },
      { 'x-cds-resource-role': 'admin' },
    );

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('resource_permission_denied');
    expect(res.body.role).toBe('member');
  });

  it('uses the target Mongo database as authSource for branch-created users', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'mongo-main',
      projectId: 'prd-agent',
      name: 'MongoDB 8',
      dockerImage: 'mongo:7',
      containerPort: 27017,
      hostPort: 27017,
      containerName: 'cds-mongo-main',
      status: 'running',
      dbName: 'app',
      env: {
        MONGO_INITDB_ROOT_USERNAME: 'root',
        MONGO_INITDB_ROOT_PASSWORD: 'root-pw',
      },
      volumes: [],
    });
    harness.shell.addResponsePattern(/docker exec .* mongosh /, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    harness.shell.addResponsePattern(/.*/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const res = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Amongo-main/credentials/reset',
      { confirmResourceName: 'MongoDB 8' },
      { 'x-test-cookie-auth': '1' },
    );

    expect(res.status).toBe(200);
    expect(res.body.injectedEnv.MONGODB_URL).toContain('/app?authSource=app');
    expect(res.body.injectedEnv.MONGODB_AUTH_SOURCE).toBe('app');
  });

  it('uses branch Mongo authSource when reading data with branch-created users', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'mongo-main',
      projectId: 'prd-agent',
      name: 'mongo-main',
      dockerImage: 'mongo:7',
      containerPort: 27017,
      hostPort: 27017,
      containerName: 'cds-mongo-main',
      status: 'running',
      dbName: 'shared',
      env: {
        MONGO_INITDB_ROOT_USERNAME: 'root',
        MONGO_INITDB_ROOT_PASSWORD: 'root-pw',
      },
      volumes: [],
    });
    harness.stateService.setCustomEnvVar('MONGODB_DATABASE', 'branchdb', 'main-branch');
    harness.stateService.setCustomEnvVar('MONGODB_USERNAME', 'cds_main', 'main-branch');
    harness.stateService.setCustomEnvVar('MONGODB_PASSWORD', 'branch-pw', 'main-branch');
    harness.stateService.setCustomEnvVar('MONGODB_AUTH_SOURCE', 'branchdb', 'main-branch');
    harness.shell.addResponsePattern(/mongosh.*branchdb.*--authenticationDatabase.*branchdb/s, () => ({
      stdout: '[{"name":"orders","type":"collection"}]\n',
      stderr: '',
      exitCode: 0,
    }));
    harness.shell.addResponsePattern(/.*/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const res = await request(
      server!,
      'GET',
      '/api/branches/main-branch/resources/infra%3Amongo-main/data/mongo/collections',
    );

    expect(res.status).toBe(200);
    expect(res.body.database).toBe('branchdb');
    expect(res.body.collections).toEqual([{ name: 'orders', type: 'collection' }]);
    expect(harness.shell.commands.some((cmd) => cmd.includes('branchdb') && cmd.includes('--authenticationDatabase'))).toBe(true);
    expect(harness.shell.commands.join('\n')).not.toContain('branch-pw');
    expect(harness.shell.stdins.some((stdin) => Boolean(stdin))).toBe(true);
  });

  it('lists Redis backups for cache resources', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'redis-main',
      projectId: 'prd-agent',
      name: 'redis-main',
      dockerImage: 'redis:7',
      containerPort: 6379,
      hostPort: 6379,
      containerName: 'cds-redis-main',
      status: 'running',
      env: {},
      volumes: [],
    });
    harness.shell.addResponsePattern(/python3 .*redis-main-main-branch/s, () => ({
      stdout: JSON.stringify([
        { name: 'redis-main-main-branch-instance-redis-manual-20260610T000000Z.rdb', size: 12, mtime: 1710000000, index: 0 },
        { name: 'redis-main-main-branch-other-instance-redis-manual-20260610T000000Z.rdb', size: 13, mtime: 1710000000, index: 0 },
      ]),
      stderr: '',
      exitCode: 0,
    }));
    harness.shell.addResponsePattern(/.*/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const res = await request(server!, 'GET', '/api/branches/main-branch/resources/infra%3Aredis-main/backups');

    expect(res.status).toBe(200);
    expect(res.body.runtime).toBe('redis');
    expect(res.body.supported).toBe(true);
    expect(res.body.backups).toHaveLength(1);
    expect(harness.shell.commands.some(command => command.includes('mkdir -p'))).toBe(false);
    expect(res.body.backups[0].name).toBe('redis-main-main-branch-instance-redis-manual-20260610T000000Z.rdb');
  });

  it('rejects restoring a backup owned by another resource or branch', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'postgres-main',
      projectId: 'prd-agent',
      name: 'PostgreSQL 16',
      dockerImage: 'postgres:16',
      containerPort: 5432,
      hostPort: 5432,
      containerName: 'cds-postgres-main',
      status: 'running',
      dbName: 'app',
      env: { POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: 'pw', POSTGRES_DB: 'app' },
      volumes: [],
    });
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const res = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Apostgres-main/restore-backup',
      {
        backupName: 'other-main-branch-app-postgres-manual-20260610T000000Z.sql.gz',
        confirmResourceName: 'PostgreSQL 16',
      },
      { 'x-test-cookie-auth': '1' },
    );

    expect(res.status).toBe(409);
    expect(res.body.error).toContain('备份文件不属于当前资源或分支');
    expect(harness.shell.commands).toHaveLength(0);
  });

  it('refuses to delete shared databases without branch-owned database env', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'mysql-main',
      projectId: 'prd-agent',
      name: 'MySQL 8',
      dockerImage: 'mysql:8',
      containerPort: 3306,
      hostPort: 3306,
      containerName: 'cds-mysql-main',
      status: 'running',
      dbName: 'shared_app',
      env: { MYSQL_ROOT_PASSWORD: 'root-pw', MYSQL_DATABASE: 'shared_app' },
      volumes: [],
    });
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const res = await request(
      server!,
      'DELETE',
      '/api/branches/main-branch/resources/infra%3Amysql-main',
      { confirmResourceName: 'MySQL 8' },
      { 'x-test-cookie-auth': '1' },
    );

    expect(res.status).toBe(409);
    expect(res.body.error).toContain('拒绝删除共享数据库');
    expect(harness.shell.commands.some((cmd) => cmd.includes('DROP DATABASE') || cmd.includes('mysqldump'))).toBe(false);
  });

  it('describes ready workbench capability for SQL database resources', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'mysql-main',
      projectId: 'prd-agent',
      name: 'MySQL 8',
      dockerImage: 'mysql:8',
      containerPort: 3306,
      hostPort: 3306,
      containerName: 'cds-mysql-main',
      status: 'running',
      dbName: 'app',
      env: { MYSQL_ROOT_PASSWORD: 'root-pw', MYSQL_DATABASE: 'app' },
      volumes: [],
    });
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const res = await request(server!, 'GET', '/api/branches/main-branch/resources/infra%3Amysql-main/workbench-capability');

    expect(res.status).toBe(200);
    expect(res.body.capability.runtimeKey).toBe('mysql');
    expect(res.body.capability.runner).toBe('sql');
    expect(res.body.capability.ready).toBe(true);
    expect(res.body.capability.resultModes).toEqual(['table', 'json', 'output']);
  });

  it('keeps PostgreSQL schema in table tree and preview queries', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'postgres-main',
      projectId: 'prd-agent',
      name: 'PostgreSQL 16',
      dockerImage: 'postgres:16',
      containerPort: 5432,
      hostPort: 5432,
      containerName: 'cds-postgres-main',
      status: 'running',
      dbName: 'app',
      env: { POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: 'pw', POSTGRES_DB: 'app' },
      volumes: [],
    });
    harness.sqlExecutor.mockResolvedValue(sqlResult(['table_schema', 'table_name', 'table_type'], [["public", "users", "BASE TABLE"], ["audit", "events", "BASE TABLE"]]));
    harness.sqlExecutor.mockImplementation(async options => options.sql.includes('information_schema.tables') ? sqlResult(['table_schema', 'table_name', 'table_type'], [['public', 'users', 'BASE TABLE'], ['audit', 'events', 'BASE TABLE']]) : sqlResult(['id', 'name'], [['1', 'created']]));
    harness.shell.addResponsePattern(/.*/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const tables = await request(server!, 'GET', '/api/branches/main-branch/resources/infra%3Apostgres-main/data/tables');
    const preview = await request(server!, 'GET', '/api/branches/main-branch/resources/infra%3Apostgres-main/data/preview?schema=audit&table=events');

    expect(tables.status).toBe(200);
    expect(tables.body.tables).toEqual([
      { schema: 'public', name: 'users', fullName: 'public.users', type: 'BASE TABLE' },
      { schema: 'audit', name: 'events', fullName: 'audit.events', type: 'BASE TABLE' },
    ]);
    expect(preview.status).toBe(200);
    expect(preview.body.schema).toBe('audit');
    expect(preview.body.table).toBe('events');
    expect(harness.sqlExecutor.mock.calls.some(([options]) => options.sql === 'SELECT * FROM "audit"."events" LIMIT 50' && options.readOnly)).toBe(true);
  });

  it('只读多查询返回独立结果集，写入混入被拦且一个进程执行全部查询', async () => {
    const harness = makeHarness(); tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({ id: 'mysql-results', projectId: 'prd-agent', name: 'MySQL results', dockerImage: 'mysql:8', containerPort: 3306, hostPort: 19001, containerName: 'cds-mysql-results', status: 'running', dbName: 'app', env: { MYSQL_ROOT_PASSWORD: 'pw', MYSQL_DATABASE: 'app' }, volumes: [] });
    harness.sqlExecutor.mockResolvedValue({ ...sqlResult(['a'], [['1']]), resultSets: [{ columns: ['a'], rows: [['1']], rowCount: 1 }, { columns: ['b'], rows: [['2']], rowCount: 1 }] });
    await new Promise<void>((resolve) => { server = harness.app.listen(0, '127.0.0.1', resolve); });
    const url = '/api/branches/main-branch/resources/infra%3Amysql-results/data/query';
    const result = await request(server!, 'POST', url, { sql: 'SELECT 1 AS a; SELECT 2 AS b' }, { 'x-test-project-key': '1' });
    expect(result.status).toBe(200);
    expect(result.body.resultSets.map((item: any) => item.rows)).toEqual([[['1']], [['2']]]);
    expect(harness.sqlExecutor).toHaveBeenCalledTimes(1);
    expect(harness.sqlExecutor.mock.calls[0][0]).toMatchObject({ sql: 'SELECT 1 AS a; SELECT 2 AS b', readOnly: true });
    const denied = await request(server!, 'POST', url, { sql: 'SELECT 1; UPDATE sample SET n=2' }, { 'x-test-project-key': '1' });
    expect(denied.status).toBe(400);
    expect(harness.sqlExecutor).toHaveBeenCalledTimes(1);
  });

  it('PostgreSQL SELECT INTO 不能绕过项目 Key 的写入审批，普通查询仍使用只读事务', async () => {
    const harness = makeHarness(); tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({ id: 'postgres-policy', projectId: 'prd-agent', name: 'PostgreSQL policy', dockerImage: 'postgres:16', containerPort: 5432, hostPort: 19002, containerName: 'cds-postgres-policy', status: 'running', dbName: 'app', env: { POSTGRES_USER: 'app', POSTGRES_PASSWORD: 'pw', POSTGRES_DB: 'app' }, volumes: [] });
    await new Promise<void>(resolve => { server = harness.app.listen(0, '127.0.0.1', resolve); });
    const base = '/api/branches/main-branch/resources/infra%3Apostgres-policy/data';
    for (const sql of ['SELECT id INTO qa_copy FROM qa_items', 'SELECT 1; SELECT id INTO/**/TEMP qa_copy FROM qa_items']) {
      expect((await request(server!, 'POST', `${base}/query`, { sql }, { 'x-test-project-key': '1' })).status).toBe(400);
      expect((await request(server!, 'POST', `${base}/query-write`, { sql, confirmResourceName: 'PostgreSQL policy' }, { 'x-test-project-key': '1' })).status).toBe(403);
    }
    expect(harness.sqlExecutor).not.toHaveBeenCalled();
    expect((await request(server!, 'POST', `${base}/query`, { sql: 'SELECT 1' }, { 'x-test-project-key': '1' })).status).toBe(200);
    expect(harness.sqlExecutor.mock.calls[0][0]).toMatchObject({ runtime: 'postgres', readOnly: true });
  });

  it('SSH 连接说明只生成本地转发命令，保留凭据权限且拒绝非法目标', async () => {
    const harness = makeHarness(); tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({ id: 'mysql-ssh', projectId: 'prd-agent', name: 'MySQL SSH', dockerImage: 'mysql:8', containerPort: 3306, hostPort: 19001, containerName: 'cds-mysql-ssh', status: 'running', dbName: 'app', env: { MYSQL_USER: 'app_user', MYSQL_PASSWORD: 'pw', MYSQL_DATABASE: 'app' }, volumes: [] });
    await new Promise<void>((resolve) => { server = harness.app.listen(0, '127.0.0.1', resolve); });
    const url = '/api/branches/main-branch/resources/infra%3Amysql-ssh/connection-string?scope=ssh&localPort=13306&sshTarget=root%40mycds';
    expect((await request(server!, 'GET', url, undefined, { 'x-test-ai-session': '1' })).status).toBe(403);
    expect((await request(server!, 'GET', url, undefined, { 'x-test-project-key': 'other' })).status).toBe(403);
    const result = await request(server!, 'GET', url, undefined, { 'x-test-cookie-auth': '1' });
    expect(result.status).toBe(200);
    expect(result.body.sshCommand).toContain('127.0.0.1:13306:127.0.0.1:19001');
    expect(result.body.connectionString).toContain('@127.0.0.1:13306/');
    expect(result.body.maskedConnectionString).not.toContain(':pw@');
    expect((await request(server!, 'GET', url.replace('root%40mycds', 'root%40mycds%3Btouch'), undefined, { 'x-test-cookie-auth': '1' })).status).toBe(400);
    expect(harness.shell.commands.some((cmd) => cmd.includes('docker run') || cmd.startsWith('ssh '))).toBe(false);
  });

  it('批量修改只启动一个数据库连接，输出原始结果；失败和普通项目 Key 不能报成功', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({ id: 'mysql-batch', projectId: 'prd-agent', name: 'MySQL batch', dockerImage: 'mysql:8', containerPort: 3306, hostPort: 3306, containerName: 'cds-mysql-batch', status: 'running', dbName: 'app', env: { MYSQL_ROOT_PASSWORD: 'pw', MYSQL_DATABASE: 'app' }, volumes: [] });
    harness.sqlExecutor.mockImplementation(async options => {
      if (options.sql.includes('missing_table')) throw new SqlConsoleExecutionError('missing_table', sqlResult([], [], 'Query OK, 1 row affected'));
      return sqlResult([], [], 'Query OK, 1 row affected\nQuery OK, 1 row affected');
    });
    await new Promise<void>((resolve) => { server = harness.app.listen(0, '127.0.0.1', resolve); });
    const base = '/api/branches/main-branch/resources/infra%3Amysql-batch/data/query-write';
    const fullNetwork=await request(server!, 'POST', '/api/branches/main-branch/resources/infra%3Amysql-batch/database-passes', {allowlist:['0.0.0.0/1','128.0.0.0/1'],ttlMinutes:30}, {'x-test-cookie-auth':'1'});
    expect(fullNetwork.status).toBe(409);expect(fullNetwork.body.error).toContain('覆盖全部');

    const sql = 'UPDATE sample SET n=1; UPDATE sample SET n=2';
    const body = { sql, confirmResourceName: 'MySQL batch' };
    const denied = await request(server!, 'POST', base, body, { 'x-test-project-key': '1' });
    expect(denied.status).toBe(403);
    expect(harness.sqlExecutor).not.toHaveBeenCalled();
    const ambiguous = await request(server!, 'POST', base, { ...body, sql: String.raw`UPDATE demo SET x='a\'; LOAD/**/DATA INFILE '/tmp/p' INTO TABLE demo; SELECT 'x'` }, { 'x-test-cookie-auth': '1' });
    expect(ambiguous.status).toBe(400);
    expect(harness.sqlExecutor).not.toHaveBeenCalled();
    for (const marker of ['/*!', '/*M!']) {
      const executable = await request(server!, 'POST', base, { ...body, sql: `UPDATE sample SET n=1; ${marker} SHUTDOWN */` }, { 'x-test-cookie-auth': '1' });
      expect(executable.status).toBe(400); expect(executable.body.error).toContain('可执行注释');
      expect(harness.sqlExecutor).not.toHaveBeenCalled();
    }
    const success = await request(server!, 'POST', base, body, { 'x-test-cookie-auth': '1' });
    expect(success.status).toBe(200);
    expect(success.body.output).toContain('1 row affected');
    expect(harness.sqlExecutor).toHaveBeenCalledTimes(1);
    expect(harness.sqlExecutor.mock.calls[0][0]).toMatchObject({ sql, readOnly: false });
    const failure = await request(server!, 'POST', base, { ...body, sql: 'UPDATE sample SET n=1; UPDATE missing_table SET n=2' }, { 'x-test-cookie-auth': '1' });
    expect(failure.status).toBe(500);
    expect(failure.body.error).toContain('missing_table');
    expect(failure.body.partialResult.output).toContain('Query OK');
  });

  it('Agent 只能申请自己项目的具体 SQL，批准前不执行，不能自批，批准后返回实际结果', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({ id: 'mysql-approval', projectId: 'prd-agent', name: 'MySQL approval', dockerImage: 'mysql:8', containerPort: 3306, hostPort: 3306, containerName: 'cds-mysql-approval', status: 'running', dbName: 'app', env: { MYSQL_ROOT_PASSWORD: 'pw', MYSQL_DATABASE: 'app' }, volumes: [] });
    harness.sqlExecutor.mockResolvedValue(sqlResult([], [], 'Query OK, 1 row affected'));
    harness.app.use('/api', createOperatorConsoleRouter({ stateService: harness.stateService, shell: harness.shell, repoRoot: harness.tmpDir }));
    await new Promise<void>((resolve) => { server = harness.app.listen(0, '127.0.0.1', resolve); });
    const body = { opId: 'database.sql', args: { projectId: 'prd-agent', branchId: 'main-branch', resourceId: 'infra:mysql-approval', sql: 'UPDATE sample SET n=1; UPDATE sample SET n=2' } };
    const endpoint = '/api/cds-system/operator/request';
    expect((await request(server!, 'POST', endpoint, body, { 'x-test-project-key': 'other' })).status).toBe(403);
    expect((await request(server!, 'POST', endpoint, body, { 'x-test-ai-session': '1' })).status).toBe(403);
    const pending = await request(server!, 'POST', endpoint, body, { 'x-test-project-key': '1' });
    expect(pending.status).toBe(202);
    expect(pending.body.request.status).toBe('pending');
    expect(harness.sqlExecutor).not.toHaveBeenCalled();
    const id = pending.body.request.id;
    const approve = `/api/cds-system/operator/requests/${id}/approve`;
    expect((await request(server!, 'POST', approve, { scope: 'once' }, { 'x-test-project-key': '1' })).status).toBe(403);
    expect((await request(server!, 'POST', approve, { scope: 'once' }, { 'x-test-cookie-auth': '1' })).status).toBe(200);
    let done;
    for (let i = 0; i < 50; i += 1) {
      done = await request(server!, 'GET', `/api/cds-system/operator/requests/${id}`, undefined, { 'x-test-cookie-auth': '1' });
      if (done.body.request.status === 'completed') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(done!.body.request.status).toBe('completed');
    expect(done!.body.request.result.details.output).toContain('1 row affected');
    expect(harness.sqlExecutor).toHaveBeenCalledTimes(1);
  });

  describe('SQL Server 建库审批', () => {
    const endpoint = '/api/cds-system/operator/request';
    const owner = { 'x-test-cookie-auth': '1' };
    const project = { 'x-test-project-key': '1' };
    const badProject = { 'x-test-project-key': 'other' };
    const submit = (sql = 'CREATE DATABASE [Preview_2026];', extra = {}, caller = project) =>
      request(server!, 'POST', endpoint, { opId: 'database.sql', args: {
        projectId: 'prd-agent', branchId: 'main-branch', resourceId: 'infra:sales', sql, ...extra,
      } }, caller);

    async function start(preset = false) {
      const h = makeHarness();
      tmpDir = h.tmpDir;
      h.stateService.addInfraService({
        id: 'sales', projectId: 'prd-agent', name: 'shared', dockerImage: 'mcr.microsoft.com/mssql/server:2022-latest',
        ...(preset && { basePresetId: 'sqlserver' }),
        containerPort: 1433, hostPort: 23143, containerName: 'fixture', status: 'running',
        env: preset ? { MSSQL_SA_PASSWORD: 'private-secret' } : { SA_PASSWORD: 'private-secret' },
        volumes: [], createdAt: '2026-12-10T00:00:00.000Z',
      });
      const container = {
        id: 'a'.repeat(64), name: '/fixture', image: 'sha256:' + 'c'.repeat(64), running: true, network: 'cds-proj-prd-agent',
        managed: 'true', type: 'infra', instance: computeCdsInstanceId(h.config.repoRoot), project: 'prd-agent', service: 'sales',
      };
      const probe = vi.fn(() => ({ exitCode: 0, stdout: 'CDS_CLIENT_READY\n', stderr: '' }));
      const create = vi.fn((_stdin: string) => ({ exitCode: 0, stdout: 'CDS_DATABASE_ONLINE\n', stderr: '' }));
      h.shell.addResponsePattern(/^docker container inspect .* 'fixture'$/, () =>
        ({ exitCode: 0, stdout: JSON.stringify(container), stderr: '' }));
      h.shell.addResponsePattern(/^docker image inspect .* sha256:c{64}$/, () => ({
        exitCode: 0, stdout: JSON.stringify(preset
          ? [null, ['mcr.microsoft.com/mssql/server@sha256:' + 'd'.repeat(64)]]
          : [['mcr.microsoft.com/mssql/server:2022-latest'], []]), stderr: '',
      }));
      h.shell.addResponsePattern(/^docker exec -i [a-f0-9]{64} \/bin\/sh -s$/, (_, opts) =>
        opts?.stdin?.includes('CDS_CLIENT_READY') ? probe() : create(opts?.stdin || ''));
      const attach = () => createOperatorConsoleRouter({ stateService: h.stateService, shell: h.shell, repoRoot: h.tmpDir });
      h.app.use('/api', attach());
      await new Promise<void>(resolve => { server = h.app.listen(0, '127.0.0.1', resolve); });
      const stored = () => fs.readFileSync(path.join(path.dirname(h.stateService.getCacheBase()), 'operator-approvals.json'), 'utf8');
      const restore = () => {
        operatorApprovalService.init({ shell: h.shell, stateService: h.stateService, repoRoot: h.tmpDir });
        attach();
      };
      return { ...h, container, probe, create, stored, restore };
    }

    it('网页只读查表复用项目授权和实名管理员身份，不能转授、写入或继续使用旧实例', async () => {
      const h = await start();
      const url = '/api/branches/main-branch/resources/infra%3Asales/data/sqlserver-read';
      const admin = { 'x-test-session-admin': '1' };
      const call = (payload: unknown, headers: Record<string, string> = owner) => request(server!, 'POST', url, payload, headers);
      const catalog = { action: 'catalog' };
      const open = { action: 'open', database: 'Preview_2026', minutes: 5 };
      const data = { guid: '12345678-abcd-1234-abcd-123456789012', tables: [{ id: 7, schema: 'dbo', name: 'Items' }] };
      h.create.mockImplementation(script => {
        const value = script.includes('sys.databases') ? [{ name: 'Preview_2026' }]
          : script.includes('sp_executesql') ? { columns: [{ name: 'Text', id: 1 }], rows: [{ 1: 'PRIVATE_ROW' }] } : data;
        return { exitCode: 0, stderr: '', stdout: 'CDS_READ:' + Buffer.from(JSON.stringify(value), 'utf16le').toString('hex') };
      });
      for (const headers of [{}, project, badProject, { 'x-test-ai-session': '1' }, { 'x-test-viewer': '1' }]) {
        expect((await call(catalog, headers)).status).toBe(403);
      }
      expect((await call({ ...open, sql: 'UPDATE Items SET x = 0' })).status).toBe(400);
      expect((await call({ ...open, database: 'master' })).status).toBe(400);
      expect((await call({ ...open, minutes: 31 })).status).toBe(400);
      expect(h.create).not.toHaveBeenCalled();
      for (const human of [owner, admin]) {
        expect((await call(catalog, human)).body.databases).toEqual(['Preview_2026']);
      }
      const session = await call(open, admin);
      expect(session.status).toBe(200);
      expect(session.body).not.toHaveProperty('guid');
      const read = { action: 'read', id: session.body.id, tableId: 7, limit: 10 };
      expect((await call(read)).status).toBe(410);
      expect((await call({ ...read, database: 'other' }, admin)).status).toBe(400);
      expect((await call({ ...read, tableId: 8 }, admin)).status).toBe(400);
      expect((await call({ ...read, limit: 100 }, admin)).status).toBe(400);
      expect((await call(read, admin)).body.rows).toEqual([['PRIVATE_ROW']]);
      h.container.id = 'b'.repeat(64);
      expect((await call(read, admin)).status).toBe(410);
      expect((await call({ action: 'close', id: read.id }, admin)).body).toEqual({ ended: true });
      expect(JSON.stringify(h.stateService.getActivityLogs('prd-agent'))).not.toContain('PRIVATE_ROW');
      expect(h.sqlExecutor).not.toHaveBeenCalled();
    });

    async function approve(id: string, scope = 'once', approver: Record<string, string> = owner) {
      const url = endpoint + 's/' + id;
      expect((await request(server!, 'POST', url + '/approve', { scope }, approver)).status).toBe(200);
      for (let i = 0; i < 50; i++) {
        const { body } = await request(server!, 'GET', url, undefined, project);
        if (['completed', 'failed'].includes(body.request.status)) return body;
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      throw new Error('未收到终态回执');
    }

    describe('预览库一次性初始化', () => {
      const opId = 'database.sqlserver-preview';
      const sha = 'd'.repeat(40);
      const imageId = 'sha256:' + 'e'.repeat(64);
      const guid = '00000000-1111-2222-3333-444444444444';
      const args = {
        projectId: 'prd-agent', branchId: 'main-branch', profileId: 'preview-api', resourceId: 'infra:sales',
        database: 'preview_db', mode: 'existing', configResourceId: 'infra:config', redisResourceId: 'infra:locks',
        login: 'preview_ro', ownerProperty: 'PreviewOwner', readTables: ['dbo.Activity', 'dbo.Extend'],
      };
      const submitPreview = (overrides = {}, headers = project) =>
        request(server!, 'POST', endpoint, { opId, args: { ...args, ...overrides } }, headers);

      async function scenario(localArtifact = false) {
        const h = await start();
        const entry = h.stateService.getBranch(args.branchId)!;
        const env = {
          ASPNETCORE_ENVIRONMENT: 'CdsPreview', DOTNET_ENVIRONMENT: 'CdsPreview', current_env: 'cds',
          CDS_PROJECT_ID: args.projectId, CDS_BRANCH: args.branchId, CDS_SQL_RESOURCE: args.resourceId,
          DatabaseMigration__Server: 'sales,1433', DatabaseMigration__TargetDatabase: args.database,
          DatabaseMigration__Enabled: 'false', DatabaseMigration__SeedEnabled: 'false', apollo__MetaServer: 'http://config:8080',
        };
        h.stateService.addBuildProfile({
          id: args.profileId, projectId: args.projectId, dockerImage: 'registry/api:sha-' + sha, name: 'preview',
          env, prebuiltImage: true, localArtifact, workDir: '.', containerPort: 8080, cacheMounts: [],
        });
        h.stateService.addInfraService({
          id: 'config', projectId: args.projectId, name: 'config', dockerImage: 'registry/config:1', containerPort: 8080,
          hostPort: 21234, containerName: 'config', status: 'running', env: { DB_PASSWORD: "O'Brien9!$(client)" }, volumes: [],
        });
        h.stateService.addInfraService({
          id: 'locks', projectId: args.projectId, name: 'redis', dockerImage: 'redis:7', containerPort: 6379, hostPort: 21235,
          containerName: 'locks', status: 'running', env: {}, command: ['redis-server','--requirepass','lock-private'], volumes: [],
        });
        h.shell.addResponsePattern(/^docker image inspect .* 'registry\/api:sha-d{40}'$/, () =>
          ({ exitCode: 0, stdout: imageId, stderr: '' }));
        const result = (stdout: string) => ({ exitCode: 0, stdout, stderr: '' });
        h.create.mockImplementation(sql => {
          if (sql.includes('CDS_EMPTY:')) return result('CDS_EMPTY:' + (sql.includes('CDS_EMPTY:absent') ? 'absent' : guid));
          if (sql.includes('CDS_PREPARED:')) return result(`CDS_PREPARED:${guid}:${'1'.repeat(32)}:${'2'.repeat(32)}`);
          if (sql.includes('CDS_EF_READY')) return result('CDS_EF_READY');
          if (sql.includes('CDS_READS_GRANTED')) return result('CDS_READS_GRANTED');
          if (sql.includes('CDS_BOUND')) return result('CDS_BOUND');
          return { exitCode: 1, stdout: '', stderr: 'unexpected' };
        });
        const runtime = (image = imageId) => ({
          env: { ...env } as Record<string, string>, imageId: image, commitSha: sha, defaultEntrypoint: true,
        });
        const attach = (run: ReturnType<typeof runtime>) => attachSqlServerPreview({ ...h, entry }, args.profileId, run);
        const sql = () => h.create.mock.calls.map(([input]) => input).join('\n');
        return { ...h, entry, env, runtime, attach, sql };
      }

      const upgradeId = 'database.sqlserver-upgrade';
      const schemaUrl = '/api/branches/main-branch/resources/infra%3Asales/data/sqlserver-schema?profile=preview-api&database=preview_db';
      const desired = {
        projectId: args.projectId, branchId: args.branchId, profileId: args.profileId, resourceId: args.resourceId,
        database: args.database, commitSha: sha, history: ['Initial', 'Next'],
        tables: { 'dbo.Activity': ['Id'], 'dbo.Extend': ['Id'], 'dbo.Prize': ['Id', 'Title'] },
        readTables: [...args.readTables, 'dbo.Prize'],
      };
      const upgrade = (overrides = {}, headers = project) =>
        request(server!, 'POST', endpoint, { opId: upgradeId, args: { ...desired, ...overrides } }, headers);

      async function initialized() {
        const h = await scenario();
        const init = await submitPreview();
        expect((await approve(init.body.request.id)).receipt.status).toBe('completed');
        h.env.DatabaseMigration__Enabled = 'true';
        await (await h.attach(h.runtime()))!();
        h.env.DatabaseMigration__Enabled = 'false';
        const sql = h.create.getMockImplementation()!;
        const status = { history: ['Initial'], failBackup: false, failCheck: false, failSchema: false,
          rotationFailure: '', rotations: 0 };
        h.create.mockImplementation(input => {
          if (input.includes('CDS_SCHEMA_OK')) return { exitCode: Number(status.failSchema), stderr: '', stdout: [
            ...status.history.map(m => 'CDS_M:' + m), 'CDS_C:Activity:Id', 'CDS_C:Extend:Id',
            'CDS_R:Activity', 'CDS_R:Extend', 'CDS_SCHEMA_OK',
          ].join('\n') };
          if (input.includes('CDS_BACKUP_VERIFIED')) return { exitCode: Number(status.failBackup), stdout: 'CDS_BACKUP_VERIFIED', stderr: '' };
          if (input.includes('CDS_EF_READY') && status.failCheck) return { exitCode: 1, stdout: '', stderr: '' };
          if (input.includes('CDS_ROTATED')) {
            const n = ++status.rotations;
            if (n === 1 && status.rotationFailure === '目标变化') h.env.DatabaseMigration__Enabled = 'false';
            const failed = status.rotationFailure === '清理未确认' || (n === 1 && status.rotationFailure === '轮换未确认');
            return { exitCode: Number(failed), stdout: failed ? '' : 'CDS_ROTATED', stderr: '' };
          }
          return sql(input);
        });
        h.create.mockClear();
        return { ...h, status };
      }

      const library = { projectId: args.projectId, branchId: args.branchId, resourceId: args.resourceId,
        database: args.database, profileId: args.profileId, commitSha: sha };
      function running(h: Awaited<ReturnType<typeof initialized>>, image = 'registry/api:sha-' + sha, commitSha = sha) {
        h.entry.status = 'running';
        h.entry.currentVersionId = 'dv_' + '9'.repeat(24);
        vi.spyOn(h.stateService, 'getDeploymentVersion').mockReturnValue({
          ...library, commitSha, id: h.entry.currentVersionId, profiles: [{ profileId: args.profileId, artifactKind: 'prebuilt-image', artifactImage: image + '@sha256:' + '9'.repeat(64) }],
        } as never);
      }
      const maintain = (action: 'close' | 'reads' | 'examples' | 'retire', params: Record<string, unknown>, headers = project) =>
        request(server!, 'POST', endpoint, { opId: 'database.sqlserver-' + action, purpose: '核对失败记录并按已确认的范围维护原库', args: { ...library, ...params } }, headers);

      it('按项目核对列的编码和默认问号，拒绝任意列、其他项目和 SQL', async () => {
        const h = await initialized();
        const original = h.create.getMockImplementation()!;
        h.create.mockImplementation(input => input.includes('CDS_COLUMNS_OK') ? { exitCode: 0, stderr: '',
          stdout: 'CDS_COLLATION:Chinese_PRC_CI_AS\nCDS_COLUMN:0:varchar:80:SQL_Latin1_General_CP1_CI_AS:1252:280027003F003F0027002900\nCDS_COLUMNS_OK' }
          : original(input));
        const inspect = (name: string, headers = project) => request(server!, 'GET', schemaUrl + '&columns=' + encodeURIComponent(name), undefined, headers);
        expect((await inspect('dbo.Activity.Id', badProject)).status).toBe(403);
        for (const name of ['dbo.Activity.Unbound', 'dbo.Activity.Id; SELECT 1', 'dbo.__EFMigrationsHistory.MigrationId']) {
          expect((await inspect(name)).status).not.toBe(200);
        }
        expect(h.sql()).not.toContain('CDS_COLUMNS_OK');
        const result = await inspect('dbo.Activity.Id');
        expect(result.body.inspection).toMatchObject({ databaseCollation: 'Chinese_PRC_CI_AS', columns: [
          { name: 'dbo.Activity.Id', encoding: 'western', defaultKind: 'question-mark', defaultText: '??' }] });
        expect(h.sql()).not.toMatch(/ALTER |GRANT |CREATE |BACKUP /);
      });

      it('已过期的 verify 只凭失败部署、完整原基线和有效备份按失败收尾，不重放、不改写历史', async () => {
        const h = await initialized();
        const original = h.create.getMockImplementation()!;
        let verified = false;
        h.create.mockImplementation(input => input.includes('CDS_RECOVERY_VERIFIED')
          ? { exitCode: verified ? 0 : 1, stdout: 'CDS_RECOVERY_VERIFIED', stderr: '' } : original(input));
        await approve((await upgrade()).body.request.id);
        h.env.DatabaseMigration__Enabled = 'true';
        const finish = await h.attach(h.runtime());
        await finish!.abort!();
        h.env.DatabaseMigration__Enabled = 'false';
        const current = () => request(server!, 'GET', schemaUrl, undefined, project);
        const { backupId, expires } = (await current()).body.upgrade;
        const failedRunId = 'dr_' + '3'.repeat(24);
        const when = new Date().toISOString();
        const run = { ...library, id: failedRunId, status: 'failed', startedAt: when, finishedAt: when };
        vi.spyOn(h.stateService, 'getDeploymentRun').mockImplementation(id => id === failedRunId ? run as never : undefined);
        const close = () => maintain('close', { backupId, failedRunId });
        expect((await close()).body.receipt.status).toBe('not_accepted');
        vi.useFakeTimers({ toFake: ['Date'], now: expires + 5000 });
        try {
          h.create.mockClear();
          expect((await close()).body.receipt.status).toBe('not_accepted');
          verified = true;
          expect((await maintain('close', { backupId, failedRunId }, badProject)).status).toBe(403);
          expect((await maintain('close', { backupId: '0'.repeat(32), failedRunId })).body.receipt.status).toBe('not_accepted');
          run.status = 'running';
          expect((await close()).body.receipt.status).toBe('not_accepted');
          run.status = 'failed';
          h.status.history.push('New');
          expect((await close()).body.receipt.status).toBe('not_accepted');
          h.status.history.pop();
          const stale = await close();
          verified = false;
          expect((await approve(stale.body.request.id)).request.status).toBe('failed');
          expect((await current()).body.status).toBe('verify');
          expect(h.sql()).not.toContain('ALTER LOGIN');
          verified = true;
          const submitted = await close();
          expect(submitted.body.receipt.status).toBe('pending');
          expect(submitted.body.request.id).not.toBe(stale.body.request.id);
          expect((await close()).body.receipt.id).toBe(submitted.body.request.id);
          const done = await approve(submitted.body.request.id, 'session');
          expect(done.request.approvedScope).toBe('once');
          expect(done.receipt.verification).toMatchObject({ kind: 'sqlserver_failed_closed', closedFailed: true });
          expect(run.status).toBe('failed');
          expect(h.sql().match(/ALTER LOGIN/g)).toHaveLength(1);
          expect(h.sql()).not.toMatch(/RESTORE DATABASE|BACKUP DATABASE|GRANT SELECT|INSERT INTO/);
          const after = (await current()).body;
          expect(after.failedUpgrade).toMatchObject({ failedRunId, backupId });
          expect(after.upgrade).toBeUndefined();
          expect(after.lastUpgrade).toBeUndefined();
          expect((await close()).body.receipt.status).toBe('not_accepted');
          expect((await upgrade()).body.receipt.status).toBe('pending');
        } finally { vi.useRealTimers(); }
      });

      it('预览库只合并同一凭据、同一目标和用途的待审重试，不延长审批期限', async () => {
        const h = await initialized();
        running(h);
        const original = h.create.getMockImplementation()!;
        h.create.mockImplementation(input => {
          const r = original(input);
          if (input.includes('CDS_SCHEMA_OK')) r.stdout = 'CDS_C:Prize:Id\nCDS_C:Item:Id\n' + r.stdout;
          return r;
        });
        const action = { readTables: ['dbo.Prize'] };
        const submit = () => maintain('reads', action);
        const first = (await submit()).body.receipt;
        expect(first.status).toBe('pending');
        const another = await maintain('reads', action, { ...project, 'x-test-key-id': 'other-key' });
        const differentTable = await maintain('reads', { readTables: ['dbo.Item'] });
        const differentPurpose = await request(server!, 'POST', endpoint, {
          opId: 'database.sqlserver-reads', purpose: '核实另一项预览测试的查询范围', args: { ...library, ...action },
        }, project);
        h.status.history.push('NextMigration');
        const changedBaseline = await submit();
        h.status.history.pop();
        for (const response of [another, differentTable, differentPurpose, changedBaseline]) {
          expect(response.body.receipt.status).toBe('pending');
          expect(response.body.receipt.id).not.toBe(first.id);
        }
        expect((await submit()).body.receipt).toEqual(first);
        vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(first.requestedAt) + 86_400_001 });
        try {
          const renewed = (await submit()).body.receipt;
          expect(renewed.status).toBe('pending');
          expect(renewed.id).not.toBe(first.id);
        } finally { vi.useRealTimers(); }
        expect(h.sql()).not.toContain('GRANT SELECT');
      });

      it('没有新迁移时单独补业务 SELECT，保留原网页读表范围，不能附带写权或重放', async () => {
        const h = await initialized();
        const original = h.create.getMockImplementation()!;
        running(h);
        let applied = false;
        h.create.mockImplementation(input => {
          if (input.includes('CDS_BUSINESS_READS_OK')) { applied = true; return { exitCode: 0, stdout: 'CDS_BUSINESS_READS_OK', stderr: '' }; }
          const r = original(input);
          if (input.includes('CDS_SCHEMA_OK')) r.stdout = 'CDS_C:Prize:Id\n' + (applied ? 'CDS_R:Prize\n' : '') + r.stdout;
          return r;
        });
        const before = previewReadGrants(h.stateService, h.entry, args.resourceId);
        const action = { readTables: ['dbo.Prize'] };
        expect((await maintain('reads', action, badProject)).status).toBe(403);
        for (const input of [{ ...action, sql: 'GRANT' }, { readTables: ['dbo.Activity'] }, { readTables: ['dbo.Unknown'] },
          { readTables: ['dbo.Prize; DELETE'] }, { ...action, commitSha: 'f'.repeat(40) }]) {
          expect((await maintain('reads', input)).body.receipt.status).toBe('not_accepted');
        }
        const [submitted, retry] = await Promise.all([maintain('reads', action), maintain('reads', action)]);
        expect(submitted.body.receipt.status).toBe('pending');
        expect(retry.body.receipt).toEqual(submitted.body.receipt);
        expect(applied).toBe(false);
        const done = await approve(submitted.body.request.id, 'session');
        expect(done.request.approvedScope).toBe('once');
        expect(done.receipt.verification).toEqual({ kind: 'sqlserver_reads', added: 1 });
        expect(previewReadGrants(h.stateService, h.entry, args.resourceId)).toEqual(before);
        expect(h.sql()).toContain('GRANT SELECT ON OBJECT::[dbo].[Prize]');
        expect(h.sql()).not.toMatch(/GRANT (UPDATE|INSERT|DELETE)|ALTER LOGIN|CREATE LOGIN/);
        const read = await request(server!, 'GET', schemaUrl, undefined, project);
        expect(read.body.authorizedTables).toEqual([...args.readTables, 'dbo.Prize']);
        expect((await maintain('reads', action)).body.receipt.status).toBe('not_accepted');
      });

      it.each(['通过', '清理槽占满通过', '慢清理通过', '回收定时器失败', '清理失败', '镜像切换', 'CNB 通过', 'CNB 摘要不符', 'CNB 无权读取'])('独立样本工具%s，批准只生效一次，按真实撤权和数量回执', async mode => {
        const h = await initialized();
        const cnb = mode.startsWith('CNB');
        const repository = 'docker.cnb.cool/team/demo/api';
        const digest = 'sha256:' + 'c'.repeat(64);
        const app = (cnb ? repository : 'registry/api') + ':sha-' + sha;
        if (cnb) h.entry.profileOverrides = { [args.profileId]: { dockerImage: app } };
        running(h, app);
        const original = h.create.getMockImplementation()!;
        let rows = 1, launched = 0, pulls = 0, image = imageId, canRevoke = mode !== '清理失败';
        const response = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' });
        h.shell.addResponsePattern(/^docker image inspect .* 'registry\/api:preview-data-d{40}'$/, () =>
          response(JSON.stringify([image, ['dotnet', 'Demo.PreviewData.dll'], sha, null])));
        if (cnb) {
          h.shell.addResponsePattern(/^docker image inspect .* 'docker\.cnb\.cool\/team\/demo\/api:sha-d{40}'$/, () => response(imageId));
          h.shell.addResponsePattern(/^docker image inspect .* 'docker\.cnb\.cool\/team\/demo\/api:preview-data-d{40}'$/, () =>
            response(JSON.stringify([image, ['dotnet', 'Demo.PreviewData.dll'], sha, null,
              [repository + '@' + (mode === 'CNB 摘要不符' ? imageId : digest)]])));
          h.shell.addResponsePatternFirst(/^python3 -c .*manifest/s, (_, opts) => {
            const input = JSON.parse(String(opts?.stdin));
            if (input.image !== repository + ':preview-data-' + sha || input.auth !== null) throw Error('Unexpected registry scope');
            if (input.pull) pulls++;
            return response(JSON.stringify({ code: mode === 'CNB 无权读取' ? 'registry_denied' : 'registry_ok', bytes: 1, sha256: 'c'.repeat(64) }));
          });
        }
        h.shell.addResponsePattern(/^docker network create --internal cds-example-/, () => response('8'.repeat(64)));
        const cleanups: string[] = [];
        let exhausted = 0;
        h.shell.addResponsePattern(/^docker network (connect|disconnect|rm) /, (match, opts) => {
          if (match[1] === 'connect') return opts?.beforeStart ? response() : { ...response(), exitCode: 1 };
          if (mode === '清理槽占满通过') {
            if (opts?.executionPurpose === 'temporary-cleanup') {
              exhausted++;
              throw new OperationExecutionError(match[1] === 'disconnect' ? 'capacity' : 'deadline');
            }
            if (!opts?.beforeStart) return { ...response(), exitCode: 1 };
          } else if (opts?.executionPurpose !== 'temporary-cleanup') return { ...response(), exitCode: 1 };
          if (mode === '慢清理通过' && match[1] === 'disconnect') vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 121000 });
          cleanups.push(match[1]);
          return response();
        });
        h.shell.addResponsePattern(/^docker run --rm -i --pull=never /, (match, opts) => {
          const cmd = match.input || '';
          if (!cmd.includes('dotnet Demo.PreviewData.dll examples') || cmd.includes('Password=')
              || !opts?.stdin?.includes('User ID=cds_example_') || opts.stdin.includes('cds_migrate_')) return { ...response(), exitCode: 1 };
          launched++;
          rows += 33;
          return response('Goose AssemblyVersion=1.2.3.4 examples 已提交');
        });
        h.create.mockImplementation(input => {
          if (input.includes('CDS_EXAMPLE_TIMER')) return response(mode === '回收定时器失败' ? '' : 'CDS_EXAMPLE_TIMER');
          if (input.includes('CDS_EXAMPLE_COUNT:')) return response('CDS_EXAMPLE_COUNT:' + rows);
          if (input.includes('CDS_EXAMPLE_GRANTED')) return response('CDS_EXAMPLE_GRANTED');
          if (input.includes('CDS_EXAMPLE_REVOKED')) return response(canRevoke ? 'CDS_EXAMPLE_REVOKED' : '');
          return original(input);
        });
        const submit = () => maintain('examples', { insertTables: ['dbo.Activity'], expectedRows: 33,
          toolBuild: cnb ? { digest, dll: 'Demo.PreviewData.dll' } : null });
        const requested = await submit();
        expect(requested.body.receipt.status).toBe('pending');
        expect((await submit()).body.receipt.id).toBe(requested.body.request.id);
        expect(launched).toBe(0);
        expect(pulls).toBe(0);
        if (mode === '镜像切换') image = 'sha256:' + '4'.repeat(64);
        const done = await approve(requested.body.request.id, 'session').finally(() => {
          if (mode === '慢清理通过') vi.useRealTimers();
        });
        expect(done.request.approvedScope).toBe('once');
        expect(h.stored()).not.toContain('Sp9!');
        if (mode === '回收定时器失败') {
          expect(done.receipt.code).toBe('sqlserver_examples_timer');
          expect(launched).toBe(0);
          expect(h.sql()).not.toContain('CREATE LOGIN');
          expect((await request(server!, 'GET', schemaUrl, undefined, project)).body.example).toBeUndefined();
          expect((await submit()).body.receipt.status).toBe('pending');
          return;
        }
        if (cnb && mode !== 'CNB 通过') {
          expect(done.request.status).toBe('failed');
          expect(h.sql()).not.toContain('GRANT SELECT, INSERT');
          expect(launched).toBe(0);
          expect((await request(server!, 'GET', schemaUrl, undefined, project)).body.example).toBeUndefined();
          return;
        }
        expect(pulls).toBe(cnb ? 1 : 0);
        if (mode === '镜像切换') {
          expect(launched).toBe(0);
          expect(done.request.status).toBe('failed');
          return;
        }
        expect(launched).toBe(1);
        expect(h.sql()).toContain('GRANT SELECT, INSERT ON OBJECT::[dbo].[Activity]');
        expect(h.sql()).not.toContain('GRANT SELECT, INSERT ON OBJECT::[dbo].[Extend]');
        expect(h.sql()).toContain('DROP LOGIN');
        if (mode.endsWith('通过')) expect(done.receipt.verification).toEqual({ kind: 'sqlserver_examples', rows: 33, revoked: true });
        else expect(done.receipt.status).toBe('unknown');
        expect((await submit()).body.receipt.code).toBe('sqlserver_examples_pending');
        if (mode === '清理失败') {
          const { startedAt } = (await request(server!, 'GET', schemaUrl, undefined, project)).body.example;
          const retire = () => maintain('retire', { startedAt });
          expect((await retire()).body.receipt.status).toBe('not_accepted');
          vi.useFakeTimers({ toFake: ['Date'], now: startedAt + 301000 });
          try {
            canRevoke = true;
            const pending = (await retire()).body.request.id;
            expect((await retire()).body.receipt.id).toBe(pending);
            const cleaned = await approve(pending);
            expect(cleaned.receipt.verification).toEqual({ kind: 'sqlserver_example_retired', revoked: true });
            expect((await submit()).body.receipt.code).toBe('sqlserver_examples_pending');
            expect((await upgrade()).body.receipt.status).toBe('pending');
          } finally { vi.useRealTimers(); }
        }
        expect(launched).toBe(1);
        expect(cleanups).toEqual(['disconnect', 'rm']);
        if (mode === '清理槽占满通过') expect(exhausted).toBe(2);
        if (cnb || mode === '慢清理通过' || mode === '清理槽占满通过') return;
        // A -> B -> A must not replay either a completed or a retired attempt.
        const next = 'f'.repeat(40);
        const imageB = 'registry/api:sha-' + next;
        h.entry.profileOverrides = { [args.profileId]: { dockerImage: imageB } };
        running(h, imageB, next);
        h.shell.addResponsePattern(/^docker image inspect .* 'registry\/api:sha-f{40}'$/, () => response(imageId));
        h.shell.addResponsePattern(/^docker image inspect .* 'registry\/api:preview-data-f{40}'$/, () =>
          response(JSON.stringify([imageId, ['dotnet', 'Demo.PreviewData.dll'], next, null])));
        const b = await maintain('examples', { commitSha: next, insertTables: ['dbo.Activity'], expectedRows: 33, toolBuild: null });
        expect(b.body.receipt.status).toBe('pending');
        expect((await approve(b.body.request.id)).receipt.verification?.rows).toBe(33);
        h.entry.profileOverrides = {};
        running(h);
        expect((await submit()).body.receipt.code).toBe('sqlserver_examples_pending');
        expect((await request(server!, 'GET', schemaUrl, undefined, project)).body.example).toMatchObject({
          commitSha: sha, status: mode === '清理失败' ? 'retired' : 'completed',
        });
        expect(launched).toBe(2);
      });

      it('样本申请禁止自带镜像、命令、全库写或复用迁移账号，缺少工具不能发单', async () => {
        const h = await initialized();
        const params = { insertTables: ['dbo.Activity'], expectedRows: 33, toolBuild: null };
        expect((await request(server!, 'POST', endpoint, {
          opId: 'database.sqlserver-examples', args: { ...library, ...params },
        }, project)).status).toBe(400);
        expect((await maintain('examples', params)).body.receipt.code).toBe('sqlserver_target_changed');
        running(h);
        expect((await maintain('examples', params, badProject)).status).toBe(403);
        for (const extra of [{ image: 'image' }, { command: 'pilot' }, { expectedRows: 0 }, { insertTables: ['dbo.*'] },
          { login: 'migration' }, { insertTables: ['dbo.__EFMigrationsHistory'] }]) {
          expect((await maintain('examples', { ...params, ...extra })).body.receipt.status).toBe('not_accepted');
        }
        expect((await maintain('examples', params)).body.receipt.code).toBe('sqlserver_examples_unavailable');
        expect(h.sql()).not.toMatch(/CREATE LOGIN|ALTER LOGIN|GRANT |BACKUP /);
      });

      it('已绑定库增量：只读核验限定项目和库，不返回行、密码、登录 SID 或私有记录', async () => {
        const h = await initialized();
        for (const headers of [badProject, { 'x-test-ai-session': '1' }, { 'x-test-viewer': '1' }]) {
          expect((await request(server!, 'GET', schemaUrl, undefined, headers)).status).toBe(403);
        }
        expect((await request(server!, 'GET', schemaUrl.replace('preview_db', 'other'), undefined, project)).status).not.toBe(200);
        expect(h.create).not.toHaveBeenCalled();
        const res = await request(server!, 'GET', schemaUrl, undefined, project);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ database: args.database, history: ['Initial'], readTables: args.readTables,
          tables: { 'dbo.Activity': ['Id'], 'dbo.Extend': ['Id'] }, status: 'initialized' });
        expect(JSON.stringify(res.body)).not.toMatch(/nonce|businessSid|password|binding|private-secret|111111111111/i);
        expect(h.sql()).not.toMatch(/GRANT |BACKUP DATABASE|ALTER LOGIN/);
        h.status.failSchema = true;
        const drift = await request(server!, 'GET', schemaUrl, undefined, project);
        expect(drift.status).toBe(409);
        expect(drift.body.code).toBe('sqlserver_upgrade_drift');
      });

      it.each(['分支覆盖', '部署模式模板'])('原库升级按%s选择提交，与审批使用相同镜像', async mode => {
        const h = await initialized();
        const nextSha = 'f'.repeat(40);
        h.entry.githubCommitSha = 'b'.repeat(40);
        h.entry.ciTargetSha = nextSha;
        if (mode === '分支覆盖') {
          h.entry.profileOverrides = { [args.profileId]: { dockerImage: 'registry/api:sha-' + nextSha } };
        } else {
          h.stateService.updateBuildProfile(args.profileId, {
            deployModes: { fast: { label: '预构建', dockerImage: 'registry/api:sha-${CDS_COMMIT_SHA}', prebuilt: true } },
          });
          h.entry.profileOverrides = { [args.profileId]: { activeDeployMode: 'fast' } };
        }
        h.shell.addResponsePattern(/^docker image inspect .* 'registry\/api:sha-f{40}'$/, () =>
          ({ exitCode: 0, stdout: imageId, stderr: '' }));
        const result = await request(server!, 'GET', schemaUrl, undefined, project);
        expect(result.status).toBe(200);
        expect(result.body.commitSha).toBe(nextSha);
        expect((await upgrade()).body.receipt.status).toBe('not_accepted');
        const submission = await upgrade({ commitSha: result.body.commitSha });
        expect(submission.body.receipt.status).toBe('pending');
        expect(submission.body.request.args.databaseTarget.commitSha).toBe(nextSha);
      });

      it('已绑定库增量：单次审批，过期旧授权可升级，部署前备份，复核结构后授予读权', async () => {
        const h = await initialized();
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 86_400_000 });
        try {
          expect(previewReadGrants(h.stateService, h.entry, args.resourceId)).toHaveLength(1);
          const submitted = await upgrade();
          expect(submitted.body.receipt.status).toBe('pending');
          expect(submitted.body.request.args.databaseTarget.pending).toEqual(['Next']);
          h.restore();
          const done = await approve(submitted.body.request.id, 'session');
          expect(done.request.approvedScope).toBe('once');
          expect(done.receipt).toMatchObject({ status: 'completed', verification: { kind: 'sqlserver_upgrade', prepared: true } });
          expect((await upgrade()).body.receipt.status).toBe('not_accepted');
          expect(h.sql()).not.toMatch(/CREATE (DATABASE|LOGIN)|GRANT |BACKUP DATABASE/);
          h.env.DatabaseMigration__Enabled = 'true';
          const seeded = h.runtime();
          seeded.env.DatabaseMigration__SeedEnabled = 'true';
          await expect(h.attach(seeded)).rejects.toThrow();
          const other = h.runtime();
          other.commitSha = 'e'.repeat(40);
          await expect(h.attach(other)).rejects.toThrow();
          const r = h.runtime();
          const finish = await h.attach(r);
          expect(h.sql()).toMatch(/BACKUP DATABASE[\s\S]*COPY_ONLY[\s\S]*RESTORE VERIFYONLY/);
          expect(r.env.DatabaseMigration__ConnectionString).toContain('Database=preview_db');
          expect(h.sql()).not.toContain('GRANT SELECT');
          await expect(h.attach(h.runtime())).rejects.toThrow();
          await finish!();
          expect(h.sql()).toContain('GRANT SELECT ON OBJECT::[dbo].[Prize]');
          expect(previewReadGrants(h.stateService, h.entry, args.resourceId)[0].tables).toEqual(desired.readTables);
          await expect(h.attach(h.runtime())).rejects.toThrow();
        } finally { vi.useRealTimers(); }
      });

      it.each(['目标变化', '轮换未确认', '清理未确认'])('密码交付前%s，再次轮换且不重放原批准', async failure => {
        const h = await initialized();
        const submitted = await upgrade();
        expect((await approve(submitted.body.request.id)).receipt.status).toBe('completed');
        h.env.DatabaseMigration__Enabled = 'true';
        h.status.rotationFailure = failure;
        const runtime = h.runtime();
        await expect(h.attach(runtime)).rejects.toThrow();
        expect(runtime.env).not.toHaveProperty('DatabaseMigration__ConnectionString');
        expect(h.status.rotations).toBe(2);
        expect(h.sql()).not.toContain('GRANT SELECT');
        h.env.DatabaseMigration__Enabled = 'true';
        await expect(h.attach(h.runtime())).rejects.toThrow();
        expect(h.status.rotations).toBe(2);
        h.env.DatabaseMigration__Enabled = 'false';
        const result = await request(server!, 'GET', schemaUrl, undefined, project);
        if (failure === '清理未确认') {
          expect(result.body.status).toBe('verify');
          expect(result.body.upgrade.backupId).toMatch(/^[a-f0-9]{32}$/);
          expect((await upgrade()).body.receipt.status).toBe('not_accepted');
        } else {
          expect(result.body.status).toBe('initialized');
          expect((await upgrade()).body.receipt.status).toBe('pending');
        }
      });

      it.each(['启动中断', '结果未确认'])('增量部署%s，轮换临时密码、拒绝重放且保留原读权', async failure => {
        const h = await initialized();
        const submitted = await upgrade();
        expect((await approve(submitted.body.request.id)).receipt.status).toBe('completed');
        h.env.DatabaseMigration__Enabled = 'true';
        const finish = await h.attach(h.runtime());
        expect(h.sql().match(/CDS_ROTATED/g)).toHaveLength(1);
        if (failure === '启动中断') await finish!.abort!();
        else {
          h.status.failCheck = true;
          await expect(finish!()).rejects.toThrow();
        }
        expect(h.sql().match(/CDS_ROTATED/g)).toHaveLength(2);
        expect(h.sql()).not.toContain('GRANT SELECT');
        expect(previewReadGrants(h.stateService, h.entry, args.resourceId)[0].tables).toEqual(args.readTables);
        await expect(h.attach(h.runtime())).rejects.toThrow();
        const result = await request(server!, 'GET', schemaUrl, undefined, project);
        expect(result.body.status).toBe('verify');
        expect(result.body.upgrade.backupId).toMatch(/^[a-f0-9]{32}$/);
      });

      it('同服务两库独立授权，切换数据库不交付旧库凭据，读权单独到期', async () => {
        const h = await initialized();
        h.env.DatabaseMigration__TargetDatabase = 'template_db';
        h.env.DatabaseMigration__Enabled = 'true';
        await expect(h.attach(h.runtime())).rejects.toThrow();
        h.env.DatabaseMigration__Enabled = 'false';
        const init = await submitPreview({ database: 'template_db', login: 'template_ro', readTables: ['dbo.Template'] });
        expect((await approve(init.body.request.id)).receipt.status).toBe('completed');
        h.env.DatabaseMigration__Enabled = 'true';
        const r = h.runtime();
        const done = await h.attach(r);
        expect(r.env.DatabaseMigration__ConnectionString).toContain('Database=template_db');
        await done!();
        const grants = () => previewReadGrants(h.stateService, h.entry, args.resourceId);
        expect(grants().map(g => [g.database, g.tables])).toEqual([
          [args.database, args.readTables], ['template_db', ['dbo.Template']],
        ]);
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 8 * 86_400_000 });
        try { expect(grants()).toEqual([]); } finally { vi.useRealTimers(); }
      });

      it('已绑定库增量：拒绝额外参数、错误提交、删列、历史漂移、无备份交付和直接运行', async () => {
        const h = await initialized();
        expect((await upgrade({}, badProject)).status).toBe(403);
        expect((await request(server!, 'POST', endpoint.replace('/request', '/run'), { opId: upgradeId, args: desired }, owner)).status).toBe(403);
        for (const invalid of [{ sql: 'not allowed' }, { commitSha: '0'.repeat(40) }, { history: ['Other'] },
          { history: ['Initial'] }, { tables: { ...desired.tables, 'dbo.Extend': ['Other'] } },
          { readTables: ['dbo.Unrelated'] }, { history: ['Initial', "foo'"] }]) {
          expect((await upgrade(invalid)).body.receipt.status).toBe('not_accepted');
        }
        const submitted = await upgrade();
        h.status.history.push('Drift');
        expect((await approve(submitted.body.request.id)).receipt.status).not.toBe('completed');
        h.status.history.pop();
        const fresh = await upgrade();
        expect((await approve(fresh.body.request.id)).receipt.status).toBe('completed');
        h.env.DatabaseMigration__Enabled = 'true';
        h.status.failBackup = true;
        const run = h.runtime();
        await expect(h.attach(run)).rejects.toThrow();
        expect(run.env).not.toHaveProperty('DatabaseMigration__ConnectionString');
        expect(h.sql()).not.toMatch(/GRANT SELECT|ALTER LOGIN/);
        expect(previewReadGrants(h.stateService, h.entry, args.resourceId)[0].tables).toEqual(args.readTables);
      });

      it('任务查表复用预览库授权，校验原表、行数、脱敏及到期时间，不签发连接凭据', async () => {
        const h = await scenario();
        h.app.use('/api', createAccessRequestsRouter({ stateService: h.stateService, authMode: 'basic',
          resolveDraftTarget: async () => { throw new Error('unexpected draft'); } }));
        h.entry.branch = 'feature/goose-migrations';
        h.shell.addResponsePattern(/^git ls-remote --symref origin HEAD$/, () => ({
          exitCode: 0, stderr: '', stdout: 'ref: refs/heads/main\tHEAD\n' + sha + '\tHEAD\n',
        }));
        const { branchId, resourceId, database, projectId } = args;
        const target = { kind: 'table-read', branchId, resourceId, database, table: 'dbo.Activity', minutes: 5 };
        const approvals = '/api/projects/' + projectId + '/task-access-requests';
        const auth = { 'x-test-ai-session': 'initial', 'x-poll-token': 'h'.repeat(43) };
        const send = (extra = {}) => request(server!, 'POST', approvals, {
          purpose: '验证活动列表', target: { ...target, ...extra },
        }, auth);
        expect((await send()).body.error).toBe('preview_table_unavailable');
        expect((await send({ minutes: 60 })).status).toBe(400);
        expect((await send({ sql: 'SELECT 1' })).status).toBe(400);
        const submission = await submitPreview();
        await approve(submission.body.request.id);
        h.env.DatabaseMigration__Enabled = 'true';
        const afterStart = await h.attach(h.runtime());
        await afterStart!();
        expect((await send({ table: 'dbo.Other' })).status).toBe(403);
        const created = await send();
        expect(created.status).toBe(201);
        const taskId = created.body.requestId;
        const url = '/api/branches/main-branch/resources/infra%3Asales/data/sqlserver-sample';
        const input = { database, table: target.table, limit: 10 };
        const read = (more = {}, headers = {}) => request(server!, 'POST', url, { ...input, ...more },
          { ...auth, 'x-cds-task-request': taskId, ...headers });
        expect((await read()).status).toBe(403);
        const decision = await request(server!, 'POST', '/api/access-requests/' + taskId + '/approve',
          { taskId, taskKind: target.kind }, owner);
        expect(decision.status).toBe(200);
        expect(Date.parse(decision.body.expiresAt) - Date.now()).toBeLessThanOrEqual(5 * 60_000);
        const count = h.create.mock.calls.length;
        expect((await read({ table: 'dbo.Extend' })).status).toBe(403);
        expect((await read({ database: 'Other' })).status).toBe(403);
        expect((await read({ limit: 51 })).status).toBe(400);
        expect((await read({ sql: 'SELECT 1' })).status).toBe(400);
        expect((await read({}, { 'x-poll-token': 'i'.repeat(43) })).status).toBe(403);
        expect(h.create).toHaveBeenCalledTimes(count);
        h.create.mockImplementation(script => {
          const value = script.includes('sp_executesql')
            ? { columns: [{ name: 'Id', id: 1 }, { name: 'Password', id: 2 }, { name: 'Note', id: 3 }, { name: 'UserEmail', id: 4 }],
                rows: [{ 1: '1', 2: 'private-value', 3: 'PASSWORD=hidden-value', 4: 'private@example.test' }] }
            : { guid, tables: [{ id: 7, schema: 'dbo', name: 'Activity' }] };
          const parts = Buffer.from(JSON.stringify(value), 'utf16le').toString('hex').match(/.{1,480}/g)!;
          return { exitCode: 0, stderr: '', stdout: parts.map(part => 'CDS_READ:' + part).join('\n') };
        });
        const result = await read();
        expect(result).toMatchObject({ status: 200, body: { projectId, branchId, resourceId, database,
          table: target.table, masked: true, rows: [['1', '***', expect.any(String), '***']] } });
        expect(JSON.stringify(result.body)).not.toMatch(/hidden-value|private-value|private@example|preview_ro|authorizationKey|connectionString/i);
        expect(h.create.mock.calls.at(-1)?.[0]).toContain("EXECUTE AS USER = N'preview_ro'");
        expect(h.create.mock.calls.at(-1)?.[0]).not.toContain('[Extend]');
        h.stateService.updateAccessRequest(taskId, { expiresAt: new Date(Date.now() - 1000).toISOString() });
        expect((await read()).status).toBe(403);
        expect(h.stateService.getAgentKeys(projectId)).toHaveLength(0);
      });

      it.each(['explicit', 'implicit'])('网页查表经项目授权中间件，只放行预览分支的已授权库表并响应撤销（%s）', async source => {
        const h = await scenario();
        h.entry.branch = 'feature/goose-migrations';
        const root = source === 'implicit' ? h.config.repoRoot : path.join(h.tmpDir, 'linked-repo');
        if (source === 'explicit') h.stateService.updateProject(args.projectId, { repoPath: root });
        let remote = 'main';
        let promoteOnRead = false;
        h.shell.addResponsePattern(/^git ls-remote --symref origin HEAD$/, (_, options) => ({
          exitCode: options?.cwd === root && remote ? 0 : 1, stderr: '',
          stdout: remote ? `ref: refs/heads/${remote}\tHEAD\n${sha}\tHEAD\n` : '',
        }));
        const url = '/api/branches/main-branch/resources/infra%3Asales/data/';
        const member = { 'x-test-viewer': '1' };
        const call = (body: object, route = 'sqlserver-read') => request(server!, 'POST', url + route, body, member);
        const catalog = { action: 'catalog' };
        expect((await call(catalog)).body.error).toBe('human_project_forbidden');
        h.stateService.addProjectGrant({
          id: 'pg_viewer', projectId: args.projectId, principalId: 'human:viewer',
          origin: 'approved', grantedAt: new Date().toISOString(),
        });
        expect((await call(catalog, 'query-write')).body.error).toBe('human_project_forbidden');
        expect((await call(catalog, 'sqlserver-read/write')).body.error).toBe('human_project_forbidden');
        expect((await call(catalog)).status).toBe(403);
        const submission = await submitPreview();
        await approve(submission.body.request.id);
        h.env.DatabaseMigration__Enabled = 'true';
        const afterStart = await h.attach(h.runtime());
        await afterStart!();
        expect(await call(catalog)).toMatchObject({ status: 200, body: { databases: [args.database] } });
        const open = { action: 'open', database: args.database, minutes: 5 };
        expect((await call({ ...open, database: 'Other' })).status).toBe(403);
        h.create.mockImplementation(script => {
          if (promoteOnRead && script.includes('sp_executesql')) remote = h.entry.branch;
          const value = script.includes('sp_executesql')
            ? { columns: [{ name: 'Id', id: 1 }], rows: [{ 1: '1' }] }
            : { guid, tables: [{ id: 7, schema: 'dbo', name: 'Activity' }] };
          const parts = Buffer.from(JSON.stringify(value), 'utf16le').toString('hex').match(/.{1,480}/g)!;
          return { exitCode: 0, stderr: '', stdout: parts.map(part => 'CDS_READ:' + part).join('\n') };
        });
        const access = await call(open);
        expect(access).toMatchObject({ status: 200 });
        expect(h.create.mock.calls.at(-1)?.[0]).toContain("t.object_id IN (OBJECT_ID(N'[dbo].[Activity]', N'U'), OBJECT_ID(N'[dbo].[Extend]', N'U'))");
        expect(access.body.tables).toEqual([{ id: 7, schema: 'dbo', name: 'Activity' }]);
        const read = { action: 'read', id: access.body.id, tableId: 7, limit: 10 };
        expect((await call({ ...read, tableId: 8 })).status).toBe(400);
        expect((await call(read)).body.rows).toEqual([['1']]);
        expect(h.create.mock.calls.at(-1)?.[0]).toContain("EXECUTE AS USER = N'preview_ro'");
        expect((await call({ action: 'close', id: read.id })).body.ended).toBe(true);
        expect((await call(read)).status).toBe(410);
        const next = await call(open);
        expect(next.status).toBe(200);
        promoteOnRead = true;
        const blocked = await call({ ...read, id: next.body.id });
        expect(blocked.status).toBe(403);
        expect(blocked.body).not.toHaveProperty('rows');
        expect(remote).toBe(h.entry.branch);
        promoteOnRead = false;
        expect((await call(catalog)).status).toBe(403);
        h.stateService.updateProject(args.projectId, { gitDefaultBranch: 'stale' });
        expect((await call({ ...read, id: next.body.id })).status).toBe(403);
        remote = '';
        expect((await call(catalog)).status).toBe(409);
        remote = 'main';
        h.stateService.updateProject(args.projectId, { gitDefaultBranch: h.entry.branch });
        expect((await call(catalog)).status).toBe(403);
        expect((await call({ ...read, id: next.body.id })).status).toBe(403);
        const privileged = await request(server!, 'POST', url + 'sqlserver-read', open, owner);
        expect(privileged.status).toBe(200);
        await request(server!, 'POST', url + 'sqlserver-read', { action: 'close', id: privileged.body.id }, owner);
        h.stateService.updateProject(args.projectId, { gitDefaultBranch: 'develop' });
        expect((await call(catalog)).status).toBe(200);
        h.entry.branch = 'develop';
        expect((await call(catalog)).status).toBe(403);
        h.entry.branch = 'main';
        expect((await call(catalog)).status).toBe(403);
        h.entry.branch = 'feature/goose-migrations';
        h.stateService.revokeProjectGrant('pg_viewer');
        expect((await call({ ...read, id: next.body.id })).body.error).toBe('human_project_forbidden');
      });

      it.each(['existing', 'create'])('仅按批准的提交交付，迁移后再授予指定表的查询，模式 %s', async mode => {
        const h = await scenario();
        const res = await submitPreview({ mode });
        expect(res.body.receipt).toMatchObject({ status: 'pending' });
        expect(h.sql()).not.toMatch(/CREATE (DATABASE|LOGIN)|GRANT /);
        h.restore();
        const approver = mode === 'existing' ? { 'x-test-session-admin': '1' } : owner;
        const inbox = await request(server!, 'GET', endpoint + 's?view=inbox', undefined, approver);
        expect(inbox.body.pending).toContainEqual(expect.objectContaining({ id: res.body.request.id, opId }));
        const done = await approve(res.body.request.id, 'session', approver);
        expect(done.request.approvedBy).toBe(mode === 'existing' ? 'stored-admin' : 'owner');
        expect(done.receipt).toMatchObject({ status: 'completed', verification: { kind: 'sqlserver_preview', prepared: true } });
        expect(done.request.approvedScope).toBe('once');
        expect(h.sql().includes('CREATE DATABASE [preview_db]')).toBe(mode === 'create');
        expect(h.sql()).toContain("O''Brien9!$(client)");
        expect(h.sql()).toContain('CREATE USER [preview_ro] FOR LOGIN [preview_ro]');
        expect(h.sql()).not.toMatch(/GRANT .* TO \[preview_ro\]|db_owner|db_datareader|ALTER LOGIN/);
        expect(await h.attach(h.runtime())).toBeUndefined();
        h.env.DatabaseMigration__Enabled = 'true';
        await expect(h.attach(h.runtime('sha256:' + '0'.repeat(64)))).rejects.toMatchObject({ code: 'sqlserver_target_changed' });
        const stale = h.runtime();
        stale.env.apollo__MetaServer = 'http://other:8080';
        await expect(h.attach(stale)).rejects.toMatchObject({ code: 'sqlserver_target_changed' });
        const runtime = h.runtime();
        const afterStart = await h.attach(runtime);
        expect(runtime.env.DatabaseMigration__Owner).toBe('prd-agent|main-branch|infra:sales');
        expect(runtime.env.DatabaseMigration__Redis).toContain('lock-private');
        expect(runtime.env.DatabaseMigration__ConnectionString).toContain('User ID=cds_migrate_');
        expect(runtime.env.DatabaseMigration__ConnectionString).not.toContain('private-secret');
        expect(h.sql()).not.toContain('GRANT SELECT ON OBJECT');
        const grants = () => previewReadGrants(h.stateService, h.stateService.getBranch('main-branch')!, 'infra:sales');
        expect(grants()).toEqual([]);
        await afterStart!();
        expect(grants()).toMatchObject([{ database: 'preview_db', tables: ['dbo.Activity', 'dbo.Extend'], login: 'preview_ro' }]);
        expect(h.sql().match(/GRANT SELECT ON OBJECT::.*TO \[preview_ro\]/g)).toEqual([
          'GRANT SELECT ON OBJECT::[dbo].[Activity] TO [preview_ro]', 'GRANT SELECT ON OBJECT::[dbo].[Extend] TO [preview_ro]',
        ]);
        expect(await h.attach(h.runtime())).toBeUndefined();
        const privatePart = runtime.env.DatabaseMigration__ConnectionString.split('Password=')[1].split(';')[0];
        const record = path.join(path.dirname(h.stateService.getCacheBase()), 'sqlserver-preview');
        const manifest = path.join(record, fs.readdirSync(record).find(n => n.endsWith('.json'))!);
        expect(fs.statSync(manifest).mode & 0o077).toBe(0);
        const publicState = JSON.stringify([done, h.env, res.body]) + h.stored() + fs.readFileSync(manifest, 'utf8');
        for (const secret of [privatePart, 'private-secret', 'lock-private', "O'Brien"]) expect(publicState).not.toContain(secret);
        expect((await submitPreview()).body.receipt.code).toBe('sqlserver_preview_conflict');
      });

      it('项目凭据与单次批准不能被直接运行、伪造目标、自由 SQL 或危险表名绕过', async () => {
        const h = await scenario();
        expect((await submitPreview({}, {})).status).toBe(401);
        expect((await submitPreview({}, { 'x-test-ai-session': '1' })).status).toBe(403);
        expect((await submitPreview({}, badProject)).status).toBe(403);
        const direct = await request(server!, 'POST', endpoint.replace('/request', '/run'), { opId, args }, owner);
        expect(direct.status).toBe(403);
        for (const input of [{ sql: 'private-sql' }, { databaseTarget: { binding: 'forged' } }, { database: 'master' },
          { login: 'sa' }, { readTables: ['dbo.__EFMigrationsHistory'] }, { readTables: ['dbo.x];DROP TABLE t'] },
          { ownerProperty: 'x\nGO' }, { mode: 'replace' }, { resourceId: 'infra:config' }]) {
          expect((await submitPreview(input)).body.receipt.code).toBe('sqlserver_preview_invalid');
        }
        expect(h.stored()).not.toContain('private-sql');
        expect(h.create).not.toHaveBeenCalled();
      });

      it('远端分支不能申请，待审时迁至远端也不会创建登录', async () => {
        const h = await scenario();
        h.entry.executorId = 'remote-1';
        expect((await submitPreview()).body.receipt.code).toBe('sqlserver_preview_local_only');
        expect(h.create).not.toHaveBeenCalled();
        h.entry.executorId = 'master-1';
        const submitted = await submitPreview();
        expect(submitted.body.receipt.status).toBe('pending');
        h.entry.executorId = 'remote-2';
        expect((await approve(submitted.body.request.id)).receipt.code).toBe('sqlserver_preview_local_only');
        expect(h.sql()).not.toContain('CREATE LOGIN');
      });

      it('切回主控本机时允许旧远端归属，仍复核实际镜像并在迁移后授权', async () => {
        const h = await scenario();
        const submitted = await submitPreview();
        expect((await approve(submitted.body.request.id)).receipt.status).toBe('completed');
        h.entry.executorId = 'remote-1';
        h.env.DatabaseMigration__Enabled = 'true';
        await expect(h.attach(h.runtime('sha256:' + '0'.repeat(64)))).rejects.toMatchObject({ code: 'sqlserver_target_changed' });
        const runtime = h.runtime();
        const grant = await h.attach(runtime);
        expect(runtime.env.DatabaseMigration__Owner).toBe([args.projectId, args.branchId, args.resourceId].join('|'));
        expect(h.sql()).not.toContain('GRANT SELECT ON OBJECT');
        await grant!();
        expect(h.sql()).toContain('GRANT SELECT ON OBJECT::[dbo].[Activity] TO [preview_ro]');
      });

      it.each(['explicit', 'auto', 'sticky'])('审批后 %s 调度到远端时在交接前拒绝迁移', async placement => {
        // A locally available image reaches dispatch without a registry wait queue.
        const h = await scenario(true);
        const submitted = await submitPreview();
        expect((await approve(submitted.body.request.id)).receipt.status).toBe('completed');
        const profiles = h.stateService.getEffectiveProfilesForBranch(h.entry);
        expect(requiresLocalSqlServerPreview(h.stateService, h.entry, profiles)).toBe(false);
        h.env.DatabaseMigration__Enabled = 'true';
        expect(requiresLocalSqlServerPreview(h.stateService, { ...h.entry, id: 'other' }, profiles)).toBe(false);
        new ExecutorRegistry(h.stateService).register({ id: 'remote-1', host: '127.0.0.1', port: 1,
          capacity: { maxBranches: 8, memoryMB: 4096, cpuCores: 2 } });
        const previousExecutor = placement === 'sticky' ? 'remote-1' : undefined;
        h.entry.executorId = previousExecutor;
        const remote = vi.fn().mockRejectedValue(new Error('unexpected executor request'));
        vi.stubGlobal('fetch', remote);
        const result = await request(server!, 'POST', `/api/branches/${args.branchId}/deploy`,
          { commitSha: sha, ...(placement === 'explicit' ? { targetExecutorId: 'remote-1' } : {}) }, project);
        expect(result.body).toMatchObject({ error: 'sqlserver_preview_local_only' });
        expect(result.status).toBe(409);
        expect(h.entry.executorId).toBe(previousExecutor);
        expect(remote).not.toHaveBeenCalled();
      });

      it('共用配置的休眠分支、提前开启迁移、缺少资源或非空库均不进入待审', async () => {
        const h = await scenario();
        expect((await submitPreview({ redisResourceId: 'infra:missing' })).body.receipt.code).toBe('sqlserver_preview_config');
        h.env.DatabaseMigration__Enabled = 'true';
        expect((await submitPreview()).body.receipt.code).toBe('sqlserver_preview_config');
        h.env.DatabaseMigration__Enabled = 'false';
        h.create.mockReturnValueOnce({ stdout: '', stderr: 'db-private-failure', exitCode: 1 });
        expect((await submitPreview()).body.receipt.code).toBe('sqlserver_preview_conflict');
        expect(h.stored()).not.toContain('db-private-failure');
        h.stateService.addBranch({ ...h.entry, id: 'older', branch: 'feature/earlier', status: 'idle' });
        expect((await submitPreview()).body.receipt.code).toBe('sqlserver_preview_shared');
        expect(h.sql()).not.toContain('CREATE LOGIN');
      });

      it('配置地址漂移、已过交付窗口或绑定文件被改动时不向容器交付凭据', async () => {
        const h = await scenario();
        const submitted = await submitPreview();
        expect((await approve(submitted.body.request.id)).receipt.status).toBe('completed');
        h.env.DatabaseMigration__Enabled = 'true';
        const config = h.stateService.getInfraServiceForProjectAndId(args.projectId, 'config')!;
        config.env.DB_SERVER = 'other';
        const r = h.runtime();
        await expect(h.attach(r)).rejects.toMatchObject({ code: 'sqlserver_target_changed' });
        delete config.env.DB_SERVER;
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86_400_500);
        try { await expect(h.attach(r)).rejects.toMatchObject({ code: 'sqlserver_target_changed' }); }
        finally { clock.mockRestore(); }
        const dir = path.join(path.dirname(h.stateService.getCacheBase()), 'sqlserver-preview');
        const file = path.join(dir, fs.readdirSync(dir).find(name => name.endsWith('.json'))!);
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        saved.data.args.readTables.push('dbo.Unrelated');
        fs.writeFileSync(file, JSON.stringify(saved));
        await expect(h.attach(r)).rejects.toMatchObject({ code: 'sqlserver_target_changed' });
        expect(r.env).not.toHaveProperty('DatabaseMigration__ConnectionString');
        expect(r.env).not.toHaveProperty('DatabaseMigration__Redis');
      });

      it('等待 EF 期间其他分支重新接入配置服务时不会授予业务查询权限', async () => {
        const h = await scenario();
        const prepared = await submitPreview();
        expect((await approve(prepared.body.request.id)).receipt.status).toBe('completed');
        h.env.DatabaseMigration__Enabled = 'true';
        const afterStart = await h.attach(h.runtime());
        h.create.mockImplementationOnce(() => {
          h.stateService.addBranch({ ...h.entry, id: 'rejoined', branch: 'feature/rejoined', status: 'idle' });
          return { exitCode: 0, stdout: 'CDS_EF_READY', stderr: '' };
        });
        await expect(afterStart!()).rejects.toThrow('业务授权未确认');
        expect(h.sql()).not.toContain('GRANT SELECT ON OBJECT');
      });

      it('审批中替换空库或轮换业务口令均不执行，丢失成功标记返回未知', async () => {
        const h = await scenario();
        const first = await submitPreview();
        h.create.mockReturnValueOnce({ exitCode: 0, stderr: '', stdout: 'CDS_EMPTY:' + guid.replace('1111','AAAA') });
        expect((await approve(first.body.request.id)).receipt.code).toBe('sqlserver_target_changed');
        const second = await submitPreview();
        h.stateService.getInfraServiceForProjectAndId(args.projectId, 'config')!.env.DB_PASSWORD = 'new-private';
        expect((await approve(second.body.request.id)).receipt.code).toBe('sqlserver_target_changed');
        expect(h.sql()).not.toContain('CREATE LOGIN');
        const third = await submitPreview();
        h.create.mockReturnValueOnce({ exitCode: 0, stdout: 'CDS_EMPTY:' + guid, stderr: '' })
          .mockReturnValueOnce({ exitCode: 0, stdout: '', stderr: 'new-private' });
        expect((await approve(third.body.request.id)).receipt).toMatchObject({ status: 'unknown', code: 'sqlserver_preview_unknown' });
        expect(h.stored()).not.toContain('new-private');
      });
    });

    it.each([true, false])('专属项目建库仅批准一次，跨重启恢复绑定并确认上线，预设=%s', async preset => {
      const h = await start(preset);
      const sql = preset ? 'CREATE DATABASE [Preview_2026];' : '  create database Preview_2026\n';
      const { status, body } = await submit(sql);
      expect(status).toBe(202);
      expect(body.receipt).toMatchObject({ status: 'pending', nextAction: 'poll' });
      expect(body.request.args.databaseTarget).toMatchObject({ action: 'createDatabase', runtime: 'sqlserver',
        database: 'Preview_2026', containerId: h.container.id, projectId: 'prd-agent', serviceId: 'sales' });
      expect(body.request.args).not.toHaveProperty('sql');
      expect(h.probe).toHaveBeenCalledTimes(1);
      expect(h.create).not.toHaveBeenCalled();
      const id = body.request.id;
      h.restore();
      expect((await request(server!, 'GET', endpoint + 's/' + id, undefined, badProject)).status).toBe(403);
      expect((await request(server!, 'POST', endpoint + 's/' + id + '/approve', { scope: 'once' }, project)).status).toBe(403);
      const done = await approve(id, 'session');
      expect(done.receipt).toMatchObject({ status: 'completed', nextAction: 'done' });
      expect(done.request).toMatchObject({ approvedScope: 'once', result: { details: {
        action: 'createDatabase', database: 'Preview_2026', online: true,
      } } });
      expect((await request(server!, 'POST', endpoint + 's/' + id + '/approve', { scope: 'once' }, owner)).status).toBe(404);
      expect((await submit(sql)).status).toBe(202);
      expect(h.create).toHaveBeenCalledTimes(1);
      const input = h.create.mock.calls[0][0];
      expect(input).toContain('-S tcp:127.0.0.1,1433 -d master');
      expect(input).toContain('CREATE DATABASE [Preview_2026];\nGO\n');
      expect(input).toContain("name = N'Preview_2026' AND state = 0");
      expect(input).toContain('/opt/mssql-tools18/bin/sqlcmd');
      expect(input).toContain('/opt/mssql-tools/bin/sqlcmd');
      expect(h.shell.commands.filter(c => c.startsWith('docker exec'))).toEqual(Array(3).fill(`docker exec -i ${h.container.id} /bin/sh -s`));
      expect(h.shell.commands.join(' ')).not.toMatch(/Preview_2026|Config\.Env|sqlcmd/i);
      expect(JSON.stringify(h.shell.stdins)).not.toContain('private-secret');
      expect(JSON.stringify([body, done, h.stored()])).not.toMatch(/CREATE DATABASE|private-secret|docker exec|sqlcmd/i);
      expect(h.sqlExecutor).not.toHaveBeenCalled();
    });

    it('预检未通过时，所有者可补读脱敏提示，未授权者不能触发或读取提示', async () => {
      const h = await start();
      const inbox = endpoint + 's?view=inbox';
      h.probe.mockReturnValue({ exitCode: 21, stdout: '', stderr: 'private-driver-message' });
      const events: unknown[] = [];
      const unsubscribe = cdsEventsBus.subscribe(e => { if (e.type.startsWith('operator.')) events.push(e); });
      try {
        expect((await submit(undefined, {}, badProject)).status).toBe(403);
        expect(events).toEqual([]);
        expect(h.shell.commands).toEqual([]);
        const response = await submit('CREATE DATABASE private_sql_canary');
        expect(response.body).toMatchObject({ ok: false, request: { status: 'rejected', preflightReason: 'sqlserver_client_unavailable' },
          receipt: { code: 'sqlserver_client_unavailable', status: 'not_accepted' } });
        const id = response.body.request.id;
        expect(events).toEqual([expect.objectContaining({
          type: 'operator.request.rejected', data: { requestId: id, reason: 'sqlserver_client_unavailable' },
        })]);
        expect((await request(server!, 'GET', inbox, undefined, project)).status).toBe(403);
        const snapshot = await request(server!, 'GET', inbox, undefined, owner);
        expect(snapshot.body).toEqual({ ok: true, pending: [], alerts: [expect.objectContaining({
          id, projectName: 'prd_agent', reason: 'preflight_failed', message: expect.stringContaining('SQL Server'),
        })] });
        expect(JSON.stringify([response.body, events, snapshot.body, h.stored()])).not.toMatch(/private-secret|private_sql_canary|private-driver-message/);
        expect((await request(server!, 'POST', endpoint + 's/' + id + '/approve', { scope: 'once' }, owner)).status).toBe(404);
        expect(h.create).not.toHaveBeenCalled();
      } finally {
        unsubscribe();
      }
    });

    it('拒绝多语句、命令、文件选项、系统库、任意连接参数和伪造的审批快照', async () => {
      const h = await start();
      for (const sql of ['CREATE DATABASE foo; DROP DATABASE bar', 'CREATE DATABASE foo\nGO\n:r other.sql',
        'CREATE DATABASE foo\n!! echo 1', 'CREATE DATABASE [foo] ON PRIMARY', 'CREATE DATABASE master',
        'CREATE DATABASE [tEmpDb]', 'CREATE DATABASE [a]b]', 'CREATE DATABASE [$(NAME)]', 'CREATE DATABASE bad-name',
        'CREATE DATABASE ' + 'a'.repeat(129), 'CREATE DATABASE [valid] /*comment*/', 'CREATE LOGIN abc']) {
        expect((await submit(sql)).body.receipt).toMatchObject({ status: 'not_accepted', code: 'sqlserver_create_only' });
      }
      for (const extra of [{ host: 'private-host' }, { port: 1433 }, { databaseTarget: { database: 'forged' } }]) {
        expect((await submit(undefined, extra)).body.receipt.code).toBe('sqlserver_create_only');
      }
      expect(h.shell.commands).toEqual([]);
      expect(h.stored()).not.toMatch(/private-host|forged|DROP DATABASE|other\.sql/);
    });

    it.each(['instance', 'project', 'service', 'network', 'image', 'runningImage', 'credentials'])('验证实例归属和配置后才允许探测容器，拒绝 %s 不匹配', async change => {
      const h = await start(true);
      if (change === 'image') h.stateService.updateInfraService('sales', { dockerImage: 'other.invalid/mssql/server:2022' });
      else if (change === 'runningImage') h.shell.addResponsePatternFirst(/^docker image inspect /, () =>
        ({ exitCode: 0, stdout: '[["other.invalid/mssql/server:2022"],[]]', stderr: '' }));
      else if (change === 'credentials') h.stateService.updateInfraService('sales', { env: {} });
      else Object.assign(h.container, { [change]: change === 'network' ? 'host' : 'foreign' });
      const response = await submit();
      expect(response.body.receipt.code).toBe(change === 'credentials' ? 'sqlserver_auth_unavailable' : 'sqlserver_target_unavailable');
      expect(h.probe).not.toHaveBeenCalled();
      expect(h.create).not.toHaveBeenCalled();
    });

    it.each(['container', 'password', 'port', 'runtime', 'service'])('批准前 %s 变化时停止，并向发起方返回目标变化', async change => {
      const h = await start();
      const { body } = await submit();
      expect(body.request.status).toBe('pending');
      if (change === 'container') h.container.id = 'b'.repeat(64);
      if (change === 'password') h.stateService.updateInfraService('sales', { env: { SA_PASSWORD: 'private-rotated' } });
      if (change === 'port') h.stateService.updateInfraService('sales', { hostPort: 29000 });
      if (change === 'runtime') h.stateService.updateInfraService('sales', { dockerImage: 'postgres:17' });
      if (change === 'service') h.stateService.updateInfraService('sales', { createdAt: '2026-12-15T01:00:00.000Z' });
      const done = await approve(body.request.id);
      expect(done.receipt).toMatchObject({ status: 'failed', code: 'sqlserver_target_changed' });
      expect(h.create).not.toHaveBeenCalled();
      expect(h.sqlExecutor).not.toHaveBeenCalled();
      expect(h.stored()).not.toMatch(/private-rotated|private-secret/);
    });

    it('等待执行槽期间轮换凭据，派发时重新核对并阻止执行', async () => {
      const h = await start();
      const { body } = await submit();
      h.shell.addResponsePatternFirst(/^docker exec -i /, (_, opts) => {
        h.stateService.updateInfraService('sales', { env: { SA_PASSWORD: 'private-rotated' } });
        opts?.beforeStart?.();
        return h.create(opts?.stdin || '');
      });
      const done = await approve(body.request.id);
      expect(done.receipt.code).toBe('sqlserver_target_changed');
      expect(h.create).not.toHaveBeenCalled();
    });

    it('建库已执行但本地审计失败时，避免将异常当成可重试的建库失败', async () => {
      const h = await start();
      const { body } = await submit();
      vi.spyOn(h.stateService, 'recordDestructiveOp').mockImplementation(() => { throw new Error('private-storage-message'); });
      const done = await approve(body.request.id);
      expect(done.receipt).toMatchObject({ status: 'unknown', code: 'sqlserver_execution_failed', retryable: false });
      expect(h.create).toHaveBeenCalledTimes(1);
      expect(JSON.stringify([done, h.stored()])).not.toContain('private-storage-message');
    });

    it.each([
      ['Msg 1801, Level 16', 'sqlserver_database_exists', 'failed'],
      ['Login failed for user', 'sqlserver_auth_unavailable', 'failed'],
      ['timeout', 'sqlserver_execution_failed', 'unknown'],
      ['no marker', 'sqlserver_execution_failed', 'unknown'],
    ])('建库执行 %s 仅返回业务回执，不泄露驱动结果，不自动重放', async (failure, code, status) => {
      const h = await start();
      h.create.mockImplementation(() => {
        if (failure === 'timeout') throw new Error('private-driver-message');
        return { exitCode: failure === 'no marker' ? 0 : 1, stdout: '', stderr: failure + ' private-driver-message' };
      });
      const { body } = await submit();
      const done = await approve(body.request.id);
      expect(done.request).toMatchObject({ status: 'failed', executionReason: code });
      expect(done.receipt).toMatchObject({ status, code, retryable: false });
      const mine = await request(server!, 'GET', '/api/cds-system/operator/mine', undefined, project);
      expect(mine.body.receipts[0]).toMatchObject({ id: body.request.id, status, code });
      expect(JSON.stringify([mine.body, done, h.stored()])).not.toMatch(/private-driver-message|private-secret|CREATE DATABASE|docker exec/i);
      expect(h.create).toHaveBeenCalledTimes(1);
    });
  });

  it.each(['mysql', 'mongodb'].flatMap(runtime => ['database', 'port', 'password', 'container', 'runtime', 'service'].map(change => ({ runtime, change }))))(
    'rejects stale $runtime approval after $change changes, without executing', async ({ runtime, change }) => {
      const h = makeHarness(); tmpDir = h.tmpDir;
      const mongo = runtime === 'mongodb';
      const service = { id: 'approval-target', projectId: 'prd-agent', name: 'approval target', dockerImage: mongo ? 'mongo:7' : 'mysql:8', containerPort: mongo ? 27017 : 3306, hostPort: 23000, containerName: 'qa-approval', status: 'running' as const, dbName: 'qa', createdAt: '2026-10-19T00:00:00.000Z', env: mongo ? { MONGO_INITDB_ROOT_USERNAME: 'admin', MONGO_INITDB_ROOT_PASSWORD: 'private-original', MONGO_INITDB_DATABASE: 'qa' } : { MYSQL_ROOT_PASSWORD: 'private-original', MYSQL_DATABASE: 'qa' }, volumes: [] };
      h.stateService.addInfraService(service);
      h.app.use('/api', createOperatorConsoleRouter({ stateService: h.stateService, shell: h.shell, repoRoot: h.tmpDir }));
      await new Promise<void>((resolve) => { server = h.app.listen(0, '127.0.0.1', resolve); });
      const args = { projectId: 'prd-agent', branchId: 'main-branch', resourceId: 'infra:approval-target', ...(mongo ? { write: { collection: 'items', action: 'insertOne', document: { _id: change } } } : { sql: `UPDATE items SET qty=2 /* ${change} */` }), databaseTarget: { binding: 'forged' } };
      const endpoint = '/api/cds-system/operator/request';
      const pending = await request(server!, 'POST', endpoint, { opId: mongo ? 'database.mongo' : 'database.sql', args }, { 'x-test-project-key': '1' });
      expect(pending.body.request.status).toBe('pending');
      expect(pending.body.request.args.databaseTarget.containerId).toBe('a'.repeat(64));
      expect(JSON.stringify(pending.body.request)).not.toContain('private-original');
      expect(pending.body.request.args.databaseTarget.binding).not.toBe('forged');
      if (change === 'database') h.stateService.updateInfraService(service.id, { dbName: 'new_database', env: mongo ? { ...service.env, MONGO_INITDB_DATABASE: 'new_database' } : { ...service.env, MYSQL_DATABASE: 'new_database' } });
      if (change === 'port') h.stateService.updateInfraService(service.id, { hostPort: 23001 });
      if (change === 'password') h.stateService.updateInfraService(service.id, { env: mongo ? { ...service.env, MONGO_INITDB_ROOT_PASSWORD: 'rotated-private' } : { ...service.env, MYSQL_ROOT_PASSWORD: 'rotated-private' } });
      if (change === 'container') h.shell.addResponsePatternFirst(/docker inspect --format '\{"id":/, () => ({ stdout: JSON.stringify({ id: 'b'.repeat(64), running: true }), stderr: '', exitCode: 0 }));
      if (change === 'runtime') h.stateService.updateInfraService(service.id, { dockerImage: mongo ? 'mysql:8' : 'postgres:17' });
      if (change === 'service') h.stateService.updateInfraService(service.id, { createdAt: '2026-10-19T00:01:00.000Z' });
      const id = pending.body.request.id;
      await request(server!, 'POST', `/api/cds-system/operator/requests/${id}/approve`, { scope: 'once' }, { 'x-test-cookie-auth': '1' });
      let done;
      for (let i = 0; i < 50; i++) {
        done = await request(server!, 'GET', `/api/cds-system/operator/requests/${id}`, undefined, { 'x-test-cookie-auth': '1' });
        if (done.body.request.status === 'failed') break;
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      expect(done!.body.request.status).toBe('failed');
      expect(h.sqlExecutor).not.toHaveBeenCalled();
      expect(h.shell.commands.filter(command => command.includes('insertOne'))).toHaveLength(0);
    },
  );

  it('项目 Agent 不能读取或创建全局迁移，所有者可读取', async () => {
    const harness = makeHarness(); tmpDir = harness.tmpDir;
    await new Promise<void>((resolve) => { server = harness.app.listen(0, '127.0.0.1', resolve); });
    expect((await request(server!, 'GET', '/api/data-migrations', undefined, { 'x-test-project-key': '1' })).status).toBe(403);
    expect((await request(server!, 'POST', '/api/data-migrations', {}, { 'x-test-project-key': '1' })).status).toBe(403);
    expect((await request(server!, 'GET', '/api/data-migrations/another/log', undefined, { 'x-test-project-key': '1' })).status).toBe(403);
    expect((await request(server!, 'POST', '/api/data-migrations/local-dump', { projectId: 'project-b', database: 'qa' }, { 'x-test-project-key': '1' })).status).toBe(403);
    expect((await request(server!, 'POST', '/api/data-migrations/local-restore?projectId=project-b', {}, { 'x-test-project-key': '1' })).status).toBe(403);
    expect(harness.shell.commands).toHaveLength(0);
    expect((await request(server!, 'GET', '/api/data-migrations', undefined, { 'x-test-cookie-auth': '1' })).status).toBe(200);
  });

  it('静态机器Key、Agent会话和伪造peer标记都不能覆盖恢复；合法所有者仍进入目标校验',async()=>{
    const harness=makeHarness();tmpDir=harness.tmpDir;
    await new Promise<void>(resolve=>{server=harness.app.listen(0,'127.0.0.1',resolve);});
    for(const headers of [{},{'x-test-project-key':'1'},{'x-test-ai-session':'1'},{'x-cds-peer-call':'1'}]){
      const response=await request(server!,'POST','/api/data-migrations/local-restore?projectId=prd-agent',{},headers);
      expect(response.status).toBe(403);expect(response.body.error).toBe('migration_restore_approval_required');
    }
    expect(harness.shell.commands).toHaveLength(0);
    const owner=await request(server!,'POST','/api/data-migrations/local-restore?projectId=prd-agent',{}, {'x-test-cookie-auth':'1'});
    expect(owner.status).toBe(409);expect(owner.body.error).toContain('没有可供迁移');
    expect(harness.shell.commands).toHaveLength(0);
  });

  it('MongoDB Agent 具体写入只在本次批准后执行，错误项目和自批不能越权', async () => {
    const harness = makeHarness(); tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({ id: 'mongo-approval', projectId: 'prd-agent', name: 'Mongo approval', dockerImage: 'mongo:7', containerPort: 27017, hostPort: 27017, containerName: 'qa-mongo', status: 'running', dbName: 'qa', env: { MONGO_INITDB_ROOT_USERNAME: 'admin', MONGO_INITDB_ROOT_PASSWORD: 'pw', MONGO_INITDB_DATABASE: 'qa' }, volumes: [] });
    harness.shell.addResponsePattern(/insertOne/, () => ({ stdout: '{"acknowledged":true,"insertedId":"qa1"}\n', stderr: '', exitCode: 0 }));
    harness.app.use('/api', createOperatorConsoleRouter({ stateService: harness.stateService, shell: harness.shell, repoRoot: harness.tmpDir }));
    await new Promise<void>((resolve) => { server = harness.app.listen(0, '127.0.0.1', resolve); });
    const body = { opId: 'database.mongo', args: { projectId: 'prd-agent', branchId: 'main-branch', resourceId: 'infra:mongo-approval', write: { database: 'qa', collection: 'items', action: 'insertOne', document: { _id: 'qa1', text: 'db.dropDatabase()' } } } };
    const endpoint = '/api/cds-system/operator/request';
    expect((await request(server!, 'POST', endpoint, body, { 'x-test-project-key': 'other' })).status).toBe(403);
    expect((await request(server!, 'POST', endpoint, body, { 'x-test-ai-session': '1' })).status).toBe(403);
    const before = harness.shell.commands.filter((item) => item.includes('insertOne')).length;
    const pending = await request(server!, 'POST', endpoint, body, { 'x-test-project-key': '1' });
    expect(pending.status).toBe(202);
    expect(harness.shell.commands.filter((item) => item.includes('insertOne'))).toHaveLength(before);
    const id = pending.body.request.id;
    expect((await request(server!, 'POST', `/api/cds-system/operator/requests/${id}/approve`, { scope: 'once' }, { 'x-test-project-key': '1' })).status).toBe(403);
    expect((await request(server!, 'POST', `/api/cds-system/operator/requests/${id}/approve`, { scope: 'once' }, { 'x-test-cookie-auth': '1' })).status).toBe(200);
    let done;
    for (let i = 0; i < 50; i++) {
      done = await request(server!, 'GET', `/api/cds-system/operator/requests/${id}`, undefined, { 'x-test-cookie-auth': '1' });
      if (['completed', 'failed'].includes(done.body.request.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(done!.body.request.status).toBe('completed');
    expect(done!.body.request.result.details.result.acknowledged).toBe(true);
    expect(done!.body.request.approvedBy).toBe('owner');
    expect(harness.shell.commands.filter((item) => item.includes('insertOne'))).toHaveLength(before + 1);
  });

  it('runs MySQL DDL and CRUD against the branch-selected database', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'mysql-main',
      projectId: 'prd-agent',
      name: 'MySQL 8',
      dockerImage: 'mysql:8',
      containerPort: 3306,
      hostPort: 3306,
      containerName: 'cds-mysql-main',
      status: 'running',
      dbName: 'shared_app',
      env: { MYSQL_ROOT_PASSWORD: 'root-pw', MYSQL_DATABASE: 'shared_app' },
      volumes: [],
    });
    harness.stateService.setCustomEnvVar('MYSQL_DATABASE', 'branch_app', 'main-branch');
    harness.stateService.setCustomEnvVar('MYSQL_USER', 'cds_main', 'main-branch');
    harness.stateService.setCustomEnvVar('MYSQL_PASSWORD', 'branch-pw', 'main-branch');
    const mysqlCa = '-----BEGIN CERTIFICATE-----\nqa-resource-ca\n-----END CERTIFICATE-----';
    harness.shell.addResponsePattern(/docker exec 'cds-mysql-main' cat \/var\/lib\/mysql\/ca.pem/, () => ({ stdout: mysqlCa, stderr: '', exitCode: 0 }));
    harness.sqlExecutor.mockImplementation(async options => options.sql.startsWith('SELECT') ? sqlResult(['id', 'name'], [['1', 'Ada']]) : sqlResult());
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const base = '/api/branches/main-branch/resources/infra%3Amysql-main/data';
    const headers = { 'x-test-cookie-auth': '1' };
    const confirmResourceName = 'MySQL 8';
    const create = await request(server!, 'POST', `${base}/query-write`, { sql: 'CREATE TABLE cds_workbench_acceptance (id INT PRIMARY KEY, name VARCHAR(64))', confirmResourceName }, headers);
    const insert = await request(server!, 'POST', `${base}/query-write`, { sql: "INSERT INTO cds_workbench_acceptance (id, name) VALUES (1, 'Ada')", confirmResourceName }, headers);
    const select = await request(server!, 'POST', `${base}/query`, { sql: 'SELECT * FROM `cds_workbench_acceptance`' });
    const update = await request(server!, 'POST', `${base}/query-write`, { sql: "UPDATE cds_workbench_acceptance SET name = 'Grace' WHERE id = 1", confirmResourceName }, headers);
    const remove = await request(server!, 'POST', `${base}/query-write`, { sql: 'DELETE FROM cds_workbench_acceptance WHERE id = 1', confirmResourceName }, headers);
    const drop = await request(server!, 'POST', `${base}/query-write`, { sql: 'DROP TABLE cds_workbench_acceptance', confirmResourceName }, headers);

    expect([create.status, insert.status, select.status, update.status, remove.status, drop.status]).toEqual([200, 200, 200, 200, 200, 200]);
    expect(select.body.database).toBe('branch_app');
    expect(select.body.rows).toEqual([['1', 'Ada']]);
    expect(harness.sqlExecutor).toHaveBeenCalledTimes(6);
    expect(harness.sqlExecutor.mock.calls.every(([o]) => o.user === 'cds_main' && o.password === 'branch-pw' && o.database === 'branch_app')).toBe(true);
    expect(harness.sqlExecutor.mock.calls.map(([o]) => o.readOnly)).toEqual([false, false, true, false, false, false]);
    expect(harness.sqlExecutor.mock.calls.every(([o]) => o.mysqlCa === mysqlCa)).toBe(true);
  });

  it('runs PostgreSQL DDL and CRUD against the branch-selected database', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'postgres-main',
      projectId: 'prd-agent',
      name: 'PostgreSQL 16',
      dockerImage: 'postgres:16',
      containerPort: 5432,
      hostPort: 5432,
      containerName: 'cds-postgres-main',
      status: 'running',
      dbName: 'shared_pg',
      env: { POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: 'admin-pw', POSTGRES_DB: 'shared_pg' },
      volumes: [],
    });
    harness.stateService.setCustomEnvVar('POSTGRES_DB', 'branch_pg', 'main-branch');
    harness.stateService.setCustomEnvVar('POSTGRES_USER', 'cds_main', 'main-branch');
    harness.stateService.setCustomEnvVar('POSTGRES_PASSWORD', 'branch-pw', 'main-branch');
    harness.sqlExecutor.mockImplementation(async options => options.sql.startsWith('SELECT') ? sqlResult(['id', 'name'], [['1', 'Ada']]) : sqlResult());
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const base = '/api/branches/main-branch/resources/infra%3Apostgres-main/data';
    const headers = { 'x-test-cookie-auth': '1' };
    const confirmResourceName = 'PostgreSQL 16';
    const create = await request(server!, 'POST', `${base}/query-write`, { sql: 'CREATE TABLE "public"."cds_workbench_acceptance" (id INT PRIMARY KEY, name TEXT)', confirmResourceName }, headers);
    const insert = await request(server!, 'POST', `${base}/query-write`, { sql: "INSERT INTO \"public\".\"cds_workbench_acceptance\" (id, name) VALUES (1, 'Ada')", confirmResourceName }, headers);
    const select = await request(server!, 'POST', `${base}/query`, { sql: 'SELECT * FROM "public"."cds_workbench_acceptance"' });
    const update = await request(server!, 'POST', `${base}/query-write`, { sql: "UPDATE \"public\".\"cds_workbench_acceptance\" SET name = 'Grace' WHERE id = 1", confirmResourceName }, headers);
    const remove = await request(server!, 'POST', `${base}/query-write`, { sql: 'DELETE FROM "public"."cds_workbench_acceptance" WHERE id = 1', confirmResourceName }, headers);
    const drop = await request(server!, 'POST', `${base}/query-write`, { sql: 'DROP TABLE "public"."cds_workbench_acceptance"', confirmResourceName }, headers);

    expect([create.status, insert.status, select.status, update.status, remove.status, drop.status]).toEqual([200, 200, 200, 200, 200, 200]);
    expect(select.body.database).toBe('branch_pg');
    expect(select.body.rows).toEqual([['1', 'Ada']]);
    expect(harness.sqlExecutor).toHaveBeenCalledTimes(6);
    expect(harness.sqlExecutor.mock.calls.every(([o]) => o.user === 'cds_main' && o.password === 'branch-pw' && o.database === 'branch_pg')).toBe(true);
    expect(harness.sqlExecutor.mock.calls.map(([o]) => o.readOnly)).toEqual([false, false, true, false, false, false]);
    expect(harness.sqlExecutor.mock.calls.every(([o]) => o.mysqlCa === undefined)).toBe(true);
  });

  it('resolves PostgreSQL service env templates before workbench queries and init SQL', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'postgres-main',
      projectId: 'prd-agent',
      name: 'PostgreSQL 16',
      dockerImage: 'postgres:16',
      containerPort: 5432,
      hostPort: 5432,
      containerName: 'cds-postgres-main',
      status: 'running',
      dbName: '${CDS_POSTGRES_DB}',
      env: {
        POSTGRES_USER: '${CDS_POSTGRES_USER}',
        POSTGRES_PASSWORD: '${CDS_POSTGRES_PASSWORD}',
        POSTGRES_DB: '${CDS_POSTGRES_DB}',
      },
      volumes: [],
    });
    harness.stateService.setCustomEnvVar('CDS_POSTGRES_USER', 'resolved_user', 'prd-agent');
    harness.stateService.setCustomEnvVar('CDS_POSTGRES_PASSWORD', 'resolved-pw', 'prd-agent');
    harness.stateService.setCustomEnvVar('CDS_POSTGRES_DB', 'resolved_db', 'prd-agent');
    harness.sqlExecutor.mockResolvedValue(sqlResult(['table_schema', 'table_name', 'table_type'], [["public", "users", "BASE TABLE"]]));
    harness.shell.addResponsePattern(/printf %s .* docker exec -i -e PGPASSWORD=.* psql /, () => ({
      stdout: 'CREATE TABLE\n',
      stderr: '',
      exitCode: 0,
    }));
    harness.shell.addResponsePattern(/.*/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const tables = await request(server!, 'GET', '/api/branches/main-branch/resources/infra%3Apostgres-main/data/tables');
    const init = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Apostgres-main/data/init-sql',
      { sql: 'CREATE TABLE init_postgres (id INT PRIMARY KEY);', confirmResourceName: 'PostgreSQL 16' },
      { 'x-test-cookie-auth': '1' },
    );

    expect(tables.status).toBe(200);
    expect(tables.body.database).toBe('resolved_db');
    expect(tables.body.tables).toEqual([{ schema: 'public', name: 'users', fullName: 'public.users', type: 'BASE TABLE' }]);
    expect(init.status).toBe(200);
    expect(init.body.database).toBe('resolved_db');
    const pgCommands = harness.shell.commands.filter((cmd) => cmd.includes(' psql '));
    expect(pgCommands).toHaveLength(1);
    expect(harness.sqlExecutor.mock.calls[0][0]).toMatchObject({ user: 'resolved_user', password: 'resolved-pw', database: 'resolved_db', readOnly: true });
    expect(pgCommands.every((cmd) => cmd.includes("PGPASSWORD='resolved-pw'") && cmd.includes("-U 'resolved_user'") && cmd.includes("-d 'resolved_db'"))).toBe(true);
    expect(pgCommands.some((cmd) => cmd.includes('${'))).toBe(false);
  });

  /**
   * 归属判定只堵住「直接读分支 env」那一条路。服务自己的 env 还能写成模板
   * （`POSTGRES_USER: ${POSTGRES_USER}` 是 CDS 支持的标准写法），而模板展开用的
   * getMergedEnv 里照样躺着 A 的分支凭据 —— B 就这么绕过判定又拿到 A 的账号口令
   * （Codex P1，2026-09-01）。这里钉的是：模板展开必须先把别人家的凭据摘掉，
   * 并回落到项目层的同名值。
   */
  it('does not leak another service branch credentials through templated infra env', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'postgres-b',
      projectId: 'prd-agent',
      name: 'PostgreSQL B',
      dockerImage: 'postgres:16',
      containerPort: 5432,
      hostPort: 5433,
      containerName: 'cds-postgres-b',
      status: 'running',
      dbName: 'shared_b',
      env: {
        POSTGRES_USER: '${POSTGRES_USER}',
        POSTGRES_PASSWORD: '${POSTGRES_PASSWORD}',
      },
      volumes: [],
    });
    // 项目层：B 自己该用的那套（模板要展开成这个）
    harness.stateService.setCustomEnvVar('POSTGRES_USER', 'service_b_user', 'prd-agent');
    harness.stateService.setCustomEnvVar('POSTGRES_PASSWORD', 'service-b-pw', 'prd-agent');
    // 分支层：派发给 **另一台** postgres（postgres-a）的凭据，HOST 就是归属标记
    harness.stateService.setCustomEnvVar('POSTGRES_HOST', 'postgres-a', 'main-branch');
    harness.stateService.setCustomEnvVar('POSTGRES_USER', 'cds_branch_a', 'main-branch');
    harness.stateService.setCustomEnvVar('POSTGRES_PASSWORD', 'branch-a-pw', 'main-branch');
    harness.sqlExecutor.mockResolvedValue(sqlResult(['table_schema', 'table_name', 'table_type'], [["public", "users", "BASE TABLE"]]));
    harness.shell.addResponsePattern(/.*/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const tables = await request(server!, 'GET', '/api/branches/main-branch/resources/infra%3Apostgres-b/data/tables');

    expect(tables.status).toBe(200);
    expect(harness.sqlExecutor).toHaveBeenCalledTimes(1);
    expect(harness.sqlExecutor.mock.calls[0][0]).toMatchObject({ user: 'service_b_user', password: 'service-b-pw', database: 'shared_b', readOnly: true });
  });

  /**
   * 首尾带空白的 root 口令是合法的。判空可以 trim，**拿去连库的那一份不许 trim**——
   * 否则 available 报 true、实际认证失败，用户吃一条 root 的 1045（Codex P2，2026-09-01）。
   */
  it('preserves whitespace in the MySQL root password when resetting credentials', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'mysql-ws',
      projectId: 'prd-agent',
      name: 'MySQL WS',
      dockerImage: 'mysql:8',
      containerPort: 3306,
      hostPort: 3307,
      containerName: 'cds-mysql-ws',
      status: 'running',
      dbName: 'shared_app',
      env: { MYSQL_ROOT_PASSWORD: '  root pw  ', MYSQL_DATABASE: 'shared_app' },
      volumes: [],
    });
    harness.shell.addResponsePattern(/.*/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const reset = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Amysql-ws/credentials/reset',
      { confirmResourceName: 'MySQL WS' },
      { 'x-test-cookie-auth': '1' },
    );

    expect(reset.status).toBe(200);
    const alter = harness.shell.commands.filter((cmd) => cmd.includes('ALTER USER'));
    expect(alter.length).toBeGreaterThanOrEqual(1);
    expect(alter.every((cmd) => cmd.includes("-p'  root pw  '")), `root 口令被改写了：${alter[0]}`).toBe(true);
  });

  it('executes initialization SQL through the branch resource database, not the shared infra default', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'mysql-main',
      projectId: 'prd-agent',
      name: 'MySQL 8',
      dockerImage: 'mysql:8',
      containerPort: 3306,
      hostPort: 3306,
      containerName: 'cds-mysql-main',
      status: 'running',
      dbName: 'shared_app',
      env: { MYSQL_ROOT_PASSWORD: 'root-pw', MYSQL_DATABASE: 'shared_app' },
      volumes: [],
    });
    harness.stateService.addInfraService({
      id: 'postgres-main',
      projectId: 'prd-agent',
      name: 'PostgreSQL 16',
      dockerImage: 'postgres:16',
      containerPort: 5432,
      hostPort: 5432,
      containerName: 'cds-postgres-main',
      status: 'running',
      dbName: 'shared_pg',
      env: { POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: 'admin-pw', POSTGRES_DB: 'shared_pg' },
      volumes: [],
    });
    harness.stateService.setCustomEnvVar('MYSQL_DATABASE', 'branch_app', 'main-branch');
    harness.stateService.setCustomEnvVar('MYSQL_USER', 'cds_main', 'main-branch');
    harness.stateService.setCustomEnvVar('MYSQL_PASSWORD', 'branch-pw', 'main-branch');
    harness.stateService.setCustomEnvVar('POSTGRES_DB', 'branch_pg', 'main-branch');
    harness.stateService.setCustomEnvVar('POSTGRES_USER', 'cds_main', 'main-branch');
    harness.stateService.setCustomEnvVar('POSTGRES_PASSWORD', 'branch-pw', 'main-branch');
    harness.shell.addResponsePattern(/printf %s .* docker exec -i .* mysql /, () => ({ stdout: 'mysql init ok\n', stderr: '', exitCode: 0 }));
    harness.shell.addResponsePattern(/printf %s .* docker exec -i -e PGPASSWORD=.* psql /, () => ({ stdout: 'postgres init ok\n', stderr: '', exitCode: 0 }));
    harness.shell.addResponsePattern(/.*/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const headers = { 'x-test-cookie-auth': '1' };
    const mysql = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Amysql-main/data/init-sql',
      { sql: 'CREATE TABLE init_mysql (id INT PRIMARY KEY);', confirmResourceName: 'MySQL 8' },
      headers,
    );
    const postgres = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Apostgres-main/data/init-sql',
      { sql: 'CREATE TABLE init_postgres (id INT PRIMARY KEY);', confirmResourceName: 'PostgreSQL 16' },
      headers,
    );

    expect(mysql.status).toBe(200);
    expect(mysql.body.database).toBe('branch_app');
    expect(postgres.status).toBe(200);
    expect(postgres.body.database).toBe('branch_pg');
    const mysqlInitCommand = harness.shell.commands.find((cmd) => cmd.includes('init_mysql')) || '';
    const postgresInitCommand = harness.shell.commands.find((cmd) => cmd.includes('init_postgres')) || '';
    expect(mysqlInitCommand).toContain("'branch_app'");
    expect(mysqlInitCommand).not.toContain("'shared_app'");
    expect(postgresInitCommand).toContain("-d 'branch_pg'");
    expect(postgresInitCommand).not.toContain("-d 'shared_pg'");
  });


  it.each([false, true])('克隆任务先落盘，终态保存环境与审计，不复制全站，失败=%s', async fail => {
    const { stateService, app, tmpDir: root } = makeHarness();
    tmpDir = root;
    stateService.addInfraService({
      id: 'mongo-copy', projectId: 'prd-agent', name: 'mongo', dockerImage: 'mongo:7',
      containerPort: 27017, hostPort: 27017, containerName: 'cds-mongo-copy', status: 'running',
      dbName: 'example', env: {}, volumes: [],
    });
    await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    const save = vi.spyOn(stateService, 'save');
    const flush = vi.spyOn(stateService, 'flush');
    const response = await request(server!, 'POST', '/api/branches/main-branch/resources/infra%3Amongo-copy/clone-tasks',
      { mode: 'connect-existing', connectionString: fail ? '' : 'mongodb://example.invalid:27017/fixture' },
      { 'x-test-cookie-auth': '1' });
    expect(response.status).toBe(fail ? 500 : 201);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.invocationCallOrder[0]).toBeLessThan(flush.mock.invocationCallOrder[0]);
    expect(flush.mock.invocationCallOrder[0]).toBeLessThan(save.mock.invocationCallOrder[1]);
    await stateService.flush();
    const restored = new StateService(path.join(root, 'state.json'), root);
    restored.load();
    expect(restored.getResourceCloneTask(response.body.task.id)?.status).toBe(fail ? 'failed' : 'completed');
    expect(restored.getActivityLogs('prd-agent').filter(e => e.type === 'resource-db-clone').map(e => e.result))
      .toEqual([fail ? 'failed' : 'success']);
    if (!fail) expect(Object.values(restored.getCustomEnvScope('main-branch'))).toContain('mongodb://example.invalid:27017/fixture');
    expect(save.mock.calls[0][0]).toEqual([{ kind: 'global' }]);
    expect(save.mock.calls[1][0]).toEqual(expect.arrayContaining([{ kind: 'global' }, { kind: 'activityLogs' }]));
  });

  it('临时服务和覆盖配置按分支保存，环境审计跟随所属项目', async () => {
    const { stateService, app, tmpDir: root } = makeHarness();
    tmpDir = root;
    const save = vi.spyOn(stateService, 'save');
    stateService.setBranchExtraProfiles('main-branch', [{
      id: 'api-extra', name: 'example', dockerImage: 'example:1', containerPort: 8080,
    } as import('../../src/types.js').BuildProfile]);
    await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    const url = '/api/branches/main-branch/profile-overrides/api-extra';
    for (const method of ['PUT', 'DELETE']) {
      const response = await request(server!, method, url, method === 'PUT' ? { env: { EXAMPLE_FLAG: 'abc' } } : undefined,
        { 'x-test-cookie-auth': '1' });
      expect(response.status).toBe(200);
      await stateService.flush();
      const restored = new StateService(path.join(root, 'state.json'), root);
      restored.load();
      expect(restored.getBranch('main-branch')?.extraProfiles?.[0].id).toBe('api-extra');
      expect(restored.getBranchProfileOverride('main-branch', 'api-extra')?.env?.EXAMPLE_FLAG)
        .toBe(method === 'PUT' ? 'abc' : undefined);
      expect(restored.getEnvChangeLog('prd-agent', true).some(log => log.op === (method === 'PUT' ? 'bulk-replace' : 'delete')
        && log.keys.includes('EXAMPLE_FLAG'))).toBe(true);
    }
    const branch = { kind: 'branches', id: 'main-branch' };
    const project = { kind: 'projects', id: 'prd-agent' };
    expect(save.mock.calls.map(args => args[0])).toEqual([[branch], [branch, project], [branch, project]]);
  });

  it.each([
    ['mongo/command', false], ['mongo/command', true],
    ['mongo/query', false], ['mongo/query', true],
    ['query', false], ['query', true], ['redis/key', false],
  ] as const)('只读审计仅保存活动日志并在重载后可见 %s，失败=%s', async (route, fail) => {
    const { stateService, shell, sqlExecutor, app, tmpDir: root } = makeHarness();
    tmpDir = root;
    const sql = route === 'query';
    const redis = route === 'redis/key';
    const port = sql ? 3306 : redis ? 6379 : 27017;
    const name = sql ? 'mysql' : redis ? 'redis' : 'mongo';
    stateService.addInfraService({
      id: name + '-read', projectId: 'prd-agent', name, dockerImage: name + ':latest',
      containerPort: port, hostPort: port, containerName: 'cds-' + name + '-read',
      status: 'running', dbName: 'orders', env: { MYSQL_DATABASE: 'orders' }, volumes: [],
    });
    shell.addResponsePattern(/.*/, () => fail
      ? { stdout: '', stderr: 'fixture failure', exitCode: 1 }
      : { stdout: redis ? 'string' : '[]', stderr: '', exitCode: 0 });
    if (sql && fail) sqlExecutor.mockRejectedValueOnce(new Error('fixture failure'));
    await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    const save = vi.spyOn(stateService, 'save');
    const base = '/api/branches/main-branch/resources/infra%3A' + name + '-read/data/';
    const body = sql ? { sql: 'SELECT 1' } : route === 'mongo/query'
      ? { database: 'orders', collection: 'items' }
      : { database: 'orders', command: 'db.getCollection("items").find({}).limit(5);' };
    const response = await request(server!, redis ? 'GET' : 'POST',
      base + route + (redis ? '?key=sample' : ''), redis ? undefined : body);
    expect(response.status).toBe(fail ? 500 : 200);
    await stateService.flush();
    const reloaded = new StateService(path.join(root, 'state.json'), root);
    reloaded.load();
    const entries = reloaded.getActivityLogs('prd-agent').filter(e => e.type === 'resource-data-query');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ branchId: 'main-branch', result: fail ? 'failed' : 'success' });
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith([{ kind: 'activityLogs' }]);
  });

  it('runs MongoDB workbench find command and rejects write-like commands', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'mongo-main',
      projectId: 'prd-agent',
      name: 'MongoDB 7',
      dockerImage: 'mongo:7',
      containerPort: 27017,
      hostPort: 27017,
      containerName: 'cds-mongo-main',
      status: 'running',
      dbName: 'orders',
      env: {
        MONGO_INITDB_ROOT_USERNAME: 'app',
        MONGO_INITDB_ROOT_PASSWORD: 'pw',
        MONGO_INITDB_DATABASE: 'orders',
      },
      volumes: [],
    });
    harness.shell.addResponsePattern(/getCollection\("users"\)\.find\(\{\}\)\.limit\(50\)\)\.toArray/, () => ({
      stdout: '[{"_id":"u1","name":"Ann"}]\n',
      stderr: '',
      exitCode: 0,
    }));
    harness.shell.addResponsePattern(/updateMany/, () => ({
      stdout: '{"acknowledged":true,"matchedCount":2,"modifiedCount":2}\n',
      stderr: '',
      exitCode: 0,
    }));
    harness.shell.addResponsePattern(/\.find\(.*\)\.limit\(10\)\)\.toArray/, () => ({
      stdout: '[]\n',
      stderr: '',
      exitCode: 0,
    }));
    harness.shell.addResponsePattern(/.*/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const ok = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Amongo-main/data/mongo/command',
      { database: 'orders', command: 'db.getCollection("users").find({}).limit(50);' },
    );
    // 定点写：带写权限 + 资源名确认 → 200 + write-result
    const write = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Amongo-main/data/mongo/command',
      { database: 'orders', command: 'db.getCollection("users").updateMany({ active: false }, { $set: { archived: true } });', confirmResourceName: 'mongo-main' },
      { 'x-test-cookie-auth': '1' },
    );
    // 定点写但缺资源名确认 → 409
    const writeNoConfirm = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Amongo-main/data/mongo/command',
      { database: 'orders', command: 'db.getCollection("users").updateMany({ active: false }, { $set: { archived: true } });' },
      { 'x-test-cookie-auth': '1' },
    );
    // 高危操作（drop）：无论权限一律 400 拦截
    const rejected = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Amongo-main/data/mongo/command',
      { database: 'orders', command: 'db.getCollection("users").drop();' },
      { 'x-test-cookie-auth': '1' },
    );
    // 值里含 "drop" 子串的合法写：不再误判高危 → 200（Bugbot Medium 修复）
    const writeDropWord = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Amongo-main/data/mongo/command',
      { database: 'orders', command: 'db.getCollection("users").updateMany({ note: "drop old records" }, { $set: { archived: true } });', confirmResourceName: 'mongo-main' },
      { 'x-test-cookie-auth': '1' },
    );
    // 参数里内嵌危险方法调用（.drop()）：仍 400 拦截
    const embeddedDrop = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Amongo-main/data/mongo/command',
      { database: 'orders', command: 'db.getCollection("users").insertOne({ ref: db.getCollection("audit").drop() });', confirmResourceName: 'mongo-main' },
      { 'x-test-cookie-auth': '1' },
    );
    // 换行多语句：首句只读 findOne + 次句写 updateMany（偷跑写）→ 400 拦截（Bugbot High）
    const multilineBypass = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Amongo-main/data/mongo/command',
      { database: 'orders', command: 'db.getCollection("users").findOne({})\ndb.getCollection("users").updateMany({}, { $set: { hacked: 1 } })', confirmResourceName: 'mongo-main' },
      { 'x-test-cookie-auth': '1' },
    );
    // 写主 verb 后再逗号夹带更宽的写：updateOne(), deleteMany(...) → 400（Bugbot Medium）
    const writePlusWriteBypass = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Amongo-main/data/mongo/command',
      { database: 'orders', command: 'db.getCollection("users").updateOne({ _id: 1 }, { $set: { a: 1 } }), db.getCollection("users").deleteMany({})', confirmResourceName: 'mongo-main' },
      { 'x-test-cookie-auth': '1' },
    );
    // 逗号操作符：findOne(), updateMany(...) → 400 拦截
    const commaBypass = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Amongo-main/data/mongo/command',
      { database: 'orders', command: 'db.getCollection("users").findOne({}), db.getCollection("users").updateMany({}, { $set: { hacked: 1 } })', confirmResourceName: 'mongo-main' },
      { 'x-test-cookie-auth': '1' },
    );
    // 合法的多行单条写（美化换行）→ 200
    const multilineWrite = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Amongo-main/data/mongo/command',
      { database: 'orders', command: 'db.getCollection("users").updateMany(\n  { active: false },\n  { $set: { archived: true } }\n)', confirmResourceName: 'mongo-main' },
      { 'x-test-cookie-auth': '1' },
    );
    // 只读 find，filter 字符串值里含 "updateOne(" 子串：不再误判为夹带写 → 200（Bugbot Medium）
    const findWriteNameInValue = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Amongo-main/data/mongo/command',
      { database: 'orders', command: 'db.getCollection("users").find({ note: "see updateOne( docs" }).limit(10);' },
    );
    // 模板字符串藏写（${} 会被 mongosh 求值）→ 400（Bugbot High）
    const templateBypass = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Amongo-main/data/mongo/command',
      { database: 'orders', command: 'db.getCollection("users").findOne(`${db.getCollection("users").updateMany({}, { $set: { h: 1 } })}`)', confirmResourceName: 'mongo-main' },
      { 'x-test-cookie-auth': '1' },
    );
    // 计算成员访问藏方法名（db.x["updateMany"]()）→ 400
    const computedMemberBypass = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Amongo-main/data/mongo/command',
      { database: 'orders', command: 'db.getCollection("users")["updateMany"]({}, { $set: { h: 1 } })', confirmResourceName: 'mongo-main' },
      { 'x-test-cookie-auth': '1' },
    );
    // 含嵌套数组的合法只读 find（$or/$in/$all，抹字面量后有相邻中括号）：不再误判计算成员访问 → 200（Bugbot Medium）
    const findNestedArrays = await request(
      server!,
      'POST',
      '/api/branches/main-branch/resources/infra%3Amongo-main/data/mongo/command',
      { database: 'orders', command: 'db.getCollection("users").find({ $or: [{ roles: { $in: ["a", "b"] } }, { tags: { $all: ["x", "y"] } }] }).limit(10);' },
    );

    // 只读查询正常
    expect(ok.status).toBe(200);
    expect(ok.body.collection).toBe('users');
    expect(ok.body.kind).toBe('documents');
    expect(ok.body.documents).toEqual([{ _id: 'u1', name: 'Ann' }]);
    expect(findWriteNameInValue.status).toBe(200);
    expect(findWriteNameInValue.body.kind).toBe('documents');
    expect(findNestedArrays.status).toBe(200);
    expect(findNestedArrays.body.kind).toBe('documents');
    // 命令行不再执行任何写：写 verb 一律 400 并指向「结构化写入」面板
    expect(write.status).toBe(400);
    expect(write.body.error).toContain('结构化写入');
    expect(writeNoConfirm.status).toBe(400);
    expect(writeDropWord.status).toBe(400);
    expect(multilineWrite.status).toBe(400);
    expect(writePlusWriteBypass.status).toBe(400);
    // 高危 / 藏写 / 多语句夹带 / 模板串 / 计算成员：一律 400
    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toContain('高危操作');
    expect(embeddedDrop.status).toBe(400);
    expect(embeddedDrop.body.error).toContain('高危操作');
    expect(multilineBypass.status).toBe(400);
    expect(commaBypass.status).toBe(400);
    expect(templateBypass.status).toBe(400);
    expect(computedMemberBypass.status).toBe(400);
  });

  it('describes read-only SQL Server and planned RabbitMQ workbenches', async () => {
    const harness = makeHarness();
    tmpDir = harness.tmpDir;
    harness.stateService.addInfraService({
      id: 'mssql-main',
      projectId: 'prd-agent',
      name: 'SQL Server',
      dockerImage: 'mcr.microsoft.com/mssql/server:2022-latest',
      containerPort: 1433,
      hostPort: 1433,
      containerName: 'cds-mssql-main',
      status: 'running',
      dbName: 'app',
      env: { ACCEPT_EULA: 'Y', MSSQL_SA_PASSWORD: 'pw' },
      volumes: [],
    });
    harness.stateService.addInfraService({
      id: 'rabbit-main',
      projectId: 'prd-agent',
      name: 'RabbitMQ',
      dockerImage: 'rabbitmq:3-management',
      containerPort: 5672,
      hostPort: 5672,
      containerName: 'cds-rabbit-main',
      status: 'running',
      env: {},
      volumes: [],
    });
    await new Promise<void>((resolve) => {
      server = harness.app.listen(0, '127.0.0.1', resolve);
    });

    const sqlServer = await request(server!, 'GET', '/api/branches/main-branch/resources/infra%3Amssql-main/workbench-capability');
    const rabbit = await request(server!, 'GET', '/api/branches/main-branch/resources/infra%3Arabbit-main/workbench-capability');

    expect(sqlServer.status).toBe(200);
    expect(sqlServer.body.capability.runtimeKey).toBe('sqlserver');
    expect(sqlServer.body.capability.runtime).toBe('sql');
    expect(sqlServer.body.capability).toMatchObject({ runner: 'sqlserver-read', ready: true, writeSupported: false, defaultCommand: '' });

    expect(rabbit.status).toBe(200);
    expect(rabbit.body.capability.runtimeKey).toBe('rabbitmq');
    expect(rabbit.body.capability.runtime).toBe('queue');
    expect(rabbit.body.capability.runner).toBe('planned');
    expect(rabbit.body.capability.treeLabel).toContain('queue');
  });
});
