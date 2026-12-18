import {assertConfigOnlyInfraStorage} from '../services/fresh-catalog-storage-plan.js';
import { projectResourceNamespace } from '../services/preview-slug.js';
/**
 * Pending imports — Agent-submitted CDS compose YAML awaiting operator approval.
 *
 * Workflow:
 *   1. An external agent (Claude Code running cds-project-scan, etc.) scans
 *      a user project and emits a cds-compose.yaml tailored to a specific
 *      CDS project. Instead of making the user copy-paste, the agent POSTs
 *      it to POST /api/projects/:id/pending-import with its own AI access
 *      key.
 *   2. CDS parses the YAML just enough to compute a summary
 *      (addedProfiles / addedInfra / addedEnvKeys), stores the raw YAML,
 *      and returns an importId. The dashboard polls GET /api/pending-imports
 *      and flashes a badge when `status === 'pending'` items exist.
 *   3. The operator reviews the diff in a drawer and hits Approve or Reject.
 *      Approve runs the full apply pipeline (build profiles + env vars +
 *      infra services) scoped to the target project. Reject just marks the
 *      item rejected with an optional reason.
 *   4. Decided items (approved/rejected) stick around 24h as an audit trail,
 *      then prunePendingImports() drops them on the next list call.
 *
 * Auth: every route in this file requires a CDS session (cookie) or AI
 * access key (X-AI-Access-Key), enforced by the global auth middleware
 * in server.ts — same rules as every other /api/* route.
 *
 * All apply side-effects are scoped to the target projectId. Profile id
 * uniqueness is still global (state.buildProfiles is a flat list), so
 * profiles imported via this path get suffixed with the project slug the
 * same way /quickstart does.
 */

import { Router } from 'express';
import yaml from 'js-yaml';
import { normalizeProjectProfileDependencies } from '../services/project-profile-dependencies.js';
import { randomBytes } from 'node:crypto';
import type { StateService } from '../services/state.js';
import type { BuildProfile, InfraService, PendingImport } from '../types.js';
import { parseCdsCompose } from '../services/compose-parser.js';
import { lintComposeYaml } from '../services/topology-lint.js';
import { cdsEventsBus } from '../services/cds-events-bus.js';
import { findInfraCmdViolations } from '../config/infra-cmd-whitelist.js';
import { sanitizeDockerRestartPolicy } from '../config/docker-restart-policy.js';
import { planImportedEnvSeedWrites } from '../services/config-authority.js';

export interface PendingImportRouterDeps {
  stateService: StateService;
}

/** Audit-trail retention: decided imports disappear from list after 24h. */
// Keep approved/rejected imports around for a week so the operator
// can look back at recent Agent activity when diagnosing something
// that changed mid-week. Pending entries never get pruned here —
// they sit until explicitly approved or rejected.
const AUDIT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Max size of a single composeYaml submission (prevents state bloat). */
const MAX_YAML_BYTES = 256 * 1024;

function newId(): string {
  return randomBytes(6).toString('hex');
}

/**
 * Summarise a parsed compose so the dashboard can render
 * "+3 profiles, +2 infra, +5 env" without re-parsing.
 */
function summariseCompose(
  stateService: StateService,
  projectId: string,
  composeYaml: string,
): { summary: PendingImport['summary']; parseError?: string } {
  let parsed: ReturnType<typeof parseCdsCompose>;
  try {
    parsed = parseCdsCompose(composeYaml);
  } catch (err) {
    return {
      summary: { addedProfiles: [], addedInfra: [], addedEnvKeys: [] },
      parseError: `YAML 解析失败: ${(err as Error).message}`,
    };
  }
  if (!parsed) {
    return {
      summary: { addedProfiles: [], addedInfra: [], addedEnvKeys: [] },
      parseError: '无法解析 YAML：需是标准 CDS Compose 格式（含 services 定义）',
    };
  }
  const existingProfileIds = new Set(
    stateService.getBuildProfilesForProject(projectId).map((p) => p.id),
  );
  const existingInfraIds = new Set(
    stateService.getInfraServicesForProject(projectId).map((s) => s.id),
  );
  // Project-scoped diff includes both missing keys and explicit provider-contract
  // migrations, so the approval drawer shows the existing value that will change.
  const existingEnv = stateService.getCustomEnv(projectId);

  // Phase 8 — env metadata 分类预览,UI 弹窗用
  // requiredKeys 给"用户必填"区块,autoKeys/derivedKeys 给"CDS 自动"区块
  const envMeta = parsed.envMeta || {};
  const requiredEnvKeys: string[] = [];
  const autoEnvKeys: string[] = [];
  const infraDerivedEnvKeys: string[] = [];
  for (const [key, meta] of Object.entries(envMeta)) {
    if (meta.kind === 'required') requiredEnvKeys.push(key);
    else if (meta.kind === 'infra-derived') infraDerivedEnvKeys.push(key);
    else autoEnvKeys.push(key);
  }

  return {
    summary: {
      addedProfiles: parsed.buildProfiles
        .map((p) => p.id)
        .filter((id) => !existingProfileIds.has(id)),
      addedInfra: parsed.infraServices
        .map((s) => s.id)
        .filter((id) => !existingInfraIds.has(id)),
      addedEnvKeys: planImportedEnvSeedWrites(
        parsed.envVars || {},
        existingEnv,
      ).map((write) => write.key),
      // Phase 8 — env 三色分类
      requiredEnvKeys,
      autoEnvKeys,
      infraDerivedEnvKeys,
      envMeta,
    },
  };
}

export function createPendingImportRouter(deps: PendingImportRouterDeps): Router {
  const router = Router();
  const { stateService } = deps;

  // POST /api/projects/:id/pending-import
  // Body: { agentName, purpose, composeYaml }
  router.post('/projects/:id/pending-import', (req, res) => {
    const project = stateService.getProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'project_not_found', message: `项目 '${req.params.id}' 不存在` });
      return;
    }

    const body = (req.body || {}) as Partial<{
      agentName: string;
      purpose: string;
      composeYaml: string;
    }>;
    const agentName = (body.agentName || '').trim();
    const purpose = (body.purpose || '').trim();
    const composeYaml = typeof body.composeYaml === 'string' ? body.composeYaml : '';

    if (!agentName) {
      res.status(400).json({ error: 'validation', field: 'agentName', message: 'agentName 不能为空' });
      return;
    }
    if (!composeYaml.trim()) {
      res.status(400).json({ error: 'validation', field: 'composeYaml', message: 'composeYaml 不能为空' });
      return;
    }
    if (composeYaml.length > MAX_YAML_BYTES) {
      res.status(413).json({
        error: 'too_large',
        message: `composeYaml 超出 ${MAX_YAML_BYTES} 字节限制`,
      });
      return;
    }

    // Reject submissions to projects whose clone isn't ready — an import
    // against half-cloned state would either fail on apply or apply to
    // the wrong repoPath.
    if (project.cloneStatus && project.cloneStatus !== 'ready') {
      res.status(409).json({
        error: 'project_not_ready',
        cloneStatus: project.cloneStatus,
        message: `项目克隆状态为 '${project.cloneStatus}'，请等就绪后再提交配置`,
      });
      return;
    }

    const { summary, parseError } = summariseCompose(
      stateService,
      project.id,
      composeYaml,
    );
    if (parseError) {
      res.status(400).json({
        error: 'parse_failed',
        field: 'composeYaml',
        message: parseError,
      });
      return;
    }

    // Reject profiles missing a command. Without a command the deploy
    // path crashes with "缺少 command 字段" as it did during the first
    // self-test — we'd rather fail at submit time with a clear pointer
    // than let the operator approve a broken config.
    //
    // Dockerfile-based services (where the image's CMD/ENTRYPOINT is
    // enough) are a real use case but parseCdsCompose today always
    // populates `command` when present; an unset command means the
    // YAML actually lacked it.
    try {
      const check = parseCdsCompose(composeYaml);
      if (check) {
        const bad = check.buildProfiles
          // 预构建镜像站点（cds.prebuilt-image，如 llmgw/web 纯 nginx 前端）没有 command 是合法的：
          // 部署路径对 prebuiltImage 走 usePrebuiltEntrypoint（用镜像自带 ENTRYPOINT/CMD 启动，见
          // container.ts），不需要也不应该注入 command（注入会绕过 nginx 的 docker-entrypoint 初始化）。
          // 故只对「非预构建」profile 强制 command。
          .filter((p) => (!p.command || !String(p.command).trim()) && p.prebuiltImage !== true)
          .map((p) => p.id);
        if (bad.length > 0) {
          res.status(400).json({
            error: 'invalid_profile',
            field: 'composeYaml',
            message: `以下构建配置缺少 command 字段: ${bad.join(', ')}。请在 YAML 的每个 app service 下补上 command: 行。`,
          });
          return;
        }

        // 2026-05-28:infra 容器 cmd 白名单校验。已知某些 image 必须显式
        // 带子命令(minio 必须 `server /data` / elasticsearch 类似),否则
        // 容器启动后立即 exit 0 引发 unless-stopped 无限重启。
        // 历史灾难:openvisual 的 minio cmd 缺失导致 288 次重启拖垮 host。
        // 白名单走 config/infra-cmd-whitelist.ts 的 SSOT(与 project-infra-resync 共用,
        // 2026-05-29 Cursor Bugbot:此前两处各抄一份有漂移风险)。
        const badInfra = findInfraCmdViolations(check.infraServices);
        if (badInfra.length > 0) {
          const hint = badInfra
            .map((v) => `${v.id} (${v.dockerImage}) → ${v.example}`)
            .join('; ');
          res.status(400).json({
            error: 'invalid_infra_cmd',
            field: 'composeYaml',
            message:
              `以下 infra 服务的 image 必须在 yaml 里显式声明 command,否则容器启动后会立即退出导致无限重启:\n` +
              hint,
          });
          return;
        }
      }
    } catch { /* parser already succeeded once above */ }

    // 拓扑体检（plan.cds.service-relations 第一批）：提交时算好挂在记录上，审批页直接展示；
    // error 级在审批时阻断（见 approve），提交本身不拒，让 Agent 能看到完整发现清单再改。
    const lint = lintComposeYaml(composeYaml);
    const item: PendingImport = {
      id: newId(),
      projectId: project.id,
      agentName: agentName.slice(0, 200),
      purpose: purpose.slice(0, 500),
      composeYaml,
      summary,
      submittedAt: new Date().toISOString(),
      status: 'pending',
      ...(lint ? { lint } : {}),
    };
    stateService.addPendingImport(item);

    // 2026-05-28:广播事件,前端全局徽章/抽屉实时弹起,无需用户主动开 URL
    try {
      const all = stateService.getPendingImports();
      const pendingCount = all.filter((i) => i.status === 'pending').length;
      // Cursor Bugbot(PR #684, Low):created 事件顺带把 pendingCount 带上,消费方
      // 收到 created 即可直接更新角标数,不必等紧随其后的 count 事件(自包含)。
      cdsEventsBus.publish('pending-import.created', {
        importId: item.id,
        projectId: item.projectId,
        agentName: item.agentName,
        purpose: item.purpose,
        summary: item.summary,
        submittedAt: item.submittedAt,
        pendingCount,
      });
      cdsEventsBus.publish('pending-import.count', { pendingCount });
    } catch { /* event publish 失败不影响主流程 */ }

    res.status(201).json({
      importId: item.id,
      approveUrl: `/project-list?pendingImport=${item.id}`,
      summary,
    });
  });

  // GET /api/pending-imports — list all (pending first, then recent decided).
  // 2026-05-28: 永不 5xx — 失败时返 200 + degraded(对齐自检接口降级契约)
  router.get('/pending-imports', (_req, res) => {
    try {
      stateService.prunePendingImports(AUDIT_RETENTION_MS);
      const all = stateService.getPendingImports();
      // Pending first, then most recent decided.
      const sorted = [...all].sort((a, b) => {
        if (a.status === 'pending' && b.status !== 'pending') return -1;
        if (a.status !== 'pending' && b.status === 'pending') return 1;
        return b.submittedAt.localeCompare(a.submittedAt);
      });
      // Don't leak raw YAML in the list view — the dashboard fetches it
      // lazily via GET /pending-imports/:id when the drawer opens.
      const stripped = sorted.map(({ composeYaml: _yaml, ...rest }) => rest);
      res.json({
        ok: true,
        degraded: false,
        imports: stripped,
        pendingCount: sorted.filter((p) => p.status === 'pending').length,
      });
    } catch (err) {
      res.json({
        ok: false,
        degraded: true,
        reason: 'state_load_failed',
        message: (err as Error).message.slice(0, 500),
        data: null,
        lastKnownGood: {},
        imports: [],
        pendingCount: 0,
      });
    }
  });

  // GET /api/pending-imports/:id — full record including raw YAML.
  router.get('/pending-imports/:id', (req, res) => {
    const item = stateService.getPendingImport(req.params.id);
    if (!item) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json({ import: item });
  });

  // POST /api/pending-imports/:id/approve — parse + apply the YAML to the
  // target project, then mark approved.
  router.post('/pending-imports/:id/approve', (req, res) => {
    const item = stateService.getPendingImport(req.params.id);
    if (!item) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (item.status !== 'pending') {
      res.status(409).json({ error: 'already_decided', status: item.status });
      return;
    }
    const project = stateService.getProject(item.projectId);
    if (!project) {
      res.status(410).json({
        error: 'project_gone',
        message: `目标项目 '${item.projectId}' 已被删除，无法应用`,
      });
      return;
    }

    // Partial profile imports must retain the complete project source. Opt in
    // explicitly and compare the source version before any state mutation.
    let composeSource = item.composeYaml;
    if (req.body?.mergeSource === true) {
      if (!project.composeYaml || req.body.expectedComposeVersion !== (project.composeVersion ?? 0)) {
        res.status(409).json({ error: 'compose_source_version_conflict', message: '项目完整配置已变化或尚未保存，请重新读取后审查导入' });
        return;
      }
      try {
        const base = yaml.load(project.composeYaml) as Record<string, any>;
        const patch = yaml.load(item.composeYaml) as Record<string, any>;
        if (!base?.services || !patch?.services
            || Object.keys(patch).some(key => !['services', 'x-cds-deploy-modes'].includes(key))
            || Object.keys(patch.services).some(key => !Object.hasOwn(base.services, key))
            || Object.keys(patch['x-cds-deploy-modes'] || {}).some(key => !Object.hasOwn(patch.services, key))) {
          throw new Error('部分导入只允许更新完整配置中已有服务及其部署模式');
        }
        const modes = { ...base['x-cds-deploy-modes'] };
        for (const [key, value] of Object.entries(patch['x-cds-deploy-modes'] || {})) {
          modes[key] = { ...modes[key], ...(value as object) };
        }
        composeSource = yaml.dump({ ...base, services: { ...base.services, ...patch.services },
          'x-cds-deploy-modes': modes }, { lineWidth: -1, noRefs: true });
        const mergedLint = lintComposeYaml(composeSource);
        if (!parseCdsCompose(composeSource) || (mergedLint && mergedLint.summary.errors > 0)) {
          throw new Error('合并后的完整配置未通过解析或拓扑校验');
        }
      } catch {
        res.status(409).json({ error: 'compose_source_merge_refused', message: '部分配置无法安全合并，请仅提交已有服务及其部署模式，并检查完整配置拓扑' });
        return;
      }
    }

    // 体检 error 级阻断导入（已拍板：前缀冲突、探活前缀没有合法场景）。操作员可显式 force 放行。
    const lint = lintComposeYaml(item.composeYaml);
    const force = (req.body as { force?: boolean } | undefined)?.force === true;
    if (lint && lint.summary.errors > 0 && !force) {
      res.status(409).json({
        error: 'topology_lint_blocked',
        message: `拓扑体检有 ${lint.summary.errors} 个错误级问题，先按修法改 compose 再导入；确认要放行可带 force: true`,
        lint,
      });
      return;
    }
    const parsed = parseCdsCompose(item.composeYaml);
    if (!parsed) {
      res.status(400).json({
        error: 'parse_failed',
        message: 'YAML 在提交时解析成功但批准时失败（可能格式破损）',
      });
      return;
    }

    // Apply build profiles. Non-legacy projects auto-suffix the id with
    // the project slug so two projects can share "api" and "admin"
    // without colliding. This matches the /quickstart convention.
    const idSuffix = project.legacyFlag ? '' : `-${projectResourceNamespace(project)}`;
    // depends_on / cds.calls 写的是 compose 服务名；id 加了项目后缀后由同一个助手对齐（与克隆导入、
    // Quickstart 同一份规则），否则 `web` 调 `api` 会落成 `web-foo` 调不存在的 `api`，边被丢、服务被判游离。
    const approvedIds = new Set(parsed.buildProfiles.map(profile => `${profile.id}${idSuffix}`));
    const profileSource = req.body?.mergeSource === true ? parseCdsCompose(composeSource)! : parsed;
    const scopedProfiles: BuildProfile[] = normalizeProjectProfileDependencies(
      (profileSource.buildProfiles as BuildProfile[]).map((profile) => ({ ...profile, id: `${profile.id}${idSuffix}`, projectId: project.id })),
      idSuffix,
    ).filter(profile => approvedIds.has(profile.id));
    try {assertConfigOnlyInfraStorage(parsed.infraServices,new Set(stateService.getInfraServicesForProject(project.id).map(s=>s.id)));}
    catch(error){res.status(409).json({error:'storage-provision-new-only-required',message:(error as Error).message});return;}
    try { stateService.assertBuildProfileBatchStorageAllowed(scopedProfiles); }
    catch (error) { res.status(409).json({error:'storage_retained_profile_mutation_refused',message:(error as Error).message}); return; }
    const appliedProfiles: string[] = [];
    for (const scoped of scopedProfiles) {
      const existing = stateService.getBuildProfile(scoped.id);
      if (existing) {
        stateService.updateBuildProfile(scoped.id, scoped);
      } else {
        stateService.addBuildProfile(scoped);
      }
      appliedProfiles.push(scoped.id);
    }

    // 已批准的导入允许 provider 合同键迁移已有值；密钥与运行时参数仍保护
    // 操作员现值。统一使用配置权威 SSOT，避免 provider 与 expected-provider
    // 一新一旧形成必然失败的环境合同。
    const existingEnv = stateService.getCustomEnv(project.id);
    const appliedEnvKeys: string[] = [];
    for (const write of planImportedEnvSeedWrites(parsed.envVars || {}, existingEnv)) {
      stateService.setCustomEnvVar(write.key, write.value, project.id);
      appliedEnvKeys.push(write.key);
    }

    // Phase 8 — env metadata + defaultEnv 同步落库(同上 projects.ts /clone 路径逻辑)
    if (parsed.envMeta && Object.keys(parsed.envMeta).length > 0) {
      stateService.setEnvMeta(project.id, parsed.envMeta);
      // 导入即补齐内部密钥，面板上立刻能看到「已由 CDS 生成」，不必等第一次部署。
      stateService.ensureGeneratedEnvKeys(project.id);
    }
    if (Object.keys(parsed.envVars || {}).length > 0) {
      stateService.setDefaultEnv(project.id, parsed.envVars || {});
    }

    // Apply infra services (skip existing by id-within-project).
    const existingInfraForProject = new Set(
      stateService.getInfraServicesForProject(project.id).map((s) => s.id),
    );
    const appliedInfra: string[] = [];
    for (const def of parsed.infraServices) {
      if (!def.id || !def.dockerImage || !def.containerPort) continue;
      if (existingInfraForProject.has(def.id)) continue;
      // Container name must be globally unique in Docker. Mirror the
      // legacyFlag-based scoping used by the manual create path
      // (branches.ts:4300-4302) so two projects can each own e.g.
      // "mongodb" without colliding on `cds-infra-mongodb`.
      const containerName = project.legacyFlag
        ? `cds-infra-${def.id}`
        : `cds-infra-${projectResourceNamespace(project).slice(0, 12)}-${def.id}`;
      const service: InfraService = {
        id: def.id,
        projectId: project.id,
        name: def.name || def.id,
        dockerImage: def.dockerImage,
        containerPort: def.containerPort,
        hostPort: stateService.allocatePort(10000),
        containerName,
        status: 'stopped',
        volumes: def.volumes || [],
        env: def.env || {},
        healthCheck: def.healthCheck,
        // 2026-05-28:命令/入口透传(修 minio 灾难)
        ...(def.command !== undefined ? { command: def.command } : {}),
        ...(def.entrypoint !== undefined ? { entrypoint: def.entrypoint } : {}),
        // Cursor Bugbot(PR #684):parseCdsCompose 已从 yaml restart: 提取 restartPolicy,
        // 但 approve 路径原来只透传 command/entrypoint,丢了 restartPolicy → 用户写
        // restart: always 也会回落 on-failure:3。在存储边界 sanitize 后落库(纵深防御)。
        ...(def.restartPolicy !== undefined ? { restartPolicy: sanitizeDockerRestartPolicy(def.restartPolicy) } : {}),
        createdAt: new Date().toISOString(),
      };
      stateService.addInfraService(service);
      appliedInfra.push(service.id);
    }

    // 把批准的 yaml 落为项目的虚拟 cds-compose.yml（配置 SSOT）。过去这份
    // 原始 yaml 在解析成 profile/infra 后被丢弃，导致后续无从读改一份权威
    // 配置、也无从检测漂移。现在 approve 即固化。
    const composeVersion = stateService.setProjectCompose(
      project.id,
      composeSource,
      'import-approved',
    );

    stateService.updatePendingImport(item.id, {
      status: 'approved',
      decidedAt: new Date().toISOString(),
    });
    // 批准还更新了全局构建配置、基础设施及项目的 compose 与环境，覆盖这两处即可。
    stateService.save([{ kind: 'global' }, { kind: 'projects', id: project.id }]);

    try {
      cdsEventsBus.publish('pending-import.decided', {
        importId: item.id,
        projectId: item.projectId,
        decision: 'approved',
        appliedProfiles,
        appliedInfra,
        appliedEnvKeys,
      });
      // 配置变更事件（E5 地基）：虚拟 compose 写入即广播，面板 SSE / 未来
      // 的 agent 订阅流据此感知「配置已更新到 vN」。
      cdsEventsBus.publish('project.config.changed', {
        projectId: item.projectId,
        composeVersion,
        source: 'import-approved',
      });
      const pendingCount = stateService.getPendingImports().filter((i) => i.status === 'pending').length;
      cdsEventsBus.publish('pending-import.count', { pendingCount });
    } catch { /* ignore */ }

    res.json({
      applied: true,
      composeVersion,
      appliedProfiles,
      appliedInfra,
      appliedEnvKeys,
    });
  });

  // POST /api/pending-imports/:id/reject
  router.post('/pending-imports/:id/reject', (req, res) => {
    const item = stateService.getPendingImport(req.params.id);
    if (!item) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (item.status !== 'pending') {
      res.status(409).json({ error: 'already_decided', status: item.status });
      return;
    }
    const body = (req.body || {}) as { reason?: string };
    const rejectReason = typeof body.reason === 'string' ? body.reason.slice(0, 500) : undefined;
    stateService.updatePendingImport(item.id, {
      status: 'rejected',
      rejectReason,
      decidedAt: new Date().toISOString(),
    });

    try {
      cdsEventsBus.publish('pending-import.decided', {
        importId: item.id,
        projectId: item.projectId,
        decision: 'rejected',
        rejectReason,
      });
      const pendingCount = stateService.getPendingImports().filter((i) => i.status === 'pending').length;
      cdsEventsBus.publish('pending-import.count', { pendingCount });
    } catch { /* ignore */ }

    res.json({ rejected: true });
  });

  return router;
}
