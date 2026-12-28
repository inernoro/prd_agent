/**
 * 「先把钥匙交出去，再做别的」的顺序守卫。
 *
 * 确保：
 *  1. 父页面刷新不把整页换成 loader，避免卸载打开的接入弹窗；
 *  2. 签发成功后立刻保存凭证并通知列表刷新，不被任何额外网络自检阻塞。
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(DIR, 'ConnectAgentDialog.tsx'), 'utf8');

describe('接入向导：签发之后的动作顺序', () => {
  it('签发成功后立即缓存凭证并交付复制，不阻塞在额外自检请求上', () => {
    const begin = source.indexOf('const ensureCredential = useCallback');
    const end = source.indexOf('const markCopied', begin);
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(begin);
    const body = source.slice(begin, end);

    const reveal = body.indexOf('setIssued(next)');
    const notify = body.indexOf('onCreated()');
    expect(reveal).toBeGreaterThanOrEqual(0);
    expect(notify).toBeGreaterThan(reveal);
    expect(body).not.toContain('getMcpVisibleTools');
  });

  it('父页面刷新不许把整页换成 loader（第一种事故形态）', () => {
    const page = fs.readFileSync(path.join(DIR, 'McpConsolePage.tsx'), 'utf8');
    const load = page.slice(
      page.indexOf('const load = useCallback'),
      page.indexOf('const refresh = useCallback'),
    );
    expect(load.length).toBeGreaterThan(0);
    expect(load).not.toContain('setLoading(true)');
  });
});
