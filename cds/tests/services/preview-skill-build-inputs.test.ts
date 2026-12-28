import fs from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { CDS_SKILL_KEYS } from '../../src/shared/agent-setup.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const workflow = yaml.load(fs.readFileSync(path.join(repoRoot, '.github/workflows/cds-prebuilt.yml'), 'utf8')) as {
  on: { push: { paths: string[] } };
  jobs: Record<string, { 'timeout-minutes': number | string; if?: string; needs?: string | string[]; steps: Array<{
    name?: string;
    run?: string;
    if?: string;
    with?: Record<string, unknown>;
    'continue-on-error'?: boolean;
  }> }>;
};

describe('preview image bundled skill inputs', () => {
  const staging = workflow.jobs['build-and-push'].steps.find(step => step.name === 'Stage canonical CDS onboarding skills');
  const bundledSkills = staging?.run?.match(/for skill in ([^;]+); do/)?.[1].trim().split(/\s+/) ?? [];

  it('stages every skill exposed by the anonymous onboarding contract', () => {
    expect([...bundledSkills].sort()).toEqual([...CDS_SKILL_KEYS].sort());
  });

  it.each(['web-verification', 'build-and-push'])('checks out all required sources for %s', job => {
    const checkout = workflow.jobs[job].steps.find(step => step.name === 'Checkout')!;
    const sparse = checkout.with?.['sparse-checkout'];
    if (typeof sparse !== 'string') return;
    // Cone mode keeps the root catalog. Without it Vite silently writes an empty catalog.
    expect(String(checkout.with?.['sparse-checkout-cone-mode'] ?? true)).toBe('true');
    const directories = sparse.trim().split(/\s+/);
    const skills = job === 'web-verification' ? ['cds'] : CDS_SKILL_KEYS;
    for (const input of ['cds', ...skills.map(key => `.claude/skills/${key}`)]) {
      expect(directories.some(dir => input === dir || input.startsWith(dir + '/')), input).toBe(true);
    }
  });

  it.each(CDS_SKILL_KEYS)('rebuilds the image for CLI, instructions and nested references in %s', skill => {
    expect(bundledSkills).toContain(skill);
    expect(workflow.on.push.paths).toContain(`.claude/skills/${skill}/**`);
  });

  it.each(['cds.yml', 'ci.yml'])('runs the build-input contract when a guarded input changes (%s)', name => {
    const ci = yaml.load(fs.readFileSync(path.join(repoRoot, '.github/workflows', name), 'utf8')) as {
      jobs: { changes: { steps: Array<{ with?: { filters?: string } }> } };
    };
    const filterStep = ci.jobs.changes.steps.find(step => step.with?.filters);
    const filters = yaml.load(filterStep!.with!.filters!) as { cds: string[] };
    expect(filters.cds).toContain('.github/workflows/cds-prebuilt.yml');
    for (const skill of CDS_SKILL_KEYS) expect(filters.cds).toContain(`.claude/skills/${skill}/**`);
  });

  it('loads the preview candidate locally before any push', () => {
    const steps = workflow.jobs['build-and-push'].steps;
    const build = steps.find(step => step.with?.file === './cds/Dockerfile.preview');
    expect(build?.with).toMatchObject({ push: false, load: true });
    expect(build?.with?.tags).toBe('ghcr.io/${{ github.repository_owner }}/${{ github.event.repository.name }}/cds-preview:candidate-${{ github.sha }}');
  });

  it('pushes the same local image only after the required runtime smoke succeeds', () => {
    const steps = workflow.jobs['build-and-push'].steps;
    const buildIndex = steps.findIndex(step => step.with?.file === './cds/Dockerfile.preview');
    const smokeIndex = steps.findIndex(step => step.name === 'Smoke CDS preview runtime');
    const publishIndex = steps.findIndex(step => step.name === 'Push CDS preview candidate');
    const image = steps[buildIndex].with!.tags;
    expect(smokeIndex).toBeGreaterThan(buildIndex);
    expect(publishIndex).toBeGreaterThan(smokeIndex);
    expect(steps[smokeIndex].run).toContain('docker run --pull=never');
    expect(steps[smokeIndex].run).toContain(image);
    expect(steps[smokeIndex].run).toContain('python3 cds/scripts/smoke-preview-runtime.py');
    expect(steps[smokeIndex]['continue-on-error']).not.toBe(true);
    expect(steps[publishIndex].if).toBe('success()');
    expect(steps[publishIndex].run).toBe('bash cds/scripts/push-cds-image.sh "$IMAGES/cds-preview:candidate-$GITHUB_SHA"');
    expect(image).toBe('ghcr.io/${{ github.repository_owner }}/${{ github.event.repository.name }}/cds-preview:candidate-${{ github.sha }}');
  });
});

describe('verified build reuse', () => {
  const run = (job: string) => workflow.jobs[job].steps.map(step => step.run ?? '').join('\n');

  it('caps automatic preparation, parallel validation and publication at ten minutes in total', () => {
    const { prepare, tests, 'web-verification': web, 'build-and-push': build, publish } = workflow.jobs;
    const manual = /^\$\{\{ github\.event_name == 'workflow_dispatch' && (\d+) \|\| (\d+) \}\}$/;
    const limits = String(build['timeout-minutes']).match(manual);
    expect(limits).not.toBeNull();
    const parallel = Math.max(Number(tests['timeout-minutes']), Number(web['timeout-minutes']), Number(limits![2]));
    const publication = String(publish['timeout-minutes']).match(/^\$\{\{ needs\.prepare\.outputs\.reuse == 'true' && (\d+) \|\| (\d+) \}\}$/);
    expect(publication).not.toBeNull();
    const preparation = Number(prepare['timeout-minutes']);
    expect(preparation + parallel + Number(publication![2])).toBeLessThanOrEqual(10);
    expect(preparation + Number(publication![1])).toBeLessThanOrEqual(10);
    expect(Number(publication![1])).toBeGreaterThan(2);
  });

  it('changes to the published MAP index catalog invalidate reuse and stage the exact source', () => {
    expect(workflow.on.push.paths).toContain('scripts/mongodb-indexes.js');
    const build = workflow.jobs['build-and-push'].steps;
    const sparse = build.find(step => step.name === 'Checkout')?.with?.['sparse-checkout'];
    if (typeof sparse === 'string') expect(sparse.trim().split(/\s+/)).toContain('scripts');
    expect(run('build-and-push')).toContain('cmp scripts/mongodb-indexes.js cds/dist/services/map-index-catalog.txt');
  });

  it('fingerprints exactly the inputs that trigger a build', () => {
    const listed = run('prepare').match(/git ls-tree HEAD -- ([\s\S]*?) \| sha256sum/)?.[1].split(/[\s\\]+/).filter(Boolean);
    expect(listed).toEqual(workflow.on.push.paths.map(pattern => pattern.replace(/\/\*\*$/, '')));
  });

  it('puts the deployable commit tag on an image only after every check passed or the same inputs were verified', () => {
    const { publish, ...others } = workflow.jobs;
    expect(JSON.stringify(others)).not.toMatch(/:sha-/);
    expect(publish.needs).toEqual(['prepare', 'tests', 'web-verification', 'build-and-push']);
    for (const job of ['tests', 'web-verification', 'build-and-push']) {
      expect(publish.if).toContain(`needs.${job}.result == 'success'`);
      expect(workflow.jobs[job].if).toBe("needs.prepare.outputs.reuse != 'true'");
    }
    expect(publish.steps.some(step => step['continue-on-error'])).toBe(false);
  });

  it.each([
    ['cds-design-cover', 'false:1'], ['cds-preview', 'false:2'], ['cds-dist', 'false:3'], ['none', 'true:3'],
  ])('stops the registry probe at the first missing image (%s)', (missing, expected) => {
    const loop = run('prepare').match(/for image in cds-design-cover cds-preview cds-dist; do[\s\S]*?\bdone\b/)?.[0];
    expect(loop).toBeDefined();
    const script = `set -eu
      IMAGES=registry/fixture
      inputs=test
      calls=0
      reuse=true
      docker() { calls=$((calls + 1)); [[ "$3" != "$IMAGES/$MISSING_TEST_IMAGE:verified-$inputs" ]]; }
      ${loop}
      printf '%s:%s' "$reuse" "$calls"`;
    const output = execFileSync('bash', ['-c', script], {
      env: { ...process.env, MISSING_TEST_IMAGE: missing }, encoding: 'utf8',
    });
    expect(output).toBe(expected);
  });

  it('checks the locally built web bytes in a browser before promoting the candidate', () => {
    const builders = Object.keys(workflow.jobs).filter(job => run(job).includes('pnpm -C cds/web build'));
    expect(builders).toEqual(['build-and-push']);
    const steps = workflow.jobs['build-and-push'].steps;
    const stamp = steps.findIndex(step => step.run?.includes('> cds/web/dist/.build-sha'));
    const start = steps.findIndex(step => step.name === 'Start pinned browser acceptance for the stamped web build');
    const packaging = steps.findIndex(step => step.with?.file === './cds/Dockerfile.design-cover');
    const runtime = steps.findIndex(step => step.name === 'Smoke CDS preview runtime');
    const join = steps.findIndex(step => step.name === 'Require successful browser acceptance before promotion');
    const push = steps.findIndex(step => step.name === 'Push CDS preview candidate');
    expect(stamp).toBeGreaterThan(steps.findIndex(step => step.run?.includes('pnpm -C cds/web build')));
    expect(start).toBeGreaterThan(stamp);
    expect(start).toBeLessThan(packaging);
    expect(join).toBeGreaterThan(runtime);
    expect(join).toBeLessThan(push);
    expect(steps[start].run).toContain('docker run --detach --name "$CDS_WEB_SMOKE_CONTAINER" --init --shm-size=1g');
    expect(steps[start].run).toMatch(/mcr\.microsoft\.com\/playwright:v[\d.]+-noble@sha256:[a-f0-9]{64}\s*\\\s*timeout -k 5s 10m bash cds\/scripts\/verify-prebuilt-web\.sh/);
    expect(steps[start].run).toContain('$GITHUB_WORKSPACE/cds/web/dist:/checkout/cds/web/dist:ro');
    expect(steps[start].run).toContain('$RUNNER_TEMP/cds-web-evidence:/evidence');
    expect(steps[start]['continue-on-error']).not.toBe(true);
    expect(steps[join]['continue-on-error']).not.toBe(true);
    expect(steps.find(step => step.run?.includes('docker logs --timestamps "$CDS_WEB_SMOKE_CONTAINER"'))?.if).toBe('always()');
    expect(steps.find(step => step.run?.includes('docker rm -f "$CDS_WEB_SMOKE_CONTAINER"'))?.if).toBe('always()');
  });

  it.each([
    ['success', '0', 0, true], ['test failure', '1', 0, false],
    ['timeout', '124', 0, false], ['missing container', '', 1, false],
  ] as const)('requires an observed successful browser exit (%s)', (_, containerExit, dockerExit, passes) => {
    const gate = workflow.jobs['build-and-push'].steps.find(step => step.name === 'Require successful browser acceptance before promotion')!;
    const result = spawnSync('bash', ['-ec', `
      docker() {
        [[ "$*" == "wait $CDS_WEB_SMOKE_CONTAINER" ]] || return 99
        printf '%s\\n' "$CONTAINER_EXIT"
        return "$DOCKER_EXIT"
      }
      ${gate.run}
    `], { env: { ...process.env, CDS_WEB_SMOKE_CONTAINER: 'test-browser', CONTAINER_EXIT: containerExit, DOCKER_EXIT: String(dockerExit) } });
    expect(result.status === 0).toBe(passes);
  });

  it('marks inputs as verified only from a full run, after the commit tags exist', () => {
    const full = workflow.jobs.publish.steps.find(step => step.name === 'Publish the candidate that passed every check')!;
    expect(full.if).toBe("needs.prepare.outputs.reuse != 'true'");
    expect(full.run!.indexOf(':verified-$INPUTS" "')).toBeGreaterThan(full.run!.indexOf(':sha-$GITHUB_SHA"'));
    const restamp = workflow.jobs.publish.steps.find(step => step.name === 'Restamp the verified build for this commit')!;
    expect(restamp.run).not.toMatch(/(?:-t|push) "[^"]*:verified-/);
  });

  it('seeds preview build layers only from a candidate that passed the release gates', () => {
    const build = workflow.jobs['build-and-push'].steps.find(step => step.with?.file === './cds/Dockerfile.preview')!;
    expect(build.with!['cache-from']).toMatch(/^type=registry,ref=ghcr\.io\/.+\/cds-preview:verified-layers$/);
    expect(build.with!['cache-to']).toBe('type=inline');
    const writers = Object.values(workflow.jobs).flatMap(job =>
      job.steps.filter(step => step.run?.includes('cds-preview:verified-layers')));
    expect(writers.map(step => step.name)).toEqual(['Publish the candidate that passed every check']);
    expect(writers[0].run).toContain('-t "$IMAGES/cds-preview:verified-layers" "$IMAGES/cds-preview:candidate-$GITHUB_SHA"');
  });

  it('keeps the stamped revision out of reusable dist assets and the public directories out of the bundle', () => {
    const lines = fs.readFileSync(path.join(repoRoot, 'cds/Dockerfile.dist'), 'utf8').split(/\r?\n/);
    // The GitHub runner's built-in frontend rejected --exclude. Keep the parser pinned at the first byte.
    expect(lines[0]).toBe('# syntax=mirror.gcr.io/docker/dockerfile:1.19.0@sha256:b6afd42430b15f2d2a4c5a02b919e98a525b785b1aaff16747d2f623364e39b6');
    const copies = lines.filter(line => line.startsWith('COPY '));
    expect(copies).toEqual([
      'COPY --link web/dist/tutorials /web-dist/tutorials',
      'COPY --link web/dist/fonts /web-dist/fonts',
      'COPY --link --exclude=fonts --exclude=tutorials --exclude=.build-sha web/dist /web-dist',
      'COPY --link dist /dist',
      'COPY --link web/dist/.build-sha /web-dist/.build-sha',
      'COPY --link cds-prebuilt-manifest.json /manifest.json',
    ]);
  });

  it('uses an optional verified dist layer cache only after the required release tags have succeeded', () => {
    const build = workflow.jobs['build-and-push'].steps.find(step => step.with?.file === './cds/Dockerfile.dist')!;
    expect(build.with!['cache-to']).toBe('type=inline');
    expect(build.with!['cache-from']).toMatch(/^type=registry,ref=ghcr\.io\/.+\/cds-dist:verified-layers$/);
    const writers = Object.values(workflow.jobs).flatMap(job =>
      job.steps.filter(step => step.run?.includes('cds-dist:verified-layers')));
    expect(writers.map(step => step.name)).toEqual(['Publish the candidate that passed every check']);
    const script = writers[0].run!;
    expect(script).toContain('-t "$IMAGES/cds-dist:verified-layers" "$IMAGES/cds-dist:candidate-$GITHUB_SHA"');
    expect(script.indexOf('cds-dist:verified-layers')).toBeGreaterThan(script.lastIndexOf('wait_all "${pids[@]}"'));
  });

  it('reuses unchanged design cover layers from a cache tag that only a fully passed run moves', () => {
    const cover = workflow.jobs['build-and-push'].steps.find(step => step.with?.file === './cds/Dockerfile.design-cover')!;
    expect(cover.with!['cache-to']).toBe('type=inline');
    expect(cover.with!['cache-from']).toMatch(/^type=registry,ref=ghcr\.io\/.+\/cds-design-cover:\$\{\{ needs\.prepare\.outputs\.layers \}\}$/);
    expect(run('prepare')).toContain('layers=layers-$(git rev-parse HEAD:cds/Dockerfile.design-cover)');
    const movers = Object.entries(workflow.jobs).flatMap(([job, { steps }]) =>
      steps.filter(step => step.run?.includes(':$LAYERS"')).map(step => `${job}: ${step.name}`));
    expect(movers).toEqual(['publish: Publish the candidate that passed every check']);
    const full = workflow.jobs.publish.steps.find(step => step.name === 'Publish the candidate that passed every check')!;
    expect(full.run!.indexOf(':$LAYERS"')).toBeGreaterThan(full.run!.indexOf(':verified-$INPUTS"'));
  });
});

describe('parallel build and promotion gates', () => {
  const steps = workflow.jobs['build-and-push'].steps;
  const build = steps.find(step => step.name === 'Build CDS and prefetch the pinned acceptance browser')!;
  const design = steps.find(step => step.name === 'Verify isolated design cover and Chromium handoff')!;
  const promote = workflow.jobs.publish.steps.find(step => step.name === 'Publish the candidate that passed every check')!;
  const check = (run: string, mocks: string, failure: string) => spawnSync('bash', ['-ec', mocks + '\n' + run], {
    cwd: repoRoot, encoding: 'utf8', timeout: 5000,
    env: { ...process.env, FAILURE: failure, GITHUB_SHA: 'commit', IMAGES: 'test', RUNTIME: 'true', INPUTS: 'key', LAYERS: 'layers' },
  });

  it('only prefetches the digest used by the stamped browser gate', () => {
    const digest = build.run!.match(/mcr\.microsoft\.com\/playwright:v[\d.]+-noble@sha256:[a-f0-9]{64}/)?.[0];
    expect(digest).toBeDefined();
    expect(steps.find(step => step.run?.includes('verify-prebuilt-web.sh'))?.run).toContain(digest);
    expect(steps.indexOf(design)).toBeLessThan(steps.findIndex(step => step.name === 'Push design cover candidate'));
  });

  it.each(['', 'pull', 'install', 'chromium', 'backend', 'catalog', 'vitest', 'web'])('requires the browser and the full build (%s)', failure => {
    const result = check(build.run!, `
      docker() { [[ "$1" == pull && "$FAILURE" != pull ]]; }
      pnpm() {
        case "$*" in
          *vitest*) [[ "$FAILURE" != vitest ]] ;;
          *build*) echo "built"; [[ "$FAILURE" != web ]] ;;
          *) [[ "$FAILURE" != install ]] ;;
        esac
      }
      timeout() { [[ "$FAILURE" != chromium ]]; }
      node() { [[ "$FAILURE" != backend ]]; }
      cmp() { [[ "$FAILURE" != catalog ]]; }
    `, failure);
    expect(result.status).toBe(failure ? 1 : 0);
    expect(result.stdout.includes('built')).toBe(['', 'pull', 'web'].includes(failure));
  });

  it.each(['', 'cover', 'handoff'])('waits for both design checks and rejects either failure (%s)', failure => {
    const result = check(design.run!, `
      node() {
        echo "$1"
        case "$1" in
          *cover*) [[ "$2" == test/cds-design-cover:candidate-commit && "$FAILURE" != cover ]] ;;
          *handoff*) [[ "$FAILURE" != handoff ]] ;;
          *) return 99 ;;
        esac
      }
    `, failure);
    expect(result.stdout).toContain('verify-design-cover-container.mjs');
    expect(result.stdout).toContain('verify-design-handoff-browser.mjs');
    expect(result.status).toBe(failure ? 1 : 0);
  });

  it('a dist cache outage cannot block a release or publish a failed candidate', () => {
    const invoke = (failure: string) => check(promote.run!, `
      docker() { echo "$6"; [[ "$6" != *"$FAILURE"* ]]; }
    `, failure);
    const cacheFailure = invoke('cds-dist:verified-layers');
    expect(cacheFailure.status).toBe(0);
    expect(cacheFailure.stdout).toContain('::warning::Could not update the dist build cache');
    const failed = invoke('cds-dist:verified-key');
    expect(failed.status).not.toBe(0);
    expect(failed.stdout).not.toContain('cds-dist:verified-layers');
  });

  it.each(['', 'cds-runtime:sha', 'cds-preview:sha', 'cds-design-cover:sha', 'cds-dist:sha', 'cds-preview:verified-key'])(
    'publishes dist last and waits for every required tag (%s)', failure => {
      const result = check(promote.run!, `
        docker() { echo "$6"; [[ -z "$FAILURE" || "$6" != *"$FAILURE"* ]]; }
      `, failure);
      expect(result.status).toBe(failure ? 1 : 0);
      const tags = result.stdout.trim().split('\n');
      expect(tags.slice(0, 3).sort()).toEqual(['test/cds-design-cover:sha-commit', 'test/cds-preview:sha-commit', 'test/cds-runtime:sha-commit']);
      if (failure.endsWith(':sha') && !failure.startsWith('cds-dist')) {
        expect(tags).toHaveLength(3);
      } else {
        expect(tags[3]).toBe('test/cds-dist:sha-commit');
        if (failure === 'cds-dist:sha') expect(tags).toHaveLength(4);
        else expect(tags.slice(4, 7).every(tag => tag.endsWith(':verified-key'))).toBe(true);
      }
    },
  );
});

it('builds both CDS runtime images with the same Docker Official Image independently of Hub', () => {
  for (const file of ['Dockerfile.preview', 'Dockerfile.design-cover']) {
    const input = fs.readFileSync(path.join(repoRoot, 'cds', file), 'utf8');
    expect(input.match(/^ARG CDS_NODE_BASE=(.+)$/m)?.[1]).toBe('public.ecr.aws/docker/library/node:20-slim');
    expect(input.match(/^FROM (.+)$/m)?.[1]).toBe('${CDS_NODE_BASE}');
  }
  const steps = workflow.jobs['build-and-push'].steps;
  const resolver = steps.find(step => step.id === 'node-base');
  expect(resolver?.run).toContain('mirror.gcr.io/library/node:20-slim');
  expect(resolver?.run).toContain('public.ecr.aws/docker/library/node:20-slim');
  for (const file of ['./cds/Dockerfile.design-cover', './cds/Dockerfile.preview']) {
    const build = steps.find(step => step.with?.file === file);
    expect(build?.with?.['build-args']).toContain('CDS_NODE_BASE=${{ steps.node-base.outputs.image }}');
  }
});
