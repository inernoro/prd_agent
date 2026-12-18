/** 仅供隔离预览。CDS 授予浏览器短时、单项目的读取权。读进程不加载 CDS 账号库或签名密钥。 */
import { createHash, randomBytes } from 'node:crypto';
import { readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Request, Response } from 'express';
import { readBrowserCookie } from './browser-session-cookies.js';
import { isHumanSystemOwner } from './human-auth.js';
import { isPreviewInstance } from './preview-instance.js';
import { plainLabel } from './monitor-discovery.js';

export const permitLifetime = 6 * 60_000;
const cookie = 'cds_monitor_preview';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
interface Policy {
  instance: string;
  origin: string;
  projectId: string;
  projectName: string;
  environment: 'staging' | 'preview';
  generation: string;
  validUntil: number;
}
export interface ReaderSettings { directory: string; instance: string }

export function readerSettings(env = process.env): ReaderSettings | undefined {
  const directory = env.CDS_MONITOR_ACCESS_DIR, instance = env.CDS_MONITOR_READER_INSTANCE;
  if (isPreviewInstance(env) && directory && instance) return { directory, instance };
}

async function policy(settings: ReaderSettings, req: Request, now: number) {
  const p: Policy = JSON.parse(await readFile(join(settings.directory, 'policy.json'), 'utf8'));
  const url = new URL(p.origin);
  const local = ['127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.origin !== p.origin || (url.protocol !== 'https:' && (!local || url.protocol !== 'http:'))
    || req.headers.host !== url.host || p.instance !== settings.instance
    || !plainLabel(p.projectName) || !plainLabel(p.projectId) || !plainLabel(p.generation)
    || !['staging', 'preview'].includes(p.environment)
    || !Number.isSafeInteger(p.validUntil) || p.validUntil <= now || p.validUntil > now + 15 * 60_000) return;
  // 刷新授权有效期不改变作用域；账号或项目调整必须更换 generation。
  const scope = hash(JSON.stringify([p.instance, url.origin, p.environment, p.projectId, p.generation]));
  return { ...p, scope, secure: url.protocol === 'https:' };
}

function current(req: Request, directory: string) {
  const token = readBrowserCookie(req.headers.cookie, cookie);
  if (token && /^[0-9a-f]{64}$/.test(token)) return join(directory, hash(token) + '.permit');
}

export async function readPermit(req: Request, settings: ReaderSettings, now = Date.now()) {
  const path = current(req, settings.directory);
  if (!path) return;
  try {
    const p = await policy(settings, req, now);
    if (!p) return;
    const grant = JSON.parse(await readFile(path, 'utf8'));
    if (grant.scope !== p.scope || !Number.isSafeInteger(grant.issued) || grant.issued > now ||
        grant.issued + permitLifetime <= now) return;
    return { projectId: p.projectId, projectName: p.projectName, environment: p.environment,
      until: Math.min(p.validUntil, grant.issued + permitLifetime) };
  } catch { return; }
}

export async function forgetPermit(req: Request, res: Response, settings: ReaderSettings) {
  const file = current(req, settings.directory);
  if (!file) return;
  res.clearCookie(cookie, { path: '/' });
  await unlink(file).catch(() => undefined);
}

// 只有 CDS 写入授权目录。系统账号更换凭据或全端退出时，立即作废其他浏览器的授权。
export async function clearReadPermits(settings: ReaderSettings, expiredOnly = false) {
  const files = await readdir(settings.directory).catch(() => [] as string[]);
  for (const name of files) {
    if (!/^[a-f0-9]{64}\.permit$/.test(name)) continue;
    const path = join(settings.directory, name);
    if (expiredOnly) {
      const file = await stat(path).catch(() => null);
      if (!file || Date.now() - file.mtimeMs < permitLifetime) continue;
    }
    await unlink(path).catch(() => undefined);
  }
}

// 主站授权走原有中间件，不能从查询参数、项目 Key 或公开演示请求签发。
export async function grantMonitorRead(req: Request, res: Response, settings = readerSettings(), now = Date.now()) {
  if (!settings || !isHumanSystemOwner(req) || !(req as Request & { _cdsBasicHumanAuth?: boolean })._cdsBasicHumanAuth) return;
  try {
    const p = await policy(settings, req, now);
    if (!p) return;
    const old = await readPermit(req, settings, now);
    if (old && old.until - now > permitLifetime - 60_000) return old.until;
    if (!old) void clearReadPermits(settings, true);
    const id = randomBytes(32).toString('hex');
    const until = Math.min(p.validUntil, now + permitLifetime);
    await writeFile(join(settings.directory, hash(id) + '.permit'), JSON.stringify({ scope: p.scope, issued: now }),
      { mode: 0o600, flag: 'wx' });
    await forgetPermit(req, res, settings);
    res.cookie(cookie, id, { path: '/', httpOnly: true, sameSite: 'lax', secure: p.secure, maxAge: until - now });
    return until;
  } catch { return; } // 只读通道故障不能让原有监控摘要失败。
}
