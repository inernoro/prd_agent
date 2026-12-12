// 找 playwright 和浏览器，交接场景（handoff-run.mjs）和画面检查（states.mjs）共用。
// playwright：CDS_PLAYWRIGHT 指到目录；不设时找 <检出>/cds、<检出>/e2e、<检出>/prd-admin 的依赖，检出取 --checkout、CDS_WEB_CHECKOUT 或当前仓库。
// 浏览器：CHROME_PATH；不设时用 playwright 自带的 Chromium，再找本机 Chrome。
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const own = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
/* 没有显卡的机器：画面全靠处理器画，和 CDS 的检查环境一样。框架页放在同一个进程，降速才管得到它 */
const slowArgs = ['--disable-gpu', '--enable-unsafe-swiftshader', '--disable-site-isolation-trials', '--disable-features=IsolateSandboxedIframes,IsolateOrigins,site-per-process'];

export async function launchBrowser({ checkout, slow = false } = {}) {
  const roots = [checkout, process.env.CDS_WEB_CHECKOUT, own].filter(Boolean).flatMap(root => ['cds', 'e2e', 'prd-admin'].map(name => path.join(root, name, 'node_modules')));
  const found = [process.env.CDS_PLAYWRIGHT, ...roots.flatMap(root => {
    const store = path.join(root, '.pnpm'), core = existsSync(store) && readdirSync(store).find(name => name.startsWith('playwright-core@'));
    return [...['playwright', 'playwright-core', '@playwright/test'].map(name => path.join(root, name)), ...(core ? [path.join(store, core, 'node_modules/playwright-core')] : [])];
  })].find(dir => dir && existsSync(path.join(dir, 'package.json')));
  if (!found) throw new Error('找不到 playwright：在检出的 cds 目录装好依赖，或用 CDS_PLAYWRIGHT 指向 playwright / playwright-core 的目录');
  const { chromium } = await import(pathToFileURL(path.join(found, 'index.mjs')).href);
  const args = slow ? slowArgs : [];
  if (!process.env.CHROME_PATH) { try { return await chromium.launch({ args }); } catch { /* 没有自带的 Chromium，用本机 Chrome */ } }
  const chrome = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome'].find(file => file && existsSync(file));
  if (!chrome) throw new Error('没有可用的浏览器：装 playwright 的 Chromium，或用 CHROME_PATH 指向本机 Chrome');
  return chromium.launch({ args, executablePath: chrome });
}
