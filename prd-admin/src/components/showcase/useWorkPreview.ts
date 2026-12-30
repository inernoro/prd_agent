import { useState } from 'react';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { useHistoryBackedView } from '@/hooks/useHistoryBackedView';

/** 从首页或广场打开全屏作品时，返回先关作品，列表保持挂载和原滚动位置。 */
export function useWorkPreview(param: 'submission' | 'filmPreview', enabled = true) {
  const mobile = useIsMobile();
  const [id, setId] = useState<string | null>(null);
  useHistoryBackedView({
    param,
    rememberPushedEntry: mobile,
    value: mobile && enabled ? id : null,
    onExit: () => setId(null),
    onRestore: (value) => {
      if (!mobile || !enabled || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) return false;
      setId(value);
    },
  });
  return [id, setId] as const;
}
