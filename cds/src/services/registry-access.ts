import { randomUUID } from 'node:crypto';
import { getAgentOperationContext } from './agent-operation-context.js';
import type { ServerEventLogSink } from './server-event-log-store.js';
import path from 'node:path';
import type { ExecOptions, ExecResult, IShellExecutor } from '../types.js';
import { CNB_HOST, RegistryCredentialStore, RegistryPolicyError, normalizeCnbRepository, type RegistryAuth } from './registry-credentials.js';
import { REGISTRY_DOCKER_CONFIG } from './registry-docker-config.js';
import { DOCKER_REGISTRY_DENIED, DOCKER_NO_BASIC_AUTH_CREDENTIALS } from './image-cache-program.js';
import { shellQuoteArg } from './secure-database-cli.js';
import type { ArtifactVerificationAttempt } from './artifact-verification-probe.js';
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

export function registryStore(repoRoot: string, events?: ServerEventLogSink | null) {
  return new RegistryCredentialStore(path.join(repoRoot, '.cds'), events);
}

// Credentials are carried only by the private worker's stdin. Never forward Docker output
// (including errors emitted by a registry or helper) to a deployment log or an exception.
const PROGRAM = REGISTRY_DOCKER_CONFIG + String.raw`
import sys,hashlib
MEDIA_TYPES=(
 'application/vnd.oci.image.index.v1+json','application/vnd.oci.image.manifest.v1+json',
 'application/vnd.docker.distribution.manifest.v2+json','application/vnd.docker.distribution.manifest.list.v2+json',
 'application/vnd.docker.distribution.manifest.v1+json','application/vnd.docker.distribution.manifest.v1+prettyjws',
)
def diagnostic(error,status):
 if status==429 or re.search(r'toomanyrequests|too many requests|rate limit',error,re.I):return 'rate-limit'
 if status in (401,403) or re.search(r'${DOCKER_NO_BASIC_AUTH_CREDENTIALS.source}',error,re.I) or re.search(r'${DOCKER_REGISTRY_DENIED.source}',error,re.I):return 'denied'
 if re.search(r'manifest unknown|no such manifest:|manifest not found|name unknown',error,re.I):return 'missing'
 if re.search(r'x509:|tls:|tls handshake timeout|certificate verify failed',error,re.I):return 'tls'
 if re.search(r'no such host|temporary failure in name resolution|server misbehaving',error,re.I):return 'dns'
 if re.search(r'connection refused|connection reset|network is unreachable|no route to host|unexpected eof|broken pipe',error,re.I):return 'connection'
 if status in (408,504) or re.search(r'i/o timeout|context deadline exceeded|client\.timeout|timed out',error,re.I):return 'upstream-timeout'
 return 'unknown'

def report(stage,signal,process=None,manifest=None):
 # The CLI may echo credentials or arbitrary registry content. Export only
 # bounded facts and known diagnostics, including a timeout's partial bytes.
 out=getattr(process,'stdout',None) or b'';err=getattr(process,'stderr',None) or b''
 exit_code=getattr(process,'returncode',None)
 data=out+b'\n'+err if out or err else b''
 status=None
 if stage in ('manifest','pull') and exit_code!=0:
  error=(err or out).rstrip().decode('utf-8','replace')
  # Docker does not normally expose HTTP headers. Never infer a status
  # from the diagnostic (for example, "unauthorized" alone).
  match=re.search(r'(?:^HTTP/\d(?:\.\d)?[ \t]+|\b(?:unexpected |HTTP )status(?: code)?[: \t]+|\bstatus code:[ \t]+|'
   r'\bunexpected status from (?:GET|HEAD|POST|PUT) request to \S+:[ \t]+)([1-5][0-9]{2})(?=[\s:]|$)',error,re.I|re.M)
  if match:status=int(match.group(1))
  if signal=='unknown':signal=diagnostic(error,status)
 if exit_code is not None and exit_code<0:signal='interrupted'
 code={'ok':'registry_ok','denied':'registry_denied','missing':'registry_missing'}.get(signal,'registry_unavailable')
 version=manifest.get('schemaVersion') if manifest else None
 media=manifest.get('mediaType') if manifest else None
 print(json.dumps({'code':code,'bytes':len(data),'sha256':hashlib.sha256(data).hexdigest(),
  'stage':stage,'signal':signal,'exitCode':exit_code,'stdoutBytes':len(out),'stderrBytes':len(err),
  'httpStatus':status,'schemaVersion':version,'mediaType':media if media in MEDIA_TYPES else None}))

def run():
 stage='input';p=None
 try:
  req=json.load(sys.stdin)
  image=req['image'];auth=req.get('auth');pull=req['pull']
  deadline=time.monotonic()+req['seconds']
  def invoke(args,**kwargs):
   return subprocess.run(['docker',*args],stdin=subprocess.DEVNULL,capture_output=True,
     timeout=max(0.01,deadline-time.monotonic()),**kwargs)
  daemon=None
  if pull:
   if 'auth' not in req:raise ValueError()
   stage='daemon'
   p=invoke(['info','--format','{{json .}}'])
   if p.returncode:return report(stage,'unavailable',p)
   daemon=json.loads(p.stdout)
   if not isinstance(daemon,dict) or not daemon.get('ID'):return report(stage,'unavailable',p)
  stage='config';p=None
  with registry_docker_config(image,auth,daemon,deadline) as options:
   stage='pull' if pull else 'manifest'
   p=invoke(['pull',image] if pull else ['manifest','inspect',image],**options)
  if p.returncode:return report(stage,'unknown',p)
  if pull:return report(stage,'ok',p)
  stage='parse'
  manifest=json.loads(p.stdout)
  if not isinstance(manifest,dict) or type(manifest.get('schemaVersion')) is not int or manifest['schemaVersion'] not in (1,2):
   return report(stage,'invalid-manifest',p)
  return report('manifest','ok',p,manifest)
 except subprocess.TimeoutExpired as error:report(stage,'timeout',error)
 except (json.JSONDecodeError,UnicodeDecodeError,RecursionError):report(stage,'invalid-json',p)
 except Exception:report(stage,'unavailable',p)
run()
`;
const command = 'python3 -c ' + shellQuoteArg(PROGRAM);

interface AuditScope {
  store?: RegistryCredentialStore;
  projectId?: string;
  registryRunId?: string;
  requestId?: string;
  measurement?: ArtifactVerificationAttempt;
}

const signals = new Map(Object.entries({
  ok: 'Docker 命令成功', denied: '仓库拒绝读取', missing: '清单不存在',
  tls: 'TLS 握手或证书检查失败', dns: '域名解析失败', 'rate-limit': '仓库限流',
  connection: '网络连接中断', 'upstream-timeout': 'Docker 报告访问超时', timeout: '本地执行超时',
  interrupted: '进程中断', 'invalid-json': '返回内容无法解析为 JSON', 'invalid-manifest': '清单结构异常',
  unavailable: '执行器不可用', unknown: '未识别的 Docker 错误',
}));
const bounded = (value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
function snapshot(row: Record<string, unknown> | undefined, fallback: string) {
  const signal = typeof row?.signal === 'string' && signals.has(row.signal) ? row.signal : fallback;
  const stage = typeof row?.stage === 'string' && ['input','daemon','config','manifest','parse','pull'].includes(row.stage)
    ? row.stage : 'worker';
  const mediaType = typeof row?.mediaType === 'string' && /^application\/vnd\.(?:oci\.image\.(?:index|manifest)\.v1|docker\.distribution\.manifest(?:\.list)?\.v[12])\+(?:json|prettyjws)$/.test(row.mediaType)
    ? row.mediaType : null;
  return {
    stage, signal, summary: signals.get(signal), httpStatus: bounded(row?.httpStatus, 100, 599),
    exitCode: bounded(row?.exitCode, -255, 255), schemaVersion: bounded(row?.schemaVersion, 1, 2), mediaType,
    stdoutBytes: bounded(row?.stdoutBytes), stderrBytes: bounded(row?.stderrBytes),
    cliReceipt: !!row, omitted: 'Docker 输出可能包含认证信息，仅保留允许的响应字段和摘要',
  };
}

async function invoke(shell: IShellExecutor, image: string, auth: RegistryAuth | null, action: 'check' | 'authorize' | 'pull',
  scope: AuditScope, options: ExecOptions = {}): Promise<RegistryAccessCheck> {
  const { store, projectId, registryRunId } = scope;
  if (!store || !projectId) throw new RegistryPolicyError('registry_scope_denied');
  const pull = action === 'pull', started = Date.now(), auditId = randomUUID();
  const requestId = scope.requestId ?? getAgentOperationContext()?.requestId ?? auditId;
  const timeout = Math.min(options.timeout ?? 90_000, pull ? 90_000 : 15_000);
  let row: Record<string, unknown> | undefined;
  let code: Code = 'registry_unavailable', fallback = 'unavailable';
  let evidence: RegistryAccessCheck['evidence'];
  try {
    const run = await shell.exec(command, { ...options, timeout, executionLane: 'operation',
      stdin: JSON.stringify({ image, auth, pull, seconds: Math.max(0.01, (timeout - 400) / 1000) }) });
    if (run.exitCode === 0) {
      fallback = 'invalid-json';
      const data = JSON.parse(run.stdout);
      if (['registry_ok','registry_missing','registry_denied','registry_unavailable'].includes(data?.code)
        && bounded(data.bytes) !== null && typeof data.sha256 === 'string' && /^[a-f0-9]{64}$/.test(data.sha256)) {
        row = data;
        code = data.code;
        fallback = 'unknown';
        evidence = { bytes: data.bytes, sha256: data.sha256, truncated: true };
      }
    } else if (run.exitCode === 124) fallback = 'timeout';
  } catch { /* Never persist an exception containing Docker output or shell input. */ }
  const end = Date.now();
  if (!row && end - started >= timeout) fallback = 'timeout';
  const receipt = snapshot(row, fallback);
  // 仅传递明确的阶段，Docker 输出、凭据版本和响应摘要留在原有审计边界内。
  if (action === 'authorize' && code === 'registry_unavailable' && receipt.stage === 'manifest') {
    scope.measurement?.signal('registry-manifest-unavailable');
  }
  const audit = {
    auditId, requestId, projectId, deploymentRunId: registryRunId, action, image,
    authVersion: auth?.version, startedAt: new Date(started).toISOString(), endedAt: new Date(end).toISOString(),
    durationMs: end - started, timeoutMs: timeout, ...receipt, ...evidence, code,
  };
  // Keep evidence independently of optional Mongo logging and of the HTTP response lifetime.
  let persisted = false;
  try { store.recordAudit(projectId, audit); persisted = true; }
  catch { console.warn('[registry-audit] response evidence unavailable', auditId); }
  try {
    store.events?.record({
      category: 'docker', severity: !persisted ? 'error' : code === 'registry_ok' ? 'info' : 'warn',
      projectId, requestId, source: 'registry-access', action: 'registry.' + action, status: code,
      message: persisted ? receipt.summary : '仓库响应证据保存失败', details: { ...audit, persisted },
    });
  } catch { console.warn('[registry-audit] event unavailable', auditId); }
  return { ...result(code), authVersion: auth?.version, evidence };
}

export async function checkRegistryAccess(store: RegistryCredentialStore, projectId: string, image: string,
  shell: IShellExecutor = new ShellExecutor(), requestId?: string): Promise<RegistryAccessCheck> {
  const repository = normalizeCnbRepository(image);
  if (!repository || repository === image) return result('registry_invalid_input');
  let auth: RegistryAuth | undefined;
  try { auth = store.resolve(projectId, image); }
  catch (error) {
    if (error instanceof RegistryPolicyError) return result(error.code);
    throw error;
  }
  if (!auth) return result('registry_unbound');
  const check = await invoke(shell, image, auth, 'check', { store, projectId, requestId });
  return store.resolve(projectId, image)?.version === auth.version ? check : result('registry_unavailable');
}

export class RegistryReadError extends Error {
  constructor(readonly code: Code) { super(messages[code]); }
}

/** Scope is taken from the admitted project, never from a profile or request body. */
export async function authorizeRegistryImage(shell: IShellExecutor, store: RegistryCredentialStore | undefined,
  projectId: string | undefined, image: string, options: ExecOptions = {}, registryRunId?: string,
  measurement?: ArtifactVerificationAttempt): Promise<RegistryAuth | null | undefined> {
  if (!store || !CNB_HOST.test(image) || !store.managedHost()) return;
  if (!projectId || !normalizeCnbRepository(image)) throw new RegistryPolicyError('registry_scope_denied');
  const auth = store.resolve(projectId, image) ?? null;
  const read = () => invoke(shell, image, auth, 'authorize', { store, projectId, registryRunId, measurement }, options);
  const check = await (measurement ? measurement.time('authorize', read) : read());
  if (!check.ok) throw new RegistryReadError(check.code);
  if (auth?.version !== store.resolve(projectId, image)?.version) throw new RegistryReadError('registry_unavailable');
  return auth;
}

export async function pullRegistryImage(shell: IShellExecutor, image: string, auth: RegistryAuth | null | undefined, scope: AuditScope,
  options?: ExecOptions): Promise<ExecResult> {
  if (auth === undefined) return shell.exec(`docker pull ${shellQuoteArg(image)}`, options);
  const probe = await invoke(shell, image, auth, 'pull', scope, options);
  if (probe.ok) return { exitCode: 0, stdout: '', stderr: '' };
  // Keep the existing direct-pull classifier contract for older deployment paths.
  const stderr = probe.code === 'registry_denied' ? 'denied: registry access denied'
    : probe.code === 'registry_missing' ? 'manifest unknown' : 'registry verification unavailable';
  return { stdout: '', stderr, exitCode: 1 };
}

/** A not-yet-built tag can advance the existing candidate loop. A denied or
 * unverifiable grant cannot authorize another candidate or a local cache hit. */
export async function pullRegistryCandidate(shell: IShellExecutor, image: string, scope: AuditScope,
  localHit?: () => Promise<boolean>): Promise<ExecResult> {
  let auth: RegistryAuth | null | undefined;
  try { auth = await authorizeRegistryImage(shell, scope.store, scope.projectId, image); }
  catch (err) {
    if (err instanceof RegistryReadError && err.code === 'registry_missing') {
      return { exitCode: 1, stdout: '', stderr: 'manifest unknown' };
    }
    throw err;
  }
  if (await localHit?.()) return { exitCode: 0, stdout: '', stderr: '' };
  const pull = await pullRegistryImage(shell, image, auth, scope);
  if (auth !== undefined && pull.exitCode !== 0 && pull.stderr !== 'manifest unknown') {
    throw new RegistryReadError(pull.stderr.startsWith('denied:') ? 'registry_denied' : 'registry_unavailable');
  }
  return pull;
}
