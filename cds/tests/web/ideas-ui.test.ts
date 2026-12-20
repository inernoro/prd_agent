import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ApiError } from '../../web/src/lib/api';
import { connectCommand, deriveName, ideaBlocker, ideaError, tidy, type IdeaViewer } from '../../web/src/pages/ideas/ideas-ui';
import type { IdeaGateRecord, IdeaSummary } from '../../src/shared/idea-flow';

const boss: IdeaViewer = { kind: 'human', id: 'boss', label: '老板', canGovern: true };
const owner: IdeaViewer = { kind: 'human', id: 'owner', label: '王工', canGovern: true };
const member: IdeaViewer = { kind: 'human', id: 'li', label: '李华', canGovern: false };
const actor = { kind: 'human' as const, id: 'boss', label: '老板' };

function summary(over: Partial<IdeaSummary> = {}): IdeaSummary {
  return {
    id: 'IDEA-001', projectId: 'p1', name: '宠物成长日记', sponsor: { id: 'boss', label: '老板' }, phase: 'start', status: 'normal',
    daysInPhase: 0, trend: [], missing: [], pendingDirectives: [], closingRequired: false, drafts: 0, updatedAt: '2026-12-20T00:00:00.000Z', version: 1,
    ...over,
  };
}
const gate = (over: Partial<IdeaGateRecord> = {}): IdeaGateRecord => ({ gate: 'start', status: 'requested', requestedAt: '2026-12-20T00:00:00.000Z', requestedBy: actor, ...over });

describe('想法此刻卡在谁身上', () => {
  it('选方向、收口、申请过门轮到发起人，别人只看到在等谁', () => {
    const pick = summary({ drafts: 3 });
    expect(ideaBlocker(pick, boss)).toMatchObject({ key: 'pick', who: 'me', act: '去选方向' });
    expect(ideaBlocker(pick, owner)).toMatchObject({ key: 'pick', who: 'other', text: '3 个方向等老板选' });
    expect(ideaBlocker(summary({ closingRequired: true, phase: 'iterate' }), boss)).toMatchObject({ key: 'decide', who: 'me' });
    expect(ideaBlocker(summary({ score: { passed: 5, total: 5 } }), boss)).toMatchObject({ key: 'apply', who: 'me', text: '检查全过，可以申请立项门' });
    expect(ideaBlocker(summary({ phase: 'launch' }), owner)).toMatchObject({ key: 'apply', who: 'other', text: '研发验收完，等老板申请上线门' });
  });

  it('过门先等发起人确认，确认后轮到不是发起人的审查人；发起人不审自己的想法', () => {
    expect(ideaBlocker(summary({ openGate: gate() }), boss)).toMatchObject({ key: 'confirm', who: 'me', act: '去确认' });
    expect(ideaBlocker(summary({ openGate: gate() }), owner)).toMatchObject({ key: 'confirm', who: 'other' });
    const confirmed = summary({ openGate: gate({ confirmation: { by: actor, at: '2026-12-20T00:00:00.000Z' } }) });
    expect(ideaBlocker(confirmed, owner)).toMatchObject({ key: 'review', who: 'me', act: '去审查' });
    expect(ideaBlocker(confirmed, boss)).toMatchObject({ key: 'review', who: 'other', text: '等流程负责人审查立项门' });
    expect(ideaBlocker(confirmed, member)).toMatchObject({ key: 'review', who: 'other' });
    expect(ideaBlocker(summary({ phase: 'iterate', openGate: gate({ gate: 'iterate', confirmation: { by: actor, at: '2026-12-20T00:00:00.000Z' } }) }), boss).text).toBe('等研发审查开工门');
  });

  it('待执行的纠偏排在过门和收口之前，交给 Codex；暂停等有审批权的人恢复', () => {
    const directive = { id: 'D1', type: '提醒' as const, text: '先补数据', issuedAt: '2026-12-20T00:00:00.000Z', issuedBy: actor, active: true };
    expect(ideaBlocker(summary({ pendingDirectives: [directive], closingRequired: true }), boss)).toMatchObject({ key: 'directive', who: 'codex' });
    expect(ideaBlocker(summary({ phase: 'paused' }), owner)).toMatchObject({ key: 'resume', who: 'me', act: '去恢复' });
    expect(ideaBlocker(summary({ phase: 'paused' }), boss)).toMatchObject({ key: 'resume', who: 'other' });
    expect(ideaBlocker(summary({ phase: 'live' }), boss)).toMatchObject({ key: 'live', who: null });
  });

  it('还差几项或还没有检查结果时是 Codex 在做', () => {
    expect(ideaBlocker(summary({ score: { passed: 3, total: 5 }, missing: ['a', 'b'] }), boss)).toMatchObject({ who: 'codex', text: 'Codex 在补 2 项' });
    expect(ideaBlocker(summary(), boss)).toMatchObject({ who: 'codex', text: 'Codex 在做第一轮' });
  });
});

describe('宽进严出', () => {
  it('整理空白，从一句话里起名字', () => {
    expect(tidy('  店员 用手机   扫货架 ')).toBe('店员用手机扫货架');
    expect(tidy('scan the  shelf')).toBe('scan the shelf');
    expect(deriveName('我想做一个 店员用手机扫货架，自动算出要补多少')).toBe('店员用手机扫货架');
    expect(deriveName('给店长看的日报，每天早上推送')).toBe('店长看的日报');
    expect(deriveName('   ')).toBe('');
  });

  it('接入命令只带项目和想法编号，不带任何凭据', () => {
    const command = connectCommand('https://cds.example.org', 'p1', 'IDEA-007');
    expect(command).toBe('curl -fsSL https://cds.example.org/api/bootstrap/idea-project | CDS_IDEA=p1/IDEA-007 sh');
    expect(command).not.toMatch(/cdsp_|cdsg_|token|key=/i);
  });

  it('服务端写给 Codex 的错误在页面上换成人能照做的话', () => {
    const failed = new ApiError(409, { error: 'gate_check_failed', message: '机器检查还有 1 项没过', items: [{ title: '选定方向', detail: '等发起人选' }] }, '机器检查还有 1 项没过');
    expect(ideaError(failed)).toBe('CDS 复查发现还有 1 项没过：选定方向（等发起人选）。Codex 下次推送会补。');
    const noBoard = new ApiError(409, { error: 'no_board', message: '先运行 cdscli idea link-board 建一张' }, '先运行 cdscli idea link-board 建一张');
    expect(ideaError(noBoard)).not.toContain('cdscli');
    const sponsor = new ApiError(403, { error: 'not_sponsor', message: '收口由发起人 老板 本人决定' }, '收口由发起人 老板 本人决定');
    expect(ideaError(sponsor)).toBe('收口由发起人 老板 本人决定');
  });
});

describe('想法页的写法约定', () => {
  const dir = join(__dirname, '../../web/src/pages/ideas');
  const files = ['IdeaList.tsx', 'IdeaWorkspace.tsx', 'IdeaHero.tsx', 'NewIdeaDialog.tsx'];
  it('页面上不再提示用户去跑命令行，过门、收口、选方向都在页面上点', () => {
    for (const file of files) {
      const source = readFileSync(join(dir, file), 'utf8');
      expect(source, file).not.toMatch(/cdscli/);
    }
    const hero = readFileSync(join(dir, 'IdeaHero.tsx'), 'utf8');
    for (const type of ['idea.pick', 'idea.decide', 'gate.request', 'gate.confirm', 'gate.review', 'idea.resume']) expect(hero).toContain(`type: '${type}'`);
  });
});
