/* 秩序审计：逐画面找 ①按钮/标签/单行元信息被挤成多行 ②同一行里文字基线不齐 ③同一栏内的块左边缘对不齐 ④相邻块间距不在 4px 网格。
 *   node tools/order-audit.mjs [画面编号...]   输出 JSON；供出稿自查与 self-check 复用 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const { chromium } = createRequire(import.meta.url)('playwright');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const design = JSON.parse(readFileSync(path.join(root, 'design.json'), 'utf8'));
const only = process.argv.slice(2);
export async function audit(page) {
  return page.evaluate(() => {
    const rootEl = document.querySelector('main') ?? document.body;
    const vis = el => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && r.bottom > 0 && r.top < innerHeight; };
    const lh = el => { const cs = getComputedStyle(el); return cs.lineHeight === 'normal' ? parseFloat(cs.fontSize) * 1.3 : parseFloat(cs.lineHeight); };
    const label = el => (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 24);
    const wraps = [];
    const tw = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
    while (tw.nextNode()) {
      const n = tw.currentNode; const t = n.textContent.trim();
      if (!t || t.length > 30) continue;
      const el = n.parentElement; if (!vis(el) || el.closest('[data-lc=transcript], .lc-log, [data-order-prose]')) continue;
      const inCtl = el.closest('button, a, [role=tab], [role=radio]');
      const meta = parseFloat(getComputedStyle(el).fontSize) <= 14;
      if (!inCtl && !meta) continue;
      if (el.closest('p, li, figcaption, pre, .lc-log, [data-lc=transcript], [data-lc=timeline]') && !inCtl) continue;
      const r = document.createRange(); r.selectNodeContents(n);
      const tops = [...r.getClientRects()].filter(x => x.width > 1).map(x => x.top);
      if (tops.length > 1 && Math.max(...tops) - Math.min(...tops) > lh(el) * 0.6) wraps.push(`${inCtl ? '控件' : '标签'}「${t.slice(0, 20)}」折成 ${new Set(tops.map(x => Math.round(x))).size} 行`);
    }
    /* 同一行内基线：取 flex 行容器 align-items 非 baseline 且子元素字号不同、文字底边差 >2px */
    const baselines = [];
    for (const row of rootEl.querySelectorAll('*')) {
      const cs = getComputedStyle(row);
      if (!vis(row) || !(cs.display.includes('flex') && cs.flexDirection === 'row')) continue;
      const kids = [...row.children].filter(k => vis(k) && k.textContent.trim() && !k.matches('svg') && !k.querySelector('div, h1, h2, h3, p, ul'));
      if (kids.length < 2) continue;
      const sizes = new Set(kids.map(k => getComputedStyle(k).fontSize));
      const bottoms = kids.map(k => { const tn = [...k.childNodes].find(c => c.nodeType === 3 && c.textContent.trim()) ?? (() => { const w = document.createTreeWalker(k, NodeFilter.SHOW_TEXT); while (w.nextNode()) if (w.currentNode.textContent.trim()) return w.currentNode; return null; })(); if (!tn) return null; const r = document.createRange(); r.selectNodeContents(tn); const rs = [...r.getClientRects()].filter(x => x.width > 1); if (rs.length !== 1) return null; const fs = parseFloat(getComputedStyle(tn.parentElement).fontSize); return rs[0].top + (rs[0].height + fs * 0.76) / 2; }).filter(x => x != null);
      if (bottoms.length < 2) continue;
      const spread = Math.max(...bottoms) - Math.min(...bottoms);
      if (spread > 2.5) baselines.push(`「${label(row)}」基线差 ${spread.toFixed(1)}px（字号 ${[...sizes].join('/')}）`);
    }
    /* 左边缘：取主内容栏里的直接文本块，统计左边缘种类 */
    const col = document.querySelector('.lc-col') ?? document.querySelector('[data-lc-ready]');
    const lefts = new Map();
    if (col) for (const el of col.querySelectorAll('h1, h2, h3, p, ul, .lc-tabs, .lc-block, .lc-outline, .lc-screen')) {
      if (!vis(el) || el.closest('.lc-block') !== null && !el.matches('.lc-block')) continue;
      if (el.closest('.lc-chapter')) continue;
      const x = Math.round(el.getBoundingClientRect().left); lefts.set(x, (lefts.get(x) ?? 0) + 1);
    }
    /* 间距：主栏相邻块的竖向间距 */
    const gaps = [];
    if (col) {
      const blocks = [...col.children].filter(vis);
      for (let i = 1; i < blocks.length; i++) { const g = Math.round(blocks[i].getBoundingClientRect().top - blocks[i - 1].getBoundingClientRect().bottom); if (g % 4 !== 0) gaps.push(g); }
    }
    return { wraps: [...new Set(wraps)], baselines: [...new Set(baselines)].slice(0, 12), lefts: [...lefts.entries()].sort((a, b) => b[1] - a[1]), offGrid: gaps };
  });
}
if (process.argv[1] && process.argv[1].endsWith('order-audit.mjs')) {
  const browser = await chromium.launch();
  const out = {};
  for (const s of design.screens.filter(x => !only.length || only.includes(x.id))) {
    for (const theme of ['light']) {
      const phone = s.viewport === 'phone';
      const page = await browser.newPage({ viewport: phone ? { width: 375, height: 812 } : { width: 1440, height: 900 } });
      await page.goto('file://' + path.join(root, 'dist/index.html') + s.route);
      await page.waitForSelector(s.entryReadySelector, { timeout: 10000 });
      await page.waitForTimeout(600);
      out[s.id] = await audit(page);
      await page.close();
    }
  }
  await browser.close();
  console.log(JSON.stringify(out, null, 1));
}
