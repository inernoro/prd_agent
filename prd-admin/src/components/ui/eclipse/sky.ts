import sparks from '@/assets/eclipse/sparks.webp';
import drift from '@/assets/eclipse/drift.webp';
import stars from '@/assets/eclipse/stars.webp';
import { getThemeTransitionRadius } from '@/lib/themeTransition';
import { contactMs, eclipseMs } from './motion';
import { eclipseDepth } from './depth';

// 预先取回两层透明星轨，切换过程中只做位移、旋转、透明度合成。
export function createSky() {
  const layer = document.createElement('div');
  layer.className = 'daylight-eclipse';
  layer.setAttribute('aria-hidden', 'true');
  const shade = document.createElement('div');
  shade.className = 'eclipse-shade';
  const trails = document.createElement('div');
  trails.className = 'eclipse-trails';
  const reflection = document.createElement('div');
  reflection.className = 'eclipse-reflection';
  const wave = document.createElement('div');
  wave.className = 'eclipse-wave';
  reflection.append(wave);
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
  trails.append(dust, fire, ice);
  layer.append(shade, trails, reflection, light);
  let animations: Animation[] = [];
  let contact: Animation | undefined;

  function clear() {
    for (const a of animations) {
      a.onfinish = null;
      a.cancel();
    }
    contact = undefined;
    animations = [];
    layer.remove();
    trails.style.maskImage = '';
    reflection.style.maskImage = '';
  }

  function play(box: DOMRect, dark: boolean, finish: () => void) {
    const x = box.right - box.height / 2,
      y = box.top + box.height / 2;
    const r = box.height * 0.442;
    const edge = getThemeTransitionRadius(x, y, window.innerWidth, window.innerHeight);
    const depth = eclipseDepth(box);
    trails.style.maskImage = depth.trails;
    reflection.style.maskImage = depth.reflection;
    reflection.hidden = !depth.reflection;
    layer.classList.toggle('dawn', !dark);
    layer.style.setProperty('--sun-x', x + 'px');
    layer.style.setProperty('--sun-y', y + 'px');
    layer.style.setProperty('--sun-r', r + 'px');
    document.body.append(layer);
    const timing: KeyframeAnimationOptions = {
      direction: dark ? 'normal' : 'reverse',
      fill: 'both',
    };
    function run(target: HTMLElement, frames: Keyframe[], duration = eclipseMs) {
      const animation = target.animate(frames, { ...timing, duration });
      animations.push(animation);
      return animation;
    }
    // 月缘点火后，金色先行，红紫色余迹扩散到远角；黎明沿原路收回。
    function orbit(offset: number, radius: number, angle: number, opacity: number) {
      return { offset, transform: 'rotate(' + angle + 'deg) scale(' + radius / 480 + ')', opacity };
    }
    // 窄金色波峰照亮近边，较宽的紫色余辉随后掠过。只移动一层，卡片本身不参与动画。
    if (depth.reflection)
      run(wave, [
        orbit(0.153, r, 0, 0),
        orbit(0.24, r * 4.7, 0, 1),
        orbit(0.36, edge * 0.42, 0, 1),
        orbit(0.52, edge * 0.82, 0, 0.96),
        orbit(0.65, edge * 1.17, 0, 0.8),
        orbit(0.79, edge * 1.53, 0, 0.41),
        orbit(0.94, edge * 1.88, 0, 0),
      ]);
    // 天亮后星轨收拢到光源，最后一段整组淡出，让反光与星点自然交接。
    if (!dark) {
      run(trails, [
        { offset: 0, opacity: 0 },
        { offset: 0.15, opacity: 0 },
        { offset: 0.25, opacity: 0.78 },
        { offset: 0.35, opacity: 1 },
        { offset: 1, opacity: 1 },
      ]);
    }
    run(fire, [
      orbit(0.153, r, -86, 0),
      orbit(0.223, r * 3.6, -42, 1),
      orbit(0.342, edge * 0.38, 4, 1),
      orbit(0.49, edge * 0.71, 46, 0.92),
      orbit(0.65, edge * 1.01, 82, 0.42),
      orbit(0.755, edge * 1.2, 109, 0),
    ]);
    run(ice, [
      orbit(0.24, r * 2.6, -22, 0),
      orbit(0.42, edge * 0.48, 24, 0.52),
      orbit(0.565, edge * 0.83, 63, 0.94),
      orbit(0.71, edge * 1.12, 103, 0.7),
      orbit(0.84, edge * 1.32, 123, 0.32),
      orbit(0.935, edge * 1.42, 135, 0),
    ]);
    run(
      light,
      [
        { offset: 0.08, opacity: 0 },
        { offset: 0.245, opacity: 0.54 },
        { offset: 0.286, opacity: 1 },
        { offset: 0.335, opacity: 0.72 },
        { offset: 0.49, opacity: 0.26 },
        { offset: 0.71, opacity: 0 },
      ],
      contactMs,
    );
    run(dust, [
      { offset: 0.42, opacity: 0 },
      { offset: 0.68, opacity: 0.69 },
      { offset: 0.8, opacity: 0.86 },
      { offset: 1, opacity: 0 },
    ]).onfinish = finish;
    contact = run(
      shade,
      [
        { offset: 0, opacity: 0 },
        { offset: 0.21, opacity: 1 },
        { offset: 0.82, opacity: 1 },
        { offset: 1, opacity: 0 },
      ],
      contactMs,
    );
  }
  return {
    play,
    clear,
    // 只剩余辉时，再次点击按原速度播放完整切换。
    get switching() {
      return !!contact && contact.playState !== 'finished';
    },
  };
}
