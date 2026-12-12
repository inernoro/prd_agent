// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SiteListView, formatListDate } from './SiteListView';

describe('formatListDate', () => {
  const now = new Date(2026, 11, 2, 10, 30);
  it.each([
    ['当天写小时', new Date(2026, 11, 2, 8, 20), '2 小时前'],
    ['不足 24 小时但已跨天写昨天，和按时间分组的「昨天」一致', new Date(2026, 11, 1, 22, 0), '昨天'],
    ['一周内按自然日', new Date(2026, 10, 30, 18, 2), '2 天前'],
    ['今年只写月日', new Date(2026, 10, 17, 20, 51), '11-17'],
    ['往年写到日', new Date(2025, 11, 19, 11, 30), '2025-12-19'],
  ])('%s', (_name, date, expected) => {
    expect(formatListDate(date.toISOString(), now)).toBe(expected);
  });
  it('解析不出来的时间不编', () => expect(formatListDate('')).toBe('—'));
});

describe('SiteListView 表头', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });
  afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

  const render = async (sort: string, selectedCount = 0) => {
    const onSort = vi.fn();
    const onToggleAll = vi.fn();
    await act(async () => root.render(
      <SiteListView sort={sort} onSort={onSort} total={3} selectedCount={selectedCount} selecting={false} onToggleAll={onToggleAll}>{null}</SiteListView>,
    ));
    return { onSort, onToggleAll };
  };
  const column = (key: string) => host.querySelector<HTMLButtonElement>(`[data-sort-column=${key}]`)!;

  it('点表头用页面已有的排序值，创建列在最新和最早之间切换', async () => {
    const { onSort } = await render('newest');
    expect(column('time').getAttribute('aria-pressed')).toBe('true');
    column('time').click();
    column('visits').click();
    expect(onSort.mock.calls).toEqual([['oldest'], ['most-viewed']]);
  });

  it('选了一部分时全选框是半选', async () => {
    const { onToggleAll } = await render('newest', 1);
    const all = host.querySelector<HTMLInputElement>('[data-site-select-all]')!;
    expect([all.checked, all.indeterminate]).toEqual([false, true]);
    all.click();
    expect(onToggleAll).toHaveBeenCalledOnce();
  });
});

it('列宽只由列表容器定义一次，表头和行共用', () => {
  const css = readFileSync('src/components/web-hosting/siteListView.css', 'utf8');
  const used = [...css.matchAll(/grid-template-columns:\s*([^;]+);/g)].map(match => match[1]);
  expect(used).toEqual(['var(--site-list-columns)']);
});
