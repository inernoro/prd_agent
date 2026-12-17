import { describe, it, expect } from 'vitest';
import { detectInfraDataKind, buildInfraDataExec, extractRedisCommandPassword, maskSecretValues } from '../../src/routes/infra-data.js';
import type { InfraService } from '../../src/types.js';

/**
 * infra-data 命令构造单测。docker exec 的真实执行需有 CDS/Docker 环境,但「构造哪条
 * 命令、密码怎么传、stdin 喂什么」是最易错的部分,这里全覆盖,无需 Docker。
 */
function svc(image: string, env: Record<string, string> = {}, extra: Partial<InfraService> = {}): InfraService {
  return {
    id: 'db', projectId: 'p', name: 'db', dockerImage: image, containerPort: 5432,
    hostPort: 10000, containerName: 'cds-infra-p-db', status: 'running', volumes: [],
    env, createdAt: '2026-06-01T00:00:00Z', ...extra,
  } as InfraService;
}

describe('infra-data buildInfraDataExec', () => {
  it('detects db kind by image', () => {
    expect(detectInfraDataKind('postgres:16-alpine')).toBe('postgres');
    expect(detectInfraDataKind('mysql:8')).toBe('mysql');
    expect(detectInfraDataKind('mongo:7')).toBe('mongo');
    expect(detectInfraDataKind('redis:7-alpine')).toBe('redis');
    expect(detectInfraDataKind('clickhouse/clickhouse-server:24-alpine')).toBe('clickhouse');
    expect(detectInfraDataKind('nginx:alpine')).toBeNull();
  });

  it('postgres: password via -e PGPASSWORD, sql via stdin, secret tracked', () => {
    const ex = buildInfraDataExec(svc('postgres:16-alpine', { POSTGRES_USER: 'app', POSTGRES_PASSWORD: 'pw1', POSTGRES_DB: 'app' }), 'query', 'SELECT 1;');
    expect(ex.kind).toBe('postgres');
    expect(ex.argv).toContain('psql');
    expect(ex.argv).toContain('-e');
    expect(ex.argv).toContain('PGPASSWORD=pw1');
    expect(ex.argv).toEqual(expect.arrayContaining(['-U', 'app', '-d', 'app']));
    expect(ex.stdin).toBe('SELECT 1;');
    expect(ex.secretValues).toEqual(['pw1']);
  });

  it('postgres schema uses the canned information_schema query', () => {
    const ex = buildInfraDataExec(svc('postgres:16-alpine', { POSTGRES_USER: 'app', POSTGRES_PASSWORD: 'pw', POSTGRES_DB: 'app' }), 'schema', '');
    expect(ex.stdin).toContain('information_schema.tables');
  });

  it('mysql: -u/-p flags + trailing db arg', () => {
    const ex = buildInfraDataExec(svc('mysql:8', { MYSQL_USER: 'app', MYSQL_PASSWORD: 'mp', MYSQL_DATABASE: 'app' }), 'query', 'SHOW TABLES;');
    expect(ex.argv).toContain('-uapp');
    expect(ex.argv).toContain('-pmp');
    expect(ex.argv[ex.argv.length - 1]).toBe('app');
    expect(ex.secretValues).toEqual(['mp']);
  });

  it('mongo: sends the password through stdin and keeps argv free of a URI or secret', () => {
    const secret = 'mongo-canary-never-in-argv';
    const ex = buildInfraDataExec(svc('mongo:7', { MONGO_INITDB_ROOT_USERNAME: 'app', MONGO_INITDB_ROOT_PASSWORD: secret }), 'schema', '');
    expect(JSON.stringify(ex.argv)).not.toContain(secret);
    expect(JSON.stringify(ex.argv)).not.toContain('mongodb://');
    expect(ex.argv).toContain('mongosh');
    expect(ex.argv).toEqual(expect.arrayContaining(['app', '--authenticationDatabase', 'admin']));
    expect(ex.argv[ex.argv.length - 1]).toBe('--password');
    expect(ex.stdin.endsWith('db.getCollectionNames();')).toBe(true);
    expect(ex.stdin.startsWith(`${secret}\n`)).toBe(true);
    expect(ex.secretValues).toEqual([secret]);
  });

  it('mongo: connects to MONGO_INITDB_DATABASE / svc.dbName when configured', () => {
    const byEnv = buildInfraDataExec(svc('mongo:7', { MONGO_INITDB_ROOT_USERNAME: 'app', MONGO_INITDB_ROOT_PASSWORD: 'mpw', MONGO_INITDB_DATABASE: 'shop' }), 'schema', '');
    expect(byEnv.argv).toContain('shop');
    // svc.dbName (the SSOT field) wins over the env mirror
    const byField = buildInfraDataExec(svc('mongo:7', { MONGO_INITDB_ROOT_USERNAME: 'app', MONGO_INITDB_ROOT_PASSWORD: 'mpw', MONGO_INITDB_DATABASE: 'shop' }, { dbName: 'orders' }), 'schema', '');
    expect(byField.argv).toContain('orders');
  });

  it('redis schema => SCAN, no secret', () => {
    const ex = buildInfraDataExec(svc('redis:7-alpine'), 'schema', '');
    expect(ex.stdin).toBe('SCAN 0 COUNT 100');
    expect(ex.argv).toContain('redis-cli');
    expect(ex.secretValues).toEqual([]);
  });

  it('redis: sends requirepass through stdin-backed REDISCLI_AUTH, not -a', () => {
    const secret = 'redis-canary-never-in-argv';
    const ex = buildInfraDataExec(svc('redis:7-alpine', { REDIS_PASSWORD: secret }), 'query', 'PING');
    expect(ex.argv).toContain('redis-cli');
    expect(ex.argv).not.toContain('-a');
    expect(JSON.stringify(ex.argv)).not.toContain(secret);
    expect(ex.stdin).not.toContain(secret);
    expect(ex.stdin.endsWith('PING')).toBe(true);
    expect(ex.secretValues).toEqual([secret]);
  });

  it('redis: no password stays bare (backward compat — catalog redis has no auth)', () => {
    const ex = buildInfraDataExec(svc('redis:7-alpine'), 'query', 'PING');
    expect(ex.argv).toEqual(['exec', '-i', 'cds-infra-p-db', 'redis-cli']);
    expect(ex.secretValues).toEqual([]);
  });

  it('redis: extracts --requirepass from command template when svc.env is empty', () => {
    expect(extractRedisCommandPassword('redis-server --appendonly yes --requirepass ${CDS_REDIS_PASSWORD}', {
      CDS_REDIS_PASSWORD: 'cmd-derived-redis-pw',
    })).toBe('cmd-derived-redis-pw');
    expect(extractRedisCommandPassword(['redis-server', '--requirepass', 'array-redis-pw'])).toBe('array-redis-pw');
    expect(extractRedisCommandPassword('redis-server --requirepass=eq-redis-pw')).toBe('eq-redis-pw');

    const ex = buildInfraDataExec(
      svc('redis:7', {}, { command: 'redis-server --requirepass ${CDS_REDIS_PASSWORD}' } as Partial<InfraService>),
      'schema',
      '',
      { CDS_REDIS_PASSWORD: 'cmd-derived-redis-pw' },
    );
    expect(JSON.stringify(ex.argv)).not.toContain('cmd-derived-redis-pw');
    expect(ex.secretValues).toEqual(['cmd-derived-redis-pw']);
    expect(ex.stdin.endsWith('SCAN 0 COUNT 100')).toBe(true);
  });

  it('redis: passes --user when REDIS_USERNAME or CDS_REDIS_USER is configured (--aclfile mode)', () => {
    const acl = buildInfraDataExec(
      svc('redis:7-alpine', { REDIS_USERNAME: 'prdagent_redis', REDIS_PASSWORD: 'acl-secret-pw' }),
      'schema',
      '',
    );
    expect(acl.argv).toEqual(expect.arrayContaining(['redis-cli', '--user', 'prdagent_redis']));
    expect(JSON.stringify(acl.argv)).not.toContain('acl-secret-pw');
    expect(acl.secretValues).toEqual(['acl-secret-pw']);

    const defaultUser = buildInfraDataExec(
      svc('redis:7-alpine', { REDIS_USERNAME: 'default', REDIS_PASSWORD: 'default-pw' }),
      'query',
      'PING',
    );
    expect(defaultUser.argv).not.toContain('--user');

    const cmdBeatsFallback = buildInfraDataExec(
      svc('redis:7', {}, { id: 'redis', command: ['redis-server', '--requirepass', 'actual-cmd-pw'] } as Partial<InfraService>),
      'query',
      'PING',
      { CDS_REDIS_PASSWORD: 'stale-fallback-pw' },
    );
    expect(cmdBeatsFallback.secretValues).toEqual(['actual-cmd-pw']);
  });

  it('clickhouse uses --multiquery + credentials', () => {
    const ex = buildInfraDataExec(svc('clickhouse/clickhouse-server:24-alpine', { CLICKHOUSE_USER: 'app', CLICKHOUSE_PASSWORD: 'cpw', CLICKHOUSE_DB: 'app' }), 'init-sql', 'CREATE TABLE t (a Int32) ENGINE=Memory;');
    expect(ex.argv).toContain('clickhouse-client');
    expect(ex.argv).toContain('--multiquery');
    expect(ex.secretValues).toEqual(['cpw']);
  });

  it('unsupported image throws', () => {
    expect(() => buildInfraDataExec(svc('nginx:alpine'), 'query', 'x')).toThrow(/不支持/);
  });

  it('empty query throws', () => {
    expect(() => buildInfraDataExec(svc('postgres:16-alpine'), 'query', '   ')).toThrow(/不能为空/);
  });
});

describe('maskSecretValues', () => {
  it('masks secret occurrences (>=3 chars)', () => {
    expect(maskSecretValues('url=postgresql://app:supersecret@host', ['supersecret'])).toBe('url=postgresql://app:***@host');
  });
  it('leaves short/empty secrets alone', () => {
    expect(maskSecretValues('abc', ['xy'])).toBe('abc');
    expect(maskSecretValues('abc', [''])).toBe('abc');
  });
});
