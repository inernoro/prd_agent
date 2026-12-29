import assert from 'node:assert/strict';
import { loadPlaywright } from '../../.claude/skills/create-visual-test-to-kb/scripts/playwright-runtime.mjs';
import {
  clickWithPointer, installRecordingPointer,
} from '../../.claude/skills/create-visual-test-to-kb/scripts/recording-pointer.mjs';

const { chromium, devices } = loadPlaywright();
const browser = await chromium.launch({
  args: ['--no-sandbox'],
  executablePath: process.env.ACC_BROWSER_EXECUTABLE || undefined,
});
const canvasSelector = 'canvas[data-recording-pointer]';
const fixture = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
  <body style="min-height:1200px">
    <button style="position:absolute;left:60%;top:940px;width:100px;height:52px">提交</button>
    <script>
      window.moves = [];
      window.press = null;
      addEventListener('pointermove', (event) => {
        window.moves.push([event.clientX, event.clientY]);
      });
      document.querySelector('button').addEventListener('pointerdown', (event) => {
        window.press = { x:event.clientX, y:event.clientY, type:event.pointerType, trusted:event.isTrusted };
      });
      document.querySelector('button').addEventListener('click', () => {
        document.querySelector('button').textContent = '已提交';
      });
    </script>
  </body>`;

async function exercise(options, touch) {
  const context = await browser.newContext(options);
  await installRecordingPointer(context, { touch });
  const page = await context.newPage();
  const url = 'http://localhost:32145/recording-pointer-test';
  await page.route(url, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: fixture }));
  await page.goto(url);
  await page.evaluate((selector) => {
    function sampleTrail(canvas) {
      let coolTrailPixels = 0;
      let violetTrailPixels = 0;
      const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      for (let i = 0; i < pixels.length; i += 4) {
        const r = pixels[i];
        const g = pixels[i + 1];
        const b = pixels[i + 2];
        const a = pixels[i + 3];
        if (a <= 60) continue;
        // Cool cyan/indigo tail stop (#38bdf8 / #6366f1)
        if (b - r > 35 && g > 85) coolTrailPixels++;
        // Violet/rose head stop (#a855f7 / #f472b6)
        if (r > 135 && b > 150 && r + b - 2 * g > 70) violetTrailPixels++;
      }
      const tracePixels = coolTrailPixels + violetTrailPixels;
      return { tracePixels, coolTrailPixels, violetTrailPixels };
    }

    // 移动轨迹会自然消退。取第六次真实鼠标移动后的同一帧，避免把减速、
    // 到位停顿和驱动延迟都计入轨迹寿命。点击圈则仍由真实按下事件取样。
    let moved = 0;
    let inMotion;
    window.addEventListener('pointermove', (event) => {
      if (!event.isTrusted || event.pointerType !== 'mouse' || ++moved !== 6) return;
      requestAnimationFrame(() => {
        const canvas = document.querySelector(selector);
        if (canvas && !window.press) inMotion = sampleTrail(canvas);
      });
    });

    function sample() {
      const canvas = document.querySelector(selector);
      const { x, y, type, trusted } = window.press;
      const dpr = devicePixelRatio;
      const radius = 26 * dpr;
      const centerX = Math.round(x * dpr);
      const centerY = Math.round(y * dpr);
      const { data } = canvas.getContext('2d').getImageData(centerX - radius, centerY - radius, radius * 2, radius * 2);
      let ringPixels = 0;
      let sumX = 0;
      let sumY = 0;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const a = data[i + 3];
        if (a < 110) continue;
        const isAmberRing = r >= 225 && g >= 135 && b <= 155;
        if (!isAmberRing) continue;
        ringPixels++;
        sumX += (i / 4) % (radius * 2) - radius;
        sumY += Math.floor(i / 4 / (radius * 2)) - radius;
      }
      const { tracePixels, coolTrailPixels, violetTrailPixels } = type === 'touch'
        ? sampleTrail(canvas)
        : inMotion ?? { tracePixels: 0, coolTrailPixels: 0, violetTrailPixels: 0 };
      window.recordingSample = {
        type, trusted, ringPixels, tracePixels, coolTrailPixels, violetTrailPixels, x, y,
        ringOffset: Math.hypot(sumX, sumY) / Math.max(1, ringPixels) / dpr,
        moves: window.moves.length,
        mouseX: canvas.dataset.mouseX,
        mouseY: canvas.dataset.mouseY,
        hit: document.elementFromPoint(x, y) === document.querySelector('button'),
        scrollY,
      };
    }
    // Sample before driver latency can fade the marker.
    window.addEventListener('pointerdown', () => requestAnimationFrame(sample), { once: true });
  }, canvasSelector);
  if (!touch) await page.mouse.move(25, 30);
  await clickWithPointer(page, page.getByRole('button', { name: '提交', exact: true }));
  await page.getByRole('button', { name: '已提交', exact: true }).waitFor();
  await page.waitForFunction(() => window.recordingSample);
  const result = await page.evaluate(() => window.recordingSample);
  assert(result.trusted);
  assert(result.scrollY > 0);
  assert(result.hit);
  assert.equal(result.type, touch ? 'touch' : 'mouse');
  assert(result.ringPixels > 12, JSON.stringify(result));
  assert(result.ringOffset < 1.5, JSON.stringify(result));
  if (touch) {
    assert.equal(result.tracePixels, 0);
    assert.equal(result.mouseX, undefined);
    assert.equal(result.mouseY, undefined);
  } else {
    assert(result.moves >= 8);
    assert(result.coolTrailPixels > 10, `expected cool cyan/indigo gradient tail pixels: ${JSON.stringify(result)}`);
    assert(result.violetTrailPixels > 10, `expected warm violet/rose gradient head pixels: ${JSON.stringify(result)}`);
    assert(result.tracePixels > 30, JSON.stringify(result));
    assert.equal(Number(result.mouseX), result.x);
    assert.equal(Number(result.mouseY), result.y);
  }
  await context.close();
  console.log(touch ? '触控：触点居中且实际命中按钮' : '桌面：移动事件可追踪，箭头尖端和点击圈命中按钮');
}

try {
  await exercise({ viewport: { width: 800, height: 540 }, deviceScaleFactor: 2 }, false);
  await exercise(devices['iPhone 13'], true);
} finally {
  await browser.close();
}
