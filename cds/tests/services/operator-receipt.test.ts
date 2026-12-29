import { describe, expect, it } from 'vitest';
import { operatorReceipt } from '../../src/services/operator-receipt.js';
import type { PendingRequest } from '../../src/services/operator-approval.js';

const record: PendingRequest = {
  id: 'req-1', opId: 'host.stats', opName: 'fixture', opDanger: 'safe', requestedBy: 'fixture',
  callerKey: 'private-reference', requestedAt: '2026-12-15T20:00:00.000Z', status: 'completed', logs: [],
};
const legacy = { uptime: 'private-uptime', disk: 'private-disk', memory: 'private-memory',
  load: 'private-load', topProc: 'private-process', docker: '' };

describe('operator receipt evidence', () => {
  it('旧记录仅确认有采样文本，容器列表允许为空', () => {
    const result = operatorReceipt({ ...record, result: { summary: 'private', details: legacy } });
    expect(result.verification).toEqual({ kind: 'host_samples', checked: false, missing: [], observed: 6 });
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it('纠正旧站吞掉的失败，不泄露异常内容，不向中断的请求补发证据', () => {
    const result = { summary: 'private', details: { ...legacy, docker: 'ERR: private', load: ' ' } };
    const receipt = operatorReceipt({ ...record, result });
    expect(receipt).toMatchObject({ status: 'failed', code: 'host_stats_incomplete', retryable: false,
      verification: { checked: false, observed: 4, missing: ['load', 'docker'] } });
    expect(JSON.stringify(receipt)).not.toContain('private');
    const interrupted = operatorReceipt({ ...record, result, status: 'failed', executionReason: 'execution_unknown' });
    expect(interrupted.status).toBe('unknown');
    expect(interrupted.verification).toBeUndefined();
  });

  it.each([['', false], ['  \n', false], ['private-warning', true]] as const)(
    '退出码为零时仅提示存在标准错误输出，不导出内容（%s）', (stderr, warn) => {
      const completed = operatorReceipt({ ...record, opId: 'shell.run',
        result: { summary: 'private-summary', details: { exitCode: 0, stdout: 'private-output', stderr } } });
      expect(completed).toMatchObject({ status: 'completed', code: 'completed', retryable: false,
        nextAction: warn ? 'verify_result' : 'done' });
      expect(completed.verification).toEqual({ kind: 'process_exit', exitCode: 0, ...(warn ? { stderrPresent: true } : {}) });
      if (warn) expect(completed.message).toContain('核实');
      expect(JSON.stringify(completed)).not.toContain('private');
    });

  it('非零退出和在途状态不会被错误输出改成已完成', () => {
    const req = { ...record, opId: 'shell.run', result: { summary: 'private', details: { exitCode: 14, stderr: 'private' } } };
    expect(operatorReceipt(req)).toMatchObject({ status: 'failed', code: 'shell_exit_nonzero', nextAction: 'verify_result',
      verification: { kind: 'process_exit', exitCode: 14, stderrPresent: true } });
    expect(operatorReceipt({ ...req, status: 'approved' }).verification).toBeUndefined();
  });

  it('非整数退出码不能证明命令成功', () => {
    const invalid = operatorReceipt({ ...record, opId: 'shell.run', result: { summary: '', details: { exitCode: 1.1 } } });
    expect(invalid.status).toBe('unknown');
    expect(invalid.verification).toBeUndefined();
  });
});
