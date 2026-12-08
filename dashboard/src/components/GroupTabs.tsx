import { useEffect, useRef, useState } from 'react';
import { streamLogs, streamStats, type GroupMember, type ServerGroup } from '../api';
import { chipColor, inStartOrder, LIVE_STATS_CAP, LOG_LINES_KEPT, sumLiveStats, type LiveSample } from '../groupView';
import { cpuCard, memoryCard, networkCard, type StatCard } from '../statsView';
import { GroupHistoryCard } from './HistoryChart';
import { InfoHint } from './InfoHint';

// The group page's extra tabs (GroupDetail.tsx): the whole group's stats,
// logs, backups, schedules and shared variables. Each reuses what a server's
// own tab does, over every member; what may be done comes from `allowed`.

const running = (m: GroupMember) => m.status === 'running';

// ── Stats ───────────────────────────────────────────────────────────────────

/**
 * Live figures: every running member's own stats stream (at most
 * LIVE_STATS_CAP), added up, then one line per server. Stored history below.
 */
export function GroupStatsTab({ group }: { group: ServerGroup }) {
  const watched = inStartOrder(group.members).filter(running).slice(0, LIVE_STATS_CAP);
  const ids = watched.map((m) => m.id).join(',');
  const [live, setLive] = useState<Record<string, LiveSample>>({});

  useEffect(() => {
    setLive({});
    if (!ids) return;
    const ctrl = new AbortController();
    for (const id of ids.split(',')) {
      // Network counters are cumulative — a rate from consecutive samples, as a server's page.
      let prev: { totalKb: number; t: number } | null = null;
      streamStats(
        id,
        (sample) => {
          const now = Date.now();
          const totalKb = sample.rxKb + sample.txKb;
          const netKb = prev && now > prev.t ? Math.max(0, Math.round(((totalKb - prev.totalKb) / (now - prev.t)) * 1000)) : 0;
          prev = { totalKb, t: now };
          setLive((l) => ({ ...l, [id]: { sample, netKb } }));
        },
        ctrl.signal
      )
        .catch(() => undefined)
        // A stream that ended sends nothing more: its last figures must not stay as if live.
        .finally(() => {
          if (ctrl.signal.aborted) return;
          setLive((l) => {
            const next = { ...l };
            delete next[id];
            return next;
          });
        });
    }
    return () => ctrl.abort();
  }, [ids]);

  const total = sumLiveStats(Object.values(live));
  const runningCount = group.members.filter(running).length;
  return (
    <>
      <strong style={{ display: 'block', fontSize: '.92rem', marginBottom: 10 }}>
        Now
        <InfoHint text={`Every running server's live figures, added up. A limit counts only when every server has one.${runningCount > LIVE_STATS_CAP ? ` The first ${LIVE_STATS_CAP} running servers are shown.` : ''}`} label="Live stats help" />
      </strong>
      {watched.length === 0 ? (
        <p className="subtle" style={{ margin: '0 0 18px', fontSize: '.88rem' }}>No server in this group is running.</p>
      ) : (
        <>
          <div className="group-stats">
            <Stat label="CPU" card={total ? cpuCard(total.cpuPercent, undefined, total.cpuLimitCores) : null} />
            <Stat label="Memory" card={total ? memoryCard(total.memUsedMb, total.memLimitMb, total.memLimited) : null} />
            <Stat label="Network" card={total ? networkCard(total.netKb, total.rxKb, total.txKb) : null} />
          </div>
          <ul className="group-rows" aria-label="Per server">
            {watched.map((m) => {
              const s = live[m.id];
              return (
                <li key={m.id} className="group-row tnum">
                  <span className="mono group-row__main" style={{ fontWeight: 600, minWidth: '8ch' }}>{m.serviceName}</span>
                  {s ? (
                    <span className="subtle">
                      {cpuCard(s.sample.cpuPercent, s.sample.onlineCpus, s.sample.cpuLimitCores).value} · {memoryCard(s.sample.memUsedMb, s.sample.memLimitMb, s.sample.memLimited).value} ·{' '}
                      {networkCard(s.netKb, s.sample.rxKb, s.sample.txKb).value}
                    </span>
                  ) : (
                    <span className="subtle">waiting for figures…</span>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
      <GroupHistoryCard groupId={group.id} />
    </>
  );
}

function Stat({ label, card }: { label: string; card: StatCard | null }) {
  return (
    <div className="group-stat">
      <div className="group-stat__label">{label}</div>
      <div className="group-stat__value tnum">{card?.value ?? '—'}</div>
      {card?.note && <div className="group-stat__note tnum">{card.note}</div>}
    </div>
  );
}

// ── Logs ────────────────────────────────────────────────────────────────────

interface GroupLogLine {
  seq: number;
  member: string;
  text: string;
}

/**
 * The running members' own log streams (at most LIVE_STATS_CAP), merged as they
 * arrive, each line tagged with its server. A box per server shows or hides its
 * lines; the streams stay open, so turning one back on shows what came meanwhile.
 */
export function GroupLogsTab({ group }: { group: ServerGroup }) {
  const ordered = inStartOrder(group.members);
  const watched = ordered.filter(running).slice(0, LIVE_STATS_CAP);
  const ids = watched.map((m) => m.id).join(',');
  const [lines, setLines] = useState<GroupLogLine[]>([]);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const seq = useRef(0);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setLines([]);
    if (!ids) return;
    const ctrl = new AbortController();
    const add = (member: string, text: string) => setLines((ls) => [...ls, { seq: seq.current++, member, text }].slice(-LOG_LINES_KEPT));
    for (const id of ids.split(',')) {
      streamLogs(id, (text) => add(id, text), ctrl.signal)
        .then(() => !ctrl.signal.aborted && add(id, '— its log stream ended —'))
        .catch(() => !ctrl.signal.aborted && add(id, '— its log stream is unavailable —'));
    }
    return () => ctrl.abort();
  }, [ids]);

  const shown = lines.filter((l) => !hidden.has(l.member));
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [shown.length]);

  const colorOf = new Map(ordered.map((m, i) => [m.id, chipColor(i)]));
  const nameOf = new Map(ordered.map((m) => [m.id, m.serviceName ?? m.name]));
  const toggle = (id: string) =>
    setHidden((h) => {
      const next = new Set(h);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  if (!watched.length) return <p className="subtle" style={{ fontSize: '.88rem' }}>No server in this group is running, so there is no output to stream.</p>;
  return (
    <>
      <div role="group" aria-label="Servers shown" style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 14px', marginBottom: 8, fontSize: '.86rem' }}>
        {watched.map((m) => (
          <label key={m.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <input type="checkbox" checked={!hidden.has(m.id)} onChange={() => toggle(m.id)} />
            <span aria-hidden="true" style={{ width: 9, height: 9, borderRadius: 2, background: colorOf.get(m.id) }} />
            <span className="mono">{m.serviceName}</span>
          </label>
        ))}
      </div>
      <div ref={box} tabIndex={0} role="log" aria-label="Group output" aria-live="off" style={{ background: '#0a0e16', border: '1px solid var(--color-border)', borderRadius: 'var(--radius)', padding: '10px 12px', fontFamily: 'var(--font-mono)', fontSize: '.8rem', lineHeight: 1.6, height: 380, overflowY: 'auto' }}>
        {shown.map((l) => (
          <div key={l.seq} style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: '#c9d1d9' }}>
            <span style={{ color: colorOf.get(l.member) }}>{nameOf.get(l.member)}</span> {l.text}
          </div>
        ))}
      </div>
    </>
  );
}
