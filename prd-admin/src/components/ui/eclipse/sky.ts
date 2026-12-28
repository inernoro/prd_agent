import sparks from '@/assets/eclipse/sparks.webp';
import drift from '@/assets/eclipse/drift.webp';
import stars from '@/assets/eclipse/stars.webp';
import { getThemeTransitionRadius } from '@/lib/themeTransition';
import { eclipseMs } from './motion';

// 预先取回两层透明星轨，切换过程中只做位移、旋转、透明度合成。
export function createSky() {
  const layer = document.createElement('div');
  layer.className = 'daylight-eclipse';
  layer.setAttribute('aria-hidden', 'true');
  const dust = document.createElement('div');
  dust.className = 'eclipse-dust';
  const light = document.createElement('div');
  light.className = 'eclipse-light';
  const fire = new Image();
  const ice = new Image();
  const field = new Image();
  fire.src = sparks;
  ice.src = drift;
  field.src = stars;
  dust.style.backgroundImage = 'url("' + field.src + '")';
  layer.append(dust, fire, ice, light);
  let animations: Animation[] = [];

  function clear() {
    for (const a of animations) {
      a.onfinish = null;
      a.cancel();
    }
    animations = [];
    layer.remove();
  }

  function play(box: DOMRect, dark: boolean, finish: () => void) {
    const x = box.right - box.height / 2,
      y = box.top + box.height / 2;
    const r = box.height * 0.442;
    const edge = getThemeTransitionRadius(x, y, window.innerWidth, window.innerHeight);
    layer.style.setProperty('--sun-x', x + 'px');
    layer.style.setProperty('--sun-y', y + 'px');
    layer.style.setProperty('--sun-r', r + 'px');
    document.body.append(layer);
    const timing: KeyframeAnimationOptions = {
      duration: eclipseMs,
      direction: dark ? 'normal' : 'reverse',
      fill: 'both',
    };
    function run(target: HTMLElement, frames: Keyframe[]) {
      const animation = target.animate(frames, timing);
      animations.push(animation);
      return animation;
    }
    // 月缘点火后，金色先行，红紫色余迹扩散到远角；黎明沿原路收回。
    function orbit(offset: number, radius: number, angle: number, opacity: number) {
      return { offset, transform: 'rotate(' + angle + 'deg) scale(' + radius / 480 + ')', opacity };
    }
    run(fire, [
      orbit(0.235, r, -86, 0),
      orbit(0.302, r * 3.6, -42, 1),
      orbit(0.39, edge * 0.38, 4, 1),
      orbit(0.49, edge * 0.71, 46, 0.92),
      orbit(0.6, edge * 1.01, 82, 0.42),
      orbit(0.72, edge * 1.2, 109, 0),
    ]);
    run(ice, [
      orbit(0.34, r * 2.6, -22, 0),
      orbit(0.45, edge * 0.48, 24, 0.52),
      orbit(0.55, edge * 0.83, 63, 0.94),
      orbit(0.69, edge * 1.12, 103, 0.7),
      orbit(0.8, edge * 1.32, 123, 0.32),
      orbit(0.925, edge * 1.42, 135, 0),
    ]);
    run(light, [
      { offset: 0.08, opacity: 0 },
      { offset: 0.245, opacity: 0.54 },
      { offset: 0.286, opacity: 1 },
      { offset: 0.335, opacity: 0.72 },
      { offset: 0.49, opacity: 0.26 },
      { offset: 0.71, opacity: 0 },
    ]);
    run(dust, [
      { offset: 0.42, opacity: 0 },
      { offset: 0.68, opacity: 0.69 },
      { offset: 0.8, opacity: 0.86 },
      { offset: 1, opacity: 0 },
    ]).onfinish = finish;
    run(layer, [
      { offset: 0, opacity: 0 },
      { offset: 0.21, opacity: 1 },
      { offset: 0.82, opacity: 1 },
      { offset: 1, opacity: 0 },
    ]);
  }
  return { play, clear };
}
