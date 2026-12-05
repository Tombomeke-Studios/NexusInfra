import { describe, it, expect } from 'vitest';
import { parseStopTimeout, STOP_TIMEOUT_MAX_SEC } from './stopTimeout.js';

describe('parseStopTimeout', () => {
  it('takes whole seconds from 1 to the maximum, as a number or text', () => {
    expect(parseStopTimeout(130)).toBe(130);
    expect(parseStopTimeout(' 30 ')).toBe(30);
    expect(parseStopTimeout(1)).toBe(1);
    expect(parseStopTimeout(STOP_TIMEOUT_MAX_SEC)).toBe(STOP_TIMEOUT_MAX_SEC);
  });

  it('reads null or empty as Docker\'s default', () => {
    expect(parseStopTimeout(null)).toBeNull();
    expect(parseStopTimeout('')).toBeNull();
  });

  it('refuses anything else', () => {
    for (const v of [0, -5, 1.5, STOP_TIMEOUT_MAX_SEC + 1, 'abc', true, {}, undefined, Number.NaN]) {
      expect(parseStopTimeout(v), String(v)).toBeUndefined();
    }
  });
});
