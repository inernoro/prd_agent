// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { WorkImage } from './WorkImage';
import { describe, expect, it, vi } from 'vitest';
import type { SubmissionDetail } from '@/services/real/submissions';
import { submissionAssets } from './submissionMedia';

const detail: SubmissionDetail = {
  submission: {
    id: 'submission', title: '公开作品', imageAssetId: 'chosen', coverUrl: '/cover', coverWidth: 20, coverHeight: 20,
    contentType: 'visual', ownerUserName: '作者', ownerUserId: 'u', createdAt: '', likeCount: 0, viewCount: 0, likedByMe: false,
  },
  relatedAssets: ['latest', 'chosen'].map((id) => ({ id, url: '/' + id, width: 10, height: 10, createdAt: '' })),
};

describe('首页和广场按点击的作品打开', () => {
  it('按投稿图片编号定位，不误开工作区最后一张，保留文章配图顺序', () => {
    expect(submissionAssets(detail).map((item) => item.id)).toEqual(['chosen', 'latest']);
    const article = { ...detail, submission: { ...detail.submission, contentType: 'literary' as const } };
    expect(submissionAssets(article).map((item) => item.id)).toEqual(['latest', 'chosen']);
  });
  it('超出关联图片上限时保留原投稿封面，旧数据能按封面定位', () => {
    expect(submissionAssets({ ...detail, relatedAssets: [] })[0].url).toBe('/cover');
    const submission = { ...detail.submission, imageAssetId: undefined, coverUrl: '/chosen' };
    expect(submissionAssets({ ...detail, submission }).map((item) => item.id)).toEqual(['chosen', 'latest']);
  });
  it('只有封面的文章依旧可看配图', () => {
    const submission = { ...detail.submission, contentType: 'literary' as const, imageAssetId: undefined };
    expect(submissionAssets({ submission, relatedAssets: [] }).map((image) => image.url)).toEqual(['/cover']);
  });
});

it('缺图保留提示词和原图错误，用户重试只加载原地址，切图重置错误', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const errors: Event[] = [];
  container.addEventListener('error', event => errors.push(event), true);
  const render = (src: string) => root.render(createElement(WorkImage, { src, primary: true, alt: '作品', promptText: '创作内容' }));
  const image = () => container.querySelector('img')!;
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(async () => render('/original.jpg'));
    await act(async () => image().dispatchEvent(new Event('error')));
    expect(errors).toHaveLength(1);
    expect(container.querySelector('[data-work-image="unavailable"]')?.textContent).toContain('创作内容');
    expect(image()).toBeNull();
    await act(async () => container.querySelector('button')!.click());
    expect(image().getAttribute('src')).toBe('/original.jpg');
    await act(async () => image().dispatchEvent(new Event('error')));
    await act(async () => render('/next.jpg'));
    expect(image().getAttribute('src')).toBe('/next.jpg');
  } finally {
    await act(async () => root.unmount());
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  }
});

it('手机大图慢加载时保留原地址和重试，图片可用后才允许放大', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const expand = vi.fn();
  const image = () => container.querySelector('img')!;
  const button = () => container.querySelector('button')!;
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  try {
    await act(async () => root.render(createElement(WorkImage, {
      src: '/chosen.png', alt: '作品', primary: true, onExpand: expand,
    })));
    const pending = image();
    expect(pending.getAttribute('fetchpriority')).toBe('high');
    expect(button().disabled).toBe(true);
    expect(button().textContent).toContain('正在加载图片');
    await act(async () => { vi.advanceTimersByTime(6000); });
    expect(button().textContent).toContain('重试');
    await act(async () => button().click());
    expect(image()).not.toBe(pending);
    expect(image().getAttribute('src')).toBe('/chosen.png');
    expect(expand).not.toHaveBeenCalled();
    await act(async () => { image().dispatchEvent(new Event('load')); });
    await act(async () => button().click());
    expect(expand).toHaveBeenCalledWith('/chosen.png');
  } finally {
    vi.useRealTimers();
    await act(async () => root.unmount());
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  }
});
