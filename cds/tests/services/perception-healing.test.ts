import { describe, expect, it } from 'vitest';
import { beginning, exercise, finish } from '../fixtures/perception/exercise';
import { currentCell, eventsFor, fromView, stageOf, checks } from '../../web/src/pages/status/healing/model';
import type { LiteraryView, ReaderRecovery } from '../../src/shared/perception-duty';

describe('同一任务驱动感知和自愈', () => {
  it('第一条证据前不出现，复测一次不算恢复，风险操作留给值班', () => {
    const { tracks, tickets } = exercise();
    expect(tickets.length).toBeGreaterThan(20);
    expect(tickets.find(t => t.method === 'manual')).toBeDefined();
    for (const track of tracks) {
      expect(currentCell(track, track.marks[0].at - 1)).toBeUndefined();
      const ticket = track.ticket;
      if (!ticket) continue;
      expect(ticket.task).toBe(track.id);
      expect(currentCell(track, ticket.opened)?.tone).toBe('risk');
      expect(stageOf(ticket, ticket.opened)).toBe('waiting');
      expect(ticket.current).toBeUndefined();
      if (ticket.method === 'manual') {
        expect(ticket.closed).toBeUndefined();
        expect(stageOf(ticket, finish)).toBe('waiting');
        continue;
      }
      expect(ticket.started).toBeGreaterThan(ticket.opened);
      expect(ticket.first).toBeGreaterThan(ticket.started!);
      expect(ticket.closed).toBeGreaterThan(ticket.first!);
      expect(stageOf(ticket, ticket.first!)).toBe('working');
      expect(checks(ticket, ticket.first!)).toBe(1);
      expect(currentCell(track, ticket.first!)?.tone).toBe('pending');
      expect(stageOf(ticket, ticket.closed!)).toBe('restored');
      expect(currentCell(track, ticket.closed!)?.tone).toBe('normal');
    }
    expect(tracks.some(t => t.marks[0].at > beginning)).toBe(true);
  });
  it('静态缺口要等保存之后的核验时限', () => {
    const incidents = exercise().tracks.filter(t => t.ticket?.staticCheck);
    expect(incidents.length).toBeGreaterThan(0);
    for (const track of incidents) {
      const at = track.marks.find(e => e.step === '保存作品')!.at;
      expect(track.ticket!.opened - at).toBe(30000);
      expect(currentCell(track, at + 29999)?.tone).toBe('pending');
    }
  });
  it('只关联进程标明的任务，无编号的历史记录不推测，静态缺测不算故障', () => {
    const make = (incident?: string): LiteraryView => ({
      at: 50000, windowMs: 900000, feed: 'ok', lanes: [
        { signal: 'literary.creation', origin: 'business', flow: 'creation', tasks: 3, complete: 0, pending: 1, stages: [], events: [],
          last: { id: 'abcdabcdabcd', opened: 20, firstConfirmedAt: 50, confirmedAt: 70, closed: 80, taken: false, deliveries: [] } },
      ],
      activity: { tasks: [
        { task: 1, signal: 'literary.creation', complete: false, samples: [[20, 'stream', 'fail', 'interrupted']] },
        { task: 2, signal: 'literary.creation', complete: false, samples: [[20, 'stream', 'fail', 'interrupted']], incident },
        { task: 3, signal: 'literary.creation', complete: false, samples: [[20, 'save', 'ok', 'ok'], [25, 'readback', 'ok', 'ok']], gapAt: 30020 },
      ], runs: [] },
    });
    const view = { generatedAt: 50000, expiresAt: 100000, cases: [] };
    const source = fromView({ ...view, literary: make('abcdabcdabcd') });
    expect(source.tracks[0].ticket).toBeUndefined();
    const ticket = source.tracks[1].ticket!;
    expect(ticket).toMatchObject({ task: 2, method: 'observe', first: 50, closed: 80 });
    expect(eventsFor(ticket).map(event => event.at)).toEqual([20, 50, 70]);
    expect(ticket.takenAt).toBeUndefined();
    const handed = make('abcdabcdabcd');
    Object.assign(handed.lanes[0].last!, { taken: true, takenAt: 32 });
    const received = fromView({ ...view, literary: handed }).tracks[1].ticket!;
    expect(eventsFor(received).map(event => event.at)).toEqual([20, 32, 50, 70]);
    expect(received.takenAt).toBe(32);
    expect(stageOf(ticket, 75)).toBe('working'); // two samples exist, but closure has not been reported yet
    expect(currentCell(source.tracks[1], 55)?.tone).toBe('risk');
    expect(currentCell(source.tracks[1], 80)?.tone).toBe('risk'); // lane recovered, this task still failed
    expect(currentCell(source.tracks[2], 30019)?.tone).toBe('pending');
    expect(currentCell(source.tracks[2], 30020)?.tone).toBe('unknown');
    expect(source.tracks[2].ticket).toMatchObject({ method: 'observe', staticCheck: true });
    expect(fromView({ ...view, literary: make() }).tickets[0].task).toBeUndefined();
  });
  it('采集恢复不能补齐丢失的历史', () => {
    const record: ReaderRecovery = { opened: 10, issue: 'loss', last: 90, retry: 30, first: 50, closed: 90, attempts: 2 };
    const literary: LiteraryView = { at: 90, windowMs: 900000, feed: 'ok', lanes: [], activity: { tasks: [], runs: [record] } };
    const [ticket] = fromView({ generatedAt: 90, expiresAt: 190, cases: [], literary }).tickets;
    expect(ticket.method).toBe('manual');
    expect(stageOf(ticket, 120)).toBe('waiting');
    expect(ticket.closed).toBeUndefined();
  });
  it('采集证据写入失败时提示核查账本，不虚报自愈', () => {
    const record: ReaderRecovery = { opened: 10, issue: 'audit', last: 90, retry: 30, first: null, closed: null, attempts: 2 };
    const literary: LiteraryView = { at: 90, windowMs: 900000, feed: 'invalid', issue: 'audit', lanes: [], activity: { tasks: [], runs: [record] } };
    const [ticket] = fromView({ generatedAt: 90, expiresAt: 190, cases: [], literary }).tickets;
    expect(ticket).toMatchObject({ method: 'manual', title: '采集证据未能保存', action: '核查账本与磁盘空间' });
    expect(stageOf(ticket, 100)).toBe('waiting');
  });
  it('只读采集恢复不能算成内容修复或值班已处理', () => {
    const record: ReaderRecovery = { opened: 10, issue: 'access', last: 90, retry: 30, first: 50, closed: 90, attempts: 2 };
    const literary: LiteraryView = { at: 90, windowMs: 900000, feed: 'ok', lanes: [], activity: { tasks: [], runs: [record] } };
    const source = fromView({ generatedAt: 90, expiresAt: 190, cases: [], literary });
    expect(source.tracks).toHaveLength(0);
    expect(source.tickets).toMatchObject([{ method: 'manual', area: '日志采集', closed: 90 }]);
    expect(source.tickets[0].current).toBeUndefined();
  });
});
