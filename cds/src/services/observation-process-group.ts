import { readdir, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { execFile } from 'node:child_process';

const PROC_BATCH = 32;

/** 只读取 PID/进程组/状态，不读取命令、环境或共享容器。 */
async function runnableMembers(group: number, exclude?: number): Promise<number[]> {
  if (process.platform === 'linux') {
    // 整组退出后由内核确认组已不存在，不必为每个并行关停的槽位重扫一次 /proc。
    // 信号 0 不发送信号。存活、权限不足、僵尸或结果不明时仍逐个核对。
    if (exclude === undefined) {
      try { process.kill(-group, 0); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return [];
      }
    }
    const entries = (await readdir('/proc')).filter(name => /^\d+$/.test(name));
    const found: number[] = [];
    // 仅私有执行进程清理本组时，分片直读内核的小 stat，避免每条命令排入数千次
    // 线程池工作。控制面与监督进程回收其他组时仍用有界异步读取。
    const ownActor = exclude === process.pid;
    const inspect = async (name: string) => {
      const pid = Number(name);
      if (pid === exclude) return;
      try {
        const path = `/proc/${name}/stat`;
        const stat = ownActor ? readFileSync(path, 'utf8') : await readFile(path, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/, 3);
        if (Number(fields[2]) === group && fields[0] !== 'Z') found.push(pid);
      } catch (error) {
        if (!['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code || '')) throw error;
      }
    };
    for (let index = 0; index < entries.length; index += PROC_BATCH) {
      if (ownActor && index) await yieldToIO();
      await Promise.all(entries.slice(index, index + PROC_BATCH).map(inspect));
    }
    return found;
  }
  if (process.platform !== 'darwin') throw new Error('Observation process groups require Linux or macOS');
  let probePid: number | undefined;
  const stdout = await new Promise<string>((resolve, reject) => {
    // Darwin原生按PGID选择；每个查询结束都枚举全机，会在默认并行下放大扫描与输出。
    const probe = execFile('ps', ['-g', String(group), '-o', 'pid=,pgid=,stat='],
      { timeout: 2000, maxBuffer: 4 * 1024 * 1024 }, (error, output, stderr) => {
        // 空组返回1且无输出；权限/信号/部分输出错误仍不得冒充已清理。
        if (!error || (error.code === 1 && !output.trim() && !stderr.trim())) resolve(output);
        else reject(error);
      });
    probePid = probe.pid;
  });
  return stdout.split('\n').flatMap(line => {
    const [pid, pgid, state] = line.trim().split(/\s+/);
    return Number(pgid) === group && Number(pid) !== exclude && Number(pid) !== probePid && !state?.startsWith('Z') ? [Number(pid)] : [];
  });
}

/** group 必须来自本次 detached actor 的真实 PID；根进程存活时排除它可清理已结束查询的后代。 */
export async function cleanObservationGroup(group: number, exclude?: number): Promise<void> {
  if (!Number.isSafeInteger(group) || group <= 1 || (exclude !== undefined && exclude !== group)) throw new Error('Invalid observation process group');
  const end = performance.now() + 2000;
  do {
    const members = await runnableMembers(group, exclude);
    if (!members.length) return;
    if (exclude === undefined) {
      try { process.kill(-group, 'SIGKILL'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    } else {
      for (const pid of members) {
        try { process.kill(pid, 'SIGKILL'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      }
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  } while (performance.now() < end);
  throw new Error('Observation process group cleanup unconfirmed');
}

/** 故障时找回尚未登记的启动进程。随机归属标记是独立 argv 字段，绝不按命令片段匹配。 */
export async function findObservationOwners(owner: string): Promise<Array<{ pid: number; group: number }>> {
  if (!/^cds-observation-[a-f0-9]{32}$/.test(owner)) throw new Error('Invalid observation process owner');
  if (process.platform === 'linux') {
    const found: Array<{ pid: number; group: number }> = [];
    const entries = (await readdir('/proc')).filter(name => /^\d+$/.test(name));
    const inspect = async (name: string) => {
      try {
        // Linux 僵尸的 cmdline 一定为空。大量未收走的子进程会把两轮归属
        // 核对变成数万次异步空读取。只分片直读内核的小 stat，活进程的
        // 命令行仍异步读取。命中独立归属字段后再取一次当前进程组。
        const status = readFileSync(`/proc/${name}/stat`, 'utf8');
        const end = status.lastIndexOf(')');
        if (end >= 0 && status[end + 2] === 'Z') return;
        if (!(await readFile(`/proc/${name}/cmdline`, 'utf8')).split('\0').includes(owner)) return;
        const stat = await readFile(`/proc/${name}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/);
        found.push({ pid: Number(name), group: Number(fields[2]) });
      } catch (error) {
        if (!['ENOENT', 'ESRCH', 'EACCES'].includes((error as NodeJS.ErrnoException).code || '')) throw error;
      }
    };
    for (let index = 0; index < entries.length; index += PROC_BATCH) {
      if (index) await yieldToIO();
      await Promise.all(entries.slice(index, index + PROC_BATCH).map(inspect));
    }
    return found;
  }
  // 原生筛选完整argv标记，JS只接收候选PID；两步共用原2秒读取预算。
  const deadline = performance.now() + 2000;
  const query = (command: string, args: string[]): Promise<string> => new Promise((resolve, reject) => {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) { reject(new Error('Observation owner discovery deadline')); return; }
    execFile(command, args, { timeout: remaining, maxBuffer: 4 * 1024 * 1024 }, (error, output, stderr) => {
      if (!error || (error.code === 1 && !output.trim() && !stderr.trim())) resolve(output);
      else reject(error);
    });
  });
  const candidates = (await query('pgrep', ['-f', `(^|[[:space:]])${owner}([[:space:]]|$)`]))
    .trim().split(/\s+/).filter(Boolean);
  if (!candidates.length) return [];
  if (candidates.some(pid => !/^\d+$/.test(pid) || !Number.isSafeInteger(Number(pid)) || Number(pid) <= 1)) {
    throw new Error('Invalid observation owner candidate');
  }
  // 仍二次核验真实PID、组及独立argv，不以正则命中直接认领或杀进程。
  const stdout = await query('ps', ['-p', candidates.join(','), '-o', 'pid=,pgid=,args=']);
  return stdout.split('\n').flatMap(line => {
    const fields = line.trim().split(/\s+/);
    return fields.slice(2).includes(owner) ? [{ pid: Number(fields[0]), group: Number(fields[1]) }] : [];
  });
}
