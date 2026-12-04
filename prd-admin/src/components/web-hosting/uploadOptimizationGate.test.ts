import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const serviceSource = readFileSync(new URL('../../services/real/webPages.ts', import.meta.url), 'utf8');

describe('网页托管 ZIP 优化确认门', () => {
  it('大 ZIP 使用分片上传和后台轮询，生成预览与确认保存仍是独立请求', () => {
    expect(serviceSource).toContain('export async function reviewSiteZip');
    expect(serviceSource).toContain('optimizationUploads()');
    expect(serviceSource).toContain('optimizationUploadChunk(');
    expect(serviceSource).toContain('optimizationUploadComplete(');
    expect(serviceSource).toContain('optimizationUploadStatus(');
    expect(serviceSource).toContain("status.data.status === 'failed'");
    expect(serviceSource).toContain('export async function prepareSiteOptimizationPreview');
    expect(serviceSource).toContain('export async function confirmSiteOptimization');
    expect(serviceSource).toContain('export async function cancelSiteOptimization');
  });

  it('后台检查没有固定超时，重新打开上传窗口可以恢复待处理会话', () => {
    expect(serviceSource).toContain("const PENDING_OPTIMIZATION_SESSION_KEY = 'web-pages:pending-optimization-session'");
    expect(serviceSource).toContain('sessionStorage.setItem(PENDING_OPTIMIZATION_SESSION_KEY');
    expect(serviceSource).not.toContain('localStorage.setItem(PENDING_OPTIMIZATION_SESSION_KEY');
    expect(serviceSource.indexOf('rememberPendingOptimizationSession(sessionId)'))
      .toBe(-1);
    expect(serviceSource.indexOf('rememberPendingOptimizationSession(sessionId, input.targetSiteId)'))
      .toBeLessThan(serviceSource.indexOf('if (!queued.success) return queued'));
    expect(serviceSource).toContain('export async function resumePendingSiteOptimization');
    expect(serviceSource).toContain('optimizationUploadStatus(encodeURIComponent(pending.sessionId))');
    expect(serviceSource).toContain('optimizationUploadComplete(encodeURIComponent(pending.sessionId))');
    expect(serviceSource).toContain("if (status.error?.code === 'NOT_FOUND') clearPendingOptimizationSession(pending.sessionId)");
    expect(serviceSource).not.toContain('Date.now() + 15 * 60 * 1000');
  });
});
