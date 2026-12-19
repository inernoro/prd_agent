import {createRequire} from 'node:module';
import http from 'node:http';
import {hash} from '../emergence-builder/author.mjs';

const fromCds = createRequire(new URL('../../cds/package.json', import.meta.url));
const screen = {width:390, height:810};

// 只在全新浏览器上下文内运行这一份网页。独立临时源保留站内刷新语义，并隔离所有 MAP 会话。
export async function withPage(html, viewport, action, signal) {
  const {chromium} = fromCds('playwright');
  const browser = await chromium.launch({headless:true, channel:'chrome'});
  const stop = () => { void browser.close(); };
  signal?.addEventListener('abort', stop, {once:true});
  const key = hash(html);
  const server = http.createServer((req,res) => {
    if (req.method !== 'GET' || req.url !== '/' + key) return res.writeHead(404).end();
    res.writeHead(200, {'content-type':'text/html; charset=utf-8', 'cache-control':'no-store',
      'content-security-policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'x-content-type-options':'nosniff', 'referrer-policy':'no-referrer'}).end(html);
  });
  try {
    signal?.throwIfAborted();
    await new Promise((ready, fail) => server.once('error', fail).listen(0, '127.0.0.1', ready));
    const url = 'http://127.0.0.1:' + server.address().port + '/' + key;
    const ctx = await browser.newContext({viewport, deviceScaleFactor:1.4, locale:'zh-CN',
      acceptDownloads:false, serviceWorkers:'block'});
    const page = await ctx.newPage();
    page.setDefaultTimeout(3500);
    const errors = [];
    page.on('pageerror', () => errors.push('script'));
    await ctx.route('**/*', r => r.request().url() === url && r.request().isNavigationRequest() &&
      r.request().frame() === page.mainFrame() ? r.continue() : r.abort());
    const res = await page.goto(url);
    if (!res?.ok() || hash(await res.body()) !== key) throw Error('source-mismatch');
    const value = await action(page);
    if (errors.length || page.url().split('#')[0] !== url) throw Error('page-interrupted');
    return value;
  } finally {
    signal?.removeEventListener('abort', stop);
    server.close();
    await browser.close();
  }
}

const short = (s, max) => typeof s === 'string' && s.trim().length > 0 && s.length <= max;
export function validateRoute(route) {
  if (!Array.isArray(route) || route.length < 3 || route.length > 18 || route.at(-1)?.action !== 'expect')
    throw Error('capture-route');
  let actions = 0, checks = 0;
  for (const step of route) {
    if (!['click','fill','expect','reload'].includes(step?.action)) throw Error('capture-action');
    if (step.action !== 'reload' && (!short(step.selector, 200) || />>|xpath=|^\/\//.test(step.selector)))
      throw Error('capture-selector');
    if (step.action === 'fill' && !short(step.value, 70)) throw Error('capture-value');
    if (step.action === 'expect') {
      if (!short(step.text, 200)) throw Error('capture-expect');
      checks++;
    } else actions++;
  }
  if (actions < 2 || actions > 12 || checks < 2) throw Error('capture-length');
}

// 证据由浏览器生成，作者只能引用已取得的 JPEG，不接收作者提供的仿制图。
export async function capture(html, route, signal) {
  validateRoute(route);
  return withPage(html, screen, async page => {
    const frames = [];
    async function shot(step) {
      await page.waitForTimeout(120);
      const bytes = await page.screenshot({type:'jpeg', quality:84, animations:'disabled', caret:'hide'});
      const file = 'frame-' + String(1 + frames.length).padStart(2, '0') + '.jpg';
      const text = (await page.locator('body').innerText()).slice(0,950);
      frames.push({bytes, file, sha256:hash(bytes), action:step.action, label:step.label, text, checks:[]});
    }
    await shot({action:'open'});
    for (const [index, step] of route.entries()) {
      signal?.throwIfAborted();
      try {
        const frame = frames.at(-1);
        if (step.action === 'reload') await page.reload();
        else {
          const target = page.locator('css=' + step.selector);
          await target.waitFor({state:'visible'});
          if (step.action === 'expect') {
            const visible = (await target.innerText()).replace(/\s+/g, '');
            if (!visible.includes(step.text.replace(/\s+/g, ''))) throw Error('text-not-found');
            frame.checks.push(step.text);
            continue;
          }
          await target.scrollIntoViewIfNeeded();
          const box = await target.boundingBox();
          if (!box) throw Error('missing-target');
          frame.next = {action:step.action, label:step.label, x:(box.x + box.width/2) / screen.width,
            y:(box.y + box.height/2) / screen.height};
          if (step.action === 'click') await target.click();
          else await target.fill(step.value);
        }
        await shot(step);
      } catch { throw Error('capture-step-' + (index + 1)); }
    }
    if (new Set(frames.map(f => f.sha256)).size < 3) throw Error('capture-no-change');
    return frames;
  }, signal);
}
