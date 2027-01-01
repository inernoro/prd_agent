import { afterEach, describe, expect, it, vi } from 'vitest';
import { streamCapabilityChat, streamDirectChat } from '../aiToolbox';

vi.mock('@/stores/authStore', () => ({ useAuthStore: { getState: () => ({}) } }));
afterEach(() => vi.unstubAllGlobals());

function connect(messages: string[], capability = false, stopOnText = false) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const message of messages) controller.enqueue(encoder.encode(message));
      controller.close();
    },
  });
  const fetch = vi.fn().mockResolvedValue(new Response(body));
  vi.stubGlobal('fetch', fetch);
  const done = vi.fn(), error = vi.fn(), text = vi.fn(), model = vi.fn(), followUps = vi.fn();
  const options = {
    message: '', attachmentIds: ['doc'], onStart: model, onError: error, onDone: done,
    onText: (value: string) => { text(value); if (stopOnText) stop(); },
  };
  const stop = capability ? streamCapabilityChat('one', options) : streamDirectChat({
    ...options, readingSkill: { kind: 'market', id: 'monthly-report' }, onFollowUps: followUps,
  });
  return { done, error, text, model, followUps, request: JSON.parse(fetch.mock.calls[0][1].body) };
}

for (const capability of [true, false]) {
  describe(capability ? '基础能力' : '直接对话', () => {
    it('joins split CRLF pairs, handles attachments without text and accepts only one terminal event', async () => {
      const r = connect([
        'event: start\r', '\ndata: {"model":"test"}\r\n\r', '\nevent: text\r',
        '\ndata: {"content":"答案"}\r\n\r\nevent: done\r\ndata: {"totalTokens":3,"followUps":["依据呢？"]}\r\n\r\n',
        'event: error\ndata: {"message":"late"}\n\n',
      ], capability);
      await vi.waitFor(() => expect(r.done).toHaveBeenCalledOnce());
      expect(r.text).toHaveBeenCalledWith('答案');
      expect(r.model).toHaveBeenCalledWith(expect.objectContaining({ model: 'test' }));
      expect(r.error).not.toHaveBeenCalled();
      expect(r.request).toMatchObject({ attachmentIds: ['doc'], message: '' });
      if (!capability) {
        expect(r.request.readingSkill).toEqual({ kind: 'market', id: 'monthly-report' });
        expect(r.followUps).toHaveBeenCalledWith(['依据呢？']);
        expect(r.done).toHaveBeenCalledWith(expect.objectContaining({ totalTokens: 3 }));
      }
    });

    it('keeps a partial answer without promoting it to a completed result on disconnect', async () => {
      const r = connect(['event: text\ndata: {"content":"上半段"}\n\n'], capability);
      await vi.waitFor(() => expect(r.error).toHaveBeenCalledOnce());
      expect(r.text).toHaveBeenCalledWith('上半段');
      expect(r.done).not.toHaveBeenCalled();
    });

    it('does not deliver a buffered second event or report completion after stop', async () => {
      const r = connect(['event: text\ndata: {"content":"第一句"}\n\nevent: text\ndata: {"content":"迟到"}\n\nevent: done\ndata: {}\n\n'], capability, true);
      await vi.waitFor(() => expect(r.text).toHaveBeenCalled());
      expect(r.text).toHaveBeenCalledOnce();
      expect(r.done).not.toHaveBeenCalled();
      expect(r.error).not.toHaveBeenCalled();
    });
  });
}
