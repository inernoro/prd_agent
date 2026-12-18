/**
 * A planned restart still has one master and one writer. An isolated Linux
 * helper holds a duplicate of the existing TCP listener, never accept()s on
 * it, and returns it once via SCM_RIGHTS. The kernel backlog, not a reverse
 * proxy, holds new connections. No HTTP parsing, replay, or cached health.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type { Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

let dashboard: Server | undefined;
// server.close() stops accepting new sockets. It does not keep process.exit()
// from cutting through an already accepted response. Track only live responses,
// including those waiting on authentication. No request/body copies or timers.
const responses = new WeakMap<Server, Set<ServerResponse>>();
const statusFeeds = new WeakSet<ServerResponse>();
export function registerDashboard(server: Server): void {
  dashboard = server;
  if (responses.has(server)) return;
  const active = new Set<ServerResponse>();
  responses.set(server, active);
  function finished(this: ServerResponse) { active.delete(this); }
  server.prependListener('request', (req, res) => {
    // Capture the original URL before Express strips the /api router prefix.
    if (req.method === 'GET' && /^\/api\/(?:branches\/stream|activity-stream)(?:\?|$)/.test(req.url ?? '')) {
      statusFeeds.add(res);
    }
    active.add(res);
    res.once('close', finished);
  });
  server.once('close', () => { if (dashboard === server) dashboard = undefined; });
}

/** Only called on committed shutdown. Never splice an interrupted business response or infer health. */
export function endDashboardFeeds(server = dashboard): void {
  if (!server) return;
  for (const res of responses.get(server) ?? []) {
    if (!statusFeeds.has(res) || res.destroyed || res.writableEnded || !res.headersSent || res.statusCode !== 200
        || res.hasHeader('content-length')) continue;
    const mime = String(res.getHeader('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
    if (mime !== 'text/event-stream') continue;
    // A normal HTTP EOF lets the forwarder finish the current stream. The next connection
    // authenticates again and fetches a new snapshot. A real socket reset still reaches the log.
    try { res.end('event: cds.transport\ndata: {"state":"reconnecting"}\n\n'); }
    catch { res.destroy(); }
  }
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

function endpoint(cdsDir: string, create: boolean) {
  if (process.platform !== 'linux' || process.ppid <= 1 || process.env.CDS_LISTENER_HANDOFF === '0') return;
  const dir = path.join(cdsDir, '.cds', 'listener');
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) return;
  const file = path.join(dir, process.ppid + '.sock');
  if (Buffer.byteLength(file) < 108) return file;
}

// No inherited application credentials. Only the successor of the same
// supervisor, running as the same user in the same CDS directory, can claim it.
// The old process might already have exited by the time Python gets scheduled.
const hold = String.raw`
import os, socket, struct, sys, signal
endpoint, parent, old = sys.argv[1:]
def expire(*args): raise SystemExit(1)
signal.signal(signal.SIGALRM, expire)
signal.alarm(45)
os.umask(0o077)
tcp = socket.socket(fileno=3)
if not tcp.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN):
    sys.exit(1)
with socket.socket(socket.AF_UNIX) as listener:
    listener.bind(endpoint)
    try:
        listener.listen(1)
        try: print('ready',flush=True)
        except BrokenPipeError: pass
        while True:
            peer,_ = listener.accept()
            with peer:
                pid,uid,_ = struct.unpack('3i', peer.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))
                if uid != os.getuid() or str(pid) == old: continue
                try:
                    base = '/proc/%d/' % pid
                    if not os.path.samefile(base+'cwd','.'): continue
                    with open(base+'stat') as f:
                        if f.read().rsplit(') ',1)[1].split()[1] != parent: continue
                    peer.sendmsg([b'L'],[(socket.SOL_SOCKET,socket.SCM_RIGHTS,struct.pack('i',3))])
                    tcp.close()  # peer EOF must follow release of the helper's copy
                    break
                except OSError:
                    continue
    finally:
        os.unlink(endpoint)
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

function finishResponses(server: Server, exit: () => void, remainingMs = 0): void {
  // Early draining must not shorten the response window for in-flight requests.
  const graceMs = 1500 + Math.min(1000, remainingMs);
  const started = performance.now();
  const active = responses.get(server);
  const check = () => {
    const elapsed = Math.round(performance.now() - started);
    endDashboardFeeds(server);
    let waiting = 0;
    for (const res of active ?? []) {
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
    const fd = (server as Server & { _handle?: { fd?: number } })._handle?.fd;
    if (!file || fd == null || fd < 3 || !bindings()) return;
    const holder = spawn('python3', ['-I','-S','-c',hold,file,String(process.ppid),String(process.pid)], {
      cwd: cdsDir, detached: true, env: { PATH: process.env.PATH || '/usr/bin:/bin' },
      stdio: ['ignore','pipe','ignore',fd],
    });
    holder.once('error', () => console.warn('[handoff] 监听交接不可用，按常规重启'));
    const listening = new Promise<void>(resolve => {
      holder.stdout?.once('data', () => {
        if (server.listening) server.close();
        resolve();
      });
    });
    holder.unref();
    // The old exit timer can run before Python prints ready if the final
    // checkpoint used its entire budget. The child already inherited fd 3.
    if (holder.pid) return Object.assign(
      (exit: () => void, remainingMs?: number) => finishResponses(server, exit, remainingMs),
      { listening },
    );
  } catch { console.warn('[handoff] 监听交接不可用，按常规重启'); }
}

export async function takeDashboard(cdsDir: string, host: string, port: number): Promise<Listener | undefined> {
  try {
    const file = endpoint(cdsDir, false);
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
