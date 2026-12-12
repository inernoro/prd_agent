import { useState } from 'react';
import { Copy } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { copyToClipboard } from '@/lib/clipboard';
import { toast } from '@/lib/toast';
import { resolveMobileCompat } from '@/lib/mobileCompatibility';

const DISMISS_KEY = 'map.mobile-compat-dismissed.v1';

function readDismissed(): Set<string> {
  try {
    const raw = sessionStorage.getItem(DISMISS_KEY);
    if (!raw) return new Set();
    return new Set(JSON.parse(raw) as string[]);
  } catch {
    return new Set();
  }
}

function writeDismissed(set: Set<string>) {
  try {
    sessionStorage.setItem(DISMISS_KEY, JSON.stringify([...set]));
  } catch {
    // ignore
  }
}

/**
 * 只有手机上真的做不了事的页面（pc-only）才提醒一次；能看能点的页面不再每次顶一条黄色提示。
 * 由 AppShell 在手机视口下渲染，本次会话里关过就不再出现。
 */
export function MobileCompatGate({ pathname }: { pathname: string }) {
  const entry = resolveMobileCompat(pathname);
  const [dismissed, setDismissed] = useState<Set<string>>(() => readDismissed());
  if (entry?.level !== 'pc-only' || dismissed.has(pathname)) return null;

  const dismiss = () => {
    const next = new Set(dismissed).add(pathname);
    setDismissed(next);
    writeDismissed(next);
  };
  const copyLink = async () => {
    if (await copyToClipboard(window.location.href)) toast.success('链接已复制', '在电脑浏览器里打开');
    else toast.error('复制失败，请手动复制地址栏里的链接');
  };

  return (
    <div className="surface-backdrop fixed inset-0 z-[150] flex items-center justify-center px-5">
      <div role="dialog" aria-modal="true" aria-labelledby="mobile-compat-title" className="surface-popover w-full max-w-sm rounded-2xl p-5">
        <div id="mobile-compat-title" className="text-[17px] font-semibold text-token-primary">这一页更适合在电脑上用</div>
        <p className="mt-1 text-[14px] leading-relaxed text-token-secondary">{entry.note || '它需要大屏幕，手机上不好操作。'}</p>
        <div className="mt-5 flex gap-2">
          <Button variant="primary" className="h-11 flex-1" onClick={dismiss}>先看看</Button>
          <Button variant="secondary" className="h-11" onClick={() => { void copyLink(); }}><Copy size={15} />复制链接</Button>
        </div>
      </div>
    </div>
  );
}
