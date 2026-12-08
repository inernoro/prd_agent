import { useCallback, type MouseEvent } from 'react';
import { useLocation } from 'react-router-dom';
import { SegmentPills } from '@/components/design/SegmentPills';
import { transitionThemeMode } from '@/lib/themeTransition';
import { THEME_MODE_OPTIONS } from '@/lib/themeModeRegistry';
import { useMobileThemeStore, type MobileThemeMode } from '@/stores/mobileThemeStore';

// 选项来自唯一注册表：漏掉「随系统」会让用户在别处选了它之后，这里三个都不高亮。
const OPTIONS = THEME_MODE_OPTIONS;

export function ThemeControl() {
  const location = useLocation();
  const value = useMobileThemeStore((state) => state.mode);
  const setMode = useMobileThemeStore((state) => state.setMode);
  const handleClick = useCallback(
    (next: MobileThemeMode, event: MouseEvent<HTMLButtonElement>) => {
      if (next === value) return;
      transitionThemeMode({
        mode: next,
        pathname: location.pathname,
        origin: event,
        commit: setMode,
      });
    },
    [location.pathname, setMode, value]
  );

  return (
    <SegmentPills
      ariaLabel="主题"
      options={OPTIONS.map(({ value: mode, label, icon: Icon }) => ({ value: mode, label, icon: <Icon size={13} /> }))}
      value={value}
      onChange={handleClick}
    />
  );
}
