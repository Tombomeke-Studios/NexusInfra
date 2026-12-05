// Resource history charts, the pure half: ranges, gaps, axis ticks and wording.
// The points come from `GET /nodes/:id/history` and `/deployments/:id/history`,
// one per bucket that had data; a bucket with no point (node offline, server
// stopped) is drawn as a gap, never bridged by a line.

export type HistoryRange = '1h' | '3h' | '24h' | '7d';

export const RANGE_OPTIONS: { value: HistoryRange; label: string }[] = [
  { value: '1h', label: 'Past hour' },
  { value: '3h', label: 'Past 3 hours' },
  { value: '24h', label: 'Past day' },
  { value: '7d', label: 'Past 7 days' },
];

/** One value of one series at one time; null = not measured. */
export interface SeriesPoint {
  t: number;
  v: number | null;
}

/** A position on the plot: x and y as fractions (0–1) of its width and height. */
export interface PlotPoint {
  x: number;
  y: number;
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

/**
 * The runs of a series to draw as separate lines. A run breaks wherever two
 * points are more than one bucket apart, or a value is missing — that is time
 * nobody measured, and a line across it would invent figures.
 */
export function segments(points: SeriesPoint[], from: number, to: number, bucketMs: number, yMax: number): PlotPoint[][] {
  const span = to - from;
  if (!(span > 0) || !(yMax > 0)) return [];
  const runs: PlotPoint[][] = [];
  let run: PlotPoint[] = [];
  let lastT: number | null = null;
  for (const p of [...points].sort((a, b) => a.t - b.t)) {
    if (p.v === null || !Number.isFinite(p.v)) {
      if (run.length) runs.push(run);
      run = [];
      lastT = null;
      continue;
    }
    if (lastT !== null && p.t - lastT > bucketMs * 1.5 && run.length) {
      runs.push(run);
      run = [];
    }
    run.push({ x: clamp01((p.t - from) / span), y: clamp01(1 - p.v / yMax) });
    lastT = p.t;
  }
  if (run.length) runs.push(run);
  return runs;
}

/** An SVG path for one run, in a `width` × `height` box. */
export function pathOf(run: PlotPoint[], width: number, height: number): string {
  return run.map((p, i) => `${i === 0 ? 'M' : 'L'}${(p.x * width).toFixed(1)},${(p.y * height).toFixed(1)}`).join(' ');
}

/** A round top for an axis whose scale is the data's own (network): 1, 2 or 5 × 10ⁿ, never 0. */
export function niceMax(values: (number | null)[]): number {
  const max = Math.max(0, ...values.filter((v): v is number => v !== null && Number.isFinite(v)));
  if (max <= 0) return 1;
  const exp = 10 ** Math.floor(Math.log10(max));
  for (const step of [1, 2, 5, 10]) if (max <= step * exp) return step * exp;
  return 10 * exp;
}

/** The value lines a chart draws: 0, 25, 50, 75 and 100 % of its top. */
export function gridValues(yMax: number): number[] {
  return [0, 0.25, 0.5, 0.75, 1].map((f) => f * yMax);
}

/** Where the time labels go: five, evenly spread, start and end included. */
export function timeTicks(from: number, to: number): number[] {
  return [0, 0.25, 0.5, 0.75, 1].map((f) => from + f * (to - from));
}

/** A time label: the clock for a day or less, weekday and clock for a week. */
export function timeLabel(t: number, range: HistoryRange, locale?: string): string {
  const d = new Date(t);
  const clock = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  return range === '7d' ? `${d.toLocaleDateString(locale, { weekday: 'short' })} ${clock}` : clock;
}

/** The point nearest `t` among `times`, for the hover read-out; null when there are none. */
export function nearest(times: number[], t: number): number | null {
  let best: number | null = null;
  for (const x of times) if (best === null || Math.abs(x - t) < Math.abs(best - t)) best = x;
  return best;
}

/** A share in percent, or null when the whole is unknown. */
export function percentOf(part: number, whole: number | null | undefined): number | null {
  return whole && whole > 0 ? Math.round((part / whole) * 1000) / 10 : null;
}

/** KB/s as a rate a person reads: "820 KB/s", "1.4 MB/s". */
export function formatRate(kbps: number): string {
  if (kbps >= 1024 * 1024) return `${(kbps / 1024 / 1024).toFixed(1)} GB/s`;
  if (kbps >= 1024) return `${(kbps / 1024).toFixed(1)} MB/s`;
  return `${kbps >= 10 ? Math.round(kbps) : kbps.toFixed(1)} KB/s`;
}

/** MB as a person reads it: "820 MB", "1.4 GB". */
export function formatMb(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

/**
 * Where the hover read-out starts, in pixels from the plot's left edge: beside
 * the line on the right when it fits, else on the left, else as far in as the
 * plot allows. It must never stick out — on a phone the plot is barely wider
 * than the read-out, and one that overhung the card made the whole page wider
 * than the screen.
 */
export function readoutLeft(lineX: number, readoutWidth: number, plotWidth: number, gap = 8): number {
  if (lineX + gap + readoutWidth <= plotWidth) return lineX + gap;
  if (lineX - gap - readoutWidth >= 0) return lineX - gap - readoutWidth;
  return Math.max(0, plotWidth - readoutWidth);
}
