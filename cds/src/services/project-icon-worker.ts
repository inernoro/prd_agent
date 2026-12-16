import { parentPort } from 'node:worker_threads';
import { inspectProjectIcon } from './project-icon.js';

const port = parentPort;
if (port) {
  port.on('message', async ({ id, args }: { id: number; args: Parameters<typeof inspectProjectIcon> }) => {
    const value = await inspectProjectIcon(...args).catch(() => undefined);
    port.postMessage({ id, value });
  });
}
