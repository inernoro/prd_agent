import { afterEach, describe, it, expect, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { publishBackupCommand, readBranchBackups, writableBranchBackupDir } from '../../src/services/branch-resource-backups.js';
import type { IShellExecutor } from '../../src/types.js';

const root = () => fs.mkdtempSync(path.join(tmpdir(), 'cds-backup-list-'));
const paths: string[] = [];
function fixture() {
  const dir = root();
  paths.push(dir);
  const slug = path.basename(dir);
  const preferred = path.join(dir, "host's backups");
  vi.stubEnv('CDS_BACKUP_DIR', preferred);
  const location = { slug, repoRoot: path.join(dir, 'repo') };
  const sibling = path.join(dir, 'cds-backups', slug);
  const shell = { exec: async (cmd: string) => {
    try { return { ...await promisify(execFile)('sh', ['-c', cmd]), exitCode: 0 }; }
    catch { return { stdout: '', stderr: '', exitCode: 1 }; }
  } } as IShellExecutor;
  return { preferred, sibling, shell, location, read: (exact?: string) => readBranchBackups(shell, location, 'app-b-', '.sql', exact) };
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of paths.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('分支备份目录', () => {
  it('空目录只读，备用目录可读，按同一套规则定位精确文件', async () => {
    const f = fixture();
    expect(await f.read()).toEqual([]);
    expect(fs.existsSync(f.preferred)).toBe(false);
    expect(fs.existsSync(f.sibling)).toBe(false);
    fs.mkdirSync(f.sibling, { recursive: true });
    const file = 'app-b-20261218.sql';
    fs.writeFileSync(path.join(f.sibling, file), '123');
    fs.writeFileSync(path.join(f.sibling, 'other.sql'), 'abc');
    fs.symlinkSync('other.sql', path.join(f.sibling, 'app-b-link.sql'));
    expect(await f.read()).toMatchObject([{ name: file, size: 3, directory: f.sibling }]);
    expect(await f.read(file)).toEqual(await f.read());
    expect(await f.read('other.sql')).toEqual([]);
    expect(await writableBranchBackupDir(f.shell, f.location)).toBe(f.preferred);
    fs.writeFileSync(path.join(f.preferred, file), 'abc');
    await expect(f.read(file)).rejects.toMatchObject({ code: 'backup_name_conflict' });
  });
  it('导出失败不留下假备份，同名文件不覆盖', async () => {
    const f = fixture();
    const dir = await writableBranchBackupDir(f.shell, f.location);
    const target = path.join(dir, 'app-b-20261218.sql');
    const run = (cmd: string) => f.shell.exec(publishBackupCommand(cmd, target));
    expect((await run('false | gzip -c')).exitCode).not.toBe(0);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect((await run('printf good')).exitCode).toBe(0);
    expect((await run('printf other')).exitCode).not.toBe(0);
    expect(fs.readFileSync(target, 'utf8')).toBe('good');
    expect(fs.readdirSync(dir)).toHaveLength(1);
  });
  it('路径冲突或执行器故障不会冒充空列表', async () => {
    const f = fixture();
    fs.writeFileSync(f.preferred, 'bad mount');
    await expect(f.read()).rejects.toMatchObject({ code: 'backup_storage_unavailable' });
    vi.spyOn(f.shell, 'exec').mockResolvedValue({ stdout: '[]', stderr: 'secret', exitCode: 1 });
    await expect(f.read()).rejects.toMatchObject({ code: 'backup_storage_unavailable' });
    await expect(writableBranchBackupDir(f.shell, f.location)).rejects.toMatchObject({ code: 'backup_storage_unwritable' });
  });
});
