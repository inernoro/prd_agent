const contexts = new WeakMap();
const lastPositions = new WeakMap();
const traceLifetime = 480;
const ringLifetime = 540;

export async function installRecordingPointer(context, { touch = false } = {}) {
  await context.addInitScript(({ traceLifetime, ringLifetime }) => {
    let canvas;
    let mouse;
    let ring;
    let frame = 0;
    const trace = [];

    function paint(now) {
      frame = 0;
      if (!document.documentElement) return;
      if (!canvas) {
        canvas = document.createElement('canvas');
        canvas.setAttribute('data-recording-pointer', '');
        canvas.setAttribute('aria-hidden', 'true');
        canvas.style.cssText =
          'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:2147483647;';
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
      for (let i = 1; i < trace.length; i++) {
        const previous = trace[i - 1];
        const point = trace[i];
        // A jump supplies only two endpoints. Leave it unconnected unless real input sampled the route.
        if (point.time - previous.time > 110 || Math.hypot(point.x - previous.x, point.y - previous.y) > 100) continue;
        graphics.beginPath();
        graphics.moveTo(previous.x, previous.y);
        graphics.lineTo(point.x, point.y);
        graphics.globalAlpha = 0.9 * Math.max(0, 1 - (now - previous.time) / traceLifetime);
        graphics.lineWidth = 5;
        graphics.strokeStyle = '#121826';
        graphics.stroke();
        graphics.lineWidth = 2.5;
        graphics.strokeStyle = '#7de6fd';
        graphics.stroke();
      }
      graphics.globalAlpha = 1;

      if (mouse) {
        // The white arrow's tip and the press ring share the event's viewport coordinates.
        graphics.save();
        graphics.translate(mouse.x, mouse.y);
        graphics.beginPath();
        graphics.moveTo(0, 0);
        for (const [x, y] of [[0, 19], [5, 14], [9, 22], [13, 20], [9, 12], [16, 12]]) graphics.lineTo(x, y);
        graphics.closePath();
        graphics.lineWidth = 2.5;
        graphics.strokeStyle = '#121826';
        graphics.stroke();
        graphics.fillStyle = '#ffffff';
        graphics.fill();
        graphics.restore();
        canvas.dataset.mouseX = mouse.x;
        canvas.dataset.mouseY = mouse.y;
      }
      if (ring && now - ring.time < ringLifetime) {
        const progress = Math.max(0, (now - ring.time) / ringLifetime);
        graphics.globalAlpha = 1 - progress;
        graphics.beginPath();
        graphics.arc(ring.x, ring.y, 9 + 12 * progress, 0, 2 * Math.PI);
        graphics.lineWidth = 5;
        graphics.strokeStyle = '#121826';
        graphics.stroke();
        graphics.lineWidth = 2.5;
        graphics.strokeStyle = '#ffd66f';
        graphics.stroke();
        graphics.globalAlpha = 1;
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
        if (trace.length > 48) trace.shift();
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

// The locator still performs the click and rechecks the hit target after hover or layout changes.
export async function clickWithPointer(page, locator, { timeout = 8000 } = {}) {
  const recording = contexts.get(page.context());
  if (!recording) return locator.click({ timeout });
  if (recording.touch) return locator.tap({ timeout });

  // A trial click can already move the browser cursor to the target during its hit test.
  // Scroll without input first so the recording captures the movement from the actual start.
  const visible = await locator.scrollIntoViewIfNeeded({ timeout }).then(() => true, () => false);
  if (!visible) return locator.click({ timeout });
  const box = await locator.boundingBox({ timeout });
  const viewport = page.viewportSize();
  if (box && viewport) {
    const target = {
      x: (Math.max(0, box.x) + Math.min(viewport.width, box.x + box.width)) / 2,
      y: (Math.max(0, box.y) + Math.min(viewport.height, box.y + box.height)) / 2,
    };
    const observed = await page.evaluate(() => {
      const canvas = document.querySelector('canvas[data-recording-pointer]');
      if (!canvas?.hasAttribute('data-mouse-x')) return null;
      return { x: Number(canvas.dataset.mouseX), y: Number(canvas.dataset.mouseY) };
    });
    const start = observed || lastPositions.get(page) || { x: 0, y: 0 };
    const distance = Math.hypot(target.x - start.x, target.y - start.y);
    const steps = distance > 0 ? Math.min(18, Math.max(4, Math.ceil(distance / 55))) : 0;
    for (let i = 1; i <= steps; i++) {
      await page.mouse.move(start.x + (target.x - start.x) * i / steps, start.y + (target.y - start.y) * i / steps);
      await new Promise((done) => setTimeout(done, 22));
    }
    lastPositions.set(page, target);
  }
  return locator.click({ timeout });
}
