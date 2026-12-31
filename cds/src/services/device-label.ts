/** A short, self-reported display name. Never use it to identify a user or combine grants. */
export function deviceMetadata(value: unknown): { deviceLabel?: string } {
  if (typeof value !== 'string' || !/^[\p{L}\p{N} .()·_-]{1,48}$/u.test(value) ||
      /cds[ugp]_|[a-z0-9_-]{28,}/i.test(value)) return {};
  const deviceLabel = value.trim();
  return deviceLabel ? { deviceLabel } : {};
}

export function deviceHeader(value?: string): { deviceLabel?: string } {
  try { return deviceMetadata(decodeURIComponent(value || '')); }
  catch { return {}; }
}
