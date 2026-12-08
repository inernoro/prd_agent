import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesignControlView, DesignShipping } from '../../src/shared/design-control.js';
import type { DesignAuthor, DesignEntry } from '../../src/shared/design-workspace.js';

vi.mock('../../web/src/pages/engineering-planning/planning-ui.js', async load => ({ ...await load<object>(), usePlanningRead: () => ({ loading: false }) }));
const { DesignControlBar, controlShort } = await import('../../web/src/pages/design-workspace/DesignControl.js');

const impl: DesignAuthor = { id: 'impl', label: '实现智能体', kind: 'impl-agent' }, owner: DesignAuthor = { id: 'owner', label: '林岚', kind: 'person' };
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const control = (holder: DesignAuthor, accepted = true): NonNullable<DesignControlView['control']> => ({ id: 'CTL-1', holder, from: holder === impl ? owner : impl, givenAt: ago(30), note: '改记录页',
  ...(accepted ? { accepted: { at: ago(20), doing: '改记录页', expectMinutes: 120 } } : {}) });
const view = (patch: Partial<DesignControlView>): DesignControlView => ({ state: 'idle', text: '', needsAttention: false, mine: false, events: [], ...patch });
const draw = (input: DesignControlView | undefined, options: { shipping?: DesignShipping; canWrite?: boolean; steward?: boolean; actorId?: string } = {}) => renderToStaticMarkup(createElement(DesignControlBar, {
  entry: { id: 'DSN-1', projectId: 'p', control: input, shipping: options.shipping } as DesignEntry, actorId: options.actorId ?? 'owner', canWrite: options.canWrite ?? true, steward: options.steward ?? false,
  busy: false, command: async () => true, open: true, onOpen: () => undefined }));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('稿件页头：现在谁在做', () => {
  beforeEach(() => { vi.stubGlobal('document', { visibilityState: 'visible' }); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('交给你的，第一句就说要点收到，也能转给别人', () => {
    const html = draw(view({ state: 'waiting', mine: true, control: control(owner, false) }));
    expect(text(html)).toContain('交给你了：改记录页');
    expect(text(html)).toContain('等你：点「收到，开始做」。');
    expect(text(html)).toContain('还没点收到，已 30 分钟');
    expect(html).toContain('data-action="control-accept"');
    expect(text(html)).toContain('不该我做，交给别人');
    expect(html).not.toContain('data-action="control-form-recall"');
  });

  it('对方正在做，告诉你不用做什么；只有交出的人和负责人看得到收回', () => {
    const working = view({ state: 'working', control: control(impl), lastActiveAt: ago(8), dueAt: new Date(Date.now() + 100 * 60_000).toISOString() });
    const html = draw(working);
    expect(text(html)).toContain('实现智能体正在做：改记录页');
    expect(text(html)).toContain('现在不用你做什么。');
    expect(text(html)).toContain('（8 分钟前）');
    expect(html).toContain('data-action="control-form-recall"');
    expect(html).not.toContain('data-action="control-accept"');
    expect(draw(working, { actorId: 'someone' })).not.toContain('control-form-recall');
    expect(draw(working, { actorId: 'someone', steward: true })).toContain('control-form-recall');
    expect(draw(working, { canWrite: false })).not.toContain('data-action="control-form');
  });

  it('可能停了，提示可以收回来换人', () => {
    const html = draw(view({ state: 'stalled', needsAttention: true, control: control(impl), lastActiveAt: ago(235), dueAt: ago(240) }));
    expect(html).toContain('data-state="stalled"');
    expect(text(html)).toContain('实现智能体可能停了，你可以收回来换人。');
    expect(text(html)).toContain('3 小时 55 分钟没动静');
    expect(text(html)).toContain('过了 4 小时');
  });

  it('合并了不等于上线；查不到主站不写成没上线', () => {
    const base: DesignShipping = { version: 2, pullRequest: 7, acceptance: 'passed', mergeState: 'merged', merged: { at: '2026-12-03T07:31:00Z' } };
    const step = (shipping: DesignShipping, key: string) => draw(view({}), { shipping }).match(new RegExp(`<li data-ship="${key}"[^>]*>.*?</li>`))![0];
    expect(step({ ...base, live: { done: false, version: 1 } }, 'merge')).toContain('data-done="true"');
    expect(step({ ...base, live: { done: false, version: 1 } }, 'live')).toContain('主站是 V1');
    expect(step({ ...base, live: { done: false, version: 1 } }, 'live')).not.toContain('data-done');
    expect(text(draw(view({}), { shipping: { ...base, live: { done: false, version: 1 } } }))).toContain('没上线');
    expect(text(draw(view({}), { shipping: base }))).toContain('没查到上线没有');
    expect(text(draw(view({}), { shipping: base }))).toContain('查不到主站现在是哪一版');
    expect(step(base, 'live')).toContain('data-unknown');
    expect(step(base, 'live')).not.toContain('data-now');
    expect(step({ ...base, live: { done: false } }, 'live')).toContain('主站没有');
    const unknown = step({ version: 2, pullRequest: 7, acceptance: 'passed', mergeState: 'unknown' }, 'merge');
    expect(unknown).toContain('没查到');
    expect(unknown).not.toContain('还没合并');
    expect(draw(view({}), { shipping: base })).not.toContain('>没上线<');
    expect(step({ ...base, live: { done: true, version: 2, at: '2026-12-03T08:00:00Z' } }, 'live')).toContain('12/3 16:00');
  });

  it('前面怎么交的不列「收到」，也不列自己交给自己', () => {
    const event = (kind: 'give' | 'accept' | 'reclaim', by: DesignAuthor, to: DesignAuthor | undefined, body: string, minutes: number) => ({ kind, controlId: 'CTL', by, to, body, at: ago(minutes) });
    const log = text(draw(view({ events: [event('give', owner, impl, '第一手', 50), event('accept', impl, undefined, '第一手', 45), event('reclaim', owner, impl, '方案要改', 20), event('give', owner, owner, '第一手', 20)] })));
    expect(log).toContain('林岚 → 实现智能体 ：第一手');
    expect(log).toContain('林岚 → 实现智能体 ：收回来，方案要改');
    expect(log).not.toContain('林岚 → 林岚');
  });

  it('整体上线查不到时仍指出哪一个应用缺正式部署证据', () => {
    const shipping: DesignShipping = { version: 37, pullRequest: 7, acceptance: 'passed', mergeState: 'merged',
      deployments: [{ app: 'cds', label: 'CDS', state: 'live' }, { app: 'prd-admin', label: 'MAP 前端', state: 'unknown' }] };
    const html = draw(view({}), { shipping });
    expect(html).toContain('aria-label="应用部署状态"');
    expect(text(html)).toContain('CDS 已上线');
    expect(text(html)).toContain('MAP 前端 没查到');
    expect(html).toMatch(/data-ship="live" data-unknown="true"/);
  });

  it('面板是带名字的弹出框，盖住后面的画布时，取证不当成文字被遮挡', () => {
    const panel = draw(view({ state: 'waiting', mine: true, control: control(owner, false) })).match(/<section[^>]*class="dw-ctl-panel"[^>]*>/)![0];
    expect(panel).toContain('role="dialog"');
    expect(panel).toContain('aria-label="现在谁在做"');
    expect(panel).not.toContain('aria-modal');
  });

  it('设计库卡片写短词，没人拿着就照旧写日期', () => {
    expect(controlShort(undefined)).toBeUndefined();
    expect(controlShort(view({}))).toBeUndefined();
    expect(controlShort(view({ state: 'waiting', mine: true, control: control(owner, false) }))?.text).toBe('等你收到');
    expect(controlShort(view({ state: 'waiting', control: control(impl, false) }))?.text).toBe('等对方收到');
    expect(controlShort(view({ state: 'working', control: control(impl) }))?.text).toBe('正在做');
    expect(controlShort(view({ state: 'stalled', control: control(impl) }))?.text).toBe('可能停了');
  });
});
