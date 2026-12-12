const STORAGE_KEY = 'cds:project-actions-contour:v1';

/**
 * Whether this browser last drew the project page with management actions. It only shapes the inert
 * placeholders shown until authentication resolves; it never grants access or enables a control.
 */
export function readProjectActionsContour(): boolean {
  try { return window.localStorage.getItem(STORAGE_KEY) === 'true'; } catch { return false; }
}

export function rememberProjectActionsContour(visible: boolean): void {
  try { window.localStorage.setItem(STORAGE_KEY, String(visible)); } catch { /* storage is optional */ }
}
