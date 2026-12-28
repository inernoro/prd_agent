import { cn } from '@/lib/cn';
import { glassPanel } from '@/lib/glassStyles';

export function selectSizeClass(uiSize: 'sm' | 'md') {
  return uiSize === 'sm' ? 'h-9 rounded-lg text-sm' : 'h-10 rounded-xl text-[13px]';
}

export function selectPaddingLeft(hasLeftIcon: boolean) {
  return hasLeftIcon ? 'pl-9' : 'px-3';
}

export const selectTriggerBase = 'relative w-full pr-9 outline-none transition-colors flex items-center';

export function selectTriggerClass(args: {
  uiSize: 'sm' | 'md';
  hasLeftIcon: boolean;
  disabled?: boolean;
  className?: string;
}) {
  return cn(
    selectTriggerBase,
    selectPaddingLeft(args.hasLeftIcon),
    'hover:border-token-subtle',
    'focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/20',
    selectSizeClass(args.uiSize),
    args.disabled ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer',
    args.className
  );
}

export const selectTriggerStyle: React.CSSProperties = {
  background: 'var(--bg-input)',
  border: '1px solid var(--border-subtle)',
  color: 'var(--text-primary)',
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
};

export const selectContentClass = 'z-[120] rounded-xl overflow-hidden';

export const selectContentStyle: React.CSSProperties = {
  ...glassPanel,
  minWidth: 'var(--radix-select-trigger-width)',
  maxHeight: 'var(--radix-select-content-available-height)',
};

export const selectViewportClass = 'p-1';

export const selectViewportStyle: React.CSSProperties = {
  maxHeight: 240,
  overflow: 'auto',
};

export const selectItemClass = cn(
  'px-3 py-2 rounded-md text-sm cursor-pointer outline-none whitespace-nowrap',
  'hover-bg-soft',
  'focus:bg-token-nested',
  'data-[highlighted]:bg-token-nested',
  'data-[disabled]:opacity-40 data-[disabled]:pointer-events-none'
);

export const selectLabelClass = 'px-3 py-2 text-[11px] uppercase tracking-wide';
