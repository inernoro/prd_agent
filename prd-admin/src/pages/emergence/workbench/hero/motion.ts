/** 系统要求减少动态时先给静帧。点过「播放动效」就记在这个浏览器里；存不了就只管这一次 */
const KEY = 'emergence-hero-motion';
const reduced = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
const allowed = () => { try { return localStorage.getItem(KEY) === 'on'; } catch { return false; } };
export const startsStill = () => reduced() && !allowed();
export const allowMotion = () => { try { localStorage.setItem(KEY, 'on'); } catch { /* 存不了就当没点过 */ } };

let webgl: boolean | undefined;
/** 先用一块小画布问一声，没有就不去加载特效代码 */
export function hasWebGL() {
  if (webgl !== undefined) return webgl;
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    webgl = Boolean(gl);
  } catch { webgl = false; }
  return webgl;
}
