import { execFile } from 'node:child_process';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import type { ServiceRuntimeRef } from '../types.js';
import { assetMimeMatches, publicAssetUrl, type ManifestRule } from './preview-cache-policy.js';

const run = promisify(execFile);
type Docker = (args: string[]) => Promise<string>;
const docker: Docker = async args => (await run('docker', args, {
  timeout: 5000, maxBuffer: 1024 * 1024, encoding: 'utf8',
})).stdout;

export class ManifestError extends Error {}
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new ManifestError(reason);
}

// 旧服务可能只有名称。只在本机核对归属和端口，文件操作始终使用不可复用的完整 ID。
async function inspect(exec: Docker, rule: ManifestRule, runtime: ServiceRuntimeRef, instance: string) {
  const name = runtime.containerName;
  check(/^[a-z0-9][a-z0-9_.-]*$/i.test(name), 'container');
  const format = '[{{json .Id}},{{json .Name}},{{json .State.Running}},{{json .State.StartedAt}},'
    + '{{json .Config.Labels}},{{json .NetworkSettings.Ports}}]';
  const [id, actualName, running, start, labels, ports] = JSON.parse(await exec(['container', 'inspect', '--format', format, name]));
  check(/^[a-f0-9]{64}$/.test(id) && (!runtime.containerId || id === runtime.containerId)
    && actualName === '/' + name && running === true && start
    && labels && (labels['cds.managed'] ?? 'true') === 'true' && (labels['cds.type'] ?? 'app') === 'app'
    && (labels['cds.instance'] ?? instance) === instance
    && labels['cds.project.id'] === rule.projectId && labels['cds.branch.id'] === rule.branchId
    && labels['cds.profile.id'] === rule.profileId && Object.entries(ports ?? {}).some(([key, bindings]) =>
      key.endsWith('/tcp') && Array.isArray(bindings) && bindings.some(b =>
        ['127.0.0.1', '0.0.0.0'].includes(b.HostIp) && b.HostPort === String(runtime.hostPort))), 'ownership');
  return { id: String(id), start: String(start) };
}

function parse(raw: string, { path, key, overrides }: ManifestRule['manifest']) {
  let data;
  try { data = JSON.parse(raw); } catch { throw new ManifestError('manifest'); }
  check(data?.files && typeof data.files === 'object' && !Array.isArray(data.files), 'manifest');
  const assets = [];
  for (const [url, value] of Object.entries(data.files)) {
    // HTML、字体、外部引用等不属于本策略。可缓存类型中任一记录异常则整批作废。
    if (!/\.(?:m?js|css|svg)$/i.test(url)) continue;
    const item = value as { file: string; sha256: string; bytes: number; mime: string };
    const versionKey = overrides?.[url] ?? key;
    check(typeof item?.sha256 === 'string' && /^[0-9a-f]{64}$/.test(item.sha256)
      && typeof item.mime === 'string' && assetMimeMatches(url, item.mime.split(';')[0].trim().toLowerCase())
      && Number.isSafeInteger(item.bytes) && item.bytes >= 0, 'metadata');
    const versioned = publicAssetUrl(url, versionKey, item.sha256);
    check(versioned && typeof item.file === 'string' && /^(?:[\w@~.-]+\/)*[\w@~.-]+$/.test(item.file)
      && !/(^|\/)\.{1,2}(\/|$)/.test(item.file), 'path');
    assets.push({ url: versioned, file: posix.join(posix.dirname(path), item.file), digest: item.sha256, bytes: item.bytes });
  }
  check(assets.length > 0, 'empty');
  return assets;
}

/** 从正在接流量的容器读取。按批校验，不把资源正文或项目环境送入路由表。 */
export async function readPreviewManifest(rule: ManifestRule, runtime: ServiceRuntimeRef, instance: string, exec = docker) {
  const before = await inspect(exec, rule, runtime, instance);
  const deadline = Date.now() + 20_000;
  const command = (...args: string[]) => {
    check(Date.now() < deadline, 'timeout');
    return exec(['exec', before.id, ...args]);
  };
  const raw = await command('cat', rule.manifest.path);
  const assets = parse(raw, rule.manifest);
  for (let i = 0; i < assets.length; i += 64) {
    const batch = assets.slice(i, i + 64);
    const files = batch.map(a => a.file);
    const sums = (await command('sha256sum', ...files)).trimEnd().split('\n');
    const sizes = (await command('wc', '-c', ...files)).trimEnd().split('\n');
    for (const [index, asset] of batch.entries()) {
      const size = sizes[index]?.trim().split(/\s+/);
      check(sums[index] === asset.digest + '  ' + asset.file && size?.[0] === String(asset.bytes)
        && size[1] === asset.file, 'content');
    }
  }
  check(await command('cat', rule.manifest.path) === raw, 'changed');
  const after = await inspect(exec, rule, runtime, instance);
  check(after.id === before.id && after.start === before.start, 'changed');
  return { urls: assets.map(a => a.url), containerId: before.id };
}
