import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';

type LayoutState = {
  navCollapsed: boolean;
  fullBleedMain: boolean;
  /**
   * 主区零外边距，但侧栏照常保留。给「自带左右分栏、自己就是一整屏」的工作区用
   *（知识库库内）：外面再留一圈 16px，分栏就成了浮在底色上的又一个框。
   * 与 fullBleedMain 的区别：那一档会连侧栏一起收起。
   */
  edgeToEdgeMain: boolean;
  /** 移动端抽屉导航是否打开 */
  mobileDrawerOpen: boolean;
  setNavCollapsed: (v: boolean) => void;
  setFullBleedMain: (v: boolean) => void;
  setEdgeToEdgeMain: (v: boolean) => void;
  toggleNavCollapsed: () => void;
  setMobileDrawerOpen: (v: boolean) => void;
};

export const useLayoutStore = create<LayoutState>()(
  persist(
    (set, get) => ({
      navCollapsed: true,
      fullBleedMain: false,
      edgeToEdgeMain: false,
      mobileDrawerOpen: false,
      setNavCollapsed: (v) => set({ navCollapsed: Boolean(v) }),
      setFullBleedMain: (v) => set({ fullBleedMain: Boolean(v) }),
      setEdgeToEdgeMain: (v) => set({ edgeToEdgeMain: Boolean(v) }),
      toggleNavCollapsed: () => set({ navCollapsed: !get().navCollapsed }),
      setMobileDrawerOpen: (v) => set({ mobileDrawerOpen: Boolean(v) }),
    }),
    {
      name: 'prd-admin-layout',
      storage: createJSONStorage(() => sessionStorage),
      // 只持久化侧边栏折叠状态；fullBleed / mobileDrawerOpen 属于临时态
      partialize: (s) => ({ navCollapsed: s.navCollapsed }),
    }
  )
);


