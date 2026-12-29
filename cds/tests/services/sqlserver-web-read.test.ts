import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqlServerWebReads, type WebReadTarget } from '../../src/services/sqlserver-web-read.js';
import type { ExecOptions } from '../../src/types.js';

const output = (value: unknown) => ({
  exitCode: 0, stderr: '',
  stdout: Buffer.from(JSON.stringify(value), 'utf16le').toString('hex').match(/.{1,480}/g)!
    .map(chunk => 'CDS_READ:' + chunk).join('\n'),
});
const meta = {
  guid: '12345678-abcd-1234-abcd-123456789012',
  tables: [{ id: 3, schema: 'dbo', name: 'Activity' }, { id: 5, schema: 'dbo', name: 'Other' }],
};
const row = { columns: [{ name: 'Name', id: 1 }], rows: [{ 1: 'hidden' }] };

function fixture() {
  vi.useFakeTimers();
  const exec = vi.fn(async (_command: string, options?: ExecOptions) => {
    options?.beforeStart?.();
    return output(options?.stdin?.includes('sp_executesql') ? row : meta);
  });
  const target: WebReadTarget = { shell: { exec }, scope: 'alice/feature', containerId: 'a'.repeat(64), grants: null, check: vi.fn() };
  return { target, exec, reads: new SqlServerWebReads() };
}

afterEach(() => vi.useRealTimers());

describe('SQL Server 网页只读访问', () => {
  it('截止时间后拒绝请求，切换登录、分支或实例不能复用读取权限', async () => {
    const { reads, target, exec } = fixture();
    const { id } = await reads.open(target, 'preview', 5);
    reads.close('other', id);
    await expect(reads.read({ ...target, scope: 'bob/feature' }, id, 3, 10)).rejects.toMatchObject({ status: 410 });
    await expect(reads.read({ ...target, scope: 'alice/main' }, id, 3, 10)).rejects.toMatchObject({ status: 410 });
    await expect(reads.read({ ...target, containerId: 'b'.repeat(64) }, id, 3, 10)).rejects.toMatchObject({ status: 410 });
    vi.advanceTimersByTime(299_999);
    expect((await reads.read(target, id, 3, 10)).rows).toEqual([['hidden']]);
    vi.advanceTimersByTime(1);
    await expect(reads.read(target, id, 3, 10)).rejects.toMatchObject({ status: 410 });
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it.each(['撤销', '到期'])('执行中的只读请求在%s后不返回数据', async reason => {
    const { reads, target, exec } = fixture();
    const { id } = await reads.open(target, 'preview', 5);
    let release!: () => void;
    exec.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(output(row)); }));
    const pending = reads.read(target, id, 3, 25);
    if (reason === '撤销') reads.close(target.scope, id);
    else vi.advanceTimersByTime(300_000);
    release();
    await expect(pending).rejects.toMatchObject({ status: 410 });
  });

  it('返回前等待主干复核时结束访问，仍不交付已读到的结果', async () => {
    const { reads, target } = fixture();
    const { id } = await reads.open(target, 'preview', 5);
    target.verifyBranch = async () => { reads.close(target.scope, id); };
    await expect(reads.read(target, id, 3, 10)).rejects.toMatchObject({ status: 410 });
  });

  it('仅允许当前分支授权的库和表，授权结束时间可缩短网页访问', async () => {
    const { reads, target, exec } = fixture();
    target.grants = [{ resource: target.containerId, database: 'preview', guid: meta.guid, tables: ['dbo.activity'],
      login: 'reader', ownerProperty: 'Owner', owner: 'demo|feature|infra:sql', sid: 'd'.repeat(32), expiresAt: Date.now() + 5000 }];
    expect(await reads.catalog(target)).toEqual({ databases: ['preview'] });
    await expect(reads.open(target, 'other', 5)).rejects.toMatchObject({ status: 403 });
    exec.mockResolvedValueOnce(output({ ...meta, tables: [meta.tables[0]] }));
    const access = await reads.open(target, 'preview', 15);
    expect(exec.mock.calls[0][1]?.stdin).toContain("OBJECT_ID(N'[dbo].[activity]', N'U')");
    expect(access.expiresAt).toBe(Date.now() + 5000);
    expect(access.tables).toEqual([meta.tables[0]]);
    await expect(reads.read(target, access.id, 5, 10)).rejects.toMatchObject({ status: 400 });
    await expect(reads.read({ ...target, grants: [] }, access.id, 3, 10)).rejects.toMatchObject({ status: 410 });
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('不向页面转发客户端报错或截断结果', async () => {
    const { reads, target, exec } = fixture();
    exec.mockResolvedValueOnce({ exitCode: 1, stdout: 'private', stderr: 'private' });
    await expect(reads.catalog(target)).rejects.toMatchObject({ status: 409, message: expect.not.stringContaining('private') });
    exec.mockResolvedValueOnce({ exitCode: 0, stdout: 'CDS_READ:002', stderr: '' });
    await expect(reads.catalog(target)).rejects.toMatchObject({ status: 409 });
  });
});
