import type { Browser, BrowserContext, BrowserContextOptions } from 'playwright';

type Launch = (executablePath?: string, args?: string[]) => Promise<Browser>;

/**
 * Reuses one Chromium process for several captures. Callers keep the launch-and-close contract:
 * closing the handle closes only the contexts that capture opened, and a crashed browser is replaced on the next launch.
 */
export function createSharedDesignBrowser(launchBrowser: Launch) {
  let running: Promise<Browser> | undefined;
  const open = async (executablePath?: string, args?: string[]) => {
    const current = await running?.catch(() => undefined);
    if (!current?.isConnected()) running = launchBrowser(executablePath, args);
    return running!;
  };
  return {
    launch: async (executablePath?: string, args?: string[]): Promise<Browser> => {
      const browser = await open(executablePath, args);
      const contexts = new Set<BrowserContext>();
      let closed = false;
      const handle: Pick<Browser, 'newContext' | 'isConnected' | 'close'> = {
        newContext: async (options?: BrowserContextOptions) => {
          if (closed) throw new Error('Capture browser handle is closed');
          const context = await browser.newContext(options);
          if (closed) await context.close().catch(() => {});
          contexts.add(context);
          return context;
        },
        isConnected: () => !closed && browser.isConnected(),
        close: async () => {
          closed = true;
          await Promise.all([...contexts].map(context => context.close().catch(() => {})));
        },
      };
      return handle as Browser;
    },
    close: async () => { await (await running?.catch(() => undefined))?.close().catch(() => {}); },
  };
}
