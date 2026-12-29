import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function assertPrivate(stat: fs.Stats): void {
  if ((stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error('Unsafe permissions');
  }
}

// A crash between link() and unlink() can leave exactly one extra name.
// Recover only the publisher's private temporary sibling for this same inode.
function finishKeyPublication(file: string, stat: fs.Stats) {
  const directory = path.dirname(file);
  if (!privateDirectory(directory)) return;
  for (const name of fs.readdirSync(directory)) {
    if (!/^\.[a-f0-9]{32}$/.test(name)) continue;
    const temporary = path.join(directory, name);
    const sibling = fs.lstatSync(temporary, { throwIfNoEntry: false });
    if (sibling?.isFile() && sibling.dev === stat.dev && sibling.ino === stat.ino) {
      fs.rmSync(temporary, { force: true });
      syncDirectory(directory);
      return;
    }
  }
}

export function readPrivate(file: string): Buffer | undefined {
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    assertPrivate(stat);
    if (stat.isFile() && stat.nlink === 2 && path.basename(file) === 'node.key') finishKeyPublication(file, stat);
    if (!stat.isFile() || fs.fstatSync(fd).nlink !== 1) throw new Error('Invalid credential file');
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

export function atomicWrite(file: string, content: string | Buffer, mode: 'replace' | 'initialize' | 'append' = 'replace'): void {
  const temporary = path.join(path.dirname(file), '.' + randomBytes(16).toString('hex'));
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    // Concurrent first use must never replace a key that another process already published.
    if (mode !== 'replace') {
      try { fs.linkSync(temporary, file); }
      catch (error) { if (mode !== 'initialize' || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    } else fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

export function syncDirectory(directory: string): void {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function nodeKey(directory: string, create: boolean): Buffer {
  const file = path.join(directory, 'node.key');
  let key = readPrivate(file);
  if (!key && create) {
    atomicWrite(file, randomBytes(32), 'initialize');
    key = readPrivate(file);
  }
  if (key?.length !== 32) throw new Error('Missing node key');
  return key;
}

export function privateDirectory(directory: string, create = false): boolean {
  // Check existing ancestors before a recursive mkdir can follow a link outside the data directory.
  let parent = path.dirname(directory);
  while (!fs.lstatSync(parent, { throwIfNoEntry: false })) {
    if (!create) return false;
    parent = path.dirname(parent);
  }
  if (fs.realpathSync(parent) !== parent) throw new Error('Unsafe storage path');
  if (create) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return false;
  assertPrivate(stat);
  if (!stat.isDirectory()) throw new Error('Unsafe storage directory');
  return true;
}
