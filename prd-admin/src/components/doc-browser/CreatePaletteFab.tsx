import { useContext, useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { Plus } from 'lucide-react';
import { useIsMobile } from '@/hooks/useBreakpoint';
import ContextMenu, { type ContextMenuItem } from '@/components/ui/ContextMenu';
import { MobileCreateSlot } from '@/components/mobile/createSlot';
import { MobileCreateSheet } from '@/components/mobile/MobileCreateSheet';
import { claimCornerClearance, claimCornerInline } from './cornerClearance';
import {
  CREATE_PALETTE_DOUBLE_ACTIVATION_MS,
  isCreatePaletteDoubleActivation,
} from './createPaletteGesture';

/**
 * 知识库「新增」在手机上停靠到底栏，电脑与独立窗口沿用右下角菜单。
 *
 * 单击打开和右键菜单同一套的菜单：常用的三四样直接列出，偶尔才用的收在「更多」后面。
 * 此前是竖排彩色圆钮加整屏蒙层：每一项一种颜色、一样大，看不出哪个常用，
 * 上传文件还要先点开一层分组。双击仍然直接开始录音。
 */
export function CreatePaletteFab({ items, onDoubleActivation, inlineCorner = false }: {
  items: ContextMenuItem[];
  /** 双击右下角主按钮时直接执行；单击仍展开原有新增菜单。 */
  onDoubleActivation?: () => void;
  /** 页面底部有停靠栏（录音播放条）：按钮坐进栏的右端，不压在栏上方的内容上。仅桌面生效。 */
  inlineCorner?: boolean;
}) {
  const isMobile = useIsMobile();
  const slot = useContext(MobileCreateSlot);
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const lastActivationRef = useRef<number | null>(null);
  const singleActivationTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (singleActivationTimerRef.current !== null) {
      window.clearTimeout(singleActivationTimerRef.current);
    }
  }, []);

  // 桌面端向全局浮层声明「右下角这块被主操作按钮占着」：弹出的通知
  // 按 --page-fab-clearance 上移让位。曾经两者都贴右下角，周报提醒卡片（z-120）把「+」
  // 整个盖住，真实点击落进卡片——是每日核心功能验收的命中测试抓出来的。
  // 由按钮自己声明而不是 AppShell 按路由判断：哪个页面挂了「+」，哪个页面就自动让位。
  const occupiesCorner = !isMobile && items.length > 0;
  useEffect(() => {
    if (!occupiesCorner) return;
    return claimCornerClearance();
  }, [occupiesCorner]);
  useEffect(() => {
    if (!occupiesCorner || !inlineCorner) return;
    return claimCornerInline();
  }, [occupiesCorner, inlineCorner]);

  if (items.length === 0) return null;

  // 手机端悬浮在底部 TabBar 之上；桌面端贴右下角
  const bottom = isMobile
    ? 'calc(env(safe-area-inset-bottom, 0px) + var(--mobile-tab-height, 56px) + 16px + var(--create-fab-preview-gap, 0px))'
    : inlineCorner ? '10px' : '24px';
  const right = isMobile ? '16px' : '24px';

  const handleMainActivation = (event: MouseEvent<HTMLButtonElement>) => {
    if (!onDoubleActivation) {
      setOpen(value => !value);
      return;
    }

    const now = event.timeStamp;
    if (isCreatePaletteDoubleActivation(lastActivationRef.current, now)) {
      lastActivationRef.current = null;
      if (singleActivationTimerRef.current !== null) {
        window.clearTimeout(singleActivationTimerRef.current);
        singleActivationTimerRef.current = null;
      }
      setOpen(false);
      onDoubleActivation();
      return;
    }

    lastActivationRef.current = now;
    singleActivationTimerRef.current = window.setTimeout(() => {
      singleActivationTimerRef.current = null;
      lastActivationRef.current = null;
      setOpen(value => !value);
    }, CREATE_PALETTE_DOUBLE_ACTIVATION_MS);
  };

  // 使用底栏原位操作，不让第二个悬浮按钮遮住正文。保留双击录音和跨应用快捷创建。
  if (isMobile && slot) {
    return createPortal(
      <>
        <button type="button" className="mobile-create-trigger" data-tour-id="doc-create-fab"
          aria-label="知识库新增" aria-haspopup="dialog" aria-expanded={open} onClick={handleMainActivation}>
          <span><Plus size={21} strokeWidth={2} /></span>
        </button>
        <MobileCreateSheet open={open} onClose={close} items={items} />
      </>,
      slot,
    );
  }

  const anchor = open ? buttonRef.current?.getBoundingClientRect() : undefined;
  return createPortal(
    <>
      {/* 菜单打开时按钮提到弹出的通知卡之上，收起后回到原层级 */}
      <button
        ref={buttonRef}
        type="button"
        data-tour-id="doc-create-fab"
        aria-label={open ? '收起新增菜单' : '新增内容；双击开始录音'}
        aria-haspopup="menu"
        aria-expanded={open}
        title="单击新增内容，双击直接录音"
        className={`create-fab ${open ? 'z-[130]' : 'z-40'}`}
        style={{ bottom, right }}
        onClick={handleMainActivation}
      >
        <Plus size={22} strokeWidth={2.2} />
      </button>
      {anchor && <ContextMenu items={items} x={anchor.right} y={anchor.top - 8} placement="above" anchorRef={buttonRef} onClose={close} label="新增内容" minWidth={200} />}
    </>,
    document.body,
  );
}
