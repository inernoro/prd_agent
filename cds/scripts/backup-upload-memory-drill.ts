// Run from cds with pnpm exec tsx scripts/backup-upload-memory-drill.ts.
// One synthetic file, a loopback receiver and the real uploader. No R2 account.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { uploadAndVerifyR2Backup } from '../src/services/infra-backup-r2.js';

const MiB = 1024 * 1024;
const size = 512 * MiB;
const directory = await mkdtemp(join(tmpdir(), 'cds-upload-drill-'));
const filePath = join(directory, 'synthetic.bin');
const calls: string[] = [];
const hash = createHash('sha256');
let received = 0;
let digest = '';
let peak = 0;
const sample = () => { peak = Math.max(peak, process.memoryUsage().arrayBuffers); };
const server = createServer((req, res) => {
  if (req.url !== '/local/synthetic.bin') return void res.writeHead(404).end();
  calls.push(String(req.method));
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'content-length': received, 'x-amz-meta-sha256': digest }).end();
    return;
  }
  if (req.method !== 'PUT') return void res.writeHead(405).end();
  req.on('data', chunk => {
    const before = received;
    received += chunk.length;
    hash.update(chunk);
    if (Math.floor(before / MiB) !== Math.floor(received / MiB)) sample();
  });
  req.on('end', () => {
    digest = hash.digest('hex');
    sample();
    res.writeHead(received === size && digest === req.headers['x-amz-meta-sha256'] ? 200 : 400).end();
  });
});

try {
  await writeFile(filePath, '', { mode: 0o600 });
  await truncate(filePath, size);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const start = performance.now();
  const initial = process.memoryUsage().arrayBuffers;
  const result = await uploadAndVerifyR2Backup({
    config: { endpoint: `http://127.0.0.1:${address.port}`, bucket: 'local', prefix: '',
      accessKeyId: 'fixture', secretAccessKey: 'fixture' },
    filePath, fileName: 'synthetic.bin',
  });
  assert.deepEqual(calls, ['PUT', 'HEAD']);
  assert.equal(result.bytes, size);
  assert.equal(result.sha256, digest);
  const extra = Math.max(0, peak - initial);
  console.log(JSON.stringify({ node: process.version, fileMiB: size / MiB, calls,
    elapsedMs: Math.round(performance.now() - start), peakExtraArrayBuffersMiB: Math.ceil(extra / MiB) }));
  // Includes receiver and sender buffers. A redirect clone retains the full file.
  assert(extra < size / 2, 'upload retained at least half the file in ArrayBuffers');
} finally {
  server.closeAllConnections();
  server.close();
  await rm(directory, { recursive: true, force: true });
}
