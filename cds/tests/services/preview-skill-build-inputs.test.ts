import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { CDS_SKILL_KEYS } from '../../src/shared/agent-setup.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const workflow = yaml.load(fs.readFileSync(path.join(repoRoot, '.github/workflows/cds-prebuilt.yml'), 'utf8')) as {
  on: { push: { paths: string[] } };
  jobs: Record<string, { if?: string; needs?: string | string[]; steps: Array<{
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
    expect(steps[publishIndex].run).toBe(`docker push ${image}`);
  });
});

describe('verified build reuse', () => {
  const run = (job: string) => workflow.jobs[job].steps.map(step => step.run ?? '').join('\n');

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

  it('marks inputs as verified only from a full run, after the commit tags exist', () => {
    const full = workflow.jobs.publish.steps.find(step => step.name === 'Publish the candidate that passed every check')!;
    expect(full.if).toBe("needs.prepare.outputs.reuse != 'true'");
    expect(full.run!.indexOf(':verified-$INPUTS" "')).toBeGreaterThan(full.run!.indexOf(':sha-$GITHUB_SHA"'));
    const restamp = workflow.jobs.publish.steps.find(step => step.name === 'Restamp the verified build for this commit')!;
    expect(restamp.run).not.toMatch(/(?:-t|push) "[^"]*:verified-/);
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
