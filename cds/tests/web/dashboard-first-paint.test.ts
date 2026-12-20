import path from 'node:path';
import { build } from 'esbuild';
import { expect, it } from 'vitest';

it('首次打开分支或接入说明时，不应同步加载上手助手及其动效库', async () => {
  // Trace each entry point without following lazy imports. Keep packages external so the test
  // sees the importing source file even if the library changes its layout.
  const { metafile } = await build({
    entryPoints: ['web/src/main.tsx', 'web/src/pages/BranchListPage.tsx', 'web/src/components/SkillDownloadDialog.tsx'],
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
  expect(graph.some(([file]) => file.endsWith('/SkillDownloadDialog.tsx'))).toBe(true);
  expect(graph.filter(([file]) => file.endsWith('/AgentStarterTab.tsx'))).toHaveLength(0);
  const eagerImports = graph.flatMap(([file, input]) => input.imports
    .filter(item => item.kind !== 'dynamic-import' && /^(?:framer-motion|motion(?:-dom|-utils)?)(?:\/|$)/.test(item.path))
    .map(item => [file, item.path]));
  expect(eagerImports).toEqual([]);
});
