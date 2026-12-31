import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { isAbsolute } from 'node:path';
import { isHumanSystemOwner, verifiedHumanAccountId } from './human-auth.js';
import { assertUnscopedAdmin, type UnscopedAdminRequest } from './unscoped-admin-guard.js';
import type { PerceptionAction } from '../shared/perception-duty.js';

export async function perceptionOperator(req: unknown) {
  const auth = req as UnscopedAdminRequest & { cdsPrincipal?: unknown; _aiSession?: unknown };
  const id = verifiedHumanAccountId(auth);
  if (!id || !isHumanSystemOwner(auth) || assertUnscopedAdmin(auth) || auth.cdsAccess || auth.cdsPrincipal || auth._aiSession) return null;
  const path = process.env.CDS_PERCEPTION_SOCKET;
  if (!path || !isAbsolute(path)) return null;
  const socket = await lstat(path).catch(() => null);
  if (!socket?.isSocket() || socket.mode & 0o077 || socket.uid !== process.getuid?.()) return null;
  const actor = 'cds.' + createHash('sha256').update('cds/user:' + id).digest('hex').slice(0, 32);
  return { path, actor };
}

/** The only writable channel is a local socket. CDS never mounts the ledger or receives a delivery key. */
export function recordResponse(operator: { path: string; actor: string }, id: string, operation: PerceptionAction, observedAt: number) {
  return new Promise<'recorded' | 'conflict' | 'unavailable'>(resolve => {
    const socket = createConnection(operator.path);
    const deadline = setTimeout(() => socket.destroy(), 2000);
    let result = '';
    socket.setEncoding('utf8');
    socket.once('connect', () => socket.write(JSON.stringify({ case: id, operation, observedAt, actor: operator.actor }) + '\n'));
    socket.on('data', chunk => {
      result += chunk;
      if (result.length > 32 || result.includes('\n')) socket.destroy();
    });
    socket.once('error', () => socket.destroy());
    socket.once('close', () => {
      clearTimeout(deadline);
      resolve(result === 'recorded\n' ? 'recorded' : result === 'conflict\n' ? 'conflict' : 'unavailable');
    });
  });
}
