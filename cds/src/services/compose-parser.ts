/**
 * Compose Parser — reads docker-compose.yml and extracts service definitions.
 *
 * Standard compose format: Zero custom extensions. Auto-detects app vs infra:
 *   - Services with relative volume mounts (`./xxx:/path`) → app services (BuildProfile)
 *   - Services without relative mounts → infra services
 *   - `depends_on` → startup ordering
 *   - `labels.cds.path-prefix` → proxy routing
 *   - App environment uses `${CDS_<SERVICE>_PORT}` for dynamic port injection
 *
 * Produces CdsComposeConfig for internal use.
 */

import fs from 'node:fs';
import { deployModeImage } from './deploy-mode-image.js';
import path from 'node:path';
import yaml from 'js-yaml';
import type { InfraService, InfraVolume, InfraHealthCheck, BuildProfile, CacheMount, RoutingRule, DeployModeOverride, ResourceLimits, WebEntryConfig, ServiceRole, StorageBinding, StaticWebConfig } from '../types.js';
import { SERVICE_ROLES } from '../types.js';
import { isValidServiceSubdomain } from './branch-extra-services.js';
import { parseWebEntryLabels } from './web-entry.js';
import { isProbePrefix } from './topology-lint.js';
import { normalizeBuildScope } from './prebuilt-reuse.js';
import { isReservedPersistentTarget, UnsafeDeploymentStorageError } from './deployment-storage-boundary.js';
import { dockerRuntimeResourceFlags } from './runtime-resource-limits.js';

/** Invalid static declarations fail closed instead of silently starting an application container. */
export function parseStaticWeb(value: unknown): StaticWebConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('staticWeb 必须声明静态产物目录');
  const input = value as Record<string, unknown>;
  if (input.browserOnly !== undefined && typeof input.browserOnly !== 'boolean') throw new Error('staticWeb.browserOnly 必须为布尔值');
  if (typeof input.imagePath !== 'string' || !input.imagePath.startsWith('/') || input.imagePath.includes('..')
    || /[\x00\r\n]/.test(input.imagePath)) throw new Error('staticWeb.imagePath 必须是镜像内绝对目录');
  if (input.basePath !== undefined && (typeof input.basePath !== 'string' || !/^\/(?:[a-z0-9_~.-]+\/)*[a-z0-9_~.-]*$/i.test(input.basePath)
    || input.basePath.includes('..'))) throw new Error('staticWeb.basePath 无效');
  if (input.runtimeConfig !== undefined && typeof input.runtimeConfig !== 'boolean') throw new Error('staticWeb.runtimeConfig 必须为布尔值');
  if (input.proxyRules !== undefined && (!Array.isArray(input.proxyRules) || input.proxyRules.some(rule =>
    !rule || typeof rule.pathPrefix !== 'string' || !/^\/(?:[a-z0-9_~.-]+\/)*[a-z0-9_~.-]*$/i.test(rule.pathPrefix) || rule.pathPrefix.includes('..')
    || typeof rule.profileId !== 'string' || !/^[\w.-]+$/.test(rule.profileId)))) throw new Error('staticWeb.proxyRules 无效');
  return { imagePath: input.imagePath, ...(input.browserOnly !== undefined ? { browserOnly: input.browserOnly as boolean } : {}), ...(input.basePath !== undefined ? { basePath: input.basePath as string } : {}),
    ...(input.runtimeConfig !== undefined ? { runtimeConfig: input.runtimeConfig as boolean } : {}),
    ...(input.proxyRules !== undefined ? { proxyRules: input.proxyRules as StaticWebConfig['proxyRules'] } : {}) };
}

/** Parsed infrastructure service from a compose file */
export interface ComposeServiceDef {
  id: string;
  name: string;
  dockerImage: string;
  containerPort: number;
  volumes: InfraVolume[];
  volumesDeclared?: boolean;
  env: Record<string, string>;
  healthCheck?: InfraHealthCheck;
  /**
   * 2026-05-28:infra 容器的启动命令(yaml 里的 `command:` 字段)。可以是
   * string 或 string[]。container.ts 的 docker run 会把它拼到 image 之后。
   * 历史上漏掉这个字段,导致 minio 之类需要 `server /data` 子命令的 image
   * 启动后立即 exit 0 → unless-stopped 无限重启的 prod 事故。
   */
  command?: string | string[];
  /** Docker `--entrypoint` 覆盖,与 command 同时存在则一起传 */
  entrypoint?: string | string[];
  /**
   * 2026-05-29:yaml 里的 `restart:` 字段(docker compose 标准:no /
   * always / on-failure / unless-stopped 等)。仅在 yaml 显式声明时填充;
   * 缺省时为 undefined,由下游(container.ts)按 on-failure:3 兜底。
   * infra resync 的 diffSignatures 用它判定 restartPolicy 是否变化。
   */
  restartPolicy?: string;
}

/** Raw compose YAML structure */
interface ComposeFile {
  services?: Record<string, ComposeServiceEntry>;
  volumes?: Record<string, unknown>;
  /** CDS extension: project metadata */
  'x-cds-project'?: { name?: string; description?: string; repo?: string };
  /** CDS extension: shared environment variables */
  'x-cds-env'?: Record<string, string>;
  /**
   * Phase 8 — env metadata: each env var has a kind (auto/required/infra-derived) + hint.
   * CDS uses this to know which envs the user must fill (required) vs which CDS can
   * auto-handle (auto / infra-derived).
   */
  'x-cds-env-meta'?: Record<string, {
    kind?: string;
    hint?: string;
    requiredGroup?: string;
    requiredOption?: string;
    generate?: string;
  }>;
  /** CDS extension: routing rules */
  'x-cds-routing'?: Array<{
    id: string;
    name?: string;
    type?: 'header' | 'domain' | 'pattern';
    match: string;
    branch: string;
    priority?: number;
    enabled?: boolean;
  }>;
  /**
   * CDS extension: deploy mode alternatives per service.
   * Keys are service IDs, values are mode maps: { modeId: { label, command?, image?, env? } }
   */
  'x-cds-deploy-modes'?: Record<string, Record<string, {
    staticWeb?: StaticWebConfig;
    label?: string;
    command?: string;
    image?: string;
    dockerImage?: string;
    env?: Record<string, string>;
    /** 2026-06-23 极速版：预构建镜像模式（跳过 source mount,docker pull + run）。 */
    prebuilt?: boolean;
    /** 2026-06-23 极速版：覆盖容器端口（预构建镜像监听端口常与源码模式不同）。 */
    containerPort?: number;
    /** 2026-06-23 极速版：本 commit 无该组件镜像时的有序回退链（先 :branch-<slug> 再 :branch-main）。 */
    fallbackImage?: string | string[];
    /** 2026-07-28：CI 构建该镜像的输入路径（对齐工作流 path-filter），用于「组件没变就复用上一版」。 */
    buildScope?: string[];
  }>>;
}

interface ComposeServiceEntry {
  image?: string;
  build?: unknown;
  ports?: Array<string | { target: number; published?: number }>;
  volumes?: string[];
  'x-cds-storage'?: Record<string, StorageBinding>;
  environment?: Record<string, string> | string[];
  healthcheck?: {
    test?: string | string[];
    interval?: string;
    retries?: number;
  };
  container_name?: string;
  command?: string | string[];
  /** docker compose 标准 `restart:` 重启策略(no/always/on-failure/unless-stopped) */
  restart?: string;
  /**
   * CDS extension: 预构建镜像 profile(cds.prebuilt-image label)的**基础级** fallbackImage
   * 回退链(string | 有序数组)。挂在 base service 上,使裸站点(无 express deployMode、image-only)
   * 也能在本 commit 的 sha 镜像缺失时逐级回退(branch-<slug> → branch-main)。语义/解析与
   * DeployModeOverride.fallbackImage 完全一致,由 resolveEffectiveProfile → runService 消费。
   */
  fallbackImage?: string | string[];
  working_dir?: string;
  depends_on?: Record<string, { condition?: string }> | string[];
  labels?: Record<string, string> | string[];
  entrypoint?: string | string[];
  /**
   * Standard compose v3+ deploy block. CDS reads `resources.limits` as
   * scheduling estimates. `deploy.replicas` and other Swarm settings are ignored.
   */
  deploy?: {
    resources?: {
      limits?: {
        memory?: string;  // e.g. "512M", "2G"
        cpus?: string;    // e.g. "1.5", "0.5"
      };
    };
  };
  /** CDS extension: simpler alternative to deploy.resources.limits */
  'x-cds-resources'?: ResourceLimits;
}

/**
 * Parse resource limits from a compose service entry.
 *
 * Priority order:
 *   1. `x-cds-resources` extension (our preferred format, numeric)
 *   2. `deploy.resources.limits` (standard compose format, string with units)
 *   3. undefined (no limits)
 *
 * Memory string parsing: "512M" → 512, "2G" → 2048, "1024" → 1024 (bytes → MB rounded).
 * CPU string parsing: "1.5" → 1.5, "0.5" → 0.5.
 *
 * Runtime enforcement requires explicit opt-in via `x-cds-resources`.
 */
export function parseResourceLimits(entry: ComposeServiceEntry): ResourceLimits | undefined {
  // Preferred: x-cds-resources (numeric, unambiguous)
  if (entry['x-cds-resources']) {
    const r = entry['x-cds-resources'];
    if (r.enforceRuntime != null) {
      dockerRuntimeResourceFlags(r);
      if (r.enforceRuntime) return { memoryMB: r.memoryMB, cpus: r.cpus, enforceRuntime: true };
    }
    const result: ResourceLimits = {};
    if (typeof r.memoryMB === 'number' && r.memoryMB > 0) result.memoryMB = Math.floor(r.memoryMB);
    if (typeof r.cpus === 'number' && r.cpus > 0) result.cpus = r.cpus;
    return Object.keys(result).length > 0 ? result : undefined;
  }

  // Fallback: standard compose deploy.resources.limits
  const limits = entry.deploy?.resources?.limits;
  if (!limits) return undefined;

  const result: ResourceLimits = {};
  if (limits.memory) {
    const mb = parseMemoryToMB(limits.memory);
    if (mb !== undefined) result.memoryMB = mb;
  }
  if (limits.cpus) {
    const n = Number(limits.cpus);
    if (Number.isFinite(n) && n > 0) result.cpus = n;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** Convert a compose memory string like "512M" / "2G" / "1024" to MB. */
function parseMemoryToMB(s: string): number | undefined {
  const trimmed = String(s).trim();
  const m = trimmed.match(/^(\d+(?:\.\d+)?)\s*([kKmMgG]?[bB]?)?$/);
  if (!m) return undefined;
  const num = parseFloat(m[1]);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const unit = (m[2] || '').toLowerCase();
  if (unit === '' || unit === 'b') return Math.max(1, Math.round(num / (1024 * 1024)));
  if (unit.startsWith('k')) return Math.max(1, Math.round(num / 1024));
  if (unit.startsWith('m')) return Math.round(num);
  if (unit.startsWith('g')) return Math.round(num * 1024);
  return undefined;
}

/** Result of parsing a full CDS compose file (infra + profiles + env + routing) */
export interface CdsComposeConfig {
  project?: { name?: string; description?: string; repo?: string };
  buildProfiles: Array<{
    id: string;
    name: string;
    dockerImage: string;
    workDir: string;
    containerWorkDir?: string;
    command?: string;
    containerPort: number;
    env?: Record<string, string>;
    cacheMounts?: CacheMount[];
    buildTimeout?: number;
    pathPrefixes?: string[];
    dependsOn?: string[];
    /** Bugbot fix(PR #521 第六轮)— readinessProbe.noHttp 字段(Phase 7 B11)
     *  之前漏写到 CdsComposeConfig 类型,运行时通过 spread 注入,消费方失去类型 */
    readinessProbe?: { path?: string; intervalSeconds?: number; timeoutSeconds?: number; noHttp?: boolean };
    deployModes?: Record<string, DeployModeOverride>;
    resources?: ResourceLimits;
    /** Phase 7 B10 — image entrypoint 覆盖(对齐 BuildProfile.entrypoint) */
    entrypoint?: string;
    /** Phase 7 B17 — 预构建镜像模式(对齐 BuildProfile.prebuiltImage) */
    prebuiltImage?: boolean;
    /** 基础级镜像回退链(对齐 BuildProfile.fallbackImage);裸预构建站点用,无 express mode 也生效 */
    fallbackImage?: string | string[];
    /** 独立命名子域路由；不等同于用户可见 Web 入口。 */
    subdomain?: string;
    /** 用户可见 Web 入口；与 readinessProbe 严格分离。 */
    webEntry?: WebEntryConfig;
  }>;
  envVars: Record<string, string>;
  /**
   * Phase 8 — env 三色 metadata,与 envVars key 对齐。
   * cdscli scan 输出的 x-cds-env-meta 段被解析到这里;运行时由 Project.envMeta 持久化。
   * deploy 路由用此判断哪些 env 是 required 必填(不填则 412 block deploy)。
   */
  envMeta: Record<string, {
    kind: 'auto' | 'required' | 'infra-derived';
    hint?: string;
    requiredGroup?: string;
    requiredOption?: string;
    generate?: 'secret';
  }>;
  infraServices: ComposeServiceDef[];
  routingRules: Array<{
    id: string;
    name: string;
    type: 'header' | 'domain' | 'pattern';
    match: string;
    branch: string;
    priority: number;
    enabled: boolean;
  }>;
}

/**
 * Discover compose files in a directory.
 * Looks for (in order): cds-compose.yml, docker-compose.yml, docker-compose.dev.yml, compose.yml
 */
export function discoverComposeFiles(dir: string): string[] {
  const candidates = [
    'cds-compose.yml',
    'cds-compose.yaml',
    'docker-compose.yml',
    'docker-compose.yaml',
    'docker-compose.dev.yml',
    'docker-compose.dev.yaml',
    'compose.yml',
    'compose.yaml',
  ];

  return candidates
    .map(f => path.join(dir, f))
    .filter(f => fs.existsSync(f));
}

/** Read a compose source from the checkout without following file symlinks. */
export function readRepositoryComposeFile(file: string): string | null {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      return fs.fstatSync(fd).isFile() ? fs.readFileSync(fd, 'utf8') : null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * Parse a compose file and extract infrastructure service definitions.
 *
 * Only services with an `image` field and no relative volume mounts are extracted
 * (services with relative mounts are considered application services).
 */
export function parseComposeFile(filePath: string, options?: {preserveVolumeDeclaration?:boolean}): ComposeServiceDef[] {
  const content = fs.readFileSync(filePath, 'utf-8');
  const doc = yaml.load(content) as ComposeFile | null;

  if (!doc?.services) return [];

  const results: ComposeServiceDef[] = [];

  for (const [serviceId, entry] of Object.entries(doc.services)) {
    // Skip services that use build (they are app services, not infrastructure)
    // Also skip services without an image
    if (!entry.image || entry.build) continue;

    // Skip services with relative volume mounts (app services)
    if (hasRelativeVolumeMount(entry.volumes)) continue;

    if (options?.preserveVolumeDeclaration && Object.hasOwn(entry,'volumes') && !Array.isArray(entry.volumes))
      throw new UnsafeDeploymentStorageError('compose-volume', 'storage-contract-required');

    const containerPort = extractContainerPort(entry.ports);
    if (!containerPort) continue; // No port = not a network service CDS should manage

    const parsed: ComposeServiceDef = {
      id: serviceId,
      name: generateDisplayName(serviceId, entry.image),
      dockerImage: entry.image,
      containerPort,
      volumes: extractVolumes(entry.volumes, entry['x-cds-storage']),
      ...(options?.preserveVolumeDeclaration ? {volumesDeclared:Object.hasOwn(entry,'volumes')} : {}),
      env: extractEnv(entry.environment),

      healthCheck: extractHealthCheck(entry.healthcheck),
      ...(entry.command !== undefined ? { command: entry.command } : {}),
      ...(entry.entrypoint !== undefined ? { entrypoint: entry.entrypoint } : {}),
      ...(entry.restart ? { restartPolicy: entry.restart } : {}),
    };

    results.push(parsed);
  }

  return results;
}

/**
 * Parse an inline compose YAML string (e.g., from import config).
 */
export function parseComposeString(yamlString: string, options?: {preserveVolumeDeclaration?:boolean}): ComposeServiceDef[] {
  const doc = yaml.load(yamlString) as ComposeFile | null;

  if (!doc?.services) return [];

  const results: ComposeServiceDef[] = [];

  for (const [serviceId, entry] of Object.entries(doc.services)) {
    if (!entry.image || entry.build) continue;

    // Skip services with relative mounts (app services)
    if (hasRelativeVolumeMount(entry.volumes)) continue;

    if (options?.preserveVolumeDeclaration && Object.hasOwn(entry,'volumes') && !Array.isArray(entry.volumes))
      throw new UnsafeDeploymentStorageError('compose-volume', 'storage-contract-required');

    const containerPort = extractContainerPort(entry.ports);
    if (!containerPort) continue;

    results.push({
      id: serviceId,
      name: generateDisplayName(serviceId, entry.image),
      dockerImage: entry.image,
      containerPort,
      volumes: extractVolumes(entry.volumes, entry['x-cds-storage']),
      ...(options?.preserveVolumeDeclaration ? {volumesDeclared:Object.hasOwn(entry,'volumes')} : {}),
      env: extractEnv(entry.environment),

      healthCheck: extractHealthCheck(entry.healthcheck),
      ...(entry.command !== undefined ? { command: entry.command } : {}),
      ...(entry.entrypoint !== undefined ? { entrypoint: entry.entrypoint } : {}),
      ...(entry.restart ? { restartPolicy: entry.restart } : {}),
    });
  }

  return results;
}

/**
 * Convert InfraService definitions back to compose YAML format.
 */
export function toComposeYaml(services: InfraService[]): string {
  const compose: Record<string, unknown> = {
    services: {} as Record<string, unknown>,
  };

  const volumeNames = new Set<string>();
  const servicesMap = compose.services as Record<string, unknown>;

  for (const svc of services) {
    const entry: Record<string, unknown> = {
      image: svc.dockerImage,
      ports: [`${svc.containerPort}`],
    };

    // Volumes
    if (svc.volumes.length > 0) {
      entry.volumes = svc.volumes.map(v => {
        const suffix = v.readOnly ? ':ro' : '';
        return `${v.name}:${v.containerPath}${suffix}`;
      });
      for (const v of svc.volumes) {
        // Only named volumes go into the top-level volumes section
        if (v.type !== 'bind') volumeNames.add(v.name);
      }
    }

    // Container env
    const bindings = Object.fromEntries(svc.volumes.filter(v => v.storage).map(v => [v.containerPath, structuredClone(v.storage!)]));
    if (Object.keys(bindings).length) entry['x-cds-storage'] = bindings;

    if (Object.keys(svc.env).length > 0) {
      entry.environment = { ...svc.env };
    }

    // Health check
    if (svc.healthCheck) {
      entry.healthcheck = {
        test: svc.healthCheck.command,
        interval: `${svc.healthCheck.interval}s`,
        retries: svc.healthCheck.retries,
      };
    }

    // 2026-05-28:command / entrypoint 必须随 InfraService 一起出回 yaml,
    // 否则 export 后再 import 会丢失启动命令(minio 灾难复现路径)。
    if (svc.command !== undefined) {
      entry.command = svc.command;
    }
    if (svc.entrypoint !== undefined) {
      entry.entrypoint = svc.entrypoint;
    }

    servicesMap[svc.id] = entry;
  }

  // Add named volumes
  if (volumeNames.size > 0) {
    const volumes: Record<string, null> = {};
    for (const name of volumeNames) volumes[name] = null;
    compose.volumes = volumes;
  }

  return yaml.dump(compose, { lineWidth: 120, noRefs: true, sortKeys: false });
}

/**
 * Parse a full CDS compose YAML.
 *
 * Detection:
 * - Services with relative volume mounts (./xxx:/path) → app services (BuildProfile)
 * - Services without relative mounts → infra services
 * - `x-cds-env` / `x-cds-routing` extensions are supported for global config
 *
 * Returns null if the YAML can't be parsed as a CDS compose file.
 */
export function parseCdsCompose(yamlString: string): CdsComposeConfig | null {
  const doc = yaml.load(yamlString) as ComposeFile | null;
  if (!doc) return null;

  const hasCdsExtensions = doc['x-cds-env'] || doc['x-cds-env-meta'] || doc['x-cds-project'] || doc['x-cds-routing'] || doc['x-cds-deploy-modes'];

  // Check for app services. Three signals (any one wins):
  //   1. Relative volume mount (./xxx:/path) — definite app source mount
  //   2. `build:` directive WITHOUT a docker healthcheck — built-from-source app
  //
  // Bugbot fix(PR #521 第十一轮 Bug 3)— 之前"任何 build: 都算 app"
  // 误判 `build: ./custom-postgres`(带 extensions 的 postgres 镜像)这类
  // 自建 infra 为 app。docker healthcheck 是 infra 的强信号(DB/MQ 用 pg_isready
  // / nc 之类的 readiness 命令),app 服务通常用 cds.readiness-path 走 HTTP probe,
  // 不会写 docker-level healthcheck。
  const hasAppServices = doc.services
    ? Object.values(doc.services).some(entry => isAppServiceCandidate(entry))
    : false;

  // Need at least CDS extensions or app services to be a CDS compose file
  if (!hasCdsExtensions && !hasAppServices) return null;

  return parseStandardCompose(doc);
}

/**
 * Standard compose parser — auto-detects app vs infra services.
 *
 * Classification rules:
 * - Service with relative volume mount (./xxx:/path) → app service (BuildProfile)
 * - Service without relative mount → infra service
 * - `depends_on` → startup ordering
 * - `labels.cds.path-prefix` → proxy routing
 * - App `environment` may use `${CDS_<SERVICE>_PORT}` for dynamic port injection
 */
function parseStandardCompose(doc: ComposeFile): CdsComposeConfig {
  const buildProfiles: CdsComposeConfig['buildProfiles'] = [];
  const infraServices: ComposeServiceDef[] = [];
  // 命名子域唯一性:两个 service 抢同一个 cds.subdomain 会让 `<slug>-<sub>` host 路由非确定地
  // 指向其中之一。与 PUT /branches/:id/extra-services 的去重保持一致——首个占用者保留,后续重复者
  // 丢弃其 subdomain(降级为无命名 URL,仍可走主域名路径前缀),解析不阻断。
  const seenSubdomains = new Set<string>();

  if (doc.services) {
    for (const [serviceId, entry] of Object.entries(doc.services)) {
      // Bugbot fix(PR #521 第十轮 Bug 1)— 接受仅有 build: 指令的服务作为
      // 应用服务。标准 docker-compose.yml 里 `build: ./backend` 不写 `image:`
      // 是常见写法(compose 自动生成镜像),之前 `if (!entry.image) continue;`
      // 会把这类服务静默丢掉,导致 import 出"无可识别 app service"。
      const hasBuild = !!entry.build;
      if (!entry.image && !hasBuild) continue;

      // Bugbot fix(PR #521 第十一轮 Bug 3)— isAppServiceCandidate 把
      // build + healthcheck 的自建 infra 留在 infra 分支(custom postgres 等)。
      if (isAgentRuntimeSidecarService(serviceId, entry)) {
        continue;
      }
      const isAppService = isAppServiceCandidate(entry);

      if (isAppService) {
        // App service — extract as BuildProfile
        const relMount = findRelativeMount(entry.volumes);
        const containerPort = extractContainerPort(entry.ports) || 8080;
        const labels = extractLabels(entry.labels);
        const pathPrefix = labels['cds.path-prefix'];
        // 探活路径不该进公网路由（plan.cds.service-relations 第一批）：这里只告警、原样保留，
        // 让拓扑体检（topology-lint）能按 error 报出并阻断导入；解析器若静默剔除，体检就看不见了。
        const probePrefixes = (pathPrefix || '').split(',').map((x) => x.trim()).filter((x) => x && x !== '/' && isProbePrefix(x));
        if (probePrefixes.length > 0) {
          console.warn(`[compose-parser] service "${serviceId}" 的 cds.path-prefix 含探活路径 ${probePrefixes.join('、')}，探活只走 cds.readiness-path，导入会被体检阻断`);
        }
        // cds.calls：显式声明「我调用哪些服务」（环境变量推不出调用关系时用）。逗号分隔的服务 id。
        const callsRaw = (labels['cds.calls'] || '').trim();
        const calls = callsRaw ? Array.from(new Set(callsRaw.split(',').map((x) => x.trim()).filter(Boolean))) : undefined;
        const dependsOn = extractDependsOn(entry.depends_on);
        const command = extractCommand(entry.command);

        // Readiness probe from compose label
        // Phase 7 fix(B11):新增 cds.no-http-readiness label,触发 noHttp 模式
        // (后台 worker / job runner / queue consumer 等不监听 HTTP 的 service)
        const readinessPath = labels['cds.readiness-path'];
        const readinessTimeout = labels['cds.readiness-timeout'];
        const readinessInterval = labels['cds.readiness-interval'];
        const readinessNoHttp = labels['cds.no-http-readiness'];
        const noHttpEnabled = readinessNoHttp === 'true' || readinessNoHttp === '1';
        const hasAnyReadinessConfig = readinessPath || noHttpEnabled || readinessTimeout || readinessInterval;
        const readinessProbe = hasAnyReadinessConfig ? {
          ...(readinessPath ? { path: readinessPath } : {}),
          ...(readinessTimeout ? { timeoutSeconds: parseInt(readinessTimeout, 10) } : {}),
          ...(readinessInterval ? { intervalSeconds: parseInt(readinessInterval, 10) } : {}),
          ...(noHttpEnabled ? { noHttp: true } : {}),
        } : undefined;

        // Phase 7 fix(B10):cds.entrypoint label → BuildProfile.entrypoint
        const entrypoint = labels['cds.entrypoint'];
        // Phase 7 fix(B17):cds.prebuilt-image label → BuildProfile.prebuiltImage
        const prebuilt = labels['cds.prebuilt-image'];
        const prebuiltImage = prebuilt === 'true' || prebuilt === '1';
        // 用户可见入口必须由 cds.web-entry-* 明确声明。readinessPath 只用于
        // 机器探活，绝不能再被复用成用户点击后的落点。
        const webEntry = parseWebEntryLabels(labels);
        const hasWebEntryLabels = Object.keys(labels).some((key) => key.startsWith('cds.web-entry-'));
        if (hasWebEntryLabels && !webEntry) {
          console.warn(`[compose-parser] service "${serviceId}" 的 cds.web-entry-* 声明不完整或指向探活路径，已忽略用户入口`);
        }
        // cds.role label → BuildProfile.role：显式服务角色（web / api / worker）。非法值忽略并告警，
        // 交给 service-graph 按路由事实 + 服务名推断（画布会标「推断」）。
        const roleRaw = (labels['cds.role'] || '').trim().toLowerCase();
        const role = (SERVICE_ROLES as readonly string[]).includes(roleRaw) ? (roleRaw as ServiceRole) : undefined;
        if (roleRaw && !role) {
          console.warn(`[compose-parser] service "${serviceId}" 的 cds.role "${roleRaw}" 不在 ${SERVICE_ROLES.join(' / ')} 之内，已忽略，改为自动推断`);
        }
        // cds.build-scope label → BuildProfile.buildScope（逗号分隔）。
        //
        // 此前只有 `x-cds-deploy-modes.<svc>.<mode>.buildScope` 能声明构建输入范围，
        // 于是没有部署模式的服务（比如自托管项目那个唯一的 cds 服务）根本没地方声明。
        // 而项目级作用域取的正是名下全部服务 buildScope 的并集 —— 声明不了，作用域就
        // 恒为空、恒等于全通配，一仓多项目分发之后每个 push 都会把它重编一遍。
        // 语义与 mode 级完全一致，归一化同样交给 normalizeBuildScope（拒收仓库根等价物）。
        const buildScopeRaw = labels['cds.build-scope'];
        const buildScope = normalizeBuildScope(
          buildScopeRaw ? buildScopeRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
        );

        // cds.subdomain label → BuildProfile.subdomain:该服务获得 `<previewSlug>-<subdomain>.<root>`
        // 命名 URL(独立入口,不埋在主应用路径下)。须单 DNS label,非法值忽略(不阻断解析)。
        const subdomainRaw = labels['cds.subdomain'];
        let subdomain = subdomainRaw && isValidServiceSubdomain(subdomainRaw.trim().toLowerCase())
          ? subdomainRaw.trim().toLowerCase()
          : undefined;
        if (subdomain) {
          if (seenSubdomains.has(subdomain)) {
            // 重复:已被前一个 service 占用,本 service 丢弃命名子域(避免 host 路由冲突)。
            console.warn(`[compose-parser] cds.subdomain "${subdomain}" 被多个 service 声明,service "${serviceId}" 的重复值已忽略`);
            subdomain = undefined;
          } else {
            seenSubdomains.add(subdomain);
          }
        }

        // Bugbot fix(PR #521 第十轮 Bug 1)— build: 指令兜底:
        // - dockerImage 缺失时合成 "cds-build-<id>:latest" 占位(CDS 实际从
        //   build context 用 Dockerfile 重新构建,这只是 BuildProfile 的标签)
        // - workDir 优先 relative mount → build.context → '.'
        const buildContext = extractBuildContext(entry.build);
        const dockerImage = entry.image || `cds-build-${serviceId}:latest`;
        const workDir = relMount?.hostPath || buildContext || '.';

        buildProfiles.push({
          id: serviceId,
          name: serviceId,
          dockerImage,
          workDir,
          containerWorkDir: entry.working_dir || '/app',
          command: command || undefined,
          containerPort,
          env: extractEnv(entry.environment),
          pathPrefixes: pathPrefix ? pathPrefix.split(',').map(s => s.trim()) : undefined,
          dependsOn: dependsOn.length > 0 ? dependsOn : undefined,
          cacheMounts: extractCacheMounts(entry.volumes, entry['x-cds-storage'], relMount),
          readinessProbe,
          resources: parseResourceLimits(entry),
          ...(entrypoint !== undefined ? { entrypoint } : {}),
          // 显式 false 也必须保留。pending-import 对既有 profile 做 merge；如果旧配置曾是
          // 预构建站点而新 Compose 改回源码模式，省略 false 会让旧 true 永久残留，最终
          // runService 跳过源码挂载，容器以 "can't cd to /repo/..." 退出。
          ...(prebuilt !== undefined ? { prebuiltImage } : {}),
          // 基础级 fallbackImage(裸预构建站点):base service 上直接声明的回退链带到 profile,
          // 使无 express deployMode 的站点(如 llmgw-web)也能逐级回退 sha → branch-<slug> → branch-main。
          ...(entry.fallbackImage ? { fallbackImage: entry.fallbackImage } : {}),
          ...(subdomain ? { subdomain } : {}),
          ...(webEntry ? { webEntry } : {}),
          ...(role ? { role } : {}),
          ...(calls && calls.length ? { calls } : {}),
          ...(buildScope ? { buildScope } : {}),
        });
      } else {
        // Infra service — no source mount, possibly built-from-source custom
        // infra (build + healthcheck path from Bugbot 第十一轮 Bug 3).
        if (!entry.image && !entry.build) continue;
        const containerPort = extractContainerPort(entry.ports);
        if (!containerPort) continue;
        // Build-only custom infra gets a synthetic dockerImage label, same as
        // the app-side build-only handling (Bugbot 第十轮 Bug 1)。
        const infraImage = entry.image || `cds-build-${serviceId}:latest`;

        infraServices.push({
          id: serviceId,
          name: generateDisplayName(serviceId, infraImage),
          dockerImage: infraImage,
          containerPort,
          volumes: extractVolumes(entry.volumes, entry['x-cds-storage']),
          env: extractEnv(entry.environment),

          healthCheck: extractHealthCheck(entry.healthcheck),
          ...(entry.command !== undefined ? { command: entry.command } : {}),
          ...(entry.entrypoint !== undefined ? { entrypoint: entry.entrypoint } : {}),
          ...(entry.restart ? { restartPolicy: entry.restart } : {}),
        });
      }
    }
  }

  // Attach deploy modes from x-cds-deploy-modes extension
  const deployModesConfig = doc['x-cds-deploy-modes'];
  if (deployModesConfig) {
    for (const bp of buildProfiles) {
      const modes = deployModesConfig[bp.id];
      if (!modes) continue;
      const parsed: Record<string, DeployModeOverride> = {};
      for (const [modeId, mode] of Object.entries(modes)) {
        parsed[modeId] = {
          label: mode.label || modeId,
          command: mode.command,
          dockerImage: deployModeImage(mode, true),
          env: mode.env,
          ...(mode.staticWeb !== undefined ? { staticWeb: parseStaticWeb(mode.staticWeb) } : {}),
          ...(mode.prebuilt !== undefined ? { prebuilt: mode.prebuilt === true || (mode.prebuilt as unknown) === 'true' } : {}),
          ...(mode.containerPort !== undefined ? { containerPort: Number(mode.containerPort) } : {}),
          ...(mode.fallbackImage ? { fallbackImage: mode.fallbackImage } : {}),
          // CI 构建输入范围：不是运行时挂载目录（后者常是整仓 `.`，见
          // prebuilt-reuse.normalizeBuildScope 的注释）。未声明即不复用。
          ...(Array.isArray(mode.buildScope) ? { buildScope: mode.buildScope.map(String) } : {}),
        };
      }
      bp.deployModes = parsed;
    }
  }

  // Extract optional CDS extensions (routing/env)
  const envVars: Record<string, string> = doc['x-cds-env'] ? { ...doc['x-cds-env'] } : {};
  // Phase 8 — env 三色 metadata
  const envMeta: Record<string, {
    kind: 'auto' | 'required' | 'infra-derived';
    hint?: string;
    requiredGroup?: string;
    requiredOption?: string;
    generate?: 'secret';
  }> = {};
  if (doc['x-cds-env-meta']) {
    for (const [key, meta] of Object.entries(doc['x-cds-env-meta'])) {
      const rawKind = (meta?.kind || 'auto').toLowerCase();
      const kind: 'auto' | 'required' | 'infra-derived' =
        rawKind === 'required' || rawKind === 'infra-derived' ? rawKind : 'auto';
      envMeta[key] = {
        kind,
        ...(meta?.hint ? { hint: meta.hint } : {}),
        ...(meta?.requiredGroup ? { requiredGroup: String(meta.requiredGroup) } : {}),
        ...(meta?.requiredOption ? { requiredOption: String(meta.requiredOption) } : {}),
        ...(String(meta?.generate || '').toLowerCase() === 'secret' ? { generate: 'secret' as const } : {}),
      };
    }
  }
  const routingRules = parseRoutingRules(doc);

  return {
    project: doc['x-cds-project'],
    buildProfiles,
    envVars,
    envMeta,
    infraServices,
    routingRules,
  };
}

/**
 * Export full CDS config as a standard compose YAML.
 * App services are compose entries with relative volume mounts.
 * Infra services are standard compose entries.
 */
export function toCdsCompose(
  profiles: BuildProfile[],
  envVars: Record<string, string>,
  infraServices: InfraService[],
  routingRules: RoutingRule[],
): string {
  const doc: Record<string, unknown> = {};
  const servicesMap: Record<string, Record<string, unknown>> = {};
  const volumeNames = new Set<string>();

  // App services from profiles
  for (const p of profiles) {
    const entry: Record<string, unknown> = {
      image: p.dockerImage,
    };

    // 预构建镜像站点(prebuiltImage)无源码,不写 working_dir / 源码 volume mount ——
    // 否则 round-trip 会给纯 image 站点合成假的 `.:/app` mount(re-parse 靠 volume 反被
    // 归类为源码 app,虽仍是 app profile 但语义漂移)。prebuilt profile 靠 cds.prebuilt-image
    // label + cds.subdomain 被 isAppServiceCandidate 识别,不需要源码 mount。
    const isPrebuiltSite = p.prebuiltImage === true;

    // working_dir
    const containerWorkDir = p.containerWorkDir || '/app';
    if (!isPrebuiltSite) {
      entry.working_dir = containerWorkDir;
    }

    // volumes: relative mount for source + cache mounts(prebuilt 站点跳过源码 mount)
    const volumes: string[] = [];
    if (!isPrebuiltSite) {
      const workDir = p.workDir === '.' ? '.' : `./${p.workDir.replace(/^\.\//, '')}`;
      volumes.push(`${workDir}:${containerWorkDir}`);
    }
    if (p.cacheMounts) {
      for (const cm of p.cacheMounts) {
        volumes.push(`${cm.hostPath}:${cm.containerPath}${cm.readOnly ? ':ro' : ''}`);
        // Named volumes need top-level declaration
        if (cm.kind === 'volume' || (!cm.kind && !cm.hostPath.startsWith('/') && !cm.hostPath.startsWith('.'))) {
          volumeNames.add(cm.hostPath);
        }
      }
    }
    const bindings = Object.fromEntries((p.cacheMounts || []).filter(cm => cm.storage).map(cm => [cm.containerPath, structuredClone(cm.storage!)]));
    if (Object.keys(bindings).length) entry['x-cds-storage'] = bindings;
    if (volumes.length > 0) {
      entry.volumes = volumes;
    }

    // ports
    entry.ports = [`${p.containerPort}`];

    // fallbackImage(基础级回退链)round-trip:裸预构建站点在 base service 上带回退链。
    if (p.fallbackImage) {
      entry.fallbackImage = p.fallbackImage;
    }

    // command
    if (p.command) {
      entry.command = p.command;
    }

    // depends_on
    if (p.dependsOn && p.dependsOn.length > 0) {
      const depsMap: Record<string, { condition: string }> = {};
      for (const dep of p.dependsOn) {
        // If the dependency has a healthcheck, use service_healthy
        const infraSvc = infraServices.find(s => s.id === dep);
        const condition = infraSvc?.healthCheck ? 'service_healthy' : 'service_started';
        depsMap[dep] = { condition };
      }
      entry.depends_on = depsMap;
    }

    // environment
    if (p.env && Object.keys(p.env).length > 0) {
      entry.environment = { ...p.env };
    }

    // labels (path prefix + readiness probe)
    const entryLabels: Record<string, string> = {};
    if (p.pathPrefixes && p.pathPrefixes.length > 0) {
      entryLabels['cds.path-prefix'] = p.pathPrefixes.join(',');
    }
    if (p.readinessProbe?.path) {
      entryLabels['cds.readiness-path'] = p.readinessProbe.path;
      if (p.readinessProbe.timeoutSeconds) entryLabels['cds.readiness-timeout'] = String(p.readinessProbe.timeoutSeconds);
      if (p.readinessProbe.intervalSeconds) entryLabels['cds.readiness-interval'] = String(p.readinessProbe.intervalSeconds);
    }
    // Phase 7 fix(B11):noHttp 标志 → cds.no-http-readiness label(round-trip)
    if (p.readinessProbe?.noHttp) {
      entryLabels['cds.no-http-readiness'] = 'true';
    }
    // Phase 7 fix(B10):entrypoint → cds.entrypoint label(round-trip)
    if (p.entrypoint !== undefined) {
      entryLabels['cds.entrypoint'] = p.entrypoint;
    }
    // subdomain → cds.subdomain label(round-trip):命名子域 URL 元数据,导出/重导入不丢。
    if (p.subdomain) {
      entryLabels['cds.subdomain'] = p.subdomain;
    }
    // 用户入口元数据单独 round-trip，禁止从 readinessProbe 反推。
    if (p.webEntry) {
      entryLabels['cds.web-entry-name'] = p.webEntry.name;
      entryLabels['cds.web-entry-path'] = p.webEntry.path;
      if (p.webEntry.primary) entryLabels['cds.web-entry-primary'] = 'true';
    }
    // 显式角色 round-trip（推断结果不回写：那是运行时算出来的，不是配置）。
    if (p.role) {
      entryLabels['cds.role'] = p.role;
    }
    if (p.calls && p.calls.length > 0) {
      entryLabels['cds.calls'] = p.calls.join(',');
    }
    // Phase 7 fix(B17):prebuiltImage → cds.prebuilt-image label(round-trip)
    if (p.prebuiltImage) {
      entryLabels['cds.prebuilt-image'] = 'true';
    }
    if (Object.keys(entryLabels).length > 0) {
      entry.labels = entryLabels;
    }

    servicesMap[p.id] = entry;
  }

  // Infra services
  for (const svc of infraServices) {
    const entry: Record<string, unknown> = {
      image: svc.dockerImage,
      ports: [`${svc.containerPort}`],
    };

    if (svc.volumes.length > 0) {
      entry.volumes = svc.volumes.map(v => {
        const suffix = v.readOnly ? ':ro' : '';
        return `${v.name}:${v.containerPath}${suffix}`;
      });
      for (const v of svc.volumes) {
        if (v.type !== 'bind') volumeNames.add(v.name);
      }
    }

    const bindings = Object.fromEntries(svc.volumes.filter(v => v.storage).map(v => [v.containerPath, structuredClone(v.storage!)]));
    if (Object.keys(bindings).length) entry['x-cds-storage'] = bindings;

    if (Object.keys(svc.env).length > 0) {
      entry.environment = { ...svc.env };
    }

    if (svc.healthCheck) {
      entry.healthcheck = {
        test: svc.healthCheck.command,
        interval: `${svc.healthCheck.interval}s`,
        retries: svc.healthCheck.retries,
      };
    }

    // Codex review(PR #684, P2):infra 的 command / entrypoint / restartPolicy 必须
    // 随 toCdsCompose 出回 yaml,否则 /api/export-config 导出再 import 会丢启动命令
    // (minio/elasticsearch 崩溃循环复现路径)以及 restart 策略。与上面 standalone
    // infra exporter 的修复对齐,这里是项目级全量导出路径,之前漏了。
    if (svc.command !== undefined) {
      entry.command = svc.command;
    }
    if (svc.entrypoint !== undefined) {
      entry.entrypoint = svc.entrypoint;
    }
    if (svc.restartPolicy) {
      entry.restart = svc.restartPolicy;
    }

    servicesMap[svc.id] = entry;
  }

  if (Object.keys(servicesMap).length > 0) {
    doc.services = servicesMap;
  }

  // Optional x-cds-env (useful for global shared env vars)
  if (Object.keys(envVars).length > 0) {
    doc['x-cds-env'] = { ...envVars };
  }

  // Optional x-cds-deploy-modes
  type DeployModeYaml = { label: string; command?: string; image?: string; env?: Record<string, string>; prebuilt?: boolean; containerPort?: number; fallbackImage?: string | string[]; staticWeb?: StaticWebConfig };
  const deployModesOut: Record<string, Record<string, DeployModeYaml>> = {};
  for (const p of profiles) {
    if (p.deployModes && Object.keys(p.deployModes).length > 0) {
      const modes: Record<string, DeployModeYaml> = {};
      for (const [modeId, mode] of Object.entries(p.deployModes)) {
        const image = deployModeImage(mode, true);
        modes[modeId] = {
          label: mode.label,
          ...(mode.staticWeb ? { staticWeb: mode.staticWeb } : {}),
          ...(mode.command ? { command: mode.command } : {}),
          ...(image ? { image } : {}),
          ...(mode.env ? { env: mode.env } : {}),
          ...(mode.prebuilt ? { prebuilt: true } : {}),
          ...(mode.containerPort !== undefined ? { containerPort: mode.containerPort } : {}),
          ...(mode.fallbackImage ? { fallbackImage: mode.fallbackImage } : {}),
          // CI 构建输入范围：不是运行时挂载目录（后者常是整仓 `.`，见
          // prebuilt-reuse.normalizeBuildScope 的注释）。未声明即不复用。
          ...(Array.isArray(mode.buildScope) ? { buildScope: mode.buildScope.map(String) } : {}),
        };
      }
      deployModesOut[p.id] = modes;
    }
  }
  if (Object.keys(deployModesOut).length > 0) {
    doc['x-cds-deploy-modes'] = deployModesOut;
  }

  // Optional x-cds-routing
  if (routingRules.length > 0) {
    doc['x-cds-routing'] = routingRules.map(r => ({
      id: r.id,
      name: r.name,
      type: r.type,
      match: r.match,
      branch: r.branch,
      priority: r.priority,
      enabled: r.enabled,
    }));
  }

  // Named volumes
  if (volumeNames.size > 0) {
    const volumes: Record<string, null> = {};
    for (const name of volumeNames) volumes[name] = null;
    doc.volumes = volumes;
  }

  return yaml.dump(doc, { lineWidth: 120, noRefs: true, sortKeys: false });
}

/**
 * Resolve ${VAR} env var templates in a value string.
 * Lookup order: cdsVars → process.env (host) → default → empty string.
 * Supports ${VAR} and ${VAR:-default} syntax.
 *
 * 嵌套展开(2026-05-01,Phase 1 fix):cdsVars 里的值如果本身含 ${VAR},
 * 必须先展开成最终值,然后才用来替换 env。否则会出现下面的现象:
 *   cdsVars.MONGO_PASSWORD = "secret"
 *   cdsVars.MONGODB_URL    = "mongodb://${MONGO_USER}:${MONGO_PASSWORD}@host"
 *   env.DATABASE_URL       = "${MONGODB_URL}"
 *
 *   单次替换 → DATABASE_URL = "mongodb://${MONGO_USER}:${MONGO_PASSWORD}@host"  ❌
 *   嵌套展开 → DATABASE_URL = "mongodb://root:secret@host"                      ✓
 *
 * 用 fixed-point iteration:迭代展开 cdsVars 自身,直到稳定或达到 8 次上限
 * (8 次足够覆盖任何合理的引用深度,防止循环引用造成无限循环)。
 */
// #753：除 ${VAR} / ${VAR:-default} 外，还要识别 POSIX 的
//   ${VAR:?msg}（必填，无默认）、${VAR:=default}（默认并回填）、${VAR:+alt}（已设置才用 alt）。
// group1=变量名，group2=操作符（- = ? +，可选），group3=操作数（可选）。
export const ENV_TEMPLATE_RE = /\$\{(\w+)(?::([-=?+])([^}]*))?\}/g;
const MAX_ENV_RESOLVE_ITERATIONS = 8;

/**
 * 计算某个 `${VAR:op...}` 模板在「变量未设置」时应展开成的默认值。
 *   - `:-` / `:=` → 提供默认值（操作数），未设置时用它
 *   - `:+`        → 未设置时展开为空串（不算缺失，也不算必填）
 *   - `:?` 或无操作符（`${VAR}`）→ 无默认（必填，未设置即缺失）
 * 返回 undefined 表示「无默认值」（供 missing 判定用）。
 */
export function envTemplateDefault(op: string | undefined, operand: string | undefined): string | undefined {
  if (op === '-' || op === '=') return operand ?? '';
  if (op === '+') return '';
  return undefined;
}

function singlePassResolve(
  value: string | number | boolean | null | undefined,
  vars: Record<string, string>,
): string {
  // Phase 6 fix(2026-05-01):InfraService.env 来自 yaml/state,某些 caller
  // 可能传入非 string(yaml 解析把 `5432` 当 number,bool,或 undefined),
  // 直接 .replace() 会炸 "value.replace is not a function"。统一 stringify。
  if (value === null || value === undefined) return '';
  const s = typeof value === 'string' ? value : String(value);
  return s.replace(ENV_TEMPLATE_RE, (_match, name, op, operand) => {
    const currentValue = vars[name] ?? process.env[name];
    const hasNonEmptyValue = currentValue !== undefined && currentValue !== '';
    if (op === '-') return hasNonEmptyValue ? currentValue : (operand ?? '');
    if (op === '=') {
      if (hasNonEmptyValue) return currentValue;
      const assignedValue = operand ?? '';
      vars[name] = assignedValue;
      return assignedValue;
    }
    if (op === '+') return hasNonEmptyValue ? (operand ?? '') : '';
    if (op === '?') return hasNonEmptyValue ? currentValue : '';
    return currentValue ?? '';
  });
}

/** 把 cdsVars 自身做 fixed-point 展开,直到所有值都不再含 ${VAR}(或达上限)。
 *  Phase 6 fix(2026-05-01):入参 record 的 value 可能不是 string(yaml 解析
 *  把 `5432` 当 number 等),先归一化成 string 再迭代。 */
function expandVarsToFixedPoint(cdsVars: Record<string, unknown>): Record<string, string> {
  let current: Record<string, string> = {};
  for (const [k, v] of Object.entries(cdsVars)) {
    current[k] = v === null || v === undefined ? '' : (typeof v === 'string' ? v : String(v));
  }
  for (let i = 0; i < MAX_ENV_RESOLVE_ITERATIONS; i++) {
    const next: Record<string, string> = {};
    let changed = false;
    for (const [k, v] of Object.entries(current)) {
      const resolved = singlePassResolve(v, current);
      next[k] = resolved;
      if (resolved !== v) changed = true;
    }
    current = next;
    if (!changed) return current;
  }
  // 达到上限仍在变(几乎肯定循环引用),返回当前结果 + warn
  // 这里 console.warn,调用方(container.ts)会看到日志线索
  // eslint-disable-next-line no-console
  console.warn('[env-resolve] reached max iterations, possible circular ${VAR} reference');
  return current;
}

export function resolveEnvTemplates(
  env: Record<string, string>,
  cdsVars: Record<string, string>,
): Record<string, string> {
  const expandedVars = expandVarsToFixedPoint(cdsVars);
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    result[key] = singlePassResolve(value, expandedVars);
  }
  return result;
}

/**
 * Expand `${VAR}` references inside a yaml `command:` / `entrypoint:` value
 * using the project's customEnv as lookup table. Mirrors what
 * resolveEnvTemplates does for env, so a yaml line like
 *   command: redis-server --requirepass ${CDS_REDIS_PASSWORD}
 * doesn't reach `docker run` as a literal `${CDS_REDIS_PASSWORD}` (which
 * the host shell then expands to empty because the CDS process env has no
 * such variable, leaving redis with `--requirepass ` and no value).
 *
 * Returns the same shape as the input: undefined → undefined,
 * string → string, string[] → string[].
 */
export function resolveCommandTemplate(
  cmd: string | string[] | undefined,
  cdsVars: Record<string, string> | undefined,
): string | string[] | undefined {
  if (cmd === undefined || !cdsVars) return cmd;
  const expandedVars = expandVarsToFixedPoint(cdsVars);
  if (Array.isArray(cmd)) return cmd.map((c) => singlePassResolve(c, expandedVars));
  return singlePassResolve(cmd, expandedVars);
}

// ── Internal helpers ──

/**
 * 已知的"基础设施初始化脚本/配置"挂载目标前缀。挂到这些路径的相对路径
 * **不**应被判定为"应用源码挂载"(否则 mysql 这种带 init.sql 的 infra 会
 * 被误归类成 app)。Phase 6(2026-05-01)契约测试触发的真 bug 修复。
 */
const INIT_SCRIPT_TARGET_PREFIXES = [
  '/docker-entrypoint-initdb.d/',  // mysql / postgres / mongodb 标准初始化目录
  '/etc/',                          // 通用配置(redis.conf 等)
  '/usr/local/etc/',                // 通用配置变种
  '/init/',                         // 自定义 init 脚本约定路径
];

/**
 * 已知的"配置/初始化"文件扩展名。源路径以这些扩展名结尾的相对路径,
 * 一律不算"应用源码挂载"(它们是单文件配置/脚本,不是源码目录)。
 */
const CONFIG_FILE_EXT_RE = /\.(sql|conf|cnf|ini|json|ya?ml|env|sh|properties|xml|toml)$/i;

/**
 * Check if a service has any relative volume mounts (./xxx:/path) — indicates app service.
 *
 * Phase 6 fix(2026-05-01): 排除单文件 init 脚本/配置类挂载。
 * 真实场景:
 *   mysql 服务挂 ./init.sql:/docker-entrypoint-initdb.d/init.sql:ro
 *   旧逻辑:任意相对挂载 → 当 app → mysql 不被识别为 infra → CDS 部署炸
 *   新逻辑:排除 init script target + 排除以 .sql/.conf/.json 等结尾的源 → mysql 仍是 infra
 *
 * 判定剩下的"真"app 源码挂载:目录形式相对路径 + 目标不是 init/config 路径。
 */
function hasRelativeVolumeMount(volumes?: string[]): boolean {
  if (!volumes) return false;
  // Check every mount: an earlier ordinary source mount must not hide a later data bind.
  let found = false;
  for (const mount of volumes) if (isAppSourceMount(mount)) found = true;
  return found;
}

/** 单个挂载条目是不是"应用源码"挂载(排除 init / 配置文件)。 */
function isAppSourceMount(v: string): boolean {
  const parts = v.split(':');
  const source = parts[0];
  const target = parts[1] || '';
  if (!source.startsWith('./') && source !== '.') return false;
  // 1. 目标路径是已知 init script 目录 → infra 初始化挂载,不算 app source
  if (INIT_SCRIPT_TARGET_PREFIXES.some(t => target.startsWith(t))) return false;
  // 2. 源路径以单文件配置扩展名结尾 → 单文件挂载,不算 app source
  if (CONFIG_FILE_EXT_RE.test(source)) return false;
  if (target && isReservedPersistentTarget(target)) {
    throw new UnsafeDeploymentStorageError('compose-bind', 'ambiguous-compose-data-bind');
  }
  return true;
}

/** Find the first relative volume mount and return host/container paths.
 *  Phase 6 fix(2026-05-01):跳过 init 脚本/配置类挂载,只取真正的"源码"挂载。
 */
function findRelativeMount(volumes?: string[]): { hostPath: string; containerPath: string } | null {
  if (!volumes) return null;
  for (const v of volumes) {
    if (!isAppSourceMount(v)) continue;
    const parts = v.split(':');
    if (parts.length < 2) continue;
    const source = parts[0];
    // Normalize: ./prd-api → prd-api, . → .
    const hostPath = source === '.' ? '.' : source.replace(/^\.\//, '');
    return { hostPath, containerPath: parts[1] };
  }
  return null;
}

/**
 * App-service classification (Bugbot fix PR #521 第十一轮 Bug 3).
 *
 * A service is treated as an app when:
 *   - it mounts source code (./xxx:/path) — definite signal, OR
 *   - it has a `build:` directive AND no docker-level healthcheck
 *
 * `healthcheck:` in compose is the conventional signal that the service
 * is a stateful runtime that needs readiness probing via a CLI command
 * (pg_isready, redis-cli ping, mongosh, rabbitmq-diagnostics). App
 * services typically rely on CDS's HTTP readiness via cds.readiness-path
 * label, so they do not write docker-level healthcheck.
 *
 * This catches the `build: ./custom-postgres` pattern (a postgres image
 * with extra extensions) and keeps it on the infra path so CDS gives it
 * the readiness probe + cross-branch sharing it expects.
 */
function isAppServiceCandidate(entry: ComposeServiceEntry): boolean {
  if (hasRelativeVolumeMount(entry.volumes)) return true;
  // 预构建镜像站点(llmgw/web 这类纯 nginx 前端):无源码 mount、无 build:,只有 image +
  // cds.prebuilt-image label,由 CI 出镜像、CDS docker-PULL。若不识别为 app 会被丢弃(既非 app
  // 也非 infra,无端口/无 build 直接 continue),命名子域永不发布。判定:image + 真值 prebuilt-image
  // label + (cds.subdomain 或 cds.path-prefix) → 是一个有对外路由的预构建 app 站点。
  const labels = extractLabels(entry.labels);
  const prebuilt = labels['cds.prebuilt-image'];
  const isPrebuilt = prebuilt === 'true' || prebuilt === '1';
  const hasRoute = !!labels['cds.subdomain'] || !!labels['cds.path-prefix'];
  if (entry.image && isPrebuilt && hasRoute) return true;
  if (!entry.build) return false;
  // Has build but ALSO has docker healthcheck → treat as custom infra
  const hasDockerHealthcheck = !!entry.healthcheck && (entry.healthcheck.test !== undefined);
  return !hasDockerHealthcheck;
}

/**
 * Agent runtime sidecars are execution-pool infrastructure, not branch app
 * services. If imported as a normal BuildProfile, every app branch inherits a
 * claude-agent-sdk runtime container and MAP/main gets polluted.
 */
function isAgentRuntimeSidecarService(serviceId: string, entry: ComposeServiceEntry): boolean {
  const env = extractEnv(entry.environment);
  const text = [
    serviceId,
    entry.image,
    entry.container_name,
    ...(entry.volumes || []),
    extractCommand(entry.command),
    extractCommand(entry.entrypoint),
    env.SIDECAR_AGENT_ADAPTER,
    env.SIDECAR_PROVIDER_KEY_MODE,
  ].filter(Boolean).join(' ').toLowerCase();

  if (!text.trim()) return false;
  if (text.includes('claude-agent-sdk-runtime')) return true;
  if (text.includes('claude-sidecar')) return true;
  if (text.includes('claude-sdk-sidecar')) return true;
  if (text.includes('sidecar_agent_adapter') && text.includes('claude-agent-sdk')) return true;
  if (env.SIDECAR_AGENT_ADAPTER === 'claude-agent-sdk') return true;
  return false;
}

/**
 * Extract the build context path from a compose `build:` directive.
 *
 * Standard compose accepts two forms:
 *   - string:  `build: ./backend`            → context = './backend'
 *   - object:  `build: { context: './app', dockerfile: 'Dockerfile.dev' }`
 *
 * Returns the host-relative path (with leading `./` stripped) so it lines
 * up with the format used by relative volume mounts. Used as a fallback
 * `workDir` when a service declares `build:` but no relative source mount.
 */
function extractBuildContext(build: unknown): string | undefined {
  if (typeof build === 'string') {
    const trimmed = build.trim();
    if (!trimmed) return undefined;
    return trimmed === '.' ? '.' : trimmed.replace(/^\.\//, '');
  }
  if (build && typeof build === 'object' && 'context' in build) {
    const ctx = (build as Record<string, unknown>).context;
    if (typeof ctx === 'string' && ctx.trim()) {
      const trimmed = ctx.trim();
      return trimmed === '.' ? '.' : trimmed.replace(/^\.\//, '');
    }
  }
  return undefined;
}

/** Extract non-relative named volume mounts as cache mounts */
function extractCacheMounts(volumes?: string[], bindings?: Record<string,StorageBinding>, sourceMount?: {hostPath: string; containerPath: string} | null): CacheMount[] | undefined {
  if (!volumes) return undefined;
  const mounts: CacheMount[] = [];
  let sourceConsumed = false;
  for (const v of volumes) {
    if (typeof v !== 'string' || v.split(':').length < 2) throw new UnsafeDeploymentStorageError('compose-volume', 'storage-contract-required');
    const parts = v.split(':');
    if (parts.length >= 2) {
      const source = parts[0];
      const relativeSource = source === '.' ? '.' : source.replace(/^\.\//, '');
      if (!sourceConsumed && sourceMount && relativeSource === sourceMount.hostPath && parts[1] === sourceMount.containerPath) { sourceConsumed = true; continue; }
      const kind = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(source) ? 'volume' : 'bind';
      mounts.push({ kind, hostPath: source, containerPath: parts[1], ...(bindings?.[parts[1]] ? {storage:structuredClone(bindings[parts[1]])} : {}), ...(parts[2]?.split(',').includes('ro') ? {readOnly: true} : {}) });
    }
  }
  return mounts.length > 0 ? mounts : undefined;
}

/** Extract labels from compose labels field (supports both dict and array format) */
function extractLabels(labels?: Record<string, string> | string[]): Record<string, string> {
  if (!labels) return {};

  if (Array.isArray(labels)) {
    const result: Record<string, string> = {};
    for (const entry of labels) {
      const eqIdx = entry.indexOf('=');
      if (eqIdx > 0) {
        result[entry.substring(0, eqIdx)] = entry.substring(eqIdx + 1);
      }
    }
    return result;
  }

  return { ...labels };
}

/** Extract depends_on service IDs from compose depends_on field */
function extractDependsOn(dependsOn?: Record<string, { condition?: string }> | string[]): string[] {
  if (!dependsOn) return [];

  if (Array.isArray(dependsOn)) {
    return dependsOn;
  }

  return Object.keys(dependsOn);
}

/** Extract command string from compose command field (supports string and array) */
function extractCommand(command?: string | string[]): string {
  if (!command) return '';

  if (Array.isArray(command)) {
    return command.join(' ');
  }

  return command;
}

/** Parse routing rules from x-cds-routing */
function parseRoutingRules(doc: ComposeFile): CdsComposeConfig['routingRules'] {
  const routingRules: CdsComposeConfig['routingRules'] = [];
  if (doc['x-cds-routing']) {
    for (const r of doc['x-cds-routing']) {
      routingRules.push({
        id: r.id,
        name: r.name || r.id,
        type: r.type || 'domain',
        match: r.match,
        branch: r.branch,
        priority: r.priority ?? 0,
        enabled: r.enabled ?? true,
      });
    }
  }
  return routingRules;
}

function extractContainerPort(ports?: Array<string | { target: number; published?: number }>): number | null {
  if (!ports || ports.length === 0) return null;

  for (const p of ports) {
    if (typeof p === 'string') {
      // Formats: "8080", "8080:8080", "127.0.0.1:8080:8080"
      const parts = p.split(':');
      // Container port is always the last number
      const containerPort = parseInt(parts[parts.length - 1], 10);
      if (!isNaN(containerPort)) return containerPort;
    } else if (typeof p === 'object' && p.target) {
      return p.target;
    }
  }

  return null;
}

function extractVolumes(volumes?: string[], bindings?: Record<string,StorageBinding>): InfraVolume[] {
  if (!volumes) return [];

  const result: InfraVolume[] = [];
  for (const v of volumes) {
    // Format: "name:/container/path[:ro]" or "/host/path:/container/path[:ro]" or "./rel:/container/path[:ro]"
    if (typeof v !== 'string' || v.split(':').length < 2) throw new UnsafeDeploymentStorageError('compose-volume', 'storage-contract-required');
    const parts = v.split(':');
    if (parts.length >= 2) {
      const source = parts[0];
      const containerPath = parts[1];
      const readOnly = parts[2]?.split(',').includes('ro') ? true : undefined;
      const type = (source.startsWith('/') || source.startsWith('.')) ? 'bind' : 'volume';
      result.push({ name: source, containerPath, type, readOnly, ...(bindings?.[containerPath] ? {storage:structuredClone(bindings[containerPath])} : {}) });
    }
  }
  return result;
}

function extractEnv(environment?: Record<string, string> | string[]): Record<string, string> {
  if (!environment) return {};

  if (Array.isArray(environment)) {
    const result: Record<string, string> = {};
    for (const entry of environment) {
      const eqIdx = entry.indexOf('=');
      if (eqIdx > 0) {
        result[entry.substring(0, eqIdx)] = entry.substring(eqIdx + 1);
      }
    }
    return result;
  }

  return { ...environment };
}

function extractHealthCheck(hc?: ComposeServiceEntry['healthcheck']): InfraHealthCheck | undefined {
  if (!hc?.test) return undefined;

  let command: string;
  if (Array.isArray(hc.test)) {
    // ["CMD", "redis-cli", "ping"] or ["CMD-SHELL", "redis-cli ping"]
    if (hc.test[0] === 'CMD-SHELL') {
      command = hc.test.slice(1).join(' ');
    } else if (hc.test[0] === 'CMD') {
      command = hc.test.slice(1).join(' ');
    } else {
      command = hc.test.join(' ');
    }
  } else {
    command = hc.test;
  }

  let interval = 10;
  if (hc.interval) {
    // Parse "10s", "30s", "1m"
    const match = hc.interval.match(/^(\d+)(s|m)?$/);
    if (match) {
      interval = parseInt(match[1], 10);
      if (match[2] === 'm') interval *= 60;
    }
  }

  return {
    command,
    interval,
    retries: hc.retries || 3,
  };
}

function generateDisplayName(serviceId: string, image: string): string {
  // Extract image name and major version for a friendly name
  // e.g., "mongo:7" → "MongoDB 7", "redis:7-alpine" → "Redis 7"
  const knownNames: Record<string, string> = {
    mongo: 'MongoDB',
    mongodb: 'MongoDB',
    redis: 'Redis',
    postgres: 'PostgreSQL',
    postgresql: 'PostgreSQL',
    mysql: 'MySQL',
    mariadb: 'MariaDB',
    rabbitmq: 'RabbitMQ',
    elasticsearch: 'Elasticsearch',
    minio: 'MinIO',
    memcached: 'Memcached',
  };

  const imageName = image.split('/').pop()?.split(':')[0] || serviceId;
  const imageTag = image.split(':')[1] || '';
  const majorVersion = imageTag.match(/^(\d+)/)?.[1] || '';

  const displayName = knownNames[imageName.toLowerCase()] || imageName;
  return majorVersion ? `${displayName} ${majorVersion}` : displayName;
}
