import type { GroupMember, StartAfterEntry } from '../api';
import { describeStartAfter } from '../groupView';

// When a group member starts, as dropdowns (Liam, 2026-12-08): "Right away",
// "After db starts", "After db is healthy" (only for a server with a
// healthcheck). One dropdown; "+ and after…" adds another while the group has
// other servers left to wait for, and × drops it again.

const RIGHT_AWAY = '';

function optionValue(e: StartAfterEntry): string {
  return `${e.service}|${e.condition}`;
}

function entryOf(value: string): StartAfterEntry | null {
  if (value === RIGHT_AWAY) return null;
  const [service, condition] = value.split('|');
  return { service, condition: condition === 'healthy' ? 'healthy' : 'started' };
}

export function StartAfterPicker({
  members,
  self,
  value,
  onChange,
}: {
  /** The group's servers. */
  members: Pick<GroupMember, 'serviceName' | 'hasHealthcheck'>[];
  /** This server's own hostname, left out of the choices (none for a new server). */
  self?: string | null;
  value: StartAfterEntry[];
  onChange: (entries: StartAfterEntry[]) => void;
}) {
  const others = members.filter((m): m is typeof m & { serviceName: string } => Boolean(m.serviceName) && m.serviceName !== self);
  const rows = value.length ? value : [null];
  const set = (i: number, entry: StartAfterEntry | null) => {
    const next = rows.map((r, j) => (j === i ? entry : r)).filter((r): r is StartAfterEntry => r !== null);
    onChange(next);
  };
  const free = others.filter((m) => !value.some((e) => e.service === m.serviceName));
  return (
    <span className="start-after" role="group" aria-label="Starts">
      {rows.map((row, i) => {
        // A dropdown offers the servers no other dropdown has taken.
        const offered = others.filter((m) => m.serviceName === row?.service || !value.some((e) => e.service === m.serviceName));
        return (
          <span key={i} className="start-after__row">
            <select
              className="select"
              aria-label={i === 0 ? 'Starts' : `Also after (${i + 1})`}
              value={row ? optionValue(row) : RIGHT_AWAY}
              onChange={(e) => set(i, entryOf(e.target.value))}
            >
              {i === 0 && <option value={RIGHT_AWAY}>Right away</option>}
              {offered.map((m) => (
                <optgroup key={m.serviceName} label={m.serviceName}>
                  <option value={`${m.serviceName}|started`}>After {m.serviceName} starts</option>
                  {m.hasHealthcheck && <option value={`${m.serviceName}|healthy`}>After {m.serviceName} is healthy</option>}
                </optgroup>
              ))}
            </select>
            {i > 0 && (
              <button type="button" className="btn btn--ghost btn--sm" aria-label={`Drop ${describeStartAfter([row as StartAfterEntry])}`} onClick={() => set(i, null)}>
                ×
              </button>
            )}
          </span>
        );
      })}
      {value.length > 0 && free.length > 0 && (
        <button
          type="button"
          className="link-button"
          onClick={() => onChange([...value, { service: free[0].serviceName, condition: 'started' }])}
        >
          + and after…
        </button>
      )}
    </span>
  );
}
