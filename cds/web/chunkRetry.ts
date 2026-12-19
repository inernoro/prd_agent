import path from 'node:path';
import type { Plugin } from 'vite';

// Emitted after the original dynamic imports so Vite can still associate each
// import with its preloads and styles. Only the build supplies the target URL.
const retry = `
function __cdsRetryChunkOn400(error, file) {
  if (!(error instanceof TypeError) || typeof performance.getEntriesByName !== 'function') throw error;
  const url = new URL(file, import.meta.url);
  // Chromium may hide error bodies. A 400 here identifies the failed module
  // request, not the contents or the source of the error.
  const entry = performance.getEntriesByName(url.href, 'resource').at(-1);
  if (url.origin !== location.origin || !/^[/]assets[/][A-Za-z0-9_.$-]+-[A-Za-z0-9_-]{8}[.]js$/.test(url.pathname) ||
      entry?.responseStatus !== 400 ||
      (entry.initiatorType !== 'script' && entry.initiatorType !== 'link')) throw error;
  url.searchParams.set('cds-retry', '1');
  return import(url.href);
}
`;

/** Only literal imports of other emitted chunks are eligible. Never import an
 * address parsed from a network error, a response, or the resource timeline. */
export function retryChunkOn400(): Plugin {
  return {
    name: 'cds-retry-chunk-on-400',
    apply: 'build',
    renderChunk(code, chunk, output) {
      if (output.format !== 'es' || !chunk.dynamicImports.length) return null;
      const targets = new Set(chunk.dynamicImports);
      const edits: { at: number; file: string }[] = [];
      const visit = (node: unknown): void => {
        if (!node || typeof node !== 'object') return;
        if ('type' in node && node.type === 'ImportExpression') {
          const { source, end } = node as { source?: { type: string; value: unknown }; end?: number };
          if (source?.type !== 'Literal' || typeof source.value !== 'string' || !end) return;
          const file = source.value;
          // At render time Rollup's hash still contains a placeholder.
          if (file.startsWith('./') && file.endsWith('.js') && !file.slice(2).includes('/')
            && targets.has(path.posix.join(path.posix.dirname(chunk.fileName), file))) {
            edits.push({ at: end, file });
          }
          return;
        }
        for (const child of Object.values(node)) visit(child);
      };
      visit(this.parse(code));
      if (!edits.length) return null;
      if (code.includes('__cdsRetryChunkOn400')) this.error('CDS 分片重试函数名称冲突');
      for (const { at, file } of edits.sort((a, b) => b.at - a.at)) {
        code = code.slice(0, at) + '.catch(error=>__cdsRetryChunkOn400(error,' + JSON.stringify(file) + '))' + code.slice(at);
      }
      return { code: code + retry, map: null };
    },
  };
}
