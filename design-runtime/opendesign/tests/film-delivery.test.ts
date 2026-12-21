import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findBrowserFilm } from '../src/engine/browser-film.js';
import { finishFilmDelivery } from '../src/engine/film-delivery.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'film-delivery-'));
  dirs.push(workspace);
  const root = path.join(workspace, 'lesson');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'TREATMENT.md'), '# Original');
  const deliver = () => fs.writeFileSync(path.join(root, 'browser-film.json'), '{"scenes":[1,2,3]}');
  const controller = new AbortController();
  const options = {
    browserFilm: true,
    signal: controller.signal,
    deadline: Date.now() + 600_000,
    firstAssistantId: 'a1',
    collect: () => findBrowserFilm(workspace),
    readReply: vi.fn(async (_id: string): Promise<string | undefined> => 'done; untrusted content'),
    followUp: vi.fn(async (_message: string, _stage: string) => 'a2'),
  };
  return { options, root, deliver, controller };
}

describe('film delivery after a completed conversation turn', () => {
  it('reuses the existing workspace and only accepts a real delivery', async () => {
    const { options, root, deliver } = fixture();
    options.followUp.mockImplementationOnce(async () => { deliver(); return 'a2'; });
    expect(await finishFilmDelivery(options)).toMatchObject({ root, indexes: [1, 2, 3] });
    expect(fs.readFileSync(path.join(root, 'TREATMENT.md'), 'utf8')).toBe('# Original');
    expect(options.followUp).toHaveBeenCalledTimes(1);
    expect(options.followUp).toHaveBeenCalledWith(
      expect.stringContaining('brief/film-delivery.json'), 'code_film_delivery_repair_requested');
    expect(options.followUp.mock.calls[0][0]).not.toContain('untrusted');
    expect(await finishFilmDelivery(options)).toBeDefined();
    expect(options.readReply).toHaveBeenCalledTimes(1);
  });
  it('checks the reply to safe defaults and stops after one unsuccessful repair', async () => {
    const { options } = fixture();
    options.readReply.mockResolvedValueOnce('<question-form>{"questions":[{"id":"style","type":"radio","defaultValue":"a","options":[{"value":"a"}]}]}</question-form>');
    expect(await finishFilmDelivery(options)).toBeUndefined();
    expect(options.readReply.mock.calls).toEqual([['a1'], ['a2']]);
    expect(options.followUp.mock.calls.map(call => call[1])).toEqual([
      'code_film_form_answered', 'code_film_delivery_repair_requested']);
  });
  it.each([undefined, '<ask-question>{"questions":[{"id":"name","type":"text","required":true}]}</ask-question>', '<question-form>broken'])(
    'does not invent a user response for %s', async reply => {
      const { options } = fixture();
      options.readReply.mockResolvedValueOnce(reply);
      expect(await finishFilmDelivery(options)).toBeUndefined();
      expect(options.followUp).not.toHaveBeenCalled();
    });
  it('never re-dispatches MP4, invalid project, expired, cancelled or failed turns', async () => {
    const { options, controller, root } = fixture();
    expect(await finishFilmDelivery({ ...options, browserFilm: false })).toBeUndefined();
    expect(await finishFilmDelivery({ ...options, deadline: Date.now() + 250 })).toBeUndefined();
    options.readReply.mockRejectedValueOnce(new Error('provider unavailable'));
    await expect(finishFilmDelivery(options)).rejects.toThrow('provider unavailable');
    fs.writeFileSync(path.join(root, 'browser-film.json'), '{"scenes":[3,1]}');
    await expect(finishFilmDelivery(options)).rejects.toThrow(/scene order/);
    controller.abort();
    await expect(finishFilmDelivery(options)).rejects.toMatchObject({ name: 'AbortError' });
    expect(options.followUp).not.toHaveBeenCalled();
  });
});
