import type { ComponentPropsWithoutRef } from 'react';
import * as Popover from '@radix-ui/react-popover';
import { useIsMobile } from '@/hooks/useBreakpoint';

export { Trigger, Portal, Content } from '@radix-ui/react-popover';

function useTouchMenu() {
  const mobile = useIsMobile();
  return mobile || (typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches);
}

// 触屏点菜单外只收起这一层。浏览器会把缝隙里的轻触修正到附近的返回键或发送键。
export function Root(props: Omit<ComponentPropsWithoutRef<typeof Popover.Root>, 'modal'>) {
  const modal = useTouchMenu();
  return <Popover.Root {...props} modal={modal} />;
}

// 桌面上选尺寸要允许在画布与菜单之间往返，触屏上仍可点外部退出。
export function SizeContent(props: ComponentPropsWithoutRef<typeof Popover.Content>) {
  const touch = useTouchMenu();
  return <Popover.Content {...props} onInteractOutside={touch ? undefined : event => event.preventDefault()} />;
}
