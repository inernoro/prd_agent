import path from 'node:path';
import { build } from 'esbuild';
import { expect, it } from 'vitest';

it('首次打开分支时，入口和分支路由都不应同步引入按需面板的动画库', async () => {
  // Trace the two entry points together. Keep packages external so the test
  // sees the importing source file even if the library changes its layout.
  const { metafile } = await build({
    entryPoints: ['web/src/main.tsx', 'web/src/pages/BranchListPage.tsx'],
    alias: { '@': path.resolve('web/src') },
    outdir: 'out', write: false, bundle: true, format: 'esm', metafile: true,
    packages: 'external', jsx: 'automatic',
    loader: { '.css': 'empty', '.svg': 'empty', '.webp': 'empty' },
    plugins: [{
      name: 'skip-lazy-imports',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, args =>
          args.kind === 'dynamic-import' ? { external: true } : undefined);
      },
    }],
  });

  const graph = Object.entries(metafile.inputs);
  expect(graph.some(([file]) => file.endsWith('/AppShell.tsx'))).toBe(true);
  const eagerImports = graph.flatMap(([file, input]) => input.imports
    .filter(item => item.kind !== 'dynamic-import' && /^(?:framer-motion|motion(?:-dom|-utils)?)(?:\/|$)/.test(item.path))
    .map(item => [file, item.path]));
  expect(eagerImports).toEqual([]);
});
