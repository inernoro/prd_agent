/**
 * 这一页要不要动，只在这里判断，首页、汇聚、画布和样式都认它。
 * 系统要求减少动态，或者没有显卡、靠处理器画（远程桌面、虚拟机）时，先静着。
 * 点过「播放动效」就整页照常动，记在这个浏览器里；存不了就只管这一次。
 */
import { useSyncExternalStore } from 'react';

const KEY = 'emergence-hero-motion';
let said = false;
const allowed = () => { try { return said || localStorage.getItem(KEY) === 'on'; } catch { return said; } };
const reduced = () => window.matchMedia?.('(prefers-reduced-motion: reduce)');

/** 用一块小画布问一声。strict 时靠处理器画的当场回空，不真的建一块慢画布 */
const ask = (strict: boolean) => {
  try {
    const gl = document.createElement('canvas').getContext('webgl2', { failIfMajorPerformanceCaveat: strict }), info = gl?.getExtension('WEBGL_debug_renderer_info');
    const name = gl ? String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER)) : undefined;
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return name;
  } catch { return undefined; }
};
let real: boolean | undefined, any: boolean | undefined;
const hasGpu = () => { if (real === undefined) { const name = ask(true); real = name !== undefined && !/swiftshader|llvmpipe|softpipe|basic render|software/i.test(name); } return real; };
/** 能不能画。没有显卡时，点了「播放动效」才真的去问；画不了就不加载特效代码 */
export const hasWebGL = () => hasGpu() || (any ??= ask(false) !== undefined);

/** 没有显卡又没点过「播放动效」：一帧都不画，直接用静态图。只画一帧，处理器也要好几秒，会拖住整页 */
export const onlyImage = () => !hasGpu() && !allowed();
export const isStill = () => ((reduced()?.matches ?? false) || !hasGpu()) && !allowed();

const heard = new Set<() => void>();
export const allowMotion = () => { said = true; try { localStorage.setItem(KEY, 'on'); } catch { /* 存不了就只管这一次 */ } heard.forEach(f => f()); };
const listen = (f: () => void) => { const media = reduced(); heard.add(f); media?.addEventListener?.('change', f); return () => { heard.delete(f); media?.removeEventListener?.('change', f); }; };
// 手机接手只播放预渲染帧，不需要创建或检测 WebGL 上下文。
const stillFrames = () => !allowed() && Boolean(reduced()?.matches);
export const useStill = (framesOnly = false) => useSyncExternalStore(listen, framesOnly ? stillFrames : isStill);
