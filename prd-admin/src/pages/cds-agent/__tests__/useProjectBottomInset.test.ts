import { describe, expect, it } from 'vitest';
import { projectBottomInset } from '../useProjectBottomInset';

describe('项目页底部避让', () => {
  const chat = { left: 104, right: 450, top: 28, bottom: 704 };
  const canvas = { ...chat, left: 474, right: 1244 };
  const statusBar = { left: 61, right: 421, top: 669, bottom: 704 };
  it('1280 × 720 构建中只避让被状态条遮住的发送栏', () => {
    expect(projectBottomInset(chat, statusBar)).toBe(43);
    expect(projectBottomInset(canvas, statusBar)).toBe(0);
  });
  it('收起在侧栏时两个面板都沿用外壳底距', () => {
    const ball = { ...statusBar, right: 96 };
    expect(projectBottomInset(chat, ball)).toBe(0);
    expect(projectBottomInset(canvas, ball)).toBe(0);
  });
  it('拖到另一栏、拖出操作区或隐藏面板时不保留多余空白', () => {
    const moved = { ...statusBar, left: 800, right: 1160 };
    expect(projectBottomInset(chat, moved)).toBe(0);
    expect(projectBottomInset(canvas, moved)).toBe(43);
    expect(projectBottomInset(chat, { ...statusBar, top: 46, bottom: 81 })).toBe(0);
    expect(projectBottomInset({ ...chat, right: chat.left }, statusBar)).toBe(0);
  });
});
