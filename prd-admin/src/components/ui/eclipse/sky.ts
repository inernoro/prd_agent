import sparks from '@/assets/eclipse/sparks.webp';
import drift from '@/assets/eclipse/drift.webp';
import { glintSize, starField } from './stars';
import { getThemeTransitionRadius } from '@/lib/themeTransition';
import { contactMs, dawnGatherAt, eclipseMs, nightSkyMs, starsFadeAt, starsSettleAt } from './motion';
import { eclipseDepth } from './depth';

const dawnOrbitMs = 2600;
const dawnSkyMs = dawnGatherAt + dawnOrbitMs;
type SettledSky = { elapsed: number; opacity: number };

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
  fire.src = sparks;
  ice.src = drift;
  trails.append(dust, fire, ice);
  layer.append(shade, trails, reflection, light);
  let animations: Animation[] = [];
  let contact: Animation | undefined;
  let night: Animation | undefined;

  // 在星空停留或淡出时反向，只采样一次总亮度和时间。亮星沿用这个时钟，无需逐颗读样式。
  function settledSky(): SettledSky | undefined {
    const elapsed = Number(night?.currentTime);
    if (elapsed >= starsSettleAt) return { elapsed, opacity: Number(getComputedStyle(dust).opacity) };
  }

  function clear() {
    for (const a of animations) {
      a.onfinish = null;
      a.cancel();
    }
    contact = undefined;
    night = undefined;
    animations = [];
    layer.remove();
    dust.style.backgroundImage = '';
    dust.replaceChildren();
    trails.style.maskImage = '';
    reflection.style.maskImage = '';
  }

  function play(box: DOMRect, dark: boolean, finish: () => void, previous?: SettledSky) {
    const x = box.right - box.height / 2,
      y = box.top + box.height / 2;
    const r = box.height * 0.442;
    const edge = getThemeTransitionRadius(x, y, window.innerWidth, window.innerHeight);
    const endRadius = edge * 1.16;
    const endAngle = 106;
    const depth = eclipseDepth(box);
    const field = starField(window.innerWidth, window.innerHeight, x, y, endRadius, endAngle, !dark);
    dust.style.backgroundImage = field.background;
    trails.style.maskImage = depth.trails;
    reflection.style.maskImage = depth.reflection;
    reflection.hidden = !depth.reflection;
    layer.classList.toggle('dawn', !dark);
    layer.style.setProperty('--sun-x', x + 'px');
    layer.style.setProperty('--sun-y', y + 'px');
    layer.style.setProperty('--sun-r', r + 'px');
    document.body.append(layer);
    const direction = dark ? 'normal' : 'reverse';
    const contactTiming: KeyframeAnimationOptions = { direction, duration: contactMs };
    // 星点位移、冷暖两层星轨、卡片反光及末段淡出共同起步，避免有一层提前收走。
    const orbitTiming: KeyframeAnimationOptions = {
      direction,
      duration: dark ? eclipseMs : dawnOrbitMs,
      delay: dark ? 0 : dawnGatherAt,
    };
    function run(target: HTMLElement, frames: Keyframe[], timing = orbitTiming) {
      const animation = target.animate(frames, { ...timing, fill: 'both' });
      animations.push(animation);
      return animation;
    }
    // 月缘点火后，金色先行，红紫色余迹扩散到远角；黎明沿原路收回。
    function orbit(offset: number, radius: number, angle: number, opacity: number, halfSize = 1024) {
      return { offset, transform: 'rotate(' + angle + 'deg) scale(' + radius / halfSize + ')', opacity };
    }
    function rim(offset: number, radius: number, opacity: number) {
      return orbit(offset, radius, 0, opacity, 480);
    }
    // 窄金色波峰照亮近边，较宽的紫色余辉随后掠过。只移动一层，卡片本身不参与动画。
    if (depth.reflection)
      run(wave, [
        rim(0.153, r, 0),
        rim(0.24, r * 4.7, 1),
        rim(0.36, edge * 0.42, 1),
        rim(0.52, edge * 0.82, 0.96),
        rim(0.65, edge * 1.17, 0.8),
        rim(0.79, edge * 1.53, 0.41),
        rim(0.94, edge * 1.88, 0),
      ]);
    // 天亮时星轨收拢到光源，最后一段整组淡出，让反光与星点自然交接。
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
    // 同一位置在入夜和天亮时各经过一次。天亮反播轨迹，星点和短轨始终共用落点与速度。
    const at = (nightMs: number, returnMs: number) =>
      dark ? nightMs / eclipseMs : 1 - returnMs / dawnOrbitMs;
    const cooling = [
      [at(480, 1960), r * 2.6, -22, 0],
      [at(840, 1450), edge * 0.48, 24, 0.46],
      [at(1130, 980), edge * 0.83, 63, 1],
      [at(1380, 630), edge * 1.02, 89, 0.92],
      [at(1590, 360), edge * 1.115, 101, 0.62],
      [at(1740, 160), edge * 1.15, 105, 0.27],
      [at(starsSettleAt, 0), endRadius, endAngle, 0],
    ];
    run(
      ice,
      cooling.map(([offset, radius, angle, opacity]) => orbit(offset, radius, angle, opacity)),
    );
    contact = run(
      light,
      [
        { offset: 0.08, opacity: 0 },
        { offset: 0.245, opacity: 0.54 },
        { offset: 0.286, opacity: 1 },
        { offset: 0.335, opacity: 0.72 },
        { offset: 0.49, opacity: 0.26 },
        { offset: 0.71, opacity: 0 },
      ],
      contactTiming,
    );
    // 天亮时沿用入夜的闪烁周期。中途反向保留相位，已闪完的亮星从亮处接续。
    field.glints.forEach(({ left, top, image }, i) => {
      const star = document.createElement('span');
      Object.assign(star.style, {
        position: 'absolute',
        left: left + 'px',
        top: top + 'px',
        width: glintSize + 'px',
        height: glintSize + 'px',
        backgroundImage: image,
      });
      dust.append(star);
      const cycle = 1100 + ((i * 293) % 490);
      const first = starsSettleAt + ((i * 617) % 1000);
      const delay = dark ? first : Math.max(-2 * cycle, first - (previous?.elapsed ?? starsSettleAt + 900));
      animations.push(
        star.animate(
          [
            { opacity: 1, easing: 'ease-in-out' },
            { opacity: 0.16 + (i % 5) * 0.05, easing: 'ease-in-out' },
            { opacity: 1 },
          ],
          { delay, duration: cycle, iterations: dark ? 2 : Math.ceil((dawnGatherAt - delay) / cycle) },
        ),
      );
    });
    // 亮度按点击后的实际时刻编排，独立于轨迹的播放方向。
    const duration = dark ? nightSkyMs : dawnSkyMs;
    const brightness = dark
      ? [
          [0, 0],
          [1040, 0],
          [1390, 0.33],
          [1660, 0.8],
          [starsSettleAt, 1],
          [starsFadeAt, 1],
          [duration, 0],
        ]
      : [
          [0, 0],
          [120, 0.32],
          [320, 1],
          [dawnGatherAt, 1],
          [dawnGatherAt + 410, 0.88],
          [dawnGatherAt + 840, 0.47],
          [dawnGatherAt + 1380, 0],
          [duration, 0],
        ];
    const fade = run(
      dust,
      brightness.map(([ms, opacity]) => ({
        offset: ms / duration,
        opacity: previous && ms < dawnGatherAt ? opacity + (1 - opacity) * previous.opacity : opacity,
        easing: ms === starsFadeAt ? 'ease-in-out' : 'linear',
      })),
      { duration, direction: 'normal' },
    );
    if (dark) night = fade;
    fade.onfinish = finish;
    run(
      dust,
      cooling.map(([offset, radius, angle]) => ({
        offset,
        transform: `rotate(${angle - endAngle}deg) scale(${radius / endRadius})`,
      })),
    );
    // 入夜才需要月影。天亮时浅色主题的阴影会提前照亮夜空。
    shade.hidden = !dark;
    if (dark) {
      run(
        shade,
        [
          { offset: 0, opacity: 0 },
          { offset: 0.21, opacity: 1 },
          { offset: 0.82, opacity: 1 },
          { offset: 1, opacity: 0 },
        ],
        contactTiming,
      );
    }
  }
  return {
    play,
    clear,
    settledSky,
    // 只剩余辉时，再次点击按原速度播放完整切换。
    get switching() {
      return !!contact && contact.playState !== 'finished';
    },
  };
}
