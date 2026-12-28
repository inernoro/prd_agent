import { expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import { createBootstrapRouter } from '../../src/routes/bootstrap.js';
import type { SkillProxy } from '../../src/services/skill-proxy.js';
import { CDS_SKILL_KEYS } from '../../src/shared/agent-setup.js';

const run = promisify(execFile);
const sha = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

// Guard the whole distribution contract. A Python-only fixture cannot catch drift between
// the live archive, the metadata, the generated shell script and the checked-in installer.
it('公开分发包、旧项目接入脚本和技能清单使用同一版本，保护已有工作区', async () => {
  const repoRoot = path.resolve(process.cwd(), '..');
  const cwd = await mkdtemp(path.join(tmpdir(), 'cds-skill-contract-'));
  const app = express();
  const seen: string[] = [];
  app.use((req, _res, next) => {
    if (req.headers.authorization || req.headers['x-ai-access-key']) seen.push(req.path);
    next();
  });
  app.use('/api', createBootstrapRouter({ repoRoot, cdsUpstream: '', skillProxy: {} as SkillProxy }));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
    const setup = '/api/agent/setup.json?target=system&skills=cds';
    const metadata = await (await fetch(origin + setup)).json();
    const receipt = 'cds/cli/cds-skill-manifest.json';
    const source = JSON.parse(await readFile(path.join(repoRoot, '.claude/skills', receipt), 'utf8'));
    expect(metadata.cliVersion).toBe(source.version);
    expect(source.updateProtocol).toBe('cds-skill-update.v2');
    expect(metadata.existingProjectTask).toBeUndefined();
    expect(metadata.skillPreflight).toMatchObject({ kind: 'cds.bound-project.v1',
      entry: 'skills/cds/scripts/skill-fresh.mjs', args: ['--bound-project'],
      skillsRoot: '.cds/managed-skills/skills' });
    expect(metadata.skillPreflight.guidance).toContain('Git 索引和 HEAD');
    const existing = await (await fetch(origin + '/api/agent/setup.json?target=existing&project=p&skills=cds')).json();
    expect(existing.existingProjectTask).toEqual({
      entry: 'skills/cds/cli/cdscli.py', args: ['project', 'show', 'p'], skillsRoot: '.cds/managed-skills/skills',
    });
    expect(metadata.skillUpdate).toMatchObject({ protocol: 'cds-skill-update.v2', policy: 'reuse-existing',
      installer: 'skills/cds/cli/skill_update.py', archive: '/api/skills/cds-pack/download' });
    const bytes = await (await fetch(origin + metadata.skillUpdate.archive)).arrayBuffer();
    expect(metadata.skillUpdate.sha256).toBe(sha(Buffer.from(bytes)));
    // Exercise exactly the two pinned archive members a legacy /cds Agent
    // receives. Its current working directory must stay the original project.
    const pack = path.join(cwd, 'published.tgz');
    await writeFile(pack, Buffer.from(bytes));
    await run('tar', ['-xzf', pack, '-C', cwd, metadata.skillPreflight.entry, metadata.skillUpdate.installer]);
    for (const member of [metadata.skillPreflight.entry, metadata.skillUpdate.installer]) {
      expect(sha(await readFile(path.join(cwd, member)))).toBe(source.files[member.slice('skills/'.length)]);
    }
    for (const stage of ['connect', 'task']) {
      const url = origin + '/api/agent/setup.md?target=existing&project=p&mission=design-publish&stage=' + stage;
      const guide = await (await fetch(url)).text();
      expect(guide).toContain('Git 索引和 HEAD');
      expect(guide).toContain('Agent 代办升级');
      expect(guide).toContain('skillUpdate.sha256');
      expect(guide).toContain('--bootstrap');
      expect(guide).toContain('stale_cli');
      expect(guide).toContain('existingProjectTask');
      expect(guide).toContain('project show');
      expect(guide).toContain('cds-skill-update.v2');
      expect(guide).toContain('不改写 .agents 和 .claude');
      expect(guide).toContain('0.27.25 遗留改动');
      expect(guide).toContain('保留个人改动与暂存区');
    }

    const base = path.join(cwd, '.agents/skills');
    const credentials = path.join(cwd, '.cds/credentials.json');
    const oldAuth = JSON.stringify({ host: origin, projectId: 'p', projectKey: 'fixture-only' });
    await mkdir(path.dirname(credentials));
    await writeFile(credentials, oldAuth);
    const files: Record<string, string> = {};
    for (const name of CDS_SKILL_KEYS) {
      await mkdir(path.join(base, name), { recursive: true });
      await writeFile(path.join(base, name, 'SKILL.md'), name);
      files[name + '/SKILL.md'] = sha(name);
    }
    const cli = 'cds/cli/cdscli.py';
    const oldCli = 'VERSION = "0.27.23"';
    await mkdir(path.join(base, 'cds/cli'));
    await writeFile(path.join(base, cli), oldCli);
    files[cli] = sha(oldCli);
    await writeFile(path.join(base, receipt), JSON.stringify({ format: 'agent-skills',
      version: '0.27.23', skills: CDS_SKILL_KEYS, files }));
    await writeFile(path.join(base, 'cds/custom.md'), 'keep');
    const script = await (await fetch(origin + '/api/bootstrap/cds-only')).text();
    await writeFile(path.join(cwd, 'install.sh'), script);
    const env = { PATH: process.env.PATH, NO_PROXY: '127.0.0.1', HOME: tmpdir() };
    const launch = () => run('sh', ['install.sh'], { cwd, env, timeout: 15000 });
    const doc = path.join(base, 'cds/SKILL.md');
    await writeFile(doc, 'user changes');
    await expect(launch()).rejects.toMatchObject({ stdout: expect.stringContaining('local-changes') });
    expect(await readFile(doc, 'utf8')).toBe('user changes');
    await writeFile(doc, 'cds');
    expect(JSON.parse((await launch()).stdout).status).toBe('updated');
    expect(JSON.parse((await launch()).stdout).status).toBe('current');
    const managed = path.join(cwd, existing.existingProjectTask.skillsRoot);
    expect(JSON.parse(await readFile(path.join(managed, receipt), 'utf8')).files).toEqual(source.files);
    expect(JSON.parse(await readFile(path.join(base, receipt), 'utf8')).version).toBe('0.27.23');
    expect(await readFile(path.join(base, cli), 'utf8')).toBe(oldCli);
    expect(await readFile(doc, 'utf8')).toBe('cds');
    const result = await run('python3', [path.join(managed, cli), '--version'], { cwd, env });
    expect(result.stdout.trim()).toBe('cdscli ' + source.version);
    expect(await readFile(credentials, 'utf8')).toBe(oldAuth);
    await run('git', ['init', '-q'], { cwd });
    const check = await run(process.execPath, [metadata.skillPreflight.entry, ...metadata.skillPreflight.args],
      { cwd, env: { ...env, CDS_HOST: origin, CDS_PROJECT_ID: 'p' }, timeout: 15000 });
    expect(JSON.parse(check.stdout.split('\n')[0])).toMatchObject({ fresh: true, skillDir: path.join(managed, 'cds') });
    await rename(credentials, credentials + '.original');
    await expect(launch()).rejects.toMatchObject({ stdout: expect.stringContaining('unbound') });
    expect(await readFile(credentials + '.original', 'utf8')).toBe(oldAuth);
    expect(await readFile(path.join(base, 'cds/custom.md'), 'utf8')).toBe('keep');
    await rename(credentials + '.original', credentials);
    await run('git', ['add', '-f', '.cds/credentials.json'], { cwd });
    const blocked = await run(process.execPath, [metadata.skillPreflight.entry, ...metadata.skillPreflight.args],
      { cwd, env, timeout: 15000 });
    expect(JSON.parse(blocked.stdout.split('\n')[0])).toEqual({ fresh: false, reason: 'untrusted-binding' });
    expect(await readFile(credentials, 'utf8')).toBe(oldAuth);
    expect(seen).toEqual([]);
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 45000);
