import { describe, expect, it } from 'vitest';
import { matchesRecordingMark, recordingSyncSummary, toggleRecordingMark } from '../recordingCaptureView';

const recording = { localBytes: 100_000, uploadedBytes: 100_000, paused: false, protection: 'active' as const };

describe('录音机的单行保存提示', () => {
  it('未收到分片时不说已保存，真正追平后才说已同步', () => {
    expect(recordingSyncSummary({ ...recording, uploadedBytes: 0, localBytes: 0 }).text).not.toContain('已保存');
    expect(recordingSyncSummary({ ...recording, uploadedBytes: 99_990 }).text).toEqual(recordingSyncSummary(recording).text);
    expect(recordingSyncSummary({ ...recording, paused: true }).text).toContain('已同步');
  });
  it('进度以本机字节数为分母，暂停后最后一个分片也计入', () => {
    expect(recordingSyncSummary({ ...recording, uploadedBytes: 20_000 }).progress).toBe(20);
    expect(recordingSyncSummary({ ...recording, uploadedBytes: 99_990, paused: true }).progress).toBe(99);
  });
  it('离线和本机写入失败分别给出恢复提示，不作虚假的保护承诺', () => {
    expect(recordingSyncSummary({ ...recording, protection: 'local' })).toMatchObject({
      warning: true, text: expect.stringContaining('补传'),
    });
    for (const protection of ['local', 'active', 'pending'] as const) {
      const summary = recordingSyncSummary({ ...recording, protection, vaultPersisted: false });
      expect(summary.warning).toBe(true);
      expect(summary.text).toContain('请勿关闭');
      expect(summary.text).not.toContain('已保存');
    }
  });
});

describe('现场标记', () => {
  it('跟随累计原文的末句增长，再点一次可取消，不误标其他时间或切库后的原文', () => {
    const sentence = { atSec: 12, text: '河岸' };
    const marks = toggleRecordingMark([], sentence, 13);
    const next = { ...sentence, text: '河岸邮局。' };
    expect(matchesRecordingMark(marks[0], next)).toBe(true);
    expect(matchesRecordingMark(marks[0], { ...next, atSec: 28 })).toBe(false);
    expect(matchesRecordingMark(marks[0], { ...next, text: '小船' })).toBe(false);
    expect(toggleRecordingMark(marks, next, 15)).toEqual([]);
  });
  it('实时原文不可用时仍能记下时间', () => {
    const marks = toggleRecordingMark([], undefined, 14);
    expect(marks[0].atSec).toBe(14);
    expect(toggleRecordingMark(marks, undefined, 19)).toHaveLength(2);
    expect(toggleRecordingMark(marks, undefined, 14)).toHaveLength(0);
  });
});
