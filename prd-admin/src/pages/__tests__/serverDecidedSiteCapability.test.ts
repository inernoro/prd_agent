import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const sharePage = readFileSync(new URL('../ShareViewPage.tsx', import.meta.url), 'utf8');
const webPages = readFileSync(new URL('../WebPagesPage.tsx', import.meta.url), 'utf8');
const generationRun = readFileSync(
  new URL('../../components/web-hosting/workbench/useSiteGenerationRun.ts', import.meta.url), 'utf8');
const newSiteStage = readFileSync(
  new URL('../../components/web-hosting/workbench/NewSiteStage.tsx', import.meta.url), 'utf8');

/**
 * 两件只有服务端知道的事，不再由浏览器拿代理量推（Codex P2 x2，2026-09-15）。
 *
 * 一、分享页的编辑坞：判据曾是「谁建了这条分享链接」，而后端明确允许团队编辑者建分享，
 *     两者一错位就同时出两种错——真正的站点主人进不去、只建过链接的人反而看得见。
 * 二、生成任务的目标空间：归属曾只活在浏览器的完成回调里，用户中途关掉页面就丢，
 *     服务端照样把站点生成完、留在个人空间。
 */
describe('只有服务端知道的结论由服务端给', () => {
  it('分享页上谁能一键开启提问走后端结论，不再拿 createdBy 推', () => {
    // 编辑坞已撤（2026-12-07），同一个判据现在把守「作者一键开启提问」
    const buttonAt = sharePage.indexOf('<AskHeaderButton');
    expect(buttonAt, '提问按钮不见了').toBeGreaterThan(-1);
    const gate = sharePage.slice(buttonAt, sharePage.indexOf('onOpen=', buttonAt));

    expect(gate, '开启提问的门没有走后端给的 viewerCanEdit').toContain('site.viewerCanEdit === true');
    expect(gate, '开启提问又被 isOwner 把住了：那是「谁建了这条分享链接」').not.toContain('isOwner');
  });

  it('「存一份副本」那类提示仍然用 isOwner——两个判据服务的是两个问题', () => {
    // companion：这个判据本身还在（它在那里问的正是「这条链接是不是我建的」）。
    expect(sharePage).toContain("data.createdBy === currentUserId");
    expect(sharePage).toMatch(/\{!isOwner && \(/);
  });

  it('生成工作台把目标空间随请求送出去，且在打开那一刻冻结', () => {
    expect(generationRun).toContain('destinationTeamId: destinationTeamIdRef.current ?? null,');
    // 冻结点必须在「打开工作台」调用的 reset 里，不是跟着 prop 实时变。
    const reset = generationRun.indexOf('const reset = useCallback(');
    expect(reset).toBeGreaterThan(-1);
    const block = generationRun.slice(reset, generationRun.indexOf('const runId = readActiveRun();', reset));
    expect(block, '目标空间没有在打开那一刻冻结').toContain('destinationTeamIdRef.current = liveDestinationTeamIdRef.current;');
    // 只有这一处写入冻结值：其余地方写了，就又变成实时跟随了。
    expect(generationRun.match(/destinationTeamIdRef\.current = /g)).toHaveLength(1);
    // companion：工作台一挂载就调 reset（每次打开都会重新挂载）。
    expect(newSiteStage).toContain('resetRun();');
  });

  it('生成完成回调不再自己归属团队（服务端已经归好），只补分组', () => {
    const createdAt = webPages.indexOf('<SiteWorkbench');
    expect(createdAt).toBeGreaterThan(-1);
    const usage = webPages.slice(createdAt, createdAt + 900);

    expect(usage, '没有把目标空间传给生成工作台').toContain('destinationTeamId=');
    expect(usage, '完成回调仍在自己归属团队：用户中途离开时这条回调根本不会执行')
      .not.toContain('assignNewSiteToDialogSpace');
    expect(usage).toContain('groupNewSiteInDialogSpace');

    // 上传那条路径不同：请求是同步的，响应回来时用户一定还在，归属留在前端是对的。
    expect(webPages).toContain("assignNewSiteToDialogSpace(saved.id, '上传')");
  });
});
