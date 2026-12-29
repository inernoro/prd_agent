// Strip the fragment before monitoring or an external login can copy it to a query string.
// The handle is local to this tab. It is neither the ticket nor a server credential.
const key = 'cds:decision-confirmation';
type Pending = { handle: string; projectId: string; proposalId: string; ticket: string; until: number };
let memory: Pending | undefined;

function valid(item: Pending) {
  return typeof item.ticket === 'string' && /^[\w-]{43}$/.test(item.ticket)
    && typeof item.projectId === 'string' && /^[\w-][\w.-]{0,159}$/.test(item.projectId)
    && typeof item.proposalId === 'string' && /^[\w-]{1,160}$/.test(item.proposalId);
}

export function prepareDecisionLink() {
  const url = new URL(window.location.href);
  const login = url.pathname === '/login' && url.searchParams.get('redirect') === '/confirm-decision';
  if ((!login && url.pathname !== '/confirm-decision') || !url.hash) return;
  const values = new URLSearchParams(url.hash.slice(1));
  const ticket = values.get('ticket') ?? '';
  const projectId = values.get('project') ?? '';
  const proposalId = values.get('proposal') ?? '';
  const handle = crypto.randomUUID();
  const pending = { handle, projectId, proposalId, ticket, until: Date.now() + 15 * 60_000 };
  if (valid(pending)) {
    memory = pending;
    try { sessionStorage.setItem(key, JSON.stringify(memory)); } catch { /* Same-document login can still use memory. */ }
  }
  url.hash = '';
  if (login) url.searchParams.set('redirect', '/confirm-decision?resume=' + handle);
  else url.searchParams.set('resume', handle);
  window.history.replaceState(window.history.state, '', url.href);
}

export function clearDecisionLink() {
  memory = undefined;
  try { sessionStorage.removeItem(key); } catch { /* Storage is disabled. */ }
}

export function readDecisionLink(handle: string | null): Pending | undefined {
  if (!handle) return;
  try {
    const item: Pending | undefined = memory ?? JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (item?.handle !== handle) return;
    if (valid(item) && Number.isFinite(item.until) && item.until > Date.now()) return item;
    clearDecisionLink();
  } catch { /* Missing tab state must never authorize a write. */ }
}
