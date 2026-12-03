import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claimCornerClearance, claimCornerInline, CLEARANCE_VAR, CORNER_CLEARANCE, CORNER_INLINE_VARS } from '../cornerClearance';

// 测试环境没有 DOM：用一个只实现 style.setProperty / removeProperty 的最小替身，真跑声明逻辑
const props = new Map<string, string>();
const original = (globalThis as { document?: unknown }).document;

beforeEach(() => {
  props.clear();
  (globalThis as { document?: unknown }).document = {
    documentElement: {
      style: {
        setProperty: (k: string, v: string) => props.set(k, v),
        removeProperty: (k: string) => props.delete(k),
      },
    },
  };
});
afterEach(() => {
  (globalThis as { document?: unknown }).document = original;
});

describe('右下角主操作按钮的让位声明', () => {
  it('挂载时声明占位，卸载后撤销', () => {
    const release = claimCornerClearance();
    expect(props.get(CLEARANCE_VAR)).toBe(CORNER_CLEARANCE);
    release();
    expect(props.has(CLEARANCE_VAR)).toBe(false);
  });

  it('两个按钮同时挂载时，先卸载的那个不能把声明撤掉', () => {
    const a = claimCornerClearance();
    const b = claimCornerClearance();
    a();
    expect(props.get(CLEARANCE_VAR)).toBe(CORNER_CLEARANCE);
    b();
    expect(props.has(CLEARANCE_VAR)).toBe(false);
  });

  it('同一个撤销函数调两次，不会把另一个按钮的声明一起减掉', () => {
    const a = claimCornerClearance();
    const b = claimCornerClearance();
    a();
    a();
    expect(props.get(CLEARANCE_VAR)).toBe(CORNER_CLEARANCE);
    b();
    expect(props.has(CLEARANCE_VAR)).toBe(false);
  });
});

describe('底部停靠栏的横排让位声明', () => {
  it('挂载时给停靠栏和铃铛都留好位，卸载后全部撤销', () => {
    const release = claimCornerInline();
    for (const [key, value] of Object.entries(CORNER_INLINE_VARS)) expect(props.get(key)).toBe(value);
    release();
    release();
    for (const key of Object.keys(CORNER_INLINE_VARS)) expect(props.has(key)).toBe(false);
  });

  it('停靠栏让出的宽度装得下并排的「+」和铃铛', () => {
    const bellRight = parseInt(CORNER_INLINE_VARS['--page-bell-right'], 10);
    // 「+」右边距 24 + 宽 56；铃铛宽 48
    expect(bellRight).toBeGreaterThanOrEqual(24 + 56);
    expect(parseInt(CORNER_INLINE_VARS['--page-corner-inline'], 10)).toBeGreaterThanOrEqual(bellRight + 48);
  });
});
