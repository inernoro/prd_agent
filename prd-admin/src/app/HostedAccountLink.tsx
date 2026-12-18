import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  cancelHostedAccountLink, completeCdsBinding, getHostedAccountConfirmation, getHostedAccountLink, startHostedAccountLink,
} from '@/services/real/auth';
import { useAuthStore } from '@/stores/authStore';

type LinkState = 'ready' | 'reauth' | 'linked' | 'busy' | 'confirm' | 'hidden' | 'ineligible';
type CompleteSave = (result: { saved: boolean | null }) => void;
type Decision = {
  epoch: number;
  response: Promise<{ saved: boolean | null; message: string }>;
  complete?: CompleteSave;
};

const outcomes: Record<string, string> = {
  cancelled: '已取消账号绑定',
  denied: '无法验证账号，请重新绑定',
  expired: '绑定已过期，请重新开始',
  unavailable: '暂时无法绑定，请稍后重试',
  unknown: '暂时无法确认保存结果，请在「快捷登录」中核对',
};

function publishLink(state: LinkState, account = '', notice = '', cdsAccount = '', linked = false) {
  document.dispatchEvent(new CustomEvent('cds:account-link-state', { detail: { state, account, notice, cdsAccount, linked } }));
}

/** The preview owns the controls. This adapter handles only the project's authenticated calls. */
export function HostedAccountLink() {
  const epoch = useAuthStore((state) => state.authSessionEpoch);
  const authenticated = useAuthStore((state) => state.isAuthenticated);
  const location = useLocation();
  const navigate = useNavigate();
  const notice = useRef('');
  const decision = useRef<Decision | null>(null);

  useEffect(() => {
    if (window.top !== window || !authenticated || /^\/login\/?$/.test(location.pathname)) {
      decision.current = null;
      notice.current = '';
      publishLink('hidden');
      return;
    }
    if (decision.current && decision.current.epoch !== epoch) {
      decision.current = null;
      notice.current = '';
      publishLink('hidden');
    }
    const back = location.pathname + location.search;
    const query = new URLSearchParams(location.search);
    const result = query.get('cdsPanelBinding');
    let active = true;
    let busy = false;
    let current: { state: LinkState; account: string; cdsAccount?: string; linked?: boolean } = { state: 'hidden', account: '' };
    let probe: Promise<void> | undefined;

    function show() { publishLink(current.state, current.account, notice.current, current.cdsAccount, current.linked); }

    function refresh() {
      if (probe) return probe;
      probe = getHostedAccountLink().then((response) => {
        if (!active) return;
        if (response.success && response.data.eligible === false) {
          current = { state: 'ineligible', account: '' };
        } else if (!response.success || !response.data.eligible || typeof response.data.account !== 'string') {
          current = { state: 'hidden', account: '' };
        } else {
          const { verification, linked, account } = response.data;
          current = { state: verification === 'reauth' ? 'reauth' : linked ? 'linked' : 'ready', account, linked };
        }
        show();
      }).catch(() => {
        if (active) publishLink('hidden');
      }).finally(() => { probe = undefined; });
      return probe;
    }

    async function start() {
      if (busy || current.state === 'hidden' || current.state === 'ineligible' || result) return;
      if (current.state === 'reauth') {
        navigate('/login?' + new URLSearchParams({ returnUrl: back }), { state: { cdsBindingReauth: true } });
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

    function finish(message: string) {
      if (!active) return;
      notice.current = message;
      publishLink('hidden', '', message);
      query.delete('cdsPanelBinding');
      navigate({ pathname: location.pathname, search: query.toString(), hash: location.hash }, { replace: true });
    }

    async function submit(confirm: boolean) {
      let saved: boolean | null = null;
      let message = confirm ? outcomes.unknown : outcomes.unavailable;
      try {
        if (confirm) {
          const response = await completeCdsBinding();
          if (response.success && typeof response.data?.linked === 'boolean') {
            saved = response.data.linked;
            message = saved ? 'CDS 账号已绑定' : outcomes.denied;
          } else if (!response.success) {
            const code = response.error?.code;
            if (code === 'CDS_BINDING_DENIED' || code === 'CDS_BINDING_EXPIRED') {
              saved = false;
              message = code === 'CDS_BINDING_EXPIRED' ? outcomes.expired : outcomes.denied;
            }
          }
        } else {
          const response = await cancelHostedAccountLink();
          if (response.success) message = outcomes.cancelled;
        }
      } catch {
        // A lost response does not establish whether the server committed the write.
      }
      return { saved, message };
    }

    // The write belongs to this session. Route changes transfer only the
    // observer, never the right to submit the same confirmation again.
    async function observe(request: Decision) {
      busy = true;
      const { saved, message } = await request.response;
      if (!active || decision.current !== request) return;
      decision.current = null;
      try {
        request.complete?.({ saved });
      } finally {
        if (result === 'complete') finish(message);
        else {
          busy = false;
          notice.current = message;
          void refresh();
        }
      }
    }

    function decide(confirm: boolean, complete?: CompleteSave) {
      if (busy || decision.current || result !== 'complete' || current.state !== 'confirm') return;
      busy = true;
      decision.current = { epoch, response: submit(confirm), complete };
      void observe(decision.current);
    }

    function confirmLink(event: Event) {
      const complete = (event as CustomEvent<{ complete?: CompleteSave }>).detail?.complete;
      void decide(true, typeof complete === 'function' ? complete : undefined);
    }
    function cancelLink() { void decide(false); }
    function onProbe() {
      if (busy) return;
      if (!result) void refresh();
      else if (current.state === 'confirm') show();
    }

    if (decision.current) {
      void observe(decision.current);
    } else if (result === 'complete') {
      void getHostedAccountConfirmation().then((response) => {
        if (!active) return;
        if (!response.success || !response.data.account || !response.data.cdsAccount) {
          finish(outcomes.expired);
          return;
        }
        current = { state: 'confirm', ...response.data };
        show();
      }).catch(() => finish(outcomes.unavailable));
    } else if (result) {
      finish(outcomes[result] ?? outcomes.denied);
    }

    document.addEventListener('cds:account-link-probe', onProbe);
    document.addEventListener('cds:account-link-start', start);
    document.addEventListener('cds:account-link-confirm', confirmLink);
    document.addEventListener('cds:account-link-cancel', cancelLink);
    document.dispatchEvent(new Event('cds:account-link-client-ready'));
    return () => {
      active = false;
      document.removeEventListener('cds:account-link-probe', onProbe);
      document.removeEventListener('cds:account-link-start', start);
      document.removeEventListener('cds:account-link-confirm', confirmLink);
      document.removeEventListener('cds:account-link-cancel', cancelLink);
    };
  }, [epoch, authenticated, location.key, location.pathname, location.search, location.hash, navigate]);

  return null;
}
