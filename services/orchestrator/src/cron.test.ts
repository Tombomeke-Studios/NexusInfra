import { describe, it, expect } from 'vitest';
import { cronMatches, isValidCron, isValidTimeZone, wallClock } from './cron.js';

// A fixed UTC instant: 2026-07-24 (Friday) 04:00.
const at = (iso: string) => new Date(iso);

describe('cronMatches', () => {
  it('matches an exact minute/hour ("0 4 * * *")', () => {
    expect(cronMatches('0 4 * * *', at('2026-07-24T04:00:00Z'))).toBe(true);
    expect(cronMatches('0 4 * * *', at('2026-07-24T04:01:00Z'))).toBe(false);
    expect(cronMatches('0 4 * * *', at('2026-07-24T05:00:00Z'))).toBe(false);
  });

  it('supports step values ("*/15")', () => {
    expect(cronMatches('*/15 * * * *', at('2026-07-24T04:30:00Z'))).toBe(true);
    expect(cronMatches('*/15 * * * *', at('2026-07-24T04:20:00Z'))).toBe(false);
  });

  it('supports ranges and lists', () => {
    expect(cronMatches('0 9-17 * * *', at('2026-07-24T12:00:00Z'))).toBe(true);
    expect(cronMatches('0 9-17 * * *', at('2026-07-24T18:00:00Z'))).toBe(false);
    expect(cronMatches('0 0 1,15 * *', at('2026-07-15T00:00:00Z'))).toBe(true);
  });

  it('matches day-of-week (Monday = 1), treating 0 and 7 as Sunday', () => {
    // 2026-07-24 is a Friday (dow 5); 2026-07-27 is a Monday.
    expect(cronMatches('0 6 * * 1', at('2026-07-27T06:00:00Z'))).toBe(true);
    expect(cronMatches('0 6 * * 1', at('2026-07-24T06:00:00Z'))).toBe(false);
    expect(cronMatches('0 0 * * 7', at('2026-07-26T00:00:00Z'))).toBe(true); // Sunday via 7
    expect(cronMatches('0 0 * * 0', at('2026-07-26T00:00:00Z'))).toBe(true); // Sunday via 0
  });

  it('rejects malformed expressions', () => {
    expect(cronMatches('0 4 * *', at('2026-07-24T04:00:00Z'))).toBe(false); // 4 fields
  });
});

describe('isValidCron', () => {
  it('accepts well-formed 5-field expressions', () => {
    expect(isValidCron('0 4 * * *')).toBe(true);
    expect(isValidCron('*/5 0-12 1,15 * 1-5')).toBe(true);
  });
  it('rejects the wrong field count', () => {
    expect(isValidCron('0 4 * *')).toBe(false);
    expect(isValidCron('')).toBe(false);
  });
});

describe('time zones', () => {
  it('reads the wall clock of the zone', () => {
    expect(wallClock(new Date('2026-07-24T22:30:00Z'), 'Europe/Brussels')).toEqual({ minute: 30, hour: 0, day: 25, month: 7, weekday: 6 });
    expect(wallClock(new Date('2026-07-24T22:30:00Z'))).toEqual({ minute: 30, hour: 22, day: 24, month: 7, weekday: 5 });
  });

  it('matches day-of-week on the local date, not the UTC one', () => {
    // 23:30 UTC on Sunday is 01:30 Monday in Brussels (summer).
    expect(cronMatches('30 1 * * 1', new Date('2026-07-26T23:30:00Z'), 'Europe/Brussels')).toBe(true);
    expect(cronMatches('30 1 * * 1', new Date('2026-07-26T23:30:00Z'))).toBe(false);
  });

  it('accepts IANA zones and refuses anything else', () => {
    expect(isValidTimeZone('Europe/Brussels')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
    expect(isValidTimeZone(42)).toBe(false);
  });
});
