// 层次审计：在首屏里量「有没有画面、有没有凸起的层、字是不是都灰」。
// 用户 2026-12-01 指出 V7「全是字，没有层次，浅浅的像洼地」，这三项就是把这句话量化：
//   visual  首屏内图像类元素（img / video / canvas / 标了 data-visual 的插画与实物）占内容区面积的百分比
//   raised  首屏内凸起的层：带阴影、或底色与页面底色亮度差 ≥ 4% 的块，面积 ≥ 2% 才算
//   muted   首屏可见文字里用弱化色（--text-muted）的字数占比
export async function depth(frame) {
  return frame.evaluate(() => {
    const root = document.querySelector('[data-lc-ready]');
    if (!root) return { visual: 0, raised: 0, muted: 0 };
    const vw = innerWidth, vh = innerHeight;
    const clip = r => { const w = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0)); const h = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0)); return w * h; };
    const rr = root.getBoundingClientRect();
    const area = clip(rr) || 1;
    const lum = c => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return null; const [r, g, b, a = 1] = m[1].split(',').map(Number); if (a < 0.05) return null; const f = x => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    let pageBg = null; for (let el = root; el && pageBg == null; el = el.parentElement) pageBg = lum(getComputedStyle(el).backgroundColor);
    if (pageBg == null) pageBg = lum(getComputedStyle(document.body).backgroundColor) ?? 1;
    // 画面：用并集近似（嵌套的只算最外层）
    const visEls = [...root.querySelectorAll('img, video, canvas, [data-visual]')].filter(el => !el.parentElement.closest('[data-visual]'));
    let visual = 0; for (const el of visEls) { const cs = getComputedStyle(el); if (cs.visibility === 'hidden' || cs.opacity === '0') continue; visual += clip(el.getBoundingClientRect()); }
    // 凸起层
    let raised = 0;
    for (const el of root.querySelectorAll('*')) {
      const r = el.getBoundingClientRect(); const a = clip(r); if (a < area * 0.02) continue;
      const cs = getComputedStyle(el);
      const shadow = cs.boxShadow && cs.boxShadow !== 'none';
      const l = lum(cs.backgroundColor);
      const lifted = l != null && Math.abs(l - pageBg) / Math.max(l, pageBg, 0.01) >= 0.04;
      if ((shadow || lifted) && !el.parentElement.closest('[data-raised-counted]')) { raised += 1; el.setAttribute('data-raised-counted', ''); }
    }
    root.querySelectorAll('[data-raised-counted]').forEach(e => e.removeAttribute('data-raised-counted'));
    // 弱化字
    const mutedColor = (() => { const p = document.createElement('span'); p.style.color = 'var(--text-muted)'; root.appendChild(p); const c = getComputedStyle(p).color; p.remove(); return c; })();
    let total = 0, muted = 0;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (w.nextNode()) { const n = w.currentNode; const t = n.textContent.replace(/\s/g, ''); if (!t) continue; const el = n.parentElement; const r = el.getBoundingClientRect(); if (!r.width || r.bottom < 0 || r.top > vh) continue; if (el.closest('[data-visual]')) continue; total += t.length; if (getComputedStyle(el).color === mutedColor) muted += t.length; }
    return { visual: Math.round(visual / area * 100), raised, muted: total ? Math.round(muted / total * 100) : 0 };
  });
}
