/**
 * 页面右下角主操作按钮（如知识库「+」）向全局浮层声明占位。
 *
 * 弹出的通知读 --page-fab-clearance 上移让位：哪个页面挂了按钮，哪个页面
 * 就自动让位，AppShell 不用按路由判断。曾经两者都贴右下角，周报提醒卡片把「+」整个盖住。
 */

/** 桌面端「+」占用的右下角高度：48px 按钮 + 24px 底边距，通知自己还留 20px 间隙。 */
export const CORNER_CLEARANCE = '72px';
export const CLEARANCE_VAR = '--page-fab-clearance';

// 同一时刻可能挂着两个「+」（知识库首页与库内浏览器），按引用计数，最后一个卸载才撤销声明
let cornerClaims = 0;

/**
 * 页面底部有一整条停靠栏（录音播放条）时，「+」坐进这条栏的右端，而不是压住它上面的内容。
 * 停靠栏自己读 --page-corner-inline 让出右端：24px 边距 + 48px 按钮 + 20px 间隙。
 */
export const CORNER_INLINE_VARS: Record<string, string> = { '--page-corner-inline': '92px' };
let inlineClaims = 0;

export function claimCornerInline(): () => void {
  inlineClaims += 1;
  const root = document.documentElement.style;
  for (const [key, value] of Object.entries(CORNER_INLINE_VARS)) root.setProperty(key, value);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    inlineClaims = Math.max(0, inlineClaims - 1);
    if (inlineClaims === 0) for (const key of Object.keys(CORNER_INLINE_VARS)) root.removeProperty(key);
  };
}

/** 声明占位，返回撤销函数（直接当 useEffect 的清理函数用）。 */
export function claimCornerClearance(): () => void {
  cornerClaims += 1;
  document.documentElement.style.setProperty(CLEARANCE_VAR, CORNER_CLEARANCE);
  let released = false;
  return () => {
    if (released) return; // 同一个声明撤销两次不能把别人的也减掉
    released = true;
    cornerClaims = Math.max(0, cornerClaims - 1);
    if (cornerClaims === 0) document.documentElement.style.removeProperty(CLEARANCE_VAR);
  };
}
