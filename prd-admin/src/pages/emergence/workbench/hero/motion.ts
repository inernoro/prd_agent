/**
 * 这一页要不要动，只在这里判断，首页、汇聚、画布和样式都认它。
 * 系统要求减少动态，或者没有显卡、靠处理器画（远程桌面、虚拟机，一直动会拖慢整页）时，先给静帧。
 * 点过「播放动效」就整页照常动，记在这个浏览器里；存不了就只管这一次。
 */
import { useSyncExternalStore } from 'react';

const KEY = 'emergence-hero-motion';
let said = false;
const allowed = () => { try { return said || localStorage.getItem(KEY) === 'on'; } catch { return said; } };
const reduced = () => window.matchMedia?.('(prefers-reduced-motion: reduce)');

/** 用一块小画布问一声：有没有 WebGL，是不是靠处理器画 */
let gpu: 'none' | 'software' | 'real' | undefined;
function probe() {
  if (gpu) return gpu;
  try {
    const gl = document.createElement('canvas').getContext('webgl2'), info = gl?.getExtension('WEBGL_debug_renderer_info');
    gpu = !gl ? 'none' : /swiftshader|llvmpipe|softpipe|basic render|software/i.test(String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER))) ? 'software' : 'real';
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
  } catch { gpu = 'none'; }
  return gpu;
}
/** 没有就不去加载特效代码 */
export const hasWebGL = () => probe() !== 'none';

export const isStill = () => ((reduced()?.matches ?? false) || probe() === 'software') && !allowed();

const heard = new Set<() => void>();
export const allowMotion = () => { said = true; try { localStorage.setItem(KEY, 'on'); } catch { /* 存不了就只管这一次 */ } heard.forEach(f => f()); };
const listen = (f: () => void) => { const media = reduced(); heard.add(f); media?.addEventListener?.('change', f); return () => { heard.delete(f); media?.removeEventListener?.('change', f); }; };
export const useStill = () => useSyncExternalStore(listen, isStill);
