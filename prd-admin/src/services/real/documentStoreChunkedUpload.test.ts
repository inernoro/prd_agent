import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiRequest } from '@/services/real/apiClient';
import {
  SINGLE_SHOT_UPLOAD_MAX_BYTES,
  uploadDocumentFile,
  uploadLargeDocumentFileChunked,
  type DocumentFileUploadPhase,
} from '@/services/real/documentStore';

vi.mock('@/services/real/apiClient', () => ({
  apiRequest: vi.fn(),
}));

vi.mock('@/stores/authStore', () => ({
  useAuthStore: {
    getState: () => ({ token: 'jwt-upload-test-token' }),
  },
}));

const mockedApiRequest = vi.mocked(apiRequest);

function createSizedFile(name: string, sizeBytes: number, type = 'application/octet-stream'): File {
  const file = new File(['kbp'], name, { type });
  Object.defineProperty(file, 'size', { value: sizeBytes, configurable: true });
  return file;
}

describe('documentStore chunked & streaming upload protocol', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    mockedApiRequest.mockReset();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('同户哈希命中秒传时跳过分片传输与 complete，直接返回受控下载路径', async () => {
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}'));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    mockedApiRequest.mockResolvedValueOnce({
      success: true,
      data: {
        instantMatched: true,
        attachmentId: 'att-cas-1',
        entry: {
          id: 'entry-cas-1',
          storeId: 'store-1',
          title: '架构蓝图.pdf',
          documentId: 'doc-cas-1',
          attachmentId: 'att-cas-1',
        },
      },
      error: null,
    });

    const phases: Array<[number, DocumentFileUploadPhase]> = [];
    const largeFile = createSizedFile('架构蓝图.pdf', 90 * 1024 * 1024, 'application/pdf');
    const res = await uploadLargeDocumentFileChunked('store-1', largeFile, (pct, phase) => {
      phases.push([pct, phase]);
    });

    expect(res.success).toBe(true);
    expect(res.data?.entry.id).toBe('entry-cas-1');
    expect(res.data?.attachmentId).toBe('att-cas-1');
    expect(res.data?.fileUrl).toBe('/api/document-store/entries/entry-cas-1/download');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockedApiRequest).toHaveBeenCalledTimes(1);
    expect(phases[0]).toEqual([1, 'uploading']);
    expect(phases[phases.length - 1]).toEqual([100, 'parsing']);
  });

  it('断点续传仅上传缺失分片并按序推进进度后调用 complete', async () => {
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', { status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const chunkSize = 8 * 1024 * 1024;
    const totalSize = 20 * 1024 * 1024 + 512 * 1024; // 3 个分片：0, 1, 2
    const file = new File([new Uint8Array(1024)], '产品演示录屏.mp4', { type: 'video/mp4' });
    Object.defineProperty(file, 'size', { value: totalSize, configurable: true });
    vi.spyOn(file, 'slice').mockImplementation(() => new Blob(['chunk-bytes']));

    mockedApiRequest
      .mockResolvedValueOnce({
        success: true,
        data: {
          instantMatched: false,
          sessionId: '0123456789abcdef0123456789abcdef',
          chunkSizeBytes: chunkSize,
          totalChunks: 3,
          uploadedChunkIndexes: [0], // 第 0 片已存在，应只补传 1、2
        },
        error: null,
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          attachmentId: 'att-video-1',
          entry: {
            id: 'entry-video-1',
            storeId: 'store-1',
            title: '产品演示录屏.mp4',
            attachmentId: 'att-video-1',
          },
        },
        error: null,
      });

    const events: Array<[number, DocumentFileUploadPhase]> = [];
    const res = await uploadDocumentFile('store-1', file);
    expect(res.success).toBe(true);
    expect(res.data?.entry.id).toBe('entry-video-1');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain('/upload-sessions/0123456789abcdef0123456789abcdef/chunks/1');
    expect(String(fetchSpy.mock.calls[1]?.[0])).toContain('/upload-sessions/0123456789abcdef0123456789abcdef/chunks/2');
    expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe('PUT');
    expect(fetchSpy.mock.calls[0]?.[1]?.headers).toMatchObject({
      Authorization: 'Bearer jwt-upload-test-token',
    });

    // 再验证带进度回调路径单调递增
    fetchSpy.mockClear();
    mockedApiRequest
      .mockResolvedValueOnce({
        success: true,
        data: {
          instantMatched: false,
          sessionId: 'fedcba9876543210fedcba9876543210',
          chunkSizeBytes: chunkSize,
          totalChunks: 3,
          uploadedChunkIndexes: [],
        },
        error: null,
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          entry: { id: 'entry-video-2', storeId: 'store-1', title: '产品演示录屏.mp4' },
        },
        error: null,
      });

    const res2 = await uploadLargeDocumentFileChunked('store-1', file, (pct, phase) => {
      events.push([pct, phase]);
    });
    expect(res2.success).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    for (let i = 1; i < events.length; i++) {
      expect(events[i]![0]).toBeGreaterThanOrEqual(events[i - 1]![0]);
    }
    expect(events[events.length - 1]).toEqual([100, 'parsing']);
  });

  it('不大于 20MB 的常规文件保持原有单次 multipart 上传通道', async () => {
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(
        JSON.stringify({
          success: true,
          data: {
            entry: { id: 'entry-small-1', storeId: 'store-1', title: '说明.md' },
            attachmentId: 'att-small-1',
            fileUrl: '/api/document-store/entries/entry-small-1/download',
          },
          error: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const smallFile = createSizedFile('说明.md', SINGLE_SHOT_UPLOAD_MAX_BYTES, 'text/markdown');
    const res = await uploadDocumentFile('store-1', smallFile);

    expect(res.success).toBe(true);
    expect(mockedApiRequest).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain('/stores/store-1/upload');
  });
});
