import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// 生成的任务逻辑随工作台搬进了 useSiteGenerationRun；判据跟着逻辑走。
const dialog = readFileSync(new URL('./workbench/useSiteGenerationRun.ts', import.meta.url), 'utf8');

/**
 * sessionStorage 在隐私窗口、站点数据被禁、配额用尽时会**抛异常**，不是静默失败（Codex P2，2026-09-15）。
 * 生成弹窗里那次写入夹在「服务端任务已创建」与「进入流式 try」之间，一抛就地中断：
 * 服务端继续生成，弹窗永远停在「正在校验所选知识」。
 */
describe('sessionStorage 失败不能拖垮正在跑的任务', () => {
  it('生成工作台的 storage 访问全部走带 try 的封装', () => {
    // companion：封装确实存在。
    expect(dialog).toContain('function rememberActiveRun(');
    expect(dialog).toContain('function forgetActiveRun(');
    expect(dialog).toContain('function readActiveRun(');

    // 真实 API 只许出现在三个封装里，各一次。
    const raw = dialog.match(/sessionStorage\.\w+\(/g) ?? [];
    expect(raw, '有 storage 调用绕过了封装，抛出来会把生成中断在半路').toHaveLength(3);

    // 封装自己不能递归（写过一次这个 bug）。
    expect(dialog).not.toMatch(/function forgetActiveRun\(\)[^}]*forgetActiveRun\(\)/);
  });

});
