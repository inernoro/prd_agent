import type { TaskTarget } from './shared/task-access.js';
import type { EnvAuditFact } from './shared/engineering-planning.js';
import type { ProjectInspection } from './shared/project-inspections.js';
import type { ProjectAgentKeyIssuer, ProjectAgentKeyPermissions } from './shared/project-agent-key.js';
// ── Cloud Development Suite (CDS) — Core Types ──

import type { SealedSecret } from './infra/secret-seal.js';
import type { BranchOperationRequest } from './services/branch-operation-coordinator.js';
import type { RemoteDeploymentOwner } from './services/remote-deployment-owner.js';

/** A routing rule that maps incoming requests to a branch */
export interface RoutingRule {
  id: string;
  /**
   * Project this rule belongs to. PR_B.1 起为必填 — migrateProjectScoping()
   * 启动时把所有 pre-P4 规则补齐到 legacy project 的真实 id（不再硬编码
   * 'default'，会跟随 project rename 自动更新）。
   */
  projectId: string;
  /** Human-readable name */
  name: string;
  /** Match type: header (X-Branch), domain substring, or pattern */
  type: 'header' | 'domain' | 'pattern';
  /**
   * Match value. Supports {{wildcard}} placeholders:
   *   - {{agent_*}}  → matches "agent-xxx", "agent-yyy", etc.
   *   - {{feature_*}} → matches "feature-xxx", etc.
   * For 'header' type: matched against X-Branch header value
   * For 'domain' type: matched against request Host header
   * For 'pattern' type: matched against full URL path
   */
  match: string;
  /** Target branch slug (resolved at runtime) */
  branch: string;
  /** Priority (lower = higher priority, default 0) */
  priority: number;
  enabled: boolean;
}

import type { TopologyLintReport } from './services/topology-lint.js';

/** 服务角色枚举（`cds.role` 合法值，也是推断结果的值域）。 */
export type ServiceRole = 'web' | 'api' | 'worker';
export const SERVICE_ROLES: readonly ServiceRole[] = ['web', 'api', 'worker'];

/** A build profile defines how to build/run a specific type of project */
export interface StaticWebConfig {
  /** Explicit contract: this frontend has no consumers through Docker DNS. */
  browserOnly?: boolean;
  /** Public frontend directory inside the verified CI image; the image is never started. */
  imagePath: string;
  basePath?: string;
  runtimeConfig?: boolean;
  proxyRules?: Array<{ pathPrefix: string; profileId: string }>;
}

export interface StaticWebRuntime {
  browserOnly?: boolean;
  id: string;
  serviceName: string;
  projectId: string;
  branchId: string;
  profileId: string;
  image: string;
  revision: string;
  rootDirectory: string;
  basePath: string;
  runtimeConfig?: boolean;
  proxyRules?: Array<{ pathPrefix: string; profileId: string }>;
}

export interface BuildProfile {
  id: string;
  /**
   * Project this profile belongs to. PR_B.1 起为必填 — migrateProjectScoping()
   * 启动时把所有 pre-P4 profile 补齐到 legacy project 的真实 id。
   */
  projectId: string;
  name: string;
  /** Docker image to use for building/running */
  dockerImage: string;
  /** A frontend served as files by the shared CDS process, without an application container. */
  staticWeb?: StaticWebConfig;
  /** Working directory relative to worktree root (derived from volume mount host path) */
  workDir: string;
  /**
   * CI 构建该组件镜像的输入路径（语义见 DeployModeOverride.buildScope）。
   * 由 resolveEffectiveProfile 从激活的部署模式带上来，**不是** workDir 的同义词：
   * workDir 是运行时挂载目录（常为整仓 `.`），这里是 CI path-filter 口径。
   */
  buildScope?: string[];
  /** Working directory inside the container (from compose `working_dir`, default: '/app'). */
  containerWorkDir?: string;
  /**
   * Full command to start the service.
   * Example: "dotnet restore && dotnet build && dotnet run --urls http://0.0.0.0:5000"
   */
  command?: string;
  /** 默认先启动候选；独占数据卷的服务可显式选择先停旧实例，允许本服务短暂不可用。 */
  updateOrder?: 'start-first' | 'stop-first';
  /**
   * CDS managed 车道的 build/start 分离契约。compose 车道不写此字段，继续使用
   * command 的兼容语义。managed 构建先把源码复制进临时容器，执行 install/build，
   * 再提交为本地不可变镜像；运行阶段只执行 startCommand。
   */
  managedBuild?: {
    stack: string;
    installCommand?: string;
    buildCommand?: string;
    startCommand: string;
    artifactImage: string;
  };
  /** Port the service listens on inside the container */
  containerPort: number;
  /** Extra environment variables for this profile (may contain ${CDS_*} template references) */
  env?: Record<string, string>;
  /** Volume mounts for shared caches (e.g., node_modules, nuget) */
  cacheMounts?: CacheMount[];
  /** Original retired CDS compiler-cache declarations; metadata only, physical bytes untouched. */
  retiredCatalogCacheMounts?: CacheMount[];
  /** Timeout for build in ms (default: 600000) */
  buildTimeout?: number;
  /**
   * URL path prefixes this profile handles (e.g., ["/api/", "/graphql"]).
   * Used by the proxy to route requests to the correct service within a branch.
   * If not set, falls back to convention: profile id containing "api" handles /api/*.
   * Derived from compose labels: `cds.path-prefix`.
   */
  pathPrefixes?: string[];
  /**
   * Optional dedicated subdomain label for this service. When set, CDS publishes an
   * extra host route `<previewSlug>-<subdomain>.<rootDomain>` that routes ALL paths to
   * this service's container (root path, no prefix) — giving a named, standalone URL
   * distinct from the main app domain, so a service like the LLM gateway can be called
   * as its own endpoint instead of buried under the app's `/gw/v1` path.
   * Must be a single DNS label (lowercase letters/digits/hyphen) so the combined
   * `<previewSlug>-<subdomain>` host stays a single label under the `*.<rootDomain>`
   * wildcard cert. Derived from compose label `cds.subdomain`, or supplied on a
   * branch-local extra service via PUT /branches/:id/extra-services.
   */
  subdomain?: string;
  /**
   * User-facing Web entry metadata. This is deliberately separate from
   * `readinessProbe`: readiness answers whether a process can serve traffic,
   * while a Web entry answers where a person should land and what the link is
   * called. Derived from the `cds.web-entry-*` compose labels.
   */
  webEntry?: WebEntryConfig;
  /**
   * 显式声明的服务角色（compose label `cds.role`）：web = 给人看的静态站 / 前端，
   * api = 被前端或其他服务调用的接口，worker = 不对外提供 HTTP 的后台任务 / 一次性作业。
   * 没有声明时 CDS 按路由事实 + 服务名推断（service-graph inferServiceRole），
   * 推断结果会在画布上标成「推断」；声明后覆盖一切推断。
   */
  role?: ServiceRole;
  /**
   * 显式声明的调用关系（compose label `cds.calls`，逗号分隔的服务 id）。环境变量里推不出
   * 「谁调用谁」时用它补上，画布按声明画边并标来源为声明。
   */
  calls?: string[];
  /**
   * Service dependencies — IDs of infra services or other profiles this app depends on.
   * Derived from compose `depends_on`. Used for startup ordering.
   */
  dependsOn?: string[];
  /**
   * Readiness probe — HTTP check to determine when the service is truly ready to serve.
   * Without this, CDS only checks that the container process is alive (liveness).
   * Derived from compose label `cds.readiness-path`.
   */
  readinessProbe?: ReadinessProbe;
  /**
   * Startup signal — a string pattern to watch for in container stdout/stderr.
   * When this pattern appears in the logs, the service is considered successfully started.
   * Example: 'API listening on: ["http://0.0.0.0:5000"]' for .NET, 'Network:' for Vite.
   * Takes priority over readinessProbe when set.
   */
  startupSignal?: string;
  /**
   * Deploy mode alternatives. Each key is a mode ID (e.g., "dev", "static").
   * When activeDeployMode matches a key, its overrides replace profile defaults.
   * Derived from compose extension `x-cds-deploy-modes`.
   */
  deployModes?: Record<string, DeployModeOverride>;
  /**
   * Currently active deploy mode. null/undefined = use profile defaults (first mode or raw command).
   */
  activeDeployMode?: string;
  /** Scheduling estimates. An explicit enforceRuntime setting also caps the running service. */
  resources?: ResourceLimits;
  /**
   * 2026-04-22 新增 —— 热更新（Hot Reload）配置。
   *
   * 启用后 CDS 不再每次改代码都重建镜像 + 重启容器；而是：
   *   - 容器里跑 `dotnet watch run` / `pnpm dev` / `vite --host` 等「监听源码」的命令
   *   - 源码目录以 rw 绑挂到 /app（正常启动时也是这样挂，但 hotReload 会用 watch 命令）
   *   - 代码变更 → inotify 触发热编译 → 无需重启容器，秒生效
   *
   * 仅适合开发环境。生产环境永远用编译好的镜像运行。
   * UI 上带高亮标识提醒用户。
   */
  hotReload?: HotReloadConfig;
  /**
   * 2026-05-01 Phase 7(B10)新增 —— Docker entrypoint 覆盖。
   *
   * 默认(undefined):docker run 不传 --entrypoint,容器走 image 自带 ENTRYPOINT。
   * 适合大部分应用 — 用户 command 作为 CMD 走完 ENTRYPOINT 后被执行。
   *
   * 指定字符串:`docker run --entrypoint "<entrypoint>"`,**完全覆盖** image
   * 自带 ENTRYPOINT。适合预构建镜像里 ENTRYPOINT 是 wrapper 脚本(自跑
   * setup / migration / 自定义 wait-for)且和 CDS 部署模式不兼容时。Twenty CRM
   * 实战暴露:image entrypoint 自跑 psql,在 db ready 前抢跑,容器 exit 2。
   * **支持的取值**(Bugbot fix PR #521 第十三轮 Bug 3 — Docker --entrypoint 只接受单 token):
   *
   * - `""` 空字符串(最常用):清空 image 自带 ENTRYPOINT,CDS 默认会
   *   `sh -c "command"` 包装应用 command,直接绕过 image 的 wrapper。
   * - `"sh"` / `"node"` 等单 token:覆盖为该可执行文件。
   *
   * **不支持** `"sh -c"` 这种多词形式 — Docker 会查找字面名为 "sh -c"
   * 的文件,启动失败 "executable file not found"。如果要"用 sh -c 包装",
   * 直接设 `cds.entrypoint: ""` 即可,CDS 默认就是这么做的。
   *
   * 设置来源:cds-compose 的 `cds.entrypoint` label。
   *
   * 例:
   *   labels:
   *     cds.entrypoint: ""   # 清空 image wrapper(典型用法,Twenty CRM 实战)
   */
  entrypoint?: string;
  /**
   * 2026-05-01 Phase 7(B17)新增 —— 预构建镜像模式标记。
   *
   * 默认(undefined / false):传统模式 — 把项目仓库的 workDir 挂到
   * containerWorkDir(为"开发预览 + 源码 bind mount + 容器内 build/run"
   * 模式设计)。Vite/.NET/Node 应用走这个。
   *
   * true:预构建镜像模式 — image 已含编译产物,**不要**挂仓库 workDir 到
   * containerWorkDir(否则会覆盖 image 里的应用文件,导致 module not found)。
   * 用于 twentycrm/twenty / sentry / cal.com 等开源项目的"docker pull + run"
   * 部署模式。
   *
   * cds-compose 中通过 `cds.prebuilt-image: "true"` label 触发。
   *
   * 影响:
   *   - container.ts runService 跳过 srcMount,只挂 cacheMounts(named volume 等)
   *   - 应用所有文件来自 image,workDir/cds-marker 仅给 CDS app 识别用,不影响运行
   */
  prebuiltImage?: boolean;
  /** 运行期提示：镜像由当前 CDS 节点的 managed builder 生成，不尝试 registry pull。 */
  localArtifact?: boolean;
  /**
   * 2026-06-23 极速版「逐组件回退」新增 —— 预构建镜像缺失时的**有序回退链**（解析后）。
   * 由 DeployModeOverride.fallbackImage 经 resolveEffectiveProfile 解析模板得到。
   * runService 在 `docker pull dockerImage` 失败时按数组顺序逐个回退,第一个拉到的即用。
   */
  fallbackImage?: string | string[];
  /**
   * 2026-06-24 极速版自动回退源码编译新增 —— **运行期字段,不持久化**。
   * 由 resolveEffectiveProfile 在解析出 prebuilt(极速版) profile 时,**从 baseline**
   * 额外解析出一个源码编译 profile 挂在这里(dockerImage=源码基础镜像如 dotnet-sdk/node,
   * command=源码构建命令,prebuiltImage=false)。runService 在极速版镜像全部拉不到时,
   * 直接切到这个已正确解析的源码 profile,避免「从极速版 profile 原地切换」误继承 sha
   * 镜像/8080 端口(那是 bug)。无源码模式可回退时为 undefined。 */
  sourceFallbackProfile?: BuildProfile;
  /**
   * 2026-05-01 Phase 5 新增 —— 多分支数据库隔离策略。
   *
   * 'shared'(默认):所有分支共用一个数据库实例 + 一个 database name。
   *   优点:省 disk,跨分支跑 e2e 测试时数据可见
   *   缺点:多分支同时跑 migration 可能互相打架,A 分支删表 B 分支炸
   *
   * 'per-branch':每个分支用独立 database name(同一个 mysql/postgres 实例下),
   *   通过自动后缀 branchSlug 实现:`MYSQL_DATABASE: app` → 容器实际收到 `app_<branch_slug>`。
   *   优点:分支完全独立,migration / 数据互不干扰
   *   缺点:每个分支首次部署都要重跑 migration + seed
   *
   * 自动后缀的 env key 列表(container.ts 内置):
   *   - MYSQL_DATABASE
   *   - POSTGRES_DB
   *   - MONGO_INITDB_DATABASE
   *   - MARIADB_DATABASE
   *   (后续按需扩展;不在列表内的 env key 不动)
   *
   * 注意:连接串(DATABASE_URL/MONGODB_URL 等)如果通过 ${MYSQL_DATABASE} 引用,
   * 会自动跟随后缀;如果硬编码了 `mysql://.../app`,需要用户手改成 `${MYSQL_DATABASE}` 引用。
   * cdscli scan 生成的模板默认走引用形式,无需手改。
   *
   * 历史:此机制属于 Phase 5(多分支 DB 策略),完成"任意 schemaful DB 项目接 CDS,
   * 多分支不互相破坏数据"的北极星目标。
   */
  dbScope?: 'shared' | 'per-branch';
  /**
   * 数据库隔离收敛 4（2026-09-04）—— 分支独立库的初始化方式（只在 dbScope=per-branch 时有意义）。
   *   empty（默认）：空库，应用启动时自己建库、跑迁移
   *   clone：首次部署前从共享库时间点克隆一份（mysql / postgres；mongo 暂不支持，按空库处理）
   */
  dbInit?: 'empty' | 'clone';
}

/**
 * 2026-05-01 Phase 8 新增 —— env 三色 metadata。
 *
 * cdscli scan 时给每个 env 变量打标:
 *   - 'auto'          : cdscli 自动生成或自动给定(密码 / 默认值),用户无需管
 *   - 'required'      : 用户必须填写,deploy 前 block(SMTP_PASSWORD / OAUTH_SECRET 等)
 *   - 'infra-derived' : 引用 ${VAR} 由 CDS infra 推导(DATABASE_URL = mysql://${MYSQL_USER}:...)
 *
 * CDS 后端读 envMeta:
 *   - deploy 路由:任何 required 项的 value 为空 → 返回 412 Precondition Failed,
 *     payload 含 missingRequiredEnvKeys 列表
 *
 * CDS 前端读 envMeta:
 *   - 项目导入成功后弹窗:上面 required(必填,带输入框)/ 下面 auto + infra-derived
 *     (CDS 已搞定,可展开查看)
 *   - 必填项全填了 → enable deploy 按钮
 */
export interface EnvMeta {
  /** 三色分类。决定 UI 弹窗样式 + deploy block 行为 */
  kind: 'auto' | 'required' | 'infra-derived';
  /** 给用户的提示语,UI 弹窗里显示在 input 上方(如"请填写你的 SMTP 邮箱密码") */
  hint?: string;
  /** 同组必填项允许按 option 二选一；未设置时仍是普通逐项必填。 */
  requiredGroup?: string;
  /** requiredGroup 内的一套完整方案，同 option 下所有 key 必须同时填写。 */
  requiredOption?: string;
  /**
   * 'secret'：两个服务之间的内部密钥，没有人需要知道它的值——CDS 在部署前发现项目里还没有，
   * 就生成一把强随机值写进项目 env（项目内所有分支共用这一把），之后不再改动。
   * 用户或 Agent 显式填过的值永远优先，不会被覆盖。
   */
  generate?: 'secret';
}

/**
 * 波2 配置检查器 — env 逐 key 溯源(公开契约,GET /branches/:id/effective-config)。
 *
 * 来源枚举分两段(与容器注入的两段式一致):
 *   段A 分支 customEnv 合并(与既有 effective-env 端点口径完全一致):
 *     cds-builtin(CDS_HOST 等系统注入) / cds-derived(CDS_PROJECT_ID/SLUG 项目身份,
 *     保留 key 不可覆盖) / mirror(镜像加速) / global(CDS 全局变量 _global) /
 *     project(项目环境变量) / branch(分支级 env scope)
 *   段B 单容器运行时注入(resolveProfileRuntimeEnv 的分层):
 *     profile(项目 BuildProfile.env 底座) / extra-service(分支临时额外服务自带 env) /
 *     branch-override(分支 profileOverrides[x].env) / deploy-mode(部署模式 env) /
 *     platform-injected(JWT 兜底 / node PATH / 版本元数据等平台注入,detail 细分) /
 *     per-branch-db(per-branch DB 隔离对库名 key 的改写)
 */
export type EnvSource =
  | 'cds-builtin' | 'cds-derived' | 'mirror' | 'global' | 'project' | 'branch'
  | 'profile' | 'extra-service' | 'branch-override' | 'deploy-mode'
  | 'platform-injected' | 'per-branch-db';

export interface EnvKeyProvenance {
  key: string;
  /** 输出到 API 前必须过 maskSecrets SSOT,状态层保持明文 */
  value: string;
  /** 最终生效值来自哪一层(last-writer-wins) */
  source: EnvSource;
  /** 细分说明:'jwt-fallback' | 'node-runtime' | 'version-metadata' | 'per-branch-db-suffix' | 'per-branch-db-url' 等 */
  detail?: string;
  /** 被更高层覆盖(shadow)的更低层来源,按合并顺序排列 — 继承链展示用 */
  shadowed?: EnvSource[];
  /** 值经过 ${VAR} 模板展开 */
  templated?: boolean;
}

/**
 * Phase 9.5 — env 修改审计条目。
 *
 * 每次 PUT /env 或 PUT /env/:key 时追加一条,记录"谁、何时、改了哪些 key"。
 * 不记 value(避免密钥泄漏到日志);只记 key 列表 + 操作类型。
 *
 * 普通列表限制历史窗口，项目授权的导出可读视图外的记录。
 */
export interface EnvChangeLogEntry {
  /** ISO 时间戳 */
  ts: string;
  /** 操作类型:set(新增/修改) / delete(删除) / bulk-replace(整体替换) */
  op: 'set' | 'delete' | 'bulk-replace';
  /** 涉及的 env key 名(密钥脱敏后的,只记 key 不记 value) */
  keys: string[];
  /** 用户标识 — 来自 cdscli auth 或 UI 用户。'unknown' 表示无认证上下文 */
  actor?: string;
  /** 来源:UI / cdscli / api(通用) */
  source?: 'ui' | 'cdscli' | 'api';
  facts?: EnvAuditFact[];
}

/**
 * 热更新配置。mode 决定用哪种 watcher 命令，enabled=true 时 CDS 启动容器时
 * 用 `hotReload.command` 代替 `profile.command`。
 *
 * 2026-04-22 补丁：从踩过的坑里总结出来的防御措施——
 *
 *   警告：MSBuild 的 incremental compile 和 dotnet watch 的 hot reload 在我们这个
 *     绑挂 worktree + 长驻容器的场景下有已知 bug：
 *
 *     现象：改代码 → publish/build 成功 → DLL 时间戳更新 → DLL 里 grep 得到新字符串
 *          → 但运行进程加载的还是旧字节码 → 日志里看不到新日志。
 *     根因：MSBuild 判定"项目引用未变"跳过 compile；或 dotnet watch hot reload
 *          只应用到内存没重启进程，导致 Infrastructure.dll 反复 5 轮不生效。
 *
 *   解决：默认改成 `dotnet-restart` —— 明确 kill 进程 + clean + no-incremental +
 *        重跑。放弃 hot reload 的"秒级生效"，换"每次生效"。
 *        原来的 `dotnet-watch` 保留为可选，但不再是 .NET 项目的推荐默认。
 *
 *   如果还不生效：点 Profile 卡片的「强制干净重建」—— 额外物理删掉 bin/obj，
 *   避免文件系统缓存干扰。
 */
export interface HotReloadConfig {
  /** 是否启用。即使配置了 mode/command，也要 enabled=true 才生效。 */
  enabled: boolean;
  /**
   * 热更新模式预设。
   *   dotnet-run     — 推荐默认（快）：纯 `dotnet run` 走 MSBuild 增量编译，文件变 → kill + 重跑。
   *                    相信 MSBuild 增量；绝大多数场景最快。如偶尔撒谎点清理按钮即可。
   *   dotnet-restart — 疑难兜底（慢）：每次 `dotnet clean` + `rm -rf bin/obj` + `--no-incremental`。
   *                    当 dotnet-run 稳定撒谎时才切过来；大多数人不需要。
   *   dotnet-watch   — `dotnet watch run`。**不推荐**：hot-reload 偶尔只改内存不重启进程
   *   pnpm-dev       — `pnpm dev`
   *   vite           — `vite --host 0.0.0.0 --port <port>`
   *   next-dev       — `pnpm next dev -p <port>`
   *   custom         — 用户自填命令
   */
  mode: 'dotnet-run' | 'dotnet-restart' | 'dotnet-watch' | 'pnpm-dev' | 'vite' | 'next-dev' | 'custom';
  /** 仅在 mode='custom' 时使用；其他 mode 下忽略。 */
  command?: string;
  /** 是否开启 polling（NFS / docker-on-mac 场景 inotify 不生效时）。默认 false。 */
  usePolling?: boolean;
  /**
   * dotnet-restart 模式下每次 rebuild 前是否先 `dotnet clean` + `rm -rf bin obj`。
   * 默认 true —— 就是为了根治"DLL 看起来更新了但没真重建"的 MSBuild 增量误判。
   */
  cleanBeforeBuild?: boolean;
}

/** Readiness probe configuration for app services */
export interface ReadinessProbe {
  /** HTTP path to check (e.g., "/health", "/api/health"). Default: "/" */
  path?: string;
  /** Seconds between checks (default: 5) */
  intervalSeconds?: number;
  /** Max seconds to wait for readiness (default: 300 = 5min) */
  timeoutSeconds?: number;
  /**
   * Phase 7 fix(B11,2026-05-01)— 跳过 HTTP probe,只跑 TCP liveness。
   * 用于后台 worker / job runner / 队列消费者等不监听 HTTP 的 service。
   * 当 true:
   *   - waitForReadiness 跳过 HTTP 阶段,容器只要 alive(waitForContainerAlive
   *     的 6 秒生死探活)即视为 ready
   *   - 不再 90 次 ECONNRESET 之后超时
   * 由 cds-compose 的 `cds.no-http-readiness: "true"` label 触发。
   */
  noHttp?: boolean;
}

/** A deploy mode override — alternative command/image/env for a build profile */
export interface DeployModeOverride {
  staticWeb?: StaticWebConfig;
  /** Human-readable label shown in dropdown (e.g., "开发模式", "静态部署") */
  label: string;
  /** Override command (replaces profile.command when this mode is active) */
  command?: string;
  /**
   * Override Docker image (replaces profile.dockerImage when this mode is active).
   *
   * 2026-06-23 极速版（CI 预构建）新增 —— 支持部署期模板变量,在
   * resolveEffectiveProfile 解析 branch 上下文时替换:
   *   - `${CDS_COMMIT_SHA}`  → branch.githubCommitSha（CI 按此 SHA 推镜像）
   *   - `${CDS_BRANCH_SLUG}` → 分支 slug（CI 的 branch-<slug> 移动 tag）
   * 例: `ghcr.io/inernoro/prd_agent/prdagent-server:sha-${CDS_COMMIT_SHA}`
   */
  dockerImage?: string;
  /** Extra/override environment variables merged on top of profile.env */
  env?: Record<string, string>;
  /**
   * 2026-06-23 极速版新增 —— 预构建镜像模式开关（对齐 BuildProfile.prebuiltImage）。
   * true 时本模式跳过 source mount,直接 docker pull + run 镜像里的编译产物
   * （CI 已编译好,CDS 不再本机编译,省服务器算力）。
   * cds-compose 中通过 `x-cds-deploy-modes.<svc>.<mode>.prebuilt: true` 触发。
   */
  prebuilt?: boolean;
  /**
   * 2026-06-23 极速版新增 —— 覆盖容器端口。预构建镜像监听端口通常与源码开发
   * 模式不同（如 prd-api 源码模式 5000,生产镜像 8080;prd-admin dist serve 8080）。
   */
  containerPort?: number;
  /**
   * 2026-06-23 极速版「逐组件回退」新增 —— 本 commit 没有该组件镜像时的**有序回退链**。
   * CI 按 path-filter 只构建改动的组件（不重复构建），所以某 commit 可能缺某组件镜像。
   * 按数组顺序逐个 docker pull,第一个拉到即用。推荐顺序（Codex P1: preserve prior branch
   * images when a component is skipped）:
   *   1. `:branch-${CDS_BRANCH_SLUG}` —— 本分支该组件最近一次构建（保住本分支已有改动,
   *      避免「A 改 api、B 只改 admin」时部署 B 把 api 退到 main 丢掉本分支 api 改动）。
   *   2. `:branch-main` —— 本分支从未构建过该组件时退到固定主分支镜像。
   * 单字符串视为只有一个回退。支持模板变量(${CDS_BRANCH_SLUG} 等)。
   */
  fallbackImage?: string | string[];
  /**
   * 2026-07-28 宕机复盘补 —— **CI 构建这个镜像时的输入路径**（对齐工作流里的
   * path-filter，如 `['prd-api/**', '.github/workflows/branch-image.yml']`）。
   *
   * 用途只有一个：per-SHA 镜像拉不到时，判断「CI 是因为该组件没变才跳过构建」
   * 还是「CI 没跑完 / 失败」。前者可以安全复用上一版镜像，省掉一次宿主全量重编
   *（正是 2026-07-27 宕机的临门一脚）；后者复用就是静默发旧代码。
   *
   * 为什么不能用 `workDir` 代替：compose 里服务常写 `.:/repo`（整仓挂载，编译脚本
   * 自己 cd 到子目录），workDir 因此是 `.`，拿它比等于比整个仓库，判定永远是
   * 「变了」，复用一次都不会发生（Codex PR #1275 三轮 P1）。
   *
   * 不声明 = 不复用（fail-closed）。声明得比 CI 实际输入**窄**会让 CDS 把旧镜像
   * 当新代码发出去，所以务必与工作流的 filters 逐条对齐。
   * cds-compose 中通过 `x-cds-deploy-modes.<svc>.<mode>.buildScope` 声明。
   */
  buildScope?: string[];
}

/**
 * Branch-level override for a BuildProfile. All fields optional — each unset
 * field inherits from the shared public BuildProfile. Lets a branch customize
 * its container runtime (image version, command, env, resources, deploy mode)
 * without touching the public baseline that other branches still share.
 *
 * Merge order at deploy time:
 *   baseline profile → branch override → deploy-mode override
 *
 * See the helper `resolveEffectiveProfile()` in services/container.ts.
 */
export interface BuildProfileOverride {
  staticWeb?: StaticWebConfig;
  /** 本分支实际依赖的服务；未设时继承项目依赖，空数组显式清空。 */
  dependsOn?: string[];
  /** Override Docker image (replaces baseline.dockerImage) */
  dockerImage?: string;
  /** Override run command (replaces baseline.command) */
  command?: string;
  /** Override container working directory */
  containerWorkDir?: string;
  /** Override container port (rare — only needed if app listens on a different port) */
  containerPort?: number;
  /**
   * Env vars merged on top of baseline.env. Override wins per-key, keys absent
   * here inherit from the baseline.
   */
  env?: Record<string, string>;
  /** Override path prefixes (replaces baseline list when set) */
  pathPrefixes?: string[];
  /** Override resource limits (replaces baseline.resources when set) */
  resources?: ResourceLimits;
  /** Override active deploy mode (lets a branch pick a different mode than the public default) */
  activeDeployMode?: string;
  /** Override startup signal (log pattern to wait for) */
  startupSignal?: string;
  /** Override readiness probe */
  readinessProbe?: ReadinessProbe;
  /**
   * 覆盖命名子域（`BuildProfile.subdomain`）。手动多出口配置里「只保存到本分支」
   * 走这里；空串 = 本分支显式取消项目底座声明的命名 URL（`!sub` 在发布器/入口表
   * 里等价于未声明，不需要 null 哨兵——那会被 sanitizeProfileOverride 剥掉）。
   */
  subdomain?: string;
  /**
   * 覆盖用户可见 Web 入口（`BuildProfile.webEntry`：名称/路径/primary）。
   * 与 subdomain 同源于手动多出口配置，只作用于本分支。
   */
  webEntry?: WebEntryConfig;
  /** Free-form notes explaining why this branch needs the override */
  notes?: string;
  /** ISO timestamp of last update — set automatically by StateService */
  updatedAt?: string;
  /**
   * 2026-05-01 Phase 5 新增 —— 多分支数据库隔离策略覆盖。
   * baseline profile 通常用 'shared',个别分支(如要做大改的 main)可以
   * branchOverride 改成 'per-branch' 拿到独立 DB,避免污染 main。
   */
  dbScope?: 'shared' | 'per-branch';
  /** 按分支覆盖分支独立库的初始化方式（见 BuildProfile.dbInit） */
  dbInit?: 'empty' | 'clone';
  /**
   * 2026-05-01 Phase 7(B10)新增 —— Docker entrypoint 覆盖。
   * 见 BuildProfile.entrypoint 注释。允许个别分支临时改 entrypoint(如调试用)。
   */
  entrypoint?: string;
}

/** A shared cache mount to avoid duplicating packages across branches */
export interface CacheMount {
  /** 未标记的存量条目沿用 bind 缓存迁移；volume 是 Docker 命名卷，不能改写为宿主机目录。 */
  kind?: 'volume' | 'bind';
  /** bind 的宿主机路径，或 volume 的 Docker 卷名。 */
  hostPath: string;
  /** Container path where it gets mounted */
  containerPath: string;
  /** Explicitly read-only configuration or cache. */
  readOnly?: boolean;
  /** Stable owner declaration for writable storage; never inferred from a path. */
  storage?: StorageBinding;
}

export interface StorageBinding {
  version: 1;
  /** Fixed server-owned log policy; never a request-supplied path/device/quota. */
  policy?: 'xxl-task-logs-v1';
  purpose: 'cache' | 'persistent';
  instanceId: string;
  projectId: string;
  scope: 'branch-private' | 'project-shared';
  branchId?: string;
  serviceId: string;
  mountKey: string;
}

/** CPU and memory estimates used for scheduling and optional runtime limits. */
export interface ResourceLimits {
  /** Memory in MiB. */
  memoryMB?: number;
  /** CPU cores, including fractional cores. */
  cpus?: number;
  /** Explicitly apply both values as hard limits to this service's runtime container. */
  enforceRuntime?: boolean;
}

/**
 * Heat state of a branch in the scheduler's warm pool.
 * - `hot`: running, ready to serve requests
 * - `warming`: being woken up (docker run in progress)
 * - `cooling`: being shut down (docker stop in progress)
 * - `cold`: containers not running, worktree preserved
 * - `undefined`: branch not managed by the scheduler (legacy / scheduler disabled)
 *
 * See `doc/design.cds.resilience.md` for the full state machine.
 */
export type BranchHeatState = 'hot' | 'warming' | 'cooling' | 'cold';

/**
 * 分支被删原因，决定 gone 页渲染哪种中间页：
 *  - 'merged'    PR 合并进主分支 → 引导用户切换到主分支预览
 *  - 'abandoned' PR 关闭未合并 / 分支被直接删除 → 告知已放弃，跳 PR/commit
 */
export type BranchRemovalReason = 'merged' | 'abandoned';

/**
 * 分支墓碑 —— 分支删除后留下的一条轻量记录，让"过期分支预览页"能区分
 * "已合并到主分支"（引导切主分支）与"已放弃/删除"（跳 PR/commit），
 * 不必保留整个 BranchEntry。写入点见 github-webhook 路由层 recordRemovedBranch。
 */
export interface BranchTombstone {
  /** 预览子域名 slug（gone 页查询主键，与 BranchTombstone 在 removedBranches 的 key 相同）。 */
  previewSlug: string;
  /** git 分支名（展示用）。 */
  branch: string;
  /** 所属项目 id。 */
  projectId: string;
  /** 删除原因。 */
  reason: BranchRemovalReason;
  /** 关联 PR 号（若由 PR 事件触发）。 */
  prNumber?: number;
  /** 关联 PR 的 GitHub 链接。 */
  prUrl?: string;
  /** 合并提交 SHA（reason='merged' 时由 PR payload 带出）。 */
  mergeCommitSha?: string;
  /** PR 的目标分支名（merged 时即合并进的分支，通常等于默认分支）。 */
  baseRef?: string;
  /** 记录当时解析出的项目默认分支名（"切换到主分支"按钮的目标分支）。 */
  defaultBranch?: string | null;
  /**
   * 分支 canonical id。gone 页对**自定义子域别名**访问时，proxy 的 extractPreviewBranch
   * 返回的是分支 id（或别名 label）而非 v3 previewSlug，主键查不到 → 用它兜底匹配。
   */
  branchId?: string;
  /** 分支的自定义子域别名（删除前快照）。别名访问 gone 页时用它兜底匹配墓碑。 */
  aliases?: string[];
  /** 记录时间（ISO）。容量淘汰按此排序。 */
  removedAt: string;
}

/**
 * 复制集成员 —— 一个并排运行的历史版本（2026-07-23，design.cds.replica-set）。
 *
 * 只允许从 reusable 的 DeploymentVersion 物化（不可变镜像，零构建秒起）。
 * 运行态记在成员自身，**不进 branch.services**（services 消费方极多，
 * 进去会被部署循环 / 发布器约定路由 / 服务卡当成普通服务，涟漪不可控）。
 */
export interface ReplicaMember {
  /** 成员短 id（`rs` + 6 位），也是粘性 cookie / 直达子域后缀的值 */
  id: string;
  /** 指向 DeploymentVersion（内容寻址、不可变） */
  versionId: string;
  /** 用户可读标签（默认取 commit 短 sha） */
  label?: string;
  /** 主入口分流权重 0-100；0 = 只挂直达子域，不接主入口流量（默认） */
  weight: number;
  /** 物化快照：该版本此 profile 的不可变镜像引用 */
  image: string;
  /** 该版本的 commit sha（展示用） */
  commitSha?: string;
  /** 物化后的容器名（cds-<branchId>-<profileId>-<memberId>） */
  containerName?: string;
  /** 物化后分配的宿主端口 */
  hostPort?: number;
  status: 'provisioning' | 'running' | 'stopped' | 'error';
  statusMessage?: string;
  /** 数据库模式：shared=与主容器同库（默认）；isolated=一键隔离库（先克隆当前数据再切换） */
  dbMode: 'shared' | 'isolated';
  /** dbMode=isolated 时的隔离库全名（<源库>_rs_<memberId>） */
  isolatedDbName?: string;
  /**
   * 项目级整组身份（Codex 第二十轮 P1）：同一次「整组副本」手势创建的各 profile
   * 成员共享同一 id，前端按 id join 成组——部分失败/单侧下线造成成员数组错位时，
   * 按位配对会把不同批次/不同版本的副本拼成假组并被预览钉选放大。容器级单独
   * 添加的成员无此字段（按位配对仅作存量兜底）。
   */
  projectGroupId?: string;
  createdAt: string;
}

/**
 * 复制集隔离库快照（design.cds.replica-set MVP-2）。
 * dbMode=isolated 的成员启动前，把当前库整库克隆成隔离库；成员下线/复制集解散
 * 后隔离库**保留**（这就是「一键隔离数据库(保留)」的保留语义），在快照列表可见，
 * 手动删除才 drop。
 */
export interface ReplicaDbSnapshot {
  id: string;
  profileId: string;
  memberId: string;
  engine: 'mongo' | 'mysql' | 'postgres';
  /** 克隆来源库名（克隆时间点的主库） */
  sourceDb: string;
  /** 隔离库名 */
  dbName: string;
  /** 执行克隆的 infra 容器名（drop 时复用） */
  infraContainer: string;
  /** mongo 专用隔离实例容器名（存在 = 隔离库在独立实例里，删除快照即移除该容器） */
  dedicatedContainer?: string;
  /** 专用隔离实例的宿主端口（成员连接串覆写用） */
  dedicatedHostPort?: number;
  /**
   * 专用实例认证标记（Codex P1，2026-07-26）：'source-infra' = 实例以**源库的
   * root 凭据**启用认证（凭据活取自 infra env，不在快照落盘）。缺省 = 历史
   * 无认证实例，消费方（连接串生成/审计 eval）不得对其发凭据。
   */
  dedicatedAuth?: 'source-infra';
  clonedAt: string;
}

/** 数据台账里一条派生库的备份记录（文件在 CDS 宿主的备份目录） */
export interface DbLedgerBackup {
  id: string;
  /** 宿主上的绝对路径 */
  file: string;
  bytes: number;
  sha256: string;
  createdAt: string;
  /** 备份时源库的对象数（表 / 集合），演练时用来比对 */
  objects?: number;
  /** 演练验证：还原到临时库并核对对象数成功的时间；没有这个字段的备份不算备份 */
  verifiedAt?: string;
  verifyDetail?: string;
}

export type DbLedgerKind = 'per-branch' | 'isolated' | 'unknown';
export type DbLedgerStatus = 'active' | 'orphaned' | 'dropped';

/**
 * 数据台账条目：一条派生库「从谁来、什么时候、多大、备份在哪、现在去哪了」。
 */
export interface DbLedgerEntry {
  id: string;
  projectId: string;
  kind: DbLedgerKind;
  engine: 'mongo' | 'mysql' | 'postgres';
  dbName: string;
  infraId?: string;
  infraContainer: string;
  /** 血缘：从哪个库派生（分支独立库 = 去掉后缀的库；隔离库 = 克隆源库；扫描补录 = 未知） */
  sourceDb?: string;
  branchId?: string;
  branch?: string;
  profileId?: string;
  memberId?: string;
  /** 隔离库快照 id（与 branch.replicaDbSnapshots 对应） */
  snapshotId?: string;
  dedicatedContainer?: string;
  dedicatedHostPort?: number;
  dedicatedAuth?: 'source-infra';
  /** cds = CDS 自己派生的；scan = 扫描实例补录的存量库，来源未知 */
  origin: 'cds' | 'scan';
  status: DbLedgerStatus;
  createdAt: string;
  updatedAt: string;
  /** 分支删除后转孤儿的时间 */
  orphanedAt?: string;
  droppedAt?: string;
  droppedBy?: string;
  /** 没有验证过的备份、用户复述库名强制丢弃 */
  droppedForced?: boolean;
  backups: DbLedgerBackup[];
  /** 最近一次量到的对象数（表 / 集合） */
  lastObjects?: { count: number; measuredAt: string };
  /** 时间点克隆初始化（收敛 4）：从哪个库、什么时候克隆的、逐表行数校验结果 */
  clone?: DbLedgerClone;
  /** 视图字段（不落盘）：按当前配置折算的初始化方式，分支独立库条目才有 */
  initMode?: 'empty' | 'clone';
  /** 回写记录（收敛 5）：派生库整库写回源库的每一次，含回写前快照、冲突清单、校验与回退 */
  writeBacks?: DbWriteBackRecord[];
  note?: string;
}

/** 回写冲突：源库（主库）在克隆之后被写过、回写会覆盖的表；没有基线时按当前差异列 */
export interface DbWriteBackConflict {
  table: string;
  /** 克隆时主库的行数（有克隆基线才有） */
  baseline?: number;
  parentNow: number;
  derived?: number;
  reason: 'parent-changed' | 'parent-only' | 'differs';
}

export interface DbWriteBackRecord {
  id: string;
  /** 被覆盖的源库（主库） */
  targetDb: string;
  at: string;
  by?: string;
  /** 回写前目标库的自动备份（必须演练验证过才会走到替换那一步） */
  snapshot: DbLedgerBackup;
  conflicts: DbWriteBackConflict[];
  baselineKind: 'clone-time' | 'none';
  /** 回写后逐表校验：目标库（source 列）对派生库（target 列） */
  verification: DbCloneVerification;
  /** 回退：用回写前快照还原目标库（回退前再拍一次目标库快照，回退本身也可回退） */
  rolledBackAt?: string;
  rollbackSnapshot?: DbLedgerBackup;
  rollbackCheck?: { ok: boolean; objects: number; expected?: number; measuredAt: string };
}

/** 克隆后的逐表行数校验：源库与目标库各数一遍，差异逐表列出 */
export interface DbCloneVerification {
  ok: boolean;
  measuredAt: string;
  tables: Array<{ table: string; source: number; target: number }>;
  /** 两边都有但行数不同的表 */
  mismatched: string[];
  sourceOnly: string[];
  targetOnly: string[];
}

export interface DbLedgerClone {
  sourceDb: string;
  clonedAt: string;
  verification: DbCloneVerification;
}

/** 复制集执行计划的步骤类型（草稿-保存模型：用户先排操作，保存后串行执行） */
export type ReplicaPlanStepKind =
  | 'add-replica'      // params: versionId?（缺省=当前版本）, dbMode?
  | 'remove-member'    // params: memberId
  | 'set-weight'       // params: memberId('primary'=主), weight
  | 'isolate-db'       // profile 级复制隔离
  | 'revert-db'        // 回切主库
  | 'dissolve';        // 关闭复制集

export interface ReplicaPlanStep {
  id: string;
  kind: ReplicaPlanStepKind;
  profileId: string;
  params?: {
    memberId?: string;
    versionId?: string;
    weight?: number;
    dbMode?: 'shared' | 'isolated';
    /** 项目级整组身份：同手势各 profile 的 add-replica 共享（Codex 第二十轮 P1） */
    projectGroupId?: string;
  };
  status: 'pending' | 'running' | 'done' | 'error' | 'skipped' | 'cancelled' | 'rolled-back';
  error?: string;
  /** 执行产物（add-replica 生成的成员 id / set-weight 的原权重），回滚用 */
  resultMemberId?: string;
  prevWeight?: number;
  /**
   * 破坏性/单向步骤已开始真实变更的标记（Codex 第二十四轮 P1）：校验期失败
   * （目标不存在等）零副作用，不置位；置位后步骤失败 = 现场可能有不可自动
   * 复原的部分效果，回滚必须如实保持 error 而非谎报 rolled-back。
   */
  mutationStarted?: boolean;
  startedAt?: string;
  endedAt?: string;
}

/** 一次「保存并执行」的完整记录（含失败与回滚日志 = 问题记录） */
export interface ReplicaPlan {
  id: string;
  branchId: string;
  status: 'running' | 'done' | 'error' | 'cancelled' | 'rolled-back';
  /** 失败策略：stop=停止剩余；rollback=停止并逆序回滚已完成步骤 */
  onFailure: 'stop' | 'rollback';
  steps: ReplicaPlanStep[];
  rollbackLog?: string[];
  createdAt: string;
  endedAt?: string;
}

/**
 * 单个服务（profile）的复制集配置。挂在 BranchEntry.replicaSets[profileId]。
 *
 * 主容器（branch.services[profileId]）即天然主成员，不重建不迁移——
 * 启用复制集是纯配置写入，零容器操作；解散（退回普通）= 收割全部成员容器
 * + 删本配置，分支回到与未启用时完全一致的状态。
 */
export interface ProfileReplicaSet {
  profileId: string;
  enabled: boolean;
  /** 主容器权重 0-100（与成员权重同一口径） */
  primaryWeight: number;
  members: ReplicaMember[];
  /**
   * profile 级「复制隔离」状态（2026-07-24 用户拍板的三步心智）：
   * 复制（克隆一次隔离库）→ 切换（全体副本重物化改连隔离库）→ 可回切。
   * absent = 副本连主库（普通态）。回切后本字段清除，快照留在台账。
   */
  isolated?: {
    dbName: string;
    snapshotId: string;
    isolatedAt: string;
  };
  createdAt: string;
  updatedAt: string;
}

/** Branch entry — simplified for CDS */
/**
 * 预览实例数据镜像的来源标记（CDS 托管 CDS，2026-09-16）。
 * 带这个字段的项目 / 分支是父实例脱敏后搬进子实例的只读数据：状态是采集时刻的状态，
 * 本实例上没有对应容器。SSOT 见 services/preview-mirror.ts。
 */
export interface PreviewMirrorTag {
  capturedAt: string;
  source: 'parent-cds';
  previewUrl?: string;
  previewUrls?: string[];
  subject?: string;
  /** 只读镜像的路由投影，不携带父实例的设置审计记录。 */
  routingIdentity?: { resourceNamespace: string; historicalSlugs: string[] };
}

export interface CiImageDiagnosis {
  code: 'not_triggered' | 'workflow_missing' | 'queued' | 'building' | 'startup_failed' | 'cancelled' | 'build_failed' | 'build_timed_out' | 'result_unsynced' | 'unknown';
  title: string;
  message: string;
  targetSha: string;
  checkedAt: string;
  actionUrl: string;
  actionLabel: string;
}

export interface BranchPin {
  kind: 'temporary' | 'permanent';
  createdAt: string;
  expiresAt?: string;
  actor: string;
  reason: string;
  authorizationRef?: string;
}

export type PreviewReclaimRecord = {
  at: string;
  cause: 'startup' | 'memory' | 'idle' | 'capacity' | 'disk' | 'manual' | 'api';
  operationId?: string;
  result: 'cooled' | 'pending' | 'removed' | 'unconfirmed' | 'cancelled';
  profileId?: string;
  containerId?: string;
  usedPercent?: number;
  reason: string;
};

export interface BranchEntry {
  /** CDS login required at this branch's registered HTTPS site. */
  hostedSso?: import('./services/hosted-sso.js').HostedSsoConfig;
  /** 逻辑归档仍保留服务、工作区与数据；到期前可恢复。 */
  archive?: { archivedAt: string; retireAt: string; reason: string; actor: string } | null;
  /** 整组未就绪的连续观察起点，完全就绪后清空。 */
  incompleteSince?: string | null;
  restoredFromArchiveAt?: string;
  /** 父实例镜像来的只读分支（预览实例专用），生产实例永远没有这个字段 */
  mirror?: PreviewMirrorTag;
  id: string;
  /**
   * 删除进行中标记（Codex 第十六轮 P1）：删除路由在遍历快照台账/拆容器之前
   * 置位。复制集的克隆完成回调（隔离/保护罩/成员物化）看到该标记即放弃入账
   * 并就地清掉刚克隆的库——否则「删除已扫过台账 → 克隆完成追加新快照 →
   * removeBranch」的间隙会留下永久无主的隔离库/专用实例容器。删除失败时回滚
   * 清位；进程崩溃残留该标记也无害（重试删除即收敛）。
   */
  deleting?: boolean;
  /**
   * 该分支所属项目。PR_B.1 起为必填 — migrateProjectScoping() 启动时把
   * pre-P4 / 孤儿引用补齐到 legacy project 的真实 id。消费方不再需要
   * `b.projectId || 'default'` 兜底。
   */
  projectId: string;
  /** Original git branch name */
  branch: string;
  worktreePath: string;
  /** Per-profile container state */
  services: Record<string, ServiceState>;
  /** 当前部署候选的独立网络，不改变既有服务网络。 */
  replacementNetwork?: string;
  replacementOperationId?: string;
  replacementNetworks?: string[];
  /**
   * Overall branch status.
   * `restarting` is a transient state entered when a container is being
   * hot-reloaded via `docker restart` without teardown — the proxy layer
   * treats it like `starting` (serves a loading page) so users never see
   * a 502 during the restart window.
   */
  status: 'idle' | 'building' | 'starting' | 'running' | 'restarting' | 'stopping' | 'error';
  errorMessage?: string;
  /** 最近一次分支部署事实记录。旧分支无该字段时按现有状态降级。 */
  lastDeploymentRunId?: string;
  /** 项目历史轮换时保留本分支末次部署的核对字段。新部署和预览退场时失效。 */
  previewRunReceipt?: Pick<DeploymentRun, 'id' | 'projectId' | 'branchId' | 'versionId' | 'status' | 'phase' | 'finishedAt'>;
  /** 远端原操作资格；取消或较新代次后拒绝旧执行器心跳。 */
  remoteDeployment?: RemoteDeploymentOwner;
  /** 当前运行态对应的不可变部署版本。DeploymentVersion 落地前保持为空。 */
  currentVersionId?: string;
  createdAt: string;
  lastAccessedAt?: string;
  /** User favorite flag — favorites are sorted to the top */
  isFavorite?: boolean;
  /** User notes — free-text annotation shown beside branch name */
  notes?: string;
  /** User tags — labels for filtering and categorization */
  tags?: string[];
  /** Color marker — marks branch as actively debugging, prevents priority stop */
  isColorMarked?: boolean;
  /** Pinned to a specific commit hash (detached HEAD). Cleared on next deploy. */
  pinnedCommit?: string;
  /** ID of the executor this branch is deployed on (scheduler mode) */
  executorId?: string;
  /** Dynamically allocated preview port (path-prefix routing proxy for port mode) */
  previewPort?: number;
  /**
   * Scheduler heat state. Set by SchedulerService; undefined when scheduler disabled.
   * See `doc/design.cds.resilience.md` §三.
   */
  heatState?: BranchHeatState;
  /**
   * User explicitly pinned this branch — scheduler must never evict it.
   * The default branch and color-marked branches are also treated as pinned implicitly.
   */
  pinnedByUser?: boolean;
  /** New protections carry provenance; missing/malformed legacy provenance remains protected. */
  userPin?: BranchPin;
  colorMarkPin?: BranchPin;
  /** Owner review of a legacy config pin, bound to the exact configured list. */
  configPinReview?: BranchPin & { configuredBranches: string[] };
  /**
   * Custom subdomain aliases for this branch. Each alias is a DNS label
   * (e.g. "paypal-webhook", "demo", "api-staging") that, when combined with
   * the configured `previewDomain`/`rootDomains`, routes traffic to THIS
   * branch in addition to its default `<slug>.<rootDomain>` subdomain.
   *
   * Use cases:
   *  - Stable URLs for third-party webhook receivers that can't be reconfigured
   *  - Memorable demo links ("demo.example.com" vs ugly branch slugs)
   *  - Front-end config pointing at a fixed API host
   *
   * Validation (enforced by routes/branches.ts PUT handler):
   *  - Each alias matches /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/ (DNS-safe)
   *  - No duplicates within the same branch
   *  - No collision with another branch's slug or aliases
   *  - Reserved labels (`www`, `admin`, `api-preview`, `switch`) are rejected
   *
   * Resolution is handled by `ProxyService.extractPreviewBranch()` — aliases
   * are checked BEFORE the default slug lookup, so an alias always wins.
   */
  subdomainAliases?: string[];
  /**
   * Full custom hostnames for this branch, such as "example.com" or
   * "www.example.com". Unlike subdomainAliases these are not combined with
   * CDS_ROOT_DOMAINS; the forwarder publishes them as exact Host routes.
   *
   * Edge/Nginx must also be configured to accept these hosts, typically via
   * CDS_CUSTOM_PREVIEW_HOSTS, otherwise traffic will never reach the forwarder.
   */
  customDomains?: string[];
  /**
   * Per-branch overrides keyed by BuildProfile.id. Each entry extends (rather
   * than replaces) the shared public BuildProfile — unset fields inherit from
   * the baseline. Merged into the effective profile by `resolveEffectiveProfile`
   * at container start time.
   *
   * Absent / empty = pure inheritance (legacy behavior).
   */
  profileOverrides?: Record<string, BuildProfileOverride>;
  /**
   * 分支级「临时额外服务」(branch-local extra services) —— 2026-06-29。
   *
   * 设计目标(用户要求):项目级 build profiles 是**稳定底座**(改它走 dashboard 审批、影响全体);
   * 而**单条分支**可以在底座之上**临时追加自己的服务/容器**(比如把某个模块拆成独立服务做实验),
   * 这些额外服务:
   *   - 只在**这条分支**部署,跑在分支专属网(cds-br-<id>)里,**不影响项目、不影响别的分支**;
   *   - **不进项目 profiles、不需要全局审批**;
   *   - 随分支生命周期走 —— **删分支即消失**(本字段挂在 BranchEntry 上,删分支连带清掉;
   *     额外容器由分支 teardown 一并 rm,分支网由 removeBranchNetwork 清理)。
   *
   * 兼容性:**纯增量、可选**。未声明(absent/空)的分支 = 与现状完全一致(老行为零回归)。
   * 合并规则见 `mergeBranchProfiles`:额外服务只能 ADD 新 id;与项目 profile 撞 id 时**以项目为准**
   * (保护底座,要按分支改项目服务请用 profileOverrides,不是这里)。
   */
  extraProfiles?: BuildProfile[];
  /** Inactive branch-local declarations keep their original storage identity and stopped runtime. */
  retiredExtraCount?: number;
  retiredExtraDigest?: string;
  retiredExtraProfilesAt?: string;
  /** Digest of an optional matching project backup. The raw snapshot id is not a branch capability. */
  retirementSnapshotDigest?: string;
  /** Only a full, healthy deploy of the current plan may re-enable in-place starts. */
  retirementNeedsDeploy?: boolean;
  /** Explicit branch-local omission of baseline services; absent/empty preserves inheritance. */
  excludedProjectProfileIds?: string[];
  /**
   * 复制集模式（2026-07-23，design.cds.replica-set）：按 profileId 粒度，
   * 让单个服务在同一入口下并排跑多个历史版本。absent/空 = 普通模式（现状零回归）。
   * 流量分配见 forwarder-route-publisher（replicaGroup 路由）+ route-resolver（权重/粘性）。
   */
  replicaSets?: Record<string, ProfileReplicaSet>;
  /**
   * 复制集隔离库快照台账（保留语义）：成员下线后隔离库不删，记录在这里，
   * 手动删除才 drop。详见 ReplicaDbSnapshot。
   */
  replicaDbSnapshots?: ReplicaDbSnapshot[];
  /** 复制集执行计划记录（活跃 + 历史，保留最近 20 条；含失败/回滚日志 = 问题记录） */
  replicaPlans?: ReplicaPlan[];
  /**
   * 复制集管理模式二选一（2026-07-24 用户拍板）：container = 容器级逐容器管理；
   * project = 项目级整组管理。首次保存计划时钉住；全部副本关闭后自动清除，
   * 之后才允许换另一种模式。absent = 尚未启用复制集。
   */
  replicaMode?: 'container' | 'project';
  /**
   * 波3 配置树:分支派生溯源(2026-07-06,快照拷贝语义)。
   *
   * 三层判定策略(design.cds.config-tree):
   *   1. 手动创建(POST /branches 带 sourceBranchId)= 显式选择、**真拷贝**:
   *      深拷贝来源分支的 profileOverrides + extraProfiles(拷贝赢项目模板),之后各自独立;
   *   2. webhook push 自动建分支 = 保持项目模板,**不猜**来源(push payload 无可靠派生信号);
   *   3. PR opened/reopened = 仅回填指针(base 分支),**不拷贝配置**(分支往往已按模板部署,
   *      静默改写违反最小惊讶);要拷贝走显式端点 POST /branches/:id/copy-config-from/:sourceId。
   *
   * 快照拷贝(用户拍板):拷贝后两分支各自独立,父分支后续改动**不会**跟随;
   * 指针仅用于溯源展示与「一键拉取配置」入口。纯增量可选字段,旧数据零迁移。
   */
  derivedFromBranchId?: string;
  /** 来源分支的 git 分支名(来源被删后仍可展示) */
  derivedFromBranchName?: string;
  /** 派生指针写入时间(ISO) */
  derivedAt?: string;
  /**
   * GitHub Checks integration — populated when the branch was
   * auto-created by a webhook push or the user linked a repo to the
   * owning project. Used to post check-run status back to GitHub
   * (PR "Checks" panel) as the branch deploys.
   *
   * - `githubRepoFullName`: "owner/repo" copied from the project at
   *   webhook-dispatch time. Cached on the branch so a project re-link
   *   doesn't break ongoing check runs.
   * - `githubCommitSha`: the head SHA that triggered the current deploy.
   *   Required by GitHub's POST /check-runs.
   * - `githubCheckRunId`: the id returned by POST /check-runs so the
   *   deploy-complete path can PATCH the same run instead of creating
   *   a new one.
   * - `githubInstallationId`: the GitHub App install id that has write
   *   access to the repo. Cached so check-run updates don't need to
   *   walk back through the project record.
   */
  githubRepoFullName?: string;
  githubCommitSha?: string;
  /** Time when CDS last accepted a GitHub push/check metadata update for this branch. */
  lastPushAt?: string;
  /** Time when CDS last accepted/attempted to dispatch a deploy request. */
  lastDeployDispatchAt?: string;
  /** Commit SHA attached to the last deploy dispatch request. */
  lastDeployDispatchCommitSha?: string;
  /** Source that created the last deploy dispatch request. */
  lastDeployDispatchSource?: 'webhook' | 'manual' | 'system';
  /** queued 表示自更新暂缓，部署端尚未接收。 */
  lastDeployDispatchStatus?: 'dispatching' | 'queued' | 'accepted' | 'failed' | 'interrupted';
  /** Failure reason when the deploy dispatch itself failed before deployment started. */
  lastDeployDispatchError?: string;
  /** 自更新入口明确返回 503 后的持久化补发；最多 3 次/30 分钟。 */
  maintenanceDeferredDeploy?: { commitSha: string; createdAt: string; attempts: number; claimed?: boolean };
  /**
   * 2026-06-23：本轮 webhook 部署派发的**首次**派发时间（ISO）。与
   * lastDeployDispatchAt 不同——后者每次 reconciler 重试都会被刷新成最新
   * 重试时刻，导致「自派发以来的时长」永远归零、age 上限永不触发，正是
   * 「7 小时前的构建还在跑」幽灵的根因之一。本字段在 markWebhookDeployDispatch
   * 收到全新派发（新 commit / 上一轮已终态）时打戳，重试路径**不更新**，
   * 因此 reconciler 可以据此判断「这个派发已经太老，放弃重试」。
   */
  deployDispatchFirstAt?: string;
  /**
   * 2026-06-23：本轮 webhook 部署派发已被 reconciler 自动重试的次数。
   * 每次 dispatchRecoveredWebhookDeploys 真正重新 POST /deploy 时 +1；
   * markWebhookDeployDispatch 收到全新派发时归 0。达到上限
   * （CDS_DEPLOY_DISPATCH_MAX_RETRIES，默认 3）后不再重试，避免无限重试风暴。
   */
  deployDispatchRetryCount?: number;
  /** GitHub user login that triggered the latest webhook touching this branch. */
  githubSenderLogin?: string;
  /** Original GitHub avatar URL from webhook payload.sender.avatar_url. */
  githubSenderAvatarUrl?: string;
  githubCheckRunId?: number;
  githubInstallationId?: number;
  /**
   * 2026-06-23 极速版（CI 预构建）新增 —— CI 镜像就绪状态。
   *
   * 仅对走「极速版」部署模式的分支有意义。push 进来后 CDS 不立即本机编译,
   * 而是置 'waiting' 等 GitHub Actions 把该 commit 编译成 ghcr 镜像;CI 完成的
   * `workflow_run.completed` webhook 到达后:
   *   - conclusion=success → 'ready' → 触发 docker pull + deploy
   *   - 否则 → 'failed'（前端提示「CI 构建失败,可切回源码编译」,不自动回退）
   *
   * 非极速版分支不设此字段,行为不变（push 即本机编译）。
   */
  ciImageStatus?: 'waiting' | 'ready' | 'failed';
  /** 对账原因绑定到目标 SHA；新 push/完成回执时清空，避免旧原因覆盖新状态。 */
  ciDiagnosis?: CiImageDiagnosis | null;
  /** 同提交、同次 GitHub 工作流的回执时间。receivedAt 是 CDS 收到终态的时间。 */
  ciRunTiming?: { targetSha: string; runId: number; attempt: number; queuedAt?: string; startedAt?: string; receivedAt?: string };
  /** 极速版正在等待 CI 构建的目标 commit SHA（用于 workflow_run 的 head_sha 匹配）。 */
  ciTargetSha?: string;
  /** 最近一次匹配到的 CI workflow_run 结论（success / failure / cancelled / timed_out …）。 */
  ciWorkflowConclusion?: string;
  /** 关联的 GitHub Actions run 页面 URL,前端「等待中 / 失败」态可一键跳转查看。 */
  ciWorkflowRunUrl?: string;
  /**
   * 进入极速版「等待 CI 镜像」态的时刻（ISO）。看门狗据此判定 waiting 是否超时
   * （等不到 workflow_run.completed —— 分支缺 branch-image.yml / CI 未运行 / 投递丢失）。
   * 缺省时看门狗退回 lastPushAt 计时。
   */
  ciWaitingSince?: string;
  /**
   * 极速版镜像未就绪的人类可读原因（看门狗超时或 CI 失败时写）。前端「CI 镜像未就绪」
   * 卡片展示此文案,替代过去把它误渲染成「容器停止 · 无记录」。
   */
  ciImageError?: string;
  /**
   * PR number this branch is associated with (via webhook `pull_request`
   * event). Populated when CDS first sees a PR opened/reopened from this
   * branch. Used so subsequent deploys can refresh the bot comment
   * instead of duplicating it.
   */
  githubPrNumber?: number;
  /**
   * Id of the Railway-style preview-URL bot comment posted on the PR.
   * Set when the first PR-opened event is handled and the comment is
   * created; on later push events the webhook dispatcher will PATCH the
   * same comment instead of creating a new one, so the PR thread stays
   * quiet.
   */
  githubPreviewCommentId?: number;
  /**
   * PR_C.1 起的分支级运营计数。与 Project 同名字段是项目维度汇总，
   * 这里是分支维度。所有字段 optional，未设视作 0。
   */
  deployCount?: number;
  pullCount?: number;
  stopCount?: number;
  /** 该分支被 AI agent 占用过的总次数。 */
  aiOpCount?: number;
  /** 该分支被标记 / 取消调试灯泡的总切换次数。 */
  debugCount?: number;
  /** 最近一次 AI 占用的 ISO 时间戳。 */
  lastAiOccupantAt?: string;
  /** 最近一次成功拉取代码的 ISO 时间戳。 */
  lastPullAt?: string;
  /** 最近一次成功部署完成的 ISO 时间戳。 */
  lastDeployAt?: string;
  /**
   * 2026-06-21：本轮 deploy/build/restart 真正开始执行的 ISO 时间戳。
   * 在 status 切到 'building' 或 'restarting' 的那一刻打戳（部署、手动重启、预览自动唤醒）。
   * 用途：预览等待页 `/_cds/waiting-status` 的"已等待 / 预计还需"必须以
   * **本轮构建/重启开始**为锚点。在途构建的 op-log 直到 finalize 才落库，期间
   * getLogs() 只有上一轮已完成的部署 → 若以历史 op-log 兜底会算成"几小时/几天"
   * 误判 overdue。本字段是唯一可靠的在途构建起点（修复 PR #865 Codex P2
   * 「Use the active redeploy start time for waiting ETAs」）。
   */
  lastDeployStartedAt?: string;
  /**
   * 2026-07-09：构建并发闸（build-gate）排队可视化。本轮部署中仍在排队等
   * 构建槽位的服务快照——分支卡据此显示「排队中 · 前面还有 N 个」，并把
   * 排队时间从「耗时 vs 预计」对比中剔除（排队 ≠ 构建慢，不该误报超时）。
   * 瞬态字段：deploy 起点重置、全部服务拿到槽位后清空、部署 finalize/error
   * 兜底清空、CDS 重启后 load-normalize 清残留（build-gate 是内存队列，
   * 重启后旧快照必然过期）。由 deploy-queue-tracker.ts 维护。
   */
  buildQueue?: {
    /** 本分支最早仍在排队的服务的入队时刻（ISO）。 */
    queuedAt: string;
    /** 排队位置（本分支各排队服务取最小值）。 */
    ahead: number;
    /** 正在构建的数量 / 并发上限（buildGateStatus 快照）。 */
    active: number;
    max: number;
    /** 仍在排队的 profileId 列表。 */
    serviceIds: string[];
  };
  /**
   * 2026-07-09：本轮部署累计的排队等待毫秒数（wall-clock，取「首个服务入队 →
   * 排队集合清空」的区间并集）。recordDeployDurationSample 与前端耗时对比
   * 都要减去它——ETA 中位数不被排队污染。
   */
  lastDeployQueueWaitMs?: number;
  /**
   * 2026-05-14: 容器最近一次进入 running 状态的 ISO 时间戳。
   * 由 reconcileBranchStatus() 在状态机切换到 'running' 时打戳。
   * 调度器（项目级 autoPublishAfterMinutes）
   * 以本字段为计时锚点 —— "完全启动成功之后开始算"。
   * 进入 running 后再回退到其他状态时**不清空**，下一次再次 running 才覆盖；
   * 这样调度器即便错过一拍也能基于上一次有效 ready 时间继续工作。
   */
  lastReadyAt?: string;
  /**
   * 2026-05-14: 最近一次容器被停止的 ISO 时间戳。
   * 涵盖用户主动 /stop、调度器空闲降温、远端执行器停止；不涵盖部署失败转 error
   * 状态（那个走 errorMessage）。UI 上配合 lastStopReason / lastStopSource 展示，
   * 解决"分支莫名变灰用户不知道为什么"的问题。
   */
  /** Bounded history survives restart, archive restoration and new deployments. */
  previewReclaims?: PreviewReclaimRecord[];
  lastStoppedAt?: string;
  /**
   * 停止原因的人类可读短语，UI 直接展示。例如：
   *   - "用户手动停止"
   *   - "调度器：空闲超过 15 分钟自动降温"
   *   - "调度器：超出热容量上限被驱逐"
   *   - "远端执行器停止"
   */
  lastStopReason?: string;
  /**
   * 停止发起方分类，用于过滤与统计：
   *   - 'user'      用户在 UI 上点了停止
   *   - 'scheduler' 调度器自动降温/驱逐
   *   - 'executor'  远端执行器
   *   - 'crash'     进程自行异常退出（非 0/143/137）
   *   - 'oom'       Docker / kernel 明确报告 OOMKilled
   *   - 'external'  未匹配到 CDS 意图的 docker kill / SIGKILL
   *   - 'cds'       CDS 生命周期操作（删除 / 重部署替换 / 清理旧容器）
   *   - 'webhook'   GitHub webhook / 外部事件触发
   *   - 'ai'        AI Agent 通过 API 触发
   *   - 'system'    其他系统侧（垃圾回收 / janitor 等）
   */
  lastStopSource?: 'user' | 'scheduler' | 'executor' | 'crash' | 'oom' | 'external' | 'cds' | 'webhook' | 'ai' | 'system';
  /**
   * 2026-06-20：自动发布（auto-publish）最近一次成功把分支从源码/热加载切到
   * 发布版并重建的 ISO 时间戳。与 lastStopReason 是兄弟字段，但语义不同——
   * 这是"成功切到发布版"而非"被停止"，redeploy 成功路径**不能**钉 lastStoppedAt
   * （否则 UI 会在一个正在运行的分支上误报"已停止"）。
   *
   * 病根（任务 3）：原来 auto-publish 的 release 重建只写一条 activity log，
   * 分支卡片上没有任何持久态标记说明"我现在是被自动发布过的 release 版"，
   * 用户看到容器重建一次却不知道为什么——把"发布版 vs 热加载"切换变得隐形。
   * 本字段让这次模式跃迁在分支态里可观测。
   */
  lastPublishAt?: string;
  /**
   * 自动发布的人类可读原因短语，UI 直接展示。例如：
   *   - "项目设置：启动满 30 分钟，已自动切到发布版并重新部署（web=prod）"
   */
  lastPublishReason?: string;
}

/** State of a single service (one build profile instance) within a branch */
/** 可切换入口的实际运行身份；不保存环境变量或构建日志。 */
export interface ServiceRuntimeRef {
  runtimeKind?: 'static';
  staticWeb?: StaticWebRuntime;
  containerName: string;
  hostPort: number;
  containerId?: string;
  creationIssued?: boolean;
  networkName?: string;
  connectedNetworks?: string[];
  aliasNetworks?: string[];
  deployedMode?: string;
  deployedImage?: string;
  sourceCheckoutPath?: string;
  sourceCommitSha?: string;
}

export interface ServiceState {
  /** Bound to a single container. Persist before starting, so a controller restart
   * must observe the outcome before it can spend another attempt. */
  previewRecovery?: {
    containerId: string;
    phase: 'starting' | 'backoff' | 'failed' | 'observing';
    attempts: number;
    changedAt: number;
    nextAt: number;
  };
  runtimeKind?: 'static';
  staticWeb?: StaticWebRuntime;
  profileId: string;
  containerName: string;
  /** Host port allocated for this service */
  hostPort: number;
  containerId?: string;
  creationIssued?: boolean;
  status: 'idle' | 'building' | 'starting' | 'running' | 'restarting' | 'stopping' | 'stopped' | 'error';
  buildLog?: string;
  errorMessage?: string;
  /**
   * 2026-05-14：容器**真正启动成功那一刻**实际使用的 deploy mode id
   * （= 当时 resolveEffectiveProfile 的 activeDeployMode）。这是"在跑的
   * 是不是发布版"的唯一真相来源——卡片徽章据此判断真实态 vs 配置意图，
   * 不再只看 profileOverrides。空串 = 源码/默认模式启动。
   * undefined = 该容器在本字段引入前启动（旧数据），徽章回退到配置语义。
   */
  deployedMode?: string;
  /** 当前容器实际使用的镜像引用；用于生成不可变 DeploymentVersion。 */
  deployedImage?: string;
  /** 当前源码容器实际挂载的部署专用目录；重启时继续使用同一份源码。 */
  sourceCheckoutPath?: string;
  /** 部署专用目录的实际完整 Git 提交。 */
  sourceCommitSha?: string;
  networkName?: string;
  connectedNetworks?: string[];
  aliasNetworks?: string[];
  /** 实际继续服务的已确认版本；切换后保存新版本身份，主动停止时清除。 */
  servingRuntime?: ServiceRuntimeRef;
  /** 已保留端口和身份的新容器；不会成为公网入口。 */
  pendingRuntime?: ServiceRuntimeRef;
  /** 仍被同网的旧服务使用的版本；实际占用继续纳入容量。 */
  retainedRuntimes?: ServiceRuntimeRef[];
}

/** 分支部署的触发来源。 */
export type DeploymentRunTrigger = 'webhook' | 'manual' | 'retry' | 'scheduler' | 'system';

/** DeploymentRun 的持久化状态机。running / failed / cancelled 为终态。 */
export type DeploymentRunStatus =
  | 'pending'
  | 'queued'
  | 'preparing'
  | 'building'
  | 'starting'
  | 'verifying'
  | 'running'
  | 'failed'
  | 'cancelled';

/** 结构化失败事实。AI 解释层只能消费此结构和 evidenceRefs，不得反向改写。 */
export interface DeploymentFailure {
  code: string;
  owner: 'code' | 'config' | 'cds' | 'external' | 'unknown';
  retryable: boolean;
  summary: string;
  serviceId?: string;
  phase?: string;
  evidenceRefs: string[];
  suggestedAction?: string;
}

/** DeploymentRun 内严格递增、可断线续传的事件。 */
export interface DeploymentRunEvent {
  seq: number;
  at: string;
  phase: string;
  level: 'info' | 'warn' | 'error';
  status: string;
  message: string;
  detail?: Record<string, unknown>;
  evidenceRefs?: string[];
}

/**
 * 一次分支部署的唯一事实记录。
 *
 * 记录必须在 pull / build / docker 等副作用之前创建。events 是有界窗口，
 * seq 终身递增；firstEventSeq 告诉续传客户端窗口是否已经截断。
 */
export interface PersistedDeploymentIntent {
  /** 配对记录损坏时拒绝重放，覆盖请求身份及全部私有执行输入。 */
  inputDigest: string;
  schema: 1;
  runId: string;
  operationId: string;
  generation: number;
  admissionGeneration: number;
  request: BranchOperationRequest;
  inputPayload: string | SealedSecret;
  keyScope?: 'node';
  /** Supplementary waiting progress, bound to inputDigest and revalidated before execution. */
  artifactCheckpoint?: string | SealedSecret;
}

export interface DeploymentRun {
  id: string;
  projectId: string;
  branchId: string;
  trigger: DeploymentRunTrigger;
  status: DeploymentRunStatus;
  phase: string;
  seq: number;
  firstEventSeq: number;
  commitSha?: string;
  versionId?: string;
  operationId?: string;
  operationGeneration?: number;
  /** 原请求的受理顺序；强制重建续接不因执行代次递增而成为更晚意图。 */
  operationAdmissionGeneration?: number;
  profileId?: string;
  environmentAuditIds?: string[];
  executorId?: string;
  /** 挂接版本改变配置哈希时，保留受理身份供在途镜像保护核对。 */
  admissionConfigHash?: string;
  configHash?: string;
  startedAt: string;
  updatedAt: string;
  heartbeatAt?: string;
  finishedAt?: string;
  failure?: DeploymentFailure;
  events: DeploymentRunEvent[];
}

export interface DeploymentVersionProfile {
  profileId: string;
  name: string;
  artifactImage: string;
  /** 版本创建时的完整CI输入范围；历史重放不得借当前配置缩窄等价证明。 */
  buildScope?: string[];
  staticWeb?: StaticWebConfig;
  artifactKind: 'prebuilt-image' | 'managed-image' | 'legacy-runtime';
  reusable: boolean;
  reuseBlockedReason?: string;
  runtimeCommand?: string;
  containerPort: number;
  containerWorkDir?: string;
  pathPrefixes?: string[];
  subdomain?: string;
  webEntry?: WebEntryConfig;
  dependsOn?: string[];
  readinessProbe?: ReadinessProbe;
  startupSignal?: string;
  deployedMode?: string;
}

/** Human-facing browser entry declared by one build profile. */
export interface WebEntryConfig {
  /** User-defined label rendered in CDS. */
  name: string;
  /** Same-origin page path. Operational probe paths are not allowed. */
  path: string;
  /** Explicitly select this profile as the branch main entry when routing is ambiguous. */
  primary?: boolean;
}

/** 构建成功后生成的不可变部署版本；不保存环境变量明文或密钥。 */
export interface DeploymentVersion {
  id: string;
  projectId: string;
  branchId: string;
  commitSha: string;
  configHash: string;
  profiles: DeploymentVersionProfile[];
  migrations: Array<{ id: string; checksum?: string; status?: string }>;
  capabilities: Array<{ kind: string; bindingId: string; fingerprint?: string }>;
  createdByRunId: string;
  createdAt: string;
}

/** A build/operation log event */
export interface OperationLogEvent {
  step: string;
  status: string;
  title?: string;
  detail?: Record<string, unknown>;
  log?: string;
  chunk?: string;
  timestamp: string;
}

/** A tail snapshot of docker logs captured when a deployment finalizes. */
export interface OperationLogContainerSnapshot {
  profileId: string;
  containerName: string;
  hostPort?: number;
  status?: ServiceState['status'] | string;
  capturedAt: string;
  tailLines: number;
  source: 'deploy-finalize' | 'deploy-error';
  logs: string;
  message?: string;
}

/** Append-only CDS-owned container log archive. */
export interface ContainerLogArchiveEntry {
  id: string;
  branchId: string;
  projectId?: string;
  profileId: string;
  containerName?: string;
  hostPort?: number;
  status?: ServiceState['status'] | string;
  capturedAt: string;
  source:
    | 'deploy-finalize'
    | 'deploy-error'
    | 'container-logs-api'
    | 'container-logs-stream'
    | 'pre-deploy-recreate'
    | 'manual-stop'
    | 'webhook-stop'
    | 'ai-stop'
    | 'system-stop'
    | 'scheduler-stop'
    | 'auto-lifecycle-stop'
    | 'crash-detected'
    | 'boot-reconcile'
    | 'branch-delete'
    | 'cleanup';
  sha256: string;
  byteLength: number;
  lineCount: number;
  masked: boolean;
  logs: string;
  message?: string;
}

/** A complete operation log */
export interface OperationLog {
  type: 'build' | 'run' | 'auto-build';
  startedAt: string;
  finishedAt?: string;
  /**
   * Timestamp when CDS judged the branch runtime to be truly ready.
   * This is stamped after container creation plus readiness/startup probes,
   * not when docker run starts.
   */
  runtimeStartedAt?: string;
  containerLogSnapshots?: OperationLogContainerSnapshot[];
  status: 'running' | 'completed' | 'error';
  events: OperationLogEvent[];

  // ───────────────────────────────────────────────────────────────────────
  // 2026-06-27 构建历史元数据（additive block）。
  //
  // 让「部署/构建历史」每一行能回答 为什么(触发器) / 干了什么(部署类型) /
  // 哪个版本(commit) / 什么时候开始(startedAt 已有)。全部 optional —— 旧
  // OperationLog 没有这些字段时前端优雅降级，不编造（no-rootless-tree）。
  // 写入点：branches.ts 的本地 / 远端两个 deploy opLog 创建处。
  // ───────────────────────────────────────────────────────────────────────

  /**
   * 本次构建的触发来源：
   *   - 'webhook'         GitHub push / PR webhook 自动派发
   *   - 'manual'          用户在 UI / cdscli 手动点部署
   *   - 'retry'           reconciler 对卡住/失败派发的自动重试（deployDispatchRetryCount>0）
   *   - 'cooldown-rewarm' 调度器把降温的分支重新唤醒（warm pool）
   *   - 'system'          其他系统侧自调（auto-lifecycle / 启动 reconcile 等）
   * 无法判定时省略（undefined），不强行归类。
   */
  triggerSource?: 'webhook' | 'manual' | 'retry' | 'cooldown-rewarm' | 'system';

  /**
   * 本次部署使用的部署模式（= resolveEffectiveProfile 解析出的 activeDeployMode）。
   * 空串 = 源码/默认模式；常见值如 'express' / 'static' / 'dev'。
   * 多 profile 时取首个非空模式。undefined = 旧记录未采集。
   */
  deployMode?: string;

  /** 本次部署锚定的 commit 完整 SHA（webhook 带入或 worktree HEAD 推导）。 */
  commitSha?: string;
  /** commitSha 的短哈希（前 7 位），UI 直接展示，省去前端再截断。 */
  shortCommit?: string;
}

export interface ReleaseArtifact {
  type: 'branch-preview' | 'image' | 'static' | 'generic';
  commitSha: string;
  branchId?: string;
  branchName?: string;
  previewUrl?: string;
  imageDigest?: string;
  artifactPath?: string;
}

export type ReleaseExecutionMode = 'project-script' | 'managed-script' | 'existing-script' | 'generated-compose' | 'generated-static';

/**
 * 生产发布的可执行合同。existing-script 复用项目自带脚本；另外两种模式由
 * CDS 根据不可变版本信息生成脚本，项目仓库无需预置发布脚本。
 */
export interface ReleaseStrategy {
  mode: ReleaseExecutionMode;
  /** Default: the project's CI-tested file, read at the immutable release commit. */
  scriptFile?: string;
  /** Project-owned workflow which tests the release contract; never image CI. */
  ciWorkflowFile?: string;
  /** Explicit fallback only: script maintained in CDS, not in the project. */
  script?: string;
  /** existing-script 模式下的项目脚本或命令。 */
  command?: string;
  /** generated-compose 模式下相对远端 Git 仓库根目录的 compose 文件。 */
  composeFile?: string;
  /** generated-compose 模式的稳定 compose project name。 */
  composeProject?: string;
  /** generated-static 模式的确定性构建命令。 */
  buildCommand?: string;
  /** generated-static 模式下相对发布 worktree 的构建产物目录。 */
  artifactDirectory?: string;
  /** generated-static 模式下保存 releases/current/previous 的远端目录。 */
  publicDirectory?: string;
  /** 创建策略时的自动检测证据，便于后续审计配置为何如此。 */
  detectedFrom?: string[];
}

/**
 * 监控中心里由人手动添加的探测目标（2026-09-08）。
 *
 * 与分支预览服务（从 BranchEntry 推导）和生产发布目标（从 ReleaseTarget 推导）
 * 并列成为第三类探测来源。前两类是「系统替你盯」，这一类是「你让系统盯」——
 * 第三方依赖、上游网关、还没接进 CDS 的旧服务，都归这里。
 *
 * 只存定义，不存采样：采样与故障台账仍由 uptime-monitor 统一记在自己的落盘文件里，
 * 定义删掉后该目标的台账会在下一轮探测被清理。
 */
export type UptimeCustomMonitorKind = 'http' | 'keyword' | 'tcp' | 'health-json' | 'functional';

/**
 * 一次功能监控观测留下的证据（2026-09-09）。
 *
 * 存活监控只需要答「通不通」，一条 up/down 就够。功能监控问的是「返回的东西对不对」，
 * 于是**产物本身就是证据**：出了什么图、判据逐条怎么判的、这次发的什么提示词。
 * 不留证据的功能监控，红了以后没人说得清是模型抽风还是判据写错，最后只能被静音。
 */
export interface MonitorObservation {
  /** 产物地址含鉴权信息时，公开证据隐藏地址并说明原因。 */
  artifactProtected?: boolean;
  upstreamCalls?: import('./services/mcp-monitor.js').McpCallEvidence[];
  /** ISO 时间 */
  at: string;
  ok: boolean;
  elapsedMs: number;
  code?: number;
  /** 逐条判据结果，全部跑完（不短路），一眼看出四条里哪条挂了 */
  results: Array<{
    path: string;
    op: string;
    expected?: string;
    actual?: string;
    ok: boolean;
    err?: string;
  }>;
  /** 本次产物地址（生成的图片等），详情页画廊直接引用 */
  artifactUrl?: string;
  /** 本次真正发出去的请求体（随机项已展开）——排障第一件事就是看它 */
  requestBody?: string;
  /** 传输层失败（超时、连不上）的原因；判据不通过不算这里 */
  err?: string;
  /**
   * 被动监控这一次读到的样本量（窗口内真实调用次数）。
   * 0 意味着「这段时间根本没人用」——判据通过也不算数，界面必须另说。
   */
  sampleCount?: number;
}

export interface UptimeCustomMonitor {
  /** Only the MCP import route writes this sealed server-side configuration. */
  mcp?: import('./services/mcp-monitor.js').McpMonitorConfig;
  id: string;
  /** 展示名；留空时由服务端按地址派生（主机名 / host:port） */
  name: string;
  kind: UptimeCustomMonitorKind;
  /** http / keyword：完整地址（http 或 https） */
  url?: string;
  /** http / keyword：请求方法，默认 GET */
  method?: 'GET' | 'HEAD';
  /**
   * http / keyword：判存活的状态码规则，如 `200-299` / `200-399,401`。
   * 默认 `200-399`。空串与缺省同义。
   */
  expectedStatus?: string;
  /** keyword：响应体必须包含的文本（区分大小写） */
  keyword?: string;
  /**
   * health-json：要断言哪一条 check。
   *
   * 对应 IETF draft-inadarei-api-health-check 的 checks——它既可能是
   * `{"comp:measure": [{componentId, observedValue, status}]}`，也可能被实现简化成
   * 一个数组。匹配时先认 componentId 字段，再退回用 checks 的键名。
   */
  healthComponentId?: string;
  healthGuidance?: import('./shared/monitor-result.js').MonitorGuidance;
  /** health-json：断言取该 check 的哪个字段 */
  healthField?: 'status' | 'observedValue';
  /**
   * health-json：比较运算。
   *
   * 刻意是**有限枚举**而不是一句可解析的表达式：自由文本判据一旦开口，
   * 下一轮就会被要求加同义词和嵌套语法（CLAUDE.md 5.5 的熔断条件之一）。
   */
  healthOp?: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte';
  /** health-json：期望值。lt/lte/gt/gte 按数值比较，eq/ne 按规范化后的字符串比较 */
  healthValue?: string;
  /**
   * functional：请求方法。功能监控要真的把业务跑一遍，多数是 POST。
   */
  requestMethod?: 'GET' | 'POST';
  /**
   * functional：请求体模板（JSON 文本）。
   *
   * 支持 `{{randomPrompt}}` 占位：每次观测替换成一条随机提示词。
   * 固定提示词会被上游缓存，跑一万次也证明不了这条链路今天还活着。
   */
  requestBody?: string;
  /**
   * functional：判据列表，一次响应上判多条，全部通过才算通过。
   * 结构化三元组，不是表达式（见 monitor-assertions.ts 顶部的理由）。
   */
  assertions?: Array<{ path: string; op: string; value?: string }>;
  /**
   * functional：产物地址在响应里的路径，如 `data.imageUrl`。
   * 配了它，详情页才有画廊可看；没配就只留判据结果。
   */
  artifactUrlPath?: string;
  /**
   * functional：最近若干次观测的证据，新的在前。
   * 只留最近 N 条——监控是看趋势的，不是审计日志，无限增长会把台账撑爆。
   */
  observations?: MonitorObservation[];
  /** tcp：主机 */
  host?: string;
  /** tcp：端口 */
  port?: number;
  /** 探测间隔（秒）。缺省跟随实例全局间隔；小于全局间隔时按全局间隔执行 */
  intervalSeconds?: number;
  /** 单次探测超时（毫秒）。缺省跟随实例全局超时 */
  timeoutMs?: number;
  /** 归属项目；空 = 系统级（只有人类账号与全局 Key 可见） */
  projectId?: string | null;
  /**
   * 这条监控盯的是哪个环境（生产 / 预发 / 其他 / 分支预览）。
   *
   * 归一与推导一律走 services/monitor-environment.ts，那里是唯一判定源。
   * 注意：地址指着一条分支预览时，声明的值会被**结构性证据覆盖**成 preview——
   * 否则一条临时分支的监控只要自称 production 就能混进项目负责人的第一屏。
   */
  environment?: 'production' | 'staging' | 'other' | 'preview';
  /**
   * 观测方式（2026-09-10）。
   *
   *   active  —— 自己发一次真请求，按判据验收返回值。绿 = 我刚亲自跑通过一遍。
   *   passive —— 读被监控方统计好的真实流量窗口（错误率、未处理异常数）。
   *              绿 = 最近没人用坏，**前提是真的有人用**。
   *
   * 两种绿的含义不同，界面必须分开说，否则「没人用」会被读成「一切正常」
   * （degradation-must-alarm）。缺省 active，与存量监控的行为一致。
   */
  observeMode?: 'active' | 'passive';
  /**
   * passive 专用：样本量从哪读。**必填**——读不到样本量的被动监控是一条
   * 恒绿的假判据，零流量与全部成功在它眼里长得一模一样。
   *
   * 取值随 kind 解释（与本文件里 healthComponentId / assertions.path 的既有分工一致）：
   *   health-json —— 一个 componentId，读它的 observedValue；
   *   functional  —— 响应文档里的字段路径，如 `data.requestCount`。
   */
  sampleCountPath?: string;
  /**
   * 这条业务是否出现在项目的公开面板上。缺省 false —— 公开是显式动作，
   * 不是默认值：默认公开会让一条刚加的内部探针在下一次部署后对全网可见。
   */
  publicVisible?: boolean;
  /**
   * 对外叫法。公开面板上用它替代 name——内部名常带环境、组件与缩写
   * （「llmgw serving 未处理异常」），那是给自己人看的。留空就用 name。
   */
  publicName?: string;
  /** 自由标签，列表里用于分组与搜索 */
  tags?: string[];
  /** false = 手动暂停：不探测、不计故障、已开的故障就地收尾 */
  enabled: boolean;
  /**
   * 谁加的属于哪类主体（审计与归属，2026-09-09）。
   *
   * createdBy 早就有（人类用户名），但没有它答不出「这条是人加的还是 Agent 加的」。
   * 监控中心要答得出「谁加的、什么时候加的、从哪加的」——一个没人认领的监控红着，
   * 没人知道该找谁，最后的结局是被静音。
   */
  createdByKind?: 'human' | 'project-key' | 'global-key';
  /**
   * 从哪来的：
   *   manual     —— 人在面板上加的；
   *   agent-api  —— Agent 用项目 Key 自助登记的；
   *   discovered —— 自检端点自报的（监控自发现），由 CDS 每轮对账维护。
   *
   * discovered 的定义**不许人手改**：改了下一轮会被端点的声明覆盖，
   * 那是漂移源。要改就去改服务自己的自描述。
   */
  origin?: 'manual' | 'agent-api' | 'discovered';
  /** 自发现监控的稳定标识（端点 + componentId）。对账靠它，只有 discovered 才有。 */
  discoveryKey?: string;
  /**
   * 绑定的分支。
   *
   * Agent 自助登记的监控必然指向某条分支的预览地址，而分支是会消失的——
   * 分支删了监控还在，就变成一条永远红着的死地址，把真告警淹掉。
   * 所以登记时由服务端**反查**出它属于哪条分支并钉在这里，
   * 分支删除时随之清理（state.removeBranch 的级联）。
   */
  boundBranchId?: string;
  /**
   * 这个地址落在哪条分支的预览域名上（纯事实，不含寿命语义）。
   *
   * 与 boundBranchId 分开：那个管「分支没了就一起删」，只有 Agent 自助登记的才有；
   * 这个管「环境算不算分支预览」，**任何登记路径都要盖**——否则管理员手动加一条
   * 指着临时分支的监控会被算成生产，混进项目负责人的第一屏。
   */
  previewBranchId?: string;
  createdAt: string;
  updatedAt: string;
  createdBy?: string;
}

export interface ReleaseProjectIdentity {
  projectId: string;
  projectSlug: string;
  repository?: string;
}

export interface ReleaseTarget {
  /** Existing targets opt in explicitly; policy is preserved by every target update. */
  governance?: { required: boolean; enabledAt: string; enabledBy: string };
  id: string;
  projectId: string;
  name: string;
  type: 'ssh' | 'image-registry' | 'static-site' | 'webhook' | 'gitops' | 'k8s';
  createdAt: string;
  updatedAt?: string;
  createdBy?: string;
  isEnabled: boolean;
  /** 归档保留事故与配置证据，但不会再出现在可发布目标列表。 */
  lifecycle?: 'active' | 'archived';
  archivedAt?: string;
  archivedBy?: string;
  archiveReason?: string;
  environment?: 'production' | 'staging' | 'other';
  /** 同一项目同一环境最多一个启用的 canonical 目标。 */
  isCanonical?: boolean;
  /** 服务端从 Project 快照生成，禁止由调用方自由指定。 */
  projectIdentity?: ReleaseProjectIdentity;
  /** 缺省代表历史 existing-script 目标，保持向后兼容。 */
  strategy?: ReleaseStrategy;
  ssh?: {
    host: string;
    port: number;
    user: string;
    /** RemoteHost.id that owns the encrypted SSH private key. */
    privateKeyRef: string;
    appPath: string;
    deployCommand: string;
    rollbackCommand?: string;
    healthcheckUrl: string;
  };
}

export interface ReleasePlanStep {
  /**
   * **连接键：step.id 必须等于执行器 emitLog 该步时用的 phase。**
   *
   * 这个键其实一直存在于日志里，只是从没被声明过——于是 ReleasePlan.steps 定义了却
   * 端到端零消费，前端只能靠正则从日志 phase 反推步骤条，两边还各自漂移
   * （ssh-script 模板写 4 步、执行器实际发 6 个 phase）。新增或改名步骤时必须同时改
   * 执行器的 phase，判定逻辑统一在 services/release-steps.ts。
   */
  id: string;
  title: string;
  kind: 'ssh' | 'healthcheck' | 'record' | 'manual';
  command?: string;
}

export type ReleaseRunStepState = 'pending' | 'running' | 'done' | 'failed';

/** 某次运行里实际执行的一步。id 同 ReleasePlanStep.id，也同该步日志的 phase。 */
export interface ReleaseRunStep {
  id: string;
  title: string;
  kind: ReleasePlanStep['kind'];
  state: ReleaseRunStepState;
  startedAt?: string;
  finishedAt?: string;
}

/**
 * 本次运行的步骤快照。
 *
 * 刻意不存 index / total：两个数字与 steps 数组重复表达同一件事，必然漂移；
 * 「第 N / 共 M 步」一律由 steps 推导（services/release-steps.ts::releaseStepOrdinal）。
 */
export interface ReleaseRunProgress {
  planId: string;
  steps: ReleaseRunStep[];
  currentStepId?: string;
}

export interface ReleasePlan {
  id: string;
  projectId: string;
  name: string;
  template: 'project-script' | 'managed-script' | 'ssh-script' | 'generated-compose' | 'generated-static' | 'docker-compose-remote' | 'image-push' | 'webhook';
  targetType: ReleaseTarget['type'];
  steps: ReleasePlanStep[];
  failureStrategy: 'stop' | 'rollback';
  rollbackStrategy: 'command' | 'previous-release' | 'none';
  createdAt: string;
}

export interface ReleaseLogEntry {
  seq: number;
  at: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  phase?: string;
}

/** 发布前检查的单条结论。blocking 的 fail 才拦发布，warn 一律放行只做提示。 */
export interface ReleasePreflightCheck {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail';
  message: string;
  blocking: boolean;
}

/**
 * 落库的发布前检查结论。
 *
 * 病根：预检结论此前只是个内存对象直接 res.json 出去，`startRelease` 第一句又
 * 无条件重跑一遍 `preflight()` —— 一次「向导确认后立刻发布」要打两轮独立的
 * SSH + HTTP 探测，而**用户在向导里看到并据以决策的那一份，不是真正把关的那一份**。
 * 落库之后，向导那次的结论被 run 显式引用，两者是同一份。
 *
 * 复用不等于盲信：这里刻意存了 `createdAt` 与 `artifactCommitSha` ——
 * 结论过期、或分支 commit 已经变了（产物换了），就必须重跑而不是拿旧结论顶。
 * 判据见 release-retention.ts::canReuseReleasePreflight。
 */
export interface ReleasePreflightRecord {
  id: string;
  projectId: string;
  branchId: string;
  targetId: string;
  previewUrl?: string;
  operator?: string;
  ok: boolean;
  checks: ReleasePreflightCheck[];
  /** 本次结论所依据的产物（含 commitSha）。复用时按它比对现分支 commit。 */
  artifact?: ReleaseArtifact;
  artifactCommitSha?: string;
  /**
   * 结论生成时目标配置的指纹（releaseTargetConfigFingerprint）。
   *
   * 复用键只带 targetId 是不够的：运维在两分钟复用窗口里改了 host / 凭据 / appPath /
   * 发布命令 / healthcheckUrl，targetId 不变，旧结论会被套到一台连通性、仓库身份、
   * 脚本都没验证过的机器上（Codex P1）。缺省 = 阶段三早期入库的存量记录，
   * 一律**不允许复用**（宁可多跑一次预检，也不拿证明不了的结论放行）。
   */
  targetConfigFingerprint?: string;
  /**
   * 结论生成时**项目**身份的指纹。预检的 project-identity / remote-repository
   * 两项验的是项目仓库身份，不是目标：改 gitRepoUrl 时目标指纹不变，只比目标会漏。
   * 缺省 = 早期存量记录，一律不许复用。
   */
  projectIdentityFingerprint?: string;
  planId?: string;
  previousReleaseId?: string;
  createdAt: string;
}

/**
 * 渐进式 Agent 操作者声明。第一阶段仅采集，不参与鉴权或强制拦截。
 * `declared` 只代表调用方提供了通过格式校验的字段，绝不等同 `verified`。
 */
export interface AgentOperatorIdentitySummary {
  identityVersion: 0 | 1;
  confidence: 'legacy' | 'declared';
  agentSessionId?: string;
  threadId?: string;
  turnId?: string;
  skillName?: string;
  skillVersion?: string;
  operationReason?: string;
  /** 只记录字段名，不保留非法原值。 */
  invalidFields?: string[];
}

/**
 * ReleaseRun 的持久化状态机。
 * 终态：success / failed / rollback_success / rollback_failed。
 *
 * 历史上还有一个 'prechecking'，但全仓从未被任何代码赋值过——预检是 startRelease
 * 之前的同步前置动作，不落 run。它只出现在「在途状态字面量数组」里，反而让状态机
 * 表要为一个永不出现的状态表态。2026-07-28 阶段一止血时删除。
 */
export type ReleaseRunStatus =
  | 'queued'
  | 'running'
  | 'healthchecking'
  | 'success'
  | 'failed'
  | 'rollback_running'
  | 'rollback_success'
  | 'rollback_failed';

export interface ReleaseRun {
  forceReason?: string;
  productionHotfix?: boolean;
  governance?: import('./domain/release-governance.js').ReleaseGovernanceReceipt;
  batchId?: string;
  batchAttemptId?: string;
  releaseId: string;
  projectId: string;
  branchId: string;
  commitSha: string;
  artifact: ReleaseArtifact;
  targetId: string;
  planId: string;
  status: ReleaseRunStatus;
  startedAt: string;
  finishedAt?: string;
  /**
   * 执行心跳（ISO）。与分支侧 DeploymentRun.heartbeatAt 同口径：执行期周期刷新，
   * SSH 长静默阶段也照常打点。心跳过期即代表执行体已随进程消失（CDS 自更新 /
   * 重启），由 ReleaseService.reconcileInterruptedReleases 收敛为失败并释放目标。
   */
  heartbeatAt?: string;
  operator?: string;
  logs: ReleaseLogEntry[];
  seq: number;
  /**
   * 当前 logs 窗口里最早那条的 seq。logs 有上限（500 条），超出即从头部丢弃，
   * 客户端拿着 afterSeq 续传时必须能看出「你要的那段已经没了」。
   *
   * 存量 run 没有这个字段，被持久化层应急压缩过的历史 run 更是「头部已丢却无标记」。
   * 所以读侧一律走 release-log-buffer.ts::resolveReleaseFirstEventSeq 从 logs[0].seq
   * 推导，本字段只做空日志时的兜底，绝不能被当成可信真相直接读。
   */
  firstEventSeq?: number;
  /**
   * 本次发布依据的预检记录 id。缺省 = 阶段三之前入库的存量 run（当时预检不落库）。
   * 有它才能回答「这次发布放行的依据是哪一份结论、什么时候做的」。
   */
  preflightId?: string;
  /**
   * 最终入口探测失败后，自动恢复上一版本**成功完成**的时刻。
   *
   * 它是这条失败 run 的「恢复时刻」：生产在这一刻已经回到上一版本了，尽管本次 run
   * 终态仍是 failed。DORA 的恢复配对必须认它，否则会把一次几秒就自愈的失败算成
   * 「进行中故障」，一直挂到下一次成功发布，恢复时长与 ongoingCount 双双失真。
   * 刻意不为自动恢复新建 run —— 那不是一次「发布」，造假 run 会污染发布频率与
   * 变更失败率的分母。
   */
  autoRestoredAt?: string;
  /**
   * 最终入口探测失败、开始自动恢复的时刻 = 故障窗口的**起点**。
   *
   * 不能用 `finishedAt` 当起点：自动恢复跑在 failRun 之前，`finishedAt` 恒晚于
   * `autoRestoredAt`，用它配对会得到负数并被守卫整条丢掉（这正是上一版修复空转的原因）。
   */
  autoRestoreStartedAt?: string;
  previousReleaseId?: string;
  requestId?: string;
  operationId?: string;
  agentIdentity?: AgentOperatorIdentitySummary;
  rollbackOf?: string;
  rollbackTargetReleaseId?: string;
  /** 人类可读的失败摘要。保留给存量 UI；结构化事实一律读 failure。 */
  errorMessage?: string;
  /**
   * 结构化失败事实。刻意复用分支侧的 DeploymentFailure 结构（code / owner /
   * retryable / evidenceRefs / suggestedAction），不另发明一套字段名，
   * 让两条生命周期的失败展示与归因逻辑可以共用。
   */
  failure?: DeploymentFailure;
  /**
   * 本次运行的步骤快照（后端一等公民步骤模型）。
   *
   * 缺省代表阶段二之前入库的存量 run —— 前端必须优雅退化成通用骨架，不许白屏或报错。
   */
  progress?: ReleaseRunProgress;
  /** 本次运行实际执行策略的不可变快照，避免目标后改配置污染历史证据。 */
  executionSnapshot?: {
    mode: ReleaseExecutionMode;
    scriptSha256: string;
    /** Immutable evidence/cache for replay after a preview checkout is retired. */
    scriptContent?: string;
    summary: string;
    strategy: ReleaseStrategy;
  };
}

/** Persisted state */
/**
 * Scoped custom environment variable store.
 *
 * The reserved key `_global` holds variables shared across every project;
 * any other key is a projectId whose bucket overrides the global one at
 * container-launch time (project wins; global is the baseline).
 *
 * Shape purposely mirrors `{ _global: {...}, <projectId>: {...} }` from
 * the product spec so the dashboard UI can render a simple two-column
 * picker (scope → key/value pairs).
 */
export type CustomEnvStore = Record<string, Record<string, string>>;

/** Reserved scope key for project-independent (global) variables. */
export const GLOBAL_ENV_SCOPE = '_global';

/**
 * 部署耗时模式分类。与 deploy-runtime.ts 的 classifyDeployRuntime 输出对齐：
 *   - 'release' ：发布版（生产/编译产物运行，prod/release/static…）
 *   - 'source'  ：源码 / 热加载（dev watch / vite / 默认源码模式）
 * 历史中位预计耗时按 (projectId, mode) 分桶，互不串味。
 */
export type DeployDurationMode = 'release' | 'source' | 'restart';

/**
 * 部署耗时样本桶（2026-06-20）。
 *
 * 病根：分支构建中卡片只显示"已耗时 NN s"，用户不知道"还要等多久"。
 * 对应的历史样本不能用 OperationLog —— 那个 per-branch 上限 10 条、build/run
 * 混在一起、删分支即没。这里另立一份持久化样本台账，keyed by projectId + mode，
 * 每桶保留最近 N 条（毫秒，从 deploy 开始到 ready）。
 *
 * 系统级放 CdsState 顶层（与项目维度无关的存储位置选择，样本本身按 projectId
 * 分桶）；随 save() 落盘，跟随 JSON ↔ Mongo 存储切换。
 */
export interface DeployDurationSamples {
  /** key = `${projectId}::${mode}`，value = 最近若干条毫秒耗时（旧→新追加）。 */
  buckets: Record<string, number[]>;
}

/**
 * 单个 (project, mode) 桶的历史耗时估算结果。
 * medianMs = p50；sampleCount = 参与计算的样本数。无样本时 medianMs = null。
 */
export interface DeployDurationEstimate {
  medianMs: number | null;
  sampleCount: number;
}

/**
 * 分支卡片消费的部署预计耗时摘要（两种模式各一份），随 BranchSummary 下发，
 * 卡片无需额外请求即可在构建中展示"预计 MM:SS（近 N 次中位值）"。
 * 某模式无历史样本时 median 为 null —— 卡片只显示已耗时，不编造预计值
 * （no-rootless-tree：不假定不存在的数据）。
 */
export interface BranchDeployEstimate {
  releaseMedianMs: number | null;
  releaseSamples: number;
  sourceMedianMs: number | null;
  sourceSamples: number;
}

/**
 * 项目删除的容器清理墓碑（2026-07-15，Codex 两条 P2 的共同解）。
 *
 * DELETE /projects/:id 的容器物理清理是响应后异步执行的，存在两个竞态：
 *   1. 删的是最后一个项目时 state 变空，若异步段崩溃/docker 暂不可用，
 *      收割器的空库守卫会永远跳过 → 残留永不回收；
 *   2. 同 slug 项目被快速重建时，确定性容器名相同，迟到的 rm -f 会误删
 *      新项目的容器。
 * 墓碑把「要清理哪些容器」持久化进 state（显式意图，不依赖扫描推断），
 * 消费方在 rm 前用 docker inspect 的 Created 时间与 requestedAt 比对——
 * 容器比墓碑新 = 属于重建的后继项目，丢弃墓碑不动容器。
 */
export interface ContainerTeardownTombstone {
  containerName: string;
  /** 被删项目 id（审计用） */
  projectId: string;
  /** 墓碑写入时刻（ISO）。晚于此刻创建的同名容器属于后继项目，不许动。 */
  requestedAt: string;
  /**
   * 移除时必须连匿名数据卷一起删（`docker rm -f -v`）。
   *
   * 复制集专用隔离实例（cds-rsdb-*）的数据在**匿名卷**里，装的是生产派生克隆。
   * 墓碑路径原本一律跑 `docker rm -f`（不带 -v）：容器没了、卷永久失去追踪，
   * 既留着敏感数据又持续吃盘，谁也扫不到（Codex 第三十二轮 P1）。
   */
  removeVolumes?: boolean;
}

/**
 * 已删项目的 worktree 桶墓碑（Codex PR #1275 三轮 P2）。
 *
 * 删项目会 cascade 掉项目与分支记录，但**不删磁盘上的 worktree 目录**。孤儿对账
 * 为了不误删「迁移自扁平布局的遗留 worktree」，只在**已知项目桶**下枚举；项目一删，
 * 它的 id 就从清单里消失，那个桶从此再也不会被枚举 —— 里面的 worktree 永久占盘，
 * 而它们恰恰是最该回收的（已经没有任何分支认领）。
 *
 * 墓碑保住「这个 id 曾经是项目桶」这一事实，让对账还能进去。桶里所有 worktree
 * 回收干净后墓碑自动消失。
 */
export interface DeletedProjectWorktreeTombstone {
  projectId: string;
  /** 墓碑写入时刻（ISO），审计用。 */
  requestedAt: string;
}

export type { AcceptanceCase, AcceptanceTemplate, AcceptanceTask, AcceptanceSubmission, AcceptanceSummary, AcceptanceEnvironment, AcceptanceEvidence, AcceptanceReportSource } from './acceptance-types.js';

export interface LegacyDataCase {
  id: string; projectId: string; sourceIdentity: string; dataIdentity: string;
  marker: string; device: number; inode: number; birthtimeMs?: number; firstObservedAt: string; lastObservedAt: string;
  status: 'needs-owner' | 'protected' | 'backup-required';
  disposition?: 'business-data' | 'ephemeral-test' | 'unknown';
  confirmedBy?: string; confirmedAt?: string; note?: string;
}

export interface CdsState {
  globalEnvironmentChangeLog?: EnvChangeLogEntry[];
  /** Explicit owner opt-in for bounded read-only capacity collection. */
  hostCapacitySamplingEnabled?: boolean;
  /** 不可变模板版本与任务快照；跟随现有 backingStore 持久化。 */
  acceptanceTemplates?: import('./acceptance-types.js').AcceptanceTemplate[];
  acceptanceTasks?: import('./acceptance-types.js').StoredAcceptanceTask[];
  profileStorageBindings?: Record<string, import('./services/profile-storage-provision.js').ProfileStorageBinding>;
  profileStoragePublications?: Record<string, {binding: import('./services/profile-storage-provision.js').ProfileStorageBinding}>;
  /** Routing rules */
  routingRules: RoutingRule[];
  /** Build profiles */
  buildProfiles: BuildProfile[];
  /** All tracked branches */
  branches: Record<string, BranchEntry>;
  /** Next port index for allocation */
  nextPortIndex: number;
  /** Per-branch operation logs */
  logs: Record<string, OperationLog[]>;
  /** 分支部署唯一事实记录，key 为 DeploymentRun.id。旧状态可缺省。 */
  deploymentRuns?: Record<string, DeploymentRun>;
  /** 私有执行输入，Mongo 与对应 run 同文档落盘，不进入 run API 或 SSE。 */
  deploymentIntents?: Record<string, PersistedDeploymentIntent>;
  /** 不可变部署版本，key 为 DeploymentVersion.id。旧状态可缺省。 */
  deploymentVersions?: Record<string, DeploymentVersion>;
  /** Release targets keyed by id. */
  releaseTargets?: Record<string, ReleaseTarget>;
  /** Release plan templates keyed by id. */
  releasePlans?: Record<string, ReleasePlan>;
  /** 监控中心的自定义探测目标，key 为 UptimeCustomMonitor.id。旧状态可缺省。 */
  uptimeMonitors?: Record<string, UptimeCustomMonitor>;
  /** 总览订阅独立于探测开关；取消订阅不会改动共享探测或通知策略。 */
  monitorSubscriptions?: Record<string, { subscribed: boolean; updatedAt: string; updatedBy: string }>;
  monitorNotifications?: import('./services/alarm-route.js').MonitorNotificationSettings;
  mcpMonitorAudits?: import('./services/mcp-monitor.js').McpCallEvidence[];
  /** 待建索引：每条分支最近一次比对的摘要（发布页提醒用），key 为 branchId。旧状态可缺省。 */
  indexPlanSummaries?: Record<string, IndexPlanSummary>;
  /** 待建索引执行审计（谁确认、建了哪些、结果），新的在前，最多 200 条。旧状态可缺省。 */
  indexApplyAudits?: import('./services/mongo-index-catalog.js').IndexApplyJob[];
  /**
   * 落库的发布前检查结论，key 为 ReleasePreflightRecord.id。
   * 存量 state.json / mongo global 文档里**没有这个键**，所有读处必须 `?.` 兜底，
   * 否则 `Object.values(undefined)` 直接把 CDS 启动炸掉。
   */
  releasePreflights?: Record<string, ReleasePreflightRecord>;
  releaseGovernance?: import('./domain/release-governance.js').ReleaseGovernanceState;
  /** Durable ordered batches, including request receipts; old state may omit it. */
  releaseBatches?: Record<string, import('./domain/release-batch.js').ReleaseBatch>;
  /** Immutable release run records keyed by releaseId. */
  releaseRuns?: Record<string, ReleaseRun>;
  /** Per-branch append-only container log archives owned by CDS. */
  containerLogArchives?: Record<string, ContainerLogArchiveEntry[]>;
  /**
   * Legacy 全局 default branch（PR_A 之后改为 per-project，存在
   * Project.defaultBranch 上）。本字段仍由 setProjectDefaultBranch 同步刷新，
   * 仅保留给 proxy.ts 这种没有 projectId 上下文的 fallback 路径使用。
   * 等 PR_A.7 验收后改为只读 derive，由所有项目的 defaultBranch 推导。
   * @deprecated 新代码请用 stateService.getDefaultBranchFor(projectId)
   */
  defaultBranch: string | null;
  /**
   * User-defined environment variables, scoped by project.
   *
   * Reserved scope `_global` holds variables shared by every project
   * (pre-feature behaviour). Project-specific scopes (`<projectId>`)
   * override `_global` at deploy time, so a `JWT_SECRET` in project A
   * never leaks into project B.
   *
   * **PR_A 之后**：`_global` 桶仍保留作为历史 fallback；新写入由
   * setCustomEnvVar 路由到 `Project.customEnv`，scope='<projectId>' 时
   * 不再写入这个 store 而是直接写到对应项目。
   *
   * Legacy state.json files stored this as a flat `Record<string, string>`.
   * migrateCustomEnvByProject() in state.ts wraps the flat object into
   * `{ _global: <flat> }` on first load so existing callers keep working.
   *
   * In-memory shape is always the nested form after load; the migration
   * is idempotent (already-nested stays put).
   */
  customEnv: CustomEnvStore;
  /** CDS-managed infrastructure services (databases, caches, etc.) */
  infraServices: InfraService[];
  /** Stable platform storage owner; accepted durably during boot before runtime admission. */
  storageInstanceId?: string;
  storageBirths?: Record<string, import('./services/storage-provision.js').StorageBirth>;
  storageProvisionPublications?: Record<string, {service: InfraService; names: string[]; operationId: string}>;
  /** Project-scoped scheduled jobs owned by CDS. */
  scheduledJobs?: ScheduledJob[];
  /** Append-only scheduled job execution history. */
  scheduledJobRuns?: ScheduledJobRun[];
  /** Mirror acceleration enabled (npm/docker registry mirrors for faster builds in China) */
  mirrorEnabled?: boolean;
  /** Tab title override enabled (updates browser tab title with tag or branch short name) */
  tabTitleEnabled?: boolean;
  /**
   * Optional ticket-based SSO provider for human dashboard login.
   *
   * The contract is intentionally provider-neutral: a deployment may point it
   * at MAP, an internal portal, or another trusted identity broker without
   * adding provider-specific branches to CDS. The client secret is persisted
   * sealed by StateService and is never returned by public/status APIs.
   */
  ssoConfig?: CdsSsoConfig;
  /**
   * Legacy 全局 preview mode（PR_A 之后改为 per-project，存在
   * Project.previewMode 上）。新读路径请用 getPreviewModeFor(projectId)。
   * 本字段仍由 setProjectPreviewMode 同步刷新供 PR_A 灰度兼容。
   * @deprecated 用 stateService.getPreviewModeFor(projectId)
   */
  previewMode?: 'simple' | 'port' | 'multi';
  /** Registered executor nodes (scheduler mode) */
  executors?: Record<string, ExecutorNode>;
  /**
   * UI-controlled override for the warm-pool scheduler enable flag. When
   * defined, it supersedes `config.scheduler.enabled` at runtime so the user
   * can toggle the scheduler from the Dashboard without editing
   * `cds.config.json`. Persisted to state.json and re-applied on boot.
   *
   * `undefined` = no override (fall back to config file). `true` = forced on.
   * `false` = forced off (even if config file has enabled:true).
   */
  schedulerEnabledOverride?: boolean;
  /**
   * UI-controlled override for the warm-pool scheduler idle timeout
   * (`config.scheduler.idleTTLSeconds`, seconds). Same semantics as
   * `schedulerEnabledOverride`: when defined it supersedes the config-file
   * value at runtime and is re-applied on boot. `undefined` = no override.
   */
  schedulerIdleTTLOverride?: number;
  /**
   * UI-controlled override for the warm-pool scheduler hot-pool cap
   * (`config.scheduler.maxHotBranches`). Same semantics as
   * `schedulerEnabledOverride`. `undefined` = no override. `0` = unlimited.
   */
  schedulerMaxHotOverride?: number;
  imageRetentionCursor?: string;
  /**
   * UI-controlled override for the global janitor enable flag. When defined,
   * it supersedes `config.janitor.enabled` at runtime and is re-applied on boot.
   */
  janitorEnabledOverride?: boolean;
  /**
   * UI-controlled override for branch/container expiry in days.
   * Range is intentionally capped at 7 days so stale local containers cannot
   * accumulate indefinitely.
   */
  janitorWorktreeTTLOverride?: number;
  /** Data migration task history */
  dataMigrations?: DataMigration[];
  /** Per-branch/per-resource external access policies. Keyed by projectId:branchId:resourceId. */
  resourceExternalAccess?: Record<string, ResourceExternalAccessPolicy>;
  /** Resource-scoped database clone / create / restore task history. */
  resourceCloneTasks?: ResourceCloneTask[];
  /** Persistent-data observations are a disposition queue, never deletion permissions. */
  legacyDataCases?: LegacyDataCase[];
  /** Bounded last execution per host/keeper. Object identities live in native catalogs. */
  resourceRetirementExecutions?: Record<string, unknown>;
  /**
   * 正在直接占用基础设施数据面的短作业台账。轮换在撤销旧凭据前以此做 drain 门禁；
   * completed/failed 记录只保留有限历史，active 记录在进程崩溃后故意保持阻断，等待人工核对。
   */
  infraMaintenanceJobs?: InfraMaintenanceJob[];
  /**
   * 分支墓碑台账（PR 合并/关闭后分支被删，gone 页据此区分"已合并"与"已放弃"）。
   * Keyed by previewSlug（即预览子域名 slug，与 gone 页收到的 slug 同口径），
   * 这样 serveBranchGonePage(slug) 能直接命中。容量上限由 StateService
   * recordRemovedBranch 维护（保留最近 N 条，按 removedAt 淘汰最旧）。
   */
  removedBranches?: Record<string, BranchTombstone>;
  /** Registered remote CDS peers (for one-click cross-CDS data migration) */
  cdsPeers?: CdsPeer[];
  /**
   * P4 Part 1: multi-project support. Each Project groups branches,
   * build profiles, infra services, and routing rules under one name.
   *
   * Optional so that legacy state.json files (pre-P4) still parse. On
   * load, StateService.migrateProjects() ensures at least one "legacy
   * default" project exists and assigns all pre-existing resources to
   * it. Real multi-project creation lands in P4 Part 2.
   *
   * See doc/design.cds.multi-project.md, doc/spec.cds.project-model.md.
   */
  projects?: Project[];
  /**
   * Global (bootstrap-equivalent) Agent Keys. Each entry holds only the
   * sha256 of a `cdsg_<suffix>` plaintext. Unlike project-scoped keys,
   * these are not enforced by assertProjectAccess and CAN create new
   * projects — intended for onboarding a fresh Agent that needs to
   * provision a new project end-to-end. Revoke after the Agent is done.
   *
   * Absent for pre-feature state.json — migrateGlobalAgentKeys() is a
   * no-op that just ensures the array exists when needed.
   */
  globalAgentKeys?: GlobalAgentKey[];
  /** 身份层：主体表。缺省为空 = 尚未有任何主体，一切按存量行为走。 */
  principals?: Principal[];
  /** 身份层：用户级凭证（「发钥匙的钥匙」）。 */
  userCredentials?: StoredUserCredential[];
  /** 身份层：项目授权表，「要不要再批一次」的唯一判据。 */
  projectGrants?: ProjectGrant[];
  /** 与授权同属global原子快照；未确认写入重启时先恢复安全快照。 */
  humanAccessRecovery?: Record<string, {
    startedAt: string;
    mode: 'grants' | 'disabled';
    grants: ProjectGrant[];
    principal?: Principal;
  }>;
  /**
   * Legacy single-slot GitHub Device Flow token. Kept for installations
   * without CDS user sessions and for backwards-compatible state loading.
   * Authenticated multi-user installations use githubDeviceAuthByUser.
   */
  githubDeviceAuth?: GitHubDeviceAuth;
  /** GitHub Device Flow credentials isolated by CDS user id. */
  githubDeviceAuthByUser?: Record<string, GitHubDeviceAuth>;
  /**
   * Agent-authored configuration imports awaiting human approval.
   *
   * Workflow: an external agent (e.g. Claude Code running
   * cds-project-scan) generates a cds-compose YAML tailored to a
   * specific project and POSTs it to /api/projects/:id/pending-import.
   * The dashboard shows a badge with count; an operator reviews the
   * diff and either approves (parse + apply scoped to the project) or
   * rejects. Approved/rejected imports stay around with that status
   * for a short audit trail, then the frontend hides them.
   */
  pendingImports?: PendingImport[];
  /**
   * 被动授权 — agent 免密发起的授权申请队列。
   *
   * agent 直接 POST /api/projects/:id/access-requests 发起一条申请(无需预置密钥,
   * 按项目限量防刷),右下角审批盒(AccessRequestInbox,复用 pending-import 的被动审批
   * 底座)弹出。用户批准 → CDS 当场签发一把项目 AgentKey(授权密钥),明文挂在该申请
   * 记录上供发起方凭 pollToken 轮询一次取走(取走即清空明文,一次性交付)。拒绝 →
   * 标记 rejected。与 pendingImports 平级放顶层,审批盒一次列出所有项目的待批申请。
   */
  accessRequests?: StoredAccessRequest[];
  /** 设备附加信息单独分页。全局文档保留旧的身份投影，不把交付信封、密钥或摘要写入历史。 */
  deviceBindings?: DeviceBinding[];
  /** Paged separately from legacy requests, which can hold an undelivered project credential. */
  taskAccessRequests?: TaskAccessRequest[];
  /** 批准式设备接入/全失联恢复；凭据交付信封由发起方票据加密。 */
  identityConnections?: StoredIdentityConnection[];
  /**
   * FU-04 — worktree directory layout version.
   *
   *   - undefined / 1: legacy flat layout `<worktreeBase>/<slug>`
   *     (pre-FU-04). Every branch in every project shares one
   *     directory, so two projects with the same branch name (e.g.
   *     "main") collide.
   *   - 2: per-project layout `<worktreeBase>/<projectId>/<slug>`.
   *     New branches always land here. On first boot after the
   *     upgrade, `WorktreeService.migrateFlatLayoutIfNeeded()`
   *     symlinks every surviving legacy entry into
   *     `<worktreeBase>/default/<slug>` and rewrites each
   *     `BranchEntry.worktreePath` accordingly.
   *
   * The migration is guarded by this counter so boots after the
   * one-shot move don't repeatedly re-scan the legacy layout.
   */
  worktreeLayoutVersion?: number;
  /**
   * 项目删除的容器清理墓碑队列（见 ContainerTeardownTombstone 注释）。
   * 写入于 DELETE /projects/:id 的 state cascade 之前；异步清理成功 /
   * 收割器补偿成功 / 发现同名容器已属后继项目时逐条移除。旧状态可缺省。
   */
  pendingContainerTeardowns?: ContainerTeardownTombstone[];
  /** 删除项目时持久化本项目的网络清理任务；仅清理无端点、无人认领的网络。 */
  pendingNetworkTeardowns?: Array<{ name: string; projectId: string }>;
  /**
   * 已删项目的 worktree 桶墓碑（见 DeletedProjectWorktreeTombstone 注释）。
   * 孤儿对账把这些 id 并入「已知项目桶」白名单，桶清空后自动摘除。
   */
  deletedProjectWorktreeBuckets?: DeletedProjectWorktreeTombstone[];
  /**
   * 共享实例隔离库的待清理台账（Codex 第二十五轮 P1）：分支删除时 mysql/pg
   * 隔离库 drop 失败没有容器可写墓碑，branch.replicaDbSnapshots 又随分支状态
   * 即刻消失——生产派生克隆会永久失踪在共享 infra 里。失败的 drop 入本台账，
   * 复制集对账循环持续重试；承载 infra 已不存在时数据随实例消亡，出队。
   */
  pendingReplicaDbDrops?: Array<{ snapshot: ReplicaDbSnapshot; projectId: string; requestedAt: string }>;
  /**
   * User-customisable settings for the GitHub PR preview comment that
   * CDS posts on PR open / refreshes on every deploy
   * (postOrUpdatePrComment in routes/github-webhook.ts).
   *
   * Stored under state so it lives through the same JSON ↔ Mongo
   * storage swap as the rest of CDS state (no separate collection).
   *
   * Absent on pre-feature state.json — the renderer falls back to the
   * built-in default template (services/comment-template.ts).
   *
   * @deprecated PR_A 之后改为 per-project，存 Project.commentTemplate；
   * 新读路径用 stateService.getCommentTemplateFor(projectId)。
   */
  commentTemplate?: CommentTemplateSettings;
  /**
   * 2026-04-22 新增 —— 配置快照（导入/破坏性操作前自动备份，供一键回滚）。
   *
   * 每次下列动作会自动创建一条快照：
   *   - POST /api/import-config   (trigger='pre-import')
   *   - 破坏性操作（清项目、factory-reset 等）  (trigger='pre-destructive')
   *   - 用户在 Settings「历史版本」页手动「保存当前配置」 (trigger='manual')
   *
   * 保留策略：全局最近 30 条，满了淘汰最旧。
   * 不做 per-project 独立保留，因为导入/破坏性操作通常跨项目影响。
   *
   * 只快照「配置」，不快照「分支/容器/数据库」—— 这些属于运行时状态，
   * 由 DestructiveOperationLog 单独追踪（见 undoable 字段）。
   */
  configSnapshots?: ConfigSnapshot[];
  /**
   * 数据台账（数据库隔离收敛 3，2026-09-03）：分支独立库、隔离库、备份、演练、丢弃、
   * 扫描补录全部记在这一本里，按血缘成树。隔离库快照仍在 branch.replicaDbSnapshots
   * （运行时真相），台账只补它的备份与去向；分支删掉后快照随分支消失，台账里的
   * 条目转「孤儿」留下来——派生库不许失踪。
   */
  dbLedger?: DbLedgerEntry[];
  /**
   * 2026-04-22 新增 —— 破坏性操作审计 + 撤销。
   *
   * 记录每次「删项目/清容器/清数据库/replace-all 导入」等高风险操作，
   * 关联到一条 ConfigSnapshot（如适用）和可选的 mongoDumpPath。
   * 顶部「最近操作」抽屉让用户在 30 分钟内撤销。
   */
  destructiveOps?: DestructiveOperationLog[];
  /**
   * PR_C.2 起的项目活动日志 ring buffer（keyed by projectId）。
   * 每个 project 单独一个数组，按追加顺序，最多保留 N 条（默认 200）；
   * 老的事件被新的覆盖。Schema 见 ProjectActivityLog。
   *
   * 设计理由：放在 state 里而不是每个项目对象上，方便后期切到独立
   * collection（cds_activity_log）时整体迁移；同时避免把 Project
   * 文档撑大影响 cds_projects 单文档大小。
   */
  activityLogs?: Record<string, ProjectActivityLog[]>;

  /**
   * CDS 自身的更新流水(2026-05-04)。每次 /api/self-update / /api/self-force-sync
   * 走完关键节点(预检通过、即将重启)时会追加一条;UI 在「CDS 系统设置 → 维护」
   * 显示最近 N 条,让运维 lookup「上次系统更新是什么时候」「触发源是什么」「成功失败」。
   *
   * 当前 cap 在 20 条,append-only 由 stateService.recordSelfUpdate() 维护。
   * Per-instance 全局,与项目无关 → 系统级字段(参考 scope-naming.md §5)。
   */
  selfUpdateHistory?: SelfUpdateRecord[];
  /**
   * 部署耗时样本台账（2026-06-20）。keyed by `${projectId}::${mode}`，
   * 每桶保留最近 N 条毫秒耗时（StateService.DEPLOY_DURATION_SAMPLES_MAX）。
   * 仅在部署成功时由 recordDeployDuration() 追加；卡片"预计耗时"的中位值
   * 数据源。系统级（与具体项目无关的存储位置，样本本身按 projectId 分桶）。
   */
  deployDurationSamples?: DeployDurationSamples;
  /**
   * 生产发布耗时样本台账（2026-07-28）。keyed by targetId，桶结构与
   * deployDurationSamples 完全一致，但**刻意分成两个顶层字段**。
   *
   * 为什么不复用 deployDurationSamples 的 `${projectId}::${mode}` 桶：那里的
   * mode='release' 指的是分支容器跑编译产物/极速版镜像（classifyDeployRuntime
   * 的输出），与「往生产机器 SSH 执行发布脚本」毫无关系。事故值：极速版构建
   * 中位 42s，真实生产发布中位 8 分钟量级 —— 混桶后两边互相拉扯，分支等待页
   * 和发布中心拿到的都是没有判别力的数字。独立字段是键空间层面就不可能撞的
   * 唯一零歧义隔离方式。
   *
   * 桶键用 targetId 而不是 projectId：同一个项目的两个站点可能部署在不同机器、
   * 跑不同脚本，耗时能差一个数量级，合桶后中位同样失去判别力。
   */
  releaseDurationSamples?: DeployDurationSamples;
  /**
   * Agent 请求历史摘要(2026-06-11 用户信任诉求:「看到一条条请求事件才相信
   * HTML 真是远程 agent 返回的」)。会话 done/fail/stop 时由 remote-hosts
   * 落一条摘要(收发预览各截 2000 字),ring buffer 500 条;全量事件仍在内存随重启丢失。
   */
  agentRequestHistory?: AgentRequestRecord[];
  /** Agent session idempotency reservations and restart-recovery snapshots, keyed by session id. */
  agentSessionReservations?: Record<string, AgentSessionReservationRecord>;
  /** 当前主控 Dashboard 监听成功时间，不代表浏览器已重连。 */
  daemonReadyAt?: string;
  /**
   * 2026-06-24：系统级「发布(部署)阶段就绪探测下限秒数」默认值（默认 1200）。
   * 项目可用 Project.deployReadinessFloorSeconds 覆盖。仅作用于部署首启的就绪等待
   * （取 max(profile.timeoutSeconds, 此下限)），运行期重启/唤醒保持各 profile 短超时。
   */
  deployReadinessFloorSeconds?: number;
  /**
   * 2026-07-16：系统级「全局构建并发上限」（build-gate）。未设时默认 3。
   * 运行时经「CDS 系统设置」调整立即生效（含唤醒排队者），无需重启；
   * 环境变量 CDS_MAX_CONCURRENT_BUILDS 是运维最终 override（优先于本值）。
   */
  maxConcurrentBuilds?: number;
  /**
   * GitHub webhook 投递日志(2026-05-07 用户反馈"需要看到每次 hook 详情")。
   * Ring buffer,最多 200 条,新插入溢出时丢最早的。系统级 —— 跨项目的全部
   * webhook 都进同一队列(每条带 repoFullName 区分),前端「CDS 系统设置」→
   * 「GitHub Webhook 日志」tab 直接消费。
   */
  githubWebhookDeliveries?: GithubWebhookDelivery[];
  /**
   * 系统级 GitHub App owner 白名单。CDS GitHub App 公开后,任何人都能安装
   * App,但只有这里列出的 GitHub owner/org 才允许触发 CDS dispatch
   * (clone/build/deploy/stop/comment command)。空数组表示兼容模式:不启用
   * owner 门禁,避免升级后挡住现有 prd_agent / 已绑定项目的 webhook。
   */
  githubAppWhitelist?: GithubAppWhitelistSettings;
  /**
   * 告警通知通道凭据（见 AlarmNotifyConfig）。
   *
   * 放进持久化状态而不是只读 `.cds.env`：MapNotifier 读的是守护进程自己的
   * process.env，那份只能从宿主的 `.cds.env` 来，于是「把铃接上」变成必须登主机的事——
   * 而这条链最常见的失败恰恰是**根本没人去接**。设置里配了就用设置，没配才回落 env。
   */
  alarmNotify?: StoredAlarmNotifyConfig;
  /**
   * 通知通道表（2026-09-15）。「哪些出问题通知谁」的落点。
   *
   * 与上面那条 alarmNotify 的关系：alarmNotify 是单一的 MAP 站内通知通道，先于
   * 本表存在；本表是多通道（Bark / Webhook / MAP），一条事件可以同时进几条。
   * 两者并存而不是替换——存量那条还在工作，删掉它等于让已经接好的铃在升级那天哑掉。
   * 判定与协议分别在 services/alarm-route.ts 与 services/alarm-dispatch.ts。
   */
  alarmIdentity?: import('./services/alarm-identity.js').AlarmIdentitySettings;
  alarmChannels?: import('./services/alarm-route.js').AlarmChannelConfig[];
  /**
   * 远程 SSH 主机登记表（2026-05-06）。系统级 —— 一台主机可承载多个 shared-service
   * 项目的容器。SSH 凭据通过 sealToken（infra/secret-seal.ts）加密存储。
   *
   * 详见 doc/plan.cds-shared-service-extension.md。
   */
  remoteHosts?: Record<string, RemoteHost>;
  /**
   * shared-service 项目部署历史（2026-05-06）。每次 deploy 创建一条，
   * 含 5 阶段 SSE 日志流。Append-only，UI 取最新一条作"当前部署"。
   */
  serviceDeployments?: Record<string, ServiceDeployment>;
  /**
   * MAP 配对连接登记表（2026-05-06，spec.cds.map-pairing-protocol.md v1）。
   *
   * 每条记录代表一次 issue/accept handshake 后建立的双向信任关系：CDS 给
   * MAP（或未来其他 partner）一个长效 token，MAP 通过 instance discovery
   * API 拉这条 connection 关联的 shared-service Project 实例列表。
   *
   * 安全约束（spec §5）：
   *   - pairingToken / longToken 只存 SHA256 hash，明文不出库
   *   - status='pending-pairing' 的 connection 在 expiresAt 后被定期 GC
   *   - 同 partnerId + partnerKind 已有 active 时，issue 端不阻止；
   *     accept 端检查并返回 409 connection_duplicate
   */
  cdsConnections?: Record<string, CdsConnection>;
  /**
   * CDS 快捷提缺陷向 MAP 转发的系统级配置。
   *
   * 这不是项目环境变量：它只供 CDS 控制进程调用 MAP 缺陷 API，绝不能注入
   * 任意项目容器。Token 通过 sealToken 加密后落库，API 只返回是否已配置。
   */
  bugReportForwarding?: BugReportForwardingSettings;
  /**
   * CDS 自托管验收报告元数据（2026-06-20）。系统级 —— 报告正文（可能是
   * 很大的 HTML / Markdown）落在 `<dataDir>/reports/<id>.<ext>` 磁盘文件上，
   * 不进 state.json；这里只存轻量元数据（标题/格式/大小/归属/时间）。
   *
   * 验收/视觉测试报告以往只能归档到外部知识库（需单独鉴权），CDS 自己托管
   * 后挂在 CDS 登录态后面即可访问，无需额外权限配置。HTML 报告以沙箱
   * iframe 渲染（不授予 same-origin），见 routes/reports.ts。
   */
  acceptanceReports?: AcceptanceReportMeta[];
  /** Durable review task metadata; source snapshots and reports use object storage. */
  codeReviewTasks?: import('./shared/code-review.js').CodeReviewTask[];
  /** Independent DeepAudit project reference; never contains service credentials. */
  codeReviewSettings?: import('./services/code-review-settings.js').CodeReviewSettings;
  /** 验收报告文件夹（项目级分类，见 ReportFolder）。 */
  reportFolders?: ReportFolder[];
  /** WS3 MAP-KBTP peer-sync：本 CDS 实例的稳定 nodeId（首次用时生成）。 */
  peerSelfNodeId?: string;
  /** WS3：已配对的对端节点（MAP 等），见 PeerNodeRecord。 */
  peerNodes?: PeerNodeRecord[];
  /** WS3：待用的一次性配对码（明文不存，只存 hash），见 PeerPairingCode。 */
  peerPairingCodes?: PeerPairingCode[];
}

export interface CdsSsoConfig {
  enabled: boolean;
  /** Stable provider id used for audit and future multi-provider expansion. */
  providerId: string;
  /** Human-facing button label, for example "公司账号". */
  label: string;
  /** Browser authorization endpoint. */
  authorizationUrl: string;
  /** Server-to-server single-use ticket exchange endpoint. */
  tokenUrl: string;
  clientId: string;
  /** Plaintext only at API input; StateService seals it before persistence. */
  clientSecret?: unknown;
  /** Internal CDS route after a successful login. Defaults to /project-list. */
  defaultRedirect: string;
}

export type ScheduledJobSchedule =
  | { type: 'manual'; timezone?: string }
  | { type: 'interval'; intervalMinutes: number; timezone?: string }
  | { type: 'daily'; timeOfDay: string; timezone?: string }
  /**
   * 事件驱动：分支满足条件时触发（发布中心「自动发布规则」那一屏）。
   *
   * 它**不参与定时轮询**——没有下一次运行时刻，`nextRunAt` 恒为 null，
   * 由 GitHub webhook 命中后现场触发。新增这个类型时必须走
   * `isTimerDrivenSchedule()` 这个唯一判据，别再写 `type !== 'manual'`：
   * 那个写法散在四处，漏改任何一处都会让 push 规则被定时器当成到期任务反复执行。
   */
  | {
      type: 'push';
      /** 分支名 glob：`main` / `release/*` / `feature/**`。 */
      branchPattern: string;
      /** push = 每次推送（PR 合并进目标分支也是一次 push）；pr-open = 开 PR / PR 有新提交。 */
      event: 'push' | 'pr-open';
      /** 只有命中这个路径 glob 的改动才触发，例如 `docs/**`。留空表示任何改动都触发。 */
      pathPattern?: string;
      timezone?: string;
    };

/**
 * 定时发布动作的版本来源。
 *
 * promote 的语义**锁死**为「把 fromTargetId 最近一次成功 run 的那个 commit 原样发到
 * 本动作的目标」：取该 run 的 branchId / commitSha / artifact.previewUrl，并把 commitSha
 * 作为 expectedCommitSha 传给 ReleaseService 做 fail-closed 钳制。
 * 少了那道钳制，startRelease 会按分支**当前** commit 建 artifact（resolveCommitSha =
 * pinnedCommit || githubCommitSha），于是「原样提升」会静默发出一个从未在源环境验证过
 * 的新版本——编译和测试都发现不了的语义级错误。
 */
export type ReleaseJobSource =
  | { kind: 'branch'; branchId: string }
  | { kind: 'promote'; fromTargetId: string };

export type ScheduledJobTarget =
  | {
      type: 'http';
      method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
      url: string;
      headers?: Record<string, string>;
      body?: string;
    }
  | {
      type: 'command';
      command: string;
      cwd?: string;
    }
  | {
      /**
       * 定时发布。执行时直接调 ReleaseService 的服务方法（不走 HTTP 自调本机），
       * 并发与幂等全部复用发布侧既有判据（ReleaseService.isTargetBusy），
       * 绝不另起调度器、另起锁。
       */
      type: 'release';
      /** 发布目标 id。必须与所属 ScheduledJob 同项目，跨项目一律拒绝。 */
      targetId: string;
      source: ReleaseJobSource;
      /** true = 只跑发布前检查，不发布。用于验证规则本身是否配对。 */
      dryRun?: boolean;
      /**
       * true = 这条规则「需要人工确认」，**永不自动发布**：到点只跑预检并产生一条
       * 待确认站内信，把发不发的决定权留给人。与 dryRun 的区别只在于它会叫醒人。
       */
      requireApproval?: boolean;
      /** 发布失败且未发生过自动恢复时，自动回滚到上一版本。 */
      rollbackOnFailure?: boolean;
      /** 目标已经在这个 commit 上时跳过本次发布（记 skipped 而不是 failed）。 */
      skipWhenUnchanged?: boolean;
    };

export type ScheduledJobAction = ScheduledJobTarget & {
  id: string;
  name?: string;
};

export interface ScheduledJob {
  id: string;
  projectId: string;
  name: string;
  description?: string;
  enabled: boolean;
  schedule: ScheduledJobSchedule;
  /** Legacy single target kept for old state/API callers. New code should use actions. */
  target?: ScheduledJobTarget;
  actions?: ScheduledJobAction[];
  timeoutSeconds: number;
  retryCount: number;
  concurrencyPolicy: 'skip';
  createdAt: string;
  updatedAt: string;
  createdBy?: string;
  lastRunAt?: string;
  lastRunStatus?: ScheduledJobRunStatus;
  lastRunId?: string;
  nextRunAt?: string | null;
  /** 报告生产者须将 X-CDS-Job-Run-Id / CDS_JOB_RUN_ID 带到归档请求。 */
  completion?: ScheduledJobCompletion;
  scheduleGraceSeconds?: number;
  /** 独立于手动运行，且不受运行历史裁剪影响。 */
  lastScheduledRun?: ScheduledJobRun;
  /** 最近 push 运行独立于手动执行，且不随历史裁剪丢失健康依据。 */
  lastPushRun?: ScheduledJobRun;
  recoveryRequiredRunId?: string;
  healthAlertKey?: string;
  /** 旧幂等键拒绝重放，最新请求保留结果，不依赖运行史保留时长。 */
  lastManualRequest?: ScheduledJobRun;
  /** 每个来源分支最近一次认领的 push 版本；重复 webhook 不重放。 */
  lastPushCommits?: Record<string, string>;
  /**
   * 连续失败计数（成功或跳过即清零）。只对含 release 动作的任务累计——
   * 给 http/command 任务加自动停用会改变存量行为，本轮不动它们。
   */
  consecutiveFailureCount?: number;
  /** 近 30 天每天的结果数，按任务时区的日期。运行记录会裁剪，长期走势看这里。 */
  dailyStats?: Record<string, ScheduledJobDayStats>;
  /** 因连续失败被系统自动停用的时刻。人工重新启用时应清空。 */
  autoDisabledAt?: string;
  /** 自动停用的原因，供列表页直接展示，不必让用户翻运行记录。 */
  autoDisabledReason?: string;
}

export interface ScheduledJobDayStats { success: number; failed: number; skipped: number }

export type ScheduledJobRunStatus = 'queued' | 'running' | 'success' | 'failed' | 'skipped';

export interface ScheduledJobCompletion {
  type: 'reports';
  minCount: number;
  requireObjectStorage?: boolean;
  allowedVerdicts?: Array<'pass' | 'conditional' | 'fail'>;
}

export type ScheduledJobFailureKind = 'missed' | 'execution' | 'timeout' | 'artifact-invalid' | 'interrupted';

/**
 * 一次运行里单个动作的结果。
 *
 * 在此之前一次运行只留一个 status / httpStatus / exitCode / log —— 三步的任务
 * 挂了只知道「整条失败」，要读整段拼接日志才知道挂在第几步、前面几步花了多久。
 * 运行流里的动作链缩略与详情里的逐步耗时都依赖这个数组。
 */
export interface ScheduledJobRunStep {
  index: number;
  name: string;
  type: ScheduledJobTarget['type'];
  status: 'success' | 'failed' | 'skipped' | 'not-run';
  durationMs?: number;
  httpStatus?: number;
  exitCode?: number;
  error?: string;
}

export interface ScheduledJobRun {
  id: string;
  jobId: string;
  projectId: string;
  trigger: 'schedule' | 'manual' | 'push';
  status: ScheduledJobRunStatus;
  scheduledFor?: string;
  failureKind?: ScheduledJobFailureKind;
  /** 核实恢复不能抹掉原故障；同一运行保留首次失败与验证时刻。 */
  recovery?: {
    failureKind?: ScheduledJobFailureKind;
    error?: string;
    failedAt?: string;
    verifiedAt: string;
  };
  phase?: 'executing' | 'validating';
  actionCount?: number;
  deadlineAt?: string;
  completion?: ScheduledJobCompletion;
  artifacts?: Array<{ reportId: string; sha256: string; sizeBytes: number }>;
  /** 客户端重试仅复用原结果；不重放动作。 */
  requestKey?: string;
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  exitCode?: number;
  httpStatus?: number;
  log?: string;
  error?: string;
  /**
   * 本次运行触发的 ReleaseRun id。没有它，用户在任务页只看得到一行日志，
   * 点不进发布详情——「定时发了一版」和「那一版长什么样」就断成两截。
   */
  releaseId?: string;
  /** 观察到的发布终态（或超时时的最后一次观察值）。 */
  releaseStatus?: ReleaseRunStatus;
  /** 逐个动作的结果；失败或跳过之后的动作记为 not-run。 */
  steps?: ScheduledJobRunStep[];
}

/**
 * WS3 MAP-KBTP v1 peer-sync：已配对的对端节点。
 * CDS 作为「源 peer」对外暴露验收报告供 MAP 等系统按知识库开放协议拉取。
 * sharedSecret 是 HMAC-SHA256 的密钥（base64 编码的 32 字节随机串）。
 */
export interface PeerNodeRecord {
  /** 本地记录 ID。 */
  id: string;
  /** 对端自报的稳定 nodeId（请求头 X-Peer-Node 的值）。 */
  partnerNodeId: string;
  /** 配对时生成的共享密钥（base64，HMAC 密钥）。明文存储——本机可读即可签验。 */
  sharedSecret: string;
  /** 对端公开 baseUrl（对端 handshake 自报，审计/回调用，本实现不回调）。 */
  partnerBaseUrl?: string;
  /** 对端显示名。 */
  partnerDisplayName?: string;
  /** 创建时间 ISO。 */
  createdAt: string;
  /** 最近一次被对端调用时间（审计）。 */
  lastUsedAt?: string;
}

/**
 * WS3：一次性配对码。管理员在 CDS 生成明文码交给对端，对端 handshake 时回带。
 * CDS 只存 sha256 hash，校验通过即换发 sharedSecret + 建 PeerNodeRecord。
 */
export interface PeerPairingCode {
  /** 稳定 ID。 */
  id: string;
  /** 配对码明文的 sha256 hex（明文不存）。 */
  codeHash: string;
  /** 备注显示名（这把码发给谁）。 */
  displayName?: string;
  /** 过期时间 ISO。 */
  expiresAt: string;
  /** 是否已被消费。 */
  used: boolean;
  /** 创建时间 ISO。 */
  createdAt: string;
}

/**
 * CDS 自托管验收报告的元数据（2026-06-20）。
 *
 * 报告正文不入 state —— 存到 `<dataDir>/reports/<id>.<ext>` 磁盘文件。
 * 这里只保留供列表/详情页展示的轻量字段。系统级（与具体 project 无关的
 * 存储位置，可选地通过 projectId 关联到某个项目以便过滤）。
 */
export interface AcceptanceReportMeta {
  /** 正文含带视频源的播放器。旧报告可能尚未识别。 */
  hasVideo?: boolean;
  scheduledJobRunId?: string;
  classification?: import('./shared/notification-templates.js').ReportClassification;
  monitorEvent?: import('./shared/notification-templates.js').ReportMonitorEvent;
  reportType?: 'acceptance' | 'code-review';
  reviewTaskId?: string;
  /** 稳定 ID（用于对象键 / 本地缓存文件名 `<id>.<ext>` 与路由 `:id`）。 */
  id: string;
  /**
   * 正文在对象存储里的键（2026-09-10）。
   *
   * 元数据在 Mongo、正文在容器本地盘，曾经让整批报告在容器重建后变成点不开的
   * 幽灵台账。现在正文进对象存储，本地盘只当读缓存，这个键是正文的唯一权威地址。
   *
   * 为 null 有两种含义，**必须靠 storage 区分**，不能只看这一个字段：
   *   - storage='local'  → 归档时没配对象存储，正文只在本地，重建即失
   *   - 历史报告（两者都缺）→ 本次改动之前归档的，正文多半已经不在了
   */
  objectKey?: string | null;
  /** 正文实际落在哪一层。缺省视为历史数据（本地盘，且很可能已丢）。 */
  storage?: 'object' | 'local';
  /** 报告标题（用户填写，列表/详情展示）。 */
  title: string;
  /** 报告格式：'html' 原样渲染，'md' 转 HTML 后渲染。 */
  format: 'html' | 'md';
  /** 可选关联项目 ID（用于按项目过滤）；不关联时为 null。 */
  projectId?: string | null;
  /** 可选关联分支 ID；不关联时为 null。 */
  branchId?: string | null;
  /** 可选归属文件夹 ID（项目内分类）；未归类时为 null。文件夹的 projectId 必须与本报告一致。 */
  folderId?: string | null;
  /** 正文字节数（UTF-8）。 */
  sizeBytes: number;
  /** 验收结论：pass 通过 / conditional 原则性通过 / fail 不通过；未判定为 null。 */
  verdict?: 'pass' | 'conditional' | 'fail' | null;
  /** 验收档位（如 P0 冒烟 / 视觉回归 / 完整验收等，自由文本，用于看板分组）；可空。 */
  tier?: string | null;
  /** 缺陷计数（按严重度），如 { p0:0, p1:1, p2:3 }；可空。 */
  defectCounts?: Record<string, number> | null;
  /** E1 部署上下文：被验收对象对应的 commit SHA（7+ 位）；可空。 */
  commitSha?: string | null;
  /** E1 部署上下文：被验收对象对应的分支名（与 branchId 互补，分支名更可读）；可空。 */
  branch?: string | null;
  /** E1 部署上下文：关联的 PR 编号（数字，便于回写）；可空。 */
  prNumber?: number | null;
  /** E1 部署上下文：部署模式（如 'fast' 极速版 / 'source' 源码 / 'preview'）；可空。 */
  deployMode?: string | null;
  /** 规范/外部源同步：源文档标识；普通验收报告为空。 */
  sourceId?: string | null;
  /** 任务报告归档时由服务端固定的图片资源基址，后续绑定/重试不随请求域名改变。 */
  inlineAssetBaseUrl?: string;
  /** 规范/外部源同步：仓库内源文档路径；普通验收报告为空。 */
  sourcePath?: string | null;
  /** 规范/外部源同步：源内容哈希，如 sha256:...；普通验收报告为空。 */
  contentHash?: string | null;
  /** 规范/外部源同步：发布到 CDS 的时间；普通验收报告为空。 */
  publishedAt?: string | null;
  /**
   * E6 匿名分享 token（只读公开链接 `/r/<token>`，补登录态门控缺口）。
   * 为 null 时未开启分享；撤销分享即置回 null。token 是不可枚举的随机串。
   */
  shareToken?: string | null;
  /** 创建人（resolveActorFromRequest 解析的 actor，如 'user' / 'ai'）。 */
  createdBy?: string;
  /** 创建时间 ISO 字符串。 */
  createdAt: string;
  /** 最近一次更新时间 ISO 字符串。 */
  updatedAt: string;
}

/**
 * 验收报告文件夹（项目级分类）。挂在某个 projectId 下，用于把该项目的验收报告
 * 归类（如「2026-06 这几天 CDS 验收」「视觉回归」「冒烟」）。projectId=null 表示
 * 全局报告（CDS 自身）的文件夹。报告的 folderId 必须与文件夹的 projectId 同属。
 */
export interface ReportFolder {
  /** 稳定 ID。 */
  id: string;
  /** 文件夹名称（用户填写）。 */
  name: string;
  /** 归属项目 ID；全局（CDS 自身）报告的文件夹为 null。 */
  projectId?: string | null;
  /** 父文件夹 ID（嵌套层级，根级为 null）。项目 = 根目录，下面技能自取多层子文件夹。 */
  parentId?: string | null;
  /** 排序权重（小在前）。 */
  sortOrder: number;
  /** 创建时间 ISO 字符串。 */
  createdAt: string;
}

/**
 * CDS 与 MAP（或未来其他 partner）的配对连接（系统级）。
 *
 * 状态机：
 *   pending-pairing --(accept 成功)--> active
 *   pending-pairing --(超时 / token 已用)--> （后台 GC 时删除）
 *   active --(用户/CDS 撤销)--> revoked
 *
 * 详见 doc/spec.cds.map-pairing-protocol.md。
 */
export interface CdsConnection {
  /** 稳定 ID。 */
  id: string;
  /** 内部识别用的显示名（例 "for noroenrn map"）。 */
  name: string;
  /** 对端类型；v1 仅 'map'，未来扩展 'cli' / 'other'。 */
  partnerKind: 'map' | 'cli' | 'other';
  /** 状态机；详见 interface 头部注释。 */
  status: 'pending-pairing' | 'active' | 'revoked';
  /**
   * 这条连接被赋予的 scope 列表。默认发哪几项见 `pairing-service.ts` 的
   * `DEFAULT_SCOPES`（这里不再抄一份清单——抄出来的那份只会越放越旧）。
   * accept 时长效 token 的鉴权按这个 scope 集做。
   */
  scopes: string[];

  // ── 配对态字段（status='pending-pairing' 时有，accept 后清空） ──
  /** SHA256 hash of pairing token（明文不存）。 */
  pairingTokenHash?: string;
  /** 配对密钥过期时间（默认 issuedAt + 10 分钟）。 */
  pairingExpiresAt?: string;
  /** Consumed hash, used to reject a repeated exchange for a cluster connection. */
  redeemedPairingTokenHash?: string;
  /** The authority owns this record. Only this member may exchange or use it. */
  clusterMemberId?: string;

  // ── 激活态字段（status='active' 时有） ──
  /** SHA256 hash of long token（明文不存）。 */
  longTokenHash?: string;
  /** 长效 token 过期时间。为空表示系统级长期授权，直到显式 revoke / delete。 */
  longTokenExpiresAt?: string;
  /** 长效 token 签发时间。 */
  longTokenIssuedAt?: string;
  /** 对端实例稳定 ID（accept 时由 partner 自报，CDS 记录）。 */
  partnerId?: string;
  /** 对端显示名（例 "prd-agent prod"）。 */
  partnerName?: string;
  /** 对端公开访问 URL，CDS 反向 callback / 健康检查用。 */
  partnerBaseUrl?: string;
  /** Standalone shared-service project, or pre-approved authority project for a cluster member. */
  projectId?: string;

  /** ISO 时间戳。 */
  createdAt: string;
  /** accept 成功时间；status='active' 后填充。 */
  activatedAt?: string;
  /** 最近一次被 partner 调用 API 的时间（审计用）。 */
  lastUsedAt?: string;
}

/** CDS 系统级 MAP 缺陷转发配置。 */
export interface BugReportForwardingSettings {
  /** MAP 公网基址，不含 /api。 */
  baseUrl: string;
  /** MAP Bearer Token 密文；CDS_SECRET_KEY 缺失时兼容保存明文。 */
  tokenEncrypted: string | SealedSecret;
  /** 可选的 MAP 默认指派用户 ID。 */
  assigneeUserId?: string;
  /** 最近一次从 CDS 系统设置保存的时间。 */
  updatedAt: string;
}

/**
 * 远程 SSH 主机登记（系统级）。一台主机可被多个 shared-service 项目共用。
 *
 * 安全约束：
 * - sshPrivateKeyEncrypted / sshPassphraseEncrypted 走 sealToken（AES-256-GCM）
 * - 明文私钥永不出库；API 返回时仅暴露 fingerprint 后 8 字符
 * - 录入时必须当场跑 SSH echo 验证（zero-friction-input 原则）
 *
 * 字段 SSOT 与命名规范见 .claude/rules/scope-naming.md §5。
 */
export interface RemoteHost {
  /** 稳定 ID，URL/路由用。 */
  id: string;
  /** UI 显示名（如 "prod-sandbox-1"）。 */
  name: string;
  /** SSH host（IP 或 domain）。 */
  host: string;
  /** SSH 端口，默认 22。 */
  sshPort: number;
  /** SSH 登录用户。 */
  sshUser: string;
  /**
   * SSH 私钥密文。通过 sealToken() 加密；isSealedSecret() 校验后用
   * unsealToken() 解密。明文不出库。
   *
   * 类型为 string | SealedSecret：CDS_SECRET_KEY 未配置时 sealToken
   * 直接返回明文 string（pre-seal 安装可能落明文 PEM），配置后返回
   * SealedSecret 对象。**不要 JSON.stringify SealedSecret 再存** —— 那
   * 会绕过 unsealToken 的 isSealedSecret 校验，把序列化字符串当明文返回。
   */
  sshPrivateKeyEncrypted?: string | SealedSecret;
  /**
   * 凭据指纹（明文 SHA256，前 16 hex 字符），用于 UI 展示和日志去敏。
   *
   * 私钥与密码两种认证都算这个指纹：它唯一的用途是「让人认出这是不是同一份凭据」，
   * 而不是「这是一把私钥」。所以密码主机也有指纹，UI 按 sshAuthMethod 决定怎么称呼它。
   */
  sshPrivateKeyFingerprint: string;
  /** 私钥口令密文（可选，同样走 sealToken）。 */
  sshPassphraseEncrypted?: string | SealedSecret;
  /**
   * SSH 登录密码密文（可选，同样走 sealToken）。
   *
   * 与 sshPrivateKeyEncrypted 二选一：CDS 一直只支持私钥，但很多人手上只有
   * 一串用户名密码，为了「加一台服务器」先去生成密钥、传公钥，等于把人挡在门外。
   * 两个字段都为空的 RemoteHost 是非法的（RemoteHostService.create 会拒）。
   */
  sshPasswordEncrypted?: string | SealedSecret;
  /**
   * 认证方式。存量数据没有这个字段，一律按 private-key 解读（当时只有这一种）。
   */
  sshAuthMethod?: 'private-key' | 'password';
  /**
   * 由 CDS 生成密钥对时留下的 OpenSSH 公钥明文（如 "ssh-rsa AAAA..."）。
   *
   * 公钥本身不是秘密，存明文是为了让用户随时能回来复制它去 authorized_keys ——
   * 只在创建那一刻给一次，人一旦关掉弹窗就再也拿不到，等于这台机器永远连不上。
   */
  sshPublicKey?: string;
  /** 路由 / 分类标签（如 ["prod","asia"]）。 */
  tags: string[];
  /** 是否启用；false 表示 deploy 不会路由到此主机。 */
  isEnabled: boolean;
  /** 创建时间。 */
  createdAt: string;
  /** 创建者 user/agent ID（审计用，可选）。 */
  createdBy?: string;
  /** 最后一次连接测试时间（test 按钮触发）。 */
  lastTestedAt?: string;
  /** 最后一次连接测试结果。 */
  lastTestOk?: boolean;
  /** 最后一次连接测试错误信息（失败时）。 */
  lastTestError?: string;
}

/**
 * shared-service 项目的一次部署记录。
 *
 * 5 阶段流程：connecting → installing → verifying → registering → running。
 * 任一阶段失败 → status='failed' + finishedAt 设置。
 *
 * 字段 logs 是 append-only 数组，SSE 通过 seq 续传；
 * UI 拉详情时取 logs.slice(afterSeq) 实现断线重连。
 */
export interface ServiceDeployment {
  /** 稳定 ID。 */
  id: string;
  /** 关联的 shared-service Project.id。 */
  projectId: string;
  /** 关联的 RemoteHost.id。 */
  hostId: string;
  /** Git tag / image tag，仅做展示与升级追踪用。 */
  releaseTag?: string;
  /** 当前阶段。 */
  status: 'pending' | 'connecting' | 'installing' | 'verifying' | 'registering' | 'running' | 'failed';
  /** 阶段描述（细化 status，如 "docker compose up -d"）。 */
  phase?: string;
  /** 用户可见的简要说明。 */
  message?: string;
  /** SSE 事件序号（断线续传用，logs 同步增长）。 */
  seq: number;
  /** 最后一次容器健康探针结果（独立于 status，用于 running 后的运行时监测）。 */
  containerHealthOk?: boolean;
  /** 最后一次健康探针时间。 */
  lastHeartbeatAt?: string;
  /** 部署开始时间。 */
  startedAt: string;
  /** 部署结束时间（成功或失败）。 */
  finishedAt?: string;
  /** 阶段日志流（append-only）。 */
  logs: ServiceDeploymentLogEntry[];
}

/** ServiceDeployment 的单条日志（与 SSE event 1:1）。 */
export interface ServiceDeploymentLogEntry {
  /** ISO 时间戳。 */
  at: string;
  /** 日志级别。 */
  level: 'info' | 'warn' | 'error';
  /** 日志正文（已脱敏：私钥 / token 等不允许出现）。 */
  message: string;
  /** 可选关联阶段。 */
  phase?: string;
}

/**
 * 一次 CDS 自更新事件的快照。结构刻意小 + 只存必要字段,20 条不到 5KB。
 *
 * 注意:status === 'success' 表示「预检通过 + 已发起重启」,**不**意味着新进程
 * 真的起来了 —— 真起没起要看 GET /healthz?probe=routes(我之前推的保活探针)。
 * 这两件事配合看就能完整复盘:历史告诉你「曾经发生过更新」,healthz 告诉你
 * 「现在能不能用」。
 */
/**
 * In-progress self-update marker(in-memory only,CDS 重启后丢)。
 * 用户反馈 2026-05-06:中间面板不知道别 session / webhook 触发的 self-update。
 * /api/self-status 携带此字段,前端任何 tab 都能立刻显示"正在重启"语义。
 */
export interface ActiveSelfUpdate {
  startedAt: string;
  branch: string;
  trigger: 'manual' | 'force-sync' | 'auto-poll' | 'webhook';
  actor?: string;
  requestId?: string;
  operationId?: string;
  agentIdentity?: AgentOperatorIdentitySummary;
  /** 当前阶段标签(validate / build-backend / web-build / restart 等) */
  step?: string;
  /** Sidecar updater 进程 PID — 主进程启动时用 process.kill(pid, 0) 探活,
   *  pid 已死 + 文件还在 → 标记 'interrupted'(用户能看到上次更新崩在哪) */
  pid?: number;
  /** Sidecar 心跳时间戳(ISO)— 每次写步骤/日志时刷新。前端拿来判活:
   *  Date.now() - Date.parse(lastTickAt) > 30_000 → 显示"失联"而非继续跳秒 */
  lastTickAt?: string;
  /** 最近 N 行日志(ring buffer,保留 ~50 行)。让前端面板能看到当前
   *  到底在跑什么命令、stderr 是什么。代替"卡 web-build 2 分钟空白" */
  logTail?: Array<{ ts: string; level: 'info' | 'warning' | 'error'; text: string }>;
  /** 启动时扫描发现 sidecar pid 已死 → 标 true。前端渲染"已中断"红色态。
   *  下次正常更新触发时清掉。 */
  interrupted?: boolean;
}

/** Agent 请求历史摘要（观测台持久层，重启可查） */
export interface AgentRequestRecord {
  sessionId: string;
  projectId: string;
  /** Owner scope for observability. Missing legacy rows are visible only to explicit admins. */
  principalKey?: string;
  title: string | null;
  clientUser: string | null;
  clientApp: string | null;
  runtime: string;
  runtimeImage?: string | null;
  model: string | null;
  status: string;
  createdAt: string;
  finishedAt: string;
  durationMs: number;
  eventCount: number;
  requestPreview: string | null;
  responsePreview: string | null;
}

/**
 * Persisted Agent session identity and public snapshot.
 * Secrets, message bodies, logs and event payloads are deliberately excluded.
 */
export interface AgentSessionReservationRecord {
  id: string;
  routerInstanceId: string;
  projectId: string;
  principalKey: string;
  clientRequestId: string;
  item: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface SelfUpdateRecord {
  /** 记录写入时刻，v2 为旧进程结束计时点（交接或流程终止）。 */
  ts: string;
  /** 目标分支(空字符串=保持当前分支) */
  branch: string;
  /** 更新前 HEAD short SHA */
  fromSha: string;
  /** 更新后 HEAD short SHA(success 时为 origin/<branch> tip;abort 时为 fromSha) */
  toSha: string;
  /** 触发源:目前只有 'manual'(/api/self-update);保留枚举给未来 webhook/auto-poll 接入 */
  trigger: 'manual' | 'force-sync' | 'auto-poll' | 'webhook';
  /** 终态 */
  status: 'success' | 'failed' | 'aborted' | 'deferred';
  /** 缺失代表旧口径，不回写历史。v2 区分流程开始、交接和新主控监听三个时刻。 */
  timingVersion?: 2;
  /** 由 ts 和同一流程的 durationMs 还原的开始时间。 */
  startedAt?: string;
  /** 从开始到 ts 的耗时，含重启前的排空等待。 */
  durationMs?: number;
  /** 仅交接前的临时成功记录可写。下一次 Dashboard 监听即消费，无法确认时也不重试。 */
  pendingReady?: true;
  /** 新进程首次监听 Dashboard 且核对目标 HEAD 后保留的监听时间。 */
  readyAt?: string;
  /** 自 ts 至 readyAt 的交接耗时，不含 HEAD 对账和浏览器重连。 */
  handoffMs?: number;
  /** v2 为 durationMs + handoffMs，无需重启或失败时等于 durationMs。未知不填。
   *  旧记录仅表示 ts 至某次 daemon 监听的间隔，不能作为全程耗时。 */
  totalElapsedMs?: number;
  /** 失败/中止时的简短原因(已截断,前端不展开)。
   *  2026-07-30 起这里存的是**中文归因**(diagnosis.cause)而不是外部工具的英文原文；
   *  英文原文放 failure.raw。 */
  error?: string;
  /** 失败归因(2026-07-30)。用户反馈「更新总是报错还是英文错」——根因是 git/pnpm/tsc/esbuild
   *  的原始英文 stderr 被当成主文案直接抛给用户。现在统一由
   *  services/self-update-failure-diagnosis.ts 收敛成「中文主要原因 + 恢复动作」，
   *  英文原文降级到 raw 由前端折叠展示。历史记录也一并保存，便于事后复盘。 */
  failure?: {
    stage: string;
    cause: string;
    nextAction: string;
    raw: string;
  };
  /** 触发用户,用于审计;manual 时 = cookie 里 username,自动触发时为 'system' */
  actor?: string;
  requestId?: string;
  operationId?: string;
  agentIdentity?: AgentOperatorIdentitySummary;
  /** 完整的 SSE 步骤序列(2026-05-07 用户反馈"以前的更新日志去哪了"):
   *  recordSelfUpdate 把当前 active-update.json 的 logTail 转储到这里,
   *  历史抽屉点条目就能展开看完整步骤。截断到 50 行(与 active 同 ring buffer)。
   *  /api/self-status 默认 includeSteps=false 时被剥离换成 stepsCount,
   *  减小默认 payload(steps 在 50 行 × N 条记录下能滚到几十 KB)。
   *  完整版从 /api/self-update-history?limit=N 拉。 */
  steps?: Array<{ ts: string; level: 'info' | 'warning' | 'error'; text: string }>;
  /** /api/self-status 默认 slim 时给前端的提示:本 record 有几行完整步骤;
   *  前端可据此显示"完整步骤(N 行)"按钮 + 点击时再 lazy fetch 完整日志。 */
  stepsCount?: number;
  /** 本次 self-update 走的更新档位(用户可见标签由前端 chip 渲染):
   *   - 'hot-reload': 跳过 validate 走 systemd 软重启(~15-25s)
   *   - 'restart':   完整 validate + systemd 重启(~70-95s,默认)
   *   - 'noOp':      HEAD 已与 dist 一致,啥都没做(~3s)
   *   - 'web-only':  改动只触前端,只重 web/dist,daemon 不重启
   *   - 'doc-only':  改动只触文档/changelogs,完全 noop
   *   - 'prebuilt':  命中 CI 预构建产物,跳过本机编译 */
  updateMode?: 'hot-reload' | 'restart' | 'restart-only' | 'noOp' | 'web-only' | 'doc-only' | 'prebuilt';
  /** 共享控制面版本切换类型；同 SHA/快进兼容旧客户端，非快进必须显式发布或回滚。 */
  transitionMode?: 'same-sha' | 'fast-forward' | 'release' | 'rollback';
  /** 非快进发布或回滚的操作原因；用于历史审计。 */
  transitionReason?: string;
  /** 结构化耗时明细。用于复查"每次慢在哪里",避免只能解析 steps 文本。
   *  常见字段:fetchMs/pullMs/validateMs/buildBackendMs/webBuildMs/totalMs,
   *  validate 内含 install_cds_ms/tsc_web_ms 等 validateBuildReadiness 原始计时。 */
  timings?: SelfUpdateTimingBreakdown;
}

export interface SelfUpdateTimingBreakdown {
  totalMs?: number;
  fetchMs?: number;
  prebuiltMs?: number;
  /** 预构建内部阶段，单位毫秒，已包含在 prebuiltMs。未执行的步骤不填。 */
  prebuilt?: Record<string, number>;
  checkoutMs?: number;
  pullMs?: number;
  /** 更新前保存当前版本(失败时恢复用)的耗时，含在 pullMs 里。 */
  backupMs?: number;
  /** 恢复点分段。各目录 copy 耗时包含在 workerMs 中，旧副本退役仅在实际发生时记录。 */
  backup?: Record<string, number>;
  /** 依赖没变时先不备份；后来走本机编译才补存的耗时。 */
  dependencyBackupMs?: number;
  resetMs?: number;
  nginxRenderMs?: number;
  analyzeMs?: number;
  validateMs?: number;
  validateInstallMs?: number;
  validateTscMs?: number;
  cacheMs?: number;
  buildBackendMs?: number;
  webBuildMs?: number;
  webOnlyMs?: number;
  docOnlyMs?: number;
  noOpMs?: number;
  restartMs?: number;
  /** 重启前等待 in-flight 分支操作排空的耗时(可达 180s,见 restart-drain.ts)。
   *  历史上这段不计入任何 step,导致 totalMs 远大于各 step 之和 ——
   *  进度条大片留白、看不出时间去哪了。2026-06-03 用户反馈后补记。 */
  drainMs?: number;
  validate?: Record<string, number>;
  [key: string]: number | boolean | string | Record<string, number> | undefined;
}

/**
 * GitHub webhook 投递日志条目(2026-05-07 新增)。
 *
 * 每次 POST /api/github/webhook 命中,在路由处理完毕后(无论成功失败)
 * 写一条进 CdsState.githubWebhookDeliveries(ring buffer,200 条上限)。
 * 前端「CDS 系统设置」→「GitHub Webhook 日志」tab 列表展示 + 点开看详情。
 *
 * 字段命名贴近 GitHub webhook spec:deliveryId / event 来自请求头,
 * sender / commitSha / commitMessage 从 payload 抽取(payload 形态因
 * event 类型而异,所以这些字段都是 optional)。
 */
export interface GithubWebhookDelivery {
  /** 内部 UUID,前端 React key */
  id: string;
  /** 接收时间(ISO),也是排序锚 */
  receivedAt: string;
  /** 处理总耗时(ms),包括验签 + dispatch */
  durationMs: number;
  /** GitHub 给的官方追踪 ID(X-GitHub-Delivery 头),用于和 GitHub 端日志对账 */
  deliveryId?: string;
  /** event 类型(X-GitHub-Event 头)— push / pull_request / check_run / ... */
  event: string;
  /** 仓库全名(payload.repository.full_name)— 跨项目区分 */
  repoFullName?: string;
  /** push 的 ref(refs/heads/main)/ pull_request 的 head ref / 其他 */
  ref?: string;
  /** 短 commit SHA(7 位)— push.head_commit.id 或 pull_request.head.sha */
  commitSha?: string;
  /** commit message(截断 200 字)— 帮 operator 一眼认出是什么 commit */
  commitMessage?: string;
  /** 触发者 GitHub login(payload.sender.login) */
  actor?: string;
  /** 触发者 GitHub 原始头像 URL(payload.sender.avatar_url) */
  actorAvatarUrl?: string;
  /** GitHub repository owner / org,用于白名单筛选和一键加入 */
  githubOwner?: string;
  /** GitHub App 白名单判定。blocked 表示已验签但未进入业务 dispatch。 */
  githubWhitelistDecision?: 'allowed' | 'blocked' | 'not-evaluated';
  /** 拦截后是否已尝试在 PR 评论区回复提示。 */
  githubWhitelistCommentPosted?: boolean;
  /** HMAC 验签是否通过。失败的也记录下来,便于排查"GitHub webhook secret 漂移" */
  signatureValid: boolean;
  /** 本次投递的处理结果。queued 仅表示已加入自更新等待队列。 */
  dispatchAction: 'branch-created' | 'deploy' | 'queued' | 'skipped' | 'ignored' | 'error';
  /** dispatch 决策的简短原因,展示在列表行 */
  dispatchReason?: string;
  /** dispatcher 解析出的 CDS branchId。用于分支详情抽屉按分支过滤 webhook 触发日志。 */
  branchId?: string;
  /** 是否已经向内部 deploy endpoint 派发。dispatchAction=deploy 但 dedup 时此值为 false。 */
  deployDispatched?: boolean;
  /** 内部 deploy endpoint 未接受派发时的可见原因。 */
  deployDispatchError?: string;
  /** 同一 branchId + commitSha 在 dedup 窗口内被跳过。 */
  deployDedupSkipped?: boolean;
  /** push 是否同时命中 CDS 当前运行分支,从而触发左下角 self-update badge 刷新。 */
  selfStatusBroadcast?: boolean;
  /** payload 截断片段(JSON 字符串,最多 4KB)— 详情面板可展开看 */
  payloadSnippet?: string;
  /** 处理过程中抛出的错误(若有) */
  error?: string;
}

export interface GithubAppWhitelistSettings {
  /** 允许触发 CDS 的 GitHub owner/org login,统一按小写保存和匹配。 */
  allowedOwners: string[];
}

/**
 * 一条项目活动日志：deployRequest / pull / colormark / ai-occupy 等。
 * 结构刻意小 — 让 ring buffer 200 条只占几十 KB。
 */
export interface ProjectActivityLog {
  /** 自增唯一 id（"<projectId>:<seq>"）。仅用于 dedupe，不必持久全局唯一。 */
  id: string;
  /** ISO 时间戳。 */
  at: string;
  /** 触发事件类型。新增类型时也要在 UI 渲染映射里加一个图标 / 中文名。 */
  type:
    | 'deploy'         // POST /branches/:id/deploy 完成
    | 'deploy-failed'  // 同上但部分 / 全部 service error
    | 'pull'           // POST /branches/:id/pull
    | 'stop'           // POST /branches/:id/stop
    | 'restart'        // POST /branches/:id/restart（轻量重启，未重建）
    | 'crash'          // 容器异常退出，auto-restart 巡检发现
    | 'colormark-on'   // 标记调试中
    | 'scheduler-pin'
    | 'scheduler-unpin'
    | 'colormark-off'  // 取消调试中
    | 'ai-occupy'      // AI agent 开始操作
    | 'ai-release'     // AI agent 释放
    | 'branch-deleted' // DELETE /branches/:id
    | 'branch-created' // POST /branches
    | 'branch-archived'
    | 'branch-restored'
    | 'resource-created'
    | 'resource-deleted'
    | 'resource-restart'
    | 'resource-external-access'
    | 'resource-db-clone'
    | 'resource-backup'
    | 'resource-restore'
    | 'resource-credentials-reset'
    | 'resource-connection-inject'
    | 'resource-data-query'
    | 'deploy-loop-blocked'   // 空转部署熔断：同一提交反复部署，本次已拒绝
    | 'deploy-loop-warning'   // 空转部署告警：同一提交重复部署已接近熔断阈值
  ;
  /** 关联分支（如有）。 */
  branchId?: string;
  /** 关联分支的可读名（缓存避免 join）。 */
  branchName?: string;
  /** 触发者：用户名 / agent 标识 / "system"。 */
  actor?: string;
  /** 自由文本，可空。展示用，<= 200 字符。 */
  note?: string;
  /** Structured protection receipt retained alongside the actor and timestamp. */
  pin?: BranchPin;
  pinSource?: 'user' | 'config';
  /** 关联资源（如 app:frontend / infra:mysql）。 */
  resourceId?: string;
  /** 资源显示名缓存，避免 UI 再 join。 */
  resourceName?: string;
  /** 操作结果。 */
  result?: 'success' | 'failed' | 'pending';
}

export interface ResourceExternalAccessPolicy {
  id: string;
  projectId: string;
  branchId: string;
  resourceId: string;
  enabled: boolean;
  kind: 'https' | 'tcp';
  address?: string;
  host?: string;
  port?: number;
  connectionString?: string;
  proxyContainerName?: string;
  targetHost?: string;
  targetPort?: number;
  allowlistEnforced?: boolean;
  firewallChain?: string;
  allowlist: string[];
  expiresAt?: string | null;
  createdAt: string;
  updatedAt: string;
  updatedBy?: string;
}

export interface ResourceCloneTask {
  id: string;
  projectId: string;
  branchId: string;
  resourceId: string;
  runtime: 'mysql' | 'postgres' | 'mongodb' | 'redis' | 'unknown';
  /** reset：先 DROP 再重建分支独立空库，用于迁移失败留下脏状态时把可丢弃分支库推倒重来。 */
  mode: 'empty' | 'reset' | 'clone-main' | 'restore-backup' | 'connect-existing';
  strategy: 'branch-database' | 'mysqldump' | 'mysqlpump' | 'background-copy' | 'backup-restore' | 'external-connection';
  status: 'pending' | 'running' | 'completed' | 'failed';
  progress: number;
  progressMessage?: string;
  sourceBranchId?: string;
  sourceResourceId?: string;
  targetDatabase?: string;
  backupId?: string;
  externalConnectionName?: string;
  injectedEnv?: Record<string, string>;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  actor?: string;
  log?: string;
}

export type InfraMaintenanceJobKind =
  | 'automatic-backup'
  | 'manual-backup'
  | 'manual-restore'
  | 'resource-backup'
  | 'resource-restore'
  | 'peer-dump'
  | 'peer-restore'
  | 'replica-isolation'
  | 'data-query'
  | 'data-schema'
  | 'data-init';

/**
 * 直接使用某个 infra 连接或数据文件的持久短作业租约。
 * 此处禁止保存命令、连接串、请求正文和凭据，只允许资源身份与生命周期元数据。
 */
export interface InfraMaintenanceJob {
  id: string;
  projectId: string;
  serviceId: string;
  runtime: 'mongodb' | 'redis' | 'other';
  kind: InfraMaintenanceJobKind;
  status: 'active' | 'completed' | 'failed';
  startedAt: string;
  finishedAt?: string;
  /**
   * 开启这条 job 的 CDS 进程代次。active 记录的执行体活在进程内存里，进程没了就再也
   * 没人能调 finishInfraMaintenanceJob——这个字段让读取方认得出「上一个进程遗留的
   * active」并就地收敛掉，否则它会永远挡住凭据轮换（rotation.active_jobs_in_progress）。
   * 旧数据没有这个字段，同样按遗留处理。
   */
  ownerGeneration?: string;
}

/**
 * 配置快照。拍下 buildProfiles/envVars/infra/routingRules 四件套当前状态，
 * 供一键回滚。不包含 branches/logs/运行时字段 —— 那些不算「配置」。
 */
export interface ConfigSnapshot {
  id: string;
  createdAt: string;
  /** 关联项目（如果是项目级操作触发）。全局导入为 null。 */
  projectId?: string | null;
  /** 触发来源 */
  trigger: 'pre-import' | 'pre-destructive' | 'manual' | 'scheduled';
  /** 人类可读的标签（如 "导入 prd-agent.yaml 前" / "factory-reset 前"） */
  label: string;
  /** 谁触发的（agent key id / user id / 'system'） */
  triggeredBy?: string;
  /** 快照内容（JSON） */
  payload: {
    buildProfiles: BuildProfile[];
    customEnv: CustomEnvStore;
    infraServices: InfraService[];
    routingRules: RoutingRule[];
    /**
     * 波3 配置树:分支层配置(profileOverrides / extraProfiles / 派生指针)。
     * 只收「有配置」的分支(控体积);旧快照无此字段 → 回滚时分支层 no-op。
     * 回滚语义:仅恢复**仍存在**的分支(快照后新建的不动、已删的不复活)。
     */
    branchConfigs?: Record<string, {
      profileOverrides?: Record<string, BuildProfileOverride>;
      extraProfiles?: BuildProfile[];
      excludedProjectProfileIds?: string[];
      derivedFromBranchId?: string;
      derivedFromBranchName?: string;
      derivedAt?: string;
    }>;
  };
  /** 快照字节数（存 state.json 时粗略统计，用于 UI 展示） */
  sizeBytes?: number;
}

/**
 * 破坏性操作审计日志。用户「撤销」时，从关联的 ConfigSnapshot 回放配置，
 * 并从 mongoDumpPath（如存在）恢复数据库。
 */
export interface DestructiveOperationLog {
  id: string;
  at: string;
  type: 'import-replace-all' | 'factory-reset' | 'delete-project' | 'purge-branch' | 'purge-database' | 'other';
  /** 项目范围，全局为 null */
  projectId?: string | null;
  /** 关联 ConfigSnapshot.id（可选） */
  snapshotId?: string | null;
  /** 数据库 dump 文件路径（可选） */
  mongoDumpPath?: string | null;
  /** 操作的 summary（UI 显示） */
  summary: string;
  /** 谁触发的 */
  triggeredBy?: string;
  /** 是否可撤销（时间窗：at + 30min；已撤销为 false） */
  undoable: boolean;
  /** 已撤销时间（undone 后前端显示为灰色） */
  undoneAt?: string;
}

/**
 * GitHub PR preview comment template settings.
 *
 * `body` is a Markdown blob with `{{var}}` placeholders. The list of
 * supported variables is fixed at code level (see VARIABLE_DEFS in
 * services/comment-template.ts) — adding a new one requires touching
 * both the renderer and the settings-panel UI so the user speaks the
 * same vocabulary as the renderer.
 *
 * No separate "PR review host" field: the deeplink reuses the current
 * branch's previewUrl (the frontend hosting PrReviewPage is itself
 * deployed per-branch by CDS), so {{prReviewUrl}} is fully derivable
 * from state the webhook already has.
 */
export interface CommentTemplateSettings {
  /** Markdown body with {{var}} placeholders. Empty string = use default. */
  body: string;
  /** ISO timestamp of the last save, for UI display. */
  updatedAt?: string;
}

/**
 * An Agent-submitted CDS compose YAML awaiting operator approval.
 *
 * Small summary fields (addedProfiles/addedInfra/addedEnvKeys) are
 * precomputed at submit time so the dashboard can render a one-line
 * "+3 profiles, +2 infra" preview without re-parsing the YAML.
 */
export interface PendingImport {
  /** Opaque hex id for approve/reject routing. */
  id: string;
  /** Target project id this YAML should apply to when approved. */
  projectId: string;
  /** Free-form agent identifier (e.g. "Claude Code", "cds-project-scan"). */
  agentName: string;
  /** One-line rationale the agent provides so the operator knows why. */
  purpose: string;
  /** Raw cds-compose YAML. Stored verbatim; parsed lazily on approve. */
  composeYaml: string;
  /** 提交时算好的拓扑体检（plan.cds.service-relations）：审批页展示，error 级阻断审批。 */
  lint?: TopologyLintReport;
  /** Precomputed summary so the dashboard can render without re-parsing. */
  summary: {
    addedProfiles: string[];
    addedInfra: string[];
    addedEnvKeys: string[];
    /**
     * Phase 8 — env 三色分类(可选;旧 PendingImport 没这字段时 UI 走兼容兜底)。
     * UI 弹窗据此渲染"必填项 / CDS 自动 / infra 推导"三栏。
     */
    requiredEnvKeys?: string[];
    autoEnvKeys?: string[];
    infraDerivedEnvKeys?: string[];
    envMeta?: Record<string, EnvMeta>;
  };
  /** ISO timestamp when the agent POSTed this import. */
  submittedAt: string;
  /** Lifecycle: starts 'pending', moves to 'approved' or 'rejected'. */
  status: 'pending' | 'approved' | 'rejected';
  /** Set when status === 'rejected'. */
  rejectReason?: string;
  /** Set when status flips away from 'pending'. */
  decidedAt?: string;
}

/**
 * GitHub Device Flow token snapshot persisted in state.json. The
 * token itself is a GitHub-issued opaque string — we never decrypt
 * or inspect it, just pass it along to api.github.com.
 */
export interface GitHubDeviceAuth {
  /** Raw access_token returned by GitHub. */
  token: string;
  /** GitHub login (e.g. 'octocat') for the UI. */
  login: string;
  /** Display name (may be null). */
  name: string | null;
  /** Avatar URL for the Settings UI. */
  avatarUrl: string | null;
  /** ISO timestamp of when the device flow completed. */
  connectedAt: string;
  /** OAuth scopes granted by the user. */
  scopes: string[];
}

/**
 * A Project is the top-level grouping container for a CDS workload.
 * Introduced in P4 Part 1. In Part 1 only the "legacy default" project
 * exists (auto-created on migration); Part 2 adds real CRUD; Part 3
 * threads projectId into Branch/BuildProfile/InfraService/RoutingRule.
 *
 * Field discipline: Part 1 only adds the minimum set needed for the
 * projects list UI. Fields like `dockerNetwork`, `webhookSecret`,
 * `autoDeployStrategy`, `branchCount` etc. land with the phases that
 * actually use them. Adding them prematurely would create dead fields
 * in state.json that mislead future readers.
 */
export type ProjectDeliveryMode = 'managed' | 'compose';

/** 上手助手支持的角色。与 cds/web/src/lib/agent-starter.ts 的 AgentRoleId 同集合。 */
export type ProjectAgentRoleId = 'pm' | 'owner' | 'domain-expert' | 'dev' | 'qa';
/** 上手助手支持的经验档。 */
export type ProjectAgentExperienceId = 'newcomer' | 'experienced';

/**
 * 项目 Agent 的角色声明。由 CDS 上手助手在生成上手包时写入。
 *
 * 存的是「用户声明要用哪个角色」，不是「Agent 实测在用哪个角色」——
 * 后者要等 cdscli 上报才能确认，所以字段叫 declaredAt 而不是 confirmedAt，
 * 避免把一次声明读成一次验证。
 */
/**
 * 分支列表的自定义分组（2026-09-29）。按项目存、项目内所有人和 Agent 共享一套。
 *
 * 一个分支只归一组，认领顺序：手动钉入 → 规则（按分组顺序，第一个命中的认领）→ 未归组。
 * 判定在前端（lib/branchGroups.ts）；这里只存定义，校验在 services/branch-groups.ts。
 * 颜色是有限枚举而不是任意色值：五个色块在两个主题下都预先调过对比度。
 */
export type BranchGroupColor = 'orange' | 'blue' | 'green' | 'purple' | 'gray';
/** prefix：分支名以…开头；contains：包含；equals：完全等于；tag：带这个标签。 */
export type BranchGroupRuleKind = 'prefix' | 'contains' | 'equals' | 'tag';

export interface BranchGroupRule {
  kind: BranchGroupRuleKind;
  value: string;
}

export interface BranchGroup {
  id: string;
  name: string;
  color: BranchGroupColor;
  /** 满足任意一条即归入。 */
  rules: BranchGroupRule[];
  /** 手动钉入的分支 id（拖进来的），优先于任何规则。 */
  pinnedBranchIds: string[];
}

export interface BranchGroupsSettings {
  /** 数组顺序即页面顺序，也是规则认领的优先级。 */
  groups: BranchGroup[];
  updatedAt: string | null;
  /** 最后一次修改是谁做的（actor-resolver 的口径：user / ai / ai:<name>）。 */
  updatedBy: string | null;
}

export interface ProjectAgentProfile {
  role: ProjectAgentRoleId;
  experience: ProjectAgentExperienceId;
  /** 声明时选中的技能 key，仅作展示，不驱动任何安装行为。 */
  skills: string[];
  /** 该角色的决策卡标题，便于列表直接显示「验收结论卡」这类人话。 */
  cardTitle?: string;
  /** ISO 时间戳。 */
  declaredAt: string;
  /** 来源，当前只有上手助手一个写入方；预留给后续 cdscli 上报。 */
  source: 'agent-starter' | 'cdscli';
}

export interface ManagedCapabilityBinding {
  id: string;
  kind: 'database' | 'cache' | 'assets' | 'identity' | 'secrets';
  /** InfraService.id，或 assets/identity 的逻辑资源 id。 */
  bindingId: string;
  /** secrets 能力声明需要注入的项目环境变量 key，不存值。 */
  envKeys?: string[];
}

export interface ManagedAppSpec {
  id: string;
  name?: string;
  appPath: string;
  workload: 'web' | 'api' | 'worker';
  /** 未填写时由 StackDetector 生成。 */
  dockerImage?: string;
  installCommand?: string;
  buildCommand?: string;
  startCommand?: string;
  containerPort?: number;
  health?: { type: 'http'; path: string } | { type: 'tcp' };
  capabilityIds?: string[];
}

export interface ManagedProjectSpec {
  apps: ManagedAppSpec[];
  capabilities?: ManagedCapabilityBinding[];
}

export interface StandbyMirrorBranchFingerprint {
  /** 目标节点执行 deploy/stop 时使用的 CDS branch id；不是 Git branch name。 */
  id: string;
  name: string;
  commitSha: string | null;
  status: string;
  /** 人工固定提交必须保留；缓存与固定提交不一致时不能自动操作。 */
  pinnedCommit?: string | null;
  commitIdentityConfirmed?: boolean;
  runtimeIdentityConfirmed?: boolean;
  configHash?: string;
  secretKeyHash?: string;
  /** 仅用于同节点的瞬时配置条件核对；进程重启即失效，不跨站比较。 */
  configurationRevision?: string;
}

/** 备用 CDS 之间只交换不可逆指纹与版本事实，不交换环境变量明文。 */
export interface StandbyMirrorFingerprint {
  protocolVersion: 1;
  /** 缺少能力声明的旧节点只能核对，不能接收精确提交创建。 */
  capabilities?: { expectedCommitCreate: true; pinAwareIdentity?: true; runtimeIdentity?: true; branchConfigIdentity?: true };
  projectId: string;
  repository: string | null;
  defaultBranch: string | null;
  configHash: string;
  secretKeyHash: string;
  secretKeyCount: number;
  branches: StandbyMirrorBranchFingerprint[];
  generatedAt: string;
}

export interface StandbyMirrorAudit {
  id: string;
  responseAuditId?: string;
  checkedAt: string;
  peerId: string;
  remoteProjectId: string;
  remoteReachable: boolean;
  protocolReady: boolean;
  repositoryMatches: boolean;
  configMatches: boolean;
  secretKeysMatch: boolean;
  defaultBranchMatches: boolean;
  dataSnapshotReady: boolean;
  /** A historical transfer alone cannot prove current stateful data equality. */
  currentDataVerified?: boolean;
  dataReadinessReason?: string;
  readyForFailover: boolean;
  missingBranches: string[];
  divergentBranches: Array<{ name: string; sourceCommit: string | null; targetCommit: string | null }>;
  performance: {
    samples: number;
    healthP50Ms: number | null;
    healthP95Ms: number | null;
    fingerprintMs: number | null;
    localFingerprintMs: number;
  };
  error?: string;
}

export type StandbyBranchSyncPolicy = 'audit-only' | 'catalog' | 'warm-running';

export interface StandbyBranchSyncAction {
  configurationDivergence?: boolean;
  name: string;
  sourceStatus: string;
  sourceCommit: string | null;
  targetBranchId?: string;
  kind: 'create' | 'deploy' | 'stop' | 'divergent';
  reason: string;
}

export interface StandbyBranchSyncResult {
  responseAuditId?: string;
  startedAt: string;
  completedAt: string;
  dryRun: boolean;
  policy: StandbyBranchSyncPolicy;
  sourceBranchCount: number;
  targetBranchCount: number;
  planned: StandbyBranchSyncAction[];
  created: string[];
  deployed: string[];
  stopped: string[];
  divergent: Array<{ name: string; sourceCommit: string | null; targetCommit: string | null }>;
  failed: Array<{ name: string; action: StandbyBranchSyncAction['kind']; error: string }>;
}

export interface StandbyMirrorConfig {
  peerId: string;
  remoteProjectId: string;
  enabled: boolean;
  intervalMinutes: number;
  /**
   * audit-only: 只核对；catalog: 补齐分支目录但不启动；warm-running: 另外对齐运行/停止状态。
   * 任何策略都不自动删除目标独有分支，也不强制覆盖提交分叉。
   */
  branchSyncPolicy?: StandbyBranchSyncPolicy;
  /** 自动切流必须经过独立发布门，第一阶段固定 false。 */
  autoFailover: false;
  updatedAt: string;
  lastAudit?: StandbyMirrorAudit;
  lastBranchSync?: StandbyBranchSyncResult;
  history?: StandbyMirrorAudit[];
}

export interface ProjectIdentitySnapshot {
  name: string;
  displayName: string;
  slug: string;
  /** 只读取上一版审计快照，不能作为项目配置写入。 */
  previewIdentifier?: string;
  originalIdentifier?: string;
  repository: string;
  /** 已绑定的 GitHub 仓库；与显式 Git 地址分别留痕，旧记录可能没有此字段。 */
  githubRepository?: string;
}

export interface ProjectIdentityRecord {
  id: string;
  at: string;
  kind: 'created' | 'baseline' | 'changed' | 'migrated';
  actor: string;
  requestId?: string;
  slugSource?: 'explicit' | 'repository' | 'name';
  before?: ProjectIdentitySnapshot;
  after: ProjectIdentitySnapshot;
}

export interface PreviewAddressOverride {
  /** DNS-facing name only; Git branch/resource identity never changes. */
  branchName?: string;
  projectSlug?: string;
  customSubdomain?: string;
}

export interface PreviewAddressAudit {
  id: string;
  at: string;
  actor: string;
  requestId?: string;
  branchId: string;
  action: 'save' | 'verify' | 'visit-conflict' | 'rejected' | 'release' | 'preview';
  scope: 'branch' | 'project';
  result: string;
  before?: unknown;
  after?: unknown;
}

export interface OpenDesignWorkspaceVersionState {
  baselineImage: string;
  activeImage: string;
  previousImage?: string;
  changedAt?: string;
  /** SHA-256 of the verified MAP run ID → exact image for all its sessions. */
  runImages: Record<string, string>;
}

export interface Project {
  hostedSso?: import('./services/hosted-sso.js').HostedSsoProjectPolicy;
  /** Owner-managed OIDC registration for the project's canonical production HTTPS origin. */
  productionHostedSso?: import('./services/hosted-sso.js').HostedSsoConfig;
  /** Server-owned OpenDesign versions, keyed by the hash of the paired MAP origin. */
  openDesignWorkspaceVersions?: Record<string, OpenDesignWorkspaceVersionState>;
  /** 定期实测的执行方回填，不能冒充 CDS 主动探测或已验证的通知送达。 */
  monitoringInspections?: ProjectInspection[];
  /** Server-owned address index keyed by Git ref; removed with its branch, never an independent reservation. */
  previewAddresses?: Record<string, PreviewAddressOverride>;
  /** Append-only address/verification audit. Never accepted from request bodies. */
  previewAddressAudit?: PreviewAddressAudit[];
  /** 独立于活动日志保留的设置变更记录；baseline 只证明观察时的状态。 */
  identityHistory?: ProjectIdentityRecord[];
  /** 父实例镜像来的只读项目（预览实例专用） */
  mirror?: PreviewMirrorTag;
  /**
   * 监控自发现的端点清单（「插上」的那几个口）。
   *
   * CDS 每轮打这些地址，读它们自报的 `cds:monitor` 声明，对账出监控项。
   * 端点自己说「判什么」，但**不说打哪**——CDS 打的永远是这里登记的地址。
   */
  monitorEndpoints?: string[];
  /**
   * 公开状态页的口令（不可枚举随机串）。有值 = 这个项目的公开面板已开，
   * 匿名访问 `/s/<token>` 可见；置空 = 立刻关掉，旧链接当即 404。
   *
   * 与验收报告的 shareToken 同款：token 自鉴权、不挂在登录网关后面——
   * 它的全部意义就是给没有账号的人看。
   */
  statusPageToken?: string | null;
  /** 公开面板开启时间。面板上不展示，只做审计。 */
  statusPageOpenedAt?: string;

  /** Stable identifier, used in URLs and routing filters. */
  id: string;
  /** Active keys issued for this project share access to its project operations. */
  agentKeyCollaboration?: boolean;
  /** 主备对账策略与最近证据。缺省表示该项目尚未启用备用站。 */
  standbyMirror?: StandbyMirrorConfig;
  /** 唯一可编辑的项目 slug，用于预览地址；关联使用稳定的 id。 */
  slug: string;
  /** Human-friendly display name shown on the projects list card. */
  name: string;
  /**
   * 显式允许把 `_global` 环境变量注入本项目。缺省 false；全局变量默认只属于
   * CDS 控制面，避免一个项目的数据库、队列或第三方凭据扩散到其他项目。
   */
  inheritGlobalEnv?: boolean;
  /**
   * Optional display-only alias. Populated via Settings → 基础信息 →「显示别名」.
   * All UI call sites (project cards, breadcrumb, Settings title,
   * Agent-key modal) read `aliasName || name`, so the pre-feature
   * behaviour is preserved when this field is absent.
   *
   * Does NOT rename the project — `id` / `slug` / branch id prefixes
   * remain anchored to the original values so existing branches keep
   * working and GitHub webhooks keep routing by `githubRepoFullName`.
   * Use this field when the auto-migrated `name` (e.g. "prd-agent" from
   * the legacy default project) is not the label the user wants to see.
   */
  aliasName?: string;
  /** Optional one-line description shown under the name. */
  description?: string;
  /** 旧项目缺省为 compose，保持现有 BuildProfile/compose 行为。 */
  deliveryMode?: ProjectDeliveryMode;
  /** managed 车道的最小声明；不保存资源密钥。 */
  managedSpec?: ManagedProjectSpec;
  /** StackDetector 生成的只读生效配置，供部署和 Dashboard 查看。 */
  managedProfiles?: BuildProfile[];
  managedPlanUpdatedAt?: string;
  /**
   * Infrastructure 隔离模式（mongo / redis 等基础设施容器与分支的关系）。
   *
   * - 'shared'（默认 / 缺省）：infra 是 init 时一次性创建的 long-lived 资源，
   *   所有分支**共享**同一个 mongo / redis 容器。容器隔离 ≠ infra 隔离。
   *   分支的 deploy 流程**不应触碰** infra（不重启、不删除、不健康检查阻塞）—
   *   touch infra 是 init / admin 的事，不是 branch deploy 的事。
   *
   * - 'per-branch'：每分支自己的 infra 容器（容器名带 branchSlug 后缀）。
   *   适合需要数据完全隔离的场景（如灰度数据演练）。deploy 流程会触发
   *   computeRequiredInfra → startInfraService 走完整启动链路。
   *
   *   警告：'per-branch' 当前是 placeholder，containerName 还没真正按
   *   branch 区分（cds/src/services/infra-name.ts TODO）。在那块 land
   *   之前，project.infraIsolation 别填 'per-branch'，否则会落回
   *   shared 行为但触发额外重启循环。
   *
   * 字段缺省时（老 project / fresh install）按 'shared' 处理。
   */
  infraIsolation?: 'shared' | 'per-branch';
  /**
   * 分支卡片资源 chip 的显示项。默认只显示技术图标 + 端口，避免
   * Node.js / .NET / MongoDB 等名称把卡片撑成多行。项目设置可开启
   * 运行时名称显示，但 icon/name/port 至少要保留一项。
   */
  resourceChipDisplay?: {
    icon?: boolean;
    name?: boolean;
    port?: boolean;
  };
  /**
   * Project kind. 'git' is the only value Part 1 creates; 'manual'
   * lands in P6 when users can upload their own compose.
   *
   * 'shared-service' (2026-05-06)：long-lived 共享基础设施服务（如
   * claude-sdk sidecar / Embedding / RAG 等），不绑定 git 分支预览，
   * 而是部署到 RemoteHost 列表跑长生命周期容器。详见
   * doc/plan.cds-shared-service-extension.md。
   */
  kind: 'git' | 'manual' | 'shared-service';
  /**
   * shared-service 专用：要部署的 docker 镜像（含 tag/digest）。
   * 例 `prdagent/claude-sidecar:v0.2.1` 或 `ghcr.io/...@sha256:...`。
   */
  serviceImage?: string;
  /**
   * shared-service 专用：sidecar 容器对外暴露的端口（远程主机上的端口）。
   * 默认 7400（claude-sdk-sidecar 约定）。
   */
  servicePort?: number;
  /**
   * shared-service 专用：当前部署的 release/tag 标识，仅用于 UI 显示
   * 与升级追踪。serviceImage 含 tag 时此字段可冗余但非必需。
   */
  releaseTag?: string;
  /**
   * shared-service 专用：要部署到的 RemoteHost.id 列表。
   * 每台主机起一份独立容器；deploy 调用按列表顺序依次部署。
   */
  targetHostIds?: string[];
  /**
   * shared-service 专用：注入到容器的环境变量（明文 + 已 seal 的私密项）。
   * 普通 key/value 走明文；包含 `_API_KEY` / `_TOKEN` / `_SECRET` 后缀的
   * 字段在保存时通过 sealToken 加密。
   * 与 customEnv 不冲突 —— customEnv 给 git 分支用；此字段专属 shared-service。
   */
  serviceEnv?: Record<string, string>;
  /** Optional Git repository URL; populated for auto-created legacy projects from CdsConfig.repoRoot. */
  gitRepoUrl?: string;
  /**
   * CDS user whose Device Flow credential may be used for this repository.
   * GitHub App installation tokens still take precedence when configured.
   */
  githubCredentialUserId?: string;
  /**
   * Default branch name reported by the Git remote, for example "main" or
   * "master". This is intentionally separate from Project.defaultBranch,
   * which stores the CDS fallback branch id used by preview routing.
   */
  gitDefaultBranch?: string | null;
  /**
   * Railway-style first-run hint selected in the Dashboard. When a cloned
   * repo has no cds-compose.yml/docker-compose.yml, CDS can still create a
   * root BuildProfile from these fields instead of leaving a blank canvas.
   */
  onboardingRuntime?: 'auto' | 'node' | 'python' | 'dotnet' | 'java' | 'go' | 'rust' | 'php' | 'static' | 'dockerfile' | 'custom';
  onboardingDockerImage?: string;
  onboardingCommand?: string;
  onboardingPort?: number;
  onboardingServices?: Array<{
    id: string;
    name: string;
    role: 'frontend' | 'backend' | 'worker' | 'app';
    runtime: 'auto' | 'node' | 'python' | 'dotnet' | 'java' | 'go' | 'rust' | 'php' | 'static' | 'dockerfile' | 'custom';
    dockerImage?: string;
    command?: string;
    port?: number;
  }>;
  /**
   * Absolute path to the git checkout for this project. For projects
   * created after P4 Part 18 (G1) this points to
   * `${config.reposBase}/<projectId>` and is populated once the async
   * git clone completes.
   *
   * The legacy 'default' project and any pre-G1 projects leave this
   * undefined and fall back to the globally-mounted `config.repoRoot`
   * at every use site — see `StateService.getProjectRepoRoot()`.
   */
  repoPath?: string;
  /**
   * Async clone lifecycle for this project. Absent (or 'ready') for
   * legacy projects; set to 'pending' immediately after POST /projects
   * when a gitRepoUrl is supplied; 'cloning' while the SSE clone runs;
   * 'ready' after success; 'error' after failure.
   *
   * Deploy endpoints should refuse to build a branch from a project
   * whose cloneStatus is 'pending' / 'cloning' / 'error' — the repo
   * isn't usable until the clone has finished.
   */
  cloneStatus?: 'pending' | 'cloning' | 'ready' | 'error';
  /** Human-readable error message set when cloneStatus === 'error'. */
  cloneError?: string;
  /**
   * Name of the dedicated Docker network backing this project. Populated
   * by P4 Part 2 on project creation (`cds-proj-<id-prefix>`). The
   * legacy default project has this field unset — it continues to use
   * the pre-P4 shared network until P4 Part 3 threads projectId through
   * every container operation.
   */
  dockerNetwork?: string;
  /**
   * True for the migration-created "legacy default" project that wraps
   * all pre-P4 data. Marked so the UI can label it and so P4 Part 2
   * knows it is not deletable.
   */
  legacyFlag?: boolean;
  /**
   * Bug N fix(2026-05-10) — clone 完成后是否触发启发式栈扫描自动建 BuildProfile。
   *
   * 默认 `false`(/undefined):POST /api/projects → git clone 完成后,只解析
   * cds-compose.yml / docker-compose.yml(用户的精确意图),不做 stack 启发式
   * 自动建 ghost profile,把"该跑什么"的决定权交还给 cdscli scan 或手动配置。
   *
   * `true`:保留旧行为(modules / Dockerfile fallback / placeholder),给某些
   * 真的依赖自动检测的脚本化用例。建议只在 e2e 测试 / demo 项目里开。
   */
  autoDetectOnClone?: boolean;
  /**
   * P5: the CdsWorkspace this project belongs to. Null / absent = personal
   * workspace of the creating user (backward-compatible default).
   */
  workspaceId?: string | null;
  /** ISO timestamp when the project entry was created (or migrated in). */
  createdAt: string;
  /** ISO timestamp of most recent mutation. */
  updatedAt: string;
  /**
   * Project-scoped Agent Keys. Each entry stores only the sha256 of
   * the plaintext key so a leaked state.json can't be replayed; the
   * plaintext is shown once at signing time and never again. The
   * prefix of the plaintext key (`cdsp_<slugHead12>_<suffix>`) encodes
   * the owning project so auth middleware can look up the owning
   * project without the caller having to also send projectId.
   *
   * Absent for legacy projects / pre-feature state.json. See
   * StateService.addAgentKey / findAgentKeyForAuth for the storage
   * + auth contract.
   */
  agentKeys?: AgentKey[];
  /**
   * GitHub Checks integration — when set, pushes to the linked
   * repository auto-create/update CDS branches and post back to
   * GitHub as a "CDS Deploy" check run (shown in the PR "Checks"
   * panel, Railway-style).
   *
   * - `githubRepoFullName`: "owner/repo" (case-preserved as returned
   *   by the GitHub App installation_repositories event).
   * - `githubInstallationId`: numeric install id granted to the CDS
   *   GitHub App for this project's org/user. Required to mint
   *   installation access tokens.
   * - `githubAutoDeploy`: when true (default when the link is created)
   *   every push auto-creates+deploys a matching CDS branch. When
   *   false, CDS still posts check runs for branches created manually
   *   but won't trigger deploys from webhooks.
   * - `githubLinkedAt`: ISO timestamp of the most recent link event.
   */
  githubRepoFullName?: string;
  githubInstallationId?: number;
  /**
   * @deprecated PR_D.1 起改用 githubEventPolicy.push。本字段仍由
   * isEventEnabled('push') 兜底读取，保证老 state.json 行为不变；
   * 新写入只走 githubEventPolicy。
   */
  githubAutoDeploy?: boolean;
  githubLinkedAt?: string;
  /**
   * 项目级 GitHub 机器人 push 过滤开关。undefined / true = 过滤（默认），
   * false = 允许机器人账号的 push 像普通用户一样创建 CDS 版本并触发部署。
   *
   * 机器人身份以 webhook sender.type === 'Bot' 或 login 以 `[bot]` 结尾
   * 判定，例如 dependabot[bot]、github-actions[bot]。只看事件触发者，不看
   * commit author，避免误伤人工合并的依赖更新提交。
   */
  githubBotPushFilterEnabled?: boolean;
  /**
   * Phase 4 (冒烟自动化): when true, every successful `POST /branches/
   * :id/deploy` call that owns this project auto-triggers
   * scripts/smoke-all.sh against the branch's preview URL right after
   * the deploy SSE `complete` event. Results stream through the same
   * SSE as `smoke-line` / `smoke-complete` events so the dashboard
   * deploy log keeps going without a second round-trip.
   *
   * Requires `_global.customEnv.AI_ACCESS_KEY` to be set (the deploy
   * flow has no operator UI to prompt for it). Silent no-op when the
   * key is missing — we emit a single `smoke-line` warning line so the
   * operator sees why it didn't run. Default `undefined` ⇒ false.
   *
   * Phase 5 piggybacks on the same flag: when true AND a GitHub check
   * run was opened for this deploy, the smoke conclusion PATCHes the
   * run (or appends a second check run named "CDS Smoke") so the PR
   * Checks panel also reports smoke status.
   */
  autoSmokeEnabled?: boolean;
  /**
   * Agent 只允许极速版（CI 预构建）部署（2026-09-08）。
   *
   * 开启后，凡是机器凭据（项目 Agent Key / AI Access Key，判定见 machine-caller.ts）
   * 发起的部署，若任一服务的生效部署模式不是 prebuilt，就在入口拒绝（409
   * `agent_prebuilt_only`）；Agent 也不能把分支覆盖或项目默认写成非 prebuilt 模式，
   * 更不能自己关掉这个开关。真人在页面上的操作不受限，内部系统派发
   * （X-CDS-Trigger）不受限。默认关闭：老项目行为零变化，需要的项目自己打开。
   */
  agentPrebuiltOnly?: boolean;
  /**
   * 项目的虚拟 cds-compose.yml —— 配置 SSOT（2026-05-29）。
   *
   * 历史上 composeYaml 只存在于临时 PendingImport（审批快照），批准后被
   * 解析成 build profiles / infra / env 散装落库，**原始 yaml 当场丢弃**。
   * 结果：repo 结构变了没人知道 profile 漂移（mdimp 案例），agent 也无从
   * 通过技能读改一份权威配置。这几个字段把虚拟 compose 提升为 Project 的
   * 一等公民：approve / 手动编辑 / repo 同步都写这里，下游 profile/infra
   * 都视为它的派生物。
   *
   * - `composeYaml`：最近一次生效的完整 cds-compose.yml 文本（verbatim）
   * - `composeUpdatedAt`：最近写入时间
   * - `composeVersion`：单调递增版本号，每次写入 +1（供漂移检测 / 回滚）
   * - `composeSource`：本次写入来源，便于面板标注「谁改的」
   *
   * 字段缺省（老 project）时 GET 接口回退到「从已落库的 profile/infra
   * 反向拼一份只读视图」，不强制要求历史项目立刻有 composeYaml。
   */
  composeYaml?: string;
  composeUpdatedAt?: string;
  composeVersion?: number;
  composeSource?: 'import-approved' | 'manual-edit' | 'repo-sync';
  /**
   * P5 (per-project settings, migrated from CdsState top-level fields).
   * 历史上以下字段都挂在 state.xxx 全局根，多项目时全局值会跨项目串扰。
   * 现在迁到 Project 上，全局值在升级时一次性 seed 进 default 项目。
   * 为兼容老 state.json 这里都是 optional：未设置时读取处兜底到 state.xxx。
   */
  /**
   * 项目级环境变量（旧 state.customEnv['_global'] 的家）。
   * Branch-scoped overrides 仍由 state.customEnv[<branchId>] 承担，
   * 这里只迁移 "项目共享" 这一层。
   */
  customEnv?: Record<string, string>;
  /**
   * 2026-05-01 Phase 8 新增 —— env 三色 metadata(参见 EnvMeta 类型注释)。
   *
   * 项目导入时由 cdscli scan 输出的 x-cds-env-meta 段填入。每个 env key 关联
   * 一个 metadata,告知 CDS 后端 / UI 该字段是 required / auto / infra-derived。
   *
   * 用途:
   *   - deploy 路由 block:任何 kind='required' 且 customEnv 中 value 为空 →
   *     返回 412 Precondition Failed,deploy 不启动
   *   - UI 弹窗:导入项目后强制用户感知必填项,不填不让 deploy
   *
   * 项目导入后用户在 CDS UI 编辑 env 时,如果新增了 envMeta 没覆盖到的 key,
   * 默认按 'auto' 处理(不 block)。
   */
  envMeta?: Record<string, EnvMeta>;
  /**
   * 2026-05-01 Phase 9.5 新增 —— env 修改审计日志(按体积上限保留,见 environment-audit-retention)。
   * 每次 customEnv 变更追加一条,GET /api/env/audit?scope=<projectId> 可读。
   * 不记 value,只记 keys(避免密钥进日志泄漏)。
   */
  envChangeLog?: EnvChangeLogEntry[];
  /**
   * 2026-05-01 Phase 8 新增 —— 项目级默认 env(给新分支继承用)。
   *
   * 用户在 main 分支填了 SMTP_PASSWORD / OAUTH_SECRET 等密钥后,新开 feat/xxx
   * 分支时自动继承,不需要重填。`Project.defaultEnv` 是"项目级模板",所有
   * 新建分支的 customEnv 默认从这里 copy。
   *
   * 与 Project.customEnv 区别:
   *   - customEnv:运行时实际生效的项目级 env(reconcile 注入到容器)
   *   - defaultEnv:作为模板供新分支创建时拷贝的初始值;不直接生效
   *
   * 通常 defaultEnv == customEnv 同步更新(用户填一次,既写当前项目又写模板),
   * 但保留两个字段是为了未来支持"项目设置 env 不立即生效,先存 defaultEnv,
   * 下次 deploy 才生效"等高级场景。
   */
  defaultEnv?: Record<string, string>;
  /**
   * Project-level template for new branches only.
   *
   * Key = BuildProfile.id, value = deploy mode id. When a new branch is
   * created, CDS copies these values into BranchEntry.profileOverrides so the
   * branch owns its runtime mode from that point onward. Updating this field
   * never mutates existing branches and never writes BuildProfile.activeDeployMode.
   */
  defaultDeployModes?: Record<string, string>;
  /**
   * 2026-05-14: 项目级 "运行 N 分钟后自动切发布版" 策略。
   * - 0 / 缺省 / 未启用：禁用。
   * - >0：从 BranchEntry.lastReadyAt（容器进入 running 状态时打戳）计时；
   *   超过 N 分钟仍是源码 / 热加载模式且当前 running，则将所有 profileOverrides 的
   *   activeDeployMode 翻转到 profile.deployModes 里第一个被 classifyDeployRuntime
   *   判定为 'release' 的模式，并停止容器；用户下次访问会被 auto-build 路径以发布
   *   模式拉起来。
   * 时间锚点 = lastReadyAt（部署成绿色），而不是 HTTP 流量，避免长连接永远刷新。
   */
  autoPublishAfterMinutes?: number;
  /**
   * 2026-06-24：项目级「发布(部署)阶段就绪探测下限秒数」覆盖。覆盖系统默认
   * （CdsState.deployReadinessFloorSeconds，未设则 1200）。仅作用于**部署首启**的
   * 就绪等待（取 max(该 profile 的 timeoutSeconds, 此下限)），运行期重启/唤醒不受影响。
   * 给构建慢 / JVM 暖机慢的项目留足发布探测时间，避免被探活超时误杀。
   */
  deployReadinessFloorSeconds?: number;
  /**
   * Deprecated: 旧版项目级 "运行 N 分钟后自动停止" 策略。
   * 自动停止已收敛到 CDS 系统级 SchedulerService，避免项目设置中出现
   * 两个互相打架的分钟值。字段保留仅用于兼容旧 state/API，运行时不再执行。
   */
  autoStopAfterMinutes?: number;
  /**
   * 当 routing rules 都不匹配时回退到的分支 id（旧 state.defaultBranch）。
   * 历史上是机器级单值，多项目时会 cross-talk —— 现在每个项目独立。
   */
  defaultBranch?: string | null;
  /**
   * Preview 路由策略（旧 state.previewMode）。'simple' = cookie switch + 主域名，
   * 'port' = 动态端口，'multi' = 每分支独立子域。默认 'multi'。
   */
  previewMode?: 'simple' | 'port' | 'multi';
  /**
   * GitHub PR 评论模板（旧 state.commentTemplate）。不同项目可能有不同的
   * repo 命名约定 / 评审流程，模板 per-project 更合理。空 body = 用默认。
   */
  commentTemplate?: CommentTemplateSettings;
  /**
   * 这个项目的 Agent 以什么角色在跑。
   *
   * 上手助手此前把角色写进仓库里的 .cds/bootstrap.json 就结束了——那个文件
   * 全仓两个写入点、零个读取点，等于 CDS 自己也不知道某个项目的 Agent
   * 是产品经理还是测试。这里把它记到项目上，让项目选择列表能直接显示，
   * 排查「这个 Agent 为什么这么回话」时不用去翻仓库文件。
   *
   * 只是一份声明，不是权限：它不参与任何鉴权判断，改它不影响 Agent 能做什么。
   */
  agentProfile?: ProjectAgentProfile;
  /** 分支列表的自定义分组；没配过为缺省（页面按「按状态」视图呈现，并给出按前缀建组的建议）。 */
  branchGroups?: BranchGroupsSettings;
  /**
   * PR_C.1 起新增的项目级运营计数。每次部署 / 拉取 / 调试 / AI 操作时
   * 由 StateService 内部 helper 自增。所有字段 optional，未设视作 0。
   */
  /** 该项目下成功完成的部署次数（POST /branches/:id/deploy 全部 services 完成）。 */
  deployCount?: number;
  /** 拉取代码次数（POST /branches/:id/pull 成功）。 */
  pullCount?: number;
  /** 容器停止次数（POST /branches/:id/stop）。 */
  stopCount?: number;
  /** 该项目下任何分支被 AI agent 占用过的总次数。 */
  aiOpCount?: number;
  /** 该项目下分支被标记 / 取消调试灯泡的总切换次数。 */
  debugCount?: number;
  /** 最近一次 AI 占用的 ISO 时间戳。 */
  lastAiOccupantAt?: string;
  /** 最近一次成功拉取代码的 ISO 时间戳。 */
  lastPullAt?: string;
  /** 最近一次成功部署完成的 ISO 时间戳（不是触发时间）。 */
  lastDeployAt?: string;
  /**
   * 2026-06-23：项目级「暂停」开关。设为 true 时**冻结整个项目**——
   * 拒绝所有自动部署（webhook push/PR）、拒绝手动 deploy、reconciler 不再
   * 重试该项目的 stale dispatch、scheduler/auto-lifecycle 跳过该项目。
   * 暂停动作同时会停止该项目所有分支正在运行的容器（释放 CPU/内存）。
   *
   * 用途：长期不用却频繁被 webhook 触发反复构建的项目，无需删除即可
   * 一键冻结止血；恢复后用户手动重新部署即可。缺省 / undefined 视作未暂停。
   */
  paused?: boolean;
  /** 最近一次被暂停的 ISO 时间戳（恢复时清空）。 */
  pausedAt?: string;
  /** 发起暂停的操作者（actor 字符串，如 'user' / 'ai:xxx' / 'system'）。 */
  pausedBy?: string;
  /** 暂停原因（可选，用户在暂停时填写，UI 展示）。 */
  pauseReason?: string;
  /**
   * PR_D.1: 项目级 GitHub 事件 policy。每个字段对应一类 webhook 事件，
   * undefined / true → 处理（默认行为，与 PR_D 之前一致），false → 短路忽略。
   *
   * 旧 githubAutoDeploy 字段会作为 push 的兜底（policy.push undefined 时
   * 仍读 githubAutoDeploy），保证向后兼容。
   *
   * 设计原则：保留单字段而不是 enum 对象，方便 settings UI 直接渲染
   * 5 个独立 toggle；新增事件类型时在 schema 加字段 + UI 加一行即可。
   */
  githubEventPolicy?: {
    /** push 自动建分支 + 部署。undefined 时 fallback 到 githubAutoDeploy。 */
    push?: boolean;
    /** GitHub 删分支 → 自动停容器 + 清理。 */
    delete?: boolean;
    /** PR closed/merged → 自动停容器。 */
    prClose?: boolean;
    /** PR opened/reopened → 自动建分支 + 部署。 */
    prOpen?: boolean;
    /** PR 评论里的 /cds slash 命令。 */
    slashCommand?: boolean;
  };
}

/**
 * 这把 Key 是从哪条签发通道出来的（2026-11-25，Agent Key 管理一期）。
 *
 * 签发时由服务端写入，列表据此回答「是用户签的还是 AI Agent 签的」。存量 Key
 * 没有这个字段：只按已有的结构化字段（issuedByCredentialId / designAccessRequestId）
 * 判定，其余一律显示「来源未记录」，**不解析标签文字**——标签是自由文本，拿它
 * 推断来源等于编造。判定收口在 services/agent-key-catalog.ts。
 *
 * - console          已登录用户在 CDS 页面签发
 * - machine-api      没有人类会话的调用方（bootstrap 静态 Key）经接口签发
 * - access-request   Agent 发起接入申请，由人在页面批准后签发
 * - self-service     Agent 用用户级凭据为已授权项目自助签发
 * - device-recovery  设备接入/恢复申请经管理员批准后签发
 * - project-create   Agent 用「仅创建新项目」Key 建项目时自动签发
 */
export type AgentKeyIssuedVia =
  | 'console'
  | 'machine-api'
  | 'access-request'
  | 'self-service'
  | 'device-recovery'
  | 'project-create';

/**
 * A project-scoped Agent Key. Plaintext is never persisted — only the
 * sha256 hash. The scope marker is retained for older credentials and clients.
 */
export interface KeyNotificationMetadata {
  /** Missing on legacy keys. Null when a new key has no verified human signer. */
  issuedByAccountId?: string | null;
  notificationHandoff?: {
    accountId: string;
    previousAccountId: string | null;
    byAccountId: string;
    reason: string;
    at: string;
  };
}

export type NotificationKeyRef = { kind: 'project'; projectId: string; id: string }
  | { kind: 'global' | 'user'; id: string };

export interface AgentKey extends ProjectAgentKeyPermissions, KeyNotificationMetadata {
  /** Most recent repository-aware CLI read. Display evidence only, never a grant. */
  setupRead?: { at: string; environment: 'local' | 'cloud' };
  /** Random 8-hex id, used for revocation by keyId. */
  id: string;
  /** 明确人工核对的历史凭据归属审计，不按名称推断。 */
  claimedAt?: string;
  claimedBy?: string;
  /** Human-readable label, e.g. "签发于 2026-04-18 10:32" or user-supplied. */
  label: string;
  /** sha256 hex of the plaintext key (`cdsp_<slug>_<base64url suffix>`). */
  hash: string;
  /** Legacy scope marker. Independent grants are defined by ProjectAgentKeyPermissions. */
  scope: 'rw';
  /** 签发通道；存量 Key 缺省，见 {@link AgentKeyIssuedVia}。 */
  issuedVia?: AgentKeyIssuedVia;
  /** issuedVia=access-request 时的申请编号（结构化留痕，不再只拼进标签）。 */
  accessRequestId?: string;
  /** 发起申请或建项目的 Agent 自报名称；只用于展示，不参与鉴权。 */
  requesterAgentName?: string;
  /** issuedVia=project-create 时，建项目所用的全局 Key 编号。 */
  issuedByGlobalKeyId?: string;
  /** Dedicated design approval grants access without a general project grant. */
  designAccessRequestId?: string;
  /** Original publisher identity for a verified design credential replacement. */
  designPublisherKeyId?: string;
  /** ISO timestamp of sign time. */
  createdAt: string;
  /** Verified source at issuance. Older rows may lack this metadata. */
  issuer?: ProjectAgentKeyIssuer;
  /** Verified account that issued the key, when present. */
  createdBy?: string;
  /** ISO timestamp updated (best-effort) each time the key authenticates. */
  lastUsedAt?: string;
  /** ISO timestamp set by DELETE — revoked keys stay in state for audit. */
  revokedAt?: string;
  /**
   * 身份层（2026-09-01）—— 这把凭证属于哪个**主体**。
   *
   * 纯增量、可选：存量密钥没有这个字段，一切照旧，只是在权限总览里显示为
   * 「未认领」。有了它，吊销列表才能按主体聚合（十几个主体，而不是几十上百把
   * 钥匙平铺），运维审批记忆也才能记在主体上 —— 换一把钥匙不再让已批的授权
   * 集体失配，那是「莫名其妙又要审批」的最大来源。
   */
  principalId?: string;
  /**
   * 由哪张用户级凭证签出来的。级联撤销靠它：撤掉一张用户级凭证，它签出去的
   * 全部下游凭证同时失效 —— 否则撤了等于没撤。
   */
  issuedByCredentialId?: string;
  /**
   * 到期时间。**存量密钥没有这个字段 = 永不过期**，与今天逐字节一致。
   *
   * 新签发的项目级凭证是短命的（用即续）：今天它永不过期，是因为丢了很麻烦；
   * 有了自愈补发，丢了不麻烦了，所以没理由再让它长生。
   */
  expiresAt?: string;
  /** Manual expirations do not slide on use. */
  expiryMode?: 'fixed';
}

/**
 * 授权申请(Access Request)— agent 直接发起、等用户右下角一键批准的记录。
 *
 * 零前置:agent 无需任何预置密钥就能 POST 发起(免密 + 按项目限量,防刷)。发起时
 * CDS 当场生成一个一次性「轮询票据」(pollToken),只返回给发起方,用于之后取结果。
 * 生命周期:pending --(用户批准)--> approved(签发授权密钥) / --(拒绝)--> rejected。
 * 批准时把全权项目 AgentKey 的**明文**临时挂在 issuedKeyPlaintext 上,发起方凭
 * pollToken 轮询取走一次;取走后明文清空、deliveredAt 落时间戳(一次性交付)。
 */
interface ConnectionBinding {
  deviceLabel?: string;
  projectCollaboration?: true;
  /** 仅扩展已确认的原连接，不再签发凭据。 */
  extendDevice?: { credentialId: string; keyId: string };
}

interface AccessBinding {
  deviceLabel?: string;
  sourceCredentialId?: string;
}

interface CredentialBinding {
  projectCollaboration?: true;
}

/** 同一份快照中的关联。编号与位置同时匹配才恢复，避免错配到别的账号。 */
export type DeviceBinding = { index: number; id: string } & (
  | ({ kind: 'identityConnections' } & ConnectionBinding)
  | ({ kind: 'accessRequests' } & AccessBinding)
  | ({ kind: 'userCredentials' } & CredentialBinding)
);

export interface IdentityConnection extends StoredIdentityConnection, ConnectionBinding {}
interface StoredIdentityConnection {
  id: string;
  approvedByAccountId?: string;
  accountProposals?: boolean;
  repository: string;
  projectHint?: string;
  /** A current page supplies a concrete id, never a slug fallback. */
  requireProjectId?: true;
  agentName: string;
  pollTokenHash: string;
  confirmationCodeHash?: string;
  expectedAccountId?: string;
  selfService?: boolean;
  memberScoped?: true;
  loopback?: { port: number; state: string; challenge: string; codeHash?: string };
  status: 'pending' | 'approved' | 'delivered' | 'rejected' | 'cancelled';
  createdAt: string;
  expiresAt: string;
  projectId?: string;
  userId?: string;
  principalId?: string;
  decidedBy?: string;
  decidedAt?: string;
  userCredentialId?: string;
  projectCredentialId?: string;
  /** AES-GCM；只有持有pollToken的发起方请求时才能解封。 */
  envelope?: { iv: string; tag: string; ciphertext: string };
}

export interface DraftTask {
  title: string;
  topicKey: string;
  boardId: string;
  /** A pre-existing board is bound to its original creation, even if someone reuses its ID. */
  existing?: { title: string; createdAt: string };
}

export type { TaskTarget } from './shared/task-access.js';
export type ResolvedTask = { target: TaskTarget; label: string; binding: string; validUntil?: number };

export interface AccessInboxItem extends AccessRequest {
  task?: ResolvedTask;
  draftTask?: DraftTask;
  closedAt?: string;
  closedBy?: string;
}

/** Task grants never issue project keys or change project membership. */
export type TaskAccessRequest = AccessInboxItem & {
  kind: 'project';
  issuedKeyPlaintext?: never;
  issuedKeyId?: never;
} & ({ draftTask: DraftTask; task?: never } | { task: ResolvedTask; draftTask?: never });

export interface AccessRequest extends StoredAccessRequest, AccessBinding {}
interface StoredAccessRequest {
  /** Random 12-hex id. */
  id: string;
  /** 授权类型；存量记录缺省为 project。 */
  kind?: 'project' | 'bootstrap';
  /** 目标项目 id；bootstrap 使用保留值 __new_project__。 */
  projectId: string;
  /** sha256 of the one-time pollToken issued at submit. Only the submitter holds the plaintext. */
  pollTokenHash: string;
  /** Legacy requests omit this property; null leaves the item in the manual queue. */
  notificationAccountId?: string | null;
  notificationKey?: NotificationKeyRef;
  approvedByAccountId?: string;
  /** 申请方名称(body 传入),用户审批时可见。 */
  agentName: string;
  /** 申请理由,用户审批时可见。 */
  purpose: string;
  /** Scoped design permission shown to the approver and applied to the issued project key. */
  designAccess?: AgentKey['designAccess'];
  /** Existing design key proved by the applicant and rechecked at approval. */
  designRecoveryKeyId?: string;
  /** Agent 申报的建项目目标；新审批按规范化仓库和名称绑定一次建项目权限。 */
  requestedProject?: { name: string; repository?: string };
  /** 服务端已验证并将审批限制到目标；旧记录缺省不作绑定声明。 */
  targetBound?: boolean;
  /** 服务端凭 issuedKeyId 关联实际创建结果，不接受客户端自报。 */
  createdProject?: { id: string; name: string; createdAt: string };
  /** Lifecycle: starts 'pending', moves to 'approved' or 'rejected'. */
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled';
  /** 首次建项目申请的等待截止时间；不依赖 Agent 进程存活。 */
  expiresAt?: string;
  /** ISO submit time. */
  createdAt: string;
  /** Set when status flips away from 'pending'. */
  decidedAt?: string;
  /** 此次批准已启用建项目回执；存量已批准记录不反推未采集过的进度。 */
  creationReceiptEnabled?: boolean;
  /** GitHub login / 'cookie' / 'global-key' — who decided. */
  decidedBy?: string;
  /** 拒绝原因(status='rejected' 时可选)。 */
  rejectReason?: string;
  /**
   * 发起方的主体 id（身份层，2026-09-01）。发起时带了用户级凭证才有。
   *
   * 批准时据此写一条 `approved` 项目授权 —— 「人批一次，此后同一主体换机器、
   * 丢凭据都不必再批」这条承诺全靠它落地：没有这个字段，批准只会签出一把
   * 无主的密钥，密钥一丢又得重新申请，自愈根本无从谈起。
   */
  principalId?: string;
  /** 批准时签发的授权密钥(项目 AgentKey)的 id,留作审计/吊销。 */
  issuedKeyId?: string;
  /**
   * 批准时签发的授权密钥**明文**,仅在「已批准未交付」窗口存在。agent 轮询取走
   * 一次后清空 —— 一次性交付,不长期持久化明文。
   */
  issuedKeyPlaintext?: string;
  /** agent 轮询取走授权密钥明文的时间。置位后再轮询不再返回明文。 */
  deliveredAt?: string;
}

/**
 * AgentKeyAccess — 一把 `cdsg_` 通行证的授权作用域(2026-07-09 统一授权模型)。
 *
 * 背景:早先 `cdsg_` 全局 key 是"全权 admin"一档到底 —— 能建项目、能操作所有
 * 现有项目,泄露即全盘失守。用户要求把授权拆成可勾选的作用域,并让"签发全局 key"
 * 默认只给"创建项目"(怕别人搞坏现有项目)。于是引入本描述符:
 *
 *   { canCreateProjects, projects }
 *
 * - `canCreateProjects`: 是否允许 POST /api/projects 创建新项目。
 * - `projects`:
 *     'all'      → 操作所有现有项目(旧全权 admin 行为,危险,需显式勾选)。
 *     string[]   → 只能操作列表里的项目(可为空 [] = 不能碰任何现有项目)。
 *
 * 组合示例:
 *   { canCreateProjects: true,  projects: [] }        —— 「只能建项目」的安全默认。
 *                                                        建成后由 POST /projects 返回
 *                                                        新项目的 cdsp_ scoped key。
 *   { canCreateProjects: true,  projects: 'all' }     —— 旧全权 admin(opt-in)。
 *   { canCreateProjects: false, projects: ['a','b'] } —— 跨指定项目、但不能建项目。
 *
 * 向后兼容:存量 `cdsg_` key 的 state 里没有 `access` 字段 → 解析时按旧语义
 * 缺省为 { canCreateProjects: true, projects: 'all' }(全权),保证零回归。见
 * state.ts resolveGlobalAgentKeyAccess()。bootstrap 静态 AI_ACCESS_KEY 不进
 * globalAgentKeys、永不被 stamp access → 始终全权(见 server.ts)。
 */
/**
 * 身份层（2026-09-01）—— 主体。
 *
 * 此前系统里只有钥匙、没有持有者：钥匙即身份。于是钥匙丢了等于身份没了、要
 * 重新申请重新批；钥匙换了，之前批过的运维授权全部失配；吊销列表看不出哪把是
 * 谁的；「从没签发」与「被吊销」只能靠列表里有没有那一行来区分。四笔债长在
 * 同一个根上，补一层很轻的主体就一起松开。
 *
 * 一台机器一个、一个智能体一个，**不是一把钥匙一个**。
 */
export interface Principal {
  /** `pr_` + 12 hex */
  id: string;
  name: string;
  kind: 'human' | 'machine' | 'agent';
  status: 'active' | 'disabled';
  createdAt: string;
  /** 谁创建/批准的（dashboard 用户名或批准人） */
  createdBy?: string;
  lastSeenAt?: string;
  /** 停用时间；停用的主体所有凭证一律不可用 */
  disabledAt?: string;
  disabledBy?: string;
  /** 仅由系统所有者为个人账号开通。新项目沿用普通项目授权及撤销规则。 */
  futureProjectGrant?: { grantedAt: string; grantedBy: string };
}

/**
 * 用户级凭证 —— 「发钥匙的钥匙」。
 *
 * 权限刻意最窄、寿命最长：能建项目、能列出我可见的项目、能为**我已获授权的
 * 项目**签发项目级凭证；**不能**删分支、改配置、跑运维指令。第一阶段那把万能
 * 钥匙的伤（权限太大、容易删错项目）因此不会复发 —— 它根本没有删东西的能力。
 *
 * 它换来的不是「拦得住」（拿到它的人仍可以先签一张项目级再去删东西，只是多走
 * 一步），而是**每一次签发都必然留痕** + **一处可一键切断的总闸**。所以有效期与
 * 级联撤销不是可选项，是这套设计成立的前提。
 */
export interface UserCredential extends StoredUserCredential, CredentialBinding {}
interface StoredUserCredential extends KeyNotificationMetadata {
  /** `uc_` + 12 hex */
  id: string;
  principalId: string;
  /** 设备交接只恢复当前项目；缺省保留旧用户凭据行为。 */
  projectIds?: string[];
  /** 本人确认的设备凭据及其补发项目凭据限于成员权限。 */
  memberScoped?: true;
  /** sha256(明文 `cdsu_<suffix>`) */
  hash: string;
  label?: string;
  createdAt: string;
  createdBy?: string;
  /** Granted by a human owner for an administrator's scoped device. */
  accountProposals?: boolean;
  /** 90 天，用一次自动续 90 天：天天在用的永不打断，闲置三个月的自动失效 */
  expiresAt: string;
  lastUsedAt?: string;
  /** 签发留痕：这张凭证累计签出过几张项目级凭证 */
  issuedCount?: number;
  lastIssuedAt?: string;
  revokedAt?: string;
  revokedBy?: string;
}

/**
 * 项目授权 —— 「要不要再批一次」的唯一判据。
 *
 * 判据刻意不是「是不是我创建的」：项目是别人建的、后来授权给我了，按创建判我
 * 永远不是创建者，每次换机器都要重批，团队协作会一直卡。所以建项目写一条
 * created 型授权、页面批准写一条 approved 型授权，**同表同权**。
 */
export interface ProjectGrant {
  /** `pg_` + 12 hex */
  id: string;
  projectId: string;
  principalId: string;
  origin: 'created' | 'approved';
  /** 由个人账号的未来项目授权自动生成。 */
  automatic?: boolean;
  grantedAt: string;
  grantedBy?: string;
  revokedAt?: string;
  revokedBy?: string;
}

export interface AgentKeyAccess {
  /** 允许创建新项目(POST /api/projects)。 */
  canCreateProjects: boolean;
  /**
   * 可操作的现有项目范围。'all' = 所有项目(admin);string[] = 指定项目 id 列表
   * (空数组 = 不能操作任何现有项目)。
   */
  projects: 'all' | string[];
}

/**
 * Global (bootstrap-equivalent) Agent Key — carries an explicit access scope.
 *
 * Project-scoped AgentKey (`cdsp_<slug12>_<suffix>`) is bound to exactly one
 * project by its storage location and can't create projects (see
 * routes/projects.ts POST handler → 403 project_key_cannot_create), which
 * created a chicken-and-egg problem: an AI needs a key to call
 * POST /api/projects, but the UI only handed out project-scoped keys.
 *
 * A `cdsg_<suffix>` key lives in the top-level store and carries an
 * {@link AgentKeyAccess} descriptor deciding what it may do — create projects
 * and/or operate a set (or 'all') of existing projects. Legacy entries with
 * no `access` resolve to full admin for back-compat.
 *
 * Security note: an 'all'-projects key is bootstrap-equivalent — the UI that
 * issues one MUST show a loud warning. The safe default at signing time is
 * create-only ({ canCreateProjects: true, projects: [] }).
 *
 * Storage parallels AgentKey: only sha256 of the plaintext is persisted;
 * plaintext is shown once at signing time.
 */
export interface GlobalAgentKey extends KeyNotificationMetadata {
  /** Random 8-hex id, used for revocation by keyId. */
  id: string;
  /** Human-readable label, e.g. "bootstrap for prd-agent Claude 2026-04-18". */
  label: string;
  /** sha256 hex of the plaintext key (`cdsg_<base64url suffix>`). */
  hash: string;
  /** Permission scope. Always 'rw' — a placeholder for future tiers. */
  scope: 'rw';
  /**
   * 授权作用域。缺省(存量 key 无此字段)时按全权 admin 解析,见
   * state.ts resolveGlobalAgentKeyAccess()。
   */
  access?: AgentKeyAccess;
  /** 签发通道；存量 Key 缺省，见 {@link AgentKeyIssuedVia}。 */
  issuedVia?: AgentKeyIssuedVia;
  /** issuedVia=access-request 时的申请编号。 */
  accessRequestId?: string;
  /** 发起申请的 Agent 自报名称；只用于展示，不参与鉴权。 */
  requesterAgentName?: string;
  /** 一次性 bootstrap 授权：成功创建首个项目后自动吊销。 */
  oneTime?: boolean;
  /** 页面批准的唯一创建目标；缺省的一次性旧授权不得继续建项目。 */
  creationTarget?: { name: string; repository: string };
  /** Fixed expiry of a timed key. Omitted for permanent keys. */
  expiresAt?: string;
  /** ISO timestamp of sign time. */
  createdAt: string;
  /** Verified source at issuance. Older rows may lack this metadata. */
  issuer?: ProjectAgentKeyIssuer;
  /** GitHub login of the signer if github auth mode, else undefined. */
  createdBy?: string;
  /** ISO timestamp updated (best-effort) each time the key authenticates. */
  lastUsedAt?: string;
  /** ISO timestamp set by DELETE — revoked keys stay in state for audit. */
  revokedAt?: string;
}

/**
 * A trusted remote CDS instance. Used as the source or target of a data
 * migration without having to copy around hostnames, ports, and mongo auth —
 * the remote CDS exposes its local infra MongoDB via authenticated
 * streaming endpoints (see /api/data-migrations/local-dump / local-restore).
 *
 * Auth = the remote CDS's AI_ACCESS_KEY (same key used by the AI bridge).
 * Transport = HTTPS (the configured preview host terminates TLS), so the stream is
 * encrypted end-to-end without any manual SSH/tunnel setup.
 */
export interface CdsPeer {
  id: string;
  /** Human-readable name, e.g. "生产 CDS" */
  name: string;
  /** Base URL of the remote CDS API, e.g. "https://main.example.com" */
  baseUrl: string;
  /** AI_ACCESS_KEY of the remote CDS (sent as X-AI-Access-Key header) */
  accessKey: string;
  createdAt: string;
  /** Last verified connection timestamp */
  lastVerifiedAt?: string;
  /** Remote infra MongoDB label captured during last verify (for display) */
  remoteLabel?: string;
}

/** SSH tunnel configuration for data migration */
export interface SshTunnelConfig {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  /** Private key path on CDS host, or 'agent' for ssh-agent */
  privateKeyPath?: string;
  /** Password auth (less secure, prefer key-based) */
  password?: string;
  /**
   * Optional: when set, the mongodump/mongorestore command on the remote
   * jump host is wrapped in `docker exec <container> sh -c '...'`. Use this
   * when the remote host only has MongoDB inside a container and the tools
   * aren't on the jump host's PATH. Matches the manual recipe:
   *   ssh root@host "docker exec mongo-container sh -c 'mongodump --archive --gzip'"
   */
  dockerContainer?: string;
}

/** MongoDB connection configuration for data migration */
export interface MongoConnectionConfig {
  /**
   * Connection mode:
   * - 'local'  : the CDS infra MongoDB running on this host
   * - 'remote' : a custom host:port (optional SSH tunnel)
   * - 'cds'    : a registered remote CDS peer (auto-auth via X-AI-Access-Key)
   */
  type: 'local' | 'remote' | 'cds';
  host: string;
  port: number;
  /** Owning CDS project for a local connection. Required to disambiguate multi-project infra. */
  projectId?: string;
  /** Exact InfraService id for a local connection. */
  serviceId?: string;
  /** Database name (empty = all databases) */
  database?: string;
  /** Auth username */
  username?: string;
  /** Auth password */
  password?: string;
  /** Auth source database */
  authDatabase?: string;
  /** SSH tunnel for this connection (only used when type === 'remote') */
  sshTunnel?: SshTunnelConfig;
  /** CDS peer id (only used when type === 'cds') */
  cdsPeerId?: string;
}

/** A data migration task */
export interface DataMigration {
  id: string;
  /** Owning CDS project used to resolve local infrastructure at execution time. */
  projectId?: string;
  /** Display name */
  name: string;
  /** Database type (extensible: 'mongodb', future: 'redis', 'postgres', etc.) */
  dbType: 'mongodb';
  /** Source connection */
  source: MongoConnectionConfig;
  /** Target connection */
  target: MongoConnectionConfig;
  /**
   * Source/target passwords sealed with CDS_SECRET_KEY. Public routes must
   * remove this field; only the execution path may unseal it transiently.
   */
  credentialsEncrypted?: SealedSecret;
  /** Specific collections to migrate (empty/undefined = all collections) */
  collections?: string[];
  /** Migration status */
  status: 'pending' | 'running' | 'completed' | 'failed';
  /** Progress percentage 0-100 */
  progress: number;
  /** Current step description */
  progressMessage?: string;
  /** Error message if failed */
  errorMessage?: string;
  createdAt: string;
  /** Last modification timestamp (set by PUT /:id) */
  updatedAt?: string;
  startedAt?: string;
  finishedAt?: string;
  /** Migration log output */
  log?: string;
}

/** Volume mount for an infrastructure service */
export interface InfraVolume {
  /** Docker named volume name (e.g., 'cds-mongodb-data') or host path for bind mounts */
  name: string;
  /** Mount path inside the container */
  containerPath: string;
  /** Mount type: 'volume' (Docker named volume) or 'bind' (host path) */
  type?: 'volume' | 'bind';
  /** Read-only mount flag */
  readOnly?: boolean;
  storage?: StorageBinding;
}

/** Health check configuration for infrastructure service */
export interface InfraHealthCheck {
  /** Command to run inside the container */
  command: string;
  /** Interval in seconds (default: 10) */
  interval: number;
  /** Number of retries before marking unhealthy */
  retries: number;
}

export type InfraCredentialRotationStage =
  | 'prepared'
  | 'issued'
  | 'deployed'
  | 'verified'
  | 'revoked'
  | 'verified_after_revoke'
  | 'failed';

export interface InfraCredentialRotationEvent {
  stage: InfraCredentialRotationStage | 'recovery_verified' | 'quiescence_verified' | 'quiescence_blocked' | 'rollback_started' | 'rollback_completed' | 'rollback_failed';
  at: string;
  /** 只允许放不含凭据的证据编号、数量与哈希前缀。 */
  evidence?: Record<string, string | number | boolean | null>;
}

/**
 * 项目共享数据服务的凭据轮换台账。
 *
 * 本结构刻意不提供 secret/password/token 字段；运行期凭据仍由 InfraService.env 与
 * 项目环境变量的既有密钥存储承担，轮换台账只保存指纹和可审计元数据。
 */
export interface InfraCredentialRotationRecord {
  id: string;
  idempotencyKey: string;
  projectId: string;
  serviceId: string;
  runtime: 'mongodb' | 'redis';
  stage: InfraCredentialRotationStage;
  previousFingerprint: string;
  nextFingerprint: string;
  consumerIds: string[];
  /** 已实际完成切换的消费者；部分部署失败时用于精确回滚，必须逐分支耐久写入。 */
  deployedConsumerIds?: string[];
  deploymentRevision?: string;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  failureCode?: string;
  rollback?: 'not-required' | 'started' | 'completed' | 'failed';
  events: InfraCredentialRotationEvent[];
}

/**
 * 轮换未完成时的可恢复上下文。payload 只能是 CDS_SECRET_KEY 密封后的 AEAD 密文；
 * API 序列化必须删除整个字段，不能把密文当成可公开的脱敏值。
 */
export interface InfraCredentialRotationVault {
  operationId: string;
  idempotencyKey: string;
  payload: SealedSecret;
  sealedAt: string;
}

/** An infrastructure service managed by CDS (e.g., MongoDB, Redis) */
export interface InfraService {
  /** Unique identifier (e.g., 'mongodb', 'redis'). 2nd+ same-type instance: '<preset>-2'. */
  id: string;
  /**
   * Visibility and ownership scope.
   *
   * project: user/project-owned infrastructure that belongs on project cards
   * system: CDS control-plane infrastructure, such as its own state store
   */
  scope?: 'project' | 'system';
  /**
   * Project this infra service belongs to. PR_B.1 起为必填 —
   * migrateProjectScoping() 启动时只把 project scope 服务补齐到 legacy project。
   */
  projectId: string;
  /** Display name */
  name: string;
  /** Docker image to use */
  dockerImage: string;
  /** Port the service listens on inside the container */
  containerPort: number;
  /** Host port mapped to the container */
  hostPort: number;
  /** Docker container name */
  containerName: string;
  /** Current status */
  status: 'running' | 'stopped' | 'error';
  /** Error message if status is 'error' */
  errorMessage?: string;
  /** Base catalog preset id this instance derives from (e.g. 'postgres' for both 'postgres' and 'postgres-2'). */
  basePresetId?: string;
  /** User-chosen database name for schemaful stores (default "app"). Threaded into env + connection strings. */
  dbName?: string;
  /** Initialization SQL/commands configured at creation; run against the store via the data panel. */
  initSql?: string;
  /** Persistent volumes */
  volumes: InfraVolume[];
  /** Environment variables for the container itself */
  env: Record<string, string>;
  /** Health check configuration */
  healthCheck?: InfraHealthCheck;
  /**
   * 2026-05-28:容器启动命令(yaml `command:`)。docker run 时拼到 image 之后。
   * 历史漏掉这个字段导致 minio/elasticsearch 这类需要子命令的 image 无法启动。
   */
  command?: string | string[];
  /** Docker `--entrypoint` 覆盖,与 image 默认 ENTRYPOINT 不一致时使用 */
  entrypoint?: string | string[];
  /**
   * Docker `--restart` 策略。默认 `on-failure:3`(2026-05-28 起,从旧硬编码
   * `unless-stopped` 改来)。可在 yaml 用 `restart:` 字段覆盖。
   */
  restartPolicy?: string;
  /** When this service was created */
  createdAt: string;
  /** 最近一轮共享凭据轮换的无明文审计台账。 */
  credentialRotation?: InfraCredentialRotationRecord;
  /** 未完成轮换的密封恢复上下文；成功或已完成回滚后立即清除。 */
  credentialRotationVault?: InfraCredentialRotationVault;
}

/** CDS running mode */
export type CdsMode = 'standalone' | 'scheduler' | 'executor';

/** An executor node (remote or local) that runs containers */
export interface ExecutorNode {
  id: string;
  host: string;
  port: number;
  status: 'online' | 'offline' | 'draining';
  /**
   * Node capacity. `maxBranches` is historically named but now represents
   * "max container slots" — a single branch can have 1..N containers
   * (API + admin + DB + ...) so counting branches understates capacity.
   * Formula: `(totalMemGB - 1) * 2`, matching the existing local dashboard.
   */
  capacity: { maxBranches: number; memoryMB: number; cpuCores: number };
  load: { memoryUsedMB: number; cpuPercent: number };
  labels: string[];
  /** Branch IDs deployed on this executor */
  branches: string[];
  /**
   * Total number of running containers across all branches on this executor.
   * Computed from the heartbeat's `branches[id].services` map — each service
   * entry with status=running contributes one container. Undefined for a
   * freshly-registered node that hasn't sent a heartbeat yet.
   */
  runningContainers?: number;
  lastHeartbeat: string;
  registeredAt: string;
  /**
   * Role of this executor in the cluster:
   *   - `embedded`: the master itself, deploys via local standalone path (no HTTP)
   *   - `remote`:   a separately-hosted executor reached via /exec/deploy HTTP API
   * Default: `remote` (backward compatible).
   * See `doc/design.cds.cluster-bootstrap.md` §4.3.
   */
  role?: 'embedded' | 'remote';
}

/**
 * Aggregated capacity of all online executors. Exposed via
 * `GET /api/executors/capacity` so Dashboard and external monitors can see
 * how cluster-wide resources grow as executors join.
 *
 * See `doc/design.cds.cluster-bootstrap.md` §4.3.
 */
export interface ClusterCapacity {
  online: number;
  offline: number;
  total: { maxBranches: number; memoryMB: number; cpuCores: number };
  used: { branches: number; memoryMB: number; cpuPercent: number };
  /** Overall free capacity (0-100), weighted average of mem + cpu + branch slots. */
  freePercent: number;
  nodes: Array<{
    id: string;
    role: 'embedded' | 'remote';
    host: string;
    status: ExecutorNode['status'];
    capacity: ExecutorNode['capacity'];
    load: ExecutorNode['load'];
    branchCount: number;
  }>;
}

/**
 * Janitor (Phase 2) config — worktree TTL cleanup + disk watermark warning.
 * See `doc/design.cds.resilience.md` Phase 2.
 */
export interface JanitorConfig {
  /** Enable the janitor. Default: true. */
  enabled: boolean;
  /** Remove worktrees and local containers not touched in this many days. Default: 7, max: 7. */
  worktreeTTLDays: number;
  /** Emit warning when disk usage exceeds this percent. Default: 80. */
  diskWarnPercent: number;
  /** How often to run the sweep. Default: 3600 (hourly). */
  sweepIntervalSeconds: number;
}

/**
 * Warm-pool scheduler configuration.
 * When `enabled=false`, the scheduler becomes a no-op and CDS behaves exactly
 * like pre-v3.1 (all branches stay running until manually stopped).
 * See `doc/design.cds.resilience.md` for the design rationale.
 */
export interface SchedulerConfig {
  /** Enable warm-pool scheduling. Default: false (backward compatible). */
  enabled: boolean;
  /**
   * Maximum number of HOT branches allowed simultaneously.
   * When exceeded, the LRU non-pinned branch is cooled.
   * 0 = unlimited (scheduler only handles idle TTL).
   */
  maxHotBranches: number;
  /** Idle time (seconds) after which a HOT branch is auto-cooled. Default: 900 (15 min). */
  idleTTLSeconds: number;
  /** Background tick interval (seconds) for idle + capacity checks. Default: 60. */
  tickIntervalSeconds: number;
  /** Branch slugs that are always pinned (in addition to the default branch). */
  pinnedBranches: string[];
}

/** Application configuration */
export interface CdsConfig {
  /** Fixed storage namespace, explicitly configured independently of checkout/host display names. */
  storageInstanceId?: string;
  repoRoot: string;
  /**
   * Base directory that houses every per-project git clone for the
   * multi-repo flow introduced in P4 Part 18 (G1). Each project's
   * repo lives at `${reposBase}/${projectId}`. When undefined (the
   * pre-G1 default), every project falls back to the top-level
   * `repoRoot`, preserving legacy single-repo behavior.
   *
   * Typically wired from `CDS_REPOS_BASE=/repos` in exec_cds.sh and
   * mounted as a persistent host volume so cloned repos survive
   * container rebuilds (self-update). When neither `CDS_REPOS_BASE` nor
   * a stored config value is present, CDS auto-defaults to
   * `${repoRoot}/.cds-repos` so fresh installs work without manual
   * configuration.
   */
  reposBase?: string;
  /** How `reposBase` was resolved: explicit env var, loaded from config file,
   *  or auto-defaulted. Surfaced in `GET /api/config` for UI display. */
  reposBaseSource?: 'env' | 'file' | 'default';
  worktreeBase: string;
  /** Master dashboard port */
  masterPort: number;
  /** Worker proxy port (all traffic) */
  workerPort: number;
  /** Docker network name */
  dockerNetwork: string;
  /** Port range start for branch services */
  portStart: number;
  /** Shared environment variables (reserved, currently empty) */
  sharedEnv: Record<string, string>;
  /** Switch domain for branch switching (e.g., "switch.example.com") */
  switchDomain?: string;
  /** Main domain to redirect to after switching (e.g., "example.com") */
  mainDomain?: string;
  /** Dashboard domain for CDS UI (e.g., "cds.example.com" or "example.com") */
  dashboardDomain?: string;
  /** Root domains handled by nginx. Exact root -> dashboard, any subdomain -> preview. */
  rootDomains?: string[];
  /** Preview domain suffix for subdomain-based preview (e.g., "preview.example.com").
   *  Each branch gets its own subdomain: <slug>.preview.example.com */
  previewDomain?: string;
  /** JWT settings (passed through to branch services) */
  jwt: {
    secret: string;
    issuer: string;
  };
  /** CDS running mode: standalone (default), scheduler, or executor */
  mode: CdsMode;
  /** (executor mode) URL of the scheduler to register with */
  schedulerUrl?: string;
  /** (executor mode) Port for the executor agent API */
  executorPort: number;
  /** Permanent shared token for scheduler ↔ executor authentication (post-bootstrap). */
  executorToken?: string;
  /**
   * One-shot bootstrap token used by a fresh executor to register with the master.
   * Generated by `./exec_cds.sh issue-token` on the master, handed to the new
   * executor via `./exec_cds.sh connect <master> <token>`, and consumed on the
   * first successful `/api/executors/register` call. Default TTL: 15 minutes.
   * See `doc/design.cds.cluster-bootstrap.md` §4.2.
   */
  bootstrapToken?: {
    /** Random hex token value. */
    value: string;
    /** ISO timestamp when this token stops being accepted. */
    expiresAt: string;
  };
  /**
   * (executor mode only) URL of the master node the executor connects to.
   * Distinct from `schedulerUrl`: `masterUrl` is the user-facing external URL
   * written to `.cds.env` by `./exec_cds.sh connect`, while `schedulerUrl` is
   * the internal field consumed by `ExecutorAgent`. We keep both so the
   * env-file format stays intuitive while internal code stays stable.
   */
  masterUrl?: string;
  /**
   * Warm-pool scheduler config (v3.1). Optional; absent or enabled=false keeps
   * legacy behavior where all branches stay running.
   */
  scheduler?: SchedulerConfig;
  /**
   * Janitor config (v3.1 Phase 2). Optional; absent or enabled=false disables
   * TTL cleanup (disk warnings still work if enabled).
   */
  janitor?: JanitorConfig;
  /**
   * GitHub App credentials powering the Railway-style check-run
   * integration. When every field is set, CDS:
   *   1. Accepts webhook events at POST /api/github/webhook
   *   2. Auto-creates+deploys branches for pushes on linked projects
   *   3. Posts "CDS Deploy" check runs back to GitHub so the PR's
   *      Checks panel shows the preview URL + success/failure
   *
   * Partially-set config (e.g. appId without privateKey) leaves the
   * feature dormant — the webhook route returns 503 not_configured
   * and deploys skip check-run creation silently.
   */
  githubApp?: GitHubAppConfig;
  /**
   * 告警通知通道（MAP 站内通知）的凭据。
   *
   * 为什么要能在设置里配，而不是只读 `.cds.env`：MapNotifier 读的是 CDS **守护进程
   * 自己的** process.env，那份只能从宿主上的 `.cds.env` 来。于是「把铃接上」变成
   * 一件必须登主机的事——而这条链最常见的失败恰恰就是**根本没人去接**。
   * 参照同一份设置里早已存在的 githubApp.privateKey：私钥进 CDS 设置是既有姿势，
   * 不是新开的安全口子。
   *
   * 解析顺序：设置里配了就用设置，没配才回落 env。四项缺任何一项都算没配，
   * 那时铃是哑的，面板上必须直说。
   */
  alarmNotify?: StoredAlarmNotifyConfig;
  /**
   * 通知通道表（2026-09-15）。「哪些出问题通知谁」的落点。
   *
   * 与上面那条 alarmNotify 的关系：alarmNotify 是单一的 MAP 站内通知通道，先于
   * 本表存在；本表是多通道（Bark / Webhook / MAP），一条事件可以同时进几条。
   * 两者并存而不是替换——存量那条还在工作，删掉它等于让已经接好的铃在升级那天哑掉。
   * 判定与协议分别在 services/alarm-route.ts 与 services/alarm-dispatch.ts。
   */
  alarmIdentity?: import('./services/alarm-identity.js').AlarmIdentitySettings;
  alarmChannels?: import('./services/alarm-route.js').AlarmChannelConfig[];
  /**
   * Public base URL of this CDS install (e.g. "https://cds.example.com").
   * Used as the `details_url` in GitHub check runs and for the
   * GitHub App install-callback redirect. Falls back to the
   * CDS_PUBLIC_BASE_URL env var consumed by auth.ts.
   */
  publicBaseUrl?: string;
}

/**
 * GitHub App credentials. `appId` + `privateKey` together mint
 * installation access tokens (RS256 JWT → POST /app/installations/
 * {id}/access_tokens), which write check runs. `webhookSecret` is
 * the HMAC-SHA256 secret configured in the App settings and used to
 * verify X-Hub-Signature-256 on every incoming webhook.
 *
 * `appSlug` is the lowercase App slug (e.g. "cds-deploy") used only
 * for rendering the install URL on the Settings page. Optional
 * because GitHub doesn't require it for any API call — it's UI sugar.
 */
export interface GitHubAppConfig {
  /** Numeric App ID from https://github.com/settings/apps/<slug>. */
  appId: string;
  /** RSA private key in PEM format (BEGIN RSA PRIVATE KEY …). */
  privateKey: string;
  /** Webhook signing secret configured in the App settings. */
  webhookSecret: string;
  /** Lowercase App slug, used only for `https://github.com/apps/<slug>/installations/new` links. */
  appSlug?: string;
}

/**
 * 告警通知通道凭据。与 MAP 的 StableSmokeAuthentication 对齐：
 * MAP 侧只存公钥，私钥只留在 CDS、从不过网络。
 */
export interface AlarmNotifyConfig {
  /** 完整端点，例如 https://map.example.com/api/dashboard/notifications/events */
  endpoint: string;
  keyId: string;
  /** 必须与 MAP 配置里该 keyId 条目的 Username 一致——它进签名载荷。 */
  username: string;
  targetUsername?: string;
  /** PKCS#8 私钥 PEM。**只写不读**：任何读接口都不许把它回显出去。 */
  privateKey: string;
}

/** 持久化形状；已有明文只读兼容，新写入必须密封。 */
export type StoredAlarmNotifyConfig = Omit<AlarmNotifyConfig, 'privateKey'> & { privateKey: string | SealedSecret };

/** Shell execution result */
export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Merge stdout + stderr */
export function combinedOutput(result: { stdout: string; stderr: string }): string {
  return [result.stdout, result.stderr].filter(Boolean).join('\n');
}

export interface ExecAssignment {
  jobId: number;
  factoryGeneration: number | null;
  factoryPid: number | null;
  actorPid: number | null;
  lane: 'observation' | 'operation';
}

export interface ExecOptions {
  /** 明确标记只读观测；生产主装配将普通操作与观测分配到独立进程池。 */
  executionLane?: 'observation' | 'operation';
  /** 排队取消不会启动进程；执行中的取消等待所属进程组收尾。 */
  signal?: AbortSignal;
  /** 独立执行槽就绪后在控制面重新检查资格；抛错保留原异常且不启动命令，不经IPC传输此函数。 */
  beforeStart?: () => void;
  /** Qualified private executor assignment; callback remains in the control process. Unknown identities stay null. */
  onAssigned?: (assignment: ExecAssignment) => void;
  /**
   * temporary-cleanup：仅用于已确认创建且按本次调用独立命名的临时容器回收，占用保留清理槽。
   * deployment-check：部署、换版与回收过程中的只读核对，查不到会影响结论，优先出队并可用保留槽。
   */
  executionPurpose?: 'temporary-cleanup' | 'deployment-check';
  cwd?: string;
  /** timeout=0仅用于关闭全文捕获且提供AbortSignal和消费回调的持续流；其他调用使用有限预算。 */
  timeout?: number;
  /** 独立执行可关闭完整输出捕获；回调消费确认后才继续发送，默认仍保留有限全文捕获。 */
  captureOutput?: boolean;
  onData?: (chunk: string, channel?: 'stdout' | 'stderr') => void;
  /** 环境变量覆盖。提供时与 process.env 合并(本字段后写覆盖)。
   *  2026-05-06 起 self-update / web build 不再下发 NODE_OPTIONS 上限,V8 自适应主机 RAM。 */
  env?: Record<string, string>;
  /**
   * 写进子进程 stdin 的内容，写完即关闭。
   *
   * 存在的理由只有一个：**把密钥送进容器又不让它出现在宿主命令行上**。
   * `docker exec -e PW=... ` 和 `sh -c '...密码...'` 都会把明文摆进 argv，
   * 同机任何人 `ps` 一眼就能看到。改走 `docker exec -i c sh -s` + 本字段，
   * 脚本连同密钥都从 stdin 进去，argv 里只剩 `sh -s`。
   *
   * 只在显式提供时才碰 stdin：不提供就保持原样（否则会改掉所有既有调用方的行为）。
   */
  stdin?: string;
}

export interface IShellExecutor {
  /** 保证在归属操作进程实际派发前复核，且等待所属进程清理；普通shell不能冒充。 */
  execOwnedOperation?(command: string, options: ExecOptions & { beforeStart: () => void }): Promise<ExecResult>;
  exec(command: string, options?: ExecOptions): Promise<ExecResult>;
  /** 非紧急纯读取：已有隔离操作池承接，不占健康池或保留清理槽；缺能力时调用方保持未知。 */
  execBackgroundObservation?(command: string, options?: ExecOptions): Promise<ExecResult>;
}

export interface IndexPlanSummary {
  branchId: string;
  projectId: string;
  branch: string;
  dbName: string;
  checkedAt: string;
  missing: number;
  ready: number;
  blocked: number;
  catalogSha: string;
}
