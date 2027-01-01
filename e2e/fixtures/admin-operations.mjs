// 浏览器内隔离写入：不执行真实发布，不改真实模型配置。
import { resolveFixture } from "../../cds/scripts/fixtures/mobile-layout-fixtures.mjs";
import { createHash } from "node:crypto";

/** Give native video decoding the verified CDN bytes with a warm cache. */
export async function installEntryMediaFixture(page, url, asset) {
  const response = await page.request.get(url, { timeout: 15000 });
  if (!response.ok()) throw new Error(`Short entry CDN returned ${response.status()}`);
  const body = await response.body();
  if (body.length !== asset.bytes || createHash('sha256').update(body).digest('hex') !== asset.sha256) {
    throw new Error('Short entry CDN bytes do not match the manifest');
  }
  await page.route(url, async route => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '');
    if (!range) return route.fulfill({ status: 200, contentType: 'video/mp4', body });
    const start = Number(range[1]);
    const end = Math.min(range[2] ? Number(range[2]) : body.length - 1, body.length - 1);
    return route.fulfill({
      status: 206,
      contentType: 'video/mp4',
      headers: { 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${body.length}` },
      body: body.subarray(start, end + 1),
    });
  });
}

export const targetName = "隔离验收环境-" + "long-target-".repeat(8);
const sha = "a".repeat(40);
export const target = {
  id: "compat-target",
  projectId: "fixture-project",
  name: targetName,
  type: "site",
  isEnabled: true,
  environment: "production",
  isCanonical: true,
  strategy: {
    mode: "project-script",
    command: "printf " + "long-command".repeat(100),
  },
};
export const logs = Array.from({ length: 150 }, (_, i) => ({
  seq: i + 1,
  at: "2026-11-12T00:00:00Z",
  level: i === 149 ? "error" : "info",
  message:
    i === 149
      ? "COMPAT_LOG_END"
      : `日志 ${i} ${i === 0 ? "unbroken-log-".repeat(180) : "正常日志"}`,
}));
export const run = {
  releaseId: "compat-run",
  projectId: target.projectId,
  branchId: "compat-branch",
  commitSha: sha,
  targetId: target.id,
  status: "failed",
  startedAt: "2026-11-12T00:00:00Z",
  finishedAt: "2026-11-12T00:01:00Z",
  artifact: { type: "branch", commitSha: sha },
  logs,
};
export const logical = {
  id: "compat-model",
  name: "验收模型",
  publicId: "compat-model",
  identityKind: "stable",
  modelType: "chat",
  capabilities: ["tools", "streaming"],
  enabled: true,
  routingStrategy: "priority",
  defaultForAppCallerCodes: [],
  allowedAppCallerCodes: [],
  offerings: [],
  displayOrder: 1,
};
/** 从发布中心首页打开「规则与配置」的「全部环境」；窄屏时入口收在「更多操作」里。 */
export async function openReleaseSettings(page) {
  await page.locator("[data-hub-ready]").waitFor();
  const entry = page.locator('[data-action="open-advanced"]').filter({ visible: true });
  if (!(await entry.isVisible())) await page.getByRole("button", { name: "更多操作", exact: true }).click();
  await entry.click();
  await page.waitForURL(/\/release-center\/advanced\?/);
  await page.getByRole("button", { name: /^全部环境/ }).click();
}
export async function installOperationsFixtures(page, { quickstart = false } = {}) {
  const writes = [];
  let model = structuredClone(logical);
  let error = false;
  let preflightPass = false;
  let latestRun = run;
  const releaseRuns = new Map([[run.releaseId, run]]);
  let releaseTargets = [structuredClone(target)];
  await page.route("**/*", async (route) => {
    const req = route.request(),
      path = new URL(req.url()).pathname;
    const reply = (data) => route.fulfill({ json: data });
    // 本地验收服务器持有长连接。专测断线重连的用例仍由后注册的路由主动结束响应。
    if (req.method() === "GET" && path === "/api/cds-events" && new URL(req.url()).origin === "http://127.0.0.1:5273")
      return route.continue();
    if (req.resourceType() === "eventsource")
      return route.fulfill({
        contentType: "text/event-stream",
        // WebKit 在跨应用导航取消重连时仍校验模拟 SSE 的 CORS，明确响应所属请求源。
        headers: {
          "access-control-allow-origin": req.headers().origin || new URL(req.url()).origin,
          "access-control-allow-credentials": "true",
        },
        body: ": fixture\n\n",
      });
    if (path.startsWith("/api/")) {
      if (req.method() !== "GET")
        writes.push({ path, method: req.method(), body: req.postDataJSON() });
      if (path === "/api/releases/center")
        return reply({
          rows: [
            {
              target,
              currentVersion: "old",
              currentCommit:
                latestRun.status === "success" ? sha : "b".repeat(40),
              healthStatus: "failed",
              canRollback: false,
              latestRun,
            },
          ],
          runs: [latestRun],
          plans: [],
        });
      // 发布中心首页：环境与旧接口是同一个目标，名称与项目一致。
      if (path === "/api/releases/hub" && req.method() === "GET") {
        const hub = resolveFixture(path);
        return reply({
          ...hub,
          project: { ...hub.project, id: new URL(req.url()).searchParams.get("project") || target.projectId },
          environments: hub.environments.map((env) => ({ ...env, id: target.id, name: targetName })),
          versions: hub.versions.map((version) => ({ ...version, envIds: [target.id] })),
        });
      }
      if (path === "/api/releases/targets") {
        if (req.method() === "POST") {
          const body = req.postDataJSON();
          if (body.projectId !== target.projectId) return route.fulfill({ status: 403, json: { error: "项目不一致" } });
          const registered = { ...body, id: body.id || "compat-new-environment", type: "ssh", isEnabled: true, lifecycle: "active", ssh: { healthcheckUrl: body.healthcheckUrl } };
          releaseTargets.push(registered);
          return route.fulfill({ status: 201, json: { target: registered } });
        }
        return reply({ targets: releaseTargets, archivedTargets: [], remoteHosts: [] });
      }
      if (path === "/api/branches")
        return reply({
          branches: [
            {
              id: "compat-branch",
              projectId: target.projectId,
              branch: "compat-branch",
              commitSha: sha,
              status: "running",
              previewUrl: "https://example.test",
            },
          ],
        });
      if (path.endsWith("/preflight"))
        return reply({
          ok: preflightPass,
          preflightId: "compat-preflight",
          artifact: { commitSha: sha },
          checks: preflightPass
            ? []
            : [
                {
                  id: "compat",
                  label: "隔离预检失败",
                  status: "fail",
                  blocking: true,
                  message: "错误说明 " + "diagnostic-".repeat(200),
                },
              ],
        });
      if (path === "/api/releases/runs" && req.method() === "GET") {
        const query = new URL(req.url()).searchParams;
        return reply({
          runs: [...releaseRuns.values()].filter((item) =>
            (!query.get("project") || item.projectId === query.get("project")) &&
            (!query.get("targetId") || item.targetId === query.get("targetId")) &&
            (!query.get("branchId") || item.branchId === query.get("branchId")),
          ).sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
        });
      }
      if (
        path.endsWith("/branches/compat-branch/runs") &&
        req.method() === "POST"
      ) {
        const body = req.postDataJSON();
        if (body.expectedCommitSha && body.expectedCommitSha !== sha)
          return route.fulfill({ status: 409, json: { error: "来源版本已变化" } });
        latestRun = {
          ...run,
          // 与真实state.addReleaseRun的操作上下文一致，不伪造另一本请求身份。
          requestId: req.headers()["x-cds-request-id"] || "compat-server-generated-request",
          targetId: body.targetId,
          startedAt: "2026-11-12T00:02:00Z",
          finishedAt: "2026-11-12T00:03:00Z",
          releaseId: "compat-success-run",
          status: "success",
          logs: [{ ...logs[0], message: "COMPAT_RELEASE_SUCCESS" }],
        };
        releaseRuns.set(latestRun.releaseId, latestRun);
        return route.fulfill({
          status: 202,
          json: { run: latestRun, streamUrl: `/api/releases/runs/${latestRun.releaseId}/stream` },
        });
      }
      const runId = path.match(/^\/api\/releases\/runs\/([^/]+)$/)?.[1];
      if (runId && req.method() === "GET") {
        const matchedRun = releaseRuns.get(decodeURIComponent(runId));
        return matchedRun
          ? reply({ run: matchedRun })
          : route.fulfill({ status: 404, json: { error: "release run not found" } });
      }
      return reply(resolveFixture(path) ?? {});
    }
    if (quickstart && path === "/v1/chat/completions") {
      const safe = req.headers()["x-gateway-dry-run"] === "quickstart";
      writes.push({ path, method: req.method(), body: req.postDataJSON() });
      return route.fulfill({ status: safe ? 200 : 403, json: { requestId: "fixture-quickstart-dry-run", upstreamCalled: false } });
    }
    if (path.includes("/gw/")) {
      const api = path.slice(path.indexOf("/gw/") + 3);
      let data = { items: [], total: 0 };
      if (req.method() !== "GET")
        writes.push({
          path: api,
          method: req.method(),
          body: req.postDataJSON(),
        });
      if (quickstart && api === "/app-callers/draft") {
        const frames = [
          { type: "stage", text: "正在理解接入用途" },
          { type: "delta", text: "识别为团队知识库问答助手，使用文字对话入口。" },
          { type: "result", ok: true, appCallerCode: "team.knowledge::chat", requestType: "chat", reason: "团队知识库问答", model: "fixture-model" },
        ];
        return route.fulfill({ contentType: "text/event-stream", body: frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("") });
      }
      if (quickstart && api === "/auth/tenants")
        return reply({ success: true, data: [{ id: "t1", name: "验收租户名称用于验证完整组织布局", role: "owner", current: true }] });
      if (quickstart && api === "/organization")
        return reply({ success: true, data: { tenant: { id: "t1", name: "验收租户" }, teams: [{ id: "fixture-team", name: "知识库团队", status: "active" }, { id: "fixture-team-2", name: "应用开发团队", status: "active" }, { id: "fixture-team-3", name: "模型运营团队", status: "active" }], members: [] } });
      if (quickstart && api === "/app-callers" && req.method() === "POST")
        return reply({ success: true, data: { id: "fixture-caller", ...req.postDataJSON() } });
      if (quickstart && api === "/app-callers/fixture-caller" && req.method() === "PUT")
        return reply({ success: true, data: { id: "fixture-caller", ...req.postDataJSON() } });
      if (quickstart && api === "/service-keys" && req.method() === "POST")
        return reply({ success: true, data: { id: "fixture-issued-key", key: "gwk_fixture_visual_only_not_a_credential", keyPrefix: "gwk_fixture" } });
      if (quickstart && api === "/v1/resolve")
        return reply({ success: false, error: { message: "隔离验收不连接真实模型" } });
      if (api === "/auth/login")
        data = {
          token: "fixture",
          username: "demo",
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
          mustChangePassword: false,
          tenant: {
            id: "t1",
            name: "验收租户",
            isInternal: true,
            role: "owner",
            teamIds: [],
          },
        };
      else if (api === "/logical-models") {
        if (error)
          return reply({
            success: false,
            error: { message: "加载失败，请重试" },
            data: null,
          });
        data = { items: [model], total: 1 };
      } else if (api === "/logical-models/usage") data = { items: [] };
      else if (
        api === "/logical-models/compat-model/delete-check" &&
        req.method() === "GET"
      )
        data = { canDelete: true, reasons: [], offerings: model.offerings.length };
      else if (
        api === "/logical-models/compat-model" &&
        req.method() === "PUT"
      ) {
        model = { ...model, ...req.postDataJSON() };
        data = model;
      } else if (api === "/exchanges/meta")
        data = {
          modelTypes: [{ value: "chat", label: "对话" }],
          transformerTypes: [],
          authSchemes: [],
        };
      else if (api === "/healthz") data = { status: "ok" };
      else if (api.startsWith("/overview/console"))
        data = {
          range: "24h",
          tenantName: "验收租户",
          from: "2026-11-11T00:00:00Z",
          to: "2026-11-12T00:00:00Z",
          axisLabels: ["00:00", "06:00", "12:00", "18:00", "现在"],
          canReadRecentRequests: true,
          kpis: [
            { key: "req", label: "请求量", value: "128", delta: "较上一周期 +4%", series: [60, 68] },
            { key: "succ", label: "成功率", value: "99.2", unit: "%", delta: "1 次失败", series: [99, 99.2] },
            { key: "p95", label: "P95 耗时", value: "620 ms", delta: "平稳", series: [640, 620] },
            { key: "ids", label: "活跃调用身份", value: "3", delta: "1 个团队", series: [3, 3] },
            { key: "tok", label: "Token", value: "42.0k", delta: "输入 + 输出", series: [20000, 22000] },
            { key: "cost", label: "估算费用", value: "$0.18", delta: "100% 调用可计价", series: [0.08, 0.1] },
          ],
          traffic: [
            { label: "00:00", ok: 60, err: 0 },
            { label: "12:00", ok: 67, err: 1 },
          ],
          todos: [],
          recent: [
            {
              id: "compat-log",
              requestId: "compat-request",
              startedAt: "2026-11-12T00:00:00Z",
              time: "00:00",
              caller: "compat.test::chat",
              model: "compat-model",
              ok: false,
              result: "502 调用失败",
              ms: "1.00 s",
              cost: "—",
            },
          ],
          distribution: {
            caller: [{ name: "compat.test::chat", pct: 100 }],
            model: [{ name: "compat-model", pct: 100 }],
            identity: [],
            key: [{ name: "gwk_fixture", pct: 100 }],
          },
          trust: { priced: 127, unpriced: 0, unreconciled: 128 },
          health: {
            statusText: "网关运行正常",
            ok: true,
            latencyMs: 2,
            version: "fixture",
            upstreams: [{ id: "compat-provider", name: "验收供应方", ok: true }],
          },
        };
      else if (api.startsWith("/key-loop/"))
        data = { revealFingerprint: true, items: [] };
      else if (api === "/platforms")
        data = {
          items: [
            {
              id: "compat-provider",
              name: "验收供应方",
              authority: "llm_gateway",
              platformType: "openai",
              apiUrl: "https://example.test/v1",
              enabled: true,
              hasKey: true,
              maxConcurrency: 10,
            },
          ],
          total: 1,
        };
      else if (api === "/organization")
        data = {
          tenant: { id: "t1", name: "验收租户" },
          teams: [],
          members: [],
        };
      else if (api === "/service-keys")
        data = [
          {
            id: "compat-key",
            name: "验收密钥",
            sourceSystem: "external",
            clientCode: "compat-client",
            environment: "test",
            purpose: "external-platform",
            keyPrefix: "gwk_fixture",
            enabled: true,
            appCallerCodes: ["compat.test::chat"],
            ingressProtocols: ["openai"],
            scopes: ["invoke"],
            allowedCidrs: [],
            createdAt: "2026-11-12T00:00:00Z",
          },
        ];
      else if (api === "/logs")
        data = {
          items: [
            {
              id: "compat-log",
              requestId: "compat-request",
              startedAt: "2026-11-12T00:00:00Z",
              status: "failed",
              statusCode: 502,
              model: "compat-model",
              provider: "验收供应方",
              appCallerCode: "compat.test::chat",
              durationMs: 1000,
            },
          ],
          total: 1,
        };
      else if (api === "/logs/compat-log")
        data = {
          id: "compat-log",
          requestId: "compat-request",
          startedAt: "2026-11-12T00:00:00Z",
          status: "failed",
          statusCode: 502,
          model: "compat-model",
          provider: "验收供应方",
          questionText: "request-" + "long-request-".repeat(200),
          answerText: "response-" + "long-response-".repeat(200),
          providerAttempts: [],
          routerTrace: { isFallback: false },
          error: "隔离上游失败示例",
        };
      else if (api === "/logs/meta")
        data = {
          models: [],
          providers: [],
          statuses: [],
          appCallerCodes: [],
          sessions: [],
          teams: [],
          serviceKeys: [],
          clientCodes: [],
          environments: [],
        };
      else if (api === "/logs/summary")
        data = { total: 0, totalTokens: 0, estimatedCosts: [] };
      return reply({ success: true, error: null, data });
    }
    await route.continue();
  });
  return {
    writes,
    setReleaseTargets: (value) => { releaseTargets = value; },
    setPreflightPass: (value) => {
      preflightPass = value;
    },
    setError: (v) => {
      error = v;
    },
  };
}
