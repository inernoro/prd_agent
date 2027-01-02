import { CACHE_CATALOG } from './cache-catalog.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { computeCdsInstanceId } from './orphan-container-reaper.js';
import { stableStorageVolumeName, storageOwnerLabels } from './deployment-storage-plan.js';
import { legacySource, fingerprint, importBinding, loadReceipt, receiptDir, receiptFile, type ImportOwner, type ImportReceipt } from './legacy-data.js';

function requireFact(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
function directory(dir: string) {
  const stat = fs.lstatSync(dir);
  requireFact(stat.isDirectory() && fs.realpathSync(dir) === dir, '目录缺失或含链接，请核对物理路径');
  return stat;
}

// No archive extraction, overwrite, symlink traversal or special files. Include ownership and mode in readback.
export function scanData(root: string, destination?: string) {
  const base = directory(root);
  const digest = createHash('sha256'), generation = createHash('sha256');
  let files = 0, bytes = 0;
  const buffer = Buffer.alloc(128 * 1024);
  function visit(relative: string) {
    const from = path.join(root, relative), to = destination && path.join(destination, relative);
    const s = fs.lstatSync(from, { bigint: true });
    const mode = Number(s.mode & 0o777n);
    requireFact(s.dev === BigInt(base.dev) && (s.isDirectory() || (s.isFile() && s.nlink === 1n))
      && !(s.mode & 0o7000n), '存在挂载点、链接、特殊文件或特殊权限，请人工核对');
    generation.update([s.dev, s.ino, s.ctimeNs, s.mtimeNs].join(':') + '\n');
    digest.update(JSON.stringify([relative, s.isDirectory(), mode, Number(s.uid), Number(s.gid), s.isFile() ? Number(s.size) : 0]));
    if (s.isDirectory()) {
      if (to && relative) fs.mkdirSync(to, { mode: 0o700 });
      requireFact(fs.realpathSync(from) === from, '源目录已替换');
      for (const name of fs.readdirSync(from).sort()) {
        requireFact(!name.includes('\uFFFD'), '文件名不能无损读取');
        visit(path.join(relative, name));
      }
    } else {
      const fd = fs.openSync(from, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        requireFact(fs.fstatSync(fd, { bigint:true }).ino === s.ino, '文件已替换，请停止写入后重试');
        const out = to ? fs.openSync(to, 'wx', 0o600) : undefined;
        try {
          let n;
          while ((n = fs.readSync(fd, buffer))) {
            digest.update(buffer.subarray(0, n));
            bytes += n;
            if (out !== undefined) requireFact(fs.writeSync(out, buffer, 0, n) === n, '写入不完整，保留源目录');
          }
          if (out !== undefined) fs.fsyncSync(out);
        } finally { if (out !== undefined) fs.closeSync(out); }
      } finally { fs.closeSync(fd); }
      files++;
    }
    if (to) {
      const made = fs.lstatSync(to);
      requireFact(fs.realpathSync(to) === to && made.isDirectory() === s.isDirectory(), '目标发生变化');
      if (made.uid !== Number(s.uid) || made.gid !== Number(s.gid)) fs.chownSync(to, Number(s.uid), Number(s.gid));
      fs.chmodSync(to, mode);
      fs.utimesSync(to, s.atime, s.mtime);
    }
    const end = fs.lstatSync(from, { bigint: true });
    requireFact(end.ino === s.ino && end.ctimeNs === s.ctimeNs, '内容有并发变化，请停止写入后重试');
  }
  visit('');
  requireFact(files > 0 && bytes > 0, '未发现历史数据，拒绝以空目录迁移');
  return { digest: digest.digest('hex'), generation: generation.digest('hex'), files, bytes };
}

type Physical = { id: string; status: string; labels: Record<string,string>;
  mounts: Array<{ Type: string; Source: string; Destination: string; RW: boolean; Name?: string }> };
export function checkConsumers(all: Physical[], o: ImportOwner, instance: string, source: string, target: string,
  offline: boolean, volume?: string, published = false) {
  const owners: string[] = [];
  for (const c of all) for (const m of c.mounts) {
    if (volume && m.Name === volume) {
      requireFact(!offline && published && m.Destination === target && c.labels?.['cds.managed'] === 'true' && c.labels['cds.type'] === 'app' && c.labels['cds.project.id'] === o.projectId
        && c.labels['cds.instance'] === instance && c.labels['cds.profile.id'] === o.serviceId
        && (!o.branchId || o.branchId === c.labels['cds.branch.id']), '新卷仍有关联容器，请先核对并退役消费者');
      continue;
    }
    if (m.Type !== 'bind') continue;
    const src = path.resolve(m.Source);
    if (src !== source && !src.startsWith(source + '/') && !source.startsWith(src + '/') && src !== '/') continue;
    const l = c.labels;
    requireFact(src === source && m.Destination === target && m.RW && l?.['cds.managed'] === 'true'
      && l['cds.type'] === 'app' && l['cds.instance'] === instance && l['cds.project.id'] === o.projectId
      && l['cds.profile.id'] === o.serviceId && l['cds.branch.id'] && (!o.branchId || l['cds.branch.id'] === o.branchId),
    '目录存在跨项目、跨服务、跨分支或重叠挂载，请核查消费者与共享范围');
    requireFact(!offline || c.status === 'exited', '请先停止所有旧目录消费者并冻结写入');
    owners.push(c.id);
  }
  requireFact(owners.length || published, '找不到可证明目录归属的旧容器，请保留停机容器');
  return owners.sort();
}

const docker = (...args: string[]) => execFileSync('docker', ['--host','unix:///var/run/docker.sock', ...args],
  { encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore','pipe','pipe'] }).trim();
function inventory(): Physical[] {
  const ids = docker('ps', '-aq', '--no-trunc').split('\n').filter(Boolean);
  const all: Physical[] = [];
  while (ids.length) {
    const batch = ids.splice(0, 64);
    const lines = docker('container','inspect','--format','[{{json .Id}},{{json .State.Status}},{{json .Config.Labels}},{{json .Mounts}}]', ...batch).split('\n');
    requireFact(lines.length === batch.length, '容器盘点不完整');
    for (const [index, line] of lines.entries()) {
      const [id,status,labels,mounts] = JSON.parse(line);
      requireFact(id === batch[index], '容器盘点发生变化');
      all.push({id,status,labels,mounts:mounts ?? []});
    }
  }
  return all;
}

export function importLegacyData(action: string, owner: ImportOwner, repo: string, source: string, target: string, token?: string, runtimeRepo = repo) {
  requireFact(process.getuid?.() === 0 && process.platform === 'linux', '请由 Linux 宿主机管理员在维护窗口执行');
  requireFact(['plan','apply','verify','rollback'].includes(action) &&
    Object.values(owner).every(k => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(k)) &&
    /^\/[\w./-]+$/.test(target) && path.resolve(target) === target, '请核对动作、归属和容器路径');
  directory(repo);
  // The runtime path is opaque label input, not a path the host may access.
  requireFact(path.isAbsolute(runtimeRepo) && !/[\r\n\0]/.test(runtimeRepo), '请核对运行实例的仓库根标识');
  requireFact(legacySource(repo, source), '只接受平台缓存根下独立的旧业务目录');
  requireFact(!CACHE_CATALOG.some(c => c.hostSubdir === path.basename(source) || c.containerPath === target),
    '构建缓存不可作为持久数据导入，请核对目录用途');
  const lock = path.join(receiptDir, '.lock');
  fs.mkdirSync(receiptDir, { recursive:true, mode: 0o755 });
  const file = receiptFile(owner, target);
  for (const dir of ['/var','/var/lib',receiptDir]) {
    const stat = directory(dir);
    requireFact(stat.uid === 0 && !(stat.mode & 0o022), '请检查凭据目录权限');
  }
  fs.mkdirSync(lock);
  try {
    const row = loadReceipt(owner, target);
    for (const item of fs.readdirSync(receiptDir).filter(k => k.endsWith('.json'))) {
      const other = path.join(receiptDir, item);
      if (other === file) continue;
      const claim = JSON.parse(fs.readFileSync(other, 'utf8')) as ImportReceipt;
      const o = claim.owner;
      requireFact(claim.source !== source && !(o.instanceId === owner.instanceId && o.projectId === owner.projectId
        && o.serviceId === owner.serviceId && claim.target === target && (!o.branchId || !owner.branchId)),
        '源目录已被认领或项目共享与分支独占冲突，请先核查原记录');
    }
    requireFact(!row || row.source === source, '该目标已有其他迁移记录');
    const info = () => JSON.parse(docker('info','--format','[{{json .ID}},{{json .DockerRootDir}}]'));
    const [daemonId, root] = info();
    requireFact(daemonId && root && (!row || daemonId === row.daemonId), 'Docker 实例不一致');
    const nonce = row?.birthNonce || randomBytes(24).toString('hex');
    const binding = importBinding(owner, nonce);
    const name = stableStorageVolumeName(binding);
    const labels = { ...storageOwnerLabels(binding), 'cds.storage.birth': nonce };
    const mountpoint = path.join(root, 'volumes', name, '_data');
    const inspect = () => {
      const [v] = JSON.parse(docker('volume', 'inspect', name));
      requireFact(info()[0] === daemonId && v.Name === name && v.Driver === 'local' && !Object.keys(v.Options || {}).length
        && v.Mountpoint === mountpoint && Number.isFinite(Date.parse(v.CreatedAt))
        && Object.entries(labels).every(([k,val]) => v.Labels?.[k] === val)
        && (!row || row.createdAt === v.CreatedAt && row.name === name && row.mountpoint === mountpoint), '卷身份不一致，请核对原始凭据');
      directory(mountpoint);
      return v.CreatedAt as string;
    };
    const fence = () => {
      const owners = checkConsumers(inventory(), owner, computeCdsInstanceId(runtimeRepo), source, target, action === 'apply' && !row || action === 'rollback', name, !!row);
      requireFact(!fs.readFileSync('/proc/self/mountinfo','utf8').split('\n').some(line => {
        const m = line.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_,digits) => String.fromCharCode(parseInt(digits,8)));
        return m === source || m?.startsWith(source + '/') || m === mountpoint || m?.startsWith(mountpoint + '/');
      }), '数据目录存在嵌套挂载');
      return fingerprint(owners);
    };
    const consumers = fence();
    const original = scanData(source);
    const confirmation = fingerprint([owner, repo, runtimeRepo, source, target, daemonId, original, consumers]);
    const evidence = { ...original, confirmation, scope: binding.scope, volume: name };
    if (action === 'plan') return { ...evidence, volume: row?.name, active: !!row };
    if (row) {
      inspect();
      const copy = scanData(mountpoint);
      const unchanged = copy.digest === original.digest && original.digest === row.digest;
      if (action !== 'rollback') return { ...evidence, active: true, unchanged, volumeDigest: copy.digest };
      requireFact(unchanged && token === confirmation, '数据有变化或确认码不符，请先核对增量并保留两份数据');
      requireFact(fence() === consumers, '消费者已变化，请重新预检'); inspect();
      requireFact(scanData(source).generation === original.generation && scanData(mountpoint).generation === copy.generation, '数据仍在变化');
      fs.renameSync(file, file + '.' + nonce + '.retired');
      return { ...evidence, active: false };
    }
    requireFact(action === 'apply' && token === confirmation, '没有有效迁移记录，请重新预检并确认');
    requireFact(!docker('volume','ls','-q').split('\n').includes(name), '目标卷已存在，禁止覆盖');
    const created = docker('volume','create', ...Object.entries(labels).flatMap(([k,v]) => ['--label',k+'='+v]), name);
    requireFact(created === name, '卷创建结果未知');
    const createdAt = inspect();
    requireFact(!fs.readdirSync(mountpoint).length, '目标非空，禁止覆盖');
    fence();
    const copied = scanData(source, mountpoint);
    requireFact(copied.generation === original.generation && copied.digest === original.digest
      && scanData(mountpoint).digest === original.digest, '复制校验不符，原目录未切换');
    fence(); inspect();
    requireFact(scanData(source).generation === original.generation, '检测到并发写入，原目录未切换');
    const receipt: ImportReceipt = { owner, source, target, digest: original.digest, name, birthNonce: nonce, daemonId, mountpoint, createdAt };
    const tmp = file + '.' + nonce;
    fs.writeFileSync(tmp, JSON.stringify(receipt), { flag: 'wx', mode: 0o644, flush: true });
    requireFact(fence() === consumers, '消费者已变化，请重新预检');
    inspect();
    requireFact(scanData(mountpoint).digest === original.digest && scanData(source).generation === original.generation,
      '检测到并发写入，未发布迁移记录');
    fs.renameSync(tmp, file);
    return { ...evidence, active: true, unchanged: true };
  } finally { fs.rmdirSync(lock); }
}
