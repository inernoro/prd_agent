// 在 prd-admin 运行 node scripts/eclipse/bake.mjs。仅重新设计素材时需要，无需启动项目服务。
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';

const output = new URL('../../src/assets/eclipse/', import.meta.url);
const playwright = process.env.PLAYWRIGHT_PATH
  ? pathToFileURL(process.env.PLAYWRIGHT_PATH)
  : new URL('../../../e2e/node_modules/@playwright/test/index.mjs', import.meta.url);
const { chromium } = await import(playwright.href);
const bundle = await build({
  configFile: false,
  logLevel: 'error',
  publicDir: false,
  build: {
    write: false,
    lib: {
      entry: fileURLToPath(new URL('./art.ts', import.meta.url)),
      name: 'EclipseArt',
      formats: ['iife'],
    },
  },
});
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
try {
  await mkdir(output, { recursive: true });
  const page = await browser.newPage();
  await page.addScriptTag({ content: bundle[0].output[0].code });
  const images = await page.evaluate(() => {
    const webp = (canvas, quality) => canvas.toDataURL('image/webp', quality);
    return {
      switch: webp(EclipseArt.switches(), 0.91),
      sparks: webp(EclipseArt.trails(false), 0.81),
      drift: webp(EclipseArt.trails(true), 0.78),
      stars: webp(EclipseArt.starlight(), 0.84),
    };
  });
  for (const [name, image] of Object.entries(images)) {
    if (!image.startsWith('data:image/webp;base64,')) throw new Error('浏览器不能编码 WebP');
    await writeFile(new URL(name + '.webp', output), Buffer.from(image.split(',')[1], 'base64'));
  }
} finally {
  await browser.close();
}
