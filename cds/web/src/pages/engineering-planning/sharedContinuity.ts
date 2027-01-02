/**
 * 共享元素界面连续性引擎（借鉴 015-ui-continuity）：
 * 在「决策时间线」与「里程碑档案」之间切换时，不粗暴整窗放大，
 * 而是让 4 组真实共享对象（标题导航、里程碑本身、关联分支、归属决策）
 * 各自沿真实几何路径连续滑移，旧视角独有内容 0–32% 退场，新视角独有内容
 * 与外层纸面容器 44–100% 落位浮现；全程可打断且尊重 prefers-reduced-motion。
 */

const CONTINUITY_EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';
export const CONTINUITY_ENTER_MS = 420;
export const CONTINUITY_RETURN_MS = 340;

type ActiveHandle = { cancel: () => void };

interface SharedSnapshot {
  key: string;
  el: HTMLElement;
  rect: DOMRect;
  radius: string;
  fontSize: number;
  kind: 'box' | 'text-nav';
  title: string;
  kicker: string;
  sub: string;
  accent: string;
}

export class SharedContinuityController {
  private anims: ActiveHandle[] = [];
  private cleanupNodes: HTMLElement[] = [];

  prefersReducedMotion(): boolean {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  cancel(): void {
    for (const handle of this.anims) {
      try { handle.cancel(); } catch { /* ignore */ }
    }
    this.anims = [];
    for (const node of this.cleanupNodes) {
      node.parentNode?.removeChild(node);
    }
    this.cleanupNodes = [];
    if (typeof document !== 'undefined') {
      document.querySelectorAll<HTMLElement>('[data-flight-hidden]').forEach(el => {
        el.style.visibility = '';
        el.removeAttribute('data-flight-hidden');
      });
    }
  }

  private collectSnapshots(container: HTMLElement | null): Record<string, SharedSnapshot> {
    const map: Record<string, SharedSnapshot> = {};
    if (!container || typeof window === 'undefined') return map;
    container.querySelectorAll<HTMLElement>('[data-shared]').forEach(el => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const key = el.getAttribute('data-shared');
      if (!key) return;
      const cs = window.getComputedStyle(el);
      map[key] = {
        key,
        el,
        rect,
        radius: cs.borderRadius || '0.72rem',
        fontSize: parseFloat(cs.fontSize) || 14,
        kind: el.getAttribute('data-shared-kind') === 'text-nav' ? 'text-nav' : 'box',
        title: el.getAttribute('data-shared-title') || el.textContent?.trim() || '',
        kicker: el.getAttribute('data-shared-kicker') || '',
        sub: el.getAttribute('data-shared-sub') || '',
        accent: el.getAttribute('data-shared-accent') || '',
      };
    });
    return map;
  }

  captureOutgoing(outgoingEl: HTMLElement | null): {
    snapshots: Record<string, SharedSnapshot>;
    ghost: HTMLElement | null;
  } {
    this.cancel();
    if (!outgoingEl || this.prefersReducedMotion() || typeof document === 'undefined' || typeof outgoingEl.animate !== 'function') {
      return { snapshots: {}, ghost: null };
    }
    const snapshots = this.collectSnapshots(outgoingEl);
    const outRect = outgoingEl.getBoundingClientRect();
    const ghost = outgoingEl.cloneNode(true) as HTMLElement;
    ghost.className = 'dt-ghost-stage';
    ghost.removeAttribute('id');
    ghost.style.left = `${outRect.left}px`;
    ghost.style.top = `${outRect.top}px`;
    ghost.style.width = `${outRect.width}px`;
    ghost.style.height = `${Math.min(outRect.height, window.innerHeight - outRect.top + 80)}px`;
    document.body.appendChild(ghost);
    this.cleanupNodes.push(ghost);
    return { snapshots, ghost };
  }

  playIncoming(
    outgoing: { snapshots: Record<string, SharedSnapshot>; ghost: HTMLElement | null },
    incomingEl: HTMLElement | null,
    durationMs: number,
    onDone?: () => void,
  ): void {
    if (!incomingEl || !outgoing.ghost || this.prefersReducedMotion() || typeof incomingEl.animate !== 'function') {
      this.cancel();
      onDone?.();
      return;
    }

    const firstMap = outgoing.snapshots;
    const lastMap = this.collectSnapshots(incomingEl);
    const matchedKeys = Object.keys(firstMap).filter(k => Boolean(lastMap[k]));

    // 1. 隐藏快照中的共享对象，旧视角独有内容前 32% 退场
    for (const key of matchedKeys) {
      const gEl = outgoing.ghost.querySelector<HTMLElement>(`[data-shared="${key.replace(/"/g, '\\"')}"]`);
      if (gEl) gEl.style.visibility = 'hidden';
    }
    this.anims.push(
      outgoing.ghost.animate([{ opacity: 1 }, { opacity: 0 }], {
        duration: Math.round(durationMs * 0.32),
        easing: 'ease-out',
        fill: 'forwards',
      }),
    );

    // 2. 新视角独有元素与外层纸面容器延迟至 44% 浮现，避免飞行中露空壳
    const matchedSet = new Set(matchedKeys);
    const enterOnly: HTMLElement[] = Array.from(incomingEl.querySelectorAll<HTMLElement>('[data-enter-only]'));
    for (const key of Object.keys(lastMap)) {
      if (!matchedSet.has(key)) enterOnly.push(lastMap[key].el);
    }
    enterOnly.forEach((node, idx) => {
      const delay = Math.round(durationMs * 0.44) + Math.min(idx * 18, 65);
      this.anims.push(
        node.animate(
          [
            { opacity: 0, transform: 'translate3d(0, 0.28rem, 0)' },
            { opacity: 1, transform: 'translate3d(0, 0, 0)' },
          ],
          { duration: Math.round(durationMs * 0.56), delay, easing: CONTINUITY_EASE, fill: 'backwards' },
        ),
      );
    });
    incomingEl.querySelectorAll<HTMLElement>('[data-surface-fade]').forEach(surf => {
      this.anims.push(
        surf.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: Math.round(durationMs * 0.52),
          delay: Math.round(durationMs * 0.44),
          easing: 'ease-out',
          fill: 'backwards',
        }),
      );
    });

    // 3. 共享元素直接点对点滑移
    for (const key of matchedKeys) {
      const f = firstMap[key];
      const l = lastMap[key];
      if (l.kind === 'text-nav') {
        const dx = f.rect.left - l.rect.left;
        const dy = (f.rect.top + f.rect.height / 2) - (l.rect.top + l.rect.height / 2);
        const scale = Math.max(0.55, Math.min(1.8, f.fontSize / Math.max(10, l.fontSize)));
        this.anims.push(
          l.el.animate(
            [
              { transform: `translate3d(${dx}px, ${dy}px, 0) scale(${scale})` },
              { transform: 'translate3d(0, 0, 0) scale(1)' },
            ],
            { duration: durationMs, easing: CONTINUITY_EASE },
          ),
        );
        continue;
      }

      l.el.setAttribute('data-flight-hidden', '1');
      l.el.style.visibility = 'hidden';

      const flight = document.createElement('div');
      flight.className = 'dt-flight-box';
      const accent = l.accent || f.accent;
      if (accent) flight.setAttribute('data-accent', accent);
      const kickerTone = accent === 'ok' ? 'ok' : accent === 'info' ? 'info' : 'primary';
      const inner = document.createElement('div');
      inner.className = 'dt-flight-inner';
      if (l.kicker || f.kicker) {
        const kickerEl = document.createElement('div');
        kickerEl.className = 'dt-flight-kicker';
        kickerEl.setAttribute('data-tone', kickerTone);
        const dot = document.createElement('span');
        dot.className = 'dt-flight-dot';
        const span = document.createElement('span');
        span.textContent = l.kicker || f.kicker;
        kickerEl.append(dot, span);
        inner.appendChild(kickerEl);
      }
      const titleEl = document.createElement('p');
      titleEl.className = 'dt-flight-title';
      titleEl.textContent = l.title || f.title;
      inner.appendChild(titleEl);
      if (l.sub || f.sub) {
        const subEl = document.createElement('p');
        subEl.className = 'dt-flight-sub';
        subEl.textContent = l.sub || f.sub;
        inner.appendChild(subEl);
      }
      flight.appendChild(inner);
      document.body.appendChild(flight);
      this.cleanupNodes.push(flight);

      this.anims.push(
        flight.animate(
          [
            {
              left: `${f.rect.left}px`,
              top: `${f.rect.top}px`,
              width: `${f.rect.width}px`,
              height: `${f.rect.height}px`,
              borderRadius: f.radius,
            },
            {
              left: `${l.rect.left}px`,
              top: `${l.rect.top}px`,
              width: `${l.rect.width}px`,
              height: `${l.rect.height}px`,
              borderRadius: l.radius,
            },
          ],
          { duration: durationMs, easing: CONTINUITY_EASE, fill: 'forwards' },
        ),
      );

      const handoverTimer = window.setTimeout(() => {
        l.el.style.visibility = '';
        l.el.removeAttribute('data-flight-hidden');
        this.anims.push(
          flight.animate([{ opacity: 1 }, { opacity: 0 }], {
            duration: 90,
            easing: 'ease-out',
            fill: 'forwards',
          }),
        );
      }, Math.max(80, durationMs - 65));
      this.anims.push({ cancel: () => window.clearTimeout(handoverTimer) });
    }

    const doneTimer = window.setTimeout(() => {
      this.cancel();
      onDone?.();
    }, durationMs + 55);
    this.anims.push({ cancel: () => window.clearTimeout(doneTimer) });
  }
}
