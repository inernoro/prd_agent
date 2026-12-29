/**
 * CDS 预览实例模式（self-hosting MVP，2026-07-15）。
 *
 * 背景：过去验收 CDS 自身改动只能对生产 CDS 做 self-update，任何一次测试都会
 * 重启生产实例、影响所有项目（见 .claude/rules/cross-project-isolation.md 通道 5）。
 * 预览实例模式让「CDS 托管 CDS」成为可能：CDS 分支像普通项目分支一样构建出一个
 * 容器化的子 CDS，通过标准 v3 预览域名访问 dashboard 验收 UI / API 改动。
 *
 * 边界（用户拍板，MVP 只做「自己能被预览」）：
 *   - 子 CDS 不复刻任何宿主能力：不操作 docker、不构建别的项目、不发孙子预览域名；
 *   - 所有宿主操作命令（docker / systemctl / nginx …）被 PreviewInstanceShellExecutor
 *     统一拦截，返回明确的中文提示，而不是让底层报一堆 "command not found"；
 *   - self-update / systemd 同步 / janitor / forwarder 发布等后台服务整体跳过
 *     （index.ts 按 isPreviewInstance() 分流）；
 *   - 存储走容器内 JSON store（不配 CDS_MONGO_URI 即可），首启 seed 演示数据。
 *
 * 激活方式：容器 env 注入 CDS_PREVIEW_INSTANCE=1。
 * 后续路线（本文件不实现）：模拟执行器（假构建）→ DinD 真部署 → cdslab 实验田域名。
 */
import type { IShellExecutor, ExecResult, ExecOptions } from '../types.js';

/** 预览实例开关。读 env，每次调用都重新判定（与 config.masterPort 的 getter 同理由）。 */
export function isPreviewInstance(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.CDS_PREVIEW_INSTANCE || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

/**
 * 「这条构建配置起的是不是一个 CDS 预览实例」——父实例侧的判定。
 *
 * 父实例在两处需要知道：forwarder 注入徽章时（渲染「CDS 托管 CDS」变体），以及部署时
 * （把脱敏镜像写进子实例的 worktree）。判据与子实例自己的 isPreviewInstance 同源：
 * 都看 CDS_PREVIEW_INSTANCE 的取值，只是这里读的是 compose 声明进 profile.env 或
 * 项目环境变量里的那份，而不是进程 env。
 */
export function profileHostsPreviewInstance(
  profile: { env?: Record<string, string> } | null | undefined,
  projectEnv?: Record<string, string> | null,
): boolean {
  const fromProfile = profile?.env?.CDS_PREVIEW_INSTANCE;
  const fromProject = projectEnv?.CDS_PREVIEW_INSTANCE;
  return isPreviewInstance({ CDS_PREVIEW_INSTANCE: fromProfile ?? fromProject ?? '' } as NodeJS.ProcessEnv);
}

/**
 * 预览实例里禁止执行的宿主操作二进制。判定按「每个 shell 片段的首个命令 token」，
 * 兼容 sudo / env / VAR=x 前缀。真正的安全底座是容器根本不挂 docker.sock —— 本
 * 拦截只负责把失败变成一句用户看得懂的话。
 */
export const PREVIEW_INSTANCE_BLOCKED_BINARIES: ReadonlySet<string> = new Set([
  'docker',
  'docker-compose',
  'systemctl',
  'journalctl',
  'nginx',
  'certbot',
  'service',
]);

/**
 * 返回命令里命中的第一个被禁二进制名；未命中返回 null。
 * 按 && / || / ; / | / 换行 拆片段，每个片段跳过 sudo、env、VAR=value 前缀后
 * 取首 token，再剥掉路径前缀（/usr/bin/docker → docker）。
 */
export function findBlockedBinary(command: string): string | null {
  const segments = command.split(/&&|\|\||[;|\n]/g);
  for (const segment of segments) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    let i = 0;
    while (
      i < tokens.length &&
      (tokens[i] === 'sudo' || tokens[i] === 'env' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]))
    ) {
      i += 1;
    }
    const bin = tokens[i];
    if (!bin) continue;
    const base = bin.split('/').pop() || bin;
    if (PREVIEW_INSTANCE_BLOCKED_BINARIES.has(base)) return base;
  }
  return null;
}

export function previewInstanceBlockedMessage(binary: string): string {
  return (
    `[preview-instance] 预览实例已禁用宿主操作命令 "${binary}"。` +
    '此实例仅用于验收 CDS 自身的 UI / API 改动，不管理容器、不执行部署；' +
    '需要真实部署请回到生产 CDS 操作。'
  );
}

/**
 * 疑似密钥的 env 键名模式。预览实例是公网可达、跑未合并代码的低信任环境，
 * 父 CDS 的全局变量注入却不区分项目（隔离穿透通道 3，2026-07-15 实测:
 * LLMGW_ADMIN_PASSWORD 被注入子实例容器）。子实例根本不需要这些密钥，
 * 启动最早期整体清除，任何后续信息泄露漏洞都摸不到父实例的秘密。
 */
/**
 * 两类都要清（Codex P1）：
 *   1. 显式密钥（PASSWORD/SECRET/TOKEN/...）；
 *   2. URI 型连接串与连接信息（MONGO/REDIS/DATABASE/CONNECTION/_URI/_URL/_DSN）——
 *      CDS_MONGO_URI 不含 PASSWORD 字样，但 httpLogStoreFromEnv/serverEventLogStoreFromEnv
 *      等启动助手直接读它，留着 = 子实例的未合并代码可以写进父实例的 Mongo/Redis。
 */
const SECRET_ENV_KEY_PATTERN =
  /(PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|MONGO|REDIS|DATABASE|CONNECTION|_URI$|_URL$|_DSN$)/i;

/**
 * 成组的凭据：**要么整组留、要么整组删**，不许按「哪个名字看着像密钥」逐个判。
 *
 * R2 的四件套里只有 `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` 命中上面那个模式，
 * `R2_ENDPOINT` / `R2_BUCKET` 不命中。于是子实例被清洗成「四缺二」——那既不是
 * 「有意只用本地」（四个全空），也不是「配全了」，而是**配置事故**那一档，
 * 解析器按规矩当场抛错，`StateService` 一构造就炸，子实例根本开不了机
 *（2026-09-15，Codex review 抓到；实测 /healthz 503）。
 *
 * 根因不在那个抛错——抛错是对的（durable-payload-storage：凭据不全必须拒绝）。
 * 根因是**清洗把一组凭据拆散了**。所以这里按组补齐，而不是去放松那个判据。
 * 顺带也更正确：子实例本来就不该往父实例的桶里写东西
 *（见 cross-project-isolation.md）。
 */
const SECRET_GROUP_COMPANION_KEYS = new Set([
  'R2_ENDPOINT',
  'R2_BUCKET',
  'R2_PREFIX',
  'CDS_REPORTS_R2_BUCKET',
  'CDS_REPORTS_R2_PREFIX',
]);

function normalizePreviewPublicBaseUrl(value: string | undefined): string {
  if (!value) return '';
  try {
    const url = new URL(value.trim());
    const localHttp = url.protocol === 'http:'
      && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
    if (url.protocol !== 'https:' && !localHttp) return '';
    if (url.username || url.password) return '';
    return url.origin;
  } catch {
    return '';
  }
}

/**
 * 预览实例启动自清洗：从 process.env 删除疑似父实例密钥的变量。
 * 由 load-env.ts 在 .cds.env 注入后立即调用（早于 config.ts 的模块级求值）。
 * 非预览实例是 no-op。返回被清除的键名（不含值），供启动日志留痕。
 *
 * 子实例 basic auth 走专用键（Codex P1）：通用 CDS_PASSWORD **一律清除**——
 * 父实例若用 basic auth，其 CDS_PASSWORD 可能经 _global/项目 env 流进子容器，
 * 白名单保留它等于把父实例门禁密码留给未合并代码。子实例只认显式为它生成的
 * CDS_PREVIEW_USERNAME / CDS_PREVIEW_PASSWORD，清洗后重映射到
 * CDS_USERNAME / CDS_PASSWORD 供 server.ts 的 basic auth 消费。
 */
export function scrubParentSecretsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  if (!isPreviewInstance(env)) return [];
  // 先抄下子实例专用凭据（本身命中 PASSWORD 模式，会在下面的循环里被删）。
  const previewUsername = env.CDS_PREVIEW_USERNAME;
  const previewPassword = env.CDS_PREVIEW_PASSWORD;
  // AI 静态钥匙一律不留给子实例。父实例的 AI_ACCESS_KEY / CDS_AI_ACCESS_KEY 命中
  // ACCESS_KEY 模式，被下面的循环删掉——那把钥匙能操作生产 CDS。
  //
  // **也不要为子实例单独生成一把走 CDS_PREVIEW_ 前缀的**（这里曾经就是那么做的，
  // 合并前撤除）：项目级 env 是同项目所有分支预览共用的一份（见
  // .claude/rules/cross-project-isolation.md 通道 9），而进程级静态钥匙在
  // resolveAiSession 里不带项目作用域、等价管理员——任一条未合并分支就能以管理员
  // 身份打到兄弟分支的预览。
  //
  // 也不要以为「换成项目级 Agent Key（cdsp_）就行了」：那把钥匙是拿收方实例自己
  // 库里的哈希去比对的（StateService.findAgentKeyForAuth），而子实例是独立存储、
  // 首启 seed 的，父实例签的 cdsp_ 在它那儿根本不存在。带作用域的自测凭据是**尚未
  // 落地的后续事项**，不是现成绕行；眼下 Agent 免登录自测没有通道，只能由人给口令。
  // 台账见 https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.cds.md。
  const previewPublicBaseUrl = normalizePreviewPublicBaseUrl(env.CDS_PREVIEW_PUBLIC_BASE_URL);
  const previewSso = {
    enabled: env.CDS_PREVIEW_SSO_ENABLED,
    providerId: env.CDS_PREVIEW_SSO_PROVIDER_ID,
    label: env.CDS_PREVIEW_SSO_LABEL,
    authorizationUrl: env.CDS_PREVIEW_SSO_AUTHORIZATION_URL,
    tokenUrl: env.CDS_PREVIEW_SSO_TOKEN_URL,
    clientId: env.CDS_PREVIEW_SSO_CLIENT_ID,
    clientSecret: env.CDS_PREVIEW_SSO_CLIENT_SECRET,
    defaultRedirect: env.CDS_PREVIEW_SSO_DEFAULT_REDIRECT,
  };
  const scrubbed: string[] = [];
  for (const key of Object.keys(env)) {
    if (!SECRET_ENV_KEY_PATTERN.test(key)
      && !SECRET_GROUP_COMPANION_KEYS.has(key)
      && !key.startsWith('CDS_DESIGN_MAP_HANDOFF_')
      && !key.startsWith('CDS_IDENTITY_GOOGLE_')
      && !key.startsWith('CDS_SSO_')) continue;
    delete env[key];
    scrubbed.push(key);
  }
  if (previewUsername) env.CDS_USERNAME = previewUsername;
  if (previewPassword) env.CDS_PASSWORD = previewPassword;
  if (previewPublicBaseUrl) env.CDS_PUBLIC_BASE_URL = previewPublicBaseUrl;
  const previewSsoWantsEnabled = /^(1|true|yes|on)$/i.test(previewSso.enabled || '');
  if (previewSso.enabled) {
    env.CDS_SSO_ENABLED = previewSsoWantsEnabled && !previewPublicBaseUrl
      ? '0'
      : previewSso.enabled;
  }
  if (previewSso.providerId) env.CDS_SSO_PROVIDER_ID = previewSso.providerId;
  if (previewSso.label) env.CDS_SSO_LABEL = previewSso.label;
  if (previewSso.authorizationUrl) env.CDS_SSO_AUTHORIZATION_URL = previewSso.authorizationUrl;
  if (previewSso.tokenUrl) env.CDS_SSO_TOKEN_URL = previewSso.tokenUrl;
  if (previewSso.clientId) env.CDS_SSO_CLIENT_ID = previewSso.clientId;
  if (previewSso.clientSecret) env.CDS_SSO_CLIENT_SECRET = previewSso.clientSecret;
  if (previewSso.defaultRedirect) env.CDS_SSO_DEFAULT_REDIRECT = previewSso.defaultRedirect;
  if (previewSsoWantsEnabled && !previewPublicBaseUrl) {
    console.warn(
      '[preview-instance] 已禁用预览实例 SSO：启用 SSO 时必须配置有效的 CDS_PREVIEW_PUBLIC_BASE_URL。',
    );
  }
  // auth mode 归一化（Codex P2）：继承的 CDS_AUTH_MODE 不可信——父实例若注入
  // github，其凭据已被上面清洗，子实例会卡在配不齐的 github 模式；注入 basic
  // 而无专用凭据则整实例锁死。子实例只有两种确定态：有专用凭据 = basic，
  // 没有 = disabled（与文档口径一致）。
  env.CDS_AUTH_MODE = previewPassword ? 'basic' : 'disabled';
  if (scrubbed.length > 0) {
    console.log(
      `[preview-instance] 已清除 ${scrubbed.length} 个疑似密钥的环境变量（子实例不持有父实例秘密）: ` +
      scrubbed.sort().join(', ') +
      (previewPassword ? '；已用 CDS_PREVIEW_* 专用凭据启用子实例门禁' : ''),
    );
  }
  return scrubbed;
}

/**
 * ShellExecutor 装饰器：预览实例模式下拦截宿主操作命令，其余命令
 * （git / node / 文件操作等只读、进程内动作）原样放行。
 */
export class PreviewInstanceShellExecutor implements IShellExecutor {
  constructor(private readonly inner: IShellExecutor) {}

  async execBackgroundObservation(command: string, options?: ExecOptions): Promise<ExecResult> {
    if (findBlockedBinary(command)) return this.exec(command, options);
    if (!this.inner.execBackgroundObservation) {
      return { stdout: '', stderr: '非紧急查询执行器暂不可用，请稍后重试。', exitCode: 1 };
    }
    return this.inner.execBackgroundObservation(command, options);
  }

  async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    const blocked = findBlockedBinary(command);
    if (blocked) {
      const message = previewInstanceBlockedMessage(blocked);
      options?.onData?.(`${message}\n`);
      return { stdout: '', stderr: message, exitCode: 1 };
    }
    return this.inner.exec(command, options);
  }
}
