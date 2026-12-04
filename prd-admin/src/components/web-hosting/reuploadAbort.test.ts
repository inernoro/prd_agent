import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const service = readFileSync(
  new URL('../../services/real/webPages.ts', import.meta.url), 'utf8');

/**
 * 「中止」这颗按钮必须真的能中止**它当前所在的那条路径**。
 *
 * 它此前只调 `xhrRef.current?.abort()`，而重传走的是 `fetch`，`xhrRef` 恒为 null——
 * 按下去只是把进度屏藏起来，请求照跑、站点照换，用户却被告知「已中止」。
 * 之前这颗按钮在重传时不可见所以没暴露；进度屏对重传放行之后它就成了一个会说谎的控件。
 *
 * 这里钉住服务层；按下「停止」两条路径都停，由 upload/UploadSiteDialog.test.tsx 真点一遍。
 */
describe('重传的中止', () => {
  it('服务层接受 AbortSignal 并透传给 fetch', () => {
    expect(service).toMatch(/reuploadSite\([\s\S]{0,200}?signal\?: AbortSignal/);
    expect(service).toMatch(/fetch\(url, \{[^}]*signal[^}]*\}\)/);
  });

  it('中止被翻成 ABORTED，而不是报成一次失败', () => {
    expect(service).toContain("e.name === 'AbortError'");
    expect(service).toContain("code: 'ABORTED'");
  });
});
