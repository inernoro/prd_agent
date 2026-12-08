import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { missingRuntimeBlocker } from './missingRuntimeBlocker';

describe('新建网页', () => {
  it('输入框只做网页，没有产出切换和常驻说明；设计服务没好时也能先准备资料', () => {
    const stage = readFileSync(path.resolve(__dirname, 'NewSiteStage.tsx'), 'utf8');
    for (const entry of ['产出形式', 'options=', 'hint=']) expect(stage).not.toContain(entry);
    expect(stage).toContain('设计服务暂时不可用。你可以继续准备资料');
    expect(stage).toContain('void run.start({');
  });

  it('还没查到设计服务时说正在检测，查过了没有才说不可用', () => {
    expect(missingRuntimeBlocker(false)).toBe('正在检测设计服务…');
    expect(missingRuntimeBlocker(true)).toContain('设计服务暂不可用');
  });
});
