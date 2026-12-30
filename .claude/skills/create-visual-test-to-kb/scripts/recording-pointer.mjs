const contexts = new WeakMap();
const lastPositions = new WeakMap();
const traceLifetime = 420;
const ringLifetime = 380;

export async function installRecordingPointer(context, { touch = false } = {}) {
  await context.addInitScript(({ traceLifetime, ringLifetime }) => {
    let canvas;
    let mouse;
    let ring;
    let frame = 0;
    const trace = [];

    // Multi-stop Aurora palette: Sky Cyan -> Electric Indigo -> Orchid Violet -> Rose Coral
    const stops = [
      [56, 189, 248],
      [99, 102, 241],
      [168, 85, 247],
      [244, 114, 182],
    ];

    function sampleGradientColor(t, alpha) {
      const clamped = Math.max(0, Math.min(1, t));
      const scaled = clamped * (stops.length - 1);
      const idx = Math.min(stops.length - 2, Math.floor(scaled));
      const frac = scaled - idx;
      const a = stops[idx];
      const b = stops[idx + 1];
      const r = Math.round(a[0] + (b[0] - a[0]) * frac);
      const g = Math.round(a[1] + (b[1] - a[1]) * frac);
      const bl = Math.round(a[2] + (b[2] - a[2]) * frac);
      return `rgba(${r},${g},${bl},${alpha.toFixed(3)})`;
    }

    function paint(now) {
      frame = 0;
      if (!document.documentElement) return;
      if (!canvas) {
        canvas = document.createElement('canvas');
        canvas.setAttribute('data-recording-pointer', '');
        canvas.setAttribute('aria-hidden', 'true');
        canvas.style.cssText =
          'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:2147483647;';
      }
      if (!canvas.isConnected) {
        document.documentElement.append(canvas);
      }
      const scale = window.devicePixelRatio || 1;
      const width = Math.round(innerWidth * scale);
      const height = Math.round(innerHeight * scale);
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      const graphics = canvas.getContext('2d');
      graphics.setTransform(scale, 0, 0, scale, 0, 0);
      graphics.clearRect(0, 0, innerWidth, innerHeight);
      graphics.lineCap = 'round';
      graphics.lineJoin = 'round';

      while (trace.length && now - trace[0].time >= traceLifetime) trace.shift();
      if (trace.length > 1) {
        graphics.save();
        graphics.shadowColor = 'rgba(139,92,246,0.34)';
        graphics.shadowBlur = 7;
        for (let i = 1; i < trace.length; i++) {
          const previous = trace[i - 1];
          const point = trace[i];
          if (point.time - previous.time > 120 || Math.hypot(point.x - previous.x, point.y - previous.y) > 130) {
            continue;
          }
          const ageRatio = Math.max(0, 1 - (now - point.time) / traceLifetime);
          const posRatio = i / (trace.length - 1);
          const energy = Math.min(1, ageRatio * (0.35 + 0.65 * posRatio));
          if (energy <= 0.02) continue;

          const grad = graphics.createLinearGradient(previous.x, previous.y, point.x, point.y);
          const prevRatio = (i - 1) / (trace.length - 1);
          grad.addColorStop(0, sampleGradientColor(prevRatio, 0.88 * energy));
          grad.addColorStop(1, sampleGradientColor(posRatio, 0.96 * energy));

          graphics.beginPath();
          if (i >= 2) {
            const older = trace[i - 2];
            if (previous.time - older.time <= 120 && Math.hypot(previous.x - older.x, previous.y - older.y) <= 130) {
              const midPrevX = (older.x + previous.x) / 2;
              const midPrevY = (older.y + previous.y) / 2;
              const midCurrX = (previous.x + point.x) / 2;
              const midCurrY = (previous.y + point.y) / 2;
              graphics.moveTo(midPrevX, midPrevY);
              graphics.quadraticCurveTo(previous.x, previous.y, midCurrX, midCurrY);
            } else {
              graphics.moveTo(previous.x, previous.y);
              graphics.lineTo(point.x, point.y);
            }
          } else {
            graphics.moveTo(previous.x, previous.y);
            graphics.lineTo(point.x, point.y);
          }
          graphics.lineWidth = 1.4 + 3.8 * Math.pow(posRatio, 1.15);
          graphics.strokeStyle = grad;
          graphics.stroke();

          // Subtle luminous core near the cursor head
          if (posRatio > 0.58) {
            graphics.lineWidth = 1.15;
            graphics.strokeStyle = `rgba(255,255,255,${(0.32 * energy).toFixed(3)})`;
            graphics.stroke();
          }
        }
        graphics.restore();
      }

      if (mouse) {
        graphics.save();
        graphics.translate(mouse.x, mouse.y);
        graphics.shadowColor = 'rgba(15,23,42,0.32)';
        graphics.shadowBlur = 5;
        graphics.shadowOffsetY = 1.5;
        graphics.beginPath();
        graphics.moveTo(0, 0);
        for (const [x, y] of [[0, 18.5], [4.8, 13.8], [8.4, 21.2], [11.8, 19.6], [8.2, 12.2], [15.2, 12.0]]) {
          graphics.lineTo(x, y);
        }
        graphics.closePath();
        const cursorFill = graphics.createLinearGradient(0, 0, 14, 20);
        cursorFill.addColorStop(0, '#ffffff');
        cursorFill.addColorStop(1, '#eef2ff');
        graphics.fillStyle = cursorFill;
        graphics.fill();
        graphics.shadowColor = 'transparent';
        graphics.lineWidth = 1.65;
        graphics.strokeStyle = '#0f172a';
        graphics.stroke();
        graphics.restore();
        canvas.dataset.mouseX = mouse.x;
        canvas.dataset.mouseY = mouse.y;
      }

      if (ring && now - ring.time < ringLifetime) {
        const progress = Math.max(0, Math.min(1, (now - ring.time) / ringLifetime));
        const eased = 1 - Math.pow(1 - progress, 3);
        const radius = 8.5 + 14.5 * eased;
        const alpha = Math.max(0, 1 - progress);

        graphics.save();
        // Radially symmetric golden-coral-violet pulse drawn over the cursor tip so the full ring stays centered
        const ringGrad = graphics.createRadialGradient(
          ring.x, ring.y, Math.max(1, radius - 3.2),
          ring.x, ring.y, radius + 3.2,
        );
        ringGrad.addColorStop(0, `rgba(253,224,71,${(0.96 * alpha).toFixed(3)})`);
        ringGrad.addColorStop(0.55, `rgba(251,146,60,${(0.94 * alpha).toFixed(3)})`);
        ringGrad.addColorStop(1, `rgba(244,114,182,${(0.82 * alpha).toFixed(3)})`);

        graphics.beginPath();
        graphics.arc(ring.x, ring.y, radius, 0, 2 * Math.PI);
        graphics.lineWidth = 3.0 * (1 - 0.3 * progress);
        graphics.strokeStyle = ringGrad;
        graphics.stroke();

        if (progress < 0.65) {
          const coreAlpha = Math.max(0, 1 - progress / 0.65);
          const coreRadius = 4.6 * (1 - 0.25 * progress);
          const coreGrad = graphics.createRadialGradient(ring.x, ring.y, 0, ring.x, ring.y, coreRadius);
          coreGrad.addColorStop(0, `rgba(254,240,138,${(0.96 * coreAlpha).toFixed(3)})`);
          coreGrad.addColorStop(0.75, `rgba(251,191,36,${(0.88 * coreAlpha).toFixed(3)})`);
          coreGrad.addColorStop(1, 'rgba(251,146,60,0)');
          graphics.beginPath();
          graphics.arc(ring.x, ring.y, coreRadius, 0, 2 * Math.PI);
          graphics.fillStyle = coreGrad;
          graphics.fill();
        }
        graphics.restore();
      } else {
        ring = undefined;
      }

      if (ring || trace.length) repaint();
    }

    function repaint() {
      if (!frame) frame = requestAnimationFrame(paint);
    }

    function mark(event, pressed) {
      if (!event.isTrusted) return;
      const point = { x: event.clientX, y: event.clientY, time: performance.now() };
      if (event.pointerType === 'mouse') {
        mouse = point;
        trace.push(point);
        if (trace.length > 64) trace.shift();
      } else if (event.pointerType === 'touch' || event.pointerType === 'pen') {
        if (!pressed) return;
        mouse = undefined;
        trace.length = 0;
      } else {
        return;
      }
      if (pressed) ring = point;
      repaint();
    }

    function clearMouse() {
      mouse = undefined;
      trace.length = 0;
      repaint();
    }

    window.__setRecordingPointerHidden = (hidden) => {
      if (canvas) canvas.style.opacity = hidden ? '0' : '1';
      if (!hidden) repaint();
    };

    window.addEventListener('pointermove', (event) => mark(event, false), { capture: true, passive: true });
    window.addEventListener('pointerdown', (event) => mark(event, true), { capture: true, passive: true });
    window.addEventListener('pointerout', (event) => {
      if (event.pointerType === 'mouse' && !event.relatedTarget) clearMouse();
    }, { capture: true, passive: true });
    window.addEventListener('blur', clearMouse);
    window.addEventListener('resize', repaint);
  }, { traceLifetime, ringLifetime });
  contexts.set(context, { touch });
}

async function waitForPointerPaint(page) {
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  ).catch(() => {});
}

async function glideToPoint(page, start, target) {
  const dx = target.x - start.x;
  const dy = target.y - start.y;
  const distance = Math.hypot(dx, dy);
  // 260ms~450ms 平滑移动（16~28 帧 @ ~16ms），让录屏 25fps 完整拍到鼠标移向目标的连续轨迹
  const steps = distance > 2 ? Math.min(28, Math.max(16, Math.ceil(distance / 32))) : 1;
  const norm = distance > 1 ? distance : 1;
  const arcMag = Math.min(28, distance * 0.085);
  const ctrlX = (start.x + target.x) / 2 - (dy / norm) * arcMag;
  const ctrlY = (start.y + target.y) / 2 + (dx / norm) * arcMag;

  for (let i = 1; i <= steps; i++) {
    const linear = i / steps;
    const t = 1 - Math.pow(1 - linear, 2.2);
    const inv = 1 - t;
    const px = inv * inv * start.x + 2 * inv * t * ctrlX + t * t * target.x;
    const py = inv * inv * start.y + 2 * inv * t * ctrlY + t * t * target.y;
    await page.mouse.move(px, py);
    await new Promise((done) => setTimeout(done, 16));
  }
  await page.mouse.move(target.x, target.y);
  lastPositions.set(page, target);
}

// 将鼠标平滑移动到目标中心并确保画布已渲染到位后短暂停顿，杜绝「鼠标未到、按钮先按」
export async function movePointerTo(page, locator, { timeout = 8000, settleMs = 150 } = {}) {
  const recording = contexts.get(page.context());
  if (!recording || recording.touch) return null;

  const visible = await locator.scrollIntoViewIfNeeded({ timeout }).then(() => true, () => false);
  if (!visible) return null;
  const box = await locator.boundingBox({ timeout });
  const viewport = page.viewportSize();
  if (!box || !viewport) return null;

  const computeCenter = (b) => ({
    x: (Math.max(0, b.x) + Math.min(viewport.width, b.x + b.width)) / 2,
    y: (Math.max(0, b.y) + Math.min(viewport.height, b.y + b.height)) / 2,
  });
  let target = computeCenter(box);
  const observed = await page.evaluate(() => {
    const canvas = document.querySelector('canvas[data-recording-pointer]');
    if (!canvas?.hasAttribute('data-mouse-x')) return null;
    return { x: Number(canvas.dataset.mouseX), y: Number(canvas.dataset.mouseY) };
  }).catch(() => null);
  const start = observed || lastPositions.get(page) || {
    x: Math.round(viewport.width * 0.18),
    y: Math.round(viewport.height * 0.16),
  };

  await glideToPoint(page, start, target);
  await waitForPointerPaint(page);

  // 若悬停或滚动导致元素轻微位移，再补齐一次精准到位
  const boxAfter = await locator.boundingBox({ timeout: Math.min(timeout, 2000) }).catch(() => null);
  if (boxAfter) {
    const updated = computeCenter(boxAfter);
    if (Math.hypot(updated.x - target.x, updated.y - target.y) > 3) {
      await glideToPoint(page, target, updated);
      await waitForPointerPaint(page);
      target = updated;
    }
  }
  if (settleMs > 0) {
    await new Promise((done) => setTimeout(done, settleMs));
  }
  return { box: boxAfter || box, target };
}

// 平滑悬停：先让鼠标可见地滑到目标中心再触发 hover，禁止瞬间瞬移
export async function hoverWithPointer(page, locator, { timeout = 8000, settleMs = 140 } = {}) {
  const recording = contexts.get(page.context());
  if (!recording || recording.touch) return locator.hover({ timeout });
  await movePointerTo(page, locator, { timeout, settleMs });
  return locator.hover({ timeout });
}

// 平滑点击：强制等鼠标滑到目标按钮中心、画布渲染到位并停顿 settleMs 后才触发点击
export async function clickWithPointer(page, locator, { timeout = 8000, settleMs = 150 } = {}) {
  const recording = contexts.get(page.context());
  if (!recording) return locator.click({ timeout });
  if (recording.touch) return locator.tap({ timeout });

  await movePointerTo(page, locator, { timeout, settleMs });
  return locator.click({ timeout });
}
