// The widget owns the artwork. Only its rest frame is needed on static surfaces.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
const asset = name => new URL('../' + name, import.meta.url);
const shader = await readFile(asset('src/widget-v13/cds-hole.js'), 'utf8');
const panel = await readFile(asset('src/widget-v13/cds-panel.css'), 'utf8');
const target = asset('src/shared/cds-hole.ts');
const hash = value => createHash('sha256').update(value).digest('hex');
function moduleSource(png) {
  return [
    '// Generated from widget-v13 by pnpm brand:sync. Do not edit.',
    'export const cdsHoleShaderHash = ' + JSON.stringify(hash(shader)) + ';',
    'export const cdsHoleStyleHash = ' + JSON.stringify(hash(panel)) + ';',
    'export const cdsHoleImageHash = ' + JSON.stringify(hash(png)) + ';',
    'export const cdsHoleImage = ' + JSON.stringify(png) + ';',
    '',
  ].join('\n');
}

if (process.argv.includes('--check')) {
  const source = await readFile(target, 'utf8');
  const png = source.match(/export const cdsHoleImage = "(data:image\/png;base64,[A-Za-z0-9+/=]+)";/)?.[1];
  if (!png || source !== moduleSource(png)) throw Error('CDS 图标与浮窗源文件不一致，请运行 pnpm -C cds brand:sync');
  process.exit(0);
}

const { chromium } = await import('playwright');
const browser = await chromium.launch({ executablePath: process.env.ACC_BROWSER_EXECUTABLE, args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] });
try {
  const page = await browser.newPage();
  await page.setContent('<div class="cds" data-stage="deployed"><div class="cds-mark"><canvas></canvas></div></div>');
  await page.addStyleTag({ content: panel + '\n.cds .cds-mark{width:192px;height:192px}' });
  await page.addScriptTag({ content: shader });
  const png = await page.evaluate(async () => {
    const canvas = document.querySelector('canvas');
    const plate = canvas.parentElement;
    const style = getComputedStyle(plate);
    const color = style.color.match(/[\d.]+/g).slice(0, 3).map(n => n / 255);
    canvas.getContext('webgl', { preserveDrawingBuffer: true });
    const draw = window.mountCdsHole(canvas);
    if (!draw) throw Error('V13 requires WebGL');
    draw(color, 1);
    await new Promise(resolve => setTimeout(resolve, 1300));
    const output = document.createElement('canvas');
    output.width = output.height = 192;
    const ctx = output.getContext('2d');
    ctx.fillStyle = style.backgroundColor;
    ctx.arc(96, 96, 96, 0, 2 * Math.PI);
    ctx.fill();
    ctx.clip();
    ctx.drawImage(canvas, 0, 0);
    if (!ctx.getImageData(0, 0, 192, 192).data.some((n, i) => i % 4 === 0 && n > 200)) throw Error('Empty V13 render');
    return output.toDataURL();
  });
  await writeFile(target, moduleSource(png));
} finally { await browser.close(); }
