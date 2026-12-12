import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { watchStreamDeadline } from '../../web/src/lib/streamDeadline.js';

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', { setTimeout, clearTimeout });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('expires a silent stream once even if a frame arrives after close', () => {
  const expired = vi.fn();
  const deadline = watchStreamDeadline(expired);
  vi.advanceTimersByTime(7999);
  expect(expired).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  deadline.statusFrame();
  vi.advanceTimersByTime(120000);
  expect(expired).toHaveBeenCalledTimes(1);
});

it('allows two missed 25s status heartbeats and re-arms on each valid frame', () => {
  const expired = vi.fn();
  const deadline = watchStreamDeadline(expired);
  vi.advanceTimersByTime(5000);
  deadline.statusFrame();
  vi.advanceTimersByTime(51000);
  deadline.statusFrame();
  vi.advanceTimersByTime(59999);
  expect(expired).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(expired).toHaveBeenCalledTimes(1);
});

it('does not expect heartbeat events after a branch snapshot or unmount', () => {
  const expired = vi.fn();
  const deadline = watchStreamDeadline(expired);
  deadline.stop();
  deadline.statusFrame();
  vi.advanceTimersByTime(120000);
  expect(expired).not.toHaveBeenCalled();
});
