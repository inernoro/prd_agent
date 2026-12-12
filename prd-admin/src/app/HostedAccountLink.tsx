import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { completeCdsBinding, getHostedAccountLink, startHostedAccountLink } from '@/services/real/auth';
import { useAuthStore } from '@/stores/authStore';

type LinkState = 'ready' | 'reauth' | 'linked' | 'busy' | 'hidden';

const outcomes: Record<string, string> = {
  cancelled: '已取消账号绑定',
  denied: '无法验证账号，请重新绑定',
  expired: '绑定已过期，请重新开始',
  unavailable: '暂时无法绑定，请稍后重试',
};

function publishLink(state: LinkState, account = '', notice = '') {
  document.dispatchEvent(new CustomEvent('cds:account-link-state', { detail: { state, account, notice } }));
}

/** The preview owns the controls. This adapter handles only the project's authenticated calls. */
export function HostedAccountLink() {
  const epoch = useAuthStore((state) => state.authSessionEpoch);
  const authenticated = useAuthStore((state) => state.isAuthenticated);
  const location = useLocation();
  const navigate = useNavigate();
  const completion = useRef<{ key: string; task: ReturnType<typeof completeCdsBinding> } | null>(null);
  const notice = useRef('');

  useEffect(() => {
    if (window.top !== window || !authenticated) {
      notice.current = '';
      publishLink('hidden');
      return;
    }
    const back = location.pathname + location.search;
    const query = new URLSearchParams(location.search);
    const result = query.get('cdsPanelBinding');
    let active = true;
    let busy = false;
    let current: { state: LinkState; account: string } = { state: 'hidden', account: '' };
    let probe: Promise<void> | undefined;

    function show() { publishLink(current.state, current.account, notice.current); }

    function refresh() {
      if (probe) return probe;
      probe = getHostedAccountLink().then((response) => {
        if (!active) return;
        if (!response.success || !response.data.eligible || typeof response.data.account !== 'string') {
          current = { state: 'hidden', account: '' };
        } else {
          const { verification, linked, account } = response.data;
          current = { state: verification === 'reauth' ? 'reauth' : linked ? 'linked' : 'ready', account };
        }
        show();
      }).catch(() => {
        if (active) publishLink('hidden');
      }).finally(() => { probe = undefined; });
      return probe;
    }

    async function start() {
      if (busy || current.state === 'hidden' || result) return;
      if (current.state === 'reauth') {
        useAuthStore.getState().logout();
        navigate('/login?' + new URLSearchParams({ returnUrl: back }), { replace: true });
        return;
      }
      busy = true;
      notice.current = '';
      publishLink('busy', current.account);
      try {
        const response = await startHostedAccountLink(back);
        if (!active) return;
        if (response.success) {
          window.location.assign(response.data.url);
          return;
        }
        if (response.error?.code === 'CDS_BINDING_REAUTH') {
          current.state = 'reauth';
          notice.current = '请重新登录项目后再绑定';
        } else {
          notice.current = outcomes.unavailable;
        }
      } catch {
        if (active) notice.current = outcomes.unavailable;
      } finally {
        busy = false;
        if (active) show();
      }
    }

    function onProbe() {
      if (!busy && !result) void refresh();
    }

    if (result) {
      const key = location.key + ':' + result;
      if (result === 'complete' && completion.current?.key !== key) {
        completion.current = { key, task: completeCdsBinding() };
      }
      const completed = result === 'complete' ? completion.current?.task : undefined;
      void Promise.resolve(completed).then((response) => {
        if (!active) return;
        notice.current = result === 'complete'
          ? response?.success ? 'CDS 账号已绑定' : '绑定已失效，请重新开始'
          : outcomes[result] ?? outcomes.denied;
      }).catch(() => {
        if (active) notice.current = outcomes.unavailable;
      }).finally(() => {
        if (!active) return;
        query.delete('cdsPanelBinding');
        navigate({ pathname: location.pathname, search: query.toString(), hash: location.hash }, { replace: true });
      });
    }

    document.addEventListener('cds:account-link-probe', onProbe);
    document.addEventListener('cds:account-link-start', start);
    document.dispatchEvent(new Event('cds:account-link-client-ready'));
    return () => {
      active = false;
      document.removeEventListener('cds:account-link-probe', onProbe);
      document.removeEventListener('cds:account-link-start', start);
    };
  }, [epoch, authenticated, location.key, location.pathname, location.search, location.hash, navigate]);

  return null;
}
