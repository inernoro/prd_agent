import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { runBrowserFilmExport } from '../dist/engine/browser-film-export.js';

const executablePath = process.env.DESIGN_RUNTIME_BROWSER_EXECUTABLE_PATH;
const expectedVersion = process.env.DESIGN_RUNTIME_BROWSER_VERSION;
if (!executablePath || !expectedVersion) {
  throw new Error('browser image smoke requires executable path and expected version');
}

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ['--disable-dev-shm-usage', '--no-sandbox'],
});

try {
  if (browser.version() !== expectedVersion) {
    throw new Error(`unexpected Chromium version: ${browser.version()}`);
  }

  for (const viewport of [
    { name: 'desktop', width: 1440, height: 900 },
    { name: 'mobile', width: 390, height: 844 },
  ]) {
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    await page.setContent('<!doctype html><html><body><main>browser-ready</main></body></html>');
    const measured = await page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
      text: document.querySelector('main')?.textContent,
    }));
    await context.close();
    if (measured.width !== viewport.width
      || measured.height !== viewport.height
      || measured.text !== 'browser-ready') {
      throw new Error(`failed ${viewport.name} viewport smoke`);
    }
    console.log(`[browser-image-smoke] ${viewport.name} ${measured.width}x${measured.height}: PASS`);
  }
} finally {
  await browser.close();
}

// 使用镜像里的实际取帧进程。仅检查普通页面无法发现 sandbox 子文档崩溃。
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'map-cover-smoke-'));
try {
  const html = `<!doctype html><script>
    window.onmessage = async ({ data }) => {
      if (data.type !== 'map-film-frame') return;
      const canvas = document.createElement('canvas');
      canvas.width = 480; canvas.height = 270;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 480, 270);
      ctx.fillStyle = 'black';
      for (let x = 0; x < 480; x += 16) ctx.fillRect(x, 0, 6, 270);
      const bitmap = await createImageBitmap(canvas);
      parent.postMessage({ type: 'map-film-bitmap', id: data.id, bitmap }, '*', [bitmap]);
    };
    parent.postMessage({ type: 'map-film-ready' }, '*');
  </script>`;
  const cover = await runBrowserFilmExport({ html, coverTimes: [0] }, work,
    { uid: process.getuid(), gid: process.getgid(), home: os.homedir() }, AbortSignal.timeout(30_000));
  const image = fs.readFileSync(cover);
  if (image.length < 24 || image.toString('ascii', 0, 4) !== 'RIFF' || image.toString('ascii', 8, 12) !== 'WEBP') {
    throw new Error('sandboxed cover did not produce a WebP image');
  }
  console.log('[browser-image-smoke] sandboxed film cover: PASS');
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
