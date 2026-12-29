/**
 * A planned restart still has one master and one writer. An isolated Linux
 * helper holds copies of the existing TCP listeners, never accept()s on
 * them, and returns each once via SCM_RIGHTS. The kernel backlog, not a reverse
 * proxy, holds new connections. No HTTP parsing, replay, or cached health.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type { Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

let dashboard: Server | undefined;
let preview: Server | undefined;
// server.close() stops accepting new sockets. It does not keep process.exit()
// from cutting through an already accepted response. Track only live responses,
// including those waiting on authentication. No request/body copies or timers.
const responses = new WeakMap<Server, Set<ServerResponse>>();
export function registerDashboard(server: Server): void {
  dashboard = server;
  track(server);
}

export function registerPreview(server: Server): void {
  preview = server;
  track(server);
}

function track(server: Server): void {
  if (responses.has(server)) return;
  const active = new Set<ServerResponse>();
  responses.set(server, active);
  function finished(this: ServerResponse) { active.delete(this); }
  server.prependListener('request', (_req, res) => {
    active.add(res);
    res.once('close', finished);
  });
  server.once('close', () => {
    if (dashboard === server) dashboard = undefined;
    if (preview === server) preview = undefined;
  });
}

// Node has no public API for receiving an inherited listener from an unrelated
// process. Keep the libuv adapter here. No changes to the normal listen path.
interface Listener {
  getsockname(addr: Partial<AddressInfo>): number;
  close(): void;
}
// ctime is sampled before connecting, while the helper still owns its socket.
// A clock is associated only with a successfully validated listener.
const parked = new WeakMap<Listener, number>();
export function dashboardParkedAt(handle: Listener): number | undefined {
  return parked.get(handle);
}
interface Receiver {
  pendingHandle?: Listener;
  onread(buffer?: ArrayBuffer): void;
  connect(req: { oncomplete(status: number): void }, socket: string): number;
  readStart(): number;
  close(): void;
}
function bindings() {
  const api = (process as unknown as { binding(name: string): {
    Pipe: new (mode: number) => Receiver;
    PipeConnectWrap: new () => { oncomplete(status: number): void };
    constants: { IPC: number };
  }}).binding('pipe_wrap');
  if (api.constants.IPC === 2 && api.Pipe && api.PipeConnectWrap) return api;
}

function endpoint(cdsDir: string, create: boolean, channel: 'dashboard' | 'preview' = 'dashboard') {
  if (process.platform !== 'linux' || process.ppid <= 1 || process.env.CDS_LISTENER_HANDOFF === '0') return;
  const dir = path.join(cdsDir, '.cds', 'listener');
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) return;
  const file = path.join(dir, process.ppid + (channel === 'preview' ? '.prev' : '.sock'));
  if (Buffer.byteLength(file) < 108) return file;
}

// No inherited application credentials. Only the successor of the same
// supervisor, running as the same user in the same CDS directory, can claim it.
// The old process might already have exited by the time Python gets scheduled.
const hold = String.raw`
import os, socket, struct, sys, signal, select
endpoint, parent, old, preview = sys.argv[1:]
def expire(*args): raise SystemExit(1)
signal.signal(signal.SIGALRM, expire)
signal.alarm(45)
os.umask(0o077)
tcp = socket.socket(fileno=3)
if not tcp.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN):
    sys.exit(1)
# Keep the original .sock for older binaries. A new process asks for .prev
# first. Claiming the dashboard relinquishes any unclaimed preview listener
# before a legacy process tries to bind the worker port.
listeners = {}
def add(name, connection):
    listener = socket.socket(socket.AF_UNIX)
    listener.bind(name)
    listeners[listener] = (name,connection)
    listener.listen(1)
def release(listener):
    name,connection = listeners.pop(listener)
    connection.close()
    listener.close()
    try: os.unlink(name)
    except FileNotFoundError: pass
try:
    add(endpoint,tcp)
    if preview:
        worker = socket.socket(fileno=4)
        try:
            if worker.getsockopt(socket.SOL_SOCKET,socket.SO_ACCEPTCONN):
                add(preview,worker)
        except OSError:
            # A stale preview socket must not displace a valid dashboard.
            for listener,(name,_) in list(listeners.items()):
                if name == preview: release(listener)
            worker.close()
    try: print('P' if len(listeners)==2 else 'D',flush=True)
    except BrokenPipeError: pass
    while listeners:
        for listener in select.select(list(listeners),[],[])[0]:
            if listener not in listeners: continue
            peer,_ = listener.accept()
            with peer:
                pid,uid,_ = struct.unpack('3i', peer.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))
                if uid != os.getuid() or str(pid) == old: continue
                try:
                    base = '/proc/%d/' % pid
                    if not os.path.samefile(base+'cwd','.'): continue
                    with open(base+'stat') as f:
                        if f.read().rsplit(') ',1)[1].split()[1] != parent: continue
                    name,connection = listeners[listener]
                    if name == endpoint:
                        for spare in list(listeners):
                            if spare != listener: release(spare)
                    peer.sendmsg([b'L'],[(socket.SOL_SOCKET,socket.SCM_RIGHTS,struct.pack('i',connection.fileno()))])
                    release(listener)  # close our TCP reference before the claimant sees EOF
                except OSError:
                    continue
finally:
    for listener in list(listeners): release(listener)
`;

type FinishHandoff = ((exit: () => void, remainingMs?: number) => void) & { listening: Promise<void> };

/**
 * The last flush has already succeeded. Its unused deadline is a fallback,
 * not a mandatory sleep. Only drain early after the holder has confirmed
 * ownership, the caller's final response finished and recovery was sealed.
 */
export function scheduleDashboardExit(handoff: FinishHandoff, deadline: number,
  response: ServerResponse, exit: () => void): () => void {
  let started = false;
  let listening = false;
  let completed = response.writableFinished;
  let retained = false;
  const drain = () => {
    if (started) return;
    started = true;
    clearTimeout(timer);
    response.off('finish', finish);
    handoff(exit, Math.max(0, deadline - Date.now()));
  };
  const check = () => {
    // Let other finish listeners (including request accounting) run before exit.
    if (!started && listening && completed && retained) setImmediate(drain);
  };
  const finish = () => { completed = true; check(); };
  const timer = setTimeout(drain, Math.max(0, deadline - Date.now()));
  if (!completed) response.once('finish', finish);
  void handoff.listening.then(() => { listening = true; check(); });
  return () => { retained = true; check(); };
}

function finishResponses(servers: Server[], exit: () => void, remainingMs = 0): void {
  // Early draining must not shorten the response window for in-flight requests.
  const graceMs = 1500 + Math.min(1000, remainingMs);
  const started = performance.now();
  const active = servers.map(server => responses.get(server));
  const check = () => {
    const elapsed = Math.round(performance.now() - started);
    let waiting = 0;
    for (const pending of active) for (const res of pending ?? []) {
      if (res.destroyed || res.writableFinished) continue;
      // writeHead(status, headers) may send Content-Length without putting
      // it in getHeader(). Only actual chunked streams can be skipped. An
      // unidentified stream retains its original time up to the deadline.
      if (res.headersSent && !res.writableEnded && res.chunkedEncoding && !res.hasHeader('content-length')) {
        const mime = String(res.getHeader('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
        if (mime === 'text/event-stream' || elapsed >= remainingMs) continue;
      }
      waiting++;
    }
    if (!waiting || elapsed >= graceMs) {
      if (elapsed || waiting) console.log(`[handoff] response drain waitedMs=${elapsed} remaining=${waiting}`);
      exit();
      return;
    }
    setTimeout(check, Math.min(20, graceMs - elapsed));
  };
  check();
}

/** Invoke only after the restart permit, never on drain, failed flush or rollback. */
export function parkDashboard(cdsDir: string, server = dashboard): FinishHandoff | undefined {
  try {
    if (!server?.listening || !fs.existsSync(path.join(cdsDir,'dist/services/dashboard-handoff.js'))) return;
    const file = endpoint(cdsDir, true);
    const descriptor = (s?: Server) => (s as { _handle?: { fd?: number } } | undefined)?._handle?.fd;
    const fd = descriptor(server);
    if (!file || fd == null || fd < 3 || !bindings()) return;
    const worker = server === dashboard && preview?.listening && preview !== server ? preview : undefined;
    const workerFd = descriptor(worker);
    const dual = workerFd != null && workerFd >= 3 && workerFd !== fd;
    const workerPath = dual ? endpoint(cdsDir, false, 'preview') : undefined;
    const holder = spawn('python3', ['-I','-S','-c',hold,file,String(process.ppid),String(process.pid),workerPath ?? ''], {
      cwd: cdsDir, detached: true, env: { PATH: process.env.PATH || '/usr/bin:/bin' },
      stdio: ['ignore','pipe','ignore',fd,...(workerPath && dual ? [workerFd] : [])],
    });
    holder.once('error', () => console.warn('[handoff] 监听交接不可用，按常规重启'));
    const listening = new Promise<void>(resolve => {
      holder.stdout?.once('data', chunk => {
        if (worker?.listening && chunk.toString().startsWith('P')) worker.close();
        if (server.listening) server.close();
        resolve();
      });
    });
    holder.unref();
    // The old exit timer can run before Python prints ready if the final
    // checkpoint used its entire budget. The child already inherited fd 3.
    if (holder.pid) return Object.assign(
      (exit: () => void, remainingMs?: number) => finishResponses(worker ? [server, worker] : [server], exit, remainingMs),
      { listening },
    );
  } catch { console.warn('[handoff] 监听交接不可用，按常规重启'); }
}

export function takeDashboard(cdsDir: string, host: string, port: number): Promise<Listener | undefined> {
  return takeListener(cdsDir, host, port, 'dashboard');
}

export function takePreview(cdsDir: string, host: string, port: number): Promise<Listener | undefined> {
  return takeListener(cdsDir, host, port, 'preview');
}

async function takeListener(cdsDir: string, host: string, port: number, channel: 'dashboard' | 'preview'): Promise<Listener | undefined> {
  try {
    const file = endpoint(cdsDir, false, channel);
    if (!file) return;
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) return;
    const api = bindings();
    if (!api) return;
    const pipe = new api.Pipe(api.constants.IPC);
    return await new Promise<Listener | undefined>((resolve) => {
      const request = new api.PipeConnectWrap();
      let finished = false;
      const finish = (handle?: Listener) => {
        if (finished) { handle?.close(); return; }
        finished = true;
        clearTimeout(timer);
        pipe.close();
        resolve(handle);
      };
      const timer = setTimeout(finish, 1200);
      request.oncomplete = (status) => {
        if (finished) return;
        if (status !== 0) { finish(); return; }
        pipe.onread = () => {
          const handle = pipe.pendingHandle;
          pipe.pendingHandle = undefined;
          const address: Partial<AddressInfo> = {};
          if (handle?.getsockname?.(address) === 0 && address.address === host && address.port === port) {
            parked.set(handle, stat.ctimeMs);
            finish(handle);
          } else if (handle) {
            // An incompatible bind needs the port back. The sender can be
            // descheduled immediately after sendmsg while it still owns fd 3.
            // Close our copy now and wait for peer EOF (same bounded timer).
            handle.close();
            pipe.onread = () => finish();
          } else {
            finish();
          }
        };
        if (pipe.readStart() !== 0) finish();
      };
      if (pipe.connect(request, file) !== 0) finish();
    });
  } catch { console.warn('[handoff] 监听接管不可用，按常规监听'); }
}
