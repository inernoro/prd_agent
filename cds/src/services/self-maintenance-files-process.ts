import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { replaceDirectoriesAtomically } from './atomic-directory-replacement.js';
import { maintenanceDirectoryIdentity, markRetentionDisposition, forgetRetention, retireRetainedCheckpoint,
  type MaintenanceDirectoryIdentity, type MaintenanceRetirement } from './self-maintenance-retention.js';
export { maintenanceDirectoryIdentity, type MaintenanceDirectoryIdentity } from './self-maintenance-retention.js';

const directories = ['dist', 'web/dist', 'web/dist.previous', 'node_modules', 'web/node_modules'] as const;
const isDependency = (relative: string) => relative.endsWith('node_modules');
export type MaintenanceFilesAction = 'program' | 'snapshot' | 'dependencies' | 'restore' | 'discard' | 'retire';
export interface MaintenanceFilesInput {
  action: MaintenanceFilesAction;
  ownerId: string;
  root: MaintenanceDirectoryIdentity;
  backup: MaintenanceDirectoryIdentity;
  existed?: boolean[];
  retirement?: MaintenanceRetirement;
  preserveSourceProgram?: true;
  recoveryProgramReady?: true;
  /** 仅snapshot/restore：依赖目录没有副本。existed仍如实记录原有目录，恢复时整体不碰它们，绝不当作“原来没有”去删。 */
  withoutDependencies?: true;
}
export interface MaintenanceFilesReceipt {
  action: MaintenanceFilesAction;
  ownerId: string;
  existed: boolean[];
  artifactsRestored: boolean;
  /** Optional for older recovery workers. Includes only copied directories, never their paths. */
  copiesMs?: Partial<Record<'backend' | 'web' | 'previousWeb' | 'dependencies' | 'webDependencies', number>>;
}

function sameIdentity(identity: MaintenanceDirectoryIdentity): boolean {
  const actual = maintenanceDirectoryIdentity(identity.path);
  return actual.dev === identity.dev && actual.ino === identity.ino;
}

export function verifyMaintenanceFilesInput(input: MaintenanceFilesInput): void {
  if (!input || !['program', 'snapshot', 'dependencies', 'restore', 'discard', 'retire'].includes(input.action)
    || input.preserveSourceProgram !== undefined && (input.preserveSourceProgram !== true || input.action !== 'snapshot')
    || input.recoveryProgramReady !== undefined && (input.recoveryProgramReady !== true || input.action !== 'snapshot' || input.preserveSourceProgram)
    || input.withoutDependencies !== undefined && (input.withoutDependencies !== true || !['snapshot', 'restore'].includes(input.action))
    || !/^[a-f0-9-]{36}$/.test(input.ownerId) || !input.root || !input.backup
    || !path.isAbsolute(input.root.path) || !path.isAbsolute(input.backup.path)) {
    throw new Error('CDS 维护文件请求无效，已停止操作。');
  }
  const cds = path.join(input.root.path, 'cds');
  maintenanceDirectoryIdentity(cds);
  maintenanceDirectoryIdentity(path.join(cds, 'web'));
  const base = path.join(cds, '.cds');
  maintenanceDirectoryIdentity(base);
  const backupOwner = input.action === 'retire' ? input.retirement?.replacementOwnerId : input.ownerId;
  if (!sameIdentity(input.root) || !sameIdentity(input.backup)
    || path.dirname(input.backup.path) !== base
    || !backupOwner || !/^[a-f0-9-]{36}$/.test(backupOwner)
    || !new RegExp(`^restart-rollback-${backupOwner}-[A-Za-z0-9]{6}$`).test(path.basename(input.backup.path))
    || input.action !== 'snapshot' && (!Array.isArray(input.existed)
      || input.existed.length !== directories.length || input.existed.some(value => typeof value !== 'boolean'))) {
    throw new Error('CDS 维护目录已变化，已保留恢复点并停止操作。');
  }
}

async function preserveRecoveryProgram(input: MaintenanceFilesInput): Promise<void> {
  // 源码及node_modules随后都可能换代；在同一owned job与原预算内保存独立Node20恢复程序。
  const built = await (await import('esbuild')).build({ entryPoints: [fileURLToPath(import.meta.url)],
    bundle: true, packages: 'external', platform: 'node', format: 'esm', target: 'node20', write: false, logLevel: 'silent' });
  if (built.outputFiles?.length !== 1) throw new Error('CDS 独立恢复程序未确认，已停止保存恢复点。');
  fs.writeFileSync(path.join(input.backup.path, 'maintenance-recovery.mjs'), built.outputFiles[0].contents, { flag: 'wx', mode: 0o600 });
}

/** 私有stdin仅允许固定恢复程序、原五目录动作及精确两槽退役，没有任意路径或RPC。 */
export async function maintainFiles(input: MaintenanceFilesInput): Promise<MaintenanceFilesReceipt> {
  verifyMaintenanceFilesInput(input);
  if (input.action === 'program') {
    if (fs.readdirSync(input.backup.path).length) throw new Error('CDS 恢复程序保护点并非空目录，已停止准备。');
    await preserveRecoveryProgram(input);
    return { action: 'program', ownerId: input.ownerId, existed: [false, false, false, false, false], artifactsRestored: false };
  }
  if (input.action === 'retire') {
    retireRetainedCheckpoint(input.root, input.retirement!);
    return { action: 'retire', ownerId: input.ownerId, existed: [...input.existed!], artifactsRestored: false };
  }
  const cds = path.join(input.root.path, 'cds');
  const copies = directories.map((relative, index) => ({
    currentPath: path.join(cds, relative), nextPath: path.join(input.backup.path, String(index)),
    existed: input.action === 'snapshot' ? fs.existsSync(path.join(cds, relative)) : input.existed![index],
    preserveLinks: isDependency(relative), dependency: isDependency(relative),
  }));
  const covered = copies.filter(copy => !(input.withoutDependencies && copy.dependency));
  // 专属可终止的文件子进程内同步遍历，避免每个文件多轮异步调度；主控仍异步等待子进程终态。
  const copyDirectory = (copy: typeof copies[number], target: string) => fs.cpSync(copy.currentPath, target, {
    recursive: true, dereference: !copy.preserveLinks, verbatimSymlinks: copy.preserveLinks,
    // Node 24 的无 filter 原生快速路径可能原样复制悬空链接并报告成功。
    // 产物逐项确认引用可读，依赖目录仍原样保留 pnpm 链接。
    filter: copy.preserveLinks ? undefined : source => { fs.statSync(source); return true; },
    mode: fs.constants.COPYFILE_FICLONE,
  });
  const copiesMs: NonNullable<MaintenanceFilesReceipt['copiesMs']> = {};
  if (input.action === 'snapshot') {
    const existing = fs.readdirSync(input.backup.path);
    if (existing.length && (!input.recoveryProgramReady || existing.length !== 1 || existing[0] !== 'maintenance-recovery.mjs')) {
      throw new Error('CDS 维护恢复点并非原准备状态，已停止复制。');
    }
    const names = ['backend', 'web', 'previousWeb', 'dependencies', 'webDependencies'] as const;
    for (const copy of covered) {
      if (!copy.existed) continue;
      const start = performance.now();
      copyDirectory(copy, copy.nextPath);
      copiesMs[names[copies.indexOf(copy)]] = Math.round(performance.now() - start);
    }
    if (input.preserveSourceProgram) {
      await preserveRecoveryProgram(input);
    }
  } else if (input.action === 'dependencies') {
    // 同一恢复点内补存依赖。先写临时名再改名，序号目录出现就代表完整副本。
    for (const copy of copies.filter(copy => copy.dependency)) {
      if (fs.existsSync(copy.nextPath) || fs.existsSync(`${copy.nextPath}.partial`) || fs.existsSync(copy.currentPath) !== copy.existed) {
        throw new Error('CDS 依赖目录已变化或已保存过，已停止补存。');
      }
      if (!copy.existed) continue;
      copyDirectory(copy, `${copy.nextPath}.partial`);
      fs.renameSync(`${copy.nextPath}.partial`, copy.nextPath);
    }
  } else if (input.action === 'restore') {
    markRetentionDisposition(input.root, input.ownerId, 'restoring', input.existed!);
    replaceDirectoriesAtomically(covered.filter(copy => copy.existed));
    for (const copy of covered) if (!copy.existed) fs.rmSync(copy.currentPath, { recursive: true, force: true });
  } else {
    markRetentionDisposition(input.root, input.ownerId, 'discarding', input.existed!);
    fs.rmSync(input.backup.path, { recursive: true, force: true });
    forgetRetention(input.root, input.ownerId);
  }
  return { action: input.action, ownerId: input.ownerId, existed: copies.map(copy => copy.existed),
    ...(input.action === 'snapshot' ? { copiesMs } : {}),
    artifactsRestored: input.action === 'restore' };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const chunk of process.stdin) {
      const buffer = Buffer.from(chunk); bytes += buffer.length;
      if (bytes > 4096) throw new Error('Maintenance file input budget exceeded');
      chunks.push(buffer);
    }
    process.stdout.write(JSON.stringify(await maintainFiles(JSON.parse(Buffer.concat(chunks).toString('utf8')))));
  } catch {
    process.stderr.write('CDS 维护文件操作未完成，已保留可用恢复点，请核对维护状态。');
    process.exitCode = 1;
  }
}
