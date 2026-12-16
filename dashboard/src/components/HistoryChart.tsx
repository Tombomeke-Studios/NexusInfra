import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { getGroupHistory, getNodeHistory, getServerHistory, type GroupHistory, type History, type NodeHistoryPoint, type ServerHistoryPoint } from '../api';
import { RANGE_OPTIONS, formatMb, formatRate, gridValues, nearest, niceMax, pathOf, percentOf, readoutLeft, segments, timeLabel, timeTicks, type HistoryRange, type SeriesPoint } from '../history';
import { Loading } from './Loading';

// Stored resource history (per-minute samples, 7 days): a range dropdown, then
// one or two line charts on a single axis each. Gaps are time nobody measured
// (node offline, server stopped) and stay gaps. Hover shows the values at a
// time; "Show as table" gives the same figures without the chart.

const W = 600;
const H = 140;

export interface ChartSeries {
  label: string;
  /** A CSS colour (a `--chart-series-*` token). */
  color: string;
  points: SeriesPoint[];
  /** The read-out for one value, e.g. "42% · 1.7 / 4 cores". */
  describe: (t: number) => string;
}

interface ChartProps {
  title: string;
  series: ChartSeries[];
  from: number;
  to: number;
  bucketMs: number;
  range: HistoryRange;
  yMax: number;
  axisLabel: (v: number) => string;
}

export function HistoryChart({ title, series, from, to, bucketMs, range, yMax, axisLabel }: ChartProps) {
  const [hover, setHover] = useState<number | null>(null);
  const plot = useRef<HTMLDivElement>(null);
  const readout = useRef<HTMLDivElement>(null);
  // Measured before paint, so the read-out never shows where it would overhang.
  const [readoutX, setReadoutX] = useState<number | null>(null);
  const times = [...new Set(series.flatMap((s) => s.points.filter((p) => p.v !== null).map((p) => p.t)))].sort((a, b) => a - b);
  const empty = times.length === 0;

  const onMove = (e: React.PointerEvent) => {
    const box = plot.current?.getBoundingClientRect();
    if (!box || box.width === 0) return;
    const t = from + ((e.clientX - box.left) / box.width) * (to - from);
    setHover(nearest(times, t));
  };

  const xOf = (t: number) => `${(((t - from) / (to - from)) * 100).toFixed(2)}%`;

  useLayoutEffect(() => {
    if (hover === null) return;
    const width = plot.current?.clientWidth ?? 0;
    setReadoutX(readoutLeft(((hover - from) / (to - from)) * width, readout.current?.offsetWidth ?? 0, width));
  }, [hover, from, to, series]);

  return (
    <figure style={{ margin: '0 0 18px' }}>
      <figcaption style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'baseline', marginBottom: 8, fontSize: '.84rem' }}>
        <strong>{title}</strong>
        {series.length > 1 &&
          series.map((s) => (
            <span key={s.label} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--color-text-muted)' }}>
              <span aria-hidden style={{ width: 14, height: 2, borderRadius: 1, background: s.color, display: 'inline-block' }} />
              {s.label}
            </span>
          ))}
      </figcaption>

      <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', columnGap: 8 }}>
        {/* Value axis: 0, 25, 50, 75 and 100 % of the top. */}
        <div aria-hidden style={{ position: 'relative', height: H, width: 60 }}>
          {gridValues(yMax).map((v) => (
            <span key={v} className="tnum subtle" style={{ position: 'absolute', right: 0, top: `${(1 - v / yMax) * 100}%`, transform: 'translateY(-50%)', fontSize: '.7rem', whiteSpace: 'nowrap' }}>
              {axisLabel(v)}
            </span>
          ))}
        </div>

        <div
          ref={plot}
          onPointerMove={empty ? undefined : onMove}
          // A tap on a phone sends no move first: read out where it landed.
          onPointerDown={empty ? undefined : onMove}
          onPointerLeave={() => setHover(null)}
          style={{ position: 'relative', height: H, touchAction: 'pan-y' }}
        >
          <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`${title}, ${RANGE_OPTIONS.find((r) => r.value === range)?.label.toLowerCase()}`} style={{ width: '100%', height: H, display: 'block', overflow: 'visible' }}>
            {gridValues(yMax).map((v) => (
              <line key={v} x1="0" x2={W} y1={(1 - v / yMax) * H} y2={(1 - v / yMax) * H} stroke="var(--color-border)" strokeWidth="1" strokeDasharray={v === 0 ? undefined : '3 4'} vectorEffect="non-scaling-stroke" />
            ))}
            {series.map((s) =>
              segments(s.points, from, to, bucketMs, yMax).map((run, i) =>
                run.length === 1 ? (
                  // A lone point has no line to sit on; a short tick keeps it visible.
                  <line key={`${s.label}-${i}`} x1={run[0].x * W - 2} x2={run[0].x * W + 2} y1={run[0].y * H} y2={run[0].y * H} stroke={s.color} strokeWidth="3" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
                ) : (
                  <path key={`${s.label}-${i}`} d={pathOf(run, W, H)} fill="none" stroke={s.color} strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
                )
              )
            )}
          </svg>

          {empty && (
            <div className="subtle" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', fontSize: '.84rem' }}>
              Nothing measured in this range yet.
            </div>
          )}

          {hover !== null && (
            <>
              <div aria-hidden style={{ position: 'absolute', top: 0, bottom: 0, left: xOf(hover), width: 1, background: 'var(--color-text-subtle)', pointerEvents: 'none' }} />
              <div
                ref={readout}
                role="status"
                className="card"
                style={{
                  position: 'absolute',
                  top: 4,
                  left: readoutX ?? 0,
                  visibility: readoutX === null ? 'hidden' : undefined,
                  // Never wider than the plot: on a phone a line wraps instead of overhanging the card.
                  maxWidth: '100%',
                  width: 'max-content',
                  padding: '6px 10px',
                  fontSize: '.76rem',
                  pointerEvents: 'none',
                  boxShadow: 'var(--shadow-md, 0 4px 12px rgba(0,0,0,.15))',
                }}
              >
                <div className="subtle">{timeLabel(hover, range)}</div>
                {series.map((s) => (
                  <div key={s.label} className="tnum" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span aria-hidden style={{ width: 8, height: 8, borderRadius: 4, background: s.color, display: 'inline-block' }} />
                    {s.label}: {s.describe(hover)}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        {/* Time axis. */}
        <div />
        <div aria-hidden style={{ position: 'relative', height: 18, marginTop: 4 }}>
          {timeTicks(from, to).map((t, i, all) => (
            <span
              key={t}
              // Five labels do not fit a phone: the two between the ends and the middle go.
              className={`tnum subtle${i === 1 || i === 3 ? ' wide-only' : ''}`}
              style={{ position: 'absolute', left: xOf(t), transform: i === 0 ? 'none' : i === all.length - 1 ? 'translateX(-100%)' : 'translateX(-50%)', fontSize: '.7rem', whiteSpace: 'nowrap' }}
            >
              {timeLabel(t, range)}
            </span>
          ))}
        </div>
      </div>
    </figure>
  );
}

function HistoryTable({ series, range }: { series: ChartSeries[]; range: HistoryRange }) {
  const times = [...new Set(series.flatMap((s) => s.points.filter((p) => p.v !== null).map((p) => p.t)))].sort((a, b) => b - a);
  if (times.length === 0) return null;
  return (
    <details style={{ marginTop: 4 }}>
      <summary className="subtle" style={{ cursor: 'pointer', fontSize: '.8rem' }}>Show as table</summary>
      <div style={{ overflowX: 'auto', maxHeight: 320, marginTop: 8, position: 'relative' }}>
        <table className="table" style={{ fontSize: '.8rem' }}>
          <thead>
            <tr>
              <th>Time</th>
              {series.map((s) => <th key={s.label}>{s.label}</th>)}
            </tr>
          </thead>
          <tbody>
            {times.map((t) => (
              <tr key={t}>
                <td className="tnum">{timeLabel(t, range)}</td>
                {series.map((s) => <td key={s.label} className="tnum">{s.describe(t)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

/** Loads a history for the chosen range and refreshes it once a minute — that is how often a point is added. */
function useHistory<P>(load: (range: HistoryRange) => Promise<History<P>>, range: HistoryRange) {
  const [data, setData] = useState<History<P> | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setData(null);
    const fetchIt = () =>
      load(range)
        .then((h) => {
          if (!live) return;
          // An answer without points (an older orchestrator, a proxy page) is an error, not an empty chart.
          if (!h || !Array.isArray(h.points)) throw new Error('The history could not be read');
          setData(h);
          setError(null);
        })
        .catch((e) => live && setError(e instanceof Error ? e.message : 'Could not load the history'));
    void fetchIt();
    const timer = setInterval(() => void fetchIt(), 60_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [load, range]);
  return { data, error };
}

function HistoryCard({ title, hint, range, onRange, error, loading, children }: { title: string; hint: string; range: HistoryRange; onRange: (r: HistoryRange) => void; error: string | null; loading: boolean; children: React.ReactNode }) {
  const selectId = useId();
  return (
    <div className="card" style={{ padding: '18px 20px', marginBottom: 24 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 14 }}>
        <div>
          <strong style={{ display: 'block', fontSize: '.92rem' }}>{title}</strong>
          <span className="subtle" style={{ fontSize: '.8rem' }}>{hint}</span>
        </div>
        <label htmlFor={selectId} className="sr-only">Range</label>
        <select id={selectId} className="input" value={range} onChange={(e) => onRange(e.target.value as HistoryRange)} style={{ width: 'auto', minHeight: 36 }}>
          {RANGE_OPTIONS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
        </select>
      </div>
      {error ? <p role="alert" className="alert alert--error" style={{ margin: 0 }}>{error}</p> : loading ? <Loading /> : children}
    </div>
  );
}

const pct = (v: number) => `${Math.round(v)}%`;
const at = (p: { at: string }) => Date.parse(p.at);
const bucketMsOf = (h: History<unknown>) => h.bucketMinutes * 60_000;

/** A node's CPU and memory, as shares of the machine — and its GPUs, when it has any. */
export function NodeHistoryCard({ nodeId }: { nodeId: string }) {
  const [range, setRange] = useState<HistoryRange>('1h');
  const load = useCallback((r: HistoryRange) => getNodeHistory(nodeId, r), [nodeId]);
  const { data, error } = useHistory(load, range);

  let body: React.ReactNode = null;
  if (data) {
    const byTime = new Map(data.points.map((p) => [at(p), p]));
    const series: ChartSeries[] = [
      {
        label: 'CPU',
        color: 'var(--chart-series-1)',
        points: data.points.map((p) => ({ t: at(p), v: p.cpuPercent })),
        describe: (t) => {
          const p = byTime.get(t);
          if (!p) return '—';
          return p.cpuCores ? `${pct(p.cpuPercent)} · ${((p.cpuPercent / 100) * p.cpuCores).toFixed(1)} / ${p.cpuCores} cores` : pct(p.cpuPercent);
        },
      },
      {
        label: 'Memory',
        color: 'var(--chart-series-2)',
        points: data.points.map((p: NodeHistoryPoint) => ({ t: at(p), v: percentOf(p.ramUsedMb, p.ramTotalMb) })),
        describe: (t) => {
          const p = byTime.get(t);
          if (!p) return '—';
          const share = percentOf(p.ramUsedMb, p.ramTotalMb);
          return `${share === null ? '' : `${pct(share)} · `}${formatMb(p.ramUsedMb)}${p.ramTotalMb ? ` / ${formatMb(p.ramTotalMb)}` : ''}`;
        },
      },
    ];
    // A GPU chart only for a node that reported one in this range.
    const gpu: ChartSeries[] = data.points.some((p) => p.gpuPercent != null || p.gpuMemUsedMb != null)
      ? [
          {
            label: 'GPU',
            color: 'var(--chart-series-1)',
            points: data.points.map((p) => ({ t: at(p), v: p.gpuPercent })),
            describe: (t) => {
              const p = byTime.get(t);
              // The title stays short for a phone; the read-out says what the figure covers.
              return p?.gpuPercent != null ? `${pct(p.gpuPercent)} (all cards)` : '—';
            },
          },
          {
            label: 'GPU memory',
            color: 'var(--chart-series-2)',
            points: data.points.map((p) => ({ t: at(p), v: p.gpuMemUsedMb == null ? null : percentOf(p.gpuMemUsedMb, p.gpuMemTotalMb) })),
            describe: (t) => {
              const p = byTime.get(t);
              if (p?.gpuMemUsedMb == null) return '—';
              const share = percentOf(p.gpuMemUsedMb, p.gpuMemTotalMb);
              return `${share === null ? '' : `${pct(share)} · `}${formatMb(p.gpuMemUsedMb)}${p.gpuMemTotalMb ? ` / ${formatMb(p.gpuMemTotalMb)}` : ''}`;
            },
          },
        ]
      : [];
    const props = { from: Date.parse(data.from), to: Date.parse(data.to), bucketMs: bucketMsOf(data), range, yMax: 100, axisLabel: pct };
    body = (
      <>
        <HistoryChart title="CPU and memory" series={series} {...props} />
        {gpu.length > 0 && <HistoryChart title="GPU" series={gpu} {...props} />}
        <HistoryTable series={[...series, ...gpu]} range={range} />
      </>
    );
  }

  return (
    <HistoryCard title="Resource history" hint="Share of the whole machine, averaged per minute. Kept for 7 days." range={range} onRange={setRange} error={error} loading={!data}>
      {body}
    </HistoryCard>
  );
}

/** A server's charts — CPU and memory against its limits, and network — for its points; a group's total and members use them too. */
function ServerCharts({ data, range, usageTitle, withTable = true }: { data: History<ServerHistoryPoint>; range: HistoryRange; usageTitle: string; withTable?: boolean }) {
  const byTime = new Map(data.points.map((p) => [at(p), p]));
  const get = (t: number): ServerHistoryPoint | undefined => byTime.get(t);
  const usage: ChartSeries[] = [
    {
      label: 'CPU',
      color: 'var(--chart-series-1)',
      // cpuPercent is per core; its share of what the server may use is over all its cores.
      points: data.points.map((p) => ({ t: at(p), v: percentOf(p.cpuPercent, p.cpuCores * 100) })),
      describe: (t) => {
        const p = get(t);
        if (!p) return '—';
        return `${pct(percentOf(p.cpuPercent, p.cpuCores * 100) ?? 0)} · ${(p.cpuPercent / 100).toFixed(2)} / ${p.cpuCores} cores`;
      },
    },
    {
      label: 'Memory',
      color: 'var(--chart-series-2)',
      points: data.points.map((p) => ({ t: at(p), v: percentOf(p.memUsedMb, p.memLimitMb) })),
      describe: (t) => {
        const p = get(t);
        return p ? `${pct(percentOf(p.memUsedMb, p.memLimitMb) ?? 0)} · ${formatMb(p.memUsedMb)} / ${formatMb(p.memLimitMb)}` : '—';
      },
    },
  ];
  const network: ChartSeries[] = [
    { label: 'In', color: 'var(--chart-series-1)', points: data.points.map((p) => ({ t: at(p), v: p.rxKbps })), describe: (t) => (get(t) ? formatRate(get(t)!.rxKbps) : '—') },
    { label: 'Out', color: 'var(--chart-series-2)', points: data.points.map((p) => ({ t: at(p), v: p.txKbps })), describe: (t) => (get(t) ? formatRate(get(t)!.txKbps) : '—') },
  ];
  const netMax = niceMax(data.points.flatMap((p) => [p.rxKbps, p.txKbps]));
  const props = { from: Date.parse(data.from), to: Date.parse(data.to), bucketMs: bucketMsOf(data), range };
  return (
    <>
      <HistoryChart title={usageTitle} series={usage} yMax={100} axisLabel={pct} {...props} />
      <HistoryChart title="Network" series={network} yMax={netMax} axisLabel={(v) => (v === 0 ? '0' : formatRate(v))} {...props} />
      {withTable && <HistoryTable series={[...usage, ...network]} range={range} />}
    </>
  );
}

/** A server's CPU and memory against its own limits, and its network traffic. */
export function ServerHistoryCard({ deploymentId }: { deploymentId: string }) {
  const [range, setRange] = useState<HistoryRange>('1h');
  const load = useCallback((r: HistoryRange) => getServerHistory(deploymentId, r), [deploymentId]);
  const { data, error } = useHistory(load, range);
  return (
    <HistoryCard title="Resource history" hint="Averaged per minute while the server runs. Kept for 7 days." range={range} onRange={setRange} error={error} loading={!data}>
      {data && <ServerCharts data={data} range={range} usageTitle="CPU and memory (of this server's limits)" />}
    </HistoryCard>
  );
}

/**
 * A group's history: its members added up, then each member folded to one line
 * that opens its own charts. Minutes in which no member ran stay gaps.
 */
export function GroupHistoryCard({ groupId }: { groupId: string }) {
  const [range, setRange] = useState<HistoryRange>('1h');
  const load = useCallback((r: HistoryRange) => getGroupHistory(groupId, r), [groupId]);
  const { data, error } = useHistory<ServerHistoryPoint>(load, range);
  const group = data as GroupHistory | null;
  return (
    <HistoryCard title="Resource history" hint="The whole group, added up per minute; each server below. Kept for 7 days." range={range} onRange={setRange} error={error} loading={!data}>
      {group && (
        <>
          <ServerCharts data={group} range={range} usageTitle="CPU and memory (of the servers' limits)" />
          {group.members.map((m) => (
            <details key={m.deploymentId} className="group-history__member">
              <summary>
                <span className="mono">{m.name}</span> <span className="subtle">· {m.points.length ? `${m.points.length} points` : 'nothing measured'}</span>
              </summary>
              <ServerCharts data={{ ...group, points: m.points }} range={range} usageTitle={`CPU and memory (of ${m.name}'s limits)`} withTable={false} />
            </details>
          ))}
        </>
      )}
    </HistoryCard>
  );
}
