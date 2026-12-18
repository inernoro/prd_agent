/**
 * buildScope 必须覆盖 CI 构建该镜像的**全部触发路径**（Codex PR #1275 三轮 P1 + 五轮 P1）。
 *
 * 「per-SHA 镜像拉不到 → 该组件是不是真的没变」这个判断，唯一可信的依据是 CI 构建
 * 该镜像时的输入范围。CDS 侧声明在 `cds-compose.yml` 的
 * `x-cds-deploy-modes.<svc>.express.buildScope`，权威定义在
 * `.github/workflows/branch-image.yml`。两份东西描述同一件事，漂移就出人命：
 *
 *   - 声明得比 CI **窄**：CI 因某路径变更重建了镜像，CDS 却判「没变」而复用旧的
 *     → 静默发旧代码；
 *   - 声明得比 CI **宽**：白白错过复用，退回宿主全量重编（本 PR 要治的事故）。
 *
 * 三轮首版这条测试对拍的是**同名 filter**，那是错的 SSOT —— 真正决定「这个镜像会不会
 * 被重建」的是 job 的 `if:` 条件，而它可以引用多个 filter。直接解析条件中的
 * filter 并求并集。正式候选通过 release_bundle 构建同提交镜像，与实际输入范围独立。
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const readYaml = (rel: string): Record<string, unknown> =>
  yaml.load(fs.readFileSync(path.join(repoRoot, rel), 'utf8')) as Record<string, unknown>;

/** CI 的镜像 job → cds-compose 里的服务名。 */
const JOB_TO_SERVICE: Record<string, string> = {
  'api-image': 'api',
  'admin-image': 'admin',
  'llmgw-image': 'llmgw',
  'llmgw-web-image': 'llmgw-web',
  'llmgw-serve-image': 'llmgw-serve',
  'design-opendesign-image': 'design-opendesign',
};

interface WorkflowJob { if?: string; steps?: Array<Record<string, unknown>> }

const wf = readYaml('.github/workflows/branch-image.yml');
const jobs = wf.jobs as Record<string, WorkflowJob>;
const compose = readYaml('cds-compose.yml');
const modes = compose['x-cds-deploy-modes'] as Record<string, Record<string, { buildScope?: string[] }>>;

// filters 在 `with.filters` 里是一段 YAML **字符串**，需要二次解析。
const filterStep = (jobs.changes.steps || []).find((s) => String(s.uses || '').includes('paths-filter'));
const filters = yaml.load(
  String((filterStep?.with as Record<string, unknown>).filters),
) as Record<string, string[]>;

/** 从 job 的 `if:` 里取出它引用的全部 `needs.changes.outputs.<name>`。 */
function referencedFilters(condition: string): string[] {
  const out = new Set<string>();
  for (const m of condition.matchAll(/needs\.changes\.outputs\.([a-z_]+)/g)) {
    if (filters[m[1]]) out.add(m[1]);
  }
  return [...out];
}

/** 该 job 会被哪些路径触发 = 它引用的所有 filter 的路径并集。 */
function ciScopeFor(jobId: string): string[] {
  const cond = jobs[jobId]?.if || '';
  const names = referencedFilters(cond);
  expect(names.length, `job ${jobId} 的 if 条件里没有引用任何 paths-filter`).toBeGreaterThan(0);
  const paths = new Set<string>();
  for (const name of names) {
    expect(filters[name], `工作流缺少 filter: ${name}`).toBeTruthy();
    for (const p of filters[name]) paths.add(p);
  }
  return [...paths].sort();
}

describe('cds-compose 的 buildScope 与 branch-image.yml 的构建触发条件对拍', () => {
  it('每个构建工作区都完整包含其 Docker 构建输入', () => {
    for (const jobId of Object.keys(JOB_TO_SERVICE)) {
      const steps = jobs[jobId].steps!;
      const inputs = steps.find(step => String(step.uses).startsWith('docker/build-push-action@'))!.with as { context: string; file: string };
      const checkout = steps.find(step => String(step.uses).startsWith('actions/checkout@'))!.with as Record<string, string>;
      const dirs = checkout['sparse-checkout'].trim().split(/\s+/).map(pattern => pattern.replace(/^\/|\/$/g, ''));
      const includes = (file: string) => dirs.some(dir => file === dir || file.startsWith(dir + '/'));
      const context = path.posix.normalize(inputs.context);
      if (context !== '.') {
        expect(includes(context), `${jobId}: ${context}`).toBe(true);
        continue;
      }
      expect(dirs, `${jobId}: root .dockerignore`).toContain('.dockerignore');
      // Root-context .NET images use plain COPY or its JSON form. Sources of
      // multi-stage COPY --from come from the builder rather than the checkout.
      const dockerfile = fs.readFileSync(path.join(repoRoot, inputs.file), 'utf8');
      const sources = [...dockerfile.matchAll(/^COPY\s+(?!\s*--from=)(.+)$/gmi)].flatMap(([, args]) => {
        const paths: string[] = args.startsWith('[') ? JSON.parse(args) : args.trim().split(/\s+/);
        return paths.slice(0, -1).map(src => path.posix.normalize(src).replace(/\/$/, ''));
      });
      for (const src of sources.filter(src => src !== '.')) {
        expect(includes(src), `${jobId}: COPY ${src}`).toBe(true);
      }
      if (!sources.includes('.')) continue;
      // Serving's COPY . . builds the projects named by its restore layer.
      const projects = sources.filter(src => src.endsWith('.csproj'));
      expect(projects.length).toBeGreaterThan(0);
      const ancestors = new Set<string>();
      for (const project of projects) {
        const dir = path.posix.dirname(project);
        expect(includes(dir), `${jobId}: ${dir}`).toBe(true);
        const xml = fs.readFileSync(path.join(repoRoot, project), 'utf8');
        for (const [, ref] of xml.matchAll(/<ProjectReference\s+Include="([^"]+)"/g)) {
          expect(projects).toContain(path.posix.join(dir, ref.replaceAll('\\', '/')));
        }
        for (let ancestor = dir; !ancestors.has(ancestor); ancestor = path.posix.dirname(ancestor)) {
          ancestors.add(ancestor);
        }
      }
      for (const dir of ancestors) {
        const configs = fs.readdirSync(path.join(repoRoot, dir)).filter(file =>
          /^(?:\.editorconfig|global\.json|nuget\.config|Directory\.(?:Build\.(?:props|targets)|Packages\.props))$/i.test(file));
        for (const file of configs) expect(includes(path.posix.join(dir, file)), `${jobId}: ${dir}/${file}`).toBe(true);
      }
    }
  });

  it('每个镜像 job 在 compose 里都声明了 buildScope', () => {
    for (const [jobId, svc] of Object.entries(JOB_TO_SERVICE)) {
      expect(jobs[jobId], `工作流缺少 job: ${jobId}`).toBeTruthy();
      expect(modes[svc]?.express?.buildScope, `compose 服务 ${svc} 缺 express.buildScope`).toBeTruthy();
    }
  });

  it('声明的路径集合等于该 job 全部触发 filter 的并集（顺序无关）', () => {
    for (const [jobId, svc] of Object.entries(JOB_TO_SERVICE)) {
      const declared = [...(modes[svc].express.buildScope || [])].sort();
      expect(declared, `${svc}.express.buildScope 与 job '${jobId}' 的触发条件不一致`).toEqual(ciScopeFor(jobId));
    }
  });

  // 顶层 `cds.build-scope` 标签是同一份契约的第二个落点：只有 express 一种模式的服务在项目里没有
  // activeDeployMode，CDS 读的是基础 profile，模式里的 buildScope 读不到（PR #1618 部署失败的根因）。
  // 两份必须与 CI 同步，否则漂移时这条对拍依旧全绿、部署却按陈旧范围放行或拒收回退镜像。
  const services = compose.services as Record<string, { labels?: Record<string, string> }>;
  const labelScope = (svc: string): string[] | undefined => {
    const raw = services[svc]?.labels?.['cds.build-scope'];
    return raw === undefined ? undefined : raw.split(',').map((s) => s.trim()).filter(Boolean).sort();
  };

  it('服务顶层 cds.build-scope 标签（若声明）与该 job 的触发条件一致', () => {
    for (const [jobId, svc] of Object.entries(JOB_TO_SERVICE)) {
      const declared = labelScope(svc);
      if (declared === undefined) continue;
      expect(declared, `${svc} 的 cds.build-scope 标签与 job '${jobId}' 的触发条件不一致`).toEqual(ciScopeFor(jobId));
    }
  });

  it('只有 express 一种模式的镜像服务必须在顶层声明 cds.build-scope', () => {
    for (const svc of Object.values(JOB_TO_SERVICE)) {
      const modeNames = Object.keys(modes[svc] || {});
      if (modeNames.length !== 1 || modeNames[0] !== 'express') continue;
      expect(labelScope(svc), `${svc} 只有 express 模式，项目里不会有 activeDeployMode，必须在 services.${svc}.labels 声明 cds.build-scope`).toBeTruthy();
    }
  });

  it('网关镜像按各自的 Dockerfile 输入构建，只有 serving 依赖完整后端范围', () => {
    expect(ciScopeFor('llmgw-serve-image')).toContain('prd-api/**');
    expect(ciScopeFor('llmgw-image')).toContain('prd-api/src/LlmGateway.Transport/**');
    expect(ciScopeFor('llmgw-image')).not.toContain('prd-api/**');
    expect(ciScopeFor('llmgw-web-image')).not.toContain('prd-api/**');
    expect(ciScopeFor('design-opendesign-image')).not.toContain('prd-api/**');
  });

  it('正式候选和人工补建仍生成全套同提交镜像', () => {
    const outputs = (jobs.changes as unknown as { outputs?: Record<string, string> }).outputs || {};
    expect(outputs.release_bundle).toContain("'refs/heads/main'");
    expect(outputs.release_bundle).toContain("'refs/heads/hotfix/'");
    expect(outputs.release_bundle).toContain("'refs/heads/codex/hotfix-'");
    expect(outputs.release_bundle).toContain("'workflow_dispatch'");
    for (const jobId of Object.keys(JOB_TO_SERVICE)) {
      expect(jobs[jobId]?.if, jobId).toContain("needs.changes.outputs.release_bundle == 'true'");
    }
  });

  it('buildScope 不是 workDir 的复制品（后者是整仓挂载，比了等于没比）', () => {
    for (const svc of Object.values(JOB_TO_SERVICE)) {
      const scope = modes[svc].express.buildScope || [];
      expect(scope).not.toContain('.');
      expect(scope).not.toContain('./');
      expect(scope).not.toContain('**');
    }
  });

  it('feature 与 main 指向同一提交时全部镜像仍会构建，避免成功工作流回退陈旧 branch 标签', () => {
    expect((jobs.changes as unknown as { outputs?: Record<string, string> }).outputs?.same_as_main)
      .toContain('main_equivalence.outputs.value');
    for (const jobId of Object.keys(JOB_TO_SERVICE)) {
      expect(jobs[jobId]?.if, jobId).toContain("needs.changes.outputs.same_as_main == 'true'");
    }
  });
  // 2026-09-29：分支没碰 prd-api、main 在分叉后改了 prd-api 时，paths-filter（对比 merge-base）
  // 判「不用建」，CDS 回退 :branch-main 又证明不了等价（container.ts proveFallbackImage），
  // 两边都不管，整个部署失败。CI 必须对「构建输入与 main 不一致」的组件补建本提交镜像。
  it('每个组件的构建判定都叠加了「与 main 的构建输入差异」，且差异判据读的是同一份 filter', () => {
    const outputs = (jobs.changes as unknown as { outputs?: Record<string, string> }).outputs || {};
    for (const name of Object.keys(filters)) {
      expect(outputs[name], `changes.outputs.${name} 缺失`).toBeTruthy();
      expect(outputs[name], name).toContain(`steps.filter.outputs.${name} == 'true'`);
      expect(outputs[name], `${name} 没有叠加 main_drift：落后于 main 的分支会两头落空`).toContain(`steps.main_drift.outputs.${name} == 'true'`);
    }
    const drift = (jobs.changes.steps || []).find((s) => s.id === 'main_drift');
    expect(drift, 'changes job 缺少 main_drift 步骤').toBeTruthy();
    const run = String(drift?.run || '');
    // 不许另抄一份路径表：路径必须从 id=filter 那一步的 filters 读出来
    expect(run).toContain('select(.id == "filter")');
    expect(run).toContain('git diff --quiet origin/main HEAD');
    // 比较需要 origin/main，它由前一步 main_equivalence 取回；两步的先后不能颠倒
    const ids = (jobs.changes.steps || []).map((s) => s.id);
    expect(ids.indexOf('main_equivalence')).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf('main_equivalence')).toBeLessThan(ids.indexOf('main_drift'));
  });
});

// 2026-12-12 的主控部署 7c9800c72 与 53c502871 六组输入相同。GHCR 的 API 回退标签
// 却先后指向 0d7aa1ea (c4510f444) 和 b8cfde40 (53c502871)，两者的 CI 构建文件有差异。
describe('跳过分支构建前核实 branch-main 实际发布版本', () => {
  const main = '53c5028716e979e1e58de8dc07f433b07a9bc437';
  const previous = 'c4510f444c305382911da9ac724214643458357e';
  const image = (revision: string, architecture = 'amd64') => ({
    os: 'linux', architecture, config: { Labels: { 'org.opencontainers.image.revision': revision } },
  });
  const step = jobs.changes.steps!.find(s => s.id === 'published_main')!;
  const names = Object.keys(filters);
  const env = Object.fromEntries(Object.entries(wf.env as Record<string, string>).map(([k, v]) =>
    [k, v.replace('${{ github.repository }}', 'inernoro/prd_agent')]));
  const ref = (name: string) => env.REGISTRY + '/' + env[name.toUpperCase() + '_IMAGE'] + ':branch-main';

  // 执行工作流原文，只用本地固定元数据替换外部读取。无 Docker daemon、网络或凭据依赖。
  function inspect(responses: Record<string, unknown>, changed: string[] = [], drift: string[] = [], expected = main) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-published-main-'));
    const flags = (list: string[]) => JSON.stringify(Object.fromEntries(names.map(k => [k, String(list.includes(k))])));
    const fixtures = Object.fromEntries(names.map(k => [ref(k), responses[k] ?? image(main)]));
    const output = path.join(dir, 'output');
    try {
      const stdout = execFileSync('bash', ['-c', `
        timeout() {
          [[ "$*" == "-k 1s 10s docker buildx imagetools inspect --format {{json .Image}} "* ]] || return 99
          shift 9
          printf '%s\\n' "$1" >> "$PROBES"
          data=$(jq -cr --arg ref "$1" '.[$ref]' <<< "$FIXTURES")
          case "$data" in
            timeout) return 124 ;;
            denied) echo "sensitive diagnostic" >&2; return 1 ;;
            *) echo "$data" ;;
          esac
        }
      ` + step.run], {
        encoding: 'utf8', timeout: 10_000,
        env: { PATH: process.env.PATH, ...env, CHANGED: flags(changed), DRIFT: flags(drift), EXPECTED: expected,
          GITHUB_OUTPUT: output, PROBES: path.join(dir, 'probes'), FIXTURES: JSON.stringify(fixtures) },
      });
      const lines = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : [];
      const probes = lines(path.join(dir, 'probes')).sort();
      const decisions = Object.fromEntries(lines(output).map(line => line.split('=')));
      const evidence = stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
      return { probes, decisions, evidence };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('主线、手动、热修和同提交继续构建完整镜像组且不查询标签', () => {
    for (const [branch, event_name, same, expected] of [
      ['main', 'push', 'false', false], ['topic', 'workflow_dispatch', 'false', false],
      ['hotfix/fix', 'push', 'false', false], ['codex/hotfix-fix', 'push', 'false', false],
      ['topic', 'push', 'true', false], ['topic', 'push', 'false', true],
    ]) {
      const result = vm.runInNewContext(String(step.if), {
        github: { ref: 'refs/heads/' + branch, event_name }, steps: { main_equivalence: { outputs: { value: same } } },
        startsWith: (value: string, prefix: string) => value.startsWith(prefix),
      }, { timeout: 100 });
      expect(result).toBe(expected);
    }
    const outputs = (jobs.changes as unknown as { outputs: Record<string, string> }).outputs;
    for (const name of names) expect(outputs[name]).toContain("steps.published_main.outputs." + name + " != 'false'");
  });

  it('旧标签只补建 API，新标签可跳过。已由路径或主线差异触发的组件不再查询', () => {
    const old = inspect({ api: image(previous) }, ['admin'], ['llmgw']);
    expect(old.probes).toEqual(['api', 'llmgw_serve', 'llmgw_web', 'design_opendesign'].map(ref).sort());
    expect(old.decisions).toEqual({ api: 'true', llmgw_serve: 'false', llmgw_web: 'false', design_opendesign: 'false' });
    expect(old.evidence).toContainEqual({ image: ref('api'), reason: 'revision-mismatch', build: true,
      expected: main, actual: previous, elapsedMs: expect.any(Number) });
    expect(referencedFilters(jobs['llmgw-serve-image'].if!)).toEqual(['llmgw_serve']);
    const current = inspect({ api: { 'linux/arm64': image(previous, 'arm64'), 'linux/amd64': image(main) } });
    expect(current.decisions).toEqual(Object.fromEntries(names.map(name => [name, 'false'])));
  });

  it('超时、错误平台、缺标签、拒绝、恶意标签和无效 JSON 均只补建且不输出原文', () => {
    const result = inspect({ api: 'timeout', admin: 'denied', llmgw: 'sensitive bad json', llmgw_serve: {},
      llmgw_web: image(main, 'arm64'), design_opendesign: image(main + '\nsensitive') });
    expect(result.decisions).toEqual(Object.fromEntries(names.map(name => [name, 'true'])));
    expect(result.evidence).toHaveLength(names.length);
    expect(result.evidence).toContainEqual(expect.objectContaining({ image: ref('api'), reason: 'timeout' }));
    expect(JSON.stringify(result.evidence)).not.toContain('sensitive');
    const unknown = inspect({}, [], [], '');
    expect(unknown.probes).toEqual([]);
    expect(unknown.decisions).toEqual(result.decisions);
  });
});

describe('CDS image builder bootstrap', () => {
  const dts = readYaml('.github/workflows/cds-dts-runtime.yml').jobs as Record<string, WorkflowJob>;
  const builds = Object.keys(JOB_TO_SERVICE).map(id => [id, jobs[id]] as const);
  builds.push(['dts', dts['build-test-publish']]);

  it('uses the same Node base in both DTS build stages and keeps local defaults', () => {
    const steps = dts['build-test-publish'].steps ?? [];
    const build = steps.find(step => step.uses === 'docker/build-push-action@v6');
    const args = (build?.with as Record<string, string>)?.['build-args'] ?? '';
    expect(args.split('\n')).toContain('DTS_NODE_BASE=public.ecr.aws/docker/library/node:22-bookworm-slim');
    const recipe = fs.readFileSync(path.join(repoRoot, 'cds/dts-runtime/Dockerfile'), 'utf8');
    expect(recipe).toMatch(/^ARG DTS_NODE_BASE=node:22-bookworm-slim$/m);
    expect(recipe.match(/^FROM .+$/gm)).toEqual(['FROM ${DTS_NODE_BASE} AS artifacts', 'FROM ${DTS_NODE_BASE}']);
  });

  it('only retries pulls and keeps the same digest across registries', () => {
    const script = fs.readFileSync(path.join(repoRoot, 'cds/dts-runtime/smoke.sh'), 'utf8');
    const start = script.indexOf('resolve_fixture() {');
    const end = script.indexOf('run_owned -d --name cds-dts-mongo-source-ci');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    // Exercise the real preparation block without contacting Docker.
    const run = (mode: string) => execFileSync('bash', ['-eu', '-c', [
      'timeout() { [[ "$1 $2 $3" == "60s docker pull" ]] || exit 99; echo "$4" >&3; [[ "$4" == "$SOURCE/"* ]]; }',
      'exec 3>&1',
      script.slice(start, end),
      'echo ready "$mongo_image" "$redis_image" "$mysql_image" "$postgres_image" "$rabbit_image"',
    ].join('\n')], { encoding: 'utf8', env: { GITHUB_ACTIONS: String(mode !== 'local'), SOURCE: mode },
      stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\n');
    expect(run('local')[0]).toMatch(/^ready mongo:8\.0 redis:7\.4\.2-alpine mysql:8\.0 postgres:16-alpine rabbitmq@sha256:/);
    const primary = run('public.ecr.aws/docker');
    const fallback = run('mirror.gcr.io');
    expect(primary).toHaveLength(6);
    expect(fallback).toHaveLength(11);
    for (const [i, name] of ['mongo', 'redis', 'mysql', 'postgres', 'rabbitmq'].entries()) {
      expect(primary[i]).toMatch(/@sha256:[a-f0-9]{64}$/);
      expect(fallback[i * 2]).toBe(primary[i]);
      expect(fallback[i * 2 + 1]).toBe(primary[i].replace('public.ecr.aws/docker', 'mirror.gcr.io'));
      expect(fallback[i * 2 + 1]).toContain('/library/' + name + '@');
    }
    expect(fallback[10]).toBe(primary[5].replaceAll('public.ecr.aws/docker', 'mirror.gcr.io'));
    expect(run('docker.io')).toHaveLength(16);
    expect(() => run('unavailable')).toThrow();
  });

  it.each(builds)('%s keeps the primary and uses the same pinned fallback when unavailable', (_, job) => {
    const steps = job.steps ?? [];
    const index = steps.findIndex(step => step.uses === 'docker/setup-buildx-action@v3');
    const probe = steps.findIndex(step => step.id === 'buildkit_source');
    expect(probe).toBeGreaterThanOrEqual(0);
    expect(index).toBeGreaterThan(probe);
    expect(steps[index].with).toMatchObject({
      'driver-opts': '${{ steps.buildkit_source.outputs.driver }}',
      'buildkitd-config-inline': '${{ steps.buildkit_source.outputs.config }}',
    });
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-buildkit-'));
    try {
      const output = path.join(temp, 'output');
      const fake = '#!/bin/sh\n[ "$*" = "pull moby/buildkit:buildx-stable-1" ] || exit 99\necho invoked >> "$PROBES"\nexit "$RESULT"';
      fs.writeFileSync(path.join(temp, 'docker'), fake, { mode: 0o700 });
      for (const result of ['0', '1']) {
        fs.writeFileSync(output, '');
        const probes = path.join(temp, 'calls-' + result);
        execFileSync('bash', ['-e', '-c', String(steps[probe].run)], { timeout: 5000,
          env: { PATH: temp + ':' + process.env.PATH, GITHUB_OUTPUT: output, RESULT: result, PROBES: probes },
        });
        expect(fs.readFileSync(probes, 'utf8')).toBe('invoked\n');
        const lines = fs.readFileSync(output, 'utf8').trim();
        if (result === '0') expect(lines).toBe('');
        else expect(lines).toBe([
          'driver=image=mirror.gcr.io/moby/buildkit@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c',
          'config<<TOML', '[registry."docker.io"]', '  mirrors = ["mirror.gcr.io"]', 'TOML',
        ].join('\n'));
      }
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});
