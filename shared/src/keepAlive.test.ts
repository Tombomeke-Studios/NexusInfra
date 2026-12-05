import { describe, it, expect, vi, afterEach } from 'vitest';
import { keepAlive, KEEP_ALIVE_MS, SSE_KEEP_ALIVE } from './keepAlive.js';

describe('keepAlive', () => {
  afterEach(() => vi.useRealTimers());

  it('beats on the interval, well inside Cloudflare’s 100 s idle limit, until stopped', () => {
    vi.useFakeTimers();
    const beat = vi.fn();
    const stop = keepAlive(beat);
    expect(KEEP_ALIVE_MS).toBeLessThan(100_000 / 2);
    vi.advanceTimersByTime(KEEP_ALIVE_MS * 3);
    expect(beat).toHaveBeenCalledTimes(3);
    stop();
    vi.advanceTimersByTime(KEEP_ALIVE_MS * 3);
    expect(beat).toHaveBeenCalledTimes(3);
  });

  it('keeps going when one beat throws', () => {
    vi.useFakeTimers();
    const beat = vi.fn(() => {
      throw new Error('socket closing');
    });
    const stop = keepAlive(beat, 10);
    vi.advanceTimersByTime(30);
    expect(beat).toHaveBeenCalledTimes(3);
    stop();
  });

  it('is an SSE comment, which readers skip', () => {
    expect(SSE_KEEP_ALIVE.startsWith(':')).toBe(true);
    expect(SSE_KEEP_ALIVE.endsWith('\n\n')).toBe(true);
  });
});
