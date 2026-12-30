import { ease, mix, type Point } from './growth';
import type { Sky } from './starfield';

/** 打开和收回时复用首页的那块 WebGL 画布，镜头对齐真实星心。 */
export function skyCamera(page: HTMLElement, field: HTMLElement, sky: Sky) {
  const hero = page.querySelector<HTMLElement>('.emw-hero-fx')!;
  const distant = field.querySelector<HTMLElement>('.emw-outer-stars')!;
  const style = getComputedStyle(page);
  const value = (key: string) => parseFloat(style.getPropertyValue(key)) || 0;
  const x = value('--cx'), y = value('--cy') + value('--slide'), radius = value('--cr') || 60;
  const min = Math.min(.85, sky.core / radius);
  hero.style.transformOrigin = x + 'px ' + value('--cy') + 'px';
  field.style.transformOrigin = sky.x + 'px ' + sky.y + 'px';
  const focus = (at: Point, scale: number) => {
    hero.style.transform = 'translate3d(' + (at.x - x) + 'px,' + (at.y - y) + 'px,0) scale(' + scale * min + ')';
    field.style.transform = 'translate3d(' + (at.x - sky.x) + 'px,' + (at.y - sky.y) + 'px,0) scale(' + scale + ')';
  };
  return {
    focus,
    pull(t: number) {
      const k = min ** t;
      focus({ x: mix(x, sky.x, t), y: mix(y, sky.y, t) }, k / min);
      hero.style.setProperty('--emw-haze', Math.round(100 * (1 - ease(0, .6, t))) + '%');
      distant.style.opacity = String(Math.max(.002, ease(.03, .77, t)));
    },
    release() {
      hero.style.removeProperty('transform');
      hero.style.removeProperty('transform-origin');
      hero.style.removeProperty('--emw-haze');
    },
  };
}
