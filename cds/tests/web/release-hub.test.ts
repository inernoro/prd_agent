/** 发布中心主页面：纯判断逻辑、入口与旧链接。真实发布链路由 release-ssh-e2e 和 release-orders 覆盖。 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { failing, latestReleasable, newerBy, orderNumber, stepTitle, type HubData } from '../../web/src/pages/release-hub/hubModel';
import { autoShort, cleanHealthUrl } from '../../web/src/pages/release-hub/EnvWizard';

const read = (file: string) => fs.readFileSync(path.resolve('web/src', file), 'utf8');
const sha = (c: string) => c.repeat(40);
const version = (s: string, onMain = true, releasable = true) => ({ sha: s, short: s.slice(0, 7), subject: '', author: '', at: '', releasable, envIds: [], rolling: [], failed: [], onMain });
const data = { versions: [version(sha('c'), true, false), version(sha('b')), version(sha('a')), version(sha('d'), false)], orders: [{ id: 'o1', number: '#7' }] } as unknown as HubData;

describe('发布中心主页面', () => {
  it('谁新谁旧只在主干上比；不在主干上的不猜', () => {
    expect(newerBy(data, sha('c'), sha('a'))).toBe(2);
    expect(newerBy(data, sha('a'), sha('b'))).toBe(-1);
    expect(newerBy(data, sha('d'), sha('a'))).toBeUndefined();
    expect(newerBy(data, undefined, sha('a'))).toBeUndefined();
  });

  it('默认发的是主干上最新的、能发的那一版', () => { expect(latestReleasable(data)?.sha).toBe(sha('b')); });

  it('上次失败只在失败的那版还没上线、也没重新检查通过时才算', () => {
    const env = (extra: object) => ({ commit: sha('a'), lastFailure: { commit: sha('b'), ...extra } }) as never;
    expect(failing(env({}))).toBe(true);
    expect(failing(env({ recheck: { ok: true } }))).toBe(false);
    expect(failing(env({ commit: sha('a') }))).toBe(false);
  });

  it('发布单号、步骤名：查不到就给兜底，不露内部标识', () => {
    expect(orderNumber(data, 'o1')).toBe('#7');
    expect(stepTitle('healthcheck', '验证最终入口')).toBe('验证最终入口');
  });

  it('加环境：简称从名字取；健康检查地址补协议、补路径，写了路径的照用', () => {
    expect([autoShort('南湖证券'), autoShort('北辰物流有限公司'), autoShort('acme')]).toEqual(['南湖', '北辰物流', 'acme']);
    expect(cleanHealthUrl('shop.example.test')).toBe('https://shop.example.test/healthz');
    expect(cleanHealthUrl('shop.example.test', '/api/ping')).toBe('https://shop.example.test/api/ping');
    expect(cleanHealthUrl('http://10.0.0.8:8080/up')).toBe('http://10.0.0.8:8080/up');
    expect(cleanHealthUrl('')).toBe('');
  });

  it('入口：/release-center 是新页面，旧页面留在 advanced，带 section 的旧链接转过去', () => {
    const app = read('App.tsx');
    expect(app).toContain('<Route path="/release-center" element={<ReleaseHubPage />} />');
    expect(app).toContain('<Route path="/release-center/advanced" element={<ReleaseCenterPage />} />');
    const page = read('pages/release-hub/ReleaseHubPage.tsx');
    expect(page).toContain('/release-center/advanced?${params}');
    expect(page).toContain("section: 'rules'");
  });

  it('加环境不会把客户环境或第二个生产设成主环境，也不放开审批', () => {
    const wizard = read('pages/release-hub/EnvWizard.tsx');
    expect(wizard).toContain("isCanonical: draft.group === 'internal' && !hasPrimary(kind)");
    expect(wizard).not.toMatch(/governance|required:\s*false/);
  });
});
