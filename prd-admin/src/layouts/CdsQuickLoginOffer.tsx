import { useEffect, useState } from 'react';
import { Link2, X } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/design/Button';
import { glassToast } from '@/lib/glassStyles';
import { canOfferCdsQuickLogin } from '@/services/real/auth';

const ACCOUNT_BINDING_PATH = '/settings?tab=account&bindCds=1';

export function CdsQuickLoginOffer({ userId }: { userId?: string }) {
  const [visible, setVisible] = useState(false);
  const navigate = useNavigate();

  useEffect(() => {
    if (!userId) return;
    const noticeKey = `map:cds-quick-login-offer:${userId}`;
    try {
      if (sessionStorage.getItem(noticeKey)) return;
    } catch {
      // Private browsing can disable storage without disabling the offer.
    }

    let active = true;
    void canOfferCdsQuickLogin().then((eligible) => {
      if (!active || !eligible) return;
      try {
        sessionStorage.setItem(noticeKey, 'shown');
      } catch {
        // The mounted component can still be dismissed.
      }
      setVisible(true);
    }).catch(() => { /* Availability does not block MAP. */ });
    return () => { active = false; };
  }, [userId]);

  if (!visible) return null;

  return (
    <aside
      aria-label="CDS 快捷登录提示"
      className="fixed inset-x-3 bottom-[calc(var(--mobile-tab-height,60px)+env(safe-area-inset-bottom,0px)+0.75rem)] z-[70] rounded-xl p-4 shadow-lg sm:inset-x-auto sm:right-4 sm:w-80"
      style={glassToast}
    >
      <div className="flex items-start gap-3">
        <Link2 size={18} className="mt-0.5 shrink-0 text-token-secondary" aria-hidden />
        <div className="min-w-0 flex-1">
          <p role="status" className="font-semibold text-token-primary">保存为快捷登录</p>
          <p className="mt-1 text-sm text-token-secondary">绑定一次，下次可以用 CDS 一键登录 MAP。</p>
        </div>
        <button type="button" onClick={() => setVisible(false)} className="hover-bg-soft rounded-md p-1.5 text-token-secondary" aria-label="关闭快捷登录提示">
          <X size={16} aria-hidden />
        </button>
      </div>
      <div className="mt-3 flex justify-end">
        <Button size="sm" onClick={() => {
          setVisible(false);
          navigate(ACCOUNT_BINDING_PATH);
        }}>去绑定</Button>
      </div>
    </aside>
  );
}
