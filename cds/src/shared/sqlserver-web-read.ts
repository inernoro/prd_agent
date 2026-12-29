/** Browser-only access. This does not issue a database login or a TCP passport. */
export interface SqlWebTable { id: number; schema: string; name: string }
export interface SqlWebAccess {
  id: string;
  database: string;
  expiresAt: number;
  tables: SqlWebTable[];
}
export interface SqlWebRows {
  columns: string[];
  rows: (string | null)[][];
}
export const webReadMinutes = [5, 15, 30] as const;
export const webReadLimits = [10, 25, 50] as const;
