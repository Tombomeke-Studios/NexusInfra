import { describe, it, expect } from 'vitest';
import { cronToSpec, DEFAULT_SPEC, describeCron, specToCron, type ScheduleSpec } from './schedulePicker';

const spec = (s: Partial<ScheduleSpec>): ScheduleSpec => ({ ...DEFAULT_SPEC, ...s });

describe('specToCron', () => {
  it('builds daily, weekly and every-N-hours lines', () => {
    expect(specToCron(spec({ frequency: 'daily', time: '04:00' }))).toBe('0 4 * * *');
    expect(specToCron(spec({ frequency: 'daily', time: '23:45' }))).toBe('45 23 * * *');
    expect(specToCron(spec({ frequency: 'weekly', time: '03:30', days: [6, 0] }))).toBe('30 3 * * 0,6');
    expect(specToCron(spec({ frequency: 'hourly', everyHours: 6, minute: 15 }))).toBe('15 */6 * * *');
    expect(specToCron(spec({ frequency: 'hourly', everyHours: 1, minute: 0 }))).toBe('0 * * * *');
  });

  it('is incomplete without a day, a valid time, or five cron fields', () => {
    expect(specToCron(spec({ frequency: 'weekly', days: [] }))).toBeNull();
    expect(specToCron(spec({ frequency: 'daily', time: '25:00' }))).toBeNull();
    expect(specToCron(spec({ frequency: 'daily', time: '' }))).toBeNull();
    expect(specToCron(spec({ frequency: 'hourly', everyHours: 5 }))).toBeNull();
    expect(specToCron(spec({ frequency: 'custom', cron: '0 4 * *' }))).toBeNull();
    expect(specToCron(spec({ frequency: 'custom', cron: ' 0 4 1 * * ' }))).toBe('0 4 1 * *');
  });
});

describe('describeCron', () => {
  it('says the picker’s patterns in words', () => {
    expect(describeCron('0 4 * * *')).toBe('Every day at 04:00');
    expect(describeCron('30 3 * * 0,6')).toBe('Every weekend day at 03:30');
    expect(describeCron('0 9 * * 1,2,3,4,5')).toBe('Every weekday at 09:00');
    expect(describeCron('0 9 * * 1')).toBe('Every Monday at 09:00');
    expect(describeCron('0 9 * * 1,3,5')).toBe('Every Monday, Wednesday and Friday at 09:00');
    expect(describeCron('0 9 * * 7')).toBe('Every Sunday at 09:00');
    expect(describeCron('15 */6 * * *')).toBe('Every 6 hours, at 15 past');
    expect(describeCron('0 * * * *')).toBe('Every hour, on the hour');
  });

  it('gives up on anything else, which is then shown as cron', () => {
    expect(describeCron('0 4 1 * *')).toBeNull();
    expect(describeCron('*/5 * * * *')).toBeNull();
    expect(describeCron('0 1-5 * * *')).toBeNull();
    expect(describeCron('nonsense')).toBeNull();
  });
});

describe('cronToSpec', () => {
  it('opens a picker-made line on the same choices', () => {
    expect(cronToSpec('30 3 * * 0,6')).toMatchObject({ frequency: 'weekly', time: '03:30', days: [0, 6] });
    expect(cronToSpec('0 4 * * *')).toMatchObject({ frequency: 'daily', time: '04:00' });
    expect(cronToSpec('15 */6 * * *')).toMatchObject({ frequency: 'hourly', everyHours: 6, minute: 15 });
  });

  it('falls back to custom for anything the picker cannot say', () => {
    expect(cronToSpec('0 4 1 * *')).toMatchObject({ frequency: 'custom', cron: '0 4 1 * *' });
    expect(cronToSpec('0 */5 * * *')).toMatchObject({ frequency: 'custom' });
  });

  it('round-trips through specToCron', () => {
    for (const cron of ['0 4 * * *', '30 3 * * 0,6', '15 */6 * * *', '0 * * * *', '0 9 * * 1,2,3,4,5']) {
      expect(specToCron(cronToSpec(cron))).toBe(cron);
    }
  });
});
