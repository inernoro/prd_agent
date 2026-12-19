/* global process, document, Buffer, console */
/**
 * 把涌现首页那颗核烤成静态图，写进 src/assets/emergence/。改了 hero/engine.ts 或 hero/river.ts 里核的样子以后跑一次。
 * 先起开发服务器，再：node scripts/bake-emergence-core.mjs http://127.0.0.1:8000
 * 图里没有字：字只能是用户那几份材料的原文，烤进图里就成了固定的。
 * 用到 Chrome 和 e2e 里装好的 playwright，用 CHROME_PATH、PLAYWRIGHT_PATH 可以另指。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), out = path.join(root, 'src/assets/emergence');
const { chromium } = await import(process.env.PLAYWRIGHT_PATH ? pathToFileURL(process.env.PLAYWRIGHT_PATH).href : pathToFileURL(path.join(root, '../e2e/node_modules/@playwright/test/index.mjs')).href);
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH, args: ['--enable-gpu', '--ignore-gpu-blocklist', ...(process.platform === 'win32' ? ['--use-angle=d3d11'] : [])] });
const page = await browser.newPage();
page.on('console', msg => { if (msg.text().startsWith('星尘遮挡')) console.log(msg.text()); });
await page.goto(process.argv[2] ?? 'http://127.0.0.1:8000');
const images = await page.evaluate(async () => {
  const at = '/src/pages/emergence/workbench/hero/', { Runner } = await import(`${at}engine.ts`), { createRiver } = await import(`${at}river.ts`);
  const FAR = { x0: -9e3, y0: -9e3, x1: -8e3, y1: -8e3 };
  /** side 是画面边长，r 是核的半径，icon 是只画贴着核的一小圈，launch 到 1 时光尘已经落完 */
  const shoot = ({ side, r, dpr, icon, launch = 0, phone = false, clear = false, quality = 0.86 }) => {
    const canvas = document.createElement('canvas'), mid = side / 2, sig = { time: 23.5, intro: 1, pointer: { x: 0, y: 0, on: 0 }, near: 0, typing: 0, fed: 0, press: 0, bloom: 0, launch, still: true };
    const layout = { w: side, h: side, phone, icon, core: { x: mid, y: mid, r }, field: icon ? mid : side * 0.45, quiet: [icon ? FAR : { ...FAR, x1: mid - r * 3.9 }, FAR], source: { x: 0, y: mid } };
    // 先留一份只有星面、尚未叠加粒子的同一帧。星面自身的对流亮斑不能当成穿透的远侧粒子。
    const body = document.createElement('canvas'), base = body.getContext('2d');
    const runner = new Runner({ canvas, still: true, startAt: 23.5, fixedDpr: dpr, layout: () => layout, signals: () => sig, onFirstFrame() {}, create: stage => {
      const render = stage.renderer.render.bind(stage.renderer);
      stage.renderer.render = options => {
        render(options);
        if (!icon && !launch && options.clear !== false) {
          body.width = canvas.width; body.height = canvas.height;
          base.drawImage(canvas, 0, 0);
        }
      };
      return createRiver(stage, 'sans-serif');
    } });
    runner.render(0);
    const px = Math.round(side * dpr), pic = document.createElement('canvas'), ctx = pic.getContext('2d'); pic.width = pic.height = px; ctx.drawImage(canvas, 0, 0);
    if (!icon && !launch) {
      // 在球面内对称取样，避开日冕，比较叠加星尘前后的蓝通道。
      const radius = r * .9 * dpr, center = Math.floor(px / 2), pixels = ctx.getImageData(0, 0, px, px).data;
      if (body.width !== canvas.width || body.height !== canvas.height) throw new Error('未取得同一尺寸的星面');
      const before = base.getImageData(0, 0, px, px).data;
      const sparkles = direction => {
        let hits = 0;
        for (let y = Math.round(radius * .5); y < radius * .83; y++) {
          for (let x = -Math.floor(radius * .4); x <= radius * .4; x++) {
            const i = ((center + y * direction) * px + center + x) * 4 + 2;
            if (pixels[i] > before[i] + 12) hits++;
          }
        }
        return hits;
      };
      const front = sparkles(1), back = sparkles(-1);
      console.log('星尘遮挡', phone ? '手机' : '桌面', front, back);
      if (front < 10 || back > front * .1) throw new Error(`${phone ? '手机' : '桌面'}星尘遮挡异常，近侧 ${front}，远侧 ${back}`);
    }
    if (clear) {
      /* 画布是不透明的深色底。把底色减掉换成透明度，放到任何底上都不露方框，光晕照样是加上去的 */
      const img = ctx.getImageData(0, 0, px, px), d = img.data, bg = [20, 20, 24];
      for (let i = 0; i < d.length; i += 4) {
        const x = (i / 4) % px - px / 2 + 0.5, y = Math.floor(i / 4 / px) - px / 2 + 0.5, fade = Math.min(1, Math.max(0, (px / 2 - Math.hypot(x, y)) / (px * 0.06)));
        const a = Math.min(1, Math.max(0, 1.04 * Math.max(...[0, 1, 2].map(c => (d[i + c] - bg[c] - 3) / (255 - bg[c])))));
        for (let c = 0; c < 3; c++) d[i + c] = a > 0 ? Math.min(255, (d[i + c] - bg[c] * (1 - a)) / a) : 0;
        d[i + 3] = Math.round(a * fade * 255);
      }
      ctx.putImageData(img, 0, 0);
    }
    runner.dispose();
    return pic.toDataURL('image/webp', quality);
  };
  return {
    /* 边长是核直径的 4.3 倍，和 Hero.tsx 的 SPAN 同一个数 */
    river: shoot({ side: 860, r: 100, dpr: 1.4, icon: false, quality: 0.8 }),
    'river-phone': shoot({ side: 464.4, r: 54, dpr: 2, icon: false, phone: true, quality: 0.8 }),
    /* 星的半径占半边的 0.34 */
    core: shoot({ side: 400, r: 68, dpr: 1.6, icon: true, clear: true, quality: 0.74 }),
    'core-small': shoot({ side: 110, r: 18.7, dpr: 2, icon: true, clear: true }),
    /* 光尘落完以后的那颗星，半径占半边的一半。首页里星体是按钮半径的九成 */
    star: shoot({ side: 360, r: 100, dpr: 1.4, icon: false, launch: 1, clear: true, quality: 0.78 }),
  };
});
await browser.close();
mkdirSync(out, { recursive: true });
for (const [name, url] of Object.entries(images)) {
  const data = Buffer.from(url.split(',')[1], 'base64');
  writeFileSync(path.join(out, `${name}.webp`), data);
  console.log(name, `${(data.length / 1024).toFixed(0)} KB`);
}
