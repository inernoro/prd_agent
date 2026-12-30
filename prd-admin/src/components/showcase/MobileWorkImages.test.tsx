// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { MobileWorkImages } from './MobileWorkImages';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it('主图与缩略图全部失败才合并提示，重试后恢复浏览，单图失败仍能翻页', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const assets = ['a', 'b'].map(id => ({ id, url: '/' + id, width: 24, height: 24, createdAt: '' }));
  const scroll = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = vi.fn();
  try {
    await act(async () => root.render(<MobileWorkImages assets={assets} index={0} title="作品" promptText="一幅画"
      onChange={vi.fn()} onExpand={vi.fn()} />));
    const images = host.querySelectorAll('img');
    expect(images).toHaveLength(3);
    await act(async () => {
      images[0].dispatchEvent(new Event('error'));
      images[1].dispatchEvent(new Event('error'));
    });
    expect(host.querySelector('[aria-label="下一张"]')).not.toBeNull();
    await act(async () => { images[2].dispatchEvent(new Event('error')); });
    expect(host.textContent).toContain('这组 2 张图片暂时无法打开');
    expect(host.textContent).toContain('一幅画');
    await act(async () => host.querySelector('button')!.click());
    expect(host.querySelectorAll('img')).toHaveLength(3);
    await act(async () => { host.querySelector('img')!.dispatchEvent(new Event('load')); });
    expect(host.querySelector('[aria-label="放大查看作品"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    Element.prototype.scrollIntoView = scroll;
  }
});
