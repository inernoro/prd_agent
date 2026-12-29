import { readFile, statfs } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import type { OpsSignals } from '../shared/ops-history.js';

const round = (v:number) => Math.round(v * 100) / 100;
const mib = 1024 ** 2;

// Count only scheduled transfers, never keep project, path, or credentials.
let backupTransfers = 0;
export function beginOffsiteBackup(): () => void {
  backupTransfers++;
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    backupTransfers--;
  };
}

export function pressure(text?: string): number | undefined {
  const m = text?.match(/^some\s+avg10=(\d+(?:\.\d+)?)\s/m);
  return m && Number(m[1]) <= 100 ? Number(m[1]) : undefined;
}

export function memorySignals(text: string): OpsSignals {
  const kb = (key:string) => Number(new RegExp('^'+key+':\\s+(\\d+)\\s+kB$', 'm').exec(text)?.[1]);
  const free = kb('MemAvailable'), total = kb('SwapTotal'), unused = kb('SwapFree');
  return {
    ...(Number.isFinite(free) ? {freeRam: round(free / 1024)} : {}),
    ...(total > 0 && unused <= total ? {swapUsed: round(100 * (1 - unused / total))} : {}),
  };
}

// The default route avoids double-counting bridges and both sides of veth pairs.
// Interface names are used only in memory to reset the rate after a route change.
export function netCounters(route: string, dev: string) {
  const defaults = route.trim().split('\n').map(row => row.trim().split(/\s+/))
    .filter(c => c[1] === '00000000' && c[7] === '00000000' && (parseInt(c[3],16) & 1))
    .sort((a,b) => Number(a[6]) - Number(b[6]));
  const name = defaults[0]?.[0];
  if (!name || name === 'lo') return;
  for (const line of dev.split('\n')) {
    const [nic, raw] = line.split(':');
    if (nic.trim() !== name || !raw) continue;
    const fields = raw.trim().split(/\s+/).map(Number);
    if ([fields[0], fields[8]].every(n => Number.isSafeInteger(n) && n>=0)) {
      return {name,rx:fields[0],tx:fields[8]};
    }
  }
}

interface Counters {
  at: number; cpu: number; reads?: number; writes?: number;
  net?: ReturnType<typeof netCounters>;
  done: number; errors: number; aborts: number;
}

export function intervalSignals(a: Counters | undefined, b: Counters): OpsSignals {
  if (!a || b.at <= a.at || b.at - a.at > 90_000) return {};
  const seconds = (b.at - a.at)/1000;
  const out: OpsSignals = {};
  const rate = (old:number|undefined, value:number|undefined, divisor=1) =>
    old != null && value != null && Number.isSafeInteger(value) && Number.isSafeInteger(old)
      && value >= old && old >= 0 ? round((value-old)/seconds/divisor) : null;
  out.processCpu = rate(a.cpu,b.cpu,10_000); // 1 CPU-second in 1 second = 100%.
  out.readRate = rate(a.reads,b.reads);
  out.writeRate = rate(a.writes,b.writes);
  if (a.net && b.net && a.net.name === b.net.name) {
    out.rxRate = rate(a.net.rx,b.net.rx);
    out.txRate = rate(a.net.tx,b.net.tx);
  }
  out.requestRate = rate(a.done,b.done);
  out.serverErrors = rate(a.errors,b.errors,1/60);
  out.aborts = rate(a.aborts,b.aborts,1/60);
  return out;
}

/** Updated at the existing HTTP log hooks. No URLs, actors, payloads or per-request history. */
export class ControlTraffic {
  requests = 0;
  streams = 0;
  done = 0;
  errors = 0;
  aborts = 0;
  open(stream:boolean) {
    if (stream) this.streams++;
    else this.requests++;
  }
  close(stream:boolean, status?:number) {
    if (stream) { this.streams--; return; }
    this.requests--;
    if (status == null) this.aborts++;
    else {
      this.done++;
      if (status >= 500) this.errors++;
    }
  }
}

/** One background sampler per controller. Never performs Docker or shell work.
 * A slow mount skips its own measurement and cannot accumulate overlapping reads. */
export class SignalSampler {
  private previous?: Counters;
  private busy = new Set<string>();
  constructor(private readonly volume:string, private readonly traffic:ControlTraffic) {}

  private async read<T>(name:string, run:()=>Promise<T>):Promise<T|undefined> {
    if (this.busy.has(name)) return;
    this.busy.add(name);
    let timer: NodeJS.Timeout | undefined;
    try {
      const work = Promise.resolve().then(run).finally(() => this.busy.delete(name));
      return await Promise.race([work, new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), 750);
        timer.unref();
      })]);
    } catch { return; }
    finally { clearTimeout(timer); }
  }

  async sample():Promise<OpsSignals> {
    const file = (path:string) => process.platform === 'linux'
      ? this.read(path, () => readFile('/proc/'+path,'utf8')) : undefined;
    const [cpu,io,ram,mem,proc,route,dev,fs] = await Promise.all([
      file('pressure/cpu'),file('pressure/io'),file('pressure/memory'),file('meminfo'),
      file('self/io'),file('net/route'),file('net/dev'),this.read('volume', () => statfs(this.volume)),
    ]);
    const usage=process.cpuUsage(), memory=process.memoryUsage(), t=this.traffic;
    const counters: Counters = {
      at:performance.now(),cpu:usage.user+usage.system,
      reads:Number(proc?.match(/^read_bytes:\s+(\d+)$/m)?.[1]),
      writes:Number(proc?.match(/^write_bytes:\s+(\d+)$/m)?.[1]),
      net:route && dev ? netCounters(route,dev) : undefined,done:t.done,errors:t.errors,aborts:t.aborts,
    };
    const out:OpsSignals = { ...memorySignals(mem || ''), ...intervalSignals(this.previous,counters),
      rss:round(memory.rss/mib), heap:round(memory.heapUsed/mib),
      buffers:round(memory.arrayBuffers/mib), backupTransfers, requests:t.requests, streams:t.streams };
    this.previous=counters;
    for (const [key,raw] of [['cpuPressure',cpu],['ioPressure',io],['memoryPressure',ram]] as const) {
      const value = pressure(raw);
      if (value != null) out[key]=value;
    }
    if (fs && fs.blocks>0 && fs.bsize>0 && fs.bavail>=0 && fs.bavail<=fs.blocks) {
      out.diskUsed = round(100 * (1 - fs.bavail / fs.blocks));
      out.diskFree = round(fs.bavail * fs.bsize / mib);
    }
    return out;
  }
}
