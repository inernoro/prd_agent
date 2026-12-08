import { create } from 'zustand';

type LayoutState = {
  /** 主区占满整屏，左侧导航一起收起 */
  fullBleedMain: boolean;
  /**
   * 主区零外边距，但侧栏照常保留。给「自带左右分栏、自己就是一整屏」的工作区用
   *（知识库库内）：外面再留一圈 16px，分栏就成了浮在底色上的又一个框。
   * 与 fullBleedMain 的区别：那一档会连侧栏一起收起。
   */
  edgeToEdgeMain: boolean;
  /** 移动端抽屉导航是否打开 */
  mobileDrawerOpen: boolean;
  setFullBleedMain: (v: boolean) => void;
  setEdgeToEdgeMain: (v: boolean) => void;
  setMobileDrawerOpen: (v: boolean) => void;
};

export const useLayoutStore = create<LayoutState>()((set) => ({
  fullBleedMain: false,
  edgeToEdgeMain: false,
  mobileDrawerOpen: false,
  setFullBleedMain: (v) => set({ fullBleedMain: Boolean(v) }),
  setEdgeToEdgeMain: (v) => set({ edgeToEdgeMain: Boolean(v) }),
  setMobileDrawerOpen: (v) => set({ mobileDrawerOpen: Boolean(v) }),
}));
