// No request details leave the API client. A queued operation (202), a poll,
// a read-like POST and an explicit business rejection are not saved changes.
export const NAVIGATION_RECEIPT = 'cds:navigation-receipt';

export function acknowledgeChange(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(NAVIGATION_RECEIPT));
  }
}

export function isConfirmedChange(method: string, status: number, result: unknown): boolean {
  if (method !== 'PUT' && method !== 'PATCH' && method !== 'DELETE') return false;
  if (status === 204) return true;
  if ((status !== 200 && status !== 201) || !result || typeof result !== 'object') return false;
  const value = result as { ok?: boolean; success?: boolean; error?: unknown };
  return value.ok !== false && value.success !== false && !value.error;
}
