#!/usr/bin/env node
// Optional entrypoint for one CDS Self source preview. Never imported from the CDS server.
// Use the existing source build, replacing only the final "node dist/index.js" command.
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { target } from './map.mjs';

const checkout = fileURLToPath(new URL('..', import.meta.url));
export function previewPlan(env, root = checkout) {
  if (env.CDS_PREVIEW_INSTANCE !== '1' || env.CDS_STORAGE_MODE !== 'json') {
    throw new Error('An isolated CDS Self JSON preview is required');
  }
  const { origin, branch, revision } = target(env);
  const controller = { ...env, CDS_REPO_ROOT: root, CDS_PERCEPTION_TARGET: branch + '@' + revision };
  for (const key of Object.keys(controller)) if (key.startsWith('PERCEPTION_')) delete controller[key];
  // Do not pass the controller's user, cookies, project environment or deployment credentials to the observer.
  const observer = {
    PERCEPTION_MAP_ORIGIN: origin,
    PERCEPTION_MAP_BRANCH: branch,
    PERCEPTION_MAP_SHA: revision,
    PERCEPTION_STATE: path.join(root, '.cds', 'perception'),
  };
  if (env.PERCEPTION_MAP_READ_TOKEN !== undefined) observer.PERCEPTION_MAP_READ_TOKEN = env.PERCEPTION_MAP_READ_TOKEN;
  // A managed outbound proxy may be needed in a restricted runner. Do not forward
  // credentials embedded in a proxy URL or arbitrary Node runtime options.
  if (env.NODE_USE_ENV_PROXY === '1' && env.HTTPS_PROXY) {
    const proxy = new URL(env.HTTPS_PROXY);
    if (
      !['http:', 'https:'].includes(proxy.protocol) ||
      proxy.username ||
      proxy.password ||
      proxy.pathname !== '/' ||
      proxy.search ||
      proxy.hash
    )
      throw new Error('Unsupported preview proxy configuration');
    observer.NODE_USE_ENV_PROXY = '1';
    observer.HTTPS_PROXY = proxy.origin;
    if (env.NO_PROXY) observer.NO_PROXY = env.NO_PROXY;
    if (env.NODE_EXTRA_CA_CERTS) observer.NODE_EXTRA_CA_CERTS = env.NODE_EXTRA_CA_CERTS;
  }
  return [
    { name: 'perception', cwd: root, script: 'perception/live.mjs', env: observer },
    { name: 'cds', cwd: path.join(root, 'cds'), script: 'dist/index.js', env: controller },
  ];
}

// A restarting web process must never reset an active incident or its sampling clock.
export function supervise(plan, launch = spawn) {
  const children = new Set();
  const timers = new Set();
  let closing = false;
  const start = (job, failures = 0) => {
    if (closing) return;
    const began = Date.now();
    const child = launch(process.execPath, [job.script], {
      cwd: job.cwd,
      env: job.env,
      stdio: ['ignore', 'inherit', 'inherit'],
      shell: false,
    });
    children.add(child);
    child.once('error', () => console.error(job.name + ' process failed'));
    child.once('close', () => {
      children.delete(child);
      if (closing) return;
      const next = Date.now() - began >= 60_000 ? 0 : failures;
      const ms = Math.min(30_000, 2_000 * 2 ** Math.min(next, 4));
      console.warn(job.name + ' stopped. Restart in ' + ms + ' ms.');
      const timer = setTimeout(() => {
        timers.delete(timer);
        start(job, next + 1);
      }, ms);
      timers.add(timer);
    });
  };
  for (const job of plan) start(job);
  return () => {
    if (closing) return;
    closing = true;
    for (const timer of timers) clearTimeout(timer);
    for (const child of children) child.kill('SIGTERM');
    setTimeout(() => {
      for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    }, 15_000).unref();
  };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const stop = supervise(previewPlan(process.env));
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
