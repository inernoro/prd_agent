import type { BrowserContext, Page } from '@playwright/test';
export const PICTURE: string;
export function installEmergenceFixture(target: Page | BrowserContext, options?: {
  /** 从首页点涌现以后想多久 */
  thinkMs?: number;
  posterSubmitMs?: number;
  posterDrawMs?: number;
  withOriginProbe?: boolean;
  posterAdaptive?: boolean;
}): Promise<void>;
