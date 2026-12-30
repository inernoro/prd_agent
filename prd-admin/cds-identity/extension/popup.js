'use strict';

const statusText = document.getElementById('status');
const toggle = document.getElementById('toggle');

async function setup() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url?.startsWith('https://') || !tab.id) {
    statusText.textContent = '请在支持 CDS 登录的 HTTPS 站点打开扩展。';
    toggle.hidden = true;
    return;
  }
  toggle.hidden = false;
  const site = new URL(tab.url);
  document.getElementById('host').textContent = site.host;
  // Chromium host permissions cover all ports. Store the exact selected origin as an additional limit.
  const pattern = 'https://' + site.hostname + '/*';
  const id = 'cds-' + site.hostname;
  const storageKey = 'site:' + site.hostname;
  const lastAttempt = 'attempt:' + site.hostname;
  const registered = async () => (await chrome.scripting.getRegisteredContentScripts({ ids: [id] })).length > 0;
  let enabled = false;

  async function refresh(message) {
    const saved = await chrome.storage.local.get(storageKey);
    enabled = saved[storageKey] === site.origin && await registered()
      && await chrome.permissions.contains({ origins: [pattern] });
    toggle.dataset.on = String(enabled);
    toggle.textContent = enabled ? '关闭本站自动登录' : '开启本站自动登录';
    statusText.textContent = message || (enabled
      ? '已开启。主动退出 MAP 后，需手动登录一次才能恢复自动登录。'
      : '仅对本站生效。下次打开登录页时，将使用当前 CDS 账号登录。');
    toggle.disabled = false;
  }

  toggle.onclick = async () => {
    toggle.disabled = true;
    try {
      if (!enabled && !await chrome.permissions.request({ origins: [pattern] })) {
        await refresh('未授予本站权限，可以继续手动登录。');
        return;
      }
      if (enabled) {
        await chrome.storage.local.remove([storageKey, lastAttempt]);
        if (await registered()) await chrome.scripting.unregisterContentScripts({ ids: [id] });
        await chrome.permissions.remove({ origins: [pattern] });
        await refresh('已关闭。当前登录状态不受影响。');
        return;
      }
      if (!await registered()) {
        await chrome.scripting.registerContentScripts([{
          id, matches: [pattern], js: ['identity.js'], runAt: 'document_start',
          allFrames: false, persistAcrossSessions: true,
        }]);
      }
      await chrome.storage.local.set({ [storageKey]: site.origin });
      await chrome.storage.local.remove(lastAttempt);
      await refresh();
      if (site.pathname === '/login') {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['identity.js'] });
      }
    } catch {
      await refresh('无法完成设置。请检查扩展的站点权限，刷新页面后再试。');
    }
  };
  await refresh();
}

setup().catch(() => { statusText.textContent = '暂时无法读取设置，请重新打开扩展。'; });
