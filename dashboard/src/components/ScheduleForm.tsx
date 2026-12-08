import { useMemo, useState } from 'react';
import type { ScheduleAction } from '../api';
import {
  DAY_NAMES,
  DEFAULT_SPEC,
  describeCron,
  EVERY_HOURS,
  localTimeZone,
  specToCron,
  timeZones,
  WEEK_ORDER,
  type Frequency,
  type ScheduleSpec,
} from '../schedulePicker';

// Making a schedule from plain choices (schedulePicker.ts) instead of a raw cron
// line in UTC. Times are in the browser's own time zone unless changed; the
// server reads the cron in that zone, so 04:00 stays 04:00 across DST.

const FREQUENCIES: { value: Frequency; label: string }[] = [
  { value: 'daily', label: 'Daily' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'hourly', label: 'Every few hours' },
  { value: 'custom', label: 'Custom (cron)' },
];

/** A server's actions; a group passes its own (start, stop, restart, back up). */
export const SERVER_SCHEDULE_ACTIONS: { value: ScheduleAction; label: string }[] = [
  { value: 'backup', label: 'Back up' },
  { value: 'restart', label: 'Restart' },
  { value: 'update', label: 'Update' },
];

export interface NewSchedule<A extends string = ScheduleAction> {
  name: string;
  cron: string;
  timezone: string;
  action: A;
}

export function ScheduleForm<A extends string = ScheduleAction>({
  busy,
  onCreate,
  actions = SERVER_SCHEDULE_ACTIONS as unknown as { value: A; label: string }[],
}: {
  busy: boolean;
  onCreate: (s: NewSchedule<A>) => Promise<boolean>;
  /** The actions offered, the first chosen at the start; a server's by default. */
  actions?: { value: A; label: string }[];
}) {
  const [name, setName] = useState('');
  const [action, setAction] = useState<A>(actions[0].value);
  const [spec, setSpec] = useState<ScheduleSpec>(DEFAULT_SPEC);
  const [timezone, setTimezone] = useState(localTimeZone);
  const zones = useMemo(() => timeZones(timezone), [timezone]);

  const cron = specToCron(spec);
  const said = cron ? describeCron(cron) : null;
  const preview = !cron
    ? spec.frequency === 'weekly' && spec.days.length === 0
      ? 'Pick at least one day.'
      : 'Not complete yet.'
    : `${said ?? `On cron “${cron}”`} (${timezone.replace(/_/g, ' ')})`;
  const update = (patch: Partial<ScheduleSpec>) => setSpec((s) => ({ ...s, ...patch }));
  const toggleDay = (d: number) => update({ days: spec.days.includes(d) ? spec.days.filter((x) => x !== d) : [...spec.days, d] });

  const submit = async () => {
    if (!cron || !name.trim()) return;
    if (await onCreate({ name: name.trim(), cron, timezone, action })) setName('');
  };

  return (
    <div className="card schedule-form">
      <div className="schedule-form__row">
        <label className="schedule-form__name">
          <span className="field__label">Name</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Nightly backup" />
        </label>
        <div role="group" aria-label="Action">
          <span className="field__label">Action</span>
          <div className="schedule-form__opts">
            {actions.map((a) => (
              <button key={a.value} type="button" data-ripple aria-pressed={action === a.value} onClick={() => setAction(a.value)} className={`opt${action === a.value ? ' is-active' : ''}`}>
                {a.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="schedule-form__row">
        <div role="group" aria-label="Repeat">
          <span className="field__label">Repeat</span>
          <div className="schedule-form__opts">
            {FREQUENCIES.map((f) => (
              <button key={f.value} type="button" data-ripple aria-pressed={spec.frequency === f.value} onClick={() => update({ frequency: f.value })} className={`opt${spec.frequency === f.value ? ' is-active' : ''}`}>
                {f.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="schedule-form__row">
        {(spec.frequency === 'daily' || spec.frequency === 'weekly') && (
          <label>
            <span className="field__label">At</span>
            <input className="input" type="time" value={spec.time} onChange={(e) => update({ time: e.target.value })} />
          </label>
        )}
        {spec.frequency === 'weekly' && (
          <div role="group" aria-label="Days">
            <span className="field__label">On</span>
            <div className="schedule-form__opts">
              {WEEK_ORDER.map((d) => (
                <button key={d} type="button" aria-pressed={spec.days.includes(d)} aria-label={DAY_NAMES[d]} onClick={() => toggleDay(d)} className={`opt opt--day${spec.days.includes(d) ? ' is-active' : ''}`}>
                  {DAY_NAMES[d].slice(0, 2)}
                </button>
              ))}
            </div>
          </div>
        )}
        {spec.frequency === 'hourly' && (
          <>
            <label>
              <span className="field__label">Every</span>
              <select className="select" value={spec.everyHours} onChange={(e) => update({ everyHours: Number(e.target.value) })}>
                {EVERY_HOURS.map((h) => (
                  <option key={h} value={h}>{h === 1 ? '1 hour' : `${h} hours`}</option>
                ))}
              </select>
            </label>
            <label>
              <span className="field__label">Minutes past the hour</span>
              <input className="input" type="number" min={0} max={59} value={spec.minute} onChange={(e) => update({ minute: Number(e.target.value) })} />
            </label>
          </>
        )}
        {spec.frequency === 'custom' && (
          <label className="schedule-form__name">
            <span className="field__label">Cron (minute hour day month weekday)</span>
            <input className="input mono" value={spec.cron} onChange={(e) => update({ cron: e.target.value })} placeholder="0 4 * * *" />
          </label>
        )}
        <label>
          <span className="field__label">Time zone</span>
          <select className="select" value={timezone} onChange={(e) => setTimezone(e.target.value)}>
            {zones.map((z) => (
              <option key={z} value={z}>{z.replace(/_/g, ' ')}</option>
            ))}
          </select>
        </label>
      </div>

      <div className="schedule-form__footer">
        <p className="subtle" aria-live="polite">{preview}</p>
        <button className="btn btn--primary btn--sm" data-ripple data-burst="primary" onClick={() => void submit()} disabled={busy || !cron || !name.trim()}>
          New schedule
        </button>
      </div>
    </div>
  );
}
