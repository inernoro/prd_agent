// Linux daemon start can overlap the existing supervisor's child restart delay.
// Exit 3 only when this installation has no verified supervisor. After verifying
// a supervisor, never create another one, including on timeout or ownership loss.
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [directory, supervisorFile, childFile, callerPid, port, launchedPid, systemdParent] = process.argv.slice(2);
const cdsDir = fs.realpathSync(directory);
const runDir = process.env.CDS_RUN_DIR || path.join(cdsDir, '.cds');
const defaultRecord = [path.join(runDir, 'cds-master.supervisor.pid'), path.join(runDir, 'cds-master.pid')];
const records = [[supervisorFile, childFile], defaultRecord];
if (process.env.CDS_SUPERVISOR_PID_FILE || process.env.CDS_CHILD_PID_FILE) {
  records.push([process.env.CDS_SUPERVISOR_PID_FILE || defaultRecord[0], process.env.CDS_CHILD_PID_FILE || defaultRecord[1]]);
}
const read = file => fs.readFileSync(file, 'utf8').trim();
const positivePid = value => /^[1-9]\d*$/.test(value) && Number(value) > 1;

function processIdentity(pid) {
  if (!positivePid(pid)) return;
  try {
    const stat = read(`/proc/${pid}/stat`);
    const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').slice(0, -1);
    return { pid, parent: fields[1], started: fields[19], argv, cwd: fs.realpathSync(`/proc/${pid}/cwd`) };
  } catch { return; }
}

function recorded(file) {
  try { return processIdentity(read(file)); } catch { return; }
}

function sameScript(current, file) {
  try { return fs.realpathSync(path.resolve(current.cwd, current.argv[1])) === path.join(cdsDir, file); }
  catch { return false; }
}

function supervisorScript(current) {
  if (sameScript(current, 'scripts/cds-supervisor.sh')) return true;
  // A documented invocation is './cds-supervisor.sh master' from scripts/.
  // Bash later changes cwd to cds/, but retains the script it is executing.
  try { return fs.realpathSync(`/proc/${current.pid}/fd/255`) === path.join(cdsDir, 'scripts/cds-supervisor.sh'); }
  catch { return false; }
}

function supervisor(file) {
  const current = recorded(file);
  if (current?.cwd === cdsDir && current.argv.length === 3
    && path.basename(current.argv[0]) === 'bash' && supervisorScript(current)
    && current.argv[2] === 'master') return current;
}

// Health must come from the socket of this master. A different healthy daemon
// may serve the port while a new child is alive but has not yet bound it.
function ownsListener(pid) {
  const sockets = new Set();
  for (const table of ['tcp', 'tcp6']) {
    let data;
    try { data = read(`/proc/net/${table}`); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const row of data.split('\n').slice(1)) {
      const fields = row.trim().split(/\s+/);
      const [addr, hexPort] = fields[1].split(':');
      if (fields[3] === '0A' && parseInt(hexPort, 16) === Number(port)
        && (/^0+$/.test(addr) || addr === '0100007F' || addr === '0000000000000000FFFF00000100007F')) {
        sockets.add('socket:[' + fields[9] + ']');
      }
    }
  }
  if (!sockets.size) return false;
  for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
    try { sockets.delete(fs.readlinkSync(`/proc/${pid}/fd/${fd}`)); } catch { /* fd already closed */ }
  }
  return sockets.size === 0;
}

// During a systemd handoff the stable owner is exec_cds.sh master-run.
// Discover its direct child without relying on a stale PID file or accepting
// another healthy CDS instance that happens to be serving the same port.
function unitOwner() {
  const current = processIdentity(systemdParent);
  if (current?.cwd === cdsDir && current.argv.length === 3 &&
      current.argv[2] === 'master-run' && sameScript(current, 'exec_cds.sh')) return current;
}

async function waitForChild(owner, pidFile) {
  const deadline = Date.now() + 60000;
  const child = () => {
    const next = recorded(pidFile);
    if (next?.parent === owner.pid && next.pid !== callerPid && next.cwd === cdsDir
      && sameScript(next, 'dist/index.js')) return next;
  };
  const stillOwned = () => {
    if (systemdParent) return unitOwner()?.started === owner.started;
    const current = owners();
    return current.length === 1 && current[0][0].pid === owner.pid && current[0][0].started === owner.started;
  };
  let diagnostic = '等待新 master 监听';
  while (Date.now() < deadline && stillOwned()) {
    const current = child();
    if (current) {
      try {
        if (ownsListener(current.pid)) {
          const response = await fetch(`http://127.0.0.1:${port}/healthz?probe=routes`, {
            redirect: 'error', signal: AbortSignal.timeout(5000),
          });
          const health = await response.json();
          const confirmed = child();
          if (response.ok && health.ok === true && health.checks?.routesHttp?.ok === true && stillOwned()
            && confirmed?.started === current.started && confirmed.pid === current.pid && ownsListener(current.pid)) {
            const checks = Object.entries(health.checks).map(([name, value]) => name + '=' + value.ok).join(', ');
            console.log(`[INFO] 保活探针通过: ${checks}\n[OK]   CDS 启动完成 (保活探针通过)\n\n  PID:        ${current.pid}\n  Supervisor: ${owner.pid}`);
            return;
          }
          diagnostic = '深度保活未通过，或检查期间 master 已变更';
          await delay(800);
        }
      } catch (error) { diagnostic = error.message; }
    }
    await delay(200);
  }
  throw new Error('原 supervisor 未能交接到通过深度保活的新 master: ' + diagnostic);
}

function owners() {
  const found = new Map();
  for (const [ownerFile, pidFile] of records) {
    const owner = supervisor(ownerFile);
    if (owner) found.set(owner.pid, [owner, pidFile]);
  }
  return [...found.values()];
}

async function main() {
  if (systemdParent) {
    const owner = unitOwner();
    if (!owner || !positivePid(callerPid)) throw new Error('无法确认 systemd 托管的 CDS 主进程');
    await waitForChild(owner, childFile);
    return 0;
  }
  let found = owners();
  if (!found.length && launchedPid) {
    const deadline = Date.now() + 3000;
    while (!found.length && Date.now() < deadline) { await delay(50); found = owners(); }
  }
  if (!found.length && !launchedPid && process.env.CDS_RESTART_FROM_MASTER_PID === callerPid) {
    const old = processIdentity(callerPid);
    if (old && (old.cwd !== cdsDir || !sameScript(old, 'dist/index.js'))) throw new Error('原 master 进程身份不匹配');
    const deadline = Date.now() + 60000;
    while (old && processIdentity(callerPid)?.started === old.started) {
      if (Date.now() >= deadline) throw new Error('原 master 未退出');
      await delay(100);
    }
    found = owners();
    if (!found.length) return 4; // genuine foreground release: start and prove a new supervised child
  }
  if (!found.length && !launchedPid) return 3;
  if (found.length !== 1 || launchedPid && found[0][0].pid !== launchedPid) {
    throw new Error('无法确认唯一的 master supervisor');
  }
  await waitForChild(...found[0]);
  return 0;
}

try { process.exitCode = process.platform === 'linux' ? await main() : 3; }
catch (error) { console.error('[ERR]  ' + error.message); process.exitCode = 1; }
