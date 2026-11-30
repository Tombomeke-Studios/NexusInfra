// Schedules without cron (#111 follow-up). The form used to ask for a raw cron
// line in UTC — `0 4 * * *` — which nobody should have to read, in a time zone
// that is an hour or two off the user's own and moves with daylight saving.
//
// The picker builds the cron from plain choices, the server reads it in the
// user's own time zone, and existing schedules are described back in words.
// Raw cron stays available as "Custom" for anything the picker cannot say.
// Pure, so every sentence is tested.

export type Frequency = 'hourly' | 'daily' | 'weekly' | 'custom';

export interface ScheduleSpec {
  frequency: Frequency;
  /** "HH:MM", for daily and weekly. */
  time: string;
  /** For hourly: every N hours. */
  everyHours: number;
  /** For hourly: at this minute past the hour. */
  minute: number;
  /** For weekly: 0 = Sunday … 6 = Saturday. */
  days: number[];
  /** For custom. */
  cron: string;
}

export const EVERY_HOURS = [1, 2, 3, 4, 6, 8, 12] as const;
export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
/** Monday first, the way a week reads in most of the world. */
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];

export const DEFAULT_SPEC: ScheduleSpec = { frequency: 'daily', time: '04:00', everyHours: 6, minute: 0, days: [1], cron: '0 4 * * *' };

function parseTime(time: string): { hour: number; minute: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  return hour <= 23 && minute <= 59 ? { hour, minute } : null;
}

/** The cron line for a spec, or null when it is not complete (no day picked, no time). */
export function specToCron(spec: ScheduleSpec): string | null {
  switch (spec.frequency) {
    case 'hourly': {
      if (!EVERY_HOURS.includes(spec.everyHours as (typeof EVERY_HOURS)[number])) return null;
      if (!Number.isInteger(spec.minute) || spec.minute < 0 || spec.minute > 59) return null;
      return `${spec.minute} ${spec.everyHours === 1 ? '*' : `*/${spec.everyHours}`} * * *`;
    }
    case 'daily': {
      const t = parseTime(spec.time);
      return t ? `${t.minute} ${t.hour} * * *` : null;
    }
    case 'weekly': {
      const t = parseTime(spec.time);
      if (!t || spec.days.length === 0) return null;
      const days = [...new Set(spec.days)].sort((a, b) => a - b).join(',');
      return `${t.minute} ${t.hour} * * ${days}`;
    }
    case 'custom':
      return spec.cron.trim().split(/\s+/).length === 5 ? spec.cron.trim() : null;
  }
}

const pad = (n: number) => String(n).padStart(2, '0');

function listDays(days: number[]): string {
  const sorted = WEEK_ORDER.filter((d) => days.includes(d));
  const set = sorted.join(',');
  if (set === '1,2,3,4,5') return 'every weekday';
  if (set === '6,0') return 'every weekend day';
  if (sorted.length === 7) return 'every day';
  const names = sorted.map((d) => DAY_NAMES[d]);
  return `every ${names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`}`;
}

/**
 * A cron line in words — "Every day at 04:00" — for the patterns the picker
 * makes; anything else comes back as null, and is shown as the cron itself.
 */
export function describeCron(cron: string): string | null {
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return null;
  const [min, hour, dom, month, dow] = f;
  if (dom !== '*' || month !== '*' || !/^\d{1,2}$/.test(min)) return null;
  const minute = Number(min);
  if (minute > 59) return null;

  if (hour === '*' && dow === '*') return minute === 0 ? 'Every hour, on the hour' : `Every hour at ${pad(minute)} past`;
  const step = /^\*\/(\d+)$/.exec(hour);
  if (step && dow === '*') return `Every ${step[1]} hours, at ${pad(minute)} past`;
  if (!/^\d{1,2}$/.test(hour) || Number(hour) > 23) return null;
  const at = `${pad(Number(hour))}:${pad(minute)}`;
  if (dow === '*') return `Every day at ${at}`;
  if (!/^[0-7](,[0-7])*$/.test(dow)) return null;
  const days = [...new Set(dow.split(',').map((d) => Number(d) % 7))];
  const said = listDays(days);
  return `${said[0].toUpperCase()}${said.slice(1)} at ${at}`;
}

/** Read a cron the picker made back into a spec, so editing opens on the same choices; else custom. */
export function cronToSpec(cron: string): ScheduleSpec {
  const f = cron.trim().split(/\s+/);
  const custom = { ...DEFAULT_SPEC, frequency: 'custom' as const, cron };
  if (f.length !== 5 || !describeCron(cron)) return custom;
  const [min, hour, , , dow] = f;
  const minute = Number(min);
  if (hour === '*' || hour.startsWith('*/')) {
    const every = hour === '*' ? 1 : Number(hour.slice(2));
    return EVERY_HOURS.includes(every as (typeof EVERY_HOURS)[number]) ? { ...DEFAULT_SPEC, frequency: 'hourly', everyHours: every, minute, cron } : custom;
  }
  const time = `${pad(Number(hour))}:${pad(minute)}`;
  if (dow === '*') return { ...DEFAULT_SPEC, frequency: 'daily', time, cron };
  return { ...DEFAULT_SPEC, frequency: 'weekly', time, days: [...new Set(dow.split(',').map((d) => Number(d) % 7))], cron };
}

/** The browser's own time zone — where "04:00" means what the user expects. */
export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** Every zone the browser knows, for the picker; just the given one where the list is unavailable. */
export function timeZones(current: string): string[] {
  // ES2022's Intl.supportedValuesOf; this project's lib target predates it, and an old browser may lack it.
  const intl = Intl as typeof Intl & { supportedValuesOf?: (key: 'timeZone') => string[] };
  const list = typeof intl.supportedValuesOf === 'function' ? intl.supportedValuesOf('timeZone') : [];
  return list.includes(current) ? list : [current, ...list];
}
