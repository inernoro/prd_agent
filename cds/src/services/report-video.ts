import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { parseFragment, type DefaultTreeAdapterMap } from 'parse5';
import { marked } from 'marked';

type Element = DefaultTreeAdapterMap['element'];
const hasSource = (el: Element) => el.attrs.some(({ name, value }) => name === 'src' && value.trim());
export const mayContainVideo = (content: string) => /<video[\s/>]/i.test(content);

/** 只识别正文中的播放器，忽略脚本、注释、示例文本和单独的海报。 */
export function reportHasVideo(content: string, format: 'html' | 'md' = 'html'): boolean {
  if (!mayContainVideo(content)) return false;

  // 与阅读页一样先渲染 Markdown。代码围栏和行内代码中的标签是示例。
  const html = format === 'md' ? marked.parse(content, { async: false, gfm: true }) : content;
  const pending = parseFragment(html).childNodes;
  while (pending.length) {
    const node = pending.pop()!;
    if (!('tagName' in node)) continue;
    if (node.tagName === 'video' && (hasSource(node) || node.childNodes.some(
      child => 'tagName' in child && child.tagName === 'source' && hasSource(child),
    ))) return true;
    for (const child of node.childNodes) pending.push(child);
  }
  return false;
}

// 同时限制浏览、编辑和回填占用的解析线程数，避免批量导出时为每份正文同时建线程。
const waiting: Array<() => void> = [];
let running = 0;

export async function reportHasVideoAsync(content: string, format: 'html' | 'md'): Promise<boolean> {
  if (!mayContainVideo(content)) return false;
  if (content.length < 32_768) return reportHasVideo(content, format);
  if (running < 2) running++;
  else await new Promise<void>(resolve => waiting.push(resolve));
  try {
    return await parseInWorker(content, format);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

async function parseInWorker(content: string, format: 'html' | 'md'): Promise<boolean> {
  const options = { workerData: { content, format }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 160 } };
  let worker: Worker;
  if (import.meta.url.endsWith('.ts')) {
    const api = createRequire(import.meta.url).resolve('tsx/esm/api');
    const entry = new URL('./report-video-worker.ts', import.meta.url).href;
    const loader = `require(${JSON.stringify(api)}).tsImport(${JSON.stringify(entry)}, { parentURL: ${JSON.stringify(import.meta.url)} });`;
    worker = new Worker(loader, { ...options, eval: true });
  } else {
    worker = new Worker(new URL('./report-video-worker.js', import.meta.url), options);
  }
  try {
    return await new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('video detection timed out')), 5000);
      worker.once('message', value => typeof value === 'boolean' ? resolve(value) : reject(new Error('invalid detection')));
      worker.once('error', reject);
      worker.once('exit', () => { clearTimeout(timer); reject(new Error('video worker stopped')); });
    });
  } finally {
    await worker.terminate();
  }
}
