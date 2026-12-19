import path from 'node:path';
import type { IShellExecutor } from '../types.js';
import { backupDirCandidates } from './infra-backup-schedule.js';
import { shellQuoteArg } from './secure-database-cli.js';

type Location = { slug: string; repoRoot: string };
type FileEntry = { name: string; size: number; mtime: number; index: number };

export class BackupStorageError extends Error {
  constructor(public readonly code: 'backup_storage_unavailable' | 'backup_storage_unwritable' | 'backup_name_conflict') {
    super(code === 'backup_storage_unwritable' ? '没有可写的备份目录，请检查备份存储挂载和写入权限。'
      : code === 'backup_name_conflict' ? '多个备份目录有同名文件，无法确认唯一来源，请先核对备份。'
        : '无法完整读取备份列表，请检查备份存储挂载和读取权限。');
  }
}

function directories(location: Location) {
  const dirs = backupDirCandidates(location);
  if (!dirs.length || dirs.some(dir => !path.posix.isAbsolute(dir) || dir === '/' || dir.split('/').includes('..'))) {
    throw new BackupStorageError('backup_storage_unavailable');
  }
  return [...new Set(dirs.map(dir => path.posix.normalize(dir)))];
}

// Run on the executor. Only ENOENT on a directory is an empty location.
// Never collapse an unreadable directory, a partial listing or an executor error to [].
const readFiles = String.raw`
import os,sys,json,stat
dirs,prefix,suffix,exact=json.loads(sys.argv[1])
found=[]
for index,folder in enumerate(dirs):
 try:
  fd=os.open(folder,os.O_DIRECTORY|os.O_NOFOLLOW|os.O_RDONLY)
 except FileNotFoundError:continue
 try:
  with os.scandir(fd) as entries:
   for item in entries:
    name=item.name
    if not name.startswith(prefix) or not name.endswith(suffix) or (exact and name!=exact):continue
    st=item.stat(follow_symlinks=False)
    if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1:continue
    found.append(dict(name=name,size=st.st_size,mtime=st.st_mtime,index=index))
 finally:os.close(fd)
print(json.dumps(found,separators=(',',':')))
`;

export async function readBranchBackups(shell: IShellExecutor, location: Location, prefix: string, suffix: string, exact?: string) {
  const dirs = directories(location);
  const arg = JSON.stringify([dirs, prefix, suffix, exact ?? null]);
  try {
    const result = await shell.exec(`python3 -B -c ${shellQuoteArg(readFiles)} ${shellQuoteArg(arg)}`,
      { timeout: 15_000, executionLane: 'observation' });
    if (result.exitCode !== 0) throw new Error();
    const rows: FileEntry[] = JSON.parse(result.stdout);
    if (!Array.isArray(rows)) throw new Error();
    const seen = new Set<string>();
    for (const row of rows) {
      if (!Number.isInteger(row.index) || !dirs[row.index] || typeof row.name !== 'string'
        || row.name.includes('..') || /[\x00-\x1f/]/.test(row.name) || !row.name.startsWith(prefix)
        || !row.name.endsWith(suffix) || (exact && row.name !== exact)
        || !Number.isSafeInteger(row.size) || row.size < 0 || !Number.isFinite(row.mtime) || !Number.isFinite(new Date(row.mtime * 1000).getTime())) throw new Error();
      if (seen.has(row.name)) throw new BackupStorageError('backup_name_conflict');
      seen.add(row.name);
    }
    return rows.sort((a, b) => b.mtime - a.mtime).map(row => ({ ...row, directory: dirs[row.index] }));
  } catch (error) {
    if (error instanceof BackupStorageError) throw error;
    throw new BackupStorageError('backup_storage_unavailable');
  }
}

// Only called by a create operation (including pre-restore safety copies).
export async function writableBranchBackupDir(shell: IShellExecutor, location: Location) {
  for (const dir of directories(location)) {
    const q = shellQuoteArg(dir);
    const result = await shell.exec(`umask 077; test ! -L ${q} && mkdir -p -- ${q} && test -d ${q} && test -w ${q}`, { timeout: 10_000 });
    if (result.exitCode === 0) return dir;
  }
  throw new BackupStorageError('backup_storage_unwritable');
}

// Publish only a complete dump. A second writer must never replace a backup
// with the same timestamp. The transient file is on the same filesystem.
export function publishBackupCommand(command: string, target: string): string {
  const script = [
    'set -euo pipefail', 'umask 077',
    'temp=$(mktemp -- ' + shellQuoteArg(path.posix.join(path.posix.dirname(target), '.cds-backup.XXXXXXXXXX')) + ')',
    'trap \'rm -f -- "$temp"\' EXIT',
    '( ' + command + ' ) > "$temp"',
    'test -s "$temp"',
    'ln -T -- "$temp" ' + shellQuoteArg(target),
  ].join('\n');
  return 'bash -c ' + shellQuoteArg(script);
}
