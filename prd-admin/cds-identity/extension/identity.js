'use strict';

// Isolated, top-level content script. Only follow the site's own sign-in path.
// No account data, page storage, browser cookies or authorization responses are read.
(() => {
  if (window !== window.top || location.protocol !== 'https:') return;
  const start = '/api/v1/auth/cds/start';
  const site = 'site:' + location.hostname;
  const attempt = 'attempt:' + location.hostname;
  const entry = 'a[data-cds-login-entry][data-cds-identity][href]';
  const plainLogin = () => location.pathname === '/login' && !location.hash
    && [...new URLSearchParams(location.search).keys()].every(key => key === 'returnUrl');
  // Keep the route listener for the document lifetime, but observe the form only
  // once per visit. Removing a callback query must not restart automatic login.
  // The popup also injects this script when the user explicitly enables a site.
  if (window.__cdsIdentityWatching) {
    window.__cdsIdentityWatching();
    return;
  }
  let onLogin = false;
  let stopVisit;
  window.__cdsIdentityWatching = () => {
    if (!plainLogin()) return;
    stopVisit?.();
    onLogin = true;
    stopVisit = watchForm();
  };
  function navigate() {
    const next = location.pathname === '/login';
    if (next === onLogin) return;
    onLogin = next;
    stopVisit?.();
    stopVisit = next && plainLogin() ? watchForm() : undefined;
  }
  if (window.navigation) window.navigation.addEventListener('currententrychange', navigate);
  else new MutationObserver(navigate).observe(document, { subtree: true, childList: true });
  navigate();

  function watchForm() {
    const stop = new AbortController();
    const observer = new MutationObserver(check);
    const timer = setTimeout(cancel, 20000);
    function cancel() {
      clearTimeout(timer);
      observer.disconnect();
      stop.abort();
    }
    // Never interrupt someone using another method or returning from a provider.
    for (const event of ['pointerdown', 'keydown', 'input', 'pagehide']) {
      window.addEventListener(event, cancel, { capture: true, once: true, signal: stop.signal });
    }
    let pending = false;
    async function check() {
      if (pending || stop.signal.aborted || document.visibilityState !== 'visible' || !plainLogin()) return;
      const link = document.querySelector(entry);
      if (!link) return;
      pending = true;
      try {
        const saved = await chrome.storage.local.get([site, attempt]);
        if (saved[site] !== location.origin || Date.now() - (saved[attempt] || 0) < 30000) return;
        if (!link.matches(entry) || !link.isConnected || link.getAttribute('aria-disabled') === 'true') return;
        const login = new URL(link.href);
        if (login.origin !== location.origin || login.pathname !== start || login.hash
            || login.username || login.password || [...login.searchParams.keys()].join() !== 'returnUrl') return;
        const back = login.searchParams.get('returnUrl');
        if (!back || !back.startsWith('/') || /^\/[/\\]|[\\#\x00-\x1f]/.test(back) || back.length > 2048) return;
        const mode = link.dataset.cdsIdentity;
        if (mode === 'project') {
          login.pathname = '/api/v1/auth/cds/status/start';
          login.searchParams.set('autoLogin', 'true');
        } else if (mode === 'linked') {
          login.searchParams.set('useCurrentAccount', 'true');
        } else return;
        if (stop.signal.aborted || !plainLogin()) return;
        await chrome.storage.local.set({ [attempt]: Date.now() });
        if (!stop.signal.aborted && plainLogin() && document.visibilityState === 'visible'
            && link.isConnected && link.dataset.cdsIdentity === mode) location.replace(login.href);
      } finally { cancel(); }
    }
    observer.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-cds-identity', 'href'] });
    document.addEventListener('visibilitychange', check, { signal: stop.signal });
    void check();
    return cancel;
  }
})();
