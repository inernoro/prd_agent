import path from 'node:path';
import type { ExecOptions, ExecResult, IShellExecutor } from '../types.js';
import { CNB_HOST, RegistryCredentialStore, RegistryPolicyError, normalizeCnbRepository, type RegistryAuth } from './registry-credentials.js';
import { REGISTRY_DOCKER_CONFIG } from './registry-docker-config.js';
import { DOCKER_REGISTRY_DENIED, DOCKER_NO_BASIC_AUTH_CREDENTIALS } from './image-cache-program.js';
import { shellQuoteArg } from './secure-database-cli.js';
import { ShellExecutor } from './shell-executor.js';

const messages = {
  registry_ok: '本机执行器可以读取此版本的镜像清单。',
  registry_missing: '未找到指定的镜像版本，请核对标签和构建状态。',
  registry_denied: '镜像仓库拒绝读取，请核对仓库路径、凭据和读取权限。',
  registry_unavailable: '暂时无法确认拉取权限，请检查执行器与仓库的连接后重试。',
  registry_invalid_input: '请填写带有明确版本的完整镜像地址。',
  registry_unbound: '此项目尚未配置可用的镜像仓库凭据。',
  registry_scope_denied: '此镜像不在项目授权范围内，请检查仓库绑定。',
};
type Code = keyof typeof messages;
export interface RegistryAccessCheck {
  ok: boolean; code: Code; message: string; authVersion?: string;
  evidence?: { bytes: number; truncated: boolean; sha256: string };
}
const result = (code: Code): RegistryAccessCheck => ({ ok: code === 'registry_ok', code, message: messages[code] });

export function registryStore(repoRoot: string) {
  return new RegistryCredentialStore(path.join(repoRoot, '.cds'));
}

// Credentials are carried only by the private worker's stdin. Never forward Docker output
// (including errors emitted by a registry or helper) to a deployment log or an exception.
const PROGRAM = REGISTRY_DOCKER_CONFIG + String.raw`
import sys,hashlib
def run():
 req=json.load(sys.stdin)
 image=req['image'];auth=req.get('auth');pull=req['pull']
 deadline=time.monotonic()+req['seconds']
 def invoke(args,**kwargs):
  return subprocess.run(['docker',*args],stdin=subprocess.DEVNULL,capture_output=True,
    timeout=max(0.01,deadline-time.monotonic()),**kwargs)
 daemon=None
 if pull:
  if 'auth' not in req:raise ValueError()
  info=invoke(['info','--format','{{json .}}'])
  if info.returncode:raise ValueError()
  daemon=json.loads(info.stdout)
  if not isinstance(daemon,dict) or not daemon.get('ID'):raise ValueError()
 with registry_docker_config(image,auth,daemon,deadline) as options:
  p=invoke(['pull',image] if pull else ['manifest','inspect',image],**options)
 data=p.stdout+b'\n'+p.stderr
 error=p.stderr.rstrip().decode('utf-8','replace')
 if p.returncode==0 and (pull or isinstance(json.loads(p.stdout),dict)):code='registry_ok'
 elif re.search(r'${DOCKER_NO_BASIC_AUTH_CREDENTIALS.source}',error,re.I) or re.search(r'${DOCKER_REGISTRY_DENIED.source}',error,re.I):code='registry_denied'
 elif re.search(r'manifest unknown|no such manifest:|manifest not found|name unknown',error,re.I):code='registry_missing'
 else:code='registry_unavailable'
 print(json.dumps({'code':code,'bytes':len(data),'sha256':hashlib.sha256(data).hexdigest()}))
try:run()
except Exception:sys.exit(1)
`;
const command = 'python3 -c ' + shellQuoteArg(PROGRAM);

async function invoke(shell: IShellExecutor, image: string, auth: RegistryAuth | null, pull: boolean,
  options: ExecOptions = {}): Promise<RegistryAccessCheck> {
  const timeout = Math.min(options.timeout ?? 90_000, pull ? 90_000 : 15_000);
  try {
    const run = await shell.exec(command, { ...options, timeout, executionLane: 'operation',
      stdin: JSON.stringify({ image, auth, pull, seconds: Math.max(0.01, (timeout - 400) / 1000) }) });
    if (run.exitCode === 0) {
      const row = JSON.parse(run.stdout);
      if (['registry_ok','registry_missing','registry_denied','registry_unavailable'].includes(row?.code)
        && Number.isSafeInteger(row.bytes) && row.bytes >= 0 && /^[a-f0-9]{64}$/.test(row.sha256)) {
        return { ...result(row.code), authVersion: auth?.version,
          evidence: { bytes: row.bytes, sha256: row.sha256, truncated: true } };
      }
    }
  } catch { /* The caller rechecks its operation lease. No shell output crosses the boundary. */ }
  return result('registry_unavailable');
}

export async function checkRegistryAccess(store: RegistryCredentialStore, projectId: string, image: string,
  shell: IShellExecutor = new ShellExecutor()): Promise<RegistryAccessCheck> {
  const repository = normalizeCnbRepository(image);
  if (!repository || repository === image) return result('registry_invalid_input');
  let auth: RegistryAuth | undefined;
  try { auth = store.resolve(projectId, image); }
  catch (error) {
    if (error instanceof RegistryPolicyError) return result(error.code);
    throw error;
  }
  if (!auth) return result('registry_unbound');
  const check = await invoke(shell, image, auth, false);
  return store.resolve(projectId, image)?.version === auth.version ? check : result('registry_unavailable');
}

export class RegistryReadError extends Error {
  constructor(readonly code: Code) { super(messages[code]); }
}

/** Scope is taken from the admitted project, never from a profile or request body. */
export async function authorizeRegistryImage(shell: IShellExecutor, store: RegistryCredentialStore | undefined,
  projectId: string | undefined, image: string, options: ExecOptions = {}): Promise<RegistryAuth | null | undefined> {
  if (!store || !CNB_HOST.test(image) || !store.managedHost()) return;
  if (!projectId || !normalizeCnbRepository(image)) throw new RegistryPolicyError('registry_scope_denied');
  const auth = store.resolve(projectId, image) ?? null;
  const check = await invoke(shell, image, auth, false, options);
  if (!check.ok) throw new RegistryReadError(check.code);
  if (auth?.version !== store.resolve(projectId, image)?.version) throw new RegistryReadError('registry_unavailable');
  return auth;
}

export async function pullRegistryImage(shell: IShellExecutor, image: string, auth?: RegistryAuth | null,
  options?: ExecOptions): Promise<ExecResult> {
  if (auth === undefined) return shell.exec(`docker pull ${shellQuoteArg(image)}`, options);
  const probe = await invoke(shell, image, auth, true, options);
  if (probe.ok) return { exitCode: 0, stdout: '', stderr: '' };
  // Keep the existing direct-pull classifier contract for older deployment paths.
  const stderr = probe.code === 'registry_denied' ? 'denied: registry access denied'
    : probe.code === 'registry_missing' ? 'manifest unknown' : 'registry verification unavailable';
  return { stdout: '', stderr, exitCode: 1 };
}
