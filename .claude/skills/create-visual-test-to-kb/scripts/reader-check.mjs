// 从读者拿到的首屏开始。站点的展开按钮、报告内的放大和图片原尺寸是三条不同路径。
async function measureFirstFrame(timeout) {
  const video = document.querySelector('video[data-acceptance-video]');
  if (!video) return null;
  await document.fonts.ready;
  if (video.readyState < 2) await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('首帧未解码')), timeout);
    video.addEventListener('loadeddata', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
  video.pause();
  const r = video.getBoundingClientRect();
  const nav = document.querySelector('#report-navigation')?.getBoundingClientRect();
  const frame = video.closest('main')?.getBoundingClientRect();
  // object-fit:contain 的留白和为控件预留的 object-view-box 不能算作视频。
  const style = getComputedStyle(video);
  const inset = style.objectViewBox?.match(/^inset\(([-%\d. px]+)\)$/);
  const [t = 0, x = 0, b = t, l = x] = inset ? inset[1].trim().split(/\s+/).map(n => parseFloat(n) / 100) : [];
  const w = video.videoWidth * (1 - x - l);
  const h = video.videoHeight * (1 - t - b);
  const scale = Math.min(r.width / w, r.height / h);
  const footage = video.hasAttribute('data-full-page') && inset;
  const paintedWidth = Math.round(w * scale);
  // 完整实录为播放控件多留了下沿，原片高度不包含这段空间。
  const paintedHeight = Math.round((footage ? h - video.videoHeight * 0.11 : video.videoHeight * (1 - t - Math.max(0, b))) * scale);
  const navBottom = nav && nav.width > innerWidth / 2 ? nav.bottom : 0;
  const available = Math.min(frame?.width || innerWidth, (innerHeight - navBottom - 48) * w / h);
  const metrics = { viewport: [innerWidth, innerHeight], paintedWidth, paintedHeight, bottom: Math.round(r.bottom) };
  if (!(paintedWidth > 0 && paintedHeight > 0) || r.left < -2 || r.right > innerWidth + 2
      || r.top < navBottom - 2 || r.bottom > innerHeight + 2 || paintedWidth < available * 0.76) {
    throw new Error('未放大时实录过小、被遮挡或在首屏外 ' + JSON.stringify(metrics));
  }
  // 验实际位置。旧的居中样式会使可见的局部放大遮住全景。
  const detail = video.parentElement.querySelector('[data-vw-detail]');
  if (footage && detail && h > w && r.width >= 680 && r.height >= 345 && video.requestVideoFrameCallback
      && r.width >= paintedWidth + Math.max(w, paintedWidth * 1.25) + 84) {
    const pane = detail.getBoundingClientRect();
    const pos = style.objectPosition.split(' ')[0];
    const gap = pane.left - r.left - parseFloat(pos) - paintedWidth;
    metrics.detail = { width: Math.round(pane.width), gap: Math.round(gap) };
    if (detail.hidden || !pos.endsWith('px') || parseFloat(pos) < 0 || gap < 12 || pane.bottom > r.bottom - 46
        || pane.top < r.top || pane.right > r.right || pane.width < paintedWidth * 1.2) {
      throw new Error('同步放大未显示或盖住了全景与控件 ' + JSON.stringify(metrics));
    }
  }
  const narrow = matchMedia('(max-width:640px) and (orientation:portrait)').matches;
  const enoughRoom = innerWidth >= 304 && innerHeight >= 426;
  if (footage && narrow && enoughRoom) {
    const sub = video.closest('[data-vw-video-shell]').querySelector('[data-vw-pinned-sub]');
    const b = sub?.getBoundingClientRect();
    metrics.subtitleBottom = Math.round(b?.bottom);
    if (h > w && paintedHeight < (innerHeight - r.top - (b?.height ?? 0)) * .82 && paintedWidth < r.width * .83) {
      throw new Error('竖屏实录仍在使用横屏高度 ' + JSON.stringify(metrics));
    }
    if (!b?.height || b.top < r.bottom - 1 || b.bottom > innerHeight + 1 || sub.scrollHeight > sub.clientHeight + 1
        || sub.scrollWidth > sub.clientWidth + 1 || !sub.checkVisibility({ visibilityProperty: true })) {
      throw new Error('竖屏实录的同步字幕被截断或不在首屏内 ' + JSON.stringify(metrics));
    }
    const tools = video.closest('[data-vw-video-shell]').querySelectorAll('.vw-vhead button');
    let rowCenter;
    for (const control of tools) {
      const box = control.getBoundingClientRect();
      if (!box.width) continue;
      const center = box.top + box.height / 2;
      rowCenter ??= center;
      if (box.width < 44 || box.height < 44 || box.left < 0 || box.right > innerWidth + 1
          || box.bottom > r.top + 1 || box.top < navBottom - 1 || Math.abs(center - rowCenter) > 3) {
        throw new Error('竖屏实录的播放工具换行、越界或点按区域过小 ' + control.textContent.trim());
      }
    }
  }
  if (footage && narrow && w > h && video.closest('[data-narrow-detail]') && video.requestVideoFrameCallback) {
    const closeup = video.closest('[data-vw-video-shell]').querySelector('[data-vw-detail] canvas');
    const box = closeup?.getBoundingClientRect();
    if (!box || box.width < r.width * .85 || box.height < (innerHeight < 572 ? 72 : 115)
        || box.top < (metrics.subtitleBottom ?? r.bottom) - 1
        || box.right > innerWidth || (enoughRoom && box.bottom > innerHeight + 1)
        || !closeup.checkVisibility({ visibilityProperty: true })) {
      throw new Error('竖屏查看电脑实录时，同步放大缺失或挡住全景');
    }
    metrics.detail = { width: Math.round(box.width), height: Math.round(box.height) };
  }
  return metrics;
}

// 在报告自己的沙箱内逐张走翻页。仅发现 naturalWidth 存在会漏掉长图注挤出 0 × 0 的故障。
async function checkSlides(timeout) {
  const picture = document.querySelector('[data-lb-image]');
  const controls = document.querySelector('.lb-bar');
  const next = controls.querySelector('[data-lb-next]');
  const plates = [...document.querySelectorAll('.evidence-nav [data-stage-link]')].map(link =>
    document.getElementById(decodeURIComponent(link.hash.slice(1)))?.nextElementSibling?.getAttribute('data-lb-src'));
  const start = Number(document.querySelector('.lb-count').textContent.split('/')[0]) - 1;
  if (!plates.length || !Number.isInteger(start) || start < 0) throw new Error('找不到大图顺序');
  let minSide = Infinity;
  let portrait = 0;
  const recovered = new Set();
  async function decode(n) {
    let timer, observer;
    try {
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('解码超时')), timeout);
      });
      if (picture.getAttribute('aria-busy') === 'true') {
        await Promise.race([new Promise(resolve => {
          observer = new MutationObserver(() => {
            if (!picture.hasAttribute('aria-busy')) resolve();
          });
          observer.observe(picture, { attributes: true, attributeFilter: ['aria-busy'] });
        }), deadline]);
      }
      await Promise.race([picture.decode(), deadline]);
      if (picture.getAttribute('src') !== plates[n]) throw new Error('原图地址不符');
      if (picture.currentSrc !== picture.src) {
        if (picture.currentSrc !== picture.src + '?retry=1' || picture.currentSrc !== picture.srcset
            || !/^https?:\/\/[a-z0-9.:-]+\/api\/reports\/assets\/[a-f0-9]{64}\.(png|webp|jpe?g)$/i.test(picture.src)) {
          throw new Error('候选图与原图不符');
        }
        recovered.add(n + 1);
      }
    } catch (e) {
      throw new Error('图 ' + (n + 1) + ' 无法显示 ' + e.message);
    } finally {
      clearTimeout(timer);
      observer?.disconnect();
    }
  }
  for (let i = 0; i < plates.length; i++) {
    const n = (start + i) % plates.length;
    await decode(n);
    const box = picture.getBoundingClientRect();
    const bar = controls.getBoundingClientRect();
    const available = Math.min(1, (innerWidth - 32) / picture.naturalWidth, (innerHeight * 0.6 - 16) / picture.naturalHeight);
    const reach = [...controls.querySelectorAll('button')].every(button => {
      const r = button.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left >= -1 && r.right <= innerWidth + 1 && r.top >= 0
        && r.bottom <= innerHeight + 1 && button.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2));
    });
    if (!reach || !plates[n]
        || box.width < 1 || box.height < 1 || box.top < -1 || box.bottom > bar.top + 1
        || box.left < -1 || box.right > innerWidth + 1 || controls.scrollWidth > controls.clientWidth + 1
        || box.width + 1 < picture.naturalWidth * available * 0.9) {
      throw new Error('图 ' + (n + 1) + ' 翻页、大图尺寸或按钮异常 ' + Math.round(box.width) + '×' + Math.round(box.height));
    }
    if (!portrait && picture.naturalHeight > picture.naturalWidth) portrait = n + 1;
    minSide = Math.min(minSide, box.width, box.height);
    next.click();
  }
  await decode(start);
  return { checked: plates.length, minSide: Math.round(minSide), portrait, recovered: [...recovered] };
}

export async function auditReader(page, timeout) {
  const original = page.viewportSize();
  const readings = [];
  try {
    // 首次打开时先原样测量，改窗口和点全屏都必须在它之后。窄屏验证排版，不冒充真机触控。
    for (const size of [original, { width: 1440, height: 900 }, { width: 375, height: 812 }, { width: 390, height: 844 },
      { width: 360, height: 800 }, { width: 320, height: 640 }]) {
      if (size !== original) await page.setViewportSize(size);
      let frame;
      for (const candidate of page.frames()) {
        if (await candidate.locator('meta[name="map-acceptance-template"][content="interactive-html-v2"]').count()) {
          frame = candidate;
          break;
        }
      }
      if (!frame && size === original) return [];
      if (!frame) throw new Error('切换窗口后丢失报告');
      await frame.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const first = await frame.evaluate(measureFirstFrame, timeout);
      const row = { width: size.width, height: size.height, first };
      const directory = frame.locator('.reader-index-link');
      if (size === original && await directory.count()) {
        const start = frame.locator('#reader-recordings a[aria-current]');
        await directory.click({ timeout });
        await frame.waitForFunction(() => {
          const b = document.querySelector('#reader-recordings')?.getBoundingClientRect();
          return b && b.top >= 0 && b.top < innerHeight - 48 && document.querySelector('video')?.paused;
        }, null, { timeout });
        row.entries = await frame.locator('#reader-recordings li a').count();
        if (await start.count()) {
          const time = await frame.locator('video[data-acceptance-video]').evaluate(v => v.currentTime);
          await start.click({ timeout });
          await frame.waitForFunction(t => {
            const v = document.querySelector('video[data-acceptance-video]');
            const box = v.getBoundingClientRect();
            return v.paused && Math.abs(t - v.currentTime) < .05 && box.top >= 0 && box.bottom < innerHeight + 2;
          }, time, { timeout });
        }
        await frame.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
      }
      const movie = frame.locator('[data-full-recording] video[data-acceptance-video]');
      if (first && await movie.count()) {
        // 片头不能代表日常操作。横竖分章时再核对切换后的第一段，最后恢复原播放位置。
        const times = await movie.evaluate(v => {
          const { frameAt, switchAt } = v.closest('[data-frame-at]').dataset;
          return { original: v.currentTime, frameAt, switchAt };
        });
        try {
          for (const [key, start] of [['footage', times.frameAt], ['afterSwitch', times.switchAt]]) {
            if (start == null) continue;
            await movie.evaluate((v, t) => { v.currentTime = Number(t) + 0.25; }, start);
            await frame.waitForFunction(switched => {
              const v = document.querySelector('video[data-full-page]');
              const sub = document.querySelector('[data-vw-pinned-sub][data-frame-label]');
              if (!v || v.seeking || !sub?.clientHeight || !sub.textContent.trim()) return false;
              return switched == null || !!v.closest('[data-portrait-recording]') === switched;
            }, key === 'footage' ? null : row.footage.paintedHeight < row.footage.paintedWidth, { timeout });
            row[key] = await frame.evaluate(measureFirstFrame, timeout);
          }
        } finally {
          await movie.evaluate((v, t) => { v.currentTime = t; }, times.original);
          await frame.waitForFunction(() => !document.querySelector('video[data-acceptance-video]')?.seeking, null, { timeout });
        }
      }
      if (size.width < 500 && await frame.locator('.evidence-nav [data-stage-link]').count()) {
        const mode = frame.locator('[data-vw-mode="image"]');
        if (await mode.count()) await mode.click({ timeout });
        const image = frame.locator('[data-viewer] [data-vw-image]:not([aria-busy="true"])');
        await image.evaluate(el => el.decode());
        await image.click({ timeout });
        const large = frame.locator('.lb-stage [data-lb-image]');
        await large.waitFor({ state: 'visible', timeout });
        row.slides = await frame.evaluate(checkSlides, timeout);
        if (await large.getAttribute('role') === 'button') {
          await large.click({ timeout });
          if (!await large.evaluate(img => Math.abs(img.width - img.naturalWidth) < 2
              && Math.abs(img.height - img.naturalHeight) < 2)) throw new Error('大图原尺寸失效');
          await frame.locator('.lb-bar [data-lb-next]').click({ timeout });
          if (await large.getAttribute('aria-pressed') !== 'false') throw new Error('翻页时没有恢复适应窗口');
        }
        await frame.locator('.lb-bar [data-lb-close]').click({ timeout });
        if (first) {
          // 大图与内嵌图是两套布局。即使首张是横图，也要从一张竖图切回实录。
          if (row.slides.portrait) {
            const portrait = frame.locator('.evidence-nav [data-stage-link]').nth(row.slides.portrait - 1);
            await portrait.evaluate(link => link.click());
          }
          await image.evaluate(async el => {
            await el.decode();
            const box = el.getBoundingClientRect();
            const stage = el.closest('.vw-stage').getBoundingClientRect();
            if (box.width < 1 || box.height < 1 || box.top < stage.top - 1 || box.bottom > stage.bottom + 1
                || box.left < stage.left - 1 || box.right > stage.right + 1) {
              throw new Error('内嵌截图越界，可能遮挡标签或图注');
            }
          });
          await frame.locator('[data-vw-mode="video"]').click({ timeout });
        }
        await frame.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
      }
      console.log('  阅读器实测 ' + JSON.stringify(row));
      readings.push(row);
    }
    return readings;
  } finally {
    await page.setViewportSize(original);
  }
}
