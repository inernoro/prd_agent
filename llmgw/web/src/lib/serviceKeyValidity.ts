import type { ServiceKeyItem } from './types';

export function serviceKeyValidity(key: Pick<ServiceKeyItem, 'enabled' | 'expiresAt'>, now = Date.now()) {
  if (!key.enabled) return { value: 'revoked', label: '已撤销', color: 'var(--text-muted)', bg: 'var(--bg-elevated)' };
  if (key.expiresAt) {
    const expires = new Date(key.expiresAt).getTime();
    if (!Number.isFinite(expires)) return { value: 'unknown', label: '有效期未知', color: 'var(--warn)', bg: 'var(--warn-bg)' };
    if (expires <= now) return { value: 'expired', label: '已过期', color: 'var(--warn)', bg: 'var(--warn-bg)' };
  }
  return { value: 'active', label: '有效', color: 'var(--ok)', bg: 'var(--ok-bg)' };
}

export const SERVICE_KEY_CSV_HEADERS = [
  'id',
  'name',
  'keyPrefix',
  'clientCode',
  'environment',
  'sourceSystem',
  'purpose',
  'teamName',
  'appCallerCodes',
  'status',
  'rotationState',
  'lastUsedAt',
  'expiresAt',
  'createdByUsername',
] as const;

const CSV_FORMULA_TRIGGER_RE = /^[\u0000-\u0020]*[=+\-@|%]/;
const CSV_MULTILINE_FORMULA_RE = /[\r\n][\u0000-\u0020]*[=+\-@|%]/;

export function formatSafeCsvCell(val: unknown): string {
  const raw = Array.isArray(val) ? val.join(';') : val == null ? '' : String(val);
  const safe = CSV_FORMULA_TRIGGER_RE.test(raw) || CSV_MULTILINE_FORMULA_RE.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function buildServiceKeysCsv(rows: ReadonlyArray<Record<string, unknown>>): string {
  return [
    SERVICE_KEY_CSV_HEADERS.join(','),
    ...rows.map((row) => SERVICE_KEY_CSV_HEADERS.map((h) => formatSafeCsvCell(row[h])).join(',')),
  ].join('\n');
}
