import {hash} from '../emergence-builder/author.mjs';
import {withPage} from './capture.mjs';

// Only replace local image references. The agent owns the document, script, timing and layout.
export function embedFrames(document, frames) {
  if (!/^\s*<!doctype\s+html/i.test(document) || !/<\/html>\s*$/i.test(document)) throw Error('media-incomplete');
  const assets = new Map(frames.map(frame => [frame.file, frame]));
  const used = new Set();
  let size = Buffer.byteLength(document);
  const html = document.replace(/(\bsrc\s*=\s*)(["'])(?:\.\/)?(frame-\d\d\.jpg)\2/gi, (tag, attr, q, name) => {
    const frame = assets.get(name);
    if (!frame || hash(frame.bytes) !== frame.sha256) throw Error('media-missing-image');
    used.add(frame.sha256);
    const data = attr + q + 'data:image/jpeg;base64,' + frame.bytes.toString('base64') + q;
    size += Buffer.byteLength(data) - Buffer.byteLength(tag);
    if (size > 1800000) throw Error('media-too-large');
    return data;
  });
  if (used.size < 3 || /frame-\d+\.jpg/i.test(html)) throw Error('media-not-enough-original-images');
  return html;
}

async function verifyProgress(page) {
  const toggle = page.locator('button[data-lesson-toggle]');
  const slider = page.locator('input[type=range][data-lesson-progress]');
  const time = () => slider.evaluate(input => input.valueAsNumber);
  const duration = await slider.evaluate(input => Number(input.max));
  if (!Number.isFinite(duration) || duration < 5 || duration > 600 || await time() !== 0)
    throw Error('media-start');
  await toggle.click();
  await page.waitForFunction(() => document.querySelector('[data-lesson-progress]').valueAsNumber > 0.35);
  await toggle.click();
  const pausedAt = await time();
  await page.waitForTimeout(420);
  if (Math.abs(await time() - pausedAt) > 0.1) throw Error('media-pause');
  return duration;
}

async function seek(page, seconds) {
  await page.locator('input[data-lesson-progress]').evaluate((input, seconds) => {
    input.value = String(seconds);
    input.dispatchEvent(new Event('input', {bubbles:true}));
    input.dispatchEvent(new Event('change', {bubbles:true}));
  }, seconds);
  await page.waitForTimeout(210);
}

// Count only source pictures that actually appear. An attachment in a hidden div is not an illustrated tutorial.
async function picturesInView(page) {
  const urls = await page.evaluate(() => Array.from(document.images).filter(img => {
    const rect = img.getBoundingClientRect();
    return img.naturalWidth && img.checkVisibility({opacityProperty:true,visibilityProperty:true}) &&
      rect.width >= 76 && rect.height >= 125 && rect.top < innerHeight && rect.bottom > 0 &&
      rect.left < innerWidth && rect.right > 0 && img.src.startsWith('data:image/jpeg;base64,');
  }).map(img => img.src.slice('data:image/jpeg;base64,'.length)));
  return urls.map(data => hash(Buffer.from(data,'base64')));
}

export async function inspectMedia(kind, html, frames, audit, signal) {
  const original = new Set(frames.map(frame => frame.sha256));
  for (const viewport of [{width:960, height:630}, {width:390, height:810}]) {
    try {
      await withPage(html, viewport, async page => {
        const seen = new Set();
        if (await page.locator('iframe,object,embed,video,audio,script[src],link[rel=stylesheet]').count())
          throw Error('media-external-content');
        const count = async () => {
          const images = (await picturesInView(page)).filter(digest => original.has(digest));
          for (const digest of images) seen.add(digest);
          return images.join(',');
        };
        if (kind === 'video') {
          const duration = await verifyProgress(page);
          const states = new Set();
          for (const fraction of [0, .16, .33, .50, .67, .83, .97]) {
            await seek(page, duration * fraction);
            const state = await count();
            if (state) states.add(state);
          }
          if (states.size < 3) throw Error('media-static-scenes');
          audit({event:'player.checked', duration, scenes:states.size, ...viewport});
        } else {
          for (const image of await page.locator('img').all()) {
            if (!await image.isVisible()) continue;
            await image.scrollIntoViewIfNeeded();
            await count();
            if (seen.size >= 3) break;
          }
        }
        if (seen.size < 3) throw Error('media-images-not-visible');
        if (!await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2)) throw Error('media-width');
        audit({event:'display.checked', kind, ...viewport, pictures:[...seen]});
      }, signal);
    } catch (e) {
      signal?.throwIfAborted();
      audit({event:'display.failed', kind, ...viewport, diagnosticDigest:hash(e.message)});
      if (e.message.startsWith('media-')) throw e;
      throw Error(kind === 'video' ? 'media-playback' : 'media-diagram');
    }
  }
}
