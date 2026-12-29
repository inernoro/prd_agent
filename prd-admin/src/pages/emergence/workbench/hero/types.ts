import type { RiverLine } from './lines';
/** 外壳每帧交给特效的两样东西：构图和信号。特效只读，不碰 DOM */
export interface Rect { x0: number; y0: number; x1: number; y1: number }
export interface Layout {
  w: number; h: number;
  /** 核的圆心与按钮半径，单位是舞台里的 CSS 像素，y 向下。星体是它的九成 */
  core: { x: number; y: number; r: number };
  /** 主视觉往外能铺多远 */
  field: number;
  /** 文字和卡片所在的地方，主视觉在这里淡出，不压字 */
  quiet: [Rect, Rect];
  /** 桌面取输入框右侧，手机从输入框右上角绕开标题。 */
  source: { x: number; y: number };
  focused?: boolean;
  growing?: boolean;
  phone: boolean;
  /** 只画核本身，烤小版本用 */
  icon: boolean;
}
export interface Signals {
  time: number;
  /** 首帧渐入 0..1 */
  intro: number;
  pointer: { x: number; y: number; on: number };
  /** 鼠标离核有多近 0..1 */
  near: number;
  /** 打字的余温 0..1 */
  typing: number;
  /** 放进了材料 0..1 */
  fed: number;
  /** 按住 0..1 */
  press: number;
  /** 只在首页预览星尘展开，不发起业务请求 */
  bloom: number;
  /** 转场进度 0..1，0 是首页，1 是句子在核两边站好 */
  launch: number;
  /** 静帧：没有过程，直接给结果 */
  still: boolean;
}
/** 站到核两边的一句，每个字落在哪 */
export interface LandStrip { text: string; glyphs: { ch: string; x: number; y: number; size: number }[] }
export interface Fx {
  frame(sig: Signals, layout: Layout): void;
  /** 换一批句子：新的顺着河从入口涌进来，把原来的换掉 */
  lines(list: RiverLine[], rgb: (css: string) => [number, number, number]): void;
  /** 输入框里现在是什么。返回多出来几个字 */
  typed(text: string): number;
  land(strips: LandStrip[]): void;
  dispose(): void;
}
