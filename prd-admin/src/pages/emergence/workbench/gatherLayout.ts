/** 行星和上下的字之间至少留这么多 */
const AIR = 14;
/** 行星中心离这一块顶边多远，名字在它下面 */
const FACE = 46;

/**
 * 行星在目标和进度之间怎么摆。目标折成两行、屏幕矮的时候，先往上挪，再缩小，不压到任何一边的字。
 * 返回行星中心的纵坐标和缩放。below 是目标的底边，above 是进度的顶边，tall 是行星连名字的高度。
 */
export function planetSpot({ wish, below, above, tall }: { /** 地方够时想放的位置 */ wish: number; below: number; above: number; tall: number }) {
  const top = below + AIR, bottom = above - AIR, scale = Math.min(1, Math.max(0.3, (bottom - top) / tall));
  /* 缩放以中心为准，先算这一块的中心能在哪 */
  const half = (tall * scale) / 2, middle = Math.max(top + half, Math.min(bottom - half, wish - FACE + tall / 2));
  return { y: middle - tall / 2 + FACE, scale };
}

/** 手机上句子一句一句往下排：互不重叠，最后一句也在进度上面。放不下的就不飘，数字照写实际选的 */
export function stripRows({ start, above, tall, count, wish }: { /** 第一句的中心 */ start: number; above: number; tall: number; count: number; wish: number }) {
  const least = tall + 4, room = above - AIR - tall / 2 - start, fit = Math.min(count, Math.max(1, Math.floor(room / least) + 1));
  return { fit, step: fit > 1 ? Math.min(Math.max(wish, least), room / (fit - 1)) : 0 };
}
