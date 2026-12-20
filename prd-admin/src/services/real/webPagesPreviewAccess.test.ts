import { afterEach, describe, expect, it, vi } from 'vitest';

import { apiRequest } from '@/services/real/apiClient';
import { createDesignArtifactRun, createHostedSiteRevisionPreviewAccess, findInformationDeliveryRequest, getDesignRuntimeCapabilities, viewShare } from './webPages';

vi.mock('@/services/real/apiClient', () => ({
  apiRequest: vi.fn(),
}));

const mockedApiRequest = vi.mocked(apiRequest);

describe('delivery admission', () => {
  afterEach(() => { mockedApiRequest.mockReset(); });

  it('allows the workspace check and one interrupted read to finish without resubmitting', async () => {
    mockedApiRequest.mockResolvedValueOnce({ success: true, data: { runtimes: [] }, error: null });
    await getDesignRuntimeCapabilities();
    expect(mockedApiRequest).toHaveBeenCalledTimes(1);
    expect(mockedApiRequest.mock.calls[0][1]?.timeoutMs).toBe(40_000);
  });

  it('stops before creating a run if navigation interrupts the reference lookup', async () => {
    const controller = new AbortController();
    mockedApiRequest.mockImplementationOnce(async () => {
      controller.abort();
      return { success: true, data: { items: [] }, error: null };
    });
    const result = await createDesignArtifactRun({
      sourceSurface: 'knowledge-base', instruction: '', knowledgeReferences: [{ entryId: 'e', storeId: 's' }],
    }, controller.signal);
    expect(mockedApiRequest).toHaveBeenCalledTimes(1);
    expect(mockedApiRequest.mock.calls[0][1]?.signal).toBe(controller.signal);
    expect(result.error?.code).toBe('ABORTED');
  });

  it('forwards only the resolved source hash and keeps cancellation on the create request', async () => {
    const controller = new AbortController();
    const source = { entryId: 'e', storeId: 's' };
    const resolved = { ...source, contentHash: 'server-hash' };
    mockedApiRequest.mockResolvedValueOnce({ success: true, data: { items: [resolved] }, error: null })
      .mockResolvedValueOnce({ success: true, data: { runId: 'original' }, error: null });
    await createDesignArtifactRun({
      sourceSurface: 'knowledge-base', instruction: '', knowledgeReferences: [source],
    }, controller.signal);
    expect(mockedApiRequest).toHaveBeenCalledTimes(2);
    expect(mockedApiRequest.mock.calls[0][1]?.body).toEqual({ knowledgeReferences: [source] });
    expect(mockedApiRequest.mock.calls[1][1]?.signal).toBe(controller.signal);
    expect(mockedApiRequest.mock.calls[1][1]?.body).toMatchObject({ knowledgeReferences: [resolved] });
    expect(mockedApiRequest.mock.calls[1][1]?.body).not.toHaveProperty('signal');
  });

  it('bounds the wait for an admission receipt', async () => {
    mockedApiRequest.mockResolvedValueOnce({ success: true, data: null, error: null });
    await findInformationDeliveryRequest('request');
    expect(mockedApiRequest.mock.calls[0][1]?.timeoutMs).toBe(5000);
  });
});

describe('hosted site verified preview access', () => {
  afterEach(() => {
    mockedApiRequest.mockReset();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('resolves a relative bootstrap URL against the configured API origin', async () => {
    vi.stubEnv('VITE_API_BASE_URL', 'https://api.example.test/platform/');
    mockedApiRequest.mockResolvedValue({
      success: true,
      data: {
        available: true,
        previewUrl: '/api/hosted-site-preview-files/bootstrap/ticket',
        expiresAt: '2026-09-10T18:00:00Z',
      },
      error: null,
    });

    const result = await createHostedSiteRevisionPreviewAccess('site-a', 'revision-a');

    expect(result).toEqual({
      success: true,
      data: {
        available: true,
        previewUrl: 'https://api.example.test/platform/api/hosted-site-preview-files/bootstrap/ticket',
        expiresAt: '2026-09-10T18:00:00Z',
      },
      error: null,
    });
  });

  it('keeps the legacy static-preview response without inventing a URL', async () => {
    mockedApiRequest.mockResolvedValue({
      success: true,
      data: { available: false },
      error: null,
    });

    await expect(createHostedSiteRevisionPreviewAccess('site-a', 'revision-a'))
      .resolves.toEqual({ success: true, data: { available: false }, error: null });
  });

  it('opens the approved revision with a protected session and keeps the password out of the URL', async () => {
    vi.stubEnv('VITE_API_BASE_URL', 'https://api.example.test/platform/');
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      success: true,
      data: {
        revisionId: 'fixed-revision',
        title: 'Fixed design',
        createdAt: '2026-11-21T10:00:00Z',
        previewUrl: '/platform/api/hosted-site-preview-files/shared/session/index.html',
      },
      error: null,
    })));
    vi.stubGlobal('fetch', fetcher);

    const response = await viewShare('fixture-token', 'fixture-password', 'fixed-revision');

    expect(fetcher).toHaveBeenCalledWith(
      'https://api.example.test/platform/api/web-pages/shares/view/fixture-token/revisions/fixed-revision/access',
      expect.objectContaining({ method: 'POST', credentials: 'include', body: JSON.stringify({ password: 'fixture-password' }) }),
    );
    expect(response).toMatchObject({ success: true, data: {
      revisionId: 'fixed-revision', title: 'Fixed design', sites: [],
      previewUrl: 'https://api.example.test/platform/api/hosted-site-preview-files/shared/session/index.html',
    } });
  });
});
